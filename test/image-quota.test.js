import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { readPolicy, writePolicy } from '../lib/core/policy-store.js';
import { reserveImages, quotaReview, reconcileImage } from '../lib/core/image-quota.js';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'buddy-p5-'));
  const file=join(root,'buddy.db');
  const db=openDb(file);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const config=createConfigStore({db,workspaceRoot:root});
  const botId=config.createBot({name:'额度',appId:'1234',approval:true}).id;
  const {generation}=readPolicy(db,botId);
  function update(limit) {
    const doc=structuredClone(readPolicy(db,botId).doc);
    doc.imageLimits=limit===null?[]:[{peer:'group:A',sender:'',limit}];
    writePolicy(db,doc,'active','test');
    return readPolicy(db,botId).revision;
  }
  const request={botId,peer:'group:A',sender:'ming',sourceId:'original',count:1,revision:update(1)};
  return {file,db,request,update,generation};
}

test('P5 两个独立进程竞争同群最后一张额度，只有一个能预占',async t=>{
  const {file,request,db}=fixture(t);
  const run=promisify(execFile);
  const code=`
    import { openDb } from './lib/core/db.js';
    import { reserveImages } from './lib/core/image-quota.js';
    import { writeFileSync } from 'node:fs';
    const db=openDb(process.argv[1]);
    const result=reserveImages(db,JSON.parse(process.argv[2]));
    writeFileSync(process.argv[3],result.denied?'denied':'reserved');
    db.close();`;
  await Promise.all(['a','b'].map(sender=>run(process.execPath,
    ['--input-type=module','-e',code,file,JSON.stringify({...request,sender,sourceId:sender}),file+sender])));
  assert.deepEqual(['a','b'].map(sender=>readFileSync(file+sender,'utf8')).sort(),['denied','reserved']);
  assert.equal(db.prepare('SELECT count(*) n FROM image_quota').get().n,1);
});

test('P5 按预占日结算，跨日或移除上限后重试仍幂等，降额和撤权立即生效',t=>{
  const {db,file,request,update}=fixture(t);
  let stamp=Date.UTC(2026,9,1,2);
  const now=()=>stamp;
  const reserve=(o={})=>reserveImages(db,{...request,now,...o});
  assert.match(reserve({count:2}).denied,/不足/);
  assert.equal(db.prepare('SELECT count(*) n FROM image_quota').get().n,0);
  const first=reserve();
  first.submit(1);
  stamp+=86400000;
  first.settle(1,'charged');
  first.close();
  const other=openDb(file);
  try { assert.match(reserveImages(other,{...request,now}).denied,/重复/); }
  finally { other.close(); }
  const second=reserve({sourceId:'today'});
  request.revision=update(0);
  assert.throws(()=>second.submit(1),/权限已变化/);
  second.close();
  assert.match(reserve({sourceId:'new'}).denied,/不足/);
  request.revision=update(null);
  assert.match(reserve().denied,/重复/);
  assert.match(reserve({sourceId:'today'}).denied,/重复/);
  assert.equal(reserve({sourceId:'new'}),null);
  const rows=db.prepare('SELECT day,status FROM image_quota ORDER BY day').all();
  assert.deepEqual(rows.map(v=>v.status),['charged','released']);
  assert.notEqual(rows[0].day,rows[1].day);
});

test('P5 中断后未提交仅可释放，已提交保留到人工核对，重复操作不覆盖结算',t=>{
  const {db,request,update,generation}=fixture(t);
  const {botId}=request;
  const job=reserveImages(db,{...request,count:2,revision:update(2),now:()=>100});
  job.submit(1);
  assert.equal(quotaReview(db,botId,generation,1000).length,0);
  const [a,b]=quotaReview(db,botId,generation);
  assert.deepEqual([a.status,b.status],['submitted','reserved']);
  const resolve=(entry,result)=>reconcileImage(db,botId,generation,entry,result);
  assert.throws(()=>resolve(b,'charged'));
  resolve(b,'released');
  assert.throws(()=>job.submit(2));
  resolve(a,'charged');
  assert.throws(()=>resolve(a,'released'));
  job.close();
  assert.equal(quotaReview(db,botId,generation).length,0);
});
