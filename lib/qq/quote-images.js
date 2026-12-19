import { mediaRestriction } from './quote-selection.js';
import { redactMediaText } from './media-redaction.js';

const MAX_REPORT_LENGTH = 16384;
const MAX_REPORT_LINES = 96;

export function qqImageUrl(url) {
  if (typeof url !== 'string' || url.length > 2048 || /[()<>\\\s]/.test(url)) return '';
  try {
    const u = new URL(url.startsWith('//') ? 'https:' + url : url);
    if (u.protocol !== 'https:' || u.port || u.username || u.password ||
        !/\.(?:qq\.com(?:\.cn)?|qpic\.cn|gtimg\.cn|ugcimg\.cn)$/.test(u.hostname)) return '';
    return u.href;
  } catch { return ''; }
}

// 仅用于本次事件内比较，不记录或返回给调用方作为下载地址。
export function qqMediaKey(url) {
  const normalized = qqImageUrl(url);
  if (!normalized) return '';
  const parsed = new URL(normalized);
  const params = parsed.searchParams;
  if (parsed.hostname === 'multimedia.nt.qq.com.cn' && parsed.pathname === '/download') {
    if (!['rkey', 'fileid'].every(k => params.getAll(k).length === 1 && params.get(k))) return '';
    params.delete('rkey');
    params.sort();
  }
  return parsed.href;
}

// 仅识别独立的 QQ 图片直链或单张 Markdown 图片。避免把正文中的网页、面板和卡片封面当作素材。
export function quotedImageLink(content) {
  if (typeof content !== 'string' || content.length > 2304) return '';
  const text = content.trim();
  const link = /^!\[[^\]\r\n]{0,160}\]\(([^\s()]+)\)$/.exec(text)?.[1] ?? text;
  if (!/^(?:https:)?\/\/[^\s<>\\()"]+$/i.test(link) || link.length > 2048) return '';
  try {
    const url = new URL(link.startsWith('//') ? 'https:' + link : link);
    if (url.username || url.password || url.port || url.hash) return '';
    if (url.hostname === 'multimedia.nt.qq.com.cn' && url.pathname === '/download' &&
        url.searchParams.get('fileid') && url.searchParams.get('rkey')) return url.href;
    if (/\.(?:qpic\.cn|ugcimg\.cn)$/.test(url.hostname) && url.pathname.length > 1) return url.href;
  } catch { /* 非法地址不作为附件 */ }
  return '';
}

function standardRow(line) {
  const match = /^([ \t]*)\[附件([1-4])\] 类型:(图片|动图) 文件名:\S{1,256} 尺寸:[1-9][0-9]{0,5}x[1-9][0-9]{0,5} 大小:[0-9.]+[KMG]?B URL:(\S+)$/.exec(line);
  if (match) return { indent: match[1], number: match[2], link: match[4] };
}

// 只用于影子解析。字段可以换序，尺寸和大小可缺省。字段重复、未知或有歧义则不猜。
function structuredRow(line) {
  const head = /^([ \t]*)\[附件([1-4])\][ \t]+/.exec(line);
  if (!head || line.length > 3072) return;
  const rest = line.slice(head[0].length);
  const fields = new Map();
  let start = 0, key;
  for (const match of rest.matchAll(/(?:^|[ \t])([^\s:：=]{1,32})[ \t]*[:：=][ \t]*/g)) {
    const name = match[1];
    if (!['类型', '文件名', '尺寸', '大小', 'URL'].includes(name)) return;
    if (key) fields.set(key, rest.slice(start, match.index).trim());
    else if (match.index !== 0) return;
    if (fields.has(name)) return;
    key = name;
    start = match.index + match[0].length;
  }
  fields.set(key, rest.slice(start).trim());
  if (!['图片', '动图'].includes(fields.get('类型')) ||
      !/^[^\r\n\[\]<>:：=]{1,256}$/.test(fields.get('文件名') ?? '') ||
      (fields.has('尺寸') && !/^[1-9]\d{0,5}x[1-9]\d{0,5}$/.test(fields.get('尺寸'))) ||
      (fields.has('大小') && !/^\d+(?:\.\d+)?[KMG]?B$/.test(fields.get('大小'))) ||
      !/^(?:https:)?\/\/\S+$/.test(fields.get('URL') ?? '')) return;
  return { indent: head[1], number: head[2], link: fields.get('URL') };
}

export function quotedReportImages(content) {
  return parseReport(content, standardRow);
}

export function shadowReportImages(content) {
  return parseReport(content, structuredRow);
}

// 显式注入才做对照。仅处理不可变字符串，只交付统计，不让影子结果参与授权或下载。
export function compareReportImages(content, observe) {
  if (typeof content !== 'string') return;
  try {
    const start = performance.now();
    const oversized = content.length > MAX_REPORT_LENGTH;
    if (!oversized && !content.includes('[附件')) return;
    const current = quotedReportImages(content);
    const shadow = shadowReportImages(content);
    const same = current.length === shadow.length && current.every((file, i) => file.url === shadow[i].url);
    const truncated = oversized || content.trim().split(/\r?\n/).length > MAX_REPORT_LINES;
    const stats = { current: current.length, shadow: shadow.length, same, truncated, elapsedMs: performance.now() - start };
    Promise.resolve(observe(stats)).catch(() => {});
  } catch { /* 对照或统计失败不影响现行路径 */ }
}

// QQ 103 有时把引用图序列化为附件行，并在关联消息里重复同一文件的新签名。
function parseReport(content, parseRow) {
  if (typeof content !== 'string' || content.length > MAX_REPORT_LENGTH) return [];
  const lines = content.trim().split(/\r?\n/);
  if (lines[0] !== '=== 消息 1 ===' || lines.length > MAX_REPORT_LINES) return [];
  const files = new Map();
  let section = 0, nested = false, typed = false;
  for (const line of lines) {
    const header = /^=== 消息 ([1-9][0-9]?) ===$/.exec(line);
    if (header) {
      if (Number(header[1]) !== section + 1) return [];
      section++; nested = false; typed = false;
      continue;
    }
    if (line.trim() === '[关联消息]') nested = true;
    if (line.startsWith('[消息类型]')) {
      // 多段记录中仅首段明确标为引用时才可选图，另一个顶层引用会导致归属不明确。
      if (section !== 1 || line !== '[消息类型] 引用消息' || typed) return [];
      typed = true;
    }
    // 后续独立消息可能带其它群图。它们既不是本次素材，也不能使首段的图失效。
    // 关联消息仍需核对是否为同一文件，避免从嵌套引用中错误选图。
    if (section > 1 && !nested) continue;
    const attachment = parseRow(line);
    if (!attachment) {
      if (line.includes('[附件') || /https?:/.test(line)) return [];
      continue;
    }
    const url = quotedImageLink(attachment.link);
    if (!url) return [];
    const parsed = new URL(url);
    if (parsed.hostname !== 'multimedia.nt.qq.com.cn' || ['fileid','rkey'].some(k=>parsed.searchParams.getAll(k).length!==1)) return [];
    parsed.searchParams.delete('rkey'); parsed.searchParams.sort();
    const key = parsed.href;
    if (section === 1 && !nested && !attachment.indent) {
      if (!typed || files.size>=4 || files.has(key)) return [];
      if (parseRow === structuredRow && Number(attachment.number) !== files.size + 1) return [];
      files.set(key,{contentType:'image',url,filename:'quoted-report-'+files.size,fromLink:true});
    } else if (!files.has(key)) return [];
  }
  return [...files.values()];
}

// SDK 1.1 只读取第一个 msg_element。只补回能明确归属到当前引用的图片。
export function recoverQuoteImages(message, quote) {
  const index = quote?.refKey;
  if (!index || index !== message?.refMsgIdx) return;
  const raw = message.raw;
  const elements = message.msgElements ?? raw?.msg_elements;
  // SDK 不核对首元素索引。明确冲突时不能把它当作本次引用的内容。
  if (quote.source === 'msg_elements' && elements?.[0]?.msg_idx && elements[0].msg_idx !== index) {
    quote.attachments = [];
    quote.text = quote.rawContent = '';
    quote.source = 'none';
  }
  const link = quote.source === 'msg_elements' && quotedImageLink(quote.rawContent);
  const report = quote.source === 'msg_elements' ? quotedReportImages(quote.rawContent) : [];
  if (link || report.length) quote.text = quote.rawContent = '[图片]';
  else {
    quote.text = redactMediaText(quote.text);
    if (typeof quote.rawContent === 'string') quote.rawContent = redactMediaText(quote.rawContent);
  }
  if (quote.attachments?.length) return;
  const images = new Map();
  const candidates = [elements, raw?.msg_nodes, raw?.parallel_message?.msg_nodes];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    for (const element of list.slice(0, 32)) {
      if (element?.msg_idx !== index || !Array.isArray(element.attachments)) continue;
      for (const file of element.attachments.slice(0, 8)) {
        const type = file?.content_type ?? file?.contentType;
        if (typeof type !== 'string' || !/^image(?:\/|$)/i.test(type) || !file.url) continue;
        if (typeof file.url !== 'string' || file.url.length > 2048) continue;
        const url = qqImageUrl(file.url);
        if (!url) continue;
        images.set(url, { contentType: type.toLowerCase(), url, filename: 'quoted-' + images.size, size:file.size });
        if (images.size >= 4) break;
      }
      if (images.size >= 4) break;
    }
    if (images.size) break;
  }
  if (images.size) {
    quote.attachments = [...images.values()];
    quote.imageSource = 'matched-element';
    return;
  }
  // 只读当前事件的实际引用正文，排除历史缓存、其它消息和合并转发。
  if (report.length) {
    quote.attachments = report;
    quote.imageSource = 'quoted-report';
    return;
  }
  if (!link) return;
  quote.attachments = [{ contentType:'image', url:link, filename:'quoted-image', fromLink:true }];
  quote.imageSource = 'quoted-link';
}

// 仅关联 SDK 本次分发的消息对象，不信任 raw 自带的来源和期限，也不在近期记录里保留整条消息。
const origins = new WeakMap();
export const cachedQuoteOrigin = message => origins.get(message);

// 未触发回复时不会下载原图。仅为同一个人后续明确引用原消息暂存地址，绝不按时间猜图。
export function createQuoteImageIndex({ now = Date.now, scopeFor = () => '', quoteCache } = {}) {
  const entries = new Map();
  // 条目最多 128 个。读写时一起淘汰过期地址，不依赖系统时钟始终单调。
  function prune(at, peer) {
    let active = false;
    for (const [key, item] of entries) {
      if (item.origin.expires <= at) entries.delete(key);
      else if (item.peer === peer) active = true;
    }
    return active;
  }
  function scopeOf(peer) {
    let scope;
    try { scope = scopeFor(peer); } catch { scope = null; }
    if (scope?.revoked === 'bot') {
      entries.clear();
      return;
    }
    // 有效的其它档或会话只隔离。恢复原会话仍需在原期限内。撤权、关窗或收窄范围则删除地址。
    const recentScope = scope?.recentScope === 'peer' ? 'peer' : 'self';
    const recentWindowMs = Number.isFinite(scope?.recentWindowMs) ? Math.max(0, scope.recentWindowMs) : 300_000;
    const id = JSON.stringify(scope);
    for (const [key, item] of entries) {
      if (item.peer !== peer) continue;
      if (scope == null || recentWindowMs <= 0 ||
          (item.profile === scope.profile && (item.edit !== scope.edit || item.view !== scope.view || item.recentScope !== recentScope))) {
        entries.delete(key);
      }
    }
    if (scope != null && recentWindowMs > 0) {
      return { id, profile: scope.profile, edit: scope.edit, view: scope.view, recentScope, recentWindowMs };
    }
  }
  function originFor(key, peer, scope, expires, sender, index) {
    const origin = {
      expires,
      cached: () => quoteCache?.(peer, sender, index, origin),
      images: () => entries.get(key)?.origin === origin ? entries.get(key).images.map(a => ({ ...a })) : [],
      valid() {
        if (entries.get(key)?.origin !== origin) return false;
        if (now() >= expires) {
          entries.delete(key);
          return false;
        }
        return scopeOf(peer)?.id === scope;
      },
    };
    return origin;
  }
  function remember(message) {
    if (mediaRestriction(message.raw ?? message)) return;
    if (!Array.isArray(message.attachments) || !message.attachments.length || message.attachments.length > 8) return;
    const index = message.msgIdx || message.messageId;
    if (!index || message.kind !== 'group' || !message.groupOpenid || !message.senderId || message.senderIsBot) return;
    const peer = 'group:' + message.groupOpenid;
    const at = now();
    prune(at);
    const scope = scopeOf(peer);
    if (!scope) return;
    const actorKey = scope.recentScope === 'peer' ? '*' : message.senderId;
    const id = JSON.stringify([scope.id, peer, actorKey, index]);
    const images = message.attachments.filter(a => /^image(?:[/]|$)/i.test(a?.content_type))
      .map((a, i) => ({ contentType:'image', url:qqImageUrl(a.url), filename:'quoted-' + i, size:a.size }));
    if (!images.length || images.some(a => !a.url) || entries.has(id)) return;
    const origin = originFor(id, peer, scope.id, at + scope.recentWindowMs, message.senderId, index);
    entries.set(id, { images, origin, peer, profile: scope.profile, edit: scope.edit, view: scope.view, recentScope: scope.recentScope });
    if (entries.size > 128) entries.delete(entries.keys().next().value);
  }
  function restore(message, quote) {
    if (!entries.size || message.kind !== 'group' || !message.groupOpenid || !message.senderId || message.senderIsBot) return;
    const peer = 'group:' + message.groupOpenid;
    if (!prune(now(), peer)) return;
    const scope = scopeOf(peer);
    if (!scope || message.quoteConflict || (scope.recentScope !== 'peer' && message.quoteOtherAuthor)) return;
    if (!quote?.refKey || quote.refKey !== message.refMsgIdx || quote.attachments?.length) return;
    const actorKey = scope.recentScope === 'peer' ? '*' : message.senderId;
    const id = JSON.stringify([scope.id, peer, actorKey, quote.refKey]);
    const prior = entries.get(id);
    if (!prior) return;
    const cached = prior.origin.cached();
    if (cached?.hit && !cached.files) return;
    origins.set(message, prior.origin);
    // 命令阶段完整命中仍按近期图片处理，附件阶段出队后可用同一来源重新核对。
    if (cached?.hit) return;
    quote.attachments = prior.origin.images();
    quote.imageSource = 'original-message';
  }
  return { remember, restore };
}
