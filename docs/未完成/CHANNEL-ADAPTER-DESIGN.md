# 通道适配层设计：借用官方 IM 适配器

> 状态：**设计稿 v4，未实现**（2026-12-22，已基于本机 DSH `0.3.0-rc.4` 官方源码逐行实核）。
> 目标：平台连接交给 DSH 官方 IM 栈，会话/扩展/工具保持本插件自研。
> 适用范围：QQ 之外的新平台（首选飞书 / Lark）。

## 1. 动机

账号页能列出**官方 IM 已连接的账号**，选一个「认领」，之后适配器用官方的、
会话与工具用自己的，中间做桥接与转换。

### 为什么不只用官方 `dsh-im` 默认托管？（`0.3.0-rc.4` 实测痛点）

官方 `dsh-im` + `im-connector` 的默认托管模型是 **「一个机器人 = 一个共享 DSH 会话」**（`key = im:dispatcher:im-connector:<botId>`，`output = 'none'`）：

| 维度 | 官方默认 `ImDispatcher` | 本插件接管后 |
|---|---|---|
| **会话粒度** | 所有群聊 + 所有私聊**挤在同一个 DSH 会话里**，靠 `<im-chat>` 标头区分 | **按群 / 私聊独立 DSH 会话**（`im:{platform}:{selfId}:{scope}:{peerId}`），天然防串群与隐私泄漏 |
| **出站方式** | `output: 'none'`，完全依赖模型手动调 `im_reply` / `im_send`；**实测模型容易忘调工具导致平台失联**，调完还常多说一句双份总结 | **正文自动出站**，AI 像聊天一样直接说话即可，支持流式/图文/富媒体标记与出站扩展 |
| **群聊能力** | 无防抖聚合、无千群千面守则、无无上下文分段压缩、无表情包图库、无小传/好感度、无反归档与侧边栏自动重排 | **全部继承本插件现有能力**（仅按 `caps` 屏蔽 QQ 专属群管） |
| **跨群协作** | 同会话天然共享，但无法隔离权限与上下文 | 默认隔离，需要跨群/跨会话传话时走现有 `session_list` / `session_wake` 与主人小传 |

## 2. 官方 IM 栈实况（DSH `0.3.0-rc.4` · `@deepseek-ai/dsh-im-bundle` 九组件）

| 层 | 包 / id | 职责 |
| --- | --- | --- |
| HTTP 隔离层 | `@deepseek-ai/cordis-plugin-http`（`im-http`） | 仅做 `isolate: { http: im }`（120s 超时 + `satori:` / `file:` 资源拉取） |
| 元素/协议运行时 | `@deepseek-ai/cordis-plugin-im-core`（`im-core`） | `ctx.satori`、`ctx.bots`、`satori/receive`、`message`、`send`、`Bot.stream()` |
| Markdown 桥接 | `@deepseek-ai/cordis-plugin-im-markdown`（`im-markdown`） | GFM Markdown ↔ Element；块级稳定路径 ID |
| 平台无关宿主 | `@deepseek-ai/dsh-im`（`im`） | 持久化入库、`im/message`、`im/send-markdown`、`im/publish`、`im/stored`、`im/button`、`im/reaction`、`ctx.im.sources`、`ctx.im.media`、`ImDispatchers` |
| 官方内置斜杠命令 | `@deepseek-ai/dsh-im-session-commands`（`im-session-commands`） | `/stop` `/clear` `/new` `/status` `/help` 与 passthrough 命令（**以 `prepend: true` 挂在 `im/message` 头部**） |
| 运行期接入层 | `@deepseek-ai/dsh-im-connector`（`im-connector`） | `ctx.imConnector`：热建号、凭据存储、按 bot 注册 `sources.provide`、启停适配器 |
| 平台接入与 UI | `im-connector-lark` / `im-connector-qq` / `im-connector-ui` | 飞书/QQ 扫码或凭据建号、权限就绪检查、Web「机器人」页 |

> **关键实核（服务可见性）**：`im-bundle/cordis.patch.yml` 只隔离了 `isolate: { http: im }`，**并未隔离 `im`、`imConnector`、`satori`、`bots`** —— 本插件从 `rootOf(ctx)` 可直接读写这四个服务。

### 2.1 关键接缝（`0.3.0-rc.4` 源码实况）

```ts
// im-core
interface Context { satori: Satori; bots: Bot[] & Dict<Bot> }
interface Events {
  'message'(session: Session): void                 // 广播：return 拦不住别的监听者
  'interaction/button' | 'select' | 'check'(session: Session): void
}

// dsh-im（装了才有）
interface Context { im: ImService }
interface Events {
  'im/message'(event: ImMessageEvent, next: () => Promise<ImOutcome>): Promise<ImOutcome>        // 瀑布链
  'im/resolve-chat'(request: ImResolveChatRequest, next: () => Promise<ImChat>): Promise<ImChat> // 瀑布链
  'im/send-markdown'(ctx: ImSendMarkdownContext, next: () => Promise<ImSendResult>): Promise<ImSendResult>
  'im/publish'(ctx: ImPublishContext, next: () => Promise<ImPublishResult>): Promise<ImPublishResult>
  'im/button'(event: ImButtonEvent): void           // emit 广播（默认无人消费）
  'im/stored'(message: ImMessage): void
}

// dsh-im-connector（装了才有）
interface Context { imConnector: ImConnector }
// imConnector.list(): ImBot[]         // 全部已建机器人（含离线/启动中），字段含 id/platform/label/appId/satoriId/owner/enabled/access
// imConnector.state(id): ImBotState   // stopped/unavailable/conflict/starting/running(status,avatar)/failed
// imConnector.observe(cb): () => void // 增删改与上下线实时通知
```

- `im/before-send` 在 `0.3.0-rc.4` 中**已移除**，拆为 `im/send-markdown` + `im/publish` 两级 around-waterfall。
- `ImMessageEvent` 提供 `message` / `source` / `bot`，以及 **`reply()` / `send()` / `deliver()`** —— 前两者走 `ctx.im.send()`，自带幂等回执、引用 `<quote>`、被动回复 `referrer` 与超限 `fitLimit` 自动裁剪。

### 2.2 准入门槛与默认范围（源码实核）

`dsh-im` 入站链：`satori/receive` → `admit(sources, bot.id, message)` → 落库 → 派发 `im/message`。未命中任何 `source` 的消息**既不存储也不派发**。

`im-connector` 建号时自动为每个启用的 bot 注册 `im-connector:<botId>` 规则：
- 官方页选 **「所有人」** → `chats: [], users: [], writable: true`（**所有群聊与私聊默认全放行**）；
- 官方页选 **「只回复你」** → `users: [owner], chats: [], writable: true`（非主人消息在进 `im/message` 前即被 `admit()` 丢弃）。

**补救机制**：`ctx.im.sources.list()` 按注册顺序匹配第一条规则。
- 若官方已是「所有人」，无需额外注册 `source`；
- 若官方是「只回复你」但用户希望交由本插件白名单接管，可补充注册一条**不带 `dispatch`** 的 `ctx.im.sources.provide({ id: 'qqbot-claim:' + satoriId, bot: satoriId, writable: true, store: 'all' })`：非主人命中我们这条进 `im/message`，且因无 `dispatch`，就算取消认领也不会错交给官方默认 AI。

### 2.3 能力边界（QQ vs 飞书）

`im-adapter-qq`：群聊/C2C、text/markdown、被动回复、流式，但**无**群管理（踢/禁言/审批/成员）且无飞书交互卡片 ⇒ **QQ 继续走本插件自研 SDK，官方栈主打飞书/Lark 等新平台**。

## 3. 架构

```
官方 im-connector（热建号）──► 适配器 ──► im-core (ctx.bots / message)
                                              │
                          ┌───────────────────┴────────────────────┐
                    im/message (prepend，需排在                    im-core message（兜底）
                     im-session-commands 之前)                      派发期：rootCtx.get('im')
                          │   未认领 → next() 放行                  存在则让给上游；不存在才处理
                          │   已认领 → 不调 next()，返回 handled
                          └───────────────────┬────────────────────┘
                                              ▼
                                【共享入站管线】（平台无关业务层）
                          按 peer 串行/去重/白名单/引用/@门控/群历史/
                          debounce/斜杠命令/入站扩展/并发闸
                                              ▼
                                    现有 SessionManager / 工具 / 扩展
                                              ▼
                              ChannelSender（QQ SDK 实现 A / dsh-im 实现 B + caps）
```

### 3.1 账号认领（优先读 `ctx.imConnector`，`ctx.bots` 兜底）

- 不重复造扫码/配网 UI；官方「机器人」页已支持运行期热建号与权限检查。
- 账号页优先读 `rootOf(ctx).get('imConnector')?.list()` + `state(id)` + `observe()`（无 `imConnector` 时退回 `ctx.bots`）：**即使机器人离线或尚未登录完成也能列出、看到备注名/`access` 范围**。
- 认领表：`{ satoriId, platform, connectorBotId?, claimAllUsers? }`（只存稳定键，**不存运行时 Bot 对象**）。
- **QQ 同 appId 互斥（硬约束）**：`im-connector-qq` 与自研 SDK 同时连同一 `appId` 会被 QQ 网关互踢 ⇒ 账号页拿 `qq:${appId}` 与自研实例 `appId` 做碰撞校验，重合即标红并禁止双开。

### 3.2 「截胡」：双路挂载 + 派发期仲裁 + 抢赢 `im-session-commands`

**① 不要在启动时静态 `if (ctx.im)` 二选一**：`dsh-im-bundle` 可能晚于本插件挂载，必须双路挂载并在派发期动态看 `rootOf(ctx).get('im')`。

**② 【0.3.0-rc.4 实核必防新坑】`im-session-commands` 抢位**：
- 官方 `im-session-commands` 也以 `{ prepend: true }` 挂在 `im/message` 头部，拦截 `/stop` `/clear` `/new` `/status` `/help`。
- 若它比我们**晚**注册 `prepend`，就会排在我们前面，导致已认领的飞书机器人发 `/new` `/help` `/status` 时被官方抢答「这个聊天还没有会话」。
- **对策**：在 `rootOf(ctx)` 上注册 `im/message`（`{ prepend: true }`），同时在 `ready` / 检测到 `im` 挂载完成时（macrotask 重挂一次 `prepend`）确保我们的监听位于瀑布链最前；P0 Spike 必须实测 `/help` 和 `/new` 落入本插件。
- 官方默认 AI 会话（`ImDispatchers`）在 `intake.ts:563` 是 `ctx.waterfall('im/message', event, fallback)` 的**最内层兜底**，只要我们返回 `{ kind: 'handled', by: 'im-qqbot' }` 且不调 `next()`，**100% 阻断官方双回复**。

```ts
// 1) 始终挂瀑布链（没装 dsh-im 时不触发，零开销）
rootOf(ctx).on('im/message', async (event, next) => {
  if (!claimed(event.bot.id, event.message.chat)) return next() // 未认领 → 放行给官方
  await handleFromImMessage(event)                              // 已认领 → 进共享入站管线
  return { kind: 'handled', by: 'im-qqbot' }                    // 不调 next()，阻断官方命令与默认会话
}, { prepend: true })

// 2) 始终挂 im-core 广播，派发期实时让流
rootOf(ctx).on('message', async (session) => {
  if (rootOf(ctx).get?.('im')) return                           // dsh-im 就绪 ⇒ 全部交给上层瀑布链
  if (!claimed(session.bot.id, session.chat)) return
  await handleFromSatoriSession(session)
})
```

### 3.3 入站管线：只抽业务层，QQ 前置层不动

| 层 | 内容 | 处理 |
| --- | --- | --- |
| **QQ 专属前置层** | `faceTagResolver`、`quoteRef`、`prefetchQuoteImages`、`attachmentProcessor`、`contentSanitizer`、`envelopeFormatter` | **留在 QQ 入口，P1 不动** |
| **平台无关业务层** | 按 peer 串行闸、去重、白名单、`attributionLedger`、`historyRecorder`、`ext-inbound`、`debounceLayer`、斜杠命令分发、`concurrencyGuard` | 抽成 `runInboundPipeline(envelope, env)`，两套 transport 共用 |

`InboundEnvelope`（平台无关）：`platform / selfId / scope / peerId / senderId / text / media[] / quote / wasMentioned / platformRef / raw`。

### 3.4 平台维度与 sessionId 派生

- 实例配置加 `platform: 'qq' | 'lark' | ...`，**缺省 `'qq'` 兼容老配置**。
- 非 QQ：`im:{platform}:{selfId}:{scope}:{peerId}`；**QQ 公式 `qqbot:{appId}:...` 一字不动**。
- 任何「按 appId 调腾讯接口」的兜底（昵称/群名校验）先判 `platform === 'qq'`。

### 3.5 出站：走 `ctx.im.send` / `sendMarkdown` + `file://` 本地文件

- 不使用 `im/publish` / `im/send-markdown` 全局拦截（避免卷入未认领的官方 bot）；转换内聚在 `ChannelSender` 官方实现 B 内部。
- 文本出站：直接调 `ctx.im.sendMarkdown(chatKey, md, { quote, referrer, fitLimit: true })`（或 `event.reply()`）。
- 本地媒体出站（源码 `im/src/tools.ts:530-564` 实核）：`[MEDIA:kind|localPath]` 直接构造成 `h('img' | 'audio' | 'video' | 'file', { src: pathToFileURL(localPath).href, ... })` 传给 `ctx.im.send()`——`im-http` 原生读取本机 `file://` URL，无需转 base64，不占 `im_messages` 存储配额。
- 入站媒体下载：直接复用 `ctx.im.media`（自动处理飞书 `satori:` 资源鉴权、大小上限与 `ctx.attachments` 持久化）。

### 3.6 引用、回执与官方会话保留

- `ReplyTarget` 保留 `platformRef`（`chatKey` + `messageKey` + `referrer` 短期缓存）。
- `dsh-im` 全局监听 `send` 事件把本机发出的消息以 `via: 'self'` 记入 `im_messages`，走 `ctx.im.send` / `sendMarkdown` / `event.reply` 可自动携带 `<quote>`、`referrer` 与幂等 `operationId`，群友引用机器人回复时 `event.message.quote.text` 天然可查。
- **不要自动 `ctx.im.sessions.reset()`**：`prepend` 拦截即阻断新消息进入官方会话，保留旧会话可保历史且取消认领可无缝退回。

### 3.7 两个转换器（键体系对照）

```ts
fromImMessageEvent(ev: ImMessageEvent): InboundEnvelope   // dsh-im 路径（主路径）
fromSatoriSession(session: Session): InboundEnvelope      // 纯 im-core 兜底
```

| dsh-im (`0.3.0-rc.4`) | 本插件 | 备注 |
| --- | --- | --- |
| `bot.id` / `ImBot.satoriId`（如 `lark:cli_xxx`） | 实例认领键 | 与 `platform:appId` 天然对齐 |
| `ImChatKey`（`${bot}\|${chat}`） | `peerKey` | 线程/话题聊 `ref.type === 'thread'` 带 `parent`/`rootMessage` |
| `ImMessageKey`（`${bot}\|${message}`） | 去重键 / 引用键 | |
| `message.content`（Element 树） | 文本 + 媒体段 | 媒体 `src` 多为 `satori:...`，交 `ctx.im.media` 下载 |
| `message.addressed` / `message.mentions` | `wasMentioned` | 飞书需兼顾 `mentions.all`；`parseCommand` 已自动剥前导自 @ |
| `message.quote.{key,sender,text}` | 引用短号与引文 | `intake.ts` 已在入库前通过 `withQuoteText` 自动补齐引文 |
| `message.sender.{id,name}` | `senderOpenid` / 昵称 | |

## 4. 风险与边界

| 风险 | 说明 |
| --- | --- |
| **启动顺序竞态** | 必须双路挂载 + 派发期查 `rootOf(ctx).get('im')` 动态让流 |
| **`im-session-commands` 抢位** | 官方命令插件也用 `prepend: true`，必须确保本插件在 `ready`/加载后稳居瀑布链最前，否则 `/new`/`/help`/`/status` 会被官方截走 |
| **官方准入前置** | 官方选「只回复你」时非主人不进 `im/message`；认领 UI 读 `imConnector` 的 `access` 明示，并可按需补挂无 `dispatch` 的补充 `source` |
| **双 AI 回复** | 只在 `im-core` 拦不住 `dsh-im`；必须在 `im/message` 返回 `handled` 且不调 `next()` |
| **QQ 双连互斥** | 同 `appId` 双连会被网关互踢 ⇒ 认领页做碰撞校验标红禁双开 |
| **实验性接口波动** | 官方整套仍在 `packages/experimental/`，对宿主服务一律做运行时 duck-type 探测与降级 |
| **配置分叉** | 官方凭据归 `im-connector` 管，本插件人格/白名单/图库归自有配置，认领页讲清职责 |

## 5. 路线图

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| **P0 Spike** | 在本机 `0.3.0-rc.4` + `dsh-im-bundle` 上拿现成飞书机器人实测：① `imConnector` 枚举 + 认领；② `im/message` 阻断官方默认 AI **且** `/help` `/new` 跑赢 `im-session-commands`；③ 飞书文字/图片/`@`/引用提取；④ `ctx.im.sendMarkdown` + `file://` 发图 + 真人引用机器人回复验证 `quote.text` | 无双回复 + 命令不串台 + 飞书收发/发图/引用闭环 |
| **P1 双端抽象** | ① 抽 `ChannelSender` + `caps`；② 把业务层抽成 `runInboundPipeline`；③ **QQ 专属前置层保持原位** | QQ 全量回归零差异 |
| **P2 UI 与降级** | 账号页基于 `ctx.imConnector` 展示官方机器人并标注托管/认领态；QQ 同 `appId` 冲突标红；按 `caps` 隐藏非 QQ 的群管与 QQ 专属开关 | 可交付 |

## 6. 已确认结论（含 `0.3.0-rc.4` 源码实核）

| 问题 | 结论 |
| --- | --- |
| 能否运行期热加账号 | **能**，`ctx.imConnector` 已完整实现；我们优先读 `imConnector` 做认领 |
| `im-bundle` 服务是否隔离 | 只隔离 `http: im`；`im` / `imConnector` / `satori` / `bots` 均可在 `rootOf(ctx)` 直取 |
| 新建机器人默认准入范围 | 官方页「所有人」= `chats:[], users:[], writable:true`（全放行）；「只回复你」= `users:[owner]` |
| 能否用补充 `source` 绕开「仅主人」 | **能**；补挂 `dispatch: undefined` 的规则，不干扰官方，取消认领零副作用 |
| 本地文件出站 & `dsh-attachment` | 出站直接传 `file://` URL 给 `ctx.im.send`（`im-http` 原生支持）；入站复用 `ctx.im.media` |
| 飞书卡片 `im/button` 边界 | `dsh-im` 仅转发 `im/button`，默认无官方会话消费，暂不接管也不会引发双回复 |
| `im/before-send` 还能用吗 | `0.3.0-rc.4` 已拆成 `im/send-markdown` + `im/publish`；本插件走 `ChannelSender` 内部转换，不依赖全局出站钩子 |
| 认领后要不要清官方会话 | **不要自动 reset**；保留历史、支持无缝退回 |
| 同一 QQ `appId` 双连 | **绝对不行**，网关互踢 ⇒ 认领页做碰撞校验 |

## 7. P0 真机待验证项（仅剩运行时实测）

1. 本插件与 `im-session-commands` 的 `prepend: true` 真实加载先后顺序，以及 `/new` `/help` `/status` 在飞书里的实际落点。
2. 飞书真实入站 `ImMessage.content` 里图片/文件/群 `@所有人`/引用的 `Element` 细节形状（核对 `fromImMessageEvent` 解析规则）。
3. 飞书经 `ctx.im.send` 发 `file://` 本地图片与文档在 Windows 路径下的实测兼容性（`pathToFileURL('D:\\...')`）。
4. 飞书长消息流式输出（`ctx.im.stream` + `cardStreaming`）是否适合作为后续增强项接入。

## 8. 结论

- **可行且接缝已完全清晰**，路线不变：官方栈吃飞书/新平台，QQ 保持自研。
- 四处硬规则：① 双路挂载 + 派发期仲裁；② 确保 `prepend` 排在 `im-session-commands` 之前；③ 认领前读 `imConnector.access` 校验准入；④ 入站只抽业务层、QQ 前置层不动。
- 真正的工作量在 **入站管线平台无关化** 与 **出站 Element 化**，不在连接本身。
