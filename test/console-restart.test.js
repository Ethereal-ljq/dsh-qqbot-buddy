import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { apply, getRuntime } from '../lib/index.js';

function cookieFrom(response) {
  const raw = response.headers.get('set-cookie') || '';
  const first = raw.split(';')[0];
  return first && first.includes('=') ? first : '';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

test('控制台 host/port：在线切到新端口，旧会话 cookie 继续可用，非法端口拒绝', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-console-switch-'));
  const ctx = { get: () => undefined, effect: () => () => {} };
  await apply(ctx, {
    dataDir: tmp,
    workspaceRoot: tmp,
    autoStart: false,
    console: { enabled: true, host: '127.0.0.1', port: 0, token: 'switch-test-token' },
  });
  const rt = getRuntime();
  try {
    const oldPort = rt.console.address().port;
    assert.ok(oldPort > 0);
    const login = await fetch('http://127.0.0.1:' + oldPort + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'switch-test-token' }),
    });
    const cookie = cookieFrom(login);
    assert.ok(cookie);
    const headers = { cookie, 'content-type': 'application/json', 'X-QQBot-CSRF': '1' };

    const nextPort = await freePort();
    assert.notEqual(nextPort, oldPort);
    const save = await fetch('http://127.0.0.1:' + oldPort + '/api/system/settings', {
      method: 'PUT', headers,
      body: JSON.stringify({ values: { 'console.port': nextPort } }),
    });
    const saved = await save.json();
    assert.equal(save.status, 200, JSON.stringify(saved));
    assert.equal(saved.consoleRestarted, true);
    assert.match(String(saved.consoleUrl), new RegExp(':' + nextPort + '$'));

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(rt.console.address().port, nextPort, 'runtime.console 应指向新实例');
    assert.equal(rt.config.getGlobalRaw().console.port, nextPort, '端口应落库');

    const viaNew = await fetch('http://127.0.0.1:' + nextPort + '/api/system', { headers });
    assert.equal(viaNew.status, 200, '旧 cookie 在新端口仍应有效');

    const bad = await fetch('http://127.0.0.1:' + nextPort + '/api/system/settings', {
      method: 'PUT', headers,
      body: JSON.stringify({ values: { 'console.port': 70000 } }),
    });
    assert.equal(bad.status, 400);

    const hostOnly = await fetch('http://127.0.0.1:' + nextPort + '/api/system/settings', {
      method: 'PUT', headers,
      body: JSON.stringify({ values: { 'console.host': '0.0.0.0' } }),
    });
    assert.equal(hostOnly.status, 400, '只改 host 不改端口应拒绝');
    assert.equal((await hostOnly.json()).error.code, 'console_restart_failed');
  } finally {
    try { await rt.console?.stop?.(); } catch { /* ignore */ }
    try { rt.db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
