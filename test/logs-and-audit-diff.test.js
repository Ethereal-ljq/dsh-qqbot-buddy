/**
 * test/logs-and-audit-diff.test.js —— 日志与诊断统一改造专项测试：
 *  1. v18 迁移 job_runs 表、recordJobRun / listJobRuns（含 failed 筛选）与保留期清理；
 *  2. 记忆提炼（自动/手动、成功/失败/翻倍重试/无新消息）持久化写入 job_runs 与诊断字段；
 *  3. 向量回填成功/失败写入 job_runs；
 *  4. GET /api/logs/jobs 筛选接口；
 *  5. 审计结构化变更前后 Diff（profile/settings/memory/bot）及密钥字段严格脱敏（绝不把明文落进 audit 表）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, migrate } from '../lib/core/db.js';
import { MIGRATIONS } from '../lib/core/migrations.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { createMessagesStore } from '../lib/core/messages/store.js';
import { createMemoryCollector } from '../lib/core/memory/collect.js';
import { createMemoryVectorIndex } from '../lib/core/memory/vectors.js';
import { recordJobRun, listJobRuns, cleanupExpiredJobRuns } from '../lib/core/job-runs.js';
import { routes as logsRoutes } from '../lib/console/api/logs.js';
import { routes as profileRoutes } from '../lib/console/api/profiles.js';
import { routes as memoryRoutes } from '../lib/console/api/memories.js';
import { routes as botRoutes } from '../lib/console/api/bots.js';
import { SECRET_MASK } from '../lib/core/config/schema.js';

function makeDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-logs-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'test.db'));
  t.after(() => db.close());
  migrate(db, MIGRATIONS);
  return { db, dir };
}

function findRoute(routes, method, routePath) {
  const found = routes.find((r) => r.method === method && r.path === routePath);
  assert.ok(found, 'missing route ' + method + ' ' + routePath);
  return found.handler;
}

test('v18 job_runs：持久化写入、多维筛选（含 failed）与按保留期清理', (t) => {
  const { db } = makeDb(t);
  const now = 1_700_000_000_000;

  recordJobRun(db, {
    at: now - 10 * 86400 * 1000,
    job: 'memory-collect',
    botId: 'b1',
    peer: 'group:G1',
    trigger: 'auto',
    outcome: 'llm-error',
    reason: '模型超时',
    durationMs: 1200,
    summary: { route: 'openai/gpt-5' },
  });
  recordJobRun(db, {
    at: now - 1000,
    job: 'memory-collect',
    botId: 'b1',
    peer: 'group:G1',
    trigger: 'manual',
    outcome: 'saved',
    reason: '新增 2',
    durationMs: 540,
    summary: { created: 2, watermarkBefore: 10, watermarkAfter: 18 },
  });
  recordJobRun(db, {
    at: now,
    job: 'memory-cleanup',
    botId: '',
    peer: '',
    trigger: 'schedule',
    outcome: 'cleaned',
    reason: '过期情景 3',
    durationMs: 15,
    summary: { expiredEpisodes: 3 },
  });

  const allRuns = listJobRuns(db, { limit: 10 });
  assert.equal(allRuns.length, 3);
  assert.equal(allRuns[0].job, 'memory-cleanup');

  const failedOnly = listJobRuns(db, { outcome: 'failed' });
  assert.equal(failedOnly.length, 1);
  assert.equal(failedOnly[0].outcome, 'llm-error');
  assert.equal(failedOnly[0].summary.route, 'openai/gpt-5');

  const viaApi = findRoute(logsRoutes, 'GET', '/api/logs/jobs')({
    deps: { db },
    query: new URLSearchParams('bot=b1&job=memory-collect&peer=group:G1'),
  });
  assert.equal(viaApi.length, 2);

  // 清理 7 天前记录：应仅删掉 10 天前那条
  const cleaned = cleanupExpiredJobRuns({ db, retainDays: 7, now });
  assert.equal(cleaned.removed, 1);
  assert.equal(listJobRuns(db, { limit: 10 }).length, 2);
});

test('记忆提炼与向量回填自动记录 job_runs 诊断流水（含路由、水位线、操作明细与失败原因）', async (t) => {
  const { db } = makeDb(t);
  const config = createConfigStore({ db });
  const bot = config.createBot({ name: 'TestBot', appId: 'app-log-1' });
  const memory = createMemoryStore({ db });
  const messages = createMessagesStore({ db });

  messages.save({
    botId: bot.id,
    peer: 'group:G1',
    role: 'user',
    senderId: 'U1',
    senderName: '小明',
    text: '我以后只喝美式咖啡，不加糖',
  });

  let callCount = 0;
  const oneShot = {
    async generate(req) {
      callCount += 1;
      if (callCount === 1) {
        // 首次模拟推理耗尽触发翻倍重试
        return { ok: false, error: '推理耗尽预算', emptyReason: 'reasoning-exhausted', stopReason: 'length' };
      }
      if (callCount === 2) {
        return {
          ok: true,
          text: JSON.stringify({
            episode: '小明说明了自己只喝无糖美式咖啡的习惯',
            topics: ['咖啡'],
            ops: [{ op: 'add', kind: 'preference', text: '小明只喝无糖美式咖啡', importance: 3 }],
          }),
          stopReason: 'stop',
        };
      }
      return { ok: false, error: '上游 503 服务不可用' };
    },
  };

  const collector = createMemoryCollector({ memory, oneShot, db, messages });
  const r1 = await collector.collectNow({
    botId: bot.id,
    peer: 'group:G1',
    route: { provider: 'deepseek', model: 'deepseek-reasoner' },
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.created, 1);

  // 再次手动触发无新消息，也应落入流水
  const r2 = await collector.collectNow({
    botId: bot.id,
    peer: 'group:G1',
    route: { provider: 'deepseek', model: 'deepseek-reasoner' },
  });
  assert.equal(r2.reason, 'no-new-messages');

  // 新来一条消息但模型报错，也应记下 llm-error 流水
  messages.save({
    botId: bot.id,
    peer: 'group:G1',
    role: 'user',
    senderId: 'U1',
    senderName: '小明',
    text: '周末要去爬香山',
  });
  const r3 = await collector.collectNow({
    botId: bot.id,
    peer: 'group:G1',
    route: { provider: 'deepseek', model: 'deepseek-reasoner' },
  });
  assert.equal(r3.ok, false);

  const collectRuns = listJobRuns(db, { botId: bot.id, job: 'memory-collect' });
  assert.equal(collectRuns.length, 3);
  // 最新一条是 llm-error
  assert.equal(collectRuns[0].outcome, 'llm-error');
  assert.match(collectRuns[0].reason, /503/);
  // 第二条是 no-new-messages
  assert.equal(collectRuns[1].outcome, 'no-new-messages');
  // 第一条是 saved，记录了翻倍重试、水位线推进、路由与抽取明细
  const savedRun = collectRuns[2];
  assert.equal(savedRun.outcome, 'saved');
  assert.equal(savedRun.trigger, 'manual');
  assert.equal(savedRun.summary.route, 'deepseek/deepseek-reasoner');
  assert.equal(savedRun.summary.retriedBudget, true);
  assert.equal(savedRun.summary.created, 1);
  assert.ok(savedRun.summary.watermarkAfter > 0);
  assert.equal(savedRun.summary.episodeSaved, true);
  assert.equal(savedRun.summary.items.length, 1);
  assert.match(savedRun.summary.items[0].text, /美式咖啡/);

  // 向量回填成功与失败也应写入 job_runs
  const vectors = createMemoryVectorIndex({
    db,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() { return { data: [{ index: 0, embedding: [0.6, 0.8] }] }; },
    }),
  });
  const bf = await vectors.backfill({
    botId: bot.id,
    peerScope: 'group:G1',
    settings: { embedding: { enabled: true, baseUrl: 'https://emb.example/v1', model: 'bge-m3', apiKey: 'sk-test' } },
  });
  assert.equal(bf.ok, true);
  assert.equal(bf.embedded, 1);
  const bfRuns = listJobRuns(db, { botId: bot.id, job: 'memory-backfill' });
  assert.equal(bfRuns.length, 1);
  assert.equal(bfRuns[0].outcome, 'saved');
  assert.equal(bfRuns[0].summary.embedded, 1);
  assert.equal(bfRuns[0].summary.model, 'bge-m3');
});

test('审计日志结构化 Diff：记录变更前后内容且严格脱敏密钥字段', async (t) => {
  const { db } = makeDb(t);
  const config = createConfigStore({ db });
  const memory = createMemoryStore({ db });
  const bot = config.createBot({ name: 'OldBotName', appId: 'app-1', appSecret: 'sec-OLD-PLAIN' });
  const prof = config.listProfiles(bot.id)[0];
  const deps = { db, config, memory };

  // 1) profile.update：修改普通字段 + 密钥字段，验证 Diff 含前后值且密钥绝不落明文
  await findRoute(profileRoutes, 'PATCH', '/api/profiles/:id')({
    deps,
    params: { id: prof.id },
    body: {
      name: 'RenamedProfile',
      data: {
        memory: { autoExtractEvery: 5 },
        embedding: { enabled: true, baseUrl: 'https://emb.example/v1', apiKey: 'sk-SUPER-SECRET-VALUE', model: 'bge-m3' },
      },
    },
  });

  // 2) bot.update：修改名称与 appSecret，appSecret 必须脱敏
  await findRoute(botRoutes, 'PATCH', '/api/bots/:id')({
    deps,
    params: { id: bot.id },
    body: { name: 'NewBotName', appSecret: 'sec-NEW-PLAIN-999' },
  });

  // 3) memory.update + memory.remove：修改与删除前的内容均能在审计里回溯
  const saved = memory.save({ botId: bot.id, peer: 'group:G1', kind: 'fact', text: '原始事实正文A' });
  await findRoute(memoryRoutes, 'PUT', '/api/memories/:id')({
    deps,
    params: { id: String(saved.id) },
    query: new URLSearchParams('bot=' + bot.id),
    body: { text: '修改后的事实正文B', importance: 4 },
  });
  await findRoute(memoryRoutes, 'DELETE', '/api/memories/:id')({
    deps,
    params: { id: String(saved.id) },
    query: new URLSearchParams('bot=' + bot.id),
  });

  const rows = config.listAudit({ limit: 50 });
  const joinedAll = rows.map((r) => String(r.detail || '')).join('\n');
  assert.equal(joinedAll.includes('sk-SUPER-SECRET-VALUE'), false, 'embedding.apiKey 明文绝不能写入 audit 表');
  assert.equal(joinedAll.includes('sec-OLD-PLAIN'), false, '旧 appSecret 明文绝不能写入 audit 表');
  assert.equal(joinedAll.includes('sec-NEW-PLAIN-999'), false, '新 appSecret 明文绝不能写入 audit 表');

  const profAudit = rows.find((r) => r.kind === 'profile.update');
  assert.ok(profAudit);
  const profDetail = JSON.parse(profAudit.detail);
  const nameChange = profDetail.changes.find((c) => c.field === 'name');
  assert.equal(nameChange.after, 'RenamedProfile');
  const keyChange = profDetail.changes.find((c) => c.field === 'embedding.apiKey');
  assert.ok(keyChange);
  assert.equal(keyChange.after, SECRET_MASK);

  const memUpdate = rows.find((r) => r.kind === 'memory.update');
  const memUpdateDetail = JSON.parse(memUpdate.detail);
  const textChange = memUpdateDetail.changes.find((c) => c.field === 'text');
  assert.equal(textChange.before, '原始事实正文A');
  assert.equal(textChange.after, '修改后的事实正文B');

  const memRemove = rows.find((r) => r.kind === 'memory.remove');
  const memRemoveDetail = JSON.parse(memRemove.detail);
  const removedText = memRemoveDetail.changes.find((c) => c.field === 'text');
  assert.equal(removedText.before, '修改后的事实正文B');
  assert.equal(removedText.after, null);
});
