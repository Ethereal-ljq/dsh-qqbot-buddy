import type { ChangePreview, ConversationDetail, CustomRole, ImageLimit, ImageReview, PolicyChange, PolicyView } from '../api/types';

const scopes = {bot:'机器人',group:'本群',member:'成员'};
const statuses:Record<string,string> = {inherit:'恢复继承',approved:'批准',disabled:'停用'};
const describe = (r:ImageReview) => [
  r.day, '第 '+r.ordinal+' 张', '#'+r.operation.slice(0,12),
  {reserved:'未提交',submitted:'提交后中断',unknown:'结果未知'}[r.status],
  '会话 #'+r.conversationRef,'成员 #'+r.memberRef,
  (r.submittedAt==null?'预占 ':'提交 ')+new Date(r.submittedAt??r.updatedAt).toLocaleString(),
].join(' · ');
const targetLabel = (t:PolicyView['targets'][number]) =>
  [t.kind==='group'?'群聊':'私聊',t.note,t.label,'#'+t.id.slice(0,6)].filter(Boolean).join(' · ');
const resultLabel = (result:unknown) => result==='charged'?'确认计费':'释放占用';

export function ExtraControls({view,edit}:{view:PolicyView;edit:(draft:PolicyChange)=>void}) {
  const {conversation:cv,quota}=view;
  const setLimit=(scope:ImageLimit['scope'],limit?:number|null,member?:string)=>
    edit({type:'quota',scope,id:cv?.id,limit,member});
  return <>
    {!cv&&<>
      <div className="cv-controls">
        <button className="btn" onClick={()=>edit({type:'role',name:'',allow:[],deny:[]})}>新建自定义角色</button>
        <button className="btn" disabled={!view.targets.length} onClick={()=>edit({type:'batch',ids:[]})}>批量调整会话</button>
      </div>
      {view.customRoles.map(r=><div className="cv-controls" key={r.id}>
        <b>{r.name}</b>允许 {r.allow.length} 项 · 拒绝 {r.deny.length} 项
        <button className="btn btn-sm" onClick={()=>edit({type:'role',roleId:r.id,name:r.name,allow:r.allow,deny:r.deny})}>编辑角色</button>
        <button className="btn btn-sm" onClick={()=>edit({type:'role',roleId:r.id,remove:true})}>删除角色</button>
      </div>)}
    </>}
    <details open={!!quota.pending.length}>
      <summary>绘图额度 · {quota.day}{quota.pending.length>0&&' · 待核对 '+quota.pending.length+' 笔'}</summary>
      <p>原生绘图按张计数，已用含预占和待核对。机器人、群和成员上限同时生效。成员额度仅限本会话。</p>
      {quota.limits.map(l=><div className="cv-controls" key={l.member??l.scope}>
        <b>{scopes[l.scope]} {l.label}</b>已用 {l.used} / {l.limit} 张
        {(!cv||l.scope!=='bot')&&<>
          <button className="btn btn-sm" onClick={()=>setLimit(l.scope,l.limit,l.member)}>调整上限</button>
          <button className="btn btn-sm" onClick={()=>setLimit(l.scope,null,l.member)}>移除上限</button>
        </>}
      </div>)}
      <div className="cv-controls">
        {!cv&&!quota.limits.length&&<button className="btn" onClick={()=>setLimit('bot')}>设置机器人额度</button>}
        {cv?.kind==='group'&&!quota.limits.some(l=>l.scope==='group')&&<button className="btn" onClick={()=>setLimit('group')}>设置群额度</button>}
        {cv&&(cv.kind==='group'||!quota.limits.some(l=>l.scope==='member'))&&
          <button className="btn" onClick={()=>setLimit('member')}>设置成员额度</button>}
      </div>
      {quota.pending.map(r=><div className="cv-controls" key={r.operation+r.ordinal}>
        {describe(r)}
        {['released','charged'].map(result=>r.status==='reserved'&&result==='charged'?null:
          <button className="btn btn-sm" key={result} onClick={()=>edit({type:'settle',operation:r.operation,ordinal:r.ordinal,result})}>{resultLabel(result)}</button>)}
      </div>)}
    </details>
  </>;
}

type Props = {view:PolicyView;draft:PolicyChange;detail?:ConversationDetail|null;patch:(v:Record<string,unknown>)=>void};
export function ExtraForm({view,draft,detail,patch}:Props) {
  const cv=view.conversation;
  if(draft.type==='role') {
    if(draft.remove) return <p>删除角色「{view.roleLabels[String(draft.roleId)]}」。须先移除成员授权和动作引用。</p>;
    const allow=draft.allow as string[],deny=draft.deny as string[];
    return <>
      <div className="cv-controls"><label>角色名称<input className="input" maxLength={40} value={String(draft.name)} onChange={e=>patch({name:e.target.value})}/></label></div>
      <p>允许的动作还须在模板或本会话规则中开放给该角色。明确拒绝优先于全员开放和其他角色授权。</p>
      <div className="cv-controls">{view.roles.owner.map(a=><label key={a}>{view.actions[a]}
        <select className="input" value={allow.includes(a)?'allow':deny.includes(a)?'deny':''} onChange={e=>{
          const update=(list:string[],v:string)=>e.target.value===v?[...list,a]:list.filter(x=>x!==a);
          patch({allow:update(allow,'allow'),deny:update(deny,'deny')});
        }}><option value="">不指定</option><option value="allow">允许</option><option value="deny">明确拒绝</option></select>
      </label>)}</div>
    </>;
  }
  if(draft.type==='batch') {
    const ids=draft.ids as string[];
    const [action,rule]=Object.entries(draft.actions??{})[0]??[];
    const choices=Object.keys(view.roles).filter(r=>view.roles[r].includes(action));
    return <>
      <p>已选 {ids.length} / 100 个已知会话。仅修改指定字段，不影响未来会话。任一目标冲突会取消整批保存。</p>
      <div className="policy-roles">{view.targets.map(t=><label key={t.id}>
        <input type="checkbox" checked={ids.includes(t.id)} disabled={ids.length>=100&&!ids.includes(t.id)}
          onChange={e=>patch({ids:e.target.checked?[...ids,t.id]:ids.filter(x=>x!==t.id)})}/> {targetLabel(t)}
      </label>)}</div>
      <div className="cv-controls">
        <label>批量准入<select className="input" value={String(draft.status??'')} onChange={e=>patch({status:e.target.value||undefined})}>
          <option value="">不修改</option>{Object.entries(statuses).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </select></label>
        <label>群日报<select className="input" value={String(draft.pauseDaily??'')} onChange={e=>patch({pauseDaily:e.target.value===''?undefined:e.target.value==='true'})}>
          <option value="">不修改</option><option value="true">暂停</option><option value="false">解除暂停</option>
        </select></label>
        <label>批量绑定模板<select className="input" value={draft.policyId===null?'inherit':String(draft.policyId??'')} onChange={e=>patch({policyId:e.target.value==='inherit'?null:e.target.value||undefined})}>
          <option value="">不修改</option><option value="inherit">恢复继承</option>
          {view.templates.map(t=><option key={t.id} value={t.id}>{t.name} · {t.id.slice(-5)}</option>)}
        </select></label>
        <label>覆盖单项动作<select className="input" value={action??''} onChange={e=>patch({actions:e.target.value?{[e.target.value]:'none'}:undefined})}>
          <option value="">不修改</option>{Object.entries(view.actions).filter(([k])=>k!=='session.resume').map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </select></label>
        {action&&<label>动作规则<select className="input" value={Array.isArray(rule)?'roles':String(rule??'')}
          onChange={e=>patch({actions:{[action]:e.target.value==='roles'?[]:e.target.value||null}})}>
          <option value="none">禁止</option><option value="all">{view.sharedActions.includes(action)?'允许此处理':'所有已准入成员'}</option>
          {!!choices.length&&<option value="roles">指定角色</option>}<option value="">恢复继承</option>
        </select></label>}
      </div>
      {Array.isArray(rule)&&<div className="policy-roles">
        {['memory.read','knowledge.read','member.read','history.read'].includes(action)&&
          <small>群聊共用模型历史，按角色限制读取会关闭群内读取和自动注入。</small>}
        {choices.map(r=><label key={r}><input type="checkbox" checked={rule.includes(r)}
          onChange={e=>patch({actions:{[action]:e.target.checked?[...rule,r]:rule.filter(x=>x!==r)}})}/> {view.roleLabels[r]}</label>)}
        {!rule.length&&<small>至少选择一个角色</small>}
      </div>}
    </>;
  }
  if(draft.type==='quota') {
    const members=new Map([...(cv?.assignments??[]).map(g=>[g.member,g.label] as const),
      ...(detail?.people??[]).map(g=>[g.id,g.label] as const),
      ...view.quota.limits.filter(l=>l.member).map(l=>[l.member!,l.label!] as const)]);
    return <>
      <p>{scopes[draft.scope as ImageLimit['scope']]}绘图额度 · 0 禁止新请求。仅在有适用上限时记账，移除上限保留已有记录。设限后停用无法计量的宿主绘图工具。</p>
      <div className="cv-controls">
        {draft.scope==='member'&&cv?.kind==='group'&&<>
          <label>额度成员<select className="input" disabled={draft.limit===null} value={String(draft.member??'')} onChange={e=>patch({member:e.target.value||undefined,sender:undefined})}>
            <option value="">手动输入 OpenID</option>
            {[...members].map(([id,label])=><option key={id} value={id}>{label}</option>)}
          </select></label>
          {!draft.member&&<label>成员 OpenID<input className="input" autoComplete="off" value={String(draft.sender??'')} onChange={e=>patch({sender:e.target.value.trim()})}/></label>}
        </>}
        {draft.limit===null?<b>移除此上限</b>:<label>每日张数<input className="input" type="number" min={0} max={1000000} value={String(draft.limit??'')}
          onChange={e=>patch({limit:e.target.value===''?undefined:Number(e.target.value)})}/></label>}
      </div>
    </>;
  }
  if(draft.type==='settle') {
    const r=view.quota.pending.find(r=>r.operation===draft.operation&&r.ordinal===draft.ordinal);
    return <p className="cv-warning">{r&&describe(r)} · {resultLabel(draft.result)}。请先核对供应商账单，保存后无法重复结算。</p>;
  }
  return null;
}

export function ExtraReview({view,summary:s}:{view:PolicyView;summary:ChangePreview['summary']}) {
  if(!s) return null;
  if(s.type==='quota') return <p>{scopes[s.scope]} {s.scope==='member'?s.target:''} · 每日上限 {s.before??'未设'} → {s.after??'未设'}</p>;
  if(s.type==='settle') return <p>{describe(s)} → {resultLabel(s.result)}</p>;
  if(s.type==='batch') return <div>
    {s.status&&statuses[s.status]} {s.pauseDaily!==undefined&&(s.pauseDaily?'暂停日报':'解除日报暂停')}
    {s.policyId!==undefined&&(s.policyId===null?'恢复模板继承':view.templates.find(t=>t.id===s.policyId)?.name)}
    <p>{view.targets.filter(t=>s.ids.includes(t.id)).map(targetLabel).join('、')}</p>
  </div>;
  const describeRole=(r:CustomRole|null)=>r?[r.name,...r.allow.map(a=>'允许 '+view.actions[a]),...r.deny.map(a=>'拒绝 '+view.actions[a])].join(' · '):'无';
  return <p>已有 {s.holders} 条授权 · {describeRole(s.before)} → {describeRole(s.after)}</p>;
}
