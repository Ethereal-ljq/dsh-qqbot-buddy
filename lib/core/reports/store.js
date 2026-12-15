/**
 * core/reports/store —— 群日报存储（daily_reports）。
 *
 * 唯一键 (bot_id, peer, day)：同一天重复生成是「覆盖更新」，天然幂等；
 * payload_json 是稳定契约，text 是纯文本版，后续卡片模板只读 payload，不需要改库。
 */
import { createClaims } from './claims.js';
import { recordJobRun, listJobRuns } from '../job-runs.js';
import { all, get as dbGet, run, withTx } from '../db.js';

const COLUMNS = `
  id,
  bot_id AS botId,
  peer,
  day,
  status,
  payload_json AS payloadJson,
  text,
  message_count AS messageCount,
  speaker_count AS speakerCount,
  error,
  delivered,
  image_path AS imagePath,
  created_at AS createdAt,
  updated_at AS updatedAt
`;

function requireValue(name, value) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  if (text === '') throw new TypeError('daily report: ' + name + ' 不能为空');
  return text;
}

function mapRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    botId: row.botId,
    peer: row.peer,
    day: row.day,
    status: row.status,
    payload: parseObject(row.payloadJson),
    text: row.text || '',
    messageCount: Number(row.messageCount) || 0,
    speakerCount: Number(row.speakerCount) || 0,
    error: row.error || '',
    delivered: Number(row.delivered) === 1,
    imagePath: row.imagePath || '',
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0,
  };
}

function parseObject(value) {
  if (typeof value !== 'string' || value === '') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function createReportStore({ db, now = Date.now } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('createReportStore: 需要由 lib/core/db.js 的 openDb() 打开的 db');
  }

  /** 新建或覆盖某天某群的报告。 */
  function save(input = {}) {
    const botId = requireValue('botId', input.botId);
    const peer = requireValue('peer', input.peer);
    const day = requireValue('day', input.day);
    const stamp = now();
    const payloadJson = JSON.stringify(input.payload && typeof input.payload === 'object' ? input.payload : {});
    const existing = readRow(botId, peer, day);
    if (!existing) {
      run(db,
        'INSERT INTO daily_reports(bot_id, peer, day, status, payload_json, text, message_count, speaker_count, error, delivered, image_path, created_at, updated_at)'
        + ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        botId, peer, day,
        String(input.status || 'done'),
        payloadJson,
        String(input.text || ''),
        Number(input.messageCount) || 0,
        Number(input.speakerCount) || 0,
        String(input.error || ''),
        input.delivered === true ? 1 : 0,
        String(input.imagePath || ''),
        stamp, stamp);
    } else {
      run(db,
        'UPDATE daily_reports SET status = ?, payload_json = ?, text = ?, message_count = ?, speaker_count = ?,'
        + ' error = ?, delivered = ?, image_path = ?, updated_at = MAX(updated_at + 1, ?) WHERE bot_id = ? AND peer = ? AND day = ?',
        String(input.status || 'done'), payloadJson, String(input.text || ''),
        Number(input.messageCount) || 0, Number(input.speakerCount) || 0,
        String(input.error || ''), input.delivered === true ? 1 : 0,
        String(input.imagePath || ''),
        stamp, botId, peer, day);
    }
    return readRow(botId, peer, day);
  }

  /** 只更新卡片图路径（渲染发生在 save 之后）。 */
  function setImage({ botId, peer, day, imagePath = '' } = {}) {
    const owner = requireValue('botId', botId);
    const key = requireValue('peer', peer);
    const date = requireValue('day', day);
    run(db, 'UPDATE daily_reports SET image_path = ?, updated_at = MAX(updated_at + 1, ?) WHERE bot_id = ? AND peer = ? AND day = ?',
      String(imagePath || ''), now(), owner, key, date);
    return readRow(owner, key, date);
  }

  /** 记录投递失败原因（保留报告内容，只更新 error）。 */
  function setError({ botId, peer, day, error = '' } = {}) {
    const owner = requireValue('botId', botId);
    const key = requireValue('peer', peer);
    const date = requireValue('day', day);
    run(db, 'UPDATE daily_reports SET error = ?, updated_at = MAX(updated_at + 1, ?) WHERE bot_id = ? AND peer = ? AND day = ?',
      String(error || '').slice(0, 300), now(), owner, key, date);
    return readRow(owner, key, date);
  }

  /** 标记投递成功/失败（避免整行重写）。 */
  function markDelivered({ botId, peer, day, delivered = true } = {}) {
    const owner = requireValue('botId', botId);
    const key = requireValue('peer', peer);
    const date = requireValue('day', day);
    run(db, `UPDATE daily_reports SET delivered = ?, updated_at = MAX(updated_at + 1, ?),
        error = CASE WHEN ? AND error LIKE 'UNKNOWN_DELIVERY%' THEN '' ELSE error END
        WHERE bot_id = ? AND peer = ? AND day = ?`,
      delivered === true ? 1 : 0, now(), delivered === true ? 1 : 0, owner, key, date);
    return readRow(owner, key, date);
  }

  function readRow(botId, peer, day) {
    return mapRow(dbGet(db,
      'SELECT ' + COLUMNS + ' FROM daily_reports WHERE bot_id = ? AND peer = ? AND day = ?',
      botId, peer, day));
  }

  /** 取某天的报告。 */
  function get({ botId, peer, day } = {}) {
    return readRow(requireValue('botId', botId), requireValue('peer', peer), requireValue('day', day));
  }

  /** 列表：按日期倒序。 */
  function list({ botId, peer = '', limit = 30, offset = 0 } = {}) {
    const owner = requireValue('botId', botId);
    const size = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 30));
    const skip = Math.max(0, Math.floor(Number(offset)) || 0);
    const key = String(peer || '').trim();
    const rows = key === ''
      ? all(db, 'SELECT ' + COLUMNS + ' FROM daily_reports WHERE bot_id = ? ORDER BY day DESC LIMIT ? OFFSET ?', owner, size, skip)
      : all(db, 'SELECT ' + COLUMNS + ' FROM daily_reports WHERE bot_id = ? AND peer = ? ORDER BY day DESC LIMIT ? OFFSET ?', owner, key, size, skip);
    return rows.map(mapRow);
  }

  /** 最近一份（给预览/调试用）。 */
  function latest({ botId, peer } = {}) {
    const owner = requireValue('botId', botId);
    const key = requireValue('peer', peer);
    return mapRow(dbGet(db,
      'SELECT ' + COLUMNS + ' FROM daily_reports WHERE bot_id = ? AND peer = ? ORDER BY day DESC LIMIT 1',
      owner, key));
  }

  function recordRun(entry) {
    return recordJobRun(db, { ...entry, job: 'daily-report' });
  }

  function listRuns({ botId, limit = 50 }) {
    return listJobRuns(db, { botId: requireValue('botId', botId), limit, job: 'daily-report' });
  }

  const claims = createClaims(db, { recordRun, readRow });

  // 不暴露正文、错误详情和本地路径。正在等待发送回执的记录还不能由人核对。
  function listPending(botId) {
    return all(db, `SELECT id, peer, day, updated_at AS updatedAt FROM daily_reports r
      WHERE bot_id=? AND (error='UNKNOWN_DELIVERY' OR error GLOB 'UNKNOWN_DELIVERY *')
        AND NOT EXISTS (SELECT 1 FROM job_state s WHERE s.bot_id=r.bot_id AND s.peer=r.peer
          AND s.job='daily-report:' || r.day)
      ORDER BY day DESC, id DESC LIMIT 50`, requireValue('botId', botId));
  }

  function review({ botId, peer, day, id, updatedAt, decision }) {
    if (!['received', 'missing'].includes(decision)) return false;
    return withTx(db, () => {
      const row = readRow(botId, peer, day);
      if (!row || row.id !== id || row.updatedAt !== updatedAt || !/^UNKNOWN_DELIVERY\b/.test(row.error)
          || claims.busy(row)) return false;
      // 未收到也不能由下一轮 tick 自动补发。仅管理员显式发送才可再次投递。
      const delivered = decision === 'received';
      const meta = { ...row.payload.meta, autoSendPaused: true };
      if (!delivered && row.delivered) meta.previouslyDelivered = true;
      save({ ...row, payload: { ...row.payload, meta }, delivered, error: '' });
      const audit = recordRun({ botId, peer, at: now(), trigger: 'review', outcome: 'confirmed-' + decision,
        summary: { day, delivery: decision, reportId: id, reviewedVersion: updatedAt } });
      if (!audit) throw new Error('无法保存日报核对流水');
      return true;
    });
  }

  return { ...claims, listPending, review, save, markDelivered, setImage, setError, get, list, latest, recordRun, listRuns };
}

export default createReportStore;
