import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, getRuntime } from '../lib/index.js';

test('per-peer 工作区：hash 子目录、persist 写真实 cwd、applyWorkingDirectory 可切目录', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-perpeer-'));
  const ws = path.join(tmp, 'ws');
  const wdCalls = [];
  const workingDirectory = {
    ensure: async () => path.join(tmp, 'old-cwd'),
    set: async (_agent, dir) => { wdCalls.push(dir); },
  };
  const ctx = {
    get: (name) => (name === 'workingDirectory' ? workingDirectory : undefined),
    effect: () => () => {},
  };
  await apply(ctx, { dataDir: tmp, workspaceRoot: ws, autoStart: false, console: { enabled: false } });
  const rt = getRuntime();
  try {
    const bot = rt.config.createBot({ name: 'perpeer', appId: '1', appSecret: 'x' });
    const instance = rt.host.ensureRuntime(bot.id);
    assert.ok(instance);
    assert.equal(instance.cwd, path.join(ws, 'bots', bot.id));

    // 默认关闭 = bot 根
    assert.equal(instance.resolveSessionCwd('group:abc'), instance.cwd);

    rt.config.patchSettings('', { workspace: { perPeer: true } });
    assert.equal(rt.config.getSettings('').workspace.perPeer, true);

    const groupDir = instance.resolveSessionCwd('group:abc');
    const c2cDir = instance.resolveSessionCwd('c2c:abc');
    assert.equal(path.dirname(groupDir), path.join(instance.cwd, 'peers'));
    assert.match(path.basename(groupDir), /^group-[0-9a-f]{12}$/);
    assert.match(path.basename(c2cDir), /^c2c-[0-9a-f]{12}$/);
    assert.notEqual(groupDir, c2cDir);
    assert.equal(instance.resolveSessionCwd('group:abc'), groupDir, '同一 peer 路径稳定');

    await instance.applyWorkingDirectory({}, path.join(tmp, 'target-cwd'));
    assert.ok(wdCalls.includes(path.join(tmp, 'target-cwd')), 'workingDirectory.set 应收到目标目录');

    const custom = path.join(instance.cwd, 'peers', 'group-custom');
    instance.persistSession({ peer: 'group:abc', sessionId: 'sess-1', cwd: custom });
    const row = rt.db.prepare('SELECT cwd FROM sessions WHERE bot_id = ? AND peer = ?').get(bot.id, 'group:abc');
    assert.equal(row.cwd, custom, 'persistSession 应写 record.cwd');

    await instance.reset('group:abc');
    const row2 = rt.db.prepare('SELECT cwd, epoch FROM sessions WHERE bot_id = ? AND peer = ?').get(bot.id, 'group:abc');
    assert.equal(row2.cwd, groupDir, 'reset 后 sessions.cwd 应是 per-peer 目录');
    assert.equal(row2.epoch, 1);
  } finally {
    try { await rt.host?.disposeAll?.(); } catch { /* ignore */ }
    try { rt.db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
