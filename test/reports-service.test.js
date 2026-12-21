/**
 * reports-service —— 定时触发 / 主动投递 / 幂等。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeDb, migrate, openDb } from '../lib/core/db.js';
import { createReportStore } from '../lib/core/reports/store.js';
import { createDailyService, normalizePeer, parseTimeOfDay, plannedMood } from '../lib/reports/service.js';
import { localDay } from '../lib/reports/daily.js';

const goodJson = JSON.stringify({
  title: '今天的群', lead: '聊吃的',
  topics: [{ title: '吃啥', summary: '从火锅到寿司', quotes: [{ name: '甲', text: '今天吃啥' }] }],
  quotes: [],
});

function dayMessages(day, count = 25) {
  const base = new Date(day + 'T10:00:00').getTime();
  return Array.from({ length: count }, (_, i) => ({
    senderId: 'U' + (i % 3), senderName: '甲' + (i % 3),
    content: '消息' + i, createdAt: base + i * 60 * 1000,
  }));
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-svc-'));
  const db = openDb(path.join(dir, 'test.db'));
  migrate(db);
  t.after(() => closeDb(db));
  return createReportStore({ db });
}

test('plannedMood：auto 不强制 / random 随机 / fixed 校验', () => {
  const visualConfig = { moods: [{ id: 'lively' }, { id: 'calm' }, { id: 'night' }] };
  assert.equal(plannedMood({ daily: { visualMode: 'auto' } }, visualConfig), '');
  assert.equal(plannedMood({}, visualConfig), '');
  assert.equal(plannedMood({ daily: { visualMode: 'fixed', visualMood: 'night' } }, visualConfig), 'night');
  assert.equal(plannedMood({ daily: { visualMode: 'fixed', visualMood: 'nope' } }, visualConfig), '');
  assert.equal(plannedMood({ daily: { visualMode: 'fixed', visualMood: '' } }, visualConfig), '');
  const random = plannedMood({ daily: { visualMode: 'random' } }, visualConfig);
  assert.ok(['lively', 'calm', 'night'].includes(random));
  // 没有声明插画槽的模板：无论什么模式都不强制
  assert.equal(plannedMood({ daily: { visualMode: 'random' } }, null), '');
  assert.equal(plannedMood({ daily: { visualMode: 'fixed', visualMood: 'night' } }, { moods: [] }), '');
});

test('parseTimeOfDay / normalizePeer', () => {
  assert.equal(parseTimeOfDay('23:30'), (23 * 60 + 30) * 60 * 1000);
  assert.equal(parseTimeOfDay('9:05'), (9 * 60 + 5) * 60 * 1000);
  assert.equal(parseTimeOfDay('24:00'), null);
  assert.equal(parseTimeOfDay('abc'), null);
  assert.equal(normalizePeer('ABC'), 'group:ABC');
  assert.equal(normalizePeer('group:ABC'), 'group:ABC');
  assert.equal(normalizePeer(''), '');
});

test('tick：到点生成并主动投递；第二次 tick 不重复', async (t) => {
  const reports = setup(t);
  const day = localDay();
  const sent = [];
  let llmCalls = 0;
  const service = createDailyService({
    config: {
      listBots: () => [{ id: 'b1', enabled: true }],
      getEffectiveSettings: () => ({
        daily: { enabled: true, time: '23:30', catchUp: true, delivery: 'proactive', minMessages: 20, maxMessages: 300, peers: [] },
        relation: { enabled: false },
      }),
    },
    flow: { peers: () => [{ peer: 'group:G1', last: Date.now() }], list: () => dayMessages(day) },
    reports,
    oneShot: { generate: async () => { llmCalls += 1; return { ok: true, text: goodJson }; } },
    members: {},
    host: {
      runtimeOf: () => ({
        transport: { messageSender: { sendProactive: async (target, text) => { sent.push({ target, text }); return { ok: true }; } } },
      }),
    },
    logger: { info: () => {}, warn: () => {} },
    now: () => new Date(day + 'T23:31:00').getTime(),
  });
  await service.tick();
  const saved = reports.get({ botId: 'b1', peer: 'group:G1', day });
  assert.equal(saved.status, 'done');
  assert.equal(saved.delivered, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].target.targetId, 'G1');
  assert.match(sent[0].text, /群日报/);

  await service.tick();
  assert.equal(sent.length, 1, '同一天不应重复投递');
  assert.equal(llmCalls, 1);
});

test('tick：delivery=off 时 done 未投递也算完成，不重复生成', async (t) => {
  const reports = setup(t);
  const day = localDay();
  reports.save({ botId: 'b1', peer: 'group:G1', day, status: 'done', delivered: false, payload: { report: { title: '保留' } }, text: 'x' });
  let calls = 0;
  const service = createDailyService({
    config: {
      listBots: () => [{ id: 'b1', enabled: true }],
      getEffectiveSettings: () => ({
        daily: { enabled: true, time: '23:30', delivery: 'off', minMessages: 1 },
        relation: { enabled: false },
      }),
    },
    flow: { peers: () => [{ peer: 'group:G1' }], list: () => dayMessages(day) },
    reports,
    oneShot: { generate: async () => { calls += 1; return { ok: true, text: goodJson }; } },
    members: {},
    host: { runtimeOf: () => ({ transport: {} }) },
    logger: { info: () => {}, warn: () => {} },
    now: () => new Date(day + 'T23:31:00').getTime(),
  });
  await service.tick();
  assert.equal(calls, 0, 'delivery=off 时不应为了投递反复重跑模型');
});

test('tick：已生成但未投递的日报会补生成并补投', async (t) => {
  const reports = setup(t);
  const day = localDay();
  reports.save({
    botId: 'b1', peer: 'group:G1', day, status: 'done', delivered: false,
    payload: { version: 1, day, report: { title: '午间预览' } }, text: '旧文本',
  });
  const sentImages = [];
  const service = createDailyService({
    config: {
      listBots: () => [{ id: 'b1', enabled: true }],
      getEffectiveSettings: () => ({
        daily: { enabled: true, time: '23:30', delivery: 'proactive', minMessages: 1, template: 'journal' },
        relation: { enabled: false },
      }),
    },
    flow: { peers: () => [{ peer: 'group:G1' }], list: () => dayMessages(day) },
    reports,
    oneShot: { generate: async () => ({ ok: true, text: goodJson }) },
    members: {},
    host: {
      runtimeOf: () => ({
        transport: {
          messageSender: { sendProactive: async () => ({ ok: true }) },
          mediaSender: { sendImage: async (target, file) => { sentImages.push(file); return { ok: true }; } },
        },
      }),
    },
    dataDir: '/tmp/qqbot-report-cards-test',
    render: async ({ outPath }) => ({ ok: true, path: outPath }),
    logger: { info: () => {}, warn: () => {} },
    now: () => new Date(day + 'T23:31:00').getTime(),
  });
  await service.tick();
  const row = reports.get({ botId: 'b1', peer: 'group:G1', day });
  assert.equal(row.status, 'done');
  assert.equal(row.delivered, true, '未投递的报告应在补跑时投递');
  assert.equal(sentImages.length, 1);
  assert.notEqual(row.payload.report.title, '午间预览', '应重新生成而不是复用午间预览');
});

test('tick：delivery=off 只生成不发送', async (t) => {
  const reports = setup(t);
  const day = localDay();
  const sent = [];
  const service = createDailyService({
    config: {
      listBots: () => [{ id: 'b1', enabled: true }],
      getEffectiveSettings: () => ({
        daily: { enabled: true, time: '23:30', delivery: 'off', minMessages: 20, maxMessages: 300, peers: ['group:G1'] },
        relation: { enabled: false },
      }),
    },
    flow: { peers: () => [{ peer: 'group:G1', last: Date.now() }], list: () => dayMessages(day) },
    reports,
    oneShot: { generate: async () => ({ ok: true, text: goodJson }) },
    members: {},
    host: { runtimeOf: () => ({ transport: { messageSender: { sendProactive: async (target, text) => { sent.push(text); return { ok: true }; } } } }) },
    logger: { info: () => {}, warn: () => {} },
    now: () => new Date(day + 'T23:31:00').getTime(),
  });
  await service.tick();
  assert.equal(reports.get({ botId: 'b1', peer: 'group:G1', day }).status, 'done');
  assert.equal(sent.length, 0);
});

test('generateNow：渲染卡片并优先发图，imagePath 写回报告', async (t) => {
  const reports = setup(t);
  const day = localDay();
  const sentImages = [];
  const sentTexts = [];
  const service = createDailyService({
    config: {
      listBots: () => [],
      getEffectiveSettings: () => ({
        daily: { template: 'journal', minMessages: 1 },
        relation: { enabled: false },
      }),
    },
    flow: { peers: () => [], list: () => dayMessages(day) },
    reports,
    oneShot: { generate: async () => ({ ok: true, text: goodJson }) },
    members: {},
    host: {
      runtimeOf: () => ({
        transport: {
          messageSender: { sendProactive: async (target, text) => { sentTexts.push(text); return { ok: true }; } },
          mediaSender: { sendImage: async (target, source) => { sentImages.push({ target, source }); return { ok: true }; } },
        },
      }),
    },
    dataDir: '/tmp/qqbot-report-cards-test',
    render: async ({ outPath }) => ({ ok: true, path: outPath }),
    logger: { info: () => {}, warn: () => {} },
    now: () => new Date(day + 'T23:00:00').getTime(),
  });
  const res = await service.generateNow({ botId: 'b1', peer: 'group:G1', send: true, force: true });
  assert.equal(res.ok, true);
  assert.equal(sentImages.length, 1, '有卡片时应发图而不是长文本');
  assert.equal(sentTexts.length, 0);
  assert.match(sentImages[0].source.localPath, /reports\/[a-f0-9]{64}\/group-G1-\d{4}-\d{2}-\d{2}\.jpg$/);
  assert.equal(reports.get({ botId: 'b1', peer: 'group:G1', day }).imagePath, sentImages[0].source.localPath);
});

test('tick：daily.peers 过滤 + 未到点不触发', async (t) => {
  const reports = setup(t);
  const day = localDay();
  const service = createDailyService({
    config: {
      listBots: () => [{ id: 'b1', enabled: true }],
      getEffectiveSettings: (_botId, peer) => ({
        daily: { enabled: true, time: '23:30', delivery: 'off', minMessages: 1, peers: [peer === 'group:G1' ? 'group:G1' : 'group:OTHER'] },
        relation: { enabled: false },
      }),
    },
    flow: {
      peers: () => [{ peer: 'group:G1' }, { peer: 'group:G2' }],
      list: ({ peer }) => (peer === 'group:G1' ? dayMessages(day) : dayMessages(day)),
    },
    reports,
    oneShot: { generate: async () => ({ ok: true, text: goodJson }) },
    members: {},
    host: { runtimeOf: () => null },
    logger: { info: () => {}, warn: () => {} },
    now: () => new Date(day + 'T22:00:00').getTime(),
  });
  await service.tick();
  assert.equal(reports.get({ botId: 'b1', peer: 'group:G1', day }), null, '未到点不应生成');
});

test('群日报图片或文本送达未知时保留报告，重建调度服务也不自动补投', async t => {
  const reports = setup(t);
  const day = localDay();
  const calls = [];
  const transport = {
    mediaSender: { async sendImage(target) {
      calls.push('image-' + target.targetId);
      if (target.targetId === 'G1') throw Object.assign(new Error('private-id'), { deliveryUnknown: true });
      return { ok: false, code: 'invalid-image' };
    } },
    messageSender: { async sendProactive(target) {
      calls.push('text-' + target.targetId);
      return { ok: false, code: 'UNKNOWN_DELIVERY' };
    } },
  };
  const create = () => createDailyService({
    config: {
      listBots: () => [{ id: 'b1', enabled: true }],
      getEffectiveSettings: () => ({
        daily: { enabled: true, time: '23:30', delivery: 'proactive', minMessages: 1 },
      }),
    },
    flow: { peers: () => [{ peer: 'group:G1' }, { peer: 'group:G2' }], list: () => dayMessages(day) },
    reports,
    oneShot: { generate: async () => { calls.push('generate'); return { ok: true, text: goodJson }; } },
    host: { runtimeOf: () => ({ transport }) },
    dataDir: '/tmp/qqbot-report-cards-test',
    render: async ({ outPath }) => ({ ok: true, path: outPath }),
    logger: { info() {}, warn() {} },
    now: () => new Date(day + 'T23:31:00').getTime(),
  });
  await create().tick();
  for (const peer of ['group:G1', 'group:G2']) {
    const row = reports.get({ botId: 'b1', peer, day });
    assert.equal(row.status, 'done');
    assert.equal(row.delivered, false);
    assert.match(row.error, /^UNKNOWN_DELIVERY/);
    assert.doesNotMatch(row.error, /private-id/);
  }
  await create().tick();
  assert.deepEqual(calls.sort(), ['generate', 'generate', 'image-G1', 'image-G2', 'text-G2']);
});

test('同群同日的两个 Bot 独立保存日报图片，后生成的卡片不能覆盖前一张', async t => {
  const reports = setup(t);
  const day = localDay();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-plan-images-'));
  let marker = '';
  const service = createDailyService({
    dataDir, reports,
    config: { getEffectiveSettings: () => ({ daily: { template: 'journal', minMessages: 1 }, relation: { enabled: false } }) },
    flow: { list: () => dayMessages(day) },
    oneShot: { generate: async () => ({ ok: true, text: goodJson }) },
    render: async ({ outPath }) => {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, marker);
      return { ok: true, path: outPath };
    },
  });
  const paths = [];
  for (const botId of ['first', 'second']) {
    marker = botId;
    const key = { botId, peer: 'group:shared', day };
    assert.ok((await service.generateNow(key)).ok);
    paths.push(reports.get(key).imagePath);
  }
  assert.notEqual(paths[0], paths[1]);
  assert.deepEqual(paths.map(file => fs.readFileSync(file, 'utf8')), ['first', 'second']);
});

function raceRig(t, { reports = setup(t), send, generate, profileId = 'p1' } = {}) {
  const day = localDay();
  const key = { botId: 'b1', peer: 'group:G1', day };
  const calls = [];
  const daily = { enabled: true, time: '23:30', delivery: 'proactive', minMessages: 1, template: 'off' };
  const service = createDailyService({
    config: {
      resolveProfile: () => ({ profile: { id: profileId } }),
      listBots: () => [{ id: 'b1', enabled: true }],
      getEffectiveSettings: () => ({ daily }),
    },
    flow: { peers: () => [{ peer: key.peer }], list: () => dayMessages(day) },
    reports,
    oneShot: { async generate() { calls.push('generate'); await generate?.(); return { ok: true, text: goodJson }; } },
    host: { runtimeOf: () => ({ transport: { messageSender: {
      async sendProactive() { calls.push('send'); return send ? send() : { ok: true }; },
    } } }) },
    logger: { info() {}, warn() {} },
    now: () => new Date(day + 'T23:31:00').getTime(),
  });
  return { calls, daily, service, reports, key };
}

for (const first of ['manual', 'scheduled']) test('日报互斥：' + first + ' 先到，发送结束前同键不二次生成', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { calls, service, key, reports } = raceRig(t, { send: () => { entered.resolve(); return release.promise; } });
  const manual = () => service.generateNow({ botId: key.botId, peer: 'G1', send: true });
  const active = first === 'manual' ? manual() : service.tick();
  await entered.promise;
  const other = first === 'manual' ? service.tick() : manual();
  await new Promise(resolve => setImmediate(resolve));
  release.resolve({ ok: true });
  const [, second] = await Promise.all([active, other]);
  assert.deepEqual(calls, ['generate', 'send']);
  if (first === 'scheduled') assert.equal(second.reason, 'busy');
  await service.tick();
  assert.equal(reports.get(key).delivered, true);
  assert.deepEqual(calls, ['generate', 'send']);
});

test('日报互斥：未知投递不被手动重生成覆盖，重启仍不能自动重发', async t => {
  const { service, reports, key, calls } = raceRig(t, { send: () => ({ ok: false, deliveryUnknown: true }) });
  await service.tick();
  const before = reports.get(key);
  const result = await service.generateNow({ ...key, force: true });
  assert.equal(result.reason, 'delivery-unknown');
  assert.deepEqual(reports.get(key), before);
  const next = raceRig(t, { reports });
  await next.service.tick();
  assert.deepEqual(next.calls, []);
  assert.deepEqual(calls, ['generate', 'send']);
});

test('日报互斥：主动投递后仅重生成，跨重启也不再自动投递同一业务日', async t => {
  const { service, key, reports } = raceRig(t);
  assert.equal((await service.generateNow({ ...key, send: true })).delivered, true);
  const preview = await service.generateNow(key);
  assert.equal(preview.delivered, false);
  assert.equal(preview.report.delivered, false);
  const next = raceRig(t, { reports });
  await next.service.tick();
  assert.deepEqual(next.calls, []);
});

test('日报互斥：生成期间计划关闭，拦截主动发送，历史记录不含正文', async t => {
  const gate = Promise.withResolvers();
  const { service, reports, calls, daily } = raceRig(t, { generate: () => gate.promise });
  const run = service.tick();
  await t.waitFor(() => assert.equal(calls.length, 1));
  daily.enabled = false;
  gate.resolve();
  await run;
  assert.deepEqual(calls, ['generate']);
  const [entry] = reports.listRuns({ botId: 'b1' });
  assert.equal(entry.outcome, 'skipped');
  assert.equal(entry.reason, 'plan-changed');
  assert.doesNotMatch(JSON.stringify(entry), /火锅|寿司/);
});

test('日报互斥：明确投递失败后重建服务直接复用成品，按机器人保留独立流水', async t => {
  const { service, key, reports } = raceRig(t, { send: () => ({ ok: false, code: 'invalid-message' }) });
  await service.tick();
  const next = raceRig(t, { reports });
  await next.service.tick();
  assert.deepEqual(next.calls, ['send']);
  assert.equal(reports.get(key).error, '');
  const runs = reports.listRuns({ botId: key.botId });
  assert.deepEqual(runs.map(r => [r.trigger, r.outcome, r.summary.generation]), [
    ['schedule', 'delivered', 'reused'], ['schedule', 'delivery-failed', 'generated'],
  ]);
  assert.deepEqual(reports.listRuns({ botId: 'other' }), []);
});

test('日报互斥：被动命令送出前持久化待核对，完成后不再自动发送', async t => {
  const { createCommandMiddleware } = await import('../lib/qq/commands.js');
  const { service, key, reports, calls } = raceRig(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sent = [];
  const middleware = createCommandMiddleware({
    botId: key.botId, daily: service, settings: { get: () => ({ admin: { enabled: false } }) },
    logger: { warn() {}, debug() {}, error() {} },
    getSender: () => ({ async sendMarkdown(target, text) {
      sent.push(text); entered.resolve(); await release.promise; return { ok: true };
    } }),
  });
  const handling = middleware({ message: { kind: 'group', groupOpenid: 'G1', senderId: 'user', content: '/daily' },
    replyTarget: { scope: 'group', targetId: 'G1', msgId: 'cmd' }, stop() {} }, () => assert.fail());
  await entered.promise;
  try {
    assert.match(reports.get(key).error, /^UNKNOWN_DELIVERY/);
    assert.equal((await service.generateNow(key)).reason, 'busy');
    const next = raceRig(t, { reports });
    await next.service.tick();
    assert.deepEqual(next.calls, []);
  } finally { release.resolve(); }
  await handling;
  await service.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(calls, ['generate']);
  assert.equal(reports.get(key).delivered, true);
  assert.equal(reports.get(key).error, '');
  assert.equal(reports.listRuns({ botId: key.botId })[0].trigger, 'command');
});

test('日报互斥：部分发送保留待核对，确认失败也不更新为成功', async t => {
  const { service, reports, key } = raceRig(t, { send: () => ({ ok: false, partsSent: 1 }) });
  await service.tick();
  assert.match(reports.get(key).error, /^UNKNOWN_DELIVERY/);
  assert.equal(reports.listRuns({ botId: key.botId })[0].outcome, 'delivery-unknown');
  const other = raceRig(t, { reports });
  await other.service.tick();
  assert.deepEqual(other.calls, []);
});

test('日报互斥：发送后落库异常，释放运行锁但保留待核对状态', async t => {
  const { service, reports, key, calls } = raceRig(t);
  reports.markDelivered = () => { throw Error('fixture write failure'); };
  await assert.rejects(service.generateNow({ ...key, send: true }), /fixture write failure/);
  assert.equal((await service.generateNow(key)).reason, 'delivery-unknown');
  assert.deepEqual(calls, ['generate', 'send']);
  assert.equal(reports.get(key).delivered, false);
  assert.match(reports.get(key).error, /^UNKNOWN_DELIVERY/);
});

test('日报互斥：生成中改到稍后时间，旧计划不发送也不吞掉新时段', async t => {
  let first = true;
  const { service, daily, calls } = raceRig(t, { generate: () => { if (first) daily.time = '23:55'; first = false; } });
  await service.tick();
  assert.deepEqual(calls, ['generate']);
  daily.time = '23:31';
  await service.tick();
  assert.deepEqual(calls, ['generate', 'generate', 'send']);
});

test('日报跨连接：手动生成期间另一宿主不能生成或发送，释放后可再扫描', async t => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'daily-race-')), 'db');
  const connections = [openDb(file), openDb(file)];
  t.after(() => connections.forEach(closeDb));
  const gate = Promise.withResolvers();
  const a = raceRig(t, { reports: createReportStore({ db: connections[0] }), generate: () => gate.promise });
  const pending = a.service.generateNow(a.key);
  const b = raceRig(t, { reports: createReportStore({ db: connections[1] }) });
  try {
    await b.service.tick();
    assert.deepEqual(b.calls, []);
    assert.equal((await b.service.generateNow(b.key)).reason, 'busy');
  } finally {
    gate.resolve();
    await pending;
  }
  await b.service.tick();
  assert.deepEqual(b.calls, ['generate', 'send']);
  await a.service.tick();
  assert.deepEqual(a.calls, ['generate']);
});

for (const phase of ['generate', 'send']) test('日报跨连接：进程在 ' + phase + ' 中退出，恢复一次流水', async t => {
  const { spawnSync } = await import('node:child_process');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'daily-exit-')), 'db');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openDb } from '${new URL('../lib/core/db.js', import.meta.url)}';
    import { createReportStore } from '${new URL('../lib/core/reports/store.js', import.meta.url)}';
    import { createDailyService } from '${new URL('../lib/reports/service.js', import.meta.url)}';
    import { localDay } from '${new URL('../lib/reports/daily.js', import.meta.url)}';
    const goodJson = ${JSON.stringify(goodJson)};
    ${dayMessages}
    ${raceRig}
    const reports = createReportStore({ db: openDb(process.argv[1]) });
    const rig = raceRig(null, { reports, ${phase}: () => process.exit(77) });
    await rig.service.tick();
  `, file], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 77, child.stderr);
  const db = openDb(file);
  t.after(() => closeDb(db));
  const reports = createReportStore({ db });
  const rig = raceRig(t, { reports });
  await rig.service.tick();
  await raceRig(t, { reports }).service.tick();
  const runs = reports.listRuns({ botId: rig.key.botId });
  const recovered = runs.filter(r => r.reason === 'process-exited');
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].outcome, phase === 'send' ? 'delivery-unknown' : 'interrupted');
  assert.deepEqual(rig.calls, phase === 'send' ? [] : ['generate', 'send']);
  if (phase === 'send') assert.match(reports.get(rig.key).error, /^UNKNOWN_DELIVERY/);
});

test('日报核对：发送中不可修改，确认未收到后重启和仅生成都不补投', async t => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const { service, reports, key } = raceRig(t, { send() { entered.resolve(); return gate.promise; } });
  const pending = service.tick();
  await entered.promise;
  try {
    assert.deepEqual(reports.listPending(key.botId), []);
    assert.equal(reports.review({ ...key, ...reports.get(key), decision: 'received' }), false);
  } finally {
    gate.resolve({ ok: false, deliveryUnknown: true });
    await pending;
  }
  const [row] = reports.listPending(key.botId);
  assert.equal(reports.review({ ...key, ...row, decision: 'missing' }), true);
  assert.equal(reports.get(key).delivered, false);
  const next = raceRig(t, { reports });
  await next.service.tick();
  assert.deepEqual(next.calls, []);
  await next.service.generateNow(key);
  const last = raceRig(t, { reports });
  await last.service.tick();
  assert.deepEqual(last.calls, []);
  assert.equal(reports.get(key).payload.meta.previouslyDelivered, undefined);
});

test('日报回执：SDK 图片只有上传结果时主动与被动均暂停，不能降级正文', async () => {
  const { handleCommand } = await import('../lib/qq/commands.js');
  let texts = 0;
  const mediaSender = { async sendImage() { return { upload: {}, message: undefined }; } };
  const transport = { mediaSender, messageSender: { async sendProactive() { texts++; return { ok: true }; } } };
  const service = createDailyService({ host: { runtimeOf: () => ({ transport }) } });
  const message = { botId: 'b', peer: 'group:G', text: 'report', imagePath: 'fixture.jpg' };
  const proactive = await service.deliver(message);
  const passive = await handleCommand({
    name: 'daily', ctx: { replyTarget: { scope: 'group', targetId: 'G' } }, scope: 'group', peerId: 'G', botId: 'b',
    daily: { async generateNow() { return { ok: true, ...message }; } }, getMediaSender: () => mediaSender,
    replyDailyText: () => { texts++; return { ok: true }; },
  });
  assert.deepEqual([proactive.deliveryUnknown, /可能已送达/.test(passive), texts], [true, true, 0]);
  mediaSender.sendImage = async () => ({ upload: {}, message: { id: 'receipt' } });
  assert.equal((await service.deliver(message)).ok, true);
});

test('日报回执：主动文本无返回值时重启不重发', async t => {
  const { service, reports, key } = raceRig(t, { send: () => undefined });
  await service.tick();
  const next = raceRig(t, { reports });
  await next.service.tick();
  assert.deepEqual(next.calls, []);
  assert.match(reports.get(key).error, /^UNKNOWN_DELIVERY/);
});

test('日报跨配置档：明确失败后改绑定，不能直接发送旧档成品', async t => {
  const first = raceRig(t, { send: () => ({ ok: false, code: 'invalid-message' }) });
  await first.service.tick();
  const next = raceRig(t, { reports: first.reports, profileId: 'p2' });
  await next.service.tick();
  assert.deepEqual(next.calls, ['generate', 'send']);
  assert.equal(first.reports.get(first.key).payload.meta.profileId, 'p2');
});

for (const [parseStage, text] of [
  ['extract-json', '{"title":"PRIVATE'], ['sanitize-empty', '{"quotes":[{"text":"PRIVATE"}]}'],
]) test('R4.3 日报失败告警和任务流水只保留安全诊断 · ' + parseStage, async t => {
  const reports = setup(t);
  const day = localDay();
  const log = [];
  const model = { provider: 'fixture', model: 'flash' };
  const service = createDailyService({
    config: { getEffectiveSettings: () => ({ model, daily: { logRuns: false, template: 'off' } }) },
    flow: { list: () => dayMessages(day) }, reports,
    oneShot: { generate: async () => ({ ok: true, text, stopReason: 'length',
      usage: { outputTokens: 31, reasoningTokens: 17, private: 'PRIVATE' } }) },
    logger: { warn: line => log.push(line) },
  });
  const result = await service.generateNow({ botId: 'b1', peer: 'group:G1', day });
  assert.equal(result.reason, 'bad-output');
  const [entry] = reports.listRuns({ botId: 'b1' });
  assert.equal(entry.reason, 'bad-output');
  const expected = { route: model, tokenBudget: 8192, attempts: 2, retriedBudget: true,
    stopReason: 'length', usage: { outputTokens: 31, reasoningTokens: 17 }, parseStage, outputChars: text.length };
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(entry.summary[key], value, key);
  assert.ok(log.some(line => line.includes('bad-output') && line.includes(parseStage)));
  assert.doesNotMatch(JSON.stringify([entry, log, result]), /PRIVATE/);
});
