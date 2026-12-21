/**
 * core/members/store —— 群友库（方式 1：同一 Bot 共享档案 owner_peer=''，经 member_groups 区分群聊）。
 *
 * 职责：
 * - upsert：以 openid 为自然键合并写入；nickname/note/profile 的“空值”不会冲掉已有值
 *   （QQ 侧经常只拿到 openid 或昵称，不能把人工备注抹掉）；note 上限 2000 字；
 * - list/search：按 bot 隔离，支持昵称/备注 LIKE 检索（ESCAPE '!' 防止 % _ 被当通配符）；
 * - get/remove/count：控制台管理面使用。
 */
import { createMemberAvatars } from './avatars.js';
import { all, get, run, withTx } from '../db.js';

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
/** 备注长度上限（控制台语义）。 */
const MAX_NOTE = 2000;
const MAX_NICKNAME = 80;
const MAX_OPENID = 128;

const MEMBER_COLUMNS = `
  id,
  bot_id AS botId,
  openid,
  nickname,
  note,
  profile_json AS profileJson,
  updated_at AS updatedAt
`;

/** 必填 botId。 */
function requireBotId(botId) {
  const value = String(botId === undefined || botId === null ? '' : botId).trim();
  if (value === '') throw new TypeError('members store: botId 不能为空');
  return value;
}

/** 必填 openid。 */
function requireOpenid(openid) {
  const value = String(openid === undefined || openid === null ? '' : openid).trim();
  if (value === '') throw new TypeError('members store: openid 不能为空');
  if (value.length > MAX_OPENID) throw new TypeError('members store: openid 过长');
  return value;
}

/** 正整数 id；非法返回 null。 */
function toId(id) {
  const value = Number(id);
  if (!Number.isInteger(value) || value <= 0) return null;
  return value;
}

/** 文本归一化：undefined/null/空白 一律视为“未提供”（合并时保留旧值）。 */
function cleanText(value, max) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (text === '') return undefined;
  return text.slice(0, max);
}

/** JSON 对象解析；非对象返回 null。 */
function parseObject(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 入参 profile/profileJson → 对象 | null（清空）| undefined（未提供）。 */
function parseProfile(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  return parseObject(value);
}

/** 群内身份归一化：仅接受 owner / admin / member，其余视作未提供。 */
function normalizeGroupRole(value) {
  if (typeof value !== 'string') return '';
  const role = value.trim().toLowerCase();
  return role === 'owner' || role === 'admin' || role === 'member' ? role : '';
}

function mapRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    botId: row.botId,
    openid: row.openid,
    nickname: row.nickname === undefined ? null : row.nickname,
    note: row.note === undefined ? null : row.note,
    profileJson: parseObject(row.profileJson),
    updatedAt: Number(row.updatedAt) || 0,
  };
}

/**
 * 创建群友库 store。
 * @param {{db: import('node:sqlite').DatabaseSync, now?: () => number, fetchImage?: typeof fetch}} options
 */
export function createMembersStore({ db, now = Date.now, fetchImage } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('createMembersStore: 需要由 lib/core/db.js 的 openDb() 打开的 db');
  }

  const avatars = createMemberAvatars({ db, now, fetchImage });

  function hasMemberGroupsTable() {
    try {
      return Boolean(get(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='member_groups'"));
    } catch {
      return false;
    }
  }

  function hasGroupNicknameColumn() {
    try {
      const cols = all(db, 'PRAGMA table_info(member_groups)');
      return cols.some(c => c.name === 'group_nickname');
    } catch {
      return false;
    }
  }

  function hasGroupRoleColumn() {
    try {
      const cols = all(db, 'PRAGMA table_info(member_groups)');
      return cols.some(c => c.name === 'group_role');
    } catch {
      return false;
    }
  }

  /** 记录群友在某群聊中出现过，并保存该群内的独立群名片与群内身份（方式 1：同一 Bot 共享档案，按 member_groups 区分群聊）。 */
  function recordMemberGroup(botId, peerScope, openid, stamp, groupNickname, groupRole) {
    if (typeof peerScope !== 'string' || !peerScope.startsWith('group:') || !hasMemberGroupsTable()) return;
    const cleanGroupNick = cleanText(groupNickname, MAX_NICKNAME) || '';
    const cleanGroupRole = normalizeGroupRole(groupRole);
    try {
      const withNick = hasGroupNicknameColumn();
      const withRole = hasGroupRoleColumn();
      if (withNick && withRole) {
        run(db, `INSERT INTO member_groups(bot_id, peer, openid, last_seen_at, group_nickname, group_role) VALUES(?,?,?,?,?,?)
          ON CONFLICT(bot_id, peer, openid) DO UPDATE SET
            last_seen_at = MAX(member_groups.last_seen_at, excluded.last_seen_at),
            group_nickname = CASE WHEN excluded.group_nickname != '' THEN excluded.group_nickname ELSE member_groups.group_nickname END,
            group_role = CASE WHEN excluded.group_role != '' THEN excluded.group_role ELSE member_groups.group_role END`,
          botId, peerScope.trim(), openid, stamp, cleanGroupNick, cleanGroupRole);
      } else if (withNick) {
        run(db, `INSERT INTO member_groups(bot_id, peer, openid, last_seen_at, group_nickname) VALUES(?,?,?,?,?)
          ON CONFLICT(bot_id, peer, openid) DO UPDATE SET
            last_seen_at = MAX(member_groups.last_seen_at, excluded.last_seen_at),
            group_nickname = CASE WHEN excluded.group_nickname != '' THEN excluded.group_nickname ELSE member_groups.group_nickname END`,
          botId, peerScope.trim(), openid, stamp, cleanGroupNick);
      } else {
        run(db, `INSERT INTO member_groups(bot_id, peer, openid, last_seen_at) VALUES(?,?,?,?)
          ON CONFLICT(bot_id, peer, openid) DO UPDATE SET last_seen_at = MAX(member_groups.last_seen_at, excluded.last_seen_at)`,
          botId, peerScope.trim(), openid, stamp);
      }
    } catch { /* 外键缺失（如单测未插 bots 行）时忽略 */ }
  }

  /** 批量加载成员所属的群聊、本群名片与本群身份。 */
  function groupsByOpenids(botId, openids) {
    const groupsMap = new Map();
    const nickMap = new Map();
    const roleMap = new Map();
    if (!openids.length || !hasMemberGroupsTable()) return { groupsMap, nickMap, roleMap };
    const placeholders = openids.map(() => '?').join(',');
    const withNick = hasGroupNicknameColumn();
    const withRole = hasGroupRoleColumn();
    const extraCols = (withNick ? ', group_nickname AS groupNickname' : '') + (withRole ? ', group_role AS groupRole' : '');
    const rows = all(db,
      `SELECT openid, peer${extraCols} FROM member_groups WHERE bot_id = ? AND openid IN (${placeholders}) ORDER BY last_seen_at DESC, peer ASC`,
      botId, ...openids);
    for (const row of rows) {
      let list = groupsMap.get(row.openid);
      if (!list) { list = []; groupsMap.set(row.openid, list); }
      list.push(row.peer);
      if (withNick && typeof row.groupNickname === 'string' && row.groupNickname.trim() !== '') {
        let nicks = nickMap.get(row.openid);
        if (!nicks) { nicks = {}; nickMap.set(row.openid, nicks); }
        nicks[row.peer] = row.groupNickname.trim();
      }
      const role = withRole ? normalizeGroupRole(row.groupRole) : '';
      if (role) {
        let roles = roleMap.get(row.openid);
        if (!roles) { roles = {}; roleMap.set(row.openid, roles); }
        roles[row.peer] = role;
      }
    }
    return { groupsMap, nickMap, roleMap };
  }

  function attachGroups(botId, items) {
    if (!items.length) return items;
    const { groupsMap, nickMap, roleMap } = groupsByOpenids(botId, items.map(item => item.openid));
    return items.map(item => {
      const groupNicknames = nickMap.get(item.openid) || {};
      const groupRoles = roleMap.get(item.openid) || {};
      return {
        ...item,
        groups: groupsMap.get(item.openid) || [],
        groupNicknames,
        groupRoles,
      };
    });
  }

  // 方式 1：群友档案按 Bot 共享（owner_peer=''），通过 member_groups 表按群聊区分和筛选。
  function getByOpenid(botId, openid) {
    const row = mapRow(get(db, "SELECT " + MEMBER_COLUMNS + " FROM members WHERE bot_id = ? AND openid = ? AND owner_peer = ''", botId, openid));
    if (!row) return null;
    const { groupsMap, nickMap, roleMap } = groupsByOpenids(botId, [row.openid]);
    return {
      ...row,
      groups: groupsMap.get(row.openid) || [],
      groupNicknames: nickMap.get(row.openid) || {},
      groupRoles: roleMap.get(row.openid) || {},
    };
  }

  function getById(botId, id) {
    const row = mapRow(get(db, "SELECT " + MEMBER_COLUMNS + " FROM members WHERE bot_id = ? AND id = ? AND owner_peer = ''", botId, id));
    if (!row) return null;
    const { groupsMap, nickMap, roleMap } = groupsByOpenids(botId, [row.openid]);
    return {
      ...row,
      groups: groupsMap.get(row.openid) || [],
      groupNicknames: nickMap.get(row.openid) || {},
      groupRoles: roleMap.get(row.openid) || {},
    };
  }

  /** 合并规则：新值非空才覆盖；profile 对象浅合并，显式 null/'' 清空。 */
  function mergeFields(existing, input) {
    const nickname = cleanText(input.nickname, MAX_NICKNAME);
    const note = cleanText(input.note, MAX_NOTE);
    const profile = parseProfile(input.profileJson !== undefined ? input.profileJson : input.profile);
    const next = {
      nickname: nickname !== undefined ? nickname : existing.nickname,
      note: note !== undefined ? note : existing.note,
      profileJson: existing.profileJson,
    };
    if (profile === null) {
      next.profileJson = null;
    } else if (profile !== undefined) {
      const base = existing.profileJson && typeof existing.profileJson === 'object' ? existing.profileJson : {};
      next.profileJson = { ...base, ...profile };
    }
    return next;
  }

  /**
   * 按 (botId, ownerPeer, openid) 合并写入。
   * @returns 成员实体 + {created:boolean}
   */
  function upsert(input = {}) {
    const botId = requireBotId(input.botId);
    const openid = requireOpenid(input.openid);
    const existing = getByOpenid(botId, openid);
    const stamp = now();
    if (!existing) {
      const nickname = cleanText(input.nickname, MAX_NICKNAME);
      const note = cleanText(input.note, MAX_NOTE);
      const profile = parseProfile(input.profileJson !== undefined ? input.profileJson : input.profile);
      run(db,
        "INSERT INTO members(bot_id, openid, nickname, note, profile_json, updated_at, owner_peer) VALUES(?,?,?,?,?,?,'')",
        botId, openid,
        nickname === undefined ? null : nickname,
        note === undefined ? null : note,
        profile === undefined || profile === null ? null : JSON.stringify(profile),
        stamp);
      recordMemberGroup(botId, input.peerScope, openid, stamp, input.groupNickname, input.groupRole);
      return { ...getByOpenid(botId, openid), created: true };
    }
    const next = mergeFields(existing, input);
    run(db,
      'UPDATE members SET nickname = ?, note = ?, profile_json = ?, updated_at = ? WHERE bot_id = ? AND id = ?',
      next.nickname === undefined ? null : next.nickname,
      next.note === undefined ? null : next.note,
      next.profileJson === null ? null : JSON.stringify(next.profileJson),
      stamp, botId, existing.id);
    recordMemberGroup(botId, input.peerScope, openid, stamp, input.groupNickname, input.groupRole);
    return { ...getByOpenid(botId, openid), created: false };
  }

  /** 按 id 更新（控制台 PATCH）：字段合并规则同 upsert，找不到返回 null。 */
  function update(input = {}) {
    const botId = requireBotId(input.botId);
    const id = toId(input.id);
    if (id === null) throw new TypeError('members store: id 非法');
    const existing = getById(botId, id);
    if (!existing) return null;
    const next = mergeFields(existing, input);
    run(db,
      'UPDATE members SET nickname = ?, note = ?, profile_json = ?, updated_at = ? WHERE id = ? AND bot_id = ?',
      next.nickname === undefined ? null : next.nickname,
      next.note === undefined ? null : next.note,
      next.profileJson === null ? null : JSON.stringify(next.profileJson),
      now(), id, botId);
    return getById(botId, id);
  }

  /** LIKE 模式转义（ESCAPE '!'）。 */
  function likePattern(text) {
    const escaped = String(text).replace(/[!%_]/g, (ch) => '!' + ch);
    return '%' + escaped + '%';
  }

  /** 列表；支持按群 peer 筛选（经 member_groups 关联）以及按 nickname / note / openid 检索。 */
  function list({ botId, peer, peerScope, limit = DEFAULT_LIST_LIMIT, offset = 0, query = '' } = {}) {
    const owner = requireBotId(botId);
    const size = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(Number(limit)) || DEFAULT_LIST_LIMIT));
    const skip = Math.max(0, Math.floor(Number(offset)) || 0);
    const keyword = String(query === undefined || query === null ? '' : query).trim();
    const filterPeer = typeof peer === 'string' && peer.trim().startsWith('group:')
      ? peer.trim()
      : '';

    let rows;
    if (filterPeer && hasMemberGroupsTable()) {
      const withNick = hasGroupNicknameColumn();
      const withRole = hasGroupRoleColumn();
      const mCols = `m.id, m.bot_id AS botId, m.openid, m.nickname, m.note, m.profile_json AS profileJson, m.updated_at AS updatedAt${withNick ? ', mg.group_nickname AS groupNickname' : ''}${withRole ? ', mg.group_role AS groupRole' : ''}`;
      rows = keyword === ''
        ? all(db,
          `SELECT ${mCols} FROM members m
           JOIN member_groups mg ON mg.bot_id = m.bot_id AND mg.openid = m.openid
           WHERE m.bot_id = ? AND m.owner_peer = '' AND mg.peer = ?
           ORDER BY mg.last_seen_at DESC, m.id DESC LIMIT ? OFFSET ?`,
          owner, filterPeer, size, skip)
        : all(db,
          `SELECT ${mCols} FROM members m
           JOIN member_groups mg ON mg.bot_id = m.bot_id AND mg.openid = m.openid
           WHERE m.bot_id = ? AND m.owner_peer = '' AND mg.peer = ?
             AND (m.nickname LIKE ? ESCAPE '!' OR m.note LIKE ? ESCAPE '!' OR m.openid LIKE ? ESCAPE '!'${withNick ? " OR mg.group_nickname LIKE ? ESCAPE '!'" : ''})
           ORDER BY mg.last_seen_at DESC, m.id DESC LIMIT ? OFFSET ?`,
          ...(withNick
            ? [owner, filterPeer, likePattern(keyword), likePattern(keyword), likePattern(keyword), likePattern(keyword), size, skip]
            : [owner, filterPeer, likePattern(keyword), likePattern(keyword), likePattern(keyword), size, skip]));
    } else {
      rows = keyword === ''
        ? all(db, "SELECT " + MEMBER_COLUMNS + " FROM members WHERE bot_id = ? AND owner_peer = '' ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?", owner, size, skip)
        : all(db,
          "SELECT " + MEMBER_COLUMNS + " FROM members WHERE bot_id = ? AND owner_peer = '' AND (nickname LIKE ? ESCAPE '!' OR note LIKE ? ESCAPE '!' OR openid LIKE ? ESCAPE '!') ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?",
          owner, likePattern(keyword), likePattern(keyword), likePattern(keyword), size, skip);
    }
    return attachGroups(owner, rows.map(row => {
      const mapped = mapRow(row);
      if (filterPeer && typeof row.groupNickname === 'string' && row.groupNickname.trim() !== '') {
        mapped.groupNickname = row.groupNickname.trim();
      }
      const role = filterPeer ? normalizeGroupRole(row.groupRole) : '';
      if (role) mapped.groupRole = role;
      return mapped;
    }));
  }

  /** 按 id 或 openid 取单个成员。 */
  function getMember(selector = {}) {
    const botId = requireBotId(selector.botId);
    if (selector.id !== undefined) {
      const id = toId(selector.id);
      return id === null ? null : getById(botId, id);
    }
    if (selector.openid !== undefined) return getByOpenid(botId, requireOpenid(selector.openid));
    return null;
  }

  /** 删除；返回 {removed,id}。 */
  function remove({ botId, id } = {}) {
    const owner = requireBotId(botId);
    const target = toId(id);
    if (target === null) return { removed: false, id: null };
    const existing = getById(owner, target);
    const result = run(db, "DELETE FROM members WHERE id = ? AND bot_id = ? AND owner_peer = ''", target, owner);
    if (result.changes) {
      avatars.drop(target);
      if (existing && hasMemberGroupsTable()) {
        try { run(db, 'DELETE FROM member_groups WHERE bot_id = ? AND openid = ?', owner, existing.openid); } catch { /* ignore */ }
      }
    }
    return { removed: Number(result && result.changes ? result.changes : 0) > 0, id: target };
  }

  /** 该 bot（或指定群聊）的群友数。 */
  function count({ botId, peer } = {}) {
    const owner = requireBotId(botId);
    const filterPeer = typeof peer === 'string' && peer.trim().startsWith('group:') ? peer.trim() : '';
    if (filterPeer && hasMemberGroupsTable()) {
      const row = get(db,
        "SELECT COUNT(*) AS count FROM members m JOIN member_groups mg ON mg.bot_id = m.bot_id AND mg.openid = m.openid WHERE m.bot_id = ? AND m.owner_peer = '' AND mg.peer = ?",
        owner, filterPeer);
      return Number(row && row.count ? row.count : 0);
    }
    const row = get(db, "SELECT COUNT(*) AS count FROM members WHERE bot_id = ? AND owner_peer = ''", owner);
    return Number(row && row.count ? row.count : 0);
  }

  /** 列出该 bot 下所有出现过群友的群聊 peer 及其人数。 */
  function listGroups(botId) {
    const owner = requireBotId(botId);
    if (!hasMemberGroupsTable()) return [];
    return all(db,
      `SELECT mg.peer, COUNT(*) AS memberCount, MAX(mg.last_seen_at) AS lastSeenAt
       FROM member_groups mg
       JOIN members m ON m.bot_id = mg.bot_id AND m.openid = mg.openid AND m.owner_peer = ''
       WHERE mg.bot_id = ?
       GROUP BY mg.peer
       ORDER BY lastSeenAt DESC, mg.peer ASC`,
      owner).map(r => ({ peer: r.peer, memberCount: Number(r.memberCount) || 0, lastSeenAt: Number(r.lastSeenAt) || 0 }));
  }

  // 归属判断和合并必须观察同一修订，避免跨进程切换时回写旧共享行。
  const atomic = fn => input => db.isTransaction ? fn(input) : withTx(db, () => fn(input));
  return { getByOpenid, upsert: atomic(upsert), update: atomic(update), list, search: list,
    get: getMember, remove: atomic(remove), count, listGroups, avatars };
}
