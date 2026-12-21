/**
 * ref-store —— 自管的消息引用索引（msgIdx -> 精简 entry）。
 *
 * 为什么需要：SDK 的 quoteRef 中间件在解析引用时有两条路径：
 *   - store 命中     -> 带 entry（有 senderName / senderId / isBot）
 *   - msg_elements   -> 只有内容和附件，**没有任何作者信息**
 * 而且 msg_elements 优先级更高（preferMsgElements: true），于是
 * 「引用一条图片消息」时会走 msg_elements，作者信息被整个丢掉，
 * 最终只能渲染成「[引用 某位群友 的消息]」——模型只能靠上下文猜是谁发的。
 *
 * 真实案例（2026-11-11 20:26）：有人引用一张表情包说「把这个换成猪头」，
 * 引用作者显示为「某位群友」；而上一句恰好是「院：那我要一群男娘」，
 * 模型就把图里的角色归给了院长。
 *
 * 解法：把同一个 store 实例交给 quoteRef（写入用），自己也留一份（读取用），
 * 在 quoteRef 之后的中间件里把丢失的 entry 补回去。
 */
import { redactMediaText } from './media-redaction.js';

import { cardArtwork, pickArkData, renderMessageCard } from './card-render.js';
import { beginNodeComparison } from './inbound-nodes.js';
import { mediaRestriction, selectQuote } from './quote-selection.js';
import { recoverQuoteImages, qqImageUrl, compareReportImages } from './quote-images.js';

/** 默认容量：与 quoteRef 的 maxSize 对齐。 */
export const DEFAULT_REF_STORE_SIZE = 500;

/**
 * 创建引用索引 store（满足 quoteRef 的 RefIndexStore 接口：get/set）。
 * @param {{maxSize?: number}} [options]
 */
export function createRefStore({ maxSize = DEFAULT_REF_STORE_SIZE } = {}) {
  const limit = Math.max(1, Math.floor(Number(maxSize)) || DEFAULT_REF_STORE_SIZE);
  const map = new Map();
  return {
    get(key) {
      return map.get(String(key));
    },
    set(key, entry) {
      const k = String(key);
      // Map 的插入顺序即 LRU 顺序：命中时先删再插，保证最新在最前
      if (map.has(k)) map.delete(k);
      map.set(k, typeof entry?.content === 'string'
        ? { ...entry, content: redactMediaText(entry.content) } : entry);
      while (map.size > limit) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
    size() {
      return map.size;
    },
    clear() {
      map.clear();
    },
  };
}

/**
 * 中间件：把 ref store 里还留着的作者信息补回 ctx.state.quote。
 *
 * 必须挂在 quoteRef 之后：quoteRef 已经解析好 quote（可能是 msg_elements 路径），
 * 这里只在「没有 entry」时补一次，不覆盖 SDK 已经给出的内容。
 * 任何异常都吞掉，绝不影响消息处理链路。
 *
 * @param {object} refStore createRefStore() 的返回值
 * @param {object} [quoteImages] 当前连接的引用图片索引
 * @param {object} [original] 使用 SDK 投影时保留的原消息
 * @returns {(ctx: object, next: Function) => Promise<void>}
 */
export function createQuoteEnricher(refStore, quoteImages, original) {
  return async function quoteEnricher(ctx, next) {
    try {
      const state = ctx && ctx.state;
      const quote = state && state.quote;
      recoverQuoteImages(ctx.message, quote);
      // SDK 的元素投影只用于匹配。后续下载和近期图片使用原始 SDK 消息对象。
      quoteImages?.restore(original ?? ctx.message, quote);
      if (quote && !quote.entry && quote.refKey && refStore && typeof refStore.get === 'function') {
        const entry = refStore.get(quote.refKey);
        if (entry && typeof entry === 'object') {
          quote.entry = entry;
          ctx.log?.debug?.('[quote-enrich] 补回被引用者信息');
        }
      }
    } catch (err) {
      ctx.log?.debug?.('[quote-enrich] 失败: ' + (err && err.message));
    }
    await next();
  };
}

// 每个连接共享容量上限。每次调用绑定独立读写视图，异步交错也不会借用另一个群的索引。
export function createQuoteResolver(api, quoteImages, onReportComparison, context) {
  const entries = createRefStore();
  return async function resolveQuote(ctx, next) {
    const msg = ctx.message;
    const peer = msg.kind === 'group' ? msg.groupOpenid : msg.kind === 'c2c' ? msg.senderId : null;
    const scoped = key => JSON.stringify([msg.kind, peer, ctx.state.groupScope, key]);
    const compare = beginNodeComparison(msg, context);
    // SDK 可能与 raw 共用附件数组。只在本条业务视图排除明确重复的封面和图标。
    const ark = pickArkData(msg);
    if (ark && Array.isArray(msg.attachments)) {
      const artwork = cardArtwork(ark);
      msg.attachments = msg.attachments.filter(file => !artwork.matches(file?.url));
    }
    const selected = selectQuote(msg);
    // SDK 先写本条再读引用。固定本次读取的旧条目，避免异步交错时检查和回填不是同一作者。
    const key = selected.index ?? selected.scene ?? selected.sdk;
    const canCache = peer && ctx.state.groupScope !== null;
    const cached = canCache && key ? entries.get(scoped(key)) : undefined;
    const store = {
      get: index => index === key ? cached : undefined,
      set: (index, entry) => { if (canCache) entries.set(scoped(index), entry); },
    };
    // 另一位作者的图可以由本次事件明确提供，但不能拿本人的同索引旧图补位。
    const authorId = selected.authorId || cached?.senderId;
    if (authorId && authorId !== msg.senderId) msg.quoteOtherAuthor = true;
    if (authorId && authorId === msg.senderId) msg.quoteOwnAuthor = true;
    const conflict = selected.authorId && cached?.senderId && selected.authorId !== cached.senderId;
    const restriction = conflict ? 'author-conflict' : selected.conflict ? selected.reason : cached?.mediaRestriction;
    const { node, path, index } = restriction ? {} : selected;
    if (index && onReportComparison) compareReportImages(node?.content, onReportComparison);
    if (restriction) {
      msg.quoteConflict = true;
      delete ctx.state.quote;
      // 卡片只留展示文字，无引用键、媒体或按钮操作权。
      if (restriction === 'preview') {
        const text = selected.card ? renderMessageCard({ raw: selected.card, msgType: 3 }).join('\n') : cached?.content;
        if (text) ctx.state.quote = { source: 'preview', text: redactMediaText(text) };
      }
    }
    msg.refMsgIdx = index;
    // 仅给 SDK 一份投影，不动 raw 或 msgElements。非首节点沿用补图路径的 QQ 地址限制。
    let element;
    if (node) {
      const later = path && (path[0] !== 0 || path[1] !== 0);
      const files = Array.isArray(node.attachments) ? node.attachments : [];
      element = {
        content: typeof node.content === 'string' ? node.content : '',
        attachments: files.filter(a => typeof a?.content_type === 'string' &&
          (!later || !a.url || qqImageUrl(a.url))),
      };
    }
    const resolve = api.quoteRef({
      store, preferMsgElements: true,
      enrichEntry(entry, context) {
        try {
          const card = renderMessageCard(context?.message);
          if (card.length) return { ...entry, content: card.join('\n'), mediaRestriction: 'preview' };
          if (mediaRestriction(context?.message?.raw ?? context?.message) === 'forward') {
            return { ...entry, mediaRestriction: 'forward' };
          }
        } catch { /* 卡片解析失败仍保留普通正文 */ }
        return entry;
      },
    });
    const projection = {
      message: { ...msg, msgElements: element ? [element] : [] },
      state: ctx.state, log: ctx.log ?? {},
    };
    const enrich = createQuoteEnricher(store, quoteImages, msg);
    await resolve(projection, () => enrich(projection, () => {
      // SDK 1.1.0 的 parseAttachments 不传 size。仅为原投影中同位置、同地址的原生附件补回上限依据。
      const quote = ctx.state.quote;
      // 精确命中节点的作者仅用于展示和排除矛盾。不能伪造 SDK 缓存条目或发件回执。
      if (path && selected.authorId && quote?.refKey === index) quote.nodeAuthorId = selected.authorId;
      if (quote?.source === 'msg_elements' && !quote.imageSource && element?.attachments.length) {
        for (const [i, file] of (quote.attachments ?? []).entries()) {
          const raw = element.attachments[i];
          if (raw?.size != null && raw.url === file.url && raw.content_type === file.contentType) file.size = raw.size;
        }
      }
      const display = compare?.(quote, restriction || selected.reason);
      if (display && !restriction) quote.nodeDisplayText = display;
      if (peer && index && !restriction && quote?.refKey === index) {
        context?.restoreGeneratedQuote?.(msg.kind + ':' + peer, msg, quote);
      }
      return next();
    }));
  };
}

export default createRefStore;
