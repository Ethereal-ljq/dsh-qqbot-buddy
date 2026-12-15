/** 单机共享 SQLite 的日报占用。只在同步状态转换时持有写事务。 */
import { randomUUID } from 'node:crypto';
import { readlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { all, get, run, withTx } from '../db.js';

const prefix = 'daily-report:';
const host = hostname();
function pidNamespace() {
  if (process.platform !== 'linux') return 'local';
  try { return readlinkSync('/proc/self/ns/pid'); } catch { return ''; }
}
const namespace = pidNamespace();

function exited(owner) {
  if (!host || owner.host !== host || !namespace || owner.namespace !== namespace
    || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid === process.pid) return false;
  try { process.kill(owner.pid, 0); } catch (err) { return err.code === 'ESRCH'; }
  return false;
}

export function createClaims(db, { recordRun, readRow }) {
  function busy({ botId, peer, day }) {
    return !!get(db, 'SELECT 1 FROM job_state WHERE bot_id=? AND peer=? AND job=?', botId, peer, prefix + day);
  }

  function claimRun(entry) {
    const { botId, peer, summary } = entry;
    const job = prefix + summary.day;
    const owner = { pid: process.pid, host, namespace, id: randomUUID(), entry };
    let value = JSON.stringify(owner);
    const acquired = run(db, `INSERT INTO job_state(bot_id,peer,job,value,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(bot_id,peer,job) DO NOTHING`, botId, peer, job, value, Date.now());
    if (!acquired.changes) return null;
    return {
      sending(markPending) {
        const next = JSON.stringify(owner);
        withTx(db, () => {
          const result = run(db, 'UPDATE job_state SET value=?, updated_at=? WHERE bot_id=? AND peer=? AND job=? AND value=?',
            next, Date.now(), botId, peer, job, value);
          if (!result.changes || !markPending()) throw new Error('无法登记日报投递');
        });
        value = next;
      },
      finish(result) {
        withTx(db, () => {
          const removed = run(db, 'DELETE FROM job_state WHERE bot_id=? AND peer=? AND job=? AND value=?',
            botId, peer, job, value);
          if (removed.changes && result) recordRun(result);
        });
      },
    };
  }

  function recoverRuns() {
    const rows = all(db, "SELECT bot_id,peer,job,value FROM job_state WHERE job GLOB 'daily-report:*'");
    for (const row of rows) {
      let owner;
      try { owner = JSON.parse(row.value); } catch { continue; }
      const entry = owner?.entry;
      if (!entry?.summary || entry.botId !== row.bot_id || entry.peer !== row.peer
        || prefix + entry.summary.day !== row.job || !exited(owner)) continue;
      // 多个宿主可同时扫到退出记录，只有删掉原值的连接补记流水。
      withTx(db, () => {
        const removed = run(db, 'DELETE FROM job_state WHERE bot_id=? AND peer=? AND job=? AND value=?',
          row.bot_id, row.peer, row.job, row.value);
        if (!removed.changes) return;
        let outcome = 'interrupted';
        if (entry.summary.delivery === 'unknown') {
          const report = readRow(entry.botId, entry.peer, entry.summary.day);
          if (report?.error?.startsWith('投递失败:')) {
            entry.summary.delivery = 'failed';
            outcome = 'delivery-failed';
          } else if (report?.delivered && !/^UNKNOWN_DELIVERY\b/.test(report.error)) {
            entry.summary.delivery = outcome = 'delivered';
          } else {
            outcome = 'delivery-unknown';
          }
        }
        if (!recordRun({ ...entry, outcome, reason: 'process-exited' })) throw new Error('无法恢复日报流水');
      });
    }
  }

  return { claimRun, recoverRuns, busy };
}
