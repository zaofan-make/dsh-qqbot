# 通道适配层设计：借用官方 IM 适配器

> 状态：**设计稿 v3，未实现**（2026-12-13，经两轮外部审查校正）。
> 目标：平台连接交给 DSH 官方 IM 栈，会话/扩展/工具保持本插件自研。
> 适用范围：QQ 之外的新平台（首选飞书）。

## 1. 动机

账号页能列出**官方 IM 已连接的账号**，选一个「认领」，之后适配器用官方的、
会话与工具用自己的，中间做桥接与转换。

## 2. 官方 IM 栈实况（六层，实验性）

| 层 | 包 | 版本 | 职责 |
| --- | --- | --- | --- |
| 元素/协议运行时 | `cordis-plugin-im-core`(+`satori-element`) | 5.0.1 | `ctx.bots`、`satori/receive`、`message`、`Bot.stream()` |
| Markdown 桥接 | `cordis-plugin-im-markdown` | 4.0.1 | Markdown ↔ Element；块级稳定路径 ID |
| 平台适配器 | `im-adapter-qq` / `im-adapter-lark` | 4.0.1 | QQ：文本/markdown/被动回复/**流式**；Lark：WebSocket、卡片交互、入站 markdown |
| 平台无关宿主 | `dsh-im` | 0.2.3-alpha.3 | 入库、`im/message`、`im/before-send`、`im/stored`、`im/activity`、`im/reaction`、`ctx.im.outputs`、默认托管会话 |
| 运行期接入 | `dsh-im-connector` + `-connector-qq/lark` + `client-ui-im-connector` | 0.2.3-alpha.4 | **运行期热建号**（Web「插件 → IM 机器人」页扫码/凭据、启停），无需重启 |
| 一键组合 | `dsh-im-bundle` | 0.2.3-alpha.3 | 上面整套打成一个显式安装的实验性 bundle |

### 2.1 关键接缝

```ts
// im-core
interface Context { satori: Satori; bots: Bot[] & Dict<Bot> }
interface Events {
  'message'(session: Session): void                 // 广播：return 拦不住别的监听者
  'interaction/button' | 'select' | 'check'(session: Session): void
}

// dsh-im（装了才有）
' im/message'(event: ImMessageEvent, next): Promise<ImOutcome>   // 瀑布链
'im/before-send'(outgoing: ImOutgoing, next): Promise<void>       // 只管 dsh-im 自己的发送
```

`ImMessageEvent` 提供 `message` / `source` / `bot`，以及 **`reply()` / `send()`** ——
后两者走 dsh-im 的发送与回执记录（见 §3.6）。

### 2.2 准入门槛（**容易踩死的坑**）

dsh-im README 原文：**“Messages from chats that match no rule are neither stored nor emitted.”**

`config.sources` 决定哪些聊天被接纳；`im-connector` 建号时通过 `sources.provide` 注入规则。
若用户在官方页只连了账号、没把目标群/私聊纳入准入 ⇒ **`im/message` 根本不触发**，
表现为「认领成功但收不到消息」。

→ 认领 UI 必须提示这一步；P0 要实测 im-connector 新建机器人时的默认准入范围。

### 2.3 能力边界（QQ）

`im-adapter-qq`：群聊/C2C、text/markdown、被动回复、**流式**（`stream_messages` + `input_mode:'replace'`）。
**没有**群管理（踢/禁言/审批/成员），也没有飞书那套交互卡片。

## 3. 架构

```
官方 im-connector（运行期建号）──► 适配器 ──► im-core(ctx.bots / message)
                                                  │
                              ┌───────────────────┴────────────────────┐
                        im/message(prepend，始终挂)              im-core message（始终挂）
                              │   派发期：rootCtx.get('im') 存在则让给上游   │
                              │   不存在才由本路处理                        │
                              └───────────────────┬────────────────────┘
                                                  ▼
                                    【共享入站管线】（平台无关业务层）
                              去重/白名单/引用/@门控/群历史/debounce/
                              斜杠命令/入站扩展/并发闸/按 peer 串行
                                                  ▼
                                        现有 SessionManager / 工具 / 扩展
                                                  ▼
                                  ChannelSender（QQ SDK 实现 A / 官方实现 B + caps）
```

### 3.1 账号认领（不重复造配网 UI）

- 官方 **im-connector** 已提供运行期热建号 ⇒ 我们**只做认领**
- 读 `ctx.bots` 列账号 → 用户选一个 → 写认领表
- 认领表：`{ platform, selfId, connectorBotId? }`；登录完成前 `selfId` 可能为空，
  在线事件到达后按 `platform:selfId` 补匹配
- **QQ 同 appId 互斥（硬约束）**：`im-connector-qq` 与自研 SDK 同时连同一账号，
  会被 QQ 网关互相踢下线 ⇒ 账号页拿 `qq:${selfId}` 与自研实例 appId 做碰撞检查，
  重合即标红、禁止同时启用/认领
- 只存稳定键，**不存运行时 Bot 对象**

### 3.2 「截胡」：双路挂载 + 派发期动态仲裁

**不要在启动时 `if (ctx.im)` 二选一** —— dsh-im-bundle 可能晚于本插件挂载，
一次性判断会误判成「没装 dsh-im」，等 dsh-im 就绪后双 AI 回复复活。

正确做法：

```ts
// 1) 始终挂瀑布链（没装 dsh-im 时该事件不触发，零开销）
rootOf(ctx).on('im/message', async (event, next) => {
  if (!claimed(event.message.chat, event.bot)) return next()   // 未认领 → 放行给官方
  await handleFromImMessage(event)                             // 认领 → 消费
  return { kind: 'handled', ... }                              // 不调 next()，阻断官方会话
}, { prepend: true })

// 2) 始终挂 im-core 广播，但派发期实时让流
rootOf(ctx).on('message', async (session) => {
  if (rootOf(ctx).get?.('im')) return        // dsh-im 已就绪 ⇒ 全部交给上层瀑布链
  if (!claimed(session.chat, session.bot)) return
  await handleFromSatoriSession(session)
})
```

两条路都 `rootOf(ctx)` 挂载并收 disposer，随插件卸载释放。

### 3.3 入站管线：只抽业务层，QQ 前置层不动

`manager.handleInbound()` 只是 SDK 中间件链**末端**，直插会绕过去重/白名单/引用/
@ 门控/群历史/debounce/斜杠命令/入站扩展/并发闸 ⇒ 新平台变阉割版。

但**不要一次重写 `setupMiddlewares`**，按依赖切成两层：

| 层 | 内容 | 处理 |
| --- | --- | --- |
| **QQ 专属前置层** | `faceTagResolver`、`quoteRef`、`prefetchQuoteImages`、`attachmentProcessor`、`contentSanitizer`、`envelopeFormatter`（强绑 SDK 的 `MiddlewareContext`） | **留在 QQ 入口，P1 不动** |
| **平台无关业务层** | 按 peer 串行闸、去重、白名单、`attributionLedger`、`historyRecorder`、`ext-inbound`、`debounceLayer`、斜杠命令分发、`concurrencyGuard` | 抽成 `runInboundPipeline(envelope, env)`，两个 transport 共用 |

`InboundEnvelope`（平台无关）：`platform / selfId / scope / peerId / senderId / text /
media[] / quote / wasMentioned / platformRef / raw`。

### 3.4 平台维度与 sessionId 派生

- 实例配置加 `platform: 'qq' | 'lark' | ...`，**缺省 `'qq'` 兼容老配置**
- 非 QQ：`im:{platform}:{selfId}:{scope}:{peerId}`；**QQ 公式 `qqbot:{appId}:...` 一字不动**
- 任何「按 appId 调腾讯接口」的兜底（昵称/群名校验）先判 `platform === 'qq'`

### 3.5 出站：Element 树 + ChannelSender

- **不要用 `im/before-send` 承接我们的出站转换**：它只拦 dsh-im 自己的 `ImOutgoing`，
  直发 `bot.sendMessage()` 不触发，且会把未认领官方 bot 的出站也卷进来。
  转换内聚在 `ChannelSender` 实现 B 内部。
- 文本 → 经 `im-markdown` 或 Element 构造器转元素树；
  `[MEDIA:kind|src]` → `<img/> / <audio/> / <video/> / <file/>`
- 本地路径 vs 远程 URL 的接受度、是否需要先经 dsh-im 暂存 ⇒ **P0 实测**
- `dsh-attachment` 不暴露给业务，包在 `sendMedia()` 内部

### 3.6 引用与被动回复

- `ReplyTarget` 预留 `platformRef`（原始 session / referrer，短期 TTL 缓存），光有 `msgId` 不够
- **走 dsh-im 路径时优先用 `ImMessageEvent.reply()` / `send()`**：它们会记录发送回执，
  引用/话题语义由 dsh-im 处理；直连 `bot.sendMessage()` 则绕开回执
  ⇒ 群友引用机器人回复可能查不到原文（**P0 必须实测这一点**）
- **不要自动 `ctx.im.sessions.reset()`**：`prepend` 拦截命中即阻断新消息进入官方会话；
  保留旧会话可保住历史，且取消认领能无缝退回

### 3.7 两个转换器（入参形状不同，不能共用一张表）

```ts
fromImMessageEvent(ev: ImMessageEvent): InboundEnvelope   // dsh-im 路径
fromSatoriSession(session: Session): InboundEnvelope      // 纯 im-core 兜底
```

两者都输出同一个 `InboundEnvelope`。键体系对照：

| dsh-im | 本插件 | 备注 |
| --- | --- | --- |
| `${platform}:${selfId}`（如 `lark:cli_xxx`） | 实例标识 | 与我们 `platform:selfId` 认领键天然对齐 |
| `${bot}|${chat}`（ImChatKey） | `peerKey` | |
| `${bot}|${message}`（ImMessageKey） | 去重键 / 引用键 | |
| `message.content`（Element 树） | 文本 + 媒体段 | |
| `<at id="..."/>` 比对 `bot.selfId` | **`wasMentioned`** | 飞书还要兼顾 @所有人；决定是否剥前导 `<at>` |
| `message.quote` | 引用短号 | |
| `sender.id` | `senderOpenid` | |

## 4. 风险

| 风险 | 说明 |
| --- | --- |
| **启动顺序竞态** | 启动期静态 `if (ctx.im)` 会误判；必须双路挂载 + 派发期 `rootCtx.get('im')` 动态让流 |
| **官方准入前置** | 未命中 `sources` 的聊天既不存储也不派发 `im/message`；必须在认领 UI 提示放行 |
| **双 AI 回复** | 只在 im-core 层截胡拦不住 dsh-im；必须 `im/message` + `prepend` |
| **交互事件另走** | 飞书卡片点击走 `im/button` / `interaction/button`，与 `im/message` 分离；不接管时要写明边界（否则点旧卡片仍触发官方回调） |
| **QQ 双连互斥** | 同一 appId 双连会被网关互踢 ⇒ 认领表做碰撞检查并标红 |
| **能力缺口** | QQ 适配器无群管理/交互卡片；靠 `caps` 降级 |
| **宿主版本** | 本机 0.2.2-rc.3 无这些包；需 0.2.3+/0.3 + `dsh-im-bundle` |
| **实验性** | 整套在 `packages/experimental/`，接口会动 |
| **配置分叉** | 官方 appId/secret 在 im-connector，我们账号配置是另一套，UI 要讲清 |

## 5. 路线图

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **P0 Spike** | 在装了 `dsh-im-bundle` 的 0.3 环境：① `im/message` + `prepend` 实测**能阻断**官方默认会话重复回复；② 飞书文本/图片/`<at>` 提取；③ 引用回复：让真人引用机器人某条回复，验证直连 `bot.sendMessage()` 与 `event.reply()` 各自的可查性 | 无双回复 + 飞书文本闭环 + 引用结论明确 |
| **P1 双端抽象** | ① 抽 `ChannelSender` + `caps`；② 把**业务层**（按 peer 串行闸、去重、白名单、历史、debounce、命令分发、`ext-inbound`、并发闸）抽成 `runInboundPipeline`；③ **QQ 专属前置层保持原位** | QQ 全量回归零差异 |
| **P2 UI 与降级** | 账号页展示 `ctx.bots`，标注「已被 dsh-im 托管 / 已被本插件接管」；QQ 同 appId 冲突标红；按 `caps` 隐藏非 QQ 的群管与 QQ 专属开关 | 可交付 |

## 6. 已确认结论（两轮外部审查）

| 问题 | 结论 |
| --- | --- |
| 能否运行期热加账号 | **能**，官方 `im-connector` 已做；我们只认领 |
| QQ 适配器支持按钮/流式 | 流式**支持**；交互卡片/群管**不支持** ⇒ QQ 维持自研栈 |
| `platform:selfId` 够不够 | 运行态唯一，但登录前可能空 ⇒ 补 `connectorBotId` 兜底 |
| 飞书群管理进 `ChannelSender` | **第一版不抽**，`caps.groupAdmin=false` 先隐藏 |
| 能否用 `im/before-send` 做统一出站改写 | **不建议**：只覆盖 dsh-im 自己的发送，且会卷入未认领的官方出站 |
| `dsh-attachment` 怎么接 | 不暴露给业务，包在 `sendMedia()` 平台实现内；P0 测 `file://` 与远程 URL 接受度 |
| 认领后要不要清官方会话 | **不要自动 reset**；保留历史、支持无缝退回 |
| 同一 appId 双连 | **绝对不行**，网关互踢 ⇒ 认领表做碰撞校验 |

## 7. 仍待确认

1. im-connector 新建机器人时的**默认准入范围**是什么（决定认领后是否还要用户手动放行）
2. 能否/是否要注册通配 `source` 来绕开官方准入（若用户就想只用本插件白名单）
3. `dsh-attachment` 与 IM 文件暂存的边界（本地路径是否必须先暂存）
4. 飞书卡片交互若暂不接管，`im/button` 的旧回调是否会被官方会话继续处理

## 8. 结论

- **可行**，路线不变：官方栈吃新平台，QQ 保持自研。
- 三处必须按本稿执行：① 双路挂载 + 派发期仲裁（防启动顺序竞态）；② 认领前确认官方准入；③ 入站只抽业务层、QQ 前置层不动。
- 真正的工作量在 **入站管线平台无关化** 与 **出站 Element 化**，不在连接本身。
