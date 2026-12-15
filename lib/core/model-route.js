/**
 * 归一化模型路由：provider 与 model 必须同时非空才算有效。
 * @param {object|null} value
 * @returns {{provider:string, model:string}|null}
 */
export function normalizeRoute(value) {
  if (!value || typeof value !== 'object') return null;
  const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (provider === '' || model === '') return null;
  return { provider, model };
}

/** 已完成回合的自动提炼沿用实际请求的模型。 */
export function resolveRecordRoute(record) {
  try {
    return normalizeRoute(record?.agent?.session?.requestHeader?.()?.config);
  } catch {
    return null;
  }
}

/** 发送前的图片检查和手动提炼使用当前选择。仅旧接口回退到上次请求。 */
export function currentRecordRoute(record) {
  try {
    const model = record?.agent?.model;
    return typeof model?.current === 'function'
      ? normalizeRoute(model.current())
      : resolveRecordRoute(record);
  } catch {
    return null;
  }
}
