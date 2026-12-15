/**
 * pages/LogsPage —— 系统 → 日志与诊断（统一中心）。
 *
 * 将原有的「运行日志」与「审计日志」整合为单一入口，按排查心智组织为 5 个 Tab：
 *  1. 后台任务（持久化 job_runs：记忆提炼 / 向量回填 / 睡眠整理历史流水，回溯为什么未写入）
 *  2. 变更审计（持久化 audit：登录 / 配置 / 数据变更留痕，支持结构化变更前后 Diff）
 *  3. 实时事件（SSE /api/events 内存流）
 *  4. QQ 入站调试（网关原始 payload vs 处理后文本双栏对照）
 *  5. 拦截与诊断（访问拦截内存记录 + 一键加白 + 运行环境诊断）
 */
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import { api, toApiError } from '../api/client';
import type { SseEvent, SystemInfo, SystemSettingsPayload } from '../api/types';
import { BotContext } from '../components/BotContext';
import { AuditPanel } from '../components/AuditPanel';
import { CopyButton } from '../components/CopyButton';
import { Drawer } from '../components/Drawer';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { JobRunsPanel } from '../components/JobRunsPanel';
import { PageHeader } from '../components/PageHeader';
import { Badge, StatusDot, qqTone, type Tone } from '../components/Status';
import { Tabs } from '../components/Tabs';
import { copyToClipboard } from '../lib/clipboard';
import { fmtBytes, fmtDateTime, fmtDuration, fmtTimeSmart, prettyJson, summarizeEvent, truncate } from '../lib/format';
import { currentQuery, navigate } from '../router';
import { useApp, type InboundTrace } from '../state/AppContext';
import { useApi } from '../state/useApi';

type LogTab = 'jobs' | 'audit' | 'events' | 'inbound' | 'diag';
type LogLevel = 'error' | 'warn' | 'info' | 'debug';
type OutcomeFilter = 'all' | 'delivered' | 'skipped' | 'command' | 'blocked';

const LEVELS: LogLevel[] = ['error', 'warn', 'info', 'debug'];

const EVENT_LABEL: Record<string, string> = {
  hello: '已连接',
  'bot/status': '机器人状态',
  'qq/turn': 'QQ 回合',
  'job/progress': '任务进度',
  log: '日志',
  message: '事件',
};

const OUTCOME_META: Record<string, { label: string; tone: Tone }> = {
  delivered: { label: '已送达 Agent', tone: 'ok' },
  buffered: { label: '频率缓冲', tone: 'warn' },
  skipped: { label: '频率跳过', tone: 'idle' },
  command: { label: '命令处理', tone: 'info' },
  blocked: { label: '访问拦截', tone: 'danger' },
  filtered: { label: '去重/回声过滤', tone: 'idle' },
  empty: { label: '空内容忽略', tone: 'idle' },
  stopped: { label: '中间件终止', tone: 'warn' },
  error: { label: '处理异常', tone: 'danger' },
};

function eventBotId(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const record = data as Record<string, unknown>;
  return typeof record.botId === 'string' ? record.botId : '';
}

const turnLabels: Record<string, string> = {
  unknown: '送达未知', failed: '发送失败或中断', withoutReceipt: '发送无回执',
  incomplete: '回合未正常完成', mixed: '混合输入已隔离', noText: '无文本发送记录', receipt: '已取得回执',
};

function eventSummary(event: SseEvent) {
  if (event.event !== 'qq/turn') return summarizeEvent(event.data);
  const result = (event.data as { result?: string } | null)?.result;
  return turnLabels[result || ''] ?? '回合结果未知';
}

function resolveLogLevel(payload: SystemSettingsPayload | null): LogLevel {
  if (!payload) return 'info';
  if (payload.values.debug === true) return 'debug';
  const raw = String(payload.values['log.level'] || 'info').toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') return raw;
  return 'info';
}

function Kv({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="kv-row">
      <dt>{label}</dt>
      <dd className={mono ? 'mono' : undefined}>{children}</dd>
    </div>
  );
}

function parseTabFromQuery(): LogTab {
  const value = currentQuery().get('tab');
  if (value === 'jobs' || value === 'audit' || value === 'events' || value === 'inbound' || value === 'diag') return value;
  // 兼容旧链接 /logs?tab=denied
  if (value === 'denied') return 'diag';
  return 'jobs';
}

function InboundTraceCard({
  trace,
  botName,
  onCopy,
}: {
  trace: InboundTrace;
  botName: string;
  onCopy: (text: string, label: string) => void;
}) {
  const [rightMode, setRightMode] = useState<'processed' | 'sanitized'>('processed');
  const outcome = OUTCOME_META[trace.outcome] || { label: trace.outcome || '未知', tone: 'idle' as Tone };
  const rawJson = useMemo(() => prettyJson(trace.raw), [trace.raw]);
  const hasSanitizedDiff = Boolean(
    trace.sanitizedContent && trace.processedText && trace.sanitizedContent !== trace.processedText,
  );
  const shownProcessed = rightMode === 'sanitized'
    ? trace.sanitizedContent
    : (trace.processedText || trace.sanitizedContent);
  const rightEmptyHint = trace.outcome === 'blocked'
    ? '（在访问控制层被拦截，未进入清洗与组装流程）'
    : trace.outcome === 'filtered'
      ? '（被去重或自回声过滤，未进入后续流程）'
      : '（无文本输出）';

  return (
    <article className="inbound-trace-card">
      <header className="inbound-trace-head">
        <div className="inbound-trace-meta">
          <span className="mono muted">{fmtDateTime(trace.at)}</span>
          <Badge tone="info" mono>{trace.eventType || trace.kind || 'MESSAGE'}</Badge>
          {trace.messageType !== null ? <Badge tone="idle" mono>type={trace.messageType}</Badge> : null}
          <Badge tone={outcome.tone}>
            {outcome.label}{trace.outcomeReason ? ' · ' + trace.outcomeReason : ''}
          </Badge>
          {botName ? <span className="muted">{botName}</span> : null}
          {trace.senderName || trace.senderId ? (
            <span className="mono muted" title={trace.senderId}>
              发送者：{trace.senderName || truncate(trace.senderId, 14)}
            </span>
          ) : null}
          {trace.groupOpenid ? (
            <span className="mono muted" title={trace.groupOpenid}>
              群：{truncate(trace.groupOpenid, 14)}
            </span>
          ) : null}
        </div>
        <div className="row-actions">
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => onCopy(rawJson, '网关原始 JSON')}>
            复制源 JSON
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={!shownProcessed}
            onClick={() => onCopy(shownProcessed, '处理后文本')}
          >
            复制处理后文本
          </button>
        </div>
      </header>

      <div className="inbound-compare">
        <div className="inbound-pane">
          <div className="inbound-pane-head">
            <span className="inbound-pane-title">网关源消息（Raw Payload）</span>
            <span className="mono muted">{trace.rawContent ? 'content ' + trace.rawContent.length + ' 字符' : '无 content 文本'}</span>
          </div>
          <pre className="inbound-pane-pre mono">{rawJson}</pre>
        </div>

        <div className="inbound-pane">
          <div className="inbound-pane-head">
            <span className="inbound-pane-title">
              {rightMode === 'sanitized'
                ? '清洗后正文（contentSanitizer）'
                : trace.outcome === 'delivered'
                  ? '处理后文本（送达 Agent）'
                  : '处理后文本（组装预览）'}
            </span>
            {hasSanitizedDiff ? (
              <div className="segmented" role="group" aria-label="切换处理后视图">
                <button
                  type="button"
                  className={'seg-btn' + (rightMode === 'processed' ? ' active' : '')}
                  onClick={() => setRightMode('processed')}
                >最终组装</button>
                <button
                  type="button"
                  className={'seg-btn' + (rightMode === 'sanitized' ? ' active' : '')}
                  onClick={() => setRightMode('sanitized')}
                >清洗正文</button>
              </div>
            ) : (
              <span className="mono muted">{shownProcessed ? shownProcessed.length + ' 字符' : '0 字符'}</span>
            )}
          </div>
          <pre className="inbound-pane-pre mono">{shownProcessed || rightEmptyHint}</pre>
        </div>
      </div>
    </article>
  );
}

export function LogsPage() {
  const {
    state, botId, bots, sse, events, clearEvents, inboundTraces, clearInboundTraces, notify,
  } = useApp();
  const selected = state?.runtime.bots[botId];
  const connection = selected?.connection;

  const [inspect, setInspect] = useState(false);
  const [tab, setTab] = useState<LogTab>(parseTabFromQuery);
  const [queryJob, setQueryJob] = useState(() => currentQuery().get('job') || '');
  const [queryPeer, setQueryPeer] = useState(() => currentQuery().get('peer') || '');
  const [eventKind, setEventKind] = useState<string>('all');
  const [keyword, setKeyword] = useState('');
  const [inboundFilter, setInboundFilter] = useState<OutcomeFilter>('all');
  const [inboundSearch, setInboundSearch] = useState('');
  const [selectedEvent, setSelectedEvent] = useState<SseEvent | null>(null);
  useEffect(() => { setSelectedEvent(null); }, [botId]);
  const [savingLevel, setSavingLevel] = useState(false);
  const [busyKey, setBusyKey] = useState('');

  // 响应同页 hash 查询参数切换（例如从 /audit 重定向或其它页带 ?tab=...&peer=... 跳转）
  useEffect(() => {
    const onHash = () => {
      const q = currentQuery();
      if (q.has('tab')) setTab(parseTabFromQuery());
      setQueryJob(q.get('job') || '');
      setQueryPeer(q.get('peer') || '');
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const info = useApi((signal) => api.systemInfo(signal), []);
  const settings = useApi((signal) => api.systemSettings(signal), []);
  const systemInfo: SystemInfo | null = info.data;
  const currentLevel = resolveLogLevel(settings.data);

  const botNameById = useMemo(() => new Map(bots.map((item) => [item.id, item.name])), [bots]);

  const switchLevel = async (next: LogLevel) => {
    if (savingLevel || next === currentLevel) return;
    setSavingLevel(true);
    try {
      await api.saveSystemSettings({ 'log.level': next, debug: next === 'debug' });
      settings.reload();
      notify('ok', '日志级别已切换为 ' + next, next === 'debug' ? '已开启入站原始报文与处理后文本捕获' : undefined);
    } catch (err) {
      notify('error', '切换日志级别失败', toApiError(err).message);
    } finally {
      setSavingLevel(false);
    }
  };

  // ── 1. 实时事件过滤 ──────────────────────────────────────
  const filteredEvents = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return events.filter((event) => {
      if (botId) {
        const eb = eventBotId(event.data);
        if (eb && eb !== botId) return false;
      }
      if (eventKind !== 'all') {
        if (eventKind === 'other') {
          if (['bot/status', 'job/progress', 'log', 'qq/turn'].includes(event.event)) return false;
        } else if (event.event !== eventKind) {
          return false;
        }
      }
      if (q !== '') {
        const hay = (event.event + ' ' + eventSummary(event) + ' ' + JSON.stringify(event.data ?? '')).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [events, botId, eventKind, keyword]);

  // ── 2. QQ 入站调试过滤 ───────────────────────────────────
  const filteredTraces = useMemo(() => {
    const q = inboundSearch.trim().toLowerCase();
    return inboundTraces.filter((trace) => {
      if (botId && trace.botId && trace.botId !== botId) return false;
      if (inboundFilter === 'delivered' && trace.outcome !== 'delivered') return false;
      if (inboundFilter === 'skipped' && trace.outcome !== 'buffered' && trace.outcome !== 'skipped' && trace.outcome !== 'empty') return false;
      if (inboundFilter === 'command' && trace.outcome !== 'command') return false;
      if (inboundFilter === 'blocked' && trace.outcome !== 'blocked' && trace.outcome !== 'filtered') return false;
      if (q !== '') {
        const hay = [
          trace.eventType, trace.senderName, trace.senderId, trace.groupOpenid,
          trace.rawContent, trace.sanitizedContent, trace.processedText, trace.outcomeReason,
          JSON.stringify(trace.raw ?? ''),
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [inboundTraces, botId, inboundFilter, inboundSearch]);

  // ── 3. 访问拦截记录过滤 ──────────────────────────────────
  const deniedList = useMemo(() => {
    const all = systemInfo?.accessDenied ?? [];
    return botId ? all.filter((item) => item.botId === botId) : all;
  }, [systemInfo, botId]);

  const allowOpenid = async (item: { openid: string; botId: string; kind: 'c2c' | 'group' }) => {
    const key = item.openid + '|' + item.botId + '|' + item.kind;
    setBusyKey(key);
    try {
      const result = await api.action('access-allow', { botId: item.botId, kind: item.kind, openid: item.openid });
      const restarted = result && result.restarted === true;
      notify('ok', '已加入白名单', item.openid + (restarted ? ' · 已重启机器人' : ' · 重启对应机器人后生效'));
      info.reload();
    } catch (err) {
      notify('error', '加入白名单失败', toApiError(err).message);
    } finally {
      setBusyKey('');
    }
  };

  const copyText = async (value: string, label: string) => {
    const ok = await copyToClipboard(value);
    if (ok) notify('ok', '已复制' + label);
    else notify('error', '剪贴板不可用，请手动选中复制');
  };

  const copyDiagnostics = async () => {
    if (!systemInfo) return;
    const lines = [
      'QQBot Buddy ' + systemInfo.version + ' · dsh ' + (systemInfo.node ? 'node ' + systemInfo.node : ''),
      'platform=' + systemInfo.platform + '/' + systemInfo.arch + ' pid=' + systemInfo.pid,
      'workspace=' + systemInfo.workspace.root + ' (dsh=' + systemInfo.workspace.dshCwd + ')',
      'dataDir=' + systemInfo.paths.dataDir,
      'db=' + fmtBytes(systemInfo.db.totalBytes) + ' tables=' + Object.entries(systemInfo.db.tables).map(([k, v]) => k + ':' + (v ?? '-')).join(','),
      'console=' + (systemInfo.console.url || (systemInfo.console.host + ':' + systemInfo.console.port)) + ' loopback=' + String(!systemInfo.console.nonLoopback),
      'access: c2c=' + systemInfo.access.c2cMode + ' (' + systemInfo.access.c2cCount + ') group=' + systemInfo.access.groupMode + ' (' + systemInfo.access.groupCount + ')',
      'log.level=' + currentLevel + ' bots=' + systemInfo.bots.length + ' uptime=' + fmtDuration(systemInfo.uptimeMs),
    ];
    await copyText(lines.join('\n'), '诊断信息（已脱敏）');
  };

  const tabs = [
    { id: 'jobs', label: '后台任务' },
    { id: 'audit', label: '变更审计' },
    { id: 'events', label: '实时事件', count: filteredEvents.length },
    { id: 'inbound', label: 'QQ 入站调试', count: filteredTraces.length },
    { id: 'diag', label: '拦截与诊断', count: deniedList.length > 0 ? deniedList.length : undefined },
  ];

  const retainDays = systemInfo?.deploy?.auditRetainDays;

  return (
    <div className="page">
      <PageHeader
        title="日志与诊断"
        description="统一查看持久化后台任务流水（记忆提炼/回填/整理）、配置与数据变更审计（含前后 Diff）、实时事件流、入站报文对照与运行诊断。"
        meta={(
          <span className="cell-inline">
            <StatusDot tone={sse === 'live' ? 'ok' : sse === 'connecting' ? 'warn' : 'danger'} pulse={sse === 'live'} />
            <span className="muted">{sse === 'live' ? 'SSE 实时连接' : sse === 'connecting' ? '事件流连接中' : '事件流已断开'}</span>
            {botId ? <Badge tone="info">筛选：{botNameById.get(botId) || botId}</Badge> : null}
          </span>
        )}
        actions={(
          <div className="row-actions">
            <span className="toolbar-label">日志级别</span>
            <div className="segmented" role="group" aria-label="插件日志级别">
              {LEVELS.map((level) => (
                <button
                  key={level}
                  type="button"
                  className={'seg-btn mono' + (currentLevel === level ? ' active' : '')}
                  disabled={savingLevel}
                  onClick={() => void switchLevel(level)}
                >
                  {level}
                </button>
              ))}
            </div>
            <button type="button" className="btn btn-ghost" onClick={() => { info.reload(); settings.reload(); }}>刷新</button>
          </div>
        )}
      />

      <div className="sys-tabs">
        <Tabs items={tabs} value={tab} onChange={(id) => setTab(id as LogTab)} />
      </div>

      {tab === 'jobs' ? (
        <JobRunsPanel key={botId} initialJob={queryJob} initialPeer={queryPeer} retainDays={retainDays} />
      ) : null}

      {tab === 'audit' ? (
        <AuditPanel retainDays={retainDays} />
      ) : null}

      {tab === 'events' ? (
        <section className="panel">
          {botId && <div className="panel-body">
            <h2 className="panel-title">{botNameById.get(botId) || botId} · {qqTone(selected).label}{sse !== 'live' && '（上次快照）'}</h2>
            <p className="panel-desc">
              上次连通 {connection?.lastConnectedAt ? fmtDateTime(connection.lastConnectedAt) : '暂无数据'}
              {' · '}重连 {connection?.reconnects ?? '—'} 次
              {' · '}上次断开代码 {connection?.lastCloseCode ?? '—'}
              {' · '}心跳 {connection?.pingMs == null ? '暂无数据' : connection.pingMs + ' ms'}
              {connection?.lastHeartbeatAt && '（' + fmtDateTime(connection.lastHeartbeatAt) + '）'}
            </p>
            <button type="button" className="btn btn-sm" aria-expanded={inspect} onClick={() => setInspect(!inspect)}>
              {inspect ? '收起回合诊断' : '查看回合诊断'}
            </button>
            {inspect && <BotContext key={botId} botId={botId} />}
          </div>}
          <header className="panel-head">
            <div>
              <h2 className="panel-title">实时事件流</h2>
              <p className="panel-desc">来自 /api/events（最多保留 200 条）；选择 QQ 回合查看对应步骤和发送结果。</p>
            </div>
            <div className="panel-tools">
              <select
                className="input select-compact"
                value={eventKind}
                onChange={(event) => setEventKind(event.target.value)}
                aria-label="按事件类型筛选"
              >
                <option value="all">全部类型</option>
                <option value="bot/status">机器人状态</option>
                <option value="job/progress">任务进度</option>
                <option value="qq/turn">QQ 回合</option>
                <option value="log">日志</option>
                <option value="other">其他</option>
              </select>
              <label className="toolbar-search">
                <span className="search-icon" aria-hidden="true">⌕</span>
                <input
                  className="input search-input"
                  data-search-input
                  placeholder="搜索事件内容"
                  value={keyword}
                  onChange={(event) => setKeyword(event.target.value)}
                />
              </label>
              <button type="button" className="btn btn-sm btn-ghost" disabled={events.length === 0} onClick={clearEvents}>清空</button>
            </div>
          </header>
          <div className="panel-body flush">
            {filteredEvents.length === 0 ? (
              <div className="panel-pad">
                <EmptyState
                  title={events.length === 0 ? '暂无实时事件' : '没有匹配的事件'}
                  description={events.length === 0 ? '机器人启停、任务进度与调试日志会实时推送到这里。' : '尝试清空筛选或切换顶栏机器人。'}
                  action={(keyword || eventKind !== 'all') ? (
                    <button type="button" className="btn btn-sm" onClick={() => { setKeyword(''); setEventKind('all'); }}>重置筛选</button>
                  ) : undefined}
                />
              </div>
            ) : (
              <ul className="event-list">
                {filteredEvents.map((event) => {
                  const summary = eventSummary(event);
                  const eb = eventBotId(event.data);
                  return (
                    <li
                      className="event-item event-item-clickable"
                      key={event.seq}
                      role="button"
                      tabIndex={0}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedEvent(event); }
                      }}
                      onClick={() => setSelectedEvent(event)}
                    >
                      <span className="event-time mono">{fmtTimeSmart(event.at)}</span>
                      <span className="event-kind">
                        <span className="tag event-tag">{EVENT_LABEL[event.event] || event.event}</span>
                      </span>
                      {eb ? <span className="mono muted">{botNameById.get(eb) || eb}</span> : null}
                      <span className="event-text" title={summary}>{truncate(summary || '（无负载）', 140)}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      ) : null}

      {tab === 'inbound' ? (
        <div className="sys-stack">
          {currentLevel !== 'debug' ? (
            <div className="note note-pending">
              <span className="note-title">当前日志级别为 {currentLevel}</span>
              <span className="note-text">QQ 网关原始报文与处理后文本只在 debug 级别下捕获。排查消息内容、卡片、引用或合并转发解析问题时可一键开启，用完切回 info。</span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={savingLevel}
                onClick={() => void switchLevel('debug')}
              >开启 debug 日志</button>
            </div>
          ) : null}

          <section className="panel">
            <header className="panel-head">
              <div>
                <h2 className="panel-title">QQ 网关入站源消息 vs 处理后文本</h2>
                <p className="panel-desc">
                  在中间件最前端捕获网关下发的原始 payload（所有消息类型均记录），并与清洗/组装后的文本双栏对照；最近 {filteredTraces.length} / 50 条（最新在前）。
                </p>
              </div>
              <div className="panel-tools">
                <select
                  className="input select-compact"
                  value={inboundFilter}
                  onChange={(event) => setInboundFilter(event.target.value as OutcomeFilter)}
                  aria-label="按处理结果筛选"
                >
                  <option value="all">全部结果</option>
                  <option value="delivered">已送达 Agent</option>
                  <option value="skipped">缓冲 / 跳过</option>
                  <option value="command">命令处理</option>
                  <option value="blocked">拦截 / 过滤</option>
                </select>
                <label className="toolbar-search">
                  <span className="search-icon" aria-hidden="true">⌕</span>
                  <input
                    className="input search-input"
                    data-search-input
                    placeholder="搜索源报文 / 文本 / 发送者"
                    value={inboundSearch}
                    onChange={(event) => setInboundSearch(event.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={inboundTraces.length === 0}
                  onClick={clearInboundTraces}
                >清空</button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={filteredTraces.length === 0}
                  onClick={() => void copyText(prettyJson(filteredTraces), '全部入站调试记录')}
                >复制全部</button>
              </div>
            </header>
            <div className="panel-pad">
              {filteredTraces.length === 0 ? (
                <EmptyState
                  title={inboundTraces.length === 0 ? '暂无入站调试记录' : '没有匹配的入站记录'}
                  description={inboundTraces.length === 0
                    ? '将日志级别切换为 debug，再向机器人发送任意私聊/群消息、图片、卡片、引用或合并转发即可实时看到网关原始 JSON 与处理后文本对照。'
                    : '尝试重置筛选或清空搜索关键词。'}
                  action={(inboundSearch || inboundFilter !== 'all') ? (
                    <button type="button" className="btn btn-sm" onClick={() => { setInboundSearch(''); setInboundFilter('all'); }}>重置筛选</button>
                  ) : undefined}
                />
              ) : (
                <div className="inbound-trace-list">
                  {filteredTraces.map((trace) => (
                    <InboundTraceCard
                      key={trace.id}
                      trace={trace}
                      botName={botNameById.get(trace.botId) || trace.botId}
                      onCopy={(text, label) => void copyText(text, label)}
                    />
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      ) : null}

      {tab === 'diag' ? (
        <div className="sys-stack">
          <section className="panel">
            <header className="panel-head">
              <div>
                <h2 className="panel-title">访问拦截诊断</h2>
                <p className="panel-desc">按机器人、来源类型和 openid 汇总，显示最近一次拦截原因。宿主重启后记录清空。</p>
              </div>
              <div className="panel-tools">
                {systemInfo ? (
                  <span className="muted">
                    私聊 {systemInfo.access.c2cMode}（{systemInfo.access.c2cCount}）· 群聊 {systemInfo.access.groupMode}（{systemInfo.access.groupCount}）
                  </span>
                ) : null}
                <button type="button" className="btn btn-sm" onClick={() => navigate('/system?tab=security')}>
                  安全与访问设置 →
                </button>
              </div>
            </header>
            <div className="panel-pad">
              {info.error ? <ErrorNote error={info.error} onRetry={info.reload} compact /> : null}
              {deniedList.length > 0 ? (
                <div className="sys-denied-list">
                  {deniedList.map((item) => {
                    const key = item.openid + '|' + item.botId + '|' + item.kind;
                    const name = botNameById.get(item.botId) || item.botId;
                    const scope = item.kind === 'group' ? '群聊' : '私聊';
                    const reason = item.reason || '';
                    const explanation = reason === 'allowlist is empty' ? '白名单为空'
                      : reason.startsWith('not in allowlist') ? '来源未列入白名单'
                      : reason === 'scope disabled by policy' ? '该类消息已停用'
                      : reason.startsWith('denied by deny-list') ? '命中拒绝名单' : '未提供可识别的原因';
                    return (
                      <details className="detail-section" key={key}>
                        <summary style={{ cursor: 'pointer', overflowWrap: 'anywhere', paddingBlock: 10 }}>
                          {name} · {scope} · 拦截 {item.count} 次 · {fmtTimeSmart(item.at)}
                          <span className="mono muted"> {item.openid}</span>
                        </summary>
                        <dl className="ctx-flow">
                          <div><dt>接收</dt><dd>已收到 · {fmtDateTime(item.at)}</dd></div>
                          <div><dt>访问判断</dt><dd>已拦截 · {explanation}</dd></div>
                          <div><dt>模型</dt><dd>未执行</dd></div>
                          <div><dt>QQ 发送</dt><dd>未执行</dd></div>
                        </dl>
                        <p className="field-help" style={{ overflowWrap: 'anywhere' }}>
                          加入全局{scope}白名单会影响所有使用该名单的机器人。系统会尝试重启「{name}」，其他机器人下次启动时生效。已拦截的消息不会补发。
                          {(reason === 'scope disabled by policy' || reason.startsWith('denied by deny-list')) && ' 仅添加白名单无法解除这类拦截，请核对访问设置。'}
                        </p>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busyKey !== ''}
                          onClick={() => void allowOpenid(item)}
                        >{busyKey === key ? '处理中…' : '加入白名单'}</button>
                      </details>
                    );
                  })}
                </div>
              ) : (
                <EmptyState
                  title="暂无访问拦截记录"
                  description="最近的拦截记录中没有匹配当前筛选的来源。"
                  compact
                />
              )}
            </div>
          </section>

          <section className="panel">
            <header className="panel-head">
              <div>
                <h2 className="panel-title">运行环境与路径</h2>
                <p className="panel-desc">只读诊断信息；复制结果已自动脱敏（不含 appSecret / token / 完整 openid）。</p>
              </div>
              <div className="panel-tools">
                <button type="button" className="btn btn-sm btn-primary" disabled={!systemInfo} onClick={() => void copyDiagnostics()}>
                  复制诊断信息
                </button>
              </div>
            </header>
            <div className="panel-pad">
              {info.error ? <ErrorNote error={info.error} onRetry={info.reload} /> : (
                <dl className="kv">
                  <Kv label="插件版本" mono>{systemInfo?.version || '—'}</Kv>
                  <Kv label="Node / 平台" mono>{systemInfo?.node || '—'} · {systemInfo?.platform || '—'}/{systemInfo?.arch || '—'}</Kv>
                  <Kv label="PID" mono>{systemInfo?.pid ?? '—'}</Kv>
                  <Kv label="启动时间">
                    {fmtDateTime(systemInfo?.startedAt)}
                    <span className="muted"> · 已运行 {fmtDuration(systemInfo?.uptimeMs)}</span>
                  </Kv>
                  <Kv label="工作区根目录" mono>{systemInfo?.workspace.root || '—'}</Kv>
                  <Kv label="数据目录" mono>{systemInfo?.paths.dataDir || '—'}</Kv>
                  <Kv label="数据库体积" mono>
                    {fmtBytes(systemInfo?.db.totalBytes ?? 0)}
                    <span className="muted">（DB {fmtBytes(systemInfo?.db.bytes ?? 0)} + WAL {fmtBytes(systemInfo?.db.walBytes ?? 0)}）</span>
                  </Kv>
                  <Kv label="控制台地址" mono>{systemInfo?.console.url || ((systemInfo?.console.host || '') + ':' + (systemInfo?.console.port ?? ''))}</Kv>
                  <Kv label="QQ API" mono>{systemInfo?.env.qqbotBaseUrl || '默认 https://api.bot.qq.com'}</Kv>
                  <Kv label="当前日志级别"><Badge tone={currentLevel === 'debug' ? 'warn' : 'info'} mono>{currentLevel}</Badge></Kv>
                </dl>
              )}
            </div>
          </section>
        </div>
      ) : null}

      <Drawer
        open={selectedEvent !== null}
        title={selectedEvent ? (EVENT_LABEL[selectedEvent.event] || selectedEvent.event) : '事件详情'}
        subtitle={selectedEvent ? fmtDateTime(selectedEvent.at) : undefined}
        onClose={() => setSelectedEvent(null)}
        footer={selectedEvent && selectedEvent.event !== 'qq/turn' ? (
          <CopyButton text={prettyJson(selectedEvent.data)} label="复制 JSON" />
        ) : undefined}
      >
        {selectedEvent ? (
          <div className="sys-stack">
            <dl className="kv">
              <Kv label="事件名" mono>{selectedEvent.event}</Kv>
              <Kv label="时间" mono>{fmtDateTime(selectedEvent.at)}</Kv>
              {eventBotId(selectedEvent.data) ? (
                <Kv label="机器人" mono>{eventBotId(selectedEvent.data)}</Kv>
              ) : null}
            </dl>
            {selectedEvent.event === 'qq/turn' ? (
              <BotContext key={selectedEvent.seq} botId={eventBotId(selectedEvent.data)}
                turnRef={String((selectedEvent.data as { ref?: string })?.ref || '')} />
            ) : <pre className="event-diagnostic-json mono">{prettyJson(selectedEvent.data)}</pre>}
          </div>
        ) : null}
      </Drawer>
    </div>
  );
}
