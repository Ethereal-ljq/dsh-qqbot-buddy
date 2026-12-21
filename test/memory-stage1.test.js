import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, closeDb, migrate, run } from '../lib/core/db.js';
import { createOneShot } from '../lib/host/llm.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { createMessagesStore, stripNestedHistoryWrapper } from '../lib/core/messages/store.js';
import { createMemoryCollector, DEFAULT_MAX_TOKENS, MAX_HARD_TOKENS } from '../lib/core/memory/collect.js';
import { recallForPeer, sanitizeRecallQuery } from '../lib/host/recall.js';
import { updateRelations, RELATION_MAX_TOKENS, RELATION_RETRY_MAX_TOKENS } from '../lib/reports/relation.js';
import { createDataTools } from '../lib/tools/data-tools.js';
import { charLength } from '../lib/core/kb/text-search.js';

function setupDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-mem-s1-'));
  const db = openDb(path.join(dir, 'test.db'));
  migrate(db);
  const now = Date.now();
  run(db, 'INSERT INTO bots(id, name, created_at, updated_at) VALUES(?,?,?,?)', 'bot-1', 'bot-1', now, now);
  t.after(() => closeDb(db));
  return {
    db,
    memory: createMemoryStore({ db }),
    messages: createMessagesStore({ db }),
  };
}

test('Stage 1.1 llm.js：reasoningEffort 透传并在 UNSUPPORTED_REASONING_EFFORT 时自动回退', async () => {
  const seen = [];
  const llm = {
    stream(options) {
      seen.push({ ...options });
      if (options.reasoningEffort) {
        const err = new Error('unsupported');
        err.code = 'UNSUPPORTED_REASONING_EFFORT';
        throw err;
      }
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: '{"text":"回退成功","kind":"fact"}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const oneShot = createOneShot({ ctx: { get: (k) => (k === 'llm' ? llm : undefined) } });
  const res = await oneShot.generate({ prompt: 'hi', reasoningEffort: 'low', maxTokens: 512 });
  assert.equal(res.ok, true);
  assert.equal(res.reasoningEffortFallback, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].reasoningEffort, 'low');
  assert.equal(seen[1].reasoningEffort, undefined);
});

test('Stage 1.1 llm.js：finish.kind=error 带 UNSUPPORTED_REASONING_EFFORT 也能自动回退', async () => {
  const seen = [];
  const llm = {
    stream(options) {
      seen.push({ ...options });
      return (async function* () {
        if (options.reasoningEffort) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT', message: 'not supported' } } };
          return;
        }
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const oneShot = createOneShot({ ctx: { get: (k) => (k === 'llm' ? llm : undefined) } });
  const res = await oneShot.generate({ prompt: 'hi', reasoningEffort: 'low' });
  assert.equal(res.ok, true);
  assert.equal(res.reasoningEffortFallback, true);
  assert.equal(seen.length, 2);
});

test('Stage 1.1 llm.js：仅产出 reasoning 且 max-tokens 时返回结构化 emptyReason 与诊断信息', async () => {
  const llm = {
    stream() {
      return (async function* () {
        yield { type: 'reasoning-delta', index: 0, text: '先想一下...' };
        yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 1024 } };
        yield { type: 'finish', reason: { kind: 'max-tokens' } };
      })();
    },
  };
  const oneShot = createOneShot({ ctx: { get: (k) => (k === 'llm' ? llm : undefined) } });
  const res = await oneShot.generate({ prompt: 'hi', maxTokens: 1024 });
  assert.equal(res.ok, false);
  assert.equal(res.emptyReason, 'reasoning-exhausted');
  assert.equal(res.stopReason, 'max-tokens');
  assert.deepEqual(res.blockTypes, ['reasoning']);
  assert.equal(res.usage.outputTokens, 1024);
  assert.match(res.error, /stopReason=max-tokens/);
  assert.match(res.error, /blocks=reasoning/);
});

test('Stage 1.1 collect.js：默认预算 4096/8192，仅推理耗尽触发单次翻倍重试，网络错不重试', async (t) => {
  assert.equal(DEFAULT_MAX_TOKENS, 4096);
  assert.equal(MAX_HARD_TOKENS, 8192);

  const { db, memory } = setupDb(t);
  const calls = [];
  const oneShot = {
    async generate(args) {
      calls.push({ maxTokens: args.maxTokens, reasoningEffort: args.reasoningEffort });
      if (calls.length === 1) {
        return {
          ok: false,
          text: '',
          error: '模型未返回文本（stopReason=max-tokens; blocks=reasoning）',
          emptyReason: 'reasoning-exhausted',
          stopReason: 'max-tokens',
          reasoningEffortFallback: true,
        };
      }
      return { ok: true, text: '{"text":"群友阿岚喜欢喝手冲咖啡","kind":"preference"}', stopReason: 'stop' };
    },
  };
  const collector = createMemoryCollector({ memory, db, oneShot });
  const res = await collector.collectNow({
    botId: 'bot-1',
    peer: 'group:G1',
    transcript: '阿岚: 我天天喝手冲咖啡',
    route: { provider: 'p', model: 'm' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.created, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].maxTokens, 4096);
  assert.equal(calls[0].reasoningEffort, 'low');
  assert.equal(calls[1].maxTokens, 8192);
  assert.equal(calls[1].reasoningEffort, undefined, '已回退 reasoningEffort 后重试不再传');

  // 网络错误不重试
  const netCalls = [];
  const netCollector = createMemoryCollector({
    memory,
    db,
    oneShot: {
      async generate(args) {
        netCalls.push(args);
        return { ok: false, text: '', error: 'ECONNREFUSED', stopReason: 'error' };
      },
    },
  });
  const netRes = await netCollector.collectNow({
    botId: 'bot-1',
    peer: 'group:G2',
    transcript: '测试: hello',
    route: { provider: 'p', model: 'm' },
  });
  assert.equal(netRes.ok, false);
  assert.equal(netCalls.length, 1, '网络错误绝不重试');
  const st = netCollector.getState({ botId: 'bot-1', peer: 'group:G2' });
  assert.equal(st.lastOutcome, 'llm-error');
  assert.match(st.lastReason, /stopReason=error/);
});

test('Stage 1.1 relation.js：maxTokens 提升到 2048 且在 max-tokens 无正文时翻倍重试 4096', async () => {
  assert.equal(RELATION_MAX_TOKENS, 2048);
  assert.equal(RELATION_RETRY_MAX_TOKENS, 4096);
  const calls = [];
  const now = Date.now();
  const flow = {
    list: () => Array.from({ length: 5 }, (_, i) => ({
      senderId: 'U1', senderName: '小张', content: '谢谢你帮大忙了第' + i + '次', createdAt: now - i * 1000,
    })),
  };
  const members = {
    get: () => ({ openid: 'U1', profileJson: { affinity: { level: 0 } } }),
    upsert: () => {},
  };
  const oneShot = {
    async generate(args) {
      calls.push(args.maxTokens);
      if (calls.length === 1) {
        return { ok: false, text: '', emptyReason: 'reasoning-exhausted', stopReason: 'max-tokens' };
      }
      return { ok: true, text: '{"changes":[{"openid":"U1","delta":1,"note":"持续感谢","evidence":"谢谢你帮大忙了第0次"}]}' };
    },
  };
  const res = await updateRelations({
    flow, members, oneShot, botId: 'bot-1', peer: 'group:G1',
    settings: { relation: { enabled: true }, model: { provider: 'p', model: 'm' } },
    now,
  });
  assert.equal(res.ok, true);
  assert.equal(res.changes.length, 1);
  assert.deepEqual(calls, [2048, 4096]);
});

test('Stage 1.2 messages/store.js：剥离嵌套历史块、水位线增量窗口、LIKE 转义修复', (t) => {
  const { messages } = setupDb(t);
  const wrapped = '[Chat history begins]\n甲: 旧话1\n乙: 旧话2\n[Chat history ends]\n[Current message]\n今天去吃拉面吧';
  assert.equal(stripNestedHistoryWrapper(wrapped), '今天去吃拉面吧');

  const m1 = messages.save({ botId: 'bot-1', peer: 'group:G1', senderId: 'U1', senderName: '阿岚', content: wrapped, messageId: 'm1' });
  const m2 = messages.save({ botId: 'bot-1', peer: 'group:G1', senderId: 'U2', senderName: '老周', content: '打折 50% 很划算', messageId: 'm2' });
  const m3 = messages.save({ botId: 'bot-1', peer: 'group:G1', senderId: 'U1', senderName: '阿岚', content: '那周六中午去', messageId: 'm3' });

  // LIKE 字面 % 检索（ESCAPE '\\' 修复）
  const pct = messages.search({ botId: 'bot-1', query: '50%' });
  assert.equal(pct.length, 1);
  assert.equal(pct[0].id, m2.id);

  // 首次水位线窗口（sinceId=0）
  const w1 = messages.transcriptWindow({ botId: 'bot-1', peer: 'group:G1', sinceId: 0, limit: 2 });
  assert.equal(w1.newCount, 2);
  assert.equal(w1.maxId, m2.id);
  assert.equal(w1.hasMore, true);
  assert.ok(!w1.text.includes('[Chat history begins]'), '嵌套历史包装必须被剥离');
  assert.ok(w1.text.includes('今天去吃拉面吧'));

  // 推进水位线到 m2.id，下一窗口附带前文参考 + 只拉 m3
  const w2 = messages.transcriptWindow({ botId: 'bot-1', peer: 'group:G1', sinceId: m2.id, contextLimit: 2 });
  assert.equal(w2.newCount, 1);
  assert.equal(w2.maxId, m3.id);
  assert.ok(w2.text.includes('[前文参考]'));
  assert.ok(w2.text.includes('[新增对话]'));
  assert.ok(w2.text.includes('那周六中午去'));

  // 水位线到最新后 newCount=0
  const w3 = messages.transcriptWindow({ botId: 'bot-1', peer: 'group:G1', sinceId: m3.id });
  assert.equal(w3.newCount, 0);
  assert.equal(w3.text, '');
});

test('Stage 1.2 collect.js：水位线成功推进、llm-error 不推进、无新消息不再重复抽', async (t) => {
  const { db, memory, messages } = setupDb(t);
  const m1 = messages.save({ botId: 'bot-1', peer: 'group:G1', senderName: '阿岚', content: '我养了一只橘猫叫芒果', messageId: 'a1' });
  const m2 = messages.save({ botId: 'bot-1', peer: 'group:G1', senderName: '阿岚', content: '它今年三岁了', messageId: 'a2' });

  let failFirst = true;
  let calls = 0;
  const collector = createMemoryCollector({
    memory,
    db,
    messages,
    oneShot: {
      async generate() {
        calls += 1;
        if (failFirst) {
          failFirst = false;
          return { ok: false, text: '', error: 'upstream 502', stopReason: 'error' };
        }
        return { ok: true, text: '{"text":"阿岚养了一只三岁的橘猫叫芒果","kind":"fact"}' };
      },
    },
  });

  // 第 1 次失败：水位线必须保持 0
  const r1 = await collector.collectNow({ botId: 'bot-1', peer: 'group:G1', route: { provider: 'p', model: 'm' } });
  assert.equal(r1.ok, false);
  assert.equal(collector.getState({ botId: 'bot-1', peer: 'group:G1' }).lastCollectedMsgId, 0);

  // 第 2 次成功：水位线推进到 m2.id
  const r2 = await collector.collectNow({ botId: 'bot-1', peer: 'group:G1', route: { provider: 'p', model: 'm' } });
  assert.equal(r2.ok, true);
  assert.equal(collector.getState({ botId: 'bot-1', peer: 'group:G1' }).lastCollectedMsgId, m2.id);

  // 第 3 次无新消息：不调 LLM，返回 no-new-messages
  const r3 = await collector.collectNow({ botId: 'bot-1', peer: 'group:G1', route: { provider: 'p', model: 'm' } });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'no-new-messages');
  assert.equal(calls, 2, '无新增消息时不应再次调用 LLM');
  assert.ok(m1.id < m2.id);
});

test('Stage 1.3 非对称隐私隔离 + recallTopK + 统一标题 + budgetChars + 去重隔离 + 工具隔离', async (t) => {
  const { memory } = setupDb(t);
  const g1 = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '本群讨论过向量数据库选型方案' });
  const g2 = memory.save({ botId: 'bot-1', peer: 'group:G2', text: '另一个群的向量数据库选型方案' });
  const c1 = memory.save({ botId: 'bot-1', peer: 'c2c:U1', text: '私聊中提到 Mac mini 内存怎么选和向量数据库选型' });
  const c2 = memory.save({ botId: 'bot-1', peer: 'c2c:U2', text: '他人私聊的 Mac mini 内存怎么选' });
  const legacy = memory.save({ botId: 'bot-1', peer: null, text: '历史全局记忆：机器人喜欢吃小鱼干和向量数据库' });

  // 去重不跨 peer
  const dupInGroup = memory.save({ botId: 'bot-1', peer: 'group:G1', text: '私聊中提到 Mac mini 内存怎么选和向量数据库选型' });
  assert.equal(dupInGroup.created, true, '不同 peer 间不应互相去重');
  assert.notEqual(dupInGroup.id, c1.id);

  // 删掉刚插入的测试同文，验证群聊检索绝对不泄露 c2c:U1 / group:G2，但保留 peer IS NULL
  memory.remove({ id: dupInGroup.id, botId: 'bot-1' });
  const groupOut = await recallForPeer({
    memory,
    knowledge: null,
    members: null,
    settings: { memory: { enabled: true, recallTopK: 6, recallChars: 1200 } },
    botId: 'bot-1',
    peer: 'group:G1',
    query: '向量数据库',
  });
  assert.ok(groupOut.memoryText.startsWith('【长期记忆】\n'), '直接命中必须带【长期记忆】标题');
  assert.ok(groupOut.memoryText.includes('本群讨论过'));
  assert.ok(groupOut.memoryText.includes('历史全局记忆'), '保留 peer IS NULL 兼容老记忆');
  assert.ok(!groupOut.memoryText.includes('私聊中提到'), '严禁 c2c 串群');
  assert.ok(!groupOut.memoryText.includes('另一个群'), '严禁跨群串台');

  // 私聊 U1 只看到 c2c:U1 + peer IS NULL，看不到 c2c:U2 和 group:G1
  const dmOut = await recallForPeer({
    memory,
    knowledge: null,
    members: null,
    settings: { memory: { enabled: true, recallTopK: 6, recallChars: 1200 } },
    botId: 'bot-1',
    peer: 'c2c:U1',
    query: 'Mac mini 内存',
  });
  assert.ok(dmOut.memoryText.includes('私聊中提到'));
  assert.ok(!dmOut.memoryText.includes('他人私聊'), '严禁泄露他人私聊');

  // recallTopK 真正生效 + budgetChars 严格约束
  const distinctFacts = [
    '预算测试：阿岚每周二晚上在西湖边跑步五公里',
    '预算测试：老周最爱喝云南保山小粒手冲黑咖啡',
    '预算测试：鱼鱼家里养了两只布偶猫和一只柯基犬',
    '预算测试：小王周末喜欢在滨江公园放风筝露营',
    '预算测试：院长最近在研究本地语音合成和音色克隆',
    '预算测试：小李计划今年秋天去川西自驾看红叶',
  ];
  for (const fact of distinctFacts) {
    memory.save({ botId: 'bot-1', peer: 'group:G1', text: fact });
  }
  const top2 = await recallForPeer({
    memory,
    knowledge: null,
    members: null,
    settings: { memory: { enabled: true, recallTopK: 2, recallChars: 500 } },
    botId: 'bot-1',
    peer: 'group:G1',
    query: '预算测试',
  });
  assert.equal(top2.memoryText.split('\n').length - 1, 2, 'recallTopK=2 必须只返回 2 条');

  const tight = await recallForPeer({
    memory,
    knowledge: null,
    members: null,
    settings: { memory: { enabled: true, recallTopK: 6, recallChars: 45 } },
    botId: 'bot-1',
    peer: 'group:G1',
    query: '预算测试',
  });
  assert.ok(charLength(tight.memoryText) <= 45, '总长度不可超 budgetChars: ' + charLength(tight.memoryText));

  // recallChars=0 返回空
  const zero = await recallForPeer({
    memory,
    knowledge: null,
    members: null,
    settings: { memory: { enabled: true, recallTopK: 6, recallChars: 0 } },
    botId: 'bot-1',
    peer: 'group:G1',
    query: '预算测试',
  });
  assert.equal(zero.memoryText, '');

  // 工具层同样受 peer 隔离保护
  const fakeAgent = {};
  const tools = createDataTools({
    memory,
    botId: 'bot-1',
    manager: { findByAgent: (a) => (a === fakeAgent ? { peer: 'group:G1' } : null) },
  });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const searchRes = await byName.memory_search.execute({ query: '向量数据库', limit: 10 }, { agent: fakeAgent });
  const ids = searchRes.results.map((r) => r.id);
  assert.ok(ids.includes(g1.id));
  assert.ok(ids.includes(legacy.id));
  assert.ok(!ids.includes(c1.id), 'memory_search 工具不可泄露 c2c');
  assert.ok(!ids.includes(g2.id), 'memory_search 工具不可泄露其他群');

  const readSecret = await byName.memory_read.execute({ id: c1.id }, { agent: fakeAgent });
  assert.equal(readSecret.found, false, 'memory_read 不可越权读私聊记忆');
  await assert.rejects(
    () => byName.memory_update.execute({ id: c1.id, content: '篡改' }, { agent: fakeAgent }),
    /不存在/,
  );
  assert.ok(c2.id > 0);
});

test('Stage 1.3 sanitizeRecallQuery：清洗 <@OPENID>、(@you) 与纯符号', () => {
  assert.equal(sanitizeRecallQuery('<@!123456> (@you) 你好吗？'), '你好吗');
  assert.equal(sanitizeRecallQuery('<@ABC_99>   '), '');
  assert.equal(sanitizeRecallQuery('！！！。。。'), '');
});

test('任务模型推理强度用于记忆提炼，截断重试保持独立值', async t => {
  const { db, memory } = setupDb(t);
  const calls = [];
  const collector = createMemoryCollector({ db, memory, oneShot: { async generate(args) {
    calls.push(args.reasoningEffort);
    if (calls.length === 1) return { ok: false, emptyReason: 'reasoning-exhausted', stopReason: 'max-tokens' };
    return { ok: true, text: '{"text":"用户喜欢蓝色","kind":"preference"}' };
  } } });
  await collector.collectNow({ botId: 'bot-1', peer: 'group:1', transcript: '我喜欢蓝色',
    route: { provider: 'p', model: 'm' }, settings: { memory: { extractReasoningEffort: 'turbo' } } });
  assert.deepEqual(calls, ['turbo', 'turbo']);
});
