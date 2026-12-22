/**
 * commands —— QQ 聊天里的管理命令（命令目录 + 管理员门控）。
 *
 * 命令在频率门控之前处理，命中后直接回复并 ctx.stop()：
 *   /help /ping /status /model /id /tools /skills   公开命令
 *   /new /reset /clear /resume /stop /daily /heal   管理员命令
 * 未知的 /xxx 不拦截，按普通消息继续走频率策略（DESIGN 约定）。
 *
 * Bot 级管理员门控默认开启，只有 admin.enabled === false 才对所有已准入用户开放。
 */
import { deliveryUnconfirmed, imageDeliveryUnconfirmed } from '../core/delivery.js';
import { partsOf } from '../reports/timezone.js';
const commandActions = Object.freeze({
  help: 'command.info', ping: 'command.info', status: 'command.info', model: 'command.info',
  id: 'command.info', tools: 'command.info', skills: 'command.info',
  new: 'session.reset', clear: 'session.reset', reset: 'session.reset', heal: 'session.repair',
  stop: 'chat.stop', daily: 'report.generate', resume: 'session.resume',
});
import { replacementFiles } from './image-references.js';
import { currentRecordRoute, normalizeRoute } from '../core/model-route.js';

/**
 * 命令目录（设置页展示 / 帮助文本 / 管理员门控共用）。
 * 顺序即 /help 中的展示顺序；usage 带斜杠，name 为小写命令名（不含斜杠）。
 * @type {ReadonlyArray<{name:string, usage:string, description:string, adminOnly:boolean}>}
 */
export const COMMAND_CATALOG = Object.freeze([
  Object.freeze({ name: 'help', usage: '/help', description: '显示可用命令与说明', adminOnly: false }),
  Object.freeze({ name: 'ping', usage: '/ping', description: '连通性测试', adminOnly: false }),
  Object.freeze({ name: 'status', usage: '/status', description: '查看回复频率、人设/会话与统计', adminOnly: false }),
  Object.freeze({ name: 'model', usage: '/model', description: '查询当前会话的模型供应商与模型 ID', adminOnly: false }),
  Object.freeze({ name: 'id', usage: '/id', description: '查看自己的昵称、openid 与管理员身份', adminOnly: false }),
  Object.freeze({ name: 'tools', usage: '/tools', description: '查看当前会话已加载的工具', adminOnly: false }),
  Object.freeze({ name: 'skills', usage: '/skills', description: '查看当前可用的技能', adminOnly: false }),
  Object.freeze({ name: 'daily', usage: '/daily [YYYY-MM-DD|昨天|前天]', description: '生成群日报并回复；不填日期就是今天（管理员）', adminOnly: true }),
  Object.freeze({ name: 'heal', usage: '/heal', description: '重新挂载工具（修复「这轮没挂工具」）', adminOnly: true }),
  Object.freeze({ name: 'new', usage: '/new', description: '开启新会话，保留旧日志，不带入旧上下文', adminOnly: true }),
  Object.freeze({ name: 'reset', usage: '/reset', description: '同 /new（兼容旧叫法）', adminOnly: true }),
  Object.freeze({ name: 'clear', usage: '/clear', description: '同 /new（兼容旧叫法）', adminOnly: true }),
  Object.freeze({ name: 'resume', usage: '/resume', description: '恢复上一个会话（当前 v2 暂不支持）', adminOnly: true }),
  Object.freeze({ name: 'stop', usage: '/stop', description: '停止当前正在生成的回复', adminOnly: true }),
]);

/** 已实现的命令名（小写）。 */
const KNOWN_COMMANDS = new Set(COMMAND_CATALOG.map((item) => item.name));
/** name -> catalog item（含 adminOnly / usage / description）。 */
const CATALOG_BY_NAME = new Map(COMMAND_CATALOG.map((item) => [item.name, item]));
const NO_ADMINS = '尚未配置管理员，当前已拦截所有管理员命令';
const ADMIN_SETTINGS_GUIDE = '请让控制台管理员在「机器人 → 详情 → 管理员命令门控」中添加你的 openid';

/** 错误转字符串。 */
function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 安全读取某 peer 的生效设置快照（v2 按作用域绑定；兼容 v1 settings.get()）。
 * peer 形如 'group:<openid>' / 'c2c:<openid>'；缺省按 bot 级默认。
 */
function readSettingsSnapshot(settings, peer) {
  try {
    if (!peer && typeof settings?.get === 'function') return settings.get() || {};
    if (settings && typeof settings.forPeer === 'function') return settings.forPeer(peer || '') || {};
    return (settings && typeof settings.get === 'function' ? settings.get() : null) || {};
  } catch {
    return {};
  }
}

/**
 * 从入站消息推导 scope/peerId/peerKey（与 middleware.peerInfo 语义一致）。
 * 本模块刻意保持零依赖，便于直接 import 做单测；因此这里内联同一实现。
 */
function peerInfo(message) {
  const msg = message || {};
  const scope = msg.kind === 'group' ? 'group' : 'c2c';
  const peerId = scope === 'group' ? (msg.groupOpenid || msg.senderId) : msg.senderId;
  return { scope, peerId, peerKey: scope + ':' + (peerId || '') };
}

/** 从 ctx.message 取发送者信息（senderId/senderName）。 */
function senderFromCtx(ctx) {
  const msg = ctx && ctx.message ? ctx.message : {};
  return {
    senderId: typeof msg.senderId === 'string' ? msg.senderId : '',
    senderName: typeof msg.senderName === 'string' ? msg.senderName : '',
  };
}

/**
 * 计算发送者的 Bot 级管理员状态。配置缺失时按开启门控、名单为空处理。
 * @param {object} [cfg] settings 快照（含 admin）或 settings.admin 本身
 * @param {string} [senderId] 发送者 openid
 */
export function adminStatus(cfg, senderId) {
  const admin = cfg?.admin ?? cfg;
  const enabled = admin?.enabled !== false;
  const openids = new Set(typeof admin?.enabled === 'boolean' && Array.isArray(admin.openids)
    ? admin.openids.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
    : []);
  const id = typeof senderId === 'string' ? senderId.trim() : '';
  const isAdmin = openids.has(id);
  return {
    enabled,
    configured: openids.size > 0,
    enforced: enabled,
    isAdmin,
    matchedBy: isAdmin ? 'openid' : '',
    allowed: !enabled || isAdmin,
    openidCount: openids.size,
  };
}

/** 模式的中文说明。 */
function describeMode(cfg) {
  const reply = (cfg && cfg.reply) || {};
  const mode = reply.groupMode || 'count';
  if (mode === 'all') return '每条都回';
  if (mode === 'interval') return '间隔 ' + (reply.intervalSeconds || 0) + ' 秒回一次';
  if (mode === 'probability') return '每条以 ' + Math.round((Number(reply.probability) || 0) * 100) + '% 概率回复';
  if (mode === 'adaptive') {
    const a = reply.adaptive || {};
    return '自适应（静默 ' + (a.debounceSeconds || 0) + ' 秒 / 冷却 ' + (a.cooldownSeconds || 0)
      + ' 秒 / 最长等待 ' + (a.maxWaitSeconds || 0) + ' 秒 / 只回问句与媒体 '
      + (a.requireRelevance !== false ? '开' : '关') + '）';
  }
  return '每累计 ' + (reply.countThreshold || 0) + ' 条回一次（等待超 ' + (reply.flushAfterSeconds || 0) + ' 秒也回）';
}

/** /status 文本。 */
function buildStatusText({ scope, peerId, settings, manager, stats, adaptive }) {
  const cfg = readSettingsSnapshot(settings, scope + ':' + peerId);
  const reply = cfg.reply || {};
  const triggers = cfg.triggers || {};
  const record = typeof manager.getSessionRecord === 'function' ? manager.getSessionRecord(scope, peerId) : undefined;
  const lines = [];
  lines.push('**QQ 机器人状态**');
  if (reply.enabled === false) {
    lines.push('- 自动回复：已关闭（命令仍然可用）');
  } else {
    lines.push('- 自动回复：开启');
    if (scope === 'group') {
      lines.push('- 群聊模式：' + describeMode(cfg) + (reply.groupEnabled === false ? '（群聊回复已关闭）' : ''));
      lines.push('- 强制触发：@ ' + (triggers.onMention !== false ? '开' : '关')
        + ' / 回复机器人 ' + (triggers.onReplyToBot !== false ? '开' : '关')
        + ' / 关键词 ' + ((Array.isArray(triggers.keywords) ? triggers.keywords.length : 0)) + ' 个');
      lines.push('- 最小间隔：' + (reply.minGapSeconds || 0) + ' 秒');
      if (reply.groupMode === 'adaptive') {
        const a = reply.adaptive || {};
        lines.push('- 自适应参数：静默 ' + (a.debounceSeconds || 0) + ' 秒 / 冷却 '
          + (a.cooldownSeconds || 0) + ' 秒 / 最长等待 ' + (a.maxWaitSeconds || 0) + ' 秒 / 只回问句与媒体 '
          + (a.requireRelevance !== false ? '开' : '关'));
        let batches = 0;
        let buffered = 0;
        try {
          const snapshot = adaptive && typeof adaptive.pendingSnapshot === 'function' ? adaptive.pendingSnapshot() : [];
          if (Array.isArray(snapshot)) {
            batches = snapshot.length;
            buffered = snapshot.reduce((sum, item) => sum + (Number(item && item.count) || 0), 0);
          }
        } catch {
          /* 快照失败不影响 /status */
        }
        lines.push('- 自适应缓冲：' + batches + ' 批（' + buffered + ' 条待攒）');
      }
    } else {
      lines.push('- 私聊回复：' + (reply.c2cEnabled !== false ? '开启' : '关闭'));
    }
  }
  if (record) {
    lines.push('- 会话：活跃（' + record.sessionId + '）');
  } else {
    lines.push('- 会话：未创建（发一条消息就会创建）');
  }
  if (typeof manager.previousCount === 'function') {
    const resumable = manager.previousCount(scope, peerId);
    lines.push('- 可恢复会话：' + resumable + ' 个' + (resumable > 0 ? '（/resume 恢复上一个）' : ''));
  }
  lines.push('- 统计：接收 ' + (stats.received || 0)
    + ' / 触发 ' + (stats.triggered || 0)
    + ' / 跳过 ' + (stats.skipped || 0)
    + ' / 已回复 ' + (stats.replies || 0));
  return lines.join('\n');
}

/** 管理员状态的短描述（/id 用）。 */
function describeAdmin(adminInfo) {
  if (!adminInfo.enforced) return '门控未启用（所有通过访问控制的用户均可执行管理员命令）';
  if (!adminInfo.configured) return NO_ADMINS;
  if (adminInfo.isAdmin) return '是（命中 openid 名单）';
  return '否';
}

/** /id 文本：公开自己的昵称/openid/管理员身份。 */
function buildIdText({ senderId, senderName, adminInfo }) {
  const lines = ['**你的身份**'];
  lines.push('- 昵称：' + (senderName || '（未提供）'));
  lines.push('- openid：' + (senderId || '（未提供）'));
  lines.push('- 管理员：' + describeAdmin(adminInfo));
  if (adminInfo.enforced && !adminInfo.isAdmin) {
    lines.push(ADMIN_SETTINGS_GUIDE + '。');
  }
  if (adminInfo.enforced && adminInfo.isAdmin) {
    const adminCommands = COMMAND_CATALOG.filter((item) => item.adminOnly).map((item) => item.usage).join(' ');
    lines.push('你当前可执行管理员命令：' + adminCommands);
  }
  return lines.join('\n');
}

/** 插件注册在 agent scope 的工具名（与宿主挂载工具分组展示用）。 */
const PLUGIN_TOOL_RE = /^(?:qqbot_|memory_|knowledge_|member_)/u;

/** 取可见性：优先 gateway 注入的 live 视图，失败返回空。 */
async function resolveVisibility(getVisibility, peer, permissions) {
  if (typeof getVisibility !== 'function') return { source: 'none', tools: [], skills: [] };
  try {
    const out = await getVisibility(peer, permissions);
    return out && typeof out === 'object' ? out : { source: 'none', tools: [], skills: [] };
  } catch {
    return { source: 'none', tools: [], skills: [] };
  }
}

/** /tools 文本：markdown 版「已开启 / 未开启」分组清单。 */
export function buildToolsText(visibility) {
  const tools = Array.isArray(visibility && visibility.tools) ? visibility.tools.filter((name) => typeof name === 'string' && name !== '') : [];
  const disabled = Array.isArray(visibility && visibility.disabledTools) ? visibility.disabledTools : [];
  const total = tools.length + disabled.length;
  if (total === 0) return '🔧 当前没有可用的工具配置（检查「设置 → 工具与技能」的能力开关）。';
  const plugin = tools.filter((name) => PLUGIN_TOOL_RE.test(name));
  const host = tools.filter((name) => !PLUGIN_TOOL_RE.test(name));
  const lines = [
    '🔧 **工具清单**',
    '共 ' + total + ' 个 · 已开启 **' + tools.length + '** · 未开启 **' + disabled.length + '**',
  ];
  if (tools.length > 0) {
    lines.push('', '**✅ 已开启（' + tools.length + '）**');
    if (plugin.length > 0) lines.push('- QQ 插件工具（' + plugin.length + '）：' + plugin.join('、'));
    if (host.length > 0) lines.push('- 宿主工具（' + host.length + '）：' + host.join('、'));
  } else {
    lines.push('', '**✅ 已开启**：无');
  }
  if (disabled.length > 0) {
    lines.push('', '**⛔ 未开启（' + disabled.length + '）**');
    for (const item of disabled) lines.push('- **' + item.name + '** — ' + item.reason);
  }
  lines.push('', '> 来源：' + (visibility.source === 'agent' ? '当前会话 live 视图' : '能力开关估算（会话尚未建立）'));
  return lines.join('\n');
}

/** /skills 文本：markdown 版「已开启 / 未开启」分组清单。 */
export function buildSkillsText(visibility) {
  const skills = Array.isArray(visibility && visibility.skills)
    ? visibility.skills.filter((item) => item && typeof item.name === 'string' && item.name !== '')
    : [];
  const disabled = Array.isArray(visibility && visibility.disabledSkills)
    ? visibility.disabledSkills.filter((item) => item && typeof item.name === 'string' && item.name !== '')
    : [];
  const total = skills.length + disabled.length;
  if (total === 0) return '🧠 当前没有可用的技能（检查 skills provider 是否加载、~/.dsh/skills 是否有技能）。';
  const lineOf = (item) => {
    const desc = typeof item.description === 'string' ? item.description.trim() : '';
    const short = desc.length > 60 ? desc.slice(0, 60) + '…' : desc;
    const manual = item.modelInvocable === false ? '（仅手动可用）' : '';
    return '- **' + item.name + '**' + manual + (short !== '' ? '：' + short : '');
  };
  const lines = [
    '🧠 **技能清单**',
    '共 ' + total + ' 个 · 已开启 **' + skills.length + '** · 未开启 **' + disabled.length + '**',
    '', '**✅ 已开启（' + skills.length + '）**',
  ];
  if (skills.length === 0) lines.push('- 无');
  for (const item of skills) lines.push(lineOf(item));
  if (disabled.length > 0) {
    lines.push('', '**⛔ 未开启（' + disabled.length + '）**');
    for (const item of disabled) {
      const manual = item.modelInvocable === false ? '（仅手动可用）' : '';
      lines.push('- **' + item.name + '**' + manual + ' — ' + item.reason);
    }
  }
  lines.push('', visibility.tools?.includes('skill')
    ? '> 模型可通过 skill 工具加载已开启的非手动技能。'
    : '> 当前未确认 skill 工具可用，请用 /tools 核对。');
  return lines.join('\n');
}

/** /help 文本：由 COMMAND_CATALOG 生成，标注管理员命令并说明门控状态。 */
function buildHelpText(adminInfo) {
  const lines = ['**可用命令**'];
  for (const item of COMMAND_CATALOG) {
    lines.push('- ' + item.usage + '：' + item.description + (item.adminOnly ? '（管理员）' : ''));
  }
  lines.push('');
  if (!adminInfo.enforced) {
    lines.push('管理员门控未启用：所有通过访问控制的用户均可执行管理员命令。');
  } else if (!adminInfo.configured) {
    lines.push(NO_ADMINS + '。发送 /id 查看自己的 openid 与配置指引。');
  } else {
    lines.push('管理员门控已启用：带（管理员）的命令仅管理员可用'
      + (adminInfo.isAdmin ? '（你当前是管理员）。' : '；发送 /id 查看自己的 openid。'));
  }
  return lines.join('\n');
}

/** /daily 的日期参数哨兵：参数看不懂时返回它，让命令回提示而不是静默按今天生成。 */
export const INVALID_DAY = Symbol('invalid-day');

/**
 * 解析 /daily 的日期参数。
 * @param {string} raw 命令参数（可能为空）
 * @returns {string|null|symbol} YYYY-MM-DD；空参数返回 null（默认今天）；看不懂返回 INVALID_DAY
 */
export function parseDailyDay(raw) {
  const value = stripLeadingMentions(String(raw || ''))
    .replace(/(?:\s*<@!?[^<>\s]+>)+$/, '')
    .trimEnd();
  if (value === '') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const offsets = { 今天: 0, 昨天: 1, 前天: 2 };
  const offset = offsets[value];
  if (offset === undefined) return INVALID_DAY;
  // 先确定业务日，再做日历减法，避免进程时区和夏令时改变结果。
  const { year, month, day } = partsOf();
  return new Date(Date.UTC(year, month - 1, day - offset)).toISOString().slice(0, 10);
}

/**
 * 执行一条命令，返回要回复的 markdown 文本。
 * 抛错由调用方兜底成「命令执行失败」提示。
 */
export async function handleCommand({ name, ctx, scope, peerId, settings, manager, stats, adaptive, senderId, senderName, getVisibility, daily, botId = '', getMediaSender, replyDailyText, onReset, args = '' }) {
  const fromCtx = senderFromCtx(ctx);
  const effectiveSenderId = typeof senderId === 'string' ? senderId : fromCtx.senderId;
  const effectiveSenderName = typeof senderName === 'string' ? senderName : fromCtx.senderName;

  const permissions = ctx?.state?.origin?.permissions;
  const available = () => COMMAND_CATALOG.filter(item => permissions.action(commandActions[item.name]));
  switch (name) {
    case 'new':
    case 'reset':
    case 'clear': {
      const result = await manager.reset(scope, peerId);
      if (result?.ok === false) return '未能开启新会话，请联系管理员检查会话状态。';
      if (result?.ok && Number.isSafeInteger(result.epoch)) onReset?.(result.epoch);
      const resumable = result && typeof result.resumable === 'number' ? result.resumable : 0;
      return '🆕 已开启新会话，之前的上下文不再带入。'
        + (resumable > 0 ? '想回到上一个会话可发送 /resume。' : '');
    }
    case 'resume': {
      if (typeof manager.resumePrevious !== 'function') return '当前版本不支持 /resume。';
      const result = await manager.resumePrevious(scope, peerId);
      if (!result || result.ok !== true) {
        return '当前没有可通过 /resume 恢复的会话。';
      }
      const shortId = String(result.sessionId || '').slice(0, 8);
      return '⏪ 已恢复上一个会话（' + shortId + '…），下一条消息会继续之前的上下文。'
        + (result.remaining > 0 ? '还可继续恢复 ' + result.remaining + ' 个。' : '');
    }
    case 'stop': {
      const record = manager.getSessionRecord(scope, peerId);
      if (!record) return '当前没有进行中的对话。';
      try {
        record.agent.cancel({ kind: 'user' });
      } catch {
        /* 已经结束也视为成功 */
      }
      return '⏹️ 已停止当前生成。';
    }
    case 'tools': {
      const visibility = await resolveVisibility(getVisibility, scope + ':' + peerId, permissions);
      if (permissions) return buildToolsText({ ...visibility,
        tools: visibility.tools?.filter(name => permissions.tool(name)), disabledTools: [] });
      return buildToolsText(visibility);
    }
    case 'skills': {
      if (permissions && !permissions.tool('skill')) return '当前身份无权使用技能。';
      const visibility = await resolveVisibility(getVisibility, scope + ':' + peerId, permissions);
      return buildSkillsText(permissions ? { ...visibility, disabledSkills: [] } : visibility);
    }
    case 'daily': {
      // 手动生成群日报（发到当前会话，不走主动消息）：/daily、/daily 2026-11-20、/daily 昨天
      if (!daily || typeof daily.generateNow !== 'function') return '当前版本不支持群日报。';
      const wanted = parseDailyDay(args);
      if (wanted === INVALID_DAY) return '❌ 日期看不懂：用 /daily 2026-11-20 或 /daily 昨天、/daily 前天。';
      const peer = scope + ':' + peerId;
      let response;
      // 让同一把业务日锁覆盖被动图片和文本回复。外层只发送尚未发送的提示。
      const reply = async ({ imagePath, text }) => {
        if (ctx?.state?.origin?.current() === false) return { ok: false, error: 'stale-input' };
        if (imagePath && ctx?.replyTarget) {
          const media = getMediaSender?.();
          if (media?.sendImage) {
            try {
              const sent = await media.sendImage(ctx.replyTarget, { localPath: imagePath });
              if (imageDeliveryUnconfirmed(sent)) return { ok: false, deliveryUnknown: true };
              if (sent.ok !== false) {
                response = '📊 今日群日报已生成（见上图）。';
                return { ok: true };
              }
            } catch (err) {
              if (deliveryUnconfirmed(err)) return { ok: false, deliveryUnknown: true };
            }
          }
        }
        if (!replyDailyText) return { ok: false, error: 'no-reply-handler' };
        response = '';
        return replyDailyText(text);
      };
      const result = await daily.generateNow({
        botId, peer, ...(wanted ? { day: wanted } : {}), force: true, send: false,
        ...(ctx?.state?.origin ? { origin: ctx.state.origin } : {}),
        ...(replyDailyText ? { reply } : {}),
      });
      if (result?.reason === 'busy') return '该群这一天的日报正在处理中，请稍后查看。';
      if (result?.reason === 'delivery-unknown' || result?.deliveryUnknown) {
        return '日报可能已送达，请先核对群消息。本次不重复投递。';
      }
      if (!result?.ok) {
        const detail = result?.report?.error || result?.reason || '未知原因';
        return '❌ 群日报生成失败: ' + detail;
      }
      if (response !== undefined) return response;
      // 兼容只返回产物的旧服务和没有注入文本发送器的直接调用。
      const imagePath = result.imagePath || result.report?.imagePath;
      if (imagePath) {
        const sent = await reply({ imagePath, text: result.text || result.report?.text });
        if (deliveryUnconfirmed(sent)) return '日报图片可能已送达，请先查看群消息。为避免重复，本次不补发正文。';
        if (response !== undefined) return response;
      }
      return result.text || result.report?.text || '已生成群日报。';
    }
    case 'heal': {
      // 手动自愈：服务重启后 resume 的会话可能丢掉插件工具（实测 36 -> 7），
      // 自动自愈在每轮投递前兜底，这里提供立即生效的入口。
      if (!manager || typeof manager.healTools !== 'function') {
        return '当前版本不支持工具自愈。';
      }
      let result;
      try {
        result = await manager.healTools(scope, peerId);
      } catch (err) {
        return '❌ 工具重挂失败: ' + errText(err);
      }
      const tools = result && Array.isArray(result.tools) ? result.tools : [];
      const pluginTools = tools.filter((name) => /^(qqbot_|memory_|knowledge_|member_|chat_history_)/.test(String(name)));
      if (!result || result.ok !== true) {
        const reason = result && result.reason ? result.reason : '未知原因';
        return '❌ 工具重挂未完成: ' + reason;
      }
      const prefix = result.created === true ? '🆕 已新建会话并挂载工具' : '🔧 已重新挂载工具';
      return prefix + '（共 ' + tools.length + ' 个，其中插件工具 ' + pluginTools.length + ' 个）。'
        + (pluginTools.length === 0 ? '⚠️ 没检测到插件工具，请检查「工具与技能」页的能力/白名单设置。' : '')
        + (pluginTools.length > 0 ? '插件工具: ' + pluginTools.join(', ') : '');
    }
    case 'status':
      return buildStatusText({ scope, peerId, settings, manager, stats, adaptive });
    case 'model': {
      if (args.trim()) return '请直接发送 /model 查询当前模型。此命令不支持切换模型。';
      const record = manager.getSessionRecord?.(scope, peerId);
      const route = record ? currentRecordRoute(record) : normalizeRoute(manager.configuredModel?.(scope, peerId));
      if (!route) return record ? '当前会话未选择模型。' : '当前会话未加载，暂无可用的模型配置。';
      const title = record ? '当前会话模型' : '配置模型（会话未加载，恢复后以实际选择为准）';
      return title + '\n供应商：' + route.provider + '\n模型 ID：' + route.model;
    }
    case 'help':
      if (permissions) return ['**本会话可用命令**', ...available().map(item =>
        '- ' + item.usage + ' ' + item.description.replace('（管理员）',''))].join('\n');
      return buildHelpText(adminStatus(readSettingsSnapshot(settings).admin, effectiveSenderId));
    case 'id':
      if (permissions) return ['**你的身份**', '- openid ' + effectiveSenderId,
        '- 本会话可用命令 ' + available().map(item => '/' + item.name).join(' ')].join('\n');
      return buildIdText({
        senderId: effectiveSenderId,
        senderName: effectiveSenderName,
        adminInfo: adminStatus(readSettingsSnapshot(settings).admin, effectiveSenderId),
      });
    case 'ping': {
      const cost = Math.max(0, Date.now() - (ctx.receivedAt || Date.now()));
      return '🏓 pong（' + cost + 'ms）';
    }
    default:
      return '';
  }
}

/** 发送命令回复（bot 不可用/发送失败只 warn）。 */
async function sendCommandReply(ctx, text, getBot, logger, getSender, isCurrent = ctx.state?.origin?.current) {
  if (!text) return;
  try {
    if (isCurrent?.() === false) return { ok: false, code: 'STALE_INPUT' };
    const sender = typeof getSender === 'function' ? getSender() : undefined;
    if (sender && typeof sender.sendMarkdown === 'function') {
      const res = await sender.sendMarkdown(ctx.replyTarget, text, { isCurrent });
      if (!res || res.ok !== true) {
        logger.warn('命令回复发送失败（code=' + (res && res.code) + '）：' + (res && res.error));
      }
      return res;
    }
    const bot = typeof getBot === 'function' ? getBot() : undefined;
    if (bot && typeof bot.sendMarkdown === 'function') {
      await bot.sendMarkdown(ctx.replyTarget, text);
      return { ok: true };
    }
    return { ok: false, error: 'transport-not-ready' };
  } catch (err) {
    logger.warn('命令回复发送失败: ' + errText(err));
    return { ok: false, deliveryUnknown: true };
  }
}

/** 生成管理员拒绝提示（含自己的 openid 与配置指引）。 */
function buildAdminRejection({ senderId, catalogItem, adminInfo }) {
  return '⛔ 该命令仅管理员可用（' + catalogItem.usage + '）。\n'
    + (adminInfo.configured ? '' : NO_ADMINS + '。\n')
    + '你的 openid：' + (senderId || '（未提供）') + '。\n'
    + ADMIN_SETTINGS_GUIDE
    + '（发送 /id 可随时查看自己的 openid）。';
}

/**
 * 创建命令中间件。命中已知命令 -> 回复并 stop；未知 /xxx 放行。
 * 管理员命令（catalog.adminOnly）在门控生效且当前用户非管理员时直接拒绝（不执行）。
 * @param {object} args
 * @param {object} args.settings settings-store
 * @param {object} args.manager SessionManager
 * @param {object} args.logger 日志对象
 * @param {object} args.stats 统计对象
 * @param {Function} args.getBot 返回当前 QQBot 实例（bot 可能被重启替换）
 * @param {object} [args.adaptive] AdaptiveScheduler（/status 展示缓冲批次数）
 */
/**
 * 去掉消息开头的 @ 提及标记。
 *
 * 为什么需要：SDK 的 contentSanitizer 只剥 **纯数字** 的 mention（<@!?\d+>），
 * 而新版 QQ 群下发的 mention 用 openid（字母数字混合，形如 <@!5F23DAE1...>），
 * 结果 content 变成 "<@!xxx> /new"，trim() 后不以 / 开头 → 所有 / 指令失效。
 * 这里做插件侧兜底：剥掉任何形态的 mention 前缀再判断命令。
 * @param {string} raw
 * @returns {string}
 */
export function stripLeadingMentions(raw) {
  let text = typeof raw === 'string' ? raw : '';
  // 反复剥：可能同时 @ 了多个人；兼容 <@id>、<@!id>、<@openid> 与 qqbot 的 <@!id,name=...> 形态
  for (let i = 0; i < 8; i += 1) {
    const next = text.replace(/^\s*<@!?[^>\s]+>\s*/, '');
    if (next === text) break;
    text = next;
  }
  return text.trim();
}

const LEADING_MENTION_RE = /^\s*<@!?[^>\s]+>/;

export function createCommandMiddleware({ imageRequests, getImageDraft, settings, manager, logger, stats, getBot, adaptive, getSender, getMediaSender, getVisibility, daily, botId = '' } = {}) {
  return async function commandMiddleware(ctx, next) {
    const msg = ctx.message || {};
    const rawContent = typeof msg.content === 'string' ? msg.content : '';
    const text = stripLeadingMentions(rawContent);
    const isGroup = msg.kind === 'group' || msg.kind === 'guild';
    const mentionState = ctx.state?.mention;
    // 多机器人同群场景：如果群消息开头显式 @ 了别人（且本机器人未被 @），
    // 绝不能抢答另一个机器人的绘图确认按钮（确认生图/取消生图/修改需求）或 /命令。
    const mentionedOtherOnly = isGroup
      && mentionState != null
      && mentionState.wasMentioned !== true
      && LEADING_MENTION_RE.test(rawContent);
    const decision = imageRequests && /^(确认|取消)生图\s*([0-9]{6})$/.exec(text);
    const revision = imageRequests && /^修改需求\s*([0-9]{6})(?![0-9])\s*([\s\S]*)$/.exec(text);
    const { peerKey } = peerInfo(msg);
    if (decision || revision) {
      const targetCode = decision?.[2] ?? revision?.[1];
      if (isGroup && mentionState != null && mentionState.wasMentioned !== true) {
        const ownsCode = typeof imageRequests?.knowsCode === 'function'
          ? imageRequests.knowsCode(targetCode)
          : !mentionedOtherOnly;
        if (!ownsCode) {
          return ctx.stop('image-decision:other-bot');
        }
      }
    }
    if (msg.quoteConflict && revision) {
      await sendCommandReply(ctx, '引用来源不明确，请重新引用目标消息或直接附图。', getBot, logger, getSender);
      return ctx.stop('image-decision');
    }
    const quote = msg.refMsgIdx || ctx.state?.quote?.refKey;
    const replyCode = quote && !decision && !text.startsWith('/') &&
      imageRequests?.quotedCode?.(peerKey, msg.senderId, quote, ctx.state?.quote?.rawContent);
    // 手机只能引用一条消息。发出空的修改指令后，允许本人单独引用目标图片。
    const followup = quote && !decision && !revision && !replyCode && !text.startsWith('/') &&
      (msg.kind === 'c2c' || ctx.state?.mention?.wasMentioned) &&
      imageRequests?.awaitingQuote?.(peerKey, msg.senderId, quote,
        ctx.state?.quote?.source === 'none' ||
        replacementFiles(ctx).some(file => file.source === '引用') ||
        /^\[(?:图片|表情|动画表情)\]$/.test(ctx.state?.quote?.rawContent?.trim()));
    // 按钮只提供草稿归属。主会话判断是否改稿，也允许本人直接说要求。
    // 空按钮、仅附图的追问及旧宿主仍用下方兼容入口。
    const request = (revision?.[2] ?? text).trim();
    if (!mentionedOtherOnly && !msg.quoteConflict && getImageDraft && !decision && request && !text.startsWith('/')) {
      const draft = getImageDraft(peerKey, msg.senderId, revision?.[1] ?? replyCode ?? followup);
      if (draft) {
        ctx.state.imageDraft = { ...draft, reply: !!replyCode };
        if (revision) msg.content = request;
        // 拼版和面板属于同一草稿，引用预览不能充当新素材。
        if (replyCode) ctx.state.quote = undefined;
        return next();
      }
    }
    if (decision || revision || replyCode || followup) {
      const code = decision?.[2] ?? revision?.[1] ?? (replyCode || followup);
      let reply;
      try {
        reply = await imageRequests.decide({ peer: peerKey, senderId: msg.senderId, code,
          revision: decision ? undefined : revision?.[2] ?? text,
          files: decision ? [] : replacementFiles(ctx, !!replyCode), quote: replyCode ? undefined : quote,
          allowQuoteRecovery: !msg.quoteOtherAuthor || ctx.state?.quote?.imageSource === 'generated',
          cancel: decision?.[1] === '取消', target: ctx.replyTarget, signal: ctx.signal, origin:ctx.state?.origin });
      } catch { reply = '未能完成绘图，请核对当前设置和消息记录。'; }
      if (reply?.keyboard) {
        let sent;
        try {
          sent = await getSender?.()?.sendMarkdown(ctx.replyTarget, reply.text, { panel: reply, isCurrent: ctx.state?.origin?.current });
        } catch { logger?.warn?.('修改后的绘图确认消息发送失败'); }
        if (!sent?.ok) reply.revoke();
      } else if (reply) {
        const sent = await sendCommandReply(ctx, reply, getBot, logger, getSender);
        if (!decision && sent?.ok) imageRequests.rememberClarification?.(peerKey, msg.senderId, code, sent.result, reply);
      }
      ctx.stop('image-decision');
      return;
    }
    if (!text.startsWith('/')) return next();
    if (mentionedOtherOnly) return ctx.stop('command:other-bot');

    const match = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) return next();
    const name = match[1].toLowerCase();
    const catalogItem = CATALOG_BY_NAME.get(name);
    if (!catalogItem) return next(); // 未知命令当普通消息
    if (!KNOWN_COMMANDS.has(name)) return next();

    const { scope, peerId } = peerInfo(msg);
    const senderId = typeof msg.senderId === 'string' ? msg.senderId : '';
    const senderName = typeof msg.senderName === 'string' ? msg.senderName : '';

    const permissions = ctx.state?.origin?.permissions;
    if (permissions && !permissions.action(commandActions[name])) {
      await sendCommandReply(ctx, name === 'resume' ? '当前版本暂不支持 /resume。' : '本会话未授权你执行 /' + name + '。', getBot, logger, getSender);
      return ctx.stop('command:' + name);
    }
    if (!permissions && catalogItem.adminOnly) {
      const adminInfo = adminStatus(readSettingsSnapshot(settings).admin, senderId);
      if (!adminInfo.allowed) {
        logger.debug('管理员命令被拒绝: ' + name + ' sender=' + (senderId || '(unknown)'));
        await sendCommandReply(ctx, buildAdminRejection({ senderId, catalogItem, adminInfo }), getBot, logger, getSender);
        ctx.stop('command:' + name);
        return;
      }
    }

    let replyText = '';
    let isCurrent = ctx.state?.origin?.current;
    try {
      replyText = await handleCommand({
        name,
        ctx,
        scope,
        peerId,
        settings,
        manager,
        stats,
        adaptive,
        senderId,
        senderName,
        getVisibility,
        daily,
        botId,
        getMediaSender,
        replyDailyText: text => sendCommandReply(ctx, text, getBot, logger, getSender),
        onReset(epoch) { isCurrent = ctx.state?.origin?.resetReceipt(epoch); },
        args: match[2] || '',
      });
    } catch (err) {
      logger.error('命令 /' + name + ' 执行失败: ' + errText(err));
      replyText = '⚠️ 命令执行失败，请稍后重试。';
    }
    await sendCommandReply(ctx, replyText, getBot, logger, getSender, isCurrent);

    // 命令也是 DESIGN 里的「强制触发」之一：清空该群 adaptive 缓冲并进入冷却
    if (adaptive && typeof adaptive.noteForcedTrigger === 'function' && scope === 'group') {
      try {
        adaptive.noteForcedTrigger('group:' + peerId);
      } catch (err) {
        logger.warn('adaptive noteForcedTrigger 失败: ' + errText(err));
      }
    }
    // 命令必须在频率门控之前短路，不进入 agent
    ctx.stop('command:' + name);
  };
}
