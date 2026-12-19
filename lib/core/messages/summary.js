import { redactMediaText } from '../text/media.js';
import { promptText } from '../text/prompt.js';

/**
 * 剥离单条消息 content 中嵌套的 `[Chat history begins]...[Chat history ends]\n[Current message]\n` 包装块。
 * 保留 `[Current message]` 后的本条正文；若剥离后为空则回退原文本，避免抹空历史缓冲消息。
 */
export function stripNestedHistoryWrapper(content) {
  const raw = typeof content === 'string' ? content : String(content ?? '');
  if (!raw.includes('[Chat history begins]')) return raw;
  const cleaned = raw
    .replace(/\[Chat history begins\][\s\S]*?\[Chat history ends\]\s*(?:\[Current message\]\s*)?/g, '')
    .trim();
  return cleaned !== '' ? cleaned : raw;
}

// 保留制表和换行，先清除可能拆开引用标记或媒体地址的不可见字符。
export function stripControls(value) {
  return String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// 只处理 Buddy 的展示文本。历史位置不是下载凭据，也不能生成本轮编号。
const mediaLabels = { Image: '图片', Video: '视频', File: '文件', Voice: '语音' };
export function archiveText(value, senderId) {
  let text = redactMediaText(stripNestedHistoryWrapper(stripControls(value))).replace(/\r\n?/g, '\n');
  text = text.replace(/^\[群聊节奏采样\][^\n]*\n+/u, '')
    .replace(/^\[引用附件\]\n/gm, '')
    .replace(/^[ \t]*- (Image|Video|File|Voice):[^\n]*/gm, (line, kind) =>
      kind === 'Voice' ? line.replace(/^\s*- Voice:/, '[引用语音]') : '[引用' + mediaLabels[kind] + ']')
    .replace(/^(\[(?:图片|视频|文件)\])\n(?:Image|Video|File):[^\n]*/gm, '$1')
    .replace(/^(Image|Video|File):[ \t]*(?:\/|[A-Za-z]:[\\/]|https?:\/\/)[^\n]*/gm, (_, kind) => '[' + mediaLabels[kind] + ']');
  // 旧群聊流水在引用块后也可能保留本条发言人标签。只剥与该行已知身份一致的标签。
  if (senderId) text = text.replace(/^\[[^\n\]]{0,80} \(([^)\n]+)\)\] /gm, (tag, id) => id === senderId ? '' : tag);
  return text.trim();
}

const flat = value => value.replace(/\s+/g, ' ').trim();
const clipped = (text, limit) => text.length <= limit ? text : promptText(text, limit - 1) + '…';
const imagePosition = /\[本条第[1-9]\d*张\]/g;

// 同时识别当前和旧版流水的引用形式。缺失结束标记时宁可放弃引文，也不把残段当作本人发言。
function parts(row) {
  const text = archiveText(row.content, row.senderId);
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length && (!lines[i] || /^\[(?:引用)?(?:图片|视频|文件|语音)\]$|^\[引用语音\] /.test(lines[i]))) i++;
  const media = lines.slice(0, i).filter(Boolean).join('');
  const head = lines[i] ?? '';
  let quote = '';
  if (head === '[Quoted message begins]' || /^\[引用 .+ (?:的消息|说的话)\]$/.test(head)) {
    const old = head === '[Quoted message begins]';
    const end = lines.lastIndexOf(old ? '[Quoted message ends]' : '[引用结束]');
    quote = lines.slice(i, end > i ? end : undefined).join(' ');
    i = end > i ? end + 1 : lines.length;
    if (old && lines[i] === '[Current message]') i++;
  } else if (/^\[引用 .+ (?:的消息|说的话)\] /.test(head)) {
    quote = head;
    i++;
  } else if (head.startsWith('[引用 ')) {
    // 旧昵称中可能含换行，无法可靠识别边界。
    quote = lines.slice(i).join(' ');
    i = lines.length;
  }
  const body = lines.slice(i).join('\n').trim();
  return { media, quote, body };
}

// 历史检索、日报使用相同预算规则。普通原话保留原裁剪行为，长引用给本条留空间。
export function messageSummary(row, limit) {
  return summaryParts(row, limit).text;
}

// 每行共用一个显示预算。只把预算内的发言人原话收作证据，不能从卡片和引用里拼句子。
export function summaryParts(row, limit) {
  const { media, quote, body } = parts(row);
  const context = [media && clipped(media, 48), quote && clipped(flat(quote), 88)].filter(Boolean);
  if (quote && body) context.push('[本条]');
  let text = promptText(context.join(' '), limit);
  const words = [];
  let forwarded = false;
  for (const raw of body.split('\n')) {
    const line = flat(raw);
    if (!line) continue;
    const left = limit - text.length - Number(!!text);
    if (left <= 0) break;
    let visible = promptText(line, left);
    // 展示预算如果落在图号中间，整段图号都舍弃，避免半截标记被当成原话。
    if (visible.length < line.length) {
      for (const match of line.matchAll(imagePosition)) {
        if (match.index < visible.length && match.index + match[0].length > visible.length) {
          visible = visible.slice(0, match.index);
          break;
        }
      }
      if (!visible) break;
    }
    text += (text ? ' ' : '') + visible;
    if (/^\[(?:转发内容开始\]|引用 |Quoted message begins\]|Chat history begins\])/.test(line)) forwarded = true;
    if (!forwarded && !/^\[(?:卡片|附件|引用|图片|视频|文件)/.test(line)) {
      const voice = line.match(/^\[语音(?: [^\]]+)?\]\s*/);
      const own = voice ? visible.slice(voice[0].length) : visible;
      if (own && !(voice && line.slice(voice[0].length) === '语音尚未转写')) words.push(own);
    }
    if (visible.length < line.length) break;
  }
  // 核验会忽略空白。保留分段，防止把图片两侧的文字拼成一句引文。
  const segments = words.join(' ').split(imagePosition).map(s => s.trim()).filter(Boolean);
  return { text, words: segments.join(' '), segments };
}

export function speakerWords(row) {
  return summaryParts(row, Infinity).words;
}

export function speakerSegments(row) {
  return summaryParts(row, Infinity).segments;
}
