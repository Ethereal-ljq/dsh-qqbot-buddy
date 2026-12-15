import { useState } from 'react';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { request } from '../api/client';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Status';
import { useApp } from '../state/AppContext';
import { useAction, useApi } from '../state/useApi';

type DailyPlan = {
  profileId: string; name: string; enabled: boolean; time: string; nextAt: number | null;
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
  return <section className="panel">
    <header className="panel-head">
      <div>
        <h2 className="panel-title">群日报计划</h2>
        {plans && <p className="panel-desc">{plans.timezone} · {plans.items.length} 份配置档</p>}
      </div>
      <div className="panel-tools">
        {plans && <Badge tone={plans.schedulerRunning ? 'ok' : 'warn'}>{plans.schedulerRunning ? '调度器运行中' : '调度器未运行'}</Badge>}
        <button type="button" className="btn btn-sm" disabled={loading} onClick={() => { reload(); onRefresh(); }}>{loading ? '读取中…' : '刷新'}</button>
      </div>
    </header>
    <div className="panel-body">
      {error ? <ErrorNote error={error} onRetry={reload} /> : plans && <>
        {!plans.botEnabled && <p className="note note-pending">机器人已停用，当前不会触发日报。</p>}
        {!plans.items.length && <EmptyState title="暂无配置档" description="创建配置档后即可设置群日报。" />}
        {plans.items.map(plan => <article key={plan.profileId} className="daily-plan">
          <div className="daily-plan-head">
            <div>
              <h3>{plan.name}</h3>
              <span className="muted">每天 {plan.time} · {plan.delivery === 'off' ? '仅生成' : '生成并发送'} · {plan.catchUp ? '6 小时内补跑' : '不补跑'}</span>
            </div>
            <Badge tone={plan.enabled ? 'info' : 'idle'}>{plan.enabled ? '已启用' : '未启用'}</Badge>
          </div>
          <dl>
            <div><dt>下次计划</dt><dd>{plan.nextAt != null ? format?.format(plan.nextAt) : plan.enabled && plans.botEnabled ? '时间无效' : '—'}</dd></div>
            <div><dt>配置范围</dt><dd>{plan.scopeCount ? '指定 ' + plan.scopeCount + ' 个群' : '全部匹配群'}</dd></div>
            <div><dt>当前匹配</dt><dd>{plan.matches == null ? '未知' : plan.matches + ' 个群'}</dd></div>
            <div><dt>消息门槛</dt><dd>至少 {plan.minMessages} 条</dd></div>
          </dl>
          <p className="field-help">最近运行 · {plan.latest
            ? [format?.format(plan.latest.at), plan.latest.trigger === 'schedule' ? '定时' : plan.latest.trigger === 'command' ? 'QQ 命令' : '手动',
              resultLabels[plan.latest.outcome] ?? '未知'].join(' · ') : '暂无记录'}</p>
          <div className="daily-plan-foot">
            <span className="muted">模板 · {plan.template}</span>
            <a className="btn btn-sm" href={'#/profiles?group=daily&section=daily&profile=' + encodeURIComponent(plan.profileId)}>编辑计划</a>
          </div>
        </article>)}
        <p className="field-help">从最近 36 小时内活跃的前 200 个会话中筛选群聊，再按配置档绑定和指定范围统计。计划时间不含补跑，实际执行还取决于启用状态和当日消息量。最近运行取自该机器人最近 200 条日报记录。</p>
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
    <PageHeader title="定时任务" description="每份配置档对应一条群日报计划，多个群可以共用。"
      actions={<><a className="btn" href="#/reports">卡片模板</a><a className="btn btn-primary" href="#/logs?tab=jobs&job=daily-report">运行记录</a></>} />
    {bot && <PendingReports key={'review-' + bot.id} botId={bot.id} name={bot.name} revision={revision} />}
    {bot ? <DailyPlans key={bot.id} botId={bot.id} onRefresh={() => refresh(n => n + 1)} /> :
      <EmptyState title="请选择机器人" description="选定机器人后查看日报计划。" />}
  </div>;
}
