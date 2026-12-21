// 仅在 verify-agent-loop 创建的临时 CLI 内运行。只中止当前探针自身，不使用外部 PID。
import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import * as sdk from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { createQqTransportFactory } from './node_modules/dsh-qqbot-buddy/lib/qq/gateway.js';

const peer = 'group:fixture';

export async function crashReplay(runtime, model, phase) {
  const { host, config, db, memory } = runtime;
  const recovering = phase === 'crash-recover';
  const sent = [];
  const sending = Promise.withResolvers();
  let tools = 0;
  host.ctx.on('session/event', (_, event) => {
    if (event.type === 'tool/result') tools++;
  });
  model.script = function* () {
    const call = model.calls % 2 === 1;
    if (call) yield { type: 'tool-call-delta', index: 0, id: 'save-' + model.calls,
      name: 'memory_save', argumentsDelta: JSON.stringify({ content: (recovering ? 'fresh observation ' : 'local notebook ') + model.calls }) };
    else yield { type: 'text-delta', index: 0, text: 'done' };
    yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } };
  };
  class OfflineBot extends sdk.QQBot {
    async start() { await this.emit('ready'); }
    stop() {}
    async send({ target }) {
      sent.push(target.msgId);
      if (!recovering) {
        sending.resolve();
        return new Promise(() => {});
      }
      return { id: 'local-' + sent.length };
    }
  }
  const { createConversationsStore } = await import('./node_modules/dsh-qqbot-buddy/lib/core/conversations/store.js');
  const convStore = createConversationsStore({ db });
  const access = { groupMode: 'allowlist', groupAllow: ['fixture'], c2cMode: 'disabled' };
  const factory = createQqTransportFactory({
    ctx: host.ctx, runtime: { ...runtime, cfgBase: { ...runtime.cfgBase, access }, cfg: { ...runtime.cfg, access } },
    sdk: { ...sdk, QQBot: OfflineBot }, logger: host.logger,
  });
  const results = [];
  for (const stage of recovering ? ['before', 'after'] : [phase.slice(6)]) {
    const appId = stage === 'before' ? '7001' : '7002';
    const bot = recovering ? config.listBots().find(b => b.appId === appId)
      : config.createBot({ name: stage, appId, appSecret: 'fixture', enabled: true });
    if (!recovering) convStore.saveBotAccess(bot.id, { group: { mode: 'allowlist', allow: ['fixture'] }, c2c: { mode: 'disabled', allow: [] } });
    const instance = host.ensureRuntime(bot.id);
    const transport = host.registerTransport(bot.id, factory);
    await transport.start();
    const record = await instance.getOrCreate(peer);
    const { agent } = record;
    const count = () => db.prepare('SELECT count(*) AS n FROM qq_inbox_seen WHERE bot_id = ? AND pending_seq IS NULL').get(bot.id).n;
    const writes = () => memory.list({ botId: bot.id, peer }).length;
    const dispatch = id => {
      const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
        id, group_openid: 'fixture', author: { member_openid: 'u' }, content: '<@' + appId + '> same',
      }, appId);
      return transport.bot.handleInboundMessage(msg);
    };
    if (!recovering) {
      if (stage === 'before') {
        void agent.runMaintenance(() => new Promise(() => {}));
        const original = instance.followup.bind(instance);
        const accepted = Promise.withResolvers();
        instance.followup = async (...args) => {
          accepted.resolve(await original(...args));
          return new Promise(() => {});
        };
        void dispatch('original');
        assert.equal((await accepted.promise).ok, true);
        assert.equal(agent.inbox.nextTurn.length, 1);
        assert.equal(count(), 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM qq_inbox_seen WHERE bot_id = ? AND pending_seq IS NOT NULL').get(bot.id).n, 1);
      } else {
        void dispatch('original');
        await sending.promise;
        // 模型可以先于 JSONL flush 结束。等两个条件都满足后再中止。
        await instance.whenIdle(peer);
        while (count() !== 1) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(tools, 1);
        assert.equal(writes(), 1);
        assert.equal(transport.diagnostics().counters.sendReceipts, 0);
      }
      await host.ctx.get('sessions').flush(agent.session);
      const stats = { inbox: agent.inbox.nextTurn.length, seen: count(), calls: model.calls, tools, writes: writes(), sends: sent.length };
      writeSync(1, 'BUDDY_LOOP_OK ' + phase + ' ' + JSON.stringify(stats) + '\n');
      process.kill(process.pid, 'SIGKILL');
      throw new Error('探针未中止');
    }
    await instance.whenIdle(peer);
    const pending = agent.inbox.nextTurn.length;
    const baseline = [model.calls, tools, sent.length];
    await dispatch('original');
    await instance.whenIdle(peer);
    assert.equal(agent.inbox.nextTurn.length, pending);
    const replay = [model.calls, tools, sent.length].map((n, i) => n - baseline[i]);
    results.push({ stage, pending, replay, writes: writes() });
    await dispatch('fresh');
    await instance.whenIdle(peer);
    assert.equal(writes(), stage === 'before' ? 1 : 2, '失去发起人凭据的旧入箱不能写记忆');
    assert.equal(agent.inbox.nextTurn.length, 0);
    assert.equal(transport.diagnostics().counters.sendReceipts, 1);
    assert.equal(transport.diagnostics().context.turns.filter(t => t.route === 'qq').length, 1);
    await transport.stop();
  }
  assert.deepEqual(results.map(r => r.replay), [[0, 0, 0], [0, 0, 0]], JSON.stringify({ results, sent }));
  assert.deepEqual(results.map(r => [r.pending, r.writes]), [[1, 0], [0, 1]]);
  // 新消息唤醒旧队列。缺少进程内凭据的旧输入在模型前拒绝，新输入照常执行。
  assert.deepEqual(sent, ['fresh', 'fresh']);
  assert.equal(model.calls, 4);
  assert.equal(tools, 2);
  return { results, calls: model.calls, tools, sent };
}
