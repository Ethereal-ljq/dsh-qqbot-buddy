/**
 * core/messages/store —— 消息流水（L0）的写入 / 检索 / 清理。
 *
 * 为什么需要：
 *   SDK 的 historyBuffer 只把最近 20 条放在内存里，进程一重启就没了，模型也看不到
 *   更早的对话。记忆提炼器同样拿不到足够素材（实测 auto-collect 长期 0 入库）。
 *   这里把每条消息落 SQLite，作为「原始层」：
 *     L0 messages  ← 本模块（原始流水，默认保留 14 天）
 *     L1 memories  ← 从 L0 提炼出的稳定事实
 *
 * 设计：
 * - (bot_id, peer, message_id) 唯一：QQ 会重推事件，重复写入必须幂等（INSERT OR IGNORE）；
 * - peer 与 memories.peer 同构（'group:xxx' / 'c2c:xxx'），便于按会话检索；
 * - 全文检索复用 kb/text-search.js 的约定：<3 字符走 LIKE，≥3 字符走 FTS5 trigram；
 * - 只存文本，不存附件二进制（附件在 media 目录，由 media-cleaner 单独管）。
 */
import { all, get, run } from '../db.js';
import {
  FTS_MIN_CHARS,
  MODE_FTS,
  MODE_LIKE,
  buildSnippet,
  charLength,
  ftsPhrase,
  likePattern,
  normalizeQuery,
  shouldFallbackLike,
} from '../kb/text-search.js';

export { FTS_MIN_CHARS, MODE_FTS, MODE_LIKE };

/** 单条消息内容上限（码点）：防止超长转发把库撑爆。 */
export const MAX_CONTENT_CHARS = 8000;
/** 默认保留天数：两周。 */
export const DEFAULT_RETAIN_DAYS = 14;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 200;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 500;
const LIKE_SCAN_LIMIT = 500;

/** 行 -> 实体 的列清单（无表别名，单表查询用）。 */
const MESSAGE_COLUMNS = `
  id,
  bot_id AS botId,
  peer,
  scope,
  sender_id AS senderId,
  sender_name AS senderName,
  role,
  content,
  msg_type AS msgType,
  message_id AS messageId,
  created_at AS createdAt
`;

/** 同上，但带 m. 表别名（JOIN FTS 时用）。 */
const MESSAGE_COLUMNS_M = `
  m.id AS id,
  m.bot_id AS botId,
  m.peer AS peer,
  m.scope AS scope,
  m.sender_id AS senderId,
  m.sender_name AS senderName,
  m.role AS role,
  m.content AS content,
  m.msg_type AS msgType,
  m.message_id AS messageId,
  m.created_at AS createdAt
`;

function clampInt(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function requireBotId(botId) {
  const value = String(botId ?? '').trim();
  if (value === '') throw new TypeError('messages store: botId 不能为空');
  return value;
}

function clipContent(value) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text === '') return '';
  const chars = Array.from(text);
  return chars.length <= MAX_CONTENT_CHARS ? text : chars.slice(0, MAX_CONTENT_CHARS).join('');
}

/**
 * 剥离单条消息 content 中嵌套的 `[Chat history begins]...[Chat history ends]\n[Current message]\n` 包装块。
 * 保留 `[Current message]` 后的本条正文；若剥离后为空则回退原文本，避免抹空历史缓冲消息。
 */
export function stripNestedHistoryWrapper(content) {
  const raw = typeof content === 'string' ? content : String(content ?? '');
  if (!raw.includes('[Chat history begins]')) return raw;
  const cleaned = raw
    .replace(/\[Chat history begins\][\s\S]*?\[Chat history ends\]\s*(?:\[Current message\]\s*)?/g, '')
    .trim();
  return cleaned !== '' ? cleaned : raw;
}

function formatMessageLine(row, resolveSender) {
  const body = stripNestedHistoryWrapper(row.content);
  if (row.role === 'assistant') return '助手: ' + body;
  let who = '';
  if (typeof resolveSender === 'function') {
    try { who = String(resolveSender(row) ?? '').trim(); } catch { who = ''; }
  }
  if (who === '') who = row.senderName !== '' ? row.senderName : (row.senderId || '').slice(0, 8);
  return (who !== '' ? who + ': ' : '') + body;
}

function mapRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    botId: row.botId,
    peer: row.peer,
    scope: row.scope,
    senderId: row.senderId,
    senderName: row.senderName,
    role: row.role,
    content: row.content,
    msgType: Number(row.msgType) || 0,
    messageId: row.messageId,
    createdAt: Number(row.createdAt) || 0,
  };
}

/**
 * 创建消息流水 store。
 * @param {{db: import('node:sqlite').DatabaseSync, now?: () => number}} options
 */
export function createMessagesStore({ db, now = Date.now } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('createMessagesStore: 需要由 lib/core/db.js 的 openDb() 打开的 db');
  }
  const clock = typeof now === 'function' ? now : Date.now;

  /**
   * 写入一条消息（幂等）。
   * @returns {{id:number, created:boolean}}
   */
  function save(input = {}) {
    const botId = requireBotId(input.botId);
    const messageId = String(input.messageId ?? '').trim();
    const peer = String(input.peer ?? '').trim();
    if (peer === '') throw new TypeError('messages store: peer 不能为空');
    const content = clipContent(input.content);
    const stamp = Number(input.createdAt) > 0 ? Number(input.createdAt) : clock();

    // messageId 为空时无法幂等去重（部分事件没有 id），退化成普通插入
    if (messageId === '') {
      const info = run(db,
        'INSERT INTO messages(bot_id, peer, scope, sender_id, sender_name, role, content, msg_type, message_id, created_at)'
        + ' VALUES(?,?,?,?,?,?,?,?,?,?)',
        botId, peer, String(input.scope ?? ''), String(input.senderId ?? ''),
        String(input.senderName ?? ''), String(input.role ?? 'user'), content,
        Number(input.msgType) || 0, '', stamp);
      return { id: Number(info.lastInsertRowid), created: true };
    }

    const existing = get(db, 'SELECT id FROM messages WHERE bot_id = ? AND peer = ? AND message_id = ?', botId, peer, messageId);
    if (existing) return { id: Number(existing.id), created: false };
    const info = run(db,
      'INSERT INTO messages(bot_id, peer, scope, sender_id, sender_name, role, content, msg_type, message_id, created_at)'
      + ' VALUES(?,?,?,?,?,?,?,?,?,?)',
      botId, peer, String(input.scope ?? ''), String(input.senderId ?? ''),
      String(input.senderName ?? ''), String(input.role ?? 'user'), content,
      Number(input.msgType) || 0, messageId, stamp);
    return { id: Number(info.lastInsertRowid), created: true };
  }

  /**
   * 检索消息。
   * @param {object} input
   * @param {string} input.botId
   * @param {string} [input.peer] 限定会话；空=跨会话
   * @param {string} [input.query] 关键词；空=按时间倒序列出
   * @param {string} [input.senderId] 限定发言人
   * @param {number} [input.limit]
   * @param {number} [input.since] 起始时间戳（含）
   * @returns {Array<object>}
   */
  function search(input = {}) {
    const botId = requireBotId(input.botId);
    const peer = String(input.peer ?? '').trim();
    const senderId = String(input.senderId ?? '').trim();
    const limit = clampInt(input.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
    const since = Number(input.since) > 0 ? Number(input.since) : 0;
    const keyword = normalizeQuery(input.query);

    const filters = ['m.bot_id = ?'];
    const params = [botId];
    if (peer !== '') { filters.push('m.peer = ?'); params.push(peer); }
    if (senderId !== '') { filters.push('m.sender_id = ?'); params.push(senderId); }
    if (since > 0) { filters.push('m.created_at >= ?'); params.push(since); }
    const where = filters.join(' AND ');

    if (keyword === '') {
      return all(db,
        'SELECT ' + MESSAGE_COLUMNS_M + ' FROM messages m WHERE ' + where + ' ORDER BY m.created_at DESC LIMIT ?',
        ...params, limit).map(mapRow);
    }

    // <3 字符：trigram FTS 无法命中，退回 LIKE
    if (shouldFallbackLike(keyword)) {
      const rows = all(db,
        'SELECT ' + MESSAGE_COLUMNS_M
        + ' FROM messages m WHERE ' + where + " AND m.content LIKE ? ESCAPE '\\'"
        + ' ORDER BY m.created_at DESC LIMIT ?',
        ...params, likePattern(keyword), Math.min(limit, LIKE_SCAN_LIMIT)).map(mapRow);
      return rows.map((row) => ({ ...row, mode: MODE_LIKE, snippet: buildSnippet(row.content, keyword) }));
    }

    // ≥3 字符：FTS5 trigram + bm25
    const ftsRows = all(db,
      'SELECT ' + MESSAGE_COLUMNS_M
      + ', bm25(messages_fts) AS rank'
      + ' FROM messages m JOIN messages_fts ON messages_fts.rowid = m.id'
      + ' WHERE ' + where + ' AND messages_fts MATCH ?'
      + ' ORDER BY rank LIMIT ?',
      ...params, ftsPhrase(keyword), limit).map(mapRow);
    if (ftsRows.length > 0) {
      return ftsRows.map((row) => {
        const { rank, ...rest } = row;
        return { ...rest, mode: MODE_FTS, snippet: buildSnippet(rest.content, keyword) };
      });
    }
    // FTS 有结果集为空时也兜一层 LIKE（分词不匹配但字面存在）
    const rows = all(db,
      'SELECT ' + MESSAGE_COLUMNS_M
      + ' FROM messages m WHERE ' + where + " AND m.content LIKE ? ESCAPE '\\'"
      + ' ORDER BY m.created_at DESC LIMIT ?',
      ...params, likePattern(keyword), limit).map(mapRow);
    return rows.map((row) => ({ ...row, mode: MODE_LIKE, snippet: buildSnippet(row.content, keyword) }));
  }

  /** 按会话列最近消息（时间倒序）。 */
  function list(input = {}) {
    return search({ ...input, query: '' });
  }

  /** 某个 peer 在时间窗口内的转录文本（旧接口兼容：返回字符串）。 */
  function transcript(input = {}) {
    const botId = requireBotId(input.botId);
    const peer = String(input.peer ?? '').trim();
    if (peer === '') return '';
    const limit = clampInt(input.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
    const rows = all(db,
      'SELECT ' + MESSAGE_COLUMNS + ' FROM messages WHERE bot_id = ? AND peer = ?'
      + ' ORDER BY created_at DESC, id DESC LIMIT ?',
      botId, peer, limit).map(mapRow);
    return rows.reverse().map((row) => formatMessageLine(row, input.resolveSender)).join('\n');
  }

  /**
   * 增量转录窗口（供记忆提炼水位线使用）：
   * - 按 id 升序读取未处理消息（支持 sinceOffset 续读单条超长消息的后半段，绝不静默丢尾）；
   * - sinceId > 0 时可选附带最多 contextLimit 条前文（id <= sinceId，无偏移时），标为 [前文参考]；
   * - 按 maxChars 预算仅纳入连续前缀，返回精确的 (maxId, nextOffset, hasMore)。
   *
   * @returns {{ text: string, maxId: number, nextOffset: number, newCount: number, hasMore: boolean, rows: object[], contextRows: object[] }}
   */
  function transcriptWindow(input = {}) {
    const botId = requireBotId(input.botId);
    const peer = String(input.peer ?? '').trim();
    const sinceId = Math.max(0, Math.floor(Number(input.sinceId) || 0));
    const sinceOffset = sinceId > 0 ? Math.max(0, Math.floor(Number(input.sinceOffset) || 0)) : 0;
    if (peer === '') {
      return { text: '', maxId: sinceId, nextOffset: sinceOffset, newCount: 0, hasMore: false, rows: [], contextRows: [] };
    }
    const limit = clampInt(input.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
    const contextLimit = clampInt(input.contextLimit, 4, 0, 20);
    const maxChars = Number(input.maxChars) > 0 ? Math.floor(Number(input.maxChars)) : 0;
    const resolveSender = typeof input.resolveSender === 'function' ? input.resolveSender : null;

    // 若上次单条超长消息只处理到 sinceOffset，优先把该条剩余部分放到队列首位
    const partialRow = sinceOffset > 0
      ? mapRow(get(db, 'SELECT ' + MESSAGE_COLUMNS + ' FROM messages WHERE bot_id = ? AND peer = ? AND id = ?', botId, peer, sinceId))
      : null;
    // 多查 1 条判断 hasMore
    const fetched = all(db,
      'SELECT ' + MESSAGE_COLUMNS + ' FROM messages WHERE bot_id = ? AND peer = ? AND id > ?'
      + ' ORDER BY id ASC LIMIT ?',
      botId, peer, sinceId, limit + 1).map(mapRow);
    let hasMore = fetched.length > limit;
    const tailUnseen = hasMore ? fetched.slice(0, limit) : fetched;
    const unseen = partialRow ? [partialRow, ...tailUnseen] : tailUnseen;
    if (unseen.length === 0) {
      return { text: '', maxId: sinceId, nextOffset: 0, newCount: 0, hasMore: false, rows: [], contextRows: [] };
    }

    const contextCutoffId = partialRow ? sinceId - 1 : sinceId;
    const contextRows = contextCutoffId > 0 && contextLimit > 0
      ? all(db,
        'SELECT ' + MESSAGE_COLUMNS + ' FROM messages WHERE bot_id = ? AND peer = ? AND id <= ?'
        + ' ORDER BY id DESC LIMIT ?',
        botId, peer, contextCutoffId, contextLimit).map(mapRow).reverse()
      : [];

    const contextLines = contextRows.map((row) => formatMessageLine(row, resolveSender));
    let contextBlock = '';
    if (contextLines.length > 0) {
      const ctxBudget = maxChars > 0 ? Math.max(200, Math.floor(maxChars * 0.25)) : 0;
      const keptCtx = [];
      let usedCtx = 0;
      // 保留最靠近窗口起点的前文
      for (let i = contextLines.length - 1; i >= 0; i -= 1) {
        const line = contextLines[i];
        const cost = charLength(line) + (keptCtx.length > 0 ? 1 : 0);
        if (ctxBudget > 0 && usedCtx + cost > ctxBudget) break;
        keptCtx.unshift(line);
        usedCtx += cost;
      }
      if (keptCtx.length > 0) {
        contextBlock = '[前文参考]\n' + keptCtx.join('\n') + '\n[新增对话]\n';
      }
    }

    const includedRows = [];
    const newLines = [];
    const newBudget = maxChars > 0 ? Math.max(100, maxChars - charLength(contextBlock)) : 0;
    let usedNew = 0;
    let nextOffset = 0;
    for (let i = 0; i < unseen.length; i += 1) {
      const row = unseen[i];
      const fullLine = formatMessageLine(row, resolveSender);
      const isPartial = Boolean(partialRow && i === 0);
      const startOffset = isPartial ? sinceOffset : 0;
      const fullChars = Array.from(fullLine);
      if (startOffset >= fullChars.length) {
        // 已无剩余片段（消息内容可能被外部缩短），继续下一条
        continue;
      }
      const remainingChars = startOffset > 0 ? fullChars.slice(startOffset) : fullChars;
      const remainingLen = remainingChars.length;
      const sep = newLines.length > 0 ? 1 : 0;
      const cost = remainingLen + sep;
      if (newBudget > 0 && usedNew + cost > newBudget) {
        if (newLines.length === 0) {
          // 单条超长消息按精确码点分片：推进 (maxId=row.id, nextOffset) 并显式标 hasMore=true，下一轮续读剩余部分
          const take = Math.max(1, newBudget);
          const slice = remainingChars.slice(0, take).join('');
          newLines.push(slice);
          includedRows.push(row);
          nextOffset = startOffset + take;
          hasMore = true;
        } else {
          hasMore = true;
        }
        break;
      }
      newLines.push(remainingChars.join(''));
      includedRows.push(row);
      usedNew += cost;
      nextOffset = 0;
    }

    const maxId = includedRows.length > 0 ? includedRows[includedRows.length - 1].id : sinceId;
    return {
      text: contextBlock + newLines.join('\n'),
      maxId,
      nextOffset,
      newCount: includedRows.length,
      hasMore,
      rows: includedRows,
      contextRows,
    };
  }

  /** 清理超过保留期的消息，返回删除条数。 */
  function cleanup({ botId, retainDays = DEFAULT_RETAIN_DAYS } = {}) {
    const days = clampInt(retainDays, DEFAULT_RETAIN_DAYS, 0, 3650);
    if (days <= 0) return { removed: 0, cutoff: 0 };
    const cutoff = clock() - days * 24 * 60 * 60 * 1000;
    const info = botId === undefined
      ? run(db, 'DELETE FROM messages WHERE created_at < ?', cutoff)
      : run(db, 'DELETE FROM messages WHERE bot_id = ? AND created_at < ?', requireBotId(botId), cutoff);
    return { removed: Number(info && info.changes ? info.changes : 0), cutoff };
  }

  /** 该 bot 的消息条数与时间范围。 */
  function stats({ botId } = {}) {
    const owner = requireBotId(botId);
    const row = get(db,
      'SELECT COUNT(*) AS count, MIN(created_at) AS first, MAX(created_at) AS last FROM messages WHERE bot_id = ?',
      owner);
    return {
      count: Number(row && row.count ? row.count : 0),
      firstAt: Number(row && row.first ? row.first : 0),
      lastAt: Number(row && row.last ? row.last : 0),
    };
  }

  /** 列出有消息的会话（peer）及其最新时间。 */
  function peers({ botId, limit = 50 } = {}) {
    const owner = requireBotId(botId);
    const size = clampInt(limit, 50, 1, MAX_LIST_LIMIT);
    return all(db,
      'SELECT peer, COUNT(*) AS count, MAX(created_at) AS lastAt FROM messages'
      + ' WHERE bot_id = ? GROUP BY peer ORDER BY lastAt DESC LIMIT ?',
      owner, size).map((row) => ({
        peer: row.peer,
        count: Number(row.count) || 0,
        lastAt: Number(row.lastAt) || 0,
      }));
  }

  return { save, search, list, transcript, transcriptWindow, cleanup, stats, peers };
}

export default createMessagesStore;
