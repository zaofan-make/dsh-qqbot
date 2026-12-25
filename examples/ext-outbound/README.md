# 出站扩展（第六套扩展点：`outbound/`）

> 与 **入站扩展** 严格对称：
> 入站管「消息**进来**时改它 / 杀它」，出站管「消息**出去**时改它 / 杀它 / **补发媒体**」。

## 装哪儿

```
{数据根}/.qqbot-extensions/outbound/*.mjs      ← 只扫**直接子文件**（支持 .mjs / .js / .cjs）
{数据根}/extension-packs/<包>/outbound/*.mjs   ← 扩展包内的出站扩展同样自动装载
```

按 `export const order` 升序执行（默认 `0`；同值保持原文件名顺序）。放好之后 `/tools-reload`（回执里会打印「出站扩展: N 个」）。改文件即热重载，**不用重启宿主**。

## 最小形状

```js
export const name = 'my-outbound';
export const order = 0;            // 可选（v1.15.9+）：执行顺序，数字越小越先跑（兼容别名 priority）

export default async function onOutbound(ctx, next) {
  // …改正文 / 挂装饰（setKeyboard / setSuggestPrompt）/ 杀正文 / 补发…
  return next();
}
// 也支持 export async function onOutbound(ctx, next) {}
export async function onSent(result) { /* 可选：发送回执 */ }
export function dispose() { /* 可选（v1.15.9+）：重载或停用前清理定时器/全局注册 */ }
```

`ctx` 上的关键字段：

| 字段 | 说明 |
| --- | --- |
| `ctx.text` | 本条出站正文（只读；要改请用 `ctx.rewrite()`） |
| `ctx.kind` | `'text' \| 'markdown' \| 'media' \| 'card' \| 'forward' \| 'other'` |
| `ctx.source` | `'assistant/message' \| 'tool/call' \| 'tool/result' \| 'turn/end' \| 'unknown'` |
| `ctx.target` | `{ scope, peerId, targetId, msgId?, eventId? }` —— `peerId` 与 `targetId` 互通；**被动回复靠它自带的 msgId** |
| `ctx.turnId` / `ctx.chunkIndex` / `ctx.isLastChunk` | 回合内定位 |
| **`ctx.phase`** | `'send'` = 正文**发送前**；`'turnEnd'` = **回合真正结束** |
| `ctx.rewrite(t)` / `ctx.annihilate(why)` | 改写 / 消灭本条出站 |
| `ctx.transform(fn)` | 同步变换内容，返回一条、多条或 `null` / `[]` |
| **`ctx.setKeyboard(kb)` / `ctx.setSuggestPrompt(items)`** | ★ v1.15.9 一等公民装饰槽位：挂载内联按钮或私聊快捷建议气泡后直接 `return next()`，由宿主在最终正文块合发（`ctx.decorations` 只读当前快照）；在飞书等官方 IM 上 `setKeyboard` 会自动翻译为原生卡片按钮，支持可选 `confirm`（二次确认弹窗）与 `toast`（轻提示） |
| **`ctx.channel`** | ★ PR #164+/PR #174 只读渠道能力对象：`platform`（`'qq'`/`'lark'`/`'telegram'` 等）、`transport`、`isOfficialIm`、`limits` 及 `has('buttonCallback' \| 'buttonInputFill' \| 'buttonConfirm' \| 'cardUpdate' \| 'cardForm' \| 'suggestPrompt' \| 'reactions' \| 'threads')` |
| **`ctx.getConfig(defaults?)`** | ★ v1.15.9 读取本扩展设置页 JSON（与 `ext-panel` 文件名同口径，含原型污染防御） |
| **`ctx.sessionModel`** | ★ v1.15.9 只读当前会话生效模型快照 `{ provider, model, effort? }` |
| **`ctx.signal` / `ctx.deadlineMs`** | ★ v1.15.9 硬超时（默认 8s）中止信号与截止时间戳；超时后自动拦下迟到的改写与前台补发（不误杀已脱钩的 `ctx.background()`、不计熔断） |
| **`ctx.silenced`** | ★ v1.15.9 本回合处于静默态（`webTurnSilent` / 回复闸门拦截）时为 `true`，所有外发动作自动拒发（`rewrite` 仍可用以清理暂存） |
| `ctx.sendMedia({path\|url,text?})` / `ctx.send(text)` | 额外补发（**先被动、失败/超限自动转主动**） |
| **`ctx.send(text, { runChain: true })`** | ★ 补发时**重新过一遍出站链**，让下游扩展继续处理（见下「拆条补发」） |
| `ctx.background(fn)` | ★ **丢后台**：不 await、不阻塞正文（见下） |
| `ctx.note(msg)` | 审计/诊断一行（最坏丢日志，绝不抛） |

另有与前五套同款的统一能力：`emit / markdown / image / media / store / identity / api / kernel / appendSilent / appendWake / appendInterject / logger`。

> **`ctx.kernel` 现在真的有值了**（issue #135）。此前 `configureOutboundExtensions` 漏传，
> 出站扩展读 `ctx.kernel` 恒为 `undefined`，拿不到宿主注册的服务（如 `dshMeme`）。
> 现在和入站/命令/工具三套同口径，传的是本实例的 cordis Context。

### ★ 出站扩展 v2：多扩展和平共存（`setKeyboard` + `setSuggestPrompt` + `order` + `dispose`）

v1.15.9 起，想给消息挂按钮或私聊建议气泡时**不用再 `apiCall` 抢发 + `annihilate()` 截断链条**：

```js
export const name = 'my-suggest-bubbles';
export const order = -10; // 先于默认 order=0 的按钮扩展跑，先把正文标记剥干净

export function dispose() {
  // 热重载或停用时，宿主会在导入新模块之前先调这里清理全局钩子/定时器
}

export default async function onOutbound(ctx, next) {
  if (ctx.phase !== 'send' || ctx.source !== 'assistant/message' || ctx.silenced) return next();
  const cfg = typeof ctx.getConfig === 'function' ? ctx.getConfig({ enabled: true }) : { enabled: true };
  if (!cfg.enabled) return next();

  // 若调外部 API，直接传 ctx.signal 防超 8 秒硬超时后延迟双发
  if (ctx.target?.scope === 'c2c' && typeof ctx.setSuggestPrompt === 'function') {
    ctx.setSuggestPrompt(['选项 1', '选项 2']); // ≤3 条、每条按码点截 ≤20 字、群聊自动剥离
  }
  return next(); // 放行给下游扩展（如情绪按钮 ctx.setKeyboard），宿主在最终正文块统一合发
}
```

- **老扩展 100% 向下兼容**：不声明 `order` / `dispose` 的老扩展顺序与行为不变；发扩展市场时可用 `typeof ctx.setSuggestPrompt === 'function'` 做双模探测，兼顾旧版插件。
- **热重载与 CJS 支持**：修改或停用带 `dispose()` / 思考回调的 `.mjs` / `.cjs` / CommonJS `.js` 扩展时，宿主会先摘除活跃表、调用 `dispose()` 并清缓存/推进代次，重新启用未改文件也会干净重初始化；CJS 裸函数导出保留文件名，不会误用 `Function.name`。

### ★ 拆条补发：`ctx.send(text, { runChain: true })`

默认 `ctx.send()` **不经过出站链**（这是**有意的防递归设计**：链里的扩展自己再调 `send`
会无限套娃）。所以「把一条回复拆成多条补发」时，后续分条里的 `[表情:]` / `[MEDIA:]`
下游扩展看不到 —— 这正是 issue #135 报的现象。

传 `runChain: true` 即可让补发重新过链。

> **⚠️ 顺序陷阱（必读）**：在 `onOutbound` 里 `await ctx.send(...)` 会**立刻**把内容发到 QQ，
> 而 `ctx.text` 本身要等整条链返回后才由外层发送。所以下面这种写法会让用户收到
> **`parts[1], parts[2], …, parts[0]`（第一段跑到最后）**：
>
> ```js
> // ❌ 错的：第一段会被拖到最后
> ctx.rewrite(parts[0]);
> for (const p of parts.slice(1)) await ctx.send(p, { runChain: true });
> return next();
> ```
>
> 另外外层 `sendRichOutboundNow` 有 **8 秒硬超时**（`EXT_HOOK_TIMEOUT_MS`），
> 后续分条里多次上传图片一旦超时，外层会拿**未改写的原文**再发一遍，导致重复。

**正确写法：自己接管整条发送，按序全发完再清空原正文**

```js
export default async (ctx, next) => {
  if (ctx.phase !== 'send') return next();       // 只在正文发送前做，别在 turnEnd 重发
  const parts = split(ctx.text);
  if (parts.length <= 1) return next();

  for (const p of parts) {
    await ctx.send(p, { runChain: true });       // ← 按原顺序全部走子链
  }
  ctx.rewrite('');                               // ← 清空原正文，避免外层重复发送
  return next();
};
```

> `ctx.rewrite('')` + `return next()` 比 `annihilate()` 安静：外层看到空正文会直接静默结束，
> 不会额外打一条 `logger.error`。

**更省事的替代**：如果只是单纯拆条、不依赖「让下游扩展看到补发内容」，
用 `ctx.transform(fn)` 更合适 —— 它在**链尾**执行（下游 `01-meme` 已把 `[MEDIA:]` 改写完），
天然保序，还自带 500ms 间隔和分块。

**四条安全线（都是自动的，不用你管）**：

1. **自动跳过调用方自己** —— 否则 `A → send(runChain) → 链又跑 A` 就是死循环；
2. **重入深度上限 8 层** —— 超了直接放弃并 `logger.warn`；
3. **不碰 `sendRichOutbound` 的队列锁** —— 只调纯内存的 `runOutboundChain`，
   避免和外层自己死锁；
4. **每次根调用共享补发预算（20 次子链补发）** —— 只卡深度挡不住「兄弟分支相乘」：
   每层都往不同分支各补发一次时，深度仍只等于"沿途扩展数"，**条数是乘积**
   （实测 3 个扩展各拆 2 段 ⇒ 一条回复变 78 条，5 个 ⇒ 6330 条）。
   预算沿调用链传递（**不是**进程级全局开关，多实例并发不会互相吃配额），
   耗尽后 `ctx.send` 返回 `false` 并 `logger.warn`（只打一次，不刷屏）。
   口径是 `ctx.send({ runChain })` 的**调用次数**，不是最终发出的消息条数。

> **执行范围**：`runChain: true` 是**从头重跑整条出站链**（跳过调用方自己与
> `skipExtensions`），**不是**「只跑排在调用方后面的下游扩展」。
> 如果有扩展 `00-prefix` 排在调用方 `01-split` 前面，`00-prefix` 会**再跑一次**
> —— 需要时用 `skipExtensions` 显式跳过。

**跑完链之后它会自动**：

- 优先用 `result.messages`（下游若调过 `ctx.transform` 拆分/丢弃，结果只在这里；
  返回空数组表示「明确丢弃」，不会回退发原文）；
- 按 `parseOutbound` 拆段，**媒体段走 `sender.sendMedia`、文本段过 `stripDirectives` 去指令去空白**；
- `qqbot-media://` 当素材引用处理（忽略大小写，不会拼到 cwd 上变成假路径）；
- 被 `annihilate` 就返回 `false` 且不发。

**可选参数**：`skipExtensions?: string[]` 再追加要跳过的扩展名
（外层 `opts.skipExtensions` 会被自动继承，不会被覆盖掉）。

## ★ 两条铁律（都是真机踩出来的）

### 1. 一段回复会被拆成多个正文块 ⇒ **配图只放 `phase === 'turnEnd'`**

一段「正文 → 工具调用 → 正文」的回复，每段都各走一次出站链。在 `'send'` 阶段配图，
**第一段根本不是回合最后一块**，于是要么不配、要么配两张。

`'turnEnd'` 阶段由 `transport/outbound.ts` 的 `turn/end`（`flush()` 之后）触发，
此时 `ctx.text` 就是该回合**权威的最后一块正文**，而且正文早发完了 —— 慢活随便干。

### 2. 重活必须 `ctx.background()`，**绝不能 await**

> 「图片自动发送的进程压根就不该和正文有关，唯一有关的只是从出站消息里读取到底是什么内容。」

出站链与正文**唯一的联系是"读一眼正文写了什么"**。选图、算分、编码向量、发图这些
一律丢后台，然后**立刻 `next()` 放行**：

```js
export default async function onOutbound(ctx, next) {
  if (ctx.phase !== 'turnEnd') return next();          // ① 只认回合结束
  const safeNext = typeof next === 'function' ? next : () => undefined;
  if (typeof ctx.background === 'function') {
    ctx.background(() => pickAndSend(ctx));            // ② 重活丢后台
    return safeNext();                                 // ③ 立刻放行正文
  }
  return pickAndSend(ctx);                             // 老宿主兜底
}
```

⚠️ 后台跑时 `next` 是 `undefined`，而业务函数里到处是早期 `return next()`
⇒ 必须传一个 **安全 next**（实测踩过 `next is not a function`）。
⚠️ 反面教材：曾在链上**同步**扫全库 1892 张图 + 首次向量编码（十几~几十秒），
结果把 `sendRichOutbound` 的 3 秒硬超时打满 ⇒ **连正文都发不出去**（QQ 里什么都没有）。

## 示范：`sticker-semantic.mjs`（按正文自动配表情包）

拷到 `outbound/sticker-semantic.mjs` 即生效。它做两阶段召回：

1. **阶段1**：随机抽 `POOL`(=300) 张 → 收集这些图的 `tags`（几百个关键词）→
   用**本地小模型**（`bge-small-zh`，没有就退化成字符 bigram）给 query 打关键词分
   → 选出最贴的那个关键词。
   另加**存在性闸门**：最高分要过 `均值 + GATE_K*标准差`，并过绝对地板
   （`FLOOR_EMBED`/`FLOOR_BIGRAM` —— **两个算法的分数量级差 10 倍，必须分两套**）。
2. **阶段2**：拿选中的关键词**回全库精确搜**（`tags.includes`，零模型开销）→ 随机取一张发出。

query 取**末句**（一段话常混着寒暄/技术/情绪，整段进向量会被平均掉）；
`msgText`（群友原话）**不进向量**、只用于「梗命中」加分。

### 它的两级开关

| 级别 | 文件 / 工具 | 缺省 |
| --- | --- | --- |
| 总开关（全局） | `data/auto-sticker.json`（工具 `sticker_auto`） | **开** |
| **隔离（白名单）** | `data/sticker-semantic-scope.json` | **whitelist + 空名单 = 谁都不发** |

```json
// data/sticker-semantic-scope.json
{ "mode": "whitelist", "targets": ["group:<群openid>", "c2c:<用户openid>"] }
```

匹配用 `<scope>:<目标id>`，也接受**只写裸 openid**（手写方便）；
`mode: "all"` 才恢复「所有目标都生效」。
**读不到 / 读坏了都从"不发"这一侧失败** —— 隔离的东西宁可哑火，不能漏发。

用工具管理（实现见 `examples/ext-tools/sticker_auto.mjs`）：

```
sticker_auto {action:'status'}                        // 总开关 + 名单
sticker_auto {action:'scope-add', target:'group:<群openid>', label:'群名'}
sticker_auto {action:'scope-remove', target:'group:<群openid>'}
sticker_auto {action:'scope-mode', mode:'whitelist'|'all'}
```

### 排障

失败**全是静默的**（异常被吞、找不到文件就 return），所以它自带一行式诊断日志：

```
{数据根}/.qqbot-extensions/data/sticker-semantic-diag.log
```

每步都留痕：`skip:scope` / `skip:cooldown` / `stage1` / `skip:below-floor` /
`skip:not-salient` / `stage2` / `sent` / `send-failed` / `error`。
`CONFIG.FORCE = true` 是**故意留的排障开关**：跳过所有判断、无条件发库里第一张 ——
用来区分「出站链压根没被调用」和「链通了但选图逻辑不发」。

## 通过全局 API 给别的扩展用

```js
const ob = globalThis[Symbol.for('im-qqbot.outbound')];
ob.send('文本');  ob.sendMedia({ path });  ob.last();  ob.active();
// 本插件自留：ob.embed(query, passages) / ob.embedAvailable()（本地小模型，用于给关键词打分）
```

## 熔断

同一个扩展**连续 5 次抛错**会被停用（不拖累其它扩展和正文；v1.15.9 起因 `ctx.signal` 超时中止引发的抛错不计入熔断），
`/tools-reload` 或 `resetOutboundBreaker(name?)` 复位；`listOutboundExtensions()` / `outboundActive()` / `lastOutboundCtx()` 供自检。

## 另一个示例：`strip-protocol-tails.mjs`（清掉工具协议残尾）

来历：issue #122 的建议 2。**核心故意不做这层清洗** —— 往每个群里静默吞正文的代价太大，
所以这里给一个「想要就用」的示例：复制到 `outbound/` 即生效。

它会剥掉**结尾**的协议残尾：

```
你好呀
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>
```

⇒ 实际发出的是「你好呀」；如果整条只剩标签，就 `annihilate`（等同本回合没说话）。

⚠️ 两个坑（文件注释里也写了）：

1. **竖线是两个连续的全角竖线**（`U+FF5C` ×2），不是常见的单竖线写法 ——
   按单竖线写正则会一个都匹配不到；
2. **`turnEnd` 阶段必须直接 `next()`** —— 那里 `rewrite` 会被宿主当成「补发正文」，
   同一段内容会变成两条消息（实测）。

因为只剥结尾，所以 Markdown 表格、正文中间提到 `</invoke>` 的技术讨论、代码块里的标签
都不会被动。示例文件末尾附了 7 条实测用例（含 3 条反向断言）。
