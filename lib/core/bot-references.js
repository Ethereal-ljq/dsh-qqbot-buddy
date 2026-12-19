import { randomUUID } from 'node:crypto';
import { get, run, withTx } from './db.js';

export const REFERENCE_LABELS = Object.freeze({ portrait: '标准形象', fullBody: '全身形象' });

// 只在实际改图或已登录的预览请求中读取图片。控制台状态和模型上下文只需知道有哪些形象。
export function referenceTokens(db, botId) {
  const tokens = { portrait: '', fullBody: '' };
  if (db) for (const row of db.prepare('SELECT slot, token FROM bot_references WHERE bot_id=?').all(botId)) {
    tokens[row.slot] = row.token;
  }
  return tokens;
}

export function profileReferenceTokens(db, profileId) {
  const tokens = { portrait: '', fullBody: '' };
  if (db && profileId) {
    for (const row of db.prepare('SELECT slot, token FROM profile_references WHERE profile_id=?').all(profileId)) {
      tokens[row.slot] = row.token;
    }
  }
  return tokens;
}

/** 生效参考形象令牌：优先配置档单独覆盖，缺省继承所属机器人默认形象。 */
export function resolveReferenceTokens(db, botId, profileId = '') {
  const inherited = referenceTokens(db, botId);
  const own = profileId ? profileReferenceTokens(db, profileId) : { portrait: '', fullBody: '' };
  return {
    portrait: own.portrait || inherited.portrait || '',
    fullBody: own.fullBody || inherited.fullBody || '',
  };
}

/** 配置档参考形象视图（自身覆盖 / 机器人继承 / 最终生效），供控制台展示。 */
export function profileReferenceState(db, botId, profileId) {
  const inherited = referenceTokens(db, botId);
  const own = profileReferenceTokens(db, profileId);
  return {
    own,
    inherited,
    effective: {
      portrait: own.portrait || inherited.portrait || '',
      fullBody: own.fullBody || inherited.fullBody || '',
    },
  };
}

export function botReference(db, botId, slot, token) {
  if (!db || !token || !Object.hasOwn(REFERENCE_LABELS, slot)) return null;
  const row = get(db, 'SELECT media_type, data FROM bot_references WHERE bot_id=? AND slot=? AND token=?', botId, slot, token);
  return row ? { type: row.media_type, bytes: Buffer.from(row.data) } : null;
}

export function profileReference(db, profileId, slot, token) {
  if (!db || !profileId || !token || !Object.hasOwn(REFERENCE_LABELS, slot)) return null;
  const row = get(db, 'SELECT media_type, data FROM profile_references WHERE profile_id=? AND slot=? AND token=?', profileId, slot, token);
  return row ? { type: row.media_type, bytes: Buffer.from(row.data) } : null;
}

/**
 * 读取配置档最终生效的参考形象字节：
 *  - 若该配置档对该槽位设置了覆盖，仅接受覆盖令牌（不再接受旧的机器人默认令牌）；
 *  - 否则回退读取所属机器人的默认参考形象。
 */
export function resolveReference(db, botId, profileId, slot, token) {
  if (!db || !token || !Object.hasOwn(REFERENCE_LABELS, slot)) return null;
  if (profileId) {
    const ownToken = profileReferenceTokens(db, profileId)[slot];
    if (ownToken) return ownToken === token ? profileReference(db, profileId, slot, token) : null;
  }
  return botReference(db, botId, slot, token);
}

export function writeReference(db, bot, slot, expected, image) {
  if (!Object.hasOwn(REFERENCE_LABELS, slot)) return null;
  return withTx(db, () => {
    if (!get(db, 'SELECT 1 FROM bots WHERE id=? AND app_id=?', bot.id, bot.appId) ||
        referenceTokens(db, bot.id)[slot] !== expected) return null;
    if (image) {
      run(db, 'INSERT OR REPLACE INTO bot_references(bot_id,slot,token,media_type,data) VALUES(?,?,?,?,?)',
        bot.id, slot, randomUUID(), image.type, image.bytes);
    } else run(db, 'DELETE FROM bot_references WHERE bot_id=? AND slot=?', bot.id, slot);
    return referenceTokens(db, bot.id);
  });
}

export function writeProfileReference(db, bot, profileId, slot, expected, image) {
  if (!profileId || !Object.hasOwn(REFERENCE_LABELS, slot)) return null;
  return withTx(db, () => {
    if (!get(db, 'SELECT 1 FROM bots WHERE id=? AND app_id=?', bot.id, bot.appId) ||
        !get(db, 'SELECT 1 FROM profiles WHERE id=? AND bot_id=?', profileId, bot.id) ||
        profileReferenceTokens(db, profileId)[slot] !== expected) return null;
    if (image) {
      run(db, 'INSERT OR REPLACE INTO profile_references(profile_id,bot_id,slot,token,media_type,data) VALUES(?,?,?,?,?,?)',
        profileId, bot.id, slot, randomUUID(), image.type, image.bytes);
    } else run(db, 'DELETE FROM profile_references WHERE profile_id=? AND slot=?', profileId, slot);
    return profileReferenceState(db, bot.id, profileId);
  });
}
