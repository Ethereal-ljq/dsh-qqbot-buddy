/**
 * qq/access-log —— 最近被访问控制拦截的 openid（内存环形缓冲）。
 *
 * 为什么单独记：SDK 的 accessPolicy 在 flowRecorder 之前 ctx.stop()，
 * 被拦消息不会进消息流水，控制台原本没有地方能看到该放行谁。
 * 只放内存、按 openid+bot+kind 聚合次数，重启即清空（不把被拦者长期落库）。
 */

/**
 * @param {{limit?: number}} [options]
 * @returns {{push:Function, list:Function, drop:Function, clear:Function}}
 */
export function createAccessLog({ limit = 50 } = {}) {
  const max = Math.max(1, Number(limit) || 50);
  /** @type {Array<{openid:string,botId:string,kind:string,reason:string,at:number,count:number}>} */
  const items = [];

  function push(entry) {
    if (!entry || typeof entry !== 'object') return;
    const openid = typeof entry.openid === 'string' ? entry.openid.trim() : '';
    if (openid === '') return;
    const item = {
      openid,
      botId: typeof entry.botId === 'string' ? entry.botId : '',
      kind: entry.kind === 'group' ? 'group' : 'c2c',
      reason: String(entry.reason || '').slice(0, 200),
      at: Number(entry.at) || Date.now(),
      count: 1,
    };
    const existing = items.find((row) => row.openid === item.openid && row.botId === item.botId && row.kind === item.kind);
    if (existing) {
      existing.at = item.at;
      existing.count += 1;
      existing.reason = item.reason || existing.reason;
      items.sort((a, b) => b.at - a.at);
      return;
    }
    items.push(item);
    items.sort((a, b) => b.at - a.at);
    if (items.length > max) items.length = max;
  }

  function list({ limit: take = 20 } = {}) {
    const size = Math.max(1, Math.min(max, Number(take) || 20));
    return items.slice(0, size).map((row) => ({ ...row }));
  }

  function drop({ openid = '', kind = '', botId = '' } = {}) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const row = items[i];
      if (openid !== '' && row.openid !== openid) continue;
      if (kind !== '' && row.kind !== kind) continue;
      if (botId !== '' && row.botId !== botId) continue;
      items.splice(i, 1);
    }
  }

  function clear() {
    items.length = 0;
  }

  return { push, list, drop, clear };
}

export default createAccessLog;
