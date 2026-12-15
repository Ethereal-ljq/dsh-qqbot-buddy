import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import { createBotHost } from '../lib/host/agent.js';

test('创建和恢复会话都传入宿主默认路由，保留配置档覆盖和已保存的会话选择', async t => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'buddy-model-'));
  t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }));
  const bot = { id: 'model', enabled: true };
  const defaults = { provider: 'host', model: 'default', reasoningEffort: 'high' };
  const saved = { provider: 'saved', model: 'old' };
  const calls = [];
  let model = {};
  const config = { listBots: () => [bot], getBot: () => bot, getEffectiveSettings: () => ({ model }) };
  const logger = { info() {}, warn() {}, debug() {} };
  const agents = {
    async resume({ resumeSessionId, agentOptions }) {
      calls.push(['resume', agentOptions]);
      if (calls.length === 1) throw new SessionPersistenceNotFoundError(resumeSessionId);
      return { agent: { model: { current: () => saved, select: () => assert.fail('禁止重写已保存的选择') } } };
    },
    async create({ agentOptions }) {
      calls.push(['create', agentOptions]);
      return { agent: {} };
    },
  };
  const ctx = { agents, agentDefaultModel: { currentSelection: () => defaults } };
  const host = await createBotHost({ ctx, config: {}, logger, runtime: { paths: { workspaceRoot }, config, logger } });
  t.after(() => host.disposeAll());
  const instance = host.ensureRuntime(bot.id);
  await instance.getOrCreate('group:new');
  const restored = await instance.getOrCreate('group:resume');
  assert.deepEqual(restored.agent.model.current(), saved);
  model = { provider: 'custom', model: 'other', preset: '' };
  await instance.getOrCreate('group:custom');
  delete ctx.agentDefaultModel;
  model = {};
  await instance.getOrCreate('group:legacy');
  assert.deepEqual(calls, [
    ['resume', defaults], ['create', defaults], ['resume', defaults],
    ['resume', { provider: 'custom', model: 'other' }], ['resume', undefined],
  ]);
});
