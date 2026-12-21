import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
/**
 * host-tool-mounts —— 阶段 1 回归测试：被动宿主插件唤醒链、半挂载防锁死、索引可见性与接线验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScope } from '@deepseek-ai/dsh-scope';
import { defineTool } from '@deepseek-ai/dsh-tools';

import {
  mountPlan, mountFeatureTools, mountableToolNames,
} from '../lib/host/tool-mounts.js';
import { toolsGuideFor } from '../lib/host/prompt.js';
import { toolHost, applyPolicy, assemble, resolveNames, registerConditional, modern } from './dsh-tools-fixture.js';
import { createBotHost } from '../lib/host/agent.js';
import { setActivation } from '../lib/tools/activation.js';
import { apply } from '../lib/index.js';
import { openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { createToolFactory } from '../lib/tools/index.js';

test('mountableToolNames：探测已安装的宿主能力插件（含 jobs 配套工具），过滤未安装包', () => {
  const all = mountableToolNames({
    resolve: (spec) => (spec.includes('tool-fs') || spec.includes('tool-jobs') ? 'file:///fake/' + spec : ''),
  });
  assert.ok(all.has('read'));
  assert.ok(all.has('glob'));
  assert.ok(all.has('job_list'));
  assert.ok(all.has('job_output'));
  assert.ok(!all.has('bash'), '未安装的 bash 包不应出现');

  const noJobsService = mountableToolNames({ resolve: () => 'file:///fake/tool', agentCtx: {} });
  assert.ok(noJobsService.has('bash'));
  assert.ok(!noJobsService.has('job_list'), '存在 jobs 插件但没有宿主服务时不应出现在索引');

  const throwing = mountableToolNames({
    resolve: () => { throw new Error('ERR_MODULE_NOT_FOUND'); },
  });
  assert.equal(throwing.size, 0);
});

test('半挂载防锁死：先激活 vision(read_image) 挂载 dsh-tool-fs 时按纯策略配齐，不锁死 workspace', async () => {
  const settings = { tools: { capabilities: { workspace: true, vision: true } } };
  const calls = [];
  const agentCtx = {
    plugin(ns, config) { calls.push({ moduleName: ns.moduleName, config }); },
  };
  const mounted = new Set();

  // 1) 仅 vision 激活（read_image=active, read/write=inactive）
  const first = await mountFeatureTools({
    agentCtx,
    settings,
    isActive: (name) => name === 'read_image',
    mounted,
    importModule: async (spec) => ({ moduleName: spec }),
  });
  assert.deepEqual(first, ['@deepseek-ai/dsh-tool-fs'], 'vision 激活只触发 dsh-tool-fs，不提前挂 fs-search');
  assert.deepEqual(calls[0].config, {
    read: true, readImage: true, write: true, edit: true, applyPatch: true,
  }, 'dsh-tool-fs 一旦挂载必须按策略配齐 workspace 项，避免后续被 mounted 集合永久锁死');

  // 2) 稍后 workspace 激活：dsh-tool-fs 不重复挂，补挂 dsh-tool-fs-search
  const second = await mountFeatureTools({
    agentCtx,
    settings,
    isActive: (name) => ['read_image', 'read', 'glob', 'grep'].includes(name),
    mounted,
    importModule: async (spec) => ({ moduleName: spec }),
  });
  assert.deepEqual(second, ['@deepseek-ai/dsh-tool-fs-search']);
  assert.equal(calls.length, 2);

  // 3) 反向策略验证：workspace 策略关闭时，vision 激活绝不越权打开 read/write
  const restrictedCalls = [];
  await mountFeatureTools({
    agentCtx: { plugin(ns, config) { restrictedCalls.push({ moduleName: ns.moduleName, config }); } },
    settings: { tools: { capabilities: { workspace: false, vision: true } } },
    isActive: (name) => name === 'read_image',
    mounted: new Set(),
    importModule: async (spec) => ({ moduleName: spec }),
  });
  assert.deepEqual(restrictedCalls[0].config, {
    read: false, readImage: true, write: false, edit: false, applyPatch: false,
  });
});

test('真实 DSH：动态和 preset 继承的 fs 工具都随逐工具激活和策略变化', async () => {
  const root = await toolHost({ fs: {}, workingDirectory: {}, attachments: {} });
  const consumer = root.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
  const nativeFs = await import('@deepseek-ai/dsh-tool-fs');
  for (const inheritPreset of [false, true]) {
    const presetKey = {};
    const preset = inheritPreset ? createScope(root, presetKey) : null;
    const agent = {};
    const scope = createScope(consumer.ctx, agent, preset ? { parent: presetKey } : {});
    let settings = { tools: { mode: 'allow', allow: ['read_image', 'read', 'write', 'edit', 'apply_patch'] } };
    const active = new Set(['read_image']);
    const isActive = (name) => active.has(name);
    const mounted = new Set();
    const mount = () => mountFeatureTools({
      agentCtx: scope.ctx, settings, isActive, mounted,
      isAdmitted: (name) => settings.tools.allow.includes(name) && isActive(name),
    });
    let previous;
    const runtime = {};
    const peer = 'group:fs';
    const restrict = () => {
      setActivation(runtime, peer, { tools: [...active] });
      previous = applyPolicy(scope.ctx, agent, { settings, runtime, peer, previous });
    };
    try {
      if (preset) {
        await preset.ctx.plugin(nativeFs, { applyPatch: true });
      } else {
        assert.deepEqual(await mount(), ['@deepseek-ai/dsh-tool-fs']);
      }
      restrict();
      assert.deepEqual(await resolveNames(root, agent), ['read_image']);
      // 仅激活 read_image 时，未准入的 write 散文段也不得泄漏进系统提示词
      const assembled = await assemble(root, agent);
      const writeSection = (assembled.sections || []).find((section) => section.name === 'tool:write');
      assert.equal(writeSection ? writeSection.text : '', '', 'write 未准入时 tool:write 散文应为空');

      for (const name of ['read', 'write', 'edit', 'apply_patch']) active.add(name);
      if (!preset) assert.deepEqual(await mount(), []);
      restrict();
      assert.deepEqual(await resolveNames(root, agent), ['apply_patch', 'edit', 'read', 'read_image', 'write']);

      assert.ok((await assemble(root, agent)).sections.some(section => section.name === 'tool:write' && section.text),
        'write 准入后必须恢复指导段');

      // 反向验证：关闭 read_image 后，通过 ctx.inject(['attachments']) 注册的 read_image 也必须被隐藏
      active.delete('read_image');
      settings = { tools: { mode: 'allow', allow: ['read_image', 'read'] } };
      restrict();
      assert.deepEqual(await resolveNames(root, agent), ['read']);

      assert.ok(!(await assemble(root, agent)).sections.some(section => section.name === 'tool:write' && section.text),
        '撤权后不得保留 write 指导段');
      active.add('read_image');
      restrict();
      assert.deepEqual(await resolveNames(root, agent), ['read', 'read_image']);
    } finally {
      await scope.dispose();
      await preset?.dispose();
    }
  }
});

test('真实 DSH：jobs 可独立激活，shell 配套挂载仍遵守逐工具策略', async () => {
  const root = await toolHost({
    jobs: { attachController() {}, events: { subscribe() {} } },
    shell: {}, shellEnv: {}, workingDirectory: {},
  });
  const cases = [
    {
      settings: { tools: { mode: 'allow', allow: ['job_list'], capabilities: { shell: false } } },
      active: ['job_list'],
      modules: ['@deepseek-ai/dsh-tool-jobs'],
      admitted: ['job_list'],
    },
    {
      settings: { tools: { mode: 'allow', allow: ['bash'], capabilities: { shell: false } } },
      active: ['bash'],
      modules: [],
      admitted: [],
    },
    {
      settings: { tools: { mode: 'allow', allow: ['bash'], deny: ['job_kill'], capabilities: { shell: true } } },
      active: ['bash'],
      modules: ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-jobs'],
      admitted: ['bash'],
    },
  ];
  const consumer = root.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
  for (const { settings, active, modules, admitted } of cases) {
    const agent = {};
    const scope = createScope(consumer.ctx, agent);
    try {
      if (modern) {
        const runtime = {};
        setActivation(runtime, 'group:jobs', { tools: active });
        applyPolicy(scope.ctx, agent, { settings, runtime, peer: 'group:jobs' });
      }
      assert.deepEqual(await mountFeatureTools({ agentCtx: scope.ctx, settings, isActive: (name) => active.includes(name) }), modules);
      assert.deepEqual(await resolveNames(root, agent), admitted);
    } finally { await scope.dispose(); }
  }
});

test('真实 DSH：qqbot_enable 核验下一步准入，拒绝已注册但当前路由未就绪的工具', async () => {
  const root = await toolHost();
  const consumer = root.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
  const signal = new AbortController().signal;
  const modelSelection = { provider: 'test', model: 'test-model' };
  const agent = { model: { current: () => modelSelection } };
  const scope = createScope(consumer.ctx, agent);
  const peer = 'group:test';
  const settings = { tools: { mode: 'allow', allow: ['read', 'glob'] } };
  const runtime = { sessions: new Map([[peer, { peer, agent }]]) };
  const logger = { info() {}, warn() {} };
  const definition = (name) => defineTool({
    name, description: name, parameters: {}, execute: () => 'ok',
    output: { schema: { type: 'string' }, render: () => [] },
  });
  let globReady = false;
  try {
    scope.ctx.tools.register(definition('read'));
    const setReady = registerConditional(scope.ctx.tools, agent, definition('glob'), context => {
      assert.equal(context.agent, agent);
      assert.equal(context.signal, signal);
      assert.equal(context.modelSelection, modelSelection);
      return globReady;
    });
    await createToolFactory({ logger })({ agentCtx: scope.ctx, agent, runtime, settings, peer });
    const enable = scope.ctx.tools.get('qqbot_enable', agent);
    const rejected = await enable.execute({ tools: ['glob'] }, { agent, signal });
    assert.equal(rejected.ok, false);
    assert.match(rejected.message, /动态装载未生效：glob/);
    globReady = true;
    if (modern) setReady(true);
    const accepted = await enable.execute({ tools: ['glob'] }, { agent, signal });
    assert.equal(accepted.ok, true);
    assert.match(accepted.message, /glob\(/);

    // model.current() 返回空时，应能回退读取 session.requestHeader().config 完成 resolve 核验
    const fallbackAgent = {
      model: { current: () => undefined },
      session: { requestHeader: () => ({ config: { provider: 'fallback', model: 'fallback-model' } }) },
    };
    const fallbackScope = createScope(consumer.ctx, fallbackAgent);
    try {
      const setFallbackReady = registerConditional(fallbackScope.ctx.tools, fallbackAgent, definition('glob'), context => {
        assert.deepEqual(context.modelSelection, { provider: 'fallback', model: 'fallback-model' });
        return true;
      });
      if (modern) setFallbackReady(true);
      const fallbackRuntime = { sessions: new Map([[peer, { peer, agent: fallbackAgent }]]) };
      await createToolFactory({ logger })({ agentCtx: fallbackScope.ctx, agent: fallbackAgent, runtime: fallbackRuntime, settings, peer });
      const fallbackEnable = fallbackScope.ctx.tools.get('qqbot_enable', fallbackAgent);
      const res = await fallbackEnable.execute({ tools: ['glob'] }, { agent: fallbackAgent, signal });
      assert.equal(res.ok, true, 'model.current() 为空时回退 requestHeader().config 仍应核验成功');
    } finally { await fallbackScope.dispose(); }
  } finally { await scope.dispose(); }
});

test('同一个 agent 的并发挂载共用启动结果，失败后清理并允许重试', async () => {
  const fsModule = '@deepseek-ai/dsh-tool-fs';
  let loads = 0;
  let starts = 0;
  let disposals = 0;
  let fail = true;
  const { promise, resolve } = Promise.withResolvers();
  const mounted = new Set();
  const options = {
    settings: { tools: { mode: 'allow', allow: ['read'] } },
    mounted,
    importModule() { ++loads; return promise; },
    agentCtx: {
      plugin() {
        ++starts;
        return {
          then(onFulfilled, onRejected) {
            return (fail ? Promise.reject(new Error('startup failed')) : Promise.resolve()).then(onFulfilled, onRejected);
          },
          async dispose() { ++disposals; },
        };
      },
    },
  };
  const first = mountFeatureTools(options);
  const second = mountFeatureTools(options);
  resolve({});
  assert.deepEqual(await Promise.all([first, second]), [[], []]);
  assert.equal(loads, 1);
  assert.equal(starts, 1);
  assert.equal(disposals, 1);
  assert.ok(!mounted.has(fsModule));

  fail = false;
  assert.deepEqual(await Promise.all([mountFeatureTools(options), mountFeatureTools(options)]), [[fsModule], []]);
  assert.equal(loads, 2);
  assert.equal(starts, 2);
  assert.ok(mounted.has(fsModule));
  assert.deepEqual(await mountFeatureTools(options), []);
  assert.equal(starts, 2);
});

test('toolsGuideFor：被动宿主插件挂载前不在 view.knownNames，合并 mountableNames 后仍能出现在【按需能力】索引', () => {
  const agentCtx = {
    tools: {
      view: () => ({
        visible: new Map([['qqbot_send_file', { name: 'qqbot_send_file', description: '发文件' }]]),
        // 模拟 preset 未挂载 fs/bash，所以 view.knownNames 里没有 read/bash
        knownNames: new Set(['qqbot_send_file', 'qqbot_enable']),
        restrictableNames: new Set(),
      }),
    },
  };
  const guide = toolsGuideFor(agentCtx, { id: 'a' }, {
    settings: { tools: { capabilities: { workspace: true, shell: true } } },
    isActive: (name) => name === 'qqbot_send_file' || name === 'qqbot_enable',
    mountableNames: new Set(['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'pwsh']),
  });
  assert.match(guide, /【按需能力】/);
  assert.match(guide, /工作区只读（workspace_read）/);
  assert.match(guide, /工作区写入（workspace_write）/);
  assert.match(guide, /命令执行（shell）/);
});

test('host.setToolMounter：触发词激活被动 workspace 后，refreshToolPolicy 真实调用 mountTools 补挂插件', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-mounter-'));
  try {
    const db = openDb(path.join(tmp, 'buddy.db'));
    const config = createConfigStore({ db, workspaceRoot: tmp });
    const bot = config.createBot({ name: '测试机' });
    const defaultProfile = config.listProfiles(bot.id)[0];
    // 阶段 3 工作区能力默认关，本用例显式开启 workspace_read 验证触发词动态挂载
    config.updateProfile(defaultProfile.id, {
      data: { tools: { capabilities: { workspace_read: true } } },
    });
    const runtime = {
      config, db, paths: { workspaceRoot: tmp }, events: { emit() {} },
    };
    const fakeAgent = { id: 'agent-1', session: { id: 'qqbot-test' }, async followup() {} };
    const fakeAgentCtx = {
      pluginCalls: [],
      plugin(ns, cfg) { this.pluginCalls.push({ ns, cfg }); },
      tools: {
        view: () => ({ visible: new Map(), knownNames: new Set(), restrictableNames: new Set() }),
        restrict: () => () => {},
      },
      systemPrompt: {
        section: () => () => {},
        context: () => () => {},
        variable: () => () => {},
        suppressRuntimeContext: () => () => {},
      },
      get(name) { return name === 'systemPrompt' ? this.systemPrompt : undefined; },
    };
    const hostCtx = {
      get(name) {
        if (name === 'agents') {
          return {
            async resume({ resumeSessionId }) { throw new SessionPersistenceNotFoundError(resumeSessionId); },
            async create({ setup }) {
              await setup(fakeAgentCtx, fakeAgent);
              return { agent: fakeAgent, dispose: async () => {} };
            },
          };
        }
        return undefined;
      },
    };
    const host = await createBotHost({
      ctx: hostCtx, runtime, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    const mountLog = [];
    host.setToolMounter(async (args) => {
      const plan = mountPlan(args.settings, { isAllowed: args.isAllowed, isActive: args.isActive });
      const added = [];
      for (const item of plan) {
        if (args.mounted.has(item.moduleName)) continue;
        args.mounted.add(item.moduleName);
        added.push(item.moduleName);
        mountLog.push(item);
      }
      return added;
    });

    const instance = host.ensureRuntime(bot.id);
    // 发送命中 workspace_read 精准触发词「看文件」的消息
    const res = await instance.followup('group:100', { text: '帮我看文件 README.md', recallQuery: '帮我看文件 README.md' });
    assert.equal(res.ok, true);
    const names = mountLog.map((item) => item.moduleName);
    assert.ok(names.includes('@deepseek-ai/dsh-tool-fs'), '触发词命中后必须通过 host.mountTools 补挂 fs');
    assert.ok(names.includes('@deepseek-ai/dsh-tool-fs-search'), '触发词命中后必须补挂 fs-search');

    await host.disposeAll();
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lib/index apply() 必须将动态挂载器注入到 runtime.host.mountTools', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-apply-mounter-'));
  try {
    const ctx = {
      get: () => undefined,
      effect: () => () => {},
    };
    await apply(ctx, {
      dataDir: tmp, workspaceRoot: tmp, autoStart: false, console: { enabled: false }, debug: false,
    });
    const runtime = (await import('../lib/index.js')).getRuntime();
    assert.equal(typeof runtime.host.mountTools, 'function', 'runtime.host.mountTools 必须已装配，否则被动宿主插件永远无法补挂');
    await runtime.host.disposeAll();
    runtime.db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('已加载会话中途放开多工具宿主模块（如 dsh-tool-fs 的 write）：卸载旧 fiber 并按新配置热重载', async () => {
  const calls = [];
  let disposed = 0;
  const agentCtx = {
    plugin(ns, config) {
      calls.push({ moduleName: ns.moduleName, config });
      return { dispose() { disposed++; } };
    },
  };
  const mounted = new Set();
  const readOnlySettings = { tools: { capabilities: { workspace_read: true, workspace_write: false, vision: true } } };
  const first = await mountFeatureTools({
    agentCtx, settings: readOnlySettings, isActive: (n) => n === 'read' || n === 'read_image', mounted,
    importModule: async (spec) => ({ moduleName: spec }),
  });
  assert.deepEqual(first, ['@deepseek-ai/dsh-tool-fs']);
  assert.equal(calls[0].config.read, true);
  assert.equal(calls[0].config.write, false);
  assert.equal(disposed, 0);

  // 配置未变：不重复挂载
  const same = await mountFeatureTools({
    agentCtx, settings: readOnlySettings, isActive: (n) => n === 'read' || n === 'read_image', mounted,
    importModule: async (spec) => ({ moduleName: spec }),
  });
  assert.deepEqual(same, []);
  assert.equal(calls.length, 1);

  // 中途开启 workspace_write：自动释放旧 fiber 并按新配置重载
  const readWriteSettings = { tools: { capabilities: { workspace_read: true, workspace_write: true, vision: true } } };
  const updated = await mountFeatureTools({
    agentCtx, settings: readWriteSettings, isActive: (n) => ['read', 'read_image', 'write'].includes(n), mounted,
    importModule: async (spec) => ({ moduleName: spec }),
  });
  assert.deepEqual(updated, ['@deepseek-ai/dsh-tool-fs']);
  assert.equal(disposed, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].config.write, true);
  assert.equal(calls[1].config.edit, true);
});
