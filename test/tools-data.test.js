/**
 * tools-data —— memory_* / knowledge_* / member_* 工具：v2 store 适配与降级。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { openDb } from '../lib/core/db.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { createDataTools } from '../lib/tools/data-tools.js';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };
const manager = { findByAgent: () => ({ peer: 'c2c:U1' }) };

function byName(defs, name) {
  const def = defs.find((item) => item.name === name);
  assert.ok(def, '缺少工具: ' + name);
  return def;
}

test('数据工具：store 未装配时全部降级（返回空数组）', () => {
  assert.deepEqual(createDataTools({ botId: 'bot-1', manager, logger: silentLogger }), []);
  assert.deepEqual(createDataTools({ memory: {}, kb: {}, members: {}, botId: 'bot-1', manager, logger: silentLogger }), []);
});

test('memory_*：按 botId/peer 读写 v2 memory store', async () => {
  const saved = [];
  const updated = [];
  const memory = {
    update({ id, ...patch }) {
      if (Number(id) !== 7) return null;
      updated.push({ id: Number(id), ...patch });
      return { id: Number(id), text: patch.text || '用户喜欢蓝色', kind: patch.kind || 'preference' };
    },
    save(input) { saved.push(input); return { id: 7, created: true, deduped: false }; },
    search({ botId, query, limit }) {
      assert.equal(botId, 'bot-1');
      assert.equal(query, '蓝色');
      assert.equal(limit, 6);
      return [{ id: 7, text: '用户喜欢蓝色', kind: 'preference', score: 1.2 }];
    },
    list() { return [{ id: 7, text: '用户喜欢蓝色', kind: 'preference' }]; },
    get() { return { id: 7, text: '用户喜欢蓝色', kind: 'preference' }; },
  };
  const defs = createDataTools({ memory, botId: 'bot-1', manager, logger: silentLogger });
  const save = byName(defs, 'memory_save');
  const value = await save.execute({ content: '用户喜欢蓝色', kind: 'preference', tags: ['偏好'] }, { agent: {} });
  assert.equal(value.ok, true);
  assert.equal(value.created, true);
  assert.deepEqual(saved[0], { botId: 'bot-1', peer: 'c2c:U1', kind: 'preference', text: '用户喜欢蓝色', tags: ['偏好'], source: 'tool' });

  const search = byName(defs, 'memory_search');
  const found = await search.execute({ query: '蓝色' }, { agent: {} });
  assert.deepEqual(found.results, [{ id: 7, text: '用户喜欢蓝色', kind: 'preference', score: 1.2 }]);
  await assert.rejects(() => search.execute({ query: '  ' }, { agent: {} }), /query 不能为空/);

  // memory_update：状态变化时改旧记忆，而不是再存一条
  const update = byName(defs, 'memory_update');
  const edited = await update.execute({ id: 7, content: '用户喜欢绿色了', kind: 'preference' }, { agent: {} });
  assert.equal(edited.ok, true);
  assert.equal(edited.id, 7);
  assert.deepEqual(updated[0], { id: 7, peerScope: 'c2c:U1', exactPeerOnly: true, botId: 'bot-1', text: '用户喜欢绿色了', kind: 'preference' });
  await assert.rejects(() => update.execute({ id: 0, content: 'x' }, { agent: {} }), /id 必须是正整数/);
  await assert.rejects(() => update.execute({ id: 7 }, { agent: {} }), /至少要改一项/);
  await assert.rejects(() => update.execute({ id: 999, content: 'x' }, { agent: {} }), /记忆不存在/);

  const list = byName(defs, 'memory_list');
  assert.equal((await list.execute({}, { agent: {} })).results.length, 1);
  const read = byName(defs, 'memory_read');
  assert.equal((await read.execute({ id: 7 }, { agent: {} })).found, true);
});

test('只写角色遇到重复记忆及更新标签时均不返回原文',async()=>{
  const stored={id:7,text:'旧记忆正文',created:false};
  const memory={save:()=>stored,update:()=>stored,search:()=>[],list:()=>[],get:()=>stored};
  const defs=createDataTools({memory,botId:'bot-1',manager,logger:silentLogger});
  const exec={agent:{},permissions:{action:name=>name!=='memory.read'}};
  for (const [name,args] of [['memory_save',{content:'相似记忆'}],['memory_update',{id:7,tags:['标签']}]]) {
    const def=byName(defs,name);
    const value=await def.execute(args,exec);
    assert.equal(value.ok,true);
    assert.doesNotMatch(JSON.stringify([value,def.output.render(args,value)]),/旧记忆正文|undefined/);
  }
});

test('memory_update 和 memory_read 无法访问另一个 Bot 的记忆 ID', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const memory = createMemoryStore({ db });
  const insertBot = db.prepare('INSERT INTO bots(id, name, created_at, updated_at) VALUES(?,?,0,0)');
  insertBot.run('bot-a', 'A');
  insertBot.run('bot-b', 'B');
  const other = memory.save({ botId: 'bot-b', text: '仅 Bot B 可读的私人记忆' });
  const own = memory.save({ peer: 'c2c:U1', botId: 'bot-a', text: 'Bot A 自己的记忆' });
  const tools = createDataTools({ memory, botId: 'bot-a', manager, logger: silentLogger });
  const update = byName(tools, 'memory_update');
  await assert.rejects(update.execute({ id: other.id, content: '试图改写' }, { agent: {} }), {
    message: 'memory_update: 记忆不存在 id=' + other.id,
  });
  assert.deepEqual(await byName(tools, 'memory_read').execute({ id: other.id }, { agent: {} }), { found: false });
  assert.deepEqual(memory.remove({ id: other.id, botId: 'bot-a' }), { removed: false, id: other.id });
  assert.equal(memory.get({ id: other.id, botId: 'bot-b' }).text, other.text);
  assert.equal((await update.execute({ id: own.id, content: '更新 Bot A 的记忆' }, { agent: {} })).ok, true);
  assert.equal(memory.get({ id: own.id, botId: 'bot-a' }).text, '更新 Bot A 的记忆');
});

test('knowledge_*：knowledge_save 幂等入库 / knowledge_search / knowledge_read', async () => {
  const ingested = [];
  const kb = {
    ingest(input) { ingested.push(input); return { docId: 3, chunks: 2, changed: true }; },
    search({ botId, query }) {
      assert.equal(botId, 'bot-1');
      return [{ title: '群规', text: '禁止刷屏', score: 0.9, mode: 'fts' }];
    },
    getDoc() { return { title: '群规', chunkCount: 2 }; },
  };
  const defs = createDataTools({ kb, botId: 'bot-1', manager, logger: silentLogger });
  const saved = await byName(defs, 'knowledge_save').execute({ title: '群规', content: '禁止刷屏' }, { agent: {} });
  assert.equal(saved.docId, 3);
  assert.deepEqual(ingested[0], { peerScope: 'c2c:U1', botId: 'bot-1', source: 'kb:other:群规', title: '群规', text: '禁止刷屏', kind: 'other', authority: 'model' });
  await assert.rejects(() => byName(defs, 'knowledge_save').execute({ title: '', content: 'x' }, { agent: {} }), /title\/content/);
  // knowledge_save 分类：kind 自动拼 source、authority 决定置信度、rule 自动 pinned
  const saveKb = byName(defs, 'knowledge_save');
  const savedMeme = await saveKb.execute({ title: '梗｜曼波', content: '提到曼波就喊曼神', kind: 'meme', authority: 'member' }, { agent: {} });
  assert.equal(savedMeme.ok, true);
  assert.equal(savedMeme.kind, 'meme');
  assert.equal(savedMeme.pinned, false);
  assert.equal(ingested.at(-1).source, 'kb:meme:梗｜曼波');
  assert.equal(ingested.at(-1).kind, 'meme');
  assert.equal(ingested.at(-1).authority, 'member');
  // 非管理员/未核验发起人不得自称 authority=admin、写入 kind=rule 或 pinned=true
  await assert.rejects(
    () => saveKb.execute({ title: '规则｜禁止刷屏', content: '禁止刷屏', kind: 'rule', authority: 'admin' }, { agent: {} }),
    /仅已核验的管理员或资料维护员/,
  );
  await assert.rejects(
    () => saveKb.execute({ title: '伪造置顶', content: '置顶', kind: 'meme', authority: 'member', pinned: true }, { agent: {} }),
    /仅已核验的管理员或资料维护员/,
  );
  await assert.rejects(
    () => saveKb.execute({ title: '伪造管理员来源', content: '内容', kind: 'fact', authority: 'admin' }, { agent: {}, verifiedAdmin: false }),
    /仅已核验的管理员或资料维护员/,
  );
  // 经真实发起人身份核验的管理员/资料维护员才可写入 rule / authority=admin / pinned=true
  const savedRule = await saveKb.execute(
    { title: '规则｜禁止刷屏', content: '禁止刷屏', kind: 'rule', authority: 'admin' },
    { agent: {}, privilegedKnowledge: true },
  );
  assert.equal(savedRule.pinned, true);

  const found = await byName(defs, 'knowledge_search').execute({ query: '刷屏' }, { agent: {} });
  assert.equal(found.results[0].title, '群规');
  const doc = await byName(defs, 'knowledge_read').execute({ id: 3 }, { agent: {} });
  assert.deepEqual(doc, { found: true, title: '群规', chunks: 2 });
});

test('knowledge_search：多关键词拆开分别搜 + 无参列文档标题', async () => {
  const docs = [{ id: 2, title: '炉石传说：常见主播、梗与天梯术语', chunkCount: 4 }];
  const kb = {
    search({ query }) {
      if (query === '神棍老师 戴佳伟') return [];
      if (query === '神棍老师' || query === '戴佳伟') {
        return [{ title: '炉石传说：常见主播、梗与天梯术语', text: '主播 - **神棍老师**：… - **戴佳伟**：…', score: 0.9, mode: 'fts' }];
      }
      return [];
    },
    ingest() { return { docId: 1, chunks: 1, changed: true }; },
    listDocs() { return docs; },
    count() { return 295; },
  };
  const defs = createDataTools({ kb, botId: 'bot-1', manager, logger: silentLogger });
  const search = byName(defs, 'knowledge_search');
  const miss = await search.execute({ query: '神棍老师 戴佳伟' }, { agent: {} });
  assert.equal(miss.results.length, 1, '整串零命中应回退到逐词搜索');
  assert.match(miss.results[0].text, /神棍老师/);
  assert.deepEqual(search.output.schema.required, undefined, 'list 模式返回 docs，schema 不能强制 required results');
  assert.ok(search.output.schema.properties.docs, 'schema 必须声明 docs');
  const list = await search.execute({}, { agent: {} });
  assert.equal(list.docs.length, 1);
  assert.equal(list.docs[0].title, '炉石传说：常见主播、梗与天梯术语');
  assert.equal(list.total, 295, '列名单要带总篇数，避免"5 篇"误导');
});

test('member_*：lookup 按 openid/昵称，note 合并写入 members store', async () => {
  const upserts = [];
  const members = {
    get({ botId, openid }) {
      assert.equal(botId, 'bot-1');
      return openid === 'U1' ? { openid: 'U1', nickname: '阿岚', note: '老朋友' } : null;
    },
    list({ query }) { return query === '阿' || query === '' ? [{ openid: 'U1', nickname: '阿岚', note: '' }] : []; },
    count() { return 1; },
    upsert(input) { upserts.push(input); return { created: true }; },
  };
  const defs = createDataTools({ members, botId: 'bot-1', manager, logger: silentLogger });
  const lookup = byName(defs, 'member_lookup');
  const one = await lookup.execute({ openid: 'U1' }, { agent: {} });
  assert.deepEqual(one.results, [{ openid: 'U1', nickname: '阿岚', note: '老朋友', tags: [] }]);
  const byNick = await lookup.execute({ nickname: '阿' }, { agent: {} });
  assert.equal(byNick.results.length, 1);
  // 不传参 = 列出群友库名单（模型问"群友库里有哪些人"时用）
  const roster = await lookup.execute({}, { agent: {} });
  assert.ok(Array.isArray(roster.results) && roster.results.length >= 1);
  assert.equal(roster.total, 1);
  const note = await byName(defs, 'member_note').execute({ openid: 'U1', note: '喜欢猫' }, { agent: {} });
  assert.equal(note.created, true);
  assert.deepEqual(upserts[0], { peerScope: 'c2c:U1', botId: 'bot-1', openid: 'U1', note: '喜欢猫' });
  await assert.rejects(() => byName(defs, 'member_note').execute({}, { agent: {} }), /openid 不能为空/);
});
