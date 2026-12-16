/**
 * qq-gateway —— v2 传输层工厂接线：生命周期 / 中间件链 / 入站投递 / 出站订阅 / sender。
 *
 * 使用假网关（不连真 QQ），按钮专项复用 SDK 1.1 的上下文和发送序列化：
 *   - FakeQQBot 记录 use()/on()/send()，dispatchMessage 会真的跑一遍中间件洋葱链；
 *   - 中间件工厂是 no-op（SDK 自身行为不在本插件测试范围），但要验明装配顺序与参数；
 *   - 其余 QQ 协议逻辑（gate/命令/入站组装/出站/sender）都是 lib/qq 真实实现。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createReplayGuard } from '../lib/qq/replay.js';
import { createReplyRoutes } from '../lib/core/reply-routes.js';
import { openDb } from '../lib/core/db.js';
import { createFlowStore } from '../lib/core/messages/flow.js';
import { createMessagesStore } from '../lib/core/messages/store.js';
import { createBotHost } from '../lib/host/agent.js';
import { createQqTransportFactory } from '../lib/qq/gateway.js';
import { createHarness } from './console-helpers.js';

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function createFakeLogger(entries = []) {
  const make = (level) => (...args) => { entries.push({ level, args }); };
  return {
    entries,
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
    debug: make('debug'),
    child: () => createFakeLogger(entries),
    byLevel(level) { return entries.filter((entry) => entry.level === level).map((entry) => entry.args); },
  };
}

// ── 假 SDK ────────────────────────────────────────────────
function createFakeSdk({ startBehavior = 'ready' } = {}) {
  const factoryCalls = [];
  const behaviors = { startBehavior };
  const makeMiddleware = (name) => (options) => {
    factoryCalls.push({ name, options });
    return async (ctx, next) => next();
  };

  class MemoryHistoryStore {
    constructor() { this.data = new Map(); }
    clear(key) { this.data.delete(key); }
  }

  class FakeQQBot {
    constructor(options) {
      this.options = options;
      this.middlewares = [];
      this.handlers = new Map();
      this.calls = [];
      this.started = false;
      this.stopped = false;
      this.store = new MemoryHistoryStore();
    }

    use(fn) { this.middlewares.push(fn); return this; }

    on(event, handler) {
      const list = this.handlers.get(event) || [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }

    emitHandlers(event, ...args) {
      for (const handler of this.handlers.get(event) || []) handler(...args);
    }

    /** 模拟 SDK 长连接：start() 立刻 resolve，但 READY/ERROR 事件异步到达。 */
    async start() {
      this.started = true;
      if (behaviors.startBehavior === 'ready') {
        setImmediate(() => this.emitHandlers('ready'));
      } else if (behaviors.startBehavior === 'error') {
        setImmediate(() => this.emitHandlers('error', Object.assign(new Error('invalid app secret'), { code: 'token_invalid' })));
      }
      // silent：不发事件，用于验证 READY 超时
    }

    stop() { this.stopped = true; }

    async send(opts) {
      this.calls.push(opts);
      return { id: 'sent-' + this.calls.length, ext_info: {} };
    }

    // 真 SDK 同时提供 sendMarkdown/sendText（sender 的兼容路径 + outbound 的就绪判断用）
    async sendMarkdown(target, text) {
      return this.send({ target, msgType: 2, markdown: { content: text } });
    }

    async sendText(target, text) {
      return this.send({ target, msgType: 0, content: text });
    }

    async sendImage(target, source) { this.calls.push({ method: 'sendImage', target, source }); return { message: { id: 'img-' + this.calls.length }, upload: {} }; }
    async sendVideo(target, source) { this.calls.push({ method: 'sendVideo', target, source }); return { message: { id: 'vid' }, upload: {} }; }
    async sendVoice(target, source) { this.calls.push({ method: 'sendVoice', target, source }); return { message: { id: 'voice' }, upload: {} }; }
    async sendFile(target, source, opts) { this.calls.push({ method: 'sendFile', target, source, opts }); return { message: { id: 'file' }, upload: {} }; }

    /** 跑完整中间件链后再派发 message 事件（模拟 SDK 的洋葱模型）。 */
    async dispatchMessage(ctx) {
      ctx.bot = this;
      ctx.stop = (reason) => { ctx.stopped = reason || true; };
      const chain = [...this.middlewares];
      const run = async (index) => {
        if (index >= chain.length) {
          this.emitHandlers('message', ctx);
          return;
        }
        await chain[index](ctx, () => run(index + 1));
      };
      await run(0);
    }
  }

  return {
    QQBot: FakeQQBot,
    MemoryHistoryStore,
    factoryCalls,
    errorHandler: makeMiddleware('errorHandler'),
    accessPolicy: makeMiddleware('accessPolicy'),
    historyBuffer: makeMiddleware('historyBuffer'),
    quoteRef: makeMiddleware('quoteRef'),
    mentionGate: makeMiddleware('mentionGate'),
    contentSanitizer: makeMiddleware('contentSanitizer'),
    rateLimiter: makeMiddleware('rateLimiter'),
    concurrencyGuard: makeMiddleware('concurrencyGuard'),
    typingIndicator: makeMiddleware('typingIndicator'),
  };
}

// ── 假 ctx / runtime / botRuntime ─────────────────────────
function createFakeCtx() {
  const listeners = new Map();
  return {
    listeners,
    on(event, handler) {
      const set = listeners.get(event) || new Set();
      set.add(handler);
      listeners.set(event, set);
      return () => set.delete(handler);
    },
    emit(event, ...args) {
      for (const handler of [...(listeners.get(event) || [])]) handler(...args);
    },
    listenerCount(event) { return (listeners.get(event) || new Set()).size; },
  };
}

function createRuntime({ appId = 'app-1', appSecret = 'secret-1', cfg = {} } = {}) {
  return {
    cfg: {
      textChunkLimit: 4500,
      historyLimit: 20,
      maxQueue: 20,
      processingTimeoutMs: 30 * 60 * 1000,
      access: { c2cMode: 'open', groupMode: 'open', c2cAllow: [], groupAllow: [] },
      ...cfg,
    },
    config: {
      getBot: (id) => ({ id, appId, appSecret, name: '测试机器人', enabled: true }),
    },
  };
}

function createBotRuntime({ id = 'bot-1', settings = {}, delivered = [] } = {}) {
  const sessions = new Map();
  const host = {
    ctx: {},
    sessionIndex: new Map(),
    findSession(sessionId) {
      for (const record of sessions.values()) {
        if (String(record.sessionId) === String(sessionId)) return { botId: id, peer: record.peer, runtime: botRuntime };
      }
      return null;
    },
  };
  const botRuntime = {
    id,
    bot: { id, name: '测试机器人', appId: 'app-1', enabled: true },
    cwd: '/tmp/qq-gateway-test-bot',
    host,
    sessions,
    settingsFor: () => settings,
    followup: async (peer, payload) => { delivered.push({ peer, ...payload }); return { ok: true }; },
    whenIdle: async () => {},
    async getOrCreate(peer) {
      let record = sessions.get(peer);
      if (!record) {
        record = {
          peer,
          sessionId: id + '|sid-' + peer,
          agent: { followup: async () => {}, whenIdle: async () => {} },
          handle: { dispose: async () => {} },
          state: {},
          settings,
          lastActivity: Date.now(),
        };
        sessions.set(peer, record);
      }
      return record;
    },
  };
  return botRuntime;
}

function createRig({
  settings = {}, appSecret = 'secret-1', appId = 'app-1',
  sdk = createFakeSdk(), cfg, readyTimeoutMs, memoryCollector, members, flow, db,
} = {}) {
  const log = createFakeLogger();
  const ctx = createFakeCtx();
  const runtime = createRuntime({ appId, appSecret, cfg });
  if (db) runtime.db = db;
  if (memoryCollector) runtime.memoryCollector = memoryCollector;
  if (members) runtime.members = members;
  if (flow) runtime.flow = flow;
  const delivered = [];
  const botRuntime = createBotRuntime({ settings, delivered });
  const factory = createQqTransportFactory({ ctx, runtime, logger: log, sdk, ...(readyTimeoutMs ? { readyTimeoutMs } : {}) });
  const transport = factory(botRuntime);
  return { log, ctx, runtime, delivered, botRuntime, factory, transport, sdk };
}

test('入站诊断 API 经鉴权采样一条已放行的 QQ 消息，只返回字段结构', async (t) => {
  const [official, protocol] = await Promise.all([
    import('@tencent-connect/qqbot-nodejs'),
    import('@tencent-connect/qqbot-nodejs/protocol'),
  ]);
  const sdk = createFakeSdk();
  sdk.accessPolicy = official.accessPolicy;
  sdk.contentSanitizer = official.contentSanitizer;
  const { transport, delivered, runtime, log } = createRig({
    sdk,
    cfg: { access: { groupMode: 'allowlist', groupAllow: ['G1'] } },
    settings: { reply: { enabled: false } },
  });
  const h = await createHarness({ deps: { getHost: () => ({ runtimeOf: () => ({ transport }) }) } });
  t.after(() => h.close());
  t.after(() => transport.stop());
  runtime.events = h.events;
  let logLevel = 'info';
  log.getLevel = () => logLevel;
  const dashboardLogs = [];
  h.events.on('log', (entry) => dashboardLogs.push(entry));
  const bot = h.config.createBot({ name: '诊断 Bot' });
  const endpoint = '/api/bots/' + bot.id + '/inbound-probe';
  const diagnostics = '/api/bots/' + bot.id + '/diagnostics';
  assert.equal((await h.request('GET', diagnostics)).status, 401);
  const options = { body: { scope: 'group', marker: 'FW3081_TEST' } };

  assert.equal((await h.request('GET', endpoint)).status, 401);
  await h.loginOk();
  const ownerCookie = h.cookie;
  assert.equal((await h.request('POST', endpoint, { ...options, csrf: false })).status, 403);
  assert.equal((await h.request('POST', endpoint, options)).data.error.code, 'bot_not_ready');
  await transport.start();
  transport.bot.appId = '1234';
  assert.equal((await h.request('POST', endpoint, options)).data.status, 'armed');

  const link = 'https://example.invalid/media?rkey=private-signature';
  const image = { content_type: 'image/jpeg', filename: 'private.jpg', url: link };
  const forwarded = '[群聊的聊天记录]\n=== 消息 1 ===\n[附件1] 类型:图片 URL:' + link + '\n=== 消息 2 ===';
  const elements = [{ content: forwarded, msg_nodes: [{ message_type: 102, attachments: [image] }] }];
  let messageNumber = 0;
  const dispatch = (content, groupOpenid = 'G1', messageType = 103) => {
    const { msg } = protocol.dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      id: 'private-id-' + ++messageNumber, group_openid: groupOpenid, author: { member_openid: 'private-openid' },
      content, message_type: messageType, msg_elements: elements,
    }, '1234');
    return transport.bot.dispatchMessage({
      message: msg,
      state: { quote: { rawContent: forwarded, attachments: [{ contentType: 'image/jpeg', url: link }] } },
      log: createFakeLogger(),
    });
  };

  await dispatch('unrelated');
  await dispatch('FW3081_TEST', 'blocked');
  const summary = await h.request('GET', diagnostics);
  assert.equal(summary.status, 200);
  assert.equal(summary.data.counters.received, 2);
  assert.equal(summary.data.counters.blocked, 1);
  assert.equal(summary.data.ready, true);
  assert.doesNotMatch(summary.text, /private|appId|appSecret|openid|lastError/);
  assert.equal((await h.request('GET', '/api/bots/missing/diagnostics')).status, 404);
  assert.equal((await h.request('GET', endpoint)).data.status, 'armed');
  const content = '<@1234> FW3081_TEST private-text';
  await dispatch(content);
  const observed = await h.request('GET', endpoint);
  assert.equal(observed.data.status, 'captured');
  assert.equal(observed.headers.get('cache-control'), 'no-store');
  assert.equal(observed.data.sample.eventType, 'GROUP_AT_MESSAGE_CREATE');
  assert.equal(observed.data.sample.upstream.messageType, 103);
  assert.equal(observed.data.sample.upstream.attachments, null);
  const element = observed.data.sample.upstream.elements.items[0];
  assert.deepEqual(element.content.topLevelNumbers, [1, 2]);
  assert.equal(element.content.imageLines, 1);
  assert.equal(element.nodes.items[0].attachments.kinds.image, 1);
  assert.equal(observed.data.sample.sameContentAsUpstream, true);
  assert.equal(observed.data.sample.sdk.content.length, content.length);
  assert.equal(observed.data.sample.sanitized.length, 'FW3081_TEST private-text'.length);
  assert.equal(observed.data.sample.quote.attachments.kinds.image, 1);
  assert.doesNotMatch(observed.text, /FW3081_TEST|private-|private\.jpg|example\.invalid|rkey=/);
  assert.deepEqual(delivered, []);
  await dispatch('FW3081_TEST second sample');
  assert.deepEqual((await h.request('GET', endpoint)).data, observed.data);

  await h.loginOk();
  assert.equal((await h.request('GET', endpoint)).data.status, 'idle');
  assert.equal((await h.request('POST', endpoint, options)).data.error.code, 'probe_in_use');
  await h.request('DELETE', endpoint);
  const owner = { auth: false, headers: { cookie: ownerCookie, 'X-QQBot-CSRF': '1' } };
  assert.equal((await h.request('GET', endpoint, owner)).data.status, 'captured');
  assert.equal((await h.request('DELETE', endpoint, owner)).data.status, 'idle');
  assert.equal((await h.request('GET', endpoint, owner)).data.status, 'idle');

  assert.equal(dashboardLogs.length, 0, 'info 级别只允许按标记采样');
  const stream = await fetch(h.baseUrl + '/api/events', {
    headers: { cookie: ownerCookie },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  t.after(() => reader.cancel().catch(() => {}));

  logLevel = 'debug';
  await dispatch('private-ordinary-message', 'G1', 0);
  await dispatch('private-blocked-message', 'blocked');
  assert.equal(dashboardLogs.length, 0);
  transport.bot.options.logger.debug('[1234] Dispatch event: t=GROUP_AT_MESSAGE_CREATE payload=' + JSON.stringify({ content: forwarded }));
  await dispatch('private-debug-sample');
  assert.equal(dashboardLogs.length, 1);
  assert.equal(dashboardLogs[0].level, 'debug');
  assert.equal(dashboardLogs[0].kind, 'qq.inbound');
  assert.equal(JSON.parse(dashboardLogs[0].detail).upstream.elements.items[0].content.topLevelCount, 2);
  assert.doesNotMatch(JSON.stringify({ dashboardLogs, localLogs: log.byLevel('debug') }), /private-|example\.invalid|rkey=/);

  const decoder = new TextDecoder();
  const logFrame = /event: log\ndata: (.+)\nid: \d+\n\n/;
  let frame = '';
  while (!logFrame.test(frame)) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, 'SSE 应收到诊断日志');
    frame += decoder.decode(chunk.value, { stream: true });
  }
  const data = frame.match(logFrame)[1];
  assert.deepEqual(JSON.parse(data), dashboardLogs[0]);
  logLevel = 'info';
  await dispatch('private-after-toggle');
  assert.equal(dashboardLogs.length, 1);
});

// ── 生命周期 ─────────────────────────────────────────────
test('无凭据：start() 抛出可读错误（缺哪个字段 / 去哪填 / 影响范围）', async () => {
  const { transport, sdk, log } = createRig({ appSecret: '' });
  await assert.rejects(() => transport.start(), (err) => {
    assert.match(err.message, /缺少 AppSecret/);
    assert.match(err.message, /控制台「机器人」页/);
    assert.match(err.message, /其它机器人不受影响/, '应说明影响范围（只跳过 QQ 连接）');
    return true;
  });
  assert.equal(sdk.factoryCalls.length, 0, '无凭据时不应装配中间件');
  assert.ok(log.byLevel('warn').some((args) => String(args[0]).includes('缺少 AppSecret')), '应有 warn 级日志说明跳过原因');
});

test('无凭据：AppID 与 AppSecret 都缺时两者都列出来', async () => {
  const { transport } = createRig({ appId: '', appSecret: '' });
  await assert.rejects(() => transport.start(), (err) => {
    assert.match(err.message, /缺少 AppID \/ AppSecret/);
    return true;
  });
});

test('SDK 缺成员：start() 抛可读错误而不是崩在 requireSdk 深处', async () => {
  const rig = createRig();
  const broken = createQqTransportFactory({
    ctx: createFakeCtx(),
    runtime: createRuntime(),
    logger: createFakeLogger(),
    sdk: {},
  });
  const transport = broken(rig.botRuntime);
  await assert.rejects(() => transport.start(), /QQ SDK 缺少成员/);
});

test('有凭据：start() 装配中间件链 / 事件处理 / 出站订阅，stop() 清理且幂等', async () => {
  const { transport, ctx, sdk, log } = createRig();
  await transport.start();
  const instance = transport.bot;
  assert.ok(instance, '应创建 QQBot 实例');
  assert.equal(instance.options.appId, 'app-1');
  assert.equal(instance.options.appSecret, 'secret-1');
  assert.equal(instance.options.transport, 'websocket');
  assert.match(instance.options.userAgent, /^qqbot-buddy\//);

  // 中间件链：SDK 内置 10 个 + 自研命令/频率门控/附件 = 14
  assert.ok(instance.middlewares.length >= 14, '中间件链应装配完整（实际 ' + instance.middlewares.length + '）');
  const names = sdk.factoryCalls.map((item) => item.name);
  for (const expected of ['errorHandler', 'accessPolicy', 'historyBuffer', 'quoteRef', 'mentionGate', 'contentSanitizer', 'rateLimiter', 'concurrencyGuard', 'typingIndicator']) {
    assert.ok(names.includes(expected), '缺少 SDK 中间件: ' + expected);
  }
  // quoteRef 必须带 enrichEntry：否则「引用一张卡片追问」时 entry.content 为空，
  // 模型只会看到 [empty message]（见 .work/QQ-PLATFORM-COMPARISON.md §2）。
  const quote = sdk.factoryCalls.find((item) => item.name === 'quoteRef');
  assert.equal(typeof quote.options.enrichEntry, 'function', 'quoteRef 必须注入 enrichEntry 以保留卡片正文');

  // quoteRef 必须用我们自己的 ref store：SDK 走 msg_elements 时会丢作者，
  // 要靠同一个 store 实例在后续中间件里补回来（否则引用图作者显示「某位群友」）。
  assert.ok(quote.options.store, 'quoteRef 必须注入自管 store');
  assert.equal(typeof quote.options.store.get, 'function', 'store 需实现 get');
  assert.equal(typeof quote.options.store.set, 'function', 'store 需实现 set');
  // 中间件链里必须有一个 enricher 能读到它：注册的中间件数量应比 SDK 内置多
  assert.ok(instance.middlewares.length >= 15, '应额外挂上引用作者补全中间件（实际 ' + instance.middlewares.length + '）');

  // enrichEntry 对卡片消息补正文，对普通消息原样返回
  const cardCtx = { message: { msgType: 3, content: '', raw: { ark_data: { ark_name: '小程序', fields: { title: '测试卡片', source: '哔哩哔哩' } } } } };
  const enriched = quote.options.enrichEntry({ messageId: 'm1', content: '' }, cardCtx);
  assert.ok(enriched.content.startsWith('[卡片:小程序]'), '卡片消息应补出卡片正文，实际: ' + enriched.content);
  const plainEntry = { messageId: 'm2', content: '普通文本' };
  const plainCtx = { message: { msgType: 0, content: '普通文本' } };
  assert.deepEqual(quote.options.enrichEntry(plainEntry, plainCtx), plainEntry, '普通消息不应被改写');
  // 异常输入不能让整条管线挂掉
  assert.deepEqual(quote.options.enrichEntry(plainEntry, undefined), plainEntry, 'ctx 缺失时应原样返回');

  // 事件处理齐全
  for (const event of ['message', 'interaction', 'rawEvent', 'error', 'ready', 'resumed', 'disconnected']) {
    assert.ok((instance.handlers.get(event) || []).length >= 1, '缺少事件处理: ' + event);
  }
  // 出站只订阅一次
  assert.equal(ctx.listenerCount('session/event'), 1);
  // 连接已发起（start() 不 await 长连接）
  await tick();
  assert.equal(instance.started, true);

  await transport.stop();
  assert.equal(instance.stopped, true);
  assert.equal(ctx.listenerCount('session/event'), 0, 'stop() 应取消出站订阅');
  await transport.stop(); // 幂等
});

test('互动回调走当前 Bot 的访问策略、管理员门控和互动设置', async (t) => {
  const settings = {
    admin: { enabled: true, openids: ['M1'] },
    interaction: { feedToAgent: false, resetOnClearSession: false },
  };
  const { transport, botRuntime, delivered } = createRig({
    cfg: { access: { c2cMode: 'allowlist', c2cAllow: ['U1'], groupMode: 'allowlist', groupAllow: ['G1'] } },
    settings,
  });
  const resets = [];
  botRuntime.reset = async (peer) => { resets.push(peer); };
  await transport.start();
  t.after(() => transport.stop());
  const instance = transport.bot;
  const button = { id: 'button', type: 11, scene: 'c2c', user_openid: 'U1', data: { resolved: { button_data: '继续' } } };
  const clear = { id: 'clear', type: 14, scene: 'group', group_openid: 'G1', group_member_openid: 'M1' };
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  instance.emitHandlers('interaction', { bot: instance }, button);
  instance.emitHandlers('interaction', { bot: instance }, clear);
  await flush();
  assert.deepEqual(delivered, []);
  assert.deepEqual(resets, []);

  settings.interaction = { feedToAgent: true, resetOnClearSession: true };
  instance.emitHandlers('interaction', { bot: instance }, { ...button, user_openid: 'U2' });
  instance.emitHandlers('interaction', { bot: instance }, { ...clear, group_openid: 'G2' });
  instance.emitHandlers('interaction', { bot: instance }, { ...clear, group_member_openid: 'M2' });
  await flush();
  assert.deepEqual(delivered, []);
  assert.deepEqual(resets, []);

  instance.emitHandlers('interaction', { bot: instance }, button);
  instance.emitHandlers('interaction', { bot: instance }, clear);
  await flush();
  assert.deepEqual(delivered, [{
    peer: 'c2c:U1', text: '[按钮] 继续', replyTarget: { scope: 'c2c', targetId: 'U1' },
  }]);
  assert.deepEqual(resets, ['group:G1']);
});

test('SDK 1.1 按钮重投只入箱一次，多段回复只用一次 event_id', async (t) => {
  const { QQBot } = await import('@tencent-connect/qqbot-nodejs');
  const { transport, ctx, delivered, botRuntime } = createRig();
  await transport.start();
  t.after(() => transport.stop());
  const bot = transport.bot;
  const bodies = [];
  bot.send = opts => QQBot.prototype.send.call({
    messageApi: { sendRaw(scope, id, _, body) { bodies.push({ scope, id, body }); return { id: 'receipt' }; } },
  }, opts);
  const button = { id: 'click', type: 11, scene: 'group', group_openid: 'G1', group_member_openid: 'M1',
    data: { resolved: { button_data: '继续', message_id: 'original' } } };
  const emit = (event, outer) => bot.emitHandlers('interaction',
    QQBot.prototype.createInteractionContext.call(bot, event, outer), event);
  emit(button, 'outer');
  emit(button, 'outer');
  await tick(20);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].replyTarget.eventId, 'outer');
  const record = await botRuntime.getOrCreate('group:G1');
  record.replyTarget = delivered[0].replyTarget;
  const session = { id: record.sessionId };
  ctx.emit('session/event', session, { type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '甲[[msg]]乙' }] } } });
  ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  await tick(40);
  assert.deepEqual(bodies, [{ scope: 'group', id: 'G1', body: { msg_type: 0, content: '甲\n\n乙', event_id: 'outer' } }]);
  emit(button, 'outer');
  emit({ ...button, id: 'fresh' });
  await tick(20);
  assert.deepEqual(delivered.map(d => d.replyTarget.eventId), ['outer', 'INTERACTION_CREATE:fresh']);
});

test('Bot 启动等待 READY 时收到撤销信号，立即释放连接和出站监听', async () => {
  const { transport, ctx } = createRig({ sdk: createFakeSdk({ startBehavior: 'silent' }) });
  const controller = new AbortController();
  const starting = transport.start({ signal: controller.signal });
  // 捕获拒绝后再等待 SDK 启动，避免测试在取消时留下未处理拒绝。
  const cancelled = assert.rejects(starting, /启动已撤销/);
  await tick();
  const instance = transport.bot;
  assert.equal(ctx.listenerCount('session/event'), 1);
  controller.abort(new Error('启动已撤销'));
  await cancelled;
  assert.equal(instance.stopped, true);
  assert.equal(transport.bot, null);
  assert.equal(ctx.listenerCount('session/event'), 0);
});

// ── 入站：中间件链 -> followup ────────────────────────────
test('私聊入站：中间件链走完 -> BotRuntime.followup(peer, {text})', async () => {
  const { transport, delivered } = createRig({ settings: { reply: { enabled: true } } });
  await transport.start();
  const instance = transport.bot;
  await instance.dispatchMessage({
    message: { kind: 'c2c', content: '你好呀', messageId: 'm-1', senderId: 'U1', senderName: '阿岚' },
    state: {},
    receivedAt: Date.now(),
    replyTarget: { scope: 'c2c', targetId: 'U1', msgId: 'm-1' },
  });
  await tick();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].peer, 'c2c:U1');
  assert.equal(delivered[0].text, '你好呀');

  assert.equal(delivered[0].replyTarget.msgId, 'm-1');
  assert.equal(delivered[0].replyTarget.targetId, 'U1');
  await transport.stop();
});

test('群聊 adaptive 模式：非 @ 消息被缓冲（不投递），@ 后强制触发投递', async () => {
  const { transport, delivered } = createRig({ settings: { reply: { enabled: true, mode: 'adaptive' } } });
  await transport.start();
  const instance = transport.bot;

  const groupMessage = (id, extra = {}) => ({
    message: { kind: 'group', content: '随便聊聊', messageId: id, groupOpenid: 'G1', senderId: 'U1', senderName: '阿岚' },
    state: {},
    receivedAt: Date.now(),
    replyTarget: { scope: 'group', targetId: 'G1', msgId: id },
    ...extra,
  });

  await instance.dispatchMessage(groupMessage('buffered'));
  await tick(5);
  assert.equal(delivered.length, 0, 'adaptive 模式非 @ 消息应进入攒批而不是立即投递');

  await instance.dispatchMessage(groupMessage('mention', { state: { mention: { wasMentioned: true } } }));
  await tick(10);
  assert.equal(delivered.length, 1, '@ 消息应强制触发投递');
  assert.equal(delivered[0].peer, 'group:G1');
  await transport.stop();
});

test('全量群消息流水：频率门控之前落库（没触发回复的消息也记）', async () => {
  const appended = [];
  const flow = { append: (row) => { appended.push(row); return { ok: true, created: true }; } };
  // 关掉回复：门控会 stop，但流水在门控之前，仍应记录
  const { transport, delivered } = createRig({ settings: { reply: { enabled: false } }, flow });
  await transport.start();
  await transport.bot.dispatchMessage({
    message: {
      kind: 'group', content: '今天吃啥', messageId: 'm-flow-1', groupOpenid: 'G-flow',
      senderId: 'U-flow', senderName: '朝咱', timestamp: '2026-11-13T12:00:00+08:00',
    },
    state: {},
    receivedAt: Date.now(),
  });
  await tick(5);
  assert.equal(delivered.length, 0, 'reply.enabled=false 时不应回复');
  assert.equal(appended.length, 1, '没触发回复的群消息也应写入全量流水');
  assert.equal(appended[0].peer, 'group:G-flow');
  assert.equal(appended[0].botId, 'bot-1');
  assert.equal(appended[0].senderId, 'U-flow');
  assert.equal(appended[0].senderName, '朝咱');
  assert.equal(appended[0].content, '今天吃啥');
  await transport.stop();
});

test('群聊 @ 消息在非 adaptive 模式下也会投递，并带上发送者标签', async () => {
  const { transport, delivered, botRuntime } = createRig({ settings: { reply: { enabled: true, mode: 'mention' } } });
  await transport.start();
  await transport.bot.dispatchMessage({
    message: { kind: 'group', content: '在吗', messageId: 'm-g2', groupOpenid: 'G2', senderId: 'U2', senderName: '小明' },
    state: { mention: { wasMentioned: true } },
    receivedAt: Date.now(),
  });
  await tick(10);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].peer, 'group:G2');
  assert.match(String(delivered[0].text), /小明/);
  // 未 @ 的普通群消息在 mention 模式下会被门控拦下
  await transport.bot.dispatchMessage({
    message: { kind: 'group', content: '路过', messageId: 'm-g3', groupOpenid: 'G2', senderId: 'U3', senderName: '路人' },
    state: {},
    receivedAt: Date.now(),
  });
  await tick(10);
  assert.equal(delivered.length, 1);
  void botRuntime;
  await transport.stop();
});

// ── 出站：session/event -> sender -> QQBot.send ───────────
test('共享 session/event 只在会话所属 Bot 发送、写流水和提炼', async (t) => {
  const ctx = createFakeCtx();
  const runtime = createRuntime();
  const saved = [];
  const collected = [];
  runtime.messages = { save(row) { saved.push(row); return { created: true }; } };
  runtime.memoryCollector = { noteTurnEnd(record, extra) { collected.push({ record, extra }); } };
  const factory = createQqTransportFactory({ ctx, runtime, sdk: createFakeSdk(), logger: createFakeLogger() });
  const first = createBotRuntime({ id: 'bot-a' });
  const second = createBotRuntime({ id: 'bot-b' });
  const hosts = [first.host, second.host];
  const sharedHost = { findSession: (id) => hosts[0].findSession(id) || hosts[1].findSession(id) };
  first.host = sharedHost;
  second.host = sharedHost;
  const a = factory(first);
  const b = factory(second);
  t.after(() => Promise.all([a.stop(), b.stop()]));
  await Promise.all([a.start(), b.start()]);
  assert.equal(ctx.listenerCount('session/event'), 2);
  const record = await first.getOrCreate('c2c:U1');
  record.botId = first.id;
  record.replyTarget = { scope: 'c2c', targetId: 'U1', msgId: 'msg-a' };
  await second.getOrCreate(record.peer);

  const events = [
    { type: 'tool/call', data: { name: 'generate_image', callId: 'call-1' } },
    { type: 'tool/result', data: { message: { toolCallId: 'call-1', content: [{ type: 'text', text: '没有生成图片' }] } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '只发送给 Bot A' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ];
  let ownedReads = 0;
  let ordinaryReads = 0;
  for (const { type, data } of events) {
    ctx.emit('session/event', { id: record.sessionId }, { type, get data() { ownedReads += 1; return data; } });
    ctx.emit('session/event', { id: 'ordinary-dsh' }, { type, get data() { ordinaryReads += 1; return data; } });
  }
  await tick();
  const [readOnce] = collected;
  assert.equal(a.bot.calls[0].markdown.content, '只发送给 Bot A');
  assert.equal(a.bot.calls.length, 1);
  assert.deepEqual(b.bot.calls, []);
  assert.deepEqual(saved.map(({ botId, content }) => [botId, content]), [[first.id, '只发送给 Bot A']]);
  assert.equal(collected.length, 1);
  assert.equal(readOnce.record, record);
  assert.equal(readOnce.extra.botId, first.id);
  assert.equal(ordinaryReads, 0, '普通 DSH 事件应在访问工具和助手数据之前退出');
  assert.ok(ownedReads > 0);
});

test('共享 SQLite 的两个传输层分别按自己的保留期清理消息和群流水', async (t) => {
  const ctx = createFakeCtx();
  const runtime = createRuntime();
  const db = openDb(':memory:');
  t.after(() => db.close());
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const messages = createMessagesStore({ db, now: () => now });
  const flow = createFlowStore({ db, now: () => now });
  Object.assign(runtime, { messages, flow });
  for (const botId of ['bot-a', 'bot-b']) {
    for (const age of [1, 5, 12]) {
      const row = { botId, peer: 'group:G1', messageId: 'm-' + age, content: '消息', createdAt: now - age * day };
      messages.save(row);
      flow.append(row);
    }
  }
  const factory = createQqTransportFactory({ ctx, runtime, sdk: createFakeSdk(), logger: createFakeLogger() });
  const a = factory(createBotRuntime({ id: 'bot-a', settings: { messages: { retainDays: 2, flowRetainDays: 8 } } }));
  const b = factory(createBotRuntime({ id: 'bot-b', settings: { messages: { retainDays: 8, flowRetainDays: 2 } } }));
  t.after(() => Promise.all([a.stop(), b.stop()]));
  const counts = (botId) => [messages.stats({ botId }).count, flow.count({ botId })];
  await a.start();
  assert.deepEqual(counts('bot-a'), [1, 2]);
  assert.deepEqual(counts('bot-b'), [3, 3]);
  await b.start();
  assert.deepEqual(counts('bot-a'), [1, 2]);
  assert.deepEqual(counts('bot-b'), [2, 1]);
});

test('出站：turn/end 取最后一段 assistant 文本，经 sender 被动回复（带 msg_id）', async () => {
  const { transport, ctx, botRuntime } = createRig({
    settings: { reply: { enabled: true, splitBubbles: true, maxBubbles: 4 } },
  });
  await transport.start();
  const instance = transport.bot;

  // 模拟一个已建立的会话（host.findSession 反查得到）
  const record = await botRuntime.getOrCreate('c2c:U9');
  record.replyTarget = { scope: 'c2c', targetId: 'U9', msgId: 'msg-in-1' };
  record.quoteNext = false;

  const session = { header: { id: record.sessionId } };
  ctx.emit('session/event', session, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '第一段\n\n第二段' }] } },
  });
  ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  await tick(60);

  assert.equal(instance.calls.length, 2, '空行分条：两段各发一条');
  assert.deepEqual(instance.calls.map((call) => call.markdown.content), ['第一段', '第二段']);
  for (const call of instance.calls) {
    assert.equal(call.msgType, 2, '默认 markdown');
    assert.equal(call.target.msgId, 'msg-in-1', '被动回复应带 msg_id');
  }
  await transport.stop();
});

test('出站：未知 session 的事件被静默忽略', async () => {
  const { transport, ctx } = createRig();
  await transport.start();
  const instance = transport.bot;
  ctx.emit('session/event', { header: { id: 'unknown-session' } }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } });
  ctx.emit('session/event', { header: { id: 'unknown-session' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  await tick(30);
  assert.equal(instance.calls.length, 0);
  await transport.stop();
});

test('出站：异常结束的 turn 不发残留文本，只发一条错误提示', async () => {
  const { transport, ctx, botRuntime } = createRig();
  await transport.start();
  const instance = transport.bot;
  const record = await botRuntime.getOrCreate('c2c:U7');
  record.replyTarget = { scope: 'c2c', targetId: 'U7', msgId: 'msg-7' };
  const session = { header: { id: record.sessionId } };
  ctx.emit('session/event', session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '半截话' }] } } });
  ctx.emit('session/event', session, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'E_X', message: 'boom' } } },
  });
  await tick(60);
  assert.equal(instance.calls.length, 1);
  assert.match(String(instance.calls[0].markdown.content), /E_X/);
  assert.doesNotMatch(String(instance.calls[0].markdown.content), /半截话/);
  await transport.stop();
});
test('restart：stop() 之后可以再次 start()（host restart 路径）', async () => {
  const { transport } = createRig();
  await transport.start();
  const first = transport.bot;
  await transport.stop();
  await transport.start();
  const second = transport.bot;
  assert.ok(second && second !== first, '重启应创建新的 QQBot 实例');
  await transport.stop();
});

test('出站：被动回复预算 4 次用满后自动走主动（不带 msg_id）', async () => {
  const { transport, ctx, botRuntime } = createRig();
  await transport.start();
  const instance = transport.bot;
  const record = await botRuntime.getOrCreate('c2c:UB');
  record.replyTarget = { scope: 'c2c', targetId: 'UB', msgId: 'msg-budget' };
  const session = { header: { id: record.sessionId } };
  for (let i = 0; i < 5; i += 1) {
    ctx.emit('session/event', session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '第' + (i + 1) + '条' }] } },
    });
    ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    await tick(30);
  }
  assert.equal(instance.calls.length, 5);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(instance.calls[i].target.msgId, 'msg-budget', '第 ' + (i + 1) + ' 条应走被动');
  }
  assert.equal(instance.calls[4].target.msgId, undefined, '第 5 条应去掉 msg_id 走主动');
  await transport.stop();
});
// ── D. 连接状态准确性：READY / ERROR / 超时 ────────────────
test('连接快照与 SSE 分开记录续连、心跳及停机，忽略旧实例事件', async t => {
  const { transport, runtime } = createRig();
  t.after(() => transport.stop());
  const events = [];
  runtime.events = { emit: (name, data) => { if (name === 'bot/status') events.push(data); } };
  await transport.start();
  const bot = transport.bot;
  const read = () => transport.diagnostics().connection;
  assert.equal(read().state, 'connected');
  assert.equal(read().pingMs, null);
  bot.ping = 0;
  bot.lastHeartbeatAt = Date.now();
  assert.equal(read().pingMs, 0);
  bot.emitHandlers('disconnected', { code: 1006, reason: 'private-reason', willReconnect: true });
  assert.equal(read().state, 'reconnecting');
  assert.equal(read().pingMs, null);
  bot.emitHandlers('connection', 'resuming');
  assert.equal(read().state, 'resuming');
  bot.emitHandlers('resumed');
  assert.equal(read().pingMs, null);
  assert.equal(read().reconnects, 1);
  assert.equal(read().lastCloseCode, 1006);
  assert.equal(events.at(-1).connection.state, 'connected');
  assert.doesNotMatch(JSON.stringify(events), /private-reason/);
  await transport.stop();
  assert.equal(read().state, 'idle');
  await transport.start();
  const before = events.length;
  bot.emitHandlers('connection', 'resuming');
  assert.equal(events.length, before);
  assert.equal(read().reconnects, 0);
  transport.bot.emitHandlers('disconnected', { code: 4004, willReconnect: false });
  assert.equal(read().state, 'disconnected');
  assert.equal(read().reconnects, 0);
});

test('start() 等待 READY：连接成功后 ready=true', async () => {
  const { transport } = createRig();
  await transport.start();
  assert.equal(transport.ready, true);
  await transport.stop();
  assert.equal(transport.ready, false);
});

test('连接前 ERROR：start() 立即 reject（带 SDK 错误信息）并清理实例', async () => {
  const sdk = createFakeSdk({ startBehavior: 'error' });
  const { transport } = createRig({ sdk });
  await assert.rejects(() => transport.start(), (err) => {
    assert.match(err.message, /invalid app secret|token_invalid/);
    assert.match(err.message, /code=token_invalid/, '错误信息应带 SDK 错误码');
    assert.match(err.message, /appId=app-1/, '错误信息应带 appId');
    return true;
  });
  assert.equal(transport.bot, null, '失败后应清理 QQBot 实例');
});

test('腾讯 100016 提示核对扫码后的凭据，不回显平台响应', async () => {
  const sdk = createFakeSdk();
  sdk.QQBot.prototype.start = async () => {
    throw new Error('Failed to get access_token: {"code":100016,"msg":"invalid appSecret fixture-private"}');
  };
  const { transport, log } = createRig({ sdk });
  await assert.rejects(transport.start(), err => {
    assert.match(err.message, /100016.*扫码.*AppSecret/);
    assert.doesNotMatch(err.message, /fixture-private/);
    return true;
  });
  assert.doesNotMatch(JSON.stringify(log.entries), /fixture-private/);
});

test('READY 超时：start() reject 超时错误，提示含排查顺序与 appId（不无限等待）', async () => {
  const sdk = createFakeSdk({ startBehavior: 'silent' });
  const { transport } = createRig({ sdk, readyTimeoutMs: 100 });
  await assert.rejects(() => transport.start(), (err) => {
    assert.match(err.message, /连接超时/);
    assert.match(err.message, /排查顺序/);
    assert.match(err.message, /AppID\/AppSecret/, '应提示检查凭据');
    assert.match(err.message, /appId=app-1/, '应带上 appId 便于定位机器人');
    return true;
  });
  assert.equal(transport.bot, null);
});

// ── B. 记忆提炼接线：turn/end -> collector.noteTurnEnd({botId, transcript}) ──
test('出站 turn/end 调用 memoryCollector.noteTurnEnd，并带完整 transcript', async () => {
  const calls = [];
  const memoryCollector = {
    noteTurnEnd(record, extra = {}) { calls.push({ record, extra }); },
  };
  const { transport, ctx, botRuntime } = createRig({
    settings: { reply: { enabled: true, memory: { autoExtractEvery: 10 } } },
    memoryCollector,
  });
  await transport.start();
  const instance = transport.bot;

  // 入站一条消息（产生 record 与用户侧转录）
  await instance.dispatchMessage({
    message: { kind: 'c2c', content: '我最喜欢蓝色', messageId: 'm-mem', senderId: 'U-MEM' },
    state: {},
    receivedAt: Date.now(),
    replyTarget: { scope: 'c2c', targetId: 'U-MEM', msgId: 'm-mem' },
  });
  await tick(10);
  const record = botRuntime.sessions.get('c2c:U-MEM');
  assert.ok(record, '入站应创建会话记录');

  // 出站 turn/end（助手最终文本进转录 + 触发 collector）
  const session = { header: { id: record.sessionId } };
  ctx.emit('session/event', session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '记住啦，你喜欢蓝色' }] } } });
  ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  await tick(60);

  assert.equal(calls.length, 1, 'turn/end 应调用一次 collector');
  assert.equal(calls[0].extra.botId, 'bot-1');
  assert.match(String(calls[0].extra.transcript), /用户: .*我最喜欢蓝色/, 'transcript 应包含用户侧原文');
  assert.match(String(calls[0].extra.transcript), /助手: .*记住啦/, 'transcript 应包含助手侧最终文本');
  assert.equal(record.settings && typeof record.settings, 'object', 'collector 调用前应刷新 record.settings');
  await transport.stop();
});
// ── 群友库自动收录：runtime.members.upsert ──────────────────
test('群聊入站自动 upsert 群友（runtime.members 已装配时）', async () => {
  const upserts = [];
  const members = { upsert(input) { upserts.push(input); return { openid: input.openid, created: true }; } };
  const { transport } = createRig({ settings: { reply: { enabled: true, mode: 'mention' } }, members });
  await transport.start();
  await transport.bot.dispatchMessage({
    message: { kind: 'group', content: '大家好', messageId: 'm-member', groupOpenid: 'G-M', senderId: 'U-M', senderName: '阿岚' },
    state: { mention: { wasMentioned: true } },
    receivedAt: Date.now(),
  });
  await tick(10);
  assert.equal(upserts.length, 1);
  assert.deepEqual(upserts[0], { botId: 'bot-1', openid: 'U-M', nickname: '阿岚' });
  await transport.stop();
});

test('群友库 upsert 抛错只 warn，不影响消息投递', async () => {
  const members = { upsert() { throw new Error('db locked'); } };
  const { transport, delivered } = createRig({ settings: { reply: { enabled: true, mode: 'mention' } }, members });
  await transport.start();
  await transport.bot.dispatchMessage({
    message: { kind: 'group', content: 'hi', messageId: 'm-member2', groupOpenid: 'G-M2', senderId: 'U-M2', senderName: '小明' },
    state: { mention: { wasMentioned: true } },
    receivedAt: Date.now(),
  });
  await tick(10);
  assert.equal(delivered.length, 1, '群友库失败不应阻断聊天投递');
  await transport.stop();
});
// ── 工具层通道：transport.messageSender / mediaSender ──────
test('transport 暴露 messageSender/mediaSender 给工具层（sendCard / 媒体发送）', async () => {
  const { transport } = createRig();
  await transport.start();
  const instance = transport.bot;

  assert.equal(typeof transport.messageSender.sendCard, 'function');
  assert.equal(typeof transport.mediaSender.sendImage, 'function');

  await transport.messageSender.sendCard({ scope: 'c2c', targetId: 'U1', msgId: 'm1' }, {
    title: '标题', description: '摘要', url: 'https://example.com/a',
  });
  assert.equal(instance.calls[0].msgType, 8, '图文卡片应走 msg_type=8');

  await transport.mediaSender.sendImage({ scope: 'group', targetId: 'G1', msgId: 'm2' }, { localPath: '/tmp/x.png' });
  const mediaCall = instance.calls.find((call) => call.method === 'sendImage');
  assert.ok(mediaCall, '应调用 SDK sendImage');
  assert.equal(mediaCall.target.msgId, 'm2');
  await transport.stop();
});

for (const [code, notice, name] of [
  ['session_archived', /归档/, 'QQ 入站准备后发生归档，只向原消息提示一次'],
  ['session_model_missing', /选择模型/, 'QQ 会话缺少模型时，只向原消息提示一次'],
]) {
  test(name, async t => {
    const { transport, botRuntime } = createRig({ settings: { reply: { enabled: true } } });
    await transport.start();
    t.after(() => transport.stop());
    let attempts = 0;
    botRuntime.followup = async () => {
      attempts++;
      throw Object.assign(new Error('private-session-id'), { code });
    };
    const bot = transport.bot;
    await bot.dispatchMessage({
      message: { kind: 'c2c', content: 'hi', messageId: 'notice-1', senderId: 'U1' },
      state: {}, receivedAt: Date.now(),
      replyTarget: { scope: 'c2c', targetId: 'U1', msgId: 'notice-1' },
    });
    await tick();
    assert.equal(attempts, 1);
    assert.equal(bot.calls.length, 1);
    assert.equal(bot.calls[0].target.msgId, 'notice-1');
    assert.match(JSON.stringify(bot.calls[0]), notice);
    assert.doesNotMatch(JSON.stringify(bot.calls[0]), /private-session-id/);
  });
}

test('同一会话交错 QQ、Web、调度及后台输入，只向已认领的 QQ 消息回包', async t => {
  const ctx = createFakeCtx();
  const runtime = createRuntime();
  const logger = createFakeLogger();
  const messages = [];
  const idle = Promise.withResolvers();
  const agent = {
    followup(message) { messages.push(message); },
    whenIdle() { return idle.promise; },
  };
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'buddy-turn-'));
  runtime.config.listBots = () => [runtime.config.getBot('bot-a')];
  runtime.config.getEffectiveSettings = () => ({ reply: { enabled: true } });
  runtime.paths = { workspaceRoot };
  ctx.agents = { async resume() { return { agent, async dispose() {} }; } };
  const host = await createBotHost({ ctx, runtime, config: {}, logger });
  const botRuntime = host.ensureRuntime('bot-a');
  const transport = createQqTransportFactory({ ctx, runtime, sdk: createFakeSdk(), logger })(botRuntime);
  t.after(async () => {
    idle.resolve();
    await transport.stop();
    await host.disposeAll();
    rmSync(workspaceRoot, { recursive: true, force: true });
  });
  await transport.start();
  const bot = transport.bot;
  const peer = 'c2c:U1';
  const record = await botRuntime.getOrCreate(peer);
  const session = { id: record.sessionId };
  const emit = (type, data) => ctx.emit('session/event', session, { type, data });
  const input = async id => {
    const previous = messages.length;
    await bot.dispatchMessage({
      message: { kind: 'c2c', content: id, messageId: id, senderId: 'U1' },
      state: {}, receivedAt: Date.now(),
      replyTarget: { scope: 'c2c', targetId: 'U1', msgId: id },
    });
    await t.waitFor(() => assert.ok(messages.length > previous));
    assert.equal(messages.length, previous + 1);
    return messages.at(-1);
  };
  const start = (turn, message) => {
    emit('turn/start', { turn });
    emit('user/message', message);
    emit('user/message', { id: 'context', source: { kind: 'runtime-context' } });
  };
  const complete = (turn, text, kind = 'completed') => {
    emit('assistant/message', { turn, step: turn, message: { content: [{ type: 'text', text }] } });
    emit('turn/end', { turn, reason: { kind } });
  };
  const a = await input('A');
  start(1, a);
  const b = await input('B');
  assert.equal(record.replyTarget.msgId, 'A');
  complete(1, 'reply A');
  for (const [turn, kind] of [[2, 'user'], [3, 'schedule'], [4, 'tool-jobs']]) {
    start(turn, { id: 'foreign-' + turn, source: { kind } });
    complete(turn, 'foreign');
  }
  start(5, b);
  complete(1, 'late A');
  complete(5, 'reply B');
  start(6, b);
  complete(6, 'duplicate B');
  start(7, await input('C'));
  emit('user/message', { id: 'mixed', source: { kind: 'user' } });
  complete(7, 'mixed');
  start(8, await input('D'));
  complete(8, 'cancelled', 'cancelled');
  await botRuntime.followup(peer, { text: 'debug' });
  start(9, messages.at(-1));
  complete(9, 'debug');
  await t.waitFor(() => assert.ok(bot.calls.length >= 2));
  assert.deepEqual(bot.calls.map(call => [call.target.msgId, call.markdown.content]),
    [['A', 'reply A'], ['B', 'reply B']]);
  await t.waitFor(() => assert.equal(transport.diagnostics().counters.replies, 2));
  assert.equal(transport.diagnostics().counters.sendReceipts, 2);
  assert.equal(transport.diagnostics().counters.sendsWithoutReceipt, 0);
  const { steps } = transport.diagnostics().context;
  assert.deepEqual(steps.map(s => s.qqTarget), [true, false, false, false, true, false, false, true, false]);
  assert.equal(steps[7].outcome, 'cancelled');
  assert.doesNotMatch(JSON.stringify(steps), /reply A|foreign|U1/);
});

test('SDK 重连后重复推送同一群消息只入箱一次，新消息照常投递', async t => {
  const { transport, delivered, ctx, log } = createRig({ settings: { reply: { enabled: true, mode: 'mention' } } });
  await transport.start();
  t.after(() => transport.stop());
  const bot = transport.bot;
  const dispatch = async id => {
    const input = {
      message: { kind: 'group', content: '相同内容', messageId: id, senderId: 'U1', groupOpenid: 'G1' },
      state: { mention: { wasMentioned: true } }, log, receivedAt: Date.now(),
      replyTarget: { scope: 'group', targetId: 'G1', msgId: id },
    };
    await bot.dispatchMessage(input);
    return input.stopped;
  };
  await dispatch('first');
  bot.emitHandlers('disconnected', { willReconnect: true });
  assert.equal(transport.ready, false);
  bot.emitHandlers('resumed');
  assert.equal(transport.ready, true);
  assert.equal(await dispatch('first'), 'deduplication');
  bot.emitHandlers('ready');
  assert.equal(await dispatch('first'), 'deduplication');
  await dispatch('second');
  await t.waitFor(() => assert.ok(delivered.length >= 2));
  assert.deepEqual(delivered.map(d => d.replyTarget.msgId), ['first', 'second']);
  assert.equal(ctx.listenerCount('session/event'), 1);
  assert.equal(transport.diagnostics().counters.received, 4);
});

test('带图消息提交失败或抛出异常时网关不再重投纯文本', async t => {
  const { transport, botRuntime } = createRig({
    settings: { reply: { enabled: true }, model: { provider: 'fixture', model: 'vision' } },
  });
  const dir = mkdtempSync(join(tmpdir(), 'buddy-image-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const localPath = join(dir, 'fixture.png');
  writeFileSync(localPath, Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  const services = {
    attachments: { saveImage: async () => ({ attachmentId: 'fixture' }) },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
  };
  botRuntime.host.ctx.get = name => services[name];
  const attempts = [];
  botRuntime.followup = async (_peer, input) => {
    attempts.push([input.replyTarget.msgId, input.imageBlocks?.length]);
    if (input.replyTarget.msgId === 'unknown') throw new Error('unknown');
    return { ok: false, error: 'rejected' };
  };
  await transport.start();
  t.after(() => transport.stop());
  const bot = transport.bot;
  for (const id of ['unknown', 'failed']) {
    bot.emitHandlers('message', {
      bot, message: { kind: 'c2c', senderId: 'U1', messageId: id, content: '看图' },
      state: { downloadedFiles: [{ contentType: 'image', localPath }] },
      replyTarget: { scope: 'c2c', targetId: 'U1', msgId: id },
    });
    await t.waitFor(() => assert.ok(bot.calls.some(call => call.target.msgId === id)));
  }
  assert.deepEqual(attempts, [['unknown', 1], ['failed', 1]]);
  assert.equal(bot.calls.length, 2);
});

test('群聊采样只关联原输入，跨回合乱序返回的回执分别计数且不含原始标识', async t => {
  const { transport, botRuntime, ctx, delivered } = createRig({ settings: { reply: { enabled: true, mode: 'mention' } } });
  const h = await createHarness({ deps: { getHost: () => ({ runtimeOf: () => ({ transport }) }) } });
  t.after(() => h.close());
  t.after(() => transport.stop());
  const bot = h.config.createBot({ name: '回执测试' });
  const root = '/api/bots/' + bot.id;
  const probe = root + '/inbound-probe';
  await h.loginOk();
  await transport.start();
  const first = Promise.withResolvers();
  t.after(() => first.resolve({}));
  const sdk = transport.bot;
  sdk.send = async opts => {
    if (opts.target.msgId === 'private-first') return first.promise;
    if (opts.target.msgId === 'private-second') throw new Error('private-timeout');
    return {};
  };
  const record = await botRuntime.getOrCreate('group:private-group');
  const routes = record.replyRoutes = createReplyRoutes();
  const dispatch = id => sdk.dispatchMessage({
    message: { kind: 'group', content: 'PROBE_123', messageId: id, groupOpenid: 'private-group', senderId: 'private-sender' },
    state: { mention: { wasMentioned: true } }, receivedAt: Date.now(),
    replyTarget: { scope: 'group', targetId: 'private-group', msgId: id },
  });
  const emit = (type, data) => ctx.emit('session/event', { id: record.sessionId }, { type, data });
  const reply = (turn, target) => {
    const id = 'private-input-' + turn;
    routes.register(id, target);
    emit('turn/start', { turn });
    emit('user/message', { id, source: { kind: 'user' } });
    emit('assistant/message', { turn, step: 1, message: { content: [{ type: 'text', text: 'private-reply' }] } });
    emit('turn/end', { turn, reason: { kind: 'completed' } });
  };
  assert.equal((await h.request('POST', probe, { body: { scope: 'group', marker: 'PROBE_123' } })).data.status, 'armed');
  await dispatch('private-first');
  await dispatch('private-second');
  await t.waitFor(() => assert.equal(delivered.length, 2));
  reply(1, delivered[1].replyTarget);
  assert.equal((await h.request('GET', probe)).data.sample.turnRef, undefined);
  reply(2, delivered[0].replyTarget);
  reply(3, { ...delivered[1].replyTarget, msgId: 'private-third' });
  await dispatch('private-second');
  assert.equal((await h.request('GET', probe)).data.sample.duplicateDrops, 0);
  await dispatch('private-first');
  const capture = await h.request('GET', probe);
  assert.equal(capture.data.sample.duplicateDrops, 1);
  assert.equal(delivered.length, 2);
  assert.deepEqual(capture.data.sample.turnRef, { session: 1, turn: 2 });
  assert.doesNotMatch(capture.text, /private-|PROBE_123|[a-f0-9]{64}/);
  await t.waitFor(() => assert.ok(transport.diagnostics().context.turns[2].delivery.finishedAt));
  const pending = transport.diagnostics().context.turns[1].delivery;
  assert.equal(pending.finishedAt, null);
  first.resolve({ id: 'private-receipt' });
  await t.waitFor(() => assert.ok(transport.diagnostics().context.turns[1].delivery.finishedAt));
  const summary = await h.request('GET', root + '/diagnostics');
  const { turns } = summary.data.context;
  assert.deepEqual(turns.map(({ delivery: d }) => [d.receipts, d.withoutReceipt, d.failed, d.unknown]),
    [[0, 0, 0, 1], [1, 0, 0, 0], [0, 1, 0, 0]]);
  assert.ok(turns.every(t => t.scope === 'group' && t.delivery.kind === 'assistant'));
  assert.equal(summary.data.counters.unknownDeliveries, 1);
  assert.equal(pending.finishedAt, null, '历史快照不应被晚到的回执修改');
  assert.doesNotMatch(summary.text, /private-|PROBE_123/);
});

test('真实 SDK 等待每轮结束，同群多位成员排队时各自保留发送者和原消息', async t => {
  const sdk = await import('@tencent-connect/qqbot-nodejs');
  const { dispatchEvent } = await import('@tencent-connect/qqbot-nodejs/protocol');
  class OfflineBot extends sdk.QQBot {
    async start() { await this.emit('ready'); }
    stop() {}
    async send() { throw new Error('unexpected send'); }
  }
  const { transport, botRuntime, delivered } = createRig({
    sdk: { ...sdk, QQBot: OfflineBot },
    cfg: { maxQueue: 2 },
    settings: { reply: { enabled: true, mode: 'mention' } },
  });
  const waits = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  botRuntime.whenIdle = async peer => {
    if (peer === 'group:G1') await waits[calls++]?.promise;
  };
  await transport.start();
  t.after(async () => { for (const wait of waits) wait.resolve(); await transport.stop(); });
  const bot = transport.bot;
  const dispatch = (id, group = 'G1') => {
    const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      id, group_openid: group, author: { member_openid: 'user-' + id }, content: '<@app-1> ask-' + id,
    }, 'app-1');
    return bot.handleInboundMessage(msg);
  };
  const first = dispatch('a');
  await t.waitFor(() => assert.equal(calls, 1));
  const second = dispatch('b');
  await dispatch('elsewhere', 'G2');
  assert.deepEqual(delivered.map(d => d.replyTarget.msgId), ['a', 'elsewhere']);
  waits[0].resolve();
  await first;
  await t.waitFor(() => assert.equal(calls, 2));
  // b 是从空队列接手的最后一个等待者。此时 c、d 仍须排队，超出上限的 e 丢弃。
  const third = dispatch('c');
  const fourth = dispatch('d');
  await dispatch('e');
  assert.equal(calls, 2);
  waits[1].resolve();
  await Promise.all([second, third, fourth]);
  assert.deepEqual(delivered.map(d => [d.senderId, d.replyTarget.msgId, d.recallQuery]),
    ['a', 'elsewhere', 'b', 'c', 'd'].map(id => ['user-' + id, id, 'ask-' + id]));
  await bot.emit('disconnected', { willReconnect: true });
  await bot.emit('resumed');
  await dispatch('b');
  assert.equal(calls, 4);

  // 旧连接的首条正在准备会话，另一条已经排队。重启后两条都不能交给新连接。
  const preparing = Promise.withResolvers();
  const create = botRuntime.getOrCreate;
  let started = 0;
  botRuntime.getOrCreate = async peer => {
    started++;
    await preparing.promise;
    return create(peer);
  };
  const preparingMessage = dispatch('preparing');
  await t.waitFor(() => assert.equal(started, 1));
  const queuedMessage = dispatch('waiting');
  await new Promise(resolve => setImmediate(resolve));
  await transport.stop();
  await transport.start();
  const received = transport.diagnostics().counters.received;
  preparing.resolve();
  await Promise.all([preparingMessage, queuedMessage, dispatch('stale')]);
  assert.equal(transport.diagnostics().counters.received, received);
  assert.equal(delivered.length, 5);
  assert.equal(started, 1);
});

test('自适应批次逐条重放：换实例后过滤已入箱的历史和当前消息', async t => {
  const { transport, delivered } = createRig({
    settings: { reply: { enabled: true, mode: 'adaptive', debounceMs: 0, cooldownMs: 0 } },
  });
  await transport.start();
  t.after(() => transport.stop());
  const dispatch = async id => {
    const ctx = {
      message: { kind: 'group', content: id + '?', messageId: id, groupOpenid: 'G1', senderId: 'U1' },
      state: {},
      replyTarget: { scope: 'group', targetId: 'G1', msgId: id },
    };
    await transport.bot.dispatchMessage(ctx);
    return ctx.stopped;
  };
  await dispatch('earlier');
  await dispatch('last');
  await t.waitFor(() => assert.equal(delivered.length, 1));
  assert.match(delivered[0].text, /earlier\?/);
  await transport.stop();
  await transport.start();
  for (const id of ['earlier', 'last']) assert.equal(await dispatch(id), 'deduplication');
  assert.equal(await dispatch('fresh'), 'frequency:adaptive');
  await t.waitFor(() => assert.equal(delivered.at(-1).replyTarget.msgId, 'fresh'));
  assert.deepEqual(delivered.map(d => d.replyTarget.msgId), ['last', 'fresh']);
});

async function sdkInboundRig(t, options = {}) {
  const sdk = await import('@tencent-connect/qqbot-nodejs');
  const { dispatchEvent } = await import('@tencent-connect/qqbot-nodejs/protocol');
  class OfflineBot extends sdk.QQBot {
    async start() { await this.emit('ready'); }
    stop() {}
    async send() { throw new Error('unexpected send'); }
  }
  const rig = createRig({
    ...options,
    sdk: { ...sdk, QQBot: OfflineBot, typingIndicator: () => (_, next) => next() },
    settings: { reply: { enabled: true, c2cEnabled: true, mode: 'mention' } },
  });
  await rig.transport.start();
  t.after(() => rig.transport.stop());
  return { ...rig, dispatchEvent };
}

test('机器人头像仅采用当前应用 READY 的机器人身份', async t => {
  const seen = [];
  const { transport, log } = createRig({ members: { avatars: { rememberBot: (...args) => seen.push(args) } } });
  await transport.start();
  t.after(() => transport.stop());
  const user = { bot: true, avatar: 'https://q.qlogo.cn/fixture-self' };
  transport.bot.emitHandlers('ready', { app_id: 'other', user });
  transport.bot.emitHandlers('ready', { user: { ...user, bot: false } });
  transport.bot.emitHandlers('ready', { app_id: 'app-1', user });
  assert.deepEqual(seen, [['bot-1', 'app-1', user.avatar]]);
  assert.doesNotMatch(JSON.stringify(log.entries), /fixture-self/);
});

test('群友头像只收录已放行且作者身份一致的群消息', async t => {
  const seen = [];
  const members = {
    upsert: input => ({ ...input, id: 7 }),
    avatars: { remember: (...args) => seen.push(args) },
  };
  const { transport, delivered, dispatchEvent, log } = await sdkInboundRig(t, {
    members, cfg: { access: { groupMode: 'allowlist', groupAllow: ['G1'] } },
  });
  const avatar = 'https://q.qlogo.cn/fixture-private';
  for (const [id, group] of [['deny', 'G2'], ['mismatch', 'G1'], ['good', 'G1']]) {
    const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      id, group_openid: group, content: '<@app-1> test', author: { member_openid: 'M1', avatar },
    }, 'app-1');
    if (id === 'mismatch') msg.senderId = 'M2';
    await transport.bot.handleInboundMessage(msg);
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0].openid, 'M1');
  assert.deepEqual(seen[0].slice(1), ['app-1', avatar]);
  assert.equal(delivered.length, 1);
  assert.doesNotMatch(JSON.stringify([delivered, log.entries]), /fixture-private/);
});

test('SDK 1.1 作者对象在缺少旧群成员字段时保留身份和昵称', async t => {
  const { transport, delivered, dispatchEvent } = await sdkInboundRig(t);
  const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'at', group_openid: 'G1', content: '<@app-1> test',
    author: { member_openid: 'M1', username: '小林', bot: false, avatar: 'avatar-private' },
  }, 'app-1');
  assert.equal(msg.author.id, msg.senderId);
  assert.equal(msg.author.name, msg.senderName);
  for (const key of ['senderId', 'senderName', 'senderIsBot']) delete msg[key];
  await transport.bot.handleInboundMessage(msg);
  assert.equal(delivered[0].senderId, 'M1');
  assert.match(delivered[0].text, /小林/);
  assert.doesNotMatch(delivered[0].text, /avatar-private/);
  const { msg: reply } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'reply', group_openid: 'G1', content: '<@app-1> follow',
    author: { member_openid: 'M2', username: '小周' }, message_scene: { ext: ['ref_msg_idx=at'] },
  }, 'app-1');
  await transport.bot.handleInboundMessage(reply);
  assert.equal(delivered[1].senderId, 'M2');
  assert.match(delivered[1].text, /小林.*test.*小周.*follow/s);
  assert.equal(delivered[1].replyTarget.msgId, 'reply');
  await transport.bot.handleInboundMessage({ ...reply, messageId: 'conflict', senderId: 'M3' });
  assert.equal(delivered.length, 2);
});

test('SDK 1.1 私聊附件排在文字后或连续单发，图片和 QQ 转写均只入箱一次', async t => {
  const { transport, botRuntime, delivered, dispatchEvent } = await sdkInboundRig(t);
  const dispatch = (id, content, attachments) => {
    const { msg } = dispatchEvent('C2C_MESSAGE_CREATE', {
      id, author: { user_openid: 'U1' }, content, attachments,
    }, 'app-1');
    assert.equal(msg.author.id, 'U1');
    if (id.startsWith('media')) delete msg.senderId;
    return transport.bot.handleInboundMessage(msg);
  };
  const photo = { content_type: 'image/png', filename: 'fixture.png', url: '' };
  const voice = { content_type: 'audio/silk', asr_refer_text: '转写样本', url: '' };
  for (const prefix of ['mixed', 'media']) {
    const gate = Promise.withResolvers();
    botRuntime.whenIdle = () => gate.promise;
    const before = delivered.length;
    const active = dispatch(prefix, 'active');
    await t.waitFor(() => assert.equal(delivered.length, before + 1));
    const batch = prefix === 'mixed' ? [dispatch('text', '说明')] : [];
    batch.push(dispatch(prefix + '-photo', '', [photo]), dispatch(prefix + '-voice', '', [voice]));
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await Promise.all([active, ...batch]);
    assert.equal(delivered.length, before + 2);
    const result = delivered.at(-1);
    assert.equal(result.senderId, 'U1');
    assert.equal(result.replyTarget.targetId, 'U1');
    assert.equal(result.replyTarget.msgId, prefix === 'mixed' ? 'text' : 'media-photo');
    assert.equal(result.text.match(/fixture\.png/g)?.length, 1);
    assert.equal(result.text.match(/转写样本/g)?.length, 1);
    assert.match(result.recallQuery, /转写样本/);
    await transport.stop();
    await transport.start();
    await dispatch(prefix + '-voice', '', [voice]);
    await dispatch(prefix + '-photo', '', [photo]);
    assert.equal(delivered.length, before + 2);
  }
});

for (const card of [false, true]) test('私聊合并逐条重放：首条为' + (card ? '卡片' : '文本') + '，后续为文字', async t => {
  const sdk = await import('@tencent-connect/qqbot-nodejs');
  const { dispatchEvent } = await import('@tencent-connect/qqbot-nodejs/protocol');
  class OfflineBot extends sdk.QQBot {
    async start() { await this.emit('ready'); }
    stop() {}
    async send() { throw new Error('unexpected send'); }
  }
  const { transport, botRuntime, delivered } = createRig({
    sdk: { ...sdk, QQBot: OfflineBot, typingIndicator: () => (_, next) => next() },
    settings: { reply: { enabled: true, c2cEnabled: true } },
  });
  const gate = Promise.withResolvers();
  botRuntime.whenIdle = () => gate.promise;
  await transport.start();
  t.after(async () => { gate.resolve(); await transport.stop(); });
  const dispatch = id => {
    const { msg } = dispatchEvent('C2C_MESSAGE_CREATE', {
      id, author: { user_openid: 'U1' }, content: id,
    }, 'app-1');
    if (card && id === 'first') Object.assign(msg, { content: '', msgType: 3 });
    return transport.bot.handleInboundMessage(msg);
  };
  const active = dispatch('active');
  await t.waitFor(() => assert.equal(delivered.length, 1));
  const next = [dispatch('first'), dispatch('second')];
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  await Promise.all([active, ...next]);
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].text, card ? /卡片.*\nsecond/s : /first\nsecond/);
  await transport.stop();
  await transport.start();
  for (const id of ['first', 'second', 'fresh']) await dispatch(id);
  assert.deepEqual(delivered.map(d => d.replyTarget.msgId), ['active', 'first', 'fresh']);
});

test('自适应批次准备会话期间停机，不提交旧批次，换实例后允许重投', async t => {
  const { transport, botRuntime, delivered } = createRig({
    settings: { reply: { enabled: true, mode: 'adaptive', debounceMs: 0 } },
  });
  const gate = Promise.withResolvers();
  const create = botRuntime.getOrCreate;
  let preparing = false;
  botRuntime.getOrCreate = async peer => {
    preparing = true;
    await gate.promise;
    return create(peer);
  };
  const dispatch = () => transport.bot.dispatchMessage({
    message: { kind: 'group', content: 'test?', messageId: 'pending', groupOpenid: 'G1', senderId: 'U1' },
    state: {}, replyTarget: { scope: 'group', targetId: 'G1', msgId: 'pending' },
  });
  await transport.start();
  t.after(async () => { gate.resolve(); await transport.stop(); });
  await dispatch();
  await t.waitFor(() => assert.ok(preparing));
  await transport.stop();
  await transport.start();
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered.length, 0);
  await dispatch();
  await t.waitFor(() => assert.equal(delivered.length, 1));
});

test('自适应批次接管后移除对方已处理的末条，正文和回复目标都归剩余消息', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO bots(id,name,created_at,updated_at) VALUES ('bot-1','fixture',0,0)");
  const { transport, delivered, botRuntime } = createRig({
    db, settings: { reply: { enabled: true, mode: 'adaptive', debounceMs: 0 } },
  });
  const writer = createReplayGuard({ db, botId: 'bot-1' });
  const open = botRuntime.getOrCreate;
  botRuntime.getOrCreate = async peer => {
    botRuntime.getOrCreate = open;
    await writer.submit('app-1', peer, 'old', async () => ({ ok: true }));
    return open(peer);
  };
  await transport.start();
  t.after(() => transport.stop());
  for (const id of ['new', 'old']) await transport.bot.dispatchMessage({
    message: { kind: 'group', content: id + '?', messageId: id, groupOpenid: 'G1', senderId: 'user-' + id },
    state: {}, replyTarget: { scope: 'group', targetId: 'G1', msgId: id },
  });
  await t.waitFor(() => assert.equal(delivered.length, 1));
  assert.equal(delivered[0].replyTarget.msgId, 'new');
  assert.equal(delivered[0].senderId, 'user-new');
  assert.doesNotMatch(delivered[0].text, /old/);
});

test('私聊合并写权交接：逐条核对首尾和整批重复，不复用被过滤的目标', async t => {
  const sdk = await import('@tencent-connect/qqbot-nodejs');
  const { dispatchEvent } = await import('@tencent-connect/qqbot-nodejs/protocol');
  class OfflineBot extends sdk.QQBot {
    async start() { await this.emit('ready'); }
    stop() {}
    async send() { throw new Error('unexpected send'); }
  }
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO bots(id,name,created_at,updated_at) VALUES ('bot-1','fixture',0,0)");
  const { transport, botRuntime, delivered } = createRig({
    db, sdk: { ...sdk, QQBot: OfflineBot, typingIndicator: () => (_, next) => next() },
    settings: { reply: { enabled: true, c2cEnabled: true } },
  });
  const writer = createReplayGuard({ db, botId: 'bot-1' });
  await transport.start();
  t.after(() => transport.stop());
  for (const [user, old] of [['left', ['a']], ['right', ['c']], ['all', ['a', 'b', 'c']]]) {
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    botRuntime.whenIdle = () => { entered.resolve(); return gate.promise; };
    const dispatch = id => {
      const { msg } = dispatchEvent('C2C_MESSAGE_CREATE', {
        id, author: { user_openid: user }, content: id,
      }, 'app-1');
      return transport.bot.handleInboundMessage(msg);
    };
    const active = dispatch('active');
    await entered.promise;
    const batch = ['a', 'b', 'c'].map(dispatch);
    await new Promise(resolve => setImmediate(resolve));
    await writer.submit('app-1', 'c2c:' + user, old, async () => ({ ok: true }));
    gate.resolve();
    await Promise.all([active, ...batch]);
  }
  assert.deepEqual(delivered.filter(d => d.replyTarget.msgId !== 'active')
    .map(d => [d.peer, d.replyTarget.msgId, d.text]), [['c2c:left', 'b', 'b\nc'], ['c2c:right', 'a', 'a\nb']]);
});
