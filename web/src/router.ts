/**
 * router —— 极简 hash 路由与导航清单。
 *
 * 不引 react-router：hash 路由让控制台静态托管无需 SPA fallback 也能直达任意页面，
 * 对服务端只要求托管 web/dist 一个静态目录。
 */
import { useSyncExternalStore } from 'react';

export type RouteScope = 'global' | 'filter' | 'bot';

export interface RouteDef {
  path: string;
  label: string;
  group: string;
  /** 页面与顶栏机器人选择器的关系：global=整机全局只读、filter=支持全部/单机筛选、bot=必须选定单机。 */
  scope?: RouteScope;
  /** 页面能力尚未接入：导航里标灰并显示“待接入”。 */
  pending?: boolean;
}

export const DEFAULT_ROUTE = '/overview';

export const ROUTES: RouteDef[] = [
  { path: '/overview', label: '总览', group: '运行', scope: 'filter' },
  { path: '/bots', label: '机器人', group: '运行', scope: 'filter' },
  { path: '/conversations', label: '群聊与私聊', group: '运行', scope: 'bot' },
  { path: '/profiles', label: '配置档', group: '配置', scope: 'bot' },
  { path: '/permissions', label: '权限与角色', group: '配置', scope: 'bot' },
  { path: '/models', label: '模型', group: '配置', scope: 'bot' },
  { path: '/tools', label: '工具与技能', group: '配置', scope: 'bot' },
  { path: '/tasks', label: '定时任务', group: '自动化', scope: 'bot' },
  { path: '/knowledge', label: '知识库', group: '数据', scope: 'bot' },
  { path: '/memory', label: '记忆', group: '数据', scope: 'bot' },
  { path: '/members', label: '群友库', group: '数据', scope: 'bot' },
  { path: '/personas', label: '人格卡', group: '数据', scope: 'bot' },
  { path: '/stickers', label: '表情包', group: '数据', scope: 'bot' },
  { path: '/system', label: '系统设置', group: '系统', scope: 'global' },
  { path: '/logs', label: '日志与诊断', group: '系统', scope: 'filter' },
];

export interface NavGroup {
  label: string;
  items: RouteDef[];
}

/** 按 ROUTES 顺序分组，sidebar 直接消费。 */
export const NAV_GROUPS: NavGroup[] = (() => {
  const groups: NavGroup[] = [];
  for (const route of ROUTES) {
    let group = groups.find((item) => item.label === route.group);
    if (!group) {
      group = { label: route.group, items: [] };
      groups.push(group);
    }
    group.items.push(route);
  }
  return groups;
})();

const ROUTE_BY_PATH = new Map(ROUTES.map((route) => [route.path, route]));

export function routeOf(path: string): RouteDef | undefined {
  if (path === '/reports') return { path: '/tasks', label: '群日报', group: '自动化', scope: 'bot' };
  return ROUTE_BY_PATH.get(path);
}

/** 把 location.hash 归一成 /path；空值与未知形态回退默认路由语义。 */
export function normalizePath(raw: string): string {
  let value = raw || '';
  if (value.startsWith('#')) value = value.slice(1);
  if (!value.startsWith('/')) value = '/' + value;
  const [pathPart] = value.split('?');
  const path = pathPart.replace(/\/+$/, '');
  return path === '' ? '/' : path;
}

function readPath(): string {
  if (typeof window === 'undefined') return DEFAULT_ROUTE;
  const path = normalizePath(window.location.hash);
  return path === '/' ? DEFAULT_ROUTE : path;
}

// React 可能在 hashchange 到达前重新读取快照。只发布通过离页检查的地址。
let acceptedPath = readPath();
let acceptedQuery = currentQuery().toString();
let homeId = readHomeId();
let setup = readSetup();

function readSetup() {
  const mode = currentQuery().get('setup');
  if (acceptedPath !== '/bots') return '';
  if (mode === 'renew' && homeId) return 'renew';
  return mode === '1' ? 'setup' : '';
}

export function useBotSetup() {
  return useSyncExternalStore(subscribe, () => setup, () => '');
}

function readHomeId() {
  return acceptedPath === '/bots' ? currentQuery().get('detail') || '' : '';
}

export function useBotHomeId() {
  return useSyncExternalStore(subscribe, () => homeId, () => '');
}

export function botHomePath(id: string, overview = false) {
  return '/bots?detail=' + encodeURIComponent(id) + (overview ? '&from=overview' : '');
}
const listeners = new Set<() => void>();

// 只登记可读的作用域名称，不保存草稿内容。页面与嵌套编辑器可以同时有修改。
const drafts = new Map<symbol, string>();

export function confirmDiscard(action: string, retainedLabel?: string) {
  const leaving = [...drafts.values()].filter(label => label !== retainedLabel);
  if (!leaving.length) return true;
  return window.confirm(leaving.join('、') + '有未保存的修改。放弃修改并' + action + '？');
}

function guardUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

export function registerDraft(label: string) {
  const key = Symbol();
  drafts.set(key, label);
  window.addEventListener('beforeunload', guardUnload);
  return () => {
    drafts.delete(key);
    if (!drafts.size) window.removeEventListener('beforeunload', guardUnload);
  };
}

function onHashChange(event: HashChangeEvent) {
  if (event.newURL !== window.location.href) return;
  if (!confirmDiscard('离开当前页面')) {
    event.stopImmediatePropagation();
    window.history.replaceState(window.history.state, '', event.oldURL);
    return;
  }
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('hashchange', onHashChange, true);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('hashchange', onHashChange, true);
  };
}

function notify(): void {
  acceptedPath = readPath();
  acceptedQuery = currentQuery().toString();
  homeId = readHomeId();
  setup = readSetup();
  for (const listener of listeners) listener();
}

export function currentPath(): string {
  return readPath();
}

/** 读取 hash 中的查询参数（例如 #/logs?tab=denied → tab=denied）。 */
export function currentQuery(): URLSearchParams {
  if (typeof window === 'undefined') return new URLSearchParams();
  const raw = window.location.hash || '';
  const idx = raw.indexOf('?');
  return idx >= 0 ? new URLSearchParams(raw.slice(idx + 1)) : new URLSearchParams();
}

export function navigate(path: string, options: { replace?: boolean } = {}): void {
  const target = path.startsWith('/') ? path : '/' + path;
  const hash = '#' + target;
  if (window.location.hash === hash) return;
  if (options.replace) {
    const url = window.location.pathname + window.location.search + hash;
    window.history.replaceState(null, '', url);
    notify();
  } else {
    window.location.hash = hash;
  }
}

/** 订阅 hash 变化；SSR/首帧无 hash 时返回默认路由。 */
export function useRoutePath(): string {
  return useSyncExternalStore(subscribe, () => acceptedPath, () => DEFAULT_ROUTE);
}

export function useRouteQuery() {
  return new URLSearchParams(useSyncExternalStore(subscribe, () => acceptedQuery, () => ''));
}
