import { qqMediaKey } from './quote-images.js';

/**
 * card-render —— ARK 卡片（分享卡片 / 小程序卡片）的渲染与进程内回查表。
 *
 * 背景（见 .work/CARD-MESSAGE-ANALYSIS.md）：
 *   1. SDK 的 historyBuffer 只把 message.content 存进群历史，卡片消息的 content 是空串，
 *      所以卡片进了群历史就被 `if (!body) continue;` 整条丢掉。这里用一张进程内 LRU
 *      按 messageId 记住渲染好的卡片行，组装历史时回填。
 *   2. QQ 小程序卡片（ark_name=小程序 / ark_type=37，B站分享）的 fields 里没有 jump_url，
 *      preview 是 qq.ugcimg.cn 的加密跳转图，不是真链接。把 preview 当摘要/当链接输出
 *      会挤掉真摘要（ark.prompt）并误导模型。
 *
 * 输出格式保持一行式（现有测试依赖）：
 *   [卡片] 标题｜来源｜摘要｜链接
 * 附加信息：
 *   - 始终带类型标记：[卡片:小程序]（无 ark_name 时用 ark_type，如 [卡片:type=37]）
 *   - 有 jump_url 才输出链接；没有则行尾追加（小程序卡片，无可点击链接）
 *   - preview / source_logo / 任何 QQ 图片域名的 URL 都不会进入卡片行
 */

/** 没有 jump_url 时追加在行尾的标记：防止模型把封面图当链接，也防止它自己编一个。 */
const NO_LINK_MARK = '（小程序卡片，无可点击链接）';

/** preview / source_logo 这类封面图可能出现的 QQ 图片域名：一律不当作链接输出。 */
const QQ_IMAGE_HOSTS = ['ugcimg.cn', 'qpic.cn', 'open.gtimg.cn', 'miniapp.gtimg.cn', 'multimedia.nt.qq.com.cn'];

/** 回查表容量上限：历史窗口本来只有 20 条左右，200 条足够覆盖多个群同时刷屏。 */
const CARD_CACHE_LIMIT = 200;

/** 卡片回查表的 TTL：历史窗口本来就是内存里的短窗口，10 分钟足够。 */
const CARD_CACHE_TTL_MS = 10 * 60 * 1000;

/** messageId -> { text, at }，Map 的插入顺序即 LRU 顺序（最旧在前）。 */
const cardCache = new Map();

/** 取字段文本（数字转字符串）；空值返回空串，避免拼出「｜｜」。 */
function cardField(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * 是否是 QQ 图片域名（qq.ugcimg.cn / open.gtimg.cn / miniapp.gtimg.cn / qqbot.ugcimg.cn）。
 * 用 URL 解析拿 hostname，避免「含子串但不是该域名」的误判。
 * @param {string} value
 * @returns {boolean}
 */
export function isQqImageUrl(value) {
  const text = cardField(value);
  if (!text) return false;
  let host = '';
  try {
    host = new URL(text.startsWith('//') ? 'https:' + text : text).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    // 不是合法 URL（如纯域名文本）：退化为整串匹配
    host = text.toLowerCase();
  }
  return QQ_IMAGE_HOSTS.some((domain) => host === domain || host.endsWith('.' + domain));
}

/**
 * 剥掉 ark.prompt 里的 `[QQ小程序]`、`[分享]` 之类前缀，得到真正的摘要文本。
 * prompt 是 QQ 客户端自动拼的「[模板名]标题」，方括号里的模板名对模型没有信息量。
 * @param {string} value
 * @returns {string}
 */
export function stripCardPromptPrefix(value) {
  const text = cardField(value);
  if (!text) return '';
  return text.replace(/^\s*[[［【][^\]］】]*[\]］】]\s*/, '').trim();
}

/**
 * 从消息里取 ark_data：优先 raw.ark_data（SDK 把整个事件体放在 raw 里），其次 msg.ark_data。
 * @param {object} msg
 * @returns {object|null}
 */
export function pickArkData(msg) {
  const raw = msg && typeof msg.raw === 'object' && msg.raw ? msg.raw : {};
  const fromRaw = raw.ark_data && typeof raw.ark_data === 'object' ? raw.ark_data : null;
  if (fromRaw) return fromRaw;
  return msg && msg.ark_data && typeof msg.ark_data === 'object' ? msg.ark_data : null;
}

/**
 * 卡片类型标记：ark_name > ark_type（数字或字符串）。
 * @param {object} ark
 * @returns {string} 无可用模板名时返回空串
 */
export function cardTemplate(ark) {
  const source = ark && typeof ark === 'object' ? ark : {};
  const name = cardField(source.ark_name);
  if (name) return name;
  const typeText = cardField(source.ark_type);
  return typeText ? 'type=' + typeText : '';
}

// 图片地址只在当前节点内比较。普通地址必须完整匹配，QQ 下载地址允许单一签名轮换。
function artworkKey(url) {
  if (typeof url !== 'string' || !url || url.length > 4096) return '';
  try {
    const u = new URL(url.startsWith('//') ? 'https:' + url : url);
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    u.hash = '';
    // 去签名后的键不能与本来就缺签名的地址相等。
    const key = qqMediaKey(u.href);
    return key ? 'qq:' + key : 'exact:' + u.href;
  } catch { return ''; }
}

export function cardArtwork(ark) {
  const fields = ark?.fields;
  const preview = artworkKey(fields?.preview);
  const logo = artworkKey(fields?.source_logo);
  return {
    hasPreview: !!preview, hasLogo: !!logo,
    matches(url) {
      if (!preview && !logo) return false;
      const key = artworkKey(url);
      return !!key && (key === preview || key === logo);
    },
  };
}

function pageLink(link, artwork) {
  if (link.length > 2048 || !/^https?:\/\//i.test(link) || /[\s<>\\\x00-\x1f]/.test(link)) return '';
  try {
    const url = new URL(link);
    if (url.username || url.password || isQqImageUrl(link) || artwork.matches(link)) return '';
    // H5 路由可把参数放在片段中，也可能在跳转参数里再嵌一层下载地址。
    const target = decodeURIComponent(url.search + url.hash);
    if (/[?&#](?:rkey|fileid|sign|signature|token|access_token|x-amz-signature)=/i.test(target)) return '';
    return link;
  } catch { return ''; }
}

// 只有 jump_url 能提供网页链接。其它字段里的图片、凭据和签名不得绕过链接检查。
export function cardDetails(ark, artwork = cardArtwork(ark), allow = () => true) {
  const fields = ark?.fields ?? {};
  const read = value => allow(value) ? cardField(value) : '';
  const text = value => read(value).replace(/(?:https?:)?\/\/[^\s<>"']+/gi, '[已隐藏]');
  const template = cardTemplate({ ark_name: text(ark?.ark_name), ark_type: text(ark?.ark_type) });
  const title = text(fields.title);
  const source = text(fields.source) || text(fields.tag);
  const desc = text(fields.desc) || stripCardPromptPrefix(text(ark?.prompt));
  const link = pageLink(read(fields.jump_url), artwork);
  return { template, title, source, desc: desc === title ? '' : desc, link,
    hasPreview: artwork.hasPreview, hasLogo: artwork.hasLogo };
}

/**
 * 把一份 ark_data 渲染成卡片行（只有一行，内容为空时返回 []）。
 *
 * 字段优先级：
 *   标题 fields.title
 *   来源 fields.source > fields.tag
 *   摘要 fields.desc > strip(ark.prompt)   ← 不再回落到 fields.preview（那是封面图）
 *   链接 fields.jump_url                   ← 没有就不输出；QQ 图片域名一律丢弃
 *
 * @param {object} ark ark_data 对象（可从 raw.ark_data 取，见 pickArkData）
 * @param {object} [opts]
 * @param {boolean} [opts.isCard] 消息本体是否被判定为卡片（msgType===3）；此时即使 ark 全空也出 [卡片]
 * @returns {string[]} 0 或 1 行的数组（与 buildCardLines 的历史契约一致）
 */
export function renderCard(ark, opts = {}) {
  const hasArk = ark && typeof ark === 'object';
  if (!hasArk && opts.isCard !== true) return [];
  const { template, title, source: from, desc, link } = cardDetails(ark);
  const head = '[卡片' + (template ? ':' + template : '') + ']';

  // 内容字段全空：只出类型标记兜底，别丢掉「这是张卡片」这个事实
  if (!title && !from && !desc && !link) return [head];

  const parts = [title, from, desc, link].filter((part) => part !== '');
  const line = head + ' ' + parts.join('｜') + (link ? '' : NO_LINK_MARK);
  return [line];
}

/**
 * 记住一条卡片消息的渲染结果，供群历史回查（SDK historyBuffer 不保存 ark_data）。
 * @param {string} messageId 消息 id（空值直接忽略：历史条目没有 id 时也无从匹配）
 * @param {string|string[]} text 卡片行（接受 renderCard 的返回值或单行字符串）
 */
export function rememberCard(messageId, text) {
  const id = cardField(messageId);
  if (!id) return;
  const lines = Array.isArray(text) ? text : [text];
  const body = lines.map((line) => cardField(line)).filter((line) => line !== '').join('\n');
  if (!body) return;
  cardCache.delete(id);
  cardCache.set(id, { text: body, at: Date.now() });
  // LRU 淘汰：超上限时从最旧的一条开始删
  while (cardCache.size > CARD_CACHE_LIMIT) {
    const oldest = cardCache.keys().next();
    if (oldest.done) break;
    cardCache.delete(oldest.value);
  }
}

/**
 * 按 messageId 回查卡片正文；未命中或已过期返回空串。
 * 过期条目顺手删掉，避免 TTL 失效的条目占着 LRU 位置。
 * @param {string} messageId
 * @returns {string}
 */
export function lookupCard(messageId) {
  const id = cardField(messageId);
  if (!id) return '';
  const hit = cardCache.get(id);
  if (!hit) return '';
  if (Date.now() - hit.at > CARD_CACHE_TTL_MS) {
    cardCache.delete(id);
    return '';
  }
  return hit.text;
}

/**
 * 把一条消息渲染成卡片行（入站主流程与历史回填共用同一套规则）。
 * 非卡片消息返回 []。
 * @param {object} msg QQ 入站消息
 * @returns {string[]}
 */
export function renderMessageCard(msg) {
  const ark = pickArkData(msg);
  const isCard = msg && Number(msg.msgType) === 3;
  if (!isCard && !ark) return [];
  return renderCard(ark, { isCard });
}

/** 清空回查表（仅测试/重载用）。 */
export function clearCardCache() {
  cardCache.clear();
}

/** 当前回查表粒度（测试用）。 */
export function cardCacheSize() {
  return cardCache.size;
}

/** 回查表上限与 TTL（测试用，避免魔法数字）。 */
export const CARD_CACHE_LIMITS = Object.freeze({ max: CARD_CACHE_LIMIT, ttlMs: CARD_CACHE_TTL_MS });

/** 无链接标记导出，便于测试断言（避免测试里硬编码中文串）。 */
export const CARD_NO_LINK_MARK = NO_LINK_MARK;
