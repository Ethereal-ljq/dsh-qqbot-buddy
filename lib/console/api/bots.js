/**
 * console/api/bots —— Bot 增删改查（DESIGN-v2 §3）。
 *
 * bot 是 QQ 应用本体 + 独立工作目录；appSecret 只写不读：
 * GET 一律返回 appSecret:'' + hasAppSecret，PATCH 中 appSecret 缺省或空串表示不改。
 */
import {
  requireConfig, queryString, publicBot, guard, guardAsync, badRequest, notFound, asBool, audit, HttpError,
  diffAuditChanges, formatAuditDetail,
} from './helpers.js';

import { sendAvatar } from './avatar.js';
import { createConversationsStore } from '../../core/conversations/store.js';

async function getAvatar(ctx) {
  const config = requireConfig(ctx.deps);
  const bot = guard(() => config.getBot(ctx.params.id));
  const image = bot && await ctx.deps.members?.avatars?.readBot(bot, queryString(ctx.query, 'v'));
  return sendAvatar(ctx, image);
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

function listBots(ctx) {
  const config = requireConfig(ctx.deps);
  const rows = guard(() => config.listBots()) || [];
  return rows.map(publicBot);
}

function getBot(ctx) {
  const config = requireConfig(ctx.deps);
  const bot = guard(() => config.getBot(ctx.params.id));
  if (!bot) throw notFound('bot 不存在: ' + ctx.params.id);
  return publicBot(bot);
}

function createBot(ctx) {
  const config = requireConfig(ctx.deps);
  const body = ctx.body || {};
  const name = text(body.name).trim();
  if (name === '') throw badRequest('bot 名称不能为空');
  const input = {
    name,
    appId: text(body.appId),
    appSecret: text(body.appSecret),
    approval: body.approval === true,
    enabled: asBool(body.enabled, true),
    cwd: text(body.cwd).trim(),
  };
  const bot = guard(() => config.createBot(input));
  audit(ctx.deps, { kind: 'bot.create', botId: bot?.id, detail: name });
  return publicBot(bot);
}

async function updateBot(ctx) {
  const config = requireConfig(ctx.deps);
  const id = ctx.params.id;
  const existing = guard(() => config.getBot(id));
  if (!existing) throw notFound('bot 不存在: ' + id);
  const body = ctx.body || {};
  const patch = {};
  if (typeof body.name === 'string' && body.name.trim() !== '') patch.name = body.name.trim();
  if (typeof body.appId === 'string') patch.appId = body.appId.trim();
  // 空串 = 保持原 secret 不变（避免前端脱敏表单误清空）
  if (typeof body.appSecret === 'string' && body.appSecret.trim() !== '') patch.appSecret = body.appSecret;
  if (body.enabled !== undefined) patch.enabled = asBool(body.enabled, existing.enabled);
  if (typeof body.cwd === 'string' && body.cwd.trim() !== '') patch.cwd = body.cwd.trim();
  const bot = guard(() => config.updateBot(id, patch));
  const host = ctx.deps?.getHost?.();
  if (existing.appId !== bot.appId) ctx.deps.members?.avatars?.dropBot(id);
  if (existing.enabled && !bot.enabled) {
    await guardAsync(() => host?.disposeRuntime?.(id));
  } else {
    guard(() => host?.refreshBot?.(id));
  }
  const changes = diffAuditChanges(existing, bot, { keys: ['name', 'appId', 'appSecret', 'enabled', 'cwd'] });
  audit(ctx.deps, {
    kind: 'bot.update',
    botId: id,
    detail: formatAuditDetail({
      target: id,
      summary: (bot?.name || existing.name || id) + '（变更 ' + changes.length + ' 项）',
      changes,
    }),
  });
  return publicBot(bot);
}

async function deleteBot(ctx) {
  const config = requireConfig(ctx.deps);
  const id = ctx.params.id;
  const existing = guard(() => config.getBot(id));
  if (!existing) throw notFound('bot 不存在: ' + id);
  const host = ctx.deps?.getHost?.();
  if (typeof host?.disposeRuntime === 'function') {
    try {
      await guardAsync(() => host.disposeRuntime(id, {
        removeBot: true,
        afterDispose: () => config.deleteBot(id),
      }));
    } catch (err) {
      host.refreshBot?.(id);
      throw err;
    }
  } else {
    guard(() => config.deleteBot(id));
  }
  ctx.deps.members?.avatars?.dropBot(id);
  ctx.deps.getRuntime?.()?.accessLog?.drop({ botId: id });
  ctx.deps.getRuntime?.()?.oneShot?.dropUsage?.(id);
  audit(ctx.deps, {
    kind: 'bot.delete',
    botId: id,
    detail: formatAuditDetail({
      target: id,
      summary: '删除机器人 ' + (existing.name || id),
      changes: [
        { field: 'name', before: existing.name || '', after: null },
        { field: 'appId', before: existing.appId || '', after: null },
      ],
    }),
  });
  return { ok: true, id };
}

function inboundTransport(ctx) {
  const id = ctx.params.id;
  if (!guard(() => requireConfig(ctx.deps).getBot(id))) throw notFound('bot 不存在: ' + id);
  return ctx.deps.getHost?.()?.runtimeOf?.(id)?.transport;
}

function armInboundProbe(ctx) {
  const scope = ctx.body?.scope;
  const marker = text(ctx.body?.marker);
  if (scope !== 'group' && scope !== 'c2c') throw badRequest('scope 必须是 group 或 c2c');
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(marker)) throw badRequest('marker 必须是 6–64 位字母、数字、下划线或连字符');
  const transport = inboundTransport(ctx);
  if (!transport?.ready || !transport.inboundProbe) {
    throw new HttpError(409, 'bot_not_ready', 'QQ 机器人尚未在线');
  }
  const result = transport.inboundProbe.arm(ctx.sid, { scope, marker });
  if (!result) throw new HttpError(409, 'probe_in_use', '该机器人的采样由另一个控制台会话使用');
  return result;
}

function readInboundProbe(ctx) {
  return inboundTransport(ctx)?.inboundProbe?.status(ctx.sid) || { status: 'idle' };
}

function cancelInboundProbe(ctx) {
  return inboundTransport(ctx)?.inboundProbe?.cancel(ctx.sid) || { status: 'idle' };
}

async function manageContext(ctx) {
  const host = ctx.deps.getHost?.();
  if (!host?.sessionCare) throw new HttpError(501, 'not_ready', '当前宿主没有提供会话维护功能。');
  const body = ctx.body ?? {};
  if (!['list', 'health', 'inspect', 'repair', 'cancel', 'compact'].includes(body.action)) throw badRequest('未知的会话操作。');
  let result;
  try { result = await host.sessionCare(ctx.params.id, body); }
  catch { throw new HttpError(500, 'context_failed', '无法核对会话状态，请刷新后检查。'); }
  if (result.error === 'missing') throw notFound('该会话已经释放或不属于当前机器人。');
  if (result.error === 'invalid') throw badRequest('每次请选择 1 到 10 个不同的会话。');
  if (result.error) throw new HttpError(409, 'context_changed', '会话状态已变化或暂不支持此操作，请重新检查。');
  return result;
}

export const routes = [
  { method: 'GET', path: '/api/bots/:id/context', handler: ctx => manageContext({ ...ctx, body: { action: 'list' } }) },
  { method: 'POST', path: '/api/bots/:id/context', handler: manageContext },
  { method: 'GET', path: '/api/bots', handler: listBots },
  { method: 'POST', path: '/api/bots', handler: createBot },
  { method: 'GET', path: '/api/bots/:id/avatar', handler: getAvatar },
  { method: 'GET', path: '/api/bots/:id', handler: getBot },
  { method: 'PATCH', path: '/api/bots/:id', handler: updateBot },
  { method: 'DELETE', path: '/api/bots/:id', handler: deleteBot },
  {
    method: 'GET', path: '/api/bots/:id/diagnostics',
    handler(ctx) {
      const transport = inboundTransport(ctx);
      const filterPeer = queryString(ctx.query, 'peer');
      const includeTexts = queryString(ctx.query, 'withTexts') === '1';
      const diagOpts = includeTexts ? { withTexts: true } : undefined;
      const snapshot = transport?.diagnostics?.(diagOpts) ?? { ready: false, counters: null, context: null };
      const sideUsage = ctx.deps.getRuntime?.()?.oneShot?.usageFor?.(ctx.params.id);
      let out = sideUsage ? { ...snapshot, sideUsage } : { ...snapshot };
      if (filterPeer && typeof transport?.diagnosticsPeerContext === 'function') {
        out = { ...out, context: transport.diagnosticsPeerContext(filterPeer, diagOpts) };
      }
      const includePeers = queryString(ctx.query, 'withPeers') === '1';
      if (includePeers && typeof transport?.diagnosticsSessionPeers === 'function') {
        const rawMap = transport.diagnosticsSessionPeers() || {};
        let names = new Map();
        try {
          if (ctx.deps.db) names = createConversationsStore({ db: ctx.deps.db }).groupNameMap(ctx.params.id);
        } catch { /* ignore */ }
        const sessionPeers = {};
        for (const [sid, peer] of Object.entries(rawMap)) {
          const shortId = peer.includes(':') ? peer.slice(peer.indexOf(':') + 1) : peer;
          const masked = shortId.length > 10 ? shortId.slice(0, 6) + '…' + shortId.slice(-4) : shortId;
          const label = names.get(peer) || (peer.startsWith('group:') ? '群 ' + masked : '私聊 ' + masked);
          sessionPeers[sid] = { peer, label };
        }
        out.sessionPeers = sessionPeers;
      }
      return out;
    },
  },
  { method: 'POST', path: '/api/bots/:id/inbound-probe', maxBodyBytes: 1024, handler: armInboundProbe },
  { method: 'GET', path: '/api/bots/:id/inbound-probe', handler: readInboundProbe },
  { method: 'DELETE', path: '/api/bots/:id/inbound-probe', handler: cancelInboundProbe },
];
