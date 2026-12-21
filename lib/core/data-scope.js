import { parsePeer } from './peer.js';

export function dataMode(db, botId, peerScope) {
  // 优先检查单群覆写（bot_conversations.overrides.dataMode）
  if (peerScope && typeof peerScope === 'string' && peerScope.trim() !== '') {
    try {
      const conv = db.prepare('SELECT overrides FROM bot_conversations WHERE bot_id = ? AND peer = ?').get(botId, peerScope.trim());
      if (conv?.overrides) {
        const parsed = JSON.parse(conv.overrides);
        if (parsed?.dataMode === 'strict' || parsed?.dataMode === 'shared') return parsed.dataMode;
      }
    } catch { /* 老库或无表时回退 */ }
  }
  const row = db.prepare('SELECT data_mode FROM bot_policy_state WHERE bot_id=?').get(botId);
  return row?.data_mode === 'strict' ? 'strict' : 'shared';
}

// 空归属表示按 Bot 共享。单群或 Bot 启用严格隔离时，返回具体 peer。
export function ownerPeer(db, botId, peerScope) {
  if (peerScope === undefined || dataMode(db, botId, peerScope) === 'shared') return '';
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
