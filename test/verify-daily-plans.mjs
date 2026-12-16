// node test/verify-daily-plans.mjs /path/to/playwright/index.mjs /path/to/chromium
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness } from './console-helpers.js';
import { createDailyService } from '../lib/reports/service.js';
import { createReportStore } from '../lib/core/reports/store.js';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const h = await createHarness({
  webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist'),
  depsFactory: ({ config, db }) => ({
    daily: createDailyService({ config, flow: { peers: () => [{ peer: 'group:G1' }] } }),
    reports: createReportStore({ db }),
  }),
});
let browser;
try {
  const dir = join(h.dataDir, 'templates', 'reading');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<main>日落时分</main>');
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ label: '晚间共读', visuals: {
    slots: ['hero'], moods: [{ id: 'lively', label: '热闹', hours: [12] }],
    items: { 'hero-a': { slot: 'hero', file: 'assets/a.webp', label: 'A' } },
    presets: { lively: { hero: 'hero-a' } },
  } }));
  const a = h.config.createBot({ name: '小满', enabled: false });
  const b = h.config.createBot({ name: '云雀', enabled: false });
  const other = h.config.listProfiles(a.id)[0];
  const untouched = h.config.listProfiles(b.id);
  const p = h.config.createProfile(a.id, { name: '晚间共读', data: {
    daily: { enabled: true, time: '22:30', template: 'reading', peers: ['G1'], minMessages: 12 },
  } });
  h.config.upsertBinding(a.id, 'qq:group:G1', p.id);
  h.config.createProfile(a.id, { name: '周末读书会', data: { daily: { time: '20:00', delivery: 'off' } } });
  await h.loginOk();
  const url = '/api/profiles/' + p.id;
  const expected = { botId: a.id, updatedAt: p.updatedAt, dailyTime: '22:30' };
  const patch = (e, time) => h.request('PATCH', url, { body: { expected: e, data: { daily: { time } } } });
  assert.equal((await patch(expected, '25:30')).status, 400);
  assert.equal((await patch({ ...expected, botId: b.id }, '21:30')).status, 409);
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage({ colorScheme: 'dark', viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.context().addCookies([{ name: 'qqbot_console_sid', value: h.cookie.split('=')[1], url: h.baseUrl }]);
  await page.route('**/*', route => new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort());
  async function check(name) {
    for (const width of [1440, 1024, 360]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      const overflow = await page.evaluate(() => Math.max(document.documentElement.scrollWidth - innerWidth,
        ...[...document.querySelectorAll('.plan-row,.plan-editor,.tpl-tools,.tpl-layout,.page')].map(el => el.scrollWidth - el.clientWidth)));
      assert.ok(overflow < 2, name + ' ' + width + ' overflow ' + overflow);
      if (width === 360 && name === 'plans') await row.evaluate(el => el.scrollIntoView({ block: 'center' }));
      if (process.env.BUDDY_SHOTS && width !== 1024) await page.screenshot({
        path: join(process.env.BUDDY_SHOTS, name + '-' + width + '.png'), animations: 'disabled',
      });
    }
  }
  await page.goto(h.baseUrl + '/#/tasks');
  const scope = page.locator('.topbar .scope-select select');
  await scope.selectOption(a.id);
  const row = page.locator('#plan-' + p.id);
  const button = name => page.getByRole('button', { name, exact: true });
  const edit = row.getByRole('button', { name: '编辑时间' });
  const time = page.getByLabel('每日生成时间');
  await edit.click();
  await time.fill('21:15');
  await check('plans');
  await button('取消').click();
  assert.deepEqual(h.config.getProfile(p.id), p);
  await edit.click();
  await time.fill('21:15');
  const changed = h.config.updateProfile(p.id, { data: { daily: { minMessages: 35 } } });
  await button('保存时间').click();
  await button('重新读取计划').click();
  await row.getByText('至少 35 条消息').waitFor();
  assert.deepEqual(h.config.getProfile(p.id), changed);
  await edit.click();
  await time.fill('21:15');
  await button('保存时间').click();
  await row.getByText('每天 21:15').waitFor();
  assert.deepEqual(h.config.getProfile(p.id).data, { ...changed.data, daily: { ...changed.data.daily, time: '21:15' } });
  await row.getByRole('link', { name: /模板/ }).click();
  const profile = page.getByLabel('模板应用配置档');
  await button('随机').click();
  assert.equal(await profile.inputValue(), p.id);
  await button('保存氛围').click();
  await page.getByText('当前使用', { exact: true }).first().waitFor();
  assert.equal(h.config.getProfile(p.id).data.daily.visualMode, 'random');
  await profile.selectOption(other.id);
  await page.locator('.tpl-layout .panel-title').filter({ hasText: '纸刊' }).waitFor();
  await page.getByLabel('关闭通知').evaluateAll(buttons => buttons.forEach(button => button.click()));
  await page.locator('.tpl-stage iframe').waitFor();
  await check('templates');
  await profile.selectOption(p.id);
  await button('随机').waitFor();
  await check('moods');
  await page.getByText('返回定时任务').click();
  await page.waitForFunction(id => document.activeElement?.id === 'plan-' + id, p.id);
  await scope.selectOption(b.id);
  await page.locator('#plan-' + untouched[0].id).waitFor();
  assert.equal(await row.count(), 0);
  assert.deepEqual(h.config.getProfile(other.id), other);
  assert.deepEqual(h.config.listProfiles(b.id), untouched);
  assert.deepEqual(errors, []);
  console.log('Daily plans OK: conflict, time-only patch, mood, target profile, focus, isolation, three widths');
} finally {
  await browser?.close();
  await h.close();
}
