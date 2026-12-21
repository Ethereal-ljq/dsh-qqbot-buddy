// node test/verify-preferences.mjs /path/to/playwright/index.mjs /path/to/chromium
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness } from './console-helpers.js';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const h = await createHarness({
  webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist'),
  deps: {
    rootCtx: {
      modelController: { catalog: () => ({ default: { provider: 'local', model: 'valley' },
        groups: ['local', 'backup'].map(id => ({ id, name: id, models: [{ id: 'valley', name: '山谷对话',
          reasoning: { efforts: id === 'local' ? [{ id: 'low', name: '低' }, { id: 'high', name: '高' }]
            : [{ id: 'off', name: '关闭' }, { id: 'turbo', name: '增强' }], defaultEffort: id === 'local' ? 'low' : 'off' },
        }, { id: 'plain', name: '普通模型' }] })) }) },
      agentPresets: { list: () => [{ id: 'writer', name: '写作助手' }] },
    },
    getHost: () => ({ runtimeOf: () => ({ sessions: new Map([['group:fixture', { agent: {
      model: { current: () => ({ provider: 'backup', model: 'valley', reasoningEffort: 'turbo' }) },
      session: { requestHeader: () => ({ config: { provider: 'local', model: 'valley', reasoningEffort: 'low' } }) },
    } }]]) }) }),
    toolsDiscover: { list: () => ['read', 'write', 'bash', 'qqbot_enable', 'qqbot_send_file', 'qqbot_describe_image']
      .map(name => ({ name, source: name.startsWith('qqbot') ? 'qqbot' : 'host' })) },
  },
});
let browser;
try {
  const bot = h.config.createBot({ name: '小满', enabled: false });
  const profile = h.config.createProfile(bot.id, { name: '晚间共读', data: { model: { preset: 'removed', reasoningEffort: 'old' } } });
  const other = h.config.createProfile(bot.id, { name: '午间闲聊', data: { model: { model: 'other' } } });
  h.config.upsertBinding(bot.id, 'qq:group:fixture', profile.id, 0);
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
      if (name === 'models') {
        await page.getByRole('button', { name: /配置任务模型/ }).click();
        await page.getByRole('heading', { name: '任务模型' }).waitFor();
        const pos = await page.locator('.model-uses').boundingBox();
        assert.ok(pos.y >= 0 && pos.y < 450, '任务模型应滚动到可见区域');
      }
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
  const initialEffort = page.locator('[id="schema-model.reasoningEffort"]');
  await initialEffort.locator('option[value="old"]').waitFor({ state: 'attached' });
  assert.equal(await initialEffort.inputValue(), 'old');
  assert.equal(await page.locator('[id="schema-model.preset"]').inputValue(), 'removed');
  await page.locator('[id="schema-model.provider"]').selectOption('local');
  assert.equal(await initialEffort.inputValue(), '');
  await page.locator('[id="schema-model.model"]').selectOption('valley');
  await page.locator('.model-uses').getByText('local / valley').waitFor();
  await page.getByRole('button', { name: '保存 3 项' }).click();
  await page.locator('.save-bar').waitFor({ state: 'hidden' });
  await page.getByLabel('关闭通知').first().click();
  assert.equal(h.config.getProfile(profile.id).data.model.model, 'valley');
  assert.deepEqual(h.config.getProfile(other.id).data, other.data, '保存模型不能改写其他配置档');
  const task = key => page.locator('#task-model-' + key);
  const choose = async (key, provider) => task(key).selectOption(JSON.stringify([provider, provider ? 'valley' : '']));
  const saveTasks = async () => {
    await page.locator('.save-bar .btn-primary').click();
    await page.locator('.save-bar').waitFor({ state: 'hidden' });
    await page.getByLabel('关闭通知').first().click();
  };
  const field = key => page.locator('[id="schema-' + key + '"]');
  const strength = field('model.reasoningEffort');
  const ids = el => el.locator('option').evaluateAll(nodes => nodes.map(node => node.value));
  assert.deepEqual(await ids(strength), ['', 'low', 'high']);
  await strength.selectOption('high');
  await field('model.preset').selectOption('writer');
  await choose('daily', 'backup');
  await choose('relation', 'local');
  await choose('imageRevision', 'local');
  await choose('memory', 'backup');
  assert.deepEqual(await ids(task('daily-effort')), ['', 'off', 'turbo']);
  await task('daily-effort').selectOption('turbo');
  await task('memory-effort').selectOption('off');
  await task('relation-effort').selectOption('low');
  await task('imageRevision-effort').selectOption('high');
  await saveTasks();
  const saved = h.config.getProfile(profile.id).data;
  const local = { provider: 'local', model: 'valley', reasoningEffort: 'low' };
  const backup = { ...local, provider: 'backup', reasoningEffort: 'turbo' };
  assert.deepEqual(saved.taskModels, { daily: backup, relation: local, imageRevision: { ...local, reasoningEffort: 'high' } });
  assert.equal(saved.model.reasoningEffort, 'high');
  assert.equal(saved.model.preset, 'writer');
  assert.equal(saved.memory.extractReasoningEffort, 'off');
  assert.equal(saved.memory.extractProvider, 'backup');
  assert.equal(saved.memory.extractModel, 'valley');
  assert.equal(saved.model.provider, 'local');
  assert.deepEqual(h.config.getProfile(other.id).data, other.data);
  await page.reload();
  await page.locator('.models-profile select').selectOption(profile.id);
  assert.equal(await task('daily').inputValue(), JSON.stringify(['backup', 'valley']));
  assert.equal(await task('daily-effort').inputValue(), 'turbo');
  await page.locator('.session-models summary').click();
  await page.locator('.session-models-row').getByText(/下次请求.*backup.*增强/).waitFor();
  await page.locator('.session-models-row').getByText(/最近请求.*local.*低/).waitFor();
  if (process.env.BUDDY_SHOTS) await page.locator('.settings-content .panel').first().screenshot({
    path: join(process.env.BUDDY_SHOTS, 'chat-models.png'), animations: 'disabled',
  });
  await page.locator('.session-models summary').click();
  await field('model.model').selectOption('plain');
  assert.equal(await strength.inputValue(), '');
  assert.ok(await strength.isDisabled());
  assert.equal(await task('daily-effort').inputValue(), 'turbo');
  await choose('relation', 'backup');
  assert.equal(await task('relation-effort').inputValue(), '');
  await page.getByRole('button', { name: '放弃修改' }).click();
  assert.equal(await task('relation').inputValue(), JSON.stringify(['local', 'valley']));
  assert.equal(await strength.inputValue(), 'high');
  await choose('daily', '');
  assert.equal(await task('daily-effort').inputValue(), '');
  await saveTasks();
  assert.deepEqual(h.config.getProfile(profile.id).data.taskModels,
    { daily: { provider: '', model: '', reasoningEffort: '' }, relation: local, imageRevision: { ...local, reasoningEffort: 'high' } });
  await task('daily').scrollIntoViewIfNeeded();
  await check('models');
  if (process.env.BUDDY_SHOTS) await page.locator('.model-uses').screenshot({
    path: join(process.env.BUDDY_SHOTS, 'tasks-mobile.png'), animations: 'disabled',
  });
  await tab('图片理解');
  assert.equal(await page.locator('[id="schema-vision.mode"]').count(), 0);
  await field('vision.provider').selectOption('backup');
  await field('vision.model').selectOption('valley');
  await field('vision.reasoningEffort').selectOption('off');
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
  assert.equal(await page.getByLabel('策略模式').inputValue(), 'allow');
  await page.getByLabel('策略模式').selectOption('deny');
  assert.equal(await page.getByLabel('策略模式').inputValue(), 'deny');
  await page.getByRole('button', { name: '放弃', exact: true }).click();
  assert.equal(await page.getByLabel('策略模式').inputValue(), 'allow');
  const wsReadCap = page.getByLabel('能力开关 工作区只读');
  await wsReadCap.press('Space');
  await page.getByLabel('工作区路径范围').waitFor();
  assert.equal(await page.getByLabel('工作区路径范围').inputValue(), 'session');
  await page.getByLabel('工作区路径范围').selectOption('paths');
  await page.getByRole('button', { name: '放弃', exact: true }).click();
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
  assert.equal(await page.getByLabel('技能可见策略').inputValue(), 'all');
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
  await page.locator('[id="schema-access.groupMode"]').selectOption('open');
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
