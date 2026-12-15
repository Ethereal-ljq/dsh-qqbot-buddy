const FIELDS = ['inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens'];

/** 只保留短路由名称，排除路径、端点、查询串及常见密钥形式。 */
export function usageRoute(route) {
  const valid = value => typeof value === 'string' && value.length <= 128 && /^[\w-][\w.+-]*(?:\/[\w-][\w.+-]*)*$/.test(value)
    && !/(?:^|\/)(?:sk-|Bearer|ghp_|github_pat_)/i.test(value);
  try {
    const { provider, model } = route ?? {};
    return valid(provider) && valid(model) ? { provider, model } : null;
  } catch { return null; }
}

export function readUsage(usage) {
  const result = {};
  for (const key of FIELDS) {
    let value;
    try { value = usage?.[key]; } catch { continue; }
    if (Number.isSafeInteger(value) && value >= 0) result[key] = value;
  }
  return Object.keys(result).length ? result : null;
}

// 只对确实上报的字段求和，保留各自分母。缓存与推理分项不能反推 totalTokens。
export function groupUsage(samples) {
  const groups = new Map();
  for (const { source, modelRoute, usage } of samples) {
    const key = JSON.stringify([source, modelRoute]);
    if (!groups.has(key)) groups.set(key, { source, modelRoute, samples: 0, totals: {}, coverage: {} });
    const group = groups.get(key);
    group.samples++;
    for (const field of FIELDS) {
      if (usage?.[field] == null) continue;
      group.totals[field] = (group.totals[field] ?? 0) + usage[field];
      group.coverage[field] = (group.coverage[field] ?? 0) + 1;
    }
  }
  return [...groups.values()];
}
