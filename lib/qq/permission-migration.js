// P2 只比较兼容规则。输入来自一致读快照，结果没有执行器、消息正文或凭据。
import { createHash } from 'node:crypto';
import { getPath, setPath } from '../core/config/schema.js';
import { parsePeer, pickBinding } from '../core/peer.js';
import { CAPABILITY_TOOLS, DEFAULT_CAPABILITIES, PLUGIN_TOOL_NAMES } from '../tools/catalog.js';
import { TOOL_ALIASES } from '../tools/aliases.js';
import { COMMAND_CATALOG } from './commands.js';
import { legacyActions } from './permission-preview.js';
import { allowsAccess } from './access.js';

export const ruleVersion = 1;
// SQLite 列顺序和 JS 构造顺序可以不同，数组顺序仍参与摘要。
export const digest = value => createHash('sha256').update(JSON.stringify(value, (_, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest('hex');
import { policyFields as fields } from '../core/policy-store.js';
const knownTools = new Set([...PLUGIN_TOOL_NAMES, ...Object.values(CAPABILITY_TOOLS).flat(),
  ...Object.keys(TOOL_ALIASES), 'session_send_message', 'schedule_create', 'schedule_list',
  'schedule_view', 'schedule_edit', 'run_code']);
export const catalogRevision = digest([ruleVersion, fields, COMMAND_CATALOG, DEFAULT_CAPABILITIES,
  CAPABILITY_TOOLS, TOOL_ALIASES, [...knownTools]]);

// 只复制授权字段，保留缺省与显式空值的区别。业务总开关、档位、模型等始终取行为档。
export function extractRules(raw, effective) {
  const explicit = {};
  const values = {};
  for (const key of fields) {
    const value = getPath(raw, key);
    if (value !== undefined) explicit[key] = value;
    values[key] = getPath(effective, key);
  }
  return { explicit, values };
}

export function externalTools(settings) {
  return [...new Set([...settings.tools.allow, ...settings.tools.deny])].filter(name => !knownTools.has(name));
}

export function buildCandidate(source) {
  const templates = source.profiles.map(p => ({
    id: 'pt_' + digest([source.botId, p.id, ruleVersion]).slice(0, 24),
    profileId: p.id, rules: extractRules(p.raw, p.settings),
  }));
  const ids = new Map(templates.map(t => [t.profileId, t.id]));
  return {
    templates, defaultId: ids.get(source.defaultId),
    bindings: source.bindings.map(({ scope, priority, createdAt, profileId }) =>
      ({ scope, priority, createdAt, policyId: ids.get(profileId) })),
    admin: { enabled: source.admin.enabled, openids: source.admin.openids },
  };
}

// 供离线差异测试和报告共用。pending 表示静态通过，实际动作尚需执行守卫判断。
export function difference(before, after) {
  if (!before || !after) return 'unknown';
  if (before.status === after.status && before.code === after.code) return 'same';
  const pass = value => ['allowed', 'pending'].includes(value.status);
  if (before.status === 'unknown' || after.status === 'unknown') return 'unknown';
  if (pass(before) !== pass(after)) return pass(after) ? 'expanded' : 'narrowed';
  return 'unknown';
}

function applyRules(settings, template, admin) {
  const cfg = { ...settings, admin, tools: { ...settings.tools }, workspace: { ...settings.workspace },
    vision: { ...settings.vision } };
  for (const key of fields) {
    if (!Object.hasOwn(template.rules.values, key)) return null;
    setPath(cfg, key, template.rules.values[key]);
  }
  return cfg;
}

function checks(settings, kind, sender, tools) {
  const results = legacyActions({ settings, kind, sender, relation: settings.relation.enabled, catalog: tools });
  const gate = (name, allowed) => results.push({ name, status: allowed ? 'pending' : 'denied', code: allowed ? 'eligible' : 'disabled' });
  const { workspace, vision, daily } = settings;
  gate('workspace.extra', workspace.scope === 'unrestricted' || (workspace.scope === 'paths' && workspace.allowedPaths.length > 0));
  gate('workspace.unrestricted', workspace.scope === 'unrestricted');
  gate('history.image', vision.recentWindowMinutes > 0);
  gate('history.peer', vision.recentWindowMinutes > 0 && vision.recentScope === 'peer');
  if (kind === 'group') {
    gate('avatar.group', vision.avatarScope === 'group');
    gate('task.daily', daily.enabled);
    gate('task.delivery', daily.enabled && daily.delivery !== 'off');
    gate('task.relation', settings.relation.enabled);
  }
  return results;
}

function samplePeer(kind, reserved) {
  let index = 0;
  while (reserved.has(kind + ':migration_sample_' + index)) index++;
  return kind + ':migration_sample_' + index;
}

// 两张表都按 Bot 和 scope 唯一。每个 peer 最多匹配四条，仍由旧匹配器决定优先级。
function resolver(bindings) {
  const byScope = new Map(bindings.map(b => [b.scope, b]));
  return (peer, kind) => pickBinding([byScope.get('qq:' + peer), byScope.get('qq:' + kind + ':*'),
    byScope.get('qq:*'), byScope.get('*')].filter(Boolean), peer);
}

// 按来源组合复用动作判定。每个 peer 仍独立匹配两张绑定表并核对系统准入。
export function compareCandidate(source, candidate) {
  const counts = { expanded: 0, unknown: 0, narrowed: 0, same: 0 };
  const examples = { expanded: [], unknown: [], narrowed: [] };
  const routes = [];
  const runtime = { pending: 0, unknown: 0, unavailable: 0 };
  const profiles = new Map(source.profiles.map(p => [p.id, p]));
  const templates = new Map(candidate.templates.map(t => [t.id, t]));
  const templateOf = new Map(candidate.templates.map(t => [t.profileId, t]));
  const original = resolver(source.bindings);
  const proposed = resolver(candidate.bindings);
  const cache = new Map();
  let ordinary = 'ordinary';
  const oldAdmins = new Set(source.admin.openids);
  const newAdmins = new Set(candidate.admin.openids);
  const owners = new Set([...oldAdmins, ...newAdmins]);
  while (owners.has(ordinary)) ordinary += '_';
  const people = [['ordinary', ordinary], ['missing', undefined]];
  if (source.admin.openids.length) people.push(['admin', source.admin.openids[0]]);
  const reserved = new Set(source.peers);
  const samples = ['group', 'c2c'].map(kind => samplePeer(kind, reserved));
  const admissions = { allowed: 0, denied: 0 };
  const coverage = { group: 0, c2c: 0, future: 2, templates: candidate.templates.length };
  function record(category, route, action, person, before, after, weight = 1) {
    counts[category] += weight;
    if (category !== 'same' && examples[category].length < 10) {
      examples[category].push({ ...route, action, person, before, after });
    }
  }
  function compare(profileId, policyId, kind, origin, weight = 1) {
    const profile = profiles.get(profileId);
    const template = templates.get(policyId);
    const route = { kind, origin, profileId, policyId };
    const old = profile?.settings;
    const next = old && template && applyRules(old, template, candidate.admin);
    if (!next || template.profileId !== profileId) {
      record('unknown', route, 'binding', 'all', 'source', 'invalid', weight);
      if (!next) return;
    }
    const key = JSON.stringify([profileId, policyId, kind]);
    if (!cache.has(key)) {
      const tools = new Set([...knownTools, ...externalTools(old), ...externalTools(next), 'unknown_future_tool']);
      const rows = [];
      for (const [person, sender] of people) {
        const before = checks(old, kind, sender, tools);
        const after = new Map(checks(next, kind, sender, tools).map(row => [row.name, row]));
        for (const a of before) {
          const b = after.get(a.name);
          const name = tools.has(a.name) && !knownTools.has(a.name) ? 'external_tool' : a.name;
          rows.push({ category: difference(a, b), name, person, before: a.code, after: b?.code, status: b?.status });
        }
      }
      // 精确值也要相同。即使典型样例通过，资源名单变化也不能由样例外推为等价。
      for (const field of fields) {
        const same = digest(getPath(old, field)) === digest(getPath(next, field));
        rows.push({ category: same ? 'same' : 'unknown', name: field, person: 'all',
          before: 'source', after: same ? 'same' : 'changed' });
      }
      cache.set(key, rows);
    }
    for (const r of cache.get(key)) {
      record(r.category, route, r.name, r.person, r.before, r.after, weight);
      if (Object.hasOwn(runtime, r.status)) runtime[r.status] += weight;
    }
  }
  // 精确核对全量旧管理员集合，避免只测试首位成员而漏掉尾部增删。
  for (const id of owners) {
    const old = !source.admin.enabled || oldAdmins.has(id);
    const next = !candidate.admin.enabled || newAdmins.has(id);
    record(old === next ? 'same' : next ? 'expanded' : 'narrowed', {}, 'admin.openids', 'admin',
      old ? 'allowed' : 'denied', next ? 'allowed' : 'denied');
  }
  const groups = new Map();
  for (const peer of [...source.peers, ...samples]) {
    const { type: kind, id } = parsePeer(peer);
    const future = !reserved.has(peer);
    const old = original(peer, kind);
    const next = proposed(peer, kind);
    const profileId = old?.binding.profileId ?? source.defaultId;
    const policyId = next?.binding.policyId ?? candidate.defaultId;
    const level = old?.level ?? 0;
    const allowed = allowsAccess(source.access, kind, id);
    if (!future) {
      coverage[kind]++;
      admissions[allowed ? 'allowed' : 'denied']++;
    }
    if (level !== (next?.level ?? 0)) record('unknown', { kind, profileId, policyId }, 'binding', 'all', 'source', 'changed');
    const key = JSON.stringify([profileId, policyId, kind, level, future]);
    const entry = groups.get(key) || { kind, future, profileId, policyId, level, count: 0 };
    entry.count++;
    groups.set(key, entry);
  }
  for (const route of groups.values()) {
    routes.push(route);
    compare(route.profileId, route.policyId, route.kind, route.future ? 'future' : 'known', route.count);
  }
  // 另核对未绑定档、被高精度遮挡的通配和默认回退。
  for (const p of source.profiles) {
    const template = templateOf.get(p.id);
    for (const kind of ['group', 'c2c']) compare(p.id, template?.id, kind, 'template');
  }
  if (templates.get(candidate.defaultId)?.profileId !== source.defaultId)
    record('unknown', {}, 'default', 'all', 'source', 'changed');
  const bindings = new Map(candidate.bindings.map(b => [b.scope, b]));
  for (const b of source.bindings) {
    const copy = bindings.get(b.scope);
    const equal = copy && templates.get(copy.policyId)?.profileId === b.profileId &&
      copy.priority === b.priority && copy.createdAt === b.createdAt;
    record(equal ? 'same' : 'unknown', { profileId: b.profileId, policyId: copy?.policyId }, 'binding', 'all', 'source', equal ? 'same' : 'changed');
  }
  if (bindings.size !== source.bindings.length || templates.size !== source.profiles.length)
    record('unknown', {}, 'inventory', 'all', 'source', 'changed');
  return { counts, examples, runtime, admissions, coverage, routes };
}
