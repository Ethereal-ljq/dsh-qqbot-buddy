// node test/verify-qr.mjs /path/to/playwright/index.mjs /path/to/chromium
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness, waitFor } from './console-helpers.js';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const tasks = [];
const h = await createHarness({
  webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist'),
  deps: { verifyQrCredentials: async value => value.appId === '10123456' && value.appSecret === 'renew-private',
    qrConnect(callbacks, { signal }) {
    tasks.push({ ...callbacks, signal });
    void callbacks.onQrDisplayed('https://q.qq.com/qqbot/openclaw/connect.html?task_id=offline-fixture-' + tasks.length);
  } },
});
let browser;
try {
  await h.loginOk();
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const request = route.request();
    if (new URL(request.url()).origin === h.baseUrl && !request.url().includes('/api/actions/')) return route.continue();
    errors.push('意外请求');
    return route.abort();
  });
  const shot = async name => {
    if (process.env.BUDDY_SHOTS) await page.screenshot({ path: join(process.env.BUDDY_SHOTS, name + '.png'), fullPage: true });
  };
  const button = name => page.getByRole('button', { name, exact: true });
  await page.context().addCookies([{ name: 'qqbot_console_sid', value: h.cookie.split('=')[1], url: h.baseUrl }]);
  await page.goto(h.baseUrl + '/#/bots?setup=1');
  await button('获取二维码').waitFor();
  await page.getByText(/扫码授权可能使旧密钥失效/).waitFor();
  assert.equal(tasks.length, 0);
  await button('获取二维码').click();
  const image = page.locator('.qr-image');
  await image.waitFor();
  await image.evaluate(img => img.decode());
  await shot('qr-waiting');
  await button('刷新二维码').click();
  await waitFor(() => tasks.length === 2 && tasks[0].signal.aborted);
  tasks[0].onSuccess([{ appId: 'stale', appSecret: 'private' }]);
  await image.waitFor();
  await button('取消').click();
  await waitFor(() => tasks[1].signal.aborted);
  await button('获取二维码').click();
  await image.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.sidebar').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.ok(await image.evaluate(img => img.getBoundingClientRect().bottom <= window.innerHeight), '二维码应在手机首屏内');
  await shot('qr-mobile');
  tasks[2].onSuccess([{ appId: '10123456', appSecret: 'fixture-private' }]);
  await page.locator('#qr-name').fill('晚间读书会');
  assert.equal(await image.count(), 0);
  assert.equal(h.config.listBots().length, 0);
  assert.equal(await page.evaluate(() => JSON.stringify([location.href, localStorage, sessionStorage, document.body.innerHTML]).includes('fixture-private')), false);
  await shot('qr-confirm');
  await button('确认保存并继续').click();
  await button('启用并启动').waitFor();
  const bots = h.config.listBots();
  assert.equal(bots.length, 1);
  assert.equal(bots[0].enabled, false);
  assert.equal(bots[0].appId, '10123456');
  assert.equal(h.config.getBot(bots[0].id).appSecret, 'fixture-private');
  await page.locator('.bot-setup .bot-identity a').click();
  const renew = page.getByRole('link', { name: '扫码重新授权' });
  await renew.waitFor();
  await shot('renew-entry');
  await renew.click();
  await page.getByText('只选择 AppID 10123456').waitFor();
  assert.equal(tasks.length, 3);
  await button('获取二维码').click();
  await image.waitFor();
  tasks[3].onSuccess([{ appId: '222', appSecret: 'wrong-private' }]);
  await page.getByText('扫码应用不匹配').waitFor();
  assert.equal(await button('确认更新密钥').count(), 0);
  assert.equal(h.config.getBot(bots[0].id).appSecret, 'fixture-private');
  await button('刷新二维码').click();
  await image.waitFor();
  assert.ok(await image.evaluate(img => img.getBoundingClientRect().bottom <= window.innerHeight));
  await shot('renew-scan');
  tasks[4].onSuccess([{ appId: bots[0].appId, appSecret: 'renew-private' }]);
  await button('确认更新密钥').waitFor();
  await shot('renew-confirm');
  assert.equal(h.config.getBot(bots[0].id).appSecret, 'fixture-private');
  await button('确认更新密钥').click();
  await renew.waitFor();
  assert.equal(h.config.listBots().length, 1);
  assert.equal(h.config.getBot(bots[0].id).appSecret, 'renew-private');
  assert.equal(h.config.getBot(bots[0].id).enabled, false);
  assert.equal(await page.evaluate(() => JSON.stringify([location.href, localStorage, sessionStorage, document.body.innerHTML]).includes('renew-private')), false);
  assert.deepEqual(errors, []);
  console.log('QR OK: manual start, PNG, refresh, cancel, late result, mobile, confirm, review, disabled, mismatch and renewal');
} finally {
  await browser?.close();
  await h.close();
}
