import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply, getRuntime } from '../lib/index.js';

function cookieFrom(response) {
  const raw = response.headers.get('set-cookie') || '';
  const first = raw.split(';')[0];
  return first && first.includes('=') ? first : '';
}

test('dataDir 迁移：dryRun 不动目标，执行后复制 DB/模板/token 并校验', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-datadir-'));
  const dataDir = path.join(tmp, 'data');
  const workspaceRoot = path.join(tmp, 'ws');
  const target = path.join(tmp, 'new-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const ctx = { get: () => undefined, effect: () => () => {} };
  await apply(ctx, {
    dataDir,
    workspaceRoot,
    autoStart: false,
    console: { enabled: true, host: '127.0.0.1', port: 0, token: 'datadir-test-token' },
  });
  const rt = getRuntime();
  try {
    const base = 'http://127.0.0.1:' + rt.console.address().port;
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'datadir-test-token' }),
    });
    const cookie = cookieFrom(login);
    const headers = { cookie, 'content-type': 'application/json', 'X-QQBot-CSRF': '1' };

    fs.mkdirSync(path.join(dataDir, 'templates', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'templates', 'demo', 'index.html'), '<html>demo</html>');
    fs.mkdirSync(path.join(dataDir, 'tts-media'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'tts-media', 'a.mp3'), 'x');

    const dry = await (await fetch(base + '/api/system/migrate-data-dir', {
      method: 'POST', headers, body: JSON.stringify({ target, dryRun: true }),
    })).json();
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(fs.existsSync(target), false, 'dryRun 不能创建目标');
    assert.ok(dry.patch.includes('dataDir:'));

    const done = await (await fetch(base + '/api/system/migrate-data-dir', {
      method: 'POST', headers, body: JSON.stringify({ target, dryRun: false }),
    })).json();
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.verification.integrity, 'ok');
    assert.equal(fs.existsSync(path.join(target, 'buddy.db')), true);
    assert.equal(fs.existsSync(path.join(target, 'templates', 'demo', 'index.html')), true);
    assert.equal(fs.existsSync(path.join(target, 'tts-media', 'a.mp3')), true);
    assert.equal(fs.existsSync(path.join(target, 'console-token.txt')), true);
    assert.equal(fs.existsSync(path.join(target, 'MIGRATION-README.txt')), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'buddy.db')), true, '旧目录必须保留');

    const inside = await fetch(base + '/api/system/migrate-data-dir', {
      method: 'POST', headers, body: JSON.stringify({ target: path.join(dataDir, 'sub'), dryRun: true }),
    });
    assert.equal(inside.status, 400);

    const notEmpty = await fetch(base + '/api/system/migrate-data-dir', {
      method: 'POST', headers, body: JSON.stringify({ target, dryRun: true }),
    });
    assert.equal(notEmpty.status, 400, '目标非空应拒绝');

    // 旧控制台仍可用
    const still = await fetch(base + '/api/system', { headers });
    assert.equal(still.status, 200);
  } finally {
    try { await rt.console?.stop?.(); } catch { /* ignore */ }
    try { rt.db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
