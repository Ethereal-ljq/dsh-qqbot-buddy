import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../lib/core/db.js';
import {
  backupDatabase, listBackups, pruneBackups, startMaintenanceScheduler,
} from '../lib/core/maintenance.js';

test('备份：VACUUM INTO 生成文件、按 keep 清理', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-backup-'));
  const db = openDb(path.join(dir, 'buddy.db'));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS t(a TEXT); INSERT INTO t VALUES ('x')");
    const first = backupDatabase({ db, dataDir: dir, now: 1_700_000_000_000 });
    assert.ok(fs.existsSync(first.file));
    assert.ok(first.bytes > 0);
    backupDatabase({ db, dataDir: dir, now: 1_700_000_001_000 });
    backupDatabase({ db, dataDir: dir, now: 1_700_000_002_000 });
    assert.equal(listBackups({ dataDir: dir }).length, 3);
    const pruned = pruneBackups({ dataDir: dir, keep: 1 });
    assert.ok(pruned.removed >= 1);
    assert.equal(listBackups({ dataDir: dir }).length, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自动备份：开启 autoDaily 后启动即补一份，关闭则不生成', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-autobackup-'));
  const db = openDb(path.join(dir, 'buddy.db'));
  let stop = null;
  try {
    stop = startMaintenanceScheduler({
      db,
      dataDir: dir,
      getBackupConfig: () => ({ autoDaily: true, keep: 2 }),
      intervalMs: 60 * 60 * 1000,
    });
    assert.equal(listBackups({ dataDir: dir }).length, 1);
    stop();
    stop = null;

    const offDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-noauto-'));
    const offDb = openDb(path.join(offDir, 'buddy.db'));
    const offStop = startMaintenanceScheduler({ db: offDb, dataDir: offDir, getBackupConfig: () => ({ autoDaily: false }) });
    assert.equal(listBackups({ dataDir: offDir }).length, 0);
    offStop();
    offDb.close();
    fs.rmSync(offDir, { recursive: true, force: true });
  } finally {
    try { stop?.(); } catch { /* ignore */ }
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
