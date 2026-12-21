import { useLayoutEffect, useRef, useState } from 'react';
import { api, toApiError } from '../api/client';
import type { Bot, SystemInfo } from '../api/types';
import { BotAvatar } from '../components/BotAvatar';
import { ErrorNote } from '../components/ErrorNote';
import { QrSetup } from './QrSetup';
import { Tabs } from '../components/Tabs';
import { Field } from '../components/Field';
import { qqTone } from '../components/Status';
import { getPath } from '../lib/objects';
import { botHomePath, navigate } from '../router';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';
import { confirmDiscard, useDraftGuard } from '../state/useDraftGuard';

export function BotSetup({ id, renew }: { id: string; renew: boolean }) {
  const { state, stateError, loadingState, reloadState } = useApp();
  const bot = state?.bots.find(item => item.id === id);
  const title = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
    title.current?.focus({ preventScroll: true });
  }, [id]);
  return <div className="page bot-setup">
    {renew && bot ? <a className="bot-back" href={'#' + botHomePath(id)}>‹ 返回机器人主页</a>
      : <a className="bot-back" href="#/bots">‹ 返回机器人列表</a>}
    <h1 className="page-title" tabIndex={-1} ref={title}>{renew ? '扫码重新授权' : id ? '接入检查' : '接入 QQ 机器人'}</h1>
    {stateError ? <ErrorNote error={stateError} onRetry={reloadState} /> : null}
    {renew && bot ? <Renew key={bot.appId} bot={bot} /> : !id ? <Credentials /> : bot ? <Review bot={bot} /> : !stateError &&
      <p role="status">{state && !loadingState ? '找不到指定机器人，请返回列表核对。' : '正在读取机器人…'}</p>}
  </div>;
}

function Renew({ bot }: { bot: Bot }) {
  const { reloadState, notify } = useApp();
  const [busy, setBusy] = useState(false);
  async function save(update: () => Promise<Bot>) {
    if (busy) return;
    const originHash = window.location.hash;
    setBusy(true);
    try {
      const saved = await update();
      notify('ok', '已更新「' + saved.name + '」的应用密钥', '下次启动生效，当前运行状态未改变。');
      if (window.location.hash === originHash) navigate(botHomePath(saved.id), { replace: true });
      await reloadState();
    } finally {
      setBusy(false);
    }
  }
  if (!bot.appId) return <p role="alert">请先在机器人主页填写 AppID。</p>;
  return <>
    <div className="bot-identity"><BotAvatar botId={bot.id} /><strong>{bot.name}</strong><span>AppID {bot.appId}</span></div>
    <QrSetup target={bot} busy={busy} save={save} />
  </>;
}

function Credentials() {
  const [method, setMethod] = useState('qr');
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const { reloadState } = useApp();
  async function save(create: () => Promise<Bot>) {
    if (busy) return;
    const originHash = window.location.hash;
    setBusy(true);
    try {
      const created = await create();
      if (!created.id) throw new Error('未收到机器人标识，请返回列表核对。');
      if (window.location.hash === originHash) navigate(botHomePath(created.id) + '&setup=1', { replace: true });
      await reloadState();
    } finally {
      setBusy(false);
    }
  }
  return <>
    <p>先保存 QQ 应用，再核对访问范围和回复设置。最后由你决定何时启动。</p>
    <Tabs value={method} items={[{ id: 'qr', label: '扫码接入' }, { id: 'manual', label: '手动填写' }]}
      onChange={next => { if (!busy && next !== method && confirmDiscard('切换接入方式')) setMethod(next); }} />
    {method === 'qr'
      ? <QrSetup name={name} setName={setName} busy={busy} save={save} />
      : <ManualSetup name={name} setName={setName} busy={busy} save={save} />}
  </>;
}

export interface SetupProps {
  name: string;
  setName: (name: string) => void;
  busy: boolean;
  save: (create: () => Promise<Bot>) => Promise<void>;
}

function ManualSetup({ name, setName, busy, save }: SetupProps) {
  const { bots } = useApp();
  const [appId, setAppId] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  useDraftGuard(Boolean(name || appId || secret), 'QQ 应用凭据');
  async function create() {
    if (!name.trim() || !appId.trim() || !secret.trim()) return setError('请填写名称、AppID 和 AppSecret。');
    setError('');
    try {
      await save(() => api.createBot({ name: name.trim(), appId: appId.trim(), appSecret: secret.trim(), enabled: false }));
    } catch (err) {
      setError(toApiError(err).message);
    }
  }
  return (
    <form className="setup-sheet" onSubmit={event => { event.preventDefault(); void create(); }}>
      <h2>填写应用凭据</h2>
      <Field label="机器人名称" htmlFor="setup-name" help="用于在控制台区分机器人。">
        <input className="input" id="setup-name" required disabled={busy} maxLength={80} value={name}
          placeholder="例如，晚间读书会" onChange={e => setName(e.target.value)} />
      </Field>
      <Field label="QQ AppID" htmlFor="setup-id" help="在 QQ 开放平台的机器人应用中查看。">
        <input className="input" id="setup-id" required disabled={busy} value={appId}
          onChange={e => setAppId(e.target.value)} autoComplete="off" />
      </Field>
      {appId.trim() && bots.some(bot => bot.appId === appId.trim()) &&
        <p role="status">当前列表已有相同 AppID，请核对是否需要新建，避免重复连接。</p>}
      <Field label="AppSecret" htmlFor="setup-secret" help="请使用同一应用的密钥。保存后不会回显。">
        <input className="input" type="password" id="setup-secret" autoComplete="new-password" required disabled={busy}
          value={secret} onChange={e => setSecret(e.target.value)} />
      </Field>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="setup-actions">
        <button className="btn btn-primary" disabled={busy}>{busy ? '正在保存…' : '保存并继续'}</button>
        <span>自动创建默认配置档，暂不启用。</span>
      </div>
    </form>
  );
}

type Access = SystemInfo['access'];

function describe(mode: string, count: number) {
  if (mode === 'disabled') return '全部拒绝';
  if (mode === 'open') return '全部放行';
  if (mode === 'allowlist') return count ? '仅白名单 · ' + count + ' 项' : '白名单为空，全部拒绝';
  return '未知';
}

const modes: Record<string, string> = {
  always: '每条都回', mention: '仅 @ 或引用时', probability: '按概率', interval: '按间隔', adaptive: '自适应',
};

function Review({ bot }: { bot: Bot }) {
  const { state, sse, reloadState, activeProfile, botId } = useApp();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const check = useApi(async signal => {
    const [info, settings] = await Promise.all([api.systemInfo(signal), api.settings(bot.id, signal)]);
    if (settings.botId !== bot.id) throw new Error('机器人设置不匹配，请重新读取。');
    return { access: info.access, values: settings.values };
  }, [bot.id]);
  const personas = useApi(signal => api.listPersonas(bot.id, signal), [bot.id]);
  const catalog = useApi(signal => api.llmCatalog(signal), []);
  const run = state?.runtime?.bots[bot.id];
  const running = ['online', 'running', 'ready', 'connected', 'starting'].includes(run?.status || '');
  const online = sse === 'live' && run?.connection?.state === 'connected';
  const policy = check.data?.access;
  const botPolicy = policy?.perBot?.find((item) => item.botId === bot.id);
  const c2cMode = botPolicy?.c2cMode ?? 'allowlist';
  const c2cCount = botPolicy?.c2cCount ?? 0;
  const groupMode = botPolicy?.groupMode ?? 'allowlist';
  const groupCount = botPolicy?.groupCount ?? 0;
  const botOpen = c2cMode === 'open' || groupMode === 'open';
  const blocked = Boolean(policy) && !botOpen && !(
    (c2cMode === 'allowlist' && c2cCount > 0) ||
    (groupMode === 'allowlist' && groupCount > 0)
  );
  const value = (key: string) => getPath(check.data?.values, key);
  const card = value('persona.activeCardId');
  const persona = personas.data?.find(item => card ? item.id === card : item.active);
  const provider = String(value('model.provider') || '');
  const model = String(value('model.model') || '');
  const missing = model && catalog.data && !catalog.data.models.some(m => m.id === model && (!provider || m.provider === provider));
  const mode = String(value('reply.mode') || '');
  const home = '#' + botHomePath(bot.id);

  async function start(access: Access) {
    setBusy(true);
    setNotice('');
    let enabled = bot.enabled;
    try {
      const latest = await api.systemInfo();
      if (JSON.stringify(latest.access) !== JSON.stringify(access)) {
        setConfirmed(false);
        check.reload();
        setNotice('访问策略已变化，请重新核对后再启动。');
        return;
      }
      if (!bot.enabled) await api.updateBot(bot.id, { enabled: true });
      enabled = true;
      const result = await api.action('start-bot', { botId: bot.id });
      setNotice(result?.ok === false ? '启动失败，请查看日志与诊断。' : '已提交启动，请等待 QQ 连接。');
    } catch (err) {
      setNotice((enabled ? '已启用，启动失败。' : '') + toApiError(err).message);
    } finally {
      await reloadState();
      setBusy(false);
    }
  }
  return <>
    <div className="bot-identity"><BotAvatar botId={bot.id} /><strong>{bot.name}</strong>
      <span>AppID {bot.appId || '未填写'}</span><a href={home}>机器人主页</a></div>
    {check.error ? <ErrorNote error={check.error} onRetry={check.reload} /> :
      check.loading || !policy ? <p role="status">正在核对访问策略与默认配置…</p> :
      <div className="setup-sheet">
        <section>
          <div className="setup-line"><h2>谁能发起对话</h2><a href={'#/conversations?bot=' + encodeURIComponent(bot.id)}>调整访问控制</a></div>
          <p>按本机器人独立配置，修改后 0 秒热生效，不影响其他机器人。</p>
          <dl>
            <div><dt>私聊</dt><dd>{describe(c2cMode, c2cCount)}</dd></div>
            <div><dt>群聊</dt><dd>{describe(groupMode, groupCount)}</dd></div>
          </dl>
          {blocked && <p>目前没有放行任何对话。启动后可以连接 QQ，试聊前请先到「群聊与私聊」放行。</p>}
        </section>
        <section>
          <div className="setup-line"><h2>默认回复设置</h2><a href={'#/profiles?profile=' + encodeURIComponent(botId === bot.id ? activeProfile?.id || '' : '')}>编辑配置档</a></div>
          <dl>
            <div><dt>群聊回复</dt><dd>{value('reply.enabled') === false ? '已关闭' : modes[mode] || mode || '未知'}</dd></div>
            <div><dt>人格卡</dt><dd>{personas.loading ? '读取中…' : personas.error ? '暂时无法读取' : persona?.name || (card ? '未找到指定人格卡' : '跟随机器人')}</dd></div>
            <div><dt>对话模型</dt><dd>{[provider, model].filter(Boolean).join(' / ') || '跟随宿主默认'}</dd></div>
          </dl>
          {(missing || catalog.error || catalog.data?.warning) && <p>模型目录暂时无法确认当前配置。<a href="#/models">检查模型</a></p>}
        </section>
        <section>
          <div className="setup-line"><h2>连接与试聊</h2><strong>{!bot.enabled ? '尚未启用' : sse === 'live' ? qqTone(run).label : '等待同步'}</strong></div>
          {!bot.appId || !bot.hasSecret ? <p>请先在机器人主页补齐应用凭据。</p> :
            online && blocked ? <p>QQ 已连接，当前访问策略会拦截全部消息。</p> :
            online ? <p>连接已建立。请在已放行的群里 @ 机器人提问，或用已放行的账号私聊。以 QQ 客户端收到回复为准。</p> :
            running ? <p>进程已运行，等待 QQ 上线。<a href="#/logs?tab=events">查看诊断</a></p> : <>
              <p>启用后宿主重启时也可能自动连接。控制台不会代你发送测试消息。</p>
              {policy.open && <label className="setup-confirm"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
                <span>我已核对放行范围，允许这些用户调用本机助手。</span></label>}
              <div className="setup-actions">
                <button type="button" className="btn btn-primary" disabled={busy || (policy.open && !confirmed)}
                  onClick={() => void start(policy)}>{busy ? '启动中…' : bot.enabled ? '启动机器人' : '启用并启动'}</button>
                <a href="#/bots">稍后继续</a>
              </div>
            </>}
          {notice && !online && <p role="status">{notice}</p>}
          {online && <a className="btn btn-primary" href="#/overview">返回总览</a>}
        </section>
      </div>}
  </>;
}
