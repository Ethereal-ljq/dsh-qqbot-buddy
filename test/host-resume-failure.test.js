import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import { createBotHost, sessionIdFor } from '../lib/host/agent.js';

test('恢复失败不能覆盖已有会话，只有当前会话确实缺失才允许创建', async t => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'buddy-resume-'));
  t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const bot = { id: 'a', enabled: true };
  const config = { listBots: () => [bot], getBot: () => bot, getEffectiveSettings: () => ({}) };
  const logger = { info() {}, warn() {}, debug() {} };
  let creates = 0;
  const agents = { async create() { ++creates; throw new Error('unexpected create'); } };
  const workspaceRegistry = { archivedSessionIds: [] };
  const host = await createBotHost({
    ctx: { agents, workspaceRegistry }, config: {}, logger, runtime: { paths: { workspaceRoot }, config, logger },
  });
  t.after(() => host.disposeAll());
  const instance = host.ensureRuntime(bot.id);
  const peer = 'group:restore';
  const sessionId = sessionIdFor(bot.id, peer);
  workspaceRegistry.archivedSessionIds.push(sessionId);
  await assert.rejects(instance.getOrCreate(peer), { code: 'session_archived' });
  workspaceRegistry.archivedSessionIds.length = 0;
  for (const error of [
    new Error('storage failure'), new SessionPersistenceNotFoundError('other-session'), new SessionAlreadyOwnedError(sessionId),
  ]) {
    agents.resume = async () => { throw error; };
    await assert.rejects(instance.getOrCreate(peer), actual => actual === error);
  }
  agents.get = () => { throw new Error('registry unavailable'); };
  await assert.rejects(instance.getOrCreate(peer), /registry unavailable/);
  assert.equal(creates, 0);
  assert.equal(instance.sessions.size, 0);
});

test('首次创建冲突只对同一 ID 再恢复一次，保留写锁、存储错误和归档保护', async t => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'buddy-create-race-'));
  t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const bot = { id: 'a', enabled: true };
  const config = { listBots: () => [bot], getBot: () => bot, getEffectiveSettings: () => ({}) };
  const logger = { info() {}, warn() {}, debug() {} };
  const agents = {};
  const workspaceRegistry = { archivedSessionIds: [] };
  const host = await createBotHost({
    ctx: { agents, workspaceRegistry }, config: {}, logger, runtime: { paths: { workspaceRoot }, config, logger },
  });
  t.after(() => host.disposeAll());
  const instance = host.ensureRuntime(bot.id);
  const peer = 'group:first';
  const id = sessionIdFor(bot.id, peer);
  for (const error of [new SessionAlreadyExistsError('other'), new Error('storage failure'),
    new SessionAlreadyOwnedError(id), new SessionAlreadyExistsError(id)]) {
    let resumes = 0;
    let creates = 0;
    const retryFailure = new SessionAlreadyOwnedError(id);
    agents.resume = async () => {
      if (++resumes === 1) throw new SessionPersistenceNotFoundError(id);
      throw retryFailure;
    };
    agents.create = async () => { creates++; throw error; };
    const retry = error.name === 'SessionAlreadyExistsError' && error.sessionId === id;
    await assert.rejects(instance.getOrCreate(peer), actual => actual === (retry ? retryFailure : error));
    assert.equal(resumes, retry ? 2 : 1);
    assert.equal(creates, 1);
    assert.equal(instance.sessions.size, 0);
  }
  agents.resume = async () => { throw new SessionPersistenceNotFoundError(id); };
  agents.create = async () => {
    workspaceRegistry.archivedSessionIds.push(id);
    throw new SessionAlreadyExistsError(id);
  };
  await assert.rejects(instance.getOrCreate(peer), { code: 'session_archived' });
});

test('引用缓存严格读取会话代次，区分初次会话、读取失败和损坏记录', async t => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'buddy-quote-epoch-'));
  t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const bot = { id: 'a', enabled: true };
  const config = { listBots: () => [bot], getBot: () => bot, getEffectiveSettings: () => ({}) };
  const logger = { info() {}, warn() {}, debug() {} };
  const runtime = { paths: { workspaceRoot }, config, logger };
  const host = await createBotHost({ ctx: {}, config: {}, logger, runtime });
  t.after(() => host.disposeAll());
  const instance = host.ensureRuntime(bot.id);
  const read = () => instance.readEpoch('group:room', { strict: true });
  assert.equal(read(), null);
  assert.equal(instance.readEpoch('group:room'), 0);
  let row;
  runtime.db = { prepare: () => ({ get: () => row }) };
  assert.equal(read(), 0);
  row = { epoch: 5 };
  assert.equal(read(), 5);
  row = { epoch: null };
  assert.equal(read(), null);
  row = { epoch: 'broken' };
  assert.equal(read(), null);
});
