import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAPABILITY_TOOLS, DEFAULT_CAPABILITIES, collectDiscovered, computePolicy, buildToolGuide, applyToolPolicy,
} from '../lib/host/tools.js';
import { isHostOnlyTool, isToolAllowed } from '../lib/tools/catalog.js';
import { botCwdOf, sessionIdFor } from '../lib/host/agent.js';

function viewOf(names, restrictable) {
  return {
    visible: new Map(names.map((name) => [name, { name, description: name + ' 描述' }])),
    knownNames: new Set(names),
    restrictableNames: new Set(restrictable || names),
  };
}

test('工具发现：来源推断与排序', () => {
  const view = viewOf(['read', 'qqbot_send_file', 'skill', 'mcp__fs__read'], ['read', 'skill', 'mcp__fs__read']);
  const found = collectDiscovered(view);
  assert.deepEqual(found.map((item) => item.name), ['mcp__fs__read', 'qqbot_send_file', 'read', 'skill']);
  const byName = Object.fromEntries(found.map((item) => [item.name, item]));
  assert.equal(byName.read.source, 'host');
  assert.equal(byName.qqbot_send_file.source, 'qqbot');
  assert.equal(byName.qqbot_send_file.restrictable, false);
  assert.equal(byName.mcp__fs__read.source, 'mcp');
});

test('默认能力：web/memory/stickers/vision 开，workspace_read/workspace_write/skills/imagegen/shell 关', () => {
  const view = viewOf(['read', 'write', 'web_search', 'memory_save', 'skill', 'generate_image', 'qqbot_send_file']);
  const discovered = collectDiscovered(view);
  const plan = computePolicy({ settings: {}, discovered });
  assert.equal(plan.mode, 'allow');
  assert.ok(!plan.allowSet.has('read'), '工作区只读默认关闭');
  assert.ok(!plan.allowSet.has('write'), '工作区写入默认关闭');
  assert.ok(plan.allowSet.has('web_search'));
  assert.ok(plan.allowSet.has('memory_save'));
  assert.ok(!plan.allowSet.has('skill'), '技能默认关闭');
  assert.ok(!plan.allowSet.has('generate_image'), '生图默认关闭');
  assert.ok(!plan.allowSet.has('bash'), '命令执行(shell)默认关闭');
});

test('能力开关：关 workspace 与 memory.enabled 后对应工具不可见', () => {
  const view = viewOf(['read', 'write', 'web_search', 'memory_save']);
  const discovered = collectDiscovered(view);
  const plan = computePolicy({ settings: { memory: { enabled: false }, tools: { capabilities: { workspace: false, web: true } } }, discovered });
  assert.deepEqual(plan.allow, ['web_search']);
});

test('deny 模式：默认放行，显式 deny 优先', () => {
  const view = viewOf(['read', 'write', 'web_search']);
  const discovered = collectDiscovered(view);
  const plan = computePolicy({ settings: { tools: { mode: 'deny', deny: ['write'], capabilities: { workspace: true, web: true } } }, discovered });
  assert.ok(plan.allowSet.has('read'));
  assert.ok(!plan.allowSet.has('write'));
  assert.ok(plan.allowSet.has('web_search'));
});

test('isToolAllowed：allow 非空时只放行列表内；空 allow 回退能力开关；deny 永远优先', () => {
  const whitelist = { tools: { mode: 'allow', allow: ['read'], capabilities: { workspace: true, web: true } } };
  assert.equal(isToolAllowed({ settings: whitelist, name: 'read' }), true);
  assert.equal(isToolAllowed({ settings: whitelist, name: 'write' }), false, '白名单外的工具必须隐藏');
  assert.equal(isToolAllowed({ settings: whitelist, name: 'web_search' }), false);
  assert.equal(isToolAllowed({ settings: whitelist, name: 'qqbot_send_file' }), false, '插件工具同样受白名单约束');

  const capabilityFallback = { tools: { mode: 'allow', allow: [], capabilities: { workspace: true, web: false } } };
  assert.equal(isToolAllowed({ settings: capabilityFallback, name: 'read' }), true);
  assert.equal(isToolAllowed({ settings: capabilityFallback, name: 'web_search' }), false);

  const denyWins = { tools: { mode: 'allow', allow: ['read'], deny: ['read'] } };
  assert.equal(isToolAllowed({ settings: denyWins, name: 'read' }), false, 'deny 优先于 allow');
});

test('工具指引只列可见工具', () => {
  const guide = buildToolGuide([
    { name: 'qqbot_send_file' },
    { name: 'qqbot_quote_reply' },
    { name: 'qqbot_send_sticker' },
    { name: 'qqbot_send_card' },
    { name: 'memory_save' },
  ]);
  assert.match(guide, /qqbot_send_file/);
  assert.match(guide, /qqbot_quote_reply/, '工具指引应补齐 qqbot_quote_reply');
  assert.match(guide, /qqbot_send_sticker/, '工具指引应补齐 qqbot_send_sticker');
  assert.match(guide, /memory_save/);
  assert.doesNotMatch(guide, /需要图文卡片时用 qqbot_send_card/, '已去除与工具描述重复的冗余句');
  assert.doesNotMatch(guide, /值得长期记住的信息用 memory_save 写入/, '已去除与工具描述重复的冗余句');
  assert.doesNotMatch(guide, /web_search/);
  assert.equal(buildToolGuide([]), '');
  // 数据类工具在场时要明确「SQLite 权威，别翻 v1 json」
  const dataGuide = buildToolGuide([{ name: 'member_lookup' }]);
  assert.match(dataGuide, /SQLite/);
  assert.match(dataGuide, /member_lookup/);
  // 能力边界：可见能力才出现（v1 机制恢复）
  const imgGuide = buildToolGuide([{ name: 'qqbot_generate_image' }, { name: 'qqbot_send_file' }]);
  assert.match(imgGuide, /【能力边界】/);
  assert.match(imgGuide, /生成图片/);
  assert.doesNotMatch(imgGuide, /联网搜索/, 'web 不可见时不应出现 web 边界');
  const webGuide = buildToolGuide([{ name: 'web_search' }]);
  assert.match(webGuide, /联网搜索/);
  assert.doesNotMatch(webGuide, /web_fetch/);
  assert.doesNotMatch(dataGuide, /memory_search|knowledge_search/);
  assert.doesNotMatch(buildToolGuide([{ name: 'read' }]), /glob|grep/);
  assert.doesNotMatch(buildToolGuide([{ name: 'memory_update' }]), /memory_save|memory_search/);
});

test('sessionId/cwd 确定性', () => {
  const a = sessionIdFor('bot_1', 'group:123');
  const b = sessionIdFor('bot_1', 'group:123');
  assert.equal(String(a), String(b));
  assert.notEqual(String(a), String(sessionIdFor('bot_2', 'group:123')));
  assert.equal(botCwdOf('/ws', 'bot_1'), '/ws/bots/bot_1');
});

test('CAPABILITY_TOOLS 与 DEFAULT_CAPABILITIES 键一致', () => {
  assert.deepEqual(Object.keys(CAPABILITY_TOOLS).sort(), Object.keys(DEFAULT_CAPABILITIES).sort());
});
test('两档策略：被动工具默认不给 restrict，激活后才进 allow', () => {
  const view = viewOf(['read', 'web_search', 'qqbot_send_file'], ['read', 'web_search']);
  const discovered = collectDiscovered(view);
  const settings = { tools: { capabilities: { workspace: true, web: true } } };
  const held = computePolicy({ settings, discovered, isActive: (name) => name !== 'read' });
  assert.deepEqual(held.allow, ['web_search']);
  assert.deepEqual(held.held, ['read'], '被动且未激活的全局工具不进 allow');
  const lit = computePolicy({ settings, discovered, isActive: () => true });
  assert.deepEqual(lit.allow.slice().sort(), ['read', 'web_search']);
  assert.deepEqual(lit.held, []);
});

test('applyToolPolicy（2026-11-16）：被 restrict 藏起来的全局工具，激活后必须能放回来', () => {
  // 现场：generate_image 是全局工具，首轮被动档 → 不在 allow → restrict 藏起来；
  // 之后 qqbot_enable('imagegen') 激活，visible 里已经没有它，只能靠 knownNames 重新发现。
  const visible = new Map([['read', { name: 'read', description: '' }]]);
  const known = new Set(['read', 'generate_image', 'edit_image']);
  const restrictable = new Set(['read', 'generate_image', 'edit_image']);
  const view = () => ({ visible, knownNames: known, restrictableNames: restrictable });
  const applied = [];
  const agentCtx = {
    tools: {
      view,
      restrict: ({ allow }) => { applied.push(allow.slice()); return () => {}; },
    },
  };
  const settings = {
    tools: { mode: 'allow', allow: ['read', 'generate_image', 'edit_image'], capabilities: { imagegen: true } },
  };
  const first = applyToolPolicy(agentCtx, {}, { settings, isActive: (name) => name === 'read' });
  assert.deepEqual(first.allow, ['read'], '首轮只有常驻档进 allow');
  // 第二轮：激活 imagegen，但 visible 仍然没有这两个工具（模拟被 restrict 藏起来）
  const second = applyToolPolicy(agentCtx, {}, { settings, isActive: () => true, previous: first });
  assert.deepEqual([...second.allow].sort(), ['edit_image', 'generate_image', 'read'], 'known-but-hidden 工具必须能重新放回 allow');
  assert.deepEqual([...(applied.at(-1) || [])].sort(), ['edit_image', 'generate_image', 'read'], 'restrict 收到的应是完整 allow');
});

test('applyToolPolicy：集合不变则复用，变化则挂新撤旧', () => {
  const calls = [];
  const disposed = [];
  const agentCtx = {
    tools: {
      view: () => viewOf(['read', 'web_search'], ['read', 'web_search']),
      restrict: (filter) => {
        calls.push(filter.allow.slice());
        return () => { disposed.push('disposed'); };
      },
    },
  };
  const settings = { tools: { capabilities: { workspace: true, web: true } } };
  const first = applyToolPolicy(agentCtx, {}, { settings, isActive: () => true });
  assert.equal(first.applied, true);
  assert.deepEqual(calls.length, 1);
  const second = applyToolPolicy(agentCtx, {}, { settings, isActive: () => true, previous: first });
  assert.equal(second.applied, false, '集合不变不重复 restrict');
  assert.equal(second.reused, true);
  assert.equal(calls.length, 1);
  assert.equal(disposed.length, 0, '复用时不释放旧手柄');
  const third = applyToolPolicy(agentCtx, {}, { settings, isActive: (name) => name !== 'read', previous: second });
  assert.equal(third.applied, true);
  assert.deepEqual(calls.length, 2);
  assert.equal(disposed.length, 1, '挂上新限制后才释放旧的');
});


test('0.3 宿主控制、文档和定时任务工具仅接受显式白名单，黑名单不自动开放', () => {
  const names = [
    'list_host', 'change_host', 'session_send_message', 'document_render', 'document_convert',
    'document_recalculate', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  ];
  for (const name of names) {
    assert.equal(isHostOnlyTool(name), true, name);
    const allowed = tools => isToolAllowed({ name, settings: { tools } });
    assert.equal(allowed({}), false, name);
    const grant = { allow: [name], sessionTargets: ['selected'] };
    assert.equal(allowed({ mode: 'deny', ...grant }), false, name);
    const globalTask = ['schedule_list', 'schedule_view', 'schedule_edit'].includes(name);
    assert.equal(allowed({ mode: 'allow', ...grant }), !globalTask, name);
    assert.equal(allowed({ mode: 'allow', ...grant, deny: [name] }), false, name);
  }
  assert.equal(isToolAllowed({ name: 'session_send_message', settings: { tools: { allow: ['session_send_message'] } } }), false);
  assert.equal(isToolAllowed({ name: 'mcp__ext__example', settings: { tools: { mode: 'deny' } } }), true);
});
