/**
 * core/job-runs —— 后台任务持久化运行流水（SQLite `job_runs` 表）。
 *
 * 用于记录记忆提炼（memory-collect）、向量回填（memory-backfill）、睡眠整理（memory-cleanup）等
 * 后台任务的每次执行摘要，让用户在控制台「日志与诊断 → 后台任务」中回溯“为什么近期未写入”。
 *
 * 所有写入均为尽力而为（best-effort）：写表失败只静默降级，绝不阻断业务主流程。
 */
import { all, run } from './db.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REASON_CHARS = 500;
const MAX_SUMMARY_CHARS = 16000;

/** 视为失败/异常的 outcome 集合（供筛选器与前端展示复用）。 */
export const FAILED_JOB_OUTCOMES = Object.freeze(new Set([
  'parse-empty',
  'llm-error',
  'write-error',
  'empty-transcript',
  'no-route',
  'error',
  'busy',
  'delivery-failed',
  'delivery-unknown',
  'permission-denied',
  'interrupted',
]));

function safeStringifySummary(summary) {
  if (!summary || typeof summary !== 'object') return '{}';
  try {
    const raw = JSON.stringify(summary);
    if (raw.length <= MAX_SUMMARY_CHARS) return raw;
    // 超长时保留顶层标量字段与裁剪后的 items 摘要，保证仍为合法 JSON
    const slim = {};
    for (const [k, v] of Object.entries(summary)) {
      if (v === null || typeof v === 'number' || typeof v === 'boolean') {
        slim[k] = v;
      } else if (typeof v === 'string') {
        slim[k] = v.slice(0, 400);
      } else if (Array.isArray(v)) {
        slim[k] = v.slice(0, 20);
      } else if (typeof v === 'object') {
        slim[k] = v;
      }
    }
    slim._truncated = true;
    const next = JSON.stringify(slim);
    return next.length <= MAX_SUMMARY_CHARS ? next : JSON.stringify({ _truncated: true });
  } catch {
    return '{}';
  }
}

function parseSummary(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function mapRow(row) {
  return {
    id: Number(row.id) || 0,
    at: Number(row.at) || 0,
    job: String(row.job || ''),
    botId: String(row.bot_id || ''),
    peer: String(row.peer || ''),
    trigger: String(row.trigger || 'auto'),
    outcome: String(row.outcome || ''),
    reason: String(row.reason || ''),
    durationMs: Number(row.duration_ms) || 0,
    summary: parseSummary(row.summary),
  };
}

/** 写入一条任务执行记录（best-effort，不抛异常）。 */
export function recordJobRun(db, {
  at = Date.now(),
  job = '',
  botId = '',
  peer = '',
  trigger = 'auto',
  outcome = '',
  reason = '',
  durationMs = 0,
  summary = {},
} = {}) {
  if (!db) return null;
  const cleanJob = String(job || '').trim().slice(0, 64);
  if (!cleanJob) return null;
  const stamp = Number.isFinite(Number(at)) && Number(at) > 0 ? Math.floor(Number(at)) : Date.now();
  const cleanBot = String(botId || '').trim().slice(0, 120);
  const cleanPeer = String(peer || '').trim().slice(0, 160);
  const cleanTrigger = String(trigger || 'auto').trim().slice(0, 32);
  const cleanOutcome = String(outcome || '').trim().slice(0, 64);
  const cleanReason = String(reason || '').trim().slice(0, MAX_REASON_CHARS);
  const cleanDuration = Math.max(0, Math.floor(Number(durationMs) || 0));
  const summaryJson = safeStringifySummary(summary);
  try {
    const res = run(
      db,
      `INSERT INTO job_runs(at, job, bot_id, peer, trigger, outcome, reason, duration_ms, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      stamp, cleanJob, cleanBot, cleanPeer, cleanTrigger, cleanOutcome, cleanReason, cleanDuration, summaryJson,
    );
    return {
      id: Number(res && res.lastInsertRowid) || 0,
      at: stamp,
      job: cleanJob,
      botId: cleanBot,
      peer: cleanPeer,
      trigger: cleanTrigger,
      outcome: cleanOutcome,
      reason: cleanReason,
      durationMs: cleanDuration,
      summary: parseSummary(summaryJson),
    };
  } catch {
    return null;
  }
}

/** 查询后台任务执行流水（按时间倒序）。 */
export function listJobRuns(db, {
  job = '',
  botId = '',
  peer = '',
  outcome = '',
  limit = 100,
} = {}) {
  if (!db) return [];
  const cap = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  const clauses = [];
  const params = [];

  if (typeof job === 'string' && job.trim() !== '') {
    clauses.push('job = ?');
    params.push(job.trim());
  }
  if (typeof botId === 'string' && botId.trim() !== '') {
    clauses.push('bot_id = ?');
    params.push(botId.trim());
  }
  if (typeof peer === 'string' && peer.trim() !== '') {
    clauses.push('peer = ?');
    params.push(peer.trim());
  }
  if (typeof outcome === 'string' && outcome.trim() !== '') {
    const clean = outcome.trim();
    if (clean === 'failed') {
      const list = Array.from(FAILED_JOB_OUTCOMES);
      clauses.push('outcome IN (' + list.map(() => '?').join(', ') + ')');
      params.push(...list);
    } else {
      clauses.push('outcome = ?');
      params.push(clean);
    }
  }

  const where = clauses.length > 0 ? 'WHERE ' + clauses.join(' AND ') : '';
  const sql = `SELECT id, at, job, bot_id, peer, trigger, outcome, reason, duration_ms, summary
               FROM job_runs
               ${where}
               ORDER BY at DESC, id DESC
               LIMIT ?`;
  try {
    const rows = all(db, sql, ...params, cap);
    return Array.isArray(rows) ? rows.map(mapRow) : [];
  } catch {
    return [];
  }
}

/** 清理超过保留期的任务运行流水。retainDays <= 0 时不清。 */
export function cleanupExpiredJobRuns({ db, retainDays, now = Date.now() } = {}) {
  const days = Number(retainDays);
  if (!db || !Number.isFinite(days) || days <= 0) return { removed: 0, cutoff: 0 };
  const cutoff = now - days * ONE_DAY_MS;
  try {
    const result = run(db, 'DELETE FROM job_runs WHERE at < ?', cutoff);
    return { removed: Number(result && result.changes) || 0, cutoff };
  } catch {
    return { removed: 0, cutoff, error: '清理失败' };
  }
}
