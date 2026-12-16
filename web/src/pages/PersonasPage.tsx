/**
 * pages/PersonasPage —— 人格卡：可复用的人设文本，同 bot 任意时刻只有一张生效。
 *
 * 数据源：GET/POST /api/personas、PATCH/DELETE /api/personas/:id?bot=、
 * POST /api/personas/:id/activate。激活事务内互斥并原子写 <bot cwd>/persona.md；
 * Profile 的 persona.activeCardId 决定哪张卡进入提示段，留空回退 persona.md。
 */
import { useMemo, useState } from 'react';

import { api, toApiError } from '../api/client';
import type { Persona } from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { ContentEditor } from '../components/ContentEditor';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Status';
import { fmtTimeSmart, truncate } from '../lib/format';
import { navigate } from '../router';
import { useDrawerDraft } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

const CONTENT_PLACEHOLDER = '你是群里的「小助手」，语气轻松、回答简短。\n遇到不确定的问题先查知识库，不要编造。';

export function PersonasPage() {
  const { botId, bots, bot, profiles, activeProfile, notify } = useApp();
  const personas = useApi((signal) => (botId ? api.listPersonas(botId, signal) : Promise.resolve([])), [botId]);
  const [filter, setFilter] = useState('');
  const [editor, setEditor] = useState<{ mode: 'create' | 'edit'; persona: Persona | null } | null>(null);
  const [form, setForm] = useState({ name: '', content: '' });
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Persona | null>(null);
  const [deleting, setDeleting] = useState(false);

  const rows = useMemo(() => {
    const items = personas.data ?? [];
    const keyword = filter.trim().toLowerCase();
    if (keyword === '') return items;
    return items.filter((persona) =>
      [persona.name, persona.content].some((field) => field.toLowerCase().includes(keyword)),
    );
  }, [personas.data, filter]);

  // 检查各配置档的 persona.activeCardId 是否指向已删除/不存在的人格卡
  const personaById = useMemo(() => new Map((personas.data ?? []).map((p) => [p.id, p])), [personas.data]);
  const readActiveCardId = (profileData: Record<string, unknown> | undefined): string => {
    const sec = profileData?.persona;
    if (sec && typeof sec === 'object' && !Array.isArray(sec)) {
      const id = (sec as Record<string, unknown>).activeCardId;
      return typeof id === 'string' ? id.trim() : '';
    }
    return '';
  };
  const brokenBindings = useMemo(() => {
    if (!personas.data) return [];
    const list: Array<{ profileId: string; profileName: string; cardId: string }> = [];
    for (const profile of profiles) {
      const cid = readActiveCardId(profile.data);
      if (cid && !personaById.has(cid)) {
        list.push({ profileId: profile.id, profileName: profile.name, cardId: cid });
      }
    }
    return list;
  }, [profiles, personas.data, personaById]);
  const activeProfileCardId = readActiveCardId(activeProfile?.data);
  const activeProfileCard = activeProfileCardId ? personaById.get(activeProfileCardId) ?? null : null;

  const openCreate = () => {
    setForm({ name: '', content: '' });
    setFormError(null);
    setPreview(false);
    setEditor({ mode: 'create', persona: null });
  };

  const openEdit = (persona: Persona) => {
    setForm({ name: persona.name, content: persona.content });
    setFormError(null);
    setPreview(false);
    setEditor({ mode: 'edit', persona });
  };

  const save = async () => {
    const name = form.name.trim();
    if (name === '') {
      setFormError('人格卡名称不能为空。');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (editor?.mode === 'edit' && editor.persona) {
        await api.updatePersona(editor.persona.id, botId, { name, content: form.content });
        notify('ok', '已保存人格卡：' + name + (editor.persona.active ? '（生效卡已同步 persona.md）' : ''));
      } else {
        await api.createPersona({ botId, name, content: form.content });
        notify('ok', '已创建人格卡：' + name);
      }
      setEditor(null);
      personas.reload();
    } catch (err) {
      setFormError(toApiError(err).message);
    } finally {
      setSaving(false);
    }
  };

  const activate = async (persona: Persona) => {
    setActivatingId(persona.id);
    try {
      await api.activatePersona(persona.id, botId);
      notify('ok', '已设为机器人默认人设「' + persona.name + '」');
      personas.reload();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '激活失败：' + error.message, error.code);
    } finally {
      setActivatingId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deletePersona(deleteTarget.id, botId);
      notify('ok', '已删除人格卡：' + deleteTarget.name);
      setDeleteTarget(null);
      personas.reload();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '删除失败：' + error.message, error.code);
    } finally {
      setDeleting(false);
    }
  };

  const linkedProfiles = (id: string) => profiles.filter(profile => readActiveCardId(profile.data) === id);
  const defaultCard = personas.data?.find(card => card.active);
  const [preview, setPreview] = useState(false);

  const closeEditor = useDrawerDraft(editor !== null, form, '「' + (bot?.name || botId) + '」的人格卡', () => setEditor(null));

  if (bots.length === 0) {
    return (
      <div className="page">
        <PageHeader title="人格卡" description="人格卡按机器人共享；先创建机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="还没有机器人"
            description="人格卡挂在 bot 下，可被该 bot 的多份配置档引用。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去创建机器人</button>}
          />
        </div></section>
      </div>
    );
  }

  if (!botId) {
    return (
      <div className="page">
        <PageHeader title="人格卡" description="先选择作用域机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState title="未选择机器人" description="顶栏选择机器人后即可管理该 bot 的人格卡。" />
        </div></section>
      </div>
    );
  }

  return (
    <>
    <div className="page library-page" hidden={editor !== null}>
      <PageHeader
        title="人格卡"
        description="配置档可以单独指定人格卡。未指定时使用机器人的默认人设。"
        actions={<button type="button" className="btn btn-primary" onClick={openCreate}>新建人格卡</button>}
      />

      <div className="library-context">
        <span>机器人默认人设 · <strong>{defaultCard?.name || '工作目录中的人设文件'}</strong></span>
        {activeProfile && <span>默认配置档「{activeProfile.name}」 · {activeProfileCardId ? activeProfileCard?.name || '引用已失效' : '跟随机器人'}</span>}
        <a href="#/profiles?group=dialog&section=persona">设置人设</a>
        <a href="#/profiles?editor=preview">预览提示词</a>
        <a href="#/models?tab=llm">对话模型</a>
      </div>

      {brokenBindings.length > 0 ? (
        <div className="note note-error" role="alert">
          <span className="note-title">检测到 {brokenBindings.length} 份配置档引用了不存在的人格卡</span>
          <span className="note-text">
            {brokenBindings.map((b) => '「' + b.profileName + '」(' + b.cardId + ')').join('、')}，请重新选择人格卡或恢复跟随机器人。
          </span>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => navigate('/profiles?profile=' + encodeURIComponent(brokenBindings[0].profileId) + '&group=dialog&section=persona')}
          >
            去修复配置档 →
          </button>
        </div>
      ) : null}

      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">全部人格卡</h2>
            <p className="panel-desc">显示 {rows.length} / {personas.data?.length ?? 0} 张</p>
          </div>
          <div className="panel-tools">
            <label className="toolbar-search">
              <span className="search-icon" aria-hidden="true">⌕</span>
              <input
                className="input search-input"
                data-search-input
                aria-label="筛选人格卡" placeholder="搜索名称或人设内容"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
            <button type="button" className="btn btn-sm btn-ghost" onClick={personas.reload}>刷新</button>
          </div>
        </header>
        <div className="panel-body flush">
          {personas.error ? (
            <div className="panel-pad"><ErrorNote error={personas.error} onRetry={personas.reload} /></div>
          ) : (
            personas.loading ? <p className="panel-pad" role="status">正在读取人格卡…</p> : rows.length ? rows.map(card => {
              const linked = linkedProfiles(card.id);
              return <article key={card.id} className="library-row persona-row">
                <span className="persona-initial" aria-hidden="true">{Array.from(card.name)[0]}</span>
                <div className="library-summary">
                  <div className="library-title">
                    <button type="button" onClick={() => openEdit(card)}>{card.name}</button>
                    {card.active && <Badge tone="ok">机器人默认</Badge>}
                  </div>
                  <p>{truncate(card.content.replace(/\s+/g, ' '), 100) || '尚未填写人设'}</p>
                  <div className="library-meta">{linked.length ? '指定使用 · ' + linked.map(p => p.name).join('、') : '没有配置档单独指定'} · {fmtTimeSmart(card.updatedAt)} 更新</div>
                </div>
                <div className="row-actions">
                  {!card.active && <button type="button" className="btn btn-sm btn-ghost" disabled={!!activatingId} onClick={() => void activate(card)}>
                    {activatingId === card.id ? '设置中…' : '设为默认'}</button>}
                  <button type="button" className="btn btn-sm" onClick={() => openEdit(card)}>编辑</button>
                  <button type="button" className="btn btn-sm btn-danger-text" onClick={() => setDeleteTarget(card)}>删除</button>
                </div>
              </article>;
            }) : <EmptyState title={filter ? '没有匹配的人格卡' : '还没有人格卡'}
              description={filter ? '换个关键词试试。' : '新建一张人格卡，描述机器人的角色与说话方式。'}
              action={filter ? <button className="btn" type="button" onClick={() => setFilter('')}>清空筛选</button> : undefined} />
          )}
        </div>
      </section>
    </div>
      {editor !== null && <ContentEditor back="人格卡" busy={saving}
        targetBot={{ id: botId, name: bot?.name }}
        title={editor?.mode === 'edit' ? '编辑人格卡' : '新建人格卡'}
        subtitle={editor?.mode === 'edit' && editor.persona?.active ? '这是机器人的默认人设，保存时会同步到 persona.md。' : '人设决定助手的角色和说话方式。模型与工具权限由配置档管理。'}
        onClose={() => { if (!saving) closeEditor(); }}
        footer={(
          <>
            <button type="button" className="btn btn-ghost" disabled={saving} onClick={closeEditor}>取消</button>
            <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save()}>
              {saving ? '保存中…' : '保存'}
            </button>
          </>
        )}
      >
        <div className="form-stack">
          {editor.persona && <div className="library-context">
            <span>指定使用 · {linkedProfiles(editor.persona.id).map(p => p.name).join('、') || '暂无'}</span>
            <CopyButton text={editor.persona.id} label="复制人格卡 ID" />
          </div>}
          <Field label="人格卡名称" htmlFor="persona-name" required>
            <input
              id="persona-name"
              className="input"
              value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
            />
          </Field>
          <div className="library-title">
            <div className="segmented" role="group" aria-label="人设视图">
              <button type="button" className={'seg-btn' + (!preview ? ' active' : '')} aria-pressed={!preview} onClick={() => setPreview(false)}>编辑人设</button>
              <button type="button" className={'seg-btn' + (preview ? ' active' : '')} aria-pressed={preview} onClick={() => setPreview(true)}>阅读预览</button>
            </div>
            <span className="library-meta">{Array.from(form.content).length} 字</span>
            {!preview && form.content === '' && <button type="button" className="btn btn-ghost btn-sm"
              onClick={() => {
                setForm({ ...form, content: '## 角色\n\n\n## 说话方式\n\n\n## 回答边界\n' });
                requestAnimationFrame(() => {
                  const text = document.querySelector<HTMLTextAreaElement>('#persona-content');
                  text?.focus();
                  text?.setSelectionRange(6, 6);
                });
              }}>插入人设提纲</button>}
          </div>
          {preview ? <div className="document-body">{form.content || '尚未填写人设'}</div> : <Field label="人设内容" htmlFor="persona-content" wide help="可按角色、说话方式和回答边界分段，保留原有 Markdown。">
            <textarea
              id="persona-content"
              className="input textarea persona-editor"
              rows={12}
              value={form.content}
              placeholder={CONTENT_PLACEHOLDER}
              onChange={(event) => setForm({ ...form, content: event.target.value })}
            />
          </Field>}
          {formError ? <p className="field-error" role="alert">{formError}</p> : null}
        </div>
      </ContentEditor>}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除人格卡"
        message={(
          <span>
            删除 <strong>{deleteTarget?.name}</strong>？
            {deleteTarget?.active ? '它是机器人的默认人设。' : '该操作不可撤销。'}
            {deleteTarget && linkedProfiles(deleteTarget.id).length > 0 && '以下配置档将失去引用：' + linkedProfiles(deleteTarget.id).map(p => p.name).join('、') + '。'}
            {' '}persona.md 文件不会被删除。
          </span>
        )}
        confirmLabel="删除"
        busy={deleting}
        onCancel={() => { if (!deleting) setDeleteTarget(null); }}
        onConfirm={() => void confirmDelete()}
      />
    </>
  );
}
