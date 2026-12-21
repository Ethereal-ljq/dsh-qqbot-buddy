/**
 * core/memory/store —— 分层长期记忆（L1 近期情景 + L2 结构化事实）的写入 / 去重 / 检索 / 召回拼装。
 *
 * 职责：
 * - createMemoryStore({db}) 工厂：复用 lib/core/db.js 的 openDb/withTx，不另建连接；
 *   FTS 索引由 migrations.js 的触发器维护，store 不直接写 memories_fts；
 * - 非对称隐私隔离：peerScope 限定检索/读取/更新只能访问本 peer 或全局（peer IS NULL / scope='bot'），
 *   严禁 c2c 串入 group 或跨群/跨私聊泄露；近似去重严格限定在同一写入作用域内；
 * - L1 情景（memory_episodes）：按 (bot_id, peer) 存储近期对话摘要与 TTL；
 * - L2 事实（memories）：支持 subjectId / scope / importance / expiresAt / lastRecalledAt / recallCount / archivedAt；
 * - applyCollectBatch：单事务原子提交 ADD / UPDATE / DELETE(软归档) + episode + 水位线回调。
 */
import { dataMode } from '../data-scope.js';
import { all, get, run, withTx } from '../db.js';
import {
  FTS_MIN_CHARS,
  MODE_FTS,
  MODE_LIKE,
  buildSnippet,
  charLength,
  ftsPhrase,
  likePattern,
  likeScore,
  normalizeQuery,
  normalizeRelevance,
  shouldFallbackLike,
  truncateText,
} from '../kb/text-search.js';

export { FTS_MIN_CHARS, MODE_FTS, MODE_LIKE };

/** 近似去重阈值：字符 bigram Dice 系数 ≥ 0.85 视为同一条记忆。 */
export const DEDUPE_THRESHOLD = 0.85;
/** 近似去重扫描的最近记忆条数（控制 O(n) 比较成本）。 */
export const DEDUPE_SCAN_LIMIT = 300;
/** 记忆默认种类。 */
export const DEFAULT_MEMORY_KIND = 'fact';
/** 记忆默认重要度（1-5）。 */
export const DEFAULT_IMPORTANCE = 3;
/** L1 近期情景默认保留天数。 */
export const DEFAULT_EPISODE_TTL_DAYS = 14;
export const ALLOWED_SCOPES = ['peer', 'user', 'bot'];

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
const LIKE_SCAN_LIMIT = 200;
const DEFAULT_RECALL_LIMIT = 8;
const DEFAULT_RECALL_BUDGET = 1200;
const RECALL_PREFIX = '- ';

const MEMORY_COLUMNS = `
  m.id,
  m.bot_id AS botId,
  m.peer,
  m.kind,
  m.text,
  m.tags,
  m.source,
  m.subject_id AS subjectId,
  m.scope,
  m.importance,
  m.expires_at AS expiresAt,
  m.last_recalled_at AS lastRecalledAt,
  m.recall_count AS recallCount,
  m.archived_at AS archivedAt,
  m.created_at AS createdAt,
  m.updated_at AS updatedAt
`;

const EPISODE_COLUMNS = `
  id,
  bot_id AS botId,
  peer,
  summary,
  topics,
  msg_from_id AS msgFromId,
  msg_to_id AS msgToId,
  created_at AS createdAt,
  expires_at AS expiresAt
`;

/**
 * 创建记忆 store。
 * @param {{ db: import('node:sqlite').DatabaseSync, now?: () => number, onChange?: Function }} options
 */
export function createMemoryStore({ db, now = Date.now, onChange = null } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('createMemoryStore: 需要由 lib/core/db.js 的 openDb() 打开的 db');
  }
  const clock = typeof now === 'function' ? now : Date.now;
  const listeners = new Set();
  if (typeof onChange === 'function') listeners.add(onChange);

  function emitChange(event) {
    for (const listener of listeners) {
      try { listener(event); } catch { /* 缓存失效回调失败不影响主流程 */ }
    }
  }

  return {
    requiresPeer: botId => dataMode(db,botId)==='strict',
    save: (input = {}) => {
      const out = save(db, input, clock);
      emitChange({ type: 'save', botId: out.botId, id: out.id, created: out.created });
      return out;
    },
    search: (input = {}) => search(db, input, clock),
    list: (input = {}) => list(db, input, clock),
    get: (input) => getOne(db, input),
    update: (input, patch) => {
      const out = update(db, input, patch, clock);
      if (out) emitChange({ type: 'update', botId: out.botId, id: out.id });
      return out;
    },
    archive: (input) => {
      const out = archive(db, input, clock);
      if (out && out.archived) emitChange({ type: 'archive', botId: out.botId, id: out.id });
      return out;
    },
    restore: (input) => {
      const out = restore(db, input, clock);
      if (out) emitChange({ type: 'restore', botId: out.botId, id: out.id });
      return out;
    },
    remove: (input) => {
      const out = remove(db, input, clock);
      if (out && out.removed) emitChange({ type: 'remove', botId: out._botId, id: out.id });
      return { removed: Boolean(out && out.removed), id: out.id };
    },
    delete: (input) => {
      const out = remove(db, input, clock);
      if (out && out.removed) emitChange({ type: 'remove', botId: out._botId, id: out.id });
      return { removed: Boolean(out && out.removed), id: out.id };
    },
    recallForPrompt: (input = {}) => recallForPrompt(db, input, clock),
    findBySubjects: (input = {}) => findBySubjects(db, input, clock),
    touchRecalled: (input = {}) => touchRecalled(db, input, clock),
    saveEpisode: (input = {}) => saveEpisode(db, input, clock),
    recentEpisodes: (input = {}) => recentEpisodes(db, input, clock),
    listEpisodes: (input = {}) => listEpisodes(db, input, clock),
    cleanupExpiredEpisodes: (input = {}) => cleanupExpiredEpisodes(db, input, clock),
    applyCollectBatch: (input = {}) => {
      const out = applyCollectBatch(db, input, clock);
      if (out && (out.created > 0 || out.updated > 0 || out.deleted > 0 || out.deduped > 0)) {
        emitChange({ type: 'batch', botId: input.botId, ids: out.changedIds || [] });
      }
      return out;
    },
    subscribeChange: (fn) => {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

/* ------------------------------ 写入（事务内原语 + 对外包装） ------------------------------ */

/**
 * 单条记忆写保护：任何单行 UPDATE / DELETE 命中超过 1 行时立即抛错，
 * 依赖外层 withTx 回滚整个事务，防止 SQL 缺陷引发整表覆写或批量误归档。
 */
export function assertSingleRowChange(result, action = 'write') {
  const count = Number(result && result.changes) || 0;
  if (count > 1) {
    const err = new Error(`memory.${action}: 单条写操作异常命中 ${count} 行，已中止并回滚事务`);
    err.code = 'MEMORY_BULK_WRITE_GUARD';
    err.changes = count;
    throw err;
  }
  return count;
}

function compactMemorySnapshot(row, textLimit = 500) {
  if (!row || typeof row !== 'object') return null;
  const text = typeof row.text === 'string' ? row.text.slice(0, textLimit) : null;
  return {
    id: Number(row.id) || 0,
    peer: row.peer ?? null,
    kind: row.kind ?? null,
    text,
    tags: Array.isArray(row.tags) ? row.tags.slice(0, 16) : [],
    source: row.source ?? null,
    subjectId: row.subjectId ?? null,
    scope: row.scope ?? null,
    importance: row.importance ?? null,
    expiresAt: row.expiresAt ?? null,
    archivedAt: row.archivedAt ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

/** 写入可恢复的修改前快照到 audit 表（同事务提交；老测试库无 audit 表时静默忽略）。 */
function recordMemorySnapshot(db, { stamp, botId, action, origin = 'store', before, after } = {}) {
  if (!before) return;
  try {
    const build = (beforeLimit, afterLimit) => JSON.stringify({
      action,
      origin: String(origin || 'store').slice(0, 40),
      before: compactMemorySnapshot(before, beforeLimit),
      after: after ? {
        id: Number(after.id) || Number(before.id) || 0,
        text: typeof after.text === 'string' ? after.text.slice(0, afterLimit) : undefined,
        kind: after.kind,
        archivedAt: after.archivedAt,
        updatedAt: after.updatedAt,
      } : null,
    });
    let detail = build(500, 300);
    if (detail.length > 2000) detail = build(240, 120);
    if (detail.length > 2000) detail = build(100, 60);
    run(db, 'INSERT INTO audit(at, bot_id, kind, detail) VALUES(?,?,?,?)',
      Number(stamp) || Date.now(), botId || before.botId || '', 'memory.snapshot', detail);
  } catch { /* 无 audit 表等极端测试场景忽略 */ }
}

function resolveExpiresAt(input, stamp) {
  if (input.expiresAt !== undefined) {
    if (input.expiresAt === null || input.expiresAt === '') return null;
    const ts = Math.floor(Number(input.expiresAt));
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  }
  if (input.ttlDays !== undefined && input.ttlDays !== null && input.ttlDays !== '') {
    const days = Number(input.ttlDays);
    if (Number.isFinite(days) && days > 0) return stamp + Math.round(days * ONE_DAY_MS);
    return null;
  }
  return undefined;
}

function normalizeImportance(value, fallback = DEFAULT_IMPORTANCE) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(5, n));
}

function normalizeScope(value, peer) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (ALLOWED_SCOPES.includes(raw)) {
    // 若显式要求 scope='bot' 但带有具体 peer，允许；若 peer 为空且未指定 scope，默认 'bot'
    return raw;
  }
  return peer === null ? 'bot' : 'peer';
}

function normalizeSubjectId(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

function saveInTx(db, input = {}, stamp = Date.now()) {
  const botId = requireBotId(input.botId);
  const text = normalizeMemoryText(input.text);
  if (!text) throw new TypeError('memory.save: text 不能为空');
  const kind = normalizeKind(input.kind);
  const peer = input.peer === undefined || input.peer === null || String(input.peer).trim() === ''
    ? null
    : String(input.peer).trim();
  const source = input.source === undefined || input.source === null ? null : String(input.source);
  const tags = normalizeTags(input.tags);
  const subjectId = normalizeSubjectId(input.subjectId);
  const scope = normalizeScope(input.scope, peer);
  const importance = normalizeImportance(input.importance, DEFAULT_IMPORTANCE);
  const resolvedExp = resolveExpiresAt(input, stamp);
  const expiresAt = resolvedExp === undefined ? null : resolvedExp;

  const duplicate = findNearDuplicate(db, botId, text, peer, stamp);
  if (duplicate && !get(db, "SELECT 1 FROM memory_shares WHERE memory_id=?", duplicate.id)) {
    const mergedTags = mergeTagsJson(duplicate.tags, tags);
    const nextImportance = Math.max(Number(duplicate.importance) || DEFAULT_IMPORTANCE, importance);
    const nextSubject = duplicate.subject_id || subjectId;
    const dedupeRes = run(
      db,
      'UPDATE memories SET tags = ?, importance = ?, subject_id = ?, updated_at = ? WHERE id = ? AND bot_id = ?',
      mergedTags,
      nextImportance,
      nextSubject,
      stamp,
      duplicate.id,
      botId,
    );
    assertSingleRowChange(dedupeRes, 'save.dedupe');
    return { id: Number(duplicate.id), created: false, deduped: true };
  }
  const info = run(
    db,
    'INSERT INTO memories(bot_id, peer, kind, text, tags, source, subject_id, scope, importance, expires_at, created_at, updated_at)'
    + ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    botId, peer, kind, text, tags, source, subjectId, scope, importance, expiresAt, stamp, stamp,
  );
  return { id: Number(info.lastInsertRowid), created: true, deduped: false };
}

function updateInTx(db, changes, stamp = Date.now()) {
  const memoryId = toMemoryId(changes.id);
  const { botId, peerScope, exactPeerOnly } = changes;
  const selector = { id: memoryId, botId, peerScope };
  const existing = getOne(db, selector);
  if (!existing) return null;
  if (exactPeerOnly && normalizePeerScope(peerScope) && existing.peer !== normalizePeerScope(peerScope)) {
    return null;
  }

  const sets = [];
  const params = [];
  if (changes.text !== undefined) {
    const text = normalizeMemoryText(changes.text);
    if (!text) throw new TypeError('memory.update: text 不能为空');
    sets.push('text = ?');
    params.push(text);
  }
  if (changes.kind !== undefined) {
    sets.push('kind = ?');
    params.push(normalizeKind(changes.kind));
  }
  if (changes.peer !== undefined) {
    if (normalizePeerScope(peerScope) && normalizePeerScope(changes.peer)!==normalizePeerScope(peerScope)) return null;
    sets.push('peer = ?');
    params.push(changes.peer === null || String(changes.peer).trim() === '' ? null : String(changes.peer).trim());
  }
  if (changes.source !== undefined) {
    sets.push('source = ?');
    params.push(changes.source === null ? null : String(changes.source));
  }
  if (changes.tags !== undefined) {
    sets.push('tags = ?');
    params.push(normalizeTags(changes.tags));
  }
  if (changes.subjectId !== undefined) {
    sets.push('subject_id = ?');
    params.push(normalizeSubjectId(changes.subjectId));
  }
  if (changes.scope !== undefined) {
    const targetPeer = changes.peer !== undefined ? changes.peer : existing.peer;
    sets.push('scope = ?');
    params.push(normalizeScope(changes.scope, targetPeer));
  }
  if (changes.importance !== undefined) {
    sets.push('importance = ?');
    params.push(normalizeImportance(changes.importance, existing.importance));
  }
  const resolvedExp = resolveExpiresAt(changes, stamp);
  if (resolvedExp !== undefined) {
    sets.push('expires_at = ?');
    params.push(resolvedExp);
  }
  if (changes.archivedAt !== undefined) {
    sets.push('archived_at = ?');
    params.push(changes.archivedAt === null ? null : Math.floor(Number(changes.archivedAt)));
  }
  if (sets.length === 0) return existing;

  sets.push('updated_at = ?');
  params.push(stamp);
  const where = ['id = ?'];
  params.push(memoryId);
  if (botId !== undefined) {
    where.push('bot_id = ?');
    params.push(requireBotId(botId));
  }
  const scopeClause = exactPeerOnly && normalizePeerScope(peerScope)
    ? { sql: 'peer = ?', params: [normalizePeerScope(peerScope)] }
    : buildPeerScopeClause(peerScope, '');
  if (scopeClause) {
    where.push(scopeClause.sql);
    params.push(...scopeClause.params);
  }
  where.push('NOT EXISTS(SELECT 1 FROM memory_shares s WHERE s.memory_id=memories.id)');
  if (normalizePeerScope(peerScope)) {
    where.push("(peer IS NOT NULL OR EXISTS(SELECT 1 FROM bot_policy_state p WHERE p.bot_id=memories.bot_id AND p.data_mode='shared'))");
  }
  const result = run(db, `UPDATE memories SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`, ...params);
  const changed = assertSingleRowChange(result, 'update');
  if (!changed) return null;
  const updated = getOne(db, { id: memoryId, botId });
  recordMemorySnapshot(db, {
    stamp,
    botId: updated?.botId || existing.botId,
    action: 'update',
    origin: changes.auditOrigin || (normalizePeerScope(peerScope) ? 'scoped' : 'store'),
    before: existing,
    after: updated,
  });
  return updated;
}

function archiveInTx(db, { id, botId, peerScope, exactPeer, auditOrigin } = {}, stamp = Date.now()) {
  const memoryId = toMemoryId(id);
  const where = ['id = ?', 'archived_at IS NULL'];
  const params = [stamp, stamp, memoryId];
  let ownerBotId;
  if (botId !== undefined) {
    ownerBotId = requireBotId(botId);
    where.push('bot_id = ?');
    params.push(ownerBotId);
  }
  if (exactPeer !== undefined) {
    where.push('peer = ?');
    params.push(String(exactPeer));
  } else {
    const scopeClause = buildPeerScopeClause(peerScope, '');
    if (scopeClause) {
      where.push("(peer IS NOT NULL OR EXISTS(SELECT 1 FROM bot_policy_state p WHERE p.bot_id=memories.bot_id AND p.data_mode='shared'))");
      where.push(scopeClause.sql);
      params.push(...scopeClause.params);
    }
  }
  where.push('NOT EXISTS(SELECT 1 FROM memory_shares s WHERE s.memory_id=memories.id)');
  const before = getOne(db, { id: memoryId, botId: ownerBotId });
  const result = run(db, `UPDATE memories SET archived_at = ?, updated_at = ? WHERE ${where.join(' AND ')}`, ...params);
  const changed = assertSingleRowChange(result, 'archive');
  if (changed && before) {
    recordMemorySnapshot(db, {
      stamp,
      botId: before.botId || ownerBotId,
      action: 'archive',
      origin: auditOrigin || (exactPeer !== undefined || normalizePeerScope(peerScope) ? 'scoped' : 'store'),
      before,
      after: { id: memoryId, archivedAt: stamp },
    });
  }
  return { archived: Boolean(changed), id: memoryId, botId: ownerBotId || before?.botId };
}

function saveEpisodeInTx(db, input = {}, stamp = Date.now()) {
  const botId = requireBotId(input.botId);
  const peer = String(input.peer ?? '').trim();
  if (!peer) throw new TypeError('memory.saveEpisode: peer 不能为空');
  const summary = normalizeMemoryText(input.summary);
  if (!summary) throw new TypeError('memory.saveEpisode: summary 不能为空');
  const topics = normalizeTags(input.topics);
  const msgFromId = Number.isInteger(Number(input.msgFromId)) && Number(input.msgFromId) > 0 ? Number(input.msgFromId) : null;
  const msgToId = Number.isInteger(Number(input.msgToId)) && Number(input.msgToId) > 0 ? Number(input.msgToId) : null;
  const ttlDays = Number(input.ttlDays);
  const resolvedExp = input.expiresAt !== undefined
    ? (input.expiresAt === null ? null : Math.floor(Number(input.expiresAt)))
    : stamp + Math.round((Number.isFinite(ttlDays) && ttlDays > 0 ? ttlDays : DEFAULT_EPISODE_TTL_DAYS) * ONE_DAY_MS);
  const info = run(
    db,
    'INSERT INTO memory_episodes(bot_id, peer, summary, topics, msg_from_id, msg_to_id, created_at, expires_at)'
    + ' VALUES(?,?,?,?,?,?,?,?)',
    botId, peer, summary, topics, msgFromId, msgToId, stamp, resolvedExp,
  );
  return getEpisodeById(db, Number(info.lastInsertRowid));
}

/**
 * 保存一条记忆（近似去重）。
 * @returns 记忆实体 + { created: boolean, deduped: boolean }
 */
function save(db, input = {}, clock = Date.now) {
  const stamp = clock();
  const result = withTx(db, () => saveInTx(db, input, stamp));
  const entity = getOne(db, { id: result.id, botId: input.botId });
  return { ...(entity || { id: result.id }), created: result.created, deduped: result.deduped };
}

/** 更新一条记忆（可改 text/kind/peer/source/tags/subjectId/scope/importance/expiresAt/archivedAt）。 */
function update(db, input, patch, clock = Date.now) {
  const changes = typeof input === 'object' && input !== null ? input : { id: input, ...(patch || {}) };
  return withTx(db, () => updateInTx(db, changes, clock()));
}

/** 软归档一条记忆。 */
function archive(db, input, clock = Date.now) {
  const selector = typeof input === 'object' && input !== null ? input : { id: input };
  return withTx(db, () => archiveInTx(db, selector, clock()));
}

/** 恢复已归档的记忆（控制台管理面；若原记录已过期，则一并清除过期时间使其立即可见）。 */
function restore(db, input, clock = Date.now) {
  const selector = typeof input === 'object' && input !== null ? input : { id: input };
  const memoryId = toMemoryId(selector.id);
  const { botId } = selector;
  const stamp = clock();
  return withTx(db, () => {
    const where = ['id = ?'];
    const params = [stamp, stamp, memoryId];
    if (botId !== undefined) {
      where.push('bot_id = ?');
      params.push(requireBotId(botId));
    }
    if (normalizePeerScope(selector.peerScope)) {
      where.push('peer = ?');
      params.push(normalizePeerScope(selector.peerScope));
    }
    const res = run(
      db,
      `UPDATE memories
       SET archived_at = NULL,
           expires_at = CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN NULL ELSE expires_at END,
           updated_at = ?
       WHERE ${where.join(' AND ')}`,
      ...params,
    );
    const changed = assertSingleRowChange(res, 'restore');
    return changed ? getOne(db, { id: memoryId, botId }) : null;
  });
}

/** 硬删除一条记忆。 */
function remove(db, input, clock = Date.now) {
  const { id, botId, peerScope, auditOrigin } = typeof input === 'object' && input !== null ? input : { id: input };
  const memoryId = toMemoryId(id);
  const scope = normalizePeerScope(peerScope);
  return withTx(db, () => {
    const existing = getOne(db, { id: memoryId, botId, peerScope });
    if (!existing || (scope && existing.peer !== scope)) return { removed: false, id: memoryId };
    const where = ['id = ?'];
    const params = [memoryId];
    if (botId !== undefined) {
      where.push('bot_id = ?');
      params.push(requireBotId(botId));
    }
    if (scope) {
      where.push('peer = ?');
      params.push(scope);
      where.push('NOT EXISTS(SELECT 1 FROM memory_shares s WHERE s.memory_id=memories.id)');
    }
    const result = run(db, `DELETE FROM memories WHERE ${where.join(' AND ')}`, ...params);
    const changed = assertSingleRowChange(result, 'remove');
    if (changed) {
      recordMemorySnapshot(db, {
        stamp: clock(),
        botId: existing.botId || botId,
        action: 'remove',
        origin: auditOrigin || (scope ? 'scoped' : 'store'),
        before: existing,
        after: null,
      });
    }
    return { removed: Boolean(changed), id: memoryId, _botId: existing ? existing.botId : botId };
  });
}

/**
 * 单事务原子应用提炼批次：ADD / UPDATE / DELETE(软归档) + episode + 可选 afterTx（如推进 job_state 水位线）。
 * update / delete 严格受 allowIds + exactPeer + botId 约束，绝不允许模型越权改写或删除其他会话/全局记忆。
 */
function applyCollectBatch(db, {
  botId,
  peer,
  ops = [],
  episode = null,
  allowIds = null,
  source = 'auto-collect',
  afterTx = null,
} = {}, clock = Date.now) {
  const owner = requireBotId(botId);
  const scopePeer = String(peer ?? '').trim();
  if (!scopePeer) throw new TypeError('memory.applyCollectBatch: peer 不能为空');
  const stamp = clock();
  const allowSet = allowIds instanceof Set
    ? allowIds
    : (Array.isArray(allowIds) ? new Set(allowIds.map((v) => Number(v))) : null);

  return withTx(db, () => {
    let created = 0;
    let deduped = 0;
    let updated = 0;
    let deleted = 0;
    let skipped = 0;
    const changedIds = [];

    for (const op of Array.isArray(ops) ? ops : []) {
      if (!op || typeof op !== 'object') continue;
      const action = String(op.op || 'add').toLowerCase();
      if (action === 'add') {
        const res = saveInTx(db, {
          botId: owner,
          peer: scopePeer,
          text: op.text,
          kind: op.kind,
          tags: op.tags,
          source,
          subjectId: op.subjectId,
          scope: op.scope || 'peer',
          importance: op.importance,
          ttlDays: op.ttlDays,
          expiresAt: op.expiresAt,
        }, stamp);
        changedIds.push(res.id);
        if (res.created) {
          created += 1;
        } else {
          deduped += 1;
          // 近似去重命中：同 peer 内用新措辞覆盖旧文本，保持状态最新
          updateInTx(db, {
            id: res.id,
            botId: owner,
            peerScope: scopePeer,
            exactPeerOnly: true,
            auditOrigin: source || 'auto-collect',
            text: op.text,
            kind: op.kind,
            ...(op.subjectId ? { subjectId: op.subjectId } : {}),
            ...(op.importance !== undefined ? { importance: op.importance } : {}),
          }, stamp);
        }
      } else if (action === 'update') {
        const targetId = Number(op.id);
        if (!Number.isInteger(targetId) || targetId <= 0 || (allowSet && !allowSet.has(targetId))) {
          skipped += 1;
          continue;
        }
        // 二次核验：只允许改写同 bot + 同 exact peer 的活跃记忆
        const current = get(db, 'SELECT id, peer, archived_at FROM memories WHERE id = ? AND bot_id = ?', targetId, owner);
        if (!current || current.peer !== scopePeer || current.archived_at !== null) {
          skipped += 1;
          continue;
        }
        const patch = { id: targetId, botId: owner, peerScope: scopePeer, exactPeerOnly: true, auditOrigin: source || 'auto-collect' };
        if (typeof op.text === 'string' && op.text.trim() !== '') patch.text = op.text;
        if (op.kind) patch.kind = op.kind;
        if (op.subjectId !== undefined) patch.subjectId = op.subjectId;
        if (op.importance !== undefined) patch.importance = op.importance;
        if (op.ttlDays !== undefined) patch.ttlDays = op.ttlDays;
        const done = updateInTx(db, patch, stamp);
        if (done) {
          updated += 1;
          changedIds.push(targetId);
        } else {
          skipped += 1;
        }
      } else if (action === 'delete') {
        const targetId = Number(op.id);
        if (!Number.isInteger(targetId) || targetId <= 0 || (allowSet && !allowSet.has(targetId))) {
          skipped += 1;
          continue;
        }
        const archived = archiveInTx(db, { id: targetId, botId: owner, exactPeer: scopePeer, auditOrigin: source || 'auto-collect' }, stamp);
        if (archived.archived) {
          deleted += 1;
          changedIds.push(targetId);
        } else {
          skipped += 1;
        }
      }
    }

    let savedEpisode = null;
    if (episode && typeof episode === 'object' && typeof episode.summary === 'string' && episode.summary.trim() !== '') {
      savedEpisode = saveEpisodeInTx(db, {
        botId: owner,
        peer: scopePeer,
        summary: episode.summary,
        topics: episode.topics,
        msgFromId: episode.msgFromId,
        msgToId: episode.msgToId,
        ttlDays: episode.ttlDays,
      }, stamp);
    }

    if (typeof afterTx === 'function') afterTx({ created, deduped, updated, deleted, episode: savedEpisode });

    return {
      created,
      deduped,
      updated,
      deleted,
      skipped,
      episode: savedEpisode,
      changedIds,
    };
  });
}

/* ------------------------------ 检索与召回 ------------------------------ */

/**
 * 检索记忆（默认过滤已归档与已过期）。
 */
function search(db, {
  botId,
  query,
  limit = DEFAULT_SEARCH_LIMIT,
  peer,
  peerScope,
  includeArchived = false,
  includeExpired = false,
} = {}, clock = Date.now) {
  const owner = requireBotId(botId);
  const keyword = normalizeQuery(query);
  if (!keyword) return [];
  const size = clampInt(limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
  const effectiveScope = normalizePeerScope(peerScope ?? peer);
  const opts = { peerScope: effectiveScope, includeArchived, includeExpired, now: clock() };
  // 硬契约：trigram 最小 3 字符，<3 回退 LIKE
  if (shouldFallbackLike(keyword)) return likeSearch(db, owner, keyword, size, opts);
  try {
    return ftsSearch(db, owner, keyword, size, opts);
  } catch (err) {
    if (isFtsSyntaxError(err)) return likeSearch(db, owner, keyword, size, opts);
    throw err;
  }
}

/**
 * 主体定向召回：按 subject_id 列表查询当前 peer 可见的活跃高重要度记忆。
 * 严格遵守非对称隐私隔离（group:X 绝不拉出 c2c:* 私聊记忆）。
 */
function findBySubjects(db, {
  botId,
  subjectIds = [],
  peer,
  peerScope,
  limit = 6,
} = {}, clock = Date.now) {
  const owner = requireBotId(botId);
  const ids = [...new Set((Array.isArray(subjectIds) ? subjectIds : []).map((v) => String(v ?? '').trim()).filter(Boolean))];
  if (ids.length === 0) return [];
  const size = clampInt(limit, 6, MAX_SEARCH_LIMIT);
  const now = clock();
  const where = [
    'm.bot_id = ?',
    'm.archived_at IS NULL',
    '(m.expires_at IS NULL OR m.expires_at > ?)',
    `m.subject_id IN (${ids.map(() => '?').join(',')})`,
  ];
  const params = [owner, now, ...ids];
  const scopeClause = buildPeerScopeClause(peerScope ?? peer, 'm.');
  if (scopeClause) {
    where.push(scopeClause.sql);
    params.push(...scopeClause.params);
  }
  const rows = all(
    db,
    `SELECT ${MEMORY_COLUMNS} FROM memories m
     WHERE ${where.join(' AND ')}
     ORDER BY m.importance DESC, m.updated_at DESC, m.id DESC
     LIMIT ?`,
    ...params,
    size,
  );
  return rows.map((row) => ({ ...mapMemoryRow(row), score: 0.9, rawRank: row.importance || DEFAULT_IMPORTANCE, mode: 'subject' }));
}

/** 记录被实际注入 prompt 的记忆命中次数与时间（用于防膨胀与排序参考）。 */
function touchRecalled(db, { botId, peerScope, ids = [] } = {}, clock = Date.now) {
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
  if (cleanIds.length === 0) return 0;
  const stamp = clock();
  const placeholders = cleanIds.map(() => '?').join(',');
  const owner = botId ? requireBotId(botId) : null;
  const sql = owner
    ? `UPDATE memories SET last_recalled_at = ?, recall_count = recall_count + 1 WHERE bot_id = ? AND id IN (${placeholders})`
    : `UPDATE memories SET last_recalled_at = ?, recall_count = recall_count + 1 WHERE id IN (${placeholders})`;
  const params = owner ? [stamp, owner, ...cleanIds] : [stamp, ...cleanIds];
  const clause = buildPeerScopeClause(peerScope, '');
  const res = clause ? run(db, sql + ' AND ' + clause.sql, ...params, ...clause.params) : run(db, sql, ...params);
  return Number(res && res.changes) || 0;
}

/** 记忆列表（控制台/工具）：按 updated_at 倒序，可按 kind/peer/peerScope/includeArchived 过滤。 */
function list(db, {
  botId,
  kind,
  peer,
  peerScope,
  subjectId,
  includeArchived = false,
  includeExpired = false,
  limit = DEFAULT_LIST_LIMIT,
  offset = 0,
} = {}, clock = Date.now) {
  const owner = requireBotId(botId);
  const size = clampInt(limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
  const skip = Math.max(0, Math.floor(Number(offset) || 0));
  const where = ['m.bot_id = ?'];
  const params = [owner];
  if (!includeArchived) where.push('m.archived_at IS NULL');
  if (!includeExpired) {
    where.push('(m.expires_at IS NULL OR m.expires_at > ?)');
    params.push(clock());
  }
  if (kind !== undefined && kind !== null && String(kind).trim()) {
    where.push('m.kind = ?');
    params.push(String(kind).trim());
  }
  if (subjectId !== undefined && subjectId !== null && String(subjectId).trim()) {
    where.push('m.subject_id = ?');
    params.push(String(subjectId).trim());
  }
  const scope = normalizePeerScope(peerScope);
  if (scope) {
    const clause = buildPeerScopeClause(scope, 'm.');
    where.push(clause.sql);
    params.push(...clause.params);
  } else if (peer !== undefined && peer !== null && String(peer).trim()) {
    where.push('m.peer = ?');
    params.push(String(peer).trim());
  }
  const rows = all(db, `SELECT ${MEMORY_COLUMNS} FROM memories m
    WHERE ${where.join(' AND ')} ORDER BY m.updated_at DESC, m.id DESC LIMIT ? OFFSET ?`,
    ...params, size, skip);
  return rows.map(mapMemoryRow);
}

/** 单条记忆（按 id 或 { id, botId, peerScope }）。 */
function getOne(db, selector) {
  const input = typeof selector === 'object' && selector !== null ? selector : { id: selector };
  const { botId, peerScope } = input;
  const id = Number(input.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const where = ['m.id = ?'];
  const params = [id];
  if (botId !== undefined) {
    where.push('m.bot_id = ?');
    params.push(requireBotId(botId));
  }
  const clause = buildPeerScopeClause(peerScope, 'm.');
  if (clause) {
    where.push(clause.sql);
    params.push(...clause.params);
  }
  const row = get(db, `SELECT ${MEMORY_COLUMNS} FROM memories m WHERE ${where.join(' AND ')}`, ...params);
  return row ? mapMemoryRow(row) : null;
}

/**
 * 召回拼装：按检索相关度取记忆，用 "- 文本" 逐行拼到 budgetChars 字符预算内。
 * 没有 query 时退化为最近记忆；第一条超预算会截断，之后不再追加（保证相关性优先）。
 */
function recallForPrompt(db, {
  botId,
  query = '',
  budgetChars = DEFAULT_RECALL_BUDGET,
  limit,
  topK,
  peer,
  peerScope,
} = {}, clock = Date.now) {
  const owner = requireBotId(botId);
  const budget = Math.max(0, Math.floor(Number(budgetChars) || 0));
  if (budget <= 0) return '';
  const size = clampInt(limit ?? topK, DEFAULT_RECALL_LIMIT, MAX_LIST_LIMIT);
  const effectiveScope = normalizePeerScope(peerScope ?? peer);
  const keyword = normalizeQuery(query);
  const rows = keyword
    ? search(db, { botId: owner, query: keyword, limit: size, peerScope: effectiveScope }, clock)
    : list(db, { botId: owner, limit: size, peerScope: effectiveScope }, clock);

  const lines = [];
  let used = 0;
  for (const row of rows) {
    const line = RECALL_PREFIX + normalizeMemoryText(row.text);
    if (!line || line.trim() === RECALL_PREFIX.trim()) continue;
    const separator = lines.length ? 1 : 0;
    const cost = charLength(line) + separator;
    if (used + cost <= budget) {
      lines.push(line);
      used += cost;
      continue;
    }
    if (lines.length === 0) lines.push(truncateText(line, budget));
    break;
  }
  return lines.join('\n');
}

/* ------------------------------ L1 近期情景（Episodes） ------------------------------ */

function saveEpisode(db, input = {}, clock = Date.now) {
  return withTx(db, () => saveEpisodeInTx(db, input, clock()));
}

function getEpisodeById(db, id) {
  const row = get(db, `SELECT ${EPISODE_COLUMNS} FROM memory_episodes WHERE id = ?`, id);
  return row ? mapEpisodeRow(row) : null;
}

function recentEpisodes(db, { botId, peer, limit = 2 } = {}, clock = Date.now) {
  const owner = requireBotId(botId);
  const targetPeer = String(peer ?? '').trim();
  if (!targetPeer) return [];
  const size = clampInt(limit, 2, 20);
  const now = clock();
  const rows = all(
    db,
    `SELECT ${EPISODE_COLUMNS} FROM memory_episodes
     WHERE bot_id = ? AND peer = ? AND (expires_at IS NULL OR expires_at > ?)
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
    owner, targetPeer, now, size,
  );
  return rows.map(mapEpisodeRow);
}

function listEpisodes(db, { botId, peer, limit = 50, offset = 0, includeExpired = false } = {}, clock = Date.now) {
  const where = [];
  const params = [];
  if (botId !== undefined && botId !== null && String(botId).trim() !== '') {
    where.push('bot_id = ?');
    params.push(String(botId).trim());
  }
  if (peer !== undefined && peer !== null && String(peer).trim() !== '') {
    where.push('peer = ?');
    params.push(String(peer).trim());
  }
  if (!includeExpired) {
    where.push('(expires_at IS NULL OR expires_at > ?)');
    params.push(clock());
  }
  const size = clampInt(limit, 50, MAX_LIST_LIMIT);
  const skip = Math.max(0, Math.floor(Number(offset) || 0));
  const sql = `SELECT ${EPISODE_COLUMNS} FROM memory_episodes`
    + (where.length > 0 ? ' WHERE ' + where.join(' AND ') : '')
    + ' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?';
  return all(db, sql, ...params, size, skip).map(mapEpisodeRow);
}

function cleanupExpiredEpisodes(db, { botId } = {}, clock = Date.now) {
  const now = clock();
  const res = botId
    ? run(db, 'DELETE FROM memory_episodes WHERE bot_id = ? AND expires_at IS NOT NULL AND expires_at <= ?', requireBotId(botId), now)
    : run(db, 'DELETE FROM memory_episodes WHERE expires_at IS NOT NULL AND expires_at <= ?', now);
  return { removed: Number(res && res.changes) || 0 };
}

/* ------------------------------ 内部：检索实现 ------------------------------ */

function normalizePeerScope(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

/**
 * 非对称隐私隔离 SQL 谓词：
 * - 传入 peerScope（如 group:X 或 c2c:U）时，仅允许本会话和已授权的无 peer 公共记忆；
 * - 任何带有具体私聊/群 peer 的行（例如 c2c:*）绝不允许仅凭 scope='bot' 跨会话泄露；
 * - 未传 peerScope（控制台管理面）时返回 null（不加 peer 过滤）。
 */
export function buildPeerScopeClause(peerScope, prefix = 'm.') {
  const scope = normalizePeerScope(peerScope);
  if (!scope) return null;
  const m = prefix || 'memories.';
  // 单群覆写 dataMode 优先于 bot_policy_state.data_mode：
  // - 若本群在 bot_conversations 中配置了 dataMode='strict'，严禁读取 peer IS NULL 的全机公共记忆（除非显式 memory_shares）；
  // - 若本群配置了 dataMode='shared'，允许读取公共记忆；
  // - 未单群覆写时回落 bot_policy_state.data_mode='shared'。
  return {
    sql: `(${m}peer = ? OR (${m}peer IS NULL AND (${m}scope IS NULL OR ${m}scope = 'bot')
      AND (
        EXISTS(
          SELECT 1 FROM bot_conversations c
          WHERE c.bot_id=${m}bot_id AND c.peer=? AND json_extract(c.overrides, '$.dataMode') = 'shared'
        )
        OR (
          NOT EXISTS(
            SELECT 1 FROM bot_conversations c
            WHERE c.bot_id=${m}bot_id AND c.peer=? AND json_extract(c.overrides, '$.dataMode') = 'strict'
          )
          AND EXISTS(SELECT 1 FROM bot_policy_state p WHERE p.bot_id=${m}bot_id AND p.data_mode='shared')
        )
        OR EXISTS(SELECT 1 FROM memory_shares s WHERE s.bot_id=${m}bot_id AND s.memory_id=${m}id AND s.peer IN (?,'*'))
      )))`,
    params: [scope, scope, scope, scope],
  };
}

function appendVisibilityClauses(where, params, { includeArchived = false, includeExpired = false, now = Date.now() } = {}, prefix = 'm.') {
  if (!includeArchived) where.push(`${prefix}archived_at IS NULL`);
  if (!includeExpired) {
    where.push(`(${prefix}expires_at IS NULL OR ${prefix}expires_at > ?)`);
    params.push(now);
  }
}

function ftsSearch(db, botId, keyword, limit, opts = {}) {
  // CROSS JOIN 强制 FTS 索引先行，避免 SQLite 用 bot/时间索引驱动后逐行 MATCH（见 kb/store.js 同处注释）
  const where = ['memories_fts MATCH ?', 'm.bot_id = ?'];
  const params = [ftsPhrase(keyword), botId];
  appendVisibilityClauses(where, params, opts, 'm.');
  const scopeClause = buildPeerScopeClause(opts.peerScope, 'm.');
  if (scopeClause) {
    where.push(scopeClause.sql);
    params.push(...scopeClause.params);
  }
  const rows = all(db, `SELECT ${MEMORY_COLUMNS}, bm25(memories_fts) AS rank
    FROM memories_fts
    CROSS JOIN memories m ON m.id = memories_fts.rowid
    WHERE ${where.join(' AND ')}
    ORDER BY rank
    LIMIT ?`, ...params, limit);
  const hits = rows.map((row) => ({
    ...mapMemoryRow(row),
    score: 0,
    rawRank: -Number(row.rank || 0),
    mode: MODE_FTS,
    snippet: buildSnippet(row.text, keyword),
  }));
  return normalizeRelevance(hits);
}

function likeSearch(db, botId, keyword, limit, opts = {}) {
  // ESCAPE '\\' 在 SQL 里是一个反斜杠，与 text-search.js 的 escapeLike 配套
  const where = ['m.bot_id = ?', "m.text LIKE ? ESCAPE '\\'"];
  const params = [botId, likePattern(keyword)];
  appendVisibilityClauses(where, params, opts, 'm.');
  const scopeClause = buildPeerScopeClause(opts.peerScope, 'm.');
  if (scopeClause) {
    where.push(scopeClause.sql);
    params.push(...scopeClause.params);
  }
  const rows = all(db, `SELECT ${MEMORY_COLUMNS} FROM memories m
    WHERE ${where.join(' AND ')}
    ORDER BY m.updated_at DESC, m.id DESC
    LIMIT ?`, ...params, LIKE_SCAN_LIMIT);
  return rows
    .map((row) => {
      const rawRank = likeScore(row.text, keyword);
      return {
        ...mapMemoryRow(row),
        score: rawRank,
        rawRank,
        mode: MODE_LIKE,
        snippet: buildSnippet(row.text, keyword),
      };
    })
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
    .slice(0, limit);
}

/* ------------------------------ 去重：相似度 ------------------------------ */

/**
 * 字符 bigram Dice 相似度（0~1）。用于近似去重，纯函数可单测。
 */
export function textSimilarity(left, right) {
  const a = normalizeForCompare(left);
  const b = normalizeForCompare(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const gramsA = bigrams(a);
  const gramsB = bigrams(b);
  if (gramsA.length === 0 || gramsB.length === 0) return 0;
  const counts = new Map();
  for (const gram of gramsA) counts.set(gram, (counts.get(gram) || 0) + 1);
  let intersection = 0;
  for (const gram of gramsB) {
    const remaining = counts.get(gram) || 0;
    if (remaining > 0) {
      intersection += 1;
      counts.set(gram, remaining - 1);
    }
  }
  return Number(((2 * intersection) / (gramsA.length + gramsB.length)).toFixed(4));
}

const POLARITY_NEGATION_RE = /(?:不再|不是|不能|不会|不要|不喜欢|不爱|不想|不吃|不喝|不去|不用|没有|没去|没买|从未|并非|讨厌|拒绝|取消|放弃|禁止|\b(?:not|never|no|don't|doesn't|didn't|won't|can't|dislike|hate)\b)/gi;

/**
 * 极性/否定冲突检测（纯函数）：
 * 防止字符 bigram 相似度把「生日是 3 月 5 日」与「生日不是 3 月 5 日」这类相反事实误判为重复。
 */
export function hasPolarityConflict(left, right) {
  const countNeg = (s) => {
    const matches = String(s ?? '').match(POLARITY_NEGATION_RE);
    return matches ? matches.length : 0;
  };
  return (countNeg(left) % 2) !== (countNeg(right) % 2);
}

function findNearDuplicate(db, botId, text, peer = null, now = Date.now()) {
  const normalized = normalizeForCompare(text);
  // 近似去重严格限定在同一写入作用域且仅对比活跃（未归档/未过期）记忆
  const candidates = peer === null
    ? all(db,
      'SELECT id, text, tags, importance, subject_id FROM memories'
      + ' WHERE bot_id = ? AND peer IS NULL AND archived_at IS NULL AND (expires_at IS NULL OR expires_at > ?)'
      + ' ORDER BY updated_at DESC, id DESC LIMIT ?',
      botId, now, DEDUPE_SCAN_LIMIT)
    : all(db,
      'SELECT id, text, tags, importance, subject_id FROM memories'
      + ' WHERE bot_id = ? AND peer = ? AND archived_at IS NULL AND (expires_at IS NULL OR expires_at > ?)'
      + ' ORDER BY updated_at DESC, id DESC LIMIT ?',
      botId, peer, now, DEDUPE_SCAN_LIMIT);
  let best = null;
  let bestScore = 0;
  for (const row of candidates) {
    if (normalizeForCompare(row.text) === normalized) return row;
    if (hasPolarityConflict(row.text, text)) continue;
    const similarity = textSimilarity(row.text, text);
    if (similarity >= DEDUPE_THRESHOLD && similarity > bestScore) {
      best = row;
      bestScore = similarity;
    }
  }
  return best;
}

function normalizeForCompare(value) {
  return String(value ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(text) {
  const chars = Array.from(text);
  const grams = [];
  for (let i = 0; i + 1 < chars.length; i += 1) grams.push(chars[i] + chars[i + 1]);
  return grams;
}

/* ------------------------------ 内部工具 ------------------------------ */

/** 记忆文本归一化：去首尾空白 + 折叠内部空白（保留可读性）。 */
export function normalizeMemoryText(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

function requireBotId(value) {
  const botId = String(value ?? '').trim();
  if (!botId) throw new TypeError('memory store: botId 不能为空');
  return botId;
}

function normalizeKind(value) {
  const kind = value === undefined || value === null ? '' : String(value).trim();
  return kind || DEFAULT_MEMORY_KIND;
}

function toMemoryId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new TypeError('memory store: 无效的 id: ' + value);
  return id;
}

/** tags 统一存成 JSON 字符串数组（或 null）。 */
function normalizeTags(value) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return tagsToJson(value);
  const raw = String(value).trim();
  if (!raw) return null;
  if (raw.startsWith('[')) {
    try { return tagsToJson(JSON.parse(raw)); } catch { /* 当普通字符串处理 */ }
  }
  return tagsToJson(raw.split(/[,，\s]+/));
}

function tagsToJson(list) {
  const seen = new Set();
  for (const item of list) {
    const tag = String(item ?? '').trim();
    if (tag) seen.add(tag);
  }
  return seen.size ? JSON.stringify([...seen]) : null;
}

function mergeTagsJson(existingJson, newJson) {
  if (!newJson) return existingJson;
  const merged = new Set([...parseTagsArray(existingJson), ...parseTagsArray(newJson)]);
  return merged.size ? JSON.stringify([...merged]) : existingJson;
}

function parseTagsArray(tags) {
  if (!tags) return [];
  try {
    const parsed = JSON.parse(tags);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

/** 行 -> 对外对象：tags 反序列化为数组，时间转 number。 */
function mapMemoryRow(row) {
  return {
    id: Number(row.id),
    botId: row.botId,
    peer: row.peer === undefined ? null : row.peer,
    kind: row.kind,
    text: row.text,
    tags: parseTagsArray(row.tags),
    source: row.source === undefined ? null : row.source,
    subjectId: row.subjectId === undefined ? null : row.subjectId,
    scope: typeof row.scope === 'string' && row.scope !== '' ? row.scope : (row.peer === null ? 'bot' : 'peer'),
    importance: Number.isFinite(Number(row.importance)) ? Number(row.importance) : DEFAULT_IMPORTANCE,
    expiresAt: row.expiresAt === undefined || row.expiresAt === null ? null : Number(row.expiresAt),
    lastRecalledAt: row.lastRecalledAt === undefined || row.lastRecalledAt === null ? null : Number(row.lastRecalledAt),
    recallCount: Number.isFinite(Number(row.recallCount)) ? Number(row.recallCount) : 0,
    archivedAt: row.archivedAt === undefined || row.archivedAt === null ? null : Number(row.archivedAt),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function mapEpisodeRow(row) {
  return {
    id: Number(row.id),
    botId: row.botId,
    peer: row.peer,
    summary: row.summary,
    topics: parseTagsArray(row.topics),
    msgFromId: row.msgFromId === undefined || row.msgFromId === null ? null : Number(row.msgFromId),
    msgToId: row.msgToId === undefined || row.msgToId === null ? null : Number(row.msgToId),
    createdAt: Number(row.createdAt),
    expiresAt: row.expiresAt === undefined || row.expiresAt === null ? null : Number(row.expiresAt),
  };
}

function clampInt(value, fallback, max) {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(num, max);
}

function isFtsSyntaxError(err) {
  const message = String((err && err.message) || err || '');
  return /fts5|syntax|matcher|unterminated/i.test(message);
}
