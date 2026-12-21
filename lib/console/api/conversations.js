/**
 * console/api/conversations —— 「群聊与私聊」一站式实战工作台接口（一刀切新版）。
 *
 * 原则：
 *  1. 准入名单按 Bot 独立存储（bot-access），实时热生效（0 秒免重启），不再依赖跨 Bot 混存的全局 OpenID 列表；
 *  2. 身份极简：仅分「管理员」（Bot 级 + 可选群级）与「普通成员」（可选拉黑），选人直接调用群友库（头像+昵称+OpenID）；
 *  3. 群详情直接修改群备注名、启停开关、配置档绑定、单群功能覆写、本群管理员与拉黑成员，点保存立即生效。
 */
import {
  createConversationsStore,
  normalizePeer,
  normalizeBotAccess,
  normalizeOverrides,
  normalizeIdList,
  isValidId,
} from '../../core/conversations/store.js';
import { createMembersStore } from '../../core/members/store.js';
import { syncBotConversationsInfo } from '../../qq/platform-info.js';
import { parsePeer, pickBinding } from '../../core/peer.js';
import { withTx } from '../../core/db.js';
import { badRequest, notFound, notReady, isPlainObject, queryString, audit } from './helpers.js';

function maskOpenid(id) {
  if (!id) return '';
  if (id.length <= 10) return id;
  return id.slice(0, 6) + '…' + id.slice(-4);
}

function resolveBot(deps, botId) {
  if (!isValidId(botId)) throw badRequest('请选择机器人');
  if (!deps?.db || !deps?.config) throw notReady('未装配会话存储');
  const bot = deps.config.getBot(botId);
  if (!bot) throw notFound('机器人不存在: ' + botId);
  return bot;
}

function decodePeerParam(raw) {
  let decoded = '';
  try {
    decoded = decodeURIComponent(String(raw || ''));
  } catch {
    decoded = String(raw || '');
  }
  return normalizePeer(decoded);
}

function collectInventory(db, botId, store, runtime) {
  const map = new Map();
  const touch = (peer, source, lastAt = 0) => {
    const norm = normalizePeer(peer);
    if (!norm) return null;
    let item = map.get(norm);
    if (!item) {
      const parsed = parsePeer(norm);
      item = { peer: norm, kind: parsed.type, openid: parsed.id, sources: new Set(), lastAt: 0, blockedAt: 0, blockReason: '' };
      map.set(norm, item);
    }
    item.sources.add(source);
    if (lastAt && lastAt > item.lastAt) item.lastAt = lastAt;
    return item;
  };

  const access = store.getBotAccess(botId);
  for (const id of access.group.allow) touch('group:' + id, 'allowlist');
  for (const id of access.c2c.allow) touch('c2c:' + id, 'allowlist');

  for (const conv of store.listConversations(botId)) {
    touch(conv.peer, 'registered', conv.updatedAt);
  }
  for (const row of db.prepare('SELECT peer, updated_at FROM sessions WHERE bot_id = ?').all(botId)) {
    touch(row.peer, 'session', Number(row.updated_at) || 0);
  }
  for (const row of db.prepare('SELECT peer, MAX(created_at) AS at FROM messages WHERE bot_id = ? GROUP BY peer').all(botId)) {
    touch(row.peer, 'messages', Number(row.at) || 0);
  }
  for (const row of db.prepare('SELECT peer, MAX(created_at) AS at FROM flow_messages WHERE bot_id = ? GROUP BY peer').all(botId)) {
    touch(row.peer, 'flow_messages', Number(row.at) || 0);
  }
  for (const row of db.prepare("SELECT scope FROM bindings WHERE bot_id = ? AND (scope LIKE 'qq:group:%' OR scope LIKE 'qq:c2c:%')").all(botId)) {
    touch(row.scope.slice(3), 'binding');
  }

  // 最近被拦记录（内存聚合）
  const blocked = [];
  for (const entry of runtime?.accessLog?.list?.({ limit: 80 }) ?? []) {
    if (entry.botId !== botId || !isValidId(entry.openid)) continue;
    const peer = entry.kind + ':' + entry.openid;
    const check = store.checkAccess(botId, entry.kind, entry.openid);
    if (check.allowed) continue; // 已放行的不再显示在被拦列表
    blocked.push({
      peer,
      kind: entry.kind,
      openid: entry.openid,
      shortId: maskOpenid(entry.openid),
      reason: entry.reason || 'not_in_allowlist',
      count: Number(entry.count) || 1,
      at: Number(entry.at) || 0,
    });
  }
  blocked.sort((a, b) => b.at - a.at);

  return { known: [...map.values()], blocked, access };
}

function buildConversationRow({ db, config, store, botId, bot, item, profilesById, defaultProfile, bindings, memberCounts }) {
  const conv = store.getConversation(botId, item.peer);
  const check = store.checkAccess(botId, item.kind, item.openid);
  const hit = pickBinding(bindings, item.peer);
  const exactBinding = bindings.find(b => b.scope === 'qq:' + item.peer) || null;
  const profile = hit ? profilesById.get(hit.binding.profileId) : defaultProfile;
  const settings = config.getEffectiveSettings(botId, item.peer);
  const reply = settings.reply?.enabled === false ? 'paused' : (settings.reply?.mode || 'adaptive');
  const overrides = conv?.overrides || {};
  const inAllowlist = store.getBotAccess(botId)[item.kind].allow.includes(item.openid);

  return {
    peer: item.peer,
    kind: item.kind,
    openid: item.openid,
    shortId: maskOpenid(item.openid),
    name: conv?.name || '',
    displayName: conv?.name || conv?.meta?.qqGroupName || conv?.meta?.qqUserName
      || (item.kind === 'group' ? '群 ' + maskOpenid(item.openid) : '私聊 ' + maskOpenid(item.openid)),
    meta: conv?.meta || {},
    enabled: conv ? conv.enabled : true,
    allowed: Boolean(bot.enabled && check.allowed),
    accessReason: !bot.enabled ? 'bot_disabled' : check.reason,
    inAllowlist,
    profileId: profile?.id || '',
    profileName: profile?.name || '默认配置',
    exactProfileId: exactBinding?.profileId || '',
    reply,
    overrides,
    admins: conv?.admins || [],
    blockedMembers: conv?.blocked || [],
    memberCount: item.kind === 'group' ? (memberCounts.get(item.peer) || 0) : 0,
    lastAt: item.lastAt || 0,
    sources: [...item.sources],
  };
}

function memberCountsByPeer(db, botId) {
  const map = new Map();
  try {
    const rows = db.prepare(`
      SELECT mg.peer, COUNT(*) AS n
      FROM member_groups mg
      JOIN members m ON m.bot_id = mg.bot_id AND m.openid = mg.openid AND m.owner_peer = ''
      WHERE mg.bot_id = ?
      GROUP BY mg.peer
    `).all(botId);
    for (const r of rows) map.set(r.peer, Number(r.n) || 0);
  } catch { /* ignore */ }
  return map;
}

function listConversationsApi(ctx) {
  const botId = queryString(ctx.query, 'bot');
  const bot = resolveBot(ctx.deps, botId);
  const { db, config } = ctx.deps;
  const runtime = ctx.deps.getRuntime?.();
  const store = createConversationsStore({ db });
  const profiles = config.listProfiles(botId);
  const profilesById = new Map(profiles.map(p => [p.id, p]));
  const defaultProfile = profiles.find(p => p.isDefault) || profiles[0] || null;
  const bindings = config.listBindings(botId);
  const memberCounts = memberCountsByPeer(db, botId);
  const botSettings = config.getSettings(botId);

  const { known, blocked, access } = collectInventory(db, botId, store, runtime);
  const rows = known.map(item => buildConversationRow({
    db, config, store, botId, bot, item, profilesById, defaultProfile, bindings, memberCounts,
  }));
  rows.sort((a, b) => (b.allowed ? 1 : 0) - (a.allowed ? 1 : 0) || (b.lastAt || 0) - (a.lastAt || 0) || a.peer.localeCompare(b.peer));

  const kind = queryString(ctx.query, 'kind') || '';
  const q = (queryString(ctx.query, 'q') || '').toLowerCase();
  const counts = {
    group: rows.filter(r => r.kind === 'group').length,
    c2c: rows.filter(r => r.kind === 'c2c').length,
    blocked: blocked.length,
  };

  let items = rows;
  if (kind === 'group' || kind === 'c2c') items = items.filter(r => r.kind === kind);
  if (q) {
    items = items.filter(r =>
      r.name.toLowerCase().includes(q)
      || r.openid.toLowerCase().includes(q)
      || r.profileName.toLowerCase().includes(q),
    );
  }

  return {
    botId,
    botName: bot.name,
    botEnabled: Boolean(bot.enabled),
    emergency: store.getGlobalEmergency(),
    access,
    botAdmin: {
      enabled: botSettings.admin?.enabled !== false,
      openids: Array.isArray(botSettings.admin?.openids) ? botSettings.admin.openids : [],
    },
    profiles: profiles.map(p => ({ id: p.id, name: p.name, isDefault: p.isDefault })),
    counts,
    items,
    blocked,
  };
}

function getConversationDetailApi(ctx) {
  const botId = queryString(ctx.query, 'bot');
  const bot = resolveBot(ctx.deps, botId);
  const peer = decodePeerParam(ctx.params.peer);
  if (!peer) throw badRequest('会话标识格式无效');
  const { db, config } = ctx.deps;
  const runtime = ctx.deps.getRuntime?.();
  const store = createConversationsStore({ db });
  const membersStore = ctx.deps.members || createMembersStore({ db });

  const profiles = config.listProfiles(botId);
  const profilesById = new Map(profiles.map(p => [p.id, p]));
  const defaultProfile = profiles.find(p => p.isDefault) || profiles[0] || null;
  const bindings = config.listBindings(botId);
  const memberCounts = memberCountsByPeer(db, botId);
  const parsed = parsePeer(peer);

  const lastMsg = db.prepare('SELECT MAX(created_at) AS at FROM messages WHERE bot_id = ? AND peer = ?').get(botId, peer);
  const lastFlow = db.prepare('SELECT MAX(created_at) AS at FROM flow_messages WHERE bot_id = ? AND peer = ?').get(botId, peer);
  const item = {
    peer,
    kind: parsed.type,
    openid: parsed.id,
    sources: new Set(['detail']),
    lastAt: Math.max(Number(lastMsg?.at) || 0, Number(lastFlow?.at) || 0),
  };

  const row = buildConversationRow({
    db, config, store, botId, bot, item, profilesById, defaultProfile, bindings, memberCounts,
  });
  const effective = config.getEffectiveSettings(botId, peer);
  const botSettings = config.getSettings(botId);
  const botAdminIds = Array.isArray(botSettings.admin?.openids) ? botSettings.admin.openids : [];
  const convAdmins = new Set(row.admins);
  const convBlocked = new Set(row.blockedMembers);

  const rawMembers = parsed.type === 'group'
    ? membersStore.list({ botId, peer, limit: 200 })
    : [];
  const members = rawMembers.map(m => ({
    id: m.id,
    openid: m.openid,
    nickname: m.nickname || maskOpenid(m.openid),
    note: m.note || '',
    avatarToken: membersStore.avatars?.token?.(m, bot.appId) || '',
    isBotAdmin: botAdminIds.includes(m.openid),
    isGroupAdmin: convAdmins.has(m.openid),
    isBlocked: convBlocked.has(m.openid),
  }));

  const stats = {
    messages: Number(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE bot_id = ? AND peer = ?').get(botId, peer)?.n) || 0,
    flowMessages: Number(db.prepare('SELECT COUNT(*) AS n FROM flow_messages WHERE bot_id = ? AND peer = ?').get(botId, peer)?.n) || 0,
    memories: Number(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE bot_id = ? AND peer = ? AND archived_at IS NULL').get(botId, peer)?.n) || 0,
    members: members.length,
  };
  const session = db.prepare('SELECT session_id, epoch, updated_at FROM sessions WHERE bot_id = ? AND peer = ?').get(botId, peer);

  return {
    botId,
    botName: bot.name,
    row,
    profiles: profiles.map(p => ({ id: p.id, name: p.name, isDefault: p.isDefault })),
    botAdmin: {
      enabled: botSettings.admin?.enabled !== false,
      openids: botAdminIds,
    },
    effective: {
      replyEnabled: effective.reply?.enabled !== false,
      replyMode: effective.reply?.mode || 'adaptive',
      imagegenEnabled: effective.tools?.capabilities?.imagegen !== false && effective.imagegen?.source === 'native',
      avatarScope: effective.vision?.avatarScope || 'self',
      recentScope: effective.vision?.recentScope || 'self',
      dailyEnabled: effective.daily?.enabled === true,
      dailyTime: effective.daily?.time || '23:30',
      shellEnabled: effective.tools?.capabilities?.shell === true,
      dataMode: row.overrides.dataMode || 'shared',
    },
    members,
    stats,
    session: session ? { sessionId: session.session_id, epoch: Number(session.epoch) || 0, updatedAt: Number(session.updated_at) || 0 } : null,
  };
}

function bodyBotId(ctx) {
  return queryString(ctx.query, 'bot')
    || (typeof ctx.body?.botId === 'string' ? ctx.body.botId.trim() : '')
    || (typeof ctx.body?.bot === 'string' ? ctx.body.bot.trim() : '');
}

function saveAccessApi(ctx) {
  const botId = bodyBotId(ctx);
  resolveBot(ctx.deps, botId);
  if (!isPlainObject(ctx.body)) throw badRequest('缺少准入配置');
  const store = createConversationsStore({ db: ctx.deps.db });
  const next = normalizeBotAccess(ctx.body.access || ctx.body);
  // 开放模式显式确认
  const prev = store.getBotAccess(botId);
  const opening = (next.group.mode === 'open' && prev.group.mode !== 'open')
    || (next.c2c.mode === 'open' && prev.c2c.mode !== 'open');
  if (opening && ctx.body.confirm !== 'OPEN') {
    throw badRequest('切换为「全部开放」需输入 OPEN 确认', 'confirm_required');
  }
  const saved = store.saveBotAccess(botId, next);
  audit(ctx.deps, {
    botId,
    kind: 'access.bot',
    detail: `group=${saved.group.mode}(${saved.group.allow.length}) c2c=${saved.c2c.mode}(${saved.c2c.allow.length})`,
  });
  return { botId, access: saved, hotReloaded: true };
}

function approvePeerApi(ctx) {
  const botId = bodyBotId(ctx);
  resolveBot(ctx.deps, botId);
  const body = ctx.body || {};
  const peer = normalizePeer(body.peer || (body.kind && body.openid ? body.kind + ':' + body.openid : ''));
  if (!peer) throw badRequest('无效的群聊或私聊 OpenID');
  const name = typeof body.name === 'string' ? body.name.trim() : undefined;
  const store = createConversationsStore({ db: ctx.deps.db });
  const conv = store.allowPeer(botId, peer, { name });
  const parsed = parsePeer(peer);
  try {
    ctx.deps.getRuntime?.()?.accessLog?.drop?.({ botId, kind: parsed.type, openid: parsed.id });
  } catch { /* ignore */ }
  audit(ctx.deps, { botId, kind: 'conversation.approve', detail: peer + (conv.name ? ' (' + conv.name + ')' : '') });
  return { ok: true, conversation: conv, hotReloaded: true };
}

function createConversationApi(ctx) {
  const botId = bodyBotId(ctx);
  resolveBot(ctx.deps, botId);
  const body = ctx.body || {};
  const peer = normalizePeer(body.peer || (body.kind && body.openid ? body.kind + ':' + body.openid : ''));
  if (!peer) throw badRequest('请填写有效的群聊或私聊 OpenID');
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const store = createConversationsStore({ db: ctx.deps.db });
  const conv = store.allowPeer(botId, peer, { name });
  if (typeof body.profileId === 'string' && body.profileId.trim() !== '') {
    ctx.deps.config.upsertBinding(botId, 'qq:' + peer, body.profileId.trim(), 10);
  }
  const parsed = parsePeer(peer);
  try {
    ctx.deps.getRuntime?.()?.accessLog?.drop?.({ botId, kind: parsed.type, openid: parsed.id });
  } catch { /* ignore */ }
  audit(ctx.deps, { botId, kind: 'conversation.add', detail: peer + (name ? ' (' + name + ')' : '') });
  return { ok: true, conversation: conv, hotReloaded: true };
}

function patchConversationApi(ctx) {
  const botId = bodyBotId(ctx);
  resolveBot(ctx.deps, botId);
  const peer = decodePeerParam(ctx.params.peer);
  if (!peer) throw badRequest('会话标识格式无效');
  if (!isPlainObject(ctx.body)) throw badRequest('缺少修改内容');

  const { db, config } = ctx.deps;
  const store = createConversationsStore({ db });
  const body = ctx.body;

  // 1) 更新精确配置档绑定（传 '' 表示恢复继承 Bot 默认或通配绑定）
  if (body.profileId !== undefined) {
    const scope = 'qq:' + peer;
    const existing = config.listBindings(botId).find(b => b.scope === scope);
    const nextProfileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
    if (!nextProfileId) {
      if (existing) config.deleteBinding(existing.id);
    } else {
      config.upsertBinding(botId, scope, nextProfileId, existing?.priority ?? 10);
    }
  }

  // 2) 保存会话元数据与单群覆写
  const patch = {};
  if (typeof body.name === 'string') patch.name = body.name;
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
  if (body.overrides !== undefined) {
    // 允许传 null 清除单项覆写（恢复继承）
    const prev = store.getConversation(botId, peer)?.overrides || {};
    const merged = { ...prev };
    if (isPlainObject(body.overrides)) {
      for (const [k, v] of Object.entries(body.overrides)) {
        if (v === null || v === '') delete merged[k];
        else merged[k] = v;
      }
    }
    patch.overrides = normalizeOverrides(merged);
    patch.replaceOverrides = true;
  }
  if (body.admins !== undefined) patch.admins = normalizeIdList(body.admins, 200);
  if (body.blocked !== undefined) patch.blocked = normalizeIdList(body.blocked, 500);
  if (body.allowInAccess === true) patch.allowInAccess = true;

  const updated = store.saveConversation(botId, peer, patch);

  // 刷新内存中的会话设置
  try { ctx.deps.getHost?.()?.runtimeOf?.(botId)?.onProfileChange?.(); } catch { /* ignore */ }
  audit(ctx.deps, { botId, kind: 'conversation.update', detail: peer + (updated.name ? ' (' + updated.name + ')' : '') });
  const detail = getConversationDetailApi({ ...ctx, query: new URLSearchParams({ bot: botId }), params: { peer } });
  return { ok: true, conversation: updated, hotReloaded: true, detail };
}

function deleteConversationApi(ctx) {
  const botId = queryString(ctx.query, 'bot');
  resolveBot(ctx.deps, botId);
  const peer = decodePeerParam(ctx.params.peer);
  if (!peer) throw badRequest('会话标识格式无效');
  const store = createConversationsStore({ db: ctx.deps.db });
  store.removeConversation(botId, peer);
  audit(ctx.deps, { botId, kind: 'conversation.remove', detail: peer });
  return { ok: true, removed: true, hotReloaded: true };
}

async function syncConversationInfoApi(ctx) {
  const botId = bodyBotId(ctx);
  const botRecord = resolveBot(ctx.deps, botId);
  const body = isPlainObject(ctx.body) ? ctx.body : {};
  const peer = typeof body.peer === 'string' && body.peer.trim() ? normalizePeer(body.peer) : '';
  const botRuntime = ctx.deps.getHost?.()?.runtimeOf?.(botId);
  const liveBot = botRuntime?.transport?.bot;
  if (!liveBot?.api || typeof liveBot.api.get !== 'function') {
    throw badRequest('机器人当前未在线，请先启动机器人后再从 QQ 同步群名与资料');
  }
  const members = ctx.deps.members || createMembersStore({ db: ctx.deps.db });
  const summary = await syncBotConversationsInfo({
    bot: liveBot,
    db: ctx.deps.db,
    members,
    botId,
    appId: botRecord.appId || '',
    peers: peer ? [peer] : null,
    onlyMissingName: false,
  });
  audit(ctx.deps, {
    botId,
    kind: 'conversation.sync_info',
    detail: (peer || 'all') + ' synced=' + summary.synced + ' updated=' + summary.updated + ' failed=' + summary.failed,
  });
  const detail = peer
    ? getConversationDetailApi({ ...ctx, query: new URLSearchParams({ bot: botId }), params: { peer } })
    : undefined;
  return { ok: true, ...summary, ...(detail ? { detail } : {}) };
}

export const routes = [
  { method: 'GET', path: '/api/conversations', handler: listConversationsApi },
  { method: 'PUT', path: '/api/conversations/access', handler: saveAccessApi },
  { method: 'POST', path: '/api/conversations/approve', handler: approvePeerApi },
  { method: 'POST', path: '/api/conversations/sync-info', handler: syncConversationInfoApi },
  { method: 'POST', path: '/api/conversations', handler: createConversationApi },
  { method: 'GET', path: '/api/conversations/:peer', handler: getConversationDetailApi },
  { method: 'PATCH', path: '/api/conversations/:peer', handler: patchConversationApi },
  { method: 'DELETE', path: '/api/conversations/:peer', handler: deleteConversationApi },
];
