/**
 * host/dsh-go —— DSH Go（移动端/跨平台客户端）原生界面适配层（v2 增强版 + v1 自动降级）。
 *
 * 设计约束（遵循 ccch1mneyyy/dsh-go 原生插件协议 v1 / 视图 v1 & v2）：
 *  1. 零运行时依赖，按 App 上报的 caps.components 自动选择视图版本：
 *     - 新版 App（支持 v2 tabs/form/toggle/emptyState）：整页固定顶栏指标 + 4 页签（机器人 / 白名单 / 控制台 / 入口）；
 *     - 旧版 App：自动回落为纯 v1 面板，确保不出现灰色占位组件；
 *  2. 只通过 ctx.inject(['dshGo'], ...) 惰性挂载（绝不放顶层 inject、绝不写 'dshGo?'），
 *     对标准 DSH 0.3 / 0.4 Web 宿主零影响；
 *  3. 8 个入口位置全部支持在「入口」页签即时开关并持久化到 SQLite（面板本体常驻防锁死）；
 *  4. 严格遵守安全与预算上限：
 *     - 视图与数据绝不暴露 appSecret、API Key、console-token 等凭据；
 *     - link 效果仅允许 https://（本地 http:// 控制台自动降级为 copy + toast，绝不触发违规）；
 *     - onChange 回调只返回 patch（绝不返回 toast 等手势受限效果）；
 *     - 机器人启停/全部重启走 deferred（延后效果），避免超过 3 秒响应窗口。
 */

import { VERSION } from '../version.js';

export const STRIP_ID = 'qqbot-strip';
export const PANEL_ID = 'qqbot-status';
export const BOTS_PANEL_ID = 'qqbot-bots';
export const ALLOWLIST_PANEL_ID = 'qqbot-allowlist';
export const CONSOLE_PANEL_ID = 'qqbot-console';
export const OVERVIEW_CARD_ID = 'qqbot-overview';

export const PLUGIN_REPO_URL = 'https://github.com/Ethereal-ljq/dsh-qqbot-buddy';
const PLUGIN_AUTHOR = 'Ethereal-ljq';
const PLUGIN_REPO_SHORT = 'github.com/Ethereal-ljq/dsh-qqbot-buddy';

const SUB_PANEL_IDS = new Set([BOTS_PANEL_ID, ALLOWLIST_PANEL_ID, CONSOLE_PANEL_ID]);

export const ENTRY_DEFS = Object.freeze([
  Object.freeze({ key: 'header', id: 'qqbot-header', kind: 'action', zh: '聊天顶栏按钮', en: 'Chat header button' }),
  Object.freeze({ key: 'strip', id: STRIP_ID, kind: 'strip', zh: '输入框状态条', en: 'Input status strip' }),
  Object.freeze({ key: 'drawer', id: 'qqbot-drawer', kind: 'action', zh: '左侧栏快捷入口', en: 'Drawer shortcut' }),
  Object.freeze({ key: 'quickPanel', id: 'qqbot-quick', kind: 'action', zh: '快捷面板入口', en: 'Quick panel entry' }),
  Object.freeze({ key: 'composerTool', id: 'qqbot-tool', kind: 'action', zh: '加号面板磁贴', en: 'Plus menu tool' }),
  Object.freeze({ key: 'command', id: 'qqbot-cmd', kind: 'action', zh: '斜杠命令 /qqbot', en: 'Slash command /qqbot' }),
  Object.freeze({ key: 'overviewCard', id: OVERVIEW_CARD_ID, kind: 'overviewCard', zh: '总览实时状态卡', en: 'Overview status card' }),
  Object.freeze({ key: 'settingsItem', id: 'qqbot-settings-open', kind: 'action', zh: 'App 设置页入口', en: 'App settings entry' }),
]);

/** 「仅保留常用」预设：聊天顶栏、左侧栏、斜杠命令、App 设置页。 */
export const ESSENTIAL_ENTRY_PREFS = Object.freeze({
  header: true,
  strip: false,
  drawer: true,
  quickPanel: false,
  composerTool: false,
  command: true,
  overviewCard: false,
  settingsItem: true,
});

const ENTRY_KEY_SET = new Set(ENTRY_DEFS.map((d) => d.key));
const ENTRY_SETTINGS_KEY = 'dsh_go_entries';

const MAX_BOTS = 16;
const MAX_BLOCKED = 10;
const POLL_MS = 15_000;
const TOAST_COOLDOWN_MS = 2_600;
const DEFERRED_TIMEOUT_MS = 30_000;
const RESTART_ALL_TIMEOUT_MS = 45_000;
const MAX_LINK_CHARS = 2048;

const V2_REQUIRED_COMPONENTS = ['collapsible', 'divider', 'spacer', 'form', 'select', 'segmented', 'textField', 'toggle'];

function isEnglish(locale) {
  return typeof locale === 'string' && locale.trim() !== '' && !locale.toLowerCase().startsWith('zh');
}

function t(locale, zh, en) {
  return isEnglish(locale) ? en : zh;
}

function truncate(text, max) {
  const s = String(text ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  const chars = [...s];
  if (chars.length <= max) return s;
  return chars.slice(0, Math.max(1, max - 1)).join('') + '…';
}

function maskAppId(appId) {
  const s = typeof appId === 'string' ? appId.trim() : '';
  if (!s) return '';
  if (s.length <= 6) return '****';
  return s.slice(0, 4) + '****' + s.slice(-2);
}

function shortOpenid(openid) {
  const s = typeof openid === 'string' ? openid.trim() : '';
  if (s.length <= 14) return s;
  return s.slice(0, 8) + '…' + s.slice(-4);
}

export function defaultEntryPrefs() {
  const out = {};
  for (const def of ENTRY_DEFS) out[def.key] = true;
  return out;
}

function countEnabledEntries(prefs) {
  let n = 0;
  for (const def of ENTRY_DEFS) {
    if (prefs?.[def.key] === true) n += 1;
  }
  return n;
}

function normalizeEntryPrefs(raw) {
  const out = defaultEntryPrefs();
  if (raw && typeof raw === 'object') {
    for (const def of ENTRY_DEFS) {
      if (typeof raw[def.key] === 'boolean') out[def.key] = raw[def.key];
    }
  }
  // 规范约束：至少保证 1 个入口处于开启状态，若全部为 false 则兜底保留 App 设置页入口。
  if (countEnabledEntries(out) === 0) {
    out.settingsItem = true;
  }
  return out;
}

/** 读取入口开关偏好（持久化在 SQLite settings 表；无 DB 时回落到内存对象）。 */
export function loadEntryPrefs(runtime) {
  if (runtime?.db && typeof runtime.db.prepare === 'function') {
    try {
      const row = runtime.db.prepare("SELECT value FROM settings WHERE bot_id = '' AND key = ?").get(ENTRY_SETTINGS_KEY);
      if (row && typeof row.value === 'string' && row.value.trim() !== '') {
        return normalizeEntryPrefs(JSON.parse(row.value));
      }
    } catch { /* 容错：无表或坏 JSON 时用默认值 */ }
  }
  if (runtime && typeof runtime === 'object' && runtime.__dshGoEntries) {
    return normalizeEntryPrefs(runtime.__dshGoEntries);
  }
  return defaultEntryPrefs();
}

/** 保存入口开关偏好。 */
export function saveEntryPrefs(runtime, next) {
  const normalized = normalizeEntryPrefs(next);
  if (runtime && typeof runtime === 'object') {
    runtime.__dshGoEntries = normalized;
  }
  if (runtime?.db && typeof runtime.db.prepare === 'function') {
    try {
      runtime.db.prepare(
        `INSERT INTO settings(bot_id, key, value) VALUES('', ?, ?)
         ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value`,
      ).run(ENTRY_SETTINGS_KEY, JSON.stringify(normalized));
    } catch { /* 单测或只读环境忽略 */ }
  }
  return normalized;
}

/** 判断目标 App 是否支持本面板用到的 v2 组件集合。 */
export function supportsV2Panel(caps) {
  const list = Array.isArray(caps?.components) ? caps.components : [];
  if (list.length === 0) return false;
  const set = new Set(list);
  return V2_REQUIRED_COMPONENTS.every((name) => set.has(name));
}

/** 校验 URL 是否满足 dsh-go link 效果要求（仅 https://、无凭据、≤ 2048 字符）。 */
export function isSafeHttpsUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_LINK_CHARS) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.href.length <= MAX_LINK_CHARS;
  } catch {
    return false;
  }
}

/**
 * 解析控制台可展示/可跳转地址（绝不返回 token 或凭据）。
 * 仅当实际地址或公开地址为合法 https:// 时给出 httpsUrl，支持 dsh-go 原生 link 跳转；
 * 本地 http://127.0.0.1:6198 等地址仅作为 displayUrl，供按钮复制并在浏览器打开。
 */
export function resolveConsoleEndpoint(runtime) {
  let running = false;
  let runningUrl = '';
  try {
    const addr = runtime?.console && typeof runtime.console.address === 'function'
      ? runtime.console.address()
      : null;
    if (addr && addr.url) {
      running = true;
      runningUrl = String(addr.url).trim();
    }
  } catch { /* ignore */ }

  const cfgConsole = runtime?.cfg?.console || {};
  const enabled = running || cfgConsole.enabled !== false;
  const publicUrl = typeof cfgConsole.publicUrl === 'string' ? cfgConsole.publicUrl.trim() : '';

  let fallbackUrl = '';
  if (!runningUrl && enabled) {
    let host = typeof cfgConsole.host === 'string' && cfgConsole.host.trim() !== ''
      ? cfgConsole.host.trim()
      : '127.0.0.1';
    if (host === '0.0.0.0' || host === '::') host = '127.0.0.1';
    const port = Number(cfgConsole.port) || 6198;
    fallbackUrl = 'http://' + host + ':' + port;
  }

  const httpsUrl = isSafeHttpsUrl(publicUrl)
    ? new URL(publicUrl).href
    : (isSafeHttpsUrl(runningUrl) ? new URL(runningUrl).href : '');
  const displayUrl = httpsUrl || runningUrl || fallbackUrl;

  let hasPassword = null;
  try {
    if (runtime?.consoleAuth && typeof runtime.consoleAuth.hasPassword === 'function') {
      hasPassword = Boolean(runtime.consoleAuth.hasPassword());
    }
  } catch { /* ignore */ }

  return { enabled, running, displayUrl, httpsUrl, hasPassword };
}

function collectBots(runtime) {
  let configured = [];
  try {
    configured = runtime?.config && typeof runtime.config.listBots === 'function'
      ? runtime.config.listBots() || []
      : [];
  } catch { configured = []; }

  const snapshotMap = new Map();
  try {
    const snaps = runtime?.host && typeof runtime.host.snapshot === 'function'
      ? runtime.host.snapshot() || []
      : [];
    for (const s of snaps) {
      if (s && s.id) snapshotMap.set(s.id, s);
    }
  } catch { /* ignore */ }

  const list = [];
  for (const bot of configured) {
    if (!bot || !bot.id) continue;
    const snap = snapshotMap.get(bot.id) || {};
    const connState = typeof snap.connection?.state === 'string' ? snap.connection.state : '';
    const status = connState === 'reconnecting'
      ? 'reconnecting'
      : (typeof snap.status === 'string' ? snap.status : 'idle');
    const sessions = typeof snap.sessions === 'number'
      ? snap.sessions
      : (Array.isArray(snap.sessions) ? snap.sessions.length : Number(snap.sessionCount || 0) || 0);
    const lastError = typeof snap.lastError === 'string' ? snap.lastError.trim() : '';
    list.push({
      id: String(bot.id),
      name: String(bot.name || bot.id),
      appId: String(bot.appId || ''),
      enabled: bot.enabled !== false,
      status,
      sessions,
      lastError,
    });
  }
  return list;
}

function isBotRunning(status) {
  return status === 'running' || status === 'starting' || status === 'reconnecting';
}

function botStatusMeta(bot, locale) {
  if (!bot.enabled) {
    return {
      text: t(locale, '已停用', 'Disabled'),
      tone: 'muted',
      icon: 'power',
      trailing: t(locale, '已停用', 'Off'),
    };
  }
  if (bot.status === 'running') {
    const sess = bot.sessions > 0
      ? t(locale, ' · ' + bot.sessions + ' 会话', ' · ' + bot.sessions + ' chats')
      : '';
    return {
      text: t(locale, '在线', 'Online') + sess,
      tone: 'good',
      icon: 'check',
      trailing: t(locale, '停止', 'Stop'),
    };
  }
  if (bot.status === 'starting' || bot.status === 'reconnecting') {
    return {
      text: t(locale, '连接中', 'Connecting'),
      tone: 'warn',
      icon: 'refresh',
      trailing: t(locale, '停止', 'Stop'),
    };
  }
  if (bot.status === 'error' || bot.lastError) {
    return {
      text: t(locale, '异常', 'Error'),
      tone: 'bad',
      icon: 'error',
      trailing: t(locale, '启动', 'Start'),
    };
  }
  return {
    text: t(locale, '已停止', 'Stopped'),
    tone: 'muted',
    icon: 'power',
    trailing: t(locale, '启动', 'Start'),
  };
}

/** 构造状态条推送数据（text 严格 ≤ 24 字；入口关闭时推空串平滑隐藏，不断开订阅流）。 */
export function buildStripData(runtime, locale) {
  const entries = loadEntryPrefs(runtime);
  if (entries.strip === false) {
    return { text: '' };
  }

  const bots = collectBots(runtime);
  const enabledBots = bots.filter((b) => b.enabled);
  const onlineCount = enabledBots.filter((b) => b.status === 'running').length;
  const totalCount = enabledBots.length;

  if (bots.length === 0) {
    return {
      text: truncate(t(locale, 'QQBot 未配置', 'QQBot: No bots'), 24),
      icon: 'qq',
      tone: 'muted',
    };
  }
  if (totalCount === 0) {
    return {
      text: truncate(t(locale, 'QQBot 已停用', 'QQBot: Disabled'), 24),
      icon: 'qq',
      tone: 'muted',
    };
  }
  if (onlineCount === totalCount) {
    return {
      text: truncate(t(locale, 'QQ ' + onlineCount + '/' + totalCount + ' 在线', 'QQ ' + onlineCount + '/' + totalCount + ' on'), 24),
      icon: 'qq',
      tone: 'good',
    };
  }
  return {
    text: truncate(t(locale, 'QQ ' + onlineCount + '/' + totalCount + ' 在线', 'QQ ' + onlineCount + '/' + totalCount + ' on'), 24),
    icon: 'qq',
    tone: onlineCount > 0 ? 'warn' : 'bad',
  };
}

/** 构造原生面板与总览卡共享的完整数据快照（纯 JSON、无敏感字段、严格 ≤ 32 KiB）。 */
export function buildPanelData(runtime, locale, { entryNotice = '' } = {}) {
  const bots = collectBots(runtime);
  const enabledBots = bots.filter((b) => b.enabled);
  const onlineCount = enabledBots.filter((b) => b.status === 'running').length;
  const sessionCount = bots.reduce((acc, b) => acc + b.sessions, 0);
  const botNameById = new Map(bots.map((b) => [b.id, b.name]));

  const botItems = bots.slice(0, MAX_BOTS).map((bot) => {
    const meta = botStatusMeta(bot, locale);
    const masked = maskAppId(bot.appId);
    const subtitle = truncate([masked, meta.text].filter(Boolean).join(' · '), 120);
    const item = {
      title: truncate(bot.name, 60),
      subtitle,
      trailing: meta.trailing,
      icon: meta.icon,
      tone: meta.tone,
    };
    if (bot.enabled) {
      item.action = {
        id: 'toggle-bot',
        args: { botId: bot.id, next: isBotRunning(bot.status) ? 'stop' : 'start' },
      };
    }
    return item;
  });

  let rawBlocked = [];
  try {
    rawBlocked = runtime?.accessLog && typeof runtime.accessLog.list === 'function'
      ? runtime.accessLog.list({ limit: MAX_BLOCKED }) || []
      : [];
  } catch { rawBlocked = []; }

  const blockedItems = rawBlocked.slice(0, MAX_BLOCKED).map((row) => {
    const kindLabel = row.kind === 'group' ? t(locale, '群', 'Group') : t(locale, '私聊', 'DM');
    const botLabel = botNameById.get(row.botId) || row.botId || 'Bot';
    const countLabel = t(locale, '拦截 ' + (row.count || 1) + ' 次', 'Blocked ' + (row.count || 1) + 'x');
    return {
      title: truncate(kindLabel + ' ' + shortOpenid(row.openid), 60),
      subtitle: truncate(botLabel + ' · ' + countLabel, 120),
      trailing: t(locale, '放行', 'Allow'),
      icon: 'add',
      tone: 'warn',
      action: {
        id: 'allow-access',
        args: { botId: String(row.botId || ''), kind: row.kind === 'group' ? 'group' : 'c2c', openid: String(row.openid || '') },
      },
    };
  });

  const consoleInfo = resolveConsoleEndpoint(runtime);
  const consoleItems = [
    {
      label: t(locale, '控制台状态', 'Console'),
      value: consoleInfo.running
        ? t(locale, '运行中', 'Running')
        : (consoleInfo.enabled ? t(locale, '未就绪', 'Stopped') : t(locale, '已关闭', 'Disabled')),
      tone: consoleInfo.running ? 'good' : 'muted',
    },
  ];
  if (consoleInfo.displayUrl) {
    consoleItems.push({
      label: t(locale, '访问地址', 'Address'),
      value: truncate(consoleInfo.displayUrl, 120),
    });
  }
  if (consoleInfo.hasPassword !== null) {
    consoleItems.push({
      label: t(locale, '登录认证', 'Auth'),
      value: consoleInfo.hasPassword
        ? t(locale, '已设置密码', 'Password set')
        : t(locale, '待首次设置密码', 'Needs setup'),
      tone: consoleInfo.hasPassword ? 'good' : 'warn',
    });
  }

  const onlineTone = enabledBots.length === 0
    ? 'muted'
    : (onlineCount === enabledBots.length ? 'good' : (onlineCount > 0 ? 'warn' : 'bad'));

  const consoleNotice = consoleInfo.httpsUrl
    ? t(locale, '已检测到 HTTPS 控制台地址，点下方按钮可直接跳转。', 'HTTPS console URL detected. Tap below to open in browser.')
    : (consoleInfo.displayUrl
      ? t(locale, '本地 HTTP 控制台受协议限制无法直接跳转，请复制地址到手机浏览器打开，或在网页版插件详情进入。', 'Local HTTP console cannot open directly; copy the URL to your browser or open via DSH Web.')
      : t(locale, '控制台未启用，可在插件配置开启 console.enabled。', 'Console is disabled. Enable console.enabled in plugin settings.'));

  const entries = loadEntryPrefs(runtime);
  const enabledEntryKeys = ENTRY_DEFS.filter((def) => entries[def.key] === true).map((def) => def.key);
  const enabledEntryCount = enabledEntryKeys.length;
  const entriesExpanded = Boolean(runtime?.__dshGoEntriesExpanded);
  const firstBotId = bots[0]?.id || '';
  const summaryCaption = t(
    locale,
    '活跃会话 ' + sessionCount + ' · 待放行 ' + blockedItems.length,
    sessionCount + ' active chats · ' + blockedItems.length + ' blocked',
  );

  // 块 2（Bot管理）：机器人列表、白名单、控制台（文案短，窄屏不截断）
  const botsNavSubtitle = bots.length === 0
    ? t(locale, '尚未接入机器人', 'No bots configured')
    : t(locale, '共 ' + bots.length + ' 台 · ' + onlineCount + ' 台在线', bots.length + ' bots · ' + onlineCount + ' online');
  const allowNavSubtitle = blockedItems.length > 0
    ? t(locale, '待放行 ' + blockedItems.length + ' 条', blockedItems.length + ' pending')
    : t(locale, '暂无拦截记录', 'No blocked requests');
  const consoleNavSubtitle = consoleInfo.displayUrl
    ? truncate(consoleInfo.displayUrl, 120)
    : t(locale, '控制台未启用', 'Console disabled');

  const navItems = [
    {
      title: t(locale, '机器人列表', 'QQ Bots'),
      subtitle: truncate(botsNavSubtitle, 120),
      trailing: enabledBots.length > 0 ? onlineCount + '/' + enabledBots.length : t(locale, '未接入', 'None'),
      icon: 'bot',
      tone: onlineTone,
      action: { id: 'open-subpanel', args: { panel: BOTS_PANEL_ID } },
    },
    {
      title: t(locale, '白名单', 'Allowlist'),
      subtitle: truncate(allowNavSubtitle, 120),
      trailing: blockedItems.length > 0 ? t(locale, blockedItems.length + ' 条', String(blockedItems.length)) : t(locale, '暂无', '0'),
      icon: 'group',
      tone: blockedItems.length > 0 ? 'warn' : 'muted',
      action: { id: 'open-subpanel', args: { panel: ALLOWLIST_PANEL_ID } },
    },
    {
      title: t(locale, '控制台', 'Console'),
      subtitle: consoleNavSubtitle,
      trailing: consoleInfo.running
        ? t(locale, '运行中', 'Running')
        : (consoleInfo.enabled ? t(locale, '未就绪', 'Stopped') : t(locale, '已关闭', 'Off')),
      icon: 'globe',
      tone: consoleInfo.running ? 'good' : 'muted',
      action: { id: 'open-subpanel', args: { panel: CONSOLE_PANEL_ID } },
    },
  ];

  // 块 3（插件设置）：插件入口管理折叠头（纯 v1，点按展开/收起，不触发 v2 内层壳）
  const entryFoldItem = [
    {
      title: t(locale, '插件入口管理', 'Plugin Entries'),
      subtitle: entriesExpanded
        ? (entryNotice || t(locale, '点按勾选 · 至少保留 1 个', 'Tap to toggle · keep at least 1'))
        : t(locale, '已开启 ' + enabledEntryCount + '/' + ENTRY_DEFS.length + ' 个入口', enabledEntryCount + '/' + ENTRY_DEFS.length + ' entries on'),
      trailing: entriesExpanded ? t(locale, '收起', 'Hide') : t(locale, '展开', 'Open'),
      icon: entriesExpanded ? 'collapse' : 'expand',
      action: 'toggle-entries-fold',
    },
  ];

  const entriesHint = entryNotice || t(
    locale,
    '已开启 ' + enabledEntryCount + '/' + ENTRY_DEFS.length + ' 个入口（至少保留 1 个）。',
    enabledEntryCount + '/' + ENTRY_DEFS.length + ' entries enabled (keep at least 1).',
  );

  return {
    summary: {
      onlineValue: enabledBots.length > 0 ? onlineCount + '/' + enabledBots.length : '0',
      onlineTone,
      sessionsValue: String(sessionCount),
      blockedValue: String(blockedItems.length),
      blockedTone: blockedItems.length > 0 ? 'warn' : 'muted',
      caption: summaryCaption,
    },
    navItems,
    entryFoldItem,
    enabledEntryKeys,
    entriesHint,
    bots: botItems,
    blocked: blockedItems,
    consoleItems,
    consoleNotice,
    consoleNoticeTone: consoleInfo.httpsUrl ? 'good' : 'info',
    allowForm: {
      botId: firstBotId,
      kind: 'group',
      openid: '',
    },
    entries,
  };
}

function buildConsoleActionItems(consoleInfo, locale, { includeRefresh = true, primaryStyle = true } = {}) {
  const items = [];
  if (consoleInfo.httpsUrl) {
    items.push({
      label: t(locale, '打开控制台', 'Open Console'),
      action: 'open-console',
      icon: 'external',
      ...(primaryStyle ? { style: 'primary' } : {}),
    });
    items.push({
      label: t(locale, '复制地址', 'Copy URL'),
      action: 'copy-console',
      icon: 'copy',
    });
  } else if (consoleInfo.displayUrl) {
    items.push({
      label: t(locale, '复制控制台地址', 'Copy Console URL'),
      action: 'copy-console',
      icon: 'copy',
      ...(primaryStyle ? { style: 'primary' } : {}),
    });
  }
  if (includeRefresh) {
    items.push({
      label: t(locale, '刷新状态', 'Refresh'),
      action: 'refresh',
      icon: 'refresh',
      ...(primaryStyle && items.length === 0 ? { style: 'primary' } : {}),
    });
  }
  return items;
}

function buildMetricsRow(locale) {
  return {
    type: 'row',
    children: [
      {
        type: 'metric',
        label: t(locale, '在线机器人', 'Online Bots'),
        value: { $: 'data.summary.onlineValue' },
        tone: { $: 'data.summary.onlineTone' },
      },
      {
        type: 'metric',
        label: t(locale, '活跃会话', 'Active Chats'),
        value: { $: 'data.summary.sessionsValue' },
      },
      {
        type: 'metric',
        label: t(locale, '待放行', 'Blocked'),
        value: { $: 'data.summary.blockedValue' },
        tone: { $: 'data.summary.blockedTone' },
      },
    ],
  };
}

/** 构造纯 v1 原生面板视图（兼容旧版 dsh-go App）。 */
function buildPanelViewV1(runtime, locale) {
  const consoleInfo = resolveConsoleEndpoint(runtime);
  return {
    type: 'stack',
    children: [
      buildMetricsRow(locale),
      {
        type: 'text',
        text: t(locale, '**机器人列表**（点按可启停）', '**Bots** (tap to start or stop)'),
        tone: 'muted',
      },
      {
        type: 'list',
        items: { $: 'data.bots' },
      },
      {
        type: 'text',
        text: t(locale, '**最近拦截（点按一键放行）**', '**Recently Blocked** (tap to allow)'),
        tone: 'muted',
      },
      {
        type: 'list',
        items: { $: 'data.blocked' },
      },
      {
        type: 'text',
        text: t(locale, '**Web 控制台**', '**Web Console**'),
        tone: 'muted',
      },
      {
        type: 'keyValue',
        items: { $: 'data.consoleItems' },
      },
      {
        type: 'callout',
        text: { $: 'data.consoleNotice' },
        tone: { $: 'data.consoleNoticeTone' },
      },
      {
        type: 'actions',
        items: buildConsoleActionItems(consoleInfo, locale),
      },
    ],
  };
}

/** 构造旧版 App 降级主导航页（纯 v1）。 */
function buildHubPanelViewV1(locale) {
  return {
    type: 'stack',
    children: [
      buildMetricsRow(locale),
      { type: 'text', text: t(locale, 'Bot管理', 'Bot Management'), tone: 'muted' },
      { type: 'list', items: { $: 'data.navItems' } },
      {
        type: 'text',
        text: t(
          locale,
          'QQBot Buddy v' + VERSION + ' · ' + PLUGIN_AUTHOR + ' · ' + PLUGIN_REPO_SHORT,
          'QQBot Buddy v' + VERSION + ' · ' + PLUGIN_AUTHOR + ' · ' + PLUGIN_REPO_SHORT,
        ),
        tone: 'muted',
      },
    ],
  };
}

/** 构造主页面视图（r4 三块结构 + 顶部 tinted Bot 状态总览卡 + 底部居中作者与仓库小字）。 */
function buildHubPanelViewV2(locale) {
  return {
    v: 2,
    type: 'stack',
    accent: 'app',
    style: { gap: 'M' },
    children: [
      // 块 1：Bot 状态总览卡（主题浅底 tinted 卡片，大字在线数 + 活跃会话/待放行，不折行不截断）
      {
        type: 'stack',
        style: { card: 'tinted', padding: 'M', gap: 'S' },
        children: [
          {
            type: 'metric',
            label: t(locale, 'QQBot 机器人总览', 'QQBot Overview'),
            value: { $: 'data.summary.onlineValue' },
            tone: { $: 'data.summary.onlineTone' },
            caption: { $: 'data.summary.caption' },
          },
        ],
      },
      // 块 2（Bot管理）：机器人列表、白名单、控制台
      {
        type: 'text',
        text: t(locale, 'Bot管理', 'Bot Management'),
        tone: 'muted',
        style: { size: 'caption' },
      },
      {
        type: 'list',
        items: { $: 'data.navItems' },
      },
      // 块 3（插件设置）：插件入口管理（点开可展开，原生开关）
      {
        type: 'text',
        text: t(locale, '插件设置', 'Plugin Settings'),
        tone: 'muted',
        style: { size: 'caption' },
      },
      {
        type: 'collapsible',
        label: t(locale, '插件入口管理', 'Plugin Entries'),
        expanded: false,
        children: [
          {
            type: 'text',
            text: { $: 'data.entriesHint' },
            tone: 'muted',
            style: { size: 'caption' },
          },
          ...ENTRY_DEFS.map((def) => ({
            type: 'toggle',
            label: t(locale, def.zh, def.en),
            bind: 'data.entries.' + def.key,
            onChange: 'toggle-entry',
          })),
          {
            type: 'actions',
            items: [
              {
                label: t(locale, '全部开启', 'Enable All'),
                action: 'reset-entries',
                icon: 'refresh',
              },
              {
                label: t(locale, '仅保留常用', 'Keep Essentials'),
                action: 'essential-entries',
                icon: 'star',
              },
            ],
          },
        ],
      },
      // 界面底部：居中淡色小字标明版本、作者与仓库（每行精简长度避免单词断行）
      {
        type: 'spacer',
        size: 'S',
      },
      {
        type: 'text',
        text: 'QQBot Buddy v' + VERSION + ' · ' + PLUGIN_AUTHOR,
        tone: 'muted',
        style: { size: 'caption', align: 'center' },
      },
      {
        type: 'text',
        text: PLUGIN_REPO_SHORT,
        tone: 'muted',
        style: { size: 'caption', align: 'center' },
      },
    ],
  };
}

/** 构造独立子页：机器人列表（qqbot-bots，纯 v1 零多余内框）。 */
export function buildBotsPanelView(runtime, caps) {
  const locale = caps?.locale || 'zh-CN';
  const bots = collectBots(runtime);
  const enabledCount = bots.filter((b) => b.enabled).length;
  const consoleInfo = resolveConsoleEndpoint(runtime);

  const actions = [];
  if (bots.length === 0) {
    if (consoleInfo.httpsUrl) {
      actions.push({ label: t(locale, '打开控制台', 'Open Console'), action: 'open-console', icon: 'external', style: 'primary' });
    } else if (consoleInfo.displayUrl) {
      actions.push({ label: t(locale, '复制控制台地址', 'Copy Console URL'), action: 'copy-console', icon: 'copy', style: 'primary' });
    }
  } else if (enabledCount > 0) {
    actions.push({ label: t(locale, '全部重启', 'Restart All'), action: 'restart-all', icon: 'restart', style: 'primary' });
  }
  actions.push({ label: t(locale, '刷新状态', 'Refresh'), action: 'refresh', icon: 'refresh' });

  if (bots.length === 0) {
    return {
      type: 'stack',
      children: [
        {
          type: 'callout',
          text: t(locale, '还没有接入 QQ 机器人，请在 Web 控制台扫码或手动接入第一台机器人。', 'No QQ bots yet. Open the Web Console to add your first bot.'),
          tone: 'info',
        },
        { type: 'actions', items: actions },
      ],
    };
  }

  return {
    type: 'stack',
    children: [
      { type: 'text', text: t(locale, '点按机器人行可快速启动或停止连接。', 'Tap a bot row to start or stop its connection.'), tone: 'muted' },
      { type: 'list', items: { $: 'data.bots' } },
      { type: 'actions', items: actions },
    ],
  };
}

/** 构造独立子页：白名单与拦截（qqbot-allowlist）。 */
export function buildAllowlistPanelView(runtime, caps) {
  const locale = caps?.locale || 'zh-CN';
  const bots = collectBots(runtime);
  const consoleInfo = resolveConsoleEndpoint(runtime);
  const v2 = supportsV2Panel(caps);

  if (bots.length === 0) {
    const actions = [];
    if (consoleInfo.httpsUrl) {
      actions.push({ label: t(locale, '打开控制台', 'Open Console'), action: 'open-console', icon: 'external', style: 'primary' });
    } else if (consoleInfo.displayUrl) {
      actions.push({ label: t(locale, '复制控制台地址', 'Copy Console URL'), action: 'copy-console', icon: 'copy', style: 'primary' });
    }
    actions.push({ label: t(locale, '刷新状态', 'Refresh'), action: 'refresh', icon: 'refresh' });
    return {
      type: 'stack',
      children: [
        {
          type: 'callout',
          text: t(locale, '接入机器人后可在此一键放行拦截记录，或按群 / 私聊 OpenID 手动添加白名单。', 'Add a bot first to approve blocked requests or add group/DM OpenIDs here.'),
          tone: 'info',
        },
        { type: 'actions', items: actions },
      ],
    };
  }

  if (!v2) {
    return {
      type: 'stack',
      children: [
        { type: 'text', text: t(locale, '最近拦截（点按一键放行）', 'Recently Blocked (tap to allow)'), tone: 'muted' },
        { type: 'list', items: { $: 'data.blocked' } },
        { type: 'actions', items: [{ label: t(locale, '刷新状态', 'Refresh'), action: 'refresh', icon: 'refresh' }] },
      ],
    };
  }

  const botOptions = bots.slice(0, MAX_BOTS).map((b) => ({
    label: truncate(b.name, 40),
    value: b.id,
  }));

  return {
    v: 2,
    type: 'stack',
    accent: 'app',
    style: { gap: 'M' },
    children: [
      {
        type: 'text',
        text: t(locale, '最近拦截（点按一键放行）', 'Recently Blocked (tap to allow)'),
        tone: 'muted',
        style: { size: 'caption' },
      },
      {
        type: 'list',
        items: { $: 'data.blocked' },
      },
      {
        type: 'divider',
      },
      {
        type: 'form',
        label: t(locale, '手动添加白名单', 'Add to Allowlist'),
        submit: 'add-allowlist',
        submitLabel: t(locale, '加入白名单', 'Allow'),
        children: [
          {
            type: 'select',
            label: t(locale, '所属机器人', 'Bot'),
            bind: 'data.allowForm.botId',
            options: botOptions,
          },
          {
            type: 'segmented',
            label: t(locale, '会话类型', 'Chat Type'),
            bind: 'data.allowForm.kind',
            options: [
              { label: t(locale, '群聊', 'Group'), value: 'group' },
              { label: t(locale, '私聊', 'DM'), value: 'c2c' },
            ],
          },
          {
            type: 'textField',
            label: 'OpenID',
            bind: 'data.allowForm.openid',
            placeholder: t(locale, '粘贴群或用户的 OpenID', 'Paste group or user OpenID'),
            required: true,
            minLength: 4,
            maxLength: 128,
          },
        ],
      },
    ],
  };
}

/** 构造独立子页：控制台（qqbot-console，纯 v1 无多余内框）。 */
export function buildConsolePanelView(runtime, caps) {
  const locale = caps?.locale || 'zh-CN';
  const consoleInfo = resolveConsoleEndpoint(runtime);

  const consoleActions = buildConsoleActionItems(consoleInfo, locale, { includeRefresh: true, primaryStyle: true });
  if (consoleActions.length < 4) {
    consoleActions.push({
      label: t(locale, '项目仓库', 'GitHub Repo'),
      action: 'open-repo',
      icon: 'external',
    });
  }

  return {
    type: 'stack',
    children: [
      { type: 'keyValue', items: { $: 'data.consoleItems' } },
      { type: 'callout', text: { $: 'data.consoleNotice' }, tone: { $: 'data.consoleNoticeTone' } },
      { type: 'actions', items: consoleActions },
    ],
  };
}

/** 构造原生主面板视图（按 App 能力自动选 v2 三块结构或 v1 兼容版）。 */
export function buildPanelView(_runtime, caps) {
  const locale = caps?.locale || 'zh-CN';
  return supportsV2Panel(caps)
    ? buildHubPanelViewV2(locale)
    : buildHubPanelViewV1(locale);
}

/** 构造总览卡片视图（overview.cards，纯 v1 紧凑结构，≤ 16 KiB / 40 节点）。 */
export function buildOverviewCardView(runtime, caps) {
  const locale = caps?.locale || 'zh-CN';
  const consoleInfo = resolveConsoleEndpoint(runtime);
  const actions = [
    {
      label: t(locale, '打开管理面板', 'Open Panel'),
      action: 'open-panel',
      icon: 'panel',
      style: 'primary',
    },
    ...(consoleInfo.httpsUrl
      ? [{ label: t(locale, '打开控制台', 'Open Console'), action: 'open-console', icon: 'external' }]
      : (consoleInfo.displayUrl
        ? [{ label: t(locale, '复制控制台', 'Copy Console'), action: 'copy-console', icon: 'copy' }]
        : [])),
  ];
  return {
    type: 'stack',
    children: [
      buildMetricsRow(locale),
      {
        type: 'actions',
        items: actions,
      },
    ],
  };
}

function subscribeRuntime(runtime, push) {
  let disposed = false;
  let timer = null;
  let pending = null;

  const flush = () => {
    if (disposed) return;
    try { push(); } catch { /* 容错：避免推流异常触发违规 */ }
  };

  const schedule = () => {
    if (disposed || pending) return;
    pending = setTimeout(() => {
      pending = null;
      flush();
    }, 120);
    if (typeof pending.unref === 'function') pending.unref();
  };

  const off = runtime?.events && typeof runtime.events.on === 'function'
    ? runtime.events.on('*', schedule)
    : null;

  timer = setInterval(flush, POLL_MS);
  if (typeof timer.unref === 'function') timer.unref();

  // 订阅时立刻推送首帧完整数据
  flush();

  return () => {
    disposed = true;
    if (pending) { clearTimeout(pending); pending = null; }
    if (timer) { clearInterval(timer); timer = null; }
    if (typeof off === 'function') {
      try { off(); } catch { /* ignore */ }
    }
  };
}

async function runToggleBot(runtime, botId, next, locale, withToast = (e, msg) => ({ ...e, toast: truncate(msg, 40) })) {
  const bot = runtime?.config?.getBot?.(botId);
  if (!bot) {
    return withToast({}, t(locale, '找不到该机器人', 'Bot not found'));
  }
  const actionName = next === 'stop' ? 'stop-bot' : 'start-bot';
  if (runtime?.actions && typeof runtime.actions.run === 'function') {
    await runtime.actions.run(actionName, { botId });
  } else if (runtime?.host) {
    if (next === 'stop') {
      const instance = runtime.host.runtimeOf?.(botId);
      if (instance) await instance.dispose();
    } else {
      const instance = runtime.host.ensureRuntime?.(botId, { enabledOnly: true });
      if (!instance) throw new Error(t(locale, '机器人已停用', 'Bot is disabled'));
      const ok = await instance.start();
      if (!ok) throw new Error(instance.lastError || t(locale, '启动失败', 'Failed to start'));
    }
  } else {
    throw new Error(t(locale, '机器人宿主尚未就绪', 'Bot host unavailable'));
  }
  const doneText = next === 'stop'
    ? t(locale, '已停止「' + bot.name + '」', 'Stopped ' + bot.name)
    : t(locale, '已启动「' + bot.name + '」', 'Started ' + bot.name);
  return withToast({ patch: buildPanelData(runtime, locale) }, doneText);
}

async function runAllowAccess(runtime, { botId, kind, openid }, locale, logger, withToast = (e, msg) => ({ ...e, toast: truncate(msg, 40) })) {
  if (!botId || !kind || !openid) {
    return withToast({}, t(locale, '请填写完整的机器人与 OpenID', 'Bot and OpenID are required'));
  }
  if (openid.length > 128 || !/^[A-Za-z0-9_-]+$/.test(openid)) {
    return withToast({}, t(locale, 'OpenID 格式不正确', 'Invalid OpenID format'));
  }
  try {
    if (!runtime?.actions || typeof runtime.actions.run !== 'function') {
      return withToast({}, t(locale, '当前环境不支持放行', 'Action unavailable'));
    }
    await runtime.actions.run('access-allow', { botId, kind, openid });
    return withToast({ patch: buildPanelData(runtime, locale) }, t(locale, '已加入白名单', 'Added to allowlist'));
  } catch (err) {
    logger?.warn?.('dsh-go 放行白名单失败: ' + (err?.message || String(err)));
    return withToast({ patch: buildPanelData(runtime, locale) }, t(locale, '放行失败，请检查机器人状态', 'Failed to allow'));
  }
}

function makeConsoleActions(runtime, withToast) {
  return {
    'open-console': (_scope, event) => {
      const locale = event?.locale || 'zh-CN';
      const info = resolveConsoleEndpoint(runtime);
      if (info.httpsUrl) {
        return { link: info.httpsUrl };
      }
      if (info.displayUrl) {
        // dsh-go App 的 CopyEffect 自带「已复制」原生提示，无需重复发 toast 触发频率限制
        return { copy: info.displayUrl };
      }
      return withToast({}, t(locale, '控制台未启用', 'Console is disabled'));
    },
    'copy-console': (_scope, event) => {
      const locale = event?.locale || 'zh-CN';
      const info = resolveConsoleEndpoint(runtime);
      const url = info.httpsUrl || info.displayUrl;
      if (!url) {
        return withToast({}, t(locale, '控制台未启用', 'Console is disabled'));
      }
      return { copy: url };
    },
  };
}

/**
 * 挂载 dsh-go 原生适配（仅当宿主存在 dshGo 桥接服务时激活）。
 * @returns {boolean} 是否成功注册注入回调
 */
export function attachDshGo({ ctx, runtime, logger, toastCooldownMs = TOAST_COOLDOWN_MS } = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return false;

  ctx.inject(['dshGo'], (goCtx) => {
    const dshGo = goCtx?.dshGo;
    if (!dshGo || typeof dshGo.strip !== 'function' || typeof dshGo.panel !== 'function') return;

    // dsh-go App 侧限制单插件每 2 秒至多 1 条 toast；这里加 2.6 秒冷却，彻底杜绝「提示太频繁」诊断。
    let lastToastAt = 0;
    function withToast(effect, text) {
      const now = Date.now();
      if (text && (toastCooldownMs <= 0 || now - lastToastAt >= toastCooldownMs)) {
        lastToastAt = now;
        return { ...effect, toast: truncate(text, 40) };
      }
      return effect;
    }

    const consoleActions = makeConsoleActions(runtime, withToast);
    const openPanelHandler = () => ({ open: 'panel:' + PANEL_ID });
    /** key -> disposer[]（动态挂载与卸载非流式可开关入口）。 */
    const activeEntries = new Map();
    /** 活跃的状态条推送函数集合（关闭状态条时改推空文本而非销毁订阅，避免触发 not-found 诊断）。 */
    const stripPushers = new Set();
    const coreDisposers = [];

    function pushAllStrips() {
      for (const push of stripPushers) {
        try { push(); } catch { /* ignore */ }
      }
    }

    function registerEntry(def) {
      if (def.kind === 'strip') {
        pushAllStrips();
        return;
      }
      if (activeEntries.has(def.key)) return;
      const cleanups = [];
      try {
        if (def.kind === 'overviewCard') {
          if (typeof dshGo.overviewCard === 'function') {
            const c = dshGo.overviewCard(def.id, {
              view: (_scope, caps) => buildOverviewCardView(runtime, caps),
              data: (_scope, emit, caps) => {
                const locale = caps?.locale || 'zh-CN';
                return subscribeRuntime(runtime, () => emit(buildPanelData(runtime, locale)));
              },
              actions: {
                'open-panel': openPanelHandler,
                ...consoleActions,
              },
            });
            if (typeof c === 'function') cleanups.push(c);
          }
        } else if (typeof dshGo.on === 'function') {
          const c = dshGo.on(def.id, openPanelHandler);
          if (typeof c === 'function') cleanups.push(c);
        }
        if (cleanups.length > 0) activeEntries.set(def.key, cleanups);
      } catch (err) {
        logger?.warn?.('注册 dsh-go 入口失败 (' + def.id + '): ' + (err?.message || String(err)));
      }
    }

    function unregisterEntry(key) {
      if (key === 'strip') {
        pushAllStrips();
        return;
      }
      const cleanups = activeEntries.get(key);
      if (!cleanups) return;
      activeEntries.delete(key);
      for (const fn of cleanups) {
        try { fn(); } catch { /* ignore */ }
      }
    }

    function syncEntries(prefs) {
      for (const def of ENTRY_DEFS) {
        if (prefs[def.key] !== false) registerEntry(def);
        else unregisterEntry(def.key);
      }
    }

    try {
      // 状态条始终保持注册；由 buildStripData 按 entries.strip 推文案或空串平滑显隐，避免关闭时触发 /runtime/qqbot-strip not-found。
      const cancelStrip = dshGo.strip(STRIP_ID, (_scope, emit, caps) => {
        const locale = caps?.locale || 'zh-CN';
        const push = () => emit(buildStripData(runtime, locale));
        stripPushers.add(push);
        const stopSub = subscribeRuntime(runtime, push);
        return () => {
          stripPushers.delete(push);
          stopSub();
        };
      });
      if (typeof cancelStrip === 'function') coreDisposers.push(cancelStrip);
      if (typeof dshGo.on === 'function') {
        const cancelStripTap = dshGo.on(STRIP_ID, openPanelHandler);
        if (typeof cancelStripTap === 'function') coreDisposers.push(cancelStripTap);
      }

      const panelData = (_scope, emit, caps) => {
        const locale = caps?.locale || 'zh-CN';
        return subscribeRuntime(runtime, () => emit(buildPanelData(runtime, locale)));
      };

      const sharedPanelActions = {
        'open-subpanel': (_scope, event) => {
          const target = typeof event?.value?.panel === 'string' ? event.value.panel.trim() : '';
          if (SUB_PANEL_IDS.has(target)) return { open: 'panel:' + target };
          return { open: 'panel:' + PANEL_ID };
        },
        'toggle-bot': (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          const botId = typeof event?.value?.botId === 'string' ? event.value.botId.trim() : '';
          const next = event?.value?.next === 'stop' ? 'stop' : 'start';
          if (!botId) {
            return withToast({}, t(locale, '缺少机器人标识', 'Missing bot id'));
          }
          const label = next === 'stop'
            ? t(locale, '正在停止机器人', 'Stopping bot')
            : t(locale, '正在启动机器人', 'Starting bot');
          return {
            pending: { label: truncate(label, 16), timeoutMs: DEFERRED_TIMEOUT_MS },
            result: async (signal) => {
              if (signal?.aborted) return null;
              try {
                return await runToggleBot(runtime, botId, next, locale, withToast);
              } catch (err) {
                const msg = err && err.message ? err.message : t(locale, '操作失败', 'Action failed');
                logger?.warn?.('dsh-go 启停机器人失败: ' + msg);
                return withToast(
                  { patch: buildPanelData(runtime, locale) },
                  t(locale, '操作失败，请稍后重试', 'Action failed; try again'),
                );
              }
            },
          };
        },
        'restart-all': (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          return {
            pending: {
              label: truncate(t(locale, '正在重启机器人', 'Restarting bots'), 16),
              timeoutMs: RESTART_ALL_TIMEOUT_MS,
            },
            result: async (signal) => {
              if (signal?.aborted) return null;
              try {
                if (!runtime?.actions || typeof runtime.actions.run !== 'function') {
                  return withToast({}, t(locale, '当前环境不支持重启', 'Restart unavailable'));
                }
                const res = await runtime.actions.run('restart-bots', { all: true });
                const ok = res?.ok !== false;
                return withToast(
                  { patch: buildPanelData(runtime, locale) },
                  ok
                    ? t(locale, '已重启所有启用的机器人', 'Restarted enabled bots')
                    : t(locale, '部分机器人重启失败', 'Some bots failed to restart'),
                );
              } catch (err) {
                logger?.warn?.('dsh-go 全部重启失败: ' + (err?.message || String(err)));
                return withToast(
                  { patch: buildPanelData(runtime, locale) },
                  t(locale, '重启失败，请稍后重试', 'Restart failed'),
                );
              }
            },
          };
        },
        'allow-access': async (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          const botId = typeof event?.value?.botId === 'string' ? event.value.botId.trim() : '';
          const kind = event?.value?.kind === 'group' ? 'group' : (event?.value?.kind === 'c2c' ? 'c2c' : '');
          const openid = typeof event?.value?.openid === 'string' ? event.value.openid.trim() : '';
          return runAllowAccess(runtime, { botId, kind, openid }, locale, logger, withToast);
        },
        'add-allowlist': async (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          const values = event?.value?.values && typeof event.value.values === 'object' ? event.value.values : {};
          const bots = collectBots(runtime);
          const rawBotId = typeof values['data.allowForm.botId'] === 'string' ? values['data.allowForm.botId'].trim() : '';
          const botId = rawBotId || bots[0]?.id || '';
          const kind = values['data.allowForm.kind'] === 'c2c' ? 'c2c' : 'group';
          const openid = typeof values['data.allowForm.openid'] === 'string' ? values['data.allowForm.openid'].trim() : '';
          return runAllowAccess(runtime, { botId, kind, openid }, locale, logger, withToast);
        },
        'open-repo': () => ({ link: PLUGIN_REPO_URL }),
        'toggle-entries-fold': (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          if (runtime && typeof runtime === 'object') {
            runtime.__dshGoEntriesExpanded = !runtime.__dshGoEntriesExpanded;
          }
          return {
            refresh: true,
            patch: buildPanelData(runtime, locale),
          };
        },
        // 纯 v1 options(multi: true) 入口多选回调（强制至少保留 1 个入口）
        'set-entries': (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          const rawValues = Array.isArray(event?.value?.values) ? event.value.values : [];
          const picked = new Set(rawValues.filter((k) => typeof k === 'string' && ENTRY_KEY_SET.has(k)));
          if (picked.size === 0) {
            const notice = t(locale, '规范要求至少保留 1 个快捷入口', 'Keep at least 1 entry enabled');
            return withToast(
              { refresh: true, patch: buildPanelData(runtime, locale, { entryNotice: notice }) },
              notice,
            );
          }
          const next = {};
          for (const def of ENTRY_DEFS) next[def.key] = picked.has(def.key);
          const updated = saveEntryPrefs(runtime, next);
          syncEntries(updated);
          return { patch: buildPanelData(runtime, locale) };
        },
        // 兼容 v2 toggle onChange：无用户手势权限，严格只返回 patch（不返回 toast），并强制至少保留 1 个开启入口。
        'toggle-entry': (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          const bindPath = typeof event?.value?.bind === 'string' ? event.value.bind : '';
          const key = bindPath.startsWith('data.entries.') ? bindPath.slice('data.entries.'.length) : '';
          if (!ENTRY_KEY_SET.has(key)) return { patch: buildPanelData(runtime, locale) };
          const current = loadEntryPrefs(runtime);
          const nextVal = Boolean(event?.value?.value);
          if (!nextVal && current[key] === true && countEnabledEntries(current) <= 1) {
            return {
              patch: buildPanelData(runtime, locale, {
                entryNotice: t(locale, '规范要求至少保留 1 个快捷入口，无法关闭最后一项。', 'At least 1 entry must stay enabled.'),
              }),
            };
          }
          const updated = saveEntryPrefs(runtime, { ...current, [key]: nextVal });
          syncEntries(updated);
          return { patch: buildPanelData(runtime, locale) };
        },
        'reset-entries': (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          const updated = saveEntryPrefs(runtime, defaultEntryPrefs());
          syncEntries(updated);
          return withToast(
            { patch: buildPanelData(runtime, locale) },
            t(locale, '已开启全部入口', 'All entries enabled'),
          );
        },
        'essential-entries': (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          const updated = saveEntryPrefs(runtime, { ...ESSENTIAL_ENTRY_PREFS });
          syncEntries(updated);
          return withToast(
            { patch: buildPanelData(runtime, locale) },
            t(locale, '已切换为仅保留常用入口', 'Kept essential entries'),
          );
        },
        ...consoleActions,
        refresh: (_scope, event) => {
          const locale = event?.locale || 'zh-CN';
          return withToast(
            {
              refresh: true,
              patch: buildPanelData(runtime, locale),
            },
            t(locale, '状态已刷新', 'Status refreshed'),
          );
        },
      };

      const panelSpecs = [
        [PANEL_ID, (caps) => buildPanelView(runtime, caps)],
        [BOTS_PANEL_ID, (caps) => buildBotsPanelView(runtime, caps)],
        [ALLOWLIST_PANEL_ID, (caps) => buildAllowlistPanelView(runtime, caps)],
        [CONSOLE_PANEL_ID, (caps) => buildConsolePanelView(runtime, caps)],
      ];
      for (const [id, viewFn] of panelSpecs) {
        const cancel = dshGo.panel(id, {
          view: (_scope, caps) => viewFn(caps),
          data: panelData,
          actions: sharedPanelActions,
        });
        if (typeof cancel === 'function') coreDisposers.push(cancel);
      }

      // 按已保存的入口开关初始化各入口注册
      syncEntries(loadEntryPrefs(runtime));

      if (typeof goCtx.effect === 'function') {
        goCtx.effect(() => () => {
          for (const key of [...activeEntries.keys()]) unregisterEntry(key);
          for (const dispose of coreDisposers) {
            try { dispose(); } catch { /* ignore */ }
          }
        });
      }
      logger?.info?.('已挂载 dsh-go 原生面板与可开关快捷入口');
    } catch (err) {
      logger?.warn?.('挂载 dsh-go 原生适配失败: ' + (err?.message || String(err)));
    }
  });

  return true;
}

export default attachDshGo;
