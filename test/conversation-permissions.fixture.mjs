// 仅由 verify-agent-loop 的临时 Web profile 加载。使用真实 SDK 中间件和宿主，模型与 QQ 发送均为内存模拟。
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { adminStatus } from './node_modules/dsh-qqbot-buddy/lib/qq/commands.js';
import { createTurnAuthority, combineInputs } from './node_modules/dsh-qqbot-buddy/lib/qq/turn-authority.js';
import { createAccessPolicy } from './node_modules/dsh-qqbot-buddy/lib/qq/access.js';
import { routes as migration } from './node_modules/dsh-qqbot-buddy/lib/console/api/permission-migration.js';
import { routes as policies } from './node_modules/dsh-qqbot-buddy/lib/console/api/permissions.js';

export async function verifyPermissions({ runtime, model, instance, transport, sent, dispatchEvent, gate, message }) {
  const { config, db, host, memory } = runtime;
  const ctx = host.ctx;
  const botId = instance.id;
  const peer = 'group:fixture';
  const profile = config.listProfiles(botId)[0].id;
  const admin = 'legacy';
  const member = 'member';
  // 假传输已接管，autoStart 关闭。真实 groupScope 会丢弃停用 Bot 的攒批。
  config.updateBot(botId, { enabled: true });
  config.patchSettings(botId, { admin: { enabled: true, openids: [admin] },
    reply: { mode: 'adaptive', cooldownMs: 0, debounceMs: 1000 } });
  function dispatch(id, sender, group = 'fixture', mention = true) {
    const { msg } = dispatchEvent(mention ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE', {
      id, group_openid: group, author: { member_openid: sender },
      content: (mention ? '<@1234> ' : '') + id + '？',
    }, '1234');
    return transport.bot.handleInboundMessage(msg);
  }
  const routes = () => instance.sessions.get(peer)?.replyRoutes;
  function identity() {
    const target = routes()?.target();
    const sender = routes()?.imageInput()?.senderId;
    return [target?.msgId, sender, sender && adminStatus(instance.settingsFor(peer).admin, sender).allowed];
  }
  const none = [undefined, undefined, undefined];
  const observed = [];
  let combined = false;
  let batch;
  const stream = model.stream.bind(model);
  model.stream = async function* (request) {
    observed.push(identity());
    if (routes()?.target()?.msgId === 'last') {
      combined = request.messages.some(m => m.role === 'user' && /earlier？.*last？/s.test(JSON.stringify(m.content)));
      const authority = routes().authority();
      batch = { inputs: authority.inputs.map(i => [i.id, i.sender]), tools: request.tools?.map(t => t.name) ?? [],
        code: ctx.get('tools').checkGuards({ agent: instance.sessions.get(peer).agent,
          name: 'memory_save', callId: 'mixed-guard', arguments: {} })?.info.code };
    }
    yield* stream(request);
  };

  await dispatch('blocked', admin, 'future');
  assert.equal(transport.diagnostics().counters.blocked, 1);
  assert.equal(instance.sessions.size, 0);
  for (const table of ['sessions', 'messages', 'flow_messages', 'members', 'memories', 'qq_inbox_seen']) {
    assert.equal(db.prepare('SELECT count(*) n FROM ' + table + ' WHERE bot_id=?').get(botId).n, 0, table);
  }
  assert.deepEqual([model.calls, sent.length], [0, 0]);

  // 第一轮暂停，普通群员紧随，Web 和任务走 RC.3 的真实控制器与投递函数。
  const first = dispatch('first', admin);
  await gate.entered.promise;
  const { agent, sessionId } = instance.sessions.get(peer);
  const second = dispatch('second', member);
  const web = async requestId => {
    const result = await ctx.get('sessionController').prompt({
      sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: 'offline-web' }],
    }, new AbortController().signal);
    assert.equal(result.accepted, true);
  };
  const schedule = agent => ctx.get('schedule').runtime.send(agent, 'offline-task', []);
  await web('web-1');
  await schedule(agent);
  assert.deepEqual(identity(), ['first', admin, true]);
  gate.release.resolve();
  await Promise.all([first, second]);
  await instance.whenIdle(peer);
  assert.deepEqual(observed, [['first', admin, true], none, none, ['second', member, false]]);
  assert.deepEqual(sent.map(([id]) => id), ['first', 'second']);

  // 同一 DSH 回合合并两种来源，不能沿用 QQ 目标。
  agent.inject(message('schedule'));
  await dispatch('mixed', admin);
  await instance.whenIdle(peer);
  assert.deepEqual(observed[4], none);
  assert.equal(transport.diagnostics().context.turns.at(-1).route, 'mixed');
  assert.equal(sent.length, 2);

  // 自适应仍保留文字目标，工具声明和执行都不能借用最后一人的身份。
  await dispatch('earlier', member, 'fixture', false);
  await dispatch('last', admin, 'fixture', false);
  for (let n = 0; n < 300 && sent.length === 2; n++) await delay(10);
  await instance.whenIdle(peer);
  assert.deepEqual(observed[5], ['last', undefined, undefined]);
  assert.deepEqual(batch, { inputs: [['earlier', member], ['last', admin]], tools: [], code: 'BUDDY_MIXED_INPUT' });
  assert.equal(combined, true, '两个不同发言人的输入确实进入同一模型请求');
  assert.equal(sent[2]?.[0], 'last');
  assert.deepEqual(db.prepare("SELECT sender_id FROM flow_messages WHERE bot_id=? AND message_id IN ('earlier','last') ORDER BY id")
    .all(botId).map(r => r.sender_id), [member, admin]);

  const record = instance.sessions.get(peer);
  record.lastActivity = 1;
  assert.equal(await instance.disposeIdleSessions(1), 1);
  const restored = await instance.getOrCreate(peer);
  assert.notEqual(restored.agent, agent);
  assert.equal(restored.sessionId, sessionId);
  assert.deepEqual(identity(), none);
  await schedule(restored.agent);
  await instance.whenIdle(peer);
  await web('web-2');
  await instance.whenIdle(peer);
  assert.deepEqual(observed.slice(6), [none, none]);
  assert.equal(sent.length, 3);

  // 在真实工具落库时取证。第一条允许写，第二条已排队，撤权再恢复也不能复用旧声明。
  const writes = [];
  const save = memory.save;
  memory.save = function (args) {
    writes.push(identity());
    return save.call(this, args);
  };
  const hold = Promise.withResolvers();
  const release = Promise.withResolvers();
  const results = [];
  const off = ctx.on('session/event', (session, event) => {
    if (session.header.id === sessionId && event.type === 'tool/result') results.push(event.data);
  });
  const declarations = [];
  model.script = async function* ({ tools = [] }) {
    const step = declarations.length;
    declarations.push(tools.some(t => t.name === 'memory_save'));
    const call = step === 0;
    if (step === 1) {
      hold.resolve();
      await release.promise;
    }
    yield { type: 'text-delta', index: 0, text: call ? 'checking' : 'done' };
    if (call) yield { type: 'tool-call-delta', index: 1, id: 'probe-' + step, name: 'memory_save',
      argumentsDelta: JSON.stringify({ content: step === 0 ? 'offline-blue' : 'offline-forbidden' }) };
    yield { type: 'finish', reason: { kind: call ? 'tool-calls' : 'stop' } };
  };
  try {
    const writing = dispatch('write', member);
    await hold.promise;
    const issuer = createTurnAuthority({ botId, appId: '1234', db, base: runtime.cfgBase,
      loaded: createAccessPolicy(runtime.cfg.access), connected: () => true });
    const replyTarget = { scope: 'group', targetId: 'fixture', msgId: 'queued' };
    const authority = combineInputs([issuer.issue(peer, admin, 'queued')], peer, replyTarget);
    const queued = await instance.followup(peer, { text: 'queued', senderId: admin, replyTarget, authority });
    assert.equal(queued.ok, true);
    assert.equal(restored.agent.inbox.nextTurn.length, 1);
    config.patchSettings(botId, { admin: { enabled: true, openids: [] } });
    config.updateProfile(profile, { data: { tools: { deny: ['memory_save'] } } });
    config.updateProfile(profile, { data: { tools: { deny: [] } } });
    assert.equal(ctx.get('tools').checkGuards({ agent: restored.agent, name: 'memory_save',
      arguments: { content: 'offline-forbidden' }, callId: 'stale-probe' })?.info.code, 'BUDDY_STALE_INPUT');
    release.resolve();
    await writing;
    await instance.whenIdle(peer);
  } finally {
    release.resolve();
    off();
    memory.save = save;
    model.script = null;
  }
  assert.deepEqual(declarations, [true, true]);
  assert.equal(restored.agent.inbox.nextTurn.length, 0);
  assert.deepEqual(observed.slice(8), [
    ['write', member, false], ['write', member, false],
  ]);
  assert.deepEqual(results.map(r => [r.message.toolCallId, !!r.message.isError]), [['probe-0', false]]);
  assert.deepEqual(writes, [['write', member, false]]);
  assert.deepEqual(memory.list({ botId, peer }).map(m => m.text), ['offline-blue']);
  assert.deepEqual(sent.map(([id]) => id), ['first', 'second', 'last']);
  assert.deepEqual(identity(), none);

  // 只检查宿主参数守卫，不真正创建任务、转发消息或启动 shell。
  const guard = (name, args = {}) => ctx.get('tools').checkGuards({
    name, agent: restored.agent, arguments: args, callId: 'offline',
  })?.info.code;
  const allow = ['session_send_message', 'schedule_create', 'schedule_list', 'skill', 'qqbot_send_file'];
  config.updateProfile(profile, { data: { tools: { allow, skills: ['safe'], sessionTargets: ['selected'] } } });
  assert.equal(guard('session_send_message', { session_id: 'selected' }), undefined);
  assert.equal(guard('session_send_message', { session_id: 'other' }), 'BUDDY_SESSION_TARGET');
  assert.equal(guard('schedule_create', { target: 'this_session' }), undefined);
  assert.equal(guard('schedule_create', { target: 'new' }), 'BUDDY_SCHEDULE_TARGET');
  assert.equal(guard('schedule_list'), 'BUDDY_DENIED');
  assert.equal(guard('skill', { name: 'safe' }), undefined);
  assert.equal(guard('skill', { name: 'other' }), 'BUDDY_SKILL');
  assert.equal(guard('run_code'), 'BUDDY_NATIVE_ONLY');
  assert.equal(guard('qqbot_send_file'), 'BUDDY_QQ_TARGET');
  config.updateProfile(profile, { data: { tools: { sessionTargets: [] } } });
  assert.equal(guard('session_send_message', { session_id: 'selected' }), 'BUDDY_DENIED');

  // 修改部署配置后旧网关仍按启动名单拒绝新群。重启后同一个群才获准。
  config.patchSettings('', { access: { groupAllow: ['future'] } });
  await dispatch('narrowed-now', member);
  assert.equal(db.prepare("SELECT count(*) n FROM flow_messages WHERE message_id='narrowed-now'").get().n, 0);
  assert.equal(transport.diagnostics().counters.blocked, 2);
  runtime.cfg = { ...runtime.cfg, access: { groupMode: 'allowlist', groupAllow: ['future'] } };
  runtime.cfgBase.access = runtime.cfg.access;
  const inspect = () => transport.inspectAccess('1234', 'group', 'future', {
    group: { mode: 'allowlist', allow: ['future'] },
  });
  assert.equal(inspect().synced, false);
  assert.equal(inspect().allowed, false);
  assert.deepEqual(transport.inspectAccess('another', 'group', 'future'), { mismatch: true });
  await dispatch('before-restart', member, 'future');
  assert.equal(transport.diagnostics().counters.blocked, 3);
  assert.equal(instance.sessions.has('group:future'), false);
  assert.equal(observed.length, 10);
  model.stream = stream;
  await transport.stop();
  assert.equal(inspect(), null);
  await transport.start();
  assert.equal(inspect().synced, true);
  assert.equal(inspect().allowed, true);
  await dispatch('old-group', member);
  await dispatch('after-restart', member, 'future');
  await instance.whenIdle('group:future');
  assert.deepEqual(sent.slice(3).map(([id]) => id), ['after-restart']);
  assert.equal(model.calls, 11);
  assert.deepEqual(db.prepare("SELECT message_id FROM flow_messages WHERE bot_id=? AND peer='group:future'")
    .all(botId).map(row => row.message_id), ['after-restart']);
  // 停止网关后无 session/event 监听器，宿主单独唤醒的旧 QQ 消息也不能被当作 Web 请求。
  await transport.stop();
  const offline = instance.sessions.get('group:future').agent;
  offline.followup(createUserMessage({ content: [{ type: 'text', text: 'lost-origin' }],
    source: { kind: 'user', buddyQq: true } }));
  await instance.whenIdle('group:future');
  assert.equal(model.calls, 11);
  assert.equal(offline.inbox.nextTurn.length, 0);
  // 使用与控制台相同的事务，从当前旧规则试切一台 Bot，再在同一个热 Agent 上交替执行。
  const deps={db,config,getRuntime:()=>runtime,getHost:()=>host};
  function call(path,body) {
    const route=[...migration,...policies].find(r=>r.path==='/api/permissions/'+path);
    return route.handler({deps,query:new URLSearchParams({bot:botId}),body});
  }
  config.updateProfile(profile,{data:{tools:{allow:[],deny:[]}}});
  let mode=call('migration');
  for(const action of ['compare','prepare','activate']) {
    const {batch,source,revision}=mode;
    mode=call('migration/'+action,{bot:botId,batch,source,...(action==='compare'?{}:{
      revision,confirmations:action==='prepare'?['prepare']:['backup','processes','drained','scope']})});
  }
  assert.equal(mode.mode,'active');
  const managed='group:future';
  function change(change) {
    const body={bot:botId,revision:call('policies').revision,change};
    const {preview,confirmations}=call('changes/preview',body);
    call('changes/apply',{...body,preview,confirmations});
  }
  change({type:'conversation',peer:managed,actions:{'memory.write':['editor']}});
  change({type:'grant',peer:managed,sender:member,roles:['editor'],scope:'conversation',expires:0,blocked:false,deny:[]});
  await transport.start();
  const steps=[];
  model.script=function*({tools=[]}) {
    const record=instance.sessions.get(managed);
    const id=record.replyRoutes.target()?.msgId;
    const visible=tools.some(t=>t.name==='memory_save');
    const code=ctx.get('tools').checkGuards({agent:record.agent,name:'memory_save',arguments:{},callId:'active'})?.info.code;
    steps.push([id,visible,code]);
    const write=id==='editor' && steps.length===1;
    if(write) yield {type:'tool-call-delta',index:0,id:'editor-save',name:'memory_save',
      argumentsDelta:JSON.stringify({content:'approved editor action'})};
    else yield {type:'text-delta',index:0,text:'done'};
    yield {type:'finish',reason:{kind:write?'tool-calls':'stop'}};
  };
  for (const [id,sender] of [['editor',member],['ordinary',admin],['revoked',member]]) {
    if(id==='revoked') change({type:'grant',peer:managed,sender:member,scope:'conversation',remove:true});
    await dispatch(id,sender,'future');
    await instance.whenIdle(managed);
    const permissions=createTurnAuthority({db,base:runtime.cfgBase,loaded:createAccessPolicy(runtime.cfg.access),
      botId,appId:'1234',connected:()=>true}).issue(managed,sender,id).permissions;
    const view=await instance.visibility(managed,permissions);
    assert.equal(view.source,'agent');
    assert.equal(view.tools.includes('memory_save'),id==='editor');
  }
  assert.deepEqual(steps,[['editor',true,undefined],['editor',true,undefined],
    ['ordinary',false,'BUDDY_ACTION_DENIED'],['revoked',false,'BUDDY_ACTION_DENIED']]);
  assert.deepEqual(memory.list({botId,peer:managed}).map(r=>r.text),['approved editor action']);
  change({type:'conversation',peer:managed,status:'disabled'});
  await dispatch('disabled',member,'future');
  assert.equal(steps.length,4);
  assert.equal(db.prepare("SELECT count(*) n FROM flow_messages WHERE message_id='disabled'").get().n,0);
  model.script=null;
  return { steps: model.calls, replies: sent.length, web: 2, tasks: 2, writes: writes.length, restart: true,
    revokedWrites: 0, mixedDshRoute: 'blocked', adaptiveIdentity: 'chat-only', activeSteps:steps.length };
}
