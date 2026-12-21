import { groupUsage, readUsage, usageRoute } from '../core/model-usage.js';
import { observeLeases } from './lease-observation.js';
import { randomUUID } from 'node:crypto';
import { PROMPT_CONTEXTS, PROMPT_SECTIONS } from '../host/prompt.js';
import { groupOfTool, tierOf } from '../tools/catalog.js';

const MAX_PROMPT_TEXT_CHARS = 40_000;

function trimPromptText(text) {
  if (typeof text !== 'string') return '';
  if (text.length <= MAX_PROMPT_TEXT_CHARS) return text;
  return text.slice(0, MAX_PROMPT_TEXT_CHARS) + '\n…（已截断，总长 ' + text.length + ' 字符）';
}

// 只保留固定分项的长度（以及仅供控制台显式 withTexts=1 按需查看的截断正文）。
// 宿主可能只发送差量，未观察到的旧段不能推定为零。
function observePrompt(prompts, promptTexts, record, event) {
  if (event.type === 'compaction/summary') {
    prompts.delete(record);
    promptTexts.delete(record);
    return;
  }
  const system = event.type === 'system/message';
  const message = system ? event.data?.message : event.data;
  const source = message?.source;
  if (!system && source?.kind !== 'runtime-context') return;
  const current = prompts.get(record) ?? {};
  const currentTexts = promptTexts.get(record) ?? {};
  const fields = system ? PROMPT_SECTIONS : PROMPT_CONTEXTS;
  const next = { ...current };
  const nextTexts = { ...currentTexts };
  const structured = Array.isArray(source?.sections) &&
    (system ? source.kind === 'system-prompt' : source.form === 'snapshot');
  for (const [key, name] of Object.entries(fields)) {
    if (key === 'guide' && (!structured || source.reset)) delete next.toolIndex;
    if (!structured) { delete next[key]; delete nextTexts[key]; continue; }
    const section = source.sections.find(item => item.name === name);
    if (!section) {
      if (!system || source.reset) { next[key] = 0; nextTexts[key] = ''; }
      continue;
    }
    if (key === 'guide') delete next.toolIndex;
    if (system && section.state === 'retired') { next[key] = 0; nextTexts[key] = ''; continue; }
    const text = system ? message.content?.[section.contentIndex]?.text : section.text;
    if (typeof text === 'string') {
      next[key] = text.length;
      nextTexts[key] = trimPromptText(text);
      if (key === 'guide') {
        const start = text.indexOf('【按需能力】');
        const end = text.indexOf(' 【工具调用规则】', start);
        if (start < 0) next.toolIndex = 0;
        else if (end > start) next.toolIndex = end - start;
      }
    } else {
      delete next[key];
      delete nextTexts[key];
    }
  }
  prompts.set(record, next);
  promptTexts.set(record, nextTexts);
}

/** 单个 QQ 传输实例的只读诊断。计数器沿用网关生命周期，步骤只保留最近一次启动。 */
const LIMIT = 100;
const COUNTERS = [
  'received', 'blocked', 'triggered', 'skipped', 'replies', 'lastReplyAt',
  'sendReceipts', 'lastReceiptAt', 'sendsWithoutReceipt', 'sendFailures', 'unknownDeliveries',
];
const OUTCOMES = new Set(['completed', 'error', 'cancelled', 'aborted', 'blocked', 'max-tokens']);
const count = value => Number.isSafeInteger(value) && value >= 0;

function toolSnapshot(record, activation) {
  try {
    // RC.1 复用没有变化的请求头，不能用当前配置枚举代替当步声明。
    const header = record.agent?.session?.requestHeader?.();
    if (!header) return null;
    const tools = header.tools ?? [];
    if (!Array.isArray(tools) || tools.length > 512) return null;
    const names = tools.map(t => t.name);
    if (!names.every(name => typeof name === 'string' && /^[\w.:-]{1,128}$/.test(name))) return null;
    const lengths = tools.map(tool => JSON.stringify(tool).length);
    const punctuation = tools.length ? tools.length + 1 : 0;
    const result = { names, schemaChars: lengths.reduce((sum, length) => sum + length, punctuation) };
    if (activation) {
      const settings = { tools: { tiers: activation.tiers } };
      // 仅在诊断中拆分常驻档，准入与激活继续使用原有三档。
      const levels = new Map();
      result.activation = Object.fromEntries(names.map(name => {
        const tier = tierOf(name, settings);
        levels.set(name, tier === 'cold' ? 'L3' : tier === 'passive' ? 'L2' : name === 'qqbot_enable' ? 'L0' : 'L1');
        if (name === 'qqbot_enable') return [name, 'entry'];
        if (tier === 'active') return [name, 'active'];
        if (activation.tools.includes(name)) return [name, 'named'];
        if (tier === 'passive' && activation.groups.includes(groupOfTool(name))) return [name, 'group'];
        return [name, 'unknown'];
      }));
      result.levels = Object.fromEntries(levels);
      result.levelChars = { L0: 0, L1: 0, L2: 0, L3: 0, punctuation };
      names.forEach((name, i) => { result.levelChars[levels.get(name)] += lengths[i]; });
    }
    return result;
  } catch { return null; }
}

const TOOL_ERRORS = new Map(Object.entries({
  UNKNOWN_TOOL: 'unavailable', ABORTED_BEFORE_DISPATCH: 'cancelled', ABORTED: 'aborted',
  APPROVAL_REJECTED: 'approvalRejected', APPROVAL_CANCELLED: 'approvalCancelled',
  APPROVAL_UNAVAILABLE: 'approvalUnavailable', TOOL_CONTEXT_UNAVAILABLE: 'contextUnavailable',
  HOST_UNAVAILABLE: 'hostUnavailable', HOST_UNSUPPORTED: 'hostUnsupported',
  BUDDY_WORKSPACE: 'workspace', BUDDY_REMOTE: 'remote', BUDDY_CONFIG: 'config',
  BUDDY_NATIVE_ONLY: 'nativeOnly', BUDDY_DENIED: 'denied', BUDDY_SKILL: 'skill',
  BUDDY_STALE_INPUT: 'staleInput', BUDDY_MIXED_INPUT: 'mixedInput', BUDDY_ACTION_DENIED: 'actionDenied',
  BUDDY_SESSION_TARGET: 'sessionTarget', BUDDY_SCHEDULE_TARGET: 'scheduleTarget',
  BUDDY_QQ_TARGET: 'qqTarget', BUDDY_NOT_IN_ALLOWLIST: 'allowlist',
  BUDDY_CAPABILITY_DISABLED: 'capability', BUDDY_FEATURE_DISABLED: 'feature',
  BUDDY_UNCLASSIFIED_DEFAULT_DENY: 'unclassified',
}));

function observeTool(cursor, event) {
  const { data } = event;
  if (!cursor?.item || cursor.closed || cursor.turn !== data.turn || cursor.step !== data.step) return;
  if (event.type === 'tool/call') {
    const id = data.callId;
    if (!id || cursor.calls.has(id)) return;
    if (cursor.calls.size >= LIMIT) {
      cursor.item.callsTruncated = true;
      return;
    }
    // 未声明的名称可能是模型生成的任意文本。调用 ID 只在当前步骤内关联。
    const name = cursor.item.tools?.names.includes(data.name) ? data.name : null;
    const call = { name, status: 'pending' };
    cursor.calls.set(id, call);
    cursor.item.calls.push(call);
    return;
  }
  const call = cursor.calls.get(data.message?.toolCallId);
  if (!call || call.status !== 'pending') return;
  call.status = data.message.isError || data.error
    ? TOOL_ERRORS.get(data.error?.code) ?? 'failed' : 'ok';
  if (call.status === 'ok' && call.name) call.successAt = Date.now();
}

function responseRoute(data) {
  // 仅使用本次实际响应的标识，不读正文、replayState 或当前可变配置。
  try {
    const source = Object.getOwnPropertyDescriptor(data, 'message')?.value?.source;
    return source?.kind === 'model' ? usageRoute(source) : null;
  } catch { return null; }
}

export function createQqDiagnostics(stats, notify) {
  const countersSince = Date.now();
  let since = null;
  let sessions = new WeakMap();
  let sessionPeers = new Map();
  let prompts = new WeakMap();
  let promptTexts = new WeakMap();
  let stepTexts = new WeakMap();
  let activations = new WeakMap();
  let nextSession = 0;
  const steps = [];
  const turns = [];

  function cloneSteps(list, withTexts = false) {
    return list.map(step => {
      const cloned = structuredClone(step);
      if (withTexts) {
        const texts = stepTexts.get(step);
        if (texts) cloned.promptTexts = structuredClone(texts);
      }
      return cloned;
    });
  }

  function observe(record, event) {
    if (event.type === 'step/start') {
      activations.delete(record);
      const { turn, step } = event.data ?? {};
      try {
        if (count(turn) && count(step) && record.state?.activationSnapshot) {
          activations.set(record, { turn, step, value: record.state.activationSnapshot() });
        }
      } catch { /* 配置暂不可读时保留实际声明，省略激活原因 */ }
      return;
    }
    if (event.type === 'system/message' || event.type === 'user/message' || event.type === 'compaction/summary') {
      try { observePrompt(prompts, promptTexts, record, event); } catch { prompts.delete(record); promptTexts.delete(record); }
      return;
    }
    if (event.type === 'tool/call' || event.type === 'tool/result') {
      if (event.data) observeTool(sessions.get(record), event);
      return;
    }
    if (event.type !== 'assistant/message' && event.type !== 'turn/end') return;
    const data = event.data;
    if (!count(data?.turn)) return;
    const { turn } = data;
    let cursor = sessions.get(record);
    if (cursor && (turn < cursor.turn || (turn === cursor.turn && cursor.closed))) return;
    if (!cursor || turn > cursor.turn) {
      cursor = { session: cursor?.session ?? ++nextSession, turn, step: -1, stepCount: 0, leases: cursor?.leases, closed: false };
      sessions.set(record, cursor);
      if (typeof record?.peer === 'string' && record.peer) {
        sessionPeers.set(cursor.session, record.peer);
      }
    }
    if (event.type === 'turn/end') {
      activations.delete(record);
      cursor.closed = true;
      cursor.calls = cursor.item = null;
      const kind = data.reason?.kind;
      const outcome = OUTCOMES.has(kind) ? kind : 'unknown';
      const toolBlock = record.replyRoutes?.toolBlock?.();
      // 归档或准备阶段失败可能没有任何 assistant/message，不能把它算成模型步骤。
      const entry = {
        ref: randomUUID(), session: cursor.session, turn, at: Date.now(), outcome,
        route: record.replyRoutes?.disposition?.(turn) ?? 'unknown',
        ...(toolBlock ? { toolBlock } : {}),
        hasAssistant: cursor.step >= 0,
        delivery: null,
      };
      turns.push(entry);
      if (turns.length > LIMIT) turns.shift();
      const completedSteps = [];
      for (const item of steps) {
        if (item.session === cursor.session && item.turn === turn) {
          item.outcome = outcome;
          item.source = entry.route;
          completedSteps.push(item);
        }
      }
      try { observeLeases(cursor, entry, completedSteps); } catch { cursor.leases = undefined; }
      // 异步回执只更新本条记录。重启、淘汰和下一回合不会复用此对象。
      return entry;
    }
    // DSH 的回合和步骤按顺序追加。淘汰旧记录后也不再接收回放。
    const { step } = data;
    if (!count(step) || step <= cursor.step) return;
    const start = activations.get(record);
    const item = {
      session: cursor.session,
      turn, step, at: Date.now(), outcome: 'pending',
      qqTarget: Boolean(record.replyRoutes?.target(turn)),
      source: 'pending', modelRoute: responseRoute(data),
      usage: readUsage(data.usage),
      promptChars: prompts.get(record) ?? null,
      tools: toolSnapshot(record, start?.turn === turn && start.step === step ? start.value : null),
      calls: [],
    };
    const textsNow = promptTexts.get(record);
    if (textsNow && Object.keys(textsNow).length > 0) {
      stepTexts.set(item, { ...textsNow });
    }
    cursor.calls = new Map();
    cursor.item = item;
    cursor.step = step;
    cursor.stepCount++;
    steps.push(item);
    if (steps.length > LIMIT) steps.shift();
  }

  return {
    reset(active) {
      since = active ? Date.now() : null;
      sessions = new WeakMap();
      sessionPeers = new Map();
      prompts = new WeakMap();
      promptTexts = new WeakMap();
      stepTexts = new WeakMap();
      activations = new WeakMap();
      steps.length = 0;
      turns.length = 0;
    },
    observe,
    // 异步发送可能跨越停止、重启或淘汰。仅当前窗口里的对象可通知。
    publish(entry) {
      if (!notify || !entry || !turns.includes(entry)) return;
      if (entry.route !== 'qq' && entry.route !== 'mixed' && !entry.scope) return;
      const d = entry.delivery;
      let result = 'noText';
      if (d?.unknown) result = 'unknown';
      else if (d?.failed || d?.interrupted) result = 'failed';
      else if (d?.withoutReceipt) result = 'withoutReceipt';
      else if (entry.route === 'mixed') result = 'mixed';
      else if (entry.outcome !== 'completed') result = 'incomplete';
      else if (d?.receipts) result = 'receipt';
      try { notify({ ref: entry.ref, result }); } catch { /* 控制台异常不影响发送 */ }
    },
    snapshot(opts = null) {
      const withTexts = opts?.withTexts === true;
      const counters = {};
      for (const key of COUNTERS) counters[key] = count(stats[key]) ? stats[key] : 0;
      return {
        countersSince,
        counters,
        context: {
          since,
          limit: LIMIT,
          steps: cloneSteps(steps, withTexts),
          turns: structuredClone(turns),
          usageGroups: structuredClone(groupUsage(steps)),
        },
      };
    },
    /** 仅限已鉴权控制台按群/私聊 peer 过滤上下文诊断（不进入通用 snapshot）。 */
    peerContext(peer, opts = null) {
      if (!since || typeof peer !== 'string' || !peer) return null;
      const withTexts = opts?.withTexts === true;
      const targetSessions = new Set();
      for (const [sid, p] of sessionPeers.entries()) {
        if (p === peer) targetSessions.add(sid);
      }
      const pTurns = turns.filter(t => targetSessions.has(t.session));
      const pSteps = steps.filter(s => targetSessions.has(s.session));
      return {
        since,
        limit: LIMIT,
        steps: cloneSteps(pSteps, withTexts),
        turns: structuredClone(pTurns),
        usageGroups: structuredClone(groupUsage(pSteps)),
      };
    },
    sessionPeerMap() {
      const out = {};
      for (const [sid, p] of sessionPeers.entries()) out[sid] = p;
      return out;
    },
  };
}
