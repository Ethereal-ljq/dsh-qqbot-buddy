/**
 * stage3-granularity-cold —— 阶段 3 端到端验收：
 *  1. workspace 拆分为 workspace_read + workspace_write（默认均关闭），只开 read 时 write/edit/apply_patch 不可见且被拦截；
 *  2. imagegen / image_edit 拆分 + 触发词收紧（"画一张猫"只唤醒 imagegen；日常闲聊"写代码进度不错"不误唤醒）；
 *  3. 三档冷置（cold）：不在活跃集合、不进索引、不被组触发词或按组 qqbot_enable 唤醒，仅显式点名或升档生效；
 *  4. Web/IDE 宿主专用工具在工具发现层直接过滤（list() 默认隐藏，listHiddenHostTools() 收纳，DSH 声明与执行均拦截）；
 *  5. 真实 DSH tools.guard 执行工作区路径围栏（workspace.scope=session 拦截 /etc/hosts 与 ../ 越界）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { ToolsService, defineTool } from '@deepseek-ai/dsh-tools';

import { applyToolPolicy } from '../lib/host/tools.js';
import { createBotHost } from '../lib/host/agent.js';
import { createDiscovery } from '../lib/host/discovery.js';
import { createToolFactory } from '../lib/tools/index.js';
import { matchGroups, setActivation, isToolActive } from '../lib/tools/activation.js';
import { buildToolIndexLines } from '../lib/tools/index-guide.js';
import { openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';

function fakeDef(name) {
  return defineTool({
    name,
    description: name,
    parameters: {},
    execute: () => 'ok:' + name,
    output: { schema: { type: 'string' }, render: () => [] },
  });
}

async function createDshHost() {
  const root = new Context();
  await root.plugin(SystemPrompt);
  await root.plugin(ToolsService);
  root.get('tools').setExecutor({
    describe: (defs) => ({ schemas: defs.map((def) => ({ name: def.name })) }),
    execute: async () => ({ results: [] }),
  });
  return root;
}

async function assembledToolNames(root, agent) {
  const modelSelection = { provider: 'test', model: 'test-model' };
  const signal = new AbortController().signal;
  const toolSet = await root.get('tools').resolve({ agent, modelSelection, signal });
  try {
    const assembly = await root.get('systemPrompt').assemble({
      agent,
      scope: agent,
      modelSelection,
      toolSet,
      signal,
    });
    return assembly.tools.map((item) => item.name).sort();
  } finally {
    toolSet.dispose();
  }
}

test('阶段 3 真实 DSH：workspace_read 与 workspace_write 独立开关 + 触发词收紧 + cold 不随组唤醒', async () => {
  const root = await createDshHost();
  const consumer = root.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
  for (const name of [
    'read', 'glob', 'grep', 'write', 'edit', 'apply_patch',
    'generate_image', 'edit_image', 'generate_images', 'find_inspiration',
    'job_list', 'job_output', 'job_kill', 'web_search',
  ]) {
    root.get('tools').register(fakeDef(name));
  }

  // 1) 触发词收紧验收
  const allCaps = {
    tools: { capabilities: { workspace_read: true, workspace_write: true, imagegen: true, image_edit: true, jobs: true, shell: true } },
  };
  assert.deepEqual(matchGroups('今天写代码进度不错，回头看个文件', allCaps), []);
  assert.deepEqual(matchGroups('画一张猫', allCaps), ['imagegen']);
  assert.deepEqual(matchGroups('把图改图成赛博朋克风格', allCaps), ['image_edit']);

  // 2) 只开 workspace_read（不开放 workspace_write），并开 imagegen + jobs
  const settings = {
    tools: {
      capabilities: {
        workspace_read: true,
        workspace_write: false,
        imagegen: true,
        image_edit: false,
        jobs: true,
        web: true,
      },
    },
  };
  const runtime = {};
  const peer = 'group:s3-split';
  const agent = {};
  const scope = createScope(consumer.ctx, agent);
  try {
    // 默认首轮只暴露 active 工具（web_search），workspace_read / imagegen / jobs 均为 passive，cold 永不默认暴露
    let policy = applyToolPolicy(scope.ctx, agent, {
      settings,
      isActive: (name) => isToolActive({ runtime, peer, name, settings }),
    });
    assert.deepEqual(await assembledToolNames(root, agent), ['web_search']);

    // 模拟唤醒 workspace_read + imagegen + jobs 三组：
    //  - read/glob/grep 可见，write/edit/apply_patch 不可见
    //  - generate_image 可见，edit_image / generate_images(cold) / find_inspiration(cold) 不可见
    //  - job_list / job_output 可见，job_kill(cold) 不可见
    setActivation(runtime, peer, { groups: ['workspace_read', 'imagegen', 'jobs'] });
    policy = applyToolPolicy(scope.ctx, agent, {
      settings,
      previous: policy,
      isActive: (name) => isToolActive({ runtime, peer, name, settings }),
    });
    assert.deepEqual(
      await assembledToolNames(root, agent),
      ['generate_image', 'glob', 'grep', 'job_list', 'job_output', 'read', 'web_search'],
    );

    // 显式点名 cold 工具 job_kill 后可见
    setActivation(runtime, peer, { groups: ['jobs'], tools: ['job_kill'] });
    policy = applyToolPolicy(scope.ctx, agent, {
      settings,
      previous: policy,
      isActive: (name) => isToolActive({ runtime, peer, name, settings }),
    });
    assert.deepEqual(
      await assembledToolNames(root, agent),
      ['job_kill', 'job_list', 'job_output', 'web_search'],
    );
    policy.dispose?.();
  } finally {
    await scope.dispose();
  }

  // 索引也不包含任何 cold 工具
  const indexText = buildToolIndexLines({ settings }).join('\n');
  assert.match(indexText, /工作区只读（workspace_read）/);
  assert.doesNotMatch(indexText, /工作区写入（workspace_write）/);
  assert.doesNotMatch(indexText, /job_kill|apply_patch|generate_images|find_inspiration/);
});

test('阶段 3 工具发现过滤：Web/IDE 宿主专用工具默认隐藏，收纳进 listHiddenHostTools，白名单显式点名时回显', async () => {
  const root = await createDshHost();
  for (const name of [
    'web_search', 'read',
    'canvas_state', 'view_canvas', 'working_directory', 'ask_user', 'todo_write', 'terminal_open',
  ]) {
    root.get('tools').register(fakeDef(name));
  }

  let activeSettings = {};
  const discovery = createDiscovery({
    ctx: root,
    runtime: { config: { getSettingsForProfile: () => activeSettings } },
    logger: { warn() {} },
  });
  const mainList = discovery.list({ profileId: 'p1' }).map((item) => item.name);
  assert.ok(mainList.includes('web_search'));
  assert.ok(mainList.includes('read'));
  for (const hostOnly of ['canvas_state', 'view_canvas', 'working_directory', 'ask_user', 'todo_write', 'terminal_open']) {
    assert.ok(!mainList.includes(hostOnly), hostOnly + ' 应在主发现清单中被默认隐藏');
  }

  const hidden = discovery.listHiddenHostTools({ profileId: 'p1' });
  assert.deepEqual(
    hidden.map((item) => item.name).sort(),
    ['ask_user', 'canvas_state', 'terminal_open', 'todo_write', 'view_canvas', 'working_directory'],
  );

  // 若管理员在 allow 中显式点名 canvas_state，则回显到主列表（不再藏进 hidden）
  activeSettings = { tools: { mode: 'allow', allow: ['canvas_state'] } };
  assert.ok(discovery.list({ profileId: 'p1' }).some((item) => item.name === 'canvas_state'));
  assert.ok(!discovery.listHiddenHostTools({ profileId: 'p1' }).some((item) => item.name === 'canvas_state'));
});

test('阶段 3 真实 DSH tools.guard：工作区路径围栏默认锁在当前会话目录，支持 paths 额外放行', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-stage3-guard-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-stage3-outside-'));
  const allowedExtra = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-stage3-extra-'));
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret', 'utf8');
  fs.writeFileSync(path.join(allowedExtra, 'shared.txt'), 'shared', 'utf8');

  const root = await createDshHost();
  const consumer = root.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
  root.get('tools').register(fakeDef('read'));
  root.get('tools').register(fakeDef('write'));
  root.get('tools').register(fakeDef('canvas_state'));

  const db = openDb(path.join(tmp, 'buddy.db'));
  const config = createConfigStore({ db, workspaceRoot: tmp });
  const bot = config.createBot({ name: '阶段3围栏测试' });
  const profile = config.listProfiles(bot.id)[0];
  config.updateProfile(profile.id, {
    data: {
      tools: {
        capabilities: { workspace_read: true, workspace_write: false },
        tiers: { read: 'active' },
      },
      workspace: { scope: 'session', allowedPaths: [] },
    },
  });

  const peer = 'group:s3-guard';
  const modelSelection = { provider: 'test', model: 'test-model' };
  const fakeAgent = {
    id: 'agent-s3-guard',
    model: { current: () => modelSelection },
    session: { id: 'qqbot-s3-guard' },
    async followup() {},
  };
  let agentScope = null;
  let capturedCwd = '';

  const runtime = {
    cfg: {},
    config,
    db,
    paths: { workspaceRoot: tmp },
    events: { emit() {} },
  };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const hostCtx = {
    get(name) {
      if (name === 'agents') {
        return {
          async resume() { throw new Error('fresh'); },
          async create({ meta, setup }) {
            capturedCwd = meta && meta.cwd ? meta.cwd : '';
            agentScope = createScope(consumer.ctx, fakeAgent);
            await setup(agentScope.ctx, fakeAgent);
            return { agent: fakeAgent, dispose: async () => { await agentScope?.dispose(); } };
          },
        };
      }
      return undefined;
    },
  };

  try {
    const host = await createBotHost({ ctx: hostCtx, runtime, config: {}, logger });
    const toolFactory = createToolFactory({ ctx: hostCtx, runtime, logger });
    host.setToolFactory(toolFactory);
    const instance = host.ensureRuntime(bot.id);
    const record = await instance.getOrCreate(peer);
    const sessionCwd = record.cwd || capturedCwd;
    assert.ok(sessionCwd, '应已解析会话工作目录');

    const toolsSvc = root.get('tools');

    // 1) Web 专用工具 canvas_state 不在声明集合且被守卫拦截
    const names = await assembledToolNames(root, fakeAgent);
    assert.ok(names.includes('read'));
    assert.ok(!names.includes('write'), 'workspace_write=false 时 write 必须隐藏');
    assert.ok(!names.includes('canvas_state'), 'canvas_state 必须隐藏');

    const canvasDenial = toolsSvc.checkGuards({
      agent: fakeAgent,
      name: 'canvas_state',
      arguments: {},
    });
    assert.ok(canvasDenial, 'canvas_state 必须被守卫拒绝');

    // 2) read 访问当前会话目录内文件 → allow (undefined)
    const allowInside = toolsSvc.checkGuards({
      agent: fakeAgent,
      name: 'read',
      arguments: { file_path: path.join(sessionCwd, 'hello.txt') },
    });
    assert.equal(allowInside, undefined, '会话目录内 read 应放行');

    // 3) read 访问会话目录外文件（outsideDir / ../）→ deny（含真实 ToolsService.execute 管线）
    const denyOutside = toolsSvc.checkGuards({
      agent: fakeAgent,
      name: 'read',
      arguments: { file_path: path.join(outsideDir, 'secret.txt') },
    });
    assert.ok(denyOutside, '会话目录外 read 必须被围栏拦截');
    assert.match(denyOutside.reason, /超出允许的工作区范围/);

    const execSignal = new AbortController().signal;
    const execToolSet = await toolsSvc.resolve({ agent: fakeAgent, modelSelection, signal: execSignal });
    try {
      const batch = await toolsSvc.execute({
        calls: [{ id: 'c-out', name: 'read', arguments: JSON.stringify({ file_path: path.join(outsideDir, 'secret.txt') }) }],
        agent: fakeAgent,
        toolSet: execToolSet,
        signal: execSignal,
      });
      assert.equal(batch.results.length, 1);
      assert.equal(batch.results[0].result.isError, true, '真实 execute 管线必须拦截越界 read');
      assert.match(String(batch.results[0].result.error?.message || ''), /超出允许的工作区范围/);
    } finally {
      execToolSet.dispose();
    }

    const denyTraversal = toolsSvc.checkGuards({
      agent: fakeAgent,
      name: 'read',
      arguments: { file_path: '../outside.txt' },
    });
    assert.ok(denyTraversal, '../ 穿越路径必须被围栏拦截');

    // 4) 动态切换配置档 workspace.scope='paths' + allowedPaths=[allowedExtra] → 实时放行 extra，仍拦截 outside
    config.updateProfile(profile.id, {
      data: {
        tools: {
          capabilities: { workspace_read: true, workspace_write: false },
          tiers: { read: 'active' },
        },
        workspace: { scope: 'paths', allowedPaths: [allowedExtra] },
      },
    });
    const allowExtra = toolsSvc.checkGuards({
      agent: fakeAgent,
      name: 'read',
      arguments: { file_path: path.join(allowedExtra, 'shared.txt') },
    });
    assert.equal(allowExtra, undefined, 'allowedPaths 目录内的 read 应放行');

    const stillDenyOutside = toolsSvc.checkGuards({
      agent: fakeAgent,
      name: 'read',
      arguments: { file_path: path.join(outsideDir, 'secret.txt') },
    });
    assert.ok(stillDenyOutside, '不在 allowedPaths 内的路径仍应被拦截');
  } finally {
    if (agentScope) await agentScope.dispose();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(allowedExtra, { recursive: true, force: true });
  }
});
