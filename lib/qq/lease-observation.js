import { capabilityOfTool, groupOfTool } from '../tools/catalog.js';

// 观察参数只用于诊断，不向激活集合、声明或执行守卫写回。
function limits(name, level) {
  if (name === 'qqbot_enable') return null;
  if (level === 'L3') return [2, 5];
  if (level !== 'L2') return null;
  if (capabilityOfTool(name) === 'web') return [5, 10];
  switch (groupOfTool(name)) {
    case 'workspace_read': return [8, 20];
    case 'workspace_write': return [5, 15];
    case 'imagegen':
    case 'image_edit':
    case 'vision': return [3, 10];
    default: return null;
  }
}

/** 只从已结束的单一 QQ 输入采样。保留末步仍声明的工具，历史快照不随下轮变化。 */
export function observeLeases(cursor, entry, steps) {
  if (entry.route !== 'qq' || entry.outcome !== 'completed' || !entry.hasAssistant) return;
  const completedInputs = (cursor.leases?.completedInputs ?? 0) + 1;
  const previous = cursor.leases?.active;
  const active = new Map();
  cursor.leases = { completedInputs, active };
  const final = steps.at(-1)?.tools;
  // 已淘汰的步骤可能包含成功调用。缺证时不以旧状态推断闲置。
  if (!final?.levels || steps.length !== cursor.stepCount || steps.some(s => s.callsTruncated)) return;
  const successes = new Map();
  for (const step of steps) {
    for (const call of step.calls) {
      if (call.name && call.status === 'ok' && call.successAt != null) successes.set(call.name, call.successAt);
    }
  }
  const items = [];
  for (const name of new Set(final.names)) {
    const level = final.levels[name];
    const policy = limits(name, level);
    const source = final.activation[name];
    if (!policy || (source !== 'named' && source !== 'group')) continue;
    const [inputLimit, minuteLimit] = policy;
    let anchor = previous?.get(name);
    if (successes.has(name)) {
      anchor = { level, source, basis: 'success', at: successes.get(name), input: completedInputs };
    } else if (!anchor || anchor.level !== level || anchor.source !== source) {
      const seen = steps.find(s => s.tools?.levels?.[name] === level && s.tools.activation[name] === source);
      anchor = { level, source, basis: 'observed', at: seen.at, input: completedInputs };
    }
    active.set(name, anchor);
    const idleInputs = completedInputs - anchor.input;
    const idleMs = Math.max(0, entry.at - anchor.at);
    items.push({ name, basis: anchor.basis, idleInputs, idleMs, inputLimit, minuteLimit,
      candidate: idleInputs >= inputLimit || idleMs >= minuteLimit * 60000 });
  }
  entry.leaseObservation = { completedInputs, items };
}
