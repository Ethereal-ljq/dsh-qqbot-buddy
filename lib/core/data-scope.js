import { parsePeer } from './peer.js';

export function dataMode(db, botId) {
  const row = db.prepare('SELECT data_mode FROM bot_policy_state WHERE bot_id=?').get(botId);
  if (!row) throw new Error('无法取得资料范围');
  return row.data_mode;
}

// 空归属只表示旧资料视图。严格模式下，任何传入的会话都必须是具体目标。
export function ownerPeer(db, botId, peerScope) {
  if (peerScope === undefined || dataMode(db, botId) === 'shared') return '';
  if (!['group','c2c'].includes(parsePeer(peerScope)?.type) || peerScope !== peerScope.trim()) {
    throw new Error('缺少有效的资料所属会话');
  }
  return peerScope;
}

// 发布只开放读取。已发布的内容须先撤下才能改写，避免绕过再次审核。
export function knowledgeScope(db, botId, peerScope, write = false) {
  const peer = ownerPeer(db, botId, peerScope);
  if (write) return {
    sql: 'd.owner_peer=? AND NOT EXISTS(SELECT 1 FROM knowledge_shares s WHERE s.doc_id=d.id)',
    params: [peer],
  };
  if (!peer) return { sql: "d.owner_peer=''", params: [] };
  return {
    sql: `(d.owner_peer=? OR EXISTS(SELECT 1 FROM knowledge_shares s
      WHERE s.doc_id=d.id AND s.bot_id=d.bot_id AND s.peer IN (?,'*')))`,
    params: [peer, peer],
  };
}
