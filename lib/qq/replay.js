import { createHash } from 'node:crypto';
import { all, get, run, withTx } from '../core/db.js';

const WINDOW = 10 * 60 * 1000;
const LIMIT = 2000;

function keyOf(appId, peer, id) {
  if (!id || !peer) return null;
  return createHash('sha256').update(JSON.stringify([appId, peer, id])).digest('hex');
}

function remember(cache, key, at) {
  cache.delete(key);
  cache.set(key, at);
  if (cache.size > LIMIT) cache.delete(cache.keys().next().value);
}

// 一条连接内连命令、拦截和排队项也过滤。跨连接仅复用实际交给宿主的消息。
export function createReplayGuard({ db, botId, logger, now = Date.now }) {
  const accepted = new Map();
  const submitting = new Set();
  const warn = () => logger?.warn?.('QQ 入箱去重记录读写失败，仅使用本进程缓存');
  if (db) {
    try {
      run(db, 'DELETE FROM qq_inbox_seen WHERE bot_id = ? AND accepted_at <= ?', botId, now() - WINDOW);
      for (const row of all(db, 'SELECT digest, accepted_at FROM qq_inbox_seen WHERE bot_id = ? AND pending_seq IS NULL ORDER BY accepted_at, rowid', botId)) {
        remember(accepted, row.digest, row.accepted_at);
      }
    } catch { warn(); }
  }

  function persist(keys, at, seq = null, hash = null) {
    if (seq === null) for (const key of keys) remember(accepted, key, at);
    if (!db) return;
    try {
      withTx(db, () => {
        const insert = db.prepare('INSERT OR REPLACE INTO qq_inbox_seen(bot_id, digest, accepted_at, pending_seq, pending_hash) VALUES (?, ?, ?, ?, ?)');
        for (const key of keys) insert.run(botId, key, at, seq, hash);
        run(db, 'DELETE FROM qq_inbox_seen WHERE bot_id = ? AND accepted_at <= ?', botId, at - WINDOW);
        run(db, `DELETE FROM qq_inbox_seen WHERE rowid IN (
          SELECT rowid FROM qq_inbox_seen WHERE bot_id = ? ORDER BY accepted_at DESC, rowid DESC LIMIT -1 OFFSET ?
        )`, botId, LIMIT);
      });
    } catch { warn(); }
  }

  function lookup(appId, peer, id) {
    const key = keyOf(appId, peer, id);
    if (!db || !key) return;
    try {
      return get(db, `SELECT pending_seq, pending_hash FROM qq_inbox_seen
        WHERE bot_id = ? AND digest = ? AND accepted_at > ?`, botId, key, now() - WINDOW);
    } catch { warn(); }
  }

  return {
    status(appId, peer, id) {
      const row = lookup(appId, peer, id);
      if (!row) return 'unknown';
      return row.pending_seq === null ? 'confirmed' : 'pending';
    },
    connection(appId) {
      const seen = new Map();
      const duplicate = (peer, id) => {
        const key = keyOf(appId, peer, id);
        if (!key) return false;
        const at = now();
        if (submitting.has(key) || seen.get(key) > at - WINDOW || accepted.get(key) > at - WINDOW) return true;
        remember(seen, key, at);
        return false;
      };
      // 核对尚未完成时允许平台再投递。只释放本连接的标记，不改已入箱记录。
      duplicate.forget = (peer, id) => seen.delete(keyOf(appId, peer, id));
      return duplicate;
    },
    // 只在访问控制放行后恢复。崩溃前留下的预记本身不是入箱凭据。
    async recover(appId, peer, id, openSession) {
      const row = lookup(appId, peer, id);
      if (!row) return false;
      if (row.pending_seq === null) return true;
      const session = await openSession();
      const seq = row.pending_seq;
      if (session.seq <= seq) return false;
      const [event] = await session.readEvents(seq, seq + 1);
      return event?.type === 'agent/inbox/spliced' && event.data.target === 'next-turn'
        && event.data.inserted.some(message => message.source?.kind === 'user'
          && keyOf(appId, session.id, message.id) === row.pending_hash);
    },
    async submit(appId, peer, ids, followup) {
      const keys = new Set((Array.isArray(ids) ? ids : [ids]).map(id => keyOf(appId, peer, id)).filter(Boolean));
      if (!keys.size) return followup();
      for (const key of keys) submitting.add(key);
      try {
        // 先写入预计事件位置和本次 DSH 输入的摘要。进程若在两次提交之间退出，
        // 重放时只读这一条事件，无需保存消息内容或恢复旧 QQ 回复权限。
        const stage = db ? (session, inputId) => {
          if (!Number.isSafeInteger(session?.seq) || !session.id || !session.readEvents || !inputId) return;
          persist(keys, now(), session.seq, keyOf(appId, session.id, inputId));
        } : undefined;
        const result = await followup(stage);
        if (result?.ok && result.flushFailed) {
          for (const key of keys) remember(accepted, key, now());
        } else if (result?.ok) persist(keys, now());
        return result;
      } finally {
        for (const key of keys) submitting.delete(key);
      }
    },
  };
}
