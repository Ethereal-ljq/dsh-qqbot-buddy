/**
 * host/llm 的 one-shot 契约：文本 / 多模态 / 失败降级。
 * 用假 llm 服务（llm.stream 返回异步块）验证入参形状，不依赖真实模型。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createOneShot } from '../lib/host/llm.js';

function fakeCtx({ chunks = null, error = null } = {}) {
  const calls = [];
  const llm = {
    stream(options) {
      calls.push(options);
      if (error) throw error;
      return (async function* gen() {
        // dsh-llm 的真实块形状：{type:'text-delta', index, text} + 可选的 finish
        for (const chunk of chunks || [{ type: 'text-delta', index: 0, text: '你好' }]) yield chunk;
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  return { calls, ctx: { get: (name) => (name === 'llm' ? llm : undefined) } };
}

test('纯文本生成：返回拼接后的文本', async () => {
  const { ctx, calls } = fakeCtx({
    chunks: [{ type: 'text-delta', index: 0, text: '第一段' }, { type: 'text-delta', index: 0, text: '第二段' }],
  });
  const one = createOneShot({ ctx });
  const result = await one.generate({ prompt: '写点什么', maxTokens: 64 });
  assert.equal(result.ok, true);
  assert.equal(result.text, '第一段第二段');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxTokens, 64);
  const content = calls[0].messages[0].content;
  assert.equal(content.length, 1);
  assert.equal(content[0].type, 'text');
});

test('多模态生成：images 变成 image block 且在文本前', async () => {
  const { ctx, calls } = fakeCtx();
  const one = createOneShot({ ctx });
  const ref = { id: 'att_1', mediaType: 'image/png' };
  const result = await one.generate({ prompt: '描述这张图', images: [ref], system: '你是视觉助手' });
  assert.equal(result.ok, true);
  const content = calls[0].messages[0].content;
  assert.equal(content[0].type, 'image');
  assert.deepEqual(content[0].attachment, ref);
  assert.equal(content[1].type, 'text');
  assert.match(content[1].text, /你是视觉助手/);
  assert.match(content[1].text, /描述这张图/);
});

test('system 折叠进提示词、空 prompt 直接失败', async () => {
  const { ctx, calls } = fakeCtx();
  const one = createOneShot({ ctx });
  const empty = await one.generate({ prompt: '   ' });
  assert.equal(empty.ok, false);
  assert.equal(calls.length, 0);
});

test('llm 服务缺失与流错误都降级为 ok:false', async () => {
  const missing = createOneShot({ ctx: { get: () => undefined } });
  const a = await missing.generate({ prompt: 'x' });
  assert.equal(a.ok, false);
  assert.match(a.error, /llm/);

  const { ctx } = fakeCtx({ error: new Error('boom') });
  const one = createOneShot({ ctx });
  const b = await one.generate({ prompt: 'x' });
  assert.equal(b.ok, false);
  assert.match(b.error, /boom/);
});

test('旁路生成按次读取 DSH 默认模型，显式配置只覆盖相应字段', async () => {
  const { ctx, calls } = fakeCtx();
  const defaults = { provider: 'host', model: 'a', reasoningEffort: 'high' };
  ctx.agentDefaultModel = { currentSelection: () => defaults };
  const one = createOneShot({ ctx });
  for (const options of [{}, { reasoningEffort: 'low' }, { model: 'b' },
    { provider: 'custom', model: 'c' }, { provider: 'custom' }]) {
    await one.generate({ prompt: 'test', ...options });
  }
  defaults.model = 'new';
  await one.generate({ prompt: 'test' });
  assert.deepEqual(calls.map(c => [c.provider, c.model, c.reasoningEffort]), [
    ['host', 'a', 'high'], ['host', 'a', 'low'], ['host', 'b', undefined],
    ['custom', 'c', undefined], ['custom', undefined, undefined], ['host', 'new', 'high'],
  ]);
});

test('宿主模型服务读取失败时保留传入的模型配置', async () => {
  const { ctx, calls } = fakeCtx();
  ctx.agentDefaultModel = { currentSelection() { throw new Error('unavailable'); } };
  await createOneShot({ ctx }).generate({ prompt: 'test', model: 'explicit', reasoningEffort: 'low' });
  assert.equal(calls[0].model, 'explicit');
  assert.equal(calls[0].reasoningEffort, 'low');
  assert.equal(calls[0].provider, undefined);
});

test('手动提炼只读取目标会话，缺少会话时按配置档和 DSH 默认模型解析', async () => {
  const { resolvePeerModelRoute } = await import('../lib/host/llm.js');
  const defaults = { provider: 'host', model: 'default' };
  const profile = { provider: 'profile', model: 'configured' };
  const previous = { provider: 'previous', model: 'old' };
  const selected = { provider: 'selected', model: 'active' };
  const ctx = { agentDefaultModel: { currentSelection: () => defaults } };
  const session = { requestHeader: () => ({ config: previous }) };
  let reads = 0;
  const sessions = new Map([
    ['group:other', { agent: { session: { requestHeader() { reads++; return { config: previous }; } } } }],
    ['group:target', { agent: { session, model: { current: () => selected } } }],
    ['c2c:legacy', { agent: { session } }],
  ]);
  assert.deepEqual(resolvePeerModelRoute(ctx, sessions, 'group:target', { model: profile }), selected);
  assert.deepEqual(resolvePeerModelRoute(ctx, sessions, 'c2c:legacy'), previous);
  assert.deepEqual(resolvePeerModelRoute(ctx, sessions, 'group:cold', { model: profile }), profile);
  assert.deepEqual(resolvePeerModelRoute(ctx, sessions, 'console'), defaults);
  assert.equal(resolvePeerModelRoute(ctx, sessions, 'console', { model: { provider: 'custom' } }), null);
  assert.equal(resolvePeerModelRoute({}, undefined, 'group:cold'), null);
  assert.equal(reads, 0);
});
