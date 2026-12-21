/**
 * pages/ConversationsPage —— 群聊与私聊一站式管理工作台（单轨热生效版）。
 *
 * 职责：
 *  - 按 Bot 独立管理群聊 / 私聊准入策略与白名单（0 秒热生效，免重启）；
 *  - 集中展示已登记群聊、私聊与最近被拦记录，一键放行或手动添加；
 *  - 单群详情直接编辑中文备注名、启停开关、绑定配置档、单群功能覆写、本群管理员与拉黑成员。
 */
import { useEffect, useMemo, useState } from 'react';

import { api, toApiError } from '../api/client';
import type {
  BlockedPeerEntry,
  BotAccessConfig,
  BotAccessMode,
  ConversationDetail,
  ConversationKind,
  ConversationOverrides,
  ConversationRow,
} from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { MemberPicker } from '../components/MemberPicker';
import { NiceSelect } from '../components/NiceSelect';
import { FloatingSaveBar } from '../components/FloatingSaveBar';
import { ContextTreemap, buildPromptTreemapData, buildStepTreemapData } from '../components/ContextTreemap';
import { request } from '../api/client';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Status';
import { Tabs } from '../components/Tabs';
import { fmtTimeSmart } from '../lib/format';
import { currentQuery, navigate } from '../router';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';
import { useDraftGuard } from '../state/useDraftGuard';
import './conversations.css';

const REPLY_LABELS: Record<string, string> = {
  always: '每条都回',
  mention: '仅 @/引用',
  probability: '按概率',
  interval: '按间隔',
  adaptive: '自适应',
  paused: '已暂停',
};

const ACCESS_MODE_LABELS: Record<BotAccessMode, string> = {
  allowlist: '仅白名单',
  open: '全部放行',
  disabled: '全部关闭',
};

const BLOCK_REASON_LABELS: Record<string, string> = {
  not_in_allowlist: '不在白名单',
  channel_disabled: '渠道已关闭',
  conversation_disabled: '会话已停用',
  global_disabled: '全局熔断已停用',
  member_blocked: '成员已拉黑',
  bot_disabled: '机器人未启用',
};

function accessStatusBadge(row: ConversationRow) {
  if (row.allowed) return <Badge tone="ok">已放行</Badge>;
  if (!row.enabled) return <Badge tone="idle">已停用</Badge>;
  return <Badge tone="warn">{BLOCK_REASON_LABELS[row.accessReason] || '未放行'}</Badge>;
}

/** 构造带「继承配置档（当前：xxx）」提示的覆写下拉框值。 */
function boolToSelect(value: boolean | undefined): string {
  if (value === true) return 'true';
  if (value === false) return 'false';
  return '';
}

function selectToBool(value: string): boolean | null {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

// ── 单会话详情编辑器 ──────────────────────────────────────────

interface DetailViewProps {
  botId: string;
  peer: string;
  onBack: () => void;
  onChanged: () => void;
}

function ConversationDetailView({ botId, peer, onBack, onChanged }: DetailViewProps) {
  const { notify } = useApp();
  const detailReq = useApi(
    (signal) => api.getConversation(botId, peer, signal),
    [botId, peer],
  );
  const detail = detailReq.data;
  const peerKind: 'group' | 'c2c' = peer.startsWith('c2c:') ? 'c2c' : 'group';
  const effectiveProfileId = detail?.row.profileId || '';
  const peerPreviewReq = useApi(
    (signal) => (effectiveProfileId
      ? api.previewPrompt({ botId, profileId: effectiveProfileId, scope: peerKind, peer: 'qq:' + peer }, signal)
      : Promise.resolve(null)),
    [botId, effectiveProfileId, peerKind, peer],
  );
  const peerDiagReq = useApi(
    (signal) => request<{
      context?: { steps?: Array<{
        step: number;
        modelRoute?: { provider: string; model: string } | null;
        usage?: Record<string, number> | null;
        promptChars?: Record<string, number> | null;
        promptTexts?: Record<string, string> | null;
        tools?: { names?: string[]; schemaChars?: number; activation?: Record<string, string>; levels?: Record<string, string>; levelChars?: Record<string, number> } | null;
      }> } | null;
    }>('/bots/' + encodeURIComponent(botId) + '/diagnostics?peer=' + encodeURIComponent(peer) + '&withTexts=1', { signal }),
    [botId, peer],
  );
  const [ctxTab, setCtxTab] = useState<'auto' | 'live' | 'preview'>('auto');

  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [profileId, setProfileId] = useState('');
  const [overrides, setOverrides] = useState<Record<string, unknown>>({});
  const [admins, setAdmins] = useState<string[]>([]);
  const [blocked, setBlocked] = useState<string[]>([]);
  const [initializedFor, setInitializedFor] = useState('');

  const [saving, setSaving] = useState(false);
  const [syncingInfo, setSyncingInfo] = useState(false);
  const [saveError, setSaveError] = useState<ReturnType<typeof toApiError> | null>(null);
  const [resetting, setResetting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  function hydrate(d: ConversationDetail) {
    setName(d.row.name || '');
    setEnabled(d.row.enabled);
    setProfileId(d.row.exactProfileId || '');
    setOverrides({ ...(d.row.overrides || {}) });
    setAdmins([...(d.row.admins || [])]);
    setBlocked([...(d.row.blockedMembers || [])]);
    setInitializedFor(d.botId + '|' + d.row.peer + '|' + JSON.stringify(d.row));
  }

  useEffect(() => {
    if (!detail) return;
    const sig = detail.botId + '|' + detail.row.peer + '|' + JSON.stringify(detail.row);
    if (initializedFor !== sig) hydrate(detail);
  }, [detail]);

  const dirty = useMemo(() => {
    if (!detail) return false;
    return name.trim() !== (detail.row.name || '')
      || enabled !== detail.row.enabled
      || profileId !== (detail.row.exactProfileId || '')
      || JSON.stringify(overrides) !== JSON.stringify(detail.row.overrides || {})
      || JSON.stringify(admins) !== JSON.stringify(detail.row.admins || [])
      || JSON.stringify(blocked) !== JSON.stringify(detail.row.blockedMembers || []);
  }, [detail, name, enabled, profileId, overrides, admins, blocked]);

  useDraftGuard(dirty, '会话设置');

  function setOverrideField(key: keyof ConversationOverrides, nextValue: unknown) {
    setOverrides((prev) => {
      const next = { ...prev };
      if (nextValue === null || nextValue === '' || nextValue === undefined) {
        delete next[key];
      } else {
        next[key] = nextValue;
      }
      return next;
    });
  }

  async function save() {
    if (!detail) return;
    setSaving(true);
    setSaveError(null);
    try {
      // 发送完整覆写 diff（删掉的键显式传 null 让后端清除）
      const overridePatch: Record<string, unknown> = {};
      const prevKeys = new Set(Object.keys(detail.row.overrides || {}));
      for (const k of prevKeys) {
        if (!(k in overrides)) overridePatch[k] = null;
      }
      for (const [k, v] of Object.entries(overrides)) {
        overridePatch[k] = v;
      }
      const res = await api.updateConversation(botId, peer, {
        name: name.trim(),
        enabled,
        profileId,
        overrides: overridePatch,
        admins,
        blocked,
        allowInAccess: enabled && !detail.row.inAllowlist,
      });
      hydrate(res.detail);
      detailReq.reload();
      onChanged();
      notify('ok', '已保存并即时生效（无需重启机器人）');
    } catch (err) {
      const e = toApiError(err);
      setSaveError(e);
      notify('error', '保存失败：' + e.message, e.code);
    } finally {
      setSaving(false);
    }
  }

  async function syncThisInfo() {
    setSyncingInfo(true);
    try {
      const res = await api.syncConversationInfo(botId, peer);
      if (res.detail) hydrate(res.detail);
      detailReq.reload();
      onChanged();
      const first = res.results?.[0];
      if (first?.ok) {
        const label = first.qqGroupName || first.qqUserName || '';
        notify('ok', label ? '已从 QQ 同步资料：' + label : '已从 QQ 同步最新资料');
      } else {
        notify('info', '未能从 QQ 拉取资料：' + (first?.error || '可能暂未开通对应接口权限'));
      }
    } catch (err) {
      const e = toApiError(err);
      notify('error', '同步失败：' + e.message, e.code);
    } finally {
      setSyncingInfo(false);
    }
  }

  async function resetSession() {
    setResetting(true);
    try {
      await api.action('reset-session', { botId, peer: 'qq:' + peer });
      notify('ok', '已重置当前会话（下次对话将开启全新上下文）');
      detailReq.reload();
    } catch (err) {
      const e = toApiError(err);
      notify('error', '重置失败：' + e.message, e.code);
    } finally {
      setResetting(false);
    }
  }

  async function confirmDelete() {
    setDeleting(true);
    try {
      await api.deleteConversation(botId, peer);
      notify('ok', '已从白名单与台账移除该会话（历史消息已保留）');
      setDeleteOpen(false);
      onChanged();
      onBack();
    } catch (err) {
      const e = toApiError(err);
      notify('error', '移除失败：' + e.message, e.code);
    } finally {
      setDeleting(false);
    }
  }

  if (detailReq.loading && !detail) {
    return (
      <div className="page">
        <PageHeader title="会话详情" description="正在读取配置与成员数据…" />
        <section className="panel"><div className="panel-pad"><span className="skeleton skeleton-block" /></div></section>
      </div>
    );
  }

  if (detailReq.error || !detail) {
    return (
      <div className="page">
        <PageHeader
          title="会话详情"
          actions={<button type="button" className="btn btn-sm" onClick={onBack}>返回列表</button>}
        />
        {detailReq.error ? <ErrorNote error={detailReq.error} onRetry={detailReq.reload} /> : (
          <section className="panel"><div className="panel-pad"><EmptyState title="未找到会话" description="请返回列表刷新重试。" /></div></section>
        )}
      </div>
    );
  }

  const isGroup = detail.row.kind === 'group';
  const eff = detail.effective;

  return (
    <div className="page conv-page">
      <PageHeader
        title={detail.row.displayName}
        description={isGroup ? '群聊配置与权限管理（保存后 0 秒热生效）' : '私聊配置与权限管理（保存后 0 秒热生效）'}
        meta={(
          <span className="cell-inline">
            <Badge tone="info">{detail.botName}</Badge>
            {accessStatusBadge(detail.row)}
            {detail.row.meta?.qqGroupName && detail.row.meta.qqGroupName !== detail.row.displayName ? (
              <Badge tone="idle">QQ 群名：{detail.row.meta.qqGroupName}</Badge>
            ) : null}
            {typeof detail.row.meta?.memberNum === 'number' ? (
              <Badge tone="idle">{detail.row.meta.memberNum} 人</Badge>
            ) : null}
            <CopyButton text={detail.row.openid} label="复制 OpenID" />
            {dirty ? <Badge tone="warn">有未保存修改</Badge> : null}
          </span>
        )}
        actions={(
          <div className="row-actions">
            <button type="button" className="btn btn-sm btn-ghost" disabled={syncingInfo} onClick={() => void syncThisInfo()}>
              {syncingInfo ? '同步中…' : '同步 QQ 资料'}
            </button>
            <button type="button" className="btn btn-sm" onClick={onBack}>← 返回列表</button>
          </div>
        )}
      />

      <FloatingSaveBar
        visible={dirty || saving}
        summary={detail.row.displayName + ' · 有未保存的会话设置（保存后 0 秒热生效）'}
        saving={saving}
        saveDisabled={!dirty}
        saveLabel="保存设置"
        onDiscard={() => { hydrate(detail); setSaveError(null); }}
        onSave={() => void save()}
      />

      {saveError ? <ErrorNote error={saveError} /> : null}

      <div className="conv-detail-grid">
        {/* 1. 基础信息与启停 */}
        <section className="panel">
          <header className="panel-head">
            <div>
              <h2 className="panel-title">基础信息与准入</h2>
              <p className="panel-desc">给群聊起个中文名方便识别；群友库与筛选器也会同步显示此名称。</p>
            </div>
          </header>
          <div className="panel-pad conv-form-grid">
            <Field label={isGroup ? '群聊备注名' : '私聊备注名'} htmlFor="conv-name" help="仅控制台内部显示，不影响 QQ 群名。">
              <input
                id="conv-name"
                className="input"
                value={name}
                maxLength={80}
                placeholder={isGroup ? '例如：摸鱼主力群、亲友小群' : '例如：我的私聊'}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>

            <Field label="绑定配置档" htmlFor="conv-profile" help={'当前生效：' + detail.row.profileName}>
              <NiceSelect
                id="conv-profile"
                ariaLabel="绑定配置档"
                value={profileId}
                options={[
                  { value: '', label: '继承默认 / 通配规则（' + detail.row.profileName + '）' },
                  ...detail.profiles.map((p) => ({
                    value: p.id,
                    label: p.name,
                    badge: p.isDefault ? '默认档' : undefined,
                  })),
                ]}
                onChange={(next) => setProfileId(next)}
              />
            </Field>

            <Field label="允许机器人响应" help={enabled ? '已启用；若当前渠道为白名单模式，保存时将自动确保它在白名单中。' : '停用后 0 秒生效，机器人将忽略该会话的所有消息。'}>
              <label className="conv-switch-row">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                <span>{enabled ? '已启用（正常收发消息）' : '已停用（静默忽略）'}</span>
              </label>
            </Field>
          </div>
        </section>

        {/* 2. 单群功能覆写 */}
        <section className="panel">
          <header className="panel-head">
            <div>
              <h2 className="panel-title">本会话功能覆写</h2>
              <p className="panel-desc">默认继承配置档；按需为单个群聊微调回复、生图、头像查看、Shell 或记忆写入权限。</p>
            </div>
            {Object.keys(overrides).length > 0 ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setOverrides({})}
              >
                全部恢复继承
              </button>
            ) : null}
          </header>
          <div className="panel-pad conv-overrides-grid">
            <Field label="自动回复总开关" htmlFor="ov-reply-enabled">
              <NiceSelect
                id="ov-reply-enabled"
                ariaLabel="自动回复总开关"
                value={boolToSelect(overrides.replyEnabled as boolean | undefined)}
                options={[
                  { value: '', label: '继承配置档（当前：' + (eff.replyEnabled ? '开启' : '暂停') + '）' },
                  { value: 'true', label: '开启回复' },
                  { value: 'false', label: '暂停回复（只收不发）' },
                ]}
                onChange={(next) => setOverrideField('replyEnabled', selectToBool(next))}
              />
            </Field>

            <Field label="回复触发模式" htmlFor="ov-reply-mode">
              <NiceSelect
                id="ov-reply-mode"
                ariaLabel="回复触发模式"
                value={String(overrides.replyMode || '')}
                options={[
                  { value: '', label: '继承配置档（当前：' + (REPLY_LABELS[eff.replyMode] || eff.replyMode) + '）' },
                  { value: 'adaptive', label: '自适应（推荐）' },
                  { value: 'mention', label: '仅 @ 或引用时回' },
                  { value: 'always', label: '每条都回' },
                  { value: 'probability', label: '按概率' },
                  { value: 'interval', label: '按间隔' },
                ]}
                onChange={(next) => setOverrideField('replyMode', next || null)}
              />
            </Field>

            <Field label="图像生成与改图" htmlFor="ov-imagegen">
              <NiceSelect
                id="ov-imagegen"
                ariaLabel="图像生成与改图"
                value={boolToSelect(overrides.imagegenEnabled as boolean | undefined)}
                options={[
                  { value: '', label: '继承配置档（当前：' + (eff.imagegenEnabled ? '允许' : '关闭') + '）' },
                  { value: 'true', label: '允许生图/改图' },
                  { value: 'false', label: '禁止生图/改图' },
                ]}
                onChange={(next) => setOverrideField('imagegenEnabled', selectToBool(next))}
              />
            </Field>

            {isGroup ? (
              <Field label="查看群友头像范围" htmlFor="ov-avatar-scope">
                <NiceSelect
                  id="ov-avatar-scope"
                  ariaLabel="查看群友头像范围"
                  value={String(overrides.avatarScope || '')}
                  options={[
                    { value: '', label: '继承配置档（当前：' + (eff.avatarScope === 'group' ? '允许同群' : '仅限本人') + '）' },
                    { value: 'group', label: '允许查看同群成员头像' },
                    { value: 'self', label: '仅允许查看发言人本人头像' },
                  ]}
                  onChange={(next) => setOverrideField('avatarScope', next || null)}
                />
              </Field>
            ) : null}

            {isGroup ? (
              <Field label="近期图片引用范围" htmlFor="ov-recent-scope">
                <NiceSelect
                  id="ov-recent-scope"
                  ariaLabel="近期图片引用范围"
                  value={String(overrides.recentScope || '')}
                  options={[
                    { value: '', label: '继承配置档（当前：' + (eff.recentScope === 'peer' ? '同群共享' : '仅限本人') + '）' },
                    { value: 'peer', label: '同群共享近期图片' },
                    { value: 'self', label: '仅限本人近期图片' },
                  ]}
                  onChange={(next) => setOverrideField('recentScope', next || null)}
                />
              </Field>
            ) : null}

            {isGroup ? (
              <Field label="定时群日报" htmlFor="ov-daily">
                <NiceSelect
                  id="ov-daily"
                  ariaLabel="定时群日报"
                  value={boolToSelect(overrides.dailyEnabled as boolean | undefined)}
                  options={[
                    { value: '', label: '继承配置档（当前：' + (eff.dailyEnabled ? '开启' : '关闭') + '）' },
                    { value: 'true', label: '开启群日报' },
                    { value: 'false', label: '暂停本群日报' },
                  ]}
                  onChange={(next) => setOverrideField('dailyEnabled', selectToBool(next))}
                />
              </Field>
            ) : null}

            <Field label="记忆写入与修改权限" htmlFor="ov-mem-write">
              <NiceSelect
                id="ov-mem-write"
                ariaLabel="记忆写入与修改权限"
                value={String(overrides.memoryWrite || '')}
                options={[
                  { value: '', label: '默认（全体成员可触发记忆写入）' },
                  { value: 'all', label: '全体成员' },
                  { value: 'admin', label: '仅管理员' },
                ]}
                onChange={(next) => setOverrideField('memoryWrite', next || null)}
              />
            </Field>

            <Field label="知识库写入权限" htmlFor="ov-kb-write" help="规则(rule)与置顶(pinned)知识始终仅限管理员写入。">
              <NiceSelect
                id="ov-kb-write"
                ariaLabel="知识库写入权限"
                value={String(overrides.kbWrite || '')}
                options={[
                  { value: '', label: '默认（全体成员可写普通知识）' },
                  { value: 'all', label: '全体成员' },
                  { value: 'admin', label: '仅管理员' },
                ]}
                onChange={(next) => setOverrideField('kbWrite', next || null)}
              />
            </Field>

            <Field label="宿主 Shell / Skill 执行" htmlFor="ov-shell" help="私人小群可按需放开；公开大群建议保持关闭。">
              <NiceSelect
                id="ov-shell"
                ariaLabel="宿主 Shell / Skill 执行"
                value={boolToSelect(overrides.shellEnabled as boolean | undefined)}
                options={[
                  { value: '', label: '继承配置档（当前：' + (eff.shellEnabled ? '允许' : '关闭') + '）' },
                  { value: 'true', label: '允许本群使用 Shell' },
                  { value: 'false', label: '禁止本群使用 Shell' },
                ]}
                onChange={(next) => setOverrideField('shellEnabled', selectToBool(next))}
              />
            </Field>

            <Field label="记忆与知识库隔离模式" htmlFor="ov-data-mode">
              <NiceSelect
                id="ov-data-mode"
                ariaLabel="记忆与知识库隔离模式"
                value={String(overrides.dataMode || '')}
                options={[
                  { value: '', label: '继承默认（当前：' + (eff.dataMode === 'strict' ? '严格本群独立' : '共享可读') + '）' },
                  { value: 'shared', label: '共享（可读本机共享记忆与知识）' },
                  { value: 'strict', label: '严格独立（仅限本群私有记忆与知识）' },
                ]}
                onChange={(next) => setOverrideField('dataMode', next || null)}
              />
            </Field>
          </div>
        </section>

        {/* 3. 成员身份（两级：管理员 vs 普通成员 + 拉黑） */}
        {isGroup ? (
          <section className="panel">
            <header className="panel-head">
              <div>
                <h2 className="panel-title">成员与权限（两级身份）</h2>
                <p className="panel-desc">仅分「管理员」与「普通成员」：管理员可执行管理命令与高权限写入，其余成员为普通成员。</p>
              </div>
              <a className="btn btn-sm btn-ghost" href={'#/members?bot=' + encodeURIComponent(botId) + '&peer=' + encodeURIComponent(peer)}>
                查看本群群友 ({detail.stats.members}) →
              </a>
            </header>
            <div className="panel-pad conv-members-stack">
              <Field
                label="本群管理员"
                help="虚线标签为机器人全局管理员（在「机器人 → 管理员设置」配置），下方可额外指定本群管理员。"
              >
                <MemberPicker
                  botId={botId}
                  peer={peer}
                  value={admins}
                  onChange={setAdmins}
                  lockedIds={detail.botAdmin.openids}
                  lockedLabel="全机管理员"
                  emptyText="仅机器人全局管理员拥有管理权限"
                  label="本群管理员选择器"
                />
              </Field>

              <Field
                label="本群拉黑成员（静默忽略）"
                help="拉黑后立即生效，机器人不再响应这些成员在本群的消息、命令或按钮。"
              >
                <MemberPicker
                  botId={botId}
                  peer={peer}
                  value={blocked}
                  onChange={setBlocked}
                  emptyText="暂无拉黑成员"
                  label="本群拉黑成员选择器"
                />
              </Field>
            </div>
          </section>
        ) : null}

        {/* 4. 本群上下文与提示词占比 Treemap */}
        {(() => {
          const liveSteps = peerDiagReq.data?.context?.steps ?? [];
          const lastStep = liveSteps.length > 0 ? liveSteps[liveSteps.length - 1] : null;
          const stepMap = lastStep ? buildStepTreemapData(lastStep) : null;
          const hasLiveStep = Boolean(lastStep && stepMap && (stepMap.items.length > 0 || stepMap.effectiveInput > 0));
          const previewData = peerPreviewReq.data;
          const previewMap = previewData ? buildPromptTreemapData(previewData) : null;
          const showLive = ctxTab === 'live' || (ctxTab === 'auto' && hasLiveStep);
          return (
            <section className="panel">
              <header className="panel-head">
                <div>
                  <h2 className="panel-title">{isGroup ? '本群上下文与提示词占比' : '本会话上下文与提示词占比'}</h2>
                  <p className="panel-desc">直观查看当前会话提示词各模块占比、静态缓存前缀及最近实测缓存命中率。</p>
                </div>
                <div className="row-actions">
                  {hasLiveStep && previewMap ? (
                    <div className="segmented" role="group" aria-label="上下文占比数据源">
                      <button type="button" className={'seg-btn' + (showLive ? ' active' : '')} onClick={() => setCtxTab('live')}>最近实测</button>
                      <button type="button" className={'seg-btn' + (!showLive ? ' active' : '')} onClick={() => setCtxTab('preview')}>提示词预览</button>
                    </div>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => { peerDiagReq.reload(); peerPreviewReq.reload(); }}
                  >
                    刷新
                  </button>
                </div>
              </header>
              <div className="panel-pad">
                {showLive && lastStep && stepMap ? (
                  <ContextTreemap
                    title={detail.row.displayName + ' · 最近上下文窗口'}
                    modelLabel={lastStep.modelRoute ? lastStep.modelRoute.provider + ' / ' + lastStep.modelRoute.model : detail.row.profileName}
                    statusText="实时统计"
                    statusTone="ok"
                    used={stepMap.totalChars > 0 ? stepMap.totalChars : stepMap.effectiveInput}
                    unit={stepMap.totalChars > 0 ? '字符' : 'token'}
                    subtitle={
                      stepMap.effectiveInput > 0
                        ? `实测输入 ${stepMap.effectiveInput.toLocaleString('zh-CN')} token · 缓存读取 ${stepMap.cacheRead.toLocaleString('zh-CN')}`
                        : '按最近一步生效的系统段与运行时快照统计'
                    }
                    rightTitle="提示词缓存"
                    rightPercent={stepMap.cachePct}
                    rightBadge="命中"
                    rightSub={
                      stepMap.cachePct !== null
                        ? `${stepMap.cacheRead.toLocaleString('zh-CN')} 来自缓存 · ${Math.max(0, stepMap.effectiveInput - stepMap.cacheRead).toLocaleString('zh-CN')} 新增`
                        : undefined
                    }
                    items={stepMap.items}
                  />
                ) : previewMap && previewMap.items.length > 0 ? (
                  <ContextTreemap
                    title={detail.row.displayName + ' · 提示词构成'}
                    modelLabel={detail.row.profileName}
                    statusText={previewData?.source === 'live' ? '实时 assembly' : '配置档预览'}
                    statusTone={previewData?.source === 'live' ? 'ok' : 'info'}
                    used={previewMap.total}
                    unit="字符"
                    subtitle={`静态系统段 ${previewMap.staticChars.toLocaleString('zh-CN')} 字符 · 动态上下文 ${previewMap.dynamicChars.toLocaleString('zh-CN')} 字符`}
                    rightTitle="静态可缓存前缀"
                    rightPercent={previewMap.staticPct}
                    rightBadge="前缀复用"
                    rightSub="本次启动尚无实测回合，先展示当前绑定配置档的静态提示词占比"
                    items={previewMap.items}
                  />
                ) : (
                  <p className="muted" style={{ margin: 0 }}>正在读取本会话的提示词与上下文占比…</p>
                )}
              </div>
            </section>
          );
        })()}

        {/* 5. 会话统计与快捷维护 */}
        <section className="panel">
          <header className="panel-head">
            <div>
              <h2 className="panel-title">运行状态与维护</h2>
              <p className="panel-desc">实时数据统计与会话上下文维护。</p>
            </div>
          </header>
          <div className="panel-pad">
            <div className="conv-stats-row">
              <div className="conv-stat-box"><span>对话消息</span><strong>{detail.stats.messages}</strong></div>
              {isGroup ? <div className="conv-stat-box"><span>群流水消息</span><strong>{detail.stats.flowMessages}</strong></div> : null}
              <div className="conv-stat-box"><span>活跃记忆</span><strong>{detail.stats.memories}</strong></div>
              {isGroup ? <div className="conv-stat-box"><span>本群群友</span><strong>{detail.stats.members}</strong></div> : null}
              <div className="conv-stat-box">
                <span>会话轮次</span>
                <strong>{detail.session ? '#' + detail.session.epoch : '未建会话'}</strong>
              </div>
            </div>

            <div className="row-actions conv-danger-bar">
              <button
                type="button"
                className="btn btn-sm"
                disabled={resetting}
                onClick={() => void resetSession()}
              >
                {resetting ? '重置中…' : '重置会话上下文 (/new)'}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger-text"
                onClick={() => setDeleteOpen(true)}
              >
                移出白名单与台账
              </button>
            </div>
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={deleteOpen}
        title="移出白名单与台账？"
        message={'将把「' + detail.row.displayName + '」移出本机器人白名单并删除单群配置，历史消息和记忆会被保留。'}
        confirmLabel="确认移除"
        tone="danger"
        busy={deleting}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}

// ── 主列表页 ──────────────────────────────────────────────────

export function ConversationsPage() {
  const { botId, bots, notify } = useApp();
  const query = currentQuery();
  const urlBot = query.get('bot') || botId;
  const activeBotId = bots.some((b) => b.id === urlBot) ? urlBot : botId;

  const [selectedPeer, setSelectedPeer] = useState<string>(() => query.get('peer') || '');
  const [tab, setTab] = useState<ConversationKind>('group');
  const [keyword, setKeyword] = useState('');

  // 准入策略编辑态
  const [savingAccess, setSavingAccess] = useState(false);
  const [pendingOpenAccess, setPendingOpenAccess] = useState<BotAccessConfig | null>(null);
  const [openConfirmText, setOpenConfirmText] = useState('');

  // 手动添加弹窗状态
  const [addOpen, setAddOpen] = useState(false);
  const [addKind, setAddKind] = useState<'group' | 'c2c'>('group');
  const [addOpenid, setAddOpenid] = useState('');
  const [addName, setAddName] = useState('');
  const [addProfileId, setAddProfileId] = useState('');
  const [adding, setAdding] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);

  // 被拦一键放行输入备注名
  const [approveNames, setApproveNames] = useState<Record<string, string>>({});
  const [busyPeer, setBusyPeer] = useState('');

  useEffect(() => {
    const onHash = () => {
      const p = currentQuery().get('peer') || '';
      setSelectedPeer(p);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const listReq = useApi(
    (signal) => (activeBotId ? api.listConversations(activeBotId, {}, signal) : Promise.resolve(null)),
    [activeBotId],
  );
  const data = listReq.data;

  function openDetail(peer: string) {
    setSelectedPeer(peer);
    navigate('/conversations?' + new URLSearchParams({ bot: activeBotId, peer }));
  }

  function backToList() {
    setSelectedPeer('');
    navigate('/conversations?' + new URLSearchParams({ bot: activeBotId }), { replace: true });
    listReq.reload();
  }

  async function commitAccess(next: BotAccessConfig, confirm?: string) {
    if (!activeBotId) return;
    setSavingAccess(true);
    try {
      await api.saveConversationsAccess(activeBotId, next, confirm);
      setPendingOpenAccess(null);
      setOpenConfirmText('');
      notify('ok', '准入策略已更新（0 秒热生效）');
      listReq.reload();
    } catch (err) {
      const e = toApiError(err);
      notify('error', '保存准入策略失败：' + e.message, e.code);
    } finally {
      setSavingAccess(false);
    }
  }

  function handleModeChange(channel: 'group' | 'c2c', mode: BotAccessMode) {
    if (!data) return;
    const prevMode = data.access[channel].mode;
    if (prevMode === mode) return;
    const next: BotAccessConfig = {
      group: { ...data.access.group, allow: [...data.access.group.allow] },
      c2c: { ...data.access.c2c, allow: [...data.access.c2c.allow] },
    };
    next[channel].mode = mode;
    if (mode === 'open' && prevMode !== 'open') {
      setPendingOpenAccess(next);
      setOpenConfirmText('');
      return;
    }
    void commitAccess(next);
  }

  async function handleQuickToggle(row: ConversationRow) {
    setBusyPeer(row.peer);
    try {
      await api.updateConversation(activeBotId, row.peer, {
        enabled: !row.enabled,
        allowInAccess: !row.enabled && !row.inAllowlist,
      });
      notify('ok', (!row.enabled ? '已启用：' : '已停用：') + row.displayName + '（即时生效）');
      listReq.reload();
    } catch (err) {
      const e = toApiError(err);
      notify('error', '操作失败：' + e.message, e.code);
    } finally {
      setBusyPeer('');
    }
  }

  async function handleApproveBlocked(entry: BlockedPeerEntry) {
    setBusyPeer(entry.peer);
    try {
      const name = (approveNames[entry.peer] || '').trim();
      await api.approveConversation(activeBotId, {
        kind: entry.kind,
        openid: entry.openid,
        ...(name ? { name } : {}),
      });
      notify('ok', '已放行并加入白名单（0 秒热生效）');
      setApproveNames((prev) => {
        const next = { ...prev };
        delete next[entry.peer];
        return next;
      });
      listReq.reload();
    } catch (err) {
      const e = toApiError(err);
      notify('error', '放行失败：' + e.message, e.code);
    } finally {
      setBusyPeer('');
    }
  }

  async function handleSyncAllInfo() {
    if (!activeBotId) return;
    setSyncingAll(true);
    try {
      const res = await api.syncConversationInfo(activeBotId);
      listReq.reload();
      if (res.synced > 0) {
        notify('ok', `已同步 ${res.synced}/${res.total} 个会话资料` + (res.updated > 0 ? `，自动填充 ${res.updated} 个名称` : ''));
      } else if (res.total === 0) {
        notify('info', '当前没有可同步的已放行会话');
      } else {
        const firstErr = res.results.find((r) => !r.ok)?.error || '可能暂未开通对应平台接口权限';
        notify('info', '未能从 QQ 获取群名/资料：' + firstErr);
      }
    } catch (err) {
      const e = toApiError(err);
      notify('error', '同步失败：' + e.message, e.code);
    } finally {
      setSyncingAll(false);
    }
  }

  async function handleManualAdd() {
    const cleanId = addOpenid.trim();
    if (!cleanId) {
      notify('error', '请填写群聊或私聊 OpenID');
      return;
    }
    setAdding(true);
    try {
      await api.createConversation(activeBotId, {
        kind: addKind,
        openid: cleanId,
        name: addName.trim(),
        profileId: addProfileId || undefined,
      });
      notify('ok', '已添加并立即放行（无需重启机器人）');
      setAddOpen(false);
      setAddOpenid('');
      setAddName('');
      setAddProfileId('');
      setTab(addKind);
      listReq.reload();
    } catch (err) {
      const e = toApiError(err);
      notify('error', '添加失败：' + e.message, e.code);
    } finally {
      setAdding(false);
    }
  }

  const filteredItems = useMemo(() => {
    const items = (data?.items ?? []).filter((item) => item.kind === tab);
    const q = keyword.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) =>
      item.name.toLowerCase().includes(q)
      || item.displayName.toLowerCase().includes(q)
      || item.openid.toLowerCase().includes(q)
      || item.profileName.toLowerCase().includes(q),
    );
  }, [data?.items, tab, keyword]);

  const filteredBlocked = useMemo(() => {
    const items = data?.blocked ?? [];
    const q = keyword.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => item.openid.toLowerCase().includes(q) || item.peer.toLowerCase().includes(q));
  }, [data?.blocked, keyword]);

  if (bots.length === 0) {
    return (
      <div className="page">
        <PageHeader title="群聊与私聊" description="请先在「机器人」页面创建至少一个 QQ 机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="暂无机器人"
            description="创建机器人后，即可在这里独立管理每台机器人的群聊白名单、单群备注与权限覆写。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>前往创建机器人</button>}
          />
        </div></section>
      </div>
    );
  }

  if (selectedPeer && activeBotId) {
    return (
      <ConversationDetailView
        botId={activeBotId}
        peer={selectedPeer}
        onBack={backToList}
        onChanged={listReq.reload}
      />
    );
  }

  return (
    <div className="page conv-page">
      <PageHeader
        title="群聊与私聊"
        description="按机器人独立管理白名单、群备注、配置档绑定与单群权限；全部修改 0 秒热生效，无需重启。"
        meta={data ? (
          <span className="cell-inline">
            <Badge tone="info">{data.botName}</Badge>
            <Badge tone="ok">热生效 · 免重启</Badge>
            {!data.botEnabled ? <Badge tone="warn">机器人未启用</Badge> : null}
          </span>
        ) : null}
        actions={(
          <div className="row-actions">
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => void handleSyncAllInfo()} disabled={syncingAll || listReq.loading}>
              {syncingAll ? '同步中…' : '同步 QQ 群名'}
            </button>
            <button type="button" className="btn btn-sm" onClick={listReq.reload} disabled={listReq.loading}>刷新</button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => {
                setAddKind(tab === 'c2c' ? 'c2c' : 'group');
                setAddOpen(true);
              }}
            >
              + 添加群聊 / 私聊
            </button>
          </div>
        )}
      />

      {listReq.error ? <ErrorNote error={listReq.error} onRetry={listReq.reload} /> : null}

      {/* 本机器人准入策略条 */}
      {data ? (
        <section className="panel">
          <div className="panel-pad conv-access-bar">
            <div className="conv-access-item">
              <div className="conv-access-label">
                <strong>群聊准入策略</strong>
                <span className="muted">不同机器人的群 OpenID 相互独立</span>
              </div>
              <NiceSelect
                variant="compact"
                ariaLabel="群聊准入策略"
                menuAlign="right"
                menuMinWidth={200}
                value={data.access.group.mode}
                disabled={savingAccess}
                options={[
                  { value: 'allowlist', label: '仅白名单', badge: data.access.group.allow.length + ' 个' },
                  { value: 'open', label: '全部放行（危险）' },
                  { value: 'disabled', label: '全部关闭' },
                ]}
                onChange={(next) => handleModeChange('group', next as BotAccessMode)}
              />
            </div>

            <div className="conv-access-item">
              <div className="conv-access-label">
                <strong>私聊准入策略</strong>
                <span className="muted">控制谁可以私聊本机器人</span>
              </div>
              <NiceSelect
                variant="compact"
                ariaLabel="私聊准入策略"
                menuAlign="right"
                menuMinWidth={200}
                value={data.access.c2c.mode}
                disabled={savingAccess}
                options={[
                  { value: 'allowlist', label: '仅白名单', badge: data.access.c2c.allow.length + ' 个' },
                  { value: 'open', label: '全部放行（危险）' },
                  { value: 'disabled', label: '全部关闭' },
                ]}
                onChange={(next) => handleModeChange('c2c', next as BotAccessMode)}
              />
            </div>
          </div>

          {pendingOpenAccess ? (
            <div className="conv-open-confirm">
              <div className="note note-warn">
                <span className="note-title">切换为「全部放行」需要二次确认</span>
                <span className="note-text">全部放行后，任何能联系到此机器人的群或用户都可触发 AI 对话。请输入 OPEN 确认：</span>
              </div>
              <div className="row-actions">
                <input
                  className="input"
                  style={{ maxWidth: 180 }}
                  placeholder="输入 OPEN"
                  value={openConfirmText}
                  onChange={(e) => setOpenConfirmText(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={savingAccess || openConfirmText.trim() !== 'OPEN'}
                  onClick={() => void commitAccess(pendingOpenAccess, 'OPEN')}
                >
                  确认开放
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => { setPendingOpenAccess(null); setOpenConfirmText(''); }}
                >
                  取消
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* 手动添加表单（展开式内联面板，轻量无遮挡） */}
      {addOpen ? (
        <section className="panel">
          <header className="panel-head">
            <div>
              <h2 className="panel-title">添加群聊或私聊</h2>
              <p className="panel-desc">直接填入 QQ 机器人回调日志里的群/用户 OpenID（注意不是 QQ 群号），保存后立即放行。</p>
            </div>
          </header>
          <div className="panel-pad conv-add-grid">
            <Field label="类型" htmlFor="add-kind">
              <NiceSelect
                id="add-kind"
                ariaLabel="会话类型"
                value={addKind}
                options={[
                  { value: 'group', label: '群聊' },
                  { value: 'c2c', label: '私聊' },
                ]}
                onChange={(next) => setAddKind(next as 'group' | 'c2c')}
              />
            </Field>
            <Field label="OpenID" htmlFor="add-openid" required>
              <input
                id="add-openid"
                className="input mono"
                value={addOpenid}
                placeholder="例如 D9DC35EFB48782C375FE92DD481321A7"
                onChange={(e) => setAddOpenid(e.target.value)}
              />
            </Field>
            <Field label="备注名（可选）" htmlFor="add-name">
              <input
                id="add-name"
                className="input"
                value={addName}
                placeholder={addKind === 'group' ? '例如：主力亲友群' : '例如：我的私聊'}
                onChange={(e) => setAddName(e.target.value)}
              />
            </Field>
            <Field label="绑定配置档（可选）" htmlFor="add-profile">
              <NiceSelect
                id="add-profile"
                ariaLabel="绑定配置档"
                value={addProfileId}
                options={[
                  { value: '', label: '使用默认配置档' },
                  ...(data?.profiles ?? []).map((p) => ({
                    value: p.id,
                    label: p.name,
                    badge: p.isDefault ? '默认' : undefined,
                  })),
                ]}
                onChange={(next) => setAddProfileId(next)}
              />
            </Field>
          </div>
          <div className="panel-pad conv-add-actions">
            <button type="button" className="btn btn-sm btn-primary" disabled={adding || !addOpenid.trim()} onClick={() => void handleManualAdd()}>
              {adding ? '添加中…' : '添加并放行'}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setAddOpen(false)}>取消</button>
          </div>
        </section>
      ) : null}

      {/* 分组 Tab 与搜索 */}
      <div className="conv-toolbar">
        <Tabs
          items={[
            { id: 'group', label: '群聊', count: data?.counts.group ?? 0 },
            { id: 'c2c', label: '私聊', count: data?.counts.c2c ?? 0 },
            { id: 'blocked', label: '最近被拦', count: data?.counts.blocked ?? 0 },
          ]}
          value={tab}
          onChange={(id) => setTab(id as ConversationKind)}
        />
        <input
          type="search"
          className="input conv-search"
          placeholder="搜索群名、OpenID 或配置档…"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
      </div>

      {/* 群聊 / 私聊列表 */}
      {tab !== 'blocked' ? (
        <section className="panel">
          {listReq.loading && !data ? (
            <div className="panel-pad"><span className="skeleton skeleton-block" /></div>
          ) : filteredItems.length === 0 ? (
            <div className="panel-pad">
              <EmptyState
                title={tab === 'group' ? '暂无已登记群聊' : '暂无已登记私聊'}
                description={keyword ? '没有匹配筛选条件的会话。' : '可在群里 @ 机器人后到「最近被拦」一键放行，或点右上角手动添加 OpenID。'}
              />
            </div>
          ) : (
            <div className="conv-list">
              {filteredItems.map((row) => {
                const overrideCount = Object.keys(row.overrides || {}).length;
                return (
                  <div className="conv-row" key={row.peer}>
                    <div className="conv-row-main">
                      <div className="conv-row-title">
                        <button type="button" className="conv-row-link" onClick={() => openDetail(row.peer)}>
                          {row.displayName}
                        </button>
                        {accessStatusBadge(row)}
                        <Badge tone="idle">{row.profileName}</Badge>
                        <Badge tone={row.reply === 'paused' ? 'warn' : 'info'}>
                          {REPLY_LABELS[row.reply] || row.reply}
                        </Badge>
                        {overrideCount > 0 ? <Badge tone="info">覆写 {overrideCount} 项</Badge> : null}
                      </div>
                      <div className="conv-row-meta">
                        <CopyButton text={row.openid} label="复制" />
                        {row.kind === 'group' ? <span>群友 {row.memberCount} 人</span> : null}
                        {row.admins.length > 0 ? <span>群管理员 +{row.admins.length}</span> : null}
                        {row.blockedMembers.length > 0 ? <span>已拉黑 {row.blockedMembers.length} 人</span> : null}
                        {row.lastAt > 0 ? <span>最近活跃 {fmtTimeSmart(row.lastAt)}</span> : null}
                      </div>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={busyPeer === row.peer}
                        onClick={() => void handleQuickToggle(row)}
                      >
                        {row.enabled ? '停用' : '启用'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => openDetail(row.peer)}
                      >
                        管理设置
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : (
        /* 最近被拦列表（一键热放行） */
        <section className="panel">
          {filteredBlocked.length === 0 ? (
            <div className="panel-pad">
              <EmptyState
                title="暂无最近拦截记录"
                description="当未在白名单中的新群或新私聊尝试联系本机器人时，会自动出现在这里，支持一键放行并实时生效。"
              />
            </div>
          ) : (
            <div className="conv-list">
              {filteredBlocked.map((entry) => (
                <div className="conv-row" key={entry.peer}>
                  <div className="conv-row-main">
                    <div className="conv-row-title">
                      <Badge tone="warn">{entry.kind === 'group' ? '群聊' : '私聊'}</Badge>
                      <strong className="mono">{entry.openid}</strong>
                      <CopyButton text={entry.openid} label="复制" />
                    </div>
                    <div className="conv-row-meta">
                      <span>原因：{BLOCK_REASON_LABELS[entry.reason] || entry.reason}</span>
                      <span>累计拦截 {entry.count} 次</span>
                      {entry.at > 0 ? <span>最近 {fmtTimeSmart(entry.at)}</span> : null}
                    </div>
                  </div>
                  <div className="row-actions conv-approve-actions">
                    <input
                      className="input conv-approve-name"
                      placeholder="可选：起个中文名"
                      value={approveNames[entry.peer] || ''}
                      onChange={(e) => setApproveNames((prev) => ({ ...prev, [entry.peer]: e.target.value }))}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busyPeer === entry.peer}
                      onClick={() => void handleApproveBlocked(entry)}
                    >
                      {busyPeer === entry.peer ? '放行中…' : '立即放行'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

export { ACCESS_MODE_LABELS };
