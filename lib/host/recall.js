/**
 * host/recall —— 每轮对话前把「长期记忆 + 知识库 + 群友库」召回成 prompt 段文本。
 *
 * 契约（DESIGN §0.3）：prompt 段只渲染变量，数据在这里按当前用户消息 query 现算；
 * 召回失败只 warn，绝不影响正常对话。
 *
 * 关键点：query 必须是「本轮用户原话」，不能是拼了 Chat history 的整包 body——
 * 否则 trigram FTS 检索整段长文本基本零命中（v2 早期就是这么丢记忆的）。
 */
const DEFAULT_MEMORY_BUDGET = 1200;
const DEFAULT_KB_BUDGET = 1500;
const DEFAULT_MEMBER_BUDGET = 800;
const DEFAULT_MEMBER_MAX = 3;
const DEFAULT_KB_ITEMS = 5;
const DEFAULT_MEMBER_CANDIDATES = 200;

import { parsePeer } from '../core/peer.js';
import { promptText } from '../core/text/prompt.js';
import { queryCandidates, queryTerms } from '../core/text/terms.js';
import { charLength, truncateText } from '../core/kb/text-search.js';

const MEMORY_HEADER = '【长期记忆】\n';
const EPISODE_HEADER = '【近期背景】\n';
const DEFAULT_EPISODE_BUDGET = 250;
/** 前台召回等待向量重排的独立短超时（ms），超时立即回退已有词面/主体结果，不拖慢 QQ 回复。 */
export const DEFAULT_RECALL_VECTOR_TIMEOUT_MS = 1500;
const isObj = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const strOf = (value) => (typeof value === 'string' ? value.trim() : '');

export { queryTerms, queryCandidates };

/** 按字符预算拼 L1 近期背景段。 */
export function formatEpisodeRecall(episodes, budgetChars = DEFAULT_EPISODE_BUDGET) {
  const budget = Math.floor(Number(budgetChars));
  if (!Number.isFinite(budget) || budget <= 0) return '';
  const headerLen = charLength(EPISODE_HEADER);
  const bodyBudget = budget - headerLen;
  if (bodyBudget <= 0) return '';
  const lines = [];
  let used = 0;
  for (const item of Array.isArray(episodes) ? episodes : []) {
    const summary = typeof item === 'string' ? item.trim() : strOf(item && item.summary);
    if (summary === '') continue;
    const line = '- ' + summary;
    const sep = lines.length > 0 ? 1 : 0;
    const cost = charLength(line) + sep;
    if (used + cost > bodyBudget) {
      if (lines.length === 0 && bodyBudget >= 3) lines.push(truncateText(line, bodyBudget));
      break;
    }
    lines.push(line);
    used += cost;
  }
  return lines.length === 0 ? '' : EPISODE_HEADER + lines.join('\n');
}

/**
 * 清洗召回查询：剥离 QQ `<@!OPENID>` / `<@OPENID>`、`(@you)` 及首尾无意义符号，
 * 避免纯 @ 或纯标点污染检索词。
 */
export function sanitizeRecallQuery(raw) {
  const text = strOf(raw);
  if (text === '') return '';
  return text
    .replace(/<@!?[A-Za-z0-9_-]+>/g, ' ')
    .replace(/\(@you\)/gi, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 多短语检索：整句 → 去疑问词的核心短语 → 拆词，逐个召回并去重（最多 limit 条）。 */
function searchWithFallback({ store, botId, text, limit, peerScope, keyOf = (row) => row && row.id }) {
  const size = Number(limit) > 0 ? Number(limit) : DEFAULT_KB_ITEMS;
  if (typeof store.search !== 'function') return [];
  const base = peerScope ? { botId, peerScope } : { botId };
  const first = store.search({ ...base, query: text, limit: size });
  if (Array.isArray(first) && first.length > 0) return first;
  const terms = queryCandidates(text);
  if (terms.length === 0) return [];
  const merged = [];
  const seen = new Set();
  for (const term of terms) {
    let rows = [];
    try { rows = store.search({ ...base, query: term, limit: size }) || []; } catch { rows = []; }
    for (const row of Array.isArray(rows) ? rows : []) {
      const key = keyOf(row);
      if (key === undefined || key === null || seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
      if (merged.length >= size) return merged;
    }
  }
  return merged;
}

/** 按字符预算拼记忆行（返回渲染文本与实际落入 prompt 的记忆 id 列表，确保 touchRecalled 只计真正送出的条数）。 */
function formatMemoryRecallDetailed(rows, budgetChars = DEFAULT_MEMORY_BUDGET) {
  const budget = Math.floor(Number(budgetChars));
  if (!Number.isFinite(budget) || budget <= 0) return { text: '', deliveredIds: [] };
  const headerLen = charLength(MEMORY_HEADER);
  const bodyBudget = budget - headerLen;
  if (bodyBudget <= 0) return { text: '', deliveredIds: [] };
  const lines = [];
  const deliveredIds = [];
  let used = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const raw = typeof row === 'string' ? row.trim() : strOf(row && row.text);
    if (raw === '' || raw === '【长期记忆】') continue;
    const text = raw.startsWith('- ') ? raw.slice(2).trim() : raw;
    if (text === '') continue;
    const line = '- ' + text;
    const sep = lines.length > 0 ? 1 : 0;
    const cost = charLength(line) + sep;
    if (used + cost > bodyBudget) {
      if (lines.length === 0 && bodyBudget >= 3) {
        lines.push(truncateText(line, bodyBudget));
        if (isObj(row) && Number.isInteger(Number(row.id)) && Number(row.id) > 0) deliveredIds.push(Number(row.id));
      }
      break;
    }
    lines.push(line);
    if (isObj(row) && Number.isInteger(Number(row.id)) && Number(row.id) > 0) deliveredIds.push(Number(row.id));
    used += cost;
  }
  return {
    text: lines.length === 0 ? '' : MEMORY_HEADER + lines.join('\n'),
    deliveredIds,
  };
}

/** 按字符预算拼记忆行（计入【长期记忆】标题与换行符，保证总长度不超过 budgetChars）。 */
export function formatMemoryRecall(rows, budgetChars = DEFAULT_MEMORY_BUDGET) {
  return formatMemoryRecallDetailed(rows, budgetChars).text;
}

/** 按字符预算拼知识片段。 */
export function formatKnowledgeRecall(results, budgetChars = DEFAULT_KB_BUDGET, maxItems = DEFAULT_KB_ITEMS) {
  const budget = Number(budgetChars) > 0 ? Number(budgetChars) : DEFAULT_KB_BUDGET;
  const limit = Number(maxItems) > 0 ? Number(maxItems) : DEFAULT_KB_ITEMS;
  const parts = [];
  let used = 0;
  let count = 0;
  for (const item of Array.isArray(results) ? results : []) {
    if (count >= limit) break;
    const text = strOf(item && item.text);
    if (text === '') continue;
    const title = strOf(item && item.title);
    const block = (title !== '' ? '《' + title + '》' : '') + text;
    if (used + block.length > budget) continue;
    parts.push(block);
    used += block.length + 1;
    count += 1;
  }
  return parts.length === 0 ? '' : '【知识库】\n' + parts.join('\n');
}

/* ------------------------------ 群友库（懒加载） ------------------------------ */

/** 归一化用于提及匹配：NFKC + 小写 + 去空白。 */
export function normalizeMentionText(text) {
  return strOf(text).normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

/** 成员可被提及的所有称呼（本群名片/昵称/画像别名/备注名）。 */
export function aliasesOf(member, peerScope = '', { ignoreNames = [] } = {}) {
  const item = isObj(member) ? member : {};
  const profile = isObj(item.profileJson) ? item.profileJson : (isObj(item.profile) ? item.profile : {});
  const groupNick = peerScope && isObj(item.groupNicknames) ? strOf(item.groupNicknames[peerScope]) : strOf(item.groupNickname);
  const list = [groupNick, strOf(item.nickname), strOf(item.name), strOf(item.title)];
  for (const key of ['nicknames', 'aliases']) {
    const values = profile[key];
    if (Array.isArray(values)) for (const value of values) list.push(strOf(value));
  }
  const ignored = new Set(
    (Array.isArray(ignoreNames) ? ignoreNames : [])
      .map(normalizeMentionText)
      .filter(Boolean),
  );
  const seen = new Set();
  const out = [];
  for (const alias of list) {
    if (alias.length < 2) continue;
    const norm = normalizeMentionText(alias);
    if (norm === '' || seen.has(norm) || ignored.has(norm)) continue;
    seen.add(norm);
    out.push(alias);
  }
  return out;
}

/** 从文本里解析被提到的成员（最长称呼优先，避免「老周」命中「老周年」）。 */
export function resolveMentionedMembers(text, members, { limit = DEFAULT_MEMBER_MAX, peer = '', ignoreNames = [] } = {}) {
  const normalizedText = normalizeMentionText(text);
  if (normalizedText === '') return [];
  const max = Number(limit) > 0 ? Number(limit) : DEFAULT_MEMBER_MAX;
  const rows = [];
  for (const member of Array.isArray(members) ? members : []) {
    if (!isObj(member)) continue;
    let best = null;
    for (const alias of aliasesOf(member, peer, { ignoreNames })) {
      const key = normalizeMentionText(alias);
      const at = normalizedText.indexOf(key);
      if (at < 0) continue;
      if (best === null || key.length > best.alias.length) best = { alias, at };
    }
    if (best) rows.push({ member, alias: best.alias, at: best.at });
  }
  rows.sort((a, b) => b.alias.length - a.alias.length || a.at - b.at);
  return rows.slice(0, max);
}

/** 画像 → prompt 一行摘要（每人一行，严格限长）。 */
export function memberPromptLine(member, { isSender = false, peer = '' } = {}) {
  const item = isObj(member) ? member : {};
  const profile = isObj(item.profileJson) ? item.profileJson : (isObj(item.profile) ? item.profile : {});
  const groupNick = peer && isObj(item.groupNicknames) ? strOf(item.groupNicknames[peer]) : strOf(item.groupNickname);
  const groupRole = peer && isObj(item.groupRoles) ? strOf(item.groupRoles[peer]) : strOf(item.groupRole);
  const globalNick = strOf(item.nickname) || strOf(item.name);
  const name = groupNick || globalNick || '群友';
  const bits = [];
  if (groupRole === 'owner') bits.push('群身份 群主');
  else if (groupRole === 'admin') bits.push('群身份 群管');
  if (groupNick && globalNick && groupNick !== globalNick) {
    bits.push('QQ昵称 ' + promptText(globalNick, 40));
  }
  const nicknames = Array.isArray(profile.nicknames) ? profile.nicknames.map(strOf).filter(Boolean).slice(0, 4) : [];
  if (nicknames.length > 0) bits.push('称呼 ' + nicknames.join('、'));
  const personality = Array.isArray(profile.personality) ? profile.personality.map(strOf).filter(Boolean).slice(0, 3) : [];
  if (personality.length > 0) bits.push('性格 ' + personality.join('、'));
  const deeds = Array.isArray(profile.deeds)
    ? profile.deeds.map(strOf).filter(Boolean).slice(0, 3).map((d) => promptText(d, 45))
    : [];
  if (deeds.length > 0) bits.push('事迹 ' + deeds.join('；'));
  const affinity = isObj(profile.affinity) ? profile.affinity : {};
  const level = Number.isFinite(Number(affinity.level)) ? Math.max(-2, Math.min(2, Math.round(Number(affinity.level)))) : 0;
  const affinityLabel = ['警惕', '一般', '普通', '亲近', '很亲近'][level + 2];
  if (level !== 0 || strOf(affinity.note) !== '') {
    bits.push('关系 ' + affinityLabel + (strOf(affinity.note) !== '' ? '（' + promptText(strOf(affinity.note), 40) + '）' : ''));
  }
  const tags = Array.isArray(profile.tags) ? profile.tags.map(strOf).filter(Boolean).slice(0, 4) : [];
  if (tags.length > 0) bits.push('标签 ' + tags.join('、'));
  if (strOf(item.note) !== '') bits.push(promptText(strOf(item.note), 80));
  const openid = strOf(item.openid);
  const head = isSender
    ? ['就是当前发言人' + (openid ? '（openid: ' + openid + '）' : '')]
    : [];
  const tail = bits.length > 0 ? promptText(bits.join('；'), 300) : '';
  const body = [...head, ...(tail ? [tail] : [])].join('；');
  return '- 群友 ' + name.toWellFormed() + (body !== '' ? '：' + body : '');
}

/** 拼群友段（含预算截断）。 */
export function formatMemberRecall(lines, budgetChars = DEFAULT_MEMBER_BUDGET) {
  const budget = Number(budgetChars) > 0 ? Number(budgetChars) : DEFAULT_MEMBER_BUDGET;
  const rows = [];
  let used = 0;
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = strOf(line);
    if (text === '') continue;
    if (used + text.length > budget) break;
    rows.push(text);
    used += text.length + 1;
  }
  return rows.length === 0 ? '' : '【群友】\n' + rows.join('\n');
}

/**
 * 召回某 bot + peer 的记忆（L1 近期背景 + L2 主体定向 + L2 词面/向量重排）/ 知识 / 群友。
 * @param {{memory: object|null, knowledge: object|null, members: object|null, vectorIndex?: object|null,
 *   settings: object, botId: string, query: string, senderId?: string, peer?: string}} args
 * @returns {Promise<{memoryText: string, knowledgeText: string, memberText: string}>}
 */
export async function recallForPeer({
  memory, knowledge, members, vectorIndex, settings, botId, botName = '', query, senderId, peer, deferTouch = false,
} = {}) {
  const cfg = settings && typeof settings === 'object' ? settings : {};
  const rawText = strOf(query);
  const text = sanitizeRecallQuery(rawText);
  const peerScope = strOf(peer);
  const out = { memoryText: '', knowledgeText: '', memberText: '' };
  let deliveredMemoryIds = [];
  if (!botId) return out;
  // 模拟预览可能只选择配置档。严格模式下不允许空范围进入管理面查询。
  if (!['group','c2c'].includes(parsePeer(peerScope)?.type) &&
      (memory?.requiresPeer?.(botId) || knowledge?.requiresPeer?.(botId))) return out;
  // 无 query 且无 peer 时（兼容空 query 短路）直接返回空
  if (text === '' && peerScope === '') return out;

  // 预先拉取一次群友列表，同时服务「主体定向记忆召回」与「群友画像注入」，避免重复查库。
  // 群聊场景强制按 peer（member_groups）过滤本群成员，彻底杜绝跨群群友串入；同时忽略撞机器人自身名字的误命中别名。
  let memberList = [];
  let mentionedMembers = [];
  let senderMember = null;
  if (members && typeof members.list === 'function') {
    try {
      const isGroupPeer = peerScope.startsWith('group:');
      const candidates = members.list({
        botId,
        peerScope,
        ...(isGroupPeer ? { peer: peerScope } : {}),
        limit: DEFAULT_MEMBER_CANDIDATES,
      });
      memberList = Array.isArray(candidates) ? candidates : [];
      if (strOf(senderId) !== '') {
        senderMember = memberList.find((item) => strOf(item.openid) === strOf(senderId))
          || (typeof members.get === 'function' ? members.get({ botId, openid: strOf(senderId) }) : null)
          || null;
      }
      if (text !== '') {
        // 群聊只匹配本群 memberList；私聊只匹配当前发言人本身；无 peer 的预览/单测沿用候选列表
        const isC2cPeer = peerScope.startsWith('c2c:');
        const mentionPool = isC2cPeer ? (senderMember ? [senderMember] : []) : memberList;
        const ignoreNames = botName ? [botName] : [];
        mentionedMembers = resolveMentionedMembers(text, mentionPool, { limit: 4, peer: peerScope, ignoreNames });
      }
    } catch {
      memberList = [];
      mentionedMembers = [];
      senderMember = null;
    }
  }

  if (cfg.memory && cfg.memory.enabled !== false && memory) {
    try {
      const topK = Number(cfg.memory.recallTopK) > 0 ? Math.floor(Number(cfg.memory.recallTopK)) : 6;
      const rawBudget = cfg.memory.recallChars;
      const budget = rawBudget === undefined || rawBudget === null || rawBudget === ''
        ? DEFAULT_MEMORY_BUDGET
        : Math.max(0, Math.floor(Number(rawBudget) || 0));

      if (budget > 0) {
        // 通道 1：L1 近期背景（memory_episodes），总预算内预留最多 min(250, 25%)
        let episodeText = '';
        if (peerScope !== '' && typeof memory.recentEpisodes === 'function') {
          try {
            const epBudget = Math.min(DEFAULT_EPISODE_BUDGET, Math.floor(budget * 0.25));
            const episodes = memory.recentEpisodes({ botId, peer: peerScope, limit: 2 }) || [];
            episodeText = formatEpisodeRecall(episodes, epBudget);
          } catch {
            episodeText = '';
          }
        }
        const epCost = episodeText !== '' ? charLength(episodeText) + 1 : 0;
        const factBudget = Math.max(0, budget - epCost);

        let factText = '';
        let deliveredIds = [];

        if (factBudget > 0 && text !== '') {
          // 通道 2：主体定向召回（当前发言人 + 本句提到的群友 openid）
          const subjectIds = [];
          if (strOf(senderId) !== '') subjectIds.push(strOf(senderId));
          for (const hit of mentionedMembers) {
            const oid = strOf(hit.member && hit.member.openid);
            if (oid !== '' && !subjectIds.includes(oid)) subjectIds.push(oid);
          }
          let subjectRows = [];
          if (subjectIds.length > 0 && typeof memory.findBySubjects === 'function') {
            try {
              subjectRows = memory.findBySubjects({ botId, subjectIds, peerScope, limit: topK }) || [];
            } catch {
              subjectRows = [];
            }
          }

          // 通道 3：词面检索（完整 store 优先走 search 以保留对象与 id，便于跨通道去重与重排）
          if (typeof memory.search === 'function') {
            let lexicalRows = searchWithFallback({ store: memory, botId, text, limit: topK * 2, peerScope });
            // 中文实体增强：若命中成员称呼，用成员称呼补查，解决口语长句里实体词被粘连问题
            if (lexicalRows.length < topK && mentionedMembers.length > 0) {
              const seenLex = new Set(lexicalRows.map((r) => r && r.id));
              for (const hit of mentionedMembers) {
                const alias = strOf(hit.alias);
                if (alias.length < 2) continue;
                try {
                  const extra = memory.search({ botId, query: alias, limit: topK, ...(peerScope ? { peerScope } : {}) }) || [];
                  for (const row of extra) {
                    if (!row || seenLex.has(row.id)) continue;
                    seenLex.add(row.id);
                    lexicalRows.push(row);
                  }
                } catch { /* ignore */ }
              }
            }

            // 可选 Stage 3：向量语义检索 + 四维 RRF 重排（前台独立短超时，超时立即用已有词面/主体结果）
            let finalRows = null;
            if (vectorIndex && typeof vectorIndex.rerankRecall === 'function') {
              const rawVectorTimeout = Number(cfg.memory && cfg.memory.vectorTimeoutMs);
              const vectorTimeoutMs = Number.isFinite(rawVectorTimeout) && rawVectorTimeout > 0
                ? Math.min(5000, Math.max(50, Math.floor(rawVectorTimeout)))
                : DEFAULT_RECALL_VECTOR_TIMEOUT_MS;
              const controller = new AbortController();
              let timer;
              const deadlinePromise = new Promise((resolve) => {
                timer = setTimeout(() => {
                  try { controller.abort(new Error('recall vector timeout')); } catch { /* ignore */ }
                  resolve(null);
                }, vectorTimeoutMs);
                timer.unref?.();
              });
              try {
                const task = Promise.resolve()
                  .then(() => vectorIndex.rerankRecall({
                    botId,
                    query: text,
                    peerScope,
                    subjectIds,
                    lexicalRows,
                    subjectRows,
                    limit: topK,
                    settings: cfg,
                    timeoutMs: vectorTimeoutMs,
                    signal: controller.signal,
                  }))
                  .catch(() => null);
                finalRows = await Promise.race([task, deadlinePromise]);
              } catch {
                finalRows = null;
              } finally {
                clearTimeout(timer);
              }
            }

            if (!Array.isArray(finalRows)) {
              // 标准档合并：词面命中优先，随后主体定向补齐，按 id 去重
              const merged = [];
              const seen = new Set();
              const addRow = (row) => {
                if (!row) return;
                const key = row.id !== undefined && row.id !== null ? 'id:' + row.id : 't:' + strOf(row.text);
                if (seen.has(key)) return;
                seen.add(key);
                merged.push(row);
              };
              for (const row of lexicalRows) addRow(row);
              for (const row of subjectRows) addRow(row);
              finalRows = merged.slice(0, topK);
            }

            const rendered = formatMemoryRecallDetailed(finalRows.slice(0, topK), factBudget);
            factText = rendered.text;
            deliveredIds = rendered.deliveredIds;
          } else if (typeof memory.recallForPrompt === 'function') {
            // 兼容仅有 recallForPrompt 的轻量 mock store
            const bodyBudget = Math.max(0, factBudget - charLength(MEMORY_HEADER));
            const callRecall = (q) => memory.recallForPrompt({
              botId,
              query: q,
              budgetChars: bodyBudget > 0 ? bodyBudget : factBudget,
              limit: topK,
              topK,
              ...(peerScope ? { peer: peerScope, peerScope } : {}),
            });
            const first = callRecall(text);
            const collected = [];
            const seen = new Set();
            const collectFrom = (value) => {
              if (Array.isArray(value)) {
                for (const row of value) {
                  const lineText = typeof row === 'string' ? row.trim() : strOf(row && row.text);
                  const key = lineText.startsWith('- ') ? lineText.slice(2).trim() : lineText;
                  if (key === '' || key === '【长期记忆】' || seen.has(key)) continue;
                  seen.add(key);
                  collected.push(key);
                  if (collected.length >= topK) return;
                }
                return;
              }
              for (const rawLine of String(value || '').split('\n')) {
                const trimmed = rawLine.trim();
                if (trimmed === '' || trimmed === '【长期记忆】') continue;
                const key = trimmed.startsWith('- ') ? trimmed.slice(2).trim() : trimmed;
                if (key === '' || seen.has(key)) continue;
                seen.add(key);
                collected.push(key);
                if (collected.length >= topK) return;
              }
            };
            collectFrom(first);
            if (collected.length === 0) {
              for (const term of queryCandidates(text).slice(1)) {
                if (collected.length >= topK) break;
                collectFrom(callRecall(term));
              }
            }
            factText = formatMemoryRecall(collected.slice(0, topK), factBudget);
          }
        }

        deliveredMemoryIds = deliveredIds;
        if (!deferTouch && deliveredIds.length > 0 && typeof memory.touchRecalled === 'function') {
          try { memory.touchRecalled({ botId, peerScope, ids: deliveredIds }); } catch { /* 统计失败不影响召回 */ }
        }
        out.memoryText = [episodeText, factText].filter(Boolean).join('\n');
      }
    } catch {
      out.memoryText = '';
    }
  }

  if (cfg.kb && cfg.kb.enabled !== false && knowledge) {
    if (text !== '' && typeof knowledge.search === 'function') {
      try {
        const topK = Number(cfg.kb.topK) > 0 ? Number(cfg.kb.topK) : DEFAULT_KB_ITEMS;
        const results = searchWithFallback({
          store: knowledge, botId, peerScope, text, limit: topK,
          keyOf: (row) => (row && (row.docId || row.doc_id || row.id)) ?? (row && row.text ? row.text.slice(0, 40) : null),
        });
        out.knowledgeText = formatKnowledgeRecall(results, Number(cfg.kb.maxChars) || DEFAULT_KB_BUDGET, topK);
      } catch {
        out.knowledgeText = '';
      }
    }
    // 常驻知识（pinned / rule）：不等检索命中，纯图/无文本轮次也按预算注入。
    // 「群友自己写的群规/梗」就是靠这条生效的——它们不该依赖召回率。
    try {
      if (typeof knowledge.listPinned === 'function') {
        const rawBudget = Number(cfg.kb.pinnedInjectChars);
        const budget = Number.isFinite(rawBudget) && rawBudget >= 0 ? rawBudget : 240;
        if (budget > 0) {
          const pinned = knowledge.listPinned({ botId, peerScope, limit: 8, maxChars: budget });
          if (pinned && typeof pinned.text === 'string' && pinned.text.trim() !== '') {
            out.knowledgeText = out.knowledgeText === ''
              ? pinned.text
              : out.knowledgeText + String.fromCharCode(10, 10) + pinned.text;
          }
        }
      }
    } catch {
      // 常驻知识失败不影响普通召回
    }
  }

  // 群友库：懒加载——只注入当前发言人 + 本条消息里被提到的人，绝不整库灌 prompt
  const memberCfg = isObj(cfg.members) ? cfg.members : {};
  if (memberCfg.enabled !== false && memberList.length > 0 && (text !== '' || senderMember)) {
    try {
      const maxPerTurn = Number(memberCfg.maxPerTurn) > 0 ? Math.min(6, Math.floor(Number(memberCfg.maxPerTurn))) : DEFAULT_MEMBER_MAX;
      const ordered = [];
      const seen = new Set();
      const add = (item, isSender) => {
        if (!isObj(item) || seen.has(item.id)) return;
        seen.add(item.id);
        ordered.push({ item, isSender });
      };
      if (senderMember && memberCfg.injectSender !== false) add(senderMember, true);
      for (const row of mentionedMembers.slice(0, maxPerTurn)) add(row.member, false);
      const lines = ordered.slice(0, maxPerTurn).map((entry) => memberPromptLine(entry.item, { isSender: entry.isSender, peer: peerScope }));
      out.memberText = formatMemberRecall(lines, Number(memberCfg.maxChars) || DEFAULT_MEMBER_BUDGET);
    } catch {
      out.memberText = '';
    }
  }
  if (deferTouch) {
    Object.defineProperty(out, 'deliveredMemoryIds', { value: deliveredMemoryIds, enumerable: false });
  }
  return out;
}
