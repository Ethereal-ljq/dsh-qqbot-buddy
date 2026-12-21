/**
 * pages/ProfilesPage —— 配置档（只装配置内容）。
 *
 * 配置档编辑器完全由 GET /api/schema 的 profile 级设置项驱动（ProfileFields），
 * 保存时只提交本次修改的差异路径；schema 未装配时退回原始 JSON 编辑。
 * 作用域绑定属于机器人（哪个群用哪份配置），已移到「机器人」页的详情抽屉。
 *
 * 子 tab 收敛：schema 的 15 个分节平铺成 tab 太碎，后端用 groups 把它们合并成 5 组
 * （对话与人设 / 模型与语音 / 能力与权限 / 记忆与数据 / 群日报）。组 tab 之下按分节
 * 纵向堆叠渲染，分节标题与说明保留；旧后端没有 groups 时自动回退成「一分节一 tab」。
 */
import { useEffect, useMemo, useState } from 'react';

import { api, toApiError } from '../api/client';
import type { Profile, SchemaGroup, SchemaSection } from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { DefaultsEditor } from '../components/DefaultsEditor';
import { Drawer } from '../components/Drawer';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { PageHeader } from '../components/PageHeader';
import { PromptPreview } from '../components/PromptPreview';
import { ProfileFields, commonSettings } from '../components/ProfileFields';
import { modelPairError } from '../lib/modelFields';
import { Badge } from '../components/Status';
import { Tabs } from '../components/Tabs';
import { prettyJson } from '../lib/format';
import { getPath, pathsToPatch } from '../lib/objects';
import { botHomePath, currentQuery, navigate } from '../router';
import { confirmDiscard, useDraftGuard, useDrawerDraft } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

export function ProfilesPage() {
  const {
    state, bot, botId, bots, profiles, activeProfile, reloadState, notify,
  } = useApp();
  const schema = useApi((signal) => api.schema(signal), []);
  const policy=useApi(signal=>botId?api.policyView(botId,undefined,signal):Promise.resolve(null),[botId]);
  const managed=policy.data && policy.data.botId===botId && policy.data.mode!=='legacy' ? policy.data : null;
  const schemaReady = (schema.data?.items.length ?? 0) > 0;
  /** 供 JSX 里的 map 回调使用（属性访问的收窄不跨闭包，用 const 保留）。 */
  const schemaData = schema.data;

  // ── 配置档 ────────────────────────────────────────────────
  const [selectedId, setSelectedId] = useState('');
  const [pendingSelectId, setPendingSelectId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [dirty, setDirty] = useState<Record<string, unknown>>({});
  const [rawText, setRawText] = useState('{}');
  const [rawError, setRawError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Profile | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** 编辑区顶栏 tab：schema group id / '__raw__' / 'preview'。 */
  const [editorTab, setEditorTab] = useState<string>(() => {
    const q = currentQuery();
    if (q.get('editor') === 'preview') return 'preview';
    return q.get('group') || 'common';
  });
  const [targetSection, setTargetSection] = useState<string>(() => currentQuery().get('section') || '');
  const [targetProfileId, setTargetProfileId] = useState<string>(() => currentQuery().get('profile') || '');

  const [viewMode, setViewMode] = useState<'profiles' | 'defaults'>(() => (
    currentQuery().get('tab') === 'defaults' ? 'defaults' : 'profiles'
  ));

  // 响应其他页带查询参数跳入配置档（?group=data&section=memory / ?editor=preview / ?tab=defaults / ?profile=id）
  useEffect(() => {
    const onHash = () => {
      setKeyword('');
      setChangedOnly(false);
      const q = currentQuery();
      setViewMode(q.get('tab') === 'defaults' ? 'defaults' : 'profiles');
      const nextProfile = q.get('profile') || '';
      if (nextProfile) setTargetProfileId(nextProfile);
      const nextSection = q.get('section') || '';
      setTargetSection(nextSection);
      if (q.get('editor') === 'preview') {
        setEditorTab('preview');
      } else {
        setEditorTab(q.get('group') || 'common');
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const selected = profiles.find((profile) => profile.id === selectedId) ?? null;
  const dirtyCount = Object.keys(dirty).length;
  const hasChanges = Boolean(selected) && (
    dirtyCount > 0
    || name.trim() !== selected?.name
    || isDefault !== selected?.isDefault
    || (!schemaReady && rawText !== prettyJson(selected?.data ?? {}))
  );

  const profileLabel = '「' + bot?.name + '」的配置档「' + selected?.name + '」';
  useDraftGuard(hasChanges, profileLabel);
  const cancelCreate = useDrawerDraft(createOpen, { newName }, '新建配置档', () => {
    setNewName('');
    setCreateError(null);
    setCreateOpen(false);
  });
  const changeMode = (id: string) => {
    if (id !== viewMode && !confirmDiscard(id === 'defaults' ? '打开全局新建模板' : '返回机器人配置档')) return;
    if (id === 'defaults' && selected) {
      setDirty({});
      setName(selected.name);
      setIsDefault(selected.isDefault);
      setRawText(prettyJson(selected.data));
      setRawError(null);
    }
    setViewMode(id as 'profiles' | 'defaults');
  };

  /** 只保留包含 profile 级设置项的分区（按 schema order 排序）。 */
  const profileSections = useMemo<SchemaSection[]>(() => {
    const payload = schema.data;
    if (!payload) return [];
    const seen = new Set<string>();
    const sections: SchemaSection[] = [];
    for (const item of payload.items) {
      if (item.scope !== 'profile') continue;
      const id = item.section || 'other';
      if (seen.has(id)) continue;
      seen.add(id);
      const definition = payload.sections.find((section) => section.id === id);
      sections.push({
        id,
        label: definition?.label || (id === 'other' ? '其他' : id),
        order: definition?.order ?? (id === 'other' ? 999 : 500),
        desc: definition?.desc,
        group: definition?.group,
      });
    }
    return sections.sort((a, b) => (a.order ?? 500) - (b.order ?? 500));
  }, [schema.data]);

  /** 一级组：把 profile 级分节按 schema.groups 合并（旧后端无 groups 时一分节一组）。 */
  const profileGroups = useMemo<Array<SchemaGroup & { sections: SchemaSection[] }>>(() => {
    const payload = schema.data;
    if (!payload) return [];
    const definitions = payload.groups && payload.groups.length > 0 ? payload.groups : null;
    const groups = new Map<string, SchemaGroup & { sections: SchemaSection[] }>();
    for (const section of profileSections) {
      const definition = definitions?.find((group) => group.id === section.group);
      const id = definition ? definition.id : (definitions ? 'other' : section.id);
      let group = groups.get(id);
      if (!group) {
        group = {
          id,
          label: definition?.label || (definitions ? '其他' : section.label),
          order: definition?.order ?? (definitions ? 999 : (section.order ?? 500)),
          desc: definition?.desc,
          sections: [],
        };
        groups.set(id, group);
      }
      group.sections.push(section);
    }
    return [...groups.values()].sort((a, b) => (a.order ?? 500) - (b.order ?? 500));
  }, [profileSections, schema.data]);

  const [manage, setManage] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [changedOnly, setChangedOnly] = useState(false);
  const search = keyword.trim().toLowerCase();
  const filtering = schemaReady && (Boolean(search) || changedOnly);
  const effective = (key: string) => Object.hasOwn(dirty, key) ? dirty[key] :
    getPath(selected?.data, key, schemaData?.items.find(item => item.key === key)?.default);
  const mode = effective('reply.mode');
  let policyError = '';
  if (schemaReady && Object.keys(dirty).some(key => key.startsWith('compaction.'))) {
    const threshold = Number(effective('compaction.thresholdPercent'));
    const retain = Number(effective('compaction.retainPercent'));
    if (![threshold, retain].every(n => Number.isInteger(n) && n >= 1 && n <= 100)) {
      policyError = '上下文压缩百分比必须是 1 到 100 的整数';
    } else if (retain >= threshold) policyError = '近期原文保留比例必须小于压缩触发比例';
  }
  // 隐藏不生效的参数时保留草稿，搜索和已改列表仍能直接找到它们。
  const conditions: Record<string, [boolean, string]> = {
    'reply.probability': [mode === 'probability', '按概率回复'],
    'reply.intervalMs': [mode === 'interval', '按间隔回复'],
    'reply.debounceMs': [mode === 'adaptive', '自适应回复'],
    'reply.cooldownMs': [mode === 'adaptive', '自适应回复'],
    'reply.maxWaitMs': [mode === 'adaptive', '自适应回复'],
    'reply.maxBubbles': [Boolean(effective('reply.splitBubbles')), '分条发送'],
    'workspace.allowedPaths': [effective('workspace.scope') === 'paths', '会话工作区 + 指定目录'],
  };
  const visibleSchema = schemaData ? {
    ...schemaData,
    items: schemaData.items.filter(item => item.scope === 'profile' &&
      !managed?.policyFields.includes(item.key) &&
      (!changedOnly || Object.hasOwn(dirty, item.key)) &&
      [item.label, item.key, item.help, profileSections.find(s => s.id === item.section)?.label]
        .some(text => text?.toLowerCase().includes(search)))
      .flatMap(item => {
        const condition = conditions[item.key];
        if (!condition || condition[0]) return [item];
        return filtering ? [{ ...item, help: '启用「' + condition[1] + '」后才生效。' }] : [];
      }),
  } : null;
  function selectChapter(id: string) {
    setKeyword('');
    setChangedOnly(false);
    setTargetSection('');
    setEditorTab(id);
    window.scrollTo(0, 0);
  }
  const activeGroup = profileGroups.find((group) => group.id === editorTab) ?? null;

  const sections = filtering && visibleSchema ? profileSections.filter(section =>
    visibleSchema.items.some(item => (item.section || 'other') === section.id)) : activeGroup?.sections ?? [];

  const groupBySection = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of profileGroups) {
      for (const section of group.sections) map.set(section.id, group.id);
    }
    return map;
  }, [profileGroups]);

  const dirtyByGroup = useMemo(() => {
    const counts: Record<string, number> = {};
    if (!schema.data) return counts;
    const sectionByKey = new Map(schema.data.items.map((item) => [item.key, item.section || 'other']));
    for (const key of Object.keys(dirty)) {
      const section = sectionByKey.get(key) || 'other';
      const groupId = groupBySection.get(section) || section;
      counts[groupId] = (counts[groupId] || 0) + 1;
    }
    return counts;
  }, [dirty, schema.data, groupBySection]);

  useEffect(() => {
    // 若 URL 仅传了 ?section=memory 等，自动定位到其所属分组
    if (targetSection && editorTab !== 'preview') {
      const resolvedGroup = groupBySection.get(targetSection);
      if (resolvedGroup && resolvedGroup !== editorTab) {
        setEditorTab(resolvedGroup);
        return;
      }
    }
    if (editorTab === 'preview' || schema.loading || (editorTab === 'common' && schemaReady)) return;
    if (profileGroups.some((group) => group.id === editorTab)) return;
    // schema 未就绪时停在原始 JSON；加载完成后自动切到第一个组
    if (!schemaReady) {
      if (editorTab !== '__raw__') setEditorTab('__raw__');
      return;
    }
    setEditorTab('common');
  }, [profileGroups, editorTab, schemaReady, schema.loading, targetSection, groupBySection]);

  // 深链指定了 ?section=... 时，等待分组表单渲染后滚到对应分节
  useEffect(() => {
    if (!targetSection || editorTab === 'preview' || !schemaReady) return;
    const timer = window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>('[data-section-id="' + targetSection + '"]');
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setTargetSection('');
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [targetSection, editorTab, schemaReady, selectedId]);

  useEffect(() => {
    if (profiles.length === 0) {
      if (selectedId !== '') setSelectedId('');
      return;
    }
    if (targetProfileId && profiles.some((profile) => profile.id === targetProfileId)) {
      if (selectedId !== targetProfileId) setSelectedId(targetProfileId);
      setTargetProfileId('');
      return;
    }
    if (selectedId && profiles.some((profile) => profile.id === selectedId)) return;
    setSelectedId(activeProfile?.id ?? profiles[0].id);
  }, [profiles, selectedId, activeProfile, targetProfileId]);

  useEffect(() => {
    if (!selected) {
      setDirty({});
      setName('');
      setIsDefault(false);
      setRawText('{}');
      setRawError(null);
      return;
    }
    setDirty({});
    setManage(false);
    setChangedOnly(false);
    setName(selected.name);
    setIsDefault(selected.isDefault);
    setRawText(prettyJson(selected.data));
    setRawError(null);
  }, [selected?.id, selected?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const switchProfile = (profileId: string) => {
    if (profileId === selectedId) return;
    if (hasChanges) {
      setPendingSelectId(profileId);
      return;
    }
    setSelectedId(profileId);
  };

  const saveProfile = async () => {
    if (!selected) return;
    const trimmedName = name.trim();
    if (trimmedName === '') {
      setManage(true);
      notify('error', '配置档名称不能为空');
      return;
    }
    const patch: { name?: string; data?: Record<string, unknown>; isDefault?: boolean } = {};
    if (trimmedName !== selected.name) patch.name = trimmedName;
    if (isDefault !== selected.isDefault) patch.isDefault = isDefault;

    if (schemaReady) {
      const issue = modelPairError(selected.data, dirty);
      if (issue) return notify('error', issue);
      if (policyError) return;
      if (dirtyCount > 0) patch.data = pathsToPatch(dirty);
    } else {
      try {
        const parsed: unknown = rawText.trim() === '' ? {} : JSON.parse(rawText);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setRawError('配置档 data 必须是 JSON 对象。');
          return;
        }
        const nextData = parsed as Record<string, unknown>;
        if (prettyJson(nextData) !== prettyJson(selected.data)) patch.data = nextData;
        setRawError(null);
      } catch (err) {
        setRawError('JSON 不合法：' + (err instanceof Error ? err.message : String(err)));
        return;
      }
    }

    if (Object.keys(patch).length === 0) return;

    setSaving(true);
    try {
      await api.updateProfile(selected.id, patch);
      setDirty({});
      notify('ok', '已保存配置档：' + trimmedName);
      await reloadState();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '保存失败：' + error.message, error.code);
    } finally {
      setSaving(false);
    }
  };

  const confirmDeleteProfile = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteProfile(deleteTarget.id);
      notify('ok', '已删除配置档：' + deleteTarget.name);
      if (selectedId === deleteTarget.id) setSelectedId('');
      setDeleteTarget(null);
      await reloadState();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '删除失败：' + error.message, error.code);
    } finally {
      setDeleting(false);
    }
  };

  const createProfile = async () => {
    const trimmed = newName.trim();
    if (trimmed === '') {
      setCreateError('请输入配置档名称。');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const created = await api.createProfile({ botId, name: trimmed });
      notify('ok', '已创建配置档：' + trimmed);
      setCreateOpen(false);
      setNewName('');
      await reloadState();
      switchProfile(created.id);
    } catch (err) {
      setCreateError(toApiError(err).message);
    } finally {
      setCreating(false);
    }
  };

  const common = commonSettings(schemaData?.items ?? []);
  const commonView = !filtering && editorTab === 'common';
  const bindings = (state?.bindings ?? []).filter(row => row.botId === botId && row.profileId === selectedId);
  const groupOnly = bindings.every(row => /^qq:group:[^*]+$/.test(row.scope));
  const scope = !bindings.length ? '没有显式绑定'
    : groupOnly ? '已指定给 ' + bindings.length + ' 个群聊' : '已关联 ' + bindings.length + ' 条会话规则';
  const fields = {
    botId, dirty, disabled: saving,
    onChange: (key: string, value: unknown) => setDirty(prev => ({ ...prev, [key]: value })),
    onUndo: (keys: string[]) => setDirty(prev => {
      const next = { ...prev };
      for (const key of keys) delete next[key];
      return next;
    }),
  };

  const modeTabs = [
    { id: 'profiles', label: '机器人配置档', count: botId ? profiles.length : undefined },
    { id: 'defaults', label: '新建默认模板（全局种子）' },
  ];

  if (viewMode === 'defaults') {
    return (
      <div className="page">
        <PageHeader
          title="配置档"
          description="新建默认模板只作为新建机器人/新建配置档时的初始种子，不会悄悄改动线上已有配置档。"
          meta={<Badge tone="info">全局种子模板</Badge>}
        />
        <div className="sys-tabs">
          <Tabs items={modeTabs} value={viewMode} onChange={changeMode} />
        </div>
        <DefaultsEditor />
      </div>
    );
  }

  if (bots.length === 0) {
    return (
      <div className="page">
        <PageHeader title="配置档" description="配置档需要挂在机器人下；先创建机器人，或先配置全局新建默认模板。" />
        <div className="sys-tabs">
          <Tabs items={modeTabs} value={viewMode} onChange={changeMode} />
        </div>
        <section className="panel">
          <div className="panel-pad">
            <EmptyState
              title="还没有机器人"
              description="配置档属于某个机器人；创建机器人后会自动根据「新建默认模板」生成一个默认配置档。"
              action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去创建机器人</button>}
            />
          </div>
        </section>
      </div>
    );
  }

  if (!botId) {
    return (
      <div className="page">
        <PageHeader title="配置档" description="先选择机器人，再编辑它的配置档；也可以切换到「新建默认模板」维护全局种子。" />
        <div className="sys-tabs">
          <Tabs items={modeTabs} value={viewMode} onChange={changeMode} />
        </div>
        <section className="panel">
          <div className="panel-pad">
            <EmptyState
              title="未选择机器人"
              description="顶栏的“机器人”选择器决定当前编辑哪个 bot 的配置。"
              action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去选择机器人</button>}
            />
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="page profile-page">
      <header className="profile-heading">
        <div className="profile-identity">
          <div className="profile-title-line">
            <h1 className="page-title">
              <span>{selected?.name || '配置档'}</span>
              <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="m6 8 4 4 4-4" stroke="currentColor" strokeWidth="2" fill="none" /></svg>
              <select aria-label="切换配置档" value={selectedId} disabled={saving || !profiles.length}
                onChange={event => switchProfile(event.target.value)}>
                {profiles.map(profile => <option key={profile.id} value={profile.id}>
                  {profile.name}{profile.isDefault ? ' · 默认' : ''}
                </option>)}
              </select>
            </h1>
            <details className="profile-actions" onBlur={event => {
              if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
            }} onKeyDown={event => {
              if (event.key === 'Escape') {
                event.currentTarget.open = false;
                event.currentTarget.querySelector('summary')?.focus();
              }
            }}>
              <summary aria-label="配置档操作" title="配置档操作">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" />
                </svg>
              </summary>
              <div onClick={event => { event.currentTarget.closest('details')!.open = false; }}>
                {selected && <button type="button" onClick={() => setManage(value => !value)}>{manage ? '收起管理' : '管理此档'}</button>}
                <button type="button" onClick={() => setCreateOpen(true)}>新建配置档</button>
                <button type="button" onClick={() => changeMode('defaults')}>全局新建模板</button>
              </div>
            </details>
          </div>
          <p className="page-meta"><span>{bot?.name || botId}</span>
            {selected && <> · {scope}{selected.isDefault && ' · 默认回退'}</>}
          </p>
          {selected && botId && <a className="profile-scope-link" href={'#' + botHomePath(botId) + '&' + new URLSearchParams({
            tab: 'bindings', from: 'profiles', profile: selected.id, group: editorTab,
            ...(editorTab === 'preview' ? { editor: 'preview' } : {}),
          })}>管理适用范围 <span aria-hidden="true">›</span></a>}
          {selected && botId && <a className="profile-scope-link" href={'#/conversations?' + new URLSearchParams({
            bot: botId, profile: selected.id,
          })}>查看命中会话 ›</a>}
        </div>
        {managed&&<p className="field-help">本机已拆分行为档和权限。工具、技能、图片和路径授权请到 <a href={'#/permissions?bot='+botId}>权限与角色</a> 管理。</p>}
        {schemaReady && selected && <div className="profile-toolbar">
          <input className="input" type="search" data-search-input aria-label="搜索配置档设置"
            placeholder="搜索设置，如回复、模型" value={keyword} onChange={event => setKeyword(event.target.value)} />
          <label><input type="checkbox" checked={changedOnly} onChange={event => setChangedOnly(event.target.checked)} />仅看已改</label>
        </div>}
      </header>
      {selected ? (
        <section className="editor profile-editor">
          <div className="profile-basic" hidden={!manage}>
            <div className="form-grid form-grid-2">
              <Field label="配置档名称" htmlFor="profile-name" required>
                <input
                  id="profile-name"
                  className="input"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <Field label="默认配置档" help="未匹配的会话使用默认档。适用范围在机器人详情中管理。">
                <button
                  type="button"
                  role="switch"
                  aria-checked={isDefault}
                  className={'switch' + (isDefault ? ' on' : '')}
                  onClick={() => setIsDefault((value) => !value)}
                >
                  <span className="switch-thumb" aria-hidden="true" />
                  <span className="switch-text">{isDefault ? '默认' : '非默认'}</span>
                </button>
              </Field>
            </div>

            <div className="profile-meta">
              <CopyButton text={selected.id} label="复制 ID" />
              <button type="button" className="btn btn-sm btn-danger-text" onClick={() => setDeleteTarget(selected)}>删除配置档</button>
            </div>
          </div>
          <div className="profile-workspace">

            {/* 一级组 tab（schema.groups）+ 提示词预览；组内按分节纵向堆叠。 */}
            <div className="tabs editor-tabs" role="tablist" aria-label="配置档设置分组">
              {schemaReady && <button type="button" role="tab" aria-selected={commonView}
                className={'tab' + (commonView ? ' active' : '')} onClick={() => selectChapter('common')}>常用设置</button>}
              {schemaReady ? profileGroups.map((group) => (
                <button
                  key={group.id}
                  type="button"
                  role="tab"
                  aria-selected={!filtering && editorTab === group.id}
                  className={'tab' + (!filtering && editorTab === group.id ? ' active' : '')}
                  onClick={() => selectChapter(group.id)}
                >
                  {group.label}
                  {dirtyByGroup[group.id] ? (
                    <span className="tab-count" title={dirtyByGroup[group.id] + ' 项未保存'}>
                      {dirtyByGroup[group.id]}
                    </span>
                  ) : null}
                </button>
              )) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={editorTab === '__raw__'}
                  className={'tab' + (editorTab === '__raw__' ? ' active' : '')}
                  onClick={() => setEditorTab('__raw__')}
                >
                  原始 JSON
                </button>
              )}
              <span className="editor-tabs-spacer" />
              <button
                type="button"
                role="tab"
                aria-selected={!filtering && editorTab === 'preview'}
                className={'tab preview-tab' + (!filtering && editorTab === 'preview' ? ' active' : '')}
                onClick={() => selectChapter('preview')}
              >
                提示词预览
              </button>
            </div>

            <div className="panel profile-content">
              {schema.loading && !schemaData ? <p>正在读取配置…</p> : commonView ? (
                <>
                  <h2>常用设置</h2>
                  <p className="profile-caption">修改会应用到使用「{selected.name}」的会话。</p>
                  <ProfileFields {...fields} key={selected.id} commonView values={selected.data} items={common} />
                </>
              ) : filtering && !sections.length ? (
                <p className="page-desc">{changedOnly ? '没有符合条件的已修改设置。' : '没有匹配的设置，请更换关键词。'}</p>
              ) : !filtering && editorTab === 'preview' ? (
                <PromptPreview
                  botId={botId}
                  profileId={selected.id}
                  profileName={selected.name}
                  hasUnsavedChanges={hasChanges}
                  unsavedCount={dirtyCount}
                  refreshKey={selected.updatedAt}
                />
              ) : activeGroup || filtering ? (
                <>
                  {!filtering && activeGroup?.id === 'daily' && <button className="link-btn" type="button" disabled={hasChanges}
                    onClick={() => navigate('/tasks?profile=' + encodeURIComponent(selected.id))}>查看定时任务与匹配群数</button>}
                  {filtering && <h2>{changedOnly ? '已修改的设置' : '搜索结果'}</h2>}
                  {schema.loading ? (
                    <p className="muted">正在加载设置 schema…</p>
                  ) : schemaData ? (
                    sections.map((section) => {
                      const sectionItems = visibleSchema?.items.filter(item => (item.section || 'other') === section.id) ?? [];
                      if (section.id === 'tools' && !filtering) {
                        const tMode = String(effective('tools.mode') ?? 'allow') === 'deny' ? 'deny' : 'allow';
                        const tAllow = Array.isArray(effective('tools.allow')) ? (effective('tools.allow') as string[]) : [];
                        const tDeny = Array.isArray(effective('tools.deny')) ? (effective('tools.deny') as string[]) : [];
                        const sMode = String(effective('tools.skillsMode') ?? 'all') === 'allow' ? 'allow' : 'all';
                        const sAllow = Array.isArray(effective('tools.skills')) ? (effective('tools.skills') as string[]) : [];
                        const toolSummary = tMode === 'deny'
                          ? '黑名单模式 · 已屏蔽 ' + tDeny.length + ' 项'
                          : (tAllow.length > 0 ? '白名单模式 · 已放行 ' + tAllow.length + ' 项' : '白名单模式 · 按能力开关自动放行');
                        const skillSummary = sMode === 'allow'
                          ? '技能白名单 · 已放行 ' + sAllow.length + ' 项'
                          : '技能策略 · 全部可见';
                        return (
                          <section className="schema-section" key={section.id} data-section-id={section.id}>
                            <header className="schema-section-head">
                              <h3 className="schema-section-title">{section.label}</h3>
                              <p className="schema-section-desc">工具黑白名单、三档冷热调度与能力总开关统一在「工具与技能」页按分组可视化管理。</p>
                            </header>
                            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '12px', padding: '14px 16px', borderRadius: '10px', border: '1px solid var(--line)', background: 'var(--surface-2, rgba(128,128,128,0.05))' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                <span style={{ fontWeight: 500 }}>{toolSummary}</span>
                                <span className="muted" style={{ fontSize: 'var(--text-support)' }}>{skillSummary}</span>
                              </div>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={hasChanges}
                                title={hasChanges ? '请先保存或丢弃当前修改' : '前往工具与技能页可视化编辑'}
                                onClick={() => navigate('/tools?profile=' + encodeURIComponent(selected.id))}
                              >
                                前往「工具与技能」管理 →
                              </button>
                            </div>
                            <details style={{ marginTop: '12px' }}>
                              <summary style={{ cursor: 'pointer', color: 'var(--ink-2)', fontSize: 'var(--text-support)' }}>
                                高级：查看或编辑原始工具/技能名单字段
                              </summary>
                              <div style={{ marginTop: '10px' }}>
                                <ProfileFields {...fields} key={selected.id} values={selected.data} items={sectionItems} />
                              </div>
                            </details>
                          </section>
                        );
                      }
                      return (
                        <section className="schema-section" key={section.id} data-section-id={section.id}>
                          <header className="schema-section-head">
                            <h3 className="schema-section-title">{section.label}</h3>
                            {section.desc ? <p className="schema-section-desc">{section.desc}</p> : null}
                            {section.id === 'compaction' && Boolean(effective('model.preset')) &&
                              <p className="schema-section-desc">当前指定了预设，压缩策略由该预设决定。</p>}
                          </header>
                          <ProfileFields {...fields} key={selected.id} values={selected.data} items={sectionItems} />
                        </section>
                      );
                    })
                  ) : (
                    <p className="muted">正在加载设置 schema…</p>
                  )}
                </>
              ) : (
                <div className="form-stack">
                  <ErrorNote
                    error={schema.error ?? toApiError(new Error('schema 为空'))}
                    onRetry={schema.reload}
                    compact
                  />
                  <Field
                    label="配置档 data（原始 JSON）"
                    htmlFor="profile-raw"
                    help="设置 schema 未装配时的兜底编辑；保存会整体覆盖 data。"
                    wide
                  >
                    <textarea
                      id="profile-raw"
                      className="input mono textarea json-area"
                      rows={12}
                      value={rawText}
                      spellCheck={false}
                      onChange={(event) => {
                        setRawText(event.target.value);
                        try {
                          JSON.parse(event.target.value || '{}');
                          setRawError(null);
                        } catch (err) {
                          setRawError('JSON 不合法：' + (err instanceof Error ? err.message : String(err)));
                        }
                      }}
                    />
                  </Field>
                  {rawError ? <p className="field-error">{rawError}</p> : null}
                </div>
              )}
            </div>
          </div>
          {hasChanges && <footer className="panel-foot save-bar">
            <span className={'save-hint' + (hasChanges ? ' dirty' : '')}>
              {bot?.name || botId} · {selected.name} · 有未保存的修改
              {dirtyCount > 0 ? '（' + dirtyCount + ' 项设置）' : ''}
              {policyError && <span className="field-error" role="alert">{policyError}</span>}
            </span>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={!hasChanges || saving}
                onClick={() => {
                  setDirty({});
                  setName(selected.name);
                  setIsDefault(selected.isDefault);
                  setRawText(prettyJson(selected.data));
                  setRawError(null);
                  setChangedOnly(false);
                }}
              >
                放弃修改
              </button>
              <button type="button" className="btn btn-primary btn-sm" disabled={saving || !hasChanges || !!policyError} onClick={() => void saveProfile()}>
                {saving ? '保存中…' : '保存修改'}
              </button>
            </div>
          </footer>}
        </section>
      ) : (
        <section className="panel">
          <div className="panel-pad">
            <EmptyState
              title="还没有配置档"
              description="创建一份配置档来保存人设、模型、回复与工具策略。"
              action={<button type="button" className="btn btn-primary btn-sm" onClick={() => setCreateOpen(true)}>新建配置档</button>}
            />
          </div>
        </section>
      )}

      {/* 新建配置档 */}
      <Drawer
        targetBot={{ id: botId, name: bot?.name }}
        open={createOpen}
        title="新建配置档"
        subtitle="创建后从空白策略开始；默认配置档不会被自动替换。"
        onClose={() => { if (!creating) cancelCreate(); }}
        footer={(
          <>
            <button type="button" className="btn btn-ghost" disabled={creating} onClick={cancelCreate}>取消</button>
            <button type="button" className="btn btn-primary" disabled={creating} onClick={() => void createProfile()}>
              {creating ? '创建中…' : '创建'}
            </button>
          </>
        )}
      >
        <div className="form-stack">
          <Field label="配置档名称" htmlFor="new-profile-name" required help="例如：深夜模式 / 群聊正式版 / 客服口径。">
            <input
              id="new-profile-name"
              className="input"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
            />
          </Field>
          {createError ? <p className="field-error" role="alert">{createError}</p> : null}
        </div>
      </Drawer>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除配置档"
        message={<span>删除 <strong>{deleteTarget?.name}</strong>？引用它的绑定会一并删除；若它是当前默认配置档，需要另选默认。</span>}
        confirmLabel="删除"
        busy={deleting}
        onCancel={() => { if (!deleting) setDeleteTarget(null); }}
        onConfirm={() => void confirmDeleteProfile()}
      />

      <ConfirmDialog
        open={pendingSelectId !== null}
        title="放弃未保存的修改？"
        message="切换配置档会丢失当前未保存的名称、默认状态或设置项修改。"
        confirmLabel="放弃并切换"
        tone="primary"
        onCancel={() => setPendingSelectId(null)}
        onConfirm={() => {
          if (pendingSelectId) setSelectedId(pendingSelectId);
          setPendingSelectId(null);
        }}
      />

    </div>
  );
}
