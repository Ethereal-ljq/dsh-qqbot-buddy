import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

// 用同一文件描述符检查和读取。历史副本不能通过符号链接、硬链接或同名替换绕过摘要校验。
export async function readMediaFile(file, limit, mediaDir) {
  if (!file?.path) throw new Error('reference');
  if (mediaDir && (dirname(resolve(file.path)) !== resolve(mediaDir)
      || await realpath(mediaDir) !== resolve(mediaDir))) throw new Error('reference');
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > limit) throw new Error('reference');
    const data = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== data.length || (file.sha256 && createHash('sha256').update(data).digest('hex') !== file.sha256)) {
      throw new Error('reference');
    }
    return data;
  } finally { await handle.close(); }
}
