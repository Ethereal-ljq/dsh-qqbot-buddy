/**
 * pages/ModelsPage —— 模型中心（docs/MODELS-CENTER.md §10）。
 *
 * 页面结构完全由后端元数据驱动：
 *  - tab 来自 GET /api/models/slots（ready → 可编辑 tab，planned → 「更多类型」）；
 *  - 表单来自 GET /api/schema（sectionId = 插槽的 settingsSection），保存只提交
 *    当前 tab 的差异路径（与 ProfilesPage 相同的 api.updateProfile 模式）；
 *  - 语音 tab 多一块全局 TTS 供应商面板：kinds 元数据通用渲染 Drawer 表单，
 *    secret 只写不读（编辑时留空 = 保留），试听用 <audio> 播放返回的 base64。
 *
 * 后端未实现（404/501）时不伪造数据：ErrorNote 的「尚未接入」空态 + 重试。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { api, toApiError } from '../api/client';
import { SessionModels } from '../components/SessionModels';
import { Choice } from '../components/ProfileFields';
import { effortOptions, modelPairError, taskModels } from '../lib/modelFields';
import type {
  ModelSlot, TtsAudioList, TtsField, TtsGroup, TtsKind, TtsPrepareResult, TtsProvider, TtsProviderInput,
  TtsTestResult,
} from '../api/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Drawer } from '../components/Drawer';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { ImageModels } from '../components/ImageModels';
import { Field } from '../components/Field';
import { PageHeader } from '../components/PageHeader';
import { invalidateSchemaOptions, SchemaForm } from '../components/SchemaForm';
import { Badge } from '../components/Status';
import { Tabs } from '../components/Tabs';
import { fmtBytes, prettyJson } from '../lib/format';
import { getPath, pathsToPatch } from '../lib/objects';
import { currentQuery, navigate } from '../router';
import { useDraftGuard, useDrawerDraft } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

/** 「更多类型」伪 tab（planned 插槽展示，不对应 schema 分节）。 */
const MORE_TAB = '__more__';

interface ModelTab {
  id: string;
  label: string;
  /** settings schema 分节 id（dirty 归组与保存都按它）。 */
  section: string;
  slot: ModelSlot | null;
}

interface ProviderDraft {
  name: string;
  kind: string;
  enabled: boolean;
  config: Record<string, unknown>;
  /** json 字段的编辑文本（保存时统一校验并解析）。 */
  jsonText: Record<string, string>;
  secret: string;
}

interface ProviderTestState {
  busy: boolean;
  error: string | null;
  result: TtsTestResult | null;
}

interface ProviderPrepareState {
  busy: boolean;
  error: string | null;
  result: TtsPrepareResult | null;
}

/** 以 kind 的默认配置（或既有 config）生成供应商表单草稿。 */
function draftOfKind(kind: TtsKind, config?: Record<string, unknown>): ProviderDraft {
  const source = config ?? kind.defaultConfig;
  const jsonText: Record<string, string> = {};
  for (const field of kind.fields) {
    if (field.type === 'json') jsonText[field.key] = prettyJson(source[field.key] ?? {});
  }
  return {
    name: kind.label,
    kind: kind.id,
    enabled: true,
    config: { ...source },
    jsonText,
    secret: '',
  };
}

/** 试听音频的 data URL（后端只给裸 base64 + mimeType）。 */
function audioDataUrl(result: TtsTestResult): string {
  const mime = result.mimeType || (result.format === 'wav' ? 'audio/wav' : 'audio/mpeg');
  return 'data:' + mime + ';base64,' + (result.audioBase64 ?? '');
}

const modelLabels: Record<string, { label: string; help?: string }> = {
  'model.provider': { label: '模型供应商', help: '选择已在宿主中配置的服务。' },
  'model.model': { label: '对话模型', help: '选择与供应商对应的模型。' },
  'model.reasoningEffort': { label: '推理强度', help: '候选来自当前模型。切换模型后恢复默认，已有会话从下一次请求生效。' },
  'model.preset': { label: '助手预设', help: '仅在新建会话时生效，已有会话保留原预设。' },
  'vision.provider': { label: '视觉供应商', help: '留空时由宿主选择服务。' },
  'vision.model': { label: '识图模型', help: '供独立识图和读图工具使用。' },
  'vision.inlineImages': { label: '直接发送图片', help: '仅在对话模型看图时有效。' },
  'voice.enabled': { label: '启用语音回复', help: '开启后，助手可以向 QQ 发送语音。' },
  'voice.provider': { label: '语音供应商', help: '留空使用全局默认供应商。' },
};

export function ModelsPage() {
  const { bot, botId, bots, profiles, activeProfile, notify, reloadState } = useApp();

  // 元数据：插槽（tab）、schema（表单）、宿主 LLM 目录、TTS kinds / providers。
  const slots = useApi((signal) => api.modelSlots(signal), []);
  const schema = useApi((signal) => api.schema(signal), []);
  const catalog = useApi((signal) => api.llmCatalog(signal), []);
  const kinds = useApi((signal) => api.ttsKinds(signal), []);
  const providers = useApi((signal) => api.ttsProviders(signal), []);

  const [selectedId, setSelectedId] = useState('');
  const [pendingSelectId, setPendingSelectId] = useState<string | null>(null);
  const [tab, setTab] = useState(() => currentQuery().get('tab') || '');
  const [dirty, setDirty] = useState<Record<string, unknown>>({});

  // 支持从其他页深链进入指定模型 tab（例如 #/models?tab=embedding / #/models?tab=llm）
  useEffect(() => {
    const onHash = () => {
      const next = currentQuery().get('tab');
      if (next) setTab(next);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const [saving, setSaving] = useState(false);
  /** optionsFrom 候选缓存失效版本：供应商 CRUD 后 +1，驱动 SchemaForm 重新拉取。 */
  const [optionsRevision, setOptionsRevision] = useState(0);

  // TTS 供应商面板 / 抽屉（按 默认 / 克隆 / 文字设计 三组拆开）
  const [drawer, setDrawer] = useState<{ mode: 'create' | 'edit'; provider: TtsProvider | null; groupId: string } | null>(null);
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [savingProvider, setSavingProvider] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<TtsProvider | null>(null);
  const [deletingProvider, setDeletingProvider] = useState(false);
  const [testState, setTestState] = useState<Record<string, ProviderTestState>>({});
  const [prepareState, setPrepareState] = useState<Record<string, ProviderPrepareState>>({});
  // 克隆样本文件选择器（只读路径 + 目录浏览，不允许手输）
  const [picker, setPicker] = useState<{ fieldKey: string } | null>(null);
  const [pickerData, setPickerData] = useState<TtsAudioList | null>(null);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);

  const selected = profiles.find((profile) => profile.id === selectedId) ?? null;

  // 默认选中当前生效配置档；profiles/activeProfile 变化时校正选择。
  useEffect(() => {
    if (profiles.length === 0) {
      if (selectedId !== '') setSelectedId('');
      return;
    }
    if (selectedId !== '' && profiles.some((profile) => profile.id === selectedId)) return;
    setSelectedId(activeProfile?.id ?? profiles[0].id);
  }, [profiles, selectedId, activeProfile]);

  // 切换配置档丢弃未保存修改（切换前已二次确认）。
  useEffect(() => { setDirty({}); }, [selectedId]);

  const slotList = slots.data?.slots ?? [];
  const plannedSlots = slotList.filter((slot) => slot.status === 'planned');

  const modelTabs = useMemo<ModelTab[]>(() => {
    const data = slots.data;
    if (!data) return [];
    const list: ModelTab[] = data.slots
      .filter((slot) => slot.status === 'ready')
      .map((slot) => ({ id: slot.id, label: slot.label, section: slot.settingsSection || slot.id, slot }));
    if (data.planned.length) list.push({ id: MORE_TAB, label: '更多类型', section: MORE_TAB, slot: null });
    return list;
  }, [slots.data]);

  useEffect(() => {
    if (modelTabs.length === 0) return;
    if (modelTabs.some((item) => item.id === tab)) return;
    setTab(modelTabs[0].id);
  }, [modelTabs, tab]);

  const currentTab = modelTabs.find((item) => item.id === tab) ?? modelTabs[0] ?? null;

  const sectionByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of schema.data?.items ?? []) map.set(item.key, item.section || 'other');
    for (const task of taskModels) {
      map.set(task.provider, 'model');
      map.set(task.model, 'model');
      map.set(task.effort, 'model');
    }
    for (const key of ['imagegen', 'image_edit']) map.set('tools.capabilities.' + key, 'imagegen');
    return map;
  }, [schema.data]);

  const totalDirtyCount = Object.keys(dirty).length;
  useDraftGuard(totalDirtyCount > 0, '「' + bot?.name + '」的模型设置「' + selected?.name + '」');

  const dirtyKeysFor = (section: string): string[] => {
    if (section === MORE_TAB) return [];
    return Object.keys(dirty).filter((key) => (sectionByKey.get(key) || 'other') === section);
  };

  const dirtyCountFor = (section: string): number => dirtyKeysFor(section).length;

  const saveSection = async (section: string) => {
    if (!selected) return;
    const keys = dirtyKeysFor(section);
    if (keys.length === 0) return;
    const patch: Record<string, unknown> = {};
    for (const key of keys) patch[key] = dirty[key];
    if (section === 'imagegen') {
      const read = (key: string) => String(patch[key] ?? getPath(selected.data, key, '')).trim();
      if (read('imagegen.source') === 'native') {
        if (!read('imagegen.baseUrl') || !read('imagegen.model') || !read('imagegen.apiKey')) {
          return notify('error', '请填写接口地址、API 密钥和模型 ID。');
        }
        if (!/^[^\s<>]{1,160}$/u.test(read('imagegen.model'))) {
          return notify('error', '模型 ID 最长 160 个字符，不能包含空格和尖括号。');
        }
        if ('imagegen.baseUrl' in patch && read('imagegen.baseUrl') !== getPath(selected.data, 'imagegen.baseUrl')
          && (!patch['imagegen.apiKey'] || read('imagegen.apiKey') === '********')) {
          return notify('error', '更换生图接口时需要重新输入 API 密钥。');
        }
      } else {
        // 切回插件时不写入隐藏的密钥草稿，也不能顺带放行插件工具。
        for (const key of keys) if (key !== 'imagegen.source') delete patch[key];
      }
    }
    const issue = modelPairError(selected.data, patch);
    if (issue) return notify('error', issue);
    setSaving(true);
    try {
      await api.updateProfile(selected.id, { data: pathsToPatch(patch),
        ...(section === 'imagegen' || section === 'model' ? { expected: { botId: selected.botId, updatedAt: selected.updatedAt } } : {}) });
      setDirty((prev) => {
        const next = { ...prev };
        for (const key of keys) delete next[key];
        return next;
      });
      notify('ok', '已保存 ' + Object.keys(patch).length + ' 项模型设置');
      await reloadState();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '保存失败：' + error.message, error.code);
    } finally {
      setSaving(false);
    }
  };

  const discardSection = (section: string) => {
    const keys = dirtyKeysFor(section);
    if (keys.length === 0) return;
    setDirty((prev) => {
      const next = { ...prev };
      for (const key of keys) delete next[key];
      return next;
    });
  };

  const switchProfile = (profileId: string) => {
    if (profileId === selectedId) return;
    if (totalDirtyCount > 0) {
      setPendingSelectId(profileId);
      return;
    }
    setSelectedId(profileId);
  };

  // ── TTS 供应商：抽屉 / CRUD / 试听 ──────────────────────
  const ttsKinds = kinds.data?.kinds ?? [];
  const ttsGroups = useMemo<TtsGroup[]>(() => {
    const groups = [...(kinds.data?.groups ?? [])].sort((a, b) => a.order - b.order);
    if (groups.length > 0) return groups;
    return [{ id: 'default', label: '默认音色 TTS', order: 1, desc: '' }];
  }, [kinds.data]);
  const kindById = useMemo(() => new Map(ttsKinds.map((kind) => [kind.id, kind])), [ttsKinds]);
  const kindsOfGroup = (groupId: string) => ttsKinds.filter((kind) => kind.group === groupId);
  const groupById = new Map(ttsGroups.map((group) => [group.id, group]));
  const groupLabelOf = (groupId: string) => (groupById.get(groupId) || ttsGroups[0] || { label: '默认音色 TTS' }).label;

  const openCreateProvider = (groupId: string) => {
    const first = kindsOfGroup(groupId)[0];
    if (!first) {
      notify('error', '该分组下暂无可用的供应商类型');
      return;
    }
    setDrawer({ mode: 'create', provider: null, groupId });
    setDraft(draftOfKind(first));
    setDraftError(null);
  };

  const openEditProvider = (provider: TtsProvider) => {
    const kind = kindById.get(provider.kind);
    if (!kind) {
      notify('error', '未知的 TTS 供应商类型：' + provider.kind);
      return;
    }
    setDrawer({ mode: 'edit', provider, groupId: provider.group || kind.group });
    setDraft({ ...draftOfKind(kind, provider.config), name: provider.name, enabled: provider.enabled });
    setDraftError(null);
  };

  const changeDraftKind = (kindId: string) => {
    const kind = kindById.get(kindId);
    if (!kind) return;
    setDraft((prev) => {
      // 名称若还是上一个类型的自动填充值（kind.label），切换类型时跟着换，避免出现
      // 「供应商类型 = MiniMax 音色克隆、名称 = 小米 MiMo 音色克隆」的错配。
      const oldKind = prev ? kindById.get(prev.kind) : null;
      const autoName = !prev || prev.name.trim() === '' || (oldKind ? prev.name.trim() === oldKind.label : false);
      return {
        ...draftOfKind(kind),
        name: autoName ? kind.label : prev.name,
        enabled: prev ? prev.enabled : true,
      };
    });
  };

  const setConfigField = (key: string, value: unknown) => {
    setDraft((prev) => (prev ? { ...prev, config: { ...prev.config, [key]: value } } : prev));
  };

  const setJsonText = (key: string, text: string) => {
    setDraft((prev) => (prev ? { ...prev, jsonText: { ...prev.jsonText, [key]: text } } : prev));
  };

  /** 校验并收敛抽屉里的 config；失败返回错误文案。 */
  const parseDraftConfig = (kind: TtsKind): Record<string, unknown> | string => {
    if (!draft) return '表单尚未初始化';
    const config: Record<string, unknown> = {};
    for (const field of kind.fields) {
      if (field.type === 'json') {
        const text = (draft.jsonText[field.key] ?? '').trim();
        if (text === '') continue;
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { return '「' + field.label + '」不是合法 JSON'; }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return '「' + field.label + '」必须是 JSON 对象';
        }
        config[field.key] = parsed;
        continue;
      }
      const value = draft.config[field.key];
      const missing = value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
      if (missing) {
        if (field.required) return '请填写「' + field.label + '」';
        continue;
      }
      config[field.key] = value;
    }
    return config;
  };

  const saveProvider = async () => {
    if (!drawer || !draft) return;
    const kind = kindById.get(draft.kind);
    if (!kind) { setDraftError('未知的供应商类型'); return; }
    if (draft.name.trim() === '') { setDraftError('请填写供应商名称'); return; }
    const parsed = parseDraftConfig(kind);
    if (typeof parsed === 'string') { setDraftError(parsed); return; }
    const input: TtsProviderInput = {
      name: draft.name.trim(),
      kind: draft.kind,
      enabled: draft.enabled,
      config: parsed,
    };
    // secret 留空 = 保留原值（新增时后端按空密钥处理）。
    if (draft.secret.trim() !== '') input.secret = draft.secret;
    setSavingProvider(true);
    setDraftError(null);
    try {
      if (drawer.mode === 'edit' && drawer.provider) {
        await api.updateTtsProvider(drawer.provider.id, input);
        notify('ok', '已更新供应商：' + input.name);
      } else {
        await api.createTtsProvider(input);
        notify('ok', '已新增供应商：' + input.name);
      }
      setDrawer(null);
      providers.reload();
      invalidateSchemaOptions('ttsProviders');
      invalidateSchemaOptions('asrProviders');
      setOptionsRevision((value) => value + 1);
    } catch (err) {
      setDraftError(toApiError(err).message);
    } finally {
      setSavingProvider(false);
    }
  };

  const deleteProvider = async () => {
    if (!deleteTarget) return;
    setDeletingProvider(true);
    try {
      await api.deleteTtsProvider(deleteTarget.id);
      notify('ok', '已删除供应商：' + deleteTarget.name);
      setDeleteTarget(null);
      providers.reload();
      invalidateSchemaOptions('ttsProviders');
      invalidateSchemaOptions('asrProviders');
      setOptionsRevision((value) => value + 1);
    } catch (err) {
      notify('error', '删除失败：' + toApiError(err).message);
    } finally {
      setDeletingProvider(false);
    }
  };

  const testProvider = async (provider: TtsProvider) => {
    setTestState((prev) => ({ ...prev, [provider.id]: { busy: true, error: null, result: null } }));
    try {
      const result = await api.testTtsProvider(provider.id);
      setTestState((prev) => ({ ...prev, [provider.id]: { busy: false, error: null, result } }));
    } catch (err) {
      setTestState((prev) => ({ ...prev, [provider.id]: { busy: false, error: toApiError(err).message, result: null } }));
    }
  };

  /** MiniMax 克隆 / 文字设计：执行「生成音色」，成功后 voiceId 自动写回供应商配置。 */
  const runPrepare = async (provider: TtsProvider) => {
    const kind = kindById.get(provider.kind);
    const label = kind?.prepareLabel || '生成音色';
    setPrepareState((prev) => ({ ...prev, [provider.id]: { busy: true, error: null, result: null } }));
    try {
      const result = await api.prepareTtsProvider(provider.id);
      setPrepareState((prev) => ({ ...prev, [provider.id]: { busy: false, error: null, result } }));
      if (result.voiceId) notify('ok', label + '成功：' + result.voiceId);
      else notify('ok', label + '完成');
      providers.reload();
    } catch (err) {
      setPrepareState((prev) => ({ ...prev, [provider.id]: { busy: false, error: toApiError(err).message, result: null } }));
    }
  };

  // ── 克隆样本：文件选择器（只读路径 + 目录浏览）────────────
  const loadPicker = async (targetPath?: string) => {
    setPickerLoading(true);
    setPickerError(null);
    try {
      const data = await api.ttsAudioList(targetPath);
      setPickerData(data);
    } catch (err) {
      setPickerError(toApiError(err).message);
      setPickerData(null);
    } finally {
      setPickerLoading(false);
    }
  };

  const openAudioPicker = (fieldKey: string) => {
    setPicker({ fieldKey });
    setPickerData(null);
    void loadPicker(undefined);
  };

  const closeAudioPicker = () => {
    setPicker(null);
    setPickerError(null);
    setPickerData(null);
  };

  const chooseAudioFile = (filePath: string) => {
    if (!picker) return;
    setConfigField(picker.fieldKey, filePath);
    closeAudioPicker();
  };

  // ── 通用渲染片段 ─────────────────────────────────────────
  /** 渲染某个 schema 分节的配置档表单（含加载/错误/未装配兜底）。 */
  const renderSchemaSection = (section: string): ReactNode => {
    if (schema.loading) return <span className="skeleton skeleton-block" />;
    if (schema.error) return <ErrorNote error={schema.error} onRetry={schema.reload} compact />;
    if (!schema.data || schema.data.items.length === 0) {
      return (
        <EmptyState
          tone="pending"
          compact
          title="暂时无法读取模型设置"
          description="请检查插件是否已正常加载。"
          endpoint="GET /api/schema"
        />
      );
    }
    const hasSection = schema.data.items.some((item) => (item.section || 'other') === section);
    if (!hasSection) {
      return (
        <EmptyState
          tone="pending"
          compact
          title="该模型类型暂无设置项"
          description={'settings schema 里还没有「' + section + '」分节；补齐后本页自动出现表单。'}
          endpoint="GET /api/schema"
        />
      );
    }
    return (
      <SchemaForm
        payload={{ ...schema.data, items: schema.data.items
          .filter(item => item.key !== 'vision.mode' && !item.key.startsWith('taskModels.'))
          .map(item => ({ ...item, ...modelLabels[item.key] })) }}
        modelCatalog={catalog}
        sectionId={section}
        values={selected?.data ?? {}}
        dirty={dirty}
        scopes={['profile']}
        showScope={false} showProfileSource disabled={saving}
        optionsRevision={optionsRevision}
        onChange={(key, value) => setDirty((prev) => ({ ...prev, [key]: value }))}
      />
    );
  };

  /** 单个 tab 的保存栏：只保存/放弃本分节的 dirty。 */
  const saveBarFor = (section: string): ReactNode => {
    const count = dirtyCountFor(section);
    const others = totalDirtyCount - count;
    if (!count && !others && !saving) return null;
    return (
      <footer className="panel-foot save-bar">
        <span className={'save-hint' + (count > 0 ? ' dirty' : '')}>
          {count > 0 ? '本页 ' + count + ' 项未保存' : '本页没有待保存的修改'}
          {others > 0 ? '，其他分区还有 ' + others + ' 项未保存' : ''}
        </span>
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={count === 0 || saving}
            onClick={() => discardSection(section)}
          >
            放弃修改
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={count === 0 || saving}
            onClick={() => void saveSection(section)}
          >
            {saving ? '保存中…' : count > 0 ? '保存 ' + count + ' 项' : '已保存'}
          </button>
        </div>
      </footer>
    );
  };

  /** 按 kinds.fields 元数据通用渲染供应商配置字段。 */
  const renderKindField = (kind: TtsKind, field: TtsField): ReactNode => {
    if (!draft) return null;
    const id = 'tts-field-' + field.key;
    const value = draft.config[field.key];
    if (field.type === 'select') {
      const options = field.options ?? (field.optionsFrom === 'models' ? kind.models : field.optionsFrom === 'voices' ? kind.voices : []);
      return (
        <select id={id} className="input" value={String(value ?? '')} onChange={(event) => setConfigField(field.key, event.target.value)}>
          <option value="">（使用默认）</option>
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      );
    }
    if (field.type === 'number') {
      return (
        <input
          id={id}
          type="number"
          className="input mono"
          value={typeof value === 'number' ? value : value === undefined || value === null || value === '' ? '' : String(value)}
          min={field.min}
          max={field.max}
          step={field.step}
          onChange={(event) => {
            const raw = event.target.value;
            setConfigField(field.key, raw === '' ? undefined : Number(raw));
          }}
        />
      );
    }
    if (field.type === 'textarea') {
      return (
        <textarea
          id={id}
          className="input textarea"
          rows={3}
          maxLength={field.maxLength}
          placeholder={field.placeholder}
          value={typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)}
          onChange={(event) => setConfigField(field.key, event.target.value)}
        />
      );
    }
    if (field.type === 'json') {
      return (
        <textarea
          id={id}
          className="input mono textarea json-area"
          rows={4}
          spellCheck={false}
          placeholder={field.placeholder}
          value={draft.jsonText[field.key] ?? ''}
          onChange={(event) => setJsonText(field.key, event.target.value)}
        />
      );
    }
    if (field.type === 'audio') {
      // 只读路径 + 文件选择器；不允许手输（避免拼错/路径不存在）
      const text = typeof value === 'string' ? value : '';
      return (
        <div className="audio-path-field">
          <input
            id={id}
            className="input mono"
            readOnly
            placeholder={field.placeholder || '未选择音频文件'}
            value={text}
            title={text}
          />
          <button type="button" className="btn btn-sm" onClick={() => openAudioPicker(field.key)}>
            选择音频
          </button>
          {text !== '' ? (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setConfigField(field.key, '')}
              title="清空样本"
            >
              清空
            </button>
          ) : null}
        </div>
      );
    }
    return (
      <input
        id={id}
        type="text"
        className="input"
        maxLength={field.maxLength}
        placeholder={field.placeholder}
        value={typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)}
        onChange={(event) => setConfigField(field.key, event.target.value)}
      />
    );
  };

  const providerList = providers.data?.providers ?? [];
  /** TTS 供应商（排除 ASR：ASR 与 TTS 共用供应商表，但不参与语音合成/默认音色选择）。 */
  const ttsProviderList = providerList.filter((provider) => provider.capability !== 'asr');
  const defaultProvider = providers.data?.defaultProvider ?? '';
  const defaultProviderName = providerList.find((provider) => provider.id === defaultProvider)?.name || defaultProvider;

  /** 全局默认供应商写在 global 层（voice.defaultProvider）：不带 bot 参数即写全局。 */
  const [globalSaving, setGlobalSaving] = useState(false);
  const setGlobalDefault = async (id: string) => {
    setGlobalSaving(true);
    try {
      await api.saveSettings(undefined, { 'voice.defaultProvider': id });
      notify('ok', id === '' ? '已清空全局默认供应商' : '已设为全局默认：' + (providerList.find((item) => item.id === id)?.name || id));
      providers.reload();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '保存全局默认失败：' + error.message, error.code);
    } finally {
      setGlobalSaving(false);
    }
  };

  const renderProviderCard = (provider: TtsProvider): ReactNode => {
    const kind = kindById.get(provider.kind);
    const isAsr = kind?.capability === 'asr' || provider.capability === 'asr';
    const test = testState[provider.id];
    const prepare = prepareState[provider.id];
    const hasVoiceId = String(provider.config.voiceId || '') !== '';
    return (
      <article
        key={provider.id}
        className={'provider-card' + (provider.enabled ? '' : ' disabled') + (provider.id === defaultProvider ? ' default' : '')}
      >
        <div className="provider-card-head">
          <span className="provider-name">{provider.name}</span>
          {provider.id === defaultProvider ? <Badge tone="info">全局默认</Badge> : null}
          <Badge tone={provider.enabled ? 'ok' : 'idle'}>{provider.enabled ? '启用' : '停用'}</Badge>
        </div>
        <div className="provider-meta">
          <span className="tag">{provider.kindShort || provider.kindLabel || provider.kind}</span>
          {kind?.prepareLabel ? (
            <span className="tag">{hasVoiceId ? '音色已生成' : '待生成音色'}</span>
          ) : null}
          {!isAsr ? <span className="mono">{provider.outputFormat}</span> : null}
          <span>{provider.hasSecret ? '已配置密钥' : kind?.needsSecret ? '缺少密钥' : '免密钥'}</span>
        </div>
        <p className="provider-summary mono">{provider.summary || '（默认配置）'}</p>
        <div className="provider-actions">
          <button type="button" className="btn btn-sm" onClick={() => openEditProvider(provider)}>编辑</button>
          {kind?.prepareLabel ? (
            <button type="button" className="btn btn-sm" onClick={() => void runPrepare(provider)} disabled={prepare?.busy || test?.busy}>
              {prepare?.busy ? '生成中…' : (hasVoiceId ? '重新' + kind.prepareLabel : kind.prepareLabel)}
            </button>
          ) : null}
          {!isAsr ? (
            <button type="button" className="btn btn-sm" onClick={() => void testProvider(provider)} disabled={test?.busy || prepare?.busy}>
              {test?.busy ? '合成中…' : '试听'}
            </button>
          ) : null}
          <button type="button" className="btn btn-sm btn-danger-text" onClick={() => setDeleteTarget(provider)}>删除</button>
        </div>
        {prepare && (prepare.busy || prepare.error || prepare.result) ? (
          <div className="test-bar">
            {prepare.busy ? <span className="muted">正在{kind?.prepareLabel || '生成音色'}…（上传/生成可能需要几十秒）</span> : null}
            {prepare.error ? (
              <span className="field-error">{kind?.prepareLabel || '生成音色'}失败：{prepare.error}</span>
            ) : null}
            {prepare.result ? (
              <>
                {prepare.result.demoAudioBase64 ? (
                  <audio
                    className="test-audio"
                    controls
                    src={'data:' + (prepare.result.demoMimeType || 'audio/mpeg') + ';base64,' + prepare.result.demoAudioBase64}
                  />
                ) : null}
                <span className="test-meta mono">
                  音色 ID：{prepare.result.voiceId || '（空）'}
                  {prepare.result.demoBytes ? ' · 试听 ' + fmtBytes(prepare.result.demoBytes) : ''}
                </span>
              </>
            ) : null}
          </div>
        ) : null}
        {test && (test.busy || test.error || test.result) ? (
          <div className="test-bar">
            {test.busy ? <span className="muted">正在调用供应商合成试听…</span> : null}
            {test.error ? <span className="field-error">试听失败：{test.error}</span> : null}
            {test.result ? (
              <>
                {test.result.audioBase64 ? (
                  <audio className="test-audio" controls src={audioDataUrl(test.result)} />
                ) : (
                  <span className="muted">
                    {test.result.tooLarge
                      ? '音频过大（' + fmtBytes(test.result.bytes) + '），已省略播放'
                      : '供应商未返回音频数据'}
                  </span>
                )}
                <span className="test-meta mono">
                  {test.result.kind} · {test.result.format} · {fmtBytes(test.result.bytes)} · {test.result.ms} ms
                  {test.result.voice ? ' · ' + test.result.voice : ''}
                </span>
              </>
            ) : null}
          </div>
        ) : null}
      </article>
    );
  };

  const providerGroups = ttsGroups.map((group) => ({
    group,
    kinds: kindsOfGroup(group.id),
    providers: providerList.filter((provider) => (provider.group || 'default') === group.id),
  }));

  const renderProviderGroup = (view: { group: TtsGroup; kinds: TtsKind[]; providers: TtsProvider[] }): ReactNode => {
    const { group, kinds: groupKinds, providers: groupProviders } = view;
    return (
      <section className="provider-group" key={group.id}>
        <header className="provider-group-head">
          <div>
            <h3 className="provider-group-title">
              {group.label}
              <span className="provider-group-count mono">{groupProviders.length} 个</span>
            </h3>
            <p className="provider-group-desc">{group.desc || '该类供应商用于语音合成。'}</p>
          </div>
          <div className="provider-group-actions">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => openCreateProvider(group.id)}
              disabled={groupKinds.length === 0}
            >
              新增{group.label}
            </button>
          </div>
        </header>
        {groupProviders.length === 0 ? (
          <p className="provider-group-empty">{groupKinds.length ? '尚未添加供应商。' : '暂时没有可用的供应商类型。'}</p>
        ) : (
          <div className="provider-grid">{groupProviders.map(renderProviderCard)}</div>
        )}
      </section>
    );
  };

  const providerPanel = (
    <section className="panel">
      <header className="panel-head">
        <div>
          <h2 className="panel-title">语音供应商 · 全局</h2>
          <p className="panel-desc">所有机器人共用。语音识别负责把收到的语音转成文字，其他分组用于生成语音。</p>
        </div>
        <div className="panel-tools">
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => providers.reload()} disabled={providers.loading}>刷新</button>
        </div>
      </header>
      <div className="panel-body tts-provider-default">
        <Field
          label="默认 TTS 供应商（全局）"
          htmlFor="tts-default-provider"
          scope="global"
          help="配置档没有显式选择供应商时使用它；留空则回退到第一个启用的供应商。对所有配置档生效。"
        >
          <select
            id="tts-default-provider"
            className="input"
            value={defaultProvider}
            disabled={globalSaving || providers.loading}
            onChange={(event) => void setGlobalDefault(event.target.value)}
          >
            <option value="">（未设置 · 回退到第一个启用供应商）</option>
            {ttsProviderList.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name} · {provider.kindShort || provider.kind}{provider.enabled ? '' : '（已停用）'}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="panel-body tts-provider-groups">
        {providers.loading || kinds.loading ? <span className="skeleton skeleton-block" /> : null}
        {!providers.loading && !kinds.loading && providers.error ? (
          <ErrorNote error={providers.error} onRetry={providers.reload} />
        ) : null}
        {!providers.loading && !kinds.loading && !providers.error && kinds.error ? (
          <ErrorNote error={kinds.error} onRetry={kinds.reload} />
        ) : null}
        {!providers.loading && !kinds.loading && !providers.error && !kinds.error
          ? providerGroups.map(renderProviderGroup)
          : null}
      </div>
    </section>
  );

  // ── 各 tab 内容 ──────────────────────────────────────────
  const routeValue = (key: string) => String(dirty[key] ?? getPath(selected?.data, key) ?? '').trim();
  const provider = routeValue('model.provider');
  const model = routeValue('model.model');
  const taskOptions = new Map<string, string>();
  for (const entry of catalog.data?.models ?? []) {
    if (!entry.provider || !entry.id) continue;
    const name = entry.name && entry.name !== entry.id ? entry.name + ' (' + entry.id + ')' : entry.id;
    taskOptions.set(JSON.stringify([entry.provider, entry.id]), entry.provider + ' / ' + name);
  }
  const taskChoices = Array.from(taskOptions, ([value, label]) => ({ value, label }));
  const chooseTask = (task: typeof taskModels[number], value: string) => {
    const [provider, model] = JSON.parse(value) as [string, string];
    setDirty(prev => {
      const next = { ...prev };
      for (const [key, current] of [[task.provider, provider], [task.model, model], [task.effort, '']]) {
        if (current === (getPath(selected?.data, key) ?? '')) delete next[key];
        else next[key] = current;
      }
      return next;
    });
  };
  const llmContent = currentTab ? (
    <>
      <section className="panel">
        <header className="panel-head">
          <div className="panel-head-main">
            <h2 className="panel-title">对话模型</h2>
            <p className="panel-desc">更换模型会同步到使用此配置档的会话。留空时沿用会话选择，新会话使用宿主默认模型。</p>
          </div>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => {
            const panel = document.getElementById('task-models');
            panel?.focus({ preventScroll: true });
            panel?.scrollIntoView({ block: 'start' });
          }}>配置任务模型 ↓</button>
        </header>
        {catalog.error && <ErrorNote error={catalog.error} onRetry={catalog.reload} compact />}
        {catalog.data?.warning && <p className="panel-pad hint-warning">{catalog.data.warning}</p>}
        <div className="panel-body">{renderSchemaSection(currentTab.section)}</div>
        {selected && <SessionModels key={selected.id + '-' + selected.updatedAt} profile={selected.id} catalog={catalog.data} />}
      </section>
      <section className="panel">
        <div id="task-models" className="model-uses" tabIndex={-1} aria-label="任务模型">
          <h2 className="panel-title">任务模型</h2>
          <p className="panel-desc">
            配置档对话模型为 <strong>{provider && model ? provider + ' / ' + model : '跟随会话'}</strong>。
            选择独立模型不会开启任务。跟随会话的任务按配置档或宿主默认模型列出档位，实际模型不支持时会自动回退。
          </p>
          {taskModels.map(task => {
            const id = 'task-model-' + task.key;
            const pair = [routeValue(task.provider), routeValue(task.model)];
            const effort = routeValue(task.effort);
            const levels = effortOptions(task.effort, selected?.data ?? {}, dirty, catalog.data);
            const available = schema.data?.items.some(item => item.key === task.model);
            const follow = task.followSession ? '跟随当前会话' : provider && model ? '跟随配置档对话模型' : '使用宿主默认模型';
            return (
              <div key={id} className="profile-row field">
                <div className="profile-copy">
                  <label htmlFor={id}>{task.label}</label>
                  <p>{task.help}</p>
                </div>
                <div className="profile-control task-choices">
                  <Choice id={id} selected={JSON.stringify(pair)} disabled={saving || catalog.loading || !available || !selected}
                    options={[{ value: '["",""]', label: follow }, ...taskChoices]}
                    fallback={pair.filter(Boolean).join(' / ')} onSelect={value => chooseTask(task, value)} />
                  <div className="task-effort">
                    <label htmlFor={id + '-effort'} aria-label={task.label + '推理强度'}>推理强度</label>
                    <Choice id={id + '-effort'} selected={effort} options={levels}
                      disabled={saving || catalog.loading || !available || !selected || (!effort && levels.length === 1)}
                      onSelect={value => setDirty(prev => ({ ...prev, [task.effort]: value }))} />
                  </div>
                </div>
              </div>
            );
          })}
          <a href={'#/profiles?section=memory&profile=' + encodeURIComponent(selectedId)}>调整记忆提炼设置 →</a>
        </div>
        {saveBarFor(currentTab.section)}
      </section>
    </>
  ) : null;

  // 模式卡片可直接点击切换；dirty 优先，保存前也能看到选中态。
  const visionMode = String(dirty['vision.mode'] ?? getPath(selected?.data ?? {}, 'vision.mode', 'llm'));
  const pickVisionMode = (mode: 'llm' | 'dedicated') => {
    if (mode === visionMode || saving) return;
    setDirty((prev) => ({ ...prev, 'vision.mode': mode }));
  };
  const visionContent = currentTab ? (
    <>
      <div className="mode-grid" role="radiogroup" aria-label="视觉模型来源">
        <button
          type="button"
          role="radio"
          aria-checked={visionMode !== 'dedicated'}
          className={'mode-card' + (visionMode !== 'dedicated' ? ' active' : '')}
          onClick={() => pickVisionMode('llm')}
        >
          <div className="mode-card-head">
            <span className="mode-name">对话模型看图</span>
            {visionMode !== 'dedicated' ? <Badge tone="ok">当前</Badge> : null}
          </div>
          <p className="mode-desc">
            直接把图片交给支持看图的对话模型。
          </p>

        </button>
        <button
          type="button"
          role="radio"
          aria-checked={visionMode === 'dedicated'}
          className={'mode-card' + (visionMode === 'dedicated' ? ' active' : '')}
          onClick={() => pickVisionMode('dedicated')}
        >
          <div className="mode-card-head">
            <span className="mode-name">独立视觉模型</span>
            {visionMode === 'dedicated' ? <Badge tone="ok">当前</Badge> : null}
          </div>
          <p className="mode-desc">
            先由独立模型读图，再把文字结果交给对话模型。
          </p>

        </button>
      </div>
      <section className="panel">
        <header className="panel-head">
          <div className="panel-head-main">
            <h2 className="panel-title">视觉模型设置</h2>
            <p className="panel-desc">
              {visionMode === 'dedicated' ? '请为独立识图选择供应商和模型。' : '直接看图时，下方识图模型仅供专用读图工具使用。'}
            </p>
          </div>
          {selectedId ? (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => navigate('/profiles?group=capability&section=media_access&profile=' + encodeURIComponent(selectedId))}
            >
              图片与头像权限 →
            </button>
          ) : null}
        </header>
        <div className="panel-body">{renderSchemaSection(currentTab.section)}</div>
        {saveBarFor(currentTab.section)}
      </section>
    </>
  ) : null;

  const voiceContent = currentTab ? (
    <>
      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">语音回复</h2>
            <p className="panel-desc">
              语音合成按配置档生效；供应商留空跟随全局默认
              {defaultProvider !== ''
                ? '（' + defaultProviderName + '）'
                : '（当前未设置，回退到第一个启用的供应商）'}。
            </p>
          </div>

        </header>
        <div className="panel-body">
          <div className="form-stack">
            {ttsProviderList.length === 0 && !providers.loading && !providers.error ? (
              <div className="note note-pending compact">
                <span className="note-title">还没有 TTS 供应商</span>
                <span className="note-text">请在下方添加语音供应商后再启用语音回复。</span>
              </div>
            ) : null}
            {renderSchemaSection('voice')}
          </div>
        </div>
        {saveBarFor('voice')}
      </section>
      {providerPanel}
    </>
  ) : null;

  const [testingEmbedding, setTestingEmbedding] = useState(false);

  const runEmbeddingTest = async () => {
    setTestingEmbedding(true);
    try {
      const mergedVal = (key: string) => (key in dirty ? dirty[key] : getPath(selected?.data ?? {}, key));
      const rawKey = String(mergedVal('embedding.apiKey') ?? '');
      const res = await api.testEmbeddingModel({
        profileId: selected?.id || undefined,
        baseUrl: String(mergedVal('embedding.baseUrl') ?? ''),
        apiKey: rawKey && rawKey !== '********' ? rawKey : undefined,
        model: String(mergedVal('embedding.model') ?? ''),
        dimensions: Number(mergedVal('embedding.dimensions') ?? 0) || undefined,
        timeoutMs: Number(mergedVal('embedding.timeoutMs') ?? 15000) || undefined,
      });
      notify('ok', 'Embedding 连通成功：' + res.model + '（' + res.dims + ' 维，' + res.latencyMs + 'ms）');
    } catch (err) {
      notify('error', 'Embedding 测试失败：' + toApiError(err).message);
    } finally {
      setTestingEmbedding(false);
    }
  };

  const genericContent = currentTab ? (
    <>
      <section className="panel">
        <header className="panel-head">
          <div>
            <h2 className="panel-title">{currentTab.label}</h2>
            <p className="panel-desc">{currentTab.slot?.desc}</p>
          </div>
          {currentTab.id === 'embedding' ? (
            <div className="panel-tools">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={testingEmbedding}
                onClick={() => void runEmbeddingTest()}
              >
                {testingEmbedding ? '测试中…' : '测试连通性'}
              </button>
            </div>
          ) : null}
        </header>
        <div className="panel-body">{renderSchemaSection(currentTab.section)}</div>
        {saveBarFor(currentTab.section)}
      </section>
    </>
  ) : null;

  const moreContent = (
    <>
      <p className="page-desc">以下能力仍在规划中，暂时无法配置。</p>
      {plannedSlots.length === 0 ? (
        <EmptyState
          title="暂无预留类型"
          description="目前没有其他待接入的模型类型。"
          endpoint="GET /api/models/slots"
        />
      ) : (
        <div className="slot-grid">
          {plannedSlots.map((slot) => (
            <article className="slot-card" key={slot.id}>
              <div className="slot-card-head">
                <span className="slot-name">{slot.label}</span>
                <Badge tone="idle">预留</Badge>
              </div>
              <p className="slot-desc">{slot.desc || '尚未提供说明。'}</p>
            </article>
          ))}
        </div>
      )}
    </>
  );

  // ── 渲染 ────────────────────────────────────────────────
  const tabItems = modelTabs.map((item) => ({
    id: item.id,
    label: item.id === 'llm' ? '对话模型' : item.id === 'vision' ? '图片理解' : item.id === 'voice' ? '语音' : item.label,
    count: item.id === MORE_TAB ? plannedSlots.length : dirtyCountFor(item.section) || undefined,
  }));

  const slotsBody = slots.loading ? (
    <section className="panel"><div className="panel-pad"><span className="skeleton skeleton-block" /></div></section>
  ) : slots.error ? (
    <section className="panel"><div className="panel-pad"><ErrorNote error={slots.error} onRetry={slots.reload} /></div></section>
  ) : slotList.length === 0 ? (
    <section className="panel"><div className="panel-pad">
      <EmptyState
        tone="pending"
        title="暂时没有可配置的模型类型"
        description="请检查插件是否已正常加载。"
        endpoint="GET /api/models/slots"
      />
    </div></section>
  ) : null;

  const closeEditor = useDrawerDraft(drawer !== null, draft, '全局 TTS 供应商', () => setDrawer(null));

  if (bots.length === 0) {
    return (
      <div className="page">
        <PageHeader title="模型" description="模型配置挂在机器人 → 配置档下；先创建机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="还没有机器人"
            description="模型配置按配置档生效；创建机器人后会自动生成一个默认配置档。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去创建机器人</button>}
          />
        </div></section>
      </div>
    );
  }

  if (!botId) {
    return (
      <div className="page">
        <PageHeader title="模型" description="先选择作用域机器人，再编辑它的模型配置。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="未选择机器人"
            description="顶栏的「机器人」选择器决定当前编辑哪个 bot 的配置。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去选择机器人</button>}
          />
        </div></section>
      </div>
    );
  }

  if (profiles.length === 0) {
    return (
      <div className="page">
        <PageHeader title="模型" description="模型配置按配置档生效；当前机器人还没有配置档。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="当前机器人还没有配置档"
            description="配置档承载 model / vision / voice 等可变策略；先到配置档页创建一个。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/profiles')}>去配置档页</button>}
          />
        </div></section>
      </div>
    );
  }

  return (
    <div className="page preferences model-settings">
      <PageHeader
        title="模型中心"
        description="按配置档选择模型，语音供应商由所有机器人共用。"
        meta={(
          <span className="cell-inline">
            <Badge tone="info">{bot?.name || botId}</Badge>
            {selectedId && <a className="btn btn-sm" href={'#/conversations?' + new URLSearchParams({ bot: botId, profile: selectedId })}>查看命中会话</a>}

            {totalDirtyCount > 0 ? <Badge tone="warn">{totalDirtyCount} 项未保存</Badge> : null}
          </span>
        )}
        actions={(
          <div className="models-profile">
            <label className="scope-select">
              <span className="scope-select-label">配置档</span>
              <select
                className="input select-compact"
                value={selectedId}
                disabled={saving}
                onChange={(event) => switchProfile(event.target.value)}
              >
                {profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}{profile.isDefault ? '（默认）' : ''}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      />

      {slotsBody ?? (
        <div className="settings-workspace">
          <Tabs items={tabItems} value={currentTab?.id ?? ''} onChange={id => { setTab(id); window.scrollTo(0, 0); }} />
          <div className="settings-content">
          {currentTab?.id === MORE_TAB ? moreContent
            : currentTab?.id === 'llm' ? llmContent
            : currentTab?.id === 'vision' ? visionContent
            : currentTab?.id === 'imagegen' && selected ? <section className="panel image-models">
              <ImageModels key={selected.id} profile={selected} botName={bot?.name} items={schema.data?.items ?? []} dirty={dirty} disabled={saving}
                change={patch => setDirty(prev => ({ ...prev, ...patch }))}
                onToggleNative={async (enable, affectedTools) => {
                  const curMode = String(getPath(selected.data, 'tools.mode', 'allow'));
                  const curAllow = Array.isArray(getPath(selected.data, 'tools.allow', []))
                    ? (getPath(selected.data, 'tools.allow', []) as string[]) : [];
                  const curDeny = Array.isArray(getPath(selected.data, 'tools.deny', []))
                    ? (getPath(selected.data, 'tools.deny', []) as string[]) : [];
                  const curGen = Boolean(getPath(selected.data, 'tools.capabilities.imagegen', false));
                  const curEdit = Boolean(getPath(selected.data, 'tools.capabilities.image_edit', curGen));
                  const toolsPatch: Record<string, unknown> = {};
                  if (enable) {
                    const nextDeny = curDeny.filter(name => !affectedTools.includes(name));
                    const nextAllow = curMode !== 'deny' && curAllow.length > 0
                      ? Array.from(new Set([...curAllow, ...affectedTools])) : curAllow;
                    const nextGen = (!curGen && !curEdit) ? true : curGen;
                    const nextEdit = (!curGen && !curEdit) ? true : curEdit;
                    toolsPatch.allow = nextAllow;
                    toolsPatch.deny = nextDeny;
                    toolsPatch.capabilities = { imagegen: nextGen, image_edit: nextEdit };
                  } else {
                    if (curMode !== 'deny' && curAllow.length > 0) {
                      const filtered = curAllow.filter(name => !affectedTools.includes(name));
                      // 避免删空后触发空白名单回退放行，仅在仍有剩余放行项时移除
                      if (filtered.length > 0) toolsPatch.allow = filtered;
                    }
                    toolsPatch.capabilities = { imagegen: false, image_edit: false };
                  }
                  try {
                    await api.updateProfile(selected.id, {
                      data: {
                        imagegen: { source: enable ? 'native' : 'external' },
                        tools: toolsPatch,
                      },
                      expected: { botId: selected.botId, updatedAt: selected.updatedAt },
                    });
                    setDirty((prev) => {
                      const next = { ...prev };
                      if (!enable) {
                        for (const key of Object.keys(next)) if (key.startsWith('imagegen.')) delete next[key];
                      }
                      delete next['imagegen.source'];
                      delete next['tools.capabilities.imagegen'];
                      delete next['tools.capabilities.image_edit'];
                      return next;
                    });
                    const hasEndpoint = Boolean(
                      String(dirty['imagegen.baseUrl'] ?? getPath(selected.data, 'imagegen.baseUrl', '')).trim()
                      && String(dirty['imagegen.model'] ?? getPath(selected.data, 'imagegen.model', '')).trim()
                      && String(dirty['imagegen.apiKey'] ?? getPath(selected.data, 'imagegen.apiKey', '')).trim(),
                    );
                    if (enable) {
                      notify(
                        hasEndpoint ? 'ok' : 'info',
                        hasEndpoint
                          ? '已开启 Buddy 原生生图并放行相关工具'
                          : '已开启 Buddy 原生生图并放行相关工具，请填写接口地址、密钥和模型后点击保存',
                      );
                    } else {
                      notify('ok', '已关闭 Buddy 原生生图，相关原生生图工具已停用');
                    }
                    await reloadState();
                  } catch (err) {
                    const error = toApiError(err);
                    notify('error', (enable ? '开启失败：' : '关闭失败：') + error.message, error.code);
                  }
                }}
                onUnblockTools={async (missing) => {
                  const curMode = String(getPath(selected.data, 'tools.mode', 'allow'));
                  const curAllow = Array.isArray(getPath(selected.data, 'tools.allow', []))
                    ? (getPath(selected.data, 'tools.allow', []) as string[]) : [];
                  const curDeny = Array.isArray(getPath(selected.data, 'tools.deny', []))
                    ? (getPath(selected.data, 'tools.deny', []) as string[]) : [];
                  const nextDeny = curDeny.filter(name => !missing.includes(name));
                  const nextAllow = curMode !== 'deny' && curAllow.length > 0
                    ? Array.from(new Set([...curAllow, ...missing])) : curAllow;
                  try {
                    await api.updateProfile(selected.id, {
                      data: { tools: { allow: nextAllow, deny: nextDeny } },
                      expected: { botId: selected.botId, updatedAt: selected.updatedAt },
                    });
                    notify('ok', '已放行原生绘图工具：' + missing.join('、'));
                    await reloadState();
                  } catch (err) {
                    const error = toApiError(err);
                    notify('error', '放行失败：' + error.message, error.code);
                  }
                }} />
              {saveBarFor('imagegen')}
            </section>
            : currentTab?.id === 'voice' ? voiceContent
            : genericContent}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={pendingSelectId !== null}
        title="切换配置档？"
        message={'当前配置档还有 ' + totalDirtyCount + ' 项未保存的修改，切换后将丢弃。'}
        confirmLabel="切换并丢弃"
        onConfirm={() => {
          if (pendingSelectId !== null) setSelectedId(pendingSelectId);
          setPendingSelectId(null);
        }}
        onCancel={() => setPendingSelectId(null)}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除 TTS 供应商"
        message={<>确定删除供应商「<strong>{deleteTarget?.name}</strong>」？引用它的配置档选择会失效，需要重新选择。</>}
        confirmLabel="删除"
        busy={deletingProvider}
        onConfirm={() => void deleteProvider()}
        onCancel={() => { if (!deletingProvider) setDeleteTarget(null); }}
      />

      <Drawer
        open={drawer !== null}
        title={(drawer?.mode === 'edit' ? '编辑' : '新增') + (drawer ? groupLabelOf(drawer.groupId) : 'TTS') + '供应商'}
        subtitle={draft ? groupLabelOf(drawer?.groupId ?? 'default') + ' · ' + (kindById.get(draft.kind)?.label ?? '') : undefined}
        width={560}
        onClose={() => { if (!savingProvider) closeEditor(); }}
        footer={(
          <>
            <button type="button" className="btn btn-ghost" onClick={closeEditor} disabled={savingProvider}>取消</button>
            <button type="button" className="btn btn-primary" onClick={() => void saveProvider()} disabled={savingProvider}>
              {savingProvider ? '保存中…' : '保存供应商'}
            </button>
          </>
        )}
      >
        {draft ? (
          <div className="form-stack">
            {draftError ? (
              <div className="note note-error compact" role="alert">
                <span className="note-title">{draftError}</span>
              </div>
            ) : null}
            <Field label="供应商名称" htmlFor="tts-provider-name" required>
              <input
                id="tts-provider-name"
                className="input"
                maxLength={80}
                value={draft.name}
                onChange={(event) => setDraft((prev) => (prev ? { ...prev, name: event.target.value } : prev))}
              />
            </Field>
            <Field
              label="供应商类型"
              htmlFor="tts-provider-kind"
              help={kindById.get(draft.kind)?.desc}
            >
              <select
                id="tts-provider-kind"
                className="input"
                value={draft.kind}
                disabled={drawer?.mode === 'edit'}
                onChange={(event) => changeDraftKind(event.target.value)}
              >
                {kindsOfGroup(drawer?.groupId ?? 'default').map((kind) => (
                  <option key={kind.id} value={kind.id}>{kind.label}</option>
                ))}
              </select>
            </Field>
            <Field label="启用" help="停用后不会参与默认回退，配置档显式选择也会失败。">
              <button
                type="button"
                role="switch"
                aria-checked={draft.enabled}
                className={'switch' + (draft.enabled ? ' on' : '')}
                onClick={() => setDraft((prev) => (prev ? { ...prev, enabled: !prev.enabled } : prev))}
              >
                <span className="switch-thumb" aria-hidden="true" />
                <span className="switch-text">{draft.enabled ? '启用' : '停用'}</span>
              </button>
            </Field>

            {(() => {
              const kind = kindById.get(draft.kind);
              if (!kind) return null;
              return kind.fields.map((field) => (
                <Field
                  key={field.key}
                  label={field.label}
                  htmlFor={'tts-field-' + field.key}
                  required={field.required}
                  help={field.help}
                  wide={field.type === 'textarea' || field.type === 'json'}
                >
                  {renderKindField(kind, field)}
                </Field>
              ));
            })()}

            {(() => {
              const kind = kindById.get(draft.kind);
              if (!kind || (!kind.needsSecret && kind.secretLabel === '')) return null;
              const editing = drawer?.mode === 'edit';
              const hasSecret = drawer?.provider?.hasSecret ?? false;
              const placeholder = editing && hasSecret
                ? '已配置密钥，留空保留原值'
                : kind.secretPlaceholder || '填写 API Key';
              const help = [
                kind.secretHelp || '',
                editing ? '编辑时留空表示保留已保存的密钥。' : '密钥只写不读，保存后不会回显。',
              ].filter(Boolean).join(' ');
              return (
                <Field label={kind.secretLabel || 'API Key'} htmlFor="tts-provider-secret" required={kind.needsSecret && !editing} help={help}>
                  <input
                    id="tts-provider-secret"
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    placeholder={placeholder}
                    value={draft.secret}
                    onChange={(event) => setDraft((prev) => (prev ? { ...prev, secret: event.target.value } : prev))}
                  />
                </Field>
              );
            })()}
          </div>
        ) : null}
      </Drawer>

      {picker ? createPortal(
        <div
          className="overlay center"
          onMouseDown={(event) => { if (event.target === event.currentTarget) closeAudioPicker(); }}
        >
          <div className="modal file-picker" role="dialog" aria-modal="true" aria-label="选择克隆样本音频">
            <div className="file-picker-head">
              <div>
                <h2 className="modal-title">选择克隆样本音频</h2>
                <p className="file-picker-hint">只显示目录和音频文件；选中后只保存本机路径，不会上传到第三方服务。</p>
              </div>
              <button type="button" className="drawer-close" onClick={closeAudioPicker} aria-label="关闭">×</button>
            </div>
            <div className="file-picker-roots">
              {(pickerData?.roots ?? []).map((root) => {
                const active = Boolean(pickerData && (pickerData.path === root.path || pickerData.path.startsWith(root.path + '/')));
                return (
                  <button
                    key={root.id}
                    type="button"
                    className={'btn btn-sm btn-ghost file-picker-root' + (active ? ' active' : '')}
                    onClick={() => void loadPicker(root.path)}
                  >
                    {root.label}
                  </button>
                );
              })}
            </div>
            <div className="file-picker-path mono" title={pickerData?.path ?? ''}>
              {pickerLoading ? '加载中…' : (pickerData?.path ?? '')}
            </div>
            <div className="file-picker-body">
              {pickerLoading ? (
                <span className="skeleton skeleton-block" />
              ) : pickerError ? (
                <div className="note note-error compact" role="alert">
                  <span className="note-title">{pickerError}</span>
                </div>
              ) : pickerData ? (
                <>
                  {pickerData.parent ? (
                    <button type="button" className="file-entry dir" onClick={() => void loadPicker(pickerData.parent ?? undefined)}>
                      <span className="file-entry-icon" aria-hidden="true">↑</span>
                      <span className="file-entry-name">上一级</span>
                    </button>
                  ) : null}
                  {pickerData.entries.length === 0 ? (
                    <p className="muted file-picker-empty">这个目录没有子目录或音频文件。</p>
                  ) : pickerData.entries.map((entry) => (
                    entry.type === 'dir' ? (
                      <button key={entry.path} type="button" className="file-entry dir" onClick={() => void loadPicker(entry.path)}>
                        <span className="file-entry-icon" aria-hidden="true">▸</span>
                        <span className="file-entry-name">{entry.name}</span>
                        <span className="file-entry-pick">进入</span>
                      </button>
                    ) : (
                      <button key={entry.path} type="button" className="file-entry file" onClick={() => chooseAudioFile(entry.path)}>
                        <span className="file-entry-icon" aria-hidden="true">♪</span>
                        <span className="file-entry-name">{entry.name}</span>
                        {typeof entry.size === 'number' ? <span className="file-entry-meta mono">{fmtBytes(entry.size)}</span> : null}
                        <span className="file-entry-pick">选择</span>
                      </button>
                    )
                  ))}
                </>
              ) : null}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={closeAudioPicker}>取消</button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}
