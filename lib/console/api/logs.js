/**
 * console/api/logs —— 后台任务持久化运行流水查询接口。
 *
 * GET /api/logs/jobs?bot=&job=&peer=&outcome=&limit=
 *   返回 SQLite `job_runs` 表中的最近记录（记忆提炼 / 向量回填 / 睡眠整理等），
 *   用于在控制台「日志与诊断 → 后台任务」回溯「为什么近期记忆未写入」。
 */
import { listJobRuns } from '../../core/job-runs.js';
import { queryInt, queryString, safeCall } from './helpers.js';

export const routes = [
  {
    method: 'GET',
    path: '/api/logs/jobs',
    handler: (ctx) => {
      const db = ctx.deps?.db;
      if (!db) return [];
      const limit = queryInt(ctx.query, 'limit', 120, { min: 1, max: 500 });
      const botId = queryString(ctx.query, 'bot') || '';
      const job = queryString(ctx.query, 'job') || '';
      const peer = queryString(ctx.query, 'peer') || '';
      const outcome = queryString(ctx.query, 'outcome') || '';
      return safeCall(
        () => listJobRuns(db, { botId, job, peer, outcome, limit }),
        [],
        (err) => ctx.logger?.warn?.('[console] 读取后台任务流水失败：' + err.message),
      );
    },
  },
];
