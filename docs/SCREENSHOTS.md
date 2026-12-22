# 控制台界面预览（1.1.0-rc.1）

以下截图全部摄于 **`1.1.0-rc.1`** 真实 Chromium 控制台，采用脱敏演示数据（未连接真实 QQ 或外部账号，不含任何凭据）。桌面视口 `1440 × 900`，手机视口 `390 × 844`。

---

## 1. 上下文与提示词占比树图（浅色 / 深色双模式 + 点击查看原提示词）

支持在**群聊详情 / 机器人上下文 / 提示词预览**三处查看各模块占比与真实 Prompt Cache 命中率；点击任意色块或明细条即可就地展开查看该段实际提示词正文并一键复制。

### 浅色模式

![上下文与提示词占比树图（浅色模式，点击展开群友画像实际提示词）](images/rc-treemap-light.png)

### 深色模式

![上下文与提示词占比树图（深色模式，点击展开群友画像实际提示词）](images/rc-treemap-dark.png)

---

## 2. 群聊与私聊工作台（0 秒热生效）

按机器人独立管理群聊 / 私聊白名单与最近被拦记录，支持自动同步 QQ 真实群名、单群严格隔离（`strict`）、绑定独立配置档与群管理员。

![群聊与私聊独立工作台](images/rc-conversations.png)

---

## 3. 群友库（分群名片与群主 / 群管身份）

同一机器人下共享群友档案与头像，按群独立记录群名片（`member_nickname`）和 QQ 群主 / 群管身份，支持按群筛选与快速搜索。

![群友库与群主群管身份徽章](images/rc-members.png)

---

## 4. 运行总览与配置档

### 暮色山谷总览

![浅色运行总览与待处理访问拦截卡片](images/rc-overview.png)

### 配置档

![配置档分组编辑区](images/rc-profiles.png)

---

## 5. 定时任务（桌面浅色 + 手机深色）

![桌面定时任务与群日报计划](images/rc-tasks.png)

![深色手机视图中的群日报计划](images/rc-tasks-mobile.png)

---

## 6. 知识库与记忆库（深色模式）

![知识库文档列表](images/rc-knowledge.png)

![深色记忆库与检索验证](images/rc-memory.png)

---

## 历史界面参考

下列截图来自早期版本，保留用于功能对照：

- [提示词预览](images/console-prompt-preview.png) · [工具与技能](images/console-tools.png) · [模型中心](images/console-models.png) · [语音设置](images/console-models-voice.png)
- [日报模板](images/console-reports-templates.png) · [深色模板](images/console-reports-dark.png) · [DSH Web 会话菜单](images/dshweb-session-menu-qqbot.png)
- [人格卡](images/console-personas.png) · [表情包](images/console-stickers.png)
