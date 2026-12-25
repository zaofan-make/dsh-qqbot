# 启动钩子示例（`examples/ext-hooks/`）

这些文件是给 `{数据根}/.qqbot-extensions/hooks/` 用的**启动钩子**（第四套扩展，v1.8.9+）。

**插件启动时会自动把它们铺进去**（与 `tools/`、`botplay/` 的示例同一时机、同一纪律：**只补不存在**、
绝不覆盖你改过的，因此也不会重复搬）。当然你也可以手动复制。

## 和 tools / commands / botplay 的区别

| 扩展 | 放哪 | 谁触发 |
|---|---|---|
| `commands/` | `{数据根}/.qqbot-extensions/commands/*.mjs` | 用户敲 `/命令` |
| `tools/` | `{数据根}/.qqbot-extensions/tools/*.mjs` | **LLM 调用**该工具 |
| `botplay/` | `{数据根}/.qqbot-extensions/botplay/*.mjs` | 有人点卡片按钮 |
| **`hooks/`** | `{数据根}/.qqbot-extensions/hooks/*.mjs` | **插件启动时自动跑一次**（没人调用也跑） |

典型用途：恢复上次没跑完的长期任务、注册监听、起定时器、预取数据、启动自检。

## 契约

```js
// {数据根}/.qqbot-extensions/hooks/my-hook.mjs
export async function run(env) {          // 必需：启动时执行一次（async 可以，返回 Promise 也行）
  env.logger.info(`插件 v${env.pluginVersion} 起来了`);
  const t = setInterval(() => { /* … */ }, 60_000);
  t.unref?.();
  env.registerDispose(() => clearInterval(t));   // 清理（可选，见下）
}

export async function dispose(env) {      // 可选：插件卸载 / 宿主退出 / 重建网关时调用
  env.logger.info('收尾完成');
}
```

三种写法都认（挑一种就行）：

```js
export function run(env) {}                       // ① 具名导出（最直白）
export default { name: 'x', run(env) {}, dispose(env) {} };   // ② 对象默认导出（与 tools 同风格）
export default async (env) => {};                 // ③ 裸函数默认导出（最短）
```

### `env` 里有什么

| 字段 | 说明 |
|---|---|
| `ctx` / `kernel` | 插件自己的 cordis Context（"遥控器"）：`ctx.on()` / `ctx.get()` / `ctx.webServer.register()` …（`env.kernel` 与 `env.ctx` 同引用） |
| `logger` | 插件 logger（`info/warn/error/debug`）。建议日志前缀写 `[ext-hook:<名字>]` |
| `dataRoot` | 数据根目录（= `.qqbot-extensions` 的父目录） |
| `config` | 当前实例配置对象（只读用途；要改设置请走设置页） |
| `registerDispose(fn)` | 注册清理函数（返回 Promise 也行）；与导出的 `dispose()` 一样在卸载时被调用，**逆序**执行 |
| `pluginVersion` | 插件包版本号（如 `2.1.0`），可按版本做分支 |
| `hookFile` | 本钩子的绝对路径（调试/自报家门用） |
| `channel` | 只读渠道能力对象（`channel.platform` / `channel.transport` / `channel.has('cardUpdate' \| 'reactions' \| 'threads' \| ...)`） |
| `caps` | 与 tools / commands **同一套**能力包：`markdown/sendCard/updateCard/image/media/api/store/at/appendWake/onGatewayEvent/…` |
| `store` | `caps.store` 快捷方式：`load()` / `save(obj)`，落 `{数据根}/.qqbot-extensions/hooks/data/<文件名>.json` |

> `caps` 在"没有会话"的启动期天然拿不到发送/会话类能力（没有 `replyTarget`、没有 `agent`）——
> 这类调用会安静地返回 `false`，不会抛错。启动期真正有用的是 `store` / `api` / `ctx` / `caps.onGatewayEvent`。
>
> 💡 **监听官方 IM 表情回应与卡片控件事件（DSH 0.4.0+ · PR #174 / PR-E）**：启动钩子可通过 `const off = env.caps.onGatewayEvent(['IM_REACTION', 'IM_SELECT', 'IM_CHECK'], (_type, data) => { ... })` 被动监听已认领官方机器人的表情回应、下拉选择与复选框勾选（零 AI 唤醒、零 Token；`IM_SELECT`/`IM_CHECK` 附带按 `(chatKey, messageId, userId)` 从空态累积的 `data.stateSnapshot`），并用 `env.registerDispose(off)` 退订。

## 两条硬纪律（插件侧保证的）

1. **单个钩子抛错绝不影响插件启动、也不影响其它钩子**：每个钩子独立 try/catch，失败只记警告并继续。
2. **异步钩子不会把启动拖死**：单钩子超时 **30s**，超时只告警并放行（它仍在后台跑，插件不会被强杀）。
   另外：`hooks/` 目录**不存在或为空 = 完全安静**（不报错、不刷日志）；每个钩子的名字与结果
   （成功 / 失败 / 超时）都会写到日志里。

> ⚠️ 超时**不会**真的杀掉钩子的代码（Node 里没法安全强杀 promise），所以别把长任务（下载大文件、
> 长时间轮询）直接写在 `run()` 里 —— 用 `setInterval` / 后台异步跑，`run()` 本身尽快返回。

## 示例说明

### `hello-hook.mjs` — 最小可跑（日志型）

不需要任何宿主状态：启动打一行日志、用 `store` 记"这是第几次启动"、卸载打一行再见。
拿它确认"启动钩子这条链路是通的"。

### `session-watch-hook.mjs` — 注册监听 + 收尾

演示三件"必须自己收尾"的事：`ctx.on('session/event', …)` 订阅宿主事件、起一个 60s 的统计定时器、
把统计结果落盘；收尾同时用了 `env.registerDispose(fn)` 与模块级 `dispose(env)` 两条通路
（还有 `run`/`dispose` 竞态的 `cancelled` 兜底写法，可以直接抄）。

### `data-root-guard.mjs` — 让 AI「能读 dataRoot、不能写 dataRoot」（安全阀）

**问题**：工作区里如果放着数据根（`dshqqbot/` 默认就建在工作区里），那 `workspace-write` 沙箱
是**拦不住**写数据根的 —— 沙箱只认"工作区"这一层边界，没有子目录排除机制。AI 一句
`write("\u6570\u636e\u6839/xxx.txt")` 就能把插件自己的配置/扩展/表情包写坏。

**做法**：钩子监听 `tools/pre-execute`（瀑布流），凡是**写类工具**的目标路径落在数据根里，直接
`deny` 并给出人话原因。**读一律放行**（沙箱本来就不限读）。

```js
ctx.on('tools/pre-execute', async (exec, next) => {
  // exec.arguments.file_path / exec.arguments.path ...
  return { kind: 'deny', reason: '禁止写入插件数据目录…' };
});
```

| 项 | 值 |
|---|---|
| 拦截的工具 | `write` / `edit` / `str_replace_editor` / `notebook_edit` / `multi_edit`（取 `file_path` / `path`）；`apply_patch` **从补丁文本的文件头抠**（`*** Update/Add/Delete File:`、`*** Move to:`），抠不出就放行 |
| 判定基准目录 | **宿主 `workingDirectory` 服务的 `get(session)`**（读已提交的有效目录，无 FS I/O）。**拿不到就不猜** —— 相对路径直接拒绝，绝不回落 `header.cwd`（那是 `cd` 之后**又会失效**的方向） |
| 链接绕过 | 两侧路径都先还原成**真实路径**（最近已存在祖先 `realpath` + 剩余尾部拼回）再比较 |
| 大小写 | 只在 Windows / macOS 上归一（Linux 区分大小写，无条件小写会把不同目录误判成同一个） |
| 无盘符的根相对路径 | Windows 上 `\work\x` / `/work/x` → **直接拒绝**：`isAbsolute()` 按**进程盘符**解析，宿主写工具可能按**会话盘符**解析，不知道就不猜 |
| 状态文件 | `{数据根}/.qqbot-extensions/.state/data-root-guard.json` |
| 诊断日志 | `{数据根}/.qqbot-extensions/.state/data-root-guard-diag.log`（启动时写 2 行；工具调用中仅在拦截时写；超 512 KB 轮转成 `.1`） |

> ⚠️ 老写法 `ctx.sessionProjections.stateOf(session, 'workingDirectory')` **在宿主里已 `@deprecated` 并移除**
> —— 调它只会拿到 `undefined`，然后静默回落 `header.cwd`，等于把漏洞留在原地。别抄那个。

**它自己不会开**：钩子只负责"拦"，开不开由 `inbound/wake-permission.mjs` 的档位决定 ——
把某个身份档配成带 `+protect` 后缀的（如 `workspace-write+protect`），切到那一档时它才会写
`{"protect":true}`；**默认 `protect:false`，装上完全不咬人**。

> ⚠️ **拦不住的**（诚实说明）：① **shell 命令**（`pwsh` / `bash` 里 `Set-Content …`）；
> ② "先写个脚本再执行"；③ 补丁格式变体（`apply_patch` 抠不出 `*** … File:` 头时就放行）；
> ④ **状态文件缺失 / 损坏 / 写不进去 ⇒ 按「不保护」放行** —— 只影响"少保护"，不会误伤正常写入
> （切档时写失败会发消息告警，不静默）。
>
> 这个钩子管的是**首层工具调用**这条路，不是 OS 级隔离。要更狠只能上 ACL / 低权限账户 / 容器。

## 怎么确认跑起来了

启动后在插件日志里找这几行（`{名字}` 是 `name` 导出，不写就是文件名）：

```
[ext-hook] 发现 2 个启动钩子，开始执行（单钩子超时 30000ms）
[ext-hook:hello] 你好，插件 vX.Y.Z 启动完成；数据根 = …
[ext-hook] ✓ hello-hook (hello-hook.mjs) 12ms
[ext-hook] 启动钩子执行完毕: 成功 2 / 失败 0 / 超时 0
```

想停掉某个钩子：把文件挪出 `hooks/` 或改名成 `.mjs.bak`（非 `.mjs/.js/.cjs` 一律不扫描）；
**改完要重启插件/宿主才生效**（钩子只在启动时跑，没有热重载）。
