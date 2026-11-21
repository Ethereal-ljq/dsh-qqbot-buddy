import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-sys-store-'));
  const db = openDb(path.join(dir, 'test.db'));
  const store = createConfigStore({ db, workspaceRoot: dir, ...options });
  return { db, store, dir };
}

test('maxBots：到上限时拒绝创建并带 max_bots code', () => {
  const { db, store, dir } = setup({ maxBots: () => 2 });
  try {
    store.createBot({ name: 'A' });
    store.createBot({ name: 'B' });
    assert.throws(() => store.createBot({ name: 'C' }), (err) => err.code === 'max_bots');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('全局原始层：writeGlobalRaw / getGlobalRaw 可往返，且不动普通设置', () => {
  const { db, store, dir } = setup();
  try {
    store.writeGlobalRaw({ workspaceRoot: dir, voice: { defaultProvider: 'edge' } });
    const raw = store.getGlobalRaw();
    assert.equal(raw.workspaceRoot, dir);
    assert.equal(raw.voice.defaultProvider, 'edge');
    // 归一化视图仍可用
    assert.equal(store.getSettings('').voice.defaultProvider, 'edge');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('setRoot：只影响后续 defaultCwd，已有 bot 的绝对 cwd 不变', () => {
  const { db, store, dir } = setup();
  try {
    const bot = store.createBot({ name: 'A' });
    const next = path.join(dir, 'ws2');
    store.setRoot(next);
    assert.equal(store.getRoot(), next);
    assert.equal(store.defaultCwd('bot_x'), path.join(next, 'bots', 'bot_x'));
    assert.equal(store.getBot(bot.id).cwd, bot.cwd, '已有 bot 的 cwd 不应被改写');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
