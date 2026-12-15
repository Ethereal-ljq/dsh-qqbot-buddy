import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../lib/core/db.js';
import { createReplayGuard } from '../lib/qq/replay.js';

test('同连接按会话去重，10 分钟过期，满 2000 条淘汰最早项，空 ID 不碰撞', () => {
  let at = 1;
  const duplicate = createReplayGuard({ now: () => at }).connection('app');
  assert.equal(duplicate('group:x', ''), false);
  assert.equal(duplicate('group:x', ''), false);
  assert.equal(duplicate('group:x', 'a'), false);
  assert.equal(duplicate('c2c:x', 'a'), false);
  at += 599999;
  assert.equal(duplicate('group:x', 'a'), true);
  at++;
  assert.equal(duplicate('group:x', 'a'), false);
  for (let i = 0; i < 2000; i++) duplicate('group:x', String(i));
  assert.equal(duplicate('group:x', 'a'), false);
  assert.equal(duplicate('group:x', '1999'), true);
});

test('换连接仅继承入箱中和已接受项，排队取消、失败、换账号不误拦', async () => {
  const guard = createReplayGuard({});
  const old = guard.connection('a');
  old('group:x', 'queued');
  const gate = Promise.withResolvers();
  const pending = guard.submit('a', 'group:x', 'sent', () => gate.promise);
  const next = guard.connection('a');
  assert.equal(next('group:x', 'queued'), false);
  assert.equal(next('group:x', 'sent'), true);
  gate.resolve({ ok: true });
  await pending;
  assert.equal(next('group:x', 'sent'), true);
  assert.equal(guard.connection('b')('group:x', 'sent'), false);
  await guard.submit('a', 'group:x', 'failed', async () => ({ ok: false }));
  assert.equal(next('group:x', 'failed'), false);
});

test('落库仅保留已入箱摘要，隔离 Bot，过期及删除 Bot 清理，写失败不重投', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO bots(id,name,created_at,updated_at) VALUES ('b','test',0,0)");
  let at = 1, warnings = 0;
  const opts = { db, botId: 'b', now: () => at, logger: { warn() { warnings++; } } };
  const submit = () => createReplayGuard(opts).submit('app', 'group:x', 'secret', async () => ({ ok: true }));
  await submit();
  const rows = () => db.prepare('SELECT * FROM qq_inbox_seen').all();
  assert.match(rows()[0].digest, /^[a-f0-9]{64}$/);
  assert.equal(createReplayGuard(opts).connection('app')('group:x', 'secret'), true);
  assert.equal(createReplayGuard({ ...opts, botId: 'other' }).connection('app')('group:x', 'secret'), false);
  at += 600000;
  assert.equal(createReplayGuard(opts).connection('app')('group:x', 'secret'), false);
  assert.equal(rows().length, 0);
  await submit();
  db.exec("DELETE FROM bots WHERE id = 'b'");
  assert.equal(rows().length, 0);
  assert.equal(warnings, 0);
  assert.deepEqual(await submit(), { ok: true });
  assert.equal(warnings, 1);
});

test('合并入箱成功才整批落库，重新加载逐条过滤，失败不跨连接占用', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO bots(id,name,created_at,updated_at) VALUES ('b','test',0,0)");
  const opts = { db, botId: 'b' };
  const guard = createReplayGuard(opts);
  const gate = Promise.withResolvers();
  const pending = guard.submit('app', 'group:g', ['a', 'b', 'a', ''], () => gate.promise);
  const during = guard.connection('app');
  assert.ok(during('group:g', 'a') && during('group:g', 'b'));
  gate.resolve({ ok: true });
  await pending;
  await guard.submit('app', 'group:g', ['c', 'd'], async () => ({ ok: false }));
  assert.equal(db.prepare('SELECT count(*) AS n FROM qq_inbox_seen').get().n, 2);
  const reloaded = createReplayGuard(opts).connection('app');
  assert.deepEqual(['a', 'b', 'c', 'd', ''].map(id => reloaded('group:g', id)), [true, true, false, false, false]);
});

test('未确认摘要须精确匹配原会话的入箱事件，入箱前退出、其他输入和过期记录均不拦截', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO bots(id,name,created_at,updated_at) VALUES ('b','test',0,0)");
  let at = 1;
  const opts = { db, botId: 'b', now: () => at };
  const guard = createReplayGuard(opts);
  const session = { id: 'session-one', seq: 5, readEvents: async () => [] };
  await guard.submit('app', 'group:g', ['a', 'b'], async stage => {
    stage(session, 'private-input');
    return { ok: true, flushFailed: true };
  });
  assert.equal(guard.connection('app')('group:g', 'a'), true);
  const restored = createReplayGuard(opts);
  const recover = id => restored.recover('app', 'group:g', id, async () => session);
  assert.equal(await recover('a'), false);
  const message = { id: 'other', source: { kind: 'user' } };
  const event = { type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [message] } };
  session.seq++;
  session.readEvents = async (from, to) => {
    assert.deepEqual([from, to], [5, 6]);
    return [event];
  };
  assert.equal(await recover('a'), false);
  message.id = 'private-input';
  assert.equal(await recover('a'), true);
  assert.equal(await recover('b'), true);
  message.source.kind = 'schedule';
  assert.equal(await recover('a'), false);
  message.source.kind = 'user';
  session.id = 'other-session';
  assert.equal(await recover('a'), false);
  session.id = 'session-one';
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM qq_inbox_seen').all()), /private-input|session-one|group:g/);
  at += 600000;
  assert.equal(await recover('a'), false);
});

test('早于写入者启动的另一传输实例能识别已提交摘要，无需打开会话', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec("INSERT INTO bots(id,name,created_at,updated_at) VALUES ('b','test',0,0)");
  const opts = { db, botId: 'b' };
  const reader = createReplayGuard(opts);
  await createReplayGuard(opts).submit('app', 'group:g', 'a', async () => ({ ok: true }));
  assert.equal(await reader.recover('app', 'group:g', 'a', () => assert.fail()), true);
});
