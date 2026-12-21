// 只有网关在 SDK 访问控制之后签发。证据只保存在本进程，不写入 DSH 消息或模型参数。
import { readPolicy } from '../core/policy-store.js';
import { resolvePolicy, principal, authorize, authorizeTool, isPrivilegedKnowledgePrincipal, sharedActions } from '../core/permissions.js';
import { parsePeer, pickBinding, normalizeScope } from '../core/peer.js';
import { legacyDocument } from '../core/config/legacy-document.js';
import { resolveDeploy } from '../core/config/deploy.js';
import { botAccess } from './bot-access.js';
import { allowsAccess } from './access.js';

const valid = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export function createTurnAuthority({ db, base, loaded, botId, appId, connected }) {
  const state = db.prepare(`SELECT s.generation,s.revision,s.identity_review,s.mode,b.app_id,b.enabled,
    coalesce((SELECT epoch FROM sessions WHERE bot_id=b.id AND peer=?),0) epoch,
    EXISTS(SELECT 1 FROM bots WHERE trim(app_id)=b.app_id AND id<>b.id) duplicate
    FROM bot_policy_state s JOIN bots b ON b.id=s.bot_id WHERE s.bot_id=?`);
  const initial = state.get('', botId);
  const setting = db.prepare('SELECT value FROM settings WHERE bot_id=? AND key=?');
  const generation = initial?.generation;
  let cached;
  function readRules(revision) {
    if (cached?.revision === revision) return cached;
    const global = legacyDocument(setting.get('', 'global')?.value ?? '{}', 'global');
    const local = legacyDocument(setting.get(botId, 'bot')?.value ?? '{}', 'bot');
    if (!global || !local) return null;
    const saved = botAccess(db,botId,resolveDeploy({ base, raw: global }).cfg.access).effective;
    const profiles = db.prepare('SELECT id,data,is_default FROM profiles WHERE bot_id=?').all(botId);
    const defaults = profiles.filter(p => p.is_default === 1);
    const bindings = db.prepare('SELECT scope,profile_id profileId,priority,created_at createdAt FROM bindings WHERE bot_id=?').all(botId);
    if (defaults.length !== 1 || bindings.some(b => !normalizeScope(b.scope))) return null;
    const validProfiles = new Set(profiles.filter(p => legacyDocument(p.data, 'profile')).map(p => p.id));
    const admin = {
      enabled: local.admin?.enabled !== false,
      openids: Array.isArray(local.admin?.openids) ? local.admin.openids.filter(v => typeof v === 'string') : [],
    };
    return { revision, saved, admin, validProfiles, bindings, defaultId: defaults[0].id, routes: new Map(), policy: readPolicy(db, botId) };
  }
  function stamp(peer) {
    try {
      const parsed = parsePeer(peer);
      if (!parsed || parsed.type === 'channel' || peer.trim() !== peer || !appId || appId.trim() !== appId || !connected()) return null;
      const row = state.get(peer, botId);
      if (!row || row.generation !== generation || row.app_id !== appId || row.duplicate || row.identity_review ||
          !['legacy','active'].includes(row.mode) || row.enabled !== 1 || !Number.isSafeInteger(row.epoch) || row.epoch < 0 ||
          !Number.isSafeInteger(row.revision) || row.revision < 1) return null;
      const rules = readRules(row.revision);
      if (!rules) return null;
      if (!rules.routes.has(peer)) {
        const { type, id } = parsed;
        if (!allowsAccess(loaded, type, id) || !allowsAccess(rules.saved, type, id)) return null;
        const profile = pickBinding(rules.bindings, peer)?.binding.profileId ?? rules.defaultId;
        if (!rules.validProfiles.has(profile)) return null;
        if (rules.routes.size >= 512) rules.routes.clear();
        const scope = rules.policy && resolvePolicy(rules.policy.doc, peer);
        if (scope) scope.dataMode = rules.policy.dataMode;
        if (rules.policy && !scope?.admission.allowed) return null;
        rules.routes.set(peer, { profile, scope });
      }
      // 初次加载可能横跨另一个进程的提交。不能把不同版本的配置留在缓存。
      if (cached !== rules) {
        const after = state.get(peer, botId);
        if (after?.revision !== row.revision || after.generation !== generation || after.duplicate || after.epoch !== row.epoch) return null;
        cached = rules;
      }
      return JSON.stringify([generation, peer, row.epoch, row.revision, rules.routes.get(peer).profile]);
    } catch { return null; }
  }

  function issue(peer, sender, id, origin = 'message') {
    const version = stamp(peer);
    if (!version || !valid(sender) || typeof id !== 'string' || !id.trim() ||
        (peer.startsWith('c2c:') && peer !== 'c2c:' + sender)) return null;
    const { scope } = cached.routes.get(peer);
    const subject = scope && principal(scope, sender);
    if (subject?.denial) return null;
    const verifiedAdmin = scope
      ? Boolean(subject.verifiedAdmin)
      : Boolean(cached.admin?.enabled && cached.admin.openids.some(item => item.trim() === sender));
    const live = () => !subject || Date.now() < subject.expires;
    const current = () => live() && stamp(peer) === version;
    const permissions = scope && Object.freeze({
      action: action => current() && authorize(scope, action, { subject }).allowed,
      // 记录与自动任务由会话规则决定。受限成员也不能绕过群流水记录。
      shared: action => current() && authorize(scope, action, { task: action }).allowed &&
        (sharedActions.includes(action) || authorize(scope, action, { subject }).allowed),
      tool: (name, args) => current() && authorizeTool(scope, name, subject, args).allowed,
      privilegedKnowledge: () => current() && isPrivilegedKnowledgePrincipal(scope, subject),
    });
    // /new 自身轮换会话，只允许本次成功重置的回执跨过这一代。旧请求仍然失效。
    function resetReceipt(epoch) {
      const [generation, peer, before, revision, profile] = JSON.parse(version);
      const expected = JSON.stringify([generation, peer, epoch, revision, profile]);
      return () => live() && epoch === before + 1 && stamp(peer) === expected;
    }
    return Object.freeze({ botId, peer, version, sender, verifiedAdmin, id, origin, resetReceipt, current, permissions });
  }
  return { stamp, issue };
}

export function combineInputs(inputs, peer, target) {
  const first = inputs[0];
  if (!first || target?.scope + ':' + target?.targetId !== peer ||
      !inputs.every(i => i?.peer === peer && i.botId === first.botId && i.version === first.version &&
        i.origin === first.origin && i.current() && i.permissions?.action('chat.use') !== false)) return null;
  const anchor = target.scope === 'group' ? inputs.at(-1) : first;
  if (anchor.id !== (anchor.origin === 'button' ? target.eventId : target.msgId)) return null;
  const mixed = inputs.some(i => i.sender !== first.sender);
  const batch = Object.freeze([...inputs]);
  return Object.freeze({ botId: first.botId, peer, version: first.version, origin: first.origin,
    inputs: batch, sender: mixed ? undefined : first.sender,
    verifiedAdmin: mixed ? false : first.verifiedAdmin === true, mixed,
    permissions: mixed ? undefined : first.permissions, current: () => batch.every(i => i.current()) });
}
