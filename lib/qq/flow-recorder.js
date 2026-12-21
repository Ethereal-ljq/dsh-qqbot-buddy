/**
 * qq/flow-recorder —— 门控之前的「全量群消息」落库中间件。
 *
 * 为什么需要它：
 *   对话流水（message-log）在频率门控后按触发的轮次写入，
 *   群分析和日报还需要没有触发回复的群消息。
 *
 * 位置：
 *   errorHandler → stats → messageFilter → accessPolicy → quoteRef
 *   → mentionGate → contentSanitizer → historyBuffer → **flowRecorder** → rateLimiter → 命令 → 频率门控
 *
 *   放在 contentSanitizer 之后：正文已去掉 @marker/表情标签；
 *   放在频率门控之前：@ 没 @ bot、会不会回复，都不影响入库。
 *
 * 正文口径：
 *   复用 inbound 的 assembleAgentBody，但以 c2c 形态组装（不带「[昵称 (openid)]」前缀、
 *   不带 [Chat history] 历史块、不带采样提示），发言人与 openid 走数据库列。
 *   群历史与全量流水使用同一份未下载附件的快照。
 */
import { messageSnapshot } from './inbound.js';
import { appendFlowRecord } from './flow-log.js';

/** 读 peer 生效设置（与 middleware.js 的 readSettings 同一语义）。 */
function readPeerSettings(settings, peer) {
  try {
    if (settings && typeof settings.forPeer === 'function') return settings.forPeer(peer) || {};
    return (settings && typeof settings.get === 'function' ? settings.get() : null) || {};
  } catch {
    return {};
  }
}

/**
 * 创建全量群消息流水中间件。
 * @param {object} args
 * @param {object} args.flow createFlowStore() 返回的 store（缺失时返回 null，装配侧跳过）
 * @param {string} args.botId
 * @param {object} args.settings settings-store（按 peer 读 messages.*）
 * @param {object} [args.sentTracker] 已发送消息跟踪器（过滤机器人自己的回声）
 * @param {object} [args.logger]
 * @param {Function} [args.assemble] 正文组装函数（测试可注入）
 * @returns {Function|null} 中间件；依赖不全时返回 null
 */
export function createFlowRecorder({
  flow,
  botId,
  settings,
  sentTracker,
  logger,
  assemble = messageSnapshot,
} = {}) {
  const log = logger || console;
  const owner = String(botId || '');
  if (!flow || typeof flow.append !== 'function' || owner === '' || typeof assemble !== 'function') {
    return null;
  }

  function record(ctx) {
    try {
      const msg = ctx && ctx.message;
      if (!msg || msg.kind !== 'group' || !msg.groupOpenid) return;
      const peer = 'group:' + msg.groupOpenid;
      const config = readPeerSettings(settings, peer);
      const messagesCfg = config && typeof config.messages === 'object' ? config.messages : {};
      // 总开关（messages.enabled）与全量开关（messages.captureFlow）都要开
      if (messagesCfg.enabled === false || messagesCfg.captureFlow === false) return;
      // 机器人自己的回声：SDK 标了 senderIsBot，或 messageId 命中已发送跟踪器
      if (msg.senderIsBot === true) return;
      if (msg.messageId && sentTracker && typeof sentTracker.hasId === 'function' && sentTracker.hasId(msg.messageId, peer)) {
        return;
      }
      const state = ctx.state && typeof ctx.state === 'object' ? ctx.state : {};
      if (state.origin?.permissions?.shared('history.flow') === false ||
          state.origin?.permissions?.shared('history.record') === false) return;
      // c2c 形态：只保留正文/媒体/引用/转发，不拼发言人与历史块（列里已有）
      const body = state.historyBody ?? assemble({ message: msg, state, sentTracker, scope: 'c2c', logger: log });
      if (typeof body === 'string' && body.trim() !== '') {
        appendFlowRecord({ flow, botId: owner, peer, message: msg, body, logger: log });
      }
    } catch {
      log.warn?.('群消息流水记录失败，继续处理消息');
    }
  }
  return function flowRecorder(ctx, next) {
    record(ctx);
    return next();
  };
}

export default createFlowRecorder;
