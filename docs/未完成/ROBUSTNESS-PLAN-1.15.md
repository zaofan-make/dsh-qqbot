# 鲁棒性批次计划（1.15）—— 从 RrOrange 的维护版里捡漏

> 状态：**计划稿，未实现**（2026-12-13）。来源：对照 `RrOrange/dsh-qqbot`。
> 该仓库是拿我们 **1.11.36 的 npm 包**、**直接在 `dist/` 编译产物上手工维护**的版本（无 `src/`），
> 所以每条都要按语义在 TS 源码里重写，不能 cherry-pick。

## 1. 对照结论

| 他修的 | 我们 1.14.0 | 处理 |
| --- | --- | --- |
| 流式首帧自愈（`routeStreamFrame` 无 buffer 时现建） | ✅ 已修（`transport/outbound.ts`，注释记「buffer 只在 onChunk 建 ⇒ 流式永远建不起来」） | 跳过 |
| `streaming` 配置开关 | ✅ 有，默认 `false`（他默认 `true`） | **不改**（见 §4） |
| `msg_seq` 严格递增防 `40054005` | ✅ 已修（2026-11-14） | 跳过 |
| `hasMarkdownSyntax` 补图片语法 | ✅ 已修且更强（`![` 直接命中，alt 含 `]` 也能判） | 跳过 |
| markdown 通道用重写后的 `rawText` | ✅ 已修（2026-12-06 审计，整条降级链都用重写版） | 跳过 |
| 图片上传失败不吞占位 | ✅ 有 `markdownImagesToPlainPlaceholder` 兜底 | 跳过 |
| 审批 `dispose` 时 `off` + 注销 dispatch | ✅ `approvalController?.dispose()` | 跳过 |
| 长消息分块逐块 `try/catch` | ✅ `outbound-buffer.ts` 内逐块有 try | 跳过 |
| **429/5xx 退避重试** | ❌ 无 | **做（P1）** |
| **`GROUP_DEL_ROBOT` / `GROUP_MSG_REJECT` / `C2C_MSG_REJECT`** | ❌ 无（只处理 `GROUP_ADD_ROBOT`） | **做（P0）** |
| **scheduler daily 分钟窗口补跑** | ❌ 无（跨分钟即永久漏） | **做（P0）** |
| 群发分条间隔 1.5s → 2.2s | 仍 `STEP_MS = 1500` | 可选（P2） |

## 2. P0-1：定时任务补跑

**现状**（`src/features/scheduler.ts` L154–172）

```ts
if ((task.time ?? '') !== hhmm) continue;          // 只在“这一分钟”命中
if (state.lastRun[task.id] === today) continue;    // 今天跑过就跳过
```

进程卡顿 / 系统休眠跨过那一分钟 ⇒ **这条任务当天永久不跑**（"每天早 9 点早安"就这么丢了）。

**修法**

- 命中条件从「等于当前分钟」改为「今天该时刻**已过**、且距今 ≤ 窗口（默认 30 分钟）、且今天未跑」
- 新配置项 `schedulerCatchUpMin`（默认 `30`，`0` = 关闭，退回严格命中）
- 窗口内只补一次（沿用 `lastRun === today` 记账）

**边界**

| 场景 | 行为 |
| --- | --- |
| 跨天（00:05 启动，昨天 23:50 的任务） | **不补**（只补当天） |
| `kind: 'once'` | 不受影响（仍按 `dueAt`） |
| 进程在窗口内重启多次 | 只补一次（`lastRun` 记账） |
| 用户手动改时间 | 按新时间算 |

**测试**：假时钟覆盖 跳过 1 分钟 / 跳过 5 分钟 / 超过 30 分钟不补 / 跨天不补 / 重复 tick 不双发。

## 3. P0-2：群事件台账

**现状**：`src/features/group-hub.ts` 只有 `handleGroupAddRobotEvent`（L347）；
机器人被移出群、对方关闭主动消息，我们**完全无感知** ⇒ 继续往死群发、继续对拒绝的会话重试。

**修法**

1. `handleGroupDelRobotEvent(data, opts)`
   - `appendLedger(dataDir, { ts, scope:'group', id: gid, leftAt: Date.now() })`
   - `chat-ledger` 增加可选字段 `leftAt?: number`
   - 面板/群列表对 `leftAt` 的群标注「已退群」
2. `handleMsgRejectEvent(data, opts)`（覆盖 `GROUP_MSG_REJECT` / `C2C_MSG_REJECT`）
   - 记 `rejectAt` + 原因，日志留痕
   - 主动消息发送前检查该标记：命中则**直接跳过**并在 diag 记一条，不再空转重试
3. 事件注册：与 `GROUP_ADD_ROBOT` 同一入口（装配处需确认 SDK 的事件订阅方式）

**边界**：事件缺失/字段不全时**只记 warn 不阻断**；`GROUP_ADD_ROBOT` 再次出现时清掉 `leftAt`。

**测试**：台账写入/读回、退群后发送被跳过、重新入群恢复、事件缺字段不抛。

## 4. P1：HTTP 退避重试

**现状**：`src/api/group-admin.ts` 两处 `fetch`（L150 token、L242 API 调用），**无 429/5xx 处理**。

**修法**

```ts
async function fetchWithRetry(url, init, opts = { retries: 3, baseMs: 1000, maxMs: 4000 })
```

- 仅对 `429 / 502 / 503 / 504` 重试；`Retry-After` 优先（支持秒数与 HTTP-date）
- 否则退避 `1s / 2s / 4s`（指数 + 上限）
- **发送类请求**依赖 `msg_seq` 幂等，可安全重试；`token` 请求单独限流（避免并发刷 token）
- 上层**不要再叠加重试**（当前调用方无重试，确认后接入）

**风险**：与出站队列的节奏叠加导致延迟；重试期间上层已超时 → 统一在 `sendRichOutbound` 记一条 diag。

## 5. P2（可选）：群发间隔

`src/channel-tools.ts:2470` 的 `STEP_MS = 1500` → `2200`（≈27 qpm，压在未认证 30 qpm 内）。
建议做成配置项而非硬编码，默认保持 1500，避免改变现有用户的分条节奏。

## 6. 明确不做

- **`streaming` 默认改 true**：QQ 平台流式只对 C2C 开放，默认开会让人误以为群聊也能流式；默认关是刻意选择。
- 其余 8 条他修过而我们已覆盖的（见 §1），不重复实现。

## 7. 交付

| 项 | 内容 |
| --- | --- |
| 版本 | **1.15.0**（次版本号，不再走补丁号） |
| 流程 | `feat/robustness` 分支 → PR → 合入 → release commit |
| 依赖 | 无新增 npm 依赖 |
| 测试 | 单测覆盖 §2/§3/§4 的边界；真机验：定时补跑、退群台账、限流重试 |

## 8. 验收清单

- [ ] 定时任务：把系统时间跨过目标分钟再回拨触发，任务在 30 分钟内补跑一次且仅一次
- [ ] 退群：被移出群后群列表显示「已退群」，不再往该群发
- [ ] 拒绝：对方关闭主动消息后，发送直接被跳过并留 diag
- [ ] 限流：模拟 429 + `Retry-After: 2`，请求在 2s 后重试成功
- [ ] 回归：现有 946 项测试不退化
