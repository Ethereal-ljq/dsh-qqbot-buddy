import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemberAvatars } from '../lib/core/members/avatars.js';
import { createMembersStore } from '../lib/core/members/store.js';
import { createHarness } from './console-helpers.js';

const url = 'https://q.qlogo.cn/fixture-private';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const image = (body = png) => new Response(body, { headers: { 'Content-Type': 'image/png' } });

test('群友头像按需加载、并发复用、身份隔离、过期和异常回退', async () => {
  const member = { id: 7, botId: 'A', openid: 'user' };
  let time = 0;
  let calls = 0;
  let result = image;
  const avatars = createMemberAvatars({ now: () => time, fetchImage: async (target, options) => {
    calls++;
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    return result();
  } });
  for (const invalid of ['http://q.qlogo.cn/', 'https://q.qlogo.cn.evil.test/', 'https://localhost/', 'https://u@q.qlogo.cn/', 'https://q.qlogo.cn:9999/']) {
    avatars.remember(member, 'app', invalid);
    assert.equal(avatars.token(member, 'app'), undefined);
  }
  avatars.remember(member, 'app', url);
  const token = avatars.token(member, 'app');
  assert.ok(token);
  assert.equal(avatars.token(member, 'other'), undefined);
  assert.equal(avatars.token({ ...member, botId: 'B' }, 'app'), undefined);
  assert.equal(avatars.token({ ...member, openid: 'other' }, 'app'), undefined);
  assert.equal(calls, 0);
  const read = () => avatars.read(member, 'app', token);
  const [one, two] = await Promise.all([read(), read()]);
  assert.deepEqual(one.bytes, png);
  assert.equal(one, two);
  await read();
  assert.equal(calls, 1);
  for (const body of ['<svg/>', Buffer.alloc(262145)]) {
    time += 3600_001;
    result = () => image(body);
    assert.equal(await read(), null);
    assert.equal(await read(), null);
  }
  assert.equal(calls, 3);
  time += 24 * 3600_000;
  assert.equal(avatars.token(member, 'app'), undefined);
  assert.equal(await read(), null);
});

test('群友头像接口鉴权、同 OpenID 跨机器人隔离、换绑与删除清理', async t => {
  let members;
  const h = await createHarness({ depsFactory({ db }) {
    members = createMembersStore({ db, fetchImage: async () => image() });
    return { members };
  } });
  t.after(() => h.close());
  await h.loginOk();
  const a = h.config.createBot({ name: '甲', appId: 'app1' });
  const b = h.config.createBot({ name: '乙', appId: 'app2' });
  const member = members.upsert({ botId: a.id, openid: 'user' });
  members.upsert({ botId: b.id, openid: 'user' });
  members.avatars.remember(member, a.appId, url);
  const list = await h.request('GET', '/api/members?bot=' + a.id);
  assert.doesNotMatch(list.text, /fixture-private/);
  assert.equal(members.get(member).profileJson, null);
  const token = list.data[0].avatarToken;
  assert.ok(token);
  const path = '/api/members/' + member.id + '/avatar?v=' + token + '&bot=';
  assert.equal((await h.request('GET', path + a.id, { auth: false })).status, 401);
  assert.equal((await h.request('GET', path + b.id)).status, 404);
  const ok = await h.request('GET', path + a.id);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/png');
  assert.match(ok.headers.get('cache-control'), /no-store/);
  await h.request('PATCH', '/api/bots/' + a.id, { body: { appId: 'new' } });
  assert.equal((await h.request('GET', path + a.id)).status, 404);
  assert.equal(members.avatars.token(member, a.appId), undefined);
  members.avatars.remember(member, 'new', url);
  members.remove(member);
  assert.equal(members.avatars.token(member, 'new'), undefined);
});

test('重启后按身份恢复头像，地址不落库，过期、删除和换绑时释放', async t => {
  const { openDb } = await import('../lib/core/db.js');
  const { createConfigStore } = await import('../lib/core/config/store.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(tmpdir() + '/buddy-avatar-');
  let db = openDb(dir + '/buddy.db');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let time = 10, calls = 0;
  const members = () => createMembersStore({ db, now: () => time, fetchImage: async () => { calls++; return image(); } });
  const bot = createConfigStore({ db }).createBot({ name: '甲', appId: 'app' });
  let store = members();
  const member = store.upsert({ botId: bot.id, openid: 'user' });
  async function save() {
    const token = store.avatars.remember(member, 'app', url);
    assert.deepEqual((await store.avatars.read(member, 'app', token)).bytes, png);
    return token;
  }
  const token = await save();
  db.close();
  db = openDb(dir + '/buddy.db');
  time += 2 * 86400000;
  store = members();
  assert.equal(store.avatars.token(member, 'app'), token);
  assert.equal(store.avatars.token(member, 'other'), undefined);
  assert.equal(store.avatars.token({ ...member, openid: 'another' }, 'app'), undefined);
  assert.deepEqual((await store.avatars.read(member, 'app', token)).bytes, png);
  assert.equal(calls, 1);
  const rows = () => db.prepare('SELECT * FROM member_avatars').all();
  assert.doesNotMatch(JSON.stringify(rows()), /fixture-private/);
  const offline = createMembersStore({ db, now: () => time, fetchImage: async () => { throw Error('offline'); } });
  const fresh = offline.avatars.remember(member, 'app', url + '-new');
  assert.deepEqual((await offline.avatars.display(member, 'app', fresh)).bytes, png);
  assert.equal(await offline.avatars.read(member, 'app', fresh), null);
  assert.equal(await offline.avatars.display(member, 'app', token), null);
  time += 30 * 86400000;
  store = members();
  assert.equal(store.avatars.token(member, 'app'), undefined);
  assert.equal(rows().length, 0);
  await save();
  createConfigStore({ db }).updateBot(bot.id, { appId: 'new' });
  assert.equal(rows().length, 0);
  createConfigStore({ db }).updateBot(bot.id, { appId: 'app' });
  store = members();
  await save();
  store.remove(member);
  assert.equal(rows().length, 0);
});
