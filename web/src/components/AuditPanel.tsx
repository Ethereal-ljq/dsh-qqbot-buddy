/**
 * components/AuditPanel —— 变更审计面板（嵌入「日志与诊断 → 变更审计」）。
 *
 * 能力：
 *  - 联动顶栏机器人选择器（按 bot 过滤，或查看全量）
 *  - 按操作大类（安全与访问 / 系统与运维 / 机器人与配置 / 数据变更）与关键词筛选
 *  - 解析结构化 detail JSON（{target, summary, changes:[{field, before, after}]}）：
 *    表格中展示精炼摘要与变更条数；详情抽屉里以「变更前 / 变更后」双栏 Diff 卡片展示，兼容旧纯文本记录
 *  - 闭环保留策略展示、手动清理过期记录与当前视图 JSON 导出
 */
import { useMemo, useState } from 'react';

import { api, toApiError } from '../api/client';
import type { AuditChangeItem, AuditEntry, StructuredAuditDetail } from '../api/types';
import { ConfirmDialog } from './ConfirmDialog';
import { CopyButton } from './CopyButton';
import { DataTable, type Column } from './DataTable';
import { Drawer } from './Drawer';
import { EmptyState } from './EmptyState';
import { ErrorNote } from './ErrorNote';
import { Badge, type Tone } from './Status';
import { Tabs } from './Tabs';
import { fmtDateTime, prettyJson, truncate } from '../lib/format';
import { navigate } from '../router';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

type AuditCategory = 'all' | 'security' | 'system' | 'config' | 'data';

const KIND_LABELS: Record<string, string> = {
  'auth.login': '控制台登录',
  'auth.logout': '控制台退出',
  'console.token.read': '查看控制台 Token',
  'console.token.rotate': '重置控制台 Token',
  'console.sessions.revoke': '吊销全部会话',
  'access.allow': '加入访问白名单',
  'access.mode': '调整访问控制策略',
  'access.open': '开启公开访问',
  'system.settings.patch': '修改系统设置',
  'system.settings.reset': '恢复系统设置',
  'system.defaults.patch': '修改新建默认模板',
  'system.defaults.reset': '重置新建默认模板',
  'system.defaults.apply': '应用默认模板',
  'system.defaults.fromProfile': '从配置档复制默认模板',
  'system.backup': '备份数据库',
  'system.vacuum': '整理数据库',
  'system.export': '导出配置快照',
  'system.import': '导入配置快照',
  'system.dataDir.migrate': '迁移数据目录',
  'web.grouping.sync': '同步 Web 会话分组',
  'web.grouping.reset': '重置 Web 会话分组',
  'bot.create': '创建机器人',
  'bot.update': '更新机器人',
  'bot.delete': '删除机器人',
  'profile.create': '创建配置档',
  'profile.update': '更新配置档',
  'profile.activate': '切换默认配置档',
  'profile.delete': '删除配置档',
  'binding.upsert': '更新作用域绑定',
  'binding.update': '修改作用域绑定',
  'binding.delete': '删除作用域绑定',
  'settings.patch': '修改设置',
  'tools.policy': '更新工具策略',
  'skills.policy': '更新技能策略',
  'tools.cleanup': '清理无效工具项',
  'embedding.test': '测试 Embedding 接口',
  'tts.provider.create': '新增语音供应商',
  'tts.provider.update': '更新语音供应商',
  'tts.provider.delete': '删除语音供应商',
  'memory.save': '新增记忆',
  'memory.update': '修改记忆',
  'memory.restore': '恢复已归档记忆',
  'memory.remove': '删除记忆',
  'memory.consolidate': '存量记忆整理',
  'memory.sleep_cleanup': '睡眠整理',
  'memory.backfill': '向量回填',
  'persona.create': '创建人格卡',
  'persona.update': '修改人格卡',
  'persona.remove': '删除人格卡',
  'persona.activate': '切换人格卡',
  'member.upsert': '新增/更新群友',
  'member.update': '修改群友画像',
  'member.remove': '删除群友画像',
};

function categoryOf(kind: string): Exclude<AuditCategory, 'all'> {
  if (/^(auth|console|access)\./.test(kind)) return 'security';
  if (/^(system|web\.grouping)\./.test(kind)) return 'system';
  if (/^(persona|member|memory|kb|sticker)\./.test(kind)) return 'data';
  return 'config';
}

function toneOf(kind: string): Tone {
  if (/delete|remove|open|revoke|rotate/.test(kind)) return 'danger';
  if (/^(auth|console|access)\./.test(kind)) return 'warn';
  if (/^(system|web\.grouping)\./.test(kind)) return 'info';
  return 'idle';
}

function parseStructuredDetail(detail?: string | null): StructuredAuditDetail | null {
  const trimmed = String(detail ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.summary === 'string' || Array.isArray(obj.changes) || typeof obj.target === 'string') {
      return obj as StructuredAuditDetail;
    }
    return null;
  } catch {
    return null;
  }
}

function formatDetailRaw(detail?: string | null): string {
  const trimmed = String(detail ?? '').trim();
  if (!trimmed) return '（无详情）';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return prettyJson(JSON.parse(trimmed)); } catch { return trimmed; }
  }
  return trimmed;
}

function formatDiffVal(value: unknown): string {
  if (value === null || value === undefined || value === '') return '（空）';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' || typeof value === 'string') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function AuditDiffBlock({ changes, truncated, totalChanges }: {
  changes: AuditChangeItem[];
  truncated?: boolean;
  totalChanges?: number;
}) {
  if (changes.length === 0) return null;
  return (
    <div className="audit-diff-wrap">
      <div className="audit-diff-head">
        <span>变更明细（变更前 → 变更后）</span>
        <span className="mono muted">
          {truncated && totalChanges ? changes.length + ' / ' + totalChanges + ' 项（已截断）' : changes.length + ' 项'}
        </span>
      </div>
      <div className="audit-diff-list">
        {changes.map((item, idx) => (
          <div className="audit-diff-row" key={item.field + '#' + idx}>
            <span className="audit-diff-field mono">{item.field}</span>
            <div className="audit-diff-vals">
              <div className="audit-diff-box audit-diff-before mono">
                <span className="audit-diff-tag">变更前</span>
                {formatDiffVal(item.before)}
              </div>
              <div className="audit-diff-box audit-diff-after mono">
                <span className="audit-diff-tag">变更后</span>
                {formatDiffVal(item.after)}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function AuditPanel({ retainDays }: { retainDays?: number }) {
  const { botId, bots, notify } = useApp();
  const [limit, setLimit] = useState(200);
  const [category, setCategory] = useState<AuditCategory>('all');
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<AuditEntry | null>(null);
  const [cleanOpen, setCleanOpen] = useState(false);
  const [cleaning, setCleaning] = useState(false);

  const audit = useApi((signal) => api.listAudit(limit, signal, botId || undefined), [limit, botId]);
  const botNameById = useMemo(() => new Map(bots.map((item) => [item.id, item.name])), [bots]);

  const counts = useMemo(() => {
    const all = audit.data ?? [];
    const map: Record<AuditCategory, number> = { all: all.length, security: 0, system: 0, config: 0, data: 0 };
    for (const entry of all) {
      map[categoryOf(entry.kind)] += 1;
    }
    return map;
  }, [audit.data]);

  const rows = useMemo(() => {
    const items = audit.data ?? [];
    const keyword = filter.trim().toLowerCase();
    return items.filter((entry) => {
      if (category !== 'all' && categoryOf(entry.kind) !== category) return false;
      if (keyword === '') return true;
      const label = KIND_LABELS[entry.kind] || '';
      const botName = entry.botId ? (botNameById.get(entry.botId) || '') : '';
      return [entry.kind, label, entry.botId || '', botName, entry.detail || '', String(entry.id)]
        .some((field) => field.toLowerCase().includes(keyword));
    });
  }, [audit.data, category, filter, botNameById]);

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'qqbot-audit-' + Date.now() + '.json';
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify('ok', '已导出 ' + rows.length + ' 条审计记录');
  };

  const cleanAudit = async () => {
    setCleaning(true);
    try {
      const result = await api.action('system-clean-audit', {});
      notify('ok', '已清理 ' + (result.removed ?? 0) + ' 条过期审计记录');
      audit.reload();
    } catch (err) {
      notify('error', '清理审计失败', toApiError(err).message);
    } finally {
      setCleaning(false);
    }
  };

  const categoryTabs = [
    { id: 'all', label: '全部', count: counts.all },
    { id: 'security', label: '安全与访问', count: counts.security },
    { id: 'system', label: '系统与运维', count: counts.system },
    { id: 'config', label: '机器人与配置', count: counts.config },
    { id: 'data', label: '数据变更', count: counts.data },
  ];

  const columns: Array<Column<AuditEntry>> = [
    {
      key: 'at',
      title: '时间',
      width: '170px',
      render: (entry) => <span className="mono cell-sub">{fmtDateTime(entry.at)}</span>,
    },
    {
      key: 'kind',
      title: '操作类型',
      width: '200px',
      render: (entry) => (
        <div className="cell-stack">
          <span className="cell-inline">
            <Badge tone={toneOf(entry.kind)}>{KIND_LABELS[entry.kind] || entry.kind}</Badge>
          </span>
          {KIND_LABELS[entry.kind] ? <span className="mono cell-sub">{entry.kind}</span> : null}
        </div>
      ),
    },
    {
      key: 'botId',
      title: '机器人',
      width: '148px',
      render: (entry) => (
        <span className={entry.botId ? 'cell-sub' : 'muted'}>
          {entry.botId ? (botNameById.get(entry.botId) || entry.botId) : '整机全局'}
        </span>
      ),
    },
    {
      key: 'detail',
      title: '变更摘要（点击行查看 Diff 全文）',
      render: (entry) => {
        const parsed = parseStructuredDetail(entry.detail);
        if (parsed) {
          const changes = Array.isArray(parsed.changes) ? parsed.changes : [];
          const fieldsPreview = changes.slice(0, 3).map((c) => c.field).join(', ');
          return (
            <div className="cell-stack">
              <span className="cell-inline">
                <span className="cell-sub">{truncate(parsed.summary || parsed.target || '—', 90)}</span>
                {changes.length > 0 ? <Badge tone="info" mono>{changes.length} 项 Diff</Badge> : null}
              </span>
              {fieldsPreview ? (
                <span className="mono cell-sub" title={fieldsPreview}>
                  {truncate(fieldsPreview + (changes.length > 3 ? ' …' : ''), 96)}
                </span>
              ) : null}
            </div>
          );
        }
        return (
          <span className="mono cell-sub detail-cell" title={entry.detail || ''}>
            {truncate(entry.detail || '—', 120)}
          </span>
        );
      },
    },
  ];

  const selectedParsed = selected ? parseStructuredDetail(selected.detail) : null;
  const selectedChanges = selectedParsed && Array.isArray(selectedParsed.changes) ? selectedParsed.changes : [];

  return (
    <div className="sys-stack">
      <div className="sys-tabs">
        <Tabs items={categoryTabs} value={category} onChange={(id) => setCategory(id as AuditCategory)} />
      </div>

      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">变更审计记录</h2>
            <p className="panel-desc">
              持久化写入 SQLite audit 表（当前显示 {rows.length} / {audit.data?.length ?? 0} 条
              {retainDays !== undefined ? ' · 保留 ' + retainDays + ' 天' : ''}）；敏感字段已自动脱敏。
            </p>
          </div>
          <div className="panel-tools">
            <select
              className="input select-compact"
              value={limit}
              onChange={(event) => setLimit(Number(event.target.value) || 200)}
              aria-label="审计加载条数"
            >
              <option value={100}>最近 100</option>
              <option value={200}>最近 200</option>
              <option value={500}>最近 500</option>
            </select>
            <label className="toolbar-search">
              <span className="search-icon" aria-hidden="true">⌕</span>
              <input
                className="input search-input"
                data-search-input
                placeholder="按操作类型 / 机器人 / 变更字段过滤"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
            <button type="button" className="btn btn-sm btn-ghost" disabled={rows.length === 0} onClick={exportJson}>导出 JSON</button>
            <button type="button" className="btn btn-sm btn-ghost" disabled={cleaning} onClick={() => setCleanOpen(true)}>清理过期…</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => navigate('/system?tab=data')}>保留期</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={audit.reload}>刷新</button>
          </div>
        </header>
        <div className="panel-body flush">
          {audit.error && !audit.error.unimplemented && !audit.data ? (
            <div className="panel-pad"><ErrorNote error={audit.error} onRetry={audit.reload} /></div>
          ) : audit.error?.unimplemented ? (
            <div className="panel-pad">
              <EmptyState tone="pending" title="审计接口尚未装配" description="控制台装配后 /api/audit 返回最近记录。" endpoint="GET /api/audit?limit=…" />
            </div>
          ) : (
            <DataTable
              columns={columns}
              rows={rows}
              rowKey={(entry) => entry.id}
              onRowClick={(entry) => setSelected(entry)}
              loading={audit.loading}
              skeletonRows={6}
              empty={(
                <EmptyState
                  title={(filter || category !== 'all') ? '没有匹配的审计记录' : '暂无审计事件'}
                  description={(filter || category !== 'all') ? '尝试切换分类或清空搜索关键词。' : '控制台启动后的登录与变更操作会记录在这里。'}
                  action={(filter || category !== 'all') ? (
                    <button type="button" className="btn btn-sm" onClick={() => { setFilter(''); setCategory('all'); }}>重置筛选</button>
                  ) : undefined}
                />
              )}
            />
          )}
        </div>
      </section>

      <Drawer
        open={selected !== null}
        title={selected ? (KIND_LABELS[selected.kind] || selected.kind) : '审计详情'}
        subtitle={selected ? fmtDateTime(selected.at) : undefined}
        onClose={() => setSelected(null)}
        footer={selected ? (
          <CopyButton text={formatDetailRaw(selected.detail)} label="复制详情 JSON" />
        ) : undefined}
      >
        {selected ? (
          <div className="sys-stack">
            <dl className="kv">
              <div className="kv-row"><dt>记录 ID</dt><dd className="mono">#{selected.id}</dd></div>
              <div className="kv-row"><dt>时间</dt><dd className="mono">{fmtDateTime(selected.at)}</dd></div>
              <div className="kv-row"><dt>操作类型</dt><dd><Badge tone={toneOf(selected.kind)} mono>{selected.kind}</Badge></dd></div>
              <div className="kv-row">
                <dt>作用对象</dt>
                <dd>{selected.botId ? (botNameById.get(selected.botId) || selected.botId) : '整机全局'}</dd>
              </div>
              {selectedParsed?.target ? (
                <div className="kv-row"><dt>目标标识</dt><dd className="mono">{selectedParsed.target}</dd></div>
              ) : null}
              {selectedParsed?.summary ? (
                <div className="kv-row"><dt>变更摘要</dt><dd>{selectedParsed.summary}</dd></div>
              ) : null}
            </dl>

            {selectedChanges.length > 0 ? (
              <AuditDiffBlock
                changes={selectedChanges}
                truncated={selectedParsed?.truncated}
                totalChanges={selectedParsed?.totalChanges}
              />
            ) : null}

            <details className="event-diagnostic" open={selectedChanges.length === 0}>
              <summary className="muted">原始详情载荷</summary>
              <pre className="event-diagnostic-json mono">{formatDetailRaw(selected.detail)}</pre>
            </details>
          </div>
        ) : null}
      </Drawer>

      <ConfirmDialog
        open={cleanOpen}
        title="立即清理过期审计？"
        message={'将删除超过当前保留期（' + (retainDays ?? 90) + ' 天）的审计记录；删除后不可恢复。'}
        tone="primary"
        busy={cleaning}
        onCancel={() => setCleanOpen(false)}
        onConfirm={() => {
          setCleanOpen(false);
          void cleanAudit();
        }}
      />
    </div>
  );
}
