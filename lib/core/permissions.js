// 纯授权判定。模板、角色和成员由同一 Bot 和应用代次的已校验文档提供。
// 这里通过后仍须检查业务开关、旧工具守卫、资源归属和实际投递条件。
import { parsePeer, pickBinding } from './peer.js';
import { TOOL_ALIASES } from '../tools/aliases.js';

export const commandActions = Object.freeze({
  help: 'command.info', ping: 'command.info', status: 'command.info', model: 'command.info',
  id: 'command.info', tools: 'command.info', skills: 'command.info',
  new: 'session.reset', clear: 'session.reset', reset: 'session.reset', heal: 'session.repair',
  stop: 'chat.stop', daily: 'report.generate', resume: 'session.resume',
});

export const actionLabels = Object.freeze({
  'chat.use': '普通对话', 'command.info': '公开查询', 'chat.stop': '停止生成',
  'session.reset': '重置会话', 'session.repair': '修复工具', 'session.resume': '恢复会话',
  'report.generate': '手动群日报', 'report.scheduled': '定时生成', 'report.deliver': '主动投递与失败通知',
  'relation.update': '关系写回', 'history.record': '对话记录', 'history.flow': '群流水',
  'history.read': '历史检索', 'memory.read': '读取记忆', 'memory.write': '写入记忆', 'memory.update': '修改已有记忆',
  'memory.extract': '自动提炼记忆', 'member.record': '群友自动登记',
  'knowledge.read': '读取知识', 'knowledge.write': '写入知识', 'knowledge.publish': '发布共享知识',
  'member.read': '查询群友', 'member.note': '修改群友备注', 'image.generate': '文生图',
  'image.edit': '改图', 'image.view': '识图', 'avatar.view': '查看头像',
  'file.send': '发送本地文件', 'voice.send': '发送语音', 'card.send': '发送卡片',
  'sticker.send': '发送表情', 'sticker.save': '保存表情', 'workspace.read': '读取工作区',
  'workspace.write': '写入工作区', 'shell.execute': '执行命令', 'session.forward': '跨会话转发',
  'schedule.create': '创建宿主任务', 'job.manage': '后台作业', 'web.read': '联网检索',
  'skill.use': '使用技能', 'tool.activate': '按需激活', 'tool.external': '未分类外部工具',
});
export const actions = Object.freeze(Object.keys(actionLabels));
export const groupOnly = Object.freeze(['report.generate', 'report.scheduled', 'report.deliver', 'relation.update',
  'history.flow', 'avatar.view', 'member.record']);
export const taskActions = Object.freeze(['report.scheduled', 'report.deliver', 'relation.update']);
const sharedReads = ['memory.read', 'history.read', 'member.read', 'knowledge.read'];
export const sharedActions = Object.freeze([...taskActions, 'history.record', 'history.flow','member.record','memory.extract']);
export const adminActions = Object.freeze(['chat.stop', 'session.reset', 'session.repair', 'report.generate']);
const personal = actions.filter(a => !sharedActions.includes(a) && a !== 'session.resume');
export const roleLabels = Object.freeze({ owner: '所有者', admin: '机器人管理员', manager: '群管理者',
  reporter: '日报员', artist: '绘图成员', editor: '资料维护员', operator: '工作区操作员',
  restricted: '受限成员', legacy: '原管理员命令' });
export const roles = Object.freeze({
  owner: personal, admin: personal.filter(a => !['shell.execute','workspace.write','session.forward'].includes(a)),
  manager: ['chat.stop','session.reset','report.generate','member.note','member.read','history.read'],
  reporter: ['report.generate'], artist: ['image.generate','image.edit','image.view','avatar.view'],
  editor: ['knowledge.read','knowledge.write','knowledge.publish','member.read','member.note','memory.read','memory.write','memory.update'],
  operator: ['workspace.read','workspace.write','shell.execute','session.forward','job.manage','schedule.create'],
  restricted: [], legacy: adminActions,
});
for (const list of Object.values(roles)) Object.freeze(list);

export function roleCatalog(doc) {
  return { ...roles, ...Object.fromEntries((doc.customRoles??[]).map(r=>[r.id,r.allow])) };
}
export function imageLimitsFor(doc,peer,sender) {
  return (doc.imageLimits??[]).filter(l=>l.peer==='*'||(l.peer===peer&&(!l.sender||l.sender===sender)));
}

const toolMap = {
  qqbot_quote_reply: 'chat.use', qqbot_enable: 'tool.activate', qqbot_send_card: 'card.send',
  qqbot_send_file: 'file.send', qqbot_send_sticker: 'sticker.send', qqbot_sticker_save: 'sticker.save',
  qqbot_speak: 'voice.send', qqbot_describe_image: 'image.view', qqbot_view_avatar: 'avatar.view',
  qqbot_get_avatar: 'image.edit', qqbot_generate_image: 'image.generate', qqbot_find_inspiration: 'image.generate',
  qqbot_edit_image: 'image.edit', read_image: 'workspace.read',
  memory_search: 'memory.read', memory_list: 'memory.read', memory_read: 'memory.read',
  memory_save: 'memory.write', memory_update: 'memory.update',
  knowledge_search: 'knowledge.read', knowledge_read: 'knowledge.read', knowledge_save: 'knowledge.write',
  member_lookup: 'member.read', member_note: 'member.note', chat_history_recent: 'history.read',
  chat_history_search: 'history.read', read: 'workspace.read', glob: 'workspace.read', grep: 'workspace.read',
  write: 'workspace.write', edit: 'workspace.write', apply_patch: 'workspace.write', bash: 'shell.execute',
  pwsh: 'shell.execute', job_list: 'job.manage', job_output: 'job.manage', job_kill: 'job.manage',
  web_search: 'web.read', web_fetch: 'web.read', skill: 'skill.use', session_send_message: 'session.forward',
  schedule_create: 'schedule.create',
};

export function toolActions(name, args) {
  const key = Object.hasOwn(TOOL_ALIASES, name) ? TOOL_ALIASES[name] : name;
  if (key === 'run_code' || (key.startsWith('schedule_') && key !== 'schedule_create')) return [];
  // 声明时任一能力即可。更新草稿的最终用途在绘图服务中根据真实素材再次验证。
  if (key === 'qqbot_send_image_card') {
    if (args?.action === 'create') return [args.references !== undefined || args.botReference !== undefined
      ? 'image.edit' : 'image.generate'];
    return ['image.edit','image.generate'];
  }
  return [Object.hasOwn(toolMap, key) ? toolMap[key] : 'tool.external'];
}

export const reasons = Object.freeze({
  allowed: '已通过动作授权', role: '角色已授权', disabled: '此类会话已停用', pending: '会话尚未批准',
  stopped: '本会话已停用', invalid: '无法核实权限来源', scope: '当前场景不支持此操作',
  sender: '缺少可核实的发起人', blocked: '成员已被封禁', denied: '成员被明确禁止该动作',
  restricted: '受限角色禁止该动作', ceiling: '机器人上限禁止该动作', locked: '模板锁定上限禁止该动作',
  forbidden: '当前允许范围为禁止', missing_role: '未持有允许此动作的有效角色', task: '仅限指定后台任务',
  mixed: '多人合并只允许普通对话', unsupported: '当前版本不支持此动作',
  external_quota: '外部绘图无法核对本人额度，请使用原生绘图',
  group_visibility: '群聊共用模型历史，不能在群中返回仅角色可读的资料',
  knowledge_privilege: '仅已核验的管理员或资料维护员可写入高权限、群规或常驻置顶知识',
});
const result = (allowed, code, source, role) => ({ allowed, code, source, reason: reasons[code], ...(role ? { role } : {}) });
const deny = (code, source = 'policy') => result(false, code, source);

const indexes = new WeakMap();
function indexPolicy(doc) {
  const cached=indexes.get(doc);
  if (cached) return cached;
  const result={
    bindings:new Map(doc.bindings.map(b=>[b.scope,b])),
    templates:new Map(doc.templates.map(t=>[t.id,t])),
    conversations:new Map(doc.conversations.map(c=>[c.peer,c])),
  };
  if (Object.isFrozen(doc)) indexes.set(doc,result);
  return result;
}

export function resolvePolicy(doc, peer) {
  const parsed = parsePeer(peer);
  if (!parsed || parsed.type === 'channel' || peer !== peer.trim()) return null;
  const index=indexPolicy(doc);
  const match = pickBinding(['qq:'+peer,'qq:'+parsed.type+':*','qq:*','*'].map(k=>index.bindings.get(k)).filter(Boolean),peer);
  const template = index.templates.get(match ? match.binding.policyId : doc.defaultId);
  if (!template || (template.kind !== 'both' && template.kind !== parsed.type)) return null;
  const conversation = index.conversations.get(peer);
  const mode = doc.admission[parsed.type];
  const admission = mode === 'disabled' ? deny('disabled', 'bot')
    : conversation?.status === 'disabled' ? deny('stopped', 'conversation')
    : mode === 'approval' && conversation?.status !== 'approved' ? deny('pending', 'bot')
    : ['approval', 'inherit'].includes(mode) ? result(true, 'allowed', 'bot') : deny('invalid');
  return { doc, peer, kind: parsed.type, template, conversation, admission, scope: match?.binding.scope ?? null };
}

export function principal(scope, sender, now = Date.now()) {
  if (!scope || !scope.admission.allowed) return { denial: scope?.admission ?? deny('invalid') };
  if (typeof sender !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sender) ||
      (scope.kind === 'c2c' && scope.peer !== 'c2c:' + sender)) return { denial: deny('sender') };
  const { doc, peer, kind } = scope;
  const grants = doc.assignments.filter(g => g.sender === sender && (g.scope === peer || g.scope === kind + ':*')
    && (!g.expires || g.expires > now));
  if (grants.some(g => g.blocked)) return { denial: deny('blocked', 'member') };
  const held = new Set(grants.flatMap(g => g.roles));
  const verifiedAdmin = Boolean(doc.admin.enabled && doc.admin.openids.some(id => id.trim() === sender));
  if (!doc.admin.enabled || verifiedAdmin) held.add('legacy');
  const denied = new Set(grants.flatMap(g => g.deny));
  for (const role of doc.customRoles??[]) if (held.has(role.id)) {
    for (const action of role.deny) denied.add(action);
  }
  return { held, denied, verifiedAdmin, imageLimited:imageLimitsFor(doc,peer,sender).length>0,
    expires: grants.reduce((min, g) => g.expires ? Math.min(min, g.expires) : min, Infinity) };
}

/**
 * 判断真实发起人是否具备高权限知识写入资格（authority='admin' / kind='rule' / pinned=true）：
 * 仅真实持有 owner/admin/editor/manager、经名单核验的 legacy 管理员、或含 knowledge.publish 的自定义角色通过，
 * 绝不因模板把普通动作设为 'all' 或模型自称管理员而提权。
 */
export function isPrivilegedKnowledgePrincipal(scope, subject) {
  if (!scope || !subject || subject.denial) return false;
  if (subject.held.has('restricted')) return false;
  if (subject.denied.has('knowledge.write')) return false;
  if (['owner', 'admin', 'editor', 'manager'].some(r => subject.held.has(r))) return true;
  if (subject.held.has('legacy') && subject.verifiedAdmin) return true;
  if (!subject.denied.has('knowledge.publish')) {
    for (const role of scope.doc.customRoles ?? []) {
      if (subject.held.has(role.id) && role.allow.includes('knowledge.publish')) return true;
    }
  }
  return false;
}

export function authorize(scope, action, { sender, now, subject, task, mixed } = {}) {
  if (!scope || !Object.hasOwn(actionLabels, action)) return deny('invalid');
  if (!scope.admission.allowed) return scope.admission;
  if (action === 'session.resume') return deny('unsupported');
  if (scope.kind !== 'group' && groupOnly.includes(action)) return deny('scope');
  if (scope.doc.deny.includes(action)) return deny('ceiling', 'bot');
  if (taskActions.includes(action) && task !== action) return deny('task');
  if (task && task !== action) return deny('task');
  if (mixed && action !== 'chat.use') return deny('mixed');
  const person = task || mixed ? null : (subject ?? principal(scope, sender, now));
  if (person?.denial) return person.denial;
  if (person?.denied.has(action)) return deny('denied', 'member');
  if (person?.held.has('restricted') && !['command.info','chat.use'].includes(action)) return deny('restricted', 'role');
  const base = scope.template.actions[action];
  const override = scope.conversation?.actions[action];
  const source = override ? 'conversation' : 'template';
  const rule = override ?? base;
  if (!base || !rule) return deny('invalid');
  const locked = override && scope.template.locked.includes(action);
  if (locked && !within(base, override)) return deny('locked', 'template');
  if (rule === 'none') return deny('forbidden', source);
  if (rule === 'all') return result(true, 'allowed', source);
  if (scope.kind === 'group' && sharedReads.includes(action)) return deny('group_visibility', source);
  if (Array.isArray(rule) && person) {
    const role = rule.find(r => person.held.has(r) && (roles[r]??scope.doc.customRoles?.find(v=>v.id===r)?.allow)?.includes(action));
    if (role) return result(true, 'role', source, role);
  }
  return deny('missing_role', source);
}

export function within(base, rule) {
  return base === 'all' || rule === 'none' || (Array.isArray(base) && Array.isArray(rule)
    && rule.length > 0 && rule.every(role => base.includes(role)));
}

export function authorizeTool(scope, name, subject, args) {
  if (typeof name!=='string' || !name.trim()) return deny('invalid');
  if (['qqbot_send_file','qqbot_send_image','qqbot_send_card'].includes(name) && args?.target && args.target!==scope?.peer)
    return deny('scope');
  const required = toolActions(name, args);
  if (!required.length) return deny('unsupported');
  if (subject?.imageLimited && ['generate_image','generate_images','edit_image'].includes(name)) return deny('external_quota');
  if (required.includes('tool.external') && !scope?.template.compatible) return deny('unsupported');
  const checks = required.map(action => authorize(scope, action, { subject }));
  const pass = checks.find(r => r.allowed);
  if (pass && name === 'knowledge_save') {
    const wantsElevated = args && (args.authority === 'admin' || args.kind === 'rule' || args.pinned === true);
    if (wantsElevated && !isPrivilegedKnowledgePrincipal(scope, subject)) {
      return deny('knowledge_privilege', 'policy');
    }
    if (scope?.dataMode !== 'strict') {
      // 共享模式下，写入即共享发布。
      return authorize(scope, 'knowledge.publish', { subject });
    }
  }
  return pass ?? checks[0];
}

export function initialActions(preset = 'compatible') {
  const rules = Object.fromEntries(actions.map(action => [action, 'none']));
  if (preset === 'compatible') {
    for (const action of actions) rules[action] = adminActions.includes(action) ? ['legacy'] : 'all';
  } else {
    for (const action of ['chat.use','command.info','history.record','history.flow','tool.activate','sticker.send',
      'card.send','voice.send','image.view']) rules[action] = 'all';
    rules['chat.stop'] = ['manager','admin','owner'];
    rules['session.reset'] = rules['session.repair'] = ['admin','owner'];
    rules['report.generate'] = ['reporter','manager','admin','owner'];
    if (preset !== 'public') {
      rules['image.generate'] = rules['image.edit'] = preset === 'private' ? 'all' : ['artist'];
      rules['history.read'] = rules['memory.read'] = 'all';
    }
    if (preset === 'internal') {
      rules['member.read'] = rules['knowledge.read'] = 'all';
      for (const a of ['member.note','knowledge.write','memory.write','memory.update']) rules[a] = ['editor'];
    }
  }
  rules['session.resume'] = 'none';
  return rules;
}
