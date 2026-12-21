import { ExtraControls, ExtraForm, ExtraReview } from './PermissionExtras';
import { DataScopePanel } from './DataScopePanel';
import { useState } from 'react';
import { api } from '../api/client';
import type { AllowRule, ChangePreview, ConversationDetail, PolicyChange, PolicyView, PreviewInput } from '../api/types';
import { ErrorNote } from '../components/ErrorNote';
import { useApi, useAction } from '../state/useApi';
import { useApp } from '../state/AppContext';
import { confirmDiscard, useDraftGuard } from '../state/useDraftGuard';
import { WorkerStatus } from './PermissionMigrationPage';

const labels: Record<string,string> = {
  review:'已核对目标与变更内容，旧请求和绘图确认可能失效', shared:'已核对共享模板、通配和未来会话',
  expand:'已核对可能扩大的允许范围', paid:'已核对绘图、语音等计费风险', files:'已核对目录、文件与执行范围',
  forward:'已核对跨会话转发目标', data:'已核对记录、资料读写与共享范围', bot:'已核对整台机器人的影响',
  role:'已核对持有该角色的成员及明确拒绝的动作',batch:'已逐一核对选中的会话',
  quota:'已核对每日上限，移除限制会保留原记录',settle:'已核对供应商记录，确认本次结算结果',
  behavior:'已核对行为档变化带来的业务和计划影响',
};
const modes: Record<string,string> = {inherit:'沿用系统',approval:'逐个批准',disabled:'全部停用'};
const admissions: Record<string,string> = {allowed:'已准入',disabled:'机器人已停用此类会话',pending:'待批准',stopped:'本会话已停用'};
const people:Record<string,string>={ordinary:'普通成员',selected:'选中成员',legacy:'原管理员'};
const toggle = (list:string[], value:string) => list.includes(value) ? list.filter(k=>k!==value) : [...list,value];
const renderRule = (v:AllowRule,view:PolicyView) => Array.isArray(v) ? v.map(k=>view.roleLabels[k]).join('、') : v==='all'?'全员':'禁止';

function Review({view,change,onSave}:{view:PolicyView;change:PolicyChange;onSave:(message:string)=>void}) {
  const [report,setReport]=useState<ChangePreview>();
  const [selected,setSelected]=useState<string[]>([]);
  const [latest,setLatest]=useState<PolicyView>();
  const action=useAction();
  const {profiles}=useApp();
  async function preview(refresh=false) {
    const response=await action.run(async()=>{
      const state=refresh ? await api.policyView(view.botId,view.conversation?.id) : latest??view;
      if(state.mode!=='active') throw new Error('权限已暂停或回切，无法保存。');
      const r=await api.previewChange(state,change);
      setLatest(state);
      return r;
    });
    setSelected([]);
    setReport(response??undefined);
  }
  async function submit() {
    if(!report) return;
    const r=await action.run(()=>api.applyChange(report,change,selected));
    if(r) onSave('已保存 · 修订 '+r.revision+(r.reloadPending?' · 部分进程待确认，请重新核对加载回执':' · 后续请求按新规则核对'));
  }
  const describe = (s:ChangePreview['examples'][number]['after']) => [
    admissions[s.admission],profiles.find(p=>p.id===s.profileId)?.name||s.profileId,s.template,
    s.reply==='paused'?'自动回复暂停':'自动回复开启',s.recording?'记录开启':'记录关闭',s.flow?'群流水开启':'群流水关闭',
    s.daily?'日报 '+s.time+(s.delivery==='off'?' 仅生成':' 主动投递'):'计划关闭',
    '绘图 '+s.images, '记忆'+(s.memory?'开':'关'),'知识'+(s.kb?'开':'关'),'群友'+(s.members?'开':'关'),
  ].join(' · ');
  return <div className="policy-confirm">
    {action.error&&<><ErrorNote error={action.error}/>
      {action.error.status===409&&<button className="btn" disabled={action.busy} onClick={()=>preview(true)}>保留草稿并按最新版本重新预览</button>}</>}
    {!report ? <button className="btn btn-primary" disabled={action.busy} onClick={()=>preview()}>预览变更</button>:
      <>
        <strong>确认变更 · 修订 {report.revision}</strong>
        <ExtraReview view={latest??view} summary={report.summary}/>
        <div>涉及 {report.diff.group} 个群、{report.diff.c2c} 个私聊，精确绑定 {report.diff.direct} 个，继承 {report.diff.inherited} 个，含本地覆盖 {report.diff.overridden} 个。</div>
        {!!report.diff.future.length&&<p className="cv-warning">还可能影响未来的{report.diff.future.map(v=>v==='group'?'群聊':'私聊').join('、')}。</p>}
        {report.examples.map((r,i)=><div className="policy-diff" key={i}>
          <b>{r.future?'未来样例':r.kind==='group'?'群聊':'私聊'} · {r.id?.slice(0,6)} · 系统{r.system?'允许':'阻止'}</b>
          <span>当前 · {describe(r.before)}</span><span>保存后 · {describe(r.after)}</span>
        </div>)}
        {report.rules.map((r,i)=><div key={i}>{view.actions[r.action]} · {renderRule(r.before,view)} → {renderRule(r.after,view)}{r.locked?' · 已锁定':''}</div>)}
        {report.differences.map(d=><div key={d.person+d.action}>{people[d.person]} · {view.actions[d.action]}　{d.before.allowed?'允许':'拒绝'} → {d.after.allowed?'允许':'拒绝'}</div>)}
        <small>仅核对配置。模型、工具装载、实时成员身份和平台送达仍需实际检查。系统阻止时不会自动加白。</small>
        {report.confirmations.map(k=><label key={k}><input type="checkbox" checked={selected.includes(k)}
          onChange={()=>setSelected(toggle(selected,k))}/> {labels[k]||k}</label>)}
        <button className="btn btn-primary" disabled={action.busy||!!action.error||selected.length!==report.confirmations.length}
          onClick={submit}>确认保存</button>
      </>}
  </div>;
}

type RuleProps={view:PolicyView;templateId:string;local:boolean;draft:PolicyChange;patch:(v:Record<string,unknown>)=>void};
function Rules({view,templateId,local,draft,patch}:RuleProps) {
  const t=view.templates.find(item=>item.id===templateId)!;
  const [filter,setFilter]=useState('');
  const locked=draft.locked as string[]??t.locked;
  const pending=(draft.actions??{}) as Record<string,AllowRule|null>;
  const update=(key:string,v:AllowRule|null)=>patch({actions:{...pending,[key]:v}});
  const group=view.conversation?.kind??t.kind;
  return <div className="policy-rules">
    <div className="cv-controls"><input type="search" className="input" aria-label="查找权限项" placeholder="查找权限项" value={filter} onChange={e=>setFilter(e.target.value)}/>
      <small>{local?'本会话覆盖 · 恢复继承将使用当前模板值':'共享模板 · 锁定后本会话只能收紧'}</small></div>
    {Object.entries(view.actions).filter(([k,label])=>k!=='session.resume'&& (group!=='c2c'||!view.groupOnly.includes(k)) &&
      (label+k).includes(filter.trim())).map(([k,label])=>{
      const base=t.actions[k];
      const value=Object.hasOwn(pending,k)?pending[k]:(local?view.conversation?.actions?.[k]:base);
      const limit=local&&locked.includes(k);
      const options=Object.keys(view.roles).filter(r=>view.roles[r].includes(k) && (!limit || base==='all' ||
        (Array.isArray(base)&&base.includes(r))) && (group!=='c2c'||!['manager','reporter'].includes(r)));
      const roleMode=Array.isArray(value);
      return <div className="policy-rule" key={k}>
        <div><b>{label}</b><small>{k}{limit?' · 模板锁定':''}</small></div>
        <select className="input" aria-label={label+'允许范围'} value={roleMode?'roles':value??''}
          onChange={e=>update(k,e.target.value==='roles'?[]:e.target.value===''?null:e.target.value as AllowRule)}>
          {local&&<option value="">继承 · {renderRule(base,view)}</option>}
          <option value="none">禁止</option>
          <option value="all" disabled={limit&&base!=='all'}>{view.sharedActions.includes(k)?'允许此处理':'所有已准入成员'}</option>
          {!view.sharedActions.includes(k)&&<option value="roles" disabled={!options.length}>指定角色</option>}
        </select>
        {!local&&<label><input type="checkbox" checked={locked.includes(k)} onChange={()=>patch({locked:toggle(locked,k)})}/> 锁定上限</label>}
        {roleMode&&<div className="policy-roles">
          {group!=='c2c'&&['memory.read','knowledge.read','member.read','history.read'].includes(k)&&
            <small>群聊共用模型历史，指定角色的资料读取仅在私聊生效。群内将拒绝读取和自动注入。</small>}
          {options.map(r=><label key={r}><input type="checkbox" checked={value.includes(r)}
            onChange={()=>update(k,toggle(value,r))}/> {view.roleLabels[r]}</label>)}
          {!value.length&&<small>至少选择一个角色</small>}
          {value.some(r=>!options.includes(r))&&<small>原覆盖超出锁定范围，当前受限。请重新选择或恢复继承。</small>}
        </div>}
      </div>;
    })}
  </div>;
}

function Editor({view,input,detail,onSave}:{view:PolicyView;input?:PreviewInput;detail?:ConversationDetail;onSave:(m:string)=>void}) {
  const {profiles}=useApp();
  const cv=view.conversation;
  const target=input?.id?{id:input.id}:{peer:input?.peer};
  const kind=cv?.kind??detail?.row.kind;
  const [draft,set]=useState<PolicyChange>();
  const assignment=cv?.assignments.find(g=>g.member===draft?.member&&g.scope===draft?.scope);
  const [revision,bump]=useState(0);
  const [templateId,setTemplateId]=useState(cv?.policyId??detail?.row.permission?.id??view.defaultId);
  const [preset,setPreset]=useState('public');
  const template=view.templates.find(t=>t.id===templateId)!;
  const [date,setDate]=useState('');
  const [scope,setScope]=useState('qq:group:*');
  const edit=(change?:PolicyChange)=>{set(change);bump(v=>v+1);};
  const patch=(data:Record<string,unknown>)=>{if(draft) edit({...draft,...data});};
  useDraftGuard(!!draft,'权限变更');
  const behavior=(draft?.behavior??{}) as Record<string,string|number|boolean|null>;
  const behaviorValue=(k:string)=>Object.hasOwn(behavior,k)?behavior[k]:cv?.behavior?.[k];
  const applyBehavior=(k:string,value:unknown)=>patch({behavior:{...behavior,[k]:value}});
  const templateOptions=(filter?:string)=>view.templates.filter(t=>!filter||t.kind===filter||t.kind==='both')
    .map(t=><option value={t.id} key={t.id}>{t.name} · {t.id.slice(-5)}</option>);
  const grant=(g?:NonNullable<typeof cv>['assignments'][number])=>{
    setDate(g?.expires?new Date(g.expires-new Date(g.expires).getTimezoneOffset()*60000).toISOString().slice(0,16):'');
    edit({type:'grant',...target,scope:g?.scope??'conversation',roles:g?.roles??[],deny:g?.deny??[],expires:g?.expires??0,
      blocked:g?.blocked??false,member:g?.member});
  };
  return <section className="panel policy-editor">
    <header className="panel-head"><div><h2 className="panel-title">{input?'管理本会话':'权限模板与机器人准入'}</h2>
      {detail&&<p>{kind==='group'?'群聊':'私聊'} · {detail.row.permission?.note || detail.row.label} · {template.name}</p>}
      <p className="panel-desc">修订 {view.revision} · {input?'单独调整行为、动作与成员。':'按机器人编辑，已迁移的旧权限字段只作历史参考。'}</p></div></header>
    {!draft && <>
      {(!input||cv)&&<ExtraControls view={view} edit={edit}/>}
      {input ? <>
        <div className="cv-controls">
          <button className="btn btn-primary" onClick={()=>edit({type:'conversation',...target})}>行为与准入</button>
          <button className="btn" onClick={()=>edit({type:'conversation',...target,actions:{}})}>仅修改本会话权限</button>
          <button className="btn" onClick={()=>grant()}>授予成员角色</button>
          <button className="btn" onClick={()=>edit({type:'template',copy:templateId,...target,name:template.name+' 副本'})}>复制模板并分配</button>
        </div>
        {cv?.assignments.map(g=><div className="policy-rule" key={g.scope+g.member}>
          <div>{g.label} · {g.scope==='bot'?'机器人级':'本会话'}<small>{g.expires?new Date(g.expires).toLocaleString():'长期有效'}</small></div>
          <div>{g.blocked?'已封禁':g.roles.map(r=>view.roleLabels[r]).join('、')||'单项限制'}</div>
          <div><button className="btn btn-sm" onClick={()=>grant(g)}>修改</button>
            <button className="btn btn-sm" onClick={()=>edit({type:'grant',...target,member:g.member,scope:g.scope,remove:true})}>撤销</button></div>
        </div>)}
      </> : <>
        <div className="cv-controls">
          <label>权限模板<select className="input" value={templateId} onChange={e=>setTemplateId(e.target.value)}>{templateOptions()}</select></label>
          <button className="btn" onClick={()=>edit({type:'template',templateId})}>修改共享模板</button>
          <button className="btn" onClick={()=>edit({type:'template',copy:templateId,name:template.name+' 副本'})}>复制</button>
          <button className="btn" onClick={()=>edit({type:'template',templateId,remove:true})}>删除模板</button>
          <div className="cv-caption">影响 {template.counts.group} 群、{template.counts.c2c} 私聊 · {template.references} 条绑定
            {view.defaultId===templateId?' · 默认模板':''} · {template.compatible?'保留原工具规则':'未知工具默认拒绝'}</div>
        </div>
        <div className="cv-controls">
          <label>从预设新建<select className="input" value={preset} onChange={e=>setPreset(e.target.value)}>
            {Object.entries(view.presets).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
          <button className="btn" onClick={()=>edit({type:'template',preset,name:view.presets[preset]})}>创建模板</button>
          <button className="btn" onClick={()=>edit({type:'bot'})}>机器人准入与上限</button>
          <button className="btn" onClick={()=>edit({type:'binding',scope,policyId:view.bindings.find(b=>b.scope===scope)?.policyId??null})}>通配绑定</button>
        </div>
      </>}
    </>}
    {draft&&<>
      <ExtraForm {...{view,draft,detail,patch}}/>
      {draft.type==='conversation' && (draft.actions ? <Rules {...{view,templateId,draft,patch}} local/> :
        <>
          <div className="cv-controls">
            <label>会话备注<input className="input" maxLength={80} value={String(draft.name??cv?.name??'')} onChange={e=>patch({name:e.target.value})}/></label>
            <label>准入状态<select className="input" value={String(draft.status??cv?.status??'inherit')} onChange={e=>patch({status:e.target.value})}>
              <option value="inherit">沿用机器人</option><option value="approved">批准</option><option value="disabled">停用此会话</option>
            </select></label>
            <label>行为档<select className="input" value={String(draft.profileId===null?'':draft.profileId??(detail?.row.profile?.level===4?detail.row.profile.id:''))}
              onChange={e=>patch({profileId:e.target.value||null})}><option value="">继承行为档</option>
              {profiles.filter(p=>p.botId===view.botId).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
            <label>本会话权限模板<select className="input" value={String(draft.policyId===null?'':draft.policyId??(cv?.exact?templateId:''))}
              onChange={e=>patch({policyId:e.target.value||null})}><option value="">继承权限模板</option>{templateOptions(kind)}</select></label>
          </div>
          <div className="cv-controls">
            <label>自动回复<select className="input" value={String(behaviorValue('reply.enabled')??'')} onChange={e=>applyBehavior('reply.enabled',e.target.value===''?null:e.target.value==='true')}>
              <option value="">继承</option><option value="false">仅暂停自动回复</option><option value="true">开启</option></select></label>
            <label>回复模式<select className="input" value={String(behaviorValue('reply.mode')??'')} onChange={e=>applyBehavior('reply.mode',e.target.value||null)}>
              <option value="">继承</option><option value="mention">仅提及</option><option value="always">每条都回</option>
              <option value="probability">按概率</option><option value="interval">按间隔</option><option value="adaptive">自适应</option></select></label>
            {['reply.probability','reply.intervalMs'].map(k=><label key={k}>{k.endsWith('Ms')?'最小间隔（毫秒）':'回复概率（0 到 1）'}
              <input type="number" className="input" placeholder="留空继承" value={String(behaviorValue(k)??'')} step={k.endsWith('Ms')?1000:0.05}
                onChange={e=>applyBehavior(k,e.target.value===''?null:Number(e.target.value))}/></label>)}
          </div>
          {kind==='group'&&<div className="policy-roles"><label><input type="checkbox" checked={Boolean(draft.pauseDaily??cv?.pauseDaily)}
            onChange={e=>patch({pauseDaily:e.target.checked})}/> 仅暂停本群日报计划</label></div>}
          <p className="panel-note">停用会话会停止新消息记录、回复、待确认绘图与计划。已提交的操作无法撤回。批准不会修改系统白名单。</p>
        </>)}
      {draft.type==='grant'&&draft.remove===true&&assignment&&<p className="cv-warning">
        将撤销 {assignment.label} 在{assignment.scope==='conversation'?'本会话':kind==='group'?'本机器人所有群聊':'本机器人所有私聊'}的授权和限制。
        {assignment.roles.map(r=>view.roleLabels[r]).join('、')}
        {assignment.blocked?' · 将解除这条封禁':''}
        {!!assignment.deny.length&&' · 将移除明确拒绝项 '+assignment.deny.map(a=>view.actions[a]).join('、')}
      </p>}
      {draft.type==='grant'&&!draft.remove&&<>
        <div className="cv-controls">
          {kind==='group'&&<>
            <label>选择成员<select className="input" value={String(draft.member??'')} onChange={e=>patch({member:e.target.value||undefined,sender:undefined})}>
              <option value="">手动输入 OpenID</option>
              {Array.from(new Map([...(cv?.assignments??[]).map(g=>[g.member,g.label] as const),...(detail?.people??[]).map(g=>[g.id,g.label] as const)]))
                .map(([id,label])=><option key={id} value={id}>{label}</option>)}
            </select></label>
            {!draft.member&&<label>授权成员 OpenID<input className="input" autoComplete="off" value={String(draft.sender??'')} onChange={e=>patch({sender:e.target.value.trim()})}/></label>}
          </>}
          <label>作用域<select className="input" value={String(draft.scope)} onChange={e=>patch({scope:e.target.value})}>
            <option value="conversation">仅本会话</option><option value="bot">机器人内全部{kind==='group'?'群聊':'私聊'}</option></select></label>
          <label>到期时间（本地，留空长期）<input className="input" type="datetime-local" value={date}
            onChange={e=>{setDate(e.target.value);patch({expires:e.target.value?new Date(e.target.value).getTime():0});}}/></label>
        </div>
        <div className="policy-roles">
          {Object.keys(view.roles).filter(r=>r!=='legacy'&&(kind==='group'||!['manager','reporter'].includes(r))).map(r=>
            <label key={r}><input type="checkbox" checked={(draft.roles as string[]).includes(r)}
              onChange={()=>patch({roles:toggle(draft.roles as string[],r)})}/> {view.roleLabels[r]}</label>)}
          <label><input type="checkbox" checked={Boolean(draft.blocked)} onChange={e=>patch({blocked:e.target.checked})}/> 封禁此成员</label>
        </div>
        <details><summary>明确拒绝的动作</summary><div className="policy-roles">
          {Object.keys(view.actions).filter(k=>!view.sharedActions.includes(k)&&(kind==='group'||!view.groupOnly.includes(k))).map(k=>
            <label key={k}><input type="checkbox" checked={(draft.deny as string[]).includes(k)} onChange={()=>patch({deny:toggle(draft.deny as string[],k)})}/> {view.actions[k]}</label>)}
        </div></details>
        <p className="panel-note">此操作替换选中范围内该成员的角色与限制。受限成员只保留普通对话和公开查询。角色仍需模板或会话允许。</p>
      </>}
      {draft.type==='binding'&&<div className="cv-controls">
        <label>适用范围<select className="input" value={scope} onChange={e=>{setScope(e.target.value);patch({scope:e.target.value,profileId:undefined,policyId:view.bindings.find(b=>b.scope===e.target.value)?.policyId??null});}}>
          <option value="qq:group:*">全部群聊</option><option value="qq:c2c:*">全部私聊</option><option value="qq:*">QQ 通配</option><option value="*">全局通配</option></select></label>
        <label>行为档<select className="input" value={String(draft.profileId===null?'':draft.profileId??view.behaviorBindings.find(b=>b.scope===scope)?.profileId??'')}
          onChange={e=>patch({profileId:e.target.value||null})}><option value="">继承行为档</option>
          {profiles.filter(p=>p.botId===view.botId).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>绑定模板<select className="input" value={String(draft.policyId??'')} onChange={e=>patch({policyId:e.target.value||null})}>
          <option value="">删除绑定，恢复继承</option>{templateOptions(scope.split(':').length===3?scope.split(':')[1]:'both')}</select></label>
      </div>}
      {draft.type==='bot'&&<>
        <div className="cv-controls">
          {['group','c2c'].map(k=><label key={k}>{k==='group'?'群聊准入':'私聊准入'}
            <select className="input" value={(draft.admission as Record<string,string>)?.[k]??view.admission[k]}
              onChange={e=>patch({admission:{...(draft.admission as object),[k]:e.target.value}})}>
              {Object.entries(modes).map(([key,value])=><option key={key} value={key}>{value}</option>)}</select></label>)}
          <label>默认权限模板<select className="input" value={String(draft.defaultId??view.defaultId)} onChange={e=>patch({defaultId:e.target.value})}>{templateOptions('both')}</select></label>
        </div>
        <details><summary>机器人禁止动作</summary><div className="policy-roles">{Object.keys(view.actions).map(k=>{
          const list=(draft.deny as string[])??view.deny;
          return <label key={k}><input type="checkbox" checked={list.includes(k)} onChange={()=>patch({deny:toggle(list,k)})}/> {view.actions[k]}</label>;
        })}</div></details>
        <details><summary>替换原管理员命令授权 · {view.admin.enabled?view.admin.count+' 人':'全员开放'}</summary>
          <div className="cv-controls"><label>新的完整名单（每行一个 OpenID，空名单禁止）<textarea className="input"
            onChange={e=>patch({admin:{enabled:true,openids:e.target.value.split(/\s+/).filter(Boolean)}})}/></label>
          <button className="btn" onClick={()=>patch({admin:{enabled:true,openids:[]}})}>清空名单</button></div>
          <p className="panel-note">仅替换原管理员命令授权。已单独分配的角色仍有效。</p></details>
      </>}
      {draft.type==='template'&&(draft.remove?<div className="cv-controls"><label>删除「{template.name}」后替换为
        <select className="input" onChange={e=>patch({replacement:e.target.value})}><option value="">无引用时直接删除</option>
          {view.templates.filter(t=>t.id!==template.id).map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label></div>:
        <>
          <div className="cv-controls"><label>模板名称<input className="input" maxLength={80} value={String(draft.name??template.name)}
            onChange={e=>patch({name:e.target.value})}/></label></div>
          {!draft.preset&&<>
            <Rules {...{view,templateId,draft,patch}} local={false}/>
            <details><summary>高级工具与资源限制</summary><div className="cv-controls">
              {Object.entries(template.values).map(([k,v])=>{
                const values=(draft.values as Record<string,unknown>)??{};
                const update=(value:unknown)=>patch({values:{...values,[k]:value}});
                const opts:Record<string,string[]>={'tools.mode':['allow','deny'],'tools.skillsMode':['allow','all'],
                  'workspace.scope':['session','paths','unrestricted'],'vision.avatarScope':['self','group'],'vision.recentScope':['self','peer']};
                return <label key={k}>{k}{Array.isArray(v)?<textarea className="input" defaultValue={v.join('\n')}
                  onChange={e=>update(e.target.value.split('\n').map(s=>s.trim()).filter(Boolean))}/>:
                  typeof v==='object'?<textarea className="input" defaultValue={JSON.stringify(v)} onChange={e=>{
                    try{update(JSON.parse(e.target.value));}catch{update(null);}
                  }}/>:opts[k]?<select className="input" value={String(values[k]??v)} onChange={e=>update(e.target.value)}>
                    {opts[k].map(o=><option key={o}>{o}</option>)}</select>:<input className="input" type="number" defaultValue={v} onChange={e=>update(Number(e.target.value))}/>}</label>;
              })}
            </div></details>
          </>}
        </>)}
      <div className="cv-controls"><button className="btn" onClick={()=>edit()}>放弃草稿</button></div>
      <Review key={revision} view={view} change={draft} onSave={m=>{set(undefined);onSave(m);}}/>
    </>}
  </section>;
}

export function PermissionEditor({bot,input,detail,refresh}:{bot:string;input?:PreviewInput;detail?:ConversationDetail;refresh:()=>void}) {
  const [message,setMessage]=useState('');
  const id=input?.id??(detail?.row.sources.includes('registered')?detail.row.id:undefined);
  const {data,error,reload}=useApi(signal=>api.policyView(bot,id,signal),[bot,id,detail?.revision]);
  if(error) return <ErrorNote error={error} onRetry={reload}/>;
  if(!data||data.mode!=='active'||data.botId!==bot) return null;
  return <>
    {message&&<div className="cv-notes" role="status">{message}</div>}
    <WorkerStatus workers={data.workers} refresh={()=>{if(confirmDiscard('重新核对加载回执'))reload();}}/>
    {(!input || id) && <DataScopePanel key={bot+':'+id+':'+data.revision} bot={bot} id={id}
      onSave={m=>{setMessage(m);reload();refresh();}}/>}
    <Editor key={data.revision} view={data} input={input} detail={detail}
      onSave={m=>{setMessage(m);reload();refresh();}}/>
  </>;
}
