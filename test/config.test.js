import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { normalize, defaults, deepMerge } from '../lib/core/config/schema.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cfg-'));
  const db = openDb(path.join(dir, 'test.db'));
  const store = createConfigStore({ db, workspaceRoot: dir });
  return { db, store, dir };
}

test('schema 归一化：未知键告警、类型纠正、边界截断', () => {
  const { value, warnings } = normalize({ reply: { mode: 'nope', probability: 5, keywords: ['x', 'x', 3] }, bogus: 1 }, { scopes: ['profile'] });
  assert.equal(value.reply.mode, 'adaptive');
  assert.equal(value.reply.probability, 1);
  assert.deepEqual(value.reply.keywords, ['x']);
  assert.ok(warnings.some((w) => w.includes('reply.mode')));
  assert.ok(warnings.some((w) => w.includes('bogus')));
});

test('schema 归一化：allowCustom 的枚举接受安全模板名，拒绝路径', () => {
  const ok = normalize({ daily: { template: 'minimal' } }, { scopes: ['profile'] });
  assert.equal(ok.value.daily.template, 'minimal');
  assert.equal(ok.warnings.some((w) => w.includes('daily.template')), false);
  const bad = normalize({ daily: { template: '../etc/passwd' } }, { scopes: ['profile'] });
  assert.equal(bad.value.daily.template, 'journal');
  assert.ok(bad.warnings.some((w) => w.includes('daily.template')));
  const builtin = normalize({ daily: { template: 'dark' } }, { scopes: ['profile'] });
  assert.equal(builtin.value.daily.template, 'dark');
});

test('创建 bot 自动建默认配置档与 cwd', () => {
  const { store, dir } = setup();
  const bot = store.createBot({ name: '主号', appId: '123' });
  assert.match(bot.id, /^bot_/);
  assert.equal(bot.name, '主号');
  assert.equal(bot.cwd, path.join(dir, 'bots', bot.id));
  const profiles = store.listProfiles(bot.id);
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0].isDefault, true);
  assert.equal(store.getSettings(bot.id).reply.mode, 'adaptive');
  assert.equal(store.getSettings(bot.id).admin.enabled, true);
  assert.deepEqual(store.getSettings(bot.id).admin.openids, []);
  assert.equal(store.listBots().length, 1);
});

test('分层覆盖：绑定决定回复策略，所有配置档共用 Bot 管理员门控', () => {
  const { store } = setup();
  const bot = store.createBot({ name: 'A' });
  store.patchSettings(bot.id, { reply: { mode: 'always' }, admin: { enabled: true, openids: ['u1'] } });
  assert.equal(store.getSettings(bot.id).reply.mode, 'always');
  assert.equal(store.getSettings(bot.id).admin.enabled, true);
  // 新建一个 profile 并绑定到群 123，只覆盖 reply
  const vip = store.createProfile(bot.id, { name: '热闹群', data: { reply: { mode: 'probability' } } });
  store.upsertBinding(bot.id, 'qq:group:123', vip.id, 0);
  assert.equal(store.getEffectiveSettings(bot.id, 'group:123').reply.mode, 'probability');
  // 未绑定 peer 仍用 active profile
  assert.equal(store.getEffectiveSettings(bot.id, 'group:999').reply.mode, 'always');
  assert.equal(store.getEffectiveSettings(bot.id, 'group:999').admin.enabled, true);
  assert.deepEqual(store.getEffectiveSettings(bot.id, 'group:123').admin.openids, ['u1']);
  assert.equal(store.getEffectiveSettings(bot.id, 'group:123').admin.enabled, true);
  const updated = store.updateProfile(vip.id, { data: { admin: { enabled: false, openids: ['u-vip'] } } });
  assert.equal(updated.data.admin, undefined);
  assert.equal(store.getEffectiveSettings(bot.id, 'group:123').admin.enabled, true);
  assert.deepEqual(store.getEffectiveSettings(bot.id, 'group:123').admin.openids, ['u1']);
  assert.deepEqual(store.getEffectiveSettings(bot.id, 'group:999').admin.openids, ['u1']);
  // 匹配结果带来源
  const resolved = store.resolveProfile(bot.id, 'group:123');
  assert.equal(resolved.source, 'binding');
  assert.equal(resolved.scope, 'qq:group:123');
});

test('绑定匹配：精确 > 类型通配 > 平台通配', () => {
  const { store } = setup();
  const bot = store.createBot({ name: 'A' });
  const p1 = store.createProfile(bot.id, { name: 'p1', data: { reply: { mode: 'always' } } });
  const p2 = store.createProfile(bot.id, { name: 'p2', data: { reply: { mode: 'mention' } } });
  const p3 = store.createProfile(bot.id, { name: 'p3', data: { reply: { mode: 'interval' } } });
  store.upsertBinding(bot.id, 'qq:group:*', p1.id);
  store.upsertBinding(bot.id, 'qq:group:42', p2.id);
  store.upsertBinding(bot.id, '*', p3.id);
  assert.equal(store.getEffectiveSettings(bot.id, 'group:42').reply.mode, 'mention');
  assert.equal(store.getEffectiveSettings(bot.id, 'group:43').reply.mode, 'always');
  assert.equal(store.getEffectiveSettings(bot.id, 'c2c:u1').reply.mode, 'interval');
});

test('配置档至少保留一个 + 激活语义', () => {
  const { store } = setup();
  const bot = store.createBot({ name: 'A' });
  const only = store.listProfiles(bot.id)[0];
  assert.throws(() => store.deleteProfile(only.id), /至少保留一个配置档/);
  const extra = store.createProfile(bot.id, { name: '第二套' });
  store.activateProfile(extra.id);
  assert.equal(store.listProfiles(bot.id).find((p) => p.isDefault).id, extra.id);
  assert.equal(store.deleteProfile(extra.id), true);
});

test('patchSettings 支持 json 型设置项的子路径', () => {
  const { store } = setup();
  const bot = store.createBot({ name: 'A' });
  store.patchSettings(bot.id, { tools: { capabilities: { workspace: false, web: true } } });
  const caps = store.getSettings(bot.id).tools.capabilities;
  assert.equal(caps.workspace, false);
  assert.equal(caps.web, true);
});

test('删除 bot 级联清理', () => {
  const { store } = setup();
  const bot = store.createBot({ name: 'A' });
  store.createProfile(bot.id, { name: 'p2' });
  store.deleteBot(bot.id);
  assert.equal(store.listBots().length, 0);
  assert.equal(store.listProfiles(bot.id).length, 0);
});

test('deepMerge 数组替换、对象递归', () => {
  const out = deepMerge({ a: { x: 1, y: 2 }, list: [1, 2] }, { a: { y: 3 }, list: [9] });
  assert.deepEqual(out, { a: { x: 1, y: 3 }, list: [9] });
  assert.deepEqual(defaults(['profile']).reply.mode, 'adaptive');
});

test('上下文策略按绑定隔离，部分写入按合并后的比例校验，模板冲突不落盘', async t => {
  const { store, db, dir } = setup();
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true }); });
  const a = store.createBot({ name: 'A' }).id;
  const b = store.createBot({ name: 'B' }).id;
  const custom = { thresholdPercent: 65, retainPercent: 20 };
  const p = store.createProfile(a, { data: { compaction: custom } });
  store.upsertBinding(a, 'qq:group:123', p.id);
  assert.deepEqual(store.getEffectiveSettings(a, 'group:123').compaction, custom);
  assert.deepEqual(store.getSettings(b).compaction, { thresholdPercent: 80, retainPercent: 16 });
  assert.throws(() => store.updateProfile(p.id, { data: { compaction: { thresholdPercent: 20 } } }), /保留/);
  for (const thresholdPercent of [101, 0, 10.5, null, '75', false]) {
    assert.throws(() => store.createProfile(a, { data: { compaction: { thresholdPercent } } }), /百分比/);
  }
  assert.throws(() => store.patchSettings(a, { compaction: { retainPercent: 80 } }), /保留/);
  assert.throws(() => store.replaceDefaults({ compaction: { retainPercent: -1 } }), /百分比/);
  store.patchDefaults({ compaction: { thresholdPercent: 60 } });
  assert.throws(() => store.patchDefaults({ compaction: { retainPercent: 70 } }), /保留/);
  store.patchSettings(b, { compaction: { retainPercent: 70 } });
  const { routes } = await import('../lib/console/api/system.js');
  const apply = routes.find(r => r.path.endsWith('/defaults/apply')).handler;
  for (const dryRun of [true, false]) assert.throws(() => apply({ deps: { config: store }, body: { dryRun } }), /保留/);
  assert.equal(store.getSettings(a).compaction.thresholdPercent, 80);
  assert.deepEqual(store.getProfile(p.id).data.compaction, custom);
});

test('任务模型按绑定配置档隔离，清空日报不影响其他任务和对话', t => {
  const { db, store } = setup();
  t.after(() => db.close());
  const bot = store.createBot({ name: 'A' });
  const model = { provider: 'chat', model: 'main' };
  const taskModels = {
    daily: { provider: 'a', model: 'shared', reasoningEffort: '' },
    relation: { provider: 'b', model: 'shared', reasoningEffort: '' },
    imageRevision: { provider: 'b', model: 'editor', reasoningEffort: '' },
  };
  const profile = store.createProfile(bot.id, { data: { model, taskModels } });
  store.upsertBinding(bot.id, 'qq:group:123', profile.id, 0);
  const read = () => store.getEffectiveSettings(bot.id, 'group:123');
  assert.deepEqual(read().taskModels, taskModels);
  assert.equal(store.getEffectiveSettings(bot.id, 'group:other').taskModels.daily.provider, '');
  const daily = { provider: '', model: '', reasoningEffort: '' };
  store.updateProfile(profile.id, { data: { taskModels: { daily } } });
  assert.deepEqual(read().taskModels, { ...taskModels, daily });
  assert.equal(read().model.model, 'main');
});

test('推理强度跟随模型切换清理，显式新值和独立任务保持不变', t => {
  const { db, store } = setup();
  t.after(() => db.close());
  const bot = store.createBot({ name: 'A' });
  const route = { provider: 'a', model: 'shared', reasoningEffort: 'turbo' };
  const profile = store.createProfile(bot.id, { data: { model: route, vision: route,
    taskModels: { daily: { reasoningEffort: 'high' }, relation: route },
    memory: { extractProvider: 'a', extractModel: 'shared', extractReasoningEffort: 'medium' } } });
  const { data } = store.updateProfile(profile.id, { data: { model: { provider: 'b' },
    vision: { model: 'another', reasoningEffort: 'off' }, memory: { extractModel: 'next' } } });
  assert.equal(data.model.reasoningEffort, '');
  assert.equal(data.vision.reasoningEffort, 'off');
  assert.equal(data.memory.extractReasoningEffort, '');
  assert.equal(data.taskModels.daily.reasoningEffort, '');
  assert.deepEqual(data.taskModels.relation, route);
});
