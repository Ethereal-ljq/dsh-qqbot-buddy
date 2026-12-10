/**
 * core/memory/embedder —— 轻量 OpenAI 兼容 /v1/embeddings 客户端与向量工具。
 *
 * 设计约束：
 * - 零外部依赖（复用 Node 内置 fetch / crypto）；
 * - 强制校验有限数值、非零范数与维度一致性，返回 L2 归一化的 Float32Array；
 * - 严格超时控制与静默降级：API 不可用/超时/未开启时返回 { ok: false }，绝不阻断对话链路。
 */
import crypto from 'node:crypto';

export const DEFAULT_EMBEDDING_TIMEOUT_MS = 15000;
export const MAX_EMBEDDING_BATCH_SIZE = 32;
export const MAX_EMBEDDING_INPUT_CHARS = 4000;

/** 生成 16 位十六进制内容哈希，用于检测记忆文本变更后重算向量。 */
export function textHash(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * L2 归一化为 Float32Array。
 * 非数组、空向量、含 NaN/Infinity、零范数或维度不符时返回 null。
 */
export function normalizeVector(values, expectedDims = 0) {
  if (!Array.isArray(values) && !ArrayBuffer.isView(values)) return null;
  const len = values.length;
  if (!Number.isInteger(len) || len <= 0) return null;
  if (expectedDims > 0 && len !== expectedDims) return null;
  const arr = new Float32Array(len);
  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) return null;
    arr[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) return null;
  for (let i = 0; i < len; i += 1) arr[i] = arr[i] / norm;
  return arr;
}

/** Float32Array → SQLite BLOB (Uint8Array)。 */
export function vectorToBlob(vec) {
  if (!(vec instanceof Float32Array)) throw new TypeError('vectorToBlob: 需要 Float32Array');
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

/**
 * SQLite BLOB (Uint8Array / Buffer) → Float32Array。
 * 正确处理 byteOffset 与非 4 字节对齐的缓冲区切片（node:sqlite 返回 Uint8Array）。
 */
export function blobToVector(blob, expectedDims = 0) {
  if (!blob || !(blob instanceof Uint8Array)) return null;
  if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null;
  const dims = blob.byteLength / 4;
  if (expectedDims > 0 && dims !== expectedDims) return null;
  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, dims);
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

/** 两个已 L2 归一化的 Float32Array 点积（即精确余弦相似度）。 */
export function dotProduct(a, b) {
  if (!(a instanceof Float32Array) || !(b instanceof Float32Array) || a.length !== b.length || a.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return Number.isFinite(sum) ? sum : 0;
}

/** 解析合并后的 embedding 配置。 */
export function resolveEmbeddingConfig(settings = {}, globalSettings = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const g = globalSettings && typeof globalSettings === 'object' ? globalSettings : {};
  const sec = s.embedding && typeof s.embedding === 'object' ? s.embedding : {};
  const gSec = g.embedding && typeof g.embedding === 'object' ? g.embedding : {};

  const enabled = sec.enabled !== undefined ? Boolean(sec.enabled)
    : (s['embedding.enabled'] !== undefined ? Boolean(s['embedding.enabled']) : Boolean(gSec.enabled));
  const baseUrl = String(sec.baseUrl || s['embedding.baseUrl'] || gSec.baseUrl || g['embedding.baseUrl'] || '').trim();
  const apiKey = String(sec.apiKey || s['embedding.apiKey'] || gSec.apiKey || g['embedding.apiKey'] || '').trim();
  const model = String(sec.model || s['embedding.model'] || gSec.model || g['embedding.model'] || '').trim();
  const dimensionsRaw = Number(sec.dimensions ?? s['embedding.dimensions'] ?? gSec.dimensions ?? g['embedding.dimensions'] ?? 0);
  const dimensions = Number.isFinite(dimensionsRaw) && dimensionsRaw > 0 ? Math.floor(dimensionsRaw) : 0;
  const timeoutRaw = Number(sec.timeoutMs ?? s['embedding.timeoutMs'] ?? gSec.timeoutMs ?? g['embedding.timeoutMs'] ?? DEFAULT_EMBEDDING_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 1000 ? Math.min(120000, Math.floor(timeoutRaw)) : DEFAULT_EMBEDDING_TIMEOUT_MS;

  return { enabled, baseUrl, apiKey, model, dimensions, timeoutMs };
}

/** 规范化 /v1/embeddings 请求地址。 */
export function embeddingEndpoint(baseUrl) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/embeddings$/i.test(clean)) return clean;
  return clean + '/embeddings';
}

/**
 * 批量请求 /v1/embeddings，返回 L2 归一化后的向量数组（与输入顺序一一对应）。
 * 失败绝不抛错，统一返回 `{ ok: false, error, vectors: [] }`。
 */
export async function embedTexts(texts, config = {}, { fetchImpl = globalThis.fetch, signal } = {}) {
  const inputs = (Array.isArray(texts) ? texts : [texts])
    .map((item) => String(item ?? '').trim().slice(0, MAX_EMBEDDING_INPUT_CHARS));
  if (inputs.length === 0 || inputs.every((t) => t === '')) {
    return { ok: false, error: '输入文本为空', vectors: [] };
  }
  const url = embeddingEndpoint(config.baseUrl);
  const model = String(config.model || '').trim();
  if (!url) return { ok: false, error: '未配置 embedding.baseUrl', vectors: [] };
  if (!model) return { ok: false, error: '未配置 embedding.model', vectors: [] };
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch 不可用', vectors: [] };

  const timeoutMs = Number(config.timeoutMs) >= 1000 ? Number(config.timeoutMs) : DEFAULT_EMBEDDING_TIMEOUT_MS;
  const expectedDims = Number(config.dimensions) > 0 ? Math.floor(Number(config.dimensions)) : 0;
  const allVectors = [];
  let resolvedDims = expectedDims;

  for (let offset = 0; offset < inputs.length; offset += MAX_EMBEDDING_BATCH_SIZE) {
    const slice = inputs.slice(offset, offset + MAX_EMBEDDING_BATCH_SIZE);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('embedding timeout')), timeoutMs);
    timer.unref?.();
    let detach;
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else {
        detach = () => controller.abort(signal.reason);
        signal.addEventListener('abort', detach, { once: true });
      }
    }
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (config.apiKey) headers.Authorization = 'Bearer ' + config.apiKey;
      const body = { model, input: slice };
      if (expectedDims > 0) body.dimensions = expectedDims;

      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res || !res.ok) {
        const status = res ? res.status : 0;
        let detail = '';
        try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
        return { ok: false, error: `embedding 请求失败 HTTP ${status}${detail ? ': ' + detail : ''}`, vectors: [] };
      }
      const payload = await res.json();
      const data = Array.isArray(payload && payload.data) ? payload.data : null;
      if (!data || data.length !== slice.length) {
        return { ok: false, error: 'embedding 响应条数与请求不匹配', vectors: [] };
      }
      const ordered = new Array(slice.length).fill(null);
      for (let i = 0; i < data.length; i += 1) {
        const item = data[i];
        const idx = Number.isInteger(item && item.index) ? item.index : i;
        if (idx < 0 || idx >= slice.length || ordered[idx] !== null) {
          return { ok: false, error: 'embedding 响应 index 异常', vectors: [] };
        }
        const vec = normalizeVector(item && item.embedding, resolvedDims);
        if (!vec) {
          return { ok: false, error: 'embedding 向量无效或维度不一致', vectors: [] };
        }
        if (resolvedDims === 0) resolvedDims = vec.length;
        ordered[idx] = vec;
      }
      allVectors.push(...ordered);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: 'embedding 调用异常: ' + msg, vectors: [] };
    } finally {
      clearTimeout(timer);
      if (detach && signal) { try { signal.removeEventListener('abort', detach); } catch { /* ignore */ } }
    }
  }

  return { ok: true, vectors: allVectors, model, dims: resolvedDims };
}

/** 控制台一键连通性测试。 */
export async function testEmbeddingConfig(config = {}, { fetchImpl = globalThis.fetch } = {}) {
  const startedAt = Date.now();
  const res = await embedTexts(['记忆检索连通性测试'], config, { fetchImpl });
  const latencyMs = Math.max(0, Date.now() - startedAt);
  if (!res.ok) {
    return { ok: false, error: res.error, latencyMs };
  }
  return {
    ok: true,
    model: res.model,
    dims: res.dims,
    latencyMs,
  };
}

export default {
  textHash,
  normalizeVector,
  vectorToBlob,
  blobToVector,
  dotProduct,
  resolveEmbeddingConfig,
  embeddingEndpoint,
  embedTexts,
  testEmbeddingConfig,
};
