// 由 verify-agent-loop.mjs --care-only 放入一次性 HOME。所有消息、模型与 QQ 回执均为合成数据。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { routes } from './node_modules/dsh-qqbot-buddy/lib/console/api/bots.js';

export async function runCare({ ctx, model, phase, setup, attach, qq, peer, runtime }) {
  if (phase === 'care-pressure' || phase === 'care-custom') return pressure({ model, setup, peer, runtime, custom: phase === 'care-custom' });
  const stateFile = new URL('./care.json', import.meta.url);
  const policyTest = phase.startsWith('care-policy');
  const seed = phase === 'care-seed' || phase === 'care-policy';
  if (policyTest) {
    const resolve = model.resolveModel.bind(model);
    model.resolveModel = async (...args) => ({ ...await resolve(...args), context: { contextWindow: 200000 }, defaultMaxTokens: 8000 });
  }
  const saved = seed ? null : JSON.parse(readFileSync(stateFile));
  const { instance, sent } = seed ? setup('care') : attach(runtime.host, saved.botId);
  const botId = instance.id;
  const { agent, sessionId } = await instance.getOrCreate(peer);
  const session = agent.session;
  if (saved) assert.equal(sessionId, saved.sessionId);
  const api = (body, id = botId) => {
    const method = body.action === 'list' ? 'GET' : 'POST';
    const route = routes.find(r => r.path === '/api/bots/:id/context' && r.method === method);
    return route.handler({ params: { id }, body, deps: { getHost: () => runtime.host } });
  };
  const { sessions } = await api({ action: 'list' });
  assert.equal(sessions.length, 1);
  const { id } = sessions[0];
  const inspect = () => api({ action: 'inspect', id });
  const act = (action, preview) => api({ action, revision: preview.revision, id });
  const tools = () => session.deriveMessages().filter(m => m.role === 'tool');
  const flush = async () => assert.ok(await ctx.get('sessions').flush(session));
  const turn = async input => { await qq(instance, input); await instance.whenIdle(peer); };
  if (policyTest) {
    const custom = { thresholdPercent: 60, retainPercent: 12 };
    const original = { thresholdPercent: 80, retainPercent: 16 };
    const health = () => api({ action: 'health', ids: [id] });
    const initial = await inspect();
    assert.deepEqual(initial.policy.active, seed ? original : custom, JSON.stringify(initial.policy));
    assert.equal(initial.policy.pending, false);
    if (seed) {
      await turn('original-synthetic-input');
      const bound = runtime.config.createProfile(botId, { data: { compaction: custom } });
      runtime.config.upsertBinding(botId, 'qq:' + peer, bound.id);
      assert.equal((await instance.getOrCreate(peer)).agent, agent);
      const other = setup('isolated').instance;
      await assert.rejects(api({ action: 'health', ids: [id] }, other.id), { status: 404 });
      assert.equal(other.sessions.size, 0);
      await flush();
      writeFileSync(stateFile, JSON.stringify({ botId, sessionId }));
    } else {
      assert.ok(session.deriveMessages().some(m => m.content.some(b => b.text?.includes('original-synthetic-input'))));
    }
    const seq = session.seq;
    const result = await health();
    const row = result.sessions[0];
    assert.deepEqual(row.policy.active, seed ? original : custom);
    assert.deepEqual(row.policy.configured, custom);
    assert.equal(row.policy.pending, seed);
    assert.deepEqual(row.issues, seed ? ['pending'] : []);
    assert.deepEqual(row.policy.budget, seed ? { threshold: 126464, retain: 30720 } : { threshold: 120000, retain: 23040 });
    assert.doesNotMatch(JSON.stringify(result), /original-synthetic-input|group:fixture|revision/);
    assert.equal(session.seq, seq);
    assert.equal(model.calls, seed ? 1 : 0);
    assert.equal(sent.length, seed ? 1 : 0);
    if (!seed) {
      await turn('same-session');
      assert.equal(sent.length, 1);
      assert.equal(agent.session.header.id, saved.sessionId);
    }
    return { pending: row.policy.pending, budget: row.policy.budget, replies: sent.length };
  }
  if (seed) {
    runtime.messages.save({ botId, peer, senderName: 'fixture-name', content: '文'.repeat(199) + '🌞尾', messageId: 'old' });
    model.script = function* () {
      if (model.calls === 1) yield { type: 'tool-call-delta', index: 0, name: 'chat_history_recent', id: 'fixture-history', argumentsDelta: '{}' };
      else yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'usage', usage: { inputTokens: 8, cacheReadTokens: 120, cacheWriteTokens: 4, outputTokens: 2 } };
      yield { type: 'finish', reason: { kind: model.calls === 1 ? 'tool-calls' : 'stop' } };
    };
    await turn('synthetic-history '.repeat(350));
    assert.equal(tools()[0].content[0].text.isWellFormed(), false);
    await flush();
    writeFileSync(stateFile, JSON.stringify({ botId, sessionId }));
    return { damaged: true };
  }
  const review = await inspect();
  assert.doesNotMatch(JSON.stringify(review), /fixture-name|synthetic-history|文文|group:fixture/);
  if (phase === 'care-verify') {
    assert.equal(review.damaged, 0);
    assert.equal(review.lastCompact?.failed, false);
    assert.ok(review.lastCompact.count > 0);
    assert.equal((await session.readEvents()).filter(e => e.type === 'tool/call').length, 1);
    await turn('resume-after-compact');
    assert.deepEqual(sent, [['resume-after-compact', 'response-1']]);
    return { resumedWithSummary: true, replies: sent.length };
  }
  if (phase === 'care-rollback') {
    assert.equal(review.damaged, 1);
    assert.equal(tools()[0].content[0].text.isWellFormed(), false);
    assert.equal(model.calls, 0);
    return { originalRestored: true };
  }
  if (phase === 'care-repair') {
    assert.equal(review.damaged, 1, JSON.stringify(review));
    assert.equal(review.lastInput, 132);
    assert.equal(review.canRepair, true);
    assert.equal(review.canCompact, false);
    await assert.rejects(api({ id, action: 'inspect' }, setup('isolated').instance.id), { status: 404 });
    await assert.rejects(act('compact', review), { status: 409 });
    const snapshot = await ctx.get('sessionPersistence').stat(session.header.id);
    const original = readFileSync(snapshot.location.path);
    const pending = await inspect();
    assert.equal((await act('repair', pending)).result, 'pending');
    await assert.rejects(act('repair', pending), { status: 409 });
    assert.equal((await act('cancel', await inspect())).result, 'cancelled');
    assert.equal((await act('repair', await inspect())).result, 'pending');
    const { backup, until } = await inspect();
    assert.ok(until > Date.now());
    const copy = join(runtime.paths.dataDir, 'backups/sessions', backup, basename(snapshot.location.path));
    assert.deepEqual(readFileSync(copy), original);
    assert.equal(statSync(copy).mode & 0o777, 0o600);
    assert.deepEqual(readFileSync(snapshot.location.path), original);
    assert.equal(model.calls, 0);
    assert.equal(sent.length, 0);
    const before = tools()[0];
    await turn('recovered');
    assert.equal(model.calls, 1);
    assert.equal(sent.length, 1);
    assert.equal(tools().length, 1);
    assert.equal(tools()[0].toolCallId, before.toolCallId);
    assert.equal(tools()[0].content[0].text, before.content[0].text.toWellFormed());
    assert.equal((await inspect()).damaged, 0);
    assert.equal((await session.readEvents()).filter(e => e.type === 'tool/call').length, 1);
    await flush();
    writeFileSync(stateFile, JSON.stringify({ botId, sessionId, backup }));
    return { backup: true, sent: sent.length, calls: model.calls };
  }
  assert.equal(review.damaged, 0);
  assert.equal(review.canCompact, true, JSON.stringify(review));
  await turn('additional history '.repeat(200));
  await assert.rejects(act('compact', review), { status: 409 });
  assert.equal((await act('compact', await inspect())).result, 'compacted');
  const compacted = await inspect();
  assert.ok(compacted.lastCompact.count > 0);
  assert.equal(compacted.lastCompact.manual, true);
  assert.equal(sent.length, 1);
  await turn('after-compact');
  assert.equal(sent.length, 2);
  await flush();
  return { compacted: compacted.lastCompact.count, sent: sent.length };
}

// 探针只改变临时适配器的容量和用量，不主动调用 /compact。
async function pressure({ model, setup, peer, runtime, custom }) {
  const contextWindow = custom ? 200000 : 128000;
  const inputTokens = custom ? 122000 : 105000;
  const resolve = model.resolveModel.bind(model);
  model.resolveModel = async (...args) => ({ ...await resolve(...args), context: { contextWindow }, ...(custom ? { defaultMaxTokens: 8000 } : {}) });
  const { instance, sent, diagnostics } = setup('pressure');
  if (custom) runtime.config.patchSettings(instance.id, { compaction: { thresholdPercent: 60, retainPercent: 12 } });
  const { agent } = await instance.getOrCreate(peer);
  const care = body => runtime.host.sessionCare(instance.id, body);
  const { id } = (await care({ action: 'list' })).sessions[0];
  const inspect = () => care({ action: 'inspect', id });
  const inputs = [];
  let summaries = 0;
  model.script = function* (request) {
    const summary = request.purpose === 'compaction';
    if (summary) summaries++;
    else inputs.push(request.messages.flatMap(m => m.content).map(b => b.text).join(' '));
    yield { type: 'text-delta', index: 0, text: summary ? 'SUMMARY_RETAINED' : 'ok' };
    yield { type: 'usage', usage: { inputTokens: !summary && inputs.length === 2 ? inputTokens : 100, outputTokens: 2 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const turn = async text => {
    const msgId = 'turn-' + inputs.length;
    const result = await instance.followup(peer, { text, replyTarget: { scope: 'group', targetId: 'fixture', msgId } });
    assert.equal(result.ok, true);
    await instance.whenIdle(peer);
  };
  await turn('OLD_CONTEXT ' + 'old '.repeat(64000));
  await turn('RECENT_CONTEXT ' + 'new '.repeat(26000));
  const before = await inspect();
  assert.equal(before.window, contextWindow);
  assert.equal(before.lastInput, inputTokens);
  if (custom) {
    // 比自定义触发点高，但仍未达到该窗口下的默认触发点。
    assert.ok(before.estimated >= 120000 && before.estimated < 126464);
    assert.deepEqual((await care({ action: 'health', ids: [id] })).sessions[0].issues, ['high']);
  }
  assert.equal(summaries, 0);
  await turn('after-pressure');
  const after = await inspect();
  assert.equal(summaries, 1, JSON.stringify(after));
  assert.equal(after.lastCompact.manual, false);
  assert.equal(after.lastCompact.failed, false);
  assert.ok(after.estimated < before.estimated);
  if (custom) assert.deepEqual((await care({ action: 'health', ids: [id] })).sessions[0].issues, []);
  assert.ok(inputs[2].includes('SUMMARY_RETAINED') && inputs[2].includes('RECENT_CONTEXT') && !inputs[2].includes('OLD_CONTEXT'));
  assert.deepEqual(diagnostics.snapshot().context.turns.map(t => t.route), ['qq', 'qq', 'qq']);
  assert.deepEqual(sent, [['turn-0', 'ok'], ['turn-1', 'ok'], ['turn-2', 'ok']]);
  assert.equal(agent.session.header.id, instance.sessions.get(peer).sessionId);
  return { summaries, before: before.estimated, after: after.estimated, replies: sent.length };
}
