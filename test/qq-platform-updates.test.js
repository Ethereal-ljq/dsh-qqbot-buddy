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
import { createHarness } from './console-helpers.js';

test('v30 群友库支持按群独立存储 group_nickname，召回优先展示本群名片且可按群名片检索', async () => {
  const db = openDb(':memory:');
  try {
    assert.equal(schemaVersion(db), 30);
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
