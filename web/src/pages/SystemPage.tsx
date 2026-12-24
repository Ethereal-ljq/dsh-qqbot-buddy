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
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { Field } from '../components/Field';
import { PageHeader } from '../components/PageHeader';
import { FloatingSaveBar } from '../components/FloatingSaveBar';
import { SchemaForm } from '../components/SchemaForm';
import { Badge } from '../components/Status';
import { Tabs } from '../components/Tabs';
import { ThemeSwitch } from '../components/ThemeSwitch';
import { setDensity, setThemeMode, useDensity, useThemeMode } from '../state/theme';
import { fmtBytes, fmtDuration, fmtNumber, fmtTimeSmart } from '../lib/format';
import { pathsToPatch } from '../lib/objects';
import { currentQuery, navigate } from '../router';
import { useDraftGuard } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

type SystemTab = 'runtime' | 'appearance' | 'conversation' | 'security' | 'data';

const helpText: Record<string, string> = {
  'web.grouping': '调整 DSH Web 侧栏的分组，不改变文件目录。已有会话需要单独同步。',
  'workspace.perPeer': '每个群聊和私聊使用自己的子目录。关闭后保留旧目录。',
  autoStart: '关闭后，需要从机器人主页手动启动。',
};

function accessLabel(mode?: string, count = 0) {
  if (mode === 'open') return '全部放行';
  if (mode === 'disabled') return '全部拒绝';
  return mode === 'allowlist' ? '白名单 ' + count + ' 项' : '待同步';
}

const TABS: Array<{ id: SystemTab; label: string }> = [
  { id: 'runtime', label: '常规与工作区' },
  { id: 'appearance', label: '外观' },
  { id: 'conversation', label: '对话与限流' },
  { id: 'security', label: '安全与访问' },
  { id: 'data', label: '存储与维护' },
];

/** 在常规与工作区 SchemaForm 中排除由专用控件或「运行日志」页承接的键，避免重复。 */
const RUNTIME_EXCLUDED_KEYS = new Set(['workspaceRoot', 'debug', 'log.level']);

function initialSystemTab(): SystemTab {
  const value = currentQuery().get('tab');
  if (value === 'runtime' || value === 'appearance' || value === 'conversation' || value === 'security' || value === 'data') return value;
  if (value === 'access' || value === 'console') return 'security';
  return 'runtime';
}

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

function Appearance() {
  const density = useDensity();
  const mode = useThemeMode();
  return (
    <Panel title="外观"
      tools={<button type="button" className="btn btn-ghost" disabled={density === 'standard' && mode === 'auto'}
        onClick={() => { setThemeMode('auto'); setDensity('standard'); }}>恢复默认</button>}>
      <div className="appearance-row">
        <div><strong>界面主题</strong><p>跟随系统时，页面会自动切换深浅色。</p></div>
        <ThemeSwitch showLabels />
      </div>
      <div className="appearance-row">
        <div><strong>布局密度</strong><p>紧凑模式缩小控件和间距，保留原有字号。手机上保留按钮大小。</p></div>
        <div className="theme-switch" role="group" aria-label="布局密度">
          {(['standard', 'compact'] as const).map(value => (
            <button key={value} type="button" aria-pressed={density === value} onClick={() => setDensity(value)}>
              <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <path d={value === 'standard' ? 'M2 3h14 M2 9h14 M2 15h14' : 'M2 3h14 M2 7h14 M2 11h14 M2 15h14'} />
              </svg>
              {value === 'standard' ? '标准 100%' : '紧凑 90%'}
            </button>
          ))}
        </div>
      </div>
    </Panel>
  );
}

export function SystemPage() {
  const { notify,bots } = useApp();
  const info = useApi((signal) => api.systemInfo(signal), []);
  const settings = useApi((signal) => api.systemSettings(signal), []);
  const backups = useApi((signal) => api.listBackups(signal), []);

  const [tab, setTab] = useState<SystemTab>(initialSystemTab);
  const [query, setQuery] = useState('');
  const [dirty, setDirty] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [restartBots, setRestartBots] = useState(true);
  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');
  const [tokenReveal, setTokenReveal] = useState<{ token: string; tokenFile: string } | null>(null);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [pwdCurrent, setPwdCurrent] = useState('');
  const [pwdNext, setPwdNext] = useState('');
  const [pwdConfirm, setPwdConfirm] = useState('');
  const [pwdVisible, setPwdVisible] = useState(false);
  const [pwdError, setPwdError] = useState('');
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
  const [dataDirOpen, setDataDirOpen] = useState(false);
  const [dataDirTarget, setDataDirTarget] = useState('');
  const [dataDirPlan, setDataDirPlan] = useState<DataDirMigrationResult | null>(null);
  const [dataDirBusy, setDataDirBusy] = useState('');
  const [dataDirError, setDataDirError] = useState('');
  const [consoleMovedTo, setConsoleMovedTo] = useState('');

  const payload: SystemSettingsPayload | null = settings.data;
  const systemInfo: SystemInfo | null = info.data;
  const dirtyCount = Object.keys(dirty).length;
  useDraftGuard(dirtyCount > 0, '全局系统设置');

  const itemsBySection = useMemo(() => {
    const map = new Map<string, SchemaItem[]>();
    for (const item of payload?.items ?? []) {
      const id = item.section || 'other';
      const list = map.get(id) ?? [];
      list.push({ ...item, help: helpText[item.key] ?? item.help, source: payload?.sources?.[item.key] ?? item.source, apply: item.apply });
      map.set(id, list);
    }
    return map;
  }, [payload]);

  const flatValues = { ...(payload?.values ?? {}), ...dirty };
  const nestedValues = pathsToPatch(flatValues);

  const restartNeeded = (payload?.items ?? []).some((item) => dirty[item.key] !== undefined && item.apply === 'bot-restart');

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
      const result = await api.resetSystemSettings([key]).catch(err=>{
        if(toApiError(err).code==='confirm_required'&&window.prompt('恢复将开放系统准入，涉及 '+bots.length+' 台机器人。输入 OPEN 确认')==='OPEN')
          return api.resetSystemSettings([key],{confirm:'OPEN'});
        throw err;
      });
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
    setSaving(true);
    setActionError('');
    try {
      const result = await api.saveSystemSettings(dirty, {
        restartBots: restartNeeded ? restartBots : false,
      });
      setDirty({});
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
        setTab('security');
        notify('error', '还需要二次确认', '在「安全与访问」输入 OPEN 后再保存');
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

  const submitPassword = async () => {
    const hasPwd = Boolean(systemInfo?.console.hasPassword);
    if (hasPwd && pwdCurrent.trim() === '') {
      setPwdError('请输入当前密码（或本机恢复令牌）。');
      return;
    }
    if (pwdNext.length < 6) {
      setPwdError('新密码长度至少 6 位。');
      return;
    }
    if (pwdNext !== pwdConfirm) {
      setPwdError('两次输入的新密码不一致。');
      return;
    }
    setBusy('password-save');
    setPwdError('');
    setActionError('');
    try {
      await api.changePassword({
        currentPassword: hasPwd ? pwdCurrent : undefined,
        newPassword: pwdNext,
        confirmPassword: pwdConfirm,
      });
      setPwdCurrent('');
      setPwdNext('');
      setPwdConfirm('');
      setPwdOpen(false);
      notify('ok', hasPwd ? '控制台登录密码已修改' : '控制台登录密码已设置', '当前浏览器保持登录，其他旧会话已注销');
      reloadAll();
    } catch (err) {
      const error = toApiError(err);
      setPwdError(error.message);
    } finally {
      setBusy('');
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

  const doImport = async (data:Record<string,unknown>) => {
    setBusy('import');
    setActionError('');
    try {
      const result = await api.importSnapshot(data).catch(err=>{
        if(toApiError(err).code==='confirm_required'&&window.prompt('导入将开放系统准入，涉及 '+bots.length+' 台机器人。输入 OPEN 确认')==='OPEN')
          return api.importSnapshot(data,'OPEN');
        throw err;
      });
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
      setConfirm({
        title: '导入配置快照？',
        message: '会覆盖快照里包含的全局设置与默认配置模板（不含机器人/配置档及各机器人独立白名单）。工作区若被改变会立即生效。',
        tone: 'primary',
        run: () => doImport(data),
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

  const runtimeSchemaItems = useMemo(
    () => (itemsBySection.get('system.runtime') ?? []).filter((item) => !RUNTIME_EXCLUDED_KEYS.has(item.key)),
    [itemsBySection],
  );
  const workspaceSource = payload?.sources?.workspaceRoot;
  const workspaceDraftValue = String(dirty.workspaceRoot !== undefined ? dirty.workspaceRoot : (payload?.values?.workspaceRoot ?? ''));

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

  const sectionTabs: Record<string, SystemTab> = {
    'system.runtime': 'runtime', 'system.conversation': 'conversation',
    'system.access': 'security', 'system.console': 'security', 'system.data': 'data',
  };
  const keyword = query.trim().toLowerCase();
  const searchable = (payload?.items ?? []).filter(item =>
    item.section && sectionTabs[item.section] && !['debug', 'log.level'].includes(item.key));
  const results = keyword ? searchable.filter(item =>
    [item.label, item.key, item.help, helpText[item.key]].some(text => text?.toLowerCase().includes(keyword))) : [];
  const matchAppearance = keyword && '外观 界面主题 浅色 深色 跟随系统 布局密度 标准 100% 紧凑 90% 间距'.includes(keyword);
  const matchCount = results.length + (matchAppearance ? 1 : 0);
  function showAppearance() {
    setQuery('');
    setTab('appearance');
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.appearance-row button[aria-pressed="true"]')?.focus());
  }
  const tabs = TABS.map(entry => ({
    ...entry, count: searchable.filter(item => sectionTabs[item.section!] === entry.id && item.key in dirty).length || undefined,
  }));
  function reveal(item: SchemaItem) {
    setTab(sectionTabs[item.section!]);
    setQuery('');
    requestAnimationFrame(() => {
      const label = document.querySelector<HTMLLabelElement>('label[for="schema-' + CSS.escape(item.key) + '"]');
      const row = label?.closest('.field') ?? document.getElementById('schema-' + item.key);
      row?.scrollIntoView({ block: 'center' });
      const control = row?.matches('input') ? row : row?.querySelector<HTMLElement>('.switch, input, select, textarea, .seg-btn');
      if (control instanceof HTMLElement) control.focus({ preventScroll: true });
    });
  }
  return (
    <div className="page preferences system-settings">
      <PageHeader
        title="系统设置"
        description={tab === 'appearance' ? '外观更改立即生效，只保存在当前浏览器。' : 'QQ 访问可以按机器人设置，外观仅影响当前浏览器，其余设置适用于整机。'}
        actions={<>
          <input className="input settings-search" data-search-input type="search" placeholder="查找设置，如白名单、备份" aria-label="查找系统设置"
            value={query} onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') setQuery('');
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                if (matchAppearance) showAppearance();
                else if (results.length) reveal(results[0]);
              }
            }} />
          <button type="button" className="btn btn-ghost" onClick={reloadAll} disabled={settings.loading || info.loading}>刷新</button>
        </>}
      />
      {keyword && <section className="panel settings-matches">
        <p role="status">{matchCount ? '找到 ' + matchCount + ' 项设置' : '没有匹配项，请换一个关键词。'}</p>
        {matchAppearance && <button type="button" onClick={showAppearance}><span>界面主题与布局密度</span><span>外观 ›</span></button>}
        {results.map(item => <button type="button" key={item.key} onClick={() => reveal(item)}>
          <span>{item.label || item.key}</span><span>{TABS.find(t => t.id === sectionTabs[item.section!])?.label} ›</span>
        </button>)}
      </section>}
      {error ? <ErrorNote error={error} onRetry={reloadAll} /> : null}

      {loading ? <section className="panel"><div className="panel-pad"><span className="skeleton skeleton-block" /></div></section> : null}

      {payload ? (
        <>
          <div className="settings-workspace">
            <Tabs items={tabs} value={tab} onChange={id => { setQuery(''); setTab(id as SystemTab); window.scrollTo(0, 0); }} />
            <div className="settings-content">

          {payload.warnings && payload.warnings.length > 0 ? (
            <div className="note note-warn">
              <span className="note-title">启动时有回落</span>
              <span className="note-text">{payload.warnings.join('；')}</span>
            </div>
          ) : null}

          {tab === 'appearance' && <Appearance />}
          {tab === 'runtime' ? (
            <div className="sys-stack">
              <Panel
                title="工作区目录"
                desc="设置新机器人的工作目录。已有机器人继续使用原目录。"
                tools={(
                  <div className="row-actions">
                    <Badge tone={workspaceSource === 'console' ? 'info' : 'idle'}>
                      {workspaceSource === 'console' ? '来源：控制台' : '来源：启动配置'}
                    </Badge>
                    <Badge tone="ok">即时</Badge>
                  </div>
                )}
              >
                <div className="sys-path-row">
                  <input
                    className="input mono"
                    id="schema-workspaceRoot" aria-label="工作区目录"
                    value={workspaceDraftValue}
                    placeholder={systemInfo?.workspace.dshCwd || '留空 = dsh 启动目录'}
                    disabled={saving}
                    onChange={(event) => onChange('workspaceRoot', event.target.value)}
                  />
                  <button type="button" className="btn btn-sm" onClick={() => void openDirs(workspaceDraftValue || systemInfo?.workspace.root)}>
                    浏览…
                  </button>
                  {workspaceSource === 'console' ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={busy !== '' || saving}
                      onClick={() => void restoreSetting('workspaceRoot')}
                    >恢复启动配置</button>
                  ) : null}
                </div>
                <details className="settings-info">
                  <summary>查看生效路径与运行信息</summary>
                  <dl className="kv sys-kv-spaced">
                  <Kv label="控制台版本">{systemInfo?.version || '—'}</Kv>
                  <Kv label="运行时长">{systemInfo ? fmtDuration(systemInfo.uptimeMs) : '—'}</Kv>
                  <Kv label="当前工作区"><span className="mono">{systemInfo?.workspace.root || '—'}</span></Kv>
                  <Kv label="新机器人落点"><span className="mono">{systemInfo?.workspace.botPattern || '—'}</span></Kv>
                  <Kv label="dsh 启动目录"><span className="mono">{systemInfo?.workspace.dshCwd || '—'}</span></Kv>
                  </dl>
                </details>
                <dl className="kv sys-kv-spaced">
                  <Kv label="工作区权限">
                    {systemInfo?.workspace.outsideDsh
                      ? <Badge tone="warn">目录在宿主工作区外，写文件需要 danger-full-access 权限</Badge>
                      : <Badge tone="ok">目录位于宿主工作区内，可写入</Badge>}
                  </Kv>
                </dl>
              </Panel>

              <Panel
                title="启动、时区与会话组织"
                tools={(
                  <div className="row-actions">
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => navigate('/logs')}>
                      日志级别设置 →
                    </button>
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => navigate('/profiles?tab=defaults')}>
                      新建默认配置模板 →
                    </button>
                  </div>
                )}
              >
                <SchemaForm
                  payload={{ sections: payload.sections, items: runtimeSchemaItems }}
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

          {tab === 'security' ? (
            <div className="sys-stack">
              <Panel
                title="群聊与私聊访问控制（已按机器人独立管理）"
                desc="QQ 机器人 API 的群聊 / 用户 OpenID 按 AppID 独立加密，因此准入名单已彻底迁移到各机器人的「群聊与私聊」工作台，且支持 0 秒热生效。"
                tools={(
                  <div className="row-actions">
                    <button type="button" className="btn btn-sm" onClick={() => navigate('/logs?tab=diag')}>
                      访问拦截记录{systemInfo && systemInfo.accessDenied.length > 0 ? ' (' + systemInfo.accessDenied.length + ')' : ''} →
                    </button>
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => navigate('/conversations')}>
                      前往「群聊与私聊」管理 →
                    </button>
                  </div>
                )}
              >
                {systemInfo?.access.perBot && systemInfo.access.perBot.length > 0 ? (
                  <dl className="kv">
                    {systemInfo.access.perBot.map((entry) => (
                      <Kv key={entry.botId} label={entry.botName}>
                        <div className="row-actions" style={{ justifyContent: 'space-between', width: '100%' }}>
                          <span className="cell-inline">
                            <Badge tone={entry.groupMode === 'open' ? 'danger' : 'idle'}>
                              群聊 {accessLabel(entry.groupMode, entry.groupCount)}
                            </Badge>
                            <Badge tone={entry.c2cMode === 'open' ? 'danger' : 'idle'}>
                              私聊 {accessLabel(entry.c2cMode, entry.c2cCount)}
                            </Badge>
                          </span>
                          <a className="btn btn-sm btn-ghost" href={'#/conversations?bot=' + encodeURIComponent(entry.botId)}>
                            管理白名单 →
                          </a>
                        </div>
                      </Kv>
                    ))}
                  </dl>
                ) : (
                  <p className="field-help">暂无已创建的机器人。</p>
                )}
              </Panel>

              {consoleMovedTo ? (
                <div className="note note-ok">
                  <span className="note-title">控制台已切换</span>
                  <span className="note-text">
                    新地址：<a href={consoleMovedTo} target="_blank" rel="noreferrer">{consoleMovedTo}</a>
                    （当前页面在旧端口，稍后会断开，点链接或刷新新地址）
                  </span>
                </div>
              ) : null}

              <Panel title="控制台访问安全" desc="监听地址/端口支持在线热切换，登录会话有效期只影响后续新会话。">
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
                <dl className="kv sys-kv-spaced">
                  <Kv label="当前状态">{systemInfo?.console.enabled ? <Badge tone="ok">已启用</Badge> : <Badge tone="idle">未启用</Badge>}</Kv>
                  <Kv label="登录密码">{systemInfo?.console.hasPassword
                    ? <Badge tone="ok">已设置</Badge>
                    : <Badge tone="warn">未设置（建议设置密码）</Badge>}</Kv>
                  <Kv label="监听地址"><span className="mono">{systemInfo?.console.url || ((systemInfo?.console.host || '') + ':' + (systemInfo?.console.port ?? ''))}</span></Kv>
                  <Kv label="网络暴露">{systemInfo?.console.nonLoopback
                    ? <Badge tone="danger">非回环地址：请确保网络可信并设置强密码</Badge>
                    : <Badge tone="ok">仅本机回环</Badge>}</Kv>
                  <Kv label="恢复令牌文件"><span className="mono ellipsis" title={systemInfo?.console.tokenFile}>{systemInfo?.console.tokenFile || '—'}</span>
                    {systemInfo?.console.tokenFileExists ? <Badge tone="ok">存在</Badge> : <Badge tone="warn">缺失</Badge>}</Kv>
                </dl>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => { setPwdOpen((open) => !open); setPwdError(''); }}
                  >
                    {systemInfo?.console.hasPassword ? '修改登录密码' : '设置登录密码'}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => void revealToken()} disabled={busy === 'token-read'}>查看恢复令牌</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirm({
                    title: '重置本机恢复令牌？',
                    message: '会生成新恢复令牌、写入 token 文件，并注销全部控制台会话（已设置的登录密码保留不变）。',
                    run: async () => {
                      const result = await runAction('console-rotate-token', '重置恢复令牌');
                      if (result && typeof result.token === 'string') {
                        setTokenReveal({ token: result.token, tokenFile: String(result.tokenFile || systemInfo?.console.tokenFile || '') });
                      }
                    },
                  })}>重置恢复令牌…</button>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConfirm({
                    title: '吊销全部控制台会话？',
                    message: '所有已登录的浏览器都会退出（密码与恢复令牌不变，可重新登录）。',
                    run: async () => {
                      await runAction('console-revoke-sessions', '吊销会话');
                      notify('ok', '已吊销全部控制台会话');
                    },
                  })}>吊销全部会话…</button>
                </div>
              </Panel>

              {pwdOpen ? (
                <Panel
                  title={systemInfo?.console.hasPassword ? '修改控制台登录密码' : '设置控制台登录密码'}
                  desc="密码仅以 scrypt 哈希存于数据库，绝不写入明文文件；保存后会注销其他浏览器的旧会话。"
                >
                  <div className="sys-password-form">
                    {systemInfo?.console.hasPassword ? (
                      <div className="sys-password-field">
                        <label className="field-label" htmlFor="sys-pwd-current">当前密码（或本机恢复令牌）</label>
                        <input
                          id="sys-pwd-current"
                          className="input"
                          type={pwdVisible ? 'text' : 'password'}
                          value={pwdCurrent}
                          autoComplete="current-password"
                          placeholder="输入当前密码或恢复令牌"
                          onChange={(event) => setPwdCurrent(event.target.value)}
                        />
                      </div>
                    ) : null}
                    <div className="sys-password-field">
                      <label className="field-label" htmlFor="sys-pwd-next">新密码（至少 6 位）</label>
                      <input
                        id="sys-pwd-next"
                        className="input"
                        type={pwdVisible ? 'text' : 'password'}
                        value={pwdNext}
                        autoComplete="new-password"
                        placeholder="输入新密码"
                        onChange={(event) => setPwdNext(event.target.value)}
                      />
                    </div>
                    <div className="sys-password-field">
                      <label className="field-label" htmlFor="sys-pwd-confirm">确认新密码</label>
                      <input
                        id="sys-pwd-confirm"
                        className="input"
                        type={pwdVisible ? 'text' : 'password'}
                        value={pwdConfirm}
                        autoComplete="new-password"
                        placeholder="再次输入新密码"
                        onChange={(event) => setPwdConfirm(event.target.value)}
                      />
                    </div>
                    {pwdError ? <p className="field-error" role="alert">{pwdError}</p> : null}
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busy === 'password-save'}
                        onClick={() => void submitPassword()}
                      >
                        {busy === 'password-save' ? '保存中…' : '保存密码'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => setPwdVisible((v) => !v)}
                      >
                        {pwdVisible ? '隐藏明文' : '显示明文'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => { setPwdOpen(false); setPwdError(''); setPwdCurrent(''); setPwdNext(''); setPwdConfirm(''); }}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                </Panel>
              ) : null}

              {tokenReveal ? (
                <Panel title="当前本机恢复令牌" desc="用于忘记密码兜底登录或本机 CLI 脚本，等价于管理员凭据；不要截图外发或提交到 git。">
                  <div className="sys-token">
                    <CopyButton text={tokenReveal.token} display={tokenReveal.token} />
                  </div>
                  <p className="field-help mono">文件：{tokenReveal.tokenFile || '—'}</p>
                  <div className="row-actions">
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setTokenReveal(null)}>收起</button>
                  </div>
                </Panel>
              ) : null}
            </div>
          ) : null}

          {tab === 'data' ? (
            <div className="sys-stack">
              <Panel title="数据目录" desc="运行数据（DB / 日志 / token）；改目录属于启动项，需要重启 dsh。">
                <dl className="kv">
                  <Kv label="数据目录"><span className="mono ellipsis" title={systemInfo?.paths.dataDir}>{systemInfo?.paths.dataDir || '—'}</span></Kv>
                  <Kv label="数据库大小">{systemInfo ? fmtBytes(systemInfo.db.totalBytes) : '—'}</Kv>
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

              <Panel title="保留与自动备份策略" desc="媒体缓存、审计日志的保留期，以及数据库每日自动备份策略。">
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
              </Panel>

              <Panel title="运维操作" desc="按日常维护、备份快照与停机迁移分层，降低误操作风险。">
                <div className="sys-action-groups">
                  <div className="sys-action-group">
                    <span className="sys-action-label">日常维护</span>
                    <div className="row-actions">
                      <button type="button" className="btn btn-sm" onClick={() => setConfirm({
                        title: '立即清理过期媒体？',
                        message: '按当前「媒体缓存保留」删除各机器人 media/ 下的过期文件；0 小时表示永不清理，此时不会删除。',
                        tone: 'primary',
                        run: async () => {
                          const result = await runAction('system-clean-media', '清理媒体');
                          if (result) notify('ok', '已清理 ' + (result.removed ?? 0) + ' 个媒体文件');
                        },
                      })}>清理过期媒体…</button>
                      <button type="button" className="btn btn-sm" onClick={() => setConfirm({
                        title: '立即清理过期审计？',
                        message: '删除超过「审计日志保留」天数的记录；删除后不可恢复。',
                        tone: 'primary',
                        run: async () => {
                          const result = await runAction('system-clean-audit', '清理审计');
                          if (result) notify('ok', '已清理 ' + (result.removed ?? 0) + ' 条审计记录');
                        },
                      })}>清理过期审计…</button>
                      <button type="button" className="btn btn-sm" onClick={() => setConfirm({
                        title: '执行 VACUUM？',
                        message: '整理数据库文件、回收空间；执行期间控制台写入可能短暂阻塞。建议先备份。',
                        tone: 'primary',
                        run: vacuumDb,
                      })} disabled={busy !== ''}>整理数据库 (VACUUM)…</button>
                    </div>
                  </div>

                  <div className="sys-action-group">
                    <span className="sys-action-label">备份与配置快照</span>
                    <div className="row-actions">
                      <button type="button" className="btn btn-sm btn-primary" onClick={() => setConfirm({
                        title: '备份数据库？',
                        message: '用 VACUUM INTO 生成一致性快照到 <dataDir>/backups/。备份只含 SQLite 数据，不含 bot 工作区里的 persona.md / media / stickers。',
                        tone: 'primary',
                        run: createBackup,
                      })} disabled={busy !== ''}>立即备份数据库…</button>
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
                    </div>
                  </div>

                  <div className="sys-action-group">
                    <span className="sys-action-label">停机迁移</span>
                    <div className="row-actions">
                      <button type="button" className="btn btn-sm btn-ghost" onClick={openDataDir} disabled={busy !== ''}>
                        迁移数据目录 (dataDir)…
                      </button>
                      <span className="muted">复制并校验数据目录，修改 cordis.patch.yml 并重启 dsh 后生效。</span>
                    </div>
                  </div>
                </div>
              </Panel>

              <Panel
                title="最近备份"
                desc={backups.data?.dir ? '目录：' + backups.data.dir : '备份目录尚未创建；点上方「立即备份数据库…」生成第一个。'}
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

            </div>
          </div>
          <FloatingSaveBar
            visible={dirtyCount > 0}
            className="sys-savebar"
            summary={<>已修改 <strong>{dirtyCount}</strong> 项系统设置</>}
            extra={restartNeeded ? (
              <label className="checkline">
                <input type="checkbox" checked={restartBots} onChange={(event) => setRestartBots(event.target.checked)} />
                保存后重启受影响的机器人（约 1–2 秒，期间可能漏消息）
              </label>
            ) : (
              <span>这些项即时生效或下次启动生效，不需要重启机器人</span>
            )}
            saving={saving}
            saveLabel="保存修改"
            onDiscard={() => setDirty({})}
            onSave={() => void save()}
          />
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
            <Field label="迁移方式" htmlFor="sys-migrate-mode">
              <select id="sys-migrate-mode" className="input" value={migrateMode} onChange={event => {
                setMigrateMode(event.target.value === 'move' ? 'move' : 'repoint');
                setMigratePlan(null);
              }}>
                <option value="move">移动目录</option>
                <option value="repoint">只改指向</option>
              </select>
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
