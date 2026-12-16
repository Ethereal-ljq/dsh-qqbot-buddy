/**
 * console/api/state —— GET /api/state：控制台首屏全局快照（DESIGN-v2 §3）。
 *
 * 返回 {version,online,uptime,bots,profiles,bindings,activeProfiles,console,runtime}：
 * - bot 一律脱敏（appSecret 不出现）；
 * - 运行状态由可选 deps.runtime 提供，未装配时 online=false、runtime.bots={}；
 * - 配置服务未装配时返回空列表而不是 500（首屏不崩）。
 */
import { maskSecretDoc } from '../../core/config/schema.js';
import { publicBot, runtimeStatus, safeCall } from './helpers.js';

function collect(ctx) {
  const { deps } = ctx;
  const config = deps?.config;
  const bots = [];
  const profiles = [];
  const bindings = [];
  const activeProfiles = {};

  if (config && typeof config === 'object') {
    const botRows = safeCall(() => config.listBots(), [], (err) => ctx.logger?.warn?.('[console] state 读取 bots 失败：' + err.message)) || [];
    for (const bot of botRows) {
      const item = publicBot(bot);
      const avatarToken = deps.members?.avatars?.botToken?.(bot);
      if (avatarToken) item.avatarToken = avatarToken;
      bots.push(item);
      const profileRows = safeCall(() => config.listProfiles(bot.id), []) || [];
      for (const profile of profileRows) {
        profiles.push(profile && typeof profile === 'object' ? { ...profile, data: maskSecretDoc(profile.data) } : profile);
        if (profile && profile.isDefault) activeProfiles[bot.id] = profile.id;
      }
      const bindingRows = safeCall(() => config.listBindings(bot.id), []) || [];
      for (const binding of bindingRows) bindings.push(binding);
    }
  }

  const runtime = runtimeStatus(deps);
  return { bots, profiles, bindings, activeProfiles, runtime };
}

/**
 * dsh Web 入口：优先用启动时缓存，为空时向插件根 ctx 现算一次（解决 web-app/connection 就绪时序问题）。
 * @param {object} ctx 控制台请求上下文
 * @returns {{url:string, ready:boolean, error:string, hasWebApp:boolean, hasConnection:boolean}|null}
 */
export function readDshWeb(ctx) {
  let info = ctx.deps?.dshWeb;
  if (!info?.url && typeof ctx.deps?.resolveDshWeb === 'function') {
    try { info = ctx.deps.resolveDshWeb() || info; } catch { /* 保持缓存 */ }
  }
  if (!info) return null;
  // 只向浏览器返回宿主公开入口。登录参数、片段及错误原文不进入快照。
  let url = '';
  try {
    const entry = new URL(info.url);
    if (['http:', 'https:'].includes(entry.protocol)) url = entry.origin + entry.pathname;
  } catch { /* 尚未就绪 */ }
  return {
    url, ready: Boolean(url) && info.ready === true,
    error: info.error ? '宿主入口暂不可用' : '',
    hasWebApp: info.hasWebApp === true, hasConnection: info.hasConnection === true,
  };
}

export const routes = [
  {
    method: 'GET',
    path: '/api/state',
    handler: (ctx) => {
      const { bots, profiles, bindings, activeProfiles, runtime } = collect(ctx);
      const uptimeMs = ctx.console.uptimeMs;
      return {
        version: ctx.console.version,
        online: runtime.online,
        uptime: uptimeMs,
        uptimeMs,
        startedAt: ctx.console.startedAt,
        bots,
        profiles,
        bindings,
        activeProfiles,
        console: {
          version: ctx.console.version,
          host: ctx.console.host,
          port: ctx.console.port,
          startedAt: ctx.console.startedAt,
          uptimeMs,
        },
        runtime: { online: runtime.online, bots: runtime.bots },
        dshWeb: readDshWeb(ctx),
      };
    },
  },
];
