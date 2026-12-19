import { basename, relative, sep } from 'node:path';

// 仅用于已规范化的本地路径。新下载的 QQ 图片带类型前缀，旧下载保留常见图片后缀。
export function protectedMediaPath(file, mediaDir, all = false) {
  if (!mediaDir) return false;
  const rel = relative(mediaDir, file);
  if (rel === '..' || rel.startsWith('..' + sep)) return false;
  return !rel || all || /^qq-image-|\.(?:png|jpe?g|webp|gif|bmp|avif|heic|svg)$/i.test(basename(file));
}
