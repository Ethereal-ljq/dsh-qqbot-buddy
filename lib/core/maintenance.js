/**
 * core/maintenance —— 整机维护：审计保留期清理 + 数据库备份/瘦身 + 体积统计。
 *
 * - 启动即跑一次，之后每小时检查；审计清理每天最多一次（避免每小时空转）。
 * - 自动备份默认关闭（backup.autoDaily）；开启后每天最多一份，按 backup.keep 保留。
 * - 只依赖 node:sqlite 与 fs，不碰宿主服务，插件卸载时由外部调用返回的 stop()。
 */
import fs from 'node:fs';
import path from 'node:path';

import { all, get, run, withTx } from './db.js';
import { cleanupExpiredJobRuns, recordJobRun } from './job-runs.js';
import { textSimilarity, hasPolarityConflict } from './memory/store.js';

/** 参与体积统计的主表（排除 FTS 影子表）。 */
export const STAT_TABLES = Object.freeze([
  'bots', 'profiles', 'bindings', 'sessions', 'settings',
  'memories', 'memory_episodes', 'memory_embeddings',
  'kb_docs', 'kb_chunks', 'members', 'personas', 'stickers',
  'messages', 'flow_messages', 'daily_reports', 'audit', 'job_runs', 'console_sessions',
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

/**
 * 夜间睡眠整理（Stage 3.3）：
 * 1) 清理过期的 L1 memory_episodes；
 * 2) 软归档 expires_at <= now 的临时记忆；
 * 3) 对长期未被召回（> staleDays 天且 recall_count=0）且 importance <= maxImportance 的自动提炼记忆软归档
 *    （保护 manual / tool / v1-memory 等人工或存量记忆不被误归档，控制台可随时恢复）。
 */
export function cleanupMemoryLifecycle({
  db,
  botId = '',
  now = Date.now(),
  staleDays = 60,
  maxImportance = 2,
} = {}) {
  if (!db) return { expiredEpisodes: 0, expiredMemories: 0, archivedStale: 0 };
  const owner = typeof botId === 'string' ? botId.trim() : '';
  const stamp = Number(now) || Date.now();
  const days = Math.max(7, Math.min(3650, Math.floor(Number(staleDays) || 60)));
  const maxImp = Math.max(1, Math.min(4, Math.floor(Number(maxImportance) || 2)));
  const cutoff = stamp - days * ONE_DAY_MS;
  try {
    return withTx(db, () => {
      let expiredEpisodes = 0;
      try {
        const epRes = owner
          ? run(db, 'DELETE FROM memory_episodes WHERE bot_id = ? AND expires_at IS NOT NULL AND expires_at <= ?', owner, stamp)
          : run(db, 'DELETE FROM memory_episodes WHERE expires_at IS NOT NULL AND expires_at <= ?', stamp);
        expiredEpisodes = Number(epRes && epRes.changes) || 0;
      } catch { /* 老库尚无 memory_episodes 表时忽略 */ }

      let expiredMemories = 0;
      let archivedStale = 0;
      try {
        const expRes = owner
          ? run(
            db,
            'UPDATE memories SET archived_at = ?, updated_at = ? WHERE bot_id = ? AND archived_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?',
            stamp, stamp, owner, stamp,
          )
          : run(
            db,
            'UPDATE memories SET archived_at = ?, updated_at = ? WHERE archived_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?',
            stamp, stamp, stamp,
          );
        expiredMemories = Number(expRes && expRes.changes) || 0;

        const staleRes = owner
          ? run(
            db,
            "UPDATE memories SET archived_at = ?, updated_at = ? WHERE bot_id = ? AND archived_at IS NULL AND recall_count = 0 AND importance <= ? AND COALESCE(updated_at, created_at) < ? AND source = 'auto-collect'",
            stamp, stamp, owner, maxImp, cutoff,
          )
          : run(
            db,
            "UPDATE memories SET archived_at = ?, updated_at = ? WHERE archived_at IS NULL AND recall_count = 0 AND importance <= ? AND COALESCE(updated_at, created_at) < ? AND source = 'auto-collect'",
            stamp, stamp, maxImp, cutoff,
          );
        archivedStale = Number(staleRes && staleRes.changes) || 0;
      } catch { /* 老库尚无 v15 列时忽略 */ }

      return { expiredEpisodes, expiredMemories, archivedStale };
    });
  } catch (err) {
    return {
      expiredEpisodes: 0,
      expiredMemories: 0,
      archivedStale: 0,
      error: (err && err.message) || String(err),
    };
  }
}

function parseJsonTags(raw) {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * 存量记忆手动整理（同 peer 作用域内聚类高相似度重复记忆）：
 * - 严格按 (bot_id, peer) 分桶，绝不跨群或跨私聊合并；
 * - 每簇保留「重要度最高 → 召回最多 → 最新 → id 最大」的代表条，合并标签，其余软归档（可恢复）；
 * - dryRun=true 只预览不动库，dryRun=false 在单事务内落库。
 */
export function consolidateMemories({
  db,
  botId,
  dryRun = true,
  threshold = 0.85,
  limit = 1000,
  applyPlan = null,
  now = Date.now(),
} = {}) {
  if (!db) throw new TypeError('consolidateMemories: 需要 db');
  const owner = String(botId ?? '').trim();
  if (!owner) throw new TypeError('consolidateMemories: 需要 botId');
  const minSim = Math.max(0.7, Math.min(0.99, Number(threshold) || 0.85));
  const maxRows = Math.max(10, Math.min(2000, Math.floor(Number(limit) || 1000)));
  const stamp = Number(now) || Date.now();

  // 按预览计划精确执行：校验每条记录的 updated_at 未变化且同 peer，避免预览后新编辑导致误归档
  if (!dryRun && Array.isArray(applyPlan)) {
    let archivedCount = 0;
    let appliedClusters = 0;
    withTx(db, () => {
      for (const item of applyPlan) {
        if (!item || typeof item !== 'object') continue;
        const keepId = Number(item.keepId);
        const dupItems = Array.isArray(item.duplicates) ? item.duplicates : [];
        if (!Number.isInteger(keepId) || keepId <= 0 || dupItems.length === 0) continue;
        const keeper = get(
          db,
          'SELECT id, peer, tags, updated_at AS updatedAt, archived_at AS archivedAt FROM memories WHERE id = ? AND bot_id = ? AND (peer IS NOT NULL OR EXISTS(SELECT 1 FROM bot_policy_state p WHERE p.bot_id=memories.bot_id AND p.data_mode=\'shared\'))',
          keepId, owner,
        );
        if (!keeper || keeper.archivedAt !== null) {
          throw new Error('存量记忆在预览后已变动（代表条 #' + keepId + ' 不可用），请重新扫描预览');
        }
        if (item.keepUpdatedAt !== undefined && Number(keeper.updatedAt) !== Number(item.keepUpdatedAt)) {
          throw new Error('存量记忆在预览后已编辑（#' + keepId + '），请重新扫描预览');
        }
        const mergedTags = new Set(parseJsonTags(keeper.tags));
        const dupIdsToArchive = [];
        for (const dup of dupItems) {
          const dupId = Number(typeof dup === 'object' && dup !== null ? dup.id : dup);
          const expectedUpdatedAt = typeof dup === 'object' && dup !== null ? dup.updatedAt : undefined;
          if (!Number.isInteger(dupId) || dupId <= 0 || dupId === keepId) continue;
          const row = get(
            db,
            'SELECT id, peer, tags, updated_at AS updatedAt, archived_at AS archivedAt FROM memories WHERE id = ? AND bot_id = ? AND (peer IS NOT NULL OR EXISTS(SELECT 1 FROM bot_policy_state p WHERE p.bot_id=memories.bot_id AND p.data_mode=\'shared\'))',
            dupId, owner,
          );
          if (!row || row.archivedAt !== null || (row.peer ?? null) !== (keeper.peer ?? null)) {
            throw new Error('存量记忆在预览后已变动（#' + dupId + '），请重新扫描预览');
          }
          if (expectedUpdatedAt !== undefined && Number(row.updatedAt) !== Number(expectedUpdatedAt)) {
            throw new Error('存量记忆在预览后已编辑（#' + dupId + '），请重新扫描预览');
          }
          for (const tag of parseJsonTags(row.tags)) mergedTags.add(tag);
          dupIdsToArchive.push(dupId);
        }
        if (dupIdsToArchive.length === 0) continue;
        const tagsJson = mergedTags.size > 0 ? JSON.stringify([...mergedTags]) : null;
        run(db, 'UPDATE memories SET tags = ?, updated_at = ? WHERE id = ? AND bot_id = ?', tagsJson, stamp, keepId, owner);
        for (const dupId of dupIdsToArchive) {
          const res = run(
            db,
            'UPDATE memories SET archived_at = ?, updated_at = ? WHERE id = ? AND bot_id = ? AND archived_at IS NULL',
            stamp, stamp, dupId, owner,
          );
          if (res && res.changes) archivedCount += 1;
        }
        appliedClusters += 1;
      }
    });
    return {
      ok: true,
      dryRun: false,
      scanned: applyPlan.length,
      clusterCount: appliedClusters,
      archivedCount,
      clusters: [],
    };
  }

  const rows = all(
    db,
    `SELECT id, peer, kind, text, tags, source, importance, recall_count AS recallCount,
            created_at AS createdAt, updated_at AS updatedAt
     FROM memories
     WHERE bot_id = ? AND archived_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
       AND (peer IS NOT NULL OR EXISTS(SELECT 1 FROM bot_policy_state p WHERE p.bot_id=memories.bot_id AND p.data_mode='shared'))
     ORDER BY importance DESC, recall_count DESC, updated_at DESC, id DESC
     LIMIT ?`,
    owner, stamp, maxRows,
  );

  // 按精确 peer 分桶（peer IS NULL 独立一桶），防止跨作用域合并
  const buckets = new Map();
  for (const row of rows) {
    const key = row.peer === null || row.peer === undefined ? '__global__' : String(row.peer);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }

  const clusters = [];
  let totalArchived = 0;
  for (const list of buckets.values()) {
    const visited = new Set();
    for (let i = 0; i < list.length; i += 1) {
      const keeper = list[i];
      if (visited.has(keeper.id)) continue;
      visited.add(keeper.id);
      const dups = [];
      const mergedTags = new Set(parseJsonTags(keeper.tags));
      for (let j = i + 1; j < list.length; j += 1) {
        const candidate = list[j];
        if (visited.has(candidate.id)) continue;
        // 极性相反的事实绝不归为一簇（例如「生日是 3 月 5 日」与「生日不是 3 月 5 日」）
        if (hasPolarityConflict(keeper.text, candidate.text)) continue;
        const sim = textSimilarity(keeper.text, candidate.text);
        if (sim >= minSim) {
          visited.add(candidate.id);
          dups.push({
            id: Number(candidate.id),
            text: candidate.text,
            similarity: sim,
            updatedAt: Number(candidate.updatedAt),
          });
          for (const tag of parseJsonTags(candidate.tags)) mergedTags.add(tag);
        }
      }
      if (dups.length > 0) {
        clusters.push({
          peer: keeper.peer ?? null,
          keepId: Number(keeper.id),
          keepText: keeper.text,
          keepUpdatedAt: Number(keeper.updatedAt),
          mergedTags: [...mergedTags],
          archiveIds: dups.map((d) => d.id),
          duplicates: dups,
        });
        totalArchived += dups.length;
      }
    }
  }

  if (!dryRun && clusters.length > 0) {
    withTx(db, () => {
      for (const cluster of clusters) {
        const tagsJson = cluster.mergedTags.length > 0 ? JSON.stringify(cluster.mergedTags) : null;
        run(db, 'UPDATE memories SET tags = ?, updated_at = ? WHERE id = ? AND bot_id = ?', tagsJson, stamp, cluster.keepId, owner);
        for (const dupId of cluster.archiveIds) {
          run(
            db,
            'UPDATE memories SET archived_at = ?, updated_at = ? WHERE id = ? AND bot_id = ? AND archived_at IS NULL',
            stamp, stamp, dupId, owner,
          );
        }
      }
    });
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    scanned: rows.length,
    clusterCount: clusters.length,
    archivedCount: totalArchived,
    clusters: clusters.slice(0, 50),
  };
}

// ── 调度 ────────────────────────────────────────────────────

/**
 * 维护任务调度器。
 * @param {{db:object, dataDir?:string, getRetainDays?:Function, getBackupConfig?:Function, onMemorySweep?:Function, logger?:object, now?:Function, intervalMs?:number}} options
 * @returns {() => void} stop
 */
export function startMaintenanceScheduler({
  db,
  dataDir = '',
  getRetainDays = () => 90,
  getBackupConfig = () => ({}),
  onMemorySweep = null,
  logger,
  now = Date.now,
  intervalMs = 60 * 60 * 1000,
} = {}) {
  if (!db) throw new Error('startMaintenanceScheduler 需要 db');
  let lastAuditRun = 0;
  let lastMemoryRun = 0;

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
    const jobClean = cleanupExpiredJobRuns({ db, retainDays, now: stamp });
    if (jobClean.removed > 0) logger?.info?.('[maintenance] 已清理 ' + jobClean.removed + ' 条过期任务流水（保留 ' + retainDays + ' 天）');
  };

  const runMemoryLifecycle = () => {
    const stamp = now();
    if (stamp - lastMemoryRun < ONE_DAY_MS) return;
    const t0 = Date.now();
    const result = cleanupMemoryLifecycle({ db, now: stamp });
    const durationMs = Math.max(0, Date.now() - t0);
    if (result.error) {
      logger?.warn?.('[maintenance] 记忆睡眠整理失败: ' + result.error);
      recordJobRun(db, {
        at: stamp,
        job: 'memory-cleanup',
        trigger: 'schedule',
        outcome: 'error',
        reason: result.error,
        durationMs,
        summary: { error: result.error },
      });
      return;
    }
    lastMemoryRun = stamp;
    const total = result.expiredEpisodes + result.expiredMemories + result.archivedStale;
    recordJobRun(db, {
      at: stamp,
      job: 'memory-cleanup',
      trigger: 'schedule',
      outcome: total > 0 ? 'cleaned' : 'noop',
      reason: total > 0
        ? ('过期情景 ' + result.expiredEpisodes + ' / 过期记忆 ' + result.expiredMemories + ' / 陈旧归档 ' + result.archivedStale)
        : '无过期或陈旧条目',
      durationMs,
      summary: {
        expiredEpisodes: result.expiredEpisodes,
        expiredMemories: result.expiredMemories,
        archivedStale: result.archivedStale,
      },
    });
    if (total > 0) {
      logger?.info?.('[maintenance] 记忆睡眠整理完成: 过期情景=' + result.expiredEpisodes
        + ' 过期记忆=' + result.expiredMemories + ' 陈旧归档=' + result.archivedStale);
      try { onMemorySweep?.(result); } catch { /* ignore */ }
    }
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

  const tick = () => { runAudit(); runMemoryLifecycle(); runBackup(); };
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
