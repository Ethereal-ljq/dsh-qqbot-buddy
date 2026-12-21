import { useState } from 'react';
import { api } from '../api/client';
import type { PermissionMigration, PolicyWorker } from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ErrorNote } from '../components/ErrorNote';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Status';
import { fmtTimeSmart } from '../lib/format';
import { useApp } from '../state/AppContext';
import { useAction, useApi } from '../state/useApi';

const issues: Record<string, string> = {
  gateway_app: '网关加载的应用与当前应用不同，请核对换绑和重启状态',
  empty_app: '应用标识缺失或格式异常', app_changed: '机器人已换绑应用，旧身份归属待核对，当前批次暂停迁移',
  duplicate_app: '其他机器人使用了相同的应用标识', invalid_settings: '全局、机器人或默认种子设置损坏',
  invalid_profile: '配置档数据损坏', invalid_default: '缺少唯一默认档', invalid_binding: '绑定指向缺失或其他机器人的配置档',
  invalid_scope: '绑定范围或优先级不受支持', invalid_peer: '历史会话标识不受支持', unknown_access: '无法取得启动配置',
};
const stages = { legacy: '未生成候选', stale: '候选已过期', shadow: '已生成比对报告', invalid: '候选校验失败',
  ready:'待切换 · 入站已暂停',active:'新权限已生效',suspended:'权限已暂停' };
const transitions:Record<string,string>={prepare:'暂停并准备切换',activate:'启用新权限',cancel:'取消准备',pause:'暂停权限',resume:'恢复权限',rollback:'回切旧规则'};
const workerStatus:Record<string,string>={incompatible:'版本不匹配',timeout:'回执超时',pending:'等待加载',busy:'等待排空',
  identity:'应用身份待核对',invalid:'加载失败',loaded:'已加载'};
export function WorkerStatus({workers,refresh}:{workers?:PolicyWorker[];refresh:()=>void}) {
  if(!workers?.length) return null;
  return <div className="cv-notes">
    <b>共享库加载回执</b> <button className="btn btn-sm" onClick={refresh}>重新核对</button>
    {workers.map(w=><p key={w.id}>{w.local?'当前进程':'其他进程'} · {w.id} · {w.build} · {workerStatus[w.status]||'未知'} · {fmtTimeSmart(w.at)}</p>)}
    <small>仅显示已登记的进程。切换前仍需核实旧版本进程已全部停写。</small>
  </div>;
}
const checks:Record<string,string>={backup:'已核实升级前完整备份和还原路径',processes:'已核对所有共享数据库的进程版本，无旧版写入',
  drained:'已排空旧队列、工具执行、绘图、日报和投递',scope:'已核对身份、差异、目录和任务范围，接受收紧与共享数据现状'};

function SwitchPanel({view,refresh}:{view:PermissionMigration;refresh:()=>void}) {
  const [next,setNext]=useState('');
  const [selected,setSelected]=useState<string[]>([]);
  const action=useAction();
  const options=view.stage==='shadow'?['prepare']:view.stage==='ready'?['activate','cancel']:
    view.stage==='active'?(view.rollback?['pause','rollback']:['pause']):view.stage==='suspended'?['resume']:[];
  if(!options.length) return null;
  const required=['activate','resume','rollback'].includes(next)?Object.keys(checks):[next];
  return <section className="panel">
    <h2 className="panel-title">单台机器人切换</h2>
    <WorkerStatus workers={view.workers} refresh={refresh}/>
    <p className="panel-desc">准备期间暂停本机 QQ 入站与计划领取。启用后，行为档与权限模板各自绑定。资料范围在「数据隔离与旧资料」中单独管理。后续修改可能使直接回切不可用。</p>
    <p className="panel-note">比对只覆盖原规则的静态配置。启用后，共用会话中的 Web 输入和宿主任务不能借用 QQ 身份。多人合并只做普通对话，群内无法读取仅供指定角色查看的资料。</p>
    {view.valid===false && <p className="cv-warning">来源变化或校验失败。准备期间可取消后重新比对，已切换的机器人请保持暂停并检查数据。</p>}
    {view.stage==='active' && <p><a href={'#/permissions?bot='+view.botId}>管理权限模板与成员 ↗</a></p>}
    {!next?<div className="cv-controls">{options.map(name=><button className="btn" key={name}
      disabled={view.valid===false && !['cancel','pause'].includes(name)}
      onClick={()=>{setSelected([]);setNext(name);}}>{transitions[name]}</button>)}</div>:
    <div className="policy-confirm">
      {required.map(k=><label key={k}><input type="checkbox" checked={selected.includes(k)}
        onChange={e=>setSelected(e.target.checked?[...selected,k]:selected.filter(v=>v!==k))}/> {checks[k]||'确认对当前机器人执行「'+transitions[k]+'」'}</label>)}
      <div className="cv-controls"><button className="btn btn-primary" disabled={action.busy||selected.length!==required.length}
        onClick={async()=>{if(await action.run(()=>api.switchPolicy(view,next,selected))) refresh();}}>确认{transitions[next]}</button>
        <button className="btn" disabled={action.busy} onClick={()=>{action.clear();setNext('');}}>返回</button></div>
      {action.error&&<ErrorNote error={action.error} onRetry={refresh}/>}
    </div>}
  </section>;
}
const modes: Record<string,string> = { allowlist: '白名单', disabled: '停用', open: '开放' };
const gateways: Record<string,string> = { synced: '已同步', restart: '待重启', mismatch: '应用不一致' };
const differences = { expanded: '扩大', unknown: '无法确认', narrowed: '收窄', same: '相同' };
const levels = ['默认档', '全局通配', '平台通配', '类型通配', '精确绑定'];
const kinds = { group: '群聊', c2c: '私聊' };

function Report({ report, name }: { report: NonNullable<PermissionMigration['report']>; name: (id: string) => string }) {
  const { counts, examples, coverage, runtime, admissions, routes } = report;
  return <section className="panel">
    <header className="panel-head"><div>
      <h2 className="panel-title">差异报告</h2>
      <p className="panel-desc">覆盖 {coverage.group} 个群聊、{coverage.c2c} 个私聊、{coverage.future} 个未来会话样例与 {coverage.templates} 份独立模板。</p>
    </div></header>
    <div className="cv-grid">
      {(Object.keys(differences) as Array<keyof typeof differences>).map(key => <div key={key}>
        <span>{differences[key]}</span><strong>{counts[key]} 项</strong>
      </div>)}
    </div>
    {!!(counts.expanded || counts.unknown || counts.narrowed) && <div className="cv-warning" role="alert">
      存在差异，继续使用原规则。各类最多展示 10 条样例。
      {(['expanded','unknown','narrowed'] as const).map(key => examples[key].map((e, i) =>
        <p key={key + i}>{differences[key]} · {e.profileId ? name(e.profileId) : '机器人'} · {e.action} · {e.person} · {e.before} → {e.after}</p>))}
    </div>}
    <div className="cv-notes">
      <p>已知会话按系统保存的准入统计，允许 {admissions.allowed} 个，阻止 {admissions.denied} 个。候选沿用系统准入。</p>
      <p>静态比对涵盖普通成员、名单内管理员（如有）、身份缺失、命令、互动、工具、资源限制和任务。即使系统已拦截，仍核对后续规则。</p>
      <p>执行条件另计，待核验 {runtime.pending} 项，缺少身份等信息 {runtime.unknown} 项，条件不满足 {runtime.unavailable} 项。规则相同不保证能执行。</p>
    </div>
    <div className="cv-rule cv-head"><span>会话</span><span>旧来源</span><span>行为档</span><span>候选模板</span></div>
    {routes.map((r, i) => <div key={i} className="cv-rule">
      <strong>{r.future ? '未来' + kinds[r.kind] : kinds[r.kind] + ' × ' + r.count}</strong>
      <span>{levels[r.level]}</span><span>{name(r.profileId)}</span><span className="mono">{r.policyId?.slice(0,11) || '无法确认'}</span>
    </div>)}
  </section>;
}

export function PermissionMigrationPage({ bot }: { bot: string }) {
  const { bots, profiles } = useApp();
  const current = bots.find(b => b.id === bot)!;
  const name = (id: string) => profiles.find(p => p.botId === bot && p.id === id)?.name || id;
  const { data, error, reload, loading } = useApi(signal => api.permissionMigration(bot, signal), [bot]);
  const action = useAction();
  const [confirm, setConfirm] = useState<'compare' | 'discard' | null>(null);
  const discard = confirm === 'discard';
  const base = '?bot=' + encodeURIComponent(bot);
  const refresh = () => { setConfirm(null); action.clear(); reload(); };
  const submit = async () => {
    if (!data || !confirm) return;
    const result = await action.run(() => api.updateMigration(data, confirm));
    setConfirm(null);
    if (result) refresh();
  };
  const busy = action.busy || loading;
  return <div className="page cv-page">
    <PageHeader title="权限迁移比对" meta={<Badge tone="info">{data ? stages[data.stage] : '加载中'}</Badge>}
      description={current.name + ' · 先核对原规则与候选，确认差异和备份后再逐台切换。'}
      actions={<><a className="btn" href={'#/permissions' + base}>返回权限预览</a>
        <button type="button" className="btn" onClick={refresh} disabled={busy}>刷新</button></>} />
    {action.error && <ErrorNote error={action.error} onRetry={refresh} />}
    {loading ? <p role="status">正在核对来源…</p> : error ? <ErrorNote error={error} onRetry={refresh} /> :
      data && !action.error && <>
      <SwitchPanel key={data.revision} view={data} refresh={refresh}/>
      {data.mode==='legacy' && <>
      <section className="panel">
        <header className="panel-head"><div>
          <h2 className="panel-title">原规则核对</h2>
          <p className="panel-desc">SQLite v{data.schema} · 来源修订 {data.revision} · 兼容规则 v{data.ruleVersion} · {data.enabled ? '机器人已启用' : '机器人已停用'}</p>
        </div></header>
        {data.admin === 'open' && <p className="cv-warning">管理员门控已关闭，所有已准入用户都可执行原管理命令，包括重置会话。</p>}
        {!!data.issues.length && <div className="cv-warning" role="alert">
          <b>暂不能生成候选</b>{data.issues.map(code => <p key={code}>{issues[code] || '来源异常'}</p>)}
          {data.invalidProfiles.map(id => <p key={id}><a href={'#/profiles?profile=' + encodeURIComponent(id)}>
            检查配置档「{name(id)}」 · {id} ↗</a></p>)}
          <a href={'#/bots?detail=' + bot + '&tab=bindings'}>检查机器人及绑定 ↗</a>
        </div>}
        {data.stage === 'stale' && <p role="alert" className="cv-warning">来源已变化，旧报告已隐藏。请重新核对，再生成候选。</p>}
        {data.stage === 'invalid' && <p role="alert" className="cv-warning">候选数据不完整，请重新生成或清除。</p>}
        <div className="cv-grid">
          {(['group','c2c'] as const).map(k => {
            const s = data.system[k];
            return <div key={k}><span>{kinds[k]}准入 · {s.scoped ? '机器人与系统' : s.modeOverride ? '控制台' : '启动配置'}</span>
              <strong>{modes[s.mode] || '未知'}{s.mode === 'allowlist' && ' · ' + s.count + ' 项'}</strong>
              <small>{s.mode === 'allowlist' && (s.scoped ? '独立名单 · ' : s.listOverride ? '控制台名单 · ' : '启动名单 · ')}网关{gateways[s.gateway] || '未上报'}</small></div>;
          })}
          <div><span>管理命令</span><strong>{({ list: '名单 ' + data.adminCount + ' 人', open: '全员开放', empty: '无人可用', unknown: '未知' })[data.admin]}</strong>
            <small>沿用原身份匹配，不分配新角色</small><a href={'#/bots?detail=' + bot + '&tab=admin'}>核对管理员 ↗</a></div>
          <div><span>最近数据库备份</span><strong>{data.backupAt ? fmtTimeSmart(data.backupAt) : '未发现备份'}</strong>
            <small>仅检查文件时间，升级前的完整备份需另行核实</small><a href="#/system">系统设置 ↗</a></div>
        </div>
        <div className="cv-notes">
          <p>已知会话 {data.peers} 个，含日报历史。原会话映射 {data.data.sessions} 条。拦截记录和全局名单不自动登记。</p>
          <p>{data.data.mode==='strict'?'已按会话隔离':'仍按机器人共享'}，知识文档 {data.data.documents} 份、群友资料 {data.data.members} 条、无会话来源的记忆 {data.data.publicMemories} 条。切换权限不会改变资料归属。</p>
          <p>新建默认种子含 {data.seedFields.length} 个权限字段，仅用于新建和显式应用。</p>
        </div>
        <div className="cv-controls">
          {data.stage !== 'shadow' && <button type="button" className="btn btn-primary" disabled={busy || !!data.issues.length}
            onClick={() => setConfirm('compare')}>{data.batch ? '重新生成候选' : '生成候选并比对'}</button>}
          {data.batch && <><button type="button" className="btn" disabled={busy} onClick={() => setConfirm('discard')}>清除候选</button>
            <span className="cv-caption">批次 {data.batch.slice(0,8)} · {fmtTimeSmart(data.createdAt || 0)} · 未生效</span></>}
        </div>
      </section>
      {data.report && <Report report={data.report} name={name} />}
      <section className="panel">
        <header className="panel-head"><div><h2 className="panel-title">配置档与权限模板</h2>
          <p className="panel-desc">每档独立生成一份候选。未绑定档也保留，同名配置档不会合并。工具装配、模型和业务开关仍由原档管理。</p>
        </div></header>
        {data.profiles.map(p => <div className="cv-rule" key={p.profileId}>
          <div><strong>{name(p.profileId)}</strong>{p.fallback && ' · 默认'}<small>{p.bindings} 条绑定 · {p.explicit.length} 个显式字段</small>
            <a href={'#/profiles?profile=' + encodeURIComponent(p.profileId)}>查看原档 ↗</a></div>
          <div>{p.mode === 'deny' ? '黑名单' : p.allow ? '显式白名单' : '基础工具与能力'}
            <small>放行 {p.allow} · 屏蔽 {p.deny}</small>{p.mode === 'deny' && <small>未来工具可能纳入</small>}
            {!!p.external && <small>有 {p.external} 个工具待核实装载</small>}</div>
          <div>图片回看 {p.minutes ? p.minutes + ' 分钟' : '关闭'}<small>定时日报{p.daily ? '开启' : '关闭'}</small></div>
          <div>{p.policyId ? '候选 ' + p.policyId.slice(0,11) : '待生成'}<small>{p.workspace === 'unrestricted' ? '不限路径' : p.workspace === 'paths' ? '额外路径 ' + p.paths : '限工作区'} · 转发目标 {p.targets}</small>
            {!!(p.paths || p.targets) && <small>路径及目标需逐项核验</small>}</div>
        </div>)}
      </section>
      <ConfirmDialog open={!!confirm} title={discard ? '清除本机候选？' : '生成兼容候选？'} busy={action.busy}
        tone={discard ? 'danger' : 'primary'} confirmLabel={discard ? '确认清除' : '确认比对'}
        message={current.name + (discard ? ' 的本批候选、会话清单和报告将被清除。原配置与历史不变。' :
          ' 将按当前来源保存候选模板、绑定、旧管理员名单和会话标识，替换此前的比对结果。不会切换权限、调用模型或发送消息。')}
        onCancel={() => setConfirm(null)} onConfirm={submit} />
    </>}
    {data.stage==='ready' && data.report && <Report report={data.report} name={name}/>}
    </>}
  </div>;
}
