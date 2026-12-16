/**
 * pages/StickersPage —— 表情包库：路径登记、emotion 标签、hash 去重与当日发送量。
 *
 * 数据源：GET/POST /api/stickers、PUT /api/stickers/:id/meta、GET /api/stickers/quota、DELETE /api/stickers/:id?bot=。
 * 当前是 JSON 注册已有文件（非 multipart 上传）：file 是路径字符串，删除时会尝试删除该文件。
 */
import { useEffect, useMemo, useState } from 'react';

import { api, toApiError } from '../api/client';
import type { Sticker } from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { DataTable, type Column } from '../components/DataTable';
import { ContentEditor } from '../components/ContentEditor';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { PageHeader } from '../components/PageHeader';
import { fmtNumber, fmtTimeSmart, truncate } from '../lib/format';
import { navigate } from '../router';
import { useDraftGuard, useDrawerDraft } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

/** 表情包缩略图：文件缺失时降级成占位块，不让整页报错。 */
function StickerThumb({ botId, sticker, size, onOpen }: {
  botId: string;
  sticker: Sticker;
  size: 'sm' | 'lg';
  onOpen?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <span className={'sticker-thumb-empty sticker-thumb-' + size}>无预览</span>;
  }
  return (
    <img
      className={'sticker-thumb-img sticker-thumb-' + size}
      src={api.stickerFileUrl(botId, sticker.id)}
      alt={sticker.name}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      onClick={onOpen}
      title={sticker.file}
    />
  );
}

export function StickersPage() {
  const { botId, bots, bot, notify } = useApp();
  const stickers = useApi((signal) => (botId ? api.listStickers(botId, {}, signal) : Promise.resolve([])), [botId]);
  const quota = useApi((signal) => (botId ? api.stickerQuota(botId, signal) : Promise.resolve(null)), [botId]);
  const [filter, setFilter] = useState('');
  const [emotion, setEmotion] = useState('');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<Sticker | null>(null);
  const [form, setForm] = useState({ name: '', file: '', emotion: '', hash: '' });
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Sticker | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** 视图：画廊（默认，能直接看表情）/ 表格（路径/hash 等元数据）。 */
  const [view, setView] = useState<'gallery' | 'table'>('gallery');
  /** 大图预览。 */
  const [preview, setPreview] = useState<Sticker | null>(null);

  // Esc 关闭大图
  useEffect(() => {
    if (!preview) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setPreview(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview]);

  const emotions = useMemo(() => {
    const set = new Set<string>();
    for (const sticker of stickers.data ?? []) if (sticker.emotion) set.add(sticker.emotion);
    return [...set].sort();
  }, [stickers.data]);

  const rows = useMemo(() => {
    const items = stickers.data ?? [];
    const keyword = filter.trim().toLowerCase();
    return items.filter((sticker) => {
      if (emotion && sticker.emotion !== emotion) return false;
      if (keyword === '') return true;
      return [sticker.name, sticker.file, sticker.emotion || '', sticker.hash || '']
        .some((field) => field.toLowerCase().includes(keyword));
    });
  }, [stickers.data, filter, emotion]);

  const [chosen, setChosen] = useState<number[] | null>(null);
  const [tag, setTag] = useState('');
  const batching = chosen !== null;
  useDraftGuard(batching && tag.trim() !== '', '表情包标签');
  const stopBatch = () => { setChosen(null); setTag(''); };
  const applyTag = async () => {
    if (!chosen?.length || !tag.trim() || saving) return;
    setSaving(true);
    try {
      const { updated } = await api.tagStickers(botId, chosen, tag.trim());
      notify('ok', '已为 ' + updated + ' 个表情包设置标签「' + tag.trim() + '」');
      setEmotion('');
      setFilter('');
      stopBatch();
      stickers.reload();
    } catch (error) {
      notify('error', '标签未保存', toApiError(error).message);
    } finally {
      setSaving(false);
    }
  };

  const openCreate = () => {
    setEditing(null);
    setForm({ name: '', file: '', emotion: '', hash: '' });
    setFormError(null);
    setEditorOpen(true);
  };

  const openEdit = (sticker: Sticker) => {
    setEditing(sticker);
    setForm({ name: sticker.name, file: sticker.file, emotion: sticker.emotion || '', hash: sticker.hash || '' });
    setFormError(null);
    setEditorOpen(true);
  };

  const submitEditor = async () => {
    if (form.name.trim() === '') { setFormError('名称不能为空。'); return; }
    if (form.file.trim() === '') { setFormError('文件路径不能为空。'); return; }
    setSaving(true);
    setFormError(null);
    try {
      if (editing) {
        const saved = await api.updateStickerMeta(editing.id, botId, form.name.trim(), form.emotion.trim());
        notify('ok', '已更新表情包：' + saved.name);
        if (emotion && emotion !== saved.emotion) setEmotion('');
      } else {
        const saved = await api.addSticker({
          botId,
          name: form.name.trim(),
          file: form.file.trim(),
          emotion: form.emotion.trim() || undefined,
          hash: form.hash.trim() || undefined,
        });
        notify(saved.created === false ? 'info' : 'ok', saved.created === false ? '已收藏相同的表情包' : '已登记表情包：' + saved.name);
        quota.reload();
      }
      setEditorOpen(false);
      stickers.reload();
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
      await api.deleteSticker(deleteTarget.id, botId);
      notify('ok', '已删除表情包：' + deleteTarget.name);
      setDeleteTarget(null);
      stickers.reload();
      quota.reload();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '删除失败：' + error.message, error.code);
    } finally {
      setDeleting(false);
    }
  };

  const actions = (sticker: Sticker) => (
    <span className="row-actions">
      <button type="button" className="btn btn-sm btn-ghost" onClick={() => openEdit(sticker)}>编辑</button>
      <button type="button" className="btn btn-sm btn-danger-text" onClick={() => setDeleteTarget(sticker)}>删除</button>
    </span>
  );

  const columns: Array<Column<Sticker>> = [
    {
      key: 'thumb',
      title: '',
      width: '56px',
      render: (sticker) => (
        <div className="sticker-thumb-cell">
          <StickerThumb botId={botId} sticker={sticker} size="sm" onOpen={() => setPreview(sticker)} />
        </div>
      ),
    },
    {
      key: 'name',
      title: '表情',
      width: '200px',
      render: (sticker) => (
        <div className="cell-stack">
          <span className="cell-title">{sticker.name}</span>
          {sticker.emotion ? <span className="tag">{sticker.emotion}</span> : <span className="muted cell-sub">未分类</span>}
        </div>
      ),
    },
    {
      key: 'file',
      title: '文件路径',
      render: (sticker) => (
        <span className="mono cell-sub sticker-file" title={sticker.file}>{truncate(sticker.file, 88)}</span>
      ),
    },
    {
      key: 'hash',
      title: 'hash',
      width: '128px',
      render: (sticker) => <span className="mono cell-sub">{sticker.hash ? sticker.hash.slice(0, 10) : '—'}</span>,
    },
    {
      key: 'createdAt',
      title: '收藏时间',
      width: '140px',
      render: (sticker) => <span className="mono cell-sub">{fmtTimeSmart(sticker.createdAt)}</span>,
    },
    {
      key: 'actions',
      title: '',
      width: '132px',
      align: 'right',
      render: actions,
    },
  ];

  const closeEditor = useDrawerDraft(editorOpen, form, '「' + (bot?.name || botId) + '」的表情包', () => setEditorOpen(false));

  if (bots.length === 0) {
    return (
      <div className="page">
        <PageHeader title="表情包" description="表情包按机器人共享；先创建机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="还没有机器人"
            description="表情包库挂在 bot 下，文件通常位于 bot 的 media/ 目录。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去创建机器人</button>}
          />
        </div></section>
      </div>
    );
  }

  if (!botId) {
    return (
      <div className="page">
        <PageHeader title="表情包" description="先选择作用域机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState title="未选择机器人" description="顶栏选择机器人后即可管理该 bot 的表情包。" />
        </div></section>
      </div>
    );
  }

  return (
    <>
    <div className="page library-page" hidden={editorOpen}>
      <PageHeader
        title="表情包"
        description={'已加载 ' + fmtNumber(stickers.data?.length ?? 0) + ' 个 · ' + emotions.length + ' 种情绪' + (quota.data ? ' · 今日已发送 ' + fmtNumber(quota.data.count) + ' 次' : '')}
        actions={<>
          {!batching && <button type="button" className="btn" disabled={!rows.length || stickers.loading} onClick={() => { setView('gallery'); setChosen([]); }}>批量改标签</button>}
          {!batching && <button type="button" className="btn btn-primary" onClick={openCreate}>登记表情包</button>}
        </>}
      />

      <section className="panel">
        <header className="panel-head">
          {chosen ? <div className="batch-tools">
            <strong>已选 {chosen.length} / {rows.length} 个</strong>
            <button type="button" className="btn btn-sm" disabled={saving} onClick={() => setChosen(chosen.length === rows.length ? [] : rows.map(row => row.id))}>
              {chosen.length === rows.length ? '取消全选' : '全选当前结果'}
            </button>
            <input className="input" aria-label="批量情绪标签" placeholder="输入新情绪标签" list="sticker-tags" value={tag} disabled={saving} onChange={event => setTag(event.target.value)} />
            <button type="button" className="btn btn-ghost" disabled={saving} onClick={stopBatch}>取消</button>
            <button type="button" className="btn btn-primary" disabled={!chosen.length || !tag.trim() || saving} onClick={() => void applyTag()}>{saving ? '保存中…' : '应用标签'}</button>
          </div> : <>
          <h2 className="panel-title">{filter || emotion ? '筛选结果 · ' + rows.length : '最近收藏'}</h2>
          <div className="panel-tools">
            <div className="segmented" role="group" aria-label="视图">
              <button
                type="button"
                className={'seg-btn' + (view === 'gallery' ? ' active' : '')}
                onClick={() => setView('gallery')}
              >
                画廊
              </button>
              <button
                type="button"
                className={'seg-btn' + (view === 'table' ? ' active' : '')}
                onClick={() => setView('table')}
              >
                表格
              </button>
            </div>
            <select className="input select-compact" value={emotion} onChange={(event) => setEmotion(event.target.value)} aria-label="按情绪筛选">
              <option value="">全部情绪</option>
              {emotions.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
            <label className="toolbar-search">
              <span className="search-icon" aria-hidden="true">⌕</span>
              <input
                className="input search-input"
                data-search-input
                placeholder="搜索名称、标签或路径"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => { stickers.reload(); quota.reload(); }}>刷新</button>
          </div>
          </>}
        </header>
        <div className="panel-body flush">
          {stickers.error ? (
            <div className="panel-pad"><ErrorNote error={stickers.error} onRetry={stickers.reload} /></div>
          ) : stickers.loading ? <p className="panel-pad" role="status">正在读取表情包…</p> : view === 'gallery' ? (
            rows.length === 0 ? (
              <div className="panel-pad">
                <EmptyState
                  title={filter || emotion ? '没有匹配的表情包' : '表情包库还是空的'}
                  description={filter || emotion ? '换个筛选条件试试。' : '入站表情会自动收藏（可配置），也可以手动登记已有文件。'}
                  action={filter || emotion
                    ? <button type="button" className="btn btn-sm" onClick={() => { setFilter(''); setEmotion(''); }}>清空筛选</button>
                    : <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>登记表情包</button>}
                />
              </div>
            ) : (
              <div className="sticker-grid">
                {rows.map((sticker) => (
                  <div className="sticker-card" key={sticker.id}>
                    <button
                      type="button"
                      className="sticker-card-thumb"
                      disabled={saving}
                      aria-pressed={chosen ? chosen.includes(sticker.id) : undefined}
                      aria-label={(chosen ? '选择' : '预览') + sticker.name}
                      onClick={() => chosen ? setChosen(chosen.includes(sticker.id) ? chosen.filter(id => id !== sticker.id) : [...chosen, sticker.id]) : setPreview(sticker)}
                      title={(chosen ? '选择' : '查看大图') + sticker.name}
                    >
                      {chosen && <span className="sticker-tick" aria-hidden="true">{chosen.includes(sticker.id) && '✓'}</span>}
                      <StickerThumb botId={botId} sticker={sticker} size="lg" />
                    </button>
                    <div className="sticker-card-meta">
                      <span className="sticker-card-name" title={sticker.name}>{sticker.name}</span>
                      {sticker.emotion ? <span className="tag">{sticker.emotion}</span> : null}
                    </div>
                    <div className="sticker-card-foot">
                      <span className="mono muted">{fmtTimeSmart(sticker.createdAt)}</span>
                      {!chosen && actions(sticker)}
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : (
            <DataTable
              columns={columns}
              rows={rows}
              rowKey={(sticker) => sticker.id}
              loading={stickers.loading}
              empty={(
                <EmptyState
                  title={filter || emotion ? '没有匹配的表情包' : '表情包库还是空的'}
                  description={filter || emotion ? '换个筛选条件试试。' : '入站表情会自动收藏（可配置），也可以手动登记已有文件。'}
                  action={filter || emotion
                    ? <button type="button" className="btn btn-sm" onClick={() => { setFilter(''); setEmotion(''); }}>清空筛选</button>
                    : <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>登记表情包</button>}
                />
              )}
            />
          )}
        </div>
      </section>

    </div>
      <datalist id="sticker-tags">{emotions.map(item => <option key={item} value={item} />)}</datalist>
      {editorOpen && <ContentEditor back="表情包" busy={saving}
        targetBot={{ id: botId, name: bot?.name }}
        title={editing ? '编辑表情包' : '登记表情包'}
        subtitle={editing ? '可修改名称与情绪标签，原文件保持不变。' : '使用机器人所在设备上的现有图片。删除表情包时也会尝试删除对应文件。'}
        onClose={() => { if (!saving) closeEditor(); }}
        footer={(
          <>
            <button type="button" className="btn btn-ghost" disabled={saving} onClick={closeEditor}>取消</button>
            <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void submitEditor()}>
              {saving ? '保存中…' : editing ? '保存' : '登记'}
            </button>
          </>
        )}
      >
        {editing && <div className="sticker-edit-preview"><StickerThumb botId={botId} sticker={editing} size="lg" /></div>}
        <div className="form-stack">
          <Field label="名称" htmlFor="sticker-name" required>
            <input
              id="sticker-name"
              maxLength={80}
              className="input"
              value={form.name}
              placeholder="例如：点赞 / 猫猫疑问"
              onChange={(event) => setForm({ ...form, name: event.target.value })}
            />
          </Field>
          <Field label="情绪标签" htmlFor="sticker-emotion" help="可留空；常用：开心/疑惑/点赞/无语。">
            <input
              id="sticker-emotion" list="sticker-tags"
              className="input"
              value={form.emotion}
              onChange={(event) => setForm({ ...form, emotion: event.target.value })}
            />
          </Field>
          <details className="library-more" open={!editing}>
            <summary>文件与去重信息{editing && '（只读）'}</summary>
            <div className="form-stack">
              <Field label="文件路径" htmlFor="sticker-file" required help={editing ? undefined : '建议使用完整文件路径。'}>
                <input
                  id="sticker-file"
                  readOnly={!!editing}
                  className="input mono"
                  value={form.file}
                  placeholder="media/stickers/thumb-up.png"
                  onChange={(event) => setForm({ ...form, file: event.target.value })}
                />
              </Field>
              <Field label="去重标识（hash）" htmlFor="sticker-hash" help={editing ? undefined : "可留空，填写可用于去重。"}>
                <input
                  id="sticker-hash"
                  readOnly={!!editing}
                  className="input mono"
                  value={form.hash}
                  onChange={(event) => setForm({ ...form, hash: event.target.value })}
                />
              </Field>
            </div>
          </details>
          {formError ? <p className="field-error" role="alert">{formError}</p> : null}
        </div>
      </ContentEditor>}

      {preview ? (
        <div className="sticker-lightbox" role="dialog" aria-modal="true" aria-label={'表情包大图：' + preview.name} onClick={() => setPreview(null)}>
          <div className="sticker-lightbox-inner" onClick={(event) => event.stopPropagation()}>
            <div className="sticker-lightbox-head">
              <span className="sticker-lightbox-title">{preview.name}</span>
              {preview.emotion ? <span className="tag">{preview.emotion}</span> : null}
              <button type="button" className="btn btn-sm btn-ghost sticker-lightbox-close" onClick={() => setPreview(null)}>
                关闭
              </button>
            </div>
            <div className="sticker-lightbox-body">
              <StickerThumb botId={botId} sticker={preview} size="lg" />
            </div>
            <div className="sticker-lightbox-foot mono" title={preview.file}>{preview.file}</div>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除表情包"
        message={(
          <span>
            删除 <strong>{deleteTarget?.name}</strong> 及其记录？会尝试删除文件{' '}
            <code className="inline-code mono">{truncate(deleteTarget?.file, 60)}</code>，不可撤销。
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
