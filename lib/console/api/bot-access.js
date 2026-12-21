import { createHash } from 'node:crypto';
import { resolveDeploy } from '../../core/config/deploy.js';
import { withTx } from '../../core/db.js';
import { botAccess, channels, parseRestrictions, saveRestrictions, validId } from '../../qq/bot-access.js';
import { allowsAccess, createAccessPolicy } from '../../qq/access.js';
import { HttpError, badRequest, notFound, audit } from './helpers.js';

// 只从已保存的系统名单挑选建议，不用群名、群号或另一个应用的 ID 推断准入。
function snapshot(deps) {
  const { db, config } = deps;
  const runtime = deps.getRuntime?.();
  const global = resolveDeploy({base: runtime?.cfgBase ?? runtime?.cfg ?? {}, raw:config.getGlobalRaw()}).cfg.access;
  const bots = db.prepare('SELECT id,app_id FROM bots ORDER BY created_at,id').all();
  const policy = createAccessPolicy(global);
  const unresolved = { group:[], c2c:[] };
  const suggested = new Map(bots.map(b => [b.id, {group:[],c2c:[]} ]));
  let canSplit = bots.length > 1 && channels.some(k => policy[k].mode === 'allowlist' && policy[k].allow.length);
  for (const kind of channels) {
    if (policy[kind].mode === 'open' || policy[kind].allow.includes('*')) canSplit = false;
    const list = [...new Set(policy[kind].allow)].filter(id => id !== '*');
    if (!list.length) continue;
    // 按渠道批量核对，只读系统名单中出现过的 peer，不读取会话内容。
    const owners = new Map();
    const peers = list.map(id => kind + ':' + id);
    const sql = 'SELECT bot_id, peer FROM sessions WHERE peer IN (' + peers.map(() => '?').join(',') + ')';
    for (const {bot_id,peer} of db.prepare(sql).all(...peers)) {
      owners.set(peer, owners.has(peer) ? null : bot_id);
    }
    for (const id of list) {
      const owner = owners.get(kind + ':' + id);
      if (suggested.has(owner) && validId(id)) suggested.get(owner)[kind].push(id);
      else unresolved[kind].push(id);
    }
    if (unresolved[kind].length || list.length > 500) canSplit = false;
  }
  const states = new Map();
  const entries = bots.map(({id,app_id})=>{
    const state=botAccess(db,id,global);
    states.set(id,state);
    const {row,rules,effective,invalid,ceiling}=state;
    const blocked=!row || !!row.identity_review || !app_id.trim() || bots.some(b=>b.id!==id && b.app_id.trim()===app_id.trim());
    if (blocked || invalid || rules) canSplit=false;
    const transport=deps.getHost?.()?.runtimeOf?.(id)?.transport;
    const channel = kind => {
      const rule=rules?.[kind] ?? {mode:invalid?'disabled':'inherit',allow:[]};
      const checked=transport?.inspectAccess?.(app_id,kind,'access_check',effective);
      return { rule, suggested:suggested.get(id)[kind], effective:allowsAccess(effective,kind,'*') ? 'open' : effective[kind].mode,
        count:effective[kind].allow.length, ceiling:allowsAccess(ceiling,kind,'*') ? 'open' : ceiling[kind].mode,
        pending:rule.allow.filter(v=>!allowsAccess(ceiling,kind,v)).length,
        restart:checked?.synced===false || !!checked?.mismatch };
    };
    return {botId:id,blocked,invalid,group:channel('group'),c2c:channel('c2c')};
  });
  const revision=createHash('sha256').update(JSON.stringify([global,unresolved,...bots.map(b=>[
    b.id,b.app_id,states.get(b.id).row,suggested.get(b.id)])])).digest('hex');
  return {states,view:{entries,unresolved,revision,canSplit}};
}

async function save({deps,body}) {
  const ids = withTx(deps.db,()=>{
    const {states,view}=snapshot(deps);
    if (!body || body.revision!==view.revision) throw new HttpError(409,'access_changed','名单或机器人已变化，请刷新后重试');
    const split=body.action==='split';
    if(split && (!view.canSplit || body.confirm!=='SPLIT')) throw badRequest('请核对所有归属后再确认拆分');
    const selected=split ? view.entries : view.entries.filter(b=>b.botId===body.botId);
    if(!selected.length) throw notFound('机器人不存在');
    for(const entry of selected) {
      if(entry.blocked) throw badRequest('请先核对机器人 AppID 及换绑状态');
      const {row,ceiling}=states.get(entry.botId);
      let rules;
      try {
        rules=parseRestrictions(split ? Object.fromEntries(channels.map(k=>[k,{
          mode:ceiling[k].mode==='disabled'?'disabled':'allowlist',allow:entry[k].suggested,
        }])) : body.rules);
      } catch(err) { throw badRequest(err.message); }
      for(const k of channels) {
        if(rules[k].mode==='inherit' && entry[k].rule.mode!=='inherit' &&
          entry[k].ceiling==='open' && body.confirm!=='OPEN')
          throw badRequest('恢复继承后会向所有来源开放，请输入 OPEN 确认','confirm_required');
      }
      saveRestrictions(deps.db,entry.botId,row,rules);
      audit(deps,{botId:entry.botId,kind:split?'access.split':'access.bot',
        detail:channels.map(k=>k+'='+rules[k].mode+'('+rules[k].allow.length+')').join(' ')});
    }
    return selected.map(e=>e.botId);
  });
  const running=ids.filter(id=>['ready','starting','error','no-transport'].includes(deps.getHost?.()?.runtimeOf?.(id)?.status));
  let restartFailed=false;
  if(body.restart===true && running.length){
    try {restartFailed=!(await deps.actions.run('restart-bots',{botIds:running})).ok;}
    catch {restartFailed=true;}
  }
  return {restartFailed};
}

export const routes=[
  {method:'GET',path:'/api/system/bot-access',handler:({deps})=>snapshot(deps).view},
  {method:'PUT',path:'/api/system/bot-access',handler:save},
];
