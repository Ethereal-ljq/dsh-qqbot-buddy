// 可选续答只使用本次确认消息的被动回复目标。没有独立点评模型或主动消息降级。
import { generatedAttachment, resolveInlinePolicy } from './inline-image.js';
import { appendAssistantRecord } from './message-log.js';
import { appendTranscript, canExtract } from './transcript.js';
import { currentRecordRoute } from '../core/model-route.js';
import { archiveText } from '../core/messages/summary.js';

export function createImageContinuation({botRuntime, runtime, sender, sentTracker, config, random}) {
  const latest = new WeakMap();
  function observeInbound(peer, origin) {
    const agent = botRuntime.sessions.get(peer)?.agent;
    if (!agent) return;
    latest.get(agent)?.controller.abort();
    latest.set(agent,{id:origin.id,controller:new AbortController()});
  }

  // 在开始绘图之前拍摄会话边界，绘图期间或生成文字期间有新消息均放弃续答。
  function capture(job, target, origin) {
    const record = botRuntime.sessions.get(job.peer);
    const boundary = latest.get(job.agent);
    const nodes = job.agent.session?.surface?.nodes;
    if (!origin || origin.mixed || !boundary || boundary.id !== target.msgId || origin.id !== target.msgId ||
        origin.botId !== botRuntime.id || origin.peer !== job.peer || origin.sender !== job.sender ||
        record?.agent !== job.agent || !nodes?.length || record.busy || record.pendingDeliveries ||
        job.agent.status !== 'idle' || job.agent.inbox?.nextTurn?.length !== 0 || job.agent.inbox?.nextStep?.length !== 0) return;
    const last = nodes.at(-1);
    const route = currentRecordRoute(record);
    const reply = {scope:target.scope,targetId:target.targetId,msgId:target.msgId};
    return async ({mode, ref, valid, signal, safeText}) => {
      if (mode !== 'always' && !(mode === 'random' && random() < 0.5)) return;
      const attachment = generatedAttachment(ref);
      if (!attachment || !botRuntime.continueImage || job.task.status !== 'succeeded' || job.task.continued) return;
      const combined = AbortSignal.any([boundary.controller.signal,signal,AbortSignal.timeout(12_000)]);
      // 图片由媒体通道发送，文字发送器尚未计入，保守地为每张图扣除一次。
      const reserved = job.task.images.length;
      const current = () => {
        const live = currentRecordRoute(record);
        if (live?.provider !== route?.provider || live?.model !== route?.model || combined.aborted || !origin.current() || !valid() || botRuntime.sessions.get(job.peer) !== record ||
            job.agent.session.surface.nodes.at(-1) !== last || record.busy || record.pendingDeliveries ||
            job.agent.status !== 'idle' || job.agent.inbox.nextTurn.length || job.agent.inbox.nextStep.length ||
            !sender?.canSendPassive(reply,reserved)) return false;
        const permissions = origin.permissions;
        if (permissions && (!permissions.action('chat.use') || !permissions.action('image.view') ||
            !permissions.tool(job.name) || (reply.scope === 'group' && !permissions.shared('image.view')))) return false;
        const settings = botRuntime.readSettingsFor(job.peer);
        const policy = resolveInlinePolicy({settings:{get:()=>settings},config});
        return policy.enabled && policy.maxImages > 0 && attachment.bytes <= policy.maxTotalBytes &&
          settings.imagegen.postComment === mode && settings.vision?.recentWindowMinutes !== 0 &&
          (reply.scope !== 'group' || settings.vision?.recentScope === 'peer');
      };
      if (!current()) return;
      job.task.continued = true;
      const text = safeText(await botRuntime.continueImage(job.peer,{attachment,valid:current,signal:combined}));
      if (!text || !current()) return;
      const result = await sender.sendPassiveOnce(reply,text,{reserved,isCurrent:current});
      if (!result?.ok) return;
      sentTracker?.record(result.result,text,job.peer);
      if (!origin.current() || botRuntime.readSettingsFor(job.peer).messages?.enabled === false ||
          origin.permissions?.shared('history.record') === false) return;
      const content = archiveText(text);
      appendAssistantRecord({messages:runtime.messages,botId:botRuntime.id,peer:job.peer,content,messageId:result.result?.id});
      if (canExtract(origin)) appendTranscript(record,'助手: '+content,{origin});
    };
  }
  return { observeInbound, capture };
}
