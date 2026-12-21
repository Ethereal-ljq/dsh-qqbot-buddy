import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cleanupExpiredMedia, startMediaCleanup } from '../lib/qq/media-cleaner.js';

const hour = 3600000;
async function rig(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1800000000000 });
  const root = await mkdtemp(join(tmpdir(), 'buddy-cleaner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mediaDir = join(root, 'media');
  const outside = join(root, 'outside');
  await Promise.all([mkdir(mediaDir), mkdir(outside)]);
  const logs = [];
  const log = msg => logs.push(msg);
  const logger = { warn: log, debug: log, info: log };
  async function file(name, age = 169, dir = mediaDir) {
    const path = join(dir, name);
    await writeFile(path, 'fixture');
    const then = new Date(Date.now() - age * hour);
    await utimes(path, then, then);
    return path;
  }
  return { root, mediaDir, outside, file, logger, logs };
}

test('媒体清理默认七天，恰好到期和未来的文件保留，旧临时文件按同一期限淘汰', async t => {
  const { mediaDir, file } = await rig(t);
  const old = await file('a.png.part-1-2');
  const boundary = await file('b', 168);
  const future = await file('c', -1);
  assert.equal(await cleanupExpiredMedia({ mediaDir }), 1);
  assert.deepEqual([old, boundary, future].map(existsSync), [false, true, true]);
  t.mock.timers.tick(1);
  assert.equal(await cleanupExpiredMedia({ mediaDir }), 1);
  assert.equal(existsSync(boundary), false);
});

test('保留期为零、负值或非法时不删除文件、不注册定时清理', async t => {
  const { mediaDir, file } = await rig(t);
  const old = await file('old');
  const ctx = { effect() { assert.fail('不应启动'); } };
  for (const ttlHours of [0, -1, NaN, Infinity, 'oops', true, [1], 8761]) {
    assert.equal(await cleanupExpiredMedia({ mediaDir, ttlHours }), 0);
    startMediaCleanup(ctx, { mediaDir, ttlHours })();
    assert.ok(existsSync(old));
  }
});

test('媒体目录是链接或途经链接时不能清理指向的目录', async t => {
  const { outside, root, file } = await rig(t);
  const old = await file('old', 169, outside);
  const linked = join(root, 'linked');
  await symlink(outside, linked);
  assert.equal(await cleanupExpiredMedia({ mediaDir: linked }), 0);
  const alias = join(root, 'alias');
  await symlink(root, alias);
  assert.equal(await cleanupExpiredMedia({ mediaDir: join(alias, 'outside') }), 0);
  assert.ok(existsSync(old));
});

test('媒体清理不进入子目录，不碰符号链接和多处共享的硬链接', async t => {
  const { mediaDir, outside, file } = await rig(t);
  const old = await file('old', 169, outside);
  const sub = join(mediaDir, 'nested');
  await mkdir(sub);
  const nested = await file('old', 169, sub);
  await symlink(old, join(mediaDir, 'symbolic'));
  await link(old, join(mediaDir, 'hard'));
  assert.equal(await cleanupExpiredMedia({ mediaDir }), 0);
  assert.ok([old, nested, join(mediaDir, 'symbolic'), join(mediaDir, 'hard')].every(existsSync));
});

test('同时手动与自动清理只统计成功删除的文件', async t => {
  const { mediaDir, file } = await rig(t);
  await Promise.all(Array.from({ length: 32 }, (_, i) => file(String(i))));
  const counts = await Promise.all([cleanupExpiredMedia({ mediaDir }), cleanupExpiredMedia({ mediaDir })]);
  assert.equal(counts[0] + counts[1], 32);
});

test('清理成功和读取失败的日志都不带文件名、签名或路径', async t => {
  const { mediaDir, file, logger, logs } = await rig(t);
  const invalid = await file('private?rkey=fixture', 1);
  await file('private?rkey=old');
  assert.equal(await cleanupExpiredMedia({ mediaDir, logger }), 1);
  assert.equal(await cleanupExpiredMedia({ mediaDir: invalid, logger }), 0);
  assert.doesNotMatch(logs.join(' '), /private|rkey|buddy-cleaner/);
});

test('定时清理启动一次、每小时执行，生命周期和手动停止幂等', async t => {
  const { mediaDir, file, logger, logs } = await rig(t);
  const first = await file('first', 2);
  let dispose;
  const ctx = { effect(fn) { dispose = fn(); } };
  const stop = startMediaCleanup(ctx, { mediaDir, ttlHours: 1, logger });
  t.after(stop);
  await t.waitFor(() => assert.equal(existsSync(first), false));
  const later = await file('later', 2);
  t.mock.timers.tick(hour);
  await t.waitFor(() => assert.equal(existsSync(later), false));
  dispose();
  stop();
  const keep = await file('keep', 2);
  t.mock.timers.tick(hour);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(existsSync(keep));
  assert.doesNotMatch(logs.join(' '), /buddy-cleaner/);
});
