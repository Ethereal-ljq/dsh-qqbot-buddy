# QQ 传输层契约（M3）

> 目标：把 v0.22 的 QQ 协议资产搬进 v2，只改"接线"，不改协议逻辑。
> 唯一入口：`lib/qq/gateway.js` 导出 `createQqTransportFactory({ ctx, runtime, logger })`。

## 1. 生命周期

```js
// factory 返回 (botRuntime) => transport
// host/agent.js 在 index.js 里为每个 bot 调用一次 registerTransport(bot.id, factory)
const transport = {
  async start() {},   // 建立 QQBot 连接、装中间件、订阅出站事件；失败 throw（host 置 status=error）
  async stop() {},    // 断开、清理定时器与监听
};
```

## 2. 入站

- `botRuntime` 提供：
  - `id / bot`（appId/appSecret/cwd）
  - `settingsFor(peer)` → 生效设置（Profile 层，含 reply.*）
  - `followup(peer, { text, imageBlocks, replyTarget })` 投递 UserMessage。replyTarget 单独留在当前会话内存，包含 scope、targetId 和可选的 msgId、refIdx。调试调用不传目标。
  - 带图消息只在入箱前的附件准备或消息构造失败时降级。调用宿主 followup 后，无论抛错还是返回失败，都不再自动提交第二条纯文本。
  - 有回复目标且宿主明确返回未选择模型时，入箱前抛出 `session_model_missing`。普通 QQ 入站只向原消息提示一次，不降级成纯文本重投。无目标的内部探针仍可检查装配。
  - `whenIdle(peer)` → 等当前 turn 结束（串行化）
  - `cwd`（媒体目录建议 `<cwd>/media`）
- peer 一律用 `core/peer.js` 的 `formatPeer(type,id)`：`group:<openid>` / `c2c:<openid>`。
- 中间件链（移植自 v0.22 `lib/qq/middleware.js`）：过滤 → 访问控制 → 历史缓冲 → 引用解析 → @识别 →
  清洗 → 限流 → 命令拦截 → 频率门控（`gate.js` 纯函数）→ 同会话排队 → 附件下载 → 触发 `followup`。
- 网关把入站处理的 Promise 返回给 SDK，等待宿主 whenIdle。普通群聊按群逐条处理，群之间可以并行。私聊通过 SDK 的 onMerge 收集等待消息，在取得会话写权后逐条复核，只合并剩余文字。首条保留消息继续自己的中间件链，沿用其引用、附件和回复目标。全批已处理则停止投递。自适应采样沿用原有攒批逻辑。命令在排队前执行。
- 群聊每个会话最多等待 maxQueue 条。超出上限的消息停止处理。处理超时会通知当前中间件，已经入箱的回合等待处理器退出后才让下一条接手。停止或重启后，旧连接尚未提交的排队消息不会进入新实例。
- 频率参数从 `settingsFor(peer).reply` 取（v1 从 settings 单例取，改一处即可）。

## 3. 出站

- 只订阅一次：`ctx.on('session/event', handler)`（插件 ctx，全局）。
- 用 `host.findSession(sessionId)` 反查 `{ botId, peer, runtime }`（未知 session 直接忽略）。
- `turn/end` → 取本 turn 最后一段 assistant 文本 → `sender.js` 发送；流式中间态不发。
- 发送走 `lib/qq/sender.js`（被动回复预算、错误码分类、Markdown→纯文本回退、主动消息限速、引用回复）。
- 受管会话在入箱前核对目标与 peer，按 DSH UserMessage.id 登记。消息 ID 与 QQ 的 msgId 用途不同。只有收到同一会话的 turn/start 和匹配的 user/message，才能建立本轮 QQ 目标。运行时背景段不发起新回复。
- Web、Schedule、后台任务、调试输入、未知来源和混合来源默认不外发。迟到的其他 turn 事件不得改变当前目标。发送工具执行时也须核实该回合的来源。
- turn/end 同步取走目标，后续异步发送的文本、异常提示和自动补图共享这一快照。取消时不发残留文本。全部投递收敛后清除未认领的目标，重启不重放旧回复。
- 归档和普通写占用返回明确提示，禁止自动解档或重建覆盖。首次恢复明确缺失后，若创建遇到同一会话的 SessionAlreadyExistsError，重新检查归档并仅再尝试恢复一次。其他 ID、存储故障或后续恢复失败保留原错误。准备期间、投递后等待 whenIdle 期间及 Agent 正在运行时不执行闲置回收。
- 首步前被阻止时，只有同一个 Agent、同一个 turn 的 `agent/inbox/claimed` 唯一命中已登记的 QQ 输入，且目标带 msgId、会话仍在归档列表内，才回一条恢复提示。该事件不授予工具或模型回复权限。缺少认领事件、多输入、已进入步骤、取消或重复结束时均不发该提示。
- 文本和卡片遇到超时、连接中断、5xx 或无法确认的错误，返回 `UNKNOWN_DELIVERY` 并停止自动重发。明确的窗口过期、限流、格式拒绝和连接未建立仍按相应策略处理。
- Buddy 按 Bot、AppID、会话类型、会话 ID 和消息 ID 去重。同一 SDK 实例先过滤已见事件，每 Bot 最多 2000 条，窗口 10 分钟。空 ID 跳过去重，不根据正文判断。
- 同一 transport 更换 SDK 实例时，仍在提交的消息也会被拦截。v21 在 `qq_inbox_seen` 上增加可空的 `pending_seq` 和 `pending_hash`。给 RC.1 宿主投递前，先记录预计的会话事件序号及 AppID、会话 ID、DSH 输入 ID 的组合摘要。宿主 followup 接受并完成会话写盘后，将记录替换为已确认摘要。已入箱后写盘报错不会引起追加投递。
- 重启时仅将已确认项直接载入去重缓存。遇到未确认项，先过访问控制，再从本会话读取该序号的一条事件。必须是 `agent/inbox/spliced` 的 next-turn 插入，来源为 user 且组合摘要相符，才据此拦截重放。没有入箱事件或身份不匹配时允许继续。旧输入不恢复 QQ 回复目标。
- 若会话仍由其他宿主持有，且相同消息已有去重记录，不额外发送占用提示。待确认记录释放本连接的已见标记，允许后续重投再核对。此时不抢发占用提示，不自动重投。普通入站取得写权后、写转录和入箱前再次查重，防止另一宿主在等待期间已处理该消息。自适应批次按条复核，再按剩余消息判断是否触发并选择回复目标。
- 去重表保存 Bot 内部 ID、SHA-256 摘要、时间和待核对序号，不保存消息正文、原始 QQ 标识或原始 DSH 输入 ID。每 Bot 最多 2000 条，10 分钟后失效，创建传输实例及写入时清理，删除 Bot 时级联清理。SQLite 不可用时退回内存去重。不同宿主同时抢收、写入故障和会话轮换等场景仍有重复风险。
- 未提交的排队消息、纯命令和拦截项不进入持久记录。合并输入在一次成功提交后用同一个 SQLite 事务记录多个摘要。自适应群批次包括实际组装进历史的条目和末条，回复目标仍为末条。私聊包括合并的文字以及随首条进入正文的卡片或附件。未参与合并的后续空正文媒体不登记。
- v20 的消息流水以 `(bot_id, peer, message_id)` 为非空 ID 的唯一键。相同 ID 在不同群、私聊分别存储。此索引只约束流水写入，不表示宿主已接收入箱。群历史卡片缓存按 Bot、AppID、群和消息 ID 回查，私聊不写入，归属不全时不回填。

### 只读诊断

已登录的控制台使用 `GET /api/bots/:id/diagnostics`，仅查询指定机器人的当前传输实例。机器人不存在返回 404，未启动过时计数和步骤为 null。读取不会创建会话、启动机器人或触发模型调用。

- `ready` 取网关的当前连接状态。`countersSince` 为传输实例创建时间。计数跨同一实例的启停保留。
- `received` 在去重和访问控制之前计数，`blocked` 为访问控制拦截次数。`triggered` 与 `skipped` 来自回复策略，不覆盖所有指令和过滤分支。几项不能相加推算消息总量。
- `replies` 只统计至少有一个文本片段发送成功的助手回合，`lastReplyAt` 是最近成功时间。发送成功不代表用户已读。
- `unknownDeliveries` 是 `sendFailures` 中无法确认送达的次数，适用于统一发送器的文本和卡片。它与 SDK 正常返回但缺少 ID 的 `sendsWithoutReceipt` 分开统计。归档提示不计入助手回复。
- 统一发送器按实际 SDK 调用统计。返回非空消息 ID 时累加 `sendReceipts` 并更新 `lastReceiptAt`，正常返回但未给出 ID 时累加 `sendsWithoutReceipt`。计数涵盖发送器处理的文本、指令回复和卡片，拆分发送按片段计，不重复计汇总结果。诊断接口不返回原始回执或 ID。`sendFailures` 包括后续重试成功的失败尝试。这些计数无法单独证明某个回合已送达。
- `calls[].successAt` 仅标记当前声明工具由宿主报告成功的结果时间。最近成功限于同机器人、同一会话和截至所选步骤的保留记录。取消、拒绝和失败不更新时间。守卫拒绝以固定 BUDDY_ 分类码和宿主审批码展示，不解析错误正文。工具返回的业务结果与 QQ 回执仍需各自核对。
- `context.steps[].modelRoute` 是助手消息来源中的 provider 和 model，仅允许短路由名称，缺失或格式不可用时为 null。source 在结束前为 pending，结束后取该回合 route。context.usageGroups 按来源和响应模型汇总当前步骤窗口，samples 为步骤数，totals 只加总上报值，coverage 为每个字段的上报数。
- `sideUsage` 独立于 context，按 Bot、任务和请求路由汇总最近 100 次旁路调用，包含 since、limit、groups。来源限定 daily-report、memory-collect、relation、vision。重试按每次流调用记录，未上报的字段不补零。模型标识不含凭据、端点或路径。
- `tools.levelChars` 分列 L0、L1、L2、L3 和 punctuation，合计为 schemaChars，缺少档位快照时省略。promptChars.toolIndex 是 guide 内部按需索引的长度，不再累加。

- `context.steps[].promptChars` 按 system/message 的具名有效段和 runtime-context 最新快照计算 Buddy 七项 UTF-16 长度，只记录数字。增量覆盖同名段，撤销为零，缺失证据为未知，压缩后等待新快照。不扫描聊天历史，不与模型 Token 相加。
- `context.turns[].leaseObservation` 为可选的回合结束快照。completedInputs 只累计本会话有模型步骤且完成的单一 QQ 输入。items 仅含末步仍适用的工具名、起点依据 basis（observed 或 success）、闲置轮次 idleInputs、闲置毫秒 idleMs、阈值 inputLimit 与 minuteLimit、是否达到阈值 candidate。达到任一阈值只作标记，缺失不能解释为闲置。

- `tools.levels` 按同一步的配置快照为声明工具标注 L0 至 L3。active 的 qqbot_enable 为 L0，其余 active 为 L1，passive 为 L2，cold 为 L3。缺少快照时省略，档位只作观察。
- `tools.activation` 仅对应已声明工具，依据 step/start 的档位与已确认激活集合区分常驻、点名、分组和激活入口。设置不可读时省略，待确认提案不作归因。每步读取一次当前配置，不触发工具枚举，不改变准入。执行时仍可能撤权。
- `context.steps[].tools` 在 assistant/message 时读取该会话当前 requestHeader().tools。names 是当步声明，schemaChars 为工具数组 JSON 的 UTF-16 长度，未声明时为 0，不折算 Token。请求头缺失、异常或工具超过 512 项时返回 null。calls 依同一步的调用 ID 匹配结果，最多 100 次，超出标记 callsTruncated。只返回已声明工具名及固定状态，未声明的调用名为 null。UNKNOWN_TOOL 显示执行时不可用，无法区分名称错误和中途撤权。调用 ID 不进入快照，切换步骤或结束即释放。
- `context.since` 是本次观测开始时间。只保存最近 100 个带回合号和步骤号的 assistant/message，停止时清空。没有产生该事件的失败不生成步骤。会话编号仅用于本次运行内关联。每步的 `qqTarget` 表示生成时有已认领的 QQ 目标，`outcome` 取所属回合结束状态。两项均不能证明投递成功。
- `qq/turn` 通过已鉴权的控制台 SSE 发送 `botId`、随机 `ref` 和结果分类 `result`。点击时按 Bot 读取 diagnostics 并精确匹配 `context.turns[].ref`。窗口淘汰或重启后失效，不按时间或最新回合回退。通知不含消息正文、QQ 用户标识、用量或工具参数。无文本发送记录不能排除已发送媒体。断流恢复后刷新状态快照，事件不补发。
- `context.turns` 另保留最近 100 个已结束回合，按会话编号和回合号关联 `context.steps`。即使模型没有返回助手消息，也会记录结束状态和 `hasAssistant: false`。例如，首步前归档可产生 `blocked`。这个状态也可能来自其他宿主拦截，不能据此自动解档。
- 关联到具体 QQ 目标的回合有 `scope`。回合的 `delivery` 默认为 null，尝试发送最终文本时记录 `kind`，取值为 assistant、archive 或 error。仅统计这一回合经最终回复通道发出的文本及提示，不包含命令、工具主动发出的卡片、文件和图片。
- `delivery.finishedAt` 为空表示仍在发送。`interrupted` 表示发送流程没有正常走完。按最终发送片段统计有回执 receipts、正常返回但无 ID 的 withoutReceipt、明确失败 failed 和送达未知 unknown。拆分后的各个片段只计一次。平台拒绝后改格式、换序号等中间尝试只进入全局统计。回合 completed 只说明模型执行已结束。
- `sample.duplicateDrops` 只计采样命中后、同一连接去重器拦截的同范围、同会话、同消息 ID 次数。摘要在首次回合关联后保留至采样结束，重复命中不续期。无法生成摘要时返回 null。0 仅表示窗口内未观察到匹配的拦截，不能推断平台未重投。此计数不含持久化去重或采样命中之前的事件。
- 临时采样 `GET /api/bots/:id/inbound-probe` 的 `sample.turnRef` 用 session 和 turn 连接同一机器人本次运行内的回合与步骤。只在范围、目标和原始消息 ID 都匹配时关联，匹配摘要仅在内存中短暂保留。未关联时不要按时间推断归属。采样的创建、访问和取消均保留原有控制台会话隔离。
- 回合的 `route` 反映消息归属。仅一个登记过的 QQ 输入为 `qq`，与其他输入混合为 `mixed`，未匹配登记的输入为 `unmatched`，尚未收到有效输入事件为 `unclaimed`。观测不到归属时为 `unknown`。来源相同的 Web 和调试输入不再细分。
- 用量仅从每步顶层 usage 的已知非负整数字段读取，缺失整段时返回 null。响应不含聊天内容、标识原文、工具参数、错误原文或密钥。

## 4. 移植清单（v0.22 → v2）

| v1 文件 | v2 处理 |
|---|---|
| `lib/qq/error-codes.js` `gate.js` `adaptive.js` `events.js` `interaction.js` `attachment.js` `inline-image.js` `media-cleaner.js` | 直接搬（纯函数/无 store 依赖） |
| `lib/qq/sender.js` `outbound.js` `middleware.js` `inbound.js` `commands.js` | 搬 + 把 settings 单例换成 `settingsFor(peer)`；store 依赖换成 `runtime.db`/`core/*` |
| `lib/qq/gateway.js` | 重写为 `createQqTransportFactory`（连接/断开/注册中间件） |
| `lib/qq/session-manager.js` | 不搬：v2 已由 `host/agent.js`（BotRuntime）承担 |
| `lib/qq/commands.js` | 搬，命令回复直接用 sender；`/new` 改为 dispose 当前 agent 后重建 |

依赖：`@tencent-connect/qqbot-nodejs`（package.json 已声明）。测试用 `test/helpers` 里的假 SDK。

## 5. 验收

1. `npm test` 全绿（移植的协议测试必须包含：被动预算、错误码分类、去重窗口、分条）。
2. 无凭据时 `start()` 优雅失败（不抛未捕获异常、不影响其他 bot）。
3. `scripts/probe-tools.mjs`（M2 收尾）能验证冷会话工具集合一致。
