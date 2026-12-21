/**
 * pages/BotsPage —— 机器人管理：列表、新建/编辑抽屉、启停/重启、详情与会话重置。
 *
 * 动作接口（M1b，deps.actions.run）：
 *  - POST /api/actions/start-bot | stop-bot | restart-bot  body {botId}
 *  - POST /api/actions/reset-peer  body {botId, peer}（轮换会话 epoch，下次消息建新会话）
 * start 失败时宿主只返回 {ok:false}，真实原因在 bot/status 事件的 error 里（AppContext.botErrors）。
 * 注意 appSecret 只写不读：列表只返回 hasSecret，编辑时留空表示不修改。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { ApiError, api, toApiError } from '../api/client';
import type { Bot } from '../api/types';
import { ActionError } from '../components/ActionError';
import { BotSetup } from './BotSetup';
import { BotContext } from '../components/BotContext';
import { SessionCare } from '../components/SessionCare';
import { Tabs } from '../components/Tabs';
import { BotAvatar, BotAvatarPicker } from '../components/BotAvatar';
import { BotBindings } from '../components/BotBindings';
import { BotReferences } from '../components/BotReferences';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { DataTable, type Column } from '../components/DataTable';
import { Drawer } from '../components/Drawer';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { MemberPicker } from '../components/MemberPicker';
import { PageHeader } from '../components/PageHeader';
import { FloatingSaveBar } from '../components/FloatingSaveBar';
import { Badge, StatusDot, qqTone, runtimeTone } from '../components/Status';
import { actionFeedback, summarizeActionResult } from '../lib/actions';
import { fmtTimeSmart, truncate } from '../lib/format';
import { getPath } from '../lib/objects';
import { botHomePath, currentQuery, navigate, useBotHomeId, useBotSetup } from '../router';
import { useApp } from '../state/AppContext';
import { confirmDiscard, useDraftGuard } from '../state/useDraftGuard';
import { useAction, useApi } from '../state/useApi';

type BotAction = 'start' | 'stop' | 'restart';

function requestedTab() {
  const tab = currentQuery().get('tab');
  return tab === 'bindings' || tab === 'admin' ? tab : 'manage';
}

const ACTION_NAME: Record<BotAction, string> = { start: 'start-bot', stop: 'stop-bot', restart: 'restart-bot' };
const ACTION_VERB: Record<BotAction, string> = { start: '启动', stop: '停止', restart: '重启' };
const RUNNING_STATUS = new Set(['online', 'running', 'ready', 'connected', 'starting']);

interface BotForm {
  approval?: boolean;
  name: string;
  appId: string;
  appSecret: string;
  cwd: string;
  enabled: boolean;
}

const EMPTY_FORM: BotForm = { name: '', appId: '', appSecret: '', cwd: '', enabled: true, approval:true };

function isRunning(status?: string): boolean {
  return RUNNING_STATUS.has((status || '').toLowerCase());
}

function BotAdminSettings({ botId }: { botId: string }) {
  const { notify } = useApp();
  const { data, loading, error, reload } = useApi(async (signal) => {
    const settings = await api.settings(botId, signal);
    return { values: settings.values };
  }, [botId]);
  const saveAction = useAction();
  const [savedValues, setSavedValues] = useState<Record<string, unknown> | null>(null);
  const [dirty, setDirty] = useState<Record<string, unknown>>({});

  useDraftGuard(Object.keys(dirty).length > 0, '机器人管理员设置');

  async function save() {
    const result = await saveAction.run(() => api.saveSettings(botId, dirty));
    if (!result) return;
    setSavedValues(result.values);
    setDirty({});
    notify('ok', '已保存管理员设置');
  }

  const values = savedValues ?? data?.values ?? {};
  const enabledRaw = dirty['admin.enabled'] !== undefined ? dirty['admin.enabled'] : getPath(values, 'admin.enabled');
  const gateEnabled = enabledRaw !== false;
  const openidsRaw = dirty['admin.openids'] !== undefined ? dirty['admin.openids'] : getPath(values, 'admin.openids');
  const adminOpenids = Array.isArray(openidsRaw) ? openidsRaw.map((id) => String(id)) : [];

  return (
    <section className="detail-section">
      <h3 className="subsection-title">机器人管理员（全机生效）</h3>
      <p className="field-help">管理员在所有群聊与私聊中拥有管理命令与高权限知识/记忆写入权限；也可在单个群聊里额外指定本群管理员。</p>
      {loading ? <p className="field-help" role="status">正在读取管理员设置…</p> : null}
      {error ? <ErrorNote error={error} onRetry={reload} /> : null}
      {data && !error && !loading ? (
        <>
          <Field label="启用管理员门控" help="建议始终开启。关闭后普通成员也可使用 /new /stop /daily 等管理命令（高权限知识规则仍仅限管理员名单）。">
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={gateEnabled}
                disabled={saveAction.busy}
                onChange={(event) => setDirty((current) => ({ ...current, 'admin.enabled': event.target.checked }))}
              />
              <span>{gateEnabled ? '已开启（仅管理员可执行管理命令）' : '已关闭（对所有已放行成员开放管理命令）'}</span>
            </label>
          </Field>
          {!gateEnabled ? (
            <div className="note note-warn" role="alert">
              <span className="note-text">关闭门控后，任何通过访问控制的用户都能执行管理员命令，包括清空会话、停止回复和重新挂载工具。</span>
            </div>
          ) : null}
          <Field label="全机管理员名单" help="可直接从群友库按昵称与头像选取，也可输入 OpenID 手动添加。">
            <MemberPicker
              botId={botId}
              value={adminOpenids}
              disabled={saveAction.busy}
              emptyText="尚未指定机器人管理员（当前将拦截所有管理员命令）"
              label="机器人管理员选择器"
              onChange={(next) => setDirty((current) => ({ ...current, 'admin.openids': next }))}
            />
          </Field>
          {saveAction.error ? <ErrorNote error={saveAction.error} /> : null}
          <FloatingSaveBar
            visible={Object.keys(dirty).length > 0 || saveAction.busy}
            summary={'机器人管理员设置 · 已修改 ' + Object.keys(dirty).length + ' 项'}
            saving={saveAction.busy}
            saveDisabled={Object.keys(dirty).length === 0}
            saveLabel="保存管理员设置"
            onDiscard={() => setDirty({})}
            onSave={() => void save()}
          />
        </>
      ) : null}
    </section>
  );
}

export function BotsPage() {
  const homeId = useBotHomeId();
  const setup = useBotSetup();
  const [filter, setFilter] = useState('');
  const position = useRef<{ top: number; id: string } | null>(null);

  useLayoutEffect(() => {
    if (homeId) {
      window.scrollTo(0, 0);
    } else if (position.current) {
      const { id, top } = position.current;
      position.current = null;
      window.scrollTo(0, top);
      document.getElementById('open-bot-' + id)?.focus({ preventScroll: true });
    }
  }, [homeId]);

  if (setup) return <BotSetup key={setup + homeId} id={homeId} renew={setup === 'renew'} />;

  // 切换目标后重建表单、确认框和异步操作状态，列表查询保留在上层。
  return <BotWorkspace key={homeId} homeId={homeId} filter={filter} setFilter={setFilter}
    openDetail={bot => {
      position.current = { top: window.scrollY, id: bot.id };
      navigate(botHomePath(bot.id));
    }} />;
}

function BotWorkspace({ homeId, filter, setFilter, openDetail }: {
  homeId: string;
  filter: string;
  setFilter: (filter: string) => void;
  openDetail: (bot: Bot) => void;
}) {
  const {
    state, stateError, loadingState, reloadState, botId, setBotId, notify, botErrors, getBotError, sse,
  } = useApp();
  const [drawer, setDrawer] = useState<{ mode: 'create' | 'edit'; bot: Bot | null } | null>(null);
  const [form, setForm] = useState<BotForm>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Bot | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [rowBusy, setRowBusy] = useState<string | null>(null);

  // 详情 / 会话操作
  const query = currentQuery();
  const [detailTab, setDetailTab] = useState<string>(requestedTab);
  const [confirmReset, setConfirmReset] = useState(false);
  const fromOverview = query.get('from') === 'overview';
  const fromProfiles = query.get('from') === 'profiles';
  const [peer, setPeer] = useState('');
  const [detailBusy, setDetailBusy] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<ApiError | null>(null);
  const [detailNotice, setDetailNotice] = useState<string | null>(null);
  const [resetError, setResetError] = useState<ApiError | null>(null);
  const [resetResult, setResetResult] = useState<string | null>(null);

  const bots = state?.bots ?? [];
  const runtime = state?.runtime;

  const rows = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    return bots.filter(bot => (!botId || bot.id === botId) &&
      [bot.name, bot.id, bot.appId, bot.cwd || ''].some(field => field.toLowerCase().includes(keyword)));
  }, [bots, botId, filter]);

  const detail = bots.find(bot => bot.id === homeId);
  const run = detail ? runtime?.bots[detail.id] : undefined;
  const status = qqTone(run);
  const detailRunning = isRunning(detail ? runtime?.bots[detail.id]?.status : undefined);
  // 绑定属于机器人：主页里按 bot 过滤 state 快照里的 profiles / bindings。
  const detailProfiles = useMemo(
    () => (state?.profiles ?? []).filter((profile) => profile.botId === detail?.id),
    [state, detail],
  );
  const bindingProfile = detailProfiles.find(profile => profile.id === query.get('profile'));
  const profilePath = '#/profiles?' + new URLSearchParams({
    ...(bindingProfile ? { profile: bindingProfile.id } : {}),
    ...(query.get('group') ? { group: query.get('group')! } : {}),
    ...(query.get('editor') === 'preview' ? { editor: 'preview' } : {}),
  });
  useEffect(() => {
    const change = () => setDetailTab(requestedTab());
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  const detailBindings = useMemo(
    () => (state?.bindings ?? []).filter((binding) => binding.botId === detail?.id),
    [state, detail],
  );

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setFormError(null);
    setDrawer({ mode: 'create', bot: null });
  };

  useEffect(() => {
    if (!homeId && currentQuery().get('action') === 'create') {
      openCreate();
      navigate('/bots', { replace: true });
    }
  }, []);

  const openEdit = (bot: Bot) => {
    setForm({
      name: bot.name,
      appId: bot.appId,
      appSecret: '',
      cwd: bot.cwd || '',
      enabled: bot.enabled,
    });
    setFormError(null);
    setDrawer({ mode: 'edit', bot });
  };

  const save = async () => {
    const name = form.name.trim();
    if (name === '') {
      setFormError('机器人名称不能为空。');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (drawer?.mode === 'edit' && drawer.bot) {
        await api.updateBot(drawer.bot.id, {
          name,
          appId: form.appId.trim(),
          cwd: form.cwd.trim(),
          enabled: form.enabled,
          ...(form.appSecret.trim() !== '' ? { appSecret: form.appSecret.trim() } : {}),
        });
        notify('ok', '已保存机器人：' + name);
      } else {
        await api.createBot({
          approval:form.approval,
          name,
          appId: form.appId.trim(),
          cwd: form.cwd.trim() || undefined,
          enabled: form.enabled,
          ...(form.appSecret.trim() !== '' ? { appSecret: form.appSecret.trim() } : {}),
        });
        notify('ok', '已创建机器人：' + name);
      }
      setDrawer(null);
      await reloadState();
    } catch (err) {
      setFormError(toApiError(err).message);
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteBot(deleteTarget.id);
      notify('ok', '已删除机器人：' + deleteTarget.name);
      if (botId === deleteTarget.id) {
        const next = bots.find((bot) => bot.id !== deleteTarget.id)?.id ?? '';
        setBotId(next);
      }
      setDeleteTarget(null);
      await reloadState();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '删除失败：' + error.message, error.code);
    } finally {
      setDeleting(false);
    }
  };

  /** 执行启停/重启；ok:false 时从 SSE bot/status 的 error 取真实原因。 */
  const [pending, setPending] = useState<{ bot: Bot; action: BotAction; detail?: boolean } | null>(null);
  const runBotAction = async (bot: Bot, action: BotAction, options: { detail?: boolean; confirmed?: boolean } = {}) => {
    if (action !== 'start' && !options.confirmed) {
      setPending({ bot, action, detail: options.detail });
      return;
    }
    const inDetail = options.detail === true;
    if (inDetail) setDetailBusy(action);
    else setRowBusy(bot.id + ':' + action);
    if (inDetail) {
      setDetailError(null);
      setDetailNotice(null);
    }
    try {
      const result = await api.action(ACTION_NAME[action], { botId: bot.id });
      const ok = result?.ok !== false;
      await reloadState();
      if (ok) {
        const summary = summarizeActionResult(result);
        if (inDetail) setDetailNotice(ACTION_VERB[action] + '已提交' + (summary && summary !== 'ok=true' ? ' · ' + summary : ''));
        notify('ok', ACTION_VERB[action] + '已提交：' + bot.name, summary !== 'ok=true' ? summary : undefined);
      } else {
        // 宿主启动失败会先返回 {ok:false}，可读原因随 bot/status 事件到达
        await new Promise((resolve) => { window.setTimeout(resolve, 400); });
        const sseError = getBotError(bot.id);
        const hint = sseError
          || '机器人状态置为 error，常见原因：未配置 QQ 凭据（appId/appSecret）、网络不可达；详见事件流或插件日志。';
        if (inDetail) setDetailNotice(ACTION_VERB[action] + '未成功：' + hint);
        notify('error', ACTION_VERB[action] + '未成功：' + bot.name, hint);
      }
    } catch (err) {
      const error = toApiError(err);
      const feedback = actionFeedback(error);
      if (inDetail) setDetailError(error);
      if (error.unimplemented) {
        notify('info', '动作接口尚未装配（deps.actions 未注入）', 'POST /api/actions/' + ACTION_NAME[action]);
      } else {
        notify('error', ACTION_VERB[action] + '失败：' + feedback.message, feedback.detail);
      }
    } finally {
      if (inDetail) setDetailBusy(null);
      else setRowBusy(null);
    }
  };

  const resetPeer = async () => {
    if (!detail) return;
    const value = peer.trim();
    if (value === '') {
      setResetError(new ApiError('请先填写要重置的会话 peer', { status: 0, code: 'invalid_peer', url: '' }));
      return;
    }
    setDetailBusy('reset-peer');
    setResetError(null);
    setResetResult(null);
    try {
      const result = await api.action('reset-peer', { botId: detail.id, peer: value });
      setResetResult(summarizeActionResult(result));
      notify('ok', '会话已重置：' + value, summarizeActionResult(result));
      await reloadState();
    } catch (err) {
      const error = toApiError(err);
      setResetError(error);
      const feedback = actionFeedback(error);
      notify(error.unimplemented ? 'info' : 'error', '重置会话失败：' + feedback.message, feedback.detail);
    } finally {
      setDetailBusy(null);
    }
  };

  const columns: Array<Column<Bot>> = [
    {
      key: 'name',
      title: '机器人',
      render: (bot) => (
        <div className="bot-identity">
          <BotAvatar botId={bot.id} />
          <div className="cell-stack">
            <button type="button" className="bot-home-link" onClick={() => openDetail(bot)}>{bot.name}</button>
            <CopyButton text={bot.id} label="复制 ID" />
            {!bot.enabled && bot.hasSecret && bot.appId &&
              <a href={'#' + botHomePath(bot.id) + '&setup=1'}>继续接入</a>}
          </div>
        </div>
      ),
    },
    {
      key: 'appId',
      title: 'QQ 应用',
      width: '190px',
      render: (bot) => (
        <div className="cell-stack">
          <span className="mono">{bot.appId || '未填写'}</span>
          <span className="cell-sub">
            {bot.hasSecret ? <Badge tone="ok">Secret 已配置</Badge> : <Badge tone="warn">缺 Secret</Badge>}
          </span>
        </div>
      ),
    },
    {
      key: 'cwd',
      title: '工作目录',
      render: (bot) => <span className="mono cell-sub ellipsis" title={bot.cwd || ''}>{bot.cwd || '（默认 workspace/bots/…）'}</span>,
    },
    {
      key: 'status',
      title: '状态',
      width: '190px',
      render: (bot) => {
        const info = qqTone(runtime?.bots[bot.id]);
        const lastError = botErrors[bot.id];
        return (
          <div className="cell-stack">
            <span className="cell-inline"><StatusDot tone={info.tone} pulse={info.tone === 'ok'} />{info.label}</span>
            {lastError ? (
              <span className="cell-error" title={lastError}>{truncate(lastError, 42)}</span>
            ) : (
              <span className="cell-sub">{bot.enabled ? '允许启动' : '已停用'}</span>
            )}
          </div>
        );
      },
    },
    {
      key: 'updatedAt',
      title: '更新时间',
      width: '130px',
      render: (bot) => <span className="mono cell-sub">{fmtTimeSmart(bot.updatedAt)}</span>,
    },
    {
      key: 'actions',
      title: '',
      width: '300px',
      align: 'right',
      render: (bot) => {
        const running = isRunning(runtime?.bots[bot.id]?.status);
        const busy = rowBusy?.startsWith(bot.id + ':') ?? false;
        return (
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={busy}
              onClick={() => void runBotAction(bot, running ? 'stop' : 'start')}
            >
              {busy ? '处理中…' : running ? '停止' : '启动'}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void runBotAction(bot, 'restart')}>
              重启
            </button>
            <button type="button" className="btn btn-sm btn-ghost" id={'open-bot-' + bot.id} onClick={() => openDetail(bot)}>详情</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => openEdit(bot)}>编辑</button>
            <button type="button" className="btn btn-sm btn-danger-text" onClick={() => setDeleteTarget(bot)}>删除</button>
          </div>
        );
      },
    },
  ];

  return (
    <div className="page">
      {!homeId && <>
        <PageHeader
          title="机器人"
          description="点击名称打开主页，查看连接、设置适用范围或检查最近的对话。"
          actions={<>
            <button type="button" className="btn btn-ghost" onClick={openCreate}>快速新建</button>
            <a className="btn btn-primary" href="#/bots?setup=1">新建机器人</a>
          </>}
        />

        <section className="panel">
          <header className="panel-head">
            <div>
              <h2 className="panel-title">{botId ? '当前机器人' : '全部机器人'}</h2>
              <p className="panel-desc">共 {rows.length} 台，每台独立管理配置档和数据。</p>
            </div>
            <div className="panel-tools">
              <label className="toolbar-search">
                <span className="search-icon" aria-hidden="true">⌕</span>
                <input
                  className="input search-input"
                  data-search-input
                  placeholder="按名称 / ID / AppID / 目录过滤"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                />
              </label>
            </div>
          </header>
          <div className="panel-body flush">
            {stateError && !state ? (
              <div className="panel-pad"><ErrorNote error={stateError} onRetry={() => void reloadState()} /></div>
            ) : (
              <DataTable
                className="bot-list"
                columns={columns}
                rows={rows}
                rowKey={(bot) => bot.id}
                loading={!state && loadingState}
                empty={(
                  <EmptyState
                    title={filter ? '没有匹配的机器人' : '还没有机器人'}
                    description={filter ? '换个关键词，或清空过滤条件。' : '创建后会自动生成默认配置档，并分配 workspace/bots/<id> 工作目录。'}
                    action={filter
                      ? <button type="button" className="btn btn-sm" onClick={() => setFilter('')}>清空过滤</button>
                      : <a className="btn btn-primary btn-sm" href="#/bots?setup=1">接入第一台机器人</a>}
                  />
                )}
              />
            )}
          </div>
        </section>

      </>}
      {/* 新建 / 编辑 */}
      <Drawer
        open={drawer !== null}
        title={drawer?.mode === 'edit' ? '编辑机器人' : '新建机器人'}
        subtitle={drawer?.mode === 'edit' ? drawer.bot?.id : '创建后自动生成默认配置档与工作目录'}
        onClose={() => { if (!saving) setDrawer(null); }}
        footer={(
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setDrawer(null)} disabled={saving}>取消</button>
            <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving}>
              {saving ? '保存中…' : '保存'}
            </button>
          </>
        )}
      >
        <div className="form-stack">
          <Field label="机器人名称" htmlFor="bot-name" required>
            <input
              id="bot-name"
              className="input"
              value={form.name}
              placeholder="例如：主号 / 测试群机器人"
              onChange={(event) => setForm({ ...form, name: event.target.value })}
            />
          </Field>

          <div className="form-row">
            <Field label="QQ AppID" htmlFor="bot-appid" help="QQ 开放平台的 AppID，可在机器人设置中修改。">
              <input
                id="bot-appid"
                className="input mono"
                value={form.appId}
                placeholder="102xxxxxx"
                onChange={(event) => setForm({ ...form, appId: event.target.value })}
              />
            </Field>
            <Field
              label="AppSecret"
              htmlFor="bot-secret"
              help={drawer?.mode === 'edit' ? '留空表示不修改已保存的 secret。' : '仅写入，不会回显。'}
            >
              <input
                id="bot-secret"
                className="input mono"
                type="password"
                value={form.appSecret}
                placeholder={drawer?.mode === 'edit' ? '••••••••（留空不改）' : '粘贴 AppSecret'}
                onChange={(event) => setForm({ ...form, appSecret: event.target.value })}
              />
            </Field>
          </div>

          <Field
            label="工作目录"
            htmlFor="bot-cwd"
            help="留空使用 <DSH workspace>/bots/<botId>。workspace 外路径需要 danger-full-access，普通模式会被沙箱拒绝。"
          >
            <input
              id="bot-cwd"
              className="input mono"
              value={form.cwd}
              placeholder="（留空自动分配）"
              onChange={(event) => setForm({ ...form, cwd: event.target.value })}
            />
          </Field>

          {drawer?.mode==='create' && <Field label="会话准入" help="开启后需在群聊与私聊中逐个批准，仍受系统白名单限制。取消勾选沿用旧权限模式。">
            <label><input type="checkbox" checked={form.approval} onChange={e=>setForm({...form,approval:e.target.checked})}/> 逐个批准群聊与私聊</label>
          </Field>}
          <Field label="启用" help="停用的机器人不会被启动，但配置与数据保留。">
            <button
              type="button"
              role="switch"
              aria-checked={form.enabled}
              className={'switch' + (form.enabled ? ' on' : '')}
              onClick={() => setForm({ ...form, enabled: !form.enabled })}
            >
              <span className="switch-thumb" aria-hidden="true" />
              <span className="switch-text">{form.enabled ? '已启用' : '已停用'}</span>
            </button>
          </Field>

          {formError ? <p className="field-error" role="alert">{formError}</p> : null}
        </div>
      </Drawer>

      {homeId && <div className="bot-detail">
        <a className="bot-back" href={fromProfiles && bindingProfile ? profilePath : fromOverview ? '#/overview' : '#/bots'}>
          ‹ 返回{fromProfiles && bindingProfile ? '原配置档' : fromOverview ? '总览' : '机器人列表'}
        </a>
        {!detail ? (
          stateError ? <ErrorNote error={stateError} onRetry={() => void reloadState()} />
            : <p role="status">{!state || loadingState ? '正在读取机器人…' : '找不到这台机器人，请返回列表重新选择。'}</p>
        ) : <>
          <header className="bot-hero">
            <BotAvatar botId={detail.id} />
            <div className="bot-title">
              <h1 className="page-title">{detail.name}</h1>
              <div className="cell-inline">
                <StatusDot tone={sse === 'live' ? status.tone : 'warn'} />
                <span>{sse === 'live' ? status.label : 'QQ 状态待同步'}</span>
                <span>·</span><span>进程{runtimeTone(run?.status).label}</span>
                <span>·</span><bdi>{detail.id}</bdi>
              </div>
            </div>
            {!detail.enabled && detail.hasSecret && detail.appId && <a className="btn btn-primary" href={'#' + botHomePath(detail.id) + '&setup=1'}>继续接入</a>}
            {detail.appId && <a className="btn" href={'#' + botHomePath(detail.id) + '&setup=renew'}>扫码重新授权</a>}
            <button className="btn" type="button" onClick={() => openEdit(detail)}>编辑机器人</button>
          </header>
          <Tabs value={detailTab} onChange={tab => {
            if (tab !== detailTab && (detailTab !== 'bindings' || confirmDiscard('切换到其他设置'))) setDetailTab(tab);
          }} items={[
            { id: 'manage', label: '运行与配置' }, { id: 'bindings', label: '适用范围' },
            { id: 'admin', label: '权限与会话' }, { id: 'context', label: '上下文' },
          ]} />
          <div hidden={detailTab !== 'manage'} className="bot-home-grid">
            <section className="detail-section">
              <h2 className="subsection-title">运行控制</h2>
              <p className="field-help">{!detail.enabled ? '机器人已停用，编辑并启用后才能启动。'
                : !detail.hasSecret || !detail.appId ? '请先在「编辑机器人」中补齐 QQ 应用凭据。'
                : run?.connection?.state === 'reconnecting' ? '正在恢复连接，已尝试 ' + (run.connection.reconnects ?? 0) + ' 次。'
                : '停止或重启会中断当前连接。'}</p>
              <div className="row-actions detail-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={detailBusy !== null || detailRunning || !detail.enabled}
                  onClick={() => void runBotAction(detail, 'start', { detail: true })}
                >
                  {detailBusy === 'start' ? '启动中…' : '启动'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={detailBusy !== null || !detailRunning}
                  onClick={() => void runBotAction(detail, 'stop', { detail: true })}
                >
                  {detailBusy === 'stop' ? '停止中…' : '停止'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={detailBusy !== null || !detail.enabled}
                  onClick={() => void runBotAction(detail, 'restart', { detail: true })}
                >
                  {detailBusy === 'restart' ? '重启中…' : '重启'}
                </button>
              </div>
              {botErrors[detail.id] ? (
                <div className="note note-error">
                  <span className="note-title">最近启动错误</span>
                  <span className="note-text mono">{botErrors[detail.id]}</span>
                </div>
              ) : null}
              {detailNotice ? <div className="note note-pending"><span className="note-text">{detailNotice}</span></div> : null}
              {detailError ? <ActionError error={detailError} /> : null}
            </section>

            <section className="detail-section">
              <h2 className="subsection-title">对话配置</h2>
              <p>默认使用「{(detailProfiles.find(p => p.id === state?.activeProfiles?.[detail.id]) ?? detailProfiles.find(p => p.isDefault))?.name || '未设置'}」</p>
              <p className="field-help">{detailProfiles.length} 份配置档 · {detailBindings.length} 条群聊与私聊规则</p>
              <div className="row-actions">
                <a className="btn btn-primary" href="#/profiles">编辑配置档</a>
                <button type="button" className="btn" onClick={() => setDetailTab('bindings')}>调整适用范围</button>
              </div>
            </section>
            <BotReferences key={detail.id + detail.appId} bot={detail} />
            <BotAvatarPicker botId={detail.id} />
            <section className="detail-section">
              <h3 className="subsection-title">基础信息</h3>
              <dl className="kv">
                <div className="kv-row"><dt>QQ AppID</dt><dd className="mono">{detail.appId || '—'}</dd></div>
                <div className="kv-row"><dt>AppSecret</dt><dd>{detail.hasSecret ? '已配置（不回显）' : '未配置'}</dd></div>
                <div className="kv-row"><dt>工作目录</dt><dd className="mono ellipsis" title={detail.cwd || ''}>{detail.cwd || '—'}</dd></div>
                <div className="kv-row"><dt>更新时间</dt><dd className="mono">{fmtTimeSmart(detail.updatedAt)}</dd></div>
              </dl>
            </section>
          </div>
          {detailTab === 'bindings' && <div className="bot-home-grid single">
            <a className="btn" href={'#/conversations?bot=' + encodeURIComponent(detail.id)}>查看群聊与私聊</a>
            <BotBindings botId={detail.id} profiles={detailProfiles} bindings={detailBindings}
              botName={detail.name} preferredProfile={bindingProfile} onChanged={reloadState} />
          </div>}
          <div className="bot-home-grid single" hidden={detailTab !== 'admin'}>
            <a className="btn" href={'#/conversations?bot=' + encodeURIComponent(detail.id)}>管理群聊与私聊权限</a>
            <BotAdminSettings botId={detail.id} />
            <section className="detail-section">
              <h3 className="subsection-title">重置会话</h3>
              <p className="field-help">
                下次消息将开启新会话，保留历史记录。填写群聊或私聊标识，例如
                <code className="inline-code mono"> qq:group:123456</code> 或 <code className="inline-code mono">qq:c2c:OPENID</code>。
              </p>
              <Field label="会话标识" htmlFor="reset-peer" required>
                <input
                  id="reset-peer"
                  className="input mono"
                  value={peer}
                  placeholder="qq:group:123456"
                  onChange={(event) => { setPeer(event.target.value); setResetResult(null); setResetError(null); }}
                />
              </Field>
              <div className="row-actions detail-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={detailBusy !== null || peer.trim() === ''}
                  onClick={() => setConfirmReset(true)}
                >
                  {detailBusy === 'reset-peer' ? '重置中…' : '重置会话'}
                </button>
              </div>
              {resetResult ? <div className="result-box mono">{resetResult}</div> : null}
            </section>

            {resetError && <ActionError error={resetError} />}
          </div>
          {detailTab === 'context' && <>
            <SessionCare key={detail.id} botId={detail.id} name={detail.name} />
            <BotContext botId={detail.id} />
          </>}
          <ConfirmDialog open={confirmReset} title={'重置「' + detail.name + '」的会话？'}
            message={<span>将为 <bdi>{peer.trim()}</bdi> 开启新会话，保留历史记录。</span>}
            confirmLabel="重置会话" onCancel={() => setConfirmReset(false)}
            onConfirm={() => { setConfirmReset(false); void resetPeer(); }} />
        </>}
      </div>}

      <ConfirmDialog open={!!pending} title={pending ? ACTION_VERB[pending.action] + '「' + pending.bot.name + '」' : ''}
        message="当前连接会断开，正在处理的消息可能无法回复。"
        onCancel={() => setPending(null)} onConfirm={() => {
          if (pending) void runBotAction(pending.bot, pending.action, { detail: pending.detail, confirmed: true });
          setPending(null);
        }} />
      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除机器人"
        message={(
          <span>
            将删除 <strong>{deleteTarget?.name}</strong> 及其配置档、绑定、记忆、知识库等全部数据。
            工作目录中的文件不会被删除。此操作不可撤销。
          </span>
        )}
        confirmLabel="删除"
        busy={deleting}
        onCancel={() => { if (!deleting) setDeleteTarget(null); }}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
