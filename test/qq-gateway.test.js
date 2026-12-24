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
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promises as dns } from 'node:dns';
import { createHash } from 'node:crypto';

import { createReplayGuard } from '../lib/qq/replay.js';
import { cleanupExpiredMedia } from '../lib/qq/media-cleaner.js';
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
  sdk = createFakeSdk(), cfg, readyTimeoutMs, memoryCollector, members, flow, db, cwd, onNodeComparison, onReportComparison, nodeQuoteEntries, nodeMessageEntries,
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
  if (cwd) botRuntime.cwd = cwd;
  const factory = createQqTransportFactory({ ctx, runtime, logger: log, sdk, onNodeComparison, onReportComparison, nodeQuoteEntries, nodeMessageEntries,
    ...(readyTimeoutMs ? { readyTimeoutMs } : {}) });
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
  // 引用库按每次入站的会话绑定，首条消息到达时构造 SDK quoteRef。
  await instance.dispatchMessage({
    message: { kind: 'group', groupOpenid: 'G', senderId: 'S', messageId: 'fixture', content: '路过' },
    state: {}, receivedAt: Date.now(), replyTarget: { scope: 'group', targetId: 'G', msgId: 'fixture' },
  });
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
  assert.deepEqual(upserts[0], { botId: 'bot-1', peerScope: 'group:G-M', openid: 'U-M', nickname: '阿岚' });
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

test('发言人提及头像时随消息登记，明确否定和默认仅本人模式下的第三方目标无权读取', async t => {
  const members = {
    upsert: input => ({ ...input, id: 7 }),
    avatars: { remember: () => 'opaque' },
  };
  const { transport, delivered, dispatchEvent } = await sdkInboundRig(t, { members });
  for (const content of ['看看我的头像', '我的头像是谁', '不要读取我的头像', '看看他的头像', '我换了头像', '别人说我头像像杰洛特', '用我的头像画一张水彩', '不要用我的头像画图']) {
    const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      id: 'msg-' + delivered.length, group_openid: 'G1', content: '<@app-1> ' + content,
      author: { member_openid: 'user', avatar: 'https://q.qlogo.cn/private' },
    }, 'app-1');
    await transport.bot.handleInboundMessage(msg);
  }
  assert.deepEqual(delivered.map(m => Boolean(m.senderAvatar)), [true, true, false, false, true, true, true, false]);
  assert.deepEqual(delivered.filter(m => m.senderAvatar).map(m => m.senderAvatar.forDrawing), [false, false, false, false, true]);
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

test('SDK 1.1 群图下载后按本人和消息索引恢复，引用无附件不重取网络', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-recent-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const { transport, botRuntime, runtime, delivered, dispatchEvent } = await sdkInboundRig(t, { cwd });
  runtime.config.resolveProfile = () => ({profile:{id:'profile'}});
  botRuntime.readSettingsFor = () => ({
    imagegen: {source:'native', baseUrl:'https://example.org/v1', apiKey:'fixture', model:'paint'},
    tools: {capabilities:{image_edit:true}},
  });
  const data = Buffer.from('89504e470d0a1a0a0000000d', 'hex');
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(data));
  const dispatch = (id, sender, text, ext, attachments) => {
    const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      id, group_openid:'G1', content:'<@app-1> ' + text, author:{member_openid:sender},
      message_scene:{ext}, attachments,
    }, 'app-1');
    return transport.bot.handleInboundMessage(msg);
  };
  await dispatch('first','M1','记住这张', ['msg_idx=picture'], [
    {content_type:'image/png',filename:'fixture.png',url:'https://q.qpic.cn/fixture.png'},
  ]);
  await dispatch('second','M2','把刚才那张图改成你',['ref_msg_idx=picture']);
  await dispatch('third','M1','把这个改成你',['ref_msg_idx=picture']);
  await dispatch('fourth','M1','把刚才那张图改成你',[]);
  assert.equal(fetch.mock.callCount(),1);
  assert.equal(delivered.length,4);
  const [first,other,reply,last] = delivered.map(item => item.referenceFiles);
  assert.equal(first[0].sha256,createHash('sha256').update(data).digest('hex'));
  assert.deepEqual(other,[]);
  assert.match(reply[0].label,/近期恢复/);
  assert.match(last[0].label,/最近第1条/);
  assert.equal(reply[0].path,first[0].path);
  assert.equal(last[0].sha256,first[0].sha256);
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

test('手机引用未触发回复的群图，原消息不下载，换档和新会话不取图，本人连续引用只下载一次', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-skipped-photo-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { transport, botRuntime, runtime, delivered, dispatchEvent } = await sdkInboundRig(t, { cwd });
  let profile = 'initial', epoch = 0;
  runtime.config.resolveProfile = () => ({ profile: { id: profile } });
  botRuntime.readEpoch = () => epoch;
  botRuntime.readSettingsFor = () => ({
    imagegen: { source: 'native', baseUrl: 'https://example.org/v1', apiKey: 'fixture', model: 'paint' },
    tools: { capabilities: { image_edit: true } },
  });
  const url = 'https://q.qpic.cn/photo.png?key=hidden';
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex')));
  const dispatch = (id, original = false) => {
    const {msg} = dispatchEvent(original ? 'GROUP_MESSAGE_CREATE' : 'GROUP_AT_MESSAGE_CREATE', {
      id, group_openid: 'G1', author: {member_openid: 'M1'}, content: original ? '' : '<@app-1> 把这个改成你',
      message_scene: { ext: [original ? 'msg_idx=photo' : 'ref_msg_idx=photo'] },
      ...(original ? { attachments: [{content_type:'image/png',url}] }
        : {message_type:103, msg_elements:[{msg_idx:'photo',content:'[图片]'}]}),
    }, 'app-1');
    return transport.bot.handleInboundMessage(msg);
  };
  await dispatch('skipped',true);
  assert.equal(delivered.length,0);
  profile='else';
  await dispatch('other-profile');
  profile='initial'; epoch=1;
  await dispatch('other-session');
  assert.equal(fetch.mock.callCount(),0);
  epoch=0;
  await dispatch('first');
  assert.equal(fetch.mock.callCount(),1);
  const first = delivered.at(-1).referenceFiles[0];
  assert.ok(first.path);
  assert.doesNotMatch(delivered.at(-1).text,/hidden|qpic/);
  await dispatch('repeat');
  assert.equal(fetch.mock.callCount(),1);
  assert.equal(delivered.at(-1).referenceFiles[0].path,first.path);
});

test('SDK 1.1 引用冲突只下载场景唯一匹配的图，歧义和影子附件不下载，原消息只投递一次', async t => {
  const { original, samples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-quote-selection-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { transport, delivered, dispatchEvent } = await sdkInboundRig(t, { cwd });
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  const downloads = [];
  t.mock.method(globalThis, 'fetch', async url => {
    downloads.push(new URL(url).searchParams.get('fileid') === 'A' ? 'A' : 'other');
    return new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  });
  const cases = [original[2], original[3], samples.find(s => s.label === '同索引异图'), original[14]];
  for (const [i, sample] of cases.entries()) {
    const id = 'current-' + i;
    const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      ...structuredClone(sample.event), id, content: '<@app-1> 示例', group_openid: 'group-' + i,
    }, 'app-1');
    await transport.bot.handleInboundMessage(msg);
    assert.equal(delivered.length, i + 1);
    const result = delivered.at(-1);
    assert.equal(result.replyTarget.msgId, id);
    assert.equal(result.replyTarget.targetId, 'group-' + i);
    assert.equal(result.referenceFiles?.length ?? 0, i < 2 ? 1 : 0);
    assert.ok(!/synthetic|rkey|fileid|multimedia/.test(result.text));
  }
  assert.deepEqual(downloads, ['A', 'A']);
});

test('SDK 1.1 节点影子开启、统计失败与关闭时下载、引用和投递一致', async t => {
  const { original, nodeSamples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-shadow-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  const downloads = [];
  t.mock.method(globalThis, 'fetch', async url => {
    downloads.push(new URL(url).searchParams.get('fileid') === 'A' ? 'A' : 'other');
    return new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  });
  const observations = [], reports = [];
  const cases = [original[3], original[6], original[14], nodeSamples[0]];
  let control;
  for (const onNodeComparison of [undefined, stats => observations.push(stats), () => { throw Error('test'); }]) {
    const start = downloads.length;
    const rig = await sdkInboundRig(t, {
      cwd, onNodeComparison, onReportComparison: onNodeComparison ? stats => reports.push(stats) : undefined,
    });
    for (const [i, sample] of cases.entries()) {
      const { msg } = rig.dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
        ...structuredClone(sample.event), id: 'event-' + i, group_openid: 'group-' + i, content: '<@app-1> 示例',
      }, 'app-1');
      await rig.transport.bot.handleInboundMessage(msg);
    }
    assert.equal(rig.delivered.length, cases.length);
    const result = {
      downloads: downloads.slice(start),
      deliveries: rig.delivered.map(m => [m.replyTarget.msgId, m.replyTarget.targetId, m.referenceFiles?.length || 0]),
    };
    if (!control) control = result;
    else assert.deepEqual(result, control);
  }
  assert.deepEqual(control.downloads, ['A']);
  assert.deepEqual(observations.map(o => o.reason), ['matched', 'nested-only', 'matched', 'duplicate']);
  assert.deepEqual(reports.map(r => [r.current, r.shadow]), [[0, 1], [0, 1]]);
  assert.ok(!/synthetic|fileid|rkey|group-|event-|示例/.test(JSON.stringify(observations)));
});

test('SDK 1.1 引用边界不下载同索引异作者、转发或卡片预览，直附图和明确外层引用仍可下载', async t => {
  const { nodeSamples, boundarySamples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-boundaries-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const rig = await sdkInboundRig(t, { cwd });
  rig.runtime.config.resolveProfile = () => ({ profile: { id: 'fixture' } });
  rig.botRuntime.readEpoch = () => 1;
  rig.botRuntime.readSettingsFor = rig.botRuntime.settingsFor;
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  const downloads = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const alias = new URL(url).searchParams.get('fileid');
    downloads.push(['A', 'B'].includes(alias) ? alias : '?');
    return new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  });
  const cases = [...nodeSamples.filter(s => ['author-conflict', 'forward', 'preview'].includes(s.nodeReason)),
    ...boundarySamples];
  for (const [i, sample] of cases.entries()) {
    const dispatch = async (event, prior) => {
      const { msg } = rig.dispatchEvent(prior ? 'GROUP_MESSAGE_CREATE' : 'GROUP_AT_MESSAGE_CREATE', {
        ...structuredClone(event), group_openid: 'group-' + i, id: (prior ? 'prior-' : 'current-') + i,
        content: prior ? event.content : '<@app-1> 示例',
      }, 'app-1');
      await rig.transport.bot.handleInboundMessage(msg);
    };
    const start = downloads.length;
    if (sample.prior) await dispatch(sample.prior, true);
    await dispatch(sample.event, false);
    assert.equal(rig.delivered.length, i + 1);
    const result = rig.delivered.at(-1);
    assert.equal(result.replyTarget.msgId, 'current-' + i);
    assert.equal(result.replyTarget.targetId, 'group-' + i);
    const expected = sample.target === 'A' ? ['A'] : sample.event.attachments?.length ? ['B'] : [];
    assert.deepEqual(downloads.slice(start), expected, sample.label);
    assert.equal(result.referenceFiles.length, expected.length);
    assert.ok(!/synthetic|fileid|rkey/.test(result.text));
  }
});

test('SDK 1.1 内联图文影子只观察顺序，不改变下载和素材编号', async t => {
  const { inlineSamples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-inline-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const alias = url => new URL(url).searchParams.get('fileid') === 'A' ? 'A' : 'B';
  const downloads = [], stats = [];
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  t.mock.method(globalThis, 'fetch', async url => {
    downloads.push(alias(url));
    return new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  });
  for (const onNodeComparison of [undefined, summary => stats.push(summary)]) {
    const rig = await sdkInboundRig(t, { cwd, onNodeComparison });
    for (const [i, { event }] of inlineSamples.slice(0, 2).entries()) {
      const { msg } = rig.dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
        ...structuredClone(event), id: 'event-' + i, content: '<@app-1> ' + event.content,
      }, 'app-1');
      const start = downloads.length;
      await rig.transport.bot.handleInboundMessage(msg);
      assert.equal(rig.delivered.length, i + 1);
      assert.deepEqual(downloads.slice(start), ['A', 'B']);
      const files = rig.delivered.at(-1).referenceFiles;
      assert.deepEqual(files.map(f => alias(f.url)), ['A', 'B']);
      assert.ok(files.every(f => f.source === (i ? '引用' : '本条')));
    }
  }
  assert.deepEqual(stats.map(s => [s.positioned, s.reversed]), [[2, 1], [2, 1]]);
});

test('SDK 1.1 贴纸影子不重复下载，缺图不补位，引用和本条图各自编号', async t => {
  const { faceSamples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-sticker-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const stats = [];
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex')));
  const cases = [
    ['贴纸无附件', []], ['引用贴纸', ['引用']], ['贴纸与显式标签', ['本条']],
    ['显式标签与贴纸', ['本条']], ['贴纸和截图逆序', ['本条', '本条']],
  ];
  for (const onNodeComparison of [undefined, summary => stats.push(summary)]) {
    const rig = await sdkInboundRig(t, { cwd, onNodeComparison });
    for (const [i, [label, expected]] of cases.entries()) {
      const { event } = faceSamples.find(s => s.label === label);
      const { msg } = rig.dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
        ...structuredClone(event), id: 'event-' + i, content: '<@app-1> ' + event.content,
      }, 'app-1');
      const before = fetch.mock.callCount();
      await rig.transport.bot.handleInboundMessage(msg);
      assert.equal(fetch.mock.callCount() - before, expected.length);
      assert.equal(rig.delivered.length, i + 1);
      const delivery = rig.delivered.at(-1);
      assert.equal(delivery.replyTarget.msgId, 'event-' + i);
      assert.deepEqual(delivery.referenceFiles.map(f => f.source), expected);
    }
  }
  assert.deepEqual(stats.map(s => [s.stickers, s.linkedStickers, s.positioned]), [
    [1, 0, 0], [1, 1, 1], [1, 0, 1], [1, 0, 1], [1, 1, 2],
  ]);
});

test('SDK 1.1 转发内旧提及和关键词不触发，保留本条前言、事件与结构化提及', async t => {
  const rig = await sdkInboundRig(t);
  rig.botRuntime.settingsFor = () => ({
    reply: { enabled: true, mode: 'mention', keywords: ['触发词'] },
  });
  const record = text => '[群聊的聊天记录]\n=== 消息 1 ===\n[消息内容] ' + text;
  const cases = [
    [record('<@app-1> /help'), false],
    [record('触发词'), false],
    ['<@app-1> 看看\n' + record('记录'), true],
    ['触发词\n' + record('记录'), true],
    [record('记录'), true, 'GROUP_AT_MESSAGE_CREATE'],
    [record('记录'), true, 'GROUP_MESSAGE_CREATE', [{ is_you: true }]],
    ['只是提到[群聊的聊天记录]而已 <@app-1>', true],
    ['[示例的聊天记录]\r\n=== 消息 1 ===\r\n[消息内容] <@!app-1>', false],
  ];
  const delivered = [];
  for (const [i, [content, expected, type = 'GROUP_MESSAGE_CREATE', mentions]] of cases.entries()) {
    const id = 'forward-' + i;
    const { msg } = rig.dispatchEvent(type, { id, content, mentions,
      author: { member_openid: 'user' }, group_openid: 'group-' + i, message_type: 102 }, 'app-1');
    await rig.transport.bot.handleInboundMessage(msg);
    if (expected) delivered.push(id);
  }
  assert.deepEqual(rig.delivered.map(item => item.replyTarget.msgId), delivered);
  assert.match(rig.delivered[0].text, /看看[\s\S]*转发内容开始[\s\S]*作者 .*记录/);
});

test('SDK 1.1 转发影子不下载记录图片，保留直附图与转发者投递目标', async t => {
  const { recordSamples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-forward-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const stats = [], downloads = [];
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  t.mock.method(globalThis, 'fetch', async url => {
    downloads.push(new URL(url).searchParams.get('fileid') === 'B' ? 'B' : 'other');
    return new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  });
  for (const onNodeComparison of [undefined, summary => stats.push(summary)]) {
    const rig = await sdkInboundRig(t, { cwd, onNodeComparison });
    for (const [i, { event }] of recordSamples.entries()) {
      const id = 'forward-' + i;
      const { msg } = rig.dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
        ...structuredClone(event), id, group_openid: 'group-' + i,
      }, 'app-1');
      const start = downloads.length;
      await rig.transport.bot.handleInboundMessage(msg);
      assert.equal(rig.delivered.length, i + 1);
      const delivery = rig.delivered.at(-1);
      assert.equal(delivery.replyTarget.msgId, id);
      assert.equal(delivery.replyTarget.targetId, 'group-' + i);
      assert.deepEqual(downloads.slice(start), event.attachments?.length ? ['B'] : []);
      assert.equal(delivery.referenceFiles.length, event.attachments?.length ?? 0);
      assert.ok(!/synthetic|rkey|fileid|multimedia/.test(delivery.text));
    }
  }
  assert.deepEqual(stats.map(r => r.records), recordSamples.map(s => s.record.records));
  assert.ok(!/记录作者|旧命令|rkey|synthetic/.test(JSON.stringify(stats)));
});

test('SDK 1.1 卡片只下载独立直附图，影子开关不改变投递或素材顺序', async t => {
  const { cardSamples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-card-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const stats = [], downloads = [];
  const alias = url => new URL(url).searchParams.get('fileid');
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  t.mock.method(globalThis, 'fetch', async url => {
    downloads.push(alias(url));
    return new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  });
  for (const onNodeComparison of [undefined, summary => stats.push(summary)]) {
    const rig = await sdkInboundRig(t, { cwd, onNodeComparison });
    for (const [i, { label, event, card }] of cardSamples.entries()) {
      const id = 'card-' + i;
      const { msg } = rig.dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
        ...structuredClone(event), id, group_openid: 'group-' + i,
      }, 'app-1');
      const start = downloads.length;
      await rig.transport.bot.handleInboundMessage(msg);
      assert.equal(rig.delivered.length, i + 1, label);
      const delivery = rig.delivered.at(-1);
      assert.equal(delivery.replyTarget.msgId, id);
      assert.equal(delivery.replyTarget.targetId, 'group-' + i);
      assert.deepEqual(downloads.slice(start), card.direct, label);
      assert.deepEqual(delivery.referenceFiles.map(f => alias(f.url)), card.direct, label);
      assert.ok(delivery.referenceFiles.every(f => f.source === '本条'), label);
      assert.ok(!/synthetic|rkey|fileid|multimedia/.test(delivery.text), label);
      if (event.message_type !== 102) {
        assert.match(delivery.text, /卡片/, label);
        if (card.link) assert.ok(delivery.text.includes(card.link), label);
      }
    }
  }
  assert.deepEqual(stats.map(r => r.restricted), cardSamples.map(s => s.card.restricted));
  assert.ok(!/示例标题|example\.invalid|rkey|synthetic/.test(JSON.stringify(stats)));
});

function immediateEvent(event, scope, id, target) {
  const raw = structuredClone(event);
  raw.id = id;
  raw.message_scene.ext.push('msg_idx=' + id + '-idx');
  if (scope === 'group') {
    raw.group_openid = target;
    raw.content = '<@app-1> ' + raw.content;
  } else {
    delete raw.group_openid;
    raw.author = { user_openid: target };
    for (const node of [...raw.msg_elements, ...(raw.parallel_message?.msg_nodes ?? [])]) {
      if (node.author) node.author = { user_openid: node.author.member_openid };
    }
  }
  return raw;
}

for (const scope of ['group', 'c2c']) test('SDK 1.1 单事件媒体只取一次，保留本条与引用各自的文件和空位 · ' + scope, async t => {
  const { mediaSamples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-media-position-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const stats = [], requests = [];
  const alias = url => url ? new URL(url).searchParams.get('fileid') : '-';
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  t.mock.method(globalThis, 'fetch', async url => {
    const id = alias(url);
    requests.push(id);
    if (id === 'C') return new Response(null, { status: 403 });
    return new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  });
  for (const onNodeComparison of [undefined, summary => stats.push(summary)]) {
    const rig = await sdkInboundRig(t, { cwd, onNodeComparison });
    for (const [i, { event, label, media }] of mediaSamples.entries()) {
      const id = 'positions-' + i;
      const target = scope + '-' + i;
      const { msg } = rig.dispatchEvent(scope === 'group' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
        immediateEvent(event, scope, id, target), 'app-1');
      const start = requests.length;
      await rig.transport.bot.handleInboundMessage(msg);
      assert.equal(rig.delivered.length, i + 1, label);
      const { replyTarget, referenceFiles, text } = rig.delivered.at(-1);
      assert.equal(replyTarget.msgId, id);
      assert.equal(replyTarget.targetId, target);
      assert.equal(replyTarget.scope, scope);
      assert.equal(replyTarget.refIdx, id + '-idx');
      assert.equal(rig.delivered.at(-1).senderId, scope === 'group' ? 'sender' : target);
      assert.equal(rig.delivered.at(-1).recallQuery, event.content);
      assert.deepEqual([...text.matchAll(/^(?:  - )?Image: (.+)$/gm)].map(m => m[1].startsWith(cwd + '/') ? m[1] : undefined),
        referenceFiles.map(f => f.path), label);
      const direct = event.attachments.length;
      assert.deepEqual(referenceFiles.map(f => f.label), Array.from(media.positions, (_, j) =>
        j < direct ? '本条第' + (j + 1) + '张' : '引用第' + (j - direct + 1) + '张'), label);
      assert.equal(requests.slice(start).join(''), media.requests, label);
      assert.equal(referenceFiles.map(f => alias(f.url)).join(''), media.positions, label);
      assert.equal(new Set(referenceFiles.map(f => f.path).filter(Boolean)).size, media.requests.replaceAll('C', '').length);
      assert.deepEqual(referenceFiles.map(f => f.source), [
        ...event.attachments.map(() => '本条'), ...(event.msg_elements[0]?.attachments ?? []).map(() => '引用'),
      ]);
      assert.ok(!/synthetic|rkey|fileid|multimedia/.test(text), label);
    }
  }
  assert.equal(stats.length, mediaSamples.length);
});

for (const scope of ['group', 'c2c']) test('R3.1 即时引用索引、作者与本条回复目标分开 · ' + scope, async t => {
  const { samples, boundarySamples, nodeSamples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-immediate-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const stats = [], requests = [];
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(new URL(url).searchParams.get('fileid'));
    return new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex'));
  });
  const rig = await sdkInboundRig(t, { cwd, onNodeComparison: statsRow => stats.push(statsRow) });
  const cases = ['两个索引冲突', '场景无匹配', '同索引异图', '场景自相矛盾', '并行作者冲突', '旁支作者不同',
    '转发与本条直附', '引用卡片与直附图', '有记录内作者', '仅昵称'];
  for (const [i, label] of cases.entries()) {
    const { event, target } = [...samples, ...boundarySamples, ...nodeSamples].find(s => s.label === label);
    const peer = 'peer-' + i, id = 'now-' + i;
    const raw = immediateEvent(event, scope, id, peer);
    for (const node of raw.msg_elements) node.content = node.msg_idx === 'A' ? '正确引用' : '旁支';
    const { msg } = rig.dispatchEvent(scope === 'group' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE', raw, 'app-1');
    const before = requests.length;
    await rig.transport.bot.handleInboundMessage(msg);
    assert.equal(rig.delivered.length, i + 1);
    const { text, recallQuery, referenceFiles, replyTarget, senderId } = rig.delivered.at(-1);
    const expected = event.attachments?.length ? ['B'] : target === 'A' ? ['A'] : [];
    assert.deepEqual(requests.slice(before), expected, label);
    assert.deepEqual(referenceFiles.map(f => f.source), expected.map(v => v === 'A' ? '引用' : '本条'), label);
    assert.equal(recallQuery, '示例');
    assert.equal(senderId, scope === 'group' ? 'sender' : peer);
    assert.deepEqual([replyTarget.scope, replyTarget.targetId, replyTarget.msgId, replyTarget.refIdx], [scope, peer, id, id + '-idx']);
    assert.equal(text.includes('正确引用'), target === 'A', label);
    assert.doesNotMatch(text, /旁支|同名|synthetic|fileid|rkey/);
    if (label === '有记录内作者' || label === '旁支作者不同') assert.match(text, /引用 one 的消息/);
    if (label === '仅昵称') assert.match(text, scope === 'group' ? /引用 某位群友 的消息/ : /引用 未知作者 的消息/);
  }
  assert.equal(stats.length, cases.length);
  assert.doesNotMatch(JSON.stringify(stats), /正确引用|同名|synthetic|rkey|peer-|now-/);
});

test('SDK 1.1 单事件媒体复用不跨私聊合并的两条原消息', async t => {
  const { mediaSamples } = await import('./qq-inbound.fixture.mjs');
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-media-merge-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from('89504e470d0a1a0a0000000d', 'hex')));
  const rig = await sdkInboundRig(t, { cwd });
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  rig.botRuntime.whenIdle = () => gate.promise;
  const dispatch = id => rig.transport.bot.handleInboundMessage(rig.dispatchEvent('C2C_MESSAGE_CREATE', {
    id, author: { user_openid: 'U1' }, content: '示例',
    attachments: id === 'active' ? [] : structuredClone(mediaSamples[0].event.attachments),
  }, 'app-1').msg);
  const active = dispatch('active');
  await t.waitFor(() => assert.equal(rig.delivered.length, 1));
  const batch = [dispatch('one'), dispatch('two')];
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  await Promise.all([active, ...batch]);
  assert.equal(rig.delivered.length, 2);
  assert.equal(rig.delivered[1].replyTarget.msgId, 'one');
  assert.equal(fetch.mock.callCount(), 2);
  const files = rig.delivered[1].referenceFiles;
  assert.equal(files.length, 2);
  assert.notEqual(files[0].path, files[1].path);
});

test('网关媒体保留期只在未配置时默认七天，非法值不启动清理', async t => {
  for (const [ttlHours, expected] of [[undefined, 168], ['24', 24], [0, 0], ['bad', 0]]) {
    const cwd = mkdtempSync(join(tmpdir(), 'buddy-retention-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const { transport, log } = createRig({ cwd, cfg: { media: { ttlHours } } });
    try {
      await transport.start();
      const logs = JSON.stringify(log.entries);
      if (expected) assert.ok(logs.includes('媒体清理已启动 (ttl=' + expected + 'h)'));
      else assert.doesNotMatch(logs, /媒体清理已启动/);
    } finally { await transport.stop(); }
  }
});

// 未触发的原图只经过 SDK 分发和门控，后续事件只给原索引与占位。
async function skippedImageRig(t, ids = ['photo']) {
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-quote-lifetime-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const rig = await sdkInboundRig(t, { cwd });
  const { transport, runtime, botRuntime, dispatchEvent, delivered } = rig;
  const state = { appId: 'app-1', profile: 'profile', epoch: 0, enabled: true, edit: true };
  const getBot = runtime.config.getBot;
  runtime.config.getBot = id => ({ ...getBot(id), appId: state.appId });
  runtime.config.resolveProfile = () => ({ profile: { id: state.profile } });
  botRuntime.readEpoch = () => state.epoch;
  botRuntime.readSettingsFor = botRuntime.settingsFor = () => ({
    reply: { enabled: state.enabled, mode: 'mention' },
    imagegen: { source: 'native', baseUrl: 'https://example.invalid/v1', apiKey: 'fixture', model: 'paint' },
    tools: { capabilities: { image_edit: state.edit } },
  });
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  const requests = [];
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    const id = new URL(url).pathname.slice(1, -4);
    requests.push(id);
    if (state.fail === id) return new Response(null, { status: 403 });
    return new Response(Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d', 'hex'), Buffer.from(id)]));
  });
  let sequence = 0;
  async function dispatch(kind, group = 'G1', sender = 'M1') {
    const original = kind === 'original';
    const { msg } = dispatchEvent(kind === 'quote' ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE', {
      id: 'event-' + ++sequence, group_openid: group, author: { member_openid: sender },
      content: kind === 'quote' ? '<@app-1> 看这张图' : '示例',
      ...(kind === 'quote' && state.direct ? { attachments: [
        { content_type: 'image/png', filename: 'direct.png', url: 'https://q.qpic.cn/' + state.direct + '.png?rkey=synthetic' },
      ] } : {}),
      ...(original ? { message_scene: { ext: ['msg_idx=photo'] }, attachments: ids.map(id => ({
        content_type: 'image/png', filename: 'test.png', url: 'https://q.qpic.cn/' + id + '.png?rkey=synthetic',
      })) } : kind === 'quote' ? { message_scene: { ext: ['ref_msg_idx=photo'] }, message_type: 103,
        msg_elements: [{ msg_idx: 'photo', content: '[图片]' }] } : {}),
    }, 'app-1');
    await transport.bot.handleInboundMessage(msg);
    return delivered.at(-1)?.referenceFiles ?? [];
  }
  return { state, dispatch, requests, calls: () => fetch.mock.callCount(), delivered, botRuntime };
}

test('未触发群图多图只补中间缺图，正文和候选保留原顺序，首次补取失败允许重试', async t => {
  const { dispatch, requests, delivered, state } = await skippedImageRig(t, ['A', 'B', 'C']);
  await dispatch('original');
  const first = await dispatch('quote');
  assert.equal(requests.join(''), 'ABC');
  rmSync(first[1].path);
  state.fail = 'B';
  const missing = await dispatch('quote');
  assert.equal(requests.join(''), 'ABCB');
  assert.deepEqual(missing.map(f => f.path), [first[0].path, undefined, first[2].path]);
  assert.match(delivered.at(-1).text, /引用图片尚未取得/);
  state.fail = '';
  const next = await dispatch('quote');
  assert.equal(requests.join(''), 'ABCBB');
  assert.deepEqual(next.map(f => f.sha256), first.map(f => f.sha256));
  assert.notEqual(next[1].path, first[1].path);
  assert.deepEqual(next.map(f => f.label), ['引用第1张', '引用第2张', '引用第3张']);
  assert.deepEqual([...delivered.at(-1).text.matchAll(/  - Image: (.+)/g)].map(m => m[1]), next.map(f => f.path));
  assert.deepEqual((await dispatch('quote')).map(f => f.path), next.map(f => f.path));
  assert.equal(requests.join(''), 'ABCBB');
});

test('未触发群图多图重复位置丢失只补一次，跨群、他人及过期不可取', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const { dispatch, requests } = await skippedImageRig(t, ['A', 'B', 'A']);
  await dispatch('original');
  const first = await dispatch('quote');
  rmSync(first[0].path);
  assert.deepEqual(await dispatch('quote', 'G2'), []);
  assert.deepEqual(await dispatch('quote', 'G1', 'M2'), []);
  assert.equal(requests.join(''), 'AB');
  t.mock.timers.tick(299000);
  const next = await dispatch('quote');
  assert.equal(requests.join(''), 'ABA');
  assert.ok(next[0].path && next[0].path === next[2].path);
  assert.equal(next[1].path, first[1].path);
  t.mock.timers.tick(1000);
  assert.deepEqual(await dispatch('quote'), []);
  assert.equal(requests.join(''), 'ABA');
});

test('未触发群图多图首轮失败，排队的两条引用只补一次', async t => {
  const { dispatch, requests, state, delivered } = await skippedImageRig(t, ['A', 'B', 'C']);
  await dispatch('original');
  state.fail = 'A';
  const first = await dispatch('quote');
  assert.deepEqual(first.map(f => !!f.path), [false, true, true]);
  state.fail = '';
  await Promise.all([dispatch('quote'), dispatch('quote')]);
  assert.equal(requests.join(''), 'ABCA');
  assert.equal(delivered.length, 3);
  assert.ok(delivered[1].referenceFiles[0].path);
  assert.deepEqual(delivered[1].referenceFiles.map(f => f.path), delivered[2].referenceFiles.map(f => f.path));
});

test('未触发群图多图清理后只补丢失位置，保留第五张空位，不扩大近期四张上限', async t => {
  const { dispatch, requests } = await skippedImageRig(t, [...'ABCDE']);
  await dispatch('original');
  const first = await dispatch('quote');
  assert.equal(first.length, 5);
  const paths = first.map(f => f.path);
  const next = await dispatch('quote');
  assert.deepEqual(next.map(f => f.path), [...paths.slice(0, 4), undefined]);
  assert.equal(next[4].url, undefined);
  utimesSync(paths[3], 1, 1);
  assert.equal(await cleanupExpiredMedia({ mediaDir: dirname(paths[3]) }), 1);
  const repaired = await dispatch('quote');
  assert.equal(requests.join(''), 'ABCDED');
  assert.deepEqual(repaired.slice(0, 3).map(f => f.path), paths.slice(0, 3));
  assert.ok(repaired[3].path && repaired[3].path !== paths[3]);
  assert.equal(repaired[4].path, undefined);
  assert.equal(repaired[4].url, undefined);
});

test('未触发群图多图同名文件被替换不能直接恢复，按原位置重新下载', async t => {
  const { dispatch, requests } = await skippedImageRig(t, ['A', 'B']);
  await dispatch('original');
  const first = await dispatch('quote');
  writeFileSync(first[0].path, Buffer.from('89504e470d0a1a0a0000000d58', 'hex'));
  utimesSync(first[0].path, 1, 1);
  const next = await dispatch('quote');
  assert.equal(requests.join(''), 'ABA');
  assert.notEqual(first[0].path, next[0].path);
  assert.equal(first[0].sha256, next[0].sha256);
  assert.equal(first[1].path, next[1].path);
});

test('未触发群图多图排队时清理了已命中的一张，出队后只补这一张', async t => {
  const { dispatch, requests, botRuntime } = await skippedImageRig(t, ['A', 'B']);
  await dispatch('original');
  const first = await dispatch('quote');
  const gate = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  botRuntime.whenIdle = () => { blocked.resolve(); return gate.promise; };
  const current = dispatch('quote', 'G1', 'M2');
  await blocked.promise;
  const queued = dispatch('quote');
  await new Promise(resolve => setImmediate(resolve));
  rmSync(first[1].path);
  gate.resolve();
  const [, next] = await Promise.all([current, queued]);
  assert.equal(requests.join(''), 'ABB');
  assert.equal(first[0].path, next[0].path);
  assert.ok(next[1].path && next[1].path !== first[1].path);
});

test('未触发群图多图重复地址补取失败时同轮只请求一次，下次引用可重试', async t => {
  const { dispatch, requests, state } = await skippedImageRig(t, ['A', 'B', 'A']);
  await dispatch('original');
  const first = await dispatch('quote');
  rmSync(first[0].path);
  state.fail = 'A';
  const missing = await dispatch('quote');
  assert.deepEqual(missing.map(f => !!f.path), [false, true, false]);
  assert.equal(requests.join(''), 'ABA');
  state.fail = '';
  const next = await dispatch('quote');
  assert.equal(requests.join(''), 'ABAA');
  assert.ok(next[0].path && next[0].path === next[2].path);
});

test('未触发群图多图补取时本条直附同图，保留原引用中仍有效的本地副本', async t => {
  const { dispatch, requests, state } = await skippedImageRig(t, ['A', 'B']);
  await dispatch('original');
  const first = await dispatch('quote');
  rmSync(first[1].path);
  state.direct = 'A';
  const mixed = await dispatch('quote');
  assert.deepEqual(mixed.map(f => f.label), ['本条第1张', '引用第1张', '引用第2张']);
  assert.equal(requests.join(''), 'ABAB');
  state.direct = '';
  const next = await dispatch('quote');
  assert.equal(next[0].path, first[0].path);
  assert.equal(next[1].path, mixed[2].path);
  assert.equal(requests.join(''), 'ABAB');
});

test('未触发群图多图补取后创建会话期间换档，正文和候选都不能带入旧图', async t => {
  const { dispatch, delivered, botRuntime, state } = await skippedImageRig(t, ['A', 'B']);
  await dispatch('original');
  const first = await dispatch('quote');
  rmSync(first[0].path);
  const create = botRuntime.getOrCreate;
  botRuntime.getOrCreate = async peer => {
    state.profile = 'changed';
    return create(peer);
  };
  const next = await dispatch('quote');
  assert.equal(delivered.length, 2);
  assert.deepEqual(next, []);
  assert.doesNotMatch(delivered.at(-1).text, /Image:|synthetic|qpic/);
});

for (const [field, value] of [['enabled', false], ['appId', 'other'], ['edit', false]]) {
  test('未触发群图观察到权限变化后不再借用旧地址 · ' + field, async t => {
    const { state, dispatch, calls } = await skippedImageRig(t);
    await dispatch('original');
    const previous = state[field];
    state[field] = value;
    await dispatch('quote');
    assert.equal(calls(), 0);
    state[field] = previous;
    assert.equal((await dispatch('quote')).length, 0);
    assert.equal(calls(), 0);
  });
}

test('未触发群图在普通识图模式可按原索引恢复，不依赖开启改图工具', async t => {
  const { state, dispatch, calls } = await skippedImageRig(t);
  state.edit = false;
  await dispatch('original');
  assert.equal(calls(), 0);
  assert.equal((await dispatch('quote')).length, 1);
  assert.equal(calls(), 1);
});

test('未触发群图本地文件丢失后只按原索引重取一次，后续使用新文件', async t => {
  const { dispatch, calls } = await skippedImageRig(t);
  await dispatch('original');
  const [first] = await dispatch('quote');
  assert.ok(first.path);
  rmSync(first.path);
  assert.equal((await dispatch('quote', 'G1', 'M2')).length, 0);
  assert.equal(calls(), 1);
  const [second] = await dispatch('quote');
  assert.ok(second.path && first.path !== second.path);
  const [third] = await dispatch('quote');
  assert.equal(calls(), 2);
  assert.equal(third.path, second.path);
});

test('未触发群图后取的本地副本不能延长原事件五分钟期限', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const { dispatch, calls } = await skippedImageRig(t);
  await dispatch('original');
  t.mock.timers.tick(299000);
  assert.equal((await dispatch('quote')).length, 1);
  t.mock.timers.tick(1000);
  assert.equal((await dispatch('quote')).length, 0);
  assert.equal(calls(), 1);
});

test('未触发群图取回后切换会话，旧本地副本不可用', async t => {
  const { dispatch, calls, state } = await skippedImageRig(t);
  await dispatch('original');
  assert.equal((await dispatch('quote')).length, 1);
  state.epoch++;
  assert.equal((await dispatch('quote')).length, 0);
  assert.equal(calls(), 1);
});

test('未触发群图等候同群队列时切换会话，不能下载解析时取出的地址', async t => {
  const { state, dispatch, calls, botRuntime, delivered } = await skippedImageRig(t);
  const gate = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  botRuntime.whenIdle = () => { blocked.resolve(); return gate.promise; };
  await dispatch('original');
  const current = dispatch('quote', 'G1', 'M2');
  await blocked.promise;
  const queued = dispatch('quote');
  await new Promise(resolve => setImmediate(resolve));
  state.epoch++;
  gate.resolve();
  await Promise.all([current, queued]);
  assert.equal(calls(), 0);
  assert.equal(delivered.length, 2);
  assert.equal(delivered.at(-1).referenceFiles.length, 0);
});

test('未触发群图下载中切换配置档，已取出的文件不能进入新档正文或候选', async t => {
  const { state, dispatch, calls, delivered } = await skippedImageRig(t);
  await dispatch('original');
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (...args) => {
    state.profile = 'other';
    return fetch(...args);
  });
  await dispatch('quote');
  assert.equal(calls(), 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].referenceFiles.length, 0);
  assert.doesNotMatch(delivered[0].text, /Image:|synthetic|qpic/);
});

test('未触发群图读取会话代次失败不能回退到首个会话，恢复读取后要求新证据', async t => {
  const { state, dispatch, calls } = await skippedImageRig(t);
  await dispatch('original');
  state.epoch = null;
  await dispatch('quote');
  state.epoch = 0;
  await dispatch('quote');
  assert.equal(calls(), 0);
});

test('未触发群图同群撤权清除所有成员旧地址，其他群仍可用', async t => {
  const { state, dispatch, calls } = await skippedImageRig(t);
  await dispatch('original');
  await dispatch('original', 'G1', 'M2');
  await dispatch('original', 'G2');
  state.enabled = false;
  await dispatch('plain');
  state.enabled = true;
  await dispatch('quote');
  await dispatch('quote', 'G1', 'M2');
  assert.equal(calls(), 0);
  assert.equal((await dispatch('quote', 'G2')).length, 1);
  assert.equal(calls(), 1);
});

test('未触发群图会话切换后同索引的新图可独立复用', async t => {
  const { state, dispatch, calls } = await skippedImageRig(t);
  await dispatch('original');
  const [first] = await dispatch('quote');
  state.epoch++;
  await dispatch('original');
  const [second] = await dispatch('quote');
  assert.notEqual(first.path, second.path);
  const [third] = await dispatch('quote');
  assert.equal(calls(), 2);
  assert.equal(third.path, second.path);
});

test('R3.1 SDK 发送回执只在原群触发，另一群同 ID 仍记录流水，重建连接后失效', async t => {
  const rows = [];
  const flow = { append(row) { rows.push(row); return { created: true }; } };
  const { transport, ctx, botRuntime, dispatchEvent, delivered } = await sdkInboundRig(t, { flow });
  const sent = t.mock.method(transport.bot, 'send', async () => ({ id: 'receipt', ext_info: { ref_idx: 'sent-idx' } }));
  const record = await botRuntime.getOrCreate('group:G1');
  record.replyTarget = { scope: 'group', targetId: 'G1', msgId: 'initial' };
  const session = { id: record.sessionId };
  ctx.emit('session/event', session, { type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '这是机器人发出的测试文字' }] } } });
  ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  await t.waitFor(() => assert.equal(sent.mock.callCount(), 1));
  const quote = (group, id, key, content) => transport.bot.handleInboundMessage(dispatchEvent('GROUP_MESSAGE_CREATE', {
    group_openid: group, id, message_type: 103, author: { member_openid: 'user' }, content: '收到',
    message_scene: { ext: ['ref_msg_idx=' + key] }, msg_elements: [{ msg_idx: key, content }],
  }, 'app-1').msg);
  await quote('G2', 'receipt', 'sent-idx', '这是机器人发出的测试文字');
  assert.equal(delivered.length, 0);
  assert.equal(rows.length, 1);
  assert.doesNotMatch(rows[0].content, /你\(助手\)/);
  await quote('G1', 'current', 'sent-idx', '被截断');
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /你\(助手\)/);
  assert.match(rows.at(-1).content, /你\(助手\)/);
  await transport.stop();
  await transport.start();
  await quote('G1', 'again', 'sent-idx', '这是机器人发出的测试文字');
  assert.equal(delivered.length, 1);
});

async function privateBatchRig(t, db, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-private-batch-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const requests = [], records = [];
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  t.mock.method(globalThis, 'fetch', async url => {
    const id = new URL(url).searchParams.get('fileid');
    requests.push(id);
    return id === 'C' ? new Response(null, { status: 403 })
      : new Response(Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d', 'hex'), Buffer.from(id)]));
  });
  const rig = await sdkInboundRig(t, { cwd, db, ...options });
  const { transport, botRuntime, delivered, dispatchEvent, runtime } = rig;
  const services = {
    attachments: { saveImage: async ({ data }) => ({ attachmentId: String.fromCharCode(data.at(-1)) }) },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
  };
  botRuntime.host.ctx.get = name => services[name];
  botRuntime.settingsFor().model = { provider: 'fixture', model: 'vision' };
  runtime.config.resolveProfile = () => ({ profile: { id: 'profile' } });
  botRuntime.readSettingsFor = botRuntime.settingsFor = () => ({
    reply: { enabled: true, c2cEnabled: true },
    imagegen: { source: 'native', baseUrl: 'https://example.invalid/v1', apiKey: 'fixture', model: 'paint' },
    tools: { capabilities: { image_edit: true } },
  });
  runtime.messages = { save(row) { records.push(row); return { created: true }; } };
  await transport.stop();
  await transport.start();
  const dispatch = event => {
    const { msg } = dispatchEvent('C2C_MESSAGE_CREATE', { ...structuredClone(event), author: { user_openid: 'U1' } }, 'app-1');
    return transport.bot.handleInboundMessage(msg);
  };
  async function merge(events, whileQueued) {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    t.after(() => gate.resolve());
    botRuntime.whenIdle = () => { entered.resolve(); return gate.promise; };
    const active = dispatch({ id: 'active', content: '等待' });
    await entered.promise;
    const batch = events.map(dispatch);
    await new Promise(resolve => setImmediate(resolve));
    await whileQueued?.();
    gate.resolve();
    await Promise.all([active, ...batch]);
    assert.equal(delivered.length, 2);
    return delivered.at(-1);
  }
  const { mediaSamples } = await import('./qq-inbound.fixture.mjs');
  const [a, b] = mediaSamples.find(s => s.label === '同名两张异图').event.attachments;
  const make = (id, content, index, image) => ({
    id, content, message_type: 103, message_scene: { ext: ['msg_idx=' + id + '-idx', 'ref_msg_idx=' + index] },
    msg_elements: [{ msg_idx: index, content: '旧话' + index, attachments: [image] }],
  });
  return { ...rig, merge, make, a, b, dispatch, requests, records, services };
}

test('R3.1 私聊合并按原消息配对引用、语音和图片，首条目标只入箱一次', async t => {
  const { merge, make, a, b, dispatch, delivered, requests, records, transport } = await privateBatchRig(t);
  const first = make('one', '第一条', 'A', a);
  first.attachments = [a];
  const last = make('two', '第二条', 'B', b);
  last.attachments = [{ content_type: 'audio/silk', asr_refer_text: '转写' }, a];
  const result = await merge([first, last]);
  assert.deepEqual(requests, ['A', 'A', 'B']);
  assert.equal(result.replyTarget.msgId, 'one');
  assert.equal(result.replyTarget.refIdx, 'one-idx');
  assert.match(result.text, /旧话A.*第一条.*旧话B.*第二条.*转写/s);
  assert.doesNotMatch(result.text, /synthetic|rkey|fileid/);
  assert.equal(result.recallQuery, '第一条\n第二条 转写');
  const files = result.referenceFiles;
  assert.deepEqual(result.imageBlocks.map(block => block.attachment.attachmentId), ['A', 'A', 'B']);
  assert.deepEqual(files.map(f => f.label), ['第1条·本条第1张', '第1条·引用第1张', '第2条·本条第1张', '第2条·引用第1张']);
  assert.equal(files[0].path, files[1].path);
  assert.notEqual(files[0].path, files[2].path);
  assert.deepEqual([...result.text.matchAll(/^(?:  - )?Image: (.+)$/gm)].map(m => m[1]), files.map(f => f.path));
  assert.deepEqual(records.map(r => r.messageId), ['active', 'one', 'two']);
  assert.doesNotMatch(records[1].content, /第二条|旧话B/);
  assert.doesNotMatch(records[2].content, /第一条|旧话A/);
  await transport.stop();
  await transport.start();
  await dispatch(last);
  await dispatch(first);
  assert.equal(delivered.length, 2);
  assert.equal(requests.length, 3);
});

test('R3.1 私聊合并后按每条原索引恢复直附和引用，冲突只影响对应消息', async t => {
  const { merge, make, a, b, dispatch, delivered, requests } = await privateBatchRig(t);
  const conflict = make('one', '第一条', 'A', a);
  conflict.msg_elements[0].msg_idx = 'wrong';
  conflict.attachments = [a];
  const last = make('two', '第二条', 'B', b);
  last.attachments = [b];
  const result = await merge([conflict, last]);
  assert.doesNotMatch(result.text, /旧话A/);
  assert.match(result.text, /旧话B/);
  assert.equal(result.referenceFiles.length, 3);
  const [aa, bb, quoteB] = result.referenceFiles;
  for (const [key, file] of [['one-idx', aa], ['two-idx', bb], ['B', quoteB], ['A', null]]) {
    await dispatch({ id: 'check-' + key, content: '取这张', message_scene: { ext: ['ref_msg_idx=' + key] } });
    assert.deepEqual(delivered.at(-1).referenceFiles.map(f => f.path), file ? [file.path] : [], key);
  }
  assert.deepEqual(requests, ['A', 'B']);
});

test('R3.1 私聊合并首条纯文本和后续引用保留缺位，引用旧命令不进召回', async t => {
  const { merge, make, b, requests } = await privateBatchRig(t);
  const last = make('two', '第二条', 'B', b);
  last.msg_elements[0].content = '/reset';
  last.msg_elements[0].attachments.unshift({ content_type: 'image/png', filename: 'missing.png' });
  const result = await merge([{ id: 'one', content: '第一条' }, last]);
  assert.equal(result.replyTarget.msgId, 'one');
  assert.deepEqual(requests, ['B']);
  assert.match(result.text, /第一条.*引用图片尚未取得.*\/reset.*第二条/s);
  assert.equal(result.recallQuery, '第一条\n第二条');
  assert.deepEqual(result.referenceFiles.map(f => !!f.path), [false, true]);
});

test('R3.1 私聊合并写权交接后只下载剩余引用，目标、图号和流水一起移到首条未投递消息', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO bots(id,name,created_at,updated_at) VALUES ('bot-1','fixture',0,0)");
  const writer = createReplayGuard({ db, botId: 'bot-1' });
  const { merge, make, a, b, requests, records } = await privateBatchRig(t, db);
  const batch = [make('old', '被过滤', 'A', a), make('one', '第一条', 'B', b), make('two', '第二条', 'D', b)];
  const result = await merge(batch, () => writer.submit('app-1', 'c2c:U1', 'old', async () => ({ ok: true })));
  assert.equal(result.replyTarget.msgId, 'one');
  assert.equal(result.replyTarget.refIdx, 'one-idx');
  assert.deepEqual(requests, ['B', 'B']);
  assert.deepEqual(result.referenceFiles.map(f => f.label), ['第1条·引用第1张', '第2条·引用第1张']);
  assert.doesNotMatch(result.text, /被过滤|旧话A/);
  assert.deepEqual(records.map(r => r.messageId), ['active', 'one', 'two']);
  for (const { id } of batch) assert.equal(writer.status('app-1', 'c2c:U1', id), 'confirmed');
});

test('R3.1 私聊合并一条下载失败不影响下一条，内联和候选顺序独立', async t => {
  const { merge, make, a, b, requests } = await privateBatchRig(t);
  const failed = { ...a, url: a.url.replace('fileid=A', 'fileid=C') };
  const result = await merge([make('one', '第一条', 'A', failed), make('two', '第二条', 'B', b)]);
  assert.deepEqual(requests, ['C', 'B']);
  assert.deepEqual(result.referenceFiles.map(f => !!f.path), [false, true]);
  assert.deepEqual(result.imageBlocks.map(block => block.attachment.attachmentId), ['B']);
  assert.match(result.text, /引用图片尚未取得.*第一条.*旧话B.*第二条/s);
});

test('R3.1 私聊合并明确他人图只供本次引用，后续缺作者的同索引不能借用', async t => {
  const { merge, make, a, b, dispatch, delivered, requests } = await privateBatchRig(t);
  const first = make('one', '第一条', 'A', a);
  first.msg_elements[0].author = { user_openid: 'other' };
  const last = make('two', '第二条', 'B', b);
  const result = await merge([first, last]);
  assert.deepEqual(requests, ['A', 'B']);
  assert.equal(result.referenceFiles.length, 2);
  for (const [key, count] of [['A', 0], ['B', 1]]) {
    await dispatch({ id: 'again-' + key, content: '这张', message_scene: { ext: ['ref_msg_idx=' + key] } });
    assert.equal(delivered.at(-1).referenceFiles.length, count, key);
  }
});

test('R3.1 私聊合并连续引用原图和同批直附，后续引用只有语音也能按原索引恢复', async t => {
  const { merge, a, b, requests } = await privateBatchRig(t);
  const first = { id: 'one', content: '第一条', message_scene: { ext: ['msg_idx=X'] }, attachments: [a] };
  const second = { id: 'two', content: '第二条', message_scene: { ext: ['msg_idx=Y'] }, attachments: [b] };
  const third = { id: 'three', content: '', message_scene: { ext: ['ref_msg_idx=X'] },
    attachments: [{ content_type: 'audio/silk', asr_refer_text: '用这张' }] };
  const result = await merge([first, second, third]);
  assert.deepEqual(requests, ['A', 'B']);
  assert.equal(result.recallQuery, '第一条\n第二条\n用这张');
  const files = result.referenceFiles;
  assert.equal(files.length, 3);
  assert.equal(files[2].path, files[0].path);
  assert.match(files[2].label, /第3条.*引用第1张.*近期恢复/);
});

test('R3.1 私聊合并保留只有引用附件的后续消息，逐条重放不重复入箱', async t => {
  const { merge, make, b, requests, records, transport, dispatch, delivered } = await privateBatchRig(t);
  const last = make('two', '', 'B', b);
  const result = await merge([{ id: 'one', content: '看后面这张图' }, last]);
  assert.deepEqual(requests, ['B']);
  assert.equal(result.recallQuery, '看后面这张图');
  assert.equal(result.referenceFiles[0].label, '第2条·引用第1张');
  assert.deepEqual(records.map(r => r.messageId), ['active', 'one', 'two']);
  await transport.stop();
  await transport.start();
  await dispatch(last);
  assert.equal(delivered.length, 2);
  assert.deepEqual(requests, ['B']);
});

async function adaptiveQuoteRig(t, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'buddy-adaptive-quotes-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const requests = [], rows = [];
  t.mock.method(dns, 'resolve4', async () => ['93.184.216.34']);
  t.mock.method(dns, 'resolve6', async () => []);
  t.mock.method(globalThis, 'fetch', async url => {
    const id = new URL(url).searchParams.get('fileid');
    requests.push(id);
    if (id === 'C') return new Response(null, { status: 403 });
    return new Response(Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d', 'hex'), Buffer.from(id)]));
  });
  const rig = await sdkInboundRig(t, { cwd, flow: { append(row) { rows.push(row); return { created: true }; } }, ...options });
  const { transport, runtime, botRuntime, dispatchEvent } = rig;
  const state = { profile: 'profile', epoch: 0, appId: 'app-1' };
  const getBot = runtime.config.getBot;
  runtime.config.getBot = id => ({ ...getBot(id), appId: state.appId });
  runtime.config.resolveProfile = () => ({ profile: { id: state.profile } });
  botRuntime.readEpoch = () => state.epoch;
  const settings = botRuntime.settingsFor();
  settings.reply = { enabled: true, mode: 'adaptive', debounceMs: 0, cooldownMs: 0 };
  settings.model = { provider: 'fixture', model: 'vision' };
  settings.imagegen = { source: 'native', baseUrl: 'https://example.invalid/v1', apiKey: 'fixture', model: 'paint' };
  settings.tools = { capabilities: { image_edit: true } };
  botRuntime.readSettingsFor = botRuntime.settingsFor;
  const services = {
    attachments: { saveImage: async ({ data }) => ({ attachmentId: String.fromCharCode(data.at(-1)) }) },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['image'] }) },
  };
  botRuntime.host.ctx.get = name => services[name];
  function dispatch(event, sender = 'M1', type = 'GROUP_MESSAGE_CREATE') {
    const { msg } = dispatchEvent(type, { ...structuredClone(event), group_openid: 'G1', author: { member_openid: sender } }, 'app-1');
    return transport.bot.handleInboundMessage(msg);
  }
  const { mediaSamples } = await import('./qq-inbound.fixture.mjs');
  const [a, b] = mediaSamples.find(s => s.label === '同名两张异图').event.attachments;
  const make = (id, index, files, content = '看这张？') => ({
    id, content, message_type: 103, message_scene: { ext: ['msg_idx=own-' + id, 'ref_msg_idx=' + index] },
    msg_elements: [{ msg_idx: index, content: '原文' + index, attachments: files }],
  });
  return { ...rig, rows, state, settings, services, requests, dispatch, make, a, b };
}

test('R3.2 自适应群聊保留不同成员的引用，只有末条进入内联和绘图，跨连接不重复下载或投递', async t => {
  const { rows, transport, requests, delivered, dispatch, make, a, b } = await adaptiveQuoteRig(t);
  const history = make('one', 'A', [a], '第一条');
  history.msg_elements[0].content = '/reset <@app-1> 旧话';
  history.msg_elements[0].author = { member_openid: 'author-A' };
  history.attachments = [a];
  const current = make('two', 'B', [b]);
  current.msg_elements[0].author = { member_openid: 'author-B' };
  current.attachments = [{ content_type: 'image/png' }, b];
  await dispatch(history);
  await dispatch(current, 'M2');
  assert.equal(delivered.length, 0);
  await t.waitFor(() => assert.equal(delivered.length, 1));
  const result = delivered[0];
  assert.deepEqual(requests, ['B']);
  assert.match(result.text, /M1.*引用 author-A.*旧话.*第一条.*Current message.*引用 author-B.*原文B.*M2.*看这张/s);
  assert.equal(result.recallQuery, '看这张？');
  assert.equal(result.senderId, 'M2');
  assert.equal(result.replyTarget.msgId, 'two');
  assert.equal(result.replyTarget.refIdx, 'own-two');
  assert.deepEqual(result.imageBlocks.map(block => block.attachment.attachmentId), ['B']);
  assert.deepEqual(result.referenceFiles.map(f => [f.label, !!f.path]), [
    ['本条第1张', false], ['本条第2张', true], ['引用第1张', true],
  ]);
  assert.equal(result.referenceFiles[1].path, result.referenceFiles[2].path);
  assert.equal(transport.imageRequests.hasCachedQuote('group:G1', 'M2', 'own-one'), false);
  assert.equal(transport.imageRequests.hasCachedQuote('group:G1', 'M2', 'own-two'), true);
  assert.equal(transport.imageRequests.hasCachedQuote('group:G1', 'M2', 'B'), false);
  assert.equal(rows.length, 2);
  assert.doesNotMatch([result.text, ...rows.map(row => row.content)].join(' '), /rkey|fileid|synthetic|multimedia/);
  await transport.stop();
  await transport.start();
  await dispatch(history);
  await dispatch(current, 'M2');
  await dispatch({ id: 'fresh', content: '新问题？' });
  await t.waitFor(() => assert.equal(delivered.length, 2));
  assert.doesNotMatch(delivered[1].text, /旧话|第一条|原文B/);
  assert.deepEqual(requests, ['B']);
});

test('R3.2 自适应写权交接移除末条后只取剩余发言人的引用图', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO bots(id,name,created_at,updated_at) VALUES ('bot-1','fixture',0,0)");
  const writer = createReplayGuard({ db, botId: 'bot-1' });
  const { botRuntime, dispatch, make, a, b, requests, delivered } = await adaptiveQuoteRig(t, { db });
  const open = botRuntime.getOrCreate;
  botRuntime.getOrCreate = async peer => {
    botRuntime.getOrCreate = open;
    await writer.submit('app-1', peer, 'old', async () => ({ ok: true }));
    return open(peer);
  };
  await dispatch(make('new', 'A', [a]));
  await dispatch(make('old', 'B', [b]), 'M2');
  await t.waitFor(() => assert.equal(delivered.length, 1));
  assert.deepEqual(requests, ['A']);
  assert.equal(delivered[0].replyTarget.refIdx, 'own-new');
  assert.equal(delivered[0].senderId, 'M1');
  assert.doesNotMatch(delivered[0].text, /原文B|M2/);
  assert.equal(writer.status('app-1', 'group:G1', 'new'), 'confirmed');
});

for (const [field, replacement] of [['epoch', 1], ['profile', 'other'], ['appId', 'another']]) {
  test('R3.2 自适应等待期间作用域变化，旧消息不能合入新批次 · ' + field, async t => {
    const { state, requests, delivered, dispatch, make, a, b } = await adaptiveQuoteRig(t);
    await dispatch(make('old', 'A', [a], '旧问题？'));
    state[field] = replacement;
    await dispatch(make('new', 'B', [b], '新问题？'), 'M2');
    if (field === 'appId') {
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.deepEqual(requests, []);
      assert.equal(delivered.length, 0);
    } else {
      await t.waitFor(() => assert.equal(delivered.length, 1));
      assert.doesNotMatch(delivered[0].text, /旧问题|原文A/);
      assert.deepEqual(requests, ['B']);
    }
  });
}

test('R3.2 自适应积压后换档，立即提及不能借旧群历史或旧引用正文', async t => {
  const { state, delivered, dispatch, settings } = await adaptiveQuoteRig(t);
  settings.reply.debounceMs = 30000;
  await dispatch({ id: 'old', content: '旧档原文', message_scene: { ext: ['msg_idx=old-slot'] } });
  state.profile = 'new';
  await dispatch({ id: 'now', content: '<@app-1> 本次提及', message_scene: { ext: ['ref_msg_idx=old-slot'] } },
    'M2', 'GROUP_AT_MESSAGE_CREATE');
  assert.equal(delivered.length, 1);
  assert.doesNotMatch(delivered[0].text, /旧档原文|Chat history|引用 M1/);
  assert.match(delivered[0].text, /本次提及/);
});

test('R3.2 自适应末条图片内联期间换档，不能把旧图交给新档', async t => {
  const { state, services, requests, delivered, dispatch, make, b } = await adaptiveQuoteRig(t);
  const saved = Promise.withResolvers();
  services.attachments.saveImage = async () => {
    state.profile = 'new';
    saved.resolve();
    return { attachmentId: 'fixture' };
  };
  await dispatch(make('old', 'B', [b]));
  await t.waitFor(() => assert.equal(state.profile, 'new'));
  await saved.promise;
  assert.deepEqual(requests, ['B']);
  assert.equal(delivered.length, 0);
  await dispatch({ id: 'fresh', content: '新问题？' });
  await t.waitFor(() => assert.equal(delivered.length, 1));
  assert.equal(delivered[0].replyTarget.msgId, 'fresh');
  assert.deepEqual(delivered[0].referenceFiles, []);
});

test('R3.2 自适应只有原作者能按明确引用补图，影子开关不改变投递与下载', async t => {
  const summaries = [];
  for (const onNodeComparison of [undefined, value => summaries.push(value)]) {
    const { dispatch, make, a, delivered, requests, settings } = await adaptiveQuoteRig(t, { onNodeComparison });
    // 先在普通提及模式收到一张未触发的群图，随后打开自适应模式。
    settings.reply.mode = 'mention';
    await dispatch({ id: 'original', message_scene: { ext: ['msg_idx=A'] }, content: '原图', attachments: [a] });
    assert.equal(requests.length, 0);
    settings.reply.mode = 'adaptive';
    await dispatch(make('other', 'A', []), 'M2');
    await t.waitFor(() => assert.equal(delivered.length, 1));
    assert.deepEqual(delivered[0].referenceFiles, []);
    assert.equal(requests.length, 0);
    await dispatch(make('mine', 'A', []));
    await t.waitFor(() => assert.equal(delivered.length, 2));
    assert.deepEqual(requests, ['A']);
    const [file] = delivered[1].referenceFiles;
    assert.equal(file.label, '引用第1张');
    assert.ok(file.path);
    await dispatch(make('again', 'A', []));
    await t.waitFor(() => assert.equal(delivered.length, 3));
    assert.equal(delivered[2].referenceFiles[0].path, file.path);
    assert.deepEqual(requests, ['A']);
    assert.deepEqual(delivered.map(d => d.replyTarget.msgId), ['other', 'mine', 'again']);
  }
  assert.equal(summaries.length, 4);
  assert.doesNotMatch(JSON.stringify(summaries), /rkey|synthetic|fileid|原文A|M1|M2/);
});

test('R3.2 自适应末条索引冲突时保留直附，不用其他发言人或错误引用图片补位', async t => {
  const { dispatch, make, a, b, delivered, requests } = await adaptiveQuoteRig(t);
  await dispatch(make('first', 'A', [a]), 'M1');
  const last = make('last', 'B', [a]);
  last.msg_elements[0].msg_idx = 'A';
  last.attachments = [b];
  await dispatch(last, 'M2');
  await t.waitFor(() => assert.equal(delivered.length, 1));
  assert.deepEqual(requests, ['B']);
  assert.match(delivered[0].text, /原文A.*Current message.*M2/s);
  assert.doesNotMatch(delivered[0].text, /原文B/);
  assert.deepEqual(delivered[0].referenceFiles.map(f => f.label), ['本条第1张']);
  assert.deepEqual(delivered[0].imageBlocks.map(block => block.attachment.attachmentId), ['B']);
});

// 使用网关的原始交付对象和实际注册的工具。只模拟宿主认领、附件保存和模型返回。
async function visionTurn(rig, delivery) {
  const { createToolFactory } = await import('../lib/tools/index.js');
  const { addActivation } = await import('../lib/tools/activation.js');
  const { botRuntime, runtime, services, transport } = rig;
  const { peer, replyTarget, referenceFiles, senderId } = delivery;
  const record = botRuntime.sessions.get(peer);
  const routes = record.replyRoutes = createReplyRoutes();
  const calls = [];
  botRuntime.transport = transport;
  runtime.oneShot = { async generate(args) {
    calls.push(args);
    return { ok: true, text: args.images[0].attachmentId };
  } };
  let tool;
  const factory = createToolFactory({ runtime, ctx: botRuntime.host.ctx, logger: createFakeLogger() });
  const name = 'qqbot_describe_image';
  addActivation(botRuntime, peer, { tools: [name] });
  const agentCtx = { tools: { register(def) { if (def.name === name) tool = def; } } };
  await factory({ agent: record.agent, runtime: botRuntime, agentCtx, peer, settings: botRuntime.settingsFor(peer) });
  assert.ok(tool);
  routes.register('id', replyTarget, null, { referenceFiles, senderId });
  routes.start(1);
  const claim = () => routes.claim({ id: 'id', source: { kind: 'user' } });
  const run = (image, agent = record.agent) => tool.execute({ image }, { agent });
  const view = (image, extra = {}) => tool.execute({ image, mode: 'view', ...extra }, { agent: record.agent });
  return { calls, routes, claim, run, services, view, tool };
}

for (const scope of ['group', 'c2c']) test('R3.3 同一批媒体按原编号内联、识图和读取改图素材 · ' + scope, async t => {
  const { mediaSamples } = await import('./qq-inbound.fixture.mjs');
  const { fileReference } = await import('../lib/qq/image-references.js');
  const { inlineChoices } = await import('../lib/core/user-input.js');
  const rig = await adaptiveQuoteRig(t);
  const { delivered, botRuntime, transport, services, requests, dispatchEvent } = rig;
  for (const [i, { event, media, label }] of mediaSamples.entries()) {
    const { msg } = dispatchEvent(scope === 'group' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE',
      immediateEvent(event, scope, 'vision-' + i, scope + '-' + i), 'app-1');
    const start = requests.length;
    await transport.bot.handleInboundMessage(msg);
    const delivery = delivered.at(-1);
    const { imageBlocks, referenceFiles } = delivery;
    const { run, claim, calls } = await visionTurn(rig, delivery);
    claim();
    const unique = [...new Set(referenceFiles.map(f => f.path).filter(Boolean))];
    assert.equal(imageBlocks.length, unique.length, label);
    const mapping = inlineChoices(imageBlocks, referenceFiles);
    for (const [j, path] of unique.entries()) {
      const numbers = referenceFiles.flatMap((f, k) => f.path === path ? [k + 1] : []);
      assert.ok(mapping.includes('第' + (j + 1) + '张对应编号' + numbers.join('和')), label);
      assert.equal(imageBlocks[j].attachment.attachmentId, media.positions[numbers[0] - 1], label);
    }
    assert.equal(referenceFiles.length, media.positions.length);
    for (const [j, file] of referenceFiles.entries()) {
      const image = String(j + 1);
      const edit = () => fileReference(services.attachments, join(botRuntime.cwd, 'media'), file);
      if (media.positions[j] === '-') {
        await assert.rejects(run(image), /编号不可用/);
        await assert.rejects(edit());
      } else {
        const result = await run(image);
        assert.equal(result.image, image);
        assert.equal(result.text, media.positions[j], label);
        assert.equal((await edit()).ref.attachmentId, result.text);
        assert.doesNotMatch(JSON.stringify(result), /fileid|rkey|media\//);
      }
    }
    assert.equal(calls.length, new Set(media.positions.replaceAll('-', '')).size);
    assert.equal(requests.slice(start).join(''), media.requests, label);
  }
});

test('R3.3 自适应独立识图只允许认领的末条，拒绝越界、错误回合、撤权和缓存串用', async t => {
  const rig = await adaptiveQuoteRig(t);
  const { settings, make, dispatch, a, b, state, delivered, requests } = rig;
  settings.vision = { mode: 'dedicated' };
  settings.tools.capabilities.image_edit = false;
  await dispatch({ id: 'first', content: '上一条', attachments: [a] });
  await dispatch(make('second', 'Q', [b]), 'M2');
  await t.waitFor(() => assert.equal(delivered.length, 1));
  const delivery = delivered[0];
  assert.deepEqual(delivery.imageBlocks, []);
  const { run, calls, claim, routes } = await visionTurn(rig, delivery);
  const denied = async (id = '1', agent) => assert.rejects(run(id, agent), /编号不可用/);
  await denied();
  claim();
  await denied('1', {});
  for (const id of ['0', '01', '-1', '1.0', '2', '1e0', '1 ', delivery.referenceFiles[0].path, delivery.referenceFiles[0].url]) await denied(id);
  assert.equal(calls.length, 0);
  assert.equal((await run('1')).text, 'B');
  assert.equal((await run('1')).text, 'B');
  for (const [object, key, value] of [[state,'profile','new'], [state,'epoch',1], [state,'appId','other'],
    [settings.tools,'deny',['qqbot_describe_image']], [settings.reply,'enabled',false], [settings.tools.capabilities,'vision',false]]) {
    const prior = object[key];
    object[key] = value;
    await denied();
    object[key] = prior;
  }
  writeFileSync(delivery.referenceFiles[0].path, Buffer.from('89504e470d0a1a0a0000000d41', 'hex'));
  await denied();
  routes.claim({ id: 'web', source: { kind: 'user' } });
  assert.equal(routes.imageInput(), undefined);
  await denied();
  routes.end(1);
  await denied();
  assert.equal(calls.length, 1);
  assert.deepEqual(requests, ['B']);
});

test('R3.3 合并私聊从第一条到末条共用一张编号表，首条缺位不挤掉引用', async t => {
  const rig = await privateBatchRig(t);
  rig.botRuntime.readEpoch = () => 0;
  const { make, merge, a, b } = rig;
  const first = make('one', '第一条', 'A', a);
  first.attachments = [{ content_type: 'image/png' }];
  const second = make('two', '第二条', 'B', b);
  second.attachments = [b];
  const result = await merge([first, second]);
  const { run, claim, calls } = await visionTurn(rig, result);
  claim();
  await assert.rejects(run('1'), /编号不可用/);
  for (const [image, expected] of [['2','A'], ['3','B'], ['4','B']]) assert.equal((await run(image)).text, expected);
  assert.equal(calls.length, 2);
  assert.deepEqual(rig.requests, ['A','B']);
});

test('R3.4 未触发群历史保留逐条引用、纯图与缺位，不回看旧图或转移回复目标', async t => {
  const { settings, dispatch, make, a, b, delivered, requests, rows } = await adaptiveQuoteRig(t);
  settings.reply.mode = 'mention';
  const first = make('first', 'first-quote', [a, { content_type: 'image/png' }], '我的回复');
  first.msg_elements[0].author = { member_openid: 'original' };
  await dispatch(first, 'M1');
  await dispatch({ id: 'only-image', content: '', attachments: [b] }, 'M2');
  assert.equal(delivered.length, 0);
  await dispatch({ id: 'now', content: '<@app-1> 说说刚才的话' }, 'M3', 'GROUP_AT_MESSAGE_CREATE');
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /M1.*引用 original.*原文first-quote.*我的回复.*M2.*图片.*Current message.*M3/s);
  assert.equal((delivered[0].text.match(/引用图片/g) ?? []).length, 2);
  assert.equal(delivered[0].replyTarget.msgId, 'now');
  assert.equal(delivered[0].recallQuery, '说说刚才的话');
  assert.deepEqual(delivered[0].imageBlocks, []);
  assert.deepEqual(delivered[0].referenceFiles, []);
  assert.equal(rows.length, 3);
  assert.deepEqual(requests, []);
  assert.doesNotMatch(JSON.stringify(rows) + delivered[0].text, /rkey|fileid|synthetic|multimedia|same\.jpg/);
});

test('R3.4 自适应批次逐人记录本条与引用，关闭流水后即时和自适应都不再记录', async t => {
  const rig = await adaptiveQuoteRig(t);
  const { runtime, settings, transport, delivered, dispatch, make, a, b, rows } = rig;
  const logged = [];
  runtime.messages = { save(row) { logged.push(row); return { created: true }; } };
  await transport.stop();
  await transport.start();
  const first = make('one', 'A', [a], '甲的回答');
  first.attachments = [b];
  await dispatch(first, 'M1');
  await dispatch(make('two', 'B', [b]), 'M2');
  await t.waitFor(() => assert.equal(delivered.length, 1));
  assert.deepEqual(logged.map(item => [item.messageId, item.senderId]), [['one', 'M1'], ['two', 'M2']]);
  assert.deepEqual(logged.map(item => item.content), rows.map(item => item.content));
  assert.doesNotMatch(JSON.stringify(logged), /Chat history|private|rkey|fileid|\/media\/|same\.jpg/);
  settings.messages = { enabled: false };
  await dispatch({ id: 'three', content: '你好？' });
  await t.waitFor(() => assert.equal(delivered.length, 2));
  await dispatch({ id: 'four', content: '<@app-1> 你好' }, 'M2', 'GROUP_AT_MESSAGE_CREATE');
  assert.equal(delivered.length, 3);
  assert.equal(logged.length, 2);
  assert.equal(rows.length, 2);
});

test('R3.4 混合视觉主模型先看引用原图，点名精读才请求独立视觉，历史占位不能授权', async t => {
  const rig = await adaptiveQuoteRig(t);
  const { dispatch, make, a, b, settings, requests, delivered } = rig;
  settings.vision = { mode: 'llm', provider: 'fixture', model: 'ocr', inlineMaxImages: 1 };
  settings.reply.mode = 'mention';
  settings.tools.capabilities.image_edit = false;
  await dispatch({ id: 'old', content: '', attachments: [a] });
  await dispatch(make('now', 'B', [b, a], '<@app-1> 看第一张，再精读第二张'), 'M2', 'GROUP_AT_MESSAGE_CREATE');
  const result = delivered[0];
  assert.deepEqual(result.imageBlocks.map(block => block.attachment.attachmentId), ['B']);
  assert.deepEqual(result.referenceFiles.map(file => file.label), ['引用第1张', '引用第2张']);
  assert.deepEqual(requests, ['B', 'A']);
  const { claim, calls, run } = await visionTurn(rig, result);
  claim();
  assert.equal(calls.length, 0);
  await assert.rejects(run('3'), /编号不可用/);
  assert.equal((await run('2')).text, 'A');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'ocr');
  assert.deepEqual(requests, ['B', 'A']);
});

async function reviewRig(t) {
  const rig = await adaptiveQuoteRig(t);
  rig.settings.reply.mode = 'mention';
  rig.settings.tools.capabilities.image_edit = false;
  rig.say = async (id, content, extra = {}, sender = 'M1') => {
    await rig.dispatch({ id, ...extra, content: '<@app-1> ' + content }, sender, 'GROUP_AT_MESSAGE_CREATE');
    assert.equal(rig.delivered.at(-1)?.replyTarget.msgId, id);
    return rig.delivered.at(-1);
  };
  return rig;
}

test('R4.1 关改图后同名图片仅本人能按需回看，换代不复活', async t => {
  const rig = await reviewRig(t);
  const { say, a, b, state } = rig;
  await say('photos', '图', { attachments: [a, b] });
  assert.equal((await say('other', '刚才那张', {}, 'M2')).referenceFiles.length, 0);
  const turn = await say('self', '刚才那张');
  assert.equal(turn.imageBlocks.length, 0);
  assert.equal(turn.referenceFiles.length, 2);
  const { run, claim } = await visionTurn(rig, turn);
  await assert.rejects(run('1'), /编号不可用/);
  claim();
  assert.equal((await run('2')).text, 'B');
  assert.equal((await run('1')).text, 'A');
  state.epoch++;
  await assert.rejects(run('2'), /编号不可用/);
  assert.equal((await say('next', '刚才那张')).referenceFiles.length, 0);
  assert.deepEqual(rig.requests, ['A', 'B']);
});

test('R4.1 上一条引用的第二张保留缺位，明确他人引用不能借旧图', async t => {
  const rig = await reviewRig(t);
  const { say, make, b, a } = rig;
  const quote = make('q1', 'old', [{ content_type: 'image/png' }, b]);
  quote.msg_elements[0].author = { member_openid: 'M1' };
  await say('q1', '看看', quote);
  const turn = await say('again', '上一条引用的第二张');
  assert.equal(turn.referenceFiles.length, 2);
  assert.match(turn.referenceFiles[1].label, /引用.*第2张/);
  const { run, claim } = await visionTurn(rig, turn);
  claim();
  await assert.rejects(run('1'), /编号不可用/);
  assert.equal((await run('2')).text, 'B');
  const other = make('q2', 'other', [a]);
  other.msg_elements[0].author = { member_openid: 'M2' };
  await say('q2', '看看', other);
  assert.equal((await say('later', '上一条引用的第二张')).referenceFiles.length, 0);
});

test('R4.1 RC.3 工具管线只向主模型补入选中图，与本轮内联合计限额', async t => {
  const { ToolExecutionPipeline } = await import('@deepseek-ai/dsh-tools/pipeline');
  const rig = await reviewRig(t);
  const { say, a, b, services, settings } = rig;
  const saved = [];
  services.attachments.saveImage = async ({ data, mediaType }) => {
    const attachmentId = String.fromCharCode(data.at(-1));
    saved.push(attachmentId);
    return { attachmentId, mediaType, bytes: data.length, width: 1, height: 2, name: 'private.png' };
  };
  settings.vision = { inlineMaxImages: 2 };
  await say('photos', '两张图', { attachments: [a, b] });
  const turn = await say('ask', '和刚才的第二张图比一下', { attachments: [a] });
  assert.equal(turn.imageBlocks.length, 1);
  assert.equal(turn.referenceFiles.length, 3);
  const { view, tool, claim, calls } = await visionTurn(rig, turn);
  claim();
  for (const extra of [{ peer: 'x' }, { path: '/tmp/x' }, { attachmentId: 'A' }, { url: 'https://example.invalid' }]) {
    await assert.rejects(view('3', extra), /编号不可用/);
  }
  assert.deepEqual(saved, ['A', 'B', 'A']);
  const value = await view('3');
  const pipeline = new ToolExecutionPipeline({}, {});
  const result = pipeline.createSuccessResult({ token: {}, arguments: { mode: 'view', image: '3' } }, tool, value);
  assert.deepEqual(result.content.map(c => c.type), ['text', 'image']);
  assert.equal(result.content[1].attachment.attachmentId, 'B');
  assert.doesNotMatch(JSON.stringify(result), /private|fileid|rkey|media\//);
  await assert.rejects(view('2'), /精读/);
  assert.deepEqual(saved, ['A', 'B', 'A', 'B']);
  assert.equal(calls.length, 0);
});

test('R4.1 独立模式和纯文字路由可精读，异步撤权后不交付原图', async t => {
  const rig = await reviewRig(t);
  const { say, a, settings, services, state } = rig;
  await say('photo', '图', { attachments: [a] });
  const { view, claim, run, calls } = await visionTurn(rig, await say('ask', '刚才那张'));
  claim();
  settings.vision = { mode: 'dedicated' };
  await assert.rejects(view('1'), /精读/);
  assert.equal((await run('1')).text, 'A');
  settings.vision = {};
  services.llm.resolveModelInfo = async () => ({ inputModalities: ['text'] });
  await assert.rejects(view('1'), /精读/);
  services.llm.resolveModelInfo = async () => ({ inputModalities: ['image'] });
  services.attachments.saveImage = async ({ data, mediaType }) => {
    state.profile = 'new';
    return { attachmentId: 'A', mediaType, bytes: data.length, width: 1, height: 1 };
  };
  await assert.rejects(view('1'), /编号不可用/);
  state.profile = 'profile';
  await assert.rejects(run('1'), /编号不可用/);
  assert.equal(calls.length, 1);
});

test('R4.1 自适应历史图不预取，原作者明确引用才按原索引取图', async t => {
  const { dispatch, a, requests, delivered, settings, make } = await adaptiveQuoteRig(t);
  settings.tools.capabilities.image_edit = false;
  await dispatch({ id: 'old', content: '留一张', message_scene: { ext: ['msg_idx=old-photo'] }, attachments: [a] });
  await dispatch({ id: 'now', content: '现在呢？' }, 'M2');
  await t.waitFor(() => assert.equal(delivered.length, 1));
  assert.deepEqual(requests, []);
  assert.match(delivered[0].text, /M1.*图片/s);
  await dispatch(make('quote', 'old-photo', [], '<@app-1> 看这张'), 'M1', 'GROUP_AT_MESSAGE_CREATE');
  assert.deepEqual(requests, ['A']);
  assert.equal(delivered.at(-1).imageBlocks[0].attachment.attachmentId, 'A');
});

test('R4.1 仅识图时明确引用同一旧图不重复下载，不借给他人', async t => {
  const { say, dispatch, make, a, requests } = await reviewRig(t);
  await dispatch({ id: 'old', content: '原图', message_scene: { ext: ['msg_idx=pic'] }, attachments: [a] });
  const quote = id => make(id, 'pic', []);
  const first = await say('one', '看看', quote('one'));
  assert.equal(first.referenceFiles.length, 1);
  const second = await say('two', '再看', quote('two'));
  assert.equal(second.referenceFiles[0].path, first.referenceFiles[0].path);
  assert.equal((await say('three', '我也看', quote('three'), 'M2')).referenceFiles.length, 0);
  assert.deepEqual(requests, ['A']);
});

for (const type of ['GROUP_AT_MESSAGE_CREATE', 'C2C_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE']) {
  test('R4.2 分入口切换引用图文展示，回退不重放 · ' + type, async t => {
    const { inlineSamples } = await import('./qq-inbound.fixture.mjs');
    const event = inlineSamples.find(s => s.label === '引用图文逆序').event;
    const entries = new Set([type === 'C2C_MESSAGE_CREATE' ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE']);
    const { requests, delivered, dispatchEvent, transport } = await adaptiveQuoteRig(t, { nodeQuoteEntries: entries });
    const scope = type === 'C2C_MESSAGE_CREATE' ? 'c2c' : 'group';
    const input = async (id, conflict = false) => {
      const raw = immediateEvent(event, scope, id, 'dest');
      if (type === 'GROUP_MESSAGE_CREATE') raw.content = '看看这两张？';
      if (conflict) raw.message_scene.ext.push('ref_msg_idx=B');
      const { msg } = dispatchEvent(type, raw, 'app-1');
      await transport.bot.handleInboundMessage(msg);
    };
    const deliver = async (id, n) => {
      await input(id);
      await t.waitFor(() => assert.equal(delivered.length, n));
      const result = delivered.at(-1);
      assert.equal(result.replyTarget.msgId, id);
      assert.equal(result.replyTarget.targetId, 'dest');
      assert.deepEqual(result.referenceFiles.map(file => file.label), ['引用第1张', '引用第2张']);
      assert.deepEqual(requests, Array(n).fill(['A','B']).flat());
      return result.text;
    };
    const ordered = /前\[引用第2张\]中\[引用第1张\]后/;
    assert.doesNotMatch(await deliver('before', 1), ordered);
    entries.clear();
    entries.add(type);
    const active = await deliver('active', 2);
    assert.match(active, ordered);
    assert.doesNotMatch(active, /attachmentIndex|rkey|fileid/);
    entries.clear();
    await input('active');
    assert.doesNotMatch(await deliver('after', 3), ordered);
    entries.add(type);
    await input('conflict', true);
    await t.waitFor(() => assert.equal(delivered.length, 4));
    assert.equal(delivered.at(-1).referenceFiles.length, 0);
    assert.doesNotMatch(delivered.at(-1).text, ordered);
    assert.equal(requests.length, 6);
  });
}

async function mixedEvents() {
  const { inlineSamples } = await import('./qq-inbound.fixture.mjs');
  const event = label => structuredClone(inlineSamples.find(s => s.label === label).event);
  return { current: event('本条图文逆序'), quoted: event('引用图文逆序') };
}
const mixedCurrent = /前\[本条第2张\]中\[本条第1张\]后/;
const mixedQuote = /前\[引用第2张\]中\[引用第1张\]后/;

test('R4.2 本条混排按原图号展示，移除入口后不重投，召回只含原话', async t => {
  const { current } = await mixedEvents();
  const type = 'GROUP_AT_MESSAGE_CREATE';
  const entries = new Set(['C2C_MESSAGE_CREATE']);
  const { dispatch, delivered, requests, rows } = await adaptiveQuoteRig(t, { nodeMessageEntries: entries });
  const send = id => dispatch({ ...current, id, content: '<@app-1> ' + current.content }, 'M1', type);
  await send('before');
  assert.doesNotMatch(delivered[0].text, mixedCurrent);
  entries.add(type);
  await send('on');
  const result = delivered[1];
  assert.match(result.text, mixedCurrent);
  assert.doesNotMatch(result.text, /attachmentIndex|<@app-1>|rkey|fileid/);
  assert.equal(result.recallQuery, '前 中 后');
  assert.deepEqual(result.referenceFiles.filter(f => !f.implicit).map(f => f.label), ['本条第1张', '本条第2张']);
  assert.deepEqual(result.imageBlocks.map(b => b.attachment.attachmentId), ['A', 'B']);
  assert.match(rows[1].content, mixedCurrent);
  entries.clear();
  await send('on');
  await send('off');
  assert.equal(delivered.length, 3);
  assert.doesNotMatch(delivered[2].text, mixedCurrent);
  assert.equal(requests.join(''), 'ABABAB');
});

test('R4.2 私聊合并混排按各自条目展示，排队中回退不改变已接收消息', async t => {
  const { current, quoted } = await mixedEvents();
  const entries = new Set(['C2C_MESSAGE_CREATE']);
  const { merge, requests, records, dispatch, delivered } = await privateBatchRig(t, undefined,
    { nodeMessageEntries: entries, nodeQuoteEntries: entries });
  const first = { ...current, id: 'one' }, second = { ...quoted, id: 'two', content: '第二条' };
  const result = await merge([first, second], () => entries.clear());
  assert.equal(result.replyTarget.msgId, 'one');
  const [one, two] = result.text.split('[私聊第2条]');
  assert.match(one, mixedCurrent);
  assert.match(two, mixedQuote);
  assert.equal(result.recallQuery, '前 中 后\n第二条');
  assert.deepEqual(result.referenceFiles.map(f => f.label),
    ['第1条·本条第1张','第1条·本条第2张','第2条·引用第1张','第2条·引用第2张']);
  assert.match(records[1].content, mixedCurrent);
  assert.match(records[2].content, mixedQuote);
  await dispatch(first);
  await dispatch(second);
  await dispatch({ ...first, id: 'restored' });
  assert.equal(delivered.length, 3);
  assert.doesNotMatch(delivered[2].text, mixedCurrent);
  assert.equal(requests.join(''), 'ABABAB');
});

test('R4.2 自适应历史混排只展示原位置，末条独立授权，回退后同批不重放', async t => {
  const { current, quoted } = await mixedEvents();
  const entries = new Set(['GROUP_MESSAGE_CREATE']);
  const { dispatch, requests, rows, delivered } = await adaptiveQuoteRig(t,
    { nodeMessageEntries: entries, nodeQuoteEntries: entries });
  const old = { ...quoted, id: 'old', content: current.content, attachments: current.attachments };
  const last = { ...current, id: 'last', content: '现在呢？' + current.content };
  await dispatch(old, 'M1');
  await dispatch(last, 'M2');
  await t.waitFor(() => assert.equal(delivered.length, 1));
  const result = delivered[0];
  const [history, now] = result.text.split('[Chat history ends]');
  assert.match(history, /M1/);
  assert.match(history, mixedQuote);
  assert.match(history, mixedCurrent);
  assert.match(now, mixedCurrent);
  assert.doesNotMatch(now, mixedQuote);
  assert.match(rows[0].content, mixedCurrent);
  assert.equal(result.senderId, 'M2');
  assert.equal(result.recallQuery, '现在呢？前 中 后');
  assert.deepEqual(result.referenceFiles.map(f => f.source), ['本条', '本条']);
  assert.equal(requests.join(''), 'AB');
  entries.clear();
  await dispatch(old, 'M1');
  await dispatch(last, 'M2');
  await dispatch({ ...last, id: 'restored' }, 'M2');
  await t.waitFor(() => assert.equal(delivered.length, 2));
  assert.doesNotMatch(delivered[1].text, mixedCurrent);
  assert.equal(requests.join(''), 'ABAB');
  assert.equal(rows.length, 3);
});
