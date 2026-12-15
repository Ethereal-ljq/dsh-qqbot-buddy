import assert from 'node:assert/strict';
import test from 'node:test';
import { createQqDiagnostics } from '../lib/qq/diagnostics.js';
import { createOneShot } from '../lib/host/llm.js';
import { routes } from '../lib/console/api/bots.js';

const diagnostics = routes.find(r => r.path.endsWith('/diagnostics')).handler;
const query = (id, oneShot, monitor) => diagnostics({ params: { id }, deps: {
  config: { getBot: () => ({ id }) }, getRuntime: () => ({ oneShot }),
  getHost: () => ({ runtimeOf: () => ({ transport: { diagnostics: () => monitor?.snapshot() } }) }),
} });

test('模型预算：按响应来源归属，使用覆盖数区分缺值与零，四档加标点对账', () => {
  const monitor = createQqDiagnostics({});
  const tools = [{"name":"qqbot_enable"},{"name":"memory_save","description":"记忆🌙"},{"name":"read"},{"name":"glob"}];
  const original = structuredClone(tools);
  const record = { state: { activationSnapshot: () => ({ tiers: { glob: 'cold' }, groups: [], tools: [] }) },
    agent: { session: { requestHeader: () => ({ config: { provider: 'wrong', model: 'wrong' }, tools }) } },
    replyRoutes: { target: () => null, disposition: () => 'unmatched' } };
  function emit(step, model, usage) {
    monitor.observe(record, { type: 'step/start', data: { turn: 1, step } });
    const source = { kind: 'model', provider: 'fixture', model, replayState: 'secret' };
    const event = { type: 'assistant/message', data: { turn: 1, step, usage, message: { source,
      get content() { throw Error('must not read'); } }, get stream() { throw Error('must not read'); } } };
    monitor.observe(record, event);
    monitor.observe(record, event);
    source.model = 'wrong';
  }
  emit(1, 'a', { inputTokens: 7, totalTokens: 10 });
  emit(2, 'a', { totalTokens: 4 });
  emit(3, 'a', { inputTokens: 0 });
  emit(4, 'org/b', { cacheReadTokens: 8 });
  emit(5, '/home/private/key', {});
  monitor.observe(record, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } });
  const { steps, usageGroups } = monitor.snapshot().context;
  assert.equal(steps.length, 5);
  assert.deepEqual(steps[0].modelRoute, { provider: 'fixture', model: 'a' });
  assert.equal(steps[4].modelRoute, null);
  assert.deepEqual(usageGroups[0], { source: 'unmatched', modelRoute: steps[0].modelRoute, samples: 3,
    totals: { inputTokens: 7, totalTokens: 14 }, coverage: { inputTokens: 2, totalTokens: 2 } });
  assert.equal(usageGroups[1].modelRoute.model, 'org/b');
  assert.equal(usageGroups[1].totals.totalTokens, undefined);
  assert.deepEqual(steps[0].tools.levelChars, { L0: 23, L1: 43, L2: 15, L3: 15, punctuation: 5 });
  assert.equal(steps[0].tools.schemaChars, 101);
  assert.deepEqual(tools, original);
  assert.doesNotMatch(JSON.stringify(monitor.snapshot()), /secret|wrong|private|记忆/);
});

test('模型预算：旁路按机器人和任务分开，失败流仍记录已上报用量，不能进入模型参数', async () => {
  const calls = [];
  const one = createOneShot({ ctx: { llm: { async *stream(opts) {
    calls.push(opts);
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: null } };
    if (calls.length === 2) throw Error('private');
    yield { type: 'text-delta', index: 0, text: 'private' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } } } });
  for (const [botId, task] of [['a','daily-report'],['a','daily-report'],['a','relation'],['b','vision']]) {
    await one.generate({ botId, plugin: 'dsh-qqbot-buddy:' + task, provider: 'fixture', model: 'test', prompt: 'private' });
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every(opts => !('botId' in opts)));
  const a = query('a', one);
  assert.equal(a.context, null);
  assert.equal(a.sideUsage.groups.length, 2);
  const daily = a.sideUsage.groups.find(row => row.source === 'daily-report');
  assert.deepEqual(daily.totals, { inputTokens: 6 });
  assert.equal(daily.samples, 2);
  assert.equal(daily.modelRoute.model, 'test');
  assert.doesNotMatch(JSON.stringify(a), /private|vision/);
  assert.deepEqual(query('b', one).sideUsage.groups.map(x => x.source), ['vision']);
  one.dropUsage('a');
  assert.deepEqual(query('a', one).sideUsage.groups, []);
});

test('旁路预算：推理档位降级的两次请求各计一次，重复读取不改样本，窗口按 Bot 淘汰', async () => {
  const one = createOneShot({ ctx: { llm: { async *stream(opts) {
    if (opts.reasoningEffort) throw Object.assign(Error('unsupported'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
    yield { type: 'usage', usage: { inputTokens: 0 } };
    yield { type: 'text-delta', index: 0, text: 'ok' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } } } });
  const options = { botId: 'b', plugin: 'dsh-qqbot-buddy:memory-collect', prompt: 'private', provider: 'local', model: 'old' };
  const result = await one.generate({ ...options, reasoningEffort: 'high' });
  assert.equal(result.ok, true);
  assert.equal(result.reasoningEffortFallback, true);
  const [group] = one.usageFor('b').groups;
  assert.equal(group.samples, 2);
  assert.deepEqual(group.coverage, { inputTokens: 1 });
  group.totals.inputTokens = 10;
  assert.equal(one.usageFor('b').groups[0].totals.inputTokens, 0);
  for (let i = 0; i < 100; i++) await one.generate({ ...options, model: 'new' });
  assert.deepEqual(one.usageFor('b').groups.map(g => [g.modelRoute.model, g.samples]), [['new', 100]]);
});

test('按需发现试验：使用同一授权目录比较内联索引与单次检索的字符开销', async t => {
  const { buildToolIndexLines } = await import('../lib/tools/index-guide.js');
  const { buildToolGuide } = await import('../lib/host/tools.js');
  const settings = { tools: { capabilities: { workspace_read: true, workspace_write: true },
    tiers: { glob: 'cold' }, deny: ['edit'] } };
  const knownNames = new Set(['read', 'write', 'edit', 'glob']);
  const lines = buildToolIndexLines({ settings, knownNames });
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines.join(' '), /\b(edit|glob|grep)\b/);
  const tools = [{ name: 'qqbot_enable' }];
  const guide = buildToolGuide({ settings, tools, knownNames });
  const before = structuredClone({ tools, settings, guide });
  const monitor = createQqDiagnostics({});
  const record = { agent: { session: { requestHeader: () => ({ tools }) } } };
  const section = { name: 'qqbot:guide', state: 'active', contentIndex: 0 };
  monitor.observe(record, { type: 'system/message', data: { message: {
    source: { kind: 'system-prompt', reset: true, sections: [section] }, content: [{ text: guide }],
  } } });
  monitor.observe(record, { type: 'assistant/message', data: { turn: 1, step: 1 } });
  const { promptChars } = monitor.snapshot().context.steps[0];
  assert.equal(promptChars.guide, guide.length);
  assert.equal(promptChars.toolIndex, guide.match(/【按需能力】[\s\S]*?(?= 【工具调用规则】)/)[0].length);
  assert.deepEqual({ tools, settings, guide: buildToolGuide({ settings, tools, knownNames }) }, before);
  // 纯内存对照。未向宿主注册检索工具，不请求模型。
  const lookup = { name: 'qqbot_tools', description: '搜索可用的按需工具，使用 qqbot_enable 激活。',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } };
  const query = 'read';
  const matches = lines.filter(line => line.includes(query));
  assert.equal(matches.length, 1);
  const schema = JSON.stringify(lookup).length;
  const exchange = JSON.stringify({ name: lookup.name, arguments: { query } }).length + JSON.stringify(matches).length;
  t.diagnostic(JSON.stringify({ inline: promptChars.toolIndex, schema, exchange, total: schema + exchange }));
});

test('旁路预算：返回值与统计都保留未上报字段，缺少来源不跨任务猜测', async () => {
  const one = createOneShot({ ctx: { llm: { async *stream() {
    yield { type: 'usage', usage: { inputTokens: 0, cacheReadTokens: null, outputTokens: '2' } };
    yield { type: 'text-delta', index: 0, text: 'ok' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } } } });
  const result = await one.generate({ botId: 'b', prompt: 'test' });
  assert.deepEqual(result.usage, { inputTokens: 0 });
  assert.deepEqual(one.usageFor('b').groups, []);
});
