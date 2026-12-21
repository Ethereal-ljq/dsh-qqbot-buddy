import { imageLimitsFor } from './permissions.js';
// 原生绘图按供应商请求张数计量。业务日固定在确认时，结算、投递和人工核对均不重算日期。
import { all, get, run, withTx } from './db.js';
import { check, policyHash, readPolicy, validId, validPeer } from './policy-store.js';
import { localDay } from '../reports/timezone.js';

const ref = (...values) => policyHash(JSON.stringify(values));
const staleAfter = 15 * 60_000;
const held = "status IN ('reserved','submitted','unknown','charged')";

export function imageUsage(db, botId, generation, day, peer, sender) {
  const filters=['bot_id=?','generation=?','day=?',held];
  const params=[botId,generation,day];
  if (peer && peer!=='*') {
    filters.push('peer_ref=?');
    params.push(ref(generation,peer));
    if (sender) {
      filters.push('member_ref=?');
      params.push(ref(generation,peer,sender));
    }
  }
  return get(db,'SELECT count(*) n FROM image_quota WHERE '+filters.join(' AND '),...params).n;
}

export function reserveImages(db,{botId,peer,sender,sourceId,revision,count,now=Date.now}) {
  check(validPeer(peer) && validId(sender) && (!peer.startsWith('c2c:') || peer==='c2c:'+sender)
    && typeof sourceId==='string' && !!sourceId.trim() && Number.isSafeInteger(count) && count>=1 && count<=4);
  return withTx(db,()=>{
    const snapshot=readPolicy(db,botId);
    check(snapshot && snapshot.revision===revision,'绘图权限已变化');
    const {generation,doc}=snapshot;
    const operation=ref(generation,peer,sender,sourceId);
    const key=[botId,generation,operation];
    const match='bot_id=? AND generation=? AND operation=?';
    if (get(db,'SELECT 1 FROM image_quota WHERE '+match,...key)) return {denied:'这次请求已处理，请勿重复确认。'};
    const stamp=now();
    const day=localDay(new Date(stamp));
    const limits=imageLimitsFor(doc,peer,sender);
    if (!limits.length) return null;
    for (const limit of limits) {
      const used=imageUsage(db,botId,generation,day,limit.peer,limit.sender);
      if (used+count>limit.limit) return {denied:'今日绘图额度不足，本次未调用绘图接口。'};
    }
    const insert=db.prepare('INSERT INTO image_quota(bot_id,generation,operation,ordinal,day,peer_ref,member_ref,status,updated_at) VALUES(?,?,?,?,?,?,?,?,?)');
    for(let i=1;i<=count;i++) insert.run(...key,i,day,ref(generation,peer),ref(generation,peer,sender),'reserved',stamp);

    function transition(ordinal,from,to) {
      const stamp=now();
      const done=run(db,`UPDATE image_quota SET status=?,updated_at=?,submitted_at=coalesce(submitted_at,?)
        WHERE ${match} AND ordinal=? AND status=?`,to,stamp,stamp,...key,ordinal,from);
      check(done.changes===1,'绘图额度记录已变更');
    }
    return {
      operation,
      submit(ordinal) {
        withTx(db,()=>{
          check(readPolicy(db,botId)?.revision===revision,'绘图权限已变化');
          transition(ordinal,'reserved','submitted');
        });
      },
      settle(ordinal,status) {
        check(['charged','released','unknown'].includes(status));
        transition(ordinal,'submitted',status);
      },
      // 只回收未发出的部分。已提交的请求中断时，保留占用并等待人工核对。
      close() {
        run(db,`UPDATE image_quota SET status=CASE status WHEN 'reserved' THEN 'released' ELSE 'unknown' END,
          updated_at=? WHERE ${match} AND status IN ('reserved','submitted')`,now(),...key);
      },
    };
  });
}

export function quotaReview(db,botId,generation,now=Date.now()) {
  return all(db,`SELECT operation,ordinal,day,status,updated_at updatedAt,submitted_at submittedAt,
    substr(peer_ref,1,10) conversationRef,substr(member_ref,1,10) memberRef FROM image_quota WHERE bot_id=? AND generation=?
    AND (status='unknown' OR (status IN ('reserved','submitted') AND updated_at<=?))
    ORDER BY updated_at,operation,ordinal LIMIT 100`,botId,generation,now-staleAfter);
}

export function reconcileImage(db,botId,generation,entry,result) {
  check(['charged','released'].includes(result) && (entry.status!=='reserved'||result==='released'));
  const done=run(db,`UPDATE image_quota SET status=?,updated_at=? WHERE bot_id=? AND generation=?
    AND operation=? AND ordinal=? AND status=? AND updated_at=? AND
    (status='unknown' OR (status IN ('reserved','submitted') AND updated_at<=?))`,
    result,Date.now(),botId,generation,entry.operation,entry.ordinal,entry.status,entry.updatedAt,Date.now()-staleAfter);
  check(done.changes===1,'请重新核对该笔绘图记录');
}
