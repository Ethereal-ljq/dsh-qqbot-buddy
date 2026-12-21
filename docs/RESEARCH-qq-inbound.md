# Buddy QQ 消息接收改造前期调研

2026-12-18 · R0 · Buddy v2 未发布工作区，HEAD d228653，Node 24.24.0，QQ SDK 1.1.0。仅查阅公开源码、已有验收记录及本地合成事件。没有连接真实 QQ、读取生产消息、调用模型或更改接收逻辑。

## 结论与边界

建议先在 SDK 分发与 Buddy 入站消费之间验证一套统一的消息表示。优先解决引用归属、签名脱敏和消息合并后的附件丢失。暂不替换 SDK、连接、重投去重、权限或调度器，也不引入新数据库表。先做只读对照，再决定哪些部分需要迁移。

本文用三种证据。**Buddy 实测**来自此前专用测试 Bot。**本地复现**仅说明当前代码对给定输入的处理。**外部观察**包括其它项目的适配逻辑、测试夹具和实测笔记，用于补充场景，不能替代腾讯协议承诺或本项目真机验收。所有外部链接固定到调研所读的代码版本。以下结论基于 QQ 开放平台输入，未假设能通过 OneBot、客户端协议或未公开 API 回查任意聊天记录。

## 1. 建议先看的开源实现

| 项目及定位 | 可借鉴的具体实现 | Buddy 应保留的边界 |
|---|---|---|
| 腾讯 [qqbot-nodejs 分发](https://github.com/tencent-connect/qqbot-nodejs/blob/5763781b09a1b85fd688d6e7cb9ec5d6fcaadae5/src/protocol/gateway/event-dispatcher.ts#L138-L180)、[引用中间件](https://github.com/tencent-connect/qqbot-nodejs/blob/5763781b09a1b85fd688d6e7cb9ec5d6fcaadae5/src/middleware/quote-ref.ts#L136-L193) | 从场景扩展解析索引，103 再取第一个有索引的元素。引用内容和附件却来自第一个元素。保留 raw 可对照。 | 同时读取原始场景、元素与 SDK 结果。不要把 SDK 的两个派生字段视为两份独立证据。 |
| 腾讯 [openclaw-qqbot 附件](https://github.com/tencent-connect/openclaw-qqbot/blob/c6bb04a47219aabcd24aa50f6b9d87186a315542/src/middleware/attachment.ts#L55-L125)、[测试](https://github.com/tencent-connect/openclaw-qqbot/blob/c6bb04a47219aabcd24aa50f6b9d87186a315542/tests/quoted-attachments.test.ts#L69-L174)、[索引持久化](https://github.com/tencent-connect/openclaw-qqbot/blob/c6bb04a47219aabcd24aa50f6b9d87186a315542/src/features/ref-index-store.ts#L1-L33) | 当前消息和引用消息分开处理，去除重复 URL，补全协议相对地址，保留语音转写。引用索引使用内存镜像与宿主存储。 | 持久化索引不等于持久化图片。跨来源去重应保留每个引用位置。不要照搬媒体排列顺序。 |
| [NoneBot adapter-qq](https://github.com/nonebot/adapter-qq/blob/717390600f7282fc3e6473d17559cd0136aeb902/nonebot/adapters/qq/bot.py#L145-L181)、[回复测试](https://github.com/nonebot/adapter-qq/blob/717390600f7282fc3e6473d17559cd0136aeb902/tests/test_reply.py#L49-L112) | 从原始 ref_msg_idx 定位匹配元素，测试自动附带的 @、错位 @、回复 Bot。 | 精确匹配优先。无索引但有真实附件行的样本仍须支持。 |
| [Loping151/qbob](https://github.com/Loping151/qbob/blob/666f6788713019db22590818ee1c1db54c1c0bb1/qqbot_onebot/core/bot.py#L1229-L1284)、[格式变体](https://github.com/Loping151/qbob/blob/666f6788713019db22590818ee1c1db54c1c0bb1/qqbot_onebot/core/bot.py#L139-L195) | 官方事件转 OneBot。引用一条本身也是引用的消息时，从渲染文本恢复外层内容和附件；区分临时索引和稳定别名，处理缺字段与带空格文件名。 | 不把文字相似、昵称或文件名近似作为跨人选图依据。其单段展开策略不足以覆盖 Buddy 的 6 段、11 段样本。 |
| [AstraProject 消息解析](https://github.com/hetaoawa/AstraProject/blob/15a6ad938a5157e2855520099d4b531ab7244da2/astra-qq/src/main/java/top/hetaoawa/astra/qq/QqMessageParser.java#L20-L78)、[格式化附件](https://github.com/hetaoawa/AstraProject/blob/15a6ad938a5157e2855520099d4b531ab7244da2/astra-qq/src/main/java/top/hetaoawa/astra/qq/QqMessageParser.java#L293-L318)、[消息索引](https://github.com/hetaoawa/AstraProject/blob/15a6ad938a5157e2855520099d4b531ab7244da2/astra-api/src/main/java/top/hetaoawa/astra/api/MessageIndex.java#L5-L20) | 并行保留引用、合并记录、并行节点、作者、卡片、附件、解析完整度。按字段切分，可识别半角和全角冒号。 | 可借鉴其结构。保留未知状态，不把原始消息或临时签名持久化到模型上下文。 |
| [Yunzai-QQBot-Plugin 内置官方适配器](https://github.com/dndss/Yunzai-QQBot-Plugin/blob/1d173550be3738e6a39f9c7e4bc5285c9b4ac93c/lib/modules/qq-official-bot/lib/message/parser.js#L250-L296)、[节点解析](https://github.com/dndss/Yunzai-QQBot-Plugin/blob/1d173550be3738e6a39f9c7e4bc5285c9b4ac93c/lib/modules/qq-official-bot/lib/message/parser.js#L59-L145)、[混合记录样例](https://github.com/dndss/Yunzai-QQBot-Plugin/blob/1d173550be3738e6a39f9c7e4bc5285c9b4ac93c/test/forwardMessage.test.js#L7-L47) | 用内嵌 attachmentIndex 关联附件，校验类型与下标、保留插入位置，识别图片型贴纸和 @ 全体。记录中可同时有文件、视频和名为 jpg 的动图。 | 这是项目内置版本。标签只提供位置提示，不授权下载；对索引越界、重复、类型冲突保留未解析状态。 |
| [dsh-dungeon-master 附件中间件](https://github.com/SuperChipper/dsh-dungeon-master/blob/a0cc0d99b4013d9a167fc2eb3d8c698e76759f27/src/middleware/attachment.ts#L23-L75)、[图片编号](https://github.com/SuperChipper/dsh-dungeon-master/blob/a0cc0d99b4013d9a167fc2eb3d8c698e76759f27/src/media/forward-images.ts#L30-L99)、[测试](https://github.com/SuperChipper/dsh-dungeon-master/blob/a0cc0d99b4013d9a167fc2eb3d8c698e76759f27/src/media/forward-images.test.ts#L56-L138) | 同为 DSH 插件。合并批次保留多条引用，提取原文及引用里的转发图，按需下载，统一编号并用短引用区分素材。 | 其正则只取“图片”行。不能直接覆盖动图。转发记录中的图应单列，不能默认全部送去绘图。 |
| [AstrBot 官方 QQ 适配](https://github.com/AstrBotDevs/AstrBot/blob/9959dd5db92c2a3242a25d9673f3a6ee91f7b13d/astrbot/core/platform/sources/qqofficial/qqofficial_platform_adapter.py#L1028-L1074)、[附件分类](https://github.com/AstrBotDevs/AstrBot/blob/9959dd5db92c2a3242a25d9673f3a6ee91f7b13d/astrbot/core/platform/sources/qqofficial/qqofficial_platform_adapter.py#L803-L884) | 用独立 Reply.chain 表示被引用文字和多媒体；兼容字段对象和字典。 | 首元素假设仍存在。扩展名只能作为提示，最终按内容校验。 |
| [MaiBot 官方适配](https://github.com/Mai-with-u/MaiBot/blob/efa9bdfd15db291ffd4d1b861fa9b8bcd3f65b9c/src/plugins/built_in/qq_official_adapter/codec.py#L172-L197)、[LQBot 节点遍历](https://github.com/Dainsleif233/LQBot/blob/0ae1cef23af518d3fda95cd97e6187379b40eeee/src/libs/handler.ts#L32-L80) | 全量群消息正文可能只存在于元素中。MaiBot 排除 103 历史片段，LQBot 有限深度遍历嵌套和并行节点。 | 提取文字时保留角色、原始路径、层级和节点关联。不要把历史命令、旧 @ 或按钮内容当成本轮要求。 |
| [dsh-qqbot-suite 转发摘要](https://github.com/wu1yi2fan/dsh-qqbot-suite/blob/600544678fd4fefb8a81fd1b28de17ba77b0556f/history.js#L51-L103)、[历史预算](https://github.com/wu1yi2fan/dsh-qqbot-suite/blob/600544678fd4fefb8a81fd1b28de17ba77b0556f/history.js#L198-L251) | 把转发内容和当前发言人分开，按摘要长度计费，剔除附件长地址。 | 可复用 Buddy 已有的转发边界。原始结构保留在解析层，摘要只用于展示和召回。 |

## 2. 对 Buddy 最重要的现场差异

- **Buddy 实测** [多段记录和手机引用](PLAN-avatar-appearance-imagegen.md#12-引用正文中的附件行)中，QQ 103 可能直接提供附件，也可能只给结构化文本。两段、六段引用已成功恢复图片；11 段记录还带了其他图片，修复后按脱敏结构与前次真实地址组合验证。它们不能按“段数大于一就是转发”分类。
- **Buddy 实测** [绘图卡片](PLAN-avatar-appearance-imagegen.md#13-对话模型发送绘图确认卡片)中，同一草稿可能对应拼版和面板两条消息。引用面板后模型调用失败、回复拼版被旧测试脚本拦截是两个不同阶段。需要分别记录接收、匹配、下载、交给模型、工具调用、QQ 送达。
- **外部观察** [iR1s 的群聊采样笔记](https://github.com/Madokana127/iR1s/blob/fb0eeabc198e4fb0477662718f75badfaf071b7f/docs/qqbot-observed-shapes.md#L14-L44) 区分普通截图、系统表情、收藏表情和商城表情；测试群全量模式下 @ 与普通发言可共用 GROUP_MESSAGE_CREATE。它的观察只覆盖特定订阅和客户端，不能推出所有机器人都能看到这些事件。
- **外部观察** [AstraProject 的大记录样例](https://github.com/hetaoawa/AstraProject/blob/15a6ad938a5157e2855520099d4b531ab7244da2/astra-runtime/src/test/java/top/hetaoawa/astra/runtime/ChatHistoryFormattingTest.java#L260-L301) 规模为 82 节点、90 附件、32,748 字符。这是测试数据，不是 QQ 上限。Buddy 的引用正文补图函数目前限定 16,384 字符、96 行，超限应显示截断状态。识别条目、下载字节与发给模型的预算应分别限制。
- **外部观察** [qbob 字段观察器](https://github.com/Loping151/qbob/blob/666f6788713019db22590818ee1c1db54c1c0bb1/qqbot_onebot/core/fieldwatch.py#L1-L55) 比较字段路径发现结构变化。建议只记路径、类型、计数、截断和原因，不按其做法留存未知原文。

## 3. 特殊消息采样与回放清单

优先级按错用素材或误触发操作的影响排序。已有真实样本用于回放，不要求重新发送。下表是建议验证的变体，部分已有基础支持。

| 优先级 | 消息形态 | 需要验证的行为 |
|---|---|---|
| P0 | 场景索引、首元素索引和后续元素不一致 | 保留各自证据和路径，唯一匹配时才绑定，否则报告冲突；原消息 ID 与引用索引分开。 |
| P0 | 103 无索引、只有 TMP 类型临时索引、只有占位、只有引用正文 | 区分有内容但作者未知、有附件无地址、仅占位、无证据。临时索引不覆盖稳定来源。 |
| P0 | 引用引用、引用合并转发、平铺的多条关联消息 | 外层正文、外层图、内层图和旁支图分别编号；没有目标时不按最近时间随意补图。 |
| P0 | 附件行属性缺失、顺序变化、空格文件名、全角冒号、等号、CRLF、正文模仿附件行 | 元数据尽量恢复，独立做地址脱敏。格式不合法或来源不明时保留文字，不自动下载。 |
| P0 | 本条直接发图又引用同图、同文件不同签名、文件名相同但内容不同、第一张下载失败 | 去重底层媒体，不丢来源关系。保留缺图槽位；禁止按文件名合并。 |
| P0 | 同一图被 @ 即时触发、自适应批量触发、私聊合并输入，批次中多条消息各引用一张图 | 每条消息保留自己的引用和作者，回复目标及媒体授权各自核实。跨发言人、跨群、跨机器人不借用历史缓存。 |
| P0 | 直接引用拼版、文字面板、按钮预填再附图、真实 INTERACTION_CREATE | 区分消息回复、命令文本和交互事件。拼图预览不自动作为新参考图。旧面板不能授权新操作。 |
| P1 | 101 并行消息、102 合并记录、103 引用与 parallel_message 同时存在 | [上游分类示例](https://github.com/zhinjs/qq-official-bot/blob/98780f78726b7eadaab1629675b6ff8c4d279223/src/message/parser.ts#L28-L36)。按结构核实，保留父子关系和有序节点，不仅依赖数字；检测重复半段和多个相同节点。 |
| P1 | 文字夹多图、attachmentType/attachmentIndex、图片描述、内联顺序与附件数组不同 | [两类内嵌标签](https://github.com/Loping151/qbob/blob/666f6788713019db22590818ee1c1db54c1c0bb1/qqbot_onebot/onebot/segments.py#L17-L30)。保留前后文和显示顺序，索引按真实数组校验，未消费的附件单独保留。 |
| P1 | faceType 1、4、6，Unicode 表情、收藏动图、商城表情、截图 | [他人实测](https://github.com/Madokana127/iR1s/blob/fb0eeabc198e4fb0477662718f75badfaf071b7f/docs/qqbot-observed-shapes.md#L70-L78) 中 6 可伴图片，4 有时仅名称。无图片来源就保留表情语义；有图时避免重复计数。 |
| P1 | 空顶层正文、只在元素里有文本、引用自动 @、同时 @ 多人或全体、昵称含表情 | 区分真实提及与被引用的提及。模型能读到是谁说的话，但旧指令不会变成当前指令。 |
| P1 | 语音带或不带 ASR、SILK 与 WAV、引用语音、语音与文字混合 | [SDK 字段](https://github.com/tencent-connect/qqbot-nodejs/blob/5763781b09a1b85fd688d6e7cb9ec5d6fcaadae5/src/protocol/types.ts#L286-L302)。同一段语音保留一个身份，区分平台转写和本地转写，失败后记录原因。 |
| P1 | 视频与封面、无 MIME 文件、只有文件名、协议相对地址、重名文件 | 保留不可下载文件的名称和类型，封面不算用户图片，下载后核对格式。 |
| P1 | ark_data 小程序、网页分享、音乐、无标题卡片、卡片被引用 | 复用 [card-render](../lib/qq/card-render.js)，正文为空也保留卡片类型，封面、跳转链接与附件分开。 |
| P2 | 未知类型、嵌套过深、超大记录、超时、地址失效、重启后引用 | 单条内容降级不吞掉整批。记录缺失、超限、过期、下载失败等原因；先验证重启需求，再决定是否持久化。 |

## 4. 当前实现的最小对照

命令为 `node test/inspect-qq-inbound.mjs`。见 [合成探针](../test/inspect-qq-inbound.mjs)。使用真实 SDK dispatchEvent → quoteRef → Buddy createQuoteEnricher → referenceCandidates 和 renderQuoteBlock。无网络、无缓存历史、无数据库、无模型。A、B 为合成文件标识，原始场景索引默认为 A。输出是当前观察值，不把现有缺陷固化为预期断言。编号槽位包含可能不可下载的附件。

| 样本（共 20 个） | 当前工作区观察 | 下一步 |
|---|---|---|
| 标准附件、后续有图、并行节点同索引、独立直链、标准附件行（5） | 均得到 A，后四项由 Buddy 补回 | 保留为正例。 |
| 首元素无索引且带 B，后续 A 明确匹配（1） | SDK 和 Buddy 都选 B | 检查首元素的可信度和后续证据，再做决定。 |
| 首元素索引 B、场景 A、后续 A（1） | SDK 分发结果已为 B，Buddy 继续取 B | 保留原始场景索引。冲突时不可直接信任第一个元素。 |
| 并行节点无索引、仅占位、无类型行、无引用索引（4） | 0 槽位 | 缺乏可靠关联时可以拒绝，但应区分原因。 |
| 两层嵌套，深层 A（1） | 0 槽位 | 有界遍历，先构建关系再判断能否使用。 |
| 文件名有空格、无尺寸、无大小（3） | 0 槽位 | 分字段解析可选元数据。 |
| URL=、URL：两种分隔（2） | 0 槽位，渲染后的引用正文仍含合成签名字段 | 优先在解析失败时也脱敏。仅证实本地渲染结果，未发生真实模型传输。 |
| 同图直附与引用、同图签名轮换（2） | 都有 2 个编号槽位 | 同图展示两种来源或共享素材编号，另测实际下载次数。 |
| 首图无 URL、并行同索引有图（1） | 有 1 个槽位但地址仍缺失 | 在身份明确时补全同一附件的缺失字段，不改变图号。 |

此前手工中间件测试直接创建 refMsgIdx，可能绕过真实分发阶段的索引覆盖。新探针从原始事件进入。上述冲突为人为构造，尚无证据说明先前真实 QQ 丢附件就是这个原因。

另有两项静态代码差异。普通入站会同时处理本条和引用文件，[自适应批次](../lib/qq/adaptive.js#L319-L402)只下载本条附件并对末条本身构建候选；[私聊合并](../lib/qq/middleware.js#L102-L116)沿用首条状态，合并正文与直附文件，未见逐条汇集引用。这两项需要分别补回放。按默认门控，[强制 @ 和回复](../lib/qq/gate.js#L140-L156)可以先于自适应攒批触发，不能将所有现场问题都归入自适应模式。

## 5. 建议的首批工作与退出条件

1. 将签名脱敏与素材解析解耦，覆盖成功、格式不完整和冲突三类输出。用合成签名检查模型正文、诊断和历史摘要，禁止保留完整地址。
2. 用同一原始事件并行运行旧解析和只读新解析。记录本条、引用、转发、并行、预览各自的来源、索引、节点顺序及可用状态。对照阶段不额外下载，不增加模型调用，也不触发第二次回复。
3. 把上表 P0 做成有明确预期的断言。先覆盖索引冲突、缺字段和多引用批次，再接入现有下载器。消息去重、素材去重、发送目标三件事分别验证。普通对话、识图、绘图读取同一份可用素材描述。
4. 优先用已有脱敏样本。若要补真机采样，先选「手机回复一条已有引用的图文消息」「文字夹两张图」「同一张图同时直附与引用」「两条私聊分别引用不同图片」。另核对一次不 @ 的自适应批次。只在专用测试 Bot 另行协调，限字段路径、数量和匹配状态。

**进入接线阶段的建议条件**是已有可用图片没有退化，冲突案例不误取，识别失败时不泄露签名，引用中的命令不触发执行，普通与批量入口能分别解释引用归属。程序负责提取来源和授权，LLM 在已授权素材中决定用途与追问。是否新建附件数据库和通用工具，等看到重启、过期与跨轮复用数据再决定。
