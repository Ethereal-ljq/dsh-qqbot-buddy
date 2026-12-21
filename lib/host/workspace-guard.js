/**
 * host/workspace-guard —— 工作区文件工具路径围栏（供 tools.guard 调用）。
 *
 * 为什么需要：
 *  - DSH 的 read / glob / grep 按宿主机进程权限解析路径，不限制绝对路径或 ../ 越界；
 *  - 在 danger-full-access 模式下，write / edit / apply_patch 也可能写到工作区外；
 *  - 开放群聊场景必须把文件读写严格锁在当前会话工作区（或部署者显式配置的 allowedPaths）内，
 *    同时解析符号链接（realpath）防止通过软链逃逸。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { protectedMediaPath } from '../core/media-path.js';

const DOCUMENT_TOOLS = new Set(['document_render', 'document_convert', 'document_recalculate']);

/** 受路径围栏约束的文件系统工具集合。 */
export const WORKSPACE_GUARDED_TOOLS = Object.freeze(new Set([
  ...DOCUMENT_TOOLS,
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'read_image',
]));

/** 展开 ~ 前缀。 */
function expandHome(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '~') return os.homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) {
    return path.join(os.homedir(), text.slice(2));
  }
  return text;
}

/**
 * 规范化路径并解析最近已存在祖先的真实路径（防符号链接逃逸与 .. 穿越）。
 * 对尚未创建的新文件也能安全解析其父目录软链。
 */
export function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  const trailing = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return trailing.length === 0 ? real : path.join(real, ...trailing.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** 判断 candidate 是否等于或在 root 目录内部。 */
function isWithinRoot(candidate, root) {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

/** 从配置档读取工作区路径围栏策略（默认严格锁死在当前会话目录 session）。 */
export function resolveWorkspaceGuardConfig(settings) {
  const ws = settings && settings.workspace && typeof settings.workspace === 'object' ? settings.workspace : {};
  const rawScope = typeof ws.scope === 'string' ? ws.scope.trim().toLowerCase() : '';
  const scope = rawScope === 'unrestricted' ? 'unrestricted' : (rawScope === 'paths' ? 'paths' : 'session');
  const allowedPaths = Array.isArray(ws.allowedPaths)
    ? ws.allowedPaths
      .filter((item) => typeof item === 'string' && item.trim() !== '')
      .map((item) => expandHome(item))
    : [];
  return { scope, allowedPaths };
}

/** 从 apply_patch 补丁文本里提取全部目标文件路径。 */
function extractPatchPaths(patchText) {
  if (typeof patchText !== 'string' || patchText === '') return [];
  const out = [];
  const re = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s+(.+?)\s*$/gmu;
  let match;
  while ((match = re.exec(patchText)) !== null) {
    const file = match[1].trim();
    if (file !== '') out.push(file);
  }
  return out;
}

/** 判断 glob 模式是否可能越界（绝对路径、~ 开头、或包含 .. 段）。 */
function isSuspiciousGlobPattern(pattern) {
  if (typeof pattern !== 'string') return false;
  const trimmed = pattern.trim();
  if (trimmed === '') return false;
  if (path.isAbsolute(trimmed) || trimmed.startsWith('~')) return true;
  return trimmed.split(/[\\/]+/u).includes('..');
}

/**
 * 校验文件工具调用参数是否落在允许的工作区路径围栏内。
 *
 * @param {{name: string, args?: any, cwd: string, settings?: object, host?: object, workingCwd?: string}} input
 * @returns {{reason: string}|undefined} 越界返回拒绝原因；允许返回 undefined
 */
export function checkWorkspacePathGuard({ name, args, cwd, settings, host, workingCwd = cwd, mediaDir } = {}) {
  if (!WORKSPACE_GUARDED_TOOLS.has(name)) return undefined;
  const cfg = resolveWorkspaceGuardConfig(settings);
  if (cfg.scope === 'unrestricted' && (!mediaDir || host != null)) return undefined;
  if (host != null) return { reason: '本机工作区范围无法验证远程主机上的路径' };

  const baseCwd = typeof cwd === 'string' && cwd.trim() !== '' ? path.resolve(cwd) : '';
  if (baseCwd === '' || !workingCwd || !path.isAbsolute(workingCwd)) {
    return { reason: '缺少有效会话工作目录，已拒绝文件工具访问' };
  }

  const roots = [canonicalizePath(baseCwd)];
  if (cfg.scope === 'paths') {
    for (const extra of cfg.allowedPaths) {
      const resolvedExtra = path.isAbsolute(extra) ? extra : path.resolve(baseCwd, extra);
      roots.push(canonicalizePath(resolvedExtra));
    }
  }

  const params = args && typeof args === 'object' ? args : {};
  const checkOne = (rawPath) => {
    const expanded = expandHome(rawPath);
    if (expanded === '') return undefined;
    const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(workingCwd, expanded);
    const canonical = canonicalizePath(resolved);
    if (mediaDir && protectedMediaPath(canonical, canonicalizePath(mediaDir), name === 'read_image')) {
      return { reason: '请按本轮图片编号查看 QQ 图片，不能直接访问共享图片路径。' };
    }
    if (cfg.scope === 'unrestricted') return undefined;
    if (roots.some((root) => isWithinRoot(canonical, root))) return undefined;
    return {
      reason: '路径超出允许的工作区范围（仅允许访问会话工作区'
        + (cfg.scope === 'paths' && cfg.allowedPaths.length > 0 ? '及配置档允许目录' : '')
        + '）：' + rawPath,
    };
  };

  if (DOCUMENT_TOOLS.has(name)) {
    const input = params.input;
    if (typeof input !== 'string' || !input || input !== input.trim() || input.includes('\0')) {
      return { reason: '文档工具需要有效的 input 文件路径' };
    }
    return checkOne(input);
  }

  if (name === 'read' || name === 'write' || name === 'edit' || name === 'read_image') {
    const target = typeof params.file_path === 'string' ? params.file_path : params.path;
    if (typeof target === 'string' && target.trim() !== '') return checkOne(target);
    return undefined;
  }

  if (name === 'glob' || name === 'grep') {
    const denied = checkOne(params.path || '.');
    if (denied) return denied;
    if (name === 'glob' && isSuspiciousGlobPattern(params.pattern)) {
      return { reason: 'glob 模式不允许使用绝对路径或 .. 越界：' + String(params.pattern) };
    }
    return undefined;
  }

  if (name === 'apply_patch') {
    const patchInput = typeof params.input === 'string' ? params.input : '';
    const targets = extractPatchPaths(patchInput);
    for (const target of targets) {
      const denied = checkOne(target);
      if (denied) return denied;
    }
    return undefined;
  }

  return undefined;
}

export default {
  WORKSPACE_GUARDED_TOOLS,
  canonicalizePath,
  resolveWorkspaceGuardConfig,
  checkWorkspacePathGuard,
};

// 独立目录只保证工作目录归属。工具可访问的额外路径仍由权限模板单独控制。
export function assertPeerDirectory(root, expected, actual, perPeer) {
  if (!perPeer || !actual || path.resolve(actual)!==path.resolve(expected) ||
      path.dirname(path.resolve(expected))!==path.resolve(root,'peers') ||
      fs.realpathSync(expected)!==path.join(fs.realpathSync(root),'peers',path.basename(expected)) ||
      !fs.statSync(expected).isDirectory()) {
    throw new Error('当前策略要求独立工作目录，请核对工作区设置、目录和已加载的会话');
  }
}
