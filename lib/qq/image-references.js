import { unlink } from 'node:fs/promises';
import { readMediaFile } from './media-file.js';
import { sniffImageMediaType } from '../tools/vision.js';
import { IMAGE_LIMIT } from '../core/imagegen.js';
import { resolveReference, resolveReferenceTokens, REFERENCE_LABELS } from '../core/bot-references.js';
import { downloadMediaAttachments, isImageContentType } from './attachment.js';

import { cachedQuoteOrigin, qqImageUrl } from './quote-images.js';
export { qqImageUrl };

export async function identityReference(db, botId, slot, attachments, profileId = '') {
  if (!Object.hasOwn(REFERENCE_LABELS, slot)) return null;
  const token = resolveReferenceTokens(db, botId, profileId)[slot];
  const image = resolveReference(db, botId, profileId, slot, token);
  if (!image) return null;
  const ref = await attachments.saveImage({ data: image.bytes, mediaType: image.type });
  return { ref, label: 'Bot ' + REFERENCE_LABELS[slot], slot, token, identity: true };
}

export function replacementFiles(ctx, panelReply = false) {
  const files = [];
  for (const [source, list] of [['本条', ctx.message?.attachments], ['引用', panelReply ? [] : ctx.state?.quote?.attachments]]) {
    for (const a of Array.isArray(list) ? list : []) {
      if (isImageContentType(a?.content_type ?? a?.contentType)) {
        const index = source === '本条' ? ctx.message.msgIdx || ctx.message.messageId
          : ctx.message?.refMsgIdx || ctx.state?.quote?.refKey;
        const origin = source === '引用' && cachedQuoteOrigin(ctx.message);
        files.push({ source, url: a.url, size: a.size, index, fromLink: a.fromLink === true, ...(origin ? { origin } : {}) });
      }
    }
  }
  return files;
}

// 命令在附件中间件前执行。核对原发起人和图号后才下载，禁止使用指令文本里的路径或 URL。
export async function replacementReference(file, mediaDir, attachments, download = downloadMediaAttachments) {
  if (file.origin && !file.origin.valid()) return null;
  const url = qqImageUrl(file.url);
  if (!url) return null;
  const [saved] = await download({ attachments: [{ content_type: 'image', url, size: file.size, filename: 'revision', fromLink:file.fromLink }],
    mediaDir, maxBytes: IMAGE_LIMIT });
  if (!saved) return null;
  try {
    if (file.origin && !file.origin.valid()) return null;
    return await fileReference(attachments, mediaDir, { path: saved.localPath, sha256: saved.sha256, url, label: file.source + '替换图' });
  } finally { await unlink(saved.localPath).catch(() => {}); }
}

export async function saveImage(attachments, data) {
  const mediaType = sniffImageMediaType(data);
  if (!mediaType || mediaType === 'image/gif' || data.length > IMAGE_LIMIT) throw new Error('image_payload');
  return attachments.saveImage({ data, mediaType });
}

export class GifReferenceError extends Error {}

// 仅转换 QQ 改图素材。按实际文件头判断，QQ 的附件名和 MIME 可能与内容不同。
async function gifFrame(bytes) {
  try {
    const { default: sharp } = await import('sharp');
    const frame = await sharp(bytes, { page: 0, pages: 1, limitInputPixels: 16_000_000 })
      .png().toBuffer();
    if (frame.length > IMAGE_LIMIT) throw new Error('frame_size');
    return frame;
  } catch {
    throw new GifReferenceError('无法提取 GIF 首帧，请引用一张静态 PNG、JPEG 或 WebP 图片。');
  }
}

// 文件只能来自 QQ 附件中间件。确认前固定为不可变附件，确认后不再打开工作区路径。
export async function fileReference(attachments, mediaDir, file) {
  if (file?.available && !file.available()) throw new Error('reference');
  // 改稿指令在附件中间件之前处理，原临时文件已清理，只复用已校验的 DSH 附件。
  if (file?.recent && file.ref) return { ref: file.ref, label: file.label, url: file.url, gifFrame: file.gifFrame };
  if (!mediaDir) throw new Error('reference');
  const data = await readMediaFile(file, IMAGE_LIMIT, mediaDir);
  if (file.available && !file.available()) throw new Error('reference');
  if (sniffImageMediaType(data) === 'image/gif') {
    // 不用动画原地址预览静态帧，拼版和绘图均从同一份宿主附件读取。
    return { ref: await saveImage(attachments, await gifFrame(data)), label: file.label, gifFrame: true };
  }
  return { ref: await saveImage(attachments, data), label: file.label, url: file.url };
}
