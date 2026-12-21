import { lstatSync } from 'node:fs';
import { mediaRestriction } from './quote-selection.js';
import { cachedQuoteOrigin } from './quote-images.js';
import { hasImageSource, IMAGE_LIMIT } from '../core/imagegen.js';

// 默认保留 5 分钟；可由配置档 vision.recentWindowMinutes 调整（0 关闭，不随回看续期）。
const lifetime = 5 * 60_000;
const maxFiles = 4;
const windowMsOf = scope => Number.isFinite(scope?.recentWindowMs) ? Math.max(0, scope.recentWindowMs) : lifetime;
const isPeerScope = scope => scope?.recentScope === 'peer';
// 仅筛选候选类别。原图号、是否需要查看及歧义由对话模型判断。
const refersQuote = /(?:上一?条|刚才|刚刚|之前|上次|刚).{0,8}引用|引用.{0,10}(?:图|张|幅|照片)/u;
const refersGenerated = /(?:刚才|刚刚|刚|上次|之前|方才|上一轮)(?:你)?(?:(?:画|生成|出图|做)(?:好|出来|完)?的|出(?:的|来)的?图|(?:的|那张)?成品)/u;
const hasId = (row, id) => !!id && (row.index === id || row.alias === id);
const matches = (row, id) => hasId(row, id) && !row.conflicts?.has(id);
const refersBack = /(?:刚才|刚刚|之前|前面|上次|最近|方才|上面|刚发|发过|发的).{0,12}(?:图|张|幅|照片|表情包|头像)|上(?:一|两|二|三|四)?张|前(?:一|两|二|三|四)张|(?:previous|last|earlier) (?:image|picture|photo)/iu;

export function createRecentImages(now = Date.now, peerOf = key => key) {
  const owners = new Map();
  const generatedQuotes = new WeakMap();
  function lookup(key, agent, profile) {
    const entry = owners.get(key);
    if (!entry) return [];
    if (entry.agent.deref() !== agent || entry.profile !== profile) {
      owners.delete(key);
      return [];
    }
    const at = now();
    entry.rows = entry.rows.filter(row => row.expires > at);
    if (!entry.rows.length) owners.delete(key);
    return entry.rows;
  }
  // 只检查实际选中的近期文件。缺图永久退为空位，不让同路径的新文件恢复旧授权。
  // DSH 附件已有独立 ref。真正读取本地文件时 fileReference 仍须校验目录和摘要。
  function stamp(path) {
    try {
      const info = lstatSync(path, { bigint: true });
      if (info.isFile() && info.nlink === 1n && info.size > 0n && info.size <= IMAGE_LIMIT) {
        return [info.dev, info.ino, info.size, info.ctimeNs].join(':');
      }
    } catch { /* 已清理或不可访问 */ }
  }
  function saveFiles(row, files) {
    row.files = files.slice(0, maxFiles).map(f => ({ ...f }));
    row.stamps = row.files.map(file => file.path && stamp(file.path));
  }
  function available(row, index) {
    const file = row.files[index];
    if (!file.path || file.ref) return file;
    if (row.stamps[index] && row.stamps[index] === stamp(file.path)) return file;
    row.files[index] = { source: file.source };
    return row.files[index];
  }
  function select(key, rows, quote, previous = false, { allowQuotedInRecent = false } = {}) {
    // 排队和模型调用不会续期。读图时还要核对原文件仍属于这条记录。
    function selected(row, index) {
      const file = available(row, index);
      return { ...file, recent: true, viewOnly: !row.edit, editOnly: !row.view, available(purpose) {
        if (purpose && !row[purpose]) return false;
        const owner = owners.get(key);
        if (!owner?.rows.includes(row)) return false;
        if (now() >= row.expires) {
          owner.rows = owner.rows.filter(item => item !== row);
          return false;
        }
        return (!row.origin || row.origin.valid()) && available(row, index) === file;
      } };
    }
    // 曾成功引用过的图只能按原索引恢复，不当作本人直接发送的图。
    if (quote || previous) {
      const hit = rows.find(row => previous ? row.lastQuote : matches(row, quote));
      if (hit && (!hit.origin || hit.origin.valid())) {
        // 只保留前四份本地文件，后面的位置仍需显示为不可用，不能丢掉原图号。
        return Array.from({ length: hit.count }, (_, i) => ({
          ...(i < hit.files.length ? selected(hit, i) : { source: '引用' }),
          recent: true, label: (previous ? '上次本人引用第' : '引用第') + (i + 1) + '张（近期恢复）',
        }));
      }
      if (!allowQuotedInRecent) return [];
      // 引用文字追问仍可回看普通群图，但不可拿别的成品顶替指定的回执。
      if (quote) rows = rows.filter(row => !row.generated);
    }
    if (allowQuotedInRecent) {
      let directIdx = 0;
      return rows.filter(row => !row.origin || row.origin.valid()).flatMap(row => {
        if (row.quoted) {
          return Array.from({ length: row.count }, (_, j) => ({
            ...(j < row.files.length ? selected(row, j) : { source: '引用' }),
            recent: true, label: '近期引用图片 · 第' + (j + 1) + '张',
          }));
        }
        directIdx++;
        const n = directIdx;
        return row.files.map((f, j) => ({
          ...selected(row, j), label: f?.source === '生成' && f.label ? f.label : '最近第' + n + '条图片消息 · 第' + (j + 1) + '张',
        }));
      }).slice(0, 8);
    }
    return rows.filter(row => !row.quoted).flatMap((row, i) => row.files.map((f, j) => ({
      ...selected(row, j), label: f?.source === '生成' && f.label ? f.label : '最近第' + (i + 1) + '条图片消息 · 第' + (j + 1) + '张',
    }))).slice(0, 8);
  }
  function remember(key, agent, profile, files, index, quoted, receivedAt, origin, scope = { edit: true }, alias) {
    const winMs = windowMsOf(scope);
    if (winMs <= 0) return;
    if (!files.length || (quoted && (!index || !files.some(hasImageSource)))) return;
    if (origin && !origin.valid()) return;
    // 同一索引也可能在新会话中重新出现。旧地址已失效时，允许新的原事件建立自己的记录。
    const rows = lookup(key, agent, profile).filter(row =>
      row.index !== index || !row.origin || row.origin === origin || row.origin.valid());
    const generated = files[0].source === '生成';
    const prior = !generated && rows.find(row => hasId(row, index));
    if (prior) {
      // 只有同一份未过期的原事件地址能修复已丢失的本地副本，不续期、不覆盖其它来源。
      if (origin && prior.origin === origin && prior.count === files.length && !prior.files.some(f => f.ref)) {
        for (let i = 0; i < prior.files.length; i++) {
          // 本轮本条直附可能与引用同图，不能让下载去重改写之前有效的绑定。
          if (hasImageSource(available(prior, i)) || !hasImageSource(files[i])) continue;
          prior.files[i] = { ...files[i] };
          prior.stamps[i] = files[i].path && stamp(files[i].path);
        }
      }
      return;
    }
    const expires = origin?.expires ?? receivedAt + winMs;
    if (expires <= now()) return;
    // 保留下载失败的空位。澄清后才采用的图片仍按收到时间排序和过期。
    const row = { index, alias, generated, quoted, receivedAt, expires, origin, shared: isPeerScope(scope),
      edit: scope.edit, view: scope.view, epoch: scope.epoch, revision: scope.revision,
      count: origin ? files.length : Math.min(files.length, maxFiles) };
    // 两次送达若使用相同索引，永久停用冲突键，其余唯一回执仍可定位各自成品。
    if (generated) for (const id of [index, alias]) {
      for (const other of rows) if (hasId(other, id)) {
        (other.conflicts ??= new Set()).add(id);
        (row.conflicts ??= new Set()).add(id);
      }
    }
    saveFiles(row, files);
    const ordered = [row, ...rows].sort((a, b) => b.expires - a.expires).slice(0, 4);
    owners.delete(key);
    owners.set(key, { peer: peerOf(key), agent: new WeakRef(agent), profile, rows: ordered });
    if (owners.size > 128) owners.delete(owners.keys().next().value);
  }
  return {
    // 只接受本次解析的单图回执。命中后仍在候选阶段复核原记录，不把 ref 写入 QQ 事件。
    matchGenerated(key, agent, profile, message, quote) {
      if (!quote?.refKey || message.refMsgIdx !== quote.refKey || message.quoteConflict ||
          mediaRestriction(message.raw ?? message) || cachedQuoteOrigin(message)) return false;
      const row = lookup(key, agent, profile).find(item => item.generated && matches(item, quote.refKey));
      if (!row) return false;
      const files = quote.attachments ?? [];
      if ((quote.entry?.senderId && !quote.entry.isBot) || message.quoteOwnAuthor ||
          !Array.isArray(files) || files.length > 1 || (files.length && !/^image(?:\/|$)/i.test(files[0]?.contentType))) {
        generatedQuotes.set(message, null);
        return false;
      }
      generatedQuotes.set(message, row);
      return true;
    },
    quoteCache(key, agent, profile, index, origin, purpose = 'edit') {
      const rows = lookup(key, agent, profile);
      const row = rows.find(item => matches(item, index));
      if (origin && row?.generated) return;
      if (!row?.[purpose] || (row.origin && !row.origin.valid())) return;
      if (purpose === 'view' && row.origin !== origin) return;
      const files = row.files.map((_, i) => ({ ...available(row, i) }));
      // 其它来源和改稿的 DSH 附件只能按旧规则整体取用，不能拼入原事件。
      if (!origin || row.origin !== origin || files.some(f => f.ref)) return { hit: files.some(hasImageSource) };
      return { hit: files.every(hasImageSource), files };
    },
    candidates(key, agent, profile, message, files, text, scope) {
      if (windowMsOf(scope) <= 0) return files;
      const peerShared = isPeerScope(scope);
      const rows = lookup(key, agent, profile);
      const current = files.filter(f => f.source === '本条');
      const quoted = files.filter(f => f.source === '引用');
      const quote = message.refMsgIdx;
      const restricted = !!mediaRestriction(message.raw ?? message);
      const generated = quote && rows.find(row => row.generated && matches(row, quote));
      if (generatedQuotes.has(message) && (!generated || generatedQuotes.get(message) !== generated)) return files;
      if (quote && rows.some(row => row.conflicts?.has(quote))) return files;
      if (generated && !restricted && !message.quoteConflict && !cachedQuoteOrigin(message) &&
          (!message.quoteOtherAuthor || peerShared || generatedQuotes.get(message) === generated) &&
          (!quoted.length || (quoted.length === 1 && !hasImageSource(quoted[0])))) {
        const [recovered] = select(key, [generated], quote);
        for (const row of rows) row.lastQuote = row === generated;
        remember(key, agent, profile, current, message.msgIdx || message.messageId, false, now(), undefined, scope);
        return quoted.length ? files.map(f => f === quoted[0] ? recovered : f) : files.concat(recovered);
      }
      const wantsGenerated = !quote && refersGenerated.test(text);
      const wantsRecent = refersQuote.test(text) || refersBack.test(text) || wantsGenerated;
      const previous = !quote && refersQuote.test(text);
      const allowLookup = !restricted && !generated && !message.quoteConflict && !quoted.length &&
        (peerShared || !message.quoteOtherAuthor) && (quote || wantsRecent);
      const more = allowLookup
        ? select(key, wantsGenerated ? rows.filter(row => row.generated) : rows, quote, previous,
          { allowQuotedInRecent: peerShared && wantsRecent }) : [];
      if (quote || message.quoteConflict || (!peerShared && message.quoteOtherAuthor) || quoted.length) {
        for (const row of rows) row.lastQuote = false;
      }
      const receivedAt = now();
      // 仅本人模式下他人引用图不入缓存；同会话所有人模式下允许同群短期回看，仍拒绝冲突引用。
      if (!message.quoteConflict && (peerShared || !message.quoteOtherAuthor)) {
        const origin = cachedQuoteOrigin(message);
        remember(key, agent, profile, quoted, quote, true, receivedAt, origin, scope);
        // 未知作者只允许原索引恢复（同会话所有人模式允许回看本群近期引用图）。同索引已有不同图片时不得指回旧图。
        if (quote && (peerShared || message.quoteOwnAuthor || origin)) {
          const row = lookup(key, agent, profile).find(item => matches(item, quote));
          if (row && (!quoted.length || (row.count === quoted.length && row.files.every((f, i) =>
            f.path === quoted[i].path || (f.sha256 && f.sha256 === quoted[i].sha256))))) row.lastQuote = true;
        }
      }
      if (!restricted) {
        remember(key, agent, profile, current, message.msgIdx || message.messageId, false, receivedAt, undefined, scope);
      }
      return files.concat(more);
    },
    rememberReplacement(key, job, input, { ref, url, gifFrame }) {
      if (!input?.index) return;
      remember(key, job.agent, job.profileId, [{ source: input.source, ref, url, gifFrame }],
        input.index, input.source === '引用', input.receivedAt, input.origin, { edit: true, epoch: job.epoch, revision: job.policyRevision });
    },
    /** 将刚生成并发出的成品图登记进近期图池，便于后续按“刚才画的图”回看或二改。 */
    rememberGenerated(key, job, ref, scope = {}, message, ordinal = 1) {
      if (!ref || !job?.agent || !job?.profileId) return;
      const [index, alias] = [message?.ext_info?.ref_idx, message?.id].filter(id => typeof id === 'string' && id.trim());
      const label = job.prompts?.length > 1 ? '刚生成的图 · 批次第' + ordinal + '张' : '刚生成的图';
      const task = job.task && { taskId:job.task.taskId, taskVersion:job.task.version, ordinal };
      remember(key, job.agent, job.profileId, [{ source: '生成', label, ref, ...task }],
        index, false, now(), undefined, {
          edit: scope.edit !== false,
          view: scope.view !== false,
          epoch: job.epoch,
          revision: scope.revision,
          recentScope: scope.recentScope || 'self',
          recentWindowMs: scope.recentWindowMs,
        }, alias);
    },
    forRevision(key, job, quote) {
      // 已进入改稿流程时不按关键词筛选，交给模型按用户原话判断是否需要近期图。
      return select(key, lookup(key, job.agent, job.profileId).filter(row => row.edit), quote);
    },
    // 换档和会话轮换影响同一会话内的所有发言人。撤权时不传保留范围。
    invalidate(peer, agent, profile, scope) {
      for (const [key, entry] of owners) {
        if (entry.peer !== peer) continue;
        if (!agent || entry.agent.deref() !== agent || entry.profile !== profile) {
          owners.delete(key);
        } else if (scope) {
          const winMs = windowMsOf(scope);
          const peerShared = isPeerScope(scope);
          const at = now();
          entry.rows = entry.rows.filter(row => {
            if (winMs <= 0) return false;
            if (scope.epoch !== row.epoch || scope.revision !== row.revision) return false;
            if (!peerShared && row.shared) return false;
            if (row.receivedAt != null && !row.origin) {
              const tightened = Math.min(row.expires, row.receivedAt + winMs);
              row.expires = tightened;
              if (tightened <= at) return false;
            }
            if (!scope.edit) row.edit = false;
            if (!scope.view) row.view = false;
            return row.edit || row.view;
          });
          if (!entry.rows.length) owners.delete(key);
        }
      }
    },
    clear() { owners.clear(); },
  };
}
