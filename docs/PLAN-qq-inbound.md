# Buddy 专项开发计划 · QQ 消息接收、引用解析与附件管理

2026-12-19 · [R0.2 电脑 QQ 实采](#r02-电脑-qq-首轮实采g0g5)已完成专用测试群 G0 验群与 G1–G5 共 5 条静默采样，5/5 经 `rebuildSample` 重建一致，连接与进程已全部退出。R4.2 两批和 R4.3 已离线验证，节点影子、本条和引用展示切换均默认关闭。开发基线为 v2 分支 d228653 叠加当前未提交工作区，Buddy 1.1.0-alpha.2、DSH 0.3.0-rc.3、QQ SDK 1.1.0。此计划不指定发布版本。

## 一、已确定的方向

保留腾讯官方 SDK，继续用它管理鉴权、连接、续连、事件分发和 QQ API。Buddy 同时读取 SDK 标准字段和分发后保留的原始事件 `raw`，逐步接管消息结构、引用归属、附件关联与上下文展示。普通对话、识图、绘图、历史和日报共享同一来源。LLM 负责理解用户意图、选择授权素材和追问。程序负责身份、权限、确认、目标与计费保护。

**混合视觉** 对话模型声明图片输入且设置允许时，优先把本轮授权的直附和引用原图按预算内联。独立视觉按需精读或读取未内联的授权编号。保留显式独立模式和关闭内联的选择。绘图沿用同一编号对应的原素材及确认流程。历史摘要、日报和关系提取只消费脱敏文字，图片占位没有下载权限。

沿用现有连接、去重、访问控制、频率门控、队列和宿主所有权。影子模式只比较同一事件的两份解析结果，业务只消费现行结果。保留现有绘图卡片和外部生图兼容。接收专项不拉起第二个网关，不重写 WebSocket，不为绘图另开接收器。普通群图长期存储、数据库迁移、SDK 升级、通用交互卡片和发版另行评估。

## 二、用例表来源与首批 R0.1 验收要求

运行 `node test/inspect-qq-inbound.mjs` 生成当前用例表。输入见[合成样本库](../test/qq-inbound.fixture.mjs)，统计见[离线回放](../test/qq-inbound-replay.mjs)。基线列保留各批修改前观察，当前列来自本机真实 SDK 分发，目标由专项计划的归属、权限和降级要求推导。表内没有真实 QQ 事件或实际下载凭据。

| 批次 | 数量 | 依据 |
|---|---:|---|
| R0 | 20 | 工作区原观察脚本的合成事件，对应[调研第 4 节](RESEARCH-qq-inbound.md#4-当前实现的最小对照) |
| R0.1 | 15 | [绘图联调第 12 节](PLAN-avatar-appearance-imagegen.md#12-引用正文中的附件行)记录的 2、6、11 段结构重建，另有 12 个合成正反例 |
| R1.2 | 24 | 有序节点 12 例，引用边界 12 例，均为本地构造 |
| R1.3 | 8 | 参考两个开源适配器的标签形态，本地构造图文顺序与异常输入 |
| R1.3 表情 | 14 | SDK 1.1.0 清洗器的标签语法和原调研中的外部观察，全部重新合成 |
| R1.3 转发 | 9 | 参考[转发渲染测试](../test/qq-forward.test.js)的条目、缩进和重复结构，本地构造正反例 |
| R1.3 卡片 | 16 | 参考[卡片渲染测试](../test/qq-inbound-card.test.js)的字段组合，另合成异常跳转、封面与直附图混排、原生节点和文字记录共存 |
| R2.1 | 10 | 以 R0 的图片结构合成同名、缺址、无文件名、超限、下载失败、重复和规格变化，另复用 R0 同图两例，不重复计数 |
| R0.2 电脑 QQ | 5 | 2026-12-19 专用测试群静默实采 G1–G5 的脱敏结构重建，均经 `rebuildSample` 与官方 SDK 1.1.0 再分发校验 |

### R0.1 初始要求

1. 读 [交接](../HANDOFF.md) 页首、[调研及样例表](RESEARCH-qq-inbound.md)、[真实联调第 9 至 13 节](PLAN-avatar-appearance-imagegen.md#9-真实-qq-自然语言改稿与直接引用) 和本计划。核对分支、HEAD、已修改与未跟踪文件，保留原状。不要从干净的 alpha.2 重建工作区。
2. 复用 [20 个样例观察脚本](../test/inspect-qq-inbound.mjs)。把合成事件提取为可复用的离线夹具，保留原命令。每个用例标注来源、输入作用域、证据等级、当前表现和目标行为。保留真实 SDK 的 dispatchEvent 起点。已有观察值不是正确性断言。
3. 把已通过的标准附件、后续元素、并行节点、独立链接、结构化附件行做成正例。补入已有两段、六段和十一段的脱敏结构，注明十一段是重建样本。覆盖只有占位、无索引、正文仿造附件、相同索引不同群、老草稿等拒绝或降级场景。不要记录真实群号、用户、消息 ID、原文、文件、地址或凭据。
4. 单独复现两类最高优先级差异。A 为原始场景指向 A、首元素为 B 或无索引、后续 A 明确匹配。B 为附件行采用 URL=、URL：或字段不完整，检查签名是否出现在引用正文、历史、诊断和模型输入。把已证实的问题与仅静态推测分开。测试观察器自身只输出合成别名与状态。
5. 产出可重复的对照表、正反例和本页验收记录。R0.1 的退出条件为原 20 例均可重放、输入不被测试串改、成功样本有断言、已知问题能稳定复现、离线运行无真实网络和写库。不得把错误行为固化为未来必须保持的结果。完成后可接续 R1.1 小批修复。

原命令为 `node test/inspect-qq-inbound.mjs`。可按影响范围运行 `node --test --test-isolation=none test/quote-ref-enrich.test.js test/quote-render.test.js test/inbound-probe.test.js test/qq-forward.test.js`。新增测试加入对应批次。已完成的 204 项绘图相关、34 项工具及 15 步回放留作基线，触及对应路径时再选跑。

## 三、阶段与退出条件

| 阶段 | 交付与实施顺序 | 通过条件 |
|---|---|---|
| R0 样本 | R0.1 建离线样本库。R0.2 复用[入站诊断](../lib/qq/inbound-probe.js)计时与清除逻辑，独立窗口和脱敏重建已离线演练。专用群实测待约。 | 各样例可追溯，区分专用群实测、脱敏重建、合成和外部观察。不以等待真人采样阻塞独立离线工作。 |
| R1 解析 | R1.1 独立脱敏并锁定输出边界。R1.2 从原始场景和节点还原有序消息、引用和作者。R1.3 逐项覆盖附件行、图文混排、转发、表情与卡片，接只读影子对照。 | 已知签名不出现在文字出口。冲突无法消解时不选图。旧正例不退化，未知节点有原因，超限可局部降级。影子出错不影响旧处理。 |
| R2 附件 | 分开记录消息来源位置与实际媒体。复用 [下载器](../lib/qq/attachment.js)、[引用索引](../lib/qq/quote-images.js) 和 [近期图片](../lib/qq/recent-images.js)。先验证按需下载、重复文件、地址轮换、失效、撤权和清理。 | 同一确定素材只取一次，各个出现位置可追溯。缺图保留槽位。冒名、换群、换 Bot、换档、换会话或过期后不能沿用旧授权。重启没有证据时明确失效。 |
| R3 入口 | 一次切一条路径。先即时群聊和私聊，再查 [私聊合并](../lib/qq/middleware.js)、[自适应批次](../lib/qq/adaptive.js)，识图和绘图已按同一组位置核对。R3.4 已核对历史摘要与日报。 | 同一原事件在适用入口的来源、顺序及缺失原因一致。批次逐条保留引用，旧 @、旧命令不触发，新消息不重复入箱，回复目标不变。 |
| R4 Agent 与验收 | R4.1 已验证历史图片回看、回合授权和 RC.3 工具补图。R4.3 日报修复已离线验收。R4.2 已用真实 SDK、隔离宿主和模拟媒体验证绘图确认、本条与引用混排、私聊合并及自适应历史的逐入口切换和回退。专用群差异待另约。 | 无任意目标、任意路径或外链取图能力。LLM 可从可用素材选图，歧义先追问。确认前绘图请求为 0，旧码、他人及重复确认无额外请求。记录回退实测和未覆盖项。 |

## 四、解析结果与信任边界

| 对象 | 最少保留的信息 | 使用约束 |
|---|---|---|
| 消息 | Bot、应用、会话、发言人、本条消息 ID、消息索引、场景引用索引、事件类型、时间 | ID、临时引用、稳定索引、发送回执分别保存。原始事件只用于本次内存内解析。 |
| 有序节点 | 路径、父节点、原序号、内容类型、来源、本条作者或记录内作者 | 本条、引用、关联、转发、并行、预览分开。作者未知就保留未知，不能按昵称归属。 |
| 附件出现位置 | 所属消息和节点、附件下标、显示次序、媒体引用、可用状态及原因 | 内联下标核对类型和数组边界。槽位、媒体实体与绘图输入序号分开。签名链接只给受控下载器。 |
| 解析诊断 | 可用、部分可用、占位、缺地址、冲突、不可识别或超限等原因，阶段计数 | 发现附件、匹配、下载、交给模型、被工具使用和最终送达分别计数。日志只留结构和统计。 |

引用决策先保留原始场景、元素和 SDK 派生结果。若场景明确、候选中仅一项可靠匹配，采用匹配节点。多项相互矛盾时禁止自动选图。没有精确证据时，仅在能证明来源的当前引用结构或同一作用域缓存中恢复。文字相似、时间接近、昵称相同、文件名相同均不足以绑定。确认卡片、拼版和转发封面不能默认为新素材。

## 五、影子模式、切换与回退

1. 对照点位于 SDK 分发后、可能覆盖引用字段或清洗内容的中间件之前。保留必要字段的只读快照，避免新旧解析共享可变对象。离线先对照，运行时默认关闭影子模式。
2. 同一事件只走一条业务链。影子解析只做有界计算，不另发消息、不访问模型、不下载、不改数据库、不更新缓存和回执。对照按归属、类型、顺序、完整度、重复、耗时和截断原因汇总。未知字段只记受限的字段路径、类型和次数。
3. 先在独立副本按入口启用新结果。出现串群、误认发言人、选错图、重复投递、暴露签名、确认前调用绘图或已验证样本丢失时，停止扩大范围。切回原入口，保留独立脱敏和冲突保护。已产生副作用的事件不得重放补发。验证切回后同类新消息仅处理一次。
4. 采样与联调分开。前者只看缺失场景的结构，不回复、不调用模型、不下载原图。只允许在另行协调并核对本机身份后用专用测试 Bot。普通群聊、非 @、私聊分别核实已有授权范围，不修改白名单来凑样本。旧标记和临时脚本均不复用。

## 六、工作区与验收记录

保留现有全部改动和未跟踪文件，不重置、不覆盖、不重复应用恢复补丁。生产服务 3081、机器人、数据库、会话和代理保持原状。未经明确要求不发真实 QQ 消息、不调用收费服务、不提交、不推送、不切版、不发布。联调身份只查本机交接，不写入仓库。子代理如需使用，仅限 Gemini Neon，输入仅用合成或脱敏数据。

每批在本页与 [HANDOFF](../HANDOFF.md) 顶部更新结果。记录日期、入口、版本、复现样例、修改范围、实际命令和结果、剩余限制及下一个动作。标明模拟或实测。临时路径、账号身份和环境状态只在本机交接保留。

| 日期 | 批次 | 证据及状态 | 下一步 |
|---|---|---|---|
| 2026-12-18 | R0 调研 | 已查阅 13 个开源项目，20 个合成场景已取得观察结果。未改动接收逻辑，未启动真机采样。 | 后续见 R0.1。 |
| 2026-12-18 | R0.1 离线 | [夹具](../test/qq-inbound.fixture.mjs) 保留原 20 例，新增 15 例。原命令从 SDK 1.1.0 分发，35 例重复回放且输入不变。目标断言修复前 24 通过、13 失败。 | R1.1 脱敏，随后隔离引用归属。 |
| 2026-12-18 | R1.1 离线 | 独立过滤附件地址，覆盖引用、召回、历史、调试追踪、下载日志及即时和自适应媒体降级。35 例 8 个检查点均无命中，专项 3/3。 | R1.2 核对原始场景及会话隔离。 |
| 2026-12-18 | R1.2 首批保护 | 唯一匹配改用 A，冲突不选图，引用库按会话隔离。35 例只剩 6 个附件行目标待验证。 | 先影子比较格式变体，再补完整有序节点。 |
| 2026-12-18 | R1.3 附件行影子 | 比较 13 例，7 例一致，6 例新增可恢复图片，仅统计。现行下载规则未放宽。 | 回到 R1.2 做有序节点，R1.3 其余项未完成。 |
| 2026-12-18 | R1.2 有序节点 | 原 35 例加 12 个节点样本。91 项本地和 6 项隔离 RC.3 网关测试通过。影子开关和回调失败不改变下载或投递。 | 按来源复核作者冲突、转发和卡片预览，暂不切换业务解析。 |
| 2026-12-18 | R1.2 引用边界 | 新增 12 例，引用作者冲突、记录和预览不参与自动补图。59 例离线回放、本地专项 136/136、RC.3 隔离专项 13/13。 | R1.3 内联附件。 |
| 2026-12-18 | R1.3 内联图文影子 | 8 个外部格式合成样本。67 例重放、148 项本地和 14 项隔离 RC.3 通过。 | 继续表情和贴纸。 |
| 2026-12-18 | R1.3 表情影子 | 81 例回放，88 项本地和 3 项隔离 RC.3 专项通过。显式附件位置优先，表情不能新增下载来源。 | 核对转发记录内的标签。 |
| 2026-12-18 | R1.3 转发影子与触发保护 | 修正影子跨层定位和现行链全文扫描误触发。90 例回放，163 项本地和 9 项隔离 RC.3 专项通过。 | 核对卡片节点与解析边界。 |
| 2026-12-18 | R1.3 卡片与解析边界 | 106 例回放，本地专项 187/187 和 RC.3 隔离网关 11/11。封面和图标不占独立直附图位置，限制异常跳转。 | R2 从同名、缺址与重复下载的离线对照开始。 |
| 2026-12-18 | R2.1 单事件媒体位置与下载复用 | 116 例回放。12 个下载场景保留 27 个位置，每轮模拟请求由 23 次降至 17 次。152 项本地、3 项语音及 11 项隔离 RC.3 网关通过。 | R2.2 核对缓存失效、撤权和清理。 |
| 2026-12-18 | R2.2 近期图片失效与清理 | 新增 5 项缓存状态测试。62 项本地及 21 项隔离 RC.3 网关、绘图专项通过。 | 继续核对未触发群图的地址缓存和会话边界。 |
| 2026-12-18 | R2.2 未触发群图与会话生命周期 | 原地址和本地副本共用原五分钟期限。101 项本地与 41 项隔离 RC.3 测试通过。 | 多图部分缺失与磁盘保留期。 |
| 2026-12-18 | R2.2 多图补取与磁盘清理 | 已验证只补缺位、重复下载、排队、换档、保留期及清理范围。 | R3.1 即时群聊和私聊对照。 |
| 2026-12-18 | R3.1 即时群聊、私聊及合并引用 | 即时 12 个媒体场景和 10 个作者及冲突场景双入口对照。私聊按原消息解析和保存，合并只投递一次。175 项本地、3 项语音和 52 项隔离 RC.3 专项通过。 | R3.2 自适应群聊批次。 |
| 2026-12-18 | R3.2 自适应群聊批次 | 历史保留逐条引用，末条直附和引用按原位置交付。换档、会话轮换及写权交接重新核对。225 项本地及 60 项隔离网关通过。 | R3.3 识图与绘图输入对照。 |
| 2026-12-18 | R3.3 识图与绘图编号 | 群聊和私聊各 12 例 27 个位置，覆盖缺位、重复、合并及独立识图权限。本地 123 项、隔离 RC.3 106 项通过。 | R3.4 历史摘要和日报。 |
| 2026-12-18 | R3.4 历史摘要与日报 | 群历史与两套流水保留逐条作者、引用和附件占位。日报按实际可见材料校验，混合视觉按需精读。本地 287 项、隔离 RC.3 80 项通过。 | R4.1 历史图片按需回看。 |
| 2026-12-18 | R4.1 历史图片按需回看 | 本人短期索引按识图、改图分别授权。RC.3 按编号回传图片块，自适应历史图不预取。本地 191 项、隔离 96 项通过。 | R4.2 绘图确认和逐入口切换与回退。 |
| 2026-12-19 | R4.3 群日报修复 | 低推理档、截断重试、失败诊断、全天抽样及控制字符清洗。新增 11 项，本地 100 项、隔离 RC.3 3 项通过。 | 返回 R4.2 绘图确认和逐入口切换与回退。 |
| 2026-12-19 | R4.2 首批 | 撤销失效绘图草稿，验证并发确认、三个入口切换及回退。116 例对照仅引用图文逆序改变展示。本地 166 项、隔离 RC.3 85 项通过。 | 继续验证本条混排及合并场景。 |
| 2026-12-19 | 关联需求 · 任务模型 | [模型中心](PLAN-dashboard-usability.md#模型工具与系统设置)支持按配置档单独选择日报、关系评估、记忆提炼及兼容改稿模型。离线 55 项、隔离 4 项和三种宽度的浏览器测试通过。 | 原 R4.2 后续范围不变。 |
| 2026-12-19 | 关联需求 · 动态推理强度 | 复用 DSH Web 目录，主对话、四项文字任务、独立视觉均可指定强度。切换联动、助手预设及已加载会话诊断已验证。[模型验收记录](PLAN-dashboard-usability.md#模型工具与系统设置) | 继续 R4.2 混排与合并场景。 |
| 2026-12-19 | R4.2 第二批 | 116 例单开本条展示仅“本条图文逆序”变化。私聊排队回退、自适应历史隔离、日报和关系证据通过。本地 239 项、隔离 RC.3 45 项通过。 | 协调 R0.2 受限采样，贴纸下标与绘图卡片真机复验另约。 |
| 2026-12-19 | R0.2 离线准备 | 116 例演练，71 例结构重建一致、45 例保留复核。新增 10 项，本地定向 103 项、隔离 RC.3 6 项通过。 | 已约电脑 QQ，按[操作单](QQ-INBOUND-SAMPLING.md)恢复专用环境，暂不启用私聊与非 @。 |
| 2026-12-19 | R0.2 电脑 QQ 实采 | 专用测试群静默实采 G0 验群 + G1–G5 共 5 条，5/5 重建一致（`replay: true`）。已验证双图原生顺序、回复与并行节点、二次引用临时索引、同图重传异键及 `faceType=6` 与夹在文字间的普通直附图共存。脱敏重建样本已并入夹具（合计 121 例，76 例可重建），本地定向 151/151 通过。连接与锁已释放。 | 进入聚焦隔离真实联调（混合视觉与历史回看、新版对话模型绘图卡片、边界抽检），绘图接口走本机模拟。 |
| 2026-12-19 | 隔离真实联调（RC.3） | 专用测试群 + 隔离 RC.3 宿主 + 真实对话模型 + 本机模拟绘图完成 4 轮实测：双图内联直看通过；回复助手文字追问近期图被保守边界拦截（未触发外部独立视觉实调）；引用改图首稿、拼版、确认面板与本人确认 1 次模拟 `/v1/images/edits`（2 张参考图）通过；二次引用嵌套记录未借内层图且无地址泄露。隔离 Bot 与临时端口已全部停止。 | 可选补验一次直接附图/引用的独立视觉精读及自然语言续改草稿，并评估回复助手文字时回看本人近期图的交互边界。 |

### R0.1 修复前对照

Node 24.24.0。运行 `node test/inspect-qq-inbound.mjs` 和 `node --test --test-isolation=none test/qq-inbound-replay.test.js`。模型指 assembleAgentBody 结果，log 和 flow 是两类流水写入函数的内存替身，history 为 SDK 前序历史，trace 为调试追踪，probe 为结构采样。未启动宿主、网络、下载、数据库或模型。所有输入均为合成，2、6 段按实测段落关系重建，11 段为重建样本，未使用现场地址。

| 范围 | 修复前观察 | 目标 |
|---|---|---|
| 5 项原正例和 2、6、11 段 | 都只取 A，未输出旁支正文 | 保留 |
| 场景 A，首元素无索引带 B 或索引 B，后续 A | SDK 索引分别为 A、B，Buddy 均取 B | 只认唯一匹配 A。无匹配且有冲突、同索引异图、场景自相矛盾均拒绝 |
| 同一索引换群 | 未复用旧图，却命中旧作者与正文 | 引用库也按会话隔离，同群保留 |
| 35 例合成地址检查 | quote 5，model、flow、log 各 9，trace 31，history 和 recall 各 1，probe 0。等号与全角冒号均进入引用、模型正文、两类流水和追踪 | 所有文字出口为 0。未证实任何真实传输 |
| 附件行 | 空格文件名、少尺寸或大小、两种分隔及换序均漏图 | 合法变体恢复，仿造、缺必要字段、无索引和占位不取图。重复来源保留两个位置，缺址保留槽位 |

### R1.1 脱敏验收

`node --test --test-isolation=none test/qq-media-redaction.test.js` 通过。原计划四个专项加 qq-inbound-trace、qq-inbound-card、qq-flow-recorder、qq-adaptive-gate 共 98 项通过。asr-inbound 首次启动 ffmpeg 受沙箱限制，单跑 `node --test --test-isolation=none test/asr-inbound.test.js` 3/3。测试保留普通网页、原事件和下载用地址，调试追踪仅对媒体地址脱敏，仍含正文及身份，不能直接作为样本导出。未清理历史存量。

### R1.2 首批保护

SDK dispatchEvent 后，按 raw 场景和三个已知节点列表核对，与 SDK 派生索引分开。向 quoteRef 提供当前引用的投影，保留原事件、本条索引、回复目标和每连接 500 条上限。跨群、私聊和新连接不共用条目。矛盾和超限时不将近期图片或原草稿当成引用。此处是现行链的归属保护，完整节点树和作者识别尚未接线。

`node --test --test-isolation=none test/qq-quote-selection.test.js` 4/4。新增首轮复现 3 项失败，分别为旧补图过程清空已匹配正文、近期候选回退和异常字段抛错。私聊、群聊同索引并发隔离通过。仓库默认缺 dsh-session，改用临时副本绑定已有 RC.3 依赖，模拟网关装配、私聊入站、群流水、群友收录 4/4。

### R1.3 附件行影子对照

- [观察脚本](../test/inspect-qq-inbound.mjs) 保留原命令。基线为修复前 Buddy 的引用图别名，SDK 列来自本次独立分发副本，当前列来自现行引用链，影子列只展示附件行候选。槽位含本条与引用。无地址不代表没有槽位，识别也不代表实际下载。
- [影子解析](../lib/qq/quote-images.js) 只在显式注入 `onReportComparison` 时对同一引用字符串做比较，网关默认不注入。输出仅含两边数量、顺序是否一致、超限和耗时。统计回调抛错时现行结果照常交付。影子没有下载、入库、发消息、模型调用或历史回填。
- 13 例比较中，文件名含空格、缺尺寸、缺大小、URL 全角冒号、等号、CRLF 加字段换序均只在影子得到 A。要求首段引用、类型、文件名、有效 QQ 下载地址、唯一签名和连续附件号。缺必要字段、歧义、错误域名和嵌套异图不选。维持 16,384 字符、96 行、4 张上限。未切换这 6 类格式的实际取图。
- RC.3 临时副本使用官方 SDK，模拟连接、DNS、下载和投递。两种冲突均只请求 A，同索引异图和只在影子识别的等号格式请求为零，四条各投递一次且回复目标未变。未连接 QQ 或调用真实模型。35 例回放全程无写库，额外网关和绘图测试使用隔离的测试数据。

本批最终专项通过 145 项，另有语音 3 项及隔离 RC.3 中筛选的 19 项（含前述 4 项网关）。复跑入口如下，最后一条在依赖已核对的隔离副本运行。

```bash
node test/inspect-qq-inbound.mjs
node --test --test-isolation=none test/qq-inbound-replay.test.js test/qq-media-redaction.test.js test/qq-quote-selection.test.js test/quote-ref-enrich.test.js test/quote-render.test.js test/inbound-probe.test.js test/qq-forward.test.js test/qq-inbound-trace.test.js test/qq-inbound-card.test.js test/qq-flow-recorder.test.js test/qq-adaptive-gate.test.js
node --test --test-isolation=none test/asr-inbound.test.js
node --test --test-isolation=none --test-name-pattern='SDK 1.1 引用冲突|有凭据：start|私聊入站|全量群消息|群聊入站|SDK 1.1 群图|SDK 1.1 私聊附件|手机引用未触发|私聊合并逐条|同一人可用上一张|引用缺失绝不|一次修改可以引用|手机引用面板|手机等待换图|主会话回复拼版|卡片接续暂存|绘图卡片拒绝' test/qq-gateway.test.js test/imagegen.test.js
```

### R1.2 有序节点和作者证据

2026-12-18，Node 24.24.0、QQ SDK 1.1.0，隔离依赖为 DSH 0.3.0-rc.3。先以现行链回放，再实现 [节点解析](../lib/qq/inbound-nodes.js)。[12 个新增样本](../test/qq-inbound.fixture.mjs) 均为合成。SDK 仅声明部分元素字段，节点作者、TMP 标记、102 和卡片预览的判断都需要后续证据，不能用来放行权限或断定真机故障原因。

- 在引用中间件修正 SDK 索引之前，从同一事件的标准字段与 raw 构建独立快照。以本条为根，按 msg_elements、msg_nodes、parallel_message.msg_nodes 顺序深度优先遍历，保留字段路径、父节点、列表下标和遍历序号。跨列表顺序不代表发送时序。引用、记录内、并行和本条的作者各自保留，缺标识留空。作者只对照同作用域标识，不由昵称、外层作者或正文推断。
- 原始场景、SDK 派生索引和本条索引分开。仅深层命中时保留路径，不补到外层。重复候选必须核对正文、类型和有序媒体，不能按相同文件名或脱敏后的占位判重。位置分别保留，只在事件内对相同 QQ 下载资源忽略单一签名轮换。缺地址保留槽位。首次补测发现脱敏后正文相同误判重复、部分缺址掩盖异图冲突，已在影子修正。
- 最深 4 层，最多 96 个节点（含本条）、96 个附件位置、16,384 码元正文。超限、异常、未知节点按路径记录原因。未遍历完整的直接候选不自动选择，过深旁支不取消已明确的外层引用。快照含会话和作者标识及脱敏正文，仅限本次内存计算，不能导出作诊断。
- 网关工厂仅允许显式注入 `onNodeComparison` 或 `onReportComparison` 开启相应对照，默认均关闭。前者在现行补全后只交付计数、状态、原因和耗时。影子不读取或更新历史缓存，单独标注现行链的缓存补图。诊断开关不会启用影子。

| 47 例的引用附件对照 | 数量 | 结果与边界 |
|---|---:|---|
| 数量、种类与媒体顺序相同 | 35 | 含双方均无附件。仅表示附件一致，作者或来源仍可能不同。 |
| 仅影子有图 | 8 | 原有 6 类附件行，另有相同节点重复和签名轮换各 1 例。未扩大实际下载。 |
| 现行从缓存补图 | 1 | 同群同索引，当前事件无原图。影子不读缓存。 |
| 现行有图、影子拒绝 | 3 | 同索引不同作者、102 顶层图、卡片预览各 1 例。现行仍可能使用这些图片，未将影子判断接管业务。 |

`node test/inspect-qq-inbound.mjs` 全部 47 例可重复分发，输入未被改写，八个既有文字检查点未检出合成地址。下列首条命令本地 91/91，第二条仅在已核对依赖的 RC.3 临时副本运行，6/6。网关用官方 SDK 和模拟连接、DNS、下载及投递。关闭影子、开启影子及节点回调抛错各重放 4 条，每组仅下载 A 一次、按原目标投递 4 次。未访问真实 QQ、生产或模型，未部署。

```bash
node --test --test-isolation=none test/qq-inbound-nodes.test.js test/qq-inbound-replay.test.js test/qq-quote-selection.test.js test/quote-ref-enrich.test.js test/inbound-probe.test.js test/qq-media-redaction.test.js
node --test --test-isolation=none --test-name-pattern='SDK 1.1 节点影子|SDK 1.1 引用冲突|有凭据：start|SDK 1.1 群图|手机引用未触发|SDK 1.1 私聊附件' test/qq-gateway.test.js
```

### R1.2 引用边界

[用例表](../test/inspect-qq-inbound.mjs) 由[夹具](../test/qq-inbound.fixture.mjs)与[回放器](../test/qq-inbound-replay.mjs)生成。R0 原 20 例见[调研第 4 节](RESEARCH-qq-inbound.md#4-当前实现的最小对照)。R0.1 补 15 例，其中 2、6、11 段的来源是[绘图联调第 12 节](PLAN-avatar-appearance-imagegen.md#12-引用正文中的附件行)的脱敏结构。R1.2 节点与边界各补 12 例，均为本地合成。基线列为各批修复前观察，当前列由本机 SDK 重放，目标列为开发断言。记录中的 A、B 是合成图标识。暂未采集真实消息。

- [边界测试](../test/qq-quote-boundaries.test.js) 先跑原 3 例和新增 12 例，12 项失败。现行链只采用拒绝方向的保护，影子候选仍不参与业务。仅比较相同作用域、同层命中索引的作者字段与原缓存作者。异作者不使用本人同索引缓存补位。另复现引用条目淘汰后图片缓存仍有效，已在未触发图片缓存、近期素材和改稿恢复处限制。
- 102 记录、引用节点卡片和已缓存的此类原消息不得提供引用图。卡片保留展示文字，不带回执键。无关旁支不影响明确外层图，用户本条直附仍保留。102 和卡片均是保守限制，未证明所有客户端语义。未迁移多引用批次或改变确认权限。
- Node 24.24.0、SDK 1.1.0。运行 `node test/inspect-qq-inbound.mjs`，59 例无地址命中。以下两条分别通过本地 136 项和隔离 RC.3 13 项。网关新增 15 个事件组，模拟下载逐项核对地址别名、投递次数和回复目标。首次网关夹具缺配置档导致合法缓存不命中，补齐隔离配置档和会话代次后通过。

```bash
node --test --test-isolation=none test/qq-inbound-nodes.test.js test/qq-inbound-replay.test.js test/qq-quote-selection.test.js test/quote-ref-enrich.test.js test/inbound-probe.test.js test/qq-media-redaction.test.js test/qq-quote-boundaries.test.js test/qq-inbound-card.test.js
node --test --test-isolation=none --test-name-pattern='SDK 1.1 引用边界|SDK 1.1 节点影子|SDK 1.1 引用冲突|有凭据：start|SDK 1.1 群图|手机引用未触发|SDK 1.1 私聊附件|引用换图不混入|手机等待换图|改稿候选由模型|主会话回复拼版|同一人可用上一张' test/qq-gateway.test.js test/imagegen.test.js
```

### R1.3 内联图文影子

参考既有调研固定版本的 [qbob 标签形态](https://github.com/Loping151/qbob/blob/666f6788713019db22590818ee1c1db54c1c0bb1/qqbot_onebot/onebot/segments.py#L17-L30) 和 [Yunzai 附件定位逻辑](https://github.com/dndss/Yunzai-QQBot-Plugin/blob/1d173550be3738e6a39f9c7e4bc5285c9b4ac93c/lib/modules/qq-official-bot/lib/message/parser.js#L250-L296)。仅验证合成格式，未声称所有 QQ 客户端都按该写法推送。

- 复现时 8 例都只保留附件数组和原标签。现由[影子解析器](../lib/qq/inline-attachments.js)保留有序文字和附件位置。标签必须匹配本节点原生附件的零基下标和 MIME。缺地址保留位置，未定位的附件单列，重复、类型冲突、越界、异常格式分别记录。不跨节点取图，不把描述或标签中的链接作为下载来源。
- 每节点至多 96 个标签，每标签至多 2,048 码元，描述只读取有限长度的 JSON 文本并独立脱敏。摘要仅增加定位数、未标注数、异常数和相邻逆序次数。附件数组比较与图文顺序独立。影子结果不影响实际下载、模型输入和素材编号。
- Node 24.24.0、QQ SDK 1.1.0，`node test/inspect-qq-inbound.mjs` 的 67 个样本重复回放通过，八个文字出口均未检出合成地址。以下本地 148/148、隔离 DSH 0.3.0-rc.3 网关和绘图专项 14/14，包含上一批的相关项。SDK 模拟本条和引用各两张图，影子识别正文顺序为 B、A，开关前后下载和素材编号均保持 A、B。

```bash
node --test --test-isolation=none test/qq-inbound-nodes.test.js test/qq-inbound-replay.test.js test/qq-quote-selection.test.js test/quote-ref-enrich.test.js test/inbound-probe.test.js test/qq-media-redaction.test.js test/qq-quote-boundaries.test.js test/qq-inbound-card.test.js test/qq-inline-attachments.test.js
node --test --test-isolation=none --test-name-pattern='SDK 1.1 内联图文影子|SDK 1.1 引用边界|SDK 1.1 节点影子|SDK 1.1 引用冲突|有凭据：start|SDK 1.1 群图|手机引用未触发|SDK 1.1 私聊附件|引用换图不混入|手机等待换图|改稿候选由模型|主会话回复拼版|同一人可用上一张' test/qq-gateway.test.js test/imagegen.test.js
```

### R1.3 表情和贴纸影子

[14 个新增样本](../test/qq-inbound.fixture.mjs) 采用本机 SDK 清洗器支持的旧式与 faceType 标签，参考[原调研第 3 节](RESEARCH-qq-inbound.md#3-特殊消息采样与回放清单)及 [qbob 的标签观察](https://github.com/Loping151/qbob/blob/666f6788713019db22590818ee1c1db54c1c0bb1/qqbot_onebot/onebot/segments.py#L17-L30)。均为合成。原影子 14 例均未识别表情位置。现在保留类型、旧式 ID、有限长度的脱敏名称和前后文字。普通表情不占用独立图片。faceType 6 的 faceId 只作为同节点图片零基下标的待验证提示，显式 attachmentIndex 优先。空编号、未知类型、非图片、越界、重复和损坏标签有降级原因。描述不会二次解析或提供地址。

Node 24.24.0、SDK 1.1.0。运行 `node test/inspect-qq-inbound.mjs`，81 例可重复回放，八个文字检查点未命中合成地址。下列命令分别通过本地 88 项和临时副本 RC.3 网关 3 项。官方 SDK 使用模拟连接、下载和投递。开关影子各重放 5 例，缺图不下载，重复标签只请求一次，引用和直附来源不变。

```bash
node --test --test-isolation=none test/qq-inbound-faces.test.js test/qq-inbound-replay.test.js test/qq-inline-attachments.test.js test/qq-inbound-nodes.test.js
node --test --test-isolation=none --test-name-pattern='SDK 1.1 贴纸影子|SDK 1.1 内联图文影子|SDK 1.1 节点影子' test/qq-gateway.test.js
```

### R1.3 合并转发影子与触发保护

2026-12-18。新增 [9 个合成记录](../test/qq-inbound.fixture.mjs)，参考已有 [转发渲染用例](../test/qq-forward.test.js) 的格式。复现时记录内的贴纸和附件标签各有 1 例误占外层图片位置。

- [影子解析](../lib/qq/inbound-nodes.js) 复用转发渲染器的层级解析和重复半段核对。正文前言、每条记录和各层子记录分开。作者名只作展示，未知作者不继承外层身份。记录附件行仅保留类型和位置，标为 record-only，不能拿到下载地址或定位外层图片。转发文字与原生节点并存时保留两处来源。重复半段保留各自位置，标记对应的同级条目。每份文字记录最多 96 行，超限只保留前言并记录原因，沿用节点和附件总预算。
- **现行触发保护** 在隔离网关复现普通群消息中记录内旧 @ 和关键词误触发。修复前 8 条中全部投递，含 2 条旧 @ 和 1 条旧关键词。修复后只投递 5 条有效消息。对可识别的完整记录，[中间件](../lib/qq/middleware.js) 仅将转发者前言用于文本提及和关键词匹配，保留 GROUP_AT_MESSAGE_CREATE、结构化 mentions、正常频率模式、历史和下游完整记录。只有标题而无首条分隔符时不中断普通正文。未切换现行素材选择、下载顺序或绘图编号。
- Node 24.24.0、SDK 1.1.0，`node test/inspect-qq-inbound.mjs` 的 90 例全部重复回放，八个文字出口未命中合成地址。以下本地 163 项和隔离 DSH 0.3.0-rc.3 专项 9 项通过，已含本次表情测试。网关使用模拟连接、DNS、下载和投递。影子开关各重放 9 例，只有 3 条本条直附图各触发一次模拟下载，全部投递目标与本次消息一致。未连接真实 QQ、调用外部模型或操作生产。

```bash
node test/inspect-qq-inbound.mjs
node --test --test-isolation=none test/qq-inbound-faces.test.js test/qq-inbound-replay.test.js test/qq-inline-attachments.test.js test/qq-inbound-nodes.test.js test/qq-inbound-forward.test.js test/qq-forward.test.js test/qq-adaptive-gate.test.js test/qq-gate.test.js test/qq-quote-boundaries.test.js
node --test --test-isolation=none --test-name-pattern='SDK 1.1 转发|SDK 1.1 贴纸影子|SDK 1.1 内联图文影子|SDK 1.1 节点影子|有凭据：start|全量群消息|私聊入站|自适应批次逐条重放' test/qq-gateway.test.js
```

### R1.3 卡片与解析边界

2026-12-18。新增 [16 例合成事件](../test/qq-inbound.fixture.mjs)，来自已有卡片用例的字段组合及本地边界假设，未使用真实 QQ 事件。[节点断言](../test/qq-card-nodes.test.js)另验超限、缺签名、同级节点、历史回填和原事件不变。

- **复现** 前 14 例中，7 例调试追踪包含测试地址或异常跳转，其中 6 例同时进入模型正文和两种流水。追加 2 例片段参数也命中这四处。封面与同名直附图、图标和封面夹着直附图两例原有 2、3 个素材槽位，均应只有 1 个。补测发现去签名键与原本缺签名的地址会相撞，已分开比较。
- **现行保护** [卡片渲染](../lib/qq/card-render.js)仅从 jump_url 展示 HTTP(S) 网页，不将封面、来源图标、QQ 图片、带凭据或已识别签名参数的地址当成跳转。其它卡片展示字段中的网址隐藏，调试原始副本屏蔽卡片地址。保留空卡片标记、模板、来源、摘要与正常 H5 查询参数。追踪仍含用户正文和身份，不可直接导出。
- [引用中间件](../lib/qq/ref-store.js)在影子读取原序后，只从本条业务附件中排除与本条 preview 或 source_logo 明确相同的地址。比较规范化地址，忽略片段，QQ 指定下载端点仅在 fileid 与 rkey 各唯一且非空时允许签名轮换。文件名不做依据，引用卡片不能排除本条直附图。保留 raw，不从卡片新增下载来源。
- **只读影子** [节点解析](../lib/qq/inbound-nodes.js)保留模板、标题、来源、摘要、经过检查的网页链接和有无封面、图标。文本沿用事件预算，超限丢弃整字段。卡片预览位置标记为 preview-only，不分配媒体编号，也不能绑定内联标签。保留原下标，原生转发卡片和文字记录各自有来源。对照只增加卡片、无标题、链接、封面和限用附件计数。未切换业务解析。
- Node 24.24.0、SDK 1.1.0。106 例重复回放，八个文字出口未命中合成地址标记。本地专项 187 项、隔离 DSH 0.3.0-rc.3 网关 11 项通过。网关模拟连接、DNS、下载和投递，影子开关各重放 16 例，分别只下载 4 张独立直附图。引用卡片与两张直附图并存时，下载和素材顺序均为 C、B。每个事件只投递一次。

```bash
node test/inspect-qq-inbound.mjs
node --test --test-isolation=none test/qq-card-nodes.test.js test/qq-inbound-card.test.js test/qq-inbound-replay.test.js test/qq-inbound-nodes.test.js test/qq-quote-boundaries.test.js test/qq-inbound-forward.test.js test/qq-media-redaction.test.js test/qq-inbound-trace.test.js test/qq-inline-attachments.test.js test/qq-inbound-faces.test.js test/qq-flow-recorder.test.js
# 隔离副本，使用 RC.3 依赖、独立 HOME 和 DSH_HOME，关闭真实 QQ 联调
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='SDK 1.1 卡片|SDK 1.1 转发|SDK 1.1 引用边界|SDK 1.1 节点影子|有凭据：start|私聊合并逐条重放|全量群消息|自适应批次逐条重放|SDK 1.1 内联图文影子' test/qq-gateway.test.js
```

### R2.1 单事件媒体位置与下载复用

2026-12-18。复用 R0 的本条引用同图、同图签名轮换，另加 [10 例合成事件](../test/qq-inbound.fixture.mjs)。普通对照表只统计解析结果和槽位。[媒体专项](../test/qq-media-positions.test.js)另走 SDK 分发、引用解析、模拟 DNS 和下载、临时落盘、正文组装与绘图候选。用文件内容和 SHA-256 核对每个位置，A、B 是合成文件别名，C 模拟 HTTP 403，空位表示未取得文件。

| 复现场景 | 修改前 | 当前断言 |
|---|---|---|
| 两张同名异图 | 正文两处都指向 B，绘图候选为 A、B | 正文、候选均为 A、B |
| 首图缺址或 403，次图同名 | 正文两处都指向 B | 首位空，次位 B，不改编号 |
| 无文件名 | 下载成功但正文没有本地路径 | 正文和候选指向同一文件 |
| 同址第二张声明超限 | 仍可按地址拿到第一张的文件，引用侧 SDK 还会丢失 size | 逐位置检查超限，保留空位，引用附件也生效 |
| 本条引用同图，或仅轮换签名 | 各下载两次 | 各下载一次，两处各自保留来源、原地址和编号。规格不同仍分别下载 |
| 本条 A、B，引用 B、缺址、A | 四次请求 | 两次请求，保留五个位置 |

- **现行链** [下载器](../lib/qq/attachment.js)仅在本次事件内共享成功文件。类型分开，语音沿用原转写链。QQ 指定下载端点只在 fileid 和 rkey 各唯一非空时忽略签名，保留其它参数。旧地址失败后新地址可独立尝试，不倒填失败位置。复用引用链接仍检查图片头和 10 MiB 上限。签名地址误填进文件名时，不把下载参数写入本地路径或内联名称。
- [引用解析](../lib/qq/ref-store.js)仅从已选 SDK 投影中同下标、同地址、同类型的原生附件恢复声明大小。[正文与绘图候选](../lib/qq/inbound.js)及[自适应历史](../lib/qq/adaptive.js)按各自来源和原下标映射，兼容无下标结果只认两边都唯一的完整地址。[模型图片](../lib/qq/inline-image.js)同一本地路径只占一个额度，不合并绘图编号。
- **边界** 并发事件和自适应批次内不同消息各自下载。私聊合并后缺少逐附件的原消息边界，本批对已合并的消息关闭下载复用。未改频率门控、鉴权、跨消息缓存、确认权限或多引用选择，未开启影子接管。
- Node 24.24.0、SDK 1.1.0，116 例重复回放，八个文字出口未命中合成地址。12 个媒体场景共 27 个位置，模拟请求从 23 次降到 17 次，含一次预期 403，16 份文件，6 个不可用位置。本地 152 项通过。语音测试在沙箱内 ffmpeg 转码失败，单独在沙箱外用合成 WAV 与模拟转写服务复跑 3/3 通过。DSH 0.3.0-rc.3 隔离网关 11/11 通过，影子开、关各重放 12 例，核对请求数、素材来源、投递次数和目标。未连接真实 QQ、调用模型或操作生产。

```bash
node test/inspect-qq-inbound.mjs
node --test --test-isolation=none test/qq-media-positions.test.js test/qq-inbound-replay.test.js test/qq-media-redaction.test.js test/quote-ref-enrich.test.js test/qq-inline-image.test.js test/qq-quote-boundaries.test.js test/qq-card-nodes.test.js test/qq-adaptive-gate.test.js
node --test --test-isolation=none test/asr-inbound.test.js
# 隔离副本，使用 RC.3 依赖、独立 HOME 和 DSH_HOME
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='SDK 1.1 单事件媒体|SDK 1.1 群图|SDK 1.1 私聊附件|SDK 1.1 卡片|SDK 1.1 引用边界|SDK 1.1 内联图文影子|SDK 1.1 贴纸影子|自适应批次逐条重放|私聊合并逐条重放' test/qq-gateway.test.js
```

### R2.2 近期图片失效与清理

2026-12-18。复用现有 116 例消息库，新增 [4 项近期图片测试](../test/imagegen.test.js)和 [1 项引用地址测试](../test/quote-ref-enrich.test.js)，不计为新的 QQ 消息格式。先复现撤权后重新开放仍能取旧图、换档后同群其他成员旧图仍可用、删除本地文件仍命中、过期读取后时钟回拨重新命中。

- [绘图入口](../lib/qq/image-requests.js)检查到改图撤权或会话丢失时，清理该会话所有发言人的近期图片。换档、换 agent 时清理与当前范围不符的记录，保留其它群。应用换绑、停机时清理本实例的近期图片。这里依赖入口实际观察到变化，尚未接入配置变更通知。
- [近期图片](../lib/qq/recent-images.js)只对选中的本地文件检查元数据。文件缺失、符号链接、多硬链接、非普通文件、空文件或超限时清除该位置的路径和地址，保留空位。已观察到缺失的路径重新出现也不能恢复原候选。已保存的 DSH 附件仍按 ref 使用，读取本地文件时继续检查目录和摘要。
- 近期图片和[引用地址索引](../lib/qq/quote-images.js)读取到过期记录时移除该记录，五分钟边界不续期。未删除媒体目录中的文件，未改变普通识图接收权限、引用下载范围或绘图确认。62 项本地和 21 项 DSH 0.3.0-rc.3 隔离测试通过，无真实 QQ、生产数据或外部模型调用。

```bash
node --test --test-isolation=none test/quote-ref-enrich.test.js test/qq-quote-selection.test.js test/qq-quote-boundaries.test.js test/qq-media-positions.test.js
# 隔离副本，使用 RC.3 依赖、独立 HOME 和 DSH_HOME
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='近期图片|同一人可用上一张|同一张图再次|改稿候选由模型|草稿改稿可选择|取消、过期、撤权|手机引用未触发|SDK 1.1 群图|SDK 1.1 引用边界|澄清|收到时间|跨消息引用前|引用换图不混入|手机等待换图' test/qq-gateway.test.js test/imagegen.test.js
```

### R2.2 未触发群图与会话生命周期

2026-12-18。以原有「手机引用未触发回复的群图」为正例，补 12 项 [SDK 网关测试](../test/qq-gateway.test.js)、1 项 [宿主代次测试](../test/host-resume-failure.test.js)、2 项 [过期清理和改稿测试](../test/quote-ref-enrich.test.js)。沿用 116 例消息库，时钟、队列和配置变化另作状态测试。

| 复现 | 现行链验收结果 |
|---|---|
| 关闭回复再开、应用换绑、撤销改图权限后仍能取旧地址 | 观察到应用停用或换绑时清除连接的地址，关闭回复或无法确认范围时清除该群地址，改图权限变化使该群同档旧地址失效。保持普通识图模式时仍可恢复本人原图。 |
| 原图到达后第 299 秒第一次下载，本地副本又保留五分钟 | [引用索引](../lib/qq/quote-images.js)给恢复的副本沿用原到期时间。第 300 秒不再命中。普通群消息也会淘汰已到期的地址。 |
| 删除已下载的单图后，每次引用都重新下载 | 只允许本人在原群、原作用域、原索引和原期限内重取。成功后更新同一份来源的[近期记录](../lib/qq/recent-images.js)。原图、首次引用、删除后两次引用合计两次模拟下载。 |
| 会话变化后还能用旧本地副本，新会话的同索引图片又无法复用 | 代次或配置档不同不能命中。仅暂时切换且未发生撤权时，恢复原作用域仍可在原期限内使用。新会话有独立原图证据时可建立自己的记录。[严格读取代次](../lib/host/agent.js)将无记录与读取失败分开，保留其它调用的默认行为。 |
| 群内排队或下载中切换作用域，旧图进入新档 | [附件下载](../lib/qq/attachment.js)在排队后、请求前、落盘前和交给下游前核对来源。排队时切换不发起下载，下载中切换不把该图交给正文或候选。[改稿](../lib/qq/image-references.js)也核对下载前后期限，过期时不写入宿主附件并移除临时文件。 |

节点影子仍默认关闭，现行保护不依赖影子输出。权限变化由当前入口观察，未接主动配置通知。未延长授权期，未扩大普通下载来源，未改磁盘保留期或操作存量文件。Node 24.24.0、SDK 1.1.0。本地 101 项、DSH 0.3.0-rc.3 隔离宿主、网关与绘图专项 41 项通过。模拟连接、DNS、下载、投递与模型，未动生产和真实 QQ。

```bash
node --test --test-isolation=none test/quote-ref-enrich.test.js test/qq-quote-selection.test.js test/qq-quote-boundaries.test.js test/qq-media-positions.test.js test/qq-inbound-replay.test.js
# 隔离副本，使用 RC.3 依赖、独立 HOME 和 DSH_HOME
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='近期图片|同一人可用上一张|同一张图再次|改稿候选由模型|草稿改稿可选择|取消、过期、撤权|手机引用未触发|SDK 1.1 群图|SDK 1.1 引用边界|澄清|收到时间|跨消息引用前|引用换图不混入|手机等待换图|未触发群图|引用缓存严格|恢复失败不能覆盖|首次创建冲突|SDK 1.1 单事件媒体|有凭据：start|修改需求在图号|手机分两条消息换图' test/qq-gateway.test.js test/imagegen.test.js test/host-resume-failure.test.js
```

**当时待办** R2.2 先复现多图只丢失部分本地文件的行为。当前只要仍有可用位置，就不按整组旧地址重取。核对能否按位置独立补取并保持编号，再用临时目录检查媒体文件保留期与清理。R3 私聊合并和自适应批次多引用未迁移。真实采样、faceId 下标和新版绘图卡片真机验证另约。

### R2.2 多图补取与磁盘清理

2026-12-18。沿用原 116 例合成消息。多次引用、文件变化、排队和清理属于跨事件状态测试，单列在[网关](../test/qq-gateway.test.js)、[引用](../test/quote-ref-enrich.test.js)、[内联](../test/qq-inline-image.test.js)、[改稿](../test/imagegen.test.js)和[媒体清理](../test/qq-media-cleaner.test.js)中。网关使用 SDK 1.1.0 离线分发、模拟 DNS 和下载。A、B、C 是本地图片别名。

| 复现 | 修复与验收 |
|---|---|
| ABC 删除 B，仍有 A 或 C 就不再取 B。首次下载失败和同图两处缺失也会卡住。 | [近期图片](../lib/qq/recent-images.js)按原事件对象和位置区分命中。出队后再次检查。ABC → B 返回 403 → B 成功 → 再引用，共请求 ABCBB。两条排队引用共补一次。ABA 同址失败每轮只请求一次，下轮仍可补。 |
| 文件在排队期间被清理、同名同大小文件被换掉。当前消息同时直附 A 时，原引用中的 A 路径被替换。 | 同一份原消息证据只修缺位。近期文件记录设备、文件号、大小和变化时间。补取复用、内联、绘图读取共用[文件校验](../lib/qq/media-file.js)，有下载摘要时核对 SHA-256。失效位置不列入模型可选来源。模型仍返回该位置时提示重新附图，保留原稿。 |
| 补取后等待创建会话时换档，旧图进入新档正文和候选。 | [即时入站](../lib/qq/inbound.js)在获得会话、内联结束后核对原事件。已到期或换档的恢复图退出正文、转录、追踪、候选与投递的内联图片，本条直附保留。 |
| 五张图首次下载后，近期记录只剩四个位置。 | 原图地址上限仍为八张，首轮按原顺序处理。近期只保存前四份文件，后面图号显示不可用，不随前四张的修复重复下载。ABCDE 清理 D 后只请求 D。原群本人和原索引的五分钟期限不续期。 |
| 基线清理七项测试中六项失败，包含非法保留期、链接、并发计数和日志泄露。网关传非法配置会退回七天。 | [配置](../lib/core/config/deploy.js)、[网关](../lib/qq/gateway.js)、[控制台](../lib/index.js)统一保留期。缺省 168 小时，0 或无效值暂停清理。启动和每小时检查，严格早于截止时间才删。旧临时文件同期限。[清理器](../lib/qq/media-cleaner.js)逐项处理，跳过链接路径、子目录和硬链接，仅统计成功删除，日志不带路径和文件名。并发清理 32 个文件合计 32。 |

Node 24.24.0。本地 145/145，隔离 DSH 0.3.0-rc.3 宿主、网关、绘图 61/61，另有[控制台系统设置](../test/console-system-api.test.js) 1/1。控制台使用隔离副本、临时库、随机回环端口、机器人自动启动关闭。测试服务已停止。清理只使用临时文件，无存量目录操作。目录身份与文件状态复核和 unlink 为分步操作，不能保证对外部进程同时换名的原子性。

```bash
env HOME=$(mktemp -d /tmp/buddy-media-home.XXXXXX) node --test --test-isolation=none test/quote-ref-enrich.test.js test/qq-quote-selection.test.js test/qq-quote-boundaries.test.js test/qq-media-positions.test.js test/qq-inbound-replay.test.js test/qq-media-cleaner.test.js test/qq-inline-image.test.js test/qq-inbound-trace.test.js test/qq-media-redaction.test.js test/deploy-merge.test.js
# 下面两条在独立 HOME、DSH_HOME 和 RC.3 依赖的隔离副本运行
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='近期图片|同一人可用上一张|同一张图再次|改稿候选由模型|草稿改稿可选择|取消、过期、撤权|手机引用未触发|SDK 1.1 群图|SDK 1.1 引用边界|澄清|收到时间|跨消息引用前|引用换图不混入|手机等待换图|未触发群图|引用缓存严格|恢复失败不能覆盖|首次创建冲突|SDK 1.1 单事件媒体|有凭据：start|修改需求在图号|手机分两条消息换图|网关媒体保留期|多图引用按指定顺序|GIF|修改需求仅预填|SDK 1.1 私聊附件|私聊合并逐条重放|自适应批次逐条重放|SDK 1.1 引用冲突' test/qq-gateway.test.js test/imagegen.test.js test/host-resume-failure.test.js
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='系统设置：读取' test/console-system-api.test.js
```

**当时待办** R3.1 复用现有引用、附件和冲突样本对照即时群聊、私聊的正文、图号、归属和回复目标。再复现私聊合并仅沿用首条引用、附件丢失原消息边界的问题，之后检查自适应批次。影子默认关闭。权限变化仍在入口观察，尚无主动配置变更通知。真实 QQ 采样、faceId 下标与绘图卡片真机验收另约。

### R3.1 即时群聊与私聊合并

2026-12-18。v2 基线 d228653，Node 24.24.0，QQ SDK 1.1.0，DSH 0.3.0-rc.3。复用[合成库](../test/qq-inbound.fixture.mjs)，原 116 例计数不变。[离线网关](../test/qq-gateway.test.js)分别分发 GROUP_AT_MESSAGE_CREATE 和 C2C_MESSAGE_CREATE。私聊样本用 user_openid 替换群成员字段，去掉群号。12 个媒体场景在两个入口各跑影子关闭、开启两轮，合计 48 次投递。另用 10 个引用冲突、作者、转发和卡片场景做两入口对照。消息和下载均为合成，测试未向 QQ、模型或绘图服务发请求。

| 复现 | 修复与验收 |
|---|---|
| 精确引用节点有作者，群聊与私聊都显示某位群友。作者与机器人发过相同文字时误触发。 | [引用解析](../lib/qq/ref-store.js)保留同层匹配的作者证据。[展示](../lib/qq/quote-render.js)沿用 ID 前八位规则，仅昵称不认领，私聊无法确认时显示未知作者。已知作者禁止按文字认作机器人，节点不产生发送权。 |
| G1 的回执和相同文字在 G2 或私聊也能触发，正文却不能凭回执识别截断的话。 | [发送记录](../lib/qq/outbound.js)按连接和真实目标保存，[门控](../lib/qq/middleware.js)、引用正文和[群流水](../lib/qq/flow-recorder.js)按实际会话匹配。另一群的同 ID 消息正常记录。重建连接后旧回执失效。无作者和有效回执时仍保留同会话文本回退。 |
| 私聊第一条直附 A、引用 A，第二条直附 A、引用 B，原先请求 AAA 且丢掉第二条引用。 | 合并前保留各自的引用、附件、语音下标和消息索引。[下载器](../lib/qq/attachment.js)逐条处理，同条同图复用，跨条不借文件。现在请求 AAB，内联 AAB，四个候选按消息、直附和引用逐位编号。单条 403、缺址或引用冲突不会占用下一条的文件。 |
| 后续消息只有引用附件时未登记，合并后所有图片写到首条索引。 | [入站处理](../lib/qq/inbound.js)按原消息写流水，正文逐条配对，召回只拼各自的用户原话和转写。仅合并后的正文入箱一次。写权交接后先过滤已投递项，再按首条剩余消息回复并重新编号。后续纯引用附件、语音引用、卡片与断开重放均验收。 |
| 他人引用附图被登记到发言人索引，下一条缺作者的同索引引用仍能取图。 | [近期图片](../lib/qq/recent-images.js)与[改稿](../lib/qq/image-requests.js)仅允许使用本次明确提供的他人图，不把它保存为本人的旧图。本人直附及允许的引用仍可按各自原索引恢复。 |

本地 175/175，另有 3/3 语音。沙箱内 ffmpeg 转码失败，单独在沙箱外用合成 WAV 和模拟转写复跑通过。RC.3 隔离网关和绘图 52/52，使用模拟发送、内联附件及临时文件，写权交接使用内存数据库。影子仍只读且默认关闭，合并处理直接沿用每个事件经现行规则确认的结果。未更改 SDK、回复预算、绘图确认或存储结构。

```bash
node --test --test-isolation=none test/quote-ref-enrich.test.js test/qq-quote-selection.test.js test/qq-quote-boundaries.test.js test/qq-media-positions.test.js test/qq-inbound-replay.test.js test/quote-render.test.js test/qq-flow-recorder.test.js test/qq-outbound-final.test.js test/qq-inbound-trace.test.js test/qq-inline-image.test.js test/qq-media-redaction.test.js
node --test --test-isolation=none test/asr-inbound.test.js
# 隔离副本，使用 RC.3 依赖、独立 HOME 和 DSH_HOME
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='R3.1 |私聊合并|私聊入站|群聊 @ 消息|全量群消息流水|SDK 1.1 单事件媒体|SDK 1.1 私聊附件|SDK 1.1 群图|SDK 1.1 节点影子|SDK 1.1 引用冲突|SDK 1.1 引用边界|带图消息提交失败|引用换图|引用缺失绝不|同一人可用上一张|同一张图再次|手机引用未触发|手机等待换图|近期图片|未触发群图多图|主会话回复拼版|卡片接续暂存|自适应批次逐条重放|共享 session/event 只在会话所属|有凭据：start' test/qq-gateway.test.js test/imagegen.test.js test/host-resume-failure.test.js
```

**当时待办** R3.2 在[自适应群聊](../lib/qq/adaptive.js)先复现历史条目引用丢失和末条引用附件未下载。核对同群多发言人隔离、写权交接、末条目标、旧提及和旧命令不触发，避免将历史媒体当作末条发言人素材。真实 QQ 结构采样、faceId 和绘图卡片真机验收仍须另约。

### R3.2 自适应群聊批次

2026-12-18。v2 基线 d228653，Node 24.24.0，SDK 1.1.0，DSH 0.3.0-rc.3。复用 116 例合成库，跨事件用例另列在[自适应入站测试](../test/qq-adaptive-inbound.test.js)和[网关测试](../test/qq-gateway.test.js)。先跑五个复现用例，历史引用、仅有引用附件的历史消息 ID、同群回执识别、转发问句相关性及写权交接后的末条取图均未满足目标。随后核对排队、换档、撤权与下载边界。

| 问题与复现 | 本批处理与验收 |
|---|---|
| 甲引用 A、乙引用 B，甲只剩发言正文，乙的引用图只有占位。历史中仅有引用附件的消息漏记 ID。 | [调度器](../lib/qq/adaptive.js)用每条原消息独立组装历史，保留引用作者、引用正文、附件位置及原消息 ID。发言人和引用作者分开，按原群回执判断助手。历史沿用直附下载，仅展示历史引用附件占位，避免为旧引用新增网络请求。 |
| 末条没有引用素材，直附与引用同图可能错位。 | [附件准备](../lib/qq/attachment.js)与即时入口共用。12 个媒体场景的下载顺序、正文路径、不可用位置和绘图编号逐一对照。只有末条直附和已获准的引用图可进入本次内联和绘图。末条冲突不借历史图，只有本人可按原索引恢复未触发原图。模拟下载 403 或超限保留原图号。 |
| 转发中的旧问号触发攒批，旧命令及提及进入召回。 | 沿用转发前言提取规则判断问句。引用及记录内的问号、提及、命令和附件行不单独触发。原消息直附仍参与相关性判断。[召回](../lib/qq/inbound.js)只用当前发言人的前言和转写，完整转发仍可阅读。自适应语音沿用 QQ 转写，未新增外部 ASR 请求。 |
| 过滤已入箱的末条后需要重新选图和回复。准备批次时立即触发、切走模式或关回复，旧批次仍可能继续。 | 写权交接先逐条过滤，再判断相关性，按剩余末条的发言人、消息 ID 和本条索引回复。群号或消息 ID 矛盾时跳过。批次在等待写权、下载、建会话及内联后复查。强制触发使未提交批次失效并保留冷却，新一轮的历史不被旧批次清空。换连接逐条重放不重复入箱。 |
| 换档或会话代次变化后旧批次混入新消息，立即提及还会从 SDK 历史和引用库取得旧正文。 | [网关](../lib/qq/gateway.js)按应用、配置档和严格读取的会话代次核对批次。[群历史](../lib/qq/middleware.js)变更绑定后拒绝旧写入，[引用库](../lib/qq/ref-store.js)按范围隔离。应用换绑不再下载，换档期间不向新档交付旧图。原图五分钟授权在建会话或内联时到期，只撤回恢复图，保留本条直附。 |

本地 225/225，含 34 项自适应入站测试。隔离 RC.3 网关 60/60，含 9 项 R3.2。SDK 离线分发，临时目录、内存数据库、模拟 DNS、下载和内联服务。影子开关不改变取图次数或投递，默认关闭。未接主动配置变更通知，运行中按处理阶段复查，已发出的网络请求不能撤回。未动生产、真实 QQ、外部模型、版本和发布。

```bash
node --test --test-isolation=none test/qq-adaptive-inbound.test.js test/qq-adaptive-gate.test.js test/qq-media-positions.test.js test/qq-quote-selection.test.js test/qq-quote-boundaries.test.js test/quote-ref-enrich.test.js test/qq-inbound-forward.test.js test/qq-media-redaction.test.js test/qq-inbound-replay.test.js test/qq-flow-recorder.test.js test/qq-inbound-trace.test.js test/qq-inline-image.test.js test/quote-render.test.js test/qq-forward.test.js
# 隔离副本使用独立 HOME、DSH_HOME 和 RC.3 依赖
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='R3.2 |自适应批次|群聊 adaptive|群聊 @ 消息|全量群消息流水|SDK 1.1 单事件媒体|SDK 1.1 私聊附件|SDK 1.1 群图|SDK 1.1 节点影子|SDK 1.1 引用冲突|SDK 1.1 引用边界|SDK 1.1 转发|带图消息提交失败|手机引用未触发|未触发群图|R3.1 |有凭据：start' test/qq-gateway.test.js
```

**下一批** R3.3 沿用同一组直附、引用、缺位和重复素材，核对模型内联、独立识图和绘图编号的实际来源、不可用提示与权限。再核对历史摘要和日报。真实 QQ 采样、faceId 与绘图卡片真机验收另约。

### R3.3 识图与绘图编号

复用 [mediaSamples](../test/qq-inbound.fixture.mjs) 的 12 个合成场景，116 例库总数不变。群聊与私聊各核对 27 个位置，每种入口均为 17 次模拟下载。用图片末字节区分 A、B，C 模拟 403。[网关测试](../test/qq-gateway.test.js)通过 SDK 分发，逐号对照实际内联块、识图工具送给模拟模型的附件、改图读取的文件内容和空位。另测合并私聊、自适应群聊及纯图入箱。

| 修复前复现 | 处理与边界 |
|---|---|
| v2 设置适配遗漏独立视觉模式和识图能力，读取失败时也允许内联。保存附件后、入箱前切换模式仍提交图片。 | [设置适配](../lib/qq/settings.js)按会话严格读取内联设置。[内联器](../lib/qq/inline-image.js)要求模型声明图片输入，零张、禁用、独立模式和读取失败时保留文字。宿主准备后复核路由和策略。 |
| 模型收到的图片已去重、裁剪，前一张保存失败时，第一张内联图可能实际是编号 2。不开改图时看不到编号。 | [入箱](../lib/host/agent.js)沿用原图号，缺失标为不可用。按成功保存的图片[标注对应编号](../lib/core/user-input.js)，同一块可对应多个位置，降级纯文本时移除内联说明。纯图可单独唤醒被动识图工具，保留冷备策略。 |
| 未认领 QQ 输入也可用本地路径保存附件并调用模型，传 QQ 地址会发起下载。 | [独立识图](../lib/tools/vision.js)保留 image 字符串字段，只接受本轮十进制正整数编号。拒绝路径和 URL，不回显底层错误。缓存限定本轮、模型配置、完整摘要和提示词。读图、保存、重试、返回时复核授权。默认从 4096 起，空输出逐级重试，最多三次。 |
| 认领后切换配置档，旧图号仍能准备新档改图确认。 | [网关](../lib/qq/gateway.js)在合并补位后绑定最终编号。[图片请求](../lib/qq/image-requests.js)核对连接、应用、会话代次、配置档、Agent、目标、发言人和已认领的原输入。近期素材沿用原五分钟有效期。没有代次接口的旧装配不开放独立识图，保留原改图流程。新绑定可准备确认，确认前绘图请求为零。 |

本地 123/123，DSH 0.3.0-rc.3 隔离副本 106/106。使用独立 HOME、DSH_HOME、模拟 DNS、下载、识图、绘图和发送，宿主入箱与工具执行分别验证。未使用生产服务、真实 QQ、外部模型或付费接口。

```bash
node --test --test-isolation=none test/qq-settings.test.js test/qq-inline-image.test.js test/qq-media-positions.test.js test/qq-adaptive-inbound.test.js test/tools-qq-tools.test.js test/tools-catalog.test.js
# 在 RC.3 隔离副本运行
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='R3.2 |自适应批次|群聊 adaptive|群聊 @ 消息|全量群消息流水|SDK 1.1 单事件媒体|SDK 1.1 私聊附件|SDK 1.1 群图|SDK 1.1 节点影子|SDK 1.1 引用冲突|SDK 1.1 引用边界|SDK 1.1 转发|带图消息提交失败|手机引用未触发|未触发群图|R3.1 |有凭据：start|R3.3 |同一人可用上一张|草稿改稿可选择|改稿候选|跨消息引用前|修改时新附|引用换图|等待澄清|多图引用|多张候选|绘图卡片拒绝|对话模型直接|工具|头像|近期图片|无来源、错群|关闭识图|能力/业务开关关闭|依赖缺失降级|agentCtx.tools|语音能力：|同一张图|取消、过期|符号链接|引用 GIF|本人头像|引用图片' test/qq-gateway.test.js test/imagegen.test.js test/host-idle.test.js test/avatar-tool.test.js test/tools-factory.test.js
```

**剩余工作** 先做 R3.4，对照历史摘要和日报的消息来源、引用作者、缺图和脱敏。R4 继续检查 Agent 可见的历史媒体路径、宿主工作区工具与会话权限，验证绘图确认、影子切换和回退。现有正文仍有本地媒体路径，本轮限制的是 QQ 独立识图入口。节点影子默认关闭，按入口评估切换。R0.2 受限采样、表情下标和绘图卡片真机复验另行协调。

### R3.4 历史摘要与日报

[复现测试](../test/qq-gateway.test.js)使用腾讯 SDK 1.1.0 与离线网关。复用 116 例合成库中的 12 组媒体素材，逐一核对 27 个本条及引用位置。历史占位描述消息结构，不能据此认定原图仍然可取或已被模型看到。

| 修复前复现 | 处理与边界 |
|---|---|
| 未触发群聊只留下 SDK 的 content，引用信息和纯图消息丢失。附件又可能通过 SDK 合成的引用文字重复出现并带出文件名。 | [中间件](../lib/qq/middleware.js)先固定群历史范围，引用解析和清洗后再把摘要交给 SDK historyBuffer，仍在门控前。用原引用正文与独立媒体占位。下一条的召回、目标、内联及绘图只看本轮许可。 |
| 合并与自适应处理的对话流水不一致。自适应消息没有写入对话表，旧群历史和路径可能混入其他发言人的转录。 | [即时入口](../lib/qq/inbound.js)与[自适应批次](../lib/qq/adaptive.js)按原事件写对话流水及内存转录。全量群流水仍在门控前单独记录。关闭流水时停止写入，跳过全量记录时下游异常只传播一次。 |
| 历史检索、记忆转录或日报读到本地路径、签名和嵌套历史。长引用会挤掉本条回答。 | [共享摘要](../lib/core/messages/summary.js)先清理旧包装和媒体元数据，分别限制引用、附件与整体预算。历史检索日志只记命中量。现存数据库不回填。新快照的引用最多 1000 个 UTF-16 单元，检索和日报中引用摘要最多 88 个，按完整字符截取。 |
| 日报原先只校验全文包含，可能错认他人发言、引用与转发，也会接受未抽到或被截断的文字。多行引用语音会被当成发言人的原话。 | [日报](../lib/reports/daily.js)仅校验实际提交的样本和可见文字，具名时同时匹配对应的显示名。总数仍按原消息统计。[关系分析](../lib/reports/relation.js)只用本人本条文字及有效语音转写。姓名仅用于报告展示，不能授权。 |
| 混合视觉需要验证直接看图和按需识图可共存。 | 设置内联一张，先前群消息只有占位，本轮引用两图。主模型输入包含第一张，独立模型初始调用为零。显式精读第二张后调用一次，未重复下载，第三个编号被拒绝。模拟工具选择，未测试真实模型的自主决策。 |

本地 287/287，隔离宿主 80/80。项目根缺少宿主 schemastery，访问控制用例移到同版本 RC.3 副本运行。使用临时数据库、独立 HOME 与 DSH_HOME、模拟 DNS、下载、识图和日报。自适应历史仍沿用 R3.2 的直附准备，历史摘要只显示占位，未增加旧图下载。当前消息正文仍有本地媒体路径。没有改动 SDK、数据库结构、绘图确认和真实服务。

```bash
node test/inspect-qq-inbound.mjs
node --test --test-isolation=none test/history-tools.test.js test/reports-daily.test.js test/reports-relation.test.js test/qq-adaptive-inbound.test.js test/qq-flow-recorder.test.js test/qq-inbound-replay.test.js test/qq-media-redaction.test.js test/qq-inbound-card.test.js test/qq-inline-image.test.js test/qq-media-positions.test.js test/message-log.test.js test/messages-store.test.js test/flow-store.test.js test/quote-render.test.js test/qq-forward.test.js test/qq-adaptive-gate.test.js test/qq-outbound-final.test.js test/qq-outbound-split.test.js
# RC.3 隔离副本
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='R3.2 |自适应批次|群聊 adaptive|群聊 @ 消息|全量群消息流水|SDK 1.1 单事件媒体|SDK 1.1 私聊附件|SDK 1.1 群图|SDK 1.1 节点影子|SDK 1.1 引用冲突|SDK 1.1 引用边界|SDK 1.1 转发|带图消息提交失败|手机引用未触发|未触发群图|R3.1 |有凭据：start|R3.3 |R3.4 |装配顺序|群历史|记忆提炼|私聊合并|消息流水|memoryCollector.noteTurnEnd|Stage 1.2|Stage 1.1 relation|共享 session/event|schema 默认：私聊|schema 显式配置|中间件缺配置|open 只在|被拦截时打印' test/qq-gateway.test.js test/memory-stage1.test.js test/access-defaults.test.js
```

### R4.1 历史图片按需回看（计划）

1. 先复现“刚才那张”“上一条引用的第二张”、同群不同成员、同名异图、缺位、过期和换档。区分查询文字与读取原图。只允许当前已认领的 QQ 回合发起取图，历史摘要和日报不主动读图。
2. 沿用原消息位置与已授权的短期素材索引，按 Bot、连接和应用、会话与代次、配置档、发送者及原图号复核。查看本次明确引用的他人附图不产生后续回看权。禁止任意 peer、路径、外链或模型提供的素材凭据，核对宿主工作区工具权限。识图与改图权限分别判定，关闭改图不能阻断合法识图。
3. 由模型理解指代，歧义先追问。可以在投递前确定且仍获准的图片优先交给具备视觉能力的对话模型。验证 RC.3 在回合内补图的支持范围，保留独立精读和明确的纯文字降级。超预算、文件清理或授权失效时保留位置，提示重新附图或引用。评估自适应历史直附改为按需准备，不延长原五分钟授权，不新增长期图片存储。
4. R4.2 复验绘图确认、重复与他人确认、影子解析逐入口切换与回退。R0.2 受限采样、表情下标和绘图卡片真机复验另约。


### R4.1 历史图片按需回看验收

**先复现** 复用 116 例库中同名异图、缺址等合成素材，新增 12 条定向测试。关闭改图后，“刚才那张”和“上一条引用的第二张”都得到零个候选。只开识图时，同一条未触发群图第二次被本人引用会重复下载。自适应批次仅展示占位也预取历史图。宿主通用读图、发文件和表情收藏原来都能按共享图片路径操作。

**近期索引** [近期图片](../lib/qq/recent-images.js)按原事件和原图号保留缺位。每人最多四条，每条最多四份本地图片，普通回指最多列八个候选。只记录有本人证据的上次引用，明确他人、冲突和未知作者的后续引用清除原来的上次引用标记。无作者时保留已有的精确索引规则。程序只筛候选类别，模型依据原话和编号决定读哪张，歧义先追问。自适应历史只保留占位与语音转写，原作者明确引用才可按原消息索引准备，重复引用复用有效副本。普通历史查询、记忆和日报不触发取图。

**授权** [回合绑定](../lib/qq/image-requests.js)检查连接、应用、会话代次、配置档、发言人、回复目标和原始候选数组。识图和改图分开判定，后开改图不能把旧只读图变成改稿素材。五分钟授权不随回看续期。读取时复核目录、文件身份和摘要，缺位或过期时请用户重附或引用。明确他人的附图仅供当前事件。宿主正文去除匹配候选的本地图片路径，普通附件保留。新下载的图片采用类型前缀。工作区直接访问和发文件检查真实路径，表情收藏改用本轮编号，仍支持单独的工作区文件。该检查覆盖受管工具的直接路径和软链，旧版无图片后缀的文件、从父目录递归搜索以及单独授予的 shell 等能力不属于完整隔离保证。

**混合视觉** 当条直附及明确引用随原有内联流程投递。近期图仅列编号，认领 QQ 回合后按需调用 [qqbot_describe_image](../lib/tools/vision.js)。用 mode=view 向主模型补一张选定图，RC.3 ToolExecutionPipeline 实测输出文字和图片块，附件只含宿主引用、类型、大小和尺寸。原始内联与补图共用本轮张数和字节上限，预留并发额度，失败释放。直看不调用独立模型。mode=describe 保留独立精读和旧调用兼容。纯文字主模型、独立模式、超预算时提示改用精读，无法读取时请用户重新附图。五分钟限制适用于重新取图，已经交给 DSH 的图片块遵循宿主会话的既有保留策略。

**验证** 本地 191/191，隔离 RC.3 96/96。另有一条使用本机随机端口的模拟回执测试在沙箱内无法监听，单独在隔离副本复跑通过。DNS、下载、模型和附件均为模拟，验证至 RC.3 工具结果渲染，没有调用真实模型，也未验证供应商实际看图效果。未触及生产、真实 QQ、提交和发布。下一批 R4.2 继续绘图确认、影子逐入口切换和回退，采样和真机验证另约。

```sh
node --test --test-isolation=none test/qq-inline-image.test.js test/qq-media-positions.test.js test/qq-adaptive-inbound.test.js test/host-workspace-guard.test.js test/tools-qq-tools.test.js test/tools-catalog.test.js test/qq-inbound-replay.test.js test/qq-inline-attachments.test.js test/qq-quote-boundaries.test.js test/tools-index-guide.test.js
# 隔离 RC.3 副本，使用独立 HOME 和 DSH_HOME
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='R3\.[1234] |R4\.1 |同一人可用上一张|近期图|同一张图再次|原索引|改稿|改图候选|五分钟|换档|图片引用|换图|未触发群图|手机引用未触发|私聊合并|自适应批次|群聊 adaptive|带图消息提交失败|SDK 1.1 (单事件媒体|私聊附件|群图|引用冲突|引用边界|转发)|装配顺序' test/qq-gateway.test.js test/imagegen.test.js test/host-idle.test.js test/avatar-tool.test.js test/tools-factory.test.js
```

### R4.3 群日报稳定性、全天抽样与诊断补强（计划 · 2026-12-19 追加）

背景：2026-12-18 线上旧版（`1.1.0-alpha.2`）某群在中午前后出现不当内容触发对话会话风控、切换配置档至 `deepseek-official/deepseek-flash` 并用 `/new` 重置会话后，当晚定时及手动 `/daily` 两次生成均以 `reason=bad-output`（`模型输出无法解析或引文全部对不上原文`）失败，未触发 `4096→8192` 重试，且日志与 `job_runs` 缺少失败细节。旧版中原始图片地址占满 14,000 字符上限的问题已在工作区 R3.4 通过[共享摘要](../lib/core/messages/summary.js)消除，以下仍存在于工作区的五项缺陷纳入后续专项修复：

1. **日报显式指定低推理档位**：[日报](../lib/reports/daily.js)在 `generateReport` 调用 `oneShot.generate` 时显式传入 `reasoningEffort: 'low'`（参考[记忆提炼](../lib/core/memory/collect.js)，沿用[旁路 LLM](../lib/host/llm.js)既有 `UNSUPPORTED_REASONING_EFFORT` 自动降级兜底），避免路由切至 `deepseek-official` 等默认 `effort='high'` 适配器时过度消耗思考预算。
2. **非空截断触发预算翻倍重试**：[日报](../lib/reports/daily.js)在 `oneShot.generate` 返回 `ok: true` 但 `extractJson` 返回 `null`（或 `sanitizeReport` 失败）且 `stopReason` 为 `max-tokens` / `length` 时，与空正文同样触发 `retryMaxTokens`（如 `4096→8192`）重试，不再直接落入 `bad-output`。
3. **`bad-output` 日志与结构化诊断**：[日报](../lib/reports/daily.js)与[日报服务](../lib/reports/service.js)在 `!report` 路径补 `log.warn`，并在 `job_runs.summary` 中记录脱敏结构化字段（`route`、`tokenBudget`、`attempts`、`retriedBudget`、`stopReason`、`usage`、`parseStage`（区分 `extract-json` 与 `sanitize-empty`）及输出字符数），便于区分预算截断、模型软拒答与格式错误；不在日志或摘要中留存完整敏感正文。
4. **全天均匀抽样与字符预算分配**：修复[日报](../lib/reports/daily.js)中 `selectSample` 整数步长 `Math.floor(rows.length / limit)` 截尾问题，改为覆盖 `[0, N-1]` 全天的均匀下标抽样；当样本总字符超出 `MAX_TRANSCRIPT_CHARS` 时按全天均匀稀疏降采样，而非在头部塞满即 `break` 丢弃后半天消息（避免单个时段异常发言截断并垄断末尾上下文）。
5. **不可见控制字符清洗**：在[日报](../lib/reports/daily.js) `clean()` 及[共享摘要](../lib/core/messages/summary.js)归一化阶段剥离 `\u0000`（NUL）等不可见 C0 控制字符（`[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]`），避免影响模型输出、引文比对或下游 JSON 处理。

退出条件：新增离线合成单测覆盖上述五项（模拟 `max-tokens` 半截 JSON 触发翻倍重试、默认 `reasoningEffort: 'low'` 与不支持降级、`bad-output` 诊断字段及告警日志、大消息量全天均匀抽样不丢晚间时段、含 `\u0000` 消息清洗与引文校验），离线通过且不触及生产服务、真实 QQ 或外部模型。


### R4.3 群日报离线验收

2026-12-19 优先处理追加项。保留上面的现场记录与原计划。先用两批合成测试复现，首批 6 项和第二批 3 项均在修复前失败，另补 2 项降级及脱敏测试。没有读取线上原文，不能据此认定现场失败的具体原因。

- [日报生成](../lib/reports/daily.js)每次指定低推理档位，沿用宿主不支持时移除参数的逻辑。无正文或输出达到上限且解析或校验失败时，用相同材料按配置加大预算一次。兼容 max-tokens、max_tokens、length。有效结果、正常停止但格式错误、网络及鉴权错误不会触发预算重试。重试预算不高于首轮时关闭。
- bad-output 始终告警。[日报服务](../lib/reports/service.js)把脱敏诊断写入 job_runs.summary。route 是配置档的安全路由，未显式指定或不宜展示时为 null。tokenBudget、stopReason、usage、parseStage、outputChars 对应末次输出，attempts 统计日报层调用次数，retriedBudget 表示是否用过加大预算。extract-json 与 sanitize-empty 分别定位解析和内容校验阶段。日志和运行摘要不保留输出正文。
- 另复现 [流水](../lib/core/messages/flow.js) 的单页上限。日报原来请求 5,000 条，实际最多取得最早 1,000 条。现按群、业务日流式遍历，保留通用分页上限，全日统计与候选摘要为同一次读取。条数和 14,000 字符预算各按消息下标均匀抽取，至少两条时覆盖首尾，单条沿用首条。仅用入选行的可见原话核验引文。临时 SQLite 验证第 1,001 条夜间消息入选、次日消息排除。超大群全日扫描的实际耗时仍待观察。
- [共享摘要](../lib/core/messages/summary.js)在识别引用边界和媒体地址前清理不可见控制字符，保留换行和制表。日报昵称、输出和引文使用相同规则。

本地定向 100/100，隔离 RC.3 3/3。沿用临时副本和模拟流式模型，不使用真实服务。下一批 R4.2 仍待做。

```sh
node --test --test-isolation=none test/reports-daily.test.js test/reports-service.test.js test/reports-service-notify.test.js test/flow-store.test.js test/history-tools.test.js test/reports-relation.test.js test/messages-store.test.js
# 隔离 RC.3 副本，独立 HOME 和 DSH_HOME
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='R4\.3 |UNSUPPORTED_REASONING_EFFORT' test/host-llm.test.js test/memory-stage1.test.js
```


### R4.2 绘图确认和引用图文切换验收

**旧码复现与修复** 在 [绘图测试](../test/imagegen.test.js) 用同一张引用改图卡片分别模拟换档、会话代次变化、改图撤权、卡片禁用及应用换绑。各自先观察到草稿不可用，恢复设置后旧码仍可发起一次模拟请求。同群其他成员先观察到会话轮换也可复现。[待确认请求](../lib/qq/image-requests.js)现在按已观察到的作用域变化撤销失效草稿和计时器，单稿失效按对象身份撤销，防止迟到检查清除新稿。读取每个确认附件后复核权限。上述六例修复后请求、用量和发送均为零。另验更新卡片后的旧码和他人确认无效，本人并发确认仅提交一次，引用图在前、本条图在后，提示词为最终稿。未被运行时观察到的短暂配置变化没有历史记录可供追溯。

**隔离切换** [网关](../lib/qq/gateway.js)仅通过依赖注入的 `nodeQuoteEntries` 集合按 SDK 事件类型选择入口，默认不注入。三个入口分别为 GROUP_AT_MESSAGE_CREATE、C2C_MESSAGE_CREATE 和 GROUP_MESSAGE_CREATE。只对唯一命中、作者无冲突、原生图片类型及地址顺序一致、显式标签完整的引用，按原图号显示“前[引用第2张]中[引用第1张]后”。[节点结果](../lib/qq/inbound-nodes.js)仅用于展示，原始引用、身份判断、下载、授权和改稿命令保持现行依据。缺位、冲突、临时索引、推断附件及贴纸不切换。统计回调异常不影响展示。

**回退** 从集合移除对应入口，已投递的同 ID 事件不再下载或入箱，下一条新消息沿用原展示并且只投递一次。三条真实 SDK 分发链在隔离 RC.3 副本验证。116 例逐一对照切换前后的 SDK 消息和引用数据，只有“引用图文逆序”改变即时展示与历史摘要。未切换生产入口，未接入控制台开关。

**验收** 新增 11 项，本地 166/166，隔离 RC.3 85/85。仅使用合成事件、模拟附件、模型、计费与发送。下一批继续 R4.2 的本条图文混排、私聊合并和自适应历史切换回退，真实 QQ 采样、贴纸下标与绘图卡片真机验证另约。

```sh
node --test --test-isolation=none test/qq-inbound-nodes.test.js test/qq-inbound-replay.test.js test/qq-inline-attachments.test.js test/qq-quote-boundaries.test.js test/qq-quote-selection.test.js test/quote-render.test.js test/qq-adaptive-inbound.test.js test/qq-media-positions.test.js test/qq-replay.test.js
# 隔离 RC.3 副本，独立 HOME 和 DSH_HOME
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='R4\.[12] |R3\.3 |确认|换图|改稿|撤权|过期|草稿|换档|近期图片|SDK 1.1 (引用冲突|节点影子|引用边界|转发)|自适应批次|私聊合并' test/imagegen.test.js test/qq-gateway.test.js
```

### R4.2 本条图文混排与合并回退验收

**复现** 复用合成库中的“本条图文逆序”和“引用图文逆序”。群 @、私聊合并和自适应群历史三条网关测试最初都把原始 attachmentIndex 标签带入正文。第一次改动后，116 例对照又发现两例贴纸和显式标签争用附件。SDK 清洗后贴纸已成为普通文字。日报和关系评估还会把图号当作本人发言，日报会接受预算截出的半个图号。

**切换范围** 隔离副本按 SDK 事件类型向[网关](../lib/qq/gateway.js)注入 `nodeMessageEntries`，独立于引用的 `nodeQuoteEntries`，两者默认关闭。[本条展示](../lib/qq/inbound-nodes.js)从原始事件排除表情，在 SDK 去掉机器人提及后，仅对显式标签完整、一一对应且地址有效的原生图片启用。按原附件序号显示“前[本条第2张]中[本条第1张]后”。召回为“前 中 后”，候选、下载和主模型内联仍为 A、B。正文改写后旧展示失效。116 例逐一对照，单开本条展示仅“本条图文逆序”改变，SDK 消息保持原样。

**回退与证据** 私聊合并逐条编号，回复目标仍为首条。排队中清空集合保留已接收消息的展示。自适应群历史可同时显示引用和本条的原图号，历史图不预取，末条仅获得自己的素材。移除入口后重复事件没有再次下载或投递，新事件恢复原展示。[摘要](../lib/core/messages/summary.js)保留完整图号，按图号分隔原话。日报按消息抽样，关系评估共用每条 200 字预算。两者核验引文时都拒绝图号和跨图拼句。流水中手写的同格式图号也按边界处理。

**验收** 新增 6 项。本地定向 239/239，隔离 RC.3 网关 45/45。Node 24.24.0、腾讯 SDK 1.1.0，合成事件、模拟媒体和模型。没有开启生产展示。R0.2 待协调专用测试 Bot 采样，先核实真实图文下标、贴纸与显式标签共存结构。绘图卡片真机复验单独安排。未确认的格式继续沿用现行展示。

```sh
node --test --test-isolation=none test/qq-inbound-nodes.test.js test/qq-inbound-replay.test.js test/qq-inline-attachments.test.js test/qq-quote-boundaries.test.js test/qq-quote-selection.test.js test/quote-render.test.js test/qq-adaptive-inbound.test.js test/qq-media-positions.test.js test/qq-replay.test.js test/qq-flow-recorder.test.js test/reports-daily.test.js test/reports-relation.test.js test/qq-inbound-faces.test.js test/qq-media-redaction.test.js
# 隔离 RC.3 副本，独立 HOME 和 DSH_HOME
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='R4\.2 |R3\.3 |私聊合并|自适应批次|群聊 adaptive|SDK 1.1 (引用冲突|节点影子|引用边界|转发|单事件媒体)|R3\.2 |R3\.4 ' test/qq-gateway.test.js
```

### R0.2 受限采样离线演练

**复现与边界** 原控制台诊断能统计图片数量，不能确认显式标签顺序，采样后还会继续正常业务。单图带下标 1 原来只报告越界，无法与任意大数区分。[标签解析](../lib/qq/inline-attachments.js)新增受限观测值，最多为该数组长度，失败时仍不分配有效位置。贴纸下标继续只作假设。

**隔离** [独立窗口](../test/qq-inbound-window.mjs)复用五分钟计时和清除，官方 SDK 1.1.0 消息链只挂终止中间件。仅核实的应用、入口和既有精确白名单会话可命中，按本条开头独立八位数字一次采集。首版复现只在开窗时核对授权，撤权后仍可读取。现查看标记、接收和取样时都复核，发现失效立即清除。命中、取消、发现撤权和超时通过 signal 停收。控制台旧窗口的登录隔离、回合关联与去重保留。

**脱敏与重建** 摘要只含事件内匿名关系、结构、媒体方向、位置和枚举。[重建器](../test/qq-inbound-rebuild.mjs)用固定示例替换正文与身份，生成合成素材地址。116 例主事件均完成采样演练，71 例经 SDK 再分发后摘要一致。其余 45 例包含附件报告、转发、卡片、异常格式等，不能可靠还原则返回空值。这个结果只比较保留的结构，未验证上下文缓存、原图字节或真实客户端行为。原样本库仍为 116 例，没有增加实测记录。

**验收** Node 24.24.0。新增 10 项，本地 103/103，隔离 DSH 0.3.0-rc.3 网关 6/6。官方 SDK 实例无下游和日志，内存传输在四种关窗路径均只停止一次。控制台测试只使用本机随机端口、临时库和模拟连接。无真实接收器、凭据读取、QQ 收发、媒体下载或外部模型调用。

```sh
node --test --test-isolation=none test/qq-inbound-window.test.js test/inbound-probe.test.js test/qq-inbound-nodes.test.js test/qq-inline-attachments.test.js test/qq-inbound-faces.test.js test/qq-inbound-replay.test.js
# 隔离 RC.3 副本，独立 HOME 和 DSH_HOME
QQBOT_E2E=0 node --test --test-isolation=none --test-name-pattern='入站诊断 API|群聊采样只关联|SDK 1.1 节点影子|R4\.2 .*混排' test/qq-gateway.test.js
```

**下一步** 见[采样操作单](QQ-INBOUND-SAMPLING.md)。单独协调测试群与时间，再核对专用身份、唯一连接和现有白名单，准备限时外层进程，并实测 WebSocket 关停。先采群 @ 图文、引用、二次引用、同图和贴纸。普通群消息与私聊需另核权限。绘图卡片、模型理解和送达联调单独安排。

**电脑 QQ 首轮预检** 原临时测试库和绑定目录已不存在，旧控制台端口无监听。新建隔离库，核对专用应用，停用自动启动、机器人和私聊，群访问仅限精确白名单。限时控制台通过未登录拒绝检查，新接收器通过官方 SDK 纯内存自检。尚需维护者在本机恢复测试应用绑定和原测试群授权。未连接 QQ，未发放标记，不能将这次预检计为 G1 样本。

### R0.2 电脑 QQ 首轮实采（G0–G5）

2026-12-19。维护者在本机恢复专用测试应用密钥后，只读核对 `testAppMatch: true`、`hasBinding: true`、`autoStart: false`、机器人停用、私聊停用、`groupCount: 0`、`16298` 空闲且无残留进程。通过独立静默接收器（`verify.mjs`，单连接锁 + `timeout --foreground`，仅终止中间件、无回复/下载/模型/原始日志，不写库）先完成 G0 专用群纯文本验群并由维护者确认为原测试群，随后逐轮完成 G1–G5（每轮命中即停连并清窗）。采样结束后已复核进程退出、端口空闲、文件锁释放且隔离库无变更。以下仅记录匿名结构与对照，不含数字标记、真实标识、原文、描述、文件名、地址或原始载荷。

| 场景编号 | 客户端 | 实际操作与是否拆条 | 事件类别 | 结构差异与关键观测 | 重建结果 | 清窗与停连 |
|---|---|---|---|---|---|---|
| G0 | 电脑 QQ | 原测试群仅 @ Bot 纯文本验证（未拆条） | `GROUP_AT_MESSAGE_CREATE` | 首次尝试因外层 `timeout` 缺 `--foreground` 阻塞标准输入而终止重来；重连后命中（`mentions` 未含 `is_you: true`，无引用/附件），内存绑定群与发送者后立即停连待确认 | 不入样本（仅验群） | 已清窗、已停连 |
| G1 | 电脑 QQ | 单条合并发送两张测试图（A 红横、B 蓝竖），未输入「前/中/后」文字，未拆条 | `GROUP_AT_MESSAGE_CREATE` | 根节点 `type: 0`，`hasText: false`，`nativeCount: 2`（`image/png` 依次 `wide`、`tall`），`tags: []`、`unplaced: []`；无引用索引 | `replay: true`（结构重建一致） | 已清窗、已停连 |
| G2 | 电脑 QQ | 回复 G1 并 @ Bot 发送纯文本，未拆条 | `GROUP_AT_MESSAGE_CREATE` | 根节点 `type: 103`，`scene: 0` 与 `sdk: 0` 一致且 `temporary: false`；`$.msg_elements[0]`（`type: 103`、`index: 0`、`author: null`、`nativeCount: 2`，`wide`/`tall` PNG，`tags: []`）被现行链与影子链一致命中；附带 `$.parallel_message.msg_nodes[0]`（`type: 0`、`index: null`、纯文本） | `replay: true`（结构重建一致） | 已清窗、已停连 |
| G3 | 电脑 QQ | 回复 G2 并 @ Bot 发送纯文本，未拆条 | `GROUP_AT_MESSAGE_CREATE` | 根节点 `type: 103`，`scene: 0` 与 `sdk: 0` 一致且 **`temporary: true`**（临时索引）；`$.msg_elements[0]` 为纯文本且 `type: null`、`index: null`、`author: null`、`files: []`（内层 G1 图片未透出）；现行链 `fallback`、影子链选中 `$.msg_elements[0]`；附带 `$.parallel_message.msg_nodes[0]` | `replay: true`（结构重建一致） | 已清窗、已停连 |
| G4 | 电脑 QQ | 重新回复 G1 并 @ Bot 发送文字且直附原图 A，未拆条 | `GROUP_AT_MESSAGE_CREATE` | 本条 `type: 103` 直附 `nativeCount: 1`（`wide` PNG，`media: 0`）；引用 `$.msg_elements[0]` 含 `nativeCount: 2`（`wide` PNG `media: 1`、`tall` PNG `media: 2`）。重复上传同一 A 文件时平台分配了不同资源键（事件内 `media: 0` 与 `1` 未合并）；两边 `tags: []`；附带 `$.parallel_message.msg_nodes[0]` | `replay: true`（结构重建一致） | 已清窗、已停连 |
| G5 | 电脑 QQ | 单条合并输入「前 + QQ 动图 + 中 + 蓝竖图 B + 后」，未拆条 | `GROUP_AT_MESSAGE_CREATE` | 根节点 `type: 0`，`hasText: true`，`nativeCount: 2`：`attachments[0]` 为 `image/gif`（`square`），`attachments[1]` 为 `image/png`（`tall`）。正文出现 `tags: [text, face(type="6", slot=0), text]`，`unplaced: [1]`——QQ 动图以 `faceType=6` 零基下标 `0` 指向 `attachments[0]`，而夹在「中」与「后」之间的普通 PNG 图 B 未产生 `<attachmentType=...>` 标签，前后文字合并为后段文本 | `replay: true`（结构重建一致） | 已清窗、已停连 |

**实测结论与未覆盖项**
1. **五例全部静默采集并重建一致**：真实 WebSocket 路径下，每轮命中后 `AbortSignal` 均可驱动官方 SDK 1.1.0 正常停连回到 `idle`，整个过程无回复、无下载、无模型调用、无落盘。
2. **G5 关键证据**：单条真实电脑 QQ 样本中观察到 `faceType=6` 且 `faceId="0"` 指向同条 `attachments[0]`（`image/gif`），而同条直附普通 PNG 图 B 位于 `attachments[1]` 且无显式 `<attachmentType=...>` 标签（归入 `unplaced: [1]`）。按计划约束，单例不足以推断全部客户端协议，仍保持保守策略，后续可结合手机端与更多动图/多图混排样本再评估。
3. **G3 关键证据**：二次引用（回复“引用了带图消息的回复”）在电脑 QQ 上返回临时索引（`temporary: true`），引用元素仅含纯文本、不含内层图片，与 R1.2 对 `TMP_` 临时索引和禁止猜测内层图的防护方向吻合。
4. **G4 关键证据**：再次上传同一张图片 A 时，事件内 `qqMediaKey` 与引用中的原图 A 不同（`media: 0` vs `1`），说明跨消息重新上传不触发同键合并，与 R2.1 按事件内精确资源键复用的设计一致。
5. **未覆盖项与夹具固化**：本轮已在 G5 实测验证电脑 QQ 中夹在文字之间的普通 PNG 直附图未产生 `<attachmentType=...>` 标签；尚未采手机 QQ、非 @ 普通群消息、私聊、合并转发、卡片与真实绘图卡片联调。G1–G5 脱敏重建样本（`sampledSamples`，来源 `R0.2 电脑 QQ / 实测结构重建`）已并入[夹具](../test/qq-inbound.fixture.mjs)，总样本由 116 例增至 121 例（可重建 76 例）。运行 `node test/inspect-qq-inbound.mjs` 与 10 项入站回归（151/151，含新增 G1–G5 字段断言）全部通过，八个文字出口零命中，R4.2 引用/本条切换对照保持仅原逆序样本变化。

```sh
node test/inspect-qq-inbound.mjs
node --test --test-isolation=none test/qq-inbound-window.test.js test/inbound-probe.test.js test/qq-inbound-nodes.test.js test/qq-inline-attachments.test.js test/qq-inbound-faces.test.js test/qq-inbound-replay.test.js test/qq-quote-selection.test.js test/qq-quote-boundaries.test.js test/qq-media-positions.test.js test/qq-media-redaction.test.js
```

### 聚焦隔离真实联调记录（2026-12-19 · DSH 0.3.0-rc.3）

在独立临时 `HOME` / `DSH_HOME`、临时 SQLite、唯一原测试群白名单、仅 `@/引用` 触发及本机回环模拟绘图（\$0 计费）下，使用真实对话模型完成 4 轮端到端实测；联调结束后已停用并停止隔离测试 Bot，释放全部临时端口，生产服务保持原状。

| 轮次 | 场景 | 实测结果与观察 |
|---|---|---|
| 1 | 混合视觉直看（引用双图含动图与测试图 B） | 2 张引用图均内联送入主对话模型（`image/jpeg` + `image/png`），无本地路径或签名暴露，主模型准确识别两张图内容 |
| 2 | 回复助手纯文字回答，要求用独立视觉精读“刚才那张图” | 主模型主动发起 `qqbot_describe_image(mode="describe")`；因被引用消息为助手纯文字（无图），且上一轮被引用的旧消息早于本连接启动且无作者证据，R4.1 保守授权拒绝补号并返回明确提示，模型未编造细节，如实提示重新附图或引用原消息。本轮未产生实际独立视觉远端请求 |
| 3 | 引用表情包改图 + 机器人标准形象 + 确认生成（本机模拟） | 主模型内联看到 `image/webp` 后调用 `qqbot_edit_image`（`references: [1]`、`botReference: "portrait"`），发出拼版与三按钮确认面板；本人确认后本机模拟服务收到且仅收到 **1 次** `POST /v1/images/edits`（`imageParts: 2`），零额外请求 |
| 4 | 边界抽检（回复二次引用消息询问图片内容） | 嵌套引用仅见文字记录与脱敏文件名，内联图片数为 0，无下载地址泄露，模型未借用内层历史图，明确告知无法看图并请重新附图或引用原图 |

**待后续评估与补验**
1. 本轮尚未实测到一次成功的 `qqbot_describe_image(mode="describe")` 远端独立视觉返回（第 2 轮因回复助手纯文字且旧引用无作者证据被安全拦截），以及首稿后自然语言连续改稿（`qqbot_send_image_card` 更新草稿与旧码作废）。
2. **已实装可配置近期图片回看（2026-12-19 追加）**：针对第 2 轮观察到的群聊回看体验，按配置档在[配置 Schema](../lib/core/config/schema.js)（`模型 → 视觉识别`）新增 `vision.recentScope`（`self` 仅本人默认 / `peer` 同会话所有人）与 `vision.recentWindowMinutes`（`0–60` 分钟，默认 `5`，`0` 关闭，不随回看续期），接入 [settings](../lib/qq/settings.js)、[recent-images](../lib/qq/recent-images.js)、[image-requests](../lib/qq/image-requests.js) 与 [quote-images](../lib/qq/quote-images.js)。选择 `peer` 时支持同群内回看任意成员在时限内发出或刚引用过的图片，并支持「回复助手纯文字消息追问“刚才那张图”」；跨群隔离、卡片预览、转发记录、冲突引用、收窄范围/缩短时限立即失效及绘图确认严格限本人均保持不变。新增 [qq-recent-images-config.test.js](../test/qq-recent-images-config.test.js)，本地 154/154、隔离 RC.3 网关与绘图 88/88 及前端 `tsc --noEmit` 全部通过（未覆盖 `web/dist`）。
