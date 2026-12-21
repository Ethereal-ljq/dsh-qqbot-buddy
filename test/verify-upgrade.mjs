// 从 Git 标签读取原版 SQLite 和日报实现。默认仅演练合成库。
// 可选 --sanitized-copy <已脱敏的独立 v14 或 v18 快照>，附加运行临时副本验收。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { migrate, openDb, schemaVersion } from '../lib/core/db.js';
import { createReportStore } from '../lib/core/reports/store.js';
import { verifyUpgradeCopy } from './upgrade-copy.mjs';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--sanitized-copy' || !args[1])) {
  throw new Error('用法：node test/verify-upgrade.mjs [--sanitized-copy <已脱敏的 v14 或 v18 快照>]');
}
const tag = 'v1.0.0-rc.2';
const source = '1a0f2174e8b2d9e6ff5154625727b4ec6679e702';
const git = (...args) => execFileSync('git', args, { cwd: new URL('../', import.meta.url), encoding: 'utf8' });
assert.equal(git('rev-parse', tag + '^{commit}').trim(), source);
const dir = mkdtempSync(join(tmpdir(), 'buddy-rc2-'));
const backup = join(dir, 'original.sqlite');
const target = join(dir, 'upgrade.sqlite');
const restored = join(dir, 'rollback.sqlite');
const key = { botId: 'demo', peer: 'group:demo', day: '2026-12-12' };

function verify(db, store, delivered) {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(store.get(key).delivered, delivered);
  assert.equal(store.get(key).payload.title, 'fixture');
  assert.equal(db.prepare('SELECT session_id FROM sessions WHERE bot_id=? AND peer=?').get(key.botId, key.peer).session_id, 'saved');
  assert.equal(db.prepare('SELECT count(*) AS n FROM memories').get().n, 2);
}

async function loadBaseline(commit, version) {
  const folder = join(dir, 'v' + version);
  mkdirSync(join(folder, 'reports'), { recursive: true });
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  for (const name of ['db.js', 'migrations.js', 'reports/store.js']) {
    writeFileSync(join(folder, name), git('show', commit + ':lib/core/' + name));
  }
  const database = await import(pathToFileURL(join(folder, 'db.js')));
  const reports = await import(pathToFileURL(join(folder, 'reports/store.js')));
  return { ...database, createReportStore: reports.createReportStore };
}

try {
  const legacy = await loadBaseline(source, 14);
  const old = legacy.openDb(backup);
  try {
    assert.equal(legacy.schemaVersion(old), 14);
    old.exec(`
      INSERT INTO bots(id,name,enabled,created_at,updated_at) VALUES ('demo','demo',0,1,1);
      INSERT INTO sessions(bot_id,peer,session_id,created_at,updated_at) VALUES ('demo','group:demo','saved',1,1);
      INSERT INTO memories(bot_id,peer,text,created_at,updated_at)
        VALUES ('demo',NULL,'global',1,1),('demo','group:demo','local',1,1);
    `);
    const store = legacy.createReportStore({ db: old });
    store.save({ ...key, payload: { title: 'fixture' } });
    verify(old, store, false);
  } finally { old.close(); }

  copyFileSync(backup, target);
  const interrupted = new DatabaseSync(target);
  try {
    interrupted.exec("CREATE TEMP TRIGGER stop_upgrade BEFORE UPDATE ON memories BEGIN SELECT RAISE(ABORT,'interrupt'); END");
    assert.throws(() => migrate(interrupted), /v15.*interrupt/);
    assert.equal(schemaVersion(interrupted), 14);
  } finally { interrupted.close(); }

  for (const restart of [false, true]) {
    const db = openDb(target);
    try {
      assert.equal(schemaVersion(db), 30);
      assert.deepEqual(db.prepare('SELECT scope FROM memories ORDER BY id').all().map(row => row.scope), ['bot', 'peer']);
      const store = createReportStore({ db });
      verify(db, store, restart);
      if (!restart) store.markDelivered(key);
    } finally { db.close(); }
  }

  // 升级期间新增的投递不能靠还原旧备份恢复。停表核对投递记录后，在回退副本中补记。
  copyFileSync(backup, restored);
  const current = new DatabaseSync(target, { readOnly: true });
  const rollback = legacy.openDb(restored);
  try {
    const delivered = createReportStore({ db: current }).get(key).delivered;
    const store = legacy.createReportStore({ db: rollback });
    assert.equal(legacy.schemaVersion(rollback), 14);
    verify(rollback, store, false);
    assert.equal(delivered, true);
    store.markDelivered(key);
    verify(rollback, store, true);
  } finally { rollback.close(); current.close(); }
  const baseline = { 14: legacy };
  const simulated = verifyUpgradeCopy(backup, baseline);
  assert.equal(simulated.reconciled, 1);
  console.log('BUDDY_UPGRADE_OK', tag, '14 -> interrupt -> 27 -> restart -> restored 14, delivery reconciled');
  console.log('BUDDY_COPY_OK synthetic', JSON.stringify(simulated));
  if (args.length) {
    baseline[18] = await loadBaseline('c2a686a387d86f0907a129b3487169449029c826', 18);
    console.log('BUDDY_COPY_OK supplied', JSON.stringify(verifyUpgradeCopy(args[1], baseline)));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
