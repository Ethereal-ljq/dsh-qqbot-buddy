import { useState } from 'react';
import { api } from '../api/client';
import type { DataChoice, DataKind, DataMode, DataResource, DataReview } from '../api/types';
import { ErrorNote } from '../components/ErrorNote';
import { useAction, useApi } from '../state/useApi';
import { useDraftGuard, confirmDiscard } from '../state/useDraftGuard';

type Props = {bot:string;id?:string;onSave:(message:string)=>void};
const modes = {private:'归入单群',pending:'待分配',selected:'指定群只读',public:'全部群聊与私聊只读'};
const checks:Record<string,string> = {
  backup:'已核实完整备份、还原路径和所有进程的版本',drained:'已排空会话、工具、任务及发送队列',
  data:'已逐项核对原归属和变更目标',history:'了解旧会话、摘要和已发送的内容仍会保留',
  switch:'确认整台机器人切换，未分配的旧资料将不可见，不能直接回切',
  directory:'已核对目录共享、额外路径和现有会话的工作区',
  publish:'已审阅原文并同意发布，公开资料对当前和未来获准读取的群聊与私聊可见',
};
const directories = {unknown:'尚未核实',peer:'会话目录',shared:'机器人共享根',other:'与当前会话目录不一致'};
const key = (r:DataResource)=>r.kind+'/'+r.id;

function Content({bot,row}:{bot:string;row:DataResource}) {
  const {data,error,reload}=useApi(signal=>api.dataContent(bot,row,signal),[bot,row.version]);
  if(error) return <ErrorNote error={error} onRetry={reload}/>;
  if(!data) return <p>正在读取…</p>;
  return <div className="data-blocks">{data.map((block,i)=><p key={i}>{block}</p>)}</div>;
}

function DataEditor({bot,id,onSave}:Props) {
  const [kind,setKind]=useState<DataKind>('knowledge');
  const [expanded,setExpanded]=useState<string>();
  const [offset,setOffset]=useState(0);
  const [draft,setDraft]=useState<Record<string,DataChoice>>({});
  const [requireDir,setRequireDir]=useState(false);
  const [review,setReview]=useState<DataReview>();
  const [selected,setSelected]=useState<string[]>([]);
  const action=useAction();
  const {data:v,loading,error,reload}=useApi(signal=>api.dataScope(bot,kind,offset,id,signal),[bot,kind,offset,id]);
  const items=Object.values(draft);
  useDraftGuard(!!items.length || !!review || requireDir,'资料分配');
  if (error) return <ErrorNote error={error} onRetry={reload}/>;
  if (!v || loading) return <p>正在核对资料归属…</p>;
  const shared=v.mode==='shared';
  const change={type:'dataScope',items,requirePeerCwd:v.requirePeerCwd||requireDir};
  const groupTargets=v.targets.filter(t=>t.kind==='group');
  const label=(ref:string)=>v.targets.find(t=>t.id===ref)?.label??'目标已失效';
  function option(row:DataResource,mode:DataMode,targets:string[]=[]) {
    setDraft({...draft,[key(row)]:{kind:row.kind,id:row.id,version:row.version,mode,targets}});
  }
  function current(row:DataResource) {
    const owner=row.owner?label(row.owner):'旧资料';
    const shares=row.mode==='selected'?row.targets.map(label).join('、'):modes[row.mode];
    return owner+(row.mode==='private'?'':' · '+shares);
  }
  const c=v.conversation;
  return <>
    <div className="cv-notes">
      <p><b>{shared?'机器人共享':'严格隔离'}</b> · {shared?'切换后群聊与私聊分别保存资料，未分配的旧资料不再进入 QQ。':'会话只读取自己的资料和经审核共享的内容。发布后需先撤下才能改写。'}</p>
      {c && <>
        <p>本会话可见知识 {c.knowledge??'未知'} 篇、成员 {c.members??'未知'} 人。消息记录{c.recording?'开启':'关闭'}，{c.extraction?'每 '+c.extraction+' 轮尝试提炼':'自动提炼关闭'}。</p>
        <p>当前代次 {c.epoch??'尚未创建'} · 消息 {c.messages} 条 · 群流水 {c.flow} 条 · 摘要 {c.episodes} 条 · 日报 {c.reports} 份。</p>
        <p>已登记工作区{directories[c.directory]}。网关启动时按机器人默认档读取保留期，当前配置为消息 {c.retainDays} 天、群流水 {c.flowDays} 天。知识归档保留 {c.archiveDays} 天。</p>
      </>}
      <p>整台机器人有 {v.pendingKnowledge} 篇旧知识和 {v.pendingMemory} 条无会话公共记忆待核对。旧成员档案 {v.legacyMembers} 条保留在群友库，不复制备注或关系。独立档案 {v.members} 条。</p>
      <p>原会话 {v.sessions} 个，消息 {v.messages} 条，摘要 {v.episodes} 条，日报 {v.reports} 份，其中 {v.unknown} 份送达结果未知。切换不删除历史或重发日报。</p>
      <p>部署设置{v.perPeer?'按会话分目录':'共用机器人目录'}，{v.unverified} 个已登记会话未核实独立目录。额外路径和命令权限仍按模板控制。</p>
    </div>
    <p className="cv-warning">已写入 DSH 的内容仍可能出现在旧上下文中。需要全新上下文时，请先暂停会话、核实独立目录，再由获授权人员执行 /new。旧记录单独保留。</p>
    {c ? <a href={'#/permissions?bot='+encodeURIComponent(bot)}>在机器人权限页管理资料分配 ↗</a> :
    review ? <div className="policy-confirm">
      <h3>{shared?'切换至严格隔离':'确认分配变更'} · 修订 {review.revision}</h3>
      {review.operations.map(({old,mode,targets})=><p key={key(old)}>#{old.id} {old.title} · {current(old)} → {mode==='pending'&&old.owner?'仅所属会话':modes[mode]} {targets.map(label).join('、')}</p>)}
      <p>{change.requirePeerCwd?'独立工作目录无法核实时拒绝会话请求':'沿用部署目录设置'}。未选择的资料保持原归属。</p>
      {review.confirmations.map(k=><label key={k}><input type="checkbox" checked={selected.includes(k)}
        onChange={e=>setSelected(e.target.checked?[...selected,k]:selected.filter(x=>x!==k))}/> {checks[k]}</label>)}
      <div className="cv-controls">
        <button className="btn" disabled={action.busy} onClick={()=>{setReview(undefined);action.clear();}}>返回调整</button>
        <button className="btn btn-primary" disabled={action.busy||selected.length!==review.confirmations.length} onClick={async()=>{
          const result=await action.run(()=>api.applyChange(review,change,selected));
          if(result) { setDraft({});setReview(undefined);setRequireDir(false);
            onSave('资料范围已保存 · 修订 '+result.revision+(result.reloadPending?' · 请核对进程回执':'')); }
        }}>确认资料变更</button>
      </div>
    </div> : <>
      <div className="cv-controls">
        <label>核对资料<select className="input" value={kind} onChange={e=>{setOffset(0);setKind(e.target.value as DataKind);}}>
          <option value="knowledge">知识文档</option><option value="memory">无会话公共记忆</option></select></label>
        <button className="btn" disabled={!offset} onClick={()=>setOffset(offset-30)}>上一页</button>
        <button className="btn" disabled={!v.more} onClick={()=>setOffset(offset+30)}>下一页</button>
      </div>
      {!v.items.length && <p className="panel-note">暂无此类资料。</p>}
      {v.items.map(row=>{
        const pick=draft[key(row)];
        return <div className="policy-rule" key={key(row)}>
          <div>#{row.id} {row.title} {row.archived?'（已归档）':''}<small>{current(row)}</small>
            <button className="btn btn-sm" onClick={()=>setExpanded(expanded===row.version?undefined:row.version)}>
              {expanded===row.version?'收起原文':'核对原文'}</button></div>
          <select aria-label={'资料去向 '+row.id} className="input" value={pick?.mode||''} onChange={e=>{
            if(e.target.value) option(row,e.target.value as DataMode);
            else {const next={...draft};delete next[key(row)];setDraft(next);}
          }}>
            <option value="">保持原归属</option>
            <option value="pending">{row.owner?'仅所属会话':'待分配'}</option>
            {!row.owner&&row.kind==='knowledge'&&<option value="private">归入单群</option>}
            <option value="selected">指定群只读</option><option value="public">公开只读</option>
          </select>
          {pick&&(pick.mode==='private'||pick.mode==='selected')&&<div>
            {groupTargets.filter(t=>t.id!==row.owner).map(t=><label key={t.id}>
              <input type={pick.mode==='private'?'radio':'checkbox'} name={key(row)} checked={pick.targets.includes(t.id)}
                onChange={e=>option(row,pick.mode,pick.mode==='private'?[t.id]:e.target.checked?[...pick.targets,t.id]:pick.targets.filter(x=>x!==t.id))}/> {t.label}
            </label>)}
            {!pick.targets.length&&<small>请选择已登记的群聊</small>}
          </div>}
          {expanded===row.version&&<Content key={row.version} bot={bot} row={row}/>}
        </div>;
      })}
      <p className="panel-note"><label><input type="checkbox" disabled={v.requirePeerCwd||!v.perPeer} checked={change.requirePeerCwd}
        onChange={e=>setRequireDir(e.target.checked)}/> 要求独立工作目录，无法核实时拒绝请求。启用后不能直接取消。</label></p>
      <div className="cv-controls">
        <button className="btn btn-primary" disabled={action.busy||(!shared&&!requireDir&&!items.length)||items.some(i=>['selected','private'].includes(i.mode)&&!i.targets.length)} onClick={async()=>{
          const result=await action.run(()=>api.previewData(v,change));
          if(result){setReview(result);setSelected([]);}
        }}>{shared?'预览严格隔离':'预览资料变更'}（{items.length} 项）</button>
      </div>
    </>}
    {action.error&&<ErrorNote error={action.error} onRetry={()=>{action.clear();setReview(undefined);setDraft({});reload();}}/>}
  </>;
}

export function DataScopePanel(props:Props) {
  const [open,setOpen]=useState(false);
  return <section className="panel data-scope">
    <div className="cv-controls"><button className="btn" aria-expanded={open} onClick={()=>{if(!open||confirmDiscard('收起资料分配'))setOpen(!open);}}>
      {open?'收起':'查看'}数据隔离与旧资料</button></div>
    {open&&<DataEditor {...props}/>}
  </section>;
}
