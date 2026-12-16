import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installSessionCare, maintaining, sessionCare } from '../lib/host/session-care.js';
import { createReplyRoutes } from '../lib/core/reply-routes.js';
import { createOutboundHandler } from '../lib/qq/outbound.js';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-care-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const peer = 'group:other';
  const file = join(dir, 'session.jsonl');
  writeFileSync(file, 'sample');
  const call = { type: 'tool/call', seq: 0, data: { turn: 2, step: 3, callId: 'a', name: 'chat_history_search' } };
  const message = { role: 'tool', source: { callId: 'a' }, toolCallId: 'a', content: [{ type: 'text', text: 'private' + String.fromCharCode(0xd83c) }] };
  const output = { type: 'tool/result', seq: 1, data: { turn: 2, step: 3, message }, surfaceOp: 'append' };
  const events = [call, output];
  const writes = [];
  const session = { header: { id: 'qqbot-0000000000000000' }, get seq() { return events.length; },
    readEvents: async () => events, surface: { nodes: [1], contentGeneration: 0 },
    deriveEventMessage: e => e.data.message, append: batch => writes.push(batch) };
  const agent = { session, status: 'idle' };
  const record = { sessionId: session.header.id, peer, agent };
  let preStep;
  const ctx = { tokenMeter: { estimateMessage: () => 5 }, sessions: { flush: async () => true },
    on(name, fn) { assert.equal(name, 'agent/pre-step'); preStep = fn; },
    sessionPersistence: { stat: async () => ({ header: session.header, sizeBytes: 6, revision: 'one', location: { kind: 'jsonl', path: file } }) } };
  const commands = { find: () => ({ definitionId: '@deepseek-ai/dsh-command-compact' }), execute: async () => ({ result: { kind: 'success' } }) };
  const instance = { id: 'a', sessions: new Map([[peer, record]]), promptRefs: new Map([[peer, { agentCtx: { commands } }]]) };
  const host = instance.host = { ctx, runtimeOf: () => instance, findSession: () => ({ runtime: instance, peer }),
    runtime: { paths: { dataDir: dir }, config: { audit() {} } } };
  installSessionCare(host);
  const { id } = (await sessionCare(instance, { action: 'list' })).sessions[0];
  const inspect = () => sessionCare(instance, { action: 'inspect', id });
  const run = async action => sessionCare(instance, { action, id, revision: (await inspect()).revision });
  const step = (target = agent) => preStep({ agent: target, signal: { aborted: false } }, () => 'next');
  return { instance, id, run, inspect, step, writes, record, session, events, call, output, ctx, commands };
}

test('只修复仍可见且配对明确的历史检索结果', async t => {
  const { inspect, call, output, session } = await fixture(t);
  assert.equal((await inspect()).canRepair, true);
  call.data.step++;
  assert.equal((await inspect()).blocked, 1);
  call.data.step--;
  call.data.name = 'unrelated';
  assert.equal((await inspect()).canRepair, false);
  call.data.name = 'chat_history_recent';
  output.surfaceOp = { op: 'replace' };
  assert.equal((await inspect()).blocked, 1);
  session.surface.nodes = [];
  assert.equal((await inspect()).damaged, 0);
});

test('备份失败、会话忙碌或预览过期时不写入', async t => {
  const { record, ctx, run, step, writes } = await fixture(t);
  record.agent.status = 'running';
  assert.equal((await run('repair')).error, 'unavailable');
  record.agent.status = 'idle';
  ctx.sessions.flush = async () => false;
  assert.equal((await run('repair')).result, 'backupFailed');
  assert.equal(await step(), 'next');
  assert.deepEqual(writes, []);
});

test('修复计划只执行一次，其他 Agent 不消耗计划，保持调用关系和正文', async t => {
  const { run, step, writes, record } = await fixture(t);
  assert.equal((await run('repair')).result, 'pending');
  await step({ session: record.agent.session });
  assert.ok(maintaining(record));
  assert.equal(writes.length, 0);
  await step();
  await step();
  assert.equal(writes.length, 1);
  const [price, change] = writes[0];
  assert.equal(price[0], 'compaction/prune');
  assert.equal(change[1].message.toolCallId, 'a');
  assert.equal(change[1].message.content[0].text, 'private�');
  assert.deepEqual(change[2].sourceEventSeqs, [1]);
});

test('等待时历史变化或计划过期，不再写入', async t => {
  const { run, session, inspect, step, writes } = await fixture(t);
  await run('repair');
  session.surface.contentGeneration++;
  await step();
  assert.equal((await inspect()).result, 'changed');
  await run('repair');
  const { until } = await inspect();
  t.mock.method(Date, 'now', () => until + 1);
  await step();
  assert.equal((await inspect()).result, 'expired');
  assert.deepEqual(writes, []);
});

test('原生压缩空结果、缺容量与失败单独展示，隔离日志正文和同名命令', async t => {
  const { output, inspect, run, events, commands } = await fixture(t);
  output.data.message.content[0].text = 'valid';
  assert.equal((await run('compact')).result, 'empty');
  events.push({ type: 'compaction/end', time: 42, data: { turn: 5, error: 'timeout: private-details', compactionId: 'id' } });
  commands.find = () => ({ definitionId: 'other' });
  const review = await inspect();
  assert.equal(review.window, null);
  assert.equal(review.estimated, null);
  assert.equal(review.canCompact, false);
  assert.equal(review.lastCompact.reason, '请求超时');
  assert.doesNotMatch(JSON.stringify(review), /private-details/);
});

test('压缩替换不占用 QQ 回复目标，其他真实输入仍拦截混合投递', async () => {
  const record = { replyRoutes: createReplyRoutes() };
  const sent = [];
  const handle = createOutboundHandler({ manager: { findBySessionId: () => record }, stats: {},
    getBot: () => ({ async sendMarkdown(target, text) { sent.push([target.msgId, text]); return { id: 'receipt' }; } }) });
  for (const turn of [1, 2, 3]) {
    const send = (type, data, surfaceOp) => handle({ id: 'session' }, { type, data, surfaceOp });
    record.replyRoutes.register('qq', { targetId: 'group', msgId: turn });
    send('turn/start', { turn });
    send('user/message', { source: { kind: 'compact-checkpoint', compactionId: 'c' } }, turn === 3 ? 'append' : { op: 'replace' });
    send('step/start', { turn });
    if (turn === 2) send('user/message', { id: 'web', source: { kind: 'user' } });
    send('user/message', { id: 'qq', source: { kind: 'user' } });
    send('assistant/message', { turn, message: { content: [{ type: 'text', text: 'ok' }] } });
    send('turn/end', { turn, reason: { kind: 'completed' } });
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(sent, [[1, 'ok']]);
});

test('健康总览只读，拒绝其他 Bot 的引用，保留原维护预览', async t => {
  const { instance, id, inspect, events, output, writes, session } = await fixture(t);
  const health = (ids = [id]) => sessionCare(instance, { action: 'health', ids });
  const { revision } = await inspect();
  assert.deepEqual(await health(['other']), { error: 'missing' });
  assert.deepEqual(await health(Array(11).fill(id)), { error: 'invalid' });
  const result = await health();
  assert.deepEqual(result.sessions[0].issues, ['damaged', 'unknown']);
  assert.doesNotMatch(JSON.stringify(result), /private|group:other|revision|backup/);
  assert.deepEqual(writes, []);
  assert.equal((await sessionCare(instance, { action: 'repair', id, revision })).result, 'pending');
  output.data.message.content[0].text = 'valid';
  events.push({ type: 'compaction/end', data: { error: 'timeout: private' } });
  assert.deepEqual((await health()).sessions[0].issues, ['failed', 'unknown']);
  session.readEvents = async () => { throw new Error('private'); };
  assert.deepEqual((await health()).sessions[0].issues, ['unavailable']);
});

test('触发点取比例与预留上限的较小值，缺失输出预算时不推断', async () => {
  const { pressureBudget } = await import('../lib/host/session-care.js');
  const cfg = { thresholdRatio: 0.8, retainRatio: 0.16, headroomTokens: 65536 };
  assert.deepEqual(pressureBudget(1048576, 8192, cfg), { threshold: 838860, retain: 166461 });
  assert.deepEqual(pressureBudget(128000, 0, cfg), { threshold: 62464, retain: 20480 });
  assert.deepEqual(pressureBudget(128000, 8192, { ...cfg, retainRatio: 0.6 }), { invalid: true });
  assert.deepEqual(pressureBudget(64000, 0, cfg), { invalid: true });
  assert.equal(pressureBudget(128000, undefined, cfg), null);
  assert.equal(pressureBudget(null, 0, cfg), null);
});

test('外部预设和未装配会话不认领配置档策略，未知预算仅按窗口提醒', async t => {
  const { instance, ctx, session, output, id, inspect } = await fixture(t);
  instance.readSettingsFor = () => ({ model: { preset: 'custom' }, compaction: { thresholdPercent: 60 } });
  ctx.agentPresets = { composedPreset: () => 'custom', serviceFor() { throw new Error('unexpected'); } };
  ctx.tokenMeter.measure = () => ({ totalTokens: 800 });
  session.requestContext = () => ({ provider: 'local', model: 'test', contextWindow: 1000 });
  output.data.message.content[0].text = 'ok';
  const row = (await sessionCare(instance, { action: 'health', ids: [id] })).sessions[0];
  assert.deepEqual(row.issues, ['high']);
  assert.deepEqual(row.policy, { source: 'external', active: null, configured: null, override: true, pending: false, budget: null });
  ctx.agentPresets.composedPreset = () => undefined;
  assert.equal((await inspect()).policy.source, 'unknown');
});
