import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHarness } from './console-helpers.js';
import { readPolicy, policyOf, validatePolicy, writePolicy } from '../lib/core/policy-store.js';
import { authorize, authorizeTool, principal, resolvePolicy, roles, toolActions } from '../lib/core/permissions.js';
import { createTurnAuthority, combineInputs } from '../lib/qq/turn-authority.js';
import { createAccessPolicy } from '../lib/qq/access.js';
import { createCommandMiddleware } from '../lib/qq/commands.js';
import { createInteractionHandler } from '../lib/qq/interaction.js';
import { createReplyRoutes } from '../lib/core/reply-routes.js';
import { PLUGIN_TOOL_NAMES } from '../lib/tools/catalog.js';

const access = { groupMode:'open', c2cMode:'open' };
const path = '/api/permissions/migration';
const confirmations = ['backup','processes','drained','scope'];
async function setup(t) {
  const h = await createHarness({ deps: { getRuntime: () => ({ cfgBase: { access } }) } });
  t.after(() => h.close());
  const { config,db } = h;
  const bot = config.createBot({ name:'七七',appId:'1234' }).id;
  const other = config.createBot({ name:'八八',appId:'1235' }).id;
  const profile = config.listProfiles(bot)[0].id;
  config.upsertBinding(bot,'qq:group:*',profile);
  config.upsertBinding(bot,'qq:group:B',profile);
  config.patchSettings(bot,{ admin:{ enabled:true,openids:['oldAdmin'] } });
  await h.loginOk();
  const request = async (url,body,expected=200) => {
    const response = await h.request(body ? 'POST' : 'GET',url,body ? { body } : {});
    assert.equal(response.status,expected,response.text?.slice(0,250));
    return response.data;
  };
  const read = () => request(path+'?bot='+bot);
  const post = (action,v,expected=200,checks) => request(path+'/'+action,{
    bot,source:v.source,batch:v.batch,...(!['compare','discard'].includes(action) ? { revision:v.revision,
      confirmations:checks ?? (['activate','resume','rollback'].includes(action) ? confirmations : [action]) } : {}),
  },expected);
  const initial = await read();
  const shadow = await post('compare',initial);
  const issuer = () => createTurnAuthority({db,base:{access},loaded:createAccessPolicy(access),
    botId:bot,appId:'1234',connected:()=>true});
  const ready = await post('prepare',shadow);
  assert.equal(ready.stage,'ready');
  assert.equal(ready.valid,true);
  return { ...h,bot,other,profile,issuer,shadow,ready,read,post,request,rawRequest:h.request };
}

test('P3 单机准备、切换、幂等和回切，准备阶段暂停入站，不改其他 Bot', async t => {
  const h = await setup(t);
  const {config,db,issuer,bot,other,post,ready} = h;
  const a = issuer();
  assert.equal(a.stamp('group:B'),null);
  await post('activate',ready,400,[]);
  await post('discard',ready,409);
  const active = await post('activate',ready);
  assert.equal(active.stage,'active');
  assert.equal(active.rollback,true);
  assert.deepEqual(await post('activate',ready),active);
  assert.equal(readPolicy(db,other),null);
  const settings = config.getEffectiveSettings(bot,'group:B');
  assert.equal(policyOf(settings).template.name,'默认配置');
  assert.ok(a.issue('group:B','oldAdmin','one').permissions.action('session.reset'));
  assert.equal(a.issue('group:B','member','two').permissions.action('session.reset'),false);
  assert.throws(()=>config.patchSettings(bot,{admin:{enabled:false},reply:{enabled:false}}),/已迁移/);
  assert.equal(config.getEffectiveSettings(bot,'group:B').reply.enabled,true);
  const restored = await post('rollback',active);
  assert.equal(restored.mode,'legacy');
  assert.equal(readPolicy(db,bot),null);
  assert.equal((await post('rollback',active)).revision,restored.revision);
  assert.equal((await h.read()).stage,'stale');
});

test('P3 准备后来源变化拒绝切换，取消准备不恢复已撤销的旧权限',async t=>{
  const {config,bot,post,ready,read} = await setup(t);
  config.updateProfile(config.listProfiles(bot)[0].id,{name:'更新'});
  await post('activate',ready,409);
  const changed = await read();
  assert.equal(changed.valid,false);
  assert.equal((await post('cancel',changed)).mode,'legacy');
});

test('P3 角色作用域、到期、锁定与显式拒绝，不能跨应用或把角色当作任务使用',async t=>{
  const {db,bot,other,post,ready} = await setup(t);
  await post('activate',ready);
  const doc = structuredClone(readPolicy(db,bot).doc);
  const b = doc.conversations.find(c=>c.peer==='group:B');
  b.actions['report.generate']=['reporter'];
  const assignment = { scope:'group:B', sender:'ming', roles:['reporter'],deny:[],blocked:false,expires:200 };
  doc.assignments.push(assignment);
  validatePolicy(doc,bot,doc.generation);
  assert.throws(()=>validatePolicy(doc,other,doc.generation));
  assert.throws(()=>validatePolicy(doc,bot,'another'));
  const check = (peer,action,now=100,sender='ming')=>authorize(resolvePolicy(doc,peer),action,{sender,now});
  assert.equal(check('group:B','report.generate').role,'reporter');
  assert.equal(check('group:B','report.generate',200).allowed,false);
  assert.equal(check('group:A','report.generate').allowed,false);
  assert.equal(check('c2c:ming','report.generate').code,'scope');
  assert.equal(check('group:B','report.generate',100,'oldAdmin').allowed,false);
  for(const action of ['session.reset','report.deliver','report.scheduled','relation.update']) assert.equal(check('group:B',action).allowed,false);
  assignment.roles.push('restricted');
  assert.equal(check('group:B','report.generate').code,'restricted');
  assignment.deny.push('report.generate');
  assert.equal(check('group:B','report.generate').code,'denied');
  assignment.deny=[];
  assignment.roles=['owner','reporter'];
  const template=doc.templates[0];
  template.actions['memory.read']=['owner'];
  doc.assignments.push({...assignment,scope:'c2c:ming'});
  assert.equal(check('group:B','memory.read').code,'group_visibility');
  assert.equal(check('c2c:ming','memory.read').allowed,true);
  template.locked.push('report.generate');
  assert.equal(check('group:B','report.generate').code,'locked');
  b.actions['report.generate']=[];
  assert.throws(()=>validatePolicy(doc,bot,doc.generation));
  assert.equal(check('group:B','report.generate').allowed,false);
  assert.ok(!roles.reporter.includes('report.scheduled'));
  assert.deepEqual(toolActions('qqbot_send_image'),['file.send']);
  for(const name of PLUGIN_TOOL_NAMES) assert.ok(!toolActions(name).includes('tool.external'),name);
});

test('P3 同群切人后命令、互动、工具与主体验证一致，停用和封禁先于新入站',async t=>{
  const {db,bot,post,ready,issuer,read} = await setup(t);
  await post('activate',ready);
  const doc=structuredClone(readPolicy(db,bot).doc);
  doc.admission.group='approval';
  const b=doc.conversations[0];
  b.status='approved';
  b.actions={'report.generate':['reporter'],'image.edit':['artist'],'image.generate':'none','memory.write':'none'};
  doc.assignments=[{scope:b.peer,sender:'ming',roles:['reporter','artist'],deny:[],blocked:false,expires:0}];
  writePolicy(db,doc,'active','test');
  const a=issuer();
  assert.equal(a.stamp('group:C'),null);
  const origin=a.issue(b.peer,'ming','id');
  const scope=resolvePolicy(doc,b.peer);
  const who=principal(scope,'ming');
  assert.equal(authorizeTool(scope,'qqbot_send_image_card',who,{action:'create'}).allowed,false);
  assert.equal(authorizeTool(scope,'qqbot_send_image_card',who,{action:'create',references:[1]}).allowed,true);
  const target={scope:'group',targetId:'B',msgId:'id'};
  const routes=createReplyRoutes();
  for (const sender of ['ming','other']) {
    const turn=combineInputs([a.issue(b.peer,sender,'id')],b.peer,target);
    routes.start(1);
    routes.register('q',target,null,null,turn);
    const msg={id:'q',source:{kind:'user',buddyQq:true}};
    routes.inboxClaimed(1,msg);
    assert.equal(routes.permits('qqbot_edit_image'),sender==='ming');
    assert.equal(routes.permits('qqbot_edit_image',{},true),false);
    routes.claim(msg);
    assert.equal(routes.permits('qqbot_edit_image',{},true),sender==='ming');
    assert.equal(routes.permits('memory_save'),false);
    routes.end(1);
  }
  const replies=[], resets=[], daily=[];
  const manager={reset(...args){resets.push(args);}};
  const middleware=createCommandMiddleware({logger:console,manager,botId:bot,
    getBot:()=>({sendMarkdown(_,text){replies.push(text);}}),
    daily:{generateNow(args){daily.push(args);return {ok:true,text:'日报'};}}});
  for (const content of ['/help','/daily','/reset','/clear','/new']) await middleware({
    state:{origin},message:{kind:'group',groupOpenid:'B',senderId:'ming',content},replyTarget:target,stop(){} });
  assert.match(replies[0],/\/daily/);
  assert.doesNotMatch(replies[0],/\/new|\/reset|\/clear/);
  assert.equal(daily.length,1);
  assert.equal(resets.length,0);
  const handle=createInteractionHandler({manager,access,authority:a,logger:{debug(){},info(){}}});
  for(const sender of ['ming','oldAdmin']) await handle({},{scene:'group',group_openid:'B',group_member_openid:sender,id:'x',type:14});
  assert.equal(resets.length,1);
  doc.assignments[0].roles=['restricted'];
  writePolicy(db,doc,'active','restricted');
  const limited=a.issue(b.peer,'ming','limited');
  assert.equal(limited.permissions.shared('history.flow'),true);
  assert.equal(limited.permissions.shared('memory.read'),false);
  assert.equal(limited.permissions.action('report.scheduled'),false);
  doc.assignments[0].blocked=true;
  writePolicy(db,doc,'active','revoked');
  assert.equal(origin.current(),false);
  assert.equal(a.issue(b.peer,'ming','new'),null);
  assert.equal((await read()).rollback,false);
  await post('rollback',await read(),409);
});


test('P3 控制台 B 群覆盖与日报员分配，预览同执行、幂等、撤权冲突、模板与档独立恢复', async t=>{
  const h=await setup(t);
  const {bot,config,request,post,ready,issuer,other}=h;
  await post('activate',ready);
  const overview=()=>request('/api/permissions/policies?bot='+bot);
  const before=await overview();
  const a=issuer();
  const old=a.issue('group:B','ming','one');
  const prepare=async(change,expected=200)=>{
    const revision=(await overview()).revision;
    const intent={bot,revision,change};
    const report=await request('/api/permissions/changes/preview',intent,expected);
    const apply=(status=200,overrides={})=>request('/api/permissions/changes/apply',
      {...intent,preview:report.preview,confirmations:report.confirmations,...overrides},status);
    return {report,apply};
  };
  const {apply}=await prepare({type:'conversation',peer:'group:B',name:'棋牌群',actions:{'report.generate':['reporter'],'image.edit':['artist']},
    behavior:{'reply.probability':0,'reply.enabled':false},pauseDaily:true});
  await apply(400,{confirmations:[]});
  assert.ok(old.current());
  await apply();
  assert.equal(old.current(),false);
  assert.equal((await apply()).repeated,true);
  const info=()=>config.getEffectiveSettings(bot,'group:B');
  assert.equal(info().reply.enabled,false);
  assert.equal(info().reply.probability,0);
  const change={type:'grant',peer:'group:B',sender:'ming',scope:'conversation',roles:['reporter'],deny:[],blocked:false,expires:0};
  const role=await prepare(change);
  assert.ok(role.report.differences.some(r=>r.action==='report.generate' && r.person==='selected' && r.after.allowed));
  const stale=await prepare({...change,sender:'another'});
  await role.apply(409,{change:{...change,sender:'other'}});
  await role.apply();
  await stale.apply(409);
  const ming=a.issue('group:B','ming','two');
  assert.equal(ming.permissions.action('report.generate'),true);
  assert.equal(ming.permissions.action('session.reset'),false);
  assert.equal(a.issue('group:A','ming','three').permissions.action('report.generate'),false);
  const preview=await request('/api/permissions/preview',{bot,peer:'group:B',senderId:'ming'});
  assert.equal(preview.rules.find(r=>r.name==='/daily').saved.status,'pending');
  assert.equal(preview.rules.find(r=>r.name==='/daily').source,'conversation');
  assert.equal(preview.rules.find(r=>r.name==='/new').saved.status,'denied');
  assert.equal(preview.row.permission.note,'棋牌群');
  const detail=await request('/api/permissions/policies?bot='+bot+'&id='+preview.row.id);
  assert.equal(detail.conversation.assignments[0].roles[0],'reporter');
  assert.doesNotMatch(JSON.stringify(detail),/ming|oldAdmin/);
  await prepare({type:'conversation',peer:'group:B',actions:{'session.reset':[]}},400);
  await prepare({type:'conversation',peer:'group:B',profileId:config.listProfiles(other)[0].id},404);
  const profile=config.createProfile(bot,{name:'游戏助手',data:{reply:{mode:'always'}}}).id;
  await role.apply(409);
  const copy=await prepare({type:'template',copy:before.defaultId,peer:'group:B',name:'好友群'});
  await copy.apply();
  assert.equal(policyOf(info()).template.name,'好友群');
  assert.equal(policyOf(config.getEffectiveSettings(bot,'group:A')).template.id,before.defaultId);
  await (await prepare({type:'conversation',peer:'group:B',profileId:profile,behavior:{'reply.enabled':null}})).apply();
  assert.equal(info().reply.mode,'always');
  assert.equal(policyOf(info()).template.name,'好友群');
  await (await prepare({type:'conversation',peer:'group:B',profileId:null})).apply();
  assert.equal(policyOf(info()).template.name,'好友群');
  await (await prepare({type:'conversation',peer:'group:B',policyId:null})).apply();
  assert.equal(policyOf(info()).template.id,before.defaultId);
  await (await prepare({type:'grant',member:detail.conversation.assignments[0].member,scope:'conversation',id:preview.row.id,remove:true})).apply();
  assert.equal(a.issue('group:B','ming','new').permissions.action('report.generate'),false);
  assert.doesNotMatch(JSON.stringify(config.listAudit({botId:bot})),/ming|oldAdmin|棋牌群/);
});

test('P3 另一进程在切换事务内退出，重启后重新启用、重放和回切都只作用一次', async t => {
  const {dir, bot, ready, read, issuer, post, db} = await setup(t);
  const live = issuer();
  const body = {bot, batch: ready.batch, revision: ready.revision, source: ready.source, confirmations};
  // 子进程在写入快照之后、提交之前退出。下一进程从同一个临时库恢复，不依赖父进程缓存。
  function restart(phase) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import {openDb} from './lib/core/db.js';
      import {createConfigStore} from './lib/core/config/store.js';
      import {registerWorker} from './lib/core/policy-workers.js';
      import {routes} from './lib/console/api/permission-migration.js';
      const [dir, phase, input] = process.argv.slice(1);
      const db = openDb(dir+'/buddy.db');
      const config = createConfigStore({db, workspaceRoot:dir+'/workspace'});
      const runtime = {db, cfgBase:{access:{groupMode:'open',c2cMode:'open'}}};
      runtime.policyWorker = registerWorker(runtime);
      const body = JSON.parse(input);
      const deps = {config, db, getRuntime:()=>runtime};
      if (phase==='interrupt') config.audit = () => process.exit(42);
      const result = routes.find(r=>r.path.endsWith('/activate')).handler({deps,body});
      if (result.stage !== 'active' || result.revision !== body.revision+1 || !result.valid) process.exit(3);
      process.exit(0);
    `, dir, phase, JSON.stringify(body)], {cwd:new URL('../',import.meta.url), encoding:'utf8', timeout:10000});
    assert.equal(result.status, phase==='interrupt' ? 42 : 0, result.stderr);
  }
  restart('interrupt');
  assert.equal((await read()).stage, 'ready');
  assert.equal(live.stamp('group:B'), null);
  restart('commit');
  assert.ok(live.issue('group:B','oldAdmin','one').permissions.action('session.reset'));
  restart('replay');
  const active = await read();
  assert.equal(active.revision,ready.revision+1);
  assert.equal(db.prepare('SELECT count(*) n FROM policy_workers').get().n,1);
  assert.equal(active.workers.length,0);
  assert.equal((await post('rollback',active)).mode,'legacy');
  assert.equal(readPolicy(db,bot),null);
});

test('P3 同库另一连接未排空、版本不符或回执落后阻止切换，重开只读已提交快照',async t=>{
  const h=await setup(t);
  const {openDb}=await import('../lib/core/db.js');
  const {registerWorker}=await import('../lib/core/policy-workers.js');
  const db=openDb(h.dir+'/buddy.db');
  const session={busy:true};
  const runtime={db,host:{runtimeOf:()=>({sessions:new Map([['q',session]])})}};
  const worker=registerWorker(runtime);
  let current;
  t.after(()=>{worker.close();current?.close();db.close();});
  const {bot,post,ready}=h;
  await post('activate',ready,409);
  session.busy=false;
  worker.refresh();
  db.exec("UPDATE policy_workers SET build='incompatible'");
  await post('activate',ready,409);
  worker.close();
  current=registerWorker(runtime);
  const active=await post('activate',ready);
  assert.equal(active.workers[0].status,'pending');
  current.refresh();
  assert.equal((await h.read()).workers[0].status,'loaded');
  const original=readPolicy(db,bot).doc;
  const suspended=await post('pause',active);
  assert.equal(h.issuer().stamp('group:B'),null);
  await post('resume',suspended,409);
  current.refresh();
  await post('resume',suspended);
  assert.deepEqual(readPolicy(h.db,bot).doc,original);
  db.prepare("UPDATE bot_policy_state SET policy_json='{}' WHERE bot_id=?").run(bot);
  assert.equal(h.issuer().stamp('group:B'),null);
  assert.throws(()=>h.config.getEffectiveSettings(bot,'group:B'),/校验/);
});

test('P3 定时领取和主动投递分别核对，生成中停用不落正文、不发送、不更新关系',async t=>{
  const h=await setup(t);
  const {bot,post,ready,db,config}=h;
  const {createDailyService}=await import('../lib/reports/service.js');
  const {createReportStore}=await import('../lib/core/reports/store.js');
  const {localDay}=await import('../lib/reports/daily.js');
  await post('activate',ready);
  const day=localDay();
  const peer='group:B';
  config.patchSettings(bot,{daily:{enabled:true,time:'23:30',minMessages:1,delivery:'proactive',template:'off'}});
  const doc=structuredClone(readPolicy(db,bot).doc);
  const b=doc.conversations.find(c=>c.peer===peer);
  const reports=createReportStore({db});
  const stats={model:0,send:0,write:0};
  const runtime={db,cfgBase:{access},cfg:{access}};
  const opts={runtime,config,reports,now:()=>new Date(day+'T23:31:00').getTime(),
    flow:{peers:()=>[{peer,last:Date.now()}],list:()=>Array.from({length:20},(_,i)=>({
      senderId:'U'+i,senderName:'人',content:'消息'+i,createdAt:new Date(day+'T10:00:00').getTime()+i*60000}))},
    oneShot:{generate:async()=>{
      stats.model++;
      b.status='disabled';
      writePolicy(db,doc,'active','stop');
      return {ok:true,text:JSON.stringify({title:'日报',lead:'摘要',topics:[],quotes:[]})};
    }},
    members:{upsert(){stats.write++;}},
    host:{runtimeOf:()=>({transport:{messageSender:{sendProactive(){stats.send++;return {ok:true};}}}})},
    logger:{info(){},warn(){}}};
  b.pauseDaily=true;
  writePolicy(db,doc,'active','paused');
  await createDailyService(opts).tick();
  assert.equal(stats.model,0);
  b.pauseDaily=false;
  b.actions['report.deliver']='none';
  writePolicy(db,doc,'active','no-delivery');
  const result=await createDailyService(opts).generateNow({botId:bot,peer,day,send:true});
  assert.equal(result.reason,'plan-changed');
  assert.equal(stats.model,0);
  delete b.actions['report.deliver'];
  writePolicy(db,doc,'active','on');
  await createDailyService(opts).tick();
  assert.deepEqual(stats,{model:1,send:0,write:0});
  assert.ok(!reports.get({botId:bot,peer,day}));
  assert.equal(reports.busy({botId:bot,peer,day}),false);
});

test('P3 新机器人逐个批准，初次补 AppID 可用，换成另一应用后保持暂停',async t=>{
  const {config,db,request}=await setup(t);
  config.patchDefaults({tools:{deny:['memory_save']}});
  const {id}=await request('/api/bots',{name:'新机',approval:true});
  assert.equal(readPolicy(db,id).doc.admission.c2c,'approval');
  assert.equal(config.listProfiles(id)[0].data.tools?.deny,undefined);
  config.patchDefaults({tools:{deny:['memory_read']}});
  config.updateBot(id,{appId:'uniqueApp'});
  assert.deepEqual(config.getEffectiveSettings(id,'group:never').tools.deny,['memory_save']);
  const profile=config.createProfile(id,{name:'新档'});
  assert.deepEqual(profile.data.tools.deny,[]);
  const create={bot:id,revision:readPolicy(db,id).revision,change:{type:'template',preset:'friends',name:'日常群'}};
  const previewTemplate=await request('/api/permissions/changes/preview',create);
  await request('/api/permissions/changes/apply',{...create,preview:previewTemplate.preview,confirmations:previewTemplate.confirmations});
  assert.deepEqual(readPolicy(db,id).doc.templates.at(-1).values['tools.deny'],['memory_read']);
  const options={db,base:{access},loaded:createAccessPolicy(access),botId:id,appId:'uniqueApp',connected:()=>true};
  const a=createTurnAuthority(options);
  assert.equal(a.stamp('group:never'),null);
  assert.equal(a.stamp('c2c:u'),null);
  const body={bot:id,revision:readPolicy(db,id).revision,change:{type:'conversation',peer:'group:never',status:'approved'}};
  const {preview,confirmations}=await request('/api/permissions/changes/preview',body);
  await request('/api/permissions/changes/apply',{...body,preview,confirmations});
  assert.ok(a.stamp('group:never'));
  const msg=a.issue('group:never','user','id');
  assert.equal(msg.permissions.tool('unclassified_plugin'),false);
  assert.equal(msg.permissions.action('report.generate'),false);
  assert.equal(msg.permissions.tool('qqbot_send_file',{target:'group:elsewhere'}),false);
  assert.equal(a.stamp('group:elsewhere'),null);
  config.updateBot(id,{appId:'anotherApp'});
  assert.equal(msg.current(),false);
  assert.equal(createTurnAuthority({...options,appId:'anotherApp'}).stamp('group:never'),null);
});

test('P3 旧绑定编辑失败整单保留，旧授权混写拒绝，普通字段仍可编辑',async t=>{
  const h=await setup(t);
  const {bot,config,profile,other}=h;
  await h.post('cancel',h.ready);
  const previous=config.listBindings(bot);
  const b=previous.find(b=>b.scope==='qq:group:B');
  assert.throws(()=>config.moveBinding(b,'qq:group:C',config.listProfiles(other)[0].id,0));
  assert.throws(()=>config.moveBinding(b,'qq:group:*',profile,0));
  assert.deepEqual(config.listBindings(bot),previous);
  const shadow=await h.post('compare',await h.read());
  await h.post('activate',await h.post('prepare',shadow));
  const edit=await h.rawRequest('PATCH','/api/profiles/'+profile,{body:{name:'禁止混写',data:{tools:{mode:'deny'},reply:{enabled:false}}}});
  assert.equal(edit.status,409,edit.text);
  for (const endpoint of ['profiles/'+profile,'settings?bot='+bot,'tools?profile='+profile,'skills?profile='+profile]) {
    const result=await h.request('/api/'+endpoint);
    assert.deepEqual(result.permissionSource,{historical:true,mode:'active',preview:'/api/permissions/preview'});
  }
  for (const [url,policy] of [['tools',{mode:'deny',deny:['memory_save']}],['skills',{mode:'all'}]]) {
    const write=await h.rawRequest('PUT','/api/'+url+'/policy',{body:{profileId:profile,policy}});
    assert.equal(write.status,409,write.text);
  }
  assert.equal(config.getProfile(profile).name,'默认配置');
  assert.throws(()=>config.upsertBinding(bot,'qq:group:C',profile));
  config.createProfile(bot,{name:'另一个档'});
  assert.throws(()=>config.deleteProfile(profile),/移除该档/);
  assert.throws(()=>config.deleteBinding(b.id),/已迁移/);
  config.updateProfile(profile,{data:{reply:{enabled:false}}});
  assert.equal(config.getEffectiveSettings(bot,'group:B').reply.enabled,false);
});

test('P4 单 Bot 切换与分配，预览失效、重复保存、撤回、发布与历史保留',async t=>{
  const {bot,other,config,db,request,issuer,post,ready,read}=await setup(t);
  const {createKbStore}=await import('../lib/core/kb/store.js');
  const {createMemoryStore}=await import('../lib/core/memory/store.js');
  const kb=createKbStore({db}),memory=createMemoryStore({db});
  await post('activate',ready);
  const a={botId:bot,peerScope:'group:A'}, b={botId:bot,peerScope:'group:B'};
  db.prepare("INSERT INTO sessions(bot_id,peer,session_id,epoch,created_at,updated_at) VALUES(?,'group:A','fixture',4,1,1)").run(bot);
  db.prepare("INSERT INTO daily_reports(bot_id,peer,day,error,created_at,updated_at) VALUES(?,'group:A','2026-12-20','UNKNOWN_DELIVERY',1,1)").run(bot);
  const doc=kb.ingest({...a,source:'rule',title:'资料标题',text:'旧文档'}).docId;
  const old=memory.save({botId:bot,text:'旧记忆正文'});
  memory.save({botId:bot,text:'具体会话',peer:'group:A',scope:'bot'});
  const base='/api/permissions/data?bot='+bot;
  const submit=(body,status=200)=>request('/api/permissions/changes/'+(body.preview?'apply':'preview'),body,status);
  const start=await request(base);
  const target=start.targets.find(v=>v.kind==='group'&&v.id!==undefined);
  assert.equal(start.mode,'shared');
  assert.equal(start.unknown,1);
  assert.equal((await request(base+'&kind=memory')).items.length,1);
  const change={type:'dataScope',requirePeerCwd:false,items:[]};
  const body={bot,revision:start.revision,change};
  const authority=issuer();
  const oldStamp=authority.stamp('group:B');
  const switchView=await submit(body);
  await submit({...body,preview:switchView.preview,confirmations:[]},400);
  const apply={...body,preview:switchView.preview,confirmations:switchView.confirmations};
  const result=await submit(apply);
  assert.equal(result.revision,start.revision+1);
  assert.equal((await submit(apply)).repeated,true);
  assert.notEqual(authority.stamp('group:B'),oldStamp);
  assert.equal((await read()).rollback,false);
  assert.equal((await read()).data.mode,'strict');
  assert.equal(readPolicy(db,other),null);
  assert.equal(kb.count(a),0);
  assert.equal(memory.get({...a,id:old.id}),null);
  assert.equal(policyOf(config.getEffectiveSettings(bot,'group:A')).dataMode,'strict');
  const detail=await request(base+'&id='+target.id);
  assert.equal(detail.conversation.id,target.id);
  assert.equal(detail.pendingKnowledge,1);
  assert.equal(detail.pendingMemory,1);
  const assign=(view,mode,targets=[])=>{
    const {kind,id,version}=view.items[0];
    return {bot,revision:view.revision,change:{...change,items:[{kind,id,version,targets,mode}]}};
  };
  async function save(data) {
    const {preview,confirmations}=await submit(data);
    await submit({...data,preview,confirmations});
  }
  assert.deepEqual(detail.items,[]);
  const page=await request(base);
  const docUrl=base+'&resource='+doc+'&version='+page.items[0].version;
  assert.deepEqual((await request(docUrl)).blocks,['旧文档']);
  const draft=assign(page,'public');
  const stale=await submit(draft);
  kb.ingest({botId:bot,source:'rule',text:'已更新'});
  await request(docUrl,null,409);
  await submit({...draft,preview:stale.preview,confirmations:stale.confirmations},409);
  await save(assign(await request(base),'selected',[target.id]));
  assert.equal(kb.count(a)+kb.count(b),1);
  await save(assign(await request(base),'pending'));
  assert.equal(kb.count(a)+kb.count(b),0);
  await save(assign(await request(base),'private',[target.id]));
  assert.equal(kb.getDoc({botId:bot,id:doc}),null);
  assert.equal(kb.count(a)+kb.count(b),1);
  await save(assign(await request(base+'&kind=memory'),'public'));
  assert.equal(memory.get({...b,id:old.id}).text,'旧记忆正文');
  assert.equal(db.prepare("SELECT epoch FROM sessions WHERE session_id='fixture'").get().epoch,4);
  assert.equal((await request(base)).unknown,1);
  assert.throws(()=>db.prepare("UPDATE bot_policy_state SET mode='legacy' WHERE bot_id=?").run(bot),/不能自动回切/);
});

test('P5 自定义角色拒绝优先、精确批量调整和审计检索',async t=>{
  const {bot,request,post,ready,issuer,config}=await setup(t);
  await post('activate',ready);
  const view=()=>request('/api/permissions/policies?bot='+bot);
  async function save(change,status=200) {
    const intent={bot,revision:(await view()).revision,change};
    const report=await request('/api/permissions/changes/preview',intent,status);
    if(status===200) {
      const body={...intent,preview:report.preview,confirmations:report.confirmations};
      await request('/api/permissions/changes/apply',body);
      assert.equal((await request('/api/permissions/changes/apply',body)).repeated,true);
    }
    return report;
  }
  const role={type:'role',name:'值班员',allow:['report.generate'],deny:['image.generate']};
  await save({...role,allow:['report.scheduled']},400);
  await save({...role,deny:role.allow},400);
  await save(role);
  const roleId=(await view()).customRoles[0].id;
  const grant={type:'grant',peer:'group:B',scope:'conversation',sender:'alice',roles:[roleId,'artist'],deny:[],blocked:false,expires:0};
  await save(grant);
  await save({type:'conversation',peer:'group:A',status:'approved'});
  const ids=(await view()).targets.map(r=>r.id);
  assert.equal(ids.length,2);
  const batch={type:'batch',ids,actions:{'report.generate':[roleId]}};
  const rev=(await view()).revision;
  await save({...batch,ids:[ids[0],'untrusted']},404);
  await save({...batch,ids:[ids[0],ids[0]]},400);
  assert.equal((await view()).revision,rev);
  await save({...batch,actions:{'unregistered':null}},400);
  const report=await save(batch);
  assert.equal(report.diff.group,2);
  assert.deepEqual(report.diff.future,[]);
  assert.equal(report.examples.length,2);
  const auth=issuer();
  const user=peer=>auth.issue(peer,'alice','one').permissions;
  assert.ok(user('group:B').action('report.generate'));
  assert.equal(user('group:A').action('report.generate'),false);
  assert.equal(user('group:B').action('image.generate'),false);
  await save({type:'role',roleId,remove:true},400);
  const edit=await save({...role,roleId,deny:[]});
  assert.ok(edit.confirmations.includes('paid'));
  assert.equal(user('group:B').action('image.generate'),true);
  await save({...batch,actions:{'report.generate':null},status:'disabled'});
  assert.equal(auth.stamp('group:B'),null);
  assert.ok(auth.stamp('group:future'));
  await save({type:'template',preset:'public',name:'锁定群',locked:['report.generate'],actions:{'report.generate':'none'}});
  const locked=(await view()).templates.find(t=>t.name==='锁定群').id;
  await save({...batch,policyId:locked,status:'approved'},400);
  assert.equal(auth.stamp('group:B'),null);
  await save({type:'conversation',peer:'c2c:alice',status:'approved'});
  const mixed=(await view()).targets.map(r=>r.id);
  await save({...batch,ids:mixed,status:'approved'},400);
  await save({...batch,ids:mixed,actions:{'chat.use':'all'},policyId:locked},400);
  assert.equal(auth.stamp('group:B'),null);
  config.audit({botId:bot,kind:'misc',detail:'recent'});
  const events=await request('/api/audit?bot='+bot+'&operation=batch&limit=1');
  assert.equal(events.length,1);
  assert.equal(JSON.parse(events[0].detail).operation,'batch');
  assert.doesNotMatch(JSON.stringify(config.listAudit({botId:bot})),/alice|group:B/);
});

test('P5 成员、群和机器人额度取交集，未知结果人工核对，预览和结算均不调用模型',async t=>{
  const {bot,request,post,ready,issuer,db}=await setup(t);
  const {reserveImages}=await import('../lib/core/image-quota.js');
  await post('activate',ready);
  const view=(id='')=>request('/api/permissions/policies?bot='+bot+(id?'&id='+id:''));
  async function save(change,status=200) {
    const intent={bot,revision:(await view()).revision,change};
    const report=await request('/api/permissions/changes/preview',intent,status);
    if(status!==200) return;
    const body={...intent,preview:report.preview,confirmations:report.confirmations};
    await request('/api/permissions/changes/apply',body);
    assert.equal((await request('/api/permissions/changes/apply',body)).repeated,true);
  }
  const id=(await view()).targets[0].id;
  const limit={type:'quota',id,scope:'member',sender:'alice',limit:1};
  await save({...limit,limit:-1},400);
  await save(limit);
  await save({type:'quota',id,scope:'group',limit:2});
  await save({type:'quota',scope:'bot',limit:3});
  const auth=issuer();
  assert.equal(auth.issue('group:B','alice','one').permissions.tool('generate_image'),false);
  const reserve=(sender,sourceId,peer='group:B')=>reserveImages(db,{botId:bot,revision:readPolicy(db,bot).revision,peer,sender,sourceId,count:1});
  const held=reserve('alice','one');
  held.submit(1);held.close();
  assert.ok(reserve('alice','two').denied);
  const bob=reserve('bob','one');
  bob.submit(1);bob.settle(1,'charged');
  assert.ok(reserve('third','one').denied);
  const last=reserve('alice','three','group:A');
  assert.ok(reserve('fourth','four','group:C').denied);
  last.close();
  assert.deepEqual((await view(id)).quota.limits.map(l=>l.used),[1,2,2]);
  const [entry]=(await view()).quota.pending;
  assert.equal(entry.status,'unknown');
  assert.ok(entry.submittedAt>0);
  assert.doesNotMatch(JSON.stringify(entry),/alice|group:B/);
  const settle={type:'settle',operation:entry.operation,ordinal:1,result:'released'};
  await save(settle);
  await save(settle,400);
  assert.equal((await view()).quota.pending.length,0);
  assert.equal((await view(id)).quota.limits[0].used,0);
  assert.ok(reserve('alice','one').denied);
  await save({...limit,limit:0});
  assert.ok(reserve('alice','five').denied);
  await save({...limit,limit:null});
  assert.equal(reserve('alice','five').denied,undefined);
  const direct={type:'quota',scope:'member',peer:'c2c:alice',limit:0};
  await save({...direct,sender:'bob'},400);
  await save({...direct,scope:'group'},400);
  await save(direct);
  assert.match(reserve('alice','six','c2c:alice').denied,/不足/);
  const directId=(await view()).targets.find(t=>t.kind==='c2c').id;
  const memberLimit=(await view(directId)).quota.limits.find(l=>l.scope==='member');
  await save({type:'quota',id:directId,scope:'member',member:memberLimit.member,limit:null});
  assert.equal(reserve('alice','six','c2c:alice').denied,undefined);
});
