/**
 * console/api/auth —— 登录 / 首次设密码 / 修改密码 / 注销 / 当前会话（DESIGN-v2 §3）。
 *
 * 状态：GET  /api/auth/status（无需登录）→ {needsSetup,hasPassword,configuredToken,isLoopback,requireRecoveryToken,minPasswordLength}。
 * 首设：POST /api/auth/setup {password,confirmPassword?,recoveryToken?}（无需登录，仅首次有效；非回环访问须附带恢复令牌）
 *       → 200 {ok,expiresAt} + Set-Cookie。
 * 登录：POST /api/auth/login {password|token} → 200 {ok,expiresAt} + Set-Cookie；
 *       失败 401；失败次数超限 429（Retry-After）；密码与恢复令牌均走 scrypt 校验。
 * 改密：POST /api/auth/password {currentPassword?,newPassword,confirmPassword?}（需登录 + CSRF）→ 200 {ok,hasPassword}。
 * 注销：POST /api/auth/logout（需 CSRF）→ 清 cookie 并删库中会话。
 * 会话：GET  /api/auth/session（需登录）→ {authenticated,...}。
 */
import { HttpError, audit } from './helpers.js';
import {
  MIN_PASSWORD_LENGTH,
  clearSessionCookie,
  isLoopbackIp,
  sessionCookie,
  validatePassword,
} from '../auth.js';

/** 从请求体取登录凭证（优先 password，兼容历史 token 字段）。 */
function readLoginSecret(body) {
  const raw = typeof body?.password === 'string' && body.password !== ''
    ? body.password
    : (typeof body?.token === 'string' ? body.token : '');
  if (raw.trim() === '') throw new HttpError(400, 'invalid_token', '请输入登录密码或恢复令牌');
  if (raw.length > 512) throw new HttpError(400, 'invalid_token', '密码或令牌格式非法');
  return raw;
}

function assertRateLimit(auth, ip) {
  const limit = auth.checkRateLimit(ip);
  if (!limit.allowed) {
    const retryAfter = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
    throw new HttpError(429, 'rate_limited', '尝试次数过多，请 ' + retryAfter + ' 秒后再试', { retryAfter });
  }
}

function issueSession(ctx) {
  const { auth, res, req, ip } = ctx;
  try { auth.cleanupExpired?.(); } catch { /* 清理失败不影响登录 */ }
  const session = auth.createSession({ ip, userAgent: req.headers['user-agent'] || '' });
  res.setHeader('Set-Cookie', sessionCookie(session.sid, {
    maxAgeMs: Math.max(0, session.expiresAt - session.createdAt),
  }));
  return session;
}

function authStatus(ctx) {
  const { auth, ip } = ctx;
  const needsSetup = typeof auth.needsSetup === 'function' ? auth.needsSetup() : false;
  const hasPassword = typeof auth.hasPassword === 'function' ? auth.hasPassword() : false;
  const configuredToken = typeof auth.isConfiguredToken === 'function' ? auth.isConfiguredToken() : false;
  const loopback = isLoopbackIp(ip);
  return {
    needsSetup,
    hasPassword,
    configuredToken,
    isLoopback: loopback,
    requireRecoveryToken: needsSetup && !loopback,
    minPasswordLength: MIN_PASSWORD_LENGTH,
  };
}

function setupPassword(ctx) {
  const { auth, deps, ip } = ctx;
  assertRateLimit(auth, ip);

  if (typeof auth.needsSetup !== 'function' || !auth.needsSetup()) {
    throw new HttpError(409, 'already_configured', '控制台密码已设置，请直接登录');
  }

  // 非本机回环地址首次设密时必须携带本机 console-token.txt 恢复令牌，防止局域网/公网抢先接管。
  if (!isLoopbackIp(ip)) {
    const recovery = typeof ctx.body?.recoveryToken === 'string'
      ? ctx.body.recoveryToken.trim()
      : (typeof ctx.body?.token === 'string' ? ctx.body.token.trim() : '');
    if (recovery === '') {
      throw new HttpError(401, 'recovery_token_required', '非本机访问首次设置密码需要提供本机恢复令牌（console-token.txt）');
    }
    if (!auth.verifyRecoveryToken?.(recovery)) {
      auth.recordFailure(ip);
      audit(deps, { kind: 'auth.setup.fail', detail: 'ip=' + ip });
      throw new HttpError(401, 'invalid_token', '本机恢复令牌无效');
    }
  }

  const password = typeof ctx.body?.password === 'string' ? ctx.body.password : '';
  const err = validatePassword(password);
  if (err) throw new HttpError(400, 'invalid_password', err);
  if (ctx.body?.confirmPassword !== undefined && ctx.body.confirmPassword !== password) {
    throw new HttpError(400, 'password_mismatch', '两次输入的密码不一致');
  }

  auth.setPassword(password);
  auth.clearFailures(ip);
  const session = issueSession(ctx);
  audit(deps, { kind: 'auth.setup', detail: 'ip=' + ip });
  return { ok: true, expiresAt: session.expiresAt };
}

function login(ctx) {
  const { auth, deps, ip } = ctx;
  const secret = readLoginSecret(ctx.body);

  // 先看限速，避免被用来暴力猜密码/token；成功后清零。
  assertRateLimit(auth, ip);
  if (!auth.verifyToken(secret)) {
    auth.recordFailure(ip);
    audit(deps, { kind: 'auth.login.fail', detail: 'ip=' + ip });
    throw new HttpError(401, 'invalid_token', '密码或恢复令牌不正确');
  }
  auth.clearFailures(ip);
  const session = issueSession(ctx);
  audit(deps, { kind: 'auth.login', detail: 'ip=' + ip });
  return { ok: true, expiresAt: session.expiresAt };
}

function changePassword(ctx) {
  const { auth, sid, deps, ip } = ctx;
  const newPassword = typeof ctx.body?.newPassword === 'string' ? ctx.body.newPassword : '';
  const err = validatePassword(newPassword);
  if (err) throw new HttpError(400, 'invalid_password', err);
  if (ctx.body?.confirmPassword !== undefined && ctx.body.confirmPassword !== newPassword) {
    throw new HttpError(400, 'password_mismatch', '两次输入的新密码不一致');
  }

  // 已设过密码（或部署配置了静态 token）时要求核验当前密码或恢复令牌；未设过密码（用恢复令牌登录进来补设）允许直接设置。
  const mustVerifyCurrent = Boolean(auth.hasPassword?.() || auth.isConfiguredToken?.());
  if (mustVerifyCurrent) {
    const current = typeof ctx.body?.currentPassword === 'string' ? ctx.body.currentPassword : '';
    if (current.trim() === '') {
      throw new HttpError(400, 'current_password_required', '请输入当前密码（或本机恢复令牌）');
    }
    if (!auth.verifyToken(current)) {
      audit(deps, { kind: 'auth.password.fail', detail: 'ip=' + ip });
      throw new HttpError(401, 'invalid_password', '当前密码或恢复令牌不正确');
    }
  }

  auth.setPassword(newPassword, { keepSessionSid: sid || '' });
  audit(deps, { kind: 'auth.password.change', detail: 'ip=' + ip });
  return { ok: true, hasPassword: true };
}

function logout(ctx) {
  const { auth, sid, res, deps, ip } = ctx;
  if (sid) {
    ctx.qrSessions?.cancel(sid);
    auth.destroySession(sid);
  }
  res.setHeader('Set-Cookie', clearSessionCookie());
  audit(deps, { kind: 'auth.logout', detail: 'ip=' + ip });
  return { ok: true };
}

function sessionInfo(ctx) {
  return {
    authenticated: true,
    hasPassword: Boolean(ctx.auth?.hasPassword?.()),
    ...ctx.session,
  };
}

export const routes = [
  { method: 'GET', path: '/api/auth/status', auth: false, csrf: false, handler: authStatus },
  { method: 'POST', path: '/api/auth/setup', auth: false, csrf: false, handler: setupPassword },
  { method: 'POST', path: '/api/auth/login', auth: false, csrf: false, handler: login },
  { method: 'POST', path: '/api/auth/password', handler: changePassword },
  { method: 'POST', path: '/api/auth/logout', handler: logout },
  { method: 'GET', path: '/api/auth/session', handler: sessionInfo },
];
