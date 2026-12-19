/**
 * qq/inbound-trace —— 网关入站消息原始报文与处理后文本追踪器（仅 debug 级别生效）。
 *
 * 与 inbound-probe.js（供 HTTP API 用的脱敏形状采样）职责分离：
 * 本模块在中间件链最前端（errorHandler 之后、任何清洗/过滤之前）深拷贝网关下发的
 * 原始 payload 的脱敏副本（message.raw），并在消息经过 contentSanitizer / assembleAgentBody 后，
 * 连同最终送达 Agent 的处理后文本一起通过独立 SSE 事件（qq/inbound）推送给控制台。
 */
import { redactMediaText } from './media-redaction.js';

const MAX_STRING_LEN = 24000;
const MAX_ARRAY_LEN = 120;
const MAX_DEPTH = 10;

let seq = 0;

/** JSON 安全克隆，防止循环引用或极端超大字段撑爆 SSE 帧。 */
function safeClone(value, depth = 0, seen = new WeakSet(), inArk = false) {
  if (value === null || value === undefined) return value ?? null;
  const type = typeof value;
  if (type === 'boolean' || type === 'number') return value;
  if (type === 'string') {
    if (inArk && value.includes('//')) return '[已隐藏]';
    value = redactMediaText(value);
    if (value.length <= MAX_STRING_LEN) return value;
    return value.slice(0, MAX_STRING_LEN) + '\n…（已截断，总长 ' + value.length + ' 字符）';
  }
  if (type === 'bigint') return value.toString();
  if (type !== 'object') return undefined;
  if (depth >= MAX_DEPTH) return '[max-depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    const out = [];
    const limit = Math.min(value.length, MAX_ARRAY_LEN);
    for (let i = 0; i < limit; i += 1) {
      out.push(safeClone(value[i], depth + 1, seen, inArk));
    }
    if (value.length > MAX_ARRAY_LEN) {
      out.push('…（共 ' + value.length + ' 项，已截断）');
    }
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'function' || typeof v === 'symbol') continue;
    const hide = /^(?:url|voice_wav_url|rkey)$/i.test(k) || (inArk && /^(?:jump_url|preview|source_logo)$/i.test(k));
    const cloned = hide && v
      ? '[已隐藏]' : safeClone(v, depth + 1, seen, inArk || k === 'ark_data');
    if (cloned !== undefined) out[k] = cloned;
  }
  return out;
}

function classifyStop(reason, state) {
  const text = typeof reason === 'string' ? reason : '';
  if (state?.commandHandled || /^command/i.test(text)) {
    return { outcome: 'command', outcomeReason: text || 'command' };
  }
  if (/^frequency:adaptive/i.test(text)) {
    return { outcome: 'buffered', outcomeReason: text };
  }
  if (/^frequency:/i.test(text)) {
    return { outcome: 'skipped', outcomeReason: text };
  }
  if (/access|allowlist|disabled|denied|block/i.test(text)) {
    return { outcome: 'blocked', outcomeReason: text || 'accessPolicy' };
  }
  if (/dedup|echo|filter|duplicate/i.test(text)) {
    return { outcome: 'filtered', outcomeReason: text || 'messageFilter' };
  }
  if (/rate|limit/i.test(text)) {
    return { outcome: 'skipped', outcomeReason: text || 'rateLimiter' };
  }
  return { outcome: 'stopped', outcomeReason: text || 'stopped' };
}

/**
 * 创建网关入站追踪器。
 * @param {object} opts
 * @param {string} opts.botId
 * @param {() => boolean} opts.debugEnabled
 * @param {(record: object) => void} opts.emit
 * @param {(ctx: object) => string} [opts.renderPreview]
 */
export function createInboundTracer({ botId = '', debugEnabled, emit, renderPreview } = {}) {
  function begin(ctx) {
    if (debugEnabled?.() !== true) return null;
    const msg = ctx && ctx.message;
    if (!msg || typeof msg !== 'object') return null;

    const rawObj = msg.raw && typeof msg.raw === 'object' ? msg.raw : msg;
    const rawSnapshot = safeClone(rawObj);
    const rawContent = typeof msg.raw?.content === 'string'
      ? msg.raw.content
      : (typeof msg.content === 'string' ? msg.content : '');
    const rawType = msg.raw?.message_type ?? msg.msgType;

    seq += 1;
    const record = {
      id: (msg.messageId || 'msg') + '-' + Date.now() + '-' + seq,
      at: Date.now(),
      botId,
      eventType: typeof msg.rawEventType === 'string' ? msg.rawEventType : '',
      kind: typeof msg.kind === 'string' ? msg.kind : '',
      messageId: typeof msg.messageId === 'string' ? msg.messageId : '',
      messageType: Number.isSafeInteger(rawType) ? rawType : null,
      senderId: typeof msg.senderId === 'string' ? msg.senderId : '',
      senderName: typeof msg.senderName === 'string' ? msg.senderName : '',
      groupOpenid: typeof msg.groupOpenid === 'string' ? msg.groupOpenid : '',
      outcome: 'pending',
      outcomeReason: '',
      raw: rawSnapshot,
      rawContent,
      sanitizedContent: '',
      processedText: '',
    };

    let emitted = false;
    let hasSanitized = false;
    let reachedDownstream = false;

    function publish() {
      if (emitted) return;
      emitted = true;
      try {
        for (const key of Object.keys(record)) {
          if (typeof record[key] === 'string') record[key] = redactMediaText(record[key]);
        }
        emit?.(record);
      } catch { /* 调试追踪绝不影响主消息流 */ }
    }

    const handle = {
      recordSanitized(content) {
        hasSanitized = true;
        record.sanitizedContent = typeof content === 'string' ? content : '';
      },
      markDownstream() {
        reachedDownstream = true;
      },
      finishDelivered(body) {
        if (emitted) return;
        const text = typeof body === 'string' ? body : '';
        record.processedText = text;
        if (!hasSanitized && typeof ctx.message?.content === 'string') {
          record.sanitizedContent = ctx.message.content;
        }
        record.outcome = text ? 'delivered' : 'empty';
        record.outcomeReason = typeof ctx.state?.triggerReason === 'string' ? ctx.state.triggerReason : '';
        publish();
      },
      finishError(err) {
        if (emitted) return;
        record.outcome = 'error';
        record.outcomeReason = err instanceof Error ? err.message : String(err || 'error');
        publish();
      },
      finalizeMiddleware() {
        if (emitted) return;
        // 已进入 downstream（inbound.js）：由 finishDelivered 负责发出；
        // 但如果 downstream 因异常未调用 finishDelivered，用微小兜底保证不丢。
        if (reachedDownstream) return;
        const stopReason = ctx.stopReason ?? ctx._stopReason ?? '';
        const classified = classifyStop(stopReason, ctx.state);
        record.outcome = classified.outcome;
        record.outcomeReason = classified.outcomeReason;
        if (hasSanitized && typeof renderPreview === 'function') {
          try {
            record.processedText = String(renderPreview(ctx) || '');
          } catch { /* 预览渲染失败不影响主流程 */ }
        }
        publish();
      },
    };

    if (ctx.state && typeof ctx.state === 'object') {
      ctx.state.__inboundTrace = handle;
    }
    return handle;
  }

  return { begin };
}
