/**
 * tools/index —— 插件作用域工具工厂（v2 入口）。
 *
 * 契约（host/agent.js 在 agent setup 时调用一次）：
 *   createToolFactory({ ctx, runtime, logger }) -> async ({ agentCtx, agent, runtime: botRuntime,
 *     settings, peer, botId }) => { registered: string[] }
 *
 * 约束：
 *   - 只注册到 **agent scope**（agentCtx.tools.register），不注册全局；工具随 agent 生命周期释放；
 *   - 「能力开关」与 deny/allow 列表由 lib/tools/catalog.js 统一判定（与 host/tools.js 的全局
 *     工具策略同源），未装配依赖的工具降级不注册（只 warn，不阻断 agent 创建）；
 *   - 发送类工具的执行通道来自 botRuntime.transport（qq 传输层暴露的 messageSender/mediaSender），
 *     按调用时现取，支持「先建 agent 后启动传输层」的顺序；
 *   - 依赖（memory/kb/members/stickers/oneShot）全部来自 runtime，缺失即降级。
 */
import { readToolView, hasRootRegistry } from '../host/tool-registry.js';
import path from 'node:path';
import { currentRecordRoute } from '../core/model-route.js';

import {
  isPluginToolEnabled, isToolAllowed, enabledPluginTools, relatedToolNames, tierOf,
} from './catalog.js';
import { isToolActive } from './activation.js';
import { createImageTools } from './imagegen.js';
import { createEnableTools } from './enable.js';
import { mountableToolNames } from '../host/tool-mounts.js';
import { createSendFileTools, SEND_FILE_TOOL_NAME } from './send-file.js';
import { createSendCardTools, SEND_CARD_TOOL_NAME } from './send-card.js';
import { createQuoteReplyTools, QUOTE_REPLY_TOOL_NAME } from './quote-reply.js';
import { createVisionTools, DESCRIBE_IMAGE_TOOL_NAME, VIEW_AVATAR_TOOL_NAME } from './vision.js';
import { resolveGroupAvatar } from '../qq/avatar-access.js';
import { createViewBudget } from '../qq/inline-image.js';
import { createVoiceTools, SPEAK_TOOL_NAME } from './voice.js';
import { createStickerTools, STICKER_SAVE_TOOL_NAME, STICKER_SEND_TOOL_NAME } from './sticker-tools.js';
import { createDataTools } from './data-tools.js';

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 会话适配器（工具层用）：只暴露 findByAgent。
 * 与 lib/qq/session-adapter.js 同语义，但这里不依赖 qq/（tools 是上层，避免循环/反向依赖）。
 */
function createAgentLookup(botRuntime, logger) {
  return {
    findByAgent(agent) {
      try {
        if (!agent || !botRuntime || !(botRuntime.sessions instanceof Map)) return null;
        const agentSessionId = agent.session && agent.session.id !== undefined ? String(agent.session.id) : '';
        for (const record of botRuntime.sessions.values()) {
          if (record && record.agent === agent) return record;
        }
        if (agentSessionId !== '') {
          for (const record of botRuntime.sessions.values()) {
            if (record && String(record.sessionId) === agentSessionId) return record;
          }
        }
        return null;
      } catch (err) {
        logger?.warn?.('工具层 findByAgent 失败: ' + errText(err));
        return null;
      }
    },
  };
}

/**
 * 传输层通道代理：按调用时现取 botRuntime.transport，未启动时给出可读错误。
 * 工具定义只捕获这个代理对象，因此「agent 先创建、传输层后启动」也能用。
 */
function createTransportProxies(botRuntime) {
  function requireTransport() {
    const transport = botRuntime && botRuntime.transport ? botRuntime.transport : null;
    if (!transport) throw new Error('QQ 传输层尚未启动，无法发送消息');
    return transport;
  }
  const mediaSender = {
    sendImage: (target, source) => {
      const sender = requireTransport().mediaSender;
      if (!sender || typeof sender.sendImage !== 'function') throw new Error('媒体发送通道不可用（sendImage）');
      return sender.sendImage(target, source);
    },
    sendVideo: (target, source) => {
      const sender = requireTransport().mediaSender;
      if (!sender || typeof sender.sendVideo !== 'function') throw new Error('媒体发送通道不可用（sendVideo）');
      return sender.sendVideo(target, source);
    },
    sendVoice: (target, source) => {
      const sender = requireTransport().mediaSender;
      if (!sender || typeof sender.sendVoice !== 'function') throw new Error('媒体发送通道不可用（sendVoice）');
      return sender.sendVoice(target, source);
    },
    sendFile: (target, source, opts) => {
      const sender = requireTransport().mediaSender;
      if (!sender || typeof sender.sendFile !== 'function') throw new Error('媒体发送通道不可用（sendFile）');
      return sender.sendFile(target, source, opts);
    },
  };
  const messageSender = {
    sendCard: (target, card, opts) => {
      const sender = requireTransport().messageSender;
      if (!sender || typeof sender.sendCard !== 'function') throw new Error('消息发送通道不可用（sendCard）');
      return sender.sendCard(target, card, opts);
    },
    sendMarkdown: (target, text, opts) => {
      const sender = requireTransport().messageSender;
      if (!sender || typeof sender.sendMarkdown !== 'function') throw new Error('消息发送通道不可用（sendMarkdown）');
      return sender.sendMarkdown(target, text, opts);
    },
    sendProactive: (target, text, opts) => {
      const sender = requireTransport().messageSender;
      if (!sender || typeof sender.sendProactive !== 'function') throw new Error('消息发送通道不可用（sendProactive）');
      return sender.sendProactive(target, text, opts);
    },
  };
  return { mediaSender, messageSender };
}

export const REGISTERED_PLUGIN_TOOLS = Symbol.for('qqbot-buddy.registeredPluginTools');

/**
 * 创建工具工厂。
 * @param {{ctx: object, runtime: object, logger: object}} deps
 * @returns {(args: object) => Promise<{registered: string[], skipped: string[]}>}
 */
export function createToolFactory({ ctx, runtime, logger } = {}) {
  const log = logger || console;

  return async function registerAgentTools({ agentCtx, agent, runtime: botRuntime, settings, peer, botId } = {}) {
    const registered = [];
    const skipped = [];
    const mountedNames = agent && typeof agent === 'object'
      ? (agent[REGISTERED_PLUGIN_TOOLS] instanceof Set
        ? agent[REGISTERED_PLUGIN_TOOLS]
        : (agent[REGISTERED_PLUGIN_TOOLS] = new Set()))
      : new Set();
    const isSyncPass = mountedNames.size > 0;
    const toolsApi = agentCtx && agentCtx.tools ? agentCtx.tools : null;
    if (!toolsApi || typeof toolsApi.register !== 'function') {
      log.warn?.('agentCtx.tools 不可用，跳过作用域工具注册');
      return { registered, skipped };
    }
    const effectiveSettings = settings && typeof settings === 'object' ? settings : {};
    /**
     * 严格读取当前生效配置（用于每步准入 when）：
     *  - 若存在真实运行态（readSettingsFor），读失败直接抛错，由 isAdmittedNow fail-closed 拒绝，
     *    绝不回退到创建时快照（避免配置读故障时放行已禁用工具）；
     *  - 仅在无 live reader（纯单测 stub）时沿用创建时快照。
     */
    const readAdmissionSettings = () => {
      if (botRuntime && typeof peer === 'string') {
        if (typeof botRuntime.readSettingsFor === 'function') {
          const fresh = botRuntime.readSettingsFor(peer);
          if (!fresh || typeof fresh !== 'object' || Array.isArray(fresh)) {
            throw new Error('invalid effective settings');
          }
          return fresh;
        }
        if (typeof botRuntime.settingsFor === 'function') {
          const fresh = botRuntime.settingsFor(peer);
          if (!fresh || typeof fresh !== 'object' || Array.isArray(fresh)) {
            throw new Error('invalid effective settings');
          }
          if (Object.keys(fresh).length > 0) return fresh;
        }
      }
      return effectiveSettings;
    };

    /**
     * 生效设置：优先按 peer 现读（热更新），供工具 execute 读业务参数。
     * 注意单测 stub 的 settingsFor 常返回 {}，为空对象时沿用 setup 快照。
     */
    const currentSettings = () => {
      try {
        if (botRuntime && typeof peer === 'string') {
          if (typeof botRuntime.readSettingsFor === 'function') {
            const fresh = botRuntime.readSettingsFor(peer);
            if (fresh && typeof fresh === 'object' && !Array.isArray(fresh)) return fresh;
          } else if (typeof botRuntime.settingsFor === 'function') {
            const fresh = botRuntime.settingsFor(peer);
            if (fresh && typeof fresh === 'object' && Object.keys(fresh).length > 0) return fresh;
          }
        }
      } catch { /* 读不到就沿用创建时快照 */ }
      return effectiveSettings;
    };

    const ownerId = String(botId || (botRuntime && botRuntime.id) || '');
    const cwd = botRuntime && typeof botRuntime.cwd === 'string' ? botRuntime.cwd : process.cwd();
    const mediaDir = path.join(cwd, 'media');
    const toolRuntime = runtime || {};
    const config = Object.assign({}, toolRuntime.cfg && typeof toolRuntime.cfg === 'object' ? toolRuntime.cfg : {}, {
      cwd,
      mediaDir,
      appId: botRuntime && botRuntime.bot ? botRuntime.bot.appId : '',
    });
    const manager = createAgentLookup(botRuntime, log);
    const { mediaSender, messageSender } = createTransportProxies(botRuntime);

    /**
     * 注册一组定义：先展开「兼容别名」（模型猜错名也能用，见 lib/tools/aliases.js），
     * 再按能力/allow/deny 过滤；单个失败不影响其它工具。
     */
    /** 某工具此刻是否准入（每步按最新配置实时判定，配置读失败一律 fail-closed 拒绝）。 */
    function isAdmittedNow(name, { force = false } = {}) {
      try {
        if (botRuntime?.sessions?.get(peer)?.replyRoutes?.toolBlock?.()) return false;
        const settingsNow = readAdmissionSettings();
        const routes = botRuntime?.sessions?.get(peer)?.replyRoutes;
        if (routes?.hasAuthority?.() && !routes.permits(name)) return false;
        const denyList = Array.isArray(settingsNow.tools?.deny) ? settingsNow.tools.deny : [];
        if (relatedToolNames(name).some((item) => denyList.includes(item))) return false;
        if (force) return true;
        if (!isToolAllowed({ settings: settingsNow, name })) return false;
        return isToolActive({ runtime: botRuntime, peer, name, settings: settingsNow });
      } catch {
        return false;
      }
    }

    function registerDefs(defs, sourceLabel, { force = false, dynamic = false } = {}) {
      // 阶段 4：不再默认注册兼容别名 Schema（每轮节省 ~3.6K 字符固定负载）；
      // TOOL_ALIASES 保留用于历史配置策略兼容与 qqbot_enable 名称归一。
      for (const definition of Array.isArray(defs) ? defs : []) {
        if (!definition || typeof definition.name !== 'string' || definition.name === '') continue;
        if (mountedNames.has(definition.name)) continue;
        const settingsNow = currentSettings();
        const denyList = Array.isArray(settingsNow.tools?.deny) ? settingsNow.tools.deny : [];
        const denied = relatedToolNames(definition.name).some((name) => denyList.includes(name));
        if (!dynamic && denied) { skipped.push(definition.name); continue; }
        if (!dynamic && !force && !isPluginToolEnabled({ settings: settingsNow, name: definition.name })) {
          skipped.push(definition.name);
          continue;
        }
        try {
          // 所有插件工具统一挂 when，按每步最新配置实时判定准入：
          // 既支持被动工具按需唤醒，也确保同一会话中途关闭业务开关或加黑名单后下一步立刻撤出。
          const options = { when: () => isAdmittedNow(definition.name, { force }) };
          const guarded = { ...definition, execute(args, exec) {
            const record = botRuntime?.sessions?.get(peer);
            const routes = record?.replyRoutes;
            const request = routes?.authority?.();
            if (routes?.hasAuthority?.(true) && (!request || exec?.agent !== record?.agent || !routes.permits(definition.name, args, true)))
              throw new Error('当前回合无权执行此工具');
            if (!request) return definition.execute(args, exec);
            const isCurrent = () => routes.authority() === request && request.current() && !exec?.signal?.aborted
              && !routes.toolBlock() && (!routes.hasAuthority(true) || routes.permits(definition.name, args, true));
            if (!isCurrent()) throw new Error('请求权限已失效');
            const privilegedKnowledge = request.permissions
              ? request.permissions.privilegedKnowledge?.() === true
              : request.verifiedAdmin === true;
            return definition.execute(args, {
              ...exec,
              isCurrent,
              permissions: request.permissions,
              sender: request.sender,
              verifiedAdmin: request.verifiedAdmin === true,
              privilegedKnowledge,
            });
          } };
          const dispose = hasRootRegistry(toolsApi) ? toolsApi.register(guarded) : toolsApi.register(guarded, options);
          if (typeof dispose === 'function') {
            // 工具随 agent/scope 生命周期释放；宿主 ctx.effect 统一兜底（register 自身也可能返回 disposer）
            try {
              if (typeof agentCtx.effect === 'function') agentCtx.effect(() => () => {
                mountedNames.delete(definition.name);
                try { dispose(); } catch { /* ignore */ }
              }, 'qqbot-buddy.tool:' + definition.name);
            } catch { /* effect 不可用时不额外绑定 */ }
          }
          mountedNames.add(definition.name);
          registered.push(definition.name);
        } catch (err) {
          log.warn?.('注册工具 ' + definition.name + '（' + sourceLabel + '）失败: ' + errText(err));
        }
      }
    }

    // ── QQ 发送类 ──────────────────────────────────────────────
    try {
      registerDefs(createSendFileTools({ sender: mediaSender, manager, config, logger: log, mediaDir }), 'send-file');
    } catch (err) { log.warn?.('创建 qqbot_send_file 失败: ' + errText(err)); }
    try {
      registerDefs(createSendCardTools({ sender: messageSender, manager, logger: log }), 'send-card');
    } catch (err) { log.warn?.('创建 qqbot_send_card 失败: ' + errText(err)); }
    try {
      registerDefs(createQuoteReplyTools({ manager, logger: log }), 'quote-reply');
    } catch (err) { log.warn?.('创建 qqbot_quote_reply 失败: ' + errText(err)); }

    // 原生与外部工具可能在同一会话里切换。注册定义，声明和执行仍按当前配置档准入。
    if (botRuntime?.transport && 'imageRequests' in botRuntime.transport) {
      registerDefs(createImageTools({
        getAvatar: peer?.startsWith('group:') ? async (args, exec) => {
          if (!isAdmittedNow('qqbot_get_avatar') || !botRuntime.transport?.imageRequests?.getAvatar ||
              !args || Object.keys(args).length) return { text: '无法获取头像。' };
          return botRuntime.transport.imageRequests.getAvatar({ peer, agent: exec?.agent, signal: exec?.signal });
        } : undefined,
        prepare: (name, args, exec) => {
          if (!isAdmittedNow(name) || !botRuntime.transport?.imageRequests) return { text: '本轮未开放原生绘图。' };
          return botRuntime.transport.imageRequests.prepare({ peer, name, args, agent: exec?.agent, signal: exec?.signal });
        },
      }), 'imagegen', { dynamic: true });
    }

    // ── 看图（runtime.oneShot + 宿主 attachments）─────────────
    try {
      registerDefs(createVisionTools({
        ctx, botId: ownerId,
        runtime: toolRuntime,
        config,
        // 配置档 vision.* 热更新：每次 execute 现读
        getSettings: currentSettings,
        getModelRoute: () => currentRecordRoute(botRuntime.sessions.get(peer)),
        getImageInput: caller => isAdmittedNow(DESCRIBE_IMAGE_TOOL_NAME)
          ? botRuntime?.transport?.imageRequests?.visionInput?.(peer, caller) : undefined,
        getAvatar: peer?.startsWith('group:') && toolRuntime.members?.avatars ? (caller, target = '') => {
          const record = botRuntime.sessions.get(peer);
          if (!caller || caller !== record?.agent || botRuntime.retired || botRuntime.disposing
              || !isAdmittedNow(VIEW_AVATAR_TOOL_NAME)) return null;
          const avatar = record.replyRoutes?.avatar();
          if (!avatar || avatar.peer !== peer || avatar.botId !== ownerId
              || toolRuntime.config.getBot(ownerId)?.appId !== avatar.appId) return null;
          const cleanTarget = typeof target === 'string' ? target.trim() : '';
          if (!cleanTarget || ['self', 'me', '我', '本人', '自己', '我的', '我的头像'].includes(cleanTarget.toLowerCase())) {
            return avatar;
          }
          const resolved = resolveGroupAvatar({
            db: toolRuntime.db,
            members: toolRuntime.members,
            botId: ownerId,
            appId: avatar.appId,
            peer,
            senderId: avatar.openid,
            quoteAuthorId: avatar.quoteAuthorId,
            mentionedOpenids: avatar.mentionedOpenids,
            settings: currentSettings(),
            target: cleanTarget,
            purpose: 'view',
          });
          return resolved.ok ? { avatar: resolved.avatar } : { error: resolved.message };
        } : undefined,
        reserveAvatarView: peer?.startsWith('group:') && toolRuntime.members?.avatars ? async (caller, bytes, mediaType) => {
          const record = botRuntime.sessions.get(peer);
          if (!caller || caller !== record?.agent || botRuntime.retired || botRuntime.disposing
              || !isAdmittedNow(VIEW_AVATAR_TOOL_NAME)) return null;
          const shared = botRuntime?.transport?.imageRequests?.visionInput?.(peer, caller)?.reserveView;
          if (typeof shared === 'function') return shared(bytes, mediaType);
          const budget = createViewBudget({
            manager: {
              ctx,
              resolveModelRouteFor: (rec) => botRuntime?.resolveModelRouteFor?.(rec),
              resolveModelRoute: () => botRuntime?.resolveModelRoute?.(),
            },
            record,
            settings: { get: () => currentSettings() },
            config,
            blocks: [],
          });
          return budget(bytes, mediaType);
        } : undefined,
        logger: log,
      }), 'vision');
    } catch (err) { log.warn?.('创建 qqbot_describe_image 失败: ' + errText(err)); }

    // ── 语音合成（runtime.tts，未装配时降级不注册）────────────
    // 能力开关 tools.capabilities.voice 默认关：只在用户显式开启时注册 qqbot_speak。
    try {
      registerDefs(createVoiceTools({
        tts: toolRuntime.tts,
        manager,
        mediaSender,
        getSettings: currentSettings,
        config,
        logger: log,
      }), 'voice');
    } catch (err) { log.warn?.('创建 qqbot_speak 失败: ' + errText(err)); }

    // ── 表情包（runtime.stickers，未装配时降级不注册）──────────
    try {
      registerDefs(createStickerTools({
        getImageInput: caller => isAdmittedNow('qqbot_sticker_save') && isAdmittedNow(DESCRIBE_IMAGE_TOOL_NAME)
          ? botRuntime?.transport?.imageRequests?.visionInput?.(peer, caller) : undefined,
        stickers: toolRuntime.stickers,
        botId: ownerId,
        cwd,
        getMediaSender: () => {
          const transport = botRuntime && botRuntime.transport ? botRuntime.transport : null;
          return transport ? transport.mediaSender : null;
        },
        manager,
        settings: effectiveSettings,
        getSettings: currentSettings,
        config,
        mediaDir,
        logger: log,
      }), 'sticker');
    } catch (err) { log.warn?.('创建表情包工具失败: ' + errText(err)); }

    // ── 数据类工具（memory/knowledge/members；store 未装配时自动降级）──
    try {
      registerDefs(createDataTools({
        db: toolRuntime.db,
        memory: toolRuntime.memory,
        kb: toolRuntime.kb,
        members: toolRuntime.members,
        // 消息流水（L0）：让模型能主动检索历史，而不是只看内存里的最近 20 条
        messages: toolRuntime.messages,
        botId: ownerId,
        appId: botRuntime && botRuntime.bot ? botRuntime.bot.appId : '',
        getBot: () => (botRuntime && botRuntime.transport ? botRuntime.transport.bot : null),
        manager,
        // 当前会话 peer，chat_history_recent 不传 peer 时用它
        resolvePeer: (agent) => {
          try {
            const rec = manager && typeof manager.findByAgent === 'function' ? manager.findByAgent(agent) : null;
            return rec && typeof rec.peer === 'string' ? rec.peer : '';
          } catch { return ''; }
        },
        logger: log,
      }), 'data');
    } catch (err) { log.warn?.('创建数据类工具失败: ' + errText(err)); }

    // ── 元工具 qqbot_enable：点亮被动能力 ─────────────────────
    // force=true：即使 Profile 用了 allow 白名单也要注册（否则被动工具没有点亮的入口）；
    // 显式 deny 仍然优先（registerDefs 内部判断）。
    try {
      registerDefs(createEnableTools({
        manager,
        runtime: botRuntime,
        getSettings: currentSettings,
        knownTools: (agent) => {
          const out = new Set();
          try {
            const view = readToolView(agentCtx.tools, agent);
            if (view && view.knownNames instanceof Set) {
              for (const name of view.knownNames) out.add(name);
            } else if (view && view.visible instanceof Map) {
              for (const name of view.visible.keys()) out.add(name);
            }
          } catch { /* ignore */ }
          // 合并本机已安装、可按需动态挂载的宿主能力插件（如 fs/fs-search/bash/jobs），
          // 避免挂载前不在 view.knownNames 里被误判成「本机未安装」。
          try {
            for (const name of mountableToolNames({ agentCtx })) out.add(name);
          } catch { /* ignore */ }
          return out;
        },
        ...(hasRootRegistry(toolsApi) ? {
          visibleTools: async agent => new Set(readToolView(toolsApi, agent).visible.keys()),
        } : typeof toolsApi.resolve === 'function' ? {
          visibleTools: async (agent, signal) => {
            let modelSelection = null;
            try { modelSelection = agent?.model?.current?.() || null; } catch { modelSelection = null; }
            if (!modelSelection) {
              try {
                const cfg = agent?.session?.requestHeader?.()?.config;
                if (cfg && typeof cfg.provider === 'string' && cfg.provider !== ''
                  && typeof cfg.model === 'string' && cfg.model !== '') {
                  modelSelection = {
                    provider: cfg.provider,
                    model: cfg.model,
                    ...(typeof cfg.reasoningEffort === 'string' && cfg.reasoningEffort !== ''
                      ? { reasoningEffort: cfg.reasoningEffort } : {}),
                  };
                }
              } catch { modelSelection = null; }
            }
            if (!modelSelection) return null;
            const selection = await toolsApi.resolve({ agent, modelSelection, signal: signal ?? new AbortController().signal });
            try { return new Set(selection.view(agent).keys()); } finally { selection.dispose(); }
          },
        } : {}),
        onActivated: async (agent) => {
          if (botRuntime && typeof botRuntime.refreshToolPolicy === 'function') {
            await botRuntime.refreshToolPolicy(agent);
          }
        },
        logger: log,
      }), 'enable', { force: true });
    } catch (err) { log.warn?.('创建 qqbot_enable 失败: ' + errText(err)); }

    // 诊断：期望的工具名（enabledPluginTools）与实际注册的差异只在依赖缺失时出现；热同步仅在新增工具时记日志
    if (!isSyncPass || registered.length > 0) {
      log.info?.((isSyncPass ? '作用域工具热补挂：' : '作用域工具已注册：')
        + (registered.length > 0 ? registered.join(', ') : '(无)')
        + (!isSyncPass && skipped.length > 0 ? '；因能力关闭跳过：' + skipped.join(', ') : ''));
    }
    return { registered, skipped };
  };
}

export {
  SEND_FILE_TOOL_NAME,
  SEND_CARD_TOOL_NAME,
  QUOTE_REPLY_TOOL_NAME,
  DESCRIBE_IMAGE_TOOL_NAME,
  VIEW_AVATAR_TOOL_NAME,
  SPEAK_TOOL_NAME,
  STICKER_SAVE_TOOL_NAME,
  STICKER_SEND_TOOL_NAME,
  enabledPluginTools,
};

export default createToolFactory;
