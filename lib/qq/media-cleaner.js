/**
 * media.ttlHours 由系统设置提供，0 禁用，未设置时保留七天。
 * 媒体文件写入后不再变更，mtime 即下载时间。
 */
import { lstat, opendir, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { mediaRetentionHours } from '../core/config/deploy.js';

export const DEFAULT_TTL_HOURS = mediaRetentionHours();
const HOUR_MS = 60 * 60 * 1000;

/** 按 mtime 清理过期媒体文件，返回本次实际删除的文件数。 */
export async function cleanupExpiredMedia({ mediaDir, ttlHours, logger } = {}) {
  const hours = mediaRetentionHours(ttlHours);
  if (!hours || typeof mediaDir !== 'string' || !isAbsolute(mediaDir)) return 0;
  const cutoff = Date.now() - hours * HOUR_MS;
  const dir = resolve(mediaDir);
  let removed = 0, failures = 0;
  try {
    // 只处理实际媒体目录的直接子文件。目录本身及上级路径都不能借链接指到别处。
    if (await realpath(dir) !== dir) return 0;
    const root = await lstat(dir);
    if (!root.isDirectory()) return 0;
    for await (const entry of await opendir(dir)) {
      if (!entry.isFile()) continue;
      const path = join(dir, entry.name);
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.nlink !== 1 || !(info.mtimeMs < cutoff)) continue;
        // 长扫描期间目录可能已被替换。确认仍在同一目录，再检查文件没有被改写。
        const current = await lstat(dir);
        if (!current.isDirectory() || current.dev !== root.dev || current.ino !== root.ino) break;
        const latest = await lstat(path);
        if (!latest.isFile() || latest.nlink !== 1 || latest.dev !== info.dev || latest.ino !== info.ino ||
            latest.mtimeMs !== info.mtimeMs) continue;
        await unlink(path);
        removed++;
      } catch (err) {
        // 另一次手动或定时清理已先行删除时，不重复计数。
        if (err?.code !== 'ENOENT') failures++;
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') logger?.warn?.('读取媒体目录失败');
  }
  if (failures) logger?.warn?.('清理媒体文件失败 ' + failures + ' 次');
  if (removed) logger?.info?.('已清理 ' + removed + ' 个过期媒体文件');
  return removed;
}

/** 启动时清理一次，之后每小时一次。返回可重复调用的停止函数。 */
export function startMediaCleanup(ctx, { mediaDir, ttlHours, logger } = {}) {
  const hours = mediaRetentionHours(ttlHours);
  if (!hours || typeof mediaDir !== 'string' || !isAbsolute(mediaDir)) return () => {};
  const runOnce = () => {
    cleanupExpiredMedia({ mediaDir, ttlHours: hours, logger }).catch(() => logger?.warn?.('媒体清理失败'));
  };
  runOnce();
  logger?.info?.('媒体清理已启动 (ttl=' + hours + 'h)');
  const timer = setInterval(runOnce, HOUR_MS);
  timer.unref?.();
  const stop = () => clearInterval(timer);
  if (typeof ctx?.effect === 'function') {
    try {
      ctx.effect(() => stop, 'qqbot-buddy.media-cleanup');
    } catch {
      logger?.warn?.('注册媒体清理生命周期失败');
    }
  }
  return stop;
}
