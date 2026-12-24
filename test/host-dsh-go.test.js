import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createEvents } from '../lib/core/events.js';
import { createAccessLog } from '../lib/qq/access-log.js';
import {
  ALLOWLIST_PANEL_ID,
  attachDshGo,
  BOTS_PANEL_ID,
  buildAllowlistPanelView,
  buildBotsPanelView,
  buildConsolePanelView,
  buildOverviewCardView,
  buildPanelData,
  buildPanelView,
  buildStripData,
  CONSOLE_PANEL_ID,
  ENTRY_DEFS,
  ESSENTIAL_ENTRY_PREFS,
  isSafeHttpsUrl,
  OVERVIEW_CARD_ID,
  PANEL_ID,
  PLUGIN_REPO_URL,
  resolveConsoleEndpoint,
  STRIP_ID,
  supportsV2Panel,
} from '../lib/host/dsh-go.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const V1_TYPES = new Set([
  'stack', 'row', 'text', 'metric', 'chart', 'compare', 'steps',
  'callout', 'options', 'confirm', 'list', 'keyValue', 'progress', 'table', 'actions', 'image',
]);

function walkTypes(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (typeof node.type === 'string') out.add(node.type);
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkTypes(child, out);
  }
  return out;
}

function makeFakeRuntime(overrides = {}) {
  const events = createEvents();
  const accessLog = createAccessLog();
  const bots = [
    { id: 'bot_1', name: '鱼鱼', appId: '102875946', appSecret: 'SUPER-SECRET-1', enabled: true },
    { id: 'bot_2', name: '哈吉米', appId: '102914017', appSecret: 'SUPER-SECRET-2', enabled: true },
    { id: 'bot_3', name: '备用机', appId: '102000001', appSecret: 'SUPER-SECRET-3', enabled: false },
  ];
  const statuses = new Map([
    ['bot_1', { status: 'running', sessions: 3, connection: { state: 'connected' } }],
    ['bot_2', { status: 'stopped', sessions: 0, connection: { state: 'disconnected' } }],
    ['bot_3', { status: 'idle', sessions: 0, connection: null }],
  ]);
  const calls = [];
  const runtime = {
    events,
    accessLog,
    cfg: { console: { enabled: true, host: '127.0.0.1', port: 6198, publicUrl: '' } },
    console: { address: () => ({ host: '127.0.0.1', port: 6198, url: 'http://127.0.0.1:6198' }) },
    consoleAuth: { hasPassword: () => true },
    config: {
      listBots: () => bots,
      getBot: (id) => bots.find((b) => b.id === id) || null,
    },
    host: {
      snapshot: () => bots.map((b) => ({
        id: b.id,
        name: b.name,
        appId: b.appId,
        enabled: b.enabled,
        ...(statuses.get(b.id) || { status: 'idle', sessions: 0 }),
      })),
    },
    actions: {
      run: async (name, body) => {
        calls.push({ name, body });
        if (name === 'start-bot') {
          statuses.set(body.botId, { status: 'running', sessions: 0, connection: { state: 'connected' } });
          events.emit('bot:status', { botId: body.botId, status: 'running' });
        } else if (name === 'stop-bot') {
          statuses.set(body.botId, { status: 'stopped', sessions: 0, connection: { state: 'disconnected' } });
          events.emit('bot:status', { botId: body.botId, status: 'stopped' });
        } else if (name === 'restart-bots') {
          for (const b of bots) {
            if (b.enabled) statuses.set(b.id, { status: 'running', sessions: 0, connection: { state: 'connected' } });
          }
          events.emit('bot:status', { all: true });
        } else if (name === 'access-allow') {
          accessLog.drop({ botId: body.botId, kind: body.kind, openid: body.openid });
        }
        return { ok: true };
      },
    },
    ...overrides,
  };
  return { runtime, statuses, calls };
}

function makeFakeDshGoCtx({ present = true } = {}) {
  const registered = { strips: new Map(), panels: new Map(), overviewCards: new Map(), handlers: new Map(), injectDeps: [] };
  const effects = [];
  const dshGo = {
    v: 1,
    on(id, fn) {
      registered.handlers.set(id, fn);
      return () => registered.handlers.delete(id);
    },
    strip(id, fn) {
      registered.strips.set(id, fn);
      return () => registered.strips.delete(id);
    },
    panel(id, def) {
      registered.panels.set(id, def);
      return () => registered.panels.delete(id);
    },
    overviewCard(id, def) {
      registered.overviewCards.set(id, def);
      return () => registered.overviewCards.delete(id);
    },
  };
  const ctx = {
    inject(deps, cb) {
      registered.injectDeps.push(deps);
      if (present && Array.isArray(deps) && deps.includes('dshGo')) {
        cb({
          dshGo,
          effect(fn) { effects.push(fn); },
        });
      }
    },
  };
  return { ctx, registered, effects };
}

test('package.json：声明 dshGo v1 清单、多手机入口与合规字数', () => {
  assert.ok(pkg.keywords.includes('dsh-plugin'));
  assert.ok(pkg.keywords.includes('dsh-bundle'));
  assert.equal(pkg.dshGo?.v, 1);
  assert.equal(pkg.dshGo?.icon, 'qq');
  const c = pkg.dshGo?.contributes || {};
  assert.equal(c['composer.strip']?.[0]?.id, STRIP_ID);
  assert.equal(c.panels?.length, 4);
  assert.deepEqual(c.panels.map((p) => p.id), [PANEL_ID, BOTS_PANEL_ID, ALLOWLIST_PANEL_ID, CONSOLE_PANEL_ID]);
  for (const p of c.panels) {
    assert.equal(p.presentation, 'page');
    assert.ok([...p.title.zh].length <= 16);
    assert.ok([...p.title.en].length <= 16);
  }
  assert.equal(c['overview.cards']?.[0]?.id, OVERVIEW_CARD_ID);
  assert.equal(c['drawer.shortcuts']?.[0]?.id, 'qqbot-drawer');
  assert.equal(c['quickPanel.entries']?.[0]?.id, 'qqbot-quick');
  assert.equal(c['chat.header.actions']?.[0]?.id, 'qqbot-header');
  assert.equal(c['composer.tools']?.[0]?.id, 'qqbot-tool');
  assert.equal(c['composer.commands']?.[0]?.name, 'qqbot');
  assert.equal(c['settings.items']?.[0]?.kind, 'action');
  assert.ok([...c['quickPanel.entries'][0].subtitle.en].length <= 24);
  assert.ok(Buffer.byteLength(JSON.stringify(pkg.dshGo), 'utf8') <= 16 * 1024);
});

test('dsh-go：未装桥接的普通 DSH 宿主上零侵入，且严格使用 ["dshGo"] 注入', () => {
  const { runtime } = makeFakeRuntime();
  const { ctx, registered } = makeFakeDshGoCtx({ present: false });
  assert.equal(attachDshGo({ ctx, runtime }), true);
  assert.deepEqual(registered.injectDeps, [['dshGo']]);
  assert.equal(registered.strips.size, 0);
  assert.equal(registered.panels.size, 0);
});

test('dsh-go：纯 v1 视图、双语状态条与数据快照不含任何密钥', () => {
  const { runtime } = makeFakeRuntime();
  runtime.accessLog.push({ botId: 'bot_1', kind: 'group', openid: 'GROUP_OPENID_1234567890', reason: 'allowlist' });

  for (const locale of ['zh-CN', 'en-US']) {
    const strip = buildStripData(runtime, locale);
    assert.ok([...strip.text].length <= 24, 'strip 超长: ' + strip.text);
    assert.equal(strip.tone, 'warn');

    const view = buildPanelView(runtime, { locale });
    const types = walkTypes(view);
    for (const type of types) {
      assert.ok(V1_TYPES.has(type), '视图只能使用 v1 组件: ' + type);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(view), 'utf8') <= 32 * 1024);

    const data = buildPanelData(runtime, locale);
    const serialized = JSON.stringify({ view, data });
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= 32 * 1024);
    assert.doesNotMatch(serialized, /SUPER-SECRET|102875946|102914017/);
    assert.equal(data.summary.onlineValue, '1/2');
    assert.equal(data.summary.sessionsValue, '3');
    assert.equal(data.summary.blockedValue, '1');
    assert.equal(data.bots.length, 3);
    assert.equal(data.bots[0].action.args.next, 'stop');
    assert.equal(data.bots[1].action.args.next, 'start');
    assert.equal(data.bots[2].action, undefined);
  }
});

test('dsh-go：控制台跳转严格区分 HTTPS 直接跳转与本地 HTTP 复制降级', () => {
  assert.equal(isSafeHttpsUrl('https://bot.example.com/console'), true);
  assert.equal(isSafeHttpsUrl('http://127.0.0.1:6198'), false);
  assert.equal(isSafeHttpsUrl('https://user:pass@bot.example.com'), false);

  const { runtime } = makeFakeRuntime();
  const { ctx, registered } = makeFakeDshGoCtx({ present: true });
  attachDshGo({ ctx, runtime });
  const consolePanel = registered.panels.get(CONSOLE_PANEL_ID);

  // 1) 本地 http:// 控制台：主按钮为 copy-console，即使调 open-console 也绝不返回 http link，也不附带多余 toast
  const httpView = consolePanel.view({}, { locale: 'zh-CN' });
  const httpActions = httpView.children.at(-1).items;
  assert.equal(httpActions[0].action, 'copy-console');
  const httpOpen = consolePanel.actions['open-console']({}, { locale: 'zh-CN' });
  assert.equal(httpOpen.link, undefined);
  assert.equal(httpOpen.copy, 'http://127.0.0.1:6198');
  assert.equal(httpOpen.toast, undefined);

  // 2) 配置了合法 HTTPS publicUrl：主按钮为 open-console，点按返回 link 直接跳转
  runtime.cfg.console.publicUrl = 'https://buddy.example.com/';
  const info = resolveConsoleEndpoint(runtime);
  assert.equal(info.httpsUrl, 'https://buddy.example.com/');
  const httpsView = consolePanel.view({}, { locale: 'zh-CN' });
  const httpsActions = httpsView.children.at(-1).items;
  assert.equal(httpsActions[0].action, 'open-console');
  const httpsOpen = consolePanel.actions['open-console']({}, { locale: 'zh-CN' });
  assert.deepEqual(httpsOpen, { link: 'https://buddy.example.com/' });
  assert.deepEqual(consolePanel.actions['open-repo']({}, {}), { link: PLUGIN_REPO_URL });
});

test('dsh-go：订阅实时推送与取消清理、机器人延后启停、白名单一键放行与 toast 防频控', async () => {
  const { runtime, calls } = makeFakeRuntime();
  runtime.accessLog.push({ botId: 'bot_1', kind: 'c2c', openid: 'USER_OPENID_999999', reason: 'allowlist' });
  const { ctx, registered } = makeFakeDshGoCtx({ present: true });
  attachDshGo({ ctx, runtime, toastCooldownMs: 0 });

  const stripFn = registered.strips.get(STRIP_ID);
  const panel = registered.panels.get(PANEL_ID);

  const stripEmits = [];
  const cancelStrip = stripFn({}, (d) => stripEmits.push(d), { locale: 'zh-CN' });
  assert.equal(stripEmits.length, 1);
  assert.equal(stripEmits[0].text, 'QQ 1/2 在线');

  // 1) 延后启动 bot_2
  const deferred = panel.actions['toggle-bot']({}, { locale: 'zh-CN', value: { botId: 'bot_2', next: 'start' } });
  assert.ok(deferred.pending && typeof deferred.result === 'function');
  const settled = await deferred.result(new AbortController().signal);
  assert.equal(calls.at(-1).name, 'start-bot');
  assert.equal(settled.patch.summary.onlineValue, '2/2');
  assert.match(settled.toast, /已启动/);

  // 事件防抖推送到达 strip
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(stripEmits.at(-1).text, 'QQ 2/2 在线');
  assert.equal(stripEmits.at(-1).tone, 'good');

  // 取消订阅后不再推送
  const countAfterCancel = stripEmits.length;
  cancelStrip();
  runtime.events.emit('bot:status', { botId: 'bot_2', status: 'stopped' });
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(stripEmits.length, countAfterCancel);

  // 2) 白名单一键放行
  const allowed = await panel.actions['allow-access']({}, {
    locale: 'zh-CN',
    value: { botId: 'bot_1', kind: 'c2c', openid: 'USER_OPENID_999999' },
  });
  assert.equal(calls.at(-1).name, 'access-allow');
  assert.equal(allowed.patch.summary.blockedValue, '0');
  assert.match(allowed.toast, /白名单/);

  // 3) 刷新状态
  const refreshed = panel.actions.refresh({}, { locale: 'en-US' });
  assert.equal(refreshed.refresh, true);
  assert.equal(refreshed.patch.summary.onlineValue, '2/2');
  assert.equal(refreshed.toast, 'Status refreshed');
});

test('dsh-go 增强版：r4 三块主页（顶部 tinted Bot总览卡 / Bot管理 / 插件设置可展开开关 + 居中底部标注）+ 3 独立子页 + 至少保留1入口', async () => {
  const { runtime, calls } = makeFakeRuntime();
  const { ctx, registered } = makeFakeDshGoCtx({ present: true });
  attachDshGo({ ctx, runtime });

  const v2Caps = {
    locale: 'zh-CN',
    components: ['stack', 'row', 'metric', 'list', 'keyValue', 'callout', 'actions', 'text', 'collapsible', 'divider', 'spacer', 'form', 'select', 'segmented', 'textField', 'toggle'],
  };
  assert.equal(supportsV2Panel(v2Caps), true);
  assert.equal(supportsV2Panel({ locale: 'zh-CN', components: ['stack', 'text'] }), false);

  // 主页三块结构：块1(tinted Bot总览卡) + 块2(Bot管理) + 块3(插件设置 collapsible) + 底部居中作者与仓库标注
  const hubView = buildPanelView(runtime, v2Caps);
  assert.equal(hubView.v, 2);
  assert.equal(hubView.children[0].type, 'stack');
  assert.equal(hubView.children[0].style?.card, 'tinted');
  assert.equal(hubView.children[0].children[0].type, 'metric');
  assert.equal(hubView.children[1].text, 'Bot管理');
  assert.equal(hubView.children[2].type, 'list');
  assert.equal(hubView.children[3].text, '插件设置');
  assert.equal(hubView.children[4].type, 'collapsible');
  assert.equal(hubView.children[4].label, '插件入口管理');
  assert.equal(hubView.children[4].expanded, false);
  const footerTexts = hubView.children.slice(-2).map((n) => n.text).join('\n');
  assert.match(footerTexts, /Ethereal-ljq/);
  assert.match(footerTexts, /github\.com\/Ethereal-ljq\/dsh-qqbot-buddy/);
  assert.equal(hubView.children.at(-1).style?.align, 'center');
  assert.ok(Buffer.byteLength(JSON.stringify(hubView), 'utf8') <= 32 * 1024);

  const panel = registered.panels.get(PANEL_ID);

  // 4 个面板全部已注册；机器人页与控制台页纯 v1 无多余框，白名单页为 v2
  assert.equal(registered.panels.size, 4);
  const botsView = buildBotsPanelView(runtime, v2Caps);
  const consoleView = buildConsolePanelView(runtime, v2Caps);
  assert.equal(botsView.v, undefined);
  assert.equal(consoleView.v, undefined);
  for (const subView of [
    botsView,
    buildAllowlistPanelView(runtime, v2Caps),
    consoleView,
  ]) {
    assert.ok(Buffer.byteLength(JSON.stringify(subView), 'utf8') <= 32 * 1024);
  }

  assert.deepEqual(
    panel.actions['open-subpanel']({}, { value: { panel: BOTS_PANEL_ID } }),
    { open: 'panel:' + BOTS_PANEL_ID },
  );
  assert.deepEqual(
    panel.actions['open-subpanel']({}, { value: { panel: ALLOWLIST_PANEL_ID } }),
    { open: 'panel:' + ALLOWLIST_PANEL_ID },
  );
  assert.deepEqual(
    panel.actions['open-subpanel']({}, { value: { panel: CONSOLE_PANEL_ID } }),
    { open: 'panel:' + CONSOLE_PANEL_ID },
  );
  const stripFn = registered.strips.get(STRIP_ID);
  const stripEmits = [];
  const cancelStrip = stripFn({}, (d) => stripEmits.push(d), { locale: 'zh-CN' });
  assert.equal(stripEmits.at(-1).text, 'QQ 1/2 在线');

  // 1) v2 表单手动加白名单（首次触发 toast，后续 2.6s 内连点不重复发 toast 防频控）
  const formRes = await panel.actions['add-allowlist']({}, {
    locale: 'zh-CN',
    value: {
      values: {
        'data.allowForm.botId': 'bot_1',
        'data.allowForm.kind': 'group',
        'data.allowForm.openid': 'GROUP_NEW_123456',
      },
    },
  });
  assert.equal(calls.at(-1).name, 'access-allow');
  assert.equal(calls.at(-1).body.openid, 'GROUP_NEW_123456');
  assert.match(formRes.toast, /白名单/);

  // 1b) 纯 v1 options 多选：试图全部取消时拦截并保留至少 1 个入口；只留 App 设置页即时生效
  const emptyPick = panel.actions['set-entries']({}, { locale: 'zh-CN', value: { values: [] } });
  assert.equal(emptyPick.refresh, true);
  assert.ok(emptyPick.patch.enabledEntryKeys.length >= 1);
  const onlySettings = panel.actions['set-entries']({}, { locale: 'zh-CN', value: { values: ['settingsItem'] } });
  assert.deepEqual(onlySettings.patch.enabledEntryKeys, ['settingsItem']);
  assert.equal(registered.handlers.has('qqbot-settings-open'), true);
  assert.equal(registered.handlers.has('qqbot-header'), false);
  panel.actions['reset-entries']({}, { locale: 'zh-CN' });

  // 2) 冷却期内连续触发刷新，patch/refresh 正常执行，toast 被节流跳过（绝不触发 App「提示太频繁」）
  const fastRefresh = panel.actions.refresh({}, { locale: 'zh-CN' });
  assert.equal(fastRefresh.refresh, true);
  assert.equal(fastRefresh.toast, undefined);

  // 3) 非法 OpenID 拒绝且不执行 access-allow
  const beforeBadCalls = calls.length;
  await panel.actions['add-allowlist']({}, {
    locale: 'zh-CN',
    value: { values: { 'data.allowForm.botId': 'bot_1', 'data.allowForm.kind': 'group', 'data.allowForm.openid': 'bad openid!' } },
  });
  assert.equal(calls.length, beforeBadCalls);

  // 4) 全部重启（deferred）
  const restartDef = panel.actions['restart-all']({}, { locale: 'zh-CN' });
  assert.ok(restartDef.pending);
  const restartDone = await restartDef.result(new AbortController().signal);
  assert.equal(calls.at(-1).name, 'restart-bots');
  assert.equal(restartDone.patch.summary.onlineValue, '2/2');

  // 5) 入口开关实时生效：关掉状态条时不销毁订阅（不断流、不报 /runtime/qqbot-strip not-found），改推空串平滑隐藏
  assert.equal(ENTRY_DEFS.length, 8);
  assert.equal(registered.strips.has(STRIP_ID), true);
  assert.equal(registered.handlers.has('qqbot-header'), true);
  const offStrip = panel.actions['toggle-entry']({}, { locale: 'zh-CN', value: { bind: 'data.entries.strip', value: false } });
  assert.equal(offStrip.toast, undefined);
  assert.equal(offStrip.patch.entries.strip, false);
  assert.equal(registered.strips.has(STRIP_ID), true);
  assert.equal(stripEmits.at(-1).text, '');

  // 仅保留常用：必须包含 App 设置页入口（settingsItem: true）
  assert.equal(ESSENTIAL_ENTRY_PREFS.settingsItem, true);
  const ess = panel.actions['essential-entries']({}, { locale: 'zh-CN' });
  assert.equal(ess.patch.entries.header, true);
  assert.equal(ess.patch.entries.drawer, true);
  assert.equal(ess.patch.entries.command, true);
  assert.equal(ess.patch.entries.settingsItem, true);
  assert.equal(ess.patch.entries.overviewCard, false);
  assert.equal(registered.overviewCards.has(OVERVIEW_CARD_ID), false);
  assert.equal(registered.handlers.has('qqbot-settings-open'), true);

  // 规范约束：尝试把最后一个开启的入口也关掉时，必须拦住并保持开启，且不发 toast
  panel.actions['toggle-entry']({}, { locale: 'zh-CN', value: { bind: 'data.entries.header', value: false } });
  panel.actions['toggle-entry']({}, { locale: 'zh-CN', value: { bind: 'data.entries.drawer', value: false } });
  panel.actions['toggle-entry']({}, { locale: 'zh-CN', value: { bind: 'data.entries.command', value: false } });
  const tryTurnOffLast = panel.actions['toggle-entry']({}, { locale: 'zh-CN', value: { bind: 'data.entries.settingsItem', value: false } });
  assert.equal(tryTurnOffLast.toast, undefined);
  assert.equal(tryTurnOffLast.patch.entries.settingsItem, true);
  assert.match(tryTurnOffLast.patch.entriesHint, /至少保留 1 个/);
  assert.equal(registered.handlers.has('qqbot-settings-open'), true);

  const reset = panel.actions['reset-entries']({}, { locale: 'zh-CN' });
  assert.equal(reset.patch.entries.strip, true);
  assert.equal(reset.patch.entries.overviewCard, true);
  assert.equal(stripEmits.at(-1).text, 'QQ 2/2 在线');
  assert.equal(registered.overviewCards.has(OVERVIEW_CARD_ID), true);
  cancelStrip();

  // 6) 总览卡片注册与打开面板动作
  const card = registered.overviewCards.get(OVERVIEW_CARD_ID);
  assert.ok(card);
  const cardView = buildOverviewCardView(runtime, { locale: 'zh-CN' });
  assert.ok(Buffer.byteLength(JSON.stringify(cardView), 'utf8') <= 16 * 1024);
  assert.deepEqual(card.actions['open-panel']({}, {}), { open: 'panel:' + PANEL_ID });
});
