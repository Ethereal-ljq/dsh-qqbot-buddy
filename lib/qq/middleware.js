/**
 * middleware —— QQBot SDK 中间件管线装配。
 *
 * 顺序（与 DESIGN.md 一致，关键点有注释）：
 *   1  errorHandler            兜底异常，避免一条坏消息打挂管线
 *   2  统计计数                 (自研) 记录 stats.received
 *   3  duplicate               按账号和会话去重
 *   4  accessPolicy            开放 / 白名单 / 禁用
 *   4.5 recover                放行后核对异常退出前的入箱事件
 *   5  groupScope              固定群历史作用域
 *   6  quoteRef                引用解析（mentionGate 的 replyProbe 依赖它先执行）
 *   7  mentionGate             passthrough，只标注 ctx.state.mention，不拦截
 *   8  contentSanitizer        去 @marker / 表情标签
 *   8.4 historyBuffer         按原消息缓存摘要（门控之前，未触发的消息也计入上下文）
 *   8.5 flowRecorder           全量群消息落库（门控之前；未触发回复的消息也记）
 *   9  rateLimiter             三层限流
 *   10 命令中间件              频率门控之前处理命令并 stop（见 commands.js）
 *   11 frequencyGate           (自研) 调 gate.decide；不触发则 ctx.stop
 *   12 并发控制                群聊按消息排队，私聊合并等待中的输入
 *   13 typingIndicator         私聊输入状态
 *   14 attachmentProcessor     只有触发的消息才下载富媒体（门控之后）
 */
import { messageSummary } from '../core/messages/summary.js';
import { redactMediaText } from './media-redaction.js';
import { forwardTriggerText } from './forward-render.js';
import { renderMessageCard } from './card-render.js';
import { createQuoteImageIndex } from './quote-images.js';
import { bindCurrentDisplay } from './inbound-nodes.js';
import { createQuoteResolver } from './ref-store.js';
import { matchesSentReceipt } from './quote-render.js';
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
  const store = new api.MemoryHistoryStore();
  const bindings = new Map();
  const append = (key, entry, limit) => store.append(key, {
    ...entry, content: redactMediaText(entry.content),
    ...(entry.senderName ? { senderName: redactMediaText(entry.senderName) } : {}),
    ...(entry.senderGroupRole ? { senderGroupRole: entry.senderGroupRole } : {}),
  }, limit);
  return {
    // 保持 SDK 的字符串群键。换档、换会话和清空后，旧的异步 append 不得写回。
    forGroup(group, scope) {
      const previous = bindings.get(group);
      if (previous && previous.scope === scope) return previous.view;
      store.clear(group);
      const view = {
        list: (key, limit) => bindings.get(key)?.view === view ? store.list(key, limit) : [],
        append(key, entry, limit) {
          if (bindings.get(key)?.view === view) return append(key, entry, limit);
        },
      };
      bindings.set(group, { scope, view });
      return view;
    },
    append,
    list: (key, limit) => store.list(key, limit),
    clear(key) { bindings.delete(key); store.clear(key); },
    size: () => store.size(),
  };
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
  // 写权交接过滤后才记录批次。只保留本轮需要的状态，避免首条 state 循环引用自身。
  const entries = buffered.filter(({ message, state }) => message.kind === first.message.kind &&
    message.senderId === first.message.senderId && (message.content || message.attachments?.length ||
      state.quote?.attachments?.length || renderMessageCard(message).length));
  first.state.privateBatch = entries.map(({ message, state }) => ({ message, state: { quote: state.quote, origin: state.origin } }));
  first.state.mergedMessageIds = entries.map(ctx => ctx.message.messageId);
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
 *   - 缺少作者证据时，quote.text 命中 sentTracker 记录过的发送文本
 * 任何异常都降级为 false，绝不影响门控。
 */
export function createReplyProbe({ sentTracker } = {}) {
  return function replyProbe(ctx) {
    try {
      if (ctx?.message?.quoteConflict) return false;
      const quote = ctx && ctx.state ? ctx.state.quote : undefined;
      if (!quote) return false;
      const { peerKey } = peerInfo(ctx.message);
      if (matchesSentReceipt(quote, sentTracker, peerKey)) return true;
      if (!sentTracker || quote.nodeAuthorId || quote.entry?.senderId) return false;
      const candidates = [quote.text, quote.rawContent, quote.entry && quote.entry.content];
      for (const text of candidates) {
        if (typeof text === 'string' && sentTracker.hasText(text, peerKey)) return true;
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
export function createFrequencyGate({ settings, logger, gateState, stats, replyProbe, adaptive, quoteImages } = {}) {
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
        content: forwardTriggerText(msg),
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
      if (decision.reason !== 'disabled') quoteImages?.remember(msg);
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

  // SDK 1.1 的 author 是规范字段；补充提取 2026-11-16 平台新增的群内昵称（member_nickname）与单聊昵称/头像。
  bot.use((ctx, next) => {
    const msg = ctx.message;
    const author = msg.author;
    const rawAuthor = msg.raw && typeof msg.raw === 'object' && msg.raw.author && typeof msg.raw.author === 'object'
      ? msg.raw.author
      : null;
    if (typeof author?.id === 'string' && author.id) {
      if (msg.senderId && msg.senderId !== author.id) return ctx.stop('author:mismatch');
      msg.senderId = author.id;
      if (typeof author.isBot === 'boolean') msg.senderIsBot = author.isBot;
      if (!author.avatar && typeof rawAuthor?.avatar === 'string' && rawAuthor.avatar.trim() !== '') {
        author.avatar = rawAuthor.avatar.trim();
      }
      if (msg.kind === 'c2c' && ctx.replyTarget && !ctx.replyTarget.targetId) {
        ctx.replyTarget.targetId = author.id;
      }
    }
    const rawGroupNick = msg.kind === 'group' && typeof rawAuthor?.member_nickname === 'string'
      ? rawAuthor.member_nickname.trim()
      : '';
    const rawGroupRole = msg.kind === 'group' && typeof rawAuthor?.member_role === 'string'
      ? rawAuthor.member_role.trim().toLowerCase()
      : '';
    const rawGlobalNick = [
      typeof author?.name === 'string' ? author.name.trim() : '',
      typeof rawAuthor?.username === 'string' ? rawAuthor.username.trim() : '',
      typeof rawAuthor?.nickname === 'string' ? rawAuthor.nickname.trim() : '',
      typeof msg.senderName === 'string' ? msg.senderName.trim() : '',
    ].find(Boolean) || '';
    if (rawGroupNick) msg.senderGroupNickname = rawGroupNick;
    if (rawGroupRole === 'owner' || rawGroupRole === 'admin' || rawGroupRole === 'member') {
      msg.senderGroupRole = rawGroupRole;
    }
    if (rawGlobalNick) msg.senderGlobalName = rawGlobalNick;
    const preferredName = (msg.kind === 'group' && rawGroupNick) ? rawGroupNick : rawGlobalNick;
    if (preferredName) msg.senderName = preferredName;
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

  // 4. 访问控制（优先走按 Bot 实时热生效准入；无 DB 的纯单测回退到启动快照）
  const warnedOpenids = new Set();
  if (typeof deps.checkAccess === 'function') {
    bot.use(async (mCtx, next) => {
      const msg = (mCtx && mCtx.message) || {};
      const isGroup = msg.kind === 'group' || msg.kind === 'guild';
      const kind = isGroup ? 'group' : 'c2c';
      const openid = isGroup ? msg.groupOpenid : msg.senderId;
      const senderId = typeof msg.senderId === 'string' ? msg.senderId : '';
      const check = deps.checkAccess(kind, openid, senderId);
      if (!check || !check.allowed) {
        const reason = check?.reason || 'denied';
        stats.blocked = (Number(stats.blocked) || 0) + 1;
        if (openid && reason !== 'member_blocked') {
          try {
            accessLog?.push({ botId, kind, openid, reason, at: Date.now() });
          } catch { /* 记录失败不影响拦截 */ }
        }
        if (openid && !warnedOpenids.has(openid)) {
          warnedOpenids.add(openid);
          logger.warn('访问控制拦截（' + (isGroup ? '群聊' : '私聊') + '）：openid=' + openid + '，原因=' + reason + '；在控制台「群聊与私聊」批准即可立即放行');
        }
        return mCtx.stop('access:' + reason);
      }
      return next();
    });
  } else {
    const access = createAccessPolicy(config.access);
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
        const msg = (mCtx && mCtx.message) || {};
        const isGroup = msg.kind === 'group' || msg.kind === 'guild';
        const openid = isGroup ? msg.groupOpenid : msg.senderId;
        const field = isGroup ? 'access.groupAllow' : 'access.c2cAllow';
        if (!openid) {
          logger.debug('访问控制拦截: ' + reason);
          return;
        }
        try {
          accessLog?.push({ botId, kind: isGroup ? 'group' : 'c2c', openid, reason, at: Date.now() });
        } catch { /* 记录失败不影响拦截 */ }
        if (warnedOpenids.has(openid)) return;
        warnedOpenids.add(openid);
        logger.warn('访问控制拦截（' + (isGroup ? '群聊' : '私聊') + '）：openid=' + openid + ' 未在白名单，' + reason + '；把它加进 ' + field + ' 即可放行');
      },
    }));
  }

  // 早于恢复、引用和业务记录。SDK 仍负责启动时的上限，实时规则只能进一步收紧。
  const recheck = (ctx, next) => ctx.state.origin?.current() ? next() : ctx.stop('permission:changed');
  if (deps.authority) bot.use((ctx, next) => {
    const msg = ctx.message;
    const { peerKey } = peerInfo(msg);
    const target = ctx.replyTarget;
    const origin = deps.authority.issue(peerKey, msg.senderId, msg.messageId);
    if (!origin || !['group', 'c2c'].includes(msg.kind) || (msg.kind === 'group' && !msg.groupOpenid) ||
        !target || target.scope + ':' + target.targetId !== peerKey || target.msgId !== msg.messageId) {
      stats.blocked = (Number(stats.blocked) || 0) + 1;
      if (!origin && ['group','c2c'].includes(msg.kind) && peerKey && msg.senderId) {
        const openid = msg.kind==='group' ? msg.groupOpenid : msg.senderId;
        if (openid) accessLog?.push({botId,kind:msg.kind,openid,reason:'permission',at:Date.now()});
      }
      return ctx.stop('permission:denied');
    }
    ctx.state.origin = origin;
    deps.observeInbound?.(peerKey,origin);
    return next();
  });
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

  if (deps.authority) bot.use(recheck);
  // 5. 解析前固定历史视图。等待期间即使发生换档，也不能给旧消息重新绑定新档。
  const historyViews = new WeakMap();
  const historyLimit = Number(config.historyLimit) > 0 ? Number(config.historyLimit) : 20;
  bot.use((ctx, next) => {
    const msg = ctx.message;
    if (msg.kind !== 'group' || !msg.groupOpenid) return next();
    const key = historyGroupKey(config.appId, msg.groupOpenid);
    const scope = deps.groupScope?.(peerInfo(msg).peerKey);
    ctx.state.groupScope = scope;
    if (scope === null) {
      deps.historyStore?.clear(key);
      return next();
    }
    const store = deps.historyStore?.forGroup?.(key, scope) ?? deps.historyStore;
    historyViews.set(ctx, { key, store });
    return next();
  });

  // 6. 先核对场景，再让 SDK 解析选中的引用并补回同会话作者。
  const quoteImages = createQuoteImageIndex({ scopeFor: deps.quoteImageScope, quoteCache: deps.quoteCache });
  bot.use(createQuoteResolver(api, quoteImages, deps.onReportComparison, {
    restoreGeneratedQuote: deps.restoreGeneratedQuote,
    botId, appId: config.appId, onNodeComparison: deps.onNodeComparison, nodeQuoteEntries: deps.nodeQuoteEntries,
  }));

  // 7. @ 门控：只标注，不拦截（真正回不回由频率门控决定）
  const markMention = api.mentionGate({
    requireMentionInGroup: false,
    passthrough: true,
    isImplicitMention: typeof replyProbe === 'function' ? replyProbe : undefined,
  });
  bot.use((ctx, next) => {
    const msg = ctx.message;
    if (msg.kind !== 'group') return markMention(ctx, next);
    const content = forwardTriggerText(msg);
    if (content === msg.content) return markMention(ctx, next);
    // 保留 SDK 的事件和 mentions 判定，只限制兜底的纯文本扫描。下游仍使用原始上下文。
    const view = Object.create(ctx, { message: { value: { ...msg, content } } });
    return markMention(view, next);
  });

  // 8. 内容清洗：去 @marker、表情标签、多余空白
  const sanitizeContent = api.contentSanitizer({ parseFaceTags: true });
  bot.use((ctx, next) => {
    const finishProbe = deps.inboundProbe?.observe(ctx.message);
    const trace = ctx.state?.__inboundTrace;
    if (!finishProbe && !trace && !deps.nodeMessageEntries) return sanitizeContent(ctx, next);
    return sanitizeContent(ctx, () => {
      if (deps.nodeMessageEntries) bindCurrentDisplay(ctx.message, deps.nodeMessageEntries);
      finishProbe?.(ctx.message.content, ctx.state?.quote);
      trace?.recordSanitized(ctx.message.content);
      return next();
    });
  });

  // 8.4 SDK 仅缓存 content。只替换传给 SDK 的文本，保留原消息给门控、下载和召回。
  bot.use((ctx, next) => {
    const view = historyViews.get(ctx);
    if (!view || ctx.state.origin?.permissions?.shared('history.read') === false) return next();
    const { key, store } = view;
    let content = ctx.message.content;
    if (deps.historyBody) {
      try {
        ctx.state.historyBody = deps.historyBody(ctx);
        content = messageSummary({ content: ctx.state.historyBody }, 1000);
      } catch { logger?.warn?.('群历史摘要生成失败，保留脱敏正文'); }
    }
    const projected = Object.create(ctx, { message: { value: { ...ctx.message, content } } });
    return api.historyBuffer({ limit: historyLimit, store, recordOnSkip: true, groupKey: () => key })(projected, next);
  });

  // 8.5 全量群消息流水：放在频率门控之前，未 @bot / 不回复的消息也要入库。
  //     依赖缺失（flow store 未装配）时为 null，装配侧跳过即可。
  if (deps.authority) bot.use(recheck);
  if (typeof deps.flowRecorder === 'function') bot.use(deps.flowRecorder);

  // 9. 三层限流
  bot.use(api.rateLimiter());

  // 10. 命令处理：频率门控之前，命中命令直接响应并短路
  if (deps.authority) bot.use(recheck);
  if (typeof commandMiddleware === 'function') bot.use(commandMiddleware);

  if (deps.authority) bot.use((ctx, next) => ctx.state.origin.permissions?.action('chat.use') === false
    ? ctx.stop('permission:chat') : next());

  // 11. 频率门控
  bot.use(createFrequencyGate({ settings, logger, gateState, stats, replyProbe, quoteImages, adaptive: deps.adaptive }));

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

  if (deps.authority) bot.use(recheck);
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
