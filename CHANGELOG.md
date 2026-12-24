# 变更记录

## 1.2.0-rc.1（2026-12-24，RC 候选版 · DSH 0.4+ 兼容 + DSH Go 移动端原生适配）

### 宿主兼容与升级提醒

- **放开 `engines.dsh` 上限**：改为 **`>=0.3.0-rc.1`**，同时兼容 DSH `0.3.x` 与 `0.4.0-alpha.1+` 及后续版本，不再为每个宿主预览/小版本锁死上限。
- **DSH 0.4 Workspace v3 适配**：兼容 `workspace` 存储域 v3（多目录环境），当 `attachSession` 因会话已归属其他工作区抛出 `WorkspaceSessionOwnedError` 时静默跳过并记录清晰调试日志。首次升至 DSH 0.4 前请备份 `$DSH_HOME/storages/workspace.json` 与会话目录（0.4 存储格式不可直接降级回 0.3）。
- **数据库 Schema 保持 v31**：与 `1.1.0-rc.1` 零迁移平滑衔接。

### DSH Go（手机端）原生界面适配

- **零依赖原生插件适配层**：新增 [lib/host/dsh-go.js](lib/host/dsh-go.js) 与 `package.json` `dshGo` v1 声明（通过 `ctx.inject(['dshGo'], ...)` 惰性挂载，对标准 DSH Web 宿主零影响；`keywords` 补齐 `dsh-plugin` / `dsh-bundle` 以支持插件市场索引）。
- **4 面板纵向交互架构**：主页 `QQbot-buddy` 采用顶部主题浅底 Bot 状态总览卡 + `Bot管理` 纵向导航（`机器人列表` / `白名单` / `控制台`，点击进入 3 个独立整页子面板）+ `插件设置` 可展开「插件入口管理」块 + 底部版本/作者/仓库标注。
- **8 个快捷入口实时可开关**：支持聊天顶栏按钮、输入框状态条、左侧栏入口、快捷面板、加号磁贴、`/qqbot` 命令、总览状态卡与 App 设置页入口，开关即时生效并持久化至 SQLite；提供「全部开启 / 仅保留常用（含 App 设置页）」快捷预设，并强制至少保留 1 个开启入口防锁死。
- **稳定性与协议合规**：状态条关闭时改为推送空文本平滑隐藏（不断流、不触发 `not-found` 诊断）；全动作统一 2.6 秒 `toast` 冷却节流防频控；支持配置可选 `console.publicUrl`（HTTPS 直接确认跳转，本地 HTTP 自动降级为复制地址）。

### 控制台登录体验与移动端适配

- **首次登录直接设置密码**：新增 `GET /api/auth/status`、`POST /api/auth/setup` 与 `POST /api/auth/password`；首次打开控制台自动进入「设置控制台密码」流程（至少 6 位，scrypt 哈希入库、不落明文文件），设置后立即登录，无需再手动 `cat console-token.txt`。
- **安全边界与忘记密码兜底**：非本机回环地址首次设密必须校验本机恢复令牌，防局域网/公网抢注；保留 `console-token.txt` 作为忘记密码与 CLI 脚本的本机恢复令牌；「系统设置 → 控制台访问安全」新增「修改/设置登录密码」面板（修改密码保留当前浏览器会话并注销其他旧会话）。
- **移动端 Web 控制台响应式修复**：修复窄屏下空状态卡片（`.empty`）挤压成 2 字竖排、多标签栏（`.tabs`）换行折叠以及面板头（`.panel-head`）溢出的排版问题。

### 原生绘图逻辑修复与去正则重构

- **修复旧草稿失效后 `update` → `create` 死锁**：此前当上一张绘图草稿已确认或过期时，若模型先尝试 `qqbot_send_image_card({ action: 'update' })` 失败，本回合会被错误锁定在修改态，导致下一步改用 `action: 'create'` 被拒。现在仅在存在有效待确认草稿时锁定修改态，失效草稿调用 `update` 直接引导模型用 `create` 一次成功。
- **去除脆弱意图正则，改由模型按结构化编号决策**：移除 `lib/qq/recent-images.js`、`lib/qq/image-results.js`、`lib/core/imagegen.js` 与 `lib/host/agent.js` 中靠关键词/正则猜测「改图/画图/引用哪张图」的启发式分支；统一把有效窗口内的近期图片与成品图以结构化编号清单提供给模型自行判断，并将近期图清单注入与 `inlineGenerated` 字节内联解耦，避免闲聊误触发或口语追改丢图。

### DSH Web 入口与官方 IM 连接器协同

- **插件详情页直达控制台**：[lib/client.js](lib/client.js) 接入 DSH Web 原生 `plugins.bundle.config` 槽位（key=`dsh-qqbot-buddy`，0.3 / 0.4 双兼容），在「插件 → dsh-qqbot-buddy」详情页直接展示「QQBot 大屏控制台」卡片与新标签打开按钮，同时保留会话头部「…」菜单入口。
- **官方 `dsh-im-connector` 同 AppID 冲突告警**：新增零依赖只读探测模块 `lib/host/im-connector.js`；当宿主同时安装了实验性 `@deepseek-ai/dsh-im-bundle` 并启用了相同 QQ `AppID` 时，启动日志会明确告警避免网关互踢，运行态快照新增 `imConnectorConflict` 字段（绝不读取宿主凭据密钥）。

## 1.1.0-rc.1（2026-12-22，RC 候选版，GitHub Pre-release & npm next）

### 升级前请读

- 首次可写启动将数据库升级至 **SQLite v31**（自 `1.1.0-alpha.3` 的 v23 连续升级，支持由 `1.0.0-rc.2` 的 v14 直接向前迁移）。升级前请先停写并完整冷备数据目录（`<dataDir>`）、插件目录、工作区和宿主配置；迁移单向向前，回退须恢复同一时间点的旧版本与备份。
- **单轨权限与白名单自动归位（v29）**：升级时自动将旧全局混合白名单按历史会话真实归属拆分至各 Bot 独立的 `bot_conversations` 台账（仅靠启动 JSON 配置白名单的实例也会完整保留），并清除系统设置里的混用全局 OpenID 框。新放行的群聊默认采用严谨隔离（`overrides.dataMode = 'strict'`），存量群保留原设置并可在「群聊与私聊」随时逐群切换。
- **可选依赖 `sharp`**：原生绘图的参考图拼版与 GIF 首帧提取依赖 `sharp`，安装后建议从插件目录核验可正常加载。

### 安全与数据隔离

- **P0 记忆事务保护**：修复 `lib/core/memory/store.js` 两处动态 `WHERE` 缺少外层括号导致 `data_mode=shared` 跨 Bot 覆写的问题；单条修改与归档增加 `changes > 1` 强制抛错回滚与修改前审计快照（`memory.snapshot`）。
- **工具能力上限与真实身份鉴权**：封死 `tools.capabilities.shell=false` 被白名单覆盖绕过；拆分 `memory.write` / `memory.update` 权限；`knowledge_save` 写入 `authority=admin`、`kind=rule` 或 `pinned=true` 时严格核验真实 QQ 发起人管理员身份。
- **严格群聊隔离**：群友召回严格限定当前群 `member_groups` 成员，并忽略撞机器人自身名字的别名，杜绝跨群群友串入；单群 `strict` 模式下记忆与向量检索完全屏蔽全机公共记忆与全局常驻知识。

### 群聊管理、QQ 官方 API v2 与对话体验

- **重构「群聊与私聊」工作台**：取消繁复的旧版双轨/多角色体系，收口为「管理员 / 普通成员」两级真实 OpenID 身份；支持按 Bot 独立准入（`allowlist / open / disabled`，切 `open` 需输入 `OPEN` 确认）、0 秒热生效一键放行与手动添加、群级配置档与 10 项覆盖项直存、以及按群筛选的群友库（`member_groups`）。
- **QQ API v2 新能力（v30 / v31）**：
  - 提取并按群独立保存群内名片 `member_nickname`（优先展示，不污染跨群档案）与私聊昵称/头像；
  - 接入 `GET /v2/groups/{id}/info` 与 `/v2/users/{id}/info` 自动同步真实群名、简介、人数与群主（仅补空备注，绝不覆盖手动命名），控制台提供一键同步按钮；
  - 按群保存群内身份 `member_role`（`owner` 群主 / `admin` 群管 / `member` 普通群员），迁移时自动回填已知群主，并在群聊发言标签 `[昵称 · 群主/群管]`、群历史、`【群友】` 召回、`qqbot:env` 和群友库展示（严格仅作聊天认知，不自动赋予 Bot 后台管理员权限）；
  - 群聊被动回复预算放宽至 60 分钟 / 50 次（遇非管理员群平台窗口拒绝时自动降级）。
- **会话工具与旁听回复优化**：`qqbot:env` 动态注入当前群名、`group_openid`、成员数与群主（不破坏 Prompt Cache）；新增只读本群工具 `group_info` 并升级 `member_lookup` 默认限查本群；明确区分 `[直接对话]` 与 `[群聊旁听 · 可选插话]`，支持 `[NO_REPLY]` 静默跳过不强行尬聊，末条纯水词时自动合并前 3 条历史做召回查询。

### 原生绘图与识图

- **独立使用机器人预设参考形象**：支持无用户附图时直接单传 `botReference="portrait"` / `"fullBody"`（如「给我画一张你吃饺子的图」），不再强制要求附用户原图；当 Bot 已配置参考形象时自动提示并拦截漏传。
- **多 Bot 同群确认隔离**：记录本 Bot 签发的 6 位草稿码，群聊未被 `@` 且非本 Bot 草稿时静默忽略其他机器人的 `确认生图 / 取消生图 / 修改需求` 与 `@他人 /命令`，彻底杜绝多机器人同群抢答报错。
- **主模型直看头像与结果回传**：当主对话模型支持图片输入且非独立视觉模式时，`qqbot_view_avatar` 直接返回头像图片块给主模型；保留原生绘图确认前短说明、逐张送达追踪、成品引用二改与修复后的活跃群画后点评。

### 控制台 UI 与上下文可视化

- **交互式上下文与提示词占比图（`ContextTreemap`）**：接入群聊详情、机器人上下文（支持按群筛选）与提示词预览 3 处入口，支持浅色 / 深色双模式自适应、Treemap / 明细条切换、真实缓存命中率展示，并支持**点击任意色块直接展开查看该段实际提示词正文**与一键复制。
- **体验统一**：新建 Portal 弹层 `MemberPicker`（彻底解决下拉裁切）、全站统一 `NiceSelect` 主题下拉框与底部悬浮确认保存栏 `FloatingSaveBar`（自动抬高右下角 Toast 避免遮挡）。

## 1.1.0-alpha.3（2026-12-20，GitHub 预览版）

### 升级前请读

- 本版通过 [GitHub Release](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/releases/tag/v1.1.0-alpha.3) 提供安装包，npm 预览通道保持在 `1.1.0-alpha.2`。支持 Node.js 24 及以上，已适配 DSH 0.3.0-rc.3。
- 数据库从 alpha.2 的 v21 升级到 v23。v22 新增头像缓存和机器人参考形象，v23 支持配置档覆盖参考形象。首次启动前请备份数据目录、工作区和宿主 profile，回退需同时恢复旧版本与对应备份。

### 对话、模型与控制台

- 改进 QQ 群聊、私聊和自适应批次中的图文顺序、引用和转发识别。可以按配置档限制头像查看及近期图片回看的范围和时限。原生 AI 改图取头像仍限发言人本人。
- 对话、视觉及任务模型可选择推理强度，群日报、关系评估、记忆提炼和绘图改稿可分别指定模型。改进日报采样、低推理配置和失败诊断。
- 工具页按用途分区，模型页可查看已加载会话的选择。绘图参考形象可由配置档继承或覆盖。

### 原生绘图与引用图片

- 新增 `qqbot_send_image_card`，主对话模型可创建和更新绘图确认卡片。回复拼版、回复面板或直接在原会话说明修改要求都可接续本人草稿。保留改图前的本人确认和旧版工具兼容。

- 修复手机引用图片时 QQ 仅在引用正文的附件行提供下载地址，导致改图找不到图片的问题。同一图片在关联消息中重复出现时只取一次。
- 修复引用正文附带多段上下文时，其它独立消息的图片导致目标引用图被整体拒绝的问题。只采用明确引用的素材。

- 支持把 QQ 附图或引用的 GIF 表情包首帧用于静态改图，确认面板标注「GIF 首帧」。需要可选依赖 sharp，提取失败时提示引用静态图片。

- 手机可先发送「修改需求」预填内容，再引用图片说明用途。补充按引用索引找图和独立 QQ 图片链接识别，缺图时明确提示并保留草稿。

- 修复 QQ 手机端直接回复绘图面板时，引用标识与发送回执不同导致改稿未匹配的问题。面板顶部显示六位草稿号，可直接引用最新面板说修改要求。

- QQ 改稿可按「原图」「主角」等自然语言换图和改词。支持回复最新面板，追问用途时暂存新图。可按本人近期消息找图，QQ 漏传引用附件时只按原索引恢复。

- 修复临时更换角色参考图时，提示词可能仍指向旧 Bot 预设形象的问题。入站采样可区分并行消息里的图片占位与实际引用附件。
- QQ 绘图确认面板限制长图预览高度，提示词使用块引用。张数、模型和尺寸移到顶部，按钮可用时仅在提示词下方保留一行操作与计费提醒。模型页新增按配置档开启的参考图拼版，多图改图时可在原会话预览编号和机器人形象。默认关闭。
- 绘图确认面板支持用自然语言修改当前草稿，可同时调整画面和替换一张参考图。修改用量单独统计，确认生成前不调用绘图接口。修复图号与形象名称之间省略空格时误提示附图的问题。
- 修复 DSH 0.3.0-rc.3 启动时跳过 Buddy 的问题。保留原有兼容版本，0.3.0-rc.1 起按 0.3 系列接受更新，包括后续预览版和正式版。0.4 及其预览版仍需单独适配。
- 群聊新增 `qqbot_view_avatar`，可应发言人请求通过视觉模型描述本人头像。默认仅本人，也可在配置档中允许查看本群已发言成员的头像。
- 机器人主页可以保存默认绘图形象和可选全身形象。确认面板按实际上传顺序给图片编号，支持在「修改需求」中按编号临时换图。新增 `qqbot_get_avatar`，可在群聊本人要求时把头像用于原生改图。
- 群友库在本地保留成功读取的头像，最多 30 天，每个机器人最多 512 张。删除成员或换绑应用会清理对应缓存。
- 系统设置新增外观，可切换主题、标准或紧凑布局。保留原有字号，偏好只在当前浏览器生效。
- 模型页新增按配置档选择的原生图像生成，支持 OpenAI 兼容的文生图、批量生成、参考图编辑和本地灵感。QQ 中由发起人预览提示词和参考图，可修改需求、确认生成或取消。按钮不可用时可回复文字指令。已有外部插件配置保持原行为。

## 1.1.0-alpha.2（2026-12-16，第二个预览版，npm next）

### 控制台

- 导航可收起，增大常用文字与控件，调整深色主题对比。机器人主页按运行、适用范围、权限与会话、上下文分区。
- 新增手动与扫码接入引导。已登记机器人可扫码重新授权，验证 AppID 一致后更新凭据。群友档案支持可用的 QQ 头像，机器人可使用本地头像样式。
- 配置档按常用设置和主题分组，支持搜索。显式绑定与默认回退分别显示，可直达适用范围，核对变更后返回原档。
- 记忆库、知识库、人格卡、群友库和表情包调整浏览与编辑路径。记忆列表及过滤框前移，仍可查看提炼和整理异常。日报计划与模板、日志和诊断也调整了入口和布局。

### 模型与长会话

- 配置档模型选择按机器人和绑定同步至 DSH 会话。模型候选按提供商筛选，QQ 可用只读 /model 查询当前选择。
- 修复聊天历史工具和群友提示截断 emoji 后可能生成残缺 JSON 转义的问题。新生成的提示会清理残缺字符，存储原文保持不变。
- 可按机器人检查已加载会话的异常、占用和压缩策略。单会话支持预览、备份、下一轮修复、取消和手动压缩。保存自动压缩比例后，待 Buddy 自然恢复会话时生效，保留会话 ID 和历史。

仍适配 DSH 0.3.0-rc.2，保留 RC.1 历史验收记录。数据库目标仍为 v21，升级和回退前请备份。

## 1.1.0-alpha.1（2026-12-15，首个预览版，npm next）

### 升级前请读

- 当前适配 DSH 0.3.0-rc.2，保留 0.3.0-rc.1 作为全量回归和真实 QQ 验收基线。详见[支持矩阵](docs/SUPPORT.md)。
- 首次启动将数据库迁移到 v21。先备份数据目录、机器人工作区和宿主 profile。回退需恢复匹配的旧版和备份，先核对日报投递情况，避免重复补发。
- 工具执行前再次检查权限。撤权后旧会话可能收到「未知工具」。宿主输入、维护任务和无法确认归属的输入不再借用 QQ 回复目标。

### 新增与改进

- 控制台采用暮色山谷主题，分别展示 QQ 连接和控制台状态。可从实时事件查看回合、模型步骤、工具、用量与回复回执。分档预算只作观察。
- 新增「定时任务」，汇总群日报计划、运行记录和送达待核对项。原 `#/reports` 仍可打开卡片模板。Buddy 继续负责触发日报。
- 切换机器人和配置档时保护未保存内容。数据抽屉标明目标机器人，表情包支持编辑名称和情绪标签。

### 修复

- 更新 QQ SDK 至 ^1.1.0，处理私聊合并时的纯附件与语音转写，修正按钮回调重复入箱和回复目标丢失。
- 改进断线重连、重复入站处理、重启后的会话归属和同机共享库的日报互斥。送达未知时保留人工核对入口。

## 1.0.0-rc.2（2026-12-09）

自 `1.0.0-rc.1` 以来累计的稳定性修复、系统级设置与工具治理一并收口为 `1.0.0-rc.2` 发布
（包含下方 `1.0.1-alpha.1` ~ `1.0.1-alpha.6` 仅本地提交的全部变更）。

### 破坏性变更提醒

- **访问控制默认拒绝**（自 `1.0.1-alpha.3` 引入）：`access.c2cMode` / `access.groupMode` 默认值由 `open`
  改为 `allowlist` 且白名单为空。从 `1.0.0-rc.1` 升级后机器人默认不再回应任何人，请在控制台
  「系统 → 系统设置 → 访问控制」加入白名单（或从「最近被拦的 openid」一键加白）。

### 工具治理 Stage 2–4 与工具/技能页重构（2026-12-03 – 2026-12-05）

- **工具治理 Stage 2**：单源能力定义、原生策略执行器、运行时守卫与数据库迁移 v14。
- **工具治理 Stage 3**：细粒度工具控制、工作区路径围栏（`workspace-guard`）、冷档位（`cold` tier）与仅宿主发现过滤。
- **工具治理 Stage 4**：退役默认别名 schema，提示词预览新增工具 schema 字符统计，精简 `buildToolGuide`。
- **工具与技能页改版**：由卡片网格改为单列手风琴面板，工具按 MCP 自动分组，技能按层级分组。
- **动态挂载与死锁修复**：解开被动宿主插件三重死锁、防半挂载锁死、隔离 Preset 缓存，补齐动态挂载逐工具准入、
  jobs 独立校验、并发去重与 `qqbot_enable` 精确核验。

### 入站调试追踪与日志诊断页（2026-12-03）

- 新增入站调试追踪（`inbound-trace` / `inbound-probe`）与控制台「日志诊断」页，抽离访问控制模块，
  修复网关、转发渲染、互动回调、SSE 与多模块稳定性问题。

### 控制台「系统 → 系统设置」（整机级设置）

- 新增页面 `/system`（左侧「系统」组），6 个分区：运行与工作区 / 对话链路 / 访问控制 / 控制台与安全 /
  数据与维护 / 关于与诊断。新增 14 个 `scope:'global'` 设置项，全部由 `core/config/schema.js` 驱动。
- 新增 `core/config/deploy.js`：**控制台（DB 全局层）> cordis 部署配置**，按叶子键覆盖；
  非法覆盖值逐项丢弃并回落到启动配置；来源只有 `控制台 / 启动配置` 两档，页面逐字段标注。
- **工作区根可在控制台改**（`workspaceRoot`）：保存后即时生效，只影响后续新建机器人
  （已有 bot 的绝对 cwd 不变）；页面提供目录选择器、新 bot 落点预览与「现有机器人工作目录」表。
- **访问控制可在控制台改**（`access.c2cMode/groupMode/c2cAllow/groupAllow`）：切到 `open`
  需要输入 `OPEN` 二次确认并写审计；保存时可选自动重启受影响的机器人（transport 启动时快照）。
- 对话链路四项（`textChunkLimit` / `historyLimit` / `processingTimeoutMs` / `maxQueue`）
  进入系统设置，保存后按标注重启机器人生效。
- **修复**：`maxBots` 真正校验（到上限创建返回 409 `max_bots`）；`media.ttlHours` 接进
  `startMediaCleanup`（0 = 永不清理）；新增 `audit.retainDays` 与每日审计清理维护任务。
- 控制台与安全：查看 token、重置 token（`auth.resetToken`）、吊销全部会话；均写审计。
- 通用 `/api/settings` 拒绝系统级 key（返回 `use_system_settings`），确保系统设置只能走带路径校验、
  `open` 二次确认与热更的 `/api/system/settings`。
- 数据与维护：DB 体积 / 主表行数、立即清理媒体、立即清理审计。
- 关于与诊断：版本 / 路径 / 运行时长 / 最近审计，一键复制脱敏诊断信息。
- 修正 README / USER-GUIDE 里「被拦消息可在消息流水查看」的错误描述：`accessPolicy` 在
  `flowRecorder` 之前 `ctx.stop()`，被拦消息不会进流水。
- 测试：新增 `deploy-merge` / `system-settings-store` / `console-system-api` 三组共 10 条；
  全量 828 条通过；`web/dist` 已重建。

### P1：默认配置模板 / 迁移向导 / 可运维

- **默认配置模板**（`settings(bot_id='', key='defaults')`）：只作为新建机器人/新配置档的种子，
  不参与实时继承；控制台「系统设置 → 默认配置」用配置档那套 5 组 tab 编辑，支持
  「应用到现有配置档」（默认 dryRun，先返回逐配置档 changes 预览）与「重置为内置默认」。
- **工作区迁移向导**：`POST /api/actions/migrate-workspace` 支持 `repoint`（只改 DB）与
  `move`（停 bot → 移目录 → 改 `bots.cwd` / `sessions.cwd` → 重启原来在运行的），
  默认 dryRun；单台失败会把已移动目录移回。控制台「运行与工作区」弹窗预览后执行。
- **被拦 openid 一键加白**：新增 `lib/qq/access-log.js` 内存环形缓冲（`onBlock` 写入、按
  openid+bot+kind 聚合），`/api/system` 暴露为 `accessDenied`；「加入白名单」走
  `/api/actions/access-allow`，写全局层并自动重启运行中的机器人，写审计。
- **控制台会话有效期**：新增 `console.sessionTtlHours`（1–720，默认 168），保存后热更 auth，
  只影响之后创建的会话。
- **数据维护**：`/api/system/backup`（`VACUUM INTO` 到 `<dataDir>/backups/`）、
  `/api/system/vacuum`、`/api/system/export`（脱敏配置快照）、`/api/system/backups`（最近备份列表）。
- 修正 README/USER-GUIDE 里「被拦消息可在消息流水查看」的错误描述。
- 测试：新增 `deploy-merge` / `system-settings-store` / `console-system-api` /
  `system-defaults` / `workspace-migration` / `access-log` 共 15 条；全量通过，`web/dist` 已重建。

### P2：恢复覆盖值 / 配置导入 / 自动备份 / 会话回收

- **单字段恢复**：控制台覆盖值旁新增「恢复」按钮，走 `POST /api/system/settings/reset`
  （删除全局层对应叶子并热更；需要重启机器人的项会提示）。
- **从机器人复制默认配置**：`POST /api/system/defaults/from-profile` 只取该配置档里
  "偏离内置默认"的键作为模板；默认配置页新增「从机器人复制…」。
- **配置快照导入**：`POST /api/system/import`，只导入 `settings.global` 与 `settings.defaults`，
  不碰 bots/profiles；数据页新增「导入配置…」（前端解析、≤5MB、确认后提交）。
- **自动每日备份**：新增 `backup.autoDaily`（默认关）与 `backup.keep`（默认 7）；
  维护任务发现当天没有备份就在启动/每小时检查时补一份，并按保留份数清理。
- **会话闲置回收**：`sessionIdleTimeout` 真正接线——`BotRuntime.disposeIdleSessions()` 每 10 分钟
  扫描一次，只回收不忙且超时的 peer；内存 agent 释放、DB sessions 行保留，下次照常 resume。
  超时值每次从 `runtime.cfg` 现读，保存即热更。
- **报表时区**：新增 `lib/reports/timezone.js`，用 `Intl` 做无依赖换算；日报的日期边界
  （`dayBounds`）、"今天/昨天"、小时分布、transcript 的 HH:MM、`daily.time` 的调度点都按
  `timezone` 计算（留空 = 进程本地时区）。控制台「运行与工作区 → 时区」可直接改。
- 测试：新增 `maintenance-backup` / `host-idle` / `timezone` 三组；全量 **839** 条通过，`web/dist` 已重建。

### 基础设施 1/3：日志级别（2026-11-22）

- `lib/logger.js` 的共享 state 增加 `level`（debug/info/warn/error，默认 info），`emit` 前过滤；
  `child()` 共用同一 state，根 logger 调 `setLevel()` 后子 logger 立即跟随。
- 保留 `debug` 布尔开关并兼容旧行为：`debug=true` 等价于 level=debug。
- 新增系统项 `log.level`（默认 info，apply hot），启动时与保存后都热更；
  `DEPLOY_KEYS` 增加 `log.level`，可用「恢复」回落到启动配置。
- 日志保留期仍由宿主 / journald 决定，插件只控制级别。
- 测试：新增 `logger.test.js`；全量通过。

### 基础设施 2/3：dataDir 迁移向导（2026-11-22）

- 新增 `POST /api/system/migrate-data-dir { target, dryRun }`：校验目标为空/可写/不在旧 dataDir 内 →
  `VACUUM INTO <target>/buddy.db` → 复制 `templates/ reports/ tts-media/ backups/` 与 token →
  只读打开目标库跑 `PRAGMA integrity_check` + 行数对比 → 写 `MIGRATION-README.txt` → 返回 patch 片段。
- 页面：「数据与维护 → 迁移数据目录…」，先校验再复制，结果里直接复制 patch；旧目录保留，
  改 `cordis.patch.yml` 的 `dataDir` 并重启 dsh 后生效（dataDir 是启动项，不做在线切换）。
- 测试：新增 `data-dir-migration.test.js`；全量 842 条通过，`web/dist` 重建。

### 基础设施 3/3：控制台 host/port 在线切换（2026-11-22）

- `console.host`/`console.port` 变成系统项（apply `console-restart`），并加入 `DEPLOY_KEYS`；
  启动时优先用合并后的 `runtime.cfg.console`，失败回退到 YAML 的启动配置。
- 保存时：探测新端口 → 写库/热更 → `runtime.restartConsole()` 起新实例 → 成功后交换并延迟停旧实例；
  任一步失败回滚本次保存，旧控制台保持运行。
- 只改 host 不改端口会拒绝并提示（旧实例占着同一端口）；新实例复用同一 auth/token 文件，cookie 按主机不按端口。
- 前端保存后展示"控制台已切换"与新地址链接。
- 测试：新增 `console-restart.test.js`；全量 843 条通过，`web/dist` 重建。

### 基础设施 4/4：per-peer 独立工作区（2026-11-22）

- 新增 `workspace.perPeer`（默认关，apply bot-restart）并加入 `DEPLOY_KEYS`。
- `BotRuntime.resolveSessionCwd(peer)`：开启时返回 `<bot cwd>/peers/<group|c2c>-<sha1(peer) 前 12 位>`；
  `createSession` 建目录、写 `meta.cwd`、`applyWorkingDirectory(agent, cwd)`、`record.cwd`；
  `persistSession` / `reset` 写真实 cwd（`sessions.cwd` 不再永远是 bot 根）。
- 开启后重启机器人，resume 时按新 cwd 迁移；关闭并重启可切回 bot 根。旧 peer 目录保留，
  可作备份（不自动清理）。persona.md / media / stickers 等 bot 级资源不受影响。
- 系统设置页新增开关与开启后的提示；测试：`host-per-peer.test.js`，全量 844 条通过，`web/dist` 重建。

### DSH Web 会话分组（web.grouping，2026-11-22）

- 新增 `web.grouping`（off/bot/peer/all，默认 off）：用**会话头 cwd** 做 DSH Workspace 分组锚点，
  `workingDirectory` 仍由 `workspace.perPeer` 控制实际文件目录——分组不改变工具读写位置。
- 新会话创建后调 `workspaceRegistry.create(projectCwd, title)` + `attachSession(sessionId)`；
  bot 模式标题 `QQ · <bot 名>`，peer 模式带 `type-hash6`，all 模式 `QQ · 全部会话`。
- 老会话的会话头 cwd 不可改，保持原分组；新增可选 `reset-sessions-grouping` 动作与页面按钮，
  逐 peer 换新 epoch（旧日志保留，上下文重置）。
- 只对 3081（qqbot profile 自带 Web，同进程）即时生效；3080 跨进程不在本方案范围。
- 测试：新增 `host-workspace-grouping.test.js`；全量通过，`web/dist` 重建。

### 修复：分组迁移补充非破坏性同步（2026-11-22）

- 原「重置会话并迁移分组」只换 epoch，不 attach 旧会话，页面看起来没变化。
- 新增 `sync-workspaces` 动作与「同步现有会话到分组」按钮：用 `sessionPersistence.list()` 的
  header cwd 匹配锚点，直接 `attachSession`，不改 cwd、不重置；bot 模式下老会话可全部进组。
- 保存 `web.grouping` 后自动执行一次 sync；peer/all 模式仍保留可选的重置迁移。
- 测试补充现有会话补登记；全量 845 条通过。

## 1.0.1-alpha.6（2026-11-22，仅本地 commit，未发布）

### 群日报配置与可观测性（预算 / 失败提示 / 每次运行日志）

- 新增 `daily.maxTokens`（默认 4096）：首次请求的输出预算，可在控制台「配置档 → 群日报」直接改，
  不用再改代码常量；日志会打印每次实际使用的预算。
- 新增 `daily.retryMaxTokens`（默认 8192）：首次没有正文时用更大的预算重试一次；
  配成 ≤ 首次预算即等于关闭重试。
- 新增 `daily.notifyOnFailure`（默认开）：生成失败时在群里回一条「失败原因 + /daily <日期> 补跑」，
  同一群同一天最多一次；「只生成不发送」或主动消息无权限时只记日志。低于阈值的正常跳过不算失败、不发。
- 新增 `daily.logRuns`（默认开）：开始（条数 / 样本 / 预算 / 模型）、跳过、完成（字数 / 耗时 / 重试次数）、
  投递（卡片 / 文本）各打一条「群日报 …」日志；**失败与投递失败的 warn 始终打印**，不受开关影响。
- 群日报分节的说明与各字段 help 一并重写，明确「预算太小 → 只思考不产出」这条因果。
- 新增测试：预算来自配置 / 关闭重试 / logRuns 关闭仍报错、失败提示开关与去重（8 条）。

## 1.0.1-alpha.5（2026-11-21，仅本地 commit，未发布）

### 修复：推理模型吃满预算导致群日报「模型未返回文本」

- 现象：11-19、11-20 的日报在 `daily_reports` 里是 `failed`，error=`模型未返回文本`；
  定时 23:30 到点、模型也调了，但群里一条都没发。
- 复现：用同一天的真实 transcript 直接打 `opencode-go / deepseek-v4.1-flash`，
  `max_tokens=1600` 时 `finish_reason=length`、`completion_tokens=1600` 全部算作
  `reasoning_tokens`、正文长度 0；把预算提到 4096 后 `finish_reason=stop`、正文是合法 JSON。
  也就是说「模型未返回文本」不是网络问题，而是推理把 token 预算烧完了。
- 修复：日报预算 `1600 → 4096`（`REPORT_MAX_TOKENS`），遇到「无正文」自动翻倍重试一次（8192），
  与 `tools/vision.js` 里已有的兜底策略一致；其它错误（鉴权/网络）不重试。
- 修复：日报生成失败过去只落库不打印，日志里看不出「今天没日报」；现在失败会 `warn`
  一条 `群日报生成失败 <日期>：<原因>`。
- 新增：`/daily [YYYY-MM-DD|昨天|前天]` 可以补跑漏掉的某一天（发到当前会话，不走主动消息）。

## 1.0.1-alpha.4（2026-11-18，仅本地 commit，未发布）

### 修复

- 工具页「每轮发送 + 未放行」假矛盾：兼容别名（`qqbot_send_image → qqbot_send_file`、
  `qqbot_send_emote → qqbot_send_sticker`、`qqbot_save_emote → qqbot_sticker_save`）与正名共享放行权限，
  旧勾选逻辑只按字面名字判断，导致正名放行、别名已声明却显示未放行。现在 API 返回 `aliasOf/related/force`，
  勾选按 related 集合判断、写策略只记正名；元工具 `qqbot_enable` 显示为「已放行（锁定）」。
- README 内嵌截图后的清单测试改为「相对路径 + 文件存在」（与 2026-11-18 README 改版一致）。

## 1.0.1-alpha.3（2026-11-17，仅本地 commit，未发布）

### 破坏性变更：访问控制默认拒绝

- `access.c2cMode` / `access.groupMode` 的默认值由 `open` 改为 `allowlist`，白名单为空即不放行任何人；
  中间件在缺配置时的回退值也一并改为 `allowlist`。**升级后机器人默认不再回应任何人**，
  需要先把 openid 填进 `access.c2cAllow` / `access.groupAllow`（群填**群** openid）。
- 被拦截时日志打印对方 openid 与应填字段，同一 openid 每进程只提示一次；
  显式配置为 `open` 时启动 warn「任何能私聊或在群里 @ 机器人的人都可以驱动本机 agent」。
- README 新增「访问控制（谁能触发机器人）」一节，含配置示例与 openid 获取方式。
- 新增 `test/access-defaults.test.js`：锁住 schema 默认值、中间件回退值、拦截日志。
- README「界面预览」改为内嵌控制台实拍截图（总览 / 配置档 / 工具与技能 / 群日报 / 知识库），
  图片放在 `docs/images/preview-*.png`。

## 1.0.1-alpha.2（2026-11-16，仅本地 commit，未发布）

### 新增：知识库分类 / 置信度 / 治理（可调阈值）

- 知识分类 `kind`：`meme`（梗/角色/黑话）/ `fact`（定义/事实）/ `lookup`（查证资料）/
  `rule`（真·群规）/ `other`，`knowledge_save` 新增 `kind/confidence/authority/sourceUrl/fetchedAt/pinned` 参数，
  source 自动拼成 `kb:<kind>:<slug>`，同主题原地覆盖。
- 治理元数据落库（migration v12）：`kind/confidence/authority/pinned/recall_count/last_recalled_at/stale_at/stale_reason`。
- **保护位优先**：`pinned` / `kind=rule` / `authority=member|admin` / 历史未分类（v1 迁移）永远不参与自动清理；
  群友写的群规/梗默认 `pinned=1`，并每轮注入（`【常驻知识】`，预算 `kb.pinnedInjectChars`），不依赖召回率。
- 召回统计：`kb.search` 命中时给文档记召回（1 小时节流），供治理判断热度。
- 知识治理 `kb.hygiene`：置信度低 + 召回少的知识软归档（可恢复），归档满 `kb.archiveTtlDays` 再物理删除；
  默认阈值全部调短：置信度阈值 40 / 零召回观察 14 天 / 冷召回观察 45 天 / 归档保留 **7 天**，均可在「配置档 → 知识库」调整。
- 控制台知识库页：分类/置信度/召回/保护位列，分类筛选、显示已归档、「知识体检」（先干跑预览再执行）、恢复归档。

## 1.0.1-alpha.1（2026-11-16，仅本地 commit，未发布）

这一版把 11-14 以来的修复与重构收进一个可回滚的提交（暂不 push、不 npm publish）。

### 新增

- **长期记忆可修改**：新增 `memory_update` 工具（状态变化改旧记忆而不是叠加新状态）；
  自动提炼命中近似去重时用新文本覆盖旧记忆；控制台记忆页支持编辑（`PUT /api/memories/:id`）。
- **知识库文档可编辑**：`GET /api/kb/docs/:id` 返回文档 + 分块，`PUT /api/kb/docs/:id` 按同 source 原地重建
  （docId 不变、FTS 同步）；控制台知识库页新增编辑抽屉。
- **工具页重构**：顶部统计卡（每轮发送 / 待唤醒 / 不可用 / 技能）、会话诊断独立页签、
  单一「装配状态」列替代「已装载/已声明/索引中」三列，去掉「可见/不可见」黑话；
  新增「刷新发现 / 清理失效」。

### 修复

- 生图/改图：被动能力激活后，被 `tools.restrict` 藏起来的全局工具无法重新放回 schema
  （`qqbot_enable` 报成功但下一步 unknown tool）——发现清单改为并入 `knownNames ∩ restrictableNames`。
- 记忆提炼把「生图工具报错」等临时故障写成长期事实：提示词加硬约束 + `isTransientToolNoise` 入库前过滤。
- 语音：`qqbot_enable` 装载校验只查能力开关、忽略白名单显式放行，导致「工具页显示索引中、模型却被拒」；
  统一改用 `groupAllowed`（工具页/激活/索引/装载同一口径）。
- 工具页装配状态误标：`canvas_state`/`view_canvas`（按需档却标每轮发送）、`working_directory`、
  force 注册的 `qqbot_enable`（不在白名单却标不可用）。

## 1.0.0-rc.1（2026-11-15）

与 `1.0.0-alpha.6` 代码一致，改动集中在版本号与发布流程：

- 版本号进入 RC：`npm publish` 先发 `next`，跑完独立安装验收再提升 `latest`
  （当前 `latest` = `next` = `1.0.0-rc.1`，所以带不带 `@next` 装到的都是这一版）。
- 仓库默认分支改为 `v2`；v1 线（`v0.21.0` 及之前）归档为 `v1-legacy` 分支 + `v1-archive` 标签。
- README 改为纯文本（控制台实拍集中在 `docs/SCREENSHOTS.md`），GitHub 安装命令去掉 `#v2`（默认分支即 `v2`）。
- 发布包仍不含 `docs/images/`、`docs/SCREENSHOTS.md` 与本地自定义模板。

## 1.0.0-alpha.6（2026-11-15）

### 新增

- **群日报**：定时（默认 23:30）按群汇总当天群聊并主动发送卡片；内置纸刊 `journal` 与深色 `dark` 两套模板，
  `/daily` 可手动生成。
- **自定义模板插槽**：`<dataDir>/templates/<名字>/index.html`，可选 `meta.json`（标题、描述、visuals 插画槽）与 `assets/`；
  控制台「群日报」页可实时预览、切氛围（模型选择 / 随机 / 指定）、一键应用与安装模板。
  随包自带最简示例模板 `custom/templates/minimal`（只用 HTML/CSS 读 `__CARD_DATA__`，不带任何素材）；
  需要按氛围换插画的模板，在 `meta.json` 里声明 `visuals`（槽位 / 素材 / 氛围 / 预设）即可，宿主动态内联素材。
- **关系增量**：每日按互动调整群友 affinity（-2..2），带证据校验、冷却与周上限，结果写审计。
- **消息流水**：新增 `flow_messages` 全量群消息层（门控前落库，含没 @ 的旁观发言），
  与原有的触发轮次 `messages` 分开配置保留期。
- **语音识别（ASR）**：入站 QQ 语音可走 DeepSeek 官方 / MiMo / OpenAI 兼容 / 本地 faster-whisper 转写，
  失败回退 QQ 自带识别；模型中心新增「语音识别」tab。
- **dsh Web 客户端入口**：通过 `dsh.client` 声明贡献客户端模块，在 dsh Web 会话头部「…」菜单里加「QQBot 大屏」，
  由 Host 半的同源 `/qqbot-dashboard` 302 跳到控制台。
- **深色主题**：自动 / 浅色 / 深色三态，顶栏一键切换，首屏由内联脚本防闪烁，登录页与全部页面同步。
- **审计日志页**：控制台集中查看 bot / 配置档 / 工具策略等写入操作。

### 改进

- 控制台信息架构重组：配置档的 15 个设置分节收敛为 5 个组 tab（对话与人设 / 模型与语音 / 能力与权限 / 记忆与数据 / 群日报），
  新增「模型」「群日报」「审计日志」页，去掉独立的「设置」页。
- 工具与技能页改为**装配三态**（已装载 / 已声明 / 索引中）与常驻 / 按需档位，配合索引指南让模型按需 `qqbot_enable`；
  支持「这里不声明」的轻量档位。
- 提示词拼合预览：有 live 会话时展示模型真正收到的分段与字符数，没有时回退模拟拼合，并提供提示词预算测算。
- TTS 供应商按 **默认音色 / 音色克隆 / 文字设计 / 语音识别** 四块拆分配置，新增 DeepSeek、MiniMax（默认 / 克隆 / 设计）、
  MiMo（克隆 / 设计）适配器，克隆样本可用文件选择器选本机音频。
- 发布包自带 `custom/templates/`，`npm run template:install -- minimal` 在 npm 安装后同样可用。
- 发布包不再携带 `docs/images/` 与 `docs/SCREENSHOTS.md`（截图只服务 GitHub），包体积 5.0 MB → 700 KB 量级。
- README 不再内嵌截图（npm 上的说明保持纯文本），控制台实拍统一放到 `docs/SCREENSHOTS.md`。

### 修复

- 卡片 / 转发 / 引用消息的结构化渲染与 `msgId` 引用补充。
- 工具自愈：会话重启后丢失插件工具时自动补挂，`/heal` 支持无 agent 时自建会话。
- 兼容别名与「不要臆造工具」提示，减少模型调用不存在的工具名。

### 打包与发布

- `package.json` 新增 `engines.dsh`（`>=0.2.2-0 <0.3.0`）与 `publishConfig`（`access: public`、`tag: next`）。
- 新增 `scripts/verify-standalone-install.mjs`（`npm run verify:standalone`）：`npm pack` 产物在全新 `DSH_HOME` 里的安装验收。
- 新增 `test/package-manifest.test.js`：守住发布包清单、导出路径、dist-tags 与 README 链接。

## 1.0.0-alpha.5（2026-11-12）

- fix(tools)：工具兼容别名与反臆造规则；`/heal` 支持无 agent 时自建会话。
- feat：消息流水与记忆闭环、卡片 / 转发 / 引用结构化渲染、工具自愈、模型中心与语音。

## 1.0.0-alpha.0 ~ 1.0.0-alpha.4

早期迭代：独立控制台与 REST API/SSE、配置档与作用域绑定、工具与技能白名单、SQLite + FTS5 记忆与知识库、
群友库 / 人格卡 / 表情包、图片与卡片发送、从 v1 数据迁移。逐次变更为 `git log` 记录。
