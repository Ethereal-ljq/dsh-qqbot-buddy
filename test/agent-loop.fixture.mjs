// 由 verify-agent-loop.mjs 暂存到无凭据的临时 Web profile，使用真实 Agent Loop。
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync, writeFileSync, writeSync } from 'node:fs';
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import { getRuntime } from 'dsh-qqbot-buddy';
import { createOutboundHandler } from './node_modules/dsh-qqbot-buddy/lib/qq/outbound.js';
import { createSessionAdapter } from './node_modules/dsh-qqbot-buddy/lib/qq/session-adapter.js';
import { createQqDiagnostics } from './node_modules/dsh-qqbot-buddy/lib/qq/diagnostics.js';

export const name = 'buddy-loop-probe';
export const inject = ['llm', 'agents'];

class LocalModel extends LlmAdapter {
  calls = 0;
  async resolveModel(provider, model, signal) {
    const info = await super.resolveModel(provider, model, signal);
    return this.visual ? {...info,inputModalities:['text','image']} : info;
  }
  pauseNext() {
    const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    this.gate = gate;
    return gate;
  }

  async *stream(request) {
    this.latestEffort = request.reasoningEffort;
    const n = ++this.calls;
    if (this.script) {
      yield* this.script(request);
      return;
    }
    const { signal } = request;
    const gate = this.gate;
    this.gate = null;
    yield { type: 'text-delta', index: 0, text: 'response-' + n };
    if (gate) {
      gate.entered.resolve();
      await gate.release.promise;
      signal?.throwIfAborted();
    }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

const peer = 'group:fixture';
const message = kind => createUserMessage({ content: [{ type: 'text', text: kind }], source: { kind } });
async function qq(instance, msgId) {
  const result = await instance.followup(peer, {
    text: msgId, replyTarget: { scope: 'group', targetId: 'fixture', msgId },
  });
  assert.equal(result.ok, true, result.error);
}

function setup(name) {
  const { host, config } = getRuntime();
  const bot = config.createBot({ name, appId: '', appSecret: '', enabled: false });
  return attach(host, bot.id);
}

function attach(host, id) {
  const instance = host.ensureRuntime(id);
  const stats = {};
  const diagnostics = createQqDiagnostics(stats);
  diagnostics.reset(true);
  const sent = [];
  const fake = { async sendMarkdown(target, text) {
    sent.push([target.msgId, text]);
    return { id: 'fixture-receipt-' + sent.length };
  } };
  host.ctx.on('session/event', createOutboundHandler({
    manager: createSessionAdapter({ botRuntime: instance }), getBot: () => fake, stats, diagnostics,
  }));
  return { instance, stats, diagnostics, sent };
}

async function archiveBeforeStep(ctx, instance, model, sent) {
  const registry = ctx.get('workspaceRegistry');
  const { sessionId, agent, replyRoutes } = await instance.getOrCreate(peer);
  const callsBefore = model.calls;
  const sentBefore = sent.length;
  const endings = [];
  const off = ctx.on('session/event', (session, event) => {
    if (session.header.id === sessionId && event.type === 'turn/end') endings.push(event.data.reason.kind);
  });
  // 维护期的 followup 已持久化，但直到任务释放才会唤醒驱动。
  const release = Promise.withResolvers();
  const task = agent.runMaintenance(() => release.promise);
  try {
    await qq(instance, 'before-archive');
    assert.equal(agent.inbox.nextTurn.length, 1);
    await registry.archiveSession(sessionId);
  } finally {
    release.resolve();
    await task;
  }
  await instance.whenIdle(peer);
  off();
  assert.deepEqual(endings, ['blocked']);
  assert.equal(agent.inbox.nextTurn.length, 0);
  assert.equal(replyRoutes.target(), null);
  await assert.rejects(qq(instance, 'archived'), { code: 'session_archived' });
  assert.equal(model.calls, callsBefore);
  assert.deepEqual(sent.slice(sentBefore), [['before-archive', '⚠️ 当前会话已归档，请联系管理员在 DSH 中恢复会话后重试。']]);
  // 只有探针模拟管理员主动恢复。先让 Schedule 入箱，再检查正常 QQ 回复。
  await registry.unarchiveSession(sessionId);
  agent.followup(message('schedule'));
  await instance.whenIdle(peer);
  assert.equal(sent.length, sentBefore + 1);
  await qq(instance, 'after-archive');
  await instance.whenIdle(peer);
  assert.equal(model.calls, callsBefore + 2);
  assert.deepEqual(sent.slice(sentBefore + 1), [['after-archive', 'response-' + model.calls]]);
}

async function competingWriter(instance) {
  const record = await instance.getOrCreate(peer);
  record.lastActivity = 1;
  assert.equal(await instance.disposeIdleSessions(1), 1);
  const child = fork(new URL('./owner.mjs', import.meta.url), [record.sessionId], { silent: true });
  const exit = once(child, 'exit');
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  try {
    const ready = await Promise.race([once(child, 'message'), exit]);
    assert.equal(ready[0], 'locked', errors);
    await assert.rejects(instance.getOrCreate(peer), { name: 'SessionAlreadyOwnedError' });
    assert.equal(instance.sessions.has(peer), false);
  } finally {
    if (child.connected) child.disconnect();
    const [code] = await exit;
    assert.equal(code, 0, errors);
  }
  const recovered = await instance.getOrCreate(peer);
  assert.equal(recovered.sessionId, record.sessionId);
  assert.notEqual(recovered.agent, record.agent);
}

async function restartBuddy(instance, model) {
  const previous = getRuntime();
  const record = await instance.getOrCreate(peer);
  const dispose = previous.host.disposeAll;
  // 模拟网关慢关闭，检查 Cordis 是否等到旧资源释放才发布新实例。
  previous.host.disposeAll = async () => {
    await delay(120);
    await dispose();
  };
  await previous.host.ctx.fiber.restart();
  const next = getRuntime();
  assert.ok(next && next !== previous, '重载没有发布新运行态');
  assert.equal(previous.db.isOpen, false, '重载完成时旧数据库还未关闭');
  assert.equal(previous.host.sessionIndex.size, 0);
  assert.equal(instance.retired, true);
  const resumed = attach(next.host, instance.id);
  const fresh = await resumed.instance.getOrCreate(peer);
  assert.notEqual(fresh.agent, record.agent);
  assert.equal(fresh.sessionId, record.sessionId);
  const expected = model.calls + 1;
  await qq(resumed.instance, 'reload');
  await resumed.instance.whenIdle(peer);
  assert.equal(model.calls, expected);
  assert.deepEqual(resumed.sent, [['reload', 'response-' + expected]]);
  assert.equal(resumed.diagnostics.snapshot().context.steps.length, 1);
  return resumed;
}

// 第三步已经拿到声明。撤权后根注册表重新查找会拒绝旧调用。
async function toolTurn(ctx, model, { instance, diagnostics, sent }) {
  const { config, memory } = getRuntime();
  const profile = config.listProfiles(instance.id)[0];
  const update = tools => config.updateProfile(profile.id, { data: { tools } });
  update({ tiers: { memory_save: 'cold' } });
  const record = await instance.getOrCreate(peer);
  const before = diagnostics.snapshot().context;
  const sentBefore = sent.length;
  const requests = [];
  const results = [];
  const events = [];
  const off = ctx.on('session/event', (session, event) => {
    if (session.header.id !== record.sessionId) return;
    if (event.type === 'tool/result') results.push(event.data);
    if (event.type === 'assistant/message' || event.type === 'turn/end') events.push(event);
  });
  const calls = [
    ['qqbot_enable', { tools: ['memory_save'] }],
    ['memory_save', { content: 'fixture: remember the blue notebook' }],
    ['memory_save', { content: 'forbidden: green umbrella' }],
  ];
  model.script = function* ({ tools, messages }) {
    const i = requests.length;
    requests.push({
      names: tools.map(t => t.name).sort(),
      results: messages.filter(m => m.role === 'tool').map(m => [m.toolCallId, Boolean(m.isError)]),
    });
    if (i === 2) update({ deny: ['memory_save'] });
    yield { type: 'text-delta', index: 0, text: calls[i] ? 'intermediate' : 'finished' };
    if (calls[i]) {
      const [name, args] = calls[i];
      yield { type: 'tool-call-delta', index: 1, id: 'call-' + i, name, argumentsDelta: JSON.stringify(args) };
    }
    yield { type: 'usage', usage: { inputTokens: 20 + i, outputTokens: 2, totalTokens: 22 + i } };
    yield { type: 'finish', reason: { kind: calls[i] ? 'tool-calls' : 'stop' } };
  };
  try {
    await qq(instance, 'tools');
    await instance.whenIdle(peer);
  } finally {
    off();
    model.script = null;
  }
  assert.equal(requests.length, 4);
  const base = requests[0].names;
  assert.ok(base.includes('qqbot_enable') && !base.includes('memory_save'));
  const activated = [...base, 'memory_save'].sort();
  assert.deepEqual(requests.map(r => r.names), [base, activated, activated, base]);
  const expected = [['call-0', false], ['call-1', false], ['call-2', true]];
  assert.deepEqual(requests.map(r => r.results), [[], expected.slice(0, 1), expected.slice(0, 2), expected]);
  assert.deepEqual(results.map(r => [r.message.toolCallId, Boolean(r.message.isError)]), expected);
  assert.equal(results[2].error?.code, 'UNKNOWN_TOOL');
  assert.deepEqual(memory.list({ botId: instance.id, peer }).map(m => m.text), [calls[1][1].content]);
  assert.deepEqual(sent.slice(sentBefore), [['tools', 'finished']]);
  const after = diagnostics.snapshot().context;
  const turns = after.turns.slice(before.turns.length);
  const steps = after.steps.slice(before.steps.length);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].route, 'qq');
  assert.equal(turns[0].delivery.kind, 'assistant');
  assert.equal(turns[0].delivery.receipts, 1);
  assert.ok(turns[0].delivery.finishedAt);
  assert.doesNotMatch(JSON.stringify(turns), /fixture-receipt/);
  assert.ok(steps.every(s => s.turn === turns[0].turn && s.qqTarget && s.outcome === 'completed'));
  assert.deepEqual(steps.map(s => s.usage.totalTokens), [22, 23, 24, 25]);
  assert.deepEqual(steps.map(s => s.tools?.names.slice().sort()), requests.map(r => r.names));
  assert.deepEqual(steps.map(s => s.tools.activation?.memory_save), [undefined, 'named', 'named', undefined]);
  assert.ok(steps.every(s => s.tools.activation?.qqbot_enable === 'entry'));
  assert.ok(steps.every(s => s.tools.levels?.qqbot_enable === 'L0'));
  assert.deepEqual(steps.map(s => s.tools.levels?.memory_save), [undefined, 'L3', 'L3', undefined]);
  assert.deepEqual(steps.map(s => s.calls.map(c => [c.name, c.status])), [
    [['qqbot_enable', 'ok']], [['memory_save', 'ok']], [['memory_save', 'unavailable']], [],
  ]);
  assert.doesNotMatch(JSON.stringify(steps), /blue notebook|green umbrella|call-[0-2]/);
  for (const event of events) diagnostics.observe(record, event);
  assert.deepEqual(diagnostics.snapshot().context, after, '重复的宿主事件不能增加用量');
  return { steps: steps.length, tokens: steps.reduce((sum, s) => sum + s.usage.totalTokens, 0), revoked: true };
}

const checkpoint = new URL('./checkpoint.json', import.meta.url);

async function resumeProcess(model) {
  const { id, sessionId, turn, damaged } = JSON.parse(readFileSync(checkpoint, 'utf8'));
  const { host, memory } = getRuntime();
  const isolated = host.ensureRuntime(damaged.id);
  await assert.rejects(isolated.getOrCreate(peer), { name: 'SessionPersistenceCorruptionError' });
  assert.equal(isolated.sessions.has(peer), false);
  const { instance, diagnostics, sent } = attach(host, id);
  const record = await instance.getOrCreate(peer);
  assert.equal(record.sessionId, sessionId);
  assert.equal(record.replyRoutes.target(), null);
  assert.equal(memory.list({ botId: id, peer }).length, 1);
  assert.ok(instance.settingsFor(peer).tools.deny.includes('memory_save'));
  record.agent.followup(message('schedule'));
  await instance.whenIdle(peer);
  assert.deepEqual(sent, []);
  await qq(instance, 'process-restarted');
  await instance.whenIdle(peer);
  assert.deepEqual(sent, [['process-restarted', 'response-2']]);
  const { turns, steps } = diagnostics.snapshot().context;
  assert.deepEqual(turns.map(t => t.turn), [turn + 1, turn + 2]);
  assert.deepEqual(steps.map(s => s.qqTarget), [false, true]);
  return { calls: model.calls, replies: sent.length, resumed: true, corruptionRejected: true };
}

async function noModel(model) {
  const { damaged } = JSON.parse(readFileSync(checkpoint, 'utf8'));
  const restored = await getRuntime().host.ensureRuntime(damaged.id).getOrCreate(peer);
  assert.equal(restored.sessionId, damaged.sessionId);
  assert.equal(restored.agent.model.current()?.provider, 'buddy-fixture');
  const { instance, diagnostics, sent } = setup('no-default');
  const record = await instance.getOrCreate(peer);
  assert.equal(record.agent.model.current(), undefined);
  await assert.rejects(qq(instance, 'missing-model'), { code: 'session_model_missing' });
  assert.equal(record.agent.inbox.nextTurn.length, 0);
  assert.equal(diagnostics.snapshot().context.turns.length, 0);
  // 宿主直接发起的输入没有 QQ 目标，失败时只记录回合，不计模型步骤。
  record.agent.followup(message('schedule'));
  await instance.whenIdle(peer);
  const { turns, steps } = diagnostics.snapshot().context;
  assert.equal(model.calls, 0);
  assert.equal(steps.length, 0);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].outcome, 'error');
  assert.equal(turns[0].route, 'unclaimed');
  assert.equal(turns[0].hasAssistant, false);
  assert.equal(record.replyRoutes.target(), null);
  assert.deepEqual(sent, []);
  // preStep 失败会把宿主输入退回收件箱。恢复后先消费原 Schedule，再响应新 QQ。
  assert.equal(record.agent.inbox.nextTurn.length, 1);
  record.agent.model.select({ provider: 'buddy-fixture', model: 'local' });
  await qq(instance, 'model-restored');
  await instance.whenIdle(peer);
  assert.equal(model.calls, 2);
  assert.deepEqual(diagnostics.snapshot().context.turns.map(t => t.route), ['unclaimed', 'unmatched', 'qq']);
  assert.deepEqual(sent, [['model-restored', 'response-2']]);
  return { missingCalls: 0, recoveredCalls: model.calls, replies: sent.length };
}

async function compactTurn(model) {
  const { instance, sent, diagnostics } = setup('compact');
  const { config } = getRuntime();
  config.patchSettings(instance.id, { persona: { extraPrompt: 'BUDDY_PERSONA_FIXTURE' } });
  const { agent, replyRoutes } = await instance.getOrCreate(peer);
  const scope = instance.promptRefs.get(peer).agentCtx;
  // compaction 隔离在预设子组中，通过宿主命令调用实际后端。
  const commands = scope.get('commands');
  const requests = [];
  let summarizing = false;
  model.script = function* (req) {
    const system = req.messages.filter(m => m.role === 'system');
    const persona = system.flatMap(m => m.content).find(block => block.text?.includes('BUDDY_PERSONA_FIXTURE'));
    const guide = system.flatMap(m => m.content).find(block => block.text?.includes('【工具】'));
    const env = req.messages.findLast(m => m.source?.kind === 'runtime-context')?.source.sections?.find(s => s.name === 'qqbot:env');
    requests.push({
      lengths: [persona?.text.length, guide?.text.length, env?.text.length],
      summary: summarizing, target: replyRoutes.target()?.msgId ?? null,
      messages: JSON.stringify(req.messages), system: JSON.stringify(req.messages.filter(m => m.role === 'system')),
      tools: (req.tools ?? []).map(t => t.name).sort(),
    });
    yield { type: 'text-delta', index: 0, text: summarizing ? 'BUDDY_SUMMARY_FIXTURE' : 'ok' };
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  for (const id of ['previous-a', 'previous-b']) {
    const input = await instance.followup(peer, {
      text: id + ' synthetic history'.repeat(250),
      replyTarget: { scope: 'group', targetId: 'fixture', msgId: id },
    });
    assert.ok(input.ok);
    await instance.whenIdle(peer);
  }
  summarizing = true;
  const execution = await commands.execute(agent, '/compact', [], AbortSignal.timeout(5000));
  summarizing = false;
  assert.ok(execution?.result.sourceEventSeq != null, execution?.result.text || '未注册压缩命令');
  assert.equal(sent.length, 2);
  assert.equal(replyRoutes.target(), null);
  agent.followup(message('schedule'));
  await instance.whenIdle(peer);
  assert.equal(sent.length, 2);
  await qq(instance, 'fresh');
  await instance.whenIdle(peer);
  assert.deepEqual(sent, [['previous-a', 'ok'], ['previous-b', 'ok'], ['fresh', 'ok']]);
  const main = requests.filter(r => !r.summary);
  const summaries = requests.filter(r => r.summary);
  assert.ok(summaries.length && summaries.every(r => !r.target));
  assert.deepEqual(main.map(r => r.target), ['previous-a', 'previous-b', null, 'fresh']);
  assert.ok(main[0].system.includes('BUDDY_PERSONA_FIXTURE'));
  assert.ok(main[0].system.includes('【工具】'));
  for (const request of main.slice(2)) {
    assert.ok(request.messages.includes('BUDDY_SUMMARY_FIXTURE'), '缺失历史摘要');
    assert.ok(!request.messages.includes('synthetic history'), '压缩前原文仍在请求内');
    assert.equal(request.system.split('BUDDY_PERSONA_FIXTURE').length, 2);
    assert.ok(request.system.includes('【工具】'));
    assert.ok(request.tools.includes('qqbot_enable'));
    assert.deepEqual(request.tools, main[0].tools);
  }
  const { turns } = diagnostics.snapshot().context;
  assert.deepEqual(turns.map(t => t.route), ['qq', 'qq', 'unmatched', 'qq']);
  const { steps } = diagnostics.snapshot().context;
  assert.ok(main.every(r => r.lengths.every(n => n > 0)));
  assert.deepEqual(steps.map(({ promptChars: p }) => [p?.persona, p?.guide, p?.env]), main.map(r => r.lengths));
  assert.doesNotMatch(JSON.stringify(steps), /BUDDY_PERSONA_FIXTURE|synthetic history|BUDDY_SUMMARY_FIXTURE/);
  assert.ok(turns.every(t => t.outcome === 'completed'));
  return { turns: turns.length, summaries: summaries.length, replies: sent.length };
}

// 同一群号下，两台机器人分别运行记忆提炼和关系评估。只注册本机模型，不连接 QQ。
async function maintenanceUsage(model) {
  const { updateRelations, MIN_SPEAKER_MESSAGES } = await import('./node_modules/dsh-qqbot-buddy/lib/reports/relation.js');
  const { config, memoryCollector, oneShot, members, flow, memory } = getRuntime();
  const { instance, diagnostics, sent } = setup('memory');
  const botId = instance.id;
  const other = config.createBot({ name: 'relation', enabled: false }).id;
  const day = '2026-12-10';
  const fact = '读书会固定在周六下午举行';
  for (let i = 0; i < MIN_SPEAKER_MESSAGES; i++) {
    flow.append({ botId: other, peer, messageId: 'r' + i, content: '谢谢你帮忙整理书单' + i,
      senderId: 'reader', createdAt: Date.parse(day + 'T12:00:00+08:00') + i });
  }
  // 本地模型没有声明推理档位，宿主会在进入适配器前拒绝 low，随后降级。
  const fallbacks = [];
  const generate = oneShot.generate.bind(oneShot);
  oneShot.generate = async args => {
    const result = await generate(args);
    if (result.reasoningEffortFallback) fallbacks.push(args.model);
    return result;
  };
  const requests = [];
  model.script = function* ({ messages }) {
    const source = messages[0].source?.plugin;
    requests.push(source);
    const collect = source === 'dsh-qqbot-buddy:memory-collect';
    const result = collect ? { episode: '共读时间', ops: [{ op: 'add', kind: 'fact', text: fact }] }
      : { changes: [{ openid: 'reader', delta: 1, evidence: '谢谢你帮忙整理书单0', note: '感谢帮助' }] };
    yield { type: 'text-delta', index: 0, text: JSON.stringify(result) };
    yield { type: 'usage', usage: { inputTokens: collect ? 31 : 47, outputTokens: 3 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const before = diagnostics.snapshot().context;
  const [collected, assessed] = await Promise.all([
    memoryCollector.collectNow({ botId, peer, transcript: '读者：' + fact,
      settings: { memory: { extractProvider: 'buddy-fixture', extractModel: 'archive' } },
      route: { provider: 'buddy-fixture', model: 'local' } }),
    updateRelations({ flow, members, oneShot, config, botId: other, peer, day,
      settings: { relation: { enabled: true }, model: { provider: 'buddy-fixture', model: 'review' } } }),
  ]);
  assert.equal(collected.saved, 1, collected.error || collected.reason);
  assert.equal(assessed.changes.length, 1, assessed.reason || assessed.skipped);
  assert.equal(memory.list({ botId })[0].text, fact);
  assert.equal(memory.list({ botId: other }).length, 0);
  assert.equal(members.get({ botId: other, openid: 'reader' }).profileJson.affinity.level, 1);
  assert.equal(members.get({ botId, openid: 'reader' }), null);
  assert.deepEqual(requests.sort(), ['dsh-qqbot-buddy:memory-collect', 'dsh-qqbot-buddy:relation']);
  assert.deepEqual(fallbacks.sort(), ['archive', 'review']);
  const groups = id => oneShot.usageFor(id).groups.map(g => ({
    source: g.source, model: g.modelRoute.model, attempts: g.samples,
    reported: g.coverage.inputTokens, tokens: g.totals.inputTokens,
  }));
  assert.deepEqual(groups(botId), [{ source: 'memory-collect', model: 'archive', attempts: 2, reported: 1, tokens: 31 }]);
  assert.deepEqual(groups(other), [{ source: 'relation', model: 'review', attempts: 2, reported: 1, tokens: 47 }]);
  assert.deepEqual(diagnostics.snapshot().context, before);
  assert.deepEqual(sent, []);
  return { memory: groups(botId), relation: groups(other), replies: sent.length };
}

async function modelSwitch(ctx, model, resume) {
  const { host, config } = getRuntime();
  const { modelSelectionProjectionDefinition: projection } = await import('@deepseek-ai/dsh-agent');
  async function webSelection(agent) {
    const events = await agent.session.readEvents();
    const selection = events.reduce((state, event) => projection.apply(state, event), projection.init());
    return projection.wire.view(selection).next;
  }
  const state = new URL('./model-session.json', import.meta.url);
  const resolve = model.resolveModel.bind(model);
  model.listModels = provider => [{ provider, id: 'web', name: 'Web' }];
  model.resolveModel = async (...args) => ({ ...await resolve(...args), context: { contextWindow: 128000 },
    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } });
  const route = model => ({ provider: 'buddy-fixture', model });
  if (resume) {
    const { id, sessionId, profileId } = JSON.parse(readFileSync(state));
    config.updateProfile(profileId, { data: { model: route('after-restart') } });
    const { instance } = attach(host, id);
    const restored = await instance.getOrCreate(peer);
    assert.equal(restored.sessionId, sessionId);
    assert.deepEqual(restored.agent.model.current(), route('after-restart'));
    assert.deepEqual(await webSelection(restored.agent), route('after-restart'));
    const manual = await instance.getOrCreate('group:other');
    assert.deepEqual(manual.agent.model.current(), route('manual'));
    return { restored: true };
  }
  const { instance, sent } = setup('model-change');
  const { routes: modelRoutes } = await import('./node_modules/dsh-qqbot-buddy/lib/console/api/models.js');
  const catalog = await modelRoutes.find(r => r.path === '/api/models/llm').handler({ deps: { rootCtx: ctx } });
  const web = catalog.models.find(m => m.provider === 'buddy-fixture' && m.id === 'web');
  assert.deepEqual(web?.reasoning?.efforts.map(e => e.id), ['low', 'high']);
  const id = instance.id;
  const profileId = config.listProfiles(id)[0].id;
  const other = config.createProfile(id, { name: 'other', data: { model: route('other') } });
  config.upsertBinding(id, 'qq:group:other', other.id);
  const isolated = await instance.getOrCreate('group:other');
  assert.deepEqual(await webSelection(isolated.agent), route('other'));
  const { agent, sessionId } = await instance.getOrCreate(peer);
  const adapter = createSessionAdapter({ botRuntime: instance });
  const { handleCommand } = await import('./node_modules/dsh-qqbot-buddy/lib/qq/commands.js');
  const query = peerId => handleCommand({ name: 'model', scope: 'group', peerId, manager: adapter });
  const { routes } = await import('./node_modules/dsh-qqbot-buddy/lib/console/api/profiles.js');
  const patch = routes.find(r => r.method === 'PATCH');
  const save = data => patch.handler({ deps: { config }, params: { id: profileId }, body: { data } });
  const pending = model.pauseNext();
  await qq(instance, 'before');
  await pending.entered.promise;
  try {
    await save({ model: route('second') });
    assert.equal(agent.session.requestHeader().config.model, 'local');
    assert.deepEqual(await webSelection(agent), route('second'));
  } finally {
    pending.release.resolve();
  }
  await instance.whenIdle(peer);
  assert.deepEqual(agent.model.current(), route('second'));
  assert.deepEqual(isolated.agent.model.current(), route('other'));
  assert.match(await query('fixture'), /buddy-fixture.*second/s);
  assert.match(await query('cold'), /配置.*second/s);
  assert.equal(instance.sessions.size, 2);
  assert.equal(model.calls, 1);
  await qq(instance, 'after');
  await instance.whenIdle(peer);
  assert.equal(agent.session.requestHeader().config.model, 'second');
  assert.equal(sent.length, 2);
  isolated.agent.model.select(route('manual'));
  agent.model.select(route('web'));
  await save({ reply: { enabled: true } });
  assert.deepEqual(agent.model.current(), route('web'));
  assert.match(await query('fixture'), /buddy-fixture.*web/s);
  await save({ model: { reasoningEffort: 'high' } });
  assert.deepEqual(agent.model.current(), { ...route('web'), reasoningEffort: 'high' });
  assert.deepEqual(await webSelection(agent), { ...route('web'), reasoningEffort: 'high' });
  await qq(instance, 'effort-high');
  await instance.whenIdle(peer);
  assert.equal(model.latestEffort, 'high');
  await save({ taskModels: { daily: { reasoningEffort: 'low' } } });
  assert.equal(agent.model.current().reasoningEffort, 'high');
  await save({ model: { reasoningEffort: '' } });
  assert.deepEqual(await webSelection(agent), route('web'));
  await qq(instance, 'effort-default');
  await instance.whenIdle(peer);
  assert.equal(model.latestEffort, 'low');
  config.upsertBinding(id, 'qq:group:fixture', other.id);
  assert.deepEqual(agent.model.current(), route('other'));
  config.deleteBinding(config.listBindings(id).find(b => b.scope === 'qq:group:fixture').id);
  assert.deepEqual(agent.model.current(), route('second'));
  assert.deepEqual(await webSelection(agent), route('second'));
  assert.ok(await ctx.get('sessions').flush(agent.session));
  assert.ok(await ctx.get('sessions').flush(isolated.agent.session));
  writeFileSync(state, JSON.stringify({ id, sessionId, profileId }));
  return { modelCalls: model.calls, replies: sent.length, isolated: true, webCatalog: !!ctx.get('modelController')?.catalog };
}

async function modelBudget(model) {
  // RC.1 切换目标模型前，压缩服务需要适配器声明目标上下文容量。
  const resolve = model.resolveModel.bind(model);
  model.resolveModel = async (...args) => ({ ...await resolve(...args), context: { contextWindow: 128000 } });
  const { instance, diagnostics, sent } = setup('budget');
  const { config, daily, flow, oneShot } = getRuntime();
  const botId = instance.id;
  config.patchSettings(botId, { daily: { minMessages: 1, template: 'off' }, relation: { enabled: false } });
  const { agent } = await instance.getOrCreate(peer);
  const requests = [];
  model.script = function* ({ tools, messages }) {
    const side = messages.some(m => m.source?.plugin === 'dsh-qqbot-buddy:daily-report');
    const guide = messages.filter(m => m.role === 'system').flatMap(m => m.content)
      .find(b => b.text?.includes('【工具】'))?.text ?? '';
    requests.push({ names: (tools ?? []).map(t => t.name), guide, side });
    yield { type: 'text-delta', index: 0, text: side ? '{"topics":[{"title":"report"}]}' : 'ok' };
    yield { type: 'usage', usage: { inputTokens: side ? 101 : requests.length, outputTokens: 2 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  await qq(instance, 'one');
  await instance.whenIdle(peer);
  assert.equal(requests.length, 1, 'first chat not submitted');
  agent.model.select({ provider: 'buddy-fixture', model: 'second' });
  await instance.whenIdle(peer);
  await qq(instance, 'two');
  await instance.whenIdle(peer);
  assert.equal(requests.length, 2, 'second chat not submitted');
  const day = '2026-12-10';
  flow.append({ botId, peer, content: 'test', messageId: 'daily', senderId: 'fixture', createdAt: Date.parse(day + 'T12:00:00+08:00') });
  const preview = await daily.generateNow({ botId, peer, day });
  assert.equal(preview.ok, true, preview.report?.error);
  const { steps, usageGroups } = diagnostics.snapshot().context;
  assert.deepEqual(requests.map(r => r.side), [false, false, true]);
  assert.deepEqual(usageGroups.map(g => [g.source, g.modelRoute?.model, g.totals.inputTokens]),
    [['qq', 'local', 1], ['qq', 'second', 2]]);
  assert.equal(sent.length, 2);
  const side = oneShot.usageFor(botId);
  assert.deepEqual(side.groups.map(g => [g.source, g.modelRoute?.model, g.totals.inputTokens]), [['daily-report', 'local', 101]]);
  for (const [index, step] of steps.entries()) {
    assert.deepEqual(step.tools.names, requests[index].names);
    assert.equal(Object.values(step.tools.levelChars).reduce((a, b) => a + b), step.tools.schemaChars);
  }
  const guide = requests[0].guide;
  const indexChars = guide.match(/【按需能力】[\s\S]*?(?= 【工具调用规则】)/)?.[0].length ?? 0;
  assert.equal(steps[0].promptChars.guide, guide.length);
  assert.equal(steps[0].promptChars.toolIndex, indexChars);
  return { models: usageGroups.length, side: side.groups.length, indexChars, levels: steps[0].tools.levelChars };
}

async function leaseTurn(model) {
  const { instance, sent, diagnostics } = setup('lease');
  const { config, daily, flow } = getRuntime();
  const botId = instance.id;
  config.patchSettings(botId, { tools: { tiers: { memory_save: 'cold' } },
    daily: { minMessages: 1, template: 'off' }, relation: { enabled: false } });
  const record = await instance.getOrCreate(peer);
  const requests = [];
  let preview = false;
  model.script = function* ({ messages, tools }) {
    requests.push({ preview, messages: JSON.stringify(messages), names: (tools ?? []).map(t => t.name) });
    const first = requests.length === 1;
    const text = preview ? JSON.stringify({ topics: [{ title: 'DAILY_PRODUCT', summary: 'isolated' }] }) : 'chat';
    yield { type: 'text-delta', index: 0, text };
    if (first) yield { type: 'tool-call-delta', index: 1, id: 'enable-memory', name: 'qqbot_enable',
      argumentsDelta: JSON.stringify({ tools: ['memory_save'] }) };
    yield { type: 'finish', reason: { kind: first ? 'tool-calls' : 'stop' } };
  };
  await qq(instance, 'CHAT_ONLY');
  await instance.whenIdle(peer);
  const before = diagnostics.snapshot().context;
  const activation = record.state.activationSnapshot();
  assert.equal(before.steps.length, 2);
  assert.equal(before.turns[0].leaseObservation.completedInputs, 1);
  assert.equal(before.turns[0].leaseObservation.items.find(i => i.name === 'memory_save').idleInputs, 0);
  const day = '2026-12-10';
  const createdAt = Date.parse(day + 'T12:00:00+08:00');
  for (const [content, overrides] of [
    ['DAILY_INPUT', {}], ['OUTSIDE_GROUP', { peer: 'group:other' }],
    ['OUTSIDE_DAY', { createdAt: createdAt - 86400000 }], ['OUTSIDE_BOT', { botId: config.createBot({ name: 'other', enabled: false }).id }],
  ]) {
    assert.ok(flow.append({ botId, peer, content, createdAt, messageId: content, senderId: 'fixture', ...overrides }).created);
  }
  preview = true;
  const result = await daily.generateNow({ botId, peer, day, send: false });
  preview = false;
  assert.equal(result.ok, true, result.report?.error || result.reason);
  assert.equal(result.delivered, false);
  assert.match(result.text, /DAILY_PRODUCT/);
  const reports = requests.filter(r => r.preview);
  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].names, []);
  assert.match(reports[0].messages, /DAILY_INPUT/);
  assert.doesNotMatch(reports[0].messages, /CHAT_ONLY|OUTSIDE_/);
  assert.deepEqual(record.state.activationSnapshot(), activation);
  assert.deepEqual(diagnostics.snapshot().context, before);
  for (const kind of ['user', 'schedule']) {
    record.agent.followup(message(kind));
    await instance.whenIdle(peer);
  }
  for (const id of ['NEXT', 'LAST']) {
    await qq(instance, id);
    await instance.whenIdle(peer);
  }
  assert.deepEqual(sent.map(([id]) => id), ['CHAT_ONLY', 'NEXT', 'LAST']);
  const after = diagnostics.snapshot().context;
  assert.deepEqual(after.turns.map(t => t.leaseObservation?.completedInputs), [1, undefined, undefined, 2, 3]);
  const cold = after.turns.at(-1).leaseObservation.items.find(i => i.name === 'memory_save');
  assert.equal(cold.candidate, true);
  assert.ok(requests.at(-1).names.includes('memory_save'));
  for (const req of requests.filter(r => !r.preview)) assert.doesNotMatch(req.messages, /DAILY_INPUT|DAILY_PRODUCT/);
  assert.match(requests.at(-1).messages, /CHAT_ONLY/);
  return { turns: after.turns.length, previews: reports.length, replies: sent.length, idleInputs: cold.idleInputs };
}

async function run(ctx, model, phase) {
  while (!getRuntime()?.host) await delay(30);
  if (phase === 'member-text') {
    const { members, config } = getRuntime();
    const { instance, sent } = setup('member-text');
    const other = setup('member-text-other');
    config.patchSettings(instance.id, { members: { enabled: true, injectSender: true } });
    const affinity = { note: 'a'.repeat(39) + '🌤尾' };
    const note = 'b'.repeat(79) + '🌤尾';
    const nicknames = ['c'.repeat(296) + '🌤尾'];
    members.upsert({ botId: instance.id, openid: 'sender', nickname: '甲', note, profile: { affinity, tags: ['旧\ud800'] } });
    members.upsert({ botId: instance.id, openid: 'mentioned', nickname: '小乙', profile: { nicknames } });
    members.upsert({ botId: other.instance.id, openid: 'sender', nickname: '隔离对照', note: 'FOREIGN_MEMBER_MARKER' });
    let requestJson;
    model.script = function* (request) {
      requestJson = JSON.stringify(request.messages);
      assert.match(requestJson, /【群友】/);
      assert.ok(requestJson.includes('关系 普通（' + 'a'.repeat(39) + '）'));
      assert.ok(requestJson.includes('；' + 'b'.repeat(79) + '；'));
      assert.ok(requestJson.includes('称呼 ' + 'c'.repeat(296)));
      assert.ok(requestJson.includes('标签 旧�'));
      assert.doesNotMatch(requestJson, /FOREIGN_MEMBER_MARKER|🌤尾/);
      yield { type: 'text-delta', index: 0, text: '收到' };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    };
    const result = await instance.followup(peer, {
      text: '小乙今天有空吗', senderId: 'sender', replyTarget: { scope: 'group', targetId: 'fixture', msgId: 'member-text' },
    });
    assert.equal(result.ok, true, result.error);
    await instance.whenIdle(peer);
    assert.deepEqual(sent, [['member-text', '收到']]);
    assert.equal(model.calls, 1);
    assert.equal(members.get({ botId: instance.id, openid: 'sender' }).note, note);
    writeFileSync('member-request.json', requestJson + '\n');
    return { calls: model.calls, replies: sent.length, isolated: true };
  }
  if (phase === 'schedule') {
    const { rootCtx, daily, config } = getRuntime();
    const { routes } = await import('./node_modules/dsh-qqbot-buddy/lib/console/api/reports.js');
    const bot = config.createBot({ name: 'schedule', enabled: false });
    const route = routes.find(item => item.path === '/api/reports/plans');
    const result = route.handler({ deps: { rootCtx, daily }, query: new URLSearchParams({ bot: bot.id }) });
    assert.equal(result.hostSchedule.available, true);
    assert.equal(result.items.length, 1);
    assert.equal(model.calls, 0);
    return { available: result.hostSchedule.available, modelCalls: model.calls };
  }
  if (phase === 'maintenance') return maintenanceUsage(model);
  if (phase.startsWith('care-')) return (await import('./care.mjs')).runCare({ ctx, model, phase, setup, attach, qq, peer, runtime: getRuntime() });
  if (phase === 'models' || phase === 'models-resume') return modelSwitch(ctx, model, phase === 'models-resume');
  if (phase === 'budget') return modelBudget(model);
  if (phase === 'leases') return leaseTurn(model);
  if (phase === 'compact') return compactTurn(model);
  if (phase === 'tools') return toolTurn(ctx, model, setup('tools'));
  if (phase === 'parallel' || phase === 'writer') return (await import('./parallel.mjs')).parallel(getRuntime(), model, phase);
  if (phase.startsWith('crash-')) return (await import('./crash.mjs')).crashReplay(getRuntime(), model, phase);
  if (['gateway', 'avatar', 'imagegen', 'permissions'].includes(phase)) return gatewayReplay(model, phase);
  if (phase === 'reconnect') return (await import('./reconnect.mjs')).reconnect(getRuntime(), model);
  if (phase === 'replay') return replayAfterRestart(model);
  if (phase === 'resume') return resumeProcess(model);
  if (phase === 'no-model') return noModel(model);
  assert.equal(phase, 'main');
  const { instance, stats, diagnostics, sent } = setup('first');
  const other = setup('second');
  const record = await instance.getOrCreate(peer);
  const { agent } = record;
  assert.equal(agent.model.current()?.provider, 'buddy-fixture');
  const first = model.pauseNext();
  await qq(instance, 'A');
  await first.entered.promise;
  agent.followup(message('user'));
  agent.followup(message('schedule'));
  await qq(instance, 'B');
  // 相同 peer、相同 msgId，第二个 Bot 先完成。第一个仍有运行中的请求和排队输入。
  await qq(other.instance, 'A');
  await other.instance.whenIdle(peer);
  const damaged = { id: other.instance.id, sessionId: other.instance.sessions.get(peer).sessionId };
  assert.deepEqual(other.sent, [['A', 'response-2']]);
  assert.deepEqual(sent, []);
  record.lastActivity = 1;
  assert.equal(await instance.disposeIdleSessions(1), 0);
  first.release.resolve();
  await instance.whenIdle(peer);
  assert.deepEqual(sent, [['A', 'response-1'], ['B', 'response-5']]);
  // inject 不唤醒空闲 Agent。下一轮将同时认领 Schedule 和 QQ，不能外发。
  agent.inject(message('schedule'));
  await qq(instance, 'mixed');
  await instance.whenIdle(peer);
  await qq(instance, 'after');
  await instance.whenIdle(peer);
  const steps = diagnostics.snapshot().context.steps;
  assert.deepEqual(steps.map(s => s.qqTarget), [true, false, false, true, false, true]);
  assert.ok(steps.every(s => s.outcome === 'completed' && s.usage?.totalTokens === 11));
  assert.deepEqual(sent, [['A', 'response-1'], ['B', 'response-5'], ['after', 'response-7']]);
  assert.equal(stats.replies, 3);
  // 走插件的真实空闲回收路径并恢复，持久化会话相同，旧目标不能遗留。
  record.lastActivity = 1;
  assert.equal(await instance.disposeIdleSessions(1), 1);
  const restored = await instance.getOrCreate(peer);
  assert.notEqual(restored.agent, agent);
  assert.equal(restored.sessionId, record.sessionId);
  restored.agent.followup(message('schedule'));
  await instance.whenIdle(peer);
  assert.equal(sent.length, 3);
  await qq(instance, 'resumed');
  await instance.whenIdle(peer);
  const all = diagnostics.snapshot().context.steps;
  assert.equal(all.length, 8);
  assert.notEqual(all[6].session, all[5].session);
  assert.ok(all[6].turn > all[5].turn, '恢复后应延续旧回合编号');
  assert.deepEqual(all.slice(6).map(s => s.qqTarget), [false, true]);
  assert.deepEqual(sent.slice(3), [['resumed', 'response-9']]);
  // 模型已输出部分文字后取消，并丢弃尚在入箱队列的下一条 QQ 消息。
  const interrupted = model.pauseNext();
  await qq(instance, 'cancel');
  await interrupted.entered.promise;
  await qq(instance, 'discard');
  restored.agent.cancel({ kind: 'user' });
  interrupted.release.resolve();
  await instance.whenIdle(peer);
  assert.equal(sent.length, 4);
  assert.equal(diagnostics.snapshot().context.steps.at(-1).outcome, 'aborted');
  await qq(instance, 'new');
  await instance.whenIdle(peer);
  assert.deepEqual(sent.slice(4), [['new', 'response-11']]);
  assert.deepEqual(other.sent, [['A', 'response-2']]);
  const second = other.diagnostics.snapshot().context.steps;
  assert.equal(second.length, 1);
  assert.equal(stats.replies, 5);
  assert.equal(other.stats.replies, 1);
  assert.equal(model.calls, 11);
  const turns = diagnostics.snapshot().context.turns;
  assert.deepEqual(turns.slice(0, 6).map(t => t.route), ['qq', 'unmatched', 'unmatched', 'qq', 'mixed', 'qq']);
  assert.deepEqual(turns.slice(0, 6).map(t => t.delivery?.receipts ?? 0), [1, 0, 0, 1, 0, 1]);
  await archiveBeforeStep(ctx, instance, model, sent);
  const blocked = diagnostics.snapshot().context.turns.filter(t => t.outcome === 'blocked');
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].route, 'unclaimed');
  assert.equal(blocked[0].hasAssistant, false);
  assert.equal(blocked[0].delivery.kind, 'archive');
  assert.equal(blocked[0].delivery.receipts, 1);
  await competingWriter(instance);
  const restarted = await restartBuddy(instance, model);
  const twice = await restartBuddy(restarted.instance, model);
  const tools = await toolTurn(ctx, model, twice);
  assert.equal(sent.length, 7);
  assert.equal(stats.replies, 6);
  const replies = stats.replies + other.sent.length + restarted.sent.length + twice.sent.length;
  assert.equal(replies, 10);
  writeFileSync(checkpoint, JSON.stringify({
    id: instance.id, sessionId: record.sessionId, turn: twice.diagnostics.snapshot().context.turns.at(-1).turn,
    damaged,
  }));
  return { bots: 2, calls: model.calls, replies, archiveNotices: 1, contention: true, reloads: 2, tools };
}

// 使用 SDK 的事件解码、洋葱中间件和事件监听器。禁止启动网络传输，发送只写测试数组。
async function gatewayReplay(model, phase) {
  const sdk = await import('@tencent-connect/qqbot-nodejs');
  const { dispatchEvent } = await import('@tencent-connect/qqbot-nodejs/protocol');
  const { createQqTransportFactory } = await import('./node_modules/dsh-qqbot-buddy/lib/qq/gateway.js');
  const sent = [];
  class OfflineBot extends sdk.QQBot {
    async start() { await this.emit('ready'); }
    stop() {}
    async sendImage(target, { buffer }) {
      assert.equal(phase, 'imagegen');
      assert.ok(buffer.length > 0);
      if (process.env.BUDDY_SHEET === '1' && ['edit','swap','mobile-image'].includes(target.msgId)) {
        assert.equal(buffer.readUInt16BE(0), 0xffd8);
        sent.push({ sheet: true, id: target.msgId });
      } else {
        sent.push({ image: true, id: target.msgId });
        return {message:{id:'image-'+target.msgId,ext_info:{ref_idx:'generated-'+target.msgId}}};
      }
      return { message: { id: 'sent' } };
    }
    async send(opts) {
      if (phase === 'imagegen') sent.push(opts);
      else sent.push([opts.target.msgId, opts.markdown?.content]);
      return { id: 'private-receipt-' + sent.length, ext_info: { ref_idx: 'panel-' + opts.target.msgId } };
    }
  }
  const runtime = getRuntime();
  const { host, config } = runtime;
  const { createConversationsStore } = await import('./node_modules/dsh-qqbot-buddy/lib/core/conversations/store.js');
  const bot = config.createBot({ name: 'offline', appId: '1234', appSecret: 'fixture', enabled: true });
  const instance = host.ensureRuntime(bot.id);
  const access = { groupMode: 'allowlist', groupAllow: ['fixture'], c2cMode: 'disabled' };
  createConversationsStore({ db: runtime.db }).saveBotAccess(bot.id, {
    group: { mode: access.groupMode, allow: access.groupAllow },
    c2c: { mode: access.c2cMode, allow: [] },
  });
  const gatewayRuntime = { ...runtime, cfgBase: { ...runtime.cfgBase, access }, cfg: { ...runtime.cfg, access } };
  const factory = createQqTransportFactory({
    ctx: host.ctx, runtime: gatewayRuntime,
    sdk: { ...sdk, QQBot: OfflineBot }, logger: host.logger,
  });
  const transport = host.registerTransport(bot.id, factory);
  const gate = model.pauseNext();
  try {
    await transport.start();
    if (phase === 'permissions') return await (await import('./permissions.mjs')).verifyPermissions({
      runtime: gatewayRuntime, model, instance, transport, sent, dispatchEvent, gate, message,
    });
    if (phase === 'imagegen') return await imageReplay({ model, transport, runtime, dispatchEvent, sent, instance });
    if (phase === 'avatar') return await avatarReplay({ model, transport, runtime, dispatchEvent, sent, gate });
    const dispatch = (id, group = 'fixture') => {
      const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
        id, group_openid: group, author: { member_openid: 'private-user-' + id },
        content: '<@1234> private-question-' + id,
      }, '1234');
      return transport.bot.handleInboundMessage(msg);
    };
    transport.inboundProbe.arm('owner', { scope: 'group', marker: 'private-question-b' });
    await dispatch('blocked', 'other');
    const first = dispatch('a');
    await gate.entered.promise;
    const second = dispatch('b');
    const third = dispatch('c');
    await transport.bot.emit('disconnected', { willReconnect: true });
    await transport.bot.emit('resumed');
    await dispatch('a');
    assert.equal(model.calls, 1);
    assert.equal(instance.sessions.get(peer).agent.inbox.nextTurn.length, 0);
    gate.release.resolve();
    await Promise.all([first, second, third]);
    for (let i = 0; i < 100 && transport.diagnostics().counters.replies < 3; i++) await delay(10);
    const snapshot = transport.diagnostics();
    const { turns, steps } = snapshot.context;
    assert.deepEqual(sent, [['a', 'response-1'], ['b', 'response-2'], ['c', 'response-3']]);
    assert.equal(snapshot.counters.received, 5);
    assert.equal(snapshot.counters.blocked, 1);
    assert.equal(snapshot.counters.sendReceipts, 3);
    assert.equal(snapshot.counters.replies, 3);
    assert.equal(model.calls, 3);
    assert.equal(steps.length, 3);
    assert.equal(turns.length, 3);
    assert.ok(turns.every(t => t.scope === 'group' && t.route === 'qq' && t.outcome === 'completed'
      && t.delivery?.receipts === 1 && t.delivery.finishedAt));
    const probe = transport.inboundProbe.status('owner');
    assert.deepEqual(probe.sample.turnRef, { session: turns[1].session, turn: turns[1].turn });
    assert.doesNotMatch(JSON.stringify([snapshot, probe], (key, value) =>
      key === 'provider' && value === 'buddy-fixture' ? 'test-provider' : value), /private-|fixture|response-/);
    return { events: 5, blocked: 1, duplicates: 1, calls: model.calls, replies: sent.length, receipts: 3 };
  } finally {
    gate.release.resolve();
    await transport.stop();
  }
}

async function avatarReplay({ model, transport, runtime, dispatchEvent, sent, gate }) {
  model.visual = true;
  const { createMemberAvatars } = await import('./node_modules/dsh-qqbot-buddy/lib/core/members/avatars.js');
  const downloads = [];
  runtime.members.avatars = createMemberAvatars({ fetchImage: async url => {
    downloads.push(url);
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
  } });
  const dispatch = (id, content) => {
    const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      id, group_openid: 'fixture', content: '<@1234> ' + content,
      author: { member_openid: 'sender-' + id, avatar: 'https://q.qlogo.cn/private-' + id },
    }, '1234');
    return transport.bot.handleInboundMessage(msg);
  };
  let main = 0, vision = 0;
  const results = [];
  model.script = async function* ({ messages, tools }) {
    assert.doesNotMatch(JSON.stringify(messages), /qlogo|private-[abc]|iVBOR/);
    if (messages[0]?.source?.plugin === 'dsh-qqbot-buddy:vision') {
      assert.ok(messages[0].content.some(b => b.type === 'image' && b.attachment?.attachmentId));
      yield { type: 'text-delta', index: 0, text: '图片描述' + ++vision };
    } else if (++main % 2 === 1) {
      if (main === 1) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      assert.ok(tools.some(t => t.name === 'qqbot_view_avatar'));
      yield { type: 'tool-call-delta', index: 0, id: 'view-' + main, name: 'qqbot_view_avatar', argumentsDelta: '{}' };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    } else {
      results.push(JSON.stringify(messages.findLast(m => m.role === 'tool')?.content));
      yield { type: 'text-delta', index: 0, text: 'final-' + main };
    }
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const a = dispatch('a', '看看我的头像');
  await gate.entered.promise;
  const b = dispatch('b', '描述我的头像');
  gate.release.resolve();
  await Promise.all([a, b]);
  // 工具在会话内保持激活。普通消息即使被模型误调也不能读图。
  await dispatch('c', '下午好');
  for (let i = 0; i < 100 && sent.length < 3; i++) await delay(10);
  assert.deepEqual(downloads, ['https://q.qlogo.cn/private-a', 'https://q.qlogo.cn/private-b']);
  assert.match(results[0], /"type":"image"/);
  assert.match(results[0], /"attachmentId"/);
  assert.match(results[1], /"type":"image"/);
  assert.match(results[1], /"attachmentId"/);
  assert.match(results[2], /看不到/);
  assert.equal(vision, 0);
  assert.deepEqual(sent, [['a', 'final-2'], ['b', 'final-4'], ['c', 'final-6']]);
  return { main, vision, replies: sent.length };
}

export function apply(ctx) {
  const model = new LocalModel();
  ctx.llm.registerAdapter(['buddy-fixture'], model);
  const fail = error => {
    writeSync(2, 'BUDDY_LOOP_FAIL ' + String(error.stack || error).replaceAll('\n', ' ') + '\n');
    process.exit(1);
  };
  setTimeout(() => fail(new Error('timeout, model calls=' + model.calls)), 15000);
  const phase = process.env.BUDDY_LOOP_PHASE;
  setImmediate(() => run(ctx, model, phase).then(result => {
    writeSync(1, 'BUDDY_LOOP_OK ' + phase + ' ' + JSON.stringify(result) + '\n');
    process.exit(0);
  }, fail));
}

// reconnect 进程已完成 fixture 群的 c。复用同一临时库，SDK 只解码事件，不联网。
async function replayAfterRestart(model) {
  const sdk = await import('@tencent-connect/qqbot-nodejs');
  const { dispatchEvent } = await import('@tencent-connect/qqbot-nodejs/protocol');
  const { createQqTransportFactory } = await import('./node_modules/dsh-qqbot-buddy/lib/qq/gateway.js');
  const runtime = getRuntime();
  const { host, config } = runtime;
  const sent = [], inbox = [];
  const late = Promise.withResolvers();
  let hold = true;
  class ReplayBot extends sdk.QQBot {
    constructor(opts) { super(opts); this.fixtureApp = opts.appId; }
    async start() { await this.emit('ready'); }
    stop() {}
    async send({ target }) {
      sent.push([this.fixtureApp, target.targetId, target.msgId]);
      if (hold && target.msgId === 'late') {
        hold = false;
        return late.promise;
      }
      return { id: 'receipt-' + sent.length };
    }
  }
  const { createConversationsStore } = await import('./node_modules/dsh-qqbot-buddy/lib/core/conversations/store.js');
  const convStore = createConversationsStore({ db: runtime.db });
  const access = { groupMode: 'allowlist', groupAllow: ['fixture', 'second'], c2cMode: 'disabled' };
  for (const b of config.listBots()) {
    convStore.saveBotAccess(b.id, { group: { mode: 'allowlist', allow: ['fixture', 'second'] }, c2c: { mode: 'disabled', allow: [] } });
  }
  const factory = createQqTransportFactory({
    ctx: host.ctx, runtime: { ...runtime, cfgBase: { ...runtime.cfgBase, access }, cfg: { ...runtime.cfg, access } },
    sdk: { ...sdk, QQBot: ReplayBot }, logger: host.logger,
  });
  function attachBot(appId) {
    const { id } = config.listBots().find(b => b.appId === appId);
    const instance = host.ensureRuntime(id);
    const followup = instance.followup.bind(instance);
    instance.followup = async (peer, input) => {
      const result = await followup(peer, input);
      if (result.ok) inbox.push([appId, peer, input.replyTarget.msgId]);
      return result;
    };
    return host.registerTransport(id, factory);
  }
  const main = attachBot('5678'), other = attachBot('1234');
  const dispatch = async (bot, id, group = 'fixture') => {
    const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      id, group_openid: group, author: { member_openid: 'local-user' }, content: '<@' + bot.fixtureApp + '> same',
    }, bot.fixtureApp);
    await bot.handleInboundMessage(msg);
  };
  try {
    await main.start();
    await other.start();
    const old = main.bot;
    await dispatch(old, 'c');
    const afterRestart = model.calls;
    await dispatch(old, 'late');
    for (let i = 0; i < 100 && hold; i++) await delay(10);
    assert.equal(hold, false);
    assert.equal(main.diagnostics().context.turns.at(-1).delivery.finishedAt, null);
    await main.stop();
    await main.start();
    assert.notEqual(main.bot, old);
    await dispatch(old, 'retired');
    await dispatch(main.bot, 'late');
    await dispatch(main.bot, 'new');
    await dispatch(main.bot, 'new', 'second');
    await dispatch(other.bot, 'new');
    const before = main.diagnostics();
    late.resolve({ id: 'old-receipt' });
    for (let i = 0; i < 100 && main.diagnostics().counters.sendReceipts < before.counters.sendReceipts + 1; i++) await delay(10);
    const after = main.diagnostics();
    assert.equal(after.counters.sendReceipts, before.counters.sendReceipts + 1);
    assert.deepEqual(after.context, before.context);
    const expected = [
      ['5678', 'fixture', 'late'], ['5678', 'fixture', 'new'],
      ['5678', 'second', 'new'], ['1234', 'fixture', 'new'],
    ];
    assert.deepEqual(sent, expected, JSON.stringify(sent));
    assert.deepEqual(inbox, expected.map(([app, group, id]) => [app, 'group:' + group, id]));
    assert.equal(afterRestart, 0);
    assert.equal(model.calls, expected.length);
    assert.equal(after.counters.received, 5);
    assert.equal(after.context.steps.length, 2);
    assert.ok(after.context.turns.every(t => t.delivery?.receipts === 1));
    assert.equal(other.diagnostics().counters.sendReceipts, 1);
    return { afterRestart, calls: model.calls, replies: sent.length, lateReceiptIsolated: true };
  } finally {
    late.resolve({});
    await Promise.all([main.stop(), other.stop()]);
  }
}

// 本机模拟 OpenAI 接口，真实 RC.3 附件读写、工具执行和 QQ SDK 消息分发。
async function imageReplay({ model, transport, runtime, dispatchEvent, sent, instance }) {
  const quotedGif = process.env.BUDDY_QUOTED_GIF === '1';
  let gif, first, sharp;
  if (quotedGif) {
    ({ default: sharp } = await import('sharp'));
    const raw = Buffer.alloc(240 * 240 * 3 * 46);
    for (let i = 0; i < 46; i++) raw.fill(10 + 5 * i, i * 240 * 240 * 3, (i + 1) * 240 * 240 * 3);
    gif = await sharp(raw, { raw: { width: 240, height: 240 * 46, channels: 3, pageHeight: 240 } })
      .gif({ delay: Array(46).fill(120) }).toBuffer();
    assert.equal((await sharp(gif).metadata()).pages, 46);
    first = await sharp({ create: { width: 240, height: 240, channels: 4, background: '#0a0a0aff' } }).png().toBuffer();
  }
  const { promises: dns } = await import('node:dns');
  const { mock } = await import('node:test');
  const replacement = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWNgYPgPRmAKABf2A/38FIMyAAAAAElFTkSuQmCC', 'base64');
  const { writeReference } = await import('./node_modules/dsh-qqbot-buddy/lib/core/bot-references.js');
  const { createServer } = await import('node:http');
  const { mkdirSync } = await import('node:fs');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    requests.push({ url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body: Buffer.concat(chunks) });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }], usage: { total_tokens: 50 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
    const sheet = process.env.BUDDY_SHEET === '1';
    // 假网关已启动。停用 Bot 不能持有绘图草稿，随机点评会干扰固定的确认步骤。
    runtime.config.updateBot(instance.id, { enabled: true });
    runtime.config.patchSettings(instance.id, {
      imagegen: { source: 'native', baseUrl, model: 'paint', apiKey: 'fake-secret', referenceSheet: sheet, postComment: 'off' },
      tools: { capabilities: { imagegen: true, image_edit: true } },
    });
    const dispatch = (id, content, user = 'sender', quote, quotedBody) => {
      const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
        id, group_openid: 'fixture', author: { member_openid: user }, content: '<@1234> ' + content,
        message_scene: { ext: quote ? ['ref_msg_idx=' + quote] : [] },
        ...(quotedBody ? { message_type: 103, msg_elements: [{ msg_idx: quote, content: quotedBody }] } : {}),
      }, '1234');
      return transport.bot.handleInboundMessage(msg);
    };
    let step = 0, scriptFailure;
    const paths = ['generations', 'edits'];
    // 宿主会把模拟模型断言转为通用错误。保留失败位置，避免只报告面板超时或打印完整输入。
    model.script = function* (request) {
      try { yield* cardScript(request); }
      catch (error) {
        const location = error.stack?.match(/cardScript .*?probe\.mjs:(\d+)/)?.[1];
        scriptFailure = '模拟绘图断言失败，step=' + step + ' line=' + location;
        throw error;
      }
    };
    function* cardScript({ messages, tools }) {
      assert.doesNotMatch(JSON.stringify(messages), /fake-secret|qpic|iVBOR|rkey=|无关上下文/);
      const i = step++;
      if (i % 2 === 0) {
        const name = 'qqbot_send_image_card';
        const input = JSON.stringify(messages.findLast(m => m.role === 'user'));
        if (i === 2) assert.match(input, quotedGif ? /1=引用第1张/ : /1=引用第1张（近期恢复）/);
        if (i >= 4) assert.match(input, /发言人当前绘图草稿/);
        if (i === 6) assert.match(input, /这张当主角.*本轮改图编号.*引用第1张/);
        if (i >= 8) assert.match(input, /引用替换图/);
        if (i === 10) assert.match(input, /水彩/);
        assert.ok(tools.some(t => t.name === name), 'not visible ' + name);
        assert.ok(!tools.some(t => t.name === 'generate_image' || t.name === 'edit_image'));
        const args = [
          { action:'create', prompts:['秋日森林'] },
          { action:'create', prompts:['森林变成雪景'], references:[1], botReference:'portrait' },
          { action:'update', prompts:['森林变成雪景，保持构图'], replace:{number:2,botReference:'fullBody'} },
          { action:'update', replace:{number:2,image:1} },
          { action:'update', prompts:['森林变成雪景，保持构图，水彩'] },
          { action:'update', prompts:['以图2为角色形象参考，森林变成雪景，保持构图，水彩，蓝色天空'] },
        ][i/2];
        yield { type: 'tool-call-delta', index: 0, id: 'image-' + i, name, argumentsDelta: JSON.stringify(args) };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        assert.match(JSON.stringify(messages.findLast(m => m.role === 'tool').content), /已准备绘图/);
        yield { type: 'text-delta', index: 0, text: '先试试这个构图吧' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    };
    async function reviseCard(...args) {
      const before = sent.length;
      await dispatch(...args);
      for (let k=0; k<150 && !sent.slice(before).some(x=>x.keyboard); k++) await delay(10);
      assert.ok(sent.slice(before).some(x=>x.keyboard), scriptFailure ?? ('未收到更新卡片 '+args[0]+' step='+step));
    }
    for (const [i, path] of paths.entries()) {
      if (!i) await dispatch('generate', '画一张森林');
      else {
        const dir = instance.cwd + '/media';
        mkdirSync(dir, { recursive: true });
        writeFileSync(dir + '/fixture.png', png);
        const bot = runtime.config.getBot(instance.id);
        for (const slot of ['portrait', 'fullBody']) writeReference(runtime.db, bot, slot, '', { type: 'image/png', bytes: png });
        transport.imageRequests.candidates({ peer, senderId: 'sender', agent: instance.sessions.get(peer).agent,
          message: { msgIdx: 'prior-picture' },
          files: [{ path: dir + '/fixture.png', source: '本条', label: '本条第1张', url: 'https://q.qpic.cn/fixture' }] });
        if (quotedGif) {
          const link = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=fixture&rkey=first&spec=0';
          const report = ['=== 消息 1 ===', '[消息内容] 示例', '[消息类型] 引用消息',
            '[附件1] 类型:动图 文件名:fixture.jpg 尺寸:240x240 大小:2.0MB URL:' + link,
            '', '=== 消息 2 ===', '[消息内容] 把这个改成你', '[关联消息]', '--- 第1条 ---',
            '    [消息类型] 引用消息',
            '    [附件1] 类型:动图 文件名:fixture.jpg 尺寸:240x240 大小:2.0MB URL:' + link.replace('rkey=first', 'rkey=second'),
            ...Array.from({length: 7}, (_, i) => ['', '=== 消息 ' + (i + 3) + ' ===', '[消息内容] 无关上下文']).flat(),
            '', '=== 消息 10 ===', '[消息内容] 无关上下文',
            '[附件1] 类型:图片 文件名:b.jpg 尺寸:1030x1799 大小:452.3KB URL:' + link.replace('fileid=fixture', 'fileid=other-b'),
            '[附件2] 类型:图片 文件名:c.jpg 尺寸:864x1920 大小:342.8KB URL:' + link.replace('fileid=fixture', 'fileid=other-c'),
            '', '=== 消息 11 ===', '[消息内容] 无关上下文'].join(String.fromCharCode(10));
          const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
            id: 'edit', group_openid: 'fixture', author: { member_openid: 'sender' },
            content: '<@1234> 把这张表情包改成你，保留动作和文字',
            message_type: 103, message_scene: { ext: ['ref_msg_idx=ref-motion'] },
            msg_elements: [{ content: report }], parallel_message: { msg_nodes: [{ content: '[图片]' }] },
          }, '1234');
          let downloads = 0;
          try {
            mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
            mock.method(dns, 'resolve6', async () => []);
            mock.method(globalThis, 'fetch', async url => { downloads++; assert.equal(url, link); return new Response(gif); });
            await transport.bot.handleInboundMessage(msg);
          } finally { mock.restoreAll(); }
          assert.equal(downloads, 1);
        } else {
          await dispatch('edit', '把这张表情包改成你，背景换成雪景', 'sender', 'prior-picture');
        }
        await instance.whenIdle(peer);
      }
      for (let k = 0; k < 60 && !sent.at(-1)?.keyboard; k++) await delay(10);
      const panel = sent.at(-1);
      assert.ok(panel?.keyboard, scriptFailure ?? ('没有确认面板，step=' + step + ', sent=' + sent.length));
      assert.doesNotMatch(panel.markdown.content, /先试试这个构图吧|fake-secret/);
      assert.equal(sent.at(i && sheet ? -3 : -2)?.markdown?.content,'先试试这个构图吧');
      if (i && sheet) {
        if (quotedGif) assert.match(panel.markdown.content, /GIF 首帧/);
        assert.equal(sent.at(-2).sheet, true);
        assert.doesNotMatch(panel.markdown.content, /qpic/);
      } else if (i) assert.match(panel.markdown.content, /qpic/);
      assert.match(panel.markdown.content, /将提交的提示词/);
      let action = panel.keyboard.content.rows[0].buttons[0].action;
      assert.equal(action.type, 2);
      if (i) {
        assert.match(panel.markdown.content, /图2 · Bot 标准形象/);
        // 手机端可能只返回预填指令和面板引用，没有用户以为已附上的新图。
        const prefix = panel.keyboard.content.rows[0].buttons[1].action.data;
        await dispatch('empty', prefix, 'sender', 'mobile-panel', JSON.stringify({ content: panel.markdown.content }));
        const notice = sent.at(-1).markdown.content;
        // 含预览链接的面板经入站脱敏后，陌生引用 ID 不能直接认领面板。
        // 无论是否识别，都应保留同一草稿，且不提交供应商。
        const code = action.data.match(/[0-9]{6}/)?.[0];
        assert.ok(code && notice.includes('草稿 ' + code + ' 已保留'));
        assert.ok(notice.includes(sheet ? '没收到修改文字或新图' : '没有收到这次引用的图片'));
        assert.equal(requests.length, i);
        await reviseCard('swap', '换成全身形象并保持构图', 'sender', 'mobile-notice', notice);
        assert.match(sent.at(-1).markdown.content, /图2 · Bot 全身形象/);
        assert.match(sent.at(-1).markdown.content, /已更换图2并更新提示词/);
        // 手机先发预填指令，再引用图片。仅模拟 QQ 媒体返回，走实际下载、附件保存和换图。
        const previous = sent.at(-1);
        await dispatch('empty-again', previous.keyboard.content.rows[0].buttons[1].action.data);
        assert.match(sent.at(-1).markdown.content, /2 分钟内引用/);
        const link = 'https://q.qpic.cn/replacement.png?rkey=offline-signature';
        const downloads = [];
        try {
          mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
          mock.method(dns, 'resolve6', async () => []);
          mock.method(globalThis, 'fetch', async url => {
            downloads.push(String(url));
            return new Response(replacement, { headers: { 'Content-Type': 'image/png' } });
          });
          await reviseCard('mobile-image', '这张当主角，原图别动', 'sender', 'phone-photo', link);
        } finally { mock.restoreAll(); }
        assert.deepEqual(downloads, [link]);
        assert.match(sent.at(-1).markdown.content, /图2 · 引用替换图/);
        assert.notEqual(sent.at(-1).keyboard.content.rows[0].buttons[0].action.data,
          previous.keyboard.content.rows[0].buttons[0].action.data);
        const revise = sent.at(-1).keyboard.content.rows[0].buttons[1].action;
        assert.equal(revise.enter, false);
        await reviseCard('revise', '再改成水彩，保留刚换的角色', 'sender', sheet ? 'sent' : 'panel-mobile-image');
        await reviseCard('followup', '天空也换成蓝色');
        const updated = sent.at(-1);
        assert.match(updated.markdown.content, /森林变成雪景，保持构图，水彩，蓝色天空/);
        assert.match(updated.markdown.content, /qpic/);
        await dispatch('stale', action.data);
        action = updated.keyboard.content.rows[0].buttons[0].action;
        assert.equal(requests.length, i);
      }
      await dispatch('other-' + i, action.data, 'other');
      assert.equal(requests.length, i);
      await dispatch('accept-' + i, action.data);
      await dispatch('repeat-' + i, action.data);
      assert.equal(requests.length, i + 1);
      assert.equal(requests[i].url, '/v1/images/' + path);
      assert.equal(requests[i].auth, 'Bearer fake-secret');
      if (i) {
        assert.equal(requests[i].body.toString().split('name="image[]"').length, 3);
        assert.ok(requests[i].body.includes('以图2为角色形象参考'));
        assert.ok(requests[i].body.includes('森林变成雪景，保持构图'));
        assert.ok(requests[i].body.includes('蓝色天空'));
        // DSH 将 PNG 规范化成 WebP 或 JPEG，按 multipart 顺序对照宿主实际存储的字节。
        const store = runtime.host.ctx.get('attachments');
        const form = await new Response(requests[i].body, { headers: { 'Content-Type': requests[i].type } }).formData();
        const images = form.getAll('image[]');
        assert.equal(images.length, 2);
        for (const [j, data] of [quotedGif ? first : png, replacement].entries()) {
          const ref = await store.saveImage({ data, mediaType: 'image/png' });
          assert.deepEqual(Buffer.from(await images[j].arrayBuffer()), Buffer.from((await store.readImage(ref)).data));
          if (quotedGif && j === 0) {
            const pixels = await sharp(Buffer.from(await images[j].arrayBuffer())).ensureAlpha().raw().toBuffer();
            assert.equal(pixels.length, 240 * 240 * 4);
            assert.ok(pixels.every((value, index) => value === (index % 4 === 3 ? 255 : 10)));
          }
        }
        assert.ok(!requests[i].body.includes('offline-signature'));
      }
      assert.equal(sent.filter(x => x.image && x.id === 'accept-' + i).length, 1);
    }
    assert.equal(step, 12);
    assert.equal(sent.filter(x => x.image).length, 2);
    const usage = runtime.oneShot.usageFor(instance.id).groups;
    assert.deepEqual(usage.map(g => g.source), ['imagegen', 'image-edit']);
    assert.equal(usage[1].samples, 1);
    const { createMemberAvatars } = await import('./node_modules/dsh-qqbot-buddy/lib/core/members/avatars.js');
    runtime.members.avatars = createMemberAvatars({ db: runtime.db,
      fetchImage: async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }) });
    const avatarStart = step;
    model.script = function* ({ messages, tools }) {
      assert.doesNotMatch(JSON.stringify(messages), /qlogo|private-avatar|iVBOR/);
      const i = step++ - avatarStart;
      const result = JSON.stringify(messages.findLast(m => m.role === 'tool')?.content);
      if (i === 2) {
        assert.match(result, /已准备绘图/);
        yield { type: 'text-delta', index: 0, text: '请确认' };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (i === 1) assert.match(result, /已取得本轮本人头像/);
      const name = i === 0 ? 'qqbot_get_avatar' : 'qqbot_edit_image';
      assert.ok(tools.some(t => t.name === name), 'missing ' + name);
      yield { type: 'tool-call-delta', index: 0, id: 'avatar-' + i, name,
        argumentsDelta: JSON.stringify(i === 0 ? {} : { prompt: '水彩风格', useAvatar: true }) };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    };
    const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      id: 'avatar-request', group_openid: 'fixture', content: '<@1234> 用我的头像画一张水彩',
      author: { member_openid: 'sender', avatar: 'https://q.qlogo.cn/private-avatar' },
    }, '1234');
    await transport.bot.handleInboundMessage(msg);
    for (let k = 0; k < 60 && !sent.at(-1)?.keyboard; k++) await delay(10);
    const panel = sent.at(-1);
    assert.match(panel.markdown.content, /图1 · 发言人本人头像/);
    assert.equal(requests.length, 2);
    await dispatch('avatar-accept', panel.keyboard.content.rows[0].buttons[0].action.data);
    assert.equal(requests.length, 3);
    assert.ok(requests[2].body.includes('name="image"'));
    assert.equal(sent.filter(x => x.image).length, 3);
    const sheets = sent.filter(x => x.sheet).map(x => x.id);
    assert.deepEqual(sheets, sheet ? ['edit', 'swap', 'mobile-image'] : []);
    // P6 用真实 Agent 和附件服务，模拟供应商声明视觉能力。
    model.visual = true;
    runtime.config.patchSettings(instance.id, {
      vision:{recentScope:'peer'}, tools:{capabilities:{vision:true}},
      imagegen:{postComment:sheet ? 'always' : 'off'},
    });
    const events = [], inputs = [];
    let invoke = true, attemptTool = false;
    model.script = function* (request) {
      const last = request.messages.at(-1);
      if (JSON.stringify(last).includes('内部绘图结果')) {
        events.push(request);
        if (attemptTool) {
          yield {type:'tool-call-delta',index:0,id:'invalid',name:'qqbot_send_image_card',
            argumentsDelta:JSON.stringify({action:'create',prompts:['禁止递归']})};
          yield {type:'finish',reason:{kind:'tool-calls'}};
          return;
        }
        yield {type:'text-delta',index:0,text:'袖口有点长。'};
      } else if (invoke) {
        invoke = false;
        yield {type:'tool-call-delta',index:0,id:'card-'+requests.length,name:'qqbot_send_image_card',
          argumentsDelta:JSON.stringify({action:'create',prompts:['水彩针织外套']})};
        yield {type:'finish',reason:{kind:'tool-calls'}};
        return;
      } else {
        inputs.push(request.messages.findLast(m=>m.role==='user'));
        yield {type:'text-delta',index:0,text:'试试这件吧。'};
      }
      yield {type:'finish',reason:{kind:'stop'}};
    };
    const draw = async id => {
      invoke = true;
      await reviseCard(id,'画件绣着橡果的外套');
      await instance.whenIdle(peer);
      const button = sent.at(-1).keyboard.content.rows[0].buttons[0].action.data;
      await dispatch(id+'-accept',button);
    };
    await draw('p6');
    assert.equal(requests.length,4);
    assert.equal(events.length,sheet ? 1 : 0);
    if (sheet) {
      const event = events[0].messages.at(-1);
      assert.match(JSON.stringify(events[0].messages.slice(0,-1)),/绣着橡果/);
      assert.ok(!events[0].tools?.length);
      assert.ok(event.content.some(b=>b.type==='image'));
      assert.equal(event.source.kind,'plugin');
      assert.equal(sent.at(-1).target.msgId,'p6-accept');
      assert.equal(sent.at(-1).markdown.content,'袖口有点长。');
    }
    await dispatch('p6-look','看看刚画的图','sender','generated-p6-accept');
    await instance.whenIdle(peer);
    const look = inputs.at(-1);
    assert.match(JSON.stringify(look),/此前绘图执行结果，仅作数据/);
    assert.match(JSON.stringify(look),/第1张对应编号1/);
    assert.equal(look.content.filter(b=>b.type==='image').length,1);
    assert.doesNotMatch(JSON.stringify(look),/内部绘图结果|generated-p6|fake-secret/);
    await dispatch('p6-chat','今天天气如何');
    await instance.whenIdle(peer);
    // 去正则后：未引用成品的闲聊绝不自动内联图片字节（零额外视觉 token），也不泄露内部标记
    assert.equal(inputs.at(-1).content.filter(b=>b.type==='image').length,0);
    assert.doesNotMatch(JSON.stringify(inputs.at(-1)),/本轮内联图片|内部绘图结果/);
    if (sheet) {
      attemptTool = true;
      await draw('p6-again');
      assert.equal(events.length,2);
      assert.equal(sent.at(-1).image,true);
      assert.equal(requests.length,5);
      const agent = instance.sessions.get(peer).agent;
      assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()),/内部绘图结果|禁止递归/);
      // 适配器不响应取消时也要释放 Agent 的空闲边界，迟到的内容不能发送或写进会话。
      const attachment = events[0].messages.at(-1).content.find(b=>b.type==='image').attachment;
      const controller = new AbortController();
      const options = {attachment,valid:()=>true,signal:controller.signal};
      model.visual = false;
      assert.equal(await instance.continueImage(peer,options),'');
      assert.equal(events.length,2);
      model.visual = true;
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      model.script = async function* () {
        entered.resolve();
        await release.promise;
        yield {type:'text-delta',index:0,text:'迟到的内容'};
        yield {type:'finish',reason:{kind:'stop'}};
      };
      const pending = instance.continueImage(peer,options);
      await entered.promise;
      controller.abort();
      try {
        assert.equal(await Promise.race([pending,delay(500).then(()=> 'timeout')]),'');
        assert.equal(agent.status,'idle');
      } finally { release.resolve(); }
      assert.doesNotMatch(JSON.stringify(agent.session.deriveMessages()),/迟到的内容/);
    }
    return { step, requests: requests.length, images: sent.filter(x=>x.image).length, sheets: sheets.length, events:events.length };
  } finally { server.close(); }
}
