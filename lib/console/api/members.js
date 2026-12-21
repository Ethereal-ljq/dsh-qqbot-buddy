import { sendAvatar } from './avatar.js';
/**
 * console/api/members —— 群友库 CRUD（DESIGN-v2 §3）。
 *
 * 优先使用 deps.members（lib/index.js 装配的 runtime.members）；未装配时用 deps.db
 * 即时构造 core/members/store（store 无状态、等价），保证控制台独立可用。
 * bot 存在性用可选 deps.config 校验；写操作记 audit。
 */
import { createMembersStore } from '../../core/members/store.js';
import { createConversationsStore } from '../../core/conversations/store.js';
import {
  AFFINITY_MAX,
  AFFINITY_MIN,
  COOLDOWN_DAYS,
  MAX_CHANGES,
  MIN_SPEAKER_MESSAGES,
  WEEK_CAP,
  buildRelationPrompt,
} from '../../reports/relation.js';
import { routeOf } from '../../reports/daily.js';
import {
  badRequest, notFound, guard, queryString, queryInt, asInt, audit, safeCall, diffAuditChanges, formatAuditDetail,
} from './helpers.js';

function storeOf(ctx) {
  const injected = ctx.deps?.members;
  if (injected && typeof injected === 'object') return injected;
  return createMembersStore({ db: ctx.deps.db });
}

function appIdOf(ctx, botId) {
  const config = ctx.deps?.config;
  if (!config || typeof config.getBot !== 'function') return;
  const bot = guard(() => config.getBot(botId));
  if (!bot) throw notFound('bot 不存在: ' + botId);
  return bot.appId;
}

/** ?bot= 优先，其次 body.botId；缺 bot 视为 400。 */
function ownerOf(ctx) {
  const fromQuery = queryString(ctx.query, 'bot');
  const fromBody = typeof ctx.body?.botId === 'string' ? ctx.body.botId.trim() : '';
  const botId = fromQuery || fromBody;
  if (!botId) throw badRequest('缺少 bot 参数');
  return { botId, appId: appIdOf(ctx, botId) };
}

function groupNamesOf(ctx, botId) {
  try {
    return createConversationsStore({ db: ctx.deps.db }).groupNameMap(botId);
  } catch {
    return new Map();
  }
}

function view(store, member, appId, names = null) {
  const avatarToken = store.avatars?.token(member, appId);
  const groupEntries = Array.isArray(member.groups)
    ? member.groups.map(peer => ({
      peer,
      name: names?.get(peer) || '',
      ...(member.groupNicknames?.[peer] ? { groupNickname: member.groupNicknames[peer] } : {}),
      ...(member.groupRoles?.[peer] ? { groupRole: member.groupRoles[peer] } : {}),
    }))
    : [];
  const out = { ...member, groupEntries };
  return avatarToken ? { ...out, avatarToken } : out;
}

async function getAvatar(ctx) {
  const store = storeOf(ctx);
  const { botId, appId } = ownerOf(ctx);
  const id = asInt(ctx.params.id, NaN, { min: 1 });
  if (!Number.isFinite(id)) throw badRequest('成员 id 非法');
  const member = guard(() => store.get({ botId, id }));
  const avatars = store.avatars;
  const token = queryString(ctx.query, 'v');
  const image = member && await (avatars?.display ? avatars.display(member, appId, token) : avatars?.read(member, appId, token));
  return sendAvatar(ctx, image);
}

function listMembers(ctx) {
  const store = storeOf(ctx);
  const { botId, appId } = ownerOf(ctx);
  const limit = queryInt(ctx.query, 'limit', 100, { min: 1, max: 500 });
  const offset = queryInt(ctx.query, 'offset', 0, { min: 0, max: 1_000_000 });
  const query = queryString(ctx.query, 'q') || queryString(ctx.query, 'query') || '';
  const peer = queryString(ctx.query, 'peer') || '';
  const names = groupNamesOf(ctx, botId);
  return guard(() => store.list({ botId, peer, limit, offset, query })).map(member => view(store, member, appId, names));
}

function listMemberGroups(ctx) {
  const store = storeOf(ctx);
  const { botId } = ownerOf(ctx);
  const names = groupNamesOf(ctx, botId);
  const groups = typeof store.listGroups === 'function' ? guard(() => store.listGroups(botId)) : [];
  return {
    botId,
    groups: groups.map(g => ({ ...g, name: names.get(g.peer) || '' })),
  };
}

function getMember(ctx) {
  const store = storeOf(ctx);
  const { botId, appId } = ownerOf(ctx);
  const id = asInt(ctx.params.id, NaN, { min: 1 });
  if (!Number.isFinite(id)) throw badRequest('成员 id 非法');
  const member = guard(() => store.get({ botId, id }));
  if (!member) throw notFound('成员不存在: ' + id);
  return view(store, member, appId, groupNamesOf(ctx, botId));
}

function upsertMember(ctx) {
  const body = ctx.body || {};
  const store = storeOf(ctx);
  const { botId, appId } = ownerOf(ctx);
  const openid = typeof body.openid === 'string' ? body.openid.trim() : '';
  if (openid === '') throw badRequest('缺少 openid');
  const profileJson = body.profileJson !== undefined ? body.profileJson : body.profile;
  const member = guard(() => store.upsert({
    botId,
    openid,
    nickname: body.nickname,
    note: body.note,
    profileJson,
  }));
  audit(ctx.deps, { kind: 'member.upsert', botId, detail: openid });
  return view(store, member, appId);
}

function updateMember(ctx) {
  const body = ctx.body || {};
  const store = storeOf(ctx);
  const { botId, appId } = ownerOf(ctx);
  const id = asInt(ctx.params.id, NaN, { min: 1 });
  if (!Number.isFinite(id)) throw badRequest('成员 id 非法');
  const before = typeof store.get === 'function' ? safeCall(() => store.get({ botId, id }), null) : null;
  const member = guard(() => store.update({
    botId,
    id,
    nickname: body.nickname,
    note: body.note,
    profileJson: body.profileJson !== undefined ? body.profileJson : body.profile,
  }));
  if (!member) throw notFound('成员不存在: ' + id);
  const changes = before ? diffAuditChanges(before, member, { keys: ['nickname', 'note', 'profileJson'] }) : [];
  audit(ctx.deps, {
    kind: 'member.update',
    botId,
    detail: formatAuditDetail({
      target: 'member#' + id,
      summary: (member.nickname || member.openid || ('#' + id)) + '（变更 ' + changes.length + ' 项）',
      changes,
    }),
  });
  return view(store, member, appId);
}

function removeMember(ctx) {
  const store = storeOf(ctx);
  const { botId } = ownerOf(ctx);
  const id = asInt(ctx.params.id, NaN, { min: 1 });
  if (!Number.isFinite(id)) throw badRequest('成员 id 非法');
  const before = typeof store.get === 'function' ? safeCall(() => store.get({ botId, id }), null) : null;
  const result = guard(() => store.remove({ botId, id }));
  if (!result || result.removed !== true) throw notFound('成员不存在: ' + id);
  audit(ctx.deps, {
    kind: 'member.remove',
    botId,
    detail: formatAuditDetail({
      target: 'member#' + id,
      summary: '删除群友 ' + ((before && (before.nickname || before.openid)) || ('#' + id)),
      changes: before
        ? [
          { field: 'nickname', before: before.nickname || '', after: null },
          { field: 'note', before: before.note || '', after: null },
        ]
        : [],
    }),
  });
  return { ok: true, removed: true, id };
}

/** GET /api/members/relation-prompt?bot= —— 只读返回群友关系增量评估提示词与防刷分规则。 */
function getRelationPrompt(ctx) {
  const botId = queryString(ctx.query, 'bot');
  const config = ctx.deps?.config;
  let effective = {};
  if (botId && config && typeof config.getEffectiveSettings === 'function') {
    effective = safeCall(() => config.getEffectiveSettings(botId, '') || {}, {});
  } else if (config && typeof config.getSettings === 'function') {
    effective = safeCall(() => config.getSettings('') || {}, {});
  }
  const rel = effective && typeof effective.relation === 'object' && effective.relation !== null ? effective.relation : {};
  const enabled = rel.enabled === undefined ? Boolean(effective['relation.enabled']) : Boolean(rel.enabled);
  const allowManual = rel.allowManual === undefined ? Boolean(effective['relation.allowManual']) : Boolean(rel.allowManual);
  const chatRoute = routeOf(effective);
  const prompt = buildRelationPrompt({
    day: 'YYYY-MM-DD',
    candidates: [
      {
        openid: 'OPENID_SAMPLE',
        name: '群友A',
        level: 0,
        rows: [
          { content: '谢谢小助手刚才帮我查的资料！' },
        ],
      },
    ],
  });
  return {
    botId: botId || '',
    enabled,
    allowManual,
    chatRoute,
    effectiveRoute: routeOf(effective, 'relation'),
    rules: {
      levelMin: AFFINITY_MIN,
      levelMax: AFFINITY_MAX,
      cooldownDays: COOLDOWN_DAYS,
      weekCap: WEEK_CAP,
      maxChanges: MAX_CHANGES,
      minSpeakerMessages: MIN_SPEAKER_MESSAGES,
    },
    prompt,
  };
}

export const routes = [
  { method: 'GET', path: '/api/members', handler: listMembers },
  { method: 'POST', path: '/api/members', handler: upsertMember },
  // 固定路径位于 /api/members/:id 之前
  { method: 'GET', path: '/api/members/groups', handler: listMemberGroups },
  { method: 'GET', path: '/api/members/relation-prompt', handler: getRelationPrompt },
  { method: 'GET', path: '/api/members/:id/avatar', handler: getAvatar },
  { method: 'GET', path: '/api/members/:id', handler: getMember },
  { method: 'PATCH', path: '/api/members/:id', handler: updateMember },
  { method: 'DELETE', path: '/api/members/:id', handler: removeMember },
];
