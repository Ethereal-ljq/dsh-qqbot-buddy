import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, migrate, openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { createDailyService } from '../lib/reports/service.js';
import { getTimezone, setTimezone } from '../lib/reports/timezone.js';
import { routes } from '../lib/console/api/reports.js';

const plans = routes.find(r => r.path === '/api/reports/plans' && r.method === 'GET').handler;

test('只读计划沿用业务时区和群绑定，区分停用、未匹配与读取失败，不启动调度', t => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'buddy-plans-'));
  const db = openDb(join(workspaceRoot, 'fixture.sqlite'));
  const zone = getTimezone();
  t.after(() => { setTimezone(zone); closeDb(db); });
  migrate(db);
  setTimezone('Asia/Shanghai');
  const config = createConfigStore({ db, workspaceRoot });
  const a = config.createBot({ name: 'A', appSecret: 'secret-a' });
  const b = config.createBot({ name: 'B', enabled: false });
  const p = config.createProfile(a.id, { name: '资料组', data: {
    daily: { enabled: true, peers: ['G1', 'group:G1', 'G3'], time: '23:30', delivery: 'off' },
  } });
  config.upsertBinding(a.id, 'qq:group:G1', p.id);
  config.upsertBinding(a.id, 'qq:group:G2', p.id);
  config.patchSettings(b.id, { daily: { enabled: true } });
  const now = Date.parse('2026-12-14T15:50:00Z');
  const queries = [];
  const flow = { peers(q) {
    queries.push(q);
    return ['group:G1', 'group:G2', 'group:G3', 'c2c:U1'].map(peer => ({ peer }));
  } };
  const daily = createDailyService({ config, flow, now: () => now });
  const get = bot => plans({ query: new URLSearchParams({ bot }), deps: { daily } });
  const first = get(a.id);
  assert.equal(first.timezone, 'Asia/Shanghai');
  assert.equal(first.schedulerRunning, false);
  assert.deepEqual(queries, [{ botId: a.id, since: now - 36 * 3600000, limit: 200 }]);
  assert.equal(first.items.length, 2);
  const plan = first.items.find(i => i.profileId === p.id);
  assert.equal(plan.nextAt, Date.parse('2026-12-15T15:30:00Z'));
  assert.equal(plan.delivery, 'off');
  assert.equal(plan.matches, 1);
  assert.equal(plan.scopeCount, 2);
  assert.equal(first.items.find(i => !i.enabled).matches, 1);
  assert.doesNotMatch(JSON.stringify(first), /secret-a|"G1"|"group:G[123]"|appSecret|workspaceRoot/);
  config.upsertBinding(a.id, 'qq:group:G1', first.items.find(i => !i.enabled).profileId);
  assert.equal(get(a.id).items.find(i => i.profileId === p.id).matches, 0);
  const other = get(b.id);
  assert.equal(other.items.length, 1);
  assert.equal(other.items[0].matches, 3);
  assert.equal(other.items[0].nextAt, null);
  assert.equal(other.botEnabled, false);
  flow.peers = () => { throw Error('unavailable'); };
  assert.equal(get(a.id).items[0].matches, null);
  assert.throws(() => get('missing'), { status: 404 });
  assert.throws(() => get(''), { status: 400 });
});

test('计划接口使用控制台鉴权，缺少宿主 Schedule 仍可读取且不会生成日报', async t => {
  const { createHarness } = await import('./console-helpers.js');
  const h = await createHarness({
    depsFactory: ({ config }) => ({
      daily: createDailyService({ config, flow: { peers: () => [] } }),
    }),
  });
  t.after(() => h.close());
  const bot = h.config.createBot({ name: 'isolated', appSecret: 'secret-test' });
  const url = '/api/reports/plans?bot=' + bot.id;
  assert.equal((await h.request('GET', url)).status, 401);
  await h.loginOk();
  const result = await h.request('GET', url);
  assert.equal(result.status, 200);
  assert.equal(result.data.botId, bot.id);
  assert.equal(result.data.schedulerRunning, false);
  assert.equal(result.data.items.length, 1);
  assert.doesNotMatch(result.text, /secret-test|appSecret|cwd/);
});

test('日报计划记录当时的配置档、触发时间和业务日，换绑定后不转移历史', async t => {
  const { createReportStore } = await import('../lib/core/reports/store.js');
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'buddy-plan-history-'));
  const db = openDb(join(workspaceRoot, 'fixture.sqlite'));
  const zone = getTimezone();
  t.after(() => { setTimezone(zone); closeDb(db); });
  migrate(db);
  setTimezone('Asia/Shanghai');
  const config = createConfigStore({ db, workspaceRoot });
  const bot = config.createBot({ name: '日报' });
  const other = config.listProfiles(bot.id)[0];
  const p = config.createProfile(bot.id, { name: '旧档', data: { daily: { enabled: true, time: '23:30' } } });
  config.upsertBinding(bot.id, 'qq:group:G1', p.id);
  const reports = createReportStore({ db });
  const flow = { peers: () => [{ peer: 'group:G1' }], list: () => [] };
  const daily = createDailyService({ config, reports, flow, now: () => Date.parse('2026-12-14T16:01:00Z'), logger: {} });
  await daily.tick();
  config.upsertBinding(bot.id, 'qq:group:G1', other.id);
  const [run] = reports.listRuns({ botId: bot.id });
  assert.equal(run.reason, 'below-threshold');
  assert.equal(run.summary.day, '2026-12-14');
  assert.equal(run.summary.profileId, p.id);
  assert.equal(run.summary.scheduledAt, Date.parse('2026-12-14T15:30:00Z'));
  const { items } = daily.listPlans(bot.id);
  assert.equal(items.find(i => i.profileId === p.id).latest.outcome, 'skipped');
  assert.equal(items.find(i => i.profileId === other.id).latest, undefined);
});

test('日报核对：登录与 CSRF、跨 Bot、旧版本和并发确认，保留正文与流水', async t => {
  const { createHarness } = await import('./console-helpers.js');
  const { createReportStore } = await import('../lib/core/reports/store.js');
  let store;
  const h = await createHarness({ depsFactory: ({ db }) => {
    store = createReportStore({ db, now: () => 100 });
    return { reports: store };
  } });
  t.after(() => h.close());
  const a = h.config.createBot({ name: 'A' });
  const b = h.config.createBot({ name: 'B' });
  const key = { botId: a.id, day: '2026-12-14', peer: 'group:G' };
  const input = { ...key, text: 'private-text', error: 'UNKNOWN_DELIVERY secret-info' };
  store.save(input);
  store.save({ ...input, botId: b.id });
  const list = bot => h.request('GET', '/api/reports/pending?bot=' + bot);
  const post = (bot, body, csrf = true) => h.request('POST', '/api/reports/review?bot=' + bot, { body, csrf });
  assert.equal((await list(a.id)).status, 401);
  await h.loginOk();
  const result = await list(a.id);
  assert.equal(result.status, 200);
  assert.doesNotMatch(result.text, /private-text|secret-info/);
  assert.equal(result.data.items.length, 1);
  const body = { ...result.data.items[0], decision: 'received' };
  assert.equal((await post(a.id, body, false)).status, 403);
  assert.equal((await post(b.id, body)).status, 409);
  assert.equal((await post(a.id, { ...body, decision: 'resend' })).status, 400);
  store.save(input);
  assert.equal((await post(a.id, body)).status, 409);
  const fresh = { ...body, ...(await list(a.id)).data.items[0] };
  const replies = await Promise.all([post(a.id, fresh), post(a.id, fresh)]);
  assert.deepEqual(replies.map(x => x.status).sort(), [200, 409]);
  assert.equal(store.get(key).delivered, true);
  assert.equal(store.get(key).text, input.text);
  assert.equal(store.get(key).error, '');
  assert.equal(store.get({ ...key, botId: b.id }).delivered, false);
  assert.deepEqual(store.listRuns({ botId: a.id }).map(r => r.outcome), ['confirmed-received']);
  assert.deepEqual((await list(a.id)).data.items, []);
});

test('宿主自动化入口：只探测公开能力，不读取全局任务或返回登录参数', () => {
  let accesses = 0;
  const forbidden = () => { accesses++; throw Error('private-task'); };
  const ctx = { query: new URLSearchParams({ bot: 'fixture' }), deps: {
    daily: { listPlans: botId => ({ botId, items: [] }) },
    dshWeb: { url: 'https://user:pass@example.test/dsh/?token=secret#private', ready: true },
    rootCtx: { get: key => key === 'schedule' ? { list: forbidden, history: forbidden, view: forbidden, edit: forbidden } : null },
  } };
  assert.deepEqual(plans(ctx).hostSchedule, { available: true, webUrl: 'https://example.test/dsh/' });
  ctx.deps.dshWeb.url = 'javascript:alert(1)';
  assert.deepEqual(plans(ctx).hostSchedule, { available: true, webUrl: '' });
  ctx.deps.rootCtx.get = () => { throw Error('private-error'); };
  assert.deepEqual(plans(ctx).hostSchedule, { available: false, webUrl: '' });
  assert.equal(accesses, 0);
});

test('原位调整日报时间只改目标档，拒绝跨机器人、旧版本和已变更时间', t => {
  const db = openDb(':memory:');
  t.after(() => closeDb(db));
  let stamp = 1000;
  const config = createConfigStore({ db, workspaceRoot: mkdtempSync(join(tmpdir(), 'buddy-time-')), now: () => ++stamp });
  const a = config.createBot({ name: '甲' });
  const b = config.createBot({ name: '乙' });
  const other = config.listProfiles(a.id)[0];
  const p = config.createProfile(a.id, { name: '晚间共读', data: {
    daily: { enabled: false, time: '23:30', peers: ['G1'], minMessages: 32 },
  } });
  const daily = createDailyService({ config, flow: { peers: () => [] } });
  const plan = daily.listPlans(a.id).items.find(item => item.profileId === p.id);
  const expected = { botId: a.id, updatedAt: plan.updatedAt, dailyTime: plan.time };
  const patch = { data: { daily: { time: '21:10' } } };
  const stale = { code: 'profile_changed' };
  assert.throws(() => config.updateProfile(p.id, patch, { ...expected, botId: b.id }), stale);
  assert.throws(() => config.updateProfile(p.id, patch, { ...expected, dailyTime: '22:00' }), stale);
  const saved = config.updateProfile(p.id, patch, expected);
  assert.deepEqual(saved.data, { ...p.data, daily: { ...p.data.daily, time: '21:10' } });
  const changed = config.updateProfile(p.id, { name: '新档名' });
  assert.throws(() => config.updateProfile(p.id, patch, { ...expected, updatedAt: saved.updatedAt, dailyTime: '21:10' }), stale);
  assert.deepEqual(config.getProfile(p.id), changed);
  assert.deepEqual(config.getProfile(other.id), other);
});
