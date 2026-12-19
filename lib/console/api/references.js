import { IMAGE_LIMIT } from '../../core/imagegen.js';
import {
  botReference, profileReference, profileReferenceState, profileReferenceTokens,
  referenceTokens, REFERENCE_LABELS, writeProfileReference, writeReference,
} from '../../core/bot-references.js';
import { sniffImageMediaType } from '../../tools/vision.js';
import { audit, badRequest, HttpError, notFound, notReady, queryString, requireConfig } from './helpers.js';
import { sendAvatar } from './avatar.js';

function owner(ctx) {
  const bot = requireConfig(ctx.deps).getBot(ctx.params.id);
  if (!bot) throw notFound('机器人不存在');
  if (ctx.params.slot && !Object.hasOwn(REFERENCE_LABELS, ctx.params.slot)) throw badRequest('未知的参考形象');
  return bot;
}

function profileOwner(ctx) {
  const config = requireConfig(ctx.deps);
  const profile = config.getProfile(ctx.params.id);
  if (!profile) throw notFound('配置档不存在');
  const bot = config.getBot(profile.botId);
  if (!bot) throw notFound('机器人不存在');
  if (ctx.params.slot && !Object.hasOwn(REFERENCE_LABELS, ctx.params.slot)) throw badRequest('未知的参考形象');
  return { profile, bot };
}

async function decodeImage(ctx, data) {
  if (typeof data !== 'string' || !data || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw badRequest('图片数据无效');
  const bytes = Buffer.from(data, 'base64');
  const mediaType = sniffImageMediaType(bytes);
  if (bytes.length > IMAGE_LIMIT || !mediaType || mediaType === 'image/gif') throw badRequest('请选择 10 MiB 内的 PNG、JPEG 或 WebP 图片');
  const store = ctx.deps.getAttachments?.();
  if (!store?.saveImage || !store?.readImage) throw notReady('当前宿主未提供图片附件服务');
  try {
    const ref = await store.saveImage({ data: bytes, mediaType });
    const stored = await store.readImage(ref);
    if (!ref.width || !ref.height || !stored.data?.length || stored.data.length > IMAGE_LIMIT ||
        !['image/png','image/jpeg','image/webp'].includes(ref.mediaType) || sniffImageMediaType(stored.data) !== ref.mediaType) throw Error();
    return { type: ref.mediaType, bytes: stored.data };
  } catch { throw badRequest('无法解码参考图，请换一张清晰的静态图片。'); }
}

async function update(ctx) {
  const bot = owner(ctx);
  const { slot } = ctx.params;
  const { appId, expected, data, remove } = ctx.body || {};
  const conflict = () => new HttpError(409, 'reference_changed', '机器人或形象已变化，请刷新后再试。');
  if (appId !== bot.appId || typeof expected !== 'string' || referenceTokens(ctx.deps.db, bot.id)[slot] !== expected) throw conflict();
  const image = remove === true ? undefined : await decodeImage(ctx, data);
  const tokens = writeReference(ctx.deps.db, bot, slot, expected, image);
  if (!tokens) throw conflict();
  audit(ctx.deps, { kind: 'bot.reference', botId: bot.id, detail: (image ? '保存' : '移除') + REFERENCE_LABELS[slot] });
  return tokens;
}

async function updateProfileRef(ctx) {
  const { profile, bot } = profileOwner(ctx);
  const { slot } = ctx.params;
  const { appId, expected, data, remove } = ctx.body || {};
  const conflict = () => new HttpError(409, 'reference_changed', '配置档或形象已变化，请刷新后再试。');
  if (appId !== bot.appId || typeof expected !== 'string' || profileReferenceTokens(ctx.deps.db, profile.id)[slot] !== expected) throw conflict();
  const image = remove === true ? undefined : await decodeImage(ctx, data);
  const state = writeProfileReference(ctx.deps.db, bot, profile.id, slot, expected, image);
  if (!state) throw conflict();
  audit(ctx.deps, {
    kind: 'profile.reference',
    botId: bot.id,
    detail: (profile.name || profile.id) + ' · ' + (image ? '覆盖' : '恢复继承') + REFERENCE_LABELS[slot],
  });
  return { profileId: profile.id, botId: bot.id, appId: bot.appId, ...state };
}

const botPath = '/api/bots/:id/references';
const profilePath = '/api/profiles/:id/references';
const maxBodyBytes = Math.ceil(IMAGE_LIMIT / 3) * 4 + 2048;

export const routes = [
  { method: 'GET', path: botPath, handler: ctx => referenceTokens(ctx.deps.db, owner(ctx).id) },
  { method: 'POST', path: botPath + '/:slot', handler: update, maxBodyBytes },
  { method: 'GET', path: botPath + '/:slot', handler(ctx) {
    const image = botReference(ctx.deps.db, owner(ctx).id, ctx.params.slot, queryString(ctx.query, 'v'));
    if (!image) throw notFound('参考形象不存在');
    return sendAvatar(ctx, image);
  } },
  { method: 'GET', path: profilePath, handler(ctx) {
    const { profile, bot } = profileOwner(ctx);
    return { profileId: profile.id, botId: bot.id, appId: bot.appId, ...profileReferenceState(ctx.deps.db, bot.id, profile.id) };
  } },
  { method: 'POST', path: profilePath + '/:slot', handler: updateProfileRef, maxBodyBytes },
  { method: 'GET', path: profilePath + '/:slot', handler(ctx) {
    const { profile } = profileOwner(ctx);
    const image = profileReference(ctx.deps.db, profile.id, ctx.params.slot, queryString(ctx.query, 'v'));
    if (!image) throw notFound('配置档参考形象不存在');
    return sendAvatar(ctx, image);
  } },
];
