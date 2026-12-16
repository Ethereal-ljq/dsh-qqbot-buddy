// node test/verify-preferences.mjs /path/to/playwright/index.mjs /path/to/chromium
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness } from './console-helpers.js';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const h = await createHarness({
  webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist'),
  deps: {
    rootCtx: { llm: {
      listProviders: () => [{ id: 'local', name: '本地服务' }],
      listModels: () => [{ id: 'valley', name: '山谷对话' }],
    } },
    toolsDiscover: { list: () => ['read', 'write', 'bash', 'qqbot_enable', 'qqbot_send_file', 'qqbot_describe_image']
      .map(name => ({ name, source: name.startsWith('qqbot') ? 'qqbot' : 'host' })) },
  },
});
let browser;
try {
  const bot = h.config.createBot({ name: '小满', enabled: false });
  const profile = h.config.createProfile(bot.id, { name: '晚间共读' });
  const other = h.config.createProfile(bot.id, { name: '午间闲聊', data: { model: { model: 'other' } } });
  await h.loginOk();
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage({ colorScheme: 'dark', viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.context().addCookies([{ name: 'qqbot_console_sid', value: h.cookie.split('=')[1], url: h.baseUrl }]);
  await page.route('**/*', route => new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort());
  const tab = name => page.getByRole('tab', { name }).first().click();
  async function check(name) {
    for (const width of [1440, 1024, 360]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      const overflow = await page.locator('.preferences').evaluate(el => el.scrollWidth - el.clientWidth);
      assert.ok(overflow < 2, name + ' ' + width + ' overflow ' + overflow);
      if (process.env.BUDDY_SHOTS && width !== 1024) await page.screenshot({
        path: join(process.env.BUDDY_SHOTS, name + '-' + width + '.png'), animations: 'disabled',
      });
    }
  }
  await page.goto(h.baseUrl + '/#/models');
  await page.locator('.topbar .scope-select select').selectOption(bot.id);
  await page.locator('.models-profile select').selectOption(profile.id);
  await page.locator('[id="schema-model.provider"]').selectOption('local');
  await page.locator('[id="schema-model.model"]').selectOption('valley');
  await page.locator('.model-uses').getByText('local / valley').waitFor();
  await page.getByRole('button', { name: '保存 2 项' }).click();
  await page.locator('.save-bar').waitFor({ state: 'hidden' });
  await page.getByLabel('关闭通知').first().click();
  assert.equal(h.config.getProfile(profile.id).data.model.model, 'valley');
  assert.deepEqual(h.config.getProfile(other.id).data, other.data, '保存模型不能改写其他配置档');
  await check('models');
  await tab('图片理解');
  assert.equal(await page.locator('[id="schema-vision.mode"]').count(), 0);
  await page.locator('.mode-card').nth(1).click();
  await tab('对话模型');
  await tab('图片理解');
  assert.equal(await page.locator('.mode-card').nth(1).getAttribute('aria-checked'), 'true');
  await page.getByRole('button', { name: '放弃修改' }).click();
  await check('vision');
  await tab('语音');
  await check('voice');
  await page.goto(h.baseUrl + '/#/tools');
  await page.locator('.tool-acc-row').first().waitFor();
  await check('tools');
  const cap = page.locator('.cap-switch input').first();
  const initial = await cap.isChecked();
  await cap.press('Space');
  assert.equal(await cap.isChecked(), !initial, '空格应只切换能力开关');
  await page.getByRole('button', { name: '放弃', exact: true }).click();
  assert.equal(await cap.isChecked(), initial);
  await page.getByRole('button', { name: /^不可用/ }).first().click();
  assert.equal(await page.getByRole('button', { name: /^不可用/ }).first().getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: '按能力分组' }).click();
  await page.locator('.tool-acc-row').first().waitFor();
  await tab('技能目录');
  await page.getByLabel('技能策略配置档').selectOption(profile.id);
  await tab('工具管理');
  assert.equal(await page.getByLabel('策略作用域配置档').inputValue(), profile.id);
  await page.goto(h.baseUrl + '/#/system');
  await page.locator('.sys-path-row').waitFor();
  await check('system');
  const search = page.getByLabel('查找系统设置');
  await search.fill('没有这项设置');
  await page.getByText(/没有匹配项/).waitFor();
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  await tab('存储与维护');
  await search.fill('workspaceRoot');
  await search.press('Enter');
  await page.waitForFunction(() => document.activeElement?.id === 'schema-workspaceRoot', null, { timeout: 4000 });
  await search.fill('群白名单');
  await page.locator('.settings-matches button').filter({ hasText: '群白名单' }).first().click();
  await page.waitForFunction(() => document.activeElement?.id === 'schema-access.groupAllow');
  await page.getByRole('button', { name: /放行所有群/ }).click();
  const save = page.locator('.sys-savebar .btn-primary');
  assert.equal(await save.isDisabled(), true);
  await tab('对话与限流');
  await page.getByText('前往确认全部放行 →').click();
  await page.waitForFunction(() => document.activeElement?.id === 'sys-open-confirm');
  await page.locator('#sys-open-confirm').fill('OPEN');
  assert.equal(await save.isEnabled(), true);
  await page.getByText('放弃修改', { exact: true }).click();
  await page.locator('.sys-savebar').waitFor({ state: 'hidden' });
  await page.evaluate(() => window.scrollTo(0, 0));
  await check('security');
  await tab('存储与维护');
  await page.emulateMedia({ colorScheme: 'light' });
  await check('maintenance');
  assert.deepEqual(errors, []);
  console.log('Preferences OK: model save, vision draft, profile scope, tool filters, settings search, OPEN, three widths');
} finally {
  await browser?.close();
  await h.close();
}
