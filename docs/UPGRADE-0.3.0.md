# DSH 0.3.0-alpha.1 升级适配说明

> 2026-12-13。目标：**提前适配 `dsh` 0.3.0-alpha.1 的破坏性变更，同时保持对 0.2.2-rc.3 完全兼容。**
> 覆盖：已核对到 `0.3.0-rc.1`（仓库 `bb6cdc3`，其 `docs/upgrade-guide` **没有**新增目录）。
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
所以：**拿不到 agent 就不启用 `agent-registry`**，否则回落 `mount-time`。
agent 来源：`opts.agent` 优先，没有则 `lookupAgentByCtx()` 按 `rec.agentCtx === ctx || rec.agent.ctx === ctx` 反查
（不改 `mountChannelTools` 调用点，避免影响 0.2.2 的 `enabled` 判据）。
`set()` 失败或条件工具被删光时，按代次校验后清空该 Agent 的旧集合（`set(agent, [])`），保持 fail-closed。

### ⚠️ 导出子路径（二次审查修正）

`AgentToolRegistry` 在 0.3 **不从主入口导出**：`package.json` 有 `"./pipeline"`，
主入口 `lib/index.js` 里没有运行时导出（`index.d.ts` 只有 `export type`）。
所以探测顺序必须是：

```
@deepseek-ai/dsh-tools/pipeline   ← 0.3 真正的位置
@deepseek-ai/dsh-tools            ← 兜底（若将来主入口 re-export）
```

只探主入口会恒得 `undefined`，整条 0.3 分支变成死代码。探测结果做进程级缓存。

### 二次审查（2026-12-13）落地的 4 处修正

| # | 问题 | 处理 |
| --- | --- | --- |
| 1 | 构造器只探主入口 ⇒ 0.3 上死代码 | 改按 `/pipeline` → 主入口顺序探测 + 缓存 |
| 2 | 0.3 分支 `provider/model` 硬编码 `''` ⇒ 按服务商过滤的工具被 100% 误杀 | 抽 `resolveMountRoute()`，复用 mount-time 的两个真相源 |
| 3 | `visibleToolNames` 是 fail-open，与契约相反 | 改 **fail-closed** + `onError` 回调 |
| 4 | `dropAgentToolRegistry` 是死代码 | 在 `ensureAgentToolRegistry` 里只挂一次 `ctx.on('dispose')` 调它 |

**一处刻意偏离审查建议**：审查要求在各 `mountChannelTools(...)` 调用点补传 `agent:`。
未采纳 —— `opts.agent` 也参与 mount-time 的 `enabled` 判据，补参数会改变 0.2.2 行为。
改为在 0.3 分支内 `lookupAgentByCtx()` 按 `rec.agentCtx === ctx || rec.agent.ctx === ctx` 反查，
与 mount-time 内部扫描同源，调用点零改动。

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

### 三轮审查再落地（2026-12-13）

| # | 问题 | 处理 |
| --- | --- | --- |
| 1 | 无条件 `await loadAgentToolRegistryCtor()` 会让出微任务，破坏 0.2.2 同步挂载时序 | 新增同步 `peekAgentToolRegistryCtor()`；只有「无 resolve 且有 include」才 `await` 探测 |
| 2 | `lookupAgentByCtx` / 路由解析用 `qqCh?.manager`，与 mount-time 的 `findManagerByRoot(extRoot)` 不一致（多实例会扫到别的 Bot） | 统一 `mgrForMount = findManagerByRoot(extRoot) ?? qqCh?.manager ?? bridgeCh?.manager`，三处共用 |
| 3 | 两条路径各写一份 `enabled(env)` 入参，provider/model/manager 会漂移 | 抽 `buildEnabledEnv(agentObj)`，mount-time 与 agent-registry 共用 |
| 4 | `reg.set()` 失败时「放行全部」与 fail-closed 矛盾 | 改为按代次清空旧集合（四轮已进一步收紧，见下） |
| 5 | dispose 回调可能误删重建后的新 registry | 回调内加 `registryStore().get(key) === bundle` 身份校验 |
| 6 | `loadAgentToolRegistryCtor` 无法测真实导出路径 | 加可注入 `importer` 参数（不污染缓存）+ 无参真加载冒烟测试 |

### 四轮审查再落地（2026-12-13，提交 dc99c4c 之后）

| # | 问题 | 处理 |
| --- | --- | --- |
| 1 | **阻断**：`mgrForMount` 声明晚于 `lookupAgentByCtx` 调用 ⇒ TDZ 被 catch 吞掉、反查恒 undefined、0.3 分支死代码 | 把 `mgrForMount` / `resolveRouteForAgent` / `buildEnabledEnv` 全部前移到 `lookupAgentByCtx` 之前 |
| 2 | `run()` 执行环境缺 `model`，与 `enabled(env)` 不同源 | 抽 `resolveRouteForAgent()`，两条路共用；`run` 的 env 补 `model` |
| 3 | `reg.set()` 失败时保留旧映射 ⇒ 本该隐藏的工具继续可见（违反 fail-closed） | 加挂载代次：旧挂载不许覆盖新结果；仍是最新时 `set(agent, [])` 强制清空 |
| 4 | 条件工具全没了时旧集合残留 | `pendingConditional.length === 0` 且有 registry 时同样按代次清空 |
| 5 | 0.3 第 1 步工具表抖动：`visibleToolNames` 是 async，即使 `enabled` 全同步也让出微任务，`reg.set()` 落到 assemble 快照之后 | 新增 `visibleToolNamesSyncFirst()`：全同步 ⇒ 返回数组（零 await），遇到 thenable 才转异步 |
| 6 | 首次挂载要 await 两次动态 import，同样可能错过快照 | 0.3 形状下启动预热 `loadAgentToolRegistryCtor()`（0.2.2 不触发、零 import） |

### 五轮收尾（2026-12-13，提交 5315a72 之后）

| # | 问题 | 处理 |
| --- | --- | --- |
| 1 | `isThenable(result)` 落在逐项 try 外：`then` getter 抛错会让异常逃出，调用方把**整批**条件工具清空 | 移进逐项 try，失败只让该项 fail-closed |
| 2 | `resolveRouteForAgent` 单字段缺失时回退不完整（只回退了 provider、或把运行时 model 覆盖掉） | 改为按字段分别兜底；匹配顺序改成先按 agent 对象精确匹配，再回落按 ctx |
| 3 | `canUseAgentRegistry` 只判 `!== undefined && !== null`，但 WeakMap 要求对象 | 收紧为 `typeof agent === 'object' && agent !== null` |

### 实跑 0.3 时优先冒烟这 4 条（本机 Node 不满足，暂未执行）

1. 新建/恢复会话 + `agent/pre-step` 裁剪摘要
2. 私聊/群聊工具调用与 `enabled()` 可见性
3. `approval/request` 与 `user-questions/request`
4. `/bot-model` 拉取模型列表与切换

## 6. 验证

- `npx tsc --noEmit` ✓
- `src/features/tool-visibility.test.ts` **27 passed**
  （三档探测 + 启用条件 + 可见名 + fail-closed/onError + `/pipeline` 探测顺序 + 作用域缓存与释放）
- 全量 `npx vitest run`：**946 passed / 3 failed**（五轮收官实测）
  （缺 `~/.dsh/models/bge-small-zh` 的 classify-accuracy / four-source，以及 idle-evictor 时序）
- 在 0.2.2-rc.3 运行时实测 `ToolsService.prototype`：`register` ✓ `resolve` ✓ `restrict` ✓
  `include` ✗ `AgentToolRegistry` ✗ ⇒ 探测判为 `'when'`，**旧版行为与升级前完全一致**
