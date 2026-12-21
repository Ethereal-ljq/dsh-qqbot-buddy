/**
 * adaptive —— 自适应回复模式（群聊攒批 + 静默/冷却/最长等待 + 相关性过滤）。
 *
 * 与 gate/middleware 的分工（DESIGN「追加需求（2026-10-26 晚）」）：
 *   - gate.decide 在 groupMode='adaptive' 且非强制触发时只返回 {trigger:false, buffer:true}；
 *   - middleware 把 ctx 交给 buffer(ctx) 后立即 ctx.stop，不进入后续管线；
 *   - 本模块按 per-peer 批次攒消息，debounce（最后一条后静默 N 秒）/ maxWait（从首条起最长等待）
 *     到点后触发；触发时受 cooldown 与「另一轮 running」约束；
 *   - 触发后把「除最后一条外」的消息合成为 history，最后一条复用 assembleAgentBody 作为当前消息，
 *     再走 manager.getOrCreate -> agent.followup -> whenIdle，最后清空该群 history。
 *
 * 所有定时器/时钟/下载器/manager 都可注入，便于单测用 fake timers 驱动，不必真实等待。
 */
import { forwardTriggerText } from './forward-render.js';
import { createAttachmentPreparer, classifyContentType } from './attachment.js';
import { messageSummary } from '../core/messages/summary.js';
import { assembleAgentBody, messageSnapshot, recordIncomingMessages, discardExpiredQuote, extractRecallText, referenceCandidates } from './inbound.js';
import { buildInlineImageBlocks, followupWithImageFallback } from './inline-image.js';
import { clearGroupHistory } from './middleware.js';

/**
 * 默认 UserMessage 工厂（协议层不 import @deepseek-ai/*）。
 * 生产路径由 gateway.deliver -> BotRuntime.followup 构造真正的 UserMessage；
 * 未注入 deliver 的兼容路径只需要最小结构。
 */
function defaultMakeUserMessage(input) {
  const value = input && typeof input === 'object' ? input : {};
  return { content: Array.isArray(value.content) ? value.content : [], source: value.source };
}

/** 单 peer 批次最多保留的消息数（丢最旧）。 */
const MAX_BATCH = 30;
/** 触发时若另一轮仍在跑，多久后重试（毫秒）。 */
const RUNNING_RETRY_MS = 300;
/** peers Map 最大跟踪数量（防止长期运行内存膨胀）。 */
const MAX_PEERS = 500;

/** settings.reply.adaptive 缺省值（settings-store 已保证，但这里再兜一层）。 */
const DEFAULT_ADAPTIVE = {
  debounceSeconds: 4,
  cooldownSeconds: 12,
  maxWaitSeconds: 20,
  requireRelevance: true,
};

/**
 * 问句特征正则（DESIGN 固定）：批次里只要有一条命中就认为「值得接话」。
 * 除问句外，图片/视频/文件附件也算相关。
 */
const QUESTION_RE = /[?？]|吗|呢|么|怎么|为什么|为啥|啥|什么|哪|谁|是不是|能不能|可不可以|有没有|如何|多少|几|该不该|要不要/;

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** setTimeout 返回的数字/对象都尝试 unref，避免阻塞进程退出。 */
function unrefTimer(timer) {
  if (timer && typeof timer.unref === 'function') {
    try {
      timer.unref();
    } catch {
      /* 忽略 */
    }
  }
  return timer;
}

/** 会话里是否带「可接话」的媒体附件（图片/视频/文件；语音不算）。 */
function hasRelevantAttachment(message) {
  const attachments = message && Array.isArray(message.attachments) ? message.attachments : [];
  for (const att of attachments) {
    if (!att) continue;
    const kind = classifyContentType(att.content_type);
    if (kind === 'image' || kind === 'video' || kind === 'file') return true;
  }
  return false;
}

/** 批次内是否有问句特征（文本）或相关媒体。 */
export function batchHasRelevance(messages) {
  if (!Array.isArray(messages)) return false;
  for (const entry of messages) {
    const message = entry && entry.message ? entry.message : entry;
    if (!message) continue;
    const text = forwardTriggerText(message);
    if (text && QUESTION_RE.test(text)) return true;
    if (hasRelevantAttachment(message)) return true;
  }
  return false;
}

/**
 * 创建自适应调度器。
 * @param {object} args
 * @param {Function} args.getBot 返回当前 QQBot（预留；当前触发链路不直接用）
 * @param {object} args.manager SessionManager
 * @param {object} args.config 部署配置（appId 用于清群历史）
 * @param {object} args.settings settings-store（每次现读，热生效）
 * @param {object} args.gateState createGateState() 实例（触发后更新 lastReplyAt）
 * @param {object} args.stats 统计对象
 * @param {object} args.logger 日志对象
 * @param {string} args.mediaDir 媒体下载目录
 * @param {object} [args.historyStore] 群历史存储（清 history 用）
 * @param {object} [args.sentTracker] 当前连接按会话保存的发件记录
 * @param {Function} [args.groupScope] 当前群的配置档与会话代次，无法确认时返回 null
 * @param {Function} [args.downloadAttachments] 可注入的离线下载器
 * @param {number} [args.maxBytes] 单附件上限
 * @param {Function} [args.assembleBody] 组装器（默认 inbound.assembleAgentBody，测试可注入）
 * @param {Function} [args.makeUserMessage] UserMessage 工厂（默认 dsh-llm.createUserMessage）
 * @param {Function} [args.buildImageBlocks] 图片内联器（默认 qq/inline-image.js，测试可注入）
 * @param {Function} [args.clearHistory] 清群历史回调 (scope, peerId)（默认用 historyStore + clearGroupHistory）
 * @param {Function} [args.now] 时钟（默认 Date.now）
 * @param {object} [args.timers] 定时器实现 { setTimeout, clearTimeout }（默认全局，测试可注入）
 */
export function createAdaptiveScheduler(args = {}) {
  const {
    getBot,
    manager,
    config = {},
    botId = '',
    settings,
    gateState,
    stats,
    logger,
    mediaDir,
    historyStore,
    messages,
    sentTracker,
    groupScope,
    downloadAttachments,
    maxBytes,
    assembleBody = assembleAgentBody,
    makeUserMessage = defaultMakeUserMessage,
    buildImageBlocks = buildInlineImageBlocks,
    clearHistory,
    // v2 契约：交给 BotRuntime.followup(peer, {text, imageBlocks})；不注入时退回 v1 agent 路径
    deliver: deliverInbound,
    filterBatch,
    whenIdle,
    now = Date.now,
    timers = {},
  } = args;

  const log = logger || console;
  const timerApi = {
    setTimeout: typeof timers.setTimeout === 'function' ? timers.setTimeout : ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: typeof timers.clearTimeout === 'function' ? timers.clearTimeout : ((t) => clearTimeout(t)),
  };

  /** peerKey -> peer 状态 */
  const peers = new Map();
  let disposed = false;

  // ── 设置读取 ────────────────────────────────────────────
  /**
   * 读某个 peer 的回复设置（v2 按作用域绑定，peerKey 形如 'group:<openid>'）。
   * 兼容 v1 的 settings.get() 单例。
   */
  function readReplySettings(peerKey) {
    let cfg = {};
    try {
      if (settings && typeof settings.forPeer === 'function') {
        cfg = settings.forPeer(typeof peerKey === 'string' ? peerKey : '') || {};
      } else {
        cfg = settings && typeof settings.get === 'function' ? settings.get() : {};
      }
    } catch (err) {
      log.warn('adaptive 读取设置失败: ' + errText(err));
    }
    const reply = cfg && cfg.reply && typeof cfg.reply === 'object' ? cfg.reply : {};
    const adaptiveSrc = reply.adaptive && typeof reply.adaptive === 'object' ? reply.adaptive : {};
    const adaptive = {
      debounceSeconds: toInt(adaptiveSrc.debounceSeconds, DEFAULT_ADAPTIVE.debounceSeconds),
      cooldownSeconds: toInt(adaptiveSrc.cooldownSeconds, DEFAULT_ADAPTIVE.cooldownSeconds),
      maxWaitSeconds: toInt(adaptiveSrc.maxWaitSeconds, DEFAULT_ADAPTIVE.maxWaitSeconds),
      requireRelevance: adaptiveSrc.requireRelevance !== false,
    };
    return {
      enabled: reply.enabled !== false,
      groupEnabled: reply.groupEnabled !== false,
      groupMode: typeof reply.groupMode === 'string' ? reply.groupMode : 'count',
      adaptive: adaptive,
    };
  }

  // ── peer 状态与定时器 ──────────────────────────────────
  function peerIdOf(peerKey) {
    const sep = String(peerKey).indexOf(':');
    return sep >= 0 ? String(peerKey).slice(sep + 1) : String(peerKey);
  }

  function createPeer(peerKey) {
    return {
      peerKey: peerKey,
      peerId: peerIdOf(peerKey),
      messages: [],
      firstAt: 0,
      lastAt: 0,
      debounceTimer: null,
      maxTimer: null,
      retryTimer: null,
      cooldownUntil: 0,
      running: false,
      generation: 0,
    };
  }

  function clearTimer(peer, key) {
    const timer = peer ? peer[key] : null;
    if (timer === null || timer === undefined) return;
    try {
      timerApi.clearTimeout(timer);
    } catch {
      /* 忽略 */
    }
    peer[key] = null;
  }

  function clearPeerTimers(peer) {
    clearTimer(peer, 'debounceTimer');
    clearTimer(peer, 'maxTimer');
    clearTimer(peer, 'retryTimer');
  }

  function clearPeerMessages(peer) {
    peer.generation++;
    peer.messages = [];
    peer.firstAt = 0;
  }

  function maybeDeletePeer(peerKey, peer) {
    if (!peer) return;
    if (peer.running) return;
    if (peer.messages.length > 0) return;
    if (peer.debounceTimer || peer.maxTimer || peer.retryTimer) return;
    if (peer.cooldownUntil > now()) return;
    peers.delete(peerKey);
  }

  /** peers 超过上限时淘汰最早的非 running peer（避免长期运行内存膨胀）。 */
  function enforcePeerLimit(keepKey) {
    if (peers.size <= MAX_PEERS) return;
    for (const [key, value] of peers) {
      if (key === keepKey) continue;
      if (value.running) continue;
      clearPeerTimers(value);
      peers.delete(key);
      if (peers.size <= MAX_PEERS) break;
    }
  }

  function scheduleDebounce(peerKey, peer) {
    const replySettings = readReplySettings(peerKey);
    const delayMs = Math.max(0, replySettings.adaptive.debounceSeconds) * 1000;
    clearTimer(peer, 'debounceTimer');
    peer.debounceTimer = unrefTimer(timerApi.setTimeout(() => {
      peer.debounceTimer = null;
      void runFlush(peerKey);
    }, delayMs));
  }

  function scheduleMaxWait(peerKey, peer) {
    if (peer.maxTimer) return;
    const replySettings = readReplySettings(peerKey);
    const waitMs = Math.max(0, replySettings.adaptive.maxWaitSeconds) * 1000;
    const base = Number.isFinite(peer.firstAt) && peer.firstAt > 0 ? peer.firstAt : now();
    const delayMs = Math.max(0, waitMs - (now() - base));
    peer.maxTimer = unrefTimer(timerApi.setTimeout(() => {
      peer.maxTimer = null;
      void runFlush(peerKey);
    }, delayMs));
  }

  function scheduleRetry(peerKey, peer, delayMs) {
    clearTimer(peer, 'retryTimer');
    peer.retryTimer = unrefTimer(timerApi.setTimeout(() => {
      peer.retryTimer = null;
      void runFlush(peerKey);
    }, Math.max(0, delayMs)));
  }

  // ── 触发主流程 ──────────────────────────────────────────
  const prepare = createAttachmentPreparer({ logger: log, mediaDir, downloadAttachments,
    ...(Number.isFinite(maxBytes) && maxBytes > 0 ? { maxBytes } : {}),
  });

  /** 真正交给 agent：批次 history + 最后一条当前消息。 */
  async function deliver(peerKey, batch, active) {
    if (!batch.length || !manager?.getOrCreate) return false;
    if (filterBatch) {
      // 另一宿主可能只提交了部分条目。重新判断剩余内容是否值得触发，再选回复目标。
      batch = await filterBatch(peerKey, batch);
      if (!active() || !batch.length) return false;
      if (readReplySettings(peerKey).adaptive.requireRelevance && !batchHasRelevance(batch)) return false;
    }
    const last = batch[batch.length - 1];
    const peerId = peerIdOf(peerKey);
    const target = last.replyTarget;
    // 必须在写权过滤之后选目标。SDK 提供的目标与末条原消息冲突时不能猜测发送位置。
    if (!last.message.messageId || last.message.groupOpenid !== peerId ||
        (target && (target.scope !== 'group' || target.targetId !== peerId || target.msgId !== last.message.messageId))) {
      log.warn('adaptive 批次回复目标与原消息不一致，跳过');
      return false;
    }
    const replyTarget = { ...(target ?? { scope: 'group', targetId: peerId, msgId: last.message.messageId }),
      refIdx: last.message.msgIdx || undefined };
    const history = [], entries = [];
    for (const entry of batch.slice(0, -1)) {
      // 历史只保留占位和语音转写，原作者明确引用时才按短期索引准备图片。
      const state = {};
      if (entry.message.attachments?.some(a => a && classifyContentType(a.content_type) === 'voice')) {
        state.historyOnly = true;
        await prepare({ message: entry.message, state }, active);
        if (!active()) return false;
      }
      state.quote = entry.state.quote;
      // 外层历史统一添加发言人，不能套入 SDK 为这条消息保留的整段旧历史。
      const snapshot = messageSnapshot({ message: entry.message, state, sentTracker });
      const content = messageSummary({ content: snapshot }, 1000);
      if (!content) continue;
      entries.push({ message: entry.message, snapshot, state: entry.state });
      history.push({
        senderId: entry.message.senderId,
        senderName: entry.message.senderName,
        content,
        messageId: entry.message.messageId,
        timestamp: entry.at,
      });
    }
    const lastState = { quote: last.state.quote, mention: last.state.mention, triggerReason: 'adaptive', forced: false, history };
    await prepare({ message: last.message, state: lastState }, active);
    if (!active()) return false;
    const assemble = () => assembleBody({ botId, appId: config.appId, message: last.message, state: lastState,
      scope: 'group', logger: log, sentTracker });
    let body = assemble();
    if (!body || String(body).trim() === '') {
      log.debug('adaptive 批次组装为空，跳过: ' + peerKey);
      return false;
    }
    const record = await manager.getOrCreate('group', peerId, last.message.senderId, replyTarget);
    if (!active()) return false;
    if (discardExpiredQuote(last.message, lastState)) body = assemble();
    // 图片直接进上下文：只内联批次里最后一条（即本次触发消息）的图，历史消息只保留摘要。
    const inline = async downloaded => {
      if (batch.some(entry => (entry.state.origin && entry.message.senderId !== last.message.senderId) ||
          entry.state.origin?.permissions?.action('image.view') === false)) return [];
      try {
        return await buildImageBlocks({
          downloaded, manager, record, config, logger: log,
          settings: typeof settings?.forPeerAsStore === 'function' ? settings.forPeerAsStore(peerKey) : settings,
        });
      } catch {
        log.warn('adaptive 图片内联失败（降级为路径文本）');
        return [];
      }
    };
    let imageBlocks = await inline([...lastState.downloadedFiles, ...lastState.downloadedQuoteFiles]);
    if (!active()) return false;
    if (discardExpiredQuote(last.message, lastState)) {
      body = assemble();
      imageBlocks = lastState.downloadedFiles.length ? await inline(lastState.downloadedFiles) : [];
      if (!active()) return false;
    }
    // 图片降级在入箱前完成。投递异常交给 runFlush 统一记录。
    if (!body || batch.some(entry => entry.state.origin?.current() === false)) return false;
    const lastRecall = extractRecallText(last.message, lastState);
    // 末条只是无实义语气词（如「哈哈哈哈」「确实」「666」）时，合并同批次前几条发言做话题召回
    const isFillerRecall = !lastRecall
      || /^(?:哈+|嘿+|呵+|嗯+|哦+|啊+|笑死|确实|可以|好的?|6+|草+|牛+|ok|awsl|tql|[。！？!?.…~～\s]+)$/i.test(lastRecall.trim());
    const recallQuery = isFillerRecall && history.length > 0
      ? [...history.slice(-3).map(h => h.content), lastRecall].filter(Boolean).join('\n')
      : lastRecall;
    entries.push({ message: last.message, state: {...lastState, origin:last.state.origin} });
    recordIncomingMessages({ entries, peer: peerKey, scope: 'group', botId, record, messages, settings, sentTracker, logger: log });
    const delivery = typeof deliverInbound === 'function'
      ? await deliverInbound({
        peer: peerKey, body, imageBlocks, record, message: last.message, recallQuery,
        origins: batch.map(entry => entry.state.origin),
        referenceFiles: [
          ...referenceCandidates(last.message.attachments, lastState.downloadedFiles, '本条'),
          ...referenceCandidates(lastState.quote?.attachments, lastState.downloadedQuoteFiles ?? [], '引用'),
        ],
        messageIds: [...history.map(entry => entry.messageId), last.message.messageId],
        replyTarget, imageDraft: last.state.imageDraft,
      })
      : await followupWithImageFallback({
        agent: record.agent,
        body: body,
        imageBlocks: imageBlocks,
        makeUserMessage: makeUserMessage,
        logger: log,
      });
    if (delivery && delivery.ok === false) throw new Error(delivery.error || 'followup 失败');
    try {
      if (typeof whenIdle === 'function') await whenIdle(peerKey);
      else await record.agent.whenIdle();
    } catch (err) {
      log.warn('adaptive whenIdle rejected: ' + errText(err));
    }
    // 等待回复期间可能已收到新消息或强制触发，不能清掉新一轮的历史。
    if (!active() || peers.get(peerKey)?.messages.length) return true;
    try {
      if (typeof clearHistory === 'function') clearHistory('group', peerId);
      else if (historyStore) clearGroupHistory(historyStore, config.appId, peerId);
    } catch (err) {
      log.warn('adaptive 清群历史失败: ' + errText(err));
    }
    log.info('adaptive 触发: ' + peerKey + ' 批次 ' + batch.length + ' 条');
    return true;
  }

  /** 一次 flush 尝试（timer 回调 / retry 都走这里；所有异常内部消化）。 */
  async function runFlush(peerKey) {
    if (disposed) return;
    const peer = peers.get(peerKey);
    if (!peer) return;
    if (peer.messages.length === 0) {
      clearPeerTimers(peer);
      maybeDeletePeer(peerKey, peer);
      return;
    }
    const replySettings = readReplySettings(peerKey);
    // 模式切走 / 总开关关闭：清空该 peer 缓冲（flush 兜底）
    if (!replySettings.enabled || !replySettings.groupEnabled || replySettings.groupMode !== 'adaptive') {
      clearPeerTimers(peer);
      clearPeerMessages(peer);
      maybeDeletePeer(peerKey, peer);
      return;
    }
    // 串行：另一轮仍在跑 -> 300ms 后重试
    if (peer.running) {
      scheduleRetry(peerKey, peer, RUNNING_RETRY_MS);
      return;
    }
    // 冷却：顺延到冷却结束
    const current = now();
    if (peer.cooldownUntil > current) {
      scheduleRetry(peerKey, peer, peer.cooldownUntil - current);
      return;
    }
    // 相关性过滤：批次里没有问句/图片/视频/文件 -> 整批丢弃
    if (replySettings.adaptive.requireRelevance && !batchHasRelevance(peer.messages)) {
      log.debug('adaptive 批次无问句/媒体，丢弃: ' + peerKey);
      clearPeerTimers(peer);
      clearPeerMessages(peer);
      maybeDeletePeer(peerKey, peer);
      return;
    }

    const scope = peer.scope;
    const batch = peer.messages;
    peer.messages = [];
    peer.firstAt = 0;
    clearPeerTimers(peer);
    peer.running = true;
    const generation = peer.generation;
    // 授权失效后即使设置很快恢复，也不能让同一批次继续取图或投递。
    let cancelled = false;
    const active = () => {
      if (cancelled || disposed || peers.get(peerKey) !== peer || peer.generation !== generation) return false;
      const current = readReplySettings(peerKey);
      cancelled = !current.enabled || !current.groupEnabled || current.groupMode !== 'adaptive' || groupScope?.(peerKey) !== scope;
      return !cancelled;
    };
    try {
      const delivered = active() && await deliver(peerKey, batch, active);
      const finishedAt = now();
      if (delivered && active()) {
        stats.triggered = (Number(stats.triggered) || 0) + 1;
        stats.lastTriggerReason = 'adaptive';
        if (gateState) gateState.lastReplyAt = finishedAt;
        const cooldownMs = Math.max(0, replySettings.adaptive.cooldownSeconds) * 1000;
        peer.cooldownUntil = finishedAt + cooldownMs;
      }
    } catch (err) {
      log.error('adaptive 触发失败: ' + errText(err));
    } finally {
      peer.running = false;
      if (peers.get(peerKey) === peer) {
        if (peer.messages.length > 0) {
          scheduleDebounce(peerKey, peer);
          scheduleMaxWait(peerKey, peer);
        } else maybeDeletePeer(peerKey, peer);
      }
    }
  }

  // ── 对外 API ────────────────────────────────────────────
  /** 把一条已触发 buffer 的消息放进该 peer 的批次并（重）启定时器。 */
  function buffer(ctx) {
    if (disposed) return;
    try {
      if (!ctx || !ctx.message) return;
      const message = ctx.message;
      if (message.kind !== 'group') return;
      const peerId = message.groupOpenid;
      if (!peerId) return;
      const peerKey = 'group:' + peerId;
      const scope = groupScope?.(peerKey);
      if (scope === null) {
        clear(peerKey);
        return;
      }
      // 旧消息可能晚于换档后的新消息到达此处，不清理已建立的新批次。
      if (groupScope && ctx.state?.groupScope !== scope) return;
      let peer = peers.get(peerKey);
      if (peer && peer.scope !== scope) {
        clearPeerTimers(peer);
        clearPeerMessages(peer);
        peer.cooldownUntil = 0;
      }
      if (!peer) {
        peer = createPeer(peerKey);
        peers.set(peerKey, peer);
        enforcePeerLimit(peerKey);
      }
      peer.scope = scope;
      const at = now();
      // 不保留 SDK ctx、调试句柄和每次入站的历史副本。
      const { quote, mention, imageDraft, origin } = ctx.state ?? {};
      peer.messages.push({ message, replyTarget: ctx.replyTarget, state: { quote, mention, imageDraft, origin }, at });
      if (peer.messages.length > MAX_BATCH) {
        peer.messages.splice(0, peer.messages.length - MAX_BATCH);
      }
      if (!peer.firstAt) peer.firstAt = at;
      peer.lastAt = at;
      scheduleDebounce(peerKey, peer);
      scheduleMaxWait(peerKey, peer);
      log.debug('adaptive 缓冲: ' + peerKey + ' 共 ' + peer.messages.length + ' 条');
    } catch (err) {
      log.warn('adaptive buffer 失败: ' + errText(err));
    }
  }

  /**
   * 强制触发（@/回复/关键词/命令）后调用：清空该 peer 缓冲并进入冷却，
   * 避免刚被强制回复又立刻攒批再回一次。
   */
  function noteForcedTrigger(peerKey) {
    if (disposed || !peerKey || !String(peerKey).startsWith('group:')) return;
    try {
      const peerKeyStr = String(peerKey);
      const replySettings = readReplySettings(peerKeyStr);
      let peer = peers.get(peerKeyStr);
      // 非 adaptive 模式且没有现存缓冲/冷却态：无需创建 peer（避免非 adaptive 模式无界增长）
      if (!peer && replySettings.groupMode !== 'adaptive') return;
      if (!peer) {
        peer = createPeer(peerKeyStr);
        peers.set(peerKeyStr, peer);
        enforcePeerLimit(peerKeyStr);
      }
      clearPeerTimers(peer);
      clearPeerMessages(peer);
      peer.scope = groupScope?.(peerKeyStr);
      peer.cooldownUntil = now() + Math.max(0, replySettings.adaptive.cooldownSeconds) * 1000;
      log.debug('adaptive 强制触发，清空缓冲并进入冷却: ' + peerKeyStr);
    } catch (err) {
      log.warn('adaptive noteForcedTrigger 失败: ' + errText(err));
    }
  }

  /** 清空单个 peer（不传则清空全部）的缓冲与定时器。 */
  function clear(peerKey) {
    try {
      if (peerKey) {
        const peer = peers.get(String(peerKey));
        if (peer) {
          clearPeerTimers(peer);
          clearPeerMessages(peer);
          peers.delete(String(peerKey));
        }
        return;
      }
      clearAll();
    } catch (err) {
      log.warn('adaptive clear 失败: ' + errText(err));
    }
  }

  /** 清空全部 peer 缓冲与定时器（bot stop / 模式切换 / 卸载时调用）。 */
  function clearAll() {
    try {
      for (const peer of peers.values()) {
        clearPeerTimers(peer);
        clearPeerMessages(peer);
      }
      peers.clear();
    } catch (err) {
      log.warn('adaptive clearAll 失败: ' + errText(err));
    }
  }

  /** 缓冲快照（形状与 gate.pendingSnapshot 一致，便于 botState().pending 合并）。 */
  function pendingSnapshot() {
    const current = now();
    const out = [];
    for (const [peerKey, peer] of peers) {
      if (!peer || peer.messages.length === 0) continue;
      const oldestAt = Number.isFinite(peer.firstAt) && peer.firstAt > 0 ? peer.firstAt : current;
      out.push({
        peerKey: peerKey,
        scope: 'group',
        peerId: peer.peerId,
        count: peer.messages.length,
        oldestAt: oldestAt,
        waitingMs: Math.max(0, current - oldestAt),
        lastSkipAt: Number(peer.lastAt) || 0,
      });
    }
    out.sort((a, b) => b.waitingMs - a.waitingMs);
    return out;
  }

  /** 卸载：清理全部定时器并停止接受新缓冲。 */
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearAll();
  }

  return {
    buffer: buffer,
    noteForcedTrigger: noteForcedTrigger,
    clear: clear,
    clearAll: clearAll,
    pendingSnapshot: pendingSnapshot,
    dispose: dispose,
  };
}

export default createAdaptiveScheduler;
