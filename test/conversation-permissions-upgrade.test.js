// P0.4 使用仓库迁移链的历史前缀构造独立合成库。真实旧版打包启停另见 verify-packed-upgrade。
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createConfigStore } from '../lib/core/config/store.js';
import { migrate, openDb, schemaVersion } from '../lib/core/db.js';
import { MIGRATIONS } from '../lib/core/migrations.js';
import { toolPolicyDecision } from '../lib/tools/catalog.js';

function files(t) {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-permissions-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, backup: join(dir, 'before.db'), file: join(dir, 'upgrade.db'), restored: join(dir, 'restored.db') };
}

function integrity(db, version) {
  assert.equal(schemaVersion(db), version);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

function seed(db, version) {
  db.exec('BEGIN');
  for (const migration of MIGRATIONS.filter(m => m.version <= version).sort((a, b) => a.version - b.version)) {
    if (migration.sql) db.exec(migration.sql);
    migration.run?.(db);
    db.exec('PRAGMA user_version=' + migration.version);
  }
  const admin = { enabled: true, openids: ['legacy'] };
  const data = {
    reply: { enabled: false }, memory: { enabled: true },
    tools: version < 14 ? { capabilities: { memory: false } } : { deny: ['memory_save'] },
  };
  db.exec(`
    INSERT INTO bots(id,name,app_id,enabled,created_at,updated_at) VALUES('b','七七','1234',0,1,1);
    INSERT INTO sessions(bot_id,peer,session_id,epoch,created_at,updated_at) VALUES('b','group:B','dsh-original',7,1,1);
    INSERT INTO members(id,bot_id,openid,nickname,updated_at) VALUES(31,'b','legacy','小明',1);
    INSERT INTO messages(id,bot_id,peer,message_id,created_at) VALUES(32,'b','group:B','original',1);
    INSERT INTO memories(id,bot_id,peer,text,created_at,updated_at) VALUES(33,'b','group:B','fixture',1,1);
  `);
  const insert = db.prepare("INSERT INTO profiles(id,bot_id,name,data,is_default,created_at,updated_at) VALUES(?,'b',?,?,?,1,1)");
  insert.run('base', '默认', JSON.stringify(version === 8 ? { admin } : {}), 1);
  insert.run('shared', '日常', JSON.stringify(version === 8
    ? { ...data, admin: { enabled: false, openids: ['second'] } } : data), 0);
  db.exec("INSERT INTO bindings(id,bot_id,scope,profile_id,priority,created_at) VALUES(34,'b','qq:group:*','shared',3,1)");
  const setting = db.prepare('INSERT INTO settings(bot_id,key,value) VALUES(?,?,?)');
  if (version >= 13) setting.run('b', 'bot', JSON.stringify({ admin }));
  setting.run('', 'defaults', JSON.stringify(version === 8 ? { ...data, admin } : data));
  if (version >= 10) db.exec(`
    INSERT INTO daily_reports(id,bot_id,peer,day,status,delivered,error,created_at,updated_at) VALUES
    (35,'b','group:B','2026-12-01','done',1,'',1,1),
    (36,'b','group:B','2026-12-02','done',0,'UNKNOWN_DELIVERY',1,1);
  `);
  if (version >= 22) db.exec(`
    INSERT INTO member_avatars VALUES(31,'b','1234','fixture',999,'image/png',x'01');
    INSERT INTO bot_references VALUES('b','portrait','fixture','image/png',x'02');
  `);
  if (version >= 23) db.exec("INSERT INTO profile_references VALUES('shared','b','fullBody','fixture','image/png',x'03')");
  db.exec('COMMIT');
  integrity(db, version);
}

function snapshot(db, version) {
  const names = ['bots', 'sessions', 'members', 'messages', 'bindings'];
  if (version >= 10) names.push('daily_reports');
  if (version >= 22) names.push('member_avatars', 'bot_references');
  if (version >= 23) names.push('profile_references');
  return {
    tables: names.map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all().map(({ owner_peer, ...row }) => row)),
    memories: db.prepare('SELECT id,bot_id,peer,text FROM memories').all(),
    profiles: db.prepare('SELECT id,bot_id,is_default FROM profiles ORDER BY id').all(),
  };
}

function verify(db, version, before, dir) {
  integrity(db, 30);
  assert.deepEqual(snapshot(db, version), before);
  const store = createConfigStore({ db, workspaceRoot: dir });
  const cfg = store.getEffectiveSettings('b', 'group:B');
  assert.deepEqual(cfg.admin, { enabled: true, openids: version === 8 ? ['legacy', 'second'] : ['legacy'] });
  assert.equal(store.resolveProfile('b', 'group:B').profile.id, 'shared');
  assert.equal(store.resolveProfile('b', 'c2c:visitor').profile.id, 'base');
  const seedData = JSON.parse(db.prepare("SELECT value FROM settings WHERE bot_id='' AND key='defaults'").get().value);
  for (const doc of [store.getProfile('shared').data, seedData]) {
    assert.equal(doc.admin, undefined);
    assert.equal(doc.tools.capabilities?.memory, undefined);
    assert.equal(doc.memory.enabled, true);
    assert.equal(doc.reply.enabled, false);
    assert.equal(toolPolicyDecision({ settings: doc, name: 'memory_save' }).code, 'denied');
  }
  assert.equal(toolPolicyDecision({ settings: cfg, name: 'memory_save' }).code, 'denied');
  const images = () => ['member_avatars', 'bot_references', 'profile_references']
    .map(name => db.prepare('SELECT count(*) n FROM ' + name).get().n);
  assert.deepEqual(images(), [Number(version >= 22), Number(version >= 22), Number(version >= 23)]);
  // 在单独的回滚点检查换绑动作，重开时仍须保留全部原始形象。
  db.exec("SAVEPOINT probe; UPDATE bots SET app_secret='renewed' WHERE id='b'");
  assert.deepEqual(snapshot(db, version).tables.slice(1), before.tables.slice(1));
  db.exec("UPDATE bots SET app_id='changed' WHERE id='b'");
  assert.deepEqual(images(), [0, 0, 0]);
  db.exec('ROLLBACK TO probe; RELEASE probe');
  return db.prepare('SELECT id,data FROM profiles ORDER BY id').all()
    .concat(db.prepare('SELECT * FROM settings ORDER BY bot_id,key').all());
}

test('P0.4 新库创建并重开，默认管理员门控与未显式播种的默认档', t => {
  const { dir, file } = files(t);
  let db = openDb(file);
  try {
    const { id } = createConfigStore({ db, workspaceRoot: dir }).createBot({ name: '新建', enabled: false });
    db.close();
    db = openDb(file);
    integrity(db, 30);
    const store = createConfigStore({ db, workspaceRoot: dir });
    assert.deepEqual(store.listProfiles(id).map(p => p.data), [{}]);
    assert.deepEqual(store.getSettings(id).admin, { enabled: true, openids: [] });
  } finally { db.close(); }
});

for (const version of [8, 13, 14, 18, 21, 22, 23, 24, 25, 26, 27, 28]) {
  test('P0.4 v' + version + ' → v29、重开、独立还原，核对权限、身份与原始关联', t => {
    const { dir, backup, file, restored } = files(t);
    const old = new DatabaseSync(backup);
    let before;
    try {
      seed(old, version);
      before = snapshot(old, version);
    } finally { old.close(); }
    const original = readFileSync(backup);
    copyFileSync(backup, file);
    if (version === 22) {
      const interrupted = new DatabaseSync(file);
      try {
        // 让 v23 建表之后的索引创建失败，检查整步回滚。
        interrupted.exec('CREATE INDEX idx_profile_references_bot ON profiles(bot_id)');
        assert.throws(() => migrate(interrupted), /v23.*idx_profile_references_bot/);
        integrity(interrupted, 22);
        assert.equal(interrupted.prepare("SELECT name FROM sqlite_master WHERE name='profile_references'").get(), undefined);
        assert.deepEqual(snapshot(interrupted, version), before);
        interrupted.exec('DROP INDEX idx_profile_references_bot');
      } finally { interrupted.close(); }
    }
    if (version === 27) {
      const interrupted = new DatabaseSync(file);
      try {
        // 在 v28 最后一条语句制造索引冲突，确认账本和策略都能安全回到升级前。
        interrupted.exec('CREATE INDEX audit_kind_time ON audit(at)');
        assert.throws(() => migrate(interrupted), /v28.*audit_kind_time/);
        integrity(interrupted, 27);
        assert.equal(interrupted.prepare("SELECT name FROM sqlite_master WHERE name='image_quota'").get(), undefined);
        assert.deepEqual(snapshot(interrupted, version), before);
        interrupted.exec('DROP INDEX audit_kind_time');
      } finally { interrupted.close(); }
    }
    let first;
    for (let pass = 0; pass < 2; pass++) {
      const db = openDb(file);
      try {
        const after = verify(db, version, before, dir);
        if (pass === 0) first = after;
        else {
          assert.deepEqual(after, first);
          const store = createConfigStore({ db, workspaceRoot: dir });
          const { id } = store.createBot({ name: '种子验证', enabled: false });
          const seeded = store.getSettings(id);
          assert.equal(seeded.reply.enabled, false);
          assert.deepEqual(seeded.admin, { enabled: true, openids: [] });
          assert.equal(toolPolicyDecision({ settings: seeded, name: 'memory_save' }).code, 'denied');
        }
      } finally { db.close(); }
    }
    assert.deepEqual(readFileSync(backup), original);
    copyFileSync(backup, restored);
    assert.deepEqual(readFileSync(restored), original);
    const rollback = new DatabaseSync(restored, { readOnly: true });
    try {
      integrity(rollback, version);
      assert.deepEqual(snapshot(rollback, version), before);
    } finally { rollback.close(); }
  });
}

test('P4 v26 中断回滚后重试保留文档、分块、FTS、头像和删除后的自增水位', t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('PRAGMA foreign_keys=ON');
  seed(db,26);
  db.exec(`
    INSERT INTO kb_docs(id,bot_id,source,title,hash,created_at,updated_at) VALUES(55,'b','rule','旧标题','hash',1,1);
    INSERT INTO kb_chunks(id,doc_id,ord,text,title) VALUES(56,55,1,'旧文档正文','旧标题');
    UPDATE sqlite_sequence SET seq=999 WHERE name IN ('members','kb_docs','kb_chunks');
    CREATE TABLE knowledge_shares(x);
  `);
  assert.throws(()=>migrate(db),/v27/);
  integrity(db,26);
  db.exec('DROP TABLE knowledge_shares');
  assert.equal(migrate(db), 30);
  integrity(db, 30);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_sequence WHERE seq=999").get().n,3);
  assert.equal(db.prepare("SELECT member_id FROM member_avatars").get().member_id,31);
  assert.equal(db.prepare("SELECT rowid FROM kb_chunks_fts WHERE kb_chunks_fts MATCH '旧文档'").get().rowid,56);
  db.exec("UPDATE kb_chunks SET text='更新后正文' WHERE id=56");
  assert.equal(db.prepare("SELECT rowid FROM kb_chunks_fts WHERE kb_chunks_fts MATCH '更新后'").get().rowid,56);
  db.exec("INSERT INTO kb_chunks_fts(kb_chunks_fts,rank) VALUES ('integrity-check',1)");
  db.exec("UPDATE bots SET app_id='other' WHERE id='b'");
  assert.equal(db.prepare('SELECT count(*) n FROM member_avatars').get().n,0);
});
