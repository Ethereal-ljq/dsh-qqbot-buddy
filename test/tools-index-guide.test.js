/**
 * tools-index-guide —— 按需能力索引 / 用法卡（2026-11-14 渐进披露的静态层）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIVATION_GROUPS, TOOL_USAGE } from '../lib/tools/catalog.js';
import { TOOL_ALIASES } from '../lib/tools/aliases.js';
import {
  buildToolIndexLines, groupLabels, usageLinesForGroups,
} from '../lib/tools/index-guide.js';

const SETTINGS = {
  imagegen: { source: 'native', baseUrl: 'https://img.example/v1', apiKey: 'sk-test', model: 'gpt-image-1' },
  tools: { capabilities: { workspace: true, web: true, shell: true, vision: true, imagegen: true, voice: false } },
};

test('索引：只列能力已开启、且未被装载的组（冷置工具不进索引）', () => {
  const lines = buildToolIndexLines({ settings: SETTINGS });
  const text = lines.join('\n');
  assert.match(text, /生图（imagegen）/);
  assert.match(text, /改图（image_edit）/);
  assert.match(text, /工作区只读（workspace_read）/);
  assert.match(text, /工作区写入（workspace_write）/);
  // 冷置工具不进索引（apply_patch / job_kill）
  assert.doesNotMatch(text, /\b(apply_patch|job_kill)\b/);
  // voice 能力关着 → 不进索引
  assert.doesNotMatch(text, /语音（voice）/);
  // 已装载的组不该再出现
  const loaded = buildToolIndexLines({ settings: SETTINGS, activeNames: ['read', 'glob', 'grep'] });
  assert.ok(!loaded.join('\n').includes('工作区只读（workspace_read）'), '整组都装载后应从索引移除');
  assert.match(loaded.join('\n'), /工作区写入（workspace_write）/, '未装载的写入组仍应保留');
});

test('索引：只列正名，不重复列兼容别名', () => {
  const text = buildToolIndexLines({ settings: SETTINGS }).join('\n');
  for (const alias of Object.keys(TOOL_ALIASES)) {
    assert.ok(!text.includes(alias), '索引不该出现别名 ' + alias);
  }
});

test('索引：本机没装该组工具时不承诺（knownNames 过滤）', () => {
  const text = buildToolIndexLines({
    settings: SETTINGS,
    knownNames: new Set(['read', 'write', 'qqbot_generate_image']),
  }).join('\n');
  assert.match(text, /工作区只读（workspace_read）/);
  assert.match(text, /工作区写入（workspace_write）/);
  assert.match(text, /生图（imagegen）/);
  assert.doesNotMatch(text, /命令执行（shell）/, 'bash/jobs 不在已知清单里就不列');
  assert.doesNotMatch(text, /apply_patch|qqbot_edit_image/, '同组已安装的工具不能带出未安装的名字');
});

test('索引：后台任务按工具白名单展示，不依赖 shell 开关', () => {
  const lines = buildToolIndexLines({
    settings: { tools: { mode: 'allow', allow: ['job_list'], capabilities: { shell: false } } },
    knownNames: new Set(['job_list', 'job_output', 'job_kill', 'bash']),
  });
  assert.deepEqual(lines, ['- 后台任务（jobs）：job_list']);
});

test('用法卡：装载后给出准确签名，未知工具跳过', () => {
  const lines = usageLinesForGroups(['imagegen', 'image_edit']);
  const text = lines.join('\n');
  assert.match(text, /qqbot_generate_image\(prompts\)/);
  assert.match(text, /qqbot_edit_image\(prompt, references\?\)/);
  assert.equal(usageLinesForGroups(['nope']).length, 0);
  // 只列实际可用的工具
  const partial = usageLinesForGroups(['imagegen', 'image_edit'], { names: ['qqbot_generate_image'] }).join('\n');
  assert.match(partial, /qqbot_generate_image/);
  assert.doesNotMatch(partial, /qqbot_edit_image/);
});

test('用法卡覆盖：每个可装载工具都有登记（防止索引承诺了却没有用法）', () => {
  const missing = [];
  for (const group of Object.values(ACTIVATION_GROUPS)) {
    for (const name of group.tools || []) {
      if (TOOL_ALIASES[name] !== undefined) continue;
      if (!TOOL_USAGE[name]) missing.push(name);
    }
  }
  assert.deepEqual(missing, [], '这些工具缺用法卡: ' + missing.join(', '));
});

test('groupLabels：组 id → 中文标签', () => {
  assert.deepEqual(groupLabels(['imagegen', 'image_edit', 'voice', 'nope']), ['生图', '改图', '语音', 'nope']);
});
