import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { apply, getRuntime } from '../lib/index.js';

function cookieFrom(response) {
  const raw = response.headers.get('set-cookie') || '';
  const first = raw.split(';')[0];
  return first && first.includes('=') ? first : '';
}

test('默认配置层：种子到新 bot / 新配置档，重置回内置默认', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-defaults-'));
  const db = openDb(path.join(dir, 'test.db'));
  const store = createConfigStore({ db, workspaceRoot: dir });
  try {
    assert.equal(store.getDefaults().leaves, 0);
    store.patchDefaults({ reply: { mode: 'mention' }, memory: { enabled: false } });
    assert.equal(store.getDefaults().leaves, 2);

    const bot = store.createBot({ name: '模板号' });
    assert.equal(store.getSettings(bot.id).reply.mode, 'mention');
    assert.equal(store.getSettings(bot.id).memory.enabled, false);

    const profile = store.createProfile(bot.id, { name: '群聊档', data: { reply: { mode: 'always' } } });
    assert.equal(profile.data.reply.mode, 'always', '调用方传入的 data 优先于模板');
    assert.equal(profile.data.memory.enabled, false, '未传入的键继承默认配置');

    store.resetDefaults();
    assert.equal(store.getDefaults().leaves, 0);
    const fresh = store.createBot({ name: '重置后' });
    assert.equal(store.getSettings(fresh.id).reply.mode, 'adaptive', '重置后新 bot 回到代码默认');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('默认配置 API：读写、新建 bot 继承、dryRun 与应用、重置', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-defaults-api-'));
  const ctx = { get: () => undefined, effect: () => () => {} };
  await apply(ctx, {
    dataDir: tmp,
    workspaceRoot: tmp,
    autoStart: false,
    console: { enabled: true, host: '127.0.0.1', port: 0, token: 'defaults-test-token' },
  });
  const rt = getRuntime();
  try {
    const base = 'http://127.0.0.1:' + rt.console.address().port;
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'defaults-test-token' }),
    });
    const cookie = cookieFrom(login);
    const headers = { cookie, 'content-type': 'application/json', 'X-QQBot-CSRF': '1' };

    const initial = await (await fetch(base + '/api/system/defaults', { headers })).json();
    assert.equal(initial.leaves, 0);
    assert.ok(initial.items.length > 50, '默认配置编辑器应包含全部 profile 项');

    const saved = await (await fetch(base + '/api/system/defaults', {
      method: 'PUT', headers,
      body: JSON.stringify({ values: { 'reply.mode': 'mention', 'memory.enabled': false } }),
    })).json();
    assert.equal(saved.values['reply.mode'], 'mention');
    assert.equal(saved.leaves, 2);

    const botResp = await fetch(base + '/api/bots', {
      method: 'POST', headers,
      body: JSON.stringify({ name: '继承号', appId: '1', appSecret: 'x' }),
    });
    const bot = await botResp.json();
    assert.equal(rt.config.getSettings(bot.id).reply.mode, 'mention');

    const changed = await (await fetch(base + '/api/system/defaults', {
      method: 'PUT', headers,
      body: JSON.stringify({ values: { 'reply.mode': 'always' } }),
    })).json();
    assert.equal(changed.values['reply.mode'], 'always');

    const dry = await (await fetch(base + '/api/system/defaults/apply', {
      method: 'POST', headers, body: JSON.stringify({ dryRun: true }),
    })).json();
    assert.equal(dry.dryRun, true);
    assert.ok(dry.totalChanges >= 1);
    assert.equal(rt.config.getSettings(bot.id).reply.mode, 'mention', 'dryRun 不能改数据');

    const real = await (await fetch(base + '/api/system/defaults/apply', {
      method: 'POST', headers, body: JSON.stringify({ dryRun: false }),
    })).json();
    assert.equal(real.dryRun, false);
    assert.equal(rt.config.getSettings(bot.id).reply.mode, 'always');

    // 从机器人当前默认档复制为模板
    const profiles = rt.config.listProfiles(bot.id);
    const active = profiles.find((item) => item.isDefault) || profiles[0];
    rt.config.updateProfile(active.id, { data: { reply: { mode: 'interval' } } });
    const copied = await (await fetch(base + '/api/system/defaults/from-profile', {
      method: 'POST', headers, body: JSON.stringify({ botId: bot.id }),
    })).json();
    assert.equal(copied.values['reply.mode'], 'interval');
    assert.ok(copied.leaves >= 1);

    const reset = await (await fetch(base + '/api/system/defaults/reset', {
      method: 'POST', headers, body: JSON.stringify({}),
    })).json();
    assert.equal(reset.leaves, 0);
  } finally {
    try { await rt.console?.stop?.(); } catch { /* ignore */ }
    try { rt.db.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
