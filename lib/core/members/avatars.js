import { randomUUID } from 'node:crypto';

const MAX_BYTES = 256 * 1024;
const HOUR = 3600_000;

// 只接受 SDK 消息中的 QQ 头像来源，不接受控制台传入的下载地址。
function source(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    if (!url.hostname.endsWith('.qlogo.cn') && url.hostname !== 'qqbot.qpic.cn') return null;
    return url.href;
  } catch { return null; }
}

function signature(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

async function download(fetchImage, url) {
  const response = await fetchImage(url, { redirect: 'error', signal: AbortSignal.timeout(4000) });
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!response.ok || !['image/png', 'image/jpeg', 'image/webp'].includes(type)
      || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    return null;
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  return signature(bytes) === type ? { type, bytes } : null;
}

// 内存仅在同一运行实例内共享。成员行 ID 和应用 ID 都要匹配，地址不进入画像或日志。
export function createMemberAvatars({ now = Date.now, fetchImage = fetch } = {}) {
  const entries = new Map();
  const images = new Map();
  function drop(id) {
    entries.delete(id);
    images.delete(id);
  }
  function current(member, appId) {
    const entry = entries.get(member.id);
    if (!entry || entry.botId !== member.botId || entry.openid !== member.openid || entry.appId !== appId) return null;
    if (entry.expires <= now()) {
      drop(member.id);
      return null;
    }
    return entry;
  }
  function remember(member, appId, value) {
    const url = source(value);
    if (!url || !appId || !member?.id) return;
    const previous = current(member, appId);
    if (previous?.url === url) {
      previous.expires = now() + 24 * HOUR;
      return;
    }
    drop(member.id);
    if (entries.size >= 1024) drop(entries.keys().next().value);
    entries.set(member.id, {
      botId: member.botId, openid: member.openid, appId, url,
      token: randomUUID(), expires: now() + 24 * HOUR,
    });
  }
  async function read(member, appId, token) {
    const entry = current(member, appId);
    if (!entry || entry.token !== token) return null;
    const hit = images.get(member.id);
    if (hit && hit.until > now()) return hit.image;
    if (!entry.pending) {
      entry.pending = download(fetchImage, entry.url).catch(() => null).then(image => {
        entry.pending = null;
        if (current(member, appId) !== entry) return null;
        if (images.size >= 32) images.delete(images.keys().next().value);
        images.set(member.id, { image, until: now() + (image ? HOUR : 60_000) });
        return image;
      });
    }
    return entry.pending;
  }
  // 机器人与群成员共享下载限制，字符串键不会与数字成员行 ID 冲突。
  const self = botId => ({ id: 'bot:' + botId, botId });
  return {
    remember, read, drop,
    rememberBot: (botId, appId, url) => remember(self(botId), appId, url),
    botToken: bot => current(self(bot.id), bot.appId)?.token,
    readBot: (bot, token) => read(self(bot.id), bot.appId, token),
    token: (member, appId) => current(member, appId)?.token,
    dropBot(botId) {
      for (const [id, entry] of entries) if (entry.botId === botId) drop(id);
    },
  };
}
