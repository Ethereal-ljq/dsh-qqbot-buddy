import { createHash } from 'node:crypto';
import { classifyContentType } from './attachment.js';
import { quotedImageLink, quotedReportImages } from './quote-images.js';

// 仅在采样窗口内比较同一机器人、同一会话的原消息，不保留 QQ 标识。
function messageKey(scope, peer, id) {
  if (typeof peer !== 'string' || !peer || typeof id !== 'string' || !id) return null;
  return createHash('sha256').update(JSON.stringify([scope, peer, id])).digest('hex');
}

const TTL_MS = 5 * 60 * 1000;
const MAX_DETAILS = 64;
const MAX_ELEMENT_DEPTH = 4;
const DEBUG_MESSAGE_TYPES = new Set([102, 103]);

function contentShape(value) {
  if (typeof value !== 'string') return null;
  const topLevelNumbers = [];
  let topLevelCount = 0;
  let nestedCount = 0;
  let attachmentLines = 0;
  let imageLines = 0;
  for (const line of value.split('\n')) {
    const text = line.trim();
    const topLevel = text.match(/^===\s*消息\s*(\d+)\s*===$/);
    if (topLevel) {
      topLevelCount++;
      const number = Number(topLevel[1]);
      if (topLevelNumbers.length < MAX_DETAILS && Number.isSafeInteger(number)) topLevelNumbers.push(number);
    }
    if (/^---\s*第\s*\d+\s*条\s*---$/.test(text)) nestedCount++;
    const attachment = text.match(/^\[附件\d+\]\s*类型:([^\s]+)/);
    if (attachment) {
      attachmentLines++;
      if (attachment[1] === '图片' || attachment[1] === '动图') imageLines++;
    }
  }
  return { length: value.length, topLevelCount, topLevelNumbers, nestedCount, attachmentLines, imageLines,
    containsLink: /\/\/[a-z0-9.-]+\//i.test(value), qqImageLink: !!quotedImageLink(value), reportImages: quotedReportImages(value).length };
}

function attachmentShape(value) {
  if (!Array.isArray(value)) return null;
  const kinds = { image: 0, video: 0, voice: 0, file: 0 };
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    kinds[classifyContentType(item.content_type ?? item.contentType)]++;
  }
  return { count: value.length, kinds };
}

function eventShape(messageType, content, attachments, elements, nodes, parallelNodes, refIdx) {
  let remaining = MAX_DETAILS;
  function listShape(list, depth) {
    if (!Array.isArray(list)) return null;
    const items = [];
    for (let index = 0; index < list.length && remaining > 0 && depth < MAX_ELEMENT_DEPTH; index++) {
      remaining--;
      const entry = list[index];
      items.push(entry && typeof entry === 'object' ? {
        messageType: Number.isSafeInteger(entry.message_type) ? entry.message_type : null,
        ...(refIdx && entry.msg_idx ? { matchesQuote: entry.msg_idx === refIdx } : {}),
        content: contentShape(entry.content),
        attachments: attachmentShape(entry.attachments),
        elements: listShape(entry.msg_elements, depth + 1),
        nodes: listShape(entry.msg_nodes, depth + 1),
      } : null);
    }
    return { count: list.length, items };
  }
  return {
    messageType: Number.isSafeInteger(messageType) ? messageType : null,
    content: contentShape(content),
    attachments: attachmentShape(attachments),
    elements: listShape(elements, 0),
    nodes: listShape(nodes, 0),
    // QQ 可能同时推送 [图片] 占位和引用附件，分别统计，不能把占位当成可下载的图片。
    ...(Array.isArray(parallelNodes) ? { parallelNodes: listShape(parallelNodes, 0) } : {}),
  };
}

// 独立采样与控制台共用计时和清除逻辑。每个实例只保留一个窗口。
export function createProbeWindow(onClear) {
  let active = null;
  let timer = null;

  function clear() {
    clearTimeout(timer);
    timer = null;
    const wasActive = !!active;
    active = null;
    if (wasActive) onClear?.();
  }

  function expireAfterWindow() {
    clearTimeout(timer);
    active.expiresAt = Date.now() + TTL_MS;
    timer = setTimeout(clear, TTL_MS);
    timer.unref();
  }

  function current() {
    if (active && active.expiresAt <= Date.now()) clear();
    return active;
  }

  function status(owner) {
    const request = current();
    if (!request || request.owner !== owner) return { status: 'idle' };
    const { expiresAt, scope, sample } = request;
    return sample ? { status: 'captured', scope, expiresAt, sample } : { status: 'armed', scope, expiresAt };
  }

  function arm(owner, { scope, marker }) {
    const request = current();
    if (request && request.owner !== owner) return null;
    active = { owner, scope, marker, expiresAt: 0, sample: null };
    expireAfterWindow();
    return status(owner);
  }

  function cancel(owner) {
    if (current()?.owner === owner) clear();
    return { status: 'idle' };
  }

  return { arm, status, cancel, current, clear, expireAfterWindow };
}

/** 每个 QQ 连接临时保留一条按控制台会话隔离的入站诊断摘要。 */
export function createInboundProbe({ debugEnabled, logSample } = {}) {
  const { arm, status, cancel, current, clear, expireAfterWindow } = createProbeWindow();

  function linkTurn(target, entry) {
    const request = current();
    if (!request?.key || !request.sample || request.sample.turnRef || request.scope !== target?.scope) return;
    if (messageKey(target.scope, target.targetId, target.msgId) !== request.key) return;
    request.sample.turnRef = { session: entry.session, turn: entry.turn };
  }

  // 只统计命中原采样的连接内去重，保留首次关联，不延长采样窗口。
  function duplicateDropped(message) {
    const request = current();
    if (!request?.key || request.scope !== message.kind) return;
    const peer = message.kind === 'group' ? message.groupOpenid : message.senderId;
    if (messageKey(message.kind, peer, message.messageId) === request.key) request.sample.duplicateDrops++;
  }

  function observe(message) {
    if (!message) return null;
    const request = current();
    const raw = message.raw;
    const original = raw?.content;
    const content = message.content;
    const capture = request && !request.sample && message.kind === request.scope
      && (typeof content === 'string' && content.includes(request.marker)
        || typeof original === 'string' && original.includes(request.marker));
    const debug = (DEBUG_MESSAGE_TYPES.has(raw?.message_type) || DEBUG_MESSAGE_TYPES.has(message.msgType))
      && debugEnabled?.() === true;
    if (!capture && !debug) return null;

    const eventType = ['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE'].includes(message.rawEventType)
      ? message.rawEventType : null;
    const upstream = raw && typeof raw === 'object'
      ? eventShape(raw.message_type, original, raw.attachments, raw.msg_elements, raw.msg_nodes,
        raw.parallel_message?.msg_nodes, message.refMsgIdx) : null;
    const sdk = eventShape(message.msgType, content, message.attachments, message.msgElements);
    const sameContentAsUpstream = upstream ? typeof original === 'string' && original === content : null;

    return (sanitized, quote) => {
      const keepSample = capture && current() === request && !request.sample;
      const publish = debug && debugEnabled?.() === true;
      if (!keepSample && !publish) return;
      const sample = {
        at: Date.now(),
        eventType,
        upstream,
        sdk,
        sameContentAsUpstream,
        sanitized: contentShape(sanitized),
        quote: quote ? { content: contentShape(quote.rawContent ?? quote.text), attachments: attachmentShape(quote.attachments),
          ...(quote.imageSource ? { imageSource: quote.imageSource } : {}) } : null,
      };
      if (keepSample) {
        const peer = request.scope === 'group' ? message.groupOpenid : message.senderId;
        request.key = messageKey(request.scope, peer, message.messageId);
        sample.duplicateDrops = request.key ? 0 : null;
        request.sample = sample;
        request.marker = null;
        expireAfterWindow();
      }
      if (publish) logSample?.(sample);
    };
  }

  return { arm, status, cancel, observe, linkTurn, duplicateDropped, clear };
}
