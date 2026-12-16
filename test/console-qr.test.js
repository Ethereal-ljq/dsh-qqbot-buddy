import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarness } from './console-helpers.js';

const creds = { appId: '10009999', appSecret: 'private-test-value', userOpenid: 'fixture-owner' };
const url = 'https://q.qq.com/qqbot/openclaw/connect.html?task_id=test-only';
async function fixture(t, verifyQrCredentials = async () => true) {
  const tasks = [];
  const h = await createHarness({ deps: { verifyQrCredentials, qrConnect(callbacks, options) {
    tasks.push({ ...callbacks, ...options });
    options.signal.addEventListener('abort', () => callbacks.onFailure(new Error(creds.appSecret)));
  } } });
  t.after(() => h.close());
  await h.loginOk();
  async function post(path, body = {}, options = {}) {
    const res = await h.request('POST', '/api/qr/' + path, { body, ...options });
    assert.doesNotMatch(res.text, /private-test-value|fixture-owner|task_id=/);
    return res;
  }
  return { h, tasks, post };
}

test('二维码仅回传图片，授权待确认，保存只创建停用机器人和默认档', async t => {
  const { h, tasks, post } = await fixture(t);
  assert.equal((await post('start', {}, { auth: false })).status, 401);
  assert.equal((await post('start', {}, { csrf: false })).status, 403);
  const { data: job } = await post('start');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].displayQrCodeToConsole, false);
  await tasks[0].onQrDisplayed(url);
  const waiting = await post('status', job);
  assert.equal(waiting.headers.get('cache-control'), 'no-store');
  assert.match(waiting.data.image, /^data:image\/png;base64,/);
  assert.deepEqual((await post('status', { ...job, hasImage: true })).data, { phase: 'waiting' });
  assert.equal((await post('confirm', { ...job, name: '星河' })).status, 400);
  tasks[0].onSuccess([creds]);
  assert.deepEqual((await post('status', job)).data, { phase: 'authorized', appId: creds.appId });
  assert.deepEqual(h.config.listBots(), []);
  const input = { ...job, name: '星河', appId: creds.appId };
  assert.equal((await post('confirm', { ...input, appId: 'other' })).status, 400);
  const saved = await post('confirm', input);
  assert.equal(saved.status, 200);
  assert.equal(saved.data.enabled, false);
  assert.equal(saved.data.hasAppSecret, true);
  assert.equal(h.config.getBot(saved.data.id).appSecret, creds.appSecret);
  assert.equal(h.config.listProfiles(saved.data.id).length, 1);
  assert.equal((await post('confirm', input)).status, 410);
  const { data: next } = await post('start');
  tasks[1].onSuccess([{ ...creds, appSecret: 'resent' }]);
  assert.equal((await post('confirm', { ...input, ...next })).status, 409);
  assert.equal(h.config.listBots().length, 1);
  assert.equal(h.config.getBot(saved.data.id).appSecret, creds.appSecret);
});

test('刷新、取消、另一个登录会话与注销隔离，迟到的回调无效', async t => {
  const { h, tasks, post } = await fixture(t);
  const first = (await post('start')).data;
  const second = (await post('start')).data;
  assert.ok(tasks[0].signal.aborted);
  tasks[0].onSuccess([creds]);
  await post('cancel', first);
  assert.equal((await post('status', first)).status, 410);
  assert.equal((await post('status', second)).data.phase, 'starting');
  await post('cancel', second);
  tasks[1].onSuccess([creds]);
  assert.equal((await post('status', second)).status, 410);
  const third = (await post('start')).data;
  tasks[2].onSuccess([creds]);
  await h.loginOk();
  assert.equal((await post('status', third)).status, 410);
  assert.equal((await post('confirm', { ...third, name: '星河', appId: creds.appId })).status, 410);
  await post('start');
  await h.request('POST', '/api/auth/logout');
  assert.ok(tasks[3].signal.aborted);
  assert.deepEqual(h.config.listBots(), []);
});

test('过期、失败和无效授权不写库，关闭控制台停止轮询', async t => {
  const { h, tasks, post } = await fixture(t);
  for (const [phase, callback] of [
    ['expired', task => task.onQrExpired()],
    ['failed', task => task.onFailure(new Error(url + creds.appSecret))],
    ['failed', task => task.onSuccess([])],
    ['failed', task => task.onQrDisplayed('https://example.org/')],
  ]) {
    const job = (await post('start')).data;
    const task = tasks.at(-1);
    await callback(task);
    task.onSuccess([creds]);
    assert.deepEqual((await post('status', job)).data, { phase });
    assert.ok(task.signal.aborted);
  }
  await post('start');
  await h.server.stop();
  assert.ok(tasks.at(-1).signal.aborted);
  assert.deepEqual(h.config.listBots(), []);
});

test('扫码重新授权仅更新指定机器人密钥，拒绝错扫、改目标与重复确认', async t => {
  let checks = 0;
  const { h, tasks, post } = await fixture(t, async value => {
    checks++;
    return value.appId === creds.appId && value.appSecret === creds.appSecret;
  });
  const original = h.config.createBot({ name: '原名', appId: creds.appId, appSecret: 'old', enabled: true });
  const other = h.config.createBot({ name: '另一个', appId: '222', appSecret: 'other' });
  const profiles = h.config.listProfiles(original.id);
  const target = { botId: original.id, appId: original.appId };
  assert.equal((await post('start', { ...target, botId: other.id })).status, 409);
  assert.equal(tasks.length, 0);
  const wrong = (await post('start', target)).data;
  tasks.at(-1).onSuccess([{ ...creds, appId: other.appId }]);
  assert.equal((await post('status', wrong)).data.phase, 'mismatch');
  assert.equal((await post('confirm', { ...wrong, ...target })).status, 400);
  const job = (await post('start', target)).data;
  tasks.at(-1).onSuccess([creds]);
  assert.equal((await post('confirm', { ...job, ...target, botId: other.id })).status, 400);
  assert.equal(checks, 0);
  const input = { ...job, ...target };
  const saved = await post('confirm', input);
  assert.equal(saved.status, 200);
  assert.equal(checks, 1);
  assert.equal(saved.data.hasAppSecret, true);
  assert.equal(saved.data.id, original.id);
  const current = h.config.getBot(original.id);
  assert.deepEqual(current, { ...original, updatedAt: current.updatedAt, appSecret: creds.appSecret });
  assert.deepEqual(h.config.listProfiles(original.id), profiles);
  assert.deepEqual(h.config.getBot(other.id), other);
  assert.equal((await post('confirm', input)).status, 410);
});

test('扫码重新授权验证失败、取消或并发改密后不覆盖现有凭据', async t => {
  let verify;
  const { h, tasks, post } = await fixture(t, () => verify());
  const bot = h.config.createBot({ name: '已停用', appId: creds.appId, appSecret: 'old', enabled: false });
  const target = { botId: bot.id, appId: bot.appId };
  async function scan() {
    const job = (await post('start', target)).data;
    tasks.at(-1).onSuccess([creds]);
    return { ...job, ...target };
  }
  verify = async () => { throw new Error(creds.appSecret); };
  assert.equal((await post('confirm', await scan())).status, 502);
  assert.deepEqual(h.config.getBot(bot.id), bot);
  for (const action of ['cancel', 'edit']) {
    const input = await scan();
    const entered = Promise.withResolvers();
    const pending = Promise.withResolvers();
    verify = () => { entered.resolve(); return pending.promise; };
    const saving = post('confirm', input);
    await entered.promise;
    if (action === 'cancel') await post('cancel', input);
    else h.config.updateBot(bot.id, { appSecret: 'manual' });
    pending.resolve(true);
    assert.equal((await saving).status, action === 'cancel' ? 410 : 409);
    assert.equal(h.config.getBot(bot.id).appSecret, action === 'cancel' ? 'old' : 'manual');
    assert.equal(h.config.getBot(bot.id).enabled, false);
  }
});
