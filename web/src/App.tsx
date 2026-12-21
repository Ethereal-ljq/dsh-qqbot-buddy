/**
 * App —— 根组件：登录守卫、hash 路由分发、Layout 与 Toast 装配。
 */
import { Fragment, useEffect } from 'react';

import { Layout } from './components/Layout';
import { Mark } from './components/Mark';
import { ToastHost } from './components/Toast';
import { EmptyState } from './components/EmptyState';
import { BotsPage } from './pages/BotsPage';
import { ConversationsPage } from './pages/ConversationsPage';
import { KnowledgePage } from './pages/KnowledgePage';
import { LoginPage } from './pages/LoginPage';
import { LogsPage } from './pages/LogsPage';
import { MembersPage } from './pages/MembersPage';
import { MemoryPage } from './pages/MemoryPage';
import { ModelsPage } from './pages/ModelsPage';
import { OverviewPage } from './pages/OverviewPage';
import { PersonasPage } from './pages/PersonasPage';
import { ProfilesPage } from './pages/ProfilesPage';
import { TasksPage } from './pages/TasksPage';
import { ReportsPage } from './pages/ReportsPage';
import { StickersPage } from './pages/StickersPage';
import { SystemPage } from './pages/SystemPage';
import { ToolsPage } from './pages/ToolsPage';
import { navigate, routeOf, useRoutePath } from './router';
import { AppProvider, useApp } from './state/AppContext';

function Splash() {
  return (
    <div className="splash">
      <span className="splash-mark"><Mark size={30} /></span>
      <p className="splash-title">QQBot Buddy 控制台</p>
      <p className="splash-desc mono">正在确认会话…</p>
      <span className="splash-bar" aria-hidden="true" />
    </div>
  );
}

function NotFound({ path }: { path: string }) {
  return (
    <div className="page">
      <section className="panel">
        <div className="panel-pad">
          <EmptyState
            title="页面不存在"
            description={<span>路由 <code className="inline-code mono">{path}</code> 没有对应页面；左侧导航可回到已开放的功能。</span>}
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/overview')}>返回总览</button>}
          />
        </div>
      </section>
    </div>
  );
}

/** 旧路由兼容：/settings 已拆解，进页面后重定向。 */
function Redirect({ to }: { to: string }) {
  useEffect(() => { navigate(to, { replace: true }); }, [to]);
  return null;
}

function renderRoute(path: string) {
  switch (path) {
    case '/overview': return <OverviewPage />;
    case '/bots': return <BotsPage />;
    case '/conversations': return <ConversationsPage />;
    case '/permissions': return <ConversationsPage permissions />;
    case '/profiles': return <ProfilesPage />;
    case '/models': return <ModelsPage />;
    // 旧「设置」页已拆掉：全局项进模型页语音 tab，机器人项进机器人详情，其余归配置档页。
    case '/settings': return <Redirect to="/profiles" />;
    case '/tools': return <ToolsPage />;
    case '/tasks': return <TasksPage />;
    case '/reports': return <ReportsPage />;
    case '/knowledge': return <KnowledgePage />;
    case '/memory': return <MemoryPage />;
    case '/members': return <MembersPage />;
    case '/personas': return <PersonasPage />;
    case '/stickers': return <StickersPage />;
    case '/system': return <SystemPage />;
    case '/logs': return <LogsPage />;
    // 审计日志已并入「日志与诊断 → 变更审计」，旧链接自动重定向
    case '/audit': return <Redirect to="/logs?tab=audit" />;
    default: return <NotFound path={path} />;
  }
}

function Shell() {
  const path = useRoutePath();
  const { auth, botId } = useApp();
  const route = routeOf(path);

  useEffect(() => {
    const label = auth === 'in' ? route?.label : auth === 'checking' ? '启动中' : '登录';
    document.title = (label || '控制台') + ' · QQBot Buddy';
  }, [auth, route?.label]);

  if (auth === 'checking') return <Splash />;
  if (auth === 'out') return <LoginPage />;

  return <Layout path={path}>
    <Fragment key={route?.scope === 'bot' ? botId : 'shared'}>{renderRoute(path)}</Fragment>
  </Layout>;
}

export function App() {
  return (
    <AppProvider>
      <Shell />
      <ToastHost />
    </AppProvider>
  );
}
