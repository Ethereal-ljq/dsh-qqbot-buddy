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

test('工作区迁移：dryRun 不动文件，move 移目录并改 DB，repoint 只改 DB', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-migrate-'));
  const dataDir = path.join(tmp, 'data');
  const oldRoot = path.join(tmp, 'ws-old');
  const newRoot = path.join(tmp, 'ws-new');
  fs.mkdirSync(newRoot, { recursive: true });
  const ctx = { get: () => undefined, effect: () => () => {} };
  await apply(ctx, {
    dataDir,
    workspaceRoot: oldRoot,
    autoStart: false,
    console: { enabled: true, host: '127.0.0.1', port: 0, token: 'migrate-test-token' },
  });
  const rt = getRuntime();
  try {
    const base = 'http://127.0.0.1:' + rt.console.address().port;
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'migrate-test-token' }),
    });
    const cookie = cookieFrom(login);
    const headers = { cookie, 'content-type': 'application/json', 'X-QQBot-CSRF': '1' };

    const botResp = await fetch(base + '/api/bots', {
      method: 'POST', headers,
      body: JSON.stringify({ name: '迁移号', appId: '1', appSecret: 'x' }),
    });
    const bot = await botResp.json();
    assert.ok(bot.cwd.startsWith(path.join(oldRoot, 'bots')), '初始 cwd 应在旧根');
    fs.writeFileSync(path.join(bot.cwd, 'persona.md'), 'hello');

    const dry = await (await fetch(base + '/api/actions/migrate-workspace', {
      method: 'POST', headers,
      body: JSON.stringify({ from: oldRoot, to: newRoot, mode: 'move', dryRun: true }),
    })).json();
    assert.equal(dry.ok, true);
    assert.equal(dry.plan.length, 1);
    assert.equal(dry.plan[0].conflict, false);
    assert.ok(fs.existsSync(bot.cwd), 'dryRun 不能移动目录');

    const moved = await (await fetch(base + '/api/actions/migrate-workspace', {
      method: 'POST', headers,
      body: JSON.stringify({ from: oldRoot, to: newRoot, mode: 'move', dryRun: false }),
    })).json();
    assert.equal(moved.ok, true);
    assert.equal(moved.results[0].ok, true);
    const newCwd = moved.results[0].newCwd;
    assert.ok(fs.existsSync(path.join(newCwd, 'persona.md')), '文件应随目录移动');
    assert.equal(fs.existsSync(bot.cwd), false, '旧目录应消失');
    assert.equal(rt.config.getBot(bot.id).cwd, newCwd, 'DB cwd 应更新');

    // 第二个 bot：repoint（不移动文件）
    const bot2 = await (await fetch(base + '/api/bots', {
      method: 'POST', headers,
      body: JSON.stringify({ name: '重指向号', appId: '2', appSecret: 'y' }),
    })).json();
    fs.writeFileSync(path.join(bot2.cwd, 'persona.md'), 'stay');
    const repointed = await (await fetch(base + '/api/actions/migrate-workspace', {
      method: 'POST', headers,
      body: JSON.stringify({ from: oldRoot, to: newRoot, mode: 'repoint', dryRun: false }),
    })).json();
    assert.equal(repointed.ok, true);
    assert.equal(rt.config.getBot(bot2.id).cwd, path.join(newRoot, 'bots', bot2.id));
    assert.ok(fs.existsSync(path.join(bot2.cwd, 'persona.md')), 'repoint 不应移动文件');
    assert.equal(fs.existsSync(rt.config.getBot(bot2.id).cwd), false, '目标目录此时还不存在（只改指向）');
  } finally {
    try { await rt.console?.stop?.(); } catch { /* ignore */ }
    try { rt.db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
