import { getPath } from './objects';

const pairs = [
  ['model.provider', 'model.model', '对话'],
  ['vision.provider', 'vision.model', '视觉'],
  ['memory.extractProvider', 'memory.extractModel', '记忆提炼'],
];

type Values = Record<string, unknown>;

export function modelPair(key: string) {
  return pairs.find(([provider, model]) => key === provider || key === model)?.slice(0, 2);
}

export function modelFieldProps(key: string, values: Values, dirty: Values, change: (key: string, value: unknown) => void) {
  const [provider, model] = modelPair(key) ?? [];
  return {
    provider: key === model ? String(dirty[provider] ?? getPath(values, provider) ?? '') : undefined,
    onChange(value: unknown) {
      change(key, value);
      // 切换供应商时，即使两边同名也需要重新选择。清空模型则整对回到默认。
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
