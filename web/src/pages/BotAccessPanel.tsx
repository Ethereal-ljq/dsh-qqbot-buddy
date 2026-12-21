import { useState } from 'react';
import { api, toApiError } from '../api/client';
import type { BotAccessRules, BotChannel, BotAccessRule } from '../api/types';
import { TagsInput } from '../components/SchemaForm';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';
import { useDraftGuard } from '../state/useDraftGuard';
import { currentQuery, navigate } from '../router';
import './bot-access.css';

const channels: BotChannel[] = ['c2c','group'];
const labels = { c2c:'私聊',group:'群聊' };
const summary = (mode:string, count:number) => mode === 'disabled' ? '已拒绝' : mode === 'open' ? '全部放行' : '白名单 ' + count + ' 项';

export function BotAccessPanel({ active, globalDirty, refresh, saved }: { active:boolean; globalDirty:boolean; refresh:number; saved:()=>void }) {
  const { bots,botId,notify } = useApp();
  const [selected,setSelected] = useState(() => currentQuery().get('bot') || botId);
  const [draft,setDraft] = useState<{id:string;revision:string;rules:BotAccessRules} | null>(null);
  const [restart,setRestart] = useState(false);
  const [confirm,setConfirm] = useState<{action:'split'|'save';revision:string}|null>(null);
  const [busy,setBusy] = useState(false);
  const [openText,setOpenText] = useState('');
  const {data,error,loading,reload} = useApi(signal=>active ? api.botAccess(signal) : Promise.resolve(null),[active,refresh,bots.map(b=>b.id).join(',')]);
  useDraftGuard(!!draft,'机器人访问设置');
  if (!bots.length) return null;
  if (error) return <p role="alert">{error.message} <button className="btn btn-sm" onClick={reload}>重试</button></p>;
  if (!data) return <p className="muted">正在读取机器人名单…</p>;
  const bot = bots.find(b=>b.id===(draft?.id || selected)) ?? (!draft ? bots[0] : undefined);
  const entry = data.entries.find(row=>row.botId===bot?.id);
  if (!entry || !bot || (draft && draft.revision!==data.revision) || (confirm && confirm.revision!==data.revision)) return <div role="alert">名单或机器人已变化。
    <button className="btn" onClick={()=>{setDraft(null);setConfirm(null);reload();}}>放弃草稿并刷新</button></div>;
  const rules = draft?.rules ?? {group:entry.group.rule,c2c:entry.c2c.rule};
  const locked = busy || loading || entry.blocked || globalDirty;
  const open = channels.some(k=>rules[k].mode==='inherit' && entry[k].rule.mode!=='inherit' && entry[k].ceiling==='open');
  const update = (kind:BotChannel,patch:Partial<BotAccessRule>) => {
    setOpenText('');
    setDraft({id:bot.id,revision:data.revision,rules:{...rules,[kind]:{...rules[kind],...patch}}});
  };
  const save = async () => {
    if (!confirm || locked) return;
    setBusy(true);
    try {
      const split=confirm?.action==='split';
      const result=await api.saveBotAccess({revision:data.revision,restart,...(split ?
        {action:'split' as const,confirm:'SPLIT'} : {botId:bot.id,rules,confirm:openText.trim()})});
      notify(result.restartFailed?'error':'ok',result.restartFailed?'名单已保存，部分连接未能重启':split?'已按机器人拆分白名单':'已保存「'+bot.name+'」的访问设置');
      setDraft(null);setOpenText('');saved();
    } catch (e) {
      const err = toApiError(e);
      notify('error','保存失败',err.message);
      if (err.code === 'access_changed') reload();
    }
    finally { setBusy(false);setConfirm(null);setRestart(false); }
  };
  const unknown = data.unresolved.group.length + data.unresolved.c2c.length;
  return <section className="panel bot-access">
    <header className="panel-head"><div><h2 className="panel-title">QQ 访问控制</h2>
      <p className="panel-desc">同一个群或用户在不同机器人下的 OpenID 可能不同。请核对机器人后再编辑。</p></div>
      <button className="btn btn-sm" onClick={()=>navigate('/logs?tab=diag&bot='+encodeURIComponent(bot.id))}>访问拦截记录 ↗</button>
    </header>
    <div className="panel-pad">
      <div className="ba-selector"><label htmlFor="access-bot">当前机器人</label>
        <select id="access-bot" className="input" value={bot.id} disabled={busy || !!draft} onChange={e=>{setSelected(e.target.value);setOpenText('');}}>
          {bots.map(b=><option key={b.id} value={b.id}>{b.name} · {b.appId ? '尾号 '+b.appId.slice(-4) : '未绑定'}</option>)}
        </select>
        {data.canSplit && <button className="btn btn-sm" disabled={locked || !!draft} onClick={()=>setConfirm({action:'split',revision:data.revision})}>预览并拆分全部名单</button>}
      </div>
      {entry.blocked && <p className="field-error">请先核对 AppID 是否已绑定、重复或发生变化。</p>}
      {entry.invalid && <p className="field-error">原名单已失效，当前拒绝准入。请重新核对两个渠道。</p>}
      {globalDirty && <p className="field-help">请先保存或放弃下方系统上限的修改。</p>}
      {channels.map(kind=>{
        const info=entry[kind], rule=rules[kind], suggested=info.suggested;
        const preview=rule.mode==='inherit' && info.ceiling==='allowlist';
        return <div className="ba-channel" key={kind+'-'+bot.id}>
          <div className="ba-heading"><strong>{labels[kind]}</strong>
            <span className="muted">{info.restart?'待重启 · ':''}{rule.mode==='inherit' && info.effective==='allowlist' ? '系统上限' : '已保存'} · {summary(info.effective,info.count)}</span>
            <select className="input" aria-label={labels[kind]+'访问策略'} value={rule.mode} disabled={locked} onChange={e=>{
              const mode=e.target.value as BotAccessRule['mode'];
              update(kind,{mode,...(mode==='allowlist' && rule.mode==='inherit' && !rule.allow.length ? {allow:suggested} : {})});
            }}>
              <option value="inherit">跟随系统上限</option><option value="allowlist">独立白名单</option><option value="disabled">全部拒绝</option>
            </select>
          </div>
          {preview && <><p className="field-help">按当前机器人的会话匹配到 {suggested.length} 项，尚未独立限制。切换为独立白名单后可编辑。</p>
            {suggested.map(id=><code className="ba-id" key={id}>{id}</code>)}</>}
          {rule.mode==='allowlist' && <><label className="field-help" htmlFor={'ba-'+kind}>{labels[kind]} OpenID · {rule.allow.length} 项。空名单全部拒绝，仍需通过系统上限。</label>
            <TagsInput id={'ba-'+kind} value={rule.allow} onChange={allow=>update(kind,{allow})} disabled={locked}/>
            {!draft && info.pending>0 && <p className="field-error">其中 {info.pending} 项未通过系统上限。</p>}</>}
          {info.ceiling==='disabled' && <p className="field-help">系统已关闭此渠道。</p>}
          {rule.mode==='inherit' && info.ceiling==='open' && <p className="field-error">此渠道将放行所有来源，仍受会话权限限制。</p>}
        </div>;
      })}
      {unknown>0 && <details className="ba-unknown"><summary>有 {unknown} 项归属不明确，请手动核对</summary>
        {channels.map(k=>data.unresolved[k].map(id=><code className="ba-id" key={k+id}>{labels[k]} · {id}</code>))}</details>}
      {draft && <div className="ba-actions">
        {open && <label>输入 OPEN 确认全部放行<input className="input" value={openText} onChange={e=>setOpenText(e.target.value)}/></label>}
        <button className="btn" disabled={busy} onClick={()=>{setDraft(null);setOpenText('');}}>放弃修改</button>
        <button className="btn btn-primary" disabled={locked || (open && openText.trim()!=='OPEN')} onClick={()=>setConfirm({action:'save',revision:data.revision})}>保存当前机器人</button>
      </div>}
    </div>
    <ConfirmDialog open={!!confirm} busy={busy} tone="primary" title={confirm?.action==='split'?'按机器人拆分白名单？':'保存「'+bot.name+'」的访问设置？'}
      confirmLabel={confirm?.action==='split'?'确认拆分':'确认保存'} onCancel={()=>{setConfirm(null);setRestart(false);}} onConfirm={save}
      message={<div className="ba-review">
        {confirm?.action==='split' && <><p>仅分配系统名单中能唯一匹配已有会话的 OpenID。请核对每台机器人，空名单将拒绝此渠道。</p>
          {data.entries.map(row=><div key={row.botId}><strong>{bots.find(b=>b.id===row.botId)?.name}</strong>
            {channels.map(k=><div key={k}>{labels[k]} · {row[k].ceiling==='disabled'?'已关闭':row[k].suggested.length+' 项'}
              {row[k].suggested.map(id=><code className="ba-id" key={id}>{id}</code>)}</div>)}</div>)}</>}
        <p>收紧立即生效。放宽需重启对应机器人，仍受系统上限和会话权限限制。</p>
        <label><input type="checkbox" checked={restart} onChange={e=>setRestart(e.target.checked)}/> 保存后重启受影响的运行中机器人</label>
      </div>}/>
  </section>;
}
