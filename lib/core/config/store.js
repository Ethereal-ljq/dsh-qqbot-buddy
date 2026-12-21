/**
 * core/config/store —— Bot / Profile / Binding 与分层设置（SQLite）。
 *
 * 分层模型（从低到高覆盖）：
 *   defaults（代码） → global 层(scope=global) → bot 层(scope=bot) → profile 层(scope=profile)
 * 一个 peer 的生效配置 = 该 bot 下匹配到的 profile（binding 精确 > 类型通配 > 全局）+ bot/global 层。
 * 记忆/知识库/群友库不在这里，它们按 bot 共享（见 core/*)。
 */
import { applyPolicy, readPolicy, guardLegacyWrite, requireLegacyPolicy, policyFields, startApproval, writePolicy } from '../policy-store.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { get, all, run, withTx } from '../db.js';
import {
  defaults, normalize, deepMerge, schemaPayload, setPath, getPath, leafPaths, settingOf, coerceSetting,
  sanitizeCredentialMerge, compactionPolicy,
} from './schema.js';
import { pickBinding, normalizeScope } from '../peer.js';

const LAYER_ALL = ['global', 'bot', 'profile'];

/** 生成短 id。 */
function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(6).toString('hex');
}

/** 读一层设置（未归一化）。 */
function readLayer(db, botId, key) {
  const row = get(db, 'SELECT value FROM settings WHERE bot_id = ? AND key = ?', botId, key);
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

/** 写一层设置。 */
function writeLayer(db, botId, key, value) {
  run(db, `INSERT INTO settings(bot_id, key, value) VALUES(?, ?, ?)
    ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value`, botId, key, JSON.stringify(value));
}

// 推理档位由具体供应商和模型定义。只切模型时不继承旧档位，显式一起提交的选择优先。
function profilePatch(existing, patch) {
  const out = sanitizeCredentialMerge(existing, patch);
  if (!out || typeof out !== 'object') return out;
  const next = deepMerge(existing, out);
  const choices = ['model', 'vision', 'taskModels.daily', 'taskModels.relation', 'taskModels.imageRevision']
    .map(path => [path + '.provider', path + '.model', path + '.reasoningEffort']);
  choices.push(['memory.extractProvider', 'memory.extractModel', 'memory.extractReasoningEffort']);
  const changed = key => (getPath(existing, key) ?? '') !== (getPath(next, key) ?? '');
  const chatChanged = changed('model.provider') || changed('model.model');
  for (const [provider, model, effort] of choices) {
    if (!getPath(existing, effort) || getPath(out, effort) !== undefined) continue;
    const followsChat = provider !== 'vision.provider' && !getPath(next, provider) && !getPath(next, model);
    if (changed(provider) || changed(model) || (chatChanged && followsChat)) setPath(out, effort, '');
  }
  return out;
}

/**
 * @param {{db: import('node:sqlite').DatabaseSync, workspaceRoot: string, workspaceSubdir?: string, now?: () => number, maxBots?: number|(() => number), onProfileChange?: (botId: string) => void}} options
 */
export function createConfigStore({ db, workspaceRoot, workspaceSubdir = 'bots', now = Date.now, maxBots = null, onProfileChange }) {
  if (!db) throw new Error('createConfigStore 需要 db');

  let root = path.resolve(workspaceRoot || process.cwd());

  /** bot 的默认工作目录（必须在 DSH workspace 内）。 */
  function defaultCwd(botId) {
    return path.join(root, workspaceSubdir, botId);
  }

  /** 当前工作区根（控制台改 workspaceRoot 后热更）。 */
  function getRoot() {
    return root;
  }

  /** 热更工作区根；只影响后续 defaultCwd / 新建 bot，已有 bot 的绝对 cwd 不变。 */
  function setRoot(next) {
    const resolved = path.resolve(String(next || process.cwd()));
    root = resolved;
    return root;
  }

  /** 机器人数量上限（0 = 不限制）。 */
  function maxBotCount() {
    const limit = typeof maxBots === 'function' ? maxBots() : maxBots;
    const num = Number(limit);
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
  }

  // ── 设置 ───────────────────────────────────────────────────
  /** 全局层原始 JSON（未归一化；控制台系统设置用它做「来源」与存在性判断）。 */
  function getGlobalRaw() {
    return readLayer(db, '', 'global') || {};
  }

  /** 覆盖写入全局层原始 JSON（调用方负责归一化与合并）。 */
  function writeGlobalRaw(raw) {
    writeLayer(db, '', 'global', raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
    return getGlobalRaw();
  }

  /** 全局层（已归一化）。 */
  function globalLayer() {
    const raw = readLayer(db, '', 'global') || {};
    return normalize(raw, { scopes: ['global'] }).value;
  }

  // ── 默认配置层（新机器人/新配置档的种子）────────────────────
  /** 默认配置原始模板（只含用户显式设过的叶子，不做代码默认填充）。 */
  function readDefaultsRaw() {
    return readLayer(db, '', 'defaults') || {};
  }

  // 新模式只从默认配置播种行为字段。权限字段在创建模板时另取，不写入行为档。
  function behaviorSeed(managed) {
    const seed = readDefaultsRaw();
    if (managed) for (const key of policyFields) {
      const [section, field] = key.split('.');
      if (seed[section]) delete seed[section][field];
    }
    return seed;
  }

  /** 按叶子校验一段 profile patch（非法值丢弃并记 warning，不补默认值）。 */
  function sanitizeProfilePatch(patch) {
    const out = {};
    const warnings = [];
    for (const leaf of leafPaths(patch)) {
      const item = settingOf(leaf);
      if (!item) { warnings.push('未知设置项已忽略: ' + leaf); continue; }
      if (item.scope !== 'profile') { warnings.push('不是配置档级设置: ' + leaf); continue; }
      const value = coerceSetting(item, getPath(patch, leaf), warnings);
      if (value === undefined) continue;
      setPath(out, leaf, value);
    }
    return { value: out, warnings };
  }

  /** 默认配置：values = 代码默认 + 模板覆盖；raw = 仅模板覆盖；leaves = 覆盖键数。 */
  function getDefaults() {
    const raw = readDefaultsRaw();
    return {
      raw,
      values: deepMerge(defaults(['profile']), raw),
      leaves: leafPaths(raw).length,
    };
  }

  /** 写入默认配置（只写本次 patch 涉及的叶子；自动执行凭据端点护栏与掩码防落盘）。 */
  function patchDefaults(patch) {
    const existing = readDefaultsRaw();
    compactionPolicy(patch, existing);
    const guarded = profilePatch(existing, patch && typeof patch === 'object' ? patch : {});
    const { value, warnings } = sanitizeProfilePatch(guarded);
    const merged = deepMerge(existing, value);
    writeLayer(db, '', 'defaults', merged);
    return { ...getDefaults(), warnings };
  }

  /** 单事务原子替换默认配置模板（替代 resetDefaults + patchDefaults 两次事务，避免中途失败清空模板）。 */
  function replaceDefaults(patch) {
    compactionPolicy(patch);
    const rawPatch = patch && typeof patch === 'object' ? patch : {};
    const guarded = profilePatch({}, rawPatch);
    const { value, warnings } = sanitizeProfilePatch(guarded);
    withTx(db, () => {
      if (Object.keys(value).length === 0) {
        run(db, "DELETE FROM settings WHERE bot_id = '' AND key = 'defaults'");
      } else {
        writeLayer(db, '', 'defaults', value);
      }
    });
    return { ...getDefaults(), warnings };
  }

  /** 清空默认配置（回到内置默认）。 */
  function resetDefaults() {
    run(db, "DELETE FROM settings WHERE bot_id = '' AND key = 'defaults'");
    return getDefaults();
  }

  /** bot 层（已归一化）。 */
  function botLayer(botId) {
    if (!botId) return normalize({}, { scopes: ['bot'] }).value;
    const raw = readLayer(db, botId, 'bot') || {};
    return normalize(raw, { scopes: ['bot'] }).value;
  }

  /** profile 层（已归一化）。 */
  function profileLayer(profile) {
    if (!profile) return normalize({}, { scopes: ['profile'] }).value;
    let raw = {};
    try { raw = JSON.parse(profile.data || '{}'); } catch { raw = {}; }
    return normalize(raw, { scopes: ['profile'] }).value;
  }

  /** 当前 bot 的生效 profile（无 peer 时取 active/default）。 */
  function currentProfile(botId) {
    const rows = all(db, 'SELECT * FROM profiles WHERE bot_id = ? ORDER BY is_default DESC, created_at ASC', botId);
    if (rows.length === 0) return null;
    return rows[0];
  }

  /** 某 peer 的生效 profile（binding 优先，否则 active/default）。 */
  function resolveProfile(botId, peer) {
    const bindings = all(db, `SELECT b.id, b.scope, b.profile_id AS profileId, b.priority, b.created_at AS createdAt,
        p.id AS pId FROM bindings b JOIN profiles p ON p.id = b.profile_id
      WHERE b.bot_id = ?`, botId);
    if (peer) {
      const picked = pickBinding(bindings, peer);
      if (picked) {
        const profile = get(db, 'SELECT * FROM profiles WHERE id = ?', picked.binding.profileId);
        if (profile) return { profile, source: 'binding', scope: picked.binding.scope, level: picked.level };
      }
    }
    const fallback = currentProfile(botId);
    return fallback ? { profile: fallback, source: 'active', scope: '*', level: 1 } : { profile: null, source: 'none', scope: '', level: 0 };
  }

  /** 合成生效设置。 */
  function getEffectiveSettings(botId, peer) {
    const resolved = resolveProfile(botId, peer);
    let out = defaults(LAYER_ALL);
    out = deepMerge(out, globalLayer());
    if (botId) out = deepMerge(out, botLayer(botId));
    if (resolved.profile) out = deepMerge(out, profileLayer(resolved.profile));
    return botId && peer ? applyPolicy(out, readPolicy(db, botId), peer) : out;
  }

  /** 控制台读取：bot 级视角（active profile）。 */
  function getSettings(botId) {
    return getEffectiveSettings(botId, null);
  }

  /** 指定 profile 的生效设置（不经过 binding 匹配；控制台工具可见性用）。 */
  function getSettingsForProfile(profileId) {
    const profile = getProfile(profileId);
    if (!profile) return null;
    let out = defaults(LAYER_ALL);
    out = deepMerge(out, globalLayer());
    out = deepMerge(out, botLayer(profile.botId));
    out = deepMerge(out, profileLayer({ data: JSON.stringify(profile.data || {}) }));
    return out;
  }

  /**
   * 按 scope 自动分流 patch：global 项写全局层，bot 项写 bot 层，profile 项写 active profile。
   * @returns {{settings: object, warnings: string[], profileId: string|null}}
   */
  function patchSettings(botId, patch) {
    if (!patch || typeof patch !== 'object') throw new Error('patch 必须是对象');
    const warnings = [];
    const byScope = { global: {}, bot: {}, profile: {} };
    // 先按 schema 拆分
    const { value: normalizedAll, warnings: normWarnings } = normalize(patch, { scopes: LAYER_ALL });
    warnings.push(...normWarnings);
    // 拆分：只取 patch 里出现过的路径（normalize 会补默认值，这里靠原始 patch 的叶子判断）
    const leaves = [];
    collectLeaves(patch, '', leaves);
    const payload = schemaPayload();
    const touched = new Set();
    for (const leaf of leaves) {
      // 叶子可能是 json 型设置项的子路径（如 tools.capabilities.workspace），按前缀匹配到设置项
      const item = payload.items.find((candidate) => leaf === candidate.key || leaf.startsWith(candidate.key + '.'));
      if (!item || touched.has(item.key)) continue;
      touched.add(item.key);
      const next = getPath(normalizedAll, item.key, undefined);
      if (next === undefined) continue;
      byScope[item.scope] = setPath(byScope[item.scope], item.key, next);
    }
    withTx(db, () => {
      guardLegacyWrite(db, botId, patch);
      if (Object.keys(byScope.global).length > 0) {
        // 未设置的部署键必须继续继承启动配置，不能把 schema 默认值一起写回。
        writeGlobalRaw(deepMerge(getGlobalRaw(), byScope.global));
      }
      if (botId && Object.keys(byScope.bot).length > 0) {
        writeLayer(db, botId, 'bot', deepMerge(botLayer(botId), byScope.bot));
      }
      if (Object.keys(byScope.profile).length > 0) {
        const profile = currentProfile(botId);
        if (!profile) {
          if (botId) throw new Error('bot 没有配置档，无法写入 profile 级设置');
        } else {
          const existingProfile = profileLayer(profile);
          compactionPolicy(patch, existingProfile);
          const guardedProfile = profilePatch(existingProfile, byScope.profile);
          const merged = deepMerge(existingProfile, guardedProfile);
          run(db, 'UPDATE profiles SET data = ?, updated_at = ? WHERE id = ?', JSON.stringify(merged), now(), profile.id);
        }
      }
    });
    if (Object.keys(byScope.profile).length) onProfileChange?.(botId);
    return { settings: getSettings(botId), warnings, profileId: (currentProfile(botId) || {}).id || null };
  }

  /** 重置某层。 */
  function resetSettings(botId, layer) {
    withTx(db, () => {
      if (botId && layer !== 'global') requireLegacyPolicy(db, botId);
      if (layer === 'global' || layer === undefined) run(db, "DELETE FROM settings WHERE bot_id = '' AND key = 'global'");
      if ((layer === 'bot' || layer === undefined) && botId) run(db, "DELETE FROM settings WHERE bot_id = ? AND key = 'bot'", botId);
      if ((layer === 'profile' || layer === undefined) && botId) {
        for (const profile of all(db, 'SELECT id FROM profiles WHERE bot_id = ?', botId)) {
          run(db, "UPDATE profiles SET data = '{}', updated_at = ? WHERE id = ?", now(), profile.id);
        }
      }
    });
    if (layer === 'profile' || layer === undefined) onProfileChange?.(botId);
    return getSettings(botId);
  }

  // ── bots ───────────────────────────────────────────────────
  function listBots() {
    return all(db, 'SELECT id, name, app_id AS appId, enabled, cwd, created_at AS createdAt, updated_at AS updatedAt FROM bots ORDER BY created_at ASC')
      .map((row) => ({ ...row, enabled: row.enabled === 1, hasSecret: hasSecret(row.id) }));
  }

  function hasSecret(botId) {
    const row = get(db, 'SELECT app_secret AS s FROM bots WHERE id = ?', botId);
    return Boolean(row && row.s && String(row.s).length > 0);
  }

  function getBot(botId) {
    const row = get(db, 'SELECT id, name, app_id AS appId, app_secret AS appSecret, enabled, cwd, created_at AS createdAt, updated_at AS updatedAt FROM bots WHERE id = ?', botId);
    if (!row) return null;
    return { ...row, enabled: row.enabled === 1 };
  }

  /** 创建 bot：同时建默认配置档与目录路径（不建目录，文件系统由 host 层负责）。 */
  function createBot({ name, appId = '', appSecret = '', enabled = true, cwd = '', approval = false } = {}) {
    const cleanName = String(name || '').trim().slice(0, 80);
    if (cleanName === '') throw new Error('bot 名称不能为空');
    const limit = maxBotCount();
    if (limit > 0) {
      const count = Number(get(db, 'SELECT COUNT(*) AS n FROM bots').n) || 0;
      if (count >= limit) {
        const err = new Error('机器人数已达上限 ' + limit + '，请先删除不用的机器人或调高「系统设置 → 机器人数上限」');
        err.code = 'max_bots';
        throw err;
      }
    }
    const id = newId('bot');
    const stamp = now();
    const finalCwd = cwd ? path.resolve(cwd) : defaultCwd(id);
    // bot 目录随创建一起落地（控制台/CLI 创建后即可用；已存在则忽略）
    try { fs.mkdirSync(finalCwd, { recursive: true, mode: 0o755 }); } catch { /* 权限问题留给运行时告警 */ }
    withTx(db, () => {
      run(db, 'INSERT INTO bots(id, name, app_id, app_secret, enabled, cwd, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)',
        id, cleanName, String(appId || ''), String(appSecret || ''), enabled ? 1 : 0, finalCwd, stamp, stamp);
      // 新机器人：默认配置档只写入模板里显式设过的叶子（空模板 = '{}'），
      // 这样代码默认值的后续变化仍能作用于新机器人。
      run(db, 'INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES(?,?,?,?,?,?,?)',
        newId('prf'), id, '默认配置', JSON.stringify(behaviorSeed(approval)), 1, stamp, stamp);
      if (approval) {
        startApproval(db,id,getDefaults().values);
        audit({botId:id,kind:'permissions.initialize',detail:'逐个批准群聊和私聊'});
      }
    });
    return getBot(id);
  }

  function updateBot(botId, patch = {}) {
    withTx(db, () => {
      const bot = getBot(botId);
      if (!bot) throw new Error('bot 不存在: ' + botId);
      const next = {
        name: patch.name !== undefined ? String(patch.name).trim().slice(0, 80) : bot.name,
        appId: patch.appId !== undefined ? String(patch.appId).trim() : bot.appId,
        appSecret: patch.appSecret !== undefined ? String(patch.appSecret) : bot.appSecret,
        enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : bot.enabled,
        cwd: patch.cwd !== undefined && String(patch.cwd).trim() !== '' ? path.resolve(String(patch.cwd)) : bot.cwd,
      };
      const firstApp = !bot.appId && next.appId && get(db,
        "SELECT 1 FROM bot_policy_state WHERE bot_id=? AND mode='active' AND identity_review=0 AND last_change='new'",botId);
      const initial = firstApp && readPolicy(db,botId).doc;
      run(db, 'UPDATE bots SET name=?, app_id=?, app_secret=?, enabled=?, cwd=?, updated_at=? WHERE id=?',
        next.name, next.appId, next.appSecret, next.enabled ? 1 : 0, next.cwd, now(), botId);
      if (initial) {
        const {generation}=get(db,'SELECT generation FROM bot_policy_state WHERE bot_id=?',botId);
        writePolicy(db,{...initial,generation},'active','registered');
      }
    });
    return getBot(botId);
  }

  // 授权期间可能有另一窗口修改了机器人。身份、版本与旧密钥必须仍与读取时一致。
  function replaceBotSecret(bot, secret) {
    const result = run(db, `UPDATE bots SET app_secret=?, updated_at=?
      WHERE id=? AND app_id=? AND updated_at=? AND app_secret=?
      AND NOT EXISTS (SELECT 1 FROM bots WHERE app_id=? AND id<>?)`,
      secret, Math.max(now(), bot.updatedAt + 1), bot.id, bot.appId, bot.updatedAt, bot.appSecret, bot.appId, bot.id);
    return result.changes === 1 ? getBot(bot.id) : null;
  }

  function deleteBot(botId) {
    run(db, 'DELETE FROM bots WHERE id = ?', botId);
    run(db, 'DELETE FROM settings WHERE bot_id = ?', botId);
    try { run(db, 'DELETE FROM memory_episodes WHERE bot_id = ?', botId); } catch { /* 老库无此表时忽略 */ }
    return true;
  }

  // ── profiles ───────────────────────────────────────────────
  function listProfiles(botId) {
    return all(db, 'SELECT * FROM profiles WHERE bot_id = ? ORDER BY is_default DESC, created_at ASC', botId).map(profileView);
  }

  function profileView(row) {
    let data = {};
    try { data = JSON.parse(row.data || '{}'); } catch { data = {}; }
    return { id: row.id, botId: row.bot_id, name: row.name, data, isDefault: row.is_default === 1, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  function getProfile(profileId) {
    const row = get(db, 'SELECT * FROM profiles WHERE id = ?', profileId);
    return row ? profileView(row) : null;
  }

  function createProfile(botId, { name = '配置档', data = {} } = {}) {
    return withTx(db, () => insertProfile(botId, name, data));
  }

  function insertProfile(botId, name, data) {
    guardLegacyWrite(db, botId, data);
    const id = newId('prf');
    const stamp = now();
    // 新配置档 = 默认配置模板 + 调用方传入的 data（后者优先，带凭据端点护栏）。
    const managed = get(db,'SELECT mode FROM bot_policy_state WHERE bot_id=?',botId)?.mode !== 'legacy';
    const baseTemplate = behaviorSeed(managed);
    const rawData = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    compactionPolicy(rawData, baseTemplate);
    const guarded = profilePatch(baseTemplate, rawData);
    const seeded = deepMerge(baseTemplate, guarded);
    const normalized = normalize(seeded, { scopes: ['profile'] }).value;
    run(db, 'INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES(?,?,?,?,?,?,?)',
      id, botId, String(name).slice(0, 80), JSON.stringify(normalized), 0, stamp, stamp);
    return getProfile(id);
  }

  function updateProfile(profileId, patch = {}, expected = null) {
    // 在同一个写事务中核对并合并，防止并发保存覆盖其他字段。
    withTx(db, () => {
      const profile = getProfile(profileId);
      if (!profile) throw new Error('配置档不存在: ' + profileId);
      guardLegacyWrite(db, profile.botId, patch.data);
      if (expected && (profile.botId !== expected.botId || profile.updatedAt !== expected.updatedAt ||
          (expected.dailyTime !== undefined && (getSettingsForProfile(profileId).daily.time || '23:30') !== expected.dailyTime))) {
        throw Object.assign(new Error('配置档已变化，请刷新后重新确认。'), { code: 'profile_changed' });
      }
      const nextName = patch.name !== undefined ? String(patch.name).slice(0, 80) : profile.name;
      let nextData = profile.data;
      if (patch.data && typeof patch.data === 'object') {
        compactionPolicy(patch.data, profile.data);
        const guarded = profilePatch(profile.data, patch.data);
        nextData = normalize(deepMerge(profile.data, guarded), { scopes: ['profile'] }).value;
      }
      const nextDefault = patch.isDefault !== undefined ? Boolean(patch.isDefault) : profile.isDefault;
      if (nextDefault) run(db, 'UPDATE profiles SET is_default = 0 WHERE bot_id = ?', profile.botId);
      run(db, 'UPDATE profiles SET name=?, data=?, is_default=?, updated_at=? WHERE id=?',
        nextName, JSON.stringify(nextData), nextDefault ? 1 : 0, now(), profileId);
    });
    const updated = getProfile(profileId);
    onProfileChange?.(updated.botId);
    return updated;
  }

  /** 激活（设为默认）配置档；绑定仍然优先于它。 */
  function activateProfile(profileId) {
    const profile = getProfile(profileId);
    if (!profile) throw new Error('配置档不存在: ' + profileId);
    withTx(db, () => {
      run(db, 'UPDATE profiles SET is_default = 0 WHERE bot_id = ?', profile.botId);
      run(db, 'UPDATE profiles SET is_default = 1, updated_at = ? WHERE id = ?', now(), profileId);
    });
    onProfileChange?.(profile.botId);
    return getProfile(profileId);
  }

  function deleteProfile(profileId) {
    const profile = getProfile(profileId);
    if (!profile) return false;
    withTx(db, () => {
      const count = get(db, 'SELECT COUNT(*) AS n FROM profiles WHERE bot_id = ?', profile.botId).n;
      if (count <= 1) throw new Error('至少保留一个配置档');
      if (get(db, "SELECT 1 FROM bot_policy_state WHERE bot_id=? AND mode<>'legacy'", profile.botId) &&
          (getProfile(profileId)?.isDefault || get(db,'SELECT 1 FROM bindings WHERE profile_id=?', profileId)))
        throw Object.assign(new Error('请先更换默认行为档并移除该档的会话绑定。'), {code:'profile_changed'});
      run(db, 'DELETE FROM profiles WHERE id = ?', profileId);
    });
    onProfileChange?.(profile.botId);
    return true;
  }

  // ── bindings ───────────────────────────────────────────────
  function listBindings(botId) {
    return all(db, `SELECT b.id, b.bot_id AS botId, b.scope, b.profile_id AS profileId, b.priority, b.created_at AS createdAt,
        p.name AS profileName FROM bindings b LEFT JOIN profiles p ON p.id = b.profile_id
      WHERE b.bot_id = ? ORDER BY b.priority DESC, b.created_at ASC`, botId);
  }

  function upsertBinding(botId, scope, profileId, priority = 0) {
    const norm = normalizeScope(scope);
    if (norm === '') throw new Error('非法作用域: ' + scope);
    withTx(db, () => {
      requireLegacyPolicy(db,botId);
      const profile = getProfile(profileId);
      if (!profile || profile.botId !== botId) throw new Error('配置档不存在或不属于该 bot');
      run(db, `INSERT INTO bindings(bot_id, scope, profile_id, priority, created_at) VALUES(?,?,?,?,?)
        ON CONFLICT(bot_id, scope) DO UPDATE SET profile_id = excluded.profile_id, priority = excluded.priority`,
        botId, norm, profileId, Number(priority) || 0, now());
    });
    onProfileChange?.(botId);
    return listBindings(botId).find((item) => item.scope === norm) || null;
  }

  function deleteBinding(bindingId) {
    const binding = withTx(db, () => {
      const row=get(db,'SELECT bot_id FROM bindings WHERE id=?',bindingId);
      if (row) requireLegacyPolicy(db,row.bot_id);
      return get(db, 'DELETE FROM bindings WHERE id = ? RETURNING bot_id', bindingId);
    });
    if (binding) onProfileChange?.(binding.bot_id);
    return true;
  }

  function moveBinding(existing, scope, profileId, priority) {
    const normalized=normalizeScope(scope);
    if (!normalized) throw new Error('非法作用域');
    const {botId,id}=existing;
    withTx(db,()=>{
      requireLegacyPolicy(db,botId);
      const current=get(db,'SELECT * FROM bindings WHERE bot_id=? AND id=?',botId,id);
      if (!current || current.scope!==existing.scope || current.profile_id!==existing.profileId ||
          get(db,'SELECT 1 FROM bindings WHERE bot_id=? AND scope=? AND id<>?',botId,normalized,id))
        throw Object.assign(new Error('绑定已变化或目标范围已占用，请刷新后核对'),{code:'profile_changed'});
      if (!get(db,'SELECT 1 FROM profiles WHERE id=? AND bot_id=?',profileId,botId)) throw new Error('配置档不存在');
      run(db,'UPDATE bindings SET scope=?,profile_id=?,priority=? WHERE bot_id=? AND id=?',normalized,profileId,priority,botId,id);
    });
    onProfileChange?.(botId);
    return listBindings(botId).find(b=>b.id===id);
  }

  // 存的是上次观察到的配置档选择，不是 DSH Web 的会话选择。复用 settings，按机器人清理。
  function getSessionModelConfig(botId, peerKey) {
    return readLayer(db, botId, 'session-model:' + peerKey);
  }

  function setSessionModelConfig(botId, peerKey, model) {
    writeLayer(db, botId, 'session-model:' + peerKey, model);
  }

  // ── 审计 ───────────────────────────────────────────────────
  function audit({ botId = null, kind = 'misc', detail = '' } = {}) {
    run(db, 'INSERT INTO audit(at, bot_id, kind, detail) VALUES(?,?,?,?)', now(), botId, String(kind).slice(0, 40), String(detail).slice(0, 2000));
  }

  function listAudit({ limit = 100, botId = null, kind = '', operation = '' } = {}) {
    const size = Math.max(1, Math.min(500, Number(limit) || 100));
    const where=[],params=[];
    if (botId) { where.push('bot_id=?'); params.push(botId); }
    if (kind) { where.push('kind=?'); params.push(kind); }
    if (operation) {
      where.push("kind='permissions.change' AND CASE WHEN json_valid(detail) THEN json_extract(detail,'$.operation') END=?");
      params.push(operation);
    }
    return all(db,'SELECT * FROM audit'+(where.length?' WHERE '+where.join(' AND '):'')+
      ' ORDER BY at DESC,id DESC LIMIT ?',...params,size);
  }

  return {
    // settings
    getSettings, getEffectiveSettings, getSettingsForProfile, patchSettings, resetSettings,
    getSessionModelConfig, setSessionModelConfig,
    getGlobalRaw, writeGlobalRaw,
    // defaults（新机器人/新配置档模板）
    getDefaults, patchDefaults, replaceDefaults, resetDefaults,
    // workspace
    getRoot, setRoot,
    // bots
    listBots, getBot, createBot, updateBot, replaceBotSecret, deleteBot, defaultCwd,
    // profiles
    listProfiles, getProfile, createProfile, updateProfile, activateProfile, deleteProfile, resolveProfile,
    // bindings
    listBindings, upsertBinding, deleteBinding, moveBinding,
    // misc
    schema: schemaPayload, audit, listAudit,
  };
}

/** 收集 patch 的叶子路径。 */
function collectLeaves(obj, prefix, out) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    if (prefix !== '') out.push(prefix);
    return;
  }
  for (const key of Object.keys(obj)) {
    const next = prefix === '' ? key : prefix + '.' + key;
    const value = obj[key];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) collectLeaves(value, next, out);
    else out.push(next);
  }
}
