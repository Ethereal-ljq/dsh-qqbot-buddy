/**
 * middleware —— QQBot SDK 中间件管线装配。
 *
 * 顺序（与 DESIGN.md 一致，关键点有注释）：
 *   1  errorHandler            兜底异常，避免一条坏消息打挂管线
 *   2  统计计数                 (自研) 记录 stats.received
 *   3  duplicate               按账号和会话去重
 *   4  accessPolicy            开放 / 白名单 / 禁用
 *   4.5 recover                放行后核对异常退出前的入箱事件
 *   5  historyBuffer           群历史缓冲（门控之前，未触发的消息也计入上下文）
 *   6  quoteRef                引用解析（mentionGate 的 replyProbe 依赖它先执行）
 *   7  mentionGate             passthrough，只标注 ctx.state.mention，不拦截
 *   8  contentSanitizer        去 @marker / 表情标签
 *   8.5 flowRecorder           全量群消息落库（门控之前；未触发回复的消息也记）
 *   9  rateLimiter             三层限流
 *   10 命令中间件              频率门控之前处理命令并 stop（见 commands.js）
 *   11 frequencyGate           (自研) 调 gate.decide；不触发则 ctx.stop
 *   12 并发控制                群聊按消息排队，私聊合并等待中的输入
 *   13 typingIndicator         私聊输入状态
 *   14 attachmentProcessor     只有触发的消息才下载富媒体（门控之后）
 */
import { renderMessageCard } from './card-render.js';
import { createQuoteEnricher, createRefStore } from './ref-store.js';
import { decide, recordSkip, recordTrigger } from './gate.js';
import { createAccessPolicy } from './access.js';

/**
 * SDK 中间件依赖清单。
 * v2 不再顶层 import SDK：gateway 在 start() 里动态 import 后注入，测试用假 SDK。
 * 这样 lib/qq/* 在「SDK 未安装」的 CI/单测环境也能被加载（发送与门控逻辑可单测）。
 */
const REQUIRED_SDK_MEMBERS = [
  'errorHandler',
  'accessPolicy',
  'historyBuffer',
  'quoteRef',
  'mentionGate',
  'contentSanitizer',
  'rateLimiter',
  'concurrencyGuard',
  'typingIndicator',
  'MemoryHistoryStore',
];

function requireSdk(sdk) {
  if (!sdk || typeof sdk !== 'object') {
    throw new Error('QQ SDK 不可用：未注入 @tencent-connect/qqbot-nodejs');
  }
  for (const name of REQUIRED_SDK_MEMBERS) {
    if (typeof sdk[name] !== 'function') throw new Error('QQ SDK 缺少成员: ' + name);
  }
  return sdk;
}

/** 读设置：v2 按 peer 生效；兼容 v1 settings.get()。peerKey 形如 'group:<openid>'。 */
function readSettings(settings, peerKey) {
  try {
    if (settings && typeof settings.forPeer === 'function') {
      const peer = typeof peerKey === 'string' ? peerKey : '';
      return settings.forPeer(peer) || {};
    }
    return (settings && typeof settings.get === 'function' ? settings.get() : null) || {};
  } catch {
    return {};
  }
}

/**
 * 创建群历史存储（一个机器人实例共享一个，回复后清空用）。
 * @param {object} sdk 已加载的 QQ SDK 模块
 */
export function createHistoryStore(sdk) {
  const api = requireSdk(sdk);
  return new api.MemoryHistoryStore();
}

/** 群历史键：带 appId 前缀，多账号时不串味。 */
export function historyGroupKey(appId, groupId) {
  return String(appId || '') + ':' + String(groupId || '');
}

/** 清空某群历史（触发回复后调用，避免下次重复堆上下文）。 */
export function clearGroupHistory(store, appId, groupId) {
  if (!store || !groupId || typeof store.clear !== 'function') return;
  try {
    store.clear(historyGroupKey(appId, groupId));
  } catch {
    /* 历史清理失败不影响主流程 */
  }
}

/** 从入站消息推导 scope / peerId / peerKey（群聊用 groupOpenid，私聊用 senderId）。 */
export function peerInfo(message) {
  const msg = message || {};
  const scope = msg.kind === 'group' ? 'group' : 'c2c';
  const peerId = scope === 'group' ? (msg.groupOpenid || msg.senderId) : msg.senderId;
  return { scope, peerId, peerKey: scope + ':' + (peerId || '') };
}

// 私聊保留 SDK 的首条回复目标，另记合并进正文的消息 ID。未合并的空消息不计入。
function mergePrivate(buffered) {
  const first = buffered[0];
  if (buffered.length === 1) return first;
  const entries = buffered.filter(ctx => ctx.message.content);
  // 附件可能单独到达。所有实际合并的附件都要登记来源，卡片仍仅渲染首条。
  const included = buffered.filter(ctx => ctx.message.content || ctx.message.attachments?.length ||
    (ctx === first && renderMessageCard(ctx.message).length));
  first.state.mergedMessageIds = included.map(ctx => ctx.message.messageId);
  first.message.content = entries.map(ctx => ctx.message.content).join('\n');
  const envelopes = entries.map(ctx => ctx.state.envelope).filter(Boolean);
  if (envelopes.length) first.state.envelope = envelopes.join('\n\n');
  const files = included.flatMap(ctx => ctx.message.attachments ?? []);
  if (files.length) first.message.attachments = files;
  return first;
}

// SDK 1.0.5 和 1.1.0 的 queue 在唤醒最后一个等待者时会先删掉锁。
// 群聊必须把所有权直接交给下一条，避免新消息插队或多个发送者被拼到同一条。
function createGroupQueue({ maxQueue, maxProcessingMs }, isCurrent) {
  const queues = new Map();
  return async (ctx, next) => {
    const { peerKey } = peerInfo(ctx.message);
    let waiters = queues.get(peerKey);
    if (waiters) {
      if (waiters.length >= maxQueue) return ctx.stop('concurrency:queue-full');
      await new Promise(resolve => waiters.push(resolve));
    } else {
      waiters = [];
      queues.set(peerKey, waiters);
    }
    let timer;
    try {
      if (ctx.signal?.aborted || isCurrent?.() === false) return ctx.stop('concurrency:cancelled');
      // 超时通知当前处理器。宿主可能已经入箱，必须等处理器退出后才能交接。
      timer = setTimeout(() => ctx.abort?.('concurrency:processing-timeout'), maxProcessingMs);
      timer.unref();
      await next();
    } finally {
      clearTimeout(timer);
      if (waiters.length) waiters.shift()();
      else queues.delete(peerKey);
    }
  };
}

/**
 * 回复机器人消息探针：quote 命中「机器人自己发过的消息」即视为在回复机器人。
 * 判定依据（任一命中）：
 *   - quote.entry.isBot === true（quoteRef 记录过带有 isBot 的条目）
 *   - quote.refKey / quote.entry.messageId 命中 outbound 维护的 sentTracker 消息 id 集合
 *   - quote.text 命中 sentTracker 记录过的发送文本（文本回退匹配）
 * 任何异常都降级为 false，绝不影响门控。
 */
export function createReplyProbe({ sentTracker } = {}) {
  return function replyProbe(ctx) {
    try {
      const quote = ctx && ctx.state ? ctx.state.quote : undefined;
      if (!quote) return false;
      if (quote.entry && quote.entry.isBot === true) return true;
      if (!sentTracker) return false;
      if (quote.refKey && sentTracker.hasId(quote.refKey)) return true;
      if (quote.entry && quote.entry.messageId && sentTracker.hasId(quote.entry.messageId)) return true;
      const candidates = [quote.text, quote.rawContent, quote.entry && quote.entry.content];
      for (const text of candidates) {
        if (typeof text === 'string' && sentTracker.hasText(text)) return true;
      }
      return false;
    } catch (err) {
      if (ctx && ctx.log && typeof ctx.log.debug === 'function') {
        ctx.log.debug('replyProbe 失败: ' + (err && err.message));
      }
      return false;
    }
  };
}

/**
 * 自研频率门控中间件：决定是否把消息交给下游 agent。
 * 不触发时 ctx.stop(frequency:<reason>)（消息已被 historyBuffer 记录，无需其它处理）。
 * adaptive 模式下 decision.buffer=true 的消息交给 AdaptiveScheduler 攒批后短路。
 */
export function createFrequencyGate({ settings, logger, gateState, stats, replyProbe, adaptive } = {}) {
  return async function frequencyGate(ctx, next) {
    const msg = ctx.message || {};
    const { scope, peerId, peerKey } = peerInfo(msg);
    const now = Date.now();

    let decision;
    try {
      const cfg = readSettings(settings, peerKey);
      const mention = ctx.state ? ctx.state.mention : undefined;
      const wasMentioned = !!(mention && mention.wasMentioned);
      let isReplyToBot = !!(mention && mention.implicit);
      if (!isReplyToBot && typeof replyProbe === 'function') {
        try {
          isReplyToBot = replyProbe(ctx) === true;
        } catch (err) {
          logger.debug('replyProbe 异常: ' + (err && err.message));
        }
      }
      decision = decide({
        settings: cfg,
        peerKey,
        scope,
        wasMentioned,
        isReplyToBot,
        content: typeof msg.content === 'string' ? msg.content : '',
        isCommand: false,
        now,
        lastReplyAt: gateState.lastReplyAt || stats.lastReplyAt || 0,
        state: gateState,
      });
    } catch (err) {
      // 门控自身故障时放行：宁可多回一条，也不能静默吞掉用户消息
      logger.error('频率门控异常，本条消息放行: ' + (err && err.message));
      decision = { trigger: true, buffer: false, reason: 'mode', forced: false, resetPending: false };
    }

    if (!decision.trigger) {
      stats.skipped = (Number(stats.skipped) || 0) + 1;
      // 自适应模式：交给 scheduler 攒批（不累计 gate pending，批次由 scheduler 维护）
      if (decision.buffer === true) {
        try {
          if (adaptive && typeof adaptive.buffer === 'function') adaptive.buffer(ctx);
          else logger.warn('adaptive 模式缺少 scheduler，本条消息被丢弃');
        } catch (err) {
          logger.warn('adaptive buffer 失败: ' + (err && err.message));
        }
        logger.debug('频率门控缓冲 ' + peerKey + '（adaptive）');
        ctx.stop('frequency:adaptive');
        return;
      }
      // 只有「本可以进入模式决策」的跳过才累计 pending；disabled（总开关/群聊关闭）
      // 不累计，避免重新开启后旧消息一次性触发 count。
      if (decision.reason !== 'disabled') recordSkip(gateState, peerKey, now);
      logger.debug('频率门控跳过 ' + peerKey + '（' + decision.reason + '）');
      ctx.stop('frequency:' + decision.reason);
      return;
    }

    stats.triggered = (Number(stats.triggered) || 0) + 1;
    stats.lastTriggerReason = decision.reason;
    recordTrigger(gateState, peerKey, now, decision.reason);
    if (ctx.state) {
      ctx.state.triggerReason = decision.reason;
      ctx.state.forced = decision.forced;
      ctx.state.frequencyDecision = decision;
    }
    // 立即回复（强制触发或其它模式触发）后清空该 peer 的 adaptive 缓冲并进入冷却，
    // 避免刚回复完又攒一批马上再回。
    if (adaptive && typeof adaptive.noteForcedTrigger === 'function') {
      try {
        adaptive.noteForcedTrigger(peerKey);
      } catch (err) {
        logger.warn('adaptive noteForcedTrigger 失败: ' + (err && err.message));
      }
    }
    await next();
  };
}

/**
 * 装配全部中间件。
 * @param {object} bot QQBot 实例
 * @param {object} deps
 * @param {object} deps.config 部署配置
 * @param {object} deps.settings settings-store
 * @param {object} deps.logger 日志对象
 * @param {object} deps.gateState createGateState() 实例
 * @param {object} deps.stats 统计对象
 * @param {object} deps.sentTracker outbound 维护的已发送消息跟踪器
 * @param {object} deps.historyStore 群历史存储
 * @param {Function} deps.commandMiddleware 命令中间件
 * @param {Function} deps.attachmentMiddleware 附件下载中间件
 * @param {Function} deps.replyProbe 回复机器人探针
 * @param {object} deps.adaptive AdaptiveScheduler（adaptive 模式攒批；可选）
 */
export function setupMiddlewares(bot, deps) {
  const {
    config = {},
    settings,
    logger,
    botId = '',
    accessLog = null,
    gateState,
    stats,
    sdk,
    commandMiddleware,
    attachmentMiddleware,
    replyProbe,
  } = deps || {};
  const api = requireSdk(sdk);

  // 1. 错误兜底（最外层洋葱皮）
  bot.use(api.errorHandler());
  if (deps.isCurrent) {
    bot.use((ctx, next) => deps.isCurrent() ? next() : ctx.stop('connection:retired'));
  }

  // SDK 1.1 的 author 是规范字段。SDK 内置访问控制、引用和 Buddy 仍读取平铺字段。
  bot.use((ctx, next) => {
    const msg = ctx.message;
    const author = msg.author;
    if (typeof author?.id === 'string' && author.id) {
      if (msg.senderId && msg.senderId !== author.id) return ctx.stop('author:mismatch');
      msg.senderId = author.id;
      if (typeof author.name === 'string') msg.senderName = author.name;
      if (typeof author.isBot === 'boolean') msg.senderIsBot = author.isBot;
      if (msg.kind === 'c2c' && ctx.replyTarget && !ctx.replyTarget.targetId) {
        ctx.replyTarget.targetId = author.id;
      }
    }
    return next();
  });

  // 1.5 入站调试追踪（仅 debug 级别生效）：在任何过滤/清洗前抓取网关原始 payload
  if (deps && deps.inboundTracer && typeof deps.inboundTracer.begin === 'function') {
    bot.use(async (ctx, next) => {
      const trace = deps.inboundTracer.begin(ctx);
      if (!trace) return next();
      try {
        await next();
      } finally {
        trace.finalizeMiddleware();
      }
    });
  }

  // 2. 统计：所有进入管线的消息都计数（含后续被门控跳过的）
  bot.use(async (_ctx, next) => {
    try {
      stats.received = (Number(stats.received) || 0) + 1;
    } catch {
      /* 统计失败不影响消息处理 */
    }
    await next();
  });

  // SDK messageFilter 仅按 messageId 去重，会误拦另一群的同 ID 消息。
  bot.use((ctx, next) => {
    const { peerKey } = peerInfo(ctx.message);
    if (deps.duplicate(peerKey, ctx.message.messageId)) {
      deps.inboundProbe?.duplicateDropped?.(ctx.message);
      return ctx.stop('deduplication');
    }
    return next();
  });

  // 4. 访问控制
  const access = createAccessPolicy(config.access);
  // 每个 bot 进程内只提示一次被拦截的 openid
  const warnedOpenids = new Set();
  const { mode: c2cMode, allow: c2cAllow } = access.c2c;
  const { mode: groupMode, allow: groupAllow } = access.group;
  if (c2cMode === 'allowlist' && c2cAllow.length === 0) {
    logger.warn('访问控制：c2cMode=allowlist 但 c2cAllow 为空，所有私聊都会被拒绝');
  }
  if (groupMode === 'allowlist' && groupAllow.length === 0) {
    logger.warn('访问控制：groupMode=allowlist 但 groupAllow 为空，所有群消息都会被拒绝');
  }
  if (c2cMode === 'open' || groupMode === 'open') {
    const which = [c2cMode === 'open' ? '私聊' : '', groupMode === 'open' ? '群聊' : ''].filter(Boolean).join(' 和 ');
    logger.warn('访问控制：' + which + ' 为 open —— 任何能私聊或在群里 @ 机器人的人都可以驱动本机 agent');
  }
  bot.use(api.accessPolicy({
    ...access,
    onBlock: (mCtx, reason) => {
      stats.blocked = (Number(stats.blocked) || 0) + 1;
      // 被拦截的人需要知道「我该把哪个 id 填进白名单」，所以这里打印 openid；
      // 同一个 openid 在一个进程里只提示一次，避免群里刷屏。
      const msg = (mCtx && mCtx.message) || {};
      const isGroup = msg.kind === 'group' || msg.kind === 'guild';
      const openid = isGroup ? msg.groupOpenid : msg.senderId;
      const field = isGroup ? 'access.groupAllow' : 'access.c2cAllow';
      if (!openid) {
        logger.debug('访问控制拦截: ' + reason);
        return;
      }
      // 控制台「访问控制」的最近拦截列表（内存聚合，重启清空）。
      try {
        accessLog?.push({ botId, kind: isGroup ? 'group' : 'c2c', openid, reason, at: Date.now() });
      } catch { /* 记录失败不影响拦截 */ }
      if (warnedOpenids.has(openid)) return;
      warnedOpenids.add(openid);
      logger.warn('访问控制拦截（' + (isGroup ? '群聊' : '私聊') + '）：openid=' + openid + ' 未在白名单，' + reason + '；把它加进 ' + field + ' 即可放行');
    },
  }));

  if (deps.recover) bot.use(async (ctx, next) => {
    const { peerKey } = peerInfo(ctx.message);
    const id = ctx.message.messageId;
    try {
      if (await deps.recover(peerKey, id)) return ctx.stop('deduplication');
    } catch (err) {
      deps.duplicate.forget(peerKey, id);
      // 另一个宿主可能正在处理原消息，核对阶段不抢发占用提示。
      if (err?.name === 'SessionAlreadyOwnedError') return ctx.stop('recovery:busy');
      throw err;
    }
    if (deps.isCurrent?.() === false) return ctx.stop('connection:retired');
    return next();
  });

  // 5. 群历史缓冲：放在门控之前，未 @bot 的消息也要进上下文
  const historyLimit = Number(config.historyLimit) > 0 ? Number(config.historyLimit) : 20;
  bot.use(api.historyBuffer({
    limit: historyLimit,
    store: deps.historyStore,
    recordOnSkip: true,
    groupKey: (ctx) => {
      const msg = ctx.message || {};
      if (msg.kind !== 'group' || !msg.groupOpenid) return undefined;
      return historyGroupKey(config.appId, msg.groupOpenid);
    },
  }));

  // 6. 引用解析：必须在 mentionGate 之前，replyProbe 才能读到 ctx.state.quote
  //    enrichEntry：SDK 只把 message.content 存进引用库，卡片消息的 content 是空串，
  //    导致「引用一张卡片追问」时模型只看到 [empty message]。这里复用卡片渲染补一份正文。
  // 自管一份 ref store：SDK 的 msg_elements 路径会丢掉作者信息，
  // 这里同一个实例既交给 quoteRef 写入，也在下一个中间件里用来补回作者。
  const refStore = createRefStore({ maxSize: 500 });
  bot.use(api.quoteRef({
    store: refStore,
    maxSize: 500,
    preferMsgElements: true,
    enrichEntry: (entry, ctx) => {
      try {
        const card = renderMessageCard(ctx && ctx.message);
        if (card.length === 0) return entry;
        return { ...entry, content: card.join('\n') };
      } catch {
        return entry;
      }
    },
  }));

  // 6.5 引用作者补全：quoteRef 走 msg_elements 时没有作者，用 ref store 补回来。
  //     必须紧跟 quoteRef（在 mentionGate 的 replyProbe 之前也不行——replyProbe 也用 quote，
  //     补全后它判断「是否在回复机器人」会更准）。
  bot.use(createQuoteEnricher(refStore));

  // 7. @ 门控：只标注，不拦截（真正回不回由频率门控决定）
  bot.use(api.mentionGate({
    requireMentionInGroup: false,
    passthrough: true,
    isImplicitMention: typeof replyProbe === 'function' ? replyProbe : undefined,
  }));

  // 8. 内容清洗：去 @marker、表情标签、多余空白
  const sanitizeContent = api.contentSanitizer({ parseFaceTags: true });
  bot.use((ctx, next) => {
    const finishProbe = deps.inboundProbe?.observe(ctx.message);
    const trace = ctx.state?.__inboundTrace;
    if (!finishProbe && !trace) return sanitizeContent(ctx, next);
    return sanitizeContent(ctx, () => {
      finishProbe?.(ctx.message.content, ctx.state?.quote);
      trace?.recordSanitized(ctx.message.content);
      return next();
    });
  });

  // 8.5 全量群消息流水：放在频率门控之前，未 @bot / 不回复的消息也要入库。
  //     依赖缺失（flow store 未装配）时为 null，装配侧跳过即可。
  if (typeof deps.flowRecorder === 'function') bot.use(deps.flowRecorder);

  // 9. 三层限流
  bot.use(api.rateLimiter());

  // 10. 命令处理：频率门控之前，命中命令直接响应并短路
  if (typeof commandMiddleware === 'function') bot.use(commandMiddleware);

  // 11. 频率门控
  bot.use(createFrequencyGate({ settings, logger, gateState, stats, replyProbe, adaptive: deps.adaptive }));

  // 12. SDK merge 沿用首条消息的发送者与 msgId，群聊不能把多位成员合并到同一目标。
  const concurrency = {
    maxQueue: Number(config.maxQueue) > 0 ? Number(config.maxQueue) : 20,
    maxProcessingMs: Number(config.processingTimeoutMs) > 0 ? Number(config.processingTimeoutMs) : 30 * 60 * 1000,
  };
  const groupQueue = createGroupQueue(concurrency, deps.isCurrent);
  // SDK onMerge 同步选首条，写权交接后的逐条核对却是异步的。让每个等待者
  // 共用一次核对，只让首条未入箱消息继续自己的中间件链，保留其原始引用和回复目标。
  const selections = new WeakMap();
  const privateMerge = api.concurrencyGuard({
    ...concurrency, strategy: 'merge',
    onMerge(buffered) {
      if (!deps.filterBatch) return mergePrivate(buffered);
      const first = buffered[0];
      const { peerKey } = peerInfo(first.message);
      const selected = deps.filterBatch(peerKey, buffered).then(remaining =>
        remaining.length ? mergePrivate(remaining) : null);
      for (const ctx of buffered) selections.set(ctx, selected);
      return first;
    },
  });
  bot.use(async (ctx, next) => {
    if (ctx.message.kind === 'group') return groupQueue(ctx, next);
    await privateMerge(ctx, () => selections.has(ctx) ? undefined : next());
    const selected = selections.get(ctx);
    if (!selected) return;
    selections.delete(ctx);
    if (await selected !== ctx) return ctx.stop('concurrency:merged');
    if (ctx.signal?.aborted || deps.isCurrent?.() === false) return ctx.stop('concurrency:cancelled');
    return next();
  });

  // 13. 私聊输入状态
  bot.use(api.typingIndicator());

  // 14. 附件下载：只有触发到这里的消息才下载（频率门控之后）
  if (typeof attachmentMiddleware === 'function') bot.use(attachmentMiddleware);

  // 15. 标记已通过全部中间件即将进入 inbound.js（由 inbound.js 附带最终 agentBody 发出追踪）
  if (deps && deps.inboundTracer && typeof deps.inboundTracer.begin === 'function') {
    bot.use(async (ctx, next) => {
      ctx.state?.__inboundTrace?.markDownstream();
      await next();
    });
  }
}
