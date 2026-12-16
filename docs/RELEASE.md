# 发布指南

面向维护者。目标：一次发布从「改完代码」到「npm 上能装、装完能跑」只走一条可复现的路径。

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

[支持矩阵](SUPPORT.md)列出各 host、Node、SDK 和 profile 的实际验证范围。第二个预览版 `1.1.0-alpha.2` 已发布至 `next`。预检使用当前清单版本，验收通过并获准发布前仅供本地核对。

```bash
node scripts/verify-standalone-install.mjs --pack-only --keep --json .work/pack-check.json
```

此模式在独立 HOME 中打包，记录 SHA-256，检查必需文件、排除项、静态资源与升级代码。不会安装依赖、寻找 DSH 或启动实例。加 `--keep` 才会保留报告中的本地包。可用 `--spec` 传入已有本地 .tgz 路径，建议同时传入原报告里的 `--sha256`，避免同名包混用。摘要不符会在安装前停止。预检不能与 registry 规格或 `--skip-boot` 合用，后者会执行真实安装与 dump-config。

### 复用同一份本地包

在仓库根目录执行。只使用自己生成并保留的可信包和报告。以下两步用于已经确定的预览制品，切版前的开发包不进入正式安装验收。

```bash
archive=$(node -p "require('./.work/pack-check.json').meta.tarball")
digest=$(node -p "require('./.work/pack-check.json').meta.sha256")
DSH_BIN="$RC_NODE_MODULES/.bin/dsh" node scripts/verify-standalone-install.mjs \
  --profile web --spec "$archive" --sha256 "$digest" --keep --json .work/preview-install.json
node test/verify-packed-upgrade.mjs "$RC_NODE_MODULES" .work/preview-install.json
```

`RC_NODE_MODULES` 指向独立的 RC.2 或 RC.1 依赖目录。当前适配 RC.2，RC.1 保留为验收基线。新装通过后再执行第二步，保持同一宿主版本。中断或跳过启动的安装报告不可用作成功证据。升级脚本先校验报告与归档摘要，在另一份临时 web profile 中加载同一包，复用新装目录的运行依赖。旧表结构来自本地 Git 标签 `v1.0.0-rc.2`，需要完整标签历史。脚本不接受外部数据库。

准备阶段可将第二步的报告改为 `.work/pack-check.json`。此时复用工作区运行依赖，只证明预检包能加载合成数据、完成迁移和重启。回退仅验证独立备份能由旧版数据库模块重开。全新安装、原宿主恢复与真实消息投递需分别记录。

### 切版后的验收顺序

1. 经维护者决定切版后同步清单、锁文件、变更记录和支持矩阵。预览包新装与升级使用 Node 24.22.3 和 DSH 0.3.0-rc.2，保留 RC.1 的全量与真实 QQ 验收记录。用 `"$RC_NODE_MODULES/.bin/dsh" --version` 确认实际版本。
2. 在干净环境完成下方检查。已保留候选包时采用上方指定本地包的命令，替代再次打包和重复新装。保留该次包及校验和、CLI、SDK 和 profile 信息。临时目录可能含登录凭据，不要上传。不可复用预检报告作为安装结果。
3. 全新安装和升级各用独立临时目录。升级前保存旧宿主、旧插件、profile、会话目录、数据目录与工作区的配套备份，禁用自动连接和实际投递。用同一验收包在隔离副本升级，核对 schema v21、完整性、外键、配置档绑定、会话、知识库、记忆和日报计划。关闭后重新打开，核对旧链接及记录。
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
