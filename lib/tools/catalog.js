/**
 * tools/catalog —— 插件工具与「能力开关」的唯一真相（capability manifest）。
 *
 * 背景（v2 DESIGN §0.3）：工具可见性只走两条官方通道——宿主全局工具用
 * `agentCtx.tools.restrict({allow})` 收窄；本插件自带工具在 agent scope 注册。
 * 「能力开关」同时影响两边：
 *   - 全局工具：host/tools.js 的 CAPABILITY_TOOLS（本文件是唯一来源，host 改为 import）；
 *   - 插件工具：lib/tools/index.js 的 createToolFactory 按同样开关决定注册哪些工具。
 *
 * 本文件纯声明 + 纯函数（只 import 同样纯声明的 aliases.js），便于 host/ 与 tools/ 共用、便于单测。
 */
import { imageReady } from '../core/imagegen.js';
import { TOOL_ALIASES } from './aliases.js';

/**
 * 业务直驱能力：唯一真值来自配置档对应业务分节的 `*.enabled`，不再由 `tools.capabilities` 重复存储。
 * key = 能力 id，section = 配置档分节，label = 中文名，defaultEnabled = 默认值（与 core/config/schema.js 对齐）。
 */
export const FEATURE_CAPABILITIES = Object.freeze({
  voice: Object.freeze({ section: 'voice', label: '语音（TTS）', defaultEnabled: false }),
  stickers: Object.freeze({ section: 'stickers', label: '表情包', defaultEnabled: true }),
  memory: Object.freeze({ section: 'memory', label: '长期记忆', defaultEnabled: true }),
  messages: Object.freeze({ section: 'messages', label: '消息记录', defaultEnabled: true }),
  kb: Object.freeze({ section: 'kb', label: '知识库', defaultEnabled: true }),
  members: Object.freeze({ section: 'members', label: '群友库', defaultEnabled: true }),
});

/** 由 `tools.capabilities` 控制的纯宿主/外部能力 key（不含业务直驱能力）。 */
export const HOST_CAPABILITY_KEYS = Object.freeze([
  'workspace_read', 'workspace_write', 'shell', 'jobs', 'web', 'vision', 'skills', 'imagegen', 'image_edit',
]);

/** 宿主/外部能力的展示元信息（供控制台可视化开关与说明使用）。 */
export const HOST_CAPABILITY_META = Object.freeze({
  workspace_read: Object.freeze({ label: '工作区只读', desc: '读取和搜索工作区内的文件（read / glob / grep）', risk: 'low' }),
  workspace_write: Object.freeze({ label: '工作区写入', desc: '新建和修改工作区内的文件（write / edit；apply_patch 冷备）', risk: 'medium' }),
  web: Object.freeze({ label: '联网检索', desc: '搜索互联网与抓取网页（web_search / web_fetch）', risk: 'low' }),
  vision: Object.freeze({ label: 'Buddy 原生 · 识图', desc: '阅读图片或应发言人请求描述其本人头像（qqbot_describe_image / qqbot_view_avatar / read_image）', risk: 'low' }),
  imagegen: Object.freeze({ label: 'Buddy 原生 · 生图', desc: '原生文生图与绘图灵感（在「模型 → 图像生成」总开关下生效）', risk: 'medium' }),
  image_edit: Object.freeze({ label: 'Buddy 原生 · 改图', desc: '基于原图、参考图或头像进行编辑与重绘（qqbot_edit_image）', risk: 'low' }),
  jobs: Object.freeze({ label: '后台任务', desc: '查看后台任务与输出（job_list / job_output；job_kill 冷备）', risk: 'low' }),
  skills: Object.freeze({ label: '技能加载', desc: '按需加载宿主技能目录（skill）', risk: 'low' }),
  shell: Object.freeze({ label: '命令执行', desc: '在工作区执行终端命令（bash / pwsh），高危慎开', risk: 'high' }),
});

// 这些宿主工具可能操作其他会话、执行主机、文档或持久化任务。
// 旧配置的黑名单无法预知这些名称，必须在白名单模式下逐项授权。
// DSH 的这三个操作面向宿主全局，现有工具不能限定到当前机器人的任务。
const GLOBAL_SCHEDULE_TOOLS = new Set(['schedule_list', 'schedule_view', 'schedule_edit']);
const EXPLICIT_HOST_TOOLS = new Set([
  'list_host', 'change_host', 'session_send_message',
  'document_render', 'document_convert', 'document_recalculate',
  'schedule_create', ...GLOBAL_SCHEDULE_TOOLS,
]);

/**
 * 宿主 Web/IDE 专属工具（QQ 聊天通道无对应 UI 交互面，或由配置档托管）：
 *  - 工具发现层默认隐藏，不污染 QQ 工具主表；
 *  - 执行层仍受默认拒绝与执行守卫拦截。
 */
export const HOST_ONLY_TOOLS = Object.freeze(new Set([
  ...EXPLICIT_HOST_TOOLS,
  'canvas_state',
  'view_canvas',
  'working_directory',
  'ask_user',
  'present',
  'enter_plan_mode',
  'exit_plan_mode',
]));

const HOST_ONLY_TOOL_PREFIXES = Object.freeze([
  'canvas_',
  'present_',
  'action_card',
  'plan_',
  'todo_',
  'terminal_',
  'worktree_',
  'team_',
  'ralph_',
  'goal_',
  'cordis_',
]);

/** 判断某工具是否属于 DSH Web/IDE 专属工具（QQ 聊天无需接触）。 */
export function isHostOnlyTool(name) {
  const target = typeof name === 'string' ? name.trim() : '';
  if (target === '') return false;
  if (HOST_ONLY_TOOLS.has(target)) return true;
  return HOST_ONLY_TOOL_PREFIXES.some((prefix) => target.startsWith(prefix));
}

/**
 * 能力 → 工具名映射。
 * 宿主/外部能力由 `tools.capabilities.*` 控制；
 * 业务直驱能力（memory/messages/kb/members/stickers/voice）由对应业务分节的 `*.enabled` 直接驱动。
 */
export const CAPABILITY_TOOLS = {
  // 工作区读写分离：默认均为关闭，群聊可单独开只读而不暴露写文件
  workspace_read: ['read', 'glob', 'grep'],
  workspace_write: ['write', 'edit', 'apply_patch'],
  shell: ['bash', 'pwsh'],
  // 后台任务：默认开启（档位 passive，job_kill 为 cold；且受宿主 jobs 服务存在性约束）
  jobs: ['job_list', 'job_output', 'job_kill'],
  web: ['web_search', 'web_fetch'],
  memory: ['memory_save', 'memory_update', 'memory_search', 'memory_read', 'memory_list'],
  // 消息流水检索：由 messages.enabled 直接驱动
  messages: ['chat_history_search', 'chat_history_recent'],
  // 知识库与群友库：由 kb.enabled / members.enabled 直接驱动
  kb: ['knowledge_search', 'knowledge_read', 'knowledge_save'],
  members: ['member_lookup', 'member_note', 'group_info'],
  // 表情包：仅包含表情包工具（qqbot_send_file 已解绑为基础 QQ 发送工具，关表情包不影响发图/发文件）
  stickers: ['qqbot_send_sticker', 'qqbot_sticker_save'],
  vision: ['qqbot_describe_image', 'qqbot_view_avatar', 'qqbot_get_avatar', 'read_image'],
  // 语音（TTS）没有宿主全局工具：由 voice.enabled 控制插件工具 qqbot_speak
  voice: [],
  skills: ['skill'],
  // Buddy 原生生图与改图（外部第三方生图插件由宿主全局发现动态归入外部工具，不再硬编码）
  imagegen: ['qqbot_generate_image', 'qqbot_find_inspiration'],
  image_edit: ['qqbot_edit_image'],
};

/**
 * 能力边界文案（v1 的 capability.boundary 机制在 v2 重写时漏了）。
 * buildToolGuide 会把「当前可见能力」的边界渲染进工具指引——打开能力即出现，
 * 关掉就不出现。新增能力时在这里补一句，模型才知道"这个能力该怎么用、结果怎么交付"。
 */
export const CAPABILITY_BOUNDARIES = {
  workspace_read: '能只读查阅和搜索允许范围内的工作区文件（read / glob / grep），不能修改文件。',
  workspace_write: '能在允许的工作区范围内新建和修改文件（write / edit），工作区之外不碰。',
  shell: '能在工作区里执行命令（慎用，可能影响环境）。',
  jobs: '能查询和读取后台任务状态与输出（job_list / job_output；终止任务需点名开启 job_kill）。',
  web: '能联网搜索和抓取网页；需要最新信息时用 web_search / web_fetch。',
  memory: '能读写长期记忆（memory_save 记新事实、memory_update 改旧记忆、memory_search 查记忆）；状态变化时改旧记忆，不要叠加新状态。',
  kb: '能检索和写入知识库（knowledge_search / knowledge_read / knowledge_save）。',
  members: '能查询当前群信息以及群友画像（group_info / member_lookup / member_note）。',
  stickers: '能收藏和发送表情包（qqbot_sticker_save / qqbot_send_sticker）。',
  vision: '只能描述实际读取到的图片，缺图时请用户直接发图。',
  voice: '能朗读文字：用户想「听」时用 qqbot_speak 合成语音发送；只适合短句，长文会按配置上限截断。',
  skills: '能加载技能（skill 工具）；遇到特定任务先看有没有对应技能。',
  imagegen: '可以准备原生生图请求（qqbot_generate_image / qqbot_send_image_card）；用户确认后由机器人自动发图。',
  image_edit: '可以准备原生改图请求（qqbot_edit_image / qqbot_send_image_card）；用户确认后由机器人自动发图。',
};

/**
 * 工具「用法卡」（2026-11-14 渐进披露）：
 * 按需装载的工具默认不在请求里声明（零 schema 成本），模型只能从索引知道它存在。
 * 装载成功时把这张卡随工具结果返回，模型下一步就能一次调对，不用靠猜参数。
 *
 * 约束：签名必须与真实 parameters 一致（test/tools-catalog.test.js 断言 key 集合），
 * 文案只写「怎么调、注意什么」，不重复 capability 边界里已有的能力描述。
 */
export const TOOL_USAGE = Object.freeze({
  // Buddy 原生生图 / 改图
  qqbot_generate_image: { sig: 'prompts', hint: '准备单张或批量生图，等待本人确认后自动发送' },
  qqbot_send_image_card: { sig: 'action, prompts?, references?, replace?, add?', hint: '创建或更新本人绘图确认卡片，支持替换或追加参考图并保留未改动素材' },
  qqbot_edit_image: { sig: 'prompt, references?', hint: '用本条、引用或本人近期图片准备改图，确认后自动发送' },
  qqbot_find_inspiration: { sig: 'query?', hint: '从本地模板查找绘图灵感，不会生成图片' },
  // 语音
  qqbot_speak: { sig: 'text', hint: '合成语音发送；只适合一两句短句' },
  qqbot_send_voice: { sig: 'text', hint: 'qqbot_speak 的兼容别名' },
  // 卡片 / 看图
  qqbot_send_card: { sig: 'title, description, url', hint: '发送图文卡片' },
  qqbot_describe_image: { sig: 'image', hint: '按本轮图片或改图编号识图' },
  qqbot_view_avatar: { sig: 'target?', hint: '查看本轮发言人本人（或开启同群权限后同群已发言成员）的 QQ 头像并描述' },
  qqbot_get_avatar: { sig: '', hint: '获取本轮群聊发言人请求使用的本人头像，作为本轮原生改图素材' },
  read_image: { sig: 'file_path', hint: '读工作区里的图片文件' },
  // 文件读写
  read: { sig: 'file_path, offset?, limit?', hint: '读文本文件（带行号）' },
  write: { sig: 'file_path, content', hint: '整份覆盖写' },
  edit: { sig: 'file_path, old_string, new_string', hint: '精确替换片段' },
  apply_patch: { sig: 'input', hint: '打补丁（patch 文本）' },
  glob: { sig: 'pattern, path?', hint: '按路径模式找文件' },
  grep: { sig: 'pattern, path?, include?', hint: '搜文件内容' },
  // 命令 / 后台任务
  bash: { sig: 'description, command', hint: '在工作区执行命令' },
  pwsh: { sig: 'description, command', hint: '在 PowerShell 执行命令' },
  job_list: { sig: '', hint: '列出后台任务' },
  job_output: { sig: 'job_id, wait?', hint: '读后台任务输出' },
  job_kill: { sig: 'job_id', hint: '停掉后台任务' },
  // 画布
  view_canvas: { sig: '', hint: '查看画布上选中的内容' },
  canvas_state: { sig: '', hint: '查看画布上有什么、当前选中什么' },
  // 长期记忆
  memory_update: { sig: 'id, content?, kind?, tags?', hint: '改已有记忆（状态变化用这个，别新增）' },
  // 知识库写入
  knowledge_save: { sig: 'title, content', hint: '把内容写进知识库' },
  // 群信息
  group_info: { sig: 'refresh?', hint: '查看当前群聊的名称、简介、人数、群主与已记录群友数' },
});

/** 某个工具的用法卡（无登记返回空字符串）。 */
export function toolUsageOf(name) {
  const item = TOOL_USAGE[typeof name === 'string' ? name : ''];
  if (!item) return '';
  return (item.sig ? name + '(' + item.sig + ')' : name + '()') + ' — ' + item.hint;
}

/** 未显式配置时的能力默认值（默认拒绝：高危与磁盘访问不自动放开）。 */
export const DEFAULT_CAPABILITIES = {
  // 工作区文件读写默认全关：开放群聊零磁盘暴露，需要时按配置档单独开只读或写入
  workspace_read: false,
  workspace_write: false,
  web: true,
  jobs: true,
  memory: true,
  messages: true,
  kb: true,
  members: true,
  stickers: true,
  vision: true,
  // 语音合成默认关闭：会产生费用/文件落盘，按需在「模型与语音 → 语音（TTS）」开启
  voice: false,
  skills: false,
  imagegen: false,
  image_edit: false,
  shell: false,
};

/**
 * 工具三档模型：
 *   active  —— 日常对话随时可能用，常驻声明（付 schema 成本）；
 *   passive —— 用户点名/明确任务才用，默认不声明，进【按需能力】索引，由触发词或 qqbot_enable 点亮；
 *   cold    —— 冷备档：默认不声明、不进【按需能力】索引、不随触发词组唤醒，
 *              仅支持 qqbot_enable 显式点名工具名（或在控制台手动升档）后本会话可用。
 *
 * 唯一真相在这里。新增工具必须登记：
 *   - 插件工具由 test/tools-catalog.test.js 强制断言「每个 PLUGIN_TOOL_NAMES 都有档位」；
 *   - 宿主工具（含未来官方新增的）未登记时按 DEFAULT_TOOL_TIER 处理，控制台会标「未分类」。
 */
export const DEFAULT_TOOL_TIER = 'active';
export const VALID_TOOL_TIERS = Object.freeze(['active', 'passive', 'cold']);

/** 工具名（含兼容别名）→ 档位。 */
export const TOOL_TIERS = Object.freeze({
  // ── 常驻（active）：回复链路里随时会用到 ──────────────────
  qqbot_send_file: 'active',
  qqbot_send_image_card: 'active',
  qqbot_quote_reply: 'active',
  qqbot_send_sticker: 'active',
  qqbot_sticker_save: 'active',
  memory_save: 'active',
  memory_update: 'active',
  memory_search: 'active',
  memory_read: 'active',
  memory_list: 'active',
  member_lookup: 'active',
  member_note: 'active',
  group_info: 'active',
  knowledge_search: 'active',
  knowledge_read: 'active',
  chat_history_search: 'active',
  chat_history_recent: 'active',
  skill: 'active',
  web_search: 'active',
  web_fetch: 'active',
  qqbot_enable: 'active',
  // ── 按需（passive）：默认不声明，进索引，触发词/按组点亮 ──
  qqbot_send_card: 'passive',
  qqbot_describe_image: 'passive',
  qqbot_view_avatar: 'passive',
  qqbot_get_avatar: 'passive',
  qqbot_speak: 'passive',
  knowledge_save: 'passive',
  qqbot_generate_image: 'passive',
  qqbot_edit_image: 'passive',
  qqbot_find_inspiration: 'passive',
  read: 'passive',
  write: 'passive',
  edit: 'passive',
  glob: 'passive',
  grep: 'passive',
  read_image: 'passive',
  bash: 'passive',
  pwsh: 'passive',
  job_list: 'passive',
  job_output: 'passive',
  // ── 冷备（cold）：不进索引、不随触发词组唤醒，仅支持显式点名或升档 ──
  apply_patch: 'cold',
  job_kill: 'cold',
  view_canvas: 'cold',
  canvas_state: 'cold',
  working_directory: 'cold',
  // 兼容别名（lib/tools/aliases.js）与正名同档
  qqbot_send_voice: 'passive',
  qqbot_send_image: 'active',
  qqbot_send_emote: 'active',
  qqbot_save_emote: 'active',
});

/** 旧分组名 → 新分组列表（兼容历史提示词或 qqbot_enable('workspace')）。 */
export const LEGACY_GROUP_ALIASES = Object.freeze({
  workspace: Object.freeze(['workspace_read', 'workspace_write']),
});

/**
 * 被动工具的激活分组：一个组 = 一组按需工具 + 一组精准触发词 + 一条给模型看的说明。
 * 触发词用「包含匹配」（中文按子串），避免裸高频闲聊词（如「进度」「文件」「代码」「命令」）；
 * cold 冷备工具（apply_patch / job_kill 等）不随组触发唤醒。
 */
export const ACTIVATION_GROUPS = Object.freeze({
  imagegen: {
    label: '生图',
    capability: 'imagegen',
    tools: ['qqbot_generate_image'],
    triggers: ['画一', '画个', '画张', '画幅', '画图', '生图', '生成图', '生成一', '一张图', '来一张', '来张图', '出张图', '作图', '配图'],
  },
  inspiration: {
    label: '绘图灵感', capability: 'imagegen', tools: ['qqbot_find_inspiration'],
    triggers: ['绘图灵感', '生图灵感', '绘画灵感', '画风推荐', '绘图提示词'],
  },
  image_edit: {
    label: '改图',
    capability: 'image_edit',
    tools: ['qqbot_edit_image'],
    triggers: ['参考图', '根据这张', '用这张', '改图', '修图', 'p图', 'P图', '重绘', '把这张图改', '帮我改图',
      '改成你', '换成你', '变成你', '画成你', '你的形象', '你的样子', '用我的头像', '拿我的头像'],
  },
  voice: {
    label: '语音',
    capability: 'voice',
    tools: ['qqbot_speak', 'qqbot_send_voice'],
    triggers: ['发语音', '语音回复', '朗读', '念一下', '念给', '唱一', '唱首', '唱个', '听你说', '用声音'],
  },
  card: {
    label: '图文卡片',
    capability: null,
    tools: ['qqbot_send_card'],
    triggers: ['发卡片', '图文卡片', '链接卡片', '发个卡片'],
  },
  avatar: {
    label: '查看本人头像',
    capability: 'vision',
    tools: ['qqbot_view_avatar', 'qqbot_get_avatar'],
    triggers: ['头像', 'my avatar', 'my profile picture'],
  },
  vision: {
    label: '看图',
    capability: 'vision',
    tools: ['qqbot_describe_image', 'read_image'],
    triggers: ['这张图', '图里', '图中', '看看图', '识别图', '截图里', '图片内容', '图上是'],
  },
  workspace_read: {
    label: '工作区只读',
    capability: 'workspace_read',
    tools: ['read', 'glob', 'grep'],
    triggers: ['读文件', '看文件', '查文件', '找文件', '搜文件', '搜代码', '看代码', '读代码', '看日志', '查日志', '列目录', '看目录', '工作区文件'],
  },
  workspace_write: {
    label: '工作区写入',
    capability: 'workspace_write',
    tools: ['write', 'edit'],
    triggers: ['写文件', '改文件', '改代码', '修改文件', '修改代码', '新建文件', '创建文件', '保存文件', '写入文件', '编辑文件'],
  },
  shell: {
    label: '命令执行',
    capability: 'shell',
    tools: ['bash', 'pwsh'],
    triggers: ['执行命令', '跑命令', '运行命令', '开终端', '终端里', '跑脚本', '执行脚本', '查看环境变量'],
  },
  jobs: {
    label: '后台任务',
    capability: 'jobs',
    tools: ['job_list', 'job_output'],
    triggers: ['后台任务', '后台进程', '跑完了吗', '跑完没', '任务输出'],
  },
  knowledge_write: {
    label: '知识库写入',
    capability: 'kb',
    tools: ['knowledge_save'],
    triggers: ['存进知识库', '记到知识库', '加到知识库', '收录进'],
  },
});

/** 工具名（含别名）→ 激活分组 id。 */
const TOOL_GROUP = new Map();
for (const [groupId, group] of Object.entries(ACTIVATION_GROUPS)) {
  for (const name of group.tools || []) TOOL_GROUP.set(name, groupId);
}

/** 某个工具所属的激活分组（别名按正名归属；无分组返回 undefined）。 */
export function groupOfTool(name) {
  if (typeof name !== 'string' || name === '') return undefined;
  if (TOOL_GROUP.has(name)) return TOOL_GROUP.get(name);
  const target = TOOL_ALIASES[name];
  return typeof target === 'string' ? TOOL_GROUP.get(target) : undefined;
}

/** 某个分组下的全部工具名（含别名）。 */
export function toolsOfGroup(groupId) {
  const names = new Set();
  const group = ACTIVATION_GROUPS[groupId];
  if (!group) return [];
  for (const name of group.tools) {
    names.add(name);
    for (const [alias, target] of Object.entries(TOOL_ALIASES)) {
      if (target === name) names.add(alias);
    }
  }
  return [...names];
}

/**
 * 工具档位（可被 Profile 覆盖）：settings.tools.tiers 里可以写工具名、分组 id 或能力 key。
 * 支持三档：'active'（常驻）| 'passive'（按需）| 'cold'（冷备）。
 * 兼容旧配置：tools.tiers.workspace 作为 workspace_read / workspace_write 的回退覆盖。
 * @param {string} name
 * @param {object} [settings]
 * @returns {'active'|'passive'|'cold'}
 */
export function tierOf(name, settings) {
  if (typeof name !== 'string' || name === '') return DEFAULT_TOOL_TIER;
  const tools = settings && settings.tools && typeof settings.tools === 'object' ? settings.tools : {};
  const overrides = tools.tiers && typeof tools.tiers === 'object' ? tools.tiers : {};
  const read = (key) => {
    const val = typeof overrides[key] === 'string' ? String(overrides[key]).trim().toLowerCase() : '';
    return val === 'active' || val === 'passive' || val === 'cold' ? val : '';
  };
  const direct = read(name);
  if (direct !== '') return direct;
  const group = groupOfTool(name);
  if (group !== undefined) {
    const byGroup = read(group);
    if (byGroup !== '') return byGroup;
  }
  // 也允许按「能力」覆盖（workspace_read/workspace_write/shell/web/…），并兼容旧键 workspace / imagegen
  const capability = capabilityOfTool(name);
  if (typeof capability === 'string' && capability !== '') {
    const byCapability = read(capability);
    if (byCapability !== '') return byCapability;
    if (capability === 'workspace_read' || capability === 'workspace_write') {
      const byLegacyWorkspace = read('workspace');
      if (byLegacyWorkspace !== '') return byLegacyWorkspace;
    }
    if (capability === 'image_edit') {
      const byLegacyImagegen = read('imagegen');
      if (byLegacyImagegen !== '') return byLegacyImagegen;
    }
  }
  const base = TOOL_TIERS[name] ?? (TOOL_ALIASES[name] ? TOOL_TIERS[TOOL_ALIASES[name]] : undefined);
  return base === 'cold' ? 'cold' : (base === 'passive' ? 'passive' : (base === 'active' ? 'active' : DEFAULT_TOOL_TIER));
}

/** 工具是否在登记表里（控制台「未分类」标记用）。 */
export function isClassifiedTier(name) {
  if (typeof name !== 'string' || name === '') return false;
  return Object.prototype.hasOwnProperty.call(TOOL_TIERS, name)
    || (TOOL_ALIASES[name] !== undefined && Object.prototype.hasOwnProperty.call(TOOL_TIERS, TOOL_ALIASES[name]));
}

/** 该设置下「常驻」的工具名（用于提示词过滤/控制台展示）。 */
export function activeTierTools(settings) {
  const out = [];
  for (const name of new Set([...Object.keys(TOOL_TIERS), ...PLUGIN_TOOL_NAMES])) {
    if (tierOf(name, settings) === 'active') out.push(name);
  }
  return out.sort();
}

/**
 * 本插件在 agent scope 注册的工具 → 所依赖的能力。
 * capability=null 表示「QQ 基础动作，不绑业务/能力开关」（仍受 allow/deny 约束）。
 */
export const PLUGIN_TOOL_CAPABILITIES = Object.freeze({
  // 基础发图/发文件（及其兼容别名）：与表情包解绑，关表情包不影响发送图片/文件/生图交付
  qqbot_send_file: null,
  qqbot_send_image: null,
  qqbot_sticker_save: 'stickers',
  qqbot_send_sticker: 'stickers',
  qqbot_describe_image: 'vision',
  qqbot_view_avatar: 'vision',
  qqbot_get_avatar: 'vision',
  qqbot_generate_image: 'imagegen',
  qqbot_send_image_card: null,
  qqbot_edit_image: 'image_edit',
  qqbot_find_inspiration: 'imagegen',
  qqbot_speak: 'voice',
  // 兼容别名（lib/tools/aliases.js）：能力归属与正名一致，策略对别名同样生效。
  qqbot_send_voice: 'voice',
  qqbot_send_emote: 'stickers',
  qqbot_save_emote: 'stickers',
  qqbot_send_card: null,
  qqbot_quote_reply: null,
  // 元工具：点亮被动能力。本身必须常驻，否则"要开锁先得有钥匙"。
  qqbot_enable: null,
  // 数据类工具：全部由各自业务分节的 *.enabled 单源驱动
  memory_save: 'memory',
  memory_update: 'memory',
  memory_search: 'memory',
  memory_read: 'memory',
  memory_list: 'memory',
  knowledge_search: 'kb',
  knowledge_read: 'kb',
  knowledge_save: 'kb',
  member_lookup: 'members',
  member_note: 'members',
  group_info: 'members',
  // 消息流水检索：由 messages.enabled 单源驱动
  chat_history_search: 'messages',
  chat_history_recent: 'messages',
});

/** 插件工具清单（控制台展示 / 测试断言用）。 */
export const PLUGIN_TOOL_NAMES = Object.freeze(Object.keys(PLUGIN_TOOL_CAPABILITIES));

/** Buddy 原生生图相关工具清单（控制台「Buddy 原生 · 生图」分组与原生开关联动共用）。 */
export const NATIVE_IMAGEGEN_TOOL_NAMES = Object.freeze([
  'qqbot_send_image_card',
  'qqbot_generate_image',
  'qqbot_edit_image',
  'qqbot_find_inspiration',
  'qqbot_get_avatar',
]);

/**
 * 派生全部能力的生效开关（单源真值）：
 *  - 业务直驱能力（voice/stickers/memory/messages/kb/members）唯一真值来自 `settings.<section>.enabled`；
 *    `tools.capabilities` 里的同名旧键一律忽略（由 v14 迁移清理），彻底消除双开关不同步；
 *  - 宿主/外部能力（workspace/shell/jobs/web/vision/skills/imagegen）来自 `settings.tools.capabilities`。
 * @param {object} settings v2 生效设置
 * @returns {Record<string, boolean>}
 */
export function resolveCapabilities(settings) {
  const cfg = settings && typeof settings === 'object' ? settings : {};
  const tools = cfg.tools && typeof cfg.tools === 'object' ? cfg.tools : {};
  const source = tools.capabilities && typeof tools.capabilities === 'object' ? tools.capabilities : {};
  const out = { ...DEFAULT_CAPABILITIES };
  // 兼容旧配置：显式写过 workspace 布尔值时，作为 workspace_read / workspace_write 的回退默认值
  if (typeof source.workspace === 'boolean') {
    out.workspace_read = source.workspace;
    out.workspace_write = source.workspace;
  }
  // 兼容旧配置：显式写过 imagegen 布尔值时，作为 image_edit 的回退默认值
  if (typeof source.imagegen === 'boolean') {
    out.imagegen = source.imagegen;
    out.image_edit = source.imagegen;
  }
  for (const [key, value] of Object.entries(source)) {
    if (Object.prototype.hasOwnProperty.call(FEATURE_CAPABILITIES, key)) continue;
    if (key === 'workspace') continue;
    if (typeof value === 'boolean') out[key] = value;
  }
  for (const [cap, meta] of Object.entries(FEATURE_CAPABILITIES)) {
    const section = cfg[meta.section];
    if (section && typeof section === 'object' && typeof section.enabled === 'boolean') {
      out[cap] = section.enabled;
    } else {
      out[cap] = meta.defaultEnabled;
    }
  }
  return out;
}

/** 宿主工具名 -> 能力（CAPABILITY_TOOLS 反向索引）。 */
const HOST_TOOL_CAPABILITY = new Map();
for (const [capability, names] of Object.entries(CAPABILITY_TOOLS)) {
  for (const name of names) HOST_TOOL_CAPABILITY.set(name, capability);
}

/** 某个工具所属能力（插件工具优先查插件表；未知工具返回 undefined）。 */
export function capabilityOfTool(name) {
  if (Object.prototype.hasOwnProperty.call(PLUGIN_TOOL_CAPABILITIES, name)) return PLUGIN_TOOL_CAPABILITIES[name];
  return HOST_TOOL_CAPABILITY.get(name);
}

/**
 * 工具策略的结构化唯一判定（执行层 / `/tools` / 控制台 / 前端共用同一口径）。
 *
 * 三层短路语义：
 *  1. deny 列表永远最高优先（任何模式，含别名归一）→ `denied`；
 *  2. 业务直驱功能 `*.enabled === false` → 硬短路 `feature_disabled`，白名单不可越权复活已关闭的业务功能；
 *     高危宿主能力 `shell`（bash / pwsh）未显式开启时同样硬短路 `capability_disabled`，白名单不可越权放行；
 *  3. mode=allow 且 allow 非空 → 仅放行 allow 列表内的工具（低风险宿主能力可被显式白名单覆盖）；
 *  4. 基础 QQ 工具（capability === null）默认放行；
 *  5. 未登记的第三方/MCP 工具及未归属宿主全局工具（capability === undefined，如 canvas_state / view_canvas / working_directory）：
 *     - mode=allow（allow 为空）→ 默认拒绝（`unclassified_default_deny`），需显式加白；
 *     - mode=deny → 除需显式授权的宿主工具外放行；
 *  6. 已登记宿主/外部能力工具 → 受 `tools.capabilities.*` 开关约束。
 *
 * @param {{settings?: object, name: string}} args
 * @returns {{
 *   allowed: boolean,
 *   code: 'allowed'|'denied'|'feature_disabled'|'capability_disabled'|'not_in_allowlist'|'unclassified_default_deny',
 *   feature: string|null,
 *   capability: string|null,
 *   reason: string,
 * }}
 */
export function toolPolicyDecision({ settings, name } = {}) {
  const toolName = typeof name === 'string' ? name.trim() : '';
  if (toolName === '') {
    return { allowed: false, code: 'denied', feature: null, featureDisabled: false, capability: null, reason: '无效工具名' };
  }
  const cfg = settings && typeof settings === 'object' ? settings : {};
  const tools = cfg.tools && typeof cfg.tools === 'object' ? cfg.tools : {};
  const deny = Array.isArray(tools.deny) ? tools.deny : [];
  const relatedNames = relatedToolNames(toolName);
  const capability = capabilityOfTool(toolName);
  const featureMeta = typeof capability === 'string' && Object.prototype.hasOwnProperty.call(FEATURE_CAPABILITIES, capability)
    ? FEATURE_CAPABILITIES[capability]
    : null;
  const feature = featureMeta ? capability : null;
  const capOut = capability ?? null;
  const caps = resolveCapabilities(cfg);
  // 业务总闸关闭状态独立于 deny 优先级计算：即使同时在黑名单里，控制台也必须锁定放行框、排除批量放行。
  const featureDisabled = Boolean(featureMeta && caps[capability] !== true);

  if (relatedNames.some((item) => deny.includes(item))) {
    return { allowed: false, code: 'denied', feature, featureDisabled, capability: capOut, reason: '被黑名单屏蔽' };
  }

  // 一张确认卡片可以是文生图或改图。执行时按实际草稿再校验对应能力。
  if (toolName === 'qqbot_send_image_card') {
    if (cfg.imagegen?.source !== 'native') {
      return { allowed: false, code: 'capability_disabled', capability: 'imagegen', feature: null, featureDisabled: false,
        reason: 'Buddy 原生生图未开启（请在「模型 → 图像生成」开启）' };
    }
    if (!['qqbot_generate_image', 'qqbot_edit_image'].some(n => isToolAllowed({ settings: cfg, name: n }))) {
      return { allowed: false, code: 'capability_disabled', capability: 'imagegen', feature: null, featureDisabled: false,
        reason: '需要可用的原生生图或改图工具' };
    }
  }
  if (toolName === 'qqbot_get_avatar') {
    if (cfg.imagegen?.source !== 'native') {
      return { allowed: false, code: 'capability_disabled', capability: 'image_edit', feature: null, featureDisabled: false,
        reason: 'Buddy 原生生图未开启（请在「模型 → 图像生成」开启）' };
    }
    if (!caps.vision || !isToolAllowed({ settings: cfg, name: 'qqbot_edit_image' })) {
      return { allowed: false, code: 'capability_disabled', capability, feature: null, featureDisabled: false,
        reason: '使用本人头像绘图需要开启识图和原生改图' };
    }
  }
  if (capability === 'imagegen' || capability === 'image_edit') {
    const unavailable = reason => ({ allowed: false, code: 'capability_disabled', capability,
      feature: null, featureDisabled: false, reason });
    if (cfg.imagegen?.source !== 'native') return unavailable('Buddy 原生生图未开启（请在「模型 → 图像生成」开启）');
    if (!caps[capability]) return unavailable(capability === 'imagegen' ? '原生生图子开关未开启' : '原生改图子开关未开启');
    if (toolName !== 'qqbot_find_inspiration') {
      if (!imageReady(cfg.imagegen)) return unavailable('请在「模型 → 图像生成」填写接口地址、密钥和模型');
      if (!isToolAllowed({ settings: cfg, name: 'qqbot_send_file' })) return unavailable('发送图片需要放行 qqbot_send_file');
    }
  }
  if (GLOBAL_SCHEDULE_TOOLS.has(toolName)) {
    return { allowed: false, code: 'denied', feature, featureDisabled, capability: capOut,
      reason: '无法限定到当前机器人的任务，请在 DSH 自动化页管理' };
  }
  if (toolName === 'session_send_message' && (!Array.isArray(tools.sessionTargets)
    || !tools.sessionTargets.some(id => typeof id === 'string' && id.trim()))) {
    return { allowed: false, code: 'denied', feature, featureDisabled, capability: capOut,
      reason: '请先配置允许转发到的 DSH 会话 ID' };
  }

  if (featureDisabled) {
    return {
      allowed: false,
      code: 'feature_disabled',
      feature,
      featureDisabled: true,
      capability: capOut,
      reason: '功能「' + featureMeta.label + '」未启用（请在配置档对应分节开启）',
    };
  }

  // 高危宿主能力上限：shell（bash / pwsh）关闭时严禁被 tools.allow 白名单越权复活。
  if (capability === 'shell' && caps.shell !== true) {
    return {
      allowed: false,
      code: 'capability_disabled',
      feature: null,
      featureDisabled: false,
      capability: 'shell',
      reason: '能力「shell」未开启（白名单不可越权放行高危终端工具）',
    };
  }

  const allow = Array.isArray(tools.allow)
    ? tools.allow.filter((item) => typeof item === 'string' && item !== '')
    : [];
  const mode = tools.mode === 'deny' ? 'deny' : 'allow';
  if (mode === 'allow' && allow.length > 0) {
    if (relatedNames.some((item) => allow.includes(item))) {
      return { allowed: true, code: 'allowed', feature, featureDisabled: false, capability: capOut, reason: '' };
    }
    return { allowed: false, code: 'not_in_allowlist', feature, featureDisabled: false, capability: capOut, reason: '不在白名单' };
  }

  if (capability === null) {
    return { allowed: true, code: 'allowed', feature: null, featureDisabled: false, capability: null, reason: '' };
  }

  if (capability === undefined) {
    if (EXPLICIT_HOST_TOOLS.has(toolName)) {
      return {
        allowed: false, code: 'unclassified_default_deny', feature: null, featureDisabled: false, capability: null,
        reason: '该宿主工具默认拒绝，请在白名单模式中显式放行',
      };
    }
    if (mode === 'deny') {
      return { allowed: true, code: 'allowed', feature: null, featureDisabled: false, capability: null, reason: '' };
    }
    return {
      allowed: false,
      code: 'unclassified_default_deny',
      feature: null,
      featureDisabled: false,
      capability: null,
      reason: '未登记的外部/全局工具默认拒绝（请在工具页显式放行）',
    };
  }

  if (caps[capability] === true) {
    return { allowed: true, code: 'allowed', feature, featureDisabled: false, capability: capOut, reason: '' };
  }
  return {
    allowed: false,
    code: 'capability_disabled',
    feature: null,
    featureDisabled: false,
    capability: capOut,
    reason: '能力「' + capability + '」未开启',
  };
}

/**
 * 工具策略的布尔判定（委托给 toolPolicyDecision）。
 * @param {{settings?: object, name: string}} args
 * @returns {boolean}
 */
export function isToolAllowed({ settings, name } = {}) {
  return toolPolicyDecision({ settings, name }).allowed;
}

/**
 * 与某个工具名共享权限的「正名 ∪ 别名」集合（普通工具只有自己）。
 * @param {string} name
 * @returns {string[]}
 */
export function relatedToolNames(name) {
  const target = typeof name === 'string' ? name : '';
  if (target === '') return [];
  const aliasTarget = TOOL_ALIASES[target];
  if (typeof aliasTarget === 'string' && aliasTarget !== '') return [target, aliasTarget];
  const aliases = Object.keys(TOOL_ALIASES).filter((alias) => TOOL_ALIASES[alias] === target);
  return [target, ...aliases];
}

/** 某个插件工具是否应注册（兼容旧名；实际走 isToolAllowed）。 */
export function isPluginToolEnabled({ settings, name } = {}) {
  return isToolAllowed({ settings, name });
}

/**
 * 该能力开关下应注册的插件工具名（factory 装配用）。
 * @param {object} settings
 * @returns {string[]}
 */
export function enabledPluginTools(settings) {
  return PLUGIN_TOOL_NAMES.filter((name) => isPluginToolEnabled({ settings, name }));
}

export default {
  FEATURE_CAPABILITIES, HOST_CAPABILITY_KEYS,
  CAPABILITY_TOOLS, CAPABILITY_BOUNDARIES, DEFAULT_CAPABILITIES, PLUGIN_TOOL_CAPABILITIES, PLUGIN_TOOL_NAMES,
  NATIVE_IMAGEGEN_TOOL_NAMES,
  resolveCapabilities, capabilityOfTool, toolPolicyDecision, isToolAllowed, isPluginToolEnabled, enabledPluginTools,
  TOOL_TIERS, DEFAULT_TOOL_TIER, ACTIVATION_GROUPS,
  tierOf, groupOfTool, toolsOfGroup, isClassifiedTier, activeTierTools,
};
