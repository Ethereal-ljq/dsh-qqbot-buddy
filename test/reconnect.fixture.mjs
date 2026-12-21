// 仅在 verify-agent-loop 的隔离 profile 中加载。SDK 的两个 HTTP 入口和 WS 都指向回环。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import * as sdk from '@tencent-connect/qqbot-nodejs';
import { createQqTransportFactory } from './node_modules/dsh-qqbot-buddy/lib/qq/gateway.js';

async function until(check, label) {
  for (let i = 0; i < 600; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(label);
}

export async function reconnect(runtime, model) {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/app/getAppAccessToken') res.end(JSON.stringify({ access_token: 'local', expires_in: 7200 }));
    else if (req.url === '/gateway') res.end(JSON.stringify({ url: 'ws://' + address }));
    else res.writeHead(404).end();
  });
  const gateway = new WebSocketServer({ server });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = '127.0.0.1:' + server.address().port;
  const baseUrl = 'http://' + address;
  const handshakes = [];
  let socket;
  const send = packet => socket.send(JSON.stringify(packet));
  const dispatch = (s, t, d) => send({ op: 0, s, t, d });
  const message = (s, id) => dispatch(s, 'GROUP_AT_MESSAGE_CREATE', {
    id, group_openid: 'fixture', author: { member_openid: 'local-user' }, content: '<@5678> same',
  });
  gateway.on('connection', ws => {
    socket = ws;
    ws.once('message', raw => {
      const { op, d } = JSON.parse(raw);
      handshakes.push([op, d.session_id, d.seq]);
      if (handshakes.length === 1) dispatch(1, 'READY', { session_id: 'one' });
    });
    send({ op: 10, d: { heartbeat_interval: 60000 } });
  });

  const sent = [], inbox = [], handled = [], lifecycle = [];
  class LocalBot extends sdk.QQBot {
    constructor(opts) {
      super({ ...opts, baseUrl, tokenBaseUrl: baseUrl, reconnect: { delays: [20], maxAttempts: 4 } });
      for (const event of ['ready', 'resumed', 'disconnected']) {
        this.on(event, data => lifecycle.push(event === 'disconnected' ? [data.code, data.willReconnect] : event));
      }
    }
    handleInboundMessage(msg) {
      const done = super.handleInboundMessage(msg);
      handled.push(done);
      return done;
    }
    async send(opts) {
      sent.push([opts.target.msgId, opts.markdown?.content]);
      return { id: 'local-' + sent.length };
    }
  }
  const { host, config } = runtime;
  const bot = config.createBot({ name: 'loopback', appId: '5678', appSecret: 'fixture', enabled: true });
  const instance = host.ensureRuntime(bot.id);
  const followup = instance.followup;
  instance.followup = async (peer, input) => {
    const result = await followup.call(instance, peer, input);
    if (result.ok) inbox.push(input.replyTarget.msgId);
    return result;
  };
  let listeners = 0;
  const ctx = {
    on(event, handler) {
      assert.equal(event, 'session/event');
      const off = host.ctx.on(event, handler);
      listeners++;
      return () => { listeners--; off(); };
    },
  };
  const { createConversationsStore } = await import('./node_modules/dsh-qqbot-buddy/lib/core/conversations/store.js');
  const access = { groupMode: 'allowlist', groupAllow: ['fixture'], c2cMode: 'disabled' };
  createConversationsStore({ db: runtime.db }).saveBotAccess(bot.id, {
    group: { mode: 'allowlist', allow: ['fixture'] },
    c2c: { mode: 'disabled', allow: [] },
  });
  const transport = host.registerTransport(bot.id, createQqTransportFactory({
    ctx, runtime: { ...runtime, cfgBase: { ...runtime.cfgBase, access }, cfg: { ...runtime.cfg, access } },
    sdk: { ...sdk, QQBot: LocalBot }, logger: host.logger,
  }));
  const gate = model.pauseNext();
  try {
    await transport.start();
    const first = transport.bot;
    assert.deepEqual(handshakes, [[2, undefined, undefined]]);
    message(2, 'a');
    await gate.entered.promise;
    socket.terminate();
    await until(() => handshakes.length === 2, '首次 RESUME');
    assert.equal(instance.snapshot().connection.state, 'resuming');
    assert.equal(transport.ready, false);
    assert.deepEqual(handshakes[1], [6, 'one', 2]);
    dispatch(3, 'RESUMED', {});
    await until(() => transport.ready, 'RESUMED 后恢复就绪');
    message(4, 'a');
    message(5, 'b');
    await until(() => handled.length === 3, '恢复后重投');
    assert.equal(model.calls, 1);
    gate.release.resolve();
    await Promise.all(handled);
    await until(() => sent.length === 2, '首轮回复');
    socket.terminate();
    await until(() => handshakes.length === 3, '第二次 RESUME');
    assert.equal(transport.ready, false);
    assert.deepEqual(handshakes[2], [6, 'one', 5]);
    send({ op: 9, d: false });
    await until(() => handshakes.length === 4, '会话失效后重新 IDENTIFY');
    assert.deepEqual(handshakes[3], [2, undefined, undefined]);
    assert.equal(transport.ready, false);
    dispatch(1, 'READY', { session_id: 'two' });
    await until(() => transport.ready, '新会话就绪');
    assert.equal(instance.snapshot().connection.state, 'connected');
    assert.equal(instance.snapshot().connection.reconnects, 3);
    message(2, 'b');
    message(3, 'c');
    await until(() => handled.length === 5, '新会话重投');
    await Promise.all(handled);
    await until(() => transport.diagnostics().counters.replies === 3, '最终回复');
    assert.equal(transport.bot, first);
    assert.deepEqual(lifecycle, ['ready', [1006, true], 'resumed', [1006, true], [1000, true], 'ready']);
    assert.equal(listeners, 1);
    assert.deepEqual(inbox, ['a', 'b', 'c']);
    assert.deepEqual(sent, [['a', 'response-1'], ['b', 'response-2'], ['c', 'response-3']]);
    const { counters, context } = transport.diagnostics();
    assert.equal(counters.received, 5);
    assert.equal(counters.sendReceipts, 3);
    assert.equal(model.calls, 3);
    assert.equal(context.steps.length, 3);
    assert.equal(context.turns.length, 3);
    assert.ok(context.turns.every(t => t.outcome === 'completed' && t.delivery?.receipts === 1));
    return { connections: handshakes.length, events: counters.received, inbox: inbox.length,
      calls: model.calls, replies: sent.length, receipts: counters.sendReceipts, listeners };
  } finally {
    gate.release.resolve();
    instance.followup = followup;
    await transport.stop();
    for (const ws of gateway.clients) ws.terminate();
    gateway.close();
    server.close();
    assert.equal(listeners, 0);
  }
}
