/**
 * pages/ToolsPage —— 工具与技能（阶段 3 重构：吸顶保存栏 + 可视化宿主能力开关 + 分组折叠卡片 + 三档模型）。
 *
 * 读表口径：
 *   - 宿主能力开关（工作区只读/写入、联网、识图、生图、改图、后台任务、技能、命令执行）直接在本页拨动保存；
 *   - 业务能力（长期记忆、消息记录、知识库、群友库、表情包、语音）由对应功能分节的总闸单源控制；
 *   - 三档：常驻（active 每轮发送）/ 按需（passive 进索引、触发词唤醒）/ 冷备（cold 仅点名可用）；
 *   - 宿主 Web/IDE 专属工具（canvas / working_directory / ask_user / plan / todo…）在发现层默认隐藏。
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { api, toApiError } from '../api/client';
import type {
  FeatureCapabilityItem,
  HostCapabilityItem,
  SkillItem,
  SkillPolicy,
  SkillsPayload,
  ToolItem,
  ToolPolicy,
  ToolState,
  ToolTier,
  ToolsPayload,
  WorkspaceScope,
} from '../api/types';
import { DataTable, type Column } from '../components/DataTable';
import { EmptyState } from '../components/EmptyState';
import { ErrorNote } from '../components/ErrorNote';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Status';
import { SourceTag } from '../components/Status';
import { Tabs } from '../components/Tabs';
import { cloneValue } from '../lib/objects';
import { truncate } from '../lib/format';
import { currentQuery, navigate } from '../router';
import { confirmDiscard, useDraftGuard } from '../state/useDraftGuard';
import { useApp } from '../state/AppContext';
import { useApi } from '../state/useApi';

type TabId = 'tools' | 'skills' | 'sessions';
type ToolFilter = 'all' | 'declared' | 'indexed' | 'cold' | 'disabled' | 'unclassified';
type ToolView = 'cards' | 'list';

const TIER_LABEL: Record<ToolTier, string> = {
  active: '常驻',
  passive: '按需',
  cold: '冷备',
};

const SKILL_LAYER_META: Record<string, { label: string; desc: string; rank: number }> = {
  'project-dsh': { label: '项目级 · DSH 技能', desc: '<workspace>/.dsh/skills（优先级最高，同名覆盖全局）', rank: 100 },
  'project-agents': { label: '项目级 · Agents 技能', desc: '<workspace>/.agents/skills（工作区通用技能）', rank: 200 },
  custom: { label: '自定义目录技能', desc: '显式挂载的自定义技能目录', rank: 300 },
  'user-dsh': { label: '用户全局 · DSH 技能', desc: '~/.dsh/skills（本机 DSH 全局技能）', rank: 400 },
  'user-agents': { label: '用户全局 · Agents 技能', desc: '~/.agents/skills（本机跨 Agent 共享技能）', rank: 500 },
  builtin: { label: '宿主内置技能', desc: 'DSH 宿主随包提供的内置技能', rank: 600 },
  plugin: { label: '插件内置技能', desc: '已安装插件自带的技能', rank: 650 },
};

function skillLayerOf(source: string) {
  const key = (source || 'skill').trim().toLowerCase() || 'skill';
  if (SKILL_LAYER_META[key]) return { id: key, ...SKILL_LAYER_META[key] };
  return {
    id: key,
    label: key === 'skill' ? '默认技能目录' : '其他来源 · ' + source,
    desc: '宿主或第三方 provider 注册的技能',
    rank: 900,
  };
}

function relatedNamesOf(item: ToolItem): string[] {
  if (Array.isArray(item.related) && item.related.length > 0) return item.related;
  return [item.name];
}

function policyNameOf(item: ToolItem): string {
  return item.aliasOf || item.name;
}

function effectiveTier(item: ToolItem, draft: ToolPolicy | null): ToolTier {
  const override = draft?.tiers?.[item.name];
  if (override === 'active' || override === 'passive' || override === 'cold') return override;
  if (item.group) {
    const byGroup = draft?.tiers?.[item.group];
    if (byGroup === 'active' || byGroup === 'passive' || byGroup === 'cold') return byGroup;
  }
  if (item.capability) {
    const byCap = draft?.tiers?.[item.capability];
    if (byCap === 'active' || byCap === 'passive' || byCap === 'cold') return byCap;
  }
  if (item.tier === 'cold' || item.tier === 'passive' || item.tier === 'active') return item.tier;
  return 'active';
}

function shortReason(item: ToolItem): string {
  if (item.policyCode === 'feature_disabled') return '功能未启用';
  if (item.policyCode === 'unclassified_default_deny') return '默认拒绝';
  if (item.policyCode === 'capability_disabled') return '能力关闭';
  if (item.policyCode === 'not_in_allowlist') return '未放行';
  if (item.policyCode === 'denied') return '被屏蔽';
  const text = String(item.reason || '');
  if (text === '') return '当前策略下不可用';
  if (/功能/.test(text)) return '功能未启用';
  if (/默认拒绝/.test(text)) return '默认拒绝';
  if (/白名单|不在列表|未放行/.test(text)) return '未放行';
  if (/黑名单|被屏蔽/.test(text)) return '被屏蔽';
  if (/能力/.test(text)) return '能力关闭';
  if (/插件|装载|挂载/.test(text)) return '插件未装载';
  return truncate(text, 16);
}

interface StateMeta {
  tone: string;
  label: string;
  hint: string;
  detail?: string;
}

function stateMeta(item: ToolItem): StateMeta {
  const state: ToolState | undefined = item.state;
  if (state === 'declared') {
    return { tone: 'ok', label: '每轮发送', hint: '常驻：每次请求的 tools schema 里都有它，占提示词 token' };
  }
  if (state === 'indexed') {
    if (item.cold) {
      return {
        tone: 'idle',
        label: '冷备',
        hint: item.reason || '冷备档：不进索引、不随触发词组唤醒，仅支持 qqbot_enable 点名或在控制台升档',
      };
    }
    return {
      tone: 'warn',
      label: '待唤醒',
      hint: '按需：默认不发 schema；触发词命中或 qqbot_enable 后本会话可用',
    };
  }
  if (state === 'disabled') {
    return { tone: 'danger', label: '不可用', hint: item.reason || '当前策略下不可用', detail: shortReason(item) };
  }
  return { tone: 'idle', label: '—', hint: '没有生效配置档或宿主未装配；无法判断装配状态' };
}

function StateCell({ item }: { item: ToolItem }) {
  const meta = stateMeta(item);
  return (
    <div className="tool-state" title={meta.hint}>
      <span className={'badge ' + meta.tone}>{meta.label}</span>
      {meta.detail ? <span className="tool-state-reason">{meta.detail}</span> : null}
    </div>
  );
}

function riskBadge(risk: HostCapabilityItem['risk']) {
  if (risk === 'high') return <span className="badge danger">高危</span>;
  if (risk === 'medium') return <span className="badge warn">写入</span>;
  return null;
}

export function ToolsPage() {
  const { botId, profiles, activeProfile } = useApp();
  const [tab, setTab] = useState<TabId>('tools');
  const [picked, pick] = useState(() => currentQuery().get('profile') || '');
  useEffect(() => {
    const onHash = () => {
      const next = currentQuery().get('profile') || '';
      if (next) pick(next);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const profileId = botId ? profiles.find(p => p.id === picked)?.id ?? activeProfile?.id ?? '' : '';
  // 配置档切换时连同请求和草稿一起重建，避免两份相同策略共用旧草稿。
  return <PolicyEditor key={profileId} profileId={profileId} tab={tab} setTab={setTab} pick={pick} />;
}

function PolicyEditor({ profileId, tab, setTab, pick }: {
  profileId: string; tab: TabId; setTab: (id: TabId) => void; pick: (id: string) => void;
}) {
  const { bot, botId, bots, profiles, reloadState, notify } = useApp();
  const [filter, setFilter] = useState('');
  const [toolFilter, setToolFilter] = useState<ToolFilter>('all');
  const [toolView, setToolView] = useState<ToolView>('cards');
  const [skillView, setSkillView] = useState<ToolView>('cards');
  const [skillFilter, setSkillFilter] = useState('');
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [moreOpen, setMoreOpen] = useState(false);
  const [pathInput, setPathInput] = useState('');
  const moreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onDocClick = (event: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) setMoreOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [moreOpen]);

  const tools = useApi<ToolsPayload | null>(
    (signal) => (profileId ? api.tools(profileId, signal) : Promise.resolve(null)),
    [profileId],
  );
  const skills = useApi<SkillsPayload | null>(
    (signal) => (profileId ? api.skills(profileId, signal) : Promise.resolve(null)),
    [profileId],
  );
  const sessions = useApi(
    (signal) => (botId ? api.toolSessions(botId, signal) : Promise.resolve(null)),
    [botId],
  );

  const [toolsDraft, setToolsDraft] = useState<ToolPolicy | null>(null);
  const [skillsDraft, setSkillsDraft] = useState<SkillPolicy | null>(null);
  const [savingTools, setSavingTools] = useState(false);
  const [savingSkills, setSavingSkills] = useState(false);
  const [healingTools, setHealingTools] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryNote, setDiscoveryNote] = useState('');
  const [cleaningTools, setCleaningTools] = useState(false);

  const toolsKey = tools.data ? JSON.stringify(tools.data.policy) : '';
  const skillsKey = skills.data ? JSON.stringify(skills.data.policy) : '';

  useEffect(() => {
    if (tools.data) setToolsDraft(cloneValue(tools.data.policy));
  }, [toolsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (skills.data) setSkillsDraft(cloneValue(skills.data.policy));
  }, [skillsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const toolsDirty = Boolean(toolsDraft && tools.data && JSON.stringify(toolsDraft) !== JSON.stringify(tools.data.policy));
  const skillsDirty = Boolean(skillsDraft && skills.data && JSON.stringify(skillsDraft) !== JSON.stringify(skills.data.policy));

  const profileName = profiles.find(p => p.id === profileId)?.name;
  useDraftGuard(toolsDirty || skillsDirty, '「' + bot?.name + '」的工具与技能「' + profileName + '」');
  const switchPolicy = (id: string) => {
    if (id !== profileId && confirmDiscard('切换配置档')) pick(id);
  };

  const stalePolicy = tools.data?.stale?.policy ?? [];
  const summary = tools.data?.stateSummary;
  const hiddenHostTools = tools.data?.hiddenHostTools ?? [];
  const keyword = filter.trim().toLowerCase();

  const matchesSearch = (item: ToolItem) => {
    if (keyword === '') return true;
    return [item.name, item.source || '', item.description || '', item.usageHint || '', item.capability || '']
      .some((field) => field.toLowerCase().includes(keyword));
  };

  const toolRows = useMemo(() => {
    let items = (tools.data?.items ?? []).filter(matchesSearch);
    if (toolFilter !== 'all') {
      items = items.filter((item) => {
        if (toolFilter === 'unclassified') return item.classified === false;
        if (toolFilter === 'cold') return effectiveTier(item, toolsDraft) === 'cold';
        return item.state === toolFilter;
      });
    }
    return items;
  }, [tools.data, keyword, toolFilter, toolsDraft]); // eslint-disable-line react-hooks/exhaustive-deps

  const tierCounts = useMemo(() => {
    const items = tools.data?.items ?? [];
    let active = 0;
    let passive = 0;
    let cold = 0;
    let unclassified = 0;
    for (const item of items) {
      if (item.classified === false) unclassified += 1;
      const t = effectiveTier(item, toolsDraft);
      if (t === 'cold') cold += 1;
      else if (t === 'passive') passive += 1;
      else active += 1;
    }
    return { active, passive, cold, unclassified, total: items.length };
  }, [tools.data, toolsDraft]);

  const visibleNames = useMemo(() => {
    if (!tools.data) return null;
    return new Set(Array.isArray(tools.data.visible) ? tools.data.visible : []);
  }, [tools.data]);

  const toolAllowFallback = toolsDraft?.mode === 'allow' && toolsDraft.allow.length === 0;
  const skillAllowFallback = skillsDraft?.mode !== 'all' && (skillsDraft?.allow.length ?? 0) === 0;

  const toggleExpand = (id: string) => {
    setExpandedCards((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleHostCap = (capId: string, nextValue: boolean) => {
    setToolsDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        capabilities: { ...(prev.capabilities ?? {}), [capId]: nextValue },
      };
    });
  };

  const setWorkspaceScope = (scope: WorkspaceScope) => {
    setToolsDraft((prev) => {
      if (!prev) return prev;
      const ws = prev.workspace ?? { scope: 'session', allowedPaths: [] };
      return { ...prev, workspace: { ...ws, scope } };
    });
  };

  const addWorkspacePath = () => {
    const trimmed = pathInput.trim();
    if (!trimmed) return;
    setToolsDraft((prev) => {
      if (!prev) return prev;
      const ws = prev.workspace ?? { scope: 'paths', allowedPaths: [] };
      if (ws.allowedPaths.includes(trimmed)) return prev;
      return { ...prev, workspace: { ...ws, scope: 'paths', allowedPaths: [...ws.allowedPaths, trimmed] } };
    });
    setPathInput('');
  };

  const removeWorkspacePath = (target: string) => {
    setToolsDraft((prev) => {
      if (!prev) return prev;
      const ws = prev.workspace ?? { scope: 'session', allowedPaths: [] };
      return { ...prev, workspace: { ...ws, allowedPaths: ws.allowedPaths.filter((p) => p !== target) } };
    });
  };

  const setTierOverride = (key: string, tier: '' | ToolTier) => {
    setToolsDraft((prev) => {
      if (!prev) return prev;
      const tiers = { ...(prev.tiers ?? {}) };
      if (tier === '') delete tiers[key];
      else tiers[key] = tier;
      return { ...prev, tiers };
    });
  };

  const toggleTool = (item: ToolItem, list: 'allow' | 'deny') => {
    const related = relatedNamesOf(item);
    const canonical = policyNameOf(item);
    setToolsDraft((prev) => {
      if (!prev) return prev;
      if (list === 'allow' && prev.mode === 'allow' && prev.allow.length === 0) {
        const base = new Set(visibleNames ? [...visibleNames] : (tools.data?.items ?? []).map((entry) => entry.name));
        const present = related.some((name) => base.has(name));
        if (present) related.forEach((name) => base.delete(name));
        else base.add(canonical);
        return { ...prev, allow: [...base] };
      }
      const current = new Set(prev[list]);
      const present = related.some((name) => current.has(name));
      if (present) related.forEach((name) => current.delete(name));
      else current.add(canonical);
      return { ...prev, [list]: [...current] };
    });
  };

  const bulkTools = (action: 'allow-all' | 'clear') => {
    setMoreOpen(false);
    setToolsDraft((prev) => {
      if (!prev || !tools.data) return prev;
      if (action === 'clear') return { ...prev, allow: [], deny: [] };
      if (prev.mode === 'deny') return { ...prev, deny: [] };
      const eligible = tools.data.items
        .filter((item) => item.policyLocked !== true && item.force !== true)
        .map((item) => policyNameOf(item));
      return { ...prev, allow: [...new Set(eligible)] };
    });
  };

  const resetToolsDraft = () => {
    if (tools.data) setToolsDraft(cloneValue(tools.data.policy));
  };

  const saveTools = async () => {
    if (!profileId || !toolsDraft) return;
    setSavingTools(true);
    try {
      await api.saveToolsPolicy(profileId, toolsDraft);
      notify('ok', '工具策略与能力开关已保存');
      await reloadState();
      tools.reload();
    } catch (err) {
      const error = toApiError(err);
      notify(error.unimplemented ? 'info' : 'error', error.unimplemented ? '工具策略接口尚未装配' : '保存失败：' + error.message, error.code);
    } finally {
      setSavingTools(false);
    }
  };

  const rediscover = async () => {
    setMoreOpen(false);
    setDiscovering(true);
    setDiscoveryNote('');
    try {
      const result = await api.action('refresh-discovery', {});
      const added = Array.isArray(result?.added) ? (result.added as string[]) : [];
      const removed = Array.isArray(result?.removed) ? (result.removed as string[]) : [];
      const toolCount = Number(result?.tools ?? 0);
      const skillCount = Number(result?.skills ?? 0);
      const parts = ['发现 ' + toolCount + ' 个工具 / ' + skillCount + ' 个技能'];
      if (added.length > 0) parts.push('新增 ' + added.length + ' 个：' + added.slice(0, 8).join('、') + (added.length > 8 ? '…' : ''));
      if (removed.length > 0) parts.push('消失 ' + removed.length + ' 个：' + removed.slice(0, 8).join('、') + (removed.length > 8 ? '…' : ''));
      const note = parts.join('；');
      setDiscoveryNote(note);
      notify(removed.length > 0 ? 'info' : 'ok', note);
      tools.reload();
      skills.reload();
    } catch (err) {
      const error = toApiError(err);
      notify('error', '刷新发现失败：' + error.message);
    } finally {
      setDiscovering(false);
    }
  };

  const cleanupStale = async () => {
    setMoreOpen(false);
    if (!profileId) {
      notify('info', '请先选择配置档');
      return;
    }
    setCleaningTools(true);
    try {
      const result = await api.cleanupTools(profileId);
      const names = result.removed.map((item) => item.name);
      if (names.length === 0) {
        notify('info', '没有需要清理的失效条目');
      } else {
        notify('ok', '已清理 ' + names.length + ' 个失效条目：' + names.slice(0, 8).join('、') + (names.length > 8 ? '…' : ''));
      }
      tools.reload();
      await reloadState();
    } catch (err) {
      const error = toApiError(err);
      notify(error.unimplemented ? 'info' : 'error', '清理失败：' + error.message);
    } finally {
      setCleaningTools(false);
    }
  };

  const healTools = async () => {
    setMoreOpen(false);
    if (!botId) {
      notify('info', '请先在「机器人」页创建并启动一个机器人');
      return;
    }
    setHealingTools(true);
    try {
      const result = await api.action('heal-tools', { botId });
      const visible = Array.isArray(result?.tools) ? (result.tools as string[]) : [];
      const healed = Number(result?.healed ?? 0);
      const total = Number(result?.total ?? 0);
      if (total === 0) {
        notify('info', '当前没有活动会话，无需重挂');
        return;
      }
      const pluginCount = visible.filter((name) => /^(qqbot_|memory_|knowledge_|member_|chat_history_)/.test(name)).length;
      if (pluginCount === 0) {
        notify('error', '已重挂 ' + healed + '/' + total + ' 个会话，但未检测到插件工具：请检查功能开关与白名单');
      } else {
        notify('ok', '已重挂 ' + healed + '/' + total + ' 个会话，当前可见 ' + visible.length + ' 个工具');
      }
      tools.reload();
    } catch (err) {
      const error = toApiError(err);
      notify(error.unimplemented ? 'info' : 'error', '重挂失败：' + error.message);
    } finally {
      setHealingTools(false);
    }
  };

  const isSkillChecked = (name: string) => {
    if (!skillsDraft) return false;
    if (skillsDraft.mode === 'all' || skillAllowFallback) return true;
    return skillsDraft.allow.includes(name);
  };

  const toggleSkill = (name: string) => {
    const allNames = (skills.data?.items ?? []).map((item) => item.name);
    setSkillsDraft((prev) => {
      if (!prev) return prev;
      // 处于「全部可见」或「空白名单回退全放行」时，取消勾选某一项应切为白名单并保留其余项
      if (prev.mode === 'all' || prev.allow.length === 0) {
        return { mode: 'allow', allow: allNames.filter((item) => item !== name) };
      }
      const current = new Set(prev.allow);
      if (current.has(name)) current.delete(name);
      else current.add(name);
      return { ...prev, allow: [...current] };
    });
  };

  const toggleSkillLayer = (layerItems: SkillItem[], enableAll: boolean) => {
    const allNames = (skills.data?.items ?? []).map((item) => item.name);
    const layerNames = new Set(layerItems.map((item) => item.name));
    setSkillsDraft((prev) => {
      if (!prev) return prev;
      const base = prev.mode === 'all' || prev.allow.length === 0 ? new Set(allNames) : new Set(prev.allow);
      for (const name of layerNames) {
        if (enableAll) base.add(name);
        else base.delete(name);
      }
      return { mode: 'allow', allow: [...base] };
    });
  };

  const resetSkillsDraft = () => {
    if (skills.data) setSkillsDraft(cloneValue(skills.data.policy));
  };

  const skillKeyword = skillFilter.trim().toLowerCase();
  const filteredSkills = useMemo(() => {
    const list = skills.data?.items ?? [];
    if (skillKeyword === '') return list;
    return list.filter((item) => [item.name, item.source || '', item.description || '']
      .some((field) => field.toLowerCase().includes(skillKeyword)));
  }, [skills.data, skillKeyword]);

  const skillGroups = useMemo(() => {
    const map = new Map<string, { id: string; label: string; desc: string; rank: number; items: SkillItem[] }>();
    for (const item of filteredSkills) {
      const meta = skillLayerOf(item.source || 'skill');
      const existing = map.get(meta.id);
      if (existing) existing.items.push(item);
      else map.set(meta.id, { ...meta, items: [item] });
    }
    return [...map.values()]
      .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label))
      .map((group) => ({ ...group, items: [...group.items].sort((a, b) => a.name.localeCompare(b.name)) }));
  }, [filteredSkills]);

  const saveSkills = async () => {
    if (!profileId || !skillsDraft) return;
    setSavingSkills(true);
    try {
      await api.saveSkillsPolicy(profileId, skillsDraft);
      notify('ok', '技能白名单已保存');
      await reloadState();
      skills.reload();
    } catch (err) {
      const error = toApiError(err);
      notify(error.unimplemented ? 'info' : 'error', error.unimplemented ? '技能策略接口尚未装配' : '保存失败：' + error.message, error.code);
    } finally {
      setSavingSkills(false);
    }
  };

  // 按三分区聚合数据：Buddy 原生能力 / DSH 宿主内置能力 / 动态发现的外部插件与 MCP 工具
  const groupedSections = useMemo(() => {
    const allItems = tools.data?.items ?? [];
    const byName = new Map(allItems.map((item) => [item.name, item]));
    const assigned = new Set<string>();
    const nativeImageOrder = tools.data?.nativeImagegen?.tools?.length
      ? tools.data.nativeImagegen.tools
      : ['qqbot_send_image_card', 'qqbot_generate_image', 'qqbot_edit_image', 'qqbot_find_inspiration', 'qqbot_get_avatar'];
    const nativeImageSet = new Set(nativeImageOrder);
    const buddyCapIds = new Set(['imagegen', 'image_edit', 'vision']);

    const groupsByCap = new Map<string, string>();
    for (const g of tools.data?.groups ?? []) {
      if (g.capability && !groupsByCap.has(g.capability)) groupsByCap.set(g.capability, g.id);
    }

    // 1) Buddy 原生 · 生图（集中展示全部原生生图/改图/卡片/灵感/头像素材工具）
    const nativeImageAll = allItems
      .filter((item) => nativeImageSet.has(item.name))
      .sort((a, b) => nativeImageOrder.indexOf(a.name) - nativeImageOrder.indexOf(b.name));
    nativeImageAll.forEach((item) => assigned.add(item.name));
    const nativeImageFiltered = nativeImageAll.filter(matchesSearch);
    const showNativeImage = nativeImageAll.length > 0 && (
      keyword === ''
      || nativeImageFiltered.length > 0
      || 'buddy 原生 生图 改图 图像生成 imagegen image_edit'.includes(keyword)
    );

    // 2) Buddy 原生 · 识图（保留能力总开关）
    const visionMeta = (tools.data?.capabilities ?? []).find((cap) => cap.id === 'vision') ?? null;
    const visionAll = visionMeta
      ? allItems.filter((item) => !assigned.has(item.name) && item.capability === 'vision')
      : [];
    visionAll.forEach((item) => assigned.add(item.name));
    const visionFiltered = visionAll.filter(matchesSearch);
    const visionCard = visionMeta && (
      keyword === ''
      || visionFiltered.length > 0
      || visionMeta.label.toLowerCase().includes(keyword)
      || visionMeta.id.toLowerCase().includes(keyword)
    )
      ? { meta: visionMeta, items: visionFiltered, groupId: groupsByCap.get('vision') ?? 'vision' }
      : null;

    // 3) DSH 宿主内置能力（仅 DSH 官方按 Agent 挂载的 6 个内置模块）
    const hostCaps: Array<{ meta: HostCapabilityItem; items: ToolItem[]; groupId: string | null }> = [];
    for (const cap of tools.data?.capabilities ?? []) {
      if (buddyCapIds.has(cap.id)) continue;
      const capItems = allItems.filter((item) => !assigned.has(item.name) && item.capability === cap.id);
      capItems.forEach((item) => assigned.add(item.name));
      const filtered = capItems.filter(matchesSearch);
      if (keyword !== '' && filtered.length === 0 && !cap.label.toLowerCase().includes(keyword) && !cap.id.toLowerCase().includes(keyword)) {
        continue;
      }
      hostCaps.push({ meta: cap, items: filtered, groupId: groupsByCap.get(cap.id) ?? cap.id });
    }

    // 4) Buddy 原生业务功能
    const featureCards: Array<{ meta: FeatureCapabilityItem; items: ToolItem[]; groupId: string | null }> = [];
    for (const feat of tools.data?.featureCapabilities ?? []) {
      const featItems = allItems.filter((item) => !assigned.has(item.name) && item.capability === feat.id);
      featItems.forEach((item) => assigned.add(item.name));
      const filtered = featItems.filter(matchesSearch);
      if (keyword !== '' && filtered.length === 0 && !feat.label.toLowerCase().includes(keyword) && !feat.id.toLowerCase().includes(keyword)) {
        continue;
      }
      featureCards.push({ meta: feat, items: filtered, groupId: groupsByCap.get(feat.id) ?? null });
    }

    // 5) QQ 基础发送与元工具
    const coreItems = allItems.filter((item) => !assigned.has(item.name) && item.source === 'qqbot');
    coreItems.forEach((item) => assigned.add(item.name));
    const filteredCore = coreItems.filter(matchesSearch);

    // 6) 动态发现的外部插件与 MCP 工具（不硬编码具体第三方插件）
    const externalItems = allItems.filter((item) => !assigned.has(item.name));
    const filteredExternal = externalItems.filter(matchesSearch);

    const mcpMap = new Map<string, ToolItem[]>();
    const otherExternalItems: ToolItem[] = [];
    for (const item of filteredExternal) {
      const mcpMatch = item.name.match(/^mcp__([^_][^]*?)__/i);
      if (mcpMatch && mcpMatch[1]) {
        const server = mcpMatch[1];
        const bucket = mcpMap.get(server) ?? [];
        bucket.push(item);
        mcpMap.set(server, bucket);
      } else {
        otherExternalItems.push(item);
      }
    }
    const mcpGroups = [...mcpMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([server, items]) => ({ server, items }));

    return {
      nativeImageCard: showNativeImage ? { items: nativeImageFiltered, total: nativeImageAll.length } : null,
      visionCard,
      hostCaps,
      featureCards,
      coreItems: filteredCore,
      externalItems: filteredExternal,
      mcpGroups,
      otherExternalItems,
      byName,
    };
  }, [tools.data, keyword]); // eslint-disable-line react-hooks/exhaustive-deps

  const renderPolicyCheckbox = (item: ToolItem) => {
    const usingDeny = toolsDraft?.mode === 'deny';
    const list = usingDeny ? 'deny' : 'allow';
    const related = relatedNamesOf(item);
    const fallback = !usingDeny && (toolsDraft?.allow.length ?? 0) === 0;
    const inList = toolsDraft ? related.some((name) => toolsDraft[list].includes(name)) : false;
    const visibleNow = related.some((name) => Boolean(visibleNames?.has(name)));
    const checked = fallback ? visibleNow : inList;
    const forceLocked = !usingDeny && item.force === true;
    const featureLocked = !usingDeny && item.policyLocked === true;
    const disabled = !toolsDraft || forceLocked || featureLocked;
    const title = forceLocked
      ? '元工具 qqbot_enable：白名单不拦它（只有黑名单能屏蔽）'
      : featureLocked
        ? (item.policyCode === 'feature_disabled' && item.reason
          ? item.reason
          : '所属业务功能未启用，请先到配置档对应分节开启' + (item.reason ? '（同时：' + item.reason + '）' : ''))
        : fallback
          ? '白名单为空：按能力开关放行（未登记第三方工具默认拒绝）；勾选/取消会生成白名单'
          : item.aliasOf
            ? '兼容别名：与 ' + item.aliasOf + ' 共享放行/屏蔽状态（写策略时只记正名）'
            : (usingDeny ? '勾选 = 屏蔽该工具' : '勾选 = 放行该工具');
    return (
      <label className={'check' + (disabled && !forceLocked ? ' disabled' : '')} title={title}>
        <input
          type="checkbox"
          checked={forceLocked ? true : (featureLocked ? false : checked)}
          disabled={disabled}
          onChange={() => toggleTool(item, list)}
          aria-label={(usingDeny ? '屏蔽 ' : '放行 ') + item.name}
        />
        <span className="check-box" aria-hidden="true" />
      </label>
    );
  };

  const renderTierSelect = (item: ToolItem) => {
    const override = toolsDraft?.tiers?.[item.name] ?? '';
    const tier = effectiveTier(item, toolsDraft);
    return (
      <select
        className="input select-compact"
        value={override}
        disabled={!toolsDraft || item.force === true}
        aria-label={'档位 ' + item.name}
        onChange={(event) => setTierOverride(item.name, event.target.value as '' | ToolTier)}
      >
        <option value="">默认（{TIER_LABEL[tier]}）</option>
        <option value="active">常驻</option>
        <option value="passive">按需</option>
        <option value="cold">冷备</option>
      </select>
    );
  };

  const renderToolDetailRows = (items: ToolItem[]) => {
    if (items.length === 0) return <div className="tool-acc-empty muted">当前无匹配工具</div>;
    return (
      <div className="tool-acc-items">
        <div className="tool-acc-items-head">
          <span>工具名与说明</span>
          <span>装配状态</span>
          <span>档位</span>
          <span style={{ textAlign: 'center' }}>{toolsDraft?.mode === 'deny' ? '屏蔽' : '放行'}</span>
        </div>
        {items.map((item) => {
          const tier = effectiveTier(item, toolsDraft);
          const hint = item.usageHint || item.description || '';
          return (
            <div className="tool-acc-item" key={item.name}>
              <div className="tool-acc-item-main">
                <div className="tool-acc-item-name">
                  <span className="mono">{item.name}</span>
                  {item.aliasOf ? <span className="tag">别名 → {item.aliasOf}</span> : null}
                  {tier === 'cold' ? <span className="tag tag-cold">冷备</span> : null}
                  {item.classified === false ? <span className="tag">未分类</span> : null}
                </div>
                {hint ? <span className="tool-acc-item-hint">{truncate(hint, 110)}</span> : null}
              </div>
              <StateCell item={item} />
              {renderTierSelect(item)}
              <div className="tool-acc-item-check">{renderPolicyCheckbox(item)}</div>
            </div>
          );
        })}
      </div>
    );
  };

  const toolColumns: Array<Column<ToolItem>> = [
    {
      key: 'name',
      title: '工具',
      render: (item) => {
        const tier = effectiveTier(item, toolsDraft);
        const hint = item.usageHint || item.description || '';
        return (
          <div className="cell-stack">
            <span className="mono cell-title">
              {item.name}
              {item.aliasOf ? <span className="tag" style={{ marginLeft: 6 }}>别名 → {item.aliasOf}</span> : null}
              {tier === 'cold' ? <span className="tag tag-cold" style={{ marginLeft: 6 }}>冷备</span> : null}
              {item.classified === false ? <span className="tag" style={{ marginLeft: 6 }}>未分类</span> : null}
            </span>
            {hint ? <span className="cell-sub ellipsis" title={hint}>{truncate(hint, 110)}</span> : null}
          </div>
        );
      },
    },
    {
      key: 'source',
      title: '来源',
      width: '96px',
      render: (item) => <SourceTag source={item.source || 'host'} />,
    },
    {
      key: 'tier',
      title: '档位',
      width: '132px',
      render: (item) => renderTierSelect(item),
    },
    {
      key: 'state',
      title: '装配状态',
      width: '132px',
      render: (item) => <StateCell item={item} />,
    },
    {
      key: 'policy',
      title: toolsDraft?.mode === 'deny' ? '屏蔽' : '放行',
      width: '74px',
      align: 'center',
      render: (item) => renderPolicyCheckbox(item),
    },
  ];

  const skillColumns: Array<Column<SkillItem>> = [
    {
      key: 'name',
      title: '技能',
      render: (item) => (
        <div className="cell-stack">
          <span className="mono cell-title">{item.name}</span>
          {item.description ? <span className="cell-sub ellipsis" title={item.description}>{truncate(item.description, 120)}</span> : null}
        </div>
      ),
    },
    {
      key: 'source',
      title: '来源',
      width: '120px',
      render: (item) => <SourceTag source={item.source || 'skill'} />,
    },
    {
      key: 'allow',
      title: '允许',
      width: '80px',
      align: 'center',
      render: (item) => {
        const checked = skillsDraft?.mode === 'all' || skillAllowFallback ? true : Boolean(skillsDraft?.allow.includes(item.name));
        return (
          <label className="check">
            <input
              type="checkbox"
              checked={checked}
              disabled={!skillsDraft}
              onChange={() => toggleSkill(item.name)}
              aria-label={'允许技能 ' + item.name}
            />
            <span className="check-box" aria-hidden="true" />
          </label>
        );
      },
    },
  ];

  const wsEnabled = Boolean(toolsDraft?.capabilities?.workspace_read || toolsDraft?.capabilities?.workspace_write);
  const wsGuard = toolsDraft?.workspace ?? tools.data?.workspaceGuard ?? { scope: 'session' as WorkspaceScope, allowedPaths: [] };

  const renderWorkspaceGuardBar = () => {
    if (!wsEnabled) return null;
    return (
      <div className="ws-guard-bar">
        <div className="ws-guard-head">
          <div className="ws-guard-title-wrap">
            <span className="ws-guard-title">工作区路径围栏</span>
            <span className="tool-acc-desc">限制文件读写目录边界，防止越界访问宿主机；开放群聊建议保持「仅当前会话工作区」</span>
          </div>
          <div className="segmented" role="group" aria-label="工作区路径范围">
            {([
              ['session', '仅当前会话工作区'],
              ['paths', '会话 + 指定目录'],
              ['unrestricted', '不限路径'],
            ] as Array<[WorkspaceScope, string]>).map(([scopeId, label]) => (
              <button
                key={scopeId}
                type="button"
                className={'seg-btn' + (wsGuard.scope === scopeId ? ' active' : '')}
                onClick={() => setWorkspaceScope(scopeId)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {wsGuard.scope === 'paths' ? (
          <div className="ws-guard-paths">
            <div className="ws-paths-row">
              {wsGuard.allowedPaths.length === 0 ? (
                <span className="muted" style={{ fontSize: 'var(--text-support)' }}>暂未添加额外目录（当前仅限会话工作区）</span>
              ) : wsGuard.allowedPaths.map((dir) => (
                <span className="ws-path-chip" key={dir}>
                  <span>{dir}</span>
                  <button type="button" onClick={() => removeWorkspacePath(dir)} aria-label={'移除目录 ' + dir}>×</button>
                </span>
              ))}
            </div>
            <div className="ws-path-add">
              <input
                className="input"
                placeholder="输入允许访问的目录路径，如 ~/docs"
                value={pathInput}
                onChange={(event) => setPathInput(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addWorkspacePath(); } }}
              />
              <button type="button" className="btn btn-sm btn-ghost" onClick={addWorkspacePath}>添加目录</button>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const countActiveIn = (items: ToolItem[]) => items.filter((item) => item.state !== 'disabled').length;

  const cardsBody = () => {
    if (tools.loading && !tools.data) {
      return <div className="panel"><div className="panel-pad"><span className="skeleton skeleton-block" /></div></div>;
    }
    if (tools.error) {
      return <div className="panel"><div className="panel-pad"><ErrorNote error={tools.error} onRetry={tools.reload} /></div></div>;
    }
    if (!toolsDraft || !tools.data) {
      return <div className="panel"><div className="panel-pad"><span className="skeleton skeleton-block" /></div></div>;
    }

    const hasWorkspaceRows = groupedSections.hostCaps.some(({ meta }) => meta.id === 'workspace_read' || meta.id === 'workspace_write');
    const lastWorkspaceIdx = groupedSections.hostCaps.reduce(
      (acc, { meta }, idx) => (meta.id === 'workspace_read' || meta.id === 'workspace_write' ? idx : acc),
      -1,
    );
    const hasBuddyNative = Boolean(
      groupedSections.coreItems.length > 0
      || groupedSections.nativeImageCard
      || groupedSections.visionCard
      || groupedSections.featureCards.length > 0,
    );
    const buddyGroupCount = (groupedSections.coreItems.length > 0 ? 1 : 0)
      + (groupedSections.nativeImageCard ? 1 : 0)
      + (groupedSections.visionCard ? 1 : 0)
      + groupedSections.featureCards.length;
    const hasExternal = groupedSections.mcpGroups.length > 0 || groupedSections.otherExternalItems.length > 0;
    const nativeImg = tools.data.nativeImagegen;

    return (
      <div className="tool-acc-stack">
        {!hasBuddyNative && !groupedSections.hostCaps.length && !hasExternal &&
          <EmptyState compact title={keyword ? '没有匹配的工具' : '暂无可用工具'}
            description={keyword ? '换个关键词，或清空搜索。' : '可以在更多操作中刷新工具发现。'} />}

        {/* 面板 1：Buddy 原生能力 */}
        {hasBuddyNative ? (
          <section className="panel">
            <header className="panel-head">
              <div className="panel-head-main">
                <h2 className="panel-title">Buddy 原生能力</h2>
                <span className="panel-sub">本插件自带工具与业务能力，展开可按单项调整档位与放行名单。</span>
              </div>
              <span className="muted mono" style={{ fontSize: 'var(--text-support)' }}>
                {buddyGroupCount} 组
              </span>
            </header>
            <div className="tool-acc-list">
              {groupedSections.coreItems.length > 0 ? (() => {
                const isOpen = Boolean(expandedCards['qq:core']) || keyword !== '';
                const activeCount = countActiveIn(groupedSections.coreItems);
                return (
                  <div className="tool-acc-group">
                    <div
                      className={'tool-acc-row' + (isOpen ? ' is-open' : '')}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isOpen}
                      onClick={() => toggleExpand('qq:core')}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          toggleExpand('qq:core');
                        }
                      }}
                    >
                      <span className="tool-acc-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                      <div className="tool-acc-main">
                        <div className="tool-acc-title-row">
                          <span className="tool-acc-title">QQ 基础发送与元工具</span>
                        </div>
                        <span className="tool-acc-desc">发图/发文件、引用回复、卡片与按需装载入口（与表情包功能解绑）</span>
                      </div>
                      <div className="tool-acc-right" onClick={(event) => event.stopPropagation()}>
                        <span className="tool-acc-count mono">{activeCount}/{groupedSections.coreItems.length} 项</span>
                        <span className="tool-acc-state is-on">基础能力</span>
                      </div>
                    </div>
                    {isOpen ? (
                      <div className="tool-acc-body">{renderToolDetailRows(groupedSections.coreItems)}</div>
                    ) : null}
                  </div>
                );
              })() : null}

              {groupedSections.nativeImageCard ? (() => {
                const cardKey = 'buddy:imagegen';
                const isOpen = Boolean(expandedCards[cardKey]) || keyword !== '';
                const items = groupedSections.nativeImageCard.items;
                const activeCount = countActiveIn(items);
                const enabled = Boolean(nativeImg?.enabled && (nativeImg.canGenerate || nativeImg.canEdit));
                const stateLabel = !nativeImg?.enabled
                  ? '未启用'
                  : !nativeImg.ready
                    ? '待填接口'
                    : (nativeImg.canGenerate || nativeImg.canEdit)
                      ? '已启用'
                      : '子开关关闭';
                return (
                  <div className={'tool-acc-group' + (enabled ? '' : ' is-off')}>
                    <div
                      className={'tool-acc-row' + (isOpen ? ' is-open' : '')}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isOpen}
                      onClick={() => toggleExpand(cardKey)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          toggleExpand(cardKey);
                        }
                      }}
                    >
                      <span className="tool-acc-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                      <div className="tool-acc-main">
                        <div className="tool-acc-title-row">
                          <span className="tool-acc-title">Buddy 原生 · 生图</span>
                          <span className="badge warn">计费/确认</span>
                        </div>
                        <span className="tool-acc-desc">
                          原生文生图、改图、确认卡片、绘图灵感与本人头像素材；由「模型 → 图像生成」总开关统一启停
                        </span>
                      </div>
                      <div className="tool-acc-right" onClick={(event) => event.stopPropagation()}>
                        <span className="tool-acc-count mono" title="当前可用 / 组内总数">
                          {activeCount}/{items.length} 项
                        </span>
                        <span className={'tool-acc-state' + (enabled && nativeImg?.ready ? ' is-on' : ' is-off')}>
                          {stateLabel}
                        </span>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => navigate('/models?tab=imagegen')}
                          title="前往「模型 → 图像生成」配置 Buddy 原生生图开关与接口"
                        >
                          去设置 →
                        </button>
                      </div>
                    </div>
                    {isOpen ? (
                      <div className="tool-acc-body">{renderToolDetailRows(items)}</div>
                    ) : null}
                  </div>
                );
              })() : null}

              {groupedSections.visionCard ? (() => {
                const { meta, items, groupId } = groupedSections.visionCard;
                const enabled = toolsDraft.capabilities?.[meta.id] ?? meta.enabled;
                const cardKey = 'buddy:vision';
                const isOpen = Boolean(expandedCards[cardKey]) || keyword !== '';
                const groupOverride = groupId ? (toolsDraft.tiers?.[groupId] ?? '') : '';
                const activeCount = countActiveIn(items);
                return (
                  <div className={'tool-acc-group' + (enabled ? '' : ' is-off')}>
                    <div
                      className={'tool-acc-row' + (isOpen ? ' is-open' : '')}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isOpen}
                      onClick={() => toggleExpand(cardKey)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          toggleExpand(cardKey);
                        }
                      }}
                    >
                      <span className="tool-acc-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                      <div className="tool-acc-main">
                        <div className="tool-acc-title-row">
                          <span className="tool-acc-title">{meta.label}</span>
                        </div>
                        <span className="tool-acc-desc">{meta.desc}</span>
                      </div>
                      <div className="tool-acc-right" onClick={(event) => event.stopPropagation()}>
                        <span className="tool-acc-count mono" title="当前可用 / 组内总数">
                          {activeCount}/{items.length} 项
                        </span>
                        <label className="cap-switch" title={enabled ? '点击关闭识图能力' : '点击开启识图能力'}>
                          <input
                            type="checkbox"
                            checked={enabled}
                            onChange={(event) => toggleHostCap(meta.id, event.target.checked)}
                            aria-label={'能力开关 ' + meta.label}
                          />
                          <span className="cap-switch-track" />
                        </label>
                      </div>
                    </div>
                    {isOpen ? (
                      <div className="tool-acc-body">
                        <div className="tool-acc-body-bar">
                          <span className="muted mono" style={{ fontSize: 'var(--text-support)' }}>能力 ID：{meta.id}</span>
                          {groupId ? (
                            <select
                              className="input select-compact"
                              value={groupOverride}
                              disabled={!toolsDraft}
                              aria-label={'组档位 ' + groupId}
                              onChange={(event) => setTierOverride(groupId, event.target.value as '' | ToolTier)}
                            >
                              <option value="">整组档位：跟随默认</option>
                              <option value="active">整组常驻</option>
                              <option value="passive">整组按需</option>
                              <option value="cold">整组冷备</option>
                            </select>
                          ) : null}
                        </div>
                        {renderToolDetailRows(items)}
                      </div>
                    ) : null}
                  </div>
                );
              })() : null}

              {groupedSections.featureCards.map(({ meta, items }) => {
                const cardKey = 'feat:' + meta.id;
                const isOpen = Boolean(expandedCards[cardKey]) || keyword !== '';
                const activeCount = countActiveIn(items);
                return (
                  <div className={'tool-acc-group' + (meta.enabled ? '' : ' is-off')} key={meta.id}>
                    <div
                      className={'tool-acc-row' + (isOpen ? ' is-open' : '')}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isOpen}
                      onClick={() => toggleExpand(cardKey)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          toggleExpand(cardKey);
                        }
                      }}
                    >
                      <span className="tool-acc-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                      <div className="tool-acc-main">
                        <div className="tool-acc-title-row">
                          <span className="tool-acc-title">{meta.label}</span>
                        </div>
                        <span className="tool-acc-desc">受配置档「{meta.label}」总开关单源控制</span>
                      </div>
                      <div className="tool-acc-right" onClick={(event) => event.stopPropagation()}>
                        <span className="tool-acc-count mono">{activeCount}/{items.length} 项</span>
                        <span className={'tool-acc-state' + (meta.enabled ? ' is-on' : ' is-off')}>
                          {meta.enabled ? '已启用' : '未启用'}
                        </span>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => navigate('/settings')}
                          title={'前往配置档修改「' + meta.label + '」总开关'}
                        >
                          去设置 →
                        </button>
                      </div>
                    </div>
                    {isOpen ? (
                      <div className="tool-acc-body">{renderToolDetailRows(items)}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* 面板 2：DSH 宿主内置能力 */}
        {groupedSections.hostCaps.length > 0 ? (
          <section className="panel">
            <header className="panel-head">
              <div className="panel-head-main">
                <h2 className="panel-title">DSH 宿主内置能力</h2>
                <span className="panel-sub">对应 DSH 官方按会话挂载的工具模块，开关控制整组权限，展开可调整单项。</span>
              </div>
              <span className="muted mono" style={{ fontSize: 'var(--text-support)' }}>{groupedSections.hostCaps.length} 组</span>
            </header>
            <div className="tool-acc-list">
              {groupedSections.hostCaps.map(({ meta, items, groupId }, idx) => {
                const enabled = toolsDraft.capabilities?.[meta.id] ?? meta.enabled;
                const cardKey = 'host:' + meta.id;
                const isOpen = Boolean(expandedCards[cardKey]) || keyword !== '';
                const groupOverride = groupId ? (toolsDraft.tiers?.[groupId] ?? '') : '';
                const activeCount = countActiveIn(items);
                return (
                  <div className={'tool-acc-group' + (enabled ? '' : ' is-off')} key={meta.id}>
                    <div
                      className={'tool-acc-row' + (isOpen ? ' is-open' : '')}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isOpen}
                      onClick={() => toggleExpand(cardKey)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          toggleExpand(cardKey);
                        }
                      }}
                    >
                      <span className="tool-acc-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                      <div className="tool-acc-main">
                        <div className="tool-acc-title-row">
                          <span className="tool-acc-title">{meta.label}</span>
                          {riskBadge(meta.risk)}
                        </div>
                        <span className="tool-acc-desc">{meta.desc}</span>
                      </div>
                      <div className="tool-acc-right" onClick={(event) => event.stopPropagation()}>
                        <span className="tool-acc-count mono" title="当前可用 / 组内总数">
                          {activeCount}/{items.length} 项
                        </span>
                        <label className="cap-switch" title={enabled ? '点击关闭该能力' : '点击开启该能力'}>
                          <input
                            type="checkbox"
                            checked={enabled}
                            onChange={(event) => toggleHostCap(meta.id, event.target.checked)}
                            aria-label={'能力开关 ' + meta.label}
                          />
                          <span className="cap-switch-track" />
                        </label>
                      </div>
                    </div>
                    {isOpen ? (
                      <div className="tool-acc-body">
                        <div className="tool-acc-body-bar">
                          <span className="muted mono" style={{ fontSize: 'var(--text-support)' }}>能力 ID：{meta.id}</span>
                          {groupId ? (
                            <select
                              className="input select-compact"
                              value={groupOverride}
                              disabled={!toolsDraft}
                              aria-label={'组档位 ' + groupId}
                              onChange={(event) => setTierOverride(groupId, event.target.value as '' | ToolTier)}
                            >
                              <option value="">整组档位：跟随默认</option>
                              <option value="active">整组常驻</option>
                              <option value="passive">整组按需</option>
                              <option value="cold">整组冷备</option>
                            </select>
                          ) : null}
                        </div>
                        {renderToolDetailRows(items)}
                      </div>
                    ) : null}
                    {idx === lastWorkspaceIdx ? renderWorkspaceGuardBar() : null}
                  </div>
                );
              })}
              {!hasWorkspaceRows ? renderWorkspaceGuardBar() : null}
            </div>
          </section>
        ) : null}

        {/* 面板 3：外部插件与 MCP 工具（100% 动态发现，不硬编码第三方插件） */}
        {hasExternal ? (
          <section className="panel">
            <header className="panel-head">
              <div className="panel-head-main">
                <h2 className="panel-title">外部插件与 MCP 工具</h2>
                <span className="panel-sub">动态发现宿主当前已安装的外部插件与 MCP 服务，卸载即自动消失；新工具默认关闭，勾选放行后可用。</span>
              </div>
              <span className="muted mono" style={{ fontSize: 'var(--text-support)' }}>{groupedSections.externalItems.length} 项</span>
            </header>
            <div className="tool-acc-list">
              {groupedSections.mcpGroups.map(({ server, items }) => {
                const cardKey = 'mcp:' + server;
                const isOpen = Boolean(expandedCards[cardKey]) || keyword !== '';
                const activeCount = countActiveIn(items);
                const pendingCount = items.filter((item) => item.policyCode === 'unclassified_default_deny').length;
                return (
                  <div className="tool-acc-group" key={cardKey}>
                    <div
                      className={'tool-acc-row' + (isOpen ? ' is-open' : '')}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isOpen}
                      onClick={() => toggleExpand(cardKey)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          toggleExpand(cardKey);
                        }
                      }}
                    >
                      <span className="tool-acc-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                      <div className="tool-acc-main">
                        <div className="tool-acc-title-row">
                          <span className="tool-acc-title">MCP · {server}</span>
                          {pendingCount > 0 ? <span className="badge warn">待审核 {pendingCount}</span> : null}
                        </div>
                        <span className="tool-acc-desc">自动识别的 MCP 服务工具集</span>
                      </div>
                      <div className="tool-acc-right" onClick={(event) => event.stopPropagation()}>
                        <span className="tool-acc-count mono">已放行 {activeCount}/{items.length}</span>
                      </div>
                    </div>
                    {isOpen ? (
                      <div className="tool-acc-body">{renderToolDetailRows(items)}</div>
                    ) : null}
                  </div>
                );
              })}

              {groupedSections.otherExternalItems.length > 0 ? (() => {
                const cardKey = 'ext:other';
                const isOpen = expandedCards[cardKey] !== undefined ? Boolean(expandedCards[cardKey]) : true;
                const activeCount = countActiveIn(groupedSections.otherExternalItems);
                const pendingCount = groupedSections.otherExternalItems.filter((item) => item.policyCode === 'unclassified_default_deny').length;
                return (
                  <div className="tool-acc-group">
                    <div
                      className={'tool-acc-row' + (isOpen ? ' is-open' : '')}
                      role="button"
                      tabIndex={0}
                      aria-expanded={isOpen}
                      onClick={() => toggleExpand(cardKey)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          toggleExpand(cardKey);
                        }
                      }}
                    >
                      <span className="tool-acc-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                      <div className="tool-acc-main">
                        <div className="tool-acc-title-row">
                          <span className="tool-acc-title">第三方插件与外部工具</span>
                          {pendingCount > 0 ? <span className="badge warn">待审核 {pendingCount}</span> : null}
                        </div>
                        <span className="tool-acc-desc">宿主新装第三方插件注册的工具会自动动态出现在此组（默认拒绝）</span>
                      </div>
                      <div className="tool-acc-right" onClick={(event) => event.stopPropagation()}>
                        <span className="tool-acc-count mono">已放行 {activeCount}/{groupedSections.otherExternalItems.length}</span>
                      </div>
                    </div>
                    {isOpen ? (
                      <div className="tool-acc-body">{renderToolDetailRows(groupedSections.otherExternalItems)}</div>
                    ) : null}
                  </div>
                );
              })() : null}
            </div>
          </section>
        ) : null}

        {/* 底部折叠：发现层默认隐藏的宿主 Web/IDE 专属工具 */}
        {hiddenHostTools.length > 0 ? (
          <details className="host-hidden-drawer">
            <summary>
              <span>已自动隐藏 {hiddenHostTools.length} 个宿主 Web/IDE 专属工具（QQ 聊天无交互面，执行层默认拒绝）</span>
              <span className="muted">展开查看 ▾</span>
            </summary>
            <div className="host-hidden-list">
              {hiddenHostTools.map((item) => (
                <div className="host-hidden-item" key={item.name}>
                  <div>
                    <span className="mono">{item.name}</span>
                    {item.description ? <span className="muted" style={{ marginLeft: 8 }}>{truncate(item.description, 80)}</span> : null}
                  </div>
                  <span className="badge idle">Web 专属 · 已屏蔽</span>
                </div>
              ))}
            </div>
          </details>
        ) : null}
      </div>
    );
  };

  const listBody = () => {
    if (tools.loading && !tools.data) {
      return <div className="panel"><div className="panel-pad"><span className="skeleton skeleton-block" /></div></div>;
    }
    if (tools.error) {
      return <div className="panel"><div className="panel-pad"><ErrorNote error={tools.error} onRetry={tools.reload} /></div></div>;
    }
    if (!toolsDraft || !tools.data) {
      return <div className="panel"><div className="panel-pad"><span className="skeleton skeleton-block" /></div></div>;
    }
    return (
      <section className="panel">
        <div className="panel-body flush">
          <DataTable
            columns={toolColumns}
            rows={toolRows}
            rowKey={(item) => item.name}
            loading={tools.loading}
            empty={(
              <EmptyState
                compact
                tone="pending"
                title={keyword || toolFilter !== 'all' ? '没有匹配的工具' : '宿主尚未装配工具发现服务'}
                description={keyword || toolFilter !== 'all' ? '换个关键词或切回「全部」试试。' : '装配后这里会列出全部 QQ 工具。'}
                endpoint="GET /api/tools?profile=…"
              />
            )}
            footer={(
              <div className="table-foot-inner">
                <span className="muted">
                  {toolsDraft.mode === 'allow'
                    ? (toolAllowFallback ? '白名单为空 → 按能力开关放行' : '白名单放行 ' + toolsDraft.allow.length + ' 项')
                    : '黑名单屏蔽 ' + toolsDraft.deny.length + ' 项'}
                  {' · '}常驻 {tierCounts.active} / 按需 {tierCounts.passive} / 冷备 {tierCounts.cold}
                </span>
                <span className="muted">
                  每轮发送 {summary?.declared ?? '—'} · 待唤醒 {summary?.indexed ?? '—'} · 不可用 {summary?.disabled ?? '—'}
                </span>
              </div>
            )}
          />
        </div>
      </section>
    );
  };

  if (bots.length === 0) {
    return (
      <div className="page">
        <PageHeader title="工具与技能" description="工具策略按配置档保存；先创建机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState
            title="还没有机器人"
            description="工具与技能白名单挂在配置档上，配置档属于机器人。"
            action={<button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/bots')}>去创建机器人</button>}
          />
        </div></section>
      </div>
    );
  }

  if (!botId) {
    return (
      <div className="page">
        <PageHeader title="工具与技能" description="先选择作用域机器人。" />
        <section className="panel"><div className="panel-pad">
          <EmptyState title="未选择机器人" description="顶栏选择机器人后即可查看该 bot 配置档的工具策略。" />
        </div></section>
      </div>
    );
  }

  return (
    <div className="page preferences tool-settings">
      <PageHeader
        title="工具与技能"
        description={tab === 'sessions' ? '查看这台机器人的会话和实际可用工具。' :
          tab === 'skills' ? '选择当前配置档可以使用的技能。' : '按配置档管理工具。会话实际可用的工具请在「会话诊断」查看。'}
        meta={<span className="cell-inline"><Badge tone="info">{bot?.name || botId}</Badge>
          {toolsDirty && <Badge tone="warn">工具未保存</Badge>}
          {skillsDirty && <Badge tone="warn">技能未保存</Badge>}</span>}
        actions={tab !== 'sessions' && (
          <label className="scope-select">
            <span className="scope-select-label">配置档</span>
            <select className="input select-compact" value={profileId}
              aria-label={tab === 'tools' ? '策略作用域配置档' : '技能策略配置档'}
              disabled={savingTools || savingSkills} onChange={event => switchPolicy(event.target.value)}>
              {profiles.map(profile => <option key={profile.id} value={profile.id}>
                {profile.name}{profile.isDefault ? '（默认）' : ''}
              </option>)}
            </select>
          </label>
        )}
      />

      <Tabs
        items={[
          { id: 'tools', label: '工具管理', count: tools.data?.items.length },
          { id: 'skills', label: '技能目录', count: skills.data?.items.length },
          { id: 'sessions', label: '会话诊断', count: sessions.data?.count },
        ]}
        value={tab}
        onChange={(id) => {
          const next = id as TabId;
          setTab(next);
          if (next === 'sessions') sessions.reload();
        }}
      />

      {tab === 'tools' ? (
        <>
          {/* 吸顶策略操作栏：长页面滚到底部也始终可见保存按钮 */}
          <div className={'tools-sticky-bar' + (toolsDirty ? ' is-dirty' : '')}>
            <div className="tools-sticky-left">
              <div className="segmented" role="group" aria-label="视图切换">
                <button type="button" className={'seg-btn' + (toolView === 'cards' ? ' active' : '')} onClick={() => { setToolView('cards'); setToolFilter('all'); }}>按能力分组</button>
                <button type="button" className={'seg-btn' + (toolView === 'list' ? ' active' : '')} onClick={() => setToolView('list')}>逐项查看</button>
              </div>
              <label className="toolbar-search">
                <span className="search-icon" aria-hidden="true">⌕</span>
                <input
                  className="input search-input"
                  data-search-input
                  placeholder="搜索工具名或说明"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                />
              </label>
            </div>

            <div className="tools-sticky-right">
              <div className="segmented" role="group" aria-label="策略模式">
                <button
                  type="button"
                  className={'seg-btn' + (toolsDraft?.mode === 'allow' ? ' active' : '')}
                  disabled={!toolsDraft}
                  title="白名单：只放行勾选的工具；列表为空时按能力开关放行"
                  onClick={() => setToolsDraft((prev) => (prev ? { ...prev, mode: 'allow' } : prev))}
                >
                  白名单
                </button>
                <button
                  type="button"
                  className={'seg-btn' + (toolsDraft?.mode === 'deny' ? ' active' : '')}
                  disabled={!toolsDraft}
                  title="黑名单：只屏蔽勾选的工具，其余按能力开关放行"
                  onClick={() => setToolsDraft((prev) => (prev ? { ...prev, mode: 'deny' } : prev))}
                >
                  黑名单
                </button>
              </div>

              <div className="tools-more-wrap" ref={moreRef}>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setMoreOpen((prev) => !prev)}
                  aria-expanded={moreOpen}
                >
                  更多操作 ▾
                </button>
                {moreOpen ? (
                  <div className="tools-more-menu" role="menu">
                    <button type="button" className="tools-more-item" disabled={!toolsDraft} onClick={() => bulkTools('allow-all')}>
                      <span>{toolsDraft?.mode === 'deny' ? '清空黑名单' : '全部放行'}</span>
                    </button>
                    <button type="button" className="tools-more-item" disabled={!toolsDraft} onClick={() => bulkTools('clear')}>
                      <span>清空自定义名单</span>
                    </button>
                    <div className="tools-more-sep" />
                    <button type="button" className="tools-more-item" disabled={discovering} onClick={() => void rediscover()}>
                      <span>{discovering ? '刷新发现中…' : '刷新工具发现'}</span>
                    </button>
                    <button type="button" className="tools-more-item" disabled={healingTools} onClick={() => void healTools()}>
                      <span>{healingTools ? '重挂中…' : '重新挂载会话工具'}</span>
                    </button>
                  </div>
                ) : null}
              </div>

              {toolsDirty ? (
                <>
                  <span className="dirty-flag">未保存</span>
                  <button type="button" className="btn btn-sm btn-ghost" disabled={savingTools} onClick={resetToolsDraft}>放弃</button>
                </>
              ) : null}
              <button type="button" className="btn btn-sm btn-primary" disabled={!toolsDirty || savingTools} onClick={() => void saveTools()}>
                {savingTools ? '保存中…' : toolsDirty ? '保存策略' : '已保存'}
              </button>
            </div>
          </div>

          {discoveryNote !== '' ? (
            <div className="note note-pending">
              <span className="note-title">刷新发现</span>
              <span className="note-text">{discoveryNote}</span>
            </div>
          ) : null}

          {stalePolicy.length > 0 ? (
            <div className="note note-pending">
              <span className="note-title">策略里有 {stalePolicy.length} 个失效条目</span>
              <span className="note-text">
                这些名字在当前环境已不存在：
                {stalePolicy.slice(0, 10).map((entry) => entry.name + '（' + entry.where + '）').join('、')}
                {stalePolicy.length > 10 ? '…' : ''}
              </span>
              <button type="button" className="btn btn-sm" disabled={cleaningTools} onClick={() => void cleanupStale()}>
                {cleaningTools ? '清理中…' : '一键清理'}
              </button>
            </div>
          ) : null}

          <div className="tool-policy-hint">
            <span>{toolsDraft?.mode === 'deny' ? '黑名单中的工具会被禁用，其余仍受能力开关限制。' :
              '白名单为空时按能力开关放行。添加后，普通工具还需在名单中。'}</span>
            {tools.data?.preset && <span>助手预设 · {tools.data.preset.id}</span>}
          </div>
          <div className="tool-status-filters">
            <div className="segmented" role="group" aria-label="按状态筛选">
              {([
                ['all', '全部', tierCounts.total],
                ['declared', '每轮发送', summary?.declared ?? 0],
                ['indexed', '待唤醒', summary?.indexed ?? 0],
                ['cold', '冷备', tierCounts.cold],
                ['disabled', '不可用', summary?.disabled ?? 0],
              ] as Array<[ToolFilter, string, number]>).map(([id, label, count]) => (
                <button
                  key={id}
                  type="button"
                  className={'seg-btn' + (toolFilter === id ? ' active' : '')}
                  aria-pressed={toolFilter === id}
                  onClick={() => { setToolFilter(id); if (id !== 'all') setToolView('list'); }}
                >
                  {label} {count}
                </button>
              ))}
              {tierCounts.unclassified > 0 ? (
                <button
                  type="button"
                  className={'seg-btn' + (toolFilter === 'unclassified' ? ' active' : '')}
                  aria-pressed={toolFilter === 'unclassified'}
                  onClick={() => { setToolFilter('unclassified'); setToolView('list'); }}
                >
                  未分类 {tierCounts.unclassified}
                </button>
              ) : null}
            </div>
          </div>
          {toolView === 'cards' ? cardsBody() : listBody()}
          {tools.data?.note ? <p className="panel-note">{tools.data.note}</p> : null}
        </>
      ) : tab === 'skills' ? (
        <>
          <div className={'tools-sticky-bar' + (skillsDirty ? ' is-dirty' : '')}>
            <div className="tools-sticky-left">
              <div className="segmented" role="group" aria-label="技能视图切换">
                <button type="button" className={'seg-btn' + (skillView === 'cards' ? ' active' : '')} onClick={() => setSkillView('cards')}>分层列表</button>
                <button type="button" className={'seg-btn' + (skillView === 'list' ? ' active' : '')} onClick={() => setSkillView('list')}>逐项查看</button>
              </div>
              <label className="toolbar-search">
                <span className="search-icon" aria-hidden="true">⌕</span>
                <input
                  className="input search-input"
                  data-search-input placeholder="搜索技能名或说明"
                  value={skillFilter}
                  onChange={(event) => setSkillFilter(event.target.value)}
                />
              </label>
            </div>

            <div className="tools-sticky-right">
              <div className="segmented" role="group" aria-label="技能可见策略">
                <button
                  type="button"
                  className={'seg-btn' + (skillsDraft?.mode === 'all' ? ' active' : '')}
                  disabled={!skillsDraft}
                  onClick={() => setSkillsDraft((prev) => (prev ? { ...prev, mode: 'all' } : prev))}
                >
                  全部可见
                </button>
                <button
                  type="button"
                  className={'seg-btn' + (skillsDraft?.mode === 'allow' ? ' active' : '')}
                  disabled={!skillsDraft}
                  onClick={() => setSkillsDraft((prev) => (prev ? { ...prev, mode: 'allow' } : prev))}
                >
                  仅白名单
                </button>
              </div>
              <button type="button" className="btn btn-sm btn-ghost" disabled={discovering} onClick={() => void rediscover()}>
                {discovering ? '刷新中…' : '刷新发现'}
              </button>
              {skillsDirty ? (
                <>
                  <span className="dirty-flag">未保存</span>
                  <button type="button" className="btn btn-sm btn-ghost" disabled={savingSkills} onClick={resetSkillsDraft}>放弃</button>
                </>
              ) : null}
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={!skillsDirty || savingSkills}
                onClick={() => void saveSkills()}
              >
                {savingSkills ? '保存中…' : skillsDirty ? '保存策略' : '已保存'}
              </button>
            </div>
          </div>

          {skills.error?.unimplemented ? (
            <section className="panel"><div className="panel-pad">
              <EmptyState
                tone="pending"
                title="技能清单尚未装配"
                description="技能 provider 接入后，这里会列出宿主的技能注册表并支持白名单。"
                endpoint="GET /api/skills?profile=…"
              />
            </div></section>
          ) : skills.error ? (
            <section className="panel"><div className="panel-pad">
              <ErrorNote error={skills.error} onRetry={skills.reload} />
            </div></section>
          ) : skillView === 'cards' ? (
            <section className="panel">
              <header className="panel-head">
                <div className="panel-head-main">
                  <h2 className="panel-title">技能目录（按层级优先级排列）</h2>
                  <span className="panel-sub">项目级同名技能优先覆盖用户全局；改动在新建会话时生效</span>
                </div>
                <span className="muted mono" style={{ fontSize: 'var(--text-support)' }}>
                  {skillGroups.length} 层 · {filteredSkills.length} 项
                </span>
              </header>
              {skills.loading && !skills.data ? (
                <div className="panel-pad"><span className="skeleton skeleton-block" /></div>
              ) : skillGroups.length === 0 ? (
                <div className="panel-pad">
                  <EmptyState
                    compact
                    title={skillKeyword ? '没有匹配的技能' : '没有技能'}
                    description={skillKeyword ? '换个关键词试试。' : '宿主注册技能后会出现。'}
                  />
                </div>
              ) : (
                <div className="tool-acc-list">
                  {skillGroups.map((group) => {
                    const cardKey = 'skill:' + group.id;
                    const isOpen = expandedCards[cardKey] !== undefined
                      ? Boolean(expandedCards[cardKey])
                      : (skillKeyword !== '' || skillGroups.length <= 2);
                    const allowedInGroup = group.items.filter((item) => isSkillChecked(item.name)).length;
                    const allSelected = allowedInGroup === group.items.length && group.items.length > 0;
                    return (
                      <div className="tool-acc-group" key={group.id}>
                        <div
                          className={'tool-acc-row' + (isOpen ? ' is-open' : '')}
                          role="button"
                          tabIndex={0}
                          aria-expanded={isOpen}
                          onClick={() => toggleExpand(cardKey)}
                          onKeyDown={(event) => {
                            if (event.target !== event.currentTarget) return;
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              toggleExpand(cardKey);
                            }
                          }}
                        >
                          <span className="tool-acc-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                          <div className="tool-acc-main">
                            <div className="tool-acc-title-row">
                              <span className="tool-acc-title">{group.label}</span>
                              <span className="tag mono">{group.id}</span>
                            </div>
                            <span className="tool-acc-desc">{group.desc}</span>
                          </div>
                          <div className="tool-acc-right" onClick={(event) => event.stopPropagation()}>
                            <span className="tool-acc-count mono" title="当前允许 / 本层总数">
                              {allowedInGroup}/{group.items.length} 项
                            </span>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={!skillsDraft}
                              onClick={() => toggleSkillLayer(group.items, !allSelected)}
                            >
                              {allSelected ? '取消本层' : '全选本层'}
                            </button>
                          </div>
                        </div>
                        {isOpen ? (
                          <div className="tool-acc-body">
                            <div className="tool-acc-items">
                              <div className="skill-acc-items-head">
                                <span>技能名与说明</span>
                                <span style={{ textAlign: 'center' }}>允许</span>
                              </div>
                              {group.items.map((item) => (
                                <div className="skill-acc-item" key={item.name}>
                                  <div className="tool-acc-item-main">
                                    <div className="tool-acc-item-name">
                                      <span className="mono">{item.name}</span>
                                    </div>
                                    {item.description ? (
                                      <span className="tool-acc-item-hint">{truncate(item.description, 140)}</span>
                                    ) : null}
                                  </div>
                                  <div className="tool-acc-item-check">
                                    <label className="check">
                                      <input
                                        type="checkbox"
                                        checked={isSkillChecked(item.name)}
                                        disabled={!skillsDraft}
                                        onChange={() => toggleSkill(item.name)}
                                        aria-label={'允许技能 ' + item.name}
                                      />
                                      <span className="check-box" aria-hidden="true" />
                                    </label>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="table-foot-inner" style={{ padding: '10px 16px', borderTop: '1px solid var(--hairline)' }}>
                <span className="muted">
                  策略：{skillsDraft?.mode === 'all' ? '全部可见' : '仅白名单'}
                  {skillsDraft?.mode === 'all'
                    ? ''
                    : (skillAllowFallback
                      ? ' · 白名单为空 → 全部技能可用'
                      : ' · 允许 ' + (skillsDraft?.allow.length ?? 0) + ' 个')}
                  {' · '}清单 {skills.data?.items.length ?? 0} 项
                </span>
              </div>
            </section>
          ) : (
            <section className="panel">
              <div className="panel-body flush">
                <DataTable
                  columns={skillColumns}
                  rows={filteredSkills}
                  rowKey={(item) => item.name}
                  loading={skills.loading}
                  empty={<EmptyState compact title={skillKeyword ? '没有匹配的技能' : '没有技能'} description={skillKeyword ? '换个关键词试试。' : '宿主注册技能后会出现。'} />}
                  footer={(
                    <div className="table-foot-inner">
                      <span className="muted">
                        策略：{skillsDraft?.mode === 'all' ? '全部可见' : '仅白名单'}
                        {skillsDraft?.mode === 'all'
                          ? ''
                          : (skillAllowFallback
                            ? ' · 白名单为空 → 全部技能可用'
                            : ' · 允许 ' + (skillsDraft?.allow.length ?? 0) + ' 个')}
                        {' · '}清单 {skills.data?.items.length ?? 0} 项
                      </span>
                    </div>
                  )}
                />
              </div>
            </section>
          )}
        </>
      ) : (
        <section className="panel">
          <header className="panel-head">
            <div>
              <h2 className="panel-title">会话诊断</h2>
              <p className="panel-desc">每个 live 会话的实际装配：本会话已唤醒的能力组、每轮声明的工具数、提示词字符数。</p>
            </div>
            <div className="panel-tools">
              <button type="button" className="btn btn-sm btn-ghost" disabled={sessions.loading} onClick={() => sessions.reload()}>
                {sessions.loading ? '刷新中…' : '刷新'}
              </button>
            </div>
          </header>
          <div className="panel-body flush">
            <div className="panel-pad">
              {sessions.error ? (
                <ErrorNote error={sessions.error} onRetry={sessions.reload} />
              ) : (sessions.data?.items.length ?? 0) === 0 ? (
                <EmptyState
                  compact
                  title="没有 live 会话"
                  description="机器人启动并收到消息后，这里会显示每个 peer 的被动能力激活状态、本次声明的工具与提示词字符数。"
                />
              ) : (
                <DataTable
                  columns={[
                    {
                      key: 'peer',
                      title: '会话 peer',
                      render: (item) => (
                        <div className="cell-stack">
                          <span className="mono cell-title">{item.peer}</span>
                          <span className="mono cell-sub">{item.sessionId ? item.sessionId.slice(0, 24) : '—'}</span>
                        </div>
                      ),
                    },
                    {
                      key: 'groups',
                      title: '本轮激活',
                      width: '240px',
                      render: (item) => (
                        <div className="tag-list">
                          {item.groups.length === 0
                            ? <span className="muted">—</span>
                            : item.groups.map((group) => <span className="tag" key={group}>{group}</span>)}
                          {item.tools.map((tool) => <span className="tag mono" key={tool}>{tool}</span>)}
                        </div>
                      ),
                    },
                    {
                      key: 'declared',
                      title: '每轮声明工具',
                      width: '150px',
                      render: (item) => (
                        <span className="cell-inline mono">
                          {item.declared.length}
                          {item.passiveDeclared.length > 0
                            ? <span className="muted">（按需 {item.passiveDeclared.length}）</span>
                            : null}
                        </span>
                      ),
                    },
                    {
                      key: 'prompt',
                      title: '提示词 / Schema',
                      width: '175px',
                      render: (item) => (
                        <span className="mono">
                          {item.promptChars}
                          {typeof item.toolChars === 'number' && item.toolChars > 0 ? ' + ' + item.toolChars : ''} 字符
                        </span>
                      ),
                    },
                    {
                      key: 'error',
                      title: '',
                      render: (item) => (item.error ? <span className="cell-error">{truncate(item.error, 40)}</span> : null),
                    },
                  ]}
                  rows={sessions.data?.items ?? []}
                  rowKey={(item) => item.peer}
                  loading={sessions.loading}
                />
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
