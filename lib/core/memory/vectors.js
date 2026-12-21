/**
 * core/memory/vectors —— SQLite 向量表缓存 + 内存精确余弦 + 四维 RRF 混合重排。
 *
 * 架构：
 * - 单文件 SQLite（memory_embeddings 表，BLOB 存 L2 归一化 Float32Array）；
 * - 按 (botId, model) 懒加载到内存 Map，1 万条 1024 维约 40 MB、精确余弦扫描 <10 ms；
 * - 任一环节（未开启、缺配置、网络异常、超时）自动静默返回 null，由调用方无缝降级标准档；
 * - 严格按 peerScope / archived_at / expires_at 做隐私与可见性二次校验。
 */
import { dataMode } from '../data-scope.js';
import { all, run, withTx } from '../db.js';
import { recordJobRun } from '../job-runs.js';
import {
  blobToVector,
  dotProduct,
  embedTexts,
  embeddingEndpoint,
  resolveEmbeddingConfig,
  textHash,
  vectorToBlob,
} from './embedder.js';
import { buildPeerScopeClause } from './store.js';

export const RRF_K = 60;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const HALF_LIFE_DAYS = 30;
const DEFAULT_BACKFILL_LIMIT = 64;
const BACKFILL_COOLDOWN_MS = 15 * 1000;

/** 向量空间唯一标识（含模型名、维度与端点摘要，避免换服务或换维度串向量）。 */
export function embeddingSpaceKey(cfg = {}) {
  const model = String(cfg.model || '').trim();
  const dims = Number(cfg.dimensions) > 0 ? Math.floor(Number(cfg.dimensions)) : 0;
  const ep = embeddingEndpoint(cfg.baseUrl || '');
  const epTag = ep ? textHash(ep).slice(0, 8) : 'default';
  return `${model}@${dims || 'auto'}:${epTag}`;
}

/**
 * 纯函数：四维归一化混合重排得分（均落在 [0, 1] 尺度，消除原始 RRF 与线性项量级失衡）。
 *
 * Score = 0.55 * RRF_norm + 0.15 * Recency + 0.15 * Importance + 0.15 * ContextBoost
 */
export function computeHybridScore({
  rankLexical = 0,
  rankVector = 0,
  hasLexicalChannel = true,
  hasVectorChannel = true,
  updatedAt = Date.now(),
  importance = 3,
  samePeer = false,
  sameSubject = false,
  now = Date.now(),
} = {}) {
  const channels = (hasLexicalChannel ? 1 : 0) + (hasVectorChannel ? 1 : 0);
  const rrfMax = channels > 0 ? channels / (RRF_K + 1) : 1;
  const rrfRaw = (rankLexical > 0 ? 1 / (RRF_K + rankLexical) : 0)
    + (rankVector > 0 ? 1 / (RRF_K + rankVector) : 0);
  const rrfNorm = Math.min(1, Math.max(0, rrfRaw / rrfMax));

  const ageDays = Math.max(0, (now - (Number(updatedAt) || now)) / ONE_DAY_MS);
  const recency = Math.exp((-Math.LN2 * ageDays) / HALF_LIFE_DAYS);

  const impVal = Math.max(1, Math.min(5, Number(importance) || 3));
  const impNorm = impVal / 5;

  const ctxBoost = samePeer && sameSubject ? 1.0 : (samePeer || sameSubject ? 0.7 : 0.3);

  return Number((0.55 * rrfNorm + 0.15 * recency + 0.15 * impNorm + 0.15 * ctxBoost).toFixed(6));
}

function isRowVisibleInScope(row, peerScope, now) {
  if (!row) return false;
  if (row.archivedAt !== null && row.archivedAt !== undefined) return false;
  if (row.expiresAt !== null && row.expiresAt !== undefined && Number(row.expiresAt) <= now) return false;
  const scope = String(peerScope || '').trim();
  if (!scope) return true;
  if (row.peer === scope) return true;
  // 严格隐私来源校验：仅有无 peer 归属（peer IS NULL）的全局共享记忆才能跨会话可见
  if ((row.peer === null || row.peer === undefined) && (!row.scope || row.scope === 'bot')) return true;
  return false;
}

/**
 * 创建 SQLite 向量索引管理器。
 * @param {{ db: object, memory?: object, configStore?: object, fetchImpl?: Function, logger?: object, now?: Function }} options
 */
export function createMemoryVectorIndex({
  db,
  memory = null,
  configStore = null,
  fetchImpl = globalThis.fetch,
  logger = null,
  now = Date.now,
} = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('createMemoryVectorIndex: 需要有效的 db');
  }
  const clock = typeof now === 'function' ? now : Date.now;
  /** cacheKey (botId\0spaceKey) -> Map<memoryId, CachedEntry> */
  const cache = new Map();
  /** 正在进行的后台回填任务（按 botId\0spaceKey\0peerScope 去重） */
  const backfilling = new Set();
  /** 最近一次后台回填时间，防止高频查库 */
  const lastBackfillAt = new Map();

  let unsubscribe = null;
  if (memory && typeof memory.subscribeChange === 'function') {
    unsubscribe = memory.subscribeChange((evt) => {
      if (evt && evt.botId) invalidate(evt.botId);
    });
  }

  function readGlobalSettings() {
    if (!configStore || typeof configStore.getSettings !== 'function') return {};
    try { return configStore.getSettings('') || {}; } catch { return {}; }
  }

  function resolveConfig(settings) {
    return resolveEmbeddingConfig(settings, readGlobalSettings());
  }

  function cacheKey(botId, model) {
    return String(botId) + '\u0000' + String(model);
  }

  /** 清除某 bot（或全部）的内存向量缓存。 */
  function invalidate(botId = '') {
    if (!botId) {
      cache.clear();
      return;
    }
    const prefix = String(botId) + '\u0000';
    for (const key of [...cache.keys()]) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }

  /** 从 SQLite 懒加载该 (botId, model) 下的所有活跃向量。 */
  function loadBotCache(botId, model, peerScope) {
    // 共享模式复用向量缓存。严格模式下按当前单群授权查询，撤回即生效。
    const scope = peerScope && dataMode(db, botId, peerScope) === 'strict' ? buildPeerScopeClause(peerScope) : null;
    const key = cacheKey(botId, model);
    if (!scope && cache.has(key)) return cache.get(key);
    const map = new Map();
    const rows = all(
      db,
      `SELECT e.memory_id AS id, e.dims, e.text_hash AS textHash, e.vector,
              m.bot_id AS botId, m.peer, m.kind, m.text, m.tags, m.source,
              m.subject_id AS subjectId, m.scope, m.importance, m.expires_at AS expiresAt,
              m.last_recalled_at AS lastRecalledAt, m.recall_count AS recallCount,
              m.archived_at AS archivedAt, m.created_at AS createdAt, m.updated_at AS updatedAt
       FROM memory_embeddings e
       INNER JOIN memories m ON m.id = e.memory_id AND m.bot_id=e.bot_id
       WHERE e.bot_id = ? AND e.model = ? AND m.archived_at IS NULL ${scope ? 'AND ' + scope.sql : ''}`,
      botId,
      model, ...(scope?.params || []),
    );
    for (const row of rows) {
      const vec = blobToVector(row.vector, Number(row.dims) || 0);
      if (!vec) continue;
      // 文本已修改但向量尚未重算的条目跳过，避免陈旧向量干扰排序
      if (row.textHash && row.textHash !== textHash(row.text)) continue;
      map.set(Number(row.id), {
        id: Number(row.id),
        botId: row.botId,
        peer: row.peer ?? null,
        kind: row.kind,
        text: row.text,
        tags: parseTags(row.tags),
        source: row.source ?? null,
        subjectId: row.subjectId ?? null,
        scope: row.scope || (row.peer === null ? 'bot' : 'peer'),
        importance: Number.isFinite(Number(row.importance)) ? Number(row.importance) : 3,
        expiresAt: row.expiresAt === null || row.expiresAt === undefined ? null : Number(row.expiresAt),
        lastRecalledAt: row.lastRecalledAt === null || row.lastRecalledAt === undefined ? null : Number(row.lastRecalledAt),
        recallCount: Number.isFinite(Number(row.recallCount)) ? Number(row.recallCount) : 0,
        archivedAt: row.archivedAt === null || row.archivedAt === undefined ? null : Number(row.archivedAt),
        createdAt: Number(row.createdAt),
        updatedAt: Number(row.updatedAt),
        vector: vec,
      });
    }
    if (!scope) cache.set(key, map);
    return map;
  }

  /** 分批为缺少当前向量空间（或文本已变化）的活跃记忆生成并落盘向量；严格遵守 peerScope 隐私边界，使用游标扫描避免卡在最新 256 条。 */
  async function backfill({ botId, peerScope = '', settings = {}, limit = DEFAULT_BACKFILL_LIMIT, trigger = 'auto' } = {}) {
    const runTrigger = trigger === 'manual' ? 'manual' : 'auto';
    const cfg = resolveConfig(settings);
    if (!cfg.enabled || !cfg.baseUrl || !cfg.model) {
      return { ok: false, skipped: 'disabled', embedded: 0 };
    }
    const spaceKey = embeddingSpaceKey(cfg);
    const stamp = clock();
    const batchTarget = Math.max(1, Math.min(256, Math.floor(Number(limit) || DEFAULT_BACKFILL_LIMIT)));
    const pageSize = Math.max(batchTarget * 2, 128);
    const baseWhere = [
      'm.bot_id = ?',
      'm.archived_at IS NULL',
      '(m.expires_at IS NULL OR m.expires_at > ?)',
      '(e.memory_id IS NULL OR e.updated_at < m.updated_at)',
    ];
    const baseParams = [spaceKey, botId, stamp];
    const scopeClause = buildPeerScopeClause(peerScope, 'm.');
    if (scopeClause) {
      baseWhere.push(scopeClause.sql);
      baseParams.push(...scopeClause.params);
    }

    const pending = [];
    const freshTouchIds = [];
    let cursorUpdatedAt = null;
    let cursorId = null;
    // 最多翻 20 页防止极端脏数据死循环
    for (let page = 0; page < 20 && pending.length < batchTarget; page += 1) {
      const where = [...baseWhere];
      const params = [...baseParams];
      if (cursorUpdatedAt !== null && cursorId !== null) {
        where.push('(m.updated_at < ? OR (m.updated_at = ? AND m.id < ?))');
        params.push(cursorUpdatedAt, cursorUpdatedAt, cursorId);
      }
      const candidates = all(
        db,
        `SELECT m.id, m.text, m.updated_at AS updatedAt, e.model AS embModel, e.text_hash AS embHash
         FROM memories m
         LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
         WHERE ${where.join(' AND ')}
         ORDER BY m.updated_at DESC, m.id DESC
         LIMIT ?`,
        ...params,
        pageSize,
      );
      if (candidates.length === 0) break;
      for (const row of candidates) {
        const h = textHash(row.text);
        if (row.embModel === spaceKey && row.embHash === h) {
          // 仅元数据（tags/importance）改了而正文未变：刷新向量时间戳，后续不再重复扫描
          freshTouchIds.push({ id: Number(row.id), updatedAt: Number(row.updatedAt) || stamp });
          continue;
        }
        pending.push({ id: Number(row.id), text: row.text, hash: h });
        if (pending.length >= batchTarget) break;
      }
      const last = candidates[candidates.length - 1];
      cursorUpdatedAt = Number(last.updatedAt);
      cursorId = Number(last.id);
      if (candidates.length < pageSize) break;
    }

    if (freshTouchIds.length > 0) {
      withTx(db, () => {
        for (const item of freshTouchIds) {
          run(
            db,
            'UPDATE memory_embeddings SET updated_at = ? WHERE memory_id = ? AND model = ?',
            Math.max(stamp, item.updatedAt),
            item.id,
            spaceKey,
          );
        }
      });
    }
    if (pending.length === 0) {
      if (runTrigger === 'manual') {
        recordJobRun(db, {
          at: clock(),
          job: 'memory-backfill',
          botId,
          peer: peerScope || '',
          trigger: 'manual',
          outcome: 'noop',
          reason: '全部活跃记忆均已向量化，无需补算（模型 ' + cfg.model + '）',
          durationMs: 0,
          summary: { model: cfg.model, spaceKey, pending: 0, embedded: 0 },
        });
      }
      return { ok: true, embedded: 0, pending: 0, model: cfg.model, spaceKey };
    }

    const t0 = Date.now();
    const res = await embedTexts(pending.map((p) => p.text), cfg, { fetchImpl });
    if (!res.ok) {
      logger?.warn?.('[memory-vectors] 向量回填失败（已静默降级）: ' + res.error);
      recordJobRun(db, {
        at: clock(),
        job: 'memory-backfill',
        botId,
        peer: peerScope || '',
        trigger: runTrigger,
        outcome: 'error',
        reason: res.error || '向量回填失败',
        durationMs: Math.max(0, Date.now() - t0),
        summary: { model: cfg.model, spaceKey, pending: pending.length, embedded: 0 },
      });
      return { ok: false, error: res.error, embedded: 0 };
    }
    const writeStamp = clock();
    let written = 0;
    let skippedStale = 0;
    withTx(db, () => {
      for (let i = 0; i < pending.length; i += 1) {
        const item = pending[i];
        const vec = res.vectors[i];
        if (!vec) continue;
        // 落盘前重新校验记忆仍活跃且正文未在回填期间被改写，防止陈旧向量覆写并掩盖待补算状态
        const live = all(db, `SELECT text, updated_at FROM memories m WHERE id=? AND bot_id=? AND archived_at IS NULL
          ${scopeClause ? 'AND ' + scopeClause.sql : ''}`, item.id, botId, ...(scopeClause?.params || []))[0];
        if (!live || textHash(live.text) !== item.hash) { skippedStale += 1; continue; }
        const rowUpdatedAt = Number(live.updated_at) || writeStamp;
        run(
          db,
          `INSERT INTO memory_embeddings(memory_id, bot_id, model, dims, text_hash, vector, updated_at)
           VALUES(?,?,?,?,?,?,?)
           ON CONFLICT(memory_id, model) DO UPDATE SET
             bot_id = excluded.bot_id,
             dims = excluded.dims,
             text_hash = excluded.text_hash,
             vector = excluded.vector,
             updated_at = excluded.updated_at`,
          item.id,
          botId,
          spaceKey,
          vec.length,
          item.hash,
          vectorToBlob(vec),
          rowUpdatedAt,
        );
        written += 1;
      }
    });
    invalidate(botId);
    recordJobRun(db, {
      at: writeStamp,
      job: 'memory-backfill',
      botId,
      peer: peerScope || '',
      trigger: runTrigger,
      outcome: 'saved',
      reason: '补算 ' + written + ' 条向量（模型 ' + cfg.model + '，' + (res.dims || 0) + ' 维）',
      durationMs: Math.max(0, Date.now() - t0),
      summary: {
        model: cfg.model,
        spaceKey,
        dims: res.dims || 0,
        pending: pending.length,
        embedded: written,
        skippedStale,
      },
    });
    return { ok: true, embedded: written, model: cfg.model, spaceKey, dims: res.dims };
  }

  /** 触发后台非阻塞回填（按 peerScope 隔离，防止私聊文本发往群配置端点，并带节流）。 */
  function kickBackgroundBackfill(botId, peerScope, settings) {
    const cfg = resolveConfig(settings);
    if (!cfg.enabled || !cfg.baseUrl || !cfg.model) return;
    const spaceKey = embeddingSpaceKey(cfg);
    const key = cacheKey(botId, spaceKey) + '\u0000' + String(peerScope || '');
    if (backfilling.has(key)) return;
    const nowTs = clock();
    if (nowTs - (lastBackfillAt.get(key) || 0) < BACKFILL_COOLDOWN_MS) return;
    lastBackfillAt.set(key, nowTs);
    backfilling.add(key);
    Promise.resolve()
      .then(() => backfill({ botId, peerScope, settings, limit: DEFAULT_BACKFILL_LIMIT }))
      .catch(() => { /* ignore */ })
      .finally(() => { backfilling.delete(key); });
  }

  /** 按语义余弦相似度检索 Top-K 可见记忆（支持前台独立短超时与 signal，await 后重新校验缓存）。 */
  async function searchSimilar({
    botId, query, peerScope = '', limit = 10, settings = {}, minScore = 0.25, timeoutMs, signal,
  } = {}) {
    const cfg = resolveConfig(settings);
    if (!cfg.enabled || !cfg.baseUrl || !cfg.model) return [];
    const text = String(query ?? '').trim();
    if (!text) return [];
    const spaceKey = embeddingSpaceKey(cfg);
    const initialEntries = loadBotCache(botId, spaceKey, peerScope);
    // 无论缓存是否为空，都按节流在后台检查并补齐新增/改写后的记忆向量（严格限定本 peerScope）
    kickBackgroundBackfill(botId, peerScope, settings);
    if (initialEntries.size === 0) return [];
    const reqCfg = Number(timeoutMs) > 0
      ? { ...cfg, timeoutMs: Math.min(cfg.timeoutMs, Math.floor(Number(timeoutMs))) }
      : cfg;
    const embedded = await embedTexts([text], reqCfg, { fetchImpl, signal });
    if (!embedded.ok || !embedded.vectors[0]) return [];
    // await 之后重新取最新缓存，避免返回在途被删除或编辑的旧快照
    const entries = loadBotCache(botId, spaceKey, peerScope);
    const qVec = embedded.vectors[0];
    const stamp = clock();
    const scored = [];
    for (const entry of entries.values()) {
      if (!isRowVisibleInScope(entry, peerScope, stamp)) continue;
      if (entry.vector.length !== qVec.length) continue;
      const sim = dotProduct(qVec, entry.vector);
      if (sim < minScore) continue;
      const { vector: _v, ...rest } = entry;
      scored.push({ ...rest, score: sim, rawRank: sim, mode: 'vector' });
    }
    scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    return scored.slice(0, Math.max(1, Math.min(100, Math.floor(Number(limit) || 10))));
  }

  /**
   * 四维混合重排（增强档入口）：
   * - 未启用或 embedding 请求失败/超前台短时限时返回 null，调用方立即回退标准档；
   * - 将 lexicalRows + vectorRows + subjectRows 合并去重，按四维公式排序后返回 Top-K。
   */
  async function rerankRecall({
    botId,
    query,
    peerScope = '',
    subjectIds = [],
    lexicalRows = [],
    subjectRows = [],
    limit = 6,
    settings = {},
    timeoutMs,
    signal,
  } = {}) {
    const cfg = resolveConfig(settings);
    if (!cfg.enabled || !cfg.baseUrl || !cfg.model) return null;

    const size = Math.max(1, Math.min(50, Math.floor(Number(limit) || 6)));
    const vectorRows = await searchSimilar({ botId, query, peerScope, limit: size * 2, settings, timeoutMs, signal });
    // 若向量库为空或向量接口失败且完全无向量结果，静默降级标准档
    if (vectorRows.length === 0) return null;

    const stamp = clock();
    const subjectSet = new Set((Array.isArray(subjectIds) ? subjectIds : []).map((s) => String(s).trim()).filter(Boolean));
    const lexRank = new Map();
    const vecRank = new Map();
    const byId = new Map();
    const scope = buildPeerScopeClause(peerScope);
    const visible = scope && db.prepare(`SELECT 1 FROM memories m WHERE m.bot_id=? AND m.id=? AND ${scope.sql} AND m.archived_at IS NULL`);
    const canUse = row => row?.id && isRowVisibleInScope(row, peerScope, stamp)
      && (!visible || visible.get(botId, row.id, ...scope.params));

    for (let i = 0; i < lexicalRows.length; i += 1) {
      const row = lexicalRows[i];
      if (!canUse(row)) continue;
      if (!lexRank.has(row.id)) lexRank.set(row.id, i + 1);
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
    for (let i = 0; i < vectorRows.length; i += 1) {
      const row = vectorRows[i];
      if (!canUse(row)) continue;
      if (!vecRank.has(row.id)) vecRank.set(row.id, i + 1);
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
    for (const row of Array.isArray(subjectRows) ? subjectRows : []) {
      if (!canUse(row)) continue;
      if (!byId.has(row.id)) byId.set(row.id, row);
    }

    const hasLex = lexRank.size > 0;
    const hasVec = vecRank.size > 0;
    const ranked = [];
    for (const [id, row] of byId.entries()) {
      const samePeer = Boolean(peerScope) && row.peer === peerScope;
      const sameSubject = Boolean(row.subjectId) && subjectSet.has(row.subjectId);
      const hybridScore = computeHybridScore({
        rankLexical: lexRank.get(id) || 0,
        rankVector: vecRank.get(id) || 0,
        hasLexicalChannel: hasLex,
        hasVectorChannel: hasVec,
        updatedAt: row.updatedAt || row.createdAt || stamp,
        importance: row.importance,
        samePeer,
        sameSubject,
        now: stamp,
      });
      ranked.push({ ...row, score: hybridScore, mode: 'hybrid' });
    }
    ranked.sort((a, b) => b.score - a.score || (b.updatedAt || 0) - (a.updatedAt || 0));
    return ranked.slice(0, size);
  }

  function dispose() {
    if (unsubscribe) {
      try { unsubscribe(); } catch { /* ignore */ }
      unsubscribe = null;
    }
    cache.clear();
  }

  return {
    backfill,
    searchSimilar,
    rerankRecall,
    invalidate,
    dispose,
    cacheSize: () => cache.size,
  };
}

function parseTags(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export default createMemoryVectorIndex;
