// node test/verify-rc-data.mjs /path/to/playwright/index.mjs /path/to/chromium [knowledge memory members personas stickers]
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
import { createHarness } from './console-helpers.js';
import { createKbStore } from '../lib/core/kb/store.js';
import { createMemoryStore } from '../lib/core/memory/store.js';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const h = await createHarness({
  webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist'),
  depsFactory: ({ db }) => ({ kb: createKbStore({ db }), memory: createMemoryStore({ db }) }),
});
let browser;
async function api(method, path, body) {
  const res = await h.request(method, '/api/' + path, { body });
  assert.equal(res.status, 200, method + ' ' + path + ' ' + res.text);
  return res.data;
}
const long = 'abcdefghijklmnopqrstuvwxyz'.repeat(8);
const cases = {
  knowledge: ['kb/docs', 'title', 'kb-edit-title', title => ({ title, source: 'shared.md', text: title + long })],
  memory: ['memories', 'text', 'memory-edit-text', text => ({ text: text + long })],
  members: ['members', 'nickname', 'member-nickname', nickname => ({ nickname, openid: 'shared', note: long })],
  personas: ['personas', 'name', 'persona-name', name => ({ name, content: name + long })],
  stickers: ['stickers', 'name', 'sticker-name', name => ({ name, emotion: '开心', hash: 'shared', file: join(h.dir, name + '.png') })],
};
try {
  await h.loginOk();
  const [a, b] = await Promise.all(['甲', '乙'].map(name => api('POST', 'bots', { name, enabled: false })));
  assert.notEqual(a.id, b.id);
  browser = await chromium.launch({ executablePath: process.argv[3] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('response', res => { if (res.status() >= 400) errors.push(res.status() + ' ' + res.url()); });
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === h.baseUrl) return route.continue();
    errors.push('外部请求');
    return route.abort();
  });
  await page.context().addCookies([{ name: 'qqbot_console_sid', value: h.cookie.split('=')[1], url: h.baseUrl }]);
  const selected = process.argv.slice(4);
  for (const key of selected.length ? selected : Object.keys(cases)) {
    const [endpoint, field, input, seed] = cases[key];
    const list = bot => api('GET', endpoint + '?bot=' + bot.id);
    const first = key + '甲';
    const second = key + '乙';
    const changed = key + '改';
    for (const [bot, value] of [[a, first], [b, second]]) {
      const body = { botId: bot.id, ...seed(value) };
      if (key === 'stickers') writeFileSync(body.file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
      await api('POST', key === 'knowledge' ? 'kb/ingest' : endpoint, body);
    }
    const [[original], untouched] = await Promise.all([list(a), list(b)]);
    const scope = page.locator('.scope-select select').first();
    const rows = page.locator(key === 'stickers' ? '.sticker-card' : '.data-table tbody tr');
    async function check(bot, expected, absent) {
      await scope.selectOption(bot.id);
      const row = rows.filter({ hasText: expected });
      await row.waitFor();
      assert.equal(await rows.filter({ hasText: absent }).count(), 0);
      assert.ok(await page.locator('.page').evaluate(el => el.scrollWidth <= el.clientWidth + 1), key + ' 390px 溢出');
      return row;
    }
    await page.goto(h.baseUrl + '/#/' + key);
    const row = await check(a, first, second);
    const edit = row.getByRole('button', { name: '编辑', exact: true });
    assert.equal(await edit.count(), 1, key + ' 缺少编辑入口');
    await edit.click();
    const drawer = page.locator('.drawer');
    const name = drawer.locator('#' + input);
    await name.waitFor();
    assert.equal(await name.inputValue(), original[field]);
    await name.fill(changed);
    if (key === 'knowledge') await drawer.locator('#kb-edit-text').fill(changed + long);
    if (key === 'stickers') await drawer.locator('#sticker-emotion').fill('赞');
    await drawer.getByRole('button', { name: /^保存(修改)?$/ }).click();
    await drawer.waitFor({ state: 'hidden' });
    await rows.filter({ hasText: changed }).waitFor();
    await check(b, second, changed);
    await page.reload();
    await check(a, changed, second);
    const [saved, other] = await Promise.all([list(a), list(b)]);
    assert.deepEqual(other, untouched);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].id, original.id);
    assert.equal(saved[0][field], changed);
    if (key === 'stickers') {
      assert.deepEqual(saved[0], { ...original, name: changed, emotion: '赞' });
      const url = '/api/stickers/' + original.id + '/meta?bot=';
      const body = { name: '不应写入', emotion: '' };
      assert.equal((await h.request('PUT', url + b.id, { body })).status, 404);
      for (const patch of [{ file: 'other.png' }, { hash: 'other' }, { name: ' ' }]) {
        assert.equal((await h.request('PUT', url + a.id, { body: { ...body, ...patch } })).status, 400);
      }
      assert.deepEqual(await list(a), saved);
      await page.getByRole('button', { name: '表格', exact: true }).click();
      await page.locator('.data-table').getByRole('button', { name: '编辑' }).click();
      for (const field of ['file', 'hash']) assert.equal(await drawer.locator('#sticker-' + field).isEditable(), false);
      await drawer.locator('#sticker-emotion').fill('');
      await drawer.getByRole('button', { name: '保存', exact: true }).click();
      await drawer.waitFor({ state: 'hidden' });
      assert.deepEqual(await list(a), [{ ...saved[0], emotion: null }]);
      assert.deepEqual(await list(b), untouched);
    }
    if (key === 'knowledge') {
      const doc = await api('GET', endpoint + '/' + original.id + '?bot=' + a.id);
      assert.ok(doc.chunks.some(chunk => chunk.text.includes(changed)));
    }
    assert.deepEqual(errors, []);
    console.log(key + ' OK: list, edit, save, switch, reload, independent readback');
  }
} finally {
  await browser?.close();
  await h.close();
}
