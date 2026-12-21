import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarness } from './console-helpers.js';
import {
  profileReferenceTokens, referenceTokens, resolveReference, resolveReferenceTokens,
} from '../lib/core/bot-references.js';
import { identityReference } from '../lib/qq/image-references.js';

const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
// 另一张合法 1×1 PNG（用于区分机器人默认与配置档覆盖字节）
const data2 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('形象只由所属机器人读取和替换，删除、换绑清理，拒绝无效图片和过期操作', async t => {
  const h = await createHarness({ deps: { getAttachments: () => ({
    saveImage: async input => ({ ...input, width: 1, height: 1 }), readImage: async ref => ref,
  }) } });
  t.after(() => h.close());
  await h.loginOk();
  const a = h.config.createBot({ name: '甲', appId: 'aa' });
  const b = h.config.createBot({ name: '乙', appId: 'bb' });
  const path = id => '/api/bots/' + id + '/references';
  const post = (body, slot = 'portrait') => h.request('POST', path(a.id) + '/' + slot, { body: { expected: '', appId: a.appId, data, ...body } });
  assert.equal((await post({ data: 'PHN2Zy8+' })).status, 400);
  assert.equal((await post({}, 'other')).status, 400);
  assert.equal((await post({ appId: 'bb' })).status, 409);
  const first = await post({});
  assert.equal(first.status, 200);
  const token = first.data.portrait;
  assert.ok(token);
  assert.equal((await post({})).status, 409);
  const preview = '/portrait?v=' + token;
  assert.equal((await h.request('GET', path(a.id) + preview, { auth: false })).status, 401);
  assert.equal((await h.request('GET', path(b.id) + preview)).status, 404);
  assert.equal((await h.request('GET', path(a.id) + preview)).headers.get('content-type'), 'image/png');
  assert.ok(!(await h.request('GET','/api/state')).text.includes(data));
  const second = await post({ expected: token });
  assert.notEqual(second.data.portrait, token);
  assert.equal((await h.request('GET', path(a.id) + preview)).status, 404);
  assert.ok((await post({}, 'fullBody')).data.fullBody);
  assert.equal((await post({ remove: true, expected: second.data.portrait })).data.portrait, '');
  h.config.updateBot(a.id, { appId: 'new' });
  assert.equal(referenceTokens(h.db, a.id).fullBody, '');
  assert.equal((await post({ appId: 'new' })).status, 200);
  h.config.deleteBot(a.id);
  assert.equal(h.db.prepare('select count(*) n from bot_references').get().n, 0);
});

test('配置档参考形象：默认继承机器人形象，支持单档覆盖、恢复继承，删档与换绑自动清理', async t => {
  const attachments = {
    saveImage: async input => ({ ...input, width: 1, height: 1 }),
    readImage: async ref => ref,
  };
  const h = await createHarness({ deps: { getAttachments: () => attachments } });
  t.after(() => h.close());
  await h.loginOk();

  const bot = h.config.createBot({ name: '鱼鱼', appId: 'app-1' });
  const pDefault = h.config.listProfiles(bot.id)[0];
  const pSpecial = h.config.createProfile(bot.id, { name: '二创群档', data: {} });

  // 1) 先设置机器人默认标准形象
  const botRes = await h.request('POST', '/api/bots/' + bot.id + '/references/portrait', {
    body: { appId: bot.appId, expected: '', data },
  });
  assert.equal(botRes.status, 200);
  const botPortrait = botRes.data.portrait;
  assert.ok(botPortrait);

  // 2) 两个配置档默认均继承机器人默认形象
  const stateBefore = await h.request('GET', '/api/profiles/' + pSpecial.id + '/references');
  assert.equal(stateBefore.status, 200);
  assert.equal(stateBefore.data.own.portrait, '');
  assert.equal(stateBefore.data.inherited.portrait, botPortrait);
  assert.equal(stateBefore.data.effective.portrait, botPortrait);
  assert.equal(resolveReferenceTokens(h.db, bot.id, pSpecial.id).portrait, botPortrait);

  // 3) 仅对 pSpecial 覆盖 portrait，pDefault 仍继承 bot 默认
  const overrideRes = await h.request('POST', '/api/profiles/' + pSpecial.id + '/references/portrait', {
    body: { appId: bot.appId, expected: '', data: data2 },
  });
  assert.equal(overrideRes.status, 200);
  const ownToken = overrideRes.data.own.portrait;
  assert.ok(ownToken && ownToken !== botPortrait);
  assert.equal(overrideRes.data.effective.portrait, ownToken);
  assert.equal(resolveReferenceTokens(h.db, bot.id, pDefault.id).portrait, botPortrait);
  assert.equal(resolveReferenceTokens(h.db, bot.id, pSpecial.id).portrait, ownToken);

  // 覆盖后，配置档不再接受旧的机器人默认令牌，且预览与运行时均读取覆盖图
  assert.equal(resolveReference(h.db, bot.id, pSpecial.id, 'portrait', botPortrait), null);
  const resolved = await identityReference(h.db, bot.id, 'portrait', attachments, pSpecial.id);
  assert.equal(resolved.token, ownToken);
  assert.deepEqual(resolved.ref.data, Buffer.from(data2, 'base64'));
  const defaultResolved = await identityReference(h.db, bot.id, 'portrait', attachments, pDefault.id);
  assert.equal(defaultResolved.token, botPortrait);
  assert.deepEqual(defaultResolved.ref.data, Buffer.from(data, 'base64'));
  const preview = await h.request('GET', '/api/profiles/' + pSpecial.id + '/references/portrait?v=' + ownToken);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');

  // 乐观锁：过期 expected 返回 409
  const stale = await h.request('POST', '/api/profiles/' + pSpecial.id + '/references/portrait', {
    body: { appId: bot.appId, expected: '', data },
  });
  assert.equal(stale.status, 409);

  // 4) 移除覆盖后恢复继承机器人默认
  const revert = await h.request('POST', '/api/profiles/' + pSpecial.id + '/references/portrait', {
    body: { appId: bot.appId, expected: ownToken, remove: true },
  });
  assert.equal(revert.status, 200);
  assert.equal(revert.data.own.portrait, '');
  assert.equal(revert.data.effective.portrait, botPortrait);
  assert.equal(resolveReferenceTokens(h.db, bot.id, pSpecial.id).portrait, botPortrait);

  // 5) 重新覆盖后测试：删除配置档只清本档覆盖，换绑 appId 同时清空 bot 和 profile 覆盖
  const reOverride = await h.request('POST', '/api/profiles/' + pSpecial.id + '/references/fullBody', {
    body: { appId: bot.appId, expected: '', data: data2 },
  });
  assert.equal(reOverride.status, 200);
  const pDefaultOverride = await h.request('POST', '/api/profiles/' + pDefault.id + '/references/fullBody', {
    body: { appId: bot.appId, expected: '', data: data2 },
  });
  assert.equal(pDefaultOverride.status, 200);

  h.config.deleteProfile(pSpecial.id);
  assert.equal(profileReferenceTokens(h.db, pSpecial.id).fullBody, '');
  assert.ok(profileReferenceTokens(h.db, pDefault.id).fullBody);
  assert.equal(referenceTokens(h.db, bot.id).portrait, botPortrait);

  h.config.updateBot(bot.id, { appId: 'app-2' });
  assert.equal(referenceTokens(h.db, bot.id).portrait, '');
  assert.equal(profileReferenceTokens(h.db, pDefault.id).fullBody, '');
  assert.equal(h.db.prepare('select count(*) n from profile_references').get().n, 0);
});
