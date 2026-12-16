/**
 * commands-admin 单测：COMMAND_CATALOG / adminStatus / /id / /help / 管理员门控 /
 * 未知命令放行 / 设置读取失败降级 / adaptive 清理只对真正执行的命令。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../lib/core/db.js';
import { createConfigStore } from '../lib/core/config/store.js';
import { createSettingsView } from '../lib/qq/settings.js';
import {
  COMMAND_CATALOG,
  INVALID_DAY,
  adminStatus,
  createCommandMiddleware,
  handleCommand,
  parseDailyDay,
} from '../lib/qq/commands.js';

// /heal 会重新挂载会话工具（有副作用），与管理命令同属 adminOnly
const ADMIN_ONLY = ['daily', 'heal', 'new', 'reset', 'clear', 'resume', 'stop'];
const DEFAULT_STATS = { received: 0, triggered: 0, skipped: 0, replies: 0, lastReplyAt: 0, lastTriggerReason: '' };

function makeSettings(values) {
  return { get() { return JSON.parse(JSON.stringify(values || {})); } };
}
function throwingSettings() {
  return { get() { throw new Error('settings boom'); } };
}
function makeLogger() {
  const entries = [];
  const push = (level) => (...args) => entries.push([level, args]);
  return { entries, info: push('info'), warn: push('warn'), error: push('error'), debug: push('debug') };
}
function makeBot() {
  const sent = [];
  return {
    sent,
    async sendMarkdown(target, text) {
      sent.push({ target, text });
      return { id: 'sent-' + sent.length };
    },
  };
}
function makeManager() {
  const calls = { reset: 0, resume: 0, record: 0 };
  return {
    calls,
    async reset() { calls.reset += 1; return { ok: true, resumable: 0 }; },
    async resumePrevious() { calls.resume += 1; return { ok: false }; },
    getSessionRecord() { calls.record += 1; return undefined; },
  };
}
function makeContext(text, messageOverrides = {}) {
  const message = Object.assign({
    kind: 'group',
    groupOpenid: 'g1',
    senderId: 'u1',
    senderName: '小明',
    content: text,
    attachments: [],
    messageId: 'm1',
  }, messageOverrides);
  return {
    message,
    replyTarget: { scope: 'group', targetId: 'g1', msgId: 'm1' },
    state: {},
    receivedAt: Date.now(),
    stopped: '',
    stop(reason) { this.stopped = reason; },
  };
}

async function runCommand({ settings, text, manager, bot, logger, adaptive, messageOverrides, getVisibility, daily } = {}) {
  const usedBot = bot || makeBot();
  const usedManager = manager || makeManager();
  const usedLogger = logger || makeLogger();
  const mw = createCommandMiddleware({
    settings: settings || makeSettings({}),
    manager: usedManager,
    logger: usedLogger,
    stats: DEFAULT_STATS,
    getBot: () => usedBot,
    adaptive,
    getVisibility,
    daily,
  });
  const ctx = makeContext(text, messageOverrides);
  let nexted = false;
  await mw(ctx, async () => { nexted = true; });
  return { ctx, nexted, bot: usedBot, manager: usedManager, logger: usedLogger };
}

// ── 命令目录 ─────────────────────────────────────────────
test('COMMAND_CATALOG：包含 14 条命令，字段完整，adminOnly 与 DESIGN 一致', () => {
  assert.ok(Array.isArray(COMMAND_CATALOG));
  assert.deepEqual(COMMAND_CATALOG.map((item) => item.name),
    ['help', 'ping', 'status', 'model', 'id', 'tools', 'skills', 'daily', 'heal', 'new', 'reset', 'clear', 'resume', 'stop']);
  for (const item of COMMAND_CATALOG) {
    assert.equal(typeof item.name, 'string');
    // usage 允许带参数（如 /daily [YYYY-MM-DD|昨天|前天]），至少要以命令名开头
    assert.ok(item.usage.startsWith('/' + item.name), 'usage 要以命令名开头: ' + item.usage);
    assert.equal(typeof item.description, 'string');
    assert.ok(item.description.length > 0);
    assert.equal(typeof item.adminOnly, 'boolean');
    assert.ok(Object.isFrozen(item), 'catalog 条目应冻结');
  }
  assert.deepEqual(
    COMMAND_CATALOG.filter((item) => item.adminOnly).map((item) => item.name),
    ADMIN_ONLY,
  );
  assert.ok(Object.isFrozen(COMMAND_CATALOG));
});

// ── adminStatus 矩阵 ─────────────────────────────────────
test('adminStatus：enabled/configured/enforced/isAdmin/allowed 矩阵', () => {
  const enforcedCfg = { admin: { enabled: true, openids: ['u-admin'], names: ['管理员'] } };

  let s = adminStatus(enforcedCfg, 'u-admin', '路人');
  assert.equal(s.enabled, true);
  assert.equal(s.configured, true);
  assert.equal(s.enforced, true);
  assert.equal(s.isAdmin, true);
  assert.equal(s.matchedBy, 'openid');
  assert.equal(s.allowed, true);

  s = adminStatus(enforcedCfg, 'u-x', '管理员');
  // v0.11：昵称不再参与判定（任何人改群昵称即可冒充管理员，且跨群昵称不同）
  assert.equal(s.isAdmin, false);
  assert.equal(s.matchedBy, '');
  assert.equal(s.allowed, false);

  s = adminStatus(enforcedCfg, 'u-x', '路人');
  assert.equal(s.isAdmin, false);
  assert.equal(s.matchedBy, '');
  assert.equal(s.allowed, false);

  // enabled=true 且名单为空时仍强制门控
  s = adminStatus({ admin: { enabled: true, openids: [], names: [] } }, 'u1', '小明');
  assert.equal(s.enforced, true);
  assert.equal(s.allowed, false);

  // enabled=false 但命中名单 -> 不强制，且 isAdmin 仍为 true（/id 展示）
  s = adminStatus({ admin: { enabled: false, openids: ['u1'], names: [] } }, 'u1', '小明');
  assert.equal(s.enabled, false);
  assert.equal(s.enforced, false);
  assert.equal(s.isAdmin, true);
  assert.equal(s.allowed, true);

  // 缺省 / 空
  s = adminStatus(undefined, 'u1', '小明');
  assert.equal(s.enabled, true);
  assert.equal(s.enforced, true);
  assert.equal(s.allowed, false);

  // 也接受直接传 settings.admin 对象
  s = adminStatus({ enabled: true, openids: ['u1'], names: [] }, 'u1', '');
  assert.equal(s.enforced, true);
  assert.equal(s.isAdmin, true);

  // 首尾空白 trim 后匹配
  s = adminStatus(enforcedCfg, '  u-admin  ', '  管理员  ');
  assert.equal(s.isAdmin, true);
});

// ── /id 公开展示 ────────────────────────────────────────
test('/id：展示昵称/openid，并按门控状态显示管理员身份', async () => {
  // 门控未启用
  let result = await runCommand({ settings: makeSettings({ admin: { enabled: false } }), text: '/id' });
  assert.equal(result.ctx.stopped, 'command:id');
  let text = result.bot.sent[0].text;
  assert.ok(text.includes('小明'), '应展示昵称: ' + text);
  assert.ok(text.includes('u1'), '应展示 openid');
  assert.ok(text.includes('门控未启用'), '未启用时应说明');

  // 门控启用 + 管理员
  const adminSettings = makeSettings({ admin: { enabled: true, openids: ['u1'], names: [] } });
  result = await runCommand({ settings: adminSettings, text: '/id' });
  text = result.bot.sent[0].text;
  assert.ok(text.includes('管理员：是'), '管理员应显示是: ' + text);
  assert.ok(text.includes('可执行管理员命令'), '应列出管理员命令');

  // 门控启用 + 非管理员
  result = await runCommand({ settings: adminSettings, text: '/id', messageOverrides: { senderId: 'u2', senderName: '路人' } });
  text = result.bot.sent[0].text;
  assert.ok(text.includes('管理员：否'));
  assert.ok(text.includes('u2'));
  assert.match(text, /机器人 → 详情 → 管理员命令门控/);

  // 门控开启但名单为空
  result = await runCommand({ settings: makeSettings({ admin: { enabled: true, openids: [], names: ['小明'] } }), text: '/id' });
  text = result.bot.sent[0].text;
  assert.match(text, /尚未配置管理员，当前已拦截所有管理员命令/);
  assert.match(text, /openid：u1/);
  assert.match(text, /机器人 → 详情 → 管理员命令门控/);
  assert.doesNotMatch(text, /昵称名单/);
});

// ── /tools /skills：查看当前加载的工具与技能 ─────────────
test('/tools：markdown 清单区分已开启/未开启，按插件/宿主分组', async () => {
  const getVisibility = async () => ({
    source: 'agent',
    tools: ['qqbot_send_file', 'memory_search', 'read', 'web_search'],
    disabledTools: [
      { name: 'bash', reason: '能力「shell」未开启' },
      { name: 'write', reason: '不在白名单' },
    ],
    skills: [],
    disabledSkills: [],
  });
  const result = await runCommand({ text: '/tools', getVisibility });
  assert.equal(result.nexted, false, '命令应短路');
  const text = result.bot.sent[0].text;
  assert.ok(text.includes('🔧 **工具清单**'), text);
  assert.ok(text.includes('共 6 个 · 已开启 **4** · 未开启 **2**'), text);
  assert.ok(text.includes('**✅ 已开启（4）**'), text);
  assert.ok(text.includes('QQ 插件工具（2）：qqbot_send_file、memory_search'), text);
  assert.ok(text.includes('宿主工具（2）：read、web_search'), text);
  assert.ok(text.includes('**⛔ 未开启（2）**'), text);
  assert.ok(text.includes('- **bash** — 能力「shell」未开启'), text);
  assert.ok(text.includes('- **write** — 不在白名单'), text);
  assert.ok(text.includes('live 视图'), text);
});

test('/skills：markdown 清单区分已开启/未开启并标注仅手动技能', async () => {
  const getVisibility = async () => ({
    source: 'agent',
    tools: [],
    skills: [
      { name: 'bili-get', description: 'B 站视频信息/下载/字幕', modelInvocable: true },
      { name: 'summary-card', description: '把总结渲染成图片卡片', modelInvocable: true },
    ],
    disabledTools: [],
    disabledSkills: [
      { name: 'browser-automation', description: '浏览器自动化', modelInvocable: true, reason: '不在技能白名单' },
      { name: 'docx', description: 'Word 文档', modelInvocable: false, reason: '不在技能白名单' },
    ],
  });
  let result = await runCommand({ text: '/skills', getVisibility });
  let text = result.bot.sent[0].text;
  assert.ok(text.includes('🧠 **技能清单**'), text);
  assert.ok(text.includes('共 4 个 · 已开启 **2** · 未开启 **2**'), text);
  assert.ok(text.includes('**✅ 已开启（2）**'), text);
  assert.ok(text.includes('- **bili-get**：B 站视频信息/下载/字幕'), text);
  assert.ok(text.includes('**⛔ 未开启（2）**'), text);
  assert.ok(text.includes('- **browser-automation** — 不在技能白名单'), text);
  assert.ok(text.includes('- **docx**（仅手动可用） — 不在技能白名单'), text);

  result = await runCommand({ text: '/skills' });
  text = result.bot.sent[0].text;
  assert.ok(text.includes('当前没有可用的技能'), text);
});

// ── /help 由目录生成并标注管理员命令 ────────────────────
test('/help：逐条来自 COMMAND_CATALOG，管理员命令带（管理员）标注与门控说明', async () => {
  const enforced = makeSettings({ admin: { enabled: true, openids: ['u-admin'], names: [] } });
  let result = await runCommand({ settings: enforced, text: '/help' });
  let text = result.bot.sent[0].text;
  for (const item of COMMAND_CATALOG) {
    const line = item.usage + '：' + item.description + (item.adminOnly ? '（管理员）' : '');
    assert.ok(text.includes(line), 'help 应包含目录行: ' + line + '\n实际: ' + text);
  }
  assert.ok(text.includes('管理员门控已启用'), '启用时应说明门控状态');

  // 未启用门控
  result = await runCommand({ settings: makeSettings({ admin: { enabled: false } }), text: '/help' });
  text = result.bot.sent[0].text;
  assert.ok(text.includes('管理员门控未启用'));
  assert.ok(text.includes('/id：'), '/help 应包含 /id');
});

// ── 管理员门控：拒绝时清晰提示、命令不执行 ─────────────
test('管理员门控：enabled+名单非空时非管理员被拒，且不执行状态变更命令', async () => {
  const settings = makeSettings({ admin: { enabled: true, openids: ['u-admin'], names: [] } });
  const manager = makeManager();
  const bot = makeBot();
  const result = await runCommand({
    settings,
    text: '/new',
    manager,
    bot,
    messageOverrides: { senderId: 'u2', senderName: '路人' },
  });
  assert.equal(result.nexted, false, '命令应短路');
  assert.equal(result.ctx.stopped, 'command:new');
  assert.equal(manager.calls.reset, 0, '非管理员不应真正执行 /new');
  const text = bot.sent[0].text;
  assert.ok(text.includes('仅管理员'), '应明确提示仅管理员: ' + text);
  assert.ok(text.includes('u2'), '应给出自己的 openid');
  assert.match(text, /机器人 → 详情 → 管理员命令门控/);
  assert.ok(text.includes('/id'), '应引导用 /id 查看 openid');
});

test('切换会话失败不报成功，未提供恢复栈时不承诺 /resume 可回退', async () => {
  const settings = makeSettings({ admin: { enabled: true, openids: ['u1'], names: [] } });
  const manager = makeManager();
  manager.reset = async () => ({ ok: false });
  const failed = await runCommand({ settings, text: '/new', manager });
  assert.match(failed.bot.sent[0].text, /未能开启/);
  const resumed = await runCommand({ settings, text: '/resume', manager });
  assert.doesNotMatch(resumed.bot.sent[0].text, /进入可恢复列表/);
});

test('管理员门控：管理员可执行；公开命令非管理员可用', async () => {
  const settings = makeSettings({ admin: { enabled: true, openids: ['u-admin'], names: [] } });
  let manager = makeManager();
  let result = await runCommand({
    settings,
    text: '/new',
    manager,
    messageOverrides: { senderId: 'u-admin', senderName: '管理员' },
  });
  assert.equal(manager.calls.reset, 1, '管理员执行 /new 应成功');
  assert.ok(result.bot.sent[0].text.includes('新会话'));

  // 公开命令非管理员可用
  manager = makeManager();
  result = await runCommand({
    settings,
    text: '/status',
    manager,
    messageOverrides: { senderId: 'u2', senderName: '路人' },
  });
  assert.ok(result.bot.sent[0].text.includes('QQ 机器人状态'));
  assert.equal(manager.calls.reset, 0);

  // 只有昵称命中时仍拒绝
  manager = makeManager();
  result = await runCommand({
    settings: makeSettings({ admin: { enabled: true, openids: [], names: ['管理员甲'] } }),
    text: '/stop',
    manager,
    messageOverrides: { senderId: 'u9', senderName: '管理员甲' },
  });
  assert.equal(manager.calls.record, 0, '昵称命中不能执行 /stop');
});

test('管理员门控：缺失、空名单、非法开关和读取失败均拒绝', async () => {
  const cases = [
    { name: 'enabled=true 但名单为空', settings: makeSettings({ admin: { enabled: true, openids: [], names: [] } }) },
    { name: '缺少 admin 配置', settings: makeSettings({ enabled: false }) },
    { name: '缺少 enabled', settings: makeSettings({ admin: { openids: ['u2'] } }) },
    { name: 'enabled 是字符串', settings: makeSettings({ admin: { enabled: 'false', openids: ['u2'] } }) },
    { name: 'settings.get 抛错', settings: throwingSettings() },
    { name: '协议设置读取失败', settings: createSettingsView({ botRuntime: { settingsFor() { throw new Error('db down'); } } }) },
  ];
  for (const item of cases) {
    const manager = makeManager();
    const result = await runCommand({
      settings: item.settings,
      text: '/new',
      manager,
      messageOverrides: { senderId: 'u2', senderName: '路人' },
    });
    assert.equal(manager.calls.reset, 0, item.name);
    assert.match(result.bot.sent[0].text, /尚未配置管理员，当前已拦截所有管理员命令/, item.name);
    assert.match(result.bot.sent[0].text, /你的 openid：u2/, item.name);
    assert.match(result.bot.sent[0].text, /机器人 → 详情 → 管理员命令门控/, item.name);
  }
});

test('管理员门控：仅显式设置 enabled=false 时放行未列入名单的用户', async () => {
  const settings = makeSettings({ admin: { enabled: false, openids: ['u-admin'] } });
  const result = await runCommand({ settings, text: '/new' });
  assert.equal(result.manager.calls.reset, 1);
  assert.match(result.bot.sent[0].text, /新会话/);
});

test('/model 只读当前群的实时选择，不回显其他配置或接受写入', async () => {
  const manager = makeManager();
  manager.getSessionRecord = (scope, peerId) => {
    assert.deepEqual([scope, peerId], ['group', 'g1']);
    return { agent: { model: { current: () => ({ provider: 'local', model: 'chat', endpoint: 'private' }) } } };
  };
  const result = await runCommand({ text: '<@!123> /model', manager });
  assert.deepEqual(result.bot.sent.map(r => r.text), ['当前会话模型\n供应商：local\n模型 ID：chat']);
  assert.equal(result.nexted, false);
  const write = await runCommand({ text: '/model other', manager });
  assert.match(write.bot.sent[0].text, /不支持切换/);
  manager.getSessionRecord = () => ({ agent: { model: { current: () => undefined } } });
  manager.configuredModel = () => ({ provider: 'default', model: 'fallback' });
  assert.match((await runCommand({ text: '/model', manager })).bot.sent[0].text, /未选择/);
});

test('默认门控拦截管理员命令时，七个公开命令仍可用', async () => {
  for (const cmd of ['/help', '/ping', '/status', '/model', '/id', '/tools', '/skills']) {
    const result = await runCommand({ text: cmd });
    assert.equal(result.ctx.stopped, 'command:' + cmd.slice(1));
    assert.ok(result.bot.sent[0].text);
    assert.doesNotMatch(result.bot.sent[0].text, /^⛔/);
    assert.equal(result.manager.calls.reset, 0);
  }
});

test('切换和绑定 Profile 不改变 Bot 管理员命令权限', async () => {
  const db = openDb(':memory:');
  try {
    const store = createConfigStore({ db });
    const bot = store.createBot({ name: 'A', cwd: '/tmp' });
    store.patchSettings(bot.id, { admin: { enabled: true, openids: ['u-admin'] } });
    const profile = store.createProfile(bot.id, {
      data: { reply: { mode: 'mention' }, admin: { enabled: false, openids: ['u1'] } },
    });
    const settings = createSettingsView({
      botRuntime: { settingsFor: (peer) => store.getEffectiveSettings(bot.id, peer) },
    });
    for (const switchProfile of [
      () => {},
      () => store.upsertBinding(bot.id, 'qq:group:g1', profile.id),
      () => store.activateProfile(profile.id),
    ]) {
      switchProfile();
      const allowed = await runCommand({ settings, text: '/new', messageOverrides: { senderId: 'u-admin' } });
      const denied = await runCommand({ settings, text: '/new' });
      assert.equal(allowed.manager.calls.reset, 1);
      assert.equal(denied.manager.calls.reset, 0);
    }
  } finally {
    db.close();
  }
});

test('canonical：/reset /clear /resume 同为管理员命令，非管理员全部被拒', async () => {
  const settings = makeSettings({ admin: { enabled: true, openids: ['u-admin'], names: [] } });
  for (const cmd of ['/reset', '/clear', '/resume']) {
    const manager = makeManager();
    const result = await runCommand({
      settings,
      text: cmd,
      manager,
      messageOverrides: { senderId: 'u2', senderName: '路人' },
    });
    assert.equal(manager.calls.reset, 0, cmd + ' 不应执行');
    assert.equal(manager.calls.resume, 0, cmd + ' 不应执行 resume');
    assert.ok(result.bot.sent[0].text.includes('仅管理员'), cmd + ' 应被拒绝');
    assert.equal(result.ctx.stopped, 'command:' + cmd.slice(1));
  }
});

// ── 未知命令放行 / adaptive 清理 ────────────────────────
test('未知 /xxx 不拦截（按普通消息继续走频率策略）', async () => {
  const settings = makeSettings({ admin: { enabled: true, openids: ['u-admin'], names: [] } });
  const result = await runCommand({
    settings,
    text: '/not-a-command',
    messageOverrides: { senderId: 'u2', senderName: '路人' },
  });
  assert.equal(result.nexted, true, '未知命令应放行');
  assert.equal(result.ctx.stopped, '', '未知命令不应 stop');
  assert.equal(result.bot.sent.length, 0);
});

test('adaptive 清理：只有真正执行的命令才清缓冲，被拒的管理员命令不清', async () => {
  const settings = makeSettings({ admin: { enabled: true, openids: ['u-admin'], names: [] } });
  const calls = [];
  const adaptive = { noteForcedTrigger(peerKey) { calls.push(peerKey); } };

  // 被拒绝：不清缓冲
  await runCommand({
    settings,
    text: '/new',
    adaptive,
    messageOverrides: { senderId: 'u2', senderName: '路人' },
  });
  assert.equal(calls.length, 0, '被拒命令不应清 adaptive 缓冲');

  // 执行成功：清缓冲
  await runCommand({
    settings,
    text: '/status',
    adaptive,
    messageOverrides: { senderId: 'u2', senderName: '路人' },
  });
  assert.deepEqual(calls, ['group:g1'], '执行的命令应清该群缓冲');
});

// ── handleCommand 直接调用（settings.get 抛错也不崩） ──
test('handleCommand：/help 与 /id 在设置读取失败时显示门控拦截', async () => {
  const ctx = makeContext('/help');
  const manager = makeManager();
  const helpText = await handleCommand({
    name: 'help',
    ctx,
    scope: 'group',
    peerId: 'g1',
    settings: throwingSettings(),
    manager,
    stats: DEFAULT_STATS,
  });
  assert.match(helpText, /尚未配置管理员，当前已拦截所有管理员命令/);
  const idText = await handleCommand({
    name: 'id',
    ctx,
    scope: 'group',
    peerId: 'g1',
    settings: throwingSettings(),
    manager,
    stats: DEFAULT_STATS,
  });
  assert.match(idText, /尚未配置管理员，当前已拦截所有管理员命令/);
  assert.ok(idText.includes('u1'));
});

test('stripLeadingMentions：剥离 openid 形态的 @ 提及（SDK 只认纯数字）', async () => {
  const { stripLeadingMentions } = await import('../lib/qq/commands.js');
  // 新版 QQ 群：mention 用 openid（字母数字混合），SDK 的 <@!?\d+> 正则剥不掉
  assert.equal(stripLeadingMentions('<@!A1B2C3D4E5F60718> /new'), '/new');
  assert.equal(stripLeadingMentions('<@123456789> /help'), '/help');
  assert.equal(stripLeadingMentions('<@!a> <@!b> /status'), '/status');
  assert.equal(stripLeadingMentions('/ping'), '/ping');
  assert.equal(stripLeadingMentions('   /id   '), '/id');
  assert.equal(stripLeadingMentions('普通消息'), '普通消息');
  assert.equal(stripLeadingMentions(''), '');
  assert.equal(stripLeadingMentions(undefined), '');
});

test('adminStatus：只按 openid 判定，昵称不再生效（防冒充）', async () => {
  const { adminStatus } = await import('../lib/qq/commands.js');
  const cfg = { admin: { enabled: true, openids: ['OPENID_A'], names: ['小明'] } };
  assert.equal(adminStatus(cfg, 'OPENID_A', '路人').isAdmin, true);
  assert.equal(adminStatus(cfg, 'OPENID_A', '路人').matchedBy, 'openid');
  // 昵称冒充应失败
  assert.equal(adminStatus(cfg, 'OTHER', '小明').isAdmin, false, '昵称不应再命中');
  assert.equal(adminStatus(cfg, 'OTHER', '小明').allowed, false);
  // 只配旧昵称名单时，空 OpenID 名单仍强制门控
  const namesOnly = { admin: { enabled: true, openids: [], names: ['小明'] } };
  assert.equal(adminStatus(namesOnly, 'OTHER', '小明').allowed, false);
});
test('/daily 日期参数：空=今天、YYYY-MM-DD、昨天/前天，看不懂返回 INVALID_DAY', () => {
  assert.equal(parseDailyDay(''), null);
  assert.equal(parseDailyDay('   '), null);
  assert.equal(parseDailyDay('2026-11-20'), '2026-11-20');
  assert.equal(parseDailyDay('2026-11-20 <@!ABC123>'), '2026-11-20');
  assert.equal(parseDailyDay('2026-11-20<@!ABC123> <@456>'), '2026-11-20');
  assert.equal(parseDailyDay('2026-11-20 @鱼鱼'), INVALID_DAY);
  const now = new Date();
  const expect = (offset) => {
    const d = new Date(now);
    d.setDate(d.getDate() - offset);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  };
  assert.equal(parseDailyDay('昨天'), expect(1));
  assert.equal(parseDailyDay('前天'), expect(2));
  assert.equal(parseDailyDay('今天'), expect(0));
  assert.equal(parseDailyDay('上周'), INVALID_DAY);
});

test('/daily 带日期时把 day 传给 generateNow；看不懂的日期只回提示、不生成', async () => {
  const calls = [];
  const daily = { generateNow: async (args) => { calls.push(args); return { ok: true, text: '日报正文' }; } };
  const base = {
    name: 'daily', ctx: { replyTarget: null }, scope: 'group', peerId: 'G1',
    settings: makeSettings({ admin: { enabled: false } }), daily, botId: 'b1',
  };
  assert.equal(await handleCommand({ ...base, args: '2026-11-20' }), '日报正文');
  assert.equal(calls[0].day, '2026-11-20');
  assert.equal(calls[0].send, false, '手动生成走被动回复，不用主动消息');
  assert.equal(calls[0].force, true);

  await handleCommand({ ...base, args: '' });
  assert.equal('day' in calls[1], false, '不填日期时不传 day，交给 generateNow 用今天');

  const text = await handleCommand({ ...base, args: '上周' });
  assert.match(text, /日期看不懂/);
  assert.equal(calls.length, 2, '看不懂的日期不应该触发模型');
});

test('群聊中的 /daily 支持 QQ 提及在命令前或日期后', async () => {
  const calls = [];
  const daily = { async generateNow(args) { calls.push(args); return { ok: true, text: '日报正文' }; } };
  const settings = makeSettings({ admin: { enabled: true, openids: ['u1'] } });

  for (const text of ['<@!ABC123> /daily 2026-12-03', '/daily 2026-12-03 <@!ABC123>']) {
    const result = await runCommand({ settings, daily, text });
    assert.equal(result.nexted, false);
    assert.equal(result.ctx.stopped, 'command:daily');
    assert.equal(result.bot.sent[0].text, '日报正文');
  }
  assert.deepEqual(calls.map(({ day }) => day), ['2026-12-03', '2026-12-03']);
});

test('generateDaily 场景：旧的 1600 预算下推理模型只思考不产出，已改为更大预算重试', async () => {
  // 这条锁住回归：REPORT_MAX_TOKENS 必须显著大于 1600（实测 1600 全进 reasoning_tokens）
  const mod = await import('../lib/reports/daily.js');
  assert.ok(mod.REPORT_MAX_TOKENS >= 4096);
  assert.ok(mod.REPORT_MAX_TOKENS_RETRY > mod.REPORT_MAX_TOKENS);
});

test('/daily 图片发送未获确认时提示核对，不自动补发日报正文', async () => {
  const result = await handleCommand({
    name: 'daily', args: '', ctx: { replyTarget: { scope: 'group', targetId: 'G1', msgId: 'M1' } },
    scope: 'group', peerId: 'G1', botId: 'b1',
    daily: { async generateNow() { return { ok: true, imagePath: 'fixture.jpg', text: '报告全文' }; } },
    getMediaSender: () => ({ async sendImage() { throw Object.assign(new Error('timeout'), { code: 'UNKNOWN_DELIVERY' }); } }),
  });
  assert.match(result, /可能已送达/);
  assert.doesNotMatch(result, /报告全文/);
});

test('/daily 相对日期与定时器使用同一业务时区', async t => {
  const { getTimezone, setTimezone } = await import('../lib/reports/timezone.js');
  const previous = getTimezone();
  t.after(() => setTimezone(previous));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-31T16:30:00Z') });
  setTimezone('Asia/Shanghai');
  assert.equal(parseDailyDay('今天'), '2027-01-01');
  assert.equal(parseDailyDay('昨天'), '2026-12-31');
  setTimezone('America/New_York');
  assert.equal(parseDailyDay('今天'), '2026-12-31');
  assert.equal(parseDailyDay('前天'), '2026-12-29');
});
