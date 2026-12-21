/** 每个 live Agent 独享。只在内存保存尚未由宿主认领的 QQ 输入。 */
export function createReplyRoutes() {
  const pending = new Map();
  let current;
  return {
    register(id, target, avatar, input, authority) {
      // 头像凭据只随入箱 ID 认领，不混入发给 QQ 的回复目标。
      if (id && target?.targetId) pending.set(id, { target: { ...target }, avatar, input, authority });
    },
    forget(id) { pending.delete(id); },
    // RC.3 拒绝旧回合后会暂停队列。唤醒前只取消明确标记为 QQ 且已失效的等待项，
    // 避免新的请求被旧输入卡住。Web 与任务的消息不会被改动。
    cancelStale(inbox) {
      if (typeof inbox?.remove !== 'function') return;
      for (const message of [...(inbox.nextTurn ?? [])]) {
        if (!message.source?.buddyQq || pending.get(message.id)?.authority?.current()) continue;
        if (inbox.remove(message.id)) pending.delete(message.id);
      }
    },
    clear() {
      pending.clear();
      current = undefined;
    },
    start(turn) { current = { turn, target: null, blocked: false, hasQq: false, claims: [], authorities: new Set() }; },
    // RC.3 先认领，再拍摄工具列表，最后才发送 user/message。此时只收紧，不能授予回复目标。
    inboxClaimed(turn, message) {
      if (!current || current.turn !== turn || CONTEXT_SOURCES.has(message?.source?.kind)) return;
      const id = message?.source?.kind === 'user' ? message.id : undefined;
      const input = pending.get(id);
      if (message?.source?.buddyQq && !input?.authority) current.orphaned = true;
      if (!current.entered) current.claims.push(id);
      if (input) current.incoming = input;
      if (input?.authority) current.authorities.add(input.authority);
      if ((current.incoming || current.hasQq) && (current.claims.length > 1 || current.entered)) {
        current.blocked = true;
      }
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
      if (message?.source?.buddyQq && !input?.authority) current.orphaned = true;
      pending.delete(message?.id);
      if (input) current.hasQq = true;
      if (input?.authority) current.authorities.add(input.authority);
      // 同一回合混入 Web、调度或多个输入时，不能把合并后的结果发给任一目标。
      if (!input || current.target) current.blocked = true;
      if (!current.blocked) {
        current.target = input.target;
        current.avatar = input.avatar;
        current.input = input.input;
        current.authority = input.authority;
      }
    },
    // 只允许在认领后读取。多人合并的 QQ 批次有普通回复目标，没有可委托个人权限的主体。
    authority(turn) {
      if (!current || current.blocked || (turn !== undefined && current.turn !== turn)) return undefined;
      return current.authority;
    },
    stale(turn, qq = []) {
      if (!current || (turn !== undefined && current.turn !== turn)) return qq.length > 0;
      if (qq.some(m => !current.claims.includes(m.id)) || (qq.length && !current.authorities.size)) return true;
      if (current.orphaned) return true;
      for (const authority of current.authorities) if (!authority.current()) return true;
      return false;
    },
    hasAuthority(execute = false) {
      const auth = current?.authority ?? (!execute && current?.incoming?.authority);
      return Boolean(auth?.permissions);
    },
    permits(name, args, execute = false) {
      if (!current || current.blocked || this.toolBlock()) return false;
      const authority = current.authority ?? (!execute && current.incoming?.authority);
      return authority?.permissions?.tool(name, args) === true;
    },
    hasTurnRecall() {
      if (!current || current.blocked || this.toolBlock()) return false;
      return Boolean((current.input ?? current.incoming?.input)?.turnRecall);
    },
    recall(name) {
      if (!current || current.blocked || this.toolBlock()) return '';
      return (current.input ?? current.incoming?.input)?.turnRecall?.[name] || '';
    },
    toolBlock() {
      if (this.stale()) return 'STALE_INPUT';
      if ((current?.hasQq || current?.incoming) && current.blocked) return 'MIXED_INPUT';
      const authority = current?.authority ?? current?.incoming?.authority;
      if (authority?.mixed) return 'MIXED_INPUT';
      return null;
    },
    imageInput() {
      return current && !current.blocked && current.target && !this.toolBlock() ? current.input : undefined;
    },
    avatar() {
      if (!current || current.blocked || current.target?.scope !== 'group' || this.toolBlock()) return null;
      return current.avatar ?? null;
    },
    target(turn) {
      if (!current || current.blocked || (turn !== undefined && current.turn !== turn) || current.authority?.current() === false) return null;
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
      const input = finished.claims.length === 1 ? pending.get(finished.claims[0]) : undefined;
      for (const id of finished.claims) pending.delete(id);
      return input?.authority?.current() === false ? undefined : input?.target;
    },
  };
}

// 这些宿主注入的背景段不发起新的对话，也不能单独建立 QQ 回复目标。
const CONTEXT_SOURCES = new Set([
  'runtime-context', 'time-context', 'skill-catalog', 'skill-invocation', 'model-selection',
  'tool-registry', 'repeat-tool-reminder', 'todo-reminder', 'plan-mode', 'user-approval',
]);
