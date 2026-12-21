/**
 * index —— dsh-qqbot-buddy v2 插件入口。
 *
 * 装配顺序：logger → 目录/DB → 配置 store → 事件总线 → 数据能力(kb/memory)
 *   → 控制台服务 → 机器人宿主 → 生命周期 effect。
 * 任一子模块缺失/失败都只告警，保证插件本身能加载（设置页/控制台仍可用）。
 */
import { allowForBot, botAccess } from './qq/bot-access.js';
import { readToolView } from './host/tool-registry.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigSchema } from './config-schema.js';

/**
 * 解析当前 dsh Web 的公开入口 URL（控制台「dsh Web ↗」按钮用）。
 * 为什么不用一次性 ctx.inject：web-app/connection 的就绪时机在不同 profile/启动参数下
 * 并不稳定（实测 qqbot profile 下 inject 回调可能一直不触发），这里做成可重复调用的惰性解析，
 * 由 console 的 /api/state 在需要时现算，避免按钮因启动时序问题消失。
 * @param {object} scope 任意能 get 服务的 cordis 上下文（插件根 ctx / 请求 ctx）
 * @returns {{url:string, ready:boolean, error:string, hasWebApp:boolean, hasConnection:boolean}}
 */
function resolveDshWeb(scope) {
  const get = (name) => {
    try {
      if (!scope) return undefined;
      if (typeof scope.get === 'function') return scope.get(name);
      return scope[name];
    } catch { return undefined; }
  };
  const webApp = get('webApp');
  const connection = get('connection');
  const hasWebApp = Boolean(webApp);
  const hasConnection = Boolean(connection);
  if (!hasWebApp || !hasConnection) {
    return { url: '', ready: false, error: '', hasWebApp, hasConnection };
  }
  try {
    const root = typeof webApp.getAdvertisedUrl === 'function' ? webApp.getAdvertisedUrl() : '';
    return { url: typeof root === 'string' ? root : '', ready: true, error: '', hasWebApp, hasConnection };
  } catch {
    return { url: '', ready: false, error: '宿主入口暂不可用', hasWebApp, hasConnection };
  }
}
import { createLogger } from './logger.js';
import { openDb, closeDb } from './core/db.js';
import { createConfigStore } from './core/config/store.js';
import { registerWorker } from './core/policy-workers.js';
import { resolveDeploy, prepareWorkspaceRoot, mediaRetentionHours } from './core/config/deploy.js';
import { createAccessLog } from './qq/access-log.js';
import { setTimezone } from './reports/timezone.js';
import { createEvents } from './core/events.js';
import { VERSION } from './version.js';

export const name = 'qqbot-buddy';
export const inject = ['agents'];
export const Config = ConfigSchema;

let lastRuntime = null;

/** 最近一次装配的 runtime（测试/调试用）。 */
export function getRuntime() {
  return lastRuntime;
}

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

function expandHome(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (raw === '') return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function resolveDir(value, fallback) {
  const expanded = expandHome(value);
  return path.resolve(expanded !== '' ? expanded : fallback);
}

/** child 是否位于 parent 之内（含相等）。 */
function isUnderPath(child, parent) {
  if (!child || !parent) return false;
  const a = path.resolve(child);
  const b = path.resolve(parent);
  return a === b || a.startsWith(b + path.sep);
}

function ensureDir(dir, logger, mode = 0o700) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode });
    try { fs.chmodSync(dir, mode); } catch { /* 非 POSIX 忽略 */ }
  } catch (err) {
    logger.warn('建目录失败 ' + dir + ': ' + errText(err));
  }
}

/** 取宿主服务（带异常保护）。 */
function getService(ctx, serviceName) {
  try {
    if (ctx && typeof ctx.get === 'function') return ctx.get(serviceName);
    if (ctx && ctx[serviceName]) return ctx[serviceName];
  } catch { /* ignore */ }
  return undefined;
}

export async function apply(ctx, config) {
  // 每次装配单独持有停止句柄，卸载旧实例不能停止另一个实例的调度。
  let stopDailyScheduler;
  let stopKbHygiene;
  let stopMaintenance;
  const cfg = config && typeof config === 'object' ? config : {};
  const logger = createLogger(getService(ctx, 'logger') || console, 'qqbot-buddy', { debug: cfg.debug === true });

  const dataDir = resolveDir(cfg.dataDir, path.join(os.homedir(), '.dsh-qqbot', 'v2'));
  ensureDir(dataDir, logger);

  const dbPath = path.join(dataDir, 'buddy.db');
  let db;
  try {
    db = openDb(dbPath);
    try { fs.chmodSync(dbPath, 0o600); } catch { /* ignore */ }
  } catch (err) {
    logger.error('打开数据库失败，插件降级为不可用: ' + errText(err));
    throw err;
  }

  // ── 部署配置 + 控制台覆盖（「系统 → 系统设置」）──
  // 优先级：DB 全局层里真实存在的部署键 > cordis 配置（含其默认值）。
  // 逐叶子合并，非法值回落启动配置（见 core/config/deploy.js）。
  let rawGlobal = {};
  try {
    const row = db.prepare("SELECT value FROM settings WHERE bot_id = '' AND key = 'global'").get();
    if (row && typeof row.value === 'string' && row.value !== '') rawGlobal = JSON.parse(row.value);
  } catch (err) {
    logger.warn('读取全局设置失败，按部署配置启动: ' + errText(err));
    rawGlobal = {};
  }
  const deployResolved = resolveDeploy({ base: cfg, raw: rawGlobal, logger });
  const cfgBase = cfg;
  let preparedRoot = prepareWorkspaceRoot(deployResolved.cfg.workspaceRoot, {
    cwd: process.cwd(), dataDir, fallback: process.cwd(),
  });
  if (!preparedRoot.ok) {
    logger.warn('[system] 工作区根不可用（' + preparedRoot.error + '），回落到 dsh 启动目录');
    deployResolved.cfg.workspaceRoot = '';
    preparedRoot = prepareWorkspaceRoot('', { cwd: process.cwd(), dataDir, fallback: process.cwd() });
  }
  if (preparedRoot.ok && preparedRoot.warning) logger.warn('[system] ' + preparedRoot.warning);
  const workspaceRoot = preparedRoot.ok ? preparedRoot.resolved : path.resolve(process.cwd());
  ensureDir(workspaceRoot, logger, 0o755);

  // live.cfg 是运行期当前部署配置：系统设置保存后由 applySystemSettings 原地替换。
  // 报表/调度时区（全局；空 = 进程本地时区）
  if (typeof logger.setLevel === 'function') logger.setLevel(deployResolved.cfg.log?.level || 'info');
  try {
    setTimezone(deployResolved.cfg.timezone || '');
  } catch (err) {
    logger.warn('时区配置无效，回落到本地时区: ' + errText(err));
    deployResolved.cfg.timezone = '';
    setTimezone('');
  }

  const live = { cfg: deployResolved.cfg };
  const configStore = createConfigStore({
    db, workspaceRoot, maxBots: () => live.cfg.maxBots,
    onProfileChange: botId => {
      runtime.host?.runtimeOf(botId)?.refreshSessionModels();
      runtime.invalidateSkills?.();
    },
  });
  const events = createEvents({ logger });
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const paths = {
    dataDir,
    dbPath,
    workspaceRoot,
    tokenFile: path.join(dataDir, 'console-token.txt'),
    webDist: path.join(repoRoot, 'web', 'dist'),
    botCwd: (botId) => configStore.defaultCwd(botId),
  };

  const runtime = {
    version: VERSION,
    logger,
    db,
    config: configStore,
    events,
    paths,
    cfg: live.cfg,
    cfgBase,
    deployApplied: deployResolved.applied,
    deploySkipped: deployResolved.skipped,
    console: null,
    host: null,
    startedAt: Date.now(),
    dispose: [],
  };
  runtime.policyWorker = registerWorker(runtime);

  /**
   * 系统设置保存后热更新部署配置。
   * 注意：access / historyLimit / textChunkLimit / maxQueue / processingTimeoutMs
   * 在 gateway bootstrap 时被中间件快照，这里只更新 runtime.cfg；
   * 真正生效由控制台对受影响机器人执行 restart-bot 完成。
   * @returns {{cfg:object, applied:string[], skipped:Array, workspaceChanged:boolean, workspaceRoot:string}}
   */
  runtime.applySystemSettings = () => {
    let raw = {};
    try {
      raw = configStore.getGlobalRaw();
    } catch (err) {
      logger.warn('读取全局设置失败，保持当前部署配置: ' + errText(err));
    }
    const previousCfg = runtime.cfg || {};
    const next = resolveDeploy({ base: cfgBase, raw, logger });
    const nextCfg = next.cfg;

    let nextRoot = runtime.paths.workspaceRoot;
    let workspaceChanged = false;
    const prep = prepareWorkspaceRoot(nextCfg.workspaceRoot, {
      cwd: process.cwd(), dataDir, fallback: process.cwd(),
    });
    if (!prep.ok) {
      logger.warn('[system] 新工作区根不可用（' + prep.error + '），保持 ' + runtime.paths.workspaceRoot);
      nextCfg.workspaceRoot = previousCfg.workspaceRoot || '';
    } else {
      if (prep.warning) logger.warn('[system] ' + prep.warning);
      nextRoot = prep.resolved;
    }

    live.cfg = nextCfg;
    runtime.cfg = nextCfg;
    if (nextRoot !== runtime.paths.workspaceRoot) {
      runtime.paths.workspaceRoot = nextRoot;
      try { configStore.setRoot(nextRoot); } catch (err) { logger.warn('更新工作区根失败: ' + errText(err)); }
      if (runtime.host) runtime.host.workspaceRoot = nextRoot;
      try { runtime.discovery?.setCwd?.(nextRoot); } catch { /* ignore */ }
      workspaceChanged = true;
    }
    if (typeof logger.setDebug === 'function') logger.setDebug(nextCfg.debug === true);
    if (typeof logger.setLevel === 'function') logger.setLevel(nextCfg.log?.level || 'info');
    try {
      setTimezone(nextCfg.timezone || '');
    } catch (err) {
      logger.warn('时区配置无效，保持原时区: ' + errText(err));
      nextCfg.timezone = previousCfg.timezone || '';
    }
    const ttlHours = Number(nextCfg.console?.sessionTtlHours);
    if (Number.isFinite(ttlHours) && ttlHours > 0
      && runtime.consoleAuth && typeof runtime.consoleAuth.setSessionTtlMs === 'function') {
      try { runtime.consoleAuth.setSessionTtlMs(ttlHours * 60 * 60 * 1000); } catch { /* ignore */ }
    }
    if (nextCfg.debug === true) {
      try { globalThis.__QQBOT_V2_DEBUG__ = { runtime, at: Date.now() }; } catch { /* ignore */ }
    } else {
      try { delete globalThis.__QQBOT_V2_DEBUG__; } catch { /* ignore */ }
    }
    return {
      cfg: nextCfg,
      applied: next.applied,
      skipped: next.skipped,
      workspaceChanged,
      workspaceRoot: runtime.paths.workspaceRoot,
    };
  };

  // dsh Web 公开入口（登录交给宿主）：控制台顶栏「dsh Web」按钮用。
  // web-app/connection 服务可能晚于本插件就绪，由 state 按需解析。
  runtime.dshWeb = { url: '', ready: false, error: '', hasWebApp: false, hasConnection: false };
  runtime.rootCtx = ctx;
  // 最近被访问控制拦截的 openid（内存，重启清空；控制台「访问控制」一键加白用）
  runtime.accessLog = createAccessLog({ limit: 50 });
  runtime.resolveDshWeb = () => resolveDshWeb(ctx);
  try {
    // 服务先就绪时立即算一次；没就绪时保留惰性解析（state API 每次请求会再试）
    const initial = resolveDshWeb(ctx);
    if (initial.url !== '') runtime.dshWeb = initial;
    else logger.info('dsh Web 入口暂未就绪（等待 web-app/connection，按钮会在可用后自动出现）');
  } catch (err) {
    logger.warn('dsh Web 入口解析失败: ' + errText(err));
  }

  // 技能 provider（v1 的 lib/skills/provider.js 等价物）：
  // qqbot profile 不带 dsh-skill-filesystem，宿主 skills 服务没有 provider →
  // 技能目录为空、dsh-tool-skill 的 <available_skills> 也不会出现（bili-get / summary-card 消失的根因）。
  // 这里用自研 provider（host/skills.js）而不是宿主 filesystem provider：
  // dsh-skill 调 provider.list({ scope: agent, cwd }) 时能按该 agent 的生效设置过滤技能白名单，
  // 宿主的 filesystem provider 没有这个钩子（只能全量）。
  try {
    const skillMod = await import('./host/skills.js');
    runtime.skillsProvider = skillMod.createSkillProvider({ runtime, workspaceRoot, logger });
    const registerInto = (svc) => {
      try {
        if (!svc || typeof svc.registerProvider !== 'function') throw new Error('skills.registerProvider 不可用');
        svc.registerProvider(control => {
          runtime.invalidateSkills = control?.invalidate;
          return runtime.skillsProvider;
        });
        runtime.skillProvider = true;
      } catch (err) {
        logger.warn('技能 provider 注册失败（技能将不可用）: ' + errText(err));
      }
    };
    const existing = typeof ctx.get === 'function' ? ctx.get('skills') : undefined;
    if (existing && typeof existing.registerProvider === 'function') registerInto(existing);
    else ctx.inject(['skills'], (sctx) => registerInto(sctx.skills));
  } catch (err) {
    logger.warn('技能 provider 初始化失败（技能将不可用）: ' + errText(err));
  }

  // ── 数据能力（kb / memory）──
  try {
    const kbMod = await import('./core/kb/store.js');
    runtime.kb = kbMod.createKbStore({ db });
  } catch (err) { logger.warn('知识库模块不可用: ' + errText(err)); runtime.kb = null; }
  try {
    const memMod = await import('./core/memory/store.js');
    runtime.memory = memMod.createMemoryStore({ db });
  } catch (err) { logger.warn('记忆模块不可用: ' + errText(err)); runtime.memory = null; }
  // 增强档 SQLite 向量索引（单开关可选，关闭或异常时静默降级标准档）
  if (runtime.memory) {
    try {
      const vecMod = await import('./core/memory/vectors.js');
      runtime.memoryVectors = vecMod.createMemoryVectorIndex({
        db,
        memory: runtime.memory,
        configStore,
        logger,
      });
    } catch (err) { logger.warn('记忆向量索引不可用（降级标准档）: ' + errText(err)); runtime.memoryVectors = null; }
  }
  // 消息流水（L0）：每条消息落库，供记忆提炼取数与模型按需检索历史
  try {
    const msgMod = await import('./core/messages/store.js');
    runtime.messages = msgMod.createMessagesStore({ db });
  } catch (err) { logger.warn('消息流水模块不可用: ' + errText(err)); runtime.messages = null; }
  // 全量群消息流水（L0-flow）：群里每条消息（含未触发回复的），供群分析/日报/关系提取
  try {
    const flowMod = await import('./core/messages/flow.js');
    runtime.flow = flowMod.createFlowStore({ db });
  } catch (err) { logger.warn('群消息流水模块不可用: ' + errText(err)); runtime.flow = null; }

  // 群日报存储（payload 契约 + 文本版；后续卡片模板只读 payload）
  try {
    const repMod = await import('./core/reports/store.js');
    runtime.reports = repMod.createReportStore({ db });
  } catch (err) { logger.warn('日报存储不可用: ' + errText(err)); runtime.reports = null; }

  // 群友库 / 人格卡 / 表情包（bot 级数据）
  try {
    const mod = await import('./core/members/store.js');
    runtime.members = mod.createMembersStore({ db });
  } catch (err) { logger.warn('群友库不可用: ' + errText(err)); runtime.members = null; }
  try {
    const mod = await import('./core/personas/store.js');
    runtime.personas = mod.createPersonasStore({ db, logger });
  } catch (err) { logger.warn('人格卡不可用: ' + errText(err)); runtime.personas = null; }
  try {
    const mod = await import('./core/stickers/store.js');
    runtime.stickers = mod.createStickersStore({ db, logger });
  } catch (err) { logger.warn('表情包不可用: ' + errText(err)); runtime.stickers = null; }

  // 旁路 LLM（记忆提炼/知识抽取共用）与自动提炼器
  try {
    const llmMod = await import('./host/llm.js');
    runtime.oneShot = llmMod.createOneShot({ ctx, logger });
  } catch (err) { logger.warn('one-shot LLM 不可用: ' + errText(err)); runtime.oneShot = null; }
  if (runtime.memory && runtime.oneShot) {
    try {
      const colMod = await import('./core/memory/collect.js');
      runtime.memoryCollector = colMod.createMemoryCollector({
        memory: runtime.memory,
        oneShot: runtime.oneShot,
        db,
        // 有消息流水时，提炼的转录从库里取（跨重启、含助手回复），不再依赖内存缓冲
        messages: runtime.messages,
        members: runtime.members,
        vectorIndex: runtime.memoryVectors || null,
        events,
        logger,
      });
    } catch (err) { logger.warn('记忆提炼器不可用: ' + errText(err)); runtime.memoryCollector = null; }
  }

  // 群日报服务：依赖 flow + oneShot + members + host（主动投递）。
  // host 在下面才创建，这里传惰性 getter，避免捕获 null。
  if (runtime.reports && runtime.flow && runtime.oneShot) {
    try {
      const svcMod = await import('./reports/service.js');
      runtime.daily = svcMod.createDailyService({
        runtime,
        config: configStore,
        flow: runtime.flow,
        reports: runtime.reports,
        oneShot: runtime.oneShot,
        members: runtime.members,
        host: {
          runtimeOf: (botId) => (runtime.host && typeof runtime.host.runtimeOf === 'function'
            ? runtime.host.runtimeOf(botId)
            : null),
        },
        dataDir,
        workspaceRoot,
        logger,
      });
    } catch (err) { logger.warn('群日报服务不可用: ' + errText(err)); runtime.daily = null; }
  }

  // TTS 引擎（模型中心 · 语音）：独立于 LLM/视觉，装配失败只降级语音能力。
  try {
    const ttsMod = await import('./core/tts/index.js');
    runtime.tts = ttsMod.createTtsEngine({ db, dataDir, logger });
  } catch (err) {
    logger.warn('TTS 引擎不可用（语音能力降级）: ' + errText(err));
    runtime.tts = null;
  }

  // ASR 引擎（模型中心 · 语音识别）：与 TTS 共用 provider 表，装配失败只降级入站语音转写。
  try {
    const asrMod = await import('./core/asr/index.js');
    runtime.asr = asrMod.createAsrEngine({ db, logger });
  } catch (err) {
    logger.warn('ASR 引擎不可用（语音转写降级）: ' + errText(err));
    runtime.asr = null;
  }

  // ── 工具/技能发现（控制台 + 工具策略共用）──
  let discovery = null;
  try {
    const mod = await import('./host/discovery.js');
    discovery = mod.createDiscovery({ ctx, runtime, logger, cwd: workspaceRoot });
    runtime.discovery = discovery;
    await discovery.refresh();
  } catch (err) { logger.warn('工具发现模块不可用: ' + errText(err)); }

  // 控制台 deps 用常量持有：start() 会把内建 auth 回填到 deps.auth，设置页需要读 token
  const consoleDeps = {
    getAttachments: () => getService(ctx, 'attachments'),
    db,
    config: configStore,
    kb: runtime.kb,
    memory: runtime.memory,
    memoryVectors: runtime.memoryVectors,
    members: runtime.members,
    reports: runtime.reports,
    daily: runtime.daily,
    personas: runtime.personas,
    stickers: runtime.stickers,
    events,
    paths,
    logger,
    toolsDiscover: discovery || undefined,
    // 模型中心：TTS 供应商 CRUD / 试听（console/api/models.js）；null 时接口 501 降级
    tts: runtime.tts,
    dshWeb: runtime.dshWeb,
    resolveDshWeb: runtime.resolveDshWeb,
    rootCtx: ctx,
    getHost: () => runtime.host,
    // 系统设置页：读整机快照 / 保存后热更部署配置
    getRuntime: () => runtime,
    applySystemSettings: () => runtime.applySystemSettings(),
    // 控制台 host/port 在线切换（系统设置保存时调用；先起新实例再停旧实例）
    restartConsole: (options) => runtime.restartConsole(options),
    actions: {
      async run(name, body = {}) {
        const host = runtime.host;
        const botId = typeof body.botId === 'string' ? body.botId : '';
        const requireHost = () => {
          if (!host) throw new Error('机器人宿主尚未装配');
          return host;
        };
        switch (String(name)) {
          // 诊断用：工具/技能可见性与 skills 服务状态
          case 'debug-skills': {
            const instance = requireHost().ensureRuntime(botId || (host && host.bots && [...host.bots.keys()][0]) || '');
            const peer = typeof body.peer === 'string' && body.peer !== '' ? body.peer : [...((instance && instance.sessions && instance.sessions.keys()) || [])][0] || '';
            const out = { botId: instance ? instance.id : '', peer, hasService: false, names: null, error: null, visibleTools: [], discoverySkills: [] };
            try {
              const rootCtx = host && host.ctx ? host.ctx : null;
              const svc = rootCtx && typeof rootCtx.get === 'function' ? rootCtx.get('skills') : rootCtx && rootCtx.skills;
              out.hasService = Boolean(svc && typeof svc.list === 'function');
              const cwd = typeof body.cwd === 'string' && body.cwd !== '' ? body.cwd : runtime.workspaceRoot;
              if (out.hasService) {
                const res = await svc.list({ cwd });
                out.names = (Array.isArray(res) ? res : res && Array.isArray(res.skills) ? res.skills : []).map((item) => item && item.name);
                const res2 = await svc.list({});
                out.namesNoCwd = (Array.isArray(res2) ? res2 : res2 && Array.isArray(res2.skills) ? res2.skills : []).map((item) => item && item.name);
              }
            } catch (err) { out.error = String((err && err.message) || err); }
            try {
              const ref = instance && instance.promptRefs ? instance.promptRefs.get(peer) : null;
              if (ref && ref.agentCtx && ref.agentCtx.tools) {
                const view = readToolView(ref.agentCtx.tools, ref.agent);
                out.visibleTools = [...(view.visible ? view.visible.keys() : [])];
              }
            } catch (err) { out.visibleError = String((err && err.message) || err); }
            try { out.discoverySkills = discovery ? discovery.listSkills().map((item) => item.name) : []; } catch { /* ignore */ }
            // /tools /skills 命令共用同一数据源：顺便把 visibility 暴露给控制台诊断
            try {
              out.visibility = instance && typeof instance.visibility === 'function'
                ? await instance.visibility(peer)
                : { source: 'none', tools: [], skills: [] };
            } catch (err) { out.visibilityError = String((err && err.message) || err); }
            return out;
          }
          // 手动自愈：强制重挂插件作用域工具（控制台「工具与技能」页按钮 / 排查用）。
          // 场景：服务重启后部分被 resume 的会话会丢掉 qqbot_*/memory_* 工具（实测 36 -> 7），
          // 自动自愈在每轮投递前兜底，这里给一个立即生效的入口。
          case 'heal-tools': {
            if (botId === '') throw new Error('heal-tools 需要 botId');
            const instance = requireHost().runtimeOf(botId);
            if (!instance) throw Object.assign(new Error('bot 未启动: ' + botId), { code: 'BOT_NOT_STARTED' });
            const sessions = instance.sessions instanceof Map ? [...instance.sessions.values()] : [];
            const peer = typeof body.peer === 'string' ? body.peer.trim() : '';
            const targets = peer === '' ? sessions : sessions.filter((record) => record && record.peer === peer);
            if (peer !== '' && targets.length === 0) {
              throw Object.assign(new Error('该会话还没有 agent，先在 QQ 里聊一句再试'), { code: 'INVALID_PEER' });
            }
            if (targets.length === 0) {
              return { ok: true, healed: 0, total: 0, tools: [], note: '当前没有活动会话，无需重挂' };
            }
            let healed = 0;
            const perPeer = [];
            for (const record of targets) {
              try {
                const done = await instance.ensureAgentTools(record, { force: true });
                if (done) healed += 1;
                perPeer.push({ peer: record.peer, remounted: done === true });
              } catch (err) {
                perPeer.push({ peer: record.peer, remounted: false, error: String((err && err.message) || err) });
              }
            }
            // 回显重挂后 agent 实际可见的工具（读不到就给空数组）
            let tools = [];
            try {
              const first = targets[0];
              const ref = instance.promptRefs ? instance.promptRefs.get(first.peer) : null;
              const agentCtx = ref && ref.agentCtx ? ref.agentCtx : null;
              const agent = first && first.agent ? first.agent : ref && ref.agent;
              if (agentCtx && agent && agentCtx.tools) {
                const view = readToolView(agentCtx.tools, agent);
                tools = view && view.visible ? [...view.visible.keys()] : [];
              }
            } catch { tools = []; }
            return { ok: true, healed, total: targets.length, tools, peers: perPeer };
          }
          // 诊断用：注入一条"假入站消息"，返回本轮召回结果，便于在不发 QQ 的情况下验证 prompt 注入。
          case 'debug-followup': {
            const peer = typeof body.peer === 'string' && body.peer !== '' ? body.peer : '';
            const text = typeof body.text === 'string' ? body.text : '';
            if (botId === '' || peer === '' || text === '') throw new Error('debug-followup 需要 botId/peer/text');
            const instance = requireHost().ensureRuntime(botId);
            if (!instance) throw Object.assign(new Error('bot 不存在: ' + botId), { code: 'bot_not_found' });
            const recallQuery = typeof body.recallQuery === 'string' && body.recallQuery !== '' ? body.recallQuery : text;
            const senderId = typeof body.senderId === 'string' ? body.senderId : undefined;
            const result = await instance.followup(peer, { text, recallQuery, senderId });
            return {
              ok: true,
              ...(result || {}),
              recallQuery,
              memoryText: instance.memoryText ? instance.memoryText.get(peer) || '' : '',
              knowledgeText: instance.knowledgeText ? instance.knowledgeText.get(peer) || '' : '',
              memberText: instance.membersText ? instance.membersText.get(peer) || '' : '',
            };
          }
          case 'extract': {
            if (!runtime.memoryCollector) throw new Error('记忆提炼器未装配');
            const rawPeer = typeof body.peer === 'string' ? body.peer.trim() : '';
            // 兼容控制台误输的 qq:group:... / qq:c2c:... / qq:channel:... 前缀
            const peer = rawPeer === ''
              ? 'console'
              : rawPeer.replace(/^qq:(group|c2c|channel):/, '$1:');
            const transcript = typeof body.transcript === 'string' ? body.transcript : '';
            const forceRecent = body.forceRecent === true;
            const recentLimit = Number(body.recentLimit) > 0 ? Math.floor(Number(body.recentLimit)) : 0;
            if (botId === '') throw new Error('extract 需要 botId');
            let settings;
            try {
              settings = runtime.config && typeof runtime.config.getEffectiveSettings === 'function'
                ? runtime.config.getEffectiveSettings(botId, peer)
                : undefined;
            } catch { settings = undefined; }
            // 独立提炼模型由 collectNow 优先处理，回落时也不能借用其他会话的模型。
            const { resolvePeerModelRoute } = await import('./host/llm.js');
            const sessions = runtime.host?.runtimeOf?.(botId)?.sessions;
            const route = resolvePeerModelRoute(ctx, sessions, peer, settings);
            return await runtime.memoryCollector.collectNow({
              botId, peer, transcript, settings, route, forceRecent, recentLimit,
            });
          }
          case 'ingest-url': {
            if (!runtime.kb) throw new Error('知识库未装配');
            if (botId === '') throw new Error('ingest-url 需要 botId');
            const url = typeof body.url === 'string' ? body.url : '';
            if (url === '') throw new Error('ingest-url 需要 url');
            const { ingestUrl } = await import('./core/kb/ingest-url.js');
            return await ingestUrl({ kb: runtime.kb, botId, url, title: typeof body.title === 'string' ? body.title : '' });
          }
          case 'start-bot':
          case 'restart-bot': {
            const host = requireHost();
            const instance = host.ensureRuntime(botId, { enabledOnly: true });
            if (!instance) {
              if (host.get(botId)?.enabled === false) {
                throw Object.assign(new Error('机器人已停用: ' + botId), { code: 'bot_disabled' });
              }
              const missing = new Error('bot 不存在: ' + botId);
              missing.code = 'bot_not_found';
              throw missing;
            }
            const restart = name === 'restart-bot';
            if (restart) await instance.dispose();
            const ok = await instance.start();
            if (!ok) {
              const startError = new Error(instance.lastError || (restart ? '机器人重启失败（详情见日志）' : '机器人启动失败（详情见日志）'));
              startError.code = restart ? 'restart_failed' : 'start_failed';
              throw startError;
            }
            return { ok: true, status: instance.status };
          }
          case 'stop-bot': {
            const instance = requireHost().runtimeOf(botId);
            if (instance) await instance.dispose();
            return { ok: true };
          }
          // 非破坏性：把已持久化的 QQ 会话按当前 web.grouping 补登记到 DSH Workspace。
          case 'sync-workspaces': {
            const host = requireHost();
            const onlyBot = typeof body.botId === 'string' ? body.botId : '';
            const bots = onlyBot
              ? [runtime.config.getBot(onlyBot)].filter(Boolean)
              : runtime.config.listBots();
            let attached = 0;
            const results = [];
            for (const bot of bots) {
              const instance = host.ensureRuntime(bot.id);
              if (!instance || typeof instance.attachExistingSessions !== 'function') {
                results.push({ botId: bot.id, mode: 'off', scanned: 0, attached: 0, error: '运行时不可用' });
                continue;
              }
              const result = await instance.attachExistingSessions();
              attached += Number(result.attached) || 0;
              results.push({ botId: bot.id, ...result });
            }
            try { runtime.config.audit({ kind: 'web.grouping.sync', detail: 'attached=' + attached }); } catch { /* ignore */ }
            return { ok: true, attached, bots: results };
          }
          // 可选：重置全部（或指定 bot 的）QQ 会话，让新会话按当前 web.grouping 重新分组。
          // 会换新 epoch（旧日志保留，但对话上下文重置），必须显式调用。
          case 'reset-sessions-grouping': {
            const host = requireHost();
            const onlyBot = typeof body.botId === 'string' ? body.botId : '';
            const bots = onlyBot
              ? [runtime.config.getBot(onlyBot)].filter(Boolean)
              : runtime.config.listBots();
            let total = 0;
            const results = [];
            for (const bot of bots) {
              const instance = host.ensureRuntime(bot.id);
              if (!instance) { results.push({ botId: bot.id, reset: 0, error: '运行时不存在' }); continue; }
              const peers = new Set(instance.sessions.keys());
              try {
                const rows = runtime.db.prepare('SELECT peer FROM sessions WHERE bot_id = ?').all(bot.id);
                for (const row of rows) peers.add(String(row.peer));
              } catch { /* ignore */ }
              let reset = 0;
              for (const peer of peers) {
                try {
                  const result = await instance.reset(peer);
                  if (result && result.ok) reset += 1;
                } catch (err) {
                  logger.warn('重置会话失败 ' + bot.id + '/' + peer + ': ' + errText(err));
                }
              }
              total += reset;
              results.push({ botId: bot.id, reset });
            }
            try {
              runtime.config.audit({ kind: 'web.grouping.reset', detail: 'total=' + total });
            } catch { /* ignore */ }
            return { ok: true, reset: total, bots: results };
          }
          case 'reset-peer': {
            const peer = typeof body.peer === 'string' ? body.peer : '';
            if (botId === '' || peer === '') throw new Error('reset-peer 需要 botId 与 peer');
            return await requireHost().resetPeer(botId, peer);
          }
          // 刷新发现：重新扫描工具/技能清单，并返回与上次相比「新增 / 消失」的工具名。
          // 控制台「刷新发现」按钮用它提示管理员哪些工具已经失效（插件卸载/能力变化）。
          case 'refresh-discovery': {
            if (!discovery || typeof discovery.refresh !== 'function') {
              return { ok: true, tools: 0, skills: 0, added: [], removed: [] };
            }
            runtime.invalidateSkills?.();
            const result = await discovery.refresh();
            const listed = typeof discovery.list === 'function' ? discovery.list() : [];
            return {
              ok: true,
              tools: Array.isArray(listed) ? listed.length : 0,
              skills: typeof discovery.listSkills === 'function' ? discovery.listSkills().length : 0,
              added: Array.isArray(result?.added) ? result.added : [],
              removed: Array.isArray(result?.removed) ? result.removed : [],
            };
          }
          // 群日报：手动生成（控制台按钮 / 外部脚本）。send=true 才会主动发群。
          case 'daily': {
            if (!runtime.daily) throw new Error('群日报服务未装配（缺少 flow/reports/旁路模型）');
            const peer = typeof body.peer === 'string' ? body.peer.trim() : '';
            if (botId === '' || peer === '') throw new Error('daily 需要 botId 与 peer');
            const result = await runtime.daily.generateNow({
              botId,
              peer,
              day: typeof body.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.day) ? body.day : undefined,
              force: body.force !== false,
              send: body.send === true,
            });
            return result;
          }
          // ── 系统设置动作 ──
          // 立即清理所有 bot 的媒体缓存（不依赖 bot 是否在运行）。
          case 'system-clean-media': {
            const mod = await import('./qq/media-cleaner.js');
            const ttlHours = mediaRetentionHours(runtime.cfg?.media?.ttlHours);
            if (ttlHours <= 0) return { ok: true, ttlHours, removed: 0, bots: [], skipped: 'ttlHours=0（永不清理）' };
            const results = [];
            let removed = 0;
            for (const bot of runtime.config.listBots()) {
              const dir = path.join(bot.cwd || configStore.defaultCwd(bot.id), 'media');
              let count = 0;
              try {
                count = await mod.cleanupExpiredMedia({ mediaDir: dir, ttlHours, logger });
              } catch (err) {
                results.push({ botId: bot.id, dir, removed: 0, error: errText(err) });
                continue;
              }
              removed += count;
              results.push({ botId: bot.id, dir, removed: count });
            }
            return { ok: true, ttlHours, removed, bots: results };
          }
          case 'system-clean-audit': {
            const mod = await import('./core/maintenance.js');
            const daysRaw = runtime.cfg && runtime.cfg.audit ? Number(runtime.cfg.audit.retainDays) : NaN;
            const retainDays = Number.isFinite(daysRaw) && daysRaw > 0 ? daysRaw : 90;
            return { ok: true, retainDays, ...mod.cleanupExpiredAudit({ db, retainDays }) };
          }
          case 'console-rotate-token': {
            const auth = runtime.consoleAuth;
            if (!auth || typeof auth.resetToken !== 'function') throw new Error('控制台鉴权尚未装配');
            const token = auth.resetToken();
            return { ok: true, token, tokenFile: runtime.paths.tokenFile };
          }
          case 'console-revoke-sessions': {
            const auth = runtime.consoleAuth;
            if (!auth || typeof auth.destroyAllSessions !== 'function') throw new Error('控制台鉴权尚未装配');
            auth.destroyAllSessions();
            return { ok: true };
          }
          // 重启机器人：body.botIds 指定；body.all=true 时重启所有启用的 bot。
          case 'restart-bots': {
            const host = requireHost();
            const ids = Array.isArray(body.botIds) && body.botIds.length > 0
              ? body.botIds.map((item) => String(item))
              : (body.all === true ? runtime.config.listBots().filter((bot) => bot.enabled).map((bot) => bot.id) : []);
            if (ids.length === 0) return { ok: true, results: [] };
            const results = [];
            for (const id of ids) {
              try {
                const instance = host.ensureRuntime(id, { enabledOnly: true });
                if (!instance) { results.push({ botId: id, ok: false, error: 'bot 不存在' }); continue; }
                if (instance.status !== 'idle' && instance.status !== 'stopped') await instance.dispose();
                const ok = await instance.start();
                results.push({ botId: id, ok: Boolean(ok), error: ok ? '' : (instance.lastError || '启动失败') });
              } catch (err) {
                results.push({ botId: id, ok: false, error: errText(err) });
              }
            }
            return { ok: results.every((item) => item.ok), results };
          }
          // 一键把被拦 openid 加进白名单（控制台「访问控制」用）。
          // body: { botId?, kind: 'c2c'|'group', openid }
          case 'access-allow': {
            if (botId && !runtime.config.getBot(botId)) {
              throw Object.assign(new Error('该拦截记录所属的机器人已删除'), { code: 'bot_not_found' });
            }
            const kind = body.kind === 'group' ? 'group' : 'c2c';
            const openid = String(body.openid || '').trim();
            if (openid === '') throw new Error('access-allow 需要 openid');
            if (openid.length > 128) throw new Error('openid 过长');
            if (!/^[A-Za-z0-9_-]+$/.test(openid)) throw new Error('请提供单个 OpenID');
            const field = kind === 'group' ? 'groupAllow' : 'c2cAllow';
            if (!botId || !['group','c2c'].includes(body.kind)) throw new Error('请选择拦截记录所属的机器人和渠道');
            const access = resolveDeploy({base:runtime.cfgBase,raw:runtime.config.getGlobalRaw()}).cfg.access;
            const scope = botAccess(runtime.db,botId,access);
            if (!scope.row || scope.row.identity_review) throw new Error('请先核对机器人应用身份');
            let count;
            if (scope.row?.value != null || runtime.config.listBots().length > 1) {
              if (!runtime.accessLog?.list({limit:50}).some(r=>r.botId===botId && r.kind===kind && r.openid===openid && r.reason!=='permission'))
                throw new Error('拦截记录已失效，请重新核对');
              count = allowForBot(runtime.db,botId,access,kind,openid);
            } else {
              // 单机器人尚未分名单时保留旧行为。
              const list = [...(access?.[field] ?? [])];
              if (!list.includes(openid)) list.push(openid);
              if (list.length > 500) throw new Error('白名单最多 500 项');
              runtime.config.patchSettings('', { access: { [field]: list } });
              runtime.applySystemSettings();
              count = list.length;
            }
            runtime.accessLog?.drop({ openid, kind, botId });
            // 运行中的机器人立即重启，让新的 accessPolicy 生效
            let restarted = false;
            const instance = botId !== '' && runtime.host ? runtime.host.runtimeOf(botId) : null;
            if (instance && ['ready', 'starting', 'error', 'no-transport'].includes(instance.status)) {
              try {
                await instance.dispose();
                restarted = await instance.start();
              } catch (err) {
                logger.warn('加白后重启机器人失败 ' + botId + ': ' + errText(err));
              }
            }
            try {
              runtime.config.audit({ botId, kind: 'access.allow', detail: 'kind=' + kind + ' count=' + count });
            } catch { /* ignore */ }
            return { ok: true, kind, openid, field, count, restarted };
          }
          // 工作区迁移：把 <from>/bots/<id> 重指向或移动到 <to>/bots/<id>。
          // body: { from, to, mode: 'repoint'|'move', botIds?, dryRun? }
          case 'migrate-workspace': {
            const from = path.resolve(String(body.from || '').trim());
            const to = path.resolve(String(body.to || '').trim());
            const mode = body.mode === 'move' ? 'move' : 'repoint';
            const dryRun = body.dryRun !== false;
            if (!body.from || !body.to) throw new Error('migrate-workspace 需要 from 与 to');
            if (from === to) throw new Error('旧工作区与新工作区相同');
            if (!fs.existsSync(to)) throw new Error('新工作区不存在: ' + to);
            if (isUnderPath(to, path.join(from, 'bots'))) throw new Error('新工作区不能位于旧工作区的 bots/ 内');
            const fromBots = path.join(from, 'bots');
            const toBots = path.join(to, 'bots');
            const requested = Array.isArray(body.botIds) && body.botIds.length > 0
              ? new Set(body.botIds.map((item) => String(item)))
              : null;
            const plan = [];
            for (const bot of runtime.config.listBots()) {
              if (requested && !requested.has(bot.id)) continue;
              const oldCwd = bot.cwd || '';
              if (oldCwd === '' || !isUnderPath(oldCwd, fromBots)) continue;
              const newCwd = path.join(toBots, bot.id);
              const existsOld = fs.existsSync(oldCwd);
              const existsNew = fs.existsSync(newCwd);
              const conflict = mode === 'move' && existsNew;
              plan.push({ botId: bot.id, name: bot.name, oldCwd, newCwd, existsOld, existsNew, conflict });
            }
            if (plan.length === 0) throw new Error('没有位于旧工作区 bots/ 下的机器人可迁移');
            const conflicts = plan.filter((item) => item.conflict);
            if (dryRun) {
              return { ok: conflicts.length === 0, dryRun: true, from, to, mode, plan, conflicts };
            }
            if (conflicts.length > 0) {
              return { ok: false, dryRun: false, from, to, mode, plan, conflicts, error: '目标目录已存在，未执行任何迁移' };
            }

            const host = runtime.host;
            const running = new Set();
            if (host) {
              for (const bot of runtime.config.listBots()) {
                const instance = host.runtimeOf(bot.id);
                if (instance && instance.status !== 'idle' && instance.status !== 'stopped') running.add(bot.id);
              }
            }
            fs.mkdirSync(toBots, { recursive: true, mode: 0o755 });
            const results = [];
            for (const item of plan) {
              let moved = false;
              try {
                const instance = host && host.runtimeOf(item.botId);
                if (instance) {
                  try { await instance.dispose(); } catch (err) { logger.warn('迁移前停止机器人失败 ' + item.botId + ': ' + errText(err)); }
                }
                if (mode === 'move' && item.existsOld) {
                  if (fs.existsSync(item.newCwd)) throw new Error('目标目录已存在: ' + item.newCwd);
                  try {
                    fs.renameSync(item.oldCwd, item.newCwd);
                  } catch (err) {
                    if (err && err.code === 'EXDEV') {
                      fs.cpSync(item.oldCwd, item.newCwd, { recursive: true, errorOnExist: true });
                      fs.rmSync(item.oldCwd, { recursive: true, force: true });
                    } else {
                      throw err;
                    }
                  }
                  moved = true;
                }
                runtime.config.updateBot(item.botId, { cwd: item.newCwd });
                try { db.prepare('UPDATE sessions SET cwd = ? WHERE bot_id = ?').run(item.newCwd, item.botId); } catch { /* ignore */ }
                const fresh = runtime.config.getBot(item.botId);
                if (instance) {
                  instance.cwd = item.newCwd;
                  instance.bot = fresh || instance.bot;
                }
                if (host && host.bots && fresh) host.bots.set(item.botId, fresh);
                results.push({ ...item, ok: true });
              } catch (err) {
                if (moved) {
                  try {
                    if (!fs.existsSync(item.oldCwd) && fs.existsSync(item.newCwd)) fs.renameSync(item.newCwd, item.oldCwd);
                  } catch (rollbackErr) {
                    logger.warn('迁移回滚失败 ' + item.botId + ': ' + errText(rollbackErr));
                  }
                }
                results.push({ ...item, ok: false, error: errText(err) });
              }
            }

            if (host) {
              for (const item of results) {
                if (!item.ok || !running.has(item.botId)) continue;
                try {
                  const instance = host.ensureRuntime(item.botId);
                  const ok = await instance.start();
                  if (!ok) item.restartError = instance.lastError || '启动失败';
                } catch (err) {
                  item.restartError = errText(err);
                }
              }
            }
            const failed = results.filter((item) => !item.ok);
            try {
              runtime.config.audit({
                kind: 'workspace.migrate',
                detail: JSON.stringify({ from, to, mode, total: results.length, failed: failed.length }).slice(0, 2000),
              });
            } catch { /* ignore */ }
            return { ok: failed.length === 0, dryRun: false, from, to, mode, results, failed };
          }
          default:
            throw new Error('未知动作: ' + name);
        }
      },
    },
    runtime: {
      getStatus() {
        const snapshots = runtime.host && typeof runtime.host.snapshot === 'function' ? runtime.host.snapshot() : [];
        const bots = {};
        for (const item of snapshots) bots[item.id] = item;
        return { online: snapshots.some(item => item.connection?.state === 'connected'), bots };
      },
    },
  };

  // 控制台会话有效期（系统设置 console.sessionTtlHours；缺省 7 天）。
  const sessionTtlHours = Number(deployResolved.cfg.console?.sessionTtlHours);
  if (Number.isFinite(sessionTtlHours) && sessionTtlHours > 0) {
    consoleDeps.sessionTtlMs = sessionTtlHours * 60 * 60 * 1000;
  }

  // ── 控制台 ──
  // host/port 允许被控制台覆盖（DEPLOY_KEYS），启动失败时回退到 YAML 的启动配置。
  const consoleBoot = runtime.cfg.console || {};
  if (consoleBoot.enabled !== false) {
    const attempts = [];
    const pushAttempt = (source) => {
      const host = typeof source.host === 'string' && source.host !== '' ? source.host : '127.0.0.1';
      const port = source.port !== undefined && source.port !== null ? Number(source.port) : 6198;
      if (!attempts.some((item) => item.host === host && item.port === port)) attempts.push({ host, port });
    };
    pushAttempt(consoleBoot);
    pushAttempt(cfgBase.console || {});
    try {
      const mod = await import('./console/server.js');
      for (const attempt of attempts) {
        try {
          const server = await mod.createConsoleServer({
            deps: consoleDeps,
            host: attempt.host,
            port: attempt.port,
            token: typeof cfg.console?.token === 'string' ? cfg.console.token : '',
            logger,
          });
          await server.start();
          runtime.console = server;
          // start() 会把内建 auth 回填到 deps.auth：设置页/token 展示用
          runtime.consoleAuth = consoleDeps.auth || null;
          const address = server.address();
          logger.info('控制台已启动: ' + (address && address.url ? address.url : String(address)));
          break;
        } catch (err) {
          logger.warn('控制台启动失败（' + attempt.host + ':' + attempt.port + '）: ' + errText(err));
        }
      }
      if (!runtime.console) logger.warn('控制台未启动（所有地址都失败，不影响机器人）');
    } catch (err) {
      logger.warn('控制台模块不可用（不影响机器人）: ' + errText(err));
      runtime.console = null;
    }
  }

  /**
   * 在线切换控制台监听地址：先起新实例，成功后再停旧实例；失败抛错，旧实例保持运行。
   * @returns {Promise<{host:string, port:number, url:string}|null>}
   */
  runtime.restartConsole = async ({ host, port } = {}) => {
    if (!runtime.console) throw new Error('控制台未运行，无法在线切换');
    const mod = await import('./console/server.js');
    const next = await mod.createConsoleServer({
      deps: consoleDeps,
      host: typeof host === 'string' && host !== '' ? host : '127.0.0.1',
      port: Number(port),
      logger,
    });
    await next.start();
    const old = runtime.console;
    runtime.console = next;
    runtime.consoleAuth = consoleDeps.auth || runtime.consoleAuth;
    // 等当前响应写回浏览器后再停旧实例，避免把这次请求掐断。
    setTimeout(() => {
      Promise.resolve()
        .then(() => old.stop?.())
        .catch((err) => logger.warn('停止旧控制台失败: ' + errText(err)));
    }, 150);
    return next.address();
  };

  // ── dsh Web → QQBot 控制台快捷入口 ──
  // 入口按钮由客户端半提供：lib/client.js 通过 package.json 的 dsh.client 注册为
  // dsh Web 客户端模块，往会话头部「…」菜单里加一项「QQBot 大屏」
  // （官方 Client contextMenus，target=sessionHeader）。
  // Host 半这里只注册同源 302 路由：读取当前 console 配置并跳转，改端口/地址无需动前端。
  try {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        const resolveConsoleUrl = () => {
          try {
            const address = runtime.console && typeof runtime.console.address === 'function' ? runtime.console.address() : null;
            const url = address && address.url ? String(address.url) : '';
            if (url !== '') return url.endsWith('/') ? url : url + '/';
          } catch { /* 控制台未启动/已关闭 */ }
          // console.enabled=false 只表示「本 profile 不启动控制台」（例如 web profile 只放入口，
          // 控制台跑在机器人 profile 里）；跳转仍按配置的 host/port 生成。
          const consoleCfg = (runtime.cfg && runtime.cfg.console) || {};
          let host = typeof consoleCfg.host === 'string' && consoleCfg.host !== '' ? consoleCfg.host : '127.0.0.1';
          if (host === '0.0.0.0' || host === '::') host = '127.0.0.1';
          const port = Number(consoleCfg.port) || 6198;
          return 'http://' + host + ':' + port + '/';
        };
        // register 返回 disposer：包一层 effect，插件热卸载/移除时自动撤掉路由
        const disposeRoute = webCtx.webServer.register({
          kind: 'exact',
          path: '/qqbot-dashboard',
          handler: (req, res) => {
            const target = resolveConsoleUrl();
            if (target === '') {
              res.statusCode = 503;
              res.setHeader('content-type', 'text/plain; charset=utf-8');
              res.end('QQBot 控制台未启用（dsh-qqbot-buddy 配置 console.enabled）');
              return;
            }
            res.statusCode = 302;
            res.setHeader('location', target);
            res.setHeader('cache-control', 'no-store');
            res.end();
          },
        });
        if (typeof webCtx.effect === 'function') webCtx.effect(() => disposeRoute);
        logger.info('dsh Web 快捷入口已注册: /qqbot-dashboard');
      } catch (err) {
        logger.warn('dsh Web 快捷入口注册失败: ' + errText(err));
      }
    });
  } catch (err) {
    logger.warn('dsh Web 快捷入口注入失败: ' + errText(err));
  }

  // ── 机器人宿主 ──
  try {
    const mod = await import('./host/agent.js');
    runtime.host = await mod.createBotHost({ ctx, runtime, config: cfg, logger });
    // QQ 传输层：lib/qq/gateway.js 提供 createQqTransportFactory，按 bot 注册
    try {
      const gw = await import('./qq/gateway.js');
      if (gw && typeof gw.createQqTransportFactory === 'function') {
        const factory = gw.createQqTransportFactory({ ctx, runtime, logger });
        // 全局工厂：控制台运行期新建的 bot 也会自动挂载
        runtime.host.setTransportFactory((instance) => factory(instance));
      }
      // 插件作用域工具（qqbot_* / memory_*）：注册到每个 agent scope
      try {
        const toolMod = await import('./tools/index.js');
        if (toolMod && typeof toolMod.createToolFactory === 'function') {
          const pluginToolFactory = toolMod.createToolFactory({ ctx, runtime, logger });
          const mountMod = await import('./host/tool-mounts.js');
          // 先按能力把宿主工具插件（fs/web/bash/skill…）挂到 agent scope，再注册插件自带工具
          // 供「被动能力激活」时补挂（host/agent.js refreshToolPolicy → mountActiveToolsFor）
          const mountTools = (args) => mountMod.mountFeatureTools({ logger, ...args });
          runtime.mountTools = mountTools;
          if (typeof runtime.host.setToolMounter === 'function') runtime.host.setToolMounter(mountTools);
          else runtime.host.mountTools = mountTools;
          runtime.toolFactory = async (args) => {
            let mounted = [];
            try {
              // preset 已经按配置档装配好宿主工具插件时跳过（同一插件不能挂两份）
              if (!args || args.skipHostMount !== true) {
                mounted = await mountMod.mountFeatureTools({
                  agentCtx: args.agentCtx,
                  settings: args.settings,
                  logger,
                  isAllowed: args.isAllowed,
                  isActive: args.isActive,
                  isAdmitted: args.isAdmitted,
                  mounted: args.mounted,
                });
              }
            } catch (err) {
              logger.warn('挂载宿主工具插件失败（继续）: ' + errText(err));
            }
            const registered = await pluginToolFactory(args);
            return { mounted, ...(registered && typeof registered === 'object' ? registered : {}) };
          };
          runtime.host.setToolFactory(runtime.toolFactory);
        }
      } catch { /* 工具包尚未提供时静默跳过（M2b） */ }
    } catch (err) {
      logger.warn('QQ 传输层未就绪: ' + errText(err));
    }
    if (runtime.cfg.autoStart !== false) await runtime.host.startAll();

    // 群日报定时器：host 就绪后再启动（投递需要 transport.messageSender）
    if (runtime.host && runtime.daily && typeof runtime.daily.startScheduler === 'function') {
      try {
        stopDailyScheduler = runtime.daily.startScheduler();
      } catch (err) { logger.warn('启动群日报调度失败: ' + errText(err)); }
    }
  } catch (err) {
    logger.warn('机器人宿主不可用: ' + errText(err));
    runtime.host = null;
  }

  // 知识治理定时器（不需要 host，只读写 SQLite）：启动即检查一次，之后每 30 分钟看间隔配置。
  if (runtime.kb && typeof runtime.kb.listDocs === 'function') {
    try {
      const hygieneMod = await import('./core/kb/hygiene.js');
      stopKbHygiene = hygieneMod.startHygieneScheduler({ kb: runtime.kb, config: configStore, logger });
    } catch (err) { logger.warn('启动知识治理调度失败: ' + errText(err)); }
  }

  // 维护任务：审计保留期清理（每天最多一次；不需要 host）。保留期跟随系统设置热更。
  try {
    const maintMod = await import('./core/maintenance.js');
    stopMaintenance = maintMod.startMaintenanceScheduler({
      db,
      dataDir,
      logger,
      onMemorySweep: () => { try { runtime.memoryVectors?.invalidate?.(); } catch { /* ignore */ } },
      getBackupConfig: () => (runtime.cfg && runtime.cfg.backup ? runtime.cfg.backup : {}),
      getRetainDays: () => {
        const audit = runtime.cfg && runtime.cfg.audit ? runtime.cfg.audit : {};
        const days = Number(audit.retainDays);
        return Number.isFinite(days) && days > 0 ? days : 90;
      },
    });
  } catch (err) { logger.warn('启动维护任务失败: ' + errText(err)); }

  // ── 生命周期 ──
  if (ctx && typeof ctx.effect === 'function') {
    try {
      // 返回清理 Promise，让 Cordis 在重新装配前等待连接、会话写锁和数据库释放。
      ctx.effect(() => async () => {
        if (lastRuntime === runtime) lastRuntime = null;
        if (apply.lastRuntime === runtime) apply.lastRuntime = null;
        if (globalThis.__QQBOT_V2_DEBUG__?.runtime === runtime) delete globalThis.__QQBOT_V2_DEBUG__;
        for (const stop of [stopDailyScheduler, stopKbHygiene, stopMaintenance]) {
          try { stop?.(); } catch (err) { logger.warn('停止定时器失败: ' + errText(err)); }
        }
        try { runtime.memoryVectors?.dispose?.(); } catch { /* ignore */ }
        try { await runtime.host?.disposeAll?.(); } catch (err) { logger.warn('停止机器人失败: ' + errText(err)); }
        try { await runtime.console?.stop?.(); } catch (err) { logger.warn('停止控制台失败: ' + errText(err)); }
        events.clear();
        try { runtime.policyWorker.close(); } catch { /* 进程退出后可识别遗留回执 */ }
        closeDb(db);
      }, 'qqbot-buddy.v2.lifecycle');
    } catch (err) {
      logger.warn('注册生命周期失败: ' + errText(err));
    }
  }

  lastRuntime = runtime;
  apply.lastRuntime = runtime;
  // debug 可能来自控制台覆盖（DB），以最终部署配置为准。
  if (typeof logger.setDebug === 'function') logger.setDebug(runtime.cfg.debug === true);
  if (runtime.cfg.debug === true) {
    try { globalThis.__QQBOT_V2_DEBUG__ = { runtime, at: Date.now() }; } catch { /* ignore */ }
  }
  logger.info('qqbot-buddy v2 已加载 (dataDir=' + dataDir + ', workspace=' + workspaceRoot + ')');
  // 注意：cordis 会把 async apply 的返回值当作 effect 收集（then(safeCollect)），
  // 返回普通对象会抛 "TypeError: Invalid effect" 并卸载整个插件。
  // 因此这里**不能 return runtime**；调试用 getRuntime() / apply.lastRuntime。
}

export { VERSION };
