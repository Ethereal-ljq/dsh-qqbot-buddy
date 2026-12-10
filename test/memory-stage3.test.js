import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, closeDb, migrate, schemaVersion, run, get } from '../lib/core/db.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import {
  normalizeVector,
  vectorToBlob,
  blobToVector,
  dotProduct,
  embedTexts,
  testEmbeddingConfig,
} from '../lib/core/memory/embedder.js';
import { createMemoryVectorIndex, computeHybridScore } from '../lib/core/memory/vectors.js';
import { cleanupMemoryLifecycle, consolidateMemories } from '../lib/core/maintenance.js';
import { recallForPeer } from '../lib/host/recall.js';
import { routes as modelRoutes } from '../lib/console/api/models.js';
import { routes as memoryRoutes } from '../lib/console/api/memories.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-mem-s3-'));
  const db = openDb(path.join(dir, 'test.db'));
  migrate(db);
  const now = Date.now();
  run(db, 'INSERT INTO bots(id, name, created_at, updated_at) VALUES(?,?,?,?)', 'bot-1', 'bot-1', now, now);
  t.after(() => closeDb(db));
  const memory = createMemoryStore({ db });
  return { db, memory };
}

/** 构造确定性假 Embedding API：根据关键词映射到 4 维正交语义空间。 */
function fakeEmbeddingFetch({ fail = false } = {}) {
  const encode = (text) => {
    const s = String(text || '');
    const v = [0.05, 0.05, 0.05, 0.05];
    if (/猫|宠物|猫粮|布偶/.test(s)) v[0] += 5;
    if (/咖啡|拿铁|手冲|豆子/.test(s)) v[1] += 5;
    if (/爬山|徒步|露营|户外/.test(s)) v[2] += 5;
    if (/显卡|电脑|内存|键盘/.test(s)) v[3] += 5;
    return v;
  };
  return async (_url, init) => {
    if (fail) throw new Error('ECONNREFUSED');
    const body = JSON.parse(init.body);
    const list = Array.isArray(body.input) ? body.input : [body.input];
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          data: list.map((text, index) => ({ index, embedding: encode(text) })),
        };
      },
    };
  };
}

test('Stage 3.1 embedder：L2 归一化、BLOB 往返（含非对齐偏移）、批量与静默降级', async () => {
  const norm = normalizeVector([3, 4]);
  assert.ok(norm instanceof Float32Array);
  assert.ok(Math.abs(norm[0] - 0.6) < 1e-5);
  assert.ok(Math.abs(norm[1] - 0.8) < 1e-5);
  assert.equal(normalizeVector([0, 0]), null, '零向量必须拒绝');
  assert.equal(normalizeVector([1, NaN]), null, 'NaN 必须拒绝');

  // 非 4 字节对齐的 Uint8Array 切片也必须能正确还原
  const blob = vectorToBlob(norm);
  const padded = new Uint8Array(blob.byteLength + 1);
  padded.set(blob, 1);
  const unalignedSlice = padded.subarray(1);
  const restored = blobToVector(unalignedSlice, 2);
  assert.ok(restored instanceof Float32Array);
  assert.ok(Math.abs(dotProduct(norm, restored) - 1) < 1e-5);

  const okRes = await embedTexts(['喜欢手冲咖啡', '喜欢布偶猫'], {
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'bge-m3',
  }, { fetchImpl: fakeEmbeddingFetch() });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.dims, 4);
  assert.equal(okRes.vectors.length, 2);

  const failRes = await embedTexts(['测试'], {
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'bge-m3',
  }, { fetchImpl: fakeEmbeddingFetch({ fail: true }) });
  assert.equal(failRes.ok, false);
  assert.deepEqual(failRes.vectors, []);

  const ping = await testEmbeddingConfig({
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'bge-m3',
  }, { fetchImpl: fakeEmbeddingFetch() });
  assert.equal(ping.ok, true);
  assert.equal(ping.dims, 4);
});

test('Stage 3.2 v16 向量表 CASCADE + 内存余弦 + 四维 RRF 重排 + 不可用无缝降级', async (t) => {
  const { db, memory } = setup(t);
  assert.ok(schemaVersion(db) >= 16);

  const catMem = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '阿岚家里养了一只白色布偶猫', importance: 4 });
  const coffeeMem = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '老周每天早上都要喝云南手冲黑咖啡', importance: 4 });
  const privateCat = memory.save({ botId: 'bot-1', peer: 'c2c:U1', text: '私聊记忆：猫粮买什么牌子比较好', importance: 5 });

  const cfg = {
    memory: { enabled: true, recallTopK: 4, recallChars: 1200 },
    embedding: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'bge-m3' },
  };
  const vectorIndex = createMemoryVectorIndex({ db, memory, fetchImpl: fakeEmbeddingFetch() });
  t.after(() => vectorIndex.dispose());

  // 回填向量落盘到 memory_embeddings
  const filled = await vectorIndex.backfill({ botId: 'bot-1', settings: cfg });
  assert.equal(filled.ok, true);
  assert.equal(filled.embedded, 3);

  // 语义检索：「宠物猫粮」与「白色布偶猫」字面不重合，靠向量余弦命中且不泄露 c2c:U1！
  const out = await recallForPeer({
    memory,
    knowledge: null,
    members: null,
    vectorIndex,
    settings: cfg,
    botId: 'bot-1',
    peer: 'group:G1',
    query: '宠物猫粮推荐',
  });
  assert.ok(out.memoryText.includes('白色布偶猫'), '增强档向量检索应命中语义相近记忆: ' + out.memoryText);
  assert.ok(!out.memoryText.includes('私聊记忆'), '向量通道同样严禁泄露 c2c 私聊记忆');

  // 四维重排纯函数单调性
  const high = computeHybridScore({ rankLexical: 1, rankVector: 1, importance: 5, samePeer: true, sameSubject: true });
  const low = computeHybridScore({ rankLexical: 10, rankVector: 10, importance: 1, samePeer: false, sameSubject: false });
  assert.ok(high > low && high <= 1 && low >= 0);

  // ON DELETE CASCADE：硬删记忆后 memory_embeddings 自动清理
  memory.remove({ id: coffeeMem.id, botId: 'bot-1' });
  const orphan = get(db, 'SELECT memory_id FROM memory_embeddings WHERE memory_id = ?', coffeeMem.id);
  assert.equal(orphan, undefined, 'ON DELETE CASCADE 必须同步删除向量行');

  // API 不可用时无缝降级回标准档（字面仍能召回）
  const brokenIndex = createMemoryVectorIndex({ db, memory, fetchImpl: fakeEmbeddingFetch({ fail: true }) });
  t.after(() => brokenIndex.dispose());
  const degraded = await recallForPeer({
    memory,
    knowledge: null,
    members: null,
    vectorIndex: brokenIndex,
    settings: cfg,
    botId: 'bot-1',
    peer: 'group:G1',
    query: '白色布偶猫',
  });
  assert.ok(degraded.memoryText.includes('白色布偶猫'), 'Embedding API 不可用时必须无缝降级标准档');
  assert.ok(catMem.id > 0 && privateCat.id > 0);
});

test('Stage 3.3 睡眠整理（过期情景/过期记忆/陈旧低优自动软归档 + 保护人工与高优记忆）', (t) => {
  const { db, memory } = setup(t);
  const now = Date.now();
  const oldTs = now - 90 * 24 * 60 * 60 * 1000;

  // 1) 过期情景 & 有效情景
  memory.saveEpisode({ botId: 'bot-1', peer: 'group:G1', summary: '已过期的情景', expiresAt: now - 1000 });
  memory.saveEpisode({ botId: 'bot-1', peer: 'group:G1', summary: '仍有效的情景', expiresAt: now + 86400000 });

  // 2) 过期临时记忆
  const expMem = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '本周五聚餐提醒', expiresAt: now - 5000 });
  // 3) 90 天未召回、importance=2、auto-collect -> 应自动软归档
  const staleAuto = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '很早以前的随口闲聊细节', source: 'auto-collect', importance: 2 });
  run(db, 'UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?', oldTs, oldTs, staleAuto.id);
  // 4) 90 天未召回、importance=2、manual -> 人工记忆受保护！
  const staleManual = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '人工录入的重要约定', source: 'manual', importance: 2 });
  run(db, 'UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?', oldTs, oldTs, staleManual.id);
  // 5) 90 天、importance=4、auto-collect -> 高重要度受保护！
  const staleImportant = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '群主长期身份设定', source: 'auto-collect', importance: 4 });
  run(db, 'UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?', oldTs, oldTs, staleImportant.id);

  const sweep = cleanupMemoryLifecycle({ db, now });
  assert.equal(sweep.expiredEpisodes, 1);
  assert.equal(sweep.expiredMemories, 1);
  assert.equal(sweep.archivedStale, 1);

  assert.equal(memory.listEpisodes({ botId: 'bot-1', includeExpired: true }).length, 1);
  assert.ok(memory.get({ id: expMem.id, botId: 'bot-1' }).archivedAt > 0);
  assert.ok(memory.get({ id: staleAuto.id, botId: 'bot-1' }).archivedAt > 0);
  assert.equal(memory.get({ id: staleManual.id, botId: 'bot-1' }).archivedAt, null, '人工记忆必须受保护');
  assert.equal(memory.get({ id: staleImportant.id, botId: 'bot-1' }).archivedAt, null, '高重要度记忆必须受保护');
});

test('Stage 3.3 手动存量整理 consolidateMemories：仅同 peer 去重合并，dryRun 预览与实际应用', async (t) => {
  const { db, memory } = setup(t);
  const now = Date.now();
  // 直接插入两条同 peer 高度相似记忆（模拟历史脏数据）与一条跨 peer 相同记忆
  run(db,
    "INSERT INTO memories(bot_id, peer, kind, text, tags, source, importance, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
    'bot-1', 'group:G1', 'preference', '阿岚喜欢喝手冲黑咖啡', '["咖啡"]', 'auto-collect', 4, now - 1000, now - 1000);
  run(db,
    "INSERT INTO memories(bot_id, peer, kind, text, tags, source, importance, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
    'bot-1', 'group:G1', 'preference', '阿岚喜欢喝手冲黑咖啡。', '["日常"]', 'auto-collect', 2, now, now);
  run(db,
    "INSERT INTO memories(bot_id, peer, kind, text, tags, source, importance, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
    'bot-1', 'c2c:U1', 'preference', '阿岚喜欢喝手冲黑咖啡', '["私聊"]', 'auto-collect', 3, now, now);

  const preview = consolidateMemories({ db, botId: 'bot-1', dryRun: true });
  assert.equal(preview.clusterCount, 1);
  assert.equal(preview.archivedCount, 1);
  assert.equal(memory.list({ botId: 'bot-1' }).length, 3, 'dryRun 不得修改数据库');

  const applied = consolidateMemories({ db, botId: 'bot-1', dryRun: false });
  assert.equal(applied.archivedCount, 1);
  const active = memory.list({ botId: 'bot-1' });
  assert.equal(active.length, 2, '同群重复已软归档，跨 peer 私聊记忆原封不动保留');
  const groupKeeper = active.find((r) => r.peer === 'group:G1');
  assert.equal(groupKeeper.importance, 4, '应保留更高重要度的代表条');
  assert.deepEqual(groupKeeper.tags.sort(), ['咖啡', '日常'], '应合并两者的 tags');

  // 验证控制台接口注册
  const testRoute = modelRoutes.find((r) => r.method === 'POST' && r.path === '/api/models/embedding/test');
  const consRoute = memoryRoutes.find((r) => r.method === 'POST' && r.path === '/api/memories/consolidate');
  assert.ok(testRoute && consRoute);
  const ping = await testRoute.handler({
    deps: { fetchImpl: fakeEmbeddingFetch() },
    body: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'bge-m3' },
  });
  assert.equal(ping.ok, true);
  assert.equal(ping.dims, 4);
});

test('P1 回归：secret 脱敏、跨 URL 测试不泄露旧 apiKey、c2c+scope=bot 不串群、回填不外泄私聊、过期恢复可见', async (t) => {
  const { db, memory } = setup(t);
  const { maskSecretDoc, stripUnchangedSecretDoc, SECRET_MASK } = await import('../lib/core/config/schema.js');

  // 1) secret 脱敏与写回过滤
  const masked = maskSecretDoc({ embedding: { baseUrl: 'https://api.a.com/v1', apiKey: 'sk-secret-123' } });
  assert.equal(masked.embedding.apiKey, SECRET_MASK);
  const stripped = stripUnchangedSecretDoc({ embedding: { baseUrl: 'https://api.a.com/v1', apiKey: SECRET_MASK } });
  assert.equal('apiKey' in stripped.embedding, false, '占位符不应覆盖已保存密钥');

  // 2) embedding 测试换了 baseUrl 绝不把已保存 apiKey 发给新地址
  let capturedAuth = null;
  const testRoute = modelRoutes.find((r) => r.method === 'POST' && r.path === '/api/models/embedding/test');
  await testRoute.handler({
    deps: {
      config: {
        getSettings: () => ({ embedding: { baseUrl: 'https://saved.example/v1', apiKey: 'sk-saved-token', model: 'm1' } }),
      },
      fetchImpl: async (_url, init) => {
        capturedAuth = init.headers.Authorization || null;
        return { ok: true, status: 200, async json() { return { data: [{ index: 0, embedding: [1, 0] }] }; } };
      },
    },
    body: { baseUrl: 'https://attacker.example/v1', model: 'm1' },
  });
  assert.equal(capturedAuth, null, '更换 baseUrl 后绝不可把旧 apiKey 转发到新 URL');

  // 3) 即使某条 c2c 行被错标为 scope='bot'，群聊检索也绝不可见
  const leakedAttempt = memory.save({
    botId: 'bot-1',
    peer: 'c2c:U_PRIVATE',
    scope: 'bot',
    text: '极度私密个人密码提示词测试',
  });
  const groupHits = memory.search({ botId: 'bot-1', query: '极度私密个人密码', peerScope: 'group:G1' });
  assert.equal(groupHits.length, 0, '带 c2c peer 的行即便是 scope=bot 也不得串群');
  assert.ok(leakedAttempt.id > 0);

  // 4) group 触发的向量回填只发送本群与全局记忆，绝不把 c2c 私聊文本发给外部 embedding 接口
  memory.save({ botId: 'bot-1', peer: 'group:G1', text: '群里公开讨论周末聚餐' });
  const sentTexts = [];
  const vectorIndex = createMemoryVectorIndex({
    db,
    memory,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      sentTexts.push(...(Array.isArray(body.input) ? body.input : [body.input]));
      return {
        ok: true,
        status: 200,
        async json() {
          return { data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) };
        },
      };
    },
  });
  t.after(() => vectorIndex.dispose());
  await vectorIndex.backfill({
    botId: 'bot-1',
    peerScope: 'group:G1',
    settings: { embedding: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'bge-m3' } },
  });
  assert.ok(sentTexts.some((txt) => txt.includes('群里公开讨论')));
  assert.ok(!sentTexts.some((txt) => txt.includes('极度私密')), '群作用域回填绝不可外发私聊文本');

  // 5) 恢复已过期且软归档的记忆时，清除旧过期时间使其立即可见
  const expired = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '过期后又需要恢复的约定', expiresAt: Date.now() - 5000 });
  memory.archive({ id: expired.id, botId: 'bot-1' });
  const restored = memory.restore({ id: expired.id, botId: 'bot-1' });
  assert.equal(restored.archivedAt, null);
  assert.equal(restored.expiresAt, null, '恢复已过期记忆必须清除失效的 expiresAt');
  assert.equal(memory.search({ botId: 'bot-1', query: '需要恢复的约定', peerScope: 'group:G1' }).length, 1);
});

test('Codex 审阅回归：换 Embedding 地址清空旧密钥、>256 条全量回填、多配置档向量不互覆、前台短超时不阻塞', async (t) => {
  const { db, memory } = setup(t);
  const { createConfigStore } = await import('../lib/core/config/store.js');
  const { routes: profileRoutes } = await import('../lib/console/api/profiles.js');
  const { SECRET_MASK } = await import('../lib/core/config/schema.js');

  // 1) [P1] 更换 Embedding 地址且未提供新密钥（传入占位符或省略）时，必须清空旧 apiKey
  const config = createConfigStore({ db });
  const createdBot = config.createBot({ name: 'emb-bot' });
  const prof = config.listProfiles(createdBot.id)[0];
  config.updateProfile(prof.id, {
    data: {
      embedding: {
        enabled: true,
        baseUrl: 'https://provider-a.example/v1',
        apiKey: 'sk-old-secret-A',
        model: 'emb-a',
      },
    },
  });
  const patchHandler = profileRoutes.find((r) => r.method === 'PATCH' && r.path === '/api/profiles/:id').handler;
  await patchHandler({
    deps: { config },
    params: { id: prof.id },
    body: {
      data: {
        embedding: {
          enabled: true,
          baseUrl: 'https://provider-b.example/v1',
          apiKey: SECRET_MASK,
          model: 'emb-b',
        },
      },
    },
  });
  const storedAfterUrlChange = config.getProfile(prof.id);
  assert.equal(storedAfterUrlChange.data.embedding.baseUrl, 'https://provider-b.example/v1');
  assert.equal(storedAfterUrlChange.data.embedding.apiKey, '', '更换 baseUrl 后旧密钥必须清空，不得沿用');

  // 同地址保存占位符仍应保留旧密钥
  config.updateProfile(prof.id, {
    data: { embedding: { baseUrl: 'https://provider-b.example/v1', apiKey: 'sk-new-secret-B', model: 'emb-b' } },
  });
  await patchHandler({
    deps: { config },
    params: { id: prof.id },
    body: { data: { embedding: { baseUrl: 'https://provider-b.example/v1', apiKey: SECRET_MASK, model: 'emb-b2' } } },
  });
  assert.equal(config.getProfile(prof.id).data.embedding.apiKey, 'sk-new-secret-B', '同地址只改模型名应保留原密钥');

  // 2) [P2] 260 条存量记忆分批回填不能卡在 256 条
  const now = Date.now();
  const stmt = db.prepare(
    'INSERT INTO memories(bot_id, peer, kind, text, source, importance, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)',
  );
  for (let i = 1; i <= 260; i += 1) {
    stmt.run('bot-1', 'group:G1', 'fact', `第 ${i} 条独立测试记忆关于猫与咖啡编号_${i}`, 'auto-collect', 3, now + i, now + i);
  }
  const vectorIndex = createMemoryVectorIndex({ db, memory, fetchImpl: fakeEmbeddingFetch() });
  t.after(() => vectorIndex.dispose());
  const cfgA = { embedding: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'model-A' } };
  let totalEmbedded = 0;
  for (let round = 0; round < 6; round += 1) {
    const r = await vectorIndex.backfill({ botId: 'bot-1', peerScope: 'group:G1', settings: cfgA, limit: 64 });
    totalEmbedded += r.embedded;
    if (r.embedded === 0) break;
  }
  assert.equal(totalEmbedded, 260, '游标分页回填必须覆盖全部 260 条而非卡在 256 条');

  // 3) [P2] 同一 bot 下两个配置档使用不同 Embedding 模型，向量互不覆盖
  const cfgB = { embedding: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'model-B' } };
  const rB = await vectorIndex.backfill({ botId: 'bot-1', peerScope: 'group:G1', settings: cfgB, limit: 10 });
  assert.equal(rB.embedded, 10);
  const countA = get(db, "SELECT COUNT(*) AS c FROM memory_embeddings WHERE bot_id = 'bot-1' AND model LIKE 'model-A%'").c;
  const countB = get(db, "SELECT COUNT(*) AS c FROM memory_embeddings WHERE bot_id = 'bot-1' AND model LIKE 'model-B%'").c;
  assert.equal(countA, 260, 'model-A 的 260 条向量不得被 model-B 覆盖');
  assert.equal(countB, 10, 'model-B 独立保存自己的 10 条向量');

  // 4) [P2] 前台召回独立短超时：慢 Embedding 服务（阻塞 5 秒）应在 ~100ms 内迅速降级回词面结果
  const slowFetch = (_url, init) => new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    if (init?.signal?.aborted) return onAbort();
    init?.signal?.addEventListener?.('abort', onAbort, { once: true });
    const tmr = setTimeout(() => resolve({ ok: true, status: 200, async json() { return { data: [] }; } }), 5000);
    tmr.unref?.();
  });
  const slowIndex = createMemoryVectorIndex({ db, memory, fetchImpl: slowFetch });
  t.after(() => slowIndex.dispose());
  const t0 = Date.now();
  const fastFallback = await recallForPeer({
    memory,
    knowledge: null,
    members: null,
    vectorIndex: slowIndex,
    settings: {
      memory: { enabled: true, recallTopK: 4, recallChars: 1200, vectorTimeoutMs: 120 },
      embedding: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'model-A', timeoutMs: 15000 },
    },
    botId: 'bot-1',
    peer: 'group:G1',
    query: '编号_260',
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, '前台召回应按短超时迅速降级，实际耗时 ' + elapsed + 'ms');
  assert.ok(fastFallback.memoryText.includes('编号_260'), '超时降级后仍应返回已有词面召回结果');
});
