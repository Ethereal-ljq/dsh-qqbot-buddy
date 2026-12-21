/** 控制台导航。桌面折叠偏好与手机临时开关独立，切换时保持当前页面挂载。 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { botHomePath, currentQuery, navigate, useBotHomeId, useRouteQuery, routeOf, NAV_GROUPS, type RouteDef } from '../router';
import { confirmDiscard } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { BotAvatar } from './BotAvatar';
import { Mark } from './Mark';
import { StatusDot } from './Status';
import { NiceSelect } from './NiceSelect';
import { ThemeSwitch } from './ThemeSwitch';

const NAV_KEY = 'qqbot.console.sidebar';
const NAV_ICONS: Record<string, string> = {
  '/overview': 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  '/bots': 'M4 6h16v13H4zM12 3v3M8 11v3m8-3v3M2 11v3m20-3v3',
  '/conversations': 'M3 4h14v11H8l-5 4zM8 9h4M20 8h1v13l-4-3h-6',
  '/logs': 'M2 12h5l3-8 4 16 3-8h5',
  '/profiles': 'M3 6h7m4 0h7M3 18h11m4 0h3M3 12h2m4 0h12M10 4h4v4h-4zM5 10h4v4H5zM14 16h4v4h-4z',
  '/models': 'M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5m-9 5v10',
  '/tools': 'M14 3l1.8 5.2L21 10l-5.2 1.8L14 17l-1.8-5.2L7 10l5.2-1.8zM5 14v7m-3-3.5h6',
  '/tasks': 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2',
  '/knowledge': 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14',
  '/memory': 'M12 3a9 9 0 1 1-8 5M2 4v5h5m5-2v6l4 2',
  '/members': 'M15 21v-2a6 6 0 0 0-12 0v2m6-10a4 4 0 1 0 0-8 4 4 0 0 0 0 8m7-7q6 3 0 7m1 3q5 1 5 7',
  '/personas': 'M2 4h20v16H2zM6 16q3-5 6 0m-1-6a2 2 0 1 1-4 0 2 2 0 1 1 4 0m4 0h4m-4 4h3',
  '/stickers': 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M8 14q4 5 8 0M9 9v1m6-1v1',
  '/system': 'M12 2l3 2h4l1 4 2 4-2 4-1 4h-4l-3 2-3-2H5l-1-4-2-4 2-4 1-4h4zM16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
};

function initialCollapse() {
  try {
    const value = localStorage.getItem(NAV_KEY);
    if (value === 'compact' || value === 'expanded') return value === 'compact';
  } catch { /* 禁用存储时仍可在当前窗口切换 */ }
  return null;
}

function NavItem({ route, active, onClick }: { route: RouteDef; active: boolean; onClick: () => void }) {
  return (
    <a
      href={'#' + route.path}
      className={'nav-item' + (active ? ' active' : '') + (route.pending ? ' pending' : '')}
      aria-current={active ? 'page' : undefined}
      aria-label={route.label}
      title={route.label}
      onClick={onClick}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={NAV_ICONS[route.path]} />
      </svg>
      <span className="nav-label">{route.label}</span>
      {route.pending ? <span className="nav-flag">待接入</span> : null}
    </a>
  );
}

export function Layout({ path, children }: { path: string; children: ReactNode }) {
  const {
    state, health, botId, setBotId, sse, loadingState, reloadState, signOut,
  } = useApp();
  const [navOpen, setNavOpen] = useState(false);
  const [preference, setPreference] = useState(initialCollapse);
  const [mobile, setMobile] = useState(() => matchMedia('(max-width: 960px)').matches);
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 1180px)').matches);
  const compact = !mobile && (preference ?? narrow);
  const toggle = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const route = routeOf(path);
  const homeId = useBotHomeId();
  const query = useRouteQuery();
  const conversationRoute = path === '/conversations';
  const requested = conversationRoute ? query.get('bot') : '';
  const selectedBot = homeId || requested || botId;
  const canFilter = route?.scope === 'filter' && !homeId;

  // 进入主页后侧栏的配置档等入口跟随目标机器人，返回列表或总览时还原原筛选。
  const previousFilter = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (homeId) {
      if (state?.bots.some(item => item.id === homeId)) {
        previousFilter.current ??= botId;
        if (homeId !== botId) setBotId(homeId);
      }
    } else if (previousFilter.current !== null) {
      const prior = previousFilter.current;
      previousFilter.current = null;
      if (path === '/bots' || path === '/overview') {
        setBotId(state?.bots.some(item => item.id === prior) ? prior : '');
      }
    }
  }, [path, homeId, botId, state, setBotId]);

  function toggleNavigation() {
    if (mobile) return setNavOpen(true);
    setPreference(!compact);
    try { localStorage.setItem(NAV_KEY, compact ? 'expanded' : 'compact'); } catch { /* 仅当前窗口 */ }
  }

  useEffect(() => {
    const phone = matchMedia('(max-width: 960px)');
    const tablet = matchMedia('(max-width: 1180px)');
    const resize = () => {
      setMobile(phone.matches);
      setNarrow(tablet.matches);
      setNavOpen(false);
    };
    phone.addEventListener('change', resize);
    tablet.addEventListener('change', resize);
    return () => {
      phone.removeEventListener('change', resize);
      tablet.removeEventListener('change', resize);
    };
  }, []);

  useEffect(() => {
    if (!navOpen) return;
    const opener = toggle.current;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setNavOpen(false);
    };
    document.addEventListener('keydown', escape);
    close.current?.focus();
    return () => {
      document.removeEventListener('keydown', escape);
      opener?.focus({ preventScroll: true });
    };
  }, [navOpen]);

  const version = health?.version || state?.version || '0.1.0';
  const consoleHost = state?.console.host || '127.0.0.1';
  const consolePort = state?.console.port || 6198;

  const botHostOnline = sse === 'live' && state?.runtime.online === true;

  useEffect(() => { setNavOpen(false); }, [path]);
  useEffect(() => {
    if (requested && requested !== botId && state?.bots.some(b => b.id === requested)) setBotId(requested);
    else if (route?.scope === 'bot' && !requested && !botId && state?.bots.length) setBotId(state.bots[0].id);
  }, [route, requested, botId, setBotId, state]);

  // "/" 聚焦当前页搜索框（pages 给搜索输入加 data-search-input）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (navOpen || event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      const search = document.querySelector<HTMLInputElement>('[data-search-input]');
      if (!search) return;
      event.preventDefault();
      search.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [navOpen]);

  const bots = state?.bots ?? [];
  const sseLabel = sse === 'live' ? '事件流实时' : sse === 'connecting' ? '事件流连接中' : '事件流断开 · 重连中';

  const actions = (
    <div className="console-actions">
      <ThemeSwitch />
      {state?.dshWeb?.url ? (
        <a
          className="btn btn-ghost btn-sm dsh-web-btn"
          href={state.dshWeb.url}
          target="_blank"
          rel="noreferrer"
          title="在新标签页打开 dsh Web，未登录时请使用宿主启动时提供的登录链接"
        >
          dsh Web ↗
        </a>
      ) : null}
      <button
        type="button"
        className={'btn btn-ghost btn-sm refresh-btn' + (loadingState ? ' busy' : '')}
        onClick={() => void reloadState()}
        disabled={loadingState}
        title="刷新全局快照"
      >
        {loadingState ? '刷新中…' : '刷新'}
      </button>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => { if (confirmDiscard('退出登录')) void signOut(); }}>退出</button>
    </div>
  );
  const toggleLabel = mobile ? '打开导航' : compact ? '展开侧栏' : '收起侧栏';

  return (
    <div className={'app' + (compact ? ' nav-compact' : '') + (navOpen ? ' nav-open' : '')}>
      <aside id="console-nav" className="sidebar" inert={mobile && !navOpen}>
        <div className="sidebar-head">
          <a className="brand" onClick={() => setNavOpen(false)} href="#/overview" aria-label="返回总览">
            <span className="brand-mark"><Mark size={19} /></span>
            <span className="brand-text">
              <span className="brand-name">QQBot Buddy</span>
              <span className="brand-sub">控制台 · 本机</span>
            </span>
          </a>
          {mobile && <button ref={close} type="button" className="icon-btn nav-close" aria-label="关闭导航" onClick={() => setNavOpen(false)}>×</button>}
        </div>

        <nav className="nav" aria-label="主导航">
          {NAV_GROUPS.map((group) => (
            <div className="nav-group" key={group.label}>
              <span className="nav-group-label">{group.label}</span>
              {group.items.map((item) => (
                <NavItem
                  key={item.path}
                  route={item}
                  active={route?.path === item.path}
                  onClick={() => setNavOpen(false)}
                />
              ))}
            </div>
          ))}
        </nav>

        {mobile && actions}
        <footer className="sidebar-foot">
          <div className="sf-line sf-host">
            <StatusDot tone={botHostOnline ? 'ok' : 'idle'} />
            <span>{sse !== 'live' || !state ? 'QQ 状态待同步' : botHostOnline ? 'QQ 已连接' : '暂无在线机器人'}</span>
          </div>
          <div className="sf-meta mono" title={consoleHost + ':' + consolePort}>Buddy v{version}</div>
        </footer>
      </aside>

      <button
        type="button"
        className="nav-scrim"
        aria-label="关闭导航遮罩"
        tabIndex={-1}
        onClick={() => setNavOpen(false)}
      />

      <div className="main" inert={navOpen}>
        <header className="topbar">
          <button
            type="button"
            className="icon-btn nav-toggle"
            ref={toggle}
            aria-label={toggleLabel}
            title={toggleLabel}
            aria-expanded={mobile ? navOpen : !compact}
            aria-controls="console-nav"
            onClick={toggleNavigation}
          >
            <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M3 6h18M3 12h18M3 18h18" />
            </svg>
          </button>

          <div className="crumb" aria-label="面包屑">
            <span className="crumb-group">{route?.group || '控制台'}</span>
            <span className="crumb-sep" aria-hidden="true">/</span>
            <span className="crumb-current">{route?.label || '未知页面'}</span>
            {route?.pending ? <span className="crumb-pending">待接入</span> : null}
          </div>

          <div className="topbar-right">
            {route?.scope === 'global' ? (
              <span className="scope-global-pill" title="当前页面为整机级配置，对所有机器人生效">
                <span className="scope-select-label">作用域</span>
                <span className="scope-global-val">整机全局</span>
              </span>
            ) : (
              <div className="scope-select">
                {selectedBot && bots.some(bot => bot.id === selectedBot) && <BotAvatar botId={selectedBot} />}
                <NiceSelect
                  ariaLabel={canFilter ? '筛选机器人' : '当前机器人'}
                  variant="ghost"
                  menuAlign="right"
                  menuMinWidth={190}
                  value={selectedBot}
                  options={[
                    ...((homeId || requested) && !bots.some(item => item.id === selectedBot)
                      ? [{ value: selectedBot, label: '未找到机器人', disabled: true }]
                      : []),
                    ...(canFilter ? [{ value: '', label: '全部机器人' }] : []),
                    ...bots.map((bot) => ({
                      value: bot.id,
                      label: bot.name,
                      badge: bot.enabled ? undefined : '已停用',
                    })),
                  ]}
                  onChange={(next) => {
                    if (conversationRoute) {
                      navigate(path + '?bot=' + encodeURIComponent(next));
                      return;
                    }
                    if (homeId) {
                      navigate(botHomePath(next, currentQuery().get('from') === 'overview'));
                      return;
                    }
                    if (confirmDiscard('切换到「' + (state?.bots.find(item => item.id === next)?.name ?? '全部机器人') + '」')) setBotId(next);
                  }}
                />
              </div>
            )}
            <a href="#/logs?tab=events" className={'sse-pill sse-' + sse} title={sseLabel + ' · 查看实时事件'}>
              <StatusDot tone={sse === 'live' ? 'ok' : sse === 'connecting' ? 'warn' : 'danger'} pulse={sse === 'live'} />
              <span className="sse-text">{sse === 'live' ? '已同步' : sse === 'connecting' ? '连接中' : '重连中'}</span>
            </a>
            {!mobile && actions}
          </div>
        </header>

        <main className="content" key={path}>{children}</main>
      </div>
    </div>
  );
}
