// P0 只记录旧规则。含异常数据的断言用于迁移比对，不作为新授权规则。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createConfigStore } from '../lib/core/config/store.js';
import { resolveDeploy } from '../lib/core/config/deploy.js';
import { openDb } from '../lib/core/db.js';
import { createKbStore } from '../lib/core/kb/store.js';
import { createMembersStore } from '../lib/core/members/store.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { createReportStore } from '../lib/core/reports/store.js';
import { createDailyService } from '../lib/reports/service.js';
import { pickBinding } from '../lib/core/peer.js';
import { allowsAccess, createAccessPolicy } from '../lib/qq/access.js';
import { adminStatus, createCommandMiddleware } from '../lib/qq/commands.js';
import { createInteractionHandler } from '../lib/qq/interaction.js';
import { createSettingsView } from '../lib/qq/settings.js';
import { toolPolicyDecision } from '../lib/tools/catalog.js';

const groups = [{ peer: 'group:A', name: '日常群' }, { peer: 'group:B', name: '日常群' }];
const [A, B] = groups.map(g => g.peer);
const C = 'group:future';
const dm = 'c2c:visitor';
const access = { groupMode: 'allowlist', groupAllow: ['A', 'B'], c2cMode: 'allowlist', c2cAllow: ['visitor'] };

function fixture(t) {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'buddy-permissions-'));
  const db = openDb(':memory:');
  t.after(() => { db.close(); rmSync(workspaceRoot, { recursive: true, force: true }); });
  const store = createConfigStore({ db, workspaceRoot });
  const { id } = store.createBot({ name: '七七', appId: '1001' });
  const { id: other } = store.createBot({ name: '第二台', appId: '1002' });
  store.patchSettings(id, { admin: { enabled: true, openids: ['legacy'] } });
  const shared = store.createProfile(id, { name: '日常陪伴', data: {
    reply: { enabled: false }, daily: { enabled: false }, tools: { deny: ['memory_save'] },
  } });
  store.upsertBinding(id, 'qq:group:*', shared.id);
  const original = store.listProfiles(id)[0];
  const settings = createSettingsView({ botRuntime: { settingsFor: peer => store.getEffectiveSettings(id, peer) } });
  return { store, db, id, other, original, shared, settings };
}

test('P0.1 同名群共用档，跨 Bot 同 peer、私聊和未见群的准入与授权分别计算', t => {
  const { store, id, other, original, shared, db } = fixture(t);
  const policy = createAccessPolicy(access);
  const rows = [[id, A], [id, B], [id, dm], [other, B], [id, C]];
  const snapshot = () => rows.map(([bot, peer]) => {
    const cfg = store.getEffectiveSettings(bot, peer);
    const [kind, key] = peer.split(':');
    return [
      allowsAccess(policy, kind, key), store.resolveProfile(bot, peer).profile.id,
      cfg.reply.enabled, cfg.daily.enabled, cfg.messages.captureFlow,
      adminStatus(cfg.admin, 'legacy').allowed, adminStatus(cfg.admin, 'member').allowed,
      toolPolicyDecision({ settings: cfg, name: 'memory_save' }).code,
    ];
  });
  const sharedRow = [true, shared.id, false, false, true, true, false, 'denied'];
  assert.deepEqual(snapshot(), [
    sharedRow, sharedRow,
    [true, original.id, true, false, true, true, false, 'allowed'],
    [true, store.listProfiles(other)[0].id, true, false, true, false, false, 'allowed'],
    [false, ...sharedRow.slice(1)],
  ]);
  store.updateProfile(shared.id, { data: { reply: { enabled: true }, tools: { deny: [] } } });
  const updated = snapshot();
  for (const i of [0, 1, 4]) assert.deepEqual(updated[i], [i !== 4, shared.id, true, false, true, true, false, 'allowed']);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 0);
});

test('P0.1 同名群同源知识覆盖、群友 Bot 共享，带 peer 的记忆仍按会话过滤', t => {
  const { db, id: botId, other } = fixture(t);
  const kb = createKbStore({ db });
  const members = createMembersStore({ db });
  const memory = createMemoryStore({ db });
  const docs = groups.map(({ peer, name }) => kb.ingest({ botId, source: name + '群规', text: peer, pinned: true }));
  assert.equal(docs[0].docId, docs[1].docId);
  assert.deepEqual(kb.listPinned({ botId }).ids, [docs[0].docId]);
  assert.deepEqual(kb.listPinned({ botId: other }).ids, []);
  assert.equal(db.prepare('SELECT text FROM kb_chunks WHERE doc_id=?').get(docs[0].docId).text, B);
  for (const openid of ['legacy', 'member']) members.upsert({ botId, openid, nickname: '小明' });
  members.upsert({ botId, openid: 'member', note: 'B 群备注' });
  assert.equal(members.list({ botId }).length, 2);
  assert.equal(members.get({ botId, openid: 'member' }).note, 'B 群备注');
  assert.equal(members.get({ botId: other, openid: 'member' }), null);
  const local = memory.save({ botId, peer: B, scope: 'bot', text: '乙群游泳' });
  const common = memory.save({ botId, text: '公共天气' });
  assert.deepEqual(memory.list({ botId, peerScope: A }).map(row => row.id), [common.id]);
  assert.equal(memory.get({ botId, peerScope: B, id: local.id }).text, '乙群游泳');
  assert.equal(memory.get({ botId, peerScope: dm, id: local.id }), null);
  assert.equal(memory.get({ botId: other, peerScope: B, id: local.id }), null);
});

test('P0.1 关闭计划仍可手动生成和被动回复，新生成可能同时写回关系', async t => {
  const { db, store, id: botId, shared } = fixture(t);
  const members = createMembersStore({ db });
  const reports = createReportStore({ db });
  const day = '2026-12-12';
  const now = () => Date.parse(day + 'T12:00:00+08:00');
  const rows = Array.from({ length: 25 }, (_, i) => ({
    senderId: 'member', senderName: '小明', content: '今天去游泳' + i, createdAt: now() + i,
  }));
  const effects = [];
  const daily = createDailyService({
    config: store, members, reports, now, logger: { info() {}, warn: assert.fail },
    flow: { peers: () => [{ peer: B, last: now() }], list: () => rows },
    host: { runtimeOf() { effects.push('proactive'); } },
    oneShot: { async generate({ plugin }) {
      const relation = plugin === 'dsh-qqbot-buddy:relation';
      effects.push(relation ? 'relation' : 'report');
      return { ok: true, text: JSON.stringify(relation
        ? { changes: [{ openid: 'member', delta: 1, evidence: '今天去游泳' }] }
        : { title: '游泳', lead: '泳池', topics: [{ title: '运动', summary: '游泳计划' }] }) };
    } },
  });
  store.updateProfile(shared.id, { data: { relation: { enabled: true }, daily: { template: 'off', time: '12:00' } } });
  await daily.tick();
  assert.deepEqual(effects, []);
  const result = await daily.generateNow({ botId, peer: B, day, force: true, send: false,
    reply: async () => { effects.push('reply'); return { ok: true }; } });
  assert.equal(result.ok, true);
  assert.deepEqual(effects, ['report', 'reply', 'relation']);
  assert.equal(members.get({ botId, openid: 'member' }).profileJson.affinity.level, 1);
  assert.equal(reports.get({ botId, peer: B, day }).delivered, true);
});

test('P0.1 同昵称下三种门控对重置别名、互动和手动日报实际副作用的影响', async t => {
  const { store, id, settings } = fixture(t);
  const calls = [];
  const manager = { reset(scope, key) { calls.push(['reset', scope, key]); return { ok: true }; } };
  const logger = { debug() {}, info() {}, error: assert.fail, warn: assert.fail };
  const interaction = createInteractionHandler({ manager, access, getSettings: settings.get, logger });
  const command = createCommandMiddleware({
    botId: id, manager, settings, logger,
    getBot: () => ({ async sendMarkdown() { return { id: 'offline' }; } }),
    daily: { generateNow({ botId, peer, send }) { calls.push(['daily', botId, peer, send]); return { ok: true, text: 'ok' }; } },
  });
  async function invoke(name, senderId) {
    const ctx = { message: { kind: 'group', groupOpenid: 'B', senderId, senderName: '小明', content: '/' + name },
      replyTarget: { scope: 'group', targetId: 'B', msgId: 'offline' }, state: {}, stop() {} };
    await command(ctx, () => assert.fail('命令不应投喂 Agent'));
  }
  for (const [enabled, openids, allowed] of [
    [true, ['legacy'], ['legacy']], [true, [], []], [false, [], ['legacy', 'member', '']],
  ]) {
    store.patchSettings(id, { admin: { enabled, openids } });
    for (const sender of ['legacy', 'member', '']) {
      for (const name of ['new', 'reset', 'clear', 'daily']) await invoke(name, sender);
      const clear = () => interaction({}, { type: 14, scene: 'group', group_openid: 'B', group_member_openid: sender });
      await clear();
      const reset = ['reset', 'group', 'B'];
      // 显式关闭门控时，旧命令中间件放过缺失身份，互动仍要求 sender。
      assert.deepEqual(calls.splice(0), allowed.includes(sender)
        ? [reset, reset, reset, ['daily', id, B, false], ...(sender ? [reset] : [])] : []);
      store.patchSettings(id, { admin: { enabled: true, openids: [] } });
      await clear();
      assert.deepEqual(calls, [], '撤权后的互动不能沿用上次允许');
      store.patchSettings(id, { admin: { enabled, openids } });
    }
  }
});

test('P0.2 精度优先，群和私聊逐级恢复继承，同值不同来源保留，删除重建不复用绑定', t => {
  const { store, id, shared, original } = fixture(t);
  const bind = (scope, profile, priority) => store.upsertBinding(id, scope, profile.id, priority);
  const copy = store.createProfile(id, { data: shared.data });
  const global = bind('*', original, 999);
  const platform = bind('qq:*', copy, 500);
  const direct = bind('qq:c2c:*', shared, 1);
  const exact = bind('qq:group:B', copy, -5);
  const person = bind('qq:c2c:visitor', original, -5);
  const source = peer => {
    const r = store.resolveProfile(id, peer);
    return [r.source, r.scope, r.profile.id];
  };
  assert.deepEqual(store.getEffectiveSettings(id, A), store.getEffectiveSettings(id, B));
  assert.deepEqual(source(A), ['binding', 'qq:group:*', shared.id]);
  assert.deepEqual(source(B), ['binding', exact.scope, copy.id]);
  assert.deepEqual(source(dm), ['binding', person.scope, original.id]);
  store.activateProfile(shared.id);
  store.deleteBinding(person.id);
  assert.deepEqual(source(dm), ['binding', direct.scope, shared.id]);
  store.deleteBinding(direct.id);
  assert.deepEqual(source(dm), ['binding', platform.scope, copy.id]);
  store.deleteBinding(platform.id);
  assert.deepEqual(source(dm), ['binding', global.scope, original.id]);
  store.deleteBinding(global.id);
  assert.deepEqual(source(dm), ['active', '*', shared.id]);
  store.deleteProfile(copy.id);
  const replacement = store.createProfile(id, { name: copy.name, data: copy.data });
  assert.notEqual(replacement.id, copy.id);
  assert.deepEqual(source(B), source(A));
  assert.notEqual(bind(exact.scope, replacement).id, exact.id);
  const ties = [[1, 1], [2, 3], [2, 2]].map(([priority, createdAt]) => ({ scope: '*', priority, createdAt }));
  assert.equal(pickBinding(ties, B).binding, ties[2]);
});

test('P0.2 异常库基线：写接口拒绝跨 Bot，旧读取对损坏 JSON、孤立引用与跨 Bot 行的实际回退', t => {
  const { db, id, store, other, shared } = fixture(t);
  const foreign = store.listProfiles(other)[0];
  const binding = store.upsertBinding(id, 'qq:group:B', shared.id);
  assert.throws(() => store.upsertBinding(id, binding.scope, foreign.id), /不属于/);
  assert.equal(store.resolveProfile(id, B).profile.id, shared.id);
  db.prepare("UPDATE profiles SET data='{' WHERE id=?").run(shared.id);
  assert.equal(store.getEffectiveSettings(id, B).reply.enabled, true);
  assert.deepEqual(store.getProfile(shared.id).data, {});
  db.prepare("UPDATE settings SET value='{' WHERE bot_id=? AND key='bot'").run(id);
  assert.equal(adminStatus(store.getEffectiveSettings(id, B).admin, 'legacy').allowed, false);
  const corrupt = db.prepare('UPDATE bindings SET profile_id=? WHERE id=?');
  corrupt.run(foreign.id, binding.id);
  assert.equal(store.resolveProfile(id, B).profile.bot_id, other);
  db.exec('PRAGMA foreign_keys=OFF');
  corrupt.run('missing', binding.id);
  db.exec('PRAGMA foreign_keys=ON');
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 1);
  assert.equal(store.resolveProfile(id, B).scope, 'qq:group:*');
});

test('P0.2 启动名单、数据库覆盖与删除恢复，按 Bot 各自加载，未知类型与空身份拒绝', t => {
  const { store } = fixture(t);
  const load = () => createAccessPolicy(resolveDeploy({ base: { access }, raw: store.getGlobalRaw() }).cfg.access);
  const previous = load();
  store.patchSettings('', { access: { groupAllow: [] } });
  const saved = load();
  assert.equal(allowsAccess(previous, 'group', 'A'), true);
  assert.equal(allowsAccess(saved, 'group', 'A'), false);
  assert.equal(allowsAccess(saved, 'c2c', 'visitor'), true);
  for (const kind of ['group', 'c2c']) {
    for (const [mode, allow, expected] of [
      ['disabled', ['*'], false], ['allowlist', [], false], ['allowlist', ['*'], true],
      ['allowlist', ['visitor'], false], ['allowlist', ['future'], true], ['open', [], true],
    ]) {
      store.patchSettings('', { access: { [kind + 'Mode']: mode, [kind + 'Allow']: allow } });
      const policy = load();
      assert.equal(allowsAccess(policy, kind, 'future'), expected);
      assert.equal(allowsAccess(policy, kind, ''), false);
      assert.equal(allowsAccess(policy, 'channel', 'future'), false);
    }
  }
  store.writeGlobalRaw({});
  assert.deepEqual(load(), previous);
  assert.equal(allowsAccess(saved, 'group', 'A'), false);
});
