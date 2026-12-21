/**
 * test/memory-maintenance-ui-api.test.js —— 记忆手动重提（含 forceRecent）、健康度积压计数、
 * 睡眠整理与向量增强状态/手动触发 API 测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, migrate, run } from '../lib/core/db.js';
import { MIGRATIONS } from '../lib/core/migrations.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { createMessagesStore } from '../lib/core/messages/store.js';
import { createMemoryCollector } from '../lib/core/memory/collect.js';
import { createMemoryVectorIndex } from '../lib/core/memory/vectors.js';
import { listJobRuns } from '../lib/core/job-runs.js';
import { routes as memoryRoutes } from '../lib/console/api/memories.js';
import { routes as memberRoutes } from '../lib/console/api/members.js';

function makeDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-mem-maint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDb(path.join(dir, 'test.db'));
  t.after(() => db.close());
  migrate(db, MIGRATIONS);
  return { db, dir };
}

function findRoute(method, routePath) {
  const found = memoryRoutes.find((r) => r.method === method && r.path === routePath);
  assert.ok(found, 'missing route ' + method + ' ' + routePath);
  return found.handler;
}

test('collectNow 支持失败后免粘贴重跑与 forceRecent 忽略水位线重提，且不倒退水位线', async (t) => {
  const { db } = makeDb(t);
  const config = createConfigStore({ db });
  const bot = config.createBot({ name: 'RetryBot', appId: 'app-retry-1' });
  const memory = createMemoryStore({ db });
  const messages = createMessagesStore({ db });

  messages.save({
    botId: bot.id,
    peer: 'group:G_RETRY',
    role: 'user',
    senderId: 'U1',
    senderName: '阿明',
    text: '阿明最近改用 Neovim 写 Rust 了',
  });
  messages.save({
    botId: bot.id,
    peer: 'group:G_RETRY',
    role: 'assistant',
    text: '记住了，Neovim + Rust 挺搭的',
  });

  let step = 0;
  const oneShot = {
    async generate() {
      step += 1;
      if (step === 1) {
        return { ok: false, error: '模型未返回文本' };
      }
      return {
        ok: true,
        text: JSON.stringify({
          episode: '阿明换用 Neovim 写 Rust',
          topics: ['工具'],
          ops: [
            { op: 'add', kind: 'preference', text: '阿明使用 Neovim 编写 Rust 项目', importance: 4 },
          ],
        }),
      };
    },
  };

  const collector = createMemoryCollector({ db, memory, messages, oneShot });
  const route = { provider: 'openai', model: 'gpt-test' };

  // 第 1 次失败：水位线不推进，health 应显示 failureCount=1 且 pendingMessages=2
  const r1 = await collector.collectNow({ botId: bot.id, peer: 'group:G_RETRY', route });
  assert.equal(r1.ok, false);

  const healthHandler = findRoute('GET', '/api/memories/health');
  const h1 = await healthHandler({ deps: { db }, query: new URLSearchParams('bot=' + bot.id) });
  assert.equal(h1.length, 1);
  assert.equal(h1[0].failureCount, 1);
  assert.equal(h1[0].pendingMessages, 2);
  assert.equal(h1[0].totalMessages, 2);

  // 第 2 次不传 transcript 直接重试：应从 DB 自动读出 2 条未处理消息并成功入库、清零失败计数
  const r2 = await collector.collectNow({ botId: bot.id, peer: 'group:G_RETRY', route });
  assert.equal(r2.ok, true);
  assert.equal(r2.created, 1);

  const h2 = await healthHandler({ deps: { db }, query: new URLSearchParams('bot=' + bot.id) });
  assert.equal(h2[0].failureCount, 0);
  assert.equal(h2[0].pendingMessages, 0);
  const wmAfterSuccess = h2[0].lastCollectedMsgId;
  assert.ok(wmAfterSuccess > 0);

  // 第 3 次不勾选 forceRecent：水位线已追平，返回 no-new-messages
  const r3 = await collector.collectNow({ botId: bot.id, peer: 'group:G_RETRY', route });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'no-new-messages');

  // 第 4 次勾选 forceRecent：无需粘贴文本即可重提最近对话，且水位线不倒退
  const r4 = await collector.collectNow({
    botId: bot.id,
    peer: 'group:G_RETRY',
    route,
    forceRecent: true,
    recentLimit: 20,
  });
  assert.equal(r4.ok, true);

  const h4 = await healthHandler({ deps: { db }, query: new URLSearchParams('bot=' + bot.id) });
  assert.equal(h4[0].lastCollectedMsgId, wmAfterSuccess);

  const runs = listJobRuns(db, { botId: bot.id, job: 'memory-collect', peer: 'group:G_RETRY', limit: 10 });
  assert.equal(runs[0].summary.forceRecent, true);
});

test('GET /api/memories/health 补齐消息库中尚未触发自动提炼的活跃会话', async (t) => {
  const { db } = makeDb(t);
  const config = createConfigStore({ db });
  const bot = config.createBot({ name: 'FreshBot', appId: 'app-fresh-1' });
  const messages = createMessagesStore({ db });

  messages.save({
    botId: bot.id,
    peer: 'c2c:USER_ONLY_MSG',
    role: 'user',
    senderId: 'USER_ONLY_MSG',
    text: '你好，这是第一条消息',
  });

  const healthHandler = findRoute('GET', '/api/memories/health');
  const rows = await healthHandler({ deps: { db }, query: new URLSearchParams('bot=' + bot.id) });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].peer, 'c2c:USER_ONLY_MSG');
  assert.equal(rows[0].pendingMessages, 1);
  assert.equal(rows[0].totalMessages, 1);
  assert.equal(rows[0].lastOutcome, '');
});

test('睡眠整理与向量增强状态查询及手动触发（sleep-cleanup & backfill）', async (t) => {
  const { db } = makeDb(t);
  const config = createConfigStore({ db });
  const bot1 = config.createBot({ name: 'MaintBot1', appId: 'app-m-1' });
  const bot2 = config.createBot({ name: 'MaintBot2', appId: 'app-m-2' });
  const memory = createMemoryStore({ db });

  // 在 bot1 写入 1 条活跃记忆 + 1 条已过期记忆 + 1 条 90 天前零召回低重要度 auto-collect 记忆 + 1 条过期情景
  const activeMem = memory.save({ botId: bot1.id, peer: 'group:G1', text: 'bot1 喜欢喝乌龙茶', kind: 'preference', importance: 4 });
  const expiredMem = memory.save({ botId: bot1.id, peer: 'group:G1', text: 'bot1 临时提醒已过期', kind: 'event', ttlDays: 1 });
  const staleMem = memory.save({ botId: bot1.id, peer: 'group:G1', text: 'bot1 很旧的低重要度记录', kind: 'fact', source: 'auto-collect', importance: 1 });
  const oldTs = Date.now() - 90 * 86400 * 1000;
  run(db, 'UPDATE memories SET expires_at = ? WHERE id = ?', Date.now() - 1000, expiredMem.id);
  run(db, 'UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?', oldTs, oldTs, staleMem.id);
  run(
    db,
    'INSERT INTO memory_episodes(bot_id, peer, summary, topics, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    bot1.id, 'group:G1', '过期情景', '[]', oldTs, Date.now() - 1000,
  );

  // bot2 也放一条已过期记忆，确保按 bot1 手动清理不会误伤 bot2
  const bot2Expired = memory.save({ botId: bot2.id, peer: 'group:G2', text: 'bot2 过期记录', kind: 'event' });
  run(db, 'UPDATE memories SET expires_at = ? WHERE id = ?', Date.now() - 1000, bot2Expired.id);

  // 开启 bot1 的 embedding 配置并用 mock fetch 验证手动回填
  const profile1 = config.listProfiles(bot1.id)[0];
  config.updateProfile(profile1.id, {
    data: {
      embedding: {
        enabled: true,
        baseUrl: 'https://emb.example/v1',
        model: 'text-embedding-test',
        apiKey: 'sk-test-secret',
      },
    },
  });

  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          data: body.input.map((_t, idx) => ({ index: idx, embedding: [0.6, 0.8] })),
        };
      },
    };
  };
  const memoryVectors = createMemoryVectorIndex({ db, memory, configStore: config, fetchImpl: mockFetch });
  const deps = { db, config, memory, memoryVectors };

  const maintHandler = findRoute('GET', '/api/memories/maintenance');
  const before = await maintHandler({ deps, query: new URLSearchParams('bot=' + bot1.id) });
  assert.equal(before.sleepCleanup.pending.expiredEpisodes, 1);
  assert.equal(before.sleepCleanup.pending.expiredMemories, 1);
  assert.equal(before.sleepCleanup.pending.staleCandidates, 1);
  assert.equal(before.sleepCleanup.pending.total, 3);
  assert.equal(before.embedding.enabled, true);
  assert.equal(before.embedding.configured, true);
  assert.equal(before.embedding.model, 'text-embedding-test');
  assert.equal(before.embedding.embeddedCount, 0);
  // activeMemories 含 activeMem + staleMem（expiredMem 已过期不计入活跃）
  assert.equal(before.embedding.activeMemories, 2);
  assert.equal('apiKey' in before.embedding, false);

  // 手动执行 bot1 睡眠整理
  const cleanupHandler = findRoute('POST', '/api/memories/sleep-cleanup');
  const cleanRes = await cleanupHandler({ deps, body: { botId: bot1.id } });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.expiredEpisodes, 1);
  assert.equal(cleanRes.expiredMemories, 1);
  assert.equal(cleanRes.archivedStale, 1);
  assert.equal(cleanRes.total, 3);

  // bot2 的过期记忆未被误清理
  const bot2Maint = await maintHandler({ deps, query: new URLSearchParams('bot=' + bot2.id) });
  assert.equal(bot2Maint.sleepCleanup.pending.expiredMemories, 1);

  // 手动执行 bot1 向量回填（此时仅剩 activeMem 1 条活跃记忆）
  const backfillHandler = findRoute('POST', '/api/memories/backfill');
  const bfRes = await backfillHandler({ deps, body: { botId: bot1.id } });
  assert.equal(bfRes.ok, true);
  assert.equal(bfRes.embedded, 1);
  assert.equal(bfRes.dims, 2);

  // 再次查询状态：待清理归零、向量覆盖率 1/1、最近运行记录均为 manual
  const after = await maintHandler({ deps, query: new URLSearchParams('bot=' + bot1.id) });
  assert.equal(after.sleepCleanup.pending.total, 0);
  assert.equal(after.sleepCleanup.lastRun.trigger, 'manual');
  assert.equal(after.sleepCleanup.lastRun.outcome, 'cleaned');
  assert.equal(after.embedding.activeMemories, 1);
  assert.equal(after.embedding.embeddedCount, 1);
  assert.equal(after.embedding.pendingCount, 0);
  assert.equal(after.embedding.lastRun.trigger, 'manual');
  assert.equal(after.embedding.lastRun.outcome, 'saved');
  assert.ok(activeMem.id > 0);
});

test('记忆提炼独立模型覆盖（memory.extractProvider/Model）优先于对话模型，并可通过 /api/memories/prompt 与 /api/members/relation-prompt 查看提示词', async (t) => {
  const { db } = makeDb(t);
  const config = createConfigStore({ db });
  const bot = config.createBot({ name: 'PromptBot', appId: 'app-prompt-1' });
  const memory = createMemoryStore({ db });
  const messages = createMessagesStore({ db });

  const profile = config.listProfiles(bot.id)[0];
  config.updateProfile(profile.id, {
    data: {
      model: { provider: 'chat-prov', model: 'chat-reasoning-model' },
      taskModels: { relation: { provider: 'judge', model: 'small' } },
      memory: {
        extractProvider: 'fast-prov',
        extractModel: 'fast-extract-model',
        autoExtractEvery: 8,
      },
      relation: { enabled: true },
    },
  });

  messages.save({
    botId: bot.id,
    peer: 'group:G_OVERRIDE',
    role: 'user',
    senderId: 'U1',
    text: '我平时用 Arch Linux 和 Hyprland',
  });

  const seenReqs = [];
  const oneShot = {
    async generate(req) {
      seenReqs.push({ provider: req.provider, model: req.model });
      return {
        ok: true,
        text: JSON.stringify({
          episode: '讨论桌面环境',
          topics: ['Linux'],
          ops: [{ op: 'add', kind: 'fact', text: '用户日常使用 Arch Linux 和 Hyprland', importance: 4 }],
        }),
      };
    },
  };

  const collector = createMemoryCollector({ db, memory, messages, oneShot });
  const settings = config.getEffectiveSettings(bot.id, 'group:G_OVERRIDE');

  // 即使调用方传了 live 会话的推理模型路由，显式配置的独立提炼模型也必须优先
  const res = await collector.collectNow({
    botId: bot.id,
    peer: 'group:G_OVERRIDE',
    settings,
    route: { provider: 'live-prov', model: 'live-thinking-model' },
  });
  assert.equal(res.ok, true);
  assert.equal(seenReqs.length, 1);
  assert.deepEqual(seenReqs[0], { provider: 'fast-prov', model: 'fast-extract-model' });

  // GET /api/memories/prompt 返回真实提示词 + 独立提炼路由信息
  const promptHandler = findRoute('GET', '/api/memories/prompt');
  const promptInfo = await promptHandler({ deps: { db, config }, query: new URLSearchParams('bot=' + bot.id) });
  assert.ok(promptInfo.systemPrompt.includes('记忆整理助手'));
  assert.ok(promptInfo.userPromptTemplate.includes('JSON'));
  assert.equal(promptInfo.collectConfig.routeSource, 'dedicated');
  assert.deepEqual(promptInfo.collectConfig.effectiveRoute, { provider: 'fast-prov', model: 'fast-extract-model' });
  assert.equal(promptInfo.collectConfig.autoExtractEvery, 8);

  // 清空独立提炼模型后，自动回落为复用对话模型
  config.updateProfile(profile.id, {
    data: { memory: { extractProvider: '', extractModel: '' } },
  });
  const promptFallback = await promptHandler({ deps: { db, config }, query: new URLSearchParams('bot=' + bot.id) });
  assert.equal(promptFallback.collectConfig.routeSource, 'chat-model');
  assert.deepEqual(promptFallback.collectConfig.effectiveRoute, { provider: 'chat-prov', model: 'chat-reasoning-model' });

  // GET /api/members/relation-prompt 返回关系评估提示词、规则与生效状态
  const relHandler = memberRoutes.find((r) => r.method === 'GET' && r.path === '/api/members/relation-prompt').handler;
  const relInfo = relHandler({ deps: { db, config }, query: new URLSearchParams('bot=' + bot.id) });
  assert.equal(relInfo.enabled, true);
  assert.deepEqual(relInfo.chatRoute, { provider: 'chat-prov', model: 'chat-reasoning-model' });
  assert.deepEqual(relInfo.effectiveRoute, { provider: 'judge', model: 'small' });
  assert.ok(relInfo.prompt.includes('关系档位'));
  assert.equal(relInfo.rules.cooldownDays, 7);
});

