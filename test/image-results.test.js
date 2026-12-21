import assert from 'node:assert/strict';
import test from 'node:test';
import { createImageResults } from '../lib/qq/image-results.js';

test('P6.3 有界结果只认当前草稿与会话，重复终结不续期，旧版本不能覆盖新任务', () => {
  let now = 0;
  const store = createImageResults(()=>now,2);
  const agent = {}, peer = 'group:room';
  const job = {peer,agent,sender:'me',profileId:'p',epoch:5,policyRevision:1,sourceId:'src',replyIds:new Set(),
    prompts:['secret'],name:'qqbot_generate_image',expires:300000};
  const scope = {profile:'p',epoch:5,revision:1};
  const describe = (args={}) => store.describe({peer,agent,senderId:'me',text:'出图了吗',scope,permits:()=>true,...args});
  const first = store.publish(job);
  const next = store.publish({...job,task:first});
  assert.equal(next.taskId,first.taskId);
  assert.equal(next.version,2);
  assert.ok(!JSON.stringify(next).includes('secret'));
  store.close(first,'running');
  assert.match(describe(),/第2版，等待确认/);
  store.close(next,'running');
  next.images[0].generation='submitted';
  store.close(next);
  assert.equal(next.status,'unknown');
  now=100;
  store.close(next,'cancelled');
  store.close(next);
  assert.equal(next.until,300000);
  for (const args of [{scope:{...scope,revision:2}},{scope:{...scope,epoch:6}},
    {scope:{...scope,profile:'other'}},{permits:()=>false},{peer:'group:other'},{agent:{}}])
    assert.equal(describe(args),'');
  store.publish({...job,sender:'other'});
  assert.match(describe(),/未知/);
  store.publish({...job,sender:'third'});
  assert.equal(describe(),'');
  store.clear();
  assert.equal(describe({senderId:'other'}),'');
});

test('P6.4 多个任务分别绑定成品编号，他人只能看共享成品，不能查询原请求与失败明细', () => {
  const store = createImageResults(()=>0);
  const agent = {}, peer = 'group:room';
  const files = [0,1].map(i=>{
    const task = store.publish({peer,agent,sender:'me',profileId:'p',expires:300000,replyIds:new Set(),
      prompts:['private','secret'],name:'qqbot_generate_image'});
    store.close(task,'running');
    Object.assign(task.images[i],{generation:'succeeded',delivery:'sent'});
    store.close(task);
    return {taskId:task.taskId,taskVersion:task.version,ordinal:i+1,available:()=>true};
  });
  const query = (recentScope,refs) => store.describe({peer,agent,senderId:'other',files:refs,text:'出图了吗',
    scope:{profile:'p',recentScope},permits:()=>true});
  assert.equal(query('peer',[]),'');
  assert.equal(query('self',files),'');
  assert.equal(query('peer',[{...files[0],taskVersion:2}]),'');
  const result = query('peer',files.toReversed());
  assert.match(result,/编号1为已送达的第2张.*编号2为已送达的第1张.*询问编号/);
  assert.doesNotMatch(result,/private|secret|部分|失败|group|taskId/);
});
