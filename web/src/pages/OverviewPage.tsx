/**
 * pages/OverviewPage —— 总览：运行读数、机器人运行状态与动作、控制台信息与实时事件。
 *
 * 数据源：/api/state 快照（context 统一维护）+ /api/events SSE。
 * 启停/重启调用 /api/actions/{start-bot|stop-bot|restart-bot}；
 * start 失败时宿主返回 {ok:false}，可读原因来自 bot/status 事件的 error（context.botErrors）。
 */
import { useState } from 'react';

import { api, toApiError } from '../api/client';
import { useApi } from '../state/useApi';
import type { Bot } from '../api/types';
import { BotAvatar } from '../components/BotAvatar';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { StatusDot, qqTone } from '../components/Status';
import { actionFeedback, summarizeActionResult } from '../lib/actions';
import { fmtDateTime, fmtDuration, fmtNumber, fmtTimeSmart, summarizeEvent, truncate } from '../lib/format';
import { botHomePath, navigate } from '../router';
import { useApp } from '../state/AppContext';

type BotAction = 'start' | 'stop' | 'restart';

const ACTION_NAME: Record<BotAction, string> = { start: 'start-bot', stop: 'stop-bot', restart: 'restart-bot' };
const ACTION_VERB: Record<BotAction, string> = { start: '启动', stop: '停止', restart: '重启' };
const RUNNING_STATUS = new Set(['online', 'running', 'ready', 'connected', 'starting']);
const EVENT_LABEL: Record<string, string> = {
  hello: '已连接',
  'bot/status': '机器人状态',
  'job/progress': '任务进度',
  log: '日志',
  message: '事件',
};

function isRunning(status?: string): boolean {
  return RUNNING_STATUS.has((status || '').toLowerCase());
}

export function OverviewPage() {
  const {
    state, stateError, loadingState, reloadState, health, sse, events, setBotId, notify,
    botErrors, getBotError, botId,
  } = useApp();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const sysInfo = useApi((signal) => api.systemInfo(signal), []);

  // 工具档位 + live 提示词规模（概览卡）：只读，失败静默降级
  const toolSummary = useApi(
    (signal) => (botId ? api.toolsForBot(botId, signal) : Promise.resolve(null)),
    [botId],
  );
  const sessionSummary = useApi(
    (signal) => (botId ? api.toolSessions(botId, signal) : Promise.resolve(null)),
    [botId],
  );
  const toolCounts = (() => {
    const items = toolSummary.data?.items ?? [];
    let active = 0;
    let passive = 0;
    for (const item of items) {
      if (item.tier === 'passive') passive += 1;
      else active += 1;
    }
    return { active, passive, total: items.length };
  })();
  const liveSessions = sessionSummary.data?.items ?? [];
  const promptChars = liveSessions.reduce((max, item) => Math.max(max, item.promptChars || 0), 0);
  const declaredMax = liveSessions.reduce((max, item) => Math.max(max, item.declared.length || 0), 0);

  const [pending, setPending] = useState<{ bot: Bot; action: BotAction } | null>(null);
  const bots = (state?.bots ?? []).filter(bot => !botId || bot.id === botId);
  const first = state?.bots.length === 0 && !stateError;
  const runtime = state?.runtime;
  const enabledCount = bots.filter(bot => bot.enabled).length;
  const online = bots.filter(bot => runtime?.bots[bot.id]?.connection?.state === 'connected').length;
  const issues = bots.filter(bot => ['warn', 'danger'].includes(qqTone(runtime?.bots[bot.id]).tone));
  const denied = sysInfo.data?.accessDenied.filter(item => !botId || item.botId === botId) ?? [];
  const recent = events.filter(event => {
    const id = (event.data as {botId?: string} | null)?.botId;
    return !botId || !id || id === botId;
  });
  const uptime = state?.console.uptimeMs ?? health?.uptimeMs;

  const runAction = async (bot: Bot, name: BotAction) => {
    const key = bot.id + ':' + name;
    setBusyAction(key);
    try {
      const result = await api.action(ACTION_NAME[name], { botId: bot.id });
      await reloadState();
      if (result?.ok === false) {
        await new Promise((resolve) => { window.setTimeout(resolve, 400); });
        const sseError = getBotError(bot.id)
          || '机器人状态置为 error，常见原因：未配置 QQ 凭据（appId/appSecret）、网络不可达；详见事件流或插件日志。';
        notify('error', ACTION_VERB[name] + '未成功：' + bot.name, sseError);
      } else {
        notify('ok', ACTION_VERB[name] + '已提交：' + bot.name, summarizeActionResult(result));
      }
    } catch (err) {
      const error = toApiError(err);
      const feedback = actionFeedback(error);
      if (error.unimplemented) {
        notify('info', '动作接口尚未装配（deps.actions 未注入）', 'POST /api/actions/' + ACTION_NAME[name]);
      } else {
        notify('error', ACTION_VERB[name] + '失败：' + feedback.message, feedback.detail);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const diagnose = (bot: Bot) => {
    setBotId(bot.id);
    navigate('/logs?tab=events');
  };

  return (
    <div className="page valley">
      <section className="valley-hero">
        <h1>运行总览</h1>
        <p>{!state ? '正在读取状态' : sse !== 'live' || stateError ? '同步中断 · 显示上次快照'
          : bots.length ? online + ' 台 QQ 在线 · ' + enabledCount + ' 台已启用' : '从第一台机器人开始'}</p>
        <button type="button" className="btn" onClick={() => navigate('/bots?setup=1')}>{first ? '接入第一台机器人' : '＋ 新建机器人'}</button>
      </section>
      {stateError && <ErrorNote error={stateError} onRetry={() => void reloadState()} />}
      <ConfirmDialog open={!!pending} title={pending ? ACTION_VERB[pending.action] + '「' + pending.bot.name + '」' : ''}
        message="当前连接会断开，正在处理的消息可能无法回复。" busy={!!busyAction}
        onCancel={() => setPending(null)} onConfirm={() => {
          if (pending) void runAction(pending.bot, pending.action);
          setPending(null);
        }} />

      {sysInfo.data?.access.open ? (
        <div className="note note-error">
          <span className="note-title">访问策略为 open</span>
          <span className="note-text">当前允许任意私聊或群聊驱动本机 Agent，建议切回白名单模式。</span>
          <button type="button" className="btn btn-sm" onClick={() => navigate('/system?tab=security')}>去调整 →</button>
        </div>
      ) : null}

      <div className="valley-grid">
        <section className="panel fleet">
          <header className="panel-head">
            <h2 className="panel-title">机器人状态 · {bots.length}</h2>
            <button className="btn btn-sm btn-ghost" onClick={() => navigate('/bots')}>管理机器人 →</button>
          </header>
          {!state && loadingState ? <p className="panel-pad">正在加载…</p> : !bots.length && !stateError ?
            <EmptyState compact title="还没有机器人" description="准备好 QQ 应用的 AppID 和 AppSecret，保存后再核对访问范围与回复设置。" /> : null}
          {[...issues, ...bots.filter(bot => !issues.includes(bot))].map(bot => {
            const run = runtime?.bots[bot.id];
            const connection = run?.connection;
            const info = qqTone(run);
            const running = isRunning(run?.status);
            const action = running ? 'stop' : 'start';
            return (
              <div key={bot.id} className="fleet-row">
                <BotAvatar botId={bot.id} />
                <div className="cell-stack">
                  <a className="bot-home-link" href={'#' + botHomePath(bot.id, true)}>{bot.name}</a>
                  <span className="cell-sub">{bot.enabled ? '已启用' : '已停用'} · {bot.appId || '未配置 AppID'}</span>
                  {botErrors[bot.id] && <span className="cell-error">{truncate(botErrors[bot.id], 50)}</span>}
                </div>
                <div className="cell-stack">
                  <span className="cell-inline"><StatusDot tone={info.tone} />{info.label}</span>
                  <span className="cell-sub">{connection?.state === 'connected'
                    ? connection.pingMs == null ? '暂无心跳数据' : '心跳 ' + connection.pingMs + ' ms'
                    : connection?.reconnects ? '已发起重连 ' + connection.reconnects + ' 次' : null}</span>
                </div>
                <div className="row-actions">
                  {!running && !bot.enabled && bot.hasSecret && bot.appId
                    ? <a className="btn btn-sm" href={'#' + botHomePath(bot.id) + '&setup=1'}>继续接入</a>
                    : <button className="btn btn-sm" disabled={!!busyAction || (!running && !bot.enabled)}
                    onClick={() => running ? setPending({ bot, action }) : void runAction(bot, action)}>{ACTION_VERB[action]}</button>}
                  {running && <button className="btn btn-sm btn-ghost" disabled={!!busyAction} onClick={() => setPending({ bot, action: 'restart' })}>重启</button>}
                  <button className="btn btn-sm btn-ghost" onClick={() => { setBotId(bot.id); navigate('/profiles'); }}>配置</button>
                </div>
              </div>
            );
          })}
        </section>
        <section className="panel priorities">
          <header className="panel-head"><h2 className="panel-title">待处理</h2></header>
          {issues.map(bot => {
            const run = runtime?.bots[bot.id];
            const code = run?.connection?.lastCloseCode;
            return <button key={bot.id} className="valley-task" onClick={() => diagnose(bot)}>
              <strong>{bot.name} · {qqTone(run).label}</strong>
              <span>{code === 1006 ? '连接异常中断' : code ? '断开代码 ' + code : '查看连接事件'} →</span>
            </button>;
          })}
          {denied.length > 0 && <button className="valley-task access" onClick={() => navigate('/logs?tab=diag')}>
            <strong>{denied.length} 条访问拦截</strong><span>核对访问白名单 →</span>
          </button>}
          {!denied.length && !issues.length && <p className="panel-pad">{!state || !sysInfo.data || stateError || sse !== 'live' ? '等待状态同步' : '暂无待处理事项'}</p>}
        </section>
      </div>
      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">最近动态</h2>
            <p className="panel-desc">最近 {Math.min(6, recent.length)} 条控制台事件</p>
          </div>
          <div className="panel-tools">
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => navigate('/logs')}>全部日志 →</button>
          </div>
        </header>
        <div className="panel-body flush">
          {recent.length === 0 ? (
            <div className="panel-pad">
              <EmptyState compact title="暂无事件" description="机器人状态、日志与任务进度会出现在这里。" endpoint="GET /api/events" />
            </div>
          ) : (
            <ul className="event-list">
              {recent.slice(0, 6).map((event) => {
                const summary = summarizeEvent(event.data);
                return (
                  <li className="event-item" key={event.seq}>
                    <span className="event-time mono">{fmtTimeSmart(event.at)}</span>
                    <span className="event-kind">
                      <span className="tag event-tag">{EVENT_LABEL[event.event] || event.event}</span>
                    </span>
                    <span className="event-text" title={summary}>{truncate(summary || '（无负载）', 90)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>
      <details className="valley-details">
        <summary>会话与工具读数</summary>
        <div className="readouts readouts-3">
          <div className="readout">
            <span className="readout-num mono">{toolSummary.data ? fmtNumber(toolCounts.active) + ' / ' + fmtNumber(toolCounts.passive) : '—'}</span>
            <span className="readout-label">工具档位（常驻 / 按需）</span>
            <span className="readout-sub">
              {toolSummary.data
                ? '共 ' + toolCounts.total + ' 个工具；按需默认不声明，触发词或 qqbot_enable 点亮'
                : '选择机器人后读取该 bot 默认配置档的工具分布'}
            </span>
          </div>
          <div className="readout">
            <span className="readout-num mono">{liveSessions.length > 0 ? fmtNumber(promptChars) : '—'}</span>
            <span className="readout-label">系统提示词（字符）</span>
            <span className="readout-sub">
              {liveSessions.length > 0
                ? '取当前 live 会话最大值；本次声明工具最多 ' + declaredMax + ' 个'
                : '没有 live 会话（机器人未启动或还没收到消息）'}
            </span>
          </div>
          <div className="readout">
            <span className="readout-num mono">{fmtNumber(liveSessions.length)}</span>
            <span className="readout-label">Live 会话</span>
            <span className="readout-sub">
              {liveSessions.length > 0
                ? '按 peer 隔离；点「会话诊断」看激活详情'
                : '发一条消息或 /new 后出现'}
            </span>
          </div>
        </div>
      </details>
      <div className="row-actions">
        <button className="btn btn-sm" onClick={() => navigate('/logs?tab=audit')}>变更审计</button>
        <span className="cell-sub">{state?.console.host || '本机'} · v{state?.console.version || health?.version || '—'} · 已运行 {fmtDuration(uptime)}</span>
      </div>
      <p className="page-foot mono">
        控制台启动于 {fmtDateTime(state?.console.startedAt)} · 存在 SSE 事件时快照自动刷新
      </p>
    </div>
  );
}
