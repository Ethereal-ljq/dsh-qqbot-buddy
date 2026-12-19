/**
 * core/config/deploy —— 部署级配置的「控制台覆盖层」。
 *
 * 背景：workspaceRoot / access.* / 消息上限等原本只能写在 cordis.patch.yml，
 * 改一次要重启 dsh。这里把「控制台全局层（settings bot_id='' key='global'）」里
 * 真实存在的部署键，按叶子合并到启动配置上：
 *
 *   最终 deploy = deepMerge(cordis 配置, DB 里存在的部署键)
 *
 * 规则：
 *  - 只有 DB 里**真实存在**的叶子才覆盖；没写过的键继续跟 cordis（含其默认值）。
 *    不能用 normalize() 整块替换——它会把缺失键补成代码默认值，等于悄悄改配置。
 *  - DB 值逐项校验：非法值丢弃该叶子（回落到 cordis），而不是回落代码默认值。
 *  - 部署键白名单与 cordis ConfigSchema 同名，便于对照与「恢复为启动配置」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SETTINGS, getPath, leafPaths, setPath, deepMerge, coerceSetting,
} from './schema.js';

/** 允许从控制台覆盖的部署键（对象键覆盖其全部子树）。 */
export const DEPLOY_KEYS = Object.freeze([
  'workspaceRoot',
  'workspace.perPeer',
  'web.grouping',
  'autoStart',
  'debug',
  'maxBots',
  'timezone',
  'textChunkLimit',
  'historyLimit',
  'processingTimeoutMs',
  'maxQueue',
  'sessionIdleTimeout',
  'access',
  'media',
  'audit',
  'backup',
  'log.level',
  // 引导项里唯一允许从控制台覆盖的子键（监听地址/端口/token 仍只认启动配置）
  'console.sessionTtlHours',
  'console.host',
  'console.port',
]);

const SETTING_BY_KEY = new Map(SETTINGS.map((item) => [item.key, item]));

// 清理会删除文件。只在配置缺省时使用默认值，显式无效的保留期暂停清理。
export function mediaRetentionHours(value) {
  const setting = SETTING_BY_KEY.get('media.ttlHours');
  if (value === undefined) return setting.default;
  const hours = typeof value === 'string' ? Number(value) : value;
  return Number.isFinite(hours) && hours > 0 && hours <= setting.max ? hours : 0;
}

/** 某个叶子路径是否属于部署键。 */
export function isDeployKey(leaf) {
  return DEPLOY_KEYS.some((key) => leaf === key || leaf.startsWith(key + '.'));
}

/** 从全局设置原始对象里挑出部署键（保留原始值，不归一化）。 */
export function pickDeployOverrides(raw) {
  const out = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const leaf of leafPaths(raw)) {
    if (!isDeployKey(leaf)) continue;
    setPath(out, leaf, getPath(raw, leaf));
  }
  return out;
}

/**
 * 解析最终部署配置。
 * @param {{base?: object, raw?: object|null, logger?: object}} options
 * @returns {{cfg: object, applied: string[], skipped: Array<{key:string, reason:string}>}}
 */
export function resolveDeploy({ base = {}, raw = null, logger = null } = {}) {
  const picked = pickDeployOverrides(raw);
  const applied = [];
  const skipped = [];
  const validated = {};

  for (const leaf of leafPaths(picked)) {
    const item = SETTING_BY_KEY.get(leaf);
    if (!item) {
      skipped.push({ key: leaf, reason: '没有对应的设置项定义' });
      continue;
    }
    const warnings = [];
    const value = coerceSetting(item, getPath(picked, leaf), warnings);
    if (value === undefined) {
      skipped.push({ key: leaf, reason: warnings[0] || '类型非法' });
      continue;
    }
    setPath(validated, leaf, value);
    applied.push(leaf);
  }

  const cfg = deepMerge(base, validated);
  if (logger && skipped.length > 0) {
    logger.warn?.('[deploy] 以下控制台覆盖值非法，已回落到启动配置：'
      + skipped.map((item) => item.key + '（' + item.reason + '）').join('；'));
  }
  return { cfg, applied, skipped };
}

/** 展开 ~（与 lib/index.js 的 resolveDir 语义一致）。 */
export function expandHome(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (raw === '') return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

/** 把工作区配置值解析成绝对路径（不碰文件系统）。 */
export function resolveWorkspaceRoot(value, { cwd = process.cwd(), fallback = '' } = {}) {
  const expanded = expandHome(value);
  const picked = expanded !== '' ? expanded : (fallback !== '' ? fallback : cwd);
  return path.resolve(cwd, picked);
}

function isInside(child, parent) {
  if (!parent) return false;
  return child === parent || child.startsWith(parent + path.sep);
}

/**
 * 校验并准备（mkdir -p）工作区根。
 * @returns {{ok:boolean, resolved:string, error?:string, warning?:string}}
 */
export function prepareWorkspaceRoot(value, { cwd = process.cwd(), dataDir = '', fallback = '' } = {}) {
  const resolved = resolveWorkspaceRoot(value, { cwd, fallback });
  const data = dataDir ? path.resolve(dataDir) : '';
  // 与 dataDir 重叠只警告不拒绝：测试/小部署常把两者指向同一目录；
  // 真正要避免的是把 bot 目录和 buddy.db 混在一起，用户仍然可以显式这么做。
  const overlapDataDir = data !== '' && isInside(resolved, data);
  if (resolved === path.parse(resolved).root) {
    return { ok: false, resolved, error: '工作区根不能是文件系统根目录' };
  }
  try {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o755 });
  } catch (err) {
    return { ok: false, resolved, error: '创建目录失败：' + (err && err.message ? err.message : String(err)) };
  }
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) return { ok: false, resolved, error: '路径存在但不是目录' };
    fs.accessSync(resolved, fs.constants.W_OK);
  } catch (err) {
    return { ok: false, resolved, error: '目录不可写：' + (err && err.message ? err.message : String(err)) };
  }
  const warnings = [];
  if (overlapDataDir) {
    warnings.push(resolved === data
      ? '工作区根与数据目录相同：机器人目录会落在 ' + path.join(data, 'bots')
      : '工作区根位于数据目录内部：建议放到数据目录之外，避免备份时把运行数据一起拷走');
  }
  if (!isInside(resolved, path.resolve(cwd))) {
    warnings.push('工作区根位于 dsh 启动目录之外：工具读写文件需要 danger-full-access，普通沙箱会拒绝');
  }
  return { ok: true, resolved, warning: warnings.join('；') };
}

/** 校验 IANA 时区名；空串 = 跟随系统。 */
export function validateTimezone(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (raw === '') return { ok: true, value: '' };
  try {
    // 非法时区名会抛 RangeError
    new Intl.DateTimeFormat('en-US', { timeZone: raw });
    return { ok: true, value: raw };
  } catch {
    return { ok: false, error: '非法时区：' + raw + '（要 IANA 名称，例如 Asia/Shanghai）' };
  }
}
