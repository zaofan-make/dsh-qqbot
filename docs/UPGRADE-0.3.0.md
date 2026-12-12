# DSH 0.3.0-alpha.1 升级适配说明

> 2026-12-13。目标：**提前适配 `dsh` 0.3.0-alpha.1 的破坏性变更，同时保持对 0.2.2-rc.3 完全兼容。**
> 本文记录「读了哪些升级文档 → 哪些真的影响本插件 → 代码怎么改的 → 怎么验证」。

## 1. 逐篇读过的升级文档

仓库 `deepseek-ai/deepseek-harness`，`docs/upgrade-guide/`，从本插件当前宿主版本之后全读：

| 版本 | 篇数 | 与本插件的关系 |
| --- | --- | --- |
| `v0.2.3-alpha.1` | 1（Node 24.22.3 要求） | 环境要求，非代码 |
| `v0.2.3-alpha.2` | 30 | 命中 1 篇（工具注册表） |
| `v0.2.3-alpha.3` | 25 | 复核后无影响 |
| `v0.2.3-alpha.4` | 25 | 复核后无影响 |
| `v0.3.0-alpha.1` | 1（移除 client-ui-rewind） | 未使用该 bundle |

## 2. 真实依赖面（先量，再改）

插件对宿主的**运行时 import 只有 5 个符号**（`src/**/*.ts`，排除 `.d.ts`）：

```
@deepseek-ai/cordis      Context（类型）
@deepseek-ai/dsh-llm     ContentBlock（类型）、createUserMessage
@deepseek-ai/dsh-session SessionId（类型）
@deepseek-ai/dsh-tools   defineTool
@deepseek-ai/dsh-settings installSettingsSection（仅类型 stub；运行时是动态探测，见 src/index.ts）
```

逐个在 0.3.0-alpha.1 的发布包里核对：`defineTool`、`createUserMessage`、`ContentBlock`、`SessionId` 全部仍在。
`installSettingsSection` 在 **0.2.2 与 0.3 里都不存在**（两版都只导出 `SettingsConflictError` / `SettingsForms` / `redactSecrets`），
所以它不是本次升级带来的断裂；设置面板本来就由本包自带的 `settings-host.js` 提供。

## 3. 唯一真正的破坏性变更：工具条件可见性

`v0.2.3-alpha.2 / tool-registry-roots`：

- 移除 `ctx.tools.resolve()`（本插件用它做能力探测）
- 移除 `register(tool, { when })` 的第二参数
- 新增 `ctx.tools.include(registry)` 与 `AgentToolRegistry`

### 原来的问题

```ts
const whenSupported = typeof ctx.tools.resolve === 'function';
```

0.3 里 `resolve` 没了 ⇒ 这个探测恒为 `false`，代码**静默**退化成「挂载时判一次」，
日志里也看不出是"宿主不支持"还是"配置真的关了"。

### 现在的做法：三路探测（`src/features/tool-visibility.ts`）

| 档位 | 判据 | 行为 |
| --- | --- | --- |
| `when` | `ctx.tools.resolve` 存在 | 0.2.2 线，**照旧** `register(tool, { when })`，步骤级重算 |
| `agent-registry` | `ctx.tools.include` + 运行时能拿到 `AgentToolRegistry` | 0.3 线，条件工具进 `AgentToolRegistry`，按 Agent `set()` |
| `mount-time` | 其余 | 更老的宿主，挂载时判一次（既有兜底） |

**为什么优先级不能反**：0.3 同时有 `register` 和 `include`，但没有 `resolve`，
所以 `when` 优先不会误判；两版行为因此完全按宿主能力分流。

### ⚠️ 刻意保守的一处

`AgentToolRegistry.getAll(scope)` 在 scope 有值、但**该 Agent 没被 `set()` 过**时返回 `[]`
（读 0.3.0-alpha.1 源码确认）—— 换句话说，拿不到 agent 还用它，等于把这个 Agent 的工具**全部抹掉**。
所以：**只有本次挂载拿得到 `opts.agent` 时才启用 `agent-registry`**，否则回落 `mount-time`。
`set()` 失败时还有一层「放行全部」兜底（宁可多给，不可全丢）。

### 能力对照

| 能力 | 0.2.2-rc.3 | 0.3.0-alpha.1 |
| --- | --- | --- |
| 工具注册 | `register(tool)` | 同左 |
| 条件可见 | `register(tool, { when })` 步骤级 | `AgentToolRegistry.set()` 按 Agent |
| 每步重算（拿得到真实 provider/model） | ✅ | ⚠️ 需接步骤事件，本版**未做**，按挂载时求值（与老路径同一判据） |
| `restrict()` | ✅ | ✅ |
| 设置面板 | 自带 `settings-host.js` | 同左 |

## 4. 复核后确认无影响

| 升级项 | 版本 | 结论 |
| --- | --- | --- |
| `dsh-session` 不再是插件、拆成 `session-store` / `session-data` | alpha.3 | 本包 `cordis.patch.yml` 只插 `im-qqbot` 一行，未点名旧包；代码只 import `SessionId` 类型 |
| `ctx.emit()` 同步错误合成 `AggregateError` | alpha.3 | 生产代码不直接 `emit`（只有测试桩） |
| dispatch 中被注销的监听器不再执行 | alpha.3 | 本插件未在派发过程中注销监听器 |
| `ui-slots` / `ui-primitives` / `ui-dockkit` 改动态插件包 | alpha.2 | 0.3.0-alpha.1 的 `dsh-client-ui-slots` 仍导出 `.` 与 `./client`，`dsh.client.inject` 声明可用 |
| 客户端 React 18 → 19 | alpha.2 | 客户端是手写 bundle，`require('react')` + `createElement`/hooks，未用被移除的 API |
| `ToolExecution.parent` 变对象 | alpha.3 | 未使用该字段 |
| `MALFORMED_RESPONSE` → `INVALID_TOOL_ARGUMENTS` | alpha.2 | 未按错误码分类 |
| `apply_patch` 默认值、forge、CUA、message-feedback、time-context、headless preset | — | 与本插件无关 |

## 5. 环境要求（不阻塞代码适配）

0.3 要求 Node `^24.22.3 || >=26.13.1`。本机当前 `v24.18.0`，
所以**要在本机实跑 0.3 需先升 Node**；本次适配在 0.2.2-rc.3 上完成验证，未改动运行环境。

## 6. 验证

- `npx tsc --noEmit` ✓
- `src/features/tool-visibility.test.ts` 10 passed（三档探测 + 启用条件 + 可见名计算）
- 全量 `npx vitest run`：**929 passed / 3 failed**，失败的 3 个是既有环境项
  （缺 `~/.dsh/models/bge-small-zh` 的 classify-accuracy / four-source，以及 idle-evictor 时序）
- 在 0.2.2-rc.3 运行时实测 `ToolsService.prototype`：`register` ✓ `resolve` ✓ `restrict` ✓
  `include` ✗ `AgentToolRegistry` ✗ ⇒ 探测判为 `'when'`，**旧版行为与升级前完全一致**
