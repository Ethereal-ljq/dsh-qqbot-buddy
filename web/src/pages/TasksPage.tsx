import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { currentQuery } from '../router';
import { useDraftGuard } from '../state/useDraftGuard';
import { api, request } from '../api/client';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Status';
import { useApp } from '../state/AppContext';
import { useAction, useApi } from '../state/useApi';

type DailyPlan = {
  profileId: string; updatedAt?: number; name: string; enabled: boolean; time: string; nextAt: number | null;
  delivery: 'off' | 'proactive'; catchUp: boolean; minMessages: number; template: string;
  latest?: { at: number; outcome: string; trigger: string };
  scopeCount: number; matches: number | null;
};
type Plans = {
  hostSchedule?: { available: boolean; webUrl: string };
  botId: string; botEnabled: boolean; schedulerRunning: boolean; timezone: string; items: DailyPlan[];
};

const resultLabels: Record<string, string> = {
  interrupted: '执行中断', delivered: '已投递', generated: '仅生成', skipped: '已跳过', error: '执行失败',
  'delivery-unknown': '送达待核对', 'delivery-failed': '投递失败', 'permission-denied': '无主动消息权限',
};

type PendingReport = { id: number; peer: string; day: string; updatedAt: number };
type Decision = 'received' | 'missing';

function PendingReports({ botId, name, revision }: { botId: string; name: string; revision: number }) {
  const { data, loading, reload, error } = useApi(signal =>
    request<{ botId: string; items: PendingReport[] }>('/reports/pending', { signal, query: { bot: botId } }), [botId, revision]);
  const [selected, select] = useState<{ row: PendingReport; decision: Decision } | null>(null);
  const [notice, setNotice] = useState('');
  const action = useAction();
  const rows = data?.botId === botId ? data.items : [];
  async function submit() {
    if (!selected || action.busy) return;
    const { row, decision } = selected;
    const result = await action.run(() => request<{ ok: boolean }>('/reports/review', {
      method: 'POST', query: { bot: botId }, body: { ...row, decision },
    }));
    select(null);
    setNotice(result?.ok ? row.day + ' · ' + row.peer + (decision === 'received' ? ' 已确认收到。' : ' 已确认未收到。') + '未发送消息。' : '');
    reload();
  }
  if (error?.unimplemented) return null;
  if (!rows.length && !notice && !action.error && !error) return null;
  return <section className="panel">
    <header className="panel-head">
      <div>
        <h2 className="panel-title">日报送达核对</h2>
        <p className="panel-desc">请查看群消息再确认。两种结果都不会补发。每次最多显示 50 条。</p>
      </div>
      <button className="btn btn-sm" type="button" disabled={loading || action.busy}
        onClick={() => { action.clear(); setNotice(''); reload(); }}>刷新待核对项</button>
    </header>
    <div className="panel-body">
      {notice && <p role="status" style={{ overflowWrap: 'anywhere' }}>{notice}</p>}
      {action.error && <ErrorNote error={action.error} />}
      {error ? <ErrorNote error={error} onRetry={reload} /> : rows.map(row =>
        <article className="daily-plan" key={row.id}>
          <div className="daily-plan-head">
            <div><h3>{row.day}</h3>{row.peer}</div>
            <div className="daily-plan-foot">
              <button type="button" className="btn btn-sm" disabled={loading || action.busy}
                onClick={() => select({ row, decision: 'missing' })}>未收到</button>
              <button type="button" className="btn btn-sm btn-primary" disabled={loading || action.busy}
                onClick={() => select({ row, decision: 'received' })}>已收到</button>
            </div>
          </div>
        </article>)}
    </div>
    <ConfirmDialog open={!!selected} title={selected?.decision === 'received' ? '确认群内已收到日报？' : '确认群内未收到日报？'}
      message={<div style={{ overflowWrap: 'anywhere' }}>{name} · {selected?.row.day} · {selected?.row.peer}
        <p>只记录核对结果，系统不会自动补发。{selected?.decision === 'missing' && '如需重新生成并发送，请由群管理员单独执行 /daily 加日期。'}</p></div>}
      tone="primary" busy={action.busy} confirmLabel="保存核对结果" onConfirm={submit} onCancel={() => select(null)} />
  </section>;
}

function DailyPlans({ botId, onRefresh }: { botId: string; onRefresh: () => void }) {
  const { data, error, reload, loading } = useApi(signal =>
    request<Plans>('/reports/plans', { signal, query: { bot: botId } }), [botId]);
  const plans = data?.botId === botId ? data : null;
  const format = plans && new Intl.DateTimeFormat('zh-CN', {
    timeZone: plans.timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const { reloadState, notify } = useApp();
  const [editing, setEditing] = useState<DailyPlan | null>(null);
  const [time, setTime] = useState('');
  const trigger = useRef<HTMLButtonElement | null>(null);
  const target = useRef(currentQuery().get('profile'));
  const action = useAction();
  const dirty = !!editing && time !== editing.time.padStart(5, '0');
  useDraftGuard(dirty, '日报时间');
  useEffect(() => {
    if (!plans || !target.current) return;
    const row = document.getElementById('plan-' + target.current);
    row?.scrollIntoView({ block: 'center' });
    row?.focus({ preventScroll: true });
    target.current = null;
  }, [plans]);
  function close() {
    action.clear();
    setEditing(null);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  async function save() {
    if (!editing || editing.updatedAt == null || !dirty || !time || action.busy) return;
    const expected = { botId, updatedAt: editing.updatedAt, dailyTime: editing.time };
    const saved = await action.run(() => api.updateProfile(editing.profileId, { expected, data: { daily: { time } } }));
    if (!saved) return;
    close();
    notify('ok', '「' + saved.name + '」生成时间已改为 ' + time);
    reload();
    void reloadState();
  }
  return <section className="panel plan-list">
    <header className="panel-head">
      <div>
        <h2 className="panel-title">群日报计划</h2>
        {plans && <p className="panel-desc">{plans.timezone} · 已启用 {plans.items.filter(p => p.enabled).length} / {plans.items.length}</p>}
      </div>
      <div className="panel-tools">
        {plans && <Badge tone={plans.schedulerRunning ? 'ok' : 'warn'}>{plans.schedulerRunning ? '调度器运行中' : '调度器未运行'}</Badge>}
        <button type="button" className="btn btn-sm" disabled={!!editing || loading} onClick={() => { reload(); onRefresh(); }}>{loading ? '读取中…' : '刷新'}</button>
      </div>
    </header>
    <div className="panel-body">
      {error ? <ErrorNote error={error} onRetry={reload} /> : plans && <>
        {!plans.botEnabled && <p className="note note-pending">机器人已停用，当前不会触发日报。</p>}
        {!plans.items.length && <EmptyState title="暂无配置档" description="创建配置档后即可设置群日报。" />}
        {plans.items.map(plan => {
          const id = encodeURIComponent(plan.profileId);
          const open = editing?.profileId === plan.profileId;
          return <article key={plan.profileId} id={'plan-' + plan.profileId} tabIndex={-1} className="daily-plan plan-row">
            <div className="plan-summary">
              <div className="plan-name">
                <h3>{plan.name}</h3>
                <Badge tone={plan.enabled ? 'ok' : 'idle'}>{plan.enabled ? '已启用' : '未启用'}</Badge>
              </div>
              <dl>
                <div><dt>每天 {plan.time}</dt><dd>{plan.nextAt != null ? '下次 ' + format?.format(plan.nextAt) : plan.enabled && plans.botEnabled ? '时间无效' : '暂无下次计划'}</dd></div>
                <div><dt>{plan.scopeCount ? '指定 ' + plan.scopeCount + ' 个群' : '全部匹配群'}</dt><dd>当前匹配 {plan.matches == null ? '未知' : plan.matches + ' 个群'}</dd></div>
                <div><dt>{plan.delivery === 'off' ? '仅生成' : '生成并发送'}</dt><dd>至少 {plan.minMessages} 条消息</dd></div>
              </dl>
              <div className="plan-actions">
                {plan.updatedAt != null && <button className="btn btn-sm" type="button" aria-expanded={open}
                  disabled={!!editing || loading} onClick={event => {
                    trigger.current = event.currentTarget;
                    setEditing(plan);
                    setTime(plan.time.padStart(5, '0'));
                  }}>编辑时间</button>}
                <a className="btn btn-ghost btn-sm" href={'#/profiles?group=daily&section=daily&profile=' + id}>编辑计划</a>
              </div>
            </div>
            {open && <form className="plan-editor" onSubmit={event => { event.preventDefault(); void save(); }}
              onKeyDown={event => { if (event.key === 'Escape' && !action.busy) close(); }}>
              <label>每日生成时间<input type="time" className="input" value={time} required autoFocus disabled={action.busy}
                onChange={event => setTime(event.target.value)} /></label>
              <div className="plan-actions">
                <button type="button" className="btn btn-ghost" disabled={action.busy} onClick={close}>取消</button>
                {action.error?.status === 409 ? <button type="button" className="btn" onClick={() => { close(); reload(); void reloadState(); }}>重新读取计划</button> :
                  <button className="btn btn-primary" type="submit" disabled={!dirty || !time || action.busy}>{action.busy ? '保存中…' : '保存时间'}</button>}
              </div>
              <p>按 {plans.timezone} 执行。{!plan.enabled || !plans.botEnabled ? '保存不会启用计划或机器人。' : plan.catchUp ? '改到过去 6 小时内，可能触发补跑。' : '仅修改时间，保留现有发送规则。'}</p>
              {action.error && <ErrorNote error={action.error} />}
            </form>}
            <div className="plan-meta">
              <span>最近运行 · {plan.latest ? [format?.format(plan.latest.at), plan.latest.trigger === 'schedule' ? '定时' : plan.latest.trigger === 'command' ? 'QQ 命令' : '手动',
                resultLabels[plan.latest.outcome] ?? '未知'].join(' · ') : '暂无记录'}</span>
              <span>{plan.catchUp ? '6 小时内补跑' : '不补跑'}</span>
              <a href={'#/reports?profile=' + id}>模板 · {plan.template === 'journal' ? '纸刊 · 暖色' : plan.template === 'dark' ? '深色 · 数据' : plan.template === 'off' ? '纯文字' : plan.template} ›</a>
            </div>
          </article>;
        })}
        <details className="plan-help"><summary>匹配群数与下次时间如何计算？</summary>
          <p>从最近 36 小时活跃的前 200 个会话中筛选群聊，再按配置档绑定和指定范围统计。下次时间不含补跑，实际执行取决于启用状态和当日消息量。最近运行取自当前机器人最近 200 条日报记录。</p>
        </details>
        {plans.hostSchedule && <section className="ctx-tools">
          <div className="daily-plan-head">
            <div><h3>DSH 会话指令</h3></div>
            <Badge tone={plans.hostSchedule.available ? 'info' : 'idle'}>
              {plans.hostSchedule.available ? '宿主提供调度' : '未检测到宿主调度'}
            </Badge>
          </div>
          {plans.hostSchedule.available ? <>
            <p className="field-help">在 DSH Web 侧栏选择「自动化任务」。该页面管理整个宿主的会话指令。切换机器人不会筛选宿主任务。</p>
            {plans.hostSchedule.webUrl
              ? <a className="btn btn-sm" href={plans.hostSchedule.webUrl} target="_blank" rel="noreferrer">打开 DSH Web ↗</a>
              : <p className="field-help">未取得 Web 入口，请使用宿主提供的登录链接。</p>}
          </> : <p className="field-help">群日报由 Buddy 独立调度，不依赖宿主的会话指令功能。</p>}
        </section>}
      </>}
    </div>
  </section>;
}

export function TasksPage() {
  const { bot } = useApp();
  const [revision, refresh] = useState(0);
  return <div className="page">
    <PageHeader title="定时任务" description="在「编辑计划」中启用日报、指定群聊或更改发送方式。"
      actions={<><a className="btn" href="#/reports">卡片模板</a><a className="btn btn-primary" href="#/logs?tab=jobs&job=daily-report&from=tasks" title="查看当前机器人的全部日报记录">运行记录</a></>} />
    {bot && <PendingReports key={'review-' + bot.id} botId={bot.id} name={bot.name} revision={revision} />}
    {bot ? <DailyPlans key={bot.id} botId={bot.id} onRefresh={() => refresh(n => n + 1)} /> :
      <EmptyState title="请选择机器人" description="选定机器人后查看日报计划。" />}
  </div>;
}
