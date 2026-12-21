import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, get } from '../lib/core/db.js';
import { createKbStore } from '../lib/core/kb/store.js';
import { createMembersStore } from '../lib/core/members/store.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { createMemoryVectorIndex } from '../lib/core/memory/vectors.js';
import { createDataTools } from '../lib/tools/data-tools.js';
import { recallForPeer } from '../lib/host/recall.js';
import { runKbHygiene } from '../lib/core/kb/hygiene.js';
import { assertPeerDirectory } from '../lib/host/workspace-guard.js';

const a = {botId:'b',peerScope:'group:A'};
const b = {...a,peerScope:'group:B'};
const dm = {...a,peerScope:'c2c:A'};
function setup(t) {
  const db=openDb(':memory:');
  t.after(()=>db.close());
  db.exec("INSERT INTO bots(id,name,created_at,updated_at) VALUES ('b','甲',1,1),('c','乙',1,1)");
  const kb=createKbStore({db}), members=createMembersStore({db}), memory=createMemoryStore({db});
  const legacy=kb.ingest({...a,source:'rule',title:'旧群规',text:'公共暗号旧',kind:'rule'}).docId;
  members.upsert({...a,openid:'same',nickname:'旧名',note:'旧备注',profile:{affinity:{level:9}}});
  assert.equal(kb.getDoc({...b,id:legacy}).title,'旧群规');
  assert.equal(members.get({...b,openid:'same'}).note,'旧备注');
  db.exec("UPDATE bot_policy_state SET mode='active',data_mode='strict' WHERE bot_id='b'");
  return {db,kb,members,memory,legacy};
}

test('P4 两群同来源、同成员与私聊互相隔离，按 ID、标题、FTS、短词、常驻与统计一致',async t=>{
  const {db,kb,members,memory,legacy}=setup(t);
  const ids=[];
  for (const [scope,key] of [[a,'甲'],[b,'乙'],[dm,'丙'],[{...a,botId:'c'},'丁']]) {
    const doc=kb.ingest({...scope,source:'rule',title:key+'群规',text:'公共暗号'+key,kind:'rule'});
    const member=members.upsert({...scope,openid:'same',nickname:key+'名',note:key+'备注'});
    ids.push([doc.docId,member.id]);
  }
  assert.equal(new Set(ids.map(v=>v[0])).size,4);
  assert.equal(kb.count(a),1);
  assert.equal(kb.getDoc({...a,id:legacy}),null);
  assert.equal(kb.getDoc({...a,source:'rule'}).title,'甲群规');
  for (const query of ['公共暗号','暗号','甲群规']) {
    const results=kb.search({...a,query,limit:1});
    assert.deepEqual(results.map(r=>r.docId),[ids[0][0]]);
  }
  assert.deepEqual(kb.listPinned(a).ids,[ids[0][0]]);
  assert.equal(kb.getDoc({...a,id:ids[1][0]}),null);
  assert.equal(kb.updateDocMeta({...a,id:ids[1][0],patch:{stale:true}}).updated,false);
  assert.equal(kb.removeDoc({...a,id:ids[1][0]}).removed,false);
  assert.equal(members.count(a),1);
  assert.equal(members.get({...a,id:ids[1][1]}),null);
  assert.equal(members.update({...a,id:ids[1][1],note:'错'}),null);
  assert.equal(members.remove({...a,id:ids[1][1]}).removed,false);
  assert.deepEqual(members.list({...a,query:'乙'}),[]);
  assert.equal(members.get({botId:'b',openid:'same'}).profileJson.affinity.level,9);
  assert.equal(members.get({...a,openid:'same'}).profileJson,null);
  assert.throws(()=>members.list({...a,peerScope:''}));
  assert.throws(()=>kb.listDocs({...a,peerScope:'group:*'}));
  const recalled=await recallForPeer({botId:'b',peer:a.peerScope,query:'公共暗号',senderId:'same',
    knowledge:kb,members,memory,settings:{kb:{enabled:true},members:{enabled:true}}});
  assert.match(recalled.knowledgeText,/甲群规/);
  assert.match(recalled.memberText,/甲名/);
  assert.doesNotMatch(JSON.stringify(recalled),/[乙丙丁旧]/);
  assert.equal(get(db,'SELECT recall_count n FROM kb_docs WHERE id=?',ids[1][0]).n,0);
  db.exec("INSERT INTO knowledge_shares VALUES ('b',"+ids[1][0]+",'group:A')");
  assert.equal(kb.count(a),2);
  assert.throws(()=>kb.ingest({...b,source:'rule',text:'绕过审核'}),/撤下/);
  assert.equal(kb.removeDoc({...b,source:'rule'}).removed,false);
  assert.equal(kb.count(dm),1);
  assert.throws(()=>db.exec("INSERT INTO knowledge_shares VALUES ('c',"+legacy+",'*')"),/FOREIGN KEY/);
});

test('P4 工具从 Agent 确定会话，拒绝伪造归属与丢失上下文，治理只处理本群私有知识',async t=>{
  const {kb,members,memory,db}=setup(t);
  const defs=createDataTools({botId:'b',kb,members,memory,manager:{findByAgent:agent=>({peer:agent.peer})}});
  const execute=(name,args,agent={peer:a.peerScope})=>defs.find(d=>d.name===name).execute(args,{agent});
  const id=(await execute('knowledge_save',{source:'rule',title:'本群',content:'本群暗号',peerScope:b.peerScope})).docId;
  await execute('member_note',{openid:'same',note:'本群备注',peer:b.peerScope});
  assert.equal((await execute('member_lookup',{}, {peer:b.peerScope})).total,0);
  assert.equal((await execute('knowledge_search',{}, {peer:b.peerScope})).total,0);
  assert.equal((await execute('knowledge_read',{id},{peer:b.peerScope})).found,false);
  await assert.rejects(execute('member_lookup',{},{}),/无法确认/);
  kb.ingest({...b,source:'rule',text:'乙群'});
  db.exec('UPDATE kb_docs SET stale_at=1');
  const result=runKbHygiene({kb,...a});
  assert.equal(result.purged,1);
  assert.equal(kb.count(b),1);
  assert.equal(runKbHygiene({kb,botId:'b'}).scanned,0);
  assert.equal(kb.count({botId:'b'}),1);
});

test('P4 旧公共记忆逐项复核，具体 peer 永不跨群，向量、关键词、重排和撤回一致',async t=>{
  const {db,memory}=setup(t);
  const own=memory.save({botId:'b',text:'甲群密码',peer:a.peerScope,scope:'bot'});
  const other=memory.save({botId:'b',text:'乙群代号',peer:b.peerScope,scope:'bot'});
  const shared=memory.save({botId:'b',text:'公共暗号',subjectId:'u'});
  const settings={embedding:{enabled:true,baseUrl:'http://127.0.0.1:11434/v1',model:'fake'}};
  const sent=[];
  const index=createMemoryVectorIndex({db,memory,fetchImpl:async(_url,init)=>{
    const input=[JSON.parse(init.body).input].flat();
    sent.push(...input);
    return {ok:true,status:200,json:async()=>({data:input.map((_,index)=>({index,embedding:[1,0,0,0]}))})};
  }});
  await index.backfill({...a,settings});
  assert.deepEqual(sent,['甲群密码']);
  const share=db.prepare("INSERT INTO memory_shares VALUES('b',?,'group:A')");
  share.run(shared.id);
  share.run(other.id);
  const search=()=>index.searchSimilar({...a,settings,query:'暗号'});
  await index.backfill({...a,settings});
  assert.deepEqual((await search()).map(r=>r.id).sort(),[own.id,shared.id]);
  assert.equal(memory.findBySubjects({...a,subjectIds:['u']}).length,1);
  assert.equal(memory.search({...a,query:'公共暗号'}).length,1);
  assert.equal(memory.search({...b,query:'暗号'}).length,0);
  assert.equal(memory.update({...a,id:shared.id,text:'不可改'}),null);
  assert.equal(memory.archive({...a,id:shared.id}).archived,false);
  assert.equal(memory.remove({...a,id:other.id}).removed,false);
  db.exec('DELETE FROM memory_shares');
  assert.deepEqual((await search()).map(r=>r.id),[own.id]);
  assert.equal(memory.get({...a,id:shared.id}),null);
  assert.equal(memory.touchRecalled({...a,ids:[shared.id,other.id]}),0);
  const reranked=await index.rerankRecall({...a,settings,query:'暗号',lexicalRows:[shared,other],subjectRows:[shared]});
  assert.deepEqual(reranked.map(r=>r.id),[own.id]);
});

test('P4 要求独立目录时拒绝共享根、其他会话和软链接',t=>{
  const dir=mkdtempSync(join(tmpdir(),'buddy-workspace-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const peer=join(dir,'peers','group-a'),other=join(dir,'peers','group-b');
  mkdirSync(peer,{recursive:true});
  assertPeerDirectory(dir,peer,peer,true);
  assert.throws(()=>assertPeerDirectory(dir,peer,dir,true));
  assert.throws(()=>assertPeerDirectory(dir,peer,peer,false));
  symlinkSync(peer,other,'dir');
  assert.throws(()=>assertPeerDirectory(dir,other,other,true));
});

test('P4 日报关系只读取、修改本群画像，另一群和旧共享行保持原值',async t=>{
  const {updateRelations}=await import('../lib/reports/relation.js');
  const {members}=setup(t);
  members.upsert({...b,openid:'same',nickname:'同名',profile:{affinity:{level:3}}});
  members.upsert({...a,openid:'same',nickname:'同名',profile:{affinity:{level:0}}});
  const result=await updateRelations({botId:'b',peer:a.peerScope,members,
    flow:{list:()=>['你是我的恩人','明天也来','再聊','晚安','好耶'].map(content=>({senderId:'same',senderName:'同名',content,createdAt:Date.now()}))},
    settings:{relation:{enabled:true},model:{provider:'fake',model:'fixture'}},
    oneShot:{generate:async()=>({ok:true,text:JSON.stringify({changes:[{openid:'same',delta:1,evidence:'你是我的恩人'}]})})}});
  assert.equal(result.changes.length,1);
  for (const [scope,value] of [[a,1],[b,3],[{botId:'b'},9]]) {
    assert.equal(members.get({...scope,openid:'same'}).profileJson.affinity.level,value);
  }
});

test('P4 严格模式预览缺少会话时留空，指定会话只读，不影响治理统计',async t=>{
  const {db,kb,memory,members}=setup(t);
  const doc=kb.ingest({...a,title:'甲群暗号',text:'甲群暗号专用',kind:'rule'});
  memory.save({botId:'b',text:'甲群暗号旧记忆'});
  const {buildPromptPreview}=await import('../lib/host/preview.js');
  const base={db,botId:'b',settings:{memory:{enabled:true},kb:{enabled:true}},knowledge:kb,members,memory,query:'甲群暗号'};
  const empty=await buildPromptPreview(base);
  assert.ok(empty.contexts.slice(0,3).every(r=>r.empty));
  const selected=await buildPromptPreview({...base,peer:a.peerScope});
  assert.match(selected.contexts[1].text,/甲群暗号/);
  assert.ok(selected.contexts[0].empty);
  assert.equal(kb.getDoc({...a,id:doc.docId}).recallCount,0);
  kb.search({...a,query:'甲群暗号'});
  assert.equal(kb.getDoc({...a,id:doc.docId}).recallCount,1);
  const defs=createDataTools({botId:'b',memory,members,kb});
  for (const name of ['memory_list','member_lookup','knowledge_search']) {
    await assert.rejects(defs.find(d=>d.name===name).execute({}),/无法确认/);
  }
});

test('P4 定时治理逐群使用实际配置，保留未分配、已共享与停用治理的群资料',async t=>{
  const {startHygieneScheduler}=await import('../lib/core/kb/hygiene.js');
  const {db,kb}=setup(t);
  kb.ingest({...a,source:'old',text:'甲群旧资料'});
  const published=kb.ingest({...a,source:'protected',text:'已审核资料'}).docId;
  kb.ingest({...b,source:'old',text:'乙群旧资料'});
  db.prepare("INSERT INTO knowledge_shares VALUES('b',?,'group:B')").run(published);
  db.exec('UPDATE kb_docs SET stale_at=1');
  const seen=[];
  const stop=startHygieneScheduler({kb,config:{
    listBots:()=>[{id:'b'}],
    getEffectiveSettings(bot,peer){seen.push([bot,peer]);return {kb:{hygieneEnabled:peer===a.peerScope}};},
  }});
  stop();
  assert.deepEqual(seen.sort(),[['b','group:A'],['b','group:B']]);
  assert.equal(kb.countArchived(a),1);
  assert.equal(kb.countArchived(b),2);
  assert.equal(kb.countArchived({botId:'b'}),1);
  assert.equal(kb.getDoc({...a,source:'old'}),null);
});
