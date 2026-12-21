// 可选续答只使用本次确认消息的被动回复目标。没有独立点评模型或主动消息降级。
// 群聊生图耗时通常 15-30 秒：期间群内其他成员的正常闲聊不应打断出图后的锐评续答；
// 仅当权限撤销、配置变化、原会话失效、机器人繁忙或被动回复预算不足时跳过。
import { generatedAttachment, resolveInlinePolicy } from './inline-image.js';
import { appendAssistantRecord } from './message-log.js';
import { appendTranscript, canExtract } from './transcript.js';
import { currentRecordRoute } from '../core/model-route.js';
import { archiveText } from '../core/messages/summary.js';

export function createImageContinuation({ botRuntime, runtime, sender, sentTracker, config, random }) {
  const latestBySender = new Map();

  function senderKey(peer, senderId) {
    return peer + '\0' + (senderId || '');
  }

  function observeInbound(peer, origin) {
    if (!peer || !origin) return;
    // 只追踪同一发言人的最新确认/请求；不再因为同群其他人的正常发言而中止正在进行的出图续答
    const key = senderKey(peer, origin.sender);
    const prev = latestBySender.get(key);
    if (prev && prev.id !== origin.id) {
      prev.controller.abort();
    }
    latestBySender.set(key, { id: origin.id, controller: new AbortController() });
  }

  function capture(job, target, origin) {
    const record = botRuntime.sessions.get(job.peer);
    if (!origin || origin.mixed || origin.id !== target.msgId
        || origin.botId !== botRuntime.id || origin.peer !== job.peer || origin.sender !== job.sender
        || record?.agent !== job.agent) return;
    const key = senderKey(job.peer, job.sender);
    let boundary = latestBySender.get(key);
    if (!boundary || boundary.id !== target.msgId) {
      boundary = { id: target.msgId, controller: new AbortController() };
      latestBySender.set(key, boundary);
    }
    const route = currentRecordRoute(record);
    const reply = { scope: target.scope, targetId: target.targetId, msgId: target.msgId };
    return async ({ mode, ref, valid, signal, safeText }) => {
      if (mode !== 'always' && !(mode === 'random' && random() < 0.5)) return;
      const attachment = generatedAttachment(ref);
      if (!attachment || !botRuntime.continueImage || job.task.status !== 'succeeded' || job.task.continued) return;
      const combined = AbortSignal.any([boundary.controller.signal, signal, AbortSignal.timeout(20_000)]);
      // 图片由媒体通道发送，文字发送器尚未计入，保守地为每张图扣除一次。
      const reserved = job.task.images.length;
      const current = () => {
        const live = currentRecordRoute(record);
        if (live?.provider !== route?.provider || live?.model !== route?.model || combined.aborted
            || !origin.current() || !valid() || botRuntime.sessions.get(job.peer) !== record
            || record.busy || record.pendingDeliveries
            || job.agent.status !== 'idle'
            || (job.agent.inbox?.nextTurn?.length ?? 0) > 0
            || (job.agent.inbox?.nextStep?.length ?? 0) > 0
            || !sender?.canSendPassive(reply, reserved)) return false;
        const permissions = origin.permissions;
        if (permissions && (!permissions.action('chat.use') || !permissions.action('image.view')
            || !permissions.tool(job.name))) return false;
        const settings = botRuntime.readSettingsFor(job.peer);
        const policy = resolveInlinePolicy({ settings: { get: () => settings }, config });
        // 成品图已公开发送到本群，且 continueImageSession 不会持久化图片到共享历史，
        // 因此无需额外强求 recentScope === 'peer'，默认群聊开启 postComment 即可自然锐评。
        return policy.enabled && policy.maxImages > 0 && attachment.bytes <= policy.maxTotalBytes
          && settings.imagegen.postComment === mode;
      };
      if (!current()) return;
      job.task.continued = true;
      const text = safeText(await botRuntime.continueImage(job.peer, { attachment, valid: current, signal: combined }));
      if (!text || !current()) return;
      const result = await sender.sendPassiveOnce(reply, text, { reserved, isCurrent: current });
      if (!result?.ok) return;
      sentTracker?.record(result.result, text, job.peer);
      if (!origin.current() || botRuntime.readSettingsFor(job.peer).messages?.enabled === false
          || origin.permissions?.shared('history.record') === false) return;
      const content = archiveText(text);
      appendAssistantRecord({ messages: runtime.messages, botId: botRuntime.id, peer: job.peer, content, messageId: result.result?.id });
      if (canExtract(origin)) appendTranscript(record, '助手: ' + content, { origin });
    };
  }
  return { observeInbound, capture };
}
