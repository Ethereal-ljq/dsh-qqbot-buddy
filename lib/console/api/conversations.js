// P1 只读。临时标识限本进程、Bot 和应用。没有登记表，不把全局名单扩散成会话。
import { createHmac, randomBytes } from 'node:crypto';
import { resolveDeploy } from '../../core/config/deploy.js';
import { legacyDocument } from '../../core/config/legacy-document.js';
import { parsePeer, pickBinding, normalizeScope } from '../../core/peer.js';
import { botAccess } from '../../qq/bot-access.js';
import { allowsAccess } from '../../qq/access.js';
import { legacyActions } from '../../qq/permission-preview.js';
import { readPolicy, applyPolicy, policyOf } from '../../core/policy-store.js';
import { badRequest, notFound, notReady, isPlainObject, queryString } from './helpers.js';

const key = randomBytes(32);
const token = (...parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('base64url').slice(0, 24);
const mask = (id, ref) => id.length <= 3 ? '••• #' + ref.slice(0, 5)
  : id.length <= 8 ? '•••' + id.slice(-3) : id.slice(0, 4) + '…' + id.slice(-4);
const missing = () => notFound('会话不存在或临时标识已失效，请返回列表重新选择');
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

// 只投影标识和时间，绝不取消息、提示词或日报正文。绑定时间与会话重置时间不算发言。
function inventory(db, botId, bindings, runtime, doc) {
  const known = new Map();
  function include(peer, source, at = null) {
    const parsed = parsePeer(peer);
    if (!parsed || parsed.type === 'channel' || peer !== peer.trim()) return;
    const item = known.get(peer) || { peer, lastAt: null, sources: [] };
    item.sources.push(source);
    if (at && at > (item.lastAt || 0)) item.lastAt = at;
    known.set(peer, item);
  }
  for (const { scope } of bindings) if (scope.startsWith('qq:')) include(scope.slice(3), 'binding');
  for (const c of doc?.conversations ?? []) include(c.peer, 'registered');
  for (const l of doc?.imageLimits ?? []) if (l.peer!=='*') include(l.peer,'quota');
  for (const b of doc?.bindings ?? []) include(b.scope.slice(3), 'policy');
  for (const { peer } of db.prepare('SELECT peer FROM sessions WHERE bot_id=?').iterate(botId)) include(peer, 'session');
  for (const table of ['messages', 'flow_messages']) {
    for (const row of db.prepare('SELECT peer,max(created_at) at FROM ' + table + ' WHERE bot_id=? GROUP BY peer').iterate(botId)) {
      include(row.peer, table, row.at);
    }
  }
  for (const {peer} of db.prepare(`SELECT DISTINCT owner_peer peer FROM kb_docs WHERE bot_id=? AND owner_peer!=''
    UNION SELECT owner_peer FROM members WHERE bot_id=? AND owner_peer!=''
    UNION SELECT peer FROM knowledge_shares WHERE bot_id=? AND peer!='*'
    UNION SELECT peer FROM memory_shares WHERE bot_id=? AND peer!='*'`).iterate(botId,botId,botId,botId)) include(peer, 'resource');
  for (const row of runtime?.accessLog?.list?.({ limit: 50 }) ?? []) {
    if (row.botId !== botId || !validId(row.openid)) continue;
    const peer = row.kind + ':' + row.openid;
    include(peer, 'blocked');
    const item = known.get(peer);
    if (item) item.blockedAt = row.at;
  }
  return [...known.values()];
}

export function context(deps, botId) {
  if (!validId(botId)) throw badRequest('请选择机器人');
  const { db, config } = deps;
  if (!db || !config) throw notReady('未装配会话存储');
  const bot = config.getBot(botId);
  if (!bot) throw notFound('机器人不存在');
  const runtime = deps.getRuntime?.();
  const host = deps.getHost?.();
  const instance = host?.runtimeOf?.(botId);
  const transport = instance?.transport;
  const layer = db.prepare('SELECT value FROM settings WHERE bot_id=? AND key=?');
  const global = legacyDocument(layer.get('', 'global')?.value ?? '{}', 'global');
  const local = legacyDocument(layer.get(botId, 'bot')?.value ?? '{}', 'bot');
  const deployed = global && runtime?.cfgBase ? resolveDeploy({ base: runtime.cfgBase, raw: global }) : null;
  const scoped = deployed && botAccess(db,botId,deployed.cfg.access);
  const saved = scoped?.effective;
  const bindings = db.prepare('SELECT scope,profile_id profileId,priority,created_at createdAt FROM bindings WHERE bot_id=?').all(botId);
  const profiles = db.prepare('SELECT id,name,data,is_default isDefault FROM profiles WHERE bot_id=?').all(botId);
  const defaults = profiles.filter(p => p.isDefault === 1);
  const byId = new Map(profiles.map(p => [p.id, p]));
  const invalidScope = bindings.some(b => !normalizeScope(b.scope));
  const duplicate = bot.appId && db.prepare('SELECT 1 FROM bots WHERE trim(app_id)=? AND id<>?').get(bot.appId.trim(), botId);
  const state = db.prepare('SELECT generation,identity_review,mode,revision FROM bot_policy_state WHERE bot_id=?').get(botId);
  let snapshot;
  try { snapshot = readPolicy(db,botId); } catch { /* 不能按旧规则解释异常策略 */ }
  const ref = (...parts) => token(botId, bot.appId, ...parts);
  const revision = ref('legacy', bot.enabled, state, global, local, deployed?.cfg.access, bindings, profiles);
  const cache = new Map();
  function resolve(item) {
    const { peer, ...metadata } = item;
    const { type: kind, id: raw } = parsePeer(peer);
    const id = ref(peer);
    const hit = pickBinding(bindings, peer);
    const profile = hit ? byId.get(hit.binding.profileId) : defaults.length === 1 ? defaults[0] : null;
    let issue = state?.identity_review ? 'identity_review' : !global || !local ? 'invalid_settings' : duplicate ? 'duplicate_app'
      : invalidScope ? 'invalid_scope' : defaults.length !== 1 ? 'invalid_default' : !profile ? 'invalid_binding' : null;
    if (!issue && !cache.has(profile.id)) {
      const data = legacyDocument(profile.data, 'profile');
      cache.set(profile.id, data ? config.getSettingsForProfile(profile.id) : null);
    }
    let settings = !issue && cache.get(profile.id);
    if (!issue && state?.mode !== 'legacy' && !snapshot) issue = 'policy_unavailable';
    if (snapshot && settings) settings = applyPolicy(settings,snapshot,peer);
    const resolved = policyOf(settings);
    if (!issue && !settings) issue = 'invalid_profile';
    const policy = saved?.[kind];
    const allowed = saved ? allowsAccess(saved, kind, raw) : null;
    let loaded;
    try { loaded = transport?.inspectAccess?.(bot.appId, kind, raw, saved); } catch { /* 未上报 */ }
    if (loaded?.mismatch) issue = 'app_changed';
    const gateway = loaded?.mismatch ? 'mismatch' : loaded?.synced === false ? 'restart'
      : loaded?.synced === true ? 'synced' : instance?.status === 'error' ? 'error'
      : transport?.ready === false || instance?.status === 'stopped' || (!instance && host) ? 'offline' : 'unknown';
    const source = field => scoped?.rules && scoped.rules[kind].mode !== 'inherit' ? 'botAccess' : deployed ? deployed.applied.includes('access.' + kind + field) ? 'database' : 'startup' : 'unknown';
    const row = {
      ...metadata, id, kind, label: mask(raw, id), enabled: bot.enabled, issue,
      ...(resolved ? { permission: { id: resolved.template.id, name: resolved.template.name,
        scope: resolved.scope?.includes('*') ? resolved.scope : resolved.scope ? 'exact' : 'default',
        admission: resolved.admission.code, note: resolved.conversation?.name || '' } } : {}),
      profile: profile ? { id: profile.id, name: profile.name, level: hit?.level ?? 0 } : null,
      reply: settings ? settings.reply.enabled ? settings.reply.mode : 'paused' : 'unknown',
      access: { allowed, mode: policy?.mode ?? null, modeSource: source('Mode'), listSource: source('Allow'),
        gateway, loaded: loaded?.allowed ?? null, loadedMode: loaded?.mode ?? null, startedAt: loaded?.startedAt ?? null },
    };
    return { row, settings };
  }
  return { botId, ref, revision, resolve, db,
    label: peer => mask(parsePeer(peer).id,ref(peer)),
    entries: () => inventory(db, botId, bindings, runtime, snapshot?.doc) };
}

function list(ctx) {
  const args = ctx.req.method === 'GET' ? Object.fromEntries(ctx.query) : ctx.body;
  if (!isPlainObject(args)) throw badRequest('缺少查询条件');
  const c = context(ctx.deps, args.bot);
  const { kind = 'group', q = '', access = '', profile = '' } = args;
  const limit = Number(args.limit ?? 25), offset = Number(args.offset ?? 0);
  if (!['group', 'c2c', 'blocked'].includes(kind) || typeof q !== 'string' || q.length > 150
    || !['', 'allowed', 'denied', 'unknown'].includes(access) || typeof profile !== 'string'
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    throw badRequest('查询条件无效');
  }
  const counts = { group: 0, c2c: 0, blocked: 0 };
  const candidates = [];
  for (const item of c.entries()) {
    const type = item.peer.split(':')[0];
    const known = item.sources.some(s => s !== 'blocked');
    if (known) counts[type]++;
    if (item.blockedAt) counts.blocked++;
    if (kind === 'blocked' ? !item.blockedAt : !known || type !== kind) continue;
    candidates.push(item);
  }
  const time = kind === 'blocked' ? 'blockedAt' : 'lastAt';
  candidates.sort((a, b) => (b[time] || 0) - (a[time] || 0) || a.peer.localeCompare(b.peer));
  const items = [];
  let total = 0;
  for (const item of candidates) {
    if (!q && !access && !profile && (total < offset || items.length >= limit)) { total++; continue; }
    const { row } = c.resolve(item);
    if (profile && row.profile?.id !== profile) continue;
    if (access && access !== (row.access.allowed === null ? 'unknown' : row.access.allowed ? 'allowed' : 'denied')) continue;
    if (q && ![item.peer, row.label, row.profile?.name, row.permission?.note].some(value => value?.toLowerCase().includes(q.trim().toLowerCase()))) continue;
    if (total++ >= offset && items.length < limit) items.push(row);
  }
  return { botId: c.botId, revision: c.revision, counts, items, total };
}

export function members(c, peer) {
  return c.db.prepare(`SELECT sender_id, max(at) last FROM (
    SELECT sender_id,max(created_at) at FROM flow_messages WHERE bot_id=? AND peer=? GROUP BY sender_id
    UNION ALL SELECT sender_id,max(created_at) FROM messages WHERE bot_id=? AND peer=? AND role='user' GROUP BY sender_id
  ) WHERE sender_id<>'' GROUP BY sender_id ORDER BY last DESC,sender_id LIMIT 50`)
    .all(c.botId, peer, c.botId, peer).filter(r => validId(r.sender_id))
    .map(({ sender_id: value }) => {
      const id = c.ref(peer, value);
      return { value, id, label: mask(value, id) };
    });
}

function detail(ctx) {
  const args = ctx.req.method === 'GET' ? { bot: queryString(ctx.query, 'bot'), id: ctx.params.id } : ctx.body;
  if (!isPlainObject(args) || Object.keys(args).some(k => !['bot','id','peer','member','senderId','tool','action'].includes(k)
      || typeof args[k] !== 'string' || !args[k])
    || Boolean(args.id) === Boolean(args.peer)) throw badRequest('请选择一个会话或模拟场景');
  const c = context(ctx.deps, args.bot);
  const item = args.id ? c.entries().find(r => c.ref(r.peer) === args.id)
    : { peer: args.peer, sources: ['simulation'], lastAt: null };
  if (!item) throw missing();
  const parsed = parsePeer(item.peer);
  if (!parsed || parsed.type === 'channel' || item.peer !== item.peer.trim()) throw badRequest('仅支持群聊或私聊 OpenID');
  const { row, settings } = c.resolve(item);
  if (args.peer && policyOf(settings)?.conversation) row.sources.push('registered');
  const group = row.kind === 'group';
  if ((args.senderId && !validId(args.senderId)) || (args.senderId && args.member) ||
    (!group && (args.senderId || args.member)) ||
    (args.tool && (typeof args.tool !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(args.tool)
      || Object.hasOwn(Object.prototype, args.tool)))) throw badRequest('身份或工具参数无效');
  const people = group && args.id && !row.issue ? members(c, item.peer) : [];
  const selected = args.member && people.find(p => p.id === args.member);
  if (args.member && !selected) throw missing();
  const sender = group ? selected?.value || args.senderId : parsed.id;
  const result = { botId: c.botId, revision: c.revision, row, simulated: !!(args.peer || args.senderId),
    people: people.map(({ id, label }) => ({ id, label })), rules: [], info: null };
  if (row.issue || !settings) return result;
  const { daily, relation, tools, admin, messages, vision, workspace } = settings;
  const applies = !daily.peers.length || daily.peers.some(v => (v.includes(':') ? v : 'group:' + v) === item.peer);
  result.info = {
    admin: !admin.enabled ? 'open' : admin.openids.length ? 'list' : 'empty',
    toolMode: tools.mode, explicit: tools.allow.length > 0,
    recording: messages.enabled, flow: group && messages.enabled && messages.captureFlow,
    dataMode: policyOf(settings)?.dataMode ?? 'shared',
    workspace: workspace.scope, perPeer: workspace.perPeer === true,
    recentMinutes: vision.recentWindowMinutes, recentScope: vision.recentScope, avatarScope: group ? vision.avatarScope : null,
    daily: group ? { time: daily.time, enabled: daily.enabled, applies, delivery: daily.delivery, relation: relation.enabled } : null,
  };
  function outcome(rule, admission) {
    if (!row.enabled) return { status: 'denied', code: 'bot_disabled' };
    if (admission == null) return { status: 'unknown', code: 'access_unknown' };
    if (!admission) return { status: 'denied', code: 'access_denied' };
    return { status: rule.status, code: rule.code };
  }
  result.rules = legacyActions({ settings, kind: row.kind, sender, extraTool: args.tool, relation: relation.enabled })
    .filter(rule => !args.action || args.action === rule.name)
    .map(rule => ({ ...rule, saved: outcome(rule, row.access.allowed), loaded: outcome(rule, row.access.loaded) }));
  if (!result.rules.length) throw badRequest('此场景不支持所选动作');
  return result;
}

// 同步请求的配置、权限和成员证据来自同一个 SQLite 读快照。
function read(handler) {
  return ctx => {
    const db = ctx.deps.db;
    if (!db) throw notReady('未装配会话存储');
    db.exec('SAVEPOINT conversation_preview');
    try { return handler(ctx); }
    finally { db.exec('RELEASE conversation_preview'); }
  };
}

export const routes = [
  { method: 'GET', path: '/api/conversations', handler: read(list) },
  { method: 'POST', path: '/api/conversations/search', handler: read(list) },
  { method: 'GET', path: '/api/conversations/:id', handler: read(detail) },
  { method: 'POST', path: '/api/permissions/preview', handler: read(detail) },
];
