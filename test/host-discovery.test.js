import test from 'node:test';
import assert from 'node:assert/strict';

import { createDiscovery } from '../lib/host/discovery.js';
import { PLUGIN_TOOL_NAMES } from '../lib/tools/catalog.js';

function fakeCtx(globalTools = []) {
  const visible = new Map(globalTools.map((name) => [name, { name, description: 'd' }]));
  return {
    get: (name) => (name === 'tools'
      ? { view: () => ({ visible, knownNames: new Set(visible.keys()), restrictableNames: new Set(visible.keys()) }) }
      : (name === 'skills' ? { list: async () => ({ skills: [{ name: 'bili-get', description: 'B站' }] }) } : undefined)),
  };
}

function fakeRuntime(settingsForProfile) {
  return {
    config: {
      getSettingsForProfile: (id) => settingsForProfile(id),
      getSettings: () => settingsForProfile('default'),
    },
  };
}

test('刷新发现：返回新增 / 消失的工具（用于控制台「刷新发现」按钮）', async () => {
  const visible = new Map([['mcp__a__x', { name: 'mcp__a__x', description: 'd' }]]);
  const ctx = {
    get: (name) => {
      if (name === 'tools') return { view: () => ({ visible, knownNames: new Set(visible.keys()), restrictableNames: new Set(visible.keys()) }) };
      if (name === 'skills') return { list: async () => ({ skills: [] }) };
      return undefined;
    },
  };
  const discovery = createDiscovery({ ctx, runtime: fakeRuntime(() => ({})) });

  const first = await discovery.refresh();
  assert.equal(first.ok, true);
  assert.ok(first.tools > 0);
  assert.deepEqual(first.added, [], '第一次刷新只建基线，不报全部新增');
  assert.deepEqual(first.removed, []);

  // 新插件注册了一个工具 → 第二次刷新应报「新增」
  visible.set('mcp__b__y', { name: 'mcp__b__y', description: 'd' });
  const second = await discovery.refresh();
  assert.deepEqual(second.added, ['mcp__b__y']);
  assert.deepEqual(second.removed, []);

  // 插件被卸载 → 应报「消失」（= 现在失效的工具）
  visible.delete('mcp__a__x');
  const third = await discovery.refresh();
  assert.deepEqual(third.removed, ['mcp__a__x']);
  assert.deepEqual(third.added, []);
});

test('发现全集：插件工具 + 能力挂载的宿主工具 + 全局视图', () => {
  const discovery = createDiscovery({ ctx: fakeCtx(['mcp__fs__read']), runtime: fakeRuntime(() => ({})) });
  const items = discovery.list();
  const names = items.map((item) => item.name);
  for (const name of PLUGIN_TOOL_NAMES) assert.ok(names.includes(name), '缺插件工具 ' + name);
  assert.ok(names.includes('read'), '缺能力挂载的 fs 工具');
  assert.ok(names.includes('web_search'), '缺 web 工具');
  assert.ok(names.includes('mcp__fs__read'), '缺全局视图工具');
  const byName = Object.fromEntries(items.map((item) => [item.name, item]));
  assert.equal(byName.read.source, 'host');
  assert.equal(byName.read.control, 'capability');
  assert.equal(byName.qqbot_send_file.source, 'qqbot');
  assert.equal(byName.qqbot_send_file.control, 'policy');
  assert.equal(byName.mcp__fs__read.control, 'global');
});

test('可见性：能力与业务开关关掉后对应工具不可见，未登记第三方默认拒绝', () => {
  const discovery = createDiscovery({ ctx: fakeCtx(['mcp__ext__run']), runtime: fakeRuntime(() => ({
    memory: { enabled: false },
    stickers: { enabled: false },
    tools: { capabilities: { workspace: false, web: true, vision: false, skills: false, shell: false }, deny: ['qqbot_send_card'] },
  })) });
  const visible = discovery.visibleNames({ profileId: 'p1' });
  assert.ok(!visible.includes('read'), 'workspace 关闭后 read 不可见');
  assert.ok(visible.includes('web_search'), 'web 开启应可见');
  assert.ok(!visible.includes('memory_save'), 'memory.enabled=false 后不可见');
  assert.ok(!visible.includes('qqbot_send_sticker'), 'stickers.enabled=false 后不可见');
  assert.ok(visible.includes('qqbot_send_file'), 'qqbot_send_file 已与 stickers 解绑，仍可见');
  assert.ok(!visible.includes('qqbot_send_card'), '显式 deny 优先');
  assert.ok(!visible.includes('mcp__ext__run'), '未登记第三方工具默认拒绝');
});

test('技能快照：refresh 后可同步读取', async () => {
  const discovery = createDiscovery({ ctx: fakeCtx([]), runtime: fakeRuntime(() => ({})) });
  assert.deepEqual(discovery.listSkills(), []);
  await discovery.refresh();
  assert.deepEqual(discovery.listSkills().map((item) => item.name), ['bili-get']);
});
