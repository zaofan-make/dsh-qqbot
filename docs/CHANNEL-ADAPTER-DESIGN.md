# 通道适配层设计：借用官方 IM 适配器（2026-12-13）

> 状态：**设计稿，未实现**。目标是把「平台连接」外包给 DSH 官方 IM 栈，
> 而会话、扩展、工具保持本插件自研。适用于 QQ 之外的新平台（如飞书）。

## 1. 动机

用户设想：账号页能列出**官方 IM 已连接的账号**，选一个"截胡"，之后
**适配器用官方的、会话与工具用自己的**，中间做桥接和转换。

## 2. 官方 IM 栈是什么（调研结论）

官方 IM 不是单个适配器，而是四层（版本为调研时 npm 上的最新版）：

| 层 | 包 | 版本 | 职责 |
| --- | --- | --- | --- |
| 运行时 | `@deepseek-ai/cordis-plugin-im-core` | 5.0.1 | Satori 移植：平台协议、元素规范化、传输 |
| 适配器 | `@deepseek-ai/cordis-plugin-im-adapter-qq` | 4.0.1 | QQ 官方机器人（群聊 + C2C） |
| 适配器 | `@deepseek-ai/cordis-plugin-im-adapter-lark` | 4.0.1 | 飞书 WebSocket |
| 宿主 | `@deepseek-ai/dsh-im` | 0.2.3-alpha.3 | 消息入库、`im/message` 事件链、托管会话、发送回执、`im_*` 工具 |

### 2.1 关键接缝在 im-core，不在 dsh-im

```ts
// cordis-plugin-im-core/lib/types/index.d.ts
interface Context {
  [Context.session]: Session
  satori: Satori
  bots: Bot[] & Dict<Bot>       // ← 官方账号列表
}

interface Events {
  'satori/meta'(): void
  'satori/receive'(session: Session): Awaitable<void>
  'message'(session: Session): void
  'message-deleted'(session: Session): void
  'interaction/button' | 'select' | 'check'(session: Session): void
}
```

- `Bot`：`id` / `platform` / `adapterName` / `selfId` / 连接状态 / `sendMessage(...)`
- `Session`：`bot`、`message`（`InboundMessage`：channel / user / content / quote）、`type`

**结论**：只挂 `im-core` + 适配器，就能拿到「账号列表 + 入站消息 + 出站发送」，
**不需要 dsh-im**。dsh-im 的价值是消息库/托管会话/`im_*` 工具，而我们本来就有。

### 2.2 能力边界（必须先认清）

`cordis-plugin-im-adapter-qq` README 原文：

> QQ official-bot adapter for Satori: **group (群聊) and C2C (单聊) chats only**,
> publishing `msg_type` **text or markdown** messages through `plugin-im-core` modes,
> with **passive replies** and the v2 gateway.

也就是说接 QQ 适配器**会丢**：群管理（踢人/禁言/审批/成员）、按钮卡片、撤回语义、
完整媒体类型。飞书适配器则是另一个能力集。

## 3. 架构：三段桥接

```
官方适配器 ──► im-core(ctx.bots / message 事件) ──► [ 本插件桥接层 ] ──► 现有会话/工具/扩展
                                                          │
现有 QQ SDK ──► ChannelSender(实现 A) ◄───────────────────┤
官方适配器   ──► ChannelSender(实现 B) ◄───────────────────┘
```

### 3.1 账号「截胡」

- 账号页新增一栏「平台账号」：读 `ctx.bots`，列出 `platform` / `selfId` / 连接状态
- 用户点「接入」→ 写入本插件配置（dataRoot），记录 `{ platform, selfId, instanceNs }`
- ⚠️ **前置**：适配器需先在 profile 里配好 appId/secret 并连上；本插件只负责「认领」
- ⚠️ `ctx.bots` 是运行时对象，**不能**存进配置文件（重启即失效）——只存 `platform+selfId` 作为稳定键

### 3.2 入站

```ts
ctx.on('message', async (session) => {
  const key = `${session.bot.platform}:${session.bot.selfId}`
  const claim = claims.get(key)                 // 用户认领表
  if (!claim) return                            // 未认领 → 不处理（可留给 dsh-im / 其他插件）
  const inbound = convertInbound(session.message, session)
  await manager.handleInbound(inbound, claim.instanceNs)
})
```

转换层只做 **shape 映射**，不承载业务：

| 官方侧 | 本插件侧 |
| --- | --- |
| `session.bot.selfId` | 实例 `appId`（用于多实例分流） |
| `message.channel.id` + `channel.type` | `peerKey`（group / c2c） |
| `message.content`（Element 树） | 文本 + 媒体段（`[MEDIA:]` 语义） |
| `message.quote` | 引用短号体系 |
| `session.event.user.id` | `senderOpenid` |

### 3.3 出站：`ChannelSender` 抽象

```ts
export interface ChannelSender {
  readonly caps: {
    markdown: boolean
    buttons: boolean
    recall: boolean
    groupAdmin: boolean
    media: ReadonlyArray<'image' | 'voice' | 'video' | 'file'>
    passiveReply: boolean
  }
  sendText(target: ReplyTarget, text: string): Promise<boolean>
  sendMarkdown(target: ReplyTarget, text: string): Promise<boolean>
  sendMedia(target: ReplyTarget, kind: MediaKind, src: MediaSource): Promise<boolean>
  sendButtons?(target: ReplyTarget, text: string, buttons: ButtonSpec[]): Promise<boolean>
  recall?(target: ReplyTarget, index: number): Promise<boolean>
}
```

- **实现 A**：现有 `@tencent-connect/qqbot-nodejs`（行为不变，caps 全开）
- **实现 B**：官方适配器（`session.reply()` / `bot.sendMessage()`，caps 按平台声明）
- 上层功能（群管理页、审批卡、表情包）按 `caps` 显隐，不满足就隐藏而不是报错

## 4. 风险

| 风险 | 说明 |
| --- | --- |
| **宿主版本** | 本机 0.2.2-rc.3 **没有**这些包；需 0.2.3+/0.3 并装 IM profile |
| **实验性** | 官方组合包在仓库里是 `packages/experimental/im-bundle`，接口会动 |
| **双通道并存** | 同一个 bot 若既走官方适配器又走自研 SDK，会收到重复消息 —— 认领表必须保证「一个 bot 只归一边」 |
| **能力缺口** | QQ 适配器没有群管理/按钮；接它等于砍功能，必须靠 `caps` 降级 |
| **消息去重** | 不挂 dsh-im 就没有它的入库去重，需复用我们自己的 msg_id 去重（已有） |
| **配置分叉** | 官方适配器的 appId/secret 在 im-core 配置里，与我们自己的账号配置是两套，需在 UI 里说清 |

## 5. 路线图

| 阶段 | 内容 | 产出 |
| --- | --- | --- |
| P0 spike | 飞书：文本入站 → 我们的会话 → 文本出站（WebSocket，无需公网回调） | 可行性结论 |
| P1 抽象 | 抽 `ChannelSender`，现有 QQ 实现先对齐，跑全量回归 | 零回归 |
| P2 UI | 账号页「平台账号」认领 + caps 驱动的功能显隐 | 可交付 |
| P3 多平台 | Lark 之外按需接更多适配器 | — |

## 6. 未决问题

1. 官方适配器的 appId/secret 是否支持**运行时热加**（不重启 profile）？若不能，账号页就无法"添加账号"，只能"认领已有"。
2. QQ 适配器是否真的发不出按钮卡片（core 有 `interaction/button` 事件，但 adapter README 只写 text/markdown）——需读 adapter 源码确认。
3. 同进程多实例时，`ctx.bots` 是否区分实例（`selfId` 应可区分），认领键是否够用。
4. 飞书适配器的群管理能力边界（若比 QQ 强，可考虑把"群管理"抽象成可选能力包）。

## 7. 结论

- **可行**，且比接 dsh-im 更干净：只借 `im-core` + 适配器，会话/工具/扩展全保留。
- **不建议**把 QQ 主通道换过去（能力缺口太大）；官方栈优先服务**新平台**与**降级通道**。
- 真正的工作量在 **`ChannelSender` 抽象**与**能力降级**，不在连接本身。
