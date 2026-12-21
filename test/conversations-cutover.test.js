/**
 * v29 单轨割接核心回归：
 *  1. 跨 Bot 全局白名单自动割接与幂等性（v28 -> v29，按 sessions/flow_messages 归属拆给各 Bot，清全局 access）；
 *  2. 每 Bot 独立准入 + 0 秒热生效（放行 / 禁用 / 删除 / open 需 OPEN 二次确认）；
 *  3. 按群覆盖项生效（reply/imagegen/avatarScope/recentScope/daily/shell/dataMode）；
 *  4. 方式 1 群友库（同 Bot 共享档案 + member_groups 按群筛选与群标签 + /api/members/groups）；
 *  5. /api/conversations 完整 CRUD、一键放行与 /api/members?peer=... 鉴权。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { migrate, openDb, schemaVersion } from '../lib/core/db.js';
import { MIGRATIONS } from '../lib/core/migrations.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { createConversationsStore, runAccessCutover } from '../lib/core/conversations/store.js';
import { createMembersStore } from '../lib/core/members/store.js';
import { createTurnAuthority } from '../lib/qq/turn-authority.js';
import { createAccessLog } from '../lib/qq/access-log.js';
import { createHarness } from './console-helpers.js';

test('v28 → v29 自动割接：全局混合白名单按 Bot 拆分、清除全局 access、回填 member_groups 且幂等', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-v29-cutover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'buddy.db');

  // 构造 v28 旧库：两台 Bot 共享全局 access.groupAllow/c2cAllow
  const legacy = new DatabaseSync(file);
  try {
    for (const step of MIGRATIONS.filter(m => m.version <= 28).sort((a, b) => a.version - b.version)) {
      if (step.sql) legacy.exec(step.sql);
      step.run?.(legacy);
      legacy.exec('PRAGMA user_version = ' + step.version);
    }
    legacy.exec(`
      INSERT INTO bots(id, name, app_id, enabled, created_at, updated_at) VALUES
        ('b1', '鱼鱼', '1001', 1, 1, 1),
        ('b2', '哈吉米', '1002', 1, 1, 1);
      INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES
        ('p1', 'b1', '默认', '{}', 1, 1, 1),
        ('p2', 'b2', '默认', '{}', 1, 1, 1);
      INSERT INTO settings(bot_id, key, value) VALUES
        ('', 'global', '{"debug":true,"access":{"groupMode":"allowlist","groupAllow":["G1","G2","G3"],"c2cMode":"allowlist","c2cAllow":["U1","U2"]}}');
      INSERT INTO sessions(bot_id, peer, session_id, epoch, created_at, updated_at) VALUES
        ('b1', 'group:G1', 's1', 0, 1, 10),
        ('b1', 'group:G2', 's2', 0, 1, 20),
        ('b1', 'c2c:U1', 's3', 0, 1, 30),
        ('b1', 'c2c:DEBUG_OLD', 's_dbg', 0, 1, 5),
        ('b2', 'group:G3', 's4', 0, 1, 40),
        ('b2', 'c2c:U2', 's5', 0, 1, 50);
      INSERT INTO members(bot_id, openid, nickname, updated_at, owner_peer) VALUES
        ('b1', 'U1', '七七', 100, ''),
        ('b1', 'U9', '阿岚', 100, ''),
        ('b2', 'U2', '七七-分身', 100, '');
      INSERT INTO flow_messages(bot_id, peer, sender_id, sender_name, content, created_at) VALUES
        ('b1', 'group:G1', 'U1', '七七', 'hi', 1000),
        ('b1', 'group:G1', 'U9', '阿岚', 'yo', 1010),
        ('b1', 'group:G2', 'U1', '七七', 'hi2', 1020),
        ('b2', 'group:G3', 'U2', '七七-分身', 'hey', 1030);
    `);
  } finally {
    legacy.close();
  }

  // 升级到 v29，并验证二次打开幂等
  for (let pass = 0; pass < 2; pass++) {
    const db = openDb(file);
    try {
      assert.equal(schemaVersion(db), 31);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

      // 全局 settings 已清除混合 access，其余系统配置保留
      const globalVal = JSON.parse(db.prepare("SELECT value FROM settings WHERE bot_id = '' AND key = 'global'").get().value);
      assert.equal(globalVal.debug, true);
      assert.equal(globalVal.access, undefined);

      // 每台 Bot 只分到属于自己的群聊与私聊
      const convStore = createConversationsStore({ db });
      assert.deepEqual(convStore.getBotAccess('b1'), {
        group: { mode: 'allowlist', allow: ['G1', 'G2'] },
        c2c: { mode: 'allowlist', allow: ['U1'] },
      });
      assert.deepEqual(convStore.getBotAccess('b2'), {
        group: { mode: 'allowlist', allow: ['G3'] },
        c2c: { mode: 'allowlist', allow: ['U2'] },
      });

      // 不把未在白名单的调试 session 塞进 bot_conversations
      const b1Peers = convStore.listConversations('b1').map(c => c.peer).sort();
      assert.deepEqual(b1Peers, ['c2c:U1', 'group:G1', 'group:G2']);
      const b2Peers = convStore.listConversations('b2').map(c => c.peer).sort();
      assert.deepEqual(b2Peers, ['c2c:U2', 'group:G3']);

      // 方式 1 member_groups 回填正确，可按群过滤
      const members = createMembersStore({ db });
      assert.deepEqual(members.list({ botId: 'b1', peer: 'group:G1' }).map(m => m.openid).sort(), ['U1', 'U9']);
      assert.deepEqual(members.list({ botId: 'b1', peer: 'group:G2' }).map(m => m.openid), ['U1']);
      assert.deepEqual(members.list({ botId: 'b1' }).length, 2);
      assert.deepEqual(members.get({ botId: 'b1', openid: 'U1' }).groups.sort(), ['group:G1', 'group:G2']);
      assert.deepEqual(members.listGroups('b1').map(g => [g.peer, g.memberCount]), [
        ['group:G2', 1],
        ['group:G1', 2],
      ]);

      // 再次显式调用 runAccessCutover 也是幂等的
      const again = runAccessCutover(db, { groupMode: 'open', groupAllow: ['X'] });
      assert.equal(again.bots, 0);
      assert.deepEqual(convStore.getBotAccess('b1').group.allow, ['G1', 'G2']);
    } finally {
      db.close();
    }
  }
});

test('单轨热生效与群级覆盖：放行/禁用/拉黑 0 秒生效，群级覆盖叠加到 getEffectiveSettings', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-hot-access-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDb(join(dir, 'buddy.db'));
  t.after(() => db.close());

  const config = createConfigStore({ db, workspaceRoot: dir });
  const convStore = createConversationsStore({ db });
  const bot = config.createBot({ name: '热更新号', appId: '2001', enabled: true });
  config.patchSettings(bot.id, { admin: { enabled: true, openids: ['BOT_ADMIN'] } });

  const issuer = createTurnAuthority({ db, botId: bot.id, appId: '2001', connected: () => true });

  // 默认拒绝
  assert.equal(convStore.checkAccess(bot.id, 'group', 'NEW_G').allowed, false);
  assert.equal(issuer.issue('group:NEW_G', 'USER_1', 'm1'), null);

  // 一键放行 -> 0 秒生效，无需重建 issuer 或重启 bot
  convStore.allowPeer(bot.id, 'group:NEW_G', { name: '亲友群' });
  assert.equal(convStore.checkAccess(bot.id, 'group', 'NEW_G').allowed, true);
  const turn1 = issuer.issue('group:NEW_G', 'USER_1', 'm2');
  assert.ok(turn1);
  assert.equal(turn1.verifiedAdmin, false);

  // 群级设置覆盖：提升 USER_1 为本群管理员、拉黑 BAD_USER、开启本群 shell 与独立 dataMode
  convStore.saveConversation(bot.id, 'group:NEW_G', {
    name: '亲友测试群',
    enabled: true,
    admins: ['USER_1'],
    blocked: ['BAD_USER'],
    overrides: {
      replyEnabled: false,
      replyMode: 'mention',
      avatarScope: 'group',
      recentScope: 'peer',
      shellEnabled: true,
      dataMode: 'strict',
    },
  });
  assert.equal(turn1.current(), false, '修改群配置后旧回合凭据立即失效');

  const turnAdmin = issuer.issue('group:NEW_G', 'USER_1', 'm3');
  assert.equal(turnAdmin.verifiedAdmin, true, '本群额外管理员拥有 verifiedAdmin');
  assert.equal(issuer.issue('group:NEW_G', 'BAD_USER', 'm4'), null, '本群拉黑成员被立即拦截');

  const effective = config.getEffectiveSettings(bot.id, 'group:NEW_G');
  assert.equal(effective.reply.enabled, false);
  assert.equal(effective.reply.mode, 'mention');
  assert.equal(effective.vision.avatarScope, 'group');
  assert.equal(effective.vision.recentScope, 'peer');
  assert.equal(effective.tools.capabilities.shell, true);

  // 禁用该群 -> 0 秒拦截
  convStore.saveConversation(bot.id, 'group:NEW_G', { enabled: false });
  assert.equal(convStore.checkAccess(bot.id, 'group', 'NEW_G').reason, 'conversation_disabled');
  assert.equal(issuer.issue('group:NEW_G', 'BOT_ADMIN', 'm5'), null);
});

test('控制台 /api/conversations 与 /api/members 群聊筛选端到端接口', async (t) => {
  const accessLog = createAccessLog();
  const h = await createHarness({ deps: { getRuntime: () => ({ accessLog }) } });
  t.after(() => h.close());
  await h.loginOk();

  const members = createMembersStore({ db: h.db });
  const bot = h.config.createBot({ name: '台账机器人', appId: '3001', enabled: true });
  const profile2 = h.config.createProfile(bot.id, { name: '画师档', data: { reply: { mode: 'mention' } } });
  members.upsert({ botId: bot.id, openid: 'M1', nickname: '小鱼', peerScope: 'group:GA' });
  members.upsert({ botId: bot.id, openid: 'M2', nickname: '阿猫', peerScope: 'group:GB' });
  accessLog.push({ botId: bot.id, kind: 'group', openid: 'BLOCKED_G', reason: 'not_in_allowlist' });

  // 1) 未传 confirm='OPEN' 时拒绝切到 open 模式
  const noOpen = await h.request('PUT', '/api/conversations/access', {
    body: { bot: bot.id, access: { group: { mode: 'open', allow: [] }, c2c: { mode: 'allowlist', allow: [] } } },
  });
  assert.equal(noOpen.status, 400);
  assert.equal(noOpen.data.error.code, 'confirm_required');

  // 2) 一键放行被拦群聊 -> 自动移除拦截记录并建台账
  const approved = await h.request('POST', '/api/conversations/approve', {
    body: { bot: bot.id, kind: 'group', openid: 'BLOCKED_G', name: '新放行群' },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.ok, true);
  assert.equal(accessLog.list().length, 0);

  // 3) 手动添加群聊并修改详情（绑定配置档、中文别名、群管理员、覆盖项）
  const created = await h.request('POST', '/api/conversations', {
    body: { bot: bot.id, kind: 'group', openid: 'GA', name: '主力群' },
  });
  assert.equal(created.status, 200);
  const patched = await h.request('PATCH', '/api/conversations/' + encodeURIComponent('group:GA') + '?bot=' + bot.id, {
    body: {
      name: '主力核心群',
      enabled: true,
      profileId: profile2.id,
      admins: ['M1'],
      overrides: { avatarScope: 'group', memoryWrite: 'admin' },
    },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.conversation.name, '主力核心群');
  assert.equal(patched.data.detail.row.profileId, profile2.id);
  assert.deepEqual(patched.data.conversation.admins, ['M1']);
  assert.equal(patched.data.conversation.overrides.avatarScope, 'group');

  // 4) 列表接口返回真实台账与计数
  const listed = await h.request('GET', '/api/conversations?bot=' + bot.id);
  assert.equal(listed.status, 200);
  assert.equal(listed.data.counts.group, 2);
  assert.equal(listed.data.items.find(i => i.peer === 'group:GA').name, '主力核心群');

  // 5) 群友库按群筛选与群列表带中文群名
  const groupsRes = await h.request('GET', '/api/members/groups?bot=' + bot.id);
  assert.equal(groupsRes.status, 200);
  const gaGroup = groupsRes.data.groups.find(g => g.peer === 'group:GA');
  assert.equal(gaGroup.name, '主力核心群');
  assert.equal(gaGroup.memberCount, 1);

  const membersGa = await h.request('GET', '/api/members?bot=' + bot.id + '&peer=' + encodeURIComponent('group:GA'));
  assert.equal(membersGa.status, 200);
  assert.deepEqual(membersGa.data.map(m => m.openid), ['M1']);
  assert.equal(membersGa.data[0].groupEntries[0].name, '主力核心群');

  // 6) 删除会话同时移出白名单
  const removed = await h.request('DELETE', '/api/conversations/' + encodeURIComponent('group:BLOCKED_G') + '?bot=' + bot.id);
  assert.equal(removed.status, 200);
  assert.equal(removed.data.removed, true);
  const afterRemove = await h.request('GET', '/api/conversations?bot=' + bot.id);
  assert.equal(afterRemove.data.counts.group, 1);
});

test('仅靠启动 JSON 配白名单的旧库升级 v29：无论离线先迁还是带配置直迁均不丢名单', async () => {
  const { migrate } = await import('../lib/core/db.js');
  // 场景 A：离线 openDb（无 startupAccess，库内无 global.access）后，再由启动流程带 cfg.access 调 runAccessCutover
  const dbA = openDb(':memory:');
  try {
    dbA.exec(`
      INSERT INTO bots(id, name, enabled, created_at, updated_at) VALUES ('bot_json', 'JSONBot', 1, 1, 1);
      INSERT INTO sessions(bot_id, peer, session_id, created_at, updated_at) VALUES ('bot_json', 'group:G_JSON', 's1', 1, 1);
    `);
    // 模拟 v29 迁移阶段无 startupAccess 调用
    runAccessCutover(dbA, null, { deferWithoutDbSource: true });
    assert.equal(
      dbA.prepare("SELECT value FROM settings WHERE bot_id = 'bot_json' AND key = 'bot-access'").get(),
      undefined,
      '无 DB 白名单且无启动配置时不应提前写空 bot-access'
    );
    // 随后启动流程带启动 JSON access 调用
    const res = runAccessCutover(dbA, {
      groupMode: 'allowlist',
      groupAllow: ['G_JSON'],
      c2cMode: 'open',
      c2cAllow: [],
    });
    assert.equal(res.migrated, true);
    const storeA = createConversationsStore({ db: dbA });
    assert.deepEqual(storeA.getBotAccess('bot_json'), {
      group: { mode: 'allowlist', allow: ['G_JSON'] },
      c2c: { mode: 'open', allow: [] },
    });
    assert.equal(storeA.checkAccess('bot_json', 'group', 'G_JSON').allowed, true);
    assert.equal(storeA.checkAccess('bot_json', 'c2c', 'U_ANY').allowed, true);
  } finally {
    dbA.close();
  }

  // 场景 B：migrate/openDb 直接传入 startupAccess（lib/index.js 真实升级路径）
  const dbB = openDb(':memory:');
  try {
    dbB.exec(`
      INSERT INTO bots(id, name, enabled, created_at, updated_at) VALUES ('bot_direct', 'DirectBot', 1, 1, 1);
      INSERT INTO sessions(bot_id, peer, session_id, created_at, updated_at) VALUES ('bot_direct', 'group:G_DIR', 's1', 1, 1);
      DROP TABLE bot_conversations;
      DROP TABLE member_groups;
      PRAGMA user_version = 28;
    `);
    migrate(dbB, {
      startupAccess: {
        groupMode: 'allowlist',
        groupAllow: ['G_DIR'],
        c2cMode: 'allowlist',
        c2cAllow: ['U_DIR'],
      },
    });
    const storeB = createConversationsStore({ db: dbB });
    assert.deepEqual(storeB.getBotAccess('bot_direct'), {
      group: { mode: 'allowlist', allow: ['G_DIR'] },
      c2c: { mode: 'allowlist', allow: ['U_DIR'] },
    });
  } finally {
    dbB.close();
  }
});
