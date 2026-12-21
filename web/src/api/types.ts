/**
 * api/types —— 控制台 HTTP 契约的前端落点。
 *
 * 唯一来源：docs/DESIGN-v2.md §3 + lib/core/config/store.js 的视图字段。
 * 后端实现若在 snake_case / 包装对象上有差异，由 api/normalize.ts 统一抹平，
 * 页面代码只认这里的 camelCase 形状。
 */

/** 统一错误体：{ error: { code, message } }。 */
export interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

export interface SessionInfo {
  authenticated: boolean;
  createdAt?: number;
  expiresAt?: number;
  lastSeen?: number;
  ip?: string;
  userAgent?: string;
}

export interface Health {
  ok: boolean;
  version: string;
  startedAt?: number;
  uptimeMs?: number;
  online?: boolean;
}

export interface Bot {
  avatarToken?: string;
  id: string;
  name: string;
  appId: string;
  appSecret?: string;
  hasSecret: boolean;
  enabled: boolean;
  cwd: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotInput {
  approval?: boolean;
  name: string;
  appId?: string;
  appSecret?: string;
  cwd?: string;
  enabled?: boolean;
}

export interface Profile {
  id: string;
  botId: string;
  name: string;
  data: Record<string, unknown>;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Binding {
  id: number;
  botId: string;
  scope: string;
  profileId: string;
  profileName?: string;
  priority: number;
  createdAt: number;
}

export interface BotRuntime {
  status: string;
  startedAt?: number;
  connection?: {
    state: string;
    reconnects: number | null;
    lastCloseCode: number | null;
    lastConnectedAt: number | null;
    lastHeartbeatAt: number | null;
    pingMs: number | null;
  };
}

export interface ConsoleInfo {
  version?: string;
  startedAt?: number;
  uptimeMs?: number;
  host?: string;
  port?: number;
}

/** dsh Web 入口（宿主公开地址；控制台顶栏按钮用）。 */
export interface DshWebInfo {
  url: string;
  ready: boolean;
  error?: string;
}

export interface StateSnapshot {
  version: string;
  online: boolean;
  bots: Bot[];
  profiles: Profile[];
  bindings: Binding[];
  activeProfiles: Record<string, string>;
  console: ConsoleInfo;
  runtime: { online: boolean; bots: Record<string, BotRuntime> };
  dshWeb?: DshWebInfo | null;
}

/** 设置项 UI 分组（GET /api/schema 的 groups；配置档编辑器的一级 tab）。 */
export interface SchemaGroup {
  id: string;
  label: string;
  order?: number;
  desc?: string;
}

/** 设置项 UI 元数据（GET /api/schema）。 */
export interface SchemaSection {
  id: string;
  label: string;
  order?: number;
  desc?: string;
  /** 所属 UI 组 id（对应 groups）；缺省时按 section 自身单独成组。 */
  group?: string;
}

export interface SchemaItem {
  key: string;
  section?: string;
  scope?: 'global' | 'bot' | 'profile';
  /** 生效方式（系统设置页）：hot / bot-restart / dsh-restart。 */
  apply?: string | null;
  /** 来源（系统设置页）：console = 控制台写过；startup = 启动配置。 */
  source?: string | null;
  type?: string;
  label?: string;
  help?: string;
  description?: string;
  widget?: string;
  values?: Array<{ value: string; label: string } | string>;
  /** 动态下拉候选来源（SchemaForm 据此拉取 llmProviders / llmModels / ttsProviders）。 */
  optionsFrom?: string;
  min?: number;
  max?: number;
  step?: number;
  default?: unknown;
}

export interface SchemaPayload {
  /** 一级分组（可选：旧后端只给 sections 时前端回退为每 section 一组）。 */
  groups?: SchemaGroup[];
  sections: SchemaSection[];
  items: SchemaItem[];
}

export interface SettingsPayload {
  botId: string;
  values: Record<string, unknown>;
}

// ── 系统设置（GET /api/system）────────────────────────────────

export interface SystemBotDir {
  id: string;
  name: string;
  enabled: boolean;
  cwd: string;
  exists: boolean;
  underWorkspace: boolean;
  bytes: number | null;
}

export interface SystemInfo {
  version: string;
  node: string;
  platform: string;
  arch: string;
  pid: number;
  startedAt: number;
  uptimeMs: number;
  paths: { dataDir: string; dbPath: string; workspaceRoot: string; tokenFile: string; webDist: string };
  db: { bytes: number; walBytes: number; totalBytes: number; tables: Record<string, number | null> };
  console: { enabled: boolean; host: string; port: number; url: string; nonLoopback: boolean; tokenFile: string; tokenFileExists: boolean };
  workspace: { root: string; dshCwd: string; outsideDsh: boolean; botPattern: string; suggestedFrom: string };
  deploy: {
    autoStart: boolean; debug: boolean; maxBots: number; textChunkLimit: number;
    historyLimit: number; processingTimeoutMs: number; maxQueue: number;
    mediaTtlHours: number; auditRetainDays: number;
  };
  access: {
    c2cMode: string; groupMode: string; c2cAllow: string[]; groupAllow: string[];
    c2cCount: number; groupCount: number; open: boolean; emptyAllowlist: boolean;
  };
  /** 最近被访问控制拦截的 openid（内存缓冲，重启清空）。 */
  accessDenied: Array<{ openid: string; botId: string; kind: 'c2c' | 'group'; reason: string; at: number; count: number }>;
  bots: SystemBotDir[];
  auditRecent: Array<{ at: number; kind: string; botId?: string | null; detail?: string }>;
  env: { qqbotBaseUrl: string };
}

export interface SystemSettingsPayload {
  sections: SchemaSection[];
  items: SchemaItem[];
  values: Record<string, unknown>;
  sources: Record<string, string>;
  warnings?: string[];
  applied?: string[];
  reset?: string[];
  restartRequired?: string[];
  workspaceChanged?: boolean;
  workspaceRoot?: string;
  restarted?: { ok: boolean; results: Array<{ botId: string; ok: boolean; error?: string }> } | null;
  consoleRestarted?: boolean;
  consoleUrl?: string | null;
  synced?: { attached?: number; error?: string } | null;
}

export interface DefaultsChange { key: string; from: unknown; to: unknown }

export interface SystemDefaultsPayload {
  groups: SchemaGroup[];
  sections: SchemaSection[];
  items: SchemaItem[];
  values: Record<string, unknown>;
  /** 模板里显式覆盖的键数量（0 = 全用内置默认）。 */
  leaves: number;
  overridden: string[];
  warnings?: string[];
  note?: string;
}

export interface BackupInfo { name: string; path: string; bytes: number; mtime: number }

export interface DataDirMigrationResult {
  ok: boolean;
  dryRun: boolean;
  source: string;
  target: string;
  dbBytes: number;
  dirs: Array<{ name: string; exists: boolean; bytes: number }>;
  tokenFile: string;
  tokenExists: boolean;
  copied?: string[];
  verification?: { ok: boolean; integrity?: string; tables?: Record<string, number | null>; bytes?: number; error?: string };
  patch: string;
  readme?: string;
  error?: string;
}

export interface ImportSnapshotResult {
  ok: boolean;
  globalCount: number;
  defaultsCount: number;
  skipped: number;
  warnings: string[];
  workspaceChanged: boolean;
  workspaceRoot?: string;
}

export interface ApplyDefaultsResult {
  dryRun: boolean;
  templateLeaves: number;
  totalChanges: number;
  results: Array<{
    botId: string;
    botName: string;
    profileId: string;
    profileName: string;
    changes: DefaultsChange[];
  }>;
}

export interface DirEntry { name: string; path: string }

export interface DirListing {
  path: string;
  parent: string | null;
  root: { id: string; label: string; path: string };
  roots: Array<{ id: string; label: string; path: string }>;
  entries: DirEntry[];
}

export type ToolTier = 'active' | 'passive' | 'cold';

export type WorkspaceScope = 'session' | 'paths' | 'unrestricted';

export interface WorkspaceGuardPolicy {
  scope: WorkspaceScope;
  allowedPaths: string[];
}

export interface HostCapabilityItem {
  id: string;
  label: string;
  desc: string;
  risk: 'low' | 'medium' | 'high';
  enabled: boolean;
  tools: string[];
}

export interface FeatureCapabilityItem {
  id: string;
  section: string;
  label: string;
  enabled: boolean;
  tools: string[];
}

export interface HiddenHostToolItem {
  name: string;
  source?: string;
  description?: string;
  tier?: ToolTier | '';
  policyCode?: ToolItem['policyCode'];
  reason?: string;
  hostOnly?: boolean;
}

export interface ToolItem {
  name: string;
  source?: string;
  description?: string;
  /** catalog TOOL_USAGE 中文用法简述 */
  usageHint?: string;
  restrictable?: boolean;
  enabled?: boolean;
  visible?: boolean;
  capability?: string | null;
  /** 当前 profile 生效档位：active=常驻声明，passive=按需点亮，cold=冷备仅点名 */
  tier?: ToolTier | '';
  /** 是否处于冷备档 */
  cold?: boolean;
  /** 被动能力的激活分组（imagegen/voice/workspace_read…），没有则为 null */
  group?: string | null;
  /** 是否在 catalog 里登记过档位；false = 未分类（默认按常驻） */
  classified?: boolean;
  /** 装配状态：declared=已声明（进 schema）/ indexed=待唤醒 / disabled=不可用 / unknown=没配置档 */
  state?: ToolState;
  /** 已装载：插件在 agent 启动时注册，可被调用或激活。 */
  loaded?: boolean | null;
  /** 已声明：出现在每次请求的 tools schema 里。 */
  declared?: boolean | null;
  /** 索引中：默认不发 schema，按需或点名激活。 */
  indexed?: boolean | null;
  /** 不可用/未声明的原因（tooltip 用）。 */
  reason?: string;
  /** 结构化策略裁决码（与执行层 / /tools 同源） */
  policyCode?: 'allowed' | 'denied' | 'feature_disabled' | 'capability_disabled' | 'not_in_allowlist' | 'unclassified_default_deny';
  /** 对应的业务直驱能力名（voice/stickers/memory/messages/kb/members） */
  policyFeature?: string | null;
  /** 业务功能总闸关闭时锁定放行操作（白名单不可越权复活） */
  policyLocked?: boolean;
  /** 兼容别名指向的正名（如 qqbot_send_image → qqbot_send_file） */
  aliasOf?: string | null;
  /** 与本工具共享权限的名字集合（正名 + 别名） */
  related?: string[];
  /** 元工具（force 注册，白名单拦不住，只有黑名单能屏蔽） */
  force?: boolean;
}

export interface ToolPolicy {
  mode: 'allow' | 'deny';
  allow: string[];
  deny: string[];
  extra: string[];
  /** 档位覆盖：工具名或能力组 → active/passive/cold（缺省用内置分档） */
  tiers?: Record<string, ToolTier>;
  /** 宿主/外部能力开关（可视化编辑） */
  capabilities?: Record<string, boolean>;
  /** 工作区路径围栏策略 */
  workspace?: WorkspaceGuardPolicy;
}

export interface ToolGroup {
  id: string;
  label: string;
  capability: string | null;
  tools: string[];
  available?: boolean;
}

export type ToolState = 'declared' | 'indexed' | 'disabled' | 'unknown';

/** 三态计数 + 冷备计数（工具页顶部摘要）。 */
export interface ToolStateSummary {
  declared: number;
  indexed: number;
  cold?: number;
  disabled: number;
  unknown: number;
}

/** 该配置档应使用的 agent preset（装配期决定常驻工具集）。 */
export interface ToolsPresetInfo {
  id: string;
  modules: string[];
}

/** 策略里引用、但发现清单里已经不存在的条目（失效条目）。 */
export interface StalePolicyEntry {
  name: string;
  where: 'allow' | 'deny' | 'tiers';
}

export interface NativeImagegenState {
  enabled: boolean;
  ready: boolean;
  canGenerate: boolean;
  canEdit: boolean;
  tools: string[];
}

export interface ToolsPayload {
  items: ToolItem[];
  hiddenHostTools?: HiddenHostToolItem[];
  policy: ToolPolicy;
  capabilities?: HostCapabilityItem[];
  featureCapabilities?: FeatureCapabilityItem[];
  nativeImagegen?: NativeImagegenState;
  workspaceGuard?: WorkspaceGuardPolicy;
  visible: string[];
  groups?: ToolGroup[];
  groupState?: ToolGroup[];
  stateSummary?: ToolStateSummary;
  /** 策略里失效的条目（指向已不存在的工具/分组）。 */
  stale?: { policy: StalePolicyEntry[] };
  preset?: ToolsPresetInfo | null;
  note?: string;
}

export interface SkillItem {
  name: string;
  source?: string;
  description?: string;
}

export interface SkillPolicy {
  mode: 'all' | 'allow';
  allow: string[];
}

export interface SkillsPayload {
  items: SkillItem[];
  policy: SkillPolicy;
}

export interface KbDoc {
  id: number;
  botId: string;
  source: string;
  title: string | null;
  hash?: string;
  meta?: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  chunkCount: number;
  /** 知识分类：meme/fact/lookup/rule/other；null = 历史未分类 */
  kind?: KbKind | null;
  /** 置信度 0-100（null = 历史未分类数据） */
  confidence?: number | null;
  /** 来源权威：admin/member/model/external */
  authority?: KbAuthority | null;
  /** 保护位：pinned 文档每轮注入且永不自动清理 */
  pinned?: boolean;
  /** 召回次数（治理用） */
  recallCount?: number;
  lastRecalledAt?: number | null;
  /** 软归档时间（非空 = 已归档，可恢复） */
  staleAt?: number | null;
  staleReason?: string | null;
}

export type KbKind = 'meme' | 'fact' | 'lookup' | 'rule' | 'other';
export type KbAuthority = 'admin' | 'member' | 'model' | 'external';

/** 文档分块（编辑回填用；块间有少量 overlapping 文本）。 */
export interface KbDocChunk {
  id: number;
  ord: number;
  text: string;
}

export interface KbDocDetail extends KbDoc {
  chunks: KbDocChunk[];
}

export interface KbHit {
  chunkId?: number;
  docId?: number;
  text: string;
  title?: string | null;
  score?: number;
  mode?: string;
}

export interface IngestResult {
  doc?: KbDoc;
  chunks: number;
}

export interface Memory {
  id: number;
  botId?: string;
  peer?: string | null;
  kind?: string;
  text: string;
  tags?: string[] | string | null;
  source?: string | null;
  subjectId?: string | null;
  scope?: string;
  importance?: number;
  expiresAt?: number | null;
  lastRecalledAt?: number | null;
  recallCount?: number;
  archivedAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

/** GET /api/memories/episodes 返回项（L1 近期情景摘要）。 */
export interface MemoryEpisode {
  id: number;
  botId?: string;
  peer: string;
  summary: string;
  topics: string[];
  msgFromId?: number | null;
  msgToId?: number | null;
  createdAt?: number;
  expiresAt?: number | null;
}

/** POST /api/memories/consolidate 返回结果。 */
export interface MemoryConsolidateResult {
  ok: boolean;
  dryRun: boolean;
  scanned: number;
  clusterCount: number;
  archivedCount: number;
  clusters: Array<{
    peer: string | null;
    keepId: number;
    keepText: string;
    keepUpdatedAt?: number;
    archiveIds: number[];
    duplicates: Array<{ id: number; text: string; similarity: number; updatedAt?: number }>;
  }>;
}

/** POST /api/memories/search 返回项：实体 + 检索元数据。 */
export interface MemoryHit extends Memory {
  score?: number;
  mode?: string;
  snippet?: string;
}

/** POST /api/memories 返回：实体 + 近似去重标记。 */
export interface MemorySaveResult extends Memory {
  created?: boolean;
  deduped?: boolean;
}

export interface Member {
  avatarToken?: string;
  id: number;
  botId?: string;
  openid: string;
  nickname?: string | null;
  note?: string | null;
  profileJson?: unknown;
  updatedAt?: number;
}

export interface MemberInput {
  botId: string;
  openid?: string;
  nickname?: string | null;
  note?: string | null;
  profileJson?: unknown;
}

export interface Persona {
  id: string;
  botId?: string;
  name: string;
  content: string;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PersonaInput {
  botId: string;
  name: string;
  content?: string;
}

export interface Sticker {
  id: number;
  botId?: string;
  name: string;
  file: string;
  emotion?: string | null;
  hash?: string | null;
  createdAt: number;
}

export interface StickerInput {
  botId: string;
  name: string;
  file: string;
  emotion?: string;
  hash?: string;
}

export interface StickerQuota {
  day: string;
  count: number;
}

/** 会话诊断（GET /api/tools/sessions?bot=…）。 */
export interface ToolSession {
  peer: string;
  sessionId: string;
  /** 本轮点亮的能力组 */
  groups: string[];
  /** 本轮点名点亮的工具 */
  tools: string[];
  /** 本次 assembly 真正声明的工具 */
  declared: string[];
  /** 其中属于「按需」档、因激活而出现的工具 */
  passiveDeclared: string[];
  /** 系统提示词字符数 */
  promptChars: number;
  /** 声明工具 Schema 总字符数 */
  toolChars?: number;
  /** 固定总计字符数（提示词 + 工具 Schema） */
  totalChars?: number;
  sections?: number;
  error?: string;
}

export interface ToolSessionsPayload {
  items: ToolSession[];
  count: number;
  note?: string;
}

export interface AuditEntry {
  id: number;
  at: number;
  botId?: string | null;
  kind: string;
  detail?: string | null;
}

/** SSE /api/events 的一条事件。 */
export interface SseEvent {
  seq: number;
  event: string;
  at: number;
  data: unknown;
}

export type SseStatus = 'connecting' | 'live' | 'down';

/** 提示词拼合预览的单个 prompt 段（GET /api/preview/prompt）。 */
export interface PromptSection {
  name: string;
  label: string;
  text: string;
  chars: number;
  /** 后端标记的空段（例如 query 为空时的 memory/knowledge）。 */
  empty?: boolean;
  /** live 预览：ours=本插件段，host=宿主段（空文本即被遮蔽）。 */
  kind?: 'ours' | 'host';
  /** live 预览：段在 assembly 里的实际顺序。 */
  order?: number;
}

export interface PromptTool {
  name: string;
  tier?: ToolTier | '';
  schemaChars?: number;
}

export interface PromptActivation {
  groups: string[];
  tools: string[];
}

/**
 * GET /api/preview/prompt 响应。
 * source=live 时是真实 assembly（含宿主段/遮蔽结果/本次声明的工具）；
 * source=composed 时只包含本插件注册的段（模拟拼合）。
 */
export interface PromptPreview {
  ok: boolean;
  source: string;
  sections: PromptSection[];
  text: string;
  notes: string[];
  toolNames: string[];
  skillNames: string[];
  /** 渲染后字符数（live 预览，仅系统提示词段）。 */
  chars?: number;
  /** live 预览：本次声明工具的 JSON Schema 总字符数。 */
  toolChars?: number;
  /** live 预览：固定总开销（系统提示词 + 工具 Schema）。 */
  totalChars?: number;
  /** live 预览：工具 Schema 在固定总开销中的占比（百分比，0-100）。 */
  toolCharsRatio?: number;
  /** live 预览：本次真正声明的工具（被动未激活的不在内）。 */
  tools?: PromptTool[];
  /** 运行时上下文快照（user 角色）：记忆/知识/群友/时间，不进系统提示词前缀。 */
  contextSections?: PromptSection[];
  /** 运行时上下文拼合全文（供复制）。 */
  contextText?: string;
  contexts?: string[];
  variables?: string[];
  activation?: PromptActivation;
  /** 该 live 会话绑定的 agent preset（装配期决定的工具集）。 */
  presetId?: string;
  /** 按当前配置档应该使用的 preset；与 presetId 不同说明配置改了但会话没重建。 */
  expectedPresetId?: string;
  /** presetId ≠ expectedPresetId：新配置要在新会话（/new 或重建）才生效。 */
  presetStale?: boolean;
  /** 有会话但实时预览不可用时的原因（no-session / no-service / assemble-failed…）。 */
  liveUnavailable?: string | null;
}

export interface PromptPreviewInput {
  botId: string;
  profileId?: string;
  peer?: string;
  query?: string;
  scope?: 'group' | 'c2c';
}


// ── 模型中心（docs/MODELS-CENTER.md §7）────────────────────────

/** 模型类型插槽：status=ready 渲染成可编辑 tab，planned 归入「更多类型」。 */
export interface ModelSlot {
  id: string;
  label: string;
  status: 'ready' | 'planned';
  /** ready 插槽对应的 settings schema 分节 id（llm→model / vision→vision / voice→voice）。 */
  settingsSection?: string;
  desc?: string;
  /** planned 插槽的扩展点说明。 */
  extend?: string;
  icon?: string;
}

/** GET /api/models/slots：控制台 tab 的单一真相。 */
export interface ModelSlotsPayload {
  slots: ModelSlot[];
  ready: string[];
  planned: string[];
}

/** 宿主 LLM provider（GET /api/models/llm 的候选来源）。 */
export interface LlmProvider {
  id: string;
  name: string;
}

/** 宿主 LLM 模型目录项。 */
export type ModelSelection = { provider: string; model: string; reasoningEffort?: string };
export type ModelSessions = { profileId: string; items: { peer: string; selection: ModelSelection | null; last: ModelSelection | null }[] };
export interface LlmModel {
  reasoning?: { efforts: { id: string; name: string }[]; defaultEffort?: string } | null;
  provider: string;
  id: string;
  name: string;
  description?: string;
  inputModalities?: string[];
}

/** GET /api/models/llm：宿主 llm 服务不可用时返回空目录 + warning，不报错。 */
export interface LlmCatalog {
  default?: ModelSelection;
  presets: { id: string; name: string }[];
  providers: LlmProvider[];
  models: LlmModel[];
  warning?: string;
}

/** TTS 字段下拉候选。 */
export interface TtsOptionItem {
  value: string;
  label: string;
}

export type TtsFieldType = 'text' | 'textarea' | 'select' | 'number' | 'json' | 'audio';

/** TTS kind 的表单字段元数据（控制台抽屉按 type 通用渲染）。 */
export interface TtsField {
  key: string;
  label: string;
  type: TtsFieldType;
  /** 静态候选（select 用）。 */
  options?: TtsOptionItem[];
  /** 候选引用 kind 的 models / voices 列表（select 用）。 */
  optionsFrom?: 'models' | 'voices';
  required?: boolean;
  placeholder?: string;
  help?: string;
  min?: number;
  max?: number;
  step?: number;
  maxLength?: number;
  /** audio 字段允许的扩展名（文件选择器过滤用）。 */
  accept?: string[];
}

/** TTS 供应商种类元数据（GET /api/models/tts/kinds）。 */
export interface TtsKind {
  id: string;
  label: string;
  short: string;
  /** 分组：default（默认音色）/ clone（克隆）/ design（文字设计）。 */
  group: string;
  groupLabel: string;
  /** 供应商能力：tts（合成）/ asr（语音识别，复用同一供应商表）。 */
  capability?: 'tts' | 'asr';
  desc: string;
  /** 需要「生成音色」动作的类型（MiniMax 克隆/设计）的按钮文案。 */
  prepareLabel?: string;
  prepareHint?: string;
  needsSecret: boolean;
  secretLabel: string;
  secretPlaceholder: string;
  secretHelp: string;
  defaultConfig: Record<string, unknown>;
  models: TtsOptionItem[];
  voices: TtsOptionItem[];
  fields: TtsField[];
  outputFormat: 'mp3' | 'wav';
  maxCharsPerRequest: number;
  timeoutMs: number;
}

/** 已配置的 TTS 供应商（脱敏视图：只有 hasSecret，不含 secret）。 */
export interface TtsProvider {
  id: string;
  name: string;
  kind: string;
  kindLabel: string;
  kindShort: string;
  /** 分组：default / clone / design（由后端按 kind 推导）。 */
  group: string;
  groupLabel: string;
  /** 供应商能力：tts（合成）/ asr（语音识别）。 */
  capability?: 'tts' | 'asr';
  enabled: boolean;
  config: Record<string, unknown>;
  hasSecret: boolean;
  /** 模型 · 音色等一行摘要（后端拼好）。 */
  summary: string;
  outputFormat: string;
  createdAt: number;
  updatedAt: number;
}

/** 新增/编辑 TTS 供应商入参；编辑时 secret 缺省或空串 = 保留原值。 */
export interface TtsProviderInput {
  name?: string;
  kind?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  secret?: string;
}

/** TTS 供应商分组元数据（控制台按组拆成三个区块）。 */
export interface TtsGroup {
  id: string;
  label: string;
  order: number;
  desc: string;
}

/** GET /api/models/tts/kinds。 */
export interface TtsKindsPayload {
  kinds: TtsKind[];
  groups: TtsGroup[];
}

/** 克隆样本文件选择器根目录。 */
export interface TtsAudioRoot {
  id: string;
  label: string;
  path: string;
}

/** 克隆样本文件选择器条目（目录或音频文件）。 */
export interface TtsAudioEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  ext?: string;
  size?: number;
}

/** GET /api/models/tts/audio/list。 */
export interface TtsAudioList {
  path: string;
  parent: string | null;
  roots: TtsAudioRoot[];
  entries: TtsAudioEntry[];
  truncated: boolean;
}

/** GET /api/models/tts/providers。 */
export interface TtsProviderList {
  providers: TtsProvider[];
  defaultProvider: string;
}

/** POST /api/models/tts/providers/:id/prepare 的生成音色结果（MiniMax 克隆/设计）。 */
export interface TtsPrepareResult {
  ok: boolean;
  provider: TtsProvider;
  voiceId: string;
  demoAudioBase64?: string;
  demoMimeType?: string;
  demoBytes?: number;
}

/** POST /api/models/tts/providers/:id/test 的试听结果。 */
export interface TtsTestResult {
  ok: boolean;
  providerId: string;
  kind: string;
  model: string;
  voice: string;
  format: string;
  bytes: number;
  ms: number;
  /** 音频 base64（无 data: 前缀）；超过 4MB 时后端省略并置 tooLarge。 */
  audioBase64?: string;
  mimeType?: string;
  tooLarge?: boolean;
}

// ── 群日报卡片模板（ReportsPage；接口契约见 .work/ui-adaptation/contract.md §3）──

/** 模板预览的示例氛围：热闹 / 平静 / 深夜（只影响带插画的模板）。 */
/** 模板声明的氛围 id（由模板 meta.json 的 visuals 决定，后端不写死取值）。 */
export type ReportTemplateMood = string;

/** 模板声明的插画槽（精简视图；素材清单在后端，页面只需要氛围切换）。 */
export interface ReportTemplateVisuals {
  slots: string[];
  moods: Array<{ id: string; label: string }>;
  defaultMood: string;
}

/** 卡片模板（GET /api/reports/templates 的 items 项；内置 + 数据目录自定义）。 */
export interface ReportTemplate {
  name: string;
  label: string;
  description: string;
  builtin: boolean;
  /** 模板 meta.json 里的 visuals 声明；没有插画槽的模板为 null。 */
  visuals?: ReportTemplateVisuals | null;
}

/** GET /api/reports/templates。 */
export interface ReportTemplatesPayload {
  items: ReportTemplate[];
  /** <dataDir>/templates 的父目录（未装配数据目录时为空串）。 */
  dataDir: string;
}

/** GET /api/reports/templates/preview：用示例数据渲染出的自包含 HTML。 */
export interface ReportTemplatePreview {
  name: string;
  label: string;
  description: string;
  builtin: boolean;
  /** iframe 建议逻辑宽度（卡片最宽 1080 + body padding）。 */
  width: number;
  /** 模板声明的插画槽；没有插画槽的模板为 null。 */
  visuals?: ReportTemplateVisuals | null;
  mood: ReportTemplateMood;
  day: string;
  html: string;
}

/** 安装模板的一个文件；content 是 base64。 */
export interface ReportTemplateFile {
  path: string;
  content: string;
}

/** POST /api/reports/templates/install 入参。 */
export interface ReportTemplateInstallInput {
  name: string;
  label?: string;
  description?: string;
  files: ReportTemplateFile[];
  replace?: boolean;
}

/** POST /api/reports/templates/install 返回（label/description 为写完后回读的结果）。 */
export interface ReportTemplateInstallResult {
  ok: boolean;
  name: string;
  label: string;
  description: string;
  builtin: false;
  files: number;
  bytes: number;
}

/** GET /api/logs/jobs 返回项（持久化后台任务运行流水）。 */
export interface JobRunEntry {
  id: number;
  at: number;
  job: string;
  botId: string;
  peer: string;
  trigger: string;
  outcome: string;
  reason: string;
  durationMs: number;
  summary: Record<string, unknown>;
}

/** 结构化审计详情中的单条字段变更。 */
export interface AuditChangeItem {
  field: string;
  before: unknown;
  after: unknown;
}

/** 结构化审计 detail JSON 约定（兼容旧纯文本记录）。 */
export interface StructuredAuditDetail {
  target?: string;
  summary?: string;
  changes?: AuditChangeItem[];
  truncated?: boolean;
  totalChanges?: number;
}

/** 模型路由简写（provider + model）。 */
export interface ModelRouteRef {
  provider: string;
  model: string;
}

/** 记忆提炼生效配置摘要（GET /api/memories/maintenance 与 /api/memories/prompt 共用）。 */
export interface MemoryCollectConfigView {
  enabled: boolean;
  autoExtractEvery: number;
  recallChars: number;
  recallTopK: number;
  dedicatedRoute: ModelRouteRef | null;
  chatRoute: ModelRouteRef | null;
  effectiveRoute: ModelRouteRef | null;
  routeSource: 'dedicated' | 'chat-model' | 'session-fallback';
}

/** GET /api/memories/maintenance 返回体（睡眠整理 + 向量增强状态 + 提炼配置摘要）。 */
export interface MemoryMaintenanceStatus {
  botId: string;
  collectConfig?: MemoryCollectConfigView;
  sleepCleanup: {
    staleDays: number;
    maxImportance: number;
    activeEpisodes: number;
    archivedMemories: number;
    pending: {
      expiredEpisodes: number;
      expiredMemories: number;
      staleCandidates: number;
      total: number;
    };
    lastRun: JobRunEntry | null;
  };
  embedding: {
    enabled: boolean;
    configured: boolean;
    model: string;
    baseUrl: string;
    dimensions: number;
    spaceKey: string;
    activeMemories: number;
    embeddedCount: number;
    pendingCount: number;
    totalStoredVectors: number;
    lastRun: JobRunEntry | null;
  };
}

/** POST /api/memories/sleep-cleanup 返回体。 */
export interface SleepCleanupResult {
  ok: boolean;
  expiredEpisodes: number;
  expiredMemories: number;
  archivedStale: number;
  total: number;
  durationMs: number;
}

/** POST /api/memories/backfill 返回体。 */
export interface VectorBackfillResult {
  ok: boolean;
  embedded: number;
  pending?: number;
  model?: string;
  spaceKey?: string;
  dims?: number;
  skipped?: string;
  error?: string;
}

/** GET /api/memories/prompt 返回体（只读展示记忆提炼提示词与限制）。 */
export interface MemoryPromptInfo {
  botId: string;
  systemPrompt: string;
  userPromptTemplate: string;
  limits: {
    transcriptMaxChars: number;
    transcriptDbMessages: number;
    maxFacts: number;
    maxTokens: number;
    maxHardTokens: number;
    timeoutMs: number;
    defaultAutoEvery: number;
  };
  collectConfig: MemoryCollectConfigView;
}

/** GET /api/members/relation-prompt 返回体（只读展示群友关系增量评估提示词与规则）。 */
export interface MemberRelationPromptInfo {
  botId: string;
  enabled: boolean;
  allowManual: boolean;
  chatRoute: ModelRouteRef | null;
  effectiveRoute?: ModelRouteRef | null;
  rules: {
    levelMin: number;
    levelMax: number;
    cooldownDays: number;
    weekCap: number;
    maxChanges: number;
    minSpeakerMessages: number;
  };
  prompt: string;
}




export type ConversationKind = 'group' | 'c2c' | 'blocked';
export interface ConversationRow {
  permission?: { id:string; name:string; scope:string; admission:string; note:string };
  id: string; kind: 'group' | 'c2c'; label: string; enabled: boolean; issue: string | null;
  sources: string[]; lastAt: number | null; blockedAt?: number;
  profile: { id: string; name: string; level: number } | null;
  reply: string;
  access: {
    allowed: boolean | null; mode: string | null; modeSource: string; listSource: string;
    gateway: string; loaded: boolean | null; loadedMode: string | null; startedAt: number | null;
  };
}
export interface ConversationList {
  botId: string; revision: string; counts: Record<ConversationKind, number>; items: ConversationRow[]; total: number;
}
export interface PermissionDecision {
  status: 'allowed' | 'denied' | 'unavailable' | 'pending' | 'unknown'; code: string;
}
export interface PermissionRule extends PermissionDecision {
  name: string; source: string; reason: string; tier?: ToolTier;
  saved: PermissionDecision; loaded: PermissionDecision;
}
export interface ConversationDetail {
  botId: string; revision: string; row: ConversationRow; simulated: boolean;
  people: { id: string; label: string }[]; rules: PermissionRule[];
  info: null | {
    admin: 'open' | 'list' | 'empty'; toolMode: 'allow' | 'deny'; explicit: boolean;
    dataMode?: 'strict'|'shared'; recording: boolean; flow: boolean; workspace: string; perPeer: boolean | null;
    recentMinutes: number; recentScope: string; avatarScope: string | null;
    daily: { enabled: boolean; applies: boolean; delivery: string; time: string; relation: boolean } | null;
  };
}
export type PreviewInput = { bot: string; id?: string; peer?: string; member?: string; senderId?: string; tool?: string };

type PolicyDifference = 'expanded' | 'unknown' | 'narrowed';
interface MigrationRoute {
  kind: 'group' | 'c2c'; future: boolean; profileId: string; policyId: string; level: number; count: number;
}
export interface PermissionMigration {
  workers?: PolicyWorker[];
  botId: string; source: string; batch: string | null; createdAt?: number; backupAt: number | null;
  revision: number; schema: number; ruleVersion: number; mode: 'legacy'|'active'|'suspended';
  stage: 'legacy' | 'shadow' | 'stale' | 'invalid' | 'ready' | 'active' | 'suspended'; valid?: boolean; rollback?: boolean;
  issues: string[]; invalidProfiles: string[]; enabled: boolean; admin: 'list' | 'open' | 'empty' | 'unknown'; adminCount: number;
  peers: number; seedFields: string[];
  system: Record<'group' | 'c2c', { scoped?:boolean; mode: string; count: number; modeOverride: boolean; listOverride: boolean; gateway: string }>;
  data: { mode?:'shared'|'strict'; members: number; documents: number; sessions: number; publicMemories: number };
  profiles: Array<{
    profileId: string; policyId?: string; fallback: boolean; mode: string; allow: number; deny: number;
    external: number; paths: number; workspace: string; targets: number; minutes: number;
    daily: boolean; explicit: string[]; bindings: number;
  }>;
  report: null | {
    counts: Record<PolicyDifference | 'same', number>;
    examples: Record<PolicyDifference, Array<{ profileId?: string; policyId?: string; action: string; person: string; before: string; after: string }>>;
    routes: MigrationRoute[];
    runtime: { pending: number; unknown: number; unavailable: number };
    coverage: { group: number; c2c: number; future: number; templates: number };
    admissions: { allowed: number; denied: number };
  };
}

export type AllowRule = 'none'|'all'|string[];
export type PolicyChange = Record<string,unknown> & {type:string};
export type PolicyWorker = {id:string;local:boolean;status:string;build:string;at:number};
export interface PolicyTemplate {
  id:string; name:string; kind:'c2c'|'group'|'both'; compatible:boolean; actions:Record<string,AllowRule>;
  locked:string[]; values:Record<string, string|number|string[]|Record<string,boolean>>;
  counts:{group:number;c2c:number}; references:number;
}
export type CustomRole = {id:string;name:string;allow:string[];deny:string[]};
export type ImageLimit = {scope:'bot'|'group'|'member';limit:number;used:number;member?:string;label?:string};
export type ImageReview = {conversationRef:string;memberRef:string;submittedAt:number|null;operation:string;ordinal:number;day:string;status:'reserved'|'submitted'|'unknown';updatedAt:number};
export interface PolicyView {
  customRoles:CustomRole[];
  targets:Array<{id:string;label:string;note:string;kind:string}>;
  quota:{day:string;limits:ImageLimit[];pending:ImageReview[]};
  behaviorBindings:Array<{scope:string;profileId:string}>;policyFields:string[];
  workers?: PolicyWorker[];
  botId:string; revision:number; mode:'legacy'|'active'|'suspended';
  admission:Record<string,string>; defaultId:string; deny:string[]; templates:PolicyTemplate[];
  bindings:Array<{scope:string;policyId:string}>; admin:{enabled:boolean;count:number};
  actions:Record<string,string>; roleLabels:Record<string,string>; roles:Record<string,string[]>;
  sharedActions:string[]; groupOnly:string[]; presets:Record<string,string>;
  conversation?:{id:string;kind:'group'|'c2c';name?:string;status?:string;pauseDaily?:boolean;policyId:string;
    actions?:Record<string,AllowRule>;behavior?:Record<string,string|boolean|number>; exact:boolean;
    assignments:Array<{member:string;label:string;scope:string;expires:number;roles:string[];blocked:boolean;deny:string[]}>};
}
interface PolicyEffects {
  profileId:string;template:string;admission:string;reply:string;recording:boolean;flow:boolean;
  daily:boolean;time:string;delivery:string;relation:boolean;images:string;memory:boolean;kb:boolean;members:boolean;
}
export interface ChangePreview {
  summary?: {type:'role';before:CustomRole|null;after:CustomRole|null;holders:number}
    | {type:'batch';ids:string[];status?:string;pauseDaily?:boolean;policyId?:string|null}
    | {type:'quota';scope:ImageLimit['scope'];target:string;before:number|null;after:number|null}
    | (ImageReview & {type:'settle';result:'charged'|'released'});
  rules:Array<{action:string;before:AllowRule;after:AllowRule;locked:boolean}>;
  botId:string;revision:number;preview:string;confirmations:string[];
  diff:{group:number;c2c:number;future:string[];direct:number;inherited:number;overridden:number};
  differences:Array<{person:string;action:string;before:{allowed:boolean};after:{allowed:boolean}}>;
  examples:Array<{id:string|null;future:boolean;kind:string;system:boolean;before:PolicyEffects;after:PolicyEffects}>;
}

export type DataKind = 'knowledge'|'memory';
export type DataMode = 'private'|'pending'|'selected'|'public';
export interface DataChoice {
  kind:DataKind; id:number; version:string; mode:DataMode; targets:string[];
}
export interface DataResource extends DataChoice {
  title:string; owner:string|null; archived:boolean;
}
export interface DataScope {
  botId:string; revision:number; mode:'shared'|'strict'; requirePeerCwd:boolean; perPeer:boolean;
  sessions:number; unverified:number; messages:number; episodes:number; reports:number; unknown:number;
  legacyMembers:number; members:number; pendingKnowledge:number; pendingMemory:number;
  targets:Array<{id:string;label:string;kind:string}>; items:DataResource[];more:boolean;
  conversation:null|{id:string;epoch:number|null;messages:number;flow:number;episodes:number;reports:number;
    recording:boolean;extraction:number;retainDays:number;flowDays:number;scope:string;archiveDays:number;
    directory:'unknown'|'peer'|'shared'|'other';knowledge?:number;members?:number};
}
export interface DataReview {
  botId:string;revision:number;preview:string;confirmations:string[];
  operations:Array<{old:DataResource;mode:DataMode;targets:string[]}>;
}

export type BotChannel = 'group' | 'c2c';
export type BotAccessRule = { mode: 'inherit' | 'disabled' | 'allowlist'; allow: string[] };
export type BotAccessRules = Record<BotChannel, BotAccessRule>;
export type BotAccessEntry = { botId:string; blocked:boolean; invalid:boolean } & Record<BotChannel, {
  rule:BotAccessRule; suggested:string[]; effective:string; count:number; ceiling:string; pending:number; restart:boolean;
}>;
export interface BotAccessView {
  revision:string; entries:BotAccessEntry[]; canSplit:boolean; unresolved:Record<BotChannel,string[]>;
}
