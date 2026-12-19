import { isImageContentType } from './attachment.js';
import { redactMediaText } from './media-redaction.js';

// 只在有界的节点快照中调用。标签只定位当前节点原生附件，不产生下载来源。
const attachmentTag = /^<attachmentType="([^"\s]{1,128})"\s*,\s*attachmentIndex=([^,>\s]{1,32})(?:\s*,\s*description="([^"]*)")?\s*>$/;
const faceTag = /^<faceType=(\d{1,6}),\s*faceId="(\d{0,32})"(?:\s*,\s*ext="([^"]*)")?\s*>$/;
const legacyFace = /^\[<face,id=(\d{1,32})\/?>\]$/;
const MAX_TAG_LENGTH = 2048;
const MAX_TAGS = 96;

function descriptionText(encoded) {
  if (!encoded || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) return;
  try {
    const data = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (typeof data?.text === 'string' && data.text.length <= 512) return redactMediaText(data.text);
  } catch { /* 描述损坏不影响索引，不能把原始载荷作为正文 */ }
}

function readFace(token) {
  const old = legacyFace.exec(token);
  if (old) return { kind: 'face', faceType: 'legacy', id: old[1] };
  const match = faceTag.exec(token);
  if (!match) return { kind: 'unresolved', reason: 'malformed-face' };
  const [, faceType, id, ext] = match;
  const part = { kind: 'face', faceType, id };
  const name = descriptionText(ext);
  if (name) part.name = name;
  if (!['1', '4', '6'].includes(faceType)) part.reason = 'unknown-face';
  return part;
}

export function parseInlineAttachments(text, attachments, files = []) {
  const starts = /<attachmentType=|<faceType=|\[<face,id=/g;
  const parts = [], consumed = new Set();
  const appendText = str => {
    if (str) parts.push({ kind: 'text', text: redactMediaText(str) });
  };
  function position(index, mime) {
    if (index === '') return { reason: 'missing-index' };
    if (!/^(?:0|[1-9]\d*)$/.test(index)) return { reason: 'invalid-index' };
    const ordinal = Number(index);
    // 采样需要区分“恰好等于数组长度”和任意大数。失败时永远不给可消费的 ordinal。
    const reject = reason => ordinal <= attachments.length ? { reason, observedIndex: ordinal } : { reason };
    if (ordinal >= attachments.length) return reject('out-of-range');
    if (files[ordinal]?.status === 'preview-only') return reject('preview-only');
    const file = attachments[ordinal];
    const actual = file?.content_type ?? file?.contentType;
    if (mime ? actual !== mime : !isImageContentType(actual)) return reject('type-mismatch');
    if (consumed.has(ordinal)) return reject('duplicate');
    consumed.add(ordinal);
    return { ordinal };
  }
  function readAttachment(token) {
    const match = attachmentTag.exec(token);
    if (!match) return { kind: 'unresolved', reason: 'malformed-tag' };
    const [, mime, index, encoded] = match;
    const slot = position(index, mime);
    if (slot.reason) return { kind: 'unresolved', ...slot };
    const description = descriptionText(encoded);
    return { kind: 'attachment', ...slot, ...(description ? { description } : {}) };
  }

  let cursor = 0, count = 0;
  for (let start; (start = starts.exec(text));) {
    appendText(text.slice(cursor, start.index));
    if (++count > MAX_TAGS) {
      parts.push({ kind: 'unresolved', reason: 'inline-limit' });
      cursor = text.length;
      break;
    }
    const end = text.indexOf('>', starts.lastIndex);
    const isAttachment = start[0] === '<attachmentType=';
    if (end < 0) {
      parts.push({ kind: 'unresolved', reason: isAttachment ? 'malformed-tag' : 'malformed-face' });
      cursor = text.length;
      break;
    }
    cursor = end + 1;
    if (start[0] === '[<face,id=' && text[cursor] === ']') cursor++;
    starts.lastIndex = cursor;
    const token = text.slice(start.index, cursor);
    if (token.length > MAX_TAG_LENGTH) parts.push({ kind: 'unresolved', reason: 'inline-limit' });
    else parts.push(isAttachment ? readAttachment(token) : readFace(token));
  }
  if (!count) return;
  appendText(text.slice(cursor));

  // faceId 是待验证的位置提示。显式 attachmentIndex 优先，不因两种标签的先后次序重复计图。
  for (const part of parts) {
    if (part.faceType === '6') Object.assign(part, position(part.id));
  }
  const unplaced = [];
  for (let i = 0; i < attachments.length; i++) {
    if (!consumed.has(i) && files[i]?.status !== 'preview-only') unplaced.push(i);
  }
  return { parts, unplaced };
}
