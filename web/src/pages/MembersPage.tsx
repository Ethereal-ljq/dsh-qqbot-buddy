/**
 * pages/MembersPage —— 群友库：openid、昵称、人工备注与画像 JSON（按 bot 共享）。
 *
 * 数据源：GET /api/members?bot=、POST /api/members、PATCH/DELETE /api/members/:id?bot=。
 * 服务端按 (botId, openid) upsert，空值不会冲掉已有昵称/备注；profileJson 是对象浅合并，null 清空。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { api, toApiError } from '../api/client';
import type { Member } from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { DataTable, type Column } from '../components/DataTable';
import { Drawer } from '../components/Drawer';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { MemberMark, MemberRecord, memberSummary } from './MemberRecord';
import { PageHeader } from '../components/PageHeader';
import { NiceSelect } from '../components/NiceSelect';
import { Badge } from '../components/Status';
import { fmtTimeSmart, prettyJson } from '../lib/format';
import { confirmDiscard, currentPath, currentQuery, navigate } from '../router';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

function recordTarget(botId: string) {
  const query = currentQuery();
  return query.get('bot') === botId ? query.get('member') : null;
}

function shortPeerId(peer: string): string {
  const id = peer.startsWith('group:') ? peer.slice(6) : peer;
  if (id.length <= 10) return id;
  return id.slice(0, 6) + '…' + id.slice(-4);
}

export function MembersPage() {
  const { botId, bots, bot, notify } = useApp();
  const [selectedGroup, setSelectedGroup] = useState<string>(() => currentQuery().get('peer') || '');
  const groupsReq = useApi((signal) => (botId ? api.listMemberGroups(botId, signal) : Promise.resolve([])), [botId]);
  const members = useApi(
    (signal) => (botId ? api.listMembers(botId, { peer: selectedGroup || undefined }, signal) : Promise.resolve([])),
    [botId, selectedGroup],
  );
  const relationPrompt = useApi((signal) => (botId ? api.memberRelationPrompt(botId, signal) : Promise.resolve(null)), [botId]);
  const relationRoute = relationPrompt.data?.effectiveRoute ?? relationPrompt.data?.chatRoute;
  const [relationPromptOpen, setRelationPromptOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [target, setTarget] = useState(() => recordTarget(botId));
  const position = useRef<{ top: number; opener: HTMLElement | null } | null>(null);
  useEffect(() => {
    const sync = () => {
      setTarget(recordTarget(botId));
      const p = currentQuery().get('peer');
      if (p !== null) setSelectedGroup(p);
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, [botId]);
  useEffect(() => {
    setSelectedGroup(currentQuery().get('peer') || '');
  }, [botId]);
  useLayoutEffect(() => {
    if (target) window.scrollTo(0, 0);
    else if (position.current) {
      window.scrollTo(0, position.current.top);
      position.current.opener?.focus({ preventScroll: true });
      position.current = null;
    }
  }, [target]);
  const [deleteTarget, setDeleteTarget] = useState<Member | null>(null);
  const [deleting, setDeleting] = useState(false);

  const items = useMemo(() => (members.data ?? []).filter(item => item.botId === botId), [members.data, botId]);
  const rows = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    if (keyword === '') return items;
    return items.filter((member) =>
      [member.nickname || '', member.openid, member.note || '', prettyJson(member.profileJson ?? {})]
        .some((field) => field.toLowerCase().includes(keyword)),
    );
  }, [items, filter]);

  function openRecord(member?: Member, edit = false) {
    position.current = { top: window.scrollY, opener: document.activeElement as HTMLElement | null };
    const query = new URLSearchParams({ bot: botId, member: member ? String(member.id) : 'new' });
    if (edit) query.set('edit', '1');
    navigate('/members?' + query);
  }

  function backToList() {
    navigate('/members', { replace: true });
    setTarget(null);
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteMember(deleteTarget.id, botId);
      notify('ok', '已删除群友：' + (deleteTarget.nickname || deleteTarget.openid));
      setDeleteTarget(null);
      members.reload();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '删除失败：' + error.message, error.code);
    } finally {
      setDeleting(false);
    }
  };

  const columns: Array<Column<Member>> = [
    {
      key: 'member',
      title: '群友',
      render: (member) => {
        const groupNick = selectedGroup ? (member.groupNickname || member.groupNicknames?.[selectedGroup] || '') : '';
        const groupRole = selectedGroup ? (member.groupRole || member.groupRoles?.[selectedGroup] || '') : '';
        const primary = groupNick || member.nickname || '未命名群友';
        const qqNickSub = groupNick && member.nickname && groupNick !== member.nickname ? 'QQ: ' + member.nickname + ' · ' : '';
        return (
          <button type="button" className="member-open" onClick={() => openRecord(member)}>
            <MemberMark member={member} />
            <span>
              {primary}
              {groupRole === 'owner' ? <Badge tone="warn">群主</Badge> : groupRole === 'admin' ? <Badge tone="info">群管</Badge> : null}
              <small>{qqNickSub}…{member.openid.slice(-6)}</small>
            </span>
          </button>
        );
      },
    },
    {
      key: 'groups',
      title: '所属群聊',
      render: (member) => {
        const entries = member.groupEntries ?? [];
        if (entries.length === 0) return <span className="cell-sub">—</span>;
        return (
          <div className="row-actions" style={{ gap: 4, flexWrap: 'wrap' }}>
            {entries.slice(0, 3).map((g) => (
              <button
                key={g.peer}
                type="button"
                className="btn btn-sm btn-ghost"
                style={{ padding: '1px 7px', fontSize: 11, height: 'auto', minHeight: 22 }}
                title={'按群聊筛选：' + (g.name || g.peer)}
                onClick={() => setSelectedGroup(selectedGroup === g.peer ? '' : g.peer)}
              >
                {g.name || '群 ' + shortPeerId(g.peer)}
                {g.groupRole === 'owner' ? ' · 群主' : g.groupRole === 'admin' ? ' · 群管' : ''}
              </button>
            ))}
            {entries.length > 3 ? <Badge tone="idle">+{entries.length - 3}</Badge> : null}
          </div>
        );
      },
    },
    {
      key: 'note',
      title: '人工备注',
      render: (member) => (
        <span className="memory-text" title={member.note || ''}>{member.note || '—'}</span>
      ),
    },
    {
      key: 'profile',
      title: '画像',
      render: member => <span className="memory-text">{memberSummary(member)}</span>,
    },
    {
      key: 'updatedAt',
      title: '更新时间',
      width: '136px',
      render: (member) => <span className="mono cell-sub">{fmtTimeSmart(member.updatedAt)}</span>,
    },
    {
      key: 'actions',
      title: '',
      width: '132px',
      align: 'right',
      render: (member) => (
        <div className="row-actions">
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => openRecord(member, true)}>编辑</button>
          <button type="button" className="btn btn-sm btn-danger-text" onClick={() => setDeleteTarget(member)}>删除</button>
        </div>
      ),
    },
  ];

  if (bots.length === 0) {
    return (
      <div className="page">
        <PageHeader title="群友库" description="请先创建机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="还没有机器人"
            description="群友档案挂在 bot 下，与配置档无关。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去创建机器人</button>}
          />
        </div></section>
      </div>
    );
  }

  if (!botId) {
    return (
      <div className="page">
        <PageHeader title="群友库" description="先选择作用域机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState title="未选择机器人" description="顶栏选择机器人后即可管理该 bot 的群友库。" />
        </div></section>
      </div>
    );
  }

  const selected = items.find(item => String(item.id) === target);
  const close = () => { if (confirmDiscard('返回群友库')) backToList(); };
  return (
    <>
      {target && (selected || target === 'new' ? (
        <MemberRecord key={target} member={selected ?? null} botId={botId} botName={bot?.name || botId}
          editing={currentQuery().get('edit') === '1'} onBack={close}
          onSaved={saved => {
            notify('ok', '已保存群友：' + (saved.nickname || saved.openid));
            if (currentPath() !== '/members' || recordTarget(botId) !== target) return;
            backToList();
            members.reload();
          }} />
      ) : <div className="page">
        <button className="btn" onClick={backToList}>‹ 返回群友库</button>
        {members.loading ? '正在读取群友资料…' : '未找到群友，请返回列表刷新。'}
      </div>)}
      <div className="page member-list" hidden={Boolean(target)}>
        <PageHeader
          title="群友库"
          description={'当前机器人：' + (bot?.name || botId) + '。同一机器人下共享群友档案与头像，支持按群聊筛选。'}
          actions={<><a className="btn" href={'#/conversations?bot=' + encodeURIComponent(botId)}>管理群聊与权限</a>
            <button type="button" className="btn btn-primary" onClick={() => openRecord()}>登记群友</button></>}
        />

        <details className="member-options"><summary>关系评估与提示词设置</summary>
        <div className="hint-strip">
          <span className="hint-label">注入与关系</span>
          <span className="hint-text">
            群友在任意群聊中发言后会自动关联所属群聊，可在下方按群聊筛选；给群聊起中文名后此处同步显示。
            {relationPrompt.data ? (
              <>
                每日关系增量评估：<Badge tone={relationPrompt.data.enabled ? 'ok' : 'idle'}>{relationPrompt.data.enabled ? '已启用' : '未启用'}</Badge>
                {relationRoute ? <>（模型 <code className="inline-code mono">{relationRoute.provider + '/' + relationRoute.model}</code>）</> : null}。
              </>
            ) : '删除只从库中移除，不影响 QQ 侧数据。'}
          </span>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setRelationPromptOpen(true)}
            >
              关系评估提示词
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => navigate('/profiles?group=data&section=members')}
            >
              群友注入设置 →
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => navigate('/profiles?group=daily&section=relation')}
            >
              关系增量设置 →
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => navigate('/profiles?editor=preview')}
            >
              提示词预览 →
            </button>
          </div>
        </div></details>

        <section className="panel">
          <header className="panel-head">
            <div>
              <h2 className="panel-title">
                {selectedGroup
                  ? ('群内成员：' + ((groupsReq.data ?? []).find(g => g.peer === selectedGroup)?.name || shortPeerId(selectedGroup)))
                  : '全部群友'}
              </h2>
              <p className="panel-desc">共 {members.data?.length ?? 0} 人；按当前机器人独立管理。</p>
            </div>
            <div className="panel-tools">
              <NiceSelect
                variant="compact"
                ariaLabel="按群聊筛选群友"
                menuMinWidth={210}
                value={selectedGroup}
                options={[
                  { value: '', label: '全部群聊' },
                  ...(groupsReq.data ?? []).map((g) => ({
                    value: g.peer,
                    label: g.name || '群 ' + shortPeerId(g.peer),
                    badge: g.memberCount + '人',
                  })),
                ]}
                onChange={(next) => setSelectedGroup(next)}
              />
              <label className="toolbar-search">
                <span className="search-icon" aria-hidden="true">⌕</span>
                <input
                  className="input search-input"
                  data-search-input
                  placeholder="按昵称 / openid / 备注过滤"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                />
              </label>
              <button type="button" className="btn btn-sm btn-ghost" onClick={members.reload}>刷新</button>
            </div>
          </header>
          <div className="panel-body flush">
            {members.error && !members.error.unimplemented && !members.data ? (
              <div className="panel-pad"><ErrorNote error={members.error} onRetry={members.reload} /></div>
            ) : (
              <DataTable
                columns={columns}
                rows={rows}
                rowKey={(member) => member.id}
                loading={members.loading}
                skeletonRows={5}
                empty={(
                  <EmptyState
                    title={filter ? '没有匹配的群友' : '群友库还是空的'}
                    description={filter ? '换个关键词试试。' : '群友的 openid 会在收消息时自动入库；也可以手动登记。'}
                    action={filter
                      ? <button type="button" className="btn btn-sm" onClick={() => setFilter('')}>清空过滤</button>
                      : <button type="button" className="btn btn-primary btn-sm" onClick={() => openRecord()}>登记群友</button>}
                  />
                )}
              />
            )}
          </div>
        </section>

        <Drawer
          targetBot={{ id: botId, name: bot?.name }}
          open={relationPromptOpen}
          title="群友关系增量评估提示词"
          subtitle="每日按互动调整群友关系档位（-2..2）时发给旁路 LLM 的真实提示词与防刷分规则。"
          onClose={() => setRelationPromptOpen(false)}
          footer={(
            <>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => { setRelationPromptOpen(false); navigate('/profiles?group=daily&section=relation'); }}
              >
                去调整关系增量设置 →
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => { setRelationPromptOpen(false); navigate('/models?tab=llm'); }}
              >
                对话模型 →
              </button>
              {relationPrompt.data ? (
                <CopyButton text={relationPrompt.data.prompt} label="复制提示词" />
              ) : null}
            </>
          )}
        >
          {relationPrompt.loading && !relationPrompt.data ? (
            <p className="muted">正在读取关系评估提示词…</p>
          ) : relationPrompt.error ? (
            <ErrorNote error={relationPrompt.error} onRetry={relationPrompt.reload} />
          ) : relationPrompt.data ? (
            <div className="sys-stack">
              <dl className="kv">
                <div className="kv-row">
                  <dt>功能状态</dt>
                  <dd>
                    <Badge tone={relationPrompt.data.enabled ? 'ok' : 'idle'}>
                      {relationPrompt.data.enabled ? '已启用' : '未启用'}
                    </Badge>
                    {' '}
                    <Badge tone="idle">
                      {relationPrompt.data.allowManual ? '允许调整人工备注群友' : '默认保护人工备注群友'}
                    </Badge>
                  </dd>
                </div>
                <div className="kv-row">
                  <dt>使用模型</dt>
                  <dd className="mono">
                    {relationRoute
                      ? relationRoute.provider + '/' + relationRoute.model
                      : '宿主默认模型'}
                  </dd>
                </div>
                <div className="kv-row">
                  <dt>防刷分约束</dt>
                  <dd className="mono">
                    档位 {relationPrompt.data.rules.levelMin}..{relationPrompt.data.rules.levelMax} ·
                    冷却 {relationPrompt.data.rules.cooldownDays} 天 ·
                    单周上限 ±{relationPrompt.data.rules.weekCap} ·
                    单日最多改 {relationPrompt.data.rules.maxChanges} 人 ·
                    至少 {relationPrompt.data.rules.minSpeakerMessages} 条发言
                  </dd>
                </div>
              </dl>
              <div className="form-stack">
                <div className="preview-full-head">
                  <h3 className="subsection-title">评估提示词模板</h3>
                  <CopyButton text={relationPrompt.data.prompt} label="复制模板" />
                </div>
                <pre className="prompt-section-text mono">{relationPrompt.data.prompt}</pre>
              </div>
            </div>
          ) : null}
        </Drawer>

        <ConfirmDialog
          open={deleteTarget !== null}
          title="删除群友"
          message={<span>从群友库删除 <strong>{deleteTarget?.nickname || deleteTarget?.openid}</strong>？该操作不可撤销。</span>}
          confirmLabel="删除"
          busy={deleting}
          onCancel={() => { if (!deleting) setDeleteTarget(null); }}
          onConfirm={() => void confirmDelete()}
        />
      </div>
    </>
  );
}
