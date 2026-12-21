import test from 'node:test';
import assert from 'node:assert/strict';
import { createQqDiagnostics } from '../lib/qq/diagnostics.js';
import { createOutboundHandler } from '../lib/qq/outbound.js';
import { createReplyRoutes } from '../lib/core/reply-routes.js';

const assistant = (turn, step, usage) => ({
  type: 'assistant/message',
  data: {
    turn, step, usage,
    get stream() { throw new Error('不应读取流式数据'); },
    get message() { throw new Error('不应读取模型正文'); },
  },
});

test('模型步骤只读顶层 usage，去重并区分零、缺失和失败回合', () => {
  const monitor = createQqDiagnostics({ received: 3, lastFeedbackOpt: 'private' });
  monitor.reset(true);
  const record = { peer: 'private', replyRoutes: createReplyRoutes() };
  record.replyRoutes.start(1);
  record.replyRoutes.register('id', { targetId: 'private' });
  record.replyRoutes.claim({ id: 'id', source: { kind: 'user' } });
  const item = assistant(1, 1, { inputTokens: 108, cacheReadTokens: 3712, outputTokens: 0, other: 'private' });
  monitor.observe(record, item);
  monitor.observe(record, item);
  monitor.observe(record, assistant(1, 2, { inputTokens: -1, outputTokens: '1', totalTokens: Infinity }));
  monitor.observe(record, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', message: 'private' } } });
  monitor.observe(record, assistant(1, 3, {}));
  monitor.observe(record, assistant(2, 3));
  const result = monitor.snapshot();
  assert.equal(result.counters.received, 3);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const [first, second, third] = result.context.steps;
  assert.equal(result.context.steps.length, 3);
  assert.deepEqual(first.usage, { inputTokens: 108, cacheReadTokens: 3712, outputTokens: 0 });
  assert.equal(first.qqTarget, true);
  assert.equal(first.outcome, 'error');
  assert.equal(second.usage, null);
  assert.equal(second.outcome, 'error');
  assert.equal(third.qqTarget, false);
  assert.equal(third.outcome, 'pending');
  first.usage.inputTokens = 0;
  assert.equal(monitor.snapshot().context.steps[0].usage.inputTokens, 108);
});

test('观测按机器人和会话实例隔离，淘汰后不重复计量，停止时清空', () => {
  const monitor = createQqDiagnostics({});
  const other = createQqDiagnostics({});
  monitor.reset(true);
  const a = { sessionId: 'private' };
  const b = { sessionId: 'private' };
  const limit = monitor.snapshot().context.limit;
  for (let i = 1; i <= limit; i++) monitor.observe(a, assistant(1, i));
  monitor.observe(b, assistant(1, 1));
  monitor.observe(a, assistant(1, 1));
  const { steps } = monitor.snapshot().context;
  assert.equal(steps.length, limit);
  assert.equal(steps[0].step, 2);
  assert.notEqual(steps[0].session, steps.at(-1).session);
  assert.equal(other.snapshot().context.steps.length, 0);
  monitor.reset(false);
  assert.equal(monitor.snapshot().context.since, null);
  assert.equal(monitor.snapshot().context.steps.length, 0);
});

test('观测异常不能打断回复，非本机 Bot 的会话不观测', async () => {
  const record = { replyRoutes: createReplyRoutes() };
  record.replyRoutes.register('id', { targetId: '1', scope: 'c2c' });
  const sent = [];
  let observed = 0;
  const handle = createOutboundHandler({
    manager: { findBySessionId: id => id === 'local' ? record : null },
    stats: {},
    getBot: () => ({ sendMarkdown(target, chunk) { sent.push(chunk); } }),
    diagnostics: { observe() { observed++; throw new Error('diagnostic error'); } },
  });
  handle({ id: 'foreign' }, assistant(1, 1));
  assert.equal(observed, 0);
  const emit = (type, data) => handle({ id: 'local' }, { type, data });
  emit('turn/start', { turn: 1 });
  emit('user/message', { id: 'id', source: { kind: 'user' } });
  emit('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'ok' }] } });
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(observed > 0);
  assert.deepEqual(sent, ['ok']);
});

test('首步前被拦截的回合单独记录，不能补算迟到步骤或泄漏来源信息', () => {
  const monitor = createQqDiagnostics({});
  monitor.reset(true);
  const routes = createReplyRoutes();
  const record = { replyRoutes: routes };
  const finish = (turn, kind) => monitor.observe(record, {
    type: 'turn/end', data: { turn, reason: { kind, error: 'secret' } },
  });
  routes.start(1);
  finish(1, 'blocked');
  finish(1, 'error');
  monitor.observe(record, assistant(1, 1, { totalTokens: 20 }));
  routes.start(2);
  routes.claim({ source: { kind: 'schedule' } });
  routes.register('secret', { targetId: 'secret' });
  routes.claim({ id: 'secret', source: { kind: 'user' } });
  finish(2, 'error');
  const { context } = monitor.snapshot();
  assert.deepEqual(context.steps, []);
  assert.deepEqual(context.turns.map(t => [t.route, t.outcome, t.hasAssistant]), [
    ['unclaimed', 'blocked', false], ['mixed', 'error', false],
  ]);
  assert.doesNotMatch(JSON.stringify(context), /secret/);
  for (let i = 3; i <= context.limit + 1; i++) finish(i, 'other');
  assert.equal(monitor.snapshot().context.turns.length, context.limit);
  assert.equal(monitor.snapshot().context.turns[0].turn, 2);
  monitor.reset(false);
  assert.deepEqual(monitor.snapshot().context.turns, []);
});

test('首步前拒绝只向明确归档且单独取出的 QQ 原消息提示一次', async () => {
  let archived = true;
  const sent = [];
  const routes = createReplyRoutes();
  const record = { replyRoutes: routes, isArchived: () => archived };
  const handler = createOutboundHandler({
    manager: { findBySessionId: () => record },
    getBot: () => ({ async sendMarkdown(target, text) { sent.push([target.msgId, text]); } }),
  });
  const emit = (type, turn, data = {}) => handler({ id: 'test' }, { type, data: { turn, ...data } });
  const end = (turn, kind = 'blocked') => emit('turn/end', turn, { reason: { kind } });
  const claim = (turn, id, kind = 'user') => routes.inboxClaimed(turn, { id, source: { kind } });
  for (const id of ['pending', 'mixed', 'cancel', 'other', 'step', 'archive']) {
    routes.register(id, { scope: 'group', targetId: 'G1', msgId: id });
  }
  emit('turn/start', 1);
  claim(1, 'web');
  end(1);
  emit('turn/start', 2);
  claim(2, 'mixed');
  claim(2, 'schedule', 'schedule');
  end(2);
  emit('turn/start', 3);
  claim(3, 'cancel');
  end(3, 'aborted');
  archived = false;
  emit('turn/start', 4);
  claim(4, 'other');
  end(4);
  archived = true;
  emit('turn/start', 5);
  claim(5, 'step');
  emit('step/start', 5);
  end(5);
  emit('turn/start', 6);
  claim(6, 'archive');
  end(5);
  assert.equal(routes.target(), null);
  end(6);
  end(6);
  emit('turn/start', 7);
  claim(7, 'mixed');
  end(7);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'archive');
  assert.match(sent[0][1], /归档.*恢复/);
});

test('旧发送结果不能污染重启后重用相同会话编号的新回合', async () => {
  const diagnostics = createQqDiagnostics({});
  const record = { replyRoutes: createReplyRoutes() };
  const first = Promise.withResolvers();
  const bot = { sendMarkdown: async target => target.msgId === 'old' ? first.promise : {} };
  const handle = createOutboundHandler({
    diagnostics, manager: { findBySessionId: () => record }, getBot: () => bot, stats: {},
  });
  const emit = (type, data) => handle({ id: 'session' }, { type, data });
  const start = id => {
    diagnostics.reset(true);
    record.replyRoutes.register(id, { scope: 'c2c', targetId: 'private', msgId: id });
    emit('turn/start', { turn: 1 });
    emit('user/message', { id, source: { kind: 'user' } });
    emit('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'hi' }] } });
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
  };
  start('old');
  assert.equal(diagnostics.snapshot().context.turns[0].delivery.finishedAt, null);
  diagnostics.reset(false);
  start('new');
  await new Promise(resolve => setImmediate(resolve));
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.context.turns[0].delivery.withoutReceipt, 1);
  first.resolve({ id: 'old-receipt' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(diagnostics.snapshot(), snapshot);
});

test('QQ 回合通知只传匿名引用和结果，迟到回执、重复结束与非 QQ 输入不发通知', async () => {
  const notices = [];
  const diagnostics = createQqDiagnostics({}, notice => notices.push(notice));
  const record = { replyRoutes: createReplyRoutes() };
  const pending = Promise.withResolvers();
  const handle = createOutboundHandler({
    diagnostics, manager: { findBySessionId: () => record }, stats: {},
    getBot: () => ({ sendMarkdown: target => target.msgId === 'old' ? pending.promise : {} }),
  });
  const emit = (type, data) => handle({ id: 'private-session' }, { type, data });
  const finish = () => emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
  function run(id) {
    diagnostics.reset(true);
    if (id) record.replyRoutes.register(id, { scope: 'group', targetId: 'private-group', msgId: id });
    emit('turn/start', { turn: 1 });
    emit('user/message', { id, source: { kind: 'user' } });
    emit('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'private-text' }] } });
    finish();
    return diagnostics.snapshot().context.turns[0].ref;
  }
  run(null);
  const old = run('old');
  assert.equal(notices.length, 0);
  const ref = run('new');
  assert.ok(ref && ref !== old);
  await new Promise(resolve => setImmediate(resolve));
  finish();
  pending.resolve({ id: 'private-receipt' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notices, [{ ref, result: 'withoutReceipt' }]);
});

test('当步工具诊断区分声明、调用与失败，不读取参数和结果正文', () => {
  const monitor = createQqDiagnostics({});
  monitor.reset(true);
  const tools = [{ name: 'memory_save', description: 'private-schema', parameters: {} }];
  const record = { agent: { session: { requestHeader: () => ({ tools }) } } };
  monitor.observe(record, assistant(1, 1));
  const call = { turn: 1, step: 1, callId: 'private-id', name: 'memory_save',
    get arguments() { throw new Error('不可读取参数'); } };
  const result = { turn: 1, step: 1, error: { code: 'UNKNOWN_TOOL', message: 'private-error' },
    message: { toolCallId: call.callId, isError: true, get content() { throw new Error('不可读取正文'); } } };
  for (let i = 0; i < 2; i++) {
    monitor.observe(record, { type: 'tool/call', data: call });
    monitor.observe(record, { type: 'tool/result', data: result });
  }
  monitor.observe(record, { type: 'tool/call', data: { turn: 1, step: 1, callId: '2', name: '/private/path' } });
  record.agent.session.requestHeader = () => { throw new Error('private-failure'); };
  monitor.observe(record, assistant(1, 2, { inputTokens: 10 }));
  monitor.observe(record, { type: 'tool/result', data: { ...result, error: null } });
  const { steps } = monitor.snapshot().context;
  assert.deepEqual(steps[0].tools, { names: ['memory_save'], schemaChars: JSON.stringify(tools).length });
  assert.deepEqual(steps[0].calls, [{ name: 'memory_save', status: 'unavailable' }, { name: null, status: 'pending' }]);
  assert.equal(steps[1].tools, null);
  assert.equal(steps[1].usage.inputTokens, 10);
  assert.doesNotMatch(JSON.stringify(steps), /private/);
});

test('提示分项只记录已观察的字符数，处理增量替换、撤销、压缩与空快照', () => {
  const monitor = createQqDiagnostics({});
  monitor.reset(true);
  const record = {};
  const observe = (type, data) => monitor.observe(record, { type, data });
  const system = (sections, text, reset = false) => observe('system/message', { message: {
    source: { kind: 'system-prompt', sections, reset }, content: [{ text }],
  } });
  const runtime = sections => observe('user/message', { source: { kind: 'runtime-context', form: 'snapshot', sections } });
  const guide = { name: 'qqbot:guide', state: 'active', contentIndex: 0 };
  system([guide], 'private', true);
  runtime([{ name: 'qqbot:memory', text: 'secret' }, { name: 'private', text: 'ignored' }]);
  observe('user/message', { source: { kind: 'user' }, get content() { throw new Error('不读聊天正文'); } });
  monitor.observe(record, assistant(1, 1));
  system([guide], 'new');
  monitor.observe(record, assistant(1, 2));
  system([{ ...guide, state: 'retired' }], 'notice');
  runtime([]);
  monitor.observe(record, assistant(1, 3));
  observe('compaction/summary', {});
  monitor.observe(record, assistant(1, 4));
  const { steps } = monitor.snapshot().context;
  assert.deepEqual(steps.map(s => s.promptChars?.guide), [7, 3, 0, undefined]);
  assert.deepEqual(steps.map(s => s.promptChars?.memory), [6, 6, 0, undefined]);
  assert.doesNotMatch(JSON.stringify(steps), /private|secret|notice|ignored/);
});

test('激活分项仅匹配本步声明，冷备不继承分组，设置读取失败时保留工具', () => {
  const monitor = createQqDiagnostics({});
  const tools = ['read', 'glob', 'grep'].map(name => ({ name }));
  const state = { activationSnapshot: () => ({
    tiers: { read: 'passive', glob: 'cold', grep: 'active' },
    groups: ['workspace_read'], tools: ['not_declared'],
  }) };
  const record = { state, agent: { session: { requestHeader: () => ({ tools }) } } };
  monitor.observe(record, { type: 'step/start', data: { turn: 1, step: 1 } });
  state.activationSnapshot = () => { throw new Error('private-config'); };
  monitor.observe(record, assistant(1, 1));
  monitor.observe(record, { type: 'step/start', data: { turn: 1, step: 2 } });
  monitor.observe(record, assistant(1, 2));
  const { steps } = monitor.snapshot().context;
  assert.deepEqual(steps[0].tools.activation, { read: 'group', glob: 'unknown', grep: 'active' });
  assert.equal(steps[1].tools.activation, undefined);
  assert.deepEqual(steps[1].tools.names, ['read', 'glob', 'grep']);
  assert.doesNotMatch(JSON.stringify(steps), /private-config|not_declared/);
});

test('工具结果只给成功调用打时间，拒绝分类不保留原始原因及调用标识', () => {
  const monitor = createQqDiagnostics({});
  const record = { agent: { session: { requestHeader: () => ({ tools: [{ name: 'read' }] }) } } };
  monitor.observe(record, assistant(1, 1));
  for (const code of [null, 'BUDDY_WORKSPACE', 'APPROVAL_REJECTED', 'private-error']) {
    const id = 'private-' + code;
    const data = { turn: 1, step: 1 };
    monitor.observe(record, { type: 'tool/call', data: { ...data, callId: id, name: 'read' } });
    monitor.observe(record, { type: 'tool/result', data: { ...data, message: { toolCallId: id, isError: !!code },
      error: code ? { code, message: '/private/details' } : undefined } });
  }
  const { calls } = monitor.snapshot().context.steps[0];
  assert.ok(calls[0].successAt > 0);
  assert.deepEqual(calls.map(c => c.status), ['ok', 'workspace', 'approvalRejected', 'failed']);
  assert.ok(calls.slice(1).every(c => c.successAt === undefined));
  assert.doesNotMatch(JSON.stringify(calls), /private/);
});

test('四档观察沿用旧配置优先级，声明顺序和激活集不变', () => {
  const monitor = createQqDiagnostics({});
  const tools = ['qqbot_enable', 'memory_save', 'read', 'glob', 'web_search'].map(name => ({ name }));
  const active = { tiers: { workspace: 'passive', glob: 'cold', web_search: 'active' },
    tools: ['glob'], groups: ['workspace_read'] };
  const record = { state: { activationSnapshot: () => active }, agent: { session: { requestHeader: () => ({ tools }) } } };
  const before = JSON.stringify({ tools, active });
  monitor.observe(record, { type: 'step/start', data: { turn: 1, step: 1 } });
  monitor.observe(record, assistant(1, 1));
  const step = monitor.snapshot().context.steps[0];
  assert.equal(JSON.stringify({ tools, active }), before);
  assert.deepEqual(step.tools.names, tools.map(t => t.name));
  assert.deepEqual(step.tools.levels, { qqbot_enable: 'L0', memory_save: 'L1', read: 'L2', glob: 'L3', web_search: 'L1' });
  active.tiers.qqbot_enable = 'cold';
  monitor.observe(record, { type: 'step/start', data: { turn: 1, step: 2 } });
  monitor.observe(record, assistant(1, 2));
  assert.equal(monitor.snapshot().context.steps[1].tools.levels.qqbot_enable, 'L3');
  assert.equal(step.tools.levels.qqbot_enable, 'L0');
});

function leaseRig(monitor = createQqDiagnostics({})) {
  let turn = 0;
  const tiers = { memory_save: 'cold', web_search: 'passive', read: 'passive', write: 'passive', qqbot_generate_image: 'passive' };
  const names = [...Object.keys(tiers), 'qqbot_enable', 'member_lookup'];
  const state = { activationSnapshot: () => ({ tiers, groups: ['workspace_read', 'workspace_write', 'imagegen'],
    tools: ['memory_save', 'web_search'] }) };
  const record = { state, replyRoutes: createReplyRoutes(), agent: { session: {
    requestHeader: () => ({ tools: names.map(name => ({ name })) }),
  } } };
  function input({ route = 'qq', outcome = 'completed', results = [null] } = {}) {
    turn++;
    const routes = record.replyRoutes;
    routes.start(turn);
    if (route === 'qq' || route === 'mixed') routes.register('id', { targetId: 'private' });
    routes.claim({ source: { kind: 'user' }, id: 'id' });
    if (route === 'mixed') routes.claim({ source: { kind: 'user' }, id: 'other' });
    const emit = (type, data) => monitor.observe(record, { type, data: { turn, ...data } });
    results.forEach((status, i) => {
      const step = i + 1;
      emit('step/start', { step });
      monitor.observe(record, assistant(turn, step));
      if (!status) return;
      emit('tool/call', { step, name: 'memory_save', callId: 'private' });
      emit('tool/result', { step, message: { toolCallId: 'private', isError: status !== 'ok' } });
    });
    const end = () => emit('turn/end', { reason: { kind: outcome } });
    const entry = end();
    end(); // 重放结束事件
    return entry.leaseObservation;
  }
  return { monitor, input, names, tiers };
}

test('租期观察：每次完成的 QQ 输入只计一轮，失败、混合和宿主输入不续期', () => {
  const { input, monitor } = leaseRig();
  const first = input({ results: [null, 'ok', null] });
  assert.equal(first.completedInputs, 1);
  assert.deepEqual(first.items.map(item => item.name), ['memory_save', 'web_search', 'read', 'write', 'qqbot_generate_image']);
  const cold = obs => obs.items[0];
  assert.equal(cold(first).basis, 'success');
  assert.equal(cold(first).idleInputs, 0);
  for (const route of ['host', 'mixed']) assert.equal(input({ route, results: ['ok'] }), undefined);
  assert.equal(input({ outcome: 'aborted', results: ['ok'] }), undefined);
  assert.equal(cold(input({ results: ['failed', null] })).idleInputs, 1);
  const expired = input();
  assert.equal(expired.completedInputs, 3);
  assert.equal(cold(expired).candidate, true);
  assert.equal(cold(input({ results: ['ok'] })).candidate, false);
  assert.equal(cold(first).candidate, false);
  assert.equal(cold(leaseRig(monitor).input()).idleInputs, 0);
  monitor.reset(true);
  assert.equal(input().completedInputs, 1);
});

test('租期观察：按时间或轮次标记，撤权后消失，恢复声明重新计时', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const { input, names } = leaseRig();
  const first = input();
  assert.deepEqual(first.items.map(x => [x.inputLimit, x.minuteLimit]), [[2,5], [5,10], [8,20], [5,15], [3,10]]);
  t.mock.timers.tick(5 * 60000);
  assert.deepEqual(input().items.map(x => x.candidate), [true, false, false, false, false]);
  names.shift();
  assert.equal(input().items.some(x => x.name === 'memory_save'), false);
  names.unshift('memory_save');
  assert.equal(input().items[0].candidate, false);
  assert.equal(input().items.find(x => x.name === 'qqbot_generate_image').candidate, true);
});

test('租期观察：超过保留窗口不推算缺失的成功调用，下一轮重新观察', () => {
  const { input, monitor } = leaseRig();
  input();
  const results = ['ok', ...Array(100).fill(null)];
  assert.equal(input({ results }), undefined);
  const next = input();
  assert.equal(next.completedInputs, 3);
  assert.equal(next.items[0].idleInputs, 0);
  assert.equal(next.items[0].candidate, false);
  const { context } = monitor.snapshot();
  assert.equal(context.steps.length, 100);
  assert.doesNotMatch(JSON.stringify(context), /private/);
});
