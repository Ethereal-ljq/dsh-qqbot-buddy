/**
 * reports/service —— 群日报服务：定时器 + 手动生成 + 主动投递 + 关系增量。
 *
 * 调度模型（刻意不用 dsh 的 schedule，那个只会往会话注入一条 user 消息）：
 *   - 每 30s 扫一次；按 peer 的生效设置（profile 级 daily.*）判断是否到点；
 *   - peer 发现来自 flow_messages（最近 36h 活跃的群），daily.peers 是过滤器；
 *   - 每天每群最多一次（daily_reports 唯一键 + 进程内 attempted 集合）；
 *   - catchUp：进程重启/错过时间点，6 小时内仍会补生成。
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { policyOf } from '../core/policy-store.js';
import { authorize } from '../core/permissions.js';
import { createTurnAuthority } from '../qq/turn-authority.js';
import { botAccess } from '../qq/bot-access.js';
import { allowsAccess } from '../qq/access.js';
import { pickBinding } from '../core/peer.js';
import { deliveryUnconfirmed, imageDeliveryUnconfirmed } from '../core/delivery.js';

import { generateDaily, localDay, dayBounds } from './daily.js';
import { getTimezone, scheduledAt as zoneScheduledAt } from './timezone.js';
import { renderCard as renderCardDefault } from './cards.js';
import { updateRelations } from './relation.js';
import { resolveTemplate } from './template-registry.js';

const TICK_MS = 30 * 1000;
/** 错过时间点后的补跑窗口。 */
const CATCH_UP_MS = 6 * 60 * 60 * 1000;
/** 默认投递窗口（未开 catchUp 时只在这个窗口内触发）。 */
const DEFAULT_WINDOW_MS = 5 * 60 * 1000;
const UNKNOWN_DELIVERY = 'UNKNOWN_DELIVERY 群日报可能已送达，请核对群消息后再决定是否重发';

function deliveryError(outcome) {
  return outcome.deliveryUnknown ? UNKNOWN_DELIVERY : '投递失败: ' + (outcome.error || 'unknown');
}

/** 'HH:MM' → 当天毫秒时间戳；非法返回 null。 */
export function parseTimeOfDay(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || '').trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return (hour * 60 + minute) * 60 * 1000;
}

/** peer 归一化：允许只写群 openid。 */
export function normalizePeer(value) {
  const text = String(value || '').trim();
  if (text === '') return '';
  return text.includes(':') ? text : 'group:' + text;
}

/**
 * 按 daily.visualMode / daily.visualMood 决定是否强制氛围。
 *   auto   不强制（模型选，没选按高峰时段兜底）；
 *   random 从模板声明的氛围里随机一组；
 *   fixed  用指定氛围（非法/缺失回退 auto）。
 * @param {object} settings 生效设置
 * @param {{moods?: Array<{id:string}>}|null} visualConfig 模板的 visuals 声明
 * @returns {string} 合法氛围 id，或空串表示不强制
 */
export function plannedMood(settings, visualConfig) {
  const moods = visualConfig && Array.isArray(visualConfig.moods) ? visualConfig.moods : [];
  if (moods.length === 0) return '';
  const daily = (settings && settings.daily) || {};
  const mode = String(daily.visualMode || 'auto');
  const ids = moods.map((mood) => mood.id);
  if (mode === 'fixed') {
    const wanted = String(daily.visualMood || '').trim();
    return ids.includes(wanted) ? wanted : '';
  }
  if (mode === 'random') return ids[Math.floor(Math.random() * ids.length)];
  return '';
}

function scheduleComplete(report, send) {
  return report && (report.delivered || report.payload?.meta?.autoSendPaused === true || report.payload?.meta?.previouslyDelivered === true
    || report.status === 'skipped' || (!send && report.status === 'done')
    || /40034105|主动消息无权限|^UNKNOWN_DELIVERY\b/.test(report.error || ''));
}

export function createDailyService({
  runtime, config, flow, reports, oneShot, members, host, logger, now = Date.now,
  dataDir = '', workspaceRoot = '', render = renderCardDefault,
} = {}) {
  const log = logger || console;
  const attempted = new Set(); // bot|peer|day
  const running = new Set();
  // 计划不继承成员权限。按业务日取得一次执行凭据，每个异步阶段继续使用同一版本。
  function permit(botId, peer, settings, origin) {
    const policy = policyOf(settings);
    const validOrigin = () => !origin || (origin.peer === peer && origin.botId === botId && origin.current()
      && origin.permissions?.action('report.generate') !== false);
    if (!runtime?.db) return () => validOrigin();
    try {
      const state = runtime.db.prepare('SELECT mode,revision,identity_review FROM bot_policy_state WHERE bot_id=?');
      const row = state.get(botId);
      if (!row || row.identity_review || row.mode === 'suspended') return () => false;
      const scoped = botAccess(runtime.db,botId,runtime.cfg?.access);
      if (row.mode === 'legacy') {
        if (scoped.row?.value != null && !allowsAccess(scoped.effective,'group',peer.slice(6))) return () => false;
        return () => {
          const live = state.get(botId);
          return validOrigin() && live?.mode === 'legacy' && live.revision === row.revision;
        };
      }
      if (!policy || policy.revision !== row.revision || (origin && !origin.permissions)) return () => false;
      const appId = config.getBot(botId)?.appId;
      const issuer = createTurnAuthority({db:runtime.db,botId,appId,base:runtime.cfgBase,
        loaded:scoped.effective,connected:()=>true});
      const version = issuer.stamp(peer);
      return action => {
        if (!version || issuer.stamp(peer)!==version || !validOrigin()) return false;
        if (action==='report.generate') return !origin || origin.permissions.action(action);
        if (action==='report.deliver') {
          if (origin) return false;
          const transport=host?.runtimeOf?.(botId)?.transport;
          const loaded=transport?.inspectAccess?.(appId,'group',peer.slice(6));
          if (transport?.inspectAccess && !loaded?.allowed) return false;
        }
        return authorize(policy,action,{ task:action }).allowed;
      };
    } catch { return () => false; }
  }
  const runKey = (botId, peer, day) => JSON.stringify([botId, peer, day]);
  const notified = new Set(); // bot|peer|day：失败提示每群每天只发一次
  let timer = null;

  /** 当前模板声明的插画槽（meta.json 的 visuals）；没有 / 模板缺失返回 null。 */
  function visualConfigFor(templateName) {
    try {
      const entry = resolveTemplate(templateName, { dataDir });
      return entry ? entry.visuals : null;
    } catch {
      return null;
    }
  }

  function settingsFor(botId, peer) {
    try {
      return (config && typeof config.getEffectiveSettings === 'function'
        ? config.getEffectiveSettings(botId, peer)
        : {}) || {};
    } catch {
      return {};
    }
  }

  /** peer → 安全的文件名片段（group:xxx → group-xxx）。 */
  function safePeer(peer) {
    return String(peer || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'peer';
  }

  /**
   * 渲染日报卡片；失败返回 null（调用方降级为纯文本）。
   * 只在 dataDir 可用时启用，新文件按机器人与群隔离，旧图仍由报告行的 imagePath 读取。
   */
  async function maybeRenderCard({ botId, peer, day, payload, template }) {
    const name = String(template || 'journal');
    if (name === 'off' || name === '' || !dataDir || typeof render !== 'function') return null;
    if (!payload) return null;
    const owner = createHash('sha256').update(JSON.stringify([botId, peer])).digest('hex');
    const outPath = path.join(dataDir, 'reports', owner, safePeer(peer) + '-' + day + '.jpg');
    let result;
    try {
      result = await render({ payload, template: name, outPath, workspaceRoot, dataDir, logger: log });
    } catch (err) {
      result = { ok: false, reason: 'render-error', error: (err && err.message) || String(err) };
    }
    if (!result || result.ok !== true) {
      const reason = result && result.reason ? result.reason : 'unknown';
      const detail = result && result.error ? '（' + result.error + '）' : '';
      log.warn?.('日报卡片渲染失败（降级文本）: ' + reason + detail);
      return null;
    }
    try { reports.setImage?.({ botId, peer, day, imagePath: result.path }); } catch { /* 图路径写失败不影响投递 */ }
    return result.path || null;
  }

  function peerAllowed(cfg, peer) {
    const list = Array.isArray(cfg.peers) ? cfg.peers.map(normalizePeer).filter(Boolean) : [];
    return list.length === 0 || list.includes(peer);
  }

  function activeGroups(botId, at) {
    return flow.peers({ botId, since: at - 36 * 60 * 60 * 1000, limit: 200 })
      .map(item => item.peer)
      .filter(peer => String(peer).startsWith('group:'));
  }

  // 只读视图，不执行 tick、不触碰 attempted，也不将当前绑定倒推为历史执行者。
  function listPlans(botId) {
    const bot = config.getBot(botId);
    if (!bot) return null;
    const at = now();
    const today = localDay(new Date(at));
    const tomorrow = localDay(new Date(dayBounds(today).end));
    const profiles = config.listProfiles(botId);
    const items = profiles.map(profile => {
      const cfg = config.getSettingsForProfile(profile.id)?.daily;
      if (!cfg) throw new Error('读取群日报配置失败');
      const time = cfg.time || '23:30';
      const scheduled = scheduledAt(today, time);
      const enabled = cfg.enabled === true;
      const peers = new Set((cfg.peers ?? []).map(normalizePeer).filter(Boolean));
      return {
        profileId: profile.id, updatedAt: profile.updatedAt, name: profile.name, enabled, time,
        nextAt: !enabled || !bot.enabled || scheduled === null ? null
          : scheduled >= at ? scheduled : scheduledAt(tomorrow, time),
        catchUp: cfg.catchUp !== false, delivery: cfg.delivery === 'off' ? 'off' : 'proactive',
        minMessages: cfg.minMessages, template: cfg.template || 'journal',
        scopeCount: peers.size, matches: 0, cfg,
      };
    });
    const byProfile = new Map(items.map(item => [item.profileId, item]));
    // 只显示有明确触发归属的记录，不按当前绑定反查旧日报。
    for (const row of reports?.listRuns?.({ botId, limit: 200 }) ?? []) {
      const plan = byProfile.get(row.summary.profileId);
      if (plan && !plan.latest) plan.latest = { at: row.at, outcome: row.outcome, trigger: row.trigger };
    }
    try {
      // 与 resolveProfile 同用 pickBinding，批量读取一次，避免随候选数逐群查库。
      const bindings = config.listBindings(botId).filter(b => byProfile.has(b.profileId));
      const fallback = config.resolveProfile(botId, null).profile?.id;
      for (const peer of activeGroups(botId, at)) {
        const plan = byProfile.get(pickBinding(bindings, peer)?.binding.profileId ?? fallback);
        if (plan && peerAllowed(plan.cfg, peer)) {
          const settings=settingsFor(botId,peer);
          if (permit(botId,peer,settings)('report.scheduled') && !policyOf(settings)?.conversation?.pauseDaily) plan.matches++;
        }
      }
    } catch {
      for (const item of items) item.matches = null;
    }
    return {
      botId, botEnabled: bot.enabled, schedulerRunning: timer !== null,
      timezone: getTimezone() || Intl.DateTimeFormat().resolvedOptions().timeZone,
      items: items.map(({ cfg, ...plan }) => plan),
    };
  }

  async function deliver({ botId, peer, text, imagePath = '', isCurrent = () => true } = {}) {
    if (!isCurrent()) return { ok:false,error:'plan-changed' };
    const unconfirmed = { ok: false, deliveryUnknown: true, error: UNKNOWN_DELIVERY };
    const instance = host && typeof host.runtimeOf === 'function' ? host.runtimeOf(botId) : null;
    const transport = instance && instance.transport ? instance.transport : null;
    const sender = transport ? transport.messageSender : null;
    const media = transport ? transport.mediaSender : null;
    if (!sender || typeof sender.sendProactive !== 'function') {
      log.warn?.('日报投递失败：bot 传输层未就绪 (' + botId + ')');
      return { ok: false, error: 'transport-not-ready' };
    }
    const [scope, targetId] = String(peer).split(':');
    if (!scope || !targetId) return { ok: false, error: 'invalid-peer' };
    let lastError = '';
    // 有卡片优先发图；SDK 的 sendImage 需要 { localPath } 而不是裸路径
    if (imagePath && media && typeof media.sendImage === 'function') {
      try {
        const result = await media.sendImage({ scope, targetId }, { localPath: imagePath });
        if (imageDeliveryUnconfirmed(result)) return unconfirmed;
        if (result.ok !== false) return { ok: true };
        lastError = 'image: ' + (result.code || result.error || 'failed');
        log.warn?.('日报卡片发送失败（降级文本）: ' + lastError);
      } catch (err) {
        if (deliveryUnconfirmed(err)) return unconfirmed;
        lastError = 'image: ' + ((err && err.message) || String(err));
        log.warn?.('日报卡片发送异常（降级文本）: ' + lastError);
      }
    }
    if (!text) return { ok: false, error: lastError || 'no-text' };
    try {
      if (!isCurrent()) return { ok:false,error:'plan-changed' };
      const result = await sender.sendProactive({ scope, targetId }, text, { isCurrent });
      if (deliveryUnconfirmed(result) || typeof result?.ok !== 'boolean' || (!result.ok && result.partsSent > 0)) return unconfirmed;
      if (result && result.ok === true) return { ok: true };
      const textError = (result && (result.code || result.error)) || 'failed';
      log.warn?.('日报主动发送失败: ' + textError);
      return { ok: false, error: [lastError, 'text: ' + textError].filter(Boolean).join('; ') };
    } catch (err) {
      if (deliveryUnconfirmed(err)) return unconfirmed;
      const msg = (err && err.message) || String(err);
      log.warn?.('日报主动发送异常: ' + msg);
      return { ok: false, error: [lastError, 'text: ' + msg].filter(Boolean).join('; ') };
    }
  }

  /** 手动与定时都在首次 await 前占用同一业务日，直到投递和关系处理完成。 */
  async function generateNow({ botId, peer, day, force = true, send = false, reply, origin } = {}) {
    const owner = String(botId || '').trim();
    const target = normalizePeer(peer);
    if (!owner || !target) return { ok: false, reason: 'invalid-peer' };
    const date = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : localDay(new Date(now()));
    const key = runKey(owner, target, date);
    if (running.has(key)) return { ok: false, reason: 'busy' };
    reports?.recoverRuns?.();
    running.add(key);
    try {
      return await runReport({ botId: owner, peer: target, day: date, force, send, reply, origin });
    } finally {
      running.delete(key);
    }
  }

  async function runReport({ botId, peer, day, force, send, reply, scheduled = false, origin }) {
    const identity = { botId, peer, day };
    const at = now();
    const started = Date.now();
    const trigger = scheduled ? 'schedule' : reply ? 'command' : 'manual';
    const summary = { day, scheduledAt: null, profileId: null, generation: 'not-started', delivery: 'not-sent' };
    const entry = { at, botId, peer, trigger, summary };
    let claim;
    let outcome = 'error';
    let reason = '';
    try {
      const settings = settingsFor(botId, peer);
      const allowed = permit(botId,peer,settings,origin);
      const isCurrent = () => allowed(scheduled ? 'report.scheduled' : 'report.generate');
      const canDeliver = () => isCurrent() && allowed('report.deliver');
      if (!isCurrent() || (send && !scheduled && !canDeliver()) || (reply && policyOf(settings) && !origin)) {
        outcome='skipped';
        reason='plan-changed';
        return {ok:false,reason};
      }
      const cfg = settings.daily || {};
      summary.profileId = config?.resolveProfile?.(botId, peer)?.profile?.id ?? null;
      if (scheduled) {
        summary.scheduledAt = scheduledAt(day, cfg.time);
        if (!cfg.enabled || !peerAllowed(cfg, peer) || !isDue(cfg, at, day)) {
          outcome = 'skipped';
          reason = 'plan-changed';
          return { ok: false, reason };
        }
        send = cfg.delivery !== 'off';
      }
      claim = reports.claimRun?.(entry);
      if (claim === null) return { ok: false, reason: 'busy' };
      // 发现候选与拿到占用之间，其他宿主可能已投递。
      const existing = reports.get(identity);
      if (scheduled && scheduleComplete(existing, send)) {
        outcome = null;
        return { ok: false, reason: 'completed' };
      }
      if (/^UNKNOWN_DELIVERY\b/.test(existing?.error || '')) {
        outcome = reason = 'delivery-unknown';
        summary.delivery = 'unknown';
        return { ok: false, reason, deliveryUnknown: true };
      }
      const template = cfg.template || 'journal';
      const visualConfig = visualConfigFor(template);
      // 定时补投只复用明确投递失败的成品。午间预览仍在计划时段重新汇总。
      const retry = scheduled && summary.profileId && existing?.payload?.meta?.profileId === summary.profileId
        && existing.status === 'done' && existing.text && existing.error?.startsWith('投递失败:');
      const result = await generateDaily({
        ...identity, flow, reports, oneShot, settings, profileId: summary.profileId, force: retry ? false : force, logger: log,
        visualConfig, forcedMood: plannedMood(settings, visualConfig), isCurrent,
      });
      if (!isCurrent()) {
        reason='plan-changed';
        outcome='skipped';
        return {ok:false,reason};
      }
      if (!result.ok) {
        reason = result.reason || 'generation-failed';
        if (reason === 'bad-output') Object.assign(summary, result.diagnostics);
        outcome = reason === 'below-threshold' ? 'skipped' : 'error';
        summary.generation = outcome === 'skipped' ? 'skipped' : 'failed';
        if (scheduled && send) {
          if (!canDeliver() || !canSendScheduled(identity, summary)) {
            reason = 'plan-changed';
            return { ...result, reason };
          }
          await notifyFailure({ ...identity, cfg: settingsFor(botId, peer).daily, result, isCurrent:canDeliver });
        }
        return result;
      }
      summary.generation = result.reused ? 'reused' : 'generated';
      const payload = result.payload || result.report?.payload;
      const imagePath = retry && result.report?.imagePath && template !== 'off'
        ? result.report.imagePath : await maybeRenderCard({ ...identity, payload, template }) || '';
      if (imagePath) {
        result.imagePath = imagePath;
        if (result.report) result.report.imagePath = imagePath;
      }
      let delivered = false;
      if (send || reply) {
        if (!isCurrent() || (send && !canDeliver()) || (scheduled && !canSendScheduled(identity, summary)) ||
            (send && !scheduled && config?.getBot && config.getBot(botId)?.enabled !== true)) {
          outcome = 'skipped';
          reason = 'plan-changed';
          return { ...result, delivered, reason };
        }
        // 先持久化待核对状态。发出后进程退出或回执落库失败时禁止自动重发。
        summary.delivery = 'unknown';
        const markPending = () => reports.setError({ ...identity, error: UNKNOWN_DELIVERY });
        if (claim) claim.sending(markPending);
        else if (!markPending()) throw new Error('无法登记日报投递');
        outcome = 'delivery-unknown';
        const message = { botId, peer, text: result.text || result.report?.text, imagePath };
        const sent = reply ? await reply(message) : await deliver({...message,isCurrent:canDeliver});
        if (sent?.ok && !deliveryUnconfirmed(sent)) {
          if (!reports.markDelivered(identity)?.delivered) throw new Error('无法确认日报投递记录');
          delivered = true;
          summary.delivery = outcome = 'delivered';
          if (cfg.logRuns !== false) log.info?.('群日报投递完成 ' + peer + ' ' + day);
        } else if (!sent || deliveryUnconfirmed(sent) || sent.partsSent > 0) {
          result.deliveryUnknown = true;
        } else {
          reports.setError({ ...identity, error: deliveryError(sent) });
          summary.delivery = 'failed';
          outcome = /40034105|主动消息无权限/.test(sent.error || '') ? 'permission-denied' : 'delivery-failed';
          log.warn?.('群日报投递失败 ' + peer + ' ' + day + ' ' + outcome);
        }
        if (result.report) result.report = reports.get(identity);
      } else {
        outcome = 'generated';
      }
      const canUpdate = () => isCurrent() && allowed('relation.update');
      if (!result.reused && canUpdate()) await runRelations({ ...identity, settings, isCurrent:canUpdate });
      return { ...result, delivered };
    } finally {
      const result = { ...entry, outcome, reason, durationMs: Date.now() - started };
      if (claim) claim.finish(outcome ? result : null);
      else if (claim !== null) reports.recordRun?.(result);
    }
  }

  function canSendScheduled({ botId, peer, day }, summary) {
    const cfg = settingsFor(botId, peer).daily;
    return cfg?.enabled === true && cfg.delivery !== 'off' && peerAllowed(cfg, peer)
      && scheduledAt(day, cfg.time) === summary.scheduledAt
      && config.listBots().some(bot => bot.id === botId && bot.enabled === true)
      && (config.resolveProfile?.(botId, peer)?.profile?.id ?? null) === summary.profileId;
  }

  /** 失败原因里哪些值得在群里说一声（「低于阈值」是正常跳过，不算失败）。 */
  const NOTIFY_REASONS = new Set(['llm-failed', 'bad-output', 'no-llm']);

  /**
   * 生成失败时在群里回一条（daily.notifyOnFailure，默认开）。
   * 同一个群同一天只发一次，避免每次重启都刷屏；需要主动消息权限，发失败只记日志。
   */
  async function notifyFailure({ botId, peer, day, cfg, result, isCurrent } = {}) {
    const dailyCfg = cfg || {};
    if (dailyCfg.notifyOnFailure === false) return { ok: false, skipped: 'disabled' };
    if (dailyCfg.delivery === 'off') return { ok: false, skipped: 'delivery-off' };
    const reason = String((result && result.reason) || '');
    if (!NOTIFY_REASONS.has(reason)) return { ok: false, skipped: 'not-a-failure' };
    const key = runKey(botId, peer, day);
    if (notified.has(key)) return { ok: false, skipped: 'duplicate' };
    notified.add(key);
    const detail = (result && result.report && result.report.error) || reason || '未知原因';
    const text = '⚠️ 群日报生成失败（' + day + '）：' + detail + '\n修好后可以发 /daily ' + day + ' 补生成。';
    const outcome = await deliver({ botId, peer, text, isCurrent });
    if (outcome && outcome.ok === true) log.info?.('群日报失败提示已发到群 ' + peer + ' ' + day);
    else log.warn?.('群日报失败提示发送失败 ' + peer + ' ' + day + '：' + ((outcome && outcome.error) || 'unknown'));
    return outcome;
  }

  async function runRelations({ botId, peer, day, settings, isCurrent } = {}) {
    const relation = (settings && settings.relation) || {};
    if (relation.enabled !== true) return { ok: true, skipped: 'disabled', changes: [] };
    try {
      return await updateRelations({
        flow, members, oneShot, config, botId, peer, day, settings, logger: log, now, isCurrent,
      });
    } catch (err) {
      log.warn?.('关系增量失败（忽略）: ' + ((err && err.message) || String(err)));
      return { ok: false, reason: 'error', changes: [] };
    }
  }

  /** 每个 tick 做的事：发现活跃群 → 到点 → 生成 → 投递 → 关系。 */
  async function tick() {
    if (!flow || typeof flow.peers !== 'function' || !reports) return;
    const at = now();
    reports.recoverRuns?.();
    const today = localDay(new Date(at));
    // 跨午夜补跑：0–6 点之间也检查昨天（23:30 生成、进程刚好没运行的情况）
    const todayBounds = dayBounds(today);
    const aroundMidnight = at - todayBounds.start <= CATCH_UP_MS;
    const days = aroundMidnight
      ? [localDay(new Date(todayBounds.start - 1000)), today]
      : [today];
    const jobs = [];
    const bots = (() => {
      try { return (config && typeof config.listBots === 'function' ? config.listBots() : []) || []; } catch { return []; }
    })();
    for (const bot of bots) {
      if (!bot || bot.enabled !== true) continue;
      const botId = String(bot.id || '');
      if (botId === '') continue;
      let peers = [];
      try {
        peers = activeGroups(botId, at);
      } catch { peers = []; }
      for (const peer of peers) {
        const cfg = settingsFor(botId, peer).daily || {};
        if (cfg.enabled !== true) continue;
        if (!peerAllowed(cfg, peer)) continue;
        for (const day of days) {
          if (!isDue(cfg, at, day)) continue;
          const key = runKey(botId, peer, day);
          if (attempted.has(key) || running.has(key)) continue;
          let existing = null;
          try { existing = reports.get({ botId, peer, day }); } catch { continue; }
          if (scheduleComplete(existing, cfg.delivery !== 'off')) continue;
          attempted.add(key);
          running.add(key);
          jobs.push(
            Promise.resolve()
              .then(() => runReport({ botId, peer, day, scheduled: true, force: true }))
              .then(result => {
                if (result?.reason === 'plan-changed' || result?.reason === 'busy') attempted.delete(key);
                return result;
              })
              .catch((err) => { log.warn?.('日报任务失败: ' + ((err && err.message) || String(err))); return null; })
              .finally(() => running.delete(key)),
          );
        }
      }
    }
    return Promise.allSettled(jobs);
  }

  /** 某天的触发时间点（毫秒）；day 非法返回 null。 */
  function scheduledAt(day, time) {
    return zoneScheduledAt(day, time || '23:30');
  }

  /** 是否到了某天的触发窗口（catchUp 时放宽到 6 小时）。 */
  function isDue(cfg, at, day) {
    const scheduled = scheduledAt(day, cfg.time);
    if (scheduled === null) return false;
    const windowMs = cfg.catchUp === false ? DEFAULT_WINDOW_MS : CATCH_UP_MS;
    return at >= scheduled && at - scheduled <= windowMs;
  }

  /** 启动定时器；返回 stop()。 */
  function startScheduler({ intervalMs = TICK_MS } = {}) {
    if (timer !== null) return () => {};
    const run = () => { tick().catch((err) => log.warn?.('日报调度 tick 失败: ' + ((err && err.message) || String(err)))); };
    run();
    timer = setInterval(run, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    log.info?.('群日报调度已启动（每 ' + Math.round(intervalMs / 1000) + ' 秒扫描一次）');
    return () => {
      if (timer !== null) { clearInterval(timer); timer = null; }
    };
  }

  return { listPlans, generateNow, runRelations, startScheduler, deliver, tick, notifyFailure };
}

export default createDailyService;
