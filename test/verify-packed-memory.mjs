// node test/verify-packed-memory.mjs <本地预检包解压后的 package 目录>
// 直接加载包内模块，内存 SQLite + 本地向量响应，不借用仓库 node_modules。
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.argv[2]) throw Error('请指定本地预检包目录');
const load = name => import(pathToFileURL(resolve(process.argv[2], 'lib/core', name + '.js')));
const [{ openDb }, { createMemoryStore }, { createMemoryVectorIndex }, { startMaintenanceScheduler }, { listJobRuns }] =
  await Promise.all(['db', 'memory/store', 'memory/vectors', 'maintenance', 'job-runs'].map(load));
const db = openDb(':memory:');
const memory = createMemoryStore({ db });
const botId = 'reading';
const peer = 'group:club';
const settings = { embedding: { enabled: true, model: 'demo', baseUrl: 'http://127.0.0.1:1/v1' } };
const old = '过期的周末活动安排';
const keep = '读书会借阅登记流程';
const requests = [];
const vectors = createMemoryVectorIndex({ db, memory, fetchImpl: async (_url, init) => {
  const inputs = [JSON.parse(init.body).input].flat();
  requests.push(...inputs);
  return { ok: true, status: 200, json: async () => ({ data: inputs.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) }) };
} });
const search = async () => (await vectors.searchSimilar({ botId, peerScope: peer, query: '活动', settings }))
  .map(row => row.text).sort();
try {
  db.prepare('INSERT INTO bots(id,name,enabled,created_at,updated_at) VALUES(?,?,0,1,1)').run(botId, botId);
  const now = Date.now();
  memory.save({ botId, peer, text: old, expiresAt: now + 3600000 });
  memory.save({ botId, peer, text: keep, source: 'manual' });
  memory.save({ botId, peer: 'c2c:reader', text: '私聊专属' });
  const result = await vectors.backfill({ botId, peerScope: peer, settings, trigger: 'manual' });
  assert.equal(result.embedded, 2, result.error);
  assert.deepEqual(await search(), [old, keep].sort());
  // 仅将维护时钟前移，让仍在向量缓存中的记忆到期。查询时钟不变，避免仅靠查询过滤通过。
  const stop = startMaintenanceScheduler({ db, now: () => now + 7200000, onMemorySweep: () => vectors.invalidate() });
  stop();
  assert.deepEqual(await search(), [keep]);
  assert.ok(!requests.includes('私聊专属'));
  const [cleanup] = listJobRuns(db, { job: 'memory-cleanup' });
  assert.equal(cleanup.outcome, 'cleaned');
  assert.equal(cleanup.summary.expiredMemories, 1);
  assert.equal(cleanup.botId, '');
  const [backfill] = listJobRuns(db, { job: 'memory-backfill', botId, peer, outcome: 'saved' });
  assert.equal(backfill.summary.embedded, 2);
  assert.equal(backfill.summary.model, 'demo');
  assert.equal(listJobRuns(db, { botId, job: 'memory-cleanup' }).length, 0);
  assert.equal(listJobRuns(db, { job: 'daily-report' }).length, 0);
  console.log('Packed memory OK: backfill 2, expired 1, recalled 1, no private input, separate job scopes');
} finally {
  vectors.dispose();
  db.close();
}
