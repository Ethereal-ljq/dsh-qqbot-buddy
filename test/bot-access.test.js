import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarness } from './console-helpers.js';
import { createAccessPolicy,allowsAccess } from '../lib/qq/access.js';
import { allowForBot,botAccess } from '../lib/qq/bot-access.js';
import { createTurnAuthority } from '../lib/qq/turn-authority.js';
import { inspect } from '../lib/console/api/permission-migration.js';

const path='/api/system/bot-access';
async function setup(t) {
  const access={groupMode:'allowlist',groupAllow:['groupA','groupB'],c2cMode:'allowlist',c2cAllow:['userA','userB']};
  const restarted=[];
  const deps={getRuntime:()=>({cfgBase:{access}}), getHost:()=>({runtimeOf:()=>({status:'ready'})}),
    actions:{ async run(action,{botIds}) {assert.equal(action,'restart-bots');restarted.push(...botIds);return {ok:true};} }};
  const h=await createHarness({deps});
  t.after(()=>h.close());
  const {db,config}=h;
  const ids=['A','B'].map(appId=>config.createBot({name:appId,appId}).id);
  function session(i,peer){db.prepare('INSERT INTO sessions(bot_id,peer,session_id,created_at,updated_at) VALUES (?,?,?,1,1)').run(ids[i],peer,'fixture-'+i+peer);}
  for(const [i,suffix] of ['A','B'].entries()) for(const kind of ['group','c2c']) session(i,kind+':'+(kind==='group'?'group':'user')+suffix);
  const read=async()=> (await h.request('GET',path)).data;
  const put=async(body,csrf=true)=>h.request('PUT',path,{body,csrf});
  const split=async view=>put({action:'split',confirm:'SPLIT',revision:view.revision});
  const issuer=i=>createTurnAuthority({db,botId:ids[i],appId:i?'B':'A',base:{access},loaded:createAccessPolicy(access),connected:()=>true});
  await h.loginOk();
  return { ...h,deps:{...deps,db,config},access,ids,session,read,put,split,issuer,restarted };
}

test('两台机器人按群和私聊分别预览，确认前不改准入，拆分后实际授权与预览一致',async t=>{
  const {read,put,split,issuer,ids,db,access,deps,request,restarted}=await setup(t);
  const preview=await read();
  assert.ok(preview.canSplit);
  const a=preview.entries.find(x=>x.botId===ids[0]);
  assert.deepEqual(a.c2c.suggested,['userA']);
  assert.deepEqual(a.group.suggested,['groupA']);
  assert.equal(a.group.rule.mode,'inherit');
  const auth=issuer(0),old=auth.issue('group:groupB','userA','msg');
  assert.ok(old);
  assert.equal((await put({action:'split',revision:preview.revision})).status,400);
  assert.equal((await put({action:'split',revision:preview.revision,confirm:'SPLIT'},false)).status,403);
  assert.ok(old.current());
  assert.equal((await split(preview)).status,200);
  assert.equal(old.current(),false);
  assert.equal((await split(preview)).status,409);
  assert.deepEqual(restarted,[]);
  for (const [i,suffix] of ['A','B'].entries()) {
    const policy=botAccess(db,ids[i],access).effective;
    assert.deepEqual(policy.group.allow,['group'+suffix]);
    assert.deepEqual(policy.c2c.allow,['user'+suffix]);
    assert.equal(issuer(i).stamp('group:group'+(i?'A':'B')),null);
    assert.equal(issuer(i).stamp('c2c:user'+(i?'A':'B')),null);
    assert.ok(issuer(i).stamp('group:group'+suffix));
    assert.deepEqual(inspect(deps,ids[i]).access,policy);
    const list=await request('GET','/api/conversations?bot='+ids[i]);
    assert.equal(list.data.items[0].access.listSource,'botAccess');
    assert.ok(list.data.items[0].access.allowed);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM settings WHERE key='global'").get().n,0);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT detail FROM audit').all()),/groupA|userB/);
});

test('共享或找不到归属时禁止批量拆分，旧页面及跨应用保存无效',async t=>{
  const {read,split,session,access,ids,put,config}=await setup(t);
  const original=await read();
  session(1,'group:groupA');
  access.c2cAllow.push('no-owner');
  const conflict=await read();
  assert.equal((await split(original)).status,409);
  assert.equal(conflict.canSplit,false);
  assert.deepEqual(conflict.unresolved,{group:['groupA'],c2c:['no-owner']});
  assert.equal((await split(conflict)).status,400);
  const rules={group:{mode:'allowlist',allow:['*']},c2c:{mode:'disabled',allow:[]}};
  assert.equal((await put({revision:conflict.revision,botId:ids[1],rules})).status,400);
  config.updateBot(ids[1],{appId:'C'});
  assert.equal((await put({revision:conflict.revision,botId:ids[1],rules})).status,409);
});

test('只修改选中机器人，不扩大系统上限，实时撤销，重启仅限当前机器人',async t=>{
  const {read,put,split,db,access,ids,issuer,restarted,config}=await setup(t);
  await split(await read());
  const before=await read();
  const authA=issuer(0).issue('group:groupA','userA','old');
  const authB=issuer(1).issue('group:groupB','userB','old');
  const rules={group:{mode:'allowlist',allow:['pending']},c2c:{mode:'disabled',allow:[]}};
  assert.equal((await put({revision:before.revision,botId:ids[0],rules,restart:true})).status,200);
  assert.deepEqual(restarted,[ids[0]]);
  assert.equal(authA.current(),false);
  assert.equal(authB.current(),true);
  const local=botAccess(db,ids[0],access);
  assert.equal(local.effective.c2c.mode,'disabled');
  assert.deepEqual(local.effective.group.allow,[]);
  assert.equal(allowsAccess(local.effective,'group','pending'),false);
  assert.throws(()=>allowForBot(db,ids[0],access,'group','pending'),/上限/);
  assert.equal(allowForBot(db,ids[0],access,'group','groupA'),2);
  assert.ok(issuer(0).stamp('group:groupA'));
  access.groupMode='open';
  const payload={revision:(await read()).revision,botId:ids[0],rules:{...rules,group:{mode:'inherit',allow:[]}}};
  assert.equal((await put(payload)).status,400);
  assert.equal((await put({...payload,confirm:'OPEN'})).status,200);
  config.updateBot(ids[0],{appId:'newApp'});
  assert.equal(botAccess(db,ids[0],access).effective.group.mode,'disabled');
});

test('没有条目不建议拆分，通配上限恢复继承需 OPEN，失效名单保持拒绝', async t => {
  const { read, put, access, ids, db } = await setup(t);
  access.groupAllow = [];
  access.c2cAllow = [];
  assert.equal((await read()).canSplit, false);
  access.groupAllow = ['*'];
  access.c2cAllow = ['userB'];
  const before = await read();
  assert.equal(before.canSplit, false);
  assert.equal(before.entries[0].group.ceiling, 'open');
  assert.equal(before.entries[0].group.effective, 'open');
  const botId = ids[0];
  const rules = { group:{mode:'allowlist',allow:['groupA']}, c2c:{mode:'disabled',allow:[]} };
  assert.equal((await put({ botId, rules, revision:before.revision })).status, 200);
  const revision = (await read()).revision;
  rules.group.mode = 'inherit';
  assert.equal((await put({ botId, rules, revision })).status, 400);
  assert.equal((await put({ botId, rules, revision, confirm:'OPEN' })).status, 200);
  db.prepare("UPDATE settings SET value='broken' WHERE bot_id=? AND key='qq-access'").run(botId);
  assert.equal(botAccess(db,botId,access).effective.group.mode,'disabled');
  assert.equal(botAccess(db,'missing',access).effective.group.mode,'disabled');
});
