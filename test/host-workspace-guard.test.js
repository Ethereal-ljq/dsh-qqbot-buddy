/**
 * host-workspace-guard —— 工作区路径围栏单元测试（session / paths / unrestricted + 软链逃逸防护）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  WORKSPACE_GUARDED_TOOLS,
  canonicalizePath,
  resolveWorkspaceGuardConfig,
  checkWorkspacePathGuard,
} from '../lib/host/workspace-guard.js';

function makeTempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ws-guard-'));
  const cwd = path.join(root, 'session');
  const outside = path.join(root, 'outside');
  const extra = path.join(root, 'shared-docs');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(extra, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'notes.txt'), 'ok', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8');
  fs.writeFileSync(path.join(extra, 'readme.md'), 'shared', 'utf8');
  return { root, cwd, outside, extra, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('文档工具按实际工作目录解析 input，配置档控制授权根和额外目录', t => {
  const { cwd, outside, extra, cleanup } = makeTempDirs();
  t.after(cleanup);
  fs.symlinkSync(outside, path.join(cwd, 'link'), 'junction');
  for (const name of ['document_render', 'document_convert', 'document_recalculate']) {
    const check = (input, options = {}) => checkWorkspacePathGuard({ name, cwd, args: { input }, ...options });
    assert.equal(check('notes.xlsx'), undefined);
    assert.equal(check(path.join(cwd, 'notes.xlsx'), { workingCwd: outside }), undefined);
    assert.equal(check('notes.xlsx', { workingCwd: extra,
      settings: { workspace: { scope: 'paths', allowedPaths: [extra] } } }), undefined);
    for (const input of [null, '', ' ', '../outside/x.xlsx', 'link/x.xlsx', path.join(extra, 'x.xlsx')]) {
      assert.ok(check(input), name);
    }
    assert.ok(check('notes.xlsx', { workingCwd: outside }));
    assert.ok(check('notes.xlsx', { host: { id: 'other' } }));
  }
});

test('resolveWorkspaceGuardConfig：默认严格锁在当前会话目录 session', () => {
  assert.deepEqual(resolveWorkspaceGuardConfig({}), { scope: 'session', allowedPaths: [] });
  assert.deepEqual(resolveWorkspaceGuardConfig({ workspace: { scope: 'unknown' } }), { scope: 'session', allowedPaths: [] });
  assert.equal(resolveWorkspaceGuardConfig({ workspace: { scope: 'unrestricted' } }).scope, 'unrestricted');
  const pathsCfg = resolveWorkspaceGuardConfig({ workspace: { scope: 'paths', allowedPaths: ['~/notes', '/tmp/share', ''] } });
  assert.equal(pathsCfg.scope, 'paths');
  assert.equal(pathsCfg.allowedPaths.length, 2);
  assert.equal(pathsCfg.allowedPaths[0], path.join(os.homedir(), 'notes'));
  assert.equal(pathsCfg.allowedPaths[1], '/tmp/share');
});

test('session 模式：放行会话目录内读写，拦截 ../、绝对路径越界、缺失 cwd', () => {
  const { cwd, outside, cleanup } = makeTempDirs();
  try {
    assert.equal(checkWorkspacePathGuard({ name: 'read', args: { file_path: 'notes.txt' }, cwd, settings: {} }), undefined);
    assert.equal(checkWorkspacePathGuard({ name: 'read', args: { file_path: path.join(cwd, 'notes.txt') }, cwd, settings: {} }), undefined);
    assert.equal(checkWorkspacePathGuard({ name: 'write', args: { file_path: 'sub/new.txt' }, cwd, settings: {} }), undefined);
    assert.equal(checkWorkspacePathGuard({ name: 'read_image', args: { path: 'pic.png' }, cwd, settings: {} }), undefined);

    // 非文件工具不受路径围栏影响
    assert.equal(WORKSPACE_GUARDED_TOOLS.has('web_search'), false);
    assert.equal(checkWorkspacePathGuard({ name: 'web_search', args: { file_path: '/etc/hosts' }, cwd, settings: {} }), undefined);

    // 越界拦截
    const relEscape = checkWorkspacePathGuard({ name: 'read', args: { file_path: '../outside/secret.txt' }, cwd, settings: {} });
    assert.ok(relEscape && relEscape.reason.includes('超出允许的工作区范围'));

    const absEscape = checkWorkspacePathGuard({ name: 'read', args: { file_path: path.join(outside, 'secret.txt') }, cwd, settings: {} });
    assert.ok(absEscape && absEscape.reason.includes('超出允许的工作区范围'));

    const editEscape = checkWorkspacePathGuard({ name: 'edit', args: { file_path: '/etc/hosts' }, cwd, settings: {} });
    assert.ok(editEscape);

    const noCwd = checkWorkspacePathGuard({ name: 'read', args: { file_path: 'notes.txt' }, cwd: '', settings: {} });
    assert.ok(noCwd && noCwd.reason.includes('缺少有效会话工作目录'));
  } finally {
    cleanup();
  }
});

test('session 模式：符号链接指向工作区外时（含软链目录下新文件）必须拦截', () => {
  const { cwd, outside, cleanup } = makeTempDirs();
  try {
    const linkFile = path.join(cwd, 'leak.txt');
    const linkDir = path.join(cwd, 'leak-dir');
    fs.symlinkSync(path.join(outside, 'secret.txt'), linkFile);
    fs.symlinkSync(outside, linkDir);

    assert.equal(canonicalizePath(linkFile), fs.realpathSync(path.join(outside, 'secret.txt')));

    const readLink = checkWorkspacePathGuard({ name: 'read', args: { file_path: 'leak.txt' }, cwd, settings: {} });
    assert.ok(readLink && readLink.reason.includes('超出允许的工作区范围'), '文件软链越界必须被拦截');

    const writeViaLinkDir = checkWorkspacePathGuard({ name: 'write', args: { file_path: 'leak-dir/pwned.txt' }, cwd, settings: {} });
    assert.ok(writeViaLinkDir && writeViaLinkDir.reason.includes('超出允许的工作区范围'), '软链目录下新建文件必须被拦截');
  } finally {
    cleanup();
  }
});

test('glob / grep / apply_patch 参数路径校验', () => {
  const { cwd, outside, cleanup } = makeTempDirs();
  try {
    // glob：合法模式放行，越界 path / 绝对或 .. pattern 拦截
    assert.equal(checkWorkspacePathGuard({ name: 'glob', args: { pattern: '**/*.txt' }, cwd, settings: {} }), undefined);
    assert.ok(checkWorkspacePathGuard({ name: 'glob', args: { pattern: '**/*.txt', path: outside }, cwd, settings: {} }));
    assert.ok(checkWorkspacePathGuard({ name: 'glob', args: { pattern: '../outside/*.txt' }, cwd, settings: {} }));
    assert.ok(checkWorkspacePathGuard({ name: 'glob', args: { pattern: '/etc/*' }, cwd, settings: {} }));
    assert.ok(checkWorkspacePathGuard({ name: 'glob', args: { pattern: '~/.ssh/*' }, cwd, settings: {} }));

    // grep：越界 path 拦截
    assert.equal(checkWorkspacePathGuard({ name: 'grep', args: { pattern: 'ok', path: '.' }, cwd, settings: {} }), undefined);
    assert.ok(checkWorkspacePathGuard({ name: 'grep', args: { pattern: 'secret', path: '../outside' }, cwd, settings: {} }));

    // apply_patch：逐个检查所有 Add/Update/Delete/Move to 路径
    const safePatch = [
      '*** Begin Patch',
      '*** Update File: notes.txt',
      '@@',
      '-ok',
      '+ok2',
      '*** End Patch',
    ].join('\n');
    assert.equal(checkWorkspacePathGuard({ name: 'apply_patch', args: { input: safePatch }, cwd, settings: {} }), undefined);

    const escapePatch = [
      '*** Begin Patch',
      '*** Update File: notes.txt',
      '*** Move to: ../outside/moved.txt',
      '*** End Patch',
    ].join('\n');
    const denied = checkWorkspacePathGuard({ name: 'apply_patch', args: { input: escapePatch }, cwd, settings: {} });
    assert.ok(denied && denied.reason.includes('../outside/moved.txt'));
  } finally {
    cleanup();
  }
});

test('paths 与 unrestricted 模式：按配置档策略放行额外目录或不限制', () => {
  const { cwd, outside, extra, cleanup } = makeTempDirs();
  try {
    const pathsSettings = { workspace: { scope: 'paths', allowedPaths: [extra] } };
    assert.equal(checkWorkspacePathGuard({ name: 'read', args: { file_path: path.join(extra, 'readme.md') }, cwd, settings: pathsSettings }), undefined);
    assert.equal(checkWorkspacePathGuard({ name: 'read', args: { file_path: 'notes.txt' }, cwd, settings: pathsSettings }), undefined);
    assert.ok(checkWorkspacePathGuard({ name: 'read', args: { file_path: path.join(outside, 'secret.txt') }, cwd, settings: pathsSettings }));

    const unrestrictedSettings = { workspace: { scope: 'unrestricted' } };
    assert.equal(checkWorkspacePathGuard({ name: 'read', args: { file_path: path.join(outside, 'secret.txt') }, cwd, settings: unrestrictedSettings }), undefined);
  } finally {
    cleanup();
  }
});

test('R4.1 宿主通用读图和读文件不能用共享 QQ 图片路径或软链绕过编号', t => {
  const { cwd, cleanup } = makeTempDirs();
  t.after(cleanup);
  const mediaDir = path.join(cwd, 'media');
  fs.mkdirSync(mediaDir);
  fs.writeFileSync(path.join(mediaDir, 'x.png'), 'fixture');
  fs.symlinkSync(mediaDir, path.join(cwd, 'alias'), 'junction');
  for (const name of ['read_image', 'read']) {
    for (const file of ['media/x.png', 'alias/x.png']) {
      assert.ok(checkWorkspacePathGuard({ name, cwd, mediaDir, args: { path: file } }));
    }
  }
});
