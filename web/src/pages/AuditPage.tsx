/**
 * pages/AuditPage —— 系统 → 审计日志：持久化安全与变更留痕中心。
 *
 * 能力：
 *  - 联动顶栏机器人选择器（按 bot 过滤，或查看全量）
 *  - 按操作大类（安全与访问 / 系统与运维 / 机器人与配置 / 数据变更）与关键词筛选
 *  - 点击行展开右侧详情抽屉，完整展示格式化后的 detail
 *  - 闭环保留策略展示、手动清理过期记录与当前视图 JSON 导出
 */
import { useMemo, useState } from 'react';

import { api, toApiError } from '../api/client';
import type { AuditEntry } from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { DataTable, type Column } from '../components/DataTable';
import { Drawer } from '../components/Drawer';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { PageHeader } from '../components/PageHeader';
import { Badge, type Tone } from '../components/Status';
import { Tabs } from '../components/Tabs';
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

function formatDetail(detail?: string | null): string {
  const trimmed = String(detail ?? '').trim();
  if (!trimmed) return '（无详情）';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return prettyJson(JSON.parse(trimmed)); } catch { return trimmed; }
  }
  return trimmed;
}

export function AuditPage() {
  const { botId, bots, notify } = useApp();
  const [limit, setLimit] = useState(200);
  const [category, setCategory] = useState<AuditCategory>('all');
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<AuditEntry | null>(null);
  const [cleanOpen, setCleanOpen] = useState(false);
  const [cleaning, setCleaning] = useState(false);

  const audit = useApi((signal) => api.listAudit(limit, signal, botId || undefined), [limit, botId]);
  const sysInfo = useApi((signal) => api.systemInfo(signal), []);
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

  const retainDays = sysInfo.data?.deploy.auditRetainDays;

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
      width: '176px',
      render: (entry) => <span className="mono cell-sub">{fmtDateTime(entry.at)}</span>,
    },
    {
      key: 'kind',
      title: '操作类型',
      width: '210px',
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
      width: '160px',
      render: (entry) => (
        <span className={entry.botId ? 'cell-sub' : 'muted'}>
          {entry.botId ? (botNameById.get(entry.botId) || entry.botId) : '整机全局'}
        </span>
      ),
    },
    {
      key: 'detail',
      title: '详情（点击行查看全文）',
      render: (entry) => (
        <span className="mono cell-sub detail-cell" title={entry.detail || ''}>
          {truncate(entry.detail || '—', 120)}
        </span>
      ),
    },
  ];

  return (
    <div className="page">
      <PageHeader
        title="审计日志"
        description="登录、配置变更、访问控制与维护操作持久化写入 SQLite audit 表；点击任意行可查看完整详情。"
        meta={(
          <span className="cell-inline">
            {retainDays !== undefined ? <Badge tone="idle">保留期：{retainDays} 天</Badge> : null}
            {botId ? <Badge tone="info">筛选：{botNameById.get(botId) || botId}</Badge> : <Badge tone="idle">全部机器人</Badge>}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => navigate('/system?tab=data')}>
              调整保留期 →
            </button>
          </span>
        )}
        actions={(
          <div className="row-actions">
            <label className="toolbar-field">
              <span className="toolbar-label">条数</span>
              <select className="input select-compact" value={limit} onChange={(event) => setLimit(Number(event.target.value) || 200)}>
                <option value={100}>最近 100</option>
                <option value={200}>最近 200</option>
                <option value={500}>最近 500</option>
              </select>
            </label>
            <button type="button" className="btn btn-sm btn-ghost" disabled={rows.length === 0} onClick={exportJson}>导出 JSON</button>
            <button type="button" className="btn btn-sm btn-ghost" disabled={cleaning} onClick={() => setCleanOpen(true)}>清理过期…</button>
            <button type="button" className="btn btn-ghost" onClick={audit.reload}>刷新</button>
          </div>
        )}
      />

      <div className="sys-tabs">
        <Tabs items={categoryTabs} value={category} onChange={(id) => setCategory(id as AuditCategory)} />
      </div>

      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">审计记录</h2>
            <p className="panel-desc">当前显示 {rows.length} 条（已加载 {audit.data?.length ?? 0} 条）。</p>
          </div>
          <div className="panel-tools">
            <label className="toolbar-search">
              <span className="search-icon" aria-hidden="true">⌕</span>
              <input
                className="input search-input"
                data-search-input
                placeholder="按操作类型 / 机器人 / 详情过滤"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            </label>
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
          <CopyButton text={formatDetail(selected.detail)} label="复制详情" />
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
            </dl>
            <pre className="event-diagnostic-json mono">{formatDetail(selected.detail)}</pre>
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
