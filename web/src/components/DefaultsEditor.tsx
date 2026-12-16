/**
 * components/DefaultsEditor —— 系统设置里的「默认配置」。
 *
 * 语义：默认配置只是**新建机器人 / 新建配置档时的种子**，不参与 getEffectiveSettings()，
 * 所以改这里不会影响已有机器人；需要影响已有机器人时走「应用到现有配置档」（默认 dryRun）。
 */
import { useMemo, useState } from 'react';

import { api, toApiError } from '../api/client';
import type { ApplyDefaultsResult, SchemaItem, SystemDefaultsPayload } from '../api/types';
import { ConfirmDialog } from './ConfirmDialog';
import { EmptyState } from './EmptyState';
import { ErrorNote } from './ErrorNote';
import { SchemaForm } from './SchemaForm';
import { modelPairError } from '../lib/modelFields';
import { Tabs } from './Tabs';
import { pathsToPatch } from '../lib/objects';
import { useDraftGuard } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

export function DefaultsEditor() {
  const { notify } = useApp();
  const defaults = useApi((signal) => api.systemDefaults(signal), []);
  const [group, setGroup] = useState('');
  const [dirty, setDirty] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [resetOpen, setResetOpen] = useState(false);
  const [preview, setPreview] = useState<ApplyDefaultsResult | null>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyBotId, setCopyBotId] = useState('');
  const [copyBusy, setCopyBusy] = useState(false);
  const bots = useApi((signal) => api.listBots(signal), []);

  const payload: SystemDefaultsPayload | null = defaults.data;
  const groups = payload?.groups ?? [];
  const activeGroup = groups.find((item) => item.id === group) ?? groups[0] ?? null;
  const activeGroupId = activeGroup?.id ?? '';

  const itemsBySection = useMemo(() => {
    const map = new Map<string, SchemaItem[]>();
    for (const item of payload?.items ?? []) {
      const id = item.section || 'other';
      const list = map.get(id) ?? [];
      list.push(item);
      map.set(id, list);
    }
    return map;
  }, [payload]);

  const sections = useMemo(
    () => (payload?.sections ?? []).filter((section) => section.group === activeGroupId),
    [payload, activeGroupId],
  );

  const dirtyCount = Object.keys(dirty).length;
  useDraftGuard(dirtyCount > 0, '新建默认模板');
  const values = pathsToPatch({ ...(payload?.values ?? {}), ...dirty });

  const onChange = (key: string, value: unknown) => {
    setDirty((prev) => ({ ...prev, [key]: value }));
  };

  const copyFromProfile = async () => {
    if (copyBotId === '') {
      notify('error', '请选择要复制的机器人');
      return;
    }
    setCopyBusy(true);
    setError('');
    try {
      const result = await api.copyDefaultsFromProfile({ botId: copyBotId });
      setCopyOpen(false);
      setDirty({});
      defaults.reload();
      notify('ok', '已复制为默认配置', result.note || ('覆盖 ' + result.leaves + ' 个键；只影响之后新建的机器人/配置档'));
    } catch (err) {
      const apiError = toApiError(err);
      setError(apiError.message);
      notify('error', '复制失败', apiError.message);
    } finally {
      setCopyBusy(false);
    }
  };

  const save = async () => {
    if (dirtyCount === 0 || saving) return;
    const issue = modelPairError(values, dirty);
    if (issue) return notify('error', issue);
    setSaving(true);
    setError('');
    try {
      const result = await api.saveSystemDefaults(dirty);
      setDirty({});
      defaults.reload();
      notify('ok', '已保存默认配置', '覆盖 ' + result.leaves + ' 个键；只影响之后新建的机器人/配置档');
      if (Array.isArray(result.warnings) && result.warnings.length > 0) {
        notify('info', '有 ' + result.warnings.length + ' 条提示', result.warnings[0]);
      }
    } catch (err) {
      const apiError = toApiError(err);
      setError(apiError.message);
      notify('error', '保存默认配置失败', apiError.message);
    } finally {
      setSaving(false);
    }
  };

  const previewApply = async () => {
    setBusy('preview');
    setError('');
    try {
      const result = await api.applySystemDefaults({ dryRun: true });
      if (result.totalChanges === 0) {
        notify('info', '没有需要应用的差异', '现有配置档已经和默认配置一致');
        return;
      }
      setPreview(result);
    } catch (err) {
      const apiError = toApiError(err);
      setError(apiError.message);
      notify('error', '预览失败', apiError.message);
    } finally {
      setBusy('');
    }
  };

  const applyReal = async () => {
    setBusy('apply');
    setError('');
    try {
      const result = await api.applySystemDefaults({ dryRun: false });
      setPreview(null);
      const touched = result.results.filter((item) => item.changes.length > 0).length;
      notify('ok', '已应用到 ' + touched + ' 个配置档', '共 ' + result.totalChanges + ' 处变化');
    } catch (err) {
      const apiError = toApiError(err);
      setError(apiError.message);
      notify('error', '应用失败', apiError.message);
    } finally {
      setBusy('');
    }
  };

  const reset = async () => {
    setBusy('reset');
    setError('');
    try {
      const result = await api.resetSystemDefaults();
      setDirty({});
      defaults.reload();
      notify('ok', '默认配置已重置', result.leaves === 0 ? '已回到内置默认' : '仍有 ' + result.leaves + ' 个覆盖键');
    } catch (err) {
      const apiError = toApiError(err);
      setError(apiError.message);
      notify('error', '重置失败', apiError.message);
    } finally {
      setBusy('');
      setResetOpen(false);
    }
  };

  if (defaults.error) {
    return <ErrorNote error={defaults.error} onRetry={defaults.reload} />;
  }

  if (!payload) {
    return <section className="panel"><div className="panel-pad"><span className="skeleton skeleton-block" /></div></section>;
  }

  return (
    <section className="panel">
      <header className="panel-head">
        <div>
          <h2 className="panel-title">默认配置</h2>
          <p className="panel-desc">
            新建机器人与新建配置档的种子。当前覆盖 <strong>{payload.leaves}</strong> 个键；
            未覆盖的键继续跟随代码默认。
          </p>
        </div>
        <div className="panel-tools">
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setCopyOpen(true)} disabled={busy !== '' || saving}>
            从机器人复制…
          </button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => void previewApply()} disabled={busy !== '' || saving}>
            {busy === 'preview' ? '预览中…' : '应用到现有配置档…'}
          </button>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setResetOpen(true)} disabled={busy !== '' || saving || payload.leaves === 0}>
            重置为内置默认
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void save()} disabled={dirtyCount === 0 || saving || busy !== ''}>
            {saving ? '保存中…' : dirtyCount > 0 ? '保存 ' + dirtyCount + ' 项' : '已保存'}
          </button>
        </div>
      </header>
      <div className="panel-pad">
        <div className="note note-pending">
          <span className="note-title">只影响新建</span>
          <span className="note-text">
            这里保存的是模板：新建机器人 / 新配置档时才复制。已有机器人不会因为改这里而变化；
            需要同步时点「应用到现有配置档…」，会先给出差异预览再写入。
          </span>
        </div>

        {error ? (
          <div className="note note-error" role="alert">
            <span className="note-title">操作失败</span>
            <span className="note-text">{error}</span>
          </div>
        ) : null}

        {groups.length > 1 ? (
          <div className="defaults-tabs">
            <Tabs
              items={groups.map((item) => ({ id: item.id, label: item.label }))}
              value={activeGroupId}
              onChange={setGroup}
            />
          </div>
        ) : null}

        {sections.length === 0 ? (
          <EmptyState title="没有可编辑的默认项" description="schema 里没有 profile 级设置项。" compact />
        ) : sections.map((section) => (
          <section className="schema-section" key={section.id}>
            <header className="schema-section-head">
              <h2 className="schema-section-title">{section.label}</h2>
              {section.desc ? <p className="schema-section-desc">{section.desc}</p> : null}
            </header>
            <SchemaForm
              payload={{ sections: payload.sections, items: itemsBySection.get(section.id) ?? [] }}
              values={values}
              dirty={dirty}
              onChange={onChange}
              scopes={['profile']}
              showScope={false}
              sectionId={section.id}
              disabled={saving}
            />
          </section>
        ))}

        {dirtyCount > 0 ? (
          <div className="row-actions defaults-actions">
            <span className="muted">已修改 {dirtyCount} 项（保存后只影响之后新建的机器人/配置档）</span>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDirty({})} disabled={saving}>放弃修改</button>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => void save()} disabled={saving}>保存</button>
          </div>
        ) : null}
      </div>

      <ConfirmDialog
        open={resetOpen}
        title="重置默认配置？"
        message="清空模板里的全部覆盖键，之后新建的机器人/配置档回到内置默认。已有机器人不受影响。"
        confirmLabel="重置"
        busy={busy === 'reset'}
        onCancel={() => setResetOpen(false)}
        onConfirm={() => void reset()}
      />

      <ConfirmDialog
        open={copyOpen}
        title="从机器人复制默认配置"
        confirmLabel={copyBusy ? '复制中…' : '复制'}
        tone="primary"
        busy={copyBusy}
        onCancel={() => setCopyOpen(false)}
        onConfirm={() => void copyFromProfile()}
        message={(
          <div>
            <p>
              用所选机器人<strong>当前默认配置档</strong>里偏离内置默认的键，替换默认配置模板。
              已有机器人不会变化；之后新建的机器人才会继承。
            </p>
            {bots.data && bots.data.length > 0 ? (
              <label className="field-label" htmlFor="defaults-copy-bot">
                来源机器人
                <select
                  id="defaults-copy-bot"
                  className="input"
                  value={copyBotId}
                  onChange={(event) => setCopyBotId(event.target.value)}
                >
                  <option value="">请选择…</option>
                  {bots.data.map((bot) => (
                    <option key={bot.id} value={bot.id}>{bot.name}</option>
                  ))}
                </select>
              </label>
            ) : (
              <p className="muted">还没有机器人；先去「机器人」页新建一个。</p>
            )}
          </div>
        )}
      />

      <ConfirmDialog
        open={preview !== null}
        title="把默认配置应用到现有配置档？"
        confirmLabel={busy === 'apply' ? '应用中…' : '应用'}
        tone="primary"
        busy={busy === 'apply'}
        onCancel={() => setPreview(null)}
        onConfirm={() => void applyReal()}
        message={(
          <div className="defaults-preview">
            <p>
              共 <strong>{preview?.totalChanges ?? 0}</strong> 处变化，涉及{' '}
              <strong>{preview?.results.filter((item) => item.changes.length > 0).length ?? 0}</strong> 个机器人的默认配置档。
              这是覆盖写入：模板里的键会覆盖现有值。
            </p>
            <ul>
              {(preview?.results ?? []).filter((item) => item.changes.length > 0).slice(0, 8).map((item) => (
                <li key={item.profileId}>
                  {item.botName} · {item.profileName}：{item.changes.length} 处
                </li>
              ))}
            </ul>
            {(preview?.results.filter((item) => item.changes.length > 0).length ?? 0) > 8 ? <p className="muted">其余机器人略。</p> : null}
          </div>
        )}
      />
    </section>
  );
}
