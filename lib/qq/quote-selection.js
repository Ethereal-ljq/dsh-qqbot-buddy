// SDK 1.1.0 会用 103 首个有索引的元素覆盖场景索引，却从首元素取内容。
// 只读本次事件，保留证据路径。这里不抓取媒体、不查缓存、不递归猜测转发作者。
const blocked = reason => ({ reason, conflict: true });
const indexOf = value => typeof value === 'string' ? value.trim() : '';

// 节点作者用于展示及排除矛盾，不能替代 SDK 的当前发言人或授予权限。
export function nodeAuthor(kind, node) {
  if (kind === 'group') return indexOf(node?.author?.member_openid);
  if (kind === 'c2c') return indexOf(node?.author?.user_openid);
  return '';
}

export function mediaRestriction(node) {
  if (node?.message_type === 102 || node?.msgType === 102) return 'forward';
  if (node?.ark_data || node?.message_type === 3 || node?.msgType === 3) return 'preview';
}

export function quoteEvidence(message) {
  const evidence = { sdk: indexOf(message.refMsgIdx), scene: '' };
  const raw = message.raw;
  const ext = raw?.message_scene?.ext ?? message.messageScene?.ext;
  if (Array.isArray(ext)) {
    if (ext.length > 64) return { ...evidence, ...blocked('limit') };
    for (const field of ext) {
      if (typeof field !== 'string') continue;
      const pos = field.indexOf('=');
      if (pos < 0 || field.slice(0, pos).trim() !== 'ref_msg_idx') continue;
      const index = field.slice(pos + 1).trim();
      if (!index) continue;
      if (evidence.scene && index !== evidence.scene) return { ...evidence, ...blocked('scene-conflict') };
      evidence.scene = index;
    }
  }
  return evidence;
}

function decide(message, evidence) {
  const raw = message.raw;
  const index = evidence.scene || evidence.sdk;
  if (!index) return { reason: 'no-index' };
  // 102 的记录不能把记录内附件当成外层明确引用。只拒绝引用，不改本条直附。
  if ((raw?.message_type ?? message.msgType) === 102) return blocked('forward');
  const elements = raw?.msg_elements ?? message.msgElements;
  const lists = [elements, raw?.msg_nodes, raw?.parallel_message?.msg_nodes];
  const matches = [];
  let mismatch = false;
  for (const [listIndex, list] of lists.entries()) {
    if (!Array.isArray(list)) continue;
    if (list.length > 32) return blocked('limit');
    for (const [i, node] of list.entries()) {
      const key = indexOf(node?.msg_idx);
      if (!key) continue;
      if (key !== index) {
        if (!listIndex) mismatch = true;
        continue;
      }
      if ((node.content != null && typeof node.content !== 'string') ||
          (node.attachments != null && !Array.isArray(node.attachments))) return blocked('malformed');
      if (node.attachments?.length > 64) return blocked('limit');
      matches.push({ node, path: [listIndex, i] });
    }
  }
  if (mismatch && (!evidence.scene || !matches.length)) return blocked('index-conflict');
  // 只比较同一层、明确命中目标的节点。内层作者和其它索引不能污染外层。
  const candidates = matches.length ? matches.map(match => match.node) : [elements?.[0]];
  const authors = new Set(candidates.map(node => nodeAuthor(message.kind, node)).filter(Boolean));
  if (authors.size > 1) return blocked('author-conflict');
  const [authorId] = authors;
  for (const node of candidates) {
    const restriction = mediaRestriction(node);
    if (restriction) return { ...blocked(restriction), authorId, card: restriction === 'preview' ? node : undefined };
  }
  // 同一消息可以同时有占位和实际内容。两个不同的实质节点不能按顺序抢占。
  const concrete = matches.filter(({ node }) => node.attachments?.some(a => a?.url) ||
    (node.content && !/^\[(?:图片|表情|动画表情)\]$/.test(node.content.trim())));
  if (concrete.length > 1) return blocked('multiple-matches');
  const first = elements?.[0];
  const selected = concrete[0] ?? matches[0];
  if (!selected) {
    if (first?.attachments?.length > 64) return blocked('limit');
    return { index, authorId, reason: 'fallback', node: first };
  }
  // 已有缺址槽位不可被另一组图重排。按同一性补全另行处理。
  if (first?.msg_idx === index && first.attachments?.length && !first.attachments.some(a => a?.url)) {
    return { index, authorId, reason: 'missing-url', node: first, path: [0, 0] };
  }
  return { index, authorId, reason: 'matched', ...selected };
}

export function selectQuote(message) {
  const evidence = quoteEvidence(message);
  if (evidence.conflict) return evidence;
  const result = decide(message, evidence);
  return { ...evidence, ...result };
}
