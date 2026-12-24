/**
 * host/agent —— 机器人宿主：Bot → peer 会话的创建/恢复/投递/回收。
 *
 * 与 v1 的关键差异：
 *  - 每个 bot 有独立 agent cwd（meta.cwd 播种 + workingDirectory.set 兜底），不再共用一个目录；
 *  - prompt 走声明式契约（host/prompt.js），不再 hook assemble；
 *  - 工具策略走 tools.restrict（host/tools.js）；
 *  - 传输层与业务解耦：QQ 网关通过 registerTransport() 注入，host 不 import qq/。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { SessionId } from '@deepseek-ai/dsh-session';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { projectToolSchema } from '@deepseek-ai/dsh-tools';
import * as pipelineApi from '@deepseek-ai/dsh-tools/pipeline';

import { getService, requireService, errText } from './services.js';
import { findImConnectorConflict } from './im-connector.js';
import { continueImageSession } from './image-continuation.js';
import { resolveModelRoute } from './llm.js';
import { installSessionCare, maintaining, sessionCare } from './session-care.js';
import { createPromptComposer, toolsGuideFor } from './prompt.js';
import { EXECUTOR_REF, createPolicyRoot, mountPresetGuidance, hasRootRegistry, readToolView } from './tool-registry.js';
import { applyToolPolicy } from './tools.js';
import { activeMountPlan } from './tool-mounts.js';
import { assertPeerDirectory, checkWorkspacePathGuard, WORKSPACE_GUARDED_TOOLS } from './workspace-guard.js';
import { activationOf, addActivation, clearActivation, isToolActive, matchGroups } from '../tools/activation.js';
import { ensurePreset, isOwnPreset } from './presets.js';
import { recallForPeer } from './recall.js';
import { createConversationsStore } from '../core/conversations/store.js';
import { filterSkillsBySettings, registerAgentSkillScope } from './skills.js';
import {
  CAPABILITY_TOOLS, PLUGIN_TOOL_NAMES, capabilityOfTool, isPluginToolEnabled, isToolAllowed,
  relatedToolNames, resolveCapabilities, tierOf, toolPolicyDecision,
} from '../tools/catalog.js';
import { prepareUserInput } from '../core/user-input.js';
import { hasImageSource, referenceChoices } from '../core/imagegen.js';
import { resolveReferenceTokens } from '../core/bot-references.js';
import { createReplyRoutes } from '../core/reply-routes.js';
import { parsePeer } from '../core/peer.js';

/** 某个已知工具为什么不在可见集里（/tools 未开启列表用，与控制台共用 toolPolicyDecision）。 */
function toolDisabledReason(settings, name) {
  const decision = toolPolicyDecision({ settings, name });
  if (!decision.allowed && decision.reason) return decision.reason;
  return '按需档：待触发词或 qqbot_enable 唤醒';
}

/** 字符串归一（召回 query / senderId 入参容错）。 */
const strOf = (value) => (typeof value === 'string' ? value.trim() : '');

function modelConfig(model) {
  return { provider: strOf(model?.provider), model: strOf(model?.model), reasoningEffort: strOf(model?.reasoningEffort) };
}

function sameSelection(a, b) {
  return a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort;
}

/** 同 bot + peer + epoch 映射同一个 DSH 会话。/new 轮换 epoch，旧日志保留。 */
export function sessionIdFor(botId, peer, epoch = 0) {
  const digest = crypto.createHash('sha1').update(botId + '|' + peer + '|' + Number(epoch || 0)).digest('hex').slice(0, 16);
  return SessionId('qqbot-' + digest);
}

/** bot 工作目录（必须在 DSH workspace 内）。 */
export function botCwdOf(workspaceRoot, botId) {
  return path.join(path.resolve(workspaceRoot), 'bots', botId);
}

function ensureDir(dir, logger) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  } catch (err) {
    logger?.warn?.('创建 bot 目录失败 ' + dir + ': ' + errText(err));
  }
}

/**
 * agent 上「插件作用域工具已挂载」的标记。
 *
 * 为什么需要：实测发现重启后部分被 resume 的会话会丢掉全部插件工具（36 -> 7），
 * 只剩其它 bundle 自己的工具，模型于是说「这轮没挂工具」。
 * 这里加一个自愈：setup 成功挂载后打标记；每轮投递前检查，缺了就补挂一次。
 */
const TOOLS_MOUNTED = Symbol.for('qqbot-buddy.toolsMounted');
/** 该 agent 最近一次完成插件工具同步时的策略指纹（配置档工具变动时触发幂等补挂，无需重开会话）。 */
const TOOLS_FINGERPRINT = Symbol.for('qqbot-buddy.toolsFingerprint');
const REGISTERED_PLUGIN_TOOLS = Symbol.for('qqbot-buddy.registeredPluginTools');

function toolPolicyFingerprint(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  return JSON.stringify({
    tools: s.tools || null,
    voice: s.voice?.enabled === true,
    memory: s.memory?.enabled !== false,
    kb: s.kb?.enabled !== false,
    members: s.members?.enabled !== false,
    stickers: s.stickers?.enabled !== false,
    imagegen: s.imagegen?.source || 'external',
  });
}

/** agent 上「已挂载的宿主工具插件」集合（随 agent 生命周期重建，不能按 peer 缓存）。 */
const MOUNTED_MODULES = Symbol.for('qqbot-buddy.mountedModules');
/** 该 agent 的宿主工具插件由 preset 装配（自愈时不重复动态挂载）。 */
const PRESET_OWN = Symbol.for('qqbot-buddy.presetOwn');
/** agent 上已安装的 QQ 执行守卫引用（支持复用/重载时热切换绑定，不重复叠挂）。 */
const GUARD_REF = Symbol.for('qqbot-buddy.guardRef');
/** agent 上是否已挂载 QQ prompt 契约（复用已打开会话时不重复挂载）。 */
const PROMPT_MOUNTED = Symbol.for('qqbot-buddy.promptMounted');
/** agent 上已完成并确认 QQ 工具策略/守卫安装的回执（投递前核验）。 */
const POLICY_VERIFIED = Symbol.for('qqbot-buddy.policyVerified');

// RC.1 的工具结果仅通过 info 携带结构化身份。诊断不得解析模型可见的错误正文。
function guardDenial(code, reason) {
  return { reason, info: { name: 'BuddyToolGuardError', code: 'BUDDY_' + code } };
}

/** 统一的执行守卫判定（读配置失败一律 fail-closed 拒绝；QQ 会话固定 Native，一律禁用 PTC run_code；并对文件工具施加工作区路径围栏）。 */
function evaluateToolGuard(exec, readSettings, logger, resolveCwd, routes) {
  const name = exec && typeof exec.name === 'string' ? exec.name : '';
  if (name === '') return undefined;
  let settingsNow;
  try {
    settingsNow = readSettings();
  } catch (err) {
    logger?.warn?.('工具执行守卫读取配置失败，已拒绝执行 ' + name + ': ' + errText(err));
    return guardDenial('CONFIG', '无法读取当前工具配置，已拒绝执行');
  }
  if (routes?.hasAuthority?.(true) && !routes.permits(name, exec.arguments, true))
    return guardDenial('ACTION_DENIED', '当前回合没有此动作的有效授权');
  if (name === 'run_code') {
    return guardDenial('NATIVE_ONLY', 'QQ 会话仅支持 Native 工具模式，已禁用 PTC 代码执行入口 run_code');
  }
  if (name === 'qqbot_enable') {
    const deny = Array.isArray(settingsNow?.tools?.deny) ? settingsNow.tools.deny : [];
    return relatedToolNames(name).some((item) => deny.includes(item))
      ? guardDenial('DENIED', '被黑名单屏蔽')
      : undefined;
  }
  const decision = toolPolicyDecision({ settings: settingsNow, name });
  if (!decision.allowed) {
    return guardDenial(decision.code.toUpperCase(), decision.reason || ('工具策略未放行: ' + name));
  }
  const args = exec.arguments;
  if (name === 'skill' && !filterSkillsBySettings(settingsNow, [{ name: args?.name }]).length) {
    return guardDenial('SKILL', '不在技能白名单');
  }
  if (name === 'session_send_message') {
    const target = args?.session_id;
    if (typeof target !== 'string' || !target.trim() || !settingsNow.tools.sessionTargets.includes(target)) {
      return guardDenial('SESSION_TARGET', '目标会话未获转发授权');
    }
  }
  if (name === 'schedule_create' && args?.target !== 'this_session') {
    return guardDenial('SCHEDULE_TARGET', 'QQ 会话只能为当前会话创建定时任务');
  }
  // DSH 也能通过参数或工具名前缀指定远端，不能只在 change_host 时检查。
  if (exec.host != null) {
    if (!isToolAllowed({ settings: settingsNow, name: 'change_host' })) {
      return guardDenial('REMOTE', '未授权使用其他执行主机');
    }
    if (settingsNow.workspace?.scope !== 'unrestricted') {
      return guardDenial('WORKSPACE', '当前工作区范围不允许远程执行');
    }
  }
  if (WORKSPACE_GUARDED_TOOLS.has(name)) {
    try {
      const denial = checkWorkspacePathGuard({ name, args, host: exec.host, settings: settingsNow, ...resolveCwd(settingsNow) });
      return denial ? guardDenial('WORKSPACE', denial.reason) : undefined;
    } catch {
      return guardDenial('WORKSPACE', '无法核实当前工作目录，已拒绝文件工具访问');
    }
  }
  return undefined;
}

/**
 * 构造绑定到 agent 作用域的 Native 工具执行器：
 *  - 固定 QQ 会话走 Native 模式（不意外继承宿主全局 PTC）；
 *  - 在 `describe()` 声明阶段按当前配置实时过滤所有工具（包括其他 bundle 注册在 agent own 作用域的未登记工具），
 *    确保未放行工具既不会出现在模型实际请求的 `assembly.tools` 中，也不会被执行；
 *  - 读取配置失败时 fail-closed 返回空声明集，并在执行管线由 `tools.guard` 拒绝调用；
 *  - 借用会话被 QQ 释放后（`ref.detached = true`），退回标准 Native 透传，不破坏原 DSH 会话。
 */
function createPolicyNativeExecutor(agentCtx, ref) {
  const pipeline = new pipelineApi.ToolExecutionPipeline(agentCtx);
  const isDeclaredAllowed = (name) => {
    const binding = ref.current;
    if (!binding || typeof binding.readSettings !== 'function') return false;
    if (binding.runtime.sessions.get(binding.peer)?.replyRoutes?.toolBlock?.()) return false;
    let settingsNow;
    try {
      settingsNow = binding.readSettings();
      const routes = binding.runtime?.sessions?.get(binding.peer)?.replyRoutes;
      if (routes?.hasAuthority?.() && !routes.permits(name)) return false;
    } catch {
      return false;
    }
    if (name === 'qqbot_enable') {
      const deny = Array.isArray(settingsNow?.tools?.deny) ? settingsNow.tools.deny : [];
      return !relatedToolNames(name).some((item) => deny.includes(item));
    }
    return toolPolicyDecision({ settings: settingsNow, name }).allowed === true;
  };
  return {
    describe(definitions) {
      const list = Array.isArray(definitions) ? definitions : [];
      if (ref.detached === true) {
        return { schemas: list.filter((def) => def && typeof def.name === 'string').map((def) => projectToolSchema(def, false)) };
      }
      const admitted = list.filter((def) => def && typeof def.name === 'string' && isDeclaredAllowed(def.name));
      return { schemas: admitted.map((def) => projectToolSchema(def, false)) };
    },
    execute(input) {
      return pipelineApi.executeToolBatch(input, pipeline, () => 10);
    },
  };
}

/**
 * 单个机器人的运行时。
 */
class BotRuntime {
  constructor({ host, bot, logger }) {
    this.host = host;
    this.id = bot.id;
    this.bot = bot;
    this.logger = logger;
    this.cwd = bot.cwd || botCwdOf(host.workspaceRoot, bot.id);
    this.sessions = new Map();
    this.creating = new Map();
    this.starting = null;
    this.startController = null;
    this.disposing = null;
    this.retired = false;
    this.transport = null;
    this.status = 'idle';
    this.startedAt = 0;
    // 最近一次启动/运行错误的可读原因（控制台 actions 会透传给前端）
    this.lastError = '';
    // 被动工具激活（peer → {groups,tools}），由 followup 每轮写入，见 tools/activation.js
    this.activation = new Map();
    // 宿主全局工具的 restrict 手柄（peer → { allow, dispose }），每轮按激活集合重放
    this.policyRefs = new Map();

    // 每轮召回结果（prompt 变量从这里读；peer → 文本）
    this.memoryText = new Map();
    this.knowledgeText = new Map();
    this.membersText = new Map();
    this.composer = createPromptComposer({ logger });
    /** peer -> { agentCtx, agent }：setup 时保存，供提示词预览/诊断用 */
    this.promptRefs = new Map();
  }

  /**
   * 当前 peer 的工具/技能总览（/tools、/skills 命令 + 诊断用）：
   * 同时返回"已开启"与"未开启（被能力开关/白名单/黑名单/策略过滤）"，命令据此做分组 markdown。
   *
   * 工具优先取 live agent 的 tools.view（preset/restrict 之后的真实可见集）；
   * agent 还没创建时按能力开关估算（与 mountPlan 一致）。
   * @returns {Promise<{
   *   source:'agent'|'capability',
   *   tools:string[],
   *   disabledTools:{name:string, reason:string}[],
   *   skills:{name:string, description:string, modelInvocable?:boolean}[],
   *   disabledSkills:{name:string, description:string, reason:string}[]
   * }>}
   */
  async visibility(peer = '', permissions) {
    const settings = this.settingsFor(peer);
    const ref = this.promptRefs ? this.promptRefs.get(peer) : null;
    const visible = new Set();
    const declared = new Set();
    const guardedDeclared = [];
    const known = new Set();
    let source = 'capability';
    const isDenied = (name) => {
      const deny = Array.isArray(settings?.tools?.deny) ? settings.tools.deny : [];
      return relatedToolNames(name).some((item) => deny.includes(item));
    };
    const isAdmittedByPolicy = (name) => (!permissions || (name !== 'run_code' && permissions.tool(name))) && (name === 'qqbot_enable'
      ? !isDenied(name)
      : isToolAllowed({ settings, name }) && isToolActive({ runtime: this, peer, name, settings }));
    try {
      if (ref?.agentCtx?.tools) {
        const modern = hasRootRegistry(ref.agentCtx.tools);
        if (modern) source = 'agent';
        const view = readToolView(ref.agentCtx.tools, ref.agent);
        const visibleMap = view && view.visible instanceof Map ? view.visible : null;
        const knownNames = view && view.knownNames instanceof Set ? view.knownNames : null;
        if (knownNames) for (const name of knownNames) known.add(String(name));
        let resolved = modern;
        if (modern) {
          // 命令不认领模型回合。按本条命令发起人过滤注册项，不能借用当前回合的可见集。
          for (const name of permissions && knownNames ? knownNames : visibleMap.keys()) {
            declared.add(name);
            if (isAdmittedByPolicy(name)) visible.add(name);
            else guardedDeclared.push(name);
          }
        }
        if (!modern && typeof ref.agentCtx.tools.resolve === 'function') {
          let modelSelection = null;
          try { modelSelection = ref.agent?.model?.current?.() || null; } catch { modelSelection = null; }
          if (!modelSelection) {
            try {
              const cfg = ref.agent?.session?.requestHeader?.()?.config;
              if (cfg && typeof cfg.provider === 'string' && cfg.provider !== ''
                && typeof cfg.model === 'string' && cfg.model !== '') {
                modelSelection = {
                  provider: cfg.provider,
                  model: cfg.model,
                  ...(typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort !== ''
                    ? { reasoningEffort: cfg.reasoningEffort } : {}),
                };
              }
            } catch { modelSelection = null; }
          }
          if (modelSelection) {
            const selection = await ref.agentCtx.tools.resolve({
              agent: ref.agent,
              modelSelection,
              signal: new AbortController().signal,
            });
            try {
              const resolvedMap = selection.view(ref.agent);
              const scopedExec = ref.agent && ref.agent[EXECUTOR_REF] && ref.agent[EXECUTOR_REF].executor
                ? ref.agent[EXECUTOR_REF].executor
                : null;
              const declaredNames = scopedExec
                ? new Set(
                  (scopedExec.describe([...resolvedMap.values()])?.schemas || [])
                    .map((item) => (item && typeof item.name === 'string' ? item.name : ''))
                    .filter(Boolean),
                )
                : new Set([...resolvedMap.keys()].map((item) => String(item)));
              for (const name of resolvedMap.keys()) known.add(String(name));
              for (const toolName of declaredNames) {
                declared.add(toolName);
                known.add(toolName);
                const allowedByGuard = toolName === 'qqbot_enable'
                  ? !isDenied(toolName)
                  : isToolAllowed({ settings, name: toolName });
                if (allowedByGuard) visible.add(toolName);
                else guardedDeclared.push(toolName);
              }
              source = 'agent';
              resolved = true;
            } finally {
              selection.dispose();
            }
          }
        }
        if (!resolved && visibleMap) {
          for (const name of visibleMap.keys()) {
            const toolName = String(name);
            if (isAdmittedByPolicy(toolName)) visible.add(toolName);
          }
          if (visibleMap.size > 0 || (knownNames && knownNames.size > 0)) source = 'agent';
        }
      }
    } catch { /* 落到能力估算 */ }
    for (const list of Object.values(CAPABILITY_TOOLS)) for (const name of list) known.add(name);
    for (const name of PLUGIN_TOOL_NAMES) known.add(name);
    if (source !== 'agent') {
      for (const list of Object.values(CAPABILITY_TOOLS)) {
        for (const name of list) if (isAdmittedByPolicy(name)) visible.add(name);
      }
      for (const name of PLUGIN_TOOL_NAMES) {
        if (isAdmittedByPolicy(name)) visible.add(name);
      }
    }
    const disabledTools = [];
    for (const name of [...known].sort()) {
      if (visible.has(name)) continue;
      const decision = toolPolicyDecision({ settings, name });
      const stillDeclared = declared.has(name);
      const baseReason = toolDisabledReason(settings, name);
      disabledTools.push({
        name,
        code: decision.allowed ? 'passive_unactivated' : decision.code,
        reason: stillDeclared ? baseReason + '（第三方作用域仍声明，执行守卫已拦截）' : baseReason,
        ...(stillDeclared ? { declared: true } : {}),
      });
    }

    // 技能：agent 作用域视图 = 过滤后的（已开启）；根视图 = 全部（用于算未开启）
    const skills = [];
    const allSkills = [];
    try {
      const rootCtx = this.host && this.host.ctx;
      const scoped = ref && ref.agentCtx && typeof ref.agentCtx.get === 'function' ? ref.agentCtx.get('skills') : undefined;
      const rootService = rootCtx && typeof rootCtx.get === 'function' ? rootCtx.get('skills') : undefined;
      const readList = async (service, opts) => {
        if (!service || typeof service.list !== 'function') return [];
        const res = await service.list(opts);
        return Array.isArray(res) ? res : (res && Array.isArray(res.skills) ? res.skills : []);
      };
      const scopedList = await readList(scoped, { cwd: this.cwd, ...(ref ? { scope: ref.agent } : {}) });
      for (const item of filterSkillsBySettings(settings, scopedList)) {
        if (!item || typeof item.name !== 'string' || item.name === '') continue;
        if (!visible.has('skill') && item.invocation?.modelInvocable !== false) continue;
        skills.push({
          name: item.name,
          description: typeof item.description === 'string' ? item.description : '',
          modelInvocable: !(item.invocation && item.invocation.modelInvocable === false),
        });
      }
      const rootList = await readList(rootService, { cwd: this.cwd });
      for (const item of rootList) {
        if (!item || typeof item.name !== 'string' || item.name === '') continue;
        allSkills.push({
          name: item.name,
          description: typeof item.description === 'string' ? item.description : '',
          modelInvocable: !(item.invocation && item.invocation.modelInvocable === false),
        });
      }
    } catch { /* 技能服务不可用时返回空 */ }
    const enabledSkillNames = new Set(skills.map((item) => item.name));
    const toolsSettings = settings && settings.tools && typeof settings.tools === 'object' ? settings.tools : {};
    const skillAllow = Array.isArray(toolsSettings.skills) ? toolsSettings.skills.filter((name) => typeof name === 'string' && name !== '') : [];
    const disabledSkills = allSkills
      .filter((item) => !enabledSkillNames.has(item.name))
      .map((item) => ({
        ...item,
        reason: skillAllow.length > 0 && toolsSettings.skillsMode !== 'all' && !skillAllow.includes(item.name)
          ? '不在技能白名单' : !visible.has('skill') ? '当前会话未声明 skill 工具' : '技能未加载',
      }));
    skills.sort((a, b) => a.name.localeCompare(b.name));
    disabledSkills.sort((a, b) => a.name.localeCompare(b.name));
    return {
      source,
      tools: [...visible].sort(),
      declaredTools: [...declared].sort(),
      guardedDeclared: guardedDeclared.sort(),
      disabledTools,
      skills,
      disabledSkills,
    };
  }

  /**
   * 严格读取生效设置（按 peer）：失败直接抛错，不降级成默认空对象。
   * 供工具准入（when）与执行守卫（tools.guard）做 fail-closed 判定。
   */
  readSettingsFor(peer) {
    if (this.settingsFor !== BotRuntime.prototype.settingsFor) {
      const overridden = this.settingsFor(peer);
      if (!overridden || typeof overridden !== 'object' || Array.isArray(overridden)) {
        throw new Error('invalid effective settings');
      }
      return overridden;
    }
    if (!this.host?.runtime?.config || typeof this.host.runtime.config.getEffectiveSettings !== 'function') {
      throw new Error('config service unavailable');
    }
    const settings = this.host.runtime.config.getEffectiveSettings(this.id, peer);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('invalid effective settings');
    }
    return settings;
  }

  /** 取生效设置（按 peer；用于提示词/展示等非安全路径，失败降级为空对象）。 */
  settingsFor(peer) {
    try { return this.readSettingsFor(peer); } catch { return {}; }
  }

  async continueImage(peer, options) {
    const record = this.sessions.get(peer);
    if (!record || maintaining(record) || this.retired || this.disposing) return '';
    return continueImageSession({...options, record, llm:getService(this.host.ctx,'llm')});
  }

  configuredModelFor(peer) {
    return resolveModelRoute(this.host.ctx, this.readSettingsFor(peer).model);
  }

  // 只在生效配置改变时通知宿主，避免无关保存覆盖 Web 中后来手选的会话模型。
  // model.select 记录 DSH model/selection，已经开始的请求继续使用原模型。
  syncSessionModel(record, fresh = false) {
    try {
      if (this.retired || this.disposing || this.isArchived(record.sessionId)) return;
      const config = this.host.runtime.config;
      const next = modelConfig(this.readSettingsFor(record.peer).model);
      const previous = record.profileModel;
      if (previous && sameSelection(previous, next)) return;
      const model = record.agent.model;
      // 首次接管旧会话没有历史配置可比，保留 DSH 已保存的选择。
      if (typeof model?.select === 'function' && (fresh || previous)) {
        const current = modelConfig(model.current?.());
        // 清空路由后跟随会话。仅调整推理强度时，保留 Web 单独选定的模型。
        const routeChanged = !previous || previous.provider !== next.provider || previous.model !== next.model;
        const route = routeChanged && (next.provider || next.model)
          ? resolveModelRoute(this.host.ctx, next)
          : { provider: current.provider, model: current.model };
        if (next.reasoningEffort) route.reasoningEffort = next.reasoningEffort;
        // 新会话的 agentOptions 只供宿主回退。显式选择还需写入 Web 读取的投影。
        const publish = fresh ? next.provider && next.model : !sameSelection(current, modelConfig(route));
        if (publish && route.provider && route.model) model.select(route);
      }
      config.setSessionModelConfig?.(this.id, record.modelConfigKey, next);
      record.profileModel = next;
    } catch (err) {
      this.logger?.warn?.('同步会话模型失败: ' + errText(err));
    }
  }

  refreshSessionModels() {
    for (const record of this.sessions.values()) this.syncSessionModel(record);
  }

  isArchived(sessionId) {
    const registry = getService(this.host.ctx, 'workspaceRegistry');
    return registry?.archivedSessionIds?.includes(sessionId) === true;
  }

  assertNotArchived(sessionId) {
    if (this.isArchived(sessionId)) {
      throw Object.assign(new Error('会话已归档，请在 DSH 中恢复后重试'), { code: 'session_archived' });
    }
  }

  /** 取或创建某 peer 的 agent 会话。 */
  async getOrCreate(peer) {
    if (this.retired || this.disposing) throw new Error('机器人运行态正在停止: ' + this.id);
    const existing = this.sessions.get(peer);
    if (existing) {
      this.assertNotArchived(existing.sessionId);
      return existing;
    }
    const inflight = this.creating.get(peer);
    if (inflight) return inflight;
    const creation = this.createSession(peer).finally(() => this.creating.delete(peer));
    this.creating.set(peer, creation);
    return creation;
  }

  async createSession(peer) {
    const agents = requireService(this.host.ctx, 'agents');
    const settings = this.settingsFor(peer);
    const epoch = this.readEpoch(peer);
    const sessionId = sessionIdFor(this.id, peer, epoch);
    this.assertNotArchived(sessionId);
    // 实际工作目录（文件读写）与 DSH 分组锚点（会话头 cwd）是分开的：
    // - effectiveCwd 由 workspace.perPeer 决定；
    // - projectCwd 由 web.grouping 决定，只影响 DSH Web 侧栏分组。
    let effectiveCwd = this.resolveSessionCwd(peer, settings);
    try {
      fs.mkdirSync(effectiveCwd, { recursive: true, mode: 0o755 });
    } catch (err) {
      this.logger?.warn?.('创建 peer 工作目录失败，回落到 bot 目录: ' + errText(err));
      effectiveCwd = this.cwd;
    }
    let projectCwd = this.resolveProjectCwd(peer, settings, effectiveCwd);
    try {
      fs.mkdirSync(projectCwd, { recursive: true, mode: 0o755 });
    } catch (err) {
      this.logger?.warn?.('创建分组锚点目录失败，回落到实际工作目录: ' + errText(err));
      projectCwd = effectiveCwd;
    }
    // 装配期（2026-11-14）：常驻工具集由 preset 决定，一个 agent 生命周期内不再变化。
    // 注册/挂载失败一律回落到原来的动态挂载，保证不会因为新机制不可用而掉工具。
    let preset = { id: '', own: false };
    try {
      preset = await ensurePreset({ ctx: this.host.ctx, settings, logger: this.logger });
    } catch (err) {
      this.logger?.warn?.('准备 agent preset 失败（回落动态挂载）: ' + errText(err));
    }
    const override = (settings.model && settings.model.preset) || '';
    const presetId = override || preset.id || 'qqbot-buddy';
    // 只有「我们自己注册的 preset」才跳过动态挂载；管理员指定的外部 preset 仍按旧路径补挂
    const presetOwn = override !== '' ? isOwnPreset(this.host.ctx, override) : preset.own === true;
    const state = this.buildPromptState(peer, settings);
    const setup = this.buildSetup(state, presetId, { presetOwn });

    let agent;
    let handle;
    const live = agents.get?.(sessionId);
    let fresh = false;

    if (live) {
      agent = live;
      // 复用已打开的 DSH 会话时不会触发 agents.create/resume 的 setup 钩子：
      // 必须立即在 live.ctx 上安装并确认 QQ 工具策略、声明过滤执行器与执行守卫，否则拒绝复用；
      // 并且由借用句柄持有并释放 QQ 自己安装的效果，保留原 DSH 会话及其生命周期。
      const liveCtx = live && live.ctx ? live.ctx : null;
      if (!liveCtx || !liveCtx.tools) {
        throw new Error('复用已有 DSH 会话失败：缺少 agent.ctx.tools，无法安装 QQ 工具策略与执行守卫');
      }
      const verified = await this.installSessionPolicy(liveCtx, live, state, {
        skipPreset: true,
        presetOwn: false,
        reuseLive: true,
      });
      if (!verified.guardOk || !verified.restrictOk || !verified.executorOk) {
        try { await verified.releaseBorrowed?.(); } catch { /* ignore */ }
        throw new Error('复用已有 DSH 会话失败：QQ 工具策略、声明过滤执行器或执行守卫未就绪，已拒绝接管');
      }
      handle = {
        agent: live,
        dispose: async () => {
          try { await verified.releaseBorrowed?.(); } catch { /* ignore */ }
        },
      };
    } else {
      // AgentOptions 仅作回退。已记录的会话选择由 DSH 优先使用。
      const route = resolveModelRoute(this.host.ctx, settings.model);
      const agentOptions = Object.keys(route).length ? { agentOptions: route } : {};
      const resume = () => agents.resume({ resumeSessionId: sessionId, setup, ...agentOptions });
      try {
        handle = await resume();
      } catch (resumeErr) {
        // 仅当前会话确实不存在时创建。被占用、存储损坏或 setup 失败必须保留原错误。
        if (resumeErr?.name !== 'SessionPersistenceNotFoundError' || resumeErr.sessionId !== sessionId) throw resumeErr;
        this.logger?.debug?.('会话尚不存在，创建新会话: ' + sessionId);
        const meta = { cwd: projectCwd, agentPreset: presetId };
        try {
          handle = await agents.create({ sessionId, meta, setup, ...agentOptions });
          fresh = true;
        } catch (createErr) {
          // 首次恢复与创建之间另一宿主可能已发布同一会话。只重新打开一次，仍被占用则原样返回。
          if (createErr?.name !== 'SessionAlreadyExistsError' || createErr.sessionId !== sessionId) throw createErr;
          this.assertNotArchived(sessionId);
          handle = await resume();
        }
      }
      agent = handle.agent;
    }

    // 兜底：确保 agent 的实际工作目录就是 effectiveCwd（会话头 projectCwd 不可改）
    await this.applyWorkingDirectory(agent, effectiveCwd);

    // 同一 peer 换新会话后复用标记，不为每个 epoch 留一份记录。
    const modelConfigKey = String(sessionIdFor(this.id, peer));
    const record = {
      peer,
      modelConfigKey,
      profileModel: null,
      cwd: effectiveCwd,
      projectCwd,
      sessionId: String(sessionId),
      isArchived: () => this.isArchived(sessionId),
      replyRoutes: createReplyRoutes(),
      agent,
      handle,
      state,
      settings,
      lastActivity: Date.now(),
    };
    this.sessions.set(peer, record);
    if (!fresh) {
      try {
        record.profileModel = this.host.runtime.config.getSessionModelConfig?.(this.id, modelConfigKey) ?? null;
      } catch (err) { this.logger?.warn?.('读取会话模型配置失败: ' + errText(err)); }
    }
    this.syncSessionModel(record, fresh);
    this.persistSession(record);
    this.host.indexSession(record, this);
    // 新会话直接登记；resume 的老会话只有在“会话头 cwd 已经等于分组锚点”时才登记，
    // 避免为不匹配的老会话创建空 Workspace。其余老会话用「重置会话并迁移分组」。
    let headerCwd = '';
    try {
      headerCwd = agent && agent.session && agent.session.header && typeof agent.session.header.cwd === 'string'
        ? agent.session.header.cwd
        : '';
    } catch { headerCwd = ''; }
    const headerMatches = headerCwd !== '' && path.resolve(headerCwd) === path.resolve(projectCwd);
    if (fresh || headerMatches) {
      await this.syncDshWorkspace({ projectCwd, sessionId: String(sessionId), peer, settings });
    }
    return record;
  }

  /** 某个 agent 已挂载的宿主工具插件集合（挂在 agent 上，随 agent 生命周期重建）。 */
  mountedSet(agent) {
    if (!agent || typeof agent !== 'object') return new Set();
    let set = agent[MOUNTED_MODULES];
    if (!(set instanceof Set)) {
      set = new Set();
      try { agent[MOUNTED_MODULES] = set; } catch { /* ignore */ }
    }
    return set;
  }

  /** 动态注册的宿主工具在每个 step 上按该 peer 的当前设置和激活状态判定准入（读配置失败即拒绝）。 */
  allowsHostTool(name, peer) {
    try {
      const settings = this.readSettingsFor(peer);
      return isToolAllowed({ settings, name }) && isToolActive({ runtime: this, peer, name, settings });
    } catch {
      return false;
    }
  }

  /** 补挂本轮新激活的能力插件（被动能力 → 首次激活时挂载）。 */
  async mountActiveToolsFor(record) {
    if (!record || typeof this.host.mountTools !== 'function') return [];
    const ref = this.promptRefs ? this.promptRefs.get(record.peer) : null;
    if (!ref || !ref.agentCtx) return [];
    const settings = this.settingsFor(record.peer);
    try {
      return await this.host.mountTools({
        agentCtx: ref.agentCtx,
        settings,
        // 策略与激活分离：isActive 决定要不要挂模块，一旦挂载模块内部 config 按纯策略 isToolAllowed 配齐，
        // 防止 dsh-tool-fs 先因 vision(read_image) 以 read=false 挂载后被 mounted 集合锁死。
        isAllowed: (name) => isToolAllowed({ settings, name }),
        isActive: (name) => isToolActive({ runtime: this, peer: record.peer, name, settings }),
        isAdmitted: (name) => this.allowsHostTool(name, record.peer),
        mounted: this.mountedSet(record.agent),
      });
    } catch (err) {
      this.logger?.warn?.('补挂被动能力插件失败（跳过）: ' + errText(err));
      return [];
    }
  }

  /** peer 的独立目录（不管 perPeer 开关；分组锚点与实际目录都用它算）。 */
  peerDirOf(peer) {
    const parsed = parsePeer(peer);
    const label = parsed ? parsed.type : 'peer';
    const hash = crypto.createHash('sha1').update(String(peer)).digest('hex').slice(0, 12);
    return path.join(this.cwd, 'peers', label + '-' + hash);
  }

  /**
   * 实际工作目录（工具读写位置）。
   * - 默认：bot 根（所有群/私聊共享）；
   * - workspace.perPeer=true：<bot cwd>/peers/<type>-<sha1(peer) 前 12 位>。
   */
  resolveSessionCwd(peer, settings = null) {
    const cfg = settings || this.settingsFor(peer);
    const enabled = cfg?.workspace?.perPeer === true;
    return enabled ? this.peerDirOf(peer) : this.cwd;
  }

  /**
   * DSH Web 分组锚点（写进会话头 cwd，建后不可改）。
   * - off：跟随实际目录（不额外分组）；
   * - bot：bot 根 → 每 bot 一个 Workspace；
   * - peer：peer 目录 → 每 peer 一个 Workspace；
   * - all：<workspaceRoot>/qqbot-sessions → 所有 QQ 会话一个 Workspace。
   */
  resolveProjectCwd(peer, settings, effectiveCwd) {
    const mode = settings && settings.web ? settings.web.grouping : 'off';
    if (mode === 'bot') return this.cwd;
    if (mode === 'peer') return this.peerDirOf(peer);
    if (mode === 'all') {
      const root = (this.host.runtime.paths && this.host.runtime.paths.workspaceRoot)
        || this.host.workspaceRoot
        || this.cwd;
      return path.join(root, 'qqbot-sessions');
    }
    return effectiveCwd || this.cwd;
  }

  /** DSH Web 侧栏的 Workspace 标题。 */
  workspaceTitle(peer, settings) {
    const mode = settings && settings.web ? settings.web.grouping : 'off';
    const botName = (this.bot && this.bot.name) || this.id;
    if (mode === 'all') return 'QQ · 全部会话';
    if (mode === 'peer') {
      const parsed = parsePeer(peer);
      const label = parsed ? parsed.type : 'peer';
      const hash = crypto.createHash('sha1').update(String(peer)).digest('hex').slice(0, 6);
      return 'QQ · ' + botName + ' · ' + label + '-' + hash;
    }
    return 'QQ · ' + botName;
  }

  /**
   * 把会话登记到 DSH 的 Workspace（分组）。失败只记 debug，不影响聊天。
   * attachSession 校验会话头 cwd 必须等于 Workspace.path，所以老会话改分组需要重置。
   */
  async syncDshWorkspace({ projectCwd, sessionId, peer, settings } = {}) {
    const mode = settings && settings.web ? settings.web.grouping : 'off';
    if (mode === 'off') return false;
    const registry = getService(this.host.ctx, 'workspaceRegistry');
    if (!registry || typeof registry.create !== 'function') {
      const record = this.sessions.get(peer);
      if (record && record.sessionId === sessionId) record.pendingGrouping = mode;
      this.logger?.debug?.('workspaceRegistry 尚未就绪，暂缓 DSH 分组');
      return false;
    }
    try {
      const workspace = await registry.create(projectCwd, this.workspaceTitle(peer, settings));
      if (workspace && sessionId && typeof workspace.attachSession === 'function') {
        await workspace.attachSession(sessionId);
      }
      return true;
    } catch (err) {
      if (err?.name === 'WorkspaceSessionOwnedError') {
        this.logger?.debug?.('会话已归属其他 DSH 工作区，跳过重复分组（' + projectCwd + '）: ' + errText(err));
        return false;
      }
      this.logger?.debug?.('登记 DSH 工作区失败（' + projectCwd + '）: ' + errText(err));
      return false;
    }
  }


  /**
   * 把已持久化的 QQ 会话按当前分组锚点补登记到 DSH Workspace。
   * - bot：所有 header.cwd === bot 根的 qqbot-* 会话（老会话也能进）；
   * - all：所有 header.cwd === 共享锚点的会话；
   * - peer：当前 DB 里 session_id 对应的 peer 目录。
   * 不重置会话、不改 cwd，失败只跳过。
   */
  async attachExistingSessions() {
    const settings = this.settingsFor('group:__sync__');
    const mode = settings && settings.web ? settings.web.grouping : 'off';
    if (mode === 'off') return { mode, scanned: 0, attached: 0 };
    const persistence = getService(this.host.ctx, 'sessionPersistence');
    if (!persistence || typeof persistence.list !== 'function') {
      return { mode, scanned: 0, attached: 0, error: 'sessionPersistence 不可用' };
    }
    let snapshots = [];
    try {
      snapshots = await persistence.list();
    } catch (err) {
      return { mode, scanned: 0, attached: 0, error: errText(err) };
    }
    const qqSessions = (Array.isArray(snapshots) ? snapshots : [])
      .filter((item) => item && item.header && typeof item.header.id === 'string' && item.header.id.startsWith('qqbot-'));
    let attached = 0;

    if (mode === 'bot' || mode === 'all') {
      const target = mode === 'bot'
        ? this.cwd
        : this.resolveProjectCwd('group:__sync__', settings, this.cwd);
      for (const item of qqSessions) {
        const cwd = item.header && item.header.cwd;
        if (typeof cwd !== 'string' || cwd === '') continue;
        if (path.resolve(cwd) !== path.resolve(target)) continue;
        if (await this.syncDshWorkspace({ projectCwd: target, sessionId: item.header.id, peer: 'group:__sync__', settings })) {
          attached += 1;
        }
      }
    } else if (mode === 'peer') {
      const rows = this.host.runtime.db
        .prepare('SELECT peer, session_id FROM sessions WHERE bot_id = ?')
        .all(this.id);
      const peerById = new Map(rows.map((row) => [String(row.session_id), String(row.peer)]));
      for (const item of qqSessions) {
        const peer = peerById.get(String(item.header.id));
        if (!peer) continue;
        const target = this.peerDirOf(peer);
        const cwd = item.header && item.header.cwd;
        if (typeof cwd !== 'string' || cwd === '') continue;
        if (path.resolve(cwd) !== path.resolve(target)) continue;
        if (await this.syncDshWorkspace({ projectCwd: target, sessionId: item.header.id, peer, settings })) {
          attached += 1;
        }
      }
    }
    return { mode, scanned: qqSessions.length, attached };
  }

  async applyWorkingDirectory(agent, target = this.cwd) {
    const dir = target || this.cwd;
    try {
      const service = getService(this.host.ctx, 'workingDirectory');
      if (!service || typeof service.ensure !== 'function') return;
      const current = await service.ensure(agent);
      if (path.resolve(String(current)) !== path.resolve(dir) && typeof service.set === 'function') {
        await service.set(agent, dir);
        this.logger?.info?.('已切换会话工作目录: ' + dir);
      }
    } catch (err) {
      this.logger?.warn?.('设置会话工作目录失败（沿用宿主默认）: ' + errText(err));
    }
  }

  /** 无记录为初始会话 0。引用缓存使用严格模式，读失败或非法代次返回 null。 */
  readEpoch(peer, { strict = false } = {}) {
    try {
      const row = this.host.runtime.db.prepare('SELECT epoch FROM sessions WHERE bot_id = ? AND peer = ?').get(this.id, peer);
      if (strict && row && (!Number.isSafeInteger(row.epoch) || row.epoch < 0)) return null;
      return row && Number.isFinite(Number(row.epoch)) ? Number(row.epoch) : 0;
    } catch { return strict ? null : 0; }
  }

  /**
   * /new：轮换 epoch 并释放当前 agent。下一次 getOrCreate 会创建全新会话，
   * 旧会话的持久化记录仍在磁盘上（sessionId 不同），可被 /resume 找回。
   * @returns {{ok: boolean, epoch: number, oldSessionId: string, newSessionId: string}}
   */
  async reset(peer) {
    if (this.retired || this.disposing) throw new Error('机器人运行态正在停止: ' + this.id);
    const current = this.sessions.get(peer);
    const oldSessionId = current ? String(current.sessionId) : '';
    const nextEpoch = this.readEpoch(peer) + 1;
    const cwd = this.resolveSessionCwd(peer);
    try { fs.mkdirSync(cwd, { recursive: true, mode: 0o755 }); } catch { /* 下次 create 时再试 */ }
    try {
      this.host.runtime.db.prepare(`INSERT INTO sessions(bot_id, peer, session_id, cwd, epoch, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(bot_id, peer) DO UPDATE SET session_id = excluded.session_id,
        cwd = excluded.cwd, epoch = excluded.epoch, updated_at = excluded.updated_at`)
        .run(this.id, peer, sessionIdFor(this.id, peer, nextEpoch).toString(), cwd, nextEpoch, Date.now(), Date.now());
    } catch (err) {
      this.logger?.warn?.('轮换会话 epoch 失败: ' + errText(err));
      return { ok: false, epoch: nextEpoch - 1, oldSessionId, newSessionId: '' };
    }
    if (current) {
      this.sessions.delete(peer);
      clearActivation(this, peer);
      this.policyRefs.delete(peer);
      this.promptRefs.delete(peer);
      try { this.host.sessionIndex.delete(String(current.sessionId)); } catch { /* ignore */ }
      try { await current.handle?.dispose?.(); } catch (err) { this.logger?.warn?.('释放旧会话失败: ' + errText(err)); }
    }
    this.host.runtime.events?.emit('peer/reset', { botId: this.id, peer, epoch: nextEpoch });
    return { ok: true, epoch: nextEpoch, oldSessionId, newSessionId: sessionIdFor(this.id, peer, nextEpoch).toString() };
  }

  persistSession(record) {
    try {
      const epoch = this.readEpoch(record.peer);
      this.host.runtime.db.prepare(`INSERT INTO sessions(bot_id, peer, session_id, cwd, epoch, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(bot_id, peer) DO UPDATE SET session_id = excluded.session_id,
        cwd = excluded.cwd, updated_at = excluded.updated_at`)
        .run(this.id, record.peer, record.sessionId, record.cwd || this.cwd, epoch, Date.now(), Date.now());
    } catch (err) {
      this.logger?.warn?.('记录会话失败: ' + errText(err));
    }
  }

  /** 构造 prompt 状态：人设/记忆/知识都从这里按需取，支持热更新。 */
  buildPromptState(peer, settings) {
    const self = this;
    function recall(name, fallback) {
      try {
        const routes = self.sessions.get(peer)?.replyRoutes;
        // 已认领的 QQ 回合优先读本条消息绑定的召回结果，防止多人连续发言时共享 Map 串人。
        if (routes?.hasTurnRecall?.()) return routes.recall(name);
        return fallback.get(peer) || '';
      } catch { return ''; }
    }
    const state = {
      peer,
      botId: self.id,
      // setup 时会写入 agentCtx：工具指引必须在 agent scope 里读 view（插件 ctx 没有 tools 代理）
      agentCtx: null,
      personaText: () => {
        const base = self.readPersona(settings);
        // persona.extraPrompt：设置页声明「追加在人设之后，优先级高于人设」，此前一直没接上
        const extra = (() => {
          try { return String(self.settingsFor(peer)?.persona?.extraPrompt || '').trim(); } catch { return ''; }
        })();
        if (extra === '') return base;
        return base === '' ? extra : base + '\n\n' + extra;
      },
      membersText: () => recall('memberText', self.membersText),
      memoryText: () => recall('memoryText', self.memoryText),
      knowledgeText: () => recall('knowledgeText', self.knowledgeText),
      envText: () => {
        try {
          const parsed = parsePeer(peer);
          if (!parsed) return '';
          const conv = self.host?.runtime?.db
            ? createConversationsStore({ db: self.host.runtime.db }).getConversation(self.id, peer)
            : null;
          if (parsed.type === 'group') {
            const label = conv?.name || conv?.meta?.qqGroupName || '';
            const bits = ['group_openid: ' + parsed.id];
            if (typeof conv?.meta?.memberNum === 'number' && conv.meta.memberNum > 0) {
              bits.push('成员 ' + conv.meta.memberNum + ' 人');
            }
            const ownerOid = typeof conv?.meta?.ownerOpenid === 'string' ? conv.meta.ownerOpenid.trim() : '';
            if (ownerOid) {
              let ownerName = '';
              try {
                const om = self.host?.runtime?.members?.get?.({ botId: self.id, openid: ownerOid });
                ownerName = om?.groupNicknames?.[peer] || om?.nickname || '';
              } catch { /* ignore */ }
              bits.push('群主：' + (ownerName ? ownerName + ' (' + ownerOid + ')' : ownerOid));
            }
            return '当前会话：QQ 群聊' + (label ? '「' + label + '」' : '') + '（' + bits.join('，') + '）。';
          }
          const label = conv?.name || conv?.meta?.qqUserName || '';
          return '当前会话：QQ 私聊' + (label ? '「' + label + '」' : '') + '（user_openid: ' + parsed.id + '）。';
        } catch {
          return '';
        }
      },
      settings: () => self.settingsFor(peer),
      readSettings: () => self.readSettingsFor(peer),
      // 诊断只取步骤开始时的档位覆盖与已确认激活，不保留整份配置或待核验提案。
      activationSnapshot() {
        const tiers = self.readSettingsFor(peer).tools?.tiers;
        return { ...activationOf(self, peer), tiers: { ...tiers } };
      },
      // 只把「此刻真的能调」的工具写进指引；被动工具按组列一句，用 qqbot_enable 点亮
      toolsGuide: (agent) => {
        const settings = self.settingsFor(peer);
        const base = toolsGuideFor(state.agentCtx || self.host.ctx, agent, {
          settings,
          isActive: (name) => isToolActive({ runtime: self, peer, name, settings }),
        });
        if (!base || !self.host?.runtime?.db) return base;
        const canBotRef = isToolAllowed({ settings, name: 'qqbot_send_image_card' })
          || isToolAllowed({ settings, name: 'qqbot_edit_image' });
        if (!canBotRef) return base;
        try {
          const profileId = self.host.runtime.config?.resolveProfile?.(self.id, peer)?.profile?.id || '';
          const tokens = resolveReferenceTokens(self.host.runtime.db, self.id, profileId);
          const slots = [
            tokens.portrait ? 'portrait（标准形象）' : '',
            tokens.fullBody ? 'fullBody（全身形象）' : '',
          ].filter(Boolean);
          if (!slots.length) return base;
          return base + '\n- 预设参考形象：已配置 ' + slots.join('、')
            + '；画自己或把图片改成自己时请传 botReference 参数复用预设形象（无需用户附图）。';
        } catch {
          return base;
        }
      },
    };
    return state;
  }

  readPersona(settings) {
    try {
      const activeId = settings && settings.persona ? settings.persona.activeCardId : '';
      if (activeId) {
        const row = this.host.runtime.db.prepare('SELECT content FROM personas WHERE id = ? AND bot_id = ?').get(activeId, this.id);
        if (row && row.content) return String(row.content);
      }
      const file = path.join(this.cwd, 'persona.md');
      if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
    } catch (err) {
      this.logger?.warn?.('读取人设失败: ' + errText(err));
    }
    return '';
  }

  /**
   * 安装并确认 QQ 会话级策略、声明过滤执行器、执行守卫、prompt 与插件工具。
   * 新建/恢复会话（setup）与复用已打开 DSH 会话（agents.get）共用此入口，幂等且可热重绑。
   */
  async installSessionPolicy(agentCtx, agent, state, {
    presetId = '',
    presetOwn = false,
    skipPreset = false,
    reuseLive = false,
  } = {}) {
    // 0.3 卸载局部根不会恢复父级 PTC，不能把已有 PTC 会话永久改成 Native。
    const modern = hasRootRegistry(agentCtx?.tools);
    if (modern && reuseLive && agentCtx.tools.getAll(agent).some(tool => tool.name === 'run_code')) {
      throw new Error('无法借用 PTC 会话：请使用独立的 QQ Native 会话');
    }
    // 供 prompt 变量在 assembly 时读取 agent scope 的工具视图
    state.agentCtx = agentCtx;
    // 供控制台「提示词拼合预览」/诊断取 agent scope 视图
    try { this.promptRefs.set(state.peer, { agentCtx, agent }); } catch { /* ignore */ }
    let releaseSkills;
    // 技能白名单按 agent 过滤：provider.list({scope}) 从这里查 bot/peer 的生效设置
    try {
      releaseSkills = registerAgentSkillScope(agent, { runtime: this.host && this.host.runtime, botId: this.id, peer: state.peer,
        blocked: () => {
          const routes = this.sessions.get(state.peer)?.replyRoutes;
          return routes?.toolBlock?.() || (routes?.hasAuthority?.() && !routes.permits('skill'));
        } });
    } catch { /* ignore */ }

    // 1. preset：常驻工具集 + 压缩策略（装配期决定，live agent 内不变；复用已打开会话时跳过）
    let presetMounted = false;
    if (!skipPreset && presetId) {
      try {
        const presets = getService(this.host.ctx, 'agentPresets');
        if (presets && typeof presets.mount === 'function') {
          const info = await presets.mount(agentCtx, presetId);
          presetMounted = !!(info && info.id);
        }
      } catch (err) {
        this.logger?.warn?.('preset 挂载失败（回落动态挂载）: ' + errText(err));
      }
    }
    const skipHostMount = (presetOwn === true && presetMounted) || (reuseLive === true && agent[PRESET_OWN] === true);
    if (presetOwn === true && presetMounted) {
      try {
        const mounted = this.mountedSet(agent);
        for (const item of activeMountPlan(state.settings())) mounted.add(item.moduleName);
        agent[PRESET_OWN] = true;
      } catch { /* ignore */ }
    }

    // 2. 工具策略（agent scope 内 restrict；被动工具默认不给，激活后按轮重放）
    // 仅当缓存句柄属于同一个 live agent 时才复用 previous，防止闲置回收/重建后误复用已失效句柄。
    const hasTools = Boolean(agentCtx && agentCtx.tools);
    const hasRestrict = Boolean(hasTools && typeof agentCtx.tools.restrict === 'function');
    let restrictOk = !modern && !hasRestrict;
    let installedPolicy = null;
    if (hasTools && !modern) {
      try {
        const settings = state.settings();
        const cached = this.policyRefs.get(state.peer) || null;
        const previous = cached && cached.agent === agent ? cached : null;
        const applied = applyToolPolicy(agentCtx, agent, {
          settings,
          logger: this.logger,
          isActive: (name) => isToolActive({ runtime: this, peer: state.peer, name, settings }),
          previous,
        });
        installedPolicy = { ...applied, agent };
        this.policyRefs.set(state.peer, installedPolicy);
        restrictOk = !hasRestrict || applied.applied === true || applied.reused === true;
      } catch (err) {
        restrictOk = false;
        this.logger?.warn?.('工具策略应用失败（跳过）: ' + errText(err));
      }
    }

    // 2a. DSH 0.3 使用按会话过滤的 Native 根注册表，0.2 使用 setExecutor。
    // QQ 会话统一固定使用 Native 执行器，并在 describe() 声明阶段过滤掉未放行的第三方 own-scope 工具，
    // 保证实际发给模型的 assembly.tools 不暴露任何未登记工具，也不意外继承宿主全局 PTC。
    const needsExecutor = modern || Boolean(hasTools && typeof agentCtx.tools.setExecutor === 'function' && typeof agentCtx.waterfall === 'function');
    // 未识别的工具服务不能仅凭存在 guard 就视为已过滤声明。
    const unknownApi = hasTools && typeof agentCtx.tools.guard === 'function' && typeof agentCtx.tools.view !== 'function';
    let executorOk = !needsExecutor && !unknownApi;
    let execRef = null;
    if (needsExecutor) {
      try {
        const binding = { runtime: this, peer: state.peer, readSettings: state.readSettings };
        const existingExec = agent && agent[EXECUTOR_REF] ? agent[EXECUTOR_REF] : null;
        if (existingExec) {
          existingExec.current = binding;
          existingExec.detached = false;
          execRef = existingExec;
          executorOk = true;
        } else {
          const ref = { current: binding, executor: null, detached: false };
          if (modern) {
            // 一个 scope 只能有一个 root。它同时过滤继承工具和本地工具，
            // 不再用 0.2 的 view/restrict 推断哪些条目属于继承层。
            agentCtx.tools.setRoot(createPolicyRoot(pipelineApi.NativeToolRegistry, ref));
          } else {
            ref.executor = createPolicyNativeExecutor(agentCtx, ref);
            agentCtx.tools.setExecutor(ref.executor);
          }
          try { agent[EXECUTOR_REF] = ref; } catch { /* ignore */ }
          execRef = ref;
          executorOk = true;
        }
      } catch (err) {
        executorOk = false;
        this.logger?.warn?.('安装 QQ 策略过滤 Native 执行器失败（将拒绝投递）: ' + errText(err));
      }
    }

    if (modern && executorOk) {
      try {
        const current = state.readSettings();
        if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error('工具配置无效');
        readToolView(agentCtx.tools, agent);
        restrictOk = true;
      } catch (err) {
        this.logger?.warn?.('验证 QQ 根注册表失败: ' + errText(err));
      }
    }

    // 2b. 执行入口兜底守卫（DSH 官方 tools.guard）：
    // 读配置失败一律 fail-closed 拒绝；QQ 会话固定 Native，一律拒绝 PTC run_code。
    const hasGuard = Boolean(hasTools && typeof agentCtx.tools.guard === 'function');
    let guardOk = !modern && !hasGuard;
    let guardRef = null;
    if (hasGuard) {
      try {
        const resolveCwd = (settingsNow) => {
          const cwd = this.resolveSessionCwd(state.peer, settingsNow);
          // DSH 会话的实际目录可能被切换。相对路径从实际目录解析，授权根仍由配置档决定。
          const service = getService(agentCtx, 'workingDirectory');
          const workingCwd = agent.session && typeof service?.get === 'function' ? service.get(agent.session) ?? '' : cwd;
          return { cwd, workingCwd, mediaDir: path.join(this.cwd, 'media') };
        };
        const binding = { runtime: this, peer: state.peer, readSettings: state.readSettings, logger: this.logger, resolveCwd };
        const existingGuard = agent && agent[GUARD_REF] ? agent[GUARD_REF] : null;
        if (existingGuard) {
          existingGuard.current = binding;
          guardRef = existingGuard;
          guardOk = true;
        } else {
          const ref = { current: binding, dispose: null };
          const disposeGuard = agentCtx.tools.guard(exec => {
            const binding = ref.current;
            const denied = binding.runtime.sessions.get(binding.peer)?.replyRoutes?.toolBlock?.();
            if (denied) return guardDenial(denied, denied === 'MIXED_INPUT'
              ? '混合输入仅支持普通对话，请单独发起操作' : '发起请求后权限已变化，请重新发起');
            const denial = evaluateToolGuard(exec, binding.readSettings, binding.logger, binding.resolveCwd,
              binding.runtime.sessions.get(binding.peer)?.replyRoutes);
            if (denial) return denial;
            // DSH 执行管线必传 signal，缺少调用 ID 也要核对目标。纯诊断只传名称和 Agent。
            if ((exec.signal != null || exec.callId != null) && /^(?:qqbot_send_|qqbot_speak$|qqbot_quote_reply$)/.test(exec.name)) {
              const record = binding.runtime.sessions.get(binding.peer);
              if (record?.agent !== agent || !record.replyRoutes?.target()) {
                return guardDenial('QQ_TARGET', '当前回合没有可确认的 QQ 入站消息，已拒绝发送');
              }
            }
          });
          ref.dispose = typeof disposeGuard === 'function' ? disposeGuard : null;
          try { agent[GUARD_REF] = ref; } catch { /* ignore */ }
          guardRef = ref;
          guardOk = true;
        }
      } catch (err) {
        guardOk = false;
        this.logger?.warn?.('注册工具执行守卫失败（跳过）: ' + errText(err));
      }
    }

    // 释放借用会话上由 QQ 安装的效果（保留原 DSH 会话与底层 executor 槽位可用，不留残余 QQ 限制/守卫）
    let contributions;
    const releaseBorrowed = async () => {
      if (agent[POLICY_VERIFIED] !== verified) return;
      releaseSkills?.();
      if (this.promptRefs.get(state.peer)?.agent === agent) this.promptRefs.delete(state.peer);
      // DSH 0.3 卸载 root 后不会自动继承父 root。只卸载本次借用新增的贡献，
      // 保持过滤直到插件全部退出，再切回同一 Native 注册表的透传模式。
      if (contributions) {
        await contributions.dispose();
        delete agent[TOOLS_MOUNTED];
        delete agent[TOOLS_FINGERPRINT];
        delete agent[REGISTERED_PLUGIN_TOOLS];
        delete agent[PROMPT_MOUNTED];
        delete agent[MOUNTED_MODULES];
      }
      try {
        const latestPolicy = this.policyRefs.get(state.peer);
        if (latestPolicy && latestPolicy.agent === agent && typeof latestPolicy.dispose === 'function') {
          latestPolicy.dispose();
          this.policyRefs.delete(state.peer);
        } else if (installedPolicy && typeof installedPolicy.dispose === 'function') {
          installedPolicy.dispose();
        }
      } catch { /* ignore */ }
      try {
        if (guardRef && guardRef.current?.runtime === this) {
          if (typeof guardRef.dispose === 'function') guardRef.dispose();
          if (agent && agent[GUARD_REF] === guardRef) delete agent[GUARD_REF];
        }
      } catch { /* ignore */ }
      try {
        if (execRef && execRef.current?.runtime === this) {
          execRef.current = null;
          execRef.detached = true;
        }
      } catch { /* ignore */ }
      try {
        if (agent && agent[POLICY_VERIFIED]?.runtime === this) delete agent[POLICY_VERIFIED];
      } catch { /* ignore */ }
    };

    const verified = { runtime: this, peer: state.peer, guardOk, restrictOk, executorOk, releaseBorrowed };
    try { agent[POLICY_VERIFIED] = verified; } catch { /* ignore */ }

    if (!guardOk || !restrictOk || !executorOk) return verified;
    if (modern && reuseLive) {
      try {
        contributions = agentCtx.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
        await contributions;
        agentCtx = contributions.ctx;
        state.agentCtx = agentCtx;
        this.promptRefs.set(state.peer, { agentCtx, agent });
      } catch (err) {
        await releaseBorrowed();
        throw err;
      }
    }

    if (modern && !agent[PROMPT_MOUNTED]) {
      try {
        mountPresetGuidance(agentCtx, agent, execRef);
      } catch (err) {
        await releaseBorrowed();
        throw err;
      }
    }

    // 3. prompt 契约（复用已有会话且已挂过时不重复挂载）
    if (!agent[PROMPT_MOUNTED]) {
      try {
        this.composer.mount(agentCtx, agent, state);
        try { agent[PROMPT_MOUNTED] = true; } catch { /* ignore */ }
      } catch (err) {
        this.logger?.warn?.('prompt 挂载失败（跳过）: ' + errText(err));
      }
    }

    // 4. 插件作用域工具（qqbot_* / memory_* 等由工具工厂注册到本 agent scope，
    //    不受 tools.restrict 影响，随 agent 生命周期释放）
    if (!agent[TOOLS_MOUNTED]) {
      if (typeof this.host.toolFactory === 'function') {
        try {
          const settingsNow = state.settings();
          await this.host.toolFactory({
            agentCtx,
            agent,
            runtime: this,
            settings: settingsNow,
            peer: state.peer,
            botId: this.id,
            // 策略与激活分离：只挂「主动档」或「已激活」的宿主工具插件，模块内部逐工具按策略配齐
            isAllowed: (name) => isToolAllowed({ settings: settingsNow, name }),
            isActive: (name) => isToolActive({ runtime: this, peer: state.peer, name, settings: settingsNow }),
            isAdmitted: (name) => this.allowsHostTool(name, state.peer),
            mounted: this.mountedSet(agent),
            // preset 已经装好宿主工具插件时不再动态挂载（否则同一插件挂两份）
            skipHostMount,
          });
          try {
            agent[TOOLS_MOUNTED] = true;
            agent[TOOLS_FINGERPRINT] = toolPolicyFingerprint(settingsNow);
          } catch { /* ignore */ }
        } catch (err) {
          this.logger?.warn?.('注册作用域工具失败（跳过）: ' + errText(err));
        }
      } else {
        // 以前这里是静默跳过，导致「掉工具」时日志里什么都看不到
        this.logger?.warn?.('host.toolFactory 未就绪，本轮 agent 不会挂插件工具（等待自愈补挂）');
      }
    }

    return verified;
  }

  /** setup 钩子：create/resume 共用。 */
  buildSetup(state, presetId, options = {}) {
    return async (agentCtx, agent) => {
      const verified = await this.installSessionPolicy(agentCtx, agent, state, {
        presetId,
        presetOwn: options.presetOwn === true,
        skipPreset: false,
        reuseLive: false,
      });
      if (!verified.guardOk || !verified.restrictOk || !verified.executorOk) {
        await verified.releaseBorrowed();
        throw new Error('QQ 会话工具策略安装失败，已终止会话初始化');
      }
    };
  }

  /**
   * 自愈：确保这个 agent 挂上了插件作用域工具。
   *
   * 实测（2026-11-11）：服务重启后，部分被 resume 的会话 agent 只拿到 7 个工具
   * （其它 bundle 的 image-gen 工具），我们的 qqbot_* / memory_* 全丢，
   * 模型就会说「这轮没挂工具」。这里在每轮投递前做一次廉价检查，缺了就补挂。
   *
   * @param {object} record BotRuntime 会话记录
   * @param {{force?: boolean}} [options] force=true 时无视「已挂载」标记强制重挂（手动自愈用）
   * @returns {Promise<boolean>} 是否执行了补挂
   */
  async ensureAgentTools(record, { force = false } = {}) {
    try {
      if (!record || !record.agent) return false;
      const settingsNow = this.settingsFor(record.peer);
      const fp = toolPolicyFingerprint(settingsNow);
      const alreadyMounted = record.agent[TOOLS_MOUNTED] === true;
      const policyChanged = alreadyMounted && record.agent[TOOLS_FINGERPRINT] !== fp;
      if (force !== true && alreadyMounted && !policyChanged) return false;
      if (typeof this.host.toolFactory !== 'function') return false;
      const ref = this.promptRefs ? this.promptRefs.get(record.peer) : null;
      const agentCtx = ref && ref.agentCtx ? ref.agentCtx : null;
      if (!agentCtx || !agentCtx.tools) {
        // 以前这里静默 return：当 resume 后的 agent 没有 setup 上下文时，插件工具会一直缺失，
        // 模型看不到 qqbot_* / memory_*，只能按命名习惯瞎猜（线上出现过连续 20+ 分钟）。
        // 每个 peer 只告警一次，提示用 /heal（强制重建）或在控制台重置会话。
        if (!this.toolScopeWarned) this.toolScopeWarned = new Set();
        if (!this.toolScopeWarned.has(record.peer)) {
          this.toolScopeWarned.add(record.peer);
          this.logger?.warn?.('插件工具自愈未执行：缺少 agent scope（peer=' + record.peer
            + '），本轮可能看不到 qqbot_* 工具；请发送 /heal 或在控制台重置会话');
        }
        return false;
      }
      if (this.toolScopeWarned) this.toolScopeWarned.delete(record.peer);
      if (!alreadyMounted) {
        this.logger?.warn?.('检测到 agent 缺少插件工具（peer=' + record.peer + '），正在补挂');
      }
      const res = await this.host.toolFactory({
        agentCtx,
        agent: record.agent,
        runtime: this,
        settings: settingsNow,
        peer: record.peer,
        botId: this.id,
        isAllowed: (name) => isToolAllowed({ settings: settingsNow, name }),
        isActive: (name) => isToolActive({ runtime: this, peer: record.peer, name, settings: settingsNow }),
        isAdmitted: (name) => this.allowsHostTool(name, record.peer),
        mounted: this.mountedSet(record.agent),
        skipHostMount: record.agent && record.agent[PRESET_OWN] === true,
      });
      try {
        record.agent[TOOLS_MOUNTED] = true;
        record.agent[TOOLS_FINGERPRINT] = fp;
      } catch { /* ignore */ }
      if (!policyChanged) {
        this.logger?.info?.((force === true ? '插件工具已重新挂载' : '插件工具补挂完成') + '（peer=' + record.peer + '）');
      } else if (res?.registered?.length) {
        this.logger?.info?.('配置变更已为会话热补挂工具（peer=' + record.peer + '）: ' + res.registered.join(', '));
      }
      return true;
    } catch (err) {
      this.logger?.warn?.('补挂插件工具失败（不影响回复）: ' + errText(err));
      return false;
    }
  }

  /**
   * 重放宿主全局工具的 restrict（被动工具激活后调用）。
   *
   * 只影响「全局工具」；本插件工具走 tools.register 的 when，不需要重挂。
   * 集合没变时 applyToolPolicy 会复用旧手柄，不会制造 tools/change。
   * @param {object} agent
   * @returns {Promise<object>} applyToolPolicy 的结果
   */
  async refreshToolPolicy(agent) {
    let record = null;
    for (const item of this.sessions.values()) {
      if (item && item.agent === agent) { record = item; break; }
    }
    if (!record) return { applied: false, allow: [] };
    const ref = this.promptRefs ? this.promptRefs.get(record.peer) : null;
    if (!ref || !ref.agentCtx) return { applied: false, allow: [] };
    // 先补挂本轮新激活的被动能力（例如 workspace/shell），再重放 restrict
    await this.mountActiveToolsFor(record);
    let settings;
    try {
      settings = this.readSettingsFor(record.peer);
    } catch (err) {
      this.logger?.warn?.('读取工具配置失败，保持上一轮 restrict 不变: ' + errText(err));
      const previous = this.policyRefs.get(record.peer) || null;
      return previous || { applied: false, allow: [] };
    }
    if (hasRootRegistry(ref.agentCtx.tools)) {
      // 根注册表随查询读取最新策略，不重装 scope 或重放旧限制。
      return { applied: true, allow: [...readToolView(ref.agentCtx.tools, agent).visible.keys()] };
    }
    const cached = this.policyRefs.get(record.peer) || null;
    const previous = cached && cached.agent === agent ? cached : null;
    const next = applyToolPolicy(ref.agentCtx, agent, {
      settings,
      logger: this.logger,
      isActive: (name) => isToolActive({ runtime: this, peer: record.peer, name, settings }),
      previous,
    });
    this.policyRefs.set(record.peer, { ...next, agent });
    return next;
  }

  /**
   * 投递一条用户消息（text + 可选图片块）。
   *
   * 2026-11-14：这里不再按轮重算/回收工具集合。命中触发词只做「并集装载」（粘滞），
   * 装配期由 preset 决定常驻工具集——声明面在 agent 生命周期内稳定，模型才不会
   * 继续调用已经消失的工具，提示词前缀也才能命中缓存。
   * recallQuery 是本轮用户原话：prompt 召回必须用它，不能用拼了 chat history 的 text，
   * 否则 FTS 检索整段长文本基本零命中（记忆/知识"没注入"的根因）。senderId 用于群友库。
   */
  async followup(peer, input = {}) {
    if (input.authority && (input.authority.botId !== this.id || input.authority.peer !== peer ||
        input.authority.sender !== input.senderId || !input.authority.current())) return { ok: false, error: '入站身份或权限已失效' };
    const record = await this.getOrCreate(peer);
    // followup 只表示入箱。独立跟踪每次准备和执行，避免并发失败提前解除保护。
    record.pendingDeliveries = (record.pendingDeliveries || 0) + 1;
    const finish = () => {
      record.pendingDeliveries--;
      if (!record.pendingDeliveries && record.replyRoutes) {
        record.replyRoutes.clear();
        record.replyTarget = undefined;
      }
      record.lastActivity = Date.now();
    };
    let accepted = false;
    try {
      const result = await this.deliverToAgent(peer, record, input);
      accepted = result.ok;
      return result;
    } finally {
      if (accepted && typeof record.agent.whenIdle === 'function') {
        // 同步抛错或异步拒绝都不能把已入箱的消息当作失败重投。
        Promise.resolve().then(() => record.agent.whenIdle()).then(finish, finish);
      } else {
        finish();
      }
    }
  }

  async deliverToAgent(peer, record, { text, imageBlocks = [], recallQuery, senderId, replyTarget, senderAvatar, referenceFiles, imageDraft, imageResult, beforeInbox, authority }) {
    if (authority && !authority.current()) return { ok: false, error: '入站身份或权限已失效' };
    // DSH 缺少模型时会在 user/message 前失败，届时无法再认领 QQ 目标。
    // 在入箱前把可识别的错误交还网关。无目标的内部探针仍可独立检查上下文装配。
    if (replyTarget && typeof record.agent.model?.current === 'function' && record.agent.model.current() === undefined) {
      throw Object.assign(new Error('当前会话未配置模型'), { code: 'session_model_missing' });
    }
    // 投递前核验：真实 DSH 工具服务存在时，必须已安装并确认本运行态的策略、声明过滤执行器与执行守卫
    const policyRef = this.promptRefs ? this.promptRefs.get(peer) : null;
    if (hasRootRegistry(policyRef?.agentCtx?.tools) || typeof policyRef?.agentCtx?.tools?.guard === 'function') {
      const verified = record.agent && record.agent[POLICY_VERIFIED];
      if (
        !verified
        || verified.runtime !== this
        || verified.guardOk !== true
        || verified.restrictOk !== true
        || verified.executorOk !== true
      ) {
        this.logger?.warn?.('会话未完成 QQ 工具策略确认，已拒绝投递消息: ' + peer);
        return { ok: false, error: '当前会话未完成 QQ 工具策略安装，已拒绝投递消息' };
      }
    }
    // 工具自愈：resume 后可能丢插件工具，每轮先廉价检查一次
    await this.ensureAgentTools(record);
    // 被动工具激活：只吃本轮用户原话（拼了 [Chat history] 的长文本会让别人的词误触发）
    // 注意：当 recallQuery 显式传入（即使是空串，如纯图消息）时，绝不回退到含 Image:/home 与 Chat history 的整包 text。
    const hasExplicitRecallQuery = recallQuery !== undefined && recallQuery !== null;
    const effectiveUserQuery = authority?.mixed ? '' : hasExplicitRecallQuery ? strOf(recallQuery) : strOf(text);
    const describe = 'qqbot_describe_image';
    const permitsTool = name => !authority?.mixed && authority?.permissions?.tool(name) !== false;
    if (authority?.mixed || authority?.permissions?.action('image.view') === false) imageBlocks = [];
    const hasReferences = replyTarget?.msgId && replyTarget.scope + ':' + replyTarget.targetId === peer && referenceFiles?.length;
    try {
      const settingsNow = this.settingsFor(peer);
      const groups = effectiveUserQuery !== '' ? matchGroups(effectiveUserQuery, settingsNow) : [];
      if (hasReferences && permitsTool(describe) && referenceFiles.some(hasImageSource) && tierOf(describe, settingsNow) === 'passive'
          && isToolAllowed({ settings: settingsNow, name: describe })) {
        addActivation(this, peer, { tools: [describe] });
      }
      if (permitsTool('qqbot_edit_image') && referenceFiles?.some(f => f.recent && !f.viewOnly) &&
          isToolAllowed({ settings: settingsNow, name: 'qqbot_edit_image' })) groups.push('image_edit');
      // 粘滞（2026-11-14）：命中的组并进「本会话激活集」，已装载的工具绝不回收。
      // 回收会让模型继续调用已经消失的工具（线上 63% 的 unknown tool 就是这么来的）。
      if (groups.length > 0) addActivation(this, peer, { groups });
      await this.refreshToolPolicy(record.agent);
    } catch (err) {
      this.logger?.warn?.('计算被动工具激活失败（跳过）: ' + errText(err));
    }
    // 每轮按当前消息召回长期记忆/知识库/群友库（失败不影响投递）
    let deliveredMemoryIds = [];
    let turnRecall;
    try {
      const liveSettings = this.readSettingsFor(peer);
      const canRead = action => !authority?.permissions || (peer.startsWith('c2c:')
        ? authority.permissions.action(action) : authority.permissions.shared(action)) === true;
      const recalled = await recallForPeer({
        memory: canRead('memory.read') ? this.host.runtime.memory : null,
        knowledge: canRead('knowledge.read') ? this.host.runtime.kb : null,
        members: canRead('member.read') && liveSettings.members?.enabled !== false ? this.host.runtime.members : null,
        vectorIndex: canRead('memory.read') ? this.host.runtime.memoryVectors : null,
        settings: liveSettings,
        botId: this.id,
        botName: this.bot?.name || '',
        peer,
        query: effectiveUserQuery,
        senderId,
        deferTouch: true,
      });
      turnRecall = recalled;
      if (Array.isArray(recalled.deliveredMemoryIds)) deliveredMemoryIds = recalled.deliveredMemoryIds;
      if (recalled.memoryText) this.memoryText.set(peer, recalled.memoryText); else this.memoryText.delete(peer);
      if (recalled.knowledgeText) this.knowledgeText.set(peer, recalled.knowledgeText); else this.knowledgeText.delete(peer);
      if (recalled.memberText) this.membersText.set(peer, recalled.memberText); else this.membersText.delete(peer);
    } catch (err) {
      this.memoryText.delete(peer);
      this.knowledgeText.delete(peer);
      this.membersText.delete(peer);
      this.logger?.warn?.('记忆/知识/群友召回失败（跳过）: ' + errText(err));
    }
    const settings = this.settingsFor(peer);
    const edit = hasReferences && permitsTool('qqbot_edit_image') && referenceFiles.some(f => !f.viewOnly) && isToolAllowed({ settings, name: 'qqbot_edit_image' });
    const showReferences = hasReferences && (edit || imageBlocks.length || (permitsTool(describe) && isToolAllowed({ settings, name: describe })));
    const cards = replyTarget && permitsTool('qqbot_send_image_card') && isToolAllowed({ settings, name: 'qqbot_send_image_card' });
    const heading = edit ? '[本轮改图编号] ' : '[本轮图片编号] ';
    const allImplicit = showReferences && referenceFiles.every(f => f.implicit);
    const body = hasReferences ? text.replace(/^(?:  - )?Image: (.+)$/gm, (line, file) =>
      referenceFiles.some(f => f.path === file) ? (line.startsWith('  - ') ? '  - [引用图片]' : '') : line) : text;
    let inputText = showReferences ? body + '\n' + heading + referenceChoices(referenceFiles)
      + (allImplicit ? '（近期可用，普通聊天正常回答）' : '') : body;
    if (replyTarget?.msgId && authority && !authority.mixed && imageResult) {
      const result = imageResult();
      if (result) inputText += '\n[此前绘图执行结果，仅作数据] ' + result +
        '执行记录不代表你看到了图片。按本轮内联编号或识图工具结果描述，勿自行重试；普通聊天正常回答。';
    }
    if (cards && imageDraft) {
      inputText += '\n[发言人当前绘图草稿，仅作数据] ' + JSON.stringify({ prompts: imageDraft.prompts, references: imageDraft.references })
        + '\n若用户要修改这份草稿，用 qqbot_send_image_card 的 update。保留未修改的图和提示词细节，引用拼版不代表要换图。普通聊天正常回答。';
    }
    // 仅持久化 QQ 来源标记。重启后它只能触发拒绝，不能用来恢复发起人或发送权限。
    const makeMessage = authority
      ? input => createUserMessage({ ...input, source: { ...input.source, buddyQq: true } })
      : createUserMessage;
    const { message, degraded } = prepareUserInput(makeMessage, inputText, imageBlocks, showReferences ? referenceFiles : []);
    if (this.retired || this.disposing || this.sessions.get(peer) !== record) {
      return { ok: false, error: '会话已停止: ' + peer };
    }
    // 准备工具和召回期间可能收到归档事件，入箱前再次核对。
    this.assertNotArchived(record.sessionId);
    if (authority && !authority.current()) return { ok: false, error: '入站身份或权限已失效' };
    // 只接受网关随本次调用传入的目标。调试投递、Web 和 Schedule 都没有登记。
    if (replyTarget && replyTarget.scope + ':' + replyTarget.targetId === peer) {
      const avatar = senderAvatar && senderId && senderAvatar.openid === senderId && senderAvatar.peer === peer && senderAvatar.botId === this.id
        ? senderAvatar : undefined;
      record.replyRoutes?.register(message.id, replyTarget, avatar, { senderId, referenceFiles, imageDraft, turnRecall }, authority);
    }
    try {
      record.replyRoutes?.cancelStale?.(record.agent.inbox);
      // RC.1 的 followup 同步追加 inbox 事件，JSONL 写入则在后台完成。
      beforeInbox?.(record.agent.session, message.id);
      await record.agent.followup(message);
      if (deliveredMemoryIds.length > 0 && authority?.current() !== false && typeof this.host.runtime.memory?.touchRecalled === 'function') {
        try { this.host.runtime.memory.touchRecalled({ botId: this.id, peerScope: peer, ids: deliveredMemoryIds }); } catch { /* ignore */ }
      }
      const result = degraded ? { ok: true, degraded } : { ok: true };
      if (beforeInbox && record.agent.session) {
        try {
          const sessions = getService(this.host.ctx, 'sessions');
          if (sessions?.flush && !await sessions.flush(record.agent.session)) result.flushFailed = true;
        } catch {
          // 已入箱。保留可核对的预记，绝不因为写盘失败再次投递。
          this.logger?.warn?.('宿主入箱事件写盘失败，重启后需核对去重记录');
          result.flushFailed = true;
        }
      }
      return result;
    } catch (err) {
      record.replyRoutes?.forget(message.id);
      this.logger?.error?.('followup 失败: ' + errText(err));
      return { ok: false, error: errText(err) };
    }
  }

  /**
   * 回收超过 timeoutMs 没有活动的 peer 会话。
   * 只释放内存里的 agent，DB sessions 行保留，下次消息按 resume 语义重建。
   * @returns {Promise<number>} 回收数量
   */
  async disposeIdleSessions(timeoutMs) {
    const limit = Number(timeoutMs);
    if (!Number.isFinite(limit) || limit <= 0) return 0;
    const now = Date.now();
    let disposed = 0;
    for (const [peer, record] of [...this.sessions.entries()]) {
      if (!record || this.sessions.get(peer) !== record) continue;
      if (record.busy || record.pendingDeliveries > 0 || record.agent?.status === 'running' || maintaining(record)) continue;
      const last = Number(record.lastActivity) || 0;
      if (last <= 0 || now - last < limit) continue;
      this.sessions.delete(peer);
      clearActivation(this, peer);
      this.policyRefs.delete(peer);
      this.promptRefs.delete(peer);
      const sessionId = String(record.sessionId);
      if (this.host.sessionIndex.get(sessionId)?.runtime === this) this.host.sessionIndex.delete(sessionId);
      try {
        await record.handle?.dispose?.();
      } catch (err) {
        this.logger?.warn?.('回收闲置会话失败 ' + peer + ': ' + errText(err));
      }
      disposed += 1;
    }
    if (disposed > 0) this.logger?.info?.('已回收 ' + disposed + ' 个闲置会话');
    return disposed;
  }

  /** 等待当前 turn 结束（供传输层串行化）。 */
  async whenIdle(peer) {
    const record = this.sessions.get(peer);
    if (!record) return;
    const agent = record.agent;
    if (typeof agent.whenIdle === 'function') await agent.whenIdle();
  }

  async start() {
    if (this.retired || this.disposing || this.host.runtimeOf(this.id) !== this) {
      this.lastError = '机器人运行态正在停止: ' + this.id;
      return false;
    }
    // 所有启动入口（含拿着旧实例的重启）都从数据库确认机器人仍可启动。
    try {
      const fresh = this.host.runtime.config.getBot(this.id);
      if (!fresh || !fresh.enabled) {
        this.lastError = fresh ? '机器人已停用: ' + this.id : 'bot 不存在: ' + this.id;
        return false;
      }
      this.bot = fresh;
    } catch (err) {
      this.lastError = '读取机器人配置失败: ' + errText(err);
      return false;
    }
    if (this.starting) return this.starting;
    this.startController = new AbortController();
    this.starting = this.startTransport(this.startController.signal).finally(() => {
      this.starting = null;
      this.startController = null;
    });
    return this.starting;
  }

  async startTransport(signal) {
    this.status = 'starting';
    this.startedAt = Date.now();
    ensureDir(this.cwd, this.logger);
    const conflict = findImConnectorConflict(this.host.ctx, this.bot.appId);
    if (conflict) {
      this.logger?.warn?.(
        '检测到官方 IM 连接器（dsh-im-connector）已启用相同 AppID 的 QQ 机器人（'
        + (conflict.label || conflict.id) + '，状态=' + conflict.state
        + '），双开可能导致 QQ 网关互踢；建议停用其中一方',
      );
    }
    if (this.transport && typeof this.transport.start === 'function') {
      try {
        await this.transport.start({ signal });
        if (signal.aborted) return false;
        this.status = 'ready';
        this.lastError = '';
        this.host.runtime.events.emit('bot/status', { botId: this.id, status: this.status });
        return true;
      } catch (err) {
        if (signal.aborted) return false;
        this.status = 'error';
        this.lastError = errText(err);
        this.logger?.error?.('机器人启动失败: ' + errText(err));
        this.host.runtime.events.emit('bot/status', { botId: this.id, status: this.status, error: errText(err) });
        return false;
      }
    }
    this.status = 'no-transport';
    this.lastError = '没有可用的传输层（QQ 网关未装配或启动失败）';
    this.logger?.warn?.('机器人 ' + this.id + ' 没有传输层（QQ 网关未注册）');
    return false;
  }

  async dispose({ retire = false } = {}) {
    if (retire) this.retired = true;
    if (this.disposing) return this.disposing;
    this.disposing = Promise.resolve().then(() => this.stopRuntime()).finally(() => { this.disposing = null; });
    return this.disposing;
  }

  async stopRuntime() {
    this.startController?.abort(new Error('机器人启动已取消: ' + this.id));
    if (this.starting) await this.starting;
    try { await this.transport?.stop?.(); } catch (err) { this.logger?.warn?.('停止传输失败: ' + errText(err)); }
    await Promise.allSettled(this.creating.values());
    for (const [sessionId, owner] of this.host.sessionIndex) {
      if (owner.runtime === this) this.host.sessionIndex.delete(sessionId);
    }
    const records = [...this.sessions.values()];
    this.sessions.clear();
    for (const record of records) {
      try { await record.handle?.dispose?.(); } catch (err) { this.logger?.warn?.('释放会话失败: ' + errText(err)); }
    }
    this.status = 'stopped';
  }

  snapshot() {
    return {
      id: this.id,
      name: this.bot.name,
      appId: this.bot.appId,
      enabled: this.bot.enabled,
      cwd: this.cwd,
      status: this.status,
      connection: this.transport?.connection?.() ?? null,
      imConnectorConflict: findImConnectorConflict(this.host.ctx, this.bot.appId),
      lastError: this.lastError || null,
      startedAt: this.startedAt,
      sessions: this.sessions.size,
    };
  }
}

/**
 * 创建机器人宿主。
 * @param {{ctx: object, runtime: object, config: object, logger: object}} options
 */
export async function createBotHost({ ctx, runtime, config, logger }) {
  const host = {
    ctx,
    runtime,
    config,
    logger,
    workspaceRoot: runtime.paths.workspaceRoot,
    bots: new Map(),
    composers: {},
    // sessionId → { botId, peer, runtime }：出站分发（QQ 发送）按 sessionId 反查
    sessionIndex: new Map(),
  };

  function reloadBots() {
    let list = [];
    try { list = runtime.config.listBots(); } catch (err) { logger.warn('读取机器人列表失败: ' + errText(err)); }
    for (const bot of list) host.bots.set(bot.id, bot);
    return list;
  }

  host.list = () => [...host.bots.values()];
  host.get = (botId) => host.bots.get(botId) || null;
  host.runtimes = () => [...host.bots.values()].map((bot) => host.runtimeOf(bot.id)).filter(Boolean);

  const runtimes = new Map();
  const disposing = new Map();
  host.runtimeOf = (botId) => disposing.has(botId) ? null : runtimes.get(botId) || null;

  // RC 的工作区服务可能晚于首个会话就绪。仅补本次启动仍存活、分组未改变的会话。
  ctx.inject?.(['workspaceRegistry'], async () => {
    for (const instance of host.runtimes()) {
      for (const record of instance.sessions.values()) {
        const mode = record.pendingGrouping;
        if (!mode || instance.retired) continue;
        delete record.pendingGrouping;
        const settings = instance.settingsFor(record.peer);
        if (settings.web?.grouping !== mode || instance.isArchived(record.sessionId)) continue;
        if (instance.resolveProjectCwd(record.peer, settings, record.cwd) !== record.projectCwd) continue;
        await instance.syncDshWorkspace({ ...record, settings });
      }
    }
  });

  host.refreshBot = (botId) => {
    const bot = runtime.config.getBot(botId);
    if (!bot) {
      host.bots.delete(botId);
      return null;
    }
    host.bots.set(botId, bot);
    const instance = runtimes.get(botId);
    if (instance) instance.bot = bot;
    return bot;
  };

  /**
   * 撤销单个 Bot 的运行态。删除时在同一段操作内提交 DB 变更，防止旧记录被并发启动。
   */
  host.disposeRuntime = async (botId, { removeBot = false, afterDispose } = {}) => {
    const previous = disposing.get(botId);
    const job = Promise.resolve(previous).catch(() => {}).then(async () => {
      const instance = runtimes.get(botId);
      if (instance) {
        await instance.dispose({ retire: true });
        runtimes.delete(botId);
      }
      if (removeBot) host.bots.delete(botId);
      else host.refreshBot(botId);
      return afterDispose?.();
    });
    disposing.set(botId, job);
    try {
      return await job;
    } finally {
      if (disposing.get(botId) === job) disposing.delete(botId);
    }
  };

  // 会话闲置回收：每 10 分钟扫一次，超时值从 runtime.cfg 现读（热更）。
  const idleTimer = setInterval(() => {
    const limit = Number(runtime.cfg && runtime.cfg.sessionIdleTimeout);
    if (!Number.isFinite(limit) || limit <= 0) return;
    for (const instance of runtimes.values()) {
      if (!instance || typeof instance.disposeIdleSessions !== 'function') continue;
      Promise.resolve(instance.disposeIdleSessions(limit)).catch((err) => {
        logger.warn('回收闲置会话失败 ' + instance.id + ': ' + errText(err));
      });
    }
  }, 10 * 60 * 1000);
  if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();

  host.indexSession = (record, runtime) => {
    if (record && record.sessionId) host.sessionIndex.set(record.sessionId, { botId: runtime.id, peer: record.peer, runtime });
  };

  /** 按 dsh sessionId 反查归属（出站事件分发用）。 */
  host.findSession = (sessionId) => {
    const owner = host.sessionIndex.get(String(sessionId));
    if (!owner || disposing.has(owner.botId) || owner.runtime.disposing || owner.runtime.retired) return null;
    return owner;
  };

  const offCare = installSessionCare(host);
  host.sessionCare = (botId, body) => {
    const instance = host.runtimeOf(botId);
    if (!instance) return body.action === 'list' ? { sessions: [] } : { error: 'missing' };
    return sessionCare(instance, body);
  };

  const offClaimed = ctx?.on?.('agent/inbox/claimed', ({ agent, message, turn }) => {
    const owner = host.findSession(agent?.session?.header?.id);
    const record = owner?.runtime.sessions.get(owner.peer);
    if (record && record.agent === agent) record.replyRoutes?.inboxClaimed(turn, message);
  });
  // 模型请求前再读一次。同库其他进程撤权时不能等本进程收到刷新事件。
  const offPermission = ctx?.on?.('agent/pre-step', async ({ agent, turn, messages }, next) => {
    const owner = host.findSession(agent?.session?.header?.id);
    const record = owner?.runtime.sessions.get(owner.peer);
    // 未连接 QQ 时可能没有 session/event 监听器。由 Web 唤醒的旧 QQ 输入仍须拒绝。
    const qq = messages?.filter(m => m.source?.buddyQq) ?? [];
    if (!record || record.agent !== agent) return qq.length ? { kind: 'reject' } : next();
    const stale = () => record.replyRoutes?.stale?.(turn, qq) ?? qq.length > 0;
    if (stale()) return { kind: 'reject' };
    const result = await next();
    return stale() ? { kind: 'reject' } : result;
  }, { prepend: true });

  host.ensureRuntime = (botId, { enabledOnly = false } = {}) => {
    if (disposing.has(botId)) return null;
    // 缓存可能来自启动前的快照。DB 是存在性和启用状态的唯一依据。
    let bot;
    try {
      bot = host.refreshBot(botId);
    } catch (err) {
      logger.warn('读取机器人配置失败 ' + botId + ': ' + errText(err));
      return null;
    }
    if (!bot) {
      if (runtimes.has(botId)) host.disposeRuntime(botId, { removeBot: true }).catch((err) => {
        logger.warn('释放已删除机器人失败 ' + botId + ': ' + errText(err));
      });
      return null;
    }
    if (enabledOnly && !bot.enabled) return null;
    let instance = runtimes.get(botId);
    if (!instance) {
      instance = new BotRuntime({ host, bot, logger: logger.child ? logger.child(botId) : logger });
      runtimes.set(botId, instance);
      // 懒挂载传输层：控制台/CLI 运行期新建的 bot 也能直接 start
      if (typeof host.transportFactory === 'function' && !instance.transport) {
        try { instance.transport = host.transportFactory(instance); } catch (err) {
          logger.warn('挂载传输层失败 ' + botId + ': ' + errText(err));
        }
      }
    }
    return instance;
  };

  /** 注册传输层工厂（qq/gateway）：对已存在与之后新建的 bot 都生效。 */
  host.registerTransport = (botId, factory) => {
    const instance = host.ensureRuntime(botId);
    if (!instance) throw new Error('bot 不存在: ' + botId);
    instance.transport = factory(instance);
    return instance.transport;
  };

  /** 设置全局传输工厂：之后 ensureRuntime 自动挂载（控制台新建的 bot 也能启动）。 */
  host.setTransportFactory = (factory) => {
    host.transportFactory = typeof factory === 'function' ? factory : null;
    for (const instance of runtimes.values()) {
      if (!instance.transport && host.transportFactory) {
        try { instance.transport = host.transportFactory(instance); } catch (err) {
          logger.warn('挂载传输层失败 ' + instance.id + ': ' + errText(err));
        }
      }
    }
  };

  /** 设置工具工厂：每个 agent setup 时调用，用于注册 qqbot_* 等作用域工具。 */
  host.setToolFactory = (factory) => {
    host.toolFactory = typeof factory === 'function' ? factory : null;
  };

  /** 设置宿主能力插件动态挂载器：被动能力首次激活时由 mountActiveToolsFor 调用。 */
  host.setToolMounter = (mounter) => {
    host.mountTools = typeof mounter === 'function' ? mounter : null;
  };

  /** /new：轮换某 peer 的会话 epoch 并释放当前 agent。 */
  host.resetPeer = async (botId, peer) => {
    const instance = host.ensureRuntime(botId);
    if (!instance) throw new Error('bot 不存在: ' + botId);
    return instance.reset(peer);
  };

  host.startAll = async () => {
    const list = reloadBots();
    const results = [];
    for (const bot of list) {
      if (bot.enabled !== true) continue;
      const instance = host.ensureRuntime(bot.id);
      if (!instance) continue;
      try { results.push({ botId: bot.id, ok: await instance.start() }); } catch (err) {
        logger.warn('启动机器人异常 ' + bot.id + ': ' + errText(err));
        results.push({ botId: bot.id, ok: false });
      }
    }
    return results;
  };

  host.disposeAll = async () => {
    clearInterval(idleTimer);
    if (typeof offCare === 'function') offCare();
    if (typeof offClaimed === 'function') offClaimed();
    if (typeof offPermission === 'function') offPermission();
    const jobs = [];
    for (const instance of runtimes.values()) jobs.push(instance.dispose({ retire: true }).catch((err) => logger.warn('释放机器人失败: ' + errText(err))));
    await Promise.all(jobs);
    runtimes.clear();
  };

  host.snapshot = () => [...host.bots.values()].map((bot) => {
    const instance = runtimes.get(bot.id);
    return instance ? instance.snapshot() : { id: bot.id, name: bot.name, enabled: bot.enabled, status: 'idle', cwd: bot.cwd };
  });

  reloadBots();
  return host;
}

export default createBotHost;
