/**
 * tools-catalog —— 能力→工具映射的唯一真相：与主配置 schema、host/tools.js 保持一致。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FEATURE_CAPABILITIES,
  HOST_CAPABILITY_KEYS,
  CAPABILITY_TOOLS,
  CAPABILITY_BOUNDARIES,
  DEFAULT_CAPABILITIES,
  PLUGIN_TOOL_CAPABILITIES,
  PLUGIN_TOOL_NAMES,
  resolveCapabilities,
  toolPolicyDecision,
  isPluginToolEnabled,
  enabledPluginTools,
  ACTIVATION_GROUPS,
  TOOL_TIERS,
  DEFAULT_TOOL_TIER,
  tierOf,
  groupOfTool,
  toolsOfGroup,
  isClassifiedTier,
  isHostOnlyTool,
} from '../lib/tools/catalog.js';
import { CAPABILITY_TOOLS as HOST_CAPABILITY_TOOLS, DEFAULT_CAPABILITIES as HOST_DEFAULTS } from '../lib/host/tools.js';
import { SETTINGS } from '../lib/core/config/schema.js';

test('catalog 的 CAPABILITY_TOOLS 与 host/tools.js 是同一份（host 改为 import，无漂移）', () => {
  assert.equal(HOST_CAPABILITY_TOOLS, CAPABILITY_TOOLS, 'host 应直接 re-export catalog 的同一引用');
  assert.equal(HOST_DEFAULTS, DEFAULT_CAPABILITIES);
});

test('能力 key 与主配置 schema 的 tools.capabilities 文档一致', () => {
  const item = SETTINGS.find((entry) => entry.key === 'tools.capabilities');
  assert.ok(item, 'schema 应有 tools.capabilities');
  assert.equal(item.type, 'json');
  assert.deepEqual(Object.keys(CAPABILITY_TOOLS).sort(), Object.keys(DEFAULT_CAPABILITIES).sort(), '映射与默认值必须覆盖同一集合');
  assert.deepEqual(CAPABILITY_TOOLS.voice, [], 'voice 没有宿主全局工具（只有插件工具 qqbot_speak）');
  // schema 的 tools.capabilities help 只列纯宿主/外部能力；业务能力由各自 *.enabled 单源控制
  for (const capability of HOST_CAPABILITY_KEYS) {
    assert.ok(String(item.help).includes('"' + capability + '"'), 'schema help 缺少宿主能力描述: ' + capability);
  }
  for (const feature of Object.keys(FEATURE_CAPABILITIES)) {
    assert.ok(!String(item.help).includes('"' + feature + '"'), '业务直驱能力不应重复列在 tools.capabilities JSON 示例里: ' + feature);
  }
});

test('插件工具能力归属齐全（qqbot_send_file 已从表情包解绑；数据工具全量接入业务总闸）', () => {
  for (const name of PLUGIN_TOOL_NAMES) {
    assert.ok(Object.prototype.hasOwnProperty.call(PLUGIN_TOOL_CAPABILITIES, name));
  }
  assert.equal(PLUGIN_TOOL_CAPABILITIES.qqbot_send_file, null, 'qqbot_send_file 与表情包解绑，属基础 QQ 发送能力');
  assert.equal(PLUGIN_TOOL_CAPABILITIES.qqbot_send_image, null, 'qqbot_send_image 跟随 qqbot_send_file 解绑');
  assert.equal(PLUGIN_TOOL_CAPABILITIES.qqbot_sticker_save, 'stickers');
  assert.equal(PLUGIN_TOOL_CAPABILITIES.qqbot_send_sticker, 'stickers');
  assert.equal(PLUGIN_TOOL_CAPABILITIES.qqbot_describe_image, 'vision');
  assert.equal(PLUGIN_TOOL_CAPABILITIES.qqbot_speak, 'voice');
  assert.equal(PLUGIN_TOOL_CAPABILITIES.knowledge_search, 'kb');
  assert.equal(PLUGIN_TOOL_CAPABILITIES.member_lookup, 'members');
  assert.equal(PLUGIN_TOOL_CAPABILITIES.qqbot_send_card, null, '卡片工具与能力开关无关');
  assert.equal(PLUGIN_TOOL_CAPABILITIES.qqbot_quote_reply, null);
});

test('语音能力：由 voice.enabled 单源控制，忽略旧 tools.capabilities.voice', () => {
  assert.equal(DEFAULT_CAPABILITIES.voice, false, '语音合成默认关闭（会产生费用/文件落盘）');
  assert.equal(resolveCapabilities({}).voice, false);
  assert.equal(PLUGIN_TOOL_CAPABILITIES.qqbot_speak, 'voice');
  assert.equal(isPluginToolEnabled({ settings: {}, name: 'qqbot_speak' }), false, '默认不注册 qqbot_speak');
  assert.equal(
    isPluginToolEnabled({ settings: { tools: { capabilities: { voice: true } } }, name: 'qqbot_speak' }),
    false,
    '旧 tools.capabilities.voice=true 不应绕过 voice.enabled',
  );
  assert.equal(
    isPluginToolEnabled({ settings: { voice: { enabled: true } }, name: 'qqbot_speak' }),
    true,
    '显式开启 voice.enabled 后应注册',
  );
  assert.ok(String(CAPABILITY_BOUNDARIES.voice || '').includes('qqbot_speak'), '能力边界应提示 qqbot_speak 的用法');
});

test('resolveCapabilities：宿主能力读 tools.capabilities，业务能力单源读 *.enabled，非法值忽略', () => {
  assert.deepEqual(resolveCapabilities({}), DEFAULT_CAPABILITIES);
  const caps = resolveCapabilities({
    stickers: { enabled: false },
    voice: { enabled: true },
    kb: { enabled: false },
    members: { enabled: false },
    tools: { capabilities: { vision: false, stickers: true, voice: false, imagegen: 'yes', jobs: false } },
  });
  assert.equal(caps.vision, false);
  assert.equal(caps.jobs, false);
  assert.equal(caps.stickers, false, '业务开关 stickers.enabled 覆盖旧 capabilities.stickers');
  assert.equal(caps.voice, true, '业务开关 voice.enabled 覆盖旧 capabilities.voice');
  assert.equal(caps.kb, false);
  assert.equal(caps.members, false);
  assert.equal(caps.imagegen, false, '非布尔值应被忽略并回落默认');
  assert.equal(caps.image_edit, false, 'image_edit 默认关闭');
  assert.equal(caps.workspace_read, false, 'workspace_read 默认关闭');
  assert.equal(caps.workspace_write, false, 'workspace_write 默认关闭');

  // 旧配置兼容：workspace: true 应回落到 workspace_read + workspace_write，imagegen: true 应回落到 image_edit
  const legacyCaps = resolveCapabilities({
    tools: { capabilities: { workspace: true, imagegen: true } },
  });
  assert.equal(legacyCaps.workspace_read, true);
  assert.equal(legacyCaps.workspace_write, true);
  assert.equal(legacyCaps.imagegen, true);
  assert.equal(legacyCaps.image_edit, true);

  // 显式新键覆盖旧键
  const overrideCaps = resolveCapabilities({
    tools: { capabilities: { workspace: true, workspace_write: false, imagegen: true, image_edit: false } },
  });
  assert.equal(overrideCaps.workspace_read, true);
  assert.equal(overrideCaps.workspace_write, false);
  assert.equal(overrideCaps.imagegen, true);
  assert.equal(overrideCaps.image_edit, false);
});

test('toolPolicyDecision / isPluginToolEnabled：三层短路（deny > 业务开关 > allow/默认拒绝 > 宿主能力）', () => {
  // 业务开关关闭时，白名单不能越权复活
  const featureOff = {
    stickers: { enabled: false },
    memory: { enabled: false },
    tools: { mode: 'allow', allow: ['qqbot_sticker_save', 'qqbot_describe_image'], capabilities: { vision: false } },
  };
  assert.equal(toolPolicyDecision({ settings: featureOff, name: 'qqbot_sticker_save' }).code, 'feature_disabled');
  assert.equal(isPluginToolEnabled({ settings: featureOff, name: 'qqbot_sticker_save' }), false, '业务总闸关闭时白名单不能越权');
  assert.equal(isPluginToolEnabled({ settings: featureOff, name: 'qqbot_describe_image' }), true, '宿主能力 vision 仍可被显式 allow 覆盖');

  const whitelist = {
    stickers: { enabled: true },
    memory: { enabled: false },
    tools: { capabilities: { vision: true }, deny: ['qqbot_send_card'], allow: ['qqbot_sticker_save'] },
  };
  assert.equal(isPluginToolEnabled({ settings: whitelist, name: 'qqbot_sticker_save' }), true);
  assert.equal(isPluginToolEnabled({ settings: whitelist, name: 'qqbot_send_file' }), false, '不在白名单 -> 不注册');
  assert.equal(isPluginToolEnabled({ settings: whitelist, name: 'qqbot_send_card' }), false, 'deny 永远优先');
  assert.equal(isPluginToolEnabled({ settings: whitelist, name: 'qqbot_describe_image' }), false, '白名单外的工具即使能力开启也隐藏');
  // 兼容别名与正名共享权限：白名单只写正名时，别名也可用（qqbot_save_emote → qqbot_sticker_save）
  assert.equal(isPluginToolEnabled({ settings: whitelist, name: 'qqbot_save_emote' }), true, '白名单命中正名时别名同样放行');
  assert.deepEqual(
    enabledPluginTools(whitelist).sort(),
    ['qqbot_sticker_save', 'qqbot_save_emote'].sort(),
    '白名单非空时插件工具只留列表内（含共享权限的别名）',
  );

  // 空 allow（默认拒绝态）：关闭 stickers/memory 不影响 qqbot_send_file/qqbot_send_image
  const capabilityOnly = {
    stickers: { enabled: false },
    memory: { enabled: false },
    tools: { capabilities: { vision: true }, deny: ['qqbot_send_card'] },
  };
  assert.equal(isPluginToolEnabled({ settings: capabilityOnly, name: 'qqbot_sticker_save' }), false);
  assert.equal(isPluginToolEnabled({ settings: capabilityOnly, name: 'qqbot_send_file' }), true, '关表情包不影响 qqbot_send_file');
  assert.equal(isPluginToolEnabled({ settings: capabilityOnly, name: 'qqbot_describe_image' }), true, 'vision 开启');
  assert.deepEqual(
    enabledPluginTools(capabilityOnly).sort(),
    [
      'qqbot_send_file', 'qqbot_send_image',
      'qqbot_describe_image', 'qqbot_view_avatar', 'qqbot_quote_reply', 'qqbot_enable',
      'knowledge_read', 'knowledge_save', 'knowledge_search', 'member_lookup', 'member_note', 'group_info',
      'chat_history_search', 'chat_history_recent',
    ].sort(),
  );

  // 高危宿主能力 shell：无论显式 false 还是缺省，白名单 allow 均不可越权放行 bash / pwsh
  for (const cfg of [
    { tools: { mode: 'allow', allow: ['bash', 'pwsh'], capabilities: { shell: false } } },
    { tools: { mode: 'allow', allow: ['bash', 'pwsh'] } },
    { tools: { mode: 'deny', capabilities: { shell: false } } },
  ]) {
    for (const name of ['bash', 'pwsh']) {
      const dec = toolPolicyDecision({ settings: cfg, name });
      assert.equal(dec.allowed, false, name + ' 在 shell 未开启时必须拒绝');
      assert.equal(dec.code, 'capability_disabled');
    }
  }
  assert.equal(
    toolPolicyDecision({ settings: { tools: { mode: 'allow', allow: ['bash'], capabilities: { shell: true } } }, name: 'bash' }).allowed,
    true,
    '仅显式 shell=true 且在白名单时才放行 bash',
  );
  assert.equal(
    toolPolicyDecision({ settings: { tools: { mode: 'allow', allow: ['bash'], capabilities: { shell: true } } }, name: 'pwsh' }).allowed,
    false,
    'shell=true 且非空白名单时仍需命中白名单',
  );

  // 未登记的第三方/MCP 及 3 个未归属宿主全局工具默认拒绝
  for (const name of ['mcp__ext__run', 'canvas_state', 'view_canvas', 'working_directory']) {
    const decision = toolPolicyDecision({ settings: {}, name });
    assert.equal(decision.allowed, false, name + ' 默认策略下必须默认拒绝');
    assert.equal(decision.code, 'unclassified_default_deny');
  }
  assert.equal(toolPolicyDecision({ settings: { tools: { mode: 'allow', allow: ['canvas_state'] } }, name: 'canvas_state' }).allowed, true);
  assert.equal(toolPolicyDecision({ settings: { tools: { mode: 'deny' } }, name: 'mcp__ext__run' }).allowed, true);
});

test('工具档位：插件工具全部登记；默认主动集很小，生图/语音/卡片/文件/命令是被动', () => {
  for (const name of PLUGIN_TOOL_NAMES) {
    assert.equal(isClassifiedTier(name), true, '插件工具必须在 TOOL_TIERS 登记: ' + name);
  }
  assert.equal(tierOf('qqbot_send_file', {}), 'active');
  assert.equal(tierOf('memory_save', {}), 'active');
  assert.equal(tierOf('qqbot_enable', {}), 'active', '元工具必须常驻');
  for (const name of ['qqbot_generate_image', 'qqbot_edit_image', 'qqbot_speak', 'qqbot_send_card', 'read', 'write', 'bash', 'job_list']) {
    assert.equal(tierOf(name, {}), 'passive', name + ' 默认被动');
  }
  for (const name of ['apply_patch', 'job_kill', 'canvas_state', 'working_directory']) {
    assert.equal(tierOf(name, {}), 'cold', name + ' 默认冷置');
  }
  // 别名与正名同档
  assert.equal(tierOf('qqbot_send_voice', {}), 'passive');
  assert.equal(tierOf('qqbot_send_image', {}), 'active');
});

test('工具档位可被 Profile 覆盖（工具名优先于分组，支持 cold 与旧分组回落）', () => {
  const byTool = { tools: { tiers: { qqbot_generate_image: 'active', imagegen: 'active' } } };
  assert.equal(tierOf('qqbot_generate_image', byTool), 'active');
  assert.equal(tierOf('qqbot_edit_image', byTool), 'active', '旧分组名 imagegen 可平滑回落到 image_edit');
  const bySplit = { tools: { tiers: { imagegen: 'active', image_edit: 'cold', workspace: 'active', workspace_write: 'cold' } } };
  assert.equal(tierOf('qqbot_generate_image', bySplit), 'active');
  assert.equal(tierOf('qqbot_edit_image', bySplit), 'cold', '显式拆分分组优先于旧分组');
  assert.equal(tierOf('read', bySplit), 'active', '旧分组名 workspace 可平滑回落到 workspace_read');
  assert.equal(tierOf('write', bySplit), 'cold', 'workspace_write 覆盖旧 workspace');
  const byGroupOff = { tools: { tiers: { web: 'passive' } } };
  assert.equal(tierOf('web_search', byGroupOff), 'passive', '分组可以整体降档');
  const bad = { tools: { tiers: { read: 'loud' } } };
  assert.equal(tierOf('read', bad), 'passive', '非法覆盖值被忽略，回落内置档位');
  // 未登记的宿主工具默认按 DEFAULT_TOOL_TIER
  assert.equal(tierOf('some_mcp_tool', {}), 'active');
  assert.equal(isClassifiedTier('some_mcp_tool'), false);
});

test('Web/IDE 宿主专用工具判定（isHostOnlyTool）', () => {
  for (const name of ['canvas_state', 'view_canvas', 'working_directory', 'ask_user', 'present_artifacts', 'todo_write', 'terminal_open', 'team_spawn']) {
    assert.equal(isHostOnlyTool(name), true, name + ' 应识别为 Web/IDE 宿主专用工具');
  }
  for (const name of ['read', 'write', 'web_search', 'generate_image', 'qqbot_send_file', 'mcp__custom__tool']) {
    assert.equal(isHostOnlyTool(name), false, name + ' 不应误判为宿主专用工具');
  }
});

test('激活分组：组内工具与触发词自洽', () => {
  for (const [id, group] of Object.entries(ACTIVATION_GROUPS)) {
    assert.ok(group.label, id + ' 缺少 label');
    assert.ok(Array.isArray(group.tools) && group.tools.length > 0, id + ' 缺少 tools');
    assert.ok(Array.isArray(group.triggers) && group.triggers.length > 0, id + ' 缺少 triggers');
    for (const tool of group.tools) {
      assert.equal(groupOfTool(tool), id, tool + ' 的分组归属应为 ' + id);
    }
  }
  assert.equal(groupOfTool('qqbot_send_voice'), 'voice', '别名按正名归属');
  assert.equal(groupOfTool('qqbot_send_file'), undefined);
});

