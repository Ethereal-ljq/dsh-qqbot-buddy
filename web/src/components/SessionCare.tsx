import { useLayoutEffect, useRef, useState } from 'react';
import { request } from '../api/client';
import { fmtDateTime } from '../lib/format';
import { useApi, useAction } from '../state/useApi';
import { ConfirmDialog } from './ConfirmDialog';
import { ErrorNote } from './ErrorNote';

type Session = { id: string; label: string; at: number };
type Route = { provider: string; model: string } | null;
type Operation = 'repair' | 'compact' | 'cancel';
type Ratios = { thresholdPercent: number; retainPercent: number };
type Policy = {
  source: 'buddy' | 'external' | 'unknown'; active: Ratios | null; configured: Ratios | null;
  pending: boolean; override: boolean; budget: { invalid: true } | { threshold: number; retain: number } | null;
};
const issues = {
  damaged: '异常文本', failed: '压缩失败', invalid: '预算冲突', high: '占用高',
  pending: '策略待生效', unknown: '占用未知', unavailable: '检查未完成',
};
type Issue = keyof typeof issues;
const issuePriority: Issue[] = ['damaged', 'failed', 'invalid', 'high', 'unavailable', 'pending', 'unknown'];
const nextStep: Record<Issue, string> = {
  damaged: '查看可修复的历史', failed: '查看压缩失败原因', invalid: '核对压缩预算', high: '查看占用和压缩策略',
  unavailable: '重新检查此会话', pending: '查看策略何时生效', unknown: '核对模型窗口',
};
const priority = (row: Health) => issuePriority.findIndex(issue => row.issues.includes(issue));
type Health = { id: string; issues: Issue[]; estimated?: number | null; window?: number | null; policy?: Policy };
type Review = {
  policy?: Policy;
  id: string; revision: string; busy: boolean; items: number;
  estimated: number | null; window: number | null; route: Route; lastRoute: Route; lastInput: number | null;
  lastCompact: { at: number; failed: boolean; manual: boolean; count: number | null; reason: string | null } | null;
  blocked: number; damaged: number; tools: string[]; canRepair: boolean; canCompact: boolean;
  until: number | null; result: string | null; backup: string | null;
};
const results: Record<string, string> = {
  repaired: '已修复异常文本，原始记录仍保留。', expired: '修复已过期，请重新检查。',
  cancelled: '已取消待执行的修复。', changed: '会话已变化，本次修复未执行。',
  compacted: '已用摘要替代部分历史，原始记录仍保留。', empty: '暂时没有适合压缩的历史。',
  backupFailed: '无法完成会话备份，操作已中止。请检查宿主存储。',
  failed: '操作未正常完成。请核对当前历史和宿主日志，避免重复执行。',
};
const label = (route: Route) => route ? route.provider + ' / ' + route.model : '未知模型';
const number = (n: number | null) => n == null ? '未知' : n.toLocaleString('zh-CN');
const ratios = (r: Ratios) => '触发 ' + r.thresholdPercent + '% · 保留 ' + r.retainPercent + '%';
const active = (p: Policy) => p.active ? ratios(p.active) : p.source === 'external' ? '由其他预设管理' : '当前策略未知';

function PolicyDetails({ policy }: { policy: Policy }) {
  const { budget, configured } = policy;
  return <div className="care-outcome">
    <strong>当前自动压缩策略 · {active(policy)}</strong>
    {policy.pending && configured && <p>下次由 Buddy 恢复时生效 · {ratios(configured)}。无需重置会话。</p>}
    {policy.override && <p>配置档指定了预设，压缩比例由该预设决定。</p>}
    {policy.active && (!budget ? <p>缺少完整的窗口或输出预算，暂时无法估算触发点。</p>
      : 'invalid' in budget ? <p className="field-error">窗口预留不足或保留预算过高，请检查模型窗口、输出上限和保留比例。</p>
      : <p>按最近请求估算，达到 {number(budget.threshold)} Token 时触发，近期原文预算为 {number(budget.retain)} Token。</p>)}
  </div>;
}

function HealthOverview({ url, sessions, disabled, choose }: {
  url: string; sessions: Session[]; disabled: boolean; choose: (id: string) => void;
}) {
  const check = useAction();
  const [rows, setRows] = useState<Health[]>([]);
  const [filter, setFilter] = useState<Issue | ''>('');
  const examined = new Set(rows.map(row => row.id));
  const unchecked = sessions.filter(row => !examined.has(row.id));
  const next = async (reset = false) => {
    const ids = (reset ? sessions : unchecked).slice(0, 10).map(s => s.id);
    if (!ids.length || check.busy) return;
    const result = await check.run(() => request<{ sessions: Health[] }>(url, { method: 'POST', body: { action: 'health', ids } }));
    if (!result) return;
    const byId = new Map(result.sessions.map(row => [row.id, row]));
    const checked = ids.map(id => byId.get(id) ?? { id, issues: ['unavailable'] as Issue[] });
    setRows(previous => reset ? checked : [...previous, ...checked]);
    if (reset) setFilter('');
  };
  const labels = new Map(sessions.map(s => [s.id, s.label]));
  const shown = (filter ? rows.filter(row => row.issues.includes(filter)) : rows).slice().sort((a, b) =>
    (priority(a) < 0 ? issuePriority.length : priority(a)) - (priority(b) < 0 ? issuePriority.length : priority(b)));
  return <div className="care-health">
    <div className="ctx-heading">
      <strong>会话健康 · 已检查 {rows.length} / {sessions.length}</strong>
      <div className="row-actions">
      {unchecked.length > 0 && <button className="btn" disabled={disabled || check.busy} onClick={() => void next()}>
        {check.busy ? '检查中…' : rows.length ? '检查下一批' : '检查会话'}</button>}
      {rows.length > 0 && <button className="btn" disabled={disabled || check.busy} onClick={() => void next(true)}>重新检查总览</button>}
      </div>
    </div>
    {!rows.length && <p>按最近活动顺序，每次最多检查 10 个已加载会话。只读检查不会调用模型。</p>}
    {check.error && <ErrorNote error={check.error} />}
    {rows.length > 0 && <>
      <div className="care-filters" role="group" aria-label="筛选会话状态">
        <button aria-pressed={!filter} onClick={() => setFilter('')}>全部 {rows.length}</button>
        {(Object.keys(issues) as Issue[]).map(issue => {
          const count = rows.filter(row => row.issues.includes(issue)).length;
          return count > 0 && <button key={issue} aria-pressed={filter === issue} onClick={() => setFilter(issue)}>{issues[issue]} {count}</button>;
        })}
      </div>
      <div className="care-list">
        {shown.map(row => <button key={row.id} disabled={disabled} onClick={() => choose(row.id)}>
          <strong>{labels.get(row.id)}</strong>
          <span>{row.window && row.estimated != null ? '约 ' + Math.round(100 * row.estimated / row.window) + '%' : '—'}</span>
          <span>{row.issues.map(key => issues[key]).join(' · ') || '未见异常'}
            {row.policy && <span className="care-ratios">当前策略 · {active(row.policy)}</span>}
            {row.policy?.pending && <span className="care-ratios">Buddy 恢复会话后应用新策略</span>}</span>
          <span className="care-link">{nextStep[issuePriority[priority(row)]] || '查看详情'} ›</span>
        </button>)}
      </div>
      <p>占用高按预计触发点提示，触发点未知时以窗口的 80% 提醒。结果为检查时的快照。重新检查总览会从最近活动的第一批会话开始。</p>
    </>}
  </div>;
}

function SessionReview({ url, target, name, lock, onChanged }: {
  url: string; target: Session; name: string; lock: (busy: boolean) => void; onChanged: () => void;
}) {
  const { data, loading, error, reload } = useApi(signal => request<Review>(url, {
    method: 'POST', body: { action: 'inspect', id: target.id }, signal,
  }), [url, target.id]);
  const operation = useAction();
  const [pending, setPending] = useState<'repair' | 'compact' | null>(null);
  const run = async (action: Operation) => {
    if (!data || operation.busy) return;
    lock(true);
    try {
      await operation.run(() => request(url, { method: 'POST', body: { action, id: data.id, revision: data.revision } }));
      setPending(null);
      reload();
      onChanged();
    } finally { lock(false); }
  };
  if (error) return <ErrorNote error={error} onRetry={reload} />;
  if (loading || !data) return <p role="status">正在核对会话记录…</p>;
  const ratio = data.window && data.estimated != null ? Math.round(100 * data.estimated / data.window) : null;
  const last = data.lastCompact;
  const action = pending === 'repair' ? '安排修复' : '压缩历史';
  return <>
    <div className="care-usage">
      <div>
        <strong>{ratio == null ? '容量占比未知' : '预计占用 ' + ratio + '%'}</strong>
        {ratio != null && <progress aria-label="预计上下文占用" max={100} value={Math.min(100, ratio)} />}
        <p>当前估算 {number(data.estimated)} / {number(data.window)} Token</p>
        <p>按最近请求的模型计算 · {label(data.route)}</p>
      </div>
      <dl>
        <div><dt>最近输入</dt><dd>{number(data.lastInput)} Token（含缓存）</dd></div>
        {label(data.lastRoute) !== label(data.route) && <div><dt>输入来源</dt><dd>{label(data.lastRoute)}</dd></div>}
        <div><dt>可见历史</dt><dd>{number(data.items)} 项</dd></div>
        <div><dt>最近压缩</dt><dd>{last ? <>{fmtDateTime(last.at)} · {last.manual ? '手动' : '自动'}
          {last.failed ? '失败，' + last.reason : '，覆盖 ' + number(last.count) + ' 项'}</> : '暂无记录'}</dd></div>
      </dl>
    </div>
    {data.policy && <PolicyDetails policy={data.policy} />}
    <div className="care-outcome" role="status">
      {data.blocked > 0 ? <p className="field-error">发现 {data.blocked} 项无法安全修复的异常文本，已暂停手动压缩。</p>
        : data.until ? <p>等待下一轮修复 · 有效至 {fmtDateTime(data.until)}。重启或释放会话后需要重新检查。</p>
        : data.damaged > 0 ? <p>发现 {data.damaged} 条历史工具结果含残缺字符（{data.tools.join('、')}）。请先修复，再考虑压缩。</p>
        : <p>未发现残缺字符。</p>}
      {!data.busy && !data.canCompact && !data.blocked && !data.damaged && <p>当前会话未提供 DSH 原生手动压缩命令。</p>}
      {data.busy && <p>会话正在处理任务，请在空闲时重新检查。</p>}
      {data.result && results[data.result] && <p>{results[data.result]}</p>}
      {data.backup && <details><summary>最近一次备份</summary><p>位于 Buddy 数据目录的 backups/sessions/{data.backup}，包含私密对话，请妥善保管。</p></details>}
    </div>
    {operation.error && <ErrorNote error={operation.error} />}
    <div className="row-actions">
      <button className="btn" disabled={operation.busy} onClick={() => { operation.clear(); reload(); }}>重新检查</button>
      {data.until && <button className="btn" disabled={operation.busy} onClick={() => void run('cancel')}>取消修复</button>}
      {data.canRepair && <button className="btn btn-primary" disabled={operation.busy} onClick={() => setPending('repair')}>修复异常文本</button>}
      {data.canCompact && <button className="btn" disabled={operation.busy} onClick={() => setPending('compact')}>手动压缩</button>}
    </div>
    <ConfirmDialog open={pending !== null} title={action} confirmLabel={action} tone="primary" busy={operation.busy}
      message={<><p><strong>{name} · {target.label}</strong></p><p>{pending === 'repair'
        ? '先备份此会话。15 分钟内的下一轮开始时，只替换异常工具结果中的残缺字符。不会主动发送消息或重放工具。'
        : '先备份此会话，再调用 DSH 生成摘要，可能产生模型费用。手动压缩可能覆盖近期对话，摘要可能遗漏细节。原始日志保留，摘要不会发送给 QQ。'}</p>
        <p>备份包含完整会话，保存在 Buddy 数据目录，需自行管理保留时间。</p></>}
      onConfirm={() => pending && void run(pending)} onCancel={() => setPending(null)} />
  </>;
}

export function SessionCare({ botId, name }: { botId: string; name: string }) {
  const url = '/bots/' + encodeURIComponent(botId) + '/context';
  const { data, loading, error, reload } = useApi(signal => request<{ sessions: Session[] }>(url, { signal }), [url]);
  const [selected, select] = useState('');
  const [busy, lock] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [focusTick, focusReview] = useState(0);
  const detail = useRef<HTMLHeadingElement>(null);
  const clearOverview = () => setGeneration(key => key + 1);
  const refresh = () => { clearOverview(); reload(); };
  useLayoutEffect(() => {
    if (focusTick > 0) detail.current?.focus();
  }, [focusTick]);
  const sessions = data?.sessions ?? [];
  const target = sessions.find(row => row.id === selected);
  return <section className="session-care" aria-label="会话维护">
    <div className="ctx-heading">
      <h3 className="subsection-title">会话维护</h3>
      <button className="btn" disabled={busy || loading} onClick={refresh}>刷新列表</button>
    </div>
    {error ? <ErrorNote error={error} onRetry={refresh} /> : loading ? <p>正在读取会话…</p> : !sessions.length ?
      <p>当前机器人没有已加载的会话。这里不会自动启动机器人或打开历史会话。</p> : <>
      <HealthOverview key={generation} url={url} sessions={sessions} disabled={busy} choose={id => {
        select(id);
        focusReview(value => value + 1);
      }} />
      <select id="care-session" className="input" aria-label="选择要检查的会话" disabled={busy} value={target?.id ?? ''} onChange={e => select(e.target.value)}>
        <option value="">按 DSH 会话编号末八位和最近活动时间选择</option>
        {sessions.map(row => <option value={row.id} key={row.id}>{row.label} · {fmtDateTime(row.at)}</option>)}
      </select>
      {target && <div className="care-detail">
        <h4 ref={detail} tabIndex={-1}>会话详情 · {target.label}</h4>
        <SessionReview key={target.id} url={url} target={target} name={name} lock={lock} onChanged={clearOverview} />
      </div>}
    </>}
  </section>;
}
