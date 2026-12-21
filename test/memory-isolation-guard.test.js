/**
 * memory-isolation-guard —— P0 记忆整表覆写事故回归与写保护测试：
 * - 覆盖 data_mode=shared / strict、多 Bot、多 peer、NULL peer、memory_shares 共享记忆、已归档记忆；
 * - 覆盖 memory_update 工具、memory.update、memory.archive、applyCollectBatch(update/delete/add 近似去重)；
 * - 覆盖单条写操作 changes > 1 保护抛错并回滚整个事务（含 episode、prior ops、afterTx）；
 * - 覆盖修改前可恢复审计快照（audit kind='memory.snapshot'）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { openDb, all, get, run } from '../lib/core/db.js';
import { createMemoryStore, assertSingleRowChange } from '../lib/core/memory/store.js';
import { createDataTools } from '../lib/tools/data-tools.js';
import { authorizeTool, initialActions, principal, resolvePolicy, toolActions } from '../lib/core/permissions.js';
import { createTurnAuthority, combineInputs } from '../lib/qq/turn-authority.js';
import { createAccessPolicy } from '../lib/qq/access.js';

function seedFixture(t, { botAMode = 'shared', botBMode = 'shared' } = {}) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  run(db, "INSERT INTO bots(id, name, created_at, updated_at) VALUES ('bot-a','鱼鱼',1,1),('bot-b','哈吉米',1,1)");
  if (botAMode === 'strict') {
    run(db, "UPDATE bot_policy_state SET mode='active', data_mode='strict' WHERE bot_id='bot-a'");
  }
  if (botBMode === 'strict') {
    run(db, "UPDATE bot_policy_state SET mode='active', data_mode='strict' WHERE bot_id='bot-b'");
  }
  let tick = 1_700_000_000_000;
  const memory = createMemoryStore({ db, now: () => (tick += 100) });

  const g1a = memory.save({ botId: 'bot-a', peer: 'group:G1', kind: 'fact', text: 'G1第一条原始事实A', subjectId: 'U1', importance: 3 });
  const g1b = memory.save({ botId: 'bot-a', peer: 'group:G1', kind: 'preference', text: 'G1第二条原始偏好B', subjectId: 'U2', importance: 4 });
  const g2 = memory.save({ botId: 'bot-a', peer: 'group:G2', kind: 'fact', text: 'G2群专属记忆内容', subjectId: 'U3', importance: 3 });
  const dm = memory.save({ botId: 'bot-a', peer: 'c2c:U1', kind: 'fact', text: '私聊U1私密记忆内容', subjectId: 'U1', importance: 5 });
  const nullPeer = memory.save({ botId: 'bot-a', peer: null, scope: 'bot', kind: 'fact', text: 'BotA公共无Peer记忆' });
  const sharedNull = memory.save({ botId: 'bot-a', peer: null, scope: 'bot', kind: 'fact', text: 'BotA已发布共享记忆' });
  run(db, "INSERT INTO memory_shares(bot_id, memory_id, peer) VALUES ('bot-a', ?, 'group:G1')", sharedNull.id);
  const archived = memory.save({ botId: 'bot-a', peer: 'group:G1', kind: 'event', text: 'G1已归档的历史记忆' });
  run(db, 'UPDATE memories SET archived_at = 1699999000000 WHERE id = ?', archived.id);
  const otherBot = memory.save({ botId: 'bot-b', peer: 'group:G9', kind: 'fact', text: '哈吉米自己的独立记忆', subjectId: 'U9', importance: 2 });
  const otherBotNull = memory.save({ botId: 'bot-b', peer: null, scope: 'bot', kind: 'fact', text: '哈吉米无Peer公共记忆' });

  const snapshotAll = () => new Map(
    all(db, 'SELECT id, bot_id, peer, kind, text, subject_id, importance, archived_at FROM memories ORDER BY id')
      .map((r) => [Number(r.id), { ...r }]),
  );

  return {
    db, memory, snapshotAll,
    rows: { g1a, g1b, g2, dm, nullPeer, sharedNull, archived, otherBot, otherBotNull },
  };
}

function assertUnchangedExcept(before, after, allowedIds) {
  const allowed = new Set(allowedIds);
  assert.equal(after.size, before.size, '总记忆行数不应意外变化');
  for (const [id, prev] of before.entries()) {
    const cur = after.get(id);
    assert.ok(cur, '缺少记忆 id=' + id);
    if (allowed.has(id)) continue;
    assert.deepEqual(cur, prev, `非目标记忆 id=${id} (bot=${prev.bot_id}, peer=${prev.peer}) 被意外修改`);
  }
}

test('shared 双 Bot 场景：memory_update 工具仅更新目标单条，绝不覆写其他行或跨 Bot', async (t) => {
  const { db, memory, snapshotAll, rows } = seedFixture(t, { botAMode: 'shared', botBMode: 'shared' });
  const before = snapshotAll();

  const defs = createDataTools({
    memory,
    botId: 'bot-a',
    manager: { findByAgent: () => ({ peer: 'group:G1' }) },
  });
  const memoryUpdate = defs.find((d) => d.name === 'memory_update');
  const res = await memoryUpdate.execute({ id: rows.g1a.id, content: 'G1第一条更新后事实', kind: 'preference', importance: 5 }, { agent: {} });
  assert.equal(res.ok, true);
  assert.equal(res.id, rows.g1a.id);

  const after = snapshotAll();
  assertUnchangedExcept(before, after, [rows.g1a.id]);
  assert.equal(after.get(rows.g1a.id).text, 'G1第一条更新后事实');
  assert.equal(after.get(rows.g1a.id).kind, 'preference');
  assert.equal(after.get(rows.g1a.id).importance, 5);
  // FTS 同步验证
  assert.equal(memory.search({ botId: 'bot-a', peerScope: 'group:G1', query: '第一条更新后' }).length, 1);
  assert.equal(memory.search({ botId: 'bot-b', query: '哈吉米自己的独立记忆' }).length, 1);

  // 试图用 memory_update 修改其他 peer、NULL peer、共享记忆、其他 Bot 记忆一律被拒且零波及
  for (const forbidden of [rows.g2, rows.dm, rows.nullPeer, rows.sharedNull, rows.otherBot, rows.otherBotNull]) {
    await assert.rejects(
      memoryUpdate.execute({ id: forbidden.id, content: '越权篡改尝试' }, { agent: {} }),
      /记忆不存在/,
    );
  }
  assert.deepEqual(snapshotAll(), after, '所有越权更新尝试都不应改动任何行');

  // 验证可恢复审计快照记录了更新前原文
  const audits = all(db, "SELECT bot_id, detail FROM audit WHERE kind = 'memory.snapshot'");
  assert.equal(audits.length, 1);
  const parsed = JSON.parse(audits[0].detail);
  assert.equal(parsed.action, 'update');
  assert.equal(parsed.before.id, rows.g1a.id);
  assert.equal(parsed.before.text, 'G1第一条原始事实A');
});

test('shared 与 strict 场景：archiveInTx 带 peerScope 仅归档目标单条，保护共享记忆/他群/他Bot', (t) => {
  for (const mode of ['shared', 'strict']) {
    const { db, memory, snapshotAll, rows } = seedFixture(t, { botAMode: mode, botBMode: 'shared' });
    const before = snapshotAll();

    // 1) 归档本群活跃记忆：只归档 g1a，其余 8 行完全不变
    const okRes = memory.archive({ id: rows.g1a.id, botId: 'bot-a', peerScope: 'group:G1' });
    assert.equal(okRes.archived, true);
    const afterG1a = snapshotAll();
    assertUnchangedExcept(before, afterG1a, [rows.g1a.id]);
    assert.ok(afterG1a.get(rows.g1a.id).archived_at > 0);

    // 2) 重复归档已归档记忆返回 false 且零波及
    assert.equal(memory.archive({ id: rows.archived.id, botId: 'bot-a', peerScope: 'group:G1' }).archived, false);

    // 3) 跨 peer / 跨 Bot / 已共享记忆均拒绝归档
    for (const forbidden of [rows.g2, rows.dm, rows.sharedNull, rows.otherBot, rows.otherBotNull]) {
      assert.equal(
        memory.archive({ id: forbidden.id, botId: 'bot-a', peerScope: 'group:G1' }).archived,
        false,
        `${mode} 模式不应归档 id=${forbidden.id}`,
      );
    }

    // 4) 未共享的 NULL peer：strict 禁止归档；shared 允许归档且仅影响该 1 行
    const nullRes = memory.archive({ id: rows.nullPeer.id, botId: 'bot-a', peerScope: 'group:G1' });
    if (mode === 'strict') {
      assert.equal(nullRes.archived, false);
      assert.deepEqual(snapshotAll(), afterG1a);
    } else {
      assert.equal(nullRes.archived, true);
      const afterNull = snapshotAll();
      assertUnchangedExcept(afterG1a, afterNull, [rows.nullPeer.id]);
      assert.ok(afterNull.get(rows.nullPeer.id).archived_at > 0);
    }

    // 验证归档前审计快照有效 JSON
    const snaps = all(db, "SELECT detail FROM audit WHERE kind = 'memory.snapshot' ORDER BY id ASC");
    assert.ok(snaps.length >= 1);
    const firstSnap = JSON.parse(snaps[0].detail);
    assert.equal(firstSnap.action, 'archive');
    assert.equal(firstSnap.before.text, 'G1第一条原始事实A');
  }
});

test('shared 与 strict 场景：applyCollectBatch 的 update、delete 及 add 命中近似去重后的 updateInTx 严格隔离', (t) => {
  for (const mode of ['shared', 'strict']) {
    const { memory, snapshotAll, rows } = seedFixture(t, { botAMode: mode, botBMode: 'shared' });
    const before = snapshotAll();

    const batch = memory.applyCollectBatch({
      botId: 'bot-a',
      peer: 'group:G1',
      allowIds: [rows.g1a.id, rows.g1b.id, rows.g2.id, rows.nullPeer.id, rows.sharedNull.id, rows.archived.id, rows.otherBot.id],
      ops: [
        // 合法 update（本群活跃）
        { op: 'update', id: rows.g1a.id, text: 'G1第一条经提炼更新后事实', kind: 'preference', importance: 4 },
        // 合法 delete（软归档本群活跃）
        { op: 'delete', id: rows.g1b.id },
        // add 命中近似去重（与更新后的 g1a 高度相似，触发 saveInTx 去重 + updateInTx 路径）
        { op: 'add', text: 'G1第一条经提炼更新后事实。', kind: 'preference', importance: 5 },
        // 非法目标：其他群 / NULL peer / 共享记忆 / 已归档 / 其他 Bot，必须全部跳过
        { op: 'update', id: rows.g2.id, text: '越权改G2' },
        { op: 'update', id: rows.nullPeer.id, text: '越权改NULL' },
        { op: 'update', id: rows.sharedNull.id, text: '越权改共享' },
        { op: 'update', id: rows.archived.id, text: '越权改已归档' },
        { op: 'update', id: rows.otherBot.id, text: '越权改他Bot' },
        { op: 'delete', id: rows.g2.id },
        { op: 'delete', id: rows.nullPeer.id },
        { op: 'delete', id: rows.sharedNull.id },
        { op: 'delete', id: rows.otherBot.id },
      ],
      episode: { summary: 'G1 本轮情景摘要', topics: ['测试'], msgFromId: 1, msgToId: 2 },
    });

    assert.equal(batch.updated, 1, `${mode}: 只应更新 1 条`);
    assert.equal(batch.deleted, 1, `${mode}: 只应归档 1 条`);
    assert.equal(batch.deduped, 1, `${mode}: 应命中 1 次近似去重并安全执行 updateInTx`);
    assert.equal(batch.skipped, 9, `${mode}: 9 条越权/已归档操作应全部跳过`);

    const after = snapshotAll();
    assertUnchangedExcept(before, after, [rows.g1a.id, rows.g1b.id]);
    assert.equal(after.get(rows.g1a.id).text, 'G1第一条经提炼更新后事实。');
    assert.equal(after.get(rows.g1a.id).importance, 5);
    assert.ok(after.get(rows.g1b.id).archived_at > 0);
  }
});

test('单条写保护：changes > 1 必须抛错 MEMORY_BULK_WRITE_GUARD 并完整回滚事务', (t) => {
  // 1) 纯函数断言
  assert.equal(assertSingleRowChange({ changes: 0 }, 'update'), 0);
  assert.equal(assertSingleRowChange({ changes: 1 }, 'update'), 1);
  assert.throws(
    () => assertSingleRowChange({ changes: 2 }, 'update'),
    (err) => err && err.code === 'MEMORY_BULK_WRITE_GUARD' && /2 行/.test(err.message),
  );

  // 2) 真实 SQLite 事务回滚：模拟 UPDATE memories 意外命中多行，验证整批（含先前 INSERT/episode/afterTx）完整回滚
  const { db, memory, snapshotAll, rows } = seedFixture(t, { botAMode: 'shared', botBMode: 'shared' });
  const before = snapshotAll();
  const origPrepare = db.prepare.bind(db);
  let injectBulkBug = false;
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (injectBulkBug && /^\s*UPDATE\s+memories\s+SET\b/i.test(sql)) {
      return new Proxy(stmt, {
        get(target, prop) {
          if (prop === 'run') {
            return (...args) => {
              // 故意模拟一次破坏性的无条件多行更新（在同一真实事务内执行！）
              const bad = origPrepare("UPDATE memories SET text = 'CORRUPTED_BY_BUG'").run();
              assert.ok(bad.changes > 1);
              return bad;
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    }
    return stmt;
  };

  try {
    injectBulkBug = true;
    // a) update 回滚
    assert.throws(
      () => memory.update({ id: rows.g1a.id, botId: 'bot-a', peerScope: 'group:G1', text: '触发异常多行写' }),
      (err) => err && err.code === 'MEMORY_BULK_WRITE_GUARD',
    );
    assert.deepEqual(snapshotAll(), before, 'update 触发多行写保护后必须完整回滚，所有记忆保持原样');

    // b) archive 回滚
    assert.throws(
      () => memory.archive({ id: rows.g1a.id, botId: 'bot-a', peerScope: 'group:G1' }),
      (err) => err && err.code === 'MEMORY_BULK_WRITE_GUARD',
    );
    assert.deepEqual(snapshotAll(), before, 'archive 触发多行写保护后必须完整回滚');

    // c) applyCollectBatch：先正常 add 了一条新记忆，再遇到多行写异常 -> 整批回滚（新记忆、episode、afterTx 全部撤销）
    let afterTxCalled = false;
    assert.throws(
      () => memory.applyCollectBatch({
        botId: 'bot-a',
        peer: 'group:G1',
        allowIds: [rows.g1a.id],
        ops: [
          { op: 'add', text: '本应随事务一起回滚的新记忆' },
          { op: 'update', id: rows.g1a.id, text: '触发多行写保护' },
        ],
        episode: { summary: '不应落盘的情景' },
        afterTx: () => { afterTxCalled = true; },
      }),
      (err) => err && err.code === 'MEMORY_BULK_WRITE_GUARD',
    );
    assert.equal(afterTxCalled, false, '回滚时不得执行 afterTx');
    assert.deepEqual(snapshotAll(), before, 'applyCollectBatch 触发多行写保护后先前新增与修改必须全部回滚');
    assert.equal(get(db, 'SELECT COUNT(*) c FROM memory_episodes').c, 0, '情景表也必须回滚');
    assert.equal(get(db, "SELECT COUNT(*) c FROM audit WHERE kind='memory.snapshot'").c, 0, '审计快照必须随事务一起回滚');
  } finally {
    db.prepare = origPrepare;
  }
});

test('P0/P1 鉴权：memory.update 与 memory.write 独立控制，knowledge_save 高权限仅认真实 QQ 发起人', (t) => {
  assert.deepEqual(toolActions('memory_save'), ['memory.write']);
  assert.deepEqual(toolActions('memory_update'), ['memory.update']);

  const db = openDb(':memory:');
  t.after(() => db.close());
  run(db, "INSERT INTO bots(id, name, app_id, enabled, created_at, updated_at) VALUES ('b1','鱼鱼','app1',1,1,1)");
  run(db, "INSERT INTO profiles(id, bot_id, name, data, is_default, created_at, updated_at) VALUES ('p1','b1','默认','{}',1,1,1)");
  run(db, "INSERT INTO settings(bot_id, key, value) VALUES ('b1','bot',?)", JSON.stringify({ admin: { enabled: true, openids: ['adminU1'] } }));

  const access = { groupMode: 'open', c2cMode: 'open' };
  const issuer = createTurnAuthority({ db, base: { access }, loaded: createAccessPolicy(access), botId: 'b1', appId: 'app1', connected: () => true });

  // 1) legacy 模式下，只有真实名单管理员 verifiedAdmin=true，普通群员与多人合并批次均为 false
  const adminTurn = issuer.issue('group:G1', 'adminU1', 'm1');
  const memberTurn = issuer.issue('group:G1', 'normalU2', 'm2');
  assert.equal(adminTurn.verifiedAdmin, true);
  assert.equal(memberTurn.verifiedAdmin, false);
  const target = { scope: 'group', targetId: 'G1', msgId: 'm2' };
  const mixedTurn = combineInputs([adminTurn, memberTurn], 'group:G1', target);
  assert.equal(mixedTurn.mixed, true);
  assert.equal(mixedTurn.verifiedAdmin, false, '多人合并回合不得继承管理员身份');

  // 2) active 模式下：即使模板把 knowledge.write/publish 设为 all，普通成员也不能写 authority=admin / kind=rule / pinned=true
  const actions = initialActions('compatible');
  actions['memory.write'] = 'all';
  actions['memory.update'] = ['editor'];
  const doc = {
    version: 1, botId: 'b1', generation: 'g1', batch: 'batch1',
    admission: { group: 'inherit', c2c: 'inherit' },
    defaultId: 't1',
    admin: { enabled: true, openids: ['adminU1'] },
    bindings: [],
    conversations: [],
    assignments: [
      { scope: 'group:G1', sender: 'editorU3', roles: ['editor'], deny: [], blocked: false, expires: 0 },
    ],
    deny: [],
    templates: [{ id: 't1', name: '兼容', kind: 'both', compatible: true, values: {}, actions, locked: [] }],
  };
  const scope = resolvePolicy(doc, 'group:G1');
  scope.dataMode = 'shared';
  const normalSubj = principal(scope, 'normalU2');
  const adminSubj = principal(scope, 'adminU1');
  const editorSubj = principal(scope, 'editorU3');

  // memory_save vs memory_update 独立权限
  assert.equal(authorizeTool(scope, 'memory_save', normalSubj).allowed, true);
  assert.equal(authorizeTool(scope, 'memory_update', normalSubj).allowed, false);
  assert.equal(authorizeTool(scope, 'memory_update', editorSubj).allowed, true);

  // knowledge_save 高权限字段仅允许管理员/资料维护员
  assert.equal(authorizeTool(scope, 'knowledge_save', normalSubj, { kind: 'meme', authority: 'member' }).allowed, true);
  assert.equal(authorizeTool(scope, 'knowledge_save', normalSubj, { kind: 'rule', authority: 'member' }).code, 'knowledge_privilege');
  assert.equal(authorizeTool(scope, 'knowledge_save', normalSubj, { kind: 'fact', authority: 'admin' }).code, 'knowledge_privilege');
  assert.equal(authorizeTool(scope, 'knowledge_save', normalSubj, { kind: 'meme', pinned: true }).code, 'knowledge_privilege');
  assert.equal(authorizeTool(scope, 'knowledge_save', adminSubj, { kind: 'rule', authority: 'admin', pinned: true }).allowed, true);
  assert.equal(authorizeTool(scope, 'knowledge_save', editorSubj, { kind: 'rule', authority: 'admin', pinned: true }).allowed, true);

  // admin.enabled=false（关闭管理员门控）时，普通群员也不得凭此获得高权限知识写入资格
  doc.admin.enabled = false;
  const openAdminScope = resolvePolicy(doc, 'group:G1');
  openAdminScope.dataMode = 'shared';
  const openNormal = principal(openAdminScope, 'normalU2');
  assert.equal(authorizeTool(openAdminScope, 'knowledge_save', openNormal, { kind: 'rule', authority: 'admin' }).code, 'knowledge_privilege');
});
