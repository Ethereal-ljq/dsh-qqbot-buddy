import { createHash, randomInt } from 'node:crypto';
import { planRevision } from './image-revision.js';
import { createImageContinuation } from './image-comment.js';
import { createImageResults } from './image-results.js';
import { createRecentImages } from './recent-images.js';
import { readMediaFile } from './media-file.js';
import { cachedQuoteOrigin } from './quote-images.js';
import { renderReferenceSheet } from './image-preview.js';
import { hasImageSource, referenceChoices, requestImage } from '../core/imagegen.js';
import { imageDeliveryUnconfirmed } from '../core/delivery.js';
import { isToolAllowed } from '../tools/catalog.js';
import { resolveReferenceTokens } from '../core/bot-references.js';
import { fileReference, GifReferenceError, identityReference, qqImageUrl, replacementReference, saveImage } from './image-references.js';

const TTL = 5 * 60_000;
const cardTool = 'qqbot_send_image_card';
const fingerprint = cfg => createHash('sha256').update(JSON.stringify(cfg)).digest('hex');
const changed = '当前会话、参考形象、模型或权限已变化，请重新发起绘图。';
const expired = '没有匹配的待确认请求，可能已过期或处理过。请由原发言人在原会话中确认。';
const prepared = '已准备绘图确认卡片，尚未生成或扣费。可自然简短接一句，卡片会紧随回复自动发送。请勿声称已经画好、复述提示词或确认码、重复调用或自行发送。';

// 说明是可选的。丢弃整段可疑输出，不把参数、旧指令或被截断的承诺发给群友。
function panelIntro(text, job) {
  const line = text?.replace(/\[\[\s*msg\s*\]\]/gi, ' ').replace(/\s+/gu, ' ').trim();
  if (!line || line.length > 240 || /\d{6}|(?:确认|取消)生图|修改需求|提示词|确认面板|确认卡片|请(?:重新)?确认改图|qqbot_|https?:|[{}]|(?:画|改|换|做)成.{1,28}了|(?:已|刚刚)(?:经)?(?:完成|发出|送达)|(?:画|改|发|生成|换)(?:了[一两\d]|好了|完了|出来了)|已经.{0,8}(?:画|改|生成|发出)/iu.test(line)) return '';
  const compact = line.replace(/\s/g,'');
  if (job.prompts.some(prompt => {
    const normalized = prompt.replace(/\s/g,'');
    return compact === normalized || (normalized.length >= 4 && compact.includes(normalized));
  })) return '';
  return line;
}

// 仅在原 QQ 会话使用 SDK 附件地址预览，不转给模型、第三方图床或生图供应商。
function preview({ url, ref }, maxHeight) {
  const href = qqImageUrl(url);
  if (!href || !(ref.width > 0 && ref.height > 0)) return '';
  const scale = Math.min(1, 320 / ref.width, maxHeight / ref.height);
  const width = Math.round(ref.width * scale);
  const height = Math.round(ref.height * scale);
  return width > 0 && height > 0 ? '![#' + width + 'px #' + height + 'px](' + href + ')' : '';
}

// 同一份最终提示词同时用于预览和提交。替换形象后保留原图和形象的分工。
function finalPrompts(job) {
  // 新卡片由对话模型提供完整提示词。素材角色只作标注，避免程序覆盖用户的构图要求。
  if (job.card) return job.prompts;
  const index = job.refs.findIndex(item => item.identity);
  if (index < 0) return job.prompts;
  if (index === 0 && job.refs.length === 1) {
    return job.prompts.map(p => '以图1为角色形象参考，保持角色外观特征一致，按以下要求创作：' + p);
  }
  const role = '以图' + (index + 1) + '为角色形象参考，除下文要求的改动外，保留图1的构图、动作、表情和文字。';
  return job.prompts.map(p => role + p);
}

const promptError = '请提供简明绘图提示词，总计不超过 1500 字。';
function normalizedPrompts(prompts) {
  if (!Array.isArray(prompts) || !prompts.length || prompts.some(p => typeof p !== 'string' || !p.trim())
      || prompts.join('').length > 1500 || prompts.some(p => /\[\[msg\]\]|[\u202a-\u202e\u2066-\u2069]/i.test(p))) return null;
  return prompts.map(p => p.replace(/\s+/gu, ' ').trim());
}

function revisionHint(job, missingQuote = false) {
  const hint = missingQuote ? '没有收到这次引用的图片。'
    : job.unresolved ? '上次的新图已暂存。请回复这条消息，告诉我它要替换哪张图。'
    : job.refs.length ? '这次没收到修改文字或新图。请回复这条消息描述修改。'
    : '这次没收到修改文字。请回复这条消息描述修改，例如「背景换成傍晚，保留表情」。';
  const how = job.refs.length && (!job.unresolved || missingQuote)
    ? '换图请在 2 分钟内引用想用的图片' + (job.peer.startsWith('group:') ? '并 @ 我' : '') + '，说「用这张当主角」。' : '';
  return hint + how + '草稿 ' + job.code + ' 已保留。';
}

// QQ 手机端引用 Markdown 时可能另发一个 UUID，并用 JSON 包装原文。
// 只比对可见文字和本次草稿号，去掉可能随发送降级而隐藏的预览图。
function quoteText(value) {
  if (typeof value !== 'string' || value.length > 32768) return '';
  return value.replace(/\\+[nrt]/g, ' ').replace(/\\/g, '')
    .replace(/!\[#[^\]]*\]\(https:\/\/[^)]*\)/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function confirmation(job, cfg, target, update) {
  const button = (id, label, command, style, enter = true) => ({
    id, render_data: { label, visited_label: label, style },
    action: { type: 2, permission: { type: 2 }, data: command + ' ' + job.code + (enter ? '' : ' '), enter },
  });
  const identity = job.refs.findIndex(r => r.identity);
  const labels = job.refs.map((r, i) => {
    const role = i === identity ? '（角色参考）' : i === 0 && identity > 0 ? '（原图）' : '';
    return '图' + (i + 1) + ' · ' + r.label + role + (r.gifFrame ? ' · GIF 首帧' : '');
  });
  const refs = labels.length > 0;
  const identityOnly = refs && job.refs.every(r => r.identity);
  const title = (update ? '请重新确认' : refs && !identityOnly ? '请确认改图' : '请确认生图') + ' · ' + job.prompts.length + ' 张';
  const details = [cfg.model.trim(), cfg.size && cfg.size !== 'auto' ? cfg.size.replace('x', ' × ') : '默认尺寸',
    cfg.quality && cfg.quality !== 'auto' ? cfg.quality : '', '草稿 ' + job.code].filter(Boolean).join(' · ');
  const info = [...(update ? [update] : []), ...(refs ? ['', '确认后上传 ' + job.refs.length + ' 张参考图'] : [])];
  const lines = finalPrompts(job).map((p, i) => (job.prompts.length > 1 ? '第' + (i + 1) + '张 · ' : '') + p);
  const heading = '将提交的提示词';
  const notice = '限本人 · 5 分钟有效 · 可能计费';
  const manual = ['', target.scope === 'group' ? '请 @ 我发送以下任一指令' : '请发送以下任一指令',
    '修改需求 ' + job.code + ' 改成水彩', '确认生图 ' + job.code + ' 或 取消生图 ' + job.code];
  // 不让模型生成的提示词构造额外 Markdown 图片、链接或指令。
  const literal = text => text.replace(/[\\*_`~\[\]<>#|]/g, '\\$&').replace(/[\r\n]/g, ' ');
  const visible = job.refs.filter(item => qqImageUrl(item.url)).length;
  const maxHeight = visible > 1 ? Math.floor(280 / visible) : 240;
  const previews = job.refs.map(item => preview(item, maxHeight));
  // 仅 QQ Markdown 用块引用，空行结束引用，纯文本和绘图请求保留原提示词。
  const quotedPrompts = lines.map(line => '> ' + literal(line));
  const markdown = (images, buttons = true) => ['## ' + title, literal(details), ...info,
    ...labels.flatMap((label, i) => images[i] ? [label, images[i]] : [label]),
    '## ' + heading, ...quotedPrompts, '', notice, ...(buttons ? [] : manual)].join('\n');
  return {
    text: [title, details, ...info, ...labels, '', heading, ...lines, '', notice, ...manual].join('\n'),
    summary: title + '，等待本人确认。',
    markdown: markdown(previews),
    withoutKeyboard: markdown(previews, false),
    withoutBoth: previews.some(Boolean) ? markdown([], false) : undefined,
    withoutPreview: previews.some(Boolean) ? markdown([]) : undefined,
    keyboard: { content: { rows: [{ buttons: [
      button('generate', '确认生成', '确认生图', 1), button('revise', '修改需求', '修改需求', 0, false),
      button('cancel', '取消', '取消生图', 0),
    ] }] } },
  };
}

export function createImageRequests({ botRuntime, runtime, appId, mediaDir, attachments, sendImage, authority, sentTracker, sender, config,
  now = Date.now, fetchImage, downloadReplacement, logger, random = Math.random }) {
  const staged = new WeakMap();
  const updating = new WeakSet();
  const userAvatars = new WeakMap();
  const pending = new Map();
  const issuedCodes = new Set();
  const lifetime = new AbortController();
  const botId = botRuntime.id;
  const owner = (peer, sender) => JSON.stringify([peer, sender]);
  const recentOwner = (peer, sender, scope) => scope?.recentScope === 'peer' ? owner(peer, '*') : owner(peer, sender);
  const recentImages = createRecentImages(now, key => JSON.parse(key)[0]);
  const results = createImageResults(now);
  const continuation = createImageContinuation({botRuntime,runtime,sender,sentTracker,config,random});
  function forget(key, expected, status = 'expired') {
    const job = pending.get(key);
    if (!job || (expected && job !== expected)) return;
    clearTimeout(job.timer);
    pending.delete(key);
    results.close(job.task,status);
  }
  // 同一会话中的其他发言人也可能先观察到换档或撤权。失效时移除草稿和定时器，
  // 不能让配置恢复后旧确认码再次生效。应用换绑影响此连接的全部会话。
  function invalidateDrafts(peer, scope, settings) {
    if (!pending.size) return;
    const agent = peer && botRuntime.sessions.get(peer)?.agent;
    let configFingerprint;
    for (const [key, job] of pending) {
      if (peer && job.peer !== peer) continue;
      if (settings?.imagegen) configFingerprint ??= fingerprint(settings.imagegen);
      if (!scope || job.agent !== agent || job.profileId !== scope.profile || job.epoch !== scope.epoch ||
          job.expires <= now() || configFingerprint !== job.fingerprint ||
          !isToolAllowed({ name: job.name, settings }) || (job.card && !isToolAllowed({ name: cardTool, settings }))) {
        forget(key, job);
      }
    }
  }
  // 未触发回复时尚无 agent。按当前连接、配置档与会话代次隔离，普通识图可独立于改图使用。
  function quoteImageScope(peer) {
    try {
      const bot = runtime.config.getBot(botId);
      if (lifetime.signal.aborted || botRuntime.retired || botRuntime.disposing ||
          bot?.appId !== appId || bot.enabled === false) {
        recentImages.clear();
        invalidateDrafts();
        return { revoked: 'bot' };
      }
      const profile = runtime.config.resolveProfile(botId, peer).profile?.id;
      const epoch = botRuntime.readEpoch?.(peer, { strict: true });
      const settings = botRuntime.readSettingsFor(peer);
      if (profile && Number.isSafeInteger(epoch) && epoch >= 0 && settings.reply?.enabled !== false
          && !(peer.startsWith('c2c:') && settings.reply?.c2cEnabled === false)) {
        const edit = isToolAllowed({ name: 'qqbot_edit_image', settings });
        const view = settings.features?.vision !== false && isToolAllowed({ name: 'qqbot_describe_image', settings });
        const recentScope = settings.vision?.recentScope === 'peer' ? 'peer' : 'self';
        const rawMinutes = Number(settings.vision?.recentWindowMinutes);
        const recentWindowMs = (Number.isFinite(rawMinutes) ? Math.min(60, Math.max(0, Math.trunc(rawMinutes))) : 5) * 60_000;
        const scope = { profile, epoch, edit, view, recentScope, recentWindowMs };
        recentImages.invalidate(peer, botRuntime.sessions.get(peer)?.agent, profile, scope);
        invalidateDrafts(peer, scope, settings);
        return scope;
      }
    } catch { /* 未取得完整作用域时不复用旧图 */ }
    recentImages.invalidate(peer);
    if (botRuntime.readEpoch) invalidateDrafts(peer);
    return null;
  }
  function settingsFor(job) {
    if (lifetime.signal.aborted || botRuntime.retired || botRuntime.disposing ||
        runtime.config.getBot(botId)?.appId !== appId) {
      recentImages.clear();
      return null;
    }
    const agent = botRuntime.sessions.get(job.peer)?.agent;
    const profile = runtime.config.resolveProfile(botId, job.peer).profile?.id;
    recentImages.invalidate(job.peer, agent, profile);
    if (!agent || agent !== job.agent || !profile || profile !== job.profileId) return null;
    const settings = botRuntime.readSettingsFor(job.peer);
    if (!isToolAllowed({ name: job.name, settings }) || settings.reply?.enabled === false ||
        (job.peer.startsWith('c2c:') && settings.reply?.c2cEnabled === false)) {
      if (job.name === 'qqbot_edit_image') quoteImageScope(job.peer);
      return null;
    }
    return settings.imagegen;
  }
  function current(job) {
    let config;
    try { config = checkDraft(job); } catch { /* 读不到配置或素材凭据时撤销本稿 */ }
    if (!config) forget(owner(job.peer, job.sender), job);
    return config;
  }
  function checkDraft(job) {
    if (job.permissions && !job.permissions.tool(job.name)) return null;
    if (authority && (!job.revision || authority.stamp(job.peer) !== job.revision)) return null;
    if (job.epoch !== undefined && quoteImageScope(job.peer)?.epoch !== job.epoch) return null;
    const cfg = settingsFor(job);
    if (job.card && !isToolAllowed({ name: cardTool, settings: botRuntime.readSettingsFor(job.peer) })) return null;
    for (const item of job.refs) {
      if (item.slot && resolveReferenceTokens(runtime.db, botId, job.profileId)[item.slot] !== item.token) return null;
      if (item.avatar && (!isToolAllowed({ name: 'qqbot_get_avatar', settings: botRuntime.readSettingsFor(job.peer) }) ||
          runtime.members?.avatars?.token(item.avatar, appId) !== item.avatar.token)) return null;
    }
    return cfg && fingerprint(cfg) === job.fingerprint ? cfg : null;
  }

  // 网关在合并、补位完成后绑定最终编号。只认本连接交给宿主的原数组，
  // 不能用历史正文里的文件名、模型参数或另一个回合重建授权。
  const imageInputs = new WeakMap();
  function bindImageInput({ peer, senderId, agent, msgId, files, reserveView }) {
    if (!files?.length || !senderId || !agent || !msgId || !botRuntime.readEpoch) return;
    const scope = quoteImageScope(peer);
    if (!scope?.profile) return;
    function valid(index, purpose = 'view') {
      const record = botRuntime.sessions.get(peer);
      const target = record?.replyRoutes?.target();
      const input = record?.replyRoutes?.imageInput();
      const file = files[index];
      if (agent !== record?.agent || !target || target.scope + ':' + target.targetId !== peer || target.msgId !== msgId
          || input?.senderId !== senderId || input.referenceFiles !== files || !hasImageSource(file)) return false;
      const live = quoteImageScope(peer);
      return live?.profile === scope.profile && live.epoch === scope.epoch && live.revision === scope.revision && scope[purpose] && live[purpose]
        && (!file.available || file.available(purpose));
    }
    imageInputs.set(files, { valid, reserveView, async read(index, limit, signal) {
      if (!valid(index)) throw new Error('reference');
      const file = files[index];
      if (file.recent && file.ref) return (await attachments.readImage(file.ref, signal)).data;
      if (!mediaDir || !file.sha256) throw new Error('reference');
      return readMediaFile(file, limit, mediaDir);
    } });
  }
  function visionInput(peer, agent) {
    const record = botRuntime.sessions.get(peer);
    if (agent && agent === record?.agent) return imageInputs.get(record.replyRoutes?.imageInput()?.referenceFiles);
  }

  // 旧装配没有会话代次，仅保留原改图流程。网关装配中失去绑定（如重连）即停止使用原素材。
  async function turnReference(files, index) {
    const binding = imageInputs.get(files);
    const allowed = () => binding ? binding.valid(index, 'edit') : !botRuntime.readEpoch;
    if (!allowed()) throw new Error('reference');
    const item = await fileReference(attachments, mediaDir, files[index]);
    if (!allowed()) throw new Error('reference');
    return item;
  }

  function candidates({peer, senderId, agent, message, files = [], text = '', imageDraft, allowImplicit = true}) {
    if (!senderId || !agent || !message || (!files.length && !text && !message.refMsgIdx)) return files;
    const origin = cachedQuoteOrigin(message);
    if (origin) files = files.map(file => file.source === '引用' ? { ...file, available: origin.valid } : file);
    try {
      const profile = runtime.config.resolveProfile(botId, peer).profile?.id;
      const scope = botRuntime.readEpoch ? quoteImageScope(peer) : undefined;
      const edit = (!botRuntime.readEpoch || scope?.edit) && settingsFor({peer, agent, profileId:profile, name:'qqbot_edit_image'});
      if (edit || (scope?.view && botRuntime.sessions.get(peer)?.agent === agent)) {
        const key = owner(peer, senderId);
        const rKey = recentOwner(peer, senderId, scope);
        const job = pending.get(key);
        const allowOther = scope?.recentScope === 'peer';
        if (edit && !message.quoteConflict && (allowOther || !message.quoteOtherAuthor) && imageDraft && job?.version === imageDraft.version && job.agent === agent &&
            job.expires > now() && current(job) && !files.length &&
            (!message.refMsgIdx || imageDraft.reply || job.replyIds.has(message.refMsgIdx))) {
          if (job.unresolved) return [{...job.unresolved.file, recent:true, source:job.unresolved.input.source,
            available: () => pending.get(key) === job && job.expires > now() &&
              (!job.unresolved.input.origin || job.unresolved.input.origin.valid()),
            label:'上次待确认的新图'}];
          return recentImages.forRevision(rKey, job);
        }
        return recentImages.candidates(rKey, agent, profile, message, files, text, scope, { allowImplicit });
      }
    } catch { recentImages.invalidate(peer); }
    return files;
  }

  async function getAvatar({ peer, agent, signal }) {
    const missing = { text: '无法获取本轮本人头像，请本人在群里明确要求用自己的头像绘图，或直接附图。' };
    const routes = botRuntime.sessions.get(peer)?.replyRoutes;
    const avatar = routes?.avatar();
    const target = routes?.target();
    const avatars = runtime.members?.avatars;
    if (!avatar?.token || !avatar.forDrawing || !agent || !target?.msgId || avatar.peer !== peer || avatar.botId !== botId ||
        avatar.appId !== appId || avatar.openid !== routes.imageInput()?.senderId) return missing;
    const job = { peer, agent, name: 'qqbot_get_avatar', profileId: runtime.config.resolveProfile(botId, peer).profile?.id };
    const valid = () => !signal?.aborted && routes.target() === target && routes.avatar() === avatar &&
      settingsFor(job) && avatars?.token(avatar, appId) === avatar.token;
    try {
      if (!valid()) return missing;
      const image = await avatars.read(avatar, appId, avatar.token);
      if (!image || !valid()) return missing;
      const ref = await saveImage(attachments, image.bytes);
      if (!valid()) return missing;
      userAvatars.set(target, { ref, avatar, label: '发言人本人头像' });
      return { text: '已取得本轮本人头像。调用 qqbot_edit_image 并设 useAvatar=true，等待本人确认后才上传。' };
    } catch { return missing; }
  }

  // version 只在本机传递，不把确认码、下载地址或附件凭据放进模型输入。
  function draftForTurn(peer, sender, code) {
    const job = pending.get(owner(peer, sender));
    if (!job || job.expires <= now() || (code && code !== job.code) || !current(job) ||
        !isToolAllowed({name:cardTool, settings:botRuntime.readSettingsFor(peer)})) return;
    return { version: job.version, prompts: [...job.prompts],
      references: job.refs.map((r, i) => ({number:i + 1, label:r.label, role:r.identity ? 'character' : i ? 'reference' : 'original'})) };
  }

  function hasValidDraft(peer, record, target, input, signal) {
    const key = owner(peer, input.senderId);
    const job = pending.get(key);
    return Boolean(
      job && job.version === input.imageDraft?.version &&
      !signal?.aborted && job.expires > now() &&
      record.replyRoutes.target() === target && current(job),
    );
  }

  async function updateCard({peer, record, target, input, args, signal}) {
    const key = owner(peer, input.senderId);
    const job = pending.get(key);
    const valid = () => job && job.version === input.imageDraft?.version && job === pending.get(key) &&
      !signal?.aborted && job.expires > now() && record.replyRoutes.target() === target && current(job);
    if (!valid()) return {text: '当前没有待确认的绘图草稿（可能已确认生成或已过期），不能使用 update；如需继续创作或基于成品二改，请直接用 action="create" 新建确认卡片。'};
    if (job.revising || staged.has(target)) return {text:'草稿正在更新，请勿重复操作。'};
    const prompts = args.prompts === undefined ? [...job.prompts] : normalizedPrompts(args.prompts);
    if (!prompts || prompts.length !== job.prompts.length) return {text:'请保留草稿张数并提供完整提示词。'};
    const refs = [...job.refs];
    const swap = args.replace;
    const append = args.add;
    if (swap !== undefined && append !== undefined) {
      return { text: '每次修改请单独使用 replace（替换已有图）或 add（追加参考图），不要同时传入。' };
    }
    let nextName = job.name;
    let addedNumber = 0;
    if (swap !== undefined) {
      if (!Number.isInteger(swap?.number) || !refs[swap.number - 1] ||
          Object.keys(swap).some(k => !['number','image','botReference'].includes(k)) ||
          ('image' in swap) === ('botReference' in swap)) return {text:'请指定要替换的草稿图号和一个可用来源。'};
      const i = swap.number - 1;
      let item;
      try {
        if ('image' in swap) {
          const file = input.referenceFiles?.[swap.image - 1];
          if (!Number.isInteger(swap.image) || swap.image < 1 || !hasImageSource(file)) return {text:'该素材编号不可用，请询问用户。'};
          item = await turnReference(input.referenceFiles, swap.image - 1);
          if (!file.recent) item.label = file.source + '替换图';
        } else {
          item = await identityReference(runtime.db, botId, swap.botReference, attachments, job.profileId);
        }
      } catch { return {text:'读取替换素材失败，原草稿已保留。'}; }
      if (!item) return {text:'该形象不可用，原草稿已保留。'};
      refs[i] = {...item, identity:job.refs[i].identity};
    } else if (append !== undefined) {
      if (!append || typeof append !== 'object' || Array.isArray(append) ||
          Object.keys(append).some(k => !['image', 'botReference', 'position'].includes(k)) ||
          ('image' in append) === ('botReference' in append) ||
          (append.position !== undefined && !['first', 'last'].includes(append.position))) {
        return { text: '请指定要追加的素材编号（image）或预设形象（botReference）。' };
      }
      if (refs.length >= 4) return { text: '参考图最多 4 张，无法继续追加；如需替换某张请用 replace。' };
      if (job.name !== 'qqbot_edit_image') {
        if (prompts.length !== 1 || !isToolAllowed({ name: 'qqbot_edit_image', settings: botRuntime.readSettingsFor(peer) })) {
          return { text: '当前草稿不支持追加参考图，请确认已开启原生改图且为单张草稿。' };
        }
        nextName = 'qqbot_edit_image';
      }
      let item;
      try {
        if ('image' in append) {
          const file = input.referenceFiles?.[append.image - 1];
          if (!Number.isInteger(append.image) || append.image < 1 || !hasImageSource(file)) return { text: '该素材编号不可用，请询问用户。' };
          item = await turnReference(input.referenceFiles, append.image - 1);
          if (!file.recent) item.label = file.source + '参考图';
        } else {
          item = await identityReference(runtime.db, botId, append.botReference, attachments, job.profileId);
        }
      } catch { return { text: '读取新增素材失败，原草稿已保留。' }; }
      if (!item) return { text: '该形象不可用，原草稿已保留。' };
      if (append.position === 'first') {
        refs.unshift(item);
        addedNumber = 1;
      } else {
        refs.push(item);
        addedNumber = refs.length;
      }
    }
    if (!valid() || staged.has(target)) return {text:changed};
    const edited = prompts.some((p,i) => p !== job.prompts[i]);
    if (!edited && !swap && !append) return { text: '草稿没有变化，请先确认用户想改的内容。' };
    const changedRefs = Boolean(swap || append);
    const update = swap
      ? '已更换图' + swap.number + (edited ? '并更新提示词' : '')
      : append
        ? (append.position === 'first' ? '已补充图1' : '已追加图' + addedNumber) + (edited ? '并更新提示词' : '')
        : '已更新提示词';
    const next = {...job, name: nextName, refs, prompts, card:true, unresolved:undefined, update, changedRefs, base:job.version};
    if (!current(next)) return {text: changed};
    staged.set(target, next);
    return {text:prepared};
  }

  async function prepare({ peer, agent, name, args, signal }) {
    const record = botRuntime.sessions.get(peer);
    const target = record?.replyRoutes?.target();
    const input = record?.replyRoutes?.imageInput();
    if (!agent || record?.agent !== agent || !input?.senderId || !target?.msgId ||
        target.scope + ':' + target.targetId !== peer || !attachments?.saveImage || !attachments?.readImage) {
      return { text: '缺少当前 QQ 消息或附件服务，无法准备绘图。' };
    }
    if (staged.has(target)) return { text: '本轮已经准备好确认消息，请勿重复申请。' };
    const card = name === cardTool;
    if (card && args?.action === 'update') {
      // 只有本轮确实持有有效待确认草稿时才锁定为「修改原稿」，防止参数写错误新建覆盖；
      // 若原草稿已确认或已过期，不得锁定 updating，避免模型下一步改用 action="create" 时死锁。
      if (hasValidDraft(peer, record, target, input, signal)) updating.add(target);
      else updating.delete(target);
    } else if (updating.has(target)) {
      return {text:'本轮正在修改原稿，请使用 update 修正参数，不能新建覆盖。'};
    }
    if (card) {
      if (!isToolAllowed({name,settings:botRuntime.readSettingsFor(peer)})) return {text:changed};
      if (args?.action === 'update') {
        if (Object.keys(args).some(k => !['action','prompts','replace','add'].includes(k))) {
          return {text:'update 仅传 action、prompts、replace 或 add。去掉顶层 references 和 botReference。替换图用 replace，保留现有图并新增参考图用 add。'};
        }
        return updateCard({peer,record,target,input,args,signal});
      }
      if (args?.action !== 'create' || Object.keys(args).some(k => !['action','prompts','references','botReference'].includes(k))) {
        return {text:'确认卡片仅支持新建或更新草稿。'};
      }
      const hasUserRefs = Array.isArray(args.references) && args.references.length > 0;
      const hasBotRef = typeof args.botReference === 'string' && args.botReference !== '';
      const editCard = args.references !== undefined || hasBotRef;
      if (editCard && ((!hasUserRefs && !hasBotRef) || !Array.isArray(args.prompts) || args.prompts.length !== 1)) {
        return {text:'改图或使用参考形象需要一条完整提示词，以及本轮素材编号或 botReference。'};
      }
      name = editCard ? 'qqbot_edit_image' : 'qqbot_generate_image';
      if (editCard) args = {...args, prompt:args.prompts[0]};
    }
    const edit = name === 'qqbot_edit_image';
    const prompts = normalizedPrompts(edit ? [args?.prompt] : args?.prompts);
    if (!prompts) return { text: promptError };
    const scope = botRuntime.readEpoch ? quoteImageScope(peer) : undefined;
    if (botRuntime.readEpoch && !scope?.profile) return { text: changed };
    const job = { peer, agent, name, card, sourceId:target.msgId, sender: input.senderId, refs: [], prompts, epoch: scope?.epoch,
      revision: record.replyRoutes.authority?.()?.version, policyRevision: scope?.revision,
      permissions: record.replyRoutes.authority?.()?.permissions,
      profileId: runtime.config.resolveProfile(botId, peer).profile?.id };
    const cfg = job.profileId && settingsFor(job);
    if (!cfg) return { text: changed };
    if (prompts.length > (cfg.maxImages ?? 1) || prompts.length > 4) return { text: '超过本档每轮上限 ' + (cfg.maxImages ?? 1) + ' 张，请减少张数。' };
    job.fingerprint = fingerprint(cfg);
    if (edit) {
      const avatar = args.useAvatar === true ? userAvatars.get(target) : null;
      if (args.useAvatar === true && !avatar) return { text: '请先用 qqbot_get_avatar 获取本轮发言人头像。' };
      const slot = args.botReference || '';
      const hasExplicitRefs = args.references !== undefined;
      const explicitCount = (input.referenceFiles ?? []).filter(f => !f.implicit).length;
      const ambiguousDefault = (input.referenceFiles?.length ?? 0) > 1 && explicitCount !== 1;
      if (!avatar && !card && !slot && !hasExplicitRefs && ambiguousDefault) {
        return { text: '请按用户要求用 references 指定编号。指代不清时先追问，不要猜。' + referenceChoices(input.referenceFiles) };
      }
      if (!avatar && !card && slot && !hasExplicitRefs && ambiguousDefault) {
        return { text: '请按用户要求用 references 指定编号；若仅用机器人自身参考形象而不改原图，请使用 qqbot_send_image_card 仅传 botReference。' + referenceChoices(input.referenceFiles) };
      }
      const indices = hasExplicitRefs
        ? args.references
        : (avatar || (card && slot) || (slot && !input.referenceFiles?.length) ? [] : [1]);
      if (!Array.isArray(indices) || (!indices.length && !avatar && !slot) || indices.length + Number(!!slot) + Number(!!avatar) > 4 || new Set(indices).size !== indices.length ||
          indices.some(i => !Number.isSafeInteger(i) || i < 1 || !hasImageSource(input.referenceFiles?.[i - 1]))) {
        return { text: '没有找到指定参考图。请随消息附图或引用原图，连同形象最多选择 4 张。不要改用文生图。' };
      }
      try {
        for (const i of indices) {
          signal?.throwIfAborted();
          job.refs.push(await turnReference(input.referenceFiles, i - 1));
        }
        if (avatar) job.refs.push(avatar);
        if (slot) {
          const identity = await identityReference(runtime.db, botId, slot, attachments, job.profileId);
          if (!identity) {
            return {
              text: indices.length > 0
                ? '当前配置档和机器人均未设置所需形象。你可以省略 botReference，直接结合当前人格卡/人设里的外貌特征（如发色、服饰、饰品与画风）写入提示词、仅传原图 references 继续创建确认卡片；或请用户直接提供角色图。'
                : '当前配置档和机器人均未设置所需形象。你可以省略 botReference，直接结合当前人格卡/人设里的外貌特征（如发色、服饰、饰品与画风）写入提示词继续创建文生图确认卡片；或请用户直接提供角色图。',
            };
          }
          job.refs.push(identity);
        }
      } catch (error) {
        return { text: error instanceof GifReferenceError ? error.message : '无法读取参考图，请重新发送 10 MB 内的 PNG、JPEG 或 WebP 图片。' };
      }
    }
    if (signal?.aborted || record.replyRoutes.target() !== target || !current(job) || staged.has(target)) return { text: changed };
    staged.set(target, job);
    return { text: prepared };
  }

  function offer(target) {
    const job = staged.get(target);
    if (!job) return null;
    staged.delete(target);
    let cfg;
    try { cfg = current(job); } catch { /* 按失效处理 */ }
    if (!cfg) return { text: changed, markdown: changed, summary: changed };
    if (job.base) {
      const previous = pending.get(owner(job.peer,job.sender));
      if (previous?.version !== job.base || previous.expires <= now() || !current(previous)) {
        return { text: expired, markdown: expired, summary: expired };
      }
      delete job.base;
    }
    return publish(job, cfg, target, job.update, job.changedRefs);
  }

  function publish(job, cfg, target, update, changedRefs = true) {
    const key = owner(job.peer, job.sender);
    const previous = pending.get(key)?.code;
    do { job.code = String(randomInt(100000, 1000000)); } while (job.code === previous);
    issuedCodes.add(job.code);
    if (issuedCodes.size > 512) issuedCodes.delete(issuedCodes.values().next().value);
    forget(key);
    if (pending.size >= 64) forget(pending.keys().next().value);
    job.expires = now() + TTL;
    job.version = Symbol('draft');
    const revoke = () => forget(key, job);
    job.timer = setTimeout(revoke, TTL);
    job.timer.unref();
    pending.set(key, job);
    job.sheetIds = changedRefs ? new Set() : new Set(job.sheetIds);
    job.replyIds = new Set(job.sheetIds);
    job.task = results.publish(job);
    job.awaitQuoteUntil = 0;
    const panel = { ...confirmation(job, cfg, target, update), revoke };
    panel.intro = text => panelIntro(text, job);
    panel.active = () => pending.get(key) === job && job.expires > now() && !job.revising && !!current(job);
    job.panelText = job.questionText = '';
    panel.onSent = receipt => {
      rememberReply(job, receipt);
      job.panelText = quoteText(panel.withoutPreview || panel.markdown);
    };
    if (cfg.referenceSheet === true && changedRefs && job.refs.length > 1 && !job.refs.some(r => r.avatar)) {
      panel.canPreview = dest => pending.get(key) === job && job.expires > now() && !job.revising &&
        dest.msgId === target.msgId && dest.scope + ':' + dest.targetId === job.peer && !!current(job);
      panel.renderSheet = () => renderReferenceSheet(job.refs, attachments, lifetime.signal);
      panel.onSheetSent = receipt => {
        rememberReply(job, receipt);
        job.sheetIds = new Set(job.replyIds);
      };
    }
    return panel;
  }

  function rememberReply(job, receipt) {
    for (const id of [receipt?.ext_info?.ref_idx, receipt?.id]) {
      if (typeof id === 'string' && id) job.replyIds.add(id);
    }
    while (job.replyIds.size > 8) job.replyIds.delete(job.replyIds.values().next().value);
  }

  function quotedCode(peer, sender, ref, rawContent) {
    const job = pending.get(owner(peer, sender));
    if (!ref || !job || job.expires <= now()) return;
    if (job.replyIds.has(ref)) return job.code;
    const text = quoteText(rawContent);
    if ((job.panelText && text.includes(job.panelText)) ||
        (job.questionText && text.includes(job.questionText))) return job.code;
  }

  function rememberClarification(peer, sender, code, receipt, body) {
    const job = pending.get(owner(peer, sender));
    if (job && job.code === code) {
      rememberReply(job, receipt);
      if (body?.includes('草稿 ' + code)) job.questionText = quoteText(body);
      if (job.refs.length && (body === revisionHint(job, true) || (!job.unresolved && body === revisionHint(job)))) {
        job.awaitQuoteUntil = Math.min(job.expires, now() + 120_000);
      }
    }
  }

  function restoreGeneratedQuote(peer, message, quote) {
    // 旧宿主没有会话代次，沿用原下载流程。不能调用严格校验清掉本轮已登记的普通群图。
    if (!botRuntime.readEpoch || !message.senderId || !message.refMsgIdx || !quote?.refKey) return;
    const agent = botRuntime.sessions.get(peer)?.agent;
    if (!agent) return;
    const scope = quoteImageScope(peer);
    if (!scope?.profile || !(scope.edit || scope.view)) return;
    const key = recentOwner(peer, message.senderId, scope);
    if (!recentImages.matchGenerated(key, agent, scope.profile, message, quote)) return;
    // 命令和附件中间件都无需重新下载。排队后仍按同一回执取图，不延长缓存有效期。
    quote.attachments = [];
    quote.imageSource = 'generated';
  }

  function quoteCache(peer, sender, index, origin) {
    if (!index) return;
    const agent = botRuntime.sessions.get(peer)?.agent;
    try {
      const profileId = runtime.config.resolveProfile(botId, peer).profile?.id;
      const scope = botRuntime.readEpoch && quoteImageScope(peer);
      const rKey = recentOwner(peer, sender, scope);
      // 只有附件准备阶段持有原事件对象。改稿命令只传索引，仍须单独检查改图权。
      if (origin && scope?.view && agent) {
        const cached = recentImages.quoteCache(rKey, agent, profileId, index, origin, 'view');
        if (cached) return cached;
      }
      if (botRuntime.readEpoch && !scope?.edit) return;
      if (!settingsFor({peer, agent, profileId, name:'qqbot_edit_image'})) return;
      return recentImages.quoteCache(rKey, agent, profileId, index, origin);
    } catch { recentImages.invalidate(peer); }
  }

  function hasCachedQuote(peer, sender, index) {
    return !!quoteCache(peer, sender, index)?.hit;
  }

  function awaitingQuote(peer, sender, index, imageOrMissing) {
    const job = pending.get(owner(peer, sender));
    if (job?.awaitQuoteUntil > now() && (imageOrMissing || hasCachedQuote(peer, sender, index))) return job.code;
  }

  async function decide({ peer, senderId, code, cancel, revision, files = [], quote, allowQuoteRecovery = true, target, signal, origin }) {
    const key = owner(peer, senderId);
    const job = pending.get(key);
    if (!job || job.code !== code || !target?.msgId || target.scope + ':' + target.targetId !== peer) return expired;
    if (job.expires <= now()) { forget(key); return expired; }
    if (job.revising && !cancel) return '正在修改草稿，请等待新面板再确认。';
    if (typeof revision === 'string') {
      const cfg = current(job);
      if (!cfg || signal?.aborted) { forget(key); return changed; }
      // 面板的预览即使随引用回传，也不是用户提供的新素材。
      if (job.replyIds.has(quote)) files = files.filter(file => file.source === '本条');
      if (revision.length > 1500) return promptError;
      if (files.length > 1) return '每次只能替换一张图，请只附上或引用一张图片。';
      if (files.length && !job.refs.length) return '当前草稿没有参考图，请附图重新发起改图。';
      const scope = botRuntime.readEpoch ? quoteImageScope(peer) : undefined;
      const rKey = recentOwner(peer, senderId, scope);
      const allowRecovery = allowQuoteRecovery || scope?.recentScope === 'peer';
      const incoming = files.length ? { source: files[0].source,
        index: files[0].source === '引用' && !allowRecovery ? undefined : files[0].index,
        receivedAt: now(), origin: files[0].origin } : undefined;
      const quotedImage = quote && !job.replyIds.has(quote) ? quote : undefined;
      const recent = allowRecovery && !files.length && job.refs.length
        ? recentImages.forRevision(rKey, job, quotedImage) : [];
      if (quotedImage && !files.length && job.refs.length) {
        if (!recent.some(hasImageSource)) return revisionHint(job, true);
        if (recent.length === 1) files = [{source:'引用', recovered:recent[0]}];
        else if (job.unresolved) return '这条引用里有多张图，请单独附上想用的那一张。原草稿已保留。';
      }
      if (!revision.trim() && !files.length) return revisionHint(job);
      const readReplacement = file => file.recovered ? fileReference(attachments, mediaDir, file.recovered)
        : replacementReference(file, mediaDir, attachments, downloadReplacement);
      const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const stale = () => pending.get(key) !== job || job.expires <= now() ? expired
        : combined.aborted || !current(job) ? changed : '';
      const swap = /^(?:替换|更换|换|修改)\s*图\s*([1-4])(?:\s*(标准形象|全身形象))?$/.exec(revision);
      const literal = /^(?:第([1-4])张\s+)?(重写|补充)\s+([\s\S]+)$/.exec(revision);
      job.revising = true;
      try {
        let replace, append, next = job.prompts.slice();
        if (swap) {
          if (!job.refs[Number(swap[1]) - 1]) return '请指定当前面板中的图号。';
          if (swap[2] && files.length) return '使用预设形象时无需附图，请去掉附件和引用后再试。';
          if (!swap[2] && !files.length && !job.unresolved) return '请附上或引用一张新图片，告诉我想换掉哪张图。';
          replace = { number: Number(swap[1]), source: !swap[2] ? 'attachment' : swap[2] === '标准形象' ? 'portrait' : 'fullBody' };
        } else if (literal && !files.length) {
          const i = Number(literal[1] || 1) - 1;
          if (!next[i] || (!literal[1] && next.length > 1)) return '请指定修改第几张，例如「第2张 补充 黄昏的暖光」。';
          next[i] = literal[2] === '补充' ? next[i] + '，' + literal[3] : literal[3];
        } else {
          const plan = revision.trim() ? await planRevision({ job, request: revision, files, recent: files.length ? [] : recent, slots: resolveReferenceTokens(runtime.db, botId, job.profileId),
            oneShot: runtime.oneShot, botId, record: botRuntime.sessions.get(peer), settings: botRuntime.readSettingsFor(peer), signal: combined }) : { clarify: true };
          const invalid = stale();
          if (invalid || plan.error) return invalid || plan.error;
          if (plan.clarify) {
            if (files.length) {
              const file = await readReplacement(files[0]);
              const invalid = stale();
              if (invalid) return invalid;
              if (!file) return '无法读取新图片，请重新附图。原草稿已保留。';
              job.unresolved = { file, input: incoming, request: revision };
              job.awaitQuoteUntil = 0;
            }
            if (job.unresolved) {
              const question = job.refs.some(r => r.identity) ? '这张图用来换原图，还是换角色形象？'
                : job.refs.length > 1 ? '想用新图替换哪张参考图，还是追加为新参考图？' : '想用这张图替换原图，还是保留现有图并追加为参考图？';
              return question + '回复这条消息或点「修改需求」继续，无需重发图片。草稿 ' + job.code + ' 已保留。';
            }
            return '请再描述想改的细节或图片用途。原草稿已保留。草稿 ' + job.code;
          }
          if (plan.prompts) next = plan.prompts;
          replace = plan.replace;
          append = plan.add;
        }
        // 模型可能把面板的来源标签写进画面描述。切换角色图时只解绑旧预设名，保留其余画面要求。
        if (replace) {
          const previous = job.refs[replace.number - 1];
          if (previous.identity && previous.slot && previous.slot !== replace.source) {
            next = next.map(p => typeof p === 'string'
              ? p.replaceAll(previous.label, '图' + replace.number + '中的角色') : p);
          }
        }
        const prompts = normalizedPrompts(next);
        if (!prompts) return promptError;
        const edited = prompts.some((p, i) => p !== job.prompts[i]);
        if (!replace && !append && !edited) return '草稿没有变化，请补充想修改的细节。';
        const refs = job.refs.slice();
        let nextName = job.name;
        let addedNumber = 0;
        const loadSource = async (source) => {
          if (source === 'attachment') return files.length ? await readReplacement(files[0]) : job.unresolved?.file;
          if (source.startsWith('recent')) {
            const file = recent[Number(source.slice(6)) - 1];
            if (!hasImageSource(file)) return { error: '这张图片已不可用，请重新附图。原草稿已保留。' };
            return await fileReference(attachments, mediaDir, file);
          }
          return await identityReference(runtime.db, botId, source, attachments, job.profileId);
        };
        if (replace) {
          const i = replace.number - 1;
          const item = await loadSource(replace.source);
          if (item?.error) return item.error;
          if (!item) return replace.source === 'attachment' ? '无法读取新图片，请重新附图。' : '当前配置档与机器人均未设置该形象，请先在「模型 → 图像生成」或机器人主页添加。';
          refs[i] = { ...item, identity: job.refs[i].identity };
        } else if (append) {
          if (refs.length >= 4) return '参考图最多 4 张，无法继续追加；请说明要替换哪一张。原草稿已保留。';
          if (job.name !== 'qqbot_edit_image') {
            if (prompts.length !== 1 || !isToolAllowed({ name: 'qqbot_edit_image', settings: botRuntime.readSettingsFor(peer) })) {
              return '当前草稿不支持追加参考图，原草稿已保留。';
            }
            nextName = 'qqbot_edit_image';
          }
          const item = await loadSource(append.source);
          if (item?.error) return item.error;
          if (!item) return append.source === 'attachment' ? '无法读取新图片，请重新附图。' : '当前配置档与机器人均未设置该形象，请先在「模型 → 图像生成」或机器人主页添加。';
          if (append.source === 'attachment' && item.label) item.label = item.label.replace(/替换图$/, '参考图');
          if (append.position === 'first') {
            refs.unshift(item);
            addedNumber = 1;
          } else {
            refs.push(item);
            addedNumber = refs.length;
          }
        }
        const updated = { ...job, name: nextName, prompts, refs, revising: false, unresolved: undefined };
        const invalid = stale();
        if (invalid || !current(updated)) return invalid || changed;
        if (replace?.source === 'attachment') {
          recentImages.rememberReplacement(rKey, job, files.length ? incoming : job.unresolved?.input, refs[replace.number - 1]);
        } else if (append?.source === 'attachment') {
          recentImages.rememberReplacement(rKey, job, files.length ? incoming : job.unresolved?.input, refs[addedNumber - 1]);
        }
        const changedRefs = Boolean(replace || append);
        const update = replace
          ? '已更换图' + replace.number + (edited ? '并更新提示词' : '')
          : append
            ? (append.position === 'first' ? '已补充图1' : '已追加图' + addedNumber) + (edited ? '并更新提示词' : '')
            : '已更新提示词';
        return publish(updated, cfg, target, update, changedRefs);
      } catch (error) {
        return error instanceof GifReferenceError ? error.message + '原草稿已保留。' : '修改失败，请检查图片或重新描述需求。';
      }
      finally { job.revising = false; }
    }
    forget(key, job, cancel ? 'cancelled' : 'running'); // 在任何 await 前消费，重复确认不能再次扣费。
    if (cancel) return '已取消绘图，未调用生图接口。';
    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    const valid = () => !combined.aborted && current(job);
    let generated = 0, delivered = 0, quota, resume;
    try { resume = continuation.capture(job,target,origin); } catch { /* 续答不可用不影响绘图 */ }
    const progress = () => '已生成 ' + generated + ' 张，确认送达 ' + delivered + ' 张。';
    try {
      const cfg = valid();
      if (!cfg) return changed;
      const inputs = [];
      for (const { ref } of job.refs) {
        const { data } = await attachments.readImage(ref, combined);
        if (!valid()) return progress() + changed;
        inputs.push({ data, mediaType: ref.mediaType });
      }
      const prompts = finalPrompts(job);
      if (job.permissions && !job.permissions.tool(job.name)) return changed;
      let lastGeneratedRef = null;
      for (const [index,prompt] of prompts.entries()) {
        if (!valid()) return progress() + changed;
        const start = now();
        const image = job.task.images[index];
        let result;
        try {
          result = await requestImage({ cfg, prompt, inputs, signal: combined,
            fetchImage: async (url,options)=>{
              if (!valid()) throw new Error('image_revoked');
              quota?.submit(index+1);
              image.generation = 'submitted';
              const response=await (fetchImage??fetch)(url,options);
              // 只对明确拒绝请求的响应释放。超时、5xx 和损坏的成功响应都可能已经计费。
              if ([400,401,403,404,405,413,415,422,429].includes(response.status)) {
                image.generation = 'failed';
                quota?.settle(index+1,'released');
              }
              return response;
            } });
          image.generation = 'succeeded';
          quota?.settle(index+1,'charged');
        } finally {
          try { runtime.oneShot?.recordImage?.(botId, cfg.model, inputs.length > 0, result?.usage, now() - start); }
          catch { logger?.warn?.('未能记录绘图用量'); }
        }
        if (!valid()) return progress() + changed;
        const ref = await saveImage(attachments, result.data);
        const { data } = await attachments.readImage(ref, combined);
        generated++;
        if (!valid()) return progress() + changed;
        try {
          image.delivery = 'unknown';
          const receipt = await sendImage(target, { buffer: Buffer.from(data) });
          if (imageDeliveryUnconfirmed(receipt)) return progress() + '发送结果未知，请先检查是否收到，不会自动重发。';
          if (receipt?.ok === false) {
            image.delivery = 'failed';
            return progress() + '图片发送失败，已停止。';
          }
          image.delivery = 'sent';
          delivered++;
          lastGeneratedRef = ref;
          // 逐张登记，后续失败不丢掉已送达的图。缓存故障不能改变发送或结算结果。
          try {
            sentTracker?.record(receipt.message, undefined, job.peer);
            if (!valid()) return progress() + changed;
            const scope = botRuntime.readEpoch ? quoteImageScope(job.peer) : { edit: true, view: true };
            if (scope?.edit || scope?.view) {
              recentImages.rememberGenerated(recentOwner(job.peer, job.sender, scope), job, ref,
                scope, receipt.message, index + 1);
            }
          } catch { logger?.warn?.('未能登记已送达的绘图回执'); }
        } catch (err) {
          image.delivery = err?.deliveryUnknown ? 'unknown' : 'failed';
          return progress() + (err?.deliveryUnknown ? '发送结果未知，请先检查是否收到。' : '图片发送失败。') + '不会再次生成。';
        }
      }
      results.close(job.task);
      if (resume && lastGeneratedRef && cfg.postComment !== 'off') {
        try {
          await resume({
            mode: cfg.postComment,
            ref: lastGeneratedRef,
            signal: combined,
            valid: () => !!valid() && canComment(job.peer, job.agent, origin),
            safeText: text => panelIntro(text, job),
          });
        } catch { logger?.warn?.('跳过画后续答，已送达图片不重发'); }
      }
      return '';
    } catch (err) {
      const error = String(err?.message ?? '');
      const reason = /^image_http_\d{3}$/.test(error) ? '接口返回 HTTP ' + error.slice(-3) :
        error === 'image_size' ? '图片超过大小限制' :
        error === 'image_payload' ? '接口未返回支持的 Base64 图片' :
        combined.aborted || err?.name === 'TimeoutError' ? '请求已取消或超时' : '无法生成或处理图片';
      logger?.warn?.('原生绘图中止，' + reason);
      return progress() + reason + '，未自动重试。';
    } finally {
      results.close(job.task);
      try { quota?.close?.(); } catch { logger?.warn?.('请在控制台核对未结算的绘图额度'); }
    }
  }
  function canComment(peer, agent, origin) {
    if (!agent || !origin || origin.mixed || origin.peer !== peer || !origin.current()
        || botRuntime.sessions.get(peer)?.agent !== agent || !botRuntime.readEpoch) return false;
    const scope = quoteImageScope(peer);
    if (!scope?.view) return false;
    return origin.permissions?.action('image.view') !== false;
  }
  function canInline(peer, agent, origin) {
    if (!agent || !origin || origin.mixed || origin.peer !== peer || !origin.current() ||
        botRuntime.sessions.get(peer)?.agent !== agent || !botRuntime.readEpoch) return false;
    const scope = quoteImageScope(peer);
    if (!scope?.view || !scope.recentWindowMs || (scope.revision && !origin.permissions)) return false;
    // 群内联会进入共享历史。仅本人可回看的附件不自动持久化进群上下文。
    if (peer.startsWith('group:') && (scope.recentScope !== 'peer' ||
        origin.permissions?.shared('image.view') === false)) return false;
    return origin.permissions?.action('image.view') !== false;
  }
  function resultForTurn({peer, senderId, agent, message, files = [], authority}) {
    if (!agent || !senderId || !botRuntime.readEpoch || !authority || authority.mixed || message?.quoteConflict ||
        authority.sender !== senderId || authority.peer !== peer || authority.botId !== botId) return '';
    try {
      const scope = quoteImageScope(peer);
      if (!scope?.profile || agent !== botRuntime.sessions.get(peer)?.agent || authority?.current() === false) return '';
      const settings = botRuntime.readSettingsFor(peer);
      const permissions = authority?.permissions;
      const permits = name => permissions?.tool(name) !== false && isToolAllowed({name,settings});
      const canDescribeFiles = (scope.edit && permits('qqbot_edit_image')) ||
        (scope.view && permits('qqbot_describe_image'));
      if (files.some(f => !f.implicit) && !canDescribeFiles) return '';
      return results.describe({peer,senderId,agent,scope,files,quote:message?.refMsgIdx,permits,canDescribeFiles});
    } catch { return ''; }
  }
  function knowsCode(code) {
    return typeof code === 'string' && issuedCodes.has(code);
  }

  return { observeInbound:continuation.observeInbound, canInline, resultForTurn, prepare, getAvatar, bindImageInput, visionInput, offer, decide, draftForTurn, knowsCode, quotedCode, quoteImageScope, restoreGeneratedQuote, quoteCache, hasCachedQuote, awaitingQuote, rememberClarification, candidates, stop() {
    recentImages.clear();
    lifetime.abort();
    results.clear();
    for (const key of pending.keys()) forget(key);
  } };
}
