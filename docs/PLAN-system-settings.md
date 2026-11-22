# 系统设置（全局设置）方案

> 状态：计划内全部实现（P0/P1/P2 + 日志级别 / dataDir 迁移 / 控制台在线切换 / per-peer 工作区 / DSH Web 会话分组）｜2026-11-22｜基线 1.0.1-alpha.6（f8d5edc）｜页面：控制台「系统 → 系统设置」

---

## 0. 结论摘要

1. 插件已有三层设置（配置档 / 机器人 / 全局），但**全局层只有 3 项**（`voice.defaultProvider`、`asr.defaultProvider`、`asr.maxSeconds`）。真正的"整体设置"——工作区、自动启动、访问白名单、控制台监听、消息上限、数据清理——全部躺在 `cordis.patch.yml`，改一次要重启 dsh。
2. 新增「系统 → 系统设置」页，分区为：**运行与工作区 / 对话链路 / 访问控制 / 默认配置 / 控制台与安全 / 数据与维护 / 关于与诊断**。
3. 存储复用 `settings` 表全局层（`bot_id=''`）；**优先级：控制台（DB）> 部署 YAML > 代码默认**，按叶子键覆盖，界面标出每项来源。
4. 生效分三档并显式标注：**即时 / 重启机器人 / 重启 dsh**；保存时告诉用户"会重启 N 个机器人"，而不是让用户自己猜。
5. 最值钱的三项：工作区根（`workspaceRoot`）、访问白名单（`access.*`）、媒体与审计清理（`media.ttlHours`、`audit.retainDays`）。
6. 顺带修 3 个"声明了但没接线"的配置：`maxBots`（创建时未校验）、`sessionIdleTimeout`（无任何引用）、`media.ttlHours`（`startMediaCleanup` 已有 ttl 参数，只是没传）。
7. 数据目录 `dataDir` 与 `console.enabled` 属于"启动前就必须知道"的引导项，**只读展示**，不进可编辑表单（详见 §5.4）；`console.host/port` 已改为可在线切换。
8. **P0 已落地**：14 个系统项 + 6 个 tab + 工作区热更 + 访问控制（含 open 二次确认）+ 媒体/审计清理 + token 重置/会话吊销 + 维护任务；`maxBots` 与 `media.ttlHours` 已接线。
9. **P1 已落地**：默认配置模板（播种 + 差异预览后应用到现有档）、工作区迁移向导（`repoint` / `move` + dryRun + 回滚）、被拦 openid 环形缓冲与一键加白、控制台会话有效期热更、SQLite 备份 / VACUUM / 导出配置快照。
10. **P2 已落地**：单字段「恢复为启动配置」、从现有机器人复制配置为默认、配置快照导入、每日自动备份 + 保留份数、会话闲置回收（`sessionIdleTimeout` 真正接线）、`timezone` 贯穿日报日期边界/小时分布/调度判断。
11. **基础设施补齐**：日志级别、dataDir 迁移向导、控制台 host/port 在线切换、per-peer 独立工作区（hash 目录 + 重启迁移 + 旧目录保留作备份）。计划内条目全部实现。
12. **DSH Web 会话分组**：`web.grouping=off|bot|peer|all`，用会话头 cwd 做分组锚点、`workingDirectory` 保留实际文件目录；只对新会话生效，老会话用可选「重置会话并迁移分组」。

---

## 1. 现状：设置散在哪

| 位置 | 代表项 | 改法 | 生效 | 问题 |
| --- | --- | --- | --- | --- |
| 配置档（profile 层，SQLite） | 90 项里的 87 项：回复、人设、模型、工具、记忆、日报…… | 控制台「配置档」 | 每轮现读，即时 | 只能按"群/类型"绑定，管不到整机 |
| 机器人（bot 层，SQLite） | **0 项**（层机制在，schema 没定义 `scope:'bot'` 的项） | — | — | 每 bot 只有 `cwd` 一个物理差异 |
| 全局（global 层，SQLite） | 3 项：TTS/ASR 默认供应商、ASR 最长时长 | 「模型」页语音 tab | 即时 | 只有模型类，没有系统类 |
| 部署配置（`cordis.patch.yml`） | 18 个叶子键：`dataDir`/`workspaceRoot`/`autoStart`/`debug`/`console.*`/`access.*`/消息上限等 | 手改 YAML + 重启 dsh | 重启 dsh | 见下方"三个坑" |
| 环境变量 | `QQBOT_BASE_URL`、`QQBOT_EDGE_TTS_URL` | shell / systemd | 重启 dsh | 无界面可查 |

### 1.1 三个"声明了但没生效"的坑

| 配置 | 现状 | 影响 |
| --- | --- | --- |
| `maxBots` | `config-schema.js` 有默认 16，`createBot` 未校验（全仓库无引用） | 机器人数无上限 |
| `sessionIdleTimeout` | 只有 schema 一行，全仓库无引用；`BotRuntime.sessions` 按 peer 只增不减 | 长跑进程会话/agent 内存累积 |
| `media.ttlHours` | `lib/qq/media-cleaner.js` 注释明说"ConfigSchema 没有该字段"，`startMediaCleanup` 接收 `ttlHours` 但 gateway 只传 `{mediaDir, logger}`，固定 168h | 媒体缓存保留期不可调 |

### 1.2 文档与实现不一致（顺手修）

README 与 USER-GUIDE 写"群消息在门控前就已落库，不受白名单影响，可在消息流水里看被拦的 openid"。实际 `middleware.js` 的顺序是 `accessPolicy（4）→ … → flowRecorder（8.5）`，SDK 的 `accessPolicy` 命中后直接 `ctx.stop()`，**被拦消息根本进不了流水**。所以"从流水找 openid"这条路现在是断的，这也是把"最近被拦 openid"放进系统设置页的直接理由（见 §6.4）。

### 1.3 另一个事实：改了不一定立刻生效

`lib/qq/gateway.js` 在 `bootstrap()` 里一次性装中间件与 outbound：

- `accessPolicy`（`config.access`）、`historyBuffer`（`config.historyLimit`）、`sessionAdapter`（`maxQueue`/`processingTimeoutMs`）、`createOutboundHandler`（`textChunkLimit`）都是**启动时快照**；
- 因此这些项保存后必须**重建 transport**（重启该机器人，约 1–2 秒），不是即时。

这一点必须在 UI 上说清楚，否则"保存了没反应"会被当成 bug。

---

## 2. 目标与非目标

**目标**

- 一次登录，在控制台把"整机级"设置改完，不碰 YAML、不重启 dsh（少数引导项除外）；
- 每项都能看到：当前值、来源（控制台 / 启动配置）、生效方式、校验错误；
- 影响面大的操作（访问控制、工作区、清理/备份）有二次确认、审计、预览或回滚路径。

**非目标（本期不做）**

- 多用户与权限分级（控制台仍是单 token）；
- 在线迁移 `dataDir`（P2 另议）；
- 把配置档级策略搬进系统页（仍在「配置档」页）；
- 在 DSH 宿主设置页再开一套入口（DESIGN-v2 §0.1 的 console 小段仍按原计划，单独迭代）。

---

## 3. 页面信息架构

导航新增：`系统` 组 → **系统设置**（`/system`），审计日志保留在其后。

```
web/src/router.ts
{ path: '/system', label: '系统设置', group: '系统' },   // 放在 /audit 之前
```

页面顶部固定一条"整机状态条"：**工作区 · 数据目录 · 控制台地址 · 版本 · 运行时长**，任何 tab 下都能看到。

| Tab | 内容 | 主要数据源 |
| --- | --- | --- |
| 运行与工作区 | 工作区根、每会话独立工作区、新 bot 落点预览、自动启动、人数上限、调试/日志级别、时区 | `/api/system` + `/api/system/settings` |
| 对话链路 | 单条字符上限、历史条数、单轮超时、队列上限、会话闲置回收 | 同上 |
| 访问控制 | 私聊/群模式与白名单、被拦 openid、open 模式警示 | 同上 + onBlock 环形缓冲（P1） |
| 默认配置 | 新建机器人/配置档的继承基线（P1） | `/api/system/defaults` |
| 控制台与安全 | 监听地址/端口（在线切换）、token 重置、会话有效期、吊销会话 | `/api/system` + actions |
| 数据与维护 | 媒体 TTL、审计保留、DB 体积、备份、VACUUM、立即清理 | `/api/system` + actions |
| 关于与诊断 | 版本矩阵、路径、宿主/连接状态、复制诊断信息 | `/api/system` |

> P0 已实现除「默认配置」外的 6 个 tab；「默认配置」随 P1 的 defaults 层一起上。

**交互约定**

- 每个字段右侧一个生效徽标：`即时` / `重启机器人` / `重启 dsh`；
- 每个字段左侧一个来源徽标：`控制台` / `启动配置`；控制台值旁有「恢复」按钮（删除该叶子，回落到启动配置）；
- 底部吸底保存条：`已修改 N 项` + `保存并重启受影响机器人（推荐）` 复选框 + 保存；
- 未保存离开时提示（与配置档页一致）。

---

## 4. 设置项清单

约定：系统级设置的 key **与 `cordis.patch.yml` 同名**，便于对照、复制 patch、按 key 做优先级覆盖。类型/控件沿用「配置档」的 schema 词汇（switch / number / text / tags / radio / select）。

### 4.1 运行与工作区（`section: system.runtime`，P0）

| 设置项 | key | 控件/类型 | 默认 | 生效 | 校验与说明 |
| --- | --- | --- | --- | --- | --- |
| 工作区根目录 | `workspaceRoot` | text + 「浏览」目录选择 | `''` = dsh 启动目录 | 即时（只影响新建 bot；老 bot 保持已存 cwd） | 绝对路径或 `~/…`；自动创建；必须可写；不能等于/位于 `dataDir` 内；位于 dsh 启动目录之外时红字提示"需要 danger-full-access，工具写文件会被沙箱拒绝" |
| 新机器人落点 | （只读预览） | text | `<root>/bots/<botId>` | — | 实时随工作区根变化 |
| 插件加载后自动启动 | `autoStart` | switch | `true` | **重启 dsh** | 关闭后所有 bot 停在 idle，需手动启动 |
| 机器人数上限 | `maxBots` | number | `16` | 即时（创建时校验） | 1–64；到上限时创建返回 409 并提示。store 侧做成**可选注入**（`createConfigStore({ maxBots: () => ... })`，不传不限制），避免影响脚本与现有单测 |
| 每会话独立工作区 | `workspace.perPeer` | switch | `false` | 重启机器人 | 开启后每个 peer 用 `<bot cwd>/peers/<type>-<hash>`；重启后 resume 迁移，旧目录保留作备份 |
| DSH Web 会话分组 | `web.grouping` | enum（off/bot/peer/all） | `off` | 重启机器人（新会话） | 只用会话头 cwd 做侧栏锚点，实际文件仍按 perPeer；老会话需「重置会话并迁移分组」 |
| 调试日志 | `debug` | switch | `false` | 即时 | 同时挂/摘 `globalThis.__QQBOT_V2_DEBUG__`；等价于 level=debug |
| 日志级别 | `log.level` | enum（debug/info/warn/error） | `info` | 即时 | 过滤插件自身日志；保留期由宿主 / journald 决定 |
| 时区 | `timezone` | text（IANA） | `''` = 进程本地时区 | 即时 | 用 `Intl.DateTimeFormat` 校验；`lib/reports/timezone.js` 统一换算日报日期边界、小时分布、transcript HH:MM 与 `daily.time` 调度点 |

### 4.2 对话链路（`section: system.conversation`，P0）

| 设置项 | key | 控件 | 默认 | 生效 | 校验 |
| --- | --- | --- | --- | --- | --- |
| 单条消息字符上限 | `textChunkLimit` | number | `4500` | 重启机器人 | 200–20000 |
| 群聊历史上下文条数 | `historyLimit` | number | `20` | 重启机器人 | 0–100 |
| 单轮处理超时 | `processingTimeoutMs` | number（ms） | `1800000` | 重启机器人 | 10000–7200000 |
| 同 peer 排队上限 | `maxQueue` | number | `20` | 重启机器人 | 1–200 |
| 会话闲置回收 | `sessionIdleTimeout` | number（ms） | `1800000` | 即时（每 10 分钟扫描） | 0 = 不回收；只释放内存 agent、保留 DB 会话（下次 resume）；处理中的会话不回收 |

> 实现：`BotRuntime.disposeIdleSessions()` + `createBotHost` 里 10 分钟一次的扫描器；`followup` 期间置 `record.busy`，忙的会话不会被回收；超时值每次从 `runtime.cfg` 现读，保存即热更。

### 4.3 访问控制（`section: system.access`，P0，安全重点）

| 设置项 | key | 控件 | 默认 | 生效 |
| --- | --- | --- | --- | --- |
| 私聊访问策略 | `access.c2cMode` | radio（allowlist/open/disabled） | `allowlist` | 重启机器人 |
| 私聊白名单 | `access.c2cAllow` | tags | `[]` | 重启机器人 |
| 群聊访问策略 | `access.groupMode` | radio | `allowlist` | 重启机器人 |
| 群白名单 | `access.groupAllow` | tags（群 openid，非群号） | `[]` | 重启机器人 |

**安全约束（必须一起做）**

1. 切到 `open` 必须二次确认（对话框里输入 `OPEN`），并写审计 `access.open`；页面常驻红色横幅说明"任何能私聊/在群里 @ 机器人的人都能驱动本机 agent"；
2. `allowlist` + 空名单 = 全拒，字段下方直接给"当前谁都不理"的警示（与 README 默认拒绝语义一致）；
3. 保存后若勾选自动重启，重启前弹确认："将重启 2 个运行中的机器人，期间可能漏消息"；
4. openid 输入做 trim/去重/长度限制（≤500 项、单项 ≤128 字符）；
5. P1：在页面列出"最近被拦 openid + 次数 + 时间"，点一下即加入。数据来自 `onBlock` 里的内存环形缓冲（§6.4）——不能从消息流水取，因为被拦消息在 `accessPolicy` 处就被 `ctx.stop()` 截断了；
6. 该页的所有写操作进审计，detail 里记录"字段 + 新值摘要"（openid 只记前 8 位）。

### 4.4 默认配置（复用配置档分节，P1）

"默认开关"的载体：新增一个**默认配置层** `settings(bot_id='', key='defaults')`，存的是 profile 级设置的 JSON。

- **语义：只作为新建机器人/新建配置档的种子**，不做实时继承（避免改默认值悄悄改变线上群的行为）；
- 编辑器直接复用配置档那套 5 组 tab + `SchemaForm`（只筛 `scope==='profile'` 的项）；
- 两个动作（已实现）：
  - `应用到现有配置档`（逐 bot 的默认档，先返回 diff 预览，确认后深合并）；
  - `重置为内置默认`（清空该层）。
- 待办（P2）：`从机器人 X 的当前配置复制为默认配置`。
- `createBot` 只把**模板里显式设过的叶子**写进新配置档（空模板 = `{}`，继续跟随代码默认）；
  `createProfile` 则先 `deepMerge(模板, 调用方 data)` 再归一化（调用方优先）。
- 读写接口：`GET/PUT /api/system/defaults`、`POST /api/system/defaults/reset`、
  `POST /api/system/defaults/apply { dryRun }`（默认 dryRun，返回逐配置档 changes 预览）。
- 页面：`web/src/components/DefaultsEditor.tsx`，复用配置档的 5 组 tab + `SchemaForm`；
  顶部显示"当前覆盖 N 个键"，动作有「应用到现有配置档…」「重置为内置默认」。

### 4.5 控制台与安全（`section: system.console`，host/port 可在线切换）

| 项 | 类型 | 默认 | 生效 | 说明 |
| --- | --- | --- | --- | --- |
| 控制台启用 | 只读 | `true` | 重启 dsh | 来自 `console.enabled`，不允许在控制台里关自己 |
| 监听地址/端口 | `console.host` / `console.port` | `127.0.0.1:6198` | 在线切换 | 保存时先起新实例、成功才停旧实例；失败回滚。只改 host 需同时改端口；非回环地址红色警示 |
| 登录 token | 动作 | — | 即时 | 显示 token 文件路径；`复制` 走已登录 API；`重置` 调 `auth.resetToken()`（已存在），重置后当前会话立即失效、需用新 token 重新登录 |
| 会话有效期 | `console.sessionTtlHours` | `168` | 即时（新会话） | 1–720；auth 提供 `setSessionTtlMs()`，保存后热更，已有会话按旧有效期到期 |
| 吊销全部会话 | 动作 | — | 即时 | `auth.destroyAllSessions()`（已存在），二次确认 |

### 4.6 数据与维护（`section: system.data`，P0 只读 + 清理；P1 备份）

| 项 | 类型 | 默认 | 生效 | 说明 |
| --- | --- | --- | --- | --- |
| 数据目录 | 只读 | `~/.dsh-qqbot/v2` | 重启 dsh | 显示绝对路径、可用空间、复制路径；改目录属引导项（§5.4） |
| 数据库体积 | 只读 | — | — | `buddy.db` + `-wal` 大小、各主表行数（bots/profiles/settings/memories/kb_docs/sessions/audit/messages） |
| 媒体缓存保留 | `media.ttlHours` | `168` | 重启机器人 | 0 = 永不清理；把值传进 `startMediaCleanup(..., { ttlHours })` |
| 审计日志保留 | `audit.retainDays` | `90` | 即时（每日清理任务） | 1–3650 |
| 每日自动备份 | `backup.autoDaily` | `false` | 即时（维护任务每日检查） | 开启后每天最多一份 `VACUUM INTO` 快照；没有当天的备份时启动即补 |
| 备份保留份数 | `backup.keep` | `7` | 即时 | 1–60；手动备份也按它清理旧文件 |
| 立即清理媒体 | 动作 | — | 即时 | 遍历所有 bot 的 `<cwd>/media`，返回删除数与释放字节 |
| 立即清理审计 | 动作 | — | 即时 | 按保留期删除，返回条数 |
| 备份数据库 | 动作（已实现） | — | 即时 | `VACUUM INTO <dataDir>/backups/buddy-<ts>.db`（参数绑定，不拼字符串）；页面列出最近 20 份、可复制路径；不含 bot 工作区文件 |
| VACUUM | 动作（已实现） | — | 即时 | 执行期间控制台 DB 写入可能短暂阻塞，按钮二次确认 |
| 导出配置快照 | 动作（已实现） | — | 即时 | settings(global/defaults) + bots(无 appSecret) + profiles + bindings 的 JSON，前端直接下载 |
| 迁移数据目录 | 动作（已实现） | — | 重启 dsh | 复制 DB/模板/备份/音频到新目录并校验；返回 patch，改完重启，旧目录保留 |

### 4.7 关于与诊断（`section: system.about`，只读，P0）

版本（插件/DSH/Node）、平台、启动时间与运行时长、控制台 URL、工作区、数据目录、QQ API base URL（`QQBOT_BASE_URL`，只读）、在线 bot 数、schema 项数（当前 90，本方案落地后 107）。动作：`复制诊断信息`（纯前端拼接，openid 只留前 8 位，不含 appSecret/token）。

---

## 5. 存储、优先级与来源

### 5.1 优先级：DB > YAML > 代码默认（按叶子键）

```
最终 deploy = deepMerge(cordis 配置, 全局层里"存在"的部署键)
```

- 只有**在 DB 里真实存在**的叶子才覆盖启动配置；没写过的键继续用 cordis 解析出来的值（这样"恢复为启动配置"就是删掉该叶子）；
- 不等于"读 DB 归一化后整块替换"——`normalize()` 会补默认值，必须用原始 JSON 做存在性判断（`leafPaths()` 已有，可直接复用）；
- DB 覆盖值要**逐项校验**：非法值丢弃该叶子（回落到 YAML），而不是回落代码默认值——`normalize()` 的整块默认填充会掩盖这一点，需要用单项 `coerce` 或导出一个 `normalizeStrict()`；
- 单测要覆盖：YAML 有 DB 无、DB 有 YAML 无、两边都有、两边都无、DB 类型非法回落。

### 5.2 全局 blob 里混着两类键

`settings(bot_id='', key='global')` 同时存：

- **部署键**（白名单）：`workspaceRoot, autoStart, debug, maxBots, timezone, textChunkLimit, historyLimit, processingTimeoutMs, maxQueue, sessionIdleTimeout, access.*, media.*, audit.*`
- **普通全局设置**：`voice.defaultProvider, asr.defaultProvider, asr.maxSeconds, console.sessionTtlHours`

新增 `lib/core/config/deploy.js`：`DEPLOY_KEYS` 白名单 + `pickDeployOverrides(raw)` + `resolveDeploy({ base, raw })`，纯函数、可单测。

不需要新增表或迁移：`settings` 是 KV 表，新增 key 即可；默认配置层也只是多一行 `(bot_id='', key='defaults')`。

### 5.3 来源（provenance）

`GET /api/system/settings` 每项返回 `{ key, value, source: 'console'|'startup', apply: 'hot'|'bot-restart'|'dsh-restart', default }`。

- `console`：DB 全局 blob 里存在该叶子；
- `startup`：DB 里没有，取的是 cordis 配置的值。

注意：cordis 的 `ConfigSchema` **会把默认值填满**，运行时拿到的 `cfg` 无法区分"用户真的在 YAML 里写了"和"用了默认值"。所以来源只有两档，第二档统一叫「启动配置」而不是「部署配置」；想看某个值动没动过，只能对照 `cordis.patch.yml` 原文。要展示"默认值"提示时，用 schema 的 `default` 与当前值比较即可（相等就灰色标注"同默认值"）。

### 5.4 为什么 `dataDir` 和 `console.enabled` 只能只读

DB 就在 `dataDir` 里，读设置前必须先知道 `dataDir`；`console.enabled` 决定控制台起不起来，放进可编辑表单等于给自己留一个"关掉后无法再打开"的开关。两者保持 `cordis.patch.yml` 唯一来源，页面只展示 + 提供可复制的 patch 片段。

`console.host/port` 已实现"保存后在线重启监听"：先探测新端口可绑定，再起新实例、交换、延迟停旧实例，失败回滚本次保存（见 §13.1）。`console.enabled` 仍只认启动配置。

---

## 6. 关键流程

### 6.1 启动流程（`lib/index.js`）

```
openDb(dataDir)                      // dataDir 只能来自 YAML
raw = readGlobalRow(db)              // 直接读 settings(bot_id='', key='global')
deploy = resolveDeploy({ base: cfg, raw })   // 只在 YAML 基础上覆盖 DB 里存在的部署键
workspaceRoot = resolveDir(deploy.workspaceRoot, process.cwd())
configStore = createConfigStore({ db, workspaceRoot, maxBots: deploy.maxBots })
runtime = { cfg: deploy, cfgBase: cfg, paths: {..., workspaceRoot}, ... }
```

- `runtime.cfgBase` 保存启动时 cordis 解析出的值（含 YAML 与默认值），用于"恢复为启动配置"与 provenance；
- `runtime.applySystemSettings()` 负责保存后的热更新：重建 `runtime.cfg`（浅合并即可，键都是值类型/数组）、更新 `paths.workspaceRoot`、`host.workspaceRoot`、`configStore.setRoot()`、`logger.setDebug()`；
- 不能在 normalize 之后整块写回 `runtime.cfg`，否则 YAML 里被 DB 覆盖前的键会丢；
- `discovery`（技能根扫描）与 `daily`（卡片渲染技能根）在启动时捕获了 `workspaceRoot`，热更工作区时要一并重建或提供 `setCwd`，否则新工作区下的 `.dsh/skills`、`.agents/skills` 要等重启才可见；
- 启动时若 DB 覆盖值不可用（目录不在、建不出来、不可写、时区非法），**记 warn 并回落到 cordis 值**，不阻塞插件加载——否则一次误配会让整个插件起不来。

### 6.2 保存流程

```
PUT /api/system/settings
  → 白名单校验（只接受系统级 key）
  → normalize({ scopes: ['global'] }) + 路径/时区/范围校验
  → 写全局 blob（只写本次 patch 的叶子）
  → applySystemSettings()
  → 若含"重启机器人"项且勾选：复用现有 restart-bot 动作（instance.dispose() → start()）逐台重启，失败只记该台
  → 返回 { values, sources, warnings, applied, restarted, failed }
```

失败语义：校验失败 400 且**不落库**；热更新成功但机器人重启失败，返回 200 + `failed[]`，页面提示"设置已保存，机器人 X 重启失败：原因"。

通用 `PUT /api/settings` 会拒绝系统级 key（`use_system_settings`）——凡是系统项都必须经过这里的校验、`open` 二次确认与热更，避免绕过。

### 6.3 工作区：校验与三种迁移模式

**校验（保存时同步做，不通过就 400）**

1. 展开 `~`，相对路径按 `process.cwd()` 解析（与现有 `resolveDir` 一致）；
2. 不存在则 `mkdir -p`（失败即 400），再做一次 `fs.access(W_OK)`；
3. 拒绝：是文件、是文件系统根 `/`；与 `dataDir` 重叠只**警告**（测试/小部署常把两者指向同一目录），不阻断；
4. 警告（不阻断）：位于 dsh 启动目录 `process.cwd()` 之外 → 沙箱写入会被拒（与 BotsPage 的提示一致）。

**改动后的行为（P0）**：只影响新建机器人；现有 bot 的 `bots.cwd` 是绝对路径，保持不变。页面明确写这句，并给出"现有机器人工作目录"表（路径 / 是否在新根下 / 目录是否存在 / 体积）。

**迁移向导（已实现）**：`POST /api/actions/migrate-workspace { from, to, mode, botIds?, dryRun? }`，默认 dryRun 返回逐 bot 计划；页面弹窗填旧根、选 `move`/`repoint`、预览后再确认执行。执行时停 bot → 移动/改指向 → 改 `bots.cwd` 与 `sessions.cwd` → 重启原来在运行的；单台失败会把已移动目录移回。

| 模式 | 行为 | 适用 |
| --- | --- | --- |
| `repoint` | 只改 DB（`bots.cwd`、`sessions.cwd`），文件不动 | 文件已经在目标位置/想手动搬 |
| `move` | 停 bot → `fs.rename`（EXDEV 回退复制+校验+删除）→ 改 DB → 重启 | 最常见 |
| `hybrid` | 逐 bot 选择 | 部分 bot 有自定义 cwd |

安全：默认只处理 `cwd` 位于 `<旧根>/bots/` 下的 bot；目标冲突（已存在非空目录）先列冲突不执行；执行前备份 DB；任一步失败回滚 DB 改动并把已移动的目录移回。

### 6.4 访问控制

- 生效依赖 transport 重建（§1.3），所以保存路径里"是否重启"必须显式；
- 页面顶部固定展示"当前放行：私聊 N 人 / 群 M 个"，以及 `open` 的红色警示；
- "最近被拦 openid"（已实现）：`lib/qq/access-log.js` 内存环形缓冲（上限 50 条，按 openid+bot+kind 聚合次数），`middleware.js` 的 `onBlock` 写入；`/api/system` 的 `accessDenied` 暴露，保存时从列表移除；重启清空、不落库。
- "一键加白"（已实现）：`POST /api/actions/access-allow { botId, kind, openid }` 写全局层、`applySystemSettings()`，若该 bot 在运行则自动重启让 `accessPolicy` 生效；写审计 `access.allow`。

### 6.5 默认配置（种子层）

- 读写：`GET/PUT /api/system/defaults`，内部 `normalize({scopes:['profile']})`；
- 建档播种：`configStore.createBot()` 与 `createProfile()` 读 defaults 行并深合并进 `profiles.data`；
- 应用给现有档：`POST /api/actions/apply-defaults`，body `{ targets: [{botId, profileId}], mode: 'merge', dryRun }`，`dryRun` 返回 `[{profileId, changes:[{key, from, to}]}]`；
- 不改变 `getEffectiveSettings()` 的分层顺序（避免隐式回溯）。

### 6.6 维护任务

新增一个 `startMaintenanceScheduler({ db, config, paths, logger })`（放 `lib/core/maintenance.js`），启动即跑一次，之后每小时检查：

- 审计清理：`DELETE FROM audit WHERE at < now - retainDays`（每天最多一次）；
- 媒体清理：沿用 `startMediaCleanup`（每 bot transport 已有，P0 只补 `ttlHours` 传参）；"立即清理"动作直接对每个 bot 的 `<cwd>/media` 调 `cleanupExpiredMedia`，不依赖 bot 是否在运行；
- DB 体积统计（只读）；
- P1：每日备份 + 保留 N 份。

生命周期挂在现有 `ctx.effect` 清理里（与 `stopDailyScheduler`/`stopKbHygiene` 同款）。

### 6.7 控制台 token 与会话

`lib/console/auth.js` 已有 `resetToken()` / `destroyAllSessions()`，只缺 API 与 UI；新增：

- `POST /api/actions/console-rotate-token` → `{ token }`（**只在响应里出现一次**，页面提示"已写入 token 文件，当前会话已失效"）；
- `POST /api/actions/console-revoke-sessions`；
- `GET /api/system` 返回 `tokenFile` 路径与"文件是否存在"，不返回明文；`复制 token` 单独端点（已登录才可），审计记一条 `console.token.read`。

---

## 7. 接口设计

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/system` | 整机信息：版本、路径、DB 体积/表行数、bot 工作目录表、控制台地址、访问摘要、维护状态 |
| GET | `/api/system/fs/dirs?path=` | 只读目录浏览（根限定：用户主目录 / dsh 启动目录 / 当前工作区 / dataDir），供工作区选择器复用；不返回文件内容 |
| GET | `/api/system/settings` | 系统级设置项 + 值 + 来源 + 生效方式 |
| PUT | `/api/system/settings` | 保存（白名单 + 校验 + 热更 + 可选重启），返回 `{values, sources, warnings, restarted, failed}` |
| POST | `/api/system/settings/reset` | 单字段恢复为启动配置（删掉全局层叶子，可带 `restartBots`） |
| GET/PUT | `/api/system/defaults` | 默认配置层读写（已实现） |
| POST | `/api/system/defaults/reset` | 清空默认配置（已实现） |
| POST | `/api/system/defaults/apply` | 应用到现有配置档，默认 dryRun（已实现） |
| POST | `/api/system/defaults/from-profile` | 从机器人当前默认档复制为模板（已实现） |
| GET | `/api/system/backups` | 列出最近备份（已实现） |
| POST | `/api/system/backup` | `VACUUM INTO` 备份（已实现） |
| POST | `/api/system/vacuum` | VACUUM（已实现） |
| POST | `/api/system/export` | 导出配置快照（脱敏，已实现） |
| POST | `/api/system/import` | 导入配置快照（只导入 settings，已实现） |
| POST | `/api/system/migrate-data-dir` | 引导式 dataDir 迁移（dryRun/执行，已实现） |
| POST | `/api/actions/system-clean-media` | 立即清理媒体 |
| POST | `/api/actions/system-clean-audit` | 立即清理审计 |
| POST | `/api/actions/access-allow` | 被拦 openid 一键加白（已实现） |
| POST | `/api/actions/console-rotate-token` | 重置 token |
| POST | `/api/actions/console-revoke-sessions` | 吊销全部会话 |
| POST | `/api/actions/migrate-workspace` | 工作区迁移 dryRun/执行（已实现） |

所有写操作走现有 CSRF + 审计；`/api/system` 与 `/api/system/settings` 需要登录。

---

## 8. 代码改动清单

**后端**

| 文件 | 改动 |
| --- | --- |
| `lib/core/config/schema.js` | 新增 1 个 GROUPS（`system`）+ 6 个 SECTIONS + 14 个 `scope:'global'` 项（P0）；`schemaPayload()` 增加 `apply` 元数据（`apply:'hot'｜'bot-restart'｜'dsh-restart'`）；导出 `coerceSetting()` 供部署层逐项校验 |
| `lib/core/config/deploy.js`（新） | `DEPLOY_KEYS`、`readDeployOverrides(raw)`、`resolveDeploy()`、`validateWorkspaceRoot()`、`validateTimezone()` |
| `lib/core/config/store.js` | `setRoot()`、`readDefaults()/patchDefaults()/clearDefaults()`、`createBot` 校验 `maxBots`、`createBot/createProfile` 用 defaults 播种、`getGlobalRaw()/patchGlobal()` |
| `lib/index.js` | 启动顺序（DB → deploy → configStore）；`runtime.cfgBase`；`runtime.applySystemSettings()`；维护定时器；`actions` 增加系统动作；`consoleDeps.system = {...}` |
| `lib/qq/gateway.js` | `startMediaCleanup(..., { ttlHours: config.media?.ttlHours })`；可选：`bootstrap` 后把 `config` 暴露给 host 以便诊断 |
| `lib/console/api/system.js`（新） | `GET /api/system`、`GET/PUT /api/system/settings`、defaults 端点 |
| `lib/console/api/index.js` | 注册 system 路由 |
| `lib/console/auth.js` | `setSessionTtlMs()`；`destroyAllSessions()` 已有，直接暴露 |
| `lib/logger.js` | debug 开关改成共享状态（`child()` 共享同一 state），否则 `debug` 热切换只影响根 logger，子 logger 还是旧值 |
| `lib/core/maintenance.js`（新） | 审计清理 / 体积统计调度 |
| `lib/qq/access-log.js`（新） | 被拦 openid 内存环形缓冲（聚合、移除、清空） |
| `lib/host/agent.js` | P1：会话闲置回收；工作区变更后 `host.workspaceRoot` 与 `discovery` 的 cwd 同步 |

**前端**

| 文件 | 改动 |
| --- | --- |
| `web/src/pages/SystemPage.tsx`（新） | 7 个 tab、状态条、保存条、危险操作确认 |
| `web/src/router.ts` / `App.tsx` | 新增 `/system` 路由与导航项 |
| `web/src/api/client.ts` / `types.ts` | `systemInfo()`、`systemSettings()`、`saveSystemSettings()`、`systemDefaults()` 等 |
| `web/src/components/SchemaForm.tsx` | 支持 `apply`/`source` 两个只读徽标（不传则保持现状，配置档页零影响） |
| `web/src/lib/sections.ts`（可选新） | 从 ProfilesPage 抽出"按 scope 分组分节"的逻辑，系统页默认配置复用 |
| `web/src/components/DefaultsEditor.tsx`（新） | 默认配置编辑器：5 组 tab、保存、应用到现有档（diff 预览）、重置 |

**文档/构建**

- `docs/USER-GUIDE.md` §2.4（监听地址改为"优先控制台，引导项除外"）、§2.5（页面一览加一行）；
- `README.md` 功能表与部署配置小节加"可在控制台改"的说明，并修正"被拦消息可在消息流水查看"的错误描述（§1.2）；
- `CHANGELOG.md` 记录新页面与三个修复；
- `npm --prefix web run build` 重建 `web/dist`（控制台静态托管依赖它）。

---

## 9. 分阶段与验收

### P0（约 3–3.5 人日）：能改，且改得安全

范围（已实现）：§4.1（不含时区）/ §4.2（不含会话回收）/ §4.3 / §4.5（只读 + token 重置/吊销）/ §4.6（只读 + 两个清理）/ §4.7；6 个 tab；`deploy.js`；三个死配置里修 `maxBots` 与 `media.ttlHours`。时区、会话回收、控制台会话有效期留到 P1。

验收：

1. 控制台把工作区改成 `/tmp/ws2`，新建 bot 的 `cwd=/tmp/ws2/bots/<id>`；重启 dsh 后保持；老 bot cwd 不变。
2. 白名单加一个私聊 openid，保存并重启该 bot，该用户 5 秒内可触发；切 `open` 需输入 `OPEN` 且审计有记录。
3. 媒体 TTL 改 24h，重启 bot 后日志出现 `ttl=24h`；"立即清理"返回删除数。
4. 非法路径 / 超范围数字 / 非法 openid 全部 400 且不落库。
5. 来源徽标正确：控制台没写过的项显示"启动配置"，写过并保存的显示"控制台"。
6. `npm test` 全绿，`web/dist` 已重建。

### P1（已实现）：默认值、迁移、可运维

- 默认配置层 + 默认配置 tab + 播种 + 应用到现有档（带 diff）；✅
- 工作区迁移向导（dryRun/repoint/move + 回滚）；✅
- 被拦 openid 列表 + 一键加白；✅
- `console.sessionTtlHours` 热更、吊销会话、备份/VACUUM/导出快照；✅
- 单字段「恢复为启动配置」、`sessionIdleTimeout` 接线、时区贯穿日报/清理 → **移到 P2**。

验收（已跑）：默认档改成 `mention` 后新建 bot 默认档为 mention；迁移 dryRun 与执行结果一致、move 后文件随目录走、repoint 只改 DB；被拦列表点一下加白后写库并重启该 bot；备份文件生成在 `<dataDir>/backups/`，VACUUM 与导出快照可用。

### P2（已实现）

- 单字段「恢复为启动配置」（`POST /api/system/settings/reset`，页面每项一个「恢复」按钮）；
- 从现有机器人复制配置为默认（`POST /api/system/defaults/from-profile`，只取偏离内置默认的键）；
- 配置快照导入（`POST /api/system/import`，只导入 settings，不碰 bots/profiles）；
- 自动每日备份 + 保留份数（`backup.autoDaily` / `backup.keep`）；
- `sessionIdleTimeout` 会话闲置回收（10 分钟扫描、忙会话跳过、DB 会话保留）；
- 控制台 host/port 在线切换（探测 + 双实例 + 失败回滚）；
- `dataDir` 迁移向导（复制 + 校验 + patch + 重启）；
- 日志级别（`log.level`）；
- `workspace.perPeer` 每会话独立工作区（hash 目录、重启迁移、旧目录保留作备份）。

后续可考虑：per-peer 目录的保留期清理、日志保留策略联动、配置导入覆盖 bots/profiles。

---

## 10. 测试计划

| 层级 | 文件 | 覆盖 |
| --- | --- | --- |
| 纯函数 | `test/deploy-merge.test.js`（新） | 优先级矩阵、存在性判断、非法类型回落、`~`/相对路径解析、时区校验 |
| store | `test/system-settings-store.test.js`（新） | 全局 blob 读写、来源标记、`maxBots` 校验、defaults 播种与 apply diff |
| 控制台 API | `test/console-system-api.test.js`（新） | 登录/CSRF、GET/PUT、400 语义、token 重置后旧会话 401、清理动作 |
| 集成 | `test/integration-console.test.js`（扩展） | apply → 改工作区 → 建 bot → 断言 cwd；改 access 后校验归一生效 |
| 迁移 | `test/workspace-migration.test.js`（新） | repoint/move、dryRun 不动文件、DB 与 sessions.cwd 更新 |
| 默认配置 | `test/system-defaults.test.js`（新） | 播种新 bot/新配置档、dryRun 应用、重置 |
| 访问记录 | `test/access-log.test.js`（新） | 聚合次数、limit、drop/clear |
| 备份 | `test/maintenance-backup.test.js`（新） | VACUUM INTO、keep 清理、autoDaily 启动补备份 |
| 会话回收 | `test/host-idle.test.js`（新） | 超时回收、忙会话跳过、0=不回收 |
| 时区 | `test/timezone.test.js`（新） | Asia/Shanghai 边界、UTC、DST 23 小时日、非法时区 |
| 日志级别 | `test/logger.test.js`（新） | 级别过滤、child 继承、debug 覆盖、非法级别忽略 |
| dataDir 迁移 | `test/data-dir-migration.test.js`（新） | dryRun、DB/模板/token 复制、integrity 校验、非空/内部目标拒绝 |
| 控制台切换 | `test/console-restart.test.js`（新） | 新端口、旧 cookie 可用、非法端口、只改 host 拒绝与回滚 |
| per-peer | `test/host-per-peer.test.js`（新） | hash 路径、关闭回退、persist 写真实 cwd、workingDirectory.set |
| DSH 分组 | `test/host-workspace-grouping.test.js`（新） | bot/peer/all 锚点、与 perPeer 解耦、create+attach |
| 回归 | `test/config.test.js`、`test/console-api.test.js` | 现有 90 项设置与分层行为不回归 |

注意：现有集成测试通过 `getRuntime()` 拿 runtime，且 `apply()` 必须返回 `undefined`（cordis effect 契约），新增启动逻辑不要破坏这条。

---

## 11. 风险与回滚

| 风险 | 缓解 |
| --- | --- |
| 改工作区导致老 bot 工具写文件被沙箱拒 | 默认只影响新建；迁移前 dryRun 标注"目标在新根下"；页面红字提示 danger-full-access |
| 访问控制改错把人全关在外面 | 保存前显示"当前放行人数"；空名单红色警示；切 open 需输入确认；审计可追溯 |
| 控制台 token 重置后自己掉线 | 响应里一次性返回新 token + 复制按钮 + "已写入 <path>"；不自动关闭页面 |
| DB 覆盖 YAML 造成"YAML 改了没反应" | 界面显式标注来源 + "恢复为启动配置"；文档写明优先级 |
| 迁移中途失败留下半套目录 | 执行前备份 DB；逐 bot 事务式处理（先移动→再改 DB→失败移回）；任一台失败不继续 |
| VACUUM/备份阻塞控制台 | 备份用 `VACUUM INTO`（一致性快照）；按钮二次确认并提示耗时；失败只记日志 |

回滚：所有设置都可通过"恢复为启动配置"清掉 DB 叶子；迁移有 `repoint` 反操作（不依赖文件移动）。

---

## 12. 决策记录（2026-11-22 已拍板）

1. **访问控制：允许在控制台改，含 `open`。** 落点：§4.3 全量实现；`open` 需输入 `OPEN` 二次确认，写审计，页面常驻红色横幅。
2. **工作区：保存只影响新建机器人**；改完在页面直接展示"现有机器人工作目录"表 + 迁移帮助，物理迁移做成显式向导（P1）。这同时满足原诉求"改完告诉我怎么迁移"。
3. **默认开关：只播种新机器人/新配置档，不回溯已有机器人。** 落点：§4.4 的 defaults 层只被 `createBot`/`createProfile` 读取，不参与 `getEffectiveSettings()`。
4. **语音/ASR 全局项：留在「模型」页，系统页只给跳转链接**，避免同一值两处可改。



---

## 13. 剩余基础设施项的实现方案

> 上一轮结尾列了 4 项（控制台 host/port、dataDir、日志级别、per-peer 工作区）。如果只做三项，建议按本节顺序取前三项；per-peer 是产品能力，不是基础设施，可单独立项。

### 13.1 控制台 host/port 在线重启（已实现）

现状：`createConsoleServer()` 启动时绑定 host/port；`stop()` 之后同一实例不能重启（`stopping` 保护），必须新建实例。`console.host`/`console.port` 目前只来自 `cordis.patch.yml`。

**实现**：`console.host`/`console.port` 系统项 + `DEPLOY_KEYS`；启动时优先用合并后的 `runtime.cfg.console`，失败回退 YAML；保存时先探测端口 → 写库 → `runtime.restartConsole()` 起新实例 → 成功后交换并延迟停旧实例；失败回滚本次保存。只改 host 不改端口会拒绝（旧实例占着同一端口）。

方案（双实例热切，失败不动旧实例）：

1. 把 `console.host` / `console.port` 加成两个 `scope:'global'` 系统项（`apply: 'console-restart'`），并加进 `DEPLOY_KEYS` 的精确键；`console.enabled` 仍只认 YAML（不给自己留"关掉打不开"的开关）。
2. 启动时控制台改用合并后的 `runtime.cfg.console`；若用 DB 值启动失败，回退 `cfgBase.console`，再失败才禁用控制台（避免一次误配把控制台锁死）。
3. 保存流程（`PUT /api/system/settings` 里特判）：
   - 先用 `net.createServer().listen(host, port)` 做一次端口探测，占用则 400；
   - 正常写 DB + `applySystemSettings()`；
   - 调 `runtime.restartConsole({ host, port })`：`createConsoleServer({ deps: consoleDeps, host, port })` → `await next.start()`；
   - 成功后 `runtime.console = next`、`runtime.consoleAuth = consoleDeps.auth`（同一 auth 实例、同一 token 文件、会话在 DB，cookie 按主机不按端口，端口变化不用重登）；
   - 用 `setTimeout(..., 100)` 停旧实例，避免把当前响应掐掉；返回 `{ consoleUrl, consoleRestarted: true }`。
   - 新实例启动失败：旧实例保持运行，DB 值回滚到保存前，返回 400/500。
4. 前端：host/port 变成可编辑项；保存时提示"控制台将切换到新地址"，成功后给一个 `http://...` 链接（当前页在旧端口，旧实例停掉后需要点链接）。
5. 风险：SSE 会断（前端自动重连到新地址）；`0.0.0.0` 在链接里显示为 127.0.0.1；非回环监听要红字警告。工作量约 1–1.5 人日。

### 13.2 dataDir 迁移（已实现：引导式复制 + 校验 + patch）

现状：`dataDir` 在 `apply()` 最开头决定 DB 位置，DB/configStore/auth/TTS/日报模板等全部捕获它；运行期换目录等于重装整个插件，不做在线切换。

方案（复制 + 校验 + 给 patch + 重启，旧目录保留可回滚）：

**实现**：`POST /api/system/migrate-data-dir { target, dryRun }`；页面在「数据与维护 → 迁移数据目录…」。校验目标为空/可写/不在旧目录内 → `VACUUM INTO` 到 `<target>/buddy.db` → 复制目录与 token → 只读打开目标库 `PRAGMA integrity_check` + 行数对比 → 写 `MIGRATION-README.txt` → 返回 patch 片段。旧目录不动。

1. 数据目录内容清单（都要搬）：`buddy.db`（+ WAL）、`console-token.txt`、`backups/`、`templates/`、`reports/`、`tts-media/`。
2. 向导步骤：
   - 校验目标：绝对路径、可写、不能位于旧 `dataDir` 内、不能已有非空 `buddy.db`（除非勾选覆盖）；
   - 停机器人（可选）→ `VACUUM INTO <new>/buddy.db`（一致性快照，不直接拷 WAL）；
   - 递归复制其余目录（`fs.cpSync`），token 文件 0600；
   - 校验：只读打开新 DB 跑 `PRAGMA integrity_check`，对比 `bots/settings/profiles` 行数与旧库；
   - 写 `<new>/MIGRATION-README.txt`（来源、时间、回滚方法）；
   - 返回可复制的 patch 片段：`config.dataDir: <new>` + "改完重启 dsh"。
3. 不做在线 swap 的理由要在 UI 写明；旧目录一个字节不动，回滚只需把 patch 改回去。
4. 可选：启动时若发现 `<dataDir>/MIGRATION-README.txt`，日志提示"当前数据目录来自迁移"。
5. 风险：大库复制耗时（显示进度/体积）；WAL 用 `VACUUM INTO` 规避；跨盘用复制而非 rename。工作量约 1 人日。

### 13.3 日志级别（已实现）

**实现**：`lib/logger.js` 的共享 state 增加 `level`，`emit` 按 debug < info < warn < error 过滤；`setLevel()/getLevel()` 热更且 child 跟随；`debug` 开关保留并等价于 level=debug；新增 `log.level` 系统项（默认 info，apply hot）与 `DEPLOY_KEYS`。

现状：`lib/logger.js` 只有 `debug` 布尔；没有级别概念；日志落宿主 logger（stdout/journald），插件控制不了保留期。

方案：

1. `createLogger` 的共享 state 增加 `level`（默认 `info`），`emit` 前按 `debug < info < warn < error` 过滤；`debug=true` 仍等价于 level=debug（兼容现有开关）。
2. 新增 `logger.setLevel(level)` / `logger.getLevel()`，child 共用 state（现有 `setDebug` 已这么做）。
3. 新增系统项 `log.level`（enum：debug/info/warn/error，默认 info，`section: system.runtime`，`apply: hot`），加进 `DEPLOY_KEYS`；启动时在 deploy 解析后设置，保存后 `applySystemSettings` 热更。
4. UI 自动由 schema 渲染成 radio/select；帮助文案写明"保留期由宿主/journald 决定，插件只控制级别"。
5. 风险：宿主 logger 自己可能也有级别，双层过滤只会更严不会更松；`error` 级别下 `warn` 也会被静默，保存前提示。工作量约 0.5 人日。

### 13.4 per-peer 独立工作区（已实现）

现状：一个 bot 一个 `cwd`，所有群/私聊共用一个 agent 工作目录；`sessions` 表已有 `cwd` 列但一直写的是 bot cwd。

方案（按 peer 分子目录，默认关）：

**实现**：`workspace.perPeer` 系统项 + `DEPLOY_KEYS`；`BotRuntime.resolveSessionCwd(peer, settings)` 按 `<bot cwd>/peers/<type>-<sha1(peer) 前 12 位>` 计算；`createSession` 建目录、写 `meta.cwd`、`applyWorkingDirectory(agent, cwd)`、`record.cwd`；`persistSession`/`reset` 写真实 cwd。开启后重启机器人，resume 时由 `workingDirectory.set` 迁移；旧目录保留作备份。

1. 新增系统项 `workspace.perPeer`（boolean，默认 false，`section: system.runtime`，`apply: bot-restart`），加进 `DEPLOY_KEYS`。
2. `BotRuntime.resolveSessionCwd(peer)`：开启时返回 `<bot cwd>/peers/<label>-<hash>`（label = group/c2c，hash = peer 的 sha1 前 12 位），关闭时返回 `bot cwd`；目录 `mkdir -p`。
3. `createSession(peer)` 用该 cwd：
   - agent 创建/恢复的 `meta.cwd` 用它；
   - `applyWorkingDirectory(agent, cwd)` 改成可传目标目录；
   - `record.cwd` 一起存，`persistSession()` 写 `record.cwd` 而不是 `this.cwd`。
4. 影响面：工具的相对路径写入落在各自 peer 目录；`persona.md`、`media/`、`stickers/` 等 bot 级资源仍在 bot 根（插件按 bot cwd 读写，不受影响）；技能根仍按 bot 扫描。
5. 已有会话不迁移：新会话按新模式，旧会话保持原 cwd；需要彻底切换就重启 bot（或逐 peer reset）。
6. 风险：用户会问"为什么文件不在 bot 根了"（帮助文案要写清）；peer 目录会累积，建议配一个清理开关或手动清理；路径长度/备份体积增加。工作量约 1–1.5 人日。

### 13.5 建议顺序

| 顺序 | 项 | 工作量 | 风险 | 依赖 |
| --- | --- | --- | --- | --- |
| 1 | 日志级别 | 0.5 人日 | 低 | 无 |
| 2 | dataDir 迁移向导 | 1 人日 | 低 | 备份/校验工具（已有） |
| 3 | 控制台 host/port 在线重启 | 1–1.5 人日 | 中高 | 需要新 `restartConsole` 生命周期 |
| 4 | per-peer 工作区 | 1–1.5 人日 | 中（行为变化） | 需要新的 cwd 解析与 session 迁移语义 |

> 1–4 均已实现并各自提交（见 CHANGELOG）。

---

## 14. DSH Web 会话分组（web.grouping）

### 14.1 问题

DSH Web 侧栏按 **Workspace 记录 + 显式 sessionIds 成员** 分组；`attachSession` 要求会话头里的 **原始 cwd 与 Workspace.path 精确相等**。会话头 cwd 建后不可改（`working-directory/change` 只改 effective cwd）。插件此前从不创建/attach Workspace，所以 QQ 会话都在「未分组」。

### 14.2 方案：会话头锚点与 workingDirectory 拆分

- `projectCwd`（写进 `agents.create({ meta.cwd })`）只用于 DSH 侧栏分组；
- `effectiveCwd`（`workingDirectory.set`）仍是工具读写目录，由 `workspace.perPeer` 决定；
- 新会话创建成功后：`workspaceRegistry.create(projectCwd, title)` + `workspace.attachSession(sessionId)`；
- 只对 **fresh session** 执行；resume 的老会话会话头不可改，保持原分组/未分组。

| `web.grouping` | projectCwd（分组锚点） | 侧栏标题 |
| --- | --- | --- |
| `off` | 不登记 | 未分组 |
| `bot` | `<bot cwd>` | QQ · bot 名 |
| `peer` | `<bot cwd>/peers/<type>-<hash>` | QQ · bot 名 · type-hash6 |
| `all` | `<workspaceRoot>/qqbot-sessions` | QQ · 全部会话 |

`workspace.perPeer` 与 `web.grouping` 相互独立：例如 `grouping=bot` + `perPeer=true` 时，侧栏按 bot 分组，但每个群的文件仍在各自 peers 目录。

### 14.3 老会话

- 老会话的会话头 cwd 不可改，不会自动迁移；
- **非破坏性同步** `sync-workspaces`：按 `sessionPersistence.list()` 读每个会话的 header cwd，等于当前锚点的直接 `attachSession`；bot 模式下老会话（cwd=bot 根）可全部进组，无需重置；
- 可选动作 `reset-sessions-grouping`：逐 peer 调 `reset()`（epoch+1），新会话按当前分组创建；旧日志保留，但对话上下文重置。只用于 peer/all 模式下 header 不匹配的老会话；
- 页面在 `web.grouping != off` 时显示「同步现有会话到分组」与「重置会话（可选）」，重置二次确认。

### 14.4 注意事项

- **只对 3081 同进程 Web 即时生效**；3080 是另一个进程，有 Workspace 缓存，需要重启主 Web 才会重新加载（本方案不处理 3080）。
- DSH 文件沙箱通常以会话头 cwd 为项目根：`grouping=bot/all` 会扩大沙箱根（可访问同 bot/共享锚点下的其它会话文件）；要求严格文件隔离时用 `grouping=peer`。
- 关闭分组不会删除已创建的 Workspace/成员关系；老 Workspace 保留。

### 14.5 实现落点

- `lib/core/config/schema.js`：`web.grouping`（enum，默认 off）；
- `lib/host/agent.js`：`peerDirOf` / `resolveProjectCwd` / `workspaceTitle` / `syncDshWorkspace`；`createSession` 拆分 projectCwd/effectiveCwd，fresh 会话 attach；
- `lib/index.js`：`reset-sessions-grouping` 动作；
- `web/src/pages/SystemPage.tsx`：分组提示与重置按钮；
- 测试：`test/host-workspace-grouping.test.js`。
