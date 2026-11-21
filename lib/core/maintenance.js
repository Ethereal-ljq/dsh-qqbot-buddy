/**
 * core/maintenance —— 整机维护：审计保留期清理 + 数据库备份/瘦身 + 体积统计。
 *
 * - 启动即跑一次，之后每小时检查；审计清理每天最多一次（避免每小时空转）。
 * - 自动备份默认关闭（backup.autoDaily）；开启后每天最多一份，按 backup.keep 保留。
 * - 只依赖 node:sqlite 与 fs，不碰宿主服务，插件卸载时由外部调用返回的 stop()。
 */
import fs from 'node:fs';
import path from 'node:path';

import { all, get, run } from './db.js';

/** 参与体积统计的主表（排除 FTS 影子表）。 */
export const STAT_TABLES = Object.freeze([
  'bots', 'profiles', 'bindings', 'sessions', 'settings',
  'memories', 'kb_docs', 'kb_chunks', 'members', 'personas', 'stickers',
  'messages', 'flow_messages', 'daily_reports', 'audit', 'console_sessions',
]);

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/** 删除超过保留期的审计记录。retainDays <= 0 时不清。 */
export function cleanupExpiredAudit({ db, retainDays, now = Date.now() } = {}) {
  const days = Number(retainDays);
  if (!db || !Number.isFinite(days) || days <= 0) return { removed: 0, cutoff: 0 };
  const cutoff = now - days * ONE_DAY_MS;
  let removed = 0;
  try {
    const result = run(db, 'DELETE FROM audit WHERE at < ?', cutoff);
    removed = Number(result && result.changes) || 0;
  } catch {
    return { removed: 0, cutoff, error: '清理失败' };
  }
  return { removed, cutoff };
}

/** 数据库体积与主表行数（只读快照）。 */
export function collectDbStats({ db, dbPath = '' } = {}) {
  const tables = {};
  for (const name of STAT_TABLES) {
    try {
      tables[name] = Number(get(db, 'SELECT COUNT(*) AS n FROM "' + name + '"').n) || 0;
    } catch {
      tables[name] = null; // 老库没有该表
    }
  }
  let bytes = 0;
  let walBytes = 0;
  try { if (dbPath) bytes = fs.statSync(dbPath).size; } catch { /* ignore */ }
  try { if (dbPath) walBytes = fs.statSync(dbPath + '-wal').size; } catch { /* ignore */ }
  return { bytes, walBytes, totalBytes: bytes + walBytes, tables };
}

/** 每页/每表最新的 N 行（诊断用；不做全表扫描）。 */
export function collectRecentAudit({ db, limit = 20 } = {}) {
  const size = Math.max(1, Math.min(200, Number(limit) || 20));
  try { return all(db, 'SELECT * FROM audit ORDER BY at DESC LIMIT ?', size); } catch { return []; }
}

// ── 备份 ────────────────────────────────────────────────────

function backupsDir(dataDir) {
  if (!dataDir) throw new Error('备份需要 dataDir');
  return path.join(dataDir, 'backups');
}

/** 列出备份文件（按 mtime 倒序，最多 limit 个）。 */
export function listBackups({ dataDir, limit = 20 } = {}) {
  const dir = backupsDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!/\.db$/i.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      out.push({ name, path: file, bytes: stat.size, mtime: stat.mtimeMs });
    } catch { /* ignore */ }
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, Math.max(1, Number(limit) || 20));
}

/** 用 VACUUM INTO 生成一致性快照（不阻塞读、不拼接 SQL 路径）。 */
export function backupDatabase({ db, dataDir, now = Date.now() } = {}) {
  if (!db) throw new Error('备份需要 db');
  const dir = backupsDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  // 同毫秒并发（手动 + 自动）时避免 VACUUM INTO 撞文件名
  const suffix = Math.random().toString(36).slice(2, 6);
  const file = path.join(dir, 'buddy-' + stamp + '-' + suffix + '.db');
  db.prepare('VACUUM INTO ?').run(file);
  let bytes = 0;
  try { bytes = fs.statSync(file).size; } catch { /* ignore */ }
  return { file, bytes };
}

/** 只保留最近 keep 份备份，返回删除数量。 */
export function pruneBackups({ dataDir, keep = 7 } = {}) {
  const limit = Math.max(1, Math.min(60, Number(keep) || 7));
  const items = listBackups({ dataDir, limit: 500 });
  const stale = items.slice(limit);
  let removed = 0;
  for (const item of stale) {
    try { fs.rmSync(item.path, { force: true }); removed += 1; } catch { /* ignore */ }
  }
  return { removed, kept: Math.min(items.length, limit) };
}

// ── 调度 ────────────────────────────────────────────────────

/**
 * 维护任务调度器。
 * @param {{db:object, dataDir?:string, getRetainDays?:Function, getBackupConfig?:Function, logger?:object, now?:Function, intervalMs?:number}} options
 * @returns {() => void} stop
 */
export function startMaintenanceScheduler({
  db,
  dataDir = '',
  getRetainDays = () => 90,
  getBackupConfig = () => ({}),
  logger,
  now = Date.now,
  intervalMs = 60 * 60 * 1000,
} = {}) {
  if (!db) throw new Error('startMaintenanceScheduler 需要 db');
  let lastAuditRun = 0;

  const runAudit = () => {
    const stamp = now();
    if (stamp - lastAuditRun < ONE_DAY_MS) return;
    let retainDays = 90;
    try { retainDays = Number(getRetainDays()); } catch { /* 保持默认 */ }
    const result = cleanupExpiredAudit({ db, retainDays, now: stamp });
    if (result.error) {
      logger?.warn?.('[maintenance] 审计清理失败: ' + result.error);
      return;
    }
    lastAuditRun = stamp;
    if (result.removed > 0) logger?.info?.('[maintenance] 已清理 ' + result.removed + ' 条过期审计（保留 ' + retainDays + ' 天）');
  };

  const runBackup = () => {
    if (dataDir === '') return;
    let cfg = {};
    try { cfg = getBackupConfig() || {}; } catch { cfg = {}; }
    if (cfg.autoDaily !== true) return;
    let keep = Number(cfg.keep);
    if (!Number.isFinite(keep) || keep <= 0) keep = 7;
    const items = listBackups({ dataDir, limit: 1 });
    const stamp = now();
    if (items.length > 0 && stamp - items[0].mtime < ONE_DAY_MS) return;
    try {
      const result = backupDatabase({ db, dataDir, now: stamp });
      const pruned = pruneBackups({ dataDir, keep });
      logger?.info?.('[maintenance] 自动备份完成: ' + path.basename(result.file) + '（' + result.bytes + 'B，保留 ' + pruned.kept + ' 份）');
    } catch (err) {
      logger?.warn?.('[maintenance] 自动备份失败: ' + (err && err.message ? err.message : String(err)));
    }
  };

  const tick = () => { runAudit(); runBackup(); };
  tick();
  const timer = setInterval(tick, Math.max(60 * 1000, Number(intervalMs) || 60 * 60 * 1000));
  if (timer && typeof timer.unref === 'function') timer.unref();

  let stopped = false;
  return function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}
