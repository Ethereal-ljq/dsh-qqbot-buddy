# dsh-qqbot-buddy v2 用户手册

> 适用于 v2 分支的 Buddy `1.1.0-alpha.1` 预览版，已发布至 npm `next`。旧包功能有差异。见[支持矩阵](SUPPORT.md)和 [DESIGN-v2.md](DESIGN-v2.md)，
> QQ 传输层见 [TRANSPORT-CONTRACT.md](TRANSPORT-CONTRACT.md)，开发细节见仓库 [README](../README.md)。

v2 是 DeepSeek Harness（dsh）的 QQ 机器人插件：把 dsh 的模型与工具接到 QQ，并自带一个独立的
Web 管理控制台。你不需要额外部署数据库、消息队列或前端服务——控制台随插件进程启动，数据存在本机 SQLite。

**它和 v1 的主要区别**

- **独立控制台**：默认 `http://127.0.0.1:6198`，自带 token 登录，不再挤在 dsh 设置页里。
- **配置档 + 作用域绑定**：Bot → Profile → Binding 三层。切配置档只换策略（人设/模型/回复/工具），
  **记忆、知识库、群友库、表情包、人格卡按 bot 共享**，切档不丢、不串。
- **每个 bot 独立工作目录**：`<workspace>/bots/<botId>`，备份/迁移 = 拷一个目录。
- **SQLite + FTS5 记忆/知识库**：中文 3 字以上走 trigram 全文检索、不足 3 字自动回退 LIKE。

## 0. 安装前检查

要求：

- **Node.js >= 24**（插件使用内置 `node:sqlite`，Node 24 起无需实验参数）；
- 已安装 **DeepSeek Harness**，终端能执行 `dsh --version`；
- 不需要编译工具链，不需要单独安装或构建控制台前端（产物随包携带）。

检查命令：

    node --version    # 应输出 v24.x 或更高
    dsh --version

> [查看界面截图](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/SCREENSHOTS.md)。图片仅在仓库中提供。

## 1. 安装、升级与卸载

### 1.1 安装（npm 推荐 / GitHub 备选）

**方式 A：npm（推荐）**

    dsh plugin --profile web add dsh-qqbot-buddy@next
    # 或指定 profile
    dsh plugin --profile qqbot add dsh-qqbot-buddy@next
    # 或使用安装器（自动初始化/校验 profile、登记 bundle、自检）
    npx -y --package=dsh-qqbot-buddy@next dsh-qqbot-buddy-install --profile qqbot --spec dsh-qqbot-buddy@next

`@next` 跟随已发布的预览通道。需要固定版本时请写完整版本号，勿用浮动标签回退。

**方式 B：从 GitHub 安装（无需 npm 账号）**

    npx -y github:Ethereal-ljq/dsh-qqbot-buddy

仓库默认分支即 `v2`，写全 `github:Ethereal-ljq/dsh-qqbot-buddy#v2` 效果相同。

安装器会：把插件装进 dsh profile（默认 `web`）→ 登记到 `dsh.profile.bundles` →
用 `dsh --profile web --dump-config` 自检插件已进入插件树。安装过程**不构建前端、不联网拉前端依赖**。

常用参数：

    npx -y github:Ethereal-ljq/dsh-qqbot-buddy --profile tui   # 装到 tui profile
    npx -y github:Ethereal-ljq/dsh-qqbot-buddy --dry-run       # 只打印将执行的操作
    npx -y github:Ethereal-ljq/dsh-qqbot-buddy --skip-check    # 跳过 dump-config 自检

可用环境变量：`DSH_HOME`（默认 `~/.dsh`）、`DSH_BIN`、`DSH_PROFILE`、`QQBOT_SPEC`。

### 1.2 本地开发安装（改源码时用）

在仓库根目录：

    node scripts/install.mjs --local            # 复制本仓库到 profile 的 node_modules 并登记
    node scripts/install.mjs --local --dry-run  # 先看会做什么
    npm run install:local                       # 等价命令

`--local` 会跳过 `node_modules`、`.git`、`.work` 和顶层 `test`，不会经过 pnpm。
前端源码改动后需要 `npm run build:web` 重建 `web/dist` 再本地安装。

> 全新 DSH_HOME 无需手工初始化：安装器检测到 profile 不存在时，会用 `npm pack` 打出的
> 插件包执行 `dsh plugin --profile <name> add <tgz>` 完成 profile 初始化并装齐运行期依赖，
> 再把插件目录覆盖为纯文件副本（不依赖仓库 `node_modules`）。远程安装则由 `dsh plugin add`
> 自动创建 profile。若你看到「初始化 profile（dsh plugin add）」说明走了这条路径。

### 1.3 安装后首次启动

安装完成后**重启 dsh**（例如重新执行 `dsh web`），控制台随插件自动启动。
登录方式见下一节。

### 1.4 升级

1. 先备份（见 §8.2）；
2. 重新执行安装命令（同 §1.1，安装器幂等）；
3. 重启 dsh。启动时数据库会自动执行增量迁移（开发版目标为 v21），**不要手动改数据库**。

首次启动后检查机器人、配置档、会话、知识库和日报计划。若需回退，按 §8.4 恢复对应备份。

### 1.5 卸载（可选）

    dsh plugin --profile web remove dsh-qqbot-buddy

`dsh plugin remove` 会顺带把 `dsh-qqbot-buddy` 从 profile 的 `dsh.profile.bundles` 里摘掉，重启 dsh 即不再加载。
运行数据（`~/.dsh-qqbot/v2`）与 bot 工作区不会自动删除，确认无用后可手动清理。

## 2. 首次启动与控制台登录

### 2.1 启动

    dsh web        # 或你日常使用的 profile，例如 dsh --profile tui

控制台只在插件进程内启动，默认监听 `127.0.0.1:6198`。启动日志里应出现：

    [qqbot-buddy] [console] 控制台已启动 http://127.0.0.1:6198

日志位置见 §9.1。控制台没起来也不影响机器人主流程，但无法管理。

### 2.2 找到 token 并登录

首次启动会生成 128bit 登录 token：

- 明文文件：`<dataDir>/console-token.txt`，默认 `~/.dsh-qqbot/v2/console-token.txt`；
- 数据库只存 scrypt 哈希，不存明文；
- 浏览器打开 `http://127.0.0.1:6198`，粘贴 token 登录。

登录后换 HttpOnly + SameSite=Strict 会话 cookie，有效期 7 天；写操作会自动带 `X-QQBot-CSRF: 1`。
登录失败 5 次/5 分钟/IP 会被临时锁定，等 5 分钟或重启 dsh 即可（计数在内存里）。

### 2.3 重置 token

任选一种：

1. **删除 token 文件后重启 dsh**：停止 dsh → 删除 `<dataDir>/console-token.txt` → 重启。
   插件会生成新 token、写回文件，并注销所有已有控制台会话（其他浏览器需要重新登录）。
2. **固定 token**：在 profile patch 里设置 `console.token`（见 §2.4），重启后以配置为准。
   修改固定 token 同样会使旧会话失效。

> 安全提示：token 等价于控制台管理员密码。不要截图外发、不要提交到 git；控制台默认只监听本机。

### 2.4 修改监听地址/端口（含 WSL 端口冲突）

> 新版起，**工作区、访问白名单、消息上限、媒体/审计清理、调试日志、人数上限**都能在控制台「系统 → 系统设置」里改（保存后按页面标注即时生效或重启机器人生效）。只有下面这几个"启动前就必须知道"的项仍要改部署配置：`dataDir`、`console.enabled`、`console.host`、`console.port`、`console.token`（token 也可以在系统设置里查看/重置）。

部署级配置在 profile 的用户 patch 层，路径：

- `$DSH_HOME/profiles/<profile>/cordis.patch.yml`（DSH_HOME 默认 `~/.dsh`）；
- 或 home 级 `$DSH_HOME/cordis.patch.yml`（对所有 profile 生效）。

编辑 profile patch 文件（没有就新建），按行 id 覆盖插件配置：

    - id: qqbot-buddy
      config:
        dataDir: ''
        workspaceRoot: ''
        autoStart: true
        debug: false
        console:
          enabled: true
          host: 127.0.0.1
          port: 16298
          token: ''

注意：

- patch 会**整行替换** `config`，上面没写的键会回退默认值；请把你依赖的键一并写上；
- 改完重启 dsh 生效；端口冲突时日志会出现 `EADDRINUSE`；
- **WSL2 镜像网络**（Windows 11 `networkingMode=mirrored`）下，Windows 侧占用的端口会让 WSL 里绑定失败。
  换一个高位端口（如 16298）通常可解决；可用 Windows PowerShell `netsh interface ipv4 show excludedportrange protocol=tcp`
  查看系统保留端口区间，避开它们；
- 只改端口不需要重建数据；如果换端口后浏览器还开着旧页面，直接访问新端口即可。

### 2.5 控制台页面一览

登录后左侧导航包含：

| 页面 | 主要用途 |
| --- | --- |
| 总览 | 控制台与机器人运行状态、配置规模、最近 SSE 事件 |
| 机器人 | 新建/编辑/启停/重启/重置会话、**配置档绑定（scope → profile）**、查看工作目录与状态 |
| 配置档 | 配置档策略编辑：15 个设置分节归并成 **5 个组 tab**（对话与人设 / 模型与语音 / 能力与权限 / 记忆与数据 / 群日报），组内按分节堆叠；含「命令与权限」；默认档切换 |
| 定时任务 | 按机器人和配置档查看群日报的下次计划时间、时区、匹配群数、投递方式与补跑设置。可进入配置档编辑或管理卡片模板。真实渲染示例卡片、氛围模式（模型选择/随机/指定）、应用模板与氛围、安装/删除自定义模板（见 §7.7） |
| 模型 | 模型中心：LLM / 视觉 / 语音（TTS）/ 更多类型插槽，同一页面 tab 切换（见 §4.5） |
| 工具与技能 | 宿主发现清单、能力开关、按配置档放行/屏蔽、技能白名单 |
| 知识库 | 文档入库/删除、FTS/LIKE 检索验证 |
| 记忆 | 记忆列表/新增/检索/删除、查看提炼结果 |
| 群友库 | openid/昵称/备注/画像 JSON 的登记与编辑 |
| 人格卡 | 人设卡新增/编辑/删除/设为生效 |
| 表情包 | 登记已有文件、编辑名称和情绪标签、查看当日发送量 |
| 系统设置 | 整机级设置：工作区根、访问控制（私聊/群模式与白名单）、对话链路上限、控制台 token/会话、媒体与审计清理、版本与诊断。保存按每项标注生效（即时 / 重启机器人 / 重启 dsh） |
| 日志与诊断 | 任务流水、变更审计、实时事件、入站报文与诊断。登录与写操作记录在「变更审计」中查看 |

总览、机器人、日志与诊断可以筛选全部机器人或单台机器人。系统设置影响整机。其余页面请先核对顶栏选中的机器人。数据编辑抽屉会显示目标机器人的名称和 ID，同名时请按 ID 核对。旧的群日报模板链接仍可直接打开，侧栏会选中「定时任务」。

编辑配置档时，「配置档值」表示当前档已有该字段，保存时系统可能自动补齐默认值。「内置默认」表示该字段缺失时采用的默认值。「未保存」表示修改仍在当前页面。切换机器人、离开编辑页或关闭抽屉时，如出现放弃修改提示，选择取消可以继续编辑。新建配置档后取消切换会保留原档草稿，新档仍在列表里。

> **界面主题**：顶栏「实时」右侧有三个图标按钮——**跟随系统 / 浅色 / 深色**，点一下立即切换并记住选择
> （`localStorage['qqbot.console.theme']`）；选「跟随系统」时系统切深浅色会自动跟随，首屏不会闪白/闪黑。
>
> 顶栏右上角的 **「dsh Web ↗」** 在新标签页打开宿主公开地址。Buddy 和 DSH 分别登录。如果宿主尚未登录，请在同一浏览器中打开 DSH 本次启动时提供的登录链接。不要转发登录链接。
> 登录后，在 DSH 会话头部的「…」菜单选择「QQBot 大屏」可返回独立控制台。

**反向入口（dsh Web → 控制台）**：安装本插件的 profile 会在 dsh Web 的**会话头部「…」菜单**里
加一项 **「QQBot 大屏」**（与「复制会话为 Markdown / 下载 Session 日志 / 在应用中打开 / 反馈」并列）。
点击后新标签页经同源路由 `/qqbot-dashboard` 302 到控制台（端口/地址跟随配置，不需要改前端）。
该入口由插件的**客户端半**（`lib/client.js` + `package.json` 的 `dsh.client`）通过官方 Client
`contextMenus`（target=`sessionHeader`）贡献；需要支持该客户端模块的 DSH Web，已验证的版本见[支持矩阵](SUPPORT.md)。

[旧版示意图 · dsh Web 会话头部「…」菜单里的 QQBot 大屏入口](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/images/dshweb-session-menu-qqbot.png)

*图：会话头部「…」菜单——「QQBot 大屏」与「在应用中打开」「反馈」并列。*
若 web profile 只用于放入口、控制台跑在机器人 profile 里，可在该 profile 的 patch 配置里设
`console.enabled: false`（不重复启动控制台）并把 `console.port` 指向已有控制台端口即可。

[控制台总览](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/images/rc-overview.png)

*图 1：控制台总览——机器人运行状态、SSE 事件流与配置规模一屏可见。*

### 2.6 系统设置（整机级）

左侧「系统 → 系统设置」管的是**整台机器**而不是某个群/某个配置档，共 7 个分区：

| 分区 | 能改什么 |
| --- | --- |
| 运行与工作区 | 工作区根目录（对话落在哪）、**每会话独立工作区**、**DSH Web 会话分组**、自动启动、机器人数上限、**日志级别 / 调试日志**、**时区**；页面同时列出「现有机器人工作目录」与**迁移向导** |
| 对话链路 | 单条消息字符上限、群历史条数、单轮超时、同 peer 队列上限、会话闲置回收 |
| 访问控制 | 私聊/群访问模式与白名单；切 `open` 需输入 `OPEN` 二次确认；下方「最近被拦的 openid」可一键加白 |
| 默认配置 | 新建机器人 / 新配置档的模板；可「从机器人复制…」或「应用到现有配置档」并先看差异预览 |
| 控制台与安全 | **监听地址/端口（在线切换）**、查看/重置 token、会话有效期、吊销全部会话 |
| 数据与维护 | 数据目录与 DB 体积、媒体缓存保留、审计保留、**每日自动备份 + 保留份数**、立即清理、备份 / VACUUM / 导出 / 导入配置快照、**迁移数据目录** |
| 关于与诊断 | 版本/路径/运行时长/最近审计、复制脱敏诊断信息 |

四条使用约定：

1. **每个字段右侧标注生效方式**：`即时` / `重启机器人` / `重启 dsh`；
2. **每个字段左侧标注来源**：`控制台`（在系统设置里改过）或 `启动配置`（来自 `cordis.patch.yml`）；
   控制台值优先；来源是「控制台」的项旁边有「恢复」按钮，点一下删除覆盖值、回落到启动配置；
3. **改工作区只影响新建机器人**：已有机器人保留自己的 `cwd`，页面下方表格会标出「在新工作区内 / 外」。
   迁移用「迁移向导…」：填旧根、选「移动目录」或「只改指向」，先预览再执行（会停/重启相关机器人）；
   不想用向导也可以手动搬目录后改 bot 的工作目录。
4. **默认配置只影响之后新建的机器人/配置档**，不回溯已有机器人；可以用「从机器人复制…」以某个
   现有机器人的默认档为模板，或点「应用到现有配置档…」同步（会先给出「哪些机器人、多少处变化」的预览）。

> 改访问控制 / 消息上限 / 媒体保留期后，如果希望立刻生效，保存时勾选「保存后重启受影响的机器人」；
> 重启约 1–2 秒，期间可能漏消息。工作区、人数上限、调试日志、审计保留期是即时生效。

> 备份是 `VACUUM INTO` 生成的一致性快照，只含 SQLite 数据；完整备份请同时拷贝 `dataDir` 与
> `<workspace>/bots`。恢复时停掉 dsh，用备份文件替换 `<dataDir>/buddy.db` 即可。
> 打开「每天自动备份」后，维护任务每天最多生成一份，并按「备份保留份数」清理旧文件。
>
> **时区**（如 `Asia/Shanghai`）会决定日报的"今天"从几点开始、小时分布、transcript 的时间戳和
> `daily.time` 的触发时刻；留空则跟随 dsh 进程所在时区。容器里跑 UTC 时建议显式设置。
>
> **迁移数据目录**：dataDir 是启动项，不能在运行中切换。用「迁移数据目录…」把 DB / 模板 / 备份 /
> 音频复制到新目录并校验，拿到 patch 片段后改 `cordis.patch.yml` 的 `dataDir`，重启 dsh；
> 旧目录保留，改回去即可回滚。
>
> **控制台 host/port** 可以在线切换：保存时先在新端口起一个实例，成功后才停旧实例；失败会回滚设置。
> 只改 host 不改端口会被拒绝（旧实例占着同一端口），请同时改端口。切换后旧页面会断开，
> 点提示里的新地址即可（cookie 按主机、不按端口，通常不用重新登录）。

> **每会话独立工作区**（`workspace.perPeer`，默认关）：开启后每个群/私聊写入
> `<bot 工作目录>/peers/<group|c2c>-<hash>`，不同群的文件互不混杂。保存时勾选重启机器人，
> 现有会话会在 resume 时切到各自目录；关闭并重启可切回 bot 根。旧 peer 目录不会自动删除，
> 可以留作备份（要清理时手动删）。persona.md / media / stickers 等 bot 级资源仍在 bot 根。
>
> **DSH Web 会话分组**（`web.grouping`，默认关）：只影响 3081 侧栏的 Workspace 分组，
> 不影响文件目录。可选「按机器人 / 按每个会话 / 全部一个分组」。插件用会话头 cwd 做分组锚点，
> 实际读写仍按「每会话独立工作区」。保存后会先尝试「同步现有会话到分组」：bot 模式下老会话会
> 直接进组，不需要重置；peer/all 模式下旧会话 header 不匹配，才需要「重置会话（可选）」
> （会换新会话，旧日志保留但上下文重置）。**只对 3081 同进程 Web 即时生效**。

## 3. 机器人管理

一个「机器人（Bot）」= 一个 QQ 应用（AppID/AppSecret）+ 一套独立数据 + 一个工作目录。

### 3.1 新建机器人

控制台左侧「机器人」→ 右上「新建机器人」，填写：

- **机器人名称**：仅用于控制台显示；
- **QQ AppID / AppSecret**：QQ 开放平台「开发设置」里的机器人凭据；AppSecret 只写不读，编辑时留空表示不修改；
- **工作目录**：留空使用默认 `<workspace>/bots/<botId>`；填绝对路径等同于自定义 cwd
  （workspace 之外的路径需要 dsh 的 danger-full-access 权限，普通沙箱会拒绝）；
- **启用**：停用只影响启动，配置与数据保留。

保存后点「启动」。状态通过 SSE 实时刷新：`ready` 表示 QQ 连接已就绪；`error` 表示启动失败，
详情看启动提示与日志（§9.3）。

### 3.2 启停、重启与会话重置

- 机器人列表：启动 / 停止 / 重启（走 `/api/actions/start-bot|stop-bot|restart-bot`）；
- 详情抽屉：**重置会话 peer**（`reset-peer`）——轮换该 peer 的会话 epoch，下一条消息建新会话，
  适合人设/模型改完想立刻重开时使用；
- 机器人启动失败时 actions 会返回可读原因（如「缺少 AppID / AppSecret」），
  控制台会直接显示，不必翻日志。

### 3.3 工作目录与多 bot 隔离

每个 bot 的 agent 工作目录固定为 `<workspace>/bots/<botId>`：

    <workspace>/bots/<botId>/
      persona.md      # 当前生效人设（由人格卡激活时原子写入）
      memory/         # 人文本记忆导出（DB 是权威）
      knowledge/      # 知识源文件（入库后进 DB）
      media/          # 入站图片/文件缓存
      stickers/       # 表情包文件
      migrated/       # v1 迁移时无法表达的旧配置存档

- `workspace` 默认是**启动 dsh 时所在的目录**。若你从不同目录启动 dsh，bot 目录可能"漂移"，
  建议在部署配置里固定 `workspaceRoot`（§2.4）；
- **数据按 bot 隔离**：每个 bot 有自己的记忆、知识库、群友库、表情包、人格卡、配置档；
- **同一 bot 内配置档共享数据**：切换配置档不会丢记忆/知识库（见 §4）。

### 3.4 删除机器人

删除会级联删除该 bot 在数据库中的配置档、绑定、记忆、知识库、群友、表情包、人格卡、审计等数据；
**磁盘上的工作目录不会被自动删除**。删除前请先备份；确认不再需要后再手动删除目录。
若该 bot 正在运行，建议先「停止」。

### 3.5 多开与凭据冲突

同一个 QQ AppID 只能维持一条 WebSocket 连接。以下情况会互相踢下线：

- 同一 AppID 同时配了两个 bot；
- 装过官方 `@tencent-connect/dsh-qqbot` 且仍在运行。

请停用官方插件，或给每个 bot 使用不同的 QQ 应用。

## 4. 配置档与作用域绑定

### 4.1 三层模型

- **Bot**：QQ 应用 + 工作目录 + 数据（记忆/知识库/群友/表情包/人格卡）；
- **Profile（配置档）**：只装可变策略——人设、提示段、模型/provider、回复与触发策略、工具与技能策略；
- **Binding（作用域绑定）**：把某个 scope（群/私聊/全部）路由到某个配置档。

一个 bot 可以有多个配置档，任意时刻有一个**默认（active）**配置档；没有绑定匹配时使用它。
新建 bot 时会自动创建「默认配置」配置档，最后一个配置档不允许删除。

### 4.2 给某个群单独换人设/模型（示例）

1. 「配置档」页 → 「新建配置档」，命名如「大群·活泼」；
2. 编辑这个配置档：在 schema 表单里改人设、模型、回复策略（保存只写入本配置档）；
3. 「机器人」页 → 该机器人行的「详情」→「配置档绑定」区 →「新增绑定」：
   - 作用域 scope：`qq:group:123456`（精确到群号）；
   - 目标配置档：大群·活泼；
   - 优先级：如 10；
4. 保存。该群下一条消息即按新配置档回复（绑定属于机器人，切换它不会丢记忆/会话）。

scope 写法：

| 写法 | 匹配范围 |
| --- | --- |
| `qq:group:123456` | 指定群（精确，最高优先级） |
| `qq:group:*` | 所有群 |
| `qq:c2c:*` | 所有私聊 |
| `qq:*` | QQ 平台任意会话（平台通配） |
| `*` | 兜底（全局通配） |

匹配顺序：**精确 > 类型通配 > 平台通配 > 全局通配 > 默认配置档**；同一精度下 priority 越大越优先。

### 4.3 切换配置档不会切数据

- 会话上下文按 peer 隔离（一个群/一个私聊一份上下文）；
- 记忆、知识库、群友库、表情包、人格卡**按 bot 共享**——切配置档不会丢记忆，也不会串记忆；
- 配置档只决定"用哪套策略"。

多人在同一个群里连续 @ 机器人时，普通对话按消息排队，每条保留原发送者和回复目标。其他群可以同时处理。私聊仍会合并等待中的消息，自适应群聊仍按配置攒批。系统设置里的「同 peer 排队上限」限制每个会话等待中的消息数，超出上限的消息不会提交给模型。

### 4.4 配置改在哪里（没有单独的「设置」页了）

设置项按 scope 拆到三个地方，互不重复：

| 想改什么 | 去哪 |
| --- | --- |
| 回复/人设/模型/工具/记忆/知识/群友/视觉/语音/表情包（**配置档级**） | 「配置档」页选中该配置档，按分节子 tab 编辑 |
| 管理员命令门控（**配置档级**） | 「配置档」页 → 选中配置档 → 「命令与权限」分节（各档独立配） |
| 哪个群/私聊用哪份配置（**绑定/作用域**） | 「机器人」页 → 详情 → 配置档绑定 |
| 全局默认 TTS 供应商（**全局级**） | 「模型」页 → 语音（TTS）→ 顶部「默认 TTS 供应商（全局）」 |

保存后：回复/人设/模型策略通常下一条消息生效；工具与技能的生效时机见 §5.4。
绑定属于机器人：切换绑定不会丢记忆或会话，只是换了策略。

### 4.5 模型中心（LLM / 视觉 / 语音 TTS / 更多类型）

控制台左侧「模型」页把**所有模型类配置**收在同一个页面，用 tab 区分类型：

| tab | 配置内容 | 生效范围 |
| --- | --- | --- |
| LLM | provider / model / 推理强度 / agent preset | 按配置档（profile 级） |
| 视觉 | 视觉模型来源：跟随 LLM 自带视觉（当前内联图片）或独立更精细视觉模型 | 按配置档 |
| 语音（TTS） | 供应商配置面板（全局）+ 当前配置档的供应商/音色/风格/语速/字数选择 | 供应商全局、选择按配置档 |
| 更多类型 | 预留插槽：图像生成 / 语音识别 / 向量与重排（后续版本接入） | — |

页面顶部有**配置档选择器**（默认当前默认配置档）：LLM / 视觉 / 语音三个 tab 的下半部分编辑的都是
“这个配置档”的策略，保存只写该配置档的 profile 层；TTS 供应商本身是全局配置，所有配置档共用。

[旧版示意图 · 模型中心 · 语音（TTS）](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/images/console-models-voice.png)

#### 4.5.1 语音（TTS）三步开始用

1. **加供应商**：「模型 → 语音（TTS）」→ 上方「TTS 供应商」分成 **默认音色 / 音色克隆 / 文字设计** 三个区块，
   在对应区块点「新增」并填参数保存；有 Key 的供应商 Key 只写不读（保存后只显示“已配置”），
   编辑时留空表示不修改原 Key。克隆供应商的样本音频用「选择音频」从本机目录选择（只读路径，不需要手输）。
2. **配置档选择**：同一 tab 下半部分选「TTS 供应商」（留空 = 跟随全局默认，全局默认在
   「模型 → 语音」tab 顶部的「默认 TTS 供应商（全局）」里选，写的是 `voice.defaultProvider`），按需填音色/风格/语速/单次文字上限，保存。
3. **开启能力**：打开「启用语音（TTS）」，并在「工具与技能」里把 `tools.capabilities.voice` 打开
   （语音能力**默认关闭**，避免误触发费用）；改完工具策略后发 `/new` 或重置会话再生效。

之后模型会在合适时机（用户说“用语音说/读出来/唱一句”等）调用 `qqbot_speak`，把文字合成语音发到当前会话；
语音只适合一两句短句，超过 `voice.maxChars`（默认 300 字）会截断并提示模型，避免长语音和费用。

#### 4.5.2 支持的 TTS 供应商

| 类型 | 需要 Key | 关键配置 | 说明 |
| --- | --- | --- | --- |
| 微软 Edge 语音 | 否 | 音色 / 语速 / 音调 / 音量 | 免 Key 的微软音色（晓晓、云希等），内置 WebSocket 实现；协议随微软策略可能变化，失效时可用下面的「本地命令行」调 `edge-tts` CLI 兜底 |
| 小米 MiMo TTS（默认音色） | 是 | Base URL / 音色 / 风格指令 | `mimo-v2.5-tts` 内置音色（冰糖、茉莉等）；配置档可再覆盖音色/风格 |
| 小米 MiMo 音色克隆 | 是 | Base URL / 克隆样本音频 / 风格指令（可选） | `mimo-v2.5-tts-voiceclone`；样本用「选择音频」从工作区/数据目录/用户主目录选（mp3/wav 直接使用，m4a/aac/ogg 等会自动用 ffmpeg 转 wav，需本机 ffmpeg；≤10MB），每次合成携带样本 |
| 小米 MiMo 文字设计 | 是 | Base URL / 音色描述 | `mimo-v2.5-tts-voicedesign`；用自然语言描述声音（性别/年龄/音色/口音/情绪/语速），由模型设计音色 |
| MiniMax 语音（T2A） | 是 | Base URL / 模型 / 系统音色 / 语速 / 音调 / 音量 / 情绪 | `speech-2.8-hd` 等 T2A 模型；系统音色如 `female-shaonv`、`female-yujie`、`male-qn-qingse`；支持情绪参数 |
| MiniMax 音色克隆 | 是 | Base URL / 合成模型 / 待克隆音频 / 示例音频（可选） / 音色 ID | 上传 10 秒–5 分钟 mp3/m4a/wav（≤20MB）→ 卡片上点「克隆音色」生成 voice_id（自动回填）；需先在 MiniMax 平台完成个人/企业认证 |
| MiniMax 文字设计 | 是 | Base URL / 合成模型 / 音色描述 / 试听文本 / 音色 ID | 点「生成设计音色」调用 voice_design，自动回填 voice_id 并返回试听音频 |
| DeepSeek 官方 TTS | 是 | Base URL / 音色 / 输出格式 | 官方语音合成接口 /v1/tools/tts；stella（女声）/ tide（男声），自动识别中英日韩等语种；不支持语速，建议 wav（pcm 会自动补 WAV 头） |
| 阿里云百炼（Qwen-TTS） | 是 | Base URL / 模型 / 音色 / 语言 | `qwen3-tts-flash` / `qwen-tts`；北京地域默认地址，新加坡用 `dashscope-intl.aliyuncs.com` |
| OpenAI 兼容 | 是（本地服务可空） | Base URL / 模型 / 音色 / 格式 / 语速 / 风格指令 | 任何兼容 `POST /v1/audio/speech` 的服务（OpenAI、中转、本地 TTS 网关等） |
| 自定义 HTTP | 可选 | URL / 方法 / 请求头 / 请求体模板 / 响应类型 / JSON 字段路径 | 占位符 `{{text}}` `{{voice}}` `{{style}}` `{{speed}}`；响应支持音频字节、JSON base64、JSON URL 三种 |
| 本地命令行 | 否 | 命令模板 / 输出格式 / 超时 | 调本机已安装的 TTS CLI（piper / sherpa-onnx / `edge-tts` 等），`{{output}}` 是音频输出路径 |

配置面板里点**试听**会用一句测试文案合成（不经过 QQ），可直接在页面播放并显示耗时/字节数，
用来确认 Key、音色、网络是否正常。

> 三块供应商面板是分开的：**默认音色**（Edge / MiMo 默认 / 百炼 / OpenAI 兼容 / 自定义 / 命令行）、
> **音色克隆**（MiMo 克隆、MiniMax 克隆）、**文字设计**（MiMo 设计、MiniMax 设计）。克隆样本只能通过文件选择器选择（只读路径），
> 选择器里的根目录是机器人工作区、插件数据目录、用户主目录；选中后只在本机读取，不会上传。

> 安全提示：自定义 HTTP 与本地命令行属于管理员显式配置的能力（可访问内网/执行本机命令），
> 只在本机控制台配置，不要把控制台 token 或带 Key 的配置分享给他人。音频最终以 mp3/wav 发送，
> QQ 语音消息不支持其他格式。

#### 4.5.3 语音识别（ASR）

1. 「模型 → 语音（TTS）」页最下方新增 **语音识别（ASR）** 区块，添加供应商（可选类型见下表）。
2. 「设置 → 语音识别（ASR）」选择供应商并打开 **启用语音识别（ASR）**（默认关闭）；
   使用策略默认「仅在 QQ 无识别文本时使用」，可改为「总是使用插件 ASR（覆盖 QQ 文本）」。
3. 开启后收到的 QQ 语音会先下载 → 本机 ffmpeg 转 16kHz 单声道 WAV → DeepSeek ASR 转文字，
   再作为用户消息交给模型；识别失败 / 未开启时自动回退 QQ 自带识别文本（asr_refer_text），不会阻断回复。

> ASR 供应商与 TTS 供应商共用同一张供应商表和 Key 存储，但不会出现在「默认音色 / TTS 供应商」下拉里。

| 类型 | 需要 Key | 关键配置 | 说明 |
| --- | --- | --- | --- |
| DeepSeek 官方 ASR | 是 | Base URL / 鉴权方式 / 账号凭证文件 | /v1/tools/asr，16-bit PCM WAV / Ogg Opus，≤8MB、≤120 秒；API Key（Bearer）实测可用；DSH 账号登录 token 仅推理端点接受（/v1/tools/asr 会拒绝），建议用 API Key |
| 小米 MiMo ASR | 是 | Base URL / 语言 | MiMo-V2.5-ASR（OpenAI 兼容 /v1/chat/completions，模型 mimo-v2.5-asr）；wav/mp3 base64 ≤10MB，支持中英与粤语/吴语/闽南语/四川话等方言 |
| OpenAI 兼容 ASR | 可选 | Base URL / 模型 / 语言 / 提示词 | 任何兼容 /v1/audio/transcriptions 的服务：OpenAI Whisper、Groq、SiliconFlow、本地 faster-whisper-server / whisper.cpp server 等 |
| 本地 faster-whisper | 否 | Python 路径 / 模型目录 / 设备 / 计算精度 / 语言 | 直接调用本机 faster-whisper（如 ~/.dsh/asr-venv/bin/python + ~/.dsh/asr-models/faster-whisper-base），完全离线、无 API 费用；耗时取决于 CPU/模型 |



#### 4.5.4 视觉：跟随 LLM 还是独立模型

- **跟随 LLM 自带视觉**（默认）：保持现状——当前消息里的图片直接作为内联图片进对话上下文；
  模型看不到的可再用 `qqbot_describe_image`。
- **独立视觉模型（更精细）**：图片不再内联进上下文，改为由 `vision.provider/model` 指定的
  更精细视觉模型阅读（例如用支持高分辨率/OCR 的模型），适合长截图、表格、几何题等场景。
- 两种模式下的共同点：**显式调用 `qqbot_describe_image`（看历史图/精读图）时，始终优先使用这里配置的
  视觉 provider/model**；`mode` 只决定「当前消息图片是否内联」这一行为。
- `vision.maxTokens` 控制视觉模型输出预算，需要推理的图建议 ≥4096。

#### 4.5.5 更多类型（预留插槽）

「更多类型」tab 展示尚未接入的模型类型（图像生成、语音识别、向量与重排），卡片里写明后续接入点。
新增模型类型的扩展方式是：在 `lib/core/model-slots.js` 注册 slot + 在设置 schema 里加对应分节，
控制台会自动多出 tab，不需要改前端。具体契约见 [MODELS-CENTER.md](MODELS-CENTER.md)。

## 5. 工具与技能

### 5.1 默认拒绝

v2 的默认姿态是"新东西不会自动进会话"：

- 工具白名单模式 `tools.mode` 默认 `allow`（只允许列表/能力放行的工具）；
- 能力开关 `tools.capabilities` 默认：workspace/web/memory/messages/stickers/vision **开**，
  voice（语音合成）/skills/imagegen/shell **关**；
- 新装的 dsh 插件带来的工具不会自动出现在 QQ 会话里，需要在工具页放行。

### 5.2 能力开关与工具发现

- 「工具与技能」页列出宿主发现到的全部工具与技能，含来源（host / plugin / mcp / qqbot / skill）、
  是否可收窄，以及当前会话可见性；
- 宿主新装插件后，发现列表不会自动更新：**重启 dsh** 即可；进阶用户也可以调用
  `POST /api/actions/refresh-discovery`（需登录 cookie 与 `X-QQBot-CSRF: 1` 头）后刷新页面；
- 能力开关是粗粒度分组映射（例如 `workspace` 对应 read/write/edit/glob/grep/bash 等），
  细粒度则用下面的放行/屏蔽列表。

### 5.3 放行与屏蔽（按配置档）

- allow 模式：只有能力开关放行的工具 + 显式 allow 的工具可见；
- deny 模式：先全放行，再剔除 deny 列表与关闭的能力；
- **deny 永远优先于 allow**；
- 插件自带工具（qqbot_send_file、qqbot_send_sticker、qqbot_sticker_save、qqbot_send_card、
  qqbot_quote_reply、qqbot_describe_image、qqbot_speak 等）也受 deny 与能力开关控制；
  `qqbot_speak` 需要同时打开能力开关 voice 与配置档的 `voice.enabled` 才会注册/可用。
- 几个「按兄弟工具命名习惯容易猜错」的名字注册了**兼容别名**，调用会转发到同一实现：
  `qqbot_send_voice`→`qqbot_speak`、`qqbot_send_image`→`qqbot_send_file`、
  `qqbot_send_emote`→`qqbot_send_sticker`、`qqbot_save_emote`→`qqbot_sticker_save`；
  能力开关/allow/deny 对别名同样生效，文档与提示词仍推荐正名。

### 5.3.1 工具档位：常驻 / 按需（2026-11-12）

在"准不准用"（能力开关 + allow/deny）之外，多了一层"此刻声明不声明"：

- **常驻（active）**：每次请求都带 schema，模型随时能调（发送、引用、记忆、群友、历史、搜索、技能等）。
- **按需（passive）**：默认**不声明**（不花 token、也不出现在工具列表里），满足任一条件才点亮：
  用户这句话命中触发词（画图/语音/卡片/看图/文件/命令/后台/画布…），或模型调用元工具
  `qqbot_enable({ capability: "imagegen" })`。点亮后从下一个 step 起可用，本轮结束自动复位。
- 默认分档：生图/改图、语音、图文卡片、看图、文件读写、命令执行、后台任务、画布、知识库写入 = 按需；
  其余聊天常用工具 = 常驻。默认值在 `lib/tools/catalog.js` 的 `TOOL_TIERS`。
- **控制台**：「工具与技能」页每行有「档位」下拉（默认/常驻/按需），顶部可整体切到「能力组」视图整组改；
  改动落在配置档的 `tools.tiers`（「配置档 → 工具与技能」里可直接编辑的 JSON）。
- **新增工具**：插件工具必须在 `TOOL_TIERS` 登记（测试会强制）；若设为按需，建议同时挂到
  `ACTIVATION_GROUPS` 某个组（带触发词）。未登记的宿主工具默认按常驻，工具页标「未分类」提醒补登记。
- **提示词联动**：被动能力的宿主插件在首次激活前**不挂载**，所以它的官方说明段也不会进提示词；
  这是"不挂就不出现"的设计，不是遗漏。

### 5.3.2 白名单语义与已知限制

- **mode=allow 且放行列表非空 → 只放行列表内的工具**（插件工具与宿主工具同一套判定；显式放行可以越过能力开关）。
- **mode=allow 且列表为空 → 退回能力开关**（默认配置的兼容行为）。
- **mode=deny** 仍受能力开关和下方宿主工具限制。deny 永远优先于 allow。
- 实际的挂载已按策略精确开关：fs（read/read_image/write/edit/apply_patch 逐项）、web（search/fetch 逐项）、skill/bash 按需。
- 更改插件组合后，已有会话可能需要 `/new` 才会装载新增能力。1.1.0 开发版执行工具前会重新检查授权，撤权后旧请求也可能收到「未知工具」。

### 5.3.3 DSH 0.3 宿主工具（1.1.0 开发版）

以下操作默认关闭。允许一项时，请使用白名单模式并保留仍需使用的其他工具。白名单从空变为非空会改变整个配置档的放行范围。

- 文档渲染、转换和重算分别对应 `document_render`、`document_convert` 和 `document_recalculate`。输入文件仍须符合工作区路径限制。额外目录只在「会话工作区 + 指定目录」模式下生效。
- 跨会话转发需要放行 `session_send_message`，并在配置档 `tools.sessionTargets` 中指定接收方的完整 DSH 会话 ID。空数组关闭转发。目标会话可能具有不同权限，请只填写允许接收该机器人消息的会话。
- 放行 `schedule_create` 后只允许向当前会话投递指令。任务管理请使用 DSH 自动化页。定时指令不会自动得到 QQ 回复目标，原有群日报由 Buddy 负责发送。
- `list_host` 可以枚举执行主机，`change_host` 可以切换执行主机。其他主机上的执行还要求配置档不限制工作区路径。请为公开群保留工作区限制。

### 5.4 生效时机与技能

当 `tools.skillsMode=allow` 且 `tools.skills` 非空时，Buddy 提供的技能目录按当前会话的白名单过滤。空列表或 `skillsMode=all` 允许全部技能。控制台发现页保留完整目录，方便管理。
修改白名单或会话绑定后，下一次查询会重新读取技能目录。模型发起加载时还会再次核对技能名。已加载到会话历史中的内容不会追溯删除。
用 `/tools` 确认当前会话是否声明了 `skill`，用 `/skills` 查看已开启、未开启和仅手动可用的技能。新增工具尚未挂载时可用 `/new` 创建新会话。

### 5.5 QQ 聊天里的命令

在群里 @ 机器人或私聊发送命令即可（消息开头的 @ 提及会被自动剥掉）：

| 命令 | 说明 | 权限 |
|---|---|---|
| `/help` | 列出全部命令与门控状态 | 公开 |
| `/ping` | 连通性测试 | 公开 |
| `/status` | 回复频率、人设/会话与统计 | 公开 |
| `/id` | 查看自己的昵称、openid 与是否管理员 | 公开 |
| `/tools` | **查看当前工具清单**（区分已开启/未开启 + 原因；按 QQ 插件工具/宿主工具分组） | 公开 |
| `/skills` | **查看当前技能清单**（区分已开启/未开启 + 原因；白名单外/仅手动可用都有标注） | 公开 |
| `/daily [YYYY-MM-DD\|昨天\|前天]` | **重新生成群日报**并回复。不填日期默认今天。补发前请核对群内已有消息 | 管理员 |
| `/new` `/reset` `/clear` | 开启新会话（旧会话进入可恢复列表） | 管理员 |
| `/resume` | 恢复上一个被 /new 替换的会话 | 管理员 |
| `/stop` | 停止当前正在生成的回复 | 管理员 |

`/tools` 与 `/skills` 的输出会分成「✅ 已开启」和「⛔ 未开启」两段，未开启项会标注原因（能力未开启 / 不在白名单 / 被黑名单屏蔽 / 策略过滤；技能还会标「仅手动可用」）。

管理员门控规则：「配置档 → 命令与权限」里开关开启且名单非空时才强制；未开启时管理员命令所有人可用。
门控**默认开启**（scope=profile），但名单为空时不强制——所以添完第一个管理员 openid 就立即生效，不用再回头找开关。
门控是**配置档级**设置：跟着会话绑定的配置档走——给某个群单独配了配置档，就要在那份档里也配管理员名单，
否则那个群名单为空、门控不强制（谁都能用 `/new`、`/stop`）。管理员按 QQ openid 认人（openid 属于该机器人的 AppID）。
`/tools` 与 `/skills` 是排查"为什么模型没有某个工具/技能"的第一入口——它们读取的就是该会话真实的可见集。

## 6. 人设与人格卡

### 6.1 人设从哪来

优先级从高到低：

1. 配置档设置里的「生效人格卡」（`persona.activeCardId`）非空 → 使用该人格卡的 DB 内容；
2. 否则读取 bot 工作目录下的 `<bot cwd>/persona.md`；
3. 都为空 → 没有额外人设（仍按模型默认行为回复）。

另有配置档级「追加提示」`persona.extraPrompt`、「提示段覆盖」`persona.guides`，
以及「隐藏宿主运行时上下文」`persona.suppressRuntimeContext`（默认开启）。该开关只影响宿主的可选上下文。DSH 0.3 仍会向模型提供当前工作目录，Buddy 仍会提供时间和时区。实时预览隐藏工作目录段中的路径，模型收到的内容不变。

### 6.2 人格卡（bot 级）

「人格卡」页：新建 / 编辑 / 删除 / **设为生效**。

- 同一 bot 任意时刻只有一张生效卡；
- 激活时会在事务里互斥切换，并**原子写入** `<bot cwd>/persona.md`
  （同目录临时文件 + rename；写失败只告警，不影响激活结果）；
- 编辑生效卡的内容也会同步刷新 `persona.md`。

常规用法：人格卡页激活一张卡，「生效人格卡」设置留空（走 `persona.md`）。
如果希望不同配置档用不同人设，可以给每个配置档分别填对应人格卡 id。

[旧版示意图 · 人格卡页](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/images/console-personas.png)

*图 2：人格卡页——同一 bot 只有一张生效卡，激活会原子写入 persona.md。*

### 6.3 口头禅（v1 phrases）

v2 暂未提供口头禅编辑 UI。v1 → v2 迁移时，旧 `phrases` / `prompts` / `triggers` 等无法表达的配置
会原样归档到 `<bot cwd>/migrated/v1-*.json`，不会丢失；后续版本接入后可再手工整理。

## 7. 记忆、知识库、群友库、表情包

四类数据都是 **bot 级**，按 bot 共享、不随配置档切换；「消息流水」是它们的原始素材层（见 7.5）。

### 7.1 长期记忆

「记忆」页：列表、检索、新增、删除。

- **自动提炼**：默认每 10 轮对话（`memory.autoExtractEvery`，0 = 关闭）用旁路模型提炼事实/偏好写入；
- **手动提炼**：记忆页右上「立即提炼」按钮（选择 peer、粘贴一段对话转录）会调用
  `POST /api/actions/extract`；也可以直接调 API，body `{ "botId": "...", "peer": "...", "transcript": "..." }`
  （需要旁路模型可用）；
- **近似去重**：与已有记忆高度相似（字符 bigram Dice ≥ 0.85）时只刷新并合并标签，不会重复堆积；
- **召回**：每轮按当前消息召回相关记忆，默认最多 6 条、1200 字符预算
  （`memory.recallTopK` / `memory.recallChars`）；
- **检索语义**：查询 ≥ 3 字走 FTS trigram，< 3 字自动回退 LIKE（结果带 `mode`）。

[记忆页](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/images/rc-memory.png)

*图 3：记忆页——自动/手动提炼的长期事实，可按关键词检索（fts/like）。*

### 7.2 知识库

「知识库」页：文档列表、入库、删除、检索验证。

- **入库**：填 `source`（幂等键，同一 bot 下同 source 重复入库是覆盖更新）、标题、正文（Markdown）；
- **分块**：Markdown 标题优先，其次按 800 字 / 80 字重叠滑窗；内容 hash 未变时幂等跳过；
- **检索**：≥ 3 字走 FTS（标题与正文都参与，标题命中排前），< 3 字回退 LIKE；
  结果 `mode` 为 `fts` / `like`，`score` 归一化到 0~1；标题词检索需要 schema v4（升级后自动具备）；
- **URL 入库**：知识库页右上「URL 入库」（或直接 `POST /api/actions/ingest-url`，body
  `{ "botId": "...", "url": "...", "title": "..." }`），带 SSRF 防护、超时和大小限制，
  错误以可读 `code`/`message` 返回；
- **注入**：机器人回复时按 `kb.topK`（默认 5）与 `kb.maxChars`（默认 1500）把检索结果拼进上下文；
- **删除文档**会同时清理分块与检索索引；仅删 sources 文件不会自动删库（以控制台/DB 为准）。

### 7.3 群友库

- **自动收录**：群消息进来时自动按 openid + 昵称入库（失败只写日志，不影响聊天）；私聊不收录；
- 「群友库」页可手动登记/编辑：openid（唯一键）、昵称、备注（上限 2000 字）、画像 JSON；
- 同一 openid 重复登记是**合并**：空值不会冲掉已有备注/昵称，画像 JSON 浅合并；
- 按 bot 隔离，可按昵称/备注检索。

[旧版示意图 · 群友库页](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/images/console-members.png)

*图 4：群友库页——openid 唯一，备注与画像 JSON 可人工维护。*

### 7.4 表情包

- 「表情包」页可登记、查看和删除表情包，也可查看当日发送量。在画廊或表格中点「编辑」，核对目标机器人后修改名称或情绪标签。清空标签再保存即可移除标签。文件路径和 hash 只读。
- 当前是**路径登记**（不是上传）：填已有文件的路径 + 名称 + emotion 标签 + hash；
  hash 相同会去重并返回已有记录；删除记录时会尽力删除对应文件（文件不存在忽略）；
- 机器人可以在对话中把喜欢的表情收藏进库（模型调用收藏工具），文件落在 `<bot cwd>/stickers/`；
- 发送受配置档 `stickers.enabled` 与 `stickers.dailyQuota`（默认 30 次/天）限制，
  当日计数跨天自动归零，重启不丢。

[旧版示意图 · 表情包页](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/images/console-stickers.png)

*图 5：表情包页——按 (bot, hash) 去重，显示当日发送量与配额。*

### 7.5 消息流水（两套粒度）

「设置 → 消息」里有两个容易混淆的开关：

- **记录消息流水**（`messages.enabled`）：记录「触发回复的那条 + 机器人回复」，供记忆提炼与
  `chat_history_*` 检索使用；写的是 `messages` 表（对话轮次）。
- **记录全量群消息**（`messages.captureFlow`，默认开）：群里**每条**消息都写进
  `flow_messages` 表（含没 @ 机器人的旁观发言），供群分析/日报/关系提取使用。
  它挂在中间件里、位于频率门控**之前**，所以“回不回复”不影响入库。

两套流水分开是有意的：全量流水行数是对话轮次的 10–50 倍，混在一起会让
`chat_history_search` 检索到大量无关闲聊。保留期也分开：`messages.retainDays`
（默认 14 天）管对话轮次，`messages.flowRetainDays`（默认 14 天）管全量群消息。

入库范围与限制：

- 只记**群聊**（私聊本来每条都会触发，已有 `messages`）；
- 只存文本；图片/语音/文件/卡片/转发在正文里是占位行（`[图片]`、`[语音] <转写>`、
  `[卡片:...]`、转发记录重排后的块），不存二进制；
- 机器人自己的回声（`senderIsBot` 或已发送 messageId）会被过滤；
- 正文上限 8000 字，超长按码点截断。

## 7.6 验证记忆与知识库是否自动注入

不用真的在群里聊，控制台提供两条验证路径：

**方式一：一键黑盒验证（推荐）**

    node scripts/verify-recall.mjs
    # 或：npm run verify:recall
    # 指定机器人 / 问句 / 保留测试数据
    node scripts/verify-recall.mjs --bot bot_xxx --query "记忆暗号是什么？知识库暗号是什么？" --keep

脚本会通过控制台 API 写入带唯一暗号的临时记忆 + 知识库文档，然后：
预览接口检查 `qqbot:memory` / `qqbot:knowledge` 段 → reset 测试 peer → 触发一轮真实模型对话 →
读取会话文件里的 assistant 回复，确认两个暗号都被模型用上；结束自动删除测试数据。
退出码：0 通过；2 召回层未命中；3 模型回复没用到暗号。

**方式二：控制台 / API 单独看召回结果**

1. 控制台「提示词预览」输入问句 → 查看「长期记忆」「知识库」两段是否有内容；
2. 或直接调接口：

       curl -H "cookie: <登录会话>" \
         "http://127.0.0.1:6198/api/preview/prompt?bot=bot_xxx&query=记忆暗号是什么"

3. 也可以调 `POST /api/memories/search`、`POST /api/kb/search` 看原始检索命中（用来区分"没入库"还是"召回没命中"）。

**排查顺序**：入库 → 原始检索命中 → 预览段出现 → 模型回复引用；
哪一步断了就查对应设置（记忆/知识库开关、topK、字符预算、query 是否太口语化）。

**说明**：召回会用「整句 → 去疑问词的核心短语 → 拆词」多级候选，
所以「你还记得我的暗号吗」「知识库暗号是什么」这类自然问句也能命中，不必背关键词。

### 7.7 群日报与关系增量

若日报投递记录显示 `UNKNOWN_DELIVERY`，请先查看群里是否已有日报。QQ 可能已经收到消息，但发送端没有拿到确认。Buddy 会保留报告，暂停该条记录的自动补投。请在「自动化 → 定时任务」选择对应机器人，在「日报送达核对」中核实群和日期，选择「已收到」或「未收到」，再保存。两种操作都不会发送消息。确认未收到且确需补发时，管理员可在原群单独执行 `/daily` 加日期重新生成并发送。

两者都依赖 `flow_messages`（7.5 的「记录全量群消息」），配置在**配置档**里：

| 设置 | 默认 | 说明 |
|---|---|---|
| `daily.enabled` | 关 | 每天定时生成并主动发群 |
| `daily.time` | `23:30` | 本地时间 HH:MM |
| `daily.peers` | 空 | 群 openid / `group:<openid>`；留空 = 最近 36h 活跃的所有群 |
| `daily.minMessages` | 20 | 低于此数跳过（不发空日报） |
| `daily.maxMessages` | 300 | 送进模型的抽样上限 |
| `daily.maxTokens` | 4096 | 首次请求的**输出 token 预算**（含推理）。推理模型会先思考再写正文，预算太小就只有思考、正文为空（报「模型未返回文本」） |
| `daily.retryMaxTokens` | 8192 | 首次没有正文时用这个预算重试一次；**≤ 首次预算 = 关闭重试** |
| `daily.catchUp` | 开 | 错过时间点后 6 小时内补跑（要更晚补用 `/daily 昨天`） |
| `daily.delivery` | 主动发群 | 主动消息受限时可改「只生成不发送」 |
| `daily.notifyOnFailure` | 开 | 生成失败时在群里回一条「失败原因 + 补跑命令」，每群每天最多一次（需主动消息权限；「只生成不发送」时不发） |
| `daily.logRuns` | 开 | 每次运行都写日志：开始（条数 / 样本 / 预算 / 模型）、跳过、完成（字数 / 耗时 / 重试次数）、投递（卡片 / 文本）；失败与投递失败始终写 warn，不受此开关影响 |
| `daily.template` | `journal` | 卡片模板：`journal` 纸刊暖色 / `dark` 深色数据 / 自定义模板名（`<dataDir>/templates/<名字>/index.html`） / `off` 只发文本 |
| `daily.visualMode` | `auto` | 插画氛围：`auto` 模型选择（没选按高峰时段）/ `random` 每天随机 / `fixed` 固定指定；仅对声明了插画槽的模板生效 |
| `daily.visualMood` | 空 | `fixed` 时使用的氛围 id（以模板 `meta.json` 的 `visuals.moods` 为准，例如 lively / calm / night），非法/留空回退 `auto` |
| `relation.enabled` | 关 | 日报生成后按当天互动调整群友 affinity（-2..2） |
| `relation.allowManual` | 关 | 默认不自动改 `profileSource=manual` 的画像 |

- **手动**：群里发 `/daily`（管理员），或 `POST /api/actions/daily`，body
  `{ "botId": "...", "peer": "group:...", "day": "2026-11-13", "send": false }`；
- **查询**：`GET /api/reports?bot=...&peer=...`，`GET /api/reports/latest?bot=...&peer=...`；
  报告存在 `daily_reports` 表（`payload_json` 为稳定契约，`text` 为纯文本版）；
- **核对模型用量**。在「机器人 → 详情 → 上下文」展开「主会话模型用量」或「旁路请求用量」。前者按实际响应模型统计，后者按日报、关系增量、记忆提炼、视觉识别的请求路由统计，各自最多取最近 100 条。输入（2/3）表示三个样本中有两个上报输入用量。缺失显示横线，不能据此计算完整费用。
- **查看分档预算**。打开某步的「当步声明」，四档定义和数组标点合计为工具定义字符数。按需索引已包含在「Buddy 提示分项」的工具指引内。字符数不能直接当作模型 Token 数。

- **查看工具租期**。在「机器人 → 详情 → 上下文」选择已完成的 QQ 回合，展开「工具租期观察」。轮次和分钟显示截至该回合结束时的闲置量与阈值。达到阈值不会关闭工具。Web、定时指令和日报预览不会增加 QQ 闲置轮数。
- **宿主会话指令**。在「定时任务」页打开 DSH Web，再选侧栏「自动化任务」。宿主页面显示整机任务，切换 Buddy 机器人不会筛选该页面。未提供入口时可使用宿主登录链接。群日报仍由 Buddy 调度。

- **查看计划**。在「自动化 → 定时任务」选择机器人。每份配置档对应一条计划，未启用的计划也可编辑。下次计划时间按业务时区计算，不含补跑。匹配数从最近 36 小时活跃的前 200 个会话中筛选群聊，再按配置档绑定和群范围统计。读取失败显示未知。消息量不足仍可能跳过，匹配数不能当作发送数。
- **运行记录**。在「定时任务」点击「运行记录」查看所选机器人的业务日、触发方式、配置档和结果。定时任务、控制台操作与 QQ 命令按同一群和业务日协调。正在处理时重复请求会提示稍后查看。命令中的今天、昨天和前天按业务时区计算。
- **送达待核对**。遇到部分发送、缺少确认或发送后未能保存结果时，请先查看群内消息。该业务日自动补投暂停，手动重生成也不会覆盖待核对标记。正在发送的报告不会列入核对区。每次最多显示 50 条，处理后自动刷新。若另一管理员已处理，请以刷新后的列表为准。历史运行保留当时的结果，人工核对另记一条。
- **修改计划**。点击「编辑计划」，在对应配置档的「群日报」中保存。共用该档的群会一起受影响。读取计划使用 `GET /api/reports/plans?bot=...`，不会生成或投递日报。
- **控制台模板页**。在「自动化 → 定时任务」选择「卡片模板」，旧链接 `#/reports` 仍可用。
  右侧用示例数据真实渲染模板 HTML（与投递的 JPEG 卡片同源同数据），氛围支持「模型选择 / 随机 / 指定」三种模式
  （氛围由模板的 `visuals.moods` 声明，指定模式下可逐个预览）、放大预览、
  一键「应用模板与氛围」（会同时把 `daily.template` 和 `daily.visualMode/visualMood` 写进当前配置档）；右上「新增模板」选择本地模板目录
  （index.html + 可选 meta.json/assets/）或粘贴单文件 HTML 即可安装，自定义模板可在这里删除（内置模板受保护）；
- **卡片模板**：内置 `journal`（纸刊暖色）、`dark`（深色数据）两套；其余走**自定义模板插槽**：
  模板目录 `<dataDir>/templates/<名字>/index.html`（可选 `meta.json` 的 label/description、`assets/`），
  名字即配置值，控制台下拉会运行时发现并列出；随包自带最简示例模板 `custom/templates/minimal`
  （只用 HTML/CSS 读 `window.__CARD_DATA__`，不带任何素材，适合作为二次开发起点），
  用 `npm run template:install -- minimal` 装进数据目录；
  模板里的相对资源渲染前自动内联成 data URI，拷到临时目录也不断图；复用本机 `summary-card` 技能的
  Chromium 渲染器（只传 `--html`，不依赖它的内容格式）；
  在 `meta.json` 里声明了 `visuals` 的模板支持**按氛围选图**（氛围列表来自 `visuals.moods`）：日报模型可在 `visual` 里给 `mood`
  或直接点名槽位（如 `hero`/`peek`/`rhythm`），没给就按当天高峰时段自动挑；
  渲染失败/技能缺失自动降级为纯文本。图片落在 `<dataDir>/reports/<机器人与群的摘要>/<peer>-<day>.jpg`，
  控制台可用 `GET /api/reports/image?bot=…&peer=…&day=…` 查看；
- **引文校验**：模型给的 quote 必须逐字命中当天消息，对不上的直接丢弃；
- **主动消息**：QQ 官方 bot 的群主动推送受权限/额度限制，失败只记日志，报告仍可查；
  建议先用 `/daily` 验证，再把 `daily.delivery` 调成主动；
- **关系增量**：每次最多 ±1 档、自然周累计 ±2、同一人 7 天冷却、必须有原文证据，
  每次改动写 `audit`（kind=`member.affinity`）。

## 8. 数据、备份、恢复与迁移

### 8.1 数据都在哪

| 内容 | 默认位置 |
| --- | --- |
| 数据库 `buddy.db`（+ `-wal`/`-shm`） | `~/.dsh-qqbot/v2/`（可用部署配置 `dataDir` 覆盖） |
| 控制台 token | `~/.dsh-qqbot/v2/console-token.txt` |
| bot 工作区（persona.md / memory / knowledge / media / stickers） | `<workspace>/bots/<botId>/`（`workspace` 默认是启动 dsh 的目录） |
| dsh 启动日志 | `$DSH_HOME/logs/startup-*.log`（`DSH_HOME` 默认 `~/.dsh`） |

插件本身不额外起服务、不写其他目录；备份上面两处即可完整恢复。

### 8.2 备份与恢复

**备份**（建议先停止 dsh，保证 SQLite WAL 一致）：

1. 停止 dsh；
2. 整体复制 `<dataDir>`（例如 `~/.dsh-qqbot/v2`）；
3. 整体复制 bot 工作区 `<workspace>/bots`（含 `persona.md`、`stickers/`、`migrated/` 等），另存自定义工作目录。
4. 保存对应的 DSH profile 和会话目录，记录 Node、DSH、Buddy 的具体版本。

**恢复**时请使用匹配的版本与同一时间点的备份，跨版本回退见 §8.4。

> 只想备份身份与数据时，至少复制 `buddy.db`（连同 `-wal`/`-shm`）、`console-token.txt` 和 bots 目录。

### 8.3 从 v1 迁移

迁移脚本直接读取 v1 数据并写入 v2 的 `buddy.db`，不需要 QQ 在线。**默认 dry-run**，先看摘要再执行。

1. **先备份** v1 与 v2 目录（v2 即使还没数据也建议留空目录备份位置）；
2. 预演（不写盘）：

        node scripts/migrate-v1.mjs --dry-run \
          --from ~/.dsh-qqbot/buddy \
          --to ~/.dsh-qqbot/v2 \
          --workspace ~/my-bot \
          --bot-name 主号

3. 确认摘要与告警后执行：

        node scripts/migrate-v1.mjs --apply \
          --from ~/.dsh-qqbot/buddy \
          --to ~/.dsh-qqbot/v2 \
          --workspace ~/my-bot \
          --bot-name 主号

4. 重启 dsh，在控制台核对设置/人设/记忆/知识库/表情包。

参数：`--from`（v1 数据目录，默认 `~/.dsh-qqbot/buddy`）、`--to`（v2 数据目录，默认 `~/.dsh-qqbot/v2`）、
`--workspace`（bot 工作区根，默认 `~/my-bot`，建议与部署配置 `workspaceRoot` 一致）、
`--v1-cwd`（v1 工作区，通常自动推断）、`--bot-name`、`--apply` / `--dry-run`。

迁移内容：

- v1 settings.json → v2 的 profile 层 + bot 层设置（按 schema 归一化，无法表达的项会逐条告警）；
- `persona.md` → 人格卡（active）+ `<bot cwd>/persona.md`；
- `memory/*.md` / `memory/index.json` → 记忆表（source=`v1-memory`），原文件复制到 `<bot cwd>/memory/`；
- `knowledge/*.md|txt|markdown|json` → 知识库（按文件入库）；
- `stickers/` → 表情包表 + 文件（按 hash 去重）；
- **sessions 不迁移**：v2 会话 ID 由 (botId, peer, epoch) 确定性派生，旧会话无法安全复用；
  迁移后用 `/new` 或「重置会话」重新建立即可；
- 口头禅/prompts/triggers/behavior 等 v2 暂无 UI 的配置，原样归档到 `<bot cwd>/migrated/`。

脚本是幂等的：重复执行会按 bot 名找到已有 bot 做增量迁移（表情包/知识库按 hash/source 去重）。

### 8.4 升级时的数据库迁移

插件启动时按 `PRAGMA user_version` 自动执行增量迁移。旧标签 `v1.0.0-rc.2` 使用 v14，开发版升级至 v21。迁移只向前执行。

回退前暂停所有写入同一数据库的实例，单独保留升级后的数据和日报投递记录。恢复升级前的宿主、插件、profile、数据目录与工作区。不要让旧程序直接打开升级后的库。备份之后的新增记录不会随旧备份恢复，重新开启调度前请逐群核对已发送和送达未知的日报，以免重复发送。

## 9. 排障

### 9.1 控制台打不开 / 起不来

1. 确认插件已加载：在 DSH 日志里搜 `qqbot-buddy`：

       grep -n "qqbot-buddy" "$HOME/.dsh/logs/"startup-*.log | tail -20

   应能看到「控制台已启动 http://127.0.0.1:6198」。若日志目录不同，以你实际 `DSH_HOME` 为准，
   或直接看启动 dsh 的终端输出。
2. 端口被占用：`ss -ltnp | grep 6198` 查看占用进程；关闭占用方，或按 §2.4 换端口。
3. WSL2 镜像网络下与 Windows 端口冲突：换高位端口并避开 Windows 保留区间（§2.4）。
4. 插件启动失败会在日志里写「控制台启动失败（不影响机器人）」，随后机器人仍可工作；
   修好配置后重启 dsh。

### 9.2 插件未激活 / 一启动就报错

按顺序检查：

1. **Node 版本**：`node --version` 必须 ≥ 24。低于 24 时 `node:sqlite` 不可用，插件会在加载阶段失败；
   切到 Node 24 后重新安装/重启。
2. **看 DSH 日志**：`$DSH_HOME/logs/startup-*.log`，搜 `[qqbot-buddy]`、`错误`、`TypeError`、`SQLite`。
3. **确认插件已登记**：

       dsh --profile web --dump-config | grep -n qqbot-buddy

   没有输出说明没装上：重跑安装器，或检查 profile 的 `package.json` 里 `dsh.profile.bundles`。
4. 若日志出现 `TypeError: Invalid effect` 并卸载插件：这是 v2 早期版本的一个已修复问题
   （cordis 会把 async apply 的返回值当 effect 收集）。升级到最新 v2 并重启即可，不需要改配置。
5. **与官方 QQ 插件冲突**：确认已停用 `@tencent-connect/dsh-qqbot`（同一 AppID 不能双连接）。

### 9.3 机器人启动失败（start 报错）

控制台会直接显示可读原因，常见：

- **缺少 AppID / AppSecret**：到「机器人」页补齐凭据，保存后重启该机器人；
- **凭据错误 / 被重置**：QQ 开放平台重置 AppSecret 后，控制台更新 secret 再重启；
- **启动超时 / SDK 错误**：检查网络与代理能否访问 QQ 服务，稍后重试；日志会带 appId 与错误详情；
- **bot 不存在**：控制台页面数据过期，刷新后重试；
- 同一 AppID 在别处连接（另一个实例/官方插件）时会被踢，断开另一处再启动。

日志关键字：`[qqbot-buddy:bot_...]`、`QQBot 启动失败`、`机器人启动失败`。

### 9.4 工具没出现 / 会话里没有工具

1. 看「工具与技能」页的发现清单是否包含它；不含则重启 dsh（或调用 refresh-discovery）刷新发现；
2. 检查能力开关：workspace/web/memory/messages/stickers/vision 是否打开；voice/skills/imagegen 是否按需打开；
   语音还要确认配置档里 `voice.enabled` 与「工具与技能」的 voice 能力都打开；
3. 检查当前配置档的放行/屏蔽列表：allow 模式下未放行的工具不可见；deny 永远优先；
4. 改完策略需要**新会话**：`/new` 或重启该 bot；
5. 技能列表为空同理：默认 allow + 空白名单 = 无技能，切「全部可见」或加白名单。

### 9.4.1 模型说「未知工具」/ 像在臆造工具

- 先看「工具与技能 → 当前可见性」或群里发 `/tools`：工具清单是唯一权威，模型只能调用清单里的名字；
- 语音工具正名是 **`qqbot_speak`**（模型常猜成 `qqbot_send_voice`，现已注册为兼容别名，
  调用会转发到同一实现，不会再报 unknown tool）；
- 如果清单里只有很少几个工具（例如只剩图片生成类），说明会话 resume 时插件工具没挂上：
  发 **`/heal`**（或控制台「机器人 → 重置会话」）强制重挂；本版已在日志里输出明确告警，
  并保留每轮自动补挂；
- 工具调用失败（unknown tool、超时、参数错误）时，提示词已要求模型**如实告知失败原因**，
  不允许假装成功；若仍出现编造结果，可在人设/追加提示里重申「工具报错必须如实说」，
  并检查该配置档是否放行了对应工具。

### 9.5 搜不到知识 / 回复不带知识

- 确认顶部切换到的 bot 正确（知识库按 bot 隔离）；
- 确认文档已入库（列表里有、分块数 > 0）；
- 中文查询 < 3 字会走 LIKE，≥ 3 字走 FTS；尽量用文档里真实出现的短语；
- 标题词检索在 schema v4 起支持，旧数据升级后会自动回填；
- 检查 `kb.enabled`、`kb.topK`、`kb.maxChars` 是否合理；
- 记忆召回同理检查 `memory.enabled`、`memory.recallTopK`、`memory.recallChars`。

### 9.6 记忆没有自动提炼

- `memory.autoExtractEvery` 是否 > 0（0 表示关闭）；
- 自动提炼依赖旁路模型（one-shot LLM）：模型不可用/额度不足时只记日志，不影响聊天；
- 可先手动触发 `POST /api/actions/extract` 验证，错误会在响应里给出可读原因；
- 日志搜 `memory`、`提炼`。

### 9.7 表情包发不出 / 超配额

- 检查配置档 `stickers.enabled` 与 `stickers.dailyQuota`（默认 30 次/天）；
- 表情包页会显示当日发送量；计数按本地自然日跨天归零；
- 发送失败时模型会收到工具错误描述（配额/未找到表情等），可换一个或次日再发。

### 9.8 控制台登录被锁定

连续 5 次 token 错误后该 IP 锁定 5 分钟（进程内计数）。等待 5 分钟，或重启 dsh 清零。
如果经常输错，检查是否用了旧 token 文件（重置 token 后旧 token 立即失效）。

### 9.9 目录/数据相关

- 从不同目录启动 dsh 导致 bot 目录变化：固定部署配置 `workspaceRoot`（§2.4）；
- 改过 `dataDir` 后 token 与数据库都在新位置，旧数据不会自动迁移；
- 迁移/升级后建议先在控制台核对 bot 列表、配置档与知识库条目再恢复业务。

### 9.10 语音（TTS）排障

- **模型不调用 qqbot_speak**：先看「工具与技能」当前可见性里有没有 `qqbot_speak`：
  需要 ① 能力开关 `tools.capabilities.voice=true` ② 配置档 `voice.enabled=true`
  ③ 该配置档 allow/deny 没把它挡住；工具策略改动后要 `/new` 或重置会话。
- **报“未配置可用的 TTS 供应商”**：到「模型 → 语音（TTS）」新增供应商，或确认已有供应商是启用状态；
  配置档的 `voice.provider` 留空时会回落到全局 `voice.defaultProvider` / 第一个启用的供应商。
- **试听失败**：按错误提示定位——Key 无效/额度不足/Base URL 错/网络不通/音色名不存在；
  百炼和 MiMo 的 Base URL 区分地域；Edge 语音若报 403/握手失败，通常是微软协议变动，
  可改用「本地命令行」类型调本机 `edge-tts` CLI（`pip install edge-tts`）兜底。
- **发送语音但 QQ 没声音**：音频必须是 mp3/wav/silk；自定义 HTTP 的「音频格式」要和实际返回一致；
  发送失败时模型会收到可读错误（含“可能已发出、别重试”的提示），不要让它连续重发。
- **语音太长/太贵**：调小 `voice.maxChars`（默认 300 字）——超限会截断并提示模型；
  也可以在人格/提示词里要求“只念短句”。
- **克隆样本选择/试听失败**：克隆供应商的样本必须是本机绝对路径（用「选择音频」选，别手输），
  支持 mp3/wav/m4a/aac/ogg/opus/flac/webm 且 ≤10MB（MiniMax ≤20MB / 时长 10 秒–5 分钟）；
  文件被删除/移动后重新选一次。三块面板（默认/克隆/设计）互相独立，改错区块不会生效。
- **MiMo 克隆报 500 / 样本无法使用**：MiMo 克隆接口只接受 mp3/wav；m4a 等格式插件会用本机 ffmpeg 自动转 wav。若报“没有可用的 ffmpeg”，先在服务器上安装 ffmpeg 或把样本转成 wav/mp3 再选。
- **MiniMax 报 2038 / 1004**：2038 是账号没有复刻权限（去 MiniMax 平台完成个人/企业认证）；
  1004 是 API Key 无效。MiniMax 克隆/设计必须先点卡片上的「克隆音色」/「生成设计音色」拿到
  voice_id（会自动回填「音色 ID」），否则试听会提示「还没有音色 ID」。
- **MiniMax 音色 7 天未使用会被删除**：复刻得到的音色 7 天内未正式调用会被平台删除；
  需要时重新点一次克隆即可（同一音色 ID 不能重复，建议留空让插件自动生成）。
- 日志关键词：`TTS`、`qqbot_speak`、`voice`。

## 10. FAQ

1. **换电脑或重装 dsh，怎么保留 bot？**
   停止 dsh，拷贝 `<dataDir>` 与 `<workspace>/bots` 到新机器对应位置，启动即可（token 也会保留）。
2. **切配置档会丢记忆吗？**
   不会。记忆/知识库/群友/表情包/人格卡按 bot 共享，配置档只换策略。
3. **一个 QQ 机器人能同时跑两个实例吗？**
   不能，同一 AppID 只能一条 WebSocket 连接；需要多开请用不同 QQ 应用（多 bot）。
4. **忘记控制台 token 怎么办？**
   删除 `<dataDir>/console-token.txt` 后重启 dsh，会自动生成新 token（旧会话失效）。
5. **控制台能开放到局域网/公网吗？**
   默认只监听 127.0.0.1。改 `console.host` 可行，但 token 即管理员权限，务必配合防火墙/反向代理与
   强 token，不建议直接暴露公网。
6. **为什么新装的 dsh 插件工具默认不出现？**
   v2 默认拒绝：需要刷新发现、打开对应能力或加白名单，并且要新会话才生效（§5）。
7. **知识库支持哪些文件？v1 的知识怎么迁？**
   控制台可直接贴 Markdown/纯文本；URL 走 `ingest-url`；v1 `knowledge/` 目录由迁移脚本处理
   （.md/.txt/.markdown/.json）。
8. **记忆和知识库有什么区别？**
   记忆是从对话中提炼的事实/偏好，自动召回；知识库是你主动维护的文档，按检索注入。两者都按 bot 共享。
9. **表情包能上传图片吗？**
   当前控制台按路径登记已有文件（不是上传）；机器人可在对话中收藏表情。上传能力后续版本提供。
10. **升级需要重建数据库吗？**
    不需要。启动时自动迁移；升级前备份即可。

## 11. 延伸阅读

- [DESIGN-v2.md](DESIGN-v2.md) —— 设计契约（唯一事实源，含控制台 API 与数据模型）；
- [TRANSPORT-CONTRACT.md](TRANSPORT-CONTRACT.md) —— QQ 传输层契约（M3）；
- 仓库 [README](../README.md)、`scripts/install.mjs`、`scripts/migrate-v1.mjs`、`scripts/dev-console.mjs`；
- 开发调试：`node scripts/dev-console.mjs [dataDir] [port]` 只起控制台 + 演示数据（默认端口 6199，
  不连 QQ、不需要 dsh），适合改前端/接口时使用。
