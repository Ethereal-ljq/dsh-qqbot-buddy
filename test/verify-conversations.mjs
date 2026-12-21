// node test/verify-conversations.mjs <playwright/index.mjs> <chromium> [截图目录]
// 浏览器端到端验收：新版「群聊与私聊」工作台、热生效准入、MemberPicker 群友选择器、
// 群友库按群筛选、机器人管理员选择器、精简后的系统安全页，以及 1440 / 390 双宽响应式检查。
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createAccessLog } from '../lib/qq/access-log.js';
import { createConversationsStore } from '../lib/core/conversations/store.js';
import { createMembersStore } from '../lib/core/members/store.js';
import { createHarness } from './console-helpers.js';

const [playwrightPath, executablePath, shots] = process.argv.slice(2);
if (!playwrightPath || !executablePath) {
  throw new Error('用法：node test/verify-conversations.mjs <playwright/index.mjs> <chromium> [截图目录]');
}
if (shots) mkdirSync(shots, { recursive: true });

const { chromium } = await import(pathToFileURL(resolve(playwrightPath)).href);
const accessLog = createAccessLog();
const h = await createHarness({
  webDist: process.env.BUDDY_WEB_DIST || join(import.meta.dirname, '../web/dist'),
  deps: {
    getRuntime: () => ({ accessLog }),
  },
});

const convStore = createConversationsStore({ db: h.db });
const membersStore = createMembersStore({ db: h.db });

const botA = h.config.createBot({ name: '鱼鱼', appId: '1904029298', enabled: true });
const botB = h.config.createBot({ name: '哈吉米', appId: '1905163823', enabled: true });
const drawProfile = h.config.createProfile(botA.id, { name: '画画专属档', data: { reply: { mode: 'mention' } } });

h.config.patchSettings(botA.id, { admin: { enabled: true, openids: ['ADMIN_QIQI'] } });
convStore.saveBotAccess(botA.id, {
  group: { mode: 'allowlist', allow: ['GROUP_MAIN_01', 'GROUP_PLAY_02'] },
  c2c: { mode: 'allowlist', allow: ['ADMIN_QIQI'] },
});
convStore.saveConversation(botA.id, 'group:GROUP_MAIN_01', { name: '摸鱼主力群', enabled: true });
convStore.saveConversation(botA.id, 'group:GROUP_PLAY_02', { name: '游戏开黑群', enabled: true });
convStore.saveBotAccess(botB.id, {
  group: { mode: 'allowlist', allow: ['HAJIMI_GROUP_01'] },
  c2c: { mode: 'allowlist', allow: ['HAJIMI_USER_01'] },
});
convStore.saveConversation(botB.id, 'group:HAJIMI_GROUP_01', { name: '哈吉米小群', enabled: true });

membersStore.upsert({ botId: botA.id, openid: 'ADMIN_QIQI', nickname: '七七', note: '群主本人', peerScope: 'group:GROUP_MAIN_01' });
membersStore.upsert({ botId: botA.id, openid: 'MEMBER_ALAN', nickname: '阿岚', note: '爱画画', peerScope: 'group:GROUP_MAIN_01' });
membersStore.upsert({ botId: botA.id, openid: 'MEMBER_CAT', nickname: '小橘猫', note: '开黑队友', peerScope: 'group:GROUP_PLAY_02' });
accessLog.push({ botId: botA.id, kind: 'group', openid: 'BLOCKED_NEW_99', reason: 'not_in_allowlist', at: Date.now() });

let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push('pageerror: ' + err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push('console: ' + msg.text());
  });

  // 1) 登录控制台
  await h.loginOk();
  await context.addCookies([{ name: 'qqbot_console_sid', value: h.cookie.split('=')[1], url: h.baseUrl }]);
  await page.goto(h.baseUrl + '/#/overview');
  await page.locator('.sidebar').waitFor();

  // 侧栏确认无冗余「权限与角色」入口
  const navText = await page.locator('.sidebar').innerText();
  assert.ok(navText.includes('群聊与私聊'), '侧栏应包含「群聊与私聊」');
  assert.ok(!navText.includes('权限与角色'), '侧栏不应再显示旧版「权限与角色」');

  // 旧链接 #/permissions 自动重定向到 #/conversations
  await page.goto(h.baseUrl + '/#/permissions');
  await page.waitForFunction(() => location.hash.startsWith('#/conversations'));

  // 2) 进入「群聊与私聊」验证列表与热生效准入
  await page.goto(h.baseUrl + '/#/conversations?bot=' + encodeURIComponent(botA.id));
  await page.getByText('摸鱼主力群').waitFor();
  assert.ok((await page.locator('.conv-list').innerText()).includes('游戏开黑群'));
  assert.ok(!(await page.locator('.conv-list').innerText()).includes('哈吉米小群'), '跨机器人群聊应完全隔离');

  // 切换 open 需 OPEN 二次确认
  await page.getByLabel('群聊准入策略').selectOption('open');
  await page.getByText('切换为「全部放行」需要二次确认').waitFor();
  await page.getByRole('button', { name: '取消' }).click();
  assert.equal(await page.getByLabel('群聊准入策略').inputValue(), 'allowlist');

  if (shots) await page.screenshot({ path: join(shots, 'conversations-list.png'), fullPage: true });

  // 3) 切到「最近被拦」一键放行（0 秒热生效）
  await page.getByRole('tab', { name: /最近被拦/ }).click();
  await page.getByText('BLOCKED_NEW_99').first().waitFor();
  await page.locator('.conv-approve-name').fill('新加测试群');
  await page.getByRole('button', { name: '立即放行' }).click();
  await page.getByText('暂无最近拦截记录').waitFor();
  assert.equal(convStore.checkAccess(botA.id, 'group', 'BLOCKED_NEW_99').allowed, true);

  // 切回群聊 tab 确认「新加测试群」已在列表
  await page.getByRole('tab', { name: /群聊/ }).click();
  await page.getByText('新加测试群').waitFor();

  // 4) 进入「摸鱼主力群」详情：修改备注名、配置档、覆写项，并用 MemberPicker 选管理员和拉黑成员
  await page.locator('.conv-row').filter({ hasText: '摸鱼主力群' }).getByRole('button', { name: '管理设置' }).click();
  await page.locator('#conv-name').waitFor();
  await page.locator('#conv-name').fill('摸鱼超级主力群');
  await page.locator('#conv-profile').selectOption(drawProfile.id);
  await page.locator('#ov-avatar-scope').selectOption('group');
  await page.locator('#ov-mem-write').selectOption('admin');
  await page.locator('#ov-shell').selectOption('true');

  // 使用 MemberPicker 选取「阿岚」作为本群管理员（下拉面板 Portal 挂载在 body，不被卡片裁剪）
  const adminPicker = page.getByLabel('本群管理员选择器');
  assert.ok((await adminPicker.innerText()).includes('七七'), '全机管理员应以锁定标签展示');
  await adminPicker.locator('.mp-search').click();
  const mpDropdown = page.locator('.mp-dropdown');
  await mpDropdown.waitFor();
  if (shots) await page.screenshot({ path: join(shots, 'member-picker-open.png') });
  await mpDropdown.getByRole('option', { name: /阿岚/ }).click();
  assert.ok((await adminPicker.locator('.mp-chips').innerText()).includes('阿岚'));

  // 确认统一悬浮保存栏可见
  await page.locator('.fsb-dock').waitFor();
  if (shots) await page.screenshot({ path: join(shots, 'conversation-detail.png') });

  // 顺手打开顶栏机器人下拉框截图核验 NiceSelect
  if (shots) {
    await page.locator('.topbar .scope-select .ns-native').dispatchEvent('mousedown');
    await page.locator('.ns-menu').waitFor();
    await page.screenshot({ path: join(shots, 'topbar-niceselect.png') });
    await page.keyboard.press('Escape');
  }

  // 直接点击悬浮保存栏的「保存设置」（无多步审批仪式）
  await page.locator('.fsb-dock').getByRole('button', { name: '保存设置' }).click();
  await page.getByText('已保存并即时生效').waitFor();

  // 校验 DB 持久化与热生效
  const savedConv = convStore.getConversation(botA.id, 'group:GROUP_MAIN_01');
  assert.equal(savedConv.name, '摸鱼超级主力群');
  assert.deepEqual(savedConv.admins, ['MEMBER_ALAN']);
  assert.equal(savedConv.overrides.avatarScope, 'group');
  assert.equal(savedConv.overrides.memoryWrite, 'admin');
  assert.equal(savedConv.overrides.shellEnabled, true);

  // 5) 群友库按群筛选验证（显示更新后的中文群名「摸鱼超级主力群」）
  await page.goto(h.baseUrl + '/#/members');
  await page.getByLabel('按群聊筛选群友').waitFor();
  await page.getByLabel('按群聊筛选群友').selectOption('group:GROUP_MAIN_01');
  await page.getByText('群内成员：摸鱼超级主力群').waitFor();
  const memberTableText = await page.locator('table').innerText();
  assert.ok(memberTableText.includes('阿岚') && memberTableText.includes('七七'));
  assert.ok(!memberTableText.includes('小橘猫'), '筛选主力群后不应出现游戏开黑群的专属成员');
  if (shots) await page.screenshot({ path: join(shots, 'members-group-filter.png'), fullPage: true });

  // 6) 机器人详情页「管理员」Tab 使用 MemberPicker
  await page.goto(h.baseUrl + '/#/bots?detail=' + encodeURIComponent(botA.id));
  await page.getByRole('tab', { name: '权限与会话' }).click();
  const botAdminPicker = page.getByLabel('机器人管理员选择器');
  await botAdminPicker.waitFor();
  assert.ok((await botAdminPicker.innerText()).includes('七七'));

  // 7) 系统设置「安全与访问」已清理旧全局白名单，展示按机器人概览
  await page.goto(h.baseUrl + '/#/system?tab=security');
  await page.getByText('群聊与私聊访问控制（已按机器人独立管理）').waitFor();
  const sysText = await page.locator('.page').innerText();
  assert.ok(sysText.includes('鱼鱼') && sysText.includes('哈吉米'));
  assert.equal(await page.locator('[id="schema-access.groupAllow"]').count(), 0, '系统设置不应再出现全局群白名单输入框');
  if (shots) await page.screenshot({ path: join(shots, 'system-security-clean.png'), fullPage: true });

  // 8) 移动端 390px 宽度无横向溢出检查
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(h.baseUrl + '/#/conversations?bot=' + encodeURIComponent(botA.id));
  await page.getByText('摸鱼超级主力群').waitFor();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 2, '移动端出现横向溢出: ' + overflow);

  assert.deepEqual(errors, [], '浏览器出现异常日志: ' + errors.join('; '));
  console.log('Conversations E2E OK: list, hot-approve, detail overrides, MemberPicker, group-filtered MembersPage, BotAdmin, clean SystemPage, mobile');
} finally {
  await browser?.close();
  await h.close();
}
