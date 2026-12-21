import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { ConversationDetail, ConversationKind, ConversationRow, PermissionDecision, PreviewInput } from '../api/types';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Status';
import { fmtTimeSmart } from '../lib/format';
import { confirmDiscard, navigate, useRouteQuery } from '../router';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';
import { PermissionMigrationPage } from './PermissionMigrationPage';
import { PermissionEditor } from './PermissionEditor';
import './conversations.css';

const kinds = { group: '群聊', c2c: '私聊', blocked: '最近被拦' };
const loading: Record<string, string> = { synced: '已同步', restart: '待重启', mismatch: '应用已换绑',
  offline: '离线', error: '启动失败', unknown: '未上报' };
const replies: Record<string,string> = { paused: '已暂停', adaptive: '自适应', mention: '仅提及', always: '每条都回',
  interval: '按间隔', probability: '按概率' };
const sources: Record<string,string> = { botAccess: '机器人与系统共同限制', database: '控制台', startup: '启动配置', session: '会话记录', binding: '精确绑定',
  messages: '对话流水', flow_messages: '群流水', blocked: '拦截记录', simulation: '手动模拟',registered:'已登记',policy:'权限绑定' };
const issues: Record<string,string> = { invalid_settings: '全局或机器人配置损坏', duplicate_app: '多个机器人共用此 AppID',
  policy_unavailable:'新权限暂停或校验失败，请查看权限迁移页',
  invalid_scope: '存在无法识别的绑定范围', invalid_binding: '命中档不存在或归属异常', invalid_default: '缺少唯一默认档',
  invalid_profile: '配置档数据异常', app_changed: '当前应用与网关加载的应用不一致',
  identity_review: '机器人更换了 AppID，旧身份待核对，已暂停 QQ 入站。建议为新应用单独创建机器人' };
const accessModes: Record<string,string> = { open: '开放', disabled: '停用', allowlist: '白名单' };
const labels = { allowed: '允许', denied: '拒绝', unknown: '无法确认', unavailable: '条件未满足', pending: '待核验' };
const levels = ['机器人默认', '全局通配 *', '平台通配 qq:*', '类型通配', '精确绑定'];
const onOff = (v: boolean) => v ? '开启' : '关闭';
const profileSource = (r: ConversationRow) => r.profile?.level === 3 ? '全部' + kinds[r.kind] : levels[r.profile?.level ?? -1] || '来源异常';
const accessLabel = (v: boolean | null) => v === null ? '无法确认' : v ? '允许' : '阻止';
const limit = 20;

function Admission({ row }: { row: ConversationRow }) {
  const yes = row.issue ? null : row.access.allowed;
  const state=row.permission?.admission;
  if(row.enabled&&yes&&state&&state!=='allowed') return <div><Badge tone="warn">{state==='pending'?'待批准':state==='stopped'?'会话已停用':'此类会话已停用'}</Badge>
    <small>网关 · {loading[row.access.gateway] || '未知'}</small></div>;
  return <div><Badge tone={!row.enabled ? 'idle' : yes === null ? 'warn' : yes ? 'ok' : 'danger'}>
    {!row.enabled ? '机器人停用' : yes === null ? '无法确认' : yes ? '系统允许' : '系统阻止'}
  </Badge><small>网关 · {loading[row.access.gateway] || '未知'}</small></div>;
}

function Result({ value }: { value: PermissionDecision }) {
  const tones = { allowed: 'ok', denied: 'danger', unknown: 'idle', unavailable: 'warn', pending: 'info' } as const;
  return <Badge tone={tones[value.status]}>{labels[value.status]}</Badge>;
}

function Inspector({ data, tool }: { data: ConversationDetail; tool?: string }) {
  const { row, info, rules } = data;
  const { access, profile } = row;
  const [section, setSection] = useState(tool ? 'tools' : 'commands');
  const [filter, setFilter] = useState(tool || '');
  const filtered = rules.filter(rule => Boolean(rule.tier) === (section === 'tools')
    && (rule.name + rule.reason).toLowerCase().includes(filter.trim().toLowerCase()));
  const profilePath = '#/profiles?profile=' + encodeURIComponent(profile?.id ?? '');
  const adminPath = '#/bots?detail=' + encodeURIComponent(data.botId) + '&tab=admin';
  const saved = accessModes[access.mode || ''] || '未知';
  const loaded = accessModes[access.loadedMode || ''] || '未知';
  return <>
    <section className="panel">
      <header className="panel-head">
        <div><h2 className="panel-title">{kinds[row.kind]} · {row.label} {data.simulated && <Badge tone="info">模拟</Badge>}</h2>
          <p className="panel-desc">{row.sources.map(s => sources[s]).join(' / ')} · 最近活跃 {row.lastAt ? fmtTimeSmart(row.lastAt) : '暂无记录'}</p>
        </div><div className="panel-tools"><Admission row={row} /></div>
      </header>
      <div className="cv-grid">
        <div><span>系统保存</span><strong>{saved} · {accessLabel(access.allowed)}</strong>
          <small>模式取自{sources[access.modeSource] || '未知来源'}{access.mode === 'allowlist' && '，名单取自' + (sources[access.listSource] || '未知来源')}</small>
          <a href="#/system">系统设置 ↗</a></div>
        <div><span>网关已加载</span><strong>{loaded} · {accessLabel(access.loaded)}</strong>
          <small>{access.startedAt ? '启动于 ' + fmtTimeSmart(access.startedAt) : '没有可核验的启动快照'}</small>
          <a href={'#/bots?detail=' + data.botId}>机器人详情 ↗</a></div>
        <div><span>{row.permission?'行为档':'行为与工具规则'}</span><strong>{profile?.name || '无法确认'}</strong><small>{profileSource(row)}</small>
          {profile && <a href={profilePath}>查看配置档 ↗</a>}</div>
        {row.permission?<div><span>权限模板</span><strong>{row.permission.name}</strong>
          <small>{row.permission.scope==='exact'?'本会话精确绑定':row.permission.scope==='default'?'默认模板':row.permission.scope}</small>
          <a href={'#/permissions?bot='+data.botId}>管理模板 ↗</a></div>:<div><span>管理命令</span><strong>{!info ? '无法确认' : { open: '全员开放', list: '管理员名单', empty: '名单为空' }[info.admin]}</strong>
          <small>机器人级 · 各配置档共用</small><a href={adminPath}>权限与会话 ↗</a></div>}
      </div>
      {row.issue && <p role="alert" className="cv-warning">无法确认权限 · {issues[row.issue] || '来源异常'}。请核对配置后再查询。</p>}
      {access.gateway === 'restart' && <p className="cv-warning">准入规则已变更。系统保存和网关加载的规则都允许时才能接收消息。收紧立即生效，新增放行需重启机器人加载。</p>}
      {info?.admin === 'open' && <p className="cv-warning">管理员门控已关闭。所有已准入成员均可执行原管理命令，包括重置会话。</p>}
      {info && <div className="cv-notes">
        <p><b>对话</b>自动回复{replies[row.reply] || '未知'} · 对话记录{onOff(info.recording)}
          {row.kind === 'group' && ' · 群流水' + onOff(info.flow)}</p>
        <p><b>资料</b>{info.dataMode==='strict'?'按会话隔离，允许读取已分配资源':'知识库和群友资料按机器人共享'} · 工作区配置{info.perPeer === null ? '未知' : info.perPeer ? '按会话分目录' : '共用目录'}
          {' · '}{({ session: '限会话目录', paths: '含额外目录', unrestricted: '路径不限' } as Record<string,string>)[info.workspace]}</p>
        <p><b>图片</b>{info.recentMinutes === 0 ? '回看已关闭' : (info.recentScope === 'peer' ? '同会话' : '本人') + '可回看 ' + info.recentMinutes + ' 分钟'}
          {info.avatarScope && ' · 头像查看范围为' + (info.avatarScope === 'group' ? '同群已发言成员' : '本人')}</p>
        {info.daily && <p><b>日报</b>{!info.daily.enabled ? '计划已关闭' : !info.daily.applies ? '不在计划范围' :
          '计划 ' + info.daily.time + (info.daily.delivery === 'off' ? ' 仅生成' : ' 主动投递') + '，执行还受活跃条件限制'}
          {' · 关系评估' + onOff(info.daily.relation)} <a href="#/tasks">查看计划 ↗</a></p>}
      </div>}
    </section>
    {info && <section className="panel">
      <header className="panel-head"><div>
        <h2 className="panel-title">权限预览</h2>
        <p className="panel-desc">两列按同一份会话规则核对，分别代入系统与网关准入。允许仅表示通过配置检查。</p>
      </div></header>
      <div className="cv-controls">
        {['commands', 'tools'].map((id, i) => <button key={id} type="button" className="btn btn-sm"
          aria-pressed={section === id} onClick={() => { setSection(id); setFilter(''); }}>{i ? '工具' : '命令与互动'}</button>)}
        <input className="input" type="search" value={filter} onChange={e => setFilter(e.target.value)} aria-label="筛选动作" placeholder="筛选动作或原因" />
      </div>
      {section === 'tools' && <p className="panel-note">{info.toolMode === 'deny' ? '黑名单模式，未分类的新工具可能被纳入' :
        info.explicit ? '显式白名单模式' : '空白名单，按基础工具与能力开关判断'}。装配档位不授予权限。多人合并消息仅支持普通对话，工具操作需单独发起。</p>}
      <div className="cv-rows">
        <div className="cv-rule cv-head"><span>动作 / 来源</span><span>系统保存</span><span>网关加载</span><span>判断依据</span></div>
        {filtered.map(rule => {
          const reason = (decision: PermissionDecision) => ({ bot_disabled: '机器人已停用', access_unknown: '准入无法确认',
            access_denied: '准入已阻止' } as Record<string,string>)[decision.code];
          const s = reason(rule.saved), l = reason(rule.loaded);
          return <div key={rule.name} className="cv-rule">
            <div><strong className="mono">{rule.name}</strong>
              <small>{rule.source === 'profile' ? row.permission?.name??profile?.name : rule.source === 'bot' ? '机器人门控' :
                rule.source==='conversation'?'会话覆盖':rule.source==='template'?row.permission?.name:rule.source==='public'?'公开命令':'身份与角色'}
                {rule.tier && ' · ' + ({ active: '常驻', passive: '按需', cold: '冷备' })[rule.tier]}</small></div>
            <div><span className="cv-mobile">系统保存 </span><Result value={rule.saved} /></div>
            <div><span className="cv-mobile">网关加载 </span><Result value={rule.loaded} /></div>
            <div>{s && l && s === l ? s : [s && '系统' + s, l && '网关' + l, (!s || !l) && rule.reason].filter(Boolean).join(' · ')}
              <small>{s && l ? '后续规则未生效' : rule.code}</small></div>
          </div>;
        })}
        {!filtered.length && <EmptyState compact title="没有匹配的动作" description="可在上方输入完整工具名进行预览。" />}
      </div>
      <footer className="panel-note">配置版本 {data.revision.slice(0, 10)} · 本次未执行命令、调用模型或发送消息</footer>
    </section>}
  </>;
}

function Preview({ input, back, revision }: { input: PreviewInput; back: () => void; revision: number }) {
  const [selection, setSelection] = useState<PreviewInput>(input);
  const { data: result, error, reload, loading: busy } = useApi(async signal => ({
    selection, revision, data: await api.permissionPreview(selection, signal),
  }), [selection, revision]);
  const data = result?.data;
  const [member, setMember] = useState('');
  const [senderId, setSender] = useState('');
  const [tool, setTool] = useState('');
  const dirty = selection.member !== (member || undefined) || selection.senderId !== (senderId.trim() || undefined)
    || selection.tool !== (tool.trim() || undefined);
  if (error) return error.status === 404 ? <EmptyState title="会话已失效或不存在" description="临时标识随服务重启或应用换绑失效。"
    action={<button className="btn" onClick={back}>重新选择</button>} /> : <ErrorNote error={error} onRetry={reload} />;
  if (!data) return <p role="status">正在核对会话来源…</p>;
  return <>
    <form className="panel cv-controls" onSubmit={e => {
      e.preventDefault();
      setSelection({ ...input, member: member || undefined, senderId: senderId.trim() || undefined, tool: tool.trim() || undefined });
    }}>
      {data.row.kind === 'group' && <>
        {!!data.people.length && <label>最近发言人<select className="input" value={member}
          onChange={e => { setMember(e.target.value); setSender(''); }}>
          <option value="">未指定成员</option>
          {data.people.map(p => <option key={p.id} value={p.id}>{p.label} · {p.id.slice(0, 4)}</option>)}
        </select></label>}
        <label>模拟成员<input className="input" autoComplete="off" value={senderId} maxLength={128} pattern="[A-Za-z0-9_\-]+" title="请输入群成员 OpenID"
          onChange={e => { setSender(e.target.value); setMember(''); }} placeholder="群成员 OpenID" /></label>
      </>}
      <label>额外工具<input className="input" placeholder="可选，输入工具名" maxLength={128} pattern="[a-zA-Z0-9_.:\-]+" value={tool} onChange={e => setTool(e.target.value)} /></label>
      <button className="btn btn-primary" disabled={busy}>核对权限</button>
      <div className="cv-caption" role="status">{busy ? '正在核对…' :
        dirty
          ? '条件已变化，点击核对权限更新结果' : data.row.kind === 'c2c' ? '按私聊对方核对' : selection.member ? '按选中发言人核对 · 最近 50 人，非完整名单'
          : selection.senderId ? '按模拟成员核对' : '未指定成员 · 管理员名单匹配需提供身份'}</div>
    </form>
    {data.row.permission&&<PermissionEditor bot={input.bot} input={input} detail={data} refresh={reload}/>}
    {!busy && !dirty && result?.selection === selection && result.revision === revision && <Inspector data={data} tool={selection.tool} />}
  </>;
}

function Workspace({ bot, permissions, query }: { bot: string; permissions: boolean; query: URLSearchParams }) {
  const { profiles, bots } = useApp();
  const current = bots.find(b => b.id === bot)!;
  const id = query.get('detail') || '';
  const kind: ConversationKind = query.get('kind') === 'blocked' ? 'blocked' : query.get('kind') === 'c2c' ? 'c2c' : 'group';
  const base = (permissions ? '/permissions' : '/conversations') + '?bot=' + encodeURIComponent(bot);
  const profile = query.get('profile') || '';
  const access = query.get('access') || '';
  const listPath = (tab: ConversationKind, target = profile, admission = access) => base + '&kind=' + tab
    + (target ? '&profile=' + encodeURIComponent(target) : '') + (admission ? '&access=' + encodeURIComponent(admission) : '');
  const path = listPath(kind);
  const [simulation, setSimulation] = useState('');
  const [scope, setScope] = useState('group');
  const [identifier, setIdentifier] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [revision, refresh] = useState(0);
  const viewing = Boolean(id || simulation);
  const last = useRef('');
  const title = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (viewing) { title.current?.focus(); return; }
    if (last.current && document.getElementById(last.current)) {
      document.getElementById(last.current)?.focus();
      last.current = '';
    }
  }, [viewing, id]);
  useEffect(() => { setOffset(0); }, [kind, profile, access]);
  const { data, loading: busy, error, reload } = useApi(signal =>
    api.conversations({ bot, kind, offset, limit, q, access, profile }, signal), [bot, kind, offset, q, access, profile, revision]);
  function back() {
    if (simulation && !confirmDiscard('返回列表')) return;
    setSimulation('');
    navigate(path);
  }
  const detailInput = simulation ? { bot, peer: simulation } : { bot, id };
  return <div className="page cv-page">
    <div ref={title} tabIndex={-1}>
      <PageHeader title={viewing ? '会话详情' : permissions ? '权限与角色' : '群聊与私聊'}
        description={current.name + ' · ' + (permissions ? '核对会话规则。完成迁移后可独立管理权限模板和成员角色。' :
          '核对已知会话的准入、配置档和成员权限。')}
        actions={<>{viewing ? <button type="button" className="btn" onClick={back}>返回列表</button>
          : <a className="btn" href={'#/' + (permissions ? 'conversations' : 'permissions') + '?bot=' + bot}>{permissions ? '群聊与私聊' : '模拟权限'}</a>}
          {permissions && !viewing && <a className="btn btn-primary" href={'#' + base + '&tab=migration'}>迁移比对</a>}
          <button type="button" className="btn" onClick={() => {if(confirmDiscard('刷新权限'))refresh(v => v + 1);}}>刷新</button></>} />
    </div>
    {viewing ? <Preview key={simulation || id} input={detailInput} back={back} revision={revision} /> : <>
      {permissions && <PermissionEditor bot={bot} refresh={()=>refresh(v=>v+1)}/>}
      {permissions && <form className="panel cv-controls" onSubmit={e => {
        e.preventDefault(); if(confirmDiscard('模拟会话'))setSimulation(scope + ':' + identifier.trim());
      }}>
        <label>模拟场景<select className="input" value={scope} onChange={e => setScope(e.target.value)}>
          <option value="group">群聊</option><option value="c2c">私聊</option></select></label>
        <label>{scope === 'group' ? '群 OpenID' : '私聊用户 OpenID'}<input className="input" required maxLength={128} pattern="[A-Za-z0-9_\-]+"
          autoComplete="off" value={identifier} onChange={e => setIdentifier(e.target.value)} placeholder="可模拟未接入的会话" /></label>
        <button className="btn btn-primary">模拟会话</button>
        <div className="cv-caption">只比对当前配置，不会登记会话。群 OpenID 与 QQ 群号不同。</div>
      </form>}
      <section className="panel">
        <div className="cv-controls">{(Object.keys(kinds) as ConversationKind[]).map(k =>
          <button className="btn btn-sm" key={k} aria-pressed={kind === k} onClick={() => navigate(listPath(k))}>
            {kinds[k]} {data?.counts[k] ?? '–'}</button>)}</div>
        <form className="cv-controls" onSubmit={e => { e.preventDefault(); setOffset(0); setQ(search.trim()); }}>
          <input className="input" aria-label="搜索会话" type="search" placeholder="搜索标识或配置档" value={search}
            maxLength={150} onChange={e => { setSearch(e.target.value); if (!e.target.value) { setQ(''); setOffset(0); } }} />
          <select className="input" aria-label="系统准入" value={access} onChange={e => navigate(listPath(kind, profile, e.target.value))}>
            <option value="">全部准入</option><option value="allowed">系统允许</option><option value="denied">系统阻止</option><option value="unknown">无法确认</option>
          </select>
          <select className="input" aria-label="配置档筛选" value={profile} onChange={e => navigate(listPath(kind, e.target.value))}>
            {profile && !profiles.some(p => p.botId === bot && p.id === profile) && <option disabled value={profile}>配置档已失效</option>}
            <option value="">全部配置档</option>{profiles.filter(p => p.botId === bot).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button className="btn">搜索</button>
        </form>
        {kind === 'blocked' && <p className="panel-note">仅显示本次运行的拦截记录，服务重启后清空。当前准入可能已变化。</p>}
        {busy ? <p className="panel-body" role="status">正在读取会话…</p> : error ? <ErrorNote error={error} onRetry={reload} /> :
          data && <>
            {data.items.length ? <div className="cv-rows">
              <div className="cv-row cv-head"><span>会话</span><span>准入 / 加载</span><span>配置档 / 工具来源</span><span>自动回复</span>
                <span>{kind === 'blocked' ? '拦截时间' : '最近活跃'}</span><span>操作</span></div>
              {data.items.map(row => {
                const at = kind === 'blocked' ? row.blockedAt : row.lastAt;
                return <div className="cv-row" key={row.id}>
                  <div><strong>{kinds[row.kind]} · {row.permission?.note||row.label}</strong><small>{row.sources.map(s => sources[s]).join(' / ')}</small></div>
                  <Admission row={row} />
                  <div>{row.profile?.name || '无法确认'}<small>{row.issue ? '需核对来源' : profileSource(row)}</small></div>
                  <span><span className="cv-mobile">回复 · </span>{replies[row.reply] || '未知'}</span>
                  <span>{at ? fmtTimeSmart(at) : '暂无记录'}</span>
                  <a className="btn btn-sm" id={'cv-' + row.id} onClick={() => { last.current = 'cv-' + row.id; }}
                    href={'#' + path + '&detail=' + row.id}>查看</a>
                </div>;
              })}
            </div> : <EmptyState title="没有匹配的会话" description="会话来自历史记录和精确绑定。未接入的会话可在权限与角色中模拟。" />}
            <footer className="panel-foot cv-pages"><span>共 {data.total} 条 · 第 {1 + offset / limit} 页</span>
              <button className="btn btn-sm" disabled={!offset} onClick={() => setOffset(offset - limit)}>上一页</button>
              <button className="btn btn-sm" disabled={offset + limit >= data.total} onClick={() => setOffset(offset + limit)}>下一页</button>
            </footer>
          </>}
      </section>
    </>}
  </div>;
}

export function ConversationsPage({ permissions = false }: { permissions?: boolean }) {
  const { botId, bots, state } = useApp();
  const query = useRouteQuery();
  const bot = query.get('bot') || botId;
  if (!state) return <p className="page">正在读取机器人…</p>;
  if (!bots.some(b => b.id === bot)) return <div className="page"><EmptyState title={bots.length ? '请选择有效的机器人' : '尚未接入机器人'}
    action={<a className="btn" href="#/bots?setup=1">接入机器人</a>} /></div>;
  if (permissions && query.get('tab') === 'migration') return <PermissionMigrationPage key={bot} bot={bot} />;
  return <Workspace key={bot + String(permissions)} bot={bot} permissions={permissions} query={query} />;
}
