// 候选和已生效文档分别保存。切换时重新核对来源，禁止客户端直接提交候选。
import { fromCandidate, readPolicy, writePolicy } from '../../core/policy-store.js';
import { busy, receipts } from '../../core/policy-workers.js';
import { randomUUID } from 'node:crypto';
import { all, get, run, withTx, schemaVersion } from '../../core/db.js';
import { normalizeScope, parsePeer } from '../../core/peer.js';
import { legacyDocument } from '../../core/config/legacy-document.js';
import { resolveDeploy } from '../../core/config/deploy.js';
import { normalize } from '../../core/config/schema.js';
import { listBackups } from '../../core/maintenance.js';
import { botAccess } from '../../qq/bot-access.js';
import { buildCandidate, compareCandidate, digest, catalogRevision, ruleVersion,
  externalTools, extractRules } from '../../qq/permission-migration.js';
import { VERSION } from '../../version.js';
import { badRequest, notFound, notReady, HttpError, isPlainObject } from './helpers.js';

const conflict = () => new HttpError(409, 'migration_conflict', '来源或候选已变更，请刷新后重新核对');
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;

function inventory(db, botId, bindings, issues) {
  const peers = new Set();
  function add(peer) {
    const parsed = parsePeer(peer);
    if (!parsed || parsed.type === 'channel' || peer !== peer.trim()) issues.add('invalid_peer');
    else peers.add(peer);
  }
  for (const b of bindings) if (!b.scope.includes('*')) add(b.scope.slice(3));
  // SQLite 按索引去重，逐行只读标识，不接触正文、计划内容或临时拦截记录。
  for (const table of ['sessions', 'messages', 'flow_messages', 'daily_reports']) {
    for (const { peer } of db.prepare('SELECT DISTINCT peer FROM ' + table + ' WHERE bot_id=?').iterate(botId)) add(peer);
  }
  return [...peers].sort();
}

export function inspect(deps, botId, sourceRevision) {
  const { db, config } = deps;
  const state = get(db, `SELECT b.app_id appId,b.enabled,s.generation,s.revision,s.comparison_revision,s.identity_review review
    FROM bots b JOIN bot_policy_state s ON s.bot_id=b.id WHERE b.id=?`, botId);
  if (!state) throw notFound('机器人不存在');
  const issues = new Set();
  if (!state.appId.trim() || state.appId !== state.appId.trim()) issues.add('empty_app');
  else if (get(db, 'SELECT 1 FROM bots WHERE trim(app_id)=? AND id<>?', state.appId, botId)) issues.add('duplicate_app');
  if (state.review) issues.add('app_changed');
  const layer = (id, key, scope) => legacyDocument(get(db,
    'SELECT value FROM settings WHERE bot_id=? AND key=?', id, key)?.value ?? '{}', scope);
  const global = layer('', 'global', 'global');
  const local = layer(botId, 'bot', 'bot');
  const seed = layer('', 'defaults', 'profile');
  if (!global || !local || !seed) issues.add('invalid_settings');
  const base = deps.getRuntime?.()?.cfgBase;
  const deploy = global && base ? resolveDeploy({ base, raw: global }) : null;
  if (!deploy) issues.add('unknown_access');
  const scoped = deploy && botAccess(db,botId,deploy.cfg.access);
  if (scoped?.invalid) issues.add('invalid_settings');
  const access = scoped?.effective;
  const admin = local && normalize(local, { scopes: ['bot'] }).value.admin;
  const profiles = all(db, 'SELECT id,name,data,is_default flag FROM profiles WHERE bot_id=? ORDER BY id', botId);
  const defaults = profiles.filter(p => p.flag === 1);
  if (defaults.length !== 1 || profiles.some(p => ![0, 1].includes(p.flag))) issues.add('invalid_default');
  const bindings = all(db, `SELECT scope,profile_id profileId,priority,created_at createdAt
    FROM bindings WHERE bot_id=? ORDER BY scope`, botId);
  const ids = new Set(profiles.map(p => p.id));
  for (const b of bindings) {
    if (!ids.has(b.profileId)) issues.add('invalid_binding');
    if (!normalizeScope(b.scope) || normalizeScope(b.scope) !== b.scope || b.scope.startsWith('qq:channel:') ||
        !Number.isSafeInteger(b.priority) || !Number.isSafeInteger(b.createdAt)) issues.add('invalid_scope');
  }
  const peers = inventory(db, botId, bindings, issues);
  const references = new Map();
  for (const b of bindings) references.set(b.profileId, (references.get(b.profileId) || 0) + 1);
  const rows = [];
  const invalidProfiles = [];
  for (const profile of profiles) {
    const raw = legacyDocument(profile.data, 'profile');
    // getSettingsForProfile 也会读取全局与 Bot 层，三层通过原始校验后才合并。
    if (!raw || !idPattern.test(profile.id)) {
      issues.add('invalid_profile');
      if (idPattern.test(profile.id)) invalidProfiles.push(profile.id);
      continue;
    }
    if (!global || !local) continue;
    profile.raw = raw;
    profile.settings = config.getSettingsForProfile(profile.id);
    const { tools, workspace, vision, daily } = profile.settings;
    rows.push({ profileId: profile.id, fallback: profile.flag === 1, mode: tools.mode,
      allow: tools.allow.length, deny: tools.deny.length, external: externalTools(profile.settings).length,
      paths: workspace.allowedPaths.length, workspace: workspace.scope, targets: tools.sessionTargets.length,
      minutes: vision.recentWindowMinutes, daily: daily.enabled,
      explicit: Object.keys(extractRules(raw, profile.settings).explicit),
      bindings: references.get(profile.id) || 0 });
  }
  const size = table => get(db, 'SELECT COUNT(*) n FROM ' + table + ' WHERE bot_id=?', botId).n;
  const data = { mode: get(db,'SELECT data_mode FROM bot_policy_state WHERE bot_id=?',botId).data_mode, members: size('members'), documents: size('kb_docs'), sessions: size('sessions'),
    publicMemories: get(db, "SELECT count(*) n FROM memories WHERE bot_id=? AND peer IS NULL AND (scope IS NULL OR scope='bot')", botId).n };
  const defaultId = defaults[0]?.id;
  const system = {};
  const transport = deps.getHost?.()?.runtimeOf?.(botId)?.transport;
  for (const kind of ['group', 'c2c']) {
    let loaded = null;
    try { loaded = transport?.inspectAccess?.(state.appId, kind, 'migration_probe', access); } catch { /* 未上报 */ }
    if (loaded?.mismatch) issues.add('gateway_app');
    const saved = access?.[kind];
    system[kind] = {
      ...(scoped?.rules && scoped.rules[kind].mode !== 'inherit' ? { scoped: true } : {}),
      mode: saved?.mode ?? 'unknown', count: saved?.allow.length ?? 0,
      modeOverride: !!deploy?.applied.includes('access.' + kind + 'Mode'),
      listOverride: !!deploy?.applied.includes('access.' + kind + 'Allow'),
      gateway: loaded?.mismatch ? 'mismatch' : loaded?.synced === false ? 'restart' : loaded?.synced ? 'synced' : 'unknown',
    };
  }
  // 修订触发器覆盖旧客户端写入。额外纳入启动配置、目录版本、权限值及会话集合，不对凭据做摘要。
  // 保留 v24 已保存的比对摘要，首次丢弃候选后才使用独立的比对修订号。
  if (!state.comparison_revision) delete state.comparison_revision;
  const source = digest([VERSION, catalogRevision, botId, { ...state, revision: sourceRevision ?? state.revision }, access, deploy?.applied, deploy?.cfg.workspace,
    deploy?.cfg.workspaceRoot, peers, bindings, admin, rows, [...issues],
    seed && extractRules(seed, seed).explicit,
    profiles.map(p => p.settings && extractRules(p.raw, p.settings))]);
  return { botId, profiles, bindings, peers, access, admin, defaultId, source,
    seedValues:extractRules({},config.getDefaults().values).values,
    view: { botId, source, revision: state.revision, ruleVersion, schema: schemaVersion(db), mode: 'legacy',
      enabled: !!state.enabled, issues: [...issues], invalidProfiles, profiles: rows, peers: peers.length, system, data,
      admin: !admin ? 'unknown' : !admin.enabled ? 'open' : admin.openids.length ? 'list' : 'empty',
      adminCount: admin?.openids.length ?? 0,
      seedFields: seed ? Object.keys(extractRules(seed, seed).explicit) : [] } };
}

function stored(db, botId, row) {
  const templates = all(db, 'SELECT id,source_profile profileId,rules FROM permission_policies WHERE bot_id=? ORDER BY source_profile', botId)
    .map(t => ({ ...t, rules: JSON.parse(t.rules) }));
  const bindings = all(db, `SELECT scope,policy_id policyId,priority,created_at createdAt
    FROM policy_bindings WHERE bot_id=? ORDER BY scope`, botId);
  return { templates, defaultId: row.default_policy, bindings, admin: JSON.parse(row.admin_json) };
}

function checksum(db, row, candidate) {
  const peers = all(db, 'SELECT peer FROM policy_conversations WHERE bot_id=? ORDER BY peer', row.bot_id);
  return digest([row.bot_id, row.batch, row.previous_batch, row.source, row.rule_version, candidate, peers, row.report_json]);
}

function status(db, src) {
  const row = get(db, 'SELECT * FROM policy_migrations WHERE bot_id=?', src.botId);
  if (!row) return { ...src.view, stage: 'legacy', batch: null, report: null };
  const view = { ...src.view, batch: row.batch, createdAt: row.created_at, report: null };
  if (row.source !== src.source || row.rule_version !== ruleVersion) return { ...view, stage: 'stale' };
  try {
    const candidate = stored(db, src.botId, row);
    if (row.checksum === checksum(db, row, candidate)) {
      const policies = new Map(candidate.templates.map(t => [t.profileId, t.id]));
      return { ...view, stage: 'shadow', report: JSON.parse(row.report_json),
        profiles: view.profiles.map(p => ({ ...p, policyId: policies.get(p.profileId) })) };
    }
  } catch { /* 候选损坏时只允许重建或清除 */ }
  return { ...view, stage: 'invalid' };
}

function save(db, src, previousBatch) {
  const { botId } = src;
  const candidate = buildCandidate(src);
  run(db, 'DELETE FROM policy_migrations WHERE bot_id=?', botId);
  run(db, `INSERT INTO policy_migrations(bot_id,batch,previous_batch,source,rule_version,default_policy,admin_json,report_json,checksum,created_at)
    VALUES(?,?,?,?,?,?,?,'{}','',?)`, botId, randomUUID(), previousBatch, src.source, ruleVersion, candidate.defaultId, JSON.stringify(candidate.admin), Date.now());
  const policy = db.prepare('INSERT INTO permission_policies(bot_id,id,source_profile,rules) VALUES(?,?,?,?)');
  for (const t of candidate.templates) policy.run(botId, t.id, t.profileId, JSON.stringify(t.rules));
  const binding = db.prepare('INSERT INTO policy_bindings(bot_id,scope,policy_id,priority,created_at) VALUES(?,?,?,?,?)');
  for (const b of candidate.bindings) binding.run(botId, b.scope, b.policyId, b.priority, b.createdAt);
  const conversation = db.prepare('INSERT INTO policy_conversations(bot_id,peer) VALUES(?,?)');
  for (const peer of src.peers) conversation.run(botId, peer);
  // 比对从持久化结构回读的结果，事务内任何异常都会恢复上批候选。
  const row = get(db, 'SELECT * FROM policy_migrations WHERE bot_id=?', botId);
  const readback = stored(db, botId, row);
  if (digest(readback) !== digest(candidate)) throw conflict();
  row.report_json = JSON.stringify(compareCandidate(src, readback));
  run(db, 'UPDATE policy_migrations SET report_json=?,checksum=? WHERE bot_id=?',
    row.report_json, checksum(db, row, readback), botId);
}

function mutate(deps, botId, body, discard) {
  const { db, config } = deps;
  if (get(db,'SELECT mode FROM bot_policy_state WHERE bot_id=?',botId)?.mode !== 'legacy') throw conflict();
  const src = inspect(deps, botId);
  const current = status(db, src);
  if (body.source !== src.source) throw conflict();
  if (!discard && current.stage === 'shadow') {
    const previous = get(db, 'SELECT previous_batch FROM policy_migrations WHERE bot_id=?', botId);
    if (body.batch === current.batch || body.batch === previous.previous_batch) return current;
  }
  if (current.batch !== body.batch) throw conflict();
  if (discard) {
    if (!current.batch) throw conflict();
    run(db, 'DELETE FROM policy_migrations WHERE bot_id=?', botId);
    run(db, 'UPDATE bot_policy_state SET comparison_revision=comparison_revision+1 WHERE bot_id=?', botId);
  } else {
    if (src.view.issues.length) throw new HttpError(409, 'migration_blocked', '存在无法确认的来源，请先修复原配置');
    save(db, src, current.batch);
  }
  const result = status(db, discard ? inspect(deps, botId) : src);
  config.audit({ botId, kind: discard ? 'permissions.discard' : 'permissions.compare',
    detail: JSON.stringify({ actor: 'console', previous: current.batch, batch: result.batch,
      revision: result.revision, counts: result.report?.counts }) });
  return result;
}

function migrationView(deps, botId) {
  const { db } = deps;
  const row = get(db,'SELECT * FROM bot_policy_state WHERE bot_id=?',botId);
  if (!row) throw notFound('机器人不存在');
  const preparing = row.mode === 'suspended' && !row.policy_json;
  const src = inspect(deps, botId, preparing ? row.switched_revision : undefined);
  const view = status(db,src);
  if (row.mode === 'legacy') return view;
  const batch = get(db,'SELECT batch FROM policy_migrations WHERE bot_id=?',botId)?.batch ?? row.generation;
  if (preparing) return { ...view, mode: 'suspended', stage: 'ready',
    valid: view.stage === 'shadow' && row.revision === row.switched_revision + 1 && !view.issues.length };
  let valid = false;
  try { valid = !!readPolicy(db,botId,{ suspended: true }); } catch { /* 保持暂停，禁止回落 */ }
  return { ...src.view, batch, mode: row.mode, stage: row.mode, report: null, valid,
    rollback: valid && row.revision === row.switched_revision && row.mode === 'active' };
}

export function assertDrained(deps, botId) {
  const instance = deps.getHost?.()?.runtimeOf?.(botId);
  const revision=get(deps.db,'SELECT revision FROM bot_policy_state WHERE bot_id=?',botId).revision;
  const workers=receipts(deps.db,botId,revision,deps.getRuntime?.()?.policyWorker?.id);
  if (workers.some(w=>!w.local && w.status!=='loaded'))
    throw new HttpError(409,'worker_pending','其他进程尚未确认版本或排空，请核对加载回执后刷新');
  if (busy(instance) || get(deps.db,"SELECT 1 FROM job_state WHERE bot_id=? AND job GLOB 'daily-report:*'",botId))
    throw new HttpError(409,'policy_busy','仍有运行中的会话或日报，请排空后重试');
}

function transition(deps, body, action) {
  const { db, config } = deps;
  const { bot, batch, revision, source, confirmations } = body;
  const row = get(db,'SELECT * FROM bot_policy_state WHERE bot_id=?',bot);
  if (!row) throw notFound('机器人不存在');
  const change = digest([action,bot,batch,revision,source]);
  if (row.last_change === change && row.revision === revision + 1) return migrationView(deps,bot);
  const current = migrationView(deps,bot);
  if (!batch || batch !== current.batch || revision !== row.revision || source !== current.source) throw conflict();
  if (action === 'prepare') {
    if (current.stage !== 'shadow' || current.issues.length || current.report.counts.expanded ||
        current.report.counts.unknown || current.report.counts.narrowed) throw conflict();
    run(db,"UPDATE bot_policy_state SET mode='suspended',switched_revision=revision,last_change=? WHERE bot_id=?",change,bot);
  } else if (action === 'cancel' || action === 'rollback') {
    if (action === 'cancel' ? current.stage !== 'ready' : !current.rollback) throw conflict();
    if (action === 'rollback') {
      assertDrained(deps,bot);
      const src = inspect(deps,bot,row.revision - 2);
      const old = fromCandidate(src,buildCandidate(src),row.generation,batch);
      if (src.view.issues.length || status(db,src).stage !== 'shadow' ||
          digest(old) !== digest(readPolicy(db,bot).doc)) throw conflict();
    }
    run(db,`UPDATE bot_policy_state SET mode='legacy',switched_revision=NULL,policy_json=NULL,
      policy_checksum=NULL,last_change=? WHERE bot_id=?`,change,bot);
  } else if (action === 'activate') {
    if (current.stage !== 'ready' || !current.valid) throw conflict();
    assertDrained(deps,bot);
    const src = inspect(deps,bot,row.switched_revision);
    const candidate = stored(db,bot,get(db,'SELECT * FROM policy_migrations WHERE bot_id=?',bot));
    const { counts } = compareCandidate(src,candidate);
    if (counts.expanded || counts.unknown || counts.narrowed || digest(candidate) !== digest(buildCandidate(src))) throw conflict();
    writePolicy(db, fromCandidate(src,candidate,row.generation,batch),'active',change,true);
  } else {
    if (action === 'pause' ? current.stage !== 'active' : current.stage !== 'suspended' || !current.valid ||
      current.issues.length) throw conflict();
    if (action === 'resume') assertDrained(deps,bot);
    run(db,'UPDATE bot_policy_state SET mode=?,last_change=? WHERE bot_id=?',action === 'pause' ? 'suspended' : 'active',change,bot);
  }
  const result = migrationView(deps,bot);
  if (['activate','resume'].includes(action) && !result.valid) throw conflict();
  config.audit({ botId: bot, kind: 'permissions.' + action, detail: JSON.stringify({
    actor: 'console', batch, revision, nextRevision: result.revision, confirmations }) });
  return result;
}

const transitions = ['prepare','activate','cancel','pause','resume','rollback'];
function handle(action) {
  return ctx => {
    const { db, config, paths } = ctx.deps;
    if (!db || !config) throw notReady('未装配迁移存储');
    const body = ctx.body;
    const bot = action === 'get' ? ctx.query.get('bot') : body?.bot;
    if (typeof bot !== 'string' || !idPattern.test(bot)) throw badRequest('请选择机器人');
    let result;
    if (action === 'get') {
      db.exec('SAVEPOINT policy_inspect');
      try { result = migrationView(ctx.deps, bot); }
      finally { db.exec('RELEASE policy_inspect'); }
    } else if (transitions.includes(action)) {
      const required = ['activate','resume','rollback'].includes(action)
        ? ['backup','processes','drained','scope'] : [action];
      if (Object.keys(body).some(k => !['bot','batch','source','revision','confirmations'].includes(k)) ||
          !Number.isSafeInteger(body.revision) || typeof body.source !== 'string' || typeof body.batch !== 'string' ||
          !Array.isArray(body.confirmations) || required.length !== body.confirmations.length ||
          !required.every(k => body.confirmations.includes(k))) throw badRequest('请逐项确认切换条件');
      result = withTx(db, () => transition(ctx.deps,body,action));
      try { ctx.deps.getRuntime?.()?.policyWorker?.refresh(); } catch { result.reloadPending=true; }
    } else {
      if (!isPlainObject(body) || Object.keys(body).some(k => !['bot', 'batch', 'source'].includes(k)) ||
          typeof body.source !== 'string' || !/^[a-f0-9]{64}$/.test(body.source) ||
          !(body.batch === null || (typeof body.batch === 'string' && /^[a-f0-9-]{36}$/.test(body.batch))))
        throw badRequest('需要来源版本和当前批次');
      result = withTx(db, () => mutate(ctx.deps, bot, body, action === 'discard'));
    }
    let backupAt = null;
    try { if (paths?.dataDir) backupAt = listBackups({ dataDir: paths.dataDir, limit: 1 })[0]?.mtime ?? null; } catch { /* 无备份证据 */ }
    return { ...result, backupAt, workers:receipts(db,bot,result.revision,ctx.deps.getRuntime?.()?.policyWorker?.id) };
  };
}

export const routes = [
  ...transitions.map(action => ({ method: 'POST', path: '/api/permissions/migration/' + action, handler: handle(action) })),
  { method: 'GET', path: '/api/permissions/migration', handler: handle('get') },
  { method: 'POST', path: '/api/permissions/migration/compare', handler: handle('compare') },
  { method: 'POST', path: '/api/permissions/migration/discard', handler: handle('discard') },
];
