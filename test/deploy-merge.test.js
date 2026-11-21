import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  pickDeployOverrides, resolveDeploy, prepareWorkspaceRoot, validateTimezone,
} from '../lib/core/config/deploy.js';

test('pickDeployOverrides：只挑部署键，保留原始值', () => {
  const raw = {
    workspaceRoot: '/tmp/ws',
    debug: true,
    access: { c2cMode: 'open', c2cAllow: ['u1'] },
    media: { ttlHours: 24 },
    'voice.defaultProvider': 'edge',
    'reply.mode': 'always',
  };
  const picked = pickDeployOverrides(raw);
  assert.equal(picked.workspaceRoot, '/tmp/ws');
  assert.equal(picked.debug, true);
  assert.equal(picked.access.c2cMode, 'open');
  assert.deepEqual(picked.access.c2cAllow, ['u1']);
  assert.equal(picked.media.ttlHours, 24);
  assert.equal(picked['voice.defaultProvider'], undefined);
  assert.equal(picked.reply, undefined);
});

test('resolveDeploy：DB 叶子覆盖 base，非法值丢弃并回落', () => {
  const base = {
    workspaceRoot: '/base',
    maxBots: 8,
    debug: false,
    textChunkLimit: 4500,
    access: { c2cMode: 'allowlist', c2cAllow: [], groupMode: 'allowlist', groupAllow: [] },
  };
  const raw = {
    workspaceRoot: '/db',
    maxBots: 'not-a-number',
    debug: true,
    access: { c2cAllow: ['u1', ' u1 ', 'u2'] },
  };
  const { cfg, applied, skipped } = resolveDeploy({ base, raw });
  assert.equal(cfg.workspaceRoot, '/db');
  assert.equal(cfg.debug, true);
  assert.equal(cfg.maxBots, 8, '非法 maxBots 应回落到 base（而不是代码默认 16）');
  assert.equal(cfg.textChunkLimit, 4500, 'base 未覆盖的键保持不变');
  assert.equal(cfg.access.c2cMode, 'allowlist', '未提交的 access 子键保持 base');
  assert.deepEqual(cfg.access.c2cAllow, ['u1', 'u2'], 'stringArray 应 trim + 去重');
  assert.ok(applied.includes('workspaceRoot'));
  assert.ok(applied.includes('access.c2cAllow'));
  assert.ok(skipped.some((item) => item.key === 'maxBots'));
});

test('resolveDeploy：无 raw 时完全保持 base', () => {
  const base = { workspaceRoot: '/base', debug: false, access: { c2cMode: 'allowlist' } };
  const { cfg, applied } = resolveDeploy({ base, raw: {} });
  assert.deepEqual(cfg, base);
  assert.deepEqual(applied, []);
});

test('prepareWorkspaceRoot：创建目录、解析 ~ 与相对路径', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ws-'));
  try {
    const nested = path.join(tmp, 'a', 'b');
    const prep = prepareWorkspaceRoot(nested, { cwd: tmp, dataDir: path.join(tmp, 'data') });
    assert.equal(prep.ok, true);
    assert.equal(prep.resolved, nested);
    assert.ok(fs.existsSync(nested));

    const rel = prepareWorkspaceRoot('rel-ws', { cwd: tmp, dataDir: path.join(tmp, 'data') });
    assert.equal(rel.ok, true);
    assert.equal(rel.resolved, path.join(tmp, 'rel-ws'));

    const home = prepareWorkspaceRoot('~/qqbot-ws-home-test', { cwd: tmp });
    assert.equal(home.ok, true);
    assert.equal(home.resolved, path.join(os.homedir(), 'qqbot-ws-home-test'));
    fs.rmSync(home.resolved, { recursive: true, force: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('prepareWorkspaceRoot：拒绝文件与文件系统根', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ws-'));
  try {
    const file = path.join(tmp, 'not-a-dir');
    fs.writeFileSync(file, 'x');
    assert.equal(prepareWorkspaceRoot(file, { cwd: tmp }).ok, false);
    assert.equal(prepareWorkspaceRoot('/', { cwd: tmp }).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateTimezone：IANA 名称与空串', () => {
  assert.deepEqual(validateTimezone(''), { ok: true, value: '' });
  assert.deepEqual(validateTimezone('Asia/Shanghai'), { ok: true, value: 'Asia/Shanghai' });
  assert.equal(validateTimezone('Mars/Base').ok, false);
});
