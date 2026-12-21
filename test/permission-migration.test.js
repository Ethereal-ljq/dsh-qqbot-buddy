import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync, constants } from 'node:sqlite';
import { all, openDb, get, migrate, schemaVersion } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { createHarness } from './console-helpers.js';
import { buildCandidate, compareCandidate, difference } from '../lib/qq/permission-migration.js';
import { createAccessPolicy } from '../lib/qq/access.js';

const path = '/api/permissions/migration';
async function setup(t) {
  const runtime = { cfgBase: { access: { groupAllow: ['secretRoom', 'unseen'], c2cMode: 'open' } } };
  const h = await createHarness({ deps: { getRuntime: () => runtime } });
  t.after(() => h.close());
  const { config, db } = h;
  const { id: bot } = config.createBot({ name: '七七', appId: 'appSECRET', appSecret: 'tokenSECRET' });
  const { id: other } = config.createBot({ name: '八八', appId: 'other' });
  const fallback = config.listProfiles(bot)[0].id;
  const data = { tools: { mode: 'deny', deny: ['qqbot_send_voice'], allow: ['unknownSECRET'],
    skills: [], sessionTargets: ['targetSECRET'], capabilities: { workspace: true, workspace_write: false } },
    workspace: { scope: 'paths', allowedPaths: ['/SECRET'] }, vision: { recentWindowMinutes: 0 },
    imagegen: { apiKey: 'keySECRET', model: 'modelSECRET' }, persona: { prompt: 'promptSECRET' } };
  const shared = config.createProfile(bot, { name: '日常', data }).id;
  const twin = config.createProfile(bot, { name: '日常', data }).id;
  config.createProfile(bot, { name: '闲置' });
  config.patchSettings(bot, { admin: { enabled: true, openids: ['ownerSECRET'] } });
  config.upsertBinding(bot, 'qq:group:*', shared, 99);
  config.upsertBinding(bot, 'qq:group:secretRoom', twin, -3);
  db.prepare("INSERT INTO daily_reports(bot_id,peer,day,created_at,updated_at) VALUES (?,'group:reportOnly','2026-12-20',1,1)").run(bot);
  db.prepare("INSERT INTO sessions(bot_id,peer,session_id,created_at,updated_at) VALUES (?,'c2c:whoSECRET','sessionSECRET',1,1)").run(bot);
  const read = async (id = bot) => (await h.request('GET', path + '?bot=' + id)).data;
  const post = (view, action = 'compare', extra = {}, opts) => h.request('POST', path + '/' + action, {
    body: { bot: view.botId, source: view.source, batch: view.batch, ...extra }, ...opts });
  return { ...h, bot, other, shared, twin, fallback, runtime, read, post };
}

test('P2 仅生成隔离的兼容候选，保留每档、资源、命令与通配，重试不重复，清除不改旧数据', async t => {
  const h = await setup(t);
  const { db, bot, other, read, post } = h;
  assert.equal((await h.request('GET', path + '?bot=' + bot)).status, 401);
  await h.loginOk();
  const view = await read();
  assert.deepEqual(view.issues, []);
  assert.equal(view.stage, 'legacy');
  assert.equal(view.admin, 'list');
  assert.equal(view.peers, 3);
  assert.equal((await post(view, 'compare', {}, { csrf: false })).status, 403);
  assert.equal((await post(view, 'compare', { admin: false })).status, 400);
  assert.equal((await post(view, 'compare', { bot: other })).status, 409);
  const forbidden = [];
  db.setAuthorizer?.((op, table, column) => {
    if (([constants.SQLITE_INSERT,constants.SQLITE_UPDATE,constants.SQLITE_DELETE].includes(op)
        && !['console_sessions','bot_policy_state','audit','policy_migrations','permission_policies','policy_bindings','policy_conversations'].includes(table)) ||
      (op === constants.SQLITE_READ && ['messages','flow_messages','daily_reports'].includes(table) && column !== 'peer' && column !== 'bot_id'))
      forbidden.push([table,column]);
    return constants.SQLITE_OK;
  });
  const response = await post(view);
  assert.equal(response.status, 200, response.text);
  const result = response.data;
  assert.equal(result.stage, 'shadow');
  assert.equal(result.mode, 'legacy');
  assert.equal((await post(view)).data.batch, result.batch);
  assert.deepEqual(await read(), result);
  assert.equal((await read(other)).stage, 'legacy');
  assert.equal((await read(other)).admin, 'empty');
  const { counts, routes, coverage, admissions } = result.report;
  assert.deepEqual(coverage, { group: 2, c2c: 1, future: 2, templates: 4 });
  assert.deepEqual(admissions, { allowed: 2, denied: 1 });
  assert.ok(counts.same > 100 && !counts.unknown && !counts.narrowed && !counts.expanded);
  assert.equal(routes.find(r => r.future && r.kind === 'group').profileId, h.shared);
  assert.equal(routes.find(r => r.future && r.kind === 'c2c').profileId, h.fallback);
  assert.equal(routes.find(r => r.level === 4).profileId, h.twin);
  const templates = all(db, 'SELECT * FROM permission_policies');
  assert.equal(new Set(templates.map(p => p.id)).size, 4);
  const rules = id => JSON.parse(templates.find(p => p.source_profile === id).rules);
  assert.equal(rules(h.shared).values['vision.recentWindowMinutes'], 0);
  assert.deepEqual(rules(h.shared).values['tools.skills'], []);
  assert.equal(rules(h.shared).values['tools.capabilities'].workspace_write, false);
  assert.deepEqual(rules(h.shared).values['tools.allow'], ['unknownSECRET']);
  assert.deepEqual(rules(h.fallback).explicit, {});
  assert.doesNotMatch(JSON.stringify(templates), /imagegen.apiKey|keySECRET|promptSECRET|modelSECRET|tools.tiers/);
  assert.deepEqual(all(db,'SELECT scope,priority,created_at FROM policy_bindings ORDER BY scope'),
    all(db,'SELECT scope,priority,created_at FROM bindings ORDER BY scope'));
  assert.equal(get(db,'SELECT COUNT(*) n FROM policy_conversations').n, 3);
  const audit = all(db, "SELECT * FROM audit WHERE kind='permissions.compare'");
  assert.equal(audit.length, 1);
  assert.doesNotMatch(JSON.stringify([result,audit]), /SECRET|secretRoom|reportOnly|unseen/);
  const discarded = (await post(result,'discard')).data;
  assert.equal(discarded.stage, 'legacy');
  assert.equal(discarded.revision, result.revision);
  assert.notEqual(discarded.source, result.source);
  assert.equal((await post(view)).status, 409);
  db.setAuthorizer?.(null);
  assert.deepEqual(forbidden, []);
  for (const table of ['policy_migrations','policy_bindings','permission_policies','policy_conversations'])
    assert.equal(get(db,'SELECT count(*) n FROM '+table).n, 0);
  assert.equal(h.config.resolveProfile(bot,'group:secretRoom').profile.id,h.twin);
});

test('P2 双连接写入、全局种子、部署变化和应用代次，损坏与中断不得部分覆盖', async t => {
  const h = await setup(t);
  await h.loginOk();
  const { db, bot, other, read, post } = h;
  const second = openDb(join(h.dir, 'buddy.db'));
  t.after(() => second.close());
  const config = createConfigStore({ db: second, workspaceRoot: h.workspaceRoot });
  const current = (await post(await read())).data;
  const otherResult = (await post(await read(other))).data;
  config.patchSettings(bot, { admin: { enabled: false } });
  config.patchSettings(bot, { admin: { enabled: true } });
  assert.equal((await read(other)).batch, otherResult.batch);
  assert.equal((await read(other)).stage, 'shadow');
  assert.equal((await post(current,'discard')).status, 409);
  const stale = await read();
  assert.equal(stale.stage, 'stale');
  assert.equal(stale.report, null);
  db.exec("CREATE TEMP TRIGGER abort_batch BEFORE INSERT ON policy_bindings BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.equal((await post(stale)).status, 500);
  assert.equal((await read()).batch, current.batch);
  assert.equal(get(db,'SELECT count(*) n FROM permission_policies WHERE bot_id=?',bot).n, 4);
  db.exec('DROP TRIGGER abort_batch');
  const updated = (await post(stale)).data;
  assert.notEqual(updated.batch,current.batch);
  assert.equal((await post(stale)).data.batch, updated.batch);
  assert.deepEqual(updated.profiles.map(p=>p.policyId), current.profiles.map(p=>p.policyId));
  db.prepare("UPDATE permission_policies SET rules='{}' WHERE bot_id=?").run(bot);
  assert.equal((await read()).stage, 'invalid');
  const rebuilt = (await post(await read())).data;
  assert.equal(rebuilt.stage, 'shadow');
  second.exec("INSERT INTO settings(bot_id,key,value) VALUES('','defaults','{\"tools\":{\"allow\":[]}}')");
  assert.equal((await read(other)).stage, 'stale');
  assert.equal((await read()).stage, 'stale');
  const seeded = (await post(await read())).data;
  assert.deepEqual(seeded.seedFields, ['tools.allow']);
  h.runtime.cfgBase.access.groupAllow = [];
  assert.equal((await read()).stage, 'stale');
  assert.equal((await post(seeded)).status, 409);
  config.updateBot(bot, { appId: 'new' });
  assert.equal((await read()).stage, 'legacy');
  assert.ok((await read()).issues.includes('app_changed'));
  assert.equal(get(db,'SELECT count(*) n FROM permission_policies WHERE bot_id=?', bot).n, 0);
  assert.equal((await post(await read())).status, 409);
  assert.equal(get(db,'PRAGMA foreign_key_check'), undefined);
});

test('P2 损坏的原始来源不得按默认值生成授权，不能跨 Bot 关联', async t => {
  const h = await setup(t);
  await h.loginOk();
  const { db, read, post, bot, other } = h;
  const foreign = h.config.listProfiles(other)[0].id;
  for (const [sql, arg, issue] of [
    ["UPDATE profiles SET data='{' WHERE id=?", h.shared, 'invalid_profile'],
    ['UPDATE profiles SET is_default=1 WHERE id=?', h.shared, 'invalid_default'],
    ["UPDATE settings SET value='{\"admin\":{\"enabled\":0}}' WHERE bot_id=?", bot, 'invalid_settings'],
    ["UPDATE bots SET app_id='other' WHERE id=?", bot, 'duplicate_app'],
    ['UPDATE bindings SET profile_id=?', foreign, 'invalid_binding'],
    ["UPDATE sessions SET peer='group:*' WHERE bot_id=?", bot, 'invalid_peer'],
  ]) {
    db.exec('SAVEPOINT invalid');
    db.prepare(sql).run(arg);
    const view = await read();
    assert.ok(view.issues.includes(issue), issue);
    db.exec('ROLLBACK TO invalid; RELEASE invalid');
  }
  db.prepare("UPDATE profiles SET data='{' WHERE id=?").run(h.shared);
  assert.equal((await post(await read())).status, 409);
  assert.equal(get(db,'SELECT count(*) n FROM policy_migrations').n, 0);
});

test('P2 比对确实识别扩权、收窄及不可确认，禁止仅凭同名或典型成员推定等价', async t => {
  const h = await setup(t);
  const settings = h.config.getSettingsForProfile(h.fallback);
  const src = { botId: h.bot, defaultId: h.fallback, profiles: [{ id: h.fallback, raw: {}, settings }],
    admin: settings.admin, access: createAccessPolicy({}), bindings: [], peers: ['group:room'] };
  const candidate = buildCandidate(src);
  candidate.admin = { enabled: false, openids: [] };
  candidate.templates[0].rules.values['tools.deny'] = ['qqbot_send_file'];
  const result = compareCandidate(src, candidate);
  assert.ok(result.counts.expanded > 0);
  assert.ok(result.counts.narrowed > 0);
  assert.ok(result.counts.unknown > 0);
  assert.equal(difference({ status:'unknown' }, { status:'allowed' }), 'unknown');
});

test('P2 未来会话按类型、平台、全局、默认逐级回退，旧绑定变更后重新比对', async t => {
  const h = await setup(t);
  await h.loginOk();
  const { bot, db, config, read, post } = h;
  config.upsertBinding(bot, '*', h.twin, 999);
  config.upsertBinding(bot, 'qq:*', h.shared, 1000);
  config.upsertBinding(bot, 'qq:c2c:*', h.fallback, -1);
  const expected = [
    ['qq:c2c:*', 3, h.fallback], ['qq:*', 2, h.shared], ['*', 1, h.twin], [null, 0, h.fallback],
  ];
  for (const [scope, level, profile] of expected) {
    const result = (await post(await read())).data;
    const dm = result.report.routes.find(r => r.future && r.kind === 'c2c');
    const group = result.report.routes.find(r => r.future && r.kind === 'group');
    assert.equal(dm.level, level);
    assert.equal(dm.profileId, profile);
    assert.equal(group.level, 3);
    assert.equal(group.profileId, h.shared);
    assert.equal(result.report.counts.expanded, 0);
    if (scope) {
      db.prepare('DELETE FROM bindings WHERE bot_id=? AND scope=?').run(bot, scope);
      assert.equal((await read()).stage, 'stale');
    }
  }
  db.prepare("INSERT INTO sessions(bot_id,peer,session_id,created_at,updated_at) VALUES (?,'group:new','later',1,1)").run(bot);
  assert.equal((await read()).stage, 'stale');
  const latest = (await post(await read())).data;
  assert.equal(latest.report.coverage.group, 3);
  const other = (await post(await read(h.other))).data;
  assert.throws(() => db.prepare('UPDATE policy_bindings SET policy_id=? WHERE bot_id=?')
    .run(other.profiles[0].policyId,bot), /FOREIGN KEY/);
  config.deleteBot(bot);
  assert.equal(get(db,'SELECT count(*) n FROM permission_policies WHERE bot_id=?',bot).n,0);
  assert.equal((await read(h.other)).stage,'shadow');
});

test('P2 v24 结构中断后重试，未来版本拒绝写入', async t => {
  const h = await setup(t);
  const file = join(h.dir,'interrupt.db');
  const db = new DatabaseSync(file);
  const { MIGRATIONS } = await import('../lib/core/migrations.js');
  for (const m of MIGRATIONS.filter(m => m.version < 24)) {
    if (m.sql) db.exec(m.sql);
    m.run?.(db);
  }
  db.exec('PRAGMA user_version=23; CREATE TABLE policy_bindings(x)');
  assert.throws(() => migrate(db),/v24/);
  assert.equal(schemaVersion(db), 23);
  assert.equal(get(db,"SELECT 1 FROM sqlite_master WHERE name='bot_policy_state'"), undefined);
  db.exec('DROP TABLE policy_bindings');
  assert.equal(migrate(db), 28);
  db.exec('PRAGMA user_version=29');
  assert.throws(() => migrate(db), /版本过高/);
  db.close();
  assert.throws(() => openDb(file), /版本过高/);
  const ro = openDb(file,{readOnly:true});
  assert.equal(schemaVersion(ro),29);
  ro.close();
});
