/**
 * pages/MemoryPage —— 长期记忆：bot 级共享，检索、录入与清理。
 *
 * 数据源：GET /api/memories?bot=、POST /api/memories/search、POST /api/memories、DELETE /api/memories/:id。
 * 检索语义与知识库一致：< 3 字符回退 LIKE 并标记 mode，否则 FTS5 trigram + bm25。
 * 写入走真实内核：近似的文本会被近似去重（created=false / deduped=true）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';

import { api, toApiError, type ApiError } from '../api/client';
import type { Memory, MemoryConsolidateResult, MemoryEpisode, MemoryHit } from '../api/types';
import { ActionError } from '../components/ActionError';
import { CollectHealthPanel, type MemoryCollectState } from '../components/CollectHealthPanel';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { DataTable, type Column } from '../components/DataTable';
import { Drawer } from '../components/Drawer';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { MemoryMaintenancePanel } from '../components/MemoryMaintenancePanel';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Status';
import { actionFeedback } from '../lib/actions';
import { fmtTimeSmart, searchModeLabel, searchModeTone, truncate } from '../lib/format';
import { navigate } from '../router';
import { useDrawerDraft } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

const KIND_LABEL: Record<string, string> = {
  fact: '事实',
  preference: '偏好',
  event: '事件',
  relation: '关系',
  other: '其他',
};

/** /api/actions/extract 返回 ok:false 时的原因文案。 */
const EXTRACT_REASON: Record<string, string> = {
  'empty-transcript': '转录为空，没有可提炼内容；请粘贴一段对话，或等待对话轮次自动触发。',
  'no-new-messages': '自上次水位线之后暂无新增消息，无需重复提炼。',
  'no-route': '未配置可用模型路由，请先在「模型」页配置 provider 与 model。',
  'write-error': '提炼出的事实写入数据库失败，请查看运行日志。',
  busy: '该会话正在提炼中，请稍后再试。',
  'invalid-args': '参数不合法：缺少 botId 或 peer。',
};

function kindLabel(kind?: string): string {
  return KIND_LABEL[kind || 'fact'] || kind || '事实';
}

function tagsOf(memory: Memory): string[] {
  if (Array.isArray(memory.tags)) return memory.tags.map(String);
  if (typeof memory.tags === 'string' && memory.tags.trim() !== '') return memory.tags.split(',');
  return [];
}

export function MemoryPage() {
  const { botId, bots, bot, notify } = useApp();
  const [includeArchived, setIncludeArchived] = useState(false);
  const memories = useApi(
    (signal) => (botId ? api.listMemories(botId, { includeArchived }, signal) : Promise.resolve([])),
    [botId, includeArchived],
  );
  const episodes = useApi(
    (signal) => (botId ? api.listMemoryEpisodes(botId, { limit: 30 }, signal) : Promise.resolve([])),
    [botId],
  );
  const collectPrompt = useApi(
    (signal) => (botId ? api.memoryPrompt(botId, signal) : Promise.resolve(null)),
    [botId],
  );
  const [promptOpen, setPromptOpen] = useState(false);
  const [filter, setFilter] = useState('');
  // 手动提炼会写 job_state，完成后让「提炼健康度」面板重取一次
  const [maintenanceWarning, setMaintenanceWarning] = useState('');
  const returnToEdit = useRef<{ id: number; refresh: 'none' | 'pending' | 'loading' } | null>(null);
  const [healthKey, setHealthKey] = useState(0);

  // 一键整理存量记忆（先 dryRun 预览，绑定预览时的 botId，切 bot 自动失效）
  const [consolidatePreview, setConsolidatePreview] = useState<{ botId: string; result: MemoryConsolidateResult } | null>(null);
  const [consolidating, setConsolidating] = useState(false);

  useEffect(() => {
    setConsolidatePreview(null);
  }, [botId]);

  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<MemoryHit[] | null>(null);
  const [searchError, setSearchError] = useState<ApiError | null>(null);
  const [searching, setSearching] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState({ text: '', kind: 'fact', peer: '', tags: '', source: '' });
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<Memory | null>(null);
  const [deleting, setDeleting] = useState(false);

  // 编辑（PUT /api/memories/:id）：模型写错的记忆可以就地修正，而不是只能删除
  const [editTarget, setEditTarget] = useState<Memory | null>(null);
  const [editForm, setEditForm] = useState({ text: '', kind: 'fact', tags: '' });
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // 立即提炼（/api/actions/extract：支持从消息库自动提炼失败/待处理会话，或手动粘贴文本）
  const [collectStates, setCollectStates] = useState<MemoryCollectState[]>([]);
  const [extractOpen, setExtractOpen] = useState(false);
  const [extractMode, setExtractMode] = useState<'db' | 'manual'>('db');
  const [extractTarget, setExtractTarget] = useState('');
  const [extractForceRecent, setExtractForceRecent] = useState(false);
  const [extractRecentLimit, setExtractRecentLimit] = useState(40);
  const [extractPeer, setExtractPeer] = useState('');
  const [extractTranscript, setExtractTranscript] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [extractProgress, setExtractProgress] = useState<string | null>(null);
  const [extractError, setExtractError] = useState<ApiError | null>(null);
  const [extractNotice, setExtractNotice] = useState<string | null>(null);

  const sortedCollectStates = useMemo(() => {
    return [...collectStates].sort((a, b) => {
      if ((b.failureCount > 0 ? 1 : 0) !== (a.failureCount > 0 ? 1 : 0)) return b.failureCount - a.failureCount;
      if (b.pendingMessages !== a.pendingMessages) return b.pendingMessages - a.pendingMessages;
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    });
  }, [collectStates]);

  const failedStates = useMemo(
    () => sortedCollectStates.filter((s) => s.failureCount > 0),
    [sortedCollectStates],
  );

  const selectedCollectState = useMemo(
    () => sortedCollectStates.find((s) => s.peer === extractTarget) ?? null,
    [sortedCollectStates, extractTarget],
  );

  const reloadMemoryViews = useCallback(() => {
    memories.reload();
    episodes.reload();
    setHealthKey((value) => value + 1);
  }, [memories.reload, episodes.reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => {
    const items = memories.data ?? [];
    const keyword = filter.trim().toLowerCase();
    if (keyword === '') return items;
    return items.filter((memory) =>
      [memory.text, memory.peer || '', memory.kind || '', tagsOf(memory).join(' ')]
        .some((field) => field.toLowerCase().includes(keyword)),
    );
  }, [memories.data, filter]);

  const search = async (event: FormEvent) => {
    event.preventDefault();
    const text = query.trim();
    if (text === '') {
      setHits(null);
      setSearchError(null);
      return;
    }
    setSearching(true);
    setSearchError(null);
    try {
      setHits(await api.searchMemories({ botId, query: text, limit: 10 }));
    } catch (err) {
      setHits(null);
      setSearchError(toApiError(err));
    } finally {
      setSearching(false);
    }
  };

  const openCreate = () => {
    setForm({ text: '', kind: 'fact', peer: '', tags: '', source: '' });
    setCreateError(null);
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    const text = form.text.trim();
    if (text === '') {
      setCreateError('记忆内容不能为空。');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const tags = form.tags.split(/[,，\s]+/).map((part) => part.trim()).filter(Boolean);
      const saved = await api.createMemory({
        botId,
        text,
        kind: form.kind,
        peer: form.peer.trim() || undefined,
        source: form.source.trim() || undefined,
        tags: tags.length > 0 ? tags : undefined,
      });
      notify(saved.deduped ? 'info' : 'ok', saved.deduped ? '已存在近似记忆，已刷新并合并标签' : '已新增记忆');
      setCreateOpen(false);
      memories.reload();
    } catch (err) {
      setCreateError(toApiError(err).message);
    } finally {
      setCreating(false);
    }
  };

  const openExtract = () => {
    const hasFailed = failedStates.length > 0;
    const firstWithMsgs = sortedCollectStates.find((s) => s.pendingMessages > 0 || s.totalMessages > 0);
    const defaultMode: 'db' | 'manual' = (hasFailed || firstWithMsgs) ? 'db' : 'manual';
    const defaultTarget = hasFailed ? '__failed__' : (firstWithMsgs?.peer || sortedCollectStates[0]?.peer || '');
    setExtractMode(defaultMode);
    setExtractTarget(defaultTarget);
    setExtractForceRecent(
      defaultMode === 'db'
      && defaultTarget !== '__failed__'
      && Boolean(firstWithMsgs && firstWithMsgs.pendingMessages === 0 && firstWithMsgs.totalMessages > 0),
    );
    setExtractRecentLimit(40);
    setExtractPeer('');
    setExtractTranscript('');
    setExtractProgress(null);
    setExtractError(null);
    setExtractNotice(null);
    setExtractOpen(true);
  };

  const selectExtractTarget = (nextTarget: string) => {
    setExtractTarget(nextTarget);
    if (nextTarget === '__failed__') {
      setExtractForceRecent(false);
      return;
    }
    const found = sortedCollectStates.find((s) => s.peer === nextTarget);
    if (found) {
      setExtractForceRecent(found.pendingMessages === 0 && found.totalMessages > 0);
    }
  };

  /** 手动提炼：支持从历史消息库按会话/批量失败会话重跑，或粘贴自定义转录文本。 */
  const submitExtract = async () => {
    setExtracting(true);
    setExtractProgress(null);
    setExtractError(null);
    setExtractNotice(null);
    try {
      if (extractMode === 'db') {
        if (extractTarget === '__failed__') {
          const targets = failedStates.filter((s) => s.pendingMessages > 0 || s.totalMessages > 0);
          if (targets.length === 0) {
            setExtractNotice('未提炼：连续失败的会话在消息库中暂无可读取的历史消息。');
            return;
          }
          let okCount = 0;
          let failCount = 0;
          let totalCreated = 0;
          let totalUpdated = 0;
          let totalDeduped = 0;
          const failDetails: string[] = [];
          for (let i = 0; i < targets.length; i += 1) {
            const target = targets[i];
            setExtractProgress('正在重提 ' + (i + 1) + '/' + targets.length + '：' + target.peer);
            const useForce = extractForceRecent || (target.pendingMessages === 0 && target.totalMessages > 0);
            try {
              const res = await api.action('extract', {
                botId,
                peer: target.peer,
                transcript: '',
                ...(useForce ? { forceRecent: true, recentLimit: extractRecentLimit } : {}),
              });
              const data = (res && typeof res === 'object' ? res : {}) as Record<string, unknown>;
              if (data.ok === false) {
                failCount += 1;
                const reason = String(data.error || EXTRACT_REASON[String(data.reason || '')] || data.reason || '未产出');
                failDetails.push(truncate(target.peer, 20) + '：' + truncate(reason, 48));
              } else {
                okCount += 1;
                totalCreated += Number(data.created) || 0;
                totalUpdated += Number(data.updated) || 0;
                totalDeduped += Number(data.deduped) || 0;
              }
            } catch (err) {
              failCount += 1;
              failDetails.push(truncate(target.peer, 20) + '：' + truncate(toApiError(err).message, 48));
            }
          }
          const summary = '批量重提完成：成功 ' + okCount + ' / ' + targets.length
            + '（新增 ' + totalCreated + '，更新 ' + totalUpdated + '，去重 ' + totalDeduped + '）'
            + (failDetails.length > 0 ? '；未成功：' + failDetails.join(' | ') : '');
          setExtractNotice(summary);
          notify(failCount === 0 ? 'ok' : okCount > 0 ? 'info' : 'error', summary);
          memories.reload();
          episodes.reload();
          return;
        }

        const peer = extractTarget.trim();
        if (peer === '') {
          setExtractNotice('未提炼：请先选择一个会话（或切换到「粘贴自定义文本」模式）。');
          return;
        }
        const result = await api.action('extract', {
          botId,
          peer,
          transcript: '',
          ...(extractForceRecent ? { forceRecent: true, recentLimit: extractRecentLimit } : {}),
        });
        const data = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
        if (data.ok === false) {
          const reason = String(data.reason || '');
          const rawError = typeof data.error === 'string' ? data.error : '';
          const text = EXTRACT_REASON[reason] || rawError || '未提炼出内容（后端未返回更多信息）。';
          setExtractNotice('未提炼：' + text);
          notify('info', '未提炼：' + text);
          return;
        }
        const facts = Number(data.facts) || 0;
        const saved = Number(data.saved) || 0;
        const created = Number(data.created) || 0;
        const updated = Number(data.updated) || 0;
        const deleted = Number(data.deleted) || 0;
        const deduped = Number(data.deduped) || 0;
        const text = '提炼完成（' + peer + '）：识别 ' + facts + ' 条操作，新增 ' + created + ' 条'
          + (updated > 0 ? '，更新 ' + updated + ' 条' : '')
          + (deleted > 0 ? '，归档 ' + deleted + ' 条' : '')
          + (deduped > 0 ? '，去重 ' + deduped + ' 条' : '')
          + (saved > 0 && saved !== facts ? '（生效 ' + saved + ' 条）' : '');
        setExtractNotice(text);
        notify('ok', text);
        memories.reload();
        episodes.reload();
        return;
      }

      const result = await api.action('extract', {
        botId,
        peer: extractPeer.trim(),
        transcript: extractTranscript,
      });
      const data = result as Record<string, unknown>;
      if (data.ok === false) {
        const reason = String(data.reason || '');
        const rawError = typeof data.error === 'string' ? data.error : '';
        const text = EXTRACT_REASON[reason] || rawError || '未提炼出内容（后端未返回更多信息）。';
        setExtractNotice('未提炼：' + text);
        notify('info', '未提炼：' + text);
        return;
      }
      const facts = Number(data.facts) || 0;
      const saved = Number(data.saved) || 0;
      const created = Number(data.created) || 0;
      const updated = Number(data.updated) || 0;
      const deleted = Number(data.deleted) || 0;
      const deduped = Number(data.deduped) || 0;
      const text = '提炼完成：识别 ' + facts + ' 条操作，新增 ' + created + ' 条'
        + (updated > 0 ? '，更新 ' + updated + ' 条' : '')
        + (deleted > 0 ? '，归档 ' + deleted + ' 条' : '')
        + (deduped > 0 ? '，去重 ' + deduped + ' 条' : '')
        + (saved > 0 && saved !== facts ? '（生效 ' + saved + ' 条）' : '');
      setExtractNotice(text);
      notify('ok', text);
      memories.reload();
      episodes.reload();
    } catch (err) {
      const error = toApiError(err);
      setExtractError(error);
      const feedback = actionFeedback(error);
      notify(error.unimplemented ? 'info' : 'error', '提炼失败：' + feedback.message, feedback.detail);
    } finally {
      setExtracting(false);
      setExtractProgress(null);
      // 不论成功/失败（empty-transcript、busy、llm-error 也会落 job_state），都刷新健康度与维护面板
      setHealthKey((value) => value + 1);
    }
  };

  useEffect(() => {
    const destination = returnToEdit.current;
    if (editTarget || !destination) return;
    if (memories.loading) {
      if (destination.refresh === 'pending') destination.refresh = 'loading';
      return;
    }
    if (destination.refresh === 'pending') return;
    const button = document.getElementById('edit-memory-' + destination.id);
    returnToEdit.current = null;
    (button ?? document.getElementById('memory-filter'))?.focus();
  }, [editTarget, memories.loading, memories.data]);

  const openEdit = (memory: Memory) => {
    returnToEdit.current = { id: memory.id, refresh: 'none' };
    setEditTarget(memory);
    setEditForm({ text: memory.text, kind: memory.kind || 'fact', tags: tagsOf(memory).join(', ') });
    setEditError(null);
  };

  const submitEdit = async () => {
    if (!editTarget) return;
    const text = editForm.text.trim();
    if (text === '') {
      setEditError('记忆内容不能为空。');
      return;
    }
    setSavingEdit(true);
    setEditError(null);
    try {
      const tags = editForm.tags.split(/[,，\s]+/).map((part) => part.trim()).filter(Boolean);
      await api.updateMemory(editTarget.id, editTarget.botId || botId, { text, kind: editForm.kind, tags });
      notify('ok', '已更新记忆 #' + editTarget.id);
      returnToEdit.current = { id: editTarget.id, refresh: 'pending' };
      setEditTarget(null);
      memories.reload();
    } catch (err) {
      setEditError(toApiError(err).message);
    } finally {
      setSavingEdit(false);
    }
  };

  const restoreMemory = async (memory: Memory) => {
    try {
      await api.restoreMemory(memory.id, memory.botId || botId);
      notify('ok', '已恢复记忆 #' + memory.id);
      memories.reload();
    } catch (err) {
      notify('error', '恢复失败：' + toApiError(err).message);
    }
  };

  const previewConsolidate = async () => {
    const targetBotId = botId;
    setConsolidating(true);
    try {
      const res = await api.consolidateMemories({ botId: targetBotId, dryRun: true });
      if (res.archivedCount === 0) {
        notify('info', '扫描 ' + res.scanned + ' 条活跃记忆，未发现同会话高相似度重复簇');
      } else {
        setConsolidatePreview({ botId: targetBotId, result: res });
      }
    } catch (err) {
      notify('error', '整理扫描失败：' + toApiError(err).message);
    } finally {
      setConsolidating(false);
    }
  };

  const applyConsolidate = async () => {
    if (!consolidatePreview || consolidatePreview.botId !== botId) {
      setConsolidatePreview(null);
      return;
    }
    setConsolidating(true);
    try {
      const applyPlan = consolidatePreview.result.clusters.map((cluster) => ({
        keepId: cluster.keepId,
        keepUpdatedAt: cluster.keepUpdatedAt,
        duplicates: cluster.duplicates.map((d) => ({ id: d.id, updatedAt: d.updatedAt })),
      }));
      const res = await api.consolidateMemories({ botId: consolidatePreview.botId, dryRun: false, applyPlan });
      notify('ok', '整理完成：合并 ' + res.clusterCount + ' 组重复簇，软归档 ' + res.archivedCount + ' 条（可随时恢复）');
      setConsolidatePreview(null);
      memories.reload();
    } catch (err) {
      notify('error', '整理应用失败：' + toApiError(err).message);
    } finally {
      setConsolidating(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api.deleteMemory(deleteTarget.id, deleteTarget.botId || botId);
      notify('ok', '已删除记忆 #' + deleteTarget.id);
      setDeleteTarget(null);
      memories.reload();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '删除失败：' + error.message, error.code);
    } finally {
      setDeleting(false);
    }
  };

  const columns: Array<Column<Memory>> = [
    {
      key: 'text',
      title: '记忆内容',
      render: (memory) => (
        <div className="cell-stack">
          <span className="memory-text" title={memory.text}>{memory.text}</span>
          {tagsOf(memory).length > 0 ? (
            <span className="sub-tags">
              {tagsOf(memory).map((tag) => <span key={tag} className="tag mono">{tag}</span>)}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'kind',
      title: '类型',
      width: '108px',
      render: (memory) => (
        <span className="cell-inline">
          <Badge tone="idle">{kindLabel(memory.kind)}</Badge>
          {typeof memory.importance === 'number' ? <Badge tone={memory.importance >= 4 ? 'ok' : 'idle'} mono>{'P' + memory.importance}</Badge> : null}
          {memory.archivedAt ? <Badge tone="warn">已归档</Badge> : null}
        </span>
      ),
    },
    {
      key: 'peer',
      title: '来源会话',
      width: '176px',
      render: (memory) => <span className="mono cell-sub ellipsis" title={memory.peer || ''}>{memory.peer || '—'}</span>,
    },
    {
      key: 'source',
      title: '来源',
      width: '140px',
      render: (memory) => <span className="cell-sub ellipsis" title={memory.source || ''}>{truncate(memory.source || '—', 22)}</span>,
    },
    {
      key: 'updatedAt',
      title: '更新时间',
      width: '132px',
      render: (memory) => <span className="mono cell-sub">{fmtTimeSmart(memory.updatedAt)}</span>,
    },
    {
      key: 'actions',
      title: '',
      width: '128px',
      align: 'right',
      render: (memory) => (
        <div className="row-actions">
          {memory.archivedAt ? (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => void restoreMemory(memory)}>恢复</button>
          ) : (
            <button type="button" className="btn btn-sm btn-ghost" id={'edit-memory-' + memory.id} onClick={() => openEdit(memory)}>编辑</button>
          )}
          <button type="button" className="btn btn-sm btn-danger-text" onClick={() => setDeleteTarget(memory)}>删除</button>
        </div>
      ),
    },
  ];

  const closeEditor = useDrawerDraft(createOpen, form, '「' + (bot?.name || botId) + '」的新记忆', () => setCreateOpen(false));
  const closeEditDrawer = useDrawerDraft(editTarget !== null, editForm, '「' + (bot?.name || botId) + '」的记忆', () => setEditTarget(null));

  if (bots.length === 0) {
    return (
      <div className="page">
        <PageHeader title="记忆" description="记忆按机器人共享；先创建机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="还没有机器人"
            description="长期记忆挂在 bot 下，与配置档无关：切换配置档不会丢记忆、不会串记忆。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去创建机器人</button>}
          />
        </div></section>
      </div>
    );
  }

  if (!botId) {
    return (
      <div className="page">
        <PageHeader title="记忆" description="先选择作用域机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState title="未选择机器人" description="顶栏选择机器人后即可查看该 bot 的长期记忆。" />
        </div></section>
      </div>
    );
  }

  return (
    <div className="page library-page memory-library">
      <PageHeader
        title="记忆"
        description={(bot?.name || botId) + ' · 所有配置档共享这台机器人的长期记忆。'}
        actions={(
          <div className="row-actions">
            <button type="button" className="btn btn-ghost" onClick={openExtract}>立即提炼</button>
            <button type="button" className="btn btn-primary" onClick={openCreate}>新增记忆</button>
          </div>
        )}
      />

      <details className="memory-utilities">
        <summary>提炼与维护
          {failedStates.length > 0 && <span role="status">{failedStates.length} 个会话提炼失败</span>}
          {maintenanceWarning && <span role="status">{maintenanceWarning}</span>}
        </summary>
        <div className="stack">
          <div className="row-actions">
            <button type="button" className="btn btn-ghost" onClick={() => setPromptOpen(true)}>提炼提示词</button>
            <button type="button" className="btn btn-ghost" disabled={consolidating} onClick={() => void previewConsolidate()}>
              {consolidating ? '扫描中…' : '整理存量记忆'}
            </button>
          </div>
          <div className="hint-strip">
            <span className="hint-label">模型与提示词</span>
            <span className="hint-text">
              {collectPrompt.data ? (() => {
                const cfg = collectPrompt.data.collectConfig;
                const routeText = cfg.effectiveRoute
                  ? cfg.effectiveRoute.provider + '/' + cfg.effectiveRoute.model
                  : '跟随实时对话会话（未显式配置）';
                const sourceText = cfg.routeSource === 'dedicated'
                  ? '独立提炼模型'
                  : cfg.routeSource === 'chat-model'
                    ? '复用对话模型'
                    : '会话回落';
                return (
                  <>
                    提炼模型：<code className="inline-code mono">{routeText}</code>（{sourceText}）·{' '}
                    {cfg.enabled
                      ? (cfg.autoExtractEvery > 0 ? '每 ' + cfg.autoExtractEvery + ' 轮自动提炼' : '自动提炼已关闭')
                      : '长期记忆已停用'}
                    {' · '}召回 Top {cfg.recallTopK} / {cfg.recallChars} 字符。
                  </>
                );
              })() : '可单独为记忆提炼指定模型（留空跟随对话模型），并在配置档调整自动提炼轮次与召回预算。'}
            </span>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => navigate('/profiles?group=data&section=memory')}
              >
                提炼模型 / 记忆设置 →
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => navigate('/models?tab=llm')}
              >
                对话模型 →
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => navigate('/profiles?editor=preview')}
              >
                提示词预览 →
              </button>
            </div>
          </div>

          <CollectHealthPanel
            botId={botId}
            refreshKey={healthKey}
            onExtracted={reloadMemoryViews}
            onStatesChange={setCollectStates}
          />

          <MemoryMaintenancePanel
            botId={botId}
            refreshKey={healthKey}
            onMutated={reloadMemoryViews}
            onWarning={setMaintenanceWarning}
          />

        </div>
      </details>

      <section className="panel memory-records">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">记忆库</h2>
            <p className="panel-desc">{filter ? '匹配 ' + rows.length + ' 条 · ' : ''}共 {memories.data?.length ?? 0} 条，最近更新在前。</p>
          </div>
          <div className="panel-tools">
            <label className="cell-inline" style={{ fontSize: 'var(--text-support)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(event) => setIncludeArchived(event.target.checked)}
              />
              <span>显示已归档</span>
            </label>
            <label className="toolbar-search">
              <span className="search-icon" aria-hidden="true">⌕</span>
              <input
                className="input search-input"
                id="memory-filter"
                aria-label="过滤记忆库"
                data-search-input
                placeholder="按内容 / 类型 / 来源过滤"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
            <button type="button" className="btn btn-sm btn-ghost" onClick={memories.reload}>刷新</button>
          </div>
        </header>
        <div className="panel-body flush">
          {memories.error && !memories.error.unimplemented && !memories.data ? (
            <div className="panel-pad"><ErrorNote error={memories.error} onRetry={memories.reload} /></div>
          ) : (
            <DataTable
              columns={columns}
              rows={rows}
              rowKey={(memory) => memory.id}
              loading={memories.loading}
              skeletonRows={5}
              empty={(
                <EmptyState
                  title={filter ? '没有匹配的记忆' : '记忆库还是空的'}
                  description={filter ? '换个关键词试试。' : '机器人对话中提炼的记忆会出现在这里，也可以手动新增。'}
                  action={filter
                    ? <button type="button" className="btn btn-sm" onClick={() => setFilter('')}>清空过滤</button>
                    : <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>新增记忆</button>}
                />
              )}
            />
          )}
        </div>
      </section>

      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">检索验证</h2>
            <p className="panel-desc">查看模型召回时能找到哪些记忆。短关键词会改用文本匹配。</p>
          </div>
        </header>
        <div className="panel-body">
          <form className="search-row" onSubmit={(event) => void search(event)}>
            <input
              className="input search-input-lg"
              value={query}
              placeholder="输入关键词检索记忆，回车执行"
              onChange={(event) => setQuery(event.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={searching}>{searching ? '检索中…' : '检索'}</button>
            {hits !== null || searchError ? (
              <button type="button" className="btn btn-ghost" onClick={() => { setHits(null); setSearchError(null); setQuery(''); }}>清空</button>
            ) : null}
          </form>

          {searchError ? (
            <ErrorNote error={searchError} />
          ) : hits !== null ? (
            hits.length === 0 ? (
              <EmptyState compact title="没有匹配的记忆" description="换用至少 3 个字的查询，或先新增一条记忆。" />
            ) : (
              <ul className="hit-list">
                {hits.map((hit, index) => (
                  <li className="hit" key={hit.id ?? index}>
                    <div className="hit-head">
                      <span className="hit-title">{kindLabel(hit.kind)}记忆</span>
                      {hit.peer ? <span className="mono cell-sub">{hit.peer}</span> : null}
                      {hit.mode ? (
                        <Badge tone={searchModeTone(hit.mode)} mono>{searchModeLabel(hit.mode)}</Badge>
                      ) : null}
                    </div>
                    <p className="hit-text">{hit.snippet || hit.text}</p>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </div>
      </section>

      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">近期情景（L1）</h2>
            <p className="panel-desc">自动提炼生成的会话近期摘要（默认保留 14 天），每轮优先作为【近期背景】注入。</p>
          </div>
          <div className="panel-tools">
            <span className="panel-count">{episodes.loading ? '读取中…' : (episodes.data?.length ?? 0) + ' 条'}</span>
            <button type="button" className="btn btn-sm btn-ghost" disabled={episodes.loading} onClick={episodes.reload}>刷新</button>
          </div>
        </header>
        <div className="panel-body flush">
          <DataTable<MemoryEpisode>
            columns={[
              {
                key: 'summary',
                title: '情景摘要',
                render: (ep) => (
                  <div className="cell-stack">
                    <span className="memory-text">{ep.summary}</span>
                    {ep.topics.length > 0 ? (
                      <span className="sub-tags">
                        {ep.topics.map((t) => <span key={t} className="tag mono">{t}</span>)}
                      </span>
                    ) : null}
                  </div>
                ),
              },
              {
                key: 'peer',
                title: '来源会话',
                width: '190px',
                render: (ep) => <span className="mono cell-sub ellipsis" title={ep.peer}>{ep.peer}</span>,
              },
              {
                key: 'createdAt',
                title: '生成时间',
                width: '132px',
                render: (ep) => <span className="mono cell-sub">{fmtTimeSmart(ep.createdAt)}</span>,
              },
            ]}
            rows={episodes.data ?? []}
            rowKey={(ep) => ep.id}
            loading={episodes.loading}
            skeletonRows={2}
            empty={(
              <EmptyState
                compact
                title="暂无近期情景"
                description="开启自动提炼或点右上角「立即提炼」后，每段对话会在这里生成一条情景摘要。"
                endpoint="GET /api/memories/episodes"
              />
            )}
          />
        </div>
      </section>

      <Drawer
        targetBot={{ id: botId, name: bot?.name }}
        open={extractOpen}
        title="立即提炼"
        subtitle="直接从本地 SQLite 消息库补跑失败/待处理会话，无需手动粘贴文本；也支持粘贴自定义对话测试。"
        onClose={() => { if (!extracting) setExtractOpen(false); }}
        footer={(
          <>
            <button type="button" className="btn btn-ghost" disabled={extracting} onClick={() => setExtractOpen(false)}>关闭</button>
            <button type="button" className="btn btn-primary" disabled={extracting} onClick={() => void submitExtract()}>
              {extracting
                ? (extractProgress ? '执行中…' : '提炼中…')
                : extractMode === 'db' && extractTarget === '__failed__'
                  ? '重试全部失败会话'
                  : '开始提炼'}
            </button>
          </>
        )}
      >
        <div className="form-stack">
          <div className="segmented" role="tablist" aria-label="提炼来源">
            <button
              type="button"
              role="tab"
              aria-selected={extractMode === 'db'}
              className={'seg-btn' + (extractMode === 'db' ? ' active' : '')}
              disabled={extracting}
              onClick={() => setExtractMode('db')}
            >
              从历史消息库提炼
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={extractMode === 'manual'}
              className={'seg-btn' + (extractMode === 'manual' ? ' active' : '')}
              disabled={extracting}
              onClick={() => setExtractMode('manual')}
            >
              粘贴自定义文本
            </button>
          </div>

          {extractMode === 'db' ? (
            <>
              <Field
                label="目标会话"
                htmlFor="extract-target"
                wide
                help="失败的提炼不会推进水位线，直接选中会话即可自动读取水位线后的全部未提炼消息。"
              >
                <select
                  id="extract-target"
                  className="input mono"
                  value={extractTarget}
                  disabled={extracting}
                  onChange={(event) => selectExtractTarget(event.target.value)}
                >
                  {failedStates.length > 0 ? (
                    <option value="__failed__">
                      ★ 全部连续失败会话（{failedStates.length} 个）
                    </option>
                  ) : null}
                  {sortedCollectStates.length === 0 ? (
                    <option value="">（当前机器人暂无历史会话，可切到「粘贴自定义文本」）</option>
                  ) : (
                    sortedCollectStates.map((item) => {
                      const tag = item.failureCount > 0
                        ? '[失败 ' + item.failureCount + ' 次 · 待提炼 ' + item.pendingMessages + ' 条] '
                        : item.pendingMessages > 0
                          ? '[待提炼 ' + item.pendingMessages + ' 条] '
                          : item.totalMessages > 0
                            ? '[已追平 · 历史 ' + item.totalMessages + ' 条] '
                            : '[无历史消息] ';
                      return (
                        <option key={item.peer} value={item.peer}>
                          {tag + item.peer}
                        </option>
                      );
                    })
                  )}
                </select>
              </Field>

              {extractTarget === '__failed__' && failedStates.length > 0 ? (
                <div className="note note-pending">
                  <span className="note-title">将按顺序重提 {failedStates.length} 个连续失败会话</span>
                  <span className="note-text">
                    {failedStates.map((s) => s.peer + '（失败 ' + s.failureCount + ' 次 / 待提炼 ' + s.pendingMessages + ' 条）').join('；')}
                  </span>
                </div>
              ) : selectedCollectState ? (
                <div className={'note ' + (selectedCollectState.failureCount > 0 ? 'note-error' : 'note-pending')}>
                  <span className="note-title">
                    {selectedCollectState.failureCount > 0
                      ? '连续失败 ' + selectedCollectState.failureCount + ' 次'
                      : selectedCollectState.pendingMessages > 0
                        ? '待提炼 ' + selectedCollectState.pendingMessages + ' 条新消息'
                        : '水位线已追平'}
                  </span>
                  <span className="note-text">
                    {selectedCollectState.lastReason ? '最近原因：' + selectedCollectState.lastReason + ' · ' : ''}
                    水位线 #{selectedCollectState.lastCollectedMsgId || 0} · 历史消息共 {selectedCollectState.totalMessages} 条。
                    {selectedCollectState.pendingMessages === 0 && selectedCollectState.totalMessages > 0
                      ? ' 当前无增量新消息，已自动勾选下方「忽略水位线重提近期对话」。'
                      : ''}
                  </span>
                </div>
              ) : null}

              <div className="form-row">
                <Field
                  label="重提策略"
                  help="默认按水位线增量补跑；若之前解析为空（parse-empty）或想重新验证近期对话，可勾选忽略水位线。"
                >
                  <label className="cell-inline" style={{ fontSize: 'var(--text-support)', cursor: 'pointer', paddingTop: '6px' }}>
                    <input
                      type="checkbox"
                      checked={extractForceRecent}
                      disabled={extracting}
                      onChange={(event) => setExtractForceRecent(event.target.checked)}
                    />
                    <span>忽略水位线，强制重提最近对话</span>
                  </label>
                </Field>
                {extractForceRecent ? (
                  <Field label="最近消息条数" htmlFor="extract-recent-limit">
                    <select
                      id="extract-recent-limit"
                      className="input"
                      value={extractRecentLimit}
                      disabled={extracting}
                      onChange={(event) => setExtractRecentLimit(Number(event.target.value) || 40)}
                    >
                      <option value={20}>最近 20 条</option>
                      <option value={40}>最近 40 条（推荐）</option>
                      <option value={80}>最近 80 条</option>
                    </select>
                  </Field>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <Field
                label="来源会话 peer"
                htmlFor="extract-peer"
                help="留空时使用 console；真实群/私聊填 group:xxx 或 c2c:xxx（带 qq: 前缀也会自动兼容）。"
              >
                <input
                  id="extract-peer"
                  className="input mono"
                  value={extractPeer}
                  placeholder="（留空 = console）group:123456"
                  onChange={(event) => setExtractPeer(event.target.value)}
                />
              </Field>
              <Field
                label="对话转录 transcript"
                htmlFor="extract-transcript"
                wide
                help="粘贴一段群聊/私聊记录（最多保留末尾 6000 字符）；当目标会话存在未提炼消息时优先按数据库增量提炼。"
              >
                <textarea
                  id="extract-transcript"
                  className="input textarea"
                  rows={10}
                  value={extractTranscript}
                  placeholder={'A: 周五晚上一起去吃火锅吗？\nB: 好啊，八点老地方。\nA: 记得带伞。'}
                  onChange={(event) => setExtractTranscript(event.target.value)}
                />
              </Field>
            </>
          )}

          {extractProgress ? (
            <div className="note note-pending">
              <span className="note-title">{extractProgress}</span>
            </div>
          ) : null}
          {extractNotice ? (
            <div className={'note ' + (extractNotice.startsWith('未提炼') ? 'note-pending' : 'note-ok')}>
              <span className="note-title">{extractNotice}</span>
            </div>
          ) : null}
          {extractError ? <ActionError error={extractError} /> : null}
        </div>
      </Drawer>

      <Drawer
        targetBot={{ id: botId, name: bot?.name }}
        open={createOpen}
        title="新增记忆"
        subtitle="写入会做近似去重：与已有记忆高度相似时只刷新并合并标签。"
        onClose={() => { if (!creating) closeEditor(); }}
        footer={(
          <>
            <button type="button" className="btn btn-ghost" disabled={creating} onClick={closeEditor}>取消</button>
            <button type="button" className="btn btn-primary" disabled={creating} onClick={() => void submitCreate()}>
              {creating ? '保存中…' : '保存'}
            </button>
          </>
        )}
      >
        <div className="form-stack">
          <Field label="记忆内容" htmlFor="memory-text" required wide help="一句话事实/偏好/事件，例如：群主喜欢用表情包回复。">
            <textarea
              id="memory-text"
              className="input textarea"
              rows={4}
              value={form.text}
              onChange={(event) => setForm({ ...form, text: event.target.value })}
            />
          </Field>
          <div className="form-row">
            <Field label="类型" htmlFor="memory-kind">
              <select
                id="memory-kind"
                className="input"
                value={form.kind}
                onChange={(event) => setForm({ ...form, kind: event.target.value })}
              >
                {Object.entries(KIND_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="来源会话 peer" htmlFor="memory-peer" help="可留空；一般形如 qq:group:123456。">
              <input
                id="memory-peer"
                className="input mono"
                value={form.peer}
                placeholder="qq:group:123456"
                onChange={(event) => setForm({ ...form, peer: event.target.value })}
              />
            </Field>
          </div>
          <div className="form-row">
            <Field label="标签 tags" htmlFor="memory-tags" help="逗号分隔，可留空。">
              <input
                id="memory-tags"
                className="input mono"
                value={form.tags}
                placeholder="偏好, 群聊"
                onChange={(event) => setForm({ ...form, tags: event.target.value })}
              />
            </Field>
            <Field label="来源 source" htmlFor="memory-source" help="可留空；例如 auto-extract / manual。">
              <input
                id="memory-source"
                className="input mono"
                value={form.source}
                placeholder="manual"
                onChange={(event) => setForm({ ...form, source: event.target.value })}
              />
            </Field>
          </div>
          {createError ? <p className="field-error" role="alert">{createError}</p> : null}
        </div>
      </Drawer>

      <Drawer
        targetBot={{ id: botId, name: bot?.name }}
        open={editTarget !== null}
        title={'编辑记忆 #' + (editTarget?.id ?? '')}
        subtitle="模型写错的记忆可以就地修正措辞/类型/标签；id、来源会话与创建时间保留。"
        onClose={() => { if (!savingEdit) closeEditDrawer(); }}
        footer={(
          <>
            <button type="button" className="btn btn-ghost" disabled={savingEdit} onClick={closeEditDrawer}>取消</button>
            <button type="button" className="btn btn-primary" disabled={savingEdit} onClick={() => void submitEdit()}>
              {savingEdit ? '保存中…' : '保存修改'}
            </button>
          </>
        )}
      >
        <div className="form-stack">
          <Field label="记忆内容" htmlFor="memory-edit-text" required wide help="改成稳定、准确的一句话；技术故障类临时状态不应写成长期记忆。">
            <textarea
              id="memory-edit-text"
              className="input textarea"
              rows={4}
              value={editForm.text}
              onChange={(event) => setEditForm({ ...editForm, text: event.target.value })}
            />
          </Field>
          <div className="form-row">
            <Field label="类型" htmlFor="memory-edit-kind">
              <select
                id="memory-edit-kind"
                className="input"
                value={editForm.kind}
                onChange={(event) => setEditForm({ ...editForm, kind: event.target.value })}
              >
                {Object.entries(KIND_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="标签 tags" htmlFor="memory-edit-tags" help="逗号分隔，可留空。">
              <input
                id="memory-edit-tags"
                className="input mono"
                value={editForm.tags}
                placeholder="偏好, 群聊"
                onChange={(event) => setEditForm({ ...editForm, tags: event.target.value })}
              />
            </Field>
          </div>
          {editError ? <p className="field-error" role="alert">{editError}</p> : null}
        </div>
      </Drawer>

      <Drawer
        targetBot={{ id: botId, name: bot?.name }}
        open={promptOpen}
        title="记忆提炼提示词与模型路由"
        subtitle="只读展示实际发给旁路 LLM 的系统提示词、任务模板与当前生效路由；可在配置档单独指定提炼模型。"
        onClose={() => setPromptOpen(false)}
        footer={(
          <>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => { setPromptOpen(false); navigate('/profiles?group=data&section=memory'); }}
            >
              去配置提炼模型 →
            </button>
            {collectPrompt.data ? (
              <CopyButton
                text={'[System]\n' + collectPrompt.data.systemPrompt + '\n\n[User Template]\n' + collectPrompt.data.userPromptTemplate}
                label="复制完整提示词"
              />
            ) : null}
          </>
        )}
      >
        {collectPrompt.loading && !collectPrompt.data ? (
          <p className="muted">正在读取提炼提示词…</p>
        ) : collectPrompt.error ? (
          <ErrorNote error={collectPrompt.error} onRetry={collectPrompt.reload} />
        ) : collectPrompt.data ? (
          <div className="sys-stack">
            <dl className="kv">
              <div className="kv-row">
                <dt>当前提炼路由</dt>
                <dd className="mono">
                  {collectPrompt.data.collectConfig.effectiveRoute
                    ? collectPrompt.data.collectConfig.effectiveRoute.provider + '/' + collectPrompt.data.collectConfig.effectiveRoute.model
                    : '跟随实时对话会话'}
                  {' '}
                  <Badge tone={collectPrompt.data.collectConfig.routeSource === 'dedicated' ? 'ok' : 'info'}>
                    {collectPrompt.data.collectConfig.routeSource === 'dedicated'
                      ? '独立提炼模型'
                      : collectPrompt.data.collectConfig.routeSource === 'chat-model'
                        ? '复用对话模型'
                        : '会话回落'}
                  </Badge>
                </dd>
              </div>
              <div className="kv-row">
                <dt>输入与预算限制</dt>
                <dd className="mono">
                  窗口最多 {collectPrompt.data.limits.transcriptDbMessages} 条 / {collectPrompt.data.limits.transcriptMaxChars} 字符 ·
                  单次最多 {collectPrompt.data.limits.maxFacts} 条事实 ·
                  输出预算 {collectPrompt.data.limits.maxTokens}→{collectPrompt.data.limits.maxHardTokens} tokens
                </dd>
              </div>
            </dl>
            <div className="form-stack">
              <div className="preview-full-head">
                <h3 className="subsection-title">System Prompt（系统指令）</h3>
                <CopyButton text={collectPrompt.data.systemPrompt} label="复制 System" />
              </div>
              <pre className="prompt-section-text mono">{collectPrompt.data.systemPrompt}</pre>
            </div>
            <div className="form-stack">
              <div className="preview-full-head">
                <h3 className="subsection-title">User Prompt 模板（含已有记忆对比与 JSON 输出契约）</h3>
                <CopyButton text={collectPrompt.data.userPromptTemplate} label="复制模板" />
              </div>
              <pre className="prompt-section-text mono">{collectPrompt.data.userPromptTemplate}</pre>
            </div>
          </div>
        ) : null}
      </Drawer>

      <ConfirmDialog
        open={consolidatePreview !== null}
        title="确认整理存量记忆"
        message={(
          <div className="stack">
            <span>
              扫描 {consolidatePreview?.result.scanned ?? 0} 条活跃记忆，发现 <strong>{consolidatePreview?.result.clusterCount ?? 0}</strong> 组同会话高相似度重复簇，
              将严格按下方预览列表软归档 <strong>{consolidatePreview?.result.archivedCount ?? 0}</strong> 条冗余记忆并合并标签（归档项可随时恢复）：
            </span>
            <ul className="hit-list" style={{ maxHeight: '220px', overflowY: 'auto', margin: 0 }}>
              {(consolidatePreview?.result.clusters ?? []).slice(0, 12).map((cluster) => (
                <li key={cluster.keepId} className="hit">
                  <div className="hit-head">
                    <span className="hit-title">保留 #{cluster.keepId}</span>
                    {cluster.peer ? <span className="mono cell-sub">{cluster.peer}</span> : null}
                  </div>
                  <p className="hit-text">{truncate(cluster.keepText, 90)}</p>
                  {cluster.duplicates.map((dup) => (
                    <p key={dup.id} className="cell-sub" style={{ margin: '2px 0 0' }}>
                      归档 #{dup.id}（相似度 {(dup.similarity * 100).toFixed(0)}%）：{truncate(dup.text, 80)}
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          </div>
        )}
        confirmLabel="确认整理"
        busy={consolidating}
        onCancel={() => { if (!consolidating) setConsolidatePreview(null); }}
        onConfirm={() => void applyConsolidate()}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除记忆"
        message={<span>删除记忆 <strong>#{deleteTarget?.id}</strong>？<br />{truncate(deleteTarget?.text, 120)}</span>}
        confirmLabel="删除"
        busy={deleting}
        onCancel={() => { if (!deleting) setDeleteTarget(null); }}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
