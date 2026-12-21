import { useState } from 'react';
import { request } from '../api/client';
import { fmtDateTime } from '../lib/format';
import { useApi } from '../state/useApi';
import { ErrorNote } from './ErrorNote';
import { NiceSelect } from './NiceSelect';
import { ContextTreemap, buildStepTreemapData } from './ContextTreemap';

const metrics = {
  inputTokens: '输入', outputTokens: '输出', totalTokens: '合计',
  cacheReadTokens: '缓存读取', cacheWriteTokens: '缓存写入', reasoningTokens: '推理',
};
const promptParts = {
  persona: '人设', guide: '工具指引', suffix: '环境后缀',
  memory: '记忆', knowledge: '知识', members: '群友', env: '运行环境',
};
type Route = { provider: string; model: string };
type Counts = Partial<Record<keyof typeof metrics, number>>;
type UsageGroup = { source: string; modelRoute: Route | null; samples: number; totals: Counts; coverage: Counts };
const modelLabel = (route?: Route | null) => route ? route.provider + ' / ' + route.model : '模型未知';

type Step = {
  modelRoute?: Route | null;
  session: number; turn: number; at: number; step: number; qqTarget: boolean;
  usage: Counts | null;
  promptChars?: Partial<Record<keyof typeof promptParts | 'toolIndex', number>> | null;
  promptTexts?: Partial<Record<keyof typeof promptParts, string>> | null;
  tools?: { names: string[]; schemaChars: number; activation?: Record<string, string>; levels?: Record<string, string>; levelChars?: Record<string, number> } | null;
  calls?: { name: string | null; status: string; successAt?: number }[];
  callsTruncated?: boolean;
};
const toolStatus: Record<string, string> = {
  ok: '成功', unavailable: '执行时不可用', failed: '失败', cancelled: '执行前取消',
  aborted: '执行中止', pending: '未记录结果',
  approvalRejected: '审批被拒绝', approvalCancelled: '审批已取消', approvalUnavailable: '审批不可用',
  contextUnavailable: '工具上下文不可用', hostUnavailable: '主机不可用', hostUnsupported: '主机不支持',
  workspace: '工作区校验未通过', remote: '未授权远程主机', config: '配置读取失败',
  nativeOnly: '仅允许 Native 工具', denied: '命中拒绝名单', skill: '技能未获授权',
  staleInput: '请求权限已失效', mixedInput: '混合输入不可调用工具', actionDenied: '本回合未获动作授权',
  sessionTarget: '目标会话未获授权', scheduleTarget: '定时任务目标超出范围', qqTarget: '无有效 QQ 回复目标',
  allowlist: '未列入白名单', capability: '能力已关闭', feature: '功能已关闭', unclassified: '未分类工具默认拒绝',
};

const activationLabels: Record<string, string> = {
  entry: '激活入口', active: '常驻', named: '点名激活', group: '分组激活', unknown: '未知',
};

function StepTools({ step, history }: { step: Step; history: Step[] }) {
  const tools = step.tools;
  // 只看同会话截至该步骤的结果，避免后续成功倒填历史失败。
  const lastSuccess = new Map<string, number>();
  for (const item of history) {
    if (item.session !== step.session) continue;
    for (const call of item.calls ?? []) {
      if (call.status === 'ok' && call.name && call.successAt) lastSuccess.set(call.name, call.successAt);
    }
    if (item === step) break;
  }
  return <div className="ctx-tools">
    {step.calls?.map((call, i) => <div className="ctx-heading" key={i}>
      <code>{call.name ?? '未确认工具名'}</code>
      <span>{toolStatus[call.status] ?? '未知'}</span>
    </div>)}
    {step.callsTruncated && <p className="field-help">仅展示前 {step.calls?.length} 次调用</p>}
    {!tools ? <p className="field-help">无当步工具声明快照</p> : !tools.names.length ?
      <p className="field-help">本步未声明工具</p> :
      <details>
        <summary>当步声明 {tools.names.length} 项 · 工具定义 {tools.schemaChars.toLocaleString('zh-CN')} 字符</summary>
        <p className="field-help">按请求头工具数组的 JSON 长度统计，不与实测 Token 相加。</p>
        <p className="field-help">激活状态取自步骤开始时，执行结果单独记录。</p>
        {tools.levelChars && <dl className="ctx-metrics">
          {['L0', 'L1', 'L2', 'L3', 'punctuation'].map(key => <div key={key}>
            <dt>{key === 'punctuation' ? '数组标点' : key}</dt>
            <dd>{tools.levelChars?.[key]?.toLocaleString('zh-CN') ?? '—'}</dd>
          </div>)}
        </dl>}
        {tools.levels && <p className="field-help">L0 核心 · L1 常用 · L2 任务 · L3 冷备。仅作观察，不改变权限或回收工具。</p>}
        {tools.names.some(name => lastSuccess.has(name)) && <>
          <p className="field-help">同会话最近成功使用（截至本步，仅统计已保留记录）</p>
          {tools.names.filter(name => lastSuccess.has(name)).map(name =>
            <div className="ctx-heading" key={name}><code>{name}</code><span>{fmtDateTime(lastSuccess.get(name))}</span></div>)}
        </>}
        <div className="ctx-tool-names">{tools.names.map((name, i) => <code key={i}>
          {tools.levels?.[name] && tools.levels[name] + ' · '}{name} · {activationLabels[tools.activation?.[name] ?? 'unknown'] ?? '未知'}
        </code>)}</div>
      </details>}
  </div>;
}
type LeaseObservation = {
  completedInputs: number;
  items: { name: string; basis: 'observed' | 'success'; idleInputs: number; idleMs: number;
    inputLimit: number; minuteLimit: number; candidate: boolean }[];
};

function LeasePanel({ observation }: { observation: LeaseObservation }) {
  const { items, completedInputs } = observation;
  const candidates = items.filter(item => item.candidate);
  return <details className="ctx-tools">
    <summary>工具租期观察 · {items.length} 项 · {candidates.length} 项达到阈值</summary>
    <p className="field-help">截至本回合结束，本会话已完成 {completedInputs} 轮独立 QQ 输入。闲置轮次或时间达到阈值时只做标记，工具仍按原规则启用。</p>
    {!items.length && <p className="field-help">末步没有符合观察条件的工具。</p>}
    {items.map(item => <div key={item.name}>
      <div className="ctx-heading">
        <code>{item.name}</code>
        <span>{item.candidate ? '达到阈值' : '观察中'}</span>
      </div>
      <p className="field-help">自{item.basis === 'success' ? '最近成功调用' : '观察到激活'} · 闲置 {item.idleInputs} / {item.inputLimit} 轮 · {Math.floor(item.idleMs / 60000)} / {item.minuteLimit} 分钟</p>
    </div>)}
  </details>;
}

type Turn = {
  leaseObservation?: LeaseObservation;
  ref?: string;
  session: number; turn: number; at: number; route: string; scope?: string;
  outcome: string; hasAssistant: boolean; toolBlock?: string;
  delivery: null | {
    kind: string; receipts: number; withoutReceipt: number; failed: number;
    unknown: number; interrupted: boolean; finishedAt: number | null;
  };
};
type Diagnostics = {
  sideUsage?: { since: number | null; limit: number; groups: UsageGroup[] };
  sessionPeers?: Record<string, { peer: string; label: string }>;
  context: null | { usageGroups?: UsageGroup[]; since: number | null; turns: Turn[]; steps: Step[]; limit: number };
};
const outcomes: Record<string, string> = {
  completed: '已完成', error: '出错', cancelled: '已取消', aborted: '已中断', blocked: '已拦截', 'max-tokens': '达到输出上限',
};
const routes: Record<string, string> = {
  qq: 'QQ 输入', mixed: '混合输入，已隔离回复目标', unmatched: '未匹配 QQ 输入', unclaimed: '未认领输入',
};
const sourceNames: Record<string, string> = {
  ...routes, pending: '回合未结束', 'daily-report': '群日报', relation: '关系增量',
  'memory-collect': '记忆提炼', vision: '视觉识别', imagegen: '原生生图', 'image-edit': '原生改图',
  'image-revision': '绘图需求修改',
};
function UsagePanel({ groups, side = false, since, limit }: {
  groups?: UsageGroup[]; side?: boolean; since?: number | null; limit?: number;
}) {
  if (!groups?.length) return null;
  return <details className="ctx-tools">
    <summary>{side ? '旁路请求用量' : '主会话模型用量'} · {groups.length} 组</summary>
    <p className="field-help">{side ? '按任务和请求路由分组，重试单独计算。' : '按输入归属和实际响应模型分组。'}
      {since ? '自 ' + fmtDateTime(since) + ' 起，' : ''}最多保留 {limit} {side ? '次请求' : '个步骤'}。各项只合计已上报值，括号为上报数 / 样本数。</p>
    {groups.map((group, index) => <div className="ctx-step" key={index}>
      <strong style={{ overflowWrap: 'anywhere' }}>{sourceNames[group.source] ?? '未知来源'} · {modelLabel(group.modelRoute)}</strong>
      <dl className="ctx-metrics">{(Object.keys(metrics) as (keyof typeof metrics)[]).map(key =>
        <div key={key}><dt>{metrics[key]}（{group.coverage[key] ?? 0}/{group.samples}）</dt>
          <dd>{group.totals[key]?.toLocaleString('zh-CN') ?? '—'}</dd></div>)}</dl>
    </div>)}
  </details>;
}
function deliveryText(d: Turn['delivery']) {
  if (!d) return '没有发送记录';
  const kind = d.kind === 'assistant' ? '助手回复' : d.kind === 'archive' ? '归档通知' : '错误通知';
  return [kind, d.finishedAt == null && '发送中', d.interrupted && '已中断',
    '回执 ' + d.receipts, d.withoutReceipt > 0 && '无回执 ' + d.withoutReceipt,
    d.failed > 0 && '失败 ' + d.failed, d.unknown > 0 && '送达未知 ' + d.unknown].filter(Boolean).join(' · ');
}

export function BotContext({ botId, turnRef, filterPeer }: { botId: string; turnRef?: string; filterPeer?: string }) {
  const { data, error, loading, reload } = useApi(signal =>
    request<Diagnostics>(
      '/bots/' + encodeURIComponent(botId) + '/diagnostics'
        + (filterPeer ? '?peer=' + encodeURIComponent(filterPeer) + '&withTexts=1' : '?withPeers=1&withTexts=1'),
      { signal },
    ), [botId, filterPeer]);
  const [peerFilter, setPeerFilter] = useState('');
  const [selection, select] = useState('');
  const snapshot = data?.context;
  const sessionPeers = data?.sessionPeers ?? {};
  const peerOptions = (() => {
    const seen = new Map<string, string>();
    for (const info of Object.values(sessionPeers)) {
      if (info?.peer && !seen.has(info.peer)) seen.set(info.peer, info.label || info.peer);
    }
    return [...seen.entries()].map(([peer, label]) => ({ value: peer, label }));
  })();
  const key = (item: Pick<Turn, 'session' | 'turn'>) => [snapshot?.since, item.session, item.turn].join('/');
  const allTurns = [...(snapshot?.turns ?? [])].reverse();
  const turns = !filterPeer && peerFilter
    ? allTurns.filter(t => sessionPeers[String(t.session)]?.peer === peerFilter)
    : allTurns;
  const active = turnRef !== undefined ? turns.find(t => t.ref === turnRef) : selection ? turns.find(t => key(t) === selection) : turns[0];
  const steps = active ? snapshot?.steps.filter(s => key(s) === key(active)) ?? [] : [];
  const latestStep = steps.length > 0 ? steps[steps.length - 1] : null;
  const latestTreemap = latestStep ? buildStepTreemapData(latestStep) : null;
  return <section className="ctx-inspector" aria-label="回合上下文">
    <div className="ctx-heading">
      <div>
        <h3 className="subsection-title">回合上下文</h3>
        <p className="field-help">{snapshot?.since ? '自 ' + fmtDateTime(snapshot.since) + ' 启动，回合和步骤各保留最近 ' + snapshot.limit + ' 条' : '仅显示本次启动的记录'}</p>
      </div>
      <div className="row-actions">
        {!filterPeer && turnRef === undefined && peerOptions.length > 1 ? (
          <NiceSelect
            variant="compact"
            ariaLabel="按群聊或私聊筛选上下文"
            menuAlign="right"
            menuMinWidth={200}
            value={peerFilter}
            options={[{ value: '', label: '全部群聊与私聊' }, ...peerOptions]}
            onChange={(next) => { setPeerFilter(next); select(''); }}
          />
        ) : null}
        <button type="button" className="btn btn-sm" disabled={loading} onClick={reload}>{loading ? '读取中…' : '刷新'}</button>
      </div>
    </div>
    {!loading && !error && turnRef === undefined && <>
      <UsagePanel groups={snapshot?.usageGroups} since={snapshot?.since} limit={snapshot?.limit} />
      <UsagePanel side groups={data?.sideUsage?.groups} since={data?.sideUsage?.since} limit={data?.sideUsage?.limit} />
    </>}
    {error ? <ErrorNote error={error} /> : loading ? null : turnRef !== undefined && !active ?
      <p className="ctx-empty">原回合已过期或不可用</p> : !turns.length ?
      <p className="ctx-empty">{snapshot?.since ? '暂无已结束的回合' : '暂无运行快照'}</p> : <>
      {turnRef !== undefined && active ?
        <strong>会话 {active.session} · 回合 {active.turn} · {fmtDateTime(active.at)}</strong> :
      <NiceSelect
        ariaLabel="选择会话和回合"
        value={active ? key(active) : ''}
        options={[
          ...(!active ? [{ value: '', label: '原回合已过期，请重新选择', disabled: true }] : []),
          ...turns.map(t => {
            const peerLabel = sessionPeers[String(t.session)]?.label;
            return {
              value: key(t),
              label: (peerLabel ? peerLabel + ' · ' : '会话 ' + t.session + ' · ') + '回合 ' + t.turn + ' · ' + fmtDateTime(t.at),
              badge: outcomes[t.outcome] ?? '未知',
            };
          }),
        ]}
        onChange={(next) => select(next)}
      />}
      {latestStep && latestTreemap && (latestTreemap.items.length > 0 || latestTreemap.effectiveInput > 0) ? (
        <ContextTreemap
          title={'上下文占比（步骤 ' + latestStep.step + '）'}
          modelLabel={modelLabel(latestStep.modelRoute)}
          statusText={outcomes[active?.outcome ?? ''] ?? '已记录'}
          statusTone={active?.outcome === 'completed' ? 'ok' : 'warn'}
          used={latestTreemap.totalChars > 0 ? latestTreemap.totalChars : latestTreemap.effectiveInput}
          unit={latestTreemap.totalChars > 0 ? '字符' : 'token'}
          subtitle={
            latestTreemap.effectiveInput > 0
              ? `实测输入 ${latestTreemap.effectiveInput.toLocaleString('zh-CN')} token（其中缓存读取 ${latestTreemap.cacheRead.toLocaleString('zh-CN')}）`
              : '按本步生效的系统段与运行时快照字符统计'
          }
          rightTitle="提示词缓存"
          rightPercent={latestTreemap.cachePct}
          rightBadge="命中"
          rightSub={
            latestTreemap.cachePct !== null
              ? `${latestTreemap.cacheRead.toLocaleString('zh-CN')} 来自缓存 · ${Math.max(0, latestTreemap.effectiveInput - latestTreemap.cacheRead).toLocaleString('zh-CN')} 新增`
              : undefined
          }
          items={latestTreemap.items}
        />
      ) : null}
      {active && <>
        <dl className="ctx-flow">
          <div><dt>输入归属</dt><dd>{routes[active.route] ?? '未知'}{active.scope === 'group' ? ' · 群聊' : active.scope === 'c2c' ? ' · 私聊' : ''}</dd></div>
          <div><dt>回合状态</dt><dd>{outcomes[active.outcome] ?? '未知'} · {active.hasAssistant ? '已记录模型输出' : '没有模型输出记录'}</dd></div>
          {active.toolBlock && <div><dt>工具限制</dt><dd>{active.toolBlock === 'MIXED_INPUT'
            ? '混合输入，需单独发起操作' : '请求已失效，请重新发起'}</dd></div>}
          <div><dt>QQ 发送</dt><dd>{deliveryText(active.delivery)}</dd></div>
        </dl>
        {active.leaseObservation && <LeasePanel observation={active.leaseObservation} />}
        {active.hasAssistant && !steps.length && <p className="field-help">此回合的步骤已超出保留范围。</p>}
        {steps.map(s => <article className="ctx-step" key={s.step}>
          <div className="ctx-heading"><strong>步骤 {s.step}</strong><span>{s.qqTarget ? '有 QQ 回复目标' : '无 QQ 回复目标'}</span></div>
          <p className="field-help" style={{ overflowWrap: 'anywhere' }}>响应模型 · {modelLabel(s.modelRoute)}</p>
          {s.usage ? <dl className="ctx-metrics">{(Object.keys(metrics) as (keyof typeof metrics)[]).map(k =>
            <div key={k}><dt>{metrics[k]}</dt><dd>{s.usage?.[k]?.toLocaleString('zh-CN') ?? '—'}</dd></div>)}</dl>
            : <p className="field-help">模型未返回用量</p>}
          <details className="ctx-tools">
            <summary>Buddy 提示分项 · 字符数</summary>
            {s.promptChars && Object.keys(s.promptChars).length ? <>
              <dl className="ctx-metrics">{(Object.keys(promptParts) as (keyof typeof promptParts)[]).map(k =>
                <div key={k}><dt>{promptParts[k]}</dt><dd>{s.promptChars?.[k]?.toLocaleString('zh-CN') ?? '—'}</dd></div>)}</dl>
              {s.promptChars.toolIndex != null && <p className="field-help">其中按需索引 {s.promptChars.toolIndex} 字符，已包含在工具指引内。</p>}
              <p className="field-help">按当前生效的系统段与运行时快照统计，不含聊天历史。— 表示未观测到，0 表示该段为空。</p>
            </> : <p className="field-help">本步没有可用的提示分项</p>}
          </details>
          <StepTools step={s} history={snapshot?.steps ?? []} />
        </article>)}
        <p className="field-help">Token 用量来自模型实测，— 表示未上报。平台回执不代表客户端已读。</p>
      </>}
    </>}
  </section>;
}
