/**
 * host-tool-mounts —— 阶段 1 回归测试：被动宿主插件唤醒链、半挂载防锁死、索引可见性与接线验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  mountPlan, mountFeatureTools, mountableToolNames,
} from '../lib/host/tool-mounts.js';
import { toolsGuideFor } from '../lib/host/prompt.js';
import { createBotHost } from '../lib/host/agent.js';
import { apply } from '../lib/index.js';
import { openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';

test('mountableToolNames：探测已安装的宿主能力插件（含 jobs 配套工具），过滤未安装包', () => {
  const all = mountableToolNames({
    resolve: (spec) => (spec.includes('tool-fs') || spec.includes('tool-jobs') ? 'file:///fake/' + spec : ''),
  });
  assert.ok(all.has('read'));
  assert.ok(all.has('glob'));
  assert.ok(all.has('job_list'));
  assert.ok(all.has('job_output'));
  assert.ok(!all.has('bash'), '未安装的 bash 包不应出现');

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
  assert.match(guide, /文件读写（workspace）/);
  assert.match(guide, /命令执行（shell）/);
});

test('host.setToolMounter：触发词激活被动 workspace 后，refreshToolPolicy 真实调用 mountTools 补挂插件', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-mounter-'));
  try {
    const db = openDb(path.join(tmp, 'buddy.db'));
    const config = createConfigStore({ db, workspaceRoot: tmp });
    const bot = config.createBot({ name: '测试机' });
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
            async resume() { throw new Error('no existing'); },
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
    // 发送命中 workspace 触发词「文件」的消息
    const res = await instance.followup('group:100', { text: '帮我看看这个文件', recallQuery: '帮我看看这个文件' });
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
