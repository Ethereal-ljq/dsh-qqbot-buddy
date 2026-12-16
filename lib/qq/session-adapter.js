/**
 * session-adapter —— 把 v2 host（BotRuntime + agent host）适配成 v1 协议模块认识的
 * SessionManager 接口。
 *
 * 只做转接，不重复实现会话逻辑：v2 的会话创建/恢复/销毁由 host/agent.js 的
 * BotRuntime 承担（v1 的 session-manager.js 不移植）。协议模块（inbound/outbound/
 * commands/adaptive/interaction）历史上调用这些方法：
 *
 *   getOrCreate(scope, peerId, senderId, replyTarget) -> record
 *   getSessionRecord(scope, peerId) -> record | null
 *   findBySessionId(sessionId) -> record | null   （出站 session/event 反查）
 *   reset(scope, peerId) -> {resumable:number}
 *   previousCount(scope, peerId) -> number
 *   resolveModelRoute(record?) -> {route:{provider,model}} | undefined
 *   size / ctx
 *
 * record 就是 BotRuntime.sessions 里的那条记录（agent/sessionId/peer/handle/...），
 * 协议层会在上面挂 replyTarget / quoteNext / turn 等运行期字段，与 v1 行为一致。
 */
import { readToolView } from '../host/tool-registry.js';
import { formatPeer } from '../core/peer.js';

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @param {object} args
 * @param {object} args.botRuntime BotRuntime 实例
 * @param {object} args.logger 日志
 */
export function createSessionAdapter({ botRuntime, logger } = {}) {
  const log = logger || console;
  const host = botRuntime && botRuntime.host ? botRuntime.host : null;

  /** scope/peerId（v1 参数）-> v2 peer（'group:<openid>' / 'c2c:<openid>'）。 */
  function peerOf(scope, peerId) {
    return formatPeer(scope, peerId);
  }

  function settingsOf(peer) {
    try {
      return botRuntime && typeof botRuntime.settingsFor === 'function' ? botRuntime.settingsFor(peer) : {};
    } catch {
      return {};
    }
  }

  /** 从 v2 设置里的 model.provider/model.model 解析路由（inline-image 门控用）。 */
  function resolveModelRouteFor(record) {
    try {
      const settings = record && record.settings && typeof record.settings === 'object'
        ? record.settings
        : settingsOf(record && record.peer);
      const model = settings && settings.model && typeof settings.model === 'object' ? settings.model : {};
      const provider = typeof model.provider === 'string' ? model.provider.trim() : '';
      const name = typeof model.model === 'string' ? model.model.trim() : '';
      if (provider === '' || name === '') return undefined;
      return { route: { provider, model: name }, source: 'settings' };
    } catch {
      return undefined;
    }
  }

  /** 读 agent 当前可见的工具名（读不到返回空数组，绝不抛）。 */
  async function visibleToolsOf(peer, record) {
    try {
      const ref = botRuntime && botRuntime.promptRefs ? botRuntime.promptRefs.get(peer) : null;
      const agentCtx = ref && ref.agentCtx ? ref.agentCtx : null;
      const agent = record && record.agent ? record.agent : ref && ref.agent;
      if (!agentCtx || !agent || !agentCtx.tools) return [];
      const view = readToolView(agentCtx.tools, agent);
      return view && view.visible ? [...view.visible.keys()] : [];
    } catch {
      return [];
    }
  }

  return {
    /** 宿主 ctx（inline-image 取 attachments/llm 服务用）。 */
    ctx: host ? host.ctx : undefined,

    get size() {
      return botRuntime && botRuntime.sessions instanceof Map ? botRuntime.sessions.size : 0;
    },

    /** v1 的 manager.getSessionRecord：只查，不创建。 */
    getSessionRecord(scope, peerId) {
      const peer = peerOf(scope, peerId);
      if (peer === '' || !botRuntime || !(botRuntime.sessions instanceof Map)) return null;
      return botRuntime.sessions.get(peer) || null;
    },

    /**
     * v1 的 manager.getOrCreate：v2 交给 BotRuntime（确定性 sessionId，重启可 resume）。
     * 受管会话等宿主认领输入 ID 后再设置目标，避免下一条入站覆盖执行中的回合。
     * 旧适配器记录仍直接保存回复目标。
     */
    async getOrCreate(scope, peerId, senderId, replyTarget) {
      const peer = peerOf(scope, peerId);
      if (peer === '') throw new Error('非法会话标识: ' + String(scope) + ':' + String(peerId));
      const record = await botRuntime.getOrCreate(peer);
      if (record) {
        if (!record.replyRoutes && replyTarget && typeof replyTarget === 'object') record.replyTarget = replyTarget;
        if (typeof senderId === 'string' && senderId !== '') record.senderId = senderId;
        record.lastActivity = Date.now();
      }
      return record;
    },

    /**
     * 手动自愈：强制重挂当前会话的插件作用域工具。
     *
     * 场景：服务重启后部分被 resume 的会话会丢掉 qqbot_* / memory_* 等工具
     * （实测 36 -> 7），模型于是说「这轮没挂工具」。自动自愈在每轮投递前兜底，
     * 这里给 /heal 命令与控制台按钮一个手动入口，立即生效、不用等下一轮。
     *
     * @returns {Promise<{ok:boolean, reason?:string, tools?:string[]}>}
     */
    async healTools(scope, peerId) {
      const peer = peerOf(scope, peerId);
      if (peer === '' || !botRuntime) return { ok: false, reason: '非法会话标识' };
      if (typeof botRuntime.ensureAgentTools !== 'function') return { ok: false, reason: '当前版本不支持工具自愈' };

      let record = botRuntime.sessions instanceof Map ? botRuntime.sessions.get(peer) : null;
      // 重启后第一条消息就是 /heal 时还没有 agent（命令在 agent 创建之前处理）。
      // 这里直接建一个：建的过程中 setup 会把工具挂上，正是用户想要的结果，
      // 不必让他「先聊一句再试」——而那一条恰恰会让 /heal 失去意义。
      let created = false;
      if (!record) {
        if (typeof botRuntime.getOrCreate !== 'function') {
          return { ok: false, reason: '当前会话还没有 agent（先聊一句再试）' };
        }
        try {
          record = await botRuntime.getOrCreate(peer);
          created = true;
        } catch (err) {
          return { ok: false, reason: '创建会话失败: ' + (err && err.message ? err.message : String(err)) };
        }
        if (!record) return { ok: false, reason: '创建会话失败（宿主未返回记录）' };
      }

      // 新建时 setup 已经挂过一遍，优先不重复挂（避免重复注册告警）；
      // 只有确实看不到工具时才强制补挂一次兜底。
      let remounted = false;
      let tools = await visibleToolsOf(peer, record);
      if (!created || tools.length === 0) {
        remounted = await botRuntime.ensureAgentTools(record, { force: true });
        tools = await visibleToolsOf(peer, record);
      }
      if (!created && !remounted) return { ok: false, reason: '重挂未执行（宿主工具工厂不可用）', tools };
      return { ok: true, tools, created, remounted };
    },

    /** 出站事件用：只反查当前 BotRuntime 仍持有的会话。 */
    findBySessionId(sessionId) {
      try {
        const found = host && typeof host.findSession === 'function' ? host.findSession(String(sessionId)) : null;
        if (!found || !botRuntime || found.runtime !== botRuntime) return null;
        const sessions = botRuntime.sessions;
        if (!(sessions instanceof Map)) return null;
        const record = sessions.get(found.peer);
        return record && String(record.sessionId) === String(sessionId) ? record : null;
      } catch (err) {
        log.warn?.('findBySessionId 失败: ' + errText(err));
        return null;
      }
    },

    /**
     * /new：轮换会话 epoch（host BotRuntime.reset）+ 释放当前 agent。
     * epoch+1 后 sessionId 变化 = 下一次消息创建全新会话；旧会话持久化记录仍在磁盘，
     * 供后续 /resume 找回（v2 暂未实现恢复栈，previousCount 恒为 0）。
     * host 未提供 reset 时退化为「只释放当前 agent」（旧行为）。
     */
    async reset(scope, peerId) {
      const peer = peerOf(scope, peerId);
      if (peer === '') return { resumable: 0 };
      if (botRuntime && typeof botRuntime.reset === 'function') {
        try {
          const result = await botRuntime.reset(peer);
          return { resumable: 0, ...(result && typeof result === 'object' ? result : {}) };
        } catch (err) {
          log.warn?.('轮换会话 epoch 失败，退化为仅释放当前会话: ' + errText(err));
        }
      }
      if (!botRuntime || !(botRuntime.sessions instanceof Map)) return { resumable: 0 };
      const record = botRuntime.sessions.get(peer);
      if (!record) return { resumable: 0 };
      botRuntime.sessions.delete(peer);
      try {
        if (host && host.sessionIndex) host.sessionIndex.delete(String(record.sessionId));
      } catch { /* 索引清理失败不影响主流程 */ }
      try {
        await record.handle?.dispose?.();
      } catch (err) {
        log.warn?.('释放会话失败（忽略）: ' + errText(err));
      }
      return { resumable: 0 };
    },

    /**
     * dsh agent -> 会话记录（工具在执行时用 exec.agent 定位当前 QQ 会话）。
     * 先按对象引用匹配（BotRuntime 记录里保存的就是同一个 agent 实例），
     * 兜底按 session id 匹配（resume 后对象可能换新）。
     */
    findByAgent(agent) {
      if (!agent || !botRuntime || !(botRuntime.sessions instanceof Map)) return null;
      const agentSessionId = agent.session && agent.session.id !== undefined ? String(agent.session.id) : '';
      for (const record of botRuntime.sessions.values()) {
        if (!record) continue;
        if (record.agent === agent) return record;
      }
      if (agentSessionId !== '') {
        for (const record of botRuntime.sessions.values()) {
          if (record && String(record.sessionId) === agentSessionId) return record;
        }
      }
      return null;
    },

    /** v2 没有「上一个被 /new 替换掉的会话」栈。 */
    previousCount() {
      return 0;
    },

    /** v2 没有会话恢复栈。 */
    async resumePrevious() {
      return { ok: false };
    },

    resolveModelRouteFor,
    configuredModel(scope, peerId) {
      const peer = peerOf(scope, peerId);
      if (!peer) return undefined;
      return botRuntime?.configuredModelFor?.(peer) ?? settingsOf(peer).model;
    },
    resolveModelRoute() {
      return resolveModelRouteFor(null);
    },
  };
}

export default createSessionAdapter;
