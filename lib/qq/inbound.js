/**
 * inbound —— 把经过中间件管线的 QQ 消息组装成 agent 可读的一条 UserMessage。
 *
 * 组装层次（DESIGN 约定）：
 *   1. 媒体元数据行：图片 / 视频 / 文件（下载成功给本地绝对路径，失败降级为文件名或占位）
 *   2. ARK 卡片行：分享的小程序 / 图文 / 链接卡片拼成 [卡片:模板名] 标题｜来源｜摘要｜链接
 *      （渲染规则见 card-render.js；卡片同时记进回查表，供群历史回填）
 *   3. 引用消息块：[Quoted message begins]...[Quoted message ends][Current message]
 *   4. 群聊发送者标签：[昵称 (openid)] 内容 (@you)；私聊不加标签
 *   5. 群聊历史块：[Chat history begins]...[Chat history ends]（仅群聊、仅触发的消息）
 *   6. 频率触发提示：非强制触发（mode / flush）时加一行群聊节奏提示
 *   7. 语音：优先用中间件处理出的转写，其次 QQ 自带的 asr_refer_text；都没有则给未转写占位
 *   8. 图片：下载好的图会转成 ImageBlock 与文本放进同一条 UserMessage（模型直接看图）；
 *      无法内联时降级为上面第 1 层的路径文本，模型可按本轮编号调用 qqbot_describe_image。
 *
 * 同一 peer 由中间件协调并发，处理器在 followup 后等待 whenIdle。
 */
import { currentDisplay } from './inbound-nodes.js';
import { promptText } from '../core/text/prompt.js';
import { archiveText, messageSummary } from '../core/messages/summary.js';
import { redactMediaText, mediaFallback } from './media-redaction.js';
import { classifyContentType, formatFileSize } from './attachment.js';
import { lookupCard, renderMessageCard, rememberCard } from './card-render.js';
import { forwardTriggerText, hasForwardRecord, renderForwardRecord } from './forward-render.js';
import { requestsAvatarForDrawing, requestsAvatarView } from './avatar-access.js';
import { appendMessageRecord } from './message-log.js';
import { buildInlineImageBlocks, followupWithImageFallback } from './inline-image.js';
import { cachedQuoteOrigin } from './quote-images.js';
import { quoteText, renderQuoteBlock } from './quote-render.js';
import { clearGroupHistory, peerInfo } from './middleware.js';
import { createConversationsStore } from '../core/conversations/store.js';
import { sessionNotice } from './session-notice.js';
import { appendTranscript } from './transcript.js';

/** 无昵称时用 openid 前 N 位作为匿名标识。 */
const SENDER_SHORT_ID_LEN = 8;

function shortSenderId(senderId) {
  return String(senderId || '').slice(0, SENDER_SHORT_ID_LEN);
}

/** 读某个 peer 的生效设置（v2 按作用域绑定；兼容 v1 settings.get()）。 */
function readSettings(settings, peer) {
  try {
    if (settings && typeof settings.forPeer === 'function') return settings.forPeer(peer) || {};
    return (settings && typeof settings.get === 'function' ? settings.get() : null) || {};
  } catch {
    return {};
  }
}

/** 取统一发送器（可选依赖 getSender）；异常一律降级为 undefined，绝不影响主流程。 */
function resolveSender(getSender, logger) {
  if (typeof getSender !== 'function') return undefined;
  try {
    const sender = getSender();
    return sender && typeof sender === 'object' ? sender : undefined;
  } catch (err) {
    logger?.warn?.('获取 sender 失败: ' + (err && err.message));
    return undefined;
  }
}

/**
 * 发兜底提示；失败只记日志，绝不抛出。
 *
 * 优先走统一 sender（sender.js：被动预算 / 错误码分类 / 主动频控 / 引用回复），
 * 没传 getSender 或 sender 不可用时保持旧行为 bot.sendMarkdown。
 * 兜底提示不该引用原消息，统一 quote:false。
 */
async function safeSend(bot, target, text, logger, getSender) {
  if (!target) return;
  const sender = resolveSender(getSender, logger);
  if (sender && typeof sender.sendMarkdown === 'function') {
    try {
      const result = await sender.sendMarkdown(target, text, { quote: false });
      // sender 不抛异常，用结构化结果判断是否发送成功
      if (result && result.ok === false) {
        logger?.warn?.('兜底回复经 sender 发送失败: ' + (result.code || result.error || 'unknown'));
      }
      return;
    } catch (err) {
      logger?.warn?.('兜底回复经 sender 发送失败: ' + (err && err.message));
      return;
    }
  }
  if (!bot || typeof bot.sendMarkdown !== 'function') return;
  try {
    await bot.sendMarkdown(target, text);
  } catch (err) {
    logger?.warn?.('兜底回复发送失败: ' + (err && err.message));
  }
}

// 本条和引用分别按各自的原附件序号对齐。兼容没有下标的旧下载结果时，只认唯一的完整地址。
export function downloadedByPosition(raw, files) {
  const positions = new Map();
  const legacy = new Map();
  for (const file of files) {
    if (!file?.localPath) continue;
    if (Number.isInteger(file.attachmentIndex)) positions.set(file.attachmentIndex, file);
    else if (file.url) legacy.set(file.url, legacy.has(file.url) ? null : file);
  }
  if (legacy.size) {
    const seen = new Set();
    for (const item of raw) {
      if (seen.has(item?.url)) legacy.delete(item.url);
      else if (item?.url) seen.add(item.url);
    }
  }
  return raw.map((item, index) => {
    if (!item?.url) return;
    const file = positions.get(index) ?? legacy.get(item.url);
    if (file?.url === item.url && file.contentType === classifyContentType(item.content_type ?? item.contentType)) return file;
  });
}

// 图片编号以 QQ 原消息为准。下载失败也要占位，不能让后面的图片顶替它。
export function referenceCandidates(raw, files, source) {
  const images = Array.isArray(raw) && raw.length
    ? downloadedByPosition(raw, files).filter((_, i) => classifyContentType(raw[i]?.content_type ?? raw[i]?.contentType) === 'image')
    : files.filter(f => f?.contentType === 'image' && f.localPath);
  return images.map((file, index) => {
    return { source, label: source + '第' + (index + 1) + '张', path: file?.localPath, url: file?.url, sha256: file?.sha256 };
  });
}

/** 组装媒体元数据行（当前消息 + 引用附件）。 */
function buildMediaLines(msg, state, snapshot) {
  const lines = [];
  const downloaded = Array.isArray(state.downloadedFiles) ? state.downloadedFiles : [];
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const current = downloadedByPosition(attachments, downloaded);
  for (const [index, att] of attachments.entries()) {
    if (!att) continue;
    const kind = classifyContentType(att.content_type);
    if (kind === 'voice') continue; // 语音单独处理
    if (snapshot) {
      lines.push(kind === 'image' ? '[图片]' : kind === 'video' ? '[视频]' : '[文件]');
      continue;
    }
    const local = current[index];
    if (kind === 'image') {
      lines.push('[图片]');
      lines.push('Image: ' + (local ? local.localPath : (mediaFallback(att.filename, '图片尚未取得'))));
    } else if (kind === 'video') {
      lines.push('[视频]');
      lines.push('Video: ' + (local ? local.localPath : (mediaFallback(att.filename, '视频尚未取得'))));
    } else {
      const name = mediaFallback(att.filename, 'file');
      const size = local ? local.size : (Number(att.size) || 0);
      lines.push('[文件]');
      lines.push('File: ' + (local ? local.localPath : name) + ' (' + formatFileSize(size) + ')');
    }
  }

  // 引用消息的附件（独立于当前消息媒体）
  const quoteAttachments = state.quote && Array.isArray(state.quote.attachments) ? state.quote.attachments : [];
  if (quoteAttachments.length > 0) {
    const quoteDownloaded = Array.isArray(state.downloadedQuoteFiles) ? state.downloadedQuoteFiles : [];
    const quoted = downloadedByPosition(quoteAttachments, quoteDownloaded);
    const sub = [];
    for (const [index, qa] of quoteAttachments.entries()) {
      if (!qa) continue;
      const kind = classifyContentType(qa.contentType);
      if (snapshot) {
        if (kind === 'voice') {
          const asr = redactMediaText(String(qa.asrText ?? '')).replace(/\s+/g, ' ').trim();
          lines.push('[引用语音] ' + (asr || '语音尚未转写'));
        } else {
          lines.push(kind === 'image' ? '[引用图片]' : kind === 'video' ? '[引用视频]' : '[引用文件]');
        }
        continue;
      }
      if (kind === 'voice') {
        sub.push('  - Voice: ' + (qa.asrText || '语音尚未转写'));
        continue;
      }
      const local = quoted[index];
      const target = local ? local.localPath : (kind === 'image' ? '引用图片尚未取得' : mediaFallback(qa.filename, kind));
      const label = kind === 'image' ? 'Image' : kind === 'video' ? 'Video' : 'File';
      sub.push('  - ' + label + ': ' + target);
    }
    if (sub.length > 0) {
      lines.push('[引用附件]');
      for (const line of sub) lines.push(line);
    }
  }
  return lines;
}

/**
 * 提取纯用于召回（记忆/知识/群友）与被动工具激活的用户原话：
 * - 包含 msg.content 与语音转写文本（state.processedAttachments[].voiceText 优先，其次 msg.attachments[].asr_refer_text）；
 * - 严格排除 [Chat history begins] 群历史与 Image:/Video:/File: 本地路径，避免发图误召回同时不丢纯语音召回。
 */
export function extractRecallText(msg, state = {}) {
  const parts = [];
  const rawContent = currentDisplay(msg)?.recall ?? (msg ? forwardTriggerText(msg).trim() : '');
  if (rawContent !== '') parts.push(rawContent);
  for (const voice of voiceEntries(msg, state)) {
    if (voice.voiceText) parts.push(voice.voiceText);
  }
  return redactMediaText(parts.join(' ').trim());
}

// 头像请求判定与同群头像解析统一由 lib/qq/avatar-access.js 负责。

/** 按附件逐条回退，避免一条本地转写遮住同批其他语音。 */
function voiceEntries(msg, state) {
  const processed = Array.isArray(state?.processedAttachments) ? state.processedAttachments : [];
  const voices = processed.filter(pa => pa?.type === 'voice' && typeof pa.voiceText === 'string' && pa.voiceText.trim());
  // 旧转写器不带下标，无法安全匹配原文件，沿用整批优先规则。
  if (voices.some(pa => !Number.isInteger(pa.attachmentIndex))) return voices;
  const byIndex = new Map(voices.map(pa => [pa.attachmentIndex, pa]));
  const entries = [];
  const attachments = Array.isArray(msg?.attachments) ? msg.attachments : [];
  for (const [index, att] of attachments.entries()) {
    if (!att || classifyContentType(att.content_type) !== 'voice') continue;
    entries.push(byIndex.get(index) ?? { voiceText: String(att.asr_refer_text ?? '').trim(), url: att.url });
  }
  return entries;
}

function buildVoicePart(msg, state) {
  const parts = [];
  for (const voice of voiceEntries(msg, state)) {
    const duration = voice.duration ? ' (' + voice.duration + 's)' : '';
    if (voice.voiceText || voice.url) parts.push('[语音' + duration + '] ' + (voice.voiceText || mediaFallback(voice.url, '语音尚未转写')));
  }
  return parts.join('\n');
}

/**
 * 引用块；没有可读内容时返回空串。
 *
 * 交给 quote-render 统一处理：带被引用者归属（能认出「引用了机器人自己说的话」），
 * 并去掉旧实现里重复的 [Current message] 标记——那个标记是历史块尾部用的，
 * 引用块再写一次会让模型分不清哪段才是当前消息。
 */
function buildQuotePart(quote, sentTracker, message) {
  // 群流水也使用私聊版式，实际会话只能从消息本身取得。
  return renderQuoteBlock(quote, { sentTracker, peer: peerInfo(message).peerKey });
}

/**
 * ARK 卡片解析：QQ 分享的小程序 / 图文 / 链接卡片 message_type=3，
 * 正文只有 ark_data，content 往往为空。
 *
 * 渲染规则统一收在 lib/qq/card-render.js（renderCard），入站主流程与群历史回填共用同一套，
 * 保证「当前消息」和「历史里的同一条卡片」格式一致。要点：
 *   [卡片:模板名] 标题｜来源｜摘要｜链接
 *   - 摘要不再回落 fields.preview（那是 qq.ugcimg.cn 上的封面图，会挤掉 ark.prompt 里的真摘要）
 *   - 只有 fields.jump_url 存在时才输出链接，否则行尾标注「无可点击链接」
 *   - QQ 图片域名（qq.ugcimg.cn / open.gtimg.cn / miniapp.gtimg.cn / qqbot.ugcimg.cn）一律不输出
 */
function buildCardLines(msg) {
  return renderMessageCard(msg);
}

// 群历史、全量流水、对话转录只描述原事件。当前回复的本地路径、历史窗口和采样提示不随消息入库。
export function messageSnapshot({ message, state = {}, sentTracker } = {}) {
  // SDK text 还拼有文件名和附件占位。已有独立附件位置时只展示原引用正文。
  let quote = state.quote;
  if (quote?.attachments?.length && typeof quote.rawContent === 'string') {
    const raw = quote.rawContent.trim();
    quote = { ...quote, text: raw && raw !== '[图片]' ? raw : '（见引用附件）' };
  }
  if (quote) {
    const text = (quote.nodeDisplayText || quoteText(quote)).replaceAll('[引用结束]', '［引用结束］');
    const field = quote.nodeDisplayText ? 'nodeDisplayText' : 'text';
    quote = { ...quote, [field]: text.length > 1000 ? promptText(text, 1000) + '…' : text };
  }
  const body = assembleAgentBody({ message, sentTracker, scope: 'c2c', snapshot: true,
    state: { quote, processedAttachments: state.processedAttachments } });
  return archiveText(body);
}

// 即时、私聊合并和自适应共用。每个原消息只记自己的发言与引用，不复制整个上下文。
export function recordIncomingMessages({ entries, peer, scope, botId, record, messages, settings, sentTracker, logger }) {
  const enabled = readSettings(settings, peer).messages?.enabled !== false;
  const mixed = entries.some(e => e.state?.origin && e.message.senderId !== entries[0].message.senderId);
  for (const { message, state, snapshot } of entries) {
    try {
      const origin = state?.origin;
      if (origin?.current?.() === false || origin?.permissions?.shared('history.record') === false) continue;
      const body = snapshot ?? messageSnapshot({ message, state, sentTracker });
      if (!body) continue;
      if (enabled) appendMessageRecord({ messages, botId, scope, peer, message, body, logger });
      if (mixed || (origin?.permissions && !enabled)) continue;
      const who = scope === 'group' ? message.senderName || shortSenderId(message.senderId) : '用户';
      appendTranscript(record, redactMediaText(who) + ': ' + messageSummary({ content: body }, 1900), {origin});
    } catch { logger?.warn?.('记录本条消息摘要失败，继续投递'); }
  }
}

/** 用历史块包住当前消息。 */
function wrapWithHistory(historyLines, current) {
  const out = ['[Chat history begins]'];
  for (const line of historyLines) out.push(line);
  out.push('[Chat history ends]', '[Current message]', current);
  return out.join('\n');
}

/** 群内身份中文简称：普通成员不加后缀，减少冗余 token。 */
function groupRoleTag(role) {
  if (role === 'owner') return '群主';
  if (role === 'admin') return '群管';
  return '';
}

function formatGroupSpeakerTag(name, openid, role) {
  const badge = groupRoleTag(role);
  return '[' + name + (badge ? ' · ' + badge : '') + ' (' + (openid || '') + ')] ';
}

/**
 * 组装 agentBody（纯文本）。返回空串表示「没有可处理的内容」。
 * @param {object} args
 * @param {object} args.message QQ 入站消息
 * @param {object} args.state 中间件 ctx.state（mention/quote/history/downloadedFiles/triggerReason）
 * @param {'group'|'c2c'} args.scope 会话类型
 * @param {object} [args.logger] 日志对象（预留）
 * @param {string} [args.groupOwnerOpenid] 已知本群群主 OpenID（用于兜底识别群主身份）
 * @param {(openid: string) => string} [args.resolveMemberRole] 查已知群内角色（owner/admin/member）
 */
export function assembleAgentBody({
  message, state, scope, logger, sentTracker, botId, appId, snapshot = false,
  groupOwnerOpenid = '', resolveMemberRole = null,
} = {}) {
  const msg = message || {};
  const st = state || {};
  const isGroup = scope === 'group';
  const mention = st.mention && typeof st.mention === 'object' ? st.mention : {};
  const wasMentioned = mention.wasMentioned === true;

  const mediaLines = buildMediaLines(msg, st, snapshot);
  const voicePart = buildVoicePart(msg, st);
  const quotePart = buildQuotePart(st.quote, sentTracker, msg);
  const cardLines = buildCardLines(msg);

  const textParts = [];
  // 卡片在前：它本质上就是这条消息的正文（分享卡片通常没有 content）
  for (const line of cardLines) textParts.push(line);
  // 卡片仅允许原账号、原群的历史条目回填。缺少归属时只渲染当前消息。
  const cardKey = id => isGroup && botId && appId && msg.groupOpenid && id
    ? JSON.stringify([botId, appId, msg.groupOpenid, id]) : '';
  if (cardLines.length > 0 && isGroup) {
    try {
      rememberCard(cardKey(msg.messageId), cardLines);
    } catch (err) {
      logger?.warn?.('记录卡片回查表失败（忽略）: ' + (err && err.message));
    }
  }
  const content = typeof msg.content === 'string' ? msg.content.trim() : '';
  if (content) textParts.push(currentDisplay(msg)?.text ?? content);
  if (voicePart) textParts.push(voicePart);
  const bodyText = textParts.join('\n');

  const hasMedia = mediaLines.length > 0;
  // 空消息：没文本、没媒体，也不是群聊 @ —— 直接忽略
  if (!bodyText && !hasMedia && !(isGroup && wasMentioned)) return '';

  let base = '';
  if (hasMedia) base += mediaLines.join('\n') + '\n\n';
  if (isGroup) {
    const senderName = msg.senderName || shortSenderId(msg.senderId);
    const roleOf = (uid, direct) => {
      if (direct === 'owner' || direct === 'admin' || direct === 'member') return direct;
      if (groupOwnerOpenid && uid && uid === groupOwnerOpenid) return 'owner';
      if (typeof resolveMemberRole === 'function' && uid) {
        try { return resolveMemberRole(uid) || ''; } catch { return ''; }
      }
      return '';
    };
    const senderRole = roleOf(msg.senderId, msg.senderGroupRole);
    // 合并转发的聊天记录：QQ 把「转发者」和「记录内作者」平铺成两层同格式的名字，
    // 模型常把记录内作者误当成发言人。这里重排成带归属声明的块（见 forward-render.js）。
    const shownBody = hasForwardRecord(bodyText)
      ? renderForwardRecord(bodyText, { senderName: msg.senderName, senderId: msg.senderId })
      : bodyText;
    // 引用块自身以换行收尾，与当前消息分开（不再依赖 [Current message] 占位）
    const quoteBlock = quotePart === '' ? '' : quotePart + '\n';
    base += quoteBlock + formatGroupSpeakerTag(senderName, msg.senderId, senderRole) + shownBody
      + (wasMentioned ? ' (@you)' : '');
  } else {
    const shownBody = hasForwardRecord(bodyText)
      ? renderForwardRecord(bodyText, { senderName: msg.senderName, senderId: msg.senderId })
      : bodyText;
    const quoteBlock = quotePart === '' ? '' : quotePart + '\n';
    base += quoteBlock + shownBody;
  }

  // 群聊历史块：仅群聊、且缓冲区有内容时加
  const history = Array.isArray(st.history) ? st.history : [];
  if (isGroup && history.length > 0) {
    const lines = [];
    for (const entry of history) {
      if (!entry) continue;
      const name = entry.senderName || shortSenderId(entry.senderId);
      const entryRole = (entry.senderGroupRole === 'owner' || entry.senderGroupRole === 'admin' || entry.senderGroupRole === 'member')
        ? entry.senderGroupRole
        : ((groupOwnerOpenid && entry.senderId && entry.senderId === groupOwnerOpenid)
          ? 'owner'
          : (typeof resolveMemberRole === 'function' && entry.senderId ? (resolveMemberRole(entry.senderId) || '') : ''));
      const raw = typeof entry.content === 'string' ? entry.content.trim() : '';
      // 卡片消息的 content 是空串（SDK historyBuffer 只存 content，ark_data 已丢失），
      // 直接用回查表补回卡片行；两处都拿不到才跳过，不留空行。
      let body = raw || lookupCard(cardKey(entry.messageId));
      if (!body) continue;
      // 历史里的转发同样是两层平铺结构，走同一套重排
      if (hasForwardRecord(body)) {
        body = renderForwardRecord(body, { senderName: entry.senderName, senderId: entry.senderId });
      }
      lines.push(formatGroupSpeakerTag(name, entry.senderId, entryRole) + body);
    }
    if (lines.length > 0) base = wrapWithHistory(lines, base);
  }

  // 触发模式区分：
  //  - 强制触发（@ / 引用机器人 / 关键词）：明确标注 [直接对话]，直接回应当前发言人；
  //  - 非强制触发（adaptive / probability / interval / flush）：明确标注 [群聊旁听 · 可选插话]，
  //    允许自然挑一个有趣话题简短接话，或直接输出 [NO_REPLY] 保持沉默，避免硬接最后一句显得抽象。
  const reason = typeof st.triggerReason === 'string' ? st.triggerReason : '';
  const forced = st.forced === true;
  if (isGroup && !forced && (reason === 'adaptive' || reason === 'mode' || reason === 'flush')) {
    base = '[群聊旁听 · 可选插话] 没人直接叫你，群友们正在自由聊天。请浏览最近聊天，挑一个最有趣或你接得上的点像真群友一样简短随性插一两句，不要像客服一样逐条回答或硬接最后一句；如果只是纯刷表情/哈哈哈、私事或没什么可接的，直接只回复 [NO_REPLY] 保持沉默即可。\n\n' + base;
  } else if (isGroup && forced && (reason === 'mention' || reason === 'reply' || reason === 'keyword')) {
    base = '[直接对话] 当前发言人正在直接向你发起对话，请自然回应他。\n\n' + base;
  }
  return redactMediaText(base);
}

// 等待会话、内联时引用授权可能到期。只撤回根据旧地址恢复的媒体，不动当前直附。
export function discardExpiredQuote(message, state) {
  if (state.quote?.imageSource !== 'original-message') return false;
  const origin = cachedQuoteOrigin(message);
  if (origin?.valid()) return false;
  state.quote.attachments = [];
  delete state.quote.imageSource;
  state.downloadedQuoteFiles = [];
  return true;
}

/**
 * 创建入站消息处理器（注册到 bot.on('message')）。
 * @param {object} args
 * @param {object} args.config 部署配置（appId 用于清历史）
 * @param {object} args.logger 日志对象
 * @param {object} args.manager SessionManager
 * @param {object} args.settings settings-store
 * @param {object} args.stats 统计对象
 * @param {object} args.historyStore 群历史存储
 * @param {Function} [args.getSender] 取统一发送器（可选；不传则兜底提示走 bot.sendMarkdown）
 * @param {Function} [args.buildImageBlocks] 图片内联器（默认 qq/inline-image.js，测试可注入）
 */
export function createInboundHandler({
  config = {}, logger, manager, settings, stats, historyStore, members, db, botId = '', getSender,
  deliver, whenIdle, messages, sentTracker, isCurrent, alreadyDelivered, handledByOwner,
  buildImageBlocks = buildInlineImageBlocks,
} = {}) {
  const log = logger || console;
  return async function handleInbound(mCtx) {
    const cancelled = () => mCtx?.signal?.aborted || isCurrent?.() === false || mCtx?.state?.origin?.current() === false;
    try {
      if (cancelled()) return;
      const msg = mCtx && mCtx.message;
      if (!msg) return;
      const { scope, peerId } = peerInfo(msg);
      if (!peerId) return;
      // 引用回复：优先沿用中间件给出的 replyTarget，并附上本条消息的 msg_idx。
      // sender.js 发被动首条时用它拼 message_reference（没有则不引用）。
      const replyBase = mCtx.replyTarget || { scope, targetId: peerId, msgId: msg.messageId };
      const replyTarget = { ...replyBase, refIdx: msg.msgIdx || undefined };
      const peer = scope + ':' + peerId;
      const state = mCtx.state || {};
      let groupOwnerOpenid = '';
      if (scope === 'group' && db && botId) {
        try {
          const conv = createConversationsStore({ db }).getConversation(botId, peer);
          if (typeof conv?.meta?.ownerOpenid === 'string') groupOwnerOpenid = conv.meta.ownerOpenid.trim();
        } catch { /* ignore */ }
      }
      const roleCache = new Map();
      const resolveMemberRole = (scope === 'group' && members && typeof members.get === 'function' && botId)
        ? (uid) => {
          if (!uid) return '';
          if (roleCache.has(uid)) return roleCache.get(uid);
          let role = '';
          try {
            const m = members.get({ botId, openid: uid });
            role = (m && m.groupRoles && typeof m.groupRoles[peer] === 'string') ? m.groupRoles[peer] : '';
          } catch { role = ''; }
          roleCache.set(uid, role);
          return role;
        }
        : null;
      const batch = state.privateBatch;
      const entries = batch ?? [{ message: msg, state }];
      const numbered = batch?.some(e => e.state.quote || e.message.attachments?.length);
      const assemble = () => entries.map((entry, i) => {
        entry.body = assembleAgentBody({ botId, appId: config.appId, message: entry.message,
          state: entry.state, scope, logger: log, sentTracker, groupOwnerOpenid, resolveMemberRole });
        return numbered && entry.body ? '[私聊第' + (i + 1) + '条]\n' + entry.body : entry.body;
      }).filter(Boolean).join('\n');
      let body = assemble();
      if (!body) {
        state.__inboundTrace?.finishDelivered(body);
        log.debug('入站消息无有效内容，忽略');
        return;
      }
      log.info('收到消息: scope=' + scope + ' peer=' + peerId + ' reason=' + (state.triggerReason || '')
        + ' body=' + body.slice(0, 120).replace(/\n/g, ' '));

      let record;
      try {
        record = await manager.getOrCreate(scope, peerId, msg.senderId, replyTarget);
        if (cancelled()) return;
        // 引用标记只对「模型在紧接着的这一轮里调用 qqbot_quote_reply」有效，新消息进来先清空
        if (!record.replyRoutes) record.quoteNext = false;
      } catch (err) {
        if (cancelled()) return;
        // 首次建会话时，对方可能已在本次查重之后接收了同一条消息。
        if (err?.name === 'SessionAlreadyOwnedError' && handledByOwner?.(peer, msg.messageId)) return;
        log.error('创建会话失败: ' + (err && err.message));
        await safeSend(mCtx.bot, replyTarget, sessionNotice(err) || '⚠️ 处理消息时出现异常，请稍后重试。', log, getSender);
        return;
      }

      if (alreadyDelivered && (await alreadyDelivered(record, msg.messageId) || cancelled())) return;
      if (discardExpiredQuote(msg, state)) body = assemble();
      for (const entry of entries) entry.recall = extractRecallText(entry.message, entry.state);
      const recallText = entries.map(entry => entry.recall).filter(Boolean).join('\n');
      // 本轮上下文：prompt 的「本轮相关背景」段按这句话做相关性召回（必要时涌现）。
      try {
        record.turn = record.turn && typeof record.turn === 'object' ? record.turn : { current: null };
        const senderId = typeof msg.senderId === 'string' ? msg.senderId : '';
        const turnGroupRole = scope === 'group'
          ? (msg.senderGroupRole || (groupOwnerOpenid && senderId === groupOwnerOpenid ? 'owner' : '') || (resolveMemberRole ? resolveMemberRole(senderId) : ''))
          : '';
        record.turn.current = {
          text: recallText,
          scope: scope,
          groupId: scope === 'group' ? (msg.groupOpenid || peerId) : '',
          senderId,
          senderName: typeof msg.senderName === 'string' ? msg.senderName : '',
          ...(turnGroupRole ? { senderGroupRole: turnGroupRole } : {}),
          at: Date.now(),
        };
      } catch (err) {
        log.warn('写入本轮上下文失败: ' + (err && err.message));
      }

      // 群友库自动收录（v2）：方式 1 —— 同一 Bot 共享档案，群内独立名片与身份写入 member_groups；
      // 私聊同样同步收录 2026-11-16 平台下发的单聊昵称与头像。
      let senderAvatar;
      if (members && typeof members.upsert === 'function' && botId !== '' &&
          readSettings(settings, peer).members?.enabled !== false && state.origin?.permissions?.shared('member.record') !== false) {
        try {
          const openid = typeof msg.senderId === 'string' ? msg.senderId : '';
          const globalNick = typeof msg.senderGlobalName === 'string' && msg.senderGlobalName.trim() !== ''
            ? msg.senderGlobalName.trim()
            : (typeof msg.senderName === 'string' ? msg.senderName.trim() : '');
          const groupNick = scope === 'group' && typeof msg.senderGroupNickname === 'string'
            ? msg.senderGroupNickname.trim()
            : '';
          const groupRole = scope === 'group'
            ? (msg.senderGroupRole || (groupOwnerOpenid && openid === groupOwnerOpenid ? 'owner' : ''))
            : '';
          const avatarUrl = msg.author?.id === openid && typeof msg.author?.avatar === 'string'
            ? msg.author.avatar
            : '';
          if (openid !== '' && (scope === 'group' || globalNick !== '' || avatarUrl !== '')) {
            const member = members.upsert({
              botId,
              peerScope: scope === 'group' ? peer : '',
              openid,
              nickname: globalNick,
              ...(groupNick ? { groupNickname: groupNick } : {}),
              ...(groupRole ? { groupRole } : {}),
            });
            const remembered = avatarUrl && member?.openid === openid
              ? members.avatars?.remember(member, config.appId, avatarUrl)
              : '';
            const token = remembered || (member?.openid === openid ? members.avatars?.token?.(member, config.appId) || '' : '');
            if (scope === 'group') {
              const peerCfg = typeof settings?.forPeerAsStore === 'function'
                ? settings.forPeerAsStore(peer)?.get?.()
                : (typeof settings?.get === 'function' ? settings.get() : {});
              const avatarScope = peerCfg?.vision?.avatarScope === 'group' ? 'group' : 'self';
              // 收集本群本条消息中非机器人的引用作者和 @ 提及（严格限定本群，供同群查头像定位）
              const quoteAuthorId = (state?.quote?.author?.id && !state?.quote?.author?.isBot)
                ? String(state.quote.author.id)
                : (typeof msg.quoteAuthorId === 'string' ? msg.quoteAuthorId : '');
              const mentionedOpenids = Array.isArray(msg.mentions)
                ? msg.mentions
                  .filter(m => m && !m.isBot && !m.bot && typeof (m.id ?? m.openid) === 'string')
                  .map(m => String(m.id ?? m.openid))
                  .filter(id => id && id !== openid)
                : [];
              if (member?.botId === botId && msg.groupOpenid === peerId && requestsAvatarView(recallText, { scope: avatarScope })) {
                const forDrawing = Boolean(token) && requestsAvatarForDrawing(recallText);
                const action = forDrawing ? 'image.edit' : 'avatar.view';
                if ((token || avatarScope === 'group') && state.origin?.permissions?.action(action) !== false) {
                  senderAvatar = {
                    botId, peer, appId: config.appId, id: member.id, openid,
                    token: token || '', forDrawing, quoteAuthorId, mentionedOpenids,
                  };
                }
              }
            }
          }
        } catch (err) {
          log.warn('群友库收录失败（不影响聊天）: ' + (err && err.message));
        }
      }

      // 图片直接进上下文：把这条消息已下载的图存成 durable 附件，和文本一起投递。
      // 失败/不支持图片的模型会返回空数组，自动降级为「只有路径文本」。
      let imageBlocks = [];
      const referenceFiles = [];
      async function prepareImages() {
        // 当前消息的图 + 被引用消息里的图都要内联：只给路径的话模型看不到图，
        // 只能靠上下文猜「这张图是谁、画的是什么」（实测会张冠李戴）。
        const downloaded = [];
        for (const entry of entries) {
          const direct = entry.state.downloadedFiles ?? [];
          const quoted = entry.state.downloadedQuoteFiles ?? [];
          entry.files = [...referenceCandidates(entry.message.attachments, direct, '本条'),
            ...referenceCandidates(entry.state.quote?.attachments, quoted, '引用')];
          referenceFiles.push(...entry.files);
          downloaded.push(...direct, ...quoted);
        }
        if (state.origin?.permissions?.action('image.view') === false) return;
        imageBlocks = await buildImageBlocks({
          downloaded,
          manager: manager,
          record: record,
          // inline-image 只认 settings.get()：按 peer 包一层，保证作用域绑定的 vision 设置生效
          settings: typeof settings?.forPeerAsStore === 'function' ? settings.forPeerAsStore(peer) : settings,
          config: config,
          logger: log,
        });
      }
      try {
        await prepareImages();
      } catch (err) {
        log.warn('图片内联失败（降级为路径文本）: ' + (err && err.message));
      }

      if (cancelled()) return;
      if (discardExpiredQuote(msg, state)) {
        body = assemble();
        imageBlocks = [];
        referenceFiles.length = 0;
        if (state.downloadedFiles?.length || msg.attachments?.length) {
          await prepareImages().catch(() => log.warn('本条图片内联失败，降级为路径文本'));
          if (cancelled()) return;
        }
      }
      state.__inboundTrace?.finishDelivered(body);
      recordIncomingMessages({ entries, peer, scope, botId, record, messages, settings, sentTracker, logger: log });

      try {
        // v2 传输契约：统一交给 BotRuntime.followup(peer, {text, imageBlocks})（deliver 由
        // gateway 注入，宿主在入箱前处理图片降级）。未注入时退回 record.agent
        // 的 v1 路径，保证单测/旧装配仍可用。
        const delivery = typeof deliver === 'function'
          ? await deliver({ peer, body, imageBlocks, record, replyTarget, senderAvatar, referenceFiles, privateBatch: batch,
            origins: entries.map(e => e.state.origin), imageDraft: state.imageDraft, message: msg, messageIds: state.mergedMessageIds, recallQuery: recallText })
          : await followupWithImageFallback({
            agent: record.agent,
            body: body,
            imageBlocks: imageBlocks,
            logger: log,
          });
        if (delivery && delivery.ok === false) throw new Error(delivery.error || 'followup 失败');
        if (delivery && delivery.degraded === true) {
          log.warn('本条带图消息已降级为纯文本投递（图仍可按路径读取）');
        }
      } catch (err) {
        if (cancelled()) return;
        log.error('followup 失败: ' + (err && err.message));
        await safeSend(mCtx.bot, replyTarget, sessionNotice(err) || '⚠️ 消息投递失败，请稍后重试。', log, getSender);
        return;
      }
      record.lastActivity = Date.now();

      // 群消息已交给 agent，清空历史缓冲，避免下次重复堆上下文
      if (scope === 'group') {
        clearGroupHistory(historyStore, config.appId, msg.groupOpenid || msg.senderId);
      }

      // 等本轮收敛，避免同一 peer 的下一条消息在 turn 运行期间打断
      try {
        if (typeof whenIdle === 'function') {
          await whenIdle(peer);
        } else if (record.agent && typeof record.agent.whenIdle === 'function') {
          await record.agent.whenIdle();
        }
      } catch (err) {
        log.warn('whenIdle rejected: ' + (err && err.message));
      }
    } catch (err) {
      mCtx?.state?.__inboundTrace?.finishError(err);
      log.error('入站处理异常: ' + (err && err.message));
    }
  };
}
