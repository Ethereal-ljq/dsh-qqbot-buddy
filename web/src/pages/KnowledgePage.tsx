/**
 * pages/KnowledgePage —— 知识库：文档列表、Markdown 入库、全文检索。
 *
 * bot 级共享：切换配置档不影响知识库。检索语义由 core/kb/store 决定
 * （query < 3 字符走 LIKE，否则 FTS5 trigram bm25），页面只呈现 mode 与 score。
 */
import { useMemo, useRef, useState, type FormEvent } from 'react';

import { api, toApiError } from '../api/client';
import type { ApiError } from '../api/client';
import type { KbDoc, KbDocDetail, KbHit } from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ContentEditor } from '../components/ContentEditor';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Status';
import { actionFeedback } from '../lib/actions';
import { fmtBytes, fmtNumber, fmtTimeSmart, searchModeLabel, searchModeTone, truncate } from '../lib/format';
import { navigate } from '../router';
import { useDrawerDraft } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

const KB_KIND_LABEL: Record<string, string> = { meme: '梗', fact: '事实', lookup: '查证', rule: '群规', other: '其他' };
const KB_AUTHORITY_LABEL: Record<string, string> = { admin: '管理员', member: '群友', model: '模型', external: '外部' };

function kindLabelOf(kind?: string | null): string {
  return kind ? (KB_KIND_LABEL[kind] || kind) : '未分类';
}

function documentFields(detail: KbDocDetail) {
  return {
    title: detail.title || '', text: detail.chunks.map(chunk => chunk.text).join('\n\n'),
    kind: detail.kind || '', confidence: detail.confidence ?? 50,
    authority: detail.authority || 'model', pinned: Boolean(detail.pinned),
    sourceUrl: String(detail.meta?.sourceUrl || ''), fetchedAt: String(detail.meta?.fetchedAt || ''),
  };
}

export function KnowledgePage() {
  const { botId, bots, bot, notify, reloadState } = useApp();
  const [includeArchived, setIncludeArchived] = useState(false);
  const [kindFilter, setKindFilter] = useState('');
  const docs = useApi(
    (signal) => (botId ? api.listKbDocs(botId, { includeArchived, kind: kindFilter || undefined }, signal) : Promise.resolve([])),
    [botId, includeArchived, kindFilter],
  );
  const [filter, setFilter] = useState('');

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<KbHit[] | null>(null);
  const [searchError, setSearchError] = useState<ApiError | null>(null);
  const [searching, setSearching] = useState(false);

  const [ingestOpen, setIngestOpen] = useState(false);
  const [ingestMode, setIngestMode] = useState<'text' | 'url'>('text');
  const [form, setForm] = useState({ source: '', title: '', text: '', url: '' });
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [ingestErrorDetail, setIngestErrorDetail] = useState<string | null>(null);
  const [ingesting, setIngesting] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<KbDoc | null>(null);
  const [deleting, setDeleting] = useState(false);

  // 编辑文档（2026-11-16）：同 source 原地 re-ingest，docId 不变；正文按分块拼回近似全文
  const [editTarget, setEditTarget] = useState<KbDocDetail | null>(null);
  const [editForm, setEditForm] = useState({
    title: '', text: '', kind: 'fact', confidence: 50, authority: 'model', pinned: false, sourceUrl: '', fetchedAt: '',
  });
  const [editError, setEditError] = useState<string | null>(null);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);

  // 知识治理（2026-11-16）：dry-run 预览 → 执行软归档；阈值在「配置档 → 知识库」里调。
  const [hygieneBusy, setHygieneBusy] = useState(false);
  const [hygienePreview, setHygienePreview] = useState<{ archive: Array<{ id: number; title: string; reason: string }>; purge: Array<{ id: number; title: string }> } | null>(null);
  const [hygieneNotice, setHygieneNotice] = useState('');

  const rows = useMemo(() => {
    const items = docs.data ?? [];
    const keyword = filter.trim().toLowerCase();
    if (keyword === '') return items;
    return items.filter((doc) =>
      [doc.title || '', doc.source, String(doc.id)].some((field) => field.toLowerCase().includes(keyword)),
    );
  }, [docs.data, filter]);

  const search = async (event: FormEvent) => {
    event.preventDefault();
    const text = query.trim();
    if (text === '') {
      setSearchError(null);
      setHits(null);
      return;
    }
    setSearching(true);
    setSearchError(null);
    try {
      const result = await api.searchKb({ botId, query: text, limit: 8 });
      setHits(result);
    } catch (err) {
      setHits(null);
      setSearchError(toApiError(err));
    } finally {
      setSearching(false);
    }
  };

  const openIngest = (mode: 'text' | 'url') => {
    setIngestMode(mode);
    setForm({ source: '', title: '', text: '', url: '' });
    setIngestError(null);
    setIngestErrorDetail(null);
    setIngestOpen(true);
  };

  /** URL 入库：走 /api/actions/ingest-url（SSRF/超时/大小限制在 core/kb/ingest-url）。 */
  const submitUrlIngest = async () => {
    const url = form.url.trim();
    if (url === '') {
      setIngestError('请填写目标 URL（http/https 开头）。');
      return;
    }
    setIngesting(true);
    setIngestError(null);
    setIngestErrorDetail(null);
    try {
      const result = await api.action('ingest-url', {
        botId,
        url,
        ...(form.title.trim() !== '' ? { title: form.title.trim() } : {}),
      });
      const data = result as Record<string, unknown>;
      const docId = Number(data.docId);
      const chunks = Number(data.chunks) || 0;
      const bytes = Number(data.bytes);
      const changed = data.changed !== false;
      const detail = 'docId=' + (Number.isFinite(docId) ? docId : '—')
        + ' · ' + chunks + ' 个分块'
        + (Number.isFinite(bytes) && bytes > 0 ? ' · ' + fmtBytes(bytes) : '');
      notify(changed ? 'ok' : 'info', changed ? 'URL 入库完成' : 'URL 内容未变化（hash 相同，已幂等跳过）', detail);
      setIngestOpen(false);
      docs.reload();
      await reloadState();
    } catch (err) {
      const error = toApiError(err);
      const feedback = actionFeedback(error);
      setIngestError(error.unimplemented ? '当前服务暂不支持网页导入，请改用粘贴文本。' : feedback.message);
      setIngestErrorDetail(feedback.detail ?? null);
      notify(error.unimplemented ? 'info' : 'error', 'URL 入库失败：' + feedback.message, feedback.detail);
    } finally {
      setIngesting(false);
    }
  };

  const submitIngest = async () => {
    if (ingestMode === 'url') {
      await submitUrlIngest();
      return;
    }
    if (form.text.trim() === '') {
      setIngestError('文档内容不能为空；粘贴 Markdown 或纯文本。');
      return;
    }
    setIngesting(true);
    setIngestError(null);
    setIngestErrorDetail(null);
    try {
      const result = await api.ingestKb({
        botId,
        source: form.source.trim() || undefined,
        title: form.title.trim() || undefined,
        text: form.text,
      });
      notify('ok', '入库完成：' + (result.doc?.title || form.title || form.source || '未命名文档') + (result.chunks ? ' · ' + result.chunks + ' 个分块' : ''));
      setIngestOpen(false);
      docs.reload();
      await reloadState();
    } catch (err) {
      const error = toApiError(err);
      if (error.unimplemented) {
        setIngestError('知识库暂不可用，请检查服务状态。');
      } else {
        setIngestError(error.message);
        setIngestErrorDetail(error.code + (error.requestId ? ' · requestId ' + error.requestId : ''));
      }
    } finally {
      setIngesting(false);
    }
  };

  const [reading, setReading] = useState(false);
  const opener = useRef<Element | null>(null);
  const [searchMode, setSearchMode] = useState(false);
  const openDocument = async (id: number, read = false) => {
    if (loadingEdit) return;
    opener.current = document.activeElement;
    setEditError(null);
    setLoadingEdit(true);
    try {
      const detail = await api.getKbDoc(botId, id);
      if (detail.botId !== botId || detail.id !== id) throw new Error('文档与当前机器人不匹配。');
      setReading(read || !!detail.staleAt);
      setEditTarget(detail);
      setEditForm(documentFields(detail));
    } catch (err) {
      notify('error', '读取文档失败', toApiError(err).message);
    } finally {
      setLoadingEdit(false);
    }
  };

  const submitEdit = async () => {
    if (!editTarget || savingEdit) return;
    if (!editForm.text.trim()) return setEditError('文档内容不能为空。');
    if (!editForm.title.trim() && editTarget.title) return setEditError('请保留文档标题。');
    if (editForm.confidence < 0 || editForm.confidence > 100) return setEditError('置信度应在 0 到 100 之间。');
    const original = documentFields(editTarget);
    const { title, text, ...fields } = editForm;
    const changes = Object.fromEntries(Object.entries(fields).filter(([key, value]) => value !== original[key as keyof typeof original]));
    if (editForm.kind === 'lookup' && !editForm.sourceUrl.trim() && (changes.kind || original.sourceUrl)) {
      return setEditError('请展开「分类、来源与常驻设置」填写查证来源网址。');
    }
    const rewrite = title.trim() !== original.title.trim() || text !== original.text;
    if (!rewrite && !Object.keys(changes).length) return setEditTarget(null);
    setSavingEdit(true);
    setEditError(null);
    try {
      const target = { botId, id: editTarget.id };
      if (rewrite) await api.updateKbDoc({ ...target, title: title.trim(), text, ...changes });
      else await api.updateKbDocMeta(target.id, { botId, ...changes });
      notify('ok', '已更新文档「' + (title.trim() || editTarget.source) + '」');
      setEditTarget(null);
      docs.reload();
      setHits(null);
      await reloadState();
    } catch (err) {
      setEditError(toApiError(err).message);
    } finally {
      setSavingEdit(false);
    }
  };

  /** 保护位开关（pinned）：不重建分块，只改元数据。 */
  const togglePin = async (doc: KbDoc) => {
    try {
      await api.updateKbDocMeta(doc.id, { botId, pinned: !doc.pinned });
      notify('ok', (!doc.pinned ? '已设为常驻知识' : '已取消常驻') + '：' + (doc.title || doc.source));
      docs.reload();
    } catch (err) {
      notify('error', '修改保护位失败：' + toApiError(err).message);
    }
  };

  /** 从归档恢复。 */
  const restoreDoc = async (doc: KbDoc) => {
    try {
      await api.updateKbDocMeta(doc.id, { botId, stale: false });
      notify('ok', '已恢复：' + (doc.title || doc.source));
      docs.reload();
    } catch (err) {
      notify('error', '恢复失败：' + toApiError(err).message);
    }
  };

  /** 知识体检：先 dry-run 预览，再确认执行。 */
  const previewHygiene = async () => {
    setHygieneBusy(true);
    setHygieneNotice('');
    try {
      const result = await api.runKbHygiene({ botId, dryRun: true });
      setHygienePreview({ archive: result.archive || [], purge: result.purge || [] });
    } catch (err) {
      const error = toApiError(err);
      notify(error.unimplemented ? 'info' : 'error', '知识体检失败：' + error.message);
    } finally {
      setHygieneBusy(false);
    }
  };

  const applyHygiene = async () => {
    setHygieneBusy(true);
    try {
      const result = await api.runKbHygiene({ botId, dryRun: false });
      setHygieneNotice('已归档 ' + (result.archived || 0) + ' 篇，清理 ' + (result.purged || 0) + ' 篇（归档保留期内可在「显示已归档」里恢复）');
      notify('ok', '知识治理完成：归档 ' + (result.archived || 0) + ' · 清理 ' + (result.purged || 0));
      setHygienePreview(null);
      docs.reload();
    } catch (err) {
      notify('error', '知识治理失败：' + toApiError(err).message);
    } finally {
      setHygieneBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteKbDoc(deleteTarget.id, botId);
      notify('ok', '已删除知识文档：' + (deleteTarget.title || deleteTarget.source));
      setDeleteTarget(null);
      docs.reload();
      await reloadState();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '删除失败：' + error.message, error.code);
    } finally {
      setDeleting(false);
    }
  };

  const closeEditor = useDrawerDraft(ingestOpen, form, '「' + (bot?.name || botId) + '」的入库文档', () => setIngestOpen(false));
  const closeDocument = useDrawerDraft(editTarget !== null, editForm, '「' + (bot?.name || botId) + '」的文档', () => setEditTarget(null));

  if (bots.length === 0) {
    return (
      <div className="page">
        <PageHeader title="知识库" description="请先创建机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="还没有机器人"
            description="知识文档挂在 bot 下，与配置档无关。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去创建机器人</button>}
          />
        </div></section>
      </div>
    );
  }

  if (!botId) {
    return (
      <div className="page">
        <PageHeader title="知识库" description="先选择作用域机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState title="未选择机器人" description="顶栏选择机器人后即可管理该 bot 的知识库。" />
        </div></section>
      </div>
    );
  }

  const docsError = docs.error;

  return (
    <>
    <div className="page library-page" hidden={ingestOpen || !!editTarget}>
      <PageHeader
        title="知识库"
        description="此页管理机器人共享库。严格隔离后，新入库的资料需在权限页分配才对会话可见。"
        actions={<button type="button" className="btn btn-primary" disabled={loadingEdit} onClick={() => openIngest('text')}>入库文档</button>}
      />
      <div className="tabs" role="group" aria-label="知识库视图">
        <button type="button" className={'tab' + (!searchMode ? ' active' : '')} aria-pressed={!searchMode} onClick={() => setSearchMode(false)}>文档列表</button>
        <button type="button" className={'tab' + (searchMode ? ' active' : '')} aria-pressed={searchMode} onClick={() => setSearchMode(true)}>全文检索</button>
      </div>
      {searchMode ? <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">检索验证</h2>
            <p className="panel-desc">输入问题或关键词，最多返回 8 个相关片段。</p>
          </div>
        </header>
        <div className="panel-body">
          <form className="search-row" onSubmit={(event) => void search(event)}>
            <input
              className="input search-input-lg"
              data-search-input
              value={query}
              placeholder="输入问题或关键词，回车检索知识库"
              disabled={searching} onChange={(event) => { setQuery(event.target.value); setHits(null); }}
            />
            <button type="submit" className="btn btn-primary" disabled={searching}>{searching ? '检索中…' : '检索'}</button>
            {!searching && (hits !== null || searchError) ? (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => { setHits(null); setSearchError(null); setQuery(''); }}
              >
                清空
              </button>
            ) : null}
          </form>

          {searchError ? (
            searchError.unimplemented
              ? <EmptyState compact tone="pending" title="暂时无法检索" description="请检查知识库服务是否已启用。" />
              : <ErrorNote error={searchError} />
          ) : hits !== null ? (
            hits.length === 0 ? (
              <EmptyState compact title="没有匹配结果" description="换用至少 3 个字的查询，或确认文档已入库。" />
            ) : (
              <ul className="hit-list">
                {hits.map((hit, index) => (
                  <li className="hit" key={(hit.chunkId ?? index) + '-' + index}>
                    <div className="hit-head">
                      {hit.docId ? <button className="link-btn" type="button" disabled={loadingEdit} onClick={() => void openDocument(hit.docId!, true)}>{hit.title || '打开文档'}</button> : <span>{hit.title}</span>}
                      {hit.mode ? (
                        <span title={searchModeLabel(hit.mode)}><Badge tone={searchModeTone(hit.mode)}>{hit.mode === 'like' ? '文本匹配' : '全文匹配'}</Badge></span>
                      ) : null}
                      {hit.score !== undefined ? <span className="mono hit-score">相关度 {hit.score.toFixed(3)}</span> : null}
                    </div>
                    <p className="hit-text">{hit.text}</p>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </div>
      </section> : <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">文档</h2>
            <p className="panel-desc">当前 {rows.length} 篇</p>
          </div>
          <div className="panel-tools">
            <label className="toolbar-search">
              <span className="search-icon" aria-hidden="true">⌕</span>
              <input
                className="input search-input"
                data-search-input
                placeholder="搜索标题或来源" aria-label="筛选文档"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
            <select className="input select-compact" aria-label="按分类筛选" value={kindFilter} onChange={event => setKindFilter(event.target.value)}>
              <option value="">全部分类</option>
              {Object.entries(KB_KIND_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
            <label className="toolbar-field">
              <span className="toolbar-label">显示已归档</span>
              <input type="checkbox" checked={includeArchived} onChange={(event) => setIncludeArchived(event.target.checked)} />
            </label>
            <button type="button" className="btn btn-sm" disabled={hygieneBusy || !botId} onClick={() => void previewHygiene()}>
              {hygieneBusy ? '体检中…' : '知识体检'}
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={docs.reload}>刷新</button>
          </div>
        </header>
        <div className="panel-body flush">
          {hygienePreview || hygieneNotice !== '' ? (
            <div className="panel-pad">
              <div className={'note ' + (hygienePreview ? 'note-pending' : 'note-ok')}>
                <span className="note-title">
                  {hygienePreview
                    ? '知识体检：待归档 ' + hygienePreview.archive.length + ' 篇，待清理 ' + hygienePreview.purge.length + ' 篇'
                    : hygieneNotice}
                </span>
                {hygienePreview ? (
                  <span className="note-text">
                    只清理「置信度低 + 召回少」且非常驻的知识；群规/群友写的（pinned）永远不动。
                    {hygienePreview.archive.slice(0, 5).map((item) => '・' + item.title + '（' + item.reason + '）').join(' ')}
                  </span>
                ) : null}
                {hygienePreview ? (
                  <>
                    <button type="button" className="btn btn-sm btn-primary" disabled={hygieneBusy} onClick={() => void applyHygiene()}>
                      {hygieneBusy ? '执行中…' : '执行归档与清理'}
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost" disabled={hygieneBusy} onClick={() => setHygienePreview(null)}>关闭</button>
                  </>
                ) : (
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setHygieneNotice('')}>关闭</button>
                )}
              </div>
            </div>
          ) : null}
          {docsError && !docsError.unimplemented && !docs.data ? (
            <div className="panel-pad"><ErrorNote error={docsError} onRetry={docs.reload} /></div>
          ) : docsError?.unimplemented ? (
            <div className="panel-pad">
              <EmptyState
                tone="pending"
                title="暂时无法读取文档"
                description="请检查知识库服务是否已启用。"
              />
            </div>
          ) : (
            docs.loading ? <p className="panel-pad" role="status">正在读取文档…</p> : rows.length ? rows.map(doc => (
              <article className="library-row document-row" key={doc.id}>
                <div className="library-summary">
                  <div className="library-title">
                    <button type="button" className="document-open" disabled={loadingEdit} onClick={() => void openDocument(doc.id, true)}>{doc.title || doc.source}</button>
                    <Badge tone="idle">{kindLabelOf(doc.kind)}</Badge>
                    {doc.pinned && <Badge tone="ok">常驻</Badge>}
                    {doc.staleAt && <Badge tone="warn">已归档</Badge>}
                  </div>
                  <p title={doc.source}>{truncate(doc.source, 90)}</p>
                  <div className="library-meta">
                    {fmtTimeSmart(doc.updatedAt || doc.createdAt)} 更新 · {doc.chunkCount} 个片段 · 引用 {fmtNumber(doc.recallCount || 0)} 次
                    {doc.authority && ' · ' + (KB_AUTHORITY_LABEL[doc.authority] || doc.authority)}
                    {doc.confidence != null && ' · 置信度 ' + doc.confidence}
                  </div>
                </div>
                <div className="row-actions">
                  {doc.staleAt ? <button type="button" className="btn btn-sm" onClick={() => void restoreDoc(doc)}>恢复</button> : <>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => void togglePin(doc)}>{doc.pinned ? '取消常驻' : '设为常驻'}</button>
                    <button type="button" className="btn btn-sm" disabled={loadingEdit} onClick={() => void openDocument(doc.id)}>编辑</button>
                  </>}
                  <button type="button" className="btn btn-sm btn-danger-text" onClick={() => setDeleteTarget(doc)}>删除</button>
                </div>
              </article>
            )) : <EmptyState title={filter || kindFilter ? '没有匹配的文档' : '知识库还是空的'}
              description={filter || kindFilter ? '请更换关键词或分类。' : '点击「入库文档」粘贴正文或导入网页。'}
              action={filter || kindFilter ? <button type="button" className="btn" onClick={() => { setFilter(''); setKindFilter(''); }}>清空筛选</button> : undefined} />
          )}
        </div>
      </section>}
    </div>

      {ingestOpen && <ContentEditor back="知识库" busy={ingesting}
        targetBot={{ id: botId, name: bot?.name }}
        title={ingestMode === 'url' ? '从 URL 入库' : '入库文档'}
        subtitle={ingestMode === 'url'
          ? '从网页提取正文。同一网址的内容有变化时更新已有文档。'
          : '来源标识相同时会替换已有文档。留空时根据标题或内容生成。'}
        onClose={() => { if (!ingesting) closeEditor(); }}
        footer={(
          <>
            <button type="button" className="btn btn-ghost" disabled={ingesting} onClick={closeEditor}>取消</button>
            <button type="button" className="btn btn-primary" disabled={ingesting} onClick={() => void submitIngest()}>
              {ingesting ? (ingestMode === 'url' ? '抓取中…' : '入库中…') : (ingestMode === 'url' ? '抓取并入库' : '入库')}
            </button>
          </>
        )}
      >
        <div className="form-stack">
          <div className="segmented" role="group" aria-label="入库方式">
            <button
              type="button"
              className={'seg-btn' + (ingestMode === 'text' ? ' active' : '')}
              disabled={ingesting}
              onClick={() => setIngestMode('text')}
            >
              粘贴文本
            </button>
            <button
              type="button"
              className={'seg-btn' + (ingestMode === 'url' ? ' active' : '')}
              disabled={ingesting}
              onClick={() => setIngestMode('url')}
            >
              从 URL 抓取
            </button>
          </div>

          {ingestMode === 'url' ? (
            <>
              <Field label="目标 URL" htmlFor="kb-url" required help="支持公开网页，默认最多读取 2 MiB，超时时间为 15 秒。">
                <input
                  id="kb-url"
                  className="input mono"
                  value={form.url}
                  placeholder="https://example.com/docs/faq"
                  onChange={(event) => setForm({ ...form, url: event.target.value })}
                />
              </Field>
              <Field label="标题（可选）" htmlFor="kb-title" help="留空时优先取 HTML <title>，其次用 URL 末段。">
                <input
                  id="kb-title"
                  className="input"
                  value={form.title}
                  placeholder="例如：客服 FAQ"
                  onChange={(event) => setForm({ ...form, title: event.target.value })}
                />
              </Field>
              <div className="hint-strip">
                <span className="hint-label">限制</span>
                <span className="hint-text">支持网页、纯文本和 JSON，最多跟随 3 次跳转。</span>
              </div>
            </>
          ) : (
            <>
              <Field label="来源标识" htmlFor="kb-source" help="可填写文件名、网址或自定义名称。">
                <input
                  id="kb-source"
                  className="input mono"
                  value={form.source}
                  placeholder="docs/faq.md 或 https://example.com/doc"
                  onChange={(event) => setForm({ ...form, source: event.target.value })}
                />
              </Field>
              <Field label="标题" htmlFor="kb-title" help="留空时从 Markdown 一级标题或 source 推断。">
                <input
                  id="kb-title"
                  className="input"
                  value={form.title}
                  placeholder="例如：客服 FAQ"
                  onChange={(event) => setForm({ ...form, title: event.target.value })}
                />
              </Field>
              <Field label="内容（Markdown / 纯文本）" htmlFor="kb-text" required wide>
                <textarea
                  id="kb-text"
                  className="input textarea mono kb-textarea"
                  rows={12}
                  value={form.text}
                  placeholder={'# 标题\n\n正文…\n\n## 小节\n\n按 Markdown 标题优先切块，超长段落按 800 字符滑窗。'}
                  onChange={(event) => setForm({ ...form, text: event.target.value })}
                />
              </Field>
            </>
          )}

          {ingestError ? (
            <div className="note note-error" role="alert">
              <span className="note-title">{ingestError}</span>
              {ingestErrorDetail ? <span className="note-meta mono">{ingestErrorDetail}</span> : null}
            </div>
          ) : null}
        </div>
      </ContentEditor>}

      {editTarget && <ContentEditor back="知识库" busy={savingEdit} opener={opener.current}
        targetBot={{ id: botId, name: bot?.name }}
        title={reading ? editTarget.title || editTarget.source : '编辑文档'}
        subtitle={reading ? editTarget.source + ' · ' + kindLabelOf(editTarget.kind) : '正文由已保存的片段拼合，交界处可能重叠。修改标题或正文会重新分段。'}
        onClose={closeDocument}
        footer={reading ? (!editTarget.staleAt && <button className="btn btn-primary" type="button" onClick={() => setReading(false)}>编辑文档</button>) : <>
          <button type="button" className="btn btn-ghost" disabled={savingEdit} onClick={closeDocument}>取消</button>
          <button type="button" className="btn btn-primary" disabled={savingEdit} onClick={() => void submitEdit()}>
            {savingEdit ? '保存中…' : '保存修改'}
          </button>
        </>}
      >
        {reading ? <article className="document-body">{editTarget.chunks.map(chunk => <p key={chunk.id}>{chunk.text}</p>)}</article> :
        <div className="form-stack">
          <Field label="标题" htmlFor="kb-edit-title">
            <input
              id="kb-edit-title"
              className="input"
              value={editForm.title}
              placeholder="例如：梗｜曼波 → 曼神"
              onChange={(event) => setEditForm({ ...editForm, title: event.target.value })}
            />
          </Field>
          <Field label="内容（Markdown / 纯文本）" htmlFor="kb-edit-text" required wide>
            <textarea
              id="kb-edit-text"
              className="input textarea kb-textarea"
              rows={14}
              value={editForm.text}
              onChange={(event) => setEditForm({ ...editForm, text: event.target.value })}
            />
          </Field>
          <details className="library-more">
            <summary>分类、来源与常驻设置</summary>
          <div className="form-row">
            <Field label="分类" htmlFor="kb-edit-kind">
              <select
                id="kb-edit-kind"
                className="input"
                value={editForm.kind}
                onChange={(event) => setEditForm({ ...editForm, kind: event.target.value })}
              >
                {!editTarget.kind && <option value="">未分类</option>}
                {Object.entries(KB_KIND_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="来源权威" htmlFor="kb-edit-authority">
              <select
                id="kb-edit-authority"
                className="input"
                value={editForm.authority}
                onChange={(event) => setEditForm({ ...editForm, authority: event.target.value })}
              >
                {Object.entries(KB_AUTHORITY_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
          </div>
          <div className="form-row">
            <Field label="置信度（0-100）" htmlFor="kb-edit-confidence" help="低于阈值 + 召回少才会进入清理候选">
              <input
                id="kb-edit-confidence"
                className="input"
                type="number"
                min={0}
                max={100}
                value={editForm.confidence}
                onChange={(event) => setEditForm({ ...editForm, confidence: Number(event.target.value) })}
              />
            </Field>
            <Field label="常驻设置" htmlFor="kb-edit-pinned" help="常驻：每轮注入，且永不自动清理">
              <label className="check">
                <input
                  id="kb-edit-pinned"
                  type="checkbox"
                  checked={editForm.pinned}
                  onChange={(event) => setEditForm({ ...editForm, pinned: event.target.checked })}
                />
                <span className="check-box" aria-hidden="true" />
                <span className="muted">设为常驻知识</span>
              </label>
            </Field>
          </div>
          {editForm.kind === 'lookup' ? (
            <div className="form-row">
              <Field label="来源 URL" htmlFor="kb-edit-source-url" help="查证类必填，方便判断时效">
                <input
                  id="kb-edit-source-url"
                  className="input mono"
                  value={editForm.sourceUrl}
                  placeholder="https://…"
                  onChange={(event) => setEditForm({ ...editForm, sourceUrl: event.target.value })}
                />
              </Field>
              <Field label="抓取时间" htmlFor="kb-edit-fetched-at">
                <input
                  id="kb-edit-fetched-at"
                  className="input mono"
                  value={editForm.fetchedAt}
                  placeholder="2026-11-16"
                  onChange={(event) => setEditForm({ ...editForm, fetchedAt: event.target.value })}
                />
              </Field>
            </div>
          ) : null}
          </details>
          {editError ? (
            <div className="note note-error" role="alert">
              <span className="note-title">{editError}</span>
            </div>
          ) : null}
        </div>}
      </ContentEditor>}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除知识文档"
        message={<span>删除 <strong>{deleteTarget?.title || deleteTarget?.source}</strong> 及其全部分块？该操作不可撤销。</span>}
        confirmLabel="删除"
        busy={deleting}
        onCancel={() => { if (!deleting) setDeleteTarget(null); }}
        onConfirm={() => void confirmDelete()}
      />
    </>
  );
}
