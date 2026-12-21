/**
 * qq/turn-authority —— 单轨回合身份核验与撤权凭据（一刀切精简版）。
 *
 * 原则：
 *  1. 身份仅分两级：管理员（Bot 级管理员 + 可选本群管理员，经真实 QQ OpenID 核验）与普通成员；
 *  2. 准入实时读取按 Bot 独立的 bot-access + bot_conversations（0 秒热生效，免重启）；
 *  3. 仅在进程内存持有凭据，绝不写入 DSH 消息或模型参数；配置变更或停用立即令旧回合失效。
 */
import { createConversationsStore } from '../core/conversations/store.js';
import { parsePeer, pickBinding, normalizeScope } from '../core/peer.js';
import { legacyDocument } from '../core/config/legacy-document.js';

const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const validId = value => typeof value === 'string' && VALID_ID_RE.test(value);

const IMAGE_TOOLS = new Set([
  'qqbot_generate_image',
  'qqbot_edit_image',
  'qqbot_send_image_card',
  'qqbot_get_avatar',
]);
const MEMORY_WRITE_TOOLS = new Set(['memory_save', 'memory_update']);
const SHELL_TOOLS = new Set(['bash', 'pwsh']);

function isPrivilegedKnowledgeArgs(args) {
  if (!args || typeof args !== 'object') return false;
  return args.authority === 'admin' || args.kind === 'rule' || args.pinned === true;
}

function allowByWriteMode(mode, isAdmin) {
  if (mode === 'off') return false;
  if (mode === 'admin') return isAdmin;
  return true;
}

export function createTurnAuthority({ db, botId, appId, connected }) {
  const store = createConversationsStore({ db });
  const stateStmt = db.prepare(`
    SELECT s.generation, s.revision, s.identity_review, b.app_id, b.enabled,
      coalesce((SELECT epoch FROM sessions WHERE bot_id = b.id AND peer = ?), 0) AS epoch,
      EXISTS(SELECT 1 FROM bots WHERE trim(app_id) = b.app_id AND id <> b.id) AS duplicate
    FROM bot_policy_state s
    JOIN bots b ON b.id = s.bot_id
    WHERE s.bot_id = ?
  `);
  const settingStmt = db.prepare('SELECT value FROM settings WHERE bot_id = ? AND key = ?');
  const initial = stateStmt.get('', botId);
  const generation = initial?.generation;
  let cached = null;

  function readRules(revision) {
    if (cached?.revision === revision) return cached;
    const local = legacyDocument(settingStmt.get(botId, 'bot')?.value ?? '{}', 'bot');
    if (!local) return null;
    const profiles = db.prepare('SELECT id, data, is_default FROM profiles WHERE bot_id = ?').all(botId);
    const defaults = profiles.filter(p => p.is_default === 1);
    const bindings = db.prepare('SELECT scope, profile_id AS profileId, priority, created_at AS createdAt FROM bindings WHERE bot_id = ?').all(botId);
    if (defaults.length !== 1 || bindings.some(b => !normalizeScope(b.scope))) return null;
    const validProfiles = new Set(profiles.filter(p => legacyDocument(p.data, 'profile')).map(p => p.id));
    const admin = {
      enabled: local.admin?.enabled !== false,
      openids: Array.isArray(local.admin?.openids)
        ? local.admin.openids.filter(v => typeof v === 'string' && v.trim() !== '').map(v => v.trim())
        : [],
    };
    return {
      revision,
      admin,
      validProfiles,
      bindings,
      defaultId: defaults[0].id,
      routes: new Map(),
    };
  }

  function stamp(peer) {
    try {
      const parsed = parsePeer(peer);
      if (!parsed || parsed.type === 'channel' || peer.trim() !== peer || !appId || appId.trim() !== appId || !connected()) {
        return null;
      }
      const row = stateStmt.get(peer, botId);
      if (!row || row.generation !== generation || row.app_id !== appId || row.duplicate || row.identity_review
          || row.enabled !== 1 || !Number.isSafeInteger(row.epoch) || row.epoch < 0
          || !Number.isSafeInteger(row.revision) || row.revision < 1) {
        return null;
      }
      const rules = readRules(row.revision);
      if (!rules) return null;
      if (!rules.routes.has(peer)) {
        const { type, id } = parsed;
        const access = store.checkAccess(botId, type, id);
        if (!access.allowed) return null;
        const profile = pickBinding(rules.bindings, peer)?.binding.profileId ?? rules.defaultId;
        if (!rules.validProfiles.has(profile)) return null;
        if (rules.routes.size >= 512) rules.routes.clear();
        rules.routes.set(peer, { profile, conversation: access.conversation });
      }
      if (cached !== rules) {
        const after = stateStmt.get(peer, botId);
        if (after?.revision !== row.revision || after.generation !== generation || after.duplicate || after.epoch !== row.epoch) {
          return null;
        }
        cached = rules;
      }
      return JSON.stringify([generation, peer, row.epoch, row.revision, rules.routes.get(peer).profile]);
    } catch {
      return null;
    }
  }

  function issue(peer, sender, id, origin = 'message') {
    const version = stamp(peer);
    if (!version || !validId(sender) || typeof id !== 'string' || !id.trim()
        || (peer.startsWith('c2c:') && peer !== 'c2c:' + sender)) {
      return null;
    }
    const route = cached.routes.get(peer);
    const conv = route?.conversation || null;
    // 被本群静音/拉黑的成员直接拒绝
    if (conv && Array.isArray(conv.blocked) && conv.blocked.includes(sender)) {
      return null;
    }

    const botAdmins = cached.admin?.openids || [];
    const convAdmins = Array.isArray(conv?.admins) ? conv.admins : [];
    const verifiedAdmin = Boolean(
      cached.admin?.enabled !== false && (botAdmins.includes(sender) || convAdmins.includes(sender)),
    );
    const adminAllowed = cached.admin?.enabled === false || verifiedAdmin;
    const ov = conv?.overrides || {};
    const current = () => stamp(peer) === version;

    const permissions = Object.freeze({
      action(actionName) {
        if (!current()) return false;
        if (actionName === 'chat.use' || actionName === 'command.info') return true;
        if (actionName === 'session.resume') return false;
        if (actionName === 'session.reset' || actionName === 'chat.stop' || actionName === 'session.repair') {
          return adminAllowed;
        }
        if (actionName === 'image.generate' || actionName === 'image.edit') {
          return ov.imagegenEnabled !== false;
        }
        if (actionName === 'report.generate') {
          return ov.dailyManual ? allowByWriteMode(ov.dailyManual, verifiedAdmin) : adminAllowed;
        }
        if (actionName === 'memory.write' || actionName === 'memory.update') {
          return allowByWriteMode(ov.memoryWrite, verifiedAdmin);
        }
        if (actionName === 'knowledge.write') {
          return allowByWriteMode(ov.kbWrite, verifiedAdmin);
        }
        if (actionName === 'knowledge.publish') {
          return verifiedAdmin;
        }
        if (actionName === 'shell.execute') {
          return ov.shellEnabled !== false;
        }
        return true;
      },
      shared(actionName) {
        if (!current()) return false;
        if (actionName === 'report.scheduled' || actionName === 'report.deliver') {
          return ov.dailyEnabled !== false;
        }
        return true;
      },
      tool(name, args) {
        if (!current()) return false;
        if (IMAGE_TOOLS.has(name) && ov.imagegenEnabled === false) return false;
        if (MEMORY_WRITE_TOOLS.has(name) && !allowByWriteMode(ov.memoryWrite, verifiedAdmin)) return false;
        if (name === 'knowledge_save') {
          if (!allowByWriteMode(ov.kbWrite, verifiedAdmin)) return false;
          if (isPrivilegedKnowledgeArgs(args) && !verifiedAdmin) return false;
        }
        if (SHELL_TOOLS.has(name) && ov.shellEnabled === false) return false;
        return true;
      },
      privilegedKnowledge() {
        return current() && verifiedAdmin;
      },
    });

    function resetReceipt(epoch) {
      const [gen, p, before, rev, profile] = JSON.parse(version);
      const expected = JSON.stringify([gen, p, epoch, rev, profile]);
      return () => epoch === before + 1 && stamp(p) === expected;
    }

    return Object.freeze({
      botId,
      peer,
      version,
      sender,
      verifiedAdmin,
      id,
      origin,
      resetReceipt,
      current,
      permissions,
    });
  }

  return { stamp, issue };
}

export function combineInputs(inputs, peer, target) {
  const first = inputs[0];
  if (!first || target?.scope + ':' + target?.targetId !== peer
      || !inputs.every(i => i?.peer === peer && i.botId === first.botId && i.version === first.version
        && i.origin === first.origin && i.current() && i.permissions?.action('chat.use') !== false)) {
    return null;
  }
  const anchor = target.scope === 'group' ? inputs.at(-1) : first;
  if (anchor.id !== (anchor.origin === 'button' ? target.eventId : target.msgId)) return null;
  const mixed = inputs.some(i => i.sender !== first.sender);
  const batch = Object.freeze([...inputs]);
  return Object.freeze({
    botId: first.botId,
    peer,
    version: first.version,
    origin: first.origin,
    inputs: batch,
    sender: mixed ? undefined : first.sender,
    verifiedAdmin: mixed ? false : first.verifiedAdmin === true,
    mixed,
    permissions: mixed ? undefined : first.permissions,
    current: () => batch.every(i => i.current()),
  });
}
