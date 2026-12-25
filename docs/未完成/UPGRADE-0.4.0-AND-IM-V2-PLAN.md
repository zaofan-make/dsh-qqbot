# DSH `v0.4.0` 演进规划：2.0.2 兼容终版收官 → 2.1.0 全面转向 `0.4.0+`（v2 修订版）

> 状态：**Phase 1（`2.0.2` 兼容终版 LTS）及过渡补丁（PR #169 / #170 / #171 + 官方 IM botplay & 点击人真名）已全部合入 `main`，正式开启 Phase 2（`2.1.0`）**（2026-12-24，基于 `deepseek-harness` `e018ed8b99` / `v0.4.0-alpha.1`、`@zaofan/dsh-qqbot@2.0.2` 实机全链路验证修订）。
> 核心策略（主人拍板）：
> 1. **先把「低成本且天然兼容旧版 DSH（`0.2.2` / `0.3.x`）」的高价值稳定性改造与 `0.4.0` 轻兼容全部做完**；
> 2. **在遇到高兼容成本的节点直接暂停、封版发布 `2.0.2`（`0.2.2` / `0.3.x` 最终兼容稳定版 LTS）**，给留在旧版 DSH 的用户留下一份最稳、功能最全的收官版本；
> 3. **之后开启 `2.1.0` 版本，正式声明放弃兼容 `0.2.2` / `0.3.x`**，集中清理历史兼容包袱，零负担全面拥抱 DSH `0.4.0+` 原生能力（持久化投递日志、话题线程、表情回应、卡片下拉/多选表单、流式跨重启续写）。

---

## 一、兼容旧版本 DSH（`0.2.2` / `0.3.x`）的真实成本评估

当前 `@zaofan/dsh-qqbot@2.0.1` 为了同时跨 `0.2.2` 与 `0.3.x`，已经背了 5 块明显的兼容壳（工具三路探测 `tool-visibility.ts`、工作区内部 `setState` hack、fork/resume 多代探测、`settings-host.js` 三层路径还原、`im-bridge` 新老 Satori 兼容）。再往前跨到 `0.4.0` 时，改动按兼容成本**泾渭分明地分成两档**：

| 档位 | 包含项目 | 兼容旧版难度 | 原因 | 归属版本线 |
| --- | --- | --- | --- | --- |
| **🟢 低成本（顺手兼顾）** | `0.4.0` 工作区路径与归档接口适配、`<markdown>` 回归测试、模式 1（活 Agent 借用）、模式 2（短锁换档门闩）、模式 3（启动闸门）、模式 4（`disposed` 归因）、模式 6（命令幂等回执） | **极低**（纯插件内部逻辑，或仅需 3～10 行方法存在性探测） | 不依赖 `0.4.0` 独占的宿主私有事件或新版 IM 协议，旧宿主用户也能直接享受稳定性红利 | **第一阶段：`2.0.2` 最终兼容版（封版线）** |
| **🔴 高成本（不再硬兼容）** | 模式 5（强依赖 `ctx.sessions.flush` 与 `agent/inbox/spliced` 日志结构的跨重启投递日志）、Thread-as-Chat（`ChatRef.type='thread'`）、`im/reaction`、`im/select` / `im/check` / `<form>`、流式 `resumeHandle` 跨重启续写 | **高**（需要为 `0.2.2`/`0.3.x` 写大量降级分支、模拟桩与双套回归测试，代码迅速膨胀且脆弱） | 强耦合 `0.4.0+` 新存储契约与 `dsh-im` / `im-core@5` 新事件模型，在旧版 DSH 上本来就没有对应能力 | **第二阶段：`2.1.0+`（仅支持 DSH `0.4.0+`）** |

---

## 二、DSH `v0.4.0-alpha.1` 全仓兼容扫描实核结果

> **运维提醒**：本地升级 DSH 至 `v0.4.0-alpha.1` 会将 `workspace` 与 `schedule` 存储域自动升至 **v3**（不可逆回退）。实机升级前请务必先备份 `~/.dsh/` 下的 `workspace.json` 与 `schedule.json`。

已对 `src/`、`settings-host.js`、`client/qqbot-settings.js`、`examples/` 执行全仓扫描，实核结论如下：

| 核查项 | 全仓实核结果 | 处理方式 |
| --- | --- | --- |
| `workspace-environment`（移除 `Workspace.path` / `status()`） | **命中 1 处**：`settings-host.js:2560` 读取 `hit.record.path`；其余直接读盘 `workspace.json`、`workspace.status()`、`findByPath()` 均为 **0 命中**（仅 `client/qqbot-settings.js:633` 有一句文案说明） | **PR-A 修复**：优先读 `reg.environments?.mainDirectory?.(hit.defaultEnvironmentId ?? hit.record?.defaultEnvironmentId)`，回退 `hit.record?.path` |
| `dsh-workspace` 公开 `unarchiveSession` / `archiveSession` | `src/session/workspace-attach.ts` 仍在用 duck-typing 写内部 `registry.state`/`setState`，会跳过 `0.4.0` 的归档/反归档事件与置顶清理 | **PR-A 修复**：优先调公开方法，老宿主缺失时回退现有 duck-typing（到 `2.1.0` 再彻底删掉 hack） |
| `buildOfficialMarkdownElement()` 在 `0.4.0` `expandMarkdown` 下是否双渲染 | 已核对 `dsh-im/src/markdown.ts:91` 与 `vendor/im/element/src/text.ts:125`：**不会双渲染**（仅消费 `attrs.content`） | **PR-A 加锁**：提前把 `<markdown>` 规范化/展开不双渲染的单测放进 PR-A 永久锁定 |
| `agent-factory-start`（`mode: 'create'`） | `session-manager.ts` 的 `createFromData` 仍带冗余 `mode: 'create'`（运行时仍兼容，仅拒 `mode: 'restore'`） | **PR-A 清理**（保留老宿主兼容） |
| `ctx.on`/`ctx.once` 布尔第三参、`remote.`/`connection.`/`uiSession.` 旧点号服务键、`agent/request-error`、`agent-carrier`、`subagent-parent-options`、`tool-registry-selector`、`workflow-ralph-removal`、`workspace-identity-by-id` | **全仓（含 `settings-host.js`、`client/qqbot-settings.js`、`examples/`）均为 0 命中** | 安全通过，无需改动 |

---

## 三、第一阶段：`2.0.2` 最终兼容收官线（给旧版 DSH 留一份最稳的礼物）

本阶段所有 PR 均**严格保持对 DSH `0.2.2` / `0.3.x` / `0.4.0` 三代宿主兼容**，做完即停止新功能开发、封版发布 **`2.0.2`（经典兼容终版 · LTS）**。

### PR-A：`feat: 预适配 DSH 0.4.0 工作区环境、官方归档接口与 Markdown 展开回归测试`
- **改动文件**：
  - `settings-host.js`：`environments.mainDirectory` 优先 + `record.path` 兼容回退；
  - `src/session/workspace-attach.ts`：优先调用 `registry.unarchiveSession(id)` / `registry.archiveSession(id)`，缺失时回退旧 `setState`；
  - `src/session/session-manager.ts`：清理 `createFromData` 冗余的 `mode: 'create'`（保留对老宿主兼容性）；
  - 单元测试：模拟 `0.3.x` / `0.4.0` 两种 `workspaceRegistry` 形状 + 锁死 `<markdown>` 元素展开不双份渲染。

### PR-B：`feat(session): 补全活 Agent 借用语义、启动闸门与重启中断归因`（官方 IM 模式 1 + 3 + 4）
1. **模式 1 — Web 活 Agent 借用（Adoption）语义补全**（`src/session/session-manager.ts`）
   - 基于现有 `agents.get(sessionId)` 复用，为 `SessionRecord` 增加显式 `adopted: boolean` 标记；
   - **闲置回收与插件卸载守卫**：对 `adopted === true` 的记录绝不调 `agent.cancel()` 或 `dispose()`，仅解绑插件侧监听；
   - **僵尸 Agent 防护**：复用缓存记录前强制核验 `this.agents.get(rec.sessionId) === rec.agent`（并监听销毁事件）；若 Web 侧已主动关闭被借用的 Agent，自动摘除陈旧记录并走干净 `resume`。
2. **模式 3 — 启动 `hold()` / `release()` 闸门**（`src/index.ts`、`src/im-bridge/hook.ts`）
   - 启动期对 `im/message` 开启有界暂存队列（如上限 50 条，超限按最旧淘汰或明确日志告警；`dispose()` 时立即清空防内存泄漏）；
   - 等待 `root.get('loader')?.await()`（带 15s 超时告警与兜底放行）+ 本实例扩展首轮加载完成后 `release()` 按原序派发；
   - **🔴 硬约束（防 3 秒回调超时）**：启动 `hold()` **绝不拦截交互回调**（`im/button` 及后续 `im/select`/`im/check`）；在 `hold` 期间收到点击直接同步返回 `respond({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } })`。
3. **模式 4 — 宿主重启/卸载中断归因（`disposed` vs 用户 `/stop`）**（`src/session/session-manager.ts` 及出站层）
   - 识别 `turn/end` 中 `aborted` 且 `reason.kind === 'disposed'` 的中断，与用户主动 `/stop` 明确区分；
   - **🔴 硬约束（防拖慢/卡死关机）**：向聊天补发「宿主正在重启，回复已中断」提示必须设 **1～2 秒短超时**且 fire-and-forget，**绝不阻塞 `dispose()` 主链**。

### PR-C1：`feat(session): 引入无死锁换档门闩与副作用命令持久化幂等回执`（官方 IM 模式 2 + 6）
1. **模式 2 — 乐观并发代次 + 短临界区换档门闩**（新增 `src/session/lifecycle-gate.ts`，接入 `session-manager.ts`、`debounce.ts`、`inbound.ts`、`pending-silent.ts`）
   - **🔴 硬约束（彻底避开重入死锁）**：严禁把 `flush() → handleInbound() → getOrCreate()` 或 `startNewSession() → getOrCreate({ forceNew: true })` 整条链塞进同一把非重入 `runKeyed` 锁，也绝不把慢速 `onWake` / 下载 / 评分包进锁内；
   - **正确切法**：`lifecycle-gate.ts` 仅锁定**会话生命周期状态变更的短临界区**（`create` / `resume` / `startNewSession` 内部提交 / `remove` / `dispose`），同时维护单调递增 `resetGen` 与 `retiredSessionIds` 集合；
   - `debounce.ts` 的 `flush()`、`interjectBatch()`、`inbound.ts` 与 `pending-silent.ts` 归还回调在慢速异步阶段**不持锁**，只在「取会话」与「最终写入收件箱 / 归还静默摘要」两个边界原子校验 `resetGen` 与 `!retired.has(sessionId)`（结构性消灭换档串场，零死锁风险）。
2. **模式 6 — 副作用命令持久化幂等回执 + 慢平台 IO 串行核查**（新增 `src/commands/command-receipts.ts`，接入 `src/commands/session.ts` 与 `src/im-bridge/pipeline.ts`）
   - 对 `/new`（含官方 IM 无参 `/new`）、`/bot-new`、`/bot-reset` 按 `(scope, peer, cmd, eventId)` 落盘 `{ status: 'pending' | 'done', reply, startedAt, completedAt? }`，平台重试投递时直接重放已存 `reply`，杜绝重复开新档（注：官方 IM 的 `/stop` 直接调 `agent.cancel()`、未接入持久化回执）；
   - **🔴 硬约束（防 `'pending'` 崩溃永久锁死）**：进程在 `'pending'` 态崩溃重启后，若超过 **30 秒**自动删除残留 `pending` 允许重执行（跨重启检查是否已产生新会话的二次防重待 `2.1.0` 结合投递日志统一补齐）；
   - **核查说明**：官方 IM 路径 `src/im-bridge/runner.ts:86` **已具备 `this.peerChains` 按聊串行化**，不重复叠加第二层队列；仅顺手复核自研 QQ 路径的慢读取是否存在并发乱序。

### 🛑 分水岭发版：`@zaofan/dsh-qqbot@2.0.2`（`0.2.2`/`0.3.x` 最终兼容稳定版 · LTS）
- 完成 PR-A + PR-B + PR-C1 后**暂停推进后续大改**，执行完整单测、CodeRabbit 审查与真机回归后发布 `v2.0.2`（npm + GitHub Release）。
- 在 Release Notes 与 README 明确公告：
  - **`v2.0.2` 是支持 DSH `0.2.2` / `0.3.x` 的最终兼容版本**（后续仅按需接受严重 Bug 的热修补丁，不再同步 `2.1.0+` 新特性）；
  - 老宿主用户可通过 `@zaofan/dsh-qqbot@2.0.2` 锁定版本，已获得完整的 0.4.0 轻兼容与全套稳定性加固。

---

## 四、第二阶段：`2.1.0` 新纪元（放弃旧版兼容，全面拥抱 DSH `0.4.0+`）

开启 `2.1.0` 开发线，在 `package.json` / README / 启动自检中明确声明最低宿主版本为 **DSH `>= 0.4.0`**，按以下 4 个小步 PR 稳健推进：

### PR-2.1-Clean：`chore!: 升至 2.1.0 仅支持 DSH 0.4.0+，清理 0.2/0.3 历史兼容层`
- 集中删除历史包袱，降低后续所有开发与审查复杂度：
  - `src/session/workspace-attach.ts`：移除 `registry.state` / `setState` / `global.set` 内部 hack，纯走官方 `unarchiveSession` / `archiveSession`；
  - `settings-host.js`：移除 `hit.record.path` 旧分支；
  - `src/features/tool-visibility.ts`：移除 `0.2.2` 的 `register(tool, { when })` 分支，纯走 `AgentToolRegistry`；
  - `src/session/session-manager.ts`：清理 `0.2` 专属 fork/resume 兜底分支；
  - `src/im-bridge/`：移除旧 Satori v3 兼容分支，纯面向 `im-core@5` + `dsh-im@0.4`。

### PR-C2：`feat(session): 接入两阶段持久化投递日志（delivery-journal）`（官方 IM 模式 5）
- 仅面向 DSH `0.4.0+`（无需为 `0.2`/`0.3` 写降级兼容分支）：
  - 新增 `src/session/delivery-journal.ts`（每账号数据根 `delivery-journal.jsonl`，自动压实）；
  - 动工前实测锁定 `agent.followup(createUserMessage(...))` 传入确定性 `messageId = qqbot-${sha256(sessionId|deliveryId)[0..32]}` 落入 `agent/inbox/spliced` 与 `ctx.sessions.flush(sessionId)` 契约；
  - **🔴 硬约束（防重启「诈尸回复」）**：启动恢复扫描未完成投递条目时，强制执行 **`maxAgeMs = 120_000`（2 分钟）时效上限**——超过 2 分钟的历史未决条目一律标记过期丢弃，绝不把数小时前的旧消息突然发进群里；已进入 `retiredSessionIds` 的旧代次条目同样直接丢弃。

### PR-D：`feat(im-bridge): 支持话题线程（Thread-as-Chat）与表情回应（im/reaction）`
1. **Thread-as-Chat（首版仅实现 `isolated` 模式）**
   - 平台支持实核：**飞书**（话题群 / 回复话题）、**Telegram**（Forum Topics）已实装。
   - **🔴 首版不做 `'parent'` 模式**：避免多话题共享同一父群 `SessionRecord` 导致 `replyTarget` 并发互相覆盖串台。
   - 信封透传 `isThread?: boolean`、`parentChatKey?: string`、`parentPeerId?: string`、`rootMessageKey?: string`。
   - **🔴 4 条下游坐标继承硬约束**：
     1. **访问控制与群规继承**：`access.groupAllow`、群守则、贴纸 `bannedGroups`、群冷却校验，若子 `peerId` 未单独配置则自动继承 `parentPeerId`；
     2. **名称与成员解析继承**：`name-resolver.ts` 调飞书 `im.members` / `getChat` 时透传 `parentChatKey` / `parentPeerId`（用父群 `oc_xxx` 而非 `omt_xxx`）；
     3. **台账与预热配额保护**：`known-chats.jsonl` 标记 `isThread: true`，**默认不占 `scheduleWarmup`（上限 12 个）的启动预热名额**，防止临时楼中楼把主群挤出预热名单；
     4. **上下文注入**：`session-kind.ts` 在 `[当前会话]` 标注 `话题（父群=…）`，并在 `OfficialImSender` 可选暴露 `openThreadChat()` 封装 `ctx.im.threadChat()`。
2. **`im/reaction`（消息表情回应）**
   - 平台支持实核：**飞书**已实装（`THUMBSUP` / `SMILE` 等）。
   - `ChannelCapabilities` 增加 `reactions: boolean`；在 `RootImBridgeCoordinator` 仅接管已认领机器人，绝不干扰官方原生机器人。
   - **🔴 安全与防误触硬约束**：
     - 入口先过滤 `user.self === true`，且必须通过 `isAccessAllowed`（含话题父群继承）；
     - 默认**仅被动透传给扩展系统**（不自动唤醒 AI，零 token 消耗）；
     - 可选的主人快捷手势开关（默认关闭，如点 ❌ 停止当前生成）：必须严格限定 `action === 'added'`、校验目标消息属于当前会话当前活跃回合，并加短窗口防抖防连点刷爆。

### PR-E：`feat(im-bridge): 接入 im/select、im/check 与飞书表单多选卡 / 流式续写`
1. **`im/select` & `im/check` & `<form>`（已实核 `vendor/im/adapter-lark/src/ws.ts:154-199`）**
   - 实核结论：飞书 Card 2.0 中，独立 `select_static` / `multi_select_static` 每次选择发 `im/select`，独立 `checker` 每次勾选发 `im/check`，而放进 **`<form>` + 提交按钮** 的控件会在提交时一次性打进 `im/button` 的 `event.values`（`action.form_value`）。
   - **多选提问卡最优方案**：在支持表单的官方渠道（飞书）上优先渲染 `<form>` 勾选框 + 提交按钮，一次提交完成，零多余回调；
   - **独立 `im/select` / `im/check` 控件支持**：供扩展卡片使用；服务端维护有界带 TTL 的勾选态缓存，并改造 PR #164 的 `1.5s` 防抖为**按 `(controlId, optionValue)` 细粒度去重**（避免用户 1 秒内连勾 3 个选项触发「操作太快啦」误拦），所有点击均在 3 秒窗口内同步回执 Toast。
2. **`im/publish` 观测与流式跨重启续写（可选加分项）**
   - 文本/流式已通过 `ctx.im.sendMarkdown` / `stream` 自动享用 `0.4.0` 的零 `<markdown>` 展开与 `fitLimit` 裁剪；按需在 `im/publish` 仅对已认领机器人记录降级报告诊断日志，并结合 `StreamOptions.onOpen` / `resumeHandle` 探索飞书/TG 卡片跨重启原地续写。

---

## 五、全周期路线图总览

```text
[Phase 1: 2.0.2 兼容收官线（支持 DSH 0.2.2 / 0.3.x / 0.4.0）]
  PR-A  (0.4.0 工作区/归档轻兼容 + <markdown> 回归单测)
    ↓
  PR-B  (模式 1 活 Agent 借用 + 模式 3 启动闸门[豁免回调] + 模式 4 disposed 归因[短超时])
    ↓
  PR-C1 (模式 2 短锁无死锁换档门闩 + 模式 6 副作用命令幂等回执[30s 崩溃超时])
    ↓
  ★ 暂停并封版发布 @zaofan/dsh-qqbot@2.0.2（0.2.2/0.3.x 最终兼容终版 LTS）★

═══════════════════ 版本分水岭：放弃兼容 0.2.2 / 0.3.x ═══════════════════

[Phase 2: 2.1.0 新纪元（仅支持 DSH >= 0.4.0）]
  PR-2.1-Clean (清理 0.2/0.3 历史兼容壳，代码大瘦身)
    ↓
  PR-C2        (模式 5 持久化投递日志 delivery-journal，含 2 分钟防诈尸 TTL)
    ↓
  PR-D         (Thread-as-Chat[仅 isolated + 父群 4 链继承] + im/reaction[防误触])
    ↓
  PR-E         (im/select & im/check & 飞书 <form> 多选提问卡 + 流式续写)
    ↓
  ★ 发布 @zaofan/dsh-qqbot@2.1.0 ★
```

---

## 六、执行进度追踪

- [x] **Phase 1 · PR-A + PR-B + PR-C1（一步到位合并）**：DSH 0.4.0 工作区/归档兼容加固 + 模式 1/2/3/4/6 全量落地（[PR #168](https://github.com/zaofan-make/dsh-qqbot/pull/168) 已合并进 `main` `8767dba8`）
- [x] **Phase 1 封版发版**：`@zaofan/dsh-qqbot@2.0.2`（`d6f088ae`，含飞书私聊免敏感权限 `im.members` 真名刷新，已完成 GitHub Release + npm 发布 + DSH `0.4.0-alpha.1` 实机验收）
- [x] **2.0.2 线热修补丁（官方 IM 交互卡片全接线，PR #169）**：在 `ClaimedBotRuntime` 补齐 `QqApprovalController`、`QqUserQuestionsController`、`PresetSwitcherController`、`ModelSwitcherController`、扩展/自定义卡片回调路由，并根治飞书私聊审批按钮空名单 403、`/approve` `samePeer` 校验、授权提问 `oc_xxx vs ou_xxx` 身份及 5 项热更新开关同步
- [x] **跨平台卡片原地更新 + 扩展卡片 API + DSH 0.4.0 示例工作区适配（PR #170，`290b6ba4`）**：`OfficialImSender` LRU 卡片句柄托管、per-card 串行编辑、`/preset` / `/model` / 审批 / 提问 4 套卡片原地翻页与终态定格、`env.sendCard` / `env.updateCard` / `ctx.updateCurrentCard`，以及 `session_create` / `sessions_list` / `会话列表` 0.4.0 `WorkspaceEntity` v3 适配
- [x] **`gain_qq_tools` 跨重启持久化 + 列表状态与参数提示（PR #171，`473be789`）** + **官方 IM `BotplayController` 全接线与跨平台点击人真名解析（`46501447` / `e04d2f05`）**
- [x] **Phase 2 · PR-2.1-Clean（PR #172，`76e101b2`）**：声明 `engines.dsh: >=0.4.0-alpha.1`，清理 `0.2`/`0.3` 历史兼容层，并同步 `0.4.0-alpha.1` `send_message` 契约与工具快照
- [x] **Phase 2 · PR-C2（PR #173，`a85f0165`）**：两阶段持久化投递日志 `delivery-journal`（确定性 `qqbot-<sha256>` ID、Cordis `.get()` 服务查找、`ctx.sessions.flush`、`sessionPersistence` 查重、2 分钟防诈尸 TTL、跨账号隔离与访问策略校验）
- [x] **Phase 2 · PR-D（PR #174，`9cb76d09` · Thread-as-Chat 话题线程 + `im/reaction` 表情回应）**：支持 `isolated` 话题会话与父群 4 链继承（准入/群规/贴纸禁群/防抖与管线父群冷却+令牌回滚、父群成员与群名解析、`known-chats.jsonl` `isThread` 缓存兜底与排除预热配额、`[当前会话]` 话题标注 + `openThreadChat()`），以及 `im/reaction` 能力探测、安全过滤、扩展被动透传（`IM_REACTION`）与默认关闭的主人 ❌ 中断手势（流式 `onOpen` + `turnSeq` 严格回合绑定）
- [ ] **Phase 2 · PR-E（`im/select` / `im/check` / 飞书 `<form>` 多选提问卡 + 流式续写）→ 发版 `@zaofan/dsh-qqbot@2.1.0`**（进行中）

### 附：DSH `v0.4.0-alpha.1` 实机验证记录（2026-12-24）
1. **自定义预设迁移**：清理旧预设里的 `isolate: { workflowEngine: true }` 及已退役的 `@deepseek-ai/dsh-workflow-ptc`、`@deepseek-ai/dsh-tool-workflow`、`@deepseek-ai/dsh-tool-ralph` 后全部恢复正常加载；
2. **官方 IM 存储域升级**：`~/.dsh/storages/im_sessions.json` 在 `0.4.0-alpha.1` 从 v1 升至 v2（无自动迁移），备份移走旧 v1 文件重启即可自动新建 v2，不丢失 `im_connector.json` 凭据；
3. **关联插件同步**：`@deepseek-ai/dsh-feishu`、`@deepseek-ai/dsh-mcp-client`、`@deepseek-ai/dsh-im-bundle` 均已提供 `0.4.0-alpha.1` 版，`dshmarket@1.88.10` 已原生适配 `^0.4.0-alpha.1`；
4. **实机观察备注（Phase 2 顺手优化）**：`0.4.0-alpha.1` 上 `StartupHoldGate` 偶尔走到 15s 超时自动放行，后续可在 `2.1.0` 核对 `0.4.0` `loader` 就绪信号缩短启动暂存窗口。
