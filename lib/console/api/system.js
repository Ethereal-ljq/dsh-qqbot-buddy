/**
 * console/api/system —— 「系统 → 系统设置」的整机接口。
 *
 * GET  /api/system               整机快照：版本/路径/DB 体积/bot 工作目录/控制台/访问摘要
 * GET  /api/system/settings      系统级设置项（值 + 来源 + 生效方式）
 * PUT  /api/system/settings      保存（白名单 + 校验 + 写全局层 + 热更 + 可选重启机器人）
 * GET  /api/system/fs/dirs?path= 只读目录浏览（工作区选择器）
 * GET  /api/system/token         取当前控制台 token 明文（已登录；审计留痕）
 *
 * 设计约定见 docs/PLAN-system-settings.md：
 * - 系统项 key 与 cordis 部署配置同名，scope 一律 global；
 * - 优先级：控制台（DB 全局层）> 启动配置；来源只有 console / startup 两档；
 * - 校验失败 400 且不落库；改了需重启机器人的项由前端显式勾选是否重启。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  getPath, leafPaths, setPath, deepMerge, schemaPayload, coerceSetting, defaults, compactionPolicy,
  maskSecretDoc, stripUnchangedSecretDoc, sanitizeCredentialMerge, isSecretKey, SECRET_MASK,
} from '../../core/config/schema.js';
import { openDb } from '../../core/db.js';
import { guardLegacyWrite } from '../../core/policy-store.js';
import { mediaRetentionHours, prepareWorkspaceRoot, validateTimezone, resolveDeploy } from '../../core/config/deploy.js';
import {
  collectDbStats, collectRecentAudit, backupDatabase, listBackups as listBackupsShared, pruneBackups,
} from '../../core/maintenance.js';
import {
  HttpError, badRequest, guard, audit, requireConfig, queryString, safeCall, toNestedSettings, flattenSettings,
  diffAuditChanges, formatAuditDetail,
} from './helpers.js';

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/** 探测 host:port 是否能绑定（不占端口，仅用于保存前校验）。 */
function probeListen(host, port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (err) => reject(err));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

const SYSTEM_SECTION_IDS = [
  'system.runtime', 'system.conversation', 'system.access',
  'system.console', 'system.data', 'system.about',
];

/** 系统分节 + 设置项（按 order 排序）。 */
function systemSchema() {
  const payload = schemaPayload();
  const ids = new Set(SYSTEM_SECTION_IDS);
  const sections = (payload.sections || []).filter((section) => ids.has(section.id))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const items = (payload.items || []).filter((item) => ids.has(item.section));
  return { sections, items };
}

/** 全局层里真实存在的叶子（用于来源判断）。 */
function rawLeafSet(raw) {
  return new Set(leafPaths(raw && typeof raw === 'object' ? raw : {}));
}

/** 读取当前生效部署配置（优先 runtime.cfg，回退全局层）。 */
function effectiveCfg(deps) {
  const rt = typeof deps.getRuntime === 'function' ? safeCall(() => deps.getRuntime(), null) : null;
  if (rt && rt.cfg && typeof rt.cfg === 'object') return { cfg: rt.cfg, runtime: rt };
  const config = requireConfig(deps);
  const global = safeCall(() => config.getSettings(''), {}) || {};
  return { cfg: global, runtime: rt };
}

/** 目录体积（递归，最多 5000 个文件；失败返回 null）。 */
function dirSize(dir) {
  let total = 0;
  let count = 0;
  const walk = (current, depth) => {
    if (depth > 6 || count > 5000) return;
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      count += 1;
      if (count > 5000) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!entry.isFile()) continue;
      try { total += fs.statSync(full).size; } catch { /* ignore */ }
    }
  };
  walk(dir, 0);
  return total;
}

function isInside(child, parent) {
  if (!child || !parent) return false;
  return child === parent || child.startsWith(parent + path.sep);
}

function consoleInfo(deps, runtime) {
  const paths = deps.paths || {};
  const cfg = runtime && runtime.cfg ? runtime.cfg : {};
  const consoleCfg = cfg.console && typeof cfg.console === 'object' ? cfg.console : {};
  let url = '';
  let host = consoleCfg.host || '127.0.0.1';
  let port = consoleCfg.port !== undefined && consoleCfg.port !== null ? Number(consoleCfg.port) : 6198;
  try {
    const address = runtime && runtime.console && typeof runtime.console.address === 'function'
      ? runtime.console.address()
      : null;
    if (address) {
      url = address.url ? String(address.url) : '';
      if (typeof address.host === 'string' && address.host !== '') host = address.host;
      if (Number.isFinite(Number(address.port))) port = Number(address.port);
    }
  } catch { /* ignore */ }
  const nonLoopback = !['127.0.0.1', '::1', 'localhost'].includes(String(host));
  const tokenFile = paths.tokenFile || '';
  let tokenFileExists = false;
  try { tokenFileExists = tokenFile !== '' && fs.existsSync(tokenFile); } catch { /* ignore */ }
  return {
    enabled: consoleCfg.enabled !== false,
    host,
    port,
    url,
    nonLoopback,
    tokenFile,
    tokenFileExists,
  };
}

function accessSummary(cfg) {
  const access = cfg.access && typeof cfg.access === 'object' ? cfg.access : {};
  const c2cMode = access.c2cMode || 'allowlist';
  const groupMode = access.groupMode || 'allowlist';
  const c2cAllow = Array.isArray(access.c2cAllow) ? access.c2cAllow : [];
  const groupAllow = Array.isArray(access.groupAllow) ? access.groupAllow : [];
  return {
    c2cMode,
    c2cAllow,
    groupMode,
    groupAllow,
    c2cCount: c2cAllow.length,
    groupCount: groupAllow.length,
    open: c2cMode === 'open' || groupMode === 'open',
    emptyAllowlist: (c2cMode === 'allowlist' && c2cAllow.length === 0)
      || (groupMode === 'allowlist' && groupAllow.length === 0),
  };
}

function getSystemInfo(ctx) {
  const deps = ctx.deps || {};
  const { cfg, runtime } = effectiveCfg(deps);
  const config = requireConfig(deps);
  const paths = deps.paths || {};
  const dshCwd = process.cwd();
  const workspaceRoot = (runtime && runtime.paths && runtime.paths.workspaceRoot) || paths.workspaceRoot || dshCwd;
  const stats = safeCall(() => collectDbStats({ db: deps.db, dbPath: paths.dbPath }), { bytes: 0, walBytes: 0, totalBytes: 0, tables: {} });
  const botRows = safeCall(() => config.listBots(), []) || [];
  const bots = botRows.map((bot) => {
    const cwd = bot.cwd || '';
    return {
      id: bot.id,
      name: bot.name,
      enabled: Boolean(bot.enabled),
      cwd,
      exists: Boolean(cwd) && safeCall(() => fs.existsSync(cwd), false),
      underWorkspace: isInside(cwd, workspaceRoot),
      bytes: cwd ? safeCall(() => dirSize(cwd), null) : null,
    };
  });
  // 迁移向导的默认旧根：从「不在当前工作区、且路径形如 .../bots/<id>」的 bot 反推。
  const outsideBot = bots.find((bot) => !bot.underWorkspace && bot.cwd && /[\\/]bots[\\/][^\\/]+$/.test(bot.cwd));
  const suggestedFrom = outsideBot ? outsideBot.cwd.replace(/[\\/]bots[\\/][^\\/]+$/, '') : '';
  return {
    version: ctx.console?.version || '',
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    startedAt: ctx.console?.startedAt || 0,
    uptimeMs: ctx.console?.uptimeMs || 0,
    paths: {
      dataDir: paths.dataDir || '',
      dbPath: paths.dbPath || '',
      workspaceRoot,
      tokenFile: paths.tokenFile || '',
      webDist: paths.webDist || '',
    },
    db: stats,
    console: consoleInfo(deps, runtime),
    workspace: {
      root: workspaceRoot,
      dshCwd,
      outsideDsh: !isInside(workspaceRoot, path.resolve(dshCwd)),
      botPattern: path.join(workspaceRoot, 'bots', '<botId>'),
      suggestedFrom,
    },
    deploy: {
      autoStart: cfg.autoStart !== false,
      debug: cfg.debug === true,
      maxBots: Number(cfg.maxBots) || 0,
      textChunkLimit: Number(cfg.textChunkLimit) || 4500,
      historyLimit: Number(cfg.historyLimit) || 0,
      processingTimeoutMs: Number(cfg.processingTimeoutMs) || 0,
      maxQueue: Number(cfg.maxQueue) || 0,
      mediaTtlHours: mediaRetentionHours(cfg.media?.ttlHours),
      auditRetainDays: cfg.audit && Number.isFinite(Number(cfg.audit.retainDays)) ? Number(cfg.audit.retainDays) : 90,
    },
    access: accessSummary(cfg),
    accessDenied: runtime && runtime.accessLog ? safeCall(() => runtime.accessLog.list({ limit: 20 }), []) : [],
    bots,
    auditRecent: safeCall(() => collectRecentAudit({ db: deps.db, limit: 10 }), []),
    env: {
      qqbotBaseUrl: typeof process.env.QQBOT_BASE_URL === 'string' ? process.env.QQBOT_BASE_URL : '',
    },
  };
}

/** 组装设置列表（不写审计，供保存后复用）。 */
function buildSettings(deps) {
  const config = requireConfig(deps);
  const { cfg, runtime } = effectiveCfg(deps);
  const schema = systemSchema();
  const raw = safeCall(() => config.getGlobalRaw(), {}) || {};
  const leaves = rawLeafSet(raw);
  const skipped = new Map();
  if (runtime && Array.isArray(runtime.deploySkipped)) {
    for (const item of runtime.deploySkipped) skipped.set(item.key, item.reason);
  }
  const values = {};
  const sources = {};
  const warnings = [];
  for (const item of schema.items) {
    const value = getPath(cfg, item.key, item.default);
    values[item.key] = value === undefined ? item.default : value;
    sources[item.key] = leaves.has(item.key) ? 'console' : 'startup';
    if (skipped.has(item.key)) {
      warnings.push(item.key + '：' + skipped.get(item.key) + '（已回落到启动配置）');
    }
  }
  return { sections: schema.sections, items: schema.items, values, sources, warnings };
}

function getSettings(ctx) {
  const deps = ctx.deps || {};
  const payload = buildSettings(deps);
  return payload;
}

/** 逐个叶子校验并写入全局层。 */
function confirmExposure(deps, before, after, confirm) {
  const base=deps.getRuntime?.()?.cfgBase ?? {};
  const old=resolveDeploy({base,raw:before}).cfg.access;
  const next=resolveDeploy({base,raw:after}).cfg.access;
  const open=(cfg,k)=>cfg?.[k+'Mode']==='open' || (cfg?.[k+'Mode']!=='disabled' && cfg?.[k+'Allow']?.includes('*'));
  if (confirm!=='OPEN' && ['group','c2c'].some(k=>!open(old,k) && open(next,k)))
    throw new HttpError(400,'confirm_required','该操作会向所有群聊或私聊开放系统准入，请输入 OPEN 确认');
}

function writeSystemPatch(deps, body) {
  const config = requireConfig(deps);
  const schema = systemSchema();
  const map = new Map(schema.items.map((item) => [item.key, item]));
  // body 可以是 {values:{...}} / 扁平键；confirm / restartBots 是控制字段，不进设置树。
  let valuesInput = body.values && typeof body.values === 'object' && !Array.isArray(body.values)
    ? body.values
    : {};
  if (Object.keys(valuesInput).length === 0) {
    for (const [key, value] of Object.entries(body)) {
      if (key === 'confirm' || key === 'restartBots') continue;
      valuesInput[key] = value;
    }
  }
  const patch = toNestedSettings(valuesInput, schema.items);
  if (Object.keys(patch).length === 0) throw badRequest('没有可更新的系统设置项');

  const dataDir = (deps.paths && deps.paths.dataDir) || '';
  const nextRaw = deepMerge(safeCall(() => config.getGlobalRaw(), {}) || {}, {});
  const warnings = [];
  const applied = [];
  let openRequested = false;

  for (const leaf of leafPaths(patch)) {
    const item = map.get(leaf);
    if (!item) throw badRequest('未知系统设置项: ' + leaf);
    let value = getPath(patch, leaf);

    if (leaf === 'workspaceRoot') {
      // 空串 = 跟随 dsh 启动目录；保存空串而不是解析后的绝对路径，重启时才能继续跟随。
      const rawInput = typeof value === 'string' ? value.trim() : value;
      const prep = prepareWorkspaceRoot(rawInput, { cwd: process.cwd(), dataDir, fallback: process.cwd() });
      if (!prep.ok) throw badRequest(prep.error, 'invalid_workspace');
      if (prep.warning) warnings.push(prep.warning);
      value = rawInput === '' ? '' : prep.resolved;
    }
    if (leaf === 'timezone') {
      const check = validateTimezone(value);
      if (!check.ok) throw badRequest(check.error, 'invalid_timezone');
      value = check.value;
    }
    if (leaf === 'console.host') {
      const text = String(value === undefined || value === null ? '' : value).trim();
      if (text === '' || /\s/.test(text) || text.length > 255) throw badRequest('控制台监听地址非法');
      value = text;
    }
    if (leaf === 'console.port') {
      const num = Number(value);
      if (!Number.isInteger(num) || num < 1 || num > 65535) throw badRequest('控制台端口需要 1–65535 的整数');
      value = num;
    }
    if (Array.isArray(value) && /Allow$/.test(leaf)) {
      if (value.length > 500) throw badRequest(leaf + ' 最多 500 项');
      for (const entry of value) {
        if (typeof entry === 'string' && entry.length > 128) throw badRequest(leaf + ' 单项不能超过 128 字符');
      }
    }

    const coerced = coerceSetting(item, value, warnings);
    if (coerced === undefined) throw badRequest(leaf + ' 取值非法');
    if ((leaf === 'access.c2cMode' || leaf === 'access.groupMode') && coerced === 'open') openRequested = true;
    if (['access.groupAllow','access.c2cAllow'].includes(leaf) && coerced.includes('*')) openRequested=true;
    setPath(nextRaw, leaf, coerced);
    applied.push(leaf);
  }

  const confirm = typeof body.confirm === 'string' ? body.confirm.trim() : '';
  if (openRequested && confirm !== 'OPEN') {
    throw new HttpError(400, 'confirm_required', '把访问策略改成 open 需要二次确认：请提交 confirm="OPEN"');
  }

  confirmExposure(deps,config.getGlobalRaw(),nextRaw,confirm);
  guard(() => config.writeGlobalRaw(nextRaw));
  return { applied, warnings };
}

async function putSettings(ctx) {
  const deps = ctx.deps || {};
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  const config = requireConfig(deps);
  // 控制台切换失败时要整体回滚这次保存
  const previousRaw = deepMerge(safeCall(() => config.getGlobalRaw(), {}) || {}, {});
  const { applied, warnings } = writeSystemPatch(deps, body);

  // 热更部署配置（workspaceRoot / debug / 消息上限…）
  let appliedInfo = null;
  if (typeof deps.applySystemSettings === 'function') {
    appliedInfo = guard(() => deps.applySystemSettings()) || null;
  }

  // 保存 web.grouping 后，非破坏性补登记现有会话（bot 模式下老会话也能立即进组）。
  let synced = null;
  if (applied.includes('web.grouping') && deps.actions && typeof deps.actions.run === 'function') {
    const grouping = appliedInfo && appliedInfo.cfg && appliedInfo.cfg.web
      ? appliedInfo.cfg.web.grouping
      : '';
    if (grouping && grouping !== 'off') {
      try { synced = await deps.actions.run('sync-workspaces', {}); } catch (err) { synced = { error: errText(err) }; }
    }
  }

  // 控制台 host/port：先起新实例，成功才停旧实例；失败回滚这次保存。
  const consoleChanged = applied.some((key) => key === 'console.host' || key === 'console.port');
  let consoleRestarted = false;
  let consoleUrl = null;
  if (consoleChanged) {
    const runtime = typeof deps.getRuntime === 'function' ? safeCall(() => deps.getRuntime(), null) : null;
    const current = runtime && runtime.console && typeof runtime.console.address === 'function'
      ? safeCall(() => runtime.console.address(), null)
      : null;
    const nextCfg = runtime && runtime.cfg && runtime.cfg.console ? runtime.cfg.console : {};
    const nextHost = typeof nextCfg.host === 'string' && nextCfg.host !== '' ? nextCfg.host : '127.0.0.1';
    const nextPort = Number(nextCfg.port) || 6198;
    const same = Boolean(current) && current.port === nextPort && String(current.host) === nextHost;
    const rollback = () => {
      guard(() => config.writeGlobalRaw(previousRaw));
      if (typeof deps.applySystemSettings === 'function') guard(() => deps.applySystemSettings());
    };
    if (!current) {
      rollback();
      throw badRequest('控制台未运行或地址不可读，无法在线切换；请重启 dsh 生效', 'console_restart_failed');
    }
    if (!same && current.port === nextPort) {
      rollback();
      throw badRequest('只改监听地址时请同时改端口（旧实例占着同一端口），或重启 dsh', 'console_restart_failed');
    }
    if (!same) {
      try {
        await probeListen(nextHost, nextPort);
        if (typeof deps.restartConsole !== 'function') throw new Error('控制台未启用');
        const address = await deps.restartConsole({ host: nextHost, port: nextPort });
        consoleRestarted = true;
        consoleUrl = address && address.url ? address.url : null;
      } catch (err) {
        rollback();
        throw badRequest('控制台切换失败：' + errText(err), 'console_restart_failed');
      }
    }
  }

  // 改了需要重启机器人的项：只有显式勾选才重启运行中的 bot。
  const schema = systemSchema();
  const restartKeys = schema.items
    .filter((item) => item.apply === 'bot-restart' && applied.includes(item.key))
    .map((item) => item.key);
  let restarted = null;
  if (body.restartBots === true && restartKeys.length > 0 && deps.actions && typeof deps.actions.run === 'function') {
    const host = typeof deps.getHost === 'function' ? safeCall(() => deps.getHost(), null) : null;
    const botIds = safeCall(() => (host && typeof host.runtimes === 'function' ? host.runtimes() : []), [])
      .filter((instance) => instance && ['ready', 'starting', 'error', 'no-transport'].includes(instance.status))
      .map((instance) => instance.id);
    if (botIds.length > 0) {
      restarted = await deps.actions.run('restart-bots', { botIds });
    }
  }

  const nextRawNow = safeCall(() => config.getGlobalRaw(), {}) || {};
  const sysChanges = diffAuditChanges(previousRaw, nextRawNow, { keys: applied });
  audit(deps, {
    kind: 'system.settings.patch',
    detail: formatAuditDetail({
      target: 'system',
      summary: '修改系统设置（变更 ' + sysChanges.length + ' 项）',
      changes: sysChanges,
    }),
  });
  const accessFields = applied.filter((key) => key.startsWith('access.'));
  if (accessFields.length > 0) {
    const modeChanged = accessFields.includes('access.c2cMode') || accessFields.includes('access.groupMode');
    const accessChanges = sysChanges.filter((item) => item.field.startsWith('access.'));
    audit(deps, {
      kind: modeChanged ? 'access.mode' : 'access.allow',
      detail: formatAuditDetail({
        target: 'access',
        summary: 'fields=' + accessFields.join(','),
        changes: accessChanges,
      }),
    });
  }

  const list = buildSettings(deps);
  return {
    ...list,
    applied,
    warnings: [...(list.warnings || []), ...warnings],
    workspaceChanged: Boolean(appliedInfo && appliedInfo.workspaceChanged),
    workspaceRoot: appliedInfo ? appliedInfo.workspaceRoot : list.values.workspaceRoot,
    restarted,
    restartRequired: restartKeys,
    consoleRestarted,
    consoleUrl,
    synced,
  };
}

function listDirs(ctx) {
  const deps = ctx.deps || {};
  const runtime = typeof deps.getRuntime === 'function' ? safeCall(() => deps.getRuntime(), null) : null;
  const paths = deps.paths || {};
  const candidates = [
    { id: 'home', label: '用户主目录', path: os.homedir() },
    { id: 'dsh', label: 'dsh 启动目录', path: process.cwd() },
    { id: 'workspace', label: '当前工作区', path: (runtime && runtime.paths && runtime.paths.workspaceRoot) || paths.workspaceRoot || '' },
    { id: 'data', label: '插件数据目录', path: paths.dataDir || '' },
  ];
  const roots = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (typeof candidate.path !== 'string' || candidate.path === '') continue;
    let real = '';
    try { real = fs.realpathSync(candidate.path); } catch { continue; }
    if (seen.has(real)) continue;
    seen.add(real);
    roots.push({ id: candidate.id, label: candidate.label, path: real });
  }
  if (roots.length === 0) throw new HttpError(501, 'not_ready', '目录浏览不可用：没有可访问的根目录');

  const requested = queryString(ctx.query, 'path') || roots[0].path;
  let real = '';
  try { real = fs.realpathSync(requested); } catch { throw badRequest('目录不存在: ' + requested, 'invalid_path'); }
  const root = roots.find((item) => real === item.path || real.startsWith(item.path + path.sep));
  if (!root) throw badRequest('只能浏览受限制的根目录之内', 'invalid_path');
  let stat;
  try { stat = fs.statSync(real); } catch { throw badRequest('目录不存在', 'invalid_path'); }
  if (!stat.isDirectory()) throw badRequest('不是目录', 'invalid_path');

  const entries = [];
  try {
    for (const entry of fs.readdirSync(real, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.')) continue;
      entries.push({ name: entry.name, path: path.join(real, entry.name) });
      if (entries.length >= 500) break;
    }
  } catch (err) {
    throw badRequest('读取目录失败: ' + (err && err.message ? err.message : String(err)), 'invalid_path');
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return {
    path: real,
    parent: real === root.path ? null : path.dirname(real),
    root,
    roots,
    entries,
  };
}

function readToken(ctx) {
  const deps = ctx.deps || {};
  const auth = deps.auth;
  if (!auth || typeof auth.readToken !== 'function') throw new HttpError(501, 'not_ready', '控制台鉴权尚未装配');
  const token = safeCall(() => auth.readToken(), null);
  if (!token) throw new HttpError(404, 'not_found', 'token 明文文件不存在（可在系统设置里重置）');
  audit(deps, { kind: 'console.token.read', detail: 'via system settings' });
  return { token, tokenFile: (deps.paths && deps.paths.tokenFile) || '' };
}

/** 从对象里删除点号路径的叶子；父对象空了就一并清掉。 */
function removeLeaf(target, key) {
  const parts = String(key).split('.');
  const stack = [];
  let node = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!node || typeof node !== 'object') return false;
    stack.push([node, parts[i]]);
    node = node[parts[i]];
  }
  if (!node || typeof node !== 'object') return false;
  const last = parts[parts.length - 1];
  if (!(last in node)) return false;
  delete node[last];
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const [parent, name] = stack[i];
    const child = parent[name];
    if (child && typeof child === 'object' && !Array.isArray(child) && Object.keys(child).length === 0) {
      delete parent[name];
    } else {
      break;
    }
  }
  return true;
}

/** POST /api/system/settings/reset：删掉控制台覆盖值，回落到启动配置。 */
async function resetSettings(ctx) {
  const deps = ctx.deps || {};
  const config = requireConfig(deps);
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  const keys = Array.isArray(body.keys) ? body.keys.map((item) => String(item)).filter((item) => item !== '') : [];
  if (keys.length === 0) throw badRequest('需要 keys（要恢复的设置项）');
  const schema = systemSchema();
  const known = new Set(schema.items.map((item) => item.key));
  for (const key of keys) {
    if (!known.has(key)) throw badRequest('未知系统设置项: ' + key);
  }

  const raw = deepMerge(safeCall(() => config.getGlobalRaw(), {}) || {}, {});
  const removed = [];
  for (const key of keys) {
    if (removeLeaf(raw, key)) removed.push(key);
  }
  if (removed.length === 0) {
    return { ...buildSettings(deps), reset: [], note: '这些项本来就没有控制台覆盖值' };
  }
  confirmExposure(deps,config.getGlobalRaw(),raw,body.confirm);
  guard(() => config.writeGlobalRaw(raw));

  let appliedInfo = null;
  if (typeof deps.applySystemSettings === 'function') {
    appliedInfo = guard(() => deps.applySystemSettings()) || null;
  }

  const restartKeys = schema.items
    .filter((item) => item.apply === 'bot-restart' && removed.includes(item.key))
    .map((item) => item.key);
  let restarted = null;
  if (body.restartBots === true && restartKeys.length > 0 && deps.actions && typeof deps.actions.run === 'function') {
    const host = typeof deps.getHost === 'function' ? safeCall(() => deps.getHost(), null) : null;
    const botIds = safeCall(() => (host && typeof host.runtimes === 'function' ? host.runtimes() : []), [])
      .filter((instance) => instance && ['ready', 'starting', 'error', 'no-transport'].includes(instance.status))
      .map((instance) => instance.id);
    if (botIds.length > 0) {
      restarted = await deps.actions.run('restart-bots', { botIds });
    }
  }

  audit(deps, { kind: 'system.settings.reset', detail: JSON.stringify(removed).slice(0, 1000) });
  const list = buildSettings(deps);
  return {
    ...list,
    reset: removed,
    workspaceChanged: Boolean(appliedInfo && appliedInfo.workspaceChanged),
    workspaceRoot: appliedInfo ? appliedInfo.workspaceRoot : list.values.workspaceRoot,
    restarted,
    restartRequired: restartKeys,
  };
}

// ── 默认配置（新机器人 / 新配置档的模板）────────────────────

/** 配置档级 schema（编辑器与默认配置共用）。 */
function profileSchema() {
  const payload = schemaPayload();
  const items = (payload.items || []).filter((item) => item.scope === 'profile');
  const sectionIds = new Set(items.map((item) => item.section));
  const sections = (payload.sections || []).filter((section) => sectionIds.has(section.id));
  const groups = (payload.groups || []).filter((group) => sections.some((section) => section.group === group.id));
  return { groups, sections, items };
}

function maskDisplayValue(key, value) {
  if (!isSecretKey(key)) return value;
  if (typeof value === 'string' && value !== '') return SECRET_MASK;
  return value;
}

function defaultsPayload(config) {
  const schema = profileSchema();
  const { values, leaves, raw } = config.getDefaults();
  return {
    groups: schema.groups,
    sections: schema.sections,
    items: schema.items,
    values: flattenSettings(schema.items, maskSecretDoc(values)),
    leaves,
    overridden: leafPaths(raw),
  };
}

function unwrapValues(body) {
  if (body && body.values && typeof body.values === 'object' && !Array.isArray(body.values)) return body.values;
  const out = {};
  for (const [key, value] of Object.entries(body || {})) {
    if (key === 'confirm' || key === 'restartBots' || key === 'dryRun' || key === 'botId') continue;
    out[key] = value;
  }
  return out;
}

function getDefaults(ctx) {
  const deps = ctx.deps || {};
  const config = requireConfig(deps);
  return defaultsPayload(config);
}

function putDefaults(ctx) {
  const deps = ctx.deps || {};
  const config = requireConfig(deps);
  const schema = profileSchema();
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  const rawPatch = toNestedSettings(unwrapValues(body), schema.items);
  // 剥离未变更的 secret 掩码/空串，再经 config.patchDefaults 执行端点变更清旧密钥护栏
  const existing = config.getDefaults().raw || {};
  const patch = sanitizeCredentialMerge(existing, stripUnchangedSecretDoc(rawPatch));
  if (Object.keys(patch).length === 0) {
    return { ...defaultsPayload(config), warnings: [] };
  }
  const result = guard(() => config.patchDefaults(patch));
  const afterDefaults = config.getDefaults().raw || {};
  const defaultChanges = diffAuditChanges(existing, afterDefaults, { keys: leafPaths(patch) });
  audit(deps, {
    kind: 'system.defaults.patch',
    detail: formatAuditDetail({
      target: 'defaults',
      summary: '修改默认模板（变更 ' + defaultChanges.length + ' 项）',
      changes: defaultChanges,
    }),
  });
  return { ...defaultsPayload(config), warnings: result.warnings || [] };
}

function resetDefaults(ctx) {
  const deps = ctx.deps || {};
  const config = requireConfig(deps);
  guard(() => config.resetDefaults());
  audit(deps, { kind: 'system.defaults.reset', detail: '' });
  return defaultsPayload(config);
}

/** 把某个配置档里"偏离内置默认"的键复制成默认配置模板（单事务原子替换，读取一律脱敏）。 */
function copyDefaultsFromProfile(ctx) {
  const deps = ctx.deps || {};
  const config = requireConfig(deps);
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  const botId = typeof body.botId === 'string' ? body.botId.trim() : '';
  if (botId === '') throw badRequest('需要 botId');
  const profiles = safeCall(() => config.listProfiles(botId), []) || [];
  const profile = body.profileId
    ? safeCall(() => config.getProfile(String(body.profileId)), null)
    : (profiles.find((item) => item.isDefault) || profiles[0]);
  if (!profile || profile.botId !== botId) throw badRequest('配置档不存在或不属于该机器人');
  const base = defaults(['profile']);
  const patch = {};
  for (const item of profileSchema().items) {
    const value = getPath(profile.data, item.key, undefined);
    if (value === undefined) continue;
    if (JSON.stringify(value) === JSON.stringify(getPath(base, item.key, undefined))) continue;
    setPath(patch, item.key, value);
  }
  if (Object.keys(patch).length === 0) {
    return { ...defaultsPayload(config), note: '该配置档没有偏离内置默认，模板保持不变' };
  }
  guard(() => config.replaceDefaults(patch));
  audit(deps, { kind: 'system.defaults.fromProfile', detail: 'bot=' + botId + ' profile=' + profile.id + ' keys=' + leafPaths(patch).length });
  return defaultsPayload(config);
}

/**
 * 把默认配置应用到现有配置档（默认 dryRun；走统一凭据端点护栏且预览/响应严格脱敏）。
 * body: { botId?, dryRun? }
 */
function applyDefaults(ctx) {
  const deps = ctx.deps || {};
  const config = requireConfig(deps);
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  const { raw } = config.getDefaults();
  const leaves = leafPaths(raw);
  const dryRun = body.dryRun !== false;
  const botId = typeof body.botId === 'string' ? body.botId.trim() : '';
  const bots = botId
    ? [safeCall(() => config.getBot(botId), null)].filter(Boolean)
    : (safeCall(() => config.listBots(), []) || []);
  if (bots.length === 0) throw badRequest('没有可应用的机器人');
  if (leaves.length === 0) return { dryRun, templateLeaves: 0, totalChanges: 0, results: [] };

  const results = [];
  const updates = [];
  for (const bot of bots) {
    const profiles = safeCall(() => config.listProfiles(bot.id), []) || [];
    const profile = profiles.find((item) => item.isDefault) || profiles[0];
    if (!profile) continue;
    // 经凭据护栏计算实际生效补丁（若模板改了 baseUrl 且未提供新 apiKey，则连同清空旧 apiKey）
    const effectivePatch = sanitizeCredentialMerge(profile.data, raw);
    if (deps.db && !dryRun) guard(() => guardLegacyWrite(deps.db, bot.id, effectivePatch));
    guard(() => compactionPolicy(effectivePatch, profile.data));
    const effectiveLeaves = leafPaths(effectivePatch);
    const changes = [];
    for (const leaf of effectiveLeaves) {
      const from = getPath(profile.data, leaf, undefined);
      const to = getPath(effectivePatch, leaf);
      if (JSON.stringify(from) !== JSON.stringify(to)) {
        changes.push({
          key: leaf,
          from: maskDisplayValue(leaf, from),
          to: maskDisplayValue(leaf, to),
        });
      }
    }
    if (!dryRun && changes.length > 0) updates.push({ bot, profile, effectivePatch });
    results.push({
      botId: bot.id,
      botName: bot.name,
      profileId: profile.id,
      profileName: profile.name,
      changes,
    });
  }

  // 所有目标先核对比例，避免在后面的配置档遇到冲突时已修改前面的机器人。
  for (const { bot, profile, effectivePatch } of updates) {
    guard(() => config.updateProfile(profile.id, { data: effectivePatch }));
    if (effectivePatch.embedding) {
      try { deps.memoryVectors?.invalidate?.(bot.id); } catch { /* ignore */ }
    }
  }
  const totalChanges = results.reduce((sum, item) => sum + item.changes.length, 0);
  const auditChanges = [];
  if (!dryRun) {
    for (const item of results) {
      for (const c of item.changes) {
        auditChanges.push({
          field: (item.botName || item.botId) + '/' + (item.profileName || item.profileId) + ' · ' + c.key,
          before: c.from,
          after: c.to,
        });
      }
    }
  }
  audit(deps, {
    kind: 'system.defaults.apply',
    detail: formatAuditDetail({
      target: 'defaults',
      summary: (dryRun ? 'dry-run ' : 'apply ') + 'profiles=' + results.length + ' changes=' + totalChanges,
      changes: auditChanges,
    }),
  });
  return { dryRun, templateLeaves: leaves.length, totalChanges, results };
}

/** POST /api/system/import：导入配置快照里的 settings（global + defaults），跳过掩码凭据并告警，单事务更新模板。 */
function importSnapshot(ctx) {
  const deps = ctx.deps || {};
  const config = requireConfig(deps);
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  const snapshot = body.snapshot && typeof body.snapshot === 'object' ? body.snapshot : null;
  if (!snapshot) throw badRequest('缺少 snapshot');
  const settings = snapshot.settings && typeof snapshot.settings === 'object' ? snapshot.settings : null;
  if (!settings) throw badRequest('快照里没有 settings');
  guard(() => compactionPolicy(settings.defaults));

  const payload = schemaPayload();
  const globalItems = (payload.items || []).filter((item) => item.scope === 'global');
  const warnings = [];
  let globalCount = 0;
  let skipped = 0;

  const existingGlobal = safeCall(() => config.getGlobalRaw(), {}) || {};
  const nextRaw = deepMerge(existingGlobal, {});
  for (const item of globalItems) {
    const value = getPath(settings.global, item.key, undefined);
    if (value === undefined) continue;
    if (item.secret === true && value === SECRET_MASK) {
      skipped += 1;
      warnings.push('凭据项 ' + item.key + ' 为脱敏占位符，已跳过（凭据不随快照迁移，请导入后重新配置）');
      continue;
    }
    const coerced = coerceSetting(item, value, warnings);
    if (coerced === undefined) { skipped += 1; continue; }
    setPath(nextRaw, item.key, coerced);
    globalCount += 1;
  }
  confirmExposure(deps,existingGlobal,nextRaw,body.confirm);
  guard(() => config.writeGlobalRaw(nextRaw));

  let defaultsCount = 0;
  if (settings.defaults && typeof settings.defaults === 'object') {
    const existingDefaults = config.getDefaults().raw || {};
    const template = {};
    const skippedMaskedSecrets = [];
    for (const item of (payload.items || []).filter((entry) => entry.scope === 'profile')) {
      const value = getPath(settings.defaults, item.key, undefined);
      if (value === undefined) continue;
      if (item.secret === true && value === SECRET_MASK) {
        skipped += 1;
        warnings.push('默认模板凭据项 ' + item.key + ' 为脱敏占位符，已跳过（凭据不随快照迁移）');
        skippedMaskedSecrets.push(item.key);
        continue;
      }
      const coerced = coerceSetting(item, value, warnings);
      if (coerced === undefined) continue;
      setPath(template, item.key, coerced);
      defaultsCount += 1;
    }
    // 先检查导入的 baseUrl 是否变更：未变更时才保留本机已有非空凭据；变更则自动清空，绝不带旧密钥去新端点
    const guardedTemplate = sanitizeCredentialMerge(existingDefaults, template);
    for (const key of skippedMaskedSecrets) {
      if (getPath(guardedTemplate, key, undefined) !== undefined) continue;
      const existingSecret = getPath(existingDefaults, key, undefined);
      if (typeof existingSecret === 'string' && existingSecret !== '' && existingSecret !== SECRET_MASK) {
        setPath(guardedTemplate, key, existingSecret);
      }
    }
    guard(() => config.replaceDefaults(guardedTemplate));
  }

  const applied = typeof deps.applySystemSettings === 'function' ? guard(() => deps.applySystemSettings()) : null;
  audit(deps, {
    kind: 'system.import',
    detail: 'global=' + globalCount + ' defaults=' + defaultsCount + ' skipped=' + skipped,
  });
  return {
    ok: true,
    globalCount,
    defaultsCount,
    skipped,
    warnings,
    workspaceChanged: Boolean(applied && applied.workspaceChanged),
    workspaceRoot: applied ? applied.workspaceRoot : undefined,
  };
}

// ── dataDir 迁移（引导式：复制 + 校验 + patch + 重启）────────

const DATA_DIR_TARGETS = ['templates', 'reports', 'tts-media', 'backups'];

function dirBytes(dir) {
  let total = 0;
  let count = 0;
  const walk = (current, depth) => {
    if (depth > 8 || count > 20000) return;
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      count += 1;
      if (count > 20000) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!entry.isFile()) continue;
      try { total += fs.statSync(full).size; } catch { /* ignore */ }
    }
  };
  walk(dir, 0);
  return total;
}

function patchSnippet(target) {
  return [
    '- id: qqbot-buddy',
    '  config:',
    '    dataDir: ' + JSON.stringify(target),
  ].join('\n');
}

function inspectTarget(deps, targetRaw) {
  const source = dataDirOf(deps);
  if (source === '') throw new HttpError(501, 'not_ready', 'dataDir 未装配');
  const target = path.resolve(String(targetRaw || '').trim());
  if (targetRaw === undefined || String(targetRaw || '').trim() === '') throw badRequest('需要目标目录');
  if (target === source) throw badRequest('目标目录与当前 dataDir 相同');
  if (isInside(target, source)) throw badRequest('目标目录不能位于当前 dataDir 内部');
  if (fs.existsSync(target)) {
    let stat;
    try { stat = fs.statSync(target); } catch { throw badRequest('目标路径不可访问'); }
    if (!stat.isDirectory()) throw badRequest('目标路径不是目录');
    let entries = [];
    try { entries = fs.readdirSync(target); } catch { throw badRequest('目标目录不可读'); }
    if (entries.length > 0) throw badRequest('目标目录不是空的；请换一个空目录，避免覆盖已有数据');
  }
  const sourceDb = path.join(source, 'buddy.db');
  const plan = {
    source,
    target,
    dbBytes: safeCall(() => fs.statSync(sourceDb).size, 0) || 0,
    dirs: DATA_DIR_TARGETS.map((name) => {
      const dir = path.join(source, name);
      return { name, exists: fs.existsSync(dir), bytes: fs.existsSync(dir) ? dirBytes(dir) : 0 };
    }),
    tokenFile: (deps.paths && deps.paths.tokenFile) || path.join(source, 'console-token.txt'),
  };
  plan.tokenExists = fs.existsSync(plan.tokenFile);
  return plan;
}

function verifyMigratedDb(target) {
  const file = path.join(target, 'buddy.db');
  if (!fs.existsSync(file)) return { ok: false, error: '目标库里没有 buddy.db' };
  let db = null;
  try {
    db = openDb(file, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check').get();
    const value = integrity && (integrity.integrity_check || integrity['integrity_check']);
    const stats = collectDbStats({ db, dbPath: file });
    return { ok: value === 'ok', integrity: value || 'unknown', tables: stats.tables, bytes: stats.bytes };
  } catch (err) {
    return { ok: false, error: errText(err) };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

async function migrateDataDir(ctx) {
  const deps = ctx.deps || {};
  const config = requireConfig(deps);
  const body = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
  const dryRun = body.dryRun !== false;
  const plan = inspectTarget(deps, body.target);

  if (dryRun) {
    return { ok: true, dryRun: true, ...plan, patch: patchSnippet(plan.target) };
  }

  fs.mkdirSync(plan.target, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(plan.target, 0o700); } catch { /* ignore */ }
  const targetDb = path.join(plan.target, 'buddy.db');
  guard(() => deps.db.prepare('VACUUM INTO ?').run(targetDb));
  try { fs.chmodSync(targetDb, 0o600); } catch { /* ignore */ }

  const copied = [];
  for (const name of DATA_DIR_TARGETS) {
    const from = path.join(plan.source, name);
    if (!fs.existsSync(from)) continue;
    guard(() => fs.cpSync(from, path.join(plan.target, name), { recursive: true, force: true }));
    copied.push(name);
  }
  if (plan.tokenExists) {
    guard(() => fs.copyFileSync(plan.tokenFile, path.join(plan.target, 'console-token.txt')));
    try { fs.chmodSync(path.join(plan.target, 'console-token.txt'), 0o600); } catch { /* ignore */ }
  }

  const verification = verifyMigratedDb(plan.target);
  if (!verification.ok) {
    return {
      ok: false,
      dryRun: false,
      ...plan,
      copied,
      verification,
      error: verification.error || '目标库校验失败（integrity_check != ok）',
      patch: patchSnippet(plan.target),
    };
  }

  const readme = [
    'QQBot Buddy 数据目录迁移',
    '来源：' + plan.source,
    '目标：' + plan.target,
    '时间：' + new Date().toISOString(),
    '',
    '启用新目录：',
    '1) 编辑 profile 的 cordis.patch.yml（或 $DSH_HOME/cordis.patch.yml），加入：',
    patchSnippet(plan.target),
    '2) 重启 dsh。',
    '',
    '回滚：把 dataDir 改回 ' + plan.source + '，重启 dsh。旧目录未删除。',
    '确认新目录正常后，再手动删除旧目录。',
    '',
    '完整性校验：' + verification.integrity,
  ].join('\n');
  try { fs.writeFileSync(path.join(plan.target, 'MIGRATION-README.txt'), readme, { encoding: 'utf8', mode: 0o644 }); } catch { /* ignore */ }

  audit(deps, { kind: 'system.dataDir.migrate', detail: plan.source + ' -> ' + plan.target });
  return {
    ok: true,
    dryRun: false,
    ...plan,
    copied,
    verification,
    patch: patchSnippet(plan.target),
    readme,
  };
}

// ── 数据维护：备份 / VACUUM / 导出快照 ─────────────────────

function dataDirOf(deps) {
  return (deps.paths && deps.paths.dataDir) || '';
}

function backupsDir(deps) {
  const dataDir = dataDirOf(deps);
  if (dataDir === '') throw new HttpError(501, 'not_ready', 'dataDir 未装配');
  return path.join(dataDir, 'backups');
}

function listBackupFiles(deps) {
  const dataDir = dataDirOf(deps);
  if (dataDir === '') return [];
  return safeCall(() => listBackupsShared({ dataDir, limit: 20 }), []) || [];
}

function listBackups(ctx) {
  return { dir: backupsDir(ctx.deps || {}), items: listBackupFiles(ctx.deps || {}) };
}

function createBackup(ctx) {
  const deps = ctx.deps || {};
  const db = deps.db;
  if (!db) throw new HttpError(501, 'not_ready', '数据库未装配');
  const dir = dataDirOf(deps);
  if (dir === '') throw new HttpError(501, 'not_ready', 'dataDir 未装配');
  const result = guard(() => backupDatabase({ db, dataDir: dir }));
  const keep = Number(safeCall(() => {
    const runtime = typeof deps.getRuntime === 'function' ? deps.getRuntime() : null;
    return runtime && runtime.cfg && runtime.cfg.backup ? runtime.cfg.backup.keep : 7;
  }, 7)) || 7;
  const pruned = pruneBackups({ dataDir: dir, keep });
  audit(deps, { kind: 'system.backup', detail: result.file + ' (' + result.bytes + 'B)' });
  return { ok: true, file: result.file, bytes: result.bytes, pruned, items: listBackupFiles(deps) };
}

function vacuumDb(ctx) {
  const deps = ctx.deps || {};
  const db = deps.db;
  if (!db) throw new HttpError(501, 'not_ready', '数据库未装配');
  const before = safeCall(() => collectDbStats({ db, dbPath: deps.paths && deps.paths.dbPath }), null);
  guard(() => db.exec('VACUUM'));
  const after = safeCall(() => collectDbStats({ db, dbPath: deps.paths && deps.paths.dbPath }), null);
  audit(deps, { kind: 'system.vacuum', detail: (before?.totalBytes ?? 0) + ' -> ' + (after?.totalBytes ?? 0) });
  return { ok: true, before, after };
}

function exportSnapshot(ctx) {
  const deps = ctx.deps || {};
  const config = requireConfig(deps);
  const { raw: defaultsRaw } = config.getDefaults();
  const bots = (safeCall(() => config.listBots(), []) || []).map((bot) => ({
    id: bot.id, name: bot.name, appId: bot.appId ?? '', enabled: Boolean(bot.enabled), cwd: bot.cwd ?? null,
  }));
  const profiles = [];
  const bindings = [];
  for (const bot of bots) {
    for (const profile of safeCall(() => config.listProfiles(bot.id), []) || []) {
      profiles.push({ ...profile, botId: bot.id, data: maskSecretDoc(profile.data) });
    }
    for (const binding of safeCall(() => config.listBindings(bot.id), []) || []) {
      bindings.push(binding);
    }
  }
  audit(deps, { kind: 'system.export', detail: 'bots=' + bots.length + ' profiles=' + profiles.length });
  return {
    format: 'qqbot-buddy-export',
    version: ctx.console?.version || '',
    exportedAt: Date.now(),
    paths: {
      dataDir: (deps.paths && deps.paths.dataDir) || '',
      workspaceRoot: (deps.paths && deps.paths.workspaceRoot) || '',
    },
    settings: { global: maskSecretDoc(safeCall(() => config.getGlobalRaw(), {})), defaults: maskSecretDoc(defaultsRaw) },
    bots,
    profiles,
    bindings,
  };
}

export const routes = [
  { method: 'GET', path: '/api/system', handler: getSystemInfo },
  { method: 'GET', path: '/api/system/settings', handler: getSettings },
  { method: 'PUT', path: '/api/system/settings', handler: putSettings },
  { method: 'GET', path: '/api/system/fs/dirs', handler: listDirs },
  { method: 'GET', path: '/api/system/token', handler: readToken },
  { method: 'POST', path: '/api/system/settings/reset', handler: resetSettings },
  { method: 'GET', path: '/api/system/defaults', handler: getDefaults },
  { method: 'PUT', path: '/api/system/defaults', handler: putDefaults },
  { method: 'POST', path: '/api/system/defaults/reset', handler: resetDefaults },
  { method: 'POST', path: '/api/system/defaults/apply', handler: applyDefaults },
  { method: 'POST', path: '/api/system/defaults/from-profile', handler: copyDefaultsFromProfile },
  { method: 'GET', path: '/api/system/backups', handler: listBackups },
  { method: 'POST', path: '/api/system/backup', handler: createBackup },
  { method: 'POST', path: '/api/system/vacuum', handler: vacuumDb },
  { method: 'POST', path: '/api/system/export', handler: exportSnapshot },
  { method: 'POST', path: '/api/system/import', handler: importSnapshot },
  { method: 'POST', path: '/api/system/migrate-data-dir', handler: migrateDataDir },
];
