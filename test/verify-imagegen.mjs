// node test/verify-imagegen.mjs <playwright/index.mjs> <chromium>
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness } from './console-helpers.js';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const h = await createHarness({ webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist') });
let browser;
try {
  const a = h.config.createBot({ name: '小满', enabled: false });
  const b = h.config.createBot({ name: '小雨', enabled: false });
  const profile = h.config.listProfiles(a.id)[0];
  const other = h.config.createProfile(a.id, { name: '旧版插件' });
  const saved = h.config.createProfile(a.id, { name: '存量原生绘图', data: {
    imagegen: { source: 'native', postComment: 'random' }, vision: { mode: 'dedicated' },
  } });
  const checks = [
    [{ vision: { recentWindowMinutes: 0 } }, /近期图片回看已关闭/],
    [{ vision: { inlineImages: false } }, /不允许图片直接进入上下文/],
    [{ tools: { deny: ['qqbot_describe_image'] } }, /未放行识图/],
    [{ vision: { recentScope: 'peer' } }, null],
  ].map(([settings, expected], i) => ({
    profile: h.config.createProfile(a.id, { name: '续答验证' + i, data: {
      imagegen: { source: 'native', postComment: 'always' }, ...settings,
    } }),
    expected,
  }));
  const apiKey = 'fixture-secret-123';
  await h.loginOk();
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage({ colorScheme: 'dark', viewport: { width: 1440, height: 970 } });
  page.setDefaultTimeout(4200);
  const errors = [], external = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.context().addCookies([{ name: 'qqbot_console_sid', value: h.cookie.split('=')[1], url: h.baseUrl }]);
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === h.baseUrl) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  await page.goto(h.baseUrl + '/#/models?tab=imagegen');
  await page.locator('.topbar .scope-select select').selectOption(a.id);
  await page.locator('.models-profile select').selectOption(profile.id);
  const native = page.getByLabel('Buddy 原生生图开关');
  const toggle = page.locator('.image-models .cap-switch');
  await native.waitFor({state:'attached'});
  assert.equal(await native.isChecked(),false);
  await toggle.click();
  await page.getByLabel('以后不再弹出此提示').check();
  await page.getByRole('button',{name:'确认开启并放行'}).click();
  const mode = page.getByLabel('出图后主会话续答');
  const notice = page.locator('.image-continuation-notice');
  assert.equal(await mode.inputValue(), 'off');
  assert.equal(await notice.count(), 0);
  await mode.selectOption('always');
  assert.match(await notice.innerText(), /仅允许本人回看，群聊会跳过/);
  const key = page.locator('#image-apiKey');
  await page.locator('#image-baseUrl').fill('https://example.org/v1');
  await key.fill(apiKey);
  await page.locator('#image-model').fill('gpt-image-1');
  await page.getByLabel('生图与灵感', { exact: true }).check();
  await page.getByLabel('改图与参考图', { exact: true }).check();
  const sheet = page.locator('#image-sheet');
  assert.equal(await sheet.isChecked(), false);
  await sheet.check();
  await page.getByText('尺寸、质量和批量上限').click();
  await page.locator('#image-maxImages').fill('2');
  await page.locator('#image-size').selectOption('1536x1024');
  const save = page.getByRole('button', { name: /^保存 \d+ 项/ });
  await save.click();
  await page.getByPlaceholder('已保存，留空保持不变').waitFor();
  assert.equal(await key.inputValue(), '');
  assert.equal(h.config.getProfile(profile.id).data.imagegen.apiKey, apiKey);
  assert.equal(h.config.getProfile(profile.id).data.tools.capabilities.image_edit, true);
  assert.equal(h.config.getProfile(profile.id).data.imagegen.maxImages, 2);
  assert.equal(h.config.getProfile(profile.id).data.imagegen.referenceSheet, true);
  assert.equal(h.config.getProfile(profile.id).data.imagegen.postComment, 'always');
  for (const path of ['/api/state', '/api/profiles', '/api/settings?bot=' + a.id]) {
    const res = await h.request('GET', path);
    assert.equal(res.status, 200);
    assert.ok(!res.text.includes(apiKey));
  }
  await page.getByText('尺寸、质量和批量上限').click();
  await page.getByText('QQ 确认消息示例').click();
  const sample = page.locator('.image-message-sample');
  await sample.waitFor();
  assert.equal(await sample.locator('.image-example-sheet b').count(), 2);
  await sheet.uncheck();
  assert.equal(await sample.locator('.image-example-art').count(), 1);
  await sheet.check();
  assert.doesNotMatch(await sample.innerText(), /(?:确认生图|取消生图|修改需求)\s*\d{6}|告诉我想怎么改/);
  assert.match(await sample.innerText(), /1536 × 1024 · 草稿 123456/);
  assert.match(await sample.innerText(), /请确认改图 · 1 张\s+gpt-image-1 · 1536 × 1024[\s\S]+将提交的提示词[\s\S]+保留落日[\s\S]+限本人 · 5 分钟有效 · 可能计费\s+确认生成/);
  for (const width of [1440, 1280, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await sample.scrollIntoViewIfNeeded();
    assert.ok(await page.locator('.image-models').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'overflow ' + width);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    if (process.env.BUDDY_SHOTS) {
      await sample.screenshot({ path: join(process.env.BUDDY_SHOTS, 'panel-' + width + '.png') });
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      await page.screenshot({ path: join(process.env.BUDDY_SHOTS, 'models-' + width + '.png'), fullPage: true });
    }
  }
  await page.locator('#image-baseUrl').fill('https://new.example/v1');
  await save.click();
  await page.getByText('更换生图接口时需要重新输入 API 密钥。').waitFor();
  await page.getByRole('button', { name: '放弃修改' }).click();
  await key.fill('discarded');
  await mode.selectOption('off');
  await toggle.click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  assert.equal(await key.inputValue(),'discarded');
  assert.equal(await mode.inputValue(),'off');
  assert.equal(h.config.getProfile(profile.id).data.imagegen.source, 'native');
  await toggle.click();
  await dialog.getByRole('button',{name:'放弃修改并关闭'}).click();
  await key.waitFor({state:'hidden'});
  assert.equal(await save.count(), 0);
  assert.equal(h.config.getProfile(profile.id).data.imagegen.source, 'external');
  assert.equal(h.config.getProfile(profile.id).data.imagegen.apiKey, apiKey);
  assert.equal(h.config.getProfile(profile.id).data.imagegen.postComment, 'always');
  await page.locator('.models-profile select').selectOption(saved.id);
  assert.equal(await mode.inputValue(),'random');
  assert.match(await notice.innerText(), /独立视觉模型/);
  for (const check of checks) {
    await page.locator('.models-profile select').selectOption(check.profile.id);
    assert.equal(await mode.inputValue(), 'always');
    if (check.expected) assert.match(await notice.innerText(), check.expected);
    else assert.equal(await notice.count(), 0);
  }
  await page.locator('.models-profile select').selectOption(other.id);
  await mode.waitFor({state:'hidden'});
  assert.equal(await native.isChecked(),false);
  await page.locator('.models-profile select').selectOption(profile.id);
  await toggle.click();
  assert.equal(await mode.inputValue(),'always');
  assert.equal(await key.inputValue(),'');
  await mode.selectOption('off');
  await save.click();
  await save.waitFor({state:'hidden'});
  assert.equal(h.config.getProfile(profile.id).data.imagegen.postComment, 'off');
  assert.equal(h.config.getProfile(saved.id).data.imagegen.postComment, 'random');
  assert.equal(h.config.getSettings(b.id).imagegen.apiKey, '');
  const response = await h.request('PATCH', '/api/profiles/' + profile.id,
    { body: { data: { imagegen: { apiKey: '********', baseUrl: 'https://second.example/v1' } } } });
  assert.equal(response.status, 200);
  assert.equal(h.config.getProfile(profile.id).data.imagegen.apiKey, '');
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('Imagegen UI OK: native toggle, continuation modes, profile and key isolation, confirmation preview, desktop/mobile, no external requests');
} finally {
  await browser?.close();
  await h.close();
}
