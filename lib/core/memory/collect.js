/**
 * core/memory/collect —— 长期记忆提炼 job（每 N 轮自动触发 / 控制台手动触发）。
 *
 * 职责：
 * - 轮次计数持久化到 job_state 表（migrations v2 的 (bot_id, peer, job) 主键），重启不丢；
 * - maybeCollect：按 settings.memory.autoExtractEvery 判断是否触发（0 = 关闭），
 *   触发后把本轮对话交给旁路 LLM 抽取稳定事实，再走 memory.save 去重入库；
 * - collectNow：控制台手动触发，忽略轮次阈值（仍遵守并发锁）；
 * - oneShot 由外部注入（lib/host/llm.js 的 createOneShot），本模块不 import host，便于单测；
 * - 稳定性优先：模型失败 / 解析失败 / 超时 / 转录为空都只 warn 不抛，绝不阻塞 QQ 回复链路；
 * - 并发锁：同一 (botId, peer) 同时只跑一个提炼任务；失败不重试风暴（触发时先清零计数）。
 *
 * 与 qq/outbound.js 的兼容：其 turn/end 钩子调 collector.noteTurnEnd(record)，
 * 这里提供薄适配：从 record.peer / record.botId / record.turn.current.text 取信息，
 * 聚合成最近对话后调用 maybeCollect 并 fire-and-forget；缺字段时静默跳过。
 */
import { get, run } from '../db.js';
import { recordJobRun } from '../job-runs.js';
import { queryTerms } from '../text/terms.js';

/** job_state 里的任务名（(bot_id, peer, job) 唯一）。 */
export const JOB_NAME = 'memory-collect';
/** 自动提炼写入的记忆 source，便于控制台区分来源。 */
export const COLLECT_SOURCE = 'auto-collect';
/** 送给模型的转录上限（保留最近的字符，单位=码点）。 */
export const TRANSCRIPT_MAX_CHARS = 6000;
/** 从消息流水表取多少条消息作为转录（超过 MAX_CHARS 的部分会被 tailTranscript 截掉）。 */
export const TRANSCRIPT_DB_MESSAGES = 60;
/** 单次最多入库的条数（提示词要求 3-8 条）。 */
export const MAX_FACTS = 8;
/** 单条事实文本上限（超出截断）。 */
export const MAX_FACT_TEXT_CHARS = 200;
export const DEFAULT_MAX_TOKENS = 4096;
export const MAX_HARD_TOKENS = 8192;
export const DEFAULT_TIMEOUT_MS = 60 * 1000;
export const DEFAULT_AUTO_EVERY = 10;
export const TRANSCRIPT_CONTEXT_MESSAGES = 4;
/** 提炼前检索已有相关记忆条数上限（用于 ADD/UPDATE/DELETE 对比）。 */
export const EXISTING_CANDIDATE_LIMIT = 12;
/** L1 情景摘要最大码点数。 */
export const MAX_EPISODE_CHARS = 240;
export const ALLOWED_KINDS = ['fact', 'preference', 'event', 'relation', 'other'];

export const COLLECT_SYSTEM_PROMPT = '你是 QQ 群聊/私聊的记忆整理助手。'
  + '你的任务是从对话中抽取值得长期记住的稳定事实。只输出要求格式，不要解释，不要寒暄。'
  + '只记关于用户/群友/群体的稳定信息：身份、偏好、关系、约定、长期设定、重要事件。'
  + '绝对不要记录：工具/插件/模型/接口/网络/配置的临时故障或状态（例如「生图工具坏了」「某功能报错」「unknown tool」「路由没刷新」「功能未修复」），'
  + '助手自己的调试过程和自我诊断，系统内部实现细节，以及一次性的技术异常。'
  + '这类技术故障是临时现象、不是长期事实：宁可不记，也不要写进记忆。';

const KIND_ALIASES = {
  identity: 'fact',
  info: 'fact',
  profile: 'fact',
  like: 'preference',
  dislike: 'preference',
  preference: 'preference',
  event: 'event',
  happening: 'event',
  relationship: 'relation',
  relation: 'relation',
  other: 'other',
};

/**
 * 创建记忆提炼器。
 * @param {object} args
 * @param {object} args.memory createMemoryStore() 返回的 store（必须，save/list 等）
 * @param {{generate: Function}} args.oneShot 旁路 LLM（createOneShot() 返回值）
 * @param {object} [args.db] lib/core/db.js 打开的 DatabaseSync；缺省时轮次计数退回进程内 Map
 * @param {object} [args.logger] 日志（warn/info/debug）
 * @param {Function} [args.now] 时间函数（测试注入）
 * @param {number} [args.maxTokens] 单次生成 token 上限（默认 1024，硬上限 2048）
 * @param {number} [args.timeoutMs] 单次生成超时（默认 60s）
 */
export function createMemoryCollector({
  memory,
  oneShot,
  db,
  // 消息流水（core/messages/store.js 可选）：有它就从数据库取转录，
  // 不再依赖 record.transcriptLog 这个 40 条上限、重启即丢的内存缓冲。
  messages,
  // 群友库（core/members/store.js 可选）：用于发言人昵称归一与 subject_id 解析
  members,
  // 向量索引（Stage 3 可选）：存在时提炼前优先用向量检索语义相近旧记忆
  vectorIndex,
  events,
  logger,
  now = Date.now,
  maxTokens = DEFAULT_MAX_TOKENS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!memory || typeof memory.save !== 'function') {
    throw new TypeError('createMemoryCollector: 需要 createMemoryStore() 返回的 memory');
  }
  if (!oneShot || typeof oneShot.generate !== 'function') {
    throw new TypeError('createMemoryCollector: 需要 oneShot.generate()（lib/host/llm.js）');
  }
  const log = logger || { warn() {}, info() {}, debug() {}, error() {} };
  const tokenBudget = clampInt(maxTokens, DEFAULT_MAX_TOKENS, 64, MAX_HARD_TOKENS);
  const timeoutBudget = clampInt(timeoutMs, DEFAULT_TIMEOUT_MS, 10, 10 * 60 * 1000);
  const timeNow = typeof now === 'function' ? now : Date.now;

  /** 轮次计数：db 不可写时的进程内后备（重启丢失，但保证功能可用）。 */
  const memoryState = new Map();
  /** 正在跑的提炼任务：key -> Promise。 */
  const inFlight = new Map();
  /** noteTurnEnd 兼容路径的最近对话缓冲：key -> string[]。 */
  const transcriptBuffers = new Map();

  function keyOf(botId, peer) {
    return botId + '\u0000' + peer;
  }

  /** 读取 job_state 里的轮次状态。 */
  function readState(botId, peer) {
    const key = keyOf(botId, peer);
    if (db) {
      try {
        const row = get(db, 'SELECT value FROM job_state WHERE bot_id = ? AND peer = ? AND job = ?', botId, peer, JOB_NAME);
        if (row) return normalizeState(parseJson(row.value));
      } catch (err) {
        log.warn?.('读取 job_state 失败（退回内存计数）: ' + errText(err));
      }
    }
    return normalizeState(memoryState.get(key));
  }

  /** 写入 job_state（同时更新内存后备）。 */
  function writeState(botId, peer, state) {
    const key = keyOf(botId, peer);
    const normalized = normalizeState(state);
    memoryState.set(key, normalized);
    if (!db) return;
    try {
      run(db,
        'INSERT INTO job_state(bot_id, peer, job, value, updated_at) VALUES(?,?,?,?,?)'
        + ' ON CONFLICT(bot_id, peer, job) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        botId, peer, JOB_NAME, JSON.stringify({
          rounds: normalized.rounds,
          lastRunAt: normalized.lastRunAt,
          lastSaved: normalized.lastSaved,
          // P0 可观测性：记录最近一次提炼的结局，便于控制台/排查区分「没触发」和「触发但失败」
          lastOutcome: normalized.lastOutcome,
          lastReason: normalized.lastReason,
          lastFacts: normalized.lastFacts,
          failureCount: normalized.failureCount,
          lastCollectedMsgId: normalized.lastCollectedMsgId,
          lastCollectedMsgOffset: normalized.lastCollectedMsgOffset,
        }), timeNow());
    } catch (err) {
      log.warn?.('写入 job_state 失败（仅内存生效）: ' + errText(err));
    }
  }

  function writeRounds(botId, peer, rounds) {
    const prev = readState(botId, peer);
    writeState(botId, peer, { ...prev, rounds });
  }

  /** 该 (botId, peer) 是否正有提炼任务在跑。 */
  function isBusy(botId, peer) {
    return inFlight.has(keyOf(botId, peer));
  }

  /**
   * 记录一次提炼的结局（P0 可观测性）。
   * 失败类结局累加 failureCount，成功类清零，方便控制台直接看「最近是不是一直在失败」。
   * @param {{botId:string, peer:string}} owner
   * @param {{outcome:string, reason?:string, facts?:number}} info
   */
  function markOutcome(owner, info = {}) {
    const prev = readState(owner.botId, owner.peer);
    const nonFailureOutcomes = new Set(['saved', 'all-deduped', 'no-new-messages']);
    const failed = !nonFailureOutcomes.has(info.outcome);
    writeState(owner.botId, owner.peer, {
      ...prev,
      lastOutcome: String(info.outcome || ''),
      lastReason: String(info.reason || ''),
      lastFacts: Number(info.facts) > 0 ? Math.floor(Number(info.facts)) : 0,
      failureCount: failed ? prev.failureCount + 1 : 0,
    });
  }

  /**
   * 解析这次提炼要用的转录：消息流水表优先，回退到调用方传入的文本。
   *
   * 为什么库优先：record.transcriptLog 是 40 条内存缓冲，重启即丢、也不含更早的上下文；
   * 消息流水（messages 表）才是权威来源，且默认保留两周。
   *
   * @param {{botId:string, peer:string}} owner
   * @param {string} provided 调用方给的转录（可能来自内存缓冲）
   * @returns {string}
   */
  /** 构建单次提炼的成员索引（openid -> member, 归一昵称 -> openid）。 */
  function buildMemberLookup(botId) {
    const byOpenid = new Map();
    const byAlias = new Map();
    if (!members || typeof members.list !== 'function') return { byOpenid, byAlias };
    try {
      const list = members.list({ botId, limit: 500 }) || [];
      for (const m of Array.isArray(list) ? list : []) {
        if (!m || typeof m !== 'object') continue;
        const openid = typeof m.openid === 'string' ? m.openid.trim() : '';
        if (!openid) continue;
        byOpenid.set(openid, m);
        const names = [m.nickname, m.name];
        const profile = m.profileJson && typeof m.profileJson === 'object' ? m.profileJson : {};
        if (Array.isArray(profile.nicknames)) names.push(...profile.nicknames);
        if (Array.isArray(profile.aliases)) names.push(...profile.aliases);
        for (const rawName of names) {
          const clean = typeof rawName === 'string' ? rawName.trim() : '';
          if (clean.length >= 1) {
            const key = clean.normalize('NFKC').toLowerCase();
            if (!byAlias.has(key)) byAlias.set(key, openid);
          }
        }
      }
    } catch { /* 成员表读取失败不影响提炼 */ }
    return { byOpenid, byAlias };
  }

  function resolveSubjectId(rawSubject, lookup) {
    const s = typeof rawSubject === 'string' ? rawSubject.trim() : '';
    if (!s) return null;
    if (lookup.byOpenid.has(s)) return s;
    const norm = s.normalize('NFKC').toLowerCase();
    if (lookup.byAlias.has(norm)) return lookup.byAlias.get(norm);
    return null;
  }

  function resolveTranscript(owner, provided, {
    sinceId = 0,
    sinceOffset = 0,
    lookup = null,
    preferProvided = false,
    forceRecent = false,
    recentLimit = 0,
  } = {}) {
    const resolveSender = lookup && lookup.byOpenid.size > 0
      ? (row) => {
        const oid = typeof row.senderId === 'string' ? row.senderId.trim() : '';
        const member = oid ? lookup.byOpenid.get(oid) : null;
        if (member && typeof member.nickname === 'string' && member.nickname.trim() !== '') {
          return member.nickname.trim();
        }
        return row.senderName || (oid ? oid.slice(0, 8) : '');
      }
      : null;

    if (forceRecent && messages && typeof messages.transcript === 'function') {
      try {
        const limit = clampInt(recentLimit, TRANSCRIPT_DB_MESSAGES, 5, 100);
        const fromDb = messages.transcript({ botId: owner.botId, peer: owner.peer, limit, resolveSender }) || '';
        if (fromDb.trim() !== '') {
          let rows = [];
          if (typeof messages.list === 'function') {
            try {
              const latest = messages.list({ botId: owner.botId, peer: owner.peer, limit }) || [];
              rows = Array.isArray(latest) ? [...latest].reverse() : [];
            } catch { rows = []; }
          }
          const minId = rows.length > 0 ? Number(rows[0].id) || 0 : 0;
          const latestId = rows.length > 0 ? Number(rows[rows.length - 1].id) || 0 : 0;
          return {
            text: fromDb,
            maxId: Math.max(sinceId, latestId),
            nextOffset: 0,
            hasMore: false,
            minId,
            fromDb: true,
            forceRecent: true,
            newCount: rows.length,
            rows,
          };
        }
        if (preferProvided && typeof provided === 'string' && provided.trim() !== '') {
          return { text: provided, maxId: 0, nextOffset: 0, hasMore: false, minId: 0, fromDb: false, forceRecent: true, newCount: 0, rows: [] };
        }
        return { text: '', maxId: sinceId, nextOffset: 0, hasMore: false, minId: 0, fromDb: true, forceRecent: true, newCount: 0, noNew: false, rows: [] };
      } catch (err) {
        log.warn?.('强制读取近期消息转录失败（回退默认逻辑）: ' + errText(err));
      }
    }

    if (messages && typeof messages.transcriptWindow === 'function') {
      try {
        const win = messages.transcriptWindow({
          botId: owner.botId,
          peer: owner.peer,
          sinceId,
          sinceOffset,
          limit: TRANSCRIPT_DB_MESSAGES,
          contextLimit: TRANSCRIPT_CONTEXT_MESSAGES,
          maxChars: TRANSCRIPT_MAX_CHARS,
          resolveSender,
        });
        if (win && win.newCount > 0 && typeof win.text === 'string' && win.text.trim() !== '') {
          return {
            text: win.text,
            maxId: win.maxId,
            nextOffset: Number(win.nextOffset) || 0,
            hasMore: Boolean(win.hasMore),
            minId: win.rows && win.rows.length > 0 ? win.rows[0].id : 0,
            fromDb: true,
            newCount: win.newCount,
            rows: win.rows || [],
          };
        }
        // 水位线已追平且无新消息：若手动触发时人工粘贴了 transcript，则处理粘贴文本（不推进 DB 水位线）
        if (sinceId > 0 && win && win.newCount === 0) {
          if (preferProvided && typeof provided === 'string' && provided.trim() !== '') {
            return { text: provided, maxId: 0, nextOffset: 0, hasMore: false, minId: 0, fromDb: false, newCount: 0, rows: [] };
          }
          return { text: '', maxId: sinceId, nextOffset: 0, hasMore: false, minId: 0, fromDb: true, newCount: 0, noNew: true, rows: [] };
        }
      } catch (err) {
        log.warn?.('从消息流水取增量转录失败（回退旧转录）: ' + errText(err));
      }
    }
    if (messages && typeof messages.transcript === 'function') {
      try {
        const fromDb = messages.transcript({ botId: owner.botId, peer: owner.peer, limit: TRANSCRIPT_DB_MESSAGES, resolveSender }) || '';
        if (fromDb.trim() !== '') return { text: fromDb, maxId: sinceId, nextOffset: 0, hasMore: false, minId: 0, fromDb: true, newCount: 0, rows: [] };
      } catch (err) {
        log.warn?.('从消息流水取转录失败（回退调用方转录）: ' + errText(err));
      }
    }
    return { text: typeof provided === 'string' ? provided : '', maxId: sinceId, nextOffset: 0, hasMore: false, minId: 0, fromDb: false, newCount: 0, rows: [] };
  }

  /** 提炼前检索同 peer 作用域内的已有相关记忆（Top 12），供 LLM 做 ADD/UPDATE/DELETE 决策。 */
  async function loadExistingCandidates(owner, clippedText, rows = [], lookup = null, settingsBag = null) {
    const picked = [];
    const seen = new Set();
    const pushRows = (list) => {
      for (const row of Array.isArray(list) ? list : []) {
        if (!row || !row.id || seen.has(row.id)) continue;
        // 严格只拿本 peer 记忆进入可改写候选（绝不把其他群/私聊或全局记忆交给自动提炼改删）
        if (row.peer !== owner.peer) continue;
        seen.add(row.id);
        picked.push(row);
        if (picked.length >= EXISTING_CANDIDATE_LIMIT) return true;
      }
      return false;
    };

    // 1) Stage 3 向量语义近邻（若启用且可用）
    if (vectorIndex && typeof vectorIndex.searchSimilar === 'function') {
      try {
        const vecHits = await vectorIndex.searchSimilar({
          botId: owner.botId,
          query: clippedText.slice(-1200),
          peerScope: owner.peer,
          limit: 10,
          settings: settingsBag,
        });
        if (pushRows(vecHits)) return picked;
      } catch { /* 静默降级为标准档 */ }
    }

    // 2) 本窗口发言人定向记忆
    const speakerIds = [...new Set(
      (Array.isArray(rows) ? rows : [])
        .map((r) => (r && typeof r.senderId === 'string' ? r.senderId.trim() : ''))
        .filter(Boolean),
    )];
    if (speakerIds.length > 0 && typeof memory.findBySubjects === 'function') {
      try {
        const bySubj = memory.findBySubjects({
          botId: owner.botId,
          subjectIds: speakerIds,
          peerScope: owner.peer,
          limit: 6,
        });
        if (pushRows(bySubj)) return picked;
      } catch { /* ignore */ }
    }

    // 3) 关键词检索（取前几个核心词）
    if (typeof memory.search === 'function') {
      const terms = queryTerms(clippedText).slice(0, 4);
      for (const term of terms) {
        try {
          const hits = memory.search({ botId: owner.botId, query: term, peerScope: owner.peer, limit: 4 });
          if (pushRows(hits)) return picked;
        } catch { /* ignore */ }
      }
    }

    // 4) 兜底补足本 peer 最近活跃记忆
    if (typeof memory.list === 'function' && picked.length < EXISTING_CANDIDATE_LIMIT) {
      try {
        const recent = memory.list({
          botId: owner.botId,
          peer: owner.peer,
          limit: EXISTING_CANDIDATE_LIMIT - picked.length,
        });
        pushRows(recent);
      } catch { /* ignore */ }
    }
    return picked;
  }

  function getRounds({ botId, peer } = {}) {
    const owner = normalizeOwner(botId, peer);
    if (!owner) return 0;
    return readState(owner.botId, owner.peer).rounds;
  }

  /**
   * 每轮调用：轮次计数 +1（rounds 为本轮增量，默认 1），达到阈值且有转录时触发提炼。
   * @returns {Promise<{triggered:boolean, reason?:string, rounds:number, every?:number, result?:object}>}
   */
  async function maybeCollect({ botId, peer, transcript, rounds = 1, settings, route } = {}) {
    const owner = normalizeOwner(botId, peer);
    if (!owner) return { triggered: false, reason: 'invalid-args', rounds: 0 };
    const memorySettings = readMemorySettings(settings, owner);
    const current = readState(owner.botId, owner.peer).rounds;

    if (memorySettings.enabled === false) {
      return { triggered: false, reason: 'disabled', rounds: current };
    }
    if (!(memorySettings.autoExtractEvery > 0)) {
      return { triggered: false, reason: 'auto-disabled', rounds: current };
    }

    const step = clampInt(rounds, 1, 1, 1000);
    const nextRounds = current + step;
    if (nextRounds < memorySettings.autoExtractEvery) {
      writeRounds(owner.botId, owner.peer, nextRounds);
      return { triggered: false, reason: 'below-threshold', rounds: nextRounds, every: memorySettings.autoExtractEvery };
    }
    const stateNow = readState(owner.botId, owner.peer);
    const lookup = buildMemberLookup(owner.botId);
    // 自动提炼严格遵守 DB 水位线（含单条超长消息偏移），绝不因调用方附带内存转录而重跑已处理消息
    const windowInfo = resolveTranscript(owner, transcript, {
      sinceId: stateNow.lastCollectedMsgId,
      sinceOffset: stateNow.lastCollectedMsgOffset,
      lookup,
      preferProvided: false,
    });
    if (!String(windowInfo.text).trim()) {
      // 有轮次但没有可提炼的转录：保留计数，等下一轮带上转录再触发
      writeRounds(owner.botId, owner.peer, nextRounds);
      return {
        triggered: false,
        reason: windowInfo.noNew ? 'no-new-messages' : 'empty-transcript',
        rounds: nextRounds,
        every: memorySettings.autoExtractEvery,
      };
    }
    if (inFlight.has(keyOf(owner.botId, owner.peer))) {
      return { triggered: false, reason: 'busy', rounds: nextRounds, every: memorySettings.autoExtractEvery };
    }

    // 触发前先清零：即使模型失败也不在下一轮立即重试（避免失败风暴）
    writeRounds(owner.botId, owner.peer, 0);
    // 最终路由：配置里的独立提炼模型 > 这次对话真实用过的 > 设置里的对话模型 model.*
    const finalRoute = resolveExtractModelRoute(owner, settings)
      || normalizeRoute(route)
      || resolveSettingsModelRoute(owner, settings);
    const settingsBag = resolveSettingsBag(settings, owner.botId, owner.peer);
    const result = await startCollect(owner, windowInfo, finalRoute, { lookup, settingsBag, trigger: 'auto' });
    return { triggered: true, rounds: 0, every: memorySettings.autoExtractEvery, result };
  }

  /** 写入持久化 job_runs 流水并推送可选 SSE 事件（best-effort）。 */
  function logJobRun(owner, { trigger = 'auto', outcome = '', reason = '', durationMs = 0, summary = {} } = {}) {
    const rec = recordJobRun(db, {
      at: timeNow(),
      job: JOB_NAME,
      botId: owner.botId,
      peer: owner.peer,
      trigger,
      outcome,
      reason,
      durationMs,
      summary,
    });
    try {
      events?.emit?.('job/progress', {
        job: JOB_NAME,
        botId: owner.botId,
        peer: owner.peer,
        trigger,
        outcome,
        reason,
        durationMs,
        runId: rec ? rec.id : 0,
      });
    } catch { /* ignore */ }
  }

  /**
   * 控制台手动触发：忽略轮次阈值与 autoExtractEvery=0，只受并发锁约束。
   * @returns {Promise<{ok:boolean, facts:number, saved:number, created:number, deduped:number,
   *                     updated?:number, deleted?:number, episode?:object|null, failed?:number, error?:string, reason?:string}>}
   */
  async function collectNow({ botId, peer, transcript, settings, route, forceRecent = false, recentLimit = 0 } = {}) {
    const owner = normalizeOwner(botId, peer);
    const empty = { ok: false, facts: 0, saved: 0, created: 0, deduped: 0 };
    if (!owner) return { ...empty, reason: 'invalid-args' };
    const stateNow = readState(owner.botId, owner.peer);
    const lookup = buildMemberLookup(owner.botId);
    // 手动触发：水位线已追平时允许显式处理人工粘贴的 transcript；forceRecent 时忽略水位线重提最近 N 条对话
    const windowInfo = resolveTranscript(owner, transcript, {
      sinceId: stateNow.lastCollectedMsgId,
      sinceOffset: stateNow.lastCollectedMsgOffset,
      lookup,
      preferProvided: true,
      forceRecent: Boolean(forceRecent),
      recentLimit,
    });
    if (windowInfo.text.trim() === '') {
      // manual 触发时转录为空也要留痕，否则控制台点「立即提炼」会毫无反馈
      const outcome = windowInfo.noNew ? 'no-new-messages' : 'empty-transcript';
      const reasonText = windowInfo.noNew ? '水位线之后暂无新增消息' : '转录为空';
      log.warn?.('记忆提炼跳过：' + reasonText + '（bot=' + owner.botId + ' peer=' + owner.peer + '，手动触发）');
      markOutcome(owner, { outcome, reason: reasonText });
      logJobRun(owner, {
        trigger: 'manual',
        outcome,
        reason: reasonText,
        summary: {
          fromDb: Boolean(windowInfo.fromDb),
          watermarkBefore: stateNow.lastCollectedMsgId,
          watermarkOffsetBefore: stateNow.lastCollectedMsgOffset,
        },
      });
      return { ...empty, reason: outcome };
    }
    if (inFlight.has(keyOf(owner.botId, owner.peer))) {
      markOutcome(owner, { outcome: 'busy', reason: '同一会话正在提炼中' });
      logJobRun(owner, { trigger: 'manual', outcome: 'busy', reason: '同一会话正在提炼中' });
      return { ...empty, reason: 'busy' };
    }
    writeRounds(owner.botId, owner.peer, 0);
    // 手动触发：优先使用独立提炼模型配置，其次活跃会话路由，再次对话模型配置
    const finalRoute = resolveExtractModelRoute(owner, settings)
      || normalizeRoute(route)
      || resolveSettingsModelRoute(owner, settings);
    const settingsBag = resolveSettingsBag(settings, owner.botId, owner.peer);
    return startCollect(owner, windowInfo, finalRoute, { lookup, settingsBag, trigger: 'manual' });
  }

  /** 启动一次提炼（先检查并发锁；返回的 Promise 内部已兜住所有异常）。 */
  function startCollect(owner, windowInfo, route, extra = {}) {
    const key = keyOf(owner.botId, owner.peer);
    if (inFlight.has(key)) {
      return Promise.resolve({ ok: false, facts: 0, saved: 0, created: 0, deduped: 0, reason: 'busy' });
    }
    const task = runCollect(owner, windowInfo, route, extra)
      .catch((err) => {
        log.warn?.('记忆提炼异常（已忽略）: ' + errText(err));
        return { ok: false, facts: 0, saved: 0, created: 0, deduped: 0, error: errText(err) };
      })
      .finally(() => {
        if (inFlight.get(key) === task) inFlight.delete(key);
      });
    inFlight.set(key, task);
    return task;
  }

  /** 一次真正提炼：截断转录 -> 检索已有记忆 -> 调旁路 LLM（含推理耗尽重试）-> 解析 ADD/UPDATE/DELETE + Episode -> 原子提交。 */
  async function runCollect(owner, transcriptOrWindow, route, extra = {}) {
    const trigger = extra.trigger === 'manual' ? 'manual' : 'auto';
    const runStartMs = Date.now();
    const windowInfo = typeof transcriptOrWindow === 'object' && transcriptOrWindow !== null
      ? transcriptOrWindow
      : { text: String(transcriptOrWindow ?? ''), maxId: 0, minId: 0, fromDb: false, newCount: 0, rows: [] };
    const clipped = windowInfo.fromDb && windowInfo.newCount > 0
      ? String(windowInfo.text || '').trim()
      : tailTranscript(windowInfo.text, TRANSCRIPT_MAX_CHARS);
    if (clipped.trim() === '') {
      // 以前这里无日志无状态，是「跑了但没结果」最难查的一种
      log.warn?.('记忆提炼跳过：转录为空（bot=' + owner.botId + ' peer=' + owner.peer + '）');
      markOutcome(owner, { outcome: 'empty-transcript', reason: '转录为空' });
      logJobRun(owner, { trigger, outcome: 'empty-transcript', reason: '转录为空', durationMs: Date.now() - runStartMs });
      return { ok: false, facts: 0, saved: 0, created: 0, deduped: 0, reason: 'empty-transcript' };
    }

    const lookup = extra.lookup || buildMemberLookup(owner.botId);
    const existingMemories = await loadExistingCandidates(owner, clipped, windowInfo.rows, lookup, extra.settingsBag);
    const allowedIds = new Set(existingMemories.map((m) => Number(m.id)).filter((id) => id > 0));
    const participants = [];
    const seenPart = new Set();
    for (const row of Array.isArray(windowInfo.rows) ? windowInfo.rows : []) {
      const oid = row && typeof row.senderId === 'string' ? row.senderId.trim() : '';
      if (!oid || seenPart.has(oid)) continue;
      seenPart.add(oid);
      const member = lookup.byOpenid.get(oid);
      const name = (member && member.nickname) || row.senderName || oid.slice(0, 8);
      participants.push({ openid: oid, name });
    }
    const prompt = buildCollectPrompt(clipped, { existingMemories, participants });

    // 路由由 maybeCollect / collectNow 解析后传入。没有就不发请求——否则一定报
    // no adapter registered for provider "undefined"，白白消耗失败计数还掩盖真正原因。
    const callRoute = normalizeRoute(route);
    if (!callRoute) {
      const reason = '未配置模型路由：请先在控制台「模型」页设置 provider 与 model（或先正常聊一轮让插件复用该路由）';
      log.warn?.('记忆提炼跳过（' + owner.botId + ' / ' + owner.peer + '）：' + reason);
      writeState(owner.botId, owner.peer, { ...readState(owner.botId, owner.peer), rounds: 0, lastRunAt: timeNow() });
      markOutcome(owner, { outcome: 'no-route', reason });
      logJobRun(owner, {
        trigger,
        outcome: 'no-route',
        reason,
        durationMs: Date.now() - runStartMs,
        summary: { transcriptChars: clipped.length, newMessages: Number(windowInfo.newCount) || 0 },
      });
      return { ok: false, facts: 0, saved: 0, created: 0, deduped: 0, reason: 'no-route', error: reason };
    }

    // 超时：所有尝试（含可能的翻倍重试）共享同一个总截止时间，防止超时翻倍
    const controller = new AbortController();
    const startedAt = Date.now();
    const deadline = startedAt + timeoutBudget;
    let timer;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        try { controller.abort(new Error('memory collect timeout')); } catch { /* ignore */ }
        resolve({ ok: false, error: '模型调用超时（' + timeoutBudget + 'ms）', timedOut: true });
      }, timeoutBudget);
      // 不能 unref：这是本次调用的兜底计时器，事件循环空闲时也必须能触发；成功路径 finally 会 clearTimeout
    });

    async function invokeOneShot(budget, effort) {
      const remaining = Math.max(100, deadline - Date.now());
      const req = {
        prompt,
        system: COLLECT_SYSTEM_PROMPT,
        maxTokens: budget,
        timeoutMs: remaining,
        signal: controller.signal,
        plugin: 'dsh-qqbot-buddy:memory-collect',
        // 关键：不传 provider 会被 llm 服务以 NO_ADAPTER 拒绝（历史 bug）
        provider: callRoute.provider,
        model: callRoute.model,
      };
      if (effort) req.reasoningEffort = effort;
      const call = Promise.resolve()
        .then(() => oneShot.generate(req))
        .catch((err) => ({ ok: false, error: errText(err) }));
      return Promise.race([call, timeoutPromise]);
    }

    let generated;
    let usedBudget = tokenBudget;
    let retriedBudget = false;
    let parsed = { episode: '', topics: [], ops: [], malformed: false, format: 'legacy' };
    try {
      generated = await invokeOneShot(tokenBudget, 'low');
      const retryBudget = Math.min(MAX_HARD_TOKENS, tokenBudget * 2);
      const canRetryBudget = retryBudget > tokenBudget && !controller.signal.aborted && Date.now() < deadline - 200;
      const exhaustedEmpty = generated && generated.ok !== true && isTokenExhaustedResult(generated);
      let truncatedParseEmpty = false;
      if (generated && generated.ok === true) {
        parsed = parseCollectOutput(generated.text, { maxFacts: MAX_FACTS, allowedIds });
        truncatedParseEmpty = parsed.ops.length === 0 && parsed.episode === '' && isTokenExhaustedResult(generated);
      }
      if (canRetryBudget && (exhaustedEmpty || truncatedParseEmpty)) {
        const nextEffort = generated.reasoningEffortFallback ? '' : 'low';
        log.info?.('记忆提炼触发预算翻倍重试: ' + tokenBudget + ' -> ' + retryBudget
          + ' (stopReason=' + (generated.stopReason || generated.finish?.kind || '') + ')');
        usedBudget = retryBudget;
        retriedBudget = true;
        generated = await invokeOneShot(retryBudget, nextEffort);
        parsed = generated && generated.ok === true
          ? parseCollectOutput(generated.text, { maxFacts: MAX_FACTS, allowedIds })
          : { episode: '', topics: [], ops: [], malformed: true, format: 'legacy' };
      }
    } finally {
      clearTimeout(timer);
    }

    const baseSummary = {
      route: callRoute.provider + '/' + callRoute.model,
      fromDb: Boolean(windowInfo.fromDb),
      forceRecent: Boolean(windowInfo.forceRecent),
      newMessages: Number(windowInfo.newCount) || 0,
      msgFromId: Number(windowInfo.minId) || 0,
      msgToId: Number(windowInfo.maxId) || 0,
      hasMore: Boolean(windowInfo.hasMore),
      transcriptChars: clipped.length,
      existingCandidates: existingMemories.length,
      tokenBudget: usedBudget,
      retriedBudget,
      stopReason: String(generated?.stopReason || generated?.finish?.kind || ''),
      emptyReason: String(generated?.emptyReason || ''),
    };

    if (!generated || generated.ok !== true) {
      const error = formatLlmErrorReason(generated);
      log.warn?.('记忆提炼失败（bot=' + owner.botId + ' peer=' + owner.peer + '）: ' + error);
      const prev = readState(owner.botId, owner.peer);
      writeState(owner.botId, owner.peer, { ...prev, rounds: 0, lastRunAt: timeNow() });
      markOutcome(owner, { outcome: 'llm-error', reason: error });
      logJobRun(owner, {
        trigger,
        outcome: 'llm-error',
        reason: error,
        durationMs: Date.now() - runStartMs,
        summary: {
          ...baseSummary,
          watermarkBefore: prev.lastCollectedMsgId,
          watermarkAfter: prev.lastCollectedMsgId,
        },
      });
      return { ok: false, facts: 0, saved: 0, created: 0, deduped: 0, error };
    }

    // 解析出结构化操作并把 subject 昵称映射为 openid；
    // update 时若未提供 subject 或昵称未解析出，保持 undefined 以保留旧主体，仅明确要求清除时才写 null。
    const resolvedOps = parsed.ops.map((op) => {
      const resolved = op.subjectId || resolveSubjectId(op.subject, lookup);
      if (op.op === 'update') {
        if (resolved) return { ...op, subjectId: resolved };
        if (op.clearSubject === true) return { ...op, subjectId: null };
        const { subjectId: _omit, ...rest } = op;
        return rest;
      }
      return { ...op, subjectId: resolved };
    });
    const episodeInput = parsed.episode
      ? {
        summary: parsed.episode,
        topics: parsed.topics,
        msgFromId: windowInfo.minId || null,
        msgToId: windowInfo.maxId || null,
      }
      : null;

    let created = 0;
    let deduped = 0;
    let updated = 0;
    let deleted = 0;
    let failed = 0;
    let batchFailed = false;
    let savedEpisode = null;

    const prev = readState(owner.botId, owner.peer);
    // 只有合法产出（或合法结构化空结果）才推进水位线（含单条超长消息的分片偏移）
    const shouldAdvanceWatermark = !parsed.malformed && windowInfo.fromDb && windowInfo.maxId > 0;
    const isAdvancing = shouldAdvanceWatermark && (
      windowInfo.maxId > prev.lastCollectedMsgId
      || (!windowInfo.forceRecent && windowInfo.maxId === prev.lastCollectedMsgId && (Number(windowInfo.nextOffset) || 0) !== prev.lastCollectedMsgOffset)
    );
    const nextWatermark = isAdvancing ? windowInfo.maxId : prev.lastCollectedMsgId;
    const nextWatermarkOffset = isAdvancing ? Math.max(0, Math.floor(Number(windowInfo.nextOffset) || 0)) : prev.lastCollectedMsgOffset;

    if (typeof memory.applyCollectBatch === 'function') {
      try {
        const batch = memory.applyCollectBatch({
          botId: owner.botId,
          peer: owner.peer,
          ops: resolvedOps,
          episode: episodeInput,
          allowIds: allowedIds,
          source: COLLECT_SOURCE,
          afterTx: () => {
            // 与批写入在同一 SQLite 事务内持久化水位线与偏移，防止崩溃后重复/漏抽
            if (db && isAdvancing) {
              const interim = {
                ...prev,
                rounds: 0,
                lastRunAt: timeNow(),
                lastCollectedMsgId: nextWatermark,
                lastCollectedMsgOffset: nextWatermarkOffset,
              };
              run(db,
                'INSERT INTO job_state(bot_id, peer, job, value, updated_at) VALUES(?,?,?,?,?)'
                + ' ON CONFLICT(bot_id, peer, job) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
                owner.botId, owner.peer, JOB_NAME, JSON.stringify({
                  rounds: interim.rounds,
                  lastRunAt: interim.lastRunAt,
                  lastSaved: interim.lastSaved,
                  lastOutcome: interim.lastOutcome,
                  lastReason: interim.lastReason,
                  lastFacts: interim.lastFacts,
                  failureCount: interim.failureCount,
                  lastCollectedMsgId: interim.lastCollectedMsgId,
                  lastCollectedMsgOffset: interim.lastCollectedMsgOffset,
                }), timeNow());
            }
          },
        });
        created = batch.created;
        deduped = batch.deduped;
        updated = batch.updated;
        deleted = batch.deleted;
        savedEpisode = batch.episode;
      } catch (err) {
        batchFailed = true;
        failed = Math.max(1, resolvedOps.length + (episodeInput ? 1 : 0));
        log.warn?.('记忆批提交失败（已回滚）: ' + errText(err));
      }
    } else {
      // 兼容测试中的轻量 mock memory（无 applyCollectBatch）
      for (const op of resolvedOps) {
        if (op.op !== 'add') continue;
        try {
          const saved = memory.save({
            botId: owner.botId,
            peer: owner.peer,
            kind: op.kind,
            text: op.text,
            source: COLLECT_SOURCE,
            ...(op.subjectId ? { subjectId: op.subjectId } : {}),
            ...(op.importance !== undefined ? { importance: op.importance } : {}),
            ...(op.ttlDays !== undefined ? { ttlDays: op.ttlDays } : {}),
          });
          if (saved && saved.created === false) {
            deduped += 1;
            if (typeof memory.update === 'function') {
              try {
                memory.update({ id: saved.id, botId: owner.botId, peerScope: owner.peer, text: op.text, kind: op.kind });
              } catch (err) {
                log.warn?.('记忆文本刷新失败（保留旧文本）: ' + errText(err));
              }
            }
          } else {
            created += 1;
          }
        } catch (err) {
          failed += 1;
          log.warn?.('记忆入库失败（已跳过）: ' + errText(err));
        }
      }
      if (episodeInput && typeof memory.saveEpisode === 'function') {
        try {
          savedEpisode = memory.saveEpisode({ botId: owner.botId, peer: owner.peer, ...episodeInput });
        } catch (err) {
          batchFailed = true;
          failed += 1;
          log.warn?.('情景摘要写入失败: ' + errText(err));
        }
      }
    }

    const totalFacts = resolvedOps.length;
    const savedCount = created + deduped + updated + deleted;
    const opsPreview = resolvedOps.slice(0, 12).map((op) => ({
      op: op.op,
      ...(op.id ? { id: op.id } : {}),
      ...(op.kind ? { kind: op.kind } : {}),
      text: String(op.text || op.reason || '').slice(0, 80),
    }));
    if (batchFailed || (totalFacts > 0 && savedCount === 0 && failed > 0)) {
      writeState(owner.botId, owner.peer, { ...prev, rounds: 0, lastRunAt: timeNow() });
      markOutcome(owner, { outcome: 'write-error', reason: '批写入失败（已回滚，水位线未推进）', facts: totalFacts });
      logJobRun(owner, {
        trigger,
        outcome: 'write-error',
        reason: '批写入失败（已回滚，水位线未推进）',
        durationMs: Date.now() - runStartMs,
        summary: {
          ...baseSummary,
          watermarkBefore: prev.lastCollectedMsgId,
          watermarkAfter: prev.lastCollectedMsgId,
          facts: totalFacts,
          failed,
          items: opsPreview,
        },
      });
      return { ok: false, facts: totalFacts, saved: 0, created: 0, deduped: 0, updated: 0, deleted: 0, failed, error: '记忆写入失败' };
    }
    if (totalFacts === 0 && !savedEpisode) {
      log.warn?.('记忆提炼解析为空（bot=' + owner.botId + ' peer=' + owner.peer + '），本轮降级为不入库');
    }
    writeState(owner.botId, owner.peer, {
      ...prev,
      rounds: 0,
      lastRunAt: timeNow(),
      lastSaved: savedCount,
      lastCollectedMsgId: nextWatermark,
      lastCollectedMsgOffset: nextWatermarkOffset,
    });
    const hasEffectiveChange = created > 0 || updated > 0 || deleted > 0 || Boolean(savedEpisode);
    const outcome = totalFacts === 0 && !savedEpisode
      ? 'parse-empty'
      : (hasEffectiveChange ? 'saved' : 'all-deduped');
    const finalReason = outcome === 'parse-empty'
      ? (parsed.malformed ? '模型输出无法解析为结构化 JSON' : '模型未产出可用事实')
      : (outcome === 'all-deduped' ? '抽出的 ' + deduped + ' 条全部命中已有记忆（近似去重）' : '');
    // 必须在 writeState 之后：markOutcome 会读当前状态再合并，
    // 反过来写会被上面这次 writeState 用旧值覆盖（曾导致 lastOutcome 始终为空）。
    markOutcome(owner, {
      outcome,
      reason: finalReason,
      facts: totalFacts,
    });
    logJobRun(owner, {
      trigger,
      outcome,
      reason: finalReason || ('新增 ' + created + ' / 更新 ' + updated + ' / 删除 ' + deleted + ' / 去重 ' + deduped + (savedEpisode ? ' / 情景 1' : '')),
      durationMs: Date.now() - runStartMs,
      summary: {
        ...baseSummary,
        format: parsed.format,
        malformed: Boolean(parsed.malformed),
        watermarkBefore: prev.lastCollectedMsgId,
        watermarkAfter: nextWatermark,
        watermarkOffsetBefore: prev.lastCollectedMsgOffset,
        watermarkOffsetAfter: nextWatermarkOffset,
        facts: totalFacts,
        created,
        updated,
        deleted,
        deduped,
        failed,
        episodeSaved: Boolean(savedEpisode),
        episodeSummary: savedEpisode && savedEpisode.summary ? String(savedEpisode.summary).slice(0, 120) : '',
        items: opsPreview,
      },
    });
    log.debug?.('记忆提炼完成: facts=' + totalFacts + ' created=' + created + ' updated=' + updated + ' deleted=' + deleted + ' deduped=' + deduped);
    return { ok: true, facts: totalFacts, saved: savedCount, created, deduped, updated, deleted, episode: savedEpisode, failed };
  }

  /**
   * qq/outbound.js 的 turn/end 兼容钩子：内部聚合最近对话并 fire-and-forget 触发提炼。
   * record 来自 BotRuntime（peer/sessionId/agent/settings...），协议层会挂 turn.current。
   * @param {object} record BotRuntime 会话记录
   * @param {{transcript?: string, botId?: string}} [extra] 宿主有完整转录时可显式传入
   */
  function noteTurnEnd(record, extra = {}) {
    try {
      if (!record || typeof record !== 'object') return;
      const botId = typeof extra.botId === 'string' && extra.botId !== ''
        ? extra.botId
        : (typeof record.botId === 'string' ? record.botId
          : (record.state && typeof record.state.botId === 'string' ? record.state.botId : ''));
      const peer = typeof record.peer === 'string' ? record.peer : '';
      if (botId === '' || peer === '') return;
      const key = keyOf(botId, peer);

      // 转录来源优先级在 maybeCollect/resolveTranscript 里统一处理（消息库 > 传入文本），
      // 这里只负责给出「调用方视角」的转录：显式传入的优先，否则用内存缓冲兜底。
      let transcript;
      if (typeof extra.transcript === 'string' && extra.transcript.trim() !== '') {
        transcript = extra.transcript;
      } else {
        const turn = record.turn && record.turn.current && typeof record.turn.current.text === 'string'
          ? record.turn.current.text.trim()
          : '';
        if (turn === '') return;
        const buffer = transcriptBuffers.get(key) || [];
        buffer.push(turn);
        if (buffer.length > 20) buffer.splice(0, buffer.length - 20);
        transcriptBuffers.set(key, buffer);
        if (transcriptBuffers.size > 200) {
          const oldest = transcriptBuffers.keys().next().value;
          if (oldest !== key) transcriptBuffers.delete(oldest);
        }
        transcript = buffer.join('\n');
      }

      // record.settings 在 BotRuntime 里是**函数**（settings: () => self.settingsFor(peer)），
      // 早期用 typeof === 'object' 判断会把它整个丢掉，导致 settings.memory.autoExtractEvery
      // / enabled 永远读不到、只能吃默认值——这是「设置了阈值却不生效」的根因。
      const settings = resolveRecordSettings(record);
      // 旁路 LLM 必须带 provider：优先复用这次对话真实用过的路由
      const route = resolveRecordRoute(record);
      const task = maybeCollect({ botId, peer, transcript, rounds: 1, settings, route });
      task.then((result) => {
        if (result && result.triggered) transcriptBuffers.delete(key);
      }).catch(() => { /* maybeCollect 内部已兜底，这里只防未处理拒绝 */ });
    } catch (err) {
      log.warn?.('memory collector.noteTurnEnd 失败: ' + errText(err));
    }
  }

  /** 等待当前所有提炼任务结束（测试/优雅停机用）。 */
  async function whenIdle() {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight.values()]);
    }
  }

  return {
    maybeCollect,
    collectNow,
    noteTurnEnd,
    whenIdle,
    isBusy,
    getRounds,
    /** 读取某 peer 的提炼状态（含 lastOutcome/lastReason/failureCount，控制台诊断用）。 */
    getState: ({ botId, peer } = {}) => {
      const owner = normalizeOwner(botId, peer);
      return owner ? readState(owner.botId, owner.peer) : null;
    },
    limits: {
      transcriptMaxChars: TRANSCRIPT_MAX_CHARS,
      maxFacts: MAX_FACTS,
      maxTokens: tokenBudget,
      timeoutMs: timeoutBudget,
      autoExtractEveryDefault: DEFAULT_AUTO_EVERY,
    },
  };
}

/* ------------------------------ 纯函数（可单测） ------------------------------ */

/**
 * 读取 settings.memory.*：兼容三种 settings 形态——
 * 1) 已合成的嵌套设置对象 { memory: { autoExtractEvery } }；
 * 2) config store（有 getEffectiveSettings / forPeer / get 方法）；
 * 3) 扁平点号键 { 'memory.autoExtractEvery': 10 }。
 */
/**
 * 归一化模型路由：provider 与 model 必须同时非空才算有效。
 * @param {object|null} value
 * @returns {{provider:string, model:string}|null}
 */
export function normalizeRoute(value) {
  if (!value || typeof value !== 'object') return null;
  const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
  const model = typeof value.model === 'string' ? value.model.trim() : '';
  if (provider === '' || model === '') return null;
  return { provider, model };
}

/**
 * 设置里的独立记忆提炼模型路由（memory.extractProvider / memory.extractModel）。
 * 同时非空时覆盖对话模型路由，留空则返回 null 沿用默认回落链。
 */
export function resolveExtractModelRoute(owner, settings) {
  const bag = resolveSettingsBag(settings, owner?.botId || '', owner?.peer || '');
  const mem = bag && typeof bag.memory === 'object' && bag.memory !== null ? bag.memory : {};
  return normalizeRoute({
    provider: mem.extractProvider === undefined ? bag['memory.extractProvider'] : mem.extractProvider,
    model: mem.extractModel === undefined ? bag['memory.extractModel'] : mem.extractModel,
  });
}

/**
 * 设置里的 model.provider / model.model（配置档可覆盖）。
 * @param {{botId:string, peer:string}} owner
 * @param {object} [settings]
 * @returns {{provider:string, model:string}|null}
 */
function resolveSettingsModelRoute(owner, settings) {
  const bag = resolveSettingsBag(settings, owner.botId, owner.peer);
  const model = bag && typeof bag.model === 'object' && bag.model !== null ? bag.model : {};
  return normalizeRoute({
    provider: model.provider === undefined ? bag['model.provider'] : model.provider,
    model: model.model === undefined ? bag['model.model'] : model.model,
  });
}

/**
 * 从 record 里解析「这次对话实际用的模型路由」。
 *
 * 为什么必须这么做：旁路 oneShot 调 llm.stream() 时必须显式给 provider，
 * 否则报 `no adapter registered for provider "undefined"`——这正是自动提炼长期
 * 0 入库的真凶（P0 可观测性上线后才暴露出来）。
 *
 * DSH 自己的做法也是「复用最近一次请求的路由」（见 dsh-session-title-llm 的
 * request.route）。这里读 agent.session.requestHeader().config，拿到的就是
 * agent 刚刚真实用过的 provider/model，天然跟设置保持一致。
 *
 * @param {object} record BotRuntime 会话记录
 * @returns {{provider:string, model:string}|null}
 */
export function resolveRecordRoute(record) {
  try {
    const agent = record && typeof record === 'object' ? record.agent : null;
    const session = agent && agent.session;
    if (!session || typeof session.requestHeader !== 'function') return null;
    const header = session.requestHeader();
    const config = header && header.config;
    if (!config || typeof config !== 'object') return null;
    const provider = typeof config.provider === 'string' ? config.provider.trim() : '';
    const model = typeof config.model === 'string' ? config.model.trim() : '';
    if (provider === '' || model === '') return null;
    return { provider, model };
  } catch {
    return null;
  }
}

/**
 * 把 record.settings 归一成对象。
 * BotRuntime 的 record.settings 是函数（延迟读 peer 级设置），v1 遗留的是对象，
 * 两种形态都要支持；取不到或抛错一律返回 undefined（由 readMemorySettings 走默认值）。
 * @param {object} record
 * @returns {object|undefined}
 */
export function resolveRecordSettings(record) {
  const raw = record && typeof record === 'object' ? record.settings : undefined;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'function') {
    try {
      const value = raw();
      return value && typeof value === 'object' ? value : undefined;
    } catch {
      return undefined;
    }
  }
  return typeof raw === 'object' ? raw : undefined;
}

export function readMemorySettings(settings, { botId = '', peer = '' } = {}) {
  const bag = resolveSettingsBag(settings, botId, peer);
  const section = bag && typeof bag.memory === 'object' && bag.memory !== null ? bag.memory : {};
  const enabledRaw = section.enabled === undefined ? bag['memory.enabled'] : section.enabled;
  const everyRaw = section.autoExtractEvery === undefined ? bag['memory.autoExtractEvery'] : section.autoExtractEvery;
  const enabled = enabledRaw === undefined || enabledRaw === null ? true : Boolean(enabledRaw);
  const every = Number(everyRaw);
  return {
    enabled,
    autoExtractEvery: Number.isFinite(every) && every >= 0 ? Math.floor(every) : DEFAULT_AUTO_EVERY,
  };
}

/** 转录尾截断：保留最近 maxChars 个字符（码点），前面加省略标记。 */
export function tailTranscript(transcript, maxChars = TRANSCRIPT_MAX_CHARS) {
  const text = String(transcript ?? '').trim();
  const budget = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (text === '' || budget === 0) return '';
  const chars = Array.from(text);
  if (chars.length <= budget) return text;
  return '（前文已截断）\n' + chars.slice(chars.length - budget).join('');
}

/** 提炼提示词（Stage 2：带已有记忆对比，输出 {episode, ops} 结构化 JSON）。 */
export function buildCollectPrompt(transcript, { existingMemories = [], participants = [] } = {}) {
  const lines = [
    '下面是一段 QQ 对话记录。请完成两件事：',
    '1. 用一句话概括本段对话的主题与进展（写入 episode；若全是寒暄无实质内容可留空串）。',
    '2. 对照「已有相关记忆」，给出最多 8 条记忆变更操作（ops）：',
    '   - add：新增一条值得长期记住的稳定事实（身份、偏好、关系、约定、长期设定、重要事件）；',
    '   - update：当某条已有记忆的状态/内容发生变化时，用其 id 原地更新，不要重复 add；',
    '   - delete：当某条已有记忆已明确过时或与最新事实矛盾时，用其 id 软归档删除；',
    '   - 与已有记忆重复的事实不要重复输出。',
    '不要抽取：工具/插件/模型/接口/网络/配置的临时故障或状态（如「生图不可用」「某功能报错」「工具挂了」「unknown tool」「路由没刷」）、助手自我诊断与调试过程、系统内部实现细节、一次性技术异常。',
    '',
    '请严格输出单个 JSON 对象，不要 markdown 代码块、不要任何解释：',
    '{"episode":"本段对话一句话总结","topics":["关键词"],"ops":[{"op":"add","text":"一句话事实","kind":"fact","subject":"群友昵称或留空","importance":3,"ttlDays":null}]}',
    '其中：op 取 add/update/delete（update 与 delete 必须带已有记忆的整数 id）；kind 只能取：fact/preference/event/relation/other；importance 取 1-5（5 最高）；临时安排可设 ttlDays（天数，永久为 null）。',
  ];
  if (Array.isArray(participants) && participants.length > 0) {
    lines.push('');
    lines.push('本段参与者（写 subject 时请直接用这些昵称）：');
    lines.push(participants.map((p) => '- ' + p.name).join('\n'));
  }
  if (Array.isArray(existingMemories) && existingMemories.length > 0) {
    lines.push('');
    lines.push('已有相关记忆（仅可对下列 id 执行 update / delete）：');
    for (const m of existingMemories) {
      lines.push(`[#${m.id}] (${m.kind || 'fact'}, imp=${m.importance ?? 3}) ${m.text}`);
    }
  }
  lines.push('');
  lines.push('对话记录：');
  lines.push('"""');
  lines.push(String(transcript ?? ''));
  lines.push('"""');
  return lines.join('\n');
}

/**
 * 解析 Stage 2 结构化提炼输出 `{ episode, topics, ops }`，弱模型回退到旧版 `parseFacts`（仅 add）。
 * 区分：合法结构化空结果（malformed=false） vs 明显非 JSON 乱码（malformed=true）。
 */
export function parseCollectOutput(raw, { maxFacts = MAX_FACTS, allowedIds = null } = {}) {
  const limit = clampInt(maxFacts, MAX_FACTS, 1, 50);
  const text = String(raw ?? '')
    .replace(/^\s*```[a-z]*\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .replace(/```[a-z]*/gi, '')
    .trim();
  if (text === '') return { episode: '', topics: [], ops: [], malformed: true, format: 'empty' };

  const allowSet = allowedIds instanceof Set
    ? allowedIds
    : (Array.isArray(allowedIds) ? new Set(allowedIds.map((v) => Number(v))) : null);

  const whole = tryParseJson(text) || tryParseJson(extractJsonObject(text));
  if (whole && typeof whole === 'object' && !Array.isArray(whole) && (Array.isArray(whole.ops) || typeof whole.episode === 'string')) {
    const rawEpisode = typeof whole.episode === 'string' ? collapseWhitespace(whole.episode) : '';
    const episode = rawEpisode.length >= 2 && !isTransientToolNoise(rawEpisode)
      ? truncateChars(rawEpisode, MAX_EPISODE_CHARS)
      : '';
    const topics = Array.isArray(whole.topics)
      ? whole.topics.map((t) => collapseWhitespace(t)).filter((t) => t.length >= 1).slice(0, 6)
      : [];
    const ops = [];
    const seenAdd = new Set();
    const seenTarget = new Set();
    for (const item of Array.isArray(whole.ops) ? whole.ops : []) {
      if (ops.length >= limit || !item || typeof item !== 'object') continue;
      const opType = String(item.op || 'add').trim().toLowerCase();
      if (opType === 'delete') {
        const id = Number(item.id);
        if (!Number.isInteger(id) || id <= 0) continue;
        if (allowSet && !allowSet.has(id)) continue;
        if (seenTarget.has('del:' + id)) continue;
        seenTarget.add('del:' + id);
        ops.push({ op: 'delete', id });
        continue;
      }
      const value = typeof item.text === 'string' ? item.text : (typeof item.fact === 'string' ? item.fact : '');
      const cleaned = collapseWhitespace(value);
      if (cleaned.length < 2 || isTransientToolNoise(cleaned)) continue;
      const clipped = truncateChars(cleaned, MAX_FACT_TEXT_CHARS);
      const kind = normalizeKind(item.kind);
      const importanceRaw = Number(item.importance);
      const importance = Number.isFinite(importanceRaw) ? Math.max(1, Math.min(5, Math.round(importanceRaw))) : undefined;
      const ttlRaw = Number(item.ttlDays);
      const ttlDays = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.min(3650, Math.round(ttlRaw)) : undefined;
      const subject = typeof item.subject === 'string' ? collapseWhitespace(item.subject) : '';
      const subjectId = typeof item.subjectId === 'string' ? item.subjectId.trim() : '';
      const clearSubject = item.subject === null || item.subjectId === null || item.clearSubject === true;
      const scopeRaw = typeof item.scope === 'string' ? item.scope.trim().toLowerCase() : '';
      // 自动提炼默认 peer 作用域，绝不允许模型擅自把群聊事实提升成全 bot 广播
      const scope = scopeRaw === 'user' ? 'user' : 'peer';

      if (opType === 'update') {
        const id = Number(item.id);
        if (!Number.isInteger(id) || id <= 0) continue;
        if (allowSet && !allowSet.has(id)) continue;
        if (seenTarget.has('upd:' + id)) continue;
        seenTarget.add('upd:' + id);
        ops.push({ op: 'update', id, text: clipped, kind, subject, subjectId, clearSubject, scope, importance, ttlDays });
      } else {
        const key = clipped.toLowerCase();
        if (seenAdd.has(key)) continue;
        seenAdd.add(key);
        ops.push({ op: 'add', text: clipped, kind, subject, subjectId, scope, importance, ttlDays });
      }
    }
    const rawOpsLen = Array.isArray(whole.ops) ? whole.ops.length : 0;
    const allOpsRejected = rawOpsLen > 0 && ops.length === 0 && episode === '';
    return { episode, topics, ops, malformed: allOpsRejected, format: 'structured' };
  }

  // 兜底兼容旧格式（单行 JSON / JSON 数组 / {facts:[]}），仅作为 add 操作
  const legacyFacts = parseFacts(text, { maxFacts: limit });
  if (legacyFacts.length > 0) {
    return {
      episode: '',
      topics: [],
      ops: legacyFacts.map((f) => ({ op: 'add', text: f.text, kind: f.kind, scope: 'peer' })),
      malformed: false,
      format: 'legacy',
    };
  }
  // 合法空数组 `[]` 或 `{"facts":[]}` 不算乱码
  if (Array.isArray(whole) || (whole && typeof whole === 'object' && Array.isArray(whole.facts))) {
    return { episode: '', topics: [], ops: [], malformed: false, format: 'legacy' };
  }
  return { episode: '', topics: [], ops: [], malformed: true, format: 'malformed' };
}

/**
 * 解析模型输出为 [{text, kind}]：
 * - 容忍 markdown 代码块围栏、JSON 数组、{facts:[...]}、行首列表符号；
 * - 非法/解析失败的条目直接丢弃（整体解析失败 => []，由调用方降级为不入库）；
 * - kind 归一化到 ALLOWED_KINDS；text 压缩空白并截断到 MAX_FACT_TEXT_CHARS。
 */
export function parseFacts(raw, { maxFacts = MAX_FACTS } = {}) {
  const limit = clampInt(maxFacts, MAX_FACTS, 1, 50);
  const text = String(raw ?? '')
    .replace(/^\s*```[a-z]*\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .replace(/```[a-z]*/gi, '')
    .trim();
  if (text === '') return [];

  const collected = [];
  const seen = new Set();

  function push(item) {
    if (collected.length >= limit || !item || typeof item !== 'object') return;
    const value = typeof item.text === 'string' ? item.text : (typeof item.fact === 'string' ? item.fact : '');
    const cleaned = collapseWhitespace(value);
    if (cleaned.length < 2) return;
    // 故障噪声兜底：提示词可能仍会漏出「助手生图功能报错」这类临时技术状态，
    // 它们会污染召回、让模型误以为某个能力长期不可用（线上真实事故）。
    if (isTransientToolNoise(cleaned)) return;
    const clipped = truncateChars(cleaned, MAX_FACT_TEXT_CHARS);
    const dedupeKey = clipped.toLowerCase();
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    collected.push({ text: clipped, kind: normalizeKind(item.kind) });
  }

  // 1) 整段是 JSON：数组 / {facts:[]} / 单个对象
  const whole = tryParseJson(text);
  if (whole && typeof whole === 'object') {
    if (Array.isArray(whole)) {
      for (const item of whole) push(item);
      if (collected.length > 0) return collected;
    } else if (Array.isArray(whole.facts)) {
      for (const item of whole.facts) push(item);
      if (collected.length > 0) return collected;
    } else if (typeof whole.text === 'string' || typeof whole.fact === 'string') {
      push(whole);
      return collected;
    }
  }

  // 2) 每行一条 JSON（可能带 "- " 前缀）
  for (const line of text.split('\n')) {
    if (collected.length >= limit) break;
    const stripped = line.trim().replace(/^[-*•\d.、)\s]+/, '');
    if (stripped === '') continue;
    const objectText = extractJsonObject(stripped);
    if (objectText === '') continue;
    push(tryParseJson(objectText));
  }
  return collected;
}

/**
 * 「工具/系统临时故障」类噪声判定（纯函数）。
 *
 * 背景：自动提炼会把「助手生图工具报错、路由没刷新」写进长期记忆，之后每次召回
 * 都在告诉模型「这个能力是坏的」，模型就会主动拒绝调用。技术故障是一次性状态，
 * 不属于长期事实——除了提示词约束，入库前再兜底过滤一层。
 *
 * 判定条件：同时出现「系统/工具类主语」和「故障类谓语」。只出现一个词（如
 * 「助手在群内提供生图功能」）不算噪声；unknown tool 之类关键字直接算噪声。
 * @param {string} text
 * @returns {boolean}
 */
const NOISE_SUBJECT = /(工具|功能|接口|路由|插件|服务|模型|配置|能力|系统|助手|bot|网关|网络|脚本|进程|端口)/i;
const NOISE_FAILURE = /(报错|失败|不可用|挂了|坏了|故障|无响应|未修复|修好|异常|超时|没挂|没装|未装|不存在|未刷新|没刷新|不生效|未生效|中断|崩溃|unknown\s*tool)/i;

export function isTransientToolNoise(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (value.trim() === '') return false;
  if (/unknown\s*tool/i.test(value)) return true;
  return NOISE_SUBJECT.test(value) && NOISE_FAILURE.test(value);
}

/* ------------------------------ 内部工具 ------------------------------ */

function resolveSettingsBag(settings, botId, peer) {
  if (!settings || typeof settings !== 'object') return {};
  try {
    if (typeof settings.getEffectiveSettings === 'function') return settings.getEffectiveSettings(botId, peer) || {};
    if (typeof settings.forPeer === 'function') return settings.forPeer(peer) || {};
    if (typeof settings.get === 'function') return settings.get() || {};
  } catch {
    return {};
  }
  return settings;
}

function normalizeOwner(botId, peer) {
  const owner = {
    botId: String(botId ?? '').trim(),
    peer: String(peer ?? '').trim(),
  };
  return owner.botId !== '' && owner.peer !== '' ? owner : null;
}

function isTokenExhaustedResult(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.emptyReason === 'reasoning-exhausted' || result.emptyReason === 'max-tokens') return true;
  const stop = result.stopReason || (result.finish && (result.finish.kind || result.finish.stopReason)) || '';
  return stop === 'max-tokens' || stop === 'max_tokens' || stop === 'length';
}

function formatLlmErrorReason(generated) {
  const base = (generated && generated.error) || '模型未返回可用文本';
  const stop = (generated && (generated.stopReason || (generated.finish && (generated.finish.kind || generated.finish.stopReason)))) || '';
  if (stop && !base.includes('stopReason=')) {
    return base + '（stopReason=' + stop + '）';
  }
  return base;
}

function normalizeState(value) {
  const source = value && typeof value === 'object' ? value : {};
  const rounds = Math.floor(Number(source.rounds));
  const lastRunAt = Number(source.lastRunAt);
  const lastSaved = Number(source.lastSaved);
  const lastFacts = Math.floor(Number(source.lastFacts));
  const failureCount = Math.floor(Number(source.failureCount));
  const lastCollectedMsgId = Math.floor(Number(source.lastCollectedMsgId));
  const lastCollectedMsgOffset = Math.floor(Number(source.lastCollectedMsgOffset));
  return {
    rounds: Number.isFinite(rounds) && rounds > 0 ? rounds : 0,
    lastRunAt: Number.isFinite(lastRunAt) && lastRunAt > 0 ? lastRunAt : null,
    lastSaved: Number.isFinite(lastSaved) && lastSaved >= 0 ? Math.floor(lastSaved) : 0,
    // P0：最近一次提炼的结局，控制台与排查用
    lastOutcome: typeof source.lastOutcome === 'string' ? source.lastOutcome : '',
    lastReason: typeof source.lastReason === 'string' ? source.lastReason : '',
    lastFacts: Number.isFinite(lastFacts) && lastFacts > 0 ? lastFacts : 0,
    failureCount: Number.isFinite(failureCount) && failureCount > 0 ? failureCount : 0,
    lastCollectedMsgId: Number.isFinite(lastCollectedMsgId) && lastCollectedMsgId > 0 ? lastCollectedMsgId : 0,
    lastCollectedMsgOffset: Number.isFinite(lastCollectedMsgOffset) && lastCollectedMsgOffset > 0 ? lastCollectedMsgOffset : 0,
  };
}

function parseJson(value) {
  if (typeof value !== 'string' || value === '') return {};
  try { return JSON.parse(value); } catch { return {}; }
}

function normalizeKind(kind) {
  const raw = String(kind ?? '').trim().toLowerCase();
  if (ALLOWED_KINDS.includes(raw)) return raw;
  return KIND_ALIASES[raw] || 'fact';
}

function collapseWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function truncateChars(value, maxChars) {
  const chars = Array.from(String(value ?? ''));
  if (chars.length <= maxChars) return chars.join('');
  return chars.slice(0, maxChars).join('');
}

function extractJsonObject(line) {
  const start = line.indexOf('{');
  if (start < 0) return '';
  const end = line.lastIndexOf('}');
  if (end <= start) return '';
  return line.slice(start, end + 1);
}

function tryParseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function clampInt(value, fallback, min, max) {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num) || num < min) return fallback;
  return Math.min(num, max);
}

function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

export default createMemoryCollector;
