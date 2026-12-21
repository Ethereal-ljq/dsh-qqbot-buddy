// 输入必须是维护者已脱敏、停写且独立的 v14 或 v18 快照。只对临时文件打开 SQLite。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { serialize } from 'node:v8';
import { openDb, schemaVersion } from '../lib/core/db.js';
import { createReportStore } from '../lib/core/reports/store.js';

const tables = [
  'meta', 'bots', 'profiles', 'bindings', 'sessions', 'settings', 'memories', 'kb_docs',
  'kb_chunks', 'members', 'personas', 'stickers', 'audit', 'console_tokens', 'console_sessions',
  'job_state', 'messages', 'tts_providers', 'flow_messages', 'daily_reports',
];

class VerificationError extends Error {}

function check(ok, code) {
  if (!ok) throw new VerificationError(code);
}

function standalone(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  check(stat?.isFile() && stat.size > 0, 'invalid-file');
  check(!['-wal', '-shm', '-journal'].some(suffix => existsSync(file + suffix)), 'sidecar-present');
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
}

function integrity(db, version, from) {
  check(schemaVersion(db) === version, 'wrong-version');
  check(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'integrity');
  check(!db.prepare('PRAGMA foreign_key_check').get(), 'foreign-key');
  for (const name of ['memories_fts', 'messages_fts', 'kb_chunks_fts']) {
    db.exec(`INSERT INTO ${name}(${name}, rank) VALUES('integrity-check', 1)`);
  }
  if (version === 31) {
    if (from === 14) check(!db.prepare("SELECT 1 FROM memories WHERE scope IS NOT CASE WHEN peer IS NULL THEN 'bot' ELSE 'peer' END LIMIT 1").get(), 'scope');
    const columns = db.prepare("PRAGMA index_info('idx_messages_dedup')").all().map(r => r.name);
    check(columns.join() === 'bot_id,peer,message_id', 'message-index');
    db.prepare('SELECT pending_seq, pending_hash FROM qq_inbox_seen LIMIT 0').all();
    db.prepare('SELECT bot_id, peer, enabled, meta_json FROM bot_conversations LIMIT 0').all();
    db.prepare('SELECT bot_id, peer, openid, group_nickname, group_role FROM member_groups LIMIT 0').all();
  }
}

// 逐行摘要，不将聊天正文、标识或指纹写入输出。v15 为 memories 追加的列独立验证。
function snapshot(db, from) {
  const counts = {};
  const hash = createHash('sha256');
  const original = from === 18 ? [...tables, 'memory_episodes', 'memory_embeddings', 'job_runs'] : tables;
  for (const name of original) {
    const columns = from === 14 && name === 'memories' ? 'id,bot_id,peer,kind,text,tags,source,created_at,updated_at' : '*';
    const stmt = db.prepare(`SELECT ${columns} FROM ${name} ORDER BY rowid`);
    stmt.setReadBigInts(true);
    hash.update(name);
    counts[name] = 0;
    for (const row of stmt.iterate()) {
      if (name === 'settings' && row.key === 'bot-access') continue;
      if (name === "members" || name === "kb_docs") delete row.owner_peer;
      hash.update(serialize(row));
      counts[name]++;
    }
  }
  return { counts, digest: hash.digest('hex') };
}

function checkCredentials(db) {
  // 仅排除显式凭据，不能代替维护者对正文、配置、路径等的脱敏确认。
  check(!db.prepare(`SELECT 1 FROM bots WHERE app_secret != ''
    UNION ALL SELECT 1 FROM tts_providers WHERE secret != ''
    UNION ALL SELECT 1 FROM console_tokens
    UNION ALL SELECT 1 FROM console_sessions LIMIT 1`).get(), 'credentials-present');
}

export function verifyUpgradeCopy(file, baselines) {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-copy-'));
  const base = join(dir, 'baseline.sqlite');
  const target = join(dir, 'upgrade.sqlite');
  const rollback = join(dir, 'rollback.sqlite');
  let stage = 'copy';
  let db;
  try {
    const stamp = standalone(file);
    copyFileSync(file, base);
    check(standalone(file) === stamp, 'source-changed');
    // 保留一份从未由 SQLite 打开的回退基线。
    copyFileSync(base, target);
    stage = 'preflight';
    db = new DatabaseSync(target);
    const from = schemaVersion(db);
    const legacy = baselines[from];
    check((from === 14 || from === 18) && legacy, 'wrong-version');
    checkCredentials(db);
    integrity(db, from, from);
    const before = snapshot(db, from);
    const deliveredBefore = db.prepare('SELECT count(*) AS n FROM daily_reports WHERE delivered=1').get().n;
    db.close();
    db = null;

    stage = 'upgrade';
    db = openDb(target);
    integrity(db, 31, from);
    check(snapshot(db, from).digest === before.digest, 'data-changed');
    // 仅在临时升级库标记至多两条已生成但未投递的日报，绝不触发发送。
    const keys = db.prepare(`SELECT bot_id AS botId, peer, day FROM daily_reports
      WHERE status='done' AND delivered=0 ORDER BY id LIMIT 2`).all();
    const at = Date.now();
    const current = createReportStore({ db, now: () => at });
    for (const key of keys) check(current.markDelivered(key)?.delivered, 'mark-delivered');
    const expected = snapshot(db, from).digest;
    db.close();
    db = null;

    stage = 'restart';
    db = openDb(target);
    integrity(db, 31, from);
    check(snapshot(db, from).digest === expected, 'restart-changed');
    const restarted = createReportStore({ db });
    for (const key of keys) check(restarted.get(key)?.delivered, 'delivery-lost');
    db.close();
    db = null;

    stage = 'rollback';
    copyFileSync(base, rollback);
    db = legacy.openDb(rollback);
    integrity(db, from, from);
    check(snapshot(db, from).digest === before.digest, 'rollback-changed');
    const old = legacy.createReportStore({ db, now: () => at });
    for (const key of keys) {
      check(old.get(key)?.delivered === false, 'unexpected-delivery');
      check(old.markDelivered(key)?.delivered, 'reconcile');
    }
    check(snapshot(db, from).digest === expected, 'reconcile-mismatch');
    db.close();
    db = null;
    check(standalone(file) === stamp, 'source-changed');
    return { from, to: 28, restart: true, restored: from, counts: before.counts,
      deliveredBefore, simulated: keys.length, reconciled: keys.length };
  } catch (error) {
    // SQLite 错误可能包含路径、字段值或触发器内容，仅保留固定的失败类型。
    const reason = error instanceof VerificationError ? error.message : 'database-error';
    throw new Error('BUDDY_COPY_FAIL ' + stage + ' ' + reason);
  } finally {
    try { db?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
