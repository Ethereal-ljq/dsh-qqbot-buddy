/**
 * host/tool-mounts —— 按「工具策略」（能力开关 + 白名单/黑名单）挂载宿主工具插件到当前 agent scope。
 *
 * 为什么不放进 cordis.patch.yml 的 preset：挂载是**按 agent** 的（不同配置档策略不同），
 * preset 是全局的；v1 已验证 agentCtx.plugin() 这条路可热挂载且随 agent 生命周期释放。
 *
 * 继承自 preset 的工具由 tools.restrict() 过滤。动态挂载的工具在 agent 自身作用域，
 * 0.2 使用 when，0.3 根注册表控制声明和执行，另按相同策略过滤 guidance。
 * 挂载失败只 warn（工具不可用，但不影响对话）。
 */
import { capabilityOfTool, isToolAllowed, tierOf } from '../tools/catalog.js';
import { errText, getService } from './services.js';
import { hasRootRegistry, mountWebGuidance } from './tool-registry.js';

const M = {
  fs: '@deepseek-ai/dsh-tool-fs',
  fsSearch: '@deepseek-ai/dsh-tool-fs-search',
  web: '@deepseek-ai/dsh-tool-web',
  skill: '@deepseek-ai/dsh-tool-skill',
  bash: '@deepseek-ai/dsh-tool-bash',
  jobs: '@deepseek-ai/dsh-tool-jobs',
};

/**
 * 能力 → 需要挂载的宿主插件。
 * tools：该模块注册的工具名（用于按策略决定是否挂载/逐项开启）；
 * buildConfig(allowed)：按放行判据生成插件配置（宿主插件自己的开关字段）。
 */
export const CAPABILITY_MOUNTS = {
  workspace: [
    {
      moduleName: M.fs,
      tools: ['read', 'read_image', 'write', 'edit', 'apply_patch'],
      buildConfig: (allowed) => ({
        read: allowed('read'),
        readImage: allowed('read_image'),
        write: allowed('write'),
        edit: allowed('edit'),
        applyPatch: allowed('apply_patch'),
      }),
    },
    {
      // fs-search 没有逐项配置开关，glob/grep 在注册时各自检查准入。
      moduleName: M.fsSearch,
      tools: ['glob', 'grep'],
      buildConfig: () => ({ sampleOverCapGlobResults: false }),
    },
  ],
  web: [{
    moduleName: M.web,
    tools: ['web_search', 'web_fetch'],
    buildConfig: (allowed) => ({ search: allowed('web_search'), fetch: allowed('web_fetch') }),
  }],
  skills: [{
    moduleName: M.skill,
    tools: ['skill'],
    buildConfig: () => ({ catalogDescriptionMaxLength: 160 }),
  }],
  shell: [{
    moduleName: M.bash,
    tools: ['bash', 'pwsh'],
    buildConfig: () => ({ enableRunInBackground: true, promoteOnTimeout: true }),
  }],
  jobs: [{
    moduleName: M.jobs,
    tools: ['job_list', 'job_output', 'job_kill'],
    // shell 也需要这个模块提供后台任务控制器。入口工具仍各自检查准入。
    companionOf: M.bash,
  }],
};

const TOOL_NAMES_BY_MODULE = new Map(Object.values(CAPABILITY_MOUNTS).flat().map((item) => [item.moduleName, item.tools]));
const mountProgress = new WeakMap();

function defaultResolve(spec) {
  return import.meta.resolve(spec);
}

/** 在插件及其子插件的上下文中保留宿主注册的生命周期，并加上 agent 的准入条件。 */
function withToolAdmission(agentCtx, toolNames, isAdmitted) {
  if (typeof agentCtx.extend !== 'function') return agentCtx;
  return agentCtx.extend({
    get tools() {
      const tools = this.get('tools', false);
      if (!tools) return tools;
      return new Proxy(tools, {
        get(target, key) {
          if (key === 'register') {
            return (definition, options) => {
              if (typeof tools.setRoot === 'function') {
                // 0.3 根据注册项生成指导段，早于根注册表过滤；共享段只保留已激活的名称。
                const guidance = definition.guidance;
                if (!guidance) return tools.register(definition);
                const text = names => {
                  const active = names.filter(name => isAdmitted(name));
                  if (!active.length) return '';
                  return typeof guidance.text === 'function' ? guidance.text(active) : guidance.text;
                };
                return tools.register({ ...definition, guidance: { ...guidance, text } });
              }
              const when = options?.when;
              return tools.register(definition, {
                ...options,
                when: (context) => isAdmitted(definition.name) && (when ? when(context) : true),
              });
            };
          }
          if (key === 'get') {
            return (name, scope, toolSet) => {
              if (scope !== undefined && Array.isArray(toolNames) && toolNames.includes(name) && !isAdmitted(name)) return undefined;
              return tools.get(name, scope, toolSet);
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  });
}

/** 进程级缓存：本机已安装、可按需动态挂载的宿主工具名集合。 */
let cachedMountableTools = null;

/**
 * 探测本机已安装、可按需动态挂载的宿主能力插件所提供的工具名集合。
 *
 * 背景：全组「被动档」的宿主插件（fs / fs-search / bash / jobs）在 preset 装配期
 * 刻意不挂载（省掉 schema 与 tool:* 散文），挂载前它们不在 `view.knownNames` 里。
 * 如果索引与 qqbot_enable 只认 `view.knownNames`，会把它们误判为“本机未安装”导致死锁。
 * 用 `import.meta.resolve` 做无副作用同步解析（不执行模块）并做进程级缓存。
 *
 * @param {{resolve?: (spec: string) => string, fresh?: boolean, agentCtx?: object}} [options]
 * @returns {Set<string>}
 */
export function mountableToolNames({ resolve = defaultResolve, fresh = false, agentCtx } = {}) {
  const useCache = !fresh && resolve === defaultResolve;
  let installed = useCache ? cachedMountableTools : null;
  if (installed === null) {
    installed = new Set();
    for (const [moduleName, toolNames] of TOOL_NAMES_BY_MODULE) {
      try {
        const resolved = resolve(moduleName);
        if (typeof resolved === 'string' && resolved !== '') {
          for (const name of toolNames) installed.add(name);
        }
      } catch { /* package not installed */ }
    }
    if (useCache) cachedMountableTools = installed;
  }
  const available = new Set(installed);
  if (agentCtx && !getService(agentCtx, 'jobs')) {
    for (const name of TOOL_NAMES_BY_MODULE.get(M.jobs)) available.delete(name);
  }
  return available;
}

/**
 * 根据生效设置计算挂载计划。
 * @param {object} settings
 * @param {{isAllowed?:Function, isActive?:Function}} [options]
 *   isAllowed 策略放行判据（默认 isToolAllowed）；决定模块内逐工具 config 开关；
 *   isActive 给定时要求模块内至少有一个「常驻/已激活」工具才触发挂载（但一旦挂载，
 *            模块内逐工具 config 仍按 isAllowed 一次配齐，避免半挂载后被 mounted 集合锁死）
 * @returns {Array<{capability:string, moduleName:string, config:object}>}
 */
export function mountPlan(settings, options = {}) {
  const allowed = typeof options.isAllowed === 'function'
    ? options.isAllowed
    : (name) => isToolAllowed({ settings, name });
  const isActive = typeof options.isActive === 'function' ? options.isActive : null;
  const plan = [];
  for (const [capability, mounts] of Object.entries(CAPABILITY_MOUNTS)) {
    for (const mount of mounts) {
      const toolNames = mount.tools;
      const companion = mount.companionOf && plan.some((item) => item.moduleName === mount.companionOf);
      // 模块里至少要有一个「常驻/已激活」工具才触发挂载；
      // 未激活的被动模块留到触发词 / qqbot_enable 后再动态挂载，避免全量 schema/散文注入。
      // 无激活判据的能力计划里，控制器仍只跟随 shell。
      const wantsTool = toolNames.some((name) => allowed(name) && (isActive ? isActive(name) : !mount.companionOf));
      if (!companion && !wantsTool) continue;
      // 能力开关仍是粗粒度总闸：显式 allow 可越过（见 catalog.isToolAllowed）
      const config = typeof mount.buildConfig === 'function'
        ? mount.buildConfig((name) => (toolNames.includes(name) ? allowed(name) : false))
        : (mount.config || {});
      const activeCapabilities = [...new Set(
        toolNames
          .filter((name) => allowed(name) && (!isActive || isActive(name)))
          .map((name) => capabilityOfTool(name))
          .filter(Boolean),
      )];
      plan.push({ capability, capabilities: activeCapabilities, moduleName: mount.moduleName, config });
    }
  }
  return plan;
}

/**
 * 装配期计划：只包含「有常驻档工具」的宿主工具插件（preset 用）。
 * 被动档工具不在装配期声明，等 qqbot_enable 点亮后再动态挂载。
 * @param {object} settings 生效设置
 * @returns {Array<{capability:string, moduleName:string, config:object}>}
 */
export function activeMountPlan(settings) {
  return mountPlan(settings, { isActive: (name) => tierOf(name, settings) === 'active' });
}

/**
 * 挂载本 agent 需要的工具插件。
 *
 * 2026-11-12 两档改造：只有「此刻真的可能需要用」的工具模块才挂——
 * 工具的官方散文段是插件挂载时注册到 **agent scope** 的，不挂就没有散文，
 * 也就不会出现「提示词教模型用一个没声明的工具」。
 * 被动能力在激活时由 refreshToolPolicy 再挂一次（mounted 集合防重复挂载）。
 *
 * @param {{agentCtx: object, settings: object, logger: object, isAllowed?: Function, isActive?: Function, isAdmitted?: Function,
 *   mounted?: Set<string>, importModule?: (spec: string) => Promise<any>}} args
 * @returns {Promise<string[]>} 本次新挂载的 moduleName
 */
export async function mountFeatureTools({
  agentCtx, settings, logger, isAllowed, isActive, isAdmitted, mounted, importModule,
} = {}) {
  if (!agentCtx || typeof agentCtx.plugin !== 'function') return [];
  const key = mounted instanceof Set ? mounted : agentCtx;
  let progress = mountProgress.get(key);
  if (!progress) {
    progress = { done: mounted instanceof Set ? mounted : new Set(), pending: new Map(), fibers: new Map() };
    mountProgress.set(key, progress);
  }
  const { done, pending, fibers } = progress;
  const mountedNow = [];
  const planOptions = {};
  if (typeof isAllowed === 'function') planOptions.isAllowed = isAllowed;
  if (typeof isActive === 'function') planOptions.isActive = isActive;
  const plan = mountPlan(settings, planOptions);
  const admit = isAdmitted ?? ((name) => (isAllowed ? isAllowed(name) : isToolAllowed({ settings, name }))
    && (!isActive || isActive(name)));
  const load = typeof importModule === 'function' ? importModule : (spec) => import(spec);
  for (const mount of plan) {
    const { moduleName, config } = mount;
    const configKey = JSON.stringify(config || {});
    if (done.has(moduleName)) {
      const prev = fibers.get(moduleName);
      if (!prev || prev.configKey === configKey || typeof prev.fiber?.dispose !== 'function') continue;
      // 多工具模块（如 dsh-tool-fs / dsh-tool-web）策略放宽时热重载配置，无需重开会话。
      try { await prev.fiber.dispose(); } catch (err) {
        logger?.warn?.('卸载旧工具模块 ' + moduleName + ' 失败，保留原挂载: ' + errText(err));
        continue;
      }
      done.delete(moduleName);
      fibers.delete(moduleName);
    }
    const inFlight = pending.get(moduleName);
    if (inFlight) {
      await inFlight;
      continue;
    }
    // 先登记 Promise，再启动加载。同步抛错也会释放占位，允许后续重试。
    const task = Promise.resolve().then(async () => {
      let fiber;
      try {
        const namespace = await load(moduleName);
        const pluginCtx = withToolAdmission(agentCtx, TOOL_NAMES_BY_MODULE.get(moduleName), admit);
        fiber = pluginCtx.plugin(namespace, config);
        if (fiber && typeof fiber.then === 'function') await fiber;
        if (moduleName === M.web && hasRootRegistry(fiber?.ctx?.tools)) {
          mountWebGuidance(fiber.ctx);
        }
        done.add(moduleName);
        fibers.set(moduleName, { configKey, fiber });
        return true;
      } catch (err) {
        try { await fiber?.dispose?.(); } catch (cleanupError) {
          logger?.warn?.('清理启动失败的工具插件 ' + moduleName + ': ' + errText(cleanupError));
        }
        logger?.warn?.('挂载工具插件失败 ' + moduleName + ': ' + errText(err));
        return false;
      }
    }).finally(() => pending.delete(moduleName));
    pending.set(moduleName, task);
    if (await task) mountedNow.push(moduleName);
  }
  return mountedNow;
}

export default mountFeatureTools;
