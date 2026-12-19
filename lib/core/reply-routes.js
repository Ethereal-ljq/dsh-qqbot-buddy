/** 每个 live Agent 独享。只在内存保存尚未由宿主认领的 QQ 输入。 */
export function createReplyRoutes() {
  const pending = new Map();
  let current;
  return {
    register(id, target, avatar, input) {
      // 头像凭据只随入箱 ID 认领，不混入发给 QQ 的回复目标。
      if (id && target?.targetId) pending.set(id, { target: { ...target }, avatar, input });
    },
    forget(id) { pending.delete(id); },
    clear() {
      pending.clear();
      current = undefined;
    },
    start(turn) { current = { turn, target: null, blocked: false, hasQq: false, claims: [] }; },
    // 宿主取走输入后仍可能在首步前拒绝。这里只记录 ID，不能据此授权模型回复或工具。
    inboxClaimed(turn, message) {
      if (!current || current.turn !== turn || current.entered) return;
      current.claims.push(message?.source?.kind === 'user' ? message.id : undefined);
    },
    entered(turn) {
      if (current && current.turn === turn) current.entered = true;
    },
    claim(message) {
      if (!current) return;
      current.entered = true;
      const kind = message?.source?.kind;
      if (CONTEXT_SOURCES.has(kind)) return;
      const input = kind === 'user' && pending.get(message?.id);
      pending.delete(message?.id);
      if (input) current.hasQq = true;
      // 同一回合混入 Web、调度或多个输入时，不能把合并后的结果发给任一目标。
      if (!input || current.target) current.blocked = true;
      if (!current.blocked) {
        current.target = input.target;
        current.avatar = input.avatar;
        current.input = input.input;
      }
    },
    imageInput() {
      return current && !current.blocked && current.target ? current.input : undefined;
    },
    avatar() {
      if (!current || current.blocked || current.target?.scope !== 'group') return null;
      return current.avatar ?? null;
    },
    target(turn) {
      if (!current || current.blocked || (turn !== undefined && current.turn !== turn)) return null;
      return current.target;
    },
    // 仅供诊断使用。来源为 user 也可能是 Web，不能由此推断 QQ 或具体客户端。
    disposition(turn) {
      if (!current || current.turn !== turn) return 'unknown';
      if (current.hasQq) return current.blocked ? 'mixed' : 'qq';
      return current.blocked ? 'unmatched' : 'unclaimed';
    },
    end(turn, reason) {
      if (!current || (turn !== undefined && current.turn !== turn)) return;
      const finished = current;
      current = undefined;
      if (reason !== 'blocked' || turn === undefined || finished.entered) return;
      const target = finished.claims.length === 1 ? pending.get(finished.claims[0])?.target : undefined;
      for (const id of finished.claims) pending.delete(id);
      return target;
    },
  };
}

// 这些宿主注入的背景段不发起新的对话，也不能单独建立 QQ 回复目标。
const CONTEXT_SOURCES = new Set([
  'runtime-context', 'time-context', 'skill-catalog', 'skill-invocation', 'model-selection',
  'tool-registry', 'repeat-tool-reminder', 'todo-reminder', 'plan-mode', 'user-approval',
]);
