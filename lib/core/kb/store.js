import { dataMode, ownerPeer, knowledgeScope } from '../data-scope.js';
/**
 * core/kb/store —— 知识库存储与检索（SQLite + FTS5 trigram）。
 *
 * 职责：
 * - createKbStore({db}) 工厂：复用 lib/core/db.js 的 openDb/withTx，不另建连接、不碰 FTS 索引表；
 * - ingest：按 (bot_id, owner_peer, source) 幂等；内容 hash 未变时直接返回
 *   changed:false，变化时在事务内替换该文档的全部 chunks（FTS 由 migrations.js 的触发器同步）；
 * - search({botId, query, limit})：按 bot 隔离。query < 3 字符时 trigram 无法命中，必须回退
 *   LIKE 并标注 mode:'like'；否则走 bm25 排序并标注 mode:'fts'（docs/DESIGN-v2.md §2 硬契约）。
 *   FTS 多列索引 (title, text)，title 列 bm25 权重更高（标题命中排前）；LIKE 回退同时匹配
 *   title 与 text。score 统一归一化到 [0,1]（fts 在结果集内对 -bm25 做 min-max，单条给 1；
 *   like 保持位置分），rawRank 保留原始相关度便于调试。
 *   返回 { chunkId, docId, text, title, score, rawRank, mode, snippet, titleHit }；
 * - listDocs/getDoc/removeDoc：控制台管理面使用。
 */
import { createHash } from 'node:crypto';
import { all, get, run, withTx } from '../db.js';
import { chunkMarkdown } from './chunk.js';
import {
  FTS_MIN_CHARS,
  MODE_FTS,
  MODE_LIKE,
  buildSnippet,
  findMatchIndex,
  ftsPhrase,
  likePattern,
  likeScore,
  normalizeQuery,
  normalizeRelevance,
  shouldFallbackLike,
} from './text-search.js';

export { FTS_MIN_CHARS, MODE_FTS, MODE_LIKE };

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
/** LIKE 回退时先取回的候选数（按命中位置再排序截断）。 */
const LIKE_SCAN_LIMIT = 200;
/** FTS5 bm25 列权重：kb_chunks_fts(title, text)，标题权重远高于正文，让标题命中排前。 */
const TITLE_WEIGHT = 8.0;
const TEXT_WEIGHT = 1.0;
/** 标题命中 snippet 的来源标注（正文未命中时用标题作为片段）。 */
const TITLE_SNIPPET_PREFIX = '【标题】';

const DOC_COLUMNS = `
  d.id,
  d.bot_id AS botId,
  d.source,
  d.title,
  d.hash,
  d.meta,
  d.kind,
  d.confidence,
  d.authority,
  d.pinned,
  d.recall_count AS recallCount,
  d.last_recalled_at AS lastRecalledAt,
  d.stale_at AS staleAt,
  d.stale_reason AS staleReason,
  d.created_at AS createdAt,
  d.updated_at AS updatedAt,
  (SELECT COUNT(*) FROM kb_chunks c WHERE c.doc_id = d.id) AS chunkCount
`;

/** 召回计数的写库节流：同一文档 1 小时内只刷新一次，避免每次检索都写库。 */
const RECALL_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

/**
 * 创建知识库 store。
 * @param {{ db: import('node:sqlite').DatabaseSync }} options
 */
export function createKbStore({ db } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('createKbStore: 需要由 lib/core/db.js 的 openDb() 打开的 db');
  }
  return {
    requiresPeer: botId => dataMode(db,botId)==='strict',
    hygienePeers: botId => dataMode(db, botId) === 'strict'
      ? all(db, "SELECT DISTINCT owner_peer FROM kb_docs WHERE bot_id=? AND owner_peer!=''", botId).map(r => r.owner_peer)
      : [undefined],
    ingest: (input = {}) => withTx(db, () => ingest(db, input)),
    search: (input = {}) => search(db, input),
    listDocs: (input = {}) => listDocs(db, input),
    count: (input = {}) => countDocs(db, input),
    countArchived: (input = {}) => countArchived(db, input),
    getDoc: (input = {}) => getDoc(db, input),
    removeDoc: (input = {}) => withTx(db, () => removeDoc(db, input)),
    updateDocMeta: (input = {}) => withTx(db, () => updateDocMeta(db, input)),
    listPinned: (input = {}) => listPinned(db, input),
    purgeArchived: (input = {}) => purgeArchived(db, input),
  };
}

/** 归档文档数（控制台「待清理」提示用）。 */
function countArchived(db, { botId, peerScope } = {}) {
  const owner = requireBotId(botId);
  const scope = knowledgeScope(db, owner, peerScope);
  const row = get(db, `SELECT COUNT(*) AS count FROM kb_docs d WHERE bot_id = ? AND stale_at IS NOT NULL AND ${scope.sql}`, owner, ...scope.params);
  return Number(row && row.count ? row.count : 0);
}

/**
 * 修改文档治理元数据（分类 / 置信度 / 权威 / 保护位 / 归档 / 恢复）。
 * @returns {{ updated: boolean, doc: object|null }}
 */
function updateDocMeta(db, { botId, peerScope, id, patch = {} } = {}) {
  const owner = requireBotId(botId);
  const scope = knowledgeScope(db, owner, peerScope, true);
  const docId = Number(id);
  if (!Number.isFinite(docId) || docId <= 0) throw new TypeError('kb store: docId 非法');
  const existing = get(db, `SELECT id, meta FROM kb_docs d WHERE id = ? AND bot_id = ? AND ${scope.sql}`, docId, owner, ...scope.params);
  if (!existing) return { updated: false, doc: null };
  const sets = [];
  const params = [];
  const kind = normalizeKind(patch.kind);
  if (kind) { sets.push('kind = ?'); params.push(kind); }
  const confidence = normalizeConfidence(patch.confidence);
  if (confidence !== null) { sets.push('confidence = ?'); params.push(confidence); }
  const authority = normalizeAuthority(patch.authority);
  if (authority) { sets.push('authority = ?'); params.push(authority); }
  if (patch.pinned !== undefined) { sets.push('pinned = ?'); params.push(patch.pinned ? 1 : 0); }
  if (patch.stale === true) { sets.push('stale_at = ?'); params.push(Number(patch.staleAt) || Date.now()); }
  if (patch.stale === false) { sets.push('stale_at = NULL'); sets.push('stale_reason = NULL'); }
  if (patch.staleReason !== undefined) { sets.push('stale_reason = ?'); params.push(patch.staleReason === null ? null : String(patch.staleReason)); }
  if (patch.sourceUrl !== undefined || patch.fetchedAt !== undefined) {
    const prevMeta = parseMeta(existing.meta);
    const nextMeta = { ...(prevMeta && typeof prevMeta === 'object' && !Array.isArray(prevMeta) ? prevMeta : {}) };
    if (patch.sourceUrl !== undefined) nextMeta.sourceUrl = String(patch.sourceUrl || '');
    if (patch.fetchedAt !== undefined) nextMeta.fetchedAt = String(patch.fetchedAt || '');
    sets.push('meta = ?');
    params.push(normalizeMeta(nextMeta));
  }
  if (sets.length === 0) return { updated: false, doc: getDoc(db, { botId: owner, peerScope, docId }) };
  sets.push('updated_at = ?');
  params.push(Date.now());
  run(db, 'UPDATE kb_docs SET ' + sets.join(', ') + ' WHERE id = ? AND bot_id = ?', ...params, docId, owner);
  return { updated: true, doc: getDoc(db, { botId: owner, peerScope, docId }) };
}

/**
 * 常驻知识（pinned / rule）：每轮注入的小块文本，按字符预算截断。
 * 排序：rule 优先，然后置信度降序、更新时间降序。
 */
function listPinned(db, { botId, peerScope, limit = 8, maxChars = 240 } = {}) {
  const owner = requireBotId(botId);
  const scope = knowledgeScope(db, owner, peerScope);
  const size = Math.min(20, Math.max(1, Math.floor(Number(limit) || 8)));
  const rows = all(db, `SELECT ${DOC_COLUMNS} FROM kb_docs d
    WHERE d.bot_id = ? AND ${scope.sql} AND d.stale_at IS NULL AND (d.pinned = 1 OR d.kind = 'rule')
    ORDER BY CASE d.kind WHEN 'rule' THEN 0 WHEN 'meme' THEN 1 ELSE 2 END, d.confidence DESC, d.updated_at DESC
    LIMIT ?`, owner, ...scope.params, size);
  const budget = Math.max(40, Math.floor(Number(maxChars) || 240));
  const lines = [];
  const kindLabel = (kind) => (kind === 'rule' ? '规则' : kind === 'meme' ? '梗' : kind === 'lookup' ? '资料' : '知识');
  for (const row of rows) {
    const title = String(row.title || row.source || '').trim();
    if (title === '') continue;
    const line = '- [' + kindLabel(row.kind) + '] ' + title;
    if (Array.from(lines.join('\n')).length + Array.from(line).length > budget) break;
    lines.push(line);
  }
  if (lines.length === 0) return { text: '', count: 0, ids: [] };
  const text = '【常驻知识】\n' + lines.join('\n');
  return { text, count: lines.length, ids: rows.slice(0, lines.length).map((row) => Number(row.id)) };
}

/** 物理删除归档超过 TTL 的文档（chunks 一起删，FTS 由触发器同步）。 */
function purgeArchived(db, { botId, peerScope, before } = {}) {
  const owner = requireBotId(botId);
  const scope = knowledgeScope(db, owner, peerScope, true);
  if (!peerScope && dataMode(db, owner) === 'strict') return { purged: 0 };
  const threshold = Number(before);
  if (!Number.isFinite(threshold) || threshold <= 0) return { purged: 0 };
  const rows = all(db, `SELECT id FROM kb_docs d WHERE bot_id = ? AND stale_at IS NOT NULL AND stale_at < ? AND ${scope.sql}`, owner, threshold, ...scope.params);
  let purged = 0;
  for (const row of rows) {
    try {
      const result = withTx(db, () => removeDoc(db, { botId: owner, peerScope, docId: Number(row.id) }));
      if (result.removed) purged += 1;
    } catch { /* 单篇失败不影响其它 */ }
  }
  return { purged };
}

/* ------------------------------ 写入 ------------------------------ */

/**
 * 幂等入库：同一 bot 下同一 source 只保留一份文档；内容 hash 变化才替换 chunks。
 * @returns {{ doc: object|null, docId: number, chunks: number, changed: boolean }}
 */
function ingest(db, input = {}) {
  const botId = requireBotId(input.botId);
  const text = input.text === undefined || input.text === null ? '' : String(input.text);
  const providedTitle = input.title === undefined || input.title === null ? '' : String(input.title).trim();
  const providedSource = input.source === undefined || input.source === null ? '' : String(input.source).trim();
  const hash = hashDoc(providedTitle, text);
  // source 是幂等键：调用方没给时退化为 title，再退化为内容 hash 派生的 inline 标识。
  // 这样 POST /api/kb/ingest 不传 source 时，同样内容重复提交仍然幂等，不会每次新建文档。
  const source = providedSource || providedTitle || 'inline:' + hash.slice(0, 16);
  const title = providedTitle || source;

  const peer = ownerPeer(db, botId, input.peerScope);
  const existing = get(db,
    'SELECT id, hash, kind, confidence, authority, pinned, meta FROM kb_docs WHERE bot_id = ? AND source = ? AND owner_peer = ?',
    botId, source, peer);
  if (existing && get(db, 'SELECT 1 FROM knowledge_shares WHERE doc_id=?', existing.id)) throw new Error('请先撤下共享知识再修改');
  // 分类 / 置信度 / 权威 / 保护位（2026-11-16）：未显式给出时沿用旧值，新文档按 kind+authority 推默认值。
  const kind = normalizeKind(input.kind) || (existing && existing.kind) || null;
  const authority = normalizeAuthority(input.authority) || (existing && existing.authority) || 'model';
  const pinned = input.pinned === undefined || input.pinned === null
    ? (existing ? Number(existing.pinned) === 1 : kind === 'rule')
    : Boolean(input.pinned);
  const confidence = normalizeConfidence(input.confidence)
    ?? (existing && existing.confidence !== null && existing.confidence !== undefined
      ? Number(existing.confidence)
      : defaultConfidence({ kind, authority }));
  const prevMeta = parseMeta(existing && existing.meta);
  const metaPatch = {};
  if (input.sourceUrl !== undefined) metaPatch.sourceUrl = String(input.sourceUrl || '');
  if (input.fetchedAt !== undefined) metaPatch.fetchedAt = String(input.fetchedAt || '');
  const meta = normalizeMeta(Object.keys(metaPatch).length > 0
    ? { ...(prevMeta && typeof prevMeta === 'object' && !Array.isArray(prevMeta) ? prevMeta : {}), ...metaPatch }
    : (input.meta !== undefined ? input.meta : prevMeta));

  const metaChanged = Boolean(existing) && (
    kind !== (existing.kind || null)
    || authority !== (existing.authority || null)
    || pinned !== (Number(existing.pinned) === 1)
    || confidence !== (existing.confidence === null || existing.confidence === undefined ? null : Number(existing.confidence))
    || JSON.stringify(parseMeta(existing.meta)) !== JSON.stringify(parseMeta(meta))
  );
  if (existing && existing.hash === hash) {
    if (metaChanged) {
      run(db,
        'UPDATE kb_docs SET kind = ?, confidence = ?, authority = ?, pinned = ?, meta = ?, updated_at = ? WHERE id = ?',
        kind, confidence, authority, pinned ? 1 : 0, meta, Date.now(), existing.id);
    }
    const counted = get(db, 'SELECT COUNT(*) AS count FROM kb_chunks WHERE doc_id = ?', existing.id);
    const docId = Number(existing.id);
    return { doc: getDoc(db, { botId, docId, peerScope: input.peerScope }), docId, chunks: Number(counted.count), changed: false };
  }

  // 只有真正要写库时才分块，幂等重入不做无谓计算
  const pieces = chunkMarkdown(text, {
    maxChars: input.maxChars === undefined ? undefined : input.maxChars,
    overlap: input.overlap === undefined ? undefined : input.overlap,
  }).map((chunk) => chunk.text);

  const now = Date.now();
  let id;
  if (existing) {
    id = Number(existing.id);
    run(db, 'DELETE FROM kb_chunks WHERE doc_id = ?', id);
    run(db, 'UPDATE kb_docs SET title = ?, hash = ?, meta = ?, kind = ?, confidence = ?, authority = ?, pinned = ?, updated_at = ? WHERE id = ?',
      title, hash, meta, kind, confidence, authority, pinned ? 1 : 0, now, id);
  } else {
    const info = run(db,
      'INSERT INTO kb_docs(bot_id, source, title, hash, meta, kind, confidence, authority, pinned, created_at, updated_at, owner_peer) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      botId, source, title, hash, meta, kind, confidence, authority, pinned ? 1 : 0, now, now, peer);
    id = Number(info.lastInsertRowid);
  }
  // chunk.title 冗余存文档标题：FTS5 多列索引 (title, text) 让标题词也能命中，
  // 升级迁移 v4 里对存量 chunks 按 kb_docs.title 做了同样回填。
  const insertChunk = db.prepare('INSERT INTO kb_chunks(doc_id, ord, text, title) VALUES(?, ?, ?, ?)');
  for (let ord = 0; ord < pieces.length; ord += 1) insertChunk.run(id, ord, pieces[ord], title);
  const docId = id;

  return { doc: getDoc(db, { botId, docId, peerScope: input.peerScope }), docId, chunks: pieces.length, changed: true };
}

/**
 * 删除文档及其 chunks。选择器：{ botId, source } 或 { botId, docId }。
 * @returns {{ removed: boolean, docId: number|null, chunks: number }}
 */
function removeDoc(db, selector = {}) {
  const botId = requireBotId(selector.botId);
  const scope = knowledgeScope(db, selector.botId, selector.peerScope, true);
  const targetId = selector.docId === undefined ? selector.id : selector.docId;
  let row;
  if (targetId !== undefined && targetId !== null) {
    row = get(db, `SELECT id FROM kb_docs d WHERE id = ? AND bot_id = ? AND ${scope.sql}`, Number(targetId), botId, ...scope.params);
  } else {
    const source = requireSource(selector.source);
    row = get(db, `SELECT id FROM kb_docs d WHERE bot_id = ? AND source = ? AND ${scope.sql}`, botId, source, ...scope.params);
  }
  if (!row) return { removed: false, docId: null, chunks: 0 };

  const docId = Number(row.id);
  const counted = get(db, 'SELECT COUNT(*) AS count FROM kb_chunks WHERE doc_id = ?', docId);
  // 显式删除分块，同步触发 FTS 清理。
  run(db, 'DELETE FROM kb_chunks WHERE doc_id = ?', docId);
  run(db, 'DELETE FROM kb_docs WHERE id = ?', docId);
  return { removed: true, docId, chunks: Number(counted.count) };
}

/* ------------------------------ 查询 ------------------------------ */

/**
 * 检索知识库。
 * @param {{ botId: string, query: string, limit?: number }} input
 * @returns {{ chunkId: number, docId: number, text: string, title: string,
 *             score: number, mode: 'fts'|'like', snippet: string }[]}
 */
function search(db, { botId, peerScope, readOnly = false, query, limit = DEFAULT_SEARCH_LIMIT } = {}) {
  const owner = requireBotId(botId);
  const scope = knowledgeScope(db, owner, peerScope);
  const keyword = normalizeQuery(query);
  if (!keyword) return [];
  const size = clampInt(limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
  let results;
  // 硬契约：trigram 最小 3 字符，<3 回退 LIKE
  if (shouldFallbackLike(keyword)) results = likeSearch(db, owner, keyword, size, scope);
  else {
    try {
      results = ftsSearch(db, owner, keyword, size, scope);
    } catch (err) {
      // 极端输入（纯标点等）可能让 FTS5 解析失败，退化成 LIKE 而不是把错误抛给调用方
      if (isFtsSyntaxError(err)) results = likeSearch(db, owner, keyword, size, scope);
      else throw err;
    }
  }
  // 召回统计（治理用）：命中过即记一次，节流到 1 小时；归档文档不参与检索也不会被记。
  if (!readOnly) touchRecall(db, results.map((row) => row.docId), scope);
  return results;
}

/** 召回计数：同一文档 1 小时内只写一次库（检索很频繁，别把库写热）。 */
function touchRecall(db, docIds, scope) {
  const ids = [...new Set((Array.isArray(docIds) ? docIds : []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))];
  if (ids.length === 0) return;
  const now = Date.now();
  for (const id of ids) {
    try {
      run(db, `UPDATE kb_docs AS d SET recall_count = recall_count + 1, last_recalled_at = ?
        WHERE id = ? AND (last_recalled_at IS NULL OR last_recalled_at < ?) AND ${scope.sql}`,
        now, id, now - RECALL_TOUCH_INTERVAL_MS, ...scope.params);
    } catch { /* 统计失败不影响检索 */ }
  }
}

/** 文档列表（控制台）。 */
function listDocs(db, { botId, peerScope, forHygiene = false, limit = DEFAULT_LIST_LIMIT, offset = 0, includeArchived = false, archivedOnly = false, kind = '' } = {}) {
  const owner = requireBotId(botId);
  if (forHygiene && !peerScope && dataMode(db, owner) === 'strict') return [];
  const scope = knowledgeScope(db, owner, peerScope, forHygiene);
  const size = clampInt(limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
  const skip = Math.max(0, Math.floor(Number(offset) || 0));
  const where = ['d.bot_id = ?', scope.sql];
  const params = [owner, ...scope.params];
  if (archivedOnly) where.push('d.stale_at IS NOT NULL');
  else if (!includeArchived) where.push('d.stale_at IS NULL');
  const wantedKind = normalizeKind(kind);
  if (wantedKind) { where.push('d.kind = ?'); params.push(wantedKind); }
  const rows = all(db, `SELECT ${DOC_COLUMNS} FROM kb_docs d
    WHERE ${where.join(' AND ')} ORDER BY d.updated_at DESC, d.id DESC LIMIT ? OFFSET ?`, ...params, size, skip);
  return rows.map(mapDocRow);
}

/** 文档总数（控制台/工具列名单时给"共 N 篇"）。 */
function countDocs(db, { botId, peerScope } = {}) {
  const owner = requireBotId(botId);
  const scope = knowledgeScope(db, owner, peerScope);
  const row = get(db, `SELECT COUNT(*) AS count FROM kb_docs d WHERE bot_id = ? AND ${scope.sql}`, owner, ...scope.params);
  return Number(row && row.count ? row.count : 0);
}

/** 单文档详情：按 docId（或 id）或 source 查。 */
function getDoc(db, selector = {}) {
  const owner = requireBotId(selector.botId);
  const scope = knowledgeScope(db, owner, selector.peerScope);
  const targetId = selector.docId === undefined ? selector.id : selector.docId;
  let row;
  if (targetId !== undefined && targetId !== null) {
    row = get(db, `SELECT ${DOC_COLUMNS} FROM kb_docs d WHERE d.id = ? AND d.bot_id = ? AND ${scope.sql}`, Number(targetId), owner, ...scope.params);
  } else if (selector.source !== undefined && selector.source !== null && String(selector.source).trim()) {
    row = get(db, `SELECT ${DOC_COLUMNS} FROM kb_docs d WHERE d.source = ? AND d.bot_id = ? AND ${scope.sql} ORDER BY d.owner_peer='',d.id LIMIT 1`, String(selector.source).trim(), owner, ...scope.params);
  } else {
    return null;
  }
  return row ? mapDocRow(row) : null;
}

/* ------------------------------ 内部：两种检索模式 ------------------------------ */

function ftsSearch(db, botId, keyword, limit, scope) {
  // CROSS JOIN 是性能关键：普通 JOIN 时 SQLite 可能先用 bot 索引驱动 kb_docs，
  // 再对每个 chunk 逐行执行 MATCH（10k chunks 实测 200ms+）；CROSS JOIN 强制 FTS 索引先行，
  // 先得到命中 rowid 再按主键回表，10k 条下选择性查询可到 <1ms。
  const rows = all(db, `SELECT c.id AS chunkId, c.doc_id AS docId, c.text AS text,
      c.title AS chunkTitle, d.title AS title,
      bm25(kb_chunks_fts, ${TITLE_WEIGHT}, ${TEXT_WEIGHT}) AS rank
    FROM kb_chunks_fts
    CROSS JOIN kb_chunks c ON c.id = kb_chunks_fts.rowid
    JOIN kb_docs d ON d.id = c.doc_id
    WHERE kb_chunks_fts MATCH ? AND d.bot_id = ? AND ${scope.sql} AND d.stale_at IS NULL
    ORDER BY rank
    LIMIT ?`, ftsPhrase(keyword), botId, ...scope.params, limit);
  // MATCH 默认跨所有列（title/text）；bm25 返回“越小越相关”，取反为 rawRank 后在结果集内 min-max 归一
  const hits = rows.map((row) => buildSearchHit({
    chunkId: row.chunkId,
    docId: row.docId,
    text: row.text,
    title: row.title,
    chunkTitle: row.chunkTitle,
    keyword,
    rawRank: -Number(row.rank || 0),
    mode: MODE_FTS,
  }));
  return normalizeRelevance(hits);
}

function likeSearch(db, botId, keyword, limit, scope) {
  // ESCAPE '\\' 在 SQL 里是一个反斜杠，与 text-search.js 的 escapeLike 配套。
  // 回退模式下同时匹配 chunk 标题与正文；标题命中给满分 1，排在正文命中之前。
  const rows = all(db, `SELECT c.id AS chunkId, c.doc_id AS docId, c.text AS text,
      c.title AS chunkTitle, d.title AS title
    FROM kb_chunks c
    JOIN kb_docs d ON d.id = c.doc_id
    WHERE d.bot_id = ? AND ${scope.sql} AND d.stale_at IS NULL AND (c.title LIKE ? ESCAPE '\\' OR c.text LIKE ? ESCAPE '\\')
    LIMIT ?`, botId, ...scope.params, likePattern(keyword), likePattern(keyword), LIKE_SCAN_LIMIT);
  return rows
    .map((row) => {
      const titleMatched = findMatchIndex(row.chunkTitle, keyword) >= 0 || findMatchIndex(row.title, keyword) >= 0;
      const matchedField = titleMatched ? (row.chunkTitle || row.title) : row.text;
      const rawRank = likeScore(matchedField, keyword);
      return buildSearchHit({
        chunkId: row.chunkId,
        docId: row.docId,
        text: row.text,
        title: row.title,
        chunkTitle: row.chunkTitle,
        keyword,
        rawRank,
        // 标题命中给 1，正文命中封顶 0.99，保证 LIKE 回退时标题命中始终排在正文命中之前
        score: titleMatched ? 1 : Math.min(0.99, rawRank),
        mode: MODE_LIKE,
      });
    })
    .sort((a, b) => b.score - a.score || b.rawRank - a.rawRank || a.chunkId - b.chunkId)
    .slice(0, limit);
}

/**
 * 组装一条检索命中：判断 title/text 命中，生成 snippet（标题单独命中时用标题并标注来源），
 * 统一字段（chunkId/docId/text/title/score/rawRank/mode/snippet/titleHit）。
 */
function buildSearchHit({ chunkId, docId, text, title, chunkTitle, keyword, rawRank, mode, score }) {
  const titleHit = findMatchIndex(chunkTitle, keyword) >= 0 || findMatchIndex(title, keyword) >= 0;
  const textHit = findMatchIndex(text, keyword) >= 0;
  const titleSnippet = TITLE_SNIPPET_PREFIX + String(chunkTitle || title || '').trim();
  const snippet = titleHit && !textHit
    ? titleSnippet
    : (buildSnippet(text, keyword) || (titleHit ? titleSnippet : ''));
  const rank = Number(rawRank) || 0;
  return {
    chunkId: Number(chunkId),
    docId: Number(docId),
    text: String(text ?? ''),
    title: title === undefined ? null : title,
    score: score === undefined ? rank : Number(score),
    rawRank: rank,
    mode,
    snippet,
    titleHit,
  };
}

/* ------------------------------ 内部工具 ------------------------------ */

function hashDoc(title, text) {
  return createHash('sha256').update(title).update('\u0000').update(text).digest('hex');
}

function requireBotId(value) {
  const botId = String(value ?? '').trim();
  if (!botId) throw new TypeError('kb store: botId 不能为空');
  return botId;
}

function requireSource(value) {
  const source = String(value ?? '').trim();
  if (!source) throw new TypeError('kb store: source 不能为空');
  return source;
}

/** 知识分类：梗 / 事实 / 查证 / 群规 / 其他（null = 历史未分类，清理策略不碰）。 */
export const KB_KINDS = Object.freeze(['meme', 'fact', 'lookup', 'rule', 'other']);
export const KB_AUTHORITIES = Object.freeze(['admin', 'member', 'model', 'external']);

export function normalizeKind(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return KB_KINDS.includes(text) ? text : null;
}

export function normalizeAuthority(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return KB_AUTHORITIES.includes(text) ? text : null;
}

export function normalizeConfidence(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num)) return null;
  return Math.min(100, Math.max(0, num));
}

/** 初始置信度：来源越权威越高；rule/member 默认高置信并 pinned。 */
export function defaultConfidence({ kind = null, authority = 'model' } = {}) {
  if (authority === 'admin') return 95;
  if (authority === 'member') return kind === 'rule' || kind === 'meme' ? 88 : 80;
  if (authority === 'external') return 70;
  if (kind === 'rule') return 80;
  if (kind === 'lookup') return 55;
  return 50;
}

function normalizeMeta(meta) {
  if (meta === undefined || meta === null) return null;
  return typeof meta === 'string' ? meta : JSON.stringify(meta);
}

function parseMeta(meta) {
  if (meta === undefined || meta === null || meta === '') return null;
  try { return JSON.parse(meta); } catch { return meta; }
}

function mapDocRow(row) {
  return {
    id: Number(row.id),
    botId: row.botId,
    source: row.source,
    title: row.title,
    hash: row.hash,
    meta: parseMeta(row.meta),
    kind: row.kind ?? null,
    confidence: row.confidence === null || row.confidence === undefined ? null : Number(row.confidence),
    authority: row.authority ?? null,
    pinned: Number(row.pinned) === 1,
    recallCount: Number(row.recallCount) || 0,
    lastRecalledAt: row.lastRecalledAt === null || row.lastRecalledAt === undefined ? null : Number(row.lastRecalledAt),
    staleAt: row.staleAt === null || row.staleAt === undefined ? null : Number(row.staleAt),
    staleReason: row.staleReason ?? null,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    chunkCount: Number(row.chunkCount),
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
