/**
 * console/api/models —— 「模型」页后端接口（LLM 目录 / 视觉 / TTS 供应商 / 模型类型插槽）。
 *
 * 契约见 docs/MODELS-CENTER.md §7：
 *   GET    /api/models/slots                      模型类型插槽（控制台 tab 的单一真相）
 *   GET    /api/models/llm                        宿主 LLM provider/model 目录（尽力而为，失败不报错）
 *   GET    /api/models/sessions?profile=…         本档已加载会话的模型选择与最近请求
 *   GET    /api/models/tts/kinds                  TTS 供应商种类元数据（前端通用表单）
 *   GET    /api/models/tts/providers              已配置的 TTS 供应商（secret 只写不读）
 *   POST   /api/models/tts/providers              新增
 *   PATCH  /api/models/tts/providers/:id          编辑（secret 空串 = 保留）
 *   DELETE /api/models/tts/providers/:id          删除
 *   POST   /api/models/tts/providers/:id/test     合成一段测试语音（返回 base64 供试听）
 *
 * 依赖降级：TTS 引擎未装配（旧装配/模块异常）→ 501 not_ready，页面显示空态；
 * 宿主 llm 服务不可用 → 返回空目录 + warning，不阻断页面。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeRoute } from '../../core/model-route.js';
import { getService } from '../../host/services.js';
import { slotsPayload } from '../../core/model-slots.js';
import { testEmbeddingConfig, resolveEmbeddingConfig, embeddingEndpoint } from '../../core/memory/embedder.js';
import { discoverImageModels, imageEndpoint } from '../../core/imagegen.js';
import { SECRET_MASK } from '../../core/config/schema.js';
import { TTS_GROUPS, publicKinds } from '../../core/tts/providers.js';
import {
  HttpError, requireConfig, badRequest, notFound, notReady, isPlainObject, audit, queryString,
} from './helpers.js';

/** 取 TTS 引擎；未装配时 501（页面按「待接入」空态处理）。 */
function requireTts(deps) {
  const tts = deps?.tts;
  if (!tts || typeof tts !== 'object' || typeof tts.listProviders !== 'function') {
    throw notReady('TTS 引擎未装配（core/tts）');
  }
  return tts;
}

/** 服务层抛错 → 400 + 可读 code（供应商校验错误都是用户输入问题，不该变成 500）。 */
function asUserError(err, fallbackCode) {
  if (err instanceof HttpError) return err;
  const message = String((err && err.message) || err || '操作失败');
  const code = typeof (err && err.code) === 'string' && err.code !== '' ? err.code : fallbackCode;
  return new HttpError(400, code, message);
}

// ── 模型类型插槽 ────────────────────────────────────────────
function listSlots() {
  return slotsPayload();
}

// ── 宿主 LLM 目录（provider/model 下拉候选）─────────────────
function selectionOf(source) {
  const route = normalizeRoute(source);
  if (route && typeof source.reasoningEffort === 'string' && source.reasoningEffort) route.reasoningEffort = source.reasoningEffort;
  return route;
}

// 只投影选择器需要的公开字段。不透传供应商错误、配置或预设插件清单。
function choices(rows) {
  return (Array.isArray(rows) ? rows : []).filter(row => typeof row?.id === 'string' && row.id && !row.broken)
    .map(({ id, name }) => ({ id, name: typeof name === 'string' && name ? name : id }));
}

function reasoningOf(info) {
  const efforts = choices(info?.reasoning?.efforts);
  if (!efforts.length) return null;
  const id = info.reasoning.defaultEffort;
  return { efforts, ...(efforts.some(item => item.id === id) ? { defaultEffort: id } : {}) };
}

function asModelItem(provider, model) {
  const id = model && typeof model.id === 'string' ? model.id : '';
  if (id === '') return null;
  const item = {
    provider,
    id,
    name: model && typeof model.name === 'string' && model.name !== '' ? model.name : id,
  };
  if (model && typeof model.description === 'string' && model.description !== '') item.description = model.description;
  if (model && Array.isArray(model.inputModalities)) {
    item.inputModalities = model.inputModalities.filter((value) => typeof value === 'string');
  }
  return item;
}

async function llmCatalog(ctx) {
  const root = ctx.deps?.rootCtx;
  const out = { providers: [], models: [], presets: [], default: null, warning: '' };
  try {
    const registry = getService(root, 'agentPresets');
    out.presets = choices(await registry?.list?.()).filter(p => !p.id.startsWith('qqbot-buddy-'));
  } catch { /* 预设加载失败不阻断模型目录 */ }
  // RC.3 Web 的 models.catalog。直接调用当前宿主服务，避免通过另一个 Web 端口读取。
  try {
    const catalog = await getService(root, 'modelController')?.catalog?.();
    if (Array.isArray(catalog?.groups)) {
      out.default = selectionOf(catalog.default);
      out.providers = choices(catalog.groups);
      for (const group of catalog.groups) {
        for (const model of group.models ?? []) {
          const item = asModelItem(group.id, model);
          if (item) out.models.push({ ...item, reasoning: reasoningOf(model) });
        }
      }
      if (catalog.failures?.length) out.warning = '部分供应商目录不可用，已保留当前选择。';
      return out;
    }
  } catch { /* 未安装 Web 控制器时使用底层服务 */ }
  const llm = getService(root, 'llm');
  try {
    out.default = selectionOf(getService(root, 'agentDefaultModel')?.currentSelection?.());
    out.providers = choices(llm?.listProviders?.());
    const groups = await Promise.all(out.providers.map(async ({ id }) => {
      try {
        const models = await llm.listModels(id);
        return await Promise.all(models.map(async model => {
          const item = asModelItem(id, model);
          if (item && llm.resolveModelInfo) {
            try { item.reasoning = reasoningOf(await llm.resolveModelInfo(id, item.id)); }
            catch { /* 未知能力与明确不支持推理强度分开 */ }
          }
          return item;
        }));
      } catch { return []; }
    }));
    out.models = groups.flat().filter(Boolean);
    if (!out.models.length) out.warning = '宿主模型目录暂时不可用，已保留当前选择。';
  } catch { out.warning = '读取宿主模型目录失败，已保留当前选择。'; }
  return out;
}

// 只读选定配置档的已加载会话，不打开冷会话，也不把请求内容带回控制台。
function modelSessions(ctx) {
  const config = requireConfig(ctx.deps);
  const profile = config.getProfile(queryString(ctx.query, 'profile'));
  if (!profile) throw notFound('配置档不存在');
  const runtime = ctx.deps.getHost?.()?.runtimeOf?.(profile.botId);
  const items = [];
  for (const [peer, record] of runtime?.sessions ?? []) {
    try {
      if (record.isArchived?.() || config.resolveProfile(profile.botId, peer).profile?.id !== profile.id) continue;
      const { agent } = record;
      const selection = selectionOf(agent.model?.current?.());
      const last = selectionOf(agent.session?.requestHeader?.()?.config);
      items.push({ peer, selection, last });
    } catch { /* 已释放的会话跳过 */ }
  }
  return { profileId: profile.id, items };
}

// ── TTS 供应商 ─────────────────────────────────────────────
function listTtsKinds() {
  return { kinds: publicKinds(), groups: TTS_GROUPS.map((group) => ({ ...group })) };
}

// ── 克隆样本：本机音频文件浏览（文件选择器，不手输路径）──────
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac', '.webm']);
const AUDIO_LIST_LIMIT = 400;

/** 文件选择器允许浏览的根目录（工作区 / 数据目录 / 用户主目录），realpath 去重。 */
function pickerRoots(deps) {
  const paths = deps && deps.paths && typeof deps.paths === 'object' ? deps.paths : {};
  const candidates = [
    { id: 'workspace', label: '机器人工作区', path: paths.workspaceRoot },
    { id: 'data', label: '插件数据目录', path: paths.dataDir },
    { id: 'home', label: '用户主目录', path: os.homedir() },
  ];
  const out = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (typeof candidate.path !== 'string' || candidate.path === '') continue;
    try {
      const real = fs.realpathSync(candidate.path);
      if (!fs.statSync(real).isDirectory() || seen.has(real)) continue;
      seen.add(real);
      out.push({ id: candidate.id, label: candidate.label, path: real });
    } catch { /* 根目录不可用就跳过 */ }
  }
  return out;
}

function withinRoots(target, roots) {
  return roots.find((root) => target === root.path || target.startsWith(root.path + path.sep)) || null;
}

/** GET /api/models/tts/audio/list?path=：列目录（仅子目录 + 音频文件），供克隆样本选择。 */
function listAudioFiles(ctx) {
  const roots = pickerRoots(ctx.deps);
  if (roots.length === 0) throw notReady('文件选择不可用：没有可访问的根目录');
  const requested = queryString(ctx.query, 'path') || roots[0].path;
  let resolved = '';
  try {
    resolved = fs.realpathSync(requested);
  } catch {
    throw new HttpError(400, 'path_not_found', '目录不存在: ' + requested);
  }
  const root = withinRoots(resolved, roots);
  if (!root) throw new HttpError(400, 'path_outside_roots', '只能浏览工作区 / 数据目录 / 用户主目录内的文件');
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new HttpError(400, 'path_not_found', '目录不存在: ' + resolved);
  }
  if (!stat.isDirectory()) throw new HttpError(400, 'not_a_directory', '不是目录: ' + resolved);

  const entries = [];
  try {
    for (const dirent of fs.readdirSync(resolved, { withFileTypes: true })) {
      if (dirent.name.startsWith('.')) continue;
      const full = path.join(resolved, dirent.name);
      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      if (dirent.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(full);
          if (!withinRoots(real, roots)) continue;
          const linkStat = fs.statSync(real);
          isDir = linkStat.isDirectory();
          isFile = linkStat.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        entries.push({ name: dirent.name, path: full, type: 'dir' });
        continue;
      }
      if (!isFile) continue;
      const ext = path.extname(dirent.name).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(ext)) continue;
      let size = 0;
      try { size = fs.statSync(full).size; } catch { /* size 读不到就 0 */ }
      entries.push({ name: dirent.name, path: full, type: 'file', ext: ext.slice(1), size });
    }
  } catch (err) {
    throw new HttpError(400, 'list_failed', '读取目录失败: ' + String((err && err.message) || err));
  }
  entries.sort((a, b) => (a.type === b.type
    ? String(a.name).localeCompare(String(b.name), 'zh-Hans-CN')
    : a.type === 'dir' ? -1 : 1));
  const limited = entries.slice(0, AUDIO_LIST_LIMIT);
  return {
    path: resolved,
    parent: resolved === root.path ? null : path.dirname(resolved),
    roots,
    entries: limited,
    truncated: entries.length > limited.length,
  };
}

function listTtsProviders(ctx) {
  const tts = requireTts(ctx.deps);
  const config = requireConfig(ctx.deps);
  let defaultProvider = '';
  try {
    const values = config.getSettings('');
    defaultProvider = values && values.voice && typeof values.voice.defaultProvider === 'string'
      ? values.voice.defaultProvider
      : '';
  } catch { /* 全局层读不到不影响列表 */ }
  const providers = typeof tts.listProviders === 'function' ? tts.listProviders() : [];
  return { providers: Array.isArray(providers) ? providers : [], defaultProvider };
}

function createTtsProvider(ctx) {
  const tts = requireTts(ctx.deps);
  const body = ctx.body;
  if (!isPlainObject(body)) throw badRequest('请求体必须是 JSON 对象');
  const provider = (() => {
    try { return tts.saveProvider(body); } catch (err) { throw asUserError(err, 'invalid_tts_provider'); }
  })();
  audit(ctx.deps, { kind: 'tts.provider.create', detail: provider && provider.name ? provider.name : '' });
  return provider;
}

function updateTtsProvider(ctx) {
  const tts = requireTts(ctx.deps);
  const id = ctx.params && ctx.params.id ? String(ctx.params.id) : '';
  if (id === '') throw badRequest('缺少供应商 id');
  const existing = (() => {
    try { return typeof tts.getProvider === 'function' ? tts.getProvider(id) : null; } catch { return null; }
  })();
  if (!existing) throw notFound('TTS 供应商不存在: ' + id);
  const body = ctx.body;
  if (!isPlainObject(body)) throw badRequest('请求体必须是 JSON 对象');
  const provider = (() => {
    try { return tts.saveProvider(Object.assign({}, body, { id })); } catch (err) { throw asUserError(err, 'invalid_tts_provider'); }
  })();
  audit(ctx.deps, { kind: 'tts.provider.update', detail: id });
  return provider;
}

function deleteTtsProvider(ctx) {
  const tts = requireTts(ctx.deps);
  const id = ctx.params && ctx.params.id ? String(ctx.params.id) : '';
  if (id === '') throw badRequest('缺少供应商 id');
  let removed = false;
  try { removed = tts.deleteProvider(id) === true; } catch (err) { throw asUserError(err, 'tts_provider_delete_failed'); }
  if (!removed) throw notFound('TTS 供应商不存在: ' + id);
  audit(ctx.deps, { kind: 'tts.provider.delete', detail: id });
  return { ok: true, id };
}

const DEFAULT_TEST_TEXT = '你好，这是一条语音合成测试。';

/** POST /api/models/tts/providers/:id/prepare：执行生成音色（克隆 / 文字设计）。 */
async function prepareTtsProvider(ctx) {
  const tts = requireTts(ctx.deps);
  const id = ctx.params && ctx.params.id ? String(ctx.params.id) : '';
  if (id === '') throw badRequest('缺少供应商 id');
  let existing = null;
  try { existing = typeof tts.getProvider === 'function' ? tts.getProvider(id) : null; } catch { existing = null; }
  if (!existing) throw notFound('TTS 供应商不存在: ' + id);
  let result;
  try {
    result = await tts.prepareProvider({ providerId: id });
  } catch (err) {
    throw asUserError(err, 'tts_prepare_failed');
  }
  audit(ctx.deps, { kind: 'tts.provider.prepare', detail: id });
  return {
    ok: true,
    provider: result.provider,
    voiceId: (result.meta && result.meta.voiceId) || (result.configPatch && result.configPatch.voiceId) || '',
    demoAudioBase64: result.demoAudioBase64 || '',
    demoMimeType: result.demoMimeType || '',
    demoBytes: Number(result.demoBytes) || 0,
  };
}

async function testTtsProvider(ctx) {
  const tts = requireTts(ctx.deps);
  const id = ctx.params && ctx.params.id ? String(ctx.params.id) : '';
  if (id === '') throw badRequest('缺少供应商 id');
  let existing = null;
  try { existing = typeof tts.getProvider === 'function' ? tts.getProvider(id) : null; } catch { existing = null; }
  if (!existing) throw notFound('TTS 供应商不存在: ' + id);
  const body = isPlainObject(ctx.body) ? ctx.body : {};
  const text = typeof body.text === 'string' && body.text.trim() !== '' ? body.text.trim().slice(0, 500) : DEFAULT_TEST_TEXT;
  let result;
  try {
    result = await tts.test({ providerId: id, text });
  } catch (err) {
    throw asUserError(err, 'tts_test_failed');
  }
  if (!result || result.ok !== true) {
    throw new HttpError(400, (result && result.code) || 'tts_test_failed', String((result && result.error) || '语音合成测试失败'));
  }
  audit(ctx.deps, { kind: 'tts.provider.test', detail: id });
  return result;
}

/** POST /api/models/embedding/test —— 测试 OpenAI 兼容 /v1/embeddings 连通性。 */
async function testEmbedding(ctx) {
  const body = isPlainObject(ctx.body) ? ctx.body : {};
  let fallbackSettings = {};
  try {
    if (ctx.deps?.config) {
      const globalCfg = typeof ctx.deps.config.getSettings === 'function' ? (ctx.deps.config.getSettings('') || {}) : {};
      let profileCfg = {};
      const pid = typeof body.profileId === 'string' ? body.profileId.trim() : '';
      if (pid && typeof ctx.deps.config.getProfile === 'function') {
        const prof = ctx.deps.config.getProfile(pid);
        if (prof && prof.data && typeof prof.data === 'object') profileCfg = prof.data;
      }
      fallbackSettings = {
        embedding: {
          ...(globalCfg.embedding && typeof globalCfg.embedding === 'object' ? globalCfg.embedding : {}),
          ...(profileCfg.embedding && typeof profileCfg.embedding === 'object' ? profileCfg.embedding : {}),
        },
      };
    }
  } catch { /* ignore */ }
  const savedEmbedding = fallbackSettings.embedding && typeof fallbackSettings.embedding === 'object'
    ? fallbackSettings.embedding
    : {};
  const requestedBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
  const explicitKey = typeof body.apiKey === 'string' && body.apiKey.trim() !== '' && body.apiKey.trim() !== SECRET_MASK
    ? body.apiKey.trim()
    : '';
  // 安全护栏：仅当测试地址与已保存地址一致（或未指定新地址）时，才继承已保存的 apiKey，
  // 防止将已保存凭据转发到修改后的任意第三方 URL。
  const savedEndpoint = embeddingEndpoint(savedEmbedding.baseUrl || '');
  const requestedEndpoint = embeddingEndpoint(requestedBaseUrl || savedEmbedding.baseUrl || '');
  const allowInheritedKey = !requestedBaseUrl || (savedEndpoint !== '' && requestedEndpoint === savedEndpoint);
  const safeFallback = {
    embedding: {
      ...savedEmbedding,
      apiKey: allowInheritedKey ? (savedEmbedding.apiKey || '') : '',
    },
  };
  const merged = resolveEmbeddingConfig({
    embedding: {
      enabled: true,
      ...(requestedBaseUrl ? { baseUrl: requestedBaseUrl } : {}),
      ...(explicitKey ? { apiKey: explicitKey } : {}),
      ...(typeof body.model === 'string' && body.model.trim() !== '' ? { model: body.model.trim() } : {}),
      ...(body.dimensions !== undefined ? { dimensions: Number(body.dimensions) } : {}),
      ...(body.timeoutMs !== undefined ? { timeoutMs: Number(body.timeoutMs) } : {}),
    },
  }, safeFallback);
  if (!merged.baseUrl) throw badRequest('请先填写 embedding.baseUrl');
  if (!merged.model) throw badRequest('请先填写 embedding.model');
  const result = await testEmbeddingConfig(merged, { fetchImpl: ctx.deps?.fetchImpl });
  if (!result || result.ok !== true) {
    throw new HttpError(400, 'embedding_test_failed', String((result && result.error) || 'Embedding 连通性测试失败'));
  }
  audit(ctx.deps, { kind: 'embedding.test', detail: merged.model + ' dims=' + result.dims });
  return result;
}

/** POST /api/models/imagegen/discover —— 从生图接口拉取可选模型列表（继承密钥受原地址绑定保护）。 */
async function discoverImagegenModels(ctx) {
  const body = isPlainObject(ctx.body) ? ctx.body : {};
  let saved = {};
  try {
    const pid = typeof body.profileId === 'string' ? body.profileId.trim() : '';
    if (pid && typeof ctx.deps?.config?.getProfile === 'function') {
      const prof = ctx.deps.config.getProfile(pid);
      if (prof?.data?.imagegen && typeof prof.data.imagegen === 'object') saved = prof.data.imagegen;
    }
  } catch { /* ignore */ }
  const requestedBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
  const targetBaseUrl = requestedBaseUrl || (typeof saved.baseUrl === 'string' ? saved.baseUrl.trim() : '');
  if (!targetBaseUrl) throw badRequest('请先填写生图接口地址');
  const explicitKey = typeof body.apiKey === 'string' && body.apiKey.trim() !== '' && body.apiKey.trim() !== SECRET_MASK
    ? body.apiKey.trim()
    : '';
  // 安全护栏：仅当请求地址与已保存地址规范化后一致时，才继承已保存的 apiKey，防止凭据外发到新地址。
  const savedEp = imageEndpoint(saved.baseUrl || '');
  const reqEp = imageEndpoint(targetBaseUrl);
  const allowInheritedKey = !requestedBaseUrl || (savedEp !== '' && reqEp === savedEp);
  const apiKey = explicitKey || (allowInheritedKey && typeof saved.apiKey === 'string' ? saved.apiKey.trim() : '');
  if (!apiKey || apiKey === SECRET_MASK) throw badRequest('更换或首次填写接口地址时，请先输入 API 密钥');
  const result = await discoverImageModels({ baseUrl: targetBaseUrl, apiKey, fetchImpl: ctx.deps?.fetchImpl });
  if (!result || result.ok !== true) {
    throw new HttpError(400, 'imagegen_discover_failed', String((result && result.error) || '获取模型列表失败'));
  }
  audit(ctx.deps, { kind: 'imagegen.discover', detail: 'count=' + result.models.length });
  return { ok: true, models: result.models, recommended: result.recommended };
}

export const routes = [
  { method: 'GET', path: '/api/models/slots', handler: listSlots },
  { method: 'GET', path: '/api/models/llm', handler: llmCatalog },
  { method: 'GET', path: '/api/models/sessions', handler: modelSessions },
  { method: 'POST', path: '/api/models/embedding/test', handler: testEmbedding },
  { method: 'POST', path: '/api/models/imagegen/discover', handler: discoverImagegenModels },
  { method: 'GET', path: '/api/models/tts/kinds', handler: listTtsKinds },
  { method: 'GET', path: '/api/models/tts/audio/list', handler: listAudioFiles },
  { method: 'GET', path: '/api/models/tts/providers', handler: listTtsProviders },
  { method: 'POST', path: '/api/models/tts/providers', handler: createTtsProvider },
  { method: 'PATCH', path: '/api/models/tts/providers/:id', handler: updateTtsProvider },
  { method: 'DELETE', path: '/api/models/tts/providers/:id', handler: deleteTtsProvider },
  { method: 'POST', path: '/api/models/tts/providers/:id/prepare', handler: prepareTtsProvider },
  { method: 'POST', path: '/api/models/tts/providers/:id/test', handler: testTtsProvider },
];
