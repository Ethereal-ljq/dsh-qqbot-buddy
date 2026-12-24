/**
 * test/host-im-connector —— 官方 dsh-im-connector 只读冲突探测与 0.4 Workspace v3 行为单测。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findImConnectorConflict, listImConnectorQqBots } from '../lib/host/im-connector.js';
import { createBotHost } from '../lib/host/agent.js';

test('im-connector 未安装或服务抛错时静默返回空，不阻断启动', () => {
  assert.deepEqual(listImConnectorQqBots(null), []);
  assert.equal(findImConnectorConflict({ get: () => undefined }, '102000001'), null);
  assert.equal(
    findImConnectorConflict({
      get: (name) => (name === 'imConnector' ? { list: () => { throw new Error('boom'); } } : undefined),
    }, '102000001'),
    null,
  );
});

test('im-connector 只匹配已启用的同 AppID QQ 机器人，绝不暴露密钥字段', () => {
  const bots = [
    { id: 'bot-lark', platform: 'lark', label: '飞书', appId: '102000001', enabled: true },
    { id: 'bot-off', platform: 'qq', label: '已停用 QQ', appId: '102000001', enabled: false },
    { id: 'bot-on', platform: 'qq', label: '官方 QQ 助手', appId: '102000002', satoriId: 'qq:102000002', enabled: true, secret: 'should-not-leak' },
  ];
  const ctx = {
    get: (name) => (name === 'imConnector' ? {
      list: () => bots,
      state: (id) => (id === 'bot-on' ? { kind: 'running' } : { kind: 'stopped' }),
    } : undefined),
  };
  assert.equal(findImConnectorConflict(ctx, '102000001'), null);
  const conflict = findImConnectorConflict(ctx, '102000002');
  assert.deepEqual(conflict, {
    id: 'bot-on',
    label: '官方 QQ 助手',
    appId: '102000002',
    satoriId: 'qq:102000002',
    state: 'running',
  });
  assert.equal('secret' in conflict, false);
});

test('BotRuntime 启动与快照上报官方 imConnector 冲突，WorkspaceSessionOwnedError 静默跳过', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-im-conflict-'));
  try {
    const warns = [];
    const debugs = [];
    const logger = { info() {}, warn: (msg) => warns.push(String(msg)), error() {}, debug: (msg) => debugs.push(String(msg)) };
    const bot = { id: 'b1', name: 'Buddy', appId: '102999999', enabled: true };
    const ownedErr = Object.assign(new Error('session owned by ws-other'), { name: 'WorkspaceSessionOwnedError' });
    const ctx = {
      get: (name) => {
        if (name === 'imConnector') {
          return {
            list: () => [{ id: 'bot-qq-1', platform: 'qq', label: 'OfficialQQ', appId: '102999999', enabled: true }],
            state: () => ({ kind: 'running' }),
          };
        }
        if (name === 'workspaceRegistry') {
          return {
            archivedSessionIds: [],
            async create() {
              return { async attachSession() { throw ownedErr; } };
            },
          };
        }
        return undefined;
      },
    };
    const runtime = {
      paths: { workspaceRoot: dir },
      cfg: {},
      events: { emit() {} },
      config: {
        listBots: () => [bot],
        getBot: (id) => (id === bot.id ? bot : null),
        resolveSettings: () => ({ web: { grouping: 'bot' } }),
      },
    };
    const host = await createBotHost({ ctx, runtime, config: {}, logger });
    const instance = host.ensureRuntime(bot.id);
    instance.transport = { async start() {}, async stop() {} };
    const ok = await instance.start();
    assert.equal(ok, true);
    assert.ok(warns.some((line) => line.includes('dsh-im-connector') && line.includes('OfficialQQ')));
    assert.equal(instance.snapshot().imConnectorConflict?.id, 'bot-qq-1');
    assert.equal(instance.snapshot().imConnectorConflict?.state, 'running');

    const grouped = await instance.syncDshWorkspace({
      projectCwd: dir,
      sessionId: 'qqbot-b1-group-1',
      peer: 'group:1',
      settings: { web: { grouping: 'bot' } },
    });
    assert.equal(grouped, false);
    assert.ok(debugs.some((line) => line.includes('会话已归属其他 DSH 工作区')));
    await host.disposeAll();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
