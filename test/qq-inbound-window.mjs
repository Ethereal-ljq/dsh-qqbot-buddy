// R0.2 专用接收器的终止中间件。没有连接、凭据、日志、文件或业务处理入口。
import { randomInt } from 'node:crypto';
import { createAccessPolicy } from '../lib/qq/access.js';
import { createProbeWindow } from '../lib/qq/inbound-probe.js';
import { parseInboundNodes } from '../lib/qq/inbound-nodes.js';
import { nodeAuthor, selectQuote } from '../lib/qq/quote-selection.js';

const at = 'GROUP_AT_MESSAGE_CREATE', group = 'GROUP_MESSAGE_CREATE', c2c = 'C2C_MESSAGE_CREATE';
const formats = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image'];
const types = [0, 1, 2, 3, 4, 7, 101, 102, 103];

// 只保留单次事件内的相等关系。不同事件的编号绝不能用于关联。
function aliases() {
  const known = new Map();
  return value => {
    if (!value) return null;
    if (!known.has(value)) known.set(value, known.size);
    return known.get(value);
  };
}

function tag(part) {
  if (part.kind === 'text') return { kind: 'text' };
  const face = part.kind === 'face';
  const result = { kind: part.kind, slot: part.ordinal ?? part.observedIndex ?? null };
  if (face) result.face = ['1', '4', '6', 'legacy'].includes(part.faceType) ? part.faceType : 'other';
  if (part.reason) result.reason = part.reason;
  if (part.description || part.name) result.hasDescription = true;
  return result;
}

// 离线样图一横一竖。只比较方向，不记录尺寸，不靠方向推断图片同一性。
function orientation(item) {
  const { width, height } = item ?? {};
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) return null;
  return width === height ? 'square' : width > height ? 'wide' : 'tall';
}

export function samplingStructure(message) {
  const { nodes, evidence, issues, quote } = parseInboundNodes(message);
  const current = selectQuote(message);
  const index = aliases(), author = aliases();
  const raw = [];
  return {
    event: message.rawEventType, scene: index(evidence.scene), sdk: index(evidence.sdk),
    temporary: quote.temporary, conflict: evidence.conflict === true,
    current: { reason: current.reason, path: current.path ?? null },
    shadow: { reason: quote.reason, selected: quote.selected, matches: quote.matches },
    issues: issues.map(({ path, reason }) => ({ path, reason })),
    nodes: nodes.map(n => {
      const parent = raw[n.parent];
      const list = n.source === 'parallel_message.msg_nodes' ? parent?.parallel_message?.msg_nodes : parent?.[n.source];
      const entry = n.parent == null ? message.raw : list?.[n.ordinal];
      raw.push(entry);
      return {
        path: n.path, parent: n.parent, source: n.source, role: n.role, kind: n.kind,
        type: types.includes(n.type) ? n.type : n.type == null ? null : 'other',
        index: index(n.index), author: author(n.author.id), hasText: !!n.text,
        nativeCount: Array.isArray(entry?.attachments) ? entry.attachments.length : null,
        files: n.files.map(({ origin, ordinal, kind, status, media }) => {
          const item = origin === 'attachments' && entry?.attachments?.[ordinal];
          const mime = item?.content_type ?? item?.contentType;
          return { origin, kind, status, media, format: formats.includes(mime) ? mime : null,
            orientation: kind === 'image' ? orientation(item) : null };
        }),
        tags: n.inline?.parts.map(tag) ?? [], unplaced: n.inline?.unplaced ?? [],
      };
    }),
  };
}

// group 默认只收显式 @。普通群消息必须单独布置窗口，私聊只认既有精确白名单。
export function createSamplingWindow({ expectedAppId, scope, peer, access, nonMention = false }) {
  function authorized() {
    try {
      const policy = createAccessPolicy(typeof access === 'function' ? access() : access)[scope];
      return policy?.mode === 'allowlist' && !policy.allow.includes('*') && policy.allow.includes(peer);
    } catch { return false; }
  }
  if (typeof expectedAppId !== 'string' || !/^\d+$/.test(expectedAppId) || !['group', 'c2c'].includes(scope) ||
      typeof peer !== 'string' || !peer.trim() || !authorized() ||
      typeof nonMention !== 'boolean' || (nonMention && scope !== 'group')) {
    throw new Error('需要核对专用测试应用、入口和既有精确白名单');
  }
  // 仅传给专用实例的 start(signal)。命中即停收，摘要仍可在原截止时间前读取一次。
  const receiver = new AbortController();
  const window = createProbeWindow(() => receiver.abort());
  window.arm(Symbol(), { scope, marker: String(randomInt(10000000, 100000000)) });

  function current() {
    const request = window.current();
    if (!request) return null;
    if (authorized()) return request;
    window.clear();
    return null;
  }

  function accept({ bot, message: m }) {
    const request = current();
    if (!request?.marker || bot?.appId !== expectedAppId || m?.kind !== scope || !m.messageId ||
        m.messageId !== m.raw?.id || !m.senderId || m.author?.id !== m.senderId || m.senderId !== nodeAuthor(scope, m.raw) ||
        m.author.isBot || m.senderIsBot || m.raw.author?.bot || m.content !== m.raw.content ||
        typeof m.content !== 'string' || m.content.length > 16384) return;
    let content = m.content.trimStart();
    if (scope === 'group') {
      if (m.groupOpenid !== peer || m.raw.group_openid !== peer || ![at, group].includes(m.rawEventType)) return;
      const mention = content.match(/^<@!?(\d+)>\s*/);
      if (mention && mention[1] !== expectedAppId) return;
      const mentioned = m.rawEventType === at || m.content.includes('<@' + expectedAppId + '>') ||
        m.content.includes('<@!' + expectedAppId + '>') || m.mentions?.some(item => item?.is_you === true);
      if (Boolean(mentioned) === nonMention) return;
      if (mention) content = content.slice(mention[0].length);
    } else if (m.senderId !== peer || m.rawEventType !== c2c) return;
    // 仅本条开头的独立数字。不能由引用、URL、附件描述或者更长数字触发。
    if (content.split(/\s/, 1)[0] !== request.marker) return;
    const summary = samplingStructure({ ...m, content: content.slice(request.marker.length).trimStart() });
    if (current() === request) {
      request.sample = summary;
      request.marker = null;
      receiver.abort();
    }
  }
  return {
    signal: receiver.signal,
    get marker() { return current()?.marker ?? null; },
    middleware(ctx) {
      try { accept(ctx); }
      catch { window.clear(); } // 异常闭窗，不转发 SDK 错误或原始载荷。
      finally { ctx.stop('sampling-only'); }
    },
    take() {
      const sample = current()?.sample ?? null;
      if (sample) window.clear();
      return sample;
    },
    close: window.clear,
  };
}
