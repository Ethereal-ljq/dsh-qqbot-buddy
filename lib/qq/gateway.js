/**
 * gateway —— v2 QQ 传输层工厂（唯一入口）。
 *
 * 契约见 docs/TRANSPORT-CONTRACT.md：
 *   createQqTransportFactory({ ctx, runtime, logger, sdk? }) -> (botRuntime) => { start(), stop() }
 *
 * 与 v1 gateway 的差异（只改接线）：
 *   - 生命周期交给 host：v1 一个 gateway 管一个 bot 并可热重连；v2 host/agent.js 的
 *     BotRuntime 为每个 bot 持有 transport，start()/stop() 由 host 调用；
 *   - 会话管理交给 host：v1 的 SessionManager 换成 BotRuntime + session-adapter；
 *   - 设置按 peer 现读：v1 settings 单例换成 settings.forPeer(peer)（作用域绑定/配置档）；
 *   - 发送入口交给 BotRuntime.followup(peer, {text, imageBlocks})；
 *   - 工具/记忆/知识/群友库等 v1 副作用不在这里注册（M2/M4 各自负责），留 TODO 注释；
 *   - SDK 动态注入：生产动态 import @tencent-connect/qqbot-nodejs，测试注入假 SDK。
 */
import fs from 'node:fs';
import path from 'node:path';

import { formatPeer } from '../core/peer.js';
import { createConversationsStore } from '../core/conversations/store.js';
import { syncBotConversationsInfo } from './platform-info.js';
import { createAccessPolicy, allowsAccess } from './access.js';
import { createTurnAuthority, combineInputs } from './turn-authority.js';
import { createVoiceTranscriber } from './voice-asr.js';
import { peerInfo } from './middleware.js';
import { VERSION } from '../version.js';

import { createGateState } from './gate.js';
import { createReplayGuard } from './replay.js';
import { createSender } from './sender.js';
import { createSettingsView } from './settings.js';
import { createSessionAdapter } from './session-adapter.js';
import {
  setupMiddlewares,
  createHistoryStore,
  createReplyProbe,
  clearGroupHistory,
} from './middleware.js';
import { createCommandMiddleware } from './commands.js';
import { createAttachmentMiddleware } from './attachment.js';
import { createAdaptiveScheduler } from './adaptive.js';
import { assembleAgentBody, createInboundHandler, messageSnapshot } from './inbound.js';
import { createInboundProbe } from './inbound-probe.js';
import { createInboundTracer } from './inbound-trace.js';
import { createFlowRecorder } from './flow-recorder.js';
import { createQqDiagnostics } from './diagnostics.js';
import { createOutboundHandler, createSentTracker } from './outbound.js';
import { createRawEventHandler } from './events.js';
import { createInteractionHandler } from './interaction.js';
import { startMediaCleanup } from './media-cleaner.js';
import { startMessageCleanup } from './message-cleaner.js';
import { createImageRequests } from './image-requests.js';
import { createViewBudget, inlineGenerated } from './inline-image.js';
import { sendMediaSafely } from './media-send.js';

const DEFAULT_BASE_URL = 'https://api.bot.qq.com';

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

function buildUserAgent() {
  return 'qqbot-buddy/' + VERSION + ' (deepseek-harness)';
}

function baseUrlFromEnv(name) {
  const raw = process.env[name];
  const value = typeof raw === 'string' ? raw.trim() : '';
  const base = value !== '' ? value : DEFAULT_BASE_URL;
  return base.replace(/\/+$/, '');
}

/** SDK logger 适配：info 降级到 debug，避免 SDK 每条消息刷屏。 */
function sdkLoggerFrom(logger) {
  function debug(message, ...args) {
    // 事件正文可能包含临时媒体签名。入站诊断由脱敏采样提供。
    if (typeof message === 'string' && /^\[[^\]]+\] dispatch event: t=\S+ payload=/i.test(message)) return;
    logger.debug?.(message, ...args);
  }
  return {
    debug,
    info: debug,
    warn: (...args) => logger.warn?.(...args),
    error: (...args) => logger.error?.(...args),
  };
}

/** 动态加载 QQ SDK（未安装时给出可读错误，由 host 置 status=error）。 */
async function loadSdk() {
  try {
    return await import('@tencent-connect/qqbot-nodejs');
  } catch (err) {
    throw new Error('QQ SDK 不可用（缺少依赖 @tencent-connect/qqbot-nodejs，请先执行 npm install）: ' + errText(err));
  }
}

/** 尝试取 SDK 的 ReplyLimiter（生产用官方实现；失败由 sender 回落 vendored 实现）。 */
async function loadReplyLimiter(api) {
  if (api && typeof api.ReplyLimiter === 'function') return api.ReplyLimiter;
  try {
    const protocol = await import('@tencent-connect/qqbot-nodejs/protocol');
    if (protocol && typeof protocol.ReplyLimiter === 'function') return protocol.ReplyLimiter;
  } catch { /* 旧版 SDK 没有 ./protocol 子路径：sender 用 vendored 实现 */ }
  return undefined;
}

/**
 * 创建 QQ 传输层工厂。
 * @param {object} deps
 * @param {object} deps.ctx 插件上下文（用于 ctx.on('session/event')）
 * @param {object} deps.runtime 插件 runtime（cfg/config/logger/events/paths）
 * @param {object} deps.logger 日志对象
 * @param {object} [deps.sdk] 已加载的 QQ SDK 模块（测试注入假 SDK；生产省略 = 动态 import）
 * @param {Function} [deps.onNodeComparison] 隔离验收用的节点统计回调，默认不执行影子解析
 * @param {Set<string>} [deps.nodeMessageEntries] 隔离验收按 SDK 事件类型开启本条图文展示，默认关闭
 * @param {Function} [deps.onReportComparison] 隔离验收用的附件行统计回调
 * @param {Set<string>} [deps.nodeQuoteEntries] 隔离验收按 SDK 事件类型开启引用图文展示，默认关闭
 * @returns {(botRuntime: object) => {start:Function, stop:Function}}
 */
export function createQqTransportFactory({
  ctx, runtime, logger, sdk = null, readyTimeoutMs = 15000, onNodeComparison, onReportComparison, nodeQuoteEntries, nodeMessageEntries,
} = {}) {
  const log = logger || console;
  // start() 等待 READY 的上限（毫秒）；测试可注入更短的值。ERROR 事件会立即结算。
  const readyWaitMs = Number.isFinite(Number(readyTimeoutMs)) && Number(readyTimeoutMs) > 0
    ? Math.floor(Number(readyTimeoutMs))
    : 15000;

  return function createTransport(botRuntime) {
    if (!botRuntime) throw new Error('createQqTransport: 缺少 botRuntime');

    const botId = botRuntime.id;
    const settings = createSettingsView({ botRuntime });
    const manager = createSessionAdapter({ botRuntime, logger: log });
    const mediaDir = path.join(botRuntime.cwd || '.', 'media');
    const inboundProbe = createInboundProbe({
      debugEnabled: () => log.getLevel?.() === 'debug',
      logSample(sample) {
        const type = sample.upstream?.messageType ?? sample.sdk.messageType;
        const message = 'QQ 入站诊断 ' + (sample.eventType || '消息') + ' type=' + (type ?? '未知');
        const detail = JSON.stringify(sample);
        log.debug?.('[' + botId + '] ' + message + ' ' + detail);
        runtime?.events?.emit?.('log', { botId, level: 'debug', kind: 'qq.inbound', message, detail });
      },
    });

    const conversationsStore = runtime?.db ? createConversationsStore({ db: runtime.db }) : null;

    /** 部署级配置 + 本 bot 的 appId（准入已由按 Bot 独立的 bot-access 实时热生效）。 */
    function deploymentConfig() {
      const cfg = runtime && runtime.cfg && typeof runtime.cfg === 'object' ? runtime.cfg : {};
      let access = cfg.access;
      if (conversationsStore) {
        const scoped = conversationsStore.getBotAccess(botId);
        access = {
          groupMode: scoped.group.mode,
          groupAllow: scoped.group.allow,
          c2cMode: scoped.c2c.mode,
          c2cAllow: scoped.c2c.allow,
        };
      }
      return Object.assign({}, cfg, { access, appId: credentials().appId });
    }

    /** 每次现读凭据：控制台改 appId/appSecret 后 restart 立即生效。 */
    function credentials() {
      let bot = botRuntime.bot && typeof botRuntime.bot === 'object' ? botRuntime.bot : {};
      try {
        if (runtime && runtime.config && typeof runtime.config.getBot === 'function') {
          const fresh = runtime.config.getBot(botId);
          if (fresh) bot = fresh;
        }
      } catch (err) {
        log.warn?.('读取机器人凭据失败，沿用快照: ' + errText(err));
      }
      return {
        appId: typeof bot.appId === 'string' ? bot.appId.trim() : '',
        appSecret: typeof bot.appSecret === 'string' ? bot.appSecret.trim() : '',
        name: typeof bot.name === 'string' ? bot.name.trim() : '',
      };
    }

    /** 日志/错误里的机器人标识：「昵称」(botId)。 */
    function botLabel(creds) {
      const info = creds && typeof creds === 'object' ? creds : credentials();
      const name = info.name !== undefined ? info.name : '';
      return (name !== '' ? '「' + name + '」' : '') + '(' + botId + ')';
    }

    /** SDK 错误描述：文案 + code（token 失效/参数错误时 code 是关键线索）。 */
    function describeSdkError(err) {
      const text = errText(err);
      const rawCode = err && (err.code !== undefined ? err.code : err.bizCode);
      const code = rawCode !== undefined && rawCode !== null && rawCode !== '' ? String(rawCode) : '';
      if (code === '100016' || /^Failed to get access_token:.*"code"\s*:\s*"?100016\b/.test(text)) {
        return 'QQ 拒绝应用凭据（100016）。请先核对 AppID，在机器人主页选择「扫码重新授权」，或在「编辑机器人」中填写最新的 AppSecret。';
      }
      return code !== '' ? text + '（code=' + code + '）' : text;
    }

    /**
     * READY 超时错误：一次性给出「谁、等多久、下一步查什么、最近错误」，
     * 控制台/日志直接可读（真机部署最常见的三类原因都列出来）。
     */
    function buildReadyTimeoutError(creds) {
      const waitText = readyWaitMs >= 1000 ? Math.round(readyWaitMs / 1000) + ' 秒' : readyWaitMs + ' 毫秒';
      const parts = [
        'QQ 连接超时：' + waitText + ' 内未收到 READY'
          + '（机器人 ' + botLabel(creds) + ', appId=' + (creds.appId || '(空)') + '）',
        '排查顺序：1) 控制台「机器人」页确认 AppID/AppSecret 与 QQ 开放平台一致；'
          + '2) 本机可访问 api.bot.qq.com（或已用 QQBOT_BASE_URL 配代理）；'
          + '3) QQ 开放平台里机器人状态正常、已开通消息权限；'
          + '4) 刚改过凭据的话重启该机器人。',
      ];
      if (lastError) parts.push('最近一次 SDK 错误：' + lastError);
      return new Error(parts.join('；'));
    }

    // ── 运行期状态（一次 transport 实例内共享） ──────────────
    const gateState = createGateState();
    const stats = { received: 0, triggered: 0, skipped: 0, replies: 0, lastReplyAt: 0 };
    const diagnostics = createQqDiagnostics(stats, notice => {
      runtime?.events?.emit?.('qq/turn', { botId, ...notice });
    });
    const replay = createReplayGuard({ db: runtime?.db, botId, logger: log });
    const replyBudgets = new Map(); // scope -> ReplyLimiter（跨 start/stop 保留，重连不清零）

    let config = deploymentConfig();
    let loadedAccess;
    let historyStore = null;
    let sender = null;
    let adaptive = null;
    let inbound = null;
    let outbound = null;
    let commandMiddleware = null;
    let imageRequests = null;
    let attachmentMiddleware = null;
    let interactionHandler = null;
    let rawEventHandler = null;
    let instance = null;
    let offSessionEvent = null;
    let stopMediaCleanup = null;
    /** 消息流水保留期清理的停止句柄（v2 transport.stop() 调用）。 */
    let stopMessageCleanup = null;
    let ready = false;
    let state = 'idle';
    let reconnects = 0;
    let lastCloseCode = null;
    let lastConnectedAt = null;
    let previousAck = null;
    function connection() {
      const ack = instance?.lastHeartbeatAt;
      const fresh = state === 'connected' && Number.isSafeInteger(ack) && ack > 0 && ack !== previousAck;
      const ping = instance?.ping;
      return {
        state, reconnects, lastCloseCode, lastConnectedAt,
        lastHeartbeatAt: fresh ? ack : null,
        pingMs: fresh && Number.isFinite(ping) && ping >= 0 ? ping : null,
      };
    }
    function publish(next) {
      state = next;
      if (next === 'connected') lastConnectedAt = Date.now();
      runtime?.events?.emit?.('bot/status', { botId, connection: connection() });
    }
    let startedAt = 0;
    let lastError = '';
    /** start() 等待 READY/ERROR 的同步器（SDK 的 start() 是长连接，不能直接 await）。 */
    let readyWaiter = null;

    function settleReady(error) {
      const waiter = readyWaiter;
      if (!waiter) return;
      if (error) waiter.reject(error); else waiter.resolve();
    }

    /** 当前 QQBot 实例（sender/命令/rawEvent 通过闭包跟随，不缓存快照）。 */
    function currentBot() {
      return instance;
    }

    /**
     * 媒体发送适配器（qqbot_send_file 工具用）：按扩展名分发到 SDK 的
     * sendImage/sendVideo/sendVoice/sendFile，并复用 media-send 的安全兜底
     * （只有「确定未送达」才主动重发；「可能已送达」抛 UNKNOWN_DELIVERY）。
     */
    const mediaSender = {
      sendImage: (target, source) => requireInstance('sendImage')(target, source),
      sendVideo: (target, source) => requireInstance('sendVideo')(target, source),
      sendVoice: (target, source) => requireInstance('sendVoice')(target, source),
      sendFile: (target, source, opts) => requireInstance('sendFile')(target, source, opts),
    };

    function requireInstance(method) {
      if (!instance) throw new Error('QQ 机器人尚未就绪（缺少 ' + method + ' 通道）');
      return (target, source, opts) => sendMediaSafely(instance, method, target, source, opts, log);
    }

    /**
     * 入站最终投递：BotRuntime.followup(peer, {text, imageBlocks})。
     * 图片降级在宿主构造消息时完成。入箱结果不确定时不得重投。
     */
    async function deliver({ peer, body, imageBlocks = [], record, message, messageIds, replyTarget, senderAvatar, referenceFiles, privateBatch, imageDraft, origins, recallQuery: explicitRecallQuery } = {}) {
      const authority = origins?.some(Boolean) ? combineInputs(origins, peer, replyTarget) : null;
      if (runtime?.cfgBase && !authority) return { ok: false, error: '入站权限或目标已变化' };
      const text = typeof body === 'string' ? body : String(body ?? '');
      let blocks = Array.isArray(imageBlocks) ? imageBlocks : [];
      let imageResult;
      // 本轮用户原话 + 发送者：prompt 召回（记忆/知识/群友）必须用短 query，
      // 不能用拼了 Chat history / Image 路径的整包 body，否则 FTS 零命中或发图误召回。
      // 优先使用入站提取好的 recallQuery（含语音 ASR 转写）；未传时从 message.content + 语音 asr_refer_text 提取。
      let recallQuery;
      if (typeof explicitRecallQuery === 'string') {
        recallQuery = explicitRecallQuery;
      } else if (message && typeof message === 'object') {
        const parts = [];
        if (typeof message.content === 'string' && message.content.trim() !== '') parts.push(message.content.trim());
        const atts = Array.isArray(message.attachments) ? message.attachments : [];
        for (const att of atts) {
          if (att && typeof att.asr_refer_text === 'string' && att.asr_refer_text.trim() !== '') {
            parts.push(att.asr_refer_text.trim());
          }
        }
        recallQuery = parts.join(' ').trim();
      } else {
        recallQuery = undefined;
      }
      const senderId = authority ? authority.sender : message?.senderId || '';
      if (authority?.mixed) {
        senderAvatar = referenceFiles = imageDraft = undefined;
      } else if (replyTarget?.msgId && peer === replyTarget.scope + ':' + replyTarget.targetId) {
        const candidates = (input, files, text, draft, allowImplicit = true) => imageRequests?.candidates?.({
          peer, senderId, agent: record?.agent, message: input, files, text, imageDraft: draft, allowImplicit,
        }) ?? files;
        if (privateBatch) {
          // 每条按自己的 msgIdx 和 refMsgIdx 登记。纯文字批次最多回查一次，不能给同批其它图额外补位。
          const implicit = !referenceFiles.length && !privateBatch.some(e => e.message.refMsgIdx || e.message.quoteConflict);
          referenceFiles = privateBatch.flatMap(({ message: input, files = [], recall }, i) => {
            const text = implicit && i === 0 ? recallQuery : input.refMsgIdx ? recall : '';
            return candidates(input, files, text, input === message ? imageDraft : undefined, implicit && i === 0)
              .map(file => ({ ...file, label: '第' + (i + 1) + '条·' + file.label }));
          });
        } else referenceFiles = candidates(message, referenceFiles, recallQuery, imageDraft, true);
        const agent = record?.agent;
        const service = imageRequests;
        const reserveView = createViewBudget({ manager, record: { peer, agent }, blocks, config,
          settings: settings.forPeerAsStore(peer) });
        service?.bindImageInput({ peer, senderId, agent, msgId: replyTarget.msgId, files: referenceFiles, reserveView });
        if (service && authority) {
          blocks = await inlineGenerated(blocks, referenceFiles, reserveView,
            () => service === imageRequests && service.canInline(peer, agent, authority));
          // 与记忆召回分开，直到入箱前才读取，避免召回或工具准备期间过期。
          imageResult = () => service === imageRequests && service.resultForTurn({
            peer, senderId, agent, message, files:referenceFiles, text:recallQuery, authority,
          });
        }
      }
      const result = await replay.submit(config.appId, peer, messageIds ?? message?.messageId, stage =>
        botRuntime.followup(peer, { text, imageBlocks: blocks, recallQuery, senderId, replyTarget, senderAvatar, referenceFiles, imageDraft, imageResult,
          ...(authority ? { authority } : {}),
          ...(stage ? { beforeInbox: stage } : {}) }));
      return result || { ok: false, error: 'followup 失败' };
    }

    /** 等当前 turn 结束（同 peer 串行）。 */
    async function whenIdle(peer) {
      if (botRuntime && typeof botRuntime.whenIdle === 'function') return botRuntime.whenIdle(peer);
    }

    /**
     * 互动回调（按钮/快捷菜单）投喂：把按钮数据当一条用户消息。
     * v1 走 manager.getOrCreate + agent.followup + whenIdle；v2 统一走 BotRuntime。
     */
    async function feedInteraction(guard, { scope, peerId, text, eventId, origin } = {}) {
      if (!scope || !peerId || !text) return;
      const peer = formatPeer(scope, peerId);
      if (peer === '') return;
      const replyTarget = { scope, targetId: peerId, ...(eventId ? { eventId } : {}) };
      const authority = origin && combineInputs([origin], peer, replyTarget);
      if (runtime?.cfgBase && !authority) return false;
      // 互动和普通消息使用独立的摘要空间。ACK 仍按每次回调处理。
      const { account, duplicate } = guard;
      if (duplicate(peer, eventId)) return false;
      let accepted = false;
      try {
        if (await replay.recover(account, peer, eventId, async () =>
          (await botRuntime.getOrCreate(peer)).agent.session)) {
          accepted = true;
          return false;
        }
        const result = await replay.submit(account, peer, eventId, stage => botRuntime.followup(peer, {
          text: '[按钮] ' + text,
          replyTarget,
          ...(authority ? { authority, senderId: authority.sender } : {}),
          ...(stage ? { beforeInbox: stage } : {}),
        }));
        accepted = !!result?.ok;
        if (!accepted) return false;
      } finally {
        if (!accepted) duplicate.forget(peer, eventId);
      }
      try {
        await whenIdle(peer);
      } catch { /* 投递已成功，等空闲失败只影响串行体验 */ }
    }

    /** 构建 QQBot 实例（不启动）。 */
    function createBotInstance(api, creds) {
      return new api.QQBot({
        appId: creds.appId,
        appSecret: creds.appSecret,
        transport: 'websocket',
        baseUrl: baseUrlFromEnv('QQBOT_BASE_URL'),
        tokenBaseUrl: baseUrlFromEnv('QQBOT_TOKEN_BASE_URL'),
        userAgent: buildUserAgent(),
        logger: sdkLoggerFrom(log),
      });
    }

    /** 订阅 session/event（出站）。只订阅一次；stop 时取消。 */
    function attachSessionEvents() {
      if (offSessionEvent) {
        try { offSessionEvent(); } catch { /* 忽略 */ }
        offSessionEvent = null;
      }
      if (!ctx || typeof ctx.on !== 'function' || typeof outbound !== 'function') return;
      try {
        const disposer = ctx.on('session/event', outbound);
        offSessionEvent = typeof disposer === 'function' ? disposer : null;
        return;
      } catch (err) {
        log.warn?.('订阅 session/event 失败: ' + errText(err));
      }
    }

    /** 组装全部协作者 + QQBot 实例 + 中间件链 + 事件处理。 */
    async function bootstrap(api, signal) {
      if (conversationsStore && (runtime?.cfg?.access || runtime?.cfgBase?.access)) {
        try { conversationsStore.runAccessCutover(runtime.cfg?.access || runtime.cfgBase?.access); } catch { /* ignore */ }
      }
      config = deploymentConfig();
      loadedAccess = createAccessPolicy(config.access);
      const checkAccess = conversationsStore
        ? (kind, openid, senderId) => conversationsStore.checkAccess(botId, kind, openid, { senderId })
        : null;
      // 新的 QQ 连接不继承旧连接的发件证据。SDK 内部断线恢复沿用同一份记录。
      const sentTracker = createSentTracker();
      const replyProbe = createReplyProbe({ sentTracker });
      historyStore = createHistoryStore(api);
      const ReplyLimiter = await loadReplyLimiter(api);
      signal?.throwIfAborted();

      sender = createSender({
        getBot: currentBot,
        logger: log,
        settings,
        stats,
        budgets: replyBudgets,
        ...(ReplyLimiter ? { ReplyLimiter } : {}),
      });

      // 入站查重和获得 DSH 写权之间，另一宿主可能已完成投递并退出。
      const appId = config.appId;
      const authority = runtime?.db && typeof runtime?.config?.listProfiles === 'function' ? createTurnAuthority({
        botId, appId, db: runtime.db,
        connected: () => instance === connectedBot && !botRuntime.retired && !botRuntime.disposing,
      }) : null;
      // 群消息可能在 SDK 历史和自适应批次中等待。无配置档时仍按会话代次隔离。
      function groupScope(peer) {
        try {
          if (authority) return authority.stamp(peer);
          const bot = runtime.config.getBot(botId);
          if (botRuntime.retired || botRuntime.disposing || bot?.enabled === false || bot?.appId !== appId) return null;
          const epoch = botRuntime.readEpoch ? botRuntime.readEpoch(peer, { strict: true }) : 0;
          if (!Number.isSafeInteger(epoch) || epoch < 0) return null;
          const profile = runtime.config.resolveProfile?.(botId, peer)?.profile?.id;
          return JSON.stringify([profile ?? null, epoch]);
        } catch { return null; }
      }
      const duplicate = replay.connection(appId);
      const alreadyDelivered = runtime?.db
        ? (record, id) => replay.recover(appId, record.peer, id, () => record.agent.session)
        : undefined;
      const filterBatch = alreadyDelivered && (async (peer, batch) => {
        try {
          if (authority) batch = batch.filter(entry => entry.state.origin?.current());
          if (!batch.length) return [];
          const record = await botRuntime.getOrCreate(peer);
          const seen = await Promise.all(batch.map(entry => alreadyDelivered(record, entry.message.messageId)));
          return batch.filter((entry, index) => !seen[index] && (!authority || entry.state.origin?.current()));
        } catch (err) {
          for (const entry of batch) duplicate.forget(peer, entry.message.messageId);
          throw err;
        }
      });
      adaptive = createAdaptiveScheduler({
        messages: runtime?.messages,
        filterBatch,
        sentTracker,
        groupScope,
        botId,
        getBot: currentBot,
        manager,
        config,
        settings,
        gateState,
        stats,
        logger: log,
        mediaDir,
        historyStore,
        deliver,
        whenIdle,
        clearHistory: (scope, peerId) => clearGroupHistory(historyStore, config.appId, peerId),
      });

      inbound = createInboundHandler({
        alreadyDelivered,
        handledByOwner(peer, id) {
          const status = replay.status(appId, peer, id);
          if (status === 'pending') duplicate.forget(peer, id);
          return status !== 'unknown';
        },
        isCurrent: () => instance === connectedBot,
        config,
        logger: log,
        manager,
        settings,
        stats,
        historyStore,
        botId,
        // 群友库自动收录（v2 runtime.members 已装配；缺失时 inbound 内部自动跳过）
        members: runtime && runtime.members ? runtime.members : undefined,
        db: runtime && runtime.db ? runtime.db : undefined,
        getSender: () => sender,
        deliver,
        whenIdle,
        // 消息流水（L0）：runtime.messages 由 index.js 装配；缺失时 inbound 内部自动跳过
        messages: runtime && runtime.messages ? runtime.messages : undefined,
        // 引用渲染要认出「引用了机器人自己说的话」：机器人发出的消息不进 quoteRef store，
        // 优先查同会话发送回执，缺作者时才回退到文字。
        sentTracker,
      });

      let attachments;
      try { attachments = ctx.get?.('attachments'); } catch { /* 未安装时不允许提交 */ }
      imageRequests = createImageRequests({ botRuntime, runtime, appId, mediaDir, attachments, authority, sentTracker, sender, config,
        sendImage: mediaSender.sendImage, logger: log });
      commandMiddleware = createCommandMiddleware({
        getImageDraft: imageRequests.draftForTurn,
        imageRequests,
        settings,
        manager,
        logger: log,
        stats,
        getBot: currentBot,
        adaptive,
        getSender: () => sender,
        getMediaSender: () => mediaSender,
        getVisibility: (peer, permissions) => botRuntime.visibility(peer, permissions),
        // /daily：生成当天群日报（手动触发，避免等定时）
        daily: runtime && runtime.daily ? runtime.daily : null,
        botId,
      });

      const voiceTranscriber = runtime && runtime.asr
        ? createVoiceTranscriber({
          asr: runtime.asr,
          logger: log,
          getSettings: (message) => {
            try {
              const { scope, peerId } = peerInfo(message);
              return botRuntime.settingsFor(scope + ':' + peerId);
            } catch {
              return {};
            }
          },
        })
        : null;
      attachmentMiddleware = createAttachmentMiddleware({ config, logger: log, mediaDir, voiceTranscriber });

      const account = 'interaction:' + appId;
      const interactionGuard = { account, duplicate: replay.connection(account) };
      interactionHandler = createInteractionHandler({
        authority,
        checkAccess,
        access: config.access,
        manager,
        getSettings: () => settings.get(),
        logger: log,
        stats,
        getBot: currentBot,
        feedAgent: payload => feedInteraction(interactionGuard, payload),
      });

      // TODO(v2-M5): v2 设置 schema 暂无 welcome.*（加好友/入群欢迎语），events.js 里
      // 欢迎语开关因此默认关闭；控制台补设置项后在这里映射即可（事件/去重逻辑已就绪）。
      rawEventHandler = createRawEventHandler({
        getSender: () => sender,
        getSettings: () => settings.get(),
        logger: log,
        stats,
      });

      // 记忆提炼（M4 接线）：v2 的 collector 由 core/memory/collect.js 提供，显式传 botId；
      // outbound 会把完整转录放进 extra.transcript。未装配（runtime.memoryCollector=null）时跳过。
      const memoryCollector = runtime && runtime.memoryCollector ? runtime.memoryCollector : null;
      const collector = memoryCollector
        ? {
          noteTurnEnd(record, extra = {}) {
            try {
              // 提炼阈值读的是每 peer 生效设置（作用域绑定会随控制台改动热更新）
              if (record && typeof record.peer === 'string' && record.peer !== '') {
                record.settings = botRuntime.settingsFor(record.peer);
              }
            } catch { /* 设置读取失败时沿用会话创建时快照 */ }
            try {
              memoryCollector.noteTurnEnd(record, Object.assign({}, extra, { botId }));
            } catch (err) {
              log.warn?.('memory collector.noteTurnEnd 失败（忽略）: ' + errText(err));
            }
          },
        }
        : undefined;

      diagnostics.reset(true);
      outbound = createOutboundHandler({
        imageRequests,
        diagnostics,
        inboundProbe,
        config,
        logger: log,
        manager,
        stats,
        sentTracker,
        getBot: currentBot,
        collector,
        settings,
        getSender: () => sender,
        getMediaSender: () => mediaSender,
        // 消息流水（L0）：助手侧回复也落库，提炼/检索才有完整对话
        messages: runtime && runtime.messages ? runtime.messages : undefined,
      });

      const creds = credentials();
      const connectedBot = createBotInstance(api, creds);
      instance = connectedBot;

      // 全量群消息流水（门控之前）：未装配 flow store 时为 null，装配侧会跳过
      const flowRecorder = createFlowRecorder({
        flow: runtime && runtime.flow ? runtime.flow : null,
        botId,
        settings,
        sentTracker,
        logger: log,
      });

      const inboundTracer = createInboundTracer({
        botId,
        debugEnabled: () => log.getLevel?.() === 'debug',
        emit(record) {
          runtime?.events?.emit?.('qq/inbound', record);
        },
        renderPreview(mCtx) {
          const msg = mCtx && mCtx.message;
          if (!msg) return '';
          const { scope } = peerInfo(msg);
          return assembleAgentBody({ botId, appId: creds.appId, message: msg, state: mCtx.state || {}, scope, logger: log, sentTracker });
        },
      });

      setupMiddlewares(instance, {
        authority,
        checkAccess,
        onNodeComparison, onReportComparison, nodeQuoteEntries, nodeMessageEntries,
        groupScope,
        quoteCache: imageRequests.quoteCache,
        restoreGeneratedQuote: imageRequests.restoreGeneratedQuote,
        observeInbound: imageRequests.observeInbound,
        quoteImageScope: imageRequests.quoteImageScope,
        filterBatch,
        duplicate,
        recover: (peer, id) => replay.recover(creds.appId, peer, id, async () =>
          (await botRuntime.getOrCreate(peer)).agent.session),
        isCurrent: () => instance === connectedBot,
        config,
        settings,
        logger: log,
        botId,
        accessLog: runtime && runtime.accessLog ? runtime.accessLog : null,
        gateState,
        stats,
        sdk: api,
        historyStore,
        historyBody: ctx => messageSnapshot({ message: ctx.message, state: ctx.state, sentTracker }),
        commandMiddleware,
        attachmentMiddleware,
        replyProbe,
        adaptive,
        flowRecorder,
        inboundProbe,
        inboundTracer,
      });

      // 入站：中间件链走完后交给 agent（契约：botRuntime.followup）
      instance.on('message', (mCtx) => {
        // SDK 等待监听器的返回值才会维持同会话锁，直到 inbound 等完 whenIdle。
        return Promise.resolve()
          .then(() => { if (instance === connectedBot) return inbound(mCtx); })
          .catch((err) => log.error?.('入站消息处理失败: ' + errText(err)));
      });

      // 互动回调：按钮 ack + 投喂 / 反馈 / 清空会话
      instance.on('interaction', (iCtx, event) => {
        Promise.resolve()
          .then(() => { if (instance === connectedBot) return interactionHandler(iCtx, event); })
          .catch((err) => log.warn?.('互动回调处理失败: ' + errText(err)));
      });

      // 生命周期事件（加好友/入群/主动消息许可）
      instance.on('rawEvent', (eventCtx) => {
        Promise.resolve()
          .then(() => { if (instance === connectedBot) return rawEventHandler(eventCtx); })
          .catch((err) => log.warn?.('rawEvent 处理失败: ' + errText(err)));
      });

      instance.on('error', (err) => {
        if (instance !== connectedBot) return;
        lastError = describeSdkError(err);
        const credsNow = credentials();
        log.error?.('QQBot 错误（机器人 ' + botLabel(credsNow) + ', appId=' + (credsNow.appId || '(空)') + '）: ' + lastError);
        // 连接建立前的 ERROR 视为启动失败（READY 之后只记日志，不影响已建立的连接）
        if (!ready) {
          settleReady(new Error('QQBot 连接失败（机器人 ' + botLabel(credsNow)
            + ', appId=' + (credsNow.appId || '(空)') + '）: ' + lastError));
        }
      });

      instance.on('connection', next => {
        if (instance !== connectedBot) return;
        // SDK 先发 connection，再发 ready/resumed/disconnected。后者才有完整的结果。
        if (next === 'resuming') publish('resuming');
        else if (next === 'connecting' && state === 'resuming') publish('reconnecting');
      });
      instance.on('ready', data => {
        if (instance !== connectedBot) return;
        // 只取当前应用 READY 自己的可选字段，不从群消息或其他机器人的作者推断。
        const appId = data?.app_id ?? data?.user?.app_id;
        if (data?.user?.bot === true && typeof data.user.avatar === 'string'
            && (appId == null || String(appId) === creds.appId) && credentials().appId === creds.appId) {
          try { runtime?.members?.avatars?.rememberBot?.(botId, creds.appId, data.user.avatar); }
          catch { /* 可选头像不影响 READY */ }
        }
        ready = true;
        startedAt = Date.now();
        lastError = '';
        publish('connected');
        log.info?.('QQ 机器人已就绪 (bot=' + botId + ', appId=' + credentials().appId + ')');
        settleReady();
      });

      // SDK 1.0.5+：resumed / disconnected 事件在旧版 handlers 表里不存在，on 会抛 TypeError
      try {
        instance.on('resumed', () => {
          if (instance !== connectedBot) return;
          ready = true;
          lastError = '';
          publish('connected');
          log.info?.('QQ 连接已恢复（session resumed）');
          settleReady();
        });
      } catch (err) {
        log.warn?.('当前 SDK 不支持 resumed 事件: ' + errText(err));
      }
      try {
        instance.on('disconnected', (event) => {
          if (instance !== connectedBot) return;
          ready = false;
          previousAck = connectedBot.lastHeartbeatAt ?? null;
          lastCloseCode = Number.isSafeInteger(event?.code) ? event.code : null;
          if (event?.willReconnect) reconnects++;
          publish(event?.willReconnect ? 'reconnecting' : 'disconnected');
          const detail = event
            ? 'code=' + (lastCloseCode ?? 'unknown')
            : 'unknown';
          if (event && event.willReconnect) {
            log.info?.('QQ 连接断开，正在重连: ' + detail);
            lastError = '';
          } else {
            log.error?.('QQ 连接永久断开: ' + detail);
            lastError = 'disconnected ' + detail;
          }
        });
      } catch (err) {
        log.warn?.('当前 SDK 不支持 disconnected 事件: ' + errText(err));
      }

      attachSessionEvents();

      // 媒体目录 + TTL 清理（stop 时停掉定时器）
      try { fs.mkdirSync(mediaDir, { recursive: true, mode: 0o755 }); } catch (err) {
        log.warn?.('创建媒体目录失败: ' + errText(err));
      }
      // 媒体缓存保留期：系统设置 media.ttlHours（0 = 永不清理；缺省用 cleaner 自带的 168h）。
      stopMediaCleanup = startMediaCleanup(null, { mediaDir, logger: log, ttlHours: config.media?.ttlHours });

      // 消息流水保留期清理（默认 14 天；messages.retainDays / messages.flowRetainDays 可改）
      try {
        const messagesCfg = settings.get().messages || {};
        const retainDays = Number(messagesCfg.retainDays);
        const flowRetainDays = Number(messagesCfg.flowRetainDays);
        stopMessageCleanup = startMessageCleanup(null, {
          botId,
          messages: runtime && runtime.messages ? runtime.messages : undefined,
          flow: runtime && runtime.flow ? runtime.flow : undefined,
          retainDays: Number.isFinite(retainDays) && retainDays > 0 ? retainDays : undefined,
          flowRetainDays: Number.isFinite(flowRetainDays) && flowRetainDays > 0 ? flowRetainDays : undefined,
          logger: log,
        });
      } catch (err) {
        log.warn?.('启动消息流水清理失败: ' + errText(err));
      }
    }

    /**
     * 建立 QQBot 连接、装中间件、订阅出站事件。
     * 失败直接 throw（host 会把该 bot 置 status=error，其他 bot 不受影响）。
     */
    async function start({ signal } = {}) {
      if (instance) return;
      signal?.throwIfAborted();
      const creds = credentials();
      if (creds.appId === '' || creds.appSecret === '') {
        // 无凭据：优雅失败 = 抛出可读错误，由 host 捕获并置 error，不产生未捕获异常。
        // 提示要能直接指导运维：缺哪个字段、去哪填、影响范围（只跳过 QQ 连接）。
        const missing = [];
        if (creds.appId === '') missing.push('AppID');
        if (creds.appSecret === '') missing.push('AppSecret');
        const hint = 'QQ 机器人 ' + botLabel(creds) + ' 缺少 ' + missing.join(' / ')
          + '：请在控制台「机器人」页填写 QQ 开放平台的 AppID 与 AppSecret 后重启该机器人。'
          + '本次仅跳过 QQ 连接（控制台可用，其它机器人不受影响）。';
        log.warn?.(hint);
        throw new Error(hint);
      }
      const api = sdk || await loadSdk();
      try {
        signal?.throwIfAborted();
        await bootstrap(api, signal);
        signal?.throwIfAborted();
      } catch (err) {
        // 装配中途失败：清掉已创建的资源（定时器/订阅/实例），再交给 host 置 error
        try { await stop(); } catch { /* 清理失败不掩盖原始错误 */ }
        throw err;
      }
      const started = instance;
      reconnects = 0;
      previousAck = lastCloseCode = lastConnectedAt = null;
      publish('connecting');
      log.info?.('正在启动 QQ 机器人 (bot=' + botId + ', appId=' + creds.appId + ', ua=' + buildUserAgent() + ')');

      // 先装好 READY/ERROR 同步器，再调用 SDK 的 start()（长连接，本身不会 resolve）
      const readyPromise = new Promise((resolve, reject) => {
        readyWaiter = { resolve, reject };
      });
      const onAbort = () => settleReady(signal.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (ready) settleReady();
      let timer = null;
      const timeoutPromise = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          reject(buildReadyTimeoutError(creds));
        }, readyWaitMs);
      });
      Promise.resolve()
        .then(() => { if (!signal?.aborted && instance === started) return started.start(); })
        .catch((err) => {
          if (instance !== started) return;
          ready = false;
          if (state !== 'disconnected') publish('disconnected');
          lastError = describeSdkError(err);
          log.error?.('QQBot 启动失败（机器人 ' + botLabel(creds) + ', appId=' + (creds.appId || '(空)') + '）: ' + lastError);
          settleReady(new Error('QQBot 启动失败（机器人 ' + botLabel(creds)
            + ', appId=' + (creds.appId || '(空)') + '）: ' + lastError));
        });

      try {
        await Promise.race([readyPromise, timeoutPromise]);
        // 机器人上线后在后台静默补全尚未填写名称的群名/私聊昵称（不阻塞启动，失败自动忽略）
        if (runtime?.db && started?.api && typeof started.api.get === 'function') {
          void syncBotConversationsInfo({
            bot: started,
            db: runtime.db,
            members: runtime.members,
            botId,
            appId: creds.appId,
            onlyMissingName: true,
            logger: log,
          }).catch(() => { /* 忽略平台接口权限或瞬时错误 */ });
        }
      } catch (err) {
        // 连接失败/超时：清理半连接资源，再交给 host 置 status=error
        if (!signal?.aborted) log.error?.('QQ 传输层启动失败: ' + errText(err));
        try { await stop(); } catch { /* 清理失败不掩盖原始错误 */ }
        throw err;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        readyWaiter = null;
      }
    }

    /** 断开连接、清理定时器与监听。可重复调用。 */
    async function stop() {
      imageRequests?.stop();
      imageRequests = null;
      inboundProbe.clear();
      diagnostics.reset(false);
      try { adaptive?.dispose?.(); } catch (err) { log.warn?.('释放 adaptive 失败: ' + errText(err)); }
      adaptive = null;
      if (offSessionEvent) {
        try { offSessionEvent(); } catch { /* 忽略 */ }
        offSessionEvent = null;
      }
      if (stopMessageCleanup) {
        try { stopMessageCleanup(); } catch (err) { log.warn?.('停止消息流水清理失败: ' + errText(err)); }
        stopMessageCleanup = null;
      }
      if (stopMediaCleanup) {
        try { stopMediaCleanup(); } catch (err) { log.warn?.('停止媒体清理失败: ' + errText(err)); }
        stopMediaCleanup = null;
      }
      const current = instance;
      instance = null;
      ready = false;
      if (current) publish('idle');
      startedAt = 0;
      readyWaiter = null;
      inbound = null;
      outbound = null;
      sender = null;
      if (current && typeof current.stop === 'function') {
        try { current.stop(); } catch (err) { log.warn?.('停止 QQBot 失败: ' + errText(err)); }
      }
    }

    /** 状态快照（调试/控制台可选）：不参与传输契约。 */
    function status() {
      return {
        botId,
        appId: credentials().appId,
        ready,
        startedAt,
        lastError,
        sessions: manager.size,
        stats: { ...stats },
        sender: sender && typeof sender.status === 'function' ? sender.status() : null,
      };
    }

    return {
      start,
      stop,
      status,
      // 仅向诊断调用方返回这个目标的判定。禁止将整份准入名单带入状态快照。
      inspectAccess(appId, scope, id, saved) {
        if (!ready || !loadedAccess || !instance) return null;
        if (appId !== config.appId) return { mismatch: true };
        const loaded = loadedAccess[scope];
        const expected = saved?.[scope];
        const ids = new Set(loaded.allow);
        return {
          mode: loaded.mode, allowed: allowsAccess(loadedAccess, scope, id), startedAt,
          synced: expected ? loaded.mode === expected.mode && ids.size === new Set(expected.allow).size
            && expected.allow.every(value => ids.has(value)) : null,
        };
      },
      connection,
      diagnostics: (opts) => ({ ready, connection: connection(), ...diagnostics.snapshot(opts) }),
      diagnosticsPeerContext: (peer, opts) => diagnostics.peerContext(peer, opts),
      diagnosticsSessionPeers: () => diagnostics.sessionPeerMap(),
      inboundProbe,
      // 只读调试句柄（host/控制台可选使用；不改变契约）
      get bot() { return instance; },
      get ready() { return ready; },
      /**
       * 工具层取用（lib/tools）：消息发送器（sender.js，含 sendCard/sendMarkdown/sendProactive）
       * 与媒体发送器（sendImage/sendVideo/sendVoice/sendFile）。按调用时现取，不缓存。
       */
      get messageSender() { return sender; },
      get mediaSender() { return mediaSender; },
      get imageRequests() { return imageRequests; },
    };
  };
}

export default createQqTransportFactory;
