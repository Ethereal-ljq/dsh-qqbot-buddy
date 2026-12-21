/**
 * tools/enable —— 元工具 qqbot_enable：点亮「被动工具」。
 *
 * 为什么需要：被动工具默认不声明（零 schema 成本），模型就看不见它们。
 * 路由（lib/tools/activation.js 的关键词匹配）能覆盖大部分情况，漏判时由模型自己
 * 用本工具按「能力组」或「工具名」点亮，下一个 step 即可调用。
 *
 * 它自己必须常驻（档位 active），否则就成了"要开锁先得有钥匙"。
 */
import {
  ACTIVATION_GROUPS, FEATURE_CAPABILITIES, LEGACY_GROUP_ALIASES,
  groupOfTool, isToolAllowed, tierOf, toolPolicyDecision, toolsOfGroup, toolUsageOf,
} from './catalog.js';
import { TOOL_ALIASES } from './aliases.js';
import { capabilityEnabled, groupAvailable, stageActivation } from './activation.js';
import { groupLabels, usageLinesForGroups } from './index-guide.js';

/** 工具名。 */
export const ENABLE_TOOL_NAME = 'qqbot_enable';

const DESCRIPTION = 'Load one on-demand capability for the rest of this session when the user clearly needs it '
  + 'but the matching tools are not loaded yet (they are listed in the tool index without full schemas, to save context). '
  + 'Pass a capability id (imagegen, image_edit, voice, card, vision, avatar, workspace_read, workspace_write, shell, jobs, knowledge_write) '
  + 'or a specific tool name (including cold-tier tools such as job_kill, apply_patch). '
  + 'On success the result lists the tools and their exact arguments; '
  + 'they become callable on your next step. Do not call this for tools that are already loaded.';

/** 组 id → 空格分隔的工具名（给模型看）。 */
function groupToolNames(groupId) {
  return toolsOfGroup(groupId);
}

/**
 * 构造元工具定义。
 * @param {object} deps
 * @param {object} deps.manager 会话适配器（findByAgent）
 * @param {() => object} [deps.getSettings]
 * @param {(agent: object) => Set<string>} [deps.knownTools] 当前 agent 已知工具名（含可按需挂载的宿主模块）
 * @param {(agent: object, signal?: AbortSignal) => Promise<Set<string>|null>} [deps.visibleTools] 激活后下一步实际可调用的工具名
 * @param {(agent: object) => Promise<void>} [deps.onActivated] 点亮后挂载宿主插件并刷新限制
 * @param {object} [deps.logger]
 * @returns {object} 工具定义
 */
export function createEnableTool({
  manager, runtime, getSettings, knownTools, visibleTools, onActivated, logger,
} = {}) {
  const log = logger || console;
  return {
    name: ENABLE_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        capability: {
          type: 'string',
          description: 'On-demand capability id (imagegen, image_edit, voice, card, vision, avatar, workspace_read, workspace_write, shell, jobs, knowledge_write) '
            + 'or a specific tool name.',
        },
        tools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional additional tool names to enable.',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          groups: { type: 'array', items: { type: 'string' } },
          tools: { type: 'array', items: { type: 'string' } },
          retryable: { type: 'boolean' },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: typeof value?.message === 'string' ? value.message : '已处理' }],
    },
    async execute(args, exec) {
      const runCtx = args && typeof args === 'object' ? args : {};
      const agent = exec && exec.agent !== undefined ? exec.agent : undefined;
      const record = manager && typeof manager.findByAgent === 'function' ? manager.findByAgent(agent) : null;
      if (!record || typeof record.peer !== 'string') {
        throw new Error('qqbot_enable: 找不到当前 QQ 会话');
      }
      const settings = typeof getSettings === 'function' ? (getSettings() || {}) : {};
      const known = typeof knownTools === 'function' ? knownTools(agent) : null;

      const wantedGroups = new Set();
      const wantedTools = new Set();
      const pushArg = (value) => {
        const raw = typeof value === 'string' ? value.trim() : '';
        if (raw === '') return;
        const name = Object.hasOwn(TOOL_ALIASES, raw) ? TOOL_ALIASES[raw] : raw;
        if (Object.hasOwn(ACTIVATION_GROUPS, name)) { wantedGroups.add(name); return; }
        if (Object.hasOwn(LEGACY_GROUP_ALIASES, name)) {
          for (const mapped of LEGACY_GROUP_ALIASES[name]) wantedGroups.add(mapped);
          return;
        }
        wantedTools.add(name);
      };
      pushArg(runCtx.capability);
      if (Array.isArray(runCtx.tools)) for (const item of runCtx.tools) pushArg(item);

      const namedGroups = new Map();
      const accepted = [];
      const rejected = [];
      const deniedTools = [];
      for (const name of wantedTools) {
        if (known !== null && !known.has(name)) { rejected.push(name); continue; }
        if (!isToolAllowed({ settings, name })) { deniedTools.push(name); continue; }
        // 冷备档工具（cold）只能按点名工具激活，不归入整组激活
        if (tierOf(name, settings) === 'cold') {
          accepted.push(name);
          continue;
        }
        const group = groupOfTool(name);
        if (group === undefined) {
          accepted.push(name);
        } else {
          if (!namedGroups.has(group)) namedGroups.set(group, []);
          namedGroups.get(group).push(name);
        }
      }

      const enabledGroups = [];
      const rejectedGroups = [];
      for (const id of new Set([...wantedGroups, ...namedGroups.keys()])) {
        const group = ACTIVATION_GROUPS[id];
        // 策略判定统一走 groupAvailable：白名单显式放行可以越过能力开关（isToolAllowed 第 2 条）。
        // 只查能力开关会误报「能力未开启」，而工具页那边显示的是「索引中」，模型和用户看到两种说法。
        if (!groupAvailable({ settings, groupId: id })) {
          const capability = group.capability;
          const featureMeta = capability && Object.prototype.hasOwnProperty.call(FEATURE_CAPABILITIES, capability)
            ? FEATURE_CAPABILITIES[capability]
            : null;
          let reason;
          if (featureMeta && !capabilityEnabled(settings, capability)) {
            reason = '功能「' + featureMeta.label + '」未启用（请在配置档对应分节开启）';
          } else if (capability === 'shell' && !capabilityEnabled(settings, capability)) {
            reason = '能力「shell」未开启（白名单不可越权放行高危终端工具）';
          } else if (capability && !capabilityEnabled(settings, capability)) {
            reason = '能力「' + capability + '」未开启，且白名单没有单独放行这组工具';
          } else {
            const firstTool = Array.isArray(group.tools) && group.tools.length > 0 ? group.tools[0] : '';
            const sample = firstTool ? toolPolicyDecision({ settings, name: firstTool }) : null;
            reason = sample && !sample.allowed && sample.reason ? sample.reason : '工具策略没有放行这组工具';
          }
          rejectedGroups.push({ id, reason });
          continue;
        }
        const names = groupToolNames(id).filter((name) => isToolAllowed({ settings, name }) && tierOf(name, settings) !== 'cold');
        if (names.length === 0) {
          rejectedGroups.push({ id, reason: '组内工具均处于冷备档，请直接点名工具名开启' });
          continue;
        }
        if (known !== null && !names.some((name) => known.has(name))) {
          rejectedGroups.push({ id, reason: '本机没有装载这组工具（插件未安装或未启用）' });
          continue;
        }
        enabledGroups.push({ id, names });
      }

      if (enabledGroups.length === 0 && accepted.length === 0) {
        const reasons = rejectedGroups.map((item) => (ACTIVATION_GROUPS[item.id]?.label || item.id) + '：' + item.reason);
        if (deniedTools.length > 0) reasons.push(deniedTools.join('、') + '：工具策略未放行');
        let message;
        if (reasons.length > 0) {
          message = '没有开启任何能力。' + reasons.join('；')
            + '。不要臆造工具名，也不要说已开启；需要这个能力就如实告诉用户现在不可用。';
        } else if (rejected.length > 0) {
          message = '没有可开启的工具：' + rejected.join('、') + ' 不在当前工具清单里。';
        } else {
          message = '没有指定要开启的能力。可用组：' + Object.keys(ACTIVATION_GROUPS).join('、') + '。';
        }
        return { ok: false, groups: [], tools: [], message };
      }

      const refresh = async () => {
        try {
          await onActivated?.(agent);
          return true;
        } catch (err) {
          log.warn?.('qqbot_enable: 刷新宿主工具限制失败: ' + (err && err.message));
          return false;
        }
      };
      const finish = stageActivation(runtime, record.peer, {
        groups: enabledGroups.map((item) => item.id), tools: accepted,
      });
      const refreshed = await refresh();
      let afterVisible = null;
      let verified = refreshed && typeof visibleTools !== 'function';
      if (typeof visibleTools === 'function') {
        try {
          afterVisible = await visibleTools(agent, exec?.signal);
          verified = afterVisible instanceof Set;
        } catch (err) {
          log.warn?.('qqbot_enable: 核验工具准入失败: ' + (err && err.message));
        }
      }
      if (!verified) {
        finish();
        await refresh();
        return { ok: false, groups: [], tools: [], retryable: true, message: '暂时无法确认工具能否调用，请稍后重试。' };
      }

      const isVisible = (name) => afterVisible === null ? (known === null || known.has(name)) : afterVisible.has(name);
      const finalGroups = [];
      const committedGroups = [];
      const committedTools = [];
      const unavailable = new Set();
      for (const { id, names } of enabledGroups) {
        const named = namedGroups.get(id) || [];
        const liveNames = names.filter(isVisible);
        for (const name of wantedGroups.has(id) ? names : named) {
          if (!isVisible(name)) unavailable.add(name);
        }
        if ((wantedGroups.has(id) && liveNames.length > 0) || named.some(isVisible)) {
          finalGroups.push({ id, names: liveNames });
          if (afterVisible === null || liveNames.length === names.length) committedGroups.push(id);
          else committedTools.push(...liveNames);
        } else {
          rejectedGroups.push({ id, reason: '请求的工具未生效' });
        }
      }
      const finalAccepted = accepted.filter(isVisible);
      for (const name of accepted) if (!isVisible(name)) unavailable.add(name);
      const groupIds = finalGroups.map((item) => item.id);
      finish({ groups: committedGroups, tools: committedTools.concat(finalAccepted) });
      if (committedGroups.length !== enabledGroups.length || finalAccepted.length !== accepted.length) await refresh();

      const ok = groupIds.length !== 0 || finalAccepted.length !== 0;
      // 用法卡：把「下个 step 才出现在请求里」的 schema 压成一行签名，避免模型靠猜参数再失败一次
      const usageNames = [...new Set(finalGroups.flatMap((item) => item.names).concat(finalAccepted))];
      const usage = usageLinesForGroups(groupIds, { names: usageNames });
      const seenUsage = new Set(usage.map((line) => line.split('(')[0].replace(/^- /, '').trim()));
      for (const name of finalAccepted) {
        if (seenUsage.has(name)) continue;
        const card = toolUsageOf(name);
        if (card !== '') {
          usage.push('- ' + card);
          seenUsage.add(name);
        }
      }
      const parts = [];
      if (groupIds.length > 0) parts.push('已开启：' + groupLabels(groupIds).join('、'));
      if (finalAccepted.length > 0) parts.push('已点名工具：' + finalAccepted.join('、'));
      let message = ok ? parts.join('；') + '。已开启的工具下一步可直接调用。' : '没有开启任何能力。';
      if (usage.length > 0) message += '\n' + usage.join('\n');
      const notes = [];
      if (rejectedGroups.length > 0) {
        notes.push('未开启：' + rejectedGroups
          .map((item) => (ACTIVATION_GROUPS[item.id]?.label || item.id) + '（' + item.reason + '）')
          .join('；'));
      }
      if (deniedTools.length > 0) notes.push('策略未放行：' + deniedTools.join('、'));
      if (unavailable.size > 0) notes.push('动态装载未生效：' + [...unavailable].join('、'));
      if (rejected.length > 0) notes.push('忽略不存在的工具：' + rejected.join('、'));
      if (notes.length > 0) message += '\n' + notes.join('；') + '。';
      if (ok) log.info?.('qqbot_enable: ' + message.replace(/\n/g, ' | '));
      else log.warn?.('qqbot_enable: ' + message.replace(/\n/g, ' | '));
      return {
        ok,
        groups: groupIds,
        tools: finalAccepted,
        message,
      };
    },
  };
}

/**
 * 包装成工厂返回数组（与其它 create*Tools 一致）。
 * @param {object} deps 见 createEnableTool
 * @returns {object[]}
 */
export function createEnableTools(deps = {}) {
  try {
    return [createEnableTool(deps)];
  } catch (err) {
    deps.logger?.warn?.('qqbot_enable 工具定义构造失败: ' + (err && err.message));
    return [];
  }
}

export default createEnableTools;
