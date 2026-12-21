/**
 * console/api/helpers —— HTTP 错误、响应整形、配置/服务降级的共享工具。
 *
 * 约定（DESIGN-v2 §3）：2xx 返回裸数据；错误统一 {error:{code,message}}。
 * 配置层（core/config）与服务层（kb/memory/toolsDiscover/runtime）都由 deps 注入，
 * 未装配时降级为空态或 501，而不是 import 不存在的模块。
 */
import { getPath, setPath, deepMerge, leafPaths, isSecretKey, SECRET_MASK } from '../../core/config/schema.js';

/** 原接口仍提供历史值。切换后，只有指定会话的预览才能说明生效权限。 */
export function policySource(deps, botId) {
  if (!botId || !deps.db) return {};
  const mode = deps.db.prepare('SELECT mode FROM bot_policy_state WHERE bot_id=?').get(botId)?.mode;
  return mode && mode !== 'legacy' ? { permissionSource: {
    mode, historical: true, preview: '/api/permissions/preview',
  } } : {};
}

/** 携带 HTTP 状态与错误 code 的异常；server 统一转成 {error:{code,message}}。 */
export class HttpError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'HttpError';
    this.status = Number(status) || 500;
    this.code = String(code || 'internal_error');
    this.details = details;
  }
}

export const badRequest = (message, code = 'invalid_request') => new HttpError(400, code, message);
export const notFound = (message) => new HttpError(404, 'not_found', message);
export const notImplemented = (message) => new HttpError(501, 'not_implemented', message);
export const notReady = (message) => new HttpError(501, 'not_ready', message);

/** 是否普通对象（非 null/数组）。 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 宽容布尔（true/false/1/0/'true'/'false'）。 */
export function asBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

/** 整数解析 + 边界裁剪。 */
export function asInt(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

/** 从 URLSearchParams 取整数。 */
export function queryInt(query, name, fallback, options) {
  return asInt(query?.get?.(name), fallback, options);
}

/** 从 URLSearchParams 取非空字符串（空串归 null）。 */
export function queryString(query, name) {
  const value = query?.get?.(name);
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * 同步服务调用 → 把校验类异常转成 HttpError（404/400）。
 * 其他异常原样抛出，由 server 记日志并返回 500。
 */
export function guard(fn) {
  try {
    return fn();
  } catch (err) {
    throw mapServiceError(err);
  }
}

/** guard 的异步版本。 */
export async function guardAsync(fn) {
  try {
    return await fn();
  } catch (err) {
    throw mapServiceError(err);
  }
}

/** core/config 的 Error → HttpError 映射（不吞未知错误）。 */
export function mapServiceError(err) {
  if (err instanceof HttpError) return err;
  const message = String(err?.message || err || '未知错误');
  if (['profile_changed','policy_migrated'].includes(err?.code)) return new HttpError(409, err.code, message);
  // core/config 的「机器人数上限」用 409，便于前端提示先删机器人。
  if (err?.code === 'max_bots') return new HttpError(409, 'max_bots', message);
  if (message.includes('不存在')) return new HttpError(404, 'not_found', message);
  if (/(不能为空|非法|必须|至少|无法|需要|不能)/.test(message)) {
    return new HttpError(400, 'invalid_request', message);
  }
  return err;
}

/** 取配置服务；未装配时抛 501。 */
export function requireConfig(deps) {
  const config = deps?.config;
  if (!config || typeof config !== 'object') throw notReady('配置服务未装配（core/config）');
  return config;
}

/** bot 对外视图：脱敏 appSecret（只暴露 hasAppSecret）。 */
export function publicBot(bot) {
  if (!bot || typeof bot !== 'object') return null;
  const secret = typeof bot.appSecret === 'string' ? bot.appSecret : '';
  const hasAppSecret = Boolean(bot.hasAppSecret ?? bot.hasSecret ?? (secret !== ''));
  return {
    id: bot.id,
    name: bot.name,
    appId: bot.appId ?? '',
    appSecret: '',
    hasAppSecret,
    enabled: Boolean(bot.enabled),
    cwd: bot.cwd ?? null,
    createdAt: bot.createdAt ?? null,
    updatedAt: bot.updatedAt ?? null,
  };
}

/**
 * 生效设置（嵌套对象）→ 扁平点号键对象，键与 GET /api/schema 的 items[].key 一致。
 * 只按 schema 项取叶子，json 型设置项保持原对象。
 */
export function flattenSettings(items, settings) {
  const out = {};
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.key !== 'string') continue;
    const value = getPath(settings, item.key, undefined);
    if (value !== undefined) out[item.key] = value;
  }
  return out;
}

/**
 * PUT /api/settings 的入参 → 嵌套 patch。
 * 同时接受三种写法：
 *   { "reply.enabled": false }（扁平点号键）
 *   { reply: { enabled: false } }（嵌套）
 *   { values: {...} }（带外壳）
 * @param {object} input
 * @param {Array<{key:string}>} items schema 项
 */
export function toNestedSettings(input, items) {
  const known = new Set((Array.isArray(items) ? items : []).map((item) => item.key));
  let src = input;
  if (isPlainObject(src) && isPlainObject(src.values) && Object.keys(src).length === 1) src = src.values;
  const out = {};
  if (!isPlainObject(src)) return out;
  for (const [key, value] of Object.entries(src)) {
    if (key.includes('.') || known.has(key)) {
      setPath(out, key, value);
      continue;
    }
    if (isPlainObject(value)) {
      out[key] = deepMerge(isPlainObject(out[key]) ? out[key] : {}, value);
      continue;
    }
    setPath(out, key, value);
  }
  return out;
}

/** 运行状态归一化：deps.runtime 可以是 {online,bots} / {getStatus()}；缺省视为离线。 */
export function runtimeStatus(deps) {
  const service = deps?.runtime;
  let raw = null;
  try {
    if (typeof service?.getStatus === 'function') raw = service.getStatus();
    else if (isPlainObject(service?.status)) raw = service.status;
  } catch {
    raw = null;
  }
  if (!isPlainObject(raw)) raw = {};
  const online = Boolean(raw.online ?? service?.online ?? false);
  const bots = isPlainObject(raw.bots) ? raw.bots : {};
  return { online, bots };
}

/** 写审计（失败不影响主流程）。 */
export function audit(deps, { kind, detail = '', botId = null } = {}) {
  try {
    deps?.config?.audit?.({ botId, kind, detail });
  } catch { /* 审计失败不阻断业务 */ }
}

const AUDIT_MAX_DETAIL_CHARS = 4000;
const AUDIT_MAX_VALUE_CHARS = 240;

function isAuditSecretField(field) {
  const key = String(field || '');
  if (isSecretKey(key)) return true;
  return /(^|\.)(apiKey|appSecret|secret|token|password)$/i.test(key);
}

function clipAuditValue(val) {
  if (val === undefined) return null;
  if (val === null || typeof val === 'boolean' || typeof val === 'number') return val;
  if (typeof val === 'string') {
    return val.length > AUDIT_MAX_VALUE_CHARS ? val.slice(0, AUDIT_MAX_VALUE_CHARS) + '…' : val;
  }
  if (Array.isArray(val)) {
    const out = val.slice(0, 20).map((item) => clipAuditValue(item));
    if (val.length > 20) out.push('…(共 ' + val.length + ' 项)');
    return out;
  }
  if (typeof val === 'object') {
    try {
      const text = JSON.stringify(val);
      return text.length > AUDIT_MAX_VALUE_CHARS ? text.slice(0, AUDIT_MAX_VALUE_CHARS) + '…' : val;
    } catch {
      return '[Object]';
    }
  }
  return String(val).slice(0, AUDIT_MAX_VALUE_CHARS);
}

function sameAuditValue(a, b) {
  if (a === b) return true;
  if ((a === undefined || a === null) && (b === undefined || b === null)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * 计算两个对象之间的叶子变更列表（自动脱敏 secret 字段，绝不把密钥明文写入 audit 表）。
 * @param {object} beforeObj 变更前对象
 * @param {object} afterObj 变更后对象
 * @param {{keys?: string[]}} [options] 指定对比的叶子键列表；省略时取两侧所有叶子并集
 * @returns {Array<{field:string, before:*, after:*}>}
 */
export function diffAuditChanges(beforeObj, afterObj, { keys } = {}) {
  const before = isPlainObject(beforeObj) ? beforeObj : {};
  const after = isPlainObject(afterObj) ? afterObj : {};
  const keySet = new Set(Array.isArray(keys) && keys.length > 0 ? keys : [...leafPaths(before), ...leafPaths(after)]);
  const changes = [];
  for (const field of keySet) {
    const prev = getPath(before, field, undefined);
    const next = getPath(after, field, undefined);
    if (sameAuditValue(prev, next)) continue;
    if (isAuditSecretField(field)) {
      const hadPrev = typeof prev === 'string' && prev.trim() !== '';
      const hasNext = typeof next === 'string' && next.trim() !== '';
      changes.push({
        field,
        before: hadPrev ? SECRET_MASK : '',
        after: hasNext ? (hadPrev ? '[已更新]' : SECRET_MASK) : '',
      });
      continue;
    }
    changes.push({
      field,
      before: clipAuditValue(prev),
      after: clipAuditValue(next),
    });
  }
  return changes;
}

/**
 * 组装结构化审计 detail JSON（旧纯文本向后兼容；超长时安全裁剪 changes，保证始终是合法 JSON）。
 * @param {{target?:string, summary?:string, changes?:Array<{field:string, before:*, after:*}>, extra?:object}} args
 */
export function formatAuditDetail({ target = '', summary = '', changes = [], extra = null } = {}) {
  const payload = {};
  if (target) payload.target = String(target).slice(0, 160);
  if (summary) payload.summary = String(summary).slice(0, 300);
  if (isPlainObject(extra)) {
    for (const [k, v] of Object.entries(extra)) {
      if (k === 'target' || k === 'summary' || k === 'changes') continue;
      payload[k] = isAuditSecretField(k) ? SECRET_MASK : clipAuditValue(v);
    }
  }
  const list = Array.isArray(changes) ? changes : [];
  if (list.length > 0) payload.changes = list;
  let raw = JSON.stringify(payload);
  if (raw.length <= AUDIT_MAX_DETAIL_CHARS) return raw;
  // 逐步裁剪 changes 保证总长受控且 JSON 合法
  for (let cap = Math.min(list.length - 1, 20); cap >= 1; cap -= 3) {
    payload.changes = list.slice(0, cap);
    payload.truncated = true;
    payload.totalChanges = list.length;
    raw = JSON.stringify(payload);
    if (raw.length <= AUDIT_MAX_DETAIL_CHARS) return raw;
  }
  return JSON.stringify({
    target: payload.target || '',
    summary: payload.summary || '',
    truncated: true,
    totalChanges: list.length,
  });
}

/** 同步安全调用：异常时返回 fallback（并可选上报）。 */
export function safeCall(fn, fallback = null, onError = null) {
  try {
    return fn();
  } catch (err) {
    try { onError?.(err); } catch { /* ignore */ }
    return fallback;
  }
}

/** 异步安全调用。 */
export async function safeCallAsync(fn, fallback = null, onError = null) {
  try {
    return await fn();
  } catch (err) {
    try { onError?.(err); } catch { /* ignore */ }
    return fallback;
  }
}
