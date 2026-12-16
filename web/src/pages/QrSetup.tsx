import { useEffect, useRef, useState } from 'react';
import { api, toApiError, type QrStatus } from '../api/client';
import { Field } from '../components/Field';
import { useApp } from '../state/AppContext';
import { useDraftGuard } from '../state/useDraftGuard';
import type { Bot } from '../api/types';
import type { SetupProps } from './BotSetup';

interface Attempt {
  controller: AbortController;
  id?: string;
  timer?: number;
}

function cancel(attempt: Attempt | null) {
  if (!attempt) return;
  attempt.controller.abort();
  clearTimeout(attempt.timer);
  if (attempt.id) void api.cancelQr(attempt.id).catch(() => {});
}

type Props = (SetupProps & { target?: never }) | (Pick<SetupProps, 'busy' | 'save'> & { target: Bot });

export function QrSetup(props: Props) {
  const { target, busy, save } = props;
  const name = target ? target.name : props.name;
  const { bots } = useApp();
  const current = useRef<Attempt | null>(null);
  const [status, setStatus] = useState<QrStatus | null>(null);
  const [error, setError] = useState('');
  const appId = status?.appId;
  const duplicate = !target && appId && bots.some(bot => bot.appId === appId);
  useDraftGuard(Boolean(appId || (!target && name)), target ? '扫码重新授权' : '扫码接入');

  useEffect(() => {
    function leave() {
      cancel(current.current);
      current.current = null;
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) setStatus(null);
    }
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', restore);
    return () => {
      leave();
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', restore);
    };
  }, []);

  function reset() {
    cancel(current.current);
    current.current = null;
    setStatus(null);
    setError('');
  }

  async function start() {
    reset();
    const attempt: Attempt = { controller: new AbortController() };
    current.current = attempt;
    setStatus({ phase: 'starting' });
    const { signal } = attempt.controller;
    try {
      const { id } = await api.startQr(target ? { botId: target.id, appId: target.appId } : undefined);
      attempt.id = id;
      if (signal.aborted) return cancel(attempt);
      let image: string | undefined;
      async function poll() {
        try {
          const next = await api.qrStatus(id, !!image, signal);
          if (signal.aborted) return;
          image = next.phase === 'waiting' ? next.image || image : undefined;
          setStatus({ ...next, image });
          if (next.phase === 'starting' || next.phase === 'waiting' || next.phase === 'authorized') {
            attempt.timer = window.setTimeout(poll, next.phase === 'authorized' ? 5000 : 1500);
          }
        } catch (err) {
          if (!signal.aborted) setStatus({ phase: toApiError(err).status === 410 ? 'expired' : 'failed' });
        }
      }
      await poll();
    } catch (err) {
      if (!signal.aborted) {
        setError(toApiError(err).message);
        setStatus({ phase: 'failed' });
      }
    }
  }

  async function confirm() {
    const id = current.current?.id;
    if (busy || !id || !appId || !name.trim() || duplicate || (target && target.appId !== appId)) return;
    setError('');
    try {
      await save(() => api.confirmQr(id, appId, target ? { botId: target.id } : { name: name.trim() }));
    } catch (err) {
      const failure = toApiError(err);
      if (failure.status === 410) setStatus({ phase: 'expired' });
      else setError(failure.message);
    }
  }

  return <form className="setup-sheet qr-setup" onSubmit={e => { e.preventDefault(); void confirm(); }}>
    {appId ? <>
      <div>
        <h2>核对已授权的 QQ 应用</h2>
        <p>AppID <strong>{appId}</strong></p>
      </div>
      {target ? <p>已匹配「{target.name}」。确认后验证并替换应用密钥，保留配置档、工作目录和数据。下次启动生效，不会自动重启。</p>
        : duplicate ? <p role="alert">该应用已接入。Buddy 没有更新本地凭据，QQ 可能已更换密钥。请核对已有机器人的 AppSecret。<a href="#/bots">查看机器人列表</a></p> : <>
        <Field label="机器人名称" htmlFor="qr-name" help="用于在控制台区分机器人，保存后可修改。">
          <input id="qr-name" className="input" autoComplete="off" required maxLength={80} disabled={busy}
            value={name} onChange={e => props.setName(e.target.value)} placeholder="例如，晚间读书会" />
        </Field>
        <p>确认后创建默认配置档，暂不启用机器人。</p>
      </>}
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="setup-actions">
        {!duplicate && <button className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? '处理中…' : target ? '确认更新密钥' : '确认保存并继续'}</button>}
        <button type="button" className="btn" disabled={busy} onClick={() => void start()}>重新扫码</button>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={reset}>取消</button>
      </div>
    </> : <>
      <div aria-live="polite">
        <h2>{status?.phase === 'mismatch' ? '扫码应用不匹配' : status?.phase === 'expired' ? '二维码已失效' : status?.phase === 'failed' ? '暂时无法扫码' : '使用手机 QQ 扫码'}</h2>
        <p>{status?.phase === 'mismatch' ? '未修改本地凭据。请核对误选应用的密钥是否仍有效。'
          : status?.phase === 'failed' ? error || '请重新获取二维码，或手动填写凭据。'
          : target ? '请在手机上核对 AppID，授权后回到此页确认更新。'
          : '在手机上选择要接入的机器人并授权，回来核对 AppID 后再保存。'}</p>
      </div>
      <div className="note note-warn">
        <strong className="note-title">{target ? '只选择 AppID ' + target.appId : '只选择准备新接入的应用'}</strong>
        <span className="note-text">扫码授权可能使旧密钥失效，即使随后取消保存。</span>
      </div>
      {status?.image && <img className="qr-image" src={status.image} alt="用手机 QQ 扫描此二维码授权机器人" />}
      <div className="setup-actions">
        <button type="button" className="btn btn-primary" disabled={status?.phase === 'starting'} onClick={() => void start()}>
          {!status ? '获取二维码' : status.phase === 'starting' ? '正在获取…' : '刷新二维码'}
        </button>
        {status && <button type="button" className="btn" onClick={reset}>取消</button>}
      </div>
      <p>请勿分享二维码。当前登录会话重新获取后，旧码将失效。</p>
    </>}
  </form>;
}
