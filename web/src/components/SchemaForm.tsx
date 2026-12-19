/**
 * components/SchemaForm —— 由 GET /api/schema 元数据驱动的设置表单。
 *
 * 设置页与配置档编辑器共用：
 *  - 按 section 排序分组，widget 决定控件（switch/radio/select/number/text/textarea/tags/json）；
 *  - values 是“层内已有值”，dirty 是本次编辑的差异（页面保存时只提交差异）；
 *  - 不写死任何字段清单——新增设置只要改 core/config/schema.js。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { api, toApiError } from '../api/client';
import { useApi, type AsyncState } from '../state/useApi';
import type { LlmCatalog, SchemaItem, SchemaPayload } from '../api/types';
import { getPath } from '../lib/objects';
import { modelFieldProps } from '../lib/modelFields';
import { prettyJson } from '../lib/format';
import { Field } from './Field';

type Widget = 'switch' | 'radio' | 'select' | 'number' | 'text' | 'password' | 'textarea' | 'tags' | 'json';

// 同一次渲染中模型、预设和推理强度共用一份目录。重新进入页面时重新读取宿主。
let inFlight: Promise<LlmCatalog> | undefined;
export function useModelCatalog(items: SchemaItem[]) {
  const needed = items.some(item => item.optionsFrom?.startsWith('llm') || item.key === 'model.preset' || /reasoningEffort$/i.test(item.key));
  return useApi(async () => {
    if (!needed) return null;
    inFlight ??= api.llmCatalog().finally(() => { inFlight = undefined; });
    return inFlight;
  }, [needed]);
}

export type SchemaOptionsSource = 'ttsProviders' | 'asrProviders';
interface DynamicOption { value: string; label: string }
const dynamicOptionCache = new Map<SchemaOptionsSource, Promise<DynamicOption[]>>();
function isOptionsSource(value?: string): value is SchemaOptionsSource {
  return value === 'ttsProviders' || value === 'asrProviders';
}
async function fetchDynamicOptions(source: SchemaOptionsSource): Promise<DynamicOption[]> {
  const payload = await api.ttsProviders();
  const wantAsr = source === 'asrProviders';
  return payload.providers
    .filter(provider => wantAsr ? provider.capability === 'asr' : provider.capability !== 'asr')
    .map(provider => ({ value: provider.id, label: provider.name + ' · ' + provider.id }));
}

function loadDynamicOptions(source: SchemaOptionsSource): Promise<DynamicOption[]> {
  const cached = dynamicOptionCache.get(source);
  if (cached) return cached;
  const task = fetchDynamicOptions(source);
  dynamicOptionCache.set(source, task);
  // 失败不缓存：下次挂载/重试重新请求（当前值仍由选项兜底保留）。
  task.catch(() => {
    if (dynamicOptionCache.get(source) === task) dynamicOptionCache.delete(source);
  });
  return task;
}

/** 清空动态候选缓存；供应商 CRUD 等写操作后调用，下一次渲染重新拉取。 */
export function invalidateSchemaOptions(source?: SchemaOptionsSource): void {
  if (source === undefined) dynamicOptionCache.clear();
  else dynamicOptionCache.delete(source);
}

/** optionsFrom 下拉：异步候选 + 失败时把当前值保留成一个选项。 */
function DynamicSelect({ id, item, value, onChange, disabled, revision }: {
  id: string;
  item: SchemaItem;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  revision?: number;
}) {
  const source = isOptionsSource(item.optionsFrom) ? item.optionsFrom : null;
  const [options, setOptions] = useState<DynamicOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!source) return;
    let alive = true;
    setLoading(true);
    setError(null);
    loadDynamicOptions(source)
      .then((next) => {
        if (!alive) return;
        setOptions(next);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setOptions([]);
        setError(toApiError(err).message);
        setLoading(false);
      });
    return () => { alive = false; };
  }, [source, attempt, revision]);

  const current = String(value ?? '');
  const merged = useMemo(() => {
    const next = [...options];
    if (current !== '' && !next.some((option) => option.value === current)) {
      next.unshift({ value: current, label: current + '（当前值）' });
    }
    return next;
  }, [options, current]);

  if (!source) return null;

  return (
    <div className="dynamic-select">
      <select
        id={id}
        className="input"
        value={current}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">跟随默认 / 留空</option>
        {merged.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
      {loading ? <p className="field-help">正在加载候选…</p> : null}
      {error ? (
        <p className="field-error">
          {'候选加载失败：' + error + '；当前值已保留。'}
          <button type="button" className="link-btn" onClick={() => setAttempt((count) => count + 1)}>重试</button>
        </p>
      ) : null}
      {!loading && !error && merged.length === 0 ? <p className="field-help">暂无候选，可留空跟随默认。</p> : null}
    </div>
  );
}

function optionsOf(item: SchemaItem): Array<{ value: string; label: string }> {
  const raw = item.values ?? [];
  return raw.map((entry) => (typeof entry === 'string' ? { value: entry, label: entry } : entry));
}

export function resolveWidget(item: SchemaItem): Widget {
  const explicit = (item.widget || '').toLowerCase();
  if (['switch', 'radio', 'select', 'number', 'text', 'password', 'textarea', 'tags', 'json'].includes(explicit)) {
    return explicit as Widget;
  }
  switch ((item.type || '').toLowerCase()) {
    case 'boolean': return 'switch';
    case 'enum': return 'radio';
    case 'number': return 'number';
    case 'stringarray': return 'tags';
    case 'json': return 'json';
    default: return typeof item.default === 'object' && item.default !== null ? 'json' : 'text';
  }
}

const SCOPE_ORDER: Record<string, number> = { global: 10, bot: 20, profile: 30 };

function TagsInput({ id, value, onChange, disabled }: {
  id: string;
  value: unknown;
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState('');
  const tags = Array.isArray(value)
    ? value.map(String)
    : typeof value === 'string' && value !== ''
      ? value.split(',').map((part) => part.trim()).filter(Boolean)
      : [];

  const add = () => {
    const pieces = draft.split(/[,，\s]+/).map((part) => part.trim()).filter(Boolean);
    if (pieces.length === 0) return;
    const next = [...tags];
    for (const piece of pieces) if (!next.includes(piece)) next.push(piece);
    onChange(next);
    setDraft('');
  };

  return (
    <div className={'tags-input' + (disabled ? ' disabled' : '')}>
      {tags.length > 0 ? (
        <div className="tag-list">
          {tags.map((tag, index) => (
            <span key={tag + index} className="chip">
              <span className="mono">{tag}</span>
              <button
                type="button"
                className="chip-remove"
                aria-label={'移除 ' + tag}
                disabled={disabled}
                onClick={() => onChange(tags.filter((_, i) => i !== index))}
              >×</button>
            </span>
          ))}
        </div>
      ) : null}
      <input
        id={id}
        className="input tags-entry"
        value={draft}
        placeholder="输入后回车添加，支持逗号批量粘贴"
        disabled={disabled}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') { event.preventDefault(); add(); }
          if (event.key === 'Backspace' && draft === '' && tags.length > 0) onChange(tags.slice(0, -1));
        }}
        onBlur={() => { if (draft.trim() !== '') add(); }}
      />
    </div>
  );
}

function JsonInput({ id, value, onChange, disabled }: {
  id: string;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
}) {
  const [text, setText] = useState(() => prettyJson(value ?? {}));
  const [error, setError] = useState<string | null>(null);
  const lastEmitted = useRef(prettyJson(value ?? {}));

  const commit = (next: string) => {
    setText(next);
    if (next.trim() === '') {
      setError(null);
      lastEmitted.current = '';
      onChange({});
      return;
    }
    try {
      const parsed: unknown = JSON.parse(next);
      lastEmitted.current = prettyJson(parsed);
      setError(null);
      onChange(parsed);
    } catch (err) {
      setError('JSON 不合法：' + (err instanceof Error ? err.message : String(err)));
    }
  };

  useEffect(() => {
    const external = prettyJson(value ?? {});
    if (external === lastEmitted.current) return;
    // 外部值变化（切换配置档/丢弃修改）时同步编辑器内容
    lastEmitted.current = external;
    setText(external);
    setError(null);
  }, [value]);

  return (
    <div className="json-input">
      <textarea
        id={id}
        className="input mono textarea json-area"
        rows={5}
        value={text}
        disabled={disabled}
        spellCheck={false}
        onChange={(event) => commit(event.target.value)}
      />
      {error ? <p className="field-error">{error}</p> : null}
    </div>
  );
}

export function WidgetInput({ item, widget, id, value, onChange, disabled, optionsRevision, provider, choices, catalog }: {
  choices?: DynamicOption[];
  catalog?: AsyncState<LlmCatalog | null>;
  provider?: string;
  item: SchemaItem;
  widget: Widget;
  id: string;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  optionsRevision?: number;
}) {
  if (choices || item.optionsFrom === 'llmModels' || item.optionsFrom === 'llmProviders') {
    const current = String(value ?? '');
    const models = item.optionsFrom === 'llmModels';
    const options = new Map<string, string>();
    if (choices) {
      for (const option of choices) options.set(option.value, option.label);
    } else if (models) {
      options.set('', !provider ? '请先选择供应商' : current ? '跟随默认 / 留空' : '请选择模型');
      for (const row of catalog?.data?.models ?? []) {
        if (row.provider === provider && row.id) options.set(row.id, row.provider + ' / ' + row.name);
      }
    } else {
      options.set('', '跟随默认 / 留空');
      for (const row of catalog?.data?.providers ?? []) options.set(row.id, row.name === row.id ? row.id : row.name + ' · ' + row.id);
    }
    if (current && !options.has(current)) options.set(current, current + '（当前值）');
    return <div className="dynamic-select">
      <select id={id} className="input" value={current} disabled={disabled || catalog?.loading || options.size === 1}
        onChange={event => onChange(event.target.value)}>
        {Array.from(options, ([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
      {catalog?.error && <button className="link-btn" type="button" onClick={catalog.reload}>重新读取模型目录</button>}
    </div>;
  }
  // 声明了 optionsFrom 的设置项（provider/model/TTS 供应商）走异步候选下拉。
  if (isOptionsSource(item.optionsFrom)) {
    return (
      <DynamicSelect
        id={id}
        item={item}
        value={value}
        disabled={disabled}
        revision={optionsRevision}
        onChange={onChange}
      />
    );
  }

  const options = optionsOf(item);

  if (widget === 'switch') {
    const on = Boolean(value);
    return (
      <button
        type="button"
        id={id}
        role="switch"
        aria-checked={on}
        className={'switch' + (on ? ' on' : '')}
        disabled={disabled}
        onClick={() => onChange(!on)}
      >
        <span className="switch-thumb" aria-hidden="true" />
        <span className="switch-text">{on ? '开启' : '关闭'}</span>
      </button>
    );
  }

  if (widget === 'radio') {
    return (
      <div className="segmented" role="group" aria-labelledby={id}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className={'seg-btn' + (String(value ?? '') === option.value ? ' active' : '')}
            aria-pressed={String(value ?? '') === option.value}
            disabled={disabled}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    );
  }

  if (widget === 'select') {
    return (
      <select
        id={id}
        className="input"
        value={String(value ?? '')}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">跟随默认 / 留空</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    );
  }

  if (widget === 'number') {
    return (
      <input
        id={id}
        type="number"
        className="input mono"
        value={typeof value === 'number' ? value : value === undefined || value === null || value === '' ? '' : String(value)}
        min={item.min}
        max={item.max}
        step={item.step}
        disabled={disabled}
        onChange={(event) => {
          const raw = event.target.value;
          onChange(raw === '' ? null : Number(raw));
        }}
      />
    );
  }

  if (widget === 'textarea') {
    return (
      <textarea
        id={id}
        className="input textarea"
        rows={4}
        value={typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }

  if (widget === 'tags') {
    return <TagsInput id={id} value={value} disabled={disabled} onChange={onChange} />;
  }

  if (widget === 'json') {
    return <JsonInput id={id} value={value} disabled={disabled} onChange={onChange} />;
  }

  if (widget === 'password') {
    return (
      <input
        id={id}
        type="password"
        autoComplete="off"
        className="input mono"
        value={typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)}
        placeholder="留空保持不变"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }

  return (
    <input
      id={id}
      type="text"
      className="input"
      value={typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

export function SchemaForm({
  payload, values, dirty, onChange, scopes, showScope = true, showProfileSource = false, disabled = false, sectionId, optionsRevision, onRestore, modelCatalog,
}: {
  modelCatalog?: AsyncState<LlmCatalog | null>;
  payload: SchemaPayload;
  values: Record<string, unknown>;
  dirty: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  scopes?: Array<'global' | 'bot' | 'profile'>;
  showScope?: boolean;
  showProfileSource?: boolean;
  disabled?: boolean;
  /** 系统设置页：把控制台覆盖值恢复为启动配置。 */
  onRestore?: (key: string) => void;
  /** 只渲染指定分节（配置档页的 section 子 tab）；不传则渲染全部分节。 */
  sectionId?: string;
  /** 递增触发 optionsFrom 候选重新拉取（配合 invalidateSchemaOptions 使用）。 */
  optionsRevision?: number;
}) {
  const localCatalog = useModelCatalog(modelCatalog ? [] : payload.items.filter(item => !sectionId || item.section === sectionId));
  const catalog = modelCatalog ?? localCatalog;
  const groups = useMemo(() => {
    const sectionMap = new Map(payload.sections.map((section) => [section.id, section]));
    const items = payload.items.filter((item) => {
      if (scopes && !(item.scope && scopes.includes(item.scope))) return false;
      if (sectionId !== undefined && (item.section || 'other') !== sectionId) return false;
      return true;
    });
    const grouped = new Map<string, { section: { id: string; label: string; order: number; desc?: string }; items: SchemaItem[] }>();
    for (const item of items) {
      const id = item.section || 'other';
      let entry = grouped.get(id);
      if (!entry) {
        const section = sectionMap.get(id);
        entry = {
          section: {
            id,
            label: section?.label || (id === 'other' ? '其他' : id),
            order: section?.order ?? (id === 'other' ? 999 : 500),
            desc: section?.desc,
          },
          items: [],
        };
        grouped.set(id, entry);
      }
      entry.items.push(item);
    }
    return [...grouped.values()].sort((a, b) => {
      if (a.section.order !== b.section.order) return a.section.order - b.section.order;
      return SCOPE_ORDER[a.section.id] ?? 0;
    });
  }, [payload, scopes, sectionId]);

  const renderField = (item: SchemaItem) => {
    const widget = resolveWidget(item);
    const isDirty = Object.prototype.hasOwnProperty.call(dirty, item.key);
    const saved = getPath(values, item.key);
    const value = isDirty ? dirty[item.key] : saved === undefined ? item.default : saved;
    const wide = widget === 'textarea' || widget === 'json' || widget === 'tags';
    return (
      <Field
        key={item.key}
        label={(
          <span className="field-label-text">
            <span>{item.label || item.key}</span>
            {showProfileSource && item.scope === 'profile' && !item.source && (
              <span className={'meta-badge ' + (isDirty ? 'apply-bot-restart' : saved === undefined ? 'source-startup' : 'source-console')}>
                {isDirty ? '未保存' : saved === undefined ? '内置默认' : '配置档值'}
              </span>
            )}
            {item.source ? (
              <span className={'meta-badge source-' + item.source}>
                {item.source === 'console' ? '控制台' : '启动配置'}
              </span>
            ) : null}
            {item.apply ? (
              <span className={'meta-badge apply-' + item.apply}>
                {item.apply === 'hot' ? '即时' : item.apply === 'bot-restart' ? '重启机器人' : item.apply === 'console-restart' ? '切换控制台' : '重启 dsh'}
              </span>
            ) : null}
            {onRestore && item.source === 'console' && !isDirty ? (
              <button
                type="button"
                className="meta-restore"
                title="恢复为启动配置（删除控制台覆盖值）"
                onClick={(event) => { event.preventDefault(); event.stopPropagation(); onRestore(item.key); }}
              >恢复</button>
            ) : null}
          </span>
        )}
        htmlFor={'schema-' + item.key}
        help={item.help}
        scope={showScope ? item.scope : undefined}
        wide={wide}
      >
        <WidgetInput
          item={item}
          widget={widget}
          id={'schema-' + item.key}
          value={value}
          disabled={disabled}
          optionsRevision={optionsRevision}
          catalog={catalog} {...modelFieldProps(item.key, values, dirty, onChange, catalog.data)}
        />
      </Field>
    );
  };

  if (groups.length === 0) {
    return sectionId === undefined ? null : <p className="muted">该分区暂无可用设置项。</p>;
  }

  // 单分区模式：父级已经用子 tab 表达了分区名，这里只渲染字段网格。
  if (sectionId !== undefined) {
    return (
      <div className="schema-form">
        <div className="fields-grid">{groups[0].items.map(renderField)}</div>
      </div>
    );
  }

  return (
    <div className="schema-form">
      {groups.map((group) => (
        <section className="schema-section" key={group.section.id}>
          <header className="schema-section-head">
            <h2 className="schema-section-title">{group.section.label}</h2>
            {group.section.desc ? <p className="schema-section-desc">{group.section.desc}</p> : null}
          </header>
          <div className="fields-grid">{group.items.map(renderField)}</div>
        </section>
      ))}
    </div>
  );
}

/** 设置表单的分组顺序导出给页面做骨架/传参。 */
export type { Widget };
