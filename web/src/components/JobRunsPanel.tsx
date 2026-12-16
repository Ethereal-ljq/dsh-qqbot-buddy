/**
 * components/JobRunsPanel —— 后台任务持久化运行流水（嵌入「日志与诊断 → 后台任务」）。
 *
 * 数据源：GET /api/logs/jobs（SQLite `job_runs` 表，跨重启保留）。
 * 重点解决“为什么近期记忆没有写入”的回溯排查：
 *  - 支持按任务类型（记忆提炼 / 向量回填 / 睡眠整理）、结果状态（含“仅失败/异常”）、会话 peer 筛选；
 *  - 在列表中展开详情：展示模型路由、消息窗口与水位线推进、token 预算与是否触发翻倍重试、
 *    stopReason/emptyReason、本次实际新增/更新/删除的记忆预览及完整 JSON。
 */
import { useEffect, useMemo, useState } from 'react';

import { api } from '../api/client';
import type { JobRunEntry } from '../api/types';
import { CopyButton } from './CopyButton';
import { LogList } from './LogList';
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

function duration(ms: number) {
  return ms > 0 && ms < 1000 ? ms + ' ms' : fmtDuration(ms);
}

const guidance: Record<string, string> = {
  'delivery-unknown': '当时自动补投已暂停。先核对群内消息，再到定时任务查看是否仍需确认。',
  'permission-denied': '请核对 QQ 主动消息权限。也可以在日报计划中选择仅生成。',
  'delivery-failed': '请检查机器人连接与发送权限，再核对群内是否收到日报。',
  'no-route': '没有找到可用的模型，请核对配置档的模型设置。',
  'llm-error': '模型调用未完成，请检查供应商状态和模型配置。',
  'parse-empty': '未能从模型输出中提取有效内容，可在下方核对输出预算和结束原因。',
  'write-error': '写入未完成，请检查数据目录权限和剩余空间。',
  'empty-transcript': '本轮没有可用于提炼的文本。',
  busy: '已有任务正在处理，请稍后刷新记录。',
};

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
    if (created > 0) parts.push('新增 ' + created);
    if (updated > 0) parts.push('更新 ' + updated);
    if (deleted > 0) parts.push('删除 ' + deleted);
    if (deduped > 0) parts.push('去重 ' + deduped);
    if (s.episodeSaved === true) parts.push('新增情景 1');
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
  return runReason(row) || '—';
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
  const { botId, bots, profiles } = useApp();
  const [job, setJob] = useState(initialJob);
  const [outcome, setOutcome] = useState('');
  const [peerFilter, setPeerFilter] = useState(initialPeer);
  const [limit, setLimit] = useState(120);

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
    const all = runs.loading || runs.error ? [] : runs.data ?? [];
    if (!trimmedFilter || exactPeerQuery) return all;
    const q = trimmedFilter.toLowerCase();
    return all.filter((row) => [
      row.peer, runReason(row), row.reason, str(row.summary, 'route'), str(row.summary, 'model'),
      row.botId, botNameById.get(row.botId) ?? '', outcomeMeta(row.outcome).label, JOB_LABELS[row.job] ?? '',
    ]
      .some((field) => field.toLowerCase().includes(q)));
  }, [runs.data, runs.loading, runs.error, trimmedFilter, exactPeerQuery, botNameById]);

  const failedCount = useMemo(
    () => items.filter((row) => outcomeMeta(row.outcome).failed).length,
    [items],
  );
  const latestSaved = useMemo(
    () => items.find((row) => row.outcome === 'saved' || ['cleaned', 'delivered', 'generated'].includes(row.outcome)) ?? null,
    [items],
  );

  return (
    <div className="sys-stack">
      <section className="panel run-panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">任务运行记录</h2>
            <p className="panel-desc" role="status">
              {runs.loading ? '正在读取…' : runs.error ? '读取失败' : '当前 ' + items.length + ' 条'}
              {!runs.loading && !runs.error && (outcome === 'failed' || (!outcome && failedCount > 0)) && <>
                {' · '}<button type="button" className="link-btn" aria-pressed={outcome === 'failed'}
                  onClick={() => setOutcome(outcome === 'failed' ? '' : 'failed')}>
                  {outcome === 'failed' ? '显示全部结果' : '仅看异常（' + failedCount + '）'}
                </button>
              </>}
              {latestSaved && ' · 最近成功 ' + fmtRelative(latestSaved.at)}
              {retainDays !== undefined && ' · 保留 ' + retainDays + ' 天'}
            </p>
          </div>
          <div className="panel-tools log-filters">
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
              {Object.entries(OUTCOME_META).map(([id, meta]) => <option key={id} value={id}>{meta.label}</option>)}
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
                aria-label="搜索任务记录" placeholder="搜索会话、原因或模型"
                value={peerFilter}
                onChange={(event) => setPeerFilter(event.target.value)}
              />
            </label>
            <button type="button" className="btn btn-sm btn-ghost" onClick={runs.reload}>刷新</button>
          </div>
        </header>
        <div className="panel-body flush">
          {runs.error ? (
            <div className="panel-pad"><ErrorNote error={runs.error} onRetry={runs.reload} /></div>
          ) : (
            <LogList
              rows={items}
              rowKey={row => row.id}
              loading={runs.loading}
              summary={row => {
                const result = outcomeMeta(row.outcome);
                const reason = runReason(row);
                const overview = summarizeRun(row);
                return <>
                  <span className="log-name"><strong>{JOB_LABELS[row.job] || row.job}</strong>
                    <span>{TRIGGER_LABELS[row.trigger] || row.trigger} · {fmtTimeSmart(row.at)}</span></span>
                  <span className="log-source"><strong>{row.botId ? botNameById.get(row.botId) || row.botId : '全局'}</strong>
                    {row.peer && <span title={row.peer}>{row.peer}</span>}</span>
                  <span className="log-result"><Badge tone={result.tone}>{result.label}</Badge>
                    {row.durationMs > 0 && <span>{duration(row.durationMs)}</span>}</span>
                  <span className="log-summary">{truncate(reason || (row.outcome === 'no-route' ? '未找到可用模型' : overview), 86)}</span>
                </>;
              }}
              detail={renderDetail}
              empty={(
                <EmptyState
                  title={(job || outcome || peerFilter) ? '没有匹配的任务运行记录' : '暂无后台任务记录'}
                  description={(job || outcome || peerFilter)
                    ? '尝试重置筛选条件或清空会话关键词。'
                    : '群日报和记忆任务首次运行后，结果会出现在这里。'}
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
    </div>
  );

  function renderDetail(selected: JobRunEntry) {
    const selectedSummary = selected.summary || {};
    const selectedOps = readOpItems(selectedSummary);
    const profileId = str(selectedSummary, 'profileId');
    const profile = profiles.find(p => p.id === profileId && p.botId === selected.botId);
    const canJump = botId && botId === selected.botId;
    return (
      <div className="sys-stack">
        {guidance[selected.outcome] && <p className="log-advice">{guidance[selected.outcome]}{' '}
          {canJump && selected.job === 'daily-report' && <a href={profile ? '#/tasks?profile=' + encodeURIComponent(profile.id) : '#/tasks'}>查看定时任务</a>}
          {canJump && selected.outcome === 'no-route' && <a href="#/models">查看模型中心</a>}
        </p>}
        <dl className="kv">
          <div className="kv-row"><dt>记录时间</dt><dd>{fmtDateTime(selected.at)} · #{selected.id}</dd></div>
          {selected.reason ? <div className="kv-row"><dt>原因说明</dt><dd>{runReason(selected)}</dd></div> : null}
          <div className="kv-row"><dt>耗时</dt><dd className="mono">{duration(selected.durationMs)}</dd></div>
          <div className="kv-row"><dt>机器人</dt><dd>{selected.botId ? (botNameById.get(selected.botId) || selected.botId) : '整机全局'}</dd></div>
          {selected.peer ? <div className="kv-row"><dt>会话</dt><dd className="mono">{selected.peer}</dd></div> : null}
          {str(selectedSummary, 'route') ? <div className="kv-row"><dt>模型路由</dt><dd className="mono">{str(selectedSummary, 'route')}</dd></div> : null}
          {selected.job === 'daily-report' && selected.trigger === 'review' && <div className="kv-row"><dt>业务日</dt><dd>{str(selectedSummary, 'day')} · 仅核对，未发送</dd></div>}
          {selected.job === 'daily-report' && selected.trigger !== 'review' && <>
            <div className="kv-row"><dt>业务日与生成</dt><dd>{summarizeRun(selected)}</dd></div>
            <div className="kv-row"><dt>触发时配置档</dt><dd>{profile ? profile.name + '（' + profile.id + '）' : profileId || '未知'}</dd></div>
            {num(selectedSummary, 'scheduledAt') > 0 && <div className="kv-row"><dt>计划时间（本地）</dt><dd>{fmtDateTime(num(selectedSummary, 'scheduledAt'))}</dd></div>}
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
                <dt>消息处理进度</dt>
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
                      {item.op === 'delete' ? '删除' : item.op === 'update' ? '更新' : '新增'}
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

        <details className="event-diagnostic">
          <summary className="muted">完整诊断 JSON</summary>
          <CopyButton text={prettyJson(selected)} label="复制诊断 JSON" />
          <pre className="event-diagnostic-json mono">{prettyJson(selected)}</pre>
        </details>
      </div>
    );
  }
}
