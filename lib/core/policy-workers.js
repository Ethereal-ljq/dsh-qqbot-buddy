// 进程回执用于判断版本、暂停和排空。运行时仍按动作读取数据库，不能信任心跳授予权限。
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { readlinkSync } from 'node:fs';
import { readPolicy } from './policy-store.js';
import { VERSION } from '../version.js';

const build = VERSION + '/policy-28.1';
const host = (() => {
  try { return hostname() + '/' + (process.platform==='linux' ? readlinkSync('/proc/self/ns/pid') : 'local'); }
  catch { return ''; }
})();

export function busy(instance) {
  return [...(instance?.sessions?.values() ?? [])].some(r => r.busy || r.pendingDeliveries > 0 ||
    r.agent?.status === 'running' || r.agent?.inbox?.nextTurn?.length || r.agent?.inbox?.nextStep?.length);
}

function exited(row) {
  if (!host || row.host !== host || row.pid===process.pid || row.pid<=0) return false;
  try { process.kill(row.pid,0); } catch (error) { return error.code==='ESRCH'; }
  return false;
}

export function receipts(db, botId, revision, local) {
  const out=[];
  for(const row of db.prepare('SELECT * FROM policy_workers').all()) {
    if (exited(row)) continue;
    let record;
    try { record=JSON.parse(row.receipt)[botId]; } catch { /* 未确认 */ }
    const status = row.build!==build ? 'incompatible' :
      Date.now()-row.updated_at>20000 ? 'timeout' : record?.revision!==revision ? 'pending' : record.status;
    out.push({ id:row.id.slice(0,8), local:row.id===local, build:row.build, at:row.updated_at,status });
  }
  return out;
}

export function registerWorker(runtime) {
  const id=randomUUID();
  const {db}=runtime;
  const update=db.prepare(`INSERT INTO policy_workers(id,build,host,pid,updated_at,receipt) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,receipt=excluded.receipt`);
  const scan=db.prepare('SELECT bot_id,mode,revision,identity_review,policy_json IS NOT NULL present FROM bot_policy_state');
  const seen=new Map();
  function refresh() {
    const report=Object.create(null);
    for(const row of scan.all()) {
      const botId=row.bot_id;
      const instance=runtime.host?.runtimeOf?.(botId);
      let status='loaded';
      try {
        if (row.identity_review) status='identity';
        else if (row.mode!=='legacy' && row.present) readPolicy(db,botId,{suspended:true});
        else if (row.mode==='active') status='invalid';
        if (status==='loaded' && seen.get(botId)!==row.revision) {
          if (seen.has(botId)) {
            runtime.invalidateSkills?.();
            instance?.refreshSessionModels?.();
          }
          seen.set(botId,row.revision);
        }
        if (status==='loaded' && row.mode==='suspended' && busy(instance)) status='busy';
      } catch { status='invalid'; }
      report[botId]={ revision:row.revision,status };
    }
    update.run(id,build,host,process.pid,Date.now(),JSON.stringify(report));
  }
  for(const row of db.prepare('SELECT id,host,pid FROM policy_workers').all())
    if (exited(row)) db.prepare('DELETE FROM policy_workers WHERE id=?').run(row.id);
  refresh();
  const timer=setInterval(()=>{
    try { refresh(); } catch { runtime.logger?.warn?.('权限版本回执未能刷新'); }
  },4000);
  timer.unref();
  return { id, refresh, close() {
    clearInterval(timer);
    db.prepare('DELETE FROM policy_workers WHERE id=?').run(id);
  } };
}
