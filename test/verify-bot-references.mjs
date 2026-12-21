// node test/verify-bot-references.mjs <playwright/index.mjs> <chromium> <RC.3 node_modules>
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness } from './console-helpers.js';

const load = path => import(pathToFileURL(resolve(path)));
const [{ chromium }, { Context }, { LocalAttachmentStore }] = await Promise.all([
  load(process.argv[2]), load(join(process.argv[4], '@deepseek-ai/cordis/lib/index.js')),
  load(join(process.argv[4], '@deepseek-ai/dsh-attachment-local/lib/index.js')),
]);
const h = await createHarness({ webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist'),
  depsFactory({ dataDir }) {
    const store = new LocalAttachmentStore(new Context(), { dshHome: dataDir });
    return { getAttachments: () => store };
  } });
let browser;
try {
  const a = h.config.createBot({ name: '小满', enabled: false });
  const b = h.config.createBot({ name: '小雨', enabled: false });
  await h.loginOk();
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.context().addCookies([{ name:'qqbot_console_sid', value:h.cookie.split('=')[1], url:h.baseUrl }]);
  await page.route('**/*', route => new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort());
  const visit = bot => page.goto(h.baseUrl + '/#/bots?detail=' + bot.id);
  const section = page.locator('.bot-refs');
  await visit(a);
  const picture = { name:'fixture.png', mimeType:'image/png', buffer:await page.locator('.avatar-options img').nth(1).screenshot() };
  for (const title of ['标准形象','全身形象']) {
    await section.getByLabel('上传' + title).setInputFiles(picture);
    await section.getByLabel('查看' + title).waitFor();
  }
  await page.reload();
  await section.getByLabel('查看标准形象').waitFor();
  assert.equal(await section.locator('img').count(), 2);
  await section.locator('img').evaluateAll(imgs => Promise.all(imgs.map(el => el.decode())));
  await section.getByLabel('移除全身形象').click();
  await page.getByRole('button', { name:'移除形象', exact:true }).click();
  await section.getByLabel('添加全身形象').waitFor();
  await page.reload();
  await section.getByLabel('查看标准形象').waitFor();
  for (const width of [1440,390]) {
    await page.setViewportSize({ width, height: 980 });
    await section.scrollIntoViewIfNeeded();
    assert.ok(await section.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    if (process.env.BUDDY_SHOTS) await section.screenshot({path:join(process.env.BUDDY_SHOTS,'identity-' + width + '.png')});
  }
  await visit(b);
  await section.getByLabel('添加标准形象').waitFor();
  assert.equal(await section.locator('img').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Bot reference UI OK: RC.3 attachments, both slots, reload, removal, isolation and widths');
} finally { await browser?.close(); await h.close(); }
