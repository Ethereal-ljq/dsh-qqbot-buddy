/**
 * qq/platform-info —— 调用 QQ 机器人官方 API v2 拉取群基本信息与用户基本信息。
 *
 * 接口依据（2026-11-16 / 2026-12-11 官方变更）：
 *  - GET /v2/groups/{group_openid}/info（30 QPS）：group_name、group_finger_memo、
 *    group_member_num、owner_openid、union_group_openid
 *  - GET /v2/users/{user_openid}/info（10 QPS）：用户昵称与头像
 *
 * 设计原则：
 *  - 永远不抛异常阻断正常聊天或网关启动；
 *  - 部分应用可能尚未开通对应接口权限（返回 403/11254 等），静默记录并返回可读错误；
 *  - 仅在会话未手填中文备注名时自动填充真实群名/昵称，绝不覆盖用户手动备注。
 */
import { createConversationsStore, normalizePeer } from '../core/conversations/store.js';
import { parsePeer } from '../core/peer.js';

function cleanStr(value, max = 120) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function errSummary(err) {
  if (!err) return '未知错误';
  const parts = [];
  if (err.status) parts.push('HTTP ' + err.status);
  if (err.code !== undefined && err.code !== null && err.code !== '') parts.push('code=' + err.code);
  const msg = err.message || String(err);
  if (msg) parts.push(msg);
  return parts.join(' ').slice(0, 200);
}

/** 查询单个 QQ 群基本信息。 */
export async function fetchGroupInfo(bot, groupOpenid) {
  const id = cleanStr(groupOpenid, 128);
  if (!id) return { ok: false, error: '缺少群 OpenID' };
  if (!bot?.api || typeof bot.api.get !== 'function') {
    return { ok: false, error: '机器人未就绪或 SDK 不支持 api.get' };
  }
  try {
    const data = await bot.api.get('/v2/groups/' + encodeURIComponent(id) + '/info');
    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'QQ 接口返回空数据' };
    }
    const groupName = cleanStr(data.group_name || data.name || '', 80);
    const groupMemo = cleanStr(data.group_finger_memo || data.memo || '', 300);
    const ownerOpenid = cleanStr(data.owner_openid || '', 128);
    const unionGroupOpenid = cleanStr(data.union_group_openid || '', 128);
    const rawNum = Number(data.group_member_num ?? data.member_count);
    const memberNum = Number.isInteger(rawNum) && rawNum >= 0 ? rawNum : undefined;
    return {
      ok: true,
      groupName,
      groupMemo,
      ownerOpenid,
      unionGroupOpenid,
      ...(memberNum !== undefined ? { memberNum } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      status: err?.status,
      code: err?.code,
      error: errSummary(err),
    };
  }
}

/** 查询单个 QQ 用户基本信息。 */
export async function fetchUserInfo(bot, userOpenid) {
  const id = cleanStr(userOpenid, 128);
  if (!id) return { ok: false, error: '缺少用户 OpenID' };
  if (!bot?.api || typeof bot.api.get !== 'function') {
    return { ok: false, error: '机器人未就绪或 SDK 不支持 api.get' };
  }
  try {
    const data = await bot.api.get('/v2/users/' + encodeURIComponent(id) + '/info');
    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'QQ 接口返回空数据' };
    }
    const nickname = cleanStr(data.username || data.nick || data.nickname || '', 80);
    const avatar = cleanStr(data.avatar || data.avatar_url || data.head_url || '', 500);
    return { ok: true, nickname, avatar };
  } catch (err) {
    return {
      ok: false,
      status: err?.status,
      code: err?.code,
      error: errSummary(err),
    };
  }
}

/** 同步单个会话（群聊或私聊）的 QQ 平台基础资料到本地台账与群友库。 */
export async function syncPeerInfo({ bot, db, members, botId, appId = '', peer, fillEmptyName = true } = {}) {
  const normalized = normalizePeer(peer);
  if (!botId || !normalized || !db) return { peer: normalized || String(peer || ''), ok: false, error: '参数不完整' };
  const parsed = parsePeer(normalized);
  if (!parsed) return { peer: normalized, ok: false, error: '无效会话标识' };

  const store = createConversationsStore({ db });
  const before = store.getConversation(botId, normalized);

  if (parsed.type === 'group') {
    const info = await fetchGroupInfo(bot, parsed.id);
    if (!info.ok) return { peer: normalized, kind: 'group', ok: false, error: info.error };
    const metaPatch = {
      ...(info.groupName ? { qqGroupName: info.groupName } : {}),
      ...(info.groupMemo ? { groupMemo: info.groupMemo } : {}),
      ...(info.ownerOpenid ? { ownerOpenid: info.ownerOpenid } : {}),
      ...(info.unionGroupOpenid ? { unionGroupOpenid: info.unionGroupOpenid } : {}),
      ...(info.memberNum !== undefined ? { memberNum: info.memberNum } : {}),
    };
    const after = store.saveConversationMeta(botId, normalized, metaPatch, { fillEmptyName });
    if (info.ownerOpenid && members && typeof members.get === 'function' && typeof members.upsert === 'function') {
      try {
        if (members.get({ botId, openid: info.ownerOpenid })) {
          members.upsert({ botId, peerScope: normalized, openid: info.ownerOpenid, groupRole: 'owner' });
        }
      } catch { /* 群友角色回填失败不影响同步结果 */ }
    }
    return {
      peer: normalized,
      kind: 'group',
      ok: true,
      nameFilled: Boolean(!before?.name && after?.name),
      qqGroupName: info.groupName,
      memberNum: info.memberNum,
      ownerOpenid: info.ownerOpenid,
      conversation: after,
    };
  }

  // c2c 私聊用户基本信息
  const info = await fetchUserInfo(bot, parsed.id);
  if (!info.ok) return { peer: normalized, kind: 'c2c', ok: false, error: info.error };
  const metaPatch = info.nickname ? { qqUserName: info.nickname } : {};
  const after = store.saveConversationMeta(botId, normalized, metaPatch, { fillEmptyName });
  if (members && typeof members.upsert === 'function' && (info.nickname || info.avatar)) {
    try {
      const member = members.upsert({ botId, openid: parsed.id, nickname: info.nickname });
      if (info.avatar && member?.openid === parsed.id && appId) {
        members.avatars?.remember?.(member, appId, info.avatar);
      }
    } catch { /* 群友库更新失败不影响同步结果 */ }
  }
  return {
    peer: normalized,
    kind: 'c2c',
    ok: true,
    nameFilled: Boolean(!before?.name && after?.name),
    qqUserName: info.nickname,
    conversation: after,
  };
}

/** 批量同步某台 Bot 的群聊与私聊平台信息。 */
export async function syncBotConversationsInfo({
  bot,
  db,
  members,
  botId,
  appId = '',
  peers = null,
  onlyMissingName = false,
  logger = null,
} = {}) {
  if (!bot || !db || !botId) {
    return { total: 0, synced: 0, updated: 0, failed: 0, results: [] };
  }
  const store = createConversationsStore({ db });
  let targets;
  if (Array.isArray(peers) && peers.length > 0) {
    targets = [...new Set(peers.map(normalizePeer).filter(Boolean))];
  } else {
    const access = store.getBotAccess(botId);
    const set = new Set();
    for (const id of access.group.allow) set.add('group:' + id);
    for (const id of access.c2c.allow) set.add('c2c:' + id);
    for (const conv of store.listConversations(botId)) {
      if (conv.enabled) set.add(conv.peer);
    }
    targets = [...set];
  }

  if (onlyMissingName) {
    targets = targets.filter((peer) => {
      const conv = store.getConversation(botId, peer);
      return !conv || (!conv.name && !conv.meta?.syncedAt);
    });
  }

  const results = [];
  let synced = 0;
  let updated = 0;
  let failed = 0;
  for (const peer of targets) {
    const res = await syncPeerInfo({ bot, db, members, botId, appId, peer, fillEmptyName: true });
    results.push({
      peer: res.peer,
      kind: res.kind,
      ok: res.ok,
      nameFilled: Boolean(res.nameFilled),
      qqGroupName: res.qqGroupName || '',
      qqUserName: res.qqUserName || '',
      memberNum: res.memberNum,
      error: res.error || '',
    });
    if (res.ok) {
      synced += 1;
      if (res.nameFilled) updated += 1;
    } else {
      failed += 1;
    }
  }
  if (updated > 0) {
    logger?.info?.(`已从 QQ 平台自动同步 ${updated} 个会话名称（bot=${botId}）`);
  }
  return { total: targets.length, synced, updated, failed, results };
}
