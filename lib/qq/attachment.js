/**
 * attachment —— QQ 富媒体附件下载（图片 / 视频 / 文件）。
 *
 * 参考官方 dist/transport/attachment.js，但做了两处本地化：
 *   1. 下载根目录由调用方传入 mediaDir（默认 ~/.dsh-qqbot/media），不再硬编码；
 *   2. 下载失败 / 超限只记日志并跳过，绝不阻断消息处理（由入站组装降级为文件名或占位）。
 *
 * 安全底线：只允许 HTTPS、阻断解析到内网/保留地址的主机（SSRF）、限制单文件大小与超时。
 * 语音附件默认不下载（QQ 会直接给 ASR 文本，由入站组装使用 asr_refer_text）；
 * 开启 ASR 时按需下载，并优先用 voice_wav_url（WAV 直链）而不是 url（SILK）。
 */
import { mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { basename, extname, join, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import * as dns from 'node:dns';
import { IMAGE_LIMIT } from '../core/imagegen.js';
import { sniffImageMediaType } from '../tools/vision.js';
import { mediaFallback } from './media-redaction.js';
import { readMediaFile } from './media-file.js';
import { cachedQuoteOrigin, qqMediaKey } from './quote-images.js';

/** 单文件默认下载上限（200MB），与官方 dist 一致。 */
export const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
/** 单个附件下载超时（毫秒）。 */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** 是否图片（兼容裸值 image 与 MIME image/png）。 */
export function isImageContentType(contentType) {
  return contentType === 'image' || (typeof contentType === 'string' && contentType.startsWith('image/'));
}

/** 是否视频（兼容裸值 video 与 MIME video/mp4）。 */
export function isVideoContentType(contentType) {
  return contentType === 'video' || (typeof contentType === 'string' && contentType.startsWith('video/'));
}

/** 是否语音（兼容裸值 voice 与 MIME audio/silk）。 */
export function isVoiceContentType(contentType) {
  return contentType === 'voice' || (typeof contentType === 'string' && contentType.startsWith('audio/'));
}

/** 归类附件类型：image | video | voice | file。 */
export function classifyContentType(contentType) {
  if (isImageContentType(contentType)) return 'image';
  if (isVideoContentType(contentType)) return 'video';
  if (isVoiceContentType(contentType)) return 'voice';
  return 'file';
}

/** 字节数格式化为人类可读文本（入站消息里提示文件大小用）。 */
export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + 'B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + 'KB';
  return (n / (1024 * 1024)).toFixed(1) + 'MB';
}

/** 处理 // 开头的协议相对 URL（补 https:）。 */
function normalizeUrl(url) {
  if (typeof url !== 'string') return '';
  return url.startsWith('//') ? 'https:' + url : url;
}

/** 文件名净化：去路径、替换文件系统非法字符（保留中文等 Unicode）。 */
function sanitizeFilename(name) {
  const raw = typeof name === 'string' && name.trim() !== '' ? name : 'attachment';
  const base = basename(raw.replace(/\\/g, '/'));
  const safe = base.replace(/[<>:"|?*\x00-\x1f]/g, '_').trim().normalize('NFC');
  return safe || 'attachment';
}

/** 统一为 POSIX 分隔符，注入 prompt 的路径跨平台一致。 */
function toPosixPath(p) {
  return String(p).split(sep).join('/');
}

/** 防重名：原名 + 时间戳 + 随机数。 */
function uniqueFilename(name) {
  const base = sanitizeFilename(name);
  const ext = extname(base);
  const stem = basename(base, ext);
  const rand = randomBytes(4).toString('hex');
  return stem + '_' + Date.now() + '_' + rand + ext;
}

// ── SSRF 防护：阻断解析到私有 / 保留地址的主机 ──────────────
const PRIVATE_RANGES = [
  [0x0a000000n, 8], // 10.0.0.0/8
  [0xac100000n, 12], // 172.16.0.0/12
  [0xc0a80000n, 16], // 192.168.0.0/16
  [0x7f000000n, 8], // 127.0.0.0/8
  [0xa9fe0000n, 16], // 169.254.0.0/16
  [0xe0000000n, 4], // 224.0.0.0/4
];

function ipToBigInt(ip) {
  return ip.split('.').reduce((acc, octet) => (acc << 8n) | BigInt(Number(octet)), 0n);
}

function isPrivateIP(ip) {
  const val = ipToBigInt(ip);
  return PRIVATE_RANGES.some(([mask, prefix]) => (val >> (32n - BigInt(prefix))) === (mask >> (32n - BigInt(prefix))));
}

/**
 * IPv6 私网 / 保留地址判定（按文档前缀，命中即拒绝）：
 *   ::/::1（未指定/回环）、fc00::/7（ULA）、fe80::/10（link-local）、ff00::/8（组播）、
 *   fec0::/10（site-local）、::ffff:a.b.c.d 与 ::a.b.c.d（IPv4 映射/兼容，交由 IPv4 规则判定）、
 *   2002::/16（6to4）、2001:0::/32（Teredo）—— 这两类会把 IPv4 内网地址嵌进 IPv6。
 */
function isPrivateIPv6(ip) {
  const value = String(ip || '').toLowerCase().split('%')[0].trim();
  if (value === '') return true;
  if (value.includes('.')) {
    const tail = value.slice(value.lastIndexOf(':') + 1);
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(tail) ? isPrivateIP(tail) : true;
  }
  if (value.startsWith('::')) return true;
  if (value.startsWith('fc') || value.startsWith('fd')) return true;
  if (value.startsWith('fe8') || value.startsWith('fe9') || value.startsWith('fea') || value.startsWith('feb')) return true;
  if (value.startsWith('ff')) return true;
  if (value.startsWith('fec') || value.startsWith('fed') || value.startsWith('fee') || value.startsWith('fef')) return true;
  if (value.startsWith('2002:')) return true;
  if (value.startsWith('2001:0:') || value.startsWith('2001:0000:')) return true;
  return false;
}

/**
 * DNS 解析并阻断内网地址；A / AAAA 都查，任一命中私网即拒绝，解析失败直接抛错（宁可不下载）。
 * 注意：DNS 校验与实际 fetch 之间仍存在 TOCTOU 窗口（本插件不引入 undici 依赖去固定 IP，
 * 保持「零新依赖」约束）；同时下载使用 redirect:'error'，避免重定向绕过校验。
 */
async function assertSafeHostname(hostname) {
  const [v4, v6] = await Promise.all([
    dns.promises.resolve4(hostname).catch(() => []),
    dns.promises.resolve6(hostname).catch(() => []),
  ]);
  if (v4.length === 0 && v6.length === 0) throw new Error('DNS 解析失败: ' + hostname);
  for (const addr of v4) {
    if (isPrivateIP(addr)) throw new Error('SSRF blocked: ' + hostname + ' -> ' + addr);
  }
  for (const addr of v6) {
    if (isPrivateIPv6(addr)) throw new Error('SSRF blocked: ' + hostname + ' -> ' + addr);
  }
}

/**
 * 安全下载：仅 HTTPS + SSRF 防护 + 流式大小上限 + 超时。图片同时记录摘要供跨消息复用时核对。
 * 先写 .part 临时文件，成功后再 rename 到目标路径（原子落盘，失败清理临时文件）。
 */
async function download(url, destPath, maxBytes, image, verifyImage = false, origin) {
  const hash = image ? createHash('sha256') : null;
  const parsed = new URL(normalizeUrl(url));
  if (parsed.protocol !== 'https:') throw new Error('Only HTTPS allowed: ' + parsed.protocol);
  await assertSafeHostname(parsed.hostname);
  if (origin && !origin.valid()) throw new Error('引用已失效');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('download timeout')), DOWNLOAD_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  const tmpPath = destPath + '.part-' + process.pid + '-' + Date.now();
  let handle;
  try {
    // redirect:'error' 防止 3xx 跳转到内网绕过 SSRF 校验
    const resp = await fetch(parsed.toString(), { signal: controller.signal, redirect: 'error' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const declared = Number(resp.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error('Download exceeds ' + formatFileSize(maxBytes));
    }
    if (!resp.body) throw new Error('响应没有 body');
    handle = await openFile(tmpPath, 'w', 0o600);
    const reader = resp.body.getReader();
    // 原生图也保留文件头校验结果。复用给引用链接时仍需满足更严格的图片检查。
    const header = image || verifyImage ? Buffer.alloc(12) : null;
    let total = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value = chunk.value;
      if (!value || value.byteLength === 0) continue;
      if (header && total < header.length) header.set(value.subarray(0, header.length - total), total);
      total += value.byteLength;
      // 边读边判：超过上限立即取消流并抛错，避免把整个大文件读进内存
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* 取消失败也要抛原始超限错误 */
        }
        throw new Error('Download exceeds ' + formatFileSize(maxBytes));
      }
      hash?.update(value);
      await handle.write(value);
    }
    const verified = !!header && total >= header.length && !!sniffImageMediaType(header);
    if (verifyImage && !verified) throw new Error('引用链接未返回图片');
    await handle.close();
    handle = undefined;
    if (origin && !origin.valid()) throw new Error('引用已失效');
    renameSync(tmpPath, destPath);
    return { bytes: total, sha256: hash?.digest('hex'), verified, localPath: destPath };
  } catch (err) {
    try {
      if (handle) await handle.close();
    } catch {
      /* 忽略 */
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      /* 临时文件可能不存在 */
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 下载消息里的富媒体附件到本地 mediaDir。
 * @param {object} args
 * @param {Array<object>} args.attachments QQ 附件数组（content_type/filename/url/size）
 * @param {string} args.mediaDir 下载目录（绝对路径）
 * @param {number} [args.maxBytes] 单文件上限
 * @param {object} [args.logger] 日志对象
 * @returns {Promise<Array<{attachmentIndex:number, filename:string, contentType:string, localPath:string, size:number, url:string, sha256?:string}>>}
 */
export async function downloadMediaAttachments(args = {}) {
  return downloadBatch(args, new Map());
}

// 复用范围仅限同一次处理。按类型分开，只有已识别的 QQ 图片允许签名轮换。
function downloadKey(kind, url) {
  if (kind === 'voice' || typeof url !== 'string' || !url) return '';
  const key = kind === 'image' && qqMediaKey(url);
  return key ? 'qq:' + key : kind + ':' + normalizeUrl(url);
}

async function downloadBatch({ attachments, mediaDir, maxBytes = DEFAULT_MAX_BYTES, logger, includeVoice = false }, media, { origin, cached, active } = {}) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.some(a => (a?.url || a?.voice_wav_url) && (includeVoice || !isVoiceContentType(a.content_type)))) return [];

  const results = [];
  const guard = active ? { valid: () => active() && (!origin || origin.valid()) } : origin;
  // 原图的同一签名失败后，本轮不再请求。轮换后的完整地址仍可单独尝试。
  const attempted = origin && new Set();
  try {
    mkdirSync(mediaDir, { recursive: true });
  } catch (err) {
    logger?.warn?.('创建媒体目录失败，跳过附件下载: ' + (err && err.message));
    return results;
  }

  for (const [index, att] of list.entries()) {
    if (guard && !guard.valid()) break;
    // 近期记录只存前四份文件。补取时不把其余空位当作新的下载请求。
    if (cached && index >= cached.length) break;
    if (!att || (!att.url && !att.voice_wav_url)) continue;
    const contentType = classifyContentType(att.content_type);
    if (!includeVoice && contentType === 'voice') continue;
    // 语音：voice_wav_url 是 QQ 官方给的 WAV 直链，url 是 SILK；优先 WAV，避免解码 SILK。
    const sourceUrl = contentType === 'voice' && typeof att.voice_wav_url === 'string' && att.voice_wav_url.trim() !== ''
      ? att.voice_wav_url.trim()
      : att.url;
    const limit = att.fromLink ? Math.min(IMAGE_LIMIT, maxBytes) : maxBytes;
    try {
      if (Number(att.size) > limit) {
        logger?.debug?.('附件超过大小上限，跳过下载: ' + contentType);
        continue;
      }
      // 先排除被填进文件名的签名地址，避免 basename 去掉主机后留下下载参数。
      const filename = mediaFallback(att.filename, '');
      const key = downloadKey(contentType, sourceUrl);
      let saved = media?.get(key);
      const prior = cached?.[index];
      if (!saved && prior?.path && prior.sha256 && prior.url === sourceUrl && contentType === 'image') {
        try {
          const data = await readMediaFile(prior, Math.min(limit, IMAGE_LIMIT), mediaDir);
          saved = { bytes: data.length, sha256: prior.sha256, localPath: prior.path, verified: !!sniffImageMediaType(data) };
          if (key) media?.set(key, saved);
        } catch { /* 文件已清理或内容变化，只按这个位置的原地址补取 */ }
      }
      if (!saved) {
        if (attempted?.has(sourceUrl)) continue;
        attempted?.add(sourceUrl);
        const path = toPosixPath(join(mediaDir, (contentType === 'image' ? 'qq-image-' : '') + uniqueFilename(filename)));
        saved = await download(sourceUrl, path, limit, contentType === 'image', att.fromLink, guard);
        if (key) media?.set(key, saved);
        logger?.debug?.('附件已下载: ' + contentType + ' (' + formatFileSize(saved.bytes) + ')');
      }
      if (saved.bytes > limit || (att.fromLink && !saved.verified)) continue;
      const { bytes, sha256, localPath } = saved;
      results.push({
        filename: filename || basename(localPath),
        contentType,
        localPath,
        size: bytes,
        ...(sha256 ? { sha256 } : {}),
        url: att.url,
        attachmentIndex: includeVoice && contentType === 'voice' && Number.isInteger(att.attachmentIndex)
          ? att.attachmentIndex : index,
      });
    } catch (err) {
      // 单个附件失败不影响其它附件与整条消息
      logger?.warn?.(att.fromLink ? '引用图片链接下载失败' : '附件下载失败: ' + contentType);
    }
  }
  return results;
}

/**
 * 频率门控后逐条准备附件，即时消息与自适应批次共用同一套下标、复用和来源检查。
 * 结果写入 ctx.state.downloadedFiles / ctx.state.downloadedQuoteFiles 供 inbound 组装。
 * @param {object} args
 * @param {object} args.logger 日志对象
 * @param {string} args.mediaDir 媒体目录绝对路径
 * @param {number} [args.maxBytes] 单文件下载上限
 * @param {Function} [args.downloadAttachments] 可注入的离线下载器
 * @param {Function} [args.voiceTranscriber] 即时入口的语音转写器
 */
export function createAttachmentPreparer({ logger, mediaDir, voiceTranscriber, maxBytes = DEFAULT_MAX_BYTES, downloadAttachments } = {}) {
  const downloadFiles = downloadAttachments === undefined ? downloadBatch : async (args, _media, { origin, active }) => {
    if (!args.attachments?.length || typeof downloadAttachments !== 'function' ||
        (active && !active()) || (origin && !origin.valid())) return [];
    try {
      const files = await downloadAttachments(args);
      return Array.isArray(files) ? files : [];
    } catch {
      logger?.warn?.('附件下载失败，保留原位置');
      return [];
    }
  };
  return async function prepare(ctx, active) {
    ctx.state.downloadedFiles = [];
    ctx.state.downloadedQuoteFiles = [];
    try {
      const msg = ctx.message || {};
      // 每条原消息单独复用。旧装配只有合并 ID，缺少附件边界时仍禁用复用。
      const media = ctx.state.mergedMessageIds ? null : new Map();
      const downloaded = ctx.state.historyOnly ? [] : await downloadFiles({
        attachments: msg.attachments,
        mediaDir,
        maxBytes,
        logger,
      }, media, { active });
      ctx.state.downloadedFiles = downloaded;
      if (active && !active()) return;

      // 语音：机器人的 ASR（DeepSeek 官方）优先；未开启/失败时保留 QQ 自带 asr_refer_text。
      if (typeof voiceTranscriber === 'function') {
        // 下载和转写都可能跳过单个文件，保留原消息下标。
        const voiceAtts = [];
        for (const [attachmentIndex, att] of (Array.isArray(msg.attachments) ? msg.attachments : []).entries()) {
          if (att && classifyContentType(att.content_type) === 'voice' &&
              (att.url || att.voice_wav_url) && !att.asr_refer_text?.trim?.()) {
            voiceAtts.push({ ...att, attachmentIndex });
          }
        }
        if (voiceAtts.length > 0) {
          const voiceFiles = await downloadMediaAttachments({
            attachments: voiceAtts,
            mediaDir,
            maxBytes,
            logger,
            includeVoice: true,
          });
          if (voiceFiles.length > 0) {
            const processedVoices = await voiceTranscriber({ message: msg, files: voiceFiles });
            if (Array.isArray(processedVoices) && processedVoices.length > 0) {
              ctx.state.processedAttachments = processedVoices;
            }
          }
        }
      }

      // 引用消息里的附件单独下载（结构转换成 RawAttachment 复用同一实现）
      const quote = ctx.state.quote;
      const origin = quote && cachedQuoteOrigin(msg);
      // 解析后可能排过队。前一条引用可能已补全，原本齐全的文件也可能已被清理。
      const cached = origin?.valid() ? origin.cached() : undefined;
      if (origin && cached?.files && !cached.hit && !quote.attachments?.length) {
        quote.attachments = origin.images();
        quote.imageSource = 'original-message';
      }
      const quoteAttachments = Array.isArray(quote?.attachments) ? quote.attachments : [];
      if (quoteAttachments.length > 0) {
        const rawQuote = quoteAttachments.map(a => a && ({
          content_type: a.contentType || '',
          filename: a.filename || '',
          size: a.size ?? 0,
          fromLink: a.fromLink === true,
          url: a.url,
        }));
        ctx.state.downloadedQuoteFiles = cached?.hit ? [] : await downloadFiles({
          attachments: rawQuote,
          mediaDir,
          maxBytes,
          logger,
        }, media, { origin, cached: cached?.files, active });
        if (cached?.hit || (origin && !origin.valid())) {
          ctx.state.quote.attachments = [];
          ctx.state.downloadedQuoteFiles = [];
          delete ctx.state.quote.imageSource;
        }
      }
    } catch (err) {
      // 附件下载是增强能力，失败绝不阻断消息
      logger?.warn?.('附件处理异常，保留原位置');
    }
  };
}

export function createAttachmentMiddleware(options) {
  const prepare = createAttachmentPreparer(options);
  return async function attachmentProcessor(ctx, next) {
    for (const entry of ctx.state.privateBatch ?? [ctx]) {
      if (ctx.signal?.aborted) return;
      await prepare(entry);
    }
    await next();
  };
}
