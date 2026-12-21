import assert from 'node:assert/strict';
import test from 'node:test';
import { routes } from '../lib/console/api/models.js';
import { generateDaily } from '../lib/reports/daily.js';
import { updateRelations } from '../lib/reports/relation.js';
import { planRevision } from '../lib/qq/image-revision.js';

const get = (path, deps, search = '') => routes.find(r => r.path === '/api/models/' + path).handler({ deps, query: new URLSearchParams(search) });
const reasoning = { efforts: [{ id: 'off', name: '关闭' }, { id: 'turbo', name: '增强' }], defaultEffort: 'turbo' };
const model = { provider: 'first', model: 'shared' };

test('推理强度沿用 DSH Web 目录，按供应商隔离同名模型，预设只返回可选标识', async () => {
  const rootCtx = {
    modelController: { catalog: () => ({ default: { ...model, reasoningEffort: 'off', secret: 'PRIVATE' }, groups: [
      { id: 'first', name: '甲', models: [{ id: 'shared', reasoning, hidden: 'PRIVATE' }] },
      { id: 'second', name: '乙', models: [{ id: 'shared' }] },
    ], failures: [{ message: 'PRIVATE' }] }) },
    agentPresets: { list: () => [{ id: 'ok', name: '标准', config: 'PRIVATE' }, { id: 'bad', broken: 'PRIVATE' }] },
  };
  const catalog = await get('llm', { rootCtx });
  assert.deepEqual(catalog.default, { ...model, reasoningEffort: 'off' });
  assert.deepEqual(catalog.models.map(m => m.reasoning), [reasoning, null]);
  assert.deepEqual(catalog.presets, [{ id: 'ok', name: '标准' }]);
  assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE/);
});

test('推理强度无 Web 控制器时按模型查询，单项失败保留目录且不泄露异常', async () => {
  const catalog = await get('llm', { rootCtx: { llm: {
    listProviders: () => [{ id: 'p' }], listModels: () => [{ id: 'good' }, { id: 'bad' }],
    resolveModelInfo(provider, id) {
      if (id === 'bad') throw Error('PRIVATE');
      return { reasoning };
    },
  } } });
  assert.deepEqual(catalog.models.map(m => m.reasoning), [reasoning, undefined]);
  assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE/);
});

test('推理强度诊断只读本档已加载会话，区分 Web 选择和上次请求', async () => {
  const record = { agent: { model: { current: () => ({ ...model, reasoningEffort: 'off', extra: 'PRIVATE' }) },
    session: { requestHeader: () => ({ config: { ...model, reasoningEffort: 'turbo', secret: 'PRIVATE' } }) } } };
  const sessions = new Map([['group:1', record], ['group:2', record]]);
  const result = await get('sessions', {
    config: { getProfile: () => ({ id: 'p', botId: 'b' }), resolveProfile: (_, peer) => ({ profile: { id: peer === 'group:1' ? 'p' : 'other' } }) },
    getHost: () => ({ runtimeOf: id => id === 'b' && { sessions } }),
  }, 'profile=p');
  assert.deepEqual(result.items.map(i => i.peer), ['group:1']);
  assert.equal(result.items[0].selection.reasoningEffort, 'off');
  assert.equal(result.items[0].last.reasoningEffort, 'turbo');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test('推理强度按任务独立，日报和关系评估重试仍保留所选值', async () => {
  const settings = { model: { ...model, reasoningEffort: 'high' }, daily: { minMessages: 1 }, relation: { enabled: true },
    taskModels: { daily: { reasoningEffort: 'off' }, relation: { reasoningEffort: 'turbo' }, imageRevision: { reasoningEffort: 'other' } } };
  const calls = [];
  const oneShot = { async generate(args) {
    calls.push(args.reasoningEffort);
    return { ok: true, text: '{', stopReason: 'max-tokens' };
  } };
  const input = { settings, oneShot, botId: 'b', peer: 'group:1', logger: {},
    flow: { list: () => Array.from({ length: 6 }, () => ({ senderId: 'me', content: '早安朋友' })) } };
  await generateDaily({ ...input, reports: { get: () => null, save: row => row } });
  await updateRelations({ ...input, members: { get: () => ({ profileJson: {} }) } });
  await planRevision({ ...input, job: { prompts: ['画猫'], refs: [] }, files: [], request: '改成蓝色', slots: {} });
  assert.deepEqual(calls, ['off', 'off', 'turbo', 'turbo', 'other']);
});
