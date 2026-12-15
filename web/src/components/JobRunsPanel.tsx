/**
 * components/JobRunsPanel —— 后台任务持久化运行流水（嵌入「日志与诊断 → 后台任务」）。
 *
 * 数据源：GET /api/logs/jobs（SQLite `job_runs` 表，跨重启保留）。
 * 重点解决“为什么近期记忆没有写入”的回溯排查：
 *  - 支持按任务类型（记忆提炼 / 向量回填 / 睡眠整理）、结果状态（含“仅失败/异常”）、会话 peer 筛选；
 *  - 点击任意行打开详情抽屉：展示模型路由、消息窗口与水位线推进、token 预算与是否触发翻倍重试、
 *    stopReason/emptyReason、本次实际新增/更新/删除的记忆预览及完整 JSON。
 */
import { useEffect, useMemo, useState } from 'react';

import { api } from '../api/client';
import type { JobRunEntry } from '../api/types';
import { CopyButton } from './CopyButton';
import { DataTable, type Column } from './DataTable';
import { Drawer } from './Drawer';
import { EmptyState } from './EmptyState';
import { ErrorNote } from './ErrorNote';
import { Badge, type Tone } from './Status';
import { fmtDateTime, fmtDuration, fmtRelative, fmtTimeSmart, prettyJson, truncate } from '../lib/format';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

const JOB_LABELS: Record<string, string> = {
  'daily-report': '群日报',
  'memory-collect': '记忆提炼',
  'memory-backfill': '向量回填',
  'memory-cleanup': '睡眠整理',
};

const TRIGGER_LABELS: Record<string, string> = {
  auto: '自动',
  manual: '手动',
  schedule: '定时',
  command: 'QQ 命令',
  review: '人工核对',
};

const OUTCOME_META: Record<string, { label: string; tone: Tone; failed: boolean }> = {
  interrupted: { label: '执行中断', tone: 'warn', failed: true },
  'confirmed-received': { label: '确认已收到', tone: 'ok', failed: false },
  'confirmed-missing': { label: '确认未收到', tone: 'warn', failed: false },
  delivered: { label: '已投递', tone: 'ok', failed: false },
  generated: { label: '仅生成', tone: 'info', failed: false },
  skipped: { label: '已跳过', tone: 'idle', failed: false },
  'delivery-unknown': { label: '送达待核对', tone: 'warn', failed: true },
  'delivery-failed': { label: '投递失败', tone: 'danger', failed: true },
  'permission-denied': { label: '无主动消息权限', tone: 'danger', failed: true },
  saved: { label: '已入库', tone: 'ok', failed: false },
  cleaned: { label: '已整理', tone: 'ok', failed: false },
  noop: { label: '无需处理', tone: 'idle', failed: false },
  'all-deduped': { label: '全部去重', tone: 'info', failed: false },
  'no-new-messages': { label: '无新消息', tone: 'info', failed: false },
  'parse-empty': { label: '解析为空', tone: 'warn', failed: true },
  'llm-error': { label: '模型错误', tone: 'danger', failed: true },
  'write-error': { label: '写库失败', tone: 'danger', failed: true },
  'empty-transcript': { label: '转录为空', tone: 'idle', failed: true },
  busy: { label: '并发占用', tone: 'idle', failed: true },
  'no-route': { label: '未配置模型', tone: 'danger', failed: true },
  error: { label: '执行异常', tone: 'danger', failed: true },
};

function outcomeMeta(outcome: string) {
  return OUTCOME_META[outcome] || { label: outcome || '未知', tone: 'idle' as Tone, failed: false };
}

function num(obj: Record<string, unknown>, key: string): number {
  const n = Number(obj[key]);
  return Number.isFinite(n) ? n : 0;
}

function str(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === 'string' ? v : '';
}

function runReason(row: JobRunEntry) {
  if (row.job !== 'daily-report') return row.reason;
  const reasons: Record<string, string> = {
    'process-exited': '原进程退出，已按持久化状态恢复记录',
    'below-threshold': '当日消息量不足', 'plan-changed': '计划或投递范围已变更',
    'delivery-unknown': '请先核对群消息，未再次发送', 'no-llm': '未装配模型',
    'llm-failed': '模型调用失败', 'bad-output': '模型输出未通过校验',
  };
  return reasons[row.reason] ?? row.reason;
}

function summarizeRun(row: JobRunEntry): string {
  const s = row.summary || {};
  if (row.job === 'daily-report') {
    const state: Record<string, string> = { generated: '新生成', reused: '复用已有报告', skipped: '跳过生成',
      failed: '生成失败', 'not-started': '未生成' };
    return [str(s, 'day'), state[str(s, 'generation')]].filter(Boolean).join(' · ');
  }
  if (row.job === 'memory-collect') {
    const parts: string[] = [];
    const created = num(s, 'created');
    const updated = num(s, 'updated');
    const deleted = num(s, 'deleted');
    const deduped = num(s, 'deduped');
    if (created > 0) parts.push('+' + created);
    if (updated > 0) parts.push('改' + updated);
    if (deleted > 0) parts.push('删' + deleted);
    if (deduped > 0) parts.push('重' + deduped);
    if (s.episodeSaved === true) parts.push('情景1');
    const wmBefore = num(s, 'watermarkBefore');
    const wmAfter = num(s, 'watermarkAfter');
    if (wmAfter > 0 && wmAfter !== wmBefore) parts.push('水位#' + wmBefore + '→#' + wmAfter);
    else if (wmAfter > 0) parts.push('水位#' + wmAfter);
    if (s.retriedBudget === true) parts.push('已翻倍重试');
    if (parts.length > 0) return parts.join(' · ');
  }
  if (row.job === 'memory-backfill') {
    const model = str(s, 'model');
    const embedded = num(s, 'embedded');
    const pending = num(s, 'pending');
    return (model ? model + ' · ' : '') + '补算 ' + embedded + '/' + pending;
  }
  if (row.job === 'memory-cleanup') {
    return '过期情景 ' + num(s, 'expiredEpisodes') + ' · 过期记忆 ' + num(s, 'expiredMemories') + ' · 陈旧归档 ' + num(s, 'archivedStale');
  }
  return row.reason || '—';
}

interface CollectOpItem {
  op?: string;
  id?: number;
  kind?: string;
  text?: string;
}

function readOpItems(summary: Record<string, unknown>): CollectOpItem[] {
  const raw = summary.items;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is CollectOpItem => Boolean(item && typeof item === 'object'));
}

export function JobRunsPanel({
  initialJob = '',
  initialPeer = '',
  retainDays,
}: {
  initialJob?: string;
  initialPeer?: string;
  retainDays?: number;
}) {
  const { botId, bots } = useApp();
  const [job, setJob] = useState(initialJob);
  const [outcome, setOutcome] = useState('');
  const [peerFilter, setPeerFilter] = useState(initialPeer);
  const [limit, setLimit] = useState(120);
  const [selected, setSelected] = useState<JobRunEntry | null>(null);

  useEffect(() => {
    setJob(initialJob);
  }, [initialJob]);

  useEffect(() => {
    setPeerFilter(initialPeer);
  }, [initialPeer]);

  const botNameById = useMemo(() => new Map(bots.map((item) => [item.id, item.name])), [bots]);

  // 当筛选词本身是完整 peer（group:... / c2c:... / channel:...）时透传给后端精确查询，
  // 避免该会话的历史记录不在最近 limit 条内而被漏掉。
  const trimmedFilter = peerFilter.trim();
  const exactPeerQuery = /^(group|c2c|channel):[A-Za-z0-9_-]{1,128}$/.test(trimmedFilter) ? trimmedFilter : '';

  const runs = useApi(
    (signal) => api.listJobRuns({
      botId: botId || undefined,
      job: job || undefined,
      peer: exactPeerQuery || undefined,
      outcome: outcome || undefined,
      limit,
    }, signal),
    [botId, job, exactPeerQuery, outcome, limit],
  );

  const items = useMemo(() => {
    const all = runs.data ?? [];
    if (!trimmedFilter || exactPeerQuery) return all;
    const q = trimmedFilter.toLowerCase();
    return all.filter((row) => [row.peer, row.reason, str(row.summary, 'route'), row.botId]
      .some((field) => field.toLowerCase().includes(q)));
  }, [runs.data, trimmedFilter, exactPeerQuery]);

  const failedCount = useMemo(
    () => items.filter((row) => outcomeMeta(row.outcome).failed).length,
    [items],
  );
  const latestSaved = useMemo(
    () => items.find((row) => row.outcome === 'saved' || ['cleaned', 'delivered', 'generated'].includes(row.outcome)) ?? null,
    [items],
  );

  const columns: Array<Column<JobRunEntry>> = [
    {
      key: 'at',
      title: '时间',
      width: '154px',
      render: (row) => (
        <div className="cell-stack">
          <span className="mono cell-sub">{fmtTimeSmart(row.at)}</span>
          <span className="cell-sub">{fmtRelative(row.at)}</span>
        </div>
      ),
    },
    {
      key: 'job',
      title: '任务',
      width: '148px',
      render: (row) => (
        <div className="cell-stack">
          <span className="cell-inline">
            <Badge tone="info">{JOB_LABELS[row.job] || row.job}</Badge>
            <Badge tone="idle">{TRIGGER_LABELS[row.trigger] || row.trigger}</Badge>
          </span>
          {str(row.summary, 'route') ? (
            <span className="mono cell-sub ellipsis" title={str(row.summary, 'route')}>
              {truncate(str(row.summary, 'route'), 28)}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'peer',
      title: '机器人 / 会话',
      width: '210px',
      render: (row) => (
        <div className="cell-stack">
          <span className={row.botId ? 'cell-sub' : 'muted'}>
            {row.botId ? (botNameById.get(row.botId) || row.botId) : '整机全局'}
          </span>
          <span className="mono cell-sub ellipsis" title={row.peer}>
            {row.peer || '—'}
          </span>
        </div>
      ),
    },
    {
      key: 'outcome',
      title: '结果与原因',
      width: '240px',
      render: (row) => {
        const meta = outcomeMeta(row.outcome);
        return (
          <div className="cell-stack">
            <span className="cell-inline">
              <Badge tone={meta.tone}>{meta.label}</Badge>
              {row.durationMs > 0 ? <span className="mono cell-sub">{fmtDuration(row.durationMs)}</span> : null}
            </span>
            {row.reason ? (
              <span className={meta.failed ? 'cell-error' : 'cell-sub'} title={runReason(row)}>
                {truncate(runReason(row), 72)}
              </span>
            ) : null}
          </div>
        );
      },
    },
    {
      key: 'summary',
      title: '执行摘要（点击行查看诊断）',
      render: (row) => (
        <span className="mono cell-sub" title={summarizeRun(row)}>
          {truncate(summarizeRun(row), 86)}
        </span>
      ),
    },
  ];

  const selectedSummary = selected?.summary || {};
  const selectedOps = selected ? readOpItems(selectedSummary) : [];

  return (
    <div className="sys-stack">
      <section className="panel">
        <div className="panel-body">
          <div className="readouts readouts-3">
            <div className="readout">
              <span className="readout-num mono">{items.length}</span>
              <span className="readout-label">当前视图运行记录</span>
              <span className="readout-sub">
                持久化在 SQLite job_runs{retainDays !== undefined ? '（保留 ' + retainDays + ' 天）' : ''}
              </span>
            </div>
            <div className="readout">
              <span className="readout-num mono">{failedCount}</span>
              <span className="readout-label">异常 / 未产出</span>
              <span className="readout-sub">
                {failedCount > 0 ? '可在右侧筛选「仅异常与失败」快速定位' : '当前视图暂无异常记录'}
              </span>
            </div>
            <div className="readout">
              <span className="readout-num mono">{latestSaved ? fmtRelative(latestSaved.at) : '—'}</span>
              <span className="readout-label">最近一次成功</span>
              <span className="readout-sub">
                {latestSaved ? fmtDateTime(latestSaved.at) + ' · ' + (JOB_LABELS[latestSaved.job] || latestSaved.job) : '暂无成功记录'}
              </span>
            </div>
          </div>
        </div>
      </section>

      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">后台任务运行流水</h2>
            <p className="panel-desc">
              查看群日报的生成与投递结果，以及记忆提炼、向量回填和睡眠整理记录。
            </p>
          </div>
          <div className="panel-tools">
            <select
              className="input select-compact"
              value={job}
              onChange={(event) => setJob(event.target.value)}
              aria-label="按任务类型筛选"
            >
              <option value="">全部任务</option>
              <option value="daily-report">群日报</option>
              <option value="memory-collect">记忆提炼</option>
              <option value="memory-backfill">向量回填</option>
              <option value="memory-cleanup">睡眠整理</option>
            </select>
            <select
              className="input select-compact"
              value={outcome}
              onChange={(event) => setOutcome(event.target.value)}
              aria-label="按执行结果筛选"
            >
              <option value="">全部结果</option>
              <option value="failed">仅异常与失败</option>
              {['delivered', 'generated', 'skipped', 'delivery-unknown', 'delivery-failed', 'permission-denied', 'interrupted', 'confirmed-received', 'confirmed-missing'].map(id =>
                <option key={id} value={id}>{outcomeMeta(id).label}</option>)}
              <option value="saved">已入库</option>
              <option value="all-deduped">全部去重</option>
              <option value="parse-empty">解析为空</option>
              <option value="llm-error">模型错误</option>
              <option value="no-route">未配置模型</option>
              <option value="no-new-messages">无新消息</option>
            </select>
            <select
              className="input select-compact"
              value={limit}
              onChange={(event) => setLimit(Number(event.target.value) || 120)}
              aria-label="加载条数"
            >
              <option value={120}>最近 120</option>
              <option value={250}>最近 250</option>
              <option value={500}>最近 500</option>
            </select>
            <label className="toolbar-search">
              <span className="search-icon" aria-hidden="true">⌕</span>
              <input
                className="input search-input"
                data-search-input
                placeholder="筛选会话 peer / 原因 / 模型"
                value={peerFilter}
                onChange={(event) => setPeerFilter(event.target.value)}
              />
            </label>
            <button type="button" className="btn btn-sm btn-ghost" onClick={runs.reload}>刷新</button>
          </div>
        </header>
        <div className="panel-body flush">
          {runs.error && !runs.data ? (
            <div className="panel-pad"><ErrorNote error={runs.error} onRetry={runs.reload} /></div>
          ) : (
            <DataTable
              columns={columns}
              rows={items}
              rowKey={(row) => row.id}
              onRowClick={(row) => setSelected(row)}
              loading={runs.loading}
              skeletonRows={6}
              empty={(
                <EmptyState
                  title={(job || outcome || peerFilter) ? '没有匹配的任务运行记录' : '暂无后台任务运行流水'}
                  description={(job || outcome || peerFilter)
                    ? '尝试重置筛选条件或清空会话关键词。'
                    : '触发一次自动/手动记忆提炼、向量回填或睡眠整理后，每次执行明细都会持久化记录在这里。'}
                  action={(job || outcome || peerFilter) ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => { setJob(''); setOutcome(''); setPeerFilter(''); }}
                    >重置筛选</button>
                  ) : undefined}
                />
              )}
            />
          )}
        </div>
      </section>

      <Drawer
        open={selected !== null}
        title={selected ? (JOB_LABELS[selected.job] || selected.job) + ' #' + selected.id : '任务详情'}
        subtitle={selected ? fmtDateTime(selected.at) : undefined}
        onClose={() => setSelected(null)}
        footer={selected ? (
          <CopyButton text={prettyJson(selected)} label="复制诊断 JSON" />
        ) : undefined}
      >
        {selected ? (
          <div className="sys-stack">
            <dl className="kv">
              <div className="kv-row"><dt>任务 / 触发</dt><dd><Badge tone="info">{JOB_LABELS[selected.job] || selected.job}</Badge> <Badge tone="idle">{TRIGGER_LABELS[selected.trigger] || selected.trigger}</Badge></dd></div>
              <div className="kv-row"><dt>执行结果</dt><dd><Badge tone={outcomeMeta(selected.outcome).tone}>{outcomeMeta(selected.outcome).label}</Badge></dd></div>
              {selected.reason ? <div className="kv-row"><dt>原因说明</dt><dd>{runReason(selected)}</dd></div> : null}
              <div className="kv-row"><dt>耗时</dt><dd className="mono">{fmtDuration(selected.durationMs)}</dd></div>
              <div className="kv-row"><dt>机器人</dt><dd>{selected.botId ? (botNameById.get(selected.botId) || selected.botId) : '整机全局'}</dd></div>
              {selected.peer ? <div className="kv-row"><dt>会话 peer</dt><dd className="mono">{selected.peer}</dd></div> : null}
              {str(selectedSummary, 'route') ? <div className="kv-row"><dt>模型路由</dt><dd className="mono">{str(selectedSummary, 'route')}</dd></div> : null}
              {selected.job === 'daily-report' && selected.trigger === 'review' && <div className="kv-row"><dt>业务日</dt><dd>{str(selectedSummary, 'day')} · 仅核对，未发送</dd></div>}
              {selected.job === 'daily-report' && selected.trigger !== 'review' && <>
                <div className="kv-row"><dt>业务日与生成</dt><dd>{summarizeRun(selected)}</dd></div>
                <div className="kv-row"><dt>触发时配置档</dt><dd>{str(selectedSummary, 'profileId') || '未知'}</dd></div>
                {num(selectedSummary, 'scheduledAt') > 0 && <div className="kv-row"><dt>计划时间（本地）</dt><dd>{fmtDateTime(num(selectedSummary, 'scheduledAt'))}</dd></div>}
                {selected.outcome === 'delivery-unknown' && <div className="kv-row"><dt>待核对</dt><dd>当时自动补投已暂停。当前待核对项见<a href="#/tasks">定时任务</a>。</dd></div>}
              </>}
              {selected.job === 'memory-collect' ? (
                <>
                  <div className="kv-row">
                    <dt>消息窗口</dt>
                    <dd className="mono">
                      {num(selectedSummary, 'newMessages')} 条 · {num(selectedSummary, 'transcriptChars')} 字符
                      {selectedSummary.hasMore === true ? '（有后续分片）' : ''}
                    </dd>
                  </div>
                  <div className="kv-row">
                    <dt>水位线推进</dt>
                    <dd className="mono">
                      #{num(selectedSummary, 'watermarkBefore')} → #{num(selectedSummary, 'watermarkAfter')}
                      {num(selectedSummary, 'watermarkOffsetAfter') > 0 ? ' (offset=' + num(selectedSummary, 'watermarkOffsetAfter') + ')' : ''}
                    </dd>
                  </div>
                  <div className="kv-row">
                    <dt>Token 预算</dt>
                    <dd className="mono">
                      {num(selectedSummary, 'tokenBudget') || '—'}
                      {selectedSummary.retriedBudget === true ? '（触发翻倍重试）' : ''}
                      {str(selectedSummary, 'stopReason') ? ' · stop=' + str(selectedSummary, 'stopReason') : ''}
                      {str(selectedSummary, 'emptyReason') ? ' · empty=' + str(selectedSummary, 'emptyReason') : ''}
                    </dd>
                  </div>
                  <div className="kv-row">
                    <dt>入库统计</dt>
                    <dd className="mono">
                      新增 {num(selectedSummary, 'created')} / 更新 {num(selectedSummary, 'updated')} / 删除 {num(selectedSummary, 'deleted')} / 去重 {num(selectedSummary, 'deduped')}
                    </dd>
                  </div>
                  {str(selectedSummary, 'episodeSummary') ? (
                    <div className="kv-row"><dt>本轮情景摘要</dt><dd>{str(selectedSummary, 'episodeSummary')}</dd></div>
                  ) : null}
                </>
              ) : null}
            </dl>

            {selectedOps.length > 0 ? (
              <div className="audit-diff-wrap">
                <div className="audit-diff-head">
                  <span>本轮抽取到的记忆操作</span>
                  <span className="mono muted">{selectedOps.length} 条</span>
                </div>
                <div className="audit-diff-list">
                  {selectedOps.map((item, idx) => (
                    <div className="audit-diff-row" key={idx}>
                      <span className="cell-inline">
                        <Badge tone={item.op === 'delete' ? 'danger' : item.op === 'update' ? 'warn' : 'ok'} mono>
                          {item.op || 'add'}
                        </Badge>
                        {item.id ? <span className="mono muted">#{item.id}</span> : null}
                        {item.kind ? <Badge tone="idle">{item.kind}</Badge> : null}
                      </span>
                      <span className="cell-sub">{item.text || '（无正文）'}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <details className="event-diagnostic" open={selectedOps.length === 0}>
              <summary className="muted">完整诊断 JSON</summary>
              <pre className="event-diagnostic-json mono">{prettyJson(selected)}</pre>
            </details>
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
