// 节点保留本次事件的来源。隔离切换仅用于展示，不能据此授权下载、操作草稿或认领作者。
import { classifyContentType } from './attachment.js';
import { cardArtwork, cardDetails, pickArkData } from './card-render.js';
import { splitForwardRecord } from './forward-render.js';
import { parseInlineAttachments } from './inline-attachments.js';
import { redactMediaText } from './media-redaction.js';
import { qqMediaKey, quotedImageLink, shadowReportImages } from './quote-images.js';
import { nodeAuthor, quoteEvidence } from './quote-selection.js';

const MAX_DEPTH = 4, MAX_NODES = 96, MAX_FILES = 96, MAX_TEXT = 16384;
const value = v => typeof v === 'string' ? v.trim() : '';
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const placeholder = text => /^\[(?:图片|表情|动画表情)\]$/.test(text);

// 只给当前事件内的相同媒体编号。仅在明确的 QQ 下载端点忽略唯一签名，文件名不参与。
function mediaNumber(url, media) {
  const key = qqMediaKey(url);
  if (!key) return null;
  if (!media.has(key)) media.set(key, media.size);
  return media.get(key);
}

function nativeFile(item, media, ordinal, origin = 'attachments') {
  const mime = value(item?.content_type ?? item?.contentType);
  const kind = mime ? classifyContentType(mime) : 'unknown';
  const number = mediaNumber(item?.url, media);
  const status = !mime ? 'unknown-type' : !item?.url ? 'missing-url' : number == null ? 'invalid-url' : 'available';
  return { origin, ordinal, kind, media: number, status };
}

function authorOf(raw, message, root) {
  const id = nodeAuthor(message.kind, raw);
  const sdk = root ? value(message.author?.id) || value(message.senderId) : '';
  if (id && sdk && id !== sdk) return { source: 'conflict' };
  if (sdk) return { source: 'sdk', id: sdk };
  // 节点中的 author 是原始字段证据。不能拿外层发言人或昵称补齐。
  return id ? { source: 'raw', id } : { source: 'unknown' };
}

function decideQuote(nodes, evidence, issues, sourceTexts) {
  const index = evidence.scene || evidence.sdk;
  // TMP 仅作观察标记，不把临时标识当作可跨消息复用的稳定索引。
  const temporary = /^TMP(?:[_:-]|$)/i.test(index);
  const result = { index, temporary, selected: null, matches: [], author: { source: 'unknown' } };
  const stop = reason => ({ ...result, reason });
  if (evidence.conflict) return stop(evidence.reason);
  if (!index) return stop('no-index');
  const exact = nodes.filter(n => n.depth > 0 && n.index === index);
  result.matches = exact.map(n => n.order);
  if (issues.some(i => i.blocksQuote)) return stop('incomplete');
  if (nodes[0].author.source === 'conflict') return stop('author-conflict');
  if (nodes[0].type === 102) return stop('forward');
  let direct = exact.filter(n => n.depth === 1);
  const elements = nodes.filter(n => n.depth === 1 && n.source === 'msg_elements');
  if (elements.some(n => n.index && n.index !== index) && (!evidence.scene || !direct.length)) {
    return stop('index-conflict');
  }
  if (!direct.length) {
    if (exact.length) return stop('nested-only');
    if (!elements.length) return stop('absent');
    if (elements.length !== 1 || nodes[0].type !== 103) return stop('unbound');
    direct = elements;
  }
  if (direct.some(n => n.kind === 'card')) return stop('preview');
  if (direct.some(n => n.type === 102 || n.record)) return stop('forward');
  const authors = direct.filter(n => n.author.id).map(n => n.author.id);
  if (new Set(authors).size > 1) return stop('author-conflict');
  if (authors.length) result.author = { source: 'raw', id: authors[0] };
  const substantial = direct.filter(n => n.files.length || (n.text && n.kind !== 'placeholder'));
  if (!substantial.length) return stop(direct.some(n => n.kind === 'placeholder') ? 'placeholder' : 'empty');
  const first = substantial[0];
  // 缺址位置不被另一节点填平。保留原来的槽位，等有独立同一性证据再合并。
  const unavailable = first.files.find(f => f.status !== 'available');
  if (unavailable) {
    if (substantial.length > 1 && first.files.some(f => f.status === 'available')) return stop('conflict');
    return { ...result, selected: first.order, reason: unavailable.status };
  }
  // 不能依据相同的脱敏占位符判重，比较完毕不向外返回原文。
  for (const other of substantial.slice(1)) {
    if (sourceTexts[first.order] !== sourceTexts[other.order] || first.type !== other.type ||
        first.files.length !== other.files.length || first.files.some((f, i) =>
          f.kind !== other.files[i].kind || f.media !== other.files[i].media)) return stop('conflict');
  }
  return { ...result, selected: first.order, reason: substantial.length > 1 ? 'duplicate' : 'matched' };
}

// 深度优先，列表内部保持原序。不同列表间只定义遍历顺序，不推断 QQ 发送先后。
function buildSnapshot(message, { botId, appId }, media) {
  const evidence = quoteEvidence(message);
  const nodes = [], issues = [], sourceTexts = [];
  let remainingText = MAX_TEXT, remainingFiles = MAX_FILES;
  function visit(input, source, ordinal, parent) {
    const depth = parent ? parent.depth + 1 : 0;
    const path = parent ? parent.path + '.' + source + '[' + ordinal + ']' : '$';
    const issue = reason => issues.push({ path, reason, blocksQuote: depth === 1 });
    const raw = object(input) ? input : {};
    if (raw !== input) issue('malformed-node');
    const type = parent ? raw.message_type : message.msgType ?? raw.message_type;
    const index = value(parent ? raw.msg_idx : message.msgIdx);
    const inRecord = source === 'record';
    const content = parent ? raw.content : message.content ?? raw.content;
    let text = '';
    // 记录原文已经计入父节点预算，子项中只有正文和去掉地址的附件占位。
    if (inRecord) text = raw.texts.join('\n');
    else if (typeof content === 'string') {
      if (content.length > remainingText) issue('text-limit');
      else {
        remainingText -= content.length;
        text = content.trim();
      }
    } else if (content != null) issue('malformed-content');
    sourceTexts.push(text);
    const record = !inRecord && splitForwardRecord(text, type);
    if (record) {
      text = record.head;
      if (record.truncated) issue('record-limit');
    }
    const ark = parent ? raw.ark_data : pickArkData(message) ?? raw.ark_data;
    const card = !!ark || type === 3;
    const artwork = card && cardArtwork(ark);
    let details;
    if (card) {
      if ((ark != null && !object(ark)) || (ark?.fields != null && !object(ark.fields))) issue('malformed-card');
      let truncated = false;
      details = cardDetails(ark, artwork, field => {
        if (typeof field !== 'string') return true;
        if (field.length > remainingText) { truncated = true; return false; }
        remainingText -= field.length;
        return true;
      });
      if (truncated) issue('text-limit');
    }
    if (parent && raw.msg_idx != null && typeof raw.msg_idx !== 'string') issue('malformed-index');
    const files = [];
    let list = parent ? raw.attachments : message.attachments ?? raw.attachments;
    let origin = inRecord ? 'record' : 'attachments';
    if (list != null && !Array.isArray(list)) {
      issue('malformed-attachments');
      list = [];
    }
    if (!list?.length && depth === 1 && source === 'msg_elements' && message.msgType === 103 &&
        !record && !card && text && (evidence.scene || evidence.sdk) && (!index || index === (evidence.scene || evidence.sdk))) {
      const link = quotedImageLink(text);
      list = link ? [{ url: link, contentType: 'image' }] : shadowReportImages(text);
      origin = link ? 'link' : 'report';
      if (list.length) text = '[图片]';
    }
    for (let i = 0; i < (list?.length ?? 0); i++) {
      if (!remainingFiles) { issue('attachment-limit'); break; }
      remainingFiles--;
      const item = list[i];
      if (inRecord) {
        files.push({ origin, ordinal: i, line: item.line, kind: item.kind, media: null, status: 'record-only' });
        continue;
      }
      if (card && (parent || artwork.matches(item?.url))) {
        const mime = value(item?.content_type ?? item?.contentType);
        const kind = mime ? classifyContentType(mime) : 'unknown';
        files.push({ origin, ordinal: i, kind, media: null, status: 'preview-only' });
        continue;
      }
      files.push(nativeFile(item, media, i, origin));
    }
    // 不允许标签跨节点、指向推断的报告/链接图片，或越过已截断的附件预算。
    const native = origin === 'attachments' ? list?.slice(0, files.length) ?? [] : [];
    const inline = parseInlineAttachments(text, native, files);
    if (inline) {
      for (const part of inline.parts) {
        if (part.reason) issues.push({ path, reason: part.reason, blocksQuote: false });
      }
      text = inline.parts.map(part => {
        if (part.kind === 'text') return part.text;
        if (part.kind === 'face') return part.name ? '[表情 ' + part.name + ']' : '[表情]';
        return part.kind === 'attachment' ? '[附件]' : '[附件未解析]';
      }).join('');
    }
    const container = record || (inRecord && raw.isForward);
    const kind = card ? 'card' : container ? 'forward' : files.length ? 'media'
      : placeholder(text) ? 'placeholder' : text ? 'text' : 'unknown';
    if (kind === 'unknown' && parent && !raw.msg_elements && !raw.msg_nodes && !raw.parallel_message) {
      issues.push({ path, reason: 'unknown-node', blocksQuote: false });
    }
    const role = !parent ? 'current' : inRecord || parent.type === 102 || parent.role === 'forward' ? 'forward'
      : source === 'parallel_message.msg_nodes' ? 'parallel' : depth > 1 ? 'associated'
        : message.msgType === 103 && source === 'msg_elements' ? 'quote' : 'element';
    const node = { order: nodes.length, parent: parent?.order ?? null, depth, path, source, ordinal,
      type: Number.isSafeInteger(type) ? type : null, role, index, author: authorOf(raw, message, !parent),
      kind, text: redactMediaText(text), files, ...(inline ? { inline } : {}) };
    if (record) node.record = true;
    if (card) node.card = details;
    if (inRecord) {
      if (raw.author) node.author = { source: 'display', label: redactMediaText(raw.author) };
      if (raw.repeatOf != null) node.repeatOf = raw.repeatOf;
    }
    nodes.push(node);
    const children = [
      ['msg_elements', raw.msg_elements ?? (!parent ? message.msgElements : undefined)],
      ['msg_nodes', raw.msg_nodes],
      ['parallel_message.msg_nodes', raw.parallel_message?.msg_nodes],
      ['record', inRecord ? raw.children : record?.entries],
    ];
    for (const [field, list] of children) {
      if (list == null) continue;
      const limit = reason => issues.push({ path: path + '.' + field, reason, blocksQuote: !parent && field !== 'record' });
      if (!Array.isArray(list)) { limit('malformed-list'); continue; }
      if (depth >= MAX_DEPTH && list.length) { limit('depth-limit'); continue; }
      for (let i = 0; i < list.length; i++) {
        if (nodes.length >= MAX_NODES) { limit('node-limit'); break; }
        visit(list[i], field, i, node);
      }
    }
  }
  visit(message.raw ?? message, 'message', 0, null);
  const peer = message.kind === 'group' ? message.groupOpenid : message.senderId;
  return {
    botId: value(botId), appId: value(appId), scope: value(message.kind), peer: value(peer),
    messageId: value(message.messageId), eventType: value(message.rawEventType),
    timestamp: typeof message.timestamp === 'number' ? message.timestamp : value(message.timestamp),
    evidence, nodes, issues, quote: decideQuote(nodes, evidence, issues, sourceTexts),
  };
}

export function parseInboundNodes(message, context = {}) {
  return buildSnapshot(message, context, new Map());
}

// 仅采用显式标签完整定位的原生图片。贴纸下标、报告附件和缺位仍走现行展示。
function orderedImageText(node, source) {
  if (!node?.inline || node.inline.unplaced.length || !node.files.length ||
      node.files.some(f => f.kind !== 'image' || f.origin !== 'attachments' || f.status !== 'available') ||
      node.inline.parts.some(p => p.kind !== 'text' && p.kind !== 'attachment')) return;
  const text = node.inline.parts.map(p => p.kind === 'text' ? p.text : '[' + source + '第' + (p.ordinal + 1) + '张]').join('');
  const safe = redactMediaText(text);
  return source === '引用' ? safe.replaceAll('[引用结束]', '［引用结束］') : safe.trim();
}

const messageEntries = new Set(['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE']);

// SDK 已去掉机器人提及。只绑定本次分发的对象，合并、排队和切回时按原事件读取。
// 不改写 content，命令、门控和下载仍使用 SDK 数据。改稿命令重写正文后不复用旧展示。
const currentDisplays = new WeakMap();
export function bindCurrentDisplay(message, entries) {
  currentDisplays.delete(message);
  try {
    if (!entries?.has(message.rawEventType) || !messageEntries.has(message.rawEventType)) return;
    const { content, attachments, raw } = message;
    // SDK 已把表情标签替换成文字，必须从原事件排除贴纸与显式标签争用同一附件的情况。
    if (typeof content !== 'string' || content.length > MAX_TEXT || !content.includes('<attachmentType=') ||
        typeof raw?.content !== 'string' || raw.content.length > MAX_TEXT || /<faceType=|\[<face,id=/.test(raw.content) ||
        !Array.isArray(attachments) || !attachments.length || attachments.length > MAX_FILES ||
        pickArkData(message) || [3, 102].includes(message.msgType) || [3, 102].includes(raw.message_type) ||
        splitForwardRecord(content, message.msgType)) return;
    const media = new Map();
    const files = attachments.map((file, i) => nativeFile(file, media, i));
    const inline = parseInlineAttachments(content, attachments, files);
    const text = orderedImageText({ inline, files }, '本条');
    if (!text) return;
    const recall = inline.parts.filter(p => p.kind === 'text').map(p => p.text.trim()).filter(Boolean).join(' ');
    currentDisplays.set(message, { content, text, recall });
  } catch { /* 不完整的展示信息不能阻断 SDK 正文 */ }
}

export function currentDisplay(message) {
  const display = currentDisplays.get(message);
  if (display && display.content === message.content) return display;
}

// 在 SDK 派生索引被修正前解析，补全结束后只比对同一事件。回调只收到枚举、数量和布尔值。
export function beginNodeComparison(message, context) {
  const observe = context?.onNodeComparison;
  try {
    const enabled = messageEntries.has(message.rawEventType) && context?.nodeQuoteEntries?.has(message.rawEventType);
    if (!enabled && typeof observe !== 'function') return;
    const start = performance.now();
    const media = new Map();
    const { nodes, issues, quote, evidence } = buildSnapshot(message, context, media);
    let positioned = 0, unplaced = 0, reversed = 0, unresolved = 0;
    let faces = 0, stickers = 0, linkedStickers = 0;
    let records = 0, recordFiles = 0, repeated = 0;
    let cards = 0, untitled = 0, links = 0, previews = 0, restricted = 0;
    for (const node of nodes) {
      if (node.card) {
        cards++;
        if (!node.card.title) untitled++;
        if (node.card.link) links++;
        if (node.card.hasPreview) previews++;
        restricted += node.files.filter(f => f.status === 'preview-only').length;
      }
      if (node.source === 'record') {
        records++;
        recordFiles += node.files.length;
        if (node.repeatOf != null) repeated++;
      }
      if (!node.inline) continue;
      let last = -1;
      unplaced += node.inline.unplaced.length;
      for (const part of node.inline.parts) {
        if (part.reason) unresolved++;
        if (part.kind === 'face') faces++;
        if (part.faceType === '6') stickers++;
        if (part.ordinal == null) continue;
        if (part.faceType === '6') linkedStickers++;
        positioned++;
        if (part.ordinal < last) reversed++;
        last = part.ordinal;
      }
    }
    const elapsedMs = performance.now() - start;
    const files = nodes[quote.selected]?.files ?? [];
    return (current, currentReason) => {
      try {
        const active = current?.attachments ?? [];
        const sameTypes = active.length === files.length &&
          files.every((f, i) => classifyContentType(active[i].contentType) === f.kind);
        const sameOrder = sameTypes && files.every((f, i) =>
          f.media == null ? f.status === 'missing-url' && !active[i].url : f.media === mediaNumber(active[i].url, media));
        const cached = current?.entry?.senderId;
        let author = cached ? 'cache-only' : 'unknown';
        if (quote.reason === 'author-conflict' || currentReason === 'author-conflict') author = 'conflict';
        else if (quote.author.id) author = !cached ? 'node-only' : cached === quote.author.id ? 'same' : 'conflict';
        const fromCache = current?.imageSource === 'original-message';
        const stats = {
          currentReason, reason: quote.reason, author, elapsedMs, nodes: nodes.length,
          fromCache, temporary: quote.temporary, sameIndex: (current?.refKey ?? '') === quote.index,
          positioned, unplaced, reversed, unresolved, faces, stickers, linkedStickers,
          records, recordFiles, repeated,
          cards, untitled, links, previews, restricted,
          occurrences: nodes.reduce((sum, n) => sum + n.files.length, 0),
          matches: quote.matches.length, current: active.length, shadow: files.length, sameTypes, sameOrder,
          sdkDisagrees: !!evidence.scene && evidence.sdk !== evidence.scene,
          issues: [...new Set(issues.map(i => i.reason))],
        };
        const display = enabled && currentReason === 'matched' && quote.reason === 'matched' && !quote.temporary &&
          !issues.length && stats.sameIndex && sameOrder && author !== 'conflict' && current?.source === 'msg_elements'
          ? orderedImageText(nodes[quote.selected], '引用') : undefined;
        if (typeof observe === 'function') {
          try { Promise.resolve(observe(stats)).catch(() => {}); } catch { /* 统计不影响本轮展示 */ }
        }
        return display;
      } catch { /* 统计失败不改变业务链 */ }
    };
  } catch { /* 影子解析失败时继续运行现行链 */ }
}
