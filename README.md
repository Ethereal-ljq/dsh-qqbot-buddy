# dsh-qqbot-buddy

将 **DeepSeek Harness（DSH）** 接入 QQ 机器人的插件（**目前仅支持 QQ 官方 Bot 平台**）。内置独立 Web 控制台与 DSH Go 移动端原生界面，支持多机器人隔离、按群热生效白名单、严格群聊数据隔离、长期记忆与知识库、原生绘图/识图、语音（TTS/ASR）、群日报与上下文占比可视化。

[控制台截图](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/SCREENSHOTS.md) · [用户手册](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/USER-GUIDE.md) · [支持矩阵](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/SUPPORT.md) · [变更记录](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/CHANGELOG.md) · [发布指南](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/RELEASE.md)

---

## 版本与环境要求

- **Node.js**：`>= 24.0.0`（使用内置 `node:sqlite`，无需额外编译数据库驱动）
- **DSH 宿主**：支持 **`>=0.3.0-rc.1`**（覆盖 `0.3.x`、`0.4.0-alpha.1` 及以上版本，不锁死上限；已完整验证 **`0.3.0-rc.3`** 与 **`0.4.0-alpha.1`**）
- **QQ 开放平台**：需准备机器人 `appId` / `appSecret` 并开通对应群聊 / 私聊能力
- **可选依赖 `sharp`**：用于原生绘图的参考图拼版与 GIF 首帧提取

| 发布通道 | 版本 | Schema | 说明 |
| --- | --- | --- | --- |
| 开发预发布 / npm `@next` | `1.2.0-rc.1` | `v31` | **RC 候选版**：DSH `0.3.x` / `0.4.0-alpha.1+` 双兼容、DSH Go 移动端原生界面、控制台密码登录与生图去正则 |
| [GitHub Pre-release](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/releases/tag/v1.1.0-rc.1) | `1.1.0-rc.1` | `v31` | 0.3.0-rc.3 RC 候选版，已完成双 Bot 真实环境验证 |
| [GitHub 历史预览](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/releases/tag/v1.1.0-alpha.3) | `1.1.0-alpha.3` | `v23` | 早期 0.3.0-rc.3 预览版 |
| `v1.0.0-rc.2` 标签 | `1.0.0-rc.2` | `v14` | DSH 0.2.x 升级与回退基线 |

---

## 快速开始

### 1. 安装插件

```bash
# 方式一：通过 npm @next 安装（自动登记 bundle）
dsh plugin --profile web add dsh-qqbot-buddy@next

# 方式二：从 GitHub Release 直接安装 .tgz 归档（新版本刚发布时可避开 pnpm minimumReleaseAge 冷静期）
dsh plugin --profile web add https://github.com/Ethereal-ljq/dsh-qqbot-buddy/releases/download/v1.2.0-rc.1/dsh-qqbot-buddy-1.2.0-rc.1.tgz
# 或下载到本地后离线安装：
dsh plugin --profile web add ./dsh-qqbot-buddy-1.2.0-rc.1.tgz

# 方式三：使用自带安装器（含校验与自检）
npx -y --package=dsh-qqbot-buddy@next dsh-qqbot-buddy-install --profile web --spec dsh-qqbot-buddy@next
```

> 如需安装到自定义 profile（如 `qqbot`），将 `--profile web` 替换为目标 profile 名即可。若刚发版不久用 npm 安装遇到 pnpm `minimumReleaseAge` 供应链冷静期拦截，建议直接用上方方式二的 GitHub Release `.tgz`，或在 `~/.dsh/profiles/web/pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 中加入 `dsh-qqbot-buddy@1.2.0-rc.1`。

### 2. 启动并登录控制台

```bash
# 重启 dsh，Buddy 控制台会随插件自动启动（默认 http://127.0.0.1:6198）
dsh web
```

打开 `http://127.0.0.1:6198`：**首次访问直接按页面提示设置控制台登录密码即可自动进入**（无需再手动翻找 token 文件）；密码仅以 scrypt 哈希存于数据库，后续可随时在「系统设置 → 控制台访问安全」中修改。忘记密码时仍可使用本机恢复令牌（`~/.dsh-qqbot/v2/console-token.txt`）兜底登录。控制台与 DSH Web 支持双向直达（控制台顶栏「dsh Web ↗」，DSH Web 插件管理详情页「打开控制台」与会话菜单「QQBot 大屏」）。

### 3. 接入机器人并放行群聊 / 私聊

1. **创建机器人**：进入「机器人」页新建机器人，填入 QQ 开放平台的 `appId` / `appSecret`（也支持扫码授权），保存并启动。
2. **放行群聊或私聊（0 秒热生效）**：出于安全考虑，新机器人默认采用 `allowlist` 空白名单，**不会回复任何陌生群或私聊**。
   - 在目标群里 `@` 机器人或私聊发一句消息；
   - 打开控制台「**群聊与私聊 → 最近被拦**」，点击对应记录的「一键放行」，无需重启立即生效；
   - 如需全员开放，可将模式切为 `open`（需输入 `OPEN` 二次确认并记入审计）。
3. **设置管理员**：放行后在 QQ 里发送 `/id` 获取自己的用户 OpenID，进入「机器人 → 详情 → 管理员」通过群友选择器勾选自己即可。
4. **定制人设与群级策略**：在「配置档」调整人设、模型、回复频率与工具；在「群聊与私聊 → 单群详情」可为指定群单独绑定配置档、覆写隔离模式或指定本群管理员。

---

## 核心特性

### 1. 独立控制台、DSH Go 原生适配与上下文可视化
- **开箱即用**：随 DSH 进程启动（默认 `127.0.0.1:6198`），首次访问直接设置登录密码 + SSE 实时刷新，支持浅色 / 深色 / 跟随系统三态主题与手机端自适应布局。
- **DSH Go 手机端原生界面**：提供 Bot 状态总览、`机器人列表 / 白名单 / 控制台` 独立整页子面板、以及 8 个可随时开关的快捷入口（状态条、顶栏、抽屉、`/qqbot` 命令、设置页等）。
- **上下文与提示词占比图（`ContextTreemap`）**：在「群聊详情」「机器人上下文」「提示词预览」均可查看各模块占比与真实 Prompt Cache 命中率，支持浅色/深色双模式与**点击任意色块直接展开查看该段实际提示词正文**。
- **顺手的编辑体验**：全站统一主题下拉框、Portal 群友选择器（带头像/群名片/OpenID 检索）与底部悬浮保存确认栏。

### 2. 多机器人管理与严格群聊隔离
- **彻底隔离**：单进程可同时运行多个 QQ 机器人，各 Bot 拥有独立工作目录（`<workspace>/bots/<botId>`）、独立白名单、独立配置档与数据隔离。
- **新群默认严谨隔离（`strict`）**：新放行群聊默认只读写本群专属记忆与知识，不读取全机公共记忆和全局常驻梗；存量群可在「群聊与私聊」按群灵活切换 `strict` / `shared`。
- **分群群友防串群**：群友档案按 Bot 共享、经 `member_groups` 严格按群过滤，召回时只匹配当前群成员并忽略撞机器人名字的别名，杜绝跨群串人。

### 3. QQ 官方 API v2 深度适配
- **群名片与群信息同步**：自动提取并按群独立存储群名片（`member_nickname`）与私聊昵称/头像；支持自动与一键拉取 QQ 真实群名、简介、人数与群主（仅补空备注，绝不覆盖手填名称）。
- **群主 / 群管身份识别**：自动记录群内身份（`owner` / `admin` / `member`），在群聊发言标签 `[昵称 · 群主/群管]`、群历史、`【群友】` 召回和 `qqbot:env` 中清晰体现（严格仅作聊天认知，绝不自动授予 Bot 后台管理员权限）。
- **自然群聊交互**：被动回复窗口支持 60 分钟 / 50 次（非管理员群自动降级）；明确区分 `[直接对话]` 与 `[群聊旁听 · 可选插话]`，旁听无话可接时支持 `[NO_REPLY]` 静默跳过；完整还原 QQ 卡片、合并转发与嵌套引用。

### 4. 长期记忆、知识库与群日报
- **记忆与知识库**：SQLite + FTS5 全文检索 + 可选向量语义重排，支持自动/手动提炼记忆与单条修改回滚保护；知识库支持文本/URL 入库与常驻置顶（高权限写入严格核验真实管理员身份）。
- **群日报与关系增量**：按群定时生成日报并支持 `/daily` 手动补跑，内置纸刊/深色卡片模板并开放纯 HTML/CSS 自定义模板插槽；支持每日按互动证据评估群友关系变化。

### 5. 原生绘图、识图与语音
- **原生绘图与参考形象**：接入 OpenAI 兼容生图/改图接口，支持确认卡片（含参考图拼版预览、GIF 首帧提取与自然语言续改）；支持机器人预设参考形象（Bot 默认 + 配置档覆盖），**无用户附图时也可直接用机器人自己的参考形象创作**；多 Bot 同群严格按草稿归属隔离，互不抢答确认按钮。
- **灵活识图与看头像**：支持主对话模型直接看图（含直看群友头像）或指定独立视觉模型，可按配置档控制头像查看与近期图片回看范围。
- **多引擎语音（TTS / ASR）**：TTS 支持 Edge、MiniMax、MiMo、DeepSeek、百炼、OpenAI 兼容、自定义 HTTP 与本地命令；入站语音支持多引擎 ASR 转写，失败自动回退 QQ 自带识别。

### 6. 工具治理与权限安全
- **按需装载**：发现宿主全部工具与技能，按配置档白名单/黑名单与常驻/按需档位动态挂载，减少无效 Schema 占用。
- **硬边界守卫**：工作区路径围栏、`shell=false` 能力硬上限（不可被白名单绕过）、所有敏感操作均按真实 QQ 发起人 OpenID 核验。

---

## 配置层级与 QQ 命令

### 配置覆盖顺序

```text
生效配置 = 默认值 → 全局设置 → 机器人设置 → 配置档 → 单群/私聊覆盖项
配置档命中 = 精确会话绑定 > 群/私聊类型通配 > 机器人通配 > 默认配置档
```

### 常用 QQ 聊天命令

| 命令 | 说明 | 权限 |
| --- | --- | --- |
| `/help` | 查看命令列表与当前权限状态 | 公开 |
| `/ping` | 连通性测试 | 公开 |
| `/status` | 查看当前回复策略、会话与运行统计 | 公开 |
| `/id` | 查看自己的昵称、OpenID 与管理员状态 | 公开 |
| `/model` | 查看当前会话生效的模型路由 | 公开 |
| `/tools` / `/skills` | 查看当前已开启与未开启的工具 / 技能及原因 | 公开 |
| `/daily [日期\|昨天\|前天]` | 手动生成或补跑本群日报 | 管理员 |
| `/new` `/reset` `/clear` | 开启新会话（清空当前上下文窗口） | 管理员 |
| `/stop` | 中止当前正在生成的回复 | 管理员 |
| `/heal` | 重新核对并挂载当前会话工具 | 管理员 |

> 管理员门控默认开启，名单为空时拒绝所有管理员命令；在「机器人 → 详情」添加你的 OpenID 即可生效。

---

## 数据目录、升级与备份

### 目录结构

```text
<dataDir>/                    默认 ~/.dsh-qqbot/v2
├── buddy.db                  SQLite 主库（配置 / 记忆 / 知识库 / 群友 / 表情 / 日报 / 审计）
├── console-token.txt         控制台登录 token
├── templates/<模板名>/       自定义群日报 HTML 卡片模板
└── tts-media/                TTS 试听与合成音频缓存

<workspaceRoot>/              默认 dsh 启动目录
└── bots/<botId>/             各机器人的独立工作目录（会话、下载媒体与生成产物）
```

### 升级与回退

```bash
# 升级到最新 RC 预发布版
dsh plugin --profile web add dsh-qqbot-buddy@next
# 然后重启 dsh
```

- 数据库迁移在首次启动时自动向前执行（单向不可逆）。
- **升级前务必停服冷备** `<dataDir>`（包含 `buddy.db` 及 WAL 文件）、`<workspaceRoot>/bots` 与宿主 profile 目录；如需回退，请同时恢复备份文件与对应旧版本插件。
- 卸载命令：`dsh plugin --profile web remove dsh-qqbot-buddy`（不会自动删除 `<dataDir>` 和工作区数据）。

---

## 架构概览

```text
QQ 开放平台 (WebSocket / API v2)
        │
        ▼
┌──────────────────────────────────────────────────────────┐
│  DSH 宿主进程                                              │
│                                                          │
│  dsh-qqbot-buddy 插件                                     │
│  ├── qq/        网关、中间件、频率门控、命令、原生绘图确认    │
│  ├── host/      Bot 运行时、Agent 装配、工具守卫、召回与拼合 │
│  ├── core/      SQLite v31、配置档、会话准入、记忆/知识/群友 │
│  ├── reports/   群日报调度、卡片渲染、群友关系评估           │
│  ├── tools/     记忆 / 知识 / 群信息 / 绘图 / 识图 / 语音工具 │
│  ├── console/   独立 HTTP 控制台 + SSE + REST API          │
│  └── client.js  DSH Web 客户端扩展（会话菜单快捷入口）       │
└──────────────────────────────────────────────────────────┘
        │
        ▼
   ~/.dsh-qqbot/v2/buddy.db  +  <workspaceRoot>/bots/<botId>/
```

插件完全通过 DSH 官方服务接口（`agents` / `sessions` / `llm` / `tools` / `systemPrompt` / `skills` / `attachments`）接入，不侵入宿主实现。

---

## 本地开发与测试

```bash
git clone https://github.com/Ethereal-ljq/dsh-qqbot-buddy.git
cd dsh-qqbot-buddy

npm --prefix web ci                         # 安装控制台前端依赖
npm run console:build                       # TypeScript 检查 + Vite 构建（产出 web/dist）
npm run install:local                       # 纯文件副本安装到本机 DSH profile
npm test                                    # 运行本地单元测试
node test/verify-conversation-permissions.mjs  # 全量 P0 回归（1614+ 单测 + DSH RC.3 Agent Loop + 打包升级）
npm run verify:standalone                   # 全新隔离 DSH_HOME 打包与端到端安装验收
```

---

## 延伸文档与已知限制

### 文档索引
- [用户手册](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/USER-GUIDE.md)：安装、控制台详解、配置档、记忆与知识库、备份迁移与排障
- [模型中心说明](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/MODELS-CENTER.md)：LLM / 视觉 / TTS / ASR / 绘图配置说明
- [支持矩阵](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/SUPPORT.md)：已验证的 Node / DSH / QQ SDK 组合与升级边界
- [设计契约](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/DESIGN-v2.md) · [传输层契约](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/TRANSPORT-CONTRACT.md) · [发布指南](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/RELEASE.md)

### 已知限制
- **单连接限制**：QQ 开放平台同一 `appId` 仅允许一条 WebSocket 连接，请勿与其它框架同时运行同一机器人。
- **被动回复额度**：普通群受平台被动回复窗口限制；若机器人开发者为群主/管理员，平台放宽至 60 分钟 / 50 次，主动发消息仍需对应平台权限。
- **模型渠道**：本插件不内置大模型，对话/视觉/生图模型均由 DSH 宿主或用户在模型中心配置的供应商提供。

## 许可证

[MIT](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/LICENSE)
