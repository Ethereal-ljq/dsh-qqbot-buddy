/** OpenAI Images。模型调用只能传提示词，端点、密钥和计费参数来自配置档。 */
export const IMAGE_LIMIT = 10 * 1024 * 1024;
const RESPONSE_LIMIT = Math.ceil(IMAGE_LIMIT * 4 / 3) + 65536;

export const hasImageSource = file => !!(file?.path || file?.ref);

export function referenceChoices(files) {
  return files.map((file, i) => (i + 1) + '=' + file.label + (!hasImageSource(file) ? '（不可用）'
    : file.viewOnly ? '（仅识图）' : file.editOnly ? '（仅改图）' : '')).join('、');
}

// 只检查本条原话，排除历史和引用正文。复杂指代仍由对话模型决定。
export function wantsBotReference(text) {
  if (typeof text !== 'string' || /不要|不想|不用|别|禁止|无需|不准|转发内容开始/.test(text)) return false;
  if (/(?:改|换|变|替换|画|做)成(?:了)?你(?:自己|本人|的样子|的形象|的模样|的脸|的版本)?(?:[呀啊吧啦哦\s，。！？、,.!?~～]|$)|(?:用|照着|按照|参考)你(?:自己)?的(?:外观|样子|形象|模样|立绘)/u.test(text)) {
    return true;
  }
  if (/(?:画|生成|来|整|做)(?:一?[张幅个份组])?(?:你自己|你本人|自拍|自画像)/u.test(text)) {
    return true;
  }
  if (/(?:给|帮)?你自己(?:画|生成|来|整)(?:一?[张幅个份组])?/u.test(text)) {
    return true;
  }
  if (/(?:画|生成)(?:一?[张幅个份组])?你(?!们|觉得|认为|喜欢|推荐|想|知道|说|看|帮|给|的(?:风格|样式|推荐|想法|最爱|喜好))/u.test(text)) {
    return true;
  }
  return false;
}

export function imageEndpoint(baseUrl, edit = false) {
  if (typeof baseUrl !== 'string' || /[?#\\]/.test(baseUrl)) return '';
  try {
    const url = new URL(baseUrl.trim());
    if (url.username || url.password || (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) return '';
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/images\/(generations|edits)$/, '') +
      (edit ? '/images/edits' : '/images/generations');
    return url.href;
  } catch { return ''; }
}

/** 构造生图接口的模型列表发现地址（先尝试 <base>/models；未含 /v1 时回退尝试 <base>/v1/models）。 */
export function imageModelsEndpoints(baseUrl) {
  const gen = imageEndpoint(baseUrl);
  if (!gen) return [];
  const root = gen.replace(/\/images\/generations$/, '');
  const u = new URL(root);
  const path = u.pathname.replace(/\/+$/, '').replace(/\/models$/, '');
  const primary = new URL(u.origin + path + '/models').href;
  if (/\/v\d+(?:alpha\d*|beta\d*)?$/i.test(path)) return [primary];
  return [primary, new URL(u.origin + path + '/v1/models').href];
}

const IMAGE_MODEL_HINT = /(?:^|[-_/])(?:image|img|dall[-_]?e|flux|midjourney|mj|ideogram|recraft|seedream|kolors|cogview|wanx|imagen|banana|qwen[-_]?image|z[-_]?image|grok[-_]?2[-_]?image|stable[-_]?diffusion|sdxl|sd3|gpt[-_]?image|nano[-_]?banana|jimeng|kling|hunyuan[-_]?image|doubao[-_]?seedream)/i;
const DISCOVER_LIMIT = 2 * 1024 * 1024;

function parseDiscoveredModels(payload) {
  const raw = Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.models) ? payload.models
      : Array.isArray(payload) ? payload : null;
  if (!raw) return null;
  const seen = new Set();
  const models = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim()
      : (typeof item?.id === 'string' ? item.id.trim() : typeof item?.name === 'string' ? item.name.trim() : '');
    if (!id || !/^[^\s<>]{1,160}$/u.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
    if (models.length >= 500) break;
  }
  const recommended = models.filter(id => IMAGE_MODEL_HINT.test(id));
  const rest = models.filter(id => !IMAGE_MODEL_HINT.test(id));
  return { models: [...recommended, ...rest], recommended };
}

/** 请求 OpenAI 兼容 /models 接口发现生图模型（不跟随重定向，限时限流）。 */
export async function discoverImageModels({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const endpoints = imageModelsEndpoints(baseUrl);
  if (!endpoints.length) return { ok: false, error: '接口地址无效（仅支持 https 或本机回环 http）' };
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key || key === '********') return { ok: false, error: '请先填写 API 密钥' };
  let lastError = '未能从接口获取模型列表';
  for (const endpoint of endpoints) {
    try {
      const response = await fetchImpl(endpoint, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel?.();
        lastError = response.status === 401 || response.status === 403
          ? '鉴权失败（HTTP ' + response.status + '），请检查 API 密钥'
          : '接口返回 HTTP ' + response.status;
        if (response.status === 401 || response.status === 403) break;
        continue;
      }
      if (Number(response.headers.get('content-length')) > DISCOVER_LIMIT) {
        await response.body?.cancel?.();
        return { ok: false, error: '模型列表响应过大' };
      }
      let text = '';
      if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
        const chunks = [];
        let length = 0;
        for await (const chunk of response.body) {
          length += chunk.length;
          if (length > DISCOVER_LIMIT) return { ok: false, error: '模型列表响应过大' };
          chunks.push(chunk);
        }
        text = Buffer.concat(chunks).toString('utf8');
      } else {
        text = await response.text();
        if (Buffer.byteLength(text, 'utf8') > DISCOVER_LIMIT) return { ok: false, error: '模型列表响应过大' };
      }
      const parsed = parseDiscoveredModels(JSON.parse(text));
      if (!parsed) {
        lastError = '接口返回的不是标准模型列表格式';
        continue;
      }
      return { ok: true, ...parsed, endpoint };
    } catch (err) {
      lastError = err?.name === 'TimeoutError' ? '请求模型列表超时' : '请求模型列表失败，请检查地址或手动填写模型 ID';
    }
  }
  return { ok: false, error: lastError };
}

export function imageReady(cfg) {
  return cfg?.source === 'native' && Boolean(imageEndpoint(cfg.baseUrl)) &&
    typeof cfg.model === 'string' && /^[^\s<>]{1,160}$/u.test(cfg.model.trim()) &&
    typeof cfg.apiKey === 'string' && Boolean(cfg.apiKey.trim()) && cfg.apiKey.trim() !== '********';
}

async function parseResponse(response) {
  if (!response.ok || Number(response.headers.get('content-length')) > RESPONSE_LIMIT) {
    await response.body?.cancel();
    throw new Error(response.ok ? 'image_size' : 'image_http_' + response.status);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > RESPONSE_LIMIT) throw new Error('image_size');
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const encoded = payload?.data?.[0]?.b64_json;
  if (!Array.isArray(payload?.data) || payload.data.length !== 1 || typeof encoded !== 'string'
      || !encoded.length || encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('image_payload');
  }
  const data = Buffer.from(encoded, 'base64');
  if (data.length > IMAGE_LIMIT) throw new Error('image_size');
  const usage = payload.usage;
  return { data, usage: { inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens, totalTokens: usage?.total_tokens } };
}

export async function requestImage({ cfg, prompt, inputs = [], signal, fetchImage = fetch }) {
  if (!imageReady(cfg)) throw new Error('image_config');
  const fields = { model: cfg.model.trim(), prompt, n: 1 };
  if (cfg.size && cfg.size !== 'auto') fields.size = cfg.size;
  if (cfg.quality && cfg.quality !== 'auto') fields.quality = cfg.quality;
  if (cfg.responseFormat === 'b64_json') fields.response_format = 'b64_json';
  const headers = { Authorization: 'Bearer ' + cfg.apiKey.trim() };
  let body;
  if (inputs.length) {
    body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.append(key, String(value));
    inputs.forEach(({ data, mediaType }, i) => body.append(inputs.length === 1 ? 'image' : 'image[]',
      new Blob([data], { type: mediaType }), 'image-' + i + '.' + mediaType.split('/')[1]));
  } else {
    body = JSON.stringify(fields);
    headers['Content-Type'] = 'application/json';
  }
  const timeout = AbortSignal.timeout(120000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  combined.throwIfAborted();
  const response = await fetchImage(imageEndpoint(cfg.baseUrl, inputs.length > 0),
    { method: 'POST', redirect: 'error', signal: combined, headers, body });
  return parseResponse(response);
}
