// 每个控制台会话最多一个待确认的 QQ 应用。连接器回调只更新内存，确认才写库。
import { createHash, randomUUID } from 'node:crypto';
import { hashSessionId } from '../auth.js';
import { audit, badRequest, guard, HttpError, publicBot, requireConfig } from './helpers.js';

const TTL = 3 * 60_000;
const expired = () => new HttpError(410, 'qr_expired', '二维码已失效，请重新获取。');

const changed = () => new HttpError(409, 'qr_target_changed', '机器人资料已变化或 AppID 重复，请返回主页核对。');
const fingerprint = bot => createHash('sha256').update(bot.appSecret || '').digest('hex');

async function verifyCredentials({ appId, appSecret }) {
  // SDK 按 AppID 缓存令牌。每次新建实例，避免旧令牌让错误密钥通过校验。
  const { TokenManager } = await import('@tencent-connect/qqbot-nodejs/protocol');
  return Boolean(await new TokenManager().getAccessToken(appId, appSecret));
}

export function createQrSessions(connect, verify = verifyCredentials) {
  const sessions = new Map();

  function remove(key) {
    const job = sessions.get(key);
    if (!job) return;
    sessions.delete(key);
    clearTimeout(job.timer);
    job.credentials = null;
    job.image = null;
    job.controller.abort();
  }

  function lookup(ctx) {
    const key = hashSessionId(ctx.sid);
    const job = sessions.get(key);
    if (!job || job.id !== ctx.body?.id) throw expired();
    if (Date.now() >= job.until) {
      remove(key);
      throw expired();
    }
    return job;
  }

  function start(ctx) {
    let target;
    if (ctx.body?.botId !== undefined || ctx.body?.appId !== undefined) {
      const { botId, appId } = ctx.body;
      if (typeof botId !== 'string' || !botId || typeof appId !== 'string' || !appId.trim()) {
        throw badRequest('重新授权需要指定机器人和当前 AppID。');
      }
      const config = requireConfig(ctx.deps);
      const bot = guard(() => config.getBot(botId));
      if (!bot || bot.appId !== appId || guard(() => config.listBots()).some(b => b.id !== botId && b.appId === appId)) {
        throw changed();
      }
      target = { botId, appId, updatedAt: bot.updatedAt, fingerprint: fingerprint(bot) };
    }
    const key = hashSessionId(ctx.sid);
    remove(key);
    const until = Math.min(Date.now() + TTL, ctx.session.expiresAt);
    const job = { id: randomUUID(), target, phase: 'starting', controller: new AbortController(), until };
    sessions.set(key, job);
    job.timer = setTimeout(() => remove(key), Math.max(0, until - Date.now()));
    job.timer.unref();
    const active = () => sessions.get(key) === job && !job.controller.signal.aborted && Date.now() < until;
    function finish(phase, credentials = null) {
      if (!active()) return;
      job.phase = phase;
      job.image = null;
      job.credentials = credentials;
      job.controller.abort();
    }

    // 不向日志、审计或 HTTP 错误传递连接器原始错误、授权地址或密钥。
    async function begin() {
      const startQrConnect = connect ?? (await import('@tencent-connect/qqbot-connector')).startQrConnect;
      if (!active()) return;
      startQrConnect({
        async onQrDisplayed(url) {
          if (!active()) return;
          try {
            const target = new URL(url);
            if (target.origin !== 'https://q.qq.com' || target.pathname !== '/qqbot/openclaw/connect.html'
                || target.username || target.password || !target.searchParams.get('task_id')) return finish('failed');
            const { default: QRCode } = await import('qrcode');
            const image = await QRCode.toDataURL(url, { width: 360, margin: 4 });
            if (!active()) return;
            job.image = image;
            job.phase = 'waiting';
          } catch { finish('failed'); }
        },
        onSuccess(result) {
          const item = Array.isArray(result) ? result[0] : result;
          const appId = typeof item?.appId === 'string' ? item.appId.trim() : '';
          const appSecret = typeof item?.appSecret === 'string' ? item.appSecret.trim() : '';
          if (!appId || appId.length > 128 || !appSecret || appSecret.length > 256) return finish('failed');
          if (target && appId !== target.appId) return finish('mismatch');
          finish('authorized', { appId, appSecret });
        },
        onFailure: () => finish('failed'),
        // 连接器默认会自动换码。这里停止旧任务，等用户显式刷新。
        onQrExpired: () => finish('expired'),
      }, { signal: job.controller.signal, displayQrCodeToConsole: false, source: 'dsh-qqbot-buddy' });
    }
    void begin().catch(() => finish('failed'));
    return { id: job.id };
  }

  function status(ctx) {
    const job = lookup(ctx);
    return {
      phase: job.phase,
      image: job.image && !ctx.body.hasImage ? job.image : undefined,
      appId: job.credentials?.appId,
    };
  }

  async function renew(ctx, job) {
    const { target, credentials } = job;
    if (!credentials || ctx.body.botId !== target.botId || ctx.body.appId !== target.appId) {
      throw badRequest('请重新核对授权目标。');
    }
    if (job.verifying) throw new HttpError(409, 'qr_busy', '正在验证新密钥。');
    job.verifying = true;
    let valid = false;
    try {
      valid = await verify(credentials);
    } catch { /* 平台错误可能含凭据，只返回固定提示。 */ }
    finally { job.verifying = false; }
    // 网络等待期间可以取消、换码、退出登录或在另一窗口手动修改。
    if (lookup(ctx) !== job || !ctx.auth.getSession(ctx.sid)) throw expired();
    if (!valid) throw new HttpError(502, 'qr_verification_failed', '新密钥验证失败，本地凭据未修改。请检查网络后重试。');
    const config = requireConfig(ctx.deps);
    const bot = guard(() => config.getBot(target.botId));
    if (!bot || bot.appId !== target.appId || bot.updatedAt !== target.updatedAt || fingerprint(bot) !== target.fingerprint) {
      throw changed();
    }
    const updated = guard(() => config.replaceBotSecret(bot, credentials.appSecret));
    if (!updated) throw changed();
    remove(hashSessionId(ctx.sid));
    audit(ctx.deps, { kind: 'bot.update', botId: bot.id, detail: '扫码重新授权，已更新应用密钥' });
    try { ctx.deps.getHost?.()?.refreshBot?.(bot.id); }
    catch { ctx.logger?.warn?.('应用密钥已保存，刷新机器人状态失败'); }
    return publicBot(updated);
  }

  function confirm(ctx) {
    const job = lookup(ctx);
    if (job.target) return renew(ctx, job);
    if (ctx.body.botId !== undefined) throw badRequest('新建任务不能用于重新授权。');
    const name = typeof ctx.body.name === 'string' ? ctx.body.name.trim() : '';
    if (!name || name.length > 80) throw badRequest('请输入 1 至 80 字的机器人名称。');
    if (!job.credentials || ctx.body.appId !== job.credentials.appId) throw badRequest('请重新核对已授权的应用。');
    const config = requireConfig(ctx.deps);
    if (guard(() => config.listBots()).some(bot => bot.appId === job.credentials.appId)) {
      throw new HttpError(409, 'duplicate_app', '该应用已接入，请在机器人列表查看。原有凭据未修改。');
    }
    const bot = guard(() => config.createBot({ name, ...job.credentials, enabled: false }));
    remove(hashSessionId(ctx.sid));
    audit(ctx.deps, { kind: 'bot.create', botId: bot.id, detail: name });
    return publicBot(bot);
  }

  return {
    start, status, confirm,
    cancel(sid, id) {
      const key = hashSessionId(sid);
      if (id === undefined || sessions.get(key)?.id === id) remove(key);
    },
    clear() { for (const key of sessions.keys()) remove(key); },
  };
}

export const routes = [
  { method: 'POST', path: '/api/qr/start', handler: ctx => ctx.qrSessions.start(ctx) },
  { method: 'POST', path: '/api/qr/status', handler: ctx => ctx.qrSessions.status(ctx) },
  { method: 'POST', path: '/api/qr/confirm', handler: ctx => ctx.qrSessions.confirm(ctx) },
  { method: 'POST', path: '/api/qr/cancel', handler(ctx) {
    if (!ctx.body?.id) throw badRequest('缺少扫码任务标识。');
    ctx.qrSessions.cancel(ctx.sid, ctx.body.id);
    return { ok: true };
  } },
];
