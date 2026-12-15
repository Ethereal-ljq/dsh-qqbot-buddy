// node test/verify-dashboard.mjs /path/to/playwright/index.mjs [chromium]
// 只加载工作区构建与固定样例。--turn-only 的事件流走本机临时 SSE 服务。
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { createSseHub } from '../lib/console/sse.js';
import { slotsPayload } from '../lib/core/model-slots.js';
import { schemaPayload } from '../lib/core/config/schema.js';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(pathToFileURL(resolve(process.argv[2])));
const dist = process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist');
const contextOnly = process.argv.includes('--context-only');
const turnOnly = process.argv.includes('--turn-only');
const toolsOnly = process.argv.includes('--tools-only');
const accessOnly = process.argv.includes('--access-only');
const promptOnly = process.argv.includes('--prompt-only');
const budgetOnly = process.argv.includes('--budget-only');
const usageOnly = process.argv.includes('--usage-only');
const rcData = process.argv.includes('--rc-data-only');
const rcPages = process.argv.includes('--rc-pages-only');
const rcSettings = process.argv.includes('--rc-settings-only');
const rcScope = process.argv.includes('--rc-scope-only');
const rcDraft = process.argv.includes('--rc-draft-only');
const rcCreate = process.argv.includes('--rc-create-only');
const rcTarget = process.argv.includes('--rc-target-only');
const tasksOnly = process.argv.includes('--tasks-only');
const runsOnly = process.argv.includes('--runs-only');
const run = { id: 11, botId: 'test0', job: 'daily-report', peer: 'group:fixture', trigger: 'schedule',
  outcome: 'delivery-unknown', reason: '', durationMs: 840, at: Date.parse('2026-12-15T15:31:00Z'),
  summary: { day: '2026-12-15', scheduledAt: Date.parse('2026-12-15T15:30:00Z'), profileId: 'p0', generation: 'reused', delivery: 'unknown' } };
const profiles = [
  { id: 'p0', botId: 'test0', name: '甲组日报', isDefault: true, data: {} },
  { id: 'p1', botId: 'test0', name: '资料组', data: {} },
  { id: 'p2', botId: 'test1', name: '乙组日报', isDefault: true, data: {} },
];
let origin = 'http://127.0.0.1:19999';
const bots = ['星河助手', '小满', '山谷工作室 · 资料助手', '夜航'].map((name, i) => ({
  name, id: 'test' + i, appId: '1000000' + i, enabled: i !== 3, hasSecret: true,
}));
const runtime = {
  online: true,
  bots: Object.fromEntries(bots.map((bot, i) => [bot.id, {
    status: i === 3 ? 'idle' : 'ready',
    connection: {
      state: ['reconnecting', 'connected', 'connected', 'idle'][i],
      reconnects: i === 0 ? 2 : 0, lastCloseCode: i === 0 ? 1006 : null, pingMs: i === 1 ? 42 : null,
    },
  }])),
};
if (rcScope) {
  bots[0].name = 'VeryLongBotName'.repeat(5);
  profiles[0].name = 'VeryLongProfile'.repeat(5);
  profiles[0].data = { daily: { time: '21:45' } };
}
if (contextOnly) bots[0].name += 'VeryLongBotName'.repeat(6);
const context = {
  since: 1000000000000, limit: 100,
  turns: [
    { session: 1, turn: 7, at: 1000000001000, outcome: 'blocked', route: 'unclaimed', hasAssistant: false, delivery: null },
    { ref: 'target', session: 2, turn: 7, at: 1000000002000, outcome: 'completed', route: 'qq', scope: 'group', hasAssistant: true,
      delivery: { kind: 'assistant', receipts: 0, failed: 0, unknown: 1, withoutReceipt: 0, finishedAt: 1000000002100 } },
  ],
  steps: [{ session: 2, turn: 7, step: 1, qqTarget: true, usage: { inputTokens: 1234, outputTokens: 0 } }],
};
const browser = await chromium.launch({ executablePath: process.argv[3] });
const events = new EventEmitter();
let hub, server, stream;
let connections = 0;
try {
  if (turnOnly) {
    context.turns.push({ ...context.turns[0], ref: 'later', session: 3 });
    hub = createSseHub({ events });
    server = createServer((req, res) => {
      if (req.url !== '/api/events') return res.writeHead(404).end();
      connections++;
      stream = res;
      hub.handle(req, res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
  }
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  if (!turnOnly) await page.addInitScript(() => {
    window.EventSource = class {
      constructor() { setTimeout(() => this.onopen(), 10); }
      addEventListener() {}
      close() {}
    };
  });
  let reviews = 0;
  const pending = { id: 31, peer: 'group:' + 'A'.repeat(45), day: '2026-12-15', updatedAt: 11 };
  await page.route('**/*', route => {
    const { origin: source, pathname } = new URL(route.request().url());
    const bot = new URL(route.request().url()).searchParams.get('bot');
    if (rcCreate && source === origin && pathname === '/api/profiles' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      if (body.botId !== 'test0' || body.name !== '新档' || profiles.length !== 3) errors.push('创建参数错误');
      const created = { id: 'p3', ...body, data: {}, isDefault: false };
      profiles.push(created);
      return route.fulfill({ json: created });
    }
    if (runsOnly && source === origin && pathname === '/api/reports/review' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      if (route.request().headers()['x-qqbot-csrf'] !== '1' || bot !== 'test0' || body.id !== pending.id
        || body.peer !== pending.peer || body.day !== pending.day || body.updatedAt !== pending.updatedAt
        || body.decision !== (reviews ? 'received' : 'missing')) errors.push('核对参数错误');
      reviews++;
      pending.updatedAt++;
      if (reviews === 1) return route.fulfill({ status: 409, json: { error: { code: 'report_changed', message: '日报已变化' } } });
      return route.fulfill({ json: { ok: true } });
    }
    if (source !== origin || route.request().method() !== 'GET') {
      errors.push('意外网络请求');
      return route.abort();
    }
    if (pathname.startsWith('/api/')) {
      if ((rcPages || rcTarget) && /^\/api\/(memories|members)\//.test(pathname)) return route.fulfill({ status: 501, json: { error: { message: '未装配' } } });
      if (pathname === '/api/reports/pending') return route.fulfill({ json: {
        botId: bot, items: runsOnly && bot === 'test0' && reviews < 2 ? [pending] : [],
      } });
      if (rcSettings && pathname === '/api/models/slots') return route.fulfill({ json: slotsPayload() });
      if ((tasksOnly || rcPages || rcDraft || rcScope || rcSettings || rcCreate) && pathname === '/api/schema') return route.fulfill({ json: schemaPayload() });
      if (runsOnly && pathname === '/api/logs/jobs') {
        const query = new URL(route.request().url()).searchParams;
        if (query.get('job') !== 'daily-report') errors.push('任务类型筛选丢失');
        return route.fulfill({ json: query.get('bot') === 'test0' ? [run] : [] });
      }
      if ((tasksOnly || runsOnly) && pathname === '/api/reports/plans') {
        const botId = new URL(route.request().url()).searchParams.get('bot');
        return route.fulfill({ json: { botId, botEnabled: true, schedulerRunning: true, timezone: 'Asia/Shanghai',
          hostSchedule: tasksOnly ? { available: botId === 'test0', webUrl: botId === 'test0' ? 'https://example.test/dsh/' : '' } : undefined,
          items: profiles.filter(p => p.botId === botId).map(p => ({
            profileId: p.id, name: p.name, enabled: !!p.isDefault, time: '23:30', minMessages: 20,
            latest: runsOnly && p.id === 'p0' ? { at: run.at, trigger: run.trigger, outcome: run.outcome } : undefined,
            delivery: 'off', template: 'journal', catchUp: true, scopeCount: 0,
            nextAt: p.isDefault ? Date.parse('2026-12-15T15:30:00Z') : null, matches: p.id === 'p2' ? null : 0,
          })),
        } });
      }
      if (turnOnly && pathname === '/api/events') return route.continue();
      if (pathname.endsWith('/diagnostics')) return route.fulfill({ json: {
        context: pathname === '/api/bots/test0/diagnostics' ? context : null,
        sideUsage: budgetOnly ? { limit: 100, groups: [{ source: 'daily-report', samples: 1,
          modelRoute: { provider: 'local', model: 'report' }, totals: { inputTokens: 101 }, coverage: { inputTokens: 1 } }] } : undefined,
      } });
      return route.fulfill({ json: pathname === '/api/state' ? { bots, runtime, profiles: tasksOnly || rcDraft || rcPages || rcScope || rcSettings || rcCreate ? profiles : [] } : {
        authenticated: true, bots: [], items: [], sections: [], values: { debug: false }, access: { open: false },
        workspace: {}, paths: {}, db: {}, console: {}, env: {},
        accessDenied: accessOnly ? [
          { botId: 'test1', kind: 'group', openid: 'fixture-group', reason: 'not in allowlist (fixture-group)', count: 3, at: Date.now() },
          { botId: 'test0', kind: 'c2c', openid: 'fixture-user', reason: 'scope disabled by policy', count: 1, at: Date.now() },
        ] : [{ botId: 'test1', kind: 'group', at: Date.now() }],
      } });
    }
    return route.fulfill({ path: join(dist, pathname === '/' ? 'index.html' : pathname) });
  });
  if (rcTarget) {
    await page.setViewportSize({ width: 390, height: 844 });
    bots[0].name = '同名机器人' + 'VeryLongName'.repeat(5);
    bots[1].name = bots[0].name;
    for (const [path, label] of [
      ['knowledge', '入库文档'], ['memory', '新增记忆'], ['members', '登记群友'],
      ['personas', '新建人格卡'], ['stickers', '登记表情包'],
    ]) {
      await page.goto(origin + '/#/' + path);
      await page.locator('.scope-select select').first().selectOption('test0').catch(() => { throw Error(path + JSON.stringify(errors)); });
      const open = page.getByRole('button', { name: label, exact: true }).first();
      for (const id of ['test0', 'test1']) {
        if (id === 'test1') await page.locator('.scope-select select').first().selectOption(id);
        await open.click();
        const header = page.locator('.drawer-head');
        const text = await header.innerText();
        assert.ok(text.includes(bots[0].name) && text.includes(id), path + ' 缺少目标机器人');
        assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth + 1), path);
        await header.getByRole('button', { name: '关闭' }).click();
      }
    }
    assert.deepEqual(errors, []);
    console.log('RC targets OK: five data drawers, two identical bot names, 390px');
  } else if (rcCreate) {
    const prompts = [];
    page.on('dialog', async d => { prompts.push(d.message()); await d.dismiss(); });
    await page.goto(origin + '/#/profiles');
    const name = page.locator('#profile-name');
    await name.fill('原档未保存');
    await page.getByRole('tab', { name: /新建默认模板/ }).click();
    await page.getByRole('tab', { name: /机器人配置档/ }).click();
    assert.deepEqual(prompts, []);
    await page.getByRole('button', { name: '新建配置档', exact: true }).click();
    await page.locator('#new-profile-name').fill('新档');
    await page.keyboard.press('Escape');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /新建配置档/);
    await page.getByRole('button', { name: '创建', exact: true }).click();
    await page.getByRole('button', { name: '放弃并切换' }).waitFor();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(await name.inputValue(), '原档未保存');
    await page.locator('.master-name').filter({ hasText: '新档' }).click();
    await page.getByRole('button', { name: '放弃并切换' }).click();
    await page.waitForFunction(() => document.querySelector('#profile-name')?.value === '新档');
    assert.deepEqual(errors, []);
    console.log('Dashboard OK: profile creation preserves prior draft until confirmed');
  } else if (rcSettings) {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(origin + '/#/models?tab=vision');
    const mode = page.locator('.mode-card').nth(1);
    await mode.click();
    const decisions = [];
    let accept = false;
    page.on('dialog', async d => {
      decisions.push(d.message());
      if (accept) await d.accept(); else await d.dismiss();
    });
    await page.locator('.topbar .scope-select select').selectOption('test1');
    assert.equal(await mode.getAttribute('aria-checked'), 'true');
    assert.equal(decisions.length, 1);
    assert.ok(await page.locator('.page').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    accept = true;
    await page.evaluate(() => { location.hash = '/system'; });
    const root = page.locator('.sys-path-row input').first();
    await root.fill('workspace-draft');
    accept = false;
    await page.getByRole('button', { name: '退出', exact: true }).click();
    assert.equal(await root.inputValue(), 'workspace-draft');
    assert.equal(decisions.length, 3);
    assert.match(decisions[2], /全局系统设置/);
    assert.deepEqual(errors, []);
    console.log('RC settings OK: model settings, global logout, dark phone');
  } else if (rcScope) {
    await page.setViewportSize({ width: 390, height: 900 });
    const wide = [];
    for (const path of ['models', 'tools', 'profiles?group=daily&section=daily']) {
      await page.goto(origin + '/#/' + path);
      await page.locator('.page-meta').getByText(bots[0].name, { exact: true }).waitFor();
      if (path.startsWith('profiles')) await page.locator('[data-section-id="daily"]').waitFor();
      const extra = await page.locator('.page').evaluate(el => el.scrollWidth - el.clientWidth);
      if (extra > 1) wide.push([path, extra]);
    }
    assert.deepEqual(wide, []);
    const section = page.locator('[data-section-id="daily"]');
    await section.getByText('配置档值', { exact: true }).first().waitFor();
    await section.getByText('内置默认', { exact: true }).first().waitFor();
    await section.locator('[id="schema-daily.time"]').fill('22:30');
    await section.getByText('未保存', { exact: true }).first().waitFor();
    const backDialog = page.waitForEvent('dialog');
    await page.evaluate(() => history.back());
    await (await backDialog).dismiss();
    await page.waitForFunction(() => location.hash.startsWith('#/profiles'));
    assert.equal(await section.locator('[id="schema-daily.time"]').inputValue(), '22:30');
    assert.deepEqual(errors, []);
    console.log('RC scope OK: long names, 390px, profile source, back navigation');
  } else if (rcData) {
    await page.goto(origin + '/#/personas');
    await page.getByRole('button', { name: '新建人格卡' }).first().click();
    const name = page.locator('#persona-name');
    await name.fill('仅属于星河的草稿');
    const decisions = [];
    let accept = false;
    page.on('dialog', async d => {
      decisions.push(d.message());
      if (accept) await d.accept(); else await d.dismiss();
    });
    await page.keyboard.press('Escape');
    assert.equal(await name.count(), 1, '取消关闭应保留抽屉');
    assert.equal(await name.inputValue(), '仅属于星河的草稿');
    const select = page.locator('.scope-select select').first();
    await select.selectOption('test1', { force: true });
    assert.equal(await select.inputValue(), 'test0');
    accept = true;
    await select.selectOption('test1', { force: true });
    await name.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: '新建人格卡' }).first().click();
    assert.equal(await name.inputValue(), '');
    await page.keyboard.press('Escape');
    assert.equal(decisions.length, 3);
    assert.deepEqual(errors, []);
    console.log('RC data OK: drawer escape, change bot, isolated drafts');
  } else if (rcPages) {
    // 已验过的总览、机器人、日志、模板与任务入口不重复跑。
    const overflow = [];
    for (const name of ['profiles','models','tools','knowledge','memory','members','personas','stickers','system']) {
      await page.goto(origin + '/#/' + name);
      await page.locator('.nav-item[aria-current="page"][href="#/' + name + '"]').waitFor({ state: 'attached' });
      await page.locator('.page-title').first().waitFor().catch(() => { throw Error(name + JSON.stringify(errors) + JSON.stringify(overflow)); });
      for (const width of [1440,1024,390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const wide = await page.evaluate(() => {
          const page = document.querySelector('.page');
          return page.scrollWidth - page.clientWidth > 1 || document.documentElement.scrollWidth > innerWidth
            ? [page.clientWidth, page.scrollWidth, ...Array.from(page.querySelectorAll('*'))
              .filter(el => el.getBoundingClientRect().right > page.getBoundingClientRect().right + 2)
              .slice(0, 4).map(el => el.className)] : null;
        });
        if (wide) overflow.push({ name, width, wide });
      }
      assert.equal(await page.locator('.scope-global-pill').count(), name === 'system' ? 1 : 0);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(overflow, []);
    console.log('RC pages OK: 9 remaining pages, three widths, scope and empty data');
  } else if (rcDraft) {
    await page.goto(origin + '/#/profiles');
    const input = page.locator('#profile-name');
    await input.fill('待保存的名称');
    const decisions = [];
    let accept = false;
    page.on('dialog', async d => {
      decisions.push(d.message());
      if (accept) await d.accept(); else await d.dismiss();
    });
    const bot = page.locator('.scope-select select').first();
    await bot.selectOption('test1');
    assert.equal(await bot.inputValue(), 'test0', '取消切换应留在原机器人');
    assert.equal(await input.inputValue(), '待保存的名称');
    await page.locator('.nav-item[href="#/tools"]').click();
    await page.waitForFunction(() => location.hash === '#/profiles', null, {timeout: 1000}).catch(() => { throw Error(JSON.stringify({ url: page.url(), decisions, errors })); });
    assert.equal(await input.inputValue(), '待保存的名称');
    accept = true;
    await bot.selectOption('test1');
    await page.waitForFunction(() => document.querySelector('#profile-name')?.value === '乙组日报');
    await bot.selectOption('test0');
    await page.locator('.nav-item[href="#/tools"]').click();
    await page.getByRole('tab', { name: /技能目录/ }).click();
    await page.getByRole('button', { name: '全部可见' }).click();
    const profile = page.getByLabel('技能策略配置档');
    accept = false;
    await profile.selectOption('p1');
    assert.equal(await profile.inputValue(), 'p0');
    accept = true;
    await profile.selectOption('p1');
    await page.locator('[aria-label="技能可见策略"] .active').filter({ hasText: '仅白名单' }).waitFor();
    assert.equal(await profile.inputValue(), 'p1');
    assert.equal(decisions.length, 5);
    assert.deepEqual(errors, []);
    console.log('RC draft OK: bot, navigation, same-policy profile switch, cancel/discard');
  } else if (runsOnly) {
    await page.goto(origin + '/#/tasks');
    await page.getByText(/最近运行.*定时.*送达待核对/).waitFor();
    await page.setViewportSize({ width: 390, height: 900 });
    await page.getByRole('button', { name: '未收到' }).click();
    await page.getByRole('alertdialog').getByText(/不会自动补发/).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(reviews, 0);
    await page.locator('.scope-select select').selectOption('test1');
    await page.getByText('乙组日报').waitFor();
    assert.equal(await page.getByText(pending.peer).count(), 0);
    await page.locator('.scope-select select').selectOption('test0');
    await page.getByRole('button', { name: '未收到' }).click();
    await page.getByRole('button', { name: '保存核对结果' }).click();
    await page.getByRole('alert').getByText('日报已变化').waitFor();
    await page.getByRole('button', { name: '已收到' }).click();
    await page.getByRole('button', { name: '保存核对结果' }).click();
    await page.getByText(/已确认收到。未发送消息/).waitFor();
    await page.getByRole('button', { name: '已收到' }).waitFor({ state: 'detached' });
    assert.equal(reviews, 2);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('link', { name: '运行记录' }).click();
    await page.getByText('group:fixture', { exact: true }).click();
    const detail = page.getByRole('dialog');
    await detail.getByText(/复用已有报告/).first().waitFor();
    await detail.getByText('p0', { exact: true }).waitFor();
    await detail.getByText(/自动补投已暂停/).waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.scope-select select').selectOption('test1');
    await page.getByText('没有匹配的任务运行记录').waitFor();
    assert.equal(await page.getByText('group:fixture', { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
    console.log('Dashboard runs OK: plan, job query, unknown delivery, detail, bot isolation');
  } else if (tasksOnly) {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(origin + '/#/tasks');
    const plans = page.locator('.daily-plan');
    await plans.first().locator('dd').first().waitFor();
    assert.equal(await plans.count(), 2);
    assert.match(await plans.first().locator('dd').first().textContent(), /^12[月/]15日?\s+23:30$/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    const hostLink = page.getByRole('link', { name: /打开 DSH Web/ });
    assert.equal(await hostLink.getAttribute('href'), 'https://example.test/dsh/');
    assert.equal(await hostLink.getAttribute('rel'), 'noreferrer');
    await page.getByText(/切换机器人不会筛选宿主任务/).waitFor();
    await plans.last().getByText('编辑计划').click();
    await page.locator('[data-section-id="daily"]').waitFor();
    await page.locator('.master-item.active').getByText('资料组').waitFor();
    await page.getByText('查看定时任务与匹配群数').click();
    await page.locator('.scope-select select').selectOption('test1');
    await plans.getByText('乙组日报').waitFor();
    assert.equal(await plans.count(), 1);
    await plans.getByText('未知').waitFor();
    await page.getByText('未检测到宿主调度').waitFor();
    assert.equal(await hostLink.count(), 0);
    await page.getByText('卡片模板', { exact: true }).click();
    await page.getByRole('heading', { name: '群日报', exact: true }).waitFor();
    await page.getByText('返回定时任务').click();
    await plans.getByText('乙组日报').waitFor();
    assert.deepEqual(errors, []);
    console.log('Dashboard plans OK: timezone, mobile, profile binding, bot switch, templates');
  } else if (budgetOnly) {
    const modelRoute = { provider: 'local', model: 'a'.repeat(80) };
    context.usageGroups = [{ source: 'qq', modelRoute, samples: 3, totals: { inputTokens: 7 }, coverage: { inputTokens: 2 } }];
    Object.assign(context.steps[0], { modelRoute, promptChars: { guide: 120, toolIndex: 53 },
      tools: { names: ['qqbot_enable', 'memory_save', 'read', 'glob'], schemaChars: 101,
        levelChars: { L0: 23, L1: 43, L2: 15, L3: 15, punctuation: 5 } } });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(origin + '/#/bots');
    await page.getByRole('button', { name: '详情', exact: true }).first().click();
    await page.getByRole('tab', { name: '上下文' }).click();
    const panel = page.locator('.ctx-inspector');
    for (const label of ['主会话模型用量', '旁路请求用量', '当步声明', 'Buddy 提示分项']) {
      await panel.locator('summary').filter({ hasText: label }).press('Enter');
    }
    await panel.getByText('输入（2/3）').waitFor();
    await panel.getByText('群日报 · local / report').waitFor();
    await panel.getByText('数组标点').waitFor();
    await panel.getByText('43', { exact: true }).waitFor();
    await panel.getByText(/其中按需索引 53 字符/).waitFor();
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.deepEqual(errors, []);
    console.log('Dashboard budget OK: coverage, side usage, level chars, 390px');
  } else if (usageOnly) {
    const base = { ...context.steps[0], tools: { names: ['read'], schemaChars: 50 } };
    const success = year => [{ name: 'read', status: 'ok', successAt: Date.UTC(year, 4, 2) }];
    context.steps = [
      { ...base, turn: 6, calls: success(2021) },
      { ...base, session: 1, calls: success(2022) },
      { ...base, calls: [{ name: 'read', status: 'workspace' }] },
      { ...base, step: 2, calls: success(2023) },
    ];
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(origin + '/#/logs?tab=events');
    await page.locator('.scope-select select').selectOption('test0');
    await page.getByText('查看回合诊断').click();
    const steps = page.locator('.ctx-step');
    await steps.first().getByText('工作区校验未通过').waitFor();
    for (const [i, year] of [2021, 2023].entries()) {
      const details = steps.nth(i).locator('details').filter({ hasText: '当步声明' });
      await details.locator('summary').press('Enter');
      await details.getByText(new RegExp('^' + year + '-')).waitFor();
      assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    assert.equal(await steps.getByText(/^2022-/).count(), 0);
    assert.deepEqual(errors, []);
    console.log('Dashboard usage OK: guard, same session, no future results');
  } else if (promptOnly) {
    const base = context.steps[0];
    context.steps = [
      { ...base, promptChars: { persona: 1234, guide: 12, memory: 0, env: 36 } },
      { ...base, step: 2, promptChars: null },
    ];
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(origin + '/#/logs?tab=events');
    await page.locator('.scope-select select').selectOption('test0');
    await page.getByText('查看回合诊断').click();
    const parts = page.locator('details.ctx-tools');
    await parts.first().locator('summary').press('Enter');
    assert.deepEqual(await parts.first().locator('dd').allTextContents(), ['1,234', '12', '—', '0', '—', '—', '36']);
    await parts.last().locator('summary').click();
    await parts.last().getByText('本步没有可用的提示分项').waitFor();
    assert.ok(await parts.first().evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.goto(origin + '/#/logs?tab=denied');
    await page.getByText('访问拦截诊断', { exact: true }).waitFor();
    await page.goto(origin + '/#/audit');
    await page.waitForURL('**/#/logs?tab=audit');
    await page.goto(origin + '/#/reports');
    await page.getByRole('heading', { name: '群日报', exact: true }).waitFor();
    await page.goto(origin + '/#/settings');
    await page.waitForURL('**/#/profiles');
    assert.deepEqual(errors, []);
    console.log('Dashboard prompt OK: lengths, unknown, empty, legacy links');
  } else if (accessOnly) {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(origin + '/#/logs?tab=diag');
    const scope = page.locator('.scope-select select');
    await scope.selectOption('test1');
    const list = page.locator('.sys-denied-list');
    await list.locator('summary').filter({ hasText: '拦截 3 次' }).press('Enter');
    await list.getByText(/已收到/).waitFor();
    await list.getByText(/来源未列入白名单/).waitFor();
    assert.equal(await list.getByText('未执行', { exact: true }).count(), 2);
    await list.getByText(/全局群聊白名单.*重启「小满」/).waitFor();
    await scope.selectOption('test0');
    await list.locator('summary').filter({ hasText: 'fixture-user' }).click();
    await list.getByText(/仅添加白名单无法解除/).waitFor();
    assert.equal(await list.getByText(/fixture-group/).count(), 0);
    assert.equal(await page.locator('.ctx-inspector').count(), 0);
    assert.deepEqual(errors, []);
    console.log('Dashboard access OK: stages, global scope, policy, bot isolation');
  } else if (toolsOnly) {
    context.turns[1].leaseObservation = { completedInputs: 3, items: [
      { name: 'memory_save', basis: 'success', idleInputs: 2, inputLimit: 2, idleMs: 65000, minuteLimit: 5, candidate: true },
      { name: 'fixture_group', basis: 'observed', idleInputs: 1, inputLimit: 8, idleMs: 1000, minuteLimit: 20, candidate: false },
    ] };
    const base = context.steps[0];
    context.steps = [
      { ...base, tools: { names: ['memory_save', 'qqbot_enable', 'fixture_group', 'fixture_active'], schemaChars: 1200,
          levels: { memory_save: 'L3', qqbot_enable: 'L0', fixture_group: 'L2', fixture_active: 'L1' },
          activation: { memory_save: 'named', qqbot_enable: 'entry', fixture_group: 'group', fixture_active: 'active' } },
        calls: [{ name: 'memory_save', status: 'unavailable' }] },
      { ...base, step: 2, tools: { names: [], schemaChars: 0 }, calls: [] },
      { ...base, step: 3, tools: null, calls: [] },
    ];
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(origin + '/#/bots');
    await page.getByRole('button', { name: '详情', exact: true }).first().click();
    await page.getByRole('tab', { name: '上下文' }).click();
    const panel = page.locator('.ctx-inspector');
    await panel.getByText(/工具租期观察 · 2 项 · 1 项达到阈值/).press('Enter');
    await panel.getByText(/最近成功调用 · 闲置 2 \/ 2 轮 · 1 \/ 5 分钟/).waitFor();
    await panel.getByText(/观察到激活 · 闲置 1 \/ 8 轮/).waitFor();
    await panel.getByText('执行时不可用').waitFor();
    await panel.getByText(/当步声明 4 项 · 工具定义 1,200 字符/).press('Enter');
    await panel.getByText('L0 · qqbot_enable · 激活入口').waitFor();
    await panel.getByText('L3 · memory_save · 点名激活').waitFor();
    await panel.getByText('L2 · fixture_group · 分组激活').waitFor();
    await panel.getByText('L1 · fixture_active · 常驻').waitFor();
    await panel.getByText('本步未声明工具').waitFor();
    await panel.getByText('无当步工具声明快照').waitFor();
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.deepEqual(errors, []);
    console.log('Dashboard step tools OK: declared, unavailable, empty, missing');
  } else if (turnOnly) {
    await page.goto(origin + '/#/logs?tab=events');
    await page.locator('.scope-select select').selectOption('test0');
    await page.getByText('SSE 实时连接', { exact: true }).waitFor();
    await page.getByText(/上次断开代码 1006/).waitFor();
    stream.destroy();
    await page.getByText('事件流已断开', { exact: true }).waitFor();
    runtime.bots.test0.connection = { state: 'connected', pingMs: 73, reconnects: 3 };
    await page.getByText(/心跳 73 ms/).waitFor();
    assert.equal(connections, 2);
    assert.equal(hub.clientCount(), 1);
    events.emit('qq/turn', { botId: 'test0', ref: 'target', result: 'unknown' });
    await page.getByLabel('按事件类型筛选').selectOption('qq/turn');
    await page.getByRole('button', { name: /送达未知/ }).press('Enter');
    const panel = page.locator('.drawer .ctx-inspector');
    await panel.getByText(/会话 2 · 回合 7/).waitFor();
    await panel.getByText('步骤 1').waitFor();
    assert.equal(await panel.locator('select').count(), 0);
    context.turns[1].ref = 'new-instance';
    await panel.getByText('刷新').click();
    await panel.getByText('原回合已过期或不可用').waitFor();
    assert.equal(await panel.locator('.ctx-step').count(), 0);
    assert.deepEqual(errors, []);
    console.log('Dashboard turn OK: SSE reconnect, snapshot, event drilldown, expired reference');
  } else if (contextOnly) {
    await page.goto(origin + '/#/bots');
    await page.getByRole('button', { name: '详情', exact: true }).first().click();
    await page.getByRole('tab', { name: '上下文' }).press('Enter');
    const panel = page.locator('.ctx-inspector');
    await panel.getByText(/送达未知 1/).waitFor();
    assert.deepEqual(await panel.locator('.ctx-metrics dd').allTextContents(), ['1,234', '0', '—', '—', '—', '—']);
    for (const width of [1024, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.locator('.drawer-body').evaluate(el => el.scrollWidth <= el.clientWidth));
      assert.ok(await page.locator('.drawer-head').evaluate(el => el.scrollWidth <= el.clientWidth));
    }
    await panel.locator('select').selectOption({ index: 1 });
    await panel.getByText('没有发送记录').waitFor();
    assert.equal(await panel.locator('.ctx-step').count(), 0);
    await page.keyboard.press('Escape');
    await page.locator('.drawer').waitFor({ state: 'hidden' });
    await page.goto(origin + '/#/logs?tab=events');
    await page.locator('.scope-select select').selectOption('test0');
    await page.getByText('查看回合诊断').click();
    await panel.getByText(/送达未知 1/).waitFor();
    await page.locator('.scope-select select').selectOption('test1');
    await panel.getByText('暂无运行快照').waitFor();
    assert.equal(await panel.locator('.ctx-step').count(), 0);
    assert.deepEqual(errors, []);
    console.log('Dashboard context OK: drawer, long name, keyboard, usage, turn and bot isolation');
  } else {
    await page.goto(origin + '/#/overview');
    await page.getByText(/2 台 QQ 在线/).waitFor();
    assert.equal(await page.locator('.fleet-row').count(), 4);
    await page.getByText('暂无心跳数据').waitFor();
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 920 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, theme);
      }
    }
    await page.getByText('停止', { exact: true }).first().click();
    await page.getByRole('alertdialog', { name: /星河助手/ }).waitFor();
    await page.getByText('取消', { exact: true }).click();
    await page.locator('.valley-task').first().click();
    await page.getByText(/上次断开代码 1006/).waitFor();
    await page.locator('.scope-select select').selectOption('test1');
    await page.getByText(/心跳 42 ms/).waitFor();
    assert.equal(await page.getByText(/上次断开代码 1006/).count(), 0);
    await page.goto(origin + '/#/overview');
    await page.locator('.valley-hero button').click();
    await page.locator('.drawer').first().waitFor();
    assert.deepEqual(errors, []);
    console.log('Dashboard OK: 6 layouts, confirm/cancel, diagnostics, bot switch, create');
  }
} finally {
  hub?.closeAll();
  server?.close();
  await browser.close();
}
