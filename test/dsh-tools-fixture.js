import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import * as pipeline from '@deepseek-ai/dsh-tools/pipeline';
import { createPolicyRoot, mountPresetGuidance } from '../lib/host/tool-registry.js';
import { applyToolPolicy } from '../lib/host/tools.js';
import { isToolActive } from '../lib/tools/activation.js';

export const modern = typeof pipeline.ToolStep === 'function';

export function installRoot(tools) {
  if (modern) return tools.setRoot(new pipeline.NativeToolRegistry());
  return tools.setExecutor({
    describe: defs => ({ schemas: defs.map(def => ({ name: def.name })) }),
    execute: async () => ({ results: [] }),
  });
}

export async function toolHost(services = {}) {
  const root = new Context();
  if (modern) root.provide('sessionProjections', { register: async () => ({}) });
  await root.plugin(SystemPrompt);
  await root.plugin(Tools);
  assert.ok(root.get('systemPrompt'), 'SystemPrompt 未装配');
  const tools = root.get('tools');
  assert.ok(tools, 'Tools 未装配');
  assert.equal(typeof tools.setRoot === 'function', modern);
  installRoot(tools);
  for (const [name, service] of Object.entries(services)) root.provide(name, service);
  return root;
}

// 独立策略测试只安装实际的准入组件。完整会话测试走 createBotHost。
export function applyPolicy(ctx, agent, { settings, runtime, peer, previous }) {
  if (!modern) return applyToolPolicy(ctx, agent, {
    settings, previous,
    isActive: name => isToolActive({ runtime, peer, name, settings }),
  });
  const current = { runtime, peer, readSettings: () => settings };
  if (previous) {
    previous.ref.current = current;
    return previous;
  }
  const ref = { current };
  const dispose = ctx.tools.setRoot(createPolicyRoot(pipeline.NativeToolRegistry, ref));
  mountPresetGuidance(ctx, agent, ref);
  return { ref, dispose };
}

async function withStep(root, agent, run) {
  const tools = root.get('tools');
  const input = { agent, signal: new AbortController().signal, modelSelection: { provider: 'test', model: 'test-model' } };
  if (modern) return run({ ...input, toolStep: pipeline.ToolStep.capture(tools, agent) });
  const toolSet = await tools.resolve(input);
  try { return await run({ ...input, toolSet }); } finally { toolSet.dispose(); }
}

export function resolveNames(root, agent) {
  return withStep(root, agent, ({ toolStep, toolSet }) => modern
    ? toolStep.declarations.map(tool => tool.name).sort()
    : [...toolSet.view(agent).keys()].sort());
}

export function assemble(root, agent) {
  return withStep(root, agent, step => root.get('systemPrompt').assemble({ ...step, scope: agent }));
}

export async function assembledToolNames(root, agent) {
  return (await assemble(root, agent)).tools.map(item => item.name).sort();
}

export function executeTool(root, agent, name, args = {}) {
  const call = { type: 'tool-call', id: 'call-1', name, arguments: JSON.stringify(args) };
  return withStep(root, agent, step => root.get('tools').execute({ ...step, calls: [call] }));
}

export function registerConditional(tools, agent, definition, when) {
  if (!modern) return tools.register(definition, { when });
  const registry = new pipeline.AgentToolRegistry();
  registry.register(definition);
  tools.include(registry);
  return ready => registry.set(agent, ready ? [definition.name] : []);
}
