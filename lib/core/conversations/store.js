/**
 * core/conversations/store —— 统一的按 Bot 独立准入、群聊/私聊台账与单群覆写存储（v29 一刀切版）。
 *
 * 设计原则：
 *  1. QQ 官方协议的 group_openid / user_openid 按 Bot (AppID) 加密隔离，因此准入名单归属每台 Bot 自身，
 *     不再依赖跨 Bot 混在一起的全局 OpenID 白名单。
 *  2. 身份极简，只有两级：管理员（Bot 级管理员 + 可选本群管理员）与普通成员（可选单人静音/拉黑）。
 *  3. 单群覆写（overrides）直接叠加在配置档之上，null/未设置表示继承配置档，实时热生效，无需双轨或重启。
 */
import { all, get, run, withTx } from '../db.js';
import { parsePeer } from '../peer.js';

export const CHANNELS = ['group', 'c2c'];
export const ACCESS_MODES = ['allowlist', 'open', 'disabled'];
export const VALID_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const BOT_ACCESS_KEY = 'bot-access';
const LEGACY_RESTRICTIONS_KEY = 'qq-access';

const REPLY_MODES = new Set(['adaptive', 'mention', 'always', 'probability', 'interval']);
const WRITE_MODES = new Set(['all', 'admin', 'off']);

export function isValidId(value) {
  return typeof value === 'string' && VALID_ID_RE.test(value.trim());
}

export function normalizePeer(peer) {
  if (typeof peer !== 'string') return '';
  const trimmed = peer.trim();
  const parsed = parsePeer(trimmed);
  if (!parsed || (parsed.type !== 'group' && parsed.type !== 'c2c')) return '';
  if (!isValidId(parsed.id)) return '';
  return parsed.type + ':' + parsed.id;
}

export function normalizeIdList(input, max = 500) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of input) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || !isValidId(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

export function normalizeChannelAccess(rule, fallbackMode = 'allowlist') {
  const mode = rule && ACCESS_MODES.includes(rule.mode) ? rule.mode : fallbackMode;
  const allow = normalizeIdList(rule?.allow);
  return { mode, allow };
}

export function normalizeBotAccess(input) {
  return {
    group: normalizeChannelAccess(input?.group, 'allowlist'),
    c2c: normalizeChannelAccess(input?.c2c, 'allowlist'),
  };
}

/**
 * 归一化单群覆写对象：只保留有明确值的键，null/undefined/'' 表示继承配置档。
 */
export function normalizeOverrides(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  if (typeof src.replyEnabled === 'boolean') out.replyEnabled = src.replyEnabled;
  if (typeof src.replyMode === 'string' && REPLY_MODES.has(src.replyMode)) out.replyMode = src.replyMode;
  if (typeof src.imagegenEnabled === 'boolean') out.imagegenEnabled = src.imagegenEnabled;
  if (src.avatarScope === 'self' || src.avatarScope === 'group') out.avatarScope = src.avatarScope;
  if (src.recentScope === 'self' || src.recentScope === 'peer') out.recentScope = src.recentScope;
  if (typeof src.dailyEnabled === 'boolean') out.dailyEnabled = src.dailyEnabled;
  if (typeof src.dailyManual === 'string' && WRITE_MODES.has(src.dailyManual)) out.dailyManual = src.dailyManual;
  if (typeof src.memoryWrite === 'string' && WRITE_MODES.has(src.memoryWrite)) out.memoryWrite = src.memoryWrite;
  if (typeof src.kbWrite === 'string' && WRITE_MODES.has(src.kbWrite)) out.kbWrite = src.kbWrite;
  if (typeof src.shellEnabled === 'boolean') out.shellEnabled = src.shellEnabled;
  if (src.dataMode === 'shared' || src.dataMode === 'strict') out.dataMode = src.dataMode;
  return out;
}

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || raw === '') return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function normalizeMeta(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  if (typeof src.qqGroupName === 'string' && src.qqGroupName.trim()) out.qqGroupName = src.qqGroupName.trim().slice(0, 80);
  if (typeof src.qqUserName === 'string' && src.qqUserName.trim()) out.qqUserName = src.qqUserName.trim().slice(0, 80);
  if (typeof src.groupMemo === 'string' && src.groupMemo.trim()) out.groupMemo = src.groupMemo.trim().slice(0, 300);
  if (typeof src.ownerOpenid === 'string' && src.ownerOpenid.trim()) out.ownerOpenid = src.ownerOpenid.trim().slice(0, 128);
  if (typeof src.unionGroupOpenid === 'string' && src.unionGroupOpenid.trim()) out.unionGroupOpenid = src.unionGroupOpenid.trim().slice(0, 128);
  if (Number.isInteger(Number(src.memberNum)) && Number(src.memberNum) >= 0) out.memberNum = Number(src.memberNum);
  if (Number.isFinite(Number(src.syncedAt)) && Number(src.syncedAt) > 0) out.syncedAt = Number(src.syncedAt);
  return out;
}

function mapConversationRow(row) {
  if (!row) return null;
  return {
    botId: row.bot_id,
    peer: row.peer,
    kind: row.kind,
    name: typeof row.name === 'string' ? row.name : '',
    enabled: row.enabled !== 0,
    overrides: normalizeOverrides(parseJson(row.overrides, {})),
    admins: normalizeIdList(parseJson(row.admins_json, []), 200),
    blocked: normalizeIdList(parseJson(row.blocked_json, []), 500),
    meta: normalizeMeta(parseJson(row.meta_json, {})),
    updatedAt: Number(row.updated_at) || 0,
  };
}

/**
 * 将单群覆写叠加到配置档生效设置上（纯函数，不修改原对象）。
 * 挂在 configStore.getEffectiveSettings(botId, peer) 末尾，让全链路共享唯一真相。
 */
export function applyConversationOverrides(settings, conversation) {
  if (!settings || typeof settings !== 'object') return settings;
  const conv = conversation && typeof conversation === 'object' ? conversation : null;
  const ov = conv?.overrides && typeof conv.overrides === 'object' ? conv.overrides : null;
  if (!conv) return settings;

  const out = structuredClone(settings);

  // 合并本群额外管理员到 admin.openids（保留 Bot 级管理员不变）
  if (Array.isArray(conv.admins) && conv.admins.length > 0) {
    out.admin = out.admin && typeof out.admin === 'object' ? out.admin : { enabled: true, openids: [] };
    const existing = Array.isArray(out.admin.openids) ? out.admin.openids : [];
    out.admin.openids = [...new Set([...existing, ...conv.admins])];
  }

  if (!ov || Object.keys(ov).length === 0) {
    out._conversation = {
      peer: conv.peer,
      name: conv.name || '',
      enabled: conv.enabled !== false,
      overrides: {},
      admins: conv.admins || [],
      blocked: conv.blocked || [],
    };
    return out;
  }

  if (typeof ov.replyEnabled === 'boolean') {
    out.reply = out.reply || {};
    out.reply.enabled = ov.replyEnabled;
  }
  if (ov.replyMode) {
    out.reply = out.reply || {};
    out.reply.mode = ov.replyMode;
  }
  if (typeof ov.imagegenEnabled === 'boolean') {
    out.tools = out.tools || {};
    out.tools.capabilities = out.tools.capabilities || {};
    out.tools.capabilities.imagegen = ov.imagegenEnabled;
    out.tools.capabilities.image_edit = ov.imagegenEnabled;
    if (!ov.imagegenEnabled && out.imagegen) {
      out.imagegen = { ...out.imagegen, source: 'external' };
    }
  }
  if (ov.avatarScope) {
    out.vision = out.vision || {};
    out.vision.avatarScope = ov.avatarScope;
  }
  if (ov.recentScope) {
    out.vision = out.vision || {};
    out.vision.recentScope = ov.recentScope;
  }
  if (typeof ov.dailyEnabled === 'boolean') {
    out.daily = out.daily || {};
    out.daily.enabled = ov.dailyEnabled;
  }
  if (ov.shellEnabled === false) {
    out.tools = out.tools || {};
    out.tools.capabilities = out.tools.capabilities || {};
    out.tools.capabilities.shell = false;
  } else if (ov.shellEnabled === true) {
    out.tools = out.tools || {};
    out.tools.capabilities = out.tools.capabilities || {};
    out.tools.capabilities.shell = true;
  }

  out._conversation = {
    peer: conv.peer,
    name: conv.name || '',
    enabled: conv.enabled !== false,
    overrides: ov,
    admins: conv.admins || [],
    blocked: conv.blocked || [],
  };
  return out;
}

function hasTable(db, name) {
  return Boolean(get(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name));
}

function bumpBotRevision(db, botId) {
  if (!hasTable(db, 'bot_policy_state')) return;
  try {
    run(db, 'UPDATE bot_policy_state SET revision = revision + 1 WHERE bot_id = ?', botId);
  } catch { /* ignore */ }
}

/**
 * 一次性数据割接（幂等）：
 *  1. 把历史上混在 settings('', 'global').access 或启动配置里的 groupAllow / c2cAllow，
 *     按 sessions / messages / flow_messages / bindings 归属到每台 Bot 自己的 bot-access；
 *  2. 同步在 bot_conversations 建立台账；
 *  3. 清除 settings('', 'global') 中已割接的全局 OpenID 列表（不再跨 Bot 混淆）。
 */
export function runAccessCutover(db, startupAccess = null, { now = Date.now, deferWithoutDbSource = false } = {}) {
  if (!db || !hasTable(db, 'bot_conversations')) return { migrated: false, bots: 0 };

  const execute = () => {
    const bots = all(db, 'SELECT id, app_id FROM bots ORDER BY created_at ASC, id ASC');
    const globalRow = get(db, "SELECT value FROM settings WHERE bot_id = '' AND key = 'global'");
    const rawGlobal = parseJson(globalRow?.value, {});
    const globalAccess = rawGlobal.access && typeof rawGlobal.access === 'object' ? rawGlobal.access : {};
    const hasDbGlobalAccess = (
      ACCESS_MODES.includes(globalAccess.groupMode)
      || Array.isArray(globalAccess.groupAllow)
      || ACCESS_MODES.includes(globalAccess.c2cMode)
      || Array.isArray(globalAccess.c2cAllow)
    );
    const hasStartupAccess = Boolean(startupAccess && typeof startupAccess === 'object' && (
      ACCESS_MODES.includes(startupAccess.groupMode)
      || Array.isArray(startupAccess.groupAllow)
      || ACCESS_MODES.includes(startupAccess.c2cMode)
      || Array.isArray(startupAccess.c2cAllow)
    ));

    const effectiveGlobal = {
      groupMode: ACCESS_MODES.includes(globalAccess.groupMode)
        ? globalAccess.groupMode
        : (ACCESS_MODES.includes(startupAccess?.groupMode) ? startupAccess.groupMode : 'allowlist'),
      groupAllow: Array.isArray(globalAccess.groupAllow)
        ? globalAccess.groupAllow
        : (Array.isArray(startupAccess?.groupAllow) ? startupAccess.groupAllow : []),
      c2cMode: ACCESS_MODES.includes(globalAccess.c2cMode)
        ? globalAccess.c2cMode
        : (ACCESS_MODES.includes(startupAccess?.c2cMode) ? startupAccess.c2cMode : 'allowlist'),
      c2cAllow: Array.isArray(globalAccess.c2cAllow)
        ? globalAccess.c2cAllow
        : (Array.isArray(startupAccess?.c2cAllow) ? startupAccess.c2cAllow : []),
    };

    // 统计已知 peer -> 归属 botId 集合；bindings 里的 peer 单独标记以便保留配置档绑定台账
    const peerOwners = new Map();
    const boundPeers = new Map();
    const recordOwner = (botId, peer, isBound = false) => {
      const normalized = normalizePeer(peer);
      if (!normalized || !botId) return;
      let set = peerOwners.get(normalized);
      if (!set) { set = new Set(); peerOwners.set(normalized, set); }
      set.add(botId);
      if (isBound) {
        let bset = boundPeers.get(normalized);
        if (!bset) { bset = new Set(); boundPeers.set(normalized, bset); }
        bset.add(botId);
      }
    };
    for (const table of ['sessions', 'messages', 'flow_messages']) {
      if (!hasTable(db, table)) continue;
      for (const row of all(db, `SELECT DISTINCT bot_id, peer FROM ${table} WHERE peer != ''`)) {
        recordOwner(row.bot_id, row.peer, false);
      }
    }
    if (hasTable(db, 'bindings')) {
      for (const row of all(db, "SELECT bot_id, scope FROM bindings WHERE scope LIKE 'qq:group:%' OR scope LIKE 'qq:c2c:%'")) {
        recordOwner(row.bot_id, row.scope.slice(3), true);
      }
    }

    const stamp = now();
    let migratedBots = 0;

    for (const bot of bots) {
      const existingNew = get(db, 'SELECT value FROM settings WHERE bot_id = ? AND key = ?', bot.id, BOT_ACCESS_KEY);
      let botAccess = existingNew ? normalizeBotAccess(parseJson(existingNew.value, null)) : null;
      if (!existingNew) {
        // 检查是否已有旧版 qq-access 独立限制
        const oldScopedRow = get(db, 'SELECT value FROM settings WHERE bot_id = ? AND key = ?', bot.id, LEGACY_RESTRICTIONS_KEY);
        const oldScoped = parseJson(oldScopedRow?.value, null)?.rules || null;

        // 离线 DB 迁移（无 startupAccess）且库内无全局/旧分 Bot 白名单时，延后到带启动配置的切入点再写
        if (!deferWithoutDbSource || hasDbGlobalAccess || hasStartupAccess || Boolean(oldScoped)) {
          const nextAccess = { group: { mode: 'allowlist', allow: [] }, c2c: { mode: 'allowlist', allow: [] } };
          for (const kind of CHANNELS) {
            const gMode = effectiveGlobal[kind + 'Mode'];
            const gAllowRaw = Array.isArray(effectiveGlobal[kind + 'Allow']) ? effectiveGlobal[kind + 'Allow'] : [];
            const gWildcard = gMode === 'open' || gAllowRaw.includes('*');
            const gCleanAllow = normalizeIdList(gAllowRaw.filter(id => id !== '*'));

            const scopedRule = oldScoped?.[kind];
            if (scopedRule && scopedRule.mode === 'disabled') {
              nextAccess[kind] = { mode: 'disabled', allow: [] };
            } else if (scopedRule && scopedRule.mode === 'allowlist') {
              nextAccess[kind] = { mode: 'allowlist', allow: normalizeIdList(scopedRule.allow) };
            } else if (gMode === 'disabled') {
              nextAccess[kind] = { mode: 'disabled', allow: [] };
            } else if (gWildcard) {
              nextAccess[kind] = { mode: 'open', allow: [] };
            } else {
              // allowlist：只把归属本 Bot 的 OpenID 切进来；如果整机只有 1 台 Bot，全部归给它
              const matched = [];
              for (const id of gCleanAllow) {
                const owners = peerOwners.get(kind + ':' + id);
                if ((owners && owners.has(bot.id)) || (!owners && bots.length === 1)) {
                  matched.push(id);
                }
              }
              nextAccess[kind] = { mode: 'allowlist', allow: matched };
            }
          }

          run(db, `INSERT INTO settings(bot_id, key, value) VALUES(?, ?, ?)
            ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value`,
            bot.id, BOT_ACCESS_KEY, JSON.stringify(nextAccess));

          // 同步登记本 Bot 的白名单 peer 到 bot_conversations
          for (const kind of CHANNELS) {
            for (const id of nextAccess[kind].allow) {
              const peer = kind + ':' + id;
              run(db, `INSERT OR IGNORE INTO bot_conversations(bot_id, peer, kind, name, enabled, overrides, admins_json, blocked_json, updated_at)
                VALUES(?, ?, ?, '', 1, '{}', '[]', '[]', ?)`,
                bot.id, peer, kind, stamp);
            }
          }
          botAccess = nextAccess;
          migratedBots++;
        }
      }

      // 仅对「已配置绑定」或「open 模式下的活跃会话」补建台账，避免把历史调试会话塞进白名单台账
      for (const [peer, owners] of peerOwners.entries()) {
        if (!owners.has(bot.id)) continue;
        const parsed = parsePeer(peer);
        if (!parsed) continue;
        const isBound = boundPeers.get(peer)?.has(bot.id) === true;
        const isOpen = botAccess?.[parsed.type]?.mode === 'open';
        const isListed = botAccess?.[parsed.type]?.allow?.includes(parsed.id) === true;
        if (!isBound && !isOpen && !isListed) continue;
        run(db, `INSERT OR IGNORE INTO bot_conversations(bot_id, peer, kind, name, enabled, overrides, admins_json, blocked_json, updated_at)
          VALUES(?, ?, ?, '', 1, '{}', '[]', '[]', ?)`,
          bot.id, peer, parsed.type, stamp);
      }

      // 统一将遗留的 bot_policy_state 切回单一状态，清除双轨分裂
      if (hasTable(db, 'bot_policy_state')) {
        try {
          run(db, "UPDATE bot_policy_state SET mode = 'legacy', policy_json = NULL, policy_checksum = NULL WHERE bot_id = ? AND mode != 'legacy'", bot.id);
        } catch { /* ignore */ }
      }
    }

    // 清理 settings('', 'global') 中已割接的跨 Bot OpenID 白名单
    if (rawGlobal.access && (rawGlobal.access.groupAllow !== undefined || rawGlobal.access.c2cAllow !== undefined
        || rawGlobal.access.groupMode !== undefined || rawGlobal.access.c2cMode !== undefined)) {
      const nextGlobal = structuredClone(rawGlobal);
      const nextAcc = { ...(nextGlobal.access || {}) };
      delete nextAcc.groupAllow;
      delete nextAcc.c2cAllow;
      // 如果原全局不是紧急停用，清除旧模式避免残留困惑
      if (nextAcc.groupMode !== 'disabled') delete nextAcc.groupMode;
      if (nextAcc.c2cMode !== 'disabled') delete nextAcc.c2cMode;
      if (Object.keys(nextAcc).length === 0) delete nextGlobal.access;
      else nextGlobal.access = nextAcc;
      run(db, `INSERT INTO settings(bot_id, key, value) VALUES('', 'global', ?)
        ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value`,
        JSON.stringify(nextGlobal));
    }

    return { migrated: migratedBots > 0, bots: migratedBots };
  };
  return db.isTransaction ? execute() : withTx(db, execute);
}

/**
 * 创建统一会话与准入存储。
 */
export function createConversationsStore({ db, now = Date.now } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('createConversationsStore: 需要 db');
  }

  const inTx = (fn) => (db.isTransaction ? fn() : withTx(db, fn));

  /** 读取全局紧急熔断开关（整机禁止群聊/私聊）。 */
  function getGlobalEmergency() {
    const row = get(db, "SELECT value FROM settings WHERE bot_id = '' AND key = 'global'");
    const raw = parseJson(row?.value, {});
    const acc = raw.access && typeof raw.access === 'object' ? raw.access : {};
    return {
      groupDisabled: acc.groupMode === 'disabled',
      c2cDisabled: acc.c2cMode === 'disabled',
    };
  }

  /** 读取某台 Bot 的独立准入配置。 */
  function getBotAccess(botId) {
    if (!botId) return normalizeBotAccess(null);
    const row = get(db, 'SELECT value FROM settings WHERE bot_id = ? AND key = ?', botId, BOT_ACCESS_KEY);
    if (!row) return normalizeBotAccess(null);
    return normalizeBotAccess(parseJson(row.value, null));
  }

  /** 保存某台 Bot 的独立准入配置（实时生效）。 */
  function saveBotAccess(botId, nextAccess) {
    if (!botId) throw new TypeError('缺少 botId');
    const clean = normalizeBotAccess(nextAccess);
    inTx(() => {
      run(db, `INSERT INTO settings(bot_id, key, value) VALUES(?, ?, ?)
        ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value`,
        botId, BOT_ACCESS_KEY, JSON.stringify(clean));
      const stamp = now();
      for (const kind of CHANNELS) {
        for (const id of clean[kind].allow) {
          const peer = kind + ':' + id;
          run(db, `INSERT OR IGNORE INTO bot_conversations(bot_id, peer, kind, name, enabled, overrides, admins_json, blocked_json, updated_at)
            VALUES(?, ?, ?, '', 1, '{}', '[]', '[]', ?)`,
            botId, peer, kind, stamp);
        }
      }
      bumpBotRevision(db, botId);
    });
    return clean;
  }

  /** 读取单条会话配置。 */
  function getConversation(botId, peer) {
    const normalized = normalizePeer(peer);
    if (!botId || !normalized || !hasTable(db, 'bot_conversations')) return null;
    return mapConversationRow(get(db, 'SELECT * FROM bot_conversations WHERE bot_id = ? AND peer = ?', botId, normalized));
  }

  /** 列出某台 Bot 已登记的所有会话。 */
  function listConversations(botId, { kind = '' } = {}) {
    if (!botId || !hasTable(db, 'bot_conversations')) return [];
    const rows = kind && CHANNELS.includes(kind)
      ? all(db, 'SELECT * FROM bot_conversations WHERE bot_id = ? AND kind = ? ORDER BY updated_at DESC, peer ASC', botId, kind)
      : all(db, 'SELECT * FROM bot_conversations WHERE bot_id = ? ORDER BY updated_at DESC, peer ASC', botId);
    return rows.map(mapConversationRow);
  }

  /**
   * 实时准入检查（中间件与 turn-authority 共用，0 秒热生效）：
   * @returns {{ allowed: boolean, reason: string, conversation: object|null }}
   */
  function checkAccess(botId, kind, openid, { senderId = '' } = {}) {
    if (!botId || !CHANNELS.includes(kind) || !isValidId(openid)) {
      return { allowed: false, reason: 'invalid_target', conversation: null };
    }
    const emergency = getGlobalEmergency();
    if (kind === 'group' && emergency.groupDisabled) {
      return { allowed: false, reason: 'global_disabled', conversation: null };
    }
    if (kind === 'c2c' && emergency.c2cDisabled) {
      return { allowed: false, reason: 'global_disabled', conversation: null };
    }

    const peer = kind + ':' + openid;
    const conv = getConversation(botId, peer);
    if (conv && !conv.enabled) {
      return { allowed: false, reason: 'conversation_disabled', conversation: conv };
    }

    const access = getBotAccess(botId);
    const channel = access[kind];
    if (channel.mode === 'disabled') {
      return { allowed: false, reason: 'channel_disabled', conversation: conv };
    }
    if (channel.mode === 'allowlist' && !channel.allow.includes(openid)) {
      return { allowed: false, reason: 'not_in_allowlist', conversation: conv };
    }

    if (senderId && conv && Array.isArray(conv.blocked) && conv.blocked.includes(senderId)) {
      return { allowed: false, reason: 'member_blocked', conversation: conv };
    }

    return { allowed: true, reason: 'ok', conversation: conv };
  }

  /**
   * 一键批准/放行一个群或私聊（加入本 Bot 白名单 + 启用台账 + 可选备注名）。
   * 新放行的群聊默认写入严格的群聊隔离（dataMode='strict'），避免新群串读其他群的共享记忆与知识库。
   */
  function allowPeer(botId, peer, { name, dataMode } = {}) {
    const normalized = normalizePeer(peer);
    if (!botId || !normalized) throw new Error('无效的群聊或私聊标识');
    const parsed = parsePeer(normalized);
    return inTx(() => {
      const access = getBotAccess(botId);
      const ch = access[parsed.type];
      if (ch.mode === 'disabled') {
        ch.mode = 'allowlist';
      }
      if (ch.mode === 'allowlist' && !ch.allow.includes(parsed.id)) {
        ch.allow.push(parsed.id);
      }
      run(db, `INSERT INTO settings(bot_id, key, value) VALUES(?, ?, ?)
        ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value`,
        botId, BOT_ACCESS_KEY, JSON.stringify(access));

      const existing = getConversation(botId, normalized);
      const cleanName = typeof name === 'string' ? name.trim().slice(0, 80) : (existing?.name ?? '');
      const stamp = now();
      if (!existing) {
        const defaultOverrides = parsed.type === 'group'
          ? { dataMode: dataMode === 'shared' ? 'shared' : 'strict' }
          : (dataMode === 'strict' || dataMode === 'shared' ? { dataMode } : {});
        run(db, `INSERT INTO bot_conversations(bot_id, peer, kind, name, enabled, overrides, admins_json, blocked_json, updated_at)
          VALUES(?, ?, ?, ?, 1, ?, '[]', '[]', ?)`,
          botId, normalized, parsed.type, cleanName, JSON.stringify(defaultOverrides), stamp);
      } else {
        run(db, `UPDATE bot_conversations SET enabled = 1, name = ?, updated_at = ? WHERE bot_id = ? AND peer = ?`,
          cleanName, stamp, botId, normalized);
      }
      bumpBotRevision(db, botId);
      return getConversation(botId, normalized);
    });
  }

  /**
   * 保存单群/私聊配置（备注名、启用开关、单群覆写、本群管理员、拉黑成员）。
   */
  function saveConversation(botId, peer, patch = {}) {
    const normalized = normalizePeer(peer);
    if (!botId || !normalized) throw new Error('无效的群聊或私聊标识');
    const parsed = parsePeer(normalized);
    return inTx(() => {
      const existing = getConversation(botId, normalized) || {
        botId,
        peer: normalized,
        kind: parsed.type,
        name: '',
        enabled: true,
        overrides: {},
        admins: [],
        blocked: [],
      };
      const name = typeof patch.name === 'string' ? patch.name.trim().slice(0, 80) : existing.name;
      const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : existing.enabled;
      const overrides = patch.overrides !== undefined
        ? normalizeOverrides(patch.replaceOverrides ? patch.overrides : { ...existing.overrides, ...patch.overrides })
        : existing.overrides;
      const admins = patch.admins !== undefined ? normalizeIdList(patch.admins, 200) : existing.admins;
      const blocked = patch.blocked !== undefined ? normalizeIdList(patch.blocked, 500) : existing.blocked;
      const stamp = now();
      run(db, `INSERT INTO bot_conversations(bot_id, peer, kind, name, enabled, overrides, admins_json, blocked_json, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(bot_id, peer) DO UPDATE SET
          name = excluded.name,
          enabled = excluded.enabled,
          overrides = excluded.overrides,
          admins_json = excluded.admins_json,
          blocked_json = excluded.blocked_json,
          updated_at = excluded.updated_at`,
        botId, normalized, parsed.type, name, enabled ? 1 : 0,
        JSON.stringify(overrides), JSON.stringify(admins), JSON.stringify(blocked), stamp);

      // 若显式启用且白名单里还没有它，同步补进白名单
      if (patch.allowInAccess === true) {
        const access = getBotAccess(botId);
        const ch = access[parsed.type];
        if (ch.mode === 'allowlist' && !ch.allow.includes(parsed.id)) {
          ch.allow.push(parsed.id);
          run(db, `INSERT INTO settings(bot_id, key, value) VALUES(?, ?, ?)
            ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value`,
            botId, BOT_ACCESS_KEY, JSON.stringify(access));
        }
      }
      bumpBotRevision(db, botId);
      return getConversation(botId, normalized);
    });
  }

  /** 从白名单与台账移除一个会话（不删历史消息）。 */
  function removeConversation(botId, peer) {
    const normalized = normalizePeer(peer);
    if (!botId || !normalized) return false;
    const parsed = parsePeer(normalized);
    return inTx(() => {
      const access = getBotAccess(botId);
      const ch = access[parsed.type];
      const filtered = ch.allow.filter(id => id !== parsed.id);
      if (filtered.length !== ch.allow.length) {
        ch.allow = filtered;
        run(db, `INSERT INTO settings(bot_id, key, value) VALUES(?, ?, ?)
          ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value`,
          botId, BOT_ACCESS_KEY, JSON.stringify(access));
      }
      run(db, 'DELETE FROM bot_conversations WHERE bot_id = ? AND peer = ?', botId, normalized);
      bumpBotRevision(db, botId);
      return true;
    });
  }

  function hasMetaColumn() {
    try {
      return all(db, 'PRAGMA table_info(bot_conversations)').some(c => c.name === 'meta_json');
    } catch {
      return false;
    }
  }

  /**
   * 写入平台同步的群/用户元数据（真实群名、群主、成员数等）。
   * 绝不覆盖用户手动填写的非空备注名；仅在 name 为空且 fillEmptyName=true 时自动回填。
   */
  function saveConversationMeta(botId, peer, metaPatch = {}, { fillEmptyName = true } = {}) {
    const normalized = normalizePeer(peer);
    if (!botId || !normalized || !hasTable(db, 'bot_conversations')) return null;
    const parsed = parsePeer(normalized);
    return inTx(() => {
      const existing = getConversation(botId, normalized);
      const mergedMeta = normalizeMeta({ ...(existing?.meta || {}), ...metaPatch, syncedAt: now() });
      const suggestedName = parsed.type === 'group' ? (mergedMeta.qqGroupName || '') : (mergedMeta.qqUserName || '');
      const nextName = existing?.name ? existing.name : (fillEmptyName ? suggestedName : '');
      const stamp = now();
      if (!existing) {
        if (hasMetaColumn()) {
          run(db, `INSERT INTO bot_conversations(bot_id, peer, kind, name, enabled, overrides, admins_json, blocked_json, meta_json, updated_at)
            VALUES(?, ?, ?, ?, 1, '{}', '[]', '[]', ?, ?)`,
            botId, normalized, parsed.type, nextName, JSON.stringify(mergedMeta), stamp);
        } else {
          run(db, `INSERT INTO bot_conversations(bot_id, peer, kind, name, enabled, overrides, admins_json, blocked_json, updated_at)
            VALUES(?, ?, ?, ?, 1, '{}', '[]', '[]', ?)`,
            botId, normalized, parsed.type, nextName, stamp);
        }
      } else if (hasMetaColumn()) {
        run(db, `UPDATE bot_conversations SET name = ?, meta_json = ?, updated_at = ? WHERE bot_id = ? AND peer = ?`,
          nextName, JSON.stringify(mergedMeta), stamp, botId, normalized);
      } else if (nextName !== existing.name) {
        run(db, `UPDATE bot_conversations SET name = ?, updated_at = ? WHERE bot_id = ? AND peer = ?`,
          nextName, stamp, botId, normalized);
      }
      return getConversation(botId, normalized);
    });
  }

  /** 获取某台 Bot 所有群聊的中文备注名映射 Map<peer, name>。 */
  function groupNameMap(botId) {
    const map = new Map();
    for (const conv of listConversations(botId)) {
      const label = conv.name || conv.meta?.qqGroupName || '';
      if (label) map.set(conv.peer, label);
    }
    return map;
  }

  return {
    getGlobalEmergency,
    getBotAccess,
    saveBotAccess,
    getConversation,
    listConversations,
    checkAccess,
    allowPeer,
    saveConversation,
    saveConversationMeta,
    removeConversation,
    groupNameMap,
    runAccessCutover: (startupAccess) => runAccessCutover(db, startupAccess, { now }),
  };
}

export default createConversationsStore;
