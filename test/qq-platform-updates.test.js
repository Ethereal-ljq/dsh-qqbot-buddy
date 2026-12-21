/**
 * QQ API v2 近期变更（2026-11-16 / 2026-11-17 / 2026-12-11）回归测试：
 *  1. 群内昵称 member_nickname 优先展示 + 按群独立存储（不污染跨群档案）+ 召回命中群名片；
 *  2. 私聊下发昵称/头像自动提取；
 *  3. GET /v2/groups/{group_openid}/info 与 GET /v2/users/{user_openid}/info 同步真实群名/资料，
 *     不覆盖用户手填备注名，无权限时静默降级不抛异常。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { openDb, schemaVersion } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { createMembersStore } from '../lib/core/members/store.js';
import { createConversationsStore } from '../lib/core/conversations/store.js';
import { recallForPeer, memberPromptLine, resolveMentionedMembers } from '../lib/host/recall.js';
import { fetchGroupInfo, fetchUserInfo, syncPeerInfo, syncBotConversationsInfo } from '../lib/qq/platform-info.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { createDataTools } from '../lib/tools/data-tools.js';
import { assembleAgentBody } from '../lib/qq/inbound.js';
import { createOutboundHandler } from '../lib/qq/outbound.js';
import { createQqDiagnostics } from '../lib/qq/diagnostics.js';
import { PROMPT_CONTEXTS, PROMPT_SECTIONS } from '../lib/host/prompt.js';
import { createHarness } from './console-helpers.js';

test('v31 群友库支持按群独立存储 group_nickname 与 group_role，召回优先展示本群名片且可按群名片检索', async () => {
  const db = openDb(':memory:');
  try {
    assert.equal(schemaVersion(db), 31);
    const config = createConfigStore({ db });
    const bot = config.createBot({ name: '鱼鱼', appId: 'app-1' });
    const members = createMembersStore({ db });

    // 同一群友在群 A 和群 B 有不同的群名片，全局 QQ 昵称统一保留
    members.upsert({ botId: bot.id, peerScope: 'group:GA', openid: 'U1', nickname: '小王', groupNickname: '摸鱼王' });
    members.upsert({ botId: bot.id, peerScope: 'group:GB', openid: 'U1', nickname: '小王', groupNickname: '开黑队长' });

    const listA = members.list({ botId: bot.id, peer: 'group:GA' });
    assert.equal(listA.length, 1);
    assert.equal(listA[0].nickname, '小王');
    assert.equal(listA[0].groupNickname, '摸鱼王');
    assert.deepEqual(listA[0].groupNicknames, { 'group:GA': '摸鱼王', 'group:GB': '开黑队长' });

    // 按群名片搜索命中
    const searchA = members.list({ botId: bot.id, peer: 'group:GA', query: '摸鱼' });
    assert.equal(searchA.length, 1);
    assert.equal(searchA[0].openid, 'U1');

    // 召回注入按所在群展示群名片，并保留 QQ 昵称
    const lineA = memberPromptLine(listA[0], { isSender: true, peer: 'group:GA' });
    assert.match(lineA, /群友 摸鱼王/);
    assert.match(lineA, /QQ昵称 小王/);
    const lineB = memberPromptLine(listA[0], { isSender: true, peer: 'group:GB' });
    assert.match(lineB, /群友 开黑队长/);

    // 文本中提到群名片可解析命中
    const hits = resolveMentionedMembers('找一下开黑队长', listA, { peer: 'group:GB' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].member.openid, 'U1');

    const recalled = await recallForPeer({
      members,
      settings: { members: { enabled: true } },
      botId: bot.id,
      query: '刚才摸鱼王说了什么',
      peer: 'group:GA',
    });
    assert.match(recalled.memberText, /群友 摸鱼王/);
  } finally {
    db.close();
  }
});

test('QQ 平台群名/用户信息同步：自动填充空备注、绝不覆盖手填备注、接口失败静默返回', async () => {
  const db = openDb(':memory:');
  try {
    const config = createConfigStore({ db });
    const botRecord = config.createBot({ name: '鱼鱼', appId: 'app-1' });
    const convStore = createConversationsStore({ db });
    const members = createMembersStore({ db });

    // 群 1 未填备注，群 2 已手动填备注，群 3 接口 403 无权限
    convStore.allowPeer(botRecord.id, 'group:G1');
    convStore.allowPeer(botRecord.id, 'group:G2', { name: '我的亲友小群' });
    convStore.allowPeer(botRecord.id, 'group:G3');
    convStore.allowPeer(botRecord.id, 'c2c:U1');

    const fakeBot = {
      api: {
        async get(path) {
          if (path === '/v2/groups/G1/info') {
            return {
              group_openid: 'G1',
              group_name: '读书分享会',
              group_finger_memo: '每周共读',
              group_member_num: 42,
              owner_openid: 'OWNER_1',
              union_group_openid: 'UNION_G1',
            };
          }
          if (path === '/v2/groups/G2/info') {
            return { group_openid: 'G2', group_name: '真实群名二号', group_member_num: 12 };
          }
          if (path === '/v2/groups/G3/info') {
            throw Object.assign(new Error('forbidden'), { status: 403, code: 11254 });
          }
          if (path === '/v2/users/U1/info') {
            return { username: '七七', avatar: 'https://q.qlogo.cn/u1' };
          }
          throw new Error('unexpected path: ' + path);
        },
      },
    };

    const g1 = await fetchGroupInfo(fakeBot, 'G1');
    assert.equal(g1.ok, true);
    assert.equal(g1.groupName, '读书分享会');
    assert.equal(g1.memberNum, 42);
    assert.equal(g1.ownerOpenid, 'OWNER_1');

    const u1 = await fetchUserInfo(fakeBot, 'U1');
    assert.equal(u1.ok, true);
    assert.equal(u1.nickname, '七七');

    const summary = await syncBotConversationsInfo({
      bot: fakeBot,
      db,
      members,
      botId: botRecord.id,
      appId: 'app-1',
    });
    assert.equal(summary.total, 4);
    assert.equal(summary.synced, 3);
    assert.equal(summary.updated, 2); // G1 和 U1 自动填充名称，G2 保留人工备注
    assert.equal(summary.failed, 1);  // G3 403

    const conv1 = convStore.getConversation(botRecord.id, 'group:G1');
    assert.equal(conv1.name, '读书分享会');
    assert.equal(conv1.meta.qqGroupName, '读书分享会');
    assert.equal(conv1.meta.memberNum, 42);
    assert.equal(conv1.meta.ownerOpenid, 'OWNER_1');

    const conv2 = convStore.getConversation(botRecord.id, 'group:G2');
    assert.equal(conv2.name, '我的亲友小群', '绝不覆盖用户手动填写的备注名');
    assert.equal(conv2.meta.qqGroupName, '真实群名二号');

    const convU1 = convStore.getConversation(botRecord.id, 'c2c:U1');
    assert.equal(convU1.name, '七七');
    const mU1 = members.get({ botId: botRecord.id, openid: 'U1' });
    assert.equal(mU1.nickname, '七七');

    // 单群同步错误不抛异常
    const errRes = await syncPeerInfo({ bot: fakeBot, db, members, botId: botRecord.id, peer: 'group:G3' });
    assert.equal(errRes.ok, false);
    assert.match(errRes.error, /403/);
  } finally {
    db.close();
  }
});

test('控制台 POST /api/conversations/sync-info 接口可按单群或整机同步群名', async (t) => {
  const fakeBot = {
    api: {
      async get(path) {
        if (path === '/v2/groups/G_SYNC/info') {
          return { group_openid: 'G_SYNC', group_name: '同步测试群', group_member_num: 18 };
        }
        throw new Error('not found');
      },
    },
  };
  let botId = '';
  const h = await createHarness({
    depsFactory() {
      return {
        getHost: () => ({
          runtimeOf: (id) => (id === botId ? { transport: { bot: fakeBot } } : null),
        }),
      };
    },
  });
  t.after(() => h.close());
  await h.loginOk();
  const bot = h.config.createBot({ name: '鱼鱼', appId: 'app-1' });
  botId = bot.id;
  createConversationsStore({ db: h.db }).allowPeer(bot.id, 'group:G_SYNC');

  const res = await h.request('POST', '/api/conversations/sync-info?bot=' + bot.id, {
    body: { botId: bot.id, peer: 'group:G_SYNC' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.synced, 1);
  assert.equal(res.data.updated, 1);
  assert.equal(res.data.detail.row.displayName, '同步测试群');
  assert.equal(res.data.detail.row.meta.memberNum, 18);
});

test('跨群群友隔离与防撞机器人名：A 群的鱼尾绝不串进 B 群，喊机器人名鱼鱼不误召回群友', async () => {
  const db = openDb(':memory:');
  try {
    const config = createConfigStore({ db });
    const bot = config.createBot({ name: '鱼鱼', appId: 'app-1' });
    const members = createMembersStore({ db });

    // A 群的鱼尾带着「鱼鱼」「宝宝」等别名；B 群只有馄饨
    members.upsert({
      botId: bot.id, peerScope: 'group:GA', openid: 'U_YUWEI', nickname: '鱼尾',
      profileJson: { nicknames: ['宝宝', '鱼尾', '鱼鱼'] },
    });
    members.upsert({
      botId: bot.id, peerScope: 'group:GB', openid: 'U_HUNTUN', nickname: '馄饨的馅儿是甜的',
    });

    // 在 B 群提到「鱼鱼」「宝宝」「鱼尾」均绝不能召回 A 群的鱼尾
    const recalledB = await recallForPeer({
      members,
      settings: { members: { enabled: true } },
      botId: bot.id,
      botName: '鱼鱼',
      query: '鱼鱼 宝宝 鱼尾在不在',
      senderId: 'U_HUNTUN',
      peer: 'group:GB',
    });
    assert.match(recalledB.memberText, /馄饨的馅儿是甜的/);
    assert.doesNotMatch(recalledB.memberText, /鱼尾/);

    // 在 A 群只喊机器人名「鱼鱼」不应误召回鱼尾；明确喊「鱼尾」才召回
    const recalledABotName = await recallForPeer({
      members,
      settings: { members: { enabled: true } },
      botId: bot.id,
      botName: '鱼鱼',
      query: '鱼鱼今天天气怎么样',
      peer: 'group:GA',
    });
    assert.doesNotMatch(recalledABotName.memberText, /鱼尾/);

    const recalledAExplicit = await recallForPeer({
      members,
      settings: { members: { enabled: true } },
      botId: bot.id,
      botName: '鱼鱼',
      query: '鱼尾刚才买了啥手柄',
      peer: 'group:GA',
    });
    assert.match(recalledAExplicit.memberText, /鱼尾/);
  } finally {
    db.close();
  }
});

test('新放行群聊默认 strict 严格隔离：单群 strict 绝不读取全机公共记忆，shared 群可读', () => {
  const db = openDb(':memory:');
  try {
    const config = createConfigStore({ db });
    const bot = config.createBot({ name: '鱼鱼', appId: 'app-1' });
    const convStore = createConversationsStore({ db });
    const memory = createMemoryStore({ db });

    // 新放行群 G_STRICT 默认 dataMode='strict'；G_SHARED 显式设为 shared
    const strictConv = convStore.allowPeer(bot.id, 'group:G_STRICT', { name: '严谨新群' });
    assert.equal(strictConv.overrides.dataMode, 'strict');
    convStore.allowPeer(bot.id, 'group:G_SHARED', { name: '共享主力群', dataMode: 'shared' });

    // 写入一条全机公共记忆（peer=NULL）与一条 G_STRICT 专属记忆
    memory.save({ botId: bot.id, peer: null, scope: 'bot', text: '全局公共梗戴佳伟' });
    memory.save({ botId: bot.id, peer: 'group:G_STRICT', scope: 'peer', text: '严谨新群专属暗号芝麻开门' });

    const strictList = memory.list({ botId: bot.id, peerScope: 'group:G_STRICT', limit: 20 });
    assert.equal(strictList.length, 1);
    assert.match(strictList[0].text, /芝麻开门/);

    const strictSearch = memory.search({ botId: bot.id, peerScope: 'group:G_STRICT', query: '戴佳伟', limit: 10 });
    assert.equal(strictSearch.length, 0, 'strict 群绝不可检索到全局公共记忆');

    const sharedSearch = memory.search({ botId: bot.id, peerScope: 'group:G_SHARED', query: '戴佳伟', limit: 10 });
    assert.equal(sharedSearch.length, 1, 'shared 群可读取全局公共记忆');
  } finally {
    db.close();
  }
});

test('group_info 与升级版 member_lookup 严格限定当前群且带本群名片', async () => {
  const db = openDb(':memory:');
  try {
    const config = createConfigStore({ db });
    const bot = config.createBot({ name: '鱼鱼', appId: 'app-1' });
    const convStore = createConversationsStore({ db });
    const members = createMembersStore({ db });

    convStore.allowPeer(bot.id, 'group:GA', { name: '摸鱼主力群' });
    convStore.saveConversationMeta(bot.id, 'group:GA', {
      qqGroupName: '真实主力群名',
      groupMemo: '开心摸鱼',
      memberNum: 26,
      ownerOpenid: 'U_OWNER',
    });
    members.upsert({ botId: bot.id, peerScope: 'group:GA', openid: 'U_OWNER', nickname: '七七', groupNickname: '群主大大' });
    members.upsert({ botId: bot.id, peerScope: 'group:GB', openid: 'U_OTHER', nickname: '别群的人' });

    const agent = { id: 'ag-1' };
    const manager = { findByAgent: (a) => (a === agent ? { peer: 'group:GA' } : null) };
    const tools = createDataTools({ db, members, botId: bot.id, manager });
    const groupInfoTool = tools.find((t) => t.name === 'group_info');
    const lookupTool = tools.find((t) => t.name === 'member_lookup');
    assert.ok(groupInfoTool);
    assert.ok(lookupTool);

    const gOut = await groupInfoTool.execute({}, { agent });
    assert.equal(gOut.name, '摸鱼主力群');
    assert.equal(gOut.qqGroupName, '真实主力群名');
    assert.equal(gOut.memberNum, 26);
    assert.equal(gOut.ownerName, '群主大大');
    assert.equal(gOut.recordedMembers, 1);

    const mOut = await lookupTool.execute({}, { agent });
    assert.equal(mOut.total, 1);
    assert.equal(mOut.results.length, 1);
    assert.equal(mOut.results[0].openid, 'U_OWNER');
    assert.equal(mOut.results[0].groupNickname, '群主大大');
    assert.equal(mOut.results.some((r) => r.openid === 'U_OTHER'), false, '绝不返回其他群的群友');
  } finally {
    db.close();
  }
});

test('随机/自适应插话提示区分与 [NO_REPLY] 静默不发送', async () => {
  const adaptiveBody = assembleAgentBody({
    scope: 'group',
    message: { senderId: 'U1', senderName: '阿岚', content: '哈哈哈哈' },
    state: { triggerReason: 'adaptive', forced: false, history: [{ senderId: 'U2', senderName: '小王', content: '昨晚通宵打游戏' }] },
  });
  assert.match(adaptiveBody, /\[群聊旁听 · 可选插话\]/);
  assert.match(adaptiveBody, /\[NO_REPLY\]/);

  const directBody = assembleAgentBody({
    scope: 'group',
    message: { senderId: 'U1', senderName: '阿岚', content: '在吗' },
    state: { triggerReason: 'mention', forced: true, mention: { wasMentioned: true } },
  });
  assert.match(directBody, /\[直接对话\]/);
  assert.doesNotMatch(directBody, /\[NO_REPLY\]/);

  // 验证 outbound 遇到 [NO_REPLY] 时静默跳过发送
  const sent = [];
  const record = { sessionId: 'sess-1', peer: 'group:GA', replyTarget: { scope: 'group', targetId: 'GA', msgId: 'm1' } };
  const stats = { replies: 0 };
  const outbound = createOutboundHandler({
    manager: { findBySessionId: () => record },
    getSender: () => ({ sendMarkdown: async (...args) => { sent.push(args); return { ok: true }; } }),
    getSettings: () => ({}),
    stats,
    logger: { info() {}, warn() {}, debug() {} },
  });
  outbound('sess-1', {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '[NO_REPLY]' }] } },
  });
  outbound('sess-1', {
    type: 'turn/end',
    data: { reason: { kind: 'completed' } },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 0, '[NO_REPLY] 不应向 QQ 发送消息');
  assert.equal(stats.replies, 0);
});

test('v31 群内身份（群主/群管/普通群员）按群独立存储并在实际群聊消息与召回中展示', async () => {
  const db = openDb(':memory:');
  try {
    const config = createConfigStore({ db });
    const bot = config.createBot({ name: '鱼鱼', appId: 'app-1' });
    const members = createMembersStore({ db });

    // 同一个人在 A 群是群主，在 B 群是普通群员；U2 在 A 群是群管
    members.upsert({ botId: bot.id, peerScope: 'group:GA', openid: 'U1', nickname: '朝咱', groupRole: 'owner' });
    members.upsert({ botId: bot.id, peerScope: 'group:GB', openid: 'U1', nickname: '朝咱', groupRole: 'member' });
    members.upsert({ botId: bot.id, peerScope: 'group:GA', openid: 'U2', nickname: '浮沉', groupRole: 'admin' });
    members.upsert({ botId: bot.id, peerScope: 'group:GA', openid: 'U3', nickname: '小王', groupRole: 'member' });

    const listA = members.list({ botId: bot.id, peer: 'group:GA' });
    const u1A = listA.find((m) => m.openid === 'U1');
    const u2A = listA.find((m) => m.openid === 'U2');
    const u3A = listA.find((m) => m.openid === 'U3');
    assert.equal(u1A.groupRole, 'owner');
    assert.equal(u2A.groupRole, 'admin');
    assert.equal(u3A.groupRole, 'member');

    const listB = members.list({ botId: bot.id, peer: 'group:GB' });
    const u1B = listB.find((m) => m.openid === 'U1');
    assert.equal(u1B.groupRole, 'member', '跨群身份严格独立，A 群群主不污染 B 群');

    assert.match(memberPromptLine(u1A, { peer: 'group:GA' }), /群身份 群主/);
    assert.match(memberPromptLine(u2A, { peer: 'group:GA' }), /群身份 群管/);
    assert.doesNotMatch(memberPromptLine(u3A, { peer: 'group:GA' }), /群身份/);

    // 实际群聊消息与群历史标签：群主/群管带身份标注，普通群员保持简洁
    const body = assembleAgentBody({
      scope: 'group',
      message: { senderId: 'U1', senderName: '朝咱', senderGroupRole: 'owner', content: '大家好' },
      state: {
        triggerReason: 'mention',
        forced: true,
        mention: { wasMentioned: true },
        history: [
          { senderId: 'U2', senderName: '浮沉', content: '今晚开黑吗' },
          { senderId: 'U3', senderName: '小王', content: '来啊' },
        ],
      },
      resolveMemberRole: (uid) => (uid === 'U2' ? 'admin' : uid === 'U3' ? 'member' : ''),
    });
    assert.match(body, /\[朝咱 · 群主 \(U1\)\] 大家好/);
    assert.match(body, /\[浮沉 · 群管 \(U2\)\] 今晚开黑吗/);
    assert.match(body, /\[小王 \(U3\)\] 来啊/);
  } finally {
    db.close();
  }
});

test('diagnostics 默认快照不泄露提示词正文，显式 withTexts=1 按需返回每步实际提示词', () => {
  const diag = createQqDiagnostics({});
  diag.reset(true);
  const record = { peer: 'group:G_DIAG' };
  diag.observe(record, {
    type: 'system/message',
    data: {
      message: {
        source: {
          kind: 'system-prompt',
          reset: true,
          sections: [
            { name: PROMPT_SECTIONS.persona, contentIndex: 0 },
            { name: PROMPT_SECTIONS.suffix, contentIndex: 1 },
          ],
        },
        content: [
          { text: '你是活泼可爱的小助手鱼鱼' },
          { text: '你在 QQ 里和用户对话' },
        ],
      },
    },
  });
  diag.observe(record, {
    type: 'user/message',
    data: {
      source: {
        kind: 'runtime-context',
        form: 'snapshot',
        sections: [
          { name: PROMPT_CONTEXTS.env, text: '当前会话：QQ 群聊「测试群」（群主：朝咱）。' },
          { name: PROMPT_CONTEXTS.members, text: '【群友】\n- 群友 朝咱：群身份 群主' },
        ],
      },
    },
  });
  diag.observe(record, {
    type: 'assistant/message',
    data: { turn: 1, step: 0, usage: { inputTokens: 100, cacheReadTokens: 80 } },
  });
  diag.observe(record, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  });

  // 默认快照绝不包含 promptTexts
  const plain = diag.snapshot();
  assert.equal(plain.context.steps.length, 1);
  assert.equal(plain.context.steps[0].promptTexts, undefined);
  assert.equal(plain.context.steps[0].promptChars.persona, '你是活泼可爱的小助手鱼鱼'.length);

  // 显式 withTexts=true 返回实际提示词正文
  const withTexts = diag.peerContext('group:G_DIAG', { withTexts: true });
  assert.equal(withTexts.steps.length, 1);
  assert.equal(withTexts.steps[0].promptTexts.persona, '你是活泼可爱的小助手鱼鱼');
  assert.equal(withTexts.steps[0].promptTexts.env, '当前会话：QQ 群聊「测试群」（群主：朝咱）。');
  assert.equal(withTexts.steps[0].promptTexts.members, '【群友】\n- 群友 朝咱：群身份 群主');
});
