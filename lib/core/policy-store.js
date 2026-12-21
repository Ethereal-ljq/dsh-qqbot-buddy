// 运行态只接受完整的、属于当前应用代次的策略快照。任何错误都不得回退到旧授权。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { normalizeScope, parsePeer } from './peer.js';
import { settingOf, coerceSetting, setPath, getPath } from './config/schema.js';
import { actions, roles, roleLabels, roleCatalog, sharedActions, resolvePolicy, initialActions, authorize } from './permissions.js';

export const policyFields = Object.freeze(['tools.mode','tools.allow','tools.deny','tools.capabilities',
  'tools.skillsMode','tools.skills','tools.sessionTargets','workspace.scope','workspace.allowedPaths',
  'vision.avatarScope','vision.recentScope','vision.recentWindowMinutes']);
export const behaviorFields = Object.freeze(['reply.enabled','reply.mode','reply.probability','reply.intervalMs']);
export const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const validPeer = value => typeof value === 'string' && value === value.trim() &&
  ['c2c','group'].includes(parsePeer(value)?.type);
export const policyHash = raw => createHash('sha256').update(raw).digest('hex');
const object = v => v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const fields = (v, keys) => object(v) && Object.keys(v).every(k => keys.includes(k));
const strings = list => Array.isArray(list) && list.every(s => typeof s === 'string' && !!s.trim());
const unique = (list, by = x => x) => Array.isArray(list) && new Set(list.map(by)).size === list.length;
const actionList = list => unique(list) && list.every(a => actions.includes(a));

export function check(ok, message = '权限配置无效') {
  if (!ok) throw Object.assign(new Error(message), { code: 'invalid_policy' });
}

function validateValues(values, keys, required = false) {
  check(fields(values, keys) && (!required || Object.keys(values).length === keys.length), '配置字段不完整或不允许修改');
  for (const [key, value] of Object.entries(values)) {
    const normalized = coerceSetting(settingOf(key), value);
    check(normalized !== undefined && isDeepStrictEqual(normalized, value), '设置值不合法 ' + key);
    if (key === 'tools.capabilities') check(object(value) && Object.entries(value).every(([k,v]) =>
      validId(k) && !Object.hasOwn(Object.prototype, k) && typeof v === 'boolean'), '能力开关不合法');
  }
}

export function validateActions(rules, catalog=roles) {
  check(fields(rules, actions), '存在未登记的动作');
  for (const [action, rule] of Object.entries(rules)) {
    if (rule === 'none' || rule === 'all') continue;
    check(!sharedActions.includes(action) && unique(rule) && rule.length > 0 &&
      rule.every(r => typeof r==='string' && Object.hasOwn(catalog,r) && catalog[r].includes(action)), '角色列表为空或角色不支持该动作 ' + action);
  }
}

export function validatePolicy(doc, botId, generation) {
  check(fields(doc, ['version','botId','generation','batch','admission','defaultId','templates','bindings',
    'conversations','assignments','admin','deny','customRoles','imageLimits']) && doc.version === 1 && doc.botId === botId &&
    doc.generation === generation && validId(doc.batch), '策略版本或应用归属不符');
  check(fields(doc.admission, ['group','c2c']) && ['group','c2c'].every(k =>
    ['approval','inherit','disabled'].includes(doc.admission[k])) && actionList(doc.deny), '机器人准入配置无效');
  check(fields(doc.admin, ['enabled','openids']) && typeof doc.admin.enabled === 'boolean' && strings(doc.admin.openids),
    '原管理员命令配置无效');
  check(unique(doc.templates,t => t?.id) && unique(doc.bindings,b => b?.scope) && unique(doc.conversations,c => c?.peer)
    && unique(doc.assignments,g => JSON.stringify([g?.scope,g?.sender])), '模板、绑定、会话或成员范围重复');
  const custom=doc.customRoles===undefined?[]:doc.customRoles;
  check(unique(custom,r=>r?.id) && custom.length<=100,'自定义角色重复或过多');
  const names=new Set(Object.values(roleLabels));
  for (const role of custom) {
    check(fields(role,['id','name','allow','deny']) && typeof role.id==='string' && /^role_[a-f0-9]{24}$/.test(role.id)
      && typeof role.name==='string' && role.name.trim()===role.name && role.name.length>0 && role.name.length<=40
      && !names.has(role.name) && actionList(role.allow) && actionList(role.deny)
      && role.allow.length+role.deny.length>0 && [...role.allow,...role.deny].every(a=>roles.owner.includes(a))
      && !role.allow.some(a=>role.deny.includes(a)), '角色名重复、动作冲突或不支持成员授权');
    names.add(role.name);
  }
  const catalog=roleCatalog(doc);
  const limits=doc.imageLimits===undefined?[]:doc.imageLimits;
  check(unique(limits,l=>JSON.stringify([l?.peer,l?.sender])) && limits.every(l=>
    fields(l,['peer','sender','limit']) && (l.peer==='*' ? l.sender==='' :
      validPeer(l.peer) && (l.peer.startsWith('group:') ? l.sender===''||validId(l.sender) : l.sender===l.peer.slice(4)))
    && Number.isSafeInteger(l.limit) && l.limit>=0 && l.limit<=1000000),'绘图额度或成员范围无效');
  const templates = new Map();
  for (const t of doc.templates) {
    check(fields(t, ['id','name','kind','compatible','values','actions','locked']) && validId(t.id) &&
      typeof t.name === 'string' && t.name.trim() && t.name.length <= 100 &&
      ['both','group','c2c'].includes(t.kind) && typeof t.compatible === 'boolean' && actionList(t.locked), '模板信息无效');
    validateValues(t.values, policyFields, true);
    validateActions(t.actions,catalog);
    check(actions.every(a => Object.hasOwn(t.actions,a)), '模板动作不完整');
    templates.set(t.id, t);
  }
  check(templates.get(doc.defaultId)?.kind === 'both', '默认模板必须支持群聊和私聊');
  for (const b of doc.bindings) {
    const kind = templates.get(b?.policyId)?.kind;
    check(fields(b,['scope','policyId','priority','createdAt']) && normalizeScope(b.scope) && normalizeScope(b.scope) === b.scope &&
      !b.scope.startsWith('qq:channel:') && Number.isSafeInteger(b.priority) && Number.isSafeInteger(b.createdAt)
      && (kind === 'both' || (kind && b.scope.startsWith('qq:' + kind + ':'))), '权限绑定无效或模板不适用于该场景');
  }
  for (const c of doc.conversations) {
    check(fields(c,['peer','name','status','actions','behavior','pauseDaily']) && validPeer(c.peer) &&
      typeof c.name === 'string' && c.name.length <= 80 && ['inherit','approved','disabled'].includes(c.status) &&
      typeof c.pauseDaily === 'boolean' && (!c.pauseDaily || c.peer.startsWith('group:')), '会话设置无效');
    validateActions(c.actions,catalog);
    validateValues(c.behavior, behaviorFields);
  }
  for (const g of doc.assignments) {
    check(fields(g,['scope','sender','roles','deny','blocked','expires']) && validId(g.sender) &&
      (validPeer(g.scope) || ['group:*','c2c:*'].includes(g.scope)) &&
      (!g.scope.startsWith('c2c:') || g.scope === 'c2c:*' || g.scope === 'c2c:' + g.sender) &&
      unique(g.roles) && g.roles.every(r => typeof r==='string' && Object.hasOwn(catalog,r) && r !== 'legacy' &&
        (!['manager','reporter'].includes(r) || g.scope.startsWith('group:'))) &&
      actionList(g.deny) && !g.deny.some(a=>sharedActions.includes(a)) &&
      typeof g.blocked === 'boolean' && Number.isSafeInteger(g.expires) && g.expires >= 0,
    '成员授权范围、角色或有效期无效');
  }
  return doc;
}

export function fromCandidate(src, candidate, generation, batch) {
  const names = new Map(src.profiles.map(p => [p.id, p.name]));
  return validatePolicy({ version: 1, botId: src.botId, generation, batch, admission: { group: 'inherit', c2c: 'inherit' },
    defaultId: candidate.defaultId, admin: candidate.admin, bindings: candidate.bindings.map(b => ({ ...b })), assignments: [], deny: [],
    conversations: src.peers.map(emptyConversation),
    templates: candidate.templates.map(t => ({ id: t.id, name: names.get(t.profileId), kind: 'both', compatible: true,
      values: t.rules.values, actions: initialActions(), locked: [] })),
  }, src.botId, generation);
}
export const emptyConversation = peer => ({ peer, name: '', status: 'inherit', actions: {}, behavior: {}, pauseDaily: false });

export function startApproval(db,botId,settings) {
  const { generation } = db.prepare('SELECT generation FROM bot_policy_state WHERE bot_id=?').get(botId);
  const values = Object.fromEntries(policyFields.map(k=>[k,getPath(settings,k)]));
  const base = { locked:[],compatible:false,values };
  const prefix = 'pt_' + generation.slice(0,16);
  const doc = { version:1,botId,generation,batch:generation,admission:{group:'approval',c2c:'approval'},
    defaultId:prefix,admin:{enabled:true,openids:[]},assignments:[],deny:[],conversations:[],
    bindings:[{scope:'qq:c2c:*',policyId:prefix+'_private',priority:0,createdAt:Date.now()}],
    templates:[
      {...base,id:prefix,name:'公开群',kind:'both',actions:initialActions('public')},
      {...base,id:prefix+'_private',name:'个人私聊',kind:'c2c',actions:initialActions('private')},
    ] };
  writePolicy(db,doc,'active','new');
}

const readers = new WeakMap();
function reader(db) {
  let entry = readers.get(db);
  if (!entry) {
    entry = { cache: new Map(), state: db.prepare('SELECT mode,data_mode,require_peer_cwd,revision,generation,identity_review,policy_checksum FROM bot_policy_state WHERE bot_id=?'),
      document: db.prepare('SELECT policy_json FROM bot_policy_state WHERE bot_id=? AND revision=?') };
    readers.set(db, entry);
  }
  return entry;
}
function freeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  for (const v of Object.values(obj)) freeze(v);
  return Object.freeze(obj);
}
export function readPolicy(db, botId, { suspended = false } = {}) {
  const { state, document, cache } = reader(db);
  const row = state.get(botId);
  check(row && Number.isSafeInteger(row.revision) && row.revision > 0, '无法取得策略版本');
  if (row.mode === 'legacy') return null;
  check(!row.identity_review && (row.mode === 'active' || (suspended && row.mode === 'suspended')), '当前机器人权限已暂停');
  const cached = cache.get(botId);
  if (cached?.revision === row.revision && cached.generation === row.generation && cached.hash === row.policy_checksum) return cached;
  const raw = document.get(botId,row.revision)?.policy_json;
  check(raw && policyHash(raw) === row.policy_checksum, '权限校验失败');
  const doc = validatePolicy(JSON.parse(raw), botId, row.generation);
  const value = freeze({ dataMode: row.data_mode, requirePeerCwd: !!row.require_peer_cwd, revision: row.revision, generation: row.generation, hash: row.policy_checksum, doc });
  cache.set(botId, value);
  return value;
}

export function writePolicy(db, doc, mode, change, first = false) {
  const { botId } = doc;
  const row = db.prepare('SELECT generation FROM bot_policy_state WHERE bot_id=?').get(botId);
  validatePolicy(doc, botId, row?.generation);
  const raw = JSON.stringify(doc);
  db.prepare(`UPDATE bot_policy_state SET policy_json=?,policy_checksum=?,mode=?,last_change=?,
    switched_revision=CASE WHEN ? THEN revision+1 ELSE switched_revision END WHERE bot_id=?`)
    .run(raw,policyHash(raw),mode,change,Number(first),botId);
}

// 运行时只赋值登记字段，永不把授权名单、规则或角色序列化到普通设置接口。
const scopes = new WeakMap();
export const policyOf = settings => scopes.get(settings);
export function applyPolicy(settings, snapshot, peer) {
  if (!snapshot) return settings;
  const scope = resolvePolicy(snapshot.doc,peer);
  check(scope, '权限模板无法解析');
  const result = { ...settings, admin: structuredClone(scope.doc.admin), tools: { ...settings.tools },
    workspace: { ...settings.workspace }, vision: { ...settings.vision }, reply: { ...settings.reply },
    daily: { ...settings.daily }, relation: { ...settings.relation }, messages: { ...settings.messages } };
  for (const k of policyFields) setPath(result,k,structuredClone(scope.template.values[k]));
  const conversation = scope.conversation;
  for (const [key,value] of Object.entries(conversation?.behavior ?? {})) setPath(result,key,value);
  const shared = action => authorize(scope,action,{ task: action }).allowed;
  if (!scope.admission.allowed) result.reply.enabled = false;
  if (!shared('history.record')) result.messages.enabled = false;
  if (!shared('history.flow')) result.messages.captureFlow = false;
  if (conversation?.pauseDaily || !shared('report.scheduled')) result.daily.enabled = false;
  if (!shared('report.deliver')) result.daily.delivery = 'off';
  if (!shared('relation.update')) result.relation.enabled = false;
  scopes.set(result, { ...scope, dataMode: snapshot.dataMode, requirePeerCwd: snapshot.requirePeerCwd, revision: snapshot.revision });
  return result;
}

export function guardLegacyWrite(db, botId, patch) {
  if (!botId || !patch) return;
  const restricted = Object.hasOwn(patch,'admin') || policyFields.some(k => getPath(patch,k) !== undefined);
  if (restricted) requireLegacyPolicy(db,botId);
}

export function requireLegacyPolicy(db, botId) {
  const row = reader(db).state.get(botId);
  if (row && row.mode !== 'legacy') throw Object.assign(new Error('授权已迁移，请在「权限与角色」修改权限模板。其他设置请分开提交。'),
    { code: 'policy_migrated', status: 409 });
}
