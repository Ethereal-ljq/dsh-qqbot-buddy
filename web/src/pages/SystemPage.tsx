/**
 * pages/SystemPage —— 系统 → 系统设置（全局设置）。
 *
 * 数据源：
 *  - GET /api/system           整机快照（路径 / DB 体积 / bot 工作目录 / 控制台 / 访问摘要）
 *  - GET /api/system/settings  设置项 + 值 + 来源 + 生效方式
 *  - PUT /api/system/settings  保存（后端按叶子合并到部署配置）
 *  - POST /api/actions/*       清理、token 重置、重启机器人等
 *
 * 约定：表单仍由 schema 驱动（新增设置只改 lib/core/config/schema.js），
 * 本页只负责分区、只读卡片与动作。
 */
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import { api, toApiError } from '../api/client';
import type {
  DataDirMigrationResult, DirListing, SchemaItem, SystemBotDir, SystemInfo, SystemSettingsPayload,
} from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyButton } from '../components/CopyButton';
import { DataTable, type Column } from '../components/DataTable';
import { DefaultsEditor } from '../components/DefaultsEditor';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { PageHeader } from '../components/PageHeader';
import { SchemaForm } from '../components/SchemaForm';
import { Badge } from '../components/Status';
import { Tabs } from '../components/Tabs';
import { fmtBytes, fmtDuration, fmtNumber, fmtTimeSmart } from '../lib/format';
import { pathsToPatch } from '../lib/objects';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

const TABS = [
  { id: 'runtime', label: '运行与工作区' },
  { id: 'conversation', label: '对话链路' },
  { id: 'access', label: '访问控制' },
  { id: 'defaults', label: '默认配置' },
  { id: 'console', label: '控制台与安全' },
  { id: 'data', label: '数据与维护' },
  { id: 'about', label: '关于与诊断' },
];

interface MigratePlanItem {
  botId: string;
  name: string;
  oldCwd: string;
  newCwd: string;
  existsOld: boolean;
  existsNew: boolean;
  conflict: boolean;
}

interface MigratePlan {
  ok: boolean;
  from: string;
  to: string;
  mode: string;
  plan?: MigratePlanItem[];
  conflicts?: MigratePlanItem[];
  results?: Array<MigratePlanItem & { ok: boolean; error?: string; restartError?: string }>;
  error?: string;
}

const SECTION_TITLE: Record<string, { title: string; desc: string }> = {
  'system.runtime': { title: '运行与工作区', desc: '对话落在哪个工作区、启动行为与机器人数上限' },
  'system.conversation': { title: '对话链路', desc: '单条消息长度、历史上下文与并发上限；改后需重启机器人生效' },
  'system.access': { title: '访问控制', desc: '谁可以驱动这台机器上的 agent；默认拒绝' },
  'system.data': { title: '数据与维护', desc: '媒体缓存与审计日志的保留策略' },
};

function Panel({ title, desc, tools, children }: {
  title?: string;
  desc?: string;
  tools?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      {title ? (
        <header className="panel-head">
          <div>
            <h2 className="panel-title">{title}</h2>
            {desc ? <p className="panel-desc">{desc}</p> : null}
          </div>
          {tools ? <div className="panel-tools">{tools}</div> : null}
        </header>
      ) : null}
      <div className="panel-pad">{children}</div>
    </section>
  );
}

function Kv({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="kv-row">
      <dt>{label}</dt>
      <dd className={mono ? 'mono' : undefined}>{children}</dd>
    </div>
  );
}

export function SystemPage() {
  const { notify } = useApp();
  const info = useApi((signal) => api.systemInfo(signal), []);
  const settings = useApi((signal) => api.systemSettings(signal), []);
  const backups = useApi((signal) => api.listBackups(signal), []);

  const [tab, setTab] = useState('runtime');
  const [dirty, setDirty] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [restartBots, setRestartBots] = useState(true);
  const [openText, setOpenText] = useState('');
  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');
  const [tokenReveal, setTokenReveal] = useState<{ token: string; tokenFile: string } | null>(null);
  const [confirm, setConfirm] = useState<null | { title: string; message: ReactNode; tone?: 'danger' | 'primary'; run: () => Promise<void> }>(null);
  const [dirOpen, setDirOpen] = useState(false);
  const [dirListing, setDirListing] = useState<DirListing | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState('');
  const [migrateOpen, setMigrateOpen] = useState(false);
  const [migrateFrom, setMigrateFrom] = useState('');
  const [migrateMode, setMigrateMode] = useState<'move' | 'repoint'>('move');
  const [migratePlan, setMigratePlan] = useState<MigratePlan | null>(null);
  const [migrateBusy, setMigrateBusy] = useState('');
  const [migrateError, setMigrateError] = useState('');
  const [pendingImport, setPendingImport] = useState<Record<string, unknown> | null>(null);
  const [dataDirOpen, setDataDirOpen] = useState(false);
  const [dataDirTarget, setDataDirTarget] = useState('');
  const [dataDirPlan, setDataDirPlan] = useState<DataDirMigrationResult | null>(null);
  const [dataDirBusy, setDataDirBusy] = useState('');
  const [dataDirError, setDataDirError] = useState('');
  const [consoleMovedTo, setConsoleMovedTo] = useState('');

  const payload: SystemSettingsPayload | null = settings.data;
  const systemInfo: SystemInfo | null = info.data;
  const dirtyCount = Object.keys(dirty).length;

  const itemsBySection = useMemo(() => {
    const map = new Map<string, SchemaItem[]>();
    for (const item of payload?.items ?? []) {
      const id = item.section || 'other';
      const list = map.get(id) ?? [];
      list.push({ ...item, source: payload?.sources?.[item.key] ?? item.source, apply: item.apply });
      map.set(id, list);
    }
    return map;
  }, [payload]);

  const flatValues = { ...(payload?.values ?? {}), ...dirty };
  const nestedValues = pathsToPatch(flatValues);

  const restartNeeded = (payload?.items ?? []).some((item) => dirty[item.key] !== undefined && item.apply === 'bot-restart');
  const openDirty = ['access.c2cMode', 'access.groupMode'].some((key) => dirty[key] === 'open');
  const openNow = flatValues['access.c2cMode'] === 'open' || flatValues['access.groupMode'] === 'open';
  const saveBlocked = openDirty && openText.trim() !== 'OPEN';

  const onChange = (key: string, value: unknown) => {
    setDirty((prev) => ({ ...prev, [key]: value }));
  };

  const syncGrouping = async () => {
    const result = await runAction('sync-workspaces', '同步分组');
    if (result) {
      const attached = Number(result.attached) || 0;
      notify('ok', '已同步现有会话', '新归组 ' + attached + ' 个会话');
      reloadAll();
    }
  };

  const resetGrouping = async () => {
    setBusy('reset-grouping');
    setActionError('');
    try {
      const result = await api.action('reset-sessions-grouping', {});
      const count = Number(result.reset) || 0;
      notify('ok', '已重置 ' + count + ' 个会话', '新会话会按当前「DSH Web 会话分组」创建');
      reloadAll();
    } catch (err) {
      const error = toApiError(err);
      setActionError('重置会话失败：' + error.message);
      notify('error', '重置会话失败', error.message);
    } finally {
      setBusy('');
    }
  };

  const restoreSetting = async (key: string) => {
    setBusy('restore-' + key);
    setActionError('');
    try {
      const result = await api.resetSystemSettings([key]);
      setDirty((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      reloadAll();
      notify('ok', '已恢复为启动配置', key + (result.restartRequired && result.restartRequired.length > 0 ? ' · 重启对应机器人生效' : ''));
    } catch (err) {
      const error = toApiError(err);
      setActionError('恢复失败：' + error.message);
      notify('error', '恢复失败', error.message);
    } finally {
      setBusy('');
    }
  };



  const reloadAll = () => {
    settings.reload();
    info.reload();
  };



  const runAction = async (name: string, label: string, body: Record<string, unknown> = {}) => {
    setBusy(name);
    setActionError('');
    try {
      const result = await api.action(name, body);
      return result;
    } catch (err) {
      const error = toApiError(err);
      setActionError(label + '失败：' + error.message);
      notify('error', label + '失败', error.message);
      return null;
    } finally {
      setBusy('');
    }
  };

  const save = async () => {
    if (dirtyCount === 0 || saving) return;
    if (saveBlocked) {
      notify('error', '把访问策略改成 open 需要在「访问控制」里输入 OPEN 确认');
      setTab('access');
      return;
    }
    setSaving(true);
    setActionError('');
    try {
      const result = await api.saveSystemSettings(dirty, {
        confirm: openDirty ? 'OPEN' : undefined,
        restartBots: restartNeeded ? restartBots : false,
      });
      setDirty({});
      setOpenText('');
      reloadAll();
      const restartedCount = result.restarted
        ? result.restarted.results.filter((item) => item.ok).length
        : 0;
      if (result.consoleRestarted && result.consoleUrl) {
        setConsoleMovedTo(result.consoleUrl);
      }
      notify(
        'ok',
        '已保存 ' + (result.applied?.length ?? 0) + ' 项系统设置',
        result.consoleRestarted
          ? '控制台已切换到 ' + (result.consoleUrl || '')
          : result.workspaceChanged
            ? '新工作区：' + (result.workspaceRoot || '')
            : (restartedCount > 0 ? '已重启 ' + restartedCount + ' 个机器人' : undefined),
      );
      if (Array.isArray(result.warnings) && result.warnings.length > 0) {
        notify('info', '有 ' + result.warnings.length + ' 条提示', result.warnings[0]);
      }
      if (result.synced && Number(result.synced.attached) > 0) {
        notify('ok', '已同步现有会话', '新归组 ' + Number(result.synced.attached) + ' 个会话');
      }
      if (result.restarted && result.restarted.ok === false) {
        notify('error', '部分机器人重启失败', result.restarted.results.filter((item) => !item.ok).map((item) => item.botId + '：' + (item.error || '')).join('；'));
      }
    } catch (err) {
      const error = toApiError(err);
      if (error.code === 'confirm_required') {
        setTab('access');
        notify('error', '还需要二次确认', '在「访问控制」输入 OPEN 后再保存');
      } else {
        notify('error', '保存失败', error.message);
      }
      setActionError(error.message);
    } finally {
      setSaving(false);
    }
  };

  const openDirs = async (target?: string) => {
    setDirOpen(true);
    setDirLoading(true);
    setDirError('');
    try {
      const listing = await api.systemDirs(target);
      setDirListing(listing);
    } catch (err) {
      setDirError(toApiError(err).message);
    } finally {
      setDirLoading(false);
    }
  };

  const revealToken = async () => {
    setBusy('token-read');
    setActionError('');
    try {
      const result = await api.systemToken();
      setTokenReveal(result);
    } catch (err) {
      const error = toApiError(err);
      setActionError('读取 token 失败：' + error.message);
    } finally {
      setBusy('');
    }
  };

  const openMigrate = () => {
    setMigrateFrom(systemInfo?.workspace.suggestedFrom || '');
    setMigrateMode('move');
    setMigratePlan(null);
    setMigrateError('');
    setMigrateOpen(true);
  };

  const previewMigrate = async () => {
    const from = migrateFrom.trim();
    if (from === '') { setMigrateError('请填写旧工作区根目录'); return; }
    if (!systemInfo) return;
    setMigrateBusy('preview');
    setMigrateError('');
    setMigratePlan(null);
    try {
      const result = await api.action('migrate-workspace', {
        from,
        to: systemInfo.workspace.root,
        mode: migrateMode,
        dryRun: true,
      }) as unknown as MigratePlan;
      setMigratePlan(result);
      if (!result.ok) setMigrateError(result.error || '存在冲突，未执行');
    } catch (err) {
      setMigrateError(toApiError(err).message);
    } finally {
      setMigrateBusy('');
    }
  };

  const executeMigrate = async () => {
    if (!systemInfo || !migratePlan) return;
    setMigrateBusy('execute');
    setMigrateError('');
    try {
      const result = await api.action('migrate-workspace', {
        from: migrateFrom.trim(),
        to: systemInfo.workspace.root,
        mode: migrateMode,
        dryRun: false,
      }) as unknown as MigratePlan;
      if (!result.ok) {
        setMigrateError(result.error || '部分机器人迁移失败，详见结果');
        notify('error', '迁移未完全成功', result.error || '部分机器人失败，详见页面');
        return;
      }
      const count = result.results?.filter((item) => item.ok).length ?? 0;
      notify('ok', '已迁移 ' + count + ' 个机器人', '旧目录 → ' + systemInfo.workspace.root);
      setMigrateOpen(false);
      reloadAll();
    } catch (err) {
      setMigrateError(toApiError(err).message);
      notify('error', '迁移失败', toApiError(err).message);
    } finally {
      setMigrateBusy('');
    }
  };

  const doImport = async () => {
    const data = pendingImport;
    if (!data) return;
    setBusy('import');
    setActionError('');
    try {
      const result = await api.importSnapshot(data);
      setPendingImport(null);
      reloadAll();
      notify(
        'ok',
        '已导入配置',
        '全局 ' + result.globalCount + ' 项 · 默认配置 ' + result.defaultsCount + ' 项'
          + (result.workspaceChanged ? ' · 工作区已切换' : ''),
      );
      if (Array.isArray(result.warnings) && result.warnings.length > 0) {
        notify('info', '导入有 ' + result.warnings.length + ' 条提示', result.warnings[0]);
      }
    } catch (err) {
      const error = toApiError(err);
      setActionError('导入失败：' + error.message);
      notify('error', '导入失败', error.message);
    } finally {
      setBusy('');
    }
  };

  const pickImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files && event.target.files[0] ? event.target.files[0] : null;
    event.target.value = '';
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      notify('error', '文件过大', '配置快照应小于 5MB');
      return;
    }
    try {
      const text = await file.text();
      const data = JSON.parse(text) as Record<string, unknown>;
      if (!data || typeof data !== 'object' || !data.settings) {
        notify('error', '不是有效的配置快照', '缺少 settings 字段');
        return;
      }
      setPendingImport(data);
      setConfirm({
        title: '导入配置快照？',
        message: '会覆盖快照里包含的全局设置与默认配置模板（不含机器人/配置档）。工作区若被改变会立即生效。',
        tone: 'primary',
        run: doImport,
      });
    } catch (err) {
      notify('error', '读取失败', toApiError(err).message);
    }
  };

  const openDataDir = () => {
    setDataDirTarget((systemInfo?.paths.dataDir || '') + '-new');
    setDataDirPlan(null);
    setDataDirError('');
    setDataDirOpen(true);
  };

  const previewDataDir = async () => {
    const target = dataDirTarget.trim();
    if (target === '') { setDataDirError('请填写目标目录'); return; }
    setDataDirBusy('preview');
    setDataDirError('');
    setDataDirPlan(null);
    try {
      const result = await api.migrateDataDir(target, true);
      setDataDirPlan(result);
      if (!result.ok) setDataDirError(result.error || '目标不可用');
    } catch (err) {
      setDataDirError(toApiError(err).message);
    } finally {
      setDataDirBusy('');
    }
  };

  const runDataDir = async () => {
    const target = dataDirTarget.trim();
    if (target === '') return;
    setDataDirBusy('run');
    setDataDirError('');
    try {
      const result = await api.migrateDataDir(target, false);
      setDataDirPlan(result);
      if (!result.ok) {
        setDataDirError(result.error || '迁移校验失败');
        notify('error', '数据目录迁移失败', result.error || '目标库校验未通过');
        return;
      }
      notify('ok', '数据目录已复制', '改 cordis.patch.yml 的 dataDir 后重启 dsh；旧目录保留');
    } catch (err) {
      const error = toApiError(err);
      setDataDirError(error.message);
      notify('error', '数据目录迁移失败', error.message);
    } finally {
      setDataDirBusy('');
    }
  };

  const createBackup = async () => {
    setBusy('backup');
    setActionError('');
    try {
      const result = await api.createBackup();
      backups.reload();
      info.reload();
      notify('ok', '备份完成', result.file + ' · ' + fmtBytes(result.bytes));
    } catch (err) {
      const error = toApiError(err);
      setActionError('备份失败：' + error.message);
      notify('error', '备份失败', error.message);
    } finally {
      setBusy('');
    }
  };

  const vacuumDb = async () => {
    setBusy('vacuum');
    setActionError('');
    try {
      const result = await api.vacuumDb();
      info.reload();
      const before = result.before?.totalBytes ?? 0;
      const after = result.after?.totalBytes ?? 0;
      notify('ok', 'VACUUM 完成', fmtBytes(before) + ' → ' + fmtBytes(after));
    } catch (err) {
      const error = toApiError(err);
      setActionError('VACUUM 失败：' + error.message);
      notify('error', 'VACUUM 失败', error.message);
    } finally {
      setBusy('');
    }
  };

  const exportSnapshot = async () => {
    setBusy('export');
    setActionError('');
    try {
      const data = await api.exportSnapshot();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'qqbot-export-' + Date.now() + '.json';
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify('ok', '已导出配置快照', '不含 appSecret / token');
    } catch (err) {
      const error = toApiError(err);
      setActionError('导出失败：' + error.message);
      notify('error', '导出失败', error.message);
    } finally {
      setBusy('');
    }
  };

  const allowOpenid = async (item: { openid: string; botId: string; kind: 'c2c' | 'group' }) => {
    setBusy('allow-' + item.openid);
    setActionError('');
    try {
      const result = await api.action('access-allow', { botId: item.botId, kind: item.kind, openid: item.openid });
      const restarted = result && result.restarted === true;
      notify('ok', '已加入白名单', item.openid + (restarted ? ' · 已重启机器人' : ' · 重启对应机器人后生效'));
      reloadAll();
    } catch (err) {
      const error = toApiError(err);
      setActionError('加入白名单失败：' + error.message);
      notify('error', '加入白名单失败', error.message);
    } finally {
      setBusy('');
    }
  };

  const copyDiagnostics = async () => {
    if (!systemInfo) return;
    const lines = [
      'QQBot Buddy ' + systemInfo.version + ' · dsh ' + (systemInfo.node ? 'node ' + systemInfo.node : ''),
      'platform=' + systemInfo.platform + '/' + systemInfo.arch + ' pid=' + systemInfo.pid,
      'workspace=' + systemInfo.workspace.root + ' (dsh=' + systemInfo.workspace.dshCwd + ')',
      'dataDir=' + systemInfo.paths.dataDir,
      'db=' + fmtBytes(systemInfo.db.totalBytes) + ' tables=' + Object.entries(systemInfo.db.tables).map(([key, value]) => key + ':' + (value ?? '-')).join(','),
      'console=' + (systemInfo.console.url || (systemInfo.console.host + ':' + systemInfo.console.port)) + ' loopback=' + String(!systemInfo.console.nonLoopback),
      'access: c2c=' + systemInfo.access.c2cMode + ' (' + systemInfo.access.c2cCount + ') group=' + systemInfo.access.groupMode + ' (' + systemInfo.access.groupCount + ')',
      'bots=' + systemInfo.bots.length + ' uptime=' + fmtDuration(systemInfo.uptimeMs),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      notify('ok', '诊断信息已复制', '不含 appSecret / token / 完整 openid');
    } catch {
      notify('error', '复制失败', '浏览器未授权剪贴板，可手动选中文本复制');
    }
  };

  const botColumns: Array<Column<SystemBotDir>> = [
    { key: 'name', title: '机器人', width: '18%', render: (bot) => <span className="cell-title">{bot.name}</span> },
    { key: 'cwd', title: '工作目录', render: (bot) => <span className="mono cell-sub ellipsis" title={bot.cwd}>{bot.cwd || '—'}</span> },
    {
      key: 'state',
      title: '状态',
      width: '28%',
      render: (bot) => (
        <span className="cell-inline">
          {bot.exists ? <Badge tone="ok">目录存在</Badge> : <Badge tone="danger">目录缺失</Badge>}
          {bot.underWorkspace ? <Badge tone="info">在新工作区内</Badge> : <Badge tone="warn">在新工作区外（不迁移）</Badge>}
        </span>
      ),
    },
    { key: 'size', title: '体积', width: '10%', align: 'right', render: (bot) => <span className="mono">{bot.bytes === null ? '—' : fmtBytes(bot.bytes)}</span> },
  ];

  const error = settings.error || info.error;
  const loading = settings.loading && !payload;

  return (
    <div className="page">
      <PageHeader
        title="系统设置"
        description={<span>整机级设置：工作区、访问控制、控制台与数据维护。保存后按每项标注的方式生效（即时 / 重启机器人 / 重启 dsh）。</span>}
        meta={systemInfo ? (
          <span className="cell-inline sys-meta">
            <Badge tone="info">v{systemInfo.version}</Badge>
            <span className="muted mono">工作区 {systemInfo.workspace.root}</span>
            <span className="muted mono">数据 {systemInfo.paths.dataDir}</span>
          </span>
        ) : undefined}
        actions={(
          <div className="row-actions">
            <button type="button" className="btn btn-ghost" onClick={reloadAll} disabled={settings.loading || info.loading}>刷新</button>
            <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={dirtyCount === 0 || saving || saveBlocked}>
              {saving ? '保存中…' : dirtyCount > 0 ? '保存 ' + dirtyCount + ' 项' : '已保存'}
            </button>
          </div>
        )}
      />

      {systemInfo ? (
        <div className="sys-strip">
          <span className="sys-chip"><span className="muted">工作区</span><span className="mono ellipsis">{systemInfo.workspace.root}</span></span>
          <span className="sys-chip"><span className="muted">数据库</span><span className="mono">{fmtBytes(systemInfo.db.totalBytes)}</span></span>
          <span className="sys-chip"><span className="muted">控制台</span><span className="mono ellipsis">{systemInfo.console.url || (systemInfo.console.host + ':' + systemInfo.console.port)}</span></span>
          <span className="sys-chip"><span className="muted">运行时长</span><span className="mono">{fmtDuration(systemInfo.uptimeMs)}</span></span>
        </div>
      ) : null}

      {error ? <ErrorNote error={error} onRetry={reloadAll} /> : null}

      {loading ? <section className="panel"><div className="panel-pad"><span className="skeleton skeleton-block" /></div></section> : null}

      {payload ? (
        <>
          <div className="sys-tabs">
            <Tabs items={TABS} value={tab} onChange={setTab} />
          </div>

          {payload.warnings && payload.warnings.length > 0 ? (
            <div className="note note-warn">
              <span className="note-title">启动时有回落</span>
              <span className="note-text">{payload.warnings.join('；')}</span>
            </div>
          ) : null}

          {tab === 'runtime' ? (
            <div className="sys-stack">
              <Panel title="工作区" desc="对话（agent 会话）落地在哪个目录；每个 bot 的默认 cwd = <根>/bots/<botId>。">
                <dl className="kv">
                  <Kv label="当前工作区根"><span className="mono">{systemInfo?.workspace.root || '—'}</span></Kv>
                  <Kv label="新机器人落点"><span className="mono">{systemInfo?.workspace.botPattern || '—'}</span></Kv>
                  <Kv label="dsh 启动目录"><span className="mono">{systemInfo?.workspace.dshCwd || '—'}</span></Kv>
                  <Kv label="沙箱提示">
                    {systemInfo?.workspace.outsideDsh
                      ? <Badge tone="warn">在当前 dsh 工作区之外：工具写文件需要 danger-full-access</Badge>
                      : <Badge tone="ok">在 dsh 工作区内，沙箱可写</Badge>}
                  </Kv>
                  <Kv label="迁移说明"><span className="muted">修改工作区后只影响新建机器人；已有机器人保持自己的 cwd。</span></Kv>
                </dl>
                <div className="row-actions">
                  <button type="button" className="btn btn-sm" onClick={() => void openDirs(systemInfo?.workspace.root)}>选择目录…</button>
                  {dirty.workspaceRoot !== undefined ? (
                    <span className="muted mono">待保存：{String(dirty.workspaceRoot)}</span>
                  ) : null}
                </div>
              </Panel>

              <Panel title="启动与人数">
                <SchemaForm
                  payload={{ sections: payload.sections, items: itemsBySection.get('system.runtime') ?? [] }}
                  values={nestedValues}
                  dirty={dirty}
                  onChange={onChange}
                  scopes={['global']}
                  showScope={false}
                  sectionId="system.runtime"
                  onRestore={restoreSetting}
                  disabled={saving}
                />
                {flatValues['workspace.perPeer'] === true ? (
                  <div className="note note-pending">
                    <span className="note-title">每会话独立工作区已开启</span>
                    <span className="note-text">
                      每个群/私聊写入 <code className="inline-code">{'<bot cwd>/peers/<type>-<hash>'}</code>；
                      保存后勾选重启机器人完成迁移。关闭并重启可切回 bot 根，旧 peer 目录保留可作备份。
                    </span>
                  </div>
                ) : null}
                {flatValues['web.grouping'] && flatValues['web.grouping'] !== 'off' ? (
                  <div className="note note-pending">
                    <span className="note-title">DSH Web 分组已开启</span>
                    <span className="note-text">
                      只对之后新建的会话生效；老会话保持原来的分组。需要迁移老会话时点右侧按钮（会换成新会话，旧日志保留但上下文重置）。
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy !== ''}
                      onClick={() => void syncGrouping()}
                    >同步现有会话到分组</button>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={busy !== ''}
                      onClick={() => setConfirm({
                        title: '重置全部 QQ 会话（换新会话）？',
                        message: '会给每个 peer 创建新会话（epoch+1）：旧日志保留，但当前对话上下文重置。只有「按每个会话 / 全部一个分组」的旧会话需要这样迁移；「按机器人」直接用左侧「同步现有会话到分组」即可。',
                        run: resetGrouping,
                      })}
                    >重置会话（可选）…</button>
                  </div>
                ) : null}
              </Panel>

              <Panel
                title="现有机器人工作目录"
                desc="工作区改名后这些路径不会自动变化；可以手动迁移，也可以用迁移向导批量处理。"
                tools={(
                  <div className="row-actions">
                    <Badge tone="idle">{systemInfo?.bots.length ?? 0} 个</Badge>
                    <button type="button" className="btn btn-sm" onClick={openMigrate}>迁移向导…</button>
                  </div>
                )}
              >
                <DataTable
                  columns={botColumns}
                  rows={systemInfo?.bots ?? []}
                  rowKey={(bot) => bot.id}
                  loading={info.loading && !systemInfo}
                  empty={<EmptyState title="还没有机器人" description="去「机器人」页新建一个，工作目录会落在上面预览的位置。" compact />}
                />
                <div className="note note-pending sys-migrate-note">
                  <span className="note-title">手动迁移</span>
                  <span className="note-text">
                    停掉机器人 → 把 <code className="inline-code">{'<旧根>/bots/<botId>'}</code> 整个目录移到
                    {' '}<code className="inline-code">{'<新根>/bots/<botId>'}</code> → 在「机器人」页把该 bot 的工作目录改成新路径 → 启动。
                    不想移动文件时，也可以只改「机器人 → 详情 → 编辑」里的工作目录（指向新位置）。
                  </span>
                </div>
              </Panel>
            </div>
          ) : null}

          {tab === 'conversation' ? (
            <Panel title={SECTION_TITLE['system.conversation'].title} desc={SECTION_TITLE['system.conversation'].desc}>
              <SchemaForm
                payload={{ sections: payload.sections, items: itemsBySection.get('system.conversation') ?? [] }}
                values={nestedValues}
                dirty={dirty}
                onChange={onChange}
                scopes={['global']}
                showScope={false}
                sectionId="system.conversation"
                onRestore={restoreSetting}
                disabled={saving}
              />
            </Panel>
          ) : null}

          {tab === 'access' ? (
            <div className="sys-stack">
              {openNow ? (
                <div className="note note-error">
                  <span className="note-title">访问策略为 open（危险）</span>
                  <span className="note-text">任何能私聊机器人、或在群里 @ 它的人都可以驱动这台机器上的 agent。建议改回 allowlist，只放行需要的 openid。</span>
                </div>
              ) : null}
              {systemInfo?.access.emptyAllowlist ? (
                <div className="note note-warn">
                  <span className="note-title">白名单为空：当前谁都不理</span>
                  <span className="note-text">这是默认拒绝语义。把你自己的 openid 加进私聊白名单（被拦截时日志会打印），或把群 openid 加进群白名单。</span>
                </div>
              ) : null}
              <Panel title="放行概览">
                <dl className="kv">
                  <Kv label="私聊"><Badge tone={systemInfo?.access.c2cMode === 'open' ? 'danger' : 'idle'}>{systemInfo?.access.c2cMode || '—'}</Badge><span className="muted"> 白名单 {systemInfo?.access.c2cCount ?? 0} 人</span></Kv>
                  <Kv label="群聊"><Badge tone={systemInfo?.access.groupMode === 'open' ? 'danger' : 'idle'}>{systemInfo?.access.groupMode || '—'}</Badge><span className="muted"> 白名单 {systemInfo?.access.groupCount ?? 0} 个群</span></Kv>
                </dl>
              </Panel>
              {systemInfo?.accessDenied && systemInfo.accessDenied.length > 0 ? (
                <Panel
                  title="最近被拦的 openid"
                  desc="访问控制在消息流水之前拦截，被拦消息不会进流水；这里用内存缓冲记录（重启清空）。确认身份后一键加白。"
                  tools={<Badge tone="warn">{systemInfo.accessDenied.length} 条</Badge>}
                >
                  <div className="sys-denied-list">
                    {systemInfo.accessDenied.map((item) => (
                      <div className="sys-denied-row" key={item.openid + '|' + item.botId + '|' + item.kind}>
                        <span className="mono ellipsis" title={item.openid}>{item.openid}</span>
                        <Badge tone="idle">{item.kind === 'group' ? '群聊' : '私聊'}</Badge>
                        <span className="muted">×{item.count} · {fmtTimeSmart(item.at)}</span>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy !== ''}
                          onClick={() => void allowOpenid(item)}
                        >加入白名单</button>
                      </div>
                    ))}
                  </div>
                </Panel>
              ) : null}

              <Panel title={SECTION_TITLE['system.access'].title} desc={SECTION_TITLE['system.access'].desc}>
                <SchemaForm
                  payload={{ sections: payload.sections, items: itemsBySection.get('system.access') ?? [] }}
                  values={nestedValues}
                  dirty={dirty}
                  onChange={onChange}
                  scopes={['global']}
                  showScope={false}
                  sectionId="system.access"
                  onRestore={restoreSetting}
                  disabled={saving}
                />
              </Panel>
              {openDirty ? (
                <Panel title="二次确认" desc="把任一访问策略改成 open 需要显式确认，避免误操作把整机暴露出去。">
                  <Field label="输入 OPEN 以确认" htmlFor="sys-open-confirm" help="确认后会写审计 access.mode，并在保存后重启受影响机器人。">
                    <input
                      id="sys-open-confirm"
                      className="input"
                      value={openText}
                      placeholder="OPEN"
                      onChange={(event) => setOpenText(event.target.value)}
                    />
                  </Field>
                </Panel>
              ) : null}
              <div className="note note-pending">
                <span className="note-title">生效方式</span>
                <span className="note-text">访问策略由 QQ 传输层启动时装配，保存后需要重启机器人（保存条里勾选「重启受影响的机器人」即可）。</span>
              </div>
            </div>
          ) : null}

          {tab === 'defaults' ? <DefaultsEditor /> : null}

          {tab === 'console' ? (
            <div className="sys-stack">
              {consoleMovedTo ? (
                <div className="note note-ok">
                  <span className="note-title">控制台已切换</span>
                  <span className="note-text">
                    新地址：<a href={consoleMovedTo} target="_blank" rel="noreferrer">{consoleMovedTo}</a>
                    （当前页面在旧端口，稍后会断开，点链接或刷新新地址）
                  </span>
                </div>
              ) : null}
              <Panel title={SECTION_TITLE['system.console']?.title || '控制台与安全'} desc="登录会话的有效期；只影响之后创建的会话。">
                <SchemaForm
                  payload={{ sections: payload.sections, items: itemsBySection.get('system.console') ?? [] }}
                  values={nestedValues}
                  dirty={dirty}
                  onChange={onChange}
                  scopes={['global']}
                  showScope={false}
                  sectionId="system.console"
                  onRestore={restoreSetting}
                  disabled={saving}
                />
              </Panel>
              <Panel title="控制台状态" desc="当前实际监听地址与 token 文件；host/port 已在上方改为可在线切换。">
                <dl className="kv">
                  <Kv label="状态">{systemInfo?.console.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="idle">未启用</Badge>}</Kv>
                  <Kv label="地址"><span className="mono">{systemInfo?.console.url || ((systemInfo?.console.host || '') + ':' + (systemInfo?.console.port ?? ''))}</span></Kv>
                  <Kv label="监听">{systemInfo?.console.nonLoopback
                    ? <Badge tone="danger">非回环地址：请确保网络可信并保证 token 强度</Badge>
                    : <Badge tone="ok">仅本机回环</Badge>}</Kv>
                  <Kv label="token 文件"><span className="mono ellipsis" title={systemInfo?.console.tokenFile}>{systemInfo?.console.tokenFile || '—'}</span>
                    {systemInfo?.console.tokenFileExists ? <Badge tone="ok">存在</Badge> : <Badge tone="warn">缺失</Badge>}</Kv>
                </dl>
                <div className="row-actions">
                  <button type="button" className="btn btn-sm" onClick={() => void revealToken()} disabled={busy === 'token-read'}>查看 token</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirm({
                    title: '重置控制台 token？',
                    message: '会生成新 token、写入 token 文件，并注销全部控制台会话（当前页面会立即退出登录）。',
                    run: async () => {
                      const result = await runAction('console-rotate-token', '重置 token');
                      if (result && typeof result.token === 'string') {
                        setTokenReveal({ token: result.token, tokenFile: String(result.tokenFile || systemInfo?.console.tokenFile || '') });
                      }
                    },
                  })}>重置 token…</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirm({
                    title: '吊销全部控制台会话？',
                    message: '所有已登录的浏览器都会退出（token 不变，可重新登录）。',
                    run: async () => {
                      await runAction('console-revoke-sessions', '吊销会话');
                      notify('ok', '已吊销全部控制台会话');
                    },
                  })}>吊销全部会话…</button>
                </div>
              </Panel>

              {tokenReveal ? (
                <Panel title="当前 token" desc="等价于控制台管理员密码；不要截图外发或提交到 git。">
                  <div className="sys-token">
                    <CopyButton text={tokenReveal.token} display={tokenReveal.token} />
                  </div>
                  <p className="field-help mono">文件：{tokenReveal.tokenFile || '—'}</p>
                  <div className="row-actions">
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setTokenReveal(null)}>收起</button>
                  </div>
                </Panel>
              ) : null}

              <div className="note note-pending">
                <span className="note-title">在线切换怎么工作</span>
                <span className="note-text">
                  保存时先在新端口起一个实例，成功后才停旧实例；失败会回滚设置并保留旧控制台。
                  切换后旧页面会断开，点提示里的新地址即可（cookie 按主机不按端口，通常不用重登）。
                  只改 host 不改端口会被拒绝（旧实例占着同一端口），请同时改端口。
                </span>
              </div>
            </div>
          ) : null}

          {tab === 'data' ? (
            <div className="sys-stack">
              <Panel title="数据目录" desc="运行数据（DB / 日志 / token）；改目录属于启动项，需要重启 dsh。">
                <dl className="kv">
                  <Kv label="dataDir"><span className="mono ellipsis" title={systemInfo?.paths.dataDir}>{systemInfo?.paths.dataDir || '—'}</span></Kv>
                  <Kv label="数据库文件"><span className="mono ellipsis" title={systemInfo?.paths.dbPath}>{systemInfo?.paths.dbPath || '—'}</span></Kv>
                  <Kv label="体积">{fmtBytes(systemInfo?.db.bytes ?? 0)}<span className="muted"> + WAL {fmtBytes(systemInfo?.db.walBytes ?? 0)}</span></Kv>
                  <Kv label="主要行数">
                    <span className="muted mono">
                      {Object.entries(systemInfo?.db.tables ?? {})
                        .filter(([, value]) => typeof value === 'number' && value > 0)
                        .slice(0, 8)
                        .map(([key, value]) => key + ':' + fmtNumber(value as number))
                        .join(' · ') || '—'}
                    </span>
                  </Kv>
                </dl>
              </Panel>

              <Panel title={SECTION_TITLE['system.data'].title} desc={SECTION_TITLE['system.data'].desc}>
                <SchemaForm
                  payload={{ sections: payload.sections, items: itemsBySection.get('system.data') ?? [] }}
                  values={nestedValues}
                  dirty={dirty}
                  onChange={onChange}
                  scopes={['global']}
                  showScope={false}
                  sectionId="system.data"
                  onRestore={restoreSetting}
                  disabled={saving}
                />
                <div className="row-actions">
                  <button type="button" className="btn btn-sm" onClick={() => setConfirm({
                    title: '立即清理过期媒体？',
                    message: '按当前「媒体缓存保留」删除各机器人 media/ 下的过期文件；0 小时表示永不清理，此时不会删除。',
                    tone: 'primary',
                    run: async () => {
                      const result = await runAction('system-clean-media', '清理媒体');
                      if (result) notify('ok', '已清理 ' + (result.removed ?? 0) + ' 个媒体文件');
                    },
                  })}>立即清理媒体…</button>
                  <button type="button" className="btn btn-sm" onClick={() => setConfirm({
                    title: '立即清理审计？',
                    message: '删除超过「审计日志保留」天数的记录；删除后不可恢复。',
                    tone: 'primary',
                    run: async () => {
                      const result = await runAction('system-clean-audit', '清理审计');
                      if (result) notify('ok', '已清理 ' + (result.removed ?? 0) + ' 条审计记录');
                    },
                  })}>立即清理审计…</button>
                  <button type="button" className="btn btn-sm" onClick={() => setConfirm({
                    title: '备份数据库？',
                    message: '用 VACUUM INTO 生成一致性快照到 <dataDir>/backups/。备份只含 SQLite 数据，不含 bot 工作区里的 persona.md / media / stickers。',
                    tone: 'primary',
                    run: createBackup,
                  })} disabled={busy !== ''}>备份数据库…</button>
                  <button type="button" className="btn btn-sm" onClick={() => setConfirm({
                    title: '执行 VACUUM？',
                    message: '整理数据库文件、回收空间；执行期间控制台写入可能短暂阻塞。建议先备份。',
                    tone: 'primary',
                    run: vacuumDb,
                  })} disabled={busy !== ''}>VACUUM…</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => void exportSnapshot()} disabled={busy !== ''}>
                    {busy === 'export' ? '导出中…' : '导出配置快照'}
                  </button>
                  <label className="btn btn-sm btn-ghost sys-file-btn">
                    {busy === 'import' ? '导入中…' : '导入配置…'}
                    <input
                      type="file"
                      accept=".json,application/json"
                      hidden
                      onChange={(event) => void pickImportFile(event)}
                    />
                  </label>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={openDataDir} disabled={busy !== ''}>
                    迁移数据目录…
                  </button>
                </div>
              </Panel>

              <Panel
                title="最近备份"
                desc={backups.data?.dir ? '目录：' + backups.data.dir : '备份目录尚未创建；点上方「备份数据库…」生成第一个。'}
                tools={<Badge tone="idle">{backups.data?.items.length ?? 0} 个</Badge>}
              >
                {backups.error ? <ErrorNote error={backups.error} onRetry={backups.reload} compact /> : null}
                {backups.data && backups.data.items.length > 0 ? (
                  <div className="sys-backup-list">
                    {backups.data.items.map((item) => (
                      <div className="sys-backup-row" key={item.name}>
                        <span className="mono ellipsis" title={item.path}>{item.name}</span>
                        <span className="muted">{fmtBytes(item.bytes)} · {fmtTimeSmart(item.mtime)}</span>
                        <CopyButton text={item.path} display="复制路径" />
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="muted">还没有备份。备份文件可以直接拷走；恢复时停掉 dsh，用它替换 dataDir/buddy.db 即可。</p>
                )}
              </Panel>

              <div className="note note-pending">
                <span className="note-title">迁移/备份口径</span>
                <span className="note-text">SQLite 备份不含 bot 工作区文件；完整备份请同时拷贝 dataDir 与 &lt;workspace&gt;/bots。</span>
              </div>
            </div>
          ) : null}

          {tab === 'about' ? (
            <div className="sys-stack">
              <Panel title="运行环境" tools={<button type="button" className="btn btn-sm" onClick={() => void copyDiagnostics()}>复制诊断信息</button>}>
                <dl className="kv">
                  <Kv label="插件版本"><span className="mono">{systemInfo?.version || '—'}</span></Kv>
                  <Kv label="Node / 平台"><span className="mono">{systemInfo?.node || '—'} · {systemInfo?.platform || '—'}/{systemInfo?.arch || '—'}</span></Kv>
                  <Kv label="PID"><span className="mono">{systemInfo?.pid ?? '—'}</span></Kv>
                  <Kv label="启动时间">{fmtTimeSmart(systemInfo?.startedAt)}<span className="muted"> · 已运行 {fmtDuration(systemInfo?.uptimeMs)}</span></Kv>
                  <Kv label="QQ API"><span className="mono">{systemInfo?.env.qqbotBaseUrl || '默认 https://api.bot.qq.com'}</span></Kv>
                  <Kv label="schema 项数">{payload.items.length} 个系统项 · 全局层来源 {Object.values(payload.sources).filter((value) => value === 'console').length} 项来自控制台</Kv>
                </dl>
              </Panel>

              <Panel title="最近审计" desc="系统设置与访问控制的写操作都会留痕。" tools={<Badge tone="idle">{systemInfo?.auditRecent.length ?? 0} 条</Badge>}>
                <DataTable
                  columns={[
                    { key: 'at', title: '时间', width: '22%', render: (row) => <span className="mono">{fmtTimeSmart(row.at)}</span> },
                    { key: 'kind', title: '类型', width: '28%', render: (row) => <Badge tone="info" mono>{row.kind}</Badge> },
                    { key: 'detail', title: '详情', render: (row) => <span className="cell-sub ellipsis" title={row.detail || ''}>{row.detail || '—'}</span> },
                  ]}
                  rows={systemInfo?.auditRecent ?? []}
                  rowKey={(row, index) => String(row.at) + '-' + index}
                  empty={<EmptyState title="暂无审计记录" description="登录、改设置、重置 token 后会出现在这里。" compact />}
                />
              </Panel>
            </div>
          ) : null}

          {dirtyCount > 0 ? (
            <div className="sys-savebar">
              <div className="sys-savebar-main">
                <span>已修改 <strong>{dirtyCount}</strong> 项</span>
                {restartNeeded ? (
                  <label className="checkline">
                    <input type="checkbox" checked={restartBots} onChange={(event) => setRestartBots(event.target.checked)} />
                    保存后重启受影响的机器人（约 1–2 秒，期间可能漏消息）
                  </label>
                ) : <span className="muted">这些项即时生效或下次启动生效，不需要重启机器人</span>}
              </div>
              <div className="row-actions">
                <button type="button" className="btn btn-ghost" onClick={() => { setDirty({}); setOpenText(''); }} disabled={saving}>放弃修改</button>
                <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving || saveBlocked}>保存</button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {actionError ? (
        <div className="note note-error" role="alert">
          <span className="note-title">操作失败</span>
          <span className="note-text">{actionError}</span>
        </div>
      ) : null}

      {dataDirOpen ? (
        <div className="overlay center" onMouseDown={(event) => { if (event.target === event.currentTarget && dataDirBusy === '') setDataDirOpen(false); }}>
          <div className="modal sys-migrate-modal" role="dialog" aria-modal="true" aria-label="迁移数据目录">
            <h2 className="modal-title">迁移数据目录</h2>
            <p className="modal-desc">
              dataDir 是启动项，不能在运行中切换。向导会把数据库（<code className="inline-code">VACUUM INTO</code>）和
              templates / reports / tts-media / backups / token 复制到新目录并校验；改 patch 重启后生效，旧目录保留。
            </p>
            <Field label="当前数据目录">
              <div className="mono sys-migrate-new">{systemInfo?.paths.dataDir || '—'}</div>
            </Field>
            <Field label="目标目录（不存在或空目录）" htmlFor="data-dir-target" help="路径不要在旧 dataDir 里面；已有非空目录会被拒绝。">
              <input
                id="data-dir-target"
                className="input mono"
                value={dataDirTarget}
                placeholder="/path/to/new-data"
                onChange={(event) => { setDataDirTarget(event.target.value); setDataDirPlan(null); setDataDirError(''); }}
              />
            </Field>
            <div className="row-actions sys-migrate-actions">
              <button type="button" className="btn btn-sm" onClick={() => void previewDataDir()} disabled={dataDirBusy !== ''}>
                {dataDirBusy === 'preview' ? '校验中…' : '校验目标'}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={!dataDirPlan || !dataDirPlan.ok || dataDirBusy !== '' || !dataDirPlan.dryRun}
                onClick={() => setConfirm({
                  title: '开始复制数据目录？',
                  message: '会在目标目录写入 buddy.db 与模板/备份/音频；不停止机器人，也不删除旧目录。复制完成后需要改 patch 并重启 dsh 才生效。',
                  tone: 'primary',
                  run: runDataDir,
                })}
              >
                {dataDirBusy === 'run' ? '复制中…' : '开始迁移'}
              </button>
            </div>
            {dataDirError ? <p className="field-error">{dataDirError}</p> : null}
            {dataDirPlan ? (
              <div className="sys-datadir-plan">
                <p>
                  数据库 {fmtBytes(dataDirPlan.dbBytes)}；token {dataDirPlan.tokenExists ? '将复制' : '不存在'}；
                  目录：{dataDirPlan.dirs.filter((item) => item.exists).map((item) => item.name + '(' + fmtBytes(item.bytes) + ')').join('、') || '无'}
                </p>
                {dataDirPlan.verification ? (
                  <p>
                    校验：{dataDirPlan.verification.integrity || (dataDirPlan.verification.ok ? 'ok' : '失败')}
                    {dataDirPlan.verification.tables ? '；bots=' + (dataDirPlan.verification.tables.bots ?? '—') + ' settings=' + (dataDirPlan.verification.tables.settings ?? '—') : ''}
                  </p>
                ) : null}
                {dataDirPlan.copied && dataDirPlan.copied.length > 0 ? <p>已复制：{dataDirPlan.copied.join('、')}</p> : null}
                <div className="sys-patch">
                  <CopyButton text={dataDirPlan.patch} display="复制 patch" />
                  <pre className="mono">{dataDirPlan.patch}</pre>
                </div>
                {!dataDirPlan.dryRun && dataDirPlan.ok ? (
                  <p className="field-help">把上面片段合并进 profile 的 cordis.patch.yml，重启 dsh；旧目录仍在，可回滚。</p>
                ) : null}
              </div>
            ) : null}
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setDataDirOpen(false)} disabled={dataDirBusy !== ''}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}

      {migrateOpen ? (
        <div className="overlay center" onMouseDown={(event) => { if (event.target === event.currentTarget && migrateBusy === '') setMigrateOpen(false); }}>
          <div className="modal sys-migrate-modal" role="dialog" aria-modal="true" aria-label="工作区迁移">
            <h2 className="modal-title">工作区迁移</h2>
            <p className="modal-desc">
              把旧工作区 <code className="inline-code">{'<旧根>/bots/*'}</code> 下的机器人搬到当前工作区。
              执行前会停掉相关机器人，完成后自动重启原来在运行的。
            </p>
            <Field label="旧工作区根" htmlFor="migrate-from" help="只处理这个根下 bots/ 里的机器人；默认从当前工作区之外的 bot 推断。">
              <input
                id="migrate-from"
                className="input mono"
                value={migrateFrom}
                placeholder="/path/to/old-workspace"
                onChange={(event) => { setMigrateFrom(event.target.value); setMigratePlan(null); }}
              />
            </Field>
            <Field label="新工作区根" help="跟随当前工作区设置，只读。">
              <div className="mono sys-migrate-new">{systemInfo?.workspace.root || '—'}</div>
            </Field>
            <Field label="迁移方式">
              <div className="segmented">
                <button
                  type="button"
                  className={'seg-btn' + (migrateMode === 'move' ? ' active' : '')}
                  onClick={() => { setMigrateMode('move'); setMigratePlan(null); }}
                >移动目录</button>
                <button
                  type="button"
                  className={'seg-btn' + (migrateMode === 'repoint' ? ' active' : '')}
                  onClick={() => { setMigrateMode('repoint'); setMigratePlan(null); }}
                >只改指向</button>
              </div>
              <p className="field-help">
                移动目录 = 把 <code className="inline-code">bots/&lt;id&gt;</code> 整个搬过去；只改指向 = 文件不动，
                只把数据库里的 cwd 指到新位置（适合你已经手动搬过文件）。
              </p>
            </Field>

            <div className="row-actions sys-migrate-actions">
              <button type="button" className="btn btn-sm" onClick={() => void previewMigrate()} disabled={migrateBusy !== ''}>
                {migrateBusy === 'preview' ? '预览中…' : '预览迁移计划'}
              </button>
            </div>

            {migrateError ? <p className="field-error">{migrateError}</p> : null}

            {migratePlan?.plan && migratePlan.plan.length > 0 ? (
              <div className="sys-migrate-list">
                {migratePlan.plan.map((item) => (
                  <div className="sys-migrate-row" key={item.botId}>
                    <span className="sys-migrate-name">{item.name}</span>
                    <span className="mono muted ellipsis" title={item.oldCwd}>{item.oldCwd}</span>
                    <span className="muted">→</span>
                    <span className="mono ellipsis" title={item.newCwd}>{item.newCwd}</span>
                    {item.conflict
                      ? <Badge tone="danger">目标已存在</Badge>
                      : !item.existsOld
                        ? <Badge tone="warn">源目录缺失</Badge>
                        : <Badge tone="ok">可迁移</Badge>}
                  </div>
                ))}
              </div>
            ) : null}

            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setMigrateOpen(false)} disabled={migrateBusy !== ''}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!migratePlan || !migratePlan.ok || migrateBusy !== ''}
                onClick={() => setConfirm({
                  title: '开始迁移？',
                  message: '会先停掉相关机器人，再移动目录/改指向；完成后重启原来在运行的机器人。建议先备份数据目录。',
                  tone: 'primary',
                  run: executeMigrate,
                })}
              >
                {migrateBusy === 'execute' ? '迁移中…' : '开始迁移'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title || ''}
        message={confirm?.message || ''}
        tone={confirm?.tone}
        busy={busy !== ''}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const task = confirm?.run;
          setConfirm(null);
          if (task) void task();
        }}
      />

      {dirOpen ? (
        <div className="overlay center" onMouseDown={(event) => { if (event.target === event.currentTarget) setDirOpen(false); }}>
          <div className="modal sys-dir-modal" role="dialog" aria-modal="true" aria-label="选择工作区目录">
            <h2 className="modal-title">选择工作区目录</h2>
            <p className="mono sys-dir-path">{dirListing?.path || '加载中…'}</p>
            <div className="sys-dir-roots">
              {(dirListing?.roots ?? []).map((root) => (
                <button key={root.id} type="button" className="btn btn-sm btn-ghost" onClick={() => void openDirs(root.path)}>{root.label}</button>
              ))}
            </div>
            {dirError ? <p className="field-error">{dirError}</p> : null}
            <div className="sys-dir-list">
              {dirLoading ? <span className="skeleton skeleton-block" /> : null}
              {!dirLoading && dirListing?.parent ? (
                <button type="button" className="sys-dir-row" onClick={() => void openDirs(dirListing.parent as string)}>..</button>
              ) : null}
              {!dirLoading ? (dirListing?.entries ?? []).map((entry) => (
                <button key={entry.path} type="button" className="sys-dir-row" onClick={() => void openDirs(entry.path)}>
                  <span>{entry.name}</span><span className="muted mono">/</span>
                </button>
              )) : null}
              {!dirLoading && (dirListing?.entries ?? []).length === 0 ? <p className="muted">没有子目录</p> : null}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setDirOpen(false)}>取消</button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!dirListing}
                onClick={() => {
                  const listing = dirListing;
                  if (listing) setDirty((prev) => ({ ...prev, workspaceRoot: listing.path }));
                  setDirOpen(false);
                }}
              >选择此目录</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
