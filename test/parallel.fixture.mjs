// 两个 RC.1 CLI 共用探针专属 HOME、SQLite 和 JSONL。用 IPC 约定写锁交接时点。
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import * as sdk from '@tencent-connect/qqbot-nodejs';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { createQqTransportFactory } from './node_modules/dsh-qqbot-buddy/lib/qq/gateway.js';

export async function parallel(runtime, model, phase) {
  const writer = phase === 'writer';
  const { host, config, db } = runtime;
  const appId = '7101';
  const bot = writer ? config.listBots().find(b => b.appId === appId)
    : config.createBot({ name: 'parallel', appId, appSecret: 'fixture', enabled: true });
  const instance = host.ensureRuntime(bot.id);
  const sent = [];
  const inbox = [];
  const inputs = [];
  host.ctx.on('agent/inbox/inserted', ({ message }) => {
    if (message.source?.kind === 'user') {
      inbox.push(message.id);
      inputs.push(message.content.map(part => part.text).join(''));
    }
  });
  let tools = 0;
  host.ctx.on('session/event', (_, event) => {
    if (event.type === 'tool/result') tools++;
  });
  model.script = function* () {
    const save = model.calls % 2 === 1;
    if (save) yield { type: 'tool-call-delta', index: 0, id: 'save-' + model.calls,
      name: 'memory_save', argumentsDelta: JSON.stringify({ content: phase + ' notebook ' + model.calls }) };
    else yield { type: 'text-delta', index: 0, text: 'done' };
    yield { type: 'finish', reason: { kind: save ? 'tool-calls' : 'stop' } };
  };
  class Local extends sdk.QQBot {
    async start() { await this.emit('ready'); }
    stop() {}
    async send({ target }) {
      sent.push(target.targetId + '/' + target.msgId);
      return { id: 'local-' + sent.length };
    }
  }
  const access = { groupMode: 'allowlist', groupAllow: ['race', 'queued', 'missing', 'first'], c2cMode: 'allowlist', c2cAllow: ['private'] };
  if (!writer) {
    const { createConversationsStore } = await import('./node_modules/dsh-qqbot-buddy/lib/core/conversations/store.js');
    createConversationsStore({ db: runtime.db }).saveBotAccess(bot.id, {
      group: { mode: 'allowlist', allow: access.groupAllow },
      c2c: { mode: 'allowlist', allow: access.c2cAllow },
    });
  }
  const transport = host.registerTransport(bot.id, createQqTransportFactory({
    ctx: host.ctx, runtime: { ...runtime, cfgBase: { ...runtime.cfgBase, access }, cfg: { ...runtime.cfg, access } },
    sdk: { ...sdk, QQBot: Local, typingIndicator: () => (_, next) => next() }, logger: host.logger,
  }));
  await transport.start();
  const dispatch = (group, id = 'shared') => {
    const { msg } = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
      id, group_openid: group, author: { member_openid: 'u' }, content: '<@7101> same',
    }, appId);
    return transport.bot.handleInboundMessage(msg);
  };
  const direct = id => {
    const { msg } = dispatchEvent('C2C_MESSAGE_CREATE', {
      id, author: { user_openid: 'private' }, content: id,
    }, appId);
    return transport.bot.handleInboundMessage(msg);
  };
  const stats = () => ({ calls: model.calls, tools, sent: [...sent], receipts: transport.diagnostics().counters.sendReceipts });
  if (writer) {
    await dispatch('race');
    assert.deepEqual(stats(), { calls: 2, tools: 1, sent: ['race/shared'], receipts: 1 });
    await dispatch('first');
    await direct('head');
    await direct('old');
    assert.deepEqual(stats(), { calls: 8, tools: 4, sent: ['race/shared', 'first/shared', 'private/head', 'private/old'], receipts: 4 });
    const followup = instance.followup.bind(instance);
    const paused = [Promise.withResolvers(), Promise.withResolvers()];
    instance.followup = async (peer, input) => {
      const missing = peer === 'group:missing';
      if (missing) {
        const stage = input.beforeInbox;
        input.beforeInbox = (...args) => { stage(...args); throw new Error('fixture before insertion'); };
      }
      paused[Number(missing)].resolve(await followup(peer, input));
      return new Promise(() => {});
    };
    for (const [index, group] of ['queued', 'missing'].entries()) {
      const { agent } = await instance.getOrCreate('group:' + group);
      void agent.runMaintenance(() => new Promise(() => {}));
      void dispatch(group);
      const result = await paused[index].promise;
      assert.equal(result.ok, index === 0);
      assert.equal(agent.inbox.nextTurn.length, 1 - index);
      await host.ctx.get('sessions').flush(agent.session);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM qq_inbox_seen WHERE bot_id=? AND pending_seq IS NOT NULL').get(bot.id).n, 2);
    const release = once(process, 'message');
    assert.equal(inbox.length, 5);
    process.send(stats());
    await release;
    return stats();
  }

  // 后接管的一方先通过入站查重，再暂停在取得会话写权之前。
  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const open = instance.getOrCreate.bind(instance);
  let busy = 0;
  instance.getOrCreate = async peer => {
    if (peer === 'group:race') { waiting.resolve(); await resume.promise; }
    try { return await open(peer); }
    catch (err) { if (err.name === 'SessionAlreadyOwnedError') busy++; throw err; }
  };
  const race = dispatch('race');
  await waiting.promise;
  // 两边首次恢复都判定会话缺失后，再让另一进程先创建。分开验证仍占用和已经释放。
  const agents = host.ctx.get('agents');
  const collisions = [];
  async function pauseCreate(start, gate) {
    const creating = Promise.withResolvers();
    const gated = {
      get: id => agents.get(id),
      resume: opts => agents.resume(opts),
      async create(opts) {
        creating.resolve();
        await gate.promise;
        try { return await agents.create(opts); }
        catch (err) { collisions.push(err.name); throw err; }
      },
    };
    instance.host = { ...host, ctx: new Proxy(host.ctx, {
      get(target, key) {
        if (key !== 'get') return target[key];
        return name => name === 'agents' ? gated : target.get(name);
      },
    }) };
    try {
      const done = start();
      await creating.promise;
      return { done };
    } finally {
      instance.host = host;
    }
  }
  const locked = Promise.withResolvers();
  const firstGroup = await pauseCreate(() => dispatch('first'), locked);
  const head = await pauseCreate(() => direct('head'), resume);
  const buffered = [direct('old'), direct('keep'), direct('tail')];
  await new Promise(resolve => setImmediate(resolve));
  const child = fork(process.argv[1], process.argv.slice(2), {
    silent: true, env: { ...process.env, BUDDY_LOOP_PHASE: 'writer' },
  });
  const exited = once(child, 'exit');
  const errors = [];
  child.stdout.resume();
  child.stderr.on('data', data => {
    for (const line of String(data).split('\n')) if (line.startsWith('BUDDY_LOOP_FAIL ')) errors.push(line);
  });
  try {
    const [first] = await Promise.race([once(child, 'message'), exited]);
    assert.equal(first?.tools, 4, errors.join('\n'));
    locked.resolve();
    await firstGroup.done;
    await dispatch('missing');
    await dispatch('queued');
    assert.equal(busy, 3);
    assert.equal(model.calls, 0);
    child.send('release');
    assert.equal((await exited)[0], 0);
    resume.resolve();
    await Promise.all([race, head.done, ...buffered]);
    assert.deepEqual(collisions, ['SessionAlreadyExistsError', 'SessionAlreadyExistsError']);
    await dispatch('queued');
    await dispatch('missing');
    const takeover = stats();
    assert.deepEqual(takeover, { calls: 4, tools: 2, sent: ['private/keep', 'missing/shared'], receipts: 2 }, JSON.stringify({ takeover, inputs }));
    assert.equal(inputs[0], 'keep\ntail');
    assert.equal(instance.sessions.get('group:queued').agent.inbox.nextTurn.length, 1);
    assert.equal(inbox.length, 2);
    await dispatch('queued', 'fresh');
    assert.equal(inbox.length, 3);
    // 旧进程已入箱的 queued 不得借新进程或新输入的身份执行。
    assert.deepEqual(stats(), { calls: 6, tools: 3, sent: ['private/keep', 'missing/shared', 'queued/fresh'], receipts: 3 });
    return { busy, collisions: collisions.length, first, takeover, final: stats() };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await transport.stop();
  }
}
