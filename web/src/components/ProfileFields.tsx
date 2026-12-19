import type { ReactNode } from 'react';

import { api } from '../api/client';
import type { SchemaItem } from '../api/types';
import { getPath } from '../lib/objects';
import { modelFieldProps, modelPair, resetEffort } from '../lib/modelFields';
import { useApi } from '../state/useApi';
import { resolveWidget, useModelCatalog, WidgetInput } from './SchemaForm';

const common = [
  ['reply.enabled', '启用回复', '关闭后停止自动回复'],
  ['reply.mode', '回复方式', '决定何时参与群聊'],
  ['persona.activeCardId', '人格卡', '控制说话风格'],
  ['model.model', '对话模型', '当前配置档使用的模型'],
  ['memory.enabled', '长期记忆', '为对话召回相关内容'],
  ['daily.enabled', '定时群日报', '开启后按计划生成日报，可能发送到群聊'],
] as const;

export function commonSettings(items: SchemaItem[]) {
  return common.flatMap(([key, label, help]) => {
    const item = items.find(entry => entry.key === key && entry.scope === 'profile');
    return item ? [{ ...item, label, help }] : [];
  });
}

export function Choice({ id, selected, options, onSelect, fallback, disabled }: {
  id: string;
  selected: string;
  options: { value: string; label: string }[];
  onSelect: (value: string) => void;
  fallback?: string;
  disabled: boolean;
}) {
  const missing = selected && !options.some(option => option.value === selected);
  return (
    <select className="input" id={id} value={selected} disabled={disabled} onChange={e => onSelect(e.target.value)}>
      {missing && <option value={selected}>{fallback || selected}（当前值）</option>}
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  );
}

function CatalogStatus({ error, reload }: { error: Error | null; reload: () => void }) {
  return error && <p className="field-error">候选读取失败，已保留当前值。<button type="button" className="link-btn" onClick={reload}>重试</button></p>;
}

interface Props {
  items: SchemaItem[];
  values: Record<string, unknown>;
  dirty: Record<string, unknown>;
  botId: string;
  commonView?: boolean;
  disabled: boolean;
  onChange: (key: string, value: unknown) => void;
  onUndo: (keys: string[]) => void;
}

export function ProfileFields({ items, values, dirty, botId, commonView, disabled, onChange, onUndo }: Props) {
  const needsPersonas = items.some(item => item.key === 'persona.activeCardId');
  const personas = useApi(signal => needsPersonas ? api.listPersonas(botId, signal) : Promise.resolve([]), [botId, needsPersonas]);
  const models = useModelCatalog(items);
  const current = (key: string, fallback?: unknown) => Object.hasOwn(dirty, key) ? dirty[key] : getPath(values, key, fallback);

  return <div className="profile-rows">{items.map(item => {
    const id = 'schema-' + item.key;
    const value = current(item.key, item.default);
    const widget = resolveWidget(item);
    const commonModel = commonView && item.key === 'model.model';
    const keys = modelPair(item.key) ?? [item.key];
    const modified = commonModel ? keys.some(key => Object.hasOwn(dirty, key)) : Object.hasOwn(dirty, item.key);
    const source = keys.some(key => getPath(values, key) !== undefined) ? '配置档值' : '内置默认';
    const wide = ['tags', 'json', 'textarea'].includes(widget);
    let control: ReactNode;
    if (item.key === 'persona.activeCardId') {
      control = <>
        <Choice id={id} selected={String(value ?? '')} disabled={disabled || personas.loading}
          options={[{ value: '', label: '跟随机器人' }, ...(personas.data ?? []).map(card => ({ value: card.id, label: card.name }))]}
          onSelect={next => onChange(item.key, next)} />
        <CatalogStatus error={personas.error} reload={personas.reload} />
      </>;
    } else if (commonModel) {
      const provider = String(current('model.provider', '') ?? '');
      const model = String(value ?? '');
      const routes = (models.data?.models ?? []).map(entry => ({
        value: JSON.stringify([entry.provider, entry.id]), label: entry.provider + ' / ' + entry.name,
      }));
      control = <>
        <Choice id={id} disabled={disabled || models.loading} selected={JSON.stringify([provider, model])}
          fallback={[provider, model].filter(Boolean).join(' / ')}
          options={[{ value: '["",""]', label: '跟随会话' }, ...routes]}
          onSelect={next => {
            const [nextProvider, nextModel] = JSON.parse(next);
            resetEffort('model.provider', values, dirty, onChange);
            onChange('model.provider', nextProvider);
            onChange('model.model', nextModel);
          }} />
        <CatalogStatus error={models.error} reload={models.reload} />
      </>;
    } else if (widget === 'radio') {
      const options = (item.values ?? []).map(option => {
        if (typeof option === 'string') return { value: option, label: option };
        if (item.key === 'reply.mode' && option.value === 'mention') return { ...option, label: '仅 @ 或引用时' };
        return option;
      });
      control = <Choice id={id} selected={String(value ?? '')} disabled={disabled} options={options}
        onSelect={next => onChange(item.key, next)} />;
    } else {
      control = <WidgetInput id={id} item={item} widget={widget} value={value} disabled={disabled}
        catalog={models} {...modelFieldProps(item.key, values, dirty, onChange, models.data)} />;
    }
    return (
      <div key={item.key} className={'profile-row field' + (wide ? ' long-input' : '') + (widget === 'switch' ? ' boolean' : '')}>
        <div className="profile-copy">
          <label htmlFor={id} title={source}>{item.label || item.key}</label>
          {(item.help || item.description) && <p>{item.help || item.description}</p>}
          {modified && <button className="link-btn" type="button" disabled={disabled} onClick={() => onUndo(keys)}>未保存 · 还原</button>}
        </div>
        <div className="profile-control">{control}</div>
      </div>
    );
  })}</div>;
}
