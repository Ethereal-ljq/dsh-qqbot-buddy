/**
 * pages/LoginPage —— 控制台密码登录与首次密码设置。
 *
 * 页面职责：
 *  - 并行探测 /api/health 与 /api/auth/status；
 *  - 首次使用时（needsSetup=true）展示「设置控制台密码」表单，设置完成即自动登录；
 *  - 已设过密码时展示简洁的密码登录页，并提供「忘记密码？」恢复令牌指引；
 *  - 成功后回到原 hash 路由。
 */
import { useEffect, useState, type FormEvent } from 'react';

import { ApiError, api, toApiError } from '../api/client';
import type { AuthStatus, Health } from '../api/types';
import { Mark } from '../components/Mark';
import { StatusDot } from '../components/Status';
import { currentPath, navigate, routeOf } from '../router';
import { useApp } from '../state/AppContext';

function authErrorMessage(error: ApiError, isSetup: boolean): string {
  if (error.status === 401) {
    if (error.code === 'recovery_token_required') return error.message;
    return isSetup ? '本机恢复令牌不正确，请核对后重试。' : '密码或恢复令牌不正确，请核对后重试。';
  }
  if (error.status === 409) return '控制台密码已设置，请直接输入密码登录。';
  if (error.status === 429) return '尝试次数过多，登录已临时限速，请 5 分钟后再试。';
  if (error.status === 0) return error.message;
  return error.message + (error.code ? '（' + error.code + '）' : '');
}

export function LoginPage() {
  const { signIn, setupPassword, serverDown } = useApp();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [recoveryToken, setRecoveryToken] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [preferLogin, setPreferLogin] = useState(false);
  const [showForgotHelp, setShowForgotHelp] = useState(false);
  const [reachable, setReachable] = useState<'checking' | 'ok' | 'fail'>('checking');
  const [probeTick, setProbeTick] = useState(0);
  const origin = typeof window === 'undefined' ? '127.0.0.1:6198' : window.location.host;

  useEffect(() => {
    let alive = true;
    setReachable('checking');
    Promise.all([
      api.health(),
      api.authStatus().catch(() => null),
    ])
      .then(([healthValue, statusValue]) => {
        if (!alive) return;
        setHealth(healthValue);
        if (statusValue) setAuthStatus(statusValue);
        setReachable('ok');
      })
      .catch(() => {
        if (!alive) return;
        setReachable('fail');
      });
    return () => { alive = false; };
  }, [probeTick]);

  const isSetupMode = Boolean(authStatus?.needsSetup) && !preferLogin;
  const minLen = authStatus?.minPasswordLength ?? 6;
  const requireRecoveryToken = Boolean(authStatus?.requireRecoveryToken);

  const finishLogin = () => {
    const path = currentPath();
    navigate(routeOf(path) ? path : '/overview', { replace: true });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (isSetupMode) {
      if (password.trim() === '') {
        setError('请设置控制台登录密码。');
        return;
      }
      if (password.length < minLen) {
        setError('密码长度至少 ' + minLen + ' 位。');
        return;
      }
      if (password !== confirmPassword) {
        setError('两次输入的密码不一致，请重新核对。');
        return;
      }
      if (requireRecoveryToken && recoveryToken.trim() === '') {
        setError('非本机访问首次设置密码需要填入本机恢复令牌。');
        return;
      }
      setBusy(true);
      setError(null);
      try {
        await setupPassword(password, confirmPassword, requireRecoveryToken ? recoveryToken.trim() : undefined);
        finishLogin();
      } catch (err) {
        const apiErr = toApiError(err);
        if (apiErr.status === 409) {
          setPreferLogin(true);
          setAuthStatus((prev) => (prev ? { ...prev, needsSetup: false, hasPassword: true } : prev));
        }
        setError(authErrorMessage(apiErr, true));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (password.trim() === '') {
      setError('请输入控制台登录密码。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await signIn(password);
      finishLogin();
    } catch (err) {
      setError(authErrorMessage(toApiError(err), false));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <section className="login-left">
        <div className="login-scene" aria-hidden="true" />
        <div className="login-left-inner">
          <div className="login-brand">
            <span className="login-mark"><Mark size={26} /></span>
            <div>
              <p className="login-wordmark">QQBot Buddy</p>
              <p className="login-wordmark-sub mono">dsh-qqbot-buddy · v2 控制台</p>
            </div>
          </div>

          <p className="login-claim">
            一个机器人，一份记忆。
            <span>切换配置档时，记忆和数据仍属于原来的机器人。</span>
          </p>

          <div className="login-status" role="status">
            <span className="mono">{origin}</span>
            <span className="boot-val">
              <StatusDot tone={reachable === 'ok' ? 'ok' : reachable === 'fail' ? 'danger' : 'warn'} pulse={reachable === 'ok'} />
              {reachable === 'ok'
                ? '可达 · v' + (health?.version || 'unknown')
                : reachable === 'fail'
                  ? '不可达（插件进程未启动？）'
                  : '探测中…'}
            </span>
          </div>
        </div>
      </section>

      <section className="login-right">
        <div className="login-panel">
          <header className="login-head">
            <p className="login-kicker mono">{isSetupMode ? 'FIRST RUN · SETUP' : 'ACCESS'}</p>
            <h1 className="login-title">{isSetupMode ? '设置控制台密码' : '登录控制台'}</h1>
            <p className="login-desc">
              {isSetupMode
                ? '首次使用请设置一个登录密码（至少 ' + minLen + ' 位），设置完成后将自动登录，后续直接用密码进入控制台。'
                : authStatus?.configuredToken
                  ? '当前控制台由部署配置指定了访问密钥，请输入对应密码或 token 登录。'
                  : '请输入你设置的控制台登录密码。'}
            </p>
          </header>

          {reachable === 'fail' ? (
            <div className="note note-error" role="alert">
              <span className="note-title">控制台服务不可达</span>
              <span className="note-text">{serverDown || '请确认 DSH 插件已启用，且控制台监听 127.0.0.1:6198。'}</span>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setProbeTick((tick) => tick + 1)}>重新探测</button>
            </div>
          ) : null}

          <form className="login-form" onSubmit={(event) => void submit(event)}>
            {isSetupMode && requireRecoveryToken ? (
              <div className="login-field">
                <label className="field-label" htmlFor="console-recovery-token">本机恢复令牌（非回环首次设置校验）</label>
                <div className="token-row">
                  <input
                    id="console-recovery-token"
                    className="input mono token-input"
                    type={visible ? 'text' : 'password'}
                    value={recoveryToken}
                    autoComplete="off"
                    placeholder="粘贴 ~/.dsh-qqbot/v2/console-token.txt 内容"
                    onChange={(event) => setRecoveryToken(event.target.value)}
                  />
                </div>
              </div>
            ) : null}

            <div className="login-field">
              <label className="field-label" htmlFor="console-password">
                {isSetupMode ? '设置登录密码' : '控制台密码'}
              </label>
              <div className="token-row">
                <input
                  id="console-password"
                  className="input token-input"
                  type={visible ? 'text' : 'password'}
                  value={password}
                  autoComplete={isSetupMode ? 'new-password' : 'current-password'}
                  autoFocus
                  placeholder={isSetupMode ? '输入至少 ' + minLen + ' 位密码' : '输入控制台密码'}
                  onChange={(event) => setPassword(event.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setVisible((value) => !value)}
                  aria-label={visible ? '隐藏密码' : '显示密码'}
                >
                  {visible ? '隐藏' : '显示'}
                </button>
              </div>
            </div>

            {isSetupMode ? (
              <div className="login-field">
                <label className="field-label" htmlFor="console-password-confirm">确认登录密码</label>
                <div className="token-row">
                  <input
                    id="console-password-confirm"
                    className="input token-input"
                    type={visible ? 'text' : 'password'}
                    value={confirmPassword}
                    autoComplete="new-password"
                    placeholder="再次输入密码以确认"
                    onChange={(event) => setConfirmPassword(event.target.value)}
                  />
                </div>
              </div>
            ) : null}

            {error ? <p className="field-error login-error" role="alert">{error}</p> : null}

            <button type="submit" className="btn btn-primary login-submit" disabled={busy}>
              {busy
                ? (isSetupMode ? '正在设置并登录…' : '正在验证…')
                : (isSetupMode ? '设置密码并登录' : '登录')}
            </button>
          </form>

          <footer className="login-foot">
            <p>连续失败 5 次会限速 5 分钟；会话有效期 7 天。</p>
            {isSetupMode ? (
              <p>
                <button
                  type="button"
                  className="login-switch-link"
                  onClick={() => { setPreferLogin(true); setError(null); }}
                >
                  改用本机恢复令牌登录 →
                </button>
              </p>
            ) : (
              <>
                <p className="login-foot-links">
                  {authStatus?.needsSetup ? (
                    <button
                      type="button"
                      className="login-switch-link"
                      onClick={() => { setPreferLogin(false); setError(null); }}
                    >
                      ← 返回首次设置密码
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="login-switch-link"
                      onClick={() => setShowForgotHelp((open) => !open)}
                    >
                      {showForgotHelp ? '收起忘记密码指引' : '忘记密码？'}
                    </button>
                  )}
                </p>
                {showForgotHelp ? (
                  <div className="login-help-box">
                    <p>可直接使用本机恢复令牌登录（粘贴到上方密码框即可），登录后在「系统设置 → 控制台访问安全」中重新设置密码。</p>
                    <p className="mono login-foot-path">恢复令牌路径：~/.dsh-qqbot/v2/console-token.txt</p>
                  </div>
                ) : null}
              </>
            )}
          </footer>
        </div>
      </section>
    </div>
  );
}
