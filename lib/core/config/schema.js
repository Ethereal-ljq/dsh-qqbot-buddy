/**
 * core/config/schema —— 设置项的单一真相（defaults / normalize / UI 元数据都从这里派生）。
 *
 * 每个设置项：
 *   key          点号路径，如 reply.mode
 *   section      归属分节（控制台表单分组）
 *   scope        global(全局) | bot(单机器人) | profile(配置档，可被作用域绑定覆盖)
 *   type         boolean | number | string | enum | stringArray | json
 *   default      默认值
 *   label/help   控制台文案
 *   values       enum 取值（数组 [{value,label}] 或字符串数组）
 *   min/max/step number 约束
 *   widget       UI 控件提示：switch | radio | select | number | text | textarea | tags | json
 *
 * 规则：未知 key 一律丢弃并记 warning（v1 的静默丢弃问题）；类型错误回落到默认值也记 warning。
 * 这份表同时生成控制台表单（GET /api/schema）——**新增设置只改这一个文件**。
 */

/**
 * 一级分组：配置档编辑器顶部的组 tab。
 *
 * 分节（SECTIONS）是字段粒度的唯一真相；组只是 UI 收敛层，不参与权限与存储。
 * 15 个分节直接平铺成 15 个 tab 太碎，这里按「用户心智」合并成 5 组；
 * 组内仍按分节顺序纵向堆叠（分节标题 + 说明保留）。
 */
import { imageEndpoint } from '../imagegen.js';

export const GROUPS = [
  { id: 'dialog', label: '对话与人设', order: 10, desc: '什么时候回、回多快，以及机器人的人设语气' },
  { id: 'model', label: '模型与语音', order: 20, desc: '对话模型、视觉理解、语音合成与语音识别' },
  { id: 'capability', label: '能力与权限', order: 30, desc: '工具与技能、图片与头像权限、工作区与转发边界、表情包及管理员命令门控' },
  { id: 'data', label: '记忆与数据', order: 40, desc: '长期记忆、消息流水、知识库与群友画像' },
  { id: 'daily', label: '群日报', order: 50, desc: '每天定时总结群聊，并按互动调整群友关系' },
  { id: 'system', label: '系统', order: 90, desc: '整机级设置：工作区、访问控制、控制台与数据维护（只在「系统设置」页展示）' },
];

/** 分节定义（组内分节：控制台表单的分节标题与说明）。 */
export const SECTIONS = [
  { id: 'reply', group: 'dialog', label: '回复与触发', order: 10, desc: '什么时候回、回多快、连发怎么拆' },
  { id: 'persona', group: 'dialog', label: '人设与提示', order: 20, desc: '人格、提示段与运行时上下文' },
  { id: 'model', group: 'model', label: '模型', order: 30, desc: 'provider / model / 推理强度' },
  { id: 'compaction', group: 'model', label: '上下文压缩', order: 31, desc: '仅用于 Buddy 内置预设。新会话或下次由 Buddy 恢复时生效，当前会话继续沿用原策略。' },
  { id: 'tools', group: 'capability', label: '工具与技能', order: 40, desc: '能力白名单与外部工具放行' },
  { id: 'media_access', group: 'capability', label: '图片与头像权限', order: 45, desc: '控制群聊里的头像查看范围、近期图片回看范围与时限；视觉模型参数在「模型 → 图片理解」配置' },
  { id: 'boundaries', group: 'capability', label: '工作区与转发边界', order: 50, desc: '限制文件读写路径围栏与跨会话转发目标；默认锁在当前会话工作区且禁止跨会话转发' },
  { id: 'memory', group: 'data', label: '记忆', order: 50, desc: '长期记忆的采集与召回' },
  { id: 'messages', group: 'data', label: '消息记录', order: 55, desc: '消息流水的保存与检索' },
  { id: 'kb', group: 'data', label: '知识库', order: 60, desc: '知识检索参数' },
  { id: 'members', group: 'data', label: '群友库', order: 65, desc: '群友画像注入（只注入发言人/被提到的人）' },
  { id: 'vision', group: 'model', label: '视觉', order: 70, desc: '图片入上下文与视觉模型来源；头像和近期图片权限在「能力与权限」中管理' },
  { id: 'imagegen', group: 'model', label: '图像生成', order: 72, desc: '配置档独立的生图与改图接口，权限在工具与技能中管理' },
  { id: 'voice', group: 'model', label: '语音（TTS）', order: 75, desc: '文字转语音的供应商、音色与时长控制' },
  { id: 'asr', group: 'model', label: '语音识别（ASR）', order: 76, desc: '把收到的 QQ 语音转成文字（DeepSeek 官方 ASR，失败回退 QQ 自带识别）' },
  { id: 'embedding', group: 'model', label: '向量与重排', order: 78, desc: '增强档记忆检索：单开关启用 OpenAI 兼容 /v1/embeddings，失败自动降级标准档' },
  { id: 'stickers', group: 'capability', label: '表情包', order: 80, desc: '收藏、配额与发送频率' },
  { id: 'daily', group: 'daily', label: '群日报', order: 82, desc: '每天定时总结群聊并主动发送；预算 / 补跑 / 失败提示 / 运行日志都在这一节' },
  { id: 'relation', group: 'daily', label: '关系增量', order: 84, desc: '根据每天互动调整群友关系档位' },
  { id: 'admin', group: 'capability', label: '管理员命令门控', order: 35, desc: '整个机器人共用。默认开启，名单为空时拦截所有管理员命令。' },

  // ── system（只在「系统设置」页展示；scope 一律 global）────────
  { id: 'system.runtime', group: 'system', label: '运行与工作区', order: 100, desc: '对话落在哪个工作区、启动行为与机器人数上限' },
  { id: 'system.conversation', group: 'system', label: '对话链路', order: 102, desc: '单条消息长度、历史上下文与并发上限；改后需重启机器人生效' },
  { id: 'system.access', group: 'system', label: '访问控制', order: 104, desc: '谁可以驱动这台机器上的 agent；默认拒绝，改后需重启机器人' },
  { id: 'system.console', group: 'system', label: '控制台与安全', order: 106, desc: '监听地址、登录 token 与会话；引导项只读，动作见页面' },
  { id: 'system.data', group: 'system', label: '数据与维护', order: 108, desc: '数据目录、媒体/审计清理与备份' },
  { id: 'system.about', group: 'system', label: '关于与诊断', order: 110, desc: '版本、路径与运行环境（只读）' },
];

/** 设置项清单。 */
export const SETTINGS = [
  // ── reply ─────────────────────────────────────────────────
  { key: 'reply.enabled', section: 'reply', scope: 'profile', type: 'boolean', default: true, label: '启用回复', widget: 'switch',
    help: '关闭后机器人只收不发（调试/维护用）' },
  { key: 'reply.mode', section: 'reply', scope: 'profile', type: 'enum', default: 'adaptive', label: '回复模式', widget: 'radio',
    values: [
      { value: 'always', label: '每条都回' },
      { value: 'mention', label: '仅 @/引用时回' },
      { value: 'probability', label: '按概率' },
      { value: 'interval', label: '按间隔' },
      { value: 'adaptive', label: '自适应（推荐）' },
    ],
    help: '自适应 = 静默 debounce + 冷却 + 最长等待 + 只回问句/图片' },
  { key: 'reply.probability', section: 'reply', scope: 'profile', type: 'number', default: 0.3, min: 0, max: 1, step: 0.05, label: '回复概率', widget: 'number',
    help: '仅「按概率」模式生效' },
  { key: 'reply.intervalMs', section: 'reply', scope: 'profile', type: 'number', default: 60000, min: 1000, max: 3600000, step: 1000, label: '最小回复间隔（ms）', widget: 'number' },
  { key: 'reply.debounceMs', section: 'reply', scope: 'profile', type: 'number', default: 1500, min: 0, max: 30000, step: 100, label: '静默 debounce（ms）', widget: 'number' },
  { key: 'reply.cooldownMs', section: 'reply', scope: 'profile', type: 'number', default: 8000, min: 0, max: 600000, step: 500, label: '冷却（ms）', widget: 'number' },
  { key: 'reply.maxWaitMs', section: 'reply', scope: 'profile', type: 'number', default: 12000, min: 1000, max: 120000, step: 500, label: '最长等待（ms）', widget: 'number' },
  { key: 'reply.mentionAlways', section: 'reply', scope: 'profile', type: 'boolean', default: true, label: '@ 必回', widget: 'switch' },
  { key: 'reply.quoteAlways', section: 'reply', scope: 'profile', type: 'boolean', default: true, label: '引用机器人必回', widget: 'switch' },
  { key: 'reply.keywordsAlways', section: 'reply', scope: 'profile', type: 'boolean', default: true, label: '命中关键词必回', widget: 'switch' },
  { key: 'reply.keywords', section: 'reply', scope: 'profile', type: 'stringArray', default: [], label: '必回关键词', widget: 'tags' },
  { key: 'reply.splitBubbles', section: 'reply', scope: 'profile', type: 'boolean', default: true, label: '多气泡分条', widget: 'switch' },
  { key: 'reply.maxBubbles', section: 'reply', scope: 'profile', type: 'number', default: 4, min: 1, max: 10, step: 1, label: '最多气泡数', widget: 'number' },

  // ── persona ───────────────────────────────────────────────
  { key: 'persona.activeCardId', section: 'persona', scope: 'profile', type: 'string', default: '', label: '生效人格卡', widget: 'select',
    help: '留空表示使用 bot 目录下的 persona.md' },
  { key: 'persona.extraPrompt', section: 'persona', scope: 'profile', type: 'string', default: '', label: '追加提示', widget: 'textarea',
    help: '追加在人设之后，优先级高于人设' },
  { key: 'persona.suppressRuntimeContext', section: 'persona', scope: 'profile', type: 'boolean', default: true, label: '隐藏宿主运行时上下文', widget: 'switch',
    help: '仅隐藏宿主的可选上下文。DSH 0.3 的工作目录和 Buddy 提供的时间仍会传给模型。' },
  { key: 'persona.guides', section: 'persona', scope: 'profile', type: 'json', default: {}, label: '提示段覆盖', widget: 'json',
    help: '{ "段id": "覆盖文本" }，段 id 见提示段目录' },

  // ── model ─────────────────────────────────────────────────
  { key: 'model.provider', section: 'model', scope: 'profile', type: 'string', default: '', label: '模型供应商', widget: 'select',
    optionsFrom: 'llmProviders', help: '切换供应商后请重新选择模型。' },
  { key: 'model.model', section: 'model', scope: 'profile', type: 'string', default: '', label: '对话模型', widget: 'select',
    optionsFrom: 'llmModels', help: '更换模型会同步到使用此配置档的会话。留空时沿用会话选择，新会话使用宿主默认模型。' },
  { key: 'model.reasoningEffort', section: 'model', scope: 'profile', type: 'string', default: '', label: '推理强度', widget: 'select',
    help: '可选档位由宿主提供。留空由模型决定，更换模型后请重新选择。' },
  { key: 'model.preset', section: 'model', scope: 'profile', type: 'string', default: '', label: 'agent preset', widget: 'select',
    help: '新会话创建时生效。留空使用 Buddy 内置组合。' },

  // 任务只覆盖自己的文字模型，不影响对话会话、识图或实际绘图端点。
  ...[['daily', '群日报'], ['relation', '关系评估'], ['imageRevision', '绘图改稿（兼容流程）']].flatMap(([task, label]) => [
    { key: 'taskModels.' + task + '.provider', section: 'model', scope: 'profile', type: 'string', default: '',
      label: label + '供应商', widget: 'select', optionsFrom: 'llmProviders', help: '留空沿用默认选择。' },
    { key: 'taskModels.' + task + '.model', section: 'model', scope: 'profile', type: 'string', default: '',
      label: label + '模型', widget: 'select', optionsFrom: 'llmModels',
      help: task === 'imageRevision' ? '只解析兼容改稿指令，默认优先使用当前会话模型。' : '默认使用配置档对话模型，未指定时使用宿主默认模型。' },
    { key: 'taskModels.' + task + '.reasoningEffort', section: 'model', scope: 'profile', type: 'string', default: '',
      label: label + '推理强度', widget: 'select', help: task === 'imageRevision' ? '留空沿用模型默认。' : '留空优先使用低推理强度。' },
  ]),

  { key: 'compaction.thresholdPercent', section: 'compaction', scope: 'profile', type: 'number', widget: 'number', default: 80, min: 2, max: 100, step: 1,
    label: '触发比例（%）', help: '占模型窗口的比例。DSH 会为输出和摘要预留空间，可能更早压缩。' },
  { key: 'compaction.retainPercent', section: 'compaction', scope: 'profile', type: 'number', widget: 'number', default: 16, min: 1, max: 99, step: 1,
    label: '近期原文保留比例（%）', help: '按扣除输出后的可用窗口计算，须小于触发比例。较早内容会归入摘要。' },

  // ── tools ─────────────────────────────────────────────────
  { key: 'tools.mode', section: 'tools', scope: 'profile', type: 'enum', default: 'allow', label: '白名单模式', widget: 'radio',
    values: [{ value: 'allow', label: '只允许列表内' }, { value: 'deny', label: '只屏蔽列表内' }],
    help: '默认拒绝：新装插件带来的工具不会自动进入 QQ 会话' },
  { key: 'tools.allow', section: 'tools', scope: 'profile', type: 'stringArray', default: [], label: '放行工具', widget: 'tags' },
  { key: 'tools.deny', section: 'tools', scope: 'profile', type: 'stringArray', default: [], label: '屏蔽工具', widget: 'tags' },
  { key: 'tools.sessionTargets', section: 'boundaries', scope: 'profile', type: 'stringArray', default: [], label: '允许转发到的 DSH 会话 ID', widget: 'tags',
    help: '仅在白名单中放行 session_send_message 后生效。逐项填写可接收消息的会话 ID，留空禁用。目标会话可能使用与当前机器人不同的权限。' },
  { key: 'tools.capabilities', section: 'tools', scope: 'profile', type: 'json', default: {}, label: '宿主/外部能力开关', widget: 'json',
    help: '{ "workspace_read": false, "workspace_write": false, "web": true, "vision": true, "jobs": true, "skills": false, "imagegen": false, "image_edit": false, "shell": false }（可在「工具与技能」页直接用开关操作；业务功能由各自功能分节的「启用」总开关单源控制）' },
  { key: 'tools.tiers', section: 'tools', scope: 'profile', type: 'json', default: {}, label: '工具档位',
    widget: 'json',
    help: '{ "工具名或能力组": "active" | "passive" | "cold" }。active=常驻声明；passive=按需进索引；cold=冷备（不随触发词组唤醒，仅点名可用）。留空使用内置分档' },
  { key: 'workspace.scope', section: 'boundaries', scope: 'profile', type: 'enum', default: 'session', label: '工作区路径围栏', widget: 'radio',
    values: [
      { value: 'session', label: '仅当前会话工作区（推荐）' },
      { value: 'paths', label: '会话工作区 + 指定目录' },
      { value: 'unrestricted', label: '不限路径（仅限个人私聊运维）' },
    ],
    help: '限制文件读写、搜索、图片读取及文档渲染、转换和重算的输入路径。受限模式仅允许这些工具在本机执行。' },
  { key: 'workspace.allowedPaths', section: 'boundaries', scope: 'profile', type: 'stringArray', default: [], label: '额外允许访问的目录', widget: 'tags',
    help: '仅在「会话工作区 + 指定目录」模式下生效，填写绝对路径或 ~/ 开头路径' },
  { key: 'tools.skillsMode', section: 'tools', scope: 'profile', type: 'enum', default: 'allow', label: '技能过滤模式', widget: 'radio',
    values: [{ value: 'all', label: '全部可见' }, { value: 'allow', label: '仅白名单' }] },
  { key: 'tools.skills', section: 'tools', scope: 'profile', type: 'stringArray', default: [], label: '可见技能', widget: 'tags' },

  // ── memory ────────────────────────────────────────────────
  { key: 'memory.enabled', section: 'memory', scope: 'profile', type: 'boolean', default: true, label: '启用长期记忆', widget: 'switch',
    help: '总开关：关闭后停止自动提炼与记忆召回，并禁用 memory_* 工具' },
  { key: 'memory.autoExtractEvery', section: 'memory', scope: 'profile', type: 'number', default: 10, min: 0, max: 1000, step: 1, label: '每 N 轮自动提炼', widget: 'number',
    help: '0 = 关闭自动提炼' },
  { key: 'memory.extractProvider', section: 'memory', scope: 'profile', type: 'string', default: '', label: '提炼模型 provider（可选）', widget: 'select',
    optionsFrom: 'llmProviders', help: '留空跟随当前对话模型；主对话用深度思考模型时，可单独指定更稳更快的模型做记忆提炼' },
  { key: 'memory.extractModel', section: 'memory', scope: 'profile', type: 'string', default: '', label: '提炼模型 model（可选）', widget: 'select',
    optionsFrom: 'llmModels', help: '留空跟随当前对话模型；需与上方「提炼模型 provider」同时填写才会生效' },
  { key: 'memory.extractReasoningEffort', section: 'memory', scope: 'profile', type: 'string', default: '', widget: 'select',
    label: '提炼推理强度', help: '留空优先使用低推理强度。' },
  { key: 'memory.recallChars', section: 'memory', scope: 'profile', type: 'number', default: 1200, min: 0, max: 8000, step: 100, label: '召回字符预算', widget: 'number' },
  { key: 'memory.recallTopK', section: 'memory', scope: 'profile', type: 'number', default: 6, min: 1, max: 30, step: 1, label: '召回条数', widget: 'number' },

  // ── messages ──────────────────────────────────────────────
  { key: 'messages.enabled', section: 'messages', scope: 'profile', type: 'boolean', default: true, label: '记录消息流水', widget: 'switch',
    help: '消息流水总开关：关闭后停止记录消息，并禁用 chat_history_* 历史检索工具' },
  { key: 'messages.captureFlow', section: 'messages', scope: 'profile', type: 'boolean', default: true, label: '记录全量群消息', widget: 'switch',
    help: '群里的每条消息都写入本地 SQLite（含没 @ 机器人的发言），供群分析/日报使用；关闭后只记触发回复的轮次' },
  { key: 'messages.flowRetainDays', section: 'messages', scope: 'profile', type: 'number', default: 14, min: 1, max: 365, step: 1, label: '群消息保留天数', widget: 'number',
    help: '全量群消息流水的保留期，与「保留天数」分开；默认 14 天' },
  { key: 'messages.retainDays', section: 'messages', scope: 'profile', type: 'number', default: 14, min: 1, max: 365, step: 1, label: '保留天数', widget: 'number',
    help: '超过这个天数的对话轮次会被定期清理；默认 14 天（两周）' },
  { key: 'messages.searchLimit', section: 'messages', scope: 'profile', type: 'number', default: 20, min: 1, max: 100, step: 1, label: '检索返回条数', widget: 'number' },

  // ── kb ────────────────────────────────────────────────────
  { key: 'kb.enabled', section: 'kb', scope: 'profile', type: 'boolean', default: true, label: '启用知识库', widget: 'switch',
    help: '总开关：关闭后停止知识召回注入，并禁用 knowledge_* 工具' },
  { key: 'kb.topK', section: 'kb', scope: 'profile', type: 'number', default: 5, min: 1, max: 20, step: 1, label: '检索条数', widget: 'number' },
  { key: 'kb.maxChars', section: 'kb', scope: 'profile', type: 'number', default: 1500, min: 200, max: 8000, step: 100, label: '注入字符预算', widget: 'number' },
  { key: 'kb.pinnedInjectChars', section: 'kb', scope: 'profile', type: 'number', default: 240, min: 0, max: 4000, step: 20, label: '常驻知识注入预算',
    widget: 'number', help: 'pinned / 群规类知识每轮注入的字符预算（0=不注入）' },
  { key: 'kb.hygieneEnabled', section: 'kb', scope: 'profile', type: 'boolean', default: true, label: '启用知识治理', widget: 'switch',
    help: '定期把「置信度低 + 召回少」的知识软归档；pinned / 群规 / 群友写的永不自动清理' },
  { key: 'kb.confidenceFloor', section: 'kb', scope: 'profile', type: 'number', default: 40, min: 0, max: 100, step: 5, label: '置信度阈值',
    widget: 'number', help: '低于该置信度才进入清理候选（还要同时满足召回条件）' },
  { key: 'kb.staleAgeDays', section: 'kb', scope: 'profile', type: 'number', default: 14, min: 1, max: 3650, step: 1, label: '零召回观察期（天）',
    widget: 'number', help: '入库超过 N 天且从未被召回的低置信知识 → 软归档' },
  { key: 'kb.recallIdleDays', section: 'kb', scope: 'profile', type: 'number', default: 45, min: 1, max: 3650, step: 1, label: '冷召回观察期（天）',
    widget: 'number', help: '超过 N 天未被召回且召回次数 < 2 的低置信知识 → 软归档' },
  { key: 'kb.archiveTtlDays', section: 'kb', scope: 'profile', type: 'number', default: 7, min: 1, max: 365, step: 1, label: '归档保留天数',
    widget: 'number', help: '软归档保留 N 天，期间可一键恢复；超过后物理删除' },
  { key: 'kb.hygieneIntervalHours', section: 'kb', scope: 'profile', type: 'number', default: 24, min: 1, max: 720, step: 1, label: '自动治理间隔（小时）',
    widget: 'number' },

  // ── members ───────────────────────────────────────────────
  { key: 'members.enabled', section: 'members', scope: 'profile', type: 'boolean', default: true, label: '启用群友库', widget: 'switch',
    help: '总开关：关闭后停止群友画像注入，并禁用 member_lookup / member_note 工具；开启时只懒加载当前发言人与被提到的人' },
  { key: 'members.injectSender', section: 'members', scope: 'profile', type: 'boolean', default: true, label: '注入发言人画像', widget: 'switch' },
  { key: 'members.maxPerTurn', section: 'members', scope: 'profile', type: 'number', default: 3, min: 1, max: 6, step: 1, label: '每轮最多群友', widget: 'number' },
  { key: 'members.maxChars', section: 'members', scope: 'profile', type: 'number', default: 800, min: 200, max: 4000, step: 100, label: '群友段字符预算', widget: 'number' },

  // ── vision ────────────────────────────────────────────────
  { key: 'vision.mode', section: 'vision', scope: 'profile', type: 'enum', default: 'llm', label: '视觉模型来源', widget: 'radio',
    values: [
      { value: 'llm', label: '跟随 LLM 自带视觉' },
      { value: 'dedicated', label: '独立视觉模型（更精细）' },
    ],
    help: '跟随 LLM = 当前的内联视觉输入（图片直接进对话上下文）；独立视觉模型 = 图片不内联，改由下方指定的更精细模型通过 qqbot_describe_image 阅读' },
  { key: 'vision.provider', section: 'vision', scope: 'profile', type: 'string', default: '', label: '视觉 provider', widget: 'select',
    optionsFrom: 'llmProviders', help: '留空跟随宿主默认；qqbot_describe_image 与「独立视觉模型」模式都使用它' },
  { key: 'vision.model', section: 'vision', scope: 'profile', type: 'string', default: '', label: '视觉 model', widget: 'select',
    optionsFrom: 'llmModels', help: '留空跟随宿主默认；qqbot_describe_image 与「独立视觉模型」模式都使用它' },
  { key: 'vision.reasoningEffort', section: 'vision', scope: 'profile', type: 'string', default: '', widget: 'select',
    label: '独立识图推理强度', help: '仅影响独立精读与头像识图。直接看图沿用对话模型的强度。' },
  { key: 'vision.maxTokens', section: 'vision', scope: 'profile', type: 'number', default: 4096, min: 256, max: 32768, step: 256, label: '视觉输出 token 上限', widget: 'number',
    help: '对需要推理的图（长截图/几何题）建议 ≥4096' },
  { key: 'vision.inlineImages', section: 'vision', scope: 'profile', type: 'boolean', default: true, label: '图片直接进上下文', widget: 'switch',
    help: '「跟随 LLM」模式下生效；「独立视觉模型」模式会强制关闭内联' },
  { key: 'vision.inlineMaxImages', section: 'vision', scope: 'profile', type: 'number', default: 4, min: 0, max: 10, step: 1, label: '每轮最多图片', widget: 'number' },
  { key: 'vision.inlineMaxBytes', section: 'vision', scope: 'profile', type: 'number', default: 20971520, min: 1048576, max: 104857600, step: 1048576, label: '图片总字节上限', widget: 'number' },
  { key: 'vision.avatarScope', section: 'media_access', scope: 'profile', type: 'enum', default: 'self', label: '头像查看范围', widget: 'radio',
    values: [
      { value: 'self', label: '仅本人头像（默认）' },
      { value: 'group', label: '同群已发言成员头像' },
    ],
    help: '控制 qqbot_view_avatar 的查看范围。选择「同群已发言成员」时可复用群友库头像缓存查看本群引用、@提及或近期发过言的群友头像，仍严格跨群隔离；原生 AI 改图取头像始终仅限发言人本人。' },
  { key: 'vision.recentScope', section: 'media_access', scope: 'profile', type: 'enum', default: 'self', label: '近期图片回看范围', widget: 'radio',
    values: [
      { value: 'self', label: '仅本人近期图片（严格）' },
      { value: 'peer', label: '同会话所有人近期图片（群聊推荐）' },
    ],
    help: '控制“刚才那张图 / 上一张”回看与未触发群图恢复的作者范围。选择“同会话所有人”仅限同群/同私聊且在时限内，仍禁止跨群、卡片封面、转发记录和冲突引用；绘图确认仍限本人。' },
  { key: 'vision.recentWindowMinutes', section: 'media_access', scope: 'profile', type: 'number', default: 5, min: 0, max: 60, step: 1, label: '近期图片回看时限（分钟）', widget: 'number',
    help: '0 表示关闭近期图片回看与未触发群图恢复；默认 5 分钟，不随回看续期。' },

  { key: 'imagegen.source', section: 'imagegen', scope: 'profile', type: 'enum', default: 'external', label: 'Buddy 原生生图', widget: 'radio',
    values: [{ value: 'native', label: '已开启' }, { value: 'external', label: '已关闭' }],
    help: '开启后启用 Buddy 原生 OpenAI 兼容生图与改图流程（含生成前确认卡片），并联动原生生图工具。' },
  { key: 'imagegen.baseUrl', section: 'imagegen', scope: 'profile', type: 'string', default: '', label: '接口地址', widget: 'text',
    help: '例如 https://api.openai.com/v1。自建接口也可以填完整的生图地址。' },
  { key: 'imagegen.apiKey', section: 'imagegen', scope: 'profile', type: 'string', default: '', label: 'API 密钥', widget: 'password', secret: true,
    help: '已保存的密钥不会回显。更换接口时请重新输入。' },
  { key: 'imagegen.model', section: 'imagegen', scope: 'profile', type: 'string', default: '', label: '模型 ID', widget: 'text',
    help: '使用服务商提供的模型名称，例如 gpt-image-1。' },
  { key: 'imagegen.size', section: 'imagegen', scope: 'profile', type: 'enum', default: 'auto', label: '图片尺寸', widget: 'select',
    values: [{ value: 'auto', label: '模型默认' }, { value: '1024x1024', label: '方形 1024 × 1024' },
      { value: '1536x1024', label: '横向 1536 × 1024' }, { value: '1024x1536', label: '纵向 1024 × 1536' }] },
  { key: 'imagegen.quality', section: 'imagegen', scope: 'profile', type: 'enum', default: 'auto', label: '生成质量', widget: 'select',
    values: [{ value: 'auto', label: '模型默认' }, { value: 'low', label: '低' }, { value: 'medium', label: '中' }, { value: 'high', label: '高' }] },
  { key: 'imagegen.maxImages', section: 'imagegen', scope: 'profile', type: 'number', default: 1, min: 1, max: 4, step: 1, label: '每轮最多生成', widget: 'number',
    help: '1 至 4 张。批量按提示词逐张请求，每张可能单独计费。' },
  { key: 'imagegen.referenceSheet', section: 'imagegen', scope: 'profile', type: 'boolean', default: false, label: '发送参考图拼版', widget: 'switch',
    help: '多图改图时，确认前向当前 QQ 会话额外发送一张编号缩略图。群成员能看到机器人参考形象，含本人头像的请求不拼版。' },
  { key: 'imagegen.postComment', section: 'imagegen', scope: 'profile', type: 'enum', default: 'off', label: '出图后主会话续答', widget: 'select',
    values: [
      { value: 'off', label: '关闭' },
      { value: 'random', label: '随机续答（约 50%）' },
      { value: 'always', label: '每次尝试续答' },
    ],
    help: '默认关闭。开启后，全部送达且会话空闲时，使用当前主模型、会话上下文和最后一张成品额外推理一次。需支持视觉和内联，群聊需允许同会话回看。新消息、权限变化或预算不足时跳过。关闭后仍可按需回看。' },
  { key: 'imagegen.responseFormat', section: 'imagegen', scope: 'profile', type: 'enum', default: 'auto', label: '返回格式', widget: 'select',
    values: [{ value: 'auto', label: '模型默认' }, { value: 'b64_json', label: '请求 Base64' }],
    help: 'GPT Image 保留默认。兼容接口只返回链接时，可尝试请求 Base64。' },

  // ── voice（TTS）───────────────────────────────────────────
  { key: 'voice.enabled', section: 'voice', scope: 'profile', type: 'boolean', default: false, label: '启用语音（TTS）', widget: 'switch',
    help: '语音合成总开关：开启后模型可用 qqbot_speak 合成语音发到 QQ，关闭时同步隐藏语音工具；默认关闭，避免无谓调用' },
  { key: 'voice.provider', section: 'voice', scope: 'profile', type: 'string', default: '', label: 'TTS 供应商', widget: 'select',
    optionsFrom: 'ttsProviders', help: '留空跟随全局默认供应商；供应商在「模型 → 语音」页的配置面板里维护' },
  { key: 'voice.defaultProvider', section: 'voice', scope: 'global', type: 'string', default: '', label: '默认 TTS 供应商（全局）', widget: 'select',
    optionsFrom: 'ttsProviders', help: '配置档没有显式选择时使用它；留空则用第一个启用的供应商' },
  { key: 'voice.voice', section: 'voice', scope: 'profile', type: 'string', default: '', label: '音色覆盖', widget: 'text',
    help: '留空使用供应商默认音色；例如 zh-CN-XiaoxiaoNeural / Cherry / mimo_default' },
  { key: 'voice.style', section: 'voice', scope: 'profile', type: 'string', default: '', label: '风格指令', widget: 'textarea',
    help: 'MiMo 等支持自然语言风格控制的供应商会作为 user 指令（如「活泼、语速偏快、带笑意」）' },
  { key: 'voice.speed', section: 'voice', scope: 'profile', type: 'number', default: 1, min: 0.5, max: 2, step: 0.05, label: '语速', widget: 'number' },
  { key: 'voice.maxChars', section: 'voice', scope: 'profile', type: 'number', default: 300, min: 20, max: 2000, step: 10, label: '单次文字上限', widget: 'number',
    help: '超出会截断（并提示模型），避免语音过长/费用过高' },

  // ── asr（语音识别）─────────────────────────────────────────
  { key: 'asr.enabled', section: 'asr', scope: 'profile', type: 'boolean', default: false, label: '启用语音识别（ASR）', widget: 'switch',
    help: '开启后收到的 QQ 语音会先用 ASR 供应商转成文字；失败/未配置时回退 QQ 自带识别文本（asr_refer_text）' },
  { key: 'asr.mode', section: 'asr', scope: 'profile', type: 'enum', default: 'fallback', label: 'ASR 使用策略', widget: 'radio',
    values: [
      { value: 'fallback', label: '仅在 QQ 无识别文本时使用' },
      { value: 'always', label: '总是使用插件 ASR（覆盖 QQ 文本）' },
    ],
    help: 'fallback：QQ 自带识别有文本就用它，缺失时才调用插件 ASR；always：每条语音都调用插件 ASR，失败再回退 QQ 文本' },
  { key: 'asr.provider', section: 'asr', scope: 'profile', type: 'string', default: '', label: 'ASR 供应商', widget: 'select',
    optionsFrom: 'asrProviders', help: '留空跟随全局默认；供应商在「模型 → 语音」页的「语音识别（ASR）」区块维护' },
  { key: 'asr.defaultProvider', section: 'asr', scope: 'global', type: 'string', default: '', label: '默认 ASR 供应商（全局）', widget: 'select',
    optionsFrom: 'asrProviders', help: '配置档没有显式选择时使用；留空则用第一个启用的 ASR 供应商' },
  { key: 'asr.maxSeconds', section: 'asr', scope: 'global', type: 'number', default: 120, min: 5, max: 120, step: 5, label: '最长语音时长（秒）', widget: 'number',
    help: 'DeepSeek ASR 单次上限 120 秒；超长语音直接回退 QQ 文本，避免识别失败/超时' },

  // ── embedding（向量与重排 · 增强档可选）────────────────────
  { key: 'embedding.enabled', section: 'embedding', scope: 'profile', type: 'boolean', default: false, label: '启用向量增强检索', widget: 'switch',
    help: '默认关闭（标准档零配置即可用）。开启后将记忆与查询发往下方 OpenAI 兼容 /v1/embeddings 接口做语义检索与四维 RRF 重排，异常时自动降级标准档' },
  { key: 'embedding.baseUrl', section: 'embedding', scope: 'profile', type: 'string', default: '', label: 'Embedding 接口地址（baseURL）', widget: 'text',
    help: 'OpenAI 兼容根地址，例如 https://api.openai.com/v1 或自建 Ollama/vLLM 的 http://127.0.0.1:11434/v1' },
  { key: 'embedding.apiKey', section: 'embedding', scope: 'profile', type: 'string', default: '', label: 'API Key', widget: 'password', secret: true,
    help: '调用 /v1/embeddings 的 Bearer Token（本地无鉴权服务可留空）' },
  { key: 'embedding.model', section: 'embedding', scope: 'profile', type: 'string', default: '', label: 'Embedding 模型名', widget: 'text',
    help: '例如 text-embedding-3-small、BAAI/bge-m3、nomic-embed-text' },
  { key: 'embedding.dimensions', section: 'embedding', scope: 'profile', type: 'number', default: 0, min: 0, max: 4096, step: 64, label: '指定维度（0 = 模型默认）', widget: 'number',
    help: '仅在支持 dimensions 参数的模型（如 text-embedding-3-*）需要降维时填写，通常留 0 即可' },
  { key: 'embedding.timeoutMs', section: 'embedding', scope: 'profile', type: 'number', default: 15000, min: 1000, max: 120000, step: 1000, label: '请求超时（ms）', widget: 'number',
    help: '超时后立即降级为标准档检索，绝不阻塞 QQ 回复' },

  // ── stickers ──────────────────────────────────────────────
  { key: 'stickers.enabled', section: 'stickers', scope: 'profile', type: 'boolean', default: true, label: '启用表情包', widget: 'switch',
    help: '表情包总开关：关闭后禁用收藏/发送表情包工具（不影响 qqbot_send_file 发送普通图片和文件）' },
  { key: 'stickers.dailyQuota', section: 'stickers', scope: 'profile', type: 'number', default: 30, min: 0, max: 500, step: 1, label: '每日配额', widget: 'number' },

  // ── admin ─────────────────────────────────────────────────
  { key: 'admin.enabled', section: 'admin', scope: 'bot', type: 'boolean', default: true, label: '启用门控', widget: 'switch',
    help: '默认开启，管理员命令仅对名单内的用户开放，名单为空则拒绝所有人。只有关闭门控才会对所有通过访问控制的用户开放。' },
  { key: 'admin.openids', section: 'admin', scope: 'bot', type: 'stringArray', default: [], label: '管理员 OpenID', widget: 'tags',
    help: '向此机器人发送 /id 获取用户 OpenID，并添加到名单。所有配置档共用这份名单。' },

  // ── daily（群日报）─────────────────────────────────────────
  // 跟着配置档走：同一个群换了配置档，日报开关/时间/范围也跟着换。
  { key: 'daily.enabled', section: 'daily', scope: 'profile', type: 'boolean', default: false, label: '启用群日报', widget: 'switch',
    help: '每天在设定时间生成群聊总结并主动发到群里；需要 QQ 主动消息权限，失败只记日志' },
  { key: 'daily.time', section: 'daily', scope: 'profile', type: 'string', default: '23:30', label: '生成时间', widget: 'text',
    help: '本地时间 HH:MM（24 小时制），默认 23:30' },
  { key: 'daily.peers', section: 'daily', scope: 'profile', type: 'stringArray', default: [], label: '作用群聊', widget: 'tags',
    help: '群 openid 或 group:<openid>；留空 = 最近 36 小时活跃的所有群。建议只填要发日报的群' },
  { key: 'daily.minMessages', section: 'daily', scope: 'profile', type: 'number', default: 20, min: 1, max: 500, step: 1, label: '最少消息数', widget: 'number',
    help: '当天消息少于此数就跳过（不发空日报）' },
  { key: 'daily.maxMessages', section: 'daily', scope: 'profile', type: 'number', default: 300, min: 20, max: 1000, step: 10, label: '抽样上限', widget: 'number',
    help: '送进模型的消息条数上限（按时间均匀抽样）。条数越多 prompt 越长、越容易把预算烧在思考上' },

  // ── 预算：推理模型先「思考」再写正文，预算不够时会返回空正文（错误「模型未返回文本」）──
  { key: 'daily.maxTokens', section: 'daily', scope: 'profile', type: 'number', default: 4096, min: 512, max: 32768, step: 256, label: '首次 token 预算', widget: 'number',
    help: '一次日报请求的最大输出 token（含推理）。实测 1600 时推理就把预算吃满、正文为空；4096 起正常。日志会打印每次实际用的预算' },
  { key: 'daily.retryMaxTokens', section: 'daily', scope: 'profile', type: 'number', default: 8192, min: 1024, max: 65536, step: 512, label: '无正文或输出截断时的重试预算', widget: 'number',
    help: '首次没有正文，或模型达到输出上限且日报无法通过校验时，用这个预算再试一次。设置为不高于首次预算即可关闭重试' },

  { key: 'daily.catchUp', section: 'daily', scope: 'profile', type: 'boolean', default: true, label: '错过补跑', widget: 'switch',
    help: '到点时进程没运行，启动后 6 小时内仍会补生成当天日报；超过 6 小时（例如第二天上午才开机）不会补，可用 /daily 昨天 手动补' },
  { key: 'daily.delivery', section: 'daily', scope: 'profile', type: 'enum', default: 'proactive', label: '投递方式', widget: 'radio',
    values: [
      { value: 'proactive', label: '主动发群（需权限）' },
      { value: 'off', label: '只生成不发送' },
    ],
    help: '主动消息受 QQ 平台权限/额度限制；失败会写日志，报告仍可在控制台查看' },
  { key: 'daily.notifyOnFailure', section: 'daily', scope: 'profile', type: 'boolean', default: true, label: '失败时群里回一条', widget: 'switch',
    help: '日报生成失败时在群里回一句「生成失败：原因 + 补跑命令」，每个群每天最多一次；需要主动消息权限，投递方式为「只生成不发送」时不发' },
  { key: 'daily.logRuns', section: 'daily', scope: 'profile', type: 'boolean', default: true, label: '每次运行写日志', widget: 'switch',
    help: '开始 / 跳过 / 完成 / 投递 / 重试 都打一条「群日报 …」日志，方便 journalctl 里查；失败与投递失败的日志始终会打，不受这个开关影响' },
  { key: 'daily.template', section: 'daily', scope: 'profile', type: 'enum', default: 'journal', label: '卡片模板', widget: 'select',
    // allowCustom：除内置外还接受自定义模板名（<dataDir>/templates/<名字>/index.html），
    // 控制台会把这些模板追加进候选项（见 console/api/schema.js）。
    allowCustom: true,
    values: [
      { value: 'journal', label: '纸刊 · 暖色' },
      { value: 'dark', label: '深色 · 数据' },
      { value: 'off', label: '只发文本' },
    ],
    help: '内置 journal / dark；自定义模板放 <dataDir>/templates/<名字>/index.html，刷新控制台即可选；off 只发文本' },
  { key: 'daily.visualMode', section: 'daily', scope: 'profile', type: 'enum', default: 'auto', label: '插画氛围', widget: 'radio',
    values: [
      { value: 'auto', label: '模型选择 / 按时段' },
      { value: 'random', label: '每天随机' },
      { value: 'fixed', label: '固定指定' },
    ],
    help: '只对声明了插画槽的模板生效：auto=日报模型自己选，没选按高峰时段兜底；random=每天从模板氛围里随机一组；fixed=固定用「指定氛围」' },
  { key: 'daily.visualMood', section: 'daily', scope: 'profile', type: 'string', default: '', label: '指定氛围', widget: 'text',
    help: '仅「固定指定」生效：填模板 meta.json 里声明的氛围 id（例如 lively / calm / night，以模板声明为准）；非法或留空则回退跟随模型' },

  // ── relation（关系增量）────────────────────────────────────
  { key: 'relation.enabled', section: 'relation', scope: 'profile', type: 'boolean', default: false, label: '启用关系增量', widget: 'switch',
    help: '每天日报生成后，根据当天互动调整群友的 affinity（-2..2）；写入有冷却与证据校验' },
  { key: 'relation.allowManual', section: 'relation', scope: 'profile', type: 'boolean', default: false, label: '允许调整人工画像', widget: 'switch',
    help: '默认不改 profileSource=manual 的群友（例如你自己手动标的备注）' },

  // ── system：运行与工作区 ──────────────────────────────────
  // 这些项 scope 一律 global，且 key 与 cordis 部署配置同名：
  // 控制台写入 DB 全局层，启动时按叶子覆盖 cordis 配置（见 core/config/deploy.js）。
  { key: 'web.grouping', section: 'system.runtime', scope: 'global', type: 'enum', default: 'off', label: 'DSH Web 会话分组', widget: 'radio',
    values: [
      { value: 'off', label: '不分组（未分组）' },
      { value: 'bot', label: '按机器人' },
      { value: 'peer', label: '按每个会话' },
      { value: 'all', label: '全部一个分组' },
    ],
    apply: 'bot-restart',
    help: '只影响 DSH Web 侧栏的分组：用会话头 cwd 做锚点，实际文件目录仍由「每个会话独立工作区」控制。只对之后新建/重置的会话生效，老会话可用下方「重置会话并迁移分组」' },
  { key: 'workspace.perPeer', section: 'system.runtime', scope: 'global', type: 'boolean', default: false, label: '每个会话独立工作区', widget: 'switch',
    apply: 'bot-restart',
    help: '开启后每个群/私聊使用 <bot cwd>/peers/<type>-<hash>；保存后勾选重启机器人完成迁移。关闭并重启可切回 bot 根；旧 peer 目录保留，可作备份' },
  { key: 'workspaceRoot', section: 'system.runtime', scope: 'global', type: 'string', default: '', label: '工作区根目录', widget: 'text',
    apply: 'hot',
    help: '每个 bot 的默认工作目录 = <根>/bots/<botId>。留空 = dsh 启动目录。只影响新建机器人；已有机器人保持自己的 cwd。选在 dsh 启动目录之外时，工具写文件需要 danger-full-access' },
  { key: 'autoStart', section: 'system.runtime', scope: 'global', type: 'boolean', default: true, label: '插件加载后自动启动机器人', widget: 'switch',
    apply: 'dsh-restart',
    help: '关闭后所有机器人停在 idle，需要在「机器人」页手动启动；重启 dsh 生效' },
  { key: 'maxBots', section: 'system.runtime', scope: 'global', type: 'number', default: 16, min: 1, max: 64, step: 1, label: '机器人数上限', widget: 'number',
    apply: 'hot',
    help: '创建机器人时校验；到上限后创建会被拒绝' },
  { key: 'debug', section: 'system.runtime', scope: 'global', type: 'boolean', default: false, label: '调试日志', widget: 'switch',
    apply: 'hot',
    help: '打开后输出 debug 日志，并把 runtime 挂到 globalThis.__QQBOT_V2_DEBUG__ 供探针读取' },
  { key: 'timezone', section: 'system.runtime', scope: 'global', type: 'string', default: '', label: '时区', widget: 'text',
    apply: 'hot',
    help: 'IANA 名称（例如 Asia/Shanghai）；留空跟随进程本地时区。影响日报的日期边界、小时分布与 daily.time 的调度判断' },
  { key: 'log.level', section: 'system.runtime', scope: 'global', type: 'enum', default: 'info', label: '日志级别', widget: 'radio',
    values: [
      { value: 'debug', label: 'debug' },
      { value: 'info', label: 'info' },
      { value: 'warn', label: 'warn' },
      { value: 'error', label: 'error' },
    ],
    apply: 'hot',
    help: '插件自身日志的过滤级别；debug 开关打开时等价于 debug。日志保留期由宿主 / journald 决定，插件不管' },

  // ── system：对话链路 ──────────────────────────────────────
  { key: 'textChunkLimit', section: 'system.conversation', scope: 'global', type: 'number', default: 4500, min: 200, max: 20000, step: 100, label: '单条消息字符上限', widget: 'number',
    apply: 'bot-restart',
    help: '超长回复按这个长度拆条；改后需重启机器人' },
  { key: 'historyLimit', section: 'system.conversation', scope: 'global', type: 'number', default: 20, min: 0, max: 100, step: 1, label: '群聊历史上下文条数', widget: 'number',
    apply: 'bot-restart',
    help: '未 @ 机器人的群消息也进上下文；0 = 不带历史。改后需重启机器人' },
  { key: 'processingTimeoutMs', section: 'system.conversation', scope: 'global', type: 'number', default: 1800000, min: 10000, max: 7200000, step: 1000, label: '单轮处理超时（ms）', widget: 'number',
    apply: 'bot-restart',
    help: '同一个 peer 的一轮处理超过这个时间会被判超时；改后需重启机器人' },
  { key: 'maxQueue', section: 'system.conversation', scope: 'global', type: 'number', default: 20, min: 1, max: 200, step: 1, label: '同 peer 排队上限', widget: 'number',
    apply: 'bot-restart',
    help: '同一会话的等待消息上限。群聊逐条处理，私聊合并等待中的消息。修改后需重启机器人' },
  { key: 'sessionIdleTimeout', section: 'system.conversation', scope: 'global', type: 'number', default: 1800000, min: 0, max: 86400000, step: 60000, label: '会话闲置回收（ms）', widget: 'number',
    apply: 'hot',
    help: '某个 peer 超过这个时长没有消息时释放其 agent（DB 会话保留，下次自动 resume）；0 = 不回收。每 10 分钟检查一次' },

  // ── system：访问控制（默认拒绝）────────────────────────────
  { key: 'access.c2cMode', section: 'system.access', scope: 'global', type: 'enum', default: 'allowlist', label: '私聊访问策略', widget: 'radio',
    values: [
      { value: 'allowlist', label: '仅白名单' },
      { value: 'open', label: '放行所有人（危险）' },
      { value: 'disabled', label: '全部拒绝' },
    ],
    apply: 'bot-restart',
    help: '默认拒绝：allowlist 且名单为空时谁都不理。open = 任何能私聊机器人的人都能驱动本机 agent' },
  { key: 'access.c2cAllow', section: 'system.access', scope: 'global', type: 'stringArray', default: [], label: '私聊白名单', widget: 'tags',
    apply: 'bot-restart',
    help: '对方的 openid；被拦截时日志会打印，加进来后重启该机器人即可放行' },
  { key: 'access.groupMode', section: 'system.access', scope: 'global', type: 'enum', default: 'allowlist', label: '群聊访问策略', widget: 'radio',
    values: [
      { value: 'allowlist', label: '仅白名单' },
      { value: 'open', label: '放行所有群（危险）' },
      { value: 'disabled', label: '全部拒绝' },
    ],
    apply: 'bot-restart',
    help: '默认拒绝：allowlist 且名单为空时所有群都不理' },
  { key: 'access.groupAllow', section: 'system.access', scope: 'global', type: 'stringArray', default: [], label: '群白名单', widget: 'tags',
    apply: 'bot-restart',
    help: '填群 openid（不是群号）；被拦截时日志会打印' },

  // ── system：控制台与安全 ──────────────────────────────────
  { key: 'console.host', section: 'system.console', scope: 'global', type: 'string', default: '127.0.0.1', label: '控制台监听地址', widget: 'text',
    apply: 'console-restart',
    help: '保存时会尝试在线切换；非回环地址会暴露到网络，务必保证 token 强度。改 host 时请同时改端口（避免旧实例占着同一端口）' },
  { key: 'console.port', section: 'system.console', scope: 'global', type: 'number', default: 6198, min: 1, max: 65535, step: 1, label: '控制台端口', widget: 'number',
    apply: 'console-restart',
    help: '保存后先用新端口起一个实例，成功才停旧实例；失败会回滚设置并保留旧控制台' },
  { key: 'console.sessionTtlHours', section: 'system.console', scope: 'global', type: 'number', default: 168, min: 1, max: 720, step: 1, label: '控制台会话有效期（小时）', widget: 'number',
    apply: 'hot',
    help: '登录会话在多久后过期；只影响之后创建的会话，已登录的不会立即失效。修改后即时生效' },

  // ── system：数据与维护 ────────────────────────────────────
  { key: 'media.ttlHours', section: 'system.data', scope: 'global', type: 'number', default: 168, min: 0, max: 8760, step: 1, label: '媒体缓存保留（小时）', widget: 'number',
    apply: 'bot-restart',
    help: '每个 bot 的 <cwd>/media 里下载的图片/语音缓存保留时长；0 = 永不清理。改后需重启机器人' },
  { key: 'audit.retainDays', section: 'system.data', scope: 'global', type: 'number', default: 90, min: 1, max: 3650, step: 1, label: '审计日志保留（天）', widget: 'number',
    apply: 'hot',
    help: '超过保留期的审计记录由维护任务每天清理一次' },
  { key: 'backup.autoDaily', section: 'system.data', scope: 'global', type: 'boolean', default: false, label: '每天自动备份数据库', widget: 'switch',
    apply: 'hot',
    help: '开启后维护任务每天最多生成一份 VACUUM INTO 快照到 <dataDir>/backups；只含 SQLite 数据' },
  { key: 'backup.keep', section: 'system.data', scope: 'global', type: 'number', default: 7, min: 1, max: 60, step: 1, label: '备份保留份数', widget: 'number',
    apply: 'hot',
    help: '自动/手动备份都按这个数量保留，超出的旧备份会被删除' },

];

const BY_KEY = new Map(SETTINGS.map((item) => [item.key, item]));
const SECTION_BY_ID = new Map(SECTIONS.map((item) => [item.id, item]));

/** 取设置项定义。 */
export function settingOf(key) {
  return BY_KEY.get(key) || null;
}

/** 该 scope 允许出现的设置项。 */
function itemsForScopes(scopes) {
  const allow = new Set(scopes);
  return SETTINGS.filter((item) => allow.has(item.scope));
}

/** 由默认值生成嵌套对象。 */
export function defaults(scopes = ['global', 'bot', 'profile']) {
  const out = {};
  for (const item of itemsForScopes(scopes)) setPath(out, item.key, clone(item.default));
  return out;
}

/** 深度克隆（只处理 JSON 值）。 */
function clone(value) {
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

/** 设置嵌套值。 */
export function setPath(target, key, value) {
  const parts = key.split('.');
  let node = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (node[part] === null || typeof node[part] !== 'object' || Array.isArray(node[part])) node[part] = {};
    node = node[part];
  }
  node[parts[parts.length - 1]] = value;
  return target;
}

/** 读取嵌套值。 */
export function getPath(target, key, fallback) {
  const parts = key.split('.');
  let node = target;
  for (const part of parts) {
    if (node === null || typeof node !== 'object' || !(part in node)) return fallback;
    node = node[part];
  }
  return node === undefined ? fallback : node;
}

function asStringArray(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (text !== '' && !out.includes(text)) out.push(text.slice(0, 500));
  }
  return out;
}

/**
 * 按 schema 归一化一层设置：类型纠正 + 边界截断 + enum 校验 + 未知键丢弃。
 * @param {object} input 原始对象（任意层）
 * @param {{scopes?: string[]}} [options] 允许的 scope 集合（global/bot/profile）
 * @returns {{value: object, warnings: string[]}}
 */
export function normalize(input, options = {}) {
  const scopes = Array.isArray(options.scopes) ? options.scopes : ['global', 'bot', 'profile'];
  const allowed = itemsForScopes(scopes);
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const value = {};
  const warnings = [];

  // 未知键：遍历叶子路径（json 型设置项允许任意子路径，不算未知）
  const known = new Set(allowed.map((item) => item.key));
  const jsonKeys = allowed.filter((item) => item.type === 'json').map((item) => item.key);
  for (const leaf of leafPaths(src)) {
    if (known.has(leaf)) continue;
    if (jsonKeys.some((key) => leaf.startsWith(key + '.'))) continue;
    warnings.push('未知设置项已忽略: ' + leaf);
  }

  for (const item of allowed) {
    const raw = getPath(src, item.key, undefined);
    if (raw === undefined) { setPath(value, item.key, clone(item.default)); continue; }
    const coerced = coerce(item, raw, warnings);
    setPath(value, item.key, coerced === undefined ? clone(item.default) : coerced);
  }
  if (value.tools?.capabilities) clearLegacyWorkspaceMarker(value.tools.capabilities);
  return { value, warnings };
}

// 旧工具页拆分读写开关后以 null 覆盖 workspace。只在合并后的副本中移除此标记，
// 避免 PATCH 在合并前丢掉清除操作。没有拆分开关时仍交给严格校验拒绝。
export function clearLegacyWorkspaceMarker(caps) {
  if (caps?.workspace === null && (typeof caps.workspace_read === 'boolean' ||
      typeof caps.workspace_write === 'boolean')) delete caps.workspace;
}

/**
 * 单项校验/归一化（供 core/config/deploy.js 在启动时逐项校验 DB 覆盖值）。
 * 非法值返回 undefined（调用方应丢弃该叶子，回落到部署配置，而不是用代码默认值）。
 * @returns {*} 归一化后的值，或 undefined
 */
export function coerceSetting(item, raw, warnings = []) {
  return coerce(item, raw, warnings);
}

function coerce(item, raw, warnings) {
  switch (item.type) {
    case 'boolean':
      if (typeof raw === 'boolean') return raw;
      warnings.push(item.key + ' 需要布尔值，已回落默认');
      return undefined;
    case 'number': {
      const num = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(num)) { warnings.push(item.key + ' 需要数字，已回落默认'); return undefined; }
      let out = num;
      if (item.min !== undefined) out = Math.max(item.min, out);
      if (item.max !== undefined) out = Math.min(item.max, out);
      if (item.step !== undefined && item.step > 0) {
        // 按步长小数位取整，避免 0.3/0.05 这类浮点尾数（0.30000000000000004）
        const decimals = (String(item.step).split('.')[1] || '').length;
        out = Number((Math.round(out / item.step) * item.step).toFixed(decimals));
      }
      if (out !== num) warnings.push(item.key + ' 已按边界/步长调整为 ' + out);
      return out;
    }
    case 'string':
      if (typeof raw !== 'string') { warnings.push(item.key + ' 需要字符串，已回落默认'); return undefined; }
      return raw.slice(0, 4000);
    case 'enum': {
      const values = Array.isArray(item.values) ? item.values.map((v) => (typeof v === 'string' ? v : v.value)) : [];
      if (typeof raw === 'string' && values.includes(raw)) return raw;
      // 允许自定义模板名一类的扩展值：只接受安全 slug，避免把路径写进配置。
      if (typeof raw === 'string' && item.allowCustom === true && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(raw)) return raw;
      warnings.push(item.key + ' 取值不在枚举内，已回落默认');
      return undefined;
    }
    case 'stringArray': {
      const arr = asStringArray(raw);
      if (arr === null) { warnings.push(item.key + ' 需要字符串数组，已回落默认'); return undefined; }
      return arr;
    }
    case 'json': {
      if (raw === null || typeof raw !== 'object') { warnings.push(item.key + ' 需要 JSON 对象，已回落默认'); return undefined; }
      try { return JSON.parse(JSON.stringify(raw)); } catch { return undefined; }
    }
    default:
      return undefined;
  }
}

/** 收集对象的所有叶子路径。 */
export function leafPaths(input, prefix = '') {
  const out = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    if (prefix !== '') out.push(prefix);
    return out;
  }
  for (const key of Object.keys(input)) {
    const path = prefix === '' ? key : prefix + '.' + key;
    const child = input[key];
    if (child !== null && typeof child === 'object' && !Array.isArray(child)) out.push(...leafPaths(child, path));
    else out.push(path);
  }
  return out;
}

/** 深合并：patch 里的叶子覆盖 base（对象递归，数组替换）。 */
export function deepMerge(base, patch) {
  const out = clone(base && typeof base === 'object' ? base : {});
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return out;
  for (const key of Object.keys(patch)) {
    const next = patch[key];
    const prev = out[key];
    if (next !== null && typeof next === 'object' && !Array.isArray(next)
      && prev !== null && typeof prev === 'object' && !Array.isArray(prev)) {
      out[key] = deepMerge(prev, next);
    } else {
      out[key] = clone(next);
    }
  }
  return out;
}

export const SECRET_MASK = '********';

/** 返回所有声明了 secret: true 的配置键路径。 */
export function secretKeys() {
  return SETTINGS.filter((item) => item && item.secret === true).map((item) => item.key);
}

/** 判断某叶子键是否为 secret 字段。 */
export function isSecretKey(key) {
  const item = BY_KEY.get(key);
  return Boolean(item && item.secret === true);
}

function normalizeEmbeddingUrl(raw) {
  const clean = String(raw || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/embeddings$/i.test(clean)) return clean;
  return clean + '/embeddings';
}

/** 深拷贝并对嵌套配置文档中的 secret 字段做只写脱敏（非空值替换为 SECRET_MASK）。 */
export function maskSecretDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return doc;
  const out = clone(doc);
  for (const key of secretKeys()) {
    const parts = key.split('.');
    let cur = out;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!cur || typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) { cur = null; break; }
      cur = cur[parts[i]];
    }
    const last = parts[parts.length - 1];
    if (cur && typeof cur[last] === 'string' && cur[last] !== '') cur[last] = SECRET_MASK;
  }
  return out;
}

/** 写入过滤：从嵌套 patch 中剔除未变更的 secret 占位符（SECRET_MASK 或空串），避免误覆写已保存凭据。 */
export function stripUnchangedSecretDoc(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = clone(patch);
  const removeAt = (obj, parts) => {
    if (!obj || typeof obj !== 'object') return;
    if (parts.length === 1) {
      const val = obj[parts[0]];
      if (val === SECRET_MASK || val === '') delete obj[parts[0]];
      return;
    }
    removeAt(obj[parts[0]], parts.slice(1));
    if (obj[parts[0]] && typeof obj[parts[0]] === 'object' && !Array.isArray(obj[parts[0]]) && Object.keys(obj[parts[0]]).length === 0) {
      delete obj[parts[0]];
    }
  };
  for (const key of secretKeys()) removeAt(out, key.split('.'));
  return out;
}

/**
 * 凭据合并护栏（配置写入层统一入口）：
 * 1) 剔除所有 secret 字段的掩码占位符（SECRET_MASK），绝不允许把掩码落盘为真实凭据；
 * 2) 当 patch 更改了向量或图像接口地址且未显式提供新的非掩码 apiKey 时，
 *    强制将对应 apiKey 置空，防止静默把旧密钥发往新端点。
 */
export function sanitizeCredentialMerge(existingDoc, rawPatch) {
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) return rawPatch;
  const out = clone(rawPatch);
  // 任何 secret 键上的 SECRET_MASK 占位符都一律剥离（保留显式 '' 以便清空）
  const stripMaskAt = (obj, parts) => {
    if (!obj || typeof obj !== 'object') return;
    if (parts.length === 1) {
      if (obj[parts[0]] === SECRET_MASK) delete obj[parts[0]];
      return;
    }
    stripMaskAt(obj[parts[0]], parts.slice(1));
    if (obj[parts[0]] && typeof obj[parts[0]] === 'object' && !Array.isArray(obj[parts[0]]) && Object.keys(obj[parts[0]]).length === 0) {
      delete obj[parts[0]];
    }
  };
  for (const key of secretKeys()) stripMaskAt(out, key.split('.'));

  for (const section of ['embedding', 'imagegen']) {
    const patch = rawPatch[section];
    if (!patch || !Object.hasOwn(patch, 'baseUrl')) continue;
    const endpoint = section === 'imagegen' ? imageEndpoint : normalizeEmbeddingUrl;
    if (section === 'imagegen' && patch.baseUrl && !endpoint(patch.baseUrl)) {
      throw new Error('请使用 HTTPS 生图接口或本机回环地址，地址不能包含凭据、查询参数或片段。');
    }
    const changed = endpoint(patch.baseUrl) !== endpoint(existingDoc?.[section]?.baseUrl ?? '');
    if (changed && !(typeof patch.apiKey === 'string' && patch.apiKey.trim() && patch.apiKey.trim() !== SECRET_MASK)) {
      out[section].apiKey = '';
    }
  }
  return out;
}

/** 给控制台的 UI 元数据（不含默认值里的敏感信息；本表无敏感项）。 */
export function schemaPayload() {
  return {
    groups: GROUPS.slice().sort((a, b) => a.order - b.order),
    sections: SECTIONS.slice().sort((a, b) => a.order - b.order),
    items: SETTINGS.map((item) => ({
      key: item.key,
      section: item.section,
      scope: item.scope,
      type: item.type,
      label: item.label,
      help: item.help || '',
      widget: item.widget || 'text',
      secret: item.secret === true,
      // 生效方式：hot（即时）/ bot-restart（重启机器人）/ dsh-restart（重启 dsh）。
      // 只在「系统设置」页展示，配置档页忽略。
      apply: item.apply || null,
      values: item.values || null,
      allowCustom: item.allowCustom === true,
      optionsFrom: item.optionsFrom || null,
      min: item.min ?? null,
      max: item.max ?? null,
      step: item.step ?? null,
      default: clone(item.default),
    })),
    sectionById: Object.fromEntries(SECTION_BY_ID),
  };
}

// 在 normalize 截断、补齐前检查原值。只改一项时必须与同档现有的另一项配对。
export function compactionPolicy(settings, base = {}) {
  const policy = { thresholdPercent: settingOf('compaction.thresholdPercent').default,
    retainPercent: settingOf('compaction.retainPercent').default };
  for (const source of [base?.compaction, settings?.compaction]) {
    if (source === undefined) continue;
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('上下文压缩策略需要百分比设置');
    for (const key of Object.keys(policy)) {
      if (!Object.hasOwn(source, key)) continue;
      const value = source[key];
      if (!Number.isInteger(value) || value < 1 || value > 100) throw new Error('上下文压缩百分比必须是 1 到 100 的整数');
      policy[key] = value;
    }
  }
  if (policy.retainPercent >= policy.thresholdPercent) throw new Error('近期原文保留比例必须小于压缩触发比例');
  return policy;
}
