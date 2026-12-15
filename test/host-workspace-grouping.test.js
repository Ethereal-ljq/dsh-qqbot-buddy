import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, getRuntime } from '../lib/index.js';

test('DSH Web 分组：bot/peer/all 锚点与实际 cwd 解耦，sync 会 create+attach', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-grouping-'));
  const ws = path.join(tmp, 'ws');
  const created = [];
  const attached = [];
  const workspaceRegistry = {
    async create(projectPath, title) {
      created.push({ path: projectPath, title });
      return {
        async attachSession(sessionId) { attached.push({ path: projectPath, sessionId }); },
      };
    },
  };
  const persistedSessions = [
    { header: { id: 'qqbot-old-1', cwd: '' } },
    { header: { id: 'qqbot-old-2', cwd: '' } },
    { header: { id: 'other-session', cwd: '' } },
  ];
  let ready = false;
  let onReady;
  const ctx = {
    inject(names, callback) {
      if (names.includes('workspaceRegistry')) onReady = callback;
    },
    get: (name) => {
      if (name === 'workspaceRegistry' && ready) return workspaceRegistry;
      if (name === 'sessionPersistence') {
        return { async list() { return persistedSessions; } };
      }
      return undefined;
    },
    effect: () => () => {},
  };
  await apply(ctx, { dataDir: tmp, workspaceRoot: ws, autoStart: false, console: { enabled: false } });
  const rt = getRuntime();
  try {
    const bot = rt.config.createBot({ name: '分组号', appId: '1', appSecret: 'x' });
    const instance = rt.host.ensureRuntime(bot.id);
    const peer = 'group:abc';
    const effective = instance.resolveSessionCwd(peer);

    // off：锚点跟随实际目录，不登记
    assert.equal(instance.resolveProjectCwd(peer, instance.settingsFor(peer), effective), effective);
    assert.equal(await instance.syncDshWorkspace({ projectCwd: effective, sessionId: 's0', peer, settings: instance.settingsFor(peer) }), false);

    rt.config.patchSettings('', { web: { grouping: 'bot' } });
    let settings = instance.settingsFor(peer);
    assert.equal(settings.web.grouping, 'bot');
    const early = { peer, projectCwd: instance.cwd, sessionId: 'early', settings };
    instance.sessions.set(peer, early);
    assert.equal(await instance.syncDshWorkspace(early), false);
    ready = true;
    await onReady();
    await onReady();
    instance.sessions.delete(peer);
    assert.deepEqual(attached, [{ path: instance.cwd, sessionId: 'early' }]);
    assert.equal(instance.resolveProjectCwd(peer, settings, effective), instance.cwd, 'bot 模式锚点是 bot 根');
    assert.equal(await instance.syncDshWorkspace({ projectCwd: instance.cwd, sessionId: 's1', peer, settings }), true);
    assert.deepEqual(created.at(-1), { path: instance.cwd, title: 'QQ · 分组号' });
    assert.deepEqual(attached.at(-1), { path: instance.cwd, sessionId: 's1' });

    // perPeer 开 + bot 分组：实际目录是 peer，锚点仍是 bot 根
    rt.config.patchSettings('', { workspace: { perPeer: true } });
    settings = instance.settingsFor(peer);
    const peerCwd = instance.resolveSessionCwd(peer, settings);
    assert.match(path.basename(peerCwd), /^group-[0-9a-f]{12}$/);
    assert.equal(instance.resolveProjectCwd(peer, settings, peerCwd), instance.cwd);
    assert.equal(instance.workspaceTitle(peer, settings), 'QQ · 分组号');

    // peer 模式：锚点 = peer 目录
    rt.config.patchSettings('', { web: { grouping: 'peer' } });
    settings = instance.settingsFor(peer);
    assert.equal(instance.resolveProjectCwd(peer, settings, peerCwd), peerCwd);
    assert.match(instance.workspaceTitle(peer, settings), /^QQ · 分组号 · group-[0-9a-f]{6}$/);

    // all 模式：锚点 = <workspaceRoot>/qqbot-sessions
    rt.config.patchSettings('', { web: { grouping: 'all' } });
    settings = instance.settingsFor(peer);
    assert.equal(instance.resolveProjectCwd(peer, settings, peerCwd), path.join(ws, 'qqbot-sessions'));
    assert.equal(instance.workspaceTitle(peer, settings), 'QQ · 全部会话');

    // 现有会话补登记：bot 模式下把 header.cwd === bot 根的 qqbot-* 会话全部 attach
    rt.config.patchSettings('', { workspace: { perPeer: false }, web: { grouping: 'bot' } });
    for (const item of persistedSessions) {
      item.header.cwd = item.header.id.startsWith('qqbot-') ? instance.cwd : path.join(tmp, 'elsewhere');
    }
    const before = attached.length;
    const synced = await instance.attachExistingSessions();
    assert.equal(synced.mode, 'bot');
    assert.equal(synced.attached, 2, '只 attach 两个 qqbot-* 且 cwd 匹配的会话');
    assert.equal(attached.length - before, 2);
  } finally {
    try { await rt.host?.disposeAll?.(); } catch { /* ignore */ }
    try { rt.db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
