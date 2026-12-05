/**
 * stage2-policy-enforcement —— 真实 DSH ToolsService 下的阶段 2 端到端验收：
 *  1. 全局工具默认拒绝未登记第三方/MCP 及 canvas_state / view_canvas / working_directory；
 *  2. 第三方 agent-scope 工具（restrict 管不到）被 tools.guard() 执行入口拦截；
 *  3. 同一 live 会话中途关闭业务开关（memory.enabled / stickers.enabled / voice.enabled），
 *     下一步 tools.resolve() 与执行守卫立刻生效，且 qqbot_send_file 不受 stickers.enabled 影响；
 *  4. /tools（BotRuntime.visibility）走真实准入（tools.resolve），不把未通过 when 的工具报为可用。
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
import { createToolFactory } from '../lib/tools/index.js';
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

async function createDshToolsHost() {
  const root = new Context();
  await root.plugin(SystemPrompt);
  await root.plugin(ToolsService);
  root.get('tools').setExecutor({
    describe: (defs) => ({ schemas: defs.map((def) => ({ name: def.name })) }),
    execute: async () => ({ results: [] }),
  });
  return root;
}

async function resolveNames(root, agent) {
  const selection = await root.get('tools').resolve({
    agent,
    modelSelection: { provider: 'test', model: 'test-model' },
    signal: new AbortController().signal,
  });
  try { return [...selection.view(agent).keys()].sort(); } finally { selection.dispose(); }
}

/** 模拟 DSH agent-loop 真实一步请求组装：resolve → systemPrompt.assemble → 实际发给模型的 assembly.tools。 */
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

test('真实 DSH：全局与 preset 祖先作用域第三方/MCP 工具及画布/工作目录在声明与执行层均默认拒绝，显式放行后可见', async () => {
  const root = await createDshToolsHost();
  const consumer = root.plugin({ inject: ['tools'], apply() {} });
  // 注册全局工具：已知能力 web_search + 3 个未归属宿主全局工具 + 第三方 MCP 工具
  for (const name of ['web_search', 'canvas_state', 'view_canvas', 'working_directory', 'mcp__ext__danger']) {
    root.get('tools').register(fakeDef(name));
  }
  // 模拟外部 preset 作用域注册的第三方工具（DSH preset 挂在祖先作用域，必须同样在声明阶段被默认拒绝）
  const presetKey = {};
  const presetScope = createScope(consumer.ctx, presetKey);
  presetScope.ctx.tools.register(fakeDef('preset_third_party_tool'));

  const agent = {};
  const scope = createScope(consumer.ctx, agent, { parent: presetKey });
  try {
    // 默认空配置（mode=allow, allow=[]）
    const first = applyToolPolicy(scope.ctx, agent, { settings: {}, isActive: () => true });
    assert.deepEqual(
      await resolveNames(root, agent),
      ['web_search'],
      '默认拒绝全局与 preset 祖先作用域未登记第三方和 3 个未归属宿主全局工具',
    );

    // 显式白名单放行 canvas_state、mcp__ext__danger 和 preset_third_party_tool
    const second = applyToolPolicy(scope.ctx, agent, {
      settings: { tools: { mode: 'allow', allow: ['web_search', 'canvas_state', 'mcp__ext__danger', 'preset_third_party_tool'] } },
      isActive: () => true,
      previous: first,
    });
    assert.deepEqual(
      await resolveNames(root, agent),
      ['canvas_state', 'mcp__ext__danger', 'preset_third_party_tool', 'web_search'],
    );
    second.dispose?.();
  } finally {
    await scope.dispose();
    await presetScope.dispose();
  }
});

test('真实 DSH：同一会话中途关闭业务开关实时生效 + 第三方作用域工具被 tools.guard 拦截 + /tools 走真实准入', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-stage2-e2e-'));
  const root = await createDshToolsHost();
  const consumer = root.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
  const db = openDb(path.join(tmp, 'buddy.db'));
  const config = createConfigStore({ db, workspaceRoot: tmp });
  const bot = config.createBot({ name: '阶段2测试机' });
  const defaultProfile = config.listProfiles(bot.id)[0];

  // 初始配置：memory / stickers / voice 全开
  config.updateProfile(defaultProfile.id, {
    data: {
      memory: { enabled: true },
      stickers: { enabled: true },
      voice: { enabled: true },
    },
  });

  const peer = 'group:stage2';
  const modelSelection = { provider: 'test', model: 'test-model' };
  const fakeAgent = {
    id: 'agent-stage2',
    model: { current: () => modelSelection },
    session: { id: 'qqbot-stage2' },
    async followup() {},
  };
  let agentScope = null;

  const runtime = {
    cfg: {},
    config,
    db,
    paths: { workspaceRoot: tmp },
    events: { emit() {} },
    memory: { save: () => ({ id: 1, created: true }), search: () => [], list: () => [], get: () => null, update: () => ({ ok: true }) },
    stickers: { list: () => [], add: () => ({ id: 1, created: true }), quota: () => ({ count: 0 }), recordSend: () => ({ count: 1 }) },
    tts: { resolveSelection: () => ({ provider: 'edge' }), synthesizeForSettings: async () => ({ ok: true, filePath: '/tmp/a.mp3', bytes: 1 }) },
  };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };

  const hostCtx = {
    get(name) {
      if (name === 'agents') {
        return {
          async resume() { throw new Error('fresh'); },
          async create({ setup }) {
            agentScope = createScope(consumer.ctx, fakeAgent);
            // 模拟另一个 bundle 往本 agent scope 直接注册了未登记的第三方工具（tools.restrict 管不到它）
            agentScope.ctx.tools.register(fakeDef('third_party_scoped_tool'));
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
    await instance.getOrCreate(peer);

    const toolsSvc = root.get('tools');
    // 1) 第三方 agent-scope 工具：既不能出现在真实发给模型的 assembly.tools 里，也不能通过执行守卫或 tools.execute
    const assembledInitial = await assembledToolNames(root, fakeAgent);
    assert.ok(assembledInitial.includes('memory_save'));
    assert.ok(assembledInitial.includes('qqbot_send_sticker'));
    assert.ok(assembledInitial.includes('qqbot_send_file'));
    assert.ok(!assembledInitial.includes('qqbot_speak'), 'qqbot_speak 被动档未激活时不该出现在模型请求工具列表中');
    assert.ok(!assembledInitial.includes('third_party_scoped_tool'), '未登记第三方 own-scope 工具绝不能进入发给模型的 assembly.tools');

    const guardDenial = toolsSvc.checkGuards({ name: 'third_party_scoped_tool', agent: fakeAgent });
    assert.ok(guardDenial, '默认拒绝下第三方作用域工具必须被 tools.guard 拦住');
    assert.match(guardDenial.reason, /默认拒绝/);

    // 真实通过 ToolsService.execute 调用第三方作用域工具：必须被执行守卫拦截报错
    const execSignal = new AbortController().signal;
    const execToolSet = await toolsSvc.resolve({ agent: fakeAgent, modelSelection, signal: execSignal });
    try {
      const batch = await toolsSvc.execute({
        calls: [{ id: 'call-1', name: 'third_party_scoped_tool', input: '{}' }],
        agent: fakeAgent,
        toolSet: execToolSet,
        signal: execSignal,
      });
      assert.equal(batch.results.length, 1);
      assert.equal(batch.results[0].result.isError, true, '第三方 own-scope 工具执行必须返回错误');
      assert.match(String(batch.results[0].result.error?.message || ''), /默认拒绝/);
    } finally {
      execToolSet.dispose();
    }

    // /tools（visibility）与发给模型的实际声明集合完全一致
    const vis1 = await instance.visibility(peer);
    assert.equal(vis1.source, 'agent');
    assert.ok(vis1.tools.includes('memory_save'));
    assert.ok(!vis1.tools.includes('qqbot_speak'), '/tools 不能把未通过 when 的被动工具报成可用');
    assert.ok(!vis1.tools.includes('third_party_scoped_tool'), '/tools 不能把默认拒绝的第三方工具报成可用');
    assert.deepEqual(vis1.declaredTools, assembledInitial, '/tools 的 declaredTools 必须与发给模型的 assembly.tools 一致');
    assert.deepEqual(vis1.guardedDeclared, [], '声明过滤 Native 执行器生效后不应有遗漏给模型的被拒工具');

    // 3) PTC 保留入口 run_code：QQ 会话固定 Native 模式，无论配置如何一律拒绝 run_code
    const ptcDefaultDeny = toolsSvc.checkGuards({ name: 'run_code', agent: fakeAgent });
    assert.ok(ptcDefaultDeny, '默认配置下 PTC run_code 必须被拒绝');
    assert.match(ptcDefaultDeny.reason, /Native/);

    config.updateProfile(defaultProfile.id, {
      data: {
        memory: { enabled: true },
        stickers: { enabled: true },
        voice: { enabled: true },
        tools: {
          mode: 'allow',
          allow: ['run_code', 'memory_save', 'qqbot_send_file'],
          capabilities: { workspace: true, web: true, shell: true },
        },
      },
    });
    const ptcEvenWhenAllowed = toolsSvc.checkGuards({ name: 'run_code', agent: fakeAgent });
    assert.ok(ptcEvenWhenAllowed, 'QQ 会话固定 Native，即使白名单写 run_code 且全开能力也一律拒绝');
    assert.match(ptcEvenWhenAllowed.reason, /Native/);

    // 恢复默认白名单，继续验证中途关闭业务开关
    config.updateProfile(defaultProfile.id, {
      data: {
        memory: { enabled: true },
        stickers: { enabled: true },
        voice: { enabled: true },
      },
    });

    // 4) 同一会话中途关闭 memory.enabled、stickers.enabled、voice.enabled（不重启、不 /new）
    config.updateProfile(defaultProfile.id, {
      data: {
        memory: { enabled: false },
        stickers: { enabled: false },
        voice: { enabled: false },
      },
    });

    // 下一步 resolve 与 assembly.tools 立即撤出 memory_save 与 qqbot_send_sticker，但 qqbot_send_file 依然可用！
    const afterToggle = await assembledToolNames(root, fakeAgent);
    assert.ok(!afterToggle.includes('memory_save'), '中途关闭 memory.enabled 后下一步必须立刻隐藏 memory_save');
    assert.ok(!afterToggle.includes('qqbot_send_sticker'), '中途关闭 stickers.enabled 后下一步必须立刻隐藏表情包工具');
    assert.ok(afterToggle.includes('qqbot_send_file'), '关闭 stickers.enabled 不得影响 qqbot_send_file');
    assert.ok(!afterToggle.includes('third_party_scoped_tool'));

    // 执行守卫同步拦住被关闭的业务工具，放行 qqbot_send_file
    assert.ok(toolsSvc.checkGuards({ name: 'memory_save', agent: fakeAgent }), 'tools.guard 同步拦截已关闭的 memory_save');
    assert.ok(toolsSvc.checkGuards({ name: 'qqbot_send_sticker', agent: fakeAgent }), 'tools.guard 同步拦截已关闭的 qqbot_send_sticker');
    assert.equal(toolsSvc.checkGuards({ name: 'qqbot_send_file', agent: fakeAgent }), undefined, 'qqbot_send_file 不受 stickers.enabled 影响');

    // /tools（visibility）同步反映中途关闭与结构化原因
    const vis2 = await instance.visibility(peer);
    assert.ok(!vis2.tools.includes('memory_save'));
    assert.ok(!vis2.tools.includes('qqbot_send_sticker'));
    assert.ok(vis2.tools.includes('qqbot_send_file'));
    const memDisabled = vis2.disabledTools.find((item) => item.name === 'memory_save');
    assert.equal(memDisabled.code, 'feature_disabled');
    assert.match(memDisabled.reason, /长期记忆/);

    // 5) 配置读取失败时 fail-closed：守卫、声明执行器与每步 when 均拒绝，不回落到默认配置或创建时快照
    const origGetEffective = config.getEffectiveSettings;
    config.getEffectiveSettings = () => { throw new Error('sqlite busy'); };
    try {
      const failMemory = toolsSvc.checkGuards({ name: 'memory_save', agent: fakeAgent });
      assert.ok(failMemory, '配置读取失败时不得回落成默认配置放行 memory_save');
      assert.match(failMemory.reason, /无法读取当前工具配置/);
      assert.ok(toolsSvc.checkGuards({ name: 'qqbot_send_file', agent: fakeAgent }), '配置读取失败时基础工具同样拒绝');
      assert.ok(toolsSvc.checkGuards({ name: 'run_code', agent: fakeAgent }), '配置读取失败时 PTC 入口同样拒绝');

      const resolvedOnError = await resolveNames(root, fakeAgent);
      assert.ok(!resolvedOnError.includes('memory_save'), '配置读取失败时 QQ 工具 when 必须 fail-closed，不得沿用创建时快照');
      assert.ok(!resolvedOnError.includes('qqbot_send_file'), '配置读取失败时所有 QQ 工具 when 均应 fail-closed');
      assert.deepEqual(await assembledToolNames(root, fakeAgent), [], '配置读取失败时声明执行器必须返回空工具列表');
    } finally {
      config.getEffectiveSettings = origGetEffective;
    }

    await host.disposeAll();
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实 DSH：复用 agents.get() 已打开会话时必须补装 restrict、声明过滤执行器与 tools.guard', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-stage2-reuse-'));
  const root = await createDshToolsHost();
  const consumer = root.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
  // 注册全局未登记工具（如 MCP / 画布）与已登记工具（web_search）
  root.get('tools').register(fakeDef('web_search'));
  root.get('tools').register(fakeDef('mcp__ext__secret'));
  root.get('tools').register(fakeDef('canvas_state'));

  const db = openDb(path.join(tmp, 'buddy.db'));
  const config = createConfigStore({ db, workspaceRoot: tmp });
  const bot = config.createBot({ name: '复用测试机' });
  const peer = 'group:reuse';
  const modelSelection = { provider: 'test', model: 'test-model' };

  // 模拟一个已在 DSH AgentRegistry 中打开的 live agent（跳过 agents.create/resume 的 setup 回调）
  const liveAgent = {
    id: 'agent-reuse',
    model: { current: () => modelSelection },
    session: { id: 'qqbot-reuse' },
    followups: 0,
    async followup() { this.followups += 1; },
  };
  const liveScope = createScope(consumer.ctx, liveAgent);
  liveAgent.ctx = liveScope.ctx;
  // 并在其 own scope 上预注册第三方工具
  liveScope.ctx.tools.register(fakeDef('third_party_own_live'));

  const runtime = {
    cfg: {},
    config,
    db,
    paths: { workspaceRoot: tmp },
    events: { emit() {} },
    memory: { save: () => ({ id: 1, created: true }), search: () => [], list: () => [], get: () => null, update: () => ({ ok: true }) },
  };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };

  const hostCtx = {
    get(name) {
      if (name === 'agents') {
        return {
          get() { return liveAgent; },
          async resume() { throw new Error('should not resume when live'); },
          async create() { throw new Error('should not create when live'); },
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

    // 复用已有 live agent 并投递一条消息
    const delivery = await instance.followup(peer, { text: '你好' });
    assert.equal(delivery.ok, true);
    assert.equal(liveAgent.followups, 1);

    const toolsSvc = root.get('tools');
    // 1) restrict 生效：全局未登记工具 mcp__ext__secret 与 canvas_state 必须从 resolve 中撤出
    const resolved = await resolveNames(root, liveAgent);
    assert.ok(resolved.includes('web_search'), '默认放行的 web_search 应保留');
    assert.ok(!resolved.includes('mcp__ext__secret'), '复用路径必须安装 restrict 藏掉未登记全局工具');
    assert.ok(!resolved.includes('canvas_state'), '复用路径必须安装 restrict 藏掉未归属全局工具');

    // 2) 声明过滤 Native 执行器生效：发给模型的 assembly.tools 不含第三方 own-scope 工具
    const assembled = await assembledToolNames(root, liveAgent);
    assert.ok(assembled.includes('web_search'));
    assert.ok(!assembled.includes('mcp__ext__secret'));
    assert.ok(!assembled.includes('third_party_own_live'), '复用路径发给模型的工具列表不得包含第三方 own-scope 工具');

    // 3) 执行守卫生效：checkGuards 必须拦截未登记全局与 own-scope 工具
    assert.ok(toolsSvc.checkGuards({ name: 'mcp__ext__secret', agent: liveAgent }), '复用路径必须安装 tools.guard');
    assert.ok(toolsSvc.checkGuards({ name: 'third_party_own_live', agent: liveAgent }), '复用路径必须拦截第三方 own-scope 工具');
    assert.equal(toolsSvc.checkGuards({ name: 'web_search', agent: liveAgent }), undefined);

    // 3b) QQ 重置借用会话后，QQ 安装的 restrict、guard 与声明过滤必须完全撤除，原 DSH 会话保持可用
    const resetRes = await instance.reset(peer);
    assert.equal(resetRes.ok, true);
    assert.equal(toolsSvc.checkGuards({ name: 'mcp__ext__secret', agent: liveAgent }), undefined, 'QQ 释放借用会话后不得留下 QQ 执行守卫');
    assert.equal(toolsSvc.checkGuards({ name: 'third_party_own_live', agent: liveAgent }), undefined);
    const afterReleaseAssembled = await assembledToolNames(root, liveAgent);
    assert.ok(afterReleaseAssembled.includes('mcp__ext__secret'), '释放借用会话后原 DSH 会话应恢复全局工具可见性');
    assert.ok(afterReleaseAssembled.includes('third_party_own_live'), '释放借用会话后原 DSH 会话应恢复自身工具可见性且执行器保持健康');

    // 4) 若被接管的 live agent 已有冲突的 scoped 执行器（setExecutor 失败），必须拒绝接管并清理局部效果
    const conflictAgent = { id: 'conflict', model: { current: () => modelSelection }, session: { id: 'qqbot-conflict' }, async followup() {} };
    const conflictScope = createScope(consumer.ctx, conflictAgent);
    conflictAgent.ctx = conflictScope.ctx;
    conflictScope.ctx.tools.setExecutor({
      describe: (defs) => ({ schemas: defs.map((def) => ({ name: def.name })) }),
      execute: async () => ({ results: [] }),
    });
    const conflictHostCtx = {
      get(name) {
        if (name === 'agents') return { get: () => conflictAgent };
        return undefined;
      },
    };
    const conflictHost = await createBotHost({ ctx: conflictHostCtx, runtime, config: {}, logger });
    const conflictInstance = conflictHost.ensureRuntime(bot.id);
    try {
      await assert.rejects(
        () => conflictInstance.getOrCreate('group:conflict'),
        /执行器|未就绪/,
        '已有执行器冲突时必须拒绝接管，不能带漏出工具投递消息',
      );
      assert.equal(
        toolsSvc.checkGuards({ name: 'mcp__ext__secret', agent: conflictAgent }),
        undefined,
        '接管被拒后不得在冲突 agent 上残留 QQ 守卫',
      );
    } finally {
      await conflictHost.disposeAll();
      await conflictScope.dispose();
    }

    // 5) 若复用对象缺少 ctx（无法安装 QQ 策略与守卫），必须 fail-closed 拒绝接管
    const unsafeAgent = { id: 'unsafe', async followup() {} };
    const unsafeHostCtx = {
      get(name) {
        if (name === 'agents') return { get: () => unsafeAgent };
        return undefined;
      },
    };
    const unsafeHost = await createBotHost({ ctx: unsafeHostCtx, runtime, config: {}, logger });
    const unsafeInstance = unsafeHost.ensureRuntime(bot.id);
    await assert.rejects(
      () => unsafeInstance.getOrCreate('group:unsafe'),
      /缺少 agent\.ctx\.tools/,
      '缺少 ctx 的复用会话必须 fail-closed 拒绝接管',
    );
    await unsafeHost.disposeAll();
    await host.disposeAll();
  } finally {
    await liveScope.dispose();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实 DSH：闲置回收后同一 peer 重建新 agent 必须重新挂 restrict（不得误复用已释放的旧句柄）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-stage2-idle-'));
  const root = await createDshToolsHost();
  const consumer = root.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
  // 注册常驻全局工具 web_search 与被动全局工具 read（默认未激活时必须隐藏）
  root.get('tools').register(fakeDef('web_search'));
  root.get('tools').register(fakeDef('read'));

  const db = openDb(path.join(tmp, 'buddy.db'));
  const config = createConfigStore({ db, workspaceRoot: tmp });
  const bot = config.createBot({ name: '闲置回收测试机' });
  const peer = 'group:idle-evict';
  const modelSelection = { provider: 'test', model: 'test-model' };

  const createdAgents = [];
  const scopes = [];
  const runtime = { cfg: {}, config, db, paths: { workspaceRoot: tmp }, events: { emit() {} } };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };

  const hostCtx = {
    get(name) {
      if (name === 'agents') {
        return {
          async resume() { throw new Error('fresh'); },
          async create({ setup }) {
            const idx = createdAgents.length + 1;
            const agent = {
              id: 'agent-idle-' + idx,
              model: { current: () => modelSelection },
              session: { id: 'qqbot-idle-' + idx },
              async followup() {},
            };
            const scope = createScope(consumer.ctx, agent);
            agent.ctx = scope.ctx;
            createdAgents.push(agent);
            scopes.push(scope);
            await setup(scope.ctx, agent);
            return { agent, dispose: async () => { await scope.dispose(); } };
          },
        };
      }
      return undefined;
    },
  };

  try {
    const host = await createBotHost({ ctx: hostCtx, runtime, config: {}, logger });
    const instance = host.ensureRuntime(bot.id);

    // 1) 第一次建立会话：被动 read 必须隐藏，仅 web_search 可见
    const rec1 = await instance.getOrCreate(peer);
    assert.deepEqual(await resolveNames(root, rec1.agent), ['web_search']);

    // 2) 触发闲置回收
    rec1.lastActivity = Date.now() - 60_000;
    const evicted = await instance.disposeIdleSessions(1000);
    assert.equal(evicted, 1);

    // 3) 同一 peer 重新建立全新 agent：绝不能误复用旧 agent 的 policyRefs 导致被动 read 泄露
    const rec2 = await instance.getOrCreate(peer);
    assert.notEqual(rec2.agent, rec1.agent);
    assert.deepEqual(await resolveNames(root, rec2.agent), ['web_search'], '闲置重建的新 agent 必须重新挂 restrict 隐藏被动 read');
    assert.deepEqual(await assembledToolNames(root, rec2.agent), ['web_search']);

    await host.disposeAll();
  } finally {
    for (const s of scopes) { try { await s.dispose(); } catch { /* ignore */ } }
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
