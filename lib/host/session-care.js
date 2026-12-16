/** 仅管理 Buddy 当前持有的会话。控制台不接收日志路径、工具正文或摘要。 */
import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { getService } from './services.js';
import { usageRoute } from '../core/model-usage.js';
import { compactionPolicy } from '../core/config/schema.js';
import { isOwnPreset } from './presets.js';

const HISTORY = new Set(['chat_history_recent', 'chat_history_search']);
const states = new WeakMap();
const expiry = 15 * 60_000;

function stateOf(record) {
  if (!states.has(record)) states.set(record, { id: randomUUID(), result: null });
  const state = states.get(record);
  if (state.pending?.until <= Date.now()) {
    state.pending = null;
    state.result = 'expired';
  }
  return state;
}

export function maintaining(record) {
  const state = states.get(record);
  return Boolean(state?.busy || state?.pending?.until > Date.now());
}

function current(instance, record) {
  return instance.host.runtimeOf(instance.id) === instance && !instance.disposing && !instance.retired &&
    instance.sessions.get(record.peer) === record && record.agent.session?.header.id === record.sessionId && !record.isArchived?.();
}

function idle(record) {
  return !record.busy && !record.pendingDeliveries && record.agent.status === 'idle';
}

function audit(instance, state, outcome) {
  try {
    instance.host.runtime.config.audit({ botId: instance.id, kind: 'context.' + outcome, detail: state.id.slice(0, 8) });
  } catch { /* 审计故障不能阻断正常对话 */ }
}

// 只扫描当前可见节点。用回合、步骤和调用 ID 配对，避免同名或重复使用的 ID 串到旧结果。
export function inspectHistory(session, events) {
  const calls = new Map();
  const key = (data, id) => JSON.stringify([data.turn, data.step, id]);
  for (const event of events) {
    if (event.type !== 'tool/call') continue;
    const id = key(event.data, event.data.callId);
    calls.set(id, calls.has(id) ? null : event);
  }
  const repairs = [];
  let blocked = 0;
  for (const seq of session.surface.nodes) {
    const event = events[seq];
    if (event?.seq !== seq) throw new Error('inconsistent history');
    const message = session.deriveEventMessage(event);
    const bad = message?.content?.filter(b => b.type === 'text' && !b.text.isWellFormed());
    if (!bad?.length) continue;
    const call = calls.get(key(event.data, message.toolCallId));
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append' || message.isError ||
        !call || call.seq >= seq || !HISTORY.has(call.data.name) || message.content.length !== 1 ||
        !message.toolCallId || message.source?.callId !== message.toolCallId) {
      blocked++;
      continue;
    }
    repairs.push({ event, message, name: call.data.name });
  }
  return { repairs, blocked };
}

function estimate(meter, session) {
  try { return meter?.measure(session)?.totalTokens ?? null; } catch { return null; }
}

function compactAvailable(commands, agent) {
  return commands?.find?.(agent, 'compact')?.definitionId === '@deepseek-ai/dsh-command-compact';
}

function failureReason(error) {
  // 不把宿主报错里的模型输入、服务地址或请求编号发给浏览器。
  if (/unexpected end of hex escape|parse the request body as json/i.test(error)) return '请求格式异常';
  if (/context.window.exceeded|context length/i.test(error)) return '模型容量不足';
  if (/summary is not smaller|no text summary/i.test(error)) return '没有生成有效摘要';
  if (/cancel|abort/i.test(error)) return '已取消';
  if (/timeout|timed out/i.test(error)) return '请求超时';
  return '请核对宿主日志';
}

function metrics(session, events, meter) {
  const end = events.findLast(e => e.type === 'compaction/end');
  const summary = end && events.findLast(e => e.type === 'compaction/summary' && e.data.compactionId === end.data.compactionId);
  const last = events.findLast(e => e.type === 'assistant/message');
  const usage = last?.data.usage;
  const route = session.requestContext?.();
  const input = usage && Number.isSafeInteger(usage.inputTokens)
    ? usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : null;
  return {
    items: session.surface.nodes.length,
    estimated: estimate(meter, session), window: route?.contextWindow ?? null, route: usageRoute(route),
    lastInput: input, lastRoute: usageRoute(last?.data.message.source),
    lastCompact: end ? { at: end.time, failed: end.data.error != null, count: summary?.data.shadowedSeqs.length ?? null,
      reason: end.data.error != null ? failureReason(end.data.error) : null, manual: end.data.turn === null } : null,
  };
}

// 不请求适配器。仅在最后请求头和窗口同源且记录了输出预算时估算 RC.2 触发点。
export function pressureBudget(window, reserved, config) {
  if (!Number.isSafeInteger(window) || window <= 0 || !Number.isSafeInteger(reserved) || reserved < 0 ||
      !Number.isSafeInteger(config.headroomTokens) || config.headroomTokens < 0) return null;
  const available = window - reserved;
  const threshold = Math.floor(Math.min(window * config.thresholdRatio, available - config.headroomTokens));
  const retain = Math.floor(available * config.retainRatio);
  return retain >= threshold || threshold <= 0 ? { invalid: true } : { threshold, retain };
}

// 只信任实际挂载的 Buddy 压缩引擎。借用、外部预设和旧宿主不能靠配置档推断。
function policyOf(instance, record, stats) {
  const policy = { source: 'unknown', active: null, configured: null, override: false, pending: false, budget: null };
  try {
    const settings = instance.readSettingsFor(record.peer);
    policy.override = Boolean(settings.model?.preset);
    if (!policy.override) policy.configured = compactionPolicy(settings);
  } catch { /* 当前配置不可读 */ }
  try {
    const { agent } = record;
    const registry = getService(instance.host.ctx, 'agentPresets');
    const id = registry?.composedPreset?.(agent.ctx);
    if (!id) return policy;
    if (!isOwnPreset(instance.host.ctx, id)) {
      policy.source = 'external';
      return policy;
    }
    const config = registry.serviceFor?.(agent, 'compaction')?.config;
    if (!config?.auto || config.modelPolicies?.length || config.retainTokens != null ||
        !(config.retainRatio > 0 && config.retainRatio < config.thresholdRatio && config.thresholdRatio <= 1)) return policy;
    const thresholdPercent = Math.round(config.thresholdRatio * 100);
    const retainPercent = Math.round(config.retainRatio * 100);
    policy.active = { thresholdPercent, retainPercent };
    policy.source = 'buddy';
    policy.pending = Boolean(policy.configured && (policy.configured.thresholdPercent !== thresholdPercent ||
      policy.configured.retainPercent !== retainPercent));
    const header = agent.session.requestHeader?.()?.config;
    if (stats.route && header?.provider === stats.route.provider && header.model === stats.route.model) {
      policy.budget = pressureBudget(stats.window, header.maxTokens, config);
    }
  } catch { /* 宿主缺少可读取的装配信息 */ }
  return policy;
}

async function snapshot(instance, record, meter) {
  const { session } = record.agent;
  const seq = session.seq;
  const events = await session.readEvents();
  if (seq !== session.seq || !current(instance, record)) return null;
  const stats = metrics(session, events, meter);
  const policy = policyOf(instance, record, stats);
  return { seq, stats, policy, ...inspectHistory(session, events) };
}

function healthRow(id, { stats, policy, repairs, blocked }) {
  const issues = [];
  if (repairs.length || blocked) issues.push('damaged');
  if (stats.lastCompact?.failed) issues.push('failed');
  if (policy.budget?.invalid) issues.push('invalid');
  if (stats.estimated == null || !stats.window) issues.push('unknown');
  else if (stats.estimated >= (policy.budget?.threshold ?? stats.window * 0.8)) issues.push('high');
  if (policy.pending) issues.push('pending');
  return { id, issues, estimated: stats.estimated, window: stats.window, policy };
}

// 仅使用宿主返回的当前物理文件，先刷新，再校验复制期间文件版本和长度没有变化。
async function backup(instance, record) {
  const { ctx, runtime } = instance.host;
  const persistence = getService(ctx, 'sessionPersistence');
  const session = record.agent.session;
  if (!await getService(ctx, 'sessions').flush(session)) throw new Error('flush failed');
  const snapshot = await persistence.stat(session.header.id);
  const source = snapshot?.location?.path;
  if (snapshot?.header.id !== record.sessionId || snapshot.location?.kind !== 'jsonl' ||
      !source || !snapshot.sizeBytes || !(await fs.lstat(source)).isFile()) throw new Error('no durable file');
  const root = path.join(runtime.paths.dataDir, 'backups', 'sessions');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(root, record.sessionId + '-'));
  const dest = path.join(dir, path.basename(source));
  try {
    await fs.copyFile(source, dest, constants.COPYFILE_EXCL);
    await fs.chmod(dest, 0o600);
    const after = await persistence.stat(session.header.id);
    if (after?.revision !== snapshot.revision || (await fs.stat(dest)).size !== snapshot.sizeBytes) throw new Error('backup changed');
    return path.basename(dir);
  } catch (err) {
    await fs.unlink(dest).catch(() => {});
    await fs.rmdir(dir).catch(() => {});
    throw err;
  }
}

// 仅在新回合已开启、首步尚未提交时追加。RC.2 会拒绝恢复回合外的 tool/result 替换。
export function installSessionCare(host) {
  return host.ctx?.on?.('agent/pre-step', async ({ agent, signal }, next) => {
    const owner = host.findSession(agent?.session?.header?.id);
    const record = owner?.runtime.sessions.get(owner.peer);
    if (!record || record.agent !== agent || !states.has(record)) return next();
    const state = stateOf(record);
    const plan = state.pending;
    if (!plan) return next();
    state.pending = null;
    const session = agent.session;
    const surface = session.surface;
    if (!signal.aborted && current(owner.runtime, record) && surface.contentGeneration === plan.generation &&
        surface.nodes.length === plan.length && plan.changes.every(item => surface.nodes.includes(item.seq))) {
      try {
        session.append(plan.changes.flatMap(item => item.batch));
        state.result = 'repaired';
      } catch { state.result = 'failed'; }
    } else state.result = 'changed';
    audit(owner.runtime, state, state.result);
    return next();
  }, { prepend: true });
}

function replacement({ event, message }, meter) {
  const seq = event.seq;
  const content = message.content.map(block => ({ ...block, text: block.text.toWellFormed() }));
  return { seq, batch: [
    ['compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount: meter.estimateMessage(message) }],
    ['tool/result', { ...event.data, message: { ...message, content } },
      { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }],
  ] };
}

export async function sessionCare(instance, { action, id, ids, revision }) {
  const records = [...instance.sessions.values()].filter(r => r.agent?.session?.readEvents && current(instance, r));
  if (action === 'list') return { sessions: records.map(record => ({
    id: stateOf(record).id, label: (record.peer.startsWith('group:') ? '群聊' : '私聊') + ' · ' + record.sessionId.slice(-8),
    at: record.lastActivity,
  })).sort((a, b) => b.at - a.at) };
  if (action === 'health') {
    if (!Array.isArray(ids) || !ids.length || ids.length > 10 || new Set(ids).size !== ids.length) return { error: 'invalid' };
    const byId = new Map(records.map(record => [states.get(record)?.id, record]));
    if (ids.some(key => typeof key !== 'string' || !byId.has(key))) return { error: 'missing' };
    const sessions = [];
    const meter = getService(instance.host.ctx, 'tokenMeter');
    // 顺序检查，单条日志出错不遮住其他结果，也不生成或替换维护预览。
    for (const key of ids) {
      const item = byId.get(key);
      const data = current(instance, item) && await snapshot(instance, item, meter).catch(() => null);
      sessions.push(data ? healthRow(key, data) : { id: key, issues: ['unavailable'] });
    }
    return { sessions };
  }
  const record = records.find(r => stateOf(r).id === id);
  if (!record) return { error: 'missing' };
  const state = stateOf(record);
  const { agent } = record;
  const { session } = agent;
  const meter = getService(instance.host.ctx, 'tokenMeter');
  const commands = getService(instance.promptRefs.get(record.peer)?.agentCtx, 'commands');
  if (action === 'inspect') {
    const data = await snapshot(instance, record, meter);
    if (!data || data.seq !== session.seq || !current(instance, record)) return { error: 'changed' };
    const { seq, stats, policy, repairs, blocked } = data;
    const available = idle(record) && !state.busy && !state.pending && !blocked;
    const canCompact = Boolean(available && !repairs.length && compactAvailable(commands, agent));
    const canRepair = Boolean(available && repairs.length && meter?.estimateMessage);
    state.preview = { seq, revision: randomUUID(), canCompact, canRepair, repairs, expires: Date.now() + expiry };
    return { id, revision: state.preview.revision, ...stats, policy,
      canCompact, canRepair, blocked, damaged: repairs.length, tools: [...new Set(repairs.map(r => r.name))],
      busy: !idle(record) || Boolean(state.busy), until: state.pending?.until ?? null,
      result: state.result, backup: state.backup ?? null };
  }
  const preview = state.preview;
  if (!preview || preview.revision !== revision || preview.seq !== session.seq || preview.expires <= Date.now() || state.busy) return { error: 'changed' };
  state.preview = null;
  if (action === 'cancel' && state.pending) {
    state.pending = null;
    state.result = 'cancelled';
    audit(instance, state, state.result);
    return { result: state.result };
  }
  if (!(action === 'repair' && preview.canRepair || action === 'compact' && preview.canCompact) ||
      !idle(record) || state.pending) return { error: 'unavailable' };
  state.busy = true;
  try {
    state.backup = null;
    state.backup = await backup(instance, record);
    if (!current(instance, record) || !idle(record) || session.seq !== preview.seq) return { error: 'changed' };
    if (action === 'repair') {
      state.pending = { until: Date.now() + expiry, generation: session.surface.contentGeneration,
        length: session.surface.nodes.length, changes: preview.repairs.map(r => replacement(r, meter)) };
      state.result = 'pending';
    } else {
      if (!compactAvailable(commands, agent)) return { error: 'unavailable' };
      const execution = await commands.execute(agent, '/compact', [], AbortSignal.timeout(120_000));
      const result = execution?.result;
      state.result = result?.kind !== 'success' ? 'failed' : result.sourceEventSeq == null ? 'empty' : 'compacted';
    }
  } catch { state.result = state.backup ? 'failed' : 'backupFailed'; }
  finally { state.busy = false; }
  audit(instance, state, state.result);
  return { result: state.result };
}
