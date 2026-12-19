import { sniffImageMediaType } from '../tools/vision.js';
import { IMAGE_LIMIT } from '../core/imagegen.js';

// 图号用固定路径绘制，在无字体的宿主中也能与 QQ 消息里的用途说明一一对应。
const digits = [
  'M21 21 L29 15 V39 M21 39 H37',
  'M18 22 C18 10 39 12 35 24 L18 39 H37',
  'M18 16 H35 L25 26 C40 23 39 44 18 38',
  'M30 14 L16 31 H39 M33 20 V40',
];
const width = 756, tileHeight = 292, gap = 12;
const background = '#1c2030';

export async function renderReferenceSheet(items, attachments, signal) {
  if (items.length < 2 || items.length > 4 || items.some(item => item.avatar)) return null;
  const { default: sharp } = await import('sharp');
  const columns = items.length === 3 ? 3 : 2;
  const tileWidth = (width - gap) / columns - gap;
  const layers = [];
  // 顺序解码限制峰值内存，永不读取用户指定的路径，也不重新下载 QQ 图片。
  for (const [i, item] of items.entries()) {
    signal?.throwIfAborted();
    const { data } = await attachments.readImage(item.ref, signal);
    if (!data?.length || data.length > IMAGE_LIMIT ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(sniffImageMediaType(data))) return null;
    const left = gap + (i % columns) * (tileWidth + gap);
    const top = gap + Math.floor(i / columns) * (tileHeight + gap);
    const tile = await sharp(data, { limitInputPixels: 32_000_000, pages: 1 })
      .autoOrient().resize(tileWidth, tileHeight, { fit: 'contain', background: '#34394d' })
      .flatten({ background: '#f0f1f7' }).png().toBuffer();
    const badge = '<svg width="54" height="54" xmlns="http://www.w3.org/2000/svg">' +
      '<rect width="54" height="54" rx="15" fill="#1c183e" fill-opacity="0.92"/>' +
      '<path d="' + digits[i] + '" stroke="white" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    layers.push({ input: tile, left, top }, { input: Buffer.from(badge), left: left + 9, top: top + 9 });
  }
  const rows = Math.ceil(items.length / columns);
  return sharp({ create: { width, height: rows * (tileHeight + gap) + gap,
    channels: 3, background } }).composite(layers).jpeg({ quality: 86 }).toBuffer();
}
