// node test/verify-appearance.mjs <playwright/index.mjs> <chromium>
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness } from './console-helpers.js';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const h = await createHarness({ webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist') });
let browser;
try {
  const bot = h.config.createBot({ name: '晚间共读与交流小组的小满', enabled: false });
  const other = h.config.createBot({ name: '小雨', enabled: false });
  await h.loginOk();
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage({ colorScheme: 'dark', viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(4500);
  const errors = [], writes = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.context().addCookies([{ name: 'qqbot_console_sid', value: h.cookie.split('=')[1], url: h.baseUrl }]);
  await page.route('**/*', route => {
    const req = route.request();
    if (new URL(req.url()).origin !== h.baseUrl) return route.abort();
    if (!['GET', 'HEAD'].includes(req.method())) writes.push(req.method() + ' ' + new URL(req.url()).pathname);
    return route.continue();
  });
  const visit = path => page.goto(h.baseUrl + '/#/' + path);
  const choice = name => page.locator('.appearance-row').getByRole('button', { name });
  const density = () => page.locator('html').getAttribute('data-density');
  const snapshot = async label => {
    if (process.env.BUDDY_SHOTS) await page.screenshot({ path: join(process.env.BUDDY_SHOTS, label + '.png'), animations: 'disabled' });
  };
  const size = async selector => page.locator(selector).first().evaluate(el => [el.getBoundingClientRect().height, getComputedStyle(el).fontSize]);
  const check = async label => {
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), label + ' 页面溢出');
    assert.equal(await density(), 'compact');
  };
  await visit('system');
  const search = page.getByRole('searchbox', { name: '查找系统设置' });
  await page.getByRole('tab', { name: '外观' }).waitFor();
  await search.fill('紧凑');
  await search.press('Enter');
  await choice('紧凑').waitFor();
  assert.equal(await density(), 'standard');
  const standard = await size('.nav-item');
  await choice('紧凑').press('Space');
  await check('外观');
  const compact = await size('.nav-item');
  assert.equal(compact[1], standard[1]);
  assert.ok(compact[0] < standard[0]);
  await snapshot('appearance-dark');
  await choice('浅色模式').click();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  await page.reload();
  await page.getByRole('tab', { name: '外观' }).click();
  await check('刷新');
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  assert.equal(await page.locator('.sys-savebar').count(), 0);
  for (const width of [1440, 1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await visit('system?tab=appearance');
    await page.getByRole('tab', { name: '外观' }).click();
    await choice('紧凑').waitFor();
    await check('外观 ' + width);
    if (width === 390) {
      assert.ok((await choice('紧凑').boundingBox()).height >= 44);
      await snapshot('appearance-mobile');
    }
    for (const [path, selector] of [['overview','.fleet-row'], ['profiles','.profile-row'], ['models','.models-profile'], ['memory','.memory-records']]) {
      await visit(path);
      if (width === 1440 && path === 'overview') {
        await page.locator('.topbar .scope-select select').selectOption(other.id);
        await page.locator('.topbar .scope-select select').selectOption(bot.id);
      }
      await page.locator(selector).first().waitFor();
      await check(path + ' ' + width);
      if (path === 'profiles' && width !== 1280) await snapshot('profiles-compact-' + width);
      if (path === 'profiles') {
        await page.locator('.profile-actions summary').click();
        await page.getByRole('button', { name: '新建配置档', exact: true }).click();
        const field = page.locator('#new-profile-name');
        await field.waitFor();
        const box = await field.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1);
        await page.keyboard.press('Escape');
        await field.waitFor({ state: 'hidden' });
      }
    }
  }
  await visit('system?tab=appearance');
  await page.getByRole('button', { name: '恢复默认', exact: true }).click();
  assert.equal(await density(), 'standard');
  assert.equal(await page.locator('html').getAttribute('data-theme-mode'), 'auto');
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } }));
  await page.reload();
  await choice('紧凑').click();
  await check('禁用本地存储');
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
  console.log('Appearance OK', { standard, compact, widths: [1440, 1280, 390], writes });
} finally {
  await browser?.close();
  await h.close();
}
