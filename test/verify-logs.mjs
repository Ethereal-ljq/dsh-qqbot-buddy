// node test/verify-logs.mjs /path/to/playwright/index.mjs /path/to/chromium
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness } from './console-helpers.js';
import { recordJobRun } from '../lib/core/job-runs.js';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const h = await createHarness({ webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist') });
let browser;
try {
  const bot = h.config.createBot({ name: '小满', enabled: false });
  const second = h.config.createBot({ name: '星河助手', enabled: false });
  const profile = h.config.listProfiles(bot.id)[0];
  await h.loginOk();
  await h.request('PATCH', '/api/profiles/' + profile.id, { body: { name: '晚间共读', data: { daily: { time: '21:30' } } } });
  const peer = 'group:reading';
  const now = Date.now();
  const rows = [
    { job: 'daily-report', outcome: 'delivery-unknown', trigger: 'schedule', durationMs: 840,
      summary: { day: '2026-12-15', generation: 'reused', profileId: profile.id } },
    { job: 'memory-collect', outcome: 'saved', durationMs: 2530,
      summary: { created: 2, updated: 1, newMessages: 18, watermarkAfter: 64, route: 'local/valley' } },
    { job: 'memory-backfill', outcome: 'no-route', peer: 'group:' + 'x'.repeat(90) },
    { job: 'memory-cleanup', outcome: 'cleaned', durationMs: 122, summary: { expiredEpisodes: 3, expiredMemories: 2 } },
    { job: 'daily-report', outcome: 'skipped', trigger: 'schedule', reason: 'below-threshold', summary: { generation: 'skipped' } },
  ];
  rows.forEach((row, i) => recordJobRun(h.db, { botId: bot.id, at: now - i * 300000, peer, ...row }));
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage({ colorScheme: 'dark', viewport: { width: 360, height: 900 } });
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.context().addCookies([{ name: 'qqbot_console_sid', value: h.cookie.split('=')[1], url: h.baseUrl }]);
  await page.route('**/*', route => new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort());
  await page.goto(h.baseUrl + '/#/logs?tab=jobs');
  const scope = page.locator('.topbar .scope-select select');
  await scope.selectOption(bot.id);
  await page.locator('.badge').filter({ hasText: '送达待核对' }).first().waitFor();
  const check = async name => {
    for (const width of [360, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      const overflow = await page.evaluate(() => Math.max(document.documentElement.scrollWidth - innerWidth,
        ...[...document.querySelectorAll('.page,.table-wrap,.log-row,.log-detail,.tabs,.panel-tools')].map(el => el.scrollWidth - el.clientWidth)));
      assert.ok(overflow < 2, name + ' ' + width + ' overflow ' + overflow);
      if (width === 360 && name !== 'jobs') await detail.evaluate(el => el.scrollIntoView({ block: 'center' }));
      else await page.evaluate(() => window.scrollTo(0, 0));
      if (process.env.BUDDY_SHOTS && width !== 1024) await page.screenshot({
        path: join(process.env.BUDDY_SHOTS, name + '-' + width + '.png'), animations: 'disabled',
      });
    }
  };
  await check('jobs');
  await page.getByText('840 ms', { exact: true }).waitFor();
  const list = page.locator('.log-row');
  const detail = page.locator('.log-detail');
  assert.equal(await list.count(), 5);
  await list.first().press('Enter');
  await detail.getByText('晚间共读（' + profile.id + '）', { exact: true }).waitFor();
  assert.equal(await detail.locator('details').first().evaluate(el => el.open), false);
  await detail.getByText('完整诊断 JSON').click();
  await detail.locator('pre').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await detail.count(), 0);
  assert.ok(await list.first().evaluate(el => el === document.activeElement));
  const result = page.getByLabel('按执行结果筛选');
  await page.getByRole('button', { name: /仅看异常/ }).click();
  assert.equal(await result.inputValue(), 'failed');
  await page.waitForFunction(() => document.querySelectorAll('.log-row').length === 2);
  await list.last().click();
  await detail.getByText('查看模型中心').waitFor();
  await check('failed');
  await result.selectOption('');
  const search = page.getByLabel('搜索任务记录');
  await search.fill('local/valley');
  await list.getByText('新增 2 · 更新 1').waitFor();
  assert.equal(await list.count(), 1);
  await search.fill(peer);
  await page.waitForFunction(() => document.querySelectorAll('.log-row').length === 4);
  await list.first().click();
  await scope.selectOption(second.id);
  await page.getByText('暂无后台任务记录').waitFor();
  assert.equal(await detail.count(), 0);
  await scope.selectOption(bot.id);
  await page.getByRole('tab', { name: '变更审计' }).click();
  await list.filter({ hasText: '晚间共读' }).first().click();
  await detail.getByText('变更前', { exact: true }).first().waitFor();
  await detail.getByText('生成时间', { exact: true }).waitFor();
  await page.getByLabel('搜索变更审计').fill('生成时间');
  assert.equal(await list.count(), 1);
  await page.emulateMedia({ colorScheme: 'light' });
  await check('audit');
  await scope.selectOption(second.id);
  await page.getByText('暂无审计事件').waitFor();
  assert.equal(await page.getByText(/晚间共读/).count(), 0);
  assert.deepEqual(errors, []);
  console.log('Logs OK: responsive list, filters, scoped audit, inline details, keyboard, subsecond duration');
} finally {
  await browser?.close();
  await h.close();
}
