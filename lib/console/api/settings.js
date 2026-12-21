/**
 * console/api/settings —— GET/PUT /api/settings：分层设置的读写（?bot= 指定 bot 层视角）。
 *
 * GET 返回扁平点号键 values（与 /api/schema items[].key 对齐）；
 * PUT 接受扁平点号键 / 嵌套对象 / {values:{...}} 三种写法，
 * 经 core/config patchSettings 按 scope（global/bot/profile）自动分流归一化。
 */
import { leafPaths, SECRET_MASK, stripUnchangedSecretDoc } from '../../core/config/schema.js';
import { embeddingEndpoint } from '../../core/memory/embedder.js';
import {
  requireConfig, flattenSettings, toNestedSettings, guard, badRequest, notFound, queryString, audit,
  diffAuditChanges, formatAuditDetail, policySource,
} from './helpers.js';

function readSchema(config) {
  const payload = guard(() => config.schema()) || {};
  return Array.isArray(payload.items) ? payload.items : [];
}

function resolveBotId(ctx) {
  return queryString(ctx.query, 'bot') || '';
}

function assertBotExists(config, botId) {
  if (botId === '') return;
  const bot = guard(() => config.getBot(botId));
  if (!bot) throw notFound('bot 不存在: ' + botId);
}

function maskSecretValues(items, values) {
  const out = { ...values };
  for (const item of items) {
    if (item && item.secret === true && typeof out[item.key] === 'string' && out[item.key] !== '') {
      out[item.key] = SECRET_MASK;
    }
  }
  return out;
}

function getSettings(ctx) {
  const config = requireConfig(ctx.deps);
  const botId = resolveBotId(ctx);
  assertBotExists(config, botId);
  const items = readSchema(config);
  const effective = guard(() => config.getSettings(botId));
  return { botId, ...policySource(ctx.deps,botId), values: maskSecretValues(items, flattenSettings(items, effective)) };
}

function putSettings(ctx) {
  const config = requireConfig(ctx.deps);
  const botId = resolveBotId(ctx);
  assertBotExists(config, botId);
  const items = readSchema(config);
  const rawPatch = toNestedSettings(ctx.body, items);
  const patch = stripUnchangedSecretDoc(rawPatch);
  if (rawPatch.embedding && typeof rawPatch.embedding.baseUrl === 'string') {
    const currentEffective = guard(() => config.getSettings(botId)) || {};
    const oldUrl = currentEffective.embedding && typeof currentEffective.embedding.baseUrl === 'string'
      ? currentEffective.embedding.baseUrl
      : '';
    const changed = embeddingEndpoint(rawPatch.embedding.baseUrl) !== embeddingEndpoint(oldUrl);
    const hasExplicitNewKey = typeof rawPatch.embedding.apiKey === 'string'
      && rawPatch.embedding.apiKey.trim() !== ''
      && rawPatch.embedding.apiKey.trim() !== SECRET_MASK;
    if (changed && !hasExplicitNewKey) {
      if (!patch.embedding || typeof patch.embedding !== 'object') patch.embedding = {};
      patch.embedding.apiKey = '';
    }
  }
  if (Object.keys(patch).length === 0) {
    const effective = guard(() => config.getSettings(botId));
    return { botId, ...policySource(ctx.deps,botId), values: maskSecretValues(items, flattenSettings(items, effective)), warnings: [], profileId: null };
  }
  // 系统级设置必须走 /api/system/settings（那里有路径校验、open 二次确认与热更）。
  const systemKeys = new Set(items.filter((item) => String(item.section || '').startsWith('system.')).map((item) => item.key));
  for (const leaf of leafPaths(patch)) {
    const hit = [...systemKeys].find((key) => leaf === key || leaf.startsWith(key + '.'));
    if (hit) throw badRequest('系统级设置请使用「系统 → 系统设置」保存（' + leaf + '）', 'use_system_settings');
  }
  const beforeEffective = guard(() => config.getSettings(botId)) || {};
  const result = guard(() => config.patchSettings(botId, patch)) || {};
  const effective = result.settings || guard(() => config.getSettings(botId));
  if (patch.embedding) {
    try { ctx.deps?.memoryVectors?.invalidate?.(); } catch { /* ignore */ }
  }
  const changes = diffAuditChanges(beforeEffective, effective, { keys: leafPaths(patch) });
  audit(ctx.deps, {
    kind: 'settings.patch',
    botId: botId || null,
    detail: formatAuditDetail({
      target: botId || '(global)',
      summary: '修改设置（变更 ' + changes.length + ' 项）',
      changes,
    }),
  });
  return {
    botId,
    ...policySource(ctx.deps,botId),
    values: maskSecretValues(items, flattenSettings(items, effective)),
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    profileId: result.profileId ?? null,
  };
}

export const routes = [
  { method: 'GET', path: '/api/settings', handler: getSettings },
  { method: 'PUT', path: '/api/settings', handler: putSettings },
];
