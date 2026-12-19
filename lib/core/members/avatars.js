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

// 仅缓存成功取到的群友头像。临时 QQ 地址和机器人自身头像始终只在内存中。
function memberCache(db, now) {
  if (!db) return null;
  const prune = db.prepare('DELETE FROM member_avatars WHERE expires <= ?');
  prune.run(now());
  const where = ' FROM member_avatars a JOIN members m ON m.id=a.member_id AND m.bot_id=a.bot_id' +
    ' JOIN bots b ON b.id=a.bot_id AND b.app_id=a.app_id' +
    ' WHERE a.member_id=? AND a.bot_id=? AND a.app_id=? AND m.openid=? AND a.expires>?';
  const lookup = db.prepare('SELECT a.token' + where);
  const load = db.prepare('SELECT a.media_type, a.data' + where + ' AND a.token=?');
  const save = db.prepare('INSERT OR REPLACE INTO member_avatars(member_id,bot_id,app_id,token,expires,media_type,data)' +
    ' SELECT m.id,m.bot_id,b.app_id,?,?,?,? FROM members m JOIN bots b ON b.id=m.bot_id' +
    ' WHERE m.id=? AND m.bot_id=? AND b.app_id=? AND m.openid=?');
  const trim = db.prepare('DELETE FROM member_avatars WHERE member_id IN (' +
    'SELECT member_id FROM member_avatars WHERE bot_id=? ORDER BY expires DESC,member_id DESC LIMIT -1 OFFSET 512)');
  return {
    token(m, app) { return lookup.get(m.id, m.botId, app, m.openid, now())?.token; },
    read(m, app, token) {
      if (!token) return null;
      const row = load.get(m.id, m.botId, app, m.openid, now(), token);
      return row && { type: row.media_type, bytes: Buffer.from(row.data) };
    },
    save(m, app, token, image) {
      const stamp = now();
      prune.run(stamp);
      save.run(token, stamp + 30 * 24 * HOUR, image.type, image.bytes, m.id, m.botId, app, m.openid);
      trim.run(m.botId);
    },
  };
}

export function createMemberAvatars({ db, now = Date.now, fetchImage = fetch } = {}) {
  const cache = memberCache(db, now);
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
      return previous.token;
    }
    drop(member.id);
    if (entries.size >= 1024) drop(entries.keys().next().value);
    entries.set(member.id, {
      botId: member.botId, openid: member.openid, appId, url,
      token: randomUUID(), expires: now() + 24 * HOUR,
    });
    return entries.get(member.id).token;
  }
  async function read(member, appId, token) {
    const entry = current(member, appId);
    if (!entry) return Number.isInteger(member.id) ? cache?.read(member, appId, token) ?? null : null;
    if (entry.token !== token) return null;
    const hit = images.get(member.id);
    if (hit && hit.until > now()) return hit.image;
    if (!entry.pending) {
      entry.pending = download(fetchImage, entry.url).catch(() => null).then(image => {
        entry.pending = null;
        if (current(member, appId) !== entry) return null;
        if (image && Number.isInteger(member.id)) {
          try { cache?.save(member, appId, token, image); } catch { /* 缓存失败不影响当前头像 */ }
        }
        if (images.size >= 32) images.delete(images.keys().next().value);
        images.set(member.id, { image, until: now() + (image ? HOUR : 60_000) });
        return image;
      });
    }
    return entry.pending;
  }
  // 控制台断网或临时链接失效时仍可显示上次成功读取的头像。工具不借用旧图片。
  async function display(member, appId, token) {
    const image = await read(member, appId, token);
    if (image || !cache || !token || current(member, appId)?.token !== token) return image;
    return cache.read(member, appId, cache.token(member, appId)) ?? null;
  }
  // 机器人与群成员共享下载限制，字符串键不会与数字成员行 ID 冲突。
  const self = botId => ({ id: 'bot:' + botId, botId });
  return {
    remember, read, display, drop,
    rememberBot: (botId, appId, url) => remember(self(botId), appId, url),
    botToken: bot => current(self(bot.id), bot.appId)?.token,
    readBot: (bot, token) => read(self(bot.id), bot.appId, token),
    token: (member, appId) => current(member, appId)?.token ?? cache?.token(member, appId),
    dropBot(botId) {
      for (const [id, entry] of entries) if (entry.botId === botId) drop(id);
    },
  };
}
