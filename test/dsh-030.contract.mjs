// Run beside a copy of lib/ with DSH 0.3 node_modules, without loading the repository's 0.2 peers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import { createSkillProvider } from './lib/host/skills.js';
import { openDb } from './lib/core/db.js';
import { createConfigStore } from './lib/core/config/store.js';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc';
import { createScope } from '@deepseek-ai/dsh-scope';
import Tools from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry, NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { createBotHost } from './lib/host/agent.js';
import { mountFeatureTools } from './lib/host/tool-mounts.js';
import { createToolFactory } from './lib/tools/index.js';
import { createReplyRoutes } from './lib/core/reply-routes.js';
import { createImageRequests } from './lib/qq/image-requests.js';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';

const ctx = new Context();
ctx.provide('sessionProjections', { register: async () => ({}) });
await ctx.plugin(SystemPrompt);
await ctx.plugin(Tools);
ctx.provide('fs', {});
ctx.provide('attachments', { async saveImage() { return { id: 'fixture' }; } });
let directory;
ctx.provide('workingDirectory', { get: () => directory, host: () => undefined, async ensure() { return directory; } });
await ctx.plugin(SkillRegistry);
await ctx.plugin(await import('@deepseek-ai/dsh-working-directory-context'));
ctx.get('systemPrompt').context({ name: 'fixture:optional', order: 210, text: () => 'optional' });
const consumer = ctx.plugin({ inject: ['tools', 'systemPrompt'], apply() {} });
ctx.get('tools').setRoot(new NativeToolRegistry());
const effects = [];
const tool = name => ({
  name, description: name, parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'string' }, render: value => value },
  execute: async () => { effects.push(name); return 'ok'; },
});
ctx.get('tools').register(tool('shared'));
const bots = ['a', 'b'].map(id => ({ id, enabled: true }));
const logger = {
  info() {}, debug() {}, child: () => logger,
  warn(message) {
    if (!/one-shot LLM 不可用|TTS 引擎不可用|sticker store 不可用|config unavailable/.test(message)) console.warn(message);
  },
};
const config = { listBots: () => bots, getBot: id => bots.find(bot => bot.id === id) };
const pluginCalls = [];
const runtime = {
  paths: { workspaceRoot: process.cwd() }, config, logger,
  kb: { search() {}, ingest({ botId }) { pluginCalls.push('knowledge:' + botId); return { docId: 1, chunks: 1 }; } },
  oneShot: { async generate() { pluginCalls.push('vision'); return { ok: true, text: 'fixture' }; } },
};
const host = await createBotHost({ ctx, runtime, config: {}, logger });
host.setToolFactory(createToolFactory({ ctx, runtime, logger }));
const peer = 'group:same';
const pluginNames = ['knowledge_save', 'qqbot_describe_image', 'qqbot_send_card'];
async function setup(id, suppressRuntimeContext = true) {
  const bot = host.ensureRuntime(id);
  const agent = { id };
  const scope = createScope(consumer.ctx, agent);
  const tools = scope.ctx.tools;
  const settings = { tools: { allow: ['shared', 'later', ...pluginNames], tiers: { shared: 'active', later: 'cold' } } };
  bot.settingsFor = () => settings;
  settings.persona = { suppressRuntimeContext };
  tools.register(tool('later'));
  tools.register(tool('unlisted'));
  bot.sessions.set(peer, { agent, peer });
  const policy = await bot.installSessionPolicy(scope.ctx, agent, bot.buildPromptState(peer, settings), { skipPreset: true, reuseLive: true });
  assert.ok(policy.guardOk && policy.executorOk && policy.restrictOk, 'policy installation failed');
  const capture = () => ToolStep.capture(tools, agent);
  const names = async () => {
    const assembly = await ctx.get('systemPrompt').assemble({ agent, scope: agent, toolStep: capture() });
    return assembly.tools.map(t => t.name).sort();
  };
  const call = (name, toolStep = capture(), args = {}) => tools.execute({
    agent, toolStep, signal: new AbortController().signal,
    calls: [{ type: 'tool-call', name, id: 'test', arguments: JSON.stringify(args) }],
  });
  return { scope, bot, agent, tools, settings, policy, capture, names, call };
}
const a = await setup('a');
const b = await setup('b', false);
directory = b.bot.cwd;
for (const item of [a, b]) {
  const { contexts } = await ctx.get('systemPrompt').assemble({
    agent: item.agent, scope: item.agent, toolStep: item.capture(),
  });
  assert.equal(contexts.some(c => c.name === 'fixture:optional'), item === b);
  assert.ok(contexts.some(c => c.name === 'working-directory:current' && c.text.includes(directory)));
  assert.ok(contexts.some(c => c.name === 'qqbot:env' && c.text));
}
assert.deepEqual(await a.names(), ['qqbot_enable', 'shared']);
// 同一群的两个机器人拥有各自的配置和投递目标。真实插件工具只调用内存服务。
const image = fileURLToPath(new URL('./fixture.png', import.meta.url));
const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
writeFileSync(image, png);
const inputs = [{ title: 'note', content: 'fixture' }, { image: '1' },
  { title: 'card', description: 'fixture', url: 'https://example.invalid/' }];
for (const item of [a, b]) {
  for (const name of pluginNames) item.settings.tools.tiers[name] = 'active';
  const record = item.bot.sessions.get(peer);
  record.replyRoutes = createReplyRoutes();
  record.replyTarget = { scope: 'group', targetId: 'same', msgId: item.bot.id };
  item.bot.transport = { messageSender: { async sendCard(target) {
    pluginCalls.push('card:' + item.bot.id + ':' + target.msgId);
    return { ok: true, mode: 'card' };
  } } };
}
b.settings.tools.deny = pluginNames;
assert.deepEqual(await a.names(), [...pluginNames, 'qqbot_enable', 'shared'].sort());
assert.deepEqual(await b.names(), ['qqbot_enable', 'shared']);
const allowedStep = a.capture();
const routes = a.bot.sessions.get(peer).replyRoutes;
assert.match((await a.call('qqbot_send_card', allowedStep, inputs[2])).results[0].result.error.message, /QQ 入站/);
const missingId = await a.tools.execute({
  agent: a.agent, toolStep: allowedStep, signal: new AbortController().signal,
  calls: [{ type: 'tool-call', name: 'qqbot_send_card', arguments: JSON.stringify(inputs[2]) }],
});
assert.match(missingId.results[0].result.error.message, /QQ 入站/);
assert.equal(missingId.results[0].result.error.info?.code, 'BUDDY_QQ_TARGET');
// alpha.3 的识图工具只接受已认领回合的素材编号。真实文件由网关侧绑定。
const referenceFiles = [{ path: image, sha256: createHash('sha256').update(png).digest('hex') }];
const imageRequests = createImageRequests({
  botRuntime: { id: a.bot.id, sessions: a.bot.sessions, readEpoch: () => 0, readSettingsFor: () => a.settings },
  runtime: { config: { getBot: () => ({ appId: 'fixture' }), resolveProfile: () => ({ profile: { id: 'shared' } }) } },
  appId: 'fixture', mediaDir: process.cwd(),
});
a.bot.transport.imageRequests = imageRequests;
imageRequests.bindImageInput({ peer, senderId: 'sender', agent: a.agent, msgId: a.bot.id, files: referenceFiles });
assert.ok((await a.call('qqbot_describe_image', allowedStep, inputs[1])).results[0].result.isError);
routes.register('input', a.bot.sessions.get(peer).replyTarget, null, { senderId: 'sender', referenceFiles });
routes.start(1);
routes.claim({ id: 'input', source: { kind: 'user' } });
assert.ok((await a.call('qqbot_describe_image', allowedStep, { image })).results[0].result.isError);
for (const [index, name] of pluginNames.entries()) {
  const result = (await a.call(name, allowedStep, inputs[index])).results[0].result;
  assert.ok(!result.isError, result.error?.message);
  assert.equal((await b.call(name, b.capture(), inputs[index])).results[0].result.error.info.code, 'UNKNOWN_TOOL');
}
a.settings.tools.deny = pluginNames;
for (const [index, name] of pluginNames.entries()) {
  assert.equal((await a.call(name, allowedStep, inputs[index])).results[0].result.error.info.code, 'UNKNOWN_TOOL');
}
assert.deepEqual(pluginCalls, ['knowledge:a', 'vision', 'card:a:a']);
routes.end(1);
imageRequests.stop();
for (const item of [a, b]) {
  item.settings.tools.allow = ['shared', 'later'];
  item.settings.tools.deny = [];
  item.bot.transport = null;
}
const before = a.capture();
const enabled = await a.tools.get('qqbot_enable', a.agent).execute({ tools: ['later'] }, { agent: a.agent });
assert.equal(enabled.ok, true, enabled.message);
assert.deepEqual(await a.names(), ['later', 'qqbot_enable', 'shared']);
assert.deepEqual(await b.names(), ['qqbot_enable', 'shared']);
await a.call('later', before);
await b.call('later');
await a.call('unlisted');
assert.deepEqual(effects, []);
const active = a.capture();
await a.call('later', active);
assert.deepEqual(effects, ['later']);
a.settings.tools.deny = ['later'];
await a.call('later', active);
assert.deepEqual(effects, ['later']);
assert.deepEqual(await a.names(), ['qqbot_enable', 'shared']);
assert.deepEqual((await a.bot.visibility(peer)).tools, ['qqbot_enable', 'shared']);
a.bot.settingsFor = () => { throw new Error('config unavailable'); };
assert.deepEqual(await a.names(), []);
await a.policy.releaseBorrowed();
assert.deepEqual(await a.names(), ['later', 'shared', 'unlisted']);
assert.deepEqual(await b.names(), ['qqbot_enable', 'shared']);
// Web provider 按 Agent 发布工具。下线、同名替换、移除 include 后均拒绝旧步骤。
const provider = new AgentToolRegistry();
const detach = ctx.get('tools').include(provider);
const removeV1 = provider.register(tool('web_search'));
b.settings.tools.allow.push('web_search');
assert.equal(b.tools.get('web_search', b.agent), undefined);
provider.set(b.agent, ['web_search']);
assert.ok((await b.names()).includes('web_search'));
assert.ok(!(await a.names()).includes('web_search'));
const v1 = b.capture();
const rejectOldStep = async step => {
  const batch = await b.call('web_search', step);
  assert.equal(batch.results[0].result.error?.info?.code, 'UNKNOWN_TOOL');
};
provider.set(b.agent, []);
assert.equal(b.tools.get('web_search', b.agent), undefined);
assert.ok(!(await b.names()).includes('web_search'));
await rejectOldStep(v1);
removeV1();
provider.register(tool('web_search'));
provider.set(b.agent, ['web_search']);
await rejectOldStep(v1);
assert.deepEqual(effects, ['later']);
const v2 = b.capture();
await b.call('web_search', v2);
assert.deepEqual(effects, ['later', 'web_search']);
detach();
await rejectOldStep(v2);
assert.deepEqual(effects, ['later', 'web_search']);
assert.ok(!(await b.names()).includes('web_search'));

// 使用真实宿主插件和内存服务。不得连接外部主机、写入定时任务或投递真实消息。
const originalTools = b.settings.tools;
const run = async (name, args, step) => (await b.call(name, step, args)).results[0].result;
// 执行主机可能由参数、前缀或会话选择器指定。使用宿主解析后的 host，禁止真实连接。
const hostCalls = [];
const remote = { id: 'fixture' };
const unmountHost = [
  ...['list_host', 'change_host'].map(name => b.tools.register({ ...tool(name),
    execute: async () => { hostCalls.push(name); return 'ok'; } })),
  b.tools.register({ ...tool('fixture_read'), host: 'bound', resolveHost: () => remote,
    execute: async () => { hostCalls.push('remote'); return 'ok'; } }),
];
b.settings.tools = { mode: 'deny' };
await run('list_host', {});
await run('change_host', { host: 'fixture' });
assert.match((await run('fixture_read', {})).error.message, /未授权/);
assert.deepEqual(hostCalls, []);
b.settings.tools = { allow: ['list_host', 'change_host', 'fixture_read'] };
await run('list_host', {});
await run('change_host', { host: 'fixture' });
const outside = await run('fixture_read', {});
assert.match(outside.error.message, /工作区范围/);
assert.equal(outside.error.info?.code, 'BUDDY_WORKSPACE');
b.settings.workspace = { scope: 'unrestricted' };
await run('fixture_read', {});
b.settings.tools.deny = ['change_host'];
assert.match((await run('fixture_read', {})).error.message, /未授权/);
assert.deepEqual(hostCalls, ['list_host', 'change_host', 'remote']);
delete b.settings.workspace;
for (const dispose of unmountHost) dispose();
const observed = [];
let route = 'search';
Object.assign(b.agent, {
  options: {}, model: { current: () => ({ provider: route }) },
  session: { id: b.agent.id, header: {}, requestHeader: () => ({}), requestContext: () => ({ provider: route }) },
});
ctx.provide('agents', { list: () => [b.agent], get: id => id === b.agent.id ? b.agent : undefined });
// 用同一个 Agent 和真实 RC 目录缓存验证白名单热更新。
{
  const db = openDb(':memory:');
  const home = process.cwd();
  const provider = createSkillProvider({ workspaceRoot: home, dshHome: home, agentsHome: home + '/empty' });
  mkdirSync('skills');
  for (const name of ['alpha', 'beta']) {
    writeFileSync('skills/' + name + '.md', '---\nname: ' + name + '\ndescription: fixture\n---\nbody-' + name);
  }
  const registry = ctx.get('skills');
  const unregister = registry.registerProvider(control => {
    runtime.invalidateSkills = control.invalidate;
    return provider;
  });
  const store = createConfigStore({ db, workspaceRoot: home, onProfileChange: runtime.invalidateSkills });
  const bot = store.createBot({ name: 'fixture' });
  config.getEffectiveSettings = () => store.getEffectiveSettings(bot.id, peer);
  const skillPlugin = ctx.plugin(await import('@deepseek-ai/dsh-tool-skill'));
  await skillPlugin;
  const lookup = { scope: b.agent, cwd: directory };
  const select = name => {
    store.patchSettings(bot.id, { tools: { allow: ['skill'], skills: [name] } });
    b.settings.tools = config.getEffectiveSettings().tools;
  };
  select('alpha');
  const step = b.capture();
  assert.ok((await b.names()).includes('skill'));
  assert.deepEqual((await registry.list(lookup)).map(s => s.name), ['alpha']);
  assert.equal((await run('skill', { name: 'alpha' }, step)).isError, false);
  select('beta');
  assert.ok((await run('skill', { name: 'alpha' }, step)).isError, '撤权后旧步骤仍能加载技能');
  assert.deepEqual((await registry.list(lookup)).map(s => s.name), ['beta']);
  const vis = await b.bot.visibility(peer);
  assert.deepEqual(vis.tools, await b.names());
  assert.deepEqual(vis.skills.map(s => s.name), ['beta']);
  assert.ok(!(await run('skill', { name: 'beta' })).isError);
  assert.equal(await registry.get('alpha', lookup), undefined);
  assert.equal((await registry.list({ cwd: directory })).length, 2);
  const alternate = store.createProfile(bot.id, { data: { tools: { allow: ['skill'], skills: ['alpha'] } } });
  const binding = store.upsertBinding(bot.id, 'qq:' + peer, alternate.id);
  assert.deepEqual((await registry.list(lookup)).map(s => s.name), ['alpha']);
  store.deleteBinding(binding.id);
  assert.deepEqual((await registry.list(lookup)).map(s => s.name), ['beta']);
  b.settings.tools.deny = ['skill'];
  assert.ok(!(await b.names()).includes('skill'));
  assert.deepEqual((await b.bot.visibility(peer)).skills, []);
  await skillPlugin.dispose();
  unregister();
  delete config.getEffectiveSettings;
  db.close();
}
ctx.provide('workspaceRegistry', { archivedSessionIds: [] });
ctx.provide('sessionController', {
  async resolveAgent(id) {
    observed.push(['resolve', id]);
    return { agent: { steer: msg => observed.push(['steer', msg.source.kind]) } };
  },
});
ctx.provide('schedule', {
  deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }),
  async create({ target }) { observed.push(['create', target]); throw new Error('fixture stop'); },
  async list() { observed.push('list'); },
  async view() { observed.push('view'); },
  async edit() { observed.push('edit'); },
});
const sessionPlugin = ctx.plugin(await import('@deepseek-ai/dsh-tool-session-control'));
const schedulePlugin = ctx.plugin(await import('@deepseek-ai/dsh-tool-schedule'));
const docsPlugin = ctx.plugin(await import('@deepseek-ai/dsh-tool-document'));
await Promise.all([sessionPlugin, schedulePlugin, docsPlugin]);
const send = 'session_send_message';
const forward = { session_id: 'selected', message: 'fixture' };
b.settings.tools = { mode: 'deny', sessionTargets: ['selected'] };
assert.ok(!(await b.names()).includes(send));
assert.ok(b.tools.checkGuards({ agent: b.agent, name: send, arguments: forward }));
await run(send, forward);
b.settings.tools = { mode: 'allow', allow: [send], sessionTargets: ['selected'] };
assert.ok((await b.names()).includes(send));
const sendStep = b.capture();
assert.match((await run(send, { ...forward, session_id: 'other' })).error.message, /未获转发授权/);
assert.deepEqual(observed, []);
assert.ok(!(await run(send, forward, sendStep)).isError);
b.settings.tools.sessionTargets = ['other'];
assert.match((await run(send, forward, sendStep)).error.message, /未获转发授权/);
b.settings.tools.sessionTargets = [];
assert.ok(!(await b.names()).includes(send));
await run(send, forward, sendStep);
assert.deepEqual(observed.splice(0), [['resolve', 'selected'], ['steer', 'agent-message']]);

const globalTasks = ['schedule_list', 'schedule_view', 'schedule_edit'];
b.settings.tools = { mode: 'allow', allow: ['schedule_create', ...globalTasks] };
assert.deepEqual(await b.names(), ['qqbot_enable', 'schedule_create']);
for (const name of globalTasks) {
  assert.equal((await run(name, { id: 'foreign' })).error.info.code, 'UNKNOWN_TOOL');
}
const task = { title: 'fixture', prompt: 'fixture', rrule: 'DTSTART:20300101T010000Z\nRRULE:FREQ=DAILY;COUNT=1' };
for (const target of ['new', 'new_once']) {
  assert.match((await run('schedule_create', { ...task, target })).error.message, /当前会话/);
}
await run('schedule_create', { ...task, target: 'this_session' });
assert.deepEqual(observed.splice(0), [['create', { kind: 'session', sessionId: b.agent.id }]]);
b.settings.tools.deny = ['schedule_create'];
const withdrawn = await ctx.get('systemPrompt').assemble({ agent: b.agent, scope: b.agent, toolStep: b.capture() });
assert.ok(!withdrawn.sections.some(s => s.name === 'tool:schedule' && s.text), '撤权后残留调度提示');

const documents = ['document_render', 'document_convert', 'document_recalculate'];
b.settings.tools = { mode: 'allow', allow: documents };
ctx.emit('tools/result', { agent: b.agent, name: 'skill', arguments: { name: 'office' } }, { isError: false });
assert.deepEqual(await b.names(), [...documents, 'qqbot_enable'].sort());
for (const name of documents) {
  const args = { input: '../other/file.xlsx', ...(name === 'document_render' ? {} : { format: 'xlsx' }) };
  assert.match((await run(name, args)).error.message, /工作区范围/);
  assert.equal(b.tools.checkGuards({ agent: b.agent, name, arguments: { input: 'local.xlsx' } }), undefined);
  directory = process.cwd();
  assert.match((await run(name, { ...args, input: 'local.xlsx' })).error.message, /工作区范围/);
  directory = b.bot.cwd;
}
await Promise.all([sessionPlugin.dispose(), schedulePlugin.dispose(), docsPlugin.dispose()]);
// DSH 官方 Web 插件按路由分别发布搜索和抓取。提供方只记录调用，不访问网络。
const delayed = Promise.withResolvers();
ctx.provide('web', {
  searchReady: async provider => provider === 'slow' ? delayed.promise : ['both', 'search'].includes(provider),
  fetchReady: async provider => ['both', 'fetch'].includes(provider),
  async search({ query }) { observed.push(['search', query]); return { sources: [], truncated: false }; },
  async fetch({ url }) {
    observed.push(['fetch', url]);
    return { url, statusCode: 200, body: { kind: 'text', content: 'fixture' }, truncated: false };
  },
});
const settle = () => new Promise(resolve => setImmediate(resolve));
const switchRoute = async provider => {
  route = provider;
  ctx.emit('session/event', b.agent.session, { type: 'model/selection' });
  await settle();
};
const checkWeb = async expected => {
  const assembly = await ctx.get('systemPrompt').assemble({ agent: b.agent, scope: b.agent, toolStep: b.capture() });
  const visible = assembly.tools.map(t => t.name).filter(n => n.startsWith('web_')).sort();
  assert.deepEqual(visible, expected);
  assert.deepEqual((await b.bot.visibility(peer)).tools, assembly.tools.map(t => t.name).sort());
  const guide = assembly.variables.qqbot_guide || '';
  for (const name of ['web_search', 'web_fetch']) {
    assert.equal(guide.includes(name), expected.includes(name), 'QQ 指引与实际声明不一致：' + name);
  }
  const sections = assembly.sections.filter(s => s.name.startsWith('tool:web_') && s.text);
  assert.deepEqual(sections.map(s => s.name.slice(5)).sort(), expected, 'Web 指导段须与声明同步');
  if (!expected.includes('web_fetch')) assert.ok(sections.every(s => !s.text.includes('web_fetch')));
};
b.settings.tools = { mode: 'allow', allow: ['web_search', 'web_fetch'] };
const webPlugin = ctx.plugin(await import('@deepseek-ai/dsh-tool-web'));
await webPlugin;
await settle();
await checkWeb(['web_search']);
const searchStep = b.capture();
const query = { queries: ['fixture'] };
const page = { url: 'https://example.invalid/' };
await run('web_search', query);
await switchRoute('slow');
await switchRoute('fetch');
delayed.resolve(true);
await settle();
await checkWeb(['web_fetch']);
await rejectOldStep(searchStep);
await run('web_fetch', page);
await switchRoute('both');
await checkWeb(['web_fetch', 'web_search']);
const both = b.capture();
b.settings.tools.deny = ['web_fetch'];
await checkWeb(['web_search']);
assert.equal((await run('web_fetch', page, both)).error.info.code, 'UNKNOWN_TOOL');
await webPlugin.dispose();
await checkWeb([]);
await rejectOldStep(both);
assert.deepEqual(observed, [['search', 'fixture'], ['fetch', page.url]]);
b.settings.tools = originalTools;
b.settings.tools.allow = originalTools.allow.filter(name => name !== 'web_search');

// 动态挂载同一模块内的多项工具，只能声明和提示已激活的项。
b.settings.tools.allow.push('read', 'write');
Object.assign(b.settings.tools.tiers, { read: 'active', write: 'cold' });
const agentCtx = b.bot.promptRefs.get(peer).agentCtx;
b.settings.tools.allow.push('web_search', 'web_fetch');
const mounted = await mountFeatureTools({
  agentCtx, settings: b.settings, logger,
  isActive: name => b.bot.allowsHostTool(name, peer),
});
assert.ok(mounted.includes('@deepseek-ai/dsh-tool-fs'));
assert.ok(mounted.includes('@deepseek-ai/dsh-tool-web'));
await settle();
await checkWeb(['web_fetch', 'web_search']);
b.settings.tools.deny = ['web_search'];
await checkWeb(['web_fetch']);
b.settings.tools.deny.push('web_fetch');
await checkWeb([]);
assert.deepEqual(await b.names(), ['qqbot_enable', 'read', 'shared']);
const assembly = await ctx.get('systemPrompt').assemble({ agent: b.agent, scope: b.agent, toolStep: b.capture() });
assert.ok(!assembly.sections.some(entry => entry.name === 'tool:write' && entry.text), 'inactive write guidance leaked');
await b.policy.releaseBorrowed();
assert.deepEqual(await b.names(), ['later', 'shared', 'unlisted']);
// 不接管已经由 PTC 注册表管理的会话，拒绝后原入口和守卫保持不变。
const programAgent = { id: 'program' };
const programScope = createScope(consumer.ctx, programAgent);
const programTools = programScope.ctx.tools;
programTools.setRoot(new PtcToolRegistry(programScope.ctx, { name: 'run_code' }));
const entry = programTools.get('run_code', programAgent);
assert.ok(entry);
await assert.rejects(b.bot.installSessionPolicy(programScope.ctx, programAgent, b.bot.buildPromptState(peer, b.settings),
  { skipPreset: true, reuseLive: true }), /无法借用 PTC/);
assert.equal(programTools.get('run_code', programAgent), entry);
assert.equal(programTools.checkGuards({ name: 'run_code', agent: programAgent }), undefined);
await programScope.dispose();
// 不能覆盖已有的局部 root，且接管失败不得遗留守卫。
const existing = { id: 'existing' };
const other = createScope(consumer.ctx, existing);
other.ctx.tools.setRoot(new NativeToolRegistry());
await assert.rejects(b.bot.buildSetup(b.bot.buildPromptState(peer, b.settings), '')(other.ctx, existing), /工具策略安装失败/);
assert.equal(other.ctx.tools.checkGuards({ name: 'unlisted', agent: existing }), undefined);
assert.deepEqual(other.ctx.tools.getAll(existing).map(tool => tool.name), ['shared']);
await other.dispose();
await a.scope.dispose();
await b.scope.dispose();
await host.disposeAll();
console.log('DSH 0.3 real registry, assembly, activation, execution, denial, release and isolation passed');
