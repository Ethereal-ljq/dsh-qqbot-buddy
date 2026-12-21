import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, closeDb, migrate, schemaVersion, run, get } from '../lib/core/db.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { createMessagesStore } from '../lib/core/messages/store.js';
import { createMembersStore } from '../lib/core/members/store.js';
import { createMemoryCollector, parseCollectOutput } from '../lib/core/memory/collect.js';
import { recallForPeer } from '../lib/host/recall.js';
import { routes as memoryRoutes } from '../lib/console/api/memories.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-mem-s2-'));
  const db = openDb(path.join(dir, 'test.db'));
  migrate(db);
  const now = Date.now();
  run(db, 'INSERT INTO bots(id, name, created_at, updated_at) VALUES(?,?,?,?)', 'bot-1', 'bot-1', now, now);
  t.after(() => closeDb(db));
  return {
    db,
    memory: createMemoryStore({ db }),
    messages: createMessagesStore({ db }),
    members: createMembersStore({ db }),
  };
}

test('Stage 2.1 v15 迁移：表与新列就绪、幂等执行、FTS5 仍正常同步', (t) => {
  const { db, memory } = setup(t);
  assert.ok(schemaVersion(db) >= 15);
  // 再次 migrate 幂等
  assert.ok(migrate(db) >= 15);

  const globalMem = memory.save({ botId: 'bot-1', peer: null, text: '全局设定：叫我小鱼助手' });
  assert.equal(globalMem.scope, 'bot');
  assert.equal(globalMem.importance, 3);
  assert.equal(globalMem.recallCount, 0);
  assert.equal(globalMem.archivedAt, null);

  const ep = memory.saveEpisode({
    botId: 'bot-1',
    peer: 'group:G1',
    summary: '大家讨论了周末去西湖骑行和拍樱花',
    topics: ['骑行', '樱花'],
    msgFromId: 1,
    msgToId: 10,
  });
  assert.ok(ep.id > 0);
  assert.deepEqual(ep.topics, ['骑行', '樱花']);

  // FTS 检索仍正常且软归档后不可检索
  assert.equal(memory.search({ botId: 'bot-1', query: '小鱼助手' }).length, 1);
  memory.archive({ id: globalMem.id, botId: 'bot-1' });
  assert.equal(memory.search({ botId: 'bot-1', query: '小鱼助手' }).length, 0);
  assert.equal(memory.list({ botId: 'bot-1' }).length, 0);
  assert.equal(memory.list({ botId: 'bot-1', includeArchived: true }).length, 1);
  const restored = memory.restore({ id: globalMem.id, botId: 'bot-1' });
  assert.equal(restored.archivedAt, null);
  assert.equal(memory.search({ botId: 'bot-1', query: '小鱼助手' }).length, 1);
});

test('Stage 2.2 昵称归一 + 检索旧记忆 + ADD/UPDATE/DELETE + Episode 原子提交 + 跨 peer 越权拦截', async (t) => {
  const { db, memory, messages, members } = setup(t);
  members.upsert({ botId: 'bot-1', openid: 'OPENID_YUAN', nickname: '院长' });
  members.upsert({ botId: 'bot-1', openid: 'OPENID_ALAN', nickname: '阿岚' });

  const oldPlan = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '院长计划周六去爬宝石山', kind: 'event', subjectId: 'OPENID_YUAN' });
  const obsolete = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '阿岚目前还在用旧款 Intel 笔记本', kind: 'fact', subjectId: 'OPENID_ALAN' });
  const secretDm = memory.save({ botId: 'bot-1', peer: 'c2c:OPENID_YUAN', text: '私聊秘密：院长银行卡密码提示', kind: 'fact', subjectId: 'OPENID_YUAN' });

  messages.save({ botId: 'bot-1', peer: 'group:G1', senderId: 'OPENID_YUAN', senderName: '', content: '这周六下雨，爬山改到周日下午吧', messageId: 'm1' });
  const lastMsg = messages.save({ botId: 'bot-1', peer: 'group:G1', senderId: 'OPENID_ALAN', senderName: '', content: '我刚换了 M4 MacBook，另外院长喜欢赛博朋克立绘风', messageId: 'm2' });

  let capturedPrompt = '';
  const collector = createMemoryCollector({
    memory,
    db,
    messages,
    members,
    oneShot: {
      async generate(args) {
        capturedPrompt = args.prompt;
        return {
          ok: true,
          text: JSON.stringify({
            episode: '院长把爬山改到了周日下午，阿岚换了 M4 MacBook',
            topics: ['爬山', 'MacBook'],
            ops: [
              { op: 'update', id: oldPlan.id, text: '院长把爬宝石山改到了周日下午', kind: 'event', subject: '院长', importance: 4, ttlDays: 7 },
              { op: 'delete', id: obsolete.id },
              // 恶意/误判尝试删私聊记忆：必须被 allowIds + exactPeer 拦截
              { op: 'delete', id: secretDm.id },
              { op: 'add', text: '院长喜欢赛博朋克立绘风格', kind: 'preference', subject: '院长', importance: 5 },
            ],
          }),
        };
      },
    },
  });

  const res = await collector.collectNow({ botId: 'bot-1', peer: 'group:G1', route: { provider: 'p', model: 'm' } });
  assert.equal(res.ok, true);
  assert.equal(res.created, 1);
  assert.equal(res.updated, 1);
  assert.equal(res.deleted, 1);
  assert.ok(res.episode && res.episode.summary.includes('周日下午'));

  // 转录应完成昵称归一（出现 院长: / 阿岚: 而不是裸 OPENID）
  assert.ok(capturedPrompt.includes('院长: 这周六下雨'));
  assert.ok(capturedPrompt.includes('阿岚: 我刚换了 M4 MacBook'));
  assert.ok(!capturedPrompt.includes('私聊秘密'), '已有候选绝不可带入私聊记忆');

  // 校验库内最终状态
  const updatedOld = memory.get({ id: oldPlan.id, botId: 'bot-1' });
  assert.equal(updatedOld.text, '院长把爬宝石山改到了周日下午');
  assert.equal(updatedOld.importance, 4);
  assert.ok(updatedOld.expiresAt > Date.now());

  const archivedObsolete = memory.get({ id: obsolete.id, botId: 'bot-1' });
  assert.ok(archivedObsolete.archivedAt > 0, '过时记忆应被软归档');

  const untouchedDm = memory.get({ id: secretDm.id, botId: 'bot-1' });
  assert.equal(untouchedDm.archivedAt, null, '跨 peer 删除必须被严格拦截');

  const addedRows = memory.findBySubjects({ botId: 'bot-1', subjectIds: ['OPENID_YUAN'], peerScope: 'group:G1' });
  assert.ok(addedRows.some((r) => r.text.includes('赛博朋克立绘风格') && r.importance === 5));

  // 水位线已推进到 lastMsg.id
  assert.equal(collector.getState({ botId: 'bot-1', peer: 'group:G1' }).lastCollectedMsgId, lastMsg.id);
});

test('Stage 2.2 parseCollectOutput：区分合法空结果与乱码，兼容旧版逐行 JSON', () => {
  const validEmpty = parseCollectOutput('{"episode":"","ops":[]}');
  assert.equal(validEmpty.malformed, false);
  assert.equal(validEmpty.ops.length, 0);

  const malformed = parseCollectOutput('对不起我无法完成这个请求');
  assert.equal(malformed.malformed, true);

  const legacy = parseCollectOutput('{"text":"用户爱吃抹茶冰淇淋","kind":"preference"}');
  assert.equal(legacy.malformed, false);
  assert.equal(legacy.format, 'legacy');
  assert.equal(legacy.ops.length, 1);
  assert.equal(legacy.ops[0].op, 'add');
});

test('Stage 2.3 三路召回：L1 近期背景 + 主体定向召回（不泄私聊）+ 仅对实际送达条目 touchRecalled', async (t) => {
  const { memory, members } = setup(t);
  members.upsert({ botId: 'bot-1', peerScope: 'group:G1', openid: 'OPENID_YUAN', nickname: '院长', profile: { nicknames: ['大院长'] } });
  members.upsert({ botId: 'bot-1', peerScope: 'group:G1', openid: 'OPENID_U2', nickname: '小赵' });

  memory.saveEpisode({
    botId: 'bot-1',
    peer: 'group:G1',
    summary: '昨晚大家聊了新番推荐和配音演员',
    topics: ['新番'],
  });
  const yuanGroupMem = memory.save({
    botId: 'bot-1',
    peer: 'group:G1',
    text: '形象设定：戴金丝眼镜、穿白色实验大褂、手里端着保温杯',
    subjectId: 'OPENID_YUAN',
    importance: 5,
  });
  const yuanPrivateMem = memory.save({
    botId: 'bot-1',
    peer: 'c2c:OPENID_YUAN',
    text: '私聊独白：其实最近压力很大想休假',
    subjectId: 'OPENID_YUAN',
    importance: 5,
  });
  const untouchedMem = memory.save({
    botId: 'bot-1',
    peer: 'group:G1',
    text: '完全无关的另一条记忆关于天气预报',
    importance: 1,
  });

  // 「画一张院长这样的图」里没有任何「金丝眼镜/实验大褂」词面，靠通道 2 主体定向命中！
  const out = await recallForPeer({
    memory,
    knowledge: null,
    members,
    settings: { memory: { enabled: true, recallTopK: 6, recallChars: 1200 }, members: { enabled: true } },
    botId: 'bot-1',
    peer: 'group:G1',
    senderId: 'OPENID_U2',
    query: '画一张院长这样的图',
  });

  assert.ok(out.memoryText.includes('【近期背景】'), '应注入 L1 近期背景');
  assert.ok(out.memoryText.includes('新番推荐'));
  assert.ok(out.memoryText.includes('【长期记忆】'));
  assert.ok(out.memoryText.includes('戴金丝眼镜'), '主体定向召回应命中院长形象设定');
  assert.ok(!out.memoryText.includes('压力很大想休假'), '主体定向召回严禁把院长私聊串入群聊');

  // 校验 touchRecalled：仅命中的 yuanGroupMem 计数 +1，未送达的保持 0
  assert.equal(memory.get({ id: yuanGroupMem.id, botId: 'bot-1' }).recallCount, 1);
  assert.ok(memory.get({ id: yuanGroupMem.id, botId: 'bot-1' }).lastRecalledAt > 0);
  assert.equal(memory.get({ id: yuanPrivateMem.id, botId: 'bot-1' }).recallCount, 0);
  assert.equal(memory.get({ id: untouchedMem.id, botId: 'bot-1' }).recallCount, 0);
});

test('Stage 2.3 控制台路由顺序：/api/memories/episodes 位于 /api/memories/:id 之前且可正常返回', async (t) => {
  const { db, memory } = setup(t);
  const epIdx = memoryRoutes.findIndex((r) => r.method === 'GET' && r.path === '/api/memories/episodes');
  const idIdx = memoryRoutes.findIndex((r) => r.method === 'GET' && r.path === '/api/memories/:id');
  assert.ok(epIdx >= 0 && idIdx > epIdx, '/api/memories/episodes 必须注册在 /api/memories/:id 之前');

  memory.saveEpisode({ botId: 'bot-1', peer: 'group:G1', summary: '测试情景摘要' });
  const handler = memoryRoutes[epIdx].handler;
  const rows = await handler({
    deps: { db, memory },
    query: new URLSearchParams({ bot: 'bot-1' }),
    params: {},
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].summary, '测试情景摘要');
});

test('Codex 审阅回归：自动提炼遵守水位线不重跑已处理转录；只更新正文时不清空既有 subject_id', async (t) => {
  const { db, memory, messages, members } = setup(t);
  members.upsert({ botId: 'bot-1', openid: 'OPENID_YUAN', nickname: '院长' });

  // 预置一条带 subject_id 的偏好记忆
  const pref = memory.save({
    botId: 'bot-1',
    peer: 'group:G1',
    text: '院长喜欢喝美式咖啡',
    kind: 'preference',
    subjectId: 'OPENID_YUAN',
  });
  messages.save({
    botId: 'bot-1',
    peer: 'group:G1',
    senderId: 'OPENID_YUAN',
    senderName: '院长',
    content: '现在改喝燕麦拿铁了',
    messageId: 'msg-1',
  });

  let llmCalls = 0;
  const collector = createMemoryCollector({
    memory,
    db,
    messages,
    members,
    oneShot: {
      async generate() {
        llmCalls += 1;
        return {
          ok: true,
          text: JSON.stringify({
            episode: '院长从美式改喝燕麦拿铁',
            ops: [
              // 故意省略 subject 字段，检验既有 subject_id 不被清空
              { op: 'update', id: pref.id, text: '院长现在喜欢喝燕麦拿铁', kind: 'preference' },
            ],
          }),
        };
      },
    },
  });

  // 第一次自动触发：处理 msg-1，推进水位线并更新正文
  const first = await collector.maybeCollect({
    botId: 'bot-1',
    peer: 'group:G1',
    transcript: '院长: 现在改喝燕麦拿铁了',
    settings: { memory: { enabled: true, autoExtractEvery: 1 } },
    route: { provider: 'p', model: 'm' },
  });
  assert.equal(first.triggered, true);
  assert.equal(llmCalls, 1);

  const afterUpdate = memory.get({ id: pref.id, botId: 'bot-1' });
  assert.equal(afterUpdate.text, '院长现在喜欢喝燕麦拿铁');
  assert.equal(afterUpdate.subjectId, 'OPENID_YUAN', '只更新正文时必须保留原有 subject_id');

  // 第二次自动触发（消息库无新增，但调用方仍附带旧内存转录）：必须返回 no-new-messages，绝不重跑 LLM
  const second = await collector.maybeCollect({
    botId: 'bot-1',
    peer: 'group:G1',
    transcript: '院长: 现在改喝燕麦拿铁了',
    settings: { memory: { enabled: true, autoExtractEvery: 1 } },
    route: { provider: 'p', model: 'm' },
  });
  assert.equal(second.triggered, false);
  assert.equal(second.reason, 'no-new-messages');
  assert.equal(llmCalls, 1, '已追平水位线后自动提炼不得重跑旧转录');
  assert.equal(memory.listEpisodes({ botId: 'bot-1', peer: 'group:G1' }).length, 1, '不得生成重复情景摘要');

  // 手动粘贴转录（collectNow）：水位线已追平时仍允许显式处理人工粘贴文本
  const manual = await collector.collectNow({
    botId: 'bot-1',
    peer: 'group:G1',
    transcript: '手工粘贴：阿岚下周去出差',
    route: { provider: 'p', model: 'm' },
  });
  assert.equal(manual.ok, true);
  assert.equal(llmCalls, 2);
});
