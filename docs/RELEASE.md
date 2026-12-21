# 发布指南

面向维护者。目标：一次发布从「改完代码」到「npm 上能装、装完能跑」只走一条可复现的路径。

**1.1.0-alpha.4 候选升级**　本地候选尚未发布，首次可写启动会升级到 v28。按[回合身份与撤权验收](PLAN-conversation-permissions.md#p31-回合身份与撤权)核对制品、前后端和打包升级。升级前先停止接收入站并排空旧队列。旧版未标记 QQ 来源，无法在恢复时识别其发起人。所有共享同库的进程都需停写，首次打开前备份旧插件、`web/dist`、宿主配置、数据目录、工作区和 DSH 会话。WAL 模式下要取得一致库副本，不能只复制主文件。候选含原管理员名单和会话标识，备份按敏感数据保管。

**旧配置预检**　在隔离副本上核对启动配置与库内全局准入覆盖项，分别核实群聊、私聊的生效模式及名单。恢复后如果覆盖项缺失，程序可能回落到更宽的启动值。确认正确库、白名单、管理员和会话映射后再放行入站。旧工具页可能在拆分读写能力后留下 `tools.capabilities.workspace = null`。工作区只在存在布尔型读或写开关时忽略这个清除标记，保留原有实际权限。无需手改旧库。其他非法开关仍须排查。

**P6 原生绘图切换**　[结果回传与续答](PLAN-async-tool-results.md)沿用 v28。升级前逐档检查 `imagegen.postComment`，未显式配置时默认关闭。原有 `random`、`always` 会改用主会话模型、上下文和成品图，可能改变用量和接收图片的服务商。如需暂停，在升级前设置 `off`。开启拼版或需要 GIF 首帧时，从目标插件目录验证可选依赖 `sharp` 能实际加载。切换前排空在途绘图，重连后旧草稿、短期结果和成品回执不恢复，已入箱的历史按原会话保留。回退时先关续答，保留 P5 额度记录。

**额度和授权回退**　按 [P5 增强](PLAN-conversation-permissions.md#p5-增强)在副本复验角色拒绝、批量冲突、双进程预占和跨日核对。v28 不自动设置额度。切换前排空绘图，确认所有共享进程已升级。暂停绘图后可从控制台移除上限，已计费和未知记录应保留。若必须恢复旧备份，先独立保存升级后的完整副本和未结算清单，核对新增扣费、撤权与未知投递。旧库没有这段去重记录，禁止自动重放或继续放行未核对的绘图。

**资料隔离单独验收**　按 [P4 数据隔离](PLAN-conversation-permissions.md#p4-数据隔离)在副本核对文档、分块、FTS、头像关联及空归属。v27 会重建知识和成员表及关联表，预留数据库副本与 WAL 所需空间。升级默认只保留原共享方式。严格模式需逐台预览并明确确认。出现错误时暂停读写，核对共享进程、未分配资料、旧历史和工作目录，不能通过降级或直接改库恢复宽范围共享。完整备份回退前另行核对新增资料、撤权及送达记录，保留送达结果未知的标记。

同版本准备前可清除候选，准备期间可取消。试切时核实同库全部进程和动态资源，先暂停一台，再排空并确认。切换后只有来源和规则未再变动且校验通过时允许直接回切。出现后续收紧时先暂停并核实变更，避免回退扩大权限。若要回退到 v25 或更早版本，停掉全部写进程，另存升级后数据，恢复原制品和配套备份。核对期间新增的撤权、封禁、会话和日报送达，必要时先补录再恢复接入。禁止修改 `user_version` 或让旧程序直接打开新版库。

**共享库核对**　新进程每 4 秒上报权限修订与排空状态，超过 20 秒未更新显示超时。同主机、同 PID 命名空间内已确认退出的进程不再计入，同库其他进程版本不符、未排空或未加载时停止切换。回执不能发现未登记的旧进程，也不能证明 QQ 网关已加载新白名单。操作前核查服务清单，操作后分别核对每台进程的回执、网关加载状态、代表会话和其他机器人。出现异常先暂停并查明原因。不要通过删除回执绕过核对。

## 0. 版本与通道

| 阶段 | 版本号 | npm 标签 | 安装命令 |
| --- | --- | --- | --- |
| 已有升级基线 | `1.0.0-rc.2` | 升级与回退时固定具体版本 | `dsh plugin add dsh-qqbot-buddy@1.0.0-rc.2` |
| 1.1.0 预发布计划 | `1.1.0-alpha.N`、`1.1.0-rc.N` | 通过预览验收后发到 `next` | 发布后用 `dsh plugin add dsh-qqbot-buddy@next` |
| 目标稳定版 | `1.1.0` | `latest` | `dsh plugin add dsh-qqbot-buddy` |

- `package.json` 里的 `publishConfig.tag` 固定为 `next`：`npm publish` 先只动 `next`，**不会**误伤 `latest`。
  正式版跑完 §4 的验收后再提升：`npm dist-tag add dsh-qqbot-buddy@<版本> latest`。
  这样 `latest` 恒等于「验证过的最新版」，`next` 用来放刚发布还没验收的构建。
- `engines.dsh` 是兼容契约：改了依赖的宿主能力就同步改这个范围，dsh 会在加载前校验并给出可读的拒绝信息。
- **分支**：`v2` 是仓库默认分支与唯一开发线；v1 线已归档为 `v1-legacy` 分支 + `v1-archive` 标签（只读）。
  发布提交与 tag 都推到 `v2`。
- 版本号只在 `package.json` 里维护；`lib/version.js` 运行时读它，控制台和 `/api/state` 的版本号随之变化。

## 预览包准备与升级核对

[支持矩阵](SUPPORT.md)列出各 host、Node、SDK 和 profile 的实际验证范围。第二个预览版 `1.1.0-alpha.2` 已发布至 `next`。第三个预览版 `1.1.0-alpha.3` 仅通过 GitHub 预发布，附经验证的本地归档。跳过下文 npm 发布和标签变更。

```bash
node scripts/verify-standalone-install.mjs --pack-only --keep --json .work/pack-check.json
```

此模式在独立 HOME 中打包，记录 SHA-256，检查必需文件、排除项、静态资源与升级代码。不会安装依赖、寻找 DSH 或启动实例。加 `--keep` 才会保留报告中的本地包。可用 `--spec` 传入已有本地 .tgz 路径，建议同时传入原报告里的 `--sha256`，避免同名包混用。摘要不符会在安装前停止。预检不能与 registry 规格或 `--skip-boot` 合用，后者会执行真实安装与 dump-config。

### 复用同一份本地包

在仓库根目录执行。只使用自己生成并保留的可信包和报告。以下步骤用于已经确定的预览制品。需要拼版或 GIF 时，用全新安装目录里的插件验证图片处理，避免工作区依赖掩盖缺失的模块。新装目录应位于仓库之外。

```bash
archive=$(node -p "require('./.work/pack-check.json').meta.tarball")
digest=$(node -p "require('./.work/pack-check.json').meta.sha256")
DSH_BIN="$RC_NODE_MODULES/.bin/dsh" node scripts/verify-standalone-install.mjs \
  --profile web --spec "$archive" --sha256 "$digest" --keep --json .work/preview-install.json
installed=$(node -p "require('./.work/preview-install.json').meta.root")
node test/verify-image-preview.mjs "$installed/home/.dsh/profiles/web/node_modules/dsh-qqbot-buddy"
node test/verify-packed-upgrade.mjs "$RC_NODE_MODULES" .work/preview-install.json
```

`RC_NODE_MODULES` 指向独立的 DSH 0.3.x 依赖目录（从 0.3.0-rc.1 起）。新装通过后再执行第二步，保持同一宿主版本。中断或跳过启动的安装报告不可用作成功证据。升级脚本先校验报告与归档摘要，在另一份临时 web profile 中加载同一包，复用新装目录的运行依赖。旧表结构来自本地 Git 标签 `v1.0.0-rc.2`，需要完整标签历史。脚本不接受外部数据库。

准备阶段可将第二步的报告改为 `.work/pack-check.json`。此时复用工作区运行依赖，只证明预检包能加载合成数据、完成迁移和重启。回退仅验证独立备份能由旧版数据库模块重开。全新安装、原宿主恢复与真实消息投递需分别记录。

### 切版后的验收顺序

1. 经维护者决定切版后同步清单、锁文件、变更记录和支持矩阵。预览包新装与升级使用[支持矩阵](SUPPORT.md)中本次目标宿主及对应的 Node 版本，保留历史全量与真实 QQ 验收记录。用 `"$RC_NODE_MODULES/.bin/dsh" --version` 确认实际版本。
2. 在干净环境完成下方检查。已保留候选包时采用上方指定本地包的命令，替代再次打包和重复新装。保留该次包及校验和、CLI、SDK 和 profile 信息。临时目录可能含登录凭据，不要上传。不可复用预检报告作为安装结果。
3. 全新安装和升级各用独立临时目录。升级前保存旧宿主、旧插件、profile、会话目录、数据目录与工作区的配套备份，禁用自动连接和实际投递。用同一验收包在隔离副本升级，核对目标 schema（已发布 alpha.3 为 v23，P2 为 v24，P3.1 为 v25，P3.2 为 v26，P4 为 v27，P5 为 v28）、形象和头像隔离、完整性、外键、配置档绑定、会话、知识库、记忆和日报计划。关闭后重新打开，核对旧链接及记录。
4. 回退演练使用原版本和原备份，单独保留升级后新增的日报记录。逐群核对业务日和送达状态，避免重复补发。标签 v14 合成库与存量 v18 脱敏结构副本是两项独立证据。只有迁移、日报存储或演练输入变化时才重跑对应专项。禁止对在线库运行演练。
5. 发布时核对实际制品与验收包一致。应用层或打包输入变化需重验影响项。真实 QQ 联调另行约定，隔离测试账号与生产实例严格分开。

## 1. 发布前检查（缺一不可）

```bash
# 1) 控制台前端必须重新构建，dist 是随包发布的产物
npm run console:build

# 2) 单元测试（会顺带校验发布包清单、README 链接）
npm test

# 3) 独立环境安装验收：npm pack → 全新 DSH_HOME → 起实例 → 控制台 + dsh Web 全链路
npm run verify:standalone

# 4) 看会打进包里的文件（有没有多带测试、少带 dist / 模板）
npm pack --dry-run
```

`verify:standalone` 的常用参数：

```bash
node scripts/verify-standalone-install.mjs --keep                 # 保留临时目录，方便看日志
node scripts/verify-standalone-install.mjs --skip-boot            # 只验包内容与安装（不启动）
node scripts/verify-standalone-install.mjs --spec dsh-qqbot-buddy@next   # 验收线上 npm 包
node scripts/verify-standalone-install.mjs --root /tmp/my-check --console-port 6300 --web-port 3400
```

它做了什么（也是「独立安装」的定义）：

1. 用隔离的 `HOME`（npm / pnpm 缓存与 store 都在临时目录）`npm pack` 出发布包；
2. 校验包内容：必需文件齐全、不含 `test/` 与源码依赖、`web/dist` 与仓库当前构建一致、自带模板示例；
3. 在全新 `DSH_HOME` 里执行 `dsh plugin --profile web add <tarball>`（用户真实安装路径），
   校验 profile 自动登记 bundle、运行期依赖（`ws` / `qrcode` / `@tencent-connect/qqbot-nodejs`）装好；
4. `--dump-config` 校验插件与 agent preset 进树、没有兼容性告警；
5. 起一个隔离实例（独立 dataDir / workspaceRoot / 端口），验证控制台鉴权、`/api/state`、工具发现、配置档读写、
   首页静态资产来自安装包、`/qqbot-dashboard` 302 跳转、dsh Web boot 图里带客户端半；
6. 报告默认写到 `<root>/standalone-report.json`（跑完会清理临时目录，要留证据就用 `--json <文件>`），全绿才算通过。

## 2. 文档与截图

发布前确认：

- `README.md` 里的版本号、安装命令、功能表都是当期状态；**README 不内嵌图片**（npm 页面保持纯文本），
  截图统一放在 `docs/SCREENSHOTS.md` 用相对路径引用，两处都由 `test/package-manifest.test.js` 校验。
- `CHANGELOG.md` 补上本版本条目（新增 / 改进 / 修复 / 打包）。
- 文档改动同步 `docs/USER-GUIDE.md` 对应章节（安装、升级、排障）。

在仓库根目录用独立临时控制台重拍开发版示例。脚本仅使用合成数据与禁用的机器人。指定尚不存在的输出目录，检查图片未显示凭据后再同步到 `docs/images/` 和 [截图索引](https://github.com/Ethereal-ljq/dsh-qqbot-buddy/blob/v2/docs/SCREENSHOTS.md)。

```bash
node test/capture-rc-console.mjs /path/to/playwright/index.mjs /path/to/chromium /tmp/buddy-new-shots
```

## 3. 提交、打标签、发布

```bash
# 版本号已在验收前确定。检查本次已暂存的文件
git diff --cached --stat
git commit -m "chore(release): <版本>"
git tag v<版本>
git push origin v2 refs/tags/v<版本>

# 仅在获准发布后执行。使用上文已通过新装和升级的同一份本地包
echo "$digest  $archive" | sha256sum --check - && npm publish "$archive" --tag next
```

直接发布归档时不要依赖工作区的 `prepublishOnly`。单元测试与独立安装验收应在发布前完成。若包内文件有变更，重新生成归档并按影响范围复验。

> `npm publish` 的输出会写 `with tag latest`，那是 npm 的配置层默认值，**不代表实际发到的标签**：
> 真正写进 registry 的 dist-tag 来自 `publishConfig.tag`（npm 11 已用本地假 registry 抓 PUT 请求验证过：
> `"dist-tags": {"next": "1.0.0-alpha.6"}`）。想自己复核可以起一个本地假 registry 抓包：
>
> ```bash
> npm publish --ignore-scripts --registry http://127.0.0.1:4873/ --//127.0.0.1:4873/:_authToken=fake
> ```

## 4. 发布后验证

```bash
npm view dsh-qqbot-buddy dist-tags --json          # next 是否指向新版本
npm view dsh-qqbot-buddy version engines --json    # 元数据是否带上

# 用安装器干跑一遍（不写盘）
npx -y --package=dsh-qqbot-buddy@next dsh-qqbot-buddy-install --dry-run

# 端到端：直接验收 npm 上的包（会真的装进临时 DSH_HOME）
node scripts/verify-standalone-install.mjs --spec dsh-qqbot-buddy@next
```

### 发布后立刻装到别人的 profile 会踩的坑（实测）

1. **registry 有传播延迟**：`npm publish` 返回成功后，packument 里要过 1–3 分钟才出现新版本
   （输出里的「Your package is being processed」就是这件事）。着急装就用精确版本号。
2. **pnpm 会缓存整个包的元数据**：缓存命中时 `pnpm add dsh-qqbot-buddy@<新版本>` 会报
   `ERR_PNPM_NO_MATCHING_VERSION`，还提示「latest is 1.0.0-alpha.0」——那是旧快照。
   删掉该包的缓存文件再装即可：
   `rm ~/.cache/pnpm/v11/metadata/https%3A+registry.npmjs.org/dsh-qqbot-buddy.jsonl`
   （也可等缓存自然过期，或加 `--prefer-online`）。
3. **pnpm 的供应链策略会拦住「太新」的版本**：`minimumReleaseAge` 默认给新发布包一段隔离期，
   拦截时输出 `✗ Lockfile failed supply-chain policy check`。在目标 profile 的
   `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 里加上 `dsh-qqbot-buddy@<版本>` 再装
   （pnpm 平时会自己追加，非交互模式失败时就要手加）。
4. **`pnpm add` 会顺手清理 profile 里没写进 `package.json` 的残留包**（extraneous）：
   装完会看到一串 `-` 的删除日志。这些包本来就不受 dsh 管理，但最好看一眼有没有误伤。

仅正式版全部通过后才提升为 `latest`（普通安装就能拿到）：

```bash
npm dist-tag add dsh-qqbot-buddy@<版本> latest
npm view dsh-qqbot-buddy dist-tags --json     # latest 与 next 应指向同一版本
npm view dsh-qqbot-buddy version              # 不带标签时解析到的版本
```

最后在 GitHub 上写 Release：摘要用 CHANGELOG 的对应小节，附安装命令与兼容范围。

## 5. 回滚与补救

| 情况 | 处理 |
| --- | --- |
| 只是标错了标签 | `npm dist-tag add dsh-qqbot-buddy@<正确版本> next` |
| 版本有问题但已发布 | `npm deprecate dsh-qqbot-buddy@<版本> "原因，请升级到 @next 的最新版本"`，然后尽快发修复版 |
| 用户已升级、数据库已迁移 | 迁移是向前单向的：让用户回滚前先恢复发布前备份（`<dataDir>` + `<workspace>/bots`） |
| 需要摘掉某个 dist-tag | `npm dist-tag rm dsh-qqbot-buddy next` 后重新指向正确版本 |

npm 不支持删除已发布版本（24 小时内可 unpublish，但不要依赖它），所以**发布前的独立安装验收是唯一的防线**。

## 6. 切稳定版

```bash
npm version 1.1.0 --no-git-tag-version
npm test && npm run verify:standalone
npm publish                     # 先发 next
npm dist-tag add dsh-qqbot-buddy@1.1.0 latest   # 验收后再提升
```

同时更新：

- 保留 `publishConfig.tag` 为 `next`，验收后单独调整正式版标签。
- README「快速开始」与用户手册里的安装命令去掉 `@next`；
- `engines.dsh` 按稳定版 dsh 的实际兼容范围重写。

## 7. 常见问题

- **`dsh plugin add` 报 pnpm 找不到**：dsh 的插件管理依赖 pnpm，先 `npm i -g pnpm` 或在 PATH 里提供。
- **装完 dsh 说插件 incompatible**：`engines.dsh` 与运行中的 dsh 版本不匹配；
  请选用支持矩阵内匹配的宿主与插件版本。
- **控制台白屏 / 样式错乱**：多半是 `web/dist` 没重新构建就打包了；`npm run console:build` 后重新 `npm pack`。
- **独立安装验收里 `dsh Web 401`**：那是测试脚本没带 cookie 跟着 302 走；脚本已用自带 cookie jar 处理，
  手工验证时用宿主本次启动提供的登录链接。控制台按钮只打开公开地址。
