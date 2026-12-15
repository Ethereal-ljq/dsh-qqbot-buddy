/**
 * host/discovery —— 工具/技能发现（控制台「工具与技能」页的数据源）。
 *
 * 宿主全局工具视图只包含「全局注册」的工具；v2 的 fs/web/skill/bash 是**按 agent 挂载**的，
 * 插件工具也是 agent scope 注册的，所以全局视图几乎为空（只有一个 working_directory）。
 * 控制台需要的是「QQ 会话里可能出现的全部工具」，因此这里做三路合并：
 *   1) 插件自带工具（lib/tools/catalog.js 的 PLUGIN_TOOL_NAMES）；
 *   2) 能力挂载的宿主工具（CAPABILITY_TOOLS：fs/web/skill/bash…）；
 *   3) 宿主全局视图里的其它工具（MCP/第三方插件）；它们的可见性走 tools.restrict。
 * 技能：ctx.skills.list() 是异步的，控制台发现接口同步，因此缓存快照（refresh 预热）。
 */
import { readToolView } from './tool-registry.js';
import { getService, errText } from './services.js';
import { collectDiscovered, computePolicy } from './tools.js';
import {
  CAPABILITY_TOOLS, PLUGIN_TOOL_NAMES, groupOfTool, isClassifiedTier, isHostOnlyTool, isToolAllowed, tierOf,
} from '../tools/catalog.js';

function emptyName(name) {
  return typeof name !== 'string' || name === '';
}

export function createDiscovery({ ctx, runtime, logger, cwd } = {}) {
  // 控制台改 workspaceRoot 后热更：技能根扫描跟着新工作区走，不必重启 dsh。
  let skillCwd = cwd;
  let skillCache = [];
  let lastRefresh = 0;
  let refreshing = null;
  /** 上一次「刷新发现」时的工具名快照（用于 diff：新增 / 消失）。null = 还没刷过。 */
  let toolSnapshot = null;

  /** 宿主全局视图（同步）。 */
  function globalTools() {
    try {
      const tools = getService(ctx, 'tools');
      if (!tools) return [];
      return collectDiscovered(readToolView(tools));
    } catch (err) {
      logger?.warn?.('工具发现失败: ' + errText(err));
      return [];
    }
  }

  /** 当前配置档是否显式在 allow / deny / tiers 里提到了某工具（保留给用户可取消）。 */
  function explicitPolicyNames(settings) {
    const out = new Set();
    const tools = settings && settings.tools && typeof settings.tools === 'object' ? settings.tools : {};
    for (const name of Array.isArray(tools.allow) ? tools.allow : []) if (typeof name === 'string') out.add(name);
    for (const name of Array.isArray(tools.deny) ? tools.deny : []) if (typeof name === 'string') out.add(name);
    if (tools.tiers && typeof tools.tiers === 'object') {
      for (const name of Object.keys(tools.tiers)) out.add(name);
    }
    return out;
  }

  /**
   * 同步：QQ 会话可能出现工具的全集（带档位/分组；档位可被 Profile 覆盖）。
   * 默认从主清单中过滤掉宿主 Web/IDE 专属工具（canvas / working_directory / ask_user / plan / todo 等），
   * 除非当前配置档在 allow/deny/tiers 中显式引用了它们或传 includeHostOnly=true。
   */
  function list({ profileId, includeHostOnly = false } = {}) {
    const settings = settingsForProfile(profileId);
    const explicit = explicitPolicyNames(settings);
    const decorate = (item) => ({
      ...item,
      tier: tierOf(item.name, settings),
      group: groupOfTool(item.name) || null,
      classified: isClassifiedTier(item.name),
      hostOnly: isHostOnlyTool(item.name),
    });
    const out = new Map();
    for (const name of PLUGIN_TOOL_NAMES) {
      if (emptyName(name)) continue;
      out.set(name, { name, source: 'qqbot', restrictable: false, control: 'policy', capability: null, description: '' });
    }
    for (const [capability, names] of Object.entries(CAPABILITY_TOOLS)) {
      for (const name of names) {
        if (emptyName(name) || out.has(name)) continue;
        out.set(name, { name, source: 'host', restrictable: true, control: 'capability', capability, description: '' });
      }
    }
    for (const item of globalTools()) {
      if (out.has(item.name)) continue;
      if (!includeHostOnly && isHostOnlyTool(item.name) && !explicit.has(item.name)) continue;
      out.set(item.name, { ...item, control: 'global', capability: null });
    }
    return [...out.values()].map(decorate).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 同步：被发现层默认隐藏的宿主 Web/IDE 专属工具清单（供控制台底部折叠区按需排障查看）。 */
  function listHiddenHostTools({ profileId } = {}) {
    const settings = settingsForProfile(profileId);
    const explicit = explicitPolicyNames(settings);
    const out = [];
    const seen = new Set();
    for (const item of globalTools()) {
      if (!item || emptyName(item.name) || seen.has(item.name)) continue;
      if (!isHostOnlyTool(item.name) || explicit.has(item.name)) continue;
      seen.add(item.name);
      out.push({
        ...item,
        control: 'global',
        capability: null,
        tier: tierOf(item.name, settings),
        group: groupOfTool(item.name) || null,
        classified: isClassifiedTier(item.name),
        hostOnly: true,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * 异步：刷新发现（技能快照 + 工具名快照），并返回与上次相比的差异。
   *
   * 工具清单本身是同步派生（list()），这里额外记录快照是为了回答
   * 「刷新后有哪些工具新增 / 消失」——控制台「刷新发现」按钮用它提示管理员。
   * @returns {Promise<{ok:boolean, tools:number, skills:number, added:string[], removed:string[]}>}
   */
  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const skills = getService(ctx, 'skills');
        if (skills && typeof skills.list === 'function') {
          // skills.list() 返回数组（老契约是 {skills}），两种都兼容
          const lookup = skillCwd !== undefined ? { cwd: skillCwd } : {};
          const result = await skills.list(lookup);
          const entries = Array.isArray(result) ? result : (result && Array.isArray(result.skills) ? result.skills : []);
          skillCache = entries.map((entry) => ({
            name: String(entry && entry.name ? entry.name : ''),
            source: String(entry && entry.source ? entry.source : 'skill'),
            modelInvocable: entry?.invocation?.modelInvocable !== false,
            description: String(entry && entry.description ? entry.description : '').slice(0, 300),
          })).filter((entry) => entry.name !== '');
        } else {
          skillCache = [];
        }
        lastRefresh = Date.now();
      } catch (err) {
        logger?.warn?.('技能发现失败: ' + errText(err));
      } finally {
        refreshing = null;
      }
      // 工具快照 diff：第一次刷新只建基线，不报「全部新增」
      let names = [];
      try { names = list().map((item) => item.name); } catch { names = []; }
      const before = toolSnapshot;
      toolSnapshot = names;
      const afterSet = new Set(names);
      const beforeSet = new Set(before || []);
      const added = before ? names.filter((name) => !beforeSet.has(name)) : [];
      const removed = before ? before.filter((name) => !afterSet.has(name)) : [];
      return { ok: true, tools: names.length, skills: skillCache.length, added, removed };
    })();
    return refreshing;
  }

  /** 同步：技能快照。 */
  function listSkills() {
    return skillCache.slice();
  }

  function settingsForProfile(profileId) {
    try {
      if (!runtime || !runtime.config) return null;
      if (profileId) return runtime.config.getSettingsForProfile(profileId);
      return runtime.config.getSettings('');
    } catch { return null; }
  }

  /**
   * 某个 profile 下「实际可见」的工具名（能力开关 + 策略 + restrict 三条通道合并）。
   * 控制台工具页用它给每行打「当前可见」标记。
   */
  function visibleNames({ profileId } = {}) {
    const settings = settingsForProfile(profileId);
    if (!settings) return [];
    const names = new Set();
    // 统一策略：能力 + 白名单/黑名单（isToolAllowed），插件/宿主/全局工具同一套判定
    for (const namesList of Object.values(CAPABILITY_TOOLS)) {
      for (const name of namesList || []) {
        try {
          if (isToolAllowed({ settings, name })) names.add(name);
        } catch { /* ignore */ }
      }
    }
    for (const name of PLUGIN_TOOL_NAMES) {
      try {
        if (isToolAllowed({ settings, name })) names.add(name);
      } catch { /* ignore */ }
    }
    // 全局工具（MCP/第三方）：同样走统一策略
    try {
      for (const item of list({ profileId })) {
        if (names.has(item.name)) continue;
        if (isToolAllowed({ settings, name: item.name })) names.add(item.name);
      }
    } catch { /* ignore */ }
    return [...names].sort();
  }


  /** 热更技能扫描 cwd（工作区根变化时调用）。 */
  function setCwd(next) {
    skillCwd = next;
  }

  return {
    list,
    listHiddenHostTools,
    listSkills,
    refresh,
    visibleNames,
    setCwd,
    get lastRefresh() { return lastRefresh; },
  };
}

export default createDiscovery;
