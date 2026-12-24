// node test/verify-web-entry.mjs <RC node_modules> <playwright/index.mjs> [chromium]
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkHost, rcHosts } from './host-versions.mjs';

const modules = resolve(process.argv[2]);
console.log('DSH', checkHost(modules, rcHosts, { cli: true }));
const { chromium } = await import(pathToFileURL(resolve(process.argv[3])));
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'buddy-entry-'));
const home = join(dir, '.dsh');
const profile = join(home, 'profiles/web');
const deps = join(profile, 'node_modules');
const plugin = join(deps, 'dsh-qqbot-buddy');
let child, browser, phase = 'setup';
try {
  mkdirSync(plugin, { recursive: true });
  for (const file of ['package.json', 'cordis.patch.yml', 'lib', 'web/dist']) {
    cpSync(join(root, file), join(plugin, file), { recursive: true });
  }
  symlinkSync(join(modules, '@deepseek-ai'), join(deps, '@deepseek-ai'), 'junction');
  for (const dep of ['@tencent-connect', 'qrcode', 'ws']) {
    symlinkSync(join(root, 'node_modules', dep), join(deps, dep), 'junction');
  }
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  await once(server, 'close');
  const base = 'http://127.0.0.1:' + port;
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-qqbot-buddy'];
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-web', private: true, dsh: { profile: { bundles } } }));
  writeFileSync(join(profile, 'cordis.yml'), '[]\n');
  const fixture = join(profile, 'reload.mjs');
  writeFileSync(fixture, `
    import { getRuntime } from 'dsh-qqbot-buddy';
    import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
    import { existsSync } from 'node:fs';
    import { setTimeout as wait } from 'node:timers/promises';
    export const name = 'entry-fixture';
    export const inject = ['llm'];
    export function apply(ctx) {
      class Local extends LlmAdapter {
        async *stream() {
          yield { type: 'text-delta', index: 0, text: 'fixture' };
          yield { type: 'finish', reason: 'stop' };
        }
      }
      ctx.llm.registerAdapter(['buddy-fixture'], new Local());
      setImmediate(async () => {
        while (!getRuntime()?.host) await wait(50);
        const { config, host } = getRuntime();
        const bot = config.createBot({name: 'BrowserFixture', enabled: false});
        config.patchSettings(bot.id, { web: { grouping: 'bot' } });
        const instance = host.ensureRuntime(bot.id);
        const { agent } = await instance.getOrCreate('group:fixture');
        agent.followup(createUserMessage({content:[{type:'text',text:'Entry fixture'}],source:{kind:'user'}}));
        await instance.whenIdle('group:fixture');
        console.log('BUDDY_SESSION_READY');
        for (let n = 1; n <= 2; n++) {
          while (!existsSync('reload-' + n)) await wait(50);
          const previous = getRuntime();
          await previous.host.ctx.fiber.restart();
          if (previous.db.isOpen || previous === getRuntime()) throw Error('reload');
          console.log('BUDDY_RELOADED_' + n);
        }
      });
    }
  `);
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'session-title-llm', disabled: true },
    { id: 'agent-default-model', config: { provider: 'buddy-fixture', model: 'local' } },
    { id: 'qqbot-buddy', config: { autoStart: false, console: { enabled: true, host: '127.0.0.1', port },
      workspaceRoot: join(dir, 'work'), dataDir: join(dir, 'data') } },
    { insert: [{ id: 'entry-fixture', name: fixture }] },
  ]));
  const env = { HOME: dir, DSH_HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin' };
  child = spawn(process.execPath, [join(modules, '@deepseek-ai/dsh/lib/bin.js'), '--profile', 'web', '--port', '0', '--no-open'],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', buf => { log += buf; });
  async function until(test) {
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null) throw Error('early exit');
      if (test()) return;
      await delay(100);
    }
    throw Error('timeout');
  }
  phase = 'startup';
  const login = () => log.match(/^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/m)?.[1];
  await until(login);
  await until(() => log.includes('BUDDY_SESSION_READY'));
  const origin = new URL(login()).origin;
  const dashboard = origin + '/qqbot-dashboard';
  phase = 'browser';
  browser = await chromium.launch({ executablePath: process.argv[4], env });
  const context = await browser.newContext({ locale: 'en-US' });
  context.setDefaultTimeout(8000);
  await context.route('**/*', route => [origin, base].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort());
  const page = await context.newPage();
  phase = 'cold';
  assert.equal((await page.goto(dashboard)).status(), 401);
  await page.goto(base + '/#/bots');
  const token = readFileSync(join(dir, 'data/console-token.txt'), 'utf8').trim();
  const signIn = async value => {
    const switchBtn = page.locator('.login-switch-link');
    if (await page.locator('#console-password-confirm').isVisible()) {
      await switchBtn.click();
    }
    await page.locator('#console-password').fill(value);
    await page.locator('.login-submit').click();
  };
  phase = 'retry';
  await signIn('invalid-fixture');
  await page.getByText(/不正确/).waitFor();
  await signIn(token);
  const link = page.locator('.dsh-web-btn');
  await link.waitFor();
  assert.equal(new URL(page.url()).hash, '#/bots');
  const href = new URL(await link.getAttribute('href'));
  assert.ok(href.origin === origin && href.search === '' && href.hash === '');
  console.log('cold 401, login retry, hash return and clean URL passed');
  phase = 'host login';
  const [host] = await Promise.all([context.waitForEvent('page'), link.click()]);
  await host.waitForURL(url => url.origin === origin);
  assert.ok(await host.evaluate(() => !window.opener));
  await host.goto(login());
  for (const name of ['Continue', 'Close']) {
    const button = host.getByRole('button', { name, exact: true });
    if (await button.waitFor({ timeout: 2500 }).then(() => true, () => false)) await button.click();
  }
  phase = 'group';
  const group = host.getByText('QQ · BrowserFixture', { exact: true }).first();
  await group.waitFor();
  const session = host.getByText('Entry fixture', { exact: true }).first();
  if (!await session.isVisible()) await group.click();
  await session.click();
  phase = 'menu';
  await host.locator('[data-conversation-header-corner]').locator('..').getByRole('button', { name: /更多|more/i }).click();
  const before = host.url();
  const [tab] = await Promise.all([context.waitForEvent('page'), host.getByText('QQBot 大屏', { exact: true }).click()]);
  await tab.locator('.dsh-web-btn').waitFor();
  assert.ok(host.url() === before && new URL(tab.url()).origin === base && await tab.evaluate(() => !window.opener));
  await tab.close();
  console.log('menu passed');
  for (let n = 1; n <= 2; n++) {
    phase = 'reload ' + n;
    writeFileSync(join(dir, 'reload-' + n), '');
    await until(() => log.includes('BUDDY_RELOADED_' + n));
    const res = await context.request.get(dashboard, { maxRedirects: 0 });
    assert.equal(res.status(), 302);
    assert.ok(res.headers().location === base + '/');
  }
  phase = 'expired';
  const db = new DatabaseSync(join(dir, 'data/buddy.db'));
  assert.ok(db.prepare('UPDATE console_sessions SET expires_at = 1').run().changes > 0);
  db.close();
  await page.reload();
  await page.locator('.login-submit').waitFor();
  await signIn(token);
  await link.waitFor();
  assert.equal(new URL(page.url()).hash, '#/bots');
  await context.clearCookies();
  assert.equal((await host.goto(dashboard)).status(), 401);
  console.log('two reloads, expired console session, re-login and missing host session passed');
} catch (error) {
  // 浏览器错误可能附带登录 URL，不输出调用参数或宿主日志。
  console.error('BUDDY_ENTRY_FAIL', phase, error.name, error.code || '');
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(timer);
  }
  rmSync(dir, { recursive: true, force: true });
}
