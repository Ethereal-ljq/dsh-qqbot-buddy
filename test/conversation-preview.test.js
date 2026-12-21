import assert from 'node:assert/strict';
import test from 'node:test';
import { constants } from 'node:sqlite';
import { createHarness } from './console-helpers.js';
import { createAccessLog } from '../lib/qq/access-log.js';

async function setup(t) {
  const runtime = { cfgBase: { access: { groupAllow: ['roomAlpha', 'roomBeta'], c2cMode: 'open' } }, accessLog: createAccessLog() };
  const transport = { ready: true, inspectAccess: (_app, _kind, id) =>
    ({ allowed: id === 'roomAlpha', mode: 'allowlist', startedAt: 123, synced: false }) };
  const h = await createHarness({ deps: { getRuntime: () => runtime,
    getHost: () => ({ runtimeOf: () => ({ transport }) }) } });
  t.after(() => h.close());
  const { config, db } = h;
  const { id: bot } = config.createBot({ name: '七七', appId: '100', appSecret: 'SECRET_APP' });
  const { id: other } = config.createBot({ name: '第二台', appId: '101' });
  const profile = config.createProfile(bot, { name: '陪伴', data: {
    reply: { enabled: false }, tools: { deny: ['memory_save'], allow: ['bash'], capabilities: { shell: true } },
    imagegen: { apiKey: 'SECRET_KEY' }, persona: { prompt: 'SECRET_PROMPT' },
  } });
  config.patchSettings(bot, { admin: { enabled: true, openids: ['adminSECRET1'] } });
  config.upsertBinding(bot, 'qq:group:*', profile.id);
  config.upsertBinding(bot, 'qq:group:roomBeta', profile.id);
  config.upsertBinding(other, 'qq:group:roomBeta', config.listProfiles(other)[0].id);
  db.prepare("INSERT INTO sessions(bot_id,peer,session_id,created_at,updated_at) VALUES (?,'c2c:visitorSECRET','secret-session',1,2)").run(bot);
  const add = db.prepare('INSERT INTO flow_messages(bot_id,peer,sender_id,content,created_at) VALUES (?,?,?, ?, ?)');
  add.run(bot, 'group:roomAlpha', 'adminSECRET1', 'SECRET_BODY', 13);
  add.run(bot, 'group:roomAlpha', 'memberSECRET', 'SECRET_BODY', 14);
  add.run(other, 'group:roomAlpha', 'anotherSECRET', 'SECRET_BODY', 30);
  runtime.accessLog.push({ botId: bot, kind: 'group', openid: 'blockedSECRET', at: 345 });
  const post = (body, options) => h.request('POST', '/api/permissions/preview', { body: { bot, ...body }, ...options });
  return { ...h, bot, other, profile, runtime, transport, post, url: '/api/conversations?bot=' + bot };
}

test('P1 列表去重分页、来源与跨 Bot 临时标识，只有认证后能读取', async t => {
  const h = await setup(t);
  assert.equal((await h.request('GET', h.url)).status, 401);
  await h.loginOk();
  const { data } = await h.request('GET', h.url + '&limit=1');
  assert.deepEqual(data.counts, { group: 2, c2c: 1, blocked: 1 });
  assert.equal(data.total, 2);
  assert.equal(data.items.length, 1);
  const [a] = data.items;
  assert.deepEqual([a.lastAt, a.profile.level, a.reply, a.access.allowed], [14, 3, 'paused', true]);
  const [b] = (await h.request('GET', h.url + '&offset=1')).data.items;
  assert.deepEqual([b.profile.level, b.lastAt, b.access.loaded, b.access.gateway], [4, null, false, 'restart']);
  const search = await h.request('POST', '/api/conversations/search', { body: { bot: h.bot, q: 'roomBeta', access: 'allowed' } });
  assert.deepEqual(search.data.items, [b]);
  const path = '/api/conversations/' + a.id + '?bot=';
  assert.equal((await h.request('GET', path + h.other)).status, 404);
  assert.equal((await h.post({ id: a.id }, { csrf: false })).status, 403);
  assert.equal((await h.post({ id: a.id, bot: h.other })).status, 404);
  const blocked = (await h.request('GET', h.url + '&kind=blocked')).data.items[0];
  assert.equal(blocked.access.allowed, false);
  h.runtime.accessLog.clear();
  assert.equal((await h.post({ id: blocked.id })).status, 404);
  h.config.updateBot(h.bot, { appId: '200' });
  assert.equal((await h.request('GET', path + h.bot)).status, 404);
  assert.equal((await h.request('GET', h.url)).data.items[0].issue, 'identity_review');
});

test('P1 预览区分成员、命令、工具及网关快照，不执行或写入业务表', async t => {
  const h = await setup(t);
  await h.loginOk();
  const { db, config, bot, url } = h;
  const audit = config.listAudit({});
  const forbidden = [];
  db.setAuthorizer?.((op, table, column) => {
    if (([constants.SQLITE_INSERT, constants.SQLITE_UPDATE, constants.SQLITE_DELETE].includes(op)
      && table !== 'console_sessions') || (op === constants.SQLITE_READ && ['messages','flow_messages'].includes(table)
      && column === 'content')) forbidden.push([op, table, column]);
    return constants.SQLITE_OK;
  });
  const [a,b] = (await h.request('GET', url)).data.items;
  const { data } = await h.request('GET', '/api/conversations/' + a.id + '?bot=' + bot);
  assert.doesNotMatch(JSON.stringify(data), /SECRET|roomAlpha|secret-session/);
  assert.equal(data.people.length, 2);
  const find = (view, name) => view.rules.find(row => row.name === name);
  assert.equal(find(data, '/reset').code, 'sender_required');
  const [member, admin] = data.people;
  const allowed = (await h.post({ id: a.id, member: admin.id })).data;
  const denied = (await h.post({ id: a.id, member: member.id })).data;
  for (const name of ['/new', '/clear', '/reset', '互动清空']) {
    assert.equal(find(allowed, name).loaded.status, 'allowed');
    assert.equal(find(denied, name).saved.code, 'admin_required');
  }
  assert.equal(find(allowed, '/daily').status, 'pending');
  assert.equal(find(allowed, '/resume').status, 'unavailable');
  assert.equal(find(allowed, 'memory_save').status, 'denied');
  assert.equal(find(allowed, 'bash').status, 'pending');
  assert.equal(find(allowed, 'qqbot_enable').status, 'pending');
  assert.equal(find(allowed, 'run_code').status, 'denied');
  assert.equal((await h.post({ id: b.id, member: admin.id })).status, 404);
  const testB = (await h.post({ id: b.id, senderId: 'adminSECRET1' })).data;
  assert.equal(find(testB, '/clear').loaded.code, 'access_denied');
  assert.equal(find(testB, '/clear').saved.status, 'allowed');
  const sim = (await h.post({ peer: 'group:unseen', tool: 'other_plugin' })).data;
  assert.equal(sim.simulated, true);
  assert.equal(sim.row.profile.level, 3);
  assert.equal(find(sim, 'other_plugin').saved.code, 'access_denied');
  const dm = (await h.post({ peer: 'c2c:visitorSECRET' })).data;
  assert.equal(dm.row.profile.level, 0);
  assert.equal(find(dm, '/daily'), undefined);
  assert.equal(dm.info.daily, null);
  db.setAuthorizer?.(null);
  assert.deepEqual(forbidden, []);
  assert.deepEqual(config.listAudit({}), audit);
  config.patchSettings('', { access: { groupAllow: [] } });
  const changed = (await h.post({ id: a.id })).data;
  assert.notEqual(changed.revision, data.revision);
  assert.equal(changed.row.access.listSource, 'database');
  assert.equal(find(changed, '/help').saved.code, 'access_denied');
  assert.equal(find(changed, '/help').loaded.status, 'allowed');
  config.updateProfile(h.profile.id, { data: { imagegen: { source: 'native' }, tools: { capabilities: { image_edit: true } } } });
  const image = (await h.post({ id: a.id, action: 'qqbot_edit_image' })).data;
  assert.equal(image.rules.length, 1);
  assert.equal(image.rules[0].loaded.code, 'image_service_missing');
  assert.equal(image.rules[0].saved.code, 'access_denied');
  h.transport.inspectAccess = () => ({ mismatch: true });
  const stale = (await h.post({ id: a.id })).data;
  assert.equal(stale.row.issue, 'app_changed');
  assert.deepEqual(stale.rules, []);
});

test('P1 异常数据、伪造身份与无上报状态不得给出虚假许可', async t => {
  const h = await setup(t);
  await h.loginOk();
  for (const input of [{}, { peer: 'channel:xx' }, { peer: 'group:*' }, { peer: 'c2c:uu', senderId: 'xx' },
    { peer: 'group:xx', admin: true }, { peer: 'group:xx', tool: '__proto__' }]) assert.equal((await h.post(input)).status, 400);
  h.transport.inspectAccess = () => null;
  const read = async () => (await h.post({ peer: 'group:roomBeta' })).data;
  const first = await read();
  assert.ok(first.rules.every(r => r.loaded.status === 'unknown'));
  const short = (await h.post({ peer: 'group:abc' })).data;
  assert.equal(short.row.label, '••• #' + short.row.id.slice(0, 5));
  const flag = h.db.prepare('UPDATE profiles SET is_default=? WHERE id=?');
  flag.run(1, h.profile.id);
  const duplicate = await read();
  assert.equal(duplicate.row.issue, 'invalid_default');
  assert.deepEqual(duplicate.rules, []);
  flag.run(0, h.profile.id);
  const foreign = h.config.listProfiles(h.other)[0];
  h.db.prepare("UPDATE bindings SET profile_id=? WHERE bot_id=? AND scope='qq:group:roomBeta'").run(foreign.id,h.bot);
  assert.equal((await read()).row.issue, 'invalid_binding');
  assert.equal((await read()).row.profile, null);
  h.config.upsertBinding(h.bot,'qq:group:roomBeta',h.profile.id);
  h.db.prepare("UPDATE profiles SET data='{' WHERE id=?").run(h.profile.id);
  assert.equal((await read()).row.issue, 'invalid_profile');
  h.db.prepare("UPDATE settings SET value='{}x' WHERE bot_id=? AND key='bot'").run(h.bot);
  assert.equal((await read()).row.issue, 'invalid_settings');
  assert.deepEqual((await read()).rules, []);
});
