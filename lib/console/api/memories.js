/**
 * console/api/memories —— 长期记忆（DESIGN-v2 §2/§3）。
 *
 * list 可读 deps.memory.list 或直读 SQLite（只读安全）；
 * save/search/remove 必须走 deps.memory（core/memory/store.js），
 * 以保留近似去重、检索模式（fts/like）与 FTS 触发器语义，未装配时 501。
 */
import { all, get } from '../../core/db.js';
import { cleanupMemoryLifecycle, consolidateMemories } from '../../core/maintenance.js';
import { listJobRuns, recordJobRun } from '../../core/job-runs.js';
import {
  COLLECT_SYSTEM_PROMPT,
  DEFAULT_AUTO_EVERY,
  DEFAULT_MAX_TOKENS,
  DEFAULT_TIMEOUT_MS,
  MAX_FACTS,
  MAX_HARD_TOKENS,
  TRANSCRIPT_DB_MESSAGES,
  TRANSCRIPT_MAX_CHARS,
  buildCollectPrompt,
  normalizeRoute,
  readMemorySettings,
  resolveExtractModelRoute,
} from '../../core/memory/collect.js';
import { resolveEmbeddingConfig } from '../../core/memory/embedder.js';
import { createMemoryVectorIndex, embeddingSpaceKey } from '../../core/memory/vectors.js';
import {
  notImplemented, badRequest, notFound, guardAsync, queryString, queryInt, asInt, audit,
  safeCall, diffAuditChanges, formatAuditDetail,
} from './helpers.js';

function parseTags(tags) {
  if (Array.isArray(tags)) return tags;
  if (typeof tags !== 'string' || tags === '') return null;
  try {
    const value = JSON.parse(tags);
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function rowToMemory(row) {
  return {
    id: row.id,
    botId: row.bot_id,
    peer: row.peer ?? null,
    kind: row.kind || 'fact',
    text: row.text,
    tags: parseTags(row.tags),
    source: row.source ?? null,
    subjectId: row.subject_id ?? null,
    scope: row.scope || (row.peer === null ? 'bot' : 'peer'),
    importance: Number.isFinite(Number(row.importance)) ? Number(row.importance) : 3,
    expiresAt: row.expires_at ?? null,
    lastRecalledAt: row.last_recalled_at ?? null,
    recallCount: Number.isFinite(Number(row.recall_count)) ? Number(row.recall_count) : 0,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToEpisode(row) {
  return {
    id: row.id,
    botId: row.bot_id,
    peer: row.peer,
    summary: row.summary,
    topics: parseTags(row.topics) || [],
    msgFromId: row.msg_from_id ?? null,
    msgToId: row.msg_to_id ?? null,
    createdAt: row.created_at,
    expiresAt: row.expires_at ?? null,
  };
}

function memoryService(deps) {
  const service = deps?.memory;
  return service && typeof service === 'object' ? service : null;
}

function memorySelector(ctx) {
  const id = asInt(ctx.params.id ?? queryString(ctx.query, 'id'), NaN, { min: 1 });
  if (!Number.isFinite(id)) throw badRequest('记忆 id 非法');
  const owners = [ctx.query?.get('botId') ?? undefined, ctx.query?.get('bot') ?? undefined, ctx.body?.botId]
    .filter((value) => value !== undefined);
  if (owners.length === 0) return { id };
  if (owners.some((value) => typeof value !== 'string' || value.trim() === '')) {
    throw badRequest('botId 必须是非空字符串');
  }
  const botId = owners[0].trim();
  if (owners.some((value) => value.trim() !== botId)) throw badRequest('botId 参数冲突');
  return { id, botId };
}

/** job_state 里记忆提炼任务名（与 core/memory/collect.js 的 JOB_NAME 保持一致）。 */
const COLLECT_JOB = 'memory-collect';

/** job_state.value 是 JSON 字符串（collector 写入）；解析失败按空状态处理，与 collector 读状态口径一致。 */
function parseJobState(value) {
  if (typeof value !== 'string' || value === '') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function toFiniteInt(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : fallback;
}

/**
 * job_state 行 → 提炼状态（camelCase，前端契约）。
 * 字段语义与 core/memory/collect.js 的 normalizeState 对齐：
 * lastOutcome / lastReason / lastFacts / failureCount 是 P0 可观测性新增的结局字段，
 * 旧数据没有这些字段时按“尚未记录”处理（outcome=''）。
 */
function rowToCollectState(row) {
  const state = parseJobState(row.value);
  const lastRunAt = toFiniteInt(state.lastRunAt, 0);
  const updatedAt = toFiniteInt(row.updated_at, 0);
  const lastCollectedMsgId = Math.max(0, toFiniteInt(state.lastCollectedMsgId, 0));
  return {
    botId: row.bot_id,
    peer: row.peer ?? '',
    rounds: Math.max(0, toFiniteInt(state.rounds, 0)),
    lastRunAt: lastRunAt > 0 ? lastRunAt : null,
    lastSaved: Math.max(0, toFiniteInt(state.lastSaved, 0)),
    lastOutcome: typeof state.lastOutcome === 'string' ? state.lastOutcome : '',
    lastReason: typeof state.lastReason === 'string' ? state.lastReason : '',
    lastFacts: Math.max(0, toFiniteInt(state.lastFacts, 0)),
    failureCount: Math.max(0, toFiniteInt(state.failureCount, 0)),
    ...(lastCollectedMsgId > 0 ? { lastCollectedMsgId } : {}),
    updatedAt: updatedAt > 0 ? updatedAt : null,
  };
}

async function listMemories(ctx) {
  const botId = queryString(ctx.query, 'bot');
  const peer = queryString(ctx.query, 'peer');
  const kind = queryString(ctx.query, 'kind');
  const includeArchived = queryString(ctx.query, 'includeArchived') === '1' || queryString(ctx.query, 'includeArchived') === 'true';
  const limit = queryInt(ctx.query, 'limit', 100, { min: 1, max: 500 });
  const offset = queryInt(ctx.query, 'offset', 0, { min: 0, max: 100000 });
  const service = memoryService(ctx.deps);
  if (service && typeof service.list === 'function' && botId) {
    const rows = await guardAsync(() => service.list({
      botId,
      peer: peer || undefined,
      kind: kind || undefined,
      includeArchived,
      includeExpired: includeArchived,
      limit,
      offset,
    }));
    return Array.isArray(rows) ? rows : [];
  }
  // 降级：只读 SQLite（memories 表由 migrations 固定）
  const db = ctx.deps.db;
  if (!db) return [];
  const where = [];
  const params = [];
  if (botId) { where.push('bot_id = ?'); params.push(botId); }
  if (peer) { where.push('peer = ?'); params.push(peer); }
  if (kind) { where.push('kind = ?'); params.push(kind); }
  if (!includeArchived) {
    where.push('archived_at IS NULL');
  }
  const sql = 'SELECT * FROM memories'
    + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
    + ' ORDER BY updated_at DESC LIMIT ? OFFSET ?';
  return all(db, sql, ...params, limit, offset).map(rowToMemory);
}

/** GET /api/memories/episodes —— 只读查看 L1 近期情景摘要。 */
async function listEpisodes(ctx) {
  const botId = queryString(ctx.query, 'bot');
  const peer = queryString(ctx.query, 'peer');
  const includeExpired = queryString(ctx.query, 'includeExpired') === '1' || queryString(ctx.query, 'includeExpired') === 'true';
  const limit = queryInt(ctx.query, 'limit', 50, { min: 1, max: 200 });
  const offset = queryInt(ctx.query, 'offset', 0, { min: 0, max: 100000 });
  const service = memoryService(ctx.deps);
  if (service && typeof service.listEpisodes === 'function') {
    const rows = await guardAsync(() => service.listEpisodes({
      botId: botId || undefined,
      peer: peer || undefined,
      includeExpired,
      limit,
      offset,
    }));
    return Array.isArray(rows) ? rows : [];
  }
  const db = ctx.deps?.db;
  if (!db) return [];
  const where = [];
  const params = [];
  if (botId) { where.push('bot_id = ?'); params.push(botId); }
  if (peer) { where.push('peer = ?'); params.push(peer); }
  if (!includeExpired) {
    where.push('(expires_at IS NULL OR expires_at > ?)');
    params.push(Date.now());
  }
  try {
    const sql = 'SELECT * FROM memory_episodes'
      + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
      + ' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?';
    return all(db, sql, ...params, limit, offset).map(rowToEpisode);
  } catch {
    return [];
  }
}

/**
 * GET /api/memories/health —— 记忆自动提炼健康度（各 peer 的最近结局）。
 *
 * 直读 job_state 的理由与 list 直读 SQLite 一致：collector 实例不一定装配进 console deps，
 * 而 job_state 是持久化事实来源（重启不丢），控制台只读即可诊断
 * 「提炼跑过但 0 入库」到底是 parse-empty / all-deduped，还是根本没触发（没有记录）。
 * 参数：bot（可选，按机器人过滤）、limit（默认 100，1~500），按 updated_at 倒序。
 */
async function listCollectHealth(ctx) {
  const db = ctx.deps?.db;
  if (!db) return [];
  const botId = queryString(ctx.query, 'bot');
  const limit = queryInt(ctx.query, 'limit', 100, { min: 1, max: 500 });
  const where = ['job = ?'];
  const params = [COLLECT_JOB];
  if (botId) { where.push('bot_id = ?'); params.push(botId); }
  const sql = 'SELECT bot_id, peer, value, updated_at FROM job_state'
    + ' WHERE ' + where.join(' AND ')
    + ' ORDER BY updated_at DESC LIMIT ?';
  const rows = all(db, sql, ...params, limit).map(rowToCollectState);

  // 附带每个 peer 的待提炼积压消息数（id > lastCollectedMsgId）与总消息数，
  // 同时补齐消息库里已有对话但尚未触发过自动提炼的活跃会话，便于控制台直接点选提炼。
  const seen = new Set();
  const countPending = (ownerBot, ownerPeer, sinceId) => {
    try {
      const rec = get(
        db,
        'SELECT COUNT(*) AS total, SUM(CASE WHEN id > ? THEN 1 ELSE 0 END) AS pending FROM messages WHERE bot_id = ? AND peer = ?',
        sinceId, ownerBot, ownerPeer,
      );
      return {
        totalMessages: Math.max(0, toFiniteInt(rec?.total, 0)),
        pendingMessages: Math.max(0, toFiniteInt(rec?.pending, 0)),
      };
    } catch {
      return { totalMessages: 0, pendingMessages: 0 };
    }
  };

  for (const item of rows) {
    seen.add(item.botId + '\u0000' + item.peer);
    const counts = countPending(item.botId, item.peer, item.lastCollectedMsgId || 0);
    item.pendingMessages = counts.pendingMessages;
    item.totalMessages = counts.totalMessages;
  }

  if (rows.length < limit) {
    try {
      const msgWhere = botId ? 'WHERE bot_id = ?' : '';
      const msgParams = botId ? [botId, limit] : [limit];
      const peersInDb = all(
        db,
        `SELECT bot_id AS botId, peer, COUNT(*) AS total, MAX(created_at) AS latestAt
         FROM messages ${msgWhere}
         GROUP BY bot_id, peer
         ORDER BY latestAt DESC
         LIMIT ?`,
        ...msgParams,
      );
      for (const p of Array.isArray(peersInDb) ? peersInDb : []) {
        if (rows.length >= limit) break;
        const pBot = String(p.botId || '');
        const pPeer = String(p.peer || '');
        if (!pBot || !pPeer || seen.has(pBot + '\u0000' + pPeer)) continue;
        seen.add(pBot + '\u0000' + pPeer);
        const total = Math.max(0, toFiniteInt(p.total, 0));
        rows.push({
          botId: pBot,
          peer: pPeer,
          rounds: 0,
          lastRunAt: null,
          lastSaved: 0,
          lastOutcome: '',
          lastReason: '',
          lastFacts: 0,
          failureCount: 0,
          pendingMessages: total,
          totalMessages: total,
          updatedAt: toFiniteInt(p.latestAt, 0) || null,
        });
      }
    } catch { /* 老测试库可能没有 messages 表，静默降级 */ }
  }

  return rows;
}

const SLEEP_STALE_DAYS = 60;
const SLEEP_MAX_IMPORTANCE = 2;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function resolveBotEffectiveSettings(ctx, botId) {
  const config = ctx.deps?.config;
  let globalSettings = {};
  let effectiveSettings = {};
  if (config && typeof config.getSettings === 'function') {
    globalSettings = safeCall(() => config.getSettings('') || {}, {});
  }
  if (botId && config && typeof config.getEffectiveSettings === 'function') {
    effectiveSettings = safeCall(() => config.getEffectiveSettings(botId, '') || {}, {});
  } else {
    effectiveSettings = globalSettings;
  }
  return { globalSettings, effectiveSettings };
}

function countQuery(db, sql, ...params) {
  try {
    const row = get(db, sql, ...params);
    return Math.max(0, toFiniteInt(row?.cnt, 0));
  } catch {
    return 0;
  }
}

function resolveCollectConfigView(ctx, botId) {
  const { effectiveSettings } = resolveBotEffectiveSettings(ctx, botId);
  const memSettings = readMemorySettings(effectiveSettings, { botId });
  const memSection = effectiveSettings && typeof effectiveSettings.memory === 'object' && effectiveSettings.memory !== null
    ? effectiveSettings.memory
    : {};
  const modelSection = effectiveSettings && typeof effectiveSettings.model === 'object' && effectiveSettings.model !== null
    ? effectiveSettings.model
    : {};
  const dedicatedRoute = resolveExtractModelRoute({ botId, peer: '' }, effectiveSettings);
  const chatRoute = normalizeRoute({
    provider: modelSection.provider ?? effectiveSettings['model.provider'],
    model: modelSection.model ?? effectiveSettings['model.model'],
  });
  const effectiveRoute = dedicatedRoute || chatRoute;
  const routeSource = dedicatedRoute
    ? 'dedicated'
    : (chatRoute ? 'chat-model' : 'session-fallback');
  const recallChars = Number(memSection.recallChars ?? effectiveSettings['memory.recallChars']);
  const recallTopK = Number(memSection.recallTopK ?? effectiveSettings['memory.recallTopK']);
  return {
    enabled: memSettings.enabled,
    autoExtractEvery: memSettings.autoExtractEvery,
    recallChars: Number.isFinite(recallChars) && recallChars >= 0 ? Math.floor(recallChars) : 1200,
    recallTopK: Number.isFinite(recallTopK) && recallTopK > 0 ? Math.floor(recallTopK) : 6,
    dedicatedRoute,
    chatRoute,
    effectiveRoute,
    routeSource,
  };
}

/**
 * GET /api/memories/prompt?bot= —— 只读返回记忆提炼真实提示词与当前提炼配置。
 */
async function getCollectPromptInfo(ctx) {
  const botId = queryString(ctx.query, 'bot');
  const collectConfig = resolveCollectConfigView(ctx, botId);
  const samplePrompt = buildCollectPrompt('<来自 SQLite messages 表的增量对话窗口（最多 60 条 / 6000 字符）>', {
    participants: [{ name: '群友A' }, { name: '群友B' }],
    existingMemories: [
      { id: 101, kind: 'preference', importance: 4, text: '群友A喜欢喝无糖美式咖啡' },
    ],
  });
  return {
    botId: botId || '',
    systemPrompt: COLLECT_SYSTEM_PROMPT,
    userPromptTemplate: samplePrompt,
    limits: {
      transcriptMaxChars: TRANSCRIPT_MAX_CHARS,
      transcriptDbMessages: TRANSCRIPT_DB_MESSAGES,
      maxFacts: MAX_FACTS,
      maxTokens: DEFAULT_MAX_TOKENS,
      maxHardTokens: MAX_HARD_TOKENS,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      defaultAutoEvery: DEFAULT_AUTO_EVERY,
    },
    collectConfig,
  };
}

/**
 * GET /api/memories/maintenance?bot= —— 睡眠整理与向量增强（Embedding）显式状态视图。
 */
async function getMaintenanceStatus(ctx) {
  const db = ctx.deps?.db;
  if (!db) throw notImplemented('数据库未就绪');
  const botId = queryString(ctx.query, 'bot');
  const now = Date.now();
  const staleCutoff = now - SLEEP_STALE_DAYS * ONE_DAY_MS;

  // 1) 睡眠整理待处理统计与最近执行记录
  const expiredEpisodes = botId
    ? countQuery(db, 'SELECT COUNT(*) AS cnt FROM memory_episodes WHERE bot_id = ? AND expires_at IS NOT NULL AND expires_at <= ?', botId, now)
    : countQuery(db, 'SELECT COUNT(*) AS cnt FROM memory_episodes WHERE expires_at IS NOT NULL AND expires_at <= ?', now);
  const activeEpisodes = botId
    ? countQuery(db, 'SELECT COUNT(*) AS cnt FROM memory_episodes WHERE bot_id = ? AND (expires_at IS NULL OR expires_at > ?)', botId, now)
    : countQuery(db, 'SELECT COUNT(*) AS cnt FROM memory_episodes WHERE expires_at IS NULL OR expires_at > ?', now);
  const expiredMemories = botId
    ? countQuery(db, 'SELECT COUNT(*) AS cnt FROM memories WHERE bot_id = ? AND archived_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?', botId, now)
    : countQuery(db, 'SELECT COUNT(*) AS cnt FROM memories WHERE archived_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?', now);
  const staleCandidates = botId
    ? countQuery(
      db,
      "SELECT COUNT(*) AS cnt FROM memories WHERE bot_id = ? AND archived_at IS NULL AND recall_count = 0 AND importance <= ? AND COALESCE(updated_at, created_at) < ? AND source = 'auto-collect'",
      botId, SLEEP_MAX_IMPORTANCE, staleCutoff,
    )
    : countQuery(
      db,
      "SELECT COUNT(*) AS cnt FROM memories WHERE archived_at IS NULL AND recall_count = 0 AND importance <= ? AND COALESCE(updated_at, created_at) < ? AND source = 'auto-collect'",
      SLEEP_MAX_IMPORTANCE, staleCutoff,
    );
  const archivedMemories = botId
    ? countQuery(db, 'SELECT COUNT(*) AS cnt FROM memories WHERE bot_id = ? AND archived_at IS NOT NULL', botId)
    : countQuery(db, 'SELECT COUNT(*) AS cnt FROM memories WHERE archived_at IS NOT NULL');

  // 定时睡眠整理按全局记账（bot_id=''），手动按 botId 记账；取最近一条对当前 bot 生效的记录
  const cleanupRuns = safeCall(() => listJobRuns(db, { job: 'memory-cleanup', limit: 20 }), []);
  const lastCleanup = cleanupRuns.find((r) => !botId || r.botId === botId || r.botId === '') || null;

  // 2) 向量与重排（Embedding）配置、覆盖率与最近回填记录
  const { globalSettings, effectiveSettings } = resolveBotEffectiveSettings(ctx, botId);
  const embCfg = resolveEmbeddingConfig(effectiveSettings, globalSettings);
  const spaceKey = embCfg.model ? embeddingSpaceKey(embCfg) : '';
  const activeMemories = botId
    ? countQuery(db, 'SELECT COUNT(*) AS cnt FROM memories WHERE bot_id = ? AND archived_at IS NULL AND (expires_at IS NULL OR expires_at > ?)', botId, now)
    : countQuery(db, 'SELECT COUNT(*) AS cnt FROM memories WHERE archived_at IS NULL AND (expires_at IS NULL OR expires_at > ?)', now);

  let embeddedCount = 0;
  if (spaceKey && activeMemories > 0) {
    embeddedCount = botId
      ? countQuery(
        db,
        `SELECT COUNT(*) AS cnt
         FROM memory_embeddings e
         INNER JOIN memories m ON m.id = e.memory_id
         WHERE e.bot_id = ? AND e.model = ?
           AND m.archived_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?)
           AND e.updated_at >= m.updated_at`,
        botId, spaceKey, now,
      )
      : countQuery(
        db,
        `SELECT COUNT(*) AS cnt
         FROM memory_embeddings e
         INNER JOIN memories m ON m.id = e.memory_id
         WHERE e.model = ?
           AND m.archived_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?)
           AND e.updated_at >= m.updated_at`,
        spaceKey, now,
      );
  }
  const totalStoredVectors = botId
    ? countQuery(db, 'SELECT COUNT(*) AS cnt FROM memory_embeddings WHERE bot_id = ?', botId)
    : countQuery(db, 'SELECT COUNT(*) AS cnt FROM memory_embeddings');
  const pendingCount = Math.max(0, activeMemories - embeddedCount);
  const backfillRuns = safeCall(() => listJobRuns(db, { job: 'memory-backfill', botId: botId || '', limit: 1 }), []);
  const lastBackfill = backfillRuns[0] || null;

  return {
    botId: botId || '',
    collectConfig: resolveCollectConfigView(ctx, botId),
    sleepCleanup: {
      staleDays: SLEEP_STALE_DAYS,
      maxImportance: SLEEP_MAX_IMPORTANCE,
      activeEpisodes,
      archivedMemories,
      pending: {
        expiredEpisodes,
        expiredMemories,
        staleCandidates,
        total: expiredEpisodes + expiredMemories + staleCandidates,
      },
      lastRun: lastCleanup,
    },
    embedding: {
      enabled: Boolean(embCfg.enabled),
      configured: Boolean(embCfg.baseUrl && embCfg.model),
      model: embCfg.model || '',
      baseUrl: embCfg.baseUrl || '',
      dimensions: embCfg.dimensions || 0,
      spaceKey,
      activeMemories,
      embeddedCount,
      pendingCount,
      totalStoredVectors,
      lastRun: lastBackfill,
    },
  };
}

/** POST /api/memories/sleep-cleanup —— 手动触发一次睡眠整理（支持按 bot 作用域清理并落 job_runs）。 */
async function runSleepCleanup(ctx) {
  const db = ctx.deps?.db;
  if (!db) throw notImplemented('数据库未就绪，暂不能执行睡眠整理');
  const body = ctx.body || {};
  const botId = typeof body.botId === 'string' ? body.botId.trim() : '';
  const staleDays = body.staleDays !== undefined ? asInt(body.staleDays, SLEEP_STALE_DAYS, { min: 7, max: 3650 }) : SLEEP_STALE_DAYS;
  const maxImportance = body.maxImportance !== undefined ? asInt(body.maxImportance, SLEEP_MAX_IMPORTANCE, { min: 1, max: 4 }) : SLEEP_MAX_IMPORTANCE;

  const t0 = Date.now();
  const stamp = Date.now();
  const result = cleanupMemoryLifecycle({ db, botId, now: stamp, staleDays, maxImportance });
  const durationMs = Math.max(0, Date.now() - t0);
  if (result.error) {
    recordJobRun(db, {
      at: stamp,
      job: 'memory-cleanup',
      botId,
      trigger: 'manual',
      outcome: 'error',
      reason: result.error,
      durationMs,
      summary: { error: result.error, staleDays, maxImportance },
    });
    throw badRequest('睡眠整理失败：' + result.error);
  }
  const total = result.expiredEpisodes + result.expiredMemories + result.archivedStale;
  if (total > 0) {
    try { ctx.deps?.memoryVectors?.invalidate?.(botId || ''); } catch { /* ignore */ }
  }
  const reason = total > 0
    ? ('过期情景 ' + result.expiredEpisodes + ' / 过期记忆 ' + result.expiredMemories + ' / 陈旧归档 ' + result.archivedStale)
    : '无过期或陈旧条目';
  recordJobRun(db, {
    at: stamp,
    job: 'memory-cleanup',
    botId,
    trigger: 'manual',
    outcome: total > 0 ? 'cleaned' : 'noop',
    reason,
    durationMs,
    summary: {
      expiredEpisodes: result.expiredEpisodes,
      expiredMemories: result.expiredMemories,
      archivedStale: result.archivedStale,
      staleDays,
      maxImportance,
    },
  });
  audit(ctx.deps, {
    kind: 'memory.sleep_cleanup',
    botId: botId || undefined,
    detail: formatAuditDetail({
      target: botId || 'global',
      summary: '手动睡眠整理：' + reason,
      changes: [
        { field: 'expiredEpisodes', before: null, after: result.expiredEpisodes },
        { field: 'expiredMemories', before: null, after: result.expiredMemories },
        { field: 'archivedStale', before: null, after: result.archivedStale },
      ],
    }),
  });
  return { ok: true, ...result, total, durationMs };
}

/** POST /api/memories/backfill —— 手动触发当前 bot 的记忆向量回填（Embedding）。 */
async function runMemoryBackfill(ctx) {
  const db = ctx.deps?.db;
  if (!db) throw notImplemented('数据库未就绪，暂不能执行向量回填');
  const body = ctx.body || {};
  const botId = typeof body.botId === 'string' ? body.botId.trim() : '';
  if (botId === '') throw badRequest('缺少 botId');
  const limit = asInt(body.limit, 64, { min: 1, max: 256 });

  const { effectiveSettings } = resolveBotEffectiveSettings(ctx, botId);
  const vectorIndex = ctx.deps?.memoryVectors
    || createMemoryVectorIndex({ db, configStore: ctx.deps?.config, logger: ctx.deps?.logger });
  const result = await guardAsync(() => vectorIndex.backfill({
    botId,
    settings: effectiveSettings,
    limit,
    trigger: 'manual',
  }));
  if (result && result.skipped === 'disabled') {
    throw badRequest('向量增强检索未启用或未完整配置（请先在「模型 → 向量与重排」开启并填写 baseUrl 与 model）');
  }
  if (!result || result.ok !== true) {
    throw badRequest(String((result && result.error) || '向量回填失败'));
  }
  audit(ctx.deps, {
    kind: 'memory.backfill',
    botId,
    detail: formatAuditDetail({
      target: botId,
      summary: '手动向量回填：补算 ' + (result.embedded || 0) + ' 条' + (result.model ? '（' + result.model + '）' : ''),
      changes: [
        { field: 'embedded', before: null, after: result.embedded || 0 },
        ...(result.model ? [{ field: 'model', before: null, after: result.model }] : []),
      ],
    }),
  });
  return result;
}

async function saveMemory(ctx) {
  const service = memoryService(ctx.deps);
  if (!service || typeof service.save !== 'function') {
    throw notImplemented('记忆内核未装配（M4），暂不能写入记忆');
  }
  const body = ctx.body || {};
  const botId = typeof body.botId === 'string' ? body.botId : '';
  if (botId === '') throw badRequest('缺少 botId');
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (text === '') throw badRequest('缺少 text');
  const input = {
    botId,
    text,
    peer: typeof body.peer === 'string' ? body.peer : undefined,
    kind: typeof body.kind === 'string' && body.kind !== '' ? body.kind : 'fact',
    tags: body.tags,
    source: typeof body.source === 'string' ? body.source : undefined,
    subjectId: typeof body.subjectId === 'string' ? body.subjectId : undefined,
    scope: typeof body.scope === 'string' ? body.scope : undefined,
    importance: body.importance !== undefined ? Number(body.importance) : undefined,
    ttlDays: body.ttlDays !== undefined ? Number(body.ttlDays) : undefined,
  };
  const saved = await guardAsync(() => service.save(input));
  audit(ctx.deps, { kind: 'memory.save', botId, detail: text.slice(0, 80) });
  return saved;
}

async function searchMemories(ctx) {
  const service = memoryService(ctx.deps);
  if (!service || typeof service.search !== 'function') {
    throw notImplemented('记忆内核未装配（M4），暂不能检索记忆');
  }
  const body = ctx.body || {};
  const botId = typeof body.botId === 'string' ? body.botId : '';
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (botId === '') throw badRequest('缺少 botId');
  if (query === '') throw badRequest('缺少 query');
  const limit = asInt(body.limit, 10, { min: 1, max: 50 });
  const results = await guardAsync(() => service.search({ botId, query, limit }));
  return Array.isArray(results) ? results : [];
}

async function getMemory(ctx) {
  const service = memoryService(ctx.deps);
  if (typeof service?.get !== 'function') throw notImplemented('记忆内核未装配，暂不能读取单条记忆');
  const selector = memorySelector(ctx);
  const memory = await guardAsync(() => service.get(selector));
  if (!memory) throw notFound('记忆不存在: ' + selector.id);
  return memory;
}

/**
 * PUT /api/memories/:id —— 修改一条记忆（text / kind / tags）。
 *
 * 模型自己写错的记忆（例如把一次工具故障写成长期事实）以前只能删不能改；
 * 现在控制台可以直接就地修正措辞，保留 id / peer / 创建时间。
 */
async function updateMemory(ctx) {
  const service = memoryService(ctx.deps);
  const update = service && (typeof service.update === 'function' ? service.update : null);
  if (typeof update !== 'function') {
    throw notImplemented('记忆内核未装配（M4），暂不能修改记忆');
  }
  const selector = memorySelector(ctx);
  const { id } = selector;
  const body = ctx.body || {};
  const patch = {};
  if (typeof body.text === 'string') {
    const text = body.text.trim();
    if (text === '') throw badRequest('text 不能为空');
    patch.text = text;
  }
  if (typeof body.kind === 'string' && body.kind.trim() !== '') patch.kind = body.kind.trim();
  if (body.tags !== undefined) {
    if (Array.isArray(body.tags)) patch.tags = body.tags.map((tag) => String(tag));
    else if (typeof body.tags === 'string') patch.tags = body.tags.split(/[,，\s]+/).map((tag) => tag.trim()).filter(Boolean);
    else if (body.tags === null) patch.tags = null;
    else throw badRequest('tags 必须是数组或逗号分隔字符串');
  }
  if (body.importance !== undefined) patch.importance = Number(body.importance);
  if (body.scope !== undefined && typeof body.scope === 'string') patch.scope = body.scope;
  if (body.subjectId !== undefined) patch.subjectId = body.subjectId === null ? null : String(body.subjectId);
  if (body.ttlDays !== undefined) patch.ttlDays = body.ttlDays === null ? null : Number(body.ttlDays);
  if (body.archivedAt !== undefined) patch.archivedAt = body.archivedAt === null ? null : Number(body.archivedAt);
  if (Object.keys(patch).length === 0) throw badRequest('没有可更新的字段（text / kind / tags / importance / scope / archivedAt）');
  const before = typeof service.get === 'function' ? safeCall(() => service.get(selector), null) : null;
  const updated = await guardAsync(() => update.call(service, { ...selector, ...patch }));
  if (!updated) throw notFound('记忆不存在: ' + id);
  const changes = before
    ? diffAuditChanges(before, updated, { keys: ['text', 'kind', 'tags', 'importance', 'scope', 'subjectId', 'expiresAt', 'archivedAt'] })
    : Object.entries(patch).map(([field, after]) => ({ field, before: null, after }));
  audit(ctx.deps, {
    kind: 'memory.update',
    botId: updated.botId || undefined,
    detail: formatAuditDetail({
      target: 'memory#' + id,
      summary: '修改记忆 #' + id + '（变更 ' + changes.length + ' 项）',
      changes,
    }),
  });
  return updated;
}

/** POST /api/memories/:id/restore —— 恢复已软归档记忆。 */
async function restoreMemory(ctx) {
  const service = memoryService(ctx.deps);
  if (!service || typeof service.restore !== 'function') {
    throw notImplemented('记忆内核未装配，暂不能恢复记忆');
  }
  const selector = memorySelector(ctx);
  const restored = await guardAsync(() => service.restore(selector));
  if (!restored) throw notFound('记忆不存在: ' + selector.id);
  audit(ctx.deps, {
    kind: 'memory.restore',
    botId: restored.botId || undefined,
    detail: formatAuditDetail({
      target: 'memory#' + selector.id,
      summary: '恢复记忆 #' + selector.id,
      changes: [
        { field: 'text', before: null, after: restored.text || '' },
        { field: 'archivedAt', before: '已归档', after: null },
      ],
    }),
  });
  return restored;
}

async function removeMemory(ctx) {
  const service = memoryService(ctx.deps);
  const remove = service && (typeof service.remove === 'function' ? service.remove : service.delete);
  if (typeof remove !== 'function') {
    throw notImplemented('记忆内核未装配（M4），暂不能删除记忆');
  }
  const selector = memorySelector(ctx);
  const { id, botId } = selector;
  const before = typeof service.get === 'function' ? safeCall(() => service.get(selector), null) : null;
  const result = await guardAsync(() => remove.call(service, selector));
  if (!result || result.removed !== true) throw notFound('记忆不存在: ' + id);
  audit(ctx.deps, {
    kind: 'memory.remove',
    botId: (before && before.botId) || botId,
    detail: formatAuditDetail({
      target: 'memory#' + id,
      summary: '删除记忆 #' + id,
      changes: before
        ? [
          { field: 'text', before: before.text || '', after: null },
          { field: 'kind', before: before.kind || '', after: null },
          { field: 'peer', before: before.peer || null, after: null },
        ]
        : [{ field: 'id', before: id, after: null }],
    }),
  });
  return { ok: true, removed: true, id: result.id ?? id };
}

/** POST /api/memories/consolidate —— 一键整理存量记忆（同 peer 近似去重，支持 dryRun 预览与按预览 plan 校验应用）。 */
async function consolidateBotMemories(ctx) {
  const db = ctx.deps?.db;
  if (!db) throw notImplemented('数据库未就绪，暂不能整理记忆');
  const body = ctx.body || {};
  const botId = typeof body.botId === 'string' ? body.botId.trim() : '';
  if (botId === '') throw badRequest('缺少 botId');
  const dryRun = body.dryRun !== false;
  const threshold = body.threshold !== undefined ? Number(body.threshold) : 0.85;
  const applyPlan = Array.isArray(body.applyPlan) ? body.applyPlan : null;
  const result = await guardAsync(() => consolidateMemories({ db, botId, dryRun, threshold, applyPlan }));
  if (!dryRun && result.archivedCount > 0) {
    try { ctx.deps?.memoryVectors?.invalidate?.(botId); } catch { /* ignore */ }
    const changes = [];
    for (const c of (result.clusters || []).slice(0, 10)) {
      for (const d of (c.duplicates || []).slice(0, 3)) {
        changes.push({
          field: 'memory#' + d.id + ' -> 保留 #' + c.keepId,
          before: d.text || '',
          after: '[已归档]',
        });
      }
    }
    audit(ctx.deps, {
      kind: 'memory.consolidate',
      botId,
      detail: formatAuditDetail({
        target: botId,
        summary: '存量整理：合并 ' + result.clusterCount + ' 组，归档 ' + result.archivedCount + ' 条',
        changes,
      }),
    });
  }
  return result;
}

export const routes = [
  { method: 'GET', path: '/api/memories', handler: listMemories },
  { method: 'GET', path: '/api/memories/health', handler: listCollectHealth },
  { method: 'GET', path: '/api/memories/maintenance', handler: getMaintenanceStatus },
  { method: 'GET', path: '/api/memories/prompt', handler: getCollectPromptInfo },
  // 注意：固定路径必须注册在 /api/memories/:id 之前（路由按首个匹配命中）
  { method: 'GET', path: '/api/memories/episodes', handler: listEpisodes },
  { method: 'POST', path: '/api/memories', handler: saveMemory },
  { method: 'POST', path: '/api/memories/search', handler: searchMemories },
  { method: 'POST', path: '/api/memories/consolidate', handler: consolidateBotMemories },
  { method: 'POST', path: '/api/memories/sleep-cleanup', handler: runSleepCleanup },
  { method: 'POST', path: '/api/memories/backfill', handler: runMemoryBackfill },
  { method: 'POST', path: '/api/memories/:id/restore', handler: restoreMemory },
  { method: 'GET', path: '/api/memories/:id', handler: getMemory },
  { method: 'PUT', path: '/api/memories/:id', handler: updateMemory },
  { method: 'DELETE', path: '/api/memories/:id', handler: removeMemory },
  { method: 'DELETE', path: '/api/memories', handler: removeMemory },
];
