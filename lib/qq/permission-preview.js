// 兼容模式的静态判断。调用者提供只读配置，不触碰 Agent、供应商或实际资源。
import { adminStatus, COMMAND_CATALOG } from './commands.js';
import { authorize, authorizeTool, commandActions, principal } from '../core/permissions.js';
import { policyOf } from '../core/policy-store.js';
import { imageReady } from '../core/imagegen.js';
import { PLUGIN_TOOL_NAMES, resolveCapabilities, tierOf, toolPolicyDecision } from '../tools/catalog.js';

const tools = [...new Set([...PLUGIN_TOOL_NAMES, 'read', 'write', 'edit', 'bash', 'pwsh', 'skill',
  'web_search', 'web_fetch', 'session_send_message', 'schedule_create', 'schedule_list', 'run_code'])];

export function legacyActions({ settings, kind, sender, extraTool, relation, catalog = tools }) {
  const admin = adminStatus(settings.admin, sender);
  const scope = policyOf(settings);
  const subject = scope && principal(scope,sender);
  const capabilities = resolveCapabilities(settings);
  const rules = [];
  function add(name, status, code, reason, source, tier) {
    rules.push({ name, status, code, reason, source, tier });
  }
  const command = (name, restricted) => {
    const source = restricted ? 'bot' : 'public';
    let permission;
    if (scope) {
      permission = authorize(scope, name === '互动清空' ? 'session.reset' : commandActions[name.slice(1)], { subject });
      if (!permission.allowed) return add(name, permission.code === 'sender' ? 'unknown' :
        permission.code === 'unsupported' ? 'unavailable' : 'denied', permission.code, permission.reason, permission.source);
    }
    if (!scope && restricted && admin.enabled && admin.configured && !sender)
      return add(name, 'unknown', 'sender_required', '选择群内成员或输入 OpenID 后核对名单', source);
    if (!scope && restricted && !admin.allowed)
      return add(name, 'denied', admin.configured ? 'admin_required' : 'admin_empty',
        admin.configured ? '未命中此机器人的管理员名单' : '管理员名单为空，门控已开启', source);
    if (name === '/resume') return add(name, 'unavailable', 'unsupported', '当前版本没有可恢复的会话栈', source);
    if (name === '/daily') return add(name, 'pending', 'report_conditions',
      '需核实业务日、流水及送达状态。被动回复' + (relation ? '，新生成还可能写回关系' : ''), permission?.source ?? source);
    if (name === '互动清空' && !sender)
      return add(name, 'unknown', 'sender_required', '互动清空必须有可核验的发起人', source);
    if (name === '互动清空' && settings.interaction?.resetOnClearSession === false)
      return add(name, 'unavailable', 'interaction_disabled', '互动清空开关已关闭', source);
    if (permission) return add(name, 'allowed', permission.code, permission.reason, permission.source);
    add(name, 'allowed', !restricted ? 'public' : admin.enabled ? 'admin_match' : 'admin_open',
      !restricted ? '已准入成员可查询' : admin.enabled ? '命中机器人管理员名单' : '管理员门控已关闭', source);
  };
  for (const item of COMMAND_CATALOG) {
    if (kind === 'c2c' && item.name === 'daily') continue;
    command('/' + item.name, item.adminOnly);
  }
  command('互动清空', true);
  for (const name of new Set(extraTool ? [extraTool, ...catalog] : catalog)) {
    if (kind === 'c2c' && ['qqbot_get_avatar', 'qqbot_view_avatar'].includes(name)) continue;
    const tier = name === 'qqbot_enable' ? 'active' : tierOf(name, settings);
    const permission = scope && authorizeTool(scope,name,subject);
    if (permission) {
      if (!permission.allowed) {
        add(name, permission.code === 'sender' ? 'unknown' : 'denied', permission.code, permission.reason, permission.source, tier);
        continue;
      }
    }
    const decide = (status, code, reason) => add(name, status, code, reason, permission?.source ?? 'profile', tier);
    const rule = toolPolicyDecision({ settings, name });
    if (name === 'run_code') decide('denied', 'native_only', 'QQ 会话固定使用 Native 执行器');
    else if (name === 'qqbot_enable' && rule.code !== 'denied')
      decide('pending', 'activation', '只能激活已获授权的工具，不能提升权限');
    else if (rule.code === 'capability_disabled' && ['qqbot_generate_image', 'qqbot_edit_image'].includes(name)
      && settings.imagegen.source === 'native' && capabilities[rule.capability] && !imageReady(settings.imagegen)) {
      decide('unavailable', 'image_service_missing', '原生能力已开启，服务配置未就绪。工具名单和发送条件仍需核验');
    } else if (!rule.allowed) decide('denied', rule.code, rule.reason);
    else if (/^qqbot_(generate_image|edit_image|send_image_card|get_avatar)$/.test(name)) {
      if (!settings.reply.enabled) decide('unavailable', 'reply_disabled', '自动回复已暂停，无法准备绘图草稿');
      else decide('pending', 'image_confirmation', subject?.imageLimited
        ? '绘图受每日额度限制，确认时按整批张数核验剩余额度、素材和发送条件'
        : '仍需核验本人、素材归属、草稿、确认及发送条件');
    } else {
      const conditions = {
        session_send_message: '仍需核对目标会话 ID 是否在允许范围内',
        schedule_create: '仅限当前会话 this_session',
        skill: '仍需核对技能名单和宿主装载状态',
        qqbot_view_avatar: '仍需核对发言人、同群证据和头像用途',
        qqbot_describe_image: '限本轮可用的图片编号，仍需核对来源和时限',
      };
      decide('pending', 'runtime_check', conditions[name] || '静态规则通过，仍需核对装载、回合、参数与资源范围');
    }
  }
  return rules;
}
