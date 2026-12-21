import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { createConversationsStore } from '../lib/core/conversations/store.js';
import { createReplyRoutes } from '../lib/core/reply-routes.js';
import { createAccessPolicy } from '../lib/qq/access.js';
import { createTurnAuthority, combineInputs } from '../lib/qq/turn-authority.js';
import { createInteractionHandler } from '../lib/qq/interaction.js';
import { createCommandMiddleware } from '../lib/qq/commands.js';
import { createOutboundHandler } from '../lib/qq/outbound.js';
import { resolveCapabilities } from '../lib/tools/catalog.js';

const access = { groupMode: 'allowlist', groupAllow: ['room'], c2cMode: 'open' };
const peer = 'group:room';
const target = { scope: 'group', targetId: 'room', msgId: 'last' };
const logger = { warn() {}, debug() {}, info() {}, error() {} };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-turn-'));
  const file = join(dir, 'buddy.db');
  const db = openDb(file);
  const writer = openDb(file);
  t.after(() => { writer.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const config = createConfigStore({ db: writer, workspaceRoot: dir });
  const conversations = createConversationsStore({ db: writer });
  const botId = config.createBot({ name: '甲', appId: 'A' }).id;
  const other = config.createBot({ name: '乙', appId: 'B' }).id;
  for (const id of [botId, other]) {
    conversations.saveBotAccess(id, { group: { mode: 'allowlist', allow: ['room'] }, c2c: { mode: 'open', allow: [] } });
  }
  const make = (id = botId, appId = 'A') => createTurnAuthority({ db, botId: id, appId,
    base: { access }, loaded: createAccessPolicy(access), connected: () => true });
  return { config, conversations, botId, other, make, writer, authority: make() };
}

test('P3 兼容旧工具页清除 workspace 的标记，保持拆分权限并拒绝其他损坏开关', t => {
  const { config, botId, writer, authority } = setup(t);
  const profile = config.listProfiles(botId)[0];
  const write = caps => writer.prepare('UPDATE profiles SET data=? WHERE id=?')
    .run(JSON.stringify({ tools: { capabilities: caps } }), profile.id);
  for (const split of [{ workspace_read: true, workspace_write: false }, { workspace_read: false }, { workspace_write: true }]) {
    const before = { workspace: null, ...split };
    write(before);
    assert.ok(authority.issue(peer, 'member', 'in'));
    assert.equal(authority.issue('group:denied', 'member', 'out'), null);
    const effective = config.getEffectiveSettings(botId, peer);
    assert.deepEqual(effective.tools.capabilities, split);
    assert.deepEqual(resolveCapabilities(effective), resolveCapabilities({ tools: { capabilities: before } }));
    assert.deepEqual(config.getProfile(profile.id).data.tools.capabilities, before);
  }
  write({ workspace: true, workspace_write: false });
  assert.equal(resolveCapabilities(config.getEffectiveSettings(botId, peer)).workspace_read, true);
  for (const caps of [{ workspace: null }, { workspace: 'false', workspace_read: false },
    { workspace: null, workspace_read: true, shell: null }, { workspace_read: null, workspace_write: true }]) {
    write(caps);
    assert.equal(authority.issue(peer, 'member', 'invalid'), null);
  }
});

test('P3 只接受同 Bot、同会话、同来源和匹配的回复锚点，多人合并不委托给末位', t => {
  const { authority: a, other, make } = setup(t);
  const first = a.issue(peer, 'member', 'first');
  const last = a.issue(peer, 'admin', 'last');
  assert.ok(Object.isFrozen(first));
  assert.equal(a.issue('c2c:member', 'admin', 'last'), null);
  assert.equal(a.issue(peer, '', 'last'), null);
  assert.equal(a.issue('group:unlisted', 'member', 'first'), null);
  assert.equal(combineInputs([first], peer, target), null);
  assert.equal(combineInputs([last], peer, { ...target, targetId: 'other' }), null);
  assert.equal(combineInputs([make(other, 'B').issue(peer, 'member', 'first'), last], peer, target), null);
  assert.equal(combineInputs([a.issue(peer, 'member', 'first', 'button'), last], peer, target), null);
  const merged = combineInputs([first, last], peer, target);
  assert.ok(Object.isFrozen(merged) && Object.isFrozen(merged.inputs));
  assert.equal(merged.sender, undefined);
  assert.equal(combineInputs([a.issue(peer, 'admin', 'first'), last], peer, target).sender, 'admin');
  const routes = createReplyRoutes();
  routes.register('id', target, { id: 'avatar' }, { senderId: 'admin' }, merged);
  routes.start(1);
  const message = { id: 'id', source: { kind: 'user' } };
  routes.inboxClaimed(1, message);
  assert.equal(routes.toolBlock(), 'MIXED_INPUT');
  assert.equal(routes.target(), null);
  routes.claim(message);
  assert.deepEqual(routes.target(), target);
  assert.equal(routes.avatar(), null);
  assert.equal(routes.imageInput(), undefined);
  routes.end(1);
  assert.equal(routes.toolBlock(), null);
});

test('P3 独立写连接撤权再恢复不复活旧请求，清除比对与其他 Bot 无影响', t => {
  const { authority: a, config, conversations, writer, botId, other } = setup(t);
  const old = a.issue(peer, 'user', 'last');
  config.patchSettings(other, { admin: { enabled: true } });
  writer.prepare('UPDATE bot_policy_state SET comparison_revision=comparison_revision+1 WHERE bot_id=?').run(botId);
  assert.ok(old.current());
  conversations.saveBotAccess(botId, { group: { mode: 'allowlist', allow: ['later'] }, c2c: { mode: 'open', allow: [] } });
  assert.equal(a.stamp(peer), null);
  assert.ok(a.stamp('group:later'), '单轨热生效：切换本 Bot 白名单后新群立即可签发');
  conversations.saveBotAccess(botId, { group: { mode: 'allowlist', allow: ['room'] }, c2c: { mode: 'open', allow: [] } });
  const next = a.issue(peer, 'user', 'last');
  assert.ok(next.current());
  assert.equal(old.current(), false);
  const routes = createReplyRoutes();
  routes.start(2);
  for (const [id, origin] of [['old', old], ['next', next]]) {
    routes.register(id, target, null, null, origin);
    routes.inboxClaimed(2, { id, source: { kind: 'user' } });
  }
  assert.equal(routes.toolBlock(), 'STALE_INPUT');
  writer.prepare("INSERT INTO sessions(bot_id,peer,session_id,epoch,created_at,updated_at) VALUES(?,?,'s',1,1,1)").run(botId, peer);
  assert.equal(next.current(), false);
  assert.ok(a.stamp(peer));
  config.updateBot(botId, { enabled: false });
  assert.equal(a.stamp(peer), null);
});

test('P3 仅取消带 QQ 标记且无有效凭据的排队项，保留 Web、任务及本进程仍有效的 QQ', () => {
  const routes = createReplyRoutes();
  const qq = id => ({ id, source: { kind: 'user', buddyQq: true } });
  const nextTurn = [qq('old'), qq('lost'), { id: 'web', source: { kind: 'user' } },
    { id: 'task', source: { kind: 'schedule' } }, qq('live')];
  for (const id of ['old', 'live']) routes.register(id, target, null, null, { current: () => id === 'live' });
  routes.cancelStale({ nextTurn, remove(id) {
    nextTurn.splice(nextTurn.findIndex(m => m.id === id), 1);
    return true;
  } });
  assert.deepEqual(nextTurn.map(m => m.id), ['web', 'task', 'live']);
  assert.equal(routes.stale(1, [qq('lost')]), true);
  assert.equal(routes.stale(1, []), false);
  routes.start(1);
  routes.inboxClaimed(1, qq('lost'));
  assert.equal(routes.toolBlock(), 'STALE_INPUT');
  assert.equal(routes.target(), null);
});

test('P3 配置损坏、应用冲突或更换 AppID 后拒绝沿用原身份', t => {
  const { authority: a, config, botId, writer, make, other } = setup(t);
  assert.ok(a.stamp(peer));
  writer.prepare("UPDATE profiles SET data='bad' WHERE bot_id=?").run(botId);
  assert.equal(a.stamp(peer), null);
  writer.prepare("UPDATE profiles SET data='{}' WHERE bot_id=?").run(botId);
  assert.ok(a.stamp(peer));
  writer.prepare("UPDATE bots SET app_id='A' WHERE id=?").run(other);
  assert.equal(a.stamp(peer), null);
  config.updateBot(botId, { appId: 'C' });
  assert.equal(a.stamp(peer), null);
  assert.equal(make(botId, 'C').stamp(peer), null);
  config.updateBot(botId, { appId: 'B' });
  assert.equal(make(botId, 'B').stamp(peer), null);
});

test('P3 按钮只认事件中的成员，ACK 期间撤权不再投喂或重置', async t => {
  const { authority, conversations, botId, config } = setup(t);
  config.patchSettings(botId, { admin: { enabled: true, openids: ['admin'] } });
  const fed = [], resets = [];
  let acks = 0;
  const handle = createInteractionHandler({ access, authority, logger,
    getSettings: () => ({ admin: { enabled: true, openids: ['admin'] } }),
    manager: { reset: (...args) => resets.push(args) },
    getBot: () => ({ acknowledgeInteraction() {
      if (++acks === 2) conversations.saveBotAccess(botId, { group: { mode: 'disabled', allow: [] }, c2c: { mode: 'open', allow: [] } });
    } }), feedAgent: payload => fed.push(payload) });
  const event = { id: 'button', scene: 'group', group_openid: 'room', group_member_openid: 'member',
    type: 11, data: { resolved: { button_data: 'admin' } } };
  const reset = { ...event, type: 14 };
  await handle({}, reset);
  await handle({}, { ...reset, group_member_openid: 'admin' });
  await handle({ eventId: 'first' }, event);
  await handle({ eventId: 'second' }, event);
  await handle({}, { ...reset, group_member_openid: 'admin' });
  assert.deepEqual(resets, [['group', 'room']]);
  assert.equal(acks, 2);
  assert.equal(fed.length, 1);
  assert.equal(fed[0].origin.sender, 'member');
  assert.equal(fed[0].origin.id, 'first');
  assert.equal(fed[0].origin.current(), false);
});

test('P3 命令等待中撤权停止发送，重置回执只承认本次 epoch 轮换', async t => {
  const { authority, config, botId, writer } = setup(t);
  config.patchSettings(botId, { admin: { enabled: true, openids: ['admin'] } });
  const sent = [];
  const command = createCommandMiddleware({ logger,
    settings: { get: () => ({ admin: { enabled: true, openids: ['admin'] } }) },
    getVisibility: async () => { config.patchSettings(botId, { admin: { enabled: true } }); return {}; },
    manager: { reset() {
      writer.prepare("INSERT INTO sessions(bot_id,peer,session_id,epoch,created_at,updated_at) VALUES(?,?,'new',1,1,1)").run(botId, peer);
      return { ok: true, epoch: 1 };
    } },
    getSender: () => ({ sendMarkdown(_target, text, opts) { sent.push({ text, opts }); return { ok: true }; } }),
  });
  const run = (content, origin) => command({ state: { origin }, stop() {}, replyTarget: target,
    message: { content, senderId: 'admin', kind: 'group', groupOpenid: 'room' } });
  await run('/tools', authority.issue(peer, 'admin', 'first'));
  assert.equal(sent.length, 0);
  const origin = authority.issue(peer, 'admin', 'last');
  await run('/new', origin);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /已开启新会话/);
  assert.equal(origin.current(), false);
  assert.equal(sent[0].opts.isCurrent(), true);
  config.patchSettings(botId, { admin: { openids: [] } });
  assert.equal(sent[0].opts.isCurrent(), false);
});

test('P3 回合结束后分条发送仍复核原请求，第一条发出后撤权阻止余下气泡', async t => {
  const { authority, config, botId } = setup(t);
  const routes = createReplyRoutes();
  const record = { peer, replyRoutes: routes };
  const sent = [];
  const done = Promise.withResolvers();
  const outbound = createOutboundHandler({ logger, manager: { findBySessionId: () => record },
    diagnostics: { publish: done.resolve },
    getBot: () => ({ sendMarkdown(_target, text) {
      sent.push(text);
      config.patchSettings(botId, { admin: { enabled: true } });
      return { id: 'ok' };
    } }) });
  const emit = (type, data) => outbound({ id: 'session' }, { type, data: { turn: 1, ...data } });
  routes.register('id', target, null, null, combineInputs([authority.issue(peer, 'user', 'last')], peer, target));
  emit('turn/start');
  emit('user/message', { id: 'id', source: { kind: 'user' } });
  emit('assistant/message', { message: { content: [{ type: 'text', text: '一[[msg]]二' }] } });
  emit('turn/end', { reason: { kind: 'completed' } });
  await done.promise;
  assert.deepEqual(sent, ['一']);
});
