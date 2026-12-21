/**
 * qq/avatar-access —— 统一的同群头像权限判定与跨群隔离解析层。
 *
 * 设计目标：
 *  1. 放宽日常中文口语判定（如「我的头像是谁」「我头像帅吗」「看看头像」），避免漏词或误杀「别人/特别」；
 *  2. 复用群友库 members.avatars 内存（24h）与 SQLite（30 天）本地缓存，减少重复请求；
 *  3. 按用途（purpose）分级授权：
 *     - 'view'      查看描述：受配置档 vision.avatarScope（'self' 仅本人 / 'group' 同群已发言成员）控制；
 *     - 'local_toy' 未来本地滤镜/梗图小玩具：不上传第三方 AI，同样受 vision.avatarScope 控制；
 *     - 'ai_edit'   上传第三方 AI 改图：始终严格仅限发言人本人（'self'）；
 *  4. 严格跨群隔离：哪怕开启 'group'，也只允许读取在当前群（peer）实际出现过的成员头像，
 *     绝不从其他群的 members 行偷取头像。
 */
import { hasForwardRecord } from './forward-render.js';

const AVATAR_MENTION_RE = /头像|\b(?:avatar|profile picture)\b/i;
const REFUSE_AVATAR_RE = /(?:别|不要|不用|不许|禁止|无需|不想|不准)\s*(?:看|读|用|拿|查|获取|提取|识别|分析|评价).{0,10}头像|\b(?:never|don['’]t|do not)\s+(?:look|view|use|describe).{0,20}(?:avatar|profile picture)\b/i;
const OWN_PRONOUN_RE = /我|本人|自己|\bmy\b/i;
const OTHER_AVATAR_RE = /(?:他|她|它|TA|对方|群主|管理员|上面|楼上|别人)(?:们)?的?(?:QQ)?头像|\b(?:his|her|their)\s+(?:avatar|profile picture)\b/i;
const DRAWING_AVATAR_RE = /(?:用|拿|把|参考|获取|提取|根据|照着).{0,15}头像|头像.{0,12}(?:画|改图|绘|生成|做成|当作参考|替换|换)|\buse my (?:avatar|profile picture)\b/i;

const SELF_TARGETS = new Set(['', 'self', 'me', '我', '本人', '自己', '我的', '我的头像']);
const QUOTE_OR_MENTION_TARGETS = new Set(['quoted', 'quote', 'mention', 'mentioned', '引用', '他', '她', 'ta', '对方', '楼上', '上面', '这个', '这个人']);

/** 本轮文本是否允许查看头像（已排除转发记录与明确拒绝）。 */
export function requestsAvatarView(text, { scope = 'self' } = {}) {
  const value = typeof text === 'string' ? text : '';
  if (!value || hasForwardRecord(value)) return false;
  if (REFUSE_AVATAR_RE.test(value)) return false;
  if (!AVATAR_MENTION_RE.test(value)) return false;
  if (scope === 'group') return true;
  if (OTHER_AVATAR_RE.test(value) && !OWN_PRONOUN_RE.test(value)) return false;
  return true;
}

/** 本轮文本是否明确请求拿本人头像用于原生 AI 改图。 */
export function requestsAvatarForDrawing(text) {
  const value = typeof text === 'string' ? text : '';
  if (!requestsAvatarView(value, { scope: 'self' })) return false;
  return DRAWING_AVATAR_RE.test(value);
}

/** 从当前群的本地历史记录中收集曾在本群发言的成员（严格限定 bot_id + peer，杜绝跨群）。 */
function groupObservedMembers(db, botId, peer) {
  const map = new Map();
  if (!db || !botId || !peer) return map;
  const add = (openid, name) => {
    const id = typeof openid === 'string' ? openid.trim() : '';
    if (!id) return;
    const label = typeof name === 'string' ? name.trim() : '';
    const existing = map.get(id);
    if (!existing) map.set(id, { openid: id, names: new Set(label ? [label] : []) });
    else if (label) existing.names.add(label);
  };
  for (const table of ['flow_messages', 'messages']) {
    try {
      const rows = db.prepare(
        `SELECT DISTINCT sender_id, sender_name FROM ${table} WHERE bot_id = ? AND peer = ? AND sender_id != '' ORDER BY id DESC LIMIT 200`,
      ).all(botId, peer);
      for (const row of rows) add(row.sender_id, row.sender_name);
    } catch { /* 单测或无表时忽略 */ }
  }
  return map;
}

/**
 * 解析同群头像目标与可用缓存令牌。
 *
 * @returns {{ ok: true, avatar: object } | { ok: false, code: string, message: string }}
 */
export function resolveGroupAvatar({
  db,
  members,
  botId,
  appId,
  peer,
  senderId,
  quoteAuthorId = '',
  mentionedOpenids = [],
  settings = {},
  target = 'self',
  purpose = 'view',
} = {}) {
  const avatars = members?.avatars;
  if (!avatars || !botId || !appId || typeof peer !== 'string' || !peer.startsWith('group:')) {
    return { ok: false, code: 'unavailable', message: '暂时看不到群聊头像，请直接发图。' };
  }
  const allowGroup = purpose !== 'ai_edit' && settings?.vision?.avatarScope === 'group';
  const rawTarget = typeof target === 'string' ? target.trim() : '';
  const lower = rawTarget.toLowerCase();

  const buildForOpenid = (openid) => {
    if (!openid) return { ok: false, code: 'not_found', message: '未找到目标成员，请让对方发句话或直接发图。' };
    const member = typeof members.getByOpenid === 'function' ? members.getByOpenid(botId, openid, peer) : null;
    if (!member) {
      return { ok: false, code: 'not_found', message: '还没有记录到该成员的头像，请让对方在群里发句话或直接发图。' };
    }
    const token = avatars.token?.(member, appId);
    if (!token) {
      return { ok: false, code: 'no_avatar', message: '该成员暂无可用头像缓存，请让对方在群里发句话或直接发图。' };
    }
    return {
      ok: true,
      avatar: {
        botId,
        peer,
        appId,
        id: member.id,
        openid: member.openid,
        nickname: member.nickname || '',
        token,
      },
    };
  };

  if (SELF_TARGETS.has(lower)) {
    return buildForOpenid(senderId);
  }

  if (!allowGroup) {
    return {
      ok: false,
      code: 'scope_self_only',
      message: '当前配置档仅允许查看发言人本人头像；如需查看同群成员头像，请在「配置档 → 能力与权限 → 图片与头像权限」开启「同群已发言成员头像」。',
    };
  }

  const mentions = Array.isArray(mentionedOpenids)
    ? mentionedOpenids.filter(id => typeof id === 'string' && id.trim() !== '')
    : [];

  if (QUOTE_OR_MENTION_TARGETS.has(lower)) {
    if (quoteAuthorId) return buildForOpenid(quoteAuthorId);
    if (mentions.length === 1) return buildForOpenid(mentions[0]);
    if (mentions.length > 1) {
      return { ok: false, code: 'ambiguous', message: '消息里提到了多位群友，请明确指出要看哪一位的头像。' };
    }
    return { ok: false, code: 'not_found', message: '没有定位到目标群友，请引用对方消息、@对方或说出昵称。' };
  }

  // 在当前群观测到的成员中按昵称或同群 openid 精确/唯一子串匹配（严格跨群隔离）
  const observed = groupObservedMembers(db, botId, peer);
  for (const id of [senderId, quoteAuthorId, ...mentions]) {
    if (!id) continue;
    if (!observed.has(id)) observed.set(id, { openid: id, names: new Set() });
    const m = typeof members.getByOpenid === 'function' ? members.getByOpenid(botId, id, peer) : null;
    if (m?.nickname) observed.get(id).names.add(m.nickname);
  }
  for (const entry of observed.values()) {
    const m = typeof members.getByOpenid === 'function' ? members.getByOpenid(botId, entry.openid, peer) : null;
    if (m?.nickname) entry.names.add(m.nickname);
  }

  // 1) 直接命中当前群内的 openid
  if (observed.has(rawTarget)) {
    return buildForOpenid(rawTarget);
  }

  // 2) 昵称精确匹配（不区分大小写）
  const exact = [];
  const partial = [];
  for (const entry of observed.values()) {
    const names = [...entry.names];
    if (names.some(n => n.toLowerCase() === lower)) exact.push(entry.openid);
    else if (names.some(n => n.toLowerCase().includes(lower))) partial.push(entry.openid);
  }
  if (exact.length === 1) return buildForOpenid(exact[0]);
  if (exact.length > 1) {
    return { ok: false, code: 'ambiguous', message: '本群有重名成员，请引用对方消息或 @ 对方再试。' };
  }
  if (partial.length === 1) return buildForOpenid(partial[0]);
  if (partial.length > 1) {
    return { ok: false, code: 'ambiguous', message: '本群匹配到多位群友，请给出更完整的昵称、@对方或引用对方消息。' };
  }
  return {
    ok: false,
    code: 'not_in_group',
    message: '「' + rawTarget + '」近期未在本群发言，暂时拿不到他的头像；请让对方在群里发句话或直接发图。',
  };
}

export default { requestsAvatarView, requestsAvatarForDrawing, resolveGroupAvatar };
