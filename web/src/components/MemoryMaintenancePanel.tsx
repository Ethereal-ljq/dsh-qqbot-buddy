/**
 * components/MemoryMaintenancePanel —— 睡眠整理与向量增强（Embedding）显式状态与手动入口。
 *
 * 数据源：
 *  - GET /api/memories/maintenance?bot=（待整理计数、向量覆盖率、最近一次睡眠整理/向量回填流水）
 *  - POST /api/memories/sleep-cleanup（手动执行当前 bot 睡眠整理）
 *  - POST /api/memories/backfill（手动触发当前 bot 向量回填）
 */
import { useEffect, useState } from 'react';

import { api, toApiError } from '../api/client';
import { fmtDateTime, fmtRelative, truncate } from '../lib/format';
import { navigate } from '../router';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';
import { ErrorNote } from './ErrorNote';
import { Badge, type Tone } from './Status';

function runTone(outcome?: string): { label: string; tone: Tone } {
  switch (outcome) {
    case 'cleaned': return { label: '已整理', tone: 'ok' };
    case 'saved': return { label: '已回填', tone: 'ok' };
    case 'noop': return { label: '无需处理', tone: 'idle' };
    case 'error': return { label: '执行异常', tone: 'danger' };
    default: return { label: outcome || '未记录', tone: 'idle' };
  }
}

export function MemoryMaintenancePanel({
  botId,
  refreshKey = 0,
  onMutated,
  onWarning,
}: {
  botId: string;
  refreshKey?: number;
  /** 睡眠整理或向量回填完成后触发父页面刷新记忆与情景列表。 */
  onMutated?: () => void;
  onWarning?: (message: string) => void;
}) {
  const { notify } = useApp();
  const status = useApi(
    (signal) => (botId ? api.memoryMaintenance(botId, signal) : Promise.resolve(null)),
    [botId, refreshKey],
  );
  const [cleaning, setCleaning] = useState(false);
  const [backfilling, setBackfilling] = useState(false);

  const data = status.data;
  const sleep = data?.sleepCleanup;
  const emb = data?.embedding;

  const warning = status.error ? '维护状态读取失败'
    : sleep?.lastRun?.outcome === 'error' ? '最近一次睡眠整理失败'
    : emb?.lastRun?.outcome === 'error' ? '最近一次向量回填失败' : '';
  useEffect(() => { onWarning?.(warning); }, [warning, onWarning]);

  const triggerSleepCleanup = async () => {
    if (!botId || cleaning) return;
    setCleaning(true);
    try {
      const res = await api.runSleepCleanup(botId);
      const summary = res.total > 0
        ? '清理过期情景 ' + res.expiredEpisodes + ' 条 · 过期记忆 ' + res.expiredMemories + ' 条 · 陈旧归档 ' + res.archivedStale + ' 条'
        : '当前没有过期情景、过期记忆或长期未召回的陈旧记忆';
      notify(res.total > 0 ? 'ok' : 'info', res.total > 0 ? '睡眠整理完成' : '睡眠整理完成（无需清理）', summary);
      status.reload();
      onMutated?.();
    } catch (err) {
      notify('error', '睡眠整理失败', toApiError(err).message);
    } finally {
      setCleaning(false);
    }
  };

  const triggerBackfill = async () => {
    if (!botId || backfilling) return;
    setBackfilling(true);
    try {
      const res = await api.runMemoryBackfill(botId, 64);
      if ((res.embedded || 0) > 0) {
        notify(
          'ok',
          '向量回填完成：补算 ' + res.embedded + ' 条',
          (res.model ? res.model : '') + (res.dims ? ' · ' + res.dims + ' 维' : ''),
        );
      } else {
        notify('info', '所有活跃记忆均已向量化，无需补算');
      }
      status.reload();
    } catch (err) {
      notify('error', '向量回填失败', toApiError(err).message);
    } finally {
      setBackfilling(false);
    }
  };

  const cleanupRunMeta = sleep?.lastRun ? runTone(sleep.lastRun.outcome) : null;
  const backfillRunMeta = emb?.lastRun ? runTone(emb.lastRun.outcome) : null;
  const embCoverage = emb && emb.activeMemories > 0
    ? Math.round((emb.embeddedCount / emb.activeMemories) * 100)
    : (emb && emb.enabled ? 100 : 0);

  return (
    <section className="panel">
      <header className="panel-head">
        <div>
          <h2 className="panel-title">睡眠整理与向量增强（Embedding）</h2>
          <p className="panel-desc">
            集中查看与手动触发记忆生命周期清理（过期情景/记忆与陈旧归档）以及 OpenAI 兼容向量增强检索的回填进度。
          </p>
        </div>
        <div className="panel-tools">
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => navigate('/models?tab=embedding')}
          >
            配置 Embedding →
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={status.loading}
            onClick={status.reload}
          >
            刷新
          </button>
        </div>
      </header>

      {status.error && !data ? (
        <div className="panel-pad"><ErrorNote error={status.error} onRetry={status.reload} /></div>
      ) : (
        <div className="panel-body">
          <div className="stack">
            <div className="readouts readouts-3">
              <div className="readout">
                <span className="readout-num mono">{sleep ? sleep.pending.total : '—'}</span>
                <span className="readout-label">睡眠整理待清理</span>
                <span className="readout-sub">
                  {sleep
                    ? '过期情景 ' + sleep.pending.expiredEpisodes
                      + ' · 过期记忆 ' + sleep.pending.expiredMemories
                      + ' · 陈旧 ' + sleep.pending.staleCandidates
                    : '读取中…'}
                </span>
              </div>

              <div className="readout">
                <span className="readout-num mono">
                  {sleep?.lastRun ? fmtRelative(sleep.lastRun.at) : '—'}
                </span>
                <span className="readout-label">最近一次睡眠整理</span>
                <span className="readout-sub">
                  {sleep?.lastRun ? (
                    <>
                      {fmtDateTime(sleep.lastRun.at)} ·{' '}
                      <Badge tone={cleanupRunMeta?.tone ?? 'idle'}>{cleanupRunMeta?.label ?? '已执行'}</Badge>
                    </>
                  ) : '每天自动运行一次，也可下方手动执行'}
                </span>
              </div>

              <div className="readout">
                <span className="readout-num mono">
                  {!emb
                    ? '—'
                    : emb.enabled
                      ? (emb.embeddedCount + ' / ' + emb.activeMemories)
                      : '未启用'}
                </span>
                <span className="readout-label">
                  向量覆盖（Embedding）
                  {emb?.enabled ? ' · ' + embCoverage + '%' : ''}
                </span>
                <span className="readout-sub">
                  {!emb
                    ? '读取中…'
                    : emb.enabled
                      ? (emb.configured
                        ? (truncate(emb.model, 28) + (emb.pendingCount > 0 ? ' · 待补算 ' + emb.pendingCount + ' 条' : ' · 已全部同步'))
                        : '已开关启用，但缺少 baseUrl 或 model')
                      : '当前使用标准档 FTS 检索（零配置可用）'}
                </span>
              </div>
            </div>

            <div className="hint-strip">
              <span className="hint-label">睡眠整理</span>
              <span className="hint-text">
                自动每 24 小时清理过期 L1 情景（当前活跃 {sleep?.activeEpisodes ?? 0} 条）、软归档过期记忆及超过 {sleep?.staleDays ?? 60} 天零召回且重要度 ≤ P{sleep?.maxImportance ?? 2} 的自动提炼记忆（已归档 {sleep?.archivedMemories ?? 0} 条，勾选下方「显示已归档」可随时恢复）。
                {sleep?.lastRun?.reason ? ' 最近记录：' + truncate(sleep.lastRun.reason, 60) + '。' : ''}
              </span>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={cleaning || !botId}
                  onClick={() => void triggerSleepCleanup()}
                >
                  {cleaning ? '整理中…' : '立即睡眠整理'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => navigate('/logs?tab=jobs&job=memory-cleanup')}
                >
                  整理流水 →
                </button>
              </div>
            </div>

            <div className="hint-strip">
              <span className="hint-label">向量增强</span>
              <span className="hint-text">
                {emb?.enabled ? (
                  <>
                    <Badge tone={emb.configured ? 'ok' : 'warn'}>{emb.configured ? '已启用' : '待完善配置'}</Badge>{' '}
                    {emb.configured ? (
                      <>
                        模型 <code className="inline-code mono">{emb.model}</code>
                        {emb.dimensions > 0 ? '（' + emb.dimensions + ' 维）' : ''}
                        {emb.baseUrl ? ' · ' + truncate(emb.baseUrl, 42) : ''}
                        {emb.lastRun ? (
                          <>
                            {' · 最近回填 '}{fmtRelative(emb.lastRun.at)}{' '}
                            <Badge tone={backfillRunMeta?.tone ?? 'idle'}>{backfillRunMeta?.label}</Badge>
                            {emb.lastRun.outcome === 'error' && emb.lastRun.reason ? '（' + truncate(emb.lastRun.reason, 48) + '）' : ''}
                          </>
                        ) : ''}
                      </>
                    ) : (
                      '请先在「模型 → 向量与重排」填写 baseUrl 与 Embedding 模型名。'
                    )}
                  </>
                ) : (
                  <>
                    <Badge tone="idle">未启用</Badge>{' '}
                    开启后可将长期记忆写入本地 SQLite 向量表并启用四维 RRF 混合重排；异常或超时会自动降级为标准档，不阻塞回复。
                    {emb && emb.totalStoredVectors > 0 ? '（本地已有历史向量 ' + emb.totalStoredVectors + ' 条）' : ''}
                  </>
                )}
              </span>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={backfilling || !emb?.enabled || !emb?.configured}
                  title={!emb?.enabled ? '请先在「模型 → 向量与重排」开启向量增强检索' : '立即为待补算记忆生成并落盘向量（单批最多 64 条）'}
                  onClick={() => void triggerBackfill()}
                >
                  {backfilling
                    ? '回填中…'
                    : emb && emb.pendingCount > 0
                      ? '立即向量回填（' + emb.pendingCount + '）'
                      : '立即向量回填'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => navigate('/models?tab=embedding')}
                >
                  模型设置 →
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => navigate('/logs?tab=jobs&job=memory-backfill')}
                >
                  回填流水 →
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
