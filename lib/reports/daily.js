/**
 * reports/daily —— 群日报：取数 → 统计 → 抽样 → LLM 抽取 → 校验 → 落库 → 文本。
 *
 * 设计原则：
 *   - 数字只来自确定性统计（模型不许自己写数字）；
 *   - 引号只来自原文（生成后逐条回查 flow_messages，对不上就丢）；
 *   - 同一 (bot, peer, day) 只生成一次，重复调用走已有结果（force 可重跑）；
 *   - payload 是稳定契约（version/meta/report/stats），后续卡片模板只读它，不再改库。
 */
import { summaryParts, speakerSegments, speakerWords, stripControls } from '../core/messages/summary.js';
import { redactMediaText } from '../core/text/media.js';
import { normalizeRoute } from '../core/model-route.js';
import { readUsage, usageRoute } from '../core/model-usage.js';
import { promptText } from '../core/text/prompt.js';
import { createHash } from 'node:crypto';

import { normalizeVisual, visualCatalogText } from './visuals.js';
import {
  localDay as zoneLocalDay, dayBounds as zoneDayBounds, formatHM, hourOf,
} from './timezone.js';

/** 单次注入 transcript 的字符上限（控制 token）。 */
export const MAX_TRANSCRIPT_CHARS = 14000;
/** 默认抽样条数上限。 */
export const DEFAULT_MAX_MESSAGES = 300;
/** 默认低于多少条就不生成（避免空群报告）。 */
export const DEFAULT_MIN_MESSAGES = 20;
/** 单条消息进 transcript 的正文上限。 */
const MAX_LINE_CHARS = 220;

/** 时区内的日期 YYYY-MM-DD（timezone 为空时跟随进程本地时区）。 */
export function localDay(date = new Date()) {
  return zoneLocalDay(date);
}

/** 时区内某天的 [start, end) 毫秒区间；day 非法时回退今天。 */
export function dayBounds(day) {
  return zoneDayBounds(day);
}

function clean(text, max = MAX_LINE_CHARS) {
  const value = redactMediaText(stripControls(text)).replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value.toWellFormed();
  return promptText(value, max) + '…';
}

function displayName(row) {
  const name = String(row && row.senderName ? row.senderName : '').trim();
  return clean(name || String(row?.senderId || '').slice(0, 8), 40);
}

/** 是否值得进分析（去掉命令、纯标点/空白、超短寒暄）。 */
function worthAnalyzing(row) {
  const text = stripControls(row?.content).trim();
  if (text === '') return false;
  if (text.startsWith('/') || speakerWords(row).startsWith('/')) return false;
  const meaningful = text.replace(/[\s\p{P}\p{S}\p{Emoji_Presentation}]/gu, '');
  return meaningful.length >= 1;
}

/** 确定性统计：总数 / 发言人数 / Top 发言人 / 小时分布。 */
export function buildStats(messages = []) {
  const rows = messages?.[Symbol.iterator] ? messages : [];
  let total = 0;
  const speakers = new Map();
  const hours = new Array(24).fill(0);
  let firstAt = 0;
  let lastAt = 0;
  for (const row of rows) {
    total++;
    const name = displayName(row);
    const key = String(row.senderId || name);
    if (!speakers.has(key)) speakers.set(key, { name, count: 0 });
    const item = speakers.get(key);
    item.count += 1;
    const at = Number(row.createdAt) || 0;
    if (at > 0) {
      const hour = hourOf(at);
      if (hour >= 0 && hour < 24) hours[hour] += 1;
      if (firstAt === 0 || at < firstAt) firstAt = at;
      if (at > lastAt) lastAt = at;
    }
  }
  const topSpeakers = [...speakers.values()].sort((a, b) => b.count - a.count).slice(0, 10);
  return { total, speakers: speakers.size, topSpeakers, hours, firstAt, lastAt };
}

// 两次抽样都保留首尾，只有一个名额时沿用首条。
function evenlySpaced(rows, limit) {
  if (rows.length <= limit) return rows;
  if (limit <= 1) return rows.slice(0, limit);
  return Array.from({ length: limit }, (_, i) => rows[Math.round(i * (rows.length - 1) / (limit - 1))]);
}

export function selectSample(messages = [], max = DEFAULT_MAX_MESSAGES) {
  const limit = Math.max(1, Math.floor(Number(max)) || DEFAULT_MAX_MESSAGES);
  return evenlySpaced((Array.isArray(messages) ? messages : []).filter(worthAnalyzing), limit);
}

function transcriptEntry(row) {
  const at = Number(row.createdAt) || 0;
  const hhmm = at > 0 ? formatHM(new Date(at)) : '';
  const { text, segments } = summaryParts(row, MAX_LINE_CHARS);
  const senderName = displayName(row);
  const evidence = segments.map(content => ({ senderName: row.senderName, senderId: row.senderId, content }));
  return { line: '[' + hhmm + ' ' + senderName + '] ' + text, evidence };
}

export function buildTranscript(sample = [], maxChars = MAX_TRANSCRIPT_CHARS) {
  return transcriptSample((Array.isArray(sample) ? sample : []).map(transcriptEntry), maxChars).text;
}

function transcriptSample(entries, maxChars = MAX_TRANSCRIPT_CHARS) {
  let selected = entries;
  while (selected.length) {
    const chars = selected.reduce((sum, row) => sum + row.line.length + 1, -1);
    if (chars <= maxChars) break;
    const limit = Math.max(0, Math.min(selected.length - 1, Math.floor(selected.length * maxChars / chars)));
    selected = evenlySpaced(entries, limit);
  }
  return { text: selected.map(row => row.line).join('\n'), evidence: selected.map(row => row.evidence) };
}

// 同一遍流水统计全部发言，只保留候选行的限长摘要，正文和引文证据始终一起抽取。
function dailyMaterial(flow, range, maxMessages) {
  const entries = [];
  function* rows() {
    const source = flow.iterateRange?.(range) ?? flow.list({ ...range, limit: 5000 }) ?? [];
    for (const row of source) {
      if (worthAnalyzing(row)) entries.push(transcriptEntry(row));
      yield row;
    }
  }
  const stats = buildStats(rows());
  return { stats, ...transcriptSample(evenlySpaced(entries, Math.max(1, Math.floor(maxMessages)))) };
}

/**
 * 构造提示词（JSON only）。
 * visualConfig 来自当前卡片模板的 meta.json；模板没声明插画槽时不提 visual。
 */
export function buildPrompt({ day, transcript, stats, visualConfig = null } = {}) {
  const top = (stats && stats.topSpeakers ? stats.topSpeakers : []).slice(0, 8)
    .map((item) => item.name + ' ' + item.count + ' 条').join('、');
  const moods = visualConfig && Array.isArray(visualConfig.moods) ? visualConfig.moods : [];
  const moodHint = moods.map((mood) => mood.id + (mood.label ? ' ' + mood.label : '')).join(' / ');
  const visualExample = visualConfig
    ? ',"visual":{"mood":"' + (visualConfig.defaultMood || (moods[0] ? moods[0].id : '') || '') + '"}'
    : '';
  const visualLines = visualConfig
    ? [
      'visual 可选：按当天氛围挑卡片插画' + (moodHint ? '；mood 可选 ' + moodHint : '')
        + '，' + visualConfig.slots.join('/') + ' 可再单独点名覆盖，不填就按高峰时段自动选。',
      '可选插画：' + visualCatalogText(visualConfig) + '。',
    ]
    : [];
  return [
    '你要为 QQ 群写一份「当日群聊日报」。只根据下面提供的群聊记录写，不得编造。',
    '',
    '硬规则：',
    '1) 所有数字/时间/人名只能来自材料；不要自己统计或推算。',
    '2) quotes 里的 text 必须是材料里出现过的原话（逐字，可截断后半句），对不上会被系统丢弃。',
    '引文只能用对应发言人的本条原话。引用、转发记录、卡片和附件标记仅作背景，不能据此推断图片内容。',
    '3) 没把握的名字写“有人”，不要猜身份。',
    '4) 只输出 JSON，不要 Markdown 代码围栏，不要解释。',
    '',
    '日期：' + day,
    '统计（系统算好的，可直接引用）：共 ' + (stats ? stats.total : 0) + ' 条，'
      + (stats ? stats.speakers : 0) + ' 人发言' + (top ? '；发言最多：' + top : '') + '。',
    '',
    '输出格式：',
    '{"title":"不超过 16 字","lead":"一句话总结（不超过 60 字，不写数字）",'
      + '"topics":[{"title":"话题标题","summary":"一到两句说明","quotes":[{"name":"发言人","text":"原话"}]}],'
      + '"quotes":[{"name":"发言人","text":"原话","why":"一句为什么好玩/重要"}]'
      + visualExample + '}',
    'topics 2-4 个；每个话题 quotes 最多 2 条；quotes 单独再给 2-4 条（可与话题重复）。',
    ...visualLines,
    '',
    '【群聊记录开始】',
    transcript,
    '【群聊记录结束】',
  ].join('\n');
}

// 供应商和模型整对选择。两者都未配置时由旁路服务解析宿主默认值。
export function routeOf(settings, task) {
  return normalizeRoute(settings?.taskModels?.[task]) || normalizeRoute(settings?.model);
}

/** 日报生成的 token 预算：推理模型会把预算全花在思考上（实测 1600 全进 reasoning_tokens、正文为空），
 *  无正文或生成被截断且结果不可用时，可加大预算重试一次。 */
export const REPORT_MAX_TOKENS = 4096;
export const REPORT_MAX_TOKENS_RETRY = 8192;
/** 没有正文时可以重试，网络和鉴权错误直接返回。 */
const NO_TEXT_RE = /未返回文本|no text|empty response/i;

/** 预算配置 → 合法 token 数：非法/缺省用 fallback，并夹在 [min, max]。 */
function clampTokens(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  const base = Number.isFinite(n) && n > 0 ? n : fallback;
  return Math.min(max, Math.max(min, base));
}

const truncated = new Set(['max-tokens', 'max_tokens', 'length']);
const knownStops = new Set([...truncated, 'stop', 'end-turn', 'content-filter', 'refusal', 'error', 'tool-calls']);

// 每次按同一份可见证据校验。只有不可用的截断结果才消耗额外预算。
async function generateReport(oneShot, { botId, prompt, route, logger, day, budgets, evidence, visualConfig, effort, isCurrent }) {
  for (const [i, maxTokens] of budgets.entries()) {
    if (!isCurrent()) return { ok:false,reason:'plan-changed' };
    const output = await oneShot.generate({
      prompt, maxTokens, ...(effort ? { reasoningEffort: effort } : {}), timeoutMs: 120000,
      botId, plugin: 'dsh-qqbot-buddy:daily-report', ...route,
    });
    if (output?.reasoningEffortFallback) effort = '';
    const attempts = i + 1;
    const next = budgets[attempts];
    if (!output?.ok) {
      if (!next || !NO_TEXT_RE.test(String(output?.error || ''))) {
        return { ok: false, error: output?.error, attempts };
      }
      logger?.warn?.('群日报 ' + day + ' 模型没有正文，预算由 ' + maxTokens + ' 提到 ' + next + ' 重试');
      continue;
    }
    const parsed = extractJson(output.text);
    // 抽样和统计按消息计，核验引文才展开每条消息里的连续原话。
    const report = sanitizeReport(parsed, evidence.flat(), { visualConfig });
    if (report) return { ok: true, report, attempts };
    const parseStage = parsed ? 'sanitize-empty' : 'extract-json';
    if (next && truncated.has(output.stopReason)) {
      logger?.warn?.('群日报 ' + day + ' 输出截断（' + parseStage + '），预算由 ' + maxTokens + ' 提到 ' + next + ' 重试');
      continue;
    }
    // 模型返回的文本、结束原因和用量对象均不可信，只保留可预期的诊断字段。
    const diagnostics = {
      route: usageRoute(route), tokenBudget: maxTokens, attempts, retriedBudget: attempts > 1,
      stopReason: knownStops.has(output.stopReason) ? output.stopReason : 'unknown',
      usage: readUsage(output.usage), parseStage,
      outputChars: typeof output.text === 'string' ? output.text.length : 0,
    };
    return { ok: true, report: null, diagnostics };
  }
}

/** 从模型输出里抠出第一个 JSON 对象（容忍代码围栏/前后废话）。 */
export function extractJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(raw.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

/** 归一化文本用于逐字比对（去空白）。 */
function normalizeQuote(text) {
  return String(text || '').replace(/\s+/g, '').trim();
}

/**
 * 校验并清洗模型输出：
 *   - quotes 必须能在材料里逐字找到，否则丢弃；
 *   - 字段类型/长度兜底；
 *   - 一个字符都不剩时返回 null（视为失败）。
 */
export function sanitizeReport(parsed, messages = [], { visualConfig = null } = {}) {
  if (!parsed || typeof parsed !== 'object') return null;
  const corpus = (Array.isArray(messages) ? messages : []).map(row => ({
    name: displayName(row), segments: speakerSegments(row).map(normalizeQuote),
  }));
  const cleanQuote = (item, withWhy = false) => {
    if (!item || typeof item !== 'object') return null;
    const text = clean(item.text, 160);
    const name = clean(item.name, 40) || '有人';
    const needle = normalizeQuote(text);
    if (needle.length < 2 || text.includes('[已隐藏]') || !corpus.some(row =>
      (name === '有人' || name === row.name) && row.segments.some(body => body.includes(needle)))) return null;
    const out = { name, text };
    if (withWhy) {
      const why = clean(item.why, 120);
      if (why) out.why = why;
    }
    return out;
  };
  const topics = (Array.isArray(parsed.topics) ? parsed.topics : [])
    .slice(0, 5)
    .map((topic) => {
      if (!topic || typeof topic !== 'object') return null;
      const title = clean(topic.title, 60);
      const summary = clean(topic.summary, 300);
      if (!title && !summary) return null;
      const quotes = (Array.isArray(topic.quotes) ? topic.quotes : []).map((q) => cleanQuote(q)).filter(Boolean).slice(0, 3);
      return { title: title || summary.slice(0, 20), summary, quotes };
    })
    .filter(Boolean);
  const quotes = (Array.isArray(parsed.quotes) ? parsed.quotes : [])
    .map((q) => cleanQuote(q, true)).filter(Boolean).slice(0, 6);
  if (topics.length === 0 && quotes.length === 0) return null;
  // 标题兜底：去掉「群聊日报：」前缀；纯日期/纯数字不算标题（模型偶尔会这么给）
  let title = clean(parsed.title, 40).replace(/^群聊?日报[：:·\s]+/, '');
  if (/^[\d\s./年月日号-]+$/.test(title)) title = '';
  const visual = normalizeVisual(parsed.visual, visualConfig);
  return {
    title,
    lead: clean(parsed.lead, 120),
    topics,
    quotes,
    ...(visual ? { visual } : {}),
  };
}

/** 纯文本版（>= 稳定契约；后续卡片模板读 payload，不读这段）。 */
export function renderText(report, stats, { day } = {}) {
  const lines = [];
  lines.push('📊 群日报 · ' + day);
  const top = (stats && stats.topSpeakers ? stats.topSpeakers : []).slice(0, 3)
    .map((item) => item.name + '（' + item.count + '）').join('、');
  lines.push('共 ' + (stats ? stats.total : 0) + ' 条消息 · ' + (stats ? stats.speakers : 0) + ' 人发言'
    + (top ? ' · 最活跃：' + top : ''));
  lines.push('');
  if (report && report.title) lines.push('「' + report.title + '」');
  if (report && report.lead) lines.push(report.lead);
  const topics = report && Array.isArray(report.topics) ? report.topics : [];
  if (topics.length > 0) {
    lines.push('');
    lines.push('【今日话题】');
    topics.forEach((topic, index) => {
      lines.push((index + 1) + '. ' + topic.title + (topic.summary ? '：' + topic.summary : ''));
      for (const quote of topic.quotes || []) lines.push('   「' + quote.text + '」— ' + quote.name);
    });
  }
  const quotes = report && Array.isArray(report.quotes) ? report.quotes : [];
  if (quotes.length > 0) {
    lines.push('');
    lines.push('【群聊金句】');
    for (const quote of quotes) {
      lines.push('- 「' + quote.text + '」— ' + quote.name + (quote.why ? '（' + quote.why + '）' : ''));
    }
  }
  return lines.join('\n').trim();
}

/**
 * 生成（或复用）某天某群的日报。
 * @param {object} args
 * @param {object} args.flow createFlowStore()
 * @param {object} args.reports createReportStore()
 * @param {object} args.oneShot runtime.oneShot
 * @param {string} args.botId
 * @param {string} args.peer
 * @param {string} [args.day] 默认今天（本地）
 * @param {object} [args.settings] 生效设置（daily.maxMessages / minMessages）
 * @param {boolean} [args.force]
 * @param {object} [args.logger]
 */
export async function generateDaily({
  flow, reports, oneShot, botId, peer, day, settings, profileId = null, force = false, logger, visualConfig = null,
  /** 强制氛围 id（由 daily.visualMode=random/fixed 决定）；非法或配置没有该氛围时忽略。 */
  forcedMood = '', isCurrent = () => true,
} = {}) {
  const log = logger || console;
  const owner = String(botId || '');
  const key = String(peer || '');
  if (!owner || !key) return { ok: false, reason: 'invalid-peer' };
  if (!flow || typeof flow.list !== 'function') return { ok: false, reason: 'no-flow' };
  if (!reports || typeof reports.save !== 'function') return { ok: false, reason: 'no-store' };

  const target = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : localDay();
  const existing = reports.get({ botId: owner, peer: key, day: target });
  if (existing && existing.status === 'done' && !force) return { ok: true, reused: true, report: existing };

  // 强制重跑失败时不能把已有的好报告冲掉（模型偶发超时/断网很常见）：
  // 保留 done 的 payload/text/图片，只把 error 记下来。
  const keepPrevious = !!(existing && existing.status === 'done' && existing.payload
    && existing.payload.report && existing.text);
  const preservePrevious = (error) => reports.save({
    botId: owner, peer: key, day: target, status: 'done',
    payload: existing.payload, text: existing.text,
    messageCount: existing.messageCount, speakerCount: existing.speakerCount,
    imagePath: existing.imagePath, delivered: existing.delivered,
    error,
  });

  const { start, end } = dayBounds(target);
  const dailyCfg = (settings && settings.daily) || {};
  const minMessages = Number(dailyCfg.minMessages) > 0 ? Number(dailyCfg.minMessages) : DEFAULT_MIN_MESSAGES;
  const maxMessages = Number(dailyCfg.maxMessages) > 0 ? Number(dailyCfg.maxMessages) : DEFAULT_MAX_MESSAGES;
  const { stats, text: transcript, evidence } = dailyMaterial(flow,
    { botId: owner, peer: key, since: start, until: end - 1 }, maxMessages);
  // 预算可配：首次 + 无正文或截断时的重试。retry ≤ 首次 = 不重试。
  const firstTokens = clampTokens(dailyCfg.maxTokens, REPORT_MAX_TOKENS, 512, 32768);
  const retryTokens = clampTokens(dailyCfg.retryMaxTokens, REPORT_MAX_TOKENS_RETRY, 1024, 65536);
  const budgets = retryTokens > firstTokens ? [firstTokens, retryTokens] : [firstTokens];
  // 运行日志开关；失败/投递失败始终打 warn，避免「今天没日报」查不出来。
  const logRuns = dailyCfg.logRuns !== false;
  const trace = (message) => { if (logRuns) log.info?.(message); };
  const started = Date.now();

  if (stats.total < minMessages) {
    const reason = '低于阈值（' + stats.total + ' < ' + minMessages + '）';
    const skipped = keepPrevious
      ? preservePrevious(reason + '，保留上一次结果')
      : reports.save({
        botId: owner, peer: key, day: target, status: 'skipped',
        payload: { version: 1, botId: owner, peer: key, day: target, stats },
        text: '', messageCount: stats.total, speakerCount: stats.speakers,
        error: reason,
      });
    trace('群日报跳过 ' + key + ' ' + target + '：' + reason);
    return { ok: false, reason: 'below-threshold', report: skipped };
  }

  if (!oneShot || typeof oneShot.generate !== 'function') {
    const failed = keepPrevious ? preservePrevious('旁路模型不可用，保留上一次结果') : reports.save({
      botId: owner, peer: key, day: target, status: 'failed', payload: { version: 1, stats },
      messageCount: stats.total, speakerCount: stats.speakers, error: '旁路模型不可用',
    });
    return { ok: false, reason: 'no-llm', report: failed };
  }

  const prompt = buildPrompt({ day: target, transcript, stats, visualConfig });
  const route = routeOf(settings, 'daily');
  const safeRoute = usageRoute(route);
  trace('群日报开始 ' + key + ' ' + target + '：消息 ' + stats.total + ' 条 / 样本 ' + evidence.length + ' 条'
    + '，预算 ' + budgets.join('→')
    + (safeRoute ? '，模型 ' + safeRoute.provider + '/' + safeRoute.model : '，模型 宿主默认或未显示'));
  let output;
  try {
    output = await generateReport(oneShot, { botId: owner, prompt, route, logger: log, day: target, budgets, evidence, visualConfig,
      effort: settings?.taskModels?.daily?.reasoningEffort || 'low', isCurrent });
  } catch (err) {
    output = { ok: false, text: '', error: (err && err.message) || String(err), attempts: 1 };
  }
  if (!isCurrent()) return {ok:false,reason:'plan-changed'};
  if (!output || output.ok !== true) {
    const reason = clean(output && output.error ? output.error : '模型调用失败', 300);
    // 失败过去只落库不吭声，日志里完全看不出「今天没有日报」——这里补一条 warn（不受 logRuns 影响）。
    log.warn?.('群日报生成失败 ' + key + ' ' + target + '：' + reason
      + '（预算 ' + budgets.join('→') + '，尝试 ' + (Number(output && output.attempts) || 1) + ' 次'
      + '，用时 ' + ((Date.now() - started) / 1000).toFixed(1) + 's）');
    const failed = keepPrevious
      ? preservePrevious(reason)
      : reports.save({
        botId: owner, peer: key, day: target, status: 'failed',
        payload: { version: 1, botId: owner, peer: key, day: target, stats },
        messageCount: stats.total, speakerCount: stats.speakers,
        error: reason,
      });
    return { ok: false, reason: 'llm-failed', report: failed };
  }

  const { report, diagnostics } = output;
  // 配置强制氛围（每天随机 / 固定指定）优先于模型自己的 visual.mood，但保留模型点名的槽位素材。
  const forced = String(forcedMood || '').trim();
  if (report && forced !== '' && visualConfig && Array.isArray(visualConfig.moods)
    && visualConfig.moods.some((mood) => mood.id === forced)) {
    report.visual = { ...(report.visual || {}), mood: forced };
  }
  if (!report) {
    log.warn?.('群日报生成失败 ' + target + ' bad-output ' + JSON.stringify(diagnostics));
    const reason = '模型输出无法解析或引文全部对不上原文';
    const failed = keepPrevious
      ? preservePrevious(reason)
      : reports.save({
        botId: owner, peer: key, day: target, status: 'failed',
        payload: { version: 1, botId: owner, peer: key, day: target, stats },
        messageCount: stats.total, speakerCount: stats.speakers,
        error: reason,
      });
    return { ok: false, reason: 'bad-output', report: failed, diagnostics };
  }

  const payload = {
    version: 1,
    botId: owner,
    peer: key,
    day: target,
    generatedAt: Date.now(),
    stats,
    report,
    meta: {
      profileId, sampleSize: evidence.length, transcriptChars: transcript.length,
      digest: createHash('sha1').update(transcript).digest('hex').slice(0, 12),
      // 本次生成的版本尚未发送。保留同一业务日旧版本已投递的事实，避免再次自动补发。
      ...(existing?.payload?.meta?.autoSendPaused === true ? { autoSendPaused: true } : {}),
      ...(existing?.delivered || existing?.payload?.meta?.previouslyDelivered === true ? { previouslyDelivered: true } : {}),
    },
  };
  const text = renderText(report, stats, { day: target });
  const saved = reports.save({
    botId: owner, peer: key, day: target, status: 'done',
    payload, text, messageCount: stats.total, speakerCount: stats.speakers,
  });
  trace('群日报完成 ' + key + ' ' + target + '：' + stats.total + ' 条 / ' + evidence.length + ' 样本'
    + '，正文 ' + text.length + ' 字，用时 ' + ((Date.now() - started) / 1000).toFixed(1) + 's'
    + (Number(output.attempts) > 1 ? '，重试 ' + (Number(output.attempts) - 1) + ' 次' : ''));
  return { ok: true, reused: false, report: saved, text, payload };
}

export default generateDaily;
