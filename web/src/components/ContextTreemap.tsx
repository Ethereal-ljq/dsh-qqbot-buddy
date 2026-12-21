/**
 * components/ContextTreemap —— 交互式「上下文与提示词占比」Treemap 可视化组件。
 *
 * 复用场景：
 *  1. 群聊与私聊 → 单群详情（按群查看真实上下文窗口或该群提示词构成）
 *  2. 机器人详情 → 会话上下文（按群筛选 + 每步真实 Token 与缓存命中率）
 *  3. 配置档 → 提示词预览（静态可缓存前缀占比 + 各段构成，点击色块直达原文）
 */
import { useMemo, useState } from 'react';
import { copyToClipboard } from '../lib/clipboard';
import './context-treemap.css';

export type TreemapTone = 'purple' | 'cyan' | 'indigo' | 'amber' | 'emerald' | 'orange' | 'blue' | 'free';

export interface ContextTreemapItem {
  id: string;
  label: string;
  category: string;
  value: number;
  tone: TreemapTone;
  detail?: string;
  /** 点击该块时直接展开查看的实际提示词或工具清单内容。 */
  content?: string;
  /** 无正文时的友好说明。 */
  emptyHint?: string;
}

/** 根据 PromptPreview 响应构造 Treemap 分项与静态缓存前缀占比。 */
export function buildPromptTreemapData(data: {
  source?: string;
  sections?: Array<{ name: string; label?: string; text?: string; chars: number; empty?: boolean }>;
  contextSections?: Array<{ name: string; label?: string; text?: string; chars: number; empty?: boolean }>;
  toolChars?: number;
  tools?: Array<{ name: string; schemaChars?: number; tier?: string; description?: string }>;
}) {
  const items: ContextTreemapItem[] = [];
  let staticChars = 0;
  let dynamicChars = 0;

  for (const sec of data.sections ?? []) {
    if (!sec.chars || sec.chars <= 0) continue;
    staticChars += sec.chars;
    let tone: TreemapTone = 'indigo';
    let category = '系统提示词';
    if (sec.name === 'deployment:persona-prefix') {
      tone = 'purple';
      category = '系统人设';
    } else if (sec.name === 'qqbot:guide') {
      tone = 'cyan';
      category = '工具指引';
    } else if (sec.name === 'deployment:persona-suffix') {
      tone = 'indigo';
      category = '环境后缀';
    }
    items.push({
      id: 'sec:' + sec.name,
      label: sec.label || sec.name,
      category,
      value: sec.chars,
      tone,
      detail: '静态系统段（每轮复用缓存前缀）',
      content: typeof sec.text === 'string' ? sec.text : undefined,
      emptyHint: '当前分段暂无可展示文本。',
    });
  }

  const toolChars = typeof data.toolChars === 'number' && data.toolChars > 0 ? data.toolChars : 0;
  if (toolChars > 0) {
    staticChars += toolChars;
    const tools = Array.isArray(data.tools) ? data.tools : [];
    const count = tools.length;
    const sorted = [...tools].sort((a, b) => (b.schemaChars || 0) - (a.schemaChars || 0) || a.name.localeCompare(b.name));
    const lines = sorted.map((t) => {
      const chars = typeof t.schemaChars === 'number' ? t.schemaChars : 0;
      const share = toolChars > 0 ? ((chars / toolChars) * 100).toFixed(1) + '%' : '';
      const tier = t.tier ? ' [' + t.tier + ']' : '';
      return `${t.name}${tier} — ${chars.toLocaleString('zh-CN')} 字符${share ? ' (' + share + ')' : ''}`;
    });
    items.push({
      id: 'tools:schema',
      label: count > 0 ? `工具定义 ×${count}` : '工具定义',
      category: '工具',
      value: toolChars,
      tone: 'cyan',
      detail: '本轮声明的工具 JSON Schema 字符数',
      content: lines.length > 0 ? lines.join('\n') : undefined,
      emptyHint: '本轮声明的工具 Schema 字符数共 ' + toolChars.toLocaleString('zh-CN') + ' 字符。',
    });
  }

  for (const ctx of data.contextSections ?? []) {
    if (!ctx.chars || ctx.chars <= 0) continue;
    dynamicChars += ctx.chars;
    let tone: TreemapTone = 'amber';
    let category = '运行时上下文';
    if (ctx.name === 'qqbot:memory') {
      tone = 'amber';
      category = '长期记忆';
    } else if (ctx.name === 'qqbot:knowledge') {
      tone = 'orange';
      category = '知识库';
    } else if (ctx.name === 'qqbot:members') {
      tone = 'emerald';
      category = '群友画像';
    } else if (ctx.name === 'qqbot:env') {
      tone = 'blue';
      category = '会话环境';
    }
    items.push({
      id: 'ctx:' + ctx.name,
      label: ctx.label || ctx.name,
      category,
      value: ctx.chars,
      tone,
      detail: '尾部动态上下文（不打穿前缀缓存）',
      content: typeof ctx.text === 'string' ? ctx.text : undefined,
      emptyHint: '当前动态上下文分段暂无内容。',
    });
  }

  const total = staticChars + dynamicChars;
  const staticPct = total > 0 ? (staticChars / total) * 100 : null;
  return { items, total, staticChars, dynamicChars, staticPct };
}

const ACTIVATION_LABELS: Record<string, string> = {
  entry: '激活入口',
  active: '常驻',
  named: '点名激活',
  group: '分组激活',
  unknown: '未知',
};

/** 根据实时 Diagnostics Step 构造 Treemap 分项与真实缓存命中率。 */
export function buildStepTreemapData(step: {
  usage?: { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; outputTokens?: number } | null;
  promptChars?: Partial<Record<'persona' | 'guide' | 'suffix' | 'memory' | 'knowledge' | 'members' | 'env', number>> | null;
  promptTexts?: Partial<Record<'persona' | 'guide' | 'suffix' | 'memory' | 'knowledge' | 'members' | 'env', string>> | null;
  tools?: {
    names?: string[];
    schemaChars?: number;
    activation?: Record<string, string>;
    levels?: Record<string, string>;
    levelChars?: Record<string, number>;
  } | null;
}) {
  const items: ContextTreemapItem[] = [];
  const p = step.promptChars ?? {};
  const texts = step.promptTexts ?? {};
  const entries: Array<[keyof typeof p, string, string, TreemapTone, string]> = [
    ['persona', '系统人设', '系统提示词', 'purple', '静态系统人设段（缓存前缀）'],
    ['guide', '工具指引', '工具', 'cyan', '当前步骤可见工具的使用指引'],
    ['suffix', '环境后缀', '系统提示词', 'indigo', 'QQ 场景对话规则与格式约定'],
    ['memory', '长期记忆', '记忆', 'amber', '本轮按发言召回的长期记忆与近期背景'],
    ['knowledge', '知识库', '知识', 'orange', '本轮常驻知识与命中知识片段'],
    ['members', '群友画像', '群友', 'emerald', '本轮当前发言人与本群提及群友画像'],
    ['env', '会话环境', '运行环境', 'blue', '本群信息、OpenID、群主与当前时间'],
  ];
  for (const [k, label, category, tone, detail] of entries) {
    const val = Number(p[k]) || 0;
    const rawText = typeof texts[k] === 'string' ? texts[k] : undefined;
    if (val > 0) {
      items.push({
        id: 'p:' + k,
        label,
        category,
        value: val,
        tone,
        detail,
        content: rawText,
        emptyHint: '该步骤记录时未采集正文；新对话产生后点击即可查看该段实际提示词。',
      });
    }
  }
  const schemaChars = Number(step.tools?.schemaChars) || 0;
  if (schemaChars > 0) {
    const names = step.tools?.names ?? [];
    const cnt = names.length;
    const lines: string[] = [];
    if (step.tools?.levelChars) {
      const lc = step.tools.levelChars;
      lines.push(
        `层级字符统计：L0=${(lc.L0 ?? 0).toLocaleString('zh-CN')} · L1=${(lc.L1 ?? 0).toLocaleString('zh-CN')} · L2=${(lc.L2 ?? 0).toLocaleString('zh-CN')} · L3=${(lc.L3 ?? 0).toLocaleString('zh-CN')}`,
        '',
      );
    }
    for (const name of names) {
      const lv = step.tools?.levels?.[name] ? `[${step.tools.levels[name]}] ` : '';
      const act = step.tools?.activation?.[name];
      const actLabel = act ? ' · ' + (ACTIVATION_LABELS[act] ?? act) : '';
      lines.push(`${lv}${name}${actLabel}`);
    }
    items.push({
      id: 'p:tools',
      label: cnt > 0 ? `工具定义 ×${cnt}` : '工具定义',
      category: '工具',
      value: schemaChars,
      tone: 'cyan',
      detail: '本步请求头实际声明的工具列表与 Schema 总字符数',
      content: lines.length > 0 ? lines.join('\n') : undefined,
      emptyHint: '本步共声明 ' + cnt + ' 项工具，总计 ' + schemaChars.toLocaleString('zh-CN') + ' 字符。',
    });
  }
  const totalChars = items.reduce((s, i) => s + i.value, 0);

  const u = step.usage;
  const rawIn = Number(u?.inputTokens) || 0;
  const cacheRead = Number(u?.cacheReadTokens) || 0;
  const cacheWrite = Number(u?.cacheWriteTokens) || 0;
  const effectiveInput = cacheRead > rawIn ? rawIn + cacheRead + cacheWrite : Math.max(rawIn, cacheRead);
  const cachePct = effectiveInput > 0 && (u?.cacheReadTokens !== undefined)
    ? Math.min(100, (cacheRead / effectiveInput) * 100)
    : null;

  return {
    items,
    totalChars,
    effectiveInput,
    cacheRead,
    cacheWrite,
    cachePct,
  };
}

export interface ContextTreemapProps {
  title?: string;
  modelLabel?: string;
  statusText?: string;
  statusTone?: 'ok' | 'warn' | 'info';
  /** 主用量数值（例如总 Token 或总字符数）。 */
  used: number;
  /** 可选上限（例如 1M token 上下文窗口）；不传则以 used 作为 100%。 */
  capacity?: number;
  unit?: 'token' | '字符';
  subtitle?: string;
  /** 右侧高亮百分比（如 提示词缓存命中率 / 静态可缓存前缀占比）。 */
  rightTitle?: string;
  rightPercent?: number | null;
  rightBadge?: string;
  rightSub?: string;
  items: ContextTreemapItem[];
  selectedId?: string;
  onSelect?: (item: ContextTreemapItem) => void;
  /** 可选：展开详情里提供“定位全文”跳转按钮（如提示词预览页）。 */
  onJump?: (item: ContextTreemapItem) => void;
}

interface LayoutRect {
  item: ContextTreemapItem;
  x: number;
  y: number;
  w: number;
  h: number;
}

function fmtCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '') + 'M';
  if (n >= 10_000) return (n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '') + 'K';
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, '') + 'K';
  return Math.round(n).toLocaleString('zh-CN');
}

/** 简洁稳定的二分比例矩形树图布局（返回 0..100 百分比坐标系）。 */
function layoutTreemap(items: ContextTreemapItem[], x = 0, y = 0, w = 100, h = 100): LayoutRect[] {
  const valid = items.filter((item) => item.value > 0);
  if (!valid.length || w <= 0 || h <= 0) return [];
  if (valid.length === 1) return [{ item: valid[0], x, y, w, h }];

  const total = valid.reduce((sum, item) => sum + item.value, 0);
  if (total <= 0) return [];

  let acc = 0;
  let split = 1;
  let bestDiff = Infinity;
  for (let i = 0; i < valid.length - 1; i++) {
    acc += valid[i].value;
    const diff = Math.abs(acc / total - 0.5);
    if (diff < bestDiff) {
      bestDiff = diff;
      split = i + 1;
    }
  }
  const left = valid.slice(0, split);
  const right = valid.slice(split);
  const leftSum = left.reduce((s, item) => s + item.value, 0);
  const ratio = leftSum / total;

  if (w >= h) {
    const lw = w * ratio;
    return [
      ...layoutTreemap(left, x, y, lw, h),
      ...layoutTreemap(right, x + lw, y, w - lw, h),
    ];
  }
  const lh = h * ratio;
  return [
    ...layoutTreemap(left, x, y, w, lh),
    ...layoutTreemap(right, x, y + lh, w, h - lh),
  ];
}

export function ContextTreemap({
  title = '上下文窗口',
  modelLabel,
  statusText = '健康',
  statusTone = 'ok',
  used,
  capacity,
  unit = '字符',
  subtitle,
  rightTitle = '静态前缀占比',
  rightPercent,
  rightBadge = '可缓存',
  rightSub,
  items,
  selectedId,
  onSelect,
  onJump,
}: ContextTreemapProps) {
  const [viewMode, setViewMode] = useState<'treemap' | 'bars'>('treemap');
  const [hovered, setHovered] = useState<ContextTreemapItem | null>(null);
  const [internalSelectedId, setInternalSelectedId] = useState('');
  const [copiedId, setCopiedId] = useState('');

  const normalized = useMemo(() => {
    const positive = items.filter((item) => item.value > 0);
    const active = positive.filter((item) => item.tone !== 'free').sort((a, b) => b.value - a.value);
    const free = positive.filter((item) => item.tone === 'free');
    return [...active, ...free];
  }, [items]);

  const totalValue = useMemo(
    () => normalized.reduce((sum, item) => sum + item.value, 0),
    [normalized],
  );

  const rects = useMemo(() => layoutTreemap(normalized), [normalized]);

  const legendItems = useMemo(() => {
    const map = new Map<string, { category: string; tone: TreemapTone; value: number }>();
    for (const item of normalized) {
      const key = item.tone + '|' + item.category;
      const cur = map.get(key);
      if (cur) cur.value += item.value;
      else map.set(key, { category: item.category, tone: item.tone, value: item.value });
    }
    return [...map.values()];
  }, [normalized]);

  const effectiveSelectedId = selectedId !== undefined ? selectedId : internalSelectedId;
  const activeItem = useMemo(
    () => normalized.find((item) => item.id === effectiveSelectedId) ?? null,
    [normalized, effectiveSelectedId],
  );

  const canInspectItem = (item: ContextTreemapItem) => item.tone !== 'free'
    && (Boolean(onSelect) || item.content !== undefined || Boolean(item.emptyHint));

  const handleTileClick = (item: ContextTreemapItem) => {
    if (!canInspectItem(item)) return;
    const nextId = effectiveSelectedId === item.id ? '' : item.id;
    if (selectedId === undefined) setInternalSelectedId(nextId);
    if (onSelect) onSelect(item);
  };

  const handleCopyContent = async (item: ContextTreemapItem) => {
    if (!item.content) return;
    const ok = await copyToClipboard(item.content);
    if (ok) {
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === item.id ? '' : cur)), 1600);
    }
  };

  const pct = typeof rightPercent === 'number' && Number.isFinite(rightPercent)
    ? Math.max(0, Math.min(100, rightPercent))
    : null;
  const usedPct = capacity && capacity > 0 ? Math.min(100, Math.round((used / capacity) * 100)) : null;

  return (
    <div className="ct-card">
      <div className="ct-topbar">
        <div className="ct-title-group">
          <span className="ct-title">{title}</span>
          {statusText ? <span className={'ct-pill ct-pill-' + statusTone}>{statusText}</span> : null}
        </div>
        <div className="ct-top-right">
          {modelLabel ? <span className="ct-model mono">{modelLabel}</span> : null}
          <div className="ct-view-toggle" role="group" aria-label="视图切换">
            <button
              type="button"
              className={'ct-toggle-btn' + (viewMode === 'treemap' ? ' is-active' : '')}
              title="矩形树图"
              onClick={() => setViewMode('treemap')}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <rect x="1" y="1" width="6" height="9" rx="1.5" />
                <rect x="9" y="1" width="6" height="5" rx="1.5" />
                <rect x="9" y="8" width="6" height="7" rx="1.5" />
                <rect x="1" y="12" width="6" height="3" rx="1.2" />
              </svg>
            </button>
            <button
              type="button"
              className={'ct-toggle-btn' + (viewMode === 'bars' ? ' is-active' : '')}
              title="分项明细"
              onClick={() => setViewMode('bars')}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <rect x="1" y="2" width="14" height="2.4" rx="1.2" />
                <rect x="1" y="6.8" width="10" height="2.4" rx="1.2" />
                <rect x="1" y="11.6" width="7" height="2.4" rx="1.2" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      <div className="ct-kpis">
        <div className="ct-kpi">
          <div className="ct-kpi-label">{capacity ? '已用上下文' : '当前提示词总计'}</div>
          <div className="ct-kpi-value-row">
            <span className="ct-kpi-big mono">{fmtCompact(used)}</span>
            <span className="ct-kpi-unit">
              {capacity ? ' / ' + fmtCompact(capacity) + ' ' + unit : ' ' + unit}
            </span>
          </div>
          <div className="ct-kpi-sub">
            {subtitle || (usedPct !== null ? '已用 ' + usedPct + '%' : '按实际组装分段统计')}
          </div>
        </div>

        {pct !== null ? (
          <div className="ct-kpi ct-kpi-right">
            <div className="ct-kpi-label">{rightTitle}</div>
            <div className="ct-kpi-value-row">
              <span className="ct-kpi-big mono">{pct.toFixed(pct >= 99.95 || pct === 0 ? 0 : 1)}%</span>
              <span className="ct-kpi-unit">{rightBadge}</span>
            </div>
            <div className="ct-progress" aria-hidden="true">
              <div className="ct-progress-fill" style={{ width: pct + '%' }} />
            </div>
            {rightSub ? <div className="ct-kpi-sub">{rightSub}</div> : null}
          </div>
        ) : null}
      </div>

      {normalized.length === 0 ? (
        <div className="ct-empty">暂无可展示的提示词或上下文分项数据。</div>
      ) : viewMode === 'treemap' ? (
        <div className="ct-map" role="list" aria-label="提示词与上下文占比树图">
          {rects.map(({ item, x, y, w, h }) => {
            const share = totalValue > 0 ? Math.round((item.value / totalValue) * 1000) / 10 : 0;
            const showLabel = w >= 11 && h >= 18;
            const showSub = w >= 14 && h >= 28;
            const clickable = canInspectItem(item);
            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                disabled={!clickable}
                aria-expanded={effectiveSelectedId === item.id}
                className={
                  'ct-tile ct-tone-' + item.tone
                  + (effectiveSelectedId === item.id ? ' is-selected' : '')
                  + (clickable ? ' is-clickable' : '')
                }
                style={{
                  left: `calc(${x}% + 3px)`,
                  top: `calc(${y}% + 3px)`,
                  width: `calc(${w}% - 6px)`,
                  height: `calc(${h}% - 6px)`,
                }}
                title={`${item.label} · ${item.category} · ${item.value.toLocaleString('zh-CN')} ${unit} (${share}%)${clickable ? '\n点击查看实际提示词内容' : ''}`}
                onMouseEnter={() => setHovered(item)}
                onMouseLeave={() => setHovered((cur) => (cur?.id === item.id ? null : cur))}
                onClick={() => handleTileClick(item)}
              >
                {showLabel ? <span className="ct-tile-title">{item.label}</span> : null}
                {showSub ? (
                  <span className="ct-tile-meta mono">
                    {fmtCompact(item.value)} · {item.tone === 'free' ? share + '%' : item.category}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="ct-bars" role="list">
          {normalized.map((item) => {
            const share = totalValue > 0 ? Math.round((item.value / totalValue) * 1000) / 10 : 0;
            const clickable = canInspectItem(item);
            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                disabled={!clickable}
                aria-expanded={effectiveSelectedId === item.id}
                className={'ct-bar-row' + (effectiveSelectedId === item.id ? ' is-selected' : '') + (clickable ? ' is-clickable' : '')}
                onClick={() => handleTileClick(item)}
              >
                <div className="ct-bar-head">
                  <span className="ct-bar-name">
                    <span className={'ct-dot ct-dot-' + item.tone} aria-hidden="true" />
                    <strong>{item.label}</strong>
                    <span className="ct-bar-cat">{item.category}</span>
                  </span>
                  <span className="ct-bar-val mono">
                    {item.value.toLocaleString('zh-CN')} {unit} ({share}%)
                  </span>
                </div>
                <div className="ct-bar-track">
                  <div className={'ct-bar-fill ct-fill-' + item.tone} style={{ width: Math.max(1.5, share) + '%' }} />
                </div>
              </button>
            );
          })}
        </div>
      )}

      {activeItem ? (
        <div className="ct-inspector" aria-label={activeItem.label + ' 实际内容'}>
          <div className="ct-inspector-head">
            <div className="ct-inspector-title">
              <span className={'ct-dot ct-dot-' + activeItem.tone} aria-hidden="true" />
              <strong>{activeItem.label}</strong>
              <span className="ct-pill ct-pill-info">{activeItem.category}</span>
              <span className="ct-inspector-meta mono">
                {activeItem.value.toLocaleString('zh-CN')} {unit}
                {totalValue > 0 ? ' · ' + ((activeItem.value / totalValue) * 100).toFixed(1) + '%' : ''}
              </span>
            </div>
            <div className="ct-inspector-actions">
              {activeItem.content ? (
                <button
                  type="button"
                  className="ct-inspector-btn"
                  onClick={() => void handleCopyContent(activeItem)}
                >
                  {copiedId === activeItem.id ? '已复制' : '复制'}
                </button>
              ) : null}
              {onJump ? (
                <button
                  type="button"
                  className="ct-inspector-btn"
                  onClick={() => onJump(activeItem)}
                >
                  定位全文
                </button>
              ) : null}
              <button
                type="button"
                className="ct-inspector-btn"
                onClick={() => {
                  if (selectedId === undefined) setInternalSelectedId('');
                  else if (onSelect) onSelect(activeItem);
                }}
              >
                收起
              </button>
            </div>
          </div>
          {activeItem.detail ? <div className="ct-inspector-sub">{activeItem.detail}</div> : null}
          {activeItem.content && activeItem.content.trim() !== '' ? (
            <pre className="ct-inspector-pre">{activeItem.content}</pre>
          ) : (
            <div className="ct-inspector-empty">
              {activeItem.emptyHint || '暂无该分段的实际文本快照。'}
            </div>
          )}
        </div>
      ) : null}

      <div className="ct-footer">
        <div className="ct-legend">
          {legendItems.map((entry) => (
            <span className="ct-legend-item" key={entry.tone + entry.category}>
              <span className={'ct-dot ct-dot-' + entry.tone} aria-hidden="true" />
              <span className="ct-legend-label">{entry.category}</span>
              <span className="ct-legend-val mono">{fmtCompact(entry.value)}</span>
            </span>
          ))}
        </div>
        {hovered ? (
          <div className="ct-hover-tip mono">
            {hovered.label}：{hovered.value.toLocaleString('zh-CN')} {unit}（{totalValue > 0 ? ((hovered.value / totalValue) * 100).toFixed(1) : '0'}%）
          </div>
        ) : !activeItem && normalized.some(canInspectItem) ? (
          <div className="ct-hover-tip">点击任意色块查看该段实际提示词</div>
        ) : null}
      </div>
    </div>
  );
}
