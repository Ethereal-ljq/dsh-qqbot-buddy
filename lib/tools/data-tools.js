/**
 * data-tools —— 数据类工具：memory_* / knowledge_* / member_*（v2 runtime store 适配）。
 *
 * v1 对应 memory-tools.js / knowledge-tools.js / member-tools.js；v2 不搬 v1 文件式 store，
 * 统一走 core/memory、core/kb、core/members 的 SQLite store（runtime.* 由 index 装配）。
 * 依赖缺失时降级不注册（只 warn），不影响其它工具。
 */
import { parsePeer } from '../core/peer.js';
import { queryTerms } from '../core/text/terms.js';
import { createConversationsStore } from '../core/conversations/store.js';
import { syncPeerInfo } from '../qq/platform-info.js';
import { buildHistoryTools } from './history-tools.js';

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 多词回退检索：FTS 整串 phrase 匹配对"神棍老师 戴佳伟"这类多词 query 零命中，
 * 就把 query 拆词后逐个搜、按 key 去重合并（最多 limit 条）。
 */
function searchMultiTerm({ search, terms, limit, keyOf }) {
  const out = [];
  const seen = new Set();
  for (const term of Array.isArray(terms) ? terms : []) {
    let rows = [];
    try { rows = search(term) || []; } catch { rows = []; }
    for (const row of Array.isArray(rows) ? rows : []) {
      const key = keyOf(row);
      if (key === undefined || key === null || seen.has(key)) continue;
      seen.add(key);
      out.push(row);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function warn(logger, ...args) {
  try { (logger ?? console).warn?.(...args); } catch { /* ignore */ }
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function pickPeer(manager, exec) {
  try {
    const agent = exec && exec.agent;
    const record = agent !== undefined && manager && typeof manager.findByAgent === 'function'
      ? manager.findByAgent(agent)
      : null;
    return record && typeof record.peer === 'string' ? record.peer : '';
  } catch {
    return '';
  }
}

function resolveScopedPeer(manager, exec, toolName) {
  const peer = pickPeer(manager, exec);
  if (peer!==peer.trim() || !['group','c2c'].includes(parsePeer(peer)?.type)) {
    throw new Error(toolName + ': 无法确认当前会话来源，已拒绝跨会话访问');
  }
  return peer;
}

const MEMORY_KINDS = ['fact', 'preference', 'event', 'relation', 'other'];

/** memory_save / memory_update / memory_search / memory_read / memory_list */
function buildMemoryTools({ memory, botId, manager, logger }) {
  const log = logger || console;
  const owner = String(botId || '');
  return [
    {
      name: 'memory_save',
      description: 'Save one durable fact to long-term memory for this bot. Use for user identity/preferences, '
        + 'long-term agreements, important events or conclusions worth remembering. Duplicate facts are ignored. '
        + 'When a remembered state CHANGED (preference/plan/relation), update the existing memory with memory_update instead of saving a new one.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'The fact text to remember, one concise sentence.' },
          kind: { type: 'string', enum: MEMORY_KINDS, description: 'Fact category (default fact).' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional short keywords.' },
          importance: { type: 'integer', description: 'Importance level 1-5 (default 3).' },
          ttlDays: { type: 'integer', description: 'Optional expiry in days for temporary facts.' },
          subjectId: { type: 'string', description: 'Optional subject member openid.' },
        },
        required: ['content'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            created: { type: 'boolean' },
            id: { type: 'integer' },
            existingText: { type: 'string' },
          },
          required: ['ok', 'created'],
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.created
            ? '已记住（id=' + value.id + '）'
            : ('已有相似记忆（id=' + value.id + (value.existingText ? '：「' + value.existingText + '」' : '') + '）；若事实已变化请用 memory_update 更新'),
        }],
      },
      async execute(args, exec) {
        const text = typeof args?.content === 'string' ? args.content.trim() : '';
        if (text === '') throw new Error('memory_save: content 不能为空');
        const kind = MEMORY_KINDS.includes(args?.kind) ? args.kind : 'fact';
        const tags = Array.isArray(args?.tags) ? args.tags.filter((tag) => typeof tag === 'string') : [];
        const peer = resolveScopedPeer(manager, exec, 'memory_save');
        const importance = Number.isFinite(Number(args?.importance)) ? clampInt(args.importance, 1, 5, 3) : undefined;
        const ttlDays = Number.isFinite(Number(args?.ttlDays)) && Number(args.ttlDays) > 0 ? clampInt(args.ttlDays, 1, 3650, 0) : undefined;
        const subjectId = typeof args?.subjectId === 'string' && args.subjectId.trim() !== '' ? args.subjectId.trim() : undefined;
        const saved = memory.save({
          botId: owner,
          peer,
          kind,
          text,
          tags,
          source: 'tool',
          ...(importance !== undefined ? { importance } : {}),
          ...(ttlDays !== undefined ? { ttlDays } : {}),
          ...(subjectId !== undefined ? { subjectId } : {}),
        });
        log.info?.('memory_save: ' + (saved.created ? 'created' : 'deduped') + ' id=' + saved.id);
        return {
          ok: true,
          created: saved.created === true,
          id: Number(saved.id) || 0,
          ...(saved.created !== true && typeof saved.text === 'string' && saved.text !== '' &&
            exec?.permissions?.action('memory.read') !== false ? { existingText: saved.text } : {}),
        };
      },
    },
    {
      name: 'memory_update',
      description: 'Update an existing long-term memory in place. Use when a remembered state has changed '
        + '(user preference, plan, relationship, conclusion), instead of saving a new fact that contradicts the old one. '
        + 'Find the id first with memory_search or memory_read.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: 'Memory id to update (from memory_search / memory_read / memory_list).' },
          content: { type: 'string', description: 'New fact text, one concise sentence.' },
          kind: { type: 'string', enum: MEMORY_KINDS, description: 'Fact category (default: keep current).' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Replacement tags.' },
          importance: { type: 'integer', description: 'Optional importance 1-5.' },
          ttlDays: { type: 'integer', description: 'Optional expiry in days.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, id: { type: 'integer' }, text: { type: 'string' } },
          required: ['ok', 'id'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: '已更新记忆 id=' + value.id + (value.text ? '：' + value.text : '') }],
      },
      async execute(args, exec) {
        const id = Number(args?.id);
        if (!Number.isFinite(id) || id <= 0) {
          throw new Error('memory_update: id 必须是正整数（先用 memory_search / memory_read 查 id）');
        }
        const patch = {};
        if (typeof args?.content === 'string') {
          const text = args.content.trim();
          if (text === '') throw new Error('memory_update: content 不能为空');
          patch.text = text;
        }
        if (typeof args?.kind === 'string' && MEMORY_KINDS.includes(args.kind)) patch.kind = args.kind;
        if (Array.isArray(args?.tags)) patch.tags = args.tags.filter((tag) => typeof tag === 'string');
        if (Number.isFinite(Number(args?.importance))) patch.importance = clampInt(args.importance, 1, 5, 3);
        if (Number.isFinite(Number(args?.ttlDays)) && Number(args.ttlDays) > 0) patch.ttlDays = clampInt(args.ttlDays, 1, 3650, 1);
        if (Object.keys(patch).length === 0) throw new Error('memory_update: 至少要改一项（content / kind / tags / importance / ttlDays）');
        const peerScope = resolveScopedPeer(manager, exec, 'memory_update');
        const updated = memory.update({
          id,
          botId: owner,
          peerScope, exactPeerOnly: true,
          ...patch,
        });
        if (!updated) throw new Error('memory_update: 记忆不存在 id=' + id);
        log.info?.('memory_update: id=' + id);
        return { ok: true, id: Number(updated.id) || id,
          ...(exec?.permissions?.action('memory.read') !== false ? {text:String(updated.text || '')} : {}) };
      },
    },
    {
      name: 'memory_search',
      description: 'Search long-term memory of this bot. Use before answering questions about past chats or known facts.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search keywords (Chinese or English).' },
          limit: { type: 'integer', description: 'Max results (1-20, default 6).' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            results: {
              type: 'array',
              items: {
                type: 'object',
                properties: { id: { type: 'integer' }, text: { type: 'string' }, kind: { type: 'string' }, score: { type: 'number' } },
                required: ['id', 'text'],
                additionalProperties: false,
              },
            },
          },
          required: ['results'],
          additionalProperties: false,
        },
        render: (_args, value) => {
          const rows = Array.isArray(value.results) ? value.results : [];
          if (rows.length === 0) return [{ type: 'text', text: '没有找到相关记忆。' }];
          return [{ type: 'text', text: rows.map((row) => '- (' + row.id + ') ' + row.text).join('\n') }];
        },
      },
      async execute(args, exec) {
        const query = typeof args?.query === 'string' ? args.query.trim() : '';
        if (query === '') throw new Error('memory_search: query 不能为空');
        const limit = clampInt(args?.limit, 1, 20, 6);
        const peerScope = resolveScopedPeer(manager, exec, 'memory_search');
        let rows = memory.search({ botId: owner, query, limit, peerScope }) || [];
        if (rows.length === 0) {
          rows = searchMultiTerm({
            search: (term) => memory.search({ botId: owner, query: term, limit, peerScope }),
            terms: queryTerms(query),
            limit,
            keyOf: (row) => row && row.id,
          });
        }
        return {
          results: rows.map((row) => ({
            id: Number(row.id) || 0,
            text: String(row.text || ''),
            kind: String(row.kind || ''),
            score: Number.isFinite(Number(row.score)) ? Number(row.score) : 0,
          })),
        };
      },
    },
    {
      name: 'memory_read',
      description: 'Read one long-term memory entry by id.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'integer', description: 'Memory id from memory_search/memory_list.' } },
        required: ['id'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { found: { type: 'boolean' }, text: { type: 'string' }, kind: { type: 'string' } },
          required: ['found'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: value.found ? String(value.text || '') : '没有找到该记忆。' }],
      },
      async execute(args, exec) {
        const id = clampInt(args?.id, 1, Number.MAX_SAFE_INTEGER, 0);
        if (id === 0) throw new Error('memory_read: id 非法');
        const peerScope = resolveScopedPeer(manager, exec, 'memory_read');
        const row = typeof memory.get === 'function'
          ? memory.get({ botId: owner, id, peerScope })
          : null;
        return row
          ? { found: true, text: String(row.text || ''), kind: String(row.kind || '') }
          : { found: false };
      },
    },
    {
      name: 'memory_list',
      description: 'List recent long-term memories of this bot (newest first).',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: MEMORY_KINDS, description: 'Optional kind filter.' },
          limit: { type: 'integer', description: 'Max rows (1-50, default 20).' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            results: {
              type: 'array',
              items: {
                type: 'object',
                properties: { id: { type: 'integer' }, text: { type: 'string' }, kind: { type: 'string' } },
                required: ['id', 'text'],
                additionalProperties: false,
              },
            },
          },
          required: ['results'],
          additionalProperties: false,
        },
        render: (_args, value) => {
          const rows = Array.isArray(value.results) ? value.results : [];
          return [{ type: 'text', text: rows.length === 0 ? '还没有长期记忆。' : rows.map((row) => '- (' + row.id + ') ' + row.text).join('\n') }];
        },
      },
      async execute(args, exec) {
        const kind = MEMORY_KINDS.includes(args?.kind) ? args.kind : undefined;
        const limit = clampInt(args?.limit, 1, 50, 20);
        const peerScope = resolveScopedPeer(manager, exec, 'memory_list');
        const rows = memory.list({ botId: owner, ...(kind ? { kind } : {}), peerScope, limit }) || [];
        return { results: rows.map((row) => ({ id: Number(row.id) || 0, text: String(row.text || ''), kind: String(row.kind || '') })) };
      },
    },
  ];
}

/** knowledge_search / knowledge_read / knowledge_save */
function buildKnowledgeTools({ kb, botId, manager, logger }) {
  const log = logger || console;
  const owner = String(botId || '');
  return [
    {
      name: 'knowledge_search',
      description: 'Search the visible knowledge base (SQLite, authoritative: docs, FAQs, group rules) and cite matching chunks. '
        + 'Multiple keywords are split and searched individually. Call with no query (or all=true) to LIST the document titles. '
        + 'Do NOT read legacy v1 knowledge/ json or markdown files on disk.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search keywords (space-separated allowed; each is searched).' },
          all: { type: 'boolean', description: 'List knowledge documents (titles) instead of searching.' },
          limit: { type: 'integer', description: 'Max chunks/docs (1-10, default 5).' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            results: {
              type: 'array',
              items: {
                type: 'object',
                properties: { title: { type: 'string' }, text: { type: 'string' }, score: { type: 'number' }, mode: { type: 'string' } },
                required: ['text'],
                additionalProperties: false,
              },
            },
            docs: {
              type: 'array',
              items: {
                type: 'object',
                properties: { id: { type: 'integer' }, title: { type: 'string' }, chunkCount: { type: 'integer' } },
                required: ['id', 'title'],
                additionalProperties: false,
              },
            },
            total: { type: 'integer', description: 'Total documents in the knowledge base (list mode).' },
          },
          additionalProperties: false,
        },
        render: (_args, value) => {
          const docs = Array.isArray(value.docs) ? value.docs : [];
          if (docs.length > 0) {
            const total = Number(value.total);
            const head = Number.isFinite(total) && total > docs.length
              ? '知识库共 ' + total + ' 篇文档，列出最近 ' + docs.length + ' 篇：'
              : '知识库现有 ' + docs.length + ' 篇文档：';
            return [{ type: 'text', text: head + '\n' + docs.map((doc) => '- (' + doc.id + ') ' + doc.title).join('\n') }];
          }
          const rows = Array.isArray(value.results) ? value.results : [];
          if (rows.length === 0) return [{ type: 'text', text: '知识库没有找到相关内容。' }];
          return [{ type: 'text', text: rows.map((row) => '【' + (row.title || '知识') + '】' + row.text).join('\n\n') }];
        },
      },
      async execute(args, exec) {
        const peerScope = resolveScopedPeer(manager, exec, '资料工具');
        const query = typeof args?.query === 'string' ? args.query.trim() : '';
        const limit = clampInt(args?.limit, 1, 10, 5);
        const listMode = args?.all === true || query === '';
        if (listMode) {
          const docs = typeof kb.listDocs === 'function' ? kb.listDocs({ peerScope, botId: owner, limit }) || [] : [];
          const total = typeof kb.count === 'function' ? Number(kb.count({ peerScope, botId: owner })) || 0 : docs.length;
          return {
            docs: docs.map((doc) => ({ id: Number(doc.id) || 0, title: String(doc.title || ''), chunkCount: Number(doc.chunkCount) || 0 })),
            total,
          };
        }
        let rows = kb.search({ peerScope, botId: owner, query, limit }) || [];
        if (rows.length === 0) {
          rows = searchMultiTerm({
            search: (term) => kb.search({ peerScope, botId: owner, query: term, limit }),
            terms: queryTerms(query),
            limit,
            keyOf: (row) => String(row.text || '').slice(0, 60),
          });
        }
        return {
          results: rows.map((row) => ({
            title: String(row.title || ''),
            text: String(row.text || ''),
            score: Number.isFinite(Number(row.score)) ? Number(row.score) : 0,
            mode: String(row.mode || ''),
          })),
        };
      },
    },
    {
      name: 'knowledge_read',
      description: 'Read one knowledge document by id.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'integer', description: 'Doc id from knowledge_search/listDocs.' } },
        required: ['id'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { found: { type: 'boolean' }, title: { type: 'string' }, chunks: { type: 'integer' } },
          required: ['found'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: value.found ? '知识文档：' + (value.title || '') + '（' + (value.chunks || 0) + ' 块）' : '没有找到该知识文档。' }],
      },
      async execute(args, exec) {
        const peerScope = resolveScopedPeer(manager, exec, '资料工具');
        const id = clampInt(args?.id, 1, Number.MAX_SAFE_INTEGER, 0);
        if (id === 0) throw new Error('knowledge_read: id 非法');
        const doc = typeof kb.getDoc === 'function' ? kb.getDoc({ peerScope, botId: owner, docId: id }) : null;
        return doc ? { found: true, title: String(doc.title || doc.source || ''), chunks: Number(doc.chunkCount) || 0 } : { found: false };
      },
    },
    {
      name: 'knowledge_save',
      description: 'Save or update one long-term knowledge document. WHAT TO SAVE: memes/characters/nicknames (kind=meme), definitions and facts stated by users (kind=fact), '
        + 'looked-up knowledge worth reusing (kind=lookup, include sourceUrl+fetchedAt), real group rules set by admins (kind=rule). '
        + 'DO NOT save: one-off chat, jokes without reuse value, user profiles (use member library), transient news without source. '
        + 'MERGE: same topic must reuse the same source id so old content is replaced instead of duplicated. '
        + 'kind=rule, authority=admin, and pinned=true require a verified admin/editor sender.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Document title, e.g. "梗｜曼波 → 曼神" / "定义｜XX 是什么" / "查证｜<主题>".' },
          content: { type: 'string', description: 'Markdown body: one-line conclusion first, then details / trigger words / source.' },
          kind: { type: 'string', enum: ['meme', 'fact', 'lookup', 'rule', 'other'], description: 'Category: meme=梗/角色/黑话, fact=定义/事实, lookup=查证资料, rule=真·群规.' },
          confidence: { type: 'integer', description: 'Optional 0-100; omit to derive from authority (admin 95 / member 88 / external 70 / model 50).' },
          authority: { type: 'string', enum: ['admin', 'member', 'model', 'external'], description: 'Who is the source: admin / member (群友明确说的) / model / external (外部资料).' },
          source: { type: 'string', description: 'Optional stable source id; same source replaces the old doc. Default: kb:<kind>:<slug(title)>.' },
          sourceUrl: { type: 'string', description: 'For kind=lookup: where the knowledge came from.' },
          fetchedAt: { type: 'string', description: 'For kind=lookup: when it was fetched, e.g. 2026-11-16.' },
          pinned: { type: 'boolean', description: 'Keep it injected every turn and never auto-clean. Auto-on for kind=rule.' },
        },
        required: ['title', 'content'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' }, docId: { type: 'integer' }, chunks: { type: 'integer' },
            changed: { type: 'boolean' }, kind: { type: 'string' }, pinned: { type: 'boolean' },
          },
          required: ['ok'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: value.ok
          ? '已入库知识 #' + (value.docId || '') + (value.kind ? '（' + value.kind + '）' : '') + '，' + (value.chunks || 0) + ' 块' + (value.pinned ? '，已设为常驻' : '')
          : '入库失败' }],
      },
      async execute(args, exec) {
        const peerScope = resolveScopedPeer(manager, exec, '资料工具');
        const title = typeof args?.title === 'string' ? args.title.trim() : '';
        const content = typeof args?.content === 'string' ? args.content : '';
        if (title === '' || content.trim() === '') throw new Error('knowledge_save: title/content 不能为空');
        const kindList = ['meme', 'fact', 'lookup', 'rule', 'other'];
        const kind = kindList.includes(args?.kind) ? args.kind : 'other';
        const authorityList = ['admin', 'member', 'model', 'external'];
        const authority = authorityList.includes(args?.authority) ? args.authority : 'model';
        const providedSource = typeof args?.source === 'string' ? args.source.trim() : '';
        const slug = title.replace(/\s+/g, '-').replace(/[\\/]/g, '-').slice(0, 80);
        const source = providedSource !== '' ? providedSource : 'kb:' + kind + ':' + slug;
        const confidence = Number.isFinite(Number(args?.confidence)) ? Number(args.confidence) : undefined;
        const pinned = args?.pinned === undefined ? undefined : Boolean(args.pinned);
        const wantsElevated = kind === 'rule' || authority === 'admin' || pinned === true;
        const canElevate = exec?.privilegedKnowledge === true
          || exec?.permissions?.privilegedKnowledge?.() === true
          || exec?.verifiedAdmin === true;
        if (wantsElevated && !canElevate) {
          throw new Error('knowledge_save: 仅已核验的管理员或资料维护员可写入 authority=admin、群规（kind=rule）或常驻置顶（pinned=true）知识');
        }
        const input = { peerScope, botId: owner, source, title, text: content, kind, authority };
        if (confidence !== undefined) input.confidence = confidence;
        if (pinned !== undefined) input.pinned = pinned;
        if (typeof args?.sourceUrl === 'string') input.sourceUrl = args.sourceUrl;
        if (typeof args?.fetchedAt === 'string') input.fetchedAt = args.fetchedAt;
        const result = kb.ingest(input);
        log.info?.('knowledge_save: ' + source + ' -> ' + (result && result.docId));
        const doc = result && result.doc ? result.doc : null;
        return {
          ok: true,
          docId: Number(result && result.docId) || 0,
          chunks: Number(result && result.chunks) || 0,
          changed: !!(result && result.changed),
          kind: doc && doc.kind ? doc.kind : kind,
          pinned: doc && typeof doc.pinned === 'boolean' ? doc.pinned : (pinned === undefined ? kind === 'rule' : pinned),
        };
      },
    },
  ];
}

/** member_lookup / member_note / group_info */
const GROUP_INFO_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

function buildMemberTools({ db, members, botId, appId = '', getBot, manager, logger }) {
  const log = logger || console;
  const owner = String(botId || '');
  const lastRefreshAt = new Map();
  const affinityLabels = ['警惕', '一般', '普通', '亲近', '很亲近'];

  return [
    {
      name: 'member_lookup',
      description: "Look up the current group's member library (SQLite, authoritative). "
        + 'Defaults to members of the CURRENT group only (with per-group nickname). '
        + 'Call with no arguments to LIST the current group roster; pass nickname for a keyword search (matches group card, QQ nickname, or note); '
        + 'pass openid for an exact match. Do NOT read legacy v1 json files on disk for member data.',
      parameters: {
        type: 'object',
        properties: {
          openid: { type: 'string', description: 'Member openid (exact).' },
          nickname: { type: 'string', description: 'Group card name or QQ nickname keyword when openid is unknown.' },
          all: { type: 'boolean', description: 'List the current group roster (ignores openid/nickname). No-arg call also lists.' },
          limit: { type: 'integer', description: 'Max matches (1-20, default 5).' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            results: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  openid: { type: 'string' },
                  nickname: { type: 'string' },
                  groupNickname: { type: 'string' },
                  groupRole: { type: 'string', enum: ['owner', 'admin', 'member'] },
                  nicknames: { type: 'array', items: { type: 'string' } },
                  affinity: { type: 'string' },
                  note: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                },
                required: ['openid'],
                additionalProperties: false,
              },
            },
            total: { type: 'integer', description: 'Total members in the current group (list mode).' },
          },
          required: ['results'],
          additionalProperties: false,
        },
        render: (_args, value) => {
          const rows = Array.isArray(value.results) ? value.results : [];
          const total = Number(value.total);
          const suffix = Number.isFinite(total) && total > rows.length ? '（本群共收录 ' + total + ' 人，这里列前 ' + rows.length + ' 个）' : '';
          if (rows.length === 0) return [{ type: 'text', text: '本群没有找到该群友。' + suffix }];
          return [{
            type: 'text',
            text: rows.map((row) => {
              const primary = row.groupNickname || row.nickname || '(无昵称)';
              const roleBadge = row.groupRole === 'owner' ? '（群主）' : row.groupRole === 'admin' ? '（群管）' : '';
              const qqAlias = row.groupNickname && row.nickname && row.groupNickname !== row.nickname ? '（QQ昵称：' + row.nickname + '）' : '';
              const extras = [];
              if (row.affinity) extras.push('关系 ' + row.affinity);
              if (row.tags && row.tags.length) extras.push('[' + row.tags.join('、') + ']');
              if (row.note) extras.push(row.note);
              return '- ' + primary + roleBadge + qqAlias + (extras.length ? '：' + extras.join('；') : '');
            }).join('\n') + suffix,
          }];
        },
      },
      async execute(args, exec) {
        const peerScope = resolveScopedPeer(manager, exec, '资料工具');
        const isGroup = peerScope.startsWith('group:');
        const rowOf = (row) => {
          const profile = row.profileJson && typeof row.profileJson === 'object' ? row.profileJson : {};
          const groupNickname = (isGroup ? (row.groupNickname || row.groupNicknames?.[peerScope]) : '') || '';
          const groupRole = (isGroup ? (row.groupRole || row.groupRoles?.[peerScope]) : '') || '';
          const aff = profile.affinity && typeof profile.affinity === 'object' ? profile.affinity : null;
          const level = aff && Number.isFinite(Number(aff.level))
            ? Math.max(-2, Math.min(2, Math.round(Number(aff.level))))
            : 0;
          const affinity = aff && (level !== 0 || (typeof aff.note === 'string' && aff.note.trim()))
            ? affinityLabels[level + 2] + (aff.note ? '（' + String(aff.note).trim().slice(0, 30) + '）' : '')
            : '';
          return {
            openid: row.openid,
            nickname: row.nickname || '',
            ...(groupNickname ? { groupNickname } : {}),
            ...(groupRole === 'owner' || groupRole === 'admin' || groupRole === 'member' ? { groupRole } : {}),
            ...(Array.isArray(profile.nicknames) && profile.nicknames.length ? { nicknames: profile.nicknames.slice(0, 4).map(String) } : {}),
            ...(affinity ? { affinity } : {}),
            note: row.note || '',
            tags: Array.isArray(profile.tags) ? profile.tags.slice(0, 6) : [],
          };
        };
        const openid = typeof args?.openid === 'string' ? args.openid.trim() : '';
        const listAll = args?.all === true || (openid === '' && (typeof args?.nickname !== 'string' || args.nickname.trim() === ''));
        const filterOpts = isGroup ? { peer: peerScope } : {};
        const total = Number(members.count ? members.count({ peerScope, botId: owner, ...filterOpts }) : 0) || 0;
        if (!listAll && openid !== '') {
          const one = members.get({ peerScope, botId: owner, openid });
          if (!one) return { results: [], total };
          // 群聊中仅允许查本群出现过的成员，防止跨群串人
          if (isGroup && Array.isArray(one.groups) && one.groups.length > 0 && !one.groups.includes(peerScope)) {
            return { results: [], total };
          }
          return { results: [rowOf(one)], total };
        }
        const query = typeof args?.nickname === 'string' ? args.nickname.trim() : '';
        const rows = members.list({ peerScope, botId: owner, ...filterOpts, query, limit: clampInt(args?.limit, 1, 20, listAll ? 20 : 5) }) || [];
        return { results: rows.map(rowOf), total };
      },
    },
    {
      name: 'group_info',
      description: 'Get basic information about the CURRENT QQ group (name, QQ official group name, intro/memo, member count, owner, and recorded roster count). Strictly scoped to the current conversation; cannot inspect other groups.',
      parameters: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: 'Optional: attempt to refresh live info from QQ platform (rate-limited).' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            peer: { type: 'string' },
            kind: { type: 'string' },
            groupOpenid: { type: 'string' },
            name: { type: 'string' },
            qqGroupName: { type: 'string' },
            groupMemo: { type: 'string' },
            memberNum: { type: 'integer' },
            ownerOpenid: { type: 'string' },
            ownerName: { type: 'string' },
            recordedMembers: { type: 'integer' },
          },
          required: ['peer', 'kind'],
          additionalProperties: false,
        },
        render: (_args, value) => {
          if (value.kind !== 'group') {
            return [{ type: 'text', text: '当前是私聊会话（' + value.peer + '），没有群聊信息。' }];
          }
          const lines = [];
          const display = value.name || value.qqGroupName || value.groupOpenid || value.peer;
          lines.push('当前群聊：' + display + (value.groupOpenid ? '（group_openid: ' + value.groupOpenid + '）' : ''));
          if (value.qqGroupName && value.qqGroupName !== value.name) lines.push('QQ 群名：' + value.qqGroupName);
          if (value.groupMemo) lines.push('群简介：' + value.groupMemo);
          if (typeof value.memberNum === 'number') lines.push('群成员数：' + value.memberNum + ' 人');
          if (typeof value.recordedMembers === 'number') lines.push('群友库已收录本群活跃成员：' + value.recordedMembers + ' 人');
          if (value.ownerName || value.ownerOpenid) {
            lines.push('群主：' + (value.ownerName || value.ownerOpenid));
          }
          return [{ type: 'text', text: lines.join('\n') }];
        },
      },
      async execute(args, exec) {
        const peerScope = resolveScopedPeer(manager, exec, 'group_info');
        const parsed = parsePeer(peerScope);
        if (!parsed || parsed.type !== 'group') {
          return { peer: peerScope, kind: parsed?.type || 'c2c' };
        }
        const convStore = db ? createConversationsStore({ db }) : null;
        let conv = convStore ? convStore.getConversation(owner, peerScope) : null;
        const liveBot = typeof getBot === 'function' ? getBot() : null;
        const nowTs = Date.now();
        const prevSync = lastRefreshAt.get(peerScope) || 0;
        const wantsRefresh = (args?.refresh === true || !conv?.meta?.syncedAt)
          && (nowTs - prevSync >= GROUP_INFO_REFRESH_COOLDOWN_MS);
        if (wantsRefresh && db && liveBot?.api && typeof liveBot.api.get === 'function') {
          lastRefreshAt.set(peerScope, nowTs);
          try {
            const synced = await syncPeerInfo({ bot: liveBot, db, members, botId: owner, appId, peer: peerScope, fillEmptyName: true });
            if (synced?.conversation) conv = synced.conversation;
          } catch { /* 平台接口失败时沿用本地缓存 */ }
        }
        const meta = conv?.meta || {};
        const recordedMembers = Number(members.count ? members.count({ botId: owner, peer: peerScope }) : 0) || 0;
        let ownerName = '';
        if (meta.ownerOpenid && typeof members.get === 'function') {
          try {
            const ownerMember = members.get({ botId: owner, openid: meta.ownerOpenid });
            ownerName = ownerMember?.groupNicknames?.[peerScope] || ownerMember?.nickname || '';
          } catch { /* ignore */ }
        }
        return {
          peer: peerScope,
          kind: 'group',
          groupOpenid: parsed.id,
          ...(conv?.name ? { name: conv.name } : {}),
          ...(meta.qqGroupName ? { qqGroupName: meta.qqGroupName } : {}),
          ...(meta.groupMemo ? { groupMemo: meta.groupMemo } : {}),
          ...(typeof meta.memberNum === 'number' ? { memberNum: meta.memberNum } : {}),
          ...(meta.ownerOpenid ? { ownerOpenid: meta.ownerOpenid } : {}),
          ...(ownerName ? { ownerName } : {}),
          recordedMembers,
        };
      },
    },
    {
      name: 'member_note',
      description: 'Add/update a note or nickname for a group member (current conversation scope).',
      parameters: {
        type: 'object',
        properties: {
          openid: { type: 'string', description: 'Member openid (required).' },
          nickname: { type: 'string', description: 'Nickname to remember.' },
          note: { type: 'string', description: 'Free-form note (max 2000 chars).' },
        },
        required: ['openid'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, created: { type: 'boolean' }, openid: { type: 'string' } },
          required: ['ok', 'openid'],
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: value.created ? '已加入群友库：' + value.openid : '已更新群友备注：' + value.openid }],
      },
      async execute(args, exec) {
        const peerScope = resolveScopedPeer(manager, exec, '资料工具');
        const openid = typeof args?.openid === 'string' ? args.openid.trim() : '';
        if (openid === '') throw new Error('member_note: openid 不能为空');
        const input = { peerScope, botId: owner, openid };
        if (typeof args?.nickname === 'string' && args.nickname.trim() !== '') input.nickname = args.nickname.trim();
        if (typeof args?.note === 'string' && args.note.trim() !== '') input.note = args.note.trim();
        const saved = members.upsert(input);
        log.info?.('member_note: ' + openid);
        return { ok: true, created: saved.created === true, openid };
      },
    },
  ];
}

/**
 * 创建数据类工具定义。
 * @param {object} deps
 * @param {object} [deps.memory] runtime.memory
 * @param {object} [deps.kb] runtime.kb
 * @param {object} [deps.members] runtime.members
 * @param {string} deps.botId
 * @param {object} deps.manager 会话适配器（findByAgent -> record.peer）
 * @param {object} [deps.logger]
 * @returns {object[]}
 */
export function createDataTools({ db, memory, kb, members, messages, botId, appId = '', getBot, manager, resolvePeer, logger } = {}) {
  const out = [];
  if (memory && typeof memory.save === 'function' && typeof memory.search === 'function') {
    try { out.push(...buildMemoryTools({ memory, botId, manager, logger })); } catch (err) {
      warn(logger, 'memory 工具定义构造失败: ' + errText(err));
    }
  }
  if (kb && typeof kb.search === 'function' && typeof kb.ingest === 'function') {
    try { out.push(...buildKnowledgeTools({ kb, botId, manager, logger })); } catch (err) {
      warn(logger, 'knowledge 工具定义构造失败: ' + errText(err));
    }
  }
  if (members && typeof members.upsert === 'function' && typeof members.list === 'function') {
    try { out.push(...buildMemberTools({ db, members, botId, appId, getBot, manager, logger })); } catch (err) {
      warn(logger, 'member 工具定义构造失败: ' + errText(err));
    }
  }
  // 消息流水检索（L0）：memory 是「提炼后的结论」，这里是「原始记录」，互为补充
  if (messages && typeof messages.search === 'function' && typeof messages.list === 'function') {
    try { out.push(...buildHistoryTools({ messages, botId, resolvePeer, logger })); } catch (err) {
      warn(logger, '历史消息工具定义构造失败: ' + errText(err));
    }
  }
  return out;
}

export default createDataTools;
