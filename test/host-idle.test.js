import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, getRuntime } from '../lib/index.js';

test('会话闲置回收：只回收超时且不忙的 peer，DB 会话行保留', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-idle-'));
  const ctx = { get: () => undefined, effect: () => () => {} };
  await apply(ctx, {
    dataDir: tmp,
    workspaceRoot: tmp,
    autoStart: false,
    console: { enabled: false },
  });
  const rt = getRuntime();
  try {
    const bot = rt.config.createBot({ name: '闲置号', appId: '1', appSecret: 'x' });
    const instance = rt.host.ensureRuntime(bot.id);
    assert.ok(instance);
    let disposed = 0;
    const handle = { dispose: async () => { disposed += 1; } };
    instance.sessions.set('peer-old', { peer: 'peer-old', lastActivity: Date.now() - 120_000, busy: false, handle });
    instance.sessions.set('peer-new', { peer: 'peer-new', lastActivity: Date.now(), busy: false, handle });
    instance.sessions.set('peer-busy', { peer: 'peer-busy', lastActivity: Date.now() - 120_000, busy: true, handle });

    const count = await instance.disposeIdleSessions(60_000);
    assert.equal(count, 1);
    assert.equal(disposed, 1);
    assert.equal(instance.sessions.has('peer-old'), false);
    assert.equal(instance.sessions.has('peer-new'), true);
    assert.equal(instance.sessions.has('peer-busy'), true);

    assert.equal(await instance.disposeIdleSessions(0), 0, '0 = 不回收');
  } finally {
    try { await rt.host?.disposeAll?.(); } catch { /* ignore */ }
    try { rt.db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function idleFixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-activity-'));
  const ctx = { get: () => undefined, effect: () => () => {}, workspaceRegistry: { archivedSessionIds: [] } };
  await apply(ctx, { dataDir: tmp, workspaceRoot: tmp, autoStart: false, console: { enabled: false } });
  const rt = getRuntime();
  t.after(async () => {
    await rt.host.disposeAll();
    rt.db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const bot = rt.config.createBot({ name: '任务测试' });
  const instance = rt.host.ensureRuntime(bot.id);
  const peer = 'group:long';
  const record = { peer, sessionId: 'long', lastActivity: 1, agent: { followup() {} } };
  instance.sessions.set(peer, record);
  return { instance, peer, record, archived: ctx.workspaceRegistry.archivedSessionIds };
}

test('投递立即返回，准备中及 whenIdle 落定前不能回收，结束后重新计时', async t => {
  const { instance, peer, record } = await idleFixture(t);
  const entered = Promise.withResolvers();
  const prepare = Promise.withResolvers();
  const idle = Promise.withResolvers();
  instance.ensureAgentTools = () => { entered.resolve(); return prepare.promise; };
  record.agent.whenIdle = () => idle.promise;
  const delivery = instance.followup(peer, { text: 'test' });
  await entered.promise;
  assert.equal(await instance.disposeIdleSessions(1000), 0);
  prepare.resolve();
  assert.equal((await delivery).ok, true);
  record.lastActivity = 1;
  assert.equal(await instance.disposeIdleSessions(1000), 0);
  idle.resolve();
  await instance.whenIdle(peer);
  assert.equal(await instance.disposeIdleSessions(60_000), 0);
  record.lastActivity = 1;
  assert.equal(await instance.disposeIdleSessions(1000), 1);
});

test('并发投递、拒绝和宿主发起的运行不会导致提前回收或永久占用', async t => {
  const { instance, peer, record } = await idleFixture(t);
  const idle = Promise.withResolvers();
  record.agent.whenIdle = () => idle.promise;
  assert.equal((await instance.followup(peer, { text: 'a' })).ok, true);
  record.agent.followup = () => { throw new Error('rejected'); };
  assert.equal((await instance.followup(peer, { text: 'b' })).ok, false);
  record.lastActivity = 1;
  assert.equal(await instance.disposeIdleSessions(1000), 0);
  idle.reject(new Error('driver stopped'));
  await assert.rejects(instance.whenIdle(peer), /driver stopped/);
  record.lastActivity = 1;
  record.agent.status = 'running';
  assert.equal(await instance.disposeIdleSessions(1000), 0);
  record.agent.status = 'idle';
  assert.equal(await instance.disposeIdleSessions(1000), 1);
});

test('闲置扫描等待 dispose 期间替换的同 peer 会话不能被旧快照移除', async t => {
  const { instance, peer, record } = await idleFixture(t);
  const replacement = { lastActivity: Date.now(), sessionId: 'new' };
  record.handle = { dispose: async () => { instance.sessions.set('other', replacement); } };
  instance.sessions.set('other', { lastActivity: 1, sessionId: 'old' });
  assert.equal(await instance.disposeIdleSessions(1000), 1);
  assert.equal(instance.sessions.get('other'), replacement);
  assert.ok(!instance.sessions.has(peer));
});

test('已打开会话投递前复查归档，准备期间被归档时不入箱，解除后复用原会话', async t => {
  const { instance, peer, record, archived } = await idleFixture(t);
  let calls = 0;
  record.agent.followup = () => { calls++; };
  instance.ensureAgentTools = async () => { archived.push(record.sessionId); };
  await assert.rejects(instance.followup(peer, { text: 'a' }), { code: 'session_archived' });
  await assert.rejects(instance.getOrCreate(peer), { code: 'session_archived' });
  assert.equal(calls, 0);
  archived.length = 0;
  instance.ensureAgentTools = async () => {};
  assert.equal(await instance.getOrCreate(peer), record);
  assert.equal((await instance.followup(peer, { text: 'b' })).ok, true);
  assert.equal(calls, 1);
});

test('带图消息构造失败在入箱前降级，宿主只收到一次原文本', async t => {
  const { instance, peer, record } = await idleFixture(t);
  const submitted = [];
  record.agent.followup = message => submitted.push(message);
  const result = await instance.followup(peer, {
    text: '看图', imageBlocks: [{ type: 'image', attachment: { invalid() {} } }],
  });
  assert.deepEqual(result, { ok: true, degraded: true });
  assert.deepEqual(submitted.map(m => m.content), [[{ type: 'text', text: '看图' }]]);
});

test('R3.3 纯图自动激活独立识图，保留缺位和重复编号，不唤醒工作区读图或冷备工具', async t => {
  const { isToolActive, clearActivation } = await import('../lib/tools/activation.js');
  const { bindInlineSources } = await import('../lib/core/user-input.js');
  const { instance, peer, record } = await idleFixture(t);
  const settings = { tools: { tiers: {} } };
  instance.settingsFor = () => settings;
  let message;
  record.agent.followup = input => { message = input; };
  const payload = { text: '图片', recallQuery: '', senderId: 'sender', replyTarget: { scope: 'group', targetId: 'long', msgId: 'm' },
    referenceFiles: [{ label: '本条第1张' }, { label: '本条第2张', path: '/b' }, { label: '引用第1张', path: '/b' }] };
  const active = name => isToolActive({ runtime: instance, peer, name, settings });
  assert.equal((await instance.followup(peer, payload)).ok, true);
  assert.match(message.content[0].text, /本轮图片编号.*1=本条第1张（不可用）、2=本条第2张、3=引用第1张/);
  assert.doesNotMatch(message.content[0].text, /内联图片|改图编号/);
  assert.ok(active('qqbot_describe_image'));
  assert.ok(!active('read_image'));
  clearActivation(instance, peer);
  settings.tools.tiers.qqbot_describe_image = 'cold';
  payload.imageBlocks = bindInlineSources([{ type: 'image', attachment: { attachmentId: 'sha256:b' } }], ['/b'], () => true);
  assert.equal((await instance.followup(peer, payload)).ok, true);
  assert.equal(active('qqbot_describe_image'), false);
  assert.match(message.content[0].text, /内联图片.*第1张对应编号2和3/);
});

test('R4.1 宿主正文移除本条及引用图片路径，保留图片编号和普通附件', async t => {
  const { instance, peer, record } = await idleFixture(t);
  instance.settingsFor = () => ({ tools: { tiers: {} } });
  let message;
  record.agent.followup = input => { message = input; };
  const payload = { text: '[图片]\nImage: /media/a\n[引用附件]\n  - Image: /media/b\nFile: /media/doc.pdf',
    recallQuery: '', senderId: 'sender', replyTarget: { scope: 'group', targetId: 'long', msgId: 'm' },
    referenceFiles: [{ label: '本条第1张', path: '/media/a' }, { label: '引用第1张', path: '/media/b' }] };
  assert.equal((await instance.followup(peer, payload)).ok, true);
  assert.doesNotMatch(message.content[0].text, /Image:|media\/[ab]/);
  assert.match(message.content[0].text, /引用图片.*doc.pdf.*本轮图片编号.*2=引用第1张/s);
});
