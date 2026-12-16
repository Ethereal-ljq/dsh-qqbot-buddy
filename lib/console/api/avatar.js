import { notFound } from './helpers.js';

export function sendAvatar(ctx, image) {
  if (!image) throw notFound('头像不可用');
  ctx.res.writeHead(200, {
    'Content-Type': image.type, 'Content-Length': image.bytes.length,
    'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
  });
  ctx.res.end(image.bytes);
  return ctx.raw;
}
