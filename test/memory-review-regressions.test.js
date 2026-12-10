import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openDb, closeDb, migrate, schemaVersion, run, get } from '../lib/core/db.js';
import { MIGRATIONS } from '../lib/core/migrations.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { SECRET_MASK } from '../lib/core/config/schema.js';
import { createMemoryStore, hasPolarityConflict } from '../lib/core/memory/store.js';
import { createMessagesStore } from '../lib/core/messages/store.js';
import { createMemoryCollector } from '../lib/core/memory/collect.js';
import { createMemoryVectorIndex } from '../lib/core/memory/vectors.js';
import { consolidateMemories } from '../lib/core/maintenance.js';
import { extractRecallText } from '../lib/qq/inbound.js';
import { buildPromptPreview } from '../lib/host/preview.js';
import { routes as systemRoutes } from '../lib/console/api/system.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-r2-'));
  const db = openDb(path.join(dir, 'test.db'));
  migrate(db);
  const config = createConfigStore({ db, workspaceRoot: dir });
  const bot = config.createBot({ name: 'test-bot' });
  t.after(() => {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    db,
    config,
    bot,
    memory: createMemoryStore({ db }),
    messages: createMessagesStore({ db }),
  };
}

function sysHandler(method, routePath) {
  const hit = systemRoutes.find((r) => r.method === method && r.path === routePath);
  assert.ok(hit, 'missing route ' + method + ' ' + routePath);
  return hit.handler;
}

test('二次审阅 #1/#2/#3：默认模板脱敏、换地址清旧 key、apply 脱敏与清旧 key、导出→导入不写掩码且告警', async (t) => {
  const { db, config, bot } = setup(t);
  const deps = { db, config, paths: { dataDir: '/tmp', workspaceRoot: '/tmp' } };

  // 给模板写入初始端点与真实 key
  config.patchDefaults({
    embedding: { enabled: true, baseUrl: 'https://old.example/v1', apiKey: 'sk-TEMPLATE-OLD', model: 'm-old' },
  });

  // 1) GET /api/system/defaults 不回显明文
  const got = await sysHandler('GET', '/api/system/defaults')({ deps, query: new URLSearchParams(), params: {} });
  assert.equal(got.values['embedding.apiKey'], SECRET_MASK, 'defaults GET 必须脱敏');

  // 2) PUT /api/system/defaults 同地址带掩码保存：不把掩码落盘，保留原 key
  await sysHandler('PUT', '/api/system/defaults')({
    deps,
    body: { values: { 'embedding.baseUrl': 'https://old.example/v1', 'embedding.apiKey': SECRET_MASK, 'embedding.model': 'm-old-2' } },
  });
  assert.equal(config.getDefaults().raw.embedding.apiKey, 'sk-TEMPLATE-OLD');

  // 3) PUT /api/system/defaults 仅更换 baseUrl（带掩码或不传 key）：必须清空旧 key
  await sysHandler('PUT', '/api/system/defaults')({
    deps,
    body: { values: { 'embedding.baseUrl': 'https://new.example/v1', 'embedding.apiKey': SECRET_MASK } },
  });
  assert.equal(config.getDefaults().raw.embedding.baseUrl, 'https://new.example/v1');
  assert.equal(config.getDefaults().raw.embedding.apiKey, '', '模板更换 baseUrl 必须清空旧 key');

  // 4) applyDefaults：目标配置档原本有旧端点 + 旧真实 key，模板换了新端点但未设新 key
  const prof = config.listProfiles(bot.id)[0];
  config.updateProfile(prof.id, {
    data: { embedding: { enabled: true, baseUrl: 'https://profile-old.example/v1', apiKey: 'sk-PROFILE-SECRET', model: 'pm1' } },
  });
  const dryRes = await sysHandler('POST', '/api/system/defaults/apply')({
    deps,
    body: { botId: bot.id, dryRun: true },
  });
  const apiKeyChange = dryRes.results[0].changes.find((c) => c.key === 'embedding.apiKey');
  assert.ok(apiKeyChange, 'dryRun 应预览到旧 apiKey 将被清空');
  assert.equal(apiKeyChange.from, SECRET_MASK, 'dryRun 不得回显明文旧 key');
  assert.equal(apiKeyChange.to, '');

  await sysHandler('POST', '/api/system/defaults/apply')({
    deps,
    body: { botId: bot.id, dryRun: false },
  });
  assert.equal(config.getProfile(prof.id).data.embedding.baseUrl, 'https://new.example/v1');
  assert.equal(config.getProfile(prof.id).data.embedding.apiKey, '', 'apply 更换端点后必须清空目标配置档旧 key');

  // 5) 导出 → 导入往返：绝不把 ******** 写入模板，保留同端点本机 key 并发出告警
  config.patchDefaults({
    embedding: { enabled: true, baseUrl: 'https://same.example/v1', apiKey: 'sk-REAL-LOCAL', model: 'm1' },
  });
  const exported = await sysHandler('POST', '/api/system/export')({ deps, console: { version: 'test' } });
  assert.equal(exported.settings.defaults.embedding.apiKey, SECRET_MASK);

  const importedSame = await sysHandler('POST', '/api/system/import')({
    deps,
    body: { snapshot: exported },
  });
  assert.ok(importedSame.warnings.some((w) => w.includes('embedding.apiKey')), '导入跳过掩码必须给出 warning');
  assert.equal(config.getDefaults().raw.embedding.apiKey, 'sk-REAL-LOCAL', '同端点导入掩码时保留本机可用 key，不写成 ********');

  // 换端点导入带掩码快照：必须清空本机旧 key，且不写 ********
  const changedSnap = JSON.parse(JSON.stringify(exported));
  changedSnap.settings.defaults.embedding.baseUrl = 'https://other.example/v1';
  await sysHandler('POST', '/api/system/import')({
    deps,
    body: { snapshot: changedSnap },
  });
  assert.equal(config.getDefaults().raw.embedding.apiKey, '', '换端点导入掩码快照后旧 key 必须清空');
});

test('二次审阅 #4：纯语音消息保留 ASR 文本做召回，纯图消息仍为空串不误召回', () => {
  // 1) processedAttachments.voiceText
  const q1 = extractRecallText(
    { content: '', attachments: [{ content_type: 'audio/silk', url: 'https://x/a.silk' }] },
    { processedAttachments: [{ type: 'voice', voiceText: '周末去爬山吗', duration: 3 }] },
  );
  assert.equal(q1, '周末去爬山吗');

  // 2) QQ 自带 asr_refer_text 兜底
  const q2 = extractRecallText(
    { content: '', attachments: [{ content_type: 'audio/amr', asr_refer_text: '晚上吃火锅吧' }] },
    {},
  );
  assert.equal(q2, '晚上吃火锅吧');

  // 3) 纯图消息：content 为空，无语音转写 -> 必须为空串，绝不拼入 Image:/home 路径
  const q3 = extractRecallText(
    { content: '', attachments: [{ content_type: 'image/jpeg', filename: 'a.jpg', url: 'https://x/a.jpg' }] },
    { downloadedFiles: [{ filename: 'a.jpg', localPath: '/home/qiqi/gptimage2.6.jpg' }] },
  );
  assert.equal(q3, '');
});

test('二次审阅 #5：7500 字单条超长消息按偏移分两轮完整提炼且不丢尾、不死循环', async (t) => {
  const { db, bot, memory, messages } = setup(t);
  const headPart = '前缀事实：阿岚住在杭州。' + '甲'.repeat(5990);
  const tailPart = '乙'.repeat(1450) + '尾部关键约定：下周三去苏州看展';
  const longText = headPart + tailPart;
  const savedMsg = messages.save({
    botId: bot.id,
    peer: 'group:LONG1',
    senderName: '阿岚',
    content: longText,
    messageId: 'long-1',
  });

  // 先直接验证 transcriptWindow 分片契约
  const w1 = messages.transcriptWindow({ botId: bot.id, peer: 'group:LONG1', sinceId: 0, sinceOffset: 0, maxChars: 6000 });
  assert.equal(w1.maxId, savedMsg.id);
  assert.equal(w1.hasMore, true, '截断时 hasMore 必须为 true');
  assert.ok(w1.nextOffset >= 5900 && w1.nextOffset < longText.length);
  assert.ok(w1.text.includes('阿岚住在杭州'));

  const w2 = messages.transcriptWindow({ botId: bot.id, peer: 'group:LONG1', sinceId: w1.maxId, sinceOffset: w1.nextOffset, maxChars: 6000 });
  assert.equal(w2.maxId, savedMsg.id);
  assert.equal(w2.nextOffset, 0);
  assert.equal(w2.hasMore, false);
  assert.ok(w2.text.includes('下周三去苏州看展'), '第二片必须完整包含尾部内容');

  // 再验证 collector 连跑两轮自动提炼，分别收到前半和后半，第三轮返回 no-new-messages
  const seenPrompts = [];
  const collector = createMemoryCollector({
    memory,
    db,
    messages,
    oneShot: {
      async generate(args) {
        seenPrompts.push(args.prompt);
        if (seenPrompts.length === 1) {
          return { ok: true, text: '{"episode":"前半","ops":[{"op":"add","text":"阿岚住在杭州","kind":"fact"}]}' };
        }
        return { ok: true, text: '{"episode":"后半","ops":[{"op":"add","text":"下周三去苏州看展","kind":"event"}]}' };
      },
    },
  });
  const r1 = await collector.maybeCollect({
    botId: bot.id, peer: 'group:LONG1', settings: { memory: { enabled: true, autoExtractEvery: 1 } }, route: { provider: 'p', model: 'm' },
  });
  assert.equal(r1.triggered, true);
  assert.ok(seenPrompts[0].includes('阿岚住在杭州'));

  const r2 = await collector.maybeCollect({
    botId: bot.id, peer: 'group:LONG1', settings: { memory: { enabled: true, autoExtractEvery: 1 } }, route: { provider: 'p', model: 'm' },
  });
  assert.equal(r2.triggered, true);
  assert.ok(seenPrompts[1].includes('下周三去苏州看展'), '第二轮必须续读超长消息尾部');

  const r3 = await collector.maybeCollect({
    botId: bot.id, peer: 'group:LONG1', settings: { memory: { enabled: true, autoExtractEvery: 1 } }, route: { provider: 'p', model: 'm' },
  });
  assert.equal(r3.triggered, false);
  assert.equal(r3.reason, 'no-new-messages');
});

test('二次审阅 #6：回填期间编辑正文时不写入陈旧向量，下次可正常补算新版向量', async (t) => {
  const { db, bot, memory } = setup(t);
  const mem = memory.save({ botId: bot.id, peer: 'group:G1', text: '旧正文关于手冲咖啡' });
  const cfg = { embedding: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'bge-m3' } };

  let firstCall = true;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (firstCall) {
      firstCall = false;
      // 模拟在回填请求在途期间，用户编辑了这条记忆的正文
      memory.update({ id: mem.id, botId: bot.id, text: '新正文关于白色布偶猫' });
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          data: body.input.map((txt, index) => ({
            index,
            embedding: txt.includes('布偶猫') ? [1, 0, 0, 0] : [0, 1, 0, 0],
          })),
        };
      },
    };
  };

  const vectorIndex = createMemoryVectorIndex({ db, memory, fetchImpl });
  t.after(() => vectorIndex.dispose());

  // 第一次回填：检测到正文在途变更，丢弃陈旧结果（embedded=0）
  const r1 = await vectorIndex.backfill({ botId: bot.id, peerScope: 'group:G1', settings: cfg });
  assert.equal(r1.ok, true);
  assert.equal(r1.embedded, 0, '在途被改写的旧向量必须被丢弃');

  // 第二次回填：成功为新版正文生成并落盘向量，随后检索可命中
  const r2 = await vectorIndex.backfill({ botId: bot.id, peerScope: 'group:G1', settings: cfg });
  assert.equal(r2.ok, true);
  assert.equal(r2.embedded, 1, '下一次回填必须选中并补算新版正文');
  const hits = await vectorIndex.searchSimilar({ botId: bot.id, query: '布偶猫', peerScope: 'group:G1', settings: cfg });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, mem.id);
});

test('二次审阅 #7：v17 迁移可把旧单列主键 memory_embeddings 无损重建为复合主键 (memory_id, model)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-v17-'));
  const file = path.join(dir, 'legacy-v16.db');
  const db = new DatabaseSync(file);
  t.after(() => {
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  // 跑到 v15
  for (const step of MIGRATIONS.filter((m) => m.version <= 15).sort((a, b) => a.version - b.version)) {
    db.exec('BEGIN');
    if (typeof step.sql === 'string' && step.sql.trim() !== '') db.exec(step.sql);
    if (typeof step.run === 'function') step.run(db);
    db.exec('PRAGMA user_version = ' + Number(step.version));
    db.exec('COMMIT');
  }
  // 手工建一张中间开发版的单列主键 v16 memory_embeddings 并插数据
  const now = Date.now();
  db.exec(`
    CREATE TABLE memory_embeddings (
      memory_id  INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
      bot_id     TEXT NOT NULL,
      model      TEXT NOT NULL,
      dims       INTEGER NOT NULL,
      text_hash  TEXT NOT NULL DEFAULT '',
      vector     BLOB NOT NULL,
      updated_at INTEGER NOT NULL
    );
    PRAGMA user_version = 16;
  `);
  run(db, 'INSERT INTO bots(id, name, created_at, updated_at) VALUES(?,?,?,?)', 'b1', 'b1', now, now);
  const mem = run(db, 'INSERT INTO memories(bot_id, peer, kind, text, created_at, updated_at) VALUES(?,?,?,?,?,?)',
    'b1', 'group:1', 'fact', '测试向量迁移', now, now);
  const memId = Number(mem.lastInsertRowid);
  const blob = new Uint8Array(new Float32Array([1, 0]).buffer);
  run(db, 'INSERT INTO memory_embeddings(memory_id, bot_id, model, dims, text_hash, vector, updated_at) VALUES(?,?,?,?,?,?,?)',
    memId, 'b1', 'model-A', 2, 'h1', blob, now);

  // 执行 migrate：应升到 v17 并重建为复合主键，同时保留原数据且支持同 memory_id 写第二空间
  migrate(db);
  assert.ok(schemaVersion(db) >= 17);
  const pkCols = db.prepare('PRAGMA table_info(memory_embeddings)').all().filter((c) => Number(c.pk) > 0);
  assert.equal(pkCols.length, 2, '迁移后必须是 (memory_id, model) 复合主键');
  run(db, 'INSERT INTO memory_embeddings(memory_id, bot_id, model, dims, text_hash, vector, updated_at) VALUES(?,?,?,?,?,?,?)',
    memId, 'b1', 'model-B', 2, 'h1', blob, now);
  assert.equal(get(db, 'SELECT COUNT(*) AS c FROM memory_embeddings WHERE memory_id = ?', memId).c, 2);
});

test('二次审阅 #8/#9/C/D：极性冲突不吞写也不误归档；整理按预览 plan 校验版本；Prompt 预览不跨会话且只读', async (t) => {
  const { db, bot, memory } = setup(t);

  // 1) 极性冲突检测 + 写时去重与存量整理都不误合并相反事实
  assert.equal(hasPolarityConflict('张三的生日是3月5日', '张三的生日不是3月5日'), true);
  assert.equal(hasPolarityConflict('用户喜欢猫', '用户喜欢猫咪。'), false);

  const pos = memory.save({ botId: bot.id, peer: 'group:G1', text: '张三的生日是3月5日，喜欢吃巧克力蛋糕' });
  const neg = memory.save({ botId: bot.id, peer: 'group:G1', text: '张三的生日不是3月5日，喜欢吃巧克力蛋糕' });
  assert.equal(pos.created, true);
  assert.equal(neg.created, true, '相反极性事实绝不可在写入时被去重吞掉');
  const consOpp = consolidateMemories({ db, botId: bot.id, dryRun: true, threshold: 0.75 });
  assert.equal(consOpp.clusterCount, 0, '存量整理绝不可把相反事实归为一簇');

  // 2) 整理按预览 applyPlan 精确执行，并在预览后记录被编辑时拒绝陈旧预览
  const now = Date.now();
  run(db,
    "INSERT INTO memories(bot_id, peer, kind, text, source, importance, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
    bot.id, 'group:G2', 'fact', '阿岚周末固定去西湖边晨跑五公里', 'auto-collect', 4, now - 2000, now - 2000);
  run(db,
    "INSERT INTO memories(bot_id, peer, kind, text, source, importance, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)",
    bot.id, 'group:G2', 'fact', '阿岚周末固定去西湖边晨跑五公里。', 'auto-collect', 2, now - 1000, now - 1000);
  const preview = consolidateMemories({ db, botId: bot.id, dryRun: true });
  assert.equal(preview.clusterCount, 1);
  const dupId = preview.clusters[0].duplicates[0].id;
  // 预览后修改了待归档记忆 -> 必须拒绝陈旧预览
  memory.update({ id: dupId, botId: bot.id, text: '阿岚周末改成去滨江骑行十公里' });
  assert.throws(
    () => consolidateMemories({ db, botId: bot.id, dryRun: false, applyPlan: preview.clusters }),
    /重新扫描预览/,
  );

  // 3) Prompt 预览：传 peer 隔离跨会话记忆、展示 L1 近期背景、且绝不改写 recall_count
  const memA = memory.save({ botId: bot.id, peer: 'group:A', text: 'A群专属暗号是翡翠龙' });
  const memB = memory.save({ botId: bot.id, peer: 'group:B', text: 'B群专属暗号是蓝宝石' });
  memory.saveEpisode({ botId: bot.id, peer: 'group:B', summary: 'B群昨晚聊了蓝宝石矿石' });
  const prevOut = await buildPromptPreview({
    settings: { memory: { enabled: true, recallTopK: 6, recallChars: 1200 } },
    botId: bot.id,
    peer: 'group:B',
    query: '专属暗号',
    db,
    memory,
    knowledge: null,
    members: null,
  });
  const memCtx = prevOut.contexts.find((c) => c.name === 'qqbot:memory');
  assert.ok(memCtx.text.includes('蓝宝石'), '预览应命中本会话记忆');
  assert.ok(memCtx.text.includes('【近期背景】'), '预览应渲染本会话 L1 近期背景');
  assert.ok(!memCtx.text.includes('翡翠龙'), '预览绝不可泄露其他群记忆');
  assert.equal(memory.get({ id: memA.id, botId: bot.id }).recallCount, 0);
  assert.equal(memory.get({ id: memB.id, botId: bot.id }).recallCount, 0, '预览必须严格只读，不可递增 recall_count');
});
