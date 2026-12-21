import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { migrate, openDb, schemaVersion } from '../lib/core/db.js';
import { verifyUpgradeCopy } from './upgrade-copy.mjs';
import { MIGRATIONS } from '../lib/core/migrations.js';
import { createReportStore } from '../lib/core/reports/store.js';

// v1.0.0-rc.2 包含迁移 1–14。使用合成数据，测试不需要 Git 历史或用户数据库。
function seedLegacy(file) {
  const db = new DatabaseSync(file);
  try {
    for (const step of MIGRATIONS.filter(m => m.version <= 14).sort((a, b) => a.version - b.version)) {
      if (step.sql) db.exec(step.sql);
      step.run?.(db);
    }
    db.exec(`
      PRAGMA user_version = 14;
      INSERT INTO bots(id,name,enabled,created_at,updated_at) VALUES ('a','first',0,1,1),('b','second',0,1,1);
      INSERT INTO profiles(id,bot_id,name,data,is_default,created_at,updated_at)
        VALUES ('p','a','default','{"tools":{"deny":["write"]}}',1,1,1);
      INSERT INTO sessions(bot_id,peer,session_id,epoch,created_at,updated_at)
        VALUES ('a','group:x','first-session',3,1,1),('b','group:x','second-session',7,1,1);
      INSERT INTO memories(bot_id,peer,text,created_at,updated_at)
        VALUES ('a',NULL,'global fact',1,1),('b','group:x','local fact',1,1);
      INSERT INTO messages(bot_id,peer,message_id,content,created_at)
        VALUES ('a','group:x','same','first message',1),('b','group:x','same','second message',1);
      INSERT INTO daily_reports(bot_id,peer,day,status,delivered,created_at,updated_at)
        VALUES ('a','group:x','2026-12-11','done',1,1,1);
      INSERT INTO job_state(bot_id,peer,job,value,updated_at) VALUES ('b','group:x','collect','{"rounds":4}',1);
    `);
    return snapshot(db);
  } finally {
    db.close();
  }
}

function snapshot(db) {
  const tables = ['bots', 'profiles', 'sessions', 'messages', 'daily_reports', 'job_state', 'memories'];
  return Object.fromEntries(tables.map(table => {
    const columns = table === 'memories' ? 'id, bot_id, peer, text, kind, created_at, updated_at' : '*';
    return [table, db.prepare(`SELECT ${columns} FROM ${table} ORDER BY rowid`).all()];
  }));
}

test('RC.2 旧库迁移中断后可重试，二次启动保留会话、记忆、消息和日报投递状态', t => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backup = join(dir, 'v14.sqlite');
  const file = join(dir, 'current.sqlite');
  const expected = seedLegacy(backup);
  copyFileSync(backup, file);
  const interrupted = new DatabaseSync(file);
  try {
    // 在 v15 新列已添加、存量数据回填时中断。临时触发器随连接关闭自动消失。
    interrupted.exec(`CREATE TEMP TRIGGER interrupt_upgrade BEFORE UPDATE ON memories
      BEGIN SELECT RAISE(ABORT,'fixture stop'); END`);
    assert.throws(() => migrate(interrupted), /v15.*fixture stop/);
    assert.equal(schemaVersion(interrupted), 14);
    assert.equal(interrupted.prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name='scope'").get(), undefined);
    assert.deepEqual(snapshot(interrupted), expected);
  } finally {
    interrupted.close();
  }
  for (let start = 0; start < 2; start++) {
    const db = openDb(file);
    try {
      assert.equal(schemaVersion(db), Math.max(...MIGRATIONS.map(m => m.version)));
      assert.deepEqual(snapshot(db), expected);
      assert.deepEqual(db.prepare('SELECT scope FROM memories ORDER BY id').all().map(m => m.scope), ['bot', 'peer']);
      const report = createReportStore({ db }).get({ botId: 'a', peer: 'group:x', day: '2026-12-11' });
      assert.equal(report.delivered, true);
      assert.throws(() => db.exec("INSERT INTO daily_reports(bot_id,peer,day,created_at,updated_at) VALUES ('a','group:x','2026-12-11',2,2)"), /UNIQUE/);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      db.close();
    }
  }
  // 回退到独立文件，保留升级后的数据库供核对。
  const rollback = join(dir, 'rollback.sqlite');
  copyFileSync(backup, rollback);
  const old = new DatabaseSync(rollback, { readOnly: true });
  try {
    assert.equal(schemaVersion(old), 14);
    assert.deepEqual(snapshot(old), expected);
  } finally {
    old.close();
  }
});

// 单测以不执行迁移的连接模拟原版本打开，verify-upgrade.mjs 另用 Git 基线复验。
const original = { openDb: file => new DatabaseSync(file), createReportStore };
const legacy = { 14: original, 18: original };
function copyFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-copy-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'source.sqlite');
  seedLegacy(file);
  return { dir, file };
}

test('脱敏副本演练：按 Bot、会话和日期对账，仅在临时文件写入，输出不含数据', t => {
  const { dir, file } = copyFixture(t);
  const db = new DatabaseSync(file);
  try {
    db.exec(`INSERT INTO daily_reports(bot_id,peer,day,status,delivered,text,created_at,updated_at) VALUES
      ('b','group:x','2026-12-11','done',0,'private-report',1,1),
      ('a','group:y','2026-12-11','done',0,'other-report',1,1),
      ('a','group:x','2026-12-12','failed',0,'failed-report',1,1)`);
  } finally { db.close(); }
  const before = readFileSync(file);
  const result = verifyUpgradeCopy(file, legacy);
  assert.equal(result.counts.daily_reports, 4);
  assert.equal(result.deliveredBefore, 1);
  assert.equal(result.reconciled, 2);
  assert.equal(result.counts.sessions, 2);
  assert.doesNotMatch(JSON.stringify(result), /private-report|group:|session-|2026-12|first message/);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), ['source.sqlite']);
});

test('副本没有可模拟投递的日报时，保留已有标记并明确报告零条', t => {
  const { file } = copyFixture(t);
  const result = verifyUpgradeCopy(file, legacy);
  assert.equal(result.deliveredBefore, 1);
  assert.equal(result.simulated, 0);
  assert.equal(result.reconciled, 0);
});

test('副本预检拒绝旁文件、错误版本、显式凭据及损坏输入，错误不带原始值', t => {
  const { file } = copyFixture(t);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    writeFileSync(file + suffix, 'fixture');
    assert.throws(() => verifyUpgradeCopy(file, legacy), /sidecar-present/);
    rmSync(file + suffix);
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("UPDATE bots SET app_secret='private-token'");
  } finally { db.close(); }
  assert.throws(() => verifyUpgradeCopy(file, legacy), { message: 'BUDDY_COPY_FAIL preflight credentials-present' });
  const current = openDb(file);
  current.close();
  assert.throws(() => verifyUpgradeCopy(file, legacy), /wrong-version/);
  writeFileSync(file, 'private-invalid-file');
  assert.throws(() => verifyUpgradeCopy(file, legacy), { message: 'BUDDY_COPY_FAIL preflight database-error' });
});

test('v18 副本沿用已有记忆作用域、情景、向量和任务流水，回退到原版本', t => {
  const { file } = copyFixture(t);
  const db = new DatabaseSync(file);
  try {
    for (const step of MIGRATIONS.filter(m => m.version > 14 && m.version <= 18)) {
      if (step.sql) db.exec(step.sql);
      step.run?.(db);
    }
    db.exec(`PRAGMA user_version=18;
      UPDATE memories SET scope='bot', importance=5 WHERE id=2;
      INSERT INTO memory_episodes(bot_id,peer,summary,created_at) VALUES('a','group:x','fixture',1);
      INSERT INTO memory_embeddings(memory_id,bot_id,model,dims,vector,updated_at)
        VALUES(1,'a','test',1,x'00000000',1);
      INSERT INTO job_runs(at,job,bot_id,peer,outcome) VALUES(1,'collect','a','group:x','ok');
      INSERT INTO daily_reports(bot_id,peer,day,status,created_at,updated_at)
        VALUES('a','group:y','2026-12-11','done',1,1);`);
  } finally { db.close(); }
  const result = verifyUpgradeCopy(file, legacy);
  assert.equal(result.from, 18);
  assert.equal(result.restored, 18);
  assert.equal(result.reconciled, 1);
  for (const table of ['memory_episodes', 'memory_embeddings', 'job_runs']) assert.equal(result.counts[table], 1);
});

test('副本回填期间原有会话被改写，即使行数不变也拒绝通过', t => {
  const { file } = copyFixture(t);
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TRIGGER changed AFTER UPDATE ON memories BEGIN
      UPDATE sessions SET epoch=epoch+1;
    END;`);
  } finally { db.close(); }
  assert.throws(() => verifyUpgradeCopy(file, legacy), { message: 'BUDDY_COPY_FAIL upgrade data-changed' });
});

test('v21 → v29 保留现有群友、机器人与会话，首次打开不凭空创建头像或参考图', t => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-ref-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'buddy.db');
  const previous = new DatabaseSync(file);
  try {
    for (const step of MIGRATIONS.filter(m => m.version <= 21)) {
      if (step.sql) previous.exec(step.sql);
      step.run?.(previous);
    }
    previous.exec("PRAGMA user_version=21; INSERT INTO bots(id,name,app_id,enabled,created_at,updated_at) VALUES ('bot','sample','app',0,1,1);" +
      "INSERT INTO members(bot_id,openid,note,updated_at) VALUES ('bot','member','note',1);" +
      "INSERT INTO sessions(bot_id,peer,session_id,created_at,updated_at) VALUES ('bot','group:one','session',1,1);");
  } finally { previous.close(); }
  for (let i=0; i<2; i++) {
    const db = openDb(file);
    try {
      assert.equal(schemaVersion(db), 31);
      assert.equal(db.prepare('SELECT note FROM members').get().note, 'note');
      assert.equal(db.prepare('SELECT session_id FROM sessions').get().session_id, 'session');
      assert.equal(db.prepare('SELECT app_id FROM bots').get().app_id, 'app');
      assert.equal(db.prepare('SELECT count(*) n FROM member_avatars').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) n FROM bot_references').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) n FROM profile_references').get().n, 0);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
  }
});
