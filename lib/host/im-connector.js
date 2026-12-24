/**
 * host/im-connector —— 官方 `@deepseek-ai/dsh-im-connector` 的可选只读探测。
 *
 * 背景：DSH 0.4 起用户可在同一 profile 中按需安装实验性 `@deepseek-ai/dsh-im-bundle`
 * （含 `@deepseek-ai/dsh-im-connector` 与 `@deepseek-ai/dsh-im-connector-qq`）。
 * 如果两个插件同时启用了同一个 QQ `appId`，双方会竞争同一套 WebSocket 网关并互相踢下线。
 *
 * 原则：
 *  - 零强依赖：通过 `getService(ctx, 'imConnector')` 可选探测，未安装时静默返回空；
 *  - 只读且永不接触密钥：仅读取 `list()` 与 `state(id)` 的公开元数据，绝不读取 `ctx.credentials`。
 */
import { getService } from './services.js';

function textOf(value) {
  return typeof value === 'string' ? value.trim() : (typeof value === 'number' ? String(value) : '');
}

function readStateKind(connector, id) {
  if (!connector || typeof connector.state !== 'function' || !id) return 'unknown';
  try {
    const state = connector.state(id);
    return typeof state?.kind === 'string' && state.kind !== '' ? state.kind : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 列出官方 `ctx.imConnector` 当前已登记的 QQ 机器人公開元数据（脱敏）。
 * @param {object} ctx Cordis 插件上下文
 * @returns {Array<{id:string, label:string, appId:string, satoriId:string, enabled:boolean, state:string}>}
 */
export function listImConnectorQqBots(ctx) {
  const connector = getService(ctx, 'imConnector');
  if (!connector || typeof connector.list !== 'function') return [];
  let rows;
  try {
    rows = connector.list();
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const bot of rows) {
    if (!bot || typeof bot !== 'object') continue;
    if (textOf(bot.platform).toLowerCase() !== 'qq') continue;
    const appId = textOf(bot.appId);
    if (!appId) continue;
    const id = textOf(bot.id);
    out.push({
      id,
      label: textOf(bot.label) || id || appId,
      appId,
      satoriId: textOf(bot.satoriId) || ('qq:' + appId),
      enabled: bot.enabled !== false,
      state: readStateKind(connector, id),
    });
  }
  return out;
}

/**
 * 检查某个 QQ `appId` 是否与官方 `ctx.imConnector` 中已启用的 QQ 机器人冲突。
 * @param {object} ctx Cordis 插件上下文
 * @param {string} appId Buddy 机器人的 QQ AppID
 * @returns {{id:string, label:string, appId:string, satoriId:string, state:string}|null}
 */
export function findImConnectorConflict(ctx, appId) {
  const target = textOf(appId);
  if (!target) return null;
  const hit = listImConnectorQqBots(ctx).find((item) => item.enabled && item.appId === target);
  if (!hit) return null;
  return {
    id: hit.id,
    label: hit.label,
    appId: hit.appId,
    satoriId: hit.satoriId,
    state: hit.state,
  };
}

export default { listImConnectorQqBots, findImConnectorConflict };
