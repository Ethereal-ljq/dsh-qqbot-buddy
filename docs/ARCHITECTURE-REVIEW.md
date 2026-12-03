# DeepSeek Harness QQ 机器人插件架构与设计审阅

审阅基线为 `dsh-qqbot-buddy` v2，版本 `1.0.1-alpha.6`，提交 `1b4bced`，日期 2026-11-29。范围覆盖插件、它使用的宿主接口和独立控制台。

插件把 DeepSeek Harness 的 Agent 接到 QQ，负责消息接入、会话路由、提示词和工具装配、数据存储及 QQ 投递。DSH 负责模型调用、Agent 循环、工具执行及会话持久化。当前最需要修的是多机器人出站、流水清理和记忆写入的归属。同一机器人内哪些群聊与私聊数据可以共享，也需要明确的授权规则。

## 系统边界

```mermaid
flowchart LR
    QQ[QQ 开放平台] <-->|网关事件与消息投递| Transport[每个 Bot 的 QQ Transport]
    Transport -->|Bot 与 peer| Host[插件 BotHost]
    Host <-->|会话创建、恢复和投递| DSH[DSH Agent 与模型服务]
    DSH -->|会话事件| Transport
    Host <--> Data[(插件 SQLite)]
    Transport -->|两层消息流水| Data
    Console[独立 Web 管理控制台] <-->|配置、管理动作、SSE| Runtime[插件运行时]
    Runtime --> Host
    Runtime <--> Data
    Data -->|群流水与对话转录| Jobs[日报与记忆提炼]
    Jobs -->|单次模型调用| DSH
    Jobs -->|日报投递| Transport
    DSH -->|历史与附件| DshData[DSH 会话存储]
```

`lib/index.js` 是 Cordis 插件入口和装配层。它打开 `buddy.db` 并迁移数据，读取部署配置，构造 store、事件总线、控制台和 BotHost，再装配 QQ Transport、工具工厂和后台任务。控制台与机器人运行在同一进程，部分模块初始化失败时主进程仍可继续，`/api/health` 报告的是控制台在线状态。`lib/client.js` 为 DSH Web 添加跳转入口，管理界面由独立 HTTP 服务托管 React 构建产物。 [启动与释放](../lib/index.js#L116) · [控制台服务](../lib/console/server.js#L272) · [探活接口](../lib/console/api/health.js#L7) · [DSH Web 客户端入口](../lib/client.js)

## 配置、会话与数据归属

| 对象 | 当前权威来源与边界 |
| --- | --- |
| 部署设置 | Cordis 启动配置经 SQLite 全局部署键逐项覆盖。访问名单、队列等由 QQ Transport 启动时读取，部分设置可立即应用，另一些需要重启 Bot 或 dsh。`dataDir` 在打开数据库前确定。 [部署合并](../lib/core/config/deploy.js#L72) · [运行时更新](../lib/index.js#L199) |
| Bot、Profile、Binding | 生效设置依次合并内置默认、全局层、Bot 层、命中的 Profile。Binding 按作用域精度、priority、创建时间排序，无匹配时使用 Bot 的默认档。Profile 切换会改变策略，继续沿用已有数据。 [配置合并](../lib/core/config/store.js#L149) · [匹配规则](../lib/core/peer.js#L47) |
| 对话 Agent | `(botId, peer, epoch)` 派生 DSH session ID，peer 是群聊或私聊。SQLite `sessions` 记录当前映射，DSH 持久化对话历史。在内存中按 peer 缓存 Agent，闲置后释放，下次按会话 ID 恢复。`/new` 递增 epoch，旧历史留存。 [会话创建与恢复](../lib/host/agent.js#L224) · [重置](../lib/host/agent.js#L534) · [闲置回收](../lib/host/agent.js#L843) |
| 消息、记忆和知识 | `messages` 记录进入对话链路的用户内容和助手生成内容，`flow_messages` 记录通过访问控制的群消息，包括未触发回复的发言。长期记忆、知识库、群友库和表情包按 Bot 存储。记忆召回和部分工具可以读取同一 Bot 下其他 peer 的数据。 [触发轮次](../lib/qq/inbound.js#L342) · [群流水位置](../lib/qq/middleware.js#L367) · [召回](../lib/host/recall.js#L175) |
| 文件与 DSH Web 分组 | 实际工作目录默认是 Bot 根，可开启按 peer 使用子目录。会话头 `cwd` 是分组锚点，可按 Bot、peer 或全体登记。旧会话只有在会话头与目标锚点匹配时能直接补登记，改变锚点通常需要新会话。每个 Bot 的媒体缓存另有清理周期。 [实际目录与分组](../lib/host/agent.js#L378) · [既有会话登记](../lib/host/agent.js#L454) · [媒体清理](../lib/qq/gateway.js#L542) |
| 控制台与后台任务 | 管理台默认只监听回环地址，token 换会话 cookie，写请求校验 CSRF 头。SQLite 使用 `DatabaseSync`、WAL 和 `user_version` 迁移，承载配置、审计及业务数据。日报状态按 `(botId, peer, day)` 存储，记忆提炼进度按 `(botId, peer, job)` 存储。 [HTTP 鉴权](../lib/console/server.js#L338) · [SQLite](../lib/core/db.js#L13) · [日报存储](../lib/core/reports/store.js) · [提炼状态](../lib/core/memory/collect.js#L99) |

## 关键执行链路

1. **入站。** QQ SDK 归一化事件，先去重和检查访问名单，再维护群历史和引用，写入全量群流水。命令可以短路。普通消息经频率门控后，由 SDK 对同一 peer 排队和合并，然后下载附件、处理语音和图片，并组装用户消息。群历史和引用作为消息内容送入 DSH。 [QQ 中间件](../lib/qq/middleware.js#L231) · [入站组装与投递](../lib/qq/inbound.js#L291)
2. **Agent。** BotRuntime 懒加载或恢复会话，装配 agent scope 的人设、环境和工具指引，按原话召回长期记忆、知识与成员资料。初始工具由 preset 和注册策略决定，全局工具用 `tools.restrict` 收窄，按需工具可以由关键词或 `qqbot_enable` 激活，激活状态保留在会话运行态。宿主执行模型和工具循环。 [Agent 初始化](../lib/host/agent.js#L234) · [提示词分段](../lib/host/prompt.js#L20) · [工具约束](../lib/host/tools.js#L223) · [每轮投递](../lib/host/agent.js#L792)
3. **出站。** Transport 订阅宿主 `session/event`，从 `assistant/message` 暂存文本，在 `turn/end` 发送最终文本、按需补发生图结果，并交给记忆提炼器。Sender 管理引用、气泡拆分后的发送、被动回复预算、主动降级与错误分类。入站等待 Agent 空闲，出站网络 I/O 由事件回调另行执行。 [事件订阅](../lib/qq/gateway.js#L291) · [出站处理](../lib/qq/outbound.js#L511) · [Sender](../lib/qq/sender.js#L381)
4. **后台任务。** 记忆提炼从已完成对话提取事实，群日报扫描近期活跃群、从群流水取样并生成摘要。两者经同一个 one-shot 模型适配器调用宿主 LLM。日报保存结果后渲染卡片并尝试投递，支持按设置执行群友关系更新。知识归档、缓存清理和数据库备份各有本地调度入口。 [单次模型调用](../lib/host/llm.js#L26) · [记忆提炼](../lib/core/memory/collect.js#L399) · [日报调度](../lib/reports/service.js#L248) · [维护任务](../lib/core/maintenance.js#L118)

## 主要不足与验收条件

优先级按影响排序。P1 涉及跨作用域的数据与副作用，或会话状态错误。P2 涉及恢复、运行稳定性和可维护性。

### P1 出站路由缺少 Bot 所有权校验

每个 Transport 都订阅同一个宿主会话事件。`findBySessionId` 用全局索引返回其他 Bot 的 record，出站却使用自身的 Sender。双 Bot 模拟中，A 的一个正常回合调用了 A 和 B 的发送器。真实平台是否接受 B 的请求取决于 QQ 标识和权限，重复发送尝试及流水、收集器的重复副作用已可由代码解释。 [订阅](../lib/qq/gateway.js#L291) · [全局反查](../lib/qq/session-adapter.js#L155) · [发送与提炼](../lib/qq/outbound.js#L530)

按 `sessionId` 找到所属 Bot 后单点分发。在创建文本和媒体状态前校验归属。双 Bot 加一个普通 DSH 会话的测试应证明，只有所属 Bot 发送、记流水和通知提炼器，普通 DSH 会话不创建 QQ 出站状态。

### P1 一个 Bot 的流水保留期会删除其他 Bot 的数据

每个在线 Bot 启动清理器，用自身默认 Profile 的期限扫共享库。两张流水表按时间全表删除，缺少 `bot_id` 和 peer 限定，也未考虑 Binding。内存库用两个 Bot 的记录验证了两张表都会跨 Bot 删除。 [取保留期](../lib/qq/gateway.js#L554) · [轮次清理](../lib/core/messages/store.js#L239) · [群流水清理](../lib/core/messages/flow.js#L183)

由一个进程级任务按归属与生效策略清理。若产品保留 Profile 级期限，按 `(botId, peer)` 分批处理。验收用两个 Bot 和同 Bot 下两个不同 Binding，逐一验证各自期限，且离线 Bot 的保留规则照常执行。

### P1 记忆更新未校验 Bot 归属

`memory_update` 有当前 Bot 的上下文，但调用 store 时只传记忆 ID 和更新字段。store 也仅按 ID 读写并返回更新结果。用内存库验证了 A 的工具能修改 B 的记忆。 [工具更新入口](../lib/tools/data-tools.js#L124) · [记忆更新](../lib/core/memory/store.js#L118)

由工具端传入可信归属，在 store 的查询与更新条件中强制携带 `bot_id`。验收时，同 Bot 的更新正常生效，另一 Bot 的记录保持原样，调用方也得不到该条记录。

### P1 会话独立但数据读取跨群和私聊

`chat_history_search` 默认搜索当前 Bot 的全部轮次，两个历史工具都接受目标 peer。自动长期记忆按 `botId` 查询。默认开启历史和记忆能力，因此同一 Bot 的私聊内容和其他群的内容可能进入当前群的模型上下文。QQ 访问名单控制入站，检索的授权范围由工具及 store 决定。 [历史检索](../lib/tools/history-tools.js#L66) · [记忆召回](../lib/host/recall.js#L180) · [默认能力](../lib/tools/catalog.js#L101)

由服务端从当前会话推导查询范围，原始历史和个人记忆默认限当前 peer，Bot 级共享知识和显式授权的共享记忆保留独立作用域。用私聊、两个群、两个 Bot 验证自动召回与工具查询均受同一规则约束。

### P1 创建与重置没有统一提交边界

`getOrCreate` 只合并并发创建。创建开始时读取 epoch，创建完成后仍可写入 SQLite 和内存。若中间执行 `/new` 或控制台重置，旧创建会把 `session_id` 写回新 epoch 的行。延迟宿主创建的本地模拟已确认这个状态。 [创建](../lib/host/agent.js#L224) · [重置](../lib/host/agent.js#L539) · [映射写入](../lib/host/agent.js#L565)

让创建、重置、回收共享 `(botId, peer)` 的生命周期协调，提交映射前校验生成代数或用带 epoch 条件的更新。验收要求旧创建在重置之后完成时被释放，内存、SQLite 与事件路由均指向新代。

### P1 配置的工具权限与执行权限未统一

白名单为空会回退到能力默认值，未归类工具可通过。宿主全局工具受 `restrict` 控制，插件侧工具在注册时过滤，按需工具的 `when` 每步只判断激活状态。配置收紧后，已有会话的插件工具可能继续沿用旧权限。宿主限制应用失败时会保留旧句柄或跳过。 [允许规则](../lib/tools/catalog.js#L382) · [工具注册](../lib/tools/index.js#L170) · [激活判断](../lib/tools/activation.js#L127) · [宿主限制](../lib/host/tools.js#L223)

UI 明确显示空名单的兼容行为，显式限制模式下默认拒绝未知工具。对高影响工具统一校验执行时权限，或在成功重建 agent scope 后提交策略。验收包括 Profile 收紧后旧会话立即遵守限制、限制装配失败时停用相关能力，以及按需激活只能改变声明状态。

### P2 日报生成和投递的恢复依赖进程内状态

调度用内存集合按日期去重。一次投递暂时失败后，本进程的后续扫描会跳过；在补跑窗口内重启则可能强制重新生成已有日报。手动生成入口和定时入口也没有共享这把锁。 [手动生成](../lib/reports/service.js#L167) · [去重与发送](../lib/reports/service.js#L248) · [强制生成](../lib/reports/service.js#L318)

在 SQLite 持久化生成、待投递、已投递、可重试和永久失败状态，让手动和定时统一认领。验收覆盖生成后重启、发送暂时失败、手动任务与定时任务重叠，确保只在需要时调用模型，并明确处理平台实际收件状态未知的场景。

### P2 数据目录迁移缺少一致的切换与恢复点

迁移先 `VACUUM INTO`，再复制文件并验证目标库，最终让用户改 Cordis 配置后重启。切换前仍可写入源库，切换后这些新增记录留在旧目录。日报图以绝对路径读取，复制文件后现有记录仍引用旧路径。复制过程中失败时，已经落地的文件也会使同一目标无法直接重试。 [迁移与验证](../lib/console/api/system.js#L811) · [日报图读取](../lib/console/api/reports.js#L77)

用暂存目录和资源清单准备迁移，切换时短暂停写或补齐增量，将插件资产引用转成相对路径。验收包括复制中断后可续跑、切换前最后一笔写入保全、旧目录移走后日报图片仍可读。

### P2 单进程的共享负载影响聊天时延

同步 SQLite、FTS 检索和 `VACUUM INTO` 与消息处理、HTTP、网关共享事件循环。群日报在一次扫描中并发启动到期作业，活跃群较多时会集中触发模型请求和渲染。当前影响规模需要按真实负载量测量。 [SQLite 连接](../lib/core/db.js#L22) · [同步备份](../lib/core/maintenance.js#L84) · [日报作业并发](../lib/reports/service.js#L248)

先为后台任务加并发上限并记录事件循环延迟、队列深度、召回耗时、入站到投递耗时。验收让高峰群消息、日报和备份同时运行，检查端到端 P95 和积压恢复。指标显示竞争后再决定哪些同步任务移交 Worker。

## 建议的边界与交付顺序

1. **先收敛数据与发送归属。** 让同一份 `botId`、`peer`、`sessionId`、epoch 和当前轮标识贯穿入站、执行、发送与审计。出站用对应轮次的回复目标，清理和记忆更新限定数据归属。优先加入双 Bot 的发送、清理与更新回归用例。
2. **再确定授权模型。** 产品需决定哪些记忆与知识可以跨群共享、由谁授予共享权限，以及存量记忆如何默认收窄。工作目录是执行位置，文件访问授权应由宿主沙箱或显式路径策略决定。独立目录创建失败会回退到 Bot 根，设置宿主工作目录失败会沿用宿主状态，因此需要为使用文件能力的会话明确失败行为。 [目录回退](../lib/host/agent.js#L234) · [宿主目录设置](../lib/host/agent.js#L511)
3. **统一生命周期与后台恢复。** 会话创建、关闭和重置走同一协调入口。日报使用持久化作业状态，数据迁移使用可核对的切换清单。现有 BotHost、Transport 与 Sender 的接口可以支撑前两步的修复，异步调度和备份可根据负载数据逐步调整。

## 验证范围

- Node.js 24.22.2 下，选取的 10 个现有测试文件共 67 项通过，覆盖会话、Web 分组、出站、工具策略、召回、日报和备份。本地模拟另外验证了双 Bot 出站串线、两张流水表跨 Bot 清理、跨 Bot 记忆更新及创建与重置并发时映射回退。
- 全套用例以单进程诊断方式运行，845 项中 767 项通过、78 项失败。失败包含沙箱禁止控制台监听回环地址、主目录写入限制，以及 ASR、TTS 和接口用例的断言失败，完整基线仍待复核。真实 QQ 和 DSH 端到端联调本次未执行，QQ 对跨 Bot 发送请求的实际处理仍待验证。 [现有 QQ 网关测试](../test/qq-gateway.test.js) · [真实 DSH 测试入口](../test/e2e/real-dsh.test.js)
