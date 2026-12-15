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
import { Drawer } from '../components/Drawer';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { PageHeader } from '../components/PageHeader';
import { fmtNumber, fmtTimeSmart, truncate } from '../lib/format';
import { navigate } from '../router';
import { useDrawerDraft } from '../state/useDraftGuard';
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
        notify(saved.created === false ? 'info' : 'ok', saved.created === false ? '相同 hash 已存在，返回已有表情包' : '已登记表情包：' + saved.name);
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
          {sticker.emotion ? <span className="tag">{sticker.emotion}</span> : <span className="muted cell-sub">无 emotion</span>}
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
    <div className="page">
      <PageHeader
        title="表情包"
        description={'当前机器人：' + (bot?.name || botId) + '。按 (bot, hash) 去重；emotion 标签供模型挑选，发送配额由配置档控制。'}
        actions={<button type="button" className="btn btn-primary" onClick={openCreate}>登记表情包</button>}
      />

      <div className="readouts readouts-3">
        <div className="readout">
          <span className="readout-num mono">{fmtNumber(stickers.data?.length ?? 0)}</span>
          <span className="readout-label">收藏总数</span>
          <span className="readout-sub">{emotions.length} 种 emotion</span>
        </div>
        <div className="readout">
          <span className="readout-num mono">{fmtNumber(quota.data?.count ?? 0)}</span>
          <span className="readout-label">今日已发送</span>
          <span className="readout-sub">{quota.data?.day || '—'}</span>
        </div>
        <div className="readout">
          <span className="readout-num mono">{fmtNumber(rows.length)}</span>
          <span className="readout-label">当前筛选</span>
          <span className="readout-sub">{emotion || '全部 emotion'}</span>
        </div>
      </div>

      <div className="hint-strip">
        <span className="hint-label">预览</span>
        <span className="hint-text">表情包图由控制台直接读取登记的文件（GET /api/stickers/:id/file）：点缩略图看大图；文件被移动/清理后会显示「无预览」，不影响其它记录。</span>
      </div>

      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">全部表情包</h2>
            <p className="panel-desc">共 {stickers.data?.length ?? 0} 个；最近收藏优先。</p>
          </div>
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
            <select className="input select-compact" value={emotion} onChange={(event) => setEmotion(event.target.value)} aria-label="按 emotion 过滤">
              <option value="">全部 emotion</option>
              {emotions.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
            <label className="toolbar-search">
              <span className="search-icon" aria-hidden="true">⌕</span>
              <input
                className="input search-input"
                data-search-input
                placeholder="按名称 / 路径 / hash 过滤"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => { stickers.reload(); quota.reload(); }}>刷新</button>
          </div>
        </header>
        <div className="panel-body flush">
          {stickers.error && !stickers.error.unimplemented && !stickers.data ? (
            <div className="panel-pad"><ErrorNote error={stickers.error} onRetry={stickers.reload} /></div>
          ) : view === 'gallery' ? (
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
                      onClick={() => setPreview(sticker)}
                      title={'查看大图：' + sticker.name}
                    >
                      <StickerThumb botId={botId} sticker={sticker} size="lg" />
                    </button>
                    <div className="sticker-card-meta">
                      <span className="sticker-card-name" title={sticker.name}>{sticker.name}</span>
                      {sticker.emotion ? <span className="tag">{sticker.emotion}</span> : null}
                    </div>
                    <div className="sticker-card-foot">
                      <span className="mono muted">{fmtTimeSmart(sticker.createdAt)}</span>
                      {actions(sticker)}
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

      <Drawer
        targetBot={{ id: botId, name: bot?.name }}
        open={editorOpen}
        title={editing ? '编辑表情包' : '登记表情包'}
        subtitle={editing ? '可修改名称和情绪标签。文件路径与 hash 保持不变。' : '登记已有文件，hash 相同时返回已有记录。'}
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
          <Field label="文件路径" htmlFor="sticker-file" required help="相对 bot 工作目录或绝对路径；store 不重定位，删除时会删这个路径。">
            <input
              id="sticker-file"
              readOnly={!!editing}
              className="input mono"
              value={form.file}
              placeholder="media/stickers/thumb-up.png"
              onChange={(event) => setForm({ ...form, file: event.target.value })}
            />
          </Field>
          <div className="form-row">
            <Field label="emotion" htmlFor="sticker-emotion" help="可留空；常用：开心/疑惑/点赞/无语。">
              <input
                id="sticker-emotion"
                className="input"
                value={form.emotion}
                onChange={(event) => setForm({ ...form, emotion: event.target.value })}
              />
            </Field>
            <Field label="hash" htmlFor="sticker-hash" help={editing ? undefined : "可留空，填写可用于去重。"}>
              <input
                id="sticker-hash"
                readOnly={!!editing}
                className="input mono"
                value={form.hash}
                onChange={(event) => setForm({ ...form, hash: event.target.value })}
              />
            </Field>
          </div>
          {formError ? <p className="field-error" role="alert">{formError}</p> : null}
        </div>
      </Drawer>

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
    </div>
  );
}
