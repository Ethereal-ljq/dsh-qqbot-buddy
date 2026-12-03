/**
 * migrations-admin-profile —— v8 和 v13 的管理员门控迁移。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../lib/core/migrations.js';
import { migrate, schemaVersion } from '../lib/core/db.js';

function dbAt(version) {
  const db = new DatabaseSync(':memory:');
  for (const migration of MIGRATIONS.filter((item) => item.version <= version).sort((a, b) => a.version - b.version)) {
    db.exec(migration.sql);
  }
  db.exec('PRAGMA user_version = ' + version);
  return db;
}

function seed(db) {
  db.prepare('INSERT INTO bots(id, name, app_id, app_secret, enabled, cwd, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('bot_a', 'A', '', '', 1, '/tmp/a', 1, 1);
  db.prepare('INSERT INTO bots(id, name, app_id, app_secret, enabled, cwd, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('bot_b', 'B', '', '', 1, '/tmp/b', 1, 1);
  // bot_a：默认档 + 群档，bot 层有 admin，群里那条档自己还配过一个 admin（应保留自己的）
  db.prepare('INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
    .run('prf_a1', 'bot_a', '默认配置', '{"reply":{"mode":"always"}}', 1, 1, 1);
  db.prepare('INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
    .run('prf_a2', 'bot_a', '群档', '{"admin":{"enabled":false,"openids":["u-own"]}}', 0, 2, 2);
  // bot_b：没有 admin 配置
  db.prepare('INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
    .run('prf_b1', 'bot_b', '默认配置', '{}', 1, 3, 3);
  // settings：bot_a 的 bot 层有 admin + 别的遗留键
  db.prepare('INSERT INTO settings(bot_id, key, value) VALUES(?,?,?)')
    .run('bot_a', 'bot', JSON.stringify({ admin: { enabled: true, openids: ['u-a'] }, leftover: 1 }));
  db.prepare('INSERT INTO settings(bot_id, key, value) VALUES(?,?,?)')
    .run('bot_b', 'bot', JSON.stringify({ admin: { enabled: true, openids: ['u-b'] } }));
}

function profileData(db, id) {
  return JSON.parse(db.prepare('SELECT data FROM profiles WHERE id = ?').get(id).data);
}

function botSettings(db, botId) {
  const row = db.prepare("SELECT value FROM settings WHERE bot_id = ? AND key = 'bot'").get(botId);
  return row ? JSON.parse(row.value) : null;
}

test('v8：bot 层 admin 复制进该 bot 的所有配置档，再从 bot 层移除', () => {
  const db = dbAt(7);
  try {
    seed(db);
    db.exec(MIGRATIONS.find((migration) => migration.version === 8).sql);

    // 没有自带 admin 的档：继承 bot 层
    assert.deepEqual(profileData(db, 'prf_a1').admin, { enabled: true, openids: ['u-a'] });
    assert.deepEqual(profileData(db, 'prf_a1').reply, { mode: 'always' });
    // 自带 admin 的档：保留自己的
    assert.deepEqual(profileData(db, 'prf_a2').admin, { enabled: false, openids: ['u-own'] });
    // 另一个 bot 的档拿自己 bot 的 admin
    assert.deepEqual(profileData(db, 'prf_b1').admin, { enabled: true, openids: ['u-b'] });

    // bot 层里的 admin 已移除，其它遗留键保留
    const rowA = JSON.parse(db.prepare("SELECT value FROM settings WHERE bot_id = 'bot_a' AND key = 'bot'").get().value);
    assert.deepEqual(rowA, { leftover: 1 });
    // bot_b 的 bot 层只剩空对象 → 整行删除
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE bot_id = 'bot_b' AND key = 'bot'").get().n, 0);
  } finally {
    db.close();
  }
});

test('v13：合并每个 Bot 的所有配置档名单，保留开关及其他设置，重复执行幂等', () => {
  const db = dbAt(12);
  try {
    const addBot = db.prepare('INSERT INTO bots(id, name, created_at, updated_at) VALUES(?,?,1,1)');
    const addProfile = db.prepare('INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES(?,?,?,?,?,1,1)');
    const addSettings = db.prepare("INSERT INTO settings(bot_id, key, value) VALUES(?,'bot',?)");
    for (const id of ['bot_a', 'bot_b', 'bot_c', 'bot_d']) addBot.run(id, id);
    addProfile.run('prf_a1', 'bot_a', '默认配置', JSON.stringify({
      admin: { enabled: false, openids: ['u-a', ' u-a ', '', 5] },
      reply: { mode: 'always' },
    }), 1);
    addProfile.run('prf_a2', 'bot_a', '群档', '{"admin":{"enabled":true,"openids":["u-a","u-other"]}}', 0);
    addProfile.run('prf_b1', 'bot_b', '默认配置', '{}', 1);
    addProfile.run('prf_b2', 'bot_b', '群档', '{"admin":{"enabled":true,"openids":["u-b","u-b"]}}', 0);
    addProfile.run('prf_c1', 'bot_c', '默认配置', '{"reply":{"mode":"mention"}}', 1);
    addProfile.run('prf_d1', 'bot_d', '默认配置', '{"admin":{"names":["旧昵称"]}}', 1);
    addSettings.run('bot_a', '{"leftover":1,"admin":{"enabled":true,"openids":["u-existing"]}}');
    addSettings.run('bot_c', '{"leftover":2}');
    db.prepare("INSERT INTO settings(bot_id, key, value) VALUES('', 'defaults', ?)")
      .run('{"admin":{"enabled":false},"reply":{"mode":"always"}}');

    migrate(db);
    assert.equal(schemaVersion(db), Math.max(...MIGRATIONS.map((item) => item.version)));
    const verify = () => {
      assert.deepEqual(botSettings(db, 'bot_a'), { leftover: 1, admin: { enabled: false, openids: ['u-a', 'u-existing', 'u-other'] } });
      assert.deepEqual(botSettings(db, 'bot_b'), { admin: { enabled: true, openids: ['u-b'] } });
      assert.deepEqual(botSettings(db, 'bot_c'), { leftover: 2 });
      assert.deepEqual(botSettings(db, 'bot_d'), { admin: { enabled: true, openids: [] } });
      assert.deepEqual(profileData(db, 'prf_a1'), { reply: { mode: 'always' } });
      assert.deepEqual(profileData(db, 'prf_a2'), {});
      assert.deepEqual(profileData(db, 'prf_b2'), {});
      assert.deepEqual(profileData(db, 'prf_c1'), { reply: { mode: 'mention' } });
      assert.deepEqual(profileData(db, 'prf_d1'), {});
      assert.deepEqual(JSON.parse(db.prepare("SELECT value FROM settings WHERE bot_id = '' AND key = 'defaults'").get().value),
        { reply: { mode: 'always' } });
    };
    verify();
    db.exec(MIGRATIONS.find((migration) => migration.version === 13).sql);
    migrate(db);
    verify();
  } finally {
    db.close();
  }
});
