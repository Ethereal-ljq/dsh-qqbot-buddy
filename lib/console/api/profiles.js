/**
 * console/api/profiles —— 配置档（Profile）增删改查与激活（DESIGN-v2 §3 / §0.2）。
 *
 * Profile 只装可变策略（人设/模型/回复/工具策略），记忆与知识库按 bot 共享，切换 profile 不丢数据。
 * 创建 bot 时 core/config 会自动建一个默认 profile；最后一个 profile 不允许删除。
 */
import { leafPaths, maskSecretDoc, stripUnchangedSecretDoc, SECRET_MASK } from '../../core/config/schema.js';
import { embeddingEndpoint } from '../../core/memory/embedder.js';
import {
  requireConfig, guard, badRequest, notFound, asBool, queryString, audit, isPlainObject,
  diffAuditChanges, formatAuditDetail, policySource,
} from './helpers.js';

function sanitizeProfileDataPatch(rawData, existingData) {
  const cleaned = stripUnchangedSecretDoc(rawData);
  const rawEmb = rawData && typeof rawData === 'object' && rawData.embedding && typeof rawData.embedding === 'object'
    ? rawData.embedding
    : null;
  if (rawEmb && typeof rawEmb.baseUrl === 'string') {
    const oldUrl = existingData && existingData.embedding && typeof existingData.embedding.baseUrl === 'string'
      ? existingData.embedding.baseUrl
      : '';
    const changed = embeddingEndpoint(rawEmb.baseUrl) !== embeddingEndpoint(oldUrl);
    const hasExplicitNewKey = typeof rawEmb.apiKey === 'string'
      && rawEmb.apiKey.trim() !== ''
      && rawEmb.apiKey.trim() !== SECRET_MASK;
    // 更换 Embedding 地址且未显式提供新密钥时，强制清空旧密钥，防止把旧密钥发给新端点
    if (changed && !hasExplicitNewKey) {
      if (!cleaned.embedding || typeof cleaned.embedding !== 'object') cleaned.embedding = {};
      cleaned.embedding.apiKey = '';
    }
  }
  return cleaned;
}

function publicProfile(profile, source) {
  if (!profile || typeof profile !== 'object') return profile;
  return { ...profile, ...source, data: maskSecretDoc(profile.data) };
}

function listProfiles(ctx) {
  const config = requireConfig(ctx.deps);
  const botId = queryString(ctx.query, 'bot');
  if (botId) {
    const source = policySource(ctx.deps, botId);
    return (guard(() => config.listProfiles(botId)) || []).map(profile => publicProfile(profile, source));
  }
  const bots = guard(() => config.listBots()) || [];
  const out = [];
  for (const bot of bots) {
    const source = policySource(ctx.deps, bot.id);
    for (const profile of guard(() => config.listProfiles(bot.id)) || []) out.push(publicProfile(profile, source));
  }
  return out;
}

function getRawProfile(ctx) {
  const config = requireConfig(ctx.deps);
  const profile = guard(() => config.getProfile(ctx.params.id));
  if (!profile) throw notFound('配置档不存在: ' + ctx.params.id);
  return profile;
}

function getProfile(ctx) {
  const profile = getRawProfile(ctx);
  return publicProfile(profile, policySource(ctx.deps, profile.botId));
}

function createProfile(ctx) {
  const config = requireConfig(ctx.deps);
  const body = ctx.body || {};
  const botId = typeof body.botId === 'string' ? body.botId : '';
  if (botId === '') throw badRequest('缺少 botId');
  const bot = guard(() => config.getBot(botId));
  if (!bot) throw notFound('bot 不存在: ' + botId);
  const name = typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim() : '配置档';
  const data = isPlainObject(body.data) ? stripUnchangedSecretDoc(body.data) : {};
  let profile = guard(() => config.createProfile(botId, { name, data }));
  if (asBool(body.isDefault, false) && profile) profile = guard(() => config.activateProfile(profile.id));
  audit(ctx.deps, { kind: 'profile.create', botId, detail: name });
  return publicProfile(profile, policySource(ctx.deps, botId));
}

function updateProfile(ctx) {
  const config = requireConfig(ctx.deps);
  const existing = getRawProfile(ctx);
  const body = ctx.body || {};
  const patch = {};
  if (typeof body.name === 'string' && body.name.trim() !== '') patch.name = body.name.trim();
  if (isPlainObject(body.data)) patch.data = sanitizeProfileDataPatch(body.data, existing.data);
  if (body.isDefault !== undefined) patch.isDefault = asBool(body.isDefault, existing.isDefault);
  const expected = body.expected;
  if (expected !== undefined && (!isPlainObject(expected) || typeof expected.botId !== 'string' ||
      !Number.isSafeInteger(expected.updatedAt) || (expected.dailyTime !== undefined && typeof expected.dailyTime !== 'string'))) {
    throw badRequest('配置档版本无效，请刷新后重试。');
  }
  if (expected?.dailyTime !== undefined && (typeof patch.data?.daily?.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(patch.data.daily.time))) {
    throw badRequest('请输入有效的 24 小时时间。');
  }
  const profile = guard(() => config.updateProfile(existing.id, patch, expected));
  if (patch.data && patch.data.embedding) {
    try { ctx.deps?.memoryVectors?.invalidate?.(existing.botId); } catch { /* ignore */ }
  }
  const beforeDoc = { ...(existing.data || {}), name: existing.name, isDefault: Boolean(existing.isDefault) };
  const afterDoc = { ...(profile?.data || {}), name: profile?.name, isDefault: Boolean(profile?.isDefault) };
  const touchedKeys = [
    ...(patch.name !== undefined ? ['name'] : []),
    ...(patch.isDefault !== undefined ? ['isDefault'] : []),
    ...(patch.data ? leafPaths(patch.data) : []),
  ];
  const changes = diffAuditChanges(beforeDoc, afterDoc, touchedKeys.length > 0 ? { keys: touchedKeys } : {});
  audit(ctx.deps, {
    kind: 'profile.update',
    botId: existing.botId,
    detail: formatAuditDetail({
      target: existing.id,
      summary: (profile?.name || existing.name || existing.id) + '（变更 ' + changes.length + ' 项）',
      changes,
    }),
  });
  return publicProfile(profile, policySource(ctx.deps, existing.botId));
}

function activateProfile(ctx) {
  const config = requireConfig(ctx.deps);
  const existing = getRawProfile(ctx);
  const profile = guard(() => config.activateProfile(existing.id));
  audit(ctx.deps, { kind: 'profile.activate', botId: existing.botId, detail: existing.id });
  return publicProfile(profile, policySource(ctx.deps, existing.botId));
}

function deleteProfile(ctx) {
  const config = requireConfig(ctx.deps);
  const existing = getRawProfile(ctx);
  guard(() => config.deleteProfile(existing.id));
  audit(ctx.deps, {
    kind: 'profile.delete',
    botId: existing.botId,
    detail: formatAuditDetail({
      target: existing.id,
      summary: '删除配置档 ' + (existing.name || existing.id),
      changes: [{ field: 'name', before: existing.name || '', after: null }],
    }),
  });
  return { ok: true, id: existing.id };
}

export const routes = [
  { method: 'GET', path: '/api/profiles', handler: listProfiles },
  { method: 'POST', path: '/api/profiles', handler: createProfile },
  { method: 'GET', path: '/api/profiles/:id', handler: getProfile },
  { method: 'PATCH', path: '/api/profiles/:id', handler: updateProfile },
  { method: 'DELETE', path: '/api/profiles/:id', handler: deleteProfile },
  { method: 'POST', path: '/api/profiles/:id/activate', handler: activateProfile },
];
