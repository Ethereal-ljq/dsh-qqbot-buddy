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
