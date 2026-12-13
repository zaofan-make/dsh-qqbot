# 通道适配层设计：借用官方 IM 适配器（2026-12-13）

> 状态：**设计稿，未实现**。目标是把「平台连接」外包给 DSH 官方 IM 栈，
> 而会话、扩展、工具保持本插件自研。适用于 QQ 之外的新平台（如飞书）。

## 1. 动机

用户设想：账号页能列出**官方 IM 已连接的账号**，选一个"截胡"，之后
**适配器用官方的、会话与工具用自己的**，中间做桥接和转换。

## 2. 官方 IM 栈实况（2026-12-13 二次调研 + 外部审查校正）

不是四层，是**六层**（实验性，接口仍在动）：

| 层 | 包 | 版本 | 职责 |
| --- | --- | --- | --- |
| 元素/协议运行时 | `cordis-plugin-im-core`（+ `satori-element`） | 5.0.1 | Satori v5 改写版：`ctx.bots`、`satori/receive`、`message`、`Bot.stream()` |
| Markdown 桥接 | `cordis-plugin-im-markdown` | 4.0.1 | Markdown ↔ Element 双向转换，块级稳定路径 ID（飞书卡片 `element_id` 更新用） |
| 平台适配器 | `im-adapter-qq` / `im-adapter-lark` | 4.0.1 | QQ：文本/markdown/被动回复/**流式**（`stream_messages`、`input_mode: replace`）；Lark：WebSocket、卡片交互、入站 markdown |
| 平台无关宿主 | `dsh-im` | 0.2.3-alpha.3 | 入库、`im/message`、**`im/before-send`**、`im/stored`、`im/activity`、`im/reaction`、`ctx.im.outputs`、默认托管会话 |
| 运行期接入 | `dsh-im-connector` + `-connector-qq/lark` + `client-ui-im-connector` | 0.2.3-alpha.4 | **运行期热创建机器人**（Web「插件 → IM 机器人」页扫码/凭据建号、启停），无需重启 profile |
| 一键组合 | `dsh-im-bundle` | 0.2.3-alpha.3 | 把上面整套打包为显式安装的实验性 bundle |

### 2.1 关键接缝

```ts
// im-core
interface Context { satori: Satori; bots: Bot[] & Dict<Bot> }
interface Events {
  'satori/receive'(session: Session): Awaitable<void>
  'message'(session: Session): void            // 广播，拦不住别的监听者
  'interaction/button' | 'select' | 'check'(session: Session): void
}

// dsh-im（装了才有）
interface Events {
  'im/message'(event: ImMessageEvent, next: () => Promise<ImOutcome>): Promise<ImOutcome>  // 瀑布链
  'im/before-send'(...)  'im/stored'(...)  'im/activity'(...)  'im/reaction'(...)
}
```

### 2.2 能力边界（QQ）

`im-adapter-qq` README：**群聊/C2C only、text 或 markdown、被动回复**；
源码已支持**流式**（`stream_messages` + `input_mode:'replace'`），但仍**没有**群管理（踢/禁言/审批/成员）与飞书那套交互卡片。

## 3. 架构（v2：按外部审查修正）

```
官方 im-connector（运行期建号）──► 适配器 ──► im-core(ctx.bots / message)
                                                    │
                                    ┌───────────────┴───────────────┐
                            有 dsh-im：im/message(瀑布, prepend)   无 dsh-im：im-core message
                                    └───────────────┬───────────────┘
                                                    ▼
                                        【共享入站管线】（平台无关）
                                    去重/白名单/引用/@门控/群历史/
                                    debounce/斜杠命令/入站扩展/并发闸
                                                    ▼
                                          现有 SessionManager / 工具 / 扩展
                                                    ▼
                                   ChannelSender（QQ SDK 实现 A / 官方实现 B + caps）
```

### 3.1 账号认领（而不是自己造配网 UI）

- 官方 **im-connector** 已经提供运行期热建号（扫码/凭据），**不要重复实现**
- 我们只做「认领」：读 `ctx.bots` 列出已连账号 → 用户选一个 → 写认领表
- 认领表键：`{ platform, selfId, connectorBotId? }`；`selfId` 在登录完成前可能为空，
  在线事件到达时按 `platform:selfId` 补齐匹配
- ⚠️ 只存稳定键，**不存运行时 Bot 对象**

### 3.2 「截胡」必须双路，否则双 AI 回复（**原方案在此有阻断性错误**）

`im-core` 的 `message` 是**广播事件**：你在 `ctx.on('message')` 里 `return` 只是自己跳过，
**拦不住 dsh-im** —— 它照样把消息路由进官方默认托管会话 ⇒ 同一个群两个 AI 各回一条。

正确做法分两路：

| 宿主形态 | 接缝 | 语义 |
| --- | --- | --- |
| **装了 dsh-im**（`ctx.im` 存在） | `ctx.on('im/message', handler, { prepend: true })` | 命中认领表 ⇒ **消费并返回 handled，不调 `next()`**，彻底阻断默认托管会话；未认领 ⇒ `return next()` 无损放行 |
| **没装 dsh-im**（纯 im-core + 适配器） | `ctx.on('message', handler)` | 此时无竞争方，直接处理即可 |

两条路都只做「判定 + 分流」，真正的处理都走下一节的共享管线。

### 3.3 入站不能直插 `handleInbound`（**第二处阻断**）

`manager.handleInbound()` 只是 SDK 中间件链的**末端**。本插件的能力大头挂在
`setupMiddlewares` 的链上：消息去重、白名单、引用解析、@ 门控、群历史缓冲、
debounce 聚合与冷却、斜杠命令（`/bot-model` `/new` `/help`）、inbound 扩展、并发闸。

绕过去 ⇒ 新平台瞬间变「阉割版」。

**所以 P1 的真正工作是把入站管线平台无关化**：

1. 定义 `InboundEnvelope`（平台无关：`platform / selfId / scope / peerId / senderId / text / media[] / quote / wasMentioned / raw`）
2. 把 `setupMiddlewares` 中**不依赖 QQ SDK** 的部分抽成 `runInboundPipeline(envelope, ctxEnv)`
3. QQ SDK 入口与官方 IM 桥接入口都喂同一个管线；SDK 特有的部分（如被动回复锚点）留在各自的 transport 适配器

### 3.4 平台维度：`platform` 字段与 sessionId 派生

现状：`sessionId = sha256("qqbot:{appId}:{scope}:{peerId}")`，台账/面板都默认只有 QQ。

- 实例配置新增 `platform: 'qq' | 'lark' | ...`，**缺省 `'qq'` 兼容老配置**
- 非 QQ 平台派生前缀改为 `im:{platform}:{selfId}:{scope}:{peerId}`；**QQ 公式一字不动**
- 任何「按 appId 调腾讯接口」的兜底（拉昵称/群名校验）必须先判 `platform === 'qq'`，否则会拿飞书 selfId 打腾讯接口

### 3.5 出站：不是字符串，是元素树

`ChannelSender` 实现 B **不能**把 Markdown 字符串或本地路径直接交给 `bot.sendMessage()`：

- 文本 → 经 `cordis-plugin-im-markdown`（或 Element 构造器）转元素树
- `[MEDIA:kind|src]` → `<img/> / <audio/> / <video/> / <file/>` 元素
- 需确认各适配器对 `file://` 本地路径与远程 URL 的接受方式（可能要先去 `dsh-attachment` 暂存）

### 3.6 引用与被动回复需要「平台透传上下文」

QQ 被动回复依赖 `msg_id`，飞书引用依赖 `<quote id="..."/>`。
`ReplyTarget` 只留一个 `msgId` 字符串不够 ⇒ 预留 `platformRef`（或短期 TTL 缓存原始 session）。

### 3.7 入站转换表（补上 @ 判定）

| 官方侧 | 本插件侧 |
| --- | --- |
| `session.bot.selfId` + `platform` | 实例标识（多实例分流） |
| `message.channel.id` + type | `peerKey`（group / c2c） |
| `message.content`（Element 树） | 文本 + 媒体段 |
| `<at id="..."/>` 节点比对 `bot.selfId` | **`wasMentioned`**（飞书还要兼顾 @所有人）；决定是否剥除前导 `<at>` |
| `message.quote` | 引用短号体系 |
| `session.event.user.id` | `senderOpenid` |

## 4. 风险

| 风险 | 说明 |
| --- | --- |
| **双 AI 回复** | 装了 dsh-im 而只在 im-core 层"截胡" ⇒ 官方默认会话照常回复。必须用 `im/message` + `prepend` |
| **能力缺口** | QQ 适配器无群管理/交互卡片，仅文本/markdown/流式/被动回复；靠 `caps` 降级 |
| **宿主版本** | 本机 0.2.2-rc.3 **没有**这些包；需 0.2.3+/0.3 并装 `dsh-im-bundle` |
| **实验性** | 整套在 `packages/experimental/`，接口会动 |
| **双通道重复** | 同一 bot 若既走官方适配器又走自研 SDK，会收到重复消息；认领表保证「一个 bot 只归一边」 |
| **配置分叉** | 官方 appId/secret 在 im-connector 里，和我们自己的账号配置是两套，UI 要讲清 |

## 5. 路线图（按审查意见调整）

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **P0 Spike** | 在装了 `dsh-im-bundle` 的 0.3 环境：`im/message` + `{prepend:true}` **实测能阻断官方默认会话重复回复**；同时验飞书文本/图片/`<at>` 提取/引用回复/`bot.sendMessage` 实参格式 | 无双回复 + 飞书文本闭环 |
| **P1 双端抽象** | ① 抽 `ChannelSender` + `caps`；② 把 dev/命令/门控/群历史/扩展链抽成**共享入站管线**，QQ SDK 与官方适配器成为平行 transport | QQ 全量回归零差异 |
| **P2 UI 与降级** | 账号页展示 `ctx.bots` 并标注「已被 dsh-im 托管 / 已被本插件接管」；按 `caps` 隐藏非 QQ 的群管与 QQ 专属开关 | 可交付 |

## 6. 已解决的未决问题（2026-12-13 外部审查结论）

| 问题 | 结论 |
| --- | --- |
| 能否运行期热加账号 | **能**：官方 `im-connector` + `client-ui-im-connector` 已做（Web「插件 → IM 机器人」页扫码/凭据建号、启停）。我们**不重复造**，只做认领 |
| QQ 适配器支持按钮/流式吗 | 流式**支持**（`stream_messages` + `input_mode:'replace'`）；交互卡片/群管**仍不支持** ⇒ 维持「QQ 用自研栈」 |
| `platform:selfId` 认领键够吗 | 运行态通常唯一，但登录前 `selfId` 可能未就绪；认领表补 `connectorBotId` 兜底，在线事件到达时补匹配 |
| 飞书群管理要不要进 ChannelSender | **第一版不抽**。QQ 群管与飞书组织架构差异大，先 `caps.groupAdmin=false` 隐藏，等文本/图片/文件/卡片/命令/防抖跑顺再谈 |

## 7. 仍待确认

1. `im/before-send` 能否用于统一改写出站内容（若可以，出站转换可复用它而不是自己包一层）
2. `dsh-attachment` 与 IM 文件暂存的交互（本地路径必须先暂存还是可直接传）
3. 认领后是否需要调用 dsh-im 的 `ctx.im.sessions.reset` 清理官方已建会话
4. `im-connector-qq` 与我们自研 SDK 的 QQ 凭据是否可共存（同一 appId 双连会不会被平台踢）

## 8. 结论

- **可行**，路线不变：官方栈吃新平台，QQ 保持自研。
- 但**必须纠正两处架构**：① 截胡走 `im/message` + `prepend`（不是 im-core 的 message）；② 入站走共享管线（不是直插 `handleInbound`）。
- 真正的工作量在 **入站管线平台无关化** 与 **出站 Element 化**，不在"连接"本身。
