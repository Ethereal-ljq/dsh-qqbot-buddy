// node test/capture-rc-console.mjs <playwright/index.mjs> <chromium> <新建输出目录>
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness } from './console-helpers.js';
import { createKbStore } from '../lib/core/kb/store.js';
import { createMemoryStore } from '../lib/core/memory/store.js';
import { createReportStore } from '../lib/core/reports/store.js';
import { createDailyService } from '../lib/reports/service.js';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const out = resolve(process.argv[4]);
mkdirSync(out);
const h = await createHarness({
  webDist: join(import.meta.dirname, '../web/dist'),
  depsFactory({ db, config }) {
    const reports = createReportStore({ db });
    return { reports, daily: createDailyService({ config, reports }), kb: createKbStore({ db }), memory: createMemoryStore({ db }) };
  },
});
let browser;
try {
  const bot = h.config.createBot({ name: '山谷读书会', enabled: false });
  for (const name of ['天文小站', '周末徒步社']) h.config.createBot({ name, enabled: false });
  h.config.createProfile(bot.id, { name: '晚间共读', data: { daily: { enabled: true, time: '21:30' } } });
  h.config.createProfile(bot.id, { name: '新书分享' });
  await h.loginOk();
  for (const [i, title] of ['周末活动安排', '读书会借阅规则', '春季共读书单'].entries()) {
    for (const [path, data] of [
      ['kb/ingest', { source: 'reading-' + (i + 1) + '.md', title, text: title + '，详情请参阅读书会公告。' }],
      ['memories', { text: ['每周六下午在阅览室共读。', '借阅图书请在两周内归还。', '本期共读主题是自然文学。'][i], tags: ['读书会'] }],
    ]) {
      const res = await h.request('POST', '/api/' + path, { body: { botId: bot.id, ...data } });
      if (res.status !== 200) throw Error(path + ' ' + res.status);
    }
  }
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
  page.setDefaultTimeout(5000);
  await page.context().addCookies([{ name: 'qqbot_console_sid', value: h.cookie.split('=')[1], url: h.baseUrl }]);
  await page.route('**/*', route => new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort());
  page.on('pageerror', e => { throw e; });
  for (const [route, target, theme = 'light', mobile = false] of [
    ['overview', '.valley-hero'], ['profiles', '.profile-content .profile-row'], ['tasks', '.daily-plan'],
    ['knowledge', '.document-open'], ['memory', '.memory-text', 'dark'], ['tasks', '.daily-plan', 'dark', true],
  ]) {
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    await page.goto(h.baseUrl + '/#/' + route);
    if (route !== 'overview') await page.locator('.scope-select select').first().selectOption(bot.id);
    await page.locator(target).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(450);
    if ((await page.locator('body').innerText()).includes(h.token)) throw Error('页面意外显示登录令牌');
    await page.screenshot({ path: join(out, 'rc-' + route + (mobile ? '-mobile' : '') + '.png'), animations: 'disabled' });
  }
} finally {
  await browser?.close();
  await h.close();
}
