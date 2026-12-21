/**
 * test/console-api —— 资源 API 集成测试：bots/profiles/bindings/settings/schema/tools/kb/memories/audit。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { get } from '../lib/core/db.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { routes as schemaRoutes } from '../lib/console/api/schema.js';
import { createHarness } from './console-helpers.js';

/** 登录并建一个 bot，返回 bot 实体。 */
async function setupBot(h, name = '测试 bot') {
  await h.loginOk();
  const res = await h.request('POST', '/api/bots', { body: { name, appId: 'app-1', appSecret: 'sec-1' } });
  assert.equal(res.status, 200, res.text);
  return res.data;
}

test('bots CRUD：创建/列表/详情/更新（appSecret 脱敏）/删除', async (t) => {
  const h = await createHarness();
  t.after(() => h.close());
  await h.loginOk();

  const created = await h.request('POST', '/api/bots', {
    body: { name: ' 小助手 ', appId: '10001', appSecret: 'top-secret', cwd: '' },
  });
  assert.equal(created.status, 200);
  const bot = created.data;
  assert.equal(bot.name, '小助手');
  assert.equal(bot.appId, '10001');
  assert.equal(bot.appSecret, '');
  assert.equal(bot.hasAppSecret, true);
  assert.equal(bot.enabled, true);
  assert.equal(typeof bot.id, 'string');
  assert.ok(bot.createdAt > 0);

  const list = await h.request('GET', '/api/bots');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.map((item) => item.id), [bot.id]);
  assert.equal(list.data[0].appSecret, '');

  const got = await h.request('GET', '/api/bots/' + bot.id);
  assert.equal(got.status, 200);
  assert.equal(got.data.id, bot.id);

  const patched = await h.request('PATCH', '/api/bots/' + bot.id, {
    body: { name: '改名 bot', enabled: false, appSecret: '' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.name, '改名 bot');
  assert.equal(patched.data.enabled, false);
  assert.equal(patched.data.hasAppSecret, true, '空串 appSecret 不应清空已保存的 secret');
  const row = get(h.db, 'SELECT app_secret AS secret FROM bots WHERE id = ?', bot.id);
  assert.equal(row.secret, 'top-secret');

  const missing = await h.request('GET', '/api/bots/not-exist');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, 'not_found');

  const invalid = await h.request('POST', '/api/bots', { body: { name: '   ' } });
  assert.equal(invalid.status, 400);

  const deleted = await h.request('DELETE', '/api/bots/' + bot.id);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.ok, true);
  assert.equal((await h.request('GET', '/api/bots/' + bot.id)).status, 404);
});

test('profiles：创建/激活/更新/删除与“至少保留一个”约束', async (t) => {
  const h = await createHarness();
  t.after(() => h.close());
  const bot = await setupBot(h);

  const list = await h.request('GET', '/api/profiles?bot=' + bot.id);
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 1, '建 bot 时自动创建默认配置档');
  assert.equal(list.data[0].isDefault, true);

  const created = await h.request('POST', '/api/profiles', {
    body: { botId: bot.id, name: '工作档', data: { reply: { enabled: false }, persona: { extraPrompt: '工作模式' } } },
  });
  assert.equal(created.status, 200);
  const profile = created.data;
  assert.equal(profile.name, '工作档');
  assert.equal(profile.isDefault, false);
  assert.equal(profile.data.reply.enabled, false);
  assert.equal(profile.data.persona.extraPrompt, '工作模式');

  const activated = await h.request('POST', '/api/profiles/' + profile.id + '/activate');
  assert.equal(activated.status, 200);
  assert.equal(activated.data.isDefault, true);
  const afterActivate = await h.request('GET', '/api/profiles?bot=' + bot.id);
  assert.equal(afterActivate.data[0].id, profile.id, '激活的配置档应排在最前');

  const patched = await h.request('PATCH', '/api/profiles/' + profile.id, {
    body: { name: '工作档2', data: { reply: { mode: 'mention' } } },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.name, '工作档2');
  assert.equal(patched.data.data.reply.mode, 'mention');
  assert.equal(patched.data.data.reply.enabled, false, 'PATCH data 应为深合并');

  const deleted = await h.request('DELETE', '/api/profiles/' + profile.id);
  assert.equal(deleted.status, 200);
  const lastOne = await h.request('DELETE', '/api/profiles/' + list.data[0].id);
  assert.equal(lastOne.status, 400);
  assert.match(lastOne.data.error.message, /至少保留一个/);
});

test('bindings：PUT upsert、按 id 更新、删除', async (t) => {
  const h = await createHarness();
  t.after(() => h.close());
  const bot = await setupBot(h);
  const defaultProfile = (await h.request('GET', '/api/profiles?bot=' + bot.id)).data[0];
  const second = (await h.request('POST', '/api/profiles', { body: { botId: bot.id, name: '第二档' } })).data;

  const upsert = await h.request('PUT', '/api/bindings', {
    body: { botId: bot.id, scope: 'qq:group:*', profileId: second.id, priority: 5 },
  });
  assert.equal(upsert.status, 200);
  assert.equal(upsert.data.scope, 'qq:group:*');
  assert.equal(upsert.data.profileId, second.id);
  assert.equal(upsert.data.priority, 5);

  const list = await h.request('GET', '/api/bindings?bot=' + bot.id);
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].id, upsert.data.id);
  assert.equal(list.data[0].profileName, '第二档');

  const updated = await h.request('PUT', '/api/bindings/' + upsert.data.id, {
    body: { profileId: defaultProfile.id, priority: 9 },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.profileId, defaultProfile.id);
  assert.equal(updated.data.priority, 9);

  const invalidScope = await h.request('PUT', '/api/bindings', {
    body: { botId: bot.id, scope: 'bad scope', profileId: second.id },
  });
  assert.equal(invalidScope.status, 400);

  const removed = await h.request('DELETE', '/api/bindings/' + upsert.data.id);
  assert.equal(removed.status, 200);
  assert.equal((await h.request('GET', '/api/bindings?bot=' + bot.id)).data.length, 0);
});

test('settings 读写（扁平点号键/嵌套写法）与 schema', async (t) => {
  const h = await createHarness();
  t.after(() => h.close());
  const bot = await setupBot(h);

  const got = await h.request('GET', '/api/settings?bot=' + bot.id);
  assert.equal(got.status, 200);
  assert.equal(got.data.botId, bot.id);
  assert.equal(got.data.values['reply.enabled'], true);
  assert.equal(got.data.values['reply.mode'], 'adaptive');
  assert.equal(got.data.values['admin.enabled'], true);
  assert.deepEqual(got.data.values['admin.openids'], []);

  const put = await h.request('PUT', '/api/settings?bot=' + bot.id, {
    body: { 'reply.enabled': false, 'persona.extraPrompt': '测试追加' },
  });
  assert.equal(put.status, 200);
  assert.equal(put.data.values['reply.enabled'], false);
  assert.equal(put.data.values['persona.extraPrompt'], '测试追加');
  assert.ok(Array.isArray(put.data.warnings));

  const nested = await h.request('PUT', '/api/settings?bot=' + bot.id, {
    body: { reply: { mode: 'mention' } },
  });
  assert.equal(nested.status, 200);
  assert.equal(nested.data.values['reply.mode'], 'mention');

  const admin = await h.request('PUT', '/api/settings?bot=' + bot.id, {
    body: { values: { 'admin.enabled': false, 'admin.openids': ['U1', 'U1'] } },
  });
  assert.equal(admin.status, 200);
  const saved = await h.request('GET', '/api/settings?bot=' + bot.id);
  assert.equal(saved.data.values['admin.enabled'], false);
  assert.deepEqual(saved.data.values['admin.openids'], ['U1']);

  // profile 级设置应落到当前激活配置档
  const profiles = (await h.request('GET', '/api/profiles?bot=' + bot.id)).data;
  assert.equal(profiles[0].data.reply.enabled, false);
  assert.equal(profiles[0].data.reply.mode, 'mention');
  assert.equal(profiles[0].data.admin, undefined);

  const schema = await h.request('GET', '/api/schema');
  assert.equal(schema.status, 200);
  assert.ok(Array.isArray(schema.data.items));
  assert.ok(schema.data.items.length > 10);
  const modeItem = schema.data.items.find((item) => item.key === 'reply.mode');
  assert.ok(modeItem);
  assert.equal(modeItem.type, 'enum');
  assert.ok(Array.isArray(modeItem.enum));
  assert.equal(schema.data.items.find((item) => item.key === 'admin.enabled')?.scope, 'bot');
  assert.equal(schema.data.items.find((item) => item.key === 'admin.openids')?.scope, 'bot');
  assert.ok(Array.isArray(schema.data.sections));
  assert.ok(schema.data.sections.some((section) => section.id === 'reply'));
});

test('schema：daily.template 追加数据目录里的自定义模板', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-schema-tpl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'templates', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'templates', 'demo', 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(dir, 'templates', 'demo', 'meta.json'), JSON.stringify({ label: '演示模板' }));

  const handler = schemaRoutes.find((route) => route.path === '/api/schema').handler;
  const res = handler({
    deps: {
      config: {
        schema: () => ({
          items: [{ key: 'daily.template', values: [{ value: 'journal', label: '纸刊' }, { value: 'off', label: '只发文本' }] }],
          sections: [],
        }),
      },
      paths: { dataDir: dir },
    },
  });
  const item = res.items.find((entry) => entry.key === 'daily.template');
  assert.deepEqual(item.values.map((entry) => entry.value), ['journal', 'demo', 'off']);
  assert.equal(item.values.find((entry) => entry.value === 'demo').label, '演示模板');
});

test('tools/skills：未装配发现项为空，策略按 profile 读写', async (t) => {
  const h = await createHarness();
  t.after(() => h.close());
  const bot = await setupBot(h);
  const profile = (await h.request('GET', '/api/profiles?bot=' + bot.id)).data[0];

  const tools = await h.request('GET', '/api/tools?profile=' + profile.id);
  assert.equal(tools.status, 200);
  assert.deepEqual(tools.data.items, []);
  assert.equal(tools.data.policy.mode, 'allow');
  assert.deepEqual(tools.data.policy.allow, []);
  assert.deepEqual(tools.data.policy.deny, []);
  assert.deepEqual(tools.data.policy.tiers, {});
  assert.equal(tools.data.policy.capabilities.workspace_read, false);
  assert.equal(tools.data.policy.capabilities.workspace_write, false);
  assert.equal(tools.data.policy.capabilities.web, true);
  assert.deepEqual(tools.data.policy.workspace, { scope: 'session', allowedPaths: [] });
  assert.deepEqual(tools.data.visible, []);
  assert.equal(tools.data.profileId, profile.id);

  // 档位覆盖（含 cold）+ 宿主能力开关 + 工作区围栏一并保存
  const putCaps = await h.request('PUT', '/api/tools/policy', {
    body: {
      profileId: profile.id,
      policy: {
        mode: 'allow',
        allow: [],
        deny: [],
        capabilities: { workspace_read: true, workspace_write: false, imagegen: true },
        workspace: { scope: 'paths', allowedPaths: ['/tmp/docs'] },
        tiers: { generate_image: 'passive', bash: 'active', job_kill: 'cold', bad: 'loud' },
      },
    },
  });
  assert.equal(putCaps.status, 200);
  assert.equal(Object.hasOwn(h.config.getProfile(profile.id).data.tools.capabilities, 'workspace'), false);
  assert.equal(putCaps.data.policy.capabilities.workspace_read, true);
  assert.equal(putCaps.data.policy.capabilities.workspace_write, false);
  assert.equal(putCaps.data.policy.capabilities.imagegen, true);
  assert.deepEqual(putCaps.data.policy.workspace, { scope: 'paths', allowedPaths: ['/tmp/docs'] });
  assert.deepEqual(putCaps.data.policy.tiers, { generate_image: 'passive', bash: 'active', job_kill: 'cold' });

  const putTools = await h.request('PUT', '/api/tools/policy', {
    body: { profileId: profile.id, policy: { mode: 'deny', allow: ['bash'], deny: ['write'], sessionTargets: [' selected ', 'selected'] } },
  });
  assert.equal(putTools.status, 200);
  assert.equal(putTools.data.policy.mode, 'deny');
  assert.deepEqual(putTools.data.policy.allow, ['bash']);
  assert.deepEqual(putTools.data.policy.deny, ['write']);
  assert.deepEqual(putTools.data.policy.sessionTargets, ['selected']);
  const reload = await h.request('GET', '/api/tools?profile=' + profile.id);
  assert.equal(reload.data.policy.mode, 'deny');

  // 档位覆盖：只接受 active/passive/cold，其它值丢弃；移除的旧覆盖被清理
  const putTiers = await h.request('PUT', '/api/tools/policy', {
    body: {
      profileId: profile.id,
      policy: { mode: 'allow', allow: [], deny: [], tiers: { generate_image: 'passive', bash: 'active', bad: 'loud' } },
    },
  });
  assert.equal(putTiers.status, 200);
  assert.deepEqual(putTiers.data.policy.tiers, { generate_image: 'passive', bash: 'active' });
  const reloadTiers = await h.request('GET', '/api/tools?profile=' + profile.id);
  assert.deepEqual(reloadTiers.data.policy.tiers, { generate_image: 'passive', bash: 'active' });
  assert.deepEqual(reloadTiers.data.policy.sessionTargets, ['selected']);
  const clearTargets = await h.request('PUT', '/api/tools/policy', {
    body: { profileId: profile.id, policy: { mode: 'allow', sessionTargets: [] } },
  });
  assert.deepEqual(clearTargets.data.policy.sessionTargets, []);

  const badPolicy = await h.request('PUT', '/api/tools/policy', {
    body: { profileId: profile.id, policy: { mode: 'nope' } },
  });
  assert.equal(badPolicy.status, 400);

  const skills = await h.request('GET', '/api/skills?profile=' + profile.id);
  assert.equal(skills.status, 200);
  assert.deepEqual(skills.data.policy, { mode: 'allow', allow: [] });
  const putSkills = await h.request('PUT', '/api/skills/policy', {
    body: { profileId: profile.id, policy: { mode: 'all', allow: ['s1', 's1', ''] } },
  });
  assert.equal(putSkills.status, 200);
  assert.equal(putSkills.data.policy.mode, 'all');
  assert.deepEqual(putSkills.data.policy.allow, ['s1']);
});

test('tools 发现项注入 deps.toolsDiscover 后可见', async (t) => {
  const h = await createHarness({
    deps: {
      toolsDiscover: {
        list: () => [
          { name: 'bash', source: 'host', description: '运行 shell 命令' },
          { name: 'custom', source: 'plugin', description: '插件工具', restrictable: false },
          { name: 'qqbot_send_image', source: 'qqbot', description: '发图片（别名）' },
          { name: 'qqbot_enable', source: 'qqbot', description: '开启被动能力' },
        ],
        visibleNames: () => ['bash'],
      },
    },
  });
  t.after(() => h.close());
  await h.loginOk();

  const tools = await h.request('GET', '/api/tools');
  assert.equal(tools.status, 200);
  assert.equal(tools.data.items.length, 4);
  assert.deepEqual(tools.data.items[0], {
    name: 'bash', source: 'host', description: '运行 shell 命令', restrictable: true,
    // capability 现在由 catalog 反查（控制台三态要用它判断模块是否装配）
    capability: 'shell', tier: 'passive', group: 'shell', classified: true,
    usageHint: '在工作区执行命令',
    aliasOf: null, related: ['bash'], force: false,
    // 没指定 profile → 没有生效设置，三态标 unknown 而不是瞎猜
    state: 'unknown', loaded: null, declared: null, indexed: null,
  });
  assert.equal(tools.data.items[1].restrictable, false);
  assert.equal(tools.data.items[1].tier, 'active', '未登记的宿主工具默认常驻');
  assert.equal(tools.data.items[1].classified, false, '未登记要标「未分类」');
  // 兼容别名：控制台按 related 集合判断放行，避免「每轮发送却显示未放行」
  const alias = tools.data.items.find((item) => item.name === 'qqbot_send_image');
  assert.equal(alias.aliasOf, 'qqbot_send_file');
  assert.deepEqual(alias.related, ['qqbot_send_image', 'qqbot_send_file']);
  // 元工具：force 注册，白名单拦不住（只有黑名单能屏蔽）
  assert.equal(tools.data.items.find((item) => item.name === 'qqbot_enable').force, true);
  assert.deepEqual(tools.data.visible, ['bash']);
  assert.deepEqual(tools.data.stateSummary, { declared: 0, indexed: 0, cold: 0, disabled: 0, unknown: 4 });
  assert.equal(tools.data.preset, null, '没有 profile 时不给 preset');
});

test('tools 三态：按配置档算出「已声明 / 索引中 / 不可用」', async (t) => {
  const h = await createHarness({
    deps: {
      toolsDiscover: {
        list: () => [
          { name: 'bash', source: 'host', description: '运行 shell 命令' },
          { name: 'job_list', source: 'host', description: '列后台任务' },
          { name: 'read', source: 'host', description: '读文件' },
          { name: 'qqbot_send_file', source: 'qqbot', description: '发文件' },
          { name: 'custom', source: 'plugin', description: '第三方工具' },
        ],
        visibleNames: () => ['qqbot_send_file'],
      },
    },
  });
  t.after(() => h.close());
  await h.loginOk();
  const bot = await setupBot(h);
  const profiles = await h.request('GET', '/api/profiles?bot=' + bot.id);
  const profile = profiles.data[0].id;
  const tools = await h.request('GET', '/api/tools?profile=' + profile);
  assert.equal(tools.status, 200);
  const byName = new Map(tools.data.items.map((item) => [item.name, item]));
  // 插件常驻档：已装载 + 已声明
  assert.equal(byName.get('qqbot_send_file').state, 'declared');
  assert.equal(byName.get('qqbot_send_file').loaded, true);
  assert.equal(byName.get('qqbot_send_file').declared, true);
  // 宿主被动档（jobs 默认开但模块不在装配期常驻）：索引中，可 qqbot_enable 点亮
  assert.equal(byName.get('job_list').state, 'indexed');
  assert.equal(byName.get('job_list').loaded, false);
  assert.equal(byName.get('job_list').indexed, true);
  // 工作区只读（workspace_read）默认关闭：不可用
  assert.equal(byName.get('read').state, 'disabled');
  assert.match(byName.get('read').reason, /未开启/);
  // 能力默认关闭（shell）：不可用 + 真实原因
  assert.equal(byName.get('bash').state, 'disabled');
  assert.match(byName.get('bash').reason, /未开启/);
  // 未登记的第三方工具：默认拒绝（需显式放行），兑现「默认拒绝新插件」安全承诺
  assert.equal(byName.get('custom').state, 'disabled');
  assert.equal(byName.get('custom').policyCode, 'unclassified_default_deny');
  assert.equal(tools.data.stateSummary.declared, 1);
  assert.equal(tools.data.stateSummary.indexed, 1);
  assert.equal(tools.data.stateSummary.disabled, 3);
  assert.ok(tools.data.preset && tools.data.preset.id.startsWith('qqbot-buddy'));
});

test('tools 清理：一键删除策略里当前环境不存在的工具条目并落库', async (t) => {
  const h = await createHarness({
    deps: {
      toolsDiscover: {
        list: () => [
          { name: 'qqbot_send_file', source: 'qqbot', description: '发文件' },
          { name: 'bash', source: 'host', description: '命令' },
        ],
        visibleNames: () => ['qqbot_send_file'],
      },
    },
  });
  t.after(() => h.close());
  await h.loginOk();
  const bot = await setupBot(h);
  const profiles = await h.request('GET', '/api/profiles?bot=' + bot.id);
  const profileId = profiles.data[0].id;

  // 写一份带失效条目的策略（ghost_tool / dead_tool / ghost_tier 都不在发现清单里）
  const put = await h.request('PUT', '/api/tools/policy', {
    body: {
      profileId,
      policy: {
        mode: 'allow',
        allow: ['qqbot_send_file', 'ghost_tool'],
        deny: ['dead_tool'],
        tiers: { qqbot_send_file: 'active', ghost_tier: 'passive' },
      },
    },
  });
  assert.equal(put.status, 200);
  const before = await h.request('GET', '/api/tools?profile=' + profileId);
  assert.equal(before.data.stale.policy.length, 3, '清理前应检测到 3 个失效条目');

  const cleanup = await h.request('POST', '/api/tools/cleanup', { body: { profileId } });
  assert.equal(cleanup.status, 200);
  assert.deepEqual(cleanup.data.removed.map((item) => item.where + ':' + item.name).sort(), [
    'allow:ghost_tool',
    'deny:dead_tool',
    'tiers:ghost_tier',
  ]);
  assert.deepEqual(cleanup.data.policy.allow, ['qqbot_send_file']);
  assert.deepEqual(cleanup.data.policy.deny, []);
  assert.deepEqual(cleanup.data.policy.tiers, { qqbot_send_file: 'active' });

  // 清理后 GET 里 stale 为空；再点一次是空操作
  const after = await h.request('GET', '/api/tools?profile=' + profileId);
  assert.deepEqual(after.data.stale.policy, []);
  const again = await h.request('POST', '/api/tools/cleanup', { body: { profileId } });
  assert.deepEqual(again.data.removed, []);
});

test('kb：未装配内核时 docs 空数组、写接口 501；装配后可用', async (t) => {
  const h = await createHarness();
  t.after(() => h.close());
  const bot = await setupBot(h);

  const docs = await h.request('GET', '/api/kb/docs?bot=' + bot.id);
  assert.equal(docs.status, 200);
  assert.deepEqual(docs.data, []);

  const ingest = await h.request('POST', '/api/kb/ingest', { body: { botId: bot.id, text: '一段知识' } });
  assert.equal(ingest.status, 501);
  assert.equal(ingest.data.error.code, 'not_implemented');
  const search = await h.request('POST', '/api/kb/search', { body: { botId: bot.id, query: '知识' } });
  assert.equal(search.status, 501);
  const remove = await h.request('DELETE', '/api/kb/docs/1?bot=' + bot.id);
  assert.equal(remove.status, 501);

  const fakeKb = {
    listDocs: ({ botId: id }) => [{
      id: 7, botId: id, source: 'faq.md', title: '常见问题', hash: 'h', meta: null,
      createdAt: 1, updatedAt: 2, chunkCount: 3,
    }],
    ingest: () => ({ docId: 7, chunks: 2, changed: true, doc: { id: 7, source: 'faq.md' } }),
    search: () => [{ chunkId: 1, docId: 7, text: '原文', title: '常见问题', score: 1.5, mode: 'fts', snippet: '…' }],
    getDoc: ({ docId }) => ({
      id: Number(docId), botId: 'x', source: 'faq.md', title: '常见问题', hash: 'h', meta: null,
      createdAt: 1, updatedAt: 2, chunkCount: 3,
    }),
    updateDocMeta: ({ botId: id, id: docId, patch }) => ({
      updated: true,
      doc: {
        id: Number(docId), botId: id, source: 'faq.md', title: '常见问题', kind: patch.kind || 'fact',
        confidence: patch.confidence ?? 40, authority: patch.authority || 'model', pinned: Boolean(patch.pinned),
        staleAt: patch.stale ? 123 : null, recallCount: 0, createdAt: 1, updatedAt: 2, chunkCount: 3,
      },
    }),
    purgeArchived: () => ({ purged: 0 }),
    removeDoc: ({ id }) => ({ removed: true, docId: Number(id), chunks: 2 }),
  };
  const h2 = await createHarness({ deps: { kb: fakeKb } });
  t.after(() => h2.close());
  const bot2 = await setupBot(h2, '知识库 bot');

  const docs2 = await h2.request('GET', '/api/kb/docs?bot=' + bot2.id);
  assert.equal(docs2.status, 200);
  assert.equal(docs2.data.length, 1);
  assert.equal(docs2.data[0].chunkCount, 3);

  const ingest2 = await h2.request('POST', '/api/kb/ingest', { body: { botId: bot2.id, text: 'hello', source: 'a.md' } });
  assert.equal(ingest2.status, 200, ingest2.text);
  assert.equal(ingest2.data.docId, 7);
  assert.equal(ingest2.data.chunks, 2);

  const search2 = await h2.request('POST', '/api/kb/search', { body: { botId: bot2.id, query: '原文' } });
  assert.equal(search2.status, 200);
  assert.equal(search2.data[0].mode, 'fts');

  // 编辑文档（2026-11-16）：GET 详情回填 + PUT 同 source 原地 re-ingest
  const detail = await h2.request('GET', '/api/kb/docs/7?bot=' + bot2.id);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.data.title, '常见问题');
  assert.deepEqual(detail.data.chunks, []);
  const update = await h2.request('PUT', '/api/kb/docs/7', {
    body: { botId: bot2.id, title: '新标题', text: '新内容' },
  });
  assert.equal(update.status, 200, update.text);
  assert.equal(update.data.docId, 7, '编辑走同 source 原地更新，docId 不变');
  assert.equal(update.data.chunks, 2);
  const updateEmpty = await h2.request('PUT', '/api/kb/docs/7', { body: { botId: bot2.id, text: '   ' } });
  assert.equal(updateEmpty.status, 400, '空正文应 400');

  // 治理元数据：保护位/分类/置信度（POST /api/kb/docs/:id/meta），不需要正文
  const meta = await h2.request('POST', '/api/kb/docs/7/meta', {
    body: { botId: bot2.id, pinned: true, kind: 'meme', confidence: 88, authority: 'member' },
  });
  assert.equal(meta.status, 200, meta.text);
  assert.equal(meta.data.doc.pinned, true);
  assert.equal(meta.data.doc.kind, 'meme');
  const metaEmpty = await h2.request('POST', '/api/kb/docs/7/meta', { body: { botId: bot2.id } });
  assert.equal(metaEmpty.status, 400, '没有可更新字段应 400');

  // 知识体检：dryRun 返回候选（假内核对全部文档按保护位规则计算）
  const hygiene = await h2.request('POST', '/api/kb/hygiene', { body: { botId: bot2.id, dryRun: true } });
  assert.equal(hygiene.status, 200, hygiene.text);
  assert.equal(hygiene.data.dryRun, true);
  assert.ok(Array.isArray(hygiene.data.archive));

  const remove2 = await h2.request('DELETE', '/api/kb/docs/7?bot=' + bot2.id);
  assert.equal(remove2.status, 200);
  assert.equal(remove2.data.ok, true);
  assert.equal(remove2.data.id, 7);
});

test('memories：未装配内核时列表可读、写接口 501；装配后可用', async (t) => {
  const h = await createHarness();
  t.after(() => h.close());
  const bot = await setupBot(h);

  const list = await h.request('GET', '/api/memories?bot=' + bot.id);
  assert.equal(list.status, 200);
  assert.deepEqual(list.data, []);
  const save = await h.request('POST', '/api/memories', { body: { botId: bot.id, text: '用户喜欢猫' } });
  assert.equal(save.status, 501);
  const search = await h.request('POST', '/api/memories/search', { body: { botId: bot.id, query: '猫' } });
  assert.equal(search.status, 501);
  const remove = await h.request('DELETE', '/api/memories/1');
  assert.equal(remove.status, 501);

  const fakeMemory = {
    list: ({ botId: id }) => [{
      id: 1, botId: id, peer: null, kind: 'fact', text: '记忆一', tags: ['a'],
      source: null, createdAt: 1, updatedAt: 2,
    }],
    save: (input) => ({ id: 2, ...input, createdAt: 3, updatedAt: 3, created: true, deduped: false }),
    search: () => [{ id: 1, text: '记忆一', score: 1, mode: 'fts' }],
    update: ({ id, ...patch }) => ({
      id: Number(id), botId: 'bot', peer: null, kind: patch.kind || 'fact',
      text: patch.text || '记忆一', tags: patch.tags ?? ['a'], source: null,
      createdAt: 1, updatedAt: 9,
    }),
    remove: ({ id }) => ({ removed: true, id: Number(id) }),
  };
  const h2 = await createHarness({ deps: { memory: fakeMemory } });
  t.after(() => h2.close());
  const bot2 = await setupBot(h2, '记忆 bot');

  const list2 = await h2.request('GET', '/api/memories?bot=' + bot2.id);
  assert.equal(list2.status, 200);
  assert.equal(list2.data[0].text, '记忆一');
  const save2 = await h2.request('POST', '/api/memories', { body: { botId: bot2.id, text: '新记忆', kind: 'fact' } });
  assert.equal(save2.status, 200, save2.text);
  assert.equal(save2.data.id, 2);
  const search2 = await h2.request('POST', '/api/memories/search', { body: { botId: bot2.id, query: '记忆' } });
  assert.equal(search2.status, 200);
  assert.equal(search2.data[0].id, 1);
  // 修改记忆：模型写错的长期事实可以就地修正（PUT /api/memories/:id）
  const update2 = await h2.request('PUT', '/api/memories/1', {
    body: { text: '群主喜欢猫', kind: 'preference', tags: '偏好, 群聊' },
  });
  assert.equal(update2.status, 200, update2.text);
  assert.equal(update2.data.text, '群主喜欢猫');
  assert.equal(update2.data.kind, 'preference');
  assert.deepEqual(update2.data.tags, ['偏好', '群聊']);
  const updateEmpty = await h2.request('PUT', '/api/memories/1', { body: { text: '   ' } });
  assert.equal(updateEmpty.status, 400, '空文本应 400');
  const updateNothing = await h2.request('PUT', '/api/memories/1', { body: {} });
  assert.equal(updateNothing.status, 400, '没有可更新字段应 400');

  const remove2 = await h2.request('DELETE', '/api/memories/1');
  assert.equal(remove2.status, 200);
  assert.equal(remove2.data.ok, true);
});

test('单条记忆 API 按请求中的 Bot 限定读取、更新和删除', async (t) => {
  const h = await createHarness({ depsFactory: ({ db }) => ({ memory: createMemoryStore({ db }) }) });
  t.after(() => h.close());
  const first = h.config.createBot({ name: 'A' });
  const second = h.config.createBot({ name: 'B' });
  await h.loginOk();
  const saved = await h.request('POST', '/api/memories', { body: { botId: second.id, text: 'Bot B 原文' } });
  assert.equal(saved.status, 200);
  const url = '/api/memories/' + saved.data.id;
  for (const [method, suffix, options] of [
    ['GET', '?botId=' + first.id],
    ['PUT', '', { body: { botId: first.id, text: '改写' } }],
    ['DELETE', '?bot=' + first.id],
  ]) {
    const refused = await h.request(method, url + suffix, options);
    assert.equal(refused.status, 404, refused.text);
    assert.doesNotMatch(refused.text, /Bot B 原文/);
  }
  const wrongScope = await h.request('DELETE', url + '?botId=');
  assert.equal(wrongScope.status, 400);
  const ownerUrl = url + '?botId=' + second.id;
  assert.equal((await h.request('GET', ownerUrl)).data.text, 'Bot B 原文');
  assert.equal((await h.request('PUT', ownerUrl, { body: { text: 'Bot B 新文' } })).data.text, 'Bot B 新文');
  assert.equal((await h.request('DELETE', ownerUrl)).status, 200);
  assert.equal((await h.request('GET', ownerUrl)).status, 404);
});

test('audit 列表、资源接口（members/personas/stickers 已实现）、actions 转发', async (t) => {
  const h = await createHarness();
  t.after(() => h.close());
  const bot = await setupBot(h);

  const audit = await h.request('GET', '/api/audit?limit=20');
  assert.equal(audit.status, 200);
  assert.ok(Array.isArray(audit.data));
  assert.ok(audit.data.some((row) => row.kind === 'auth.login'));
  assert.ok(audit.data.some((row) => row.kind === 'bot.create'));
  assert.equal(typeof audit.data[0].at, 'number');

  // M1 剩余资源已从 501 桩换成真实 store：空库应返回 200 + 裸数组
  for (const endpoint of ['/api/members', '/api/personas', '/api/stickers']) {
    const res = await h.request('GET', endpoint + '?bot=' + bot.id);
    assert.equal(res.status, 200, endpoint + ' 应 200');
    assert.deepEqual(res.data, [], endpoint + ' 空库应为空数组');
  }
  const noBot = await h.request('GET', '/api/members');
  assert.equal(noBot.status, 400, '缺 bot 参数应 400');

  const actions = await h.request('POST', '/api/actions/start', { body: { botId: 'x' } });
  assert.equal(actions.status, 501);

  const h2 = await createHarness({
    deps: {
      actions: {
        run: async (name, body) => ({ ok: true, action: name, botId: body.botId }),
      },
    },
  });
  t.after(() => h2.close());
  await h2.loginOk();
  const run = await h2.request('POST', '/api/actions/restart', { body: { botId: 'b1' } });
  assert.equal(run.status, 200);
  assert.equal(run.data.action, 'restart');
  assert.equal(run.data.botId, 'b1');
});
