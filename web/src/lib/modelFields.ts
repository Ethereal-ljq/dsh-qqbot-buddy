import type { LlmCatalog } from '../api/types';
import { getPath } from './objects';

export const taskModels = [
  { label: '群日报', key: 'daily', help: '汇总群聊，生成定时和手动日报。' },
  { label: '关系评估', key: 'relation', help: '根据群聊证据评估群友关系变化。' },
  { label: '记忆提炼', key: 'memory', help: '从会话记录中提炼长期记忆，适用于自动和手动提炼。' },
  { label: '绘图改稿', key: 'imageRevision', help: '仅用于兼容流程的文字改稿。对话中的卡片修改仍由主模型处理，出图模型在「图像生成」中设置。' },
].map(task => ({
  ...task,
  provider: task.key === 'memory' ? 'memory.extractProvider' : 'taskModels.' + task.key + '.provider',
  model: task.key === 'memory' ? 'memory.extractModel' : 'taskModels.' + task.key + '.model',
  effort: task.key === 'memory' ? 'memory.extractReasoningEffort' : 'taskModels.' + task.key + '.reasoningEffort',
  followSession: task.key === 'memory' || task.key === 'imageRevision',
}));

const pairs = [
  ['model.provider', 'model.model', '对话', 'model.reasoningEffort'],
  ['vision.provider', 'vision.model', '视觉', 'vision.reasoningEffort'],
  ...taskModels.map(task => [task.provider, task.model, task.label, task.effort]),
];

type Values = Record<string, unknown>;

export function modelPair(key: string) {
  const pair = pairs.find(([provider, model]) => key === provider || key === model);
  if (pair) return [pair[0], pair[1], pair[3]];
}

export function effortOptions(key: string, values: Values, dirty: Values, catalog?: LlmCatalog | null) {
  const pair = pairs.find(item => item[3] === key);
  if (!pair) return [];
  const [providerKey, modelKey] = pair;
  const read = (field: string) => String(dirty[field] ?? getPath(values, field) ?? '').trim();
  let provider = read(providerKey), model = read(modelKey);
  if (!provider && !model && providerKey !== 'vision.provider') {
    provider = read('model.provider');
    model = read('model.model');
    if (!provider && !model && catalog?.default) ({ provider, model } = catalog.default);
  }
  const reasoning = catalog?.models.find(row => row.provider === provider && row.id === model)?.reasoning;
  const fallback = reasoning?.efforts.find(item => item.id === reasoning.defaultEffort);
  const lowLevel = reasoning?.efforts.find(item => item.id === 'low');
  const low = ['taskModels.daily.reasoningEffort', 'taskModels.relation.reasoningEffort', 'memory.extractReasoningEffort'].includes(key);
  const label = !provider || !model ? '选择模型后可设置' : reasoning === null ? '模型不支持调节'
    : !reasoning ? '未获取到档位' : low && lowLevel ? '任务默认（' + lowLevel.name + '）'
    : fallback ? '模型默认（' + fallback.name + '）' : '模型默认';
  return [{ value: '', label: read(key) && !reasoning ? '清除已选强度' : label }, ...(reasoning?.efforts ?? []).map(item => ({ value: item.id, label: item.name }))];
}

export function resetEffort(key: string, values: Values, dirty: Values, change: (key: string, value: unknown) => void) {
  const [provider, , effort] = modelPair(key) ?? [];
  const current = (k: string) => dirty[k] ?? getPath(values, k);
  if (effort && current(effort)) change(effort, '');
  if (provider === 'model.provider') {
    for (const task of taskModels) {
      if (!current(task.provider) && !current(task.model) && current(task.effort)) change(task.effort, '');
    }
  }
}

export function modelFieldProps(key: string, values: Values, dirty: Values, change: (key: string, value: unknown) => void, catalog?: LlmCatalog | null) {
  const [provider, model] = modelPair(key) ?? [];
  return {
    provider: key === model ? String(dirty[provider] ?? getPath(values, provider) ?? '') : undefined,
    choices: pairs.some(pair => pair[3] === key) ? effortOptions(key, values, dirty, catalog)
      : key === 'model.preset' ? [{ value: '', label: 'Buddy 内置预设' }, ...(catalog?.presets ?? []).map(p => ({ value: p.id, label: p.name }))] : undefined,
    onChange(value: unknown) {
      change(key, value);
      if (!provider) return;
      resetEffort(key, values, dirty, change);
      if (key === provider) change(model, '');
      if (key === model && value === '') change(provider, '');
    },
  };
}

export function modelPairError(values: Values, patch: Values) {
  for (const [provider, model, label] of pairs) {
    if (!Object.hasOwn(patch, provider) && !Object.hasOwn(patch, model)) continue;
    const current = (key: string) => String(patch[key] ?? getPath(values, key) ?? '').trim();
    if (Boolean(current(provider)) !== Boolean(current(model))) return '请为' + label + '选择供应商和模型，或将两项都留空。';
  }
}
