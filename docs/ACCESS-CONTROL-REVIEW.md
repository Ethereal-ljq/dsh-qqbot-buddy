# QQ Bot 权限隔离与访问控制审查

审查基线为 `dsh-qqbot-buddy` v2，版本 `1.0.1-alpha.6`，提交 `1b4bced`，日期 2026-11-29。覆盖普通 QQ 消息、互动回调、管理员命令、DSH 会话与工具、管理控制台、SQLite、文件和后台投递。QQ 事件字段以项目锁定的 QQ SDK `1.0.5` 实现为准。 [架构审阅](ARCHITECTURE-REVIEW.md) · [依赖锁](../package-lock.json#L233)

**结论。** 普通群聊和私聊已有默认拒绝的入口名单，对话也按 Bot 和会话拆分。互动回调、工具调用、出站投递和数据清理各自采用不同的授权规则，导致这些边界在后续路径上失效。应优先统一互动和管理员授权，修正跨 Bot 读写与出站归属，并修复群流水关闭后仍写入的问题。控制台应按整实例管理权限对待，涉及独立管理者时需要额外隔离。

## 身份与标识如何流转

| 标识 | 生成或来源 | 传递与用途 |
| --- | --- | --- |
| QQ `AppID` 和 `AppSecret` | 控制台登记，Bot 运行时从配置库读取 | QQ SDK 建立该应用的 WebSocket 连接和发送通道。一个内部 Bot 记录持有一组当前应用凭据。 [凭据加载](../lib/qq/gateway.js#L122) · [SDK 实例](../lib/qq/gateway.js#L278) |
| 内部 `botId` | 插件创建 Bot 时生成 `bot_` 加 6 字节随机数的十六进制文本 | 用于运行时、SQLite、出站路由和默认工作区。已有记录修改 `AppID` 会沿用 `botId`。当前数据库以 `botId` 为主键，`app_id` 无唯一约束。 [本地 ID 与 Bot CRUD](../lib/core/config/store.js#L21) · [Bot 表](../lib/core/migrations.js#L21) |
| 私聊用户 OpenID | QQ 私聊事件的 `author.user_openid`，SDK 转为 `senderId` | 同时用于私聊名单、发言者和私聊回复目标。内部会话为 `c2c:<userOpenID>`。 [会话推导](../lib/qq/middleware.js#L91) · [访问名单](../lib/qq/middleware.js#L288) |
| 群 OpenID 和群成员 OpenID | QQ 群消息的 `group_openid` 和 `author.member_openid`，SDK 分别转为 `groupOpenid` 和 `senderId` | 群 OpenID 决定群名单、`group:<groupOpenID>` 会话和群回复目标。成员 OpenID 标识本轮发言者，用于管理员判断、流水、群友库和模型上下文。一个群内的成员共享同一个群会话。 [群键推导](../lib/qq/middleware.js#L91) · [消息与发言者](../lib/qq/inbound.js#L242) · [管理员匹配](../lib/qq/commands.js#L124) |
| 昵称 | QQ SDK 提供的 `senderName` 或本地群友库资料 | 用于显示、日志和模型上下文。管理员仅精确匹配 `senderId`，插件没有读取 QQ 群主或群管理员角色。按应用和场景独立处理 OpenID，未经 QQ 契约验证不合并群成员身份与私聊用户身份。 [管理员匹配](../lib/qq/commands.js#L124) · [成员资料注入](../lib/host/recall.js#L249) |
| `peer` 和 `scope` | `peer` 由消息类型和会话 OpenID 拼成，`scope` 是 Binding 匹配模式 | 实际启用群聊和私聊，`channel` 在 peer 格式中预留。Binding 在一个 Bot 内按精确匹配、类型通配、QQ 通配、全局通配查找，同级比较优先值和创建时间，未命中用默认 Profile。保存 Binding 会校验 Profile 归属。 [标识与匹配](../lib/core/peer.js#L7) · [策略解析](../lib/core/config/store.js#L149) · [绑定校验](../lib/core/config/store.js#L395) |
| DSH 对话 Session ID | 插件对 `botId + '|' + peer + '|' + epoch` 计算 SHA-1，取前 16 个十六进制字符并加 `qqbot-` 前缀 | 通过 `(bot_id, peer)` 关联 DSH 持久化会话，进程内建反查索引用于出站。`/new` 递增 `epoch`，旧历史可继续存在于 DSH。该可重算标识只用于定位，会话授权必须另行校验。 [生成](../lib/host/agent.js#L52) · [创建与恢复](../lib/host/agent.js#L224) · [反查索引](../lib/host/agent.js#L977) |
| QQ 网关 Session ID、消息 ID、消息序号 | 网关握手和 QQ 消息字段由 SDK 接收 | 网关会话用于连接恢复。`messageId` 和 `msgIdx` 用于去重、引用和被动回复预算，`replyTarget` 与当前消息一起进入会话适配层。它们表示连接或消息的定位信息。 [SDK 连接装配](../lib/qq/gateway.js#L278) · [回复目标](../lib/qq/inbound.js#L313) · [被动投递](../lib/qq/sender.js#L381) |
| 控制台登录 Session ID | 登录成功后生成 32 字节随机 SID | 浏览器持有会话 cookie，SQLite 仅保存 SID 的 SHA-256 和过期时间。登录身份为整实例运营者，IP 与 User-Agent 是会话元数据。与 QQ 身份、DSH 对话 Session ID 分开。 [会话生成](../lib/console/auth.js#L43) · [登录与检查](../lib/console/auth.js#L305) |

SDK 源码交叉核对点为 `src/protocol/gateway/event-dispatcher.ts` 中的事件归一化，以及 `src/QQBot.ts` 中的 `deriveReplyTarget`。锁定版本只向消息中间件交付能生成回复目标的 C2C 和带群 OpenID 的群消息，频道及频道私信在这里被过滤。插件自己的 `peerInfo` 把非 `group` 归为 `c2c`，群字段缺失时又会回退到发送者。当前 SDK 对普通消息挡住了这些情况，插件归一化层仍应显式拒绝未知场景和缺失会话标识，尤其在升级 SDK 或新增事件入口时。 [插件归一化](../lib/qq/middleware.js#L91) · [构造与解析规则](../lib/core/peer.js#L7)

## 当前权限模型

| 入口或操作 | 当前执行规则 |
| --- | --- |
| 普通 QQ 消息 | `access` 是实例级部署配置。私聊按发送者，群聊按群 OpenID。两者默认 `allowlist` 且为空，即拒绝；也可设 `open` 或 `disabled`。名单在 QQ Transport 启动时装配，运行中更新需确认相应 Bot 已加载。放行一个群后，该群成员都可进入后续命令或聊天门控。 [默认配置](../lib/config-schema.js#L24) · [入口顺序](../lib/qq/middleware.js#L247) · [运行期配置](../lib/index.js#L199) |
| QQ 管理员命令 | 管理范围来自当前 peer 的 Profile，检查 `senderId` 是否精确命中 `admin.openids`。门控开且名单非空时才拒绝未命中者。`/daily`、`/heal`、`/new`、`/reset`、`/clear`、`/resume` 和 `/stop` 标为管理员命令。`/id`、`/help`、`/status`、`/tools`、`/skills` 等可由已放行用户调用。当前 QQ 适配层没有实现恢复栈。 [命令表](../lib/qq/commands.js#L21) · [授权公式](../lib/qq/commands.js#L124) · [恢复能力](../lib/qq/session-adapter.js#L169) |
| QQ 互动与原始事件 | 按钮、反馈和清空会话走 SDK 单独回调。互动事件根据 `scene`、`chat_type` 和 OpenID 推断作用域，按钮可以投喂 Agent，清空事件可重置 peer。主动消息同意与拒绝事件另行更新本地状态。 [独立订阅](../lib/qq/gateway.js#L471) · [互动身份](../lib/qq/interaction.js#L54) · [主动许可事件](../lib/qq/events.js#L204) |
| 模型与工具 | 生效 Profile 提供允许、拒绝、能力和技能策略。宿主全局工具走 `restrict`，插件工具走 agent scope 装配。常驻或按需控制模型看到的工具，常规调用没有通用的 QQ 成员角色校验。 [工具允许规则](../lib/tools/catalog.js#L382) · [宿主策略](../lib/host/tools.js#L223) · [插件装配](../lib/tools/index.js#L170) |
| 独立 Web 控制台 | 默认回环监听。登录 token 用 scrypt 校验，失败按来源 IP 限速。登录 cookie 使用 HttpOnly 和 SameSite=Strict，写请求校验 CSRF 头，绝大多数管理路由和 SSE 要求登录。登录后可管理实例内全部 Bot，`botId` 查询或请求参数用于定位数据。 [服务门控](../lib/console/server.js#L327) · [登录](../lib/console/api/auth.js#L20) · [路由](../lib/console/api/index.js#L1) |

## 数据隔离现状

| 数据面 | 实际归属与边界 |
| --- | --- |
| 对话历史和 DSH Web | DSH 历史随 Session ID 独立，插件按 `(botId, peer)` 记录当前 epoch 和映射。DSH Web 分组依据会话头目录，允许按 Bot、按 peer 或把全部会话放在同一分组。分组影响展示，插件没有借它建立用户访问权限。 [会话表](../lib/core/migrations.js#L54) · [分组锚点](../lib/host/agent.js#L395) |
| 消息流水 | 两张表按 `bot_id` 和 `peer` 写入。`flow_messages` 记录通过名单的群消息，位置在频率门控前。`messages` 记录触发轮次的内容和助手生成文字。两张表默认保留 14 天，清理实现存在跨 Bot 问题。 [流水结构](../lib/core/migrations.js#L269) · [群流水结构](../lib/core/migrations.js#L388) · [记录设置](../lib/core/config/schema.js#L131) |
| 长期记忆、知识库和群友库 | SQLite 使用 Bot 归属。记忆带来源 `peer`，自动召回和近似去重仍按 Bot 搜索。群友数据按 `(bot_id, openid)` 保存，记录没有群归属字段。知识文档按 `(bot_id, source)` 管理，常驻知识可进入同 Bot 多个会话。 [记忆去重](../lib/core/memory/store.js#L87) · [知识与群友表](../lib/core/migrations.js#L92) · [召回范围](../lib/host/recall.js#L180) |
| 媒体、工作区和附件 | 每个 Bot 的工作目录和媒体缓存默认分离，`workspace.perPeer` 可选择独立工作目录。QQ 工具工厂仍取 Bot 根和共享媒体目录。图片可写入 DSH 附件存储，日报及部分语音文件在插件数据目录下。工作目录、缓存路径、文件读写授权需要分别校验。 [工作目录](../lib/host/agent.js#L378) · [工具根目录](../lib/tools/index.js#L145) · [DSH 附件](../lib/qq/inline-image.js#L247) |
| 后台状态、凭据和备份 | 记忆作业按 Bot、peer、作业名保存，日报数据库按 Bot、peer、日期保存。Bot 应用凭据和语音供应商密钥可作为普通 SQLite 列保存，控制台普通视图脱敏。数据库备份包含原始库内容，系统配置导出的范围则不同。 [任务与日报主键](../lib/core/migrations.js#L205) · [日报表](../lib/core/migrations.js#L410) · [语音密钥存储](../lib/core/tts/store.js#L90) · [备份与导出](../lib/console/api/system.js#L951) |

## 优先修复项

P1 表示授权或数据边界缺口，应在扩大接入范围前处理。P2 表示依赖部署条件、资源碰撞或治理机制的风险。结论按当前实现和明确适用条件列出。

### P1 管理员空名单和读取失败会放行

默认 `admin.enabled=true` 且名单为空，因此任何通过普通入口名单的用户都能执行标记为管理员的命令。关掉门控或读取不到有效设置时，也会退回全部放行。一个被允许的群可能包含许多普通成员。相同成员在不同 Binding 下还会得到不同的管理权限。旧的 `/id` 说明仍提到昵称名单，容易误配。 [默认值](../lib/core/config/schema.js#L221) · [判定](../lib/qq/commands.js#L124) · [提示文案](../lib/qq/commands.js#L230) · [兼容测试](../test/qq-commands-admin.test.js#L323)

把“禁用管理命令”“名单授权”“允许成员自助操作”设计为三个显式策略。默认拒绝管理操作，配置读取失败也拒绝。若产品要允许用户重置自己的私聊，把它单独定义为自助权限。首次管理员由控制台登记。验收覆盖空名单、异常、昵称相同、群成员与管理员、私聊与群聊，以及 Binding 切换。

### P1 互动回调缺少普通消息和管理员授权

SDK 直接派发互动回调。插件的按钮投喂、清空会话分别检查配置和会话字段，然后直接调用 Agent 或重置接口，未检查实例访问名单或发起人管理员身份。当前协议设置映射没有提供 `interaction` 段，处理器按默认开启行为运行。按钮链路还没有保留结构化发起者，也未经过普通消息的同 peer 排队。真实 QQ 会向哪些人、哪些场景派发这些互动，需要真机核验。 [SDK 入口接线](../lib/qq/gateway.js#L468) · [按钮与重置](../lib/qq/interaction.js#L138) · [互动设置映射](../lib/qq/settings.js#L109) · [Agent 投喂](../lib/qq/gateway.js#L264)

从平台事件取得 Bot、peer 和发起者，先校验场景与准入，再校验动作权限。清空和消息命令共用重置授权及生命周期队列。对发起者缺失的事件，仅允许无副作用的确认。验收要求已拒绝或身份不明的事件触发零 Agent 操作、零重置，并验证重复事件只执行一次。

### P1 一个 Bot 会处理另一个 Bot 的出站事件

各 Transport 订阅相同宿主事件。适配器用全局索引找会话，返回记录前未检查会话所属 `botId` 与自己的 Bot 是否相同。双 Bot 本地模拟已确认一个回合调用两个发送器。错误 Bot 的提炼回调也可能带自己的 Bot 归属处理别的对话转录。真实 QQ 是否接受错误应用的发送请求仍取决于平台。 [订阅](../lib/qq/gateway.js#L291) · [反查](../lib/qq/session-adapter.js#L155) · [提炼归属](../lib/qq/gateway.js#L406)

出站事件由一个入口按登记的 Bot 和 session 分发，在缓存输出、发送、记录助理文字及提炼之前做归属校验。验收覆盖两个 Bot 和一个普通 DSH 会话，检查发送、流水、生成媒体和提炼各只调用正确的目标。

### P1 跨 Bot 记忆更新和流水删除

`memory_update` 在工具入口和 SQL 均只按记忆行 ID 更新，跨 Bot 更新已用内存库确认。两个流水清理器分别用本 Bot 默认配置档的期限，却对共享表执行只含时间条件的删除，双 Bot 合成数据已确认错误删除。绑定的 peer 期限也未参与清理。 [记忆工具](../lib/tools/data-tools.js#L124) · [记忆 SQL](../lib/core/memory/store.js#L118) · [清理装配](../lib/qq/gateway.js#L554) · [轮次清理](../lib/core/messages/store.js#L239) · [群流水清理](../lib/core/messages/flow.js#L183)

让 Store 在读取、更新和清理时接收可信归属，单条变更在 SQL 内同时校验主键与所有者。清理由一个进程级任务按 Bot 和 peer 应用生效期限。验收要求两个 Bot 和多个 Binding 的记录各自保留，离线 Bot 继续遵守保留策略，拒绝的更新不返回目标条目。

### P1 私聊、群聊和群友资料的读取范围过宽

历史搜索默认查同 Bot 全部轮次，历史工具接受覆盖目标 peer。自动记忆召回按 Bot，成员资料候选也按 Bot 读取。放行私聊和群聊意味着这些来源的数据可能进入同 Bot 的另一个群、私聊或模型请求。Bot 级知识库是已有共享设计，其内容仍应区分公共知识、群规、个人资料和模型提议。 [历史检索](../lib/tools/history-tools.js#L66) · [记忆召回](../lib/host/recall.js#L180) · [成员召回](../lib/host/recall.js#L249)

默认把原始聊天、个人记忆和成员画像限定在来源会话或授权范围内。共享知识应拥有显式可见范围，存量归属不明的条目默认收窄。对自动召回、主动工具、摘要、导出和任务都适用同一数据策略。验收使用一个私聊、两个群、两个 Bot，验证各路径只能读取授权集合。

### P1 消息记录关闭状态没有贯彻到写入点

网关传给群流水记录器的是协议设置视图，归一化时没有传递 `messages` 段，导致 `enabled` 和 `captureFlow` 的显式关闭值在记录前丢失。已用实际设置适配器、记录器和合成消息在本地确认。触发轮次及助手流水的写入入口也没有读取总开关。 [设置适配](../lib/qq/settings.js#L87) · [记录器接线](../lib/qq/gateway.js#L445) · [记录判断](../lib/qq/flow-recorder.js#L58) · [用户侧写入](../lib/qq/inbound.js#L365) · [助手侧写入](../lib/qq/outbound.js#L547)

在持久化入口统一读取当前 peer 的记录权限。读取失败时暂停持久化，保留必要的无内容诊断。隐私开关应分别标明本地流水、长期记忆、DSH 历史及供应商请求的覆盖范围。验收从真实装配入口验证两个开关，包括未触发、触发、助手回复和设置变更后的场景。

### P1 停用或删除 Bot 后，运行中连接未统一撤销

Bot 更新和删除 API 直接改库，控制台对应流程也只调用这些接口。停止连接和释放会话是单独动作。自动启动检查 `enabled`，手动启动和缓存 Runtime 路径没有统一执行同样的有效性约束。停用或删除可能留下仍订阅事件的旧 Runtime。 [Bot 管理 API](../lib/console/api/bots.js#L45) · [启停动作](../lib/index.js#L585) · [Runtime 查找](../lib/host/agent.js#L984) · [自动启动](../lib/host/agent.js#L1040)

让停用、删除和凭据轮换都经过生命周期入口。先拒绝新操作、解除事件订阅并清理运行态，再提交状态或清理数据。每次发送和新会话创建识别 Bot 是否仍有效。验收要求旧网关和待投递结果不能在停用后继续产生外部副作用，并明确运行中更新的生效时间。

### P1 模型工具的文件与发送权限缺少统一边界

文件发送有目录和真实路径校验，但工具以 Bot 根和 Bot 级媒体为默认根，独立 peer 工作目录不会改变这个授权范围。看图工具启用并装配后，读取本地图片时只按文件类型、大小等检查，之后可将图片交给视觉模型。自动补发图片会使用工具结果解析出的本地路径。文件与卡片工具接受显式发送目标，只检查目标格式，未统一校验是否属于当前会话或被授予跨会话发送权限。 [工具根目录](../lib/tools/index.js#L145) · [视觉读取](../lib/tools/vision.js#L95) · [生成图补发](../lib/qq/outbound.js#L340) · [文件发送](../lib/tools/send-file.js#L121) · [卡片发送](../lib/tools/send-card.js#L144)

通过受控附件引用和当前回合上下文传递文件与目标，文件访问在打开时校验 Bot、peer、资源类型和真实路径。默认只允许向本轮会话发送。跨会话发送需要单独授权和发送审计。验收使用自有测试文件，检查独立目录、符号链接、自动补发、视觉读取和跨 peer 目标遵守相同边界。

### P1 工具声明与执行权限未统一

空工具白名单回退能力默认值，未归类的工具可能进入允许集合。插件常驻工具在注册时应用策略，按需工具每步检查激活状态，已有会话在策略收紧后可能沿用旧工具。宿主规则加载失败时保留旧限制或继续运行。知识写入工具还允许模型提供来源权威、常驻标记等元数据，不能据此认定有管理员批准。 [允许判定](../lib/tools/catalog.js#L395) · [激活](../lib/tools/activation.js#L127) · [装配](../lib/tools/index.js#L170) · [宿主限制](../lib/host/tools.js#L223) · [知识来源](../lib/tools/data-tools.js#L424)

将能否执行工具、能访问哪些资源与是否展示给模型分开。授权以程序持有的身份和当前策略为准，模型只提交请求参数。共享知识发布、成员备注更新、读文件和主动发送应有明确权限，插件和宿主工具都纳入撤权测试。验收覆盖新增第三方工具、别名、原有会话撤权、按需激活和策略加载失败。

## 部署条件与治理缺口

### P2 全局名单与应用标识绑定松散

访问名单对所有 Bot 共享。控制台从一条被拦记录加白时更新全局列表，传入的 `botId` 主要决定清理哪条告警及重启哪个实例。不同在线 Bot 还可能因启动时快照而使用不同版本的名单。SDK 将字面星号作为通配匹配器，插件的名单校验接受字符串，因此允许名单应限制为具体 OpenID。修改 `AppID` 沿用旧 `botId`，旧会话和数据并不会随应用身份自动分离。 [加白](../lib/index.js#L771) · [名单校验](../lib/console/api/system.js#L306) · [运行时名单](../lib/qq/middleware.js#L265) · [AppID 更新](../lib/core/config/store.js#L303)

按应用与消息场景维护准入名单，将 `AppID` 变更作为显式迁移或新建 Bot。更新操作应报告各实例已应用的策略版本。对同应用多实例需求单独定义运行边界。SDK 通配规则见锁定版本的 `src/middleware/access-policy.ts`。

### P2 控制台是整实例权限，存在长期会话与凭据扩散面

任一已登录会话拥有全局配置、各 Bot 数据及高权限动作。已登录请求可读取控制台登录 token，状态接口还可带出 DSH Web 的鉴权链接。部分管理文件操作按管理员输入或记录定位本地路径，例如表情包登记和预览。控制台默认是 HTTP，非回环时默认 Host 检查放宽，登录 cookie 调用未启用 `Secure`。SSE 在建连时鉴权，已存在连接未绑定会话过期或撤销。 [控制台权限](../lib/console/server.js#L358) · [凭据读取](../lib/console/api/system.js#L486) · [DSH Web 入口](../lib/index.js#L23) · [文件管理](../lib/console/api/stickers.js#L58) · [Cookie](../lib/console/api/auth.js#L38) · [SSE 生命周期](../lib/console/sse.js#L124)

单人运维时保持回环和独立系统账号。若提供多人管理，使用具名身份、Bot 级 RBAC 和独立的高权限操作，凭据轮换与会话撤销应同步终止长连接。远程访问由受信任 HTTPS 入口保护，限定 Host 和可托管文件目录，避免将全局登录凭据作为普通页面数据返回。验收覆盖过期、退出、轮换、跨 Bot 路由、文件越界拒绝和审计可归责。

### P2 历史、缓存、文件和备份没有统一删除或分级规则

群聊正文包含结构化引用、群成员标识和附件信息，可进入流水、DSH、记忆或模型供应商请求。群聊转录、视觉、语音和日报的数据出站依相应配置执行。聊天日志也会记录正文片段与 OpenID。删除 Bot 能级联清理部分数据库表，`messages`、`flow_messages`、`daily_reports` 和 `job_state` 缺少 Bot 外键，工作区、旧 DSH 对话和备份有各自生命周期。日报卡片文件名缺少 `botId`，若不同 Bot 的 peer 字符串和日期碰巧相同，会指向同一个路径。DeepSeek ASR 使用账号认证时默认从系统用户的 DSH 凭据路径读入，另设 `DSH_HOME` 本身不会改变该默认值。 [聊天日志](../lib/qq/inbound.js#L328) · [日志与日报表](../lib/core/migrations.js#L269) · [删除 Bot](../lib/core/config/store.js#L318) · [日报图片路径](../lib/reports/service.js#L103) · [ASR 账号凭据](../lib/core/asr/adapters/deepseek.js#L42)

定义数据生命周期表，覆盖采集、模型传输、在线保留、删除、备份过期与恢复。默认最小化日志和模型上下文中的身份字段，为日志、备份和媒体按归属限制访问。给日报资产加入 Bot 和 peer 归属，将 DSH 和插件数据清理纳入同一删除流程。联调时使用独立系统账号或显式测试凭证，并验证旧数据不会在恢复时被重新暴露。

### P2 QQ 主动许可与本地出站授权未统一

QQ 的主动消息许可事件在独立处理器里更新进程内状态。Sender 仍依自身预算、错误分类和目标发送，日报也从独立后台入口投递。普通消息访问名单、回复频率和 QQ 主动许可属于不同判断，现有代码没有把它们折叠成统一的出站决策。 [许可状态](../lib/qq/events.js#L204) · [Sender 决策](../lib/qq/sender.js#L381) · [日报投递](../lib/reports/service.js#L129)

所有主动发送走同一个授权入口，明确 Bot 是否仍启用、目标是否可用、动作是否有授权，以及平台明确拒绝后的行为。现行平台能力与不同事件的实际覆盖面需要用独立测试应用验证。

## 建议的改造顺序与发布验收

1. **合并授权入口。** 收敛普通消息、互动、管理员命令、控制台和后台作业的身份模型。为每次操作携带可信的 Bot、QQ 应用、场景、peer、发起者、会话代数和回合标识。其余入口经明确的策略入口转为经过授权的动作。
2. **封住数据与副作用。** 连同治理开关一起修复 Bot 归属、历史检索、记忆更新、清理、文件和发送边界。回合开始时保存回复目标，创建、重置、回收和权限撤销使用同一生命周期协调。已有回归表明旧创建完成时可能覆盖新会话映射。 [会话创建](../lib/host/agent.js#L224) · [重置](../lib/host/agent.js#L539) · [映射更新](../lib/host/agent.js#L565)
3. **建立可重复的验收矩阵。** 用两个假 Bot、两个群、一个私聊、管理员、普通成员和未知发起者验证读、写、删、命令、工具和发送。每个拒绝场景都断言没有写入、发送或消费模型额度。加入撤权、重启、备份恢复、SSE 断开、并发重置和 QQ SDK 升级测试。真机只用独立测试应用、测试群和合成数据。
4. **完善审计归责。** 统一记录动作、结果和拒绝原因、发起者、Bot、peer 与策略版本，身份使用受控或脱敏形式。审计表当前记录时间、Bot、事件类型和详情，控制台登录记录以 IP 为主，无法从日志稳定区分多名操作者。 [审计字段](../lib/core/config/store.js#L412) · [登录审计](../lib/console/api/auth.js#L20)

## 验证范围

- 本次用 Node.js 24.22.2 跑了 18 个现有测试文件，共 172 项通过，包含访问控制默认值、管理员命令、互动、网关、会话、工具策略、存储和控制台鉴权内核。另用合成消息和实际设置适配器确认了群流水关闭失效。引用了上一轮在相同提交下的本地双 Bot 模拟，包括跨 Bot 出站、记忆更新、流水清理以及并发重置映射回退。
- 本次未连接 QQ 真机、真实模型供应商或运行生产控制台。互动事件在真实客户端的派发条件、不同场景 OpenID 的对应关系、平台是否接受错误 AppID 投递，以及具体部署的 DSH 沙箱和远程入口设置仍待隔离环境核验。报告中的建议和验收条件供后续修复使用。
