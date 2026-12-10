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
import { DataTable, type Column } from '../components/DataTable';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { PageHeader } from '../components/PageHeader';
import { Badge, StatusDot, runtimeTone } from '../components/Status';
import { actionFeedback, summarizeActionResult } from '../lib/actions';
import { fmtDateTime, fmtDuration, fmtNumber, fmtTimeSmart, summarizeEvent, truncate } from '../lib/format';
import { navigate } from '../router';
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

  const bots = state?.bots ?? [];
  const profiles = state?.profiles ?? [];
  const bindings = state?.bindings ?? [];
  const runtime = state?.runtime;
  const enabledCount = bots.filter((bot) => bot.enabled).length;
  const runningCount = bots.filter((bot) => isRunning(runtime?.bots[bot.id]?.status)).length;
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

  const columns: Array<Column<Bot>> = [
    {
      key: 'name',
      title: '机器人',
      render: (bot) => (
        <div className="cell-stack">
          <span className="cell-title">{bot.name}</span>
          <span className="mono cell-sub">{bot.id}</span>
        </div>
      ),
    },
    {
      key: 'enabled',
      title: '启用',
      width: '72px',
      render: (bot) => (bot.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="idle">已停用</Badge>),
    },
    {
      key: 'runtime',
      title: '运行状态',
      width: '210px',
      render: (bot) => {
        const info = runtimeTone(runtime?.bots[bot.id]?.status);
        const lastError = botErrors[bot.id];
        return (
          <div className="cell-stack">
            <span className="cell-inline">
              <StatusDot tone={info.tone} pulse={info.tone === 'ok'} />
              {info.label}
            </span>
            {lastError ? <span className="cell-error" title={lastError}>{truncate(lastError, 46)}</span> : null}
          </div>
        );
      },
    },
    {
      key: 'appId',
      title: 'QQ AppID',
      width: '150px',
      render: (bot) => <span className="mono cell-sub">{bot.appId || '—'}</span>,
    },
    {
      key: 'actions',
      title: '',
      width: '232px',
      align: 'right',
      render: (bot) => {
        const running = isRunning(runtime?.bots[bot.id]?.status);
        const busy = busyAction?.startsWith(bot.id + ':') ?? false;
        return (
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={busy}
              onClick={() => void runAction(bot, running ? 'stop' : 'start')}
            >
              {busy ? '处理中…' : running ? '停止' : '启动'}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void runAction(bot, 'restart')}>
              重启
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => {
                setBotId(bot.id);
                navigate('/profiles');
              }}
            >
              配置
            </button>
          </div>
        );
      },
    },
  ];

  return (
    <div className="page">
      <PageHeader
        title="总览"
        description="控制台与机器人运行状态、配置规模与最近动态。快照在 SSE 事件到达时自动刷新。"
        actions={(
          <div className="row-actions">
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => navigate('/logs')}>日志与诊断</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => navigate('/logs?tab=audit')}>变更审计</button>
          </div>
        )}
      />

      {sysInfo.data?.access.open ? (
        <div className="note note-error">
          <span className="note-title">访问策略为 open</span>
          <span className="note-text">当前允许任意私聊或群聊驱动本机 Agent，建议切回白名单模式。</span>
          <button type="button" className="btn btn-sm" onClick={() => navigate('/system?tab=security')}>去调整 →</button>
        </div>
      ) : null}

      {sysInfo.data && sysInfo.data.accessDenied.length > 0 ? (
        <div className="note note-warn">
          <span className="note-title">有 {sysInfo.data.accessDenied.length} 个未放行的 openid 被拦截</span>
          <span className="note-text">可以在「日志与诊断 → 拦截与诊断」核对身份并一键加入白名单。</span>
          <button type="button" className="btn btn-sm" onClick={() => navigate('/logs?tab=diag')}>去处理 →</button>
        </div>
      ) : null}

      <div className="readouts">
        <div className="readout">
          <span className="readout-num mono">{bots.length}</span>
          <span className="readout-label">机器人</span>
          <span className="readout-sub">{enabledCount} 个已启用</span>
        </div>
        <div className="readout">
          <span className="readout-num mono">{runningCount}</span>
          <span className="readout-label">运行中</span>
          <span className="readout-sub">{bots.length - runningCount} 个未运行</span>
        </div>
        <div className="readout">
          <span className="readout-num mono">{fmtNumber(profiles.length)}</span>
          <span className="readout-label">配置档</span>
          <span className="readout-sub">跨 {new Set(profiles.map((profile) => profile.botId)).size} 个机器人</span>
        </div>
        <div className="readout">
          <span className="readout-num mono">{fmtNumber(bindings.length)}</span>
          <span className="readout-label">作用域绑定</span>
          <span className="readout-sub">精确 &gt; 类型通配 &gt; 默认</span>
        </div>
      </div>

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

      <div className="grid-main">
        <section className="panel">
          <header className="panel-head">
            <div>
              <h2 className="panel-title">机器人与运行状态</h2>
              <p className="panel-desc">启动/停止/重启直接调用 /api/actions，状态由 SSE 实时刷新；失败原因会显示在状态列与通知里。</p>
            </div>
            <div className="panel-tools">
              <button type="button" className="btn btn-sm" onClick={() => navigate('/bots')}>管理机器人</button>
            </div>
          </header>
          <div className="panel-body flush">
            {stateError && !state ? (
              <div className="panel-pad"><ErrorNote error={stateError} onRetry={() => void reloadState()} /></div>
            ) : (
              <DataTable
                columns={columns}
                rows={bots}
                rowKey={(bot) => bot.id}
                loading={!state && loadingState}
                skeletonRows={3}
                empty={(
                  <EmptyState
                    compact
                    title="还没有机器人"
                    description="先创建一个机器人，再配置 QQ 应用、工作目录与配置档。"
                    action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去创建</button>}
                  />
                )}
              />
            )}
          </div>
        </section>

        <div className="stack">
          <section className="panel">
            <header className="panel-head">
              <h2 className="panel-title">控制台信息</h2>
            </header>
            <div className="panel-body">
              <dl className="kv">
                <div className="kv-row"><dt>版本</dt><dd className="mono">v{state?.console.version || health?.version || '—'}</dd></div>
                <div className="kv-row"><dt>运行时长</dt><dd className="mono">{fmtDuration(uptime)}</dd></div>
                <div className="kv-row">
                  <dt>监听地址</dt>
                  <dd className="mono">{state?.console.host || '127.0.0.1'}:{state?.console.port || 6198}</dd>
                </div>
                <div className="kv-row">
                  <dt>事件流</dt>
                  <dd>
                    <span className="cell-inline">
                      <StatusDot tone={sse === 'live' ? 'ok' : sse === 'connecting' ? 'warn' : 'danger'} pulse={sse === 'live'} />
                      {sse === 'live' ? '已连接' : sse === 'connecting' ? '连接中' : '已断开'}
                    </span>
                  </dd>
                </div>
                <div className="kv-row"><dt>数据层</dt><dd>SQLite · WAL · FTS5</dd></div>
              </dl>
            </div>
          </section>

          <section className="panel">
            <header className="panel-head">
              <div>
                <h2 className="panel-title">最近动态</h2>
                <p className="panel-desc">来自 /api/events（共 {events.length} 条）。</p>
              </div>
              <div className="panel-tools">
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => navigate('/logs')}>全部日志 →</button>
              </div>
            </header>
            <div className="panel-body flush">
              {events.length === 0 ? (
                <div className="panel-pad">
                  <EmptyState compact title="暂无事件" description="机器人状态、日志与任务进度会出现在这里。" endpoint="GET /api/events" />
                </div>
              ) : (
                <ul className="event-list">
                  {events.slice(0, 6).map((event) => {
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
        </div>
      </div>

      <p className="page-foot mono">
        控制台启动于 {fmtDateTime(state?.console.startedAt)} · 存在 SSE 事件时快照自动刷新
      </p>
    </div>
  );
}
