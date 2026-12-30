# 扩展契约（写 dsh-qqbot 扩展前，先读这一份）

> 适用版本：**v1.9.2+**（本文写的就是当前真实实现，不是设想）
> 面向：给 QQ 机器人写扩展的用户 / 让 AI 帮你写扩展的人
> 配套：用户手册 `README.md` §用户扩展、`docs/USER-GUIDE.md` §统一能力包、入站中间件详解 `examples/ext-inbound/README.md`

---

## 0. 一句话

**六套扩展点，一套能力包。** 你在哪一套里写代码，拿到的能力面都一样 ——
不用记六套 API，也不用"自己接生"发消息/存数据/调官方接口这些事。

```
                    ┌─────────────── 统一能力包（makeExtCaps）───────────────┐
  tools/      env ──┤ text markdown markdownCard card media image voice video file│
  commands/   ctx ──┤ at api() appId/appSecret store registerInteractionCard  │
  botplay/    env ──┤ appendSilent appendWake canAppendSilent                 │
  hooks/      env ──┤ user owners peer log kernel restart                     │
  inbound/    ctx ──┤ + inbound: { annihilate rewrite forceWake decide       │
                    │              silentInto mute* message kv }  ← 只有它   │
                    └───────────────────────────────────────────────────────┘
```

第六套是 **`outbound/`（出站扩展）** —— 它在"消息要发出去"时跑，能力面同样是这套能力包，
但另有三个**只有它有**的东西：`rewrite` / `annihilate` / `transform`（改/杀正文），详见 §6。

`inbound` 那一组为什么只有它有值：**只有它跑在"一条消息正在进站"的时刻**，
"消灭/改写/覆盖 @ 判定"这些动作在别处没有对象。别的四套拿到的 `caps.inbound` 是
`undefined` —— **这是语义，不是缺失**。

---

## 1. 扩展点总览：六套代码扩展 + 一套 UI 扩展

全部位于 **`{数据根}/.qqbot-extensions/`** 下（数据根 = 工作目录里的 `dshqqbot/`）：

| 目录 | 什么时候跑 | 你的导出 | 你拿到 |
|---|---|---|---|
| `tools/*.mjs` | LLM 调这个工具时 | `export default { name, description, inputSchema, run(args, env) }` | `env`（能力包平铺） |
| `commands/*.mjs` | 用户敲 `/你的命令` 时 | `{ name, handler(ctx) }` | handler 的 `ctx`（能力包平铺） |
| `botplay/*.mjs` | 卡片按钮被点时 | `{ name, events: {...} }` | `env` |
| `hooks/*.mjs` | **插件启动时跑一次** | `export default async (env) => {}` | `env`（含 `env.caps`） |
| `outbound/*.mjs` | **每条消息要发出去之前 / 发完之后** | `export default async (ctx, next) => {}` + 可选 `order` / `onSent(result)` / `dispose()` | `ctx`（能力包平铺 + 正文动作 + 装饰槽位） |
| `inbound/*.mjs` | **每一条入站消息** | `export async function onInbound(ctx,next)` / `onDecide(ctx,next)`（或 `export default`） | 挂点的 `ctx` |

扫描规则（六套一致）：**只看目录下的直接子文件**，`.js` / `.mjs` / `.cjs`，按文件名排序；
子目录不扫描（可放私有模块）。改完文件调 `tools_reload`（或 `/tools-reload`）**即时生效**；
扩展命令需要重启宿主。

### 第六套：`ui/` —— 自定义界面卡片（2026-10-26 新增）

> ⚠️ **先分清两件事，别混**：
>
> | | `qqbotSettingsPage`（老，§2 末尾那个 schema） | `ui/` 卡片（本节的） |
> |---|---|---|
> | 写在哪 | 扩展 `.mjs` 里 `export const qqbotSettingsPage = { schema }` | 独立目录 `ui/<id>/card.html` |
> | 长什么样 | 面板按 schema **自动渲染表单**（开关/输入框/下拉） | 你写的**任意 HTML** |
> | 入口在哪 | 扩展卡片上的 **⚙ 设置** 按钮 → 弹窗 | **设置页顶栏** 或 **悬浮球面板**的页签 |
> | 数据怎么存 | 面板帮你存成 JSON，扩展里 `ctx.config` 读 | 自己管（`getConfig` / `store` / 自己写文件） |
> | 适合什么 | 几个配置项，越快越好 | 复杂界面（列表、按钮、图表、实时数据） |
>
> 简言之：**设置表单是"填空"，UI 卡片是"画图"**。两者可以同时存在 ——
> 一个扩展既能声明 schema 让用户填 API Key，也能给一张卡片展示运行状态。

**两张图一眼分清**（看各自框住的那块，不是整页）：

| ① `ui/` 界面卡片 | ② `qqbotSettingsPage` 设置表单 |
|---|---|
| ![ui 卡片](images/ext-panel-vs-form-1.png) | ![schema 设置表单](images/ext-panel-vs-form-2.png) |
| **右边那个悬浮球面板** —— 顶栏多出一个「🔌 扩展示例」页签，<br>里面是扩展自己写的 HTML（五个子标签、输入框、按钮全自己画）。<br>入口：**设置页顶栏 / 悬浮球面板的页签** | 点扩展包上的 **⚙ 设置** 弹出的这个 ——<br>面板按 `schema` **自动渲染**出下拉 / 输入框 / 复选框，<br>长什么样不是扩展决定的。入口：**扩展卡片上的 ⚙ 按钮** |



前六套是「代码模块」，`ui/` 是**静态资源**（html/css/js），由面板加载到 **Shadow DOM** 里跑。
它不参与 `import()`，所以放错位置只会被静默跳过，不会报错。

**两个源，按 slot 分**（放错源就不显示）：

| slot | 界面位置 | 放哪 | 语义 |
|---|---|---|---|
| `settings` | 设置页顶栏多一个页签 | `{PROFILE_ROOT}/.qqbot-extensions/ui/<目录>/` | **profile 级**，全局一份 |
| `dock` | 悬浮球面板多一个页签 | `{dataRoot}/.qqbot-extensions/ui/<目录>/` | **每实例一份**（能读当前会话数据） |

目录里放三个文件（都可不写，写什么加载什么）：

```
card.html   必需（没有它这个扩展就不出现）
card.css    可选，样式
card.js     可选，逻辑
```

**元信息**写在 `card.html` 前 2KB 的注释里：

```html
<!-- qqbot-ui: { "id": "demo", "slot": "dock", "title": "🔌 扩展示例", "order": 5 } -->
```

- `id` 可选：覆盖目录名。**同一个扩展的两张卡（settings + dock）应该给相同的 id**，
  这样它们共用同一份配置（`getConfig()`）；不给 id 就用目录名。
- `slot` 必填：`settings` 或 `dock`。
- `title` 页签文字；`order` 排序（小的在前，默认 100）。

**卡片里能用的东西**（`card.js` 里有两个全局变量：`qqbotExt` 和 `shadowRoot`）：

```js
// 身份
qqbotExt.extId                      // 你的扩展 id

// 配置（两级，见 §2.1）
qqbotExt.getConfig()                // 默认作用域（settings 卡=profile，dock 卡=data）
qqbotExt.getConfig('profile' | 'data')
qqbotExt.setConfig({...})           // 同理
qqbotExt.acct                       // 当前选中的账号 {id, ns, cwd, dataRoot, appId}

// 会话（只有 dock 卡有）
qqbotExt.dock.sid                   // 当前 web 会话 id（宿主 agent 表按它索引）
qqbotExt.dock.peerId / scope / ns
qqbotExt.dock.dataRoot / cwd
qqbotExt.dock.context()             // 实例 + 会话信息
qqbotExt.dock.sessions()            // 这个机器人管过哪些会话
qqbotExt.dock.history(n)            // 当前会话最近 n 条消息（QQ 消息流水）
qqbotExt.dock.lastAssistantText()   // ★ AI 最后一个正文块（她真正输出的那段话）
qqbotExt.dock.members()             // 群友台账

// 能力（与代码扩展对齐，走白名单 RPC）
qqbotExt.store.load() / save(v)     // 数据根下的 KV
qqbotExt.kernel.get('服务名')        // 宿主服务（同 env.kernel.get）
qqbotExt.kernel.has('服务名')
qqbotExt.log('日志')                 // 进宿主控制台
qqbotExt.owners() / appIdOf()
qqbotExt.cap('fs.read', 路径)        // 读文本文件（≤2MB，只放行文本扩展名）
qqbotExt.cap('fs.write', 路径, 内容) // 写（自动备份 .bak-时间戳）
qqbotExt.cap('appendSilent', 文本)   // 往当前会话静默注入一条消息（不唤醒 AI）
qqbotExt.cap('text' | 'markdown', 文本)  // 发消息

// 自己的后端（见 §7）
qqbotExt.api('/你的路由')            // → /api/ext/dispatch?id=<你>&p=/你的路由

// 主题
qqbotExt.theme                       // 'light' | 'dark'
qqbotExt.isDark()
qqbotExt.onThemeChange(cb)           // 返回取消函数
```

**让卡片跟着宿主主题变**：插件在 `body` 上定义了一套 `--qqs-*` token，亮/暗两套自动切换，
而 **CSS 自定义属性会穿透 Shadow DOM** —— 所以卡片里直接用变量就行，不用自己判断：

```css
.card {
  background: var(--qqs-card, #fff);
  color: var(--qqs-text, #1f2329);
  border: 1px solid var(--qqs-border, #e6e8ec);
}
```

可用 token：

| 类别 | 变量 |
|---|---|
| 背景 | `--qqs-card` `--qqs-panel` `--qqs-card-solid` `--qqs-input` `--qqs-toolbar` |
| 文字 | `--qqs-text` `--qqs-text2` `--qqs-text3` |
| 边框 | `--qqs-border` `--qqs-border-light` |
| 主题色 | `--qqs-primary-bg` `--qqs-primary-border` `--qqs-primary-fg` |

**一定要带 fallback**（`var(--qqs-text, #1f2329)`）—— 老版本宿主的 token 可能不全。

**写卡片的几条硬边界**（都是设计如此，不是 bug）：

1. **样式双向隔离**：Shadow DOM 让卡片样式不污染面板，但**面板的 CSS 变量/组件样式也进不来**，得自己写。
2. **碰不到面板 DOM**：`document.getElementById` 查不到外面 —— 只能操作**自己那张卡内部**。
   卡片内部用 `shadowRoot.getElementById(...)`。
3. **用不了面板的 React 组件**（`SButton` / `FieldRow` / `h`），只能手写原生元素。
4. **没有构建步骤**：不能写 TS/JSX，不能 `import` npm 包（`card.js` 是用 `new Function` 执行的）。
5. **一切数据走后端**：浏览器沙箱碰不了文件系统 —— 要读 SQLite/扫目录/跑 shell，
   都在 `hooks/` 或 `tools/` 里做完，`registerRoute` 注册成路由，卡片用 `api()` 取。

**崩溃隔离**：卡片脚本报错只白自己那张卡（外面套了 try/catch），不影响面板其他部分。

**两张图看懂**（都是 `examples/ext-ui/demo/` 跑出来的真实效果）：

设置页那张 —— 一张**全局 UI** 也能操作当前选中账号：

![设置页扩展卡片](images/ext-ui-settings.png)

dock 那张 —— 五个子标签，右边三个演示了 dock 独有的能力（读会话数据 / 读写文件 / 静默注入）：

![dock 扩展卡片](images/ext-ui-dock.png)

**示例**：`examples/ext-ui/demo/`（`settings/` + `dock/` 两套，启动时自动铺到对应位置）。
`examples/ext-commands/扩展示例.mjs` 是配套的 `/扩展示例` 命令，演示「全局改 + 实例改 +
命令读两级配置」的完整链路。

---

## 2. 统一能力包（六套代码扩展都有）

> `ui/` 卡片拿到的是**子集**，见 §1 末尾「卡片里能用的东西」——浏览器里没有 kernel、
> 没有 sender，服务端能力一律走 `/api/ext/dispatch?p=/__cap` 白名单 RPC。

### 2.1 扩展自己的配置：两级作用域

扩展可以有自己的配置，**存在两级**，互不干扰：

| 作用域 | 文件位置 | 谁在用 | 语义 |
|---|---|---|---|
| `profile` | `{PROFILE_ROOT}/.qqbot-extensions/.state/ext-config/<id>.json` | 设置页的 UI 卡片（默认）、需要全局配置的代码扩展 | **所有机器人实例共用一份** |
| `data` | `{dataRoot}/.qqbot-extensions/.state/ext-config/<id>.json` | dock 的 UI 卡片（默认） | **每个机器人实例各一份** |

代码扩展里用 `env.getConfig?.(scope)` / `env.setConfig?.(patch, scope)`（老版本可能没有，
自己读文件也行）；UI 卡片里就是 `qqbotExt.getConfig(scope)` / `setConfig(patch, scope)`。

**取值建议：实例优先、全局兜底**。典型写法（见 `examples/ext-commands/扩展示例.mjs`）：

```js
const t1 = dataCfg.text1 || profileCfg.text1 || '(默认值)';
```

这样「全局」才是真正的**默认值**，用户给某个机器人单独调过就以那个为准 ——
而不是硬性覆盖。

**写前自动备份**：`setConfig` 落盘前会把旧文件存成 `.bak-<时间戳>`，改坏了能捞回来。

### 2.2 注册自己的 HTTP 路由

扩展想用自己的存储（SQLite / 自有 json / 任意目录），就得有办法把数据交给自己的 UI 卡片。
在 `hooks/` 或 `tools/` 里注册：

```js
export default async (env) => {
  env.registerRoute('GET', '/rows', async ({ query }) => myDb.all(...), '你的扩展id');
  env.registerRoute('POST', '/add', async ({ body }) => { myDb.insert(body); return { ok: true }; }, '你的扩展id');
};
```

卡片里：

```js
qqbotExt.api('/rows').then(r => r.data)
```

**实现细节**：实际请求走 `/api/ext/dispatch?id=<你的id>&p=/rows`，由宿主派发。
handler 返回 `{ok:false,...}` 会原样透传，其它值包成 `{ok:true, data}`。
`method` 传 `'*'` 表示任意方法都收。注册表放 `globalThis.__qqbotExtRoutes`（跨模块图）。

**注意**：`hooks/` 是「插件启动时跑一次」，拿到的 `env.dataRoot` 是**插件级**的
（主实例那份），不是当前机器人实例的。需要按实例工作时，从**请求参数**里取
（`query.dataRoot` / `query.sid`），别依赖 `env.dataRoot`。

成员**平铺**在你的 `env` / `ctx` 上，**同时**在命名空间 `env.caps` / `ctx.caps` 里也有一份。

| 能力 | 用法 | 说明 |
|---|---|---|
| 发纯文本 | `await env.text('hi')` | |
| 发 markdown | `await env.markdown('# 标题')` | 富文本卡片通道，**自带纯文本降级** |
| 发 markdown+按钮 | `await env.markdownCard(md, keyboard)` | 自己拼 keyboard（≤5 行 × 每行 ≤10 列；10 列时按钮极窄建议每键仅填 1 字） |
| **发图文卡片** | `await env.card({ title, description, url, pic_url })` | 官方 `msg_type=8`（20261021 新增）：带封面大图的卡片，比纯链接富态得多。`title` ≤50 字 / `description` ≤200 字 / `url` 与 `pic_url` 必须 https（≤1024）。**卡片发不出去会自动降级成「markdown + 封面图」**，所以返回值 true 只代表"发出去了"，不代表"是卡片"。⚠️ 受 QQ 主动消息窗口限制：窗口过期时卡片会被拒（降级），这是平台行为。<br>**完整可抄的示例：插件市场里装「B站分享 · 视频卡片」（`bili-share`）** —— 它做了 B 站搜索 + 详情 + 发卡片 + 降级，源码在 `packs/bili-share/tools/bili_share.mjs`。 |
| 发富媒体 | `await env.image(src)` / `voice` / `video` / `file` | `src` 可传 URL 字符串或 `{url}` / `{localPath}` |
| 任意媒体 | `await env.media('file', src)` | kind = image / voice / video / file |
| @人 | `env.at(openid)` | 返回 `<@openid>` 片段，拼进文本 |
| 官方 API | `await env.api('/v2/users/@me')` | **自带 token 与 2h 缓存**；返回 `{ok,data}` 或 `{ok:false,err:{code,human}}` |
| 钥匙 | `env.appId` / `env.appSecret` | 想自己换 token 调任意接口时用 |
| 持久化 | `env.store.load()` / `env.store.save(obj)` | 落 `…/data/<你的文件名>.json`，**升级插件不丢** |
| **进上下文（静默）** | `await env.appendSilent('...')` | **只落上下文、不唤醒**（详见 §4 安全红线） |
| 进上下文（唤醒） | `await env.appendWake('...')` | 走正常回合唤醒一轮 AI（耗 token）。仅定位当前 bot 实例的会话记录（不跨实例串台），`/new` 换代后陈旧句柄直接返回 `false`；后台/定时唤醒不赋予主人身份（`env.user.isOwner === false`） |
| **当前会话即时插话** | `await env.appendInterject('...', opts?)` | ★ 2026-12-18。让合成消息在**当前回合下一步**立即生效（不必等整回合结束开下轮）：优先 `agent.steer`（忙时插进下一步，闲时立刻开新回合），无 `steer` 时忙走 `agent.inject`、闲退 `agent.followup`；入站预占位窗口自动避让不抢跑。默认**不赋予主人身份**（fail-closed）；可选传 `{ asOwner: true, ownerOpenid? }` 按本实例主人白名单绑定本回合 `turnSenderId`（使 `env.user.isOwner === true`，不授予 `panelTurnAuthorized`；空白名单、非法 `ownerOpenid` 或会话已回收均返回 `false` 并记 `ext-deliver.log`）。⚠️ `hooks/` 无当前会话，请改用 `caps.interjectTo` |
| **点名唤醒任意会话** | `await env.caps.wakeTo(scope, peerId, text)` | **不需要「当前会话」**，直接点名唤醒某个群/私聊里的 AI。`scope`=`group`/`c2c`，`peerId`=群 openid / 用户 openid。走正常回合：AI 带着该会话的历史与人设自己作答，回复由宿主发到 QQ。<br>**会话被回收、或宿主重启后活跃表为空时，会自动 `getOrCreate` 重建再注入**，调用方不用管。<br>返回 `true`=已排进该会话的回合；宿主没接/找不到目标=`false`（**不抛错**，调用方自己决定回退）。⚠️ `true` 不等于 QQ 一定送达；跨会话/后台唤醒同样不赋予主人身份。 |
| **点名即时插话任意会话** | `await env.caps.interjectTo(scope, peerId, text, opts?)` | ★ 2026-12-18。与 `wakeTo` 同口径但不必等下回合：优先 `agent.steer` → 忙时 `agent.inject` → 闲时 `agent.followup`；会话已被空闲回收时自动 `getOrCreate` 重建再插话；严格绑定签发实例（跨实例绝不串台）；支持 `{ asOwner: true, ownerOpenid? }` 按本实例主人白名单赋予本回合主人身份（默认 `false`；失败留痕 `ext-deliver.log` 不抛） |
| **点名静默注入任意会话** | `await env.caps.silentTo(scope, peerId, text)` | **不需要「当前会话」**，向指定活跃 QQ 会话（`group`/`c2c`）静默写入一条上下文消息，**不唤醒 LLM、不消耗 token**。内部走 `safeAppendUserMessage`（等回合空闲再 `session.append`，回合忙或人设未落盘自动降级 `agent.inject` 排队）。找不到活跃会话或失败返回 `false` 并记 `noteDeliver('silentTo', false, err)`。 |
| **订阅网关事件** | `const off = env.caps.onGatewayEvent(types, (eventType, data) => …)` | 订阅本实例收到的网关/交互事件：QQ 网关生命周期/管理类 `rawEvent`（如 `'GROUP_MEMBER_ROLE_CHANGE'`、`['GROUP_BOT_PERMISSION_CHANGE', 'GROUP_BOT_RECV_SCOPE_CHANGE']`）、QQ 官方戳一戳 `'QQ_NUDGE'`（`message_type=104`，在 `messageFilter` 与 `accessPolicy` 之后派发）、官方 IM 事件（`'IM_REACTION'` / `'IM_SELECT'` / `'IM_CHECK'`），或传 `'*'` 订阅全部。⚠️ **不包含普通聊天消息事件**（`C2C_MESSAGE_CREATE` / `GROUP_AT_MESSAGE_CREATE` 走 SDK 中间件链，监听普通消息或私聊菜单开关请用 `inbound/*.mjs`）。返回幂等退订函数 `off()`；在 `hooks/*.mjs` 中调用会自动绑进 `registerDispose`；在 `tools/`、`commands/`、`inbound/` 等非 hook 扩展中使用时**调用方应在用完后主动调用 `off()`**（插件同时按当前网关代次统一兜底回收并设单实例 128 条监听上限）。多实例按 `settingsNs` 严格隔离（共享 `dataRoot` 也不串台），回调同步抛错或异步 reject 均自动隔离并写入 `ext-deliver.log`。 |
| **切换插话 / 排队（专注 or 边聊边干）** | `await env.caps.setBusySendMode(mode, opts?)` / `await env.caps.getBusySendMode(opts?)` | ★ 2026-12-18。按会话覆盖设置页「繁忙时的发送行为」：`'queue'` = 专注（AI 回合进行中的新消息攒到本回合结束再处理）、`'interject'` = 边聊边干（聚合后插进当前回合下一步）、`null` = 清除覆盖回到设置页。`opts`：`scope` / `peerId`（缺省当前会话，**钩子里必须显式传**）、`ttlMs`（有限正数，≥1 秒后自动失效；传 0 / 负数 / NaN 直接返回 `false`）、`untilTurnEnd`（当前或下一个回合结束时自动失效；未同时给 `ttlMs` 时另带 20 分钟兜底过期）。只作用于签发能力包的实例（显式 `settingsNs` 未命中即失败，不借用别的实例）；覆盖只存内存，重启/热重建即回到设置页配置。依赖「消息聚合」开启：`queue` 覆盖在 AI 回合进行中同样会拦下「@ 秒回」和「静默 0 秒」两条立即放行捷径；聚合关闭、或回合卡住超过 3 分钟防堵放行时，宿主限制下仍会插话。`getBusySendMode()` 返回 `{ mode, source: 'override' \| 'config', expiresAt?, untilTurnEnd?, by? }`。失败返回 `false` / `undefined` 并记 `ext-deliver.log`，不抛。 |
| **身份** | `env.user.openid` / `env.user.name` / `env.user.isOwner` | **当前回合归属者**（`turnSenderId`：新开回合的真人发起人，或回合进行中主人亲自插话授意后的主人；不再沿用建会话者 `senderId`）。`isOwner` 已按主人白名单（`config.groupAdmin.owners`）算好布尔值，直接 `if (!env.user.isOwner) return` 即可；**主人在 DSH 宿主 Web/桌面界面直接发送（`user-rpc`）的回合同样判定 `isOwner === true`**；后台/定时唤醒或回合外调用按 fail-closed 处理（`openid` 为空、`isOwner === false`） |
| **主人判定说明** | `env.user.isOwner`（入站侧另有 `ctx.isOwner`） | 统一能力包（`tools/` 等）请**一律读 `env.user.isOwner`**（顶层没有 `env.isOwner`）；仅入站扩展 `inbound/` 的 `ctx.isOwner`（按当前触发消息实时判定）另有顶层便捷布尔 |
| **主人白名单** | `env.owners`（`string[]`） | 原始主人 openid 数组（真源为 `config.groupAdmin.owners`，`[]` = 未配置主人；全局工具 `env.qq.owners` 同源） |
| **发送者 openid（平铺）** | `env.actorOpenid` | 与 `env.user.openid` 同源（`turnSenderId`，无归属者时为 `undefined`）。v1.10.42 起暴露，v1.13.49 起不再回落建会话者 `senderId` |
| **会话标识** | `env.peer.scope` / `env.peer.peerId` | `scope` = `'group'` / `'c2c'`；`peerId` = 群 openid 或用户 openid |
| **凭证与扩展配置** | `env.appId` / `env.appSecret` / `env.owners`（命令侧另有 `ctx.config`） | 凭证与主人白名单直接读顶层 `env.appId`、`env.appSecret`、`env.owners`（统一能力包不暴露 `env.config`）；命令侧 `ctx.config` 包含该扩展自己的设置项（面板里填的值） |
| **本会话 id** | `env.peerSessionId` | 本 QQ 会话对应的 **DSH 会话 id**（= `session/event` 里那个 `session.id`）。⚠️ **不是 `agent.id`** —— 跨会话回灌/引用回流判"父会话"用的正是它。v1.10.0 起提供；命令与按钮回调侧都能拿到（回调侧字面同值，直接读即可） |
| 日志 | `env.log(...)` | 落插件 logger |
| 内核句柄 | `env.kernel`（工具侧也叫 `env.ctx`） | **全权限"遥控器"**：`ctx.get('服务名')` / `ctx.on(...)` / `ctx.webServer.register(...)`。⚠️ 形状跟随 dsh 版本；`register` 返回的 disposer 要自己收尾。<br>**`env.kernel` / `env.ctx` / `env.caps.kernel` 是同一个对象**（1.13.43 起三个都保证存在；此前 `env.kernel` 只是文档写着、实际是 `undefined` —— 见 §变更记录） ⚠️ cordis 4.x 取根 ctx 用 `rootOf(ctx)`（`Symbol.for('cordis.root')` 优先，别裸读 `ctx.root` —— 见 §8.2） |
| 宿主自重启 | `await env.restart()` | 复用内置 `/bot-restart`（自动识别启动命令、强补 `--no-open`）。默认**仅主人**（`env.user.isOwner === true`）可触发，被拒会记 `noteDeliver('restart', false, err)` 留痕；卡片按钮回调按点击者现场判定，回合外/后台唤醒默认 fail-closed 拒绝（若确需放开，传 `env.restart({ requireOwner: false })` 并自行做调用者校验） |
| 回调按钮卡 | `env.registerInteractionCard({cardId, buttonIds, expireAt})` | 发**带回调按钮**的卡片必须先登记，否则点了没人认 |

### ⚠️ 先读这条：**限制行为要改返回值，别让工具忽隐忽现**（2026-11-17 主人定）

**结论**：想让工具"在某些情况下不可用"，**在 `run()` 里判断、返回一句拒绝**；
**不要**用 `enabled()` 让它动态消失/出现。

```js
// ✅ 推荐：工具始终可见（工具表稳定 → prompt 缓存不破），执行时按条件拒绝
async run(args, env) {
  const seg = env.prevSegment?.();
  if (!seg?.hasOwner) {
    return { ok: false, msg: '这一轮主人没发话，先别自作主张。' };
  }
  // ... 正常逻辑
}

// ❌ 别这样：工具表每变一次都要重拍快照
enabled: (env) => env.prevSegment()?.hasOwner === true,
```

**为什么**（缓存账，很贵）：

宿主的每步顺序是 `claim → assemble（拍工具表快照） → pre-step`。
**工具表一变，整个 system prompt 前缀就失效**，这一轮的全部上下文都要重新计费。
而"主人这一轮说没说话"这种判据**每回合都可能变** ⇒ 工具表每回合抖一次 ⇒ **等于每轮都在全价重算**。

**什么时候仍然可以用 `enabled`**：条件**几乎不变**（比如"这个工具只在 deepseek provider 下有意义"），
变化频率远低于会话生命周期。**绝不要**拿它挂"每回合都可能变"的判据。

**安全边界也要记住**：`enabled` 只管"看不看得见"，**管不住执行** ——
已经拿到工具名的调用方照样能调。真要防"被别人操控 agent"，校验必须写在 `run()` 里。


### 工具的条件可见性：`enabled(env)`（2026-11-16 补登）

**只有工具扩展（`tools/`）有这一个钩子。** 用来回答一个问题：*这个工具，在当前这个会话里该不该出现？*

```js
export default {
  name: 'dskit_search',
  description: '用 DeepSeek 官方联网搜索',
  inputSchema: { query: 'string' },

  // ★ 不声明 = 永远可见（与老扩展完全兼容）
  enabled: (env) => {
    // env.provider 是「当前会话实际在用的服务商」
    return String(env.provider || '').includes('deepseek');
  },

  async run(args, env) { /* ... */ },
};
```

#### `env` 里有什么

| 字段 | 类型 | 说明 |
|---|---|---|
| `env.ctx` | `Context` | 注册时的 ctx |
| `env.agent` | `unknown \| undefined` | 当前会话的 agent（QQ 会话里才有，非 QQ 会话常是 `undefined`） |
| **`env.provider`** | `string` | **当前会话实际生效的服务商**。两个来源依次取：① `agent.session.requestContext().provider`（运行时）；② `manager.modelResolver.getEffectiveRoute(sessionKey, sessionId)`（读持久化的 `model-prefs.json`）。**两条都拿不到就是 `''`** |
| `env.manager` | `SessionManager` | 会话管理器（见上一节） |
| `env.dataRoot` | `string` | 扩展根目录 |
| `env.logger` | `Logger` | 插件 logger |

#### 返回值语义

| 返回 | 结果 |
|---|---|
| 不声明 | **永远可见** |
| `true` / 非 `false` 的真值 | 可见 |
| `false` | **这个会话里不注册它**；如果之前注册过，会被 dispose 掉 |
| **抛错** | **按不可见处理**（fail-closed），并写一条 `extDiag` |

#### 为什么它能当"热开关"

注册是**按会话**走的（`mountChannelTools`），新会话、`/tools-reload` 都会重新求值。
所以配置一改、模型一换，**下一轮就生效**，不用重启宿主。

#### 典型用法

- **按服务商分流**：只在 `deepseek` 下显示 DeepSeek 全家桶工具；`opencode` 会话里彻底隐藏（别人的 key 不该白拿你的额度）。
- **按有没有 key 分流**：用户填了自己的 key → 谁都可见；没填 → 只有 `provider` 含 `deepseek` 时才复用宿主的 `DEEPSEEK_API_KEY`。
- **按身份分流**：高危工具（改配置、踢人）只在 `config.owners` 里的会话显示。

> ⚠️ 坑（2026-11-14 修过）：工具**签名缓存**曾经在 `enabled` 求值之前就短路了，导致带 `enabled` 的工具永远拿到缓存结果、看不到它该隐藏。现在带 `enabled` 的工具**不走签名缓存**，每次按会话现算。写扩展时不用管，但排查"该隐藏的没隐藏"时记得这条。

> ⚠️ 边界：`enabled` **只控制可见性，不控制执行**。已经拿到工具名的会话不会被拦——真正的权限校验仍要写在 `run()` 里。

### `env.prevSegment()` —— 上一段消息（2026-11-17 新增）

宿主 `user/message` 的 `source` 只有 `{ kind: 'user' }`、**不带发送者**；
防抖窗口有 `senderId` 但 flush 完就销毁；落盘台账能查但要读文件（每回合扫全段太慢）。
⇒ 插件在**入站那一刻**记一笔（`features/segment-ledger`），**唤醒时定格成快照**。

```js
const seg = env.prevSegment?.();   // 没有快照时 undefined
// seg.items        ← [{ id, s, n, t, k, x, me }]，与 msg-history.HistoryRec **完全同款**
// seg.hasOwner     // 这段里主人说过话吗
// seg.ownerCount   // 主人说了几条
// seg.total        // 这段一共几条
// seg.wokeByOwner  // 这次是不是主人叫醒的
// seg.wokeBy       // 触发唤醒那条的 message_id
// seg.capturedAt
```

「一段」= 上一次唤醒到现在这段；**唤醒即清空**（所以它永远只有当前这一段，不随消息增长）。

> ⚠️ 用它做判据时**按上一节的原则**：在 `run()` 里判、返回拒绝，别拿去当 `enabled`。

### `env.pendingSegment()` —— 正在累积、**还没唤醒**的那段（2026-11-30 新增）

和 `prevSegment()` 只差一个词，但差别很关键：

| | `prevSegment()` | `pendingSegment()` |
|---|---|---|
| 是哪一段 | **上一次**唤醒时定格的那段（已清空、之后不变） | **现在这一刻**已进来、还没唤醒的那段（还会继续长） |
| 用在 | 回看"上一回合发生了什么" | 判断"**马上要唤醒的这一回合**该怎么对待" |
| 返回 | `SegmentSnapshot`（`undefined` = 还没唤醒过） | `{ items, ownerCount, total }`（`undefined` = 这段时间没消息） |

**为什么需要它**：入站扩展跑在"**唤醒之前**"。想按"这段里谁在说话"决定这一回合的策略
（比如权限档、要不要接话），看的是**马上要唤醒的这段**，而它此刻还没定格 ——
用 `prevSegment()` 会拿到上一回合的段，**永远滞后一拍**。
（`onWake` 里不用自己查：`wake.segment` 就是刚定格的这段。）

两条时序事实：① 早挂点 `onInbound` 里**当前这条已经记进段里了**；② debounce 攒的一批
**全在里面**，所以它天然就是"上段消息"，不用自己再拼。

### 多实例：`env.api` 会串台，发消息优先 `env.card`（2026-11-17 实测）

**症状**：卡片发不出去，报 `11255「请求的资源不存在(用户/群已注销)」`，但 group openid 明明是对的。

**根因**：`env.api` 来自 per-agent 的 caps，注入的 `apiCall` 在**多实例**场景下可能绑到**另一台机器人**的凭据
（实测 `envAppId` 拿到了另一个实例的 appId）。

**正确姿势**（按可靠性排序）：

| 需求 | 用什么 |
|---|---|
| 发 markdown / 图文卡片 / 媒体 | **`env.card()` / `env.markdown()` / `env.image()`** —— 内部走插件的 sender，实例归属正确 |
| 必须直连官方 API | `env.api()`，但**先确认 `env.dataRoot` 与目标实例一致**；拿不准则别用 |
| 条件可见性判据 | `env.provider` / `env.prevSegment()` / `env.config.*`（都是纯内存，不涉及实例路由） |

> 2026-11-17 顺手修了宿主侧一处：`channel-tools` 里 `mgr` 的回落链原来会直接落到"第一个桥"，
> 现在中间插了**按 `dataRoot` 匹配实例**，`appId` 与 `dataRoot` 不会再错位。

### 官方 API 发不了「可点击播放」的音乐卡（2026-11-17 定论）

实测 `msg_type=3`（ARK）在单聊/群聊**被平台拒绝**，返回 `40034126`：

```json
{"msg_type":3,"ark":{"app":"com.tencent.music","view":"music","meta":{"music":{...}}}}
→ {"ok":false,"err":{"code":"40034126","human":"调用失败(错误码 40034126)"}}
```

（appId / peer 都确认正确，所以不是串台；`view:"Share"` + `meta.Share.musicId` 的 QQ 互联写法同样被拒。）

**能做的最接近的**：

| 方案 | 效果 |
|---|---|
| `msg_type=8` 图文卡片 | 封面 + 标题 + 描述 + 跳转，**聊天窗口里不能直接播** |
| `[MEDIA:voice\|本地音频]` | QQ 原生语音气泡，**点一下就在聊天里播**（60 秒上限） |
| `msg_type=7` 富媒体 | 发 mp3 文件，点开用 QQ 播放器 |

网易云/QQ 音乐那种"点开就在聊天里播"的原生分享卡，是 **QQ 客户端解析 H5 深链接**后自己渲染的，
这层能力**没有开放给机器人**。QQ 互联文档里的 `QQApiAudioObject` / `ArkObject` 是**端上 SDK**（App 内分享），
机器人是服务端 HTTP，没有对应通道。

### `env.manager` —— 会话管理器（2026-11-08 补登）

扩展拿到的 `env.manager` 就是插件内部的 **SessionManager 实例**，可以直接操作 QQ 会话。
以下方法是**受支持的稳定接口**（其余同名内部方法可能随版本变动，别依赖）：

| 需求 | 用法 |
|---|---|
| 按 DSH 会话 id 反查 QQ 会话 | `env.manager.findBySessionId(sessionId)` → `record \| undefined` |
| 按 agent 反查 | `env.manager.findByAgent(agent)` |
| 按 QQ peer 反查 | `env.manager.findByPeer(scope, peerId)` |
| 取会话记录 | `env.manager.getSessionRecord(scope, peerId)` |
| 当前用的模型 | `env.manager.getEffectiveModel(scope, peerId)` → `{provider, model, effort?}` |
| 切模型/强度 | `await env.manager.setModelOverride(scope, peerId, {provider, model, effort?})` |
| 可用模型列表 | `await env.manager.listAvailableModels()` |
| 思考强度档位 | `await env.manager.listReasoningEfforts()` |
| 列会话 | `env.manager.listSessions()` |
| 往某会话静默注入 | `await env.manager.injectToPeer(scope, peerId, text)` |

> ⚠️ **不要 `import` 插件的 `dist/`**（例如 `dist/features/session-registry.js`）。
> 那些是**内部模块**，重构时不保证形状；一改就静默坏掉（`import` 抛错常被 try 吞了）。
> 上面这张表 + `env.kernel.get('宿主服务名')` 已经覆盖绝大多数需求；
> 缺什么请提 issue，我们会补成正式接口，而不是让你去摸内部文件。

### 群守则读写：`env.groupPrompt` / `env.sessionPrompt`（2026-12-15 · 1.15.0 新增）

群里有两层「群守则」：**实例级**（全局群守则）与**单会话级**（按群 / 私聊覆盖）。
1.15.0 起扩展可以直接读写它们（不用去摸内部文件）。

#### `env.groupPrompt` —— 实例级（全局）群守则

| 用法 | 说明 |
|---|---|
| `env.groupPrompt.read()` → `string` | 读当前生效的全局群守则。取值顺序：`settings.yaml` 的 `<ns>.groupPrompt` 优先，没有再回退插件自有存储 |
| `env.groupPrompt.write(text)` → `boolean` | 写插件自有存储（`qqbot-settings/<profile>/<ns>.json`）并尽力触发 `qqbot/settings-changed` 热更新；返回是否落盘成功 |

> ⚠️ 如果 `settings.yaml` 里**也有** `groupPrompt`，它会优先覆盖你写的值 —— 这种情况请去宿主设置页改，或先清掉那边的值。

#### `env.sessionPrompt` —— 单会话群守则（按 `scope` + `peerId`）

| 用法 | 说明 |
|---|---|
| `env.sessionPrompt.read(scope, peerId)` → `SessionPromptEntry \| undefined` | 该会话的配置；没配过返回 `undefined` |
| `env.sessionPrompt.write(scope, peerId, { mode, text, enabled? })` → `boolean` | 写入。`mode: 'append'` = 追加到全局；`'override'` = 完全覆盖全局（`text: ''` 或 `enabled:false` 等价于该会话不要群守则） |
| `env.sessionPrompt.clear(scope, peerId)` → `boolean` | 删除该会话配置（恢复跟随全局） |
| `env.sessionPrompt.list()` → `Array<{ sessionKey, entry }>` | 本实例全部会话配置 |

- `scope` 只能是 `'group' | 'c2c'`；`peerId` 是群 openid / 用户 openid
- `SessionPromptEntry` = `{ mode: 'append' | 'override'; text: string; enabled: boolean; updatedAt: number }`
- 落盘：`{dataRoot}/.qqbot/session-prompts/<appId>.json`（**按 appId 分文件**，多实例隔离；`appId` / `ns` 都拿不到时整个能力不可用 → `undefined`）
- ⚠️ 保存后**下一个回合**生效（已进历史的提示词不追溯改写）；pre-step 去重是「完整文本倒序比对」，下一回合会自动重注新守则
- ⚠️ 清空 / 取消（`clear`、或改成 `override` 空串）时，历史里的旧守则会收到一条**作废声明**块，不再继续生效
### 入站扩展新增：`ctx.reply(text)` / `ctx.sessionId`（2026-11-11）

以前入站扩展只有「改写 / 消灭 / 静默注入」，想在收到消息的当下**回一句**只能做成命令。
现在补上，只保留三点约束（**不做限频**）：

```js
export async function onInbound(ctx, next) {
  if (/^\/ping$/.test(ctx.text)) {
    await ctx.reply('pong~');      // ① 走正常出站（引用/分段/限速照旧）
    return;                        //    不调 next() = 不再进模型
  }
  ctx.logger.info('本会话 ' + ctx.sessionId);   // ② 以前拿不到的会话 id
  return next();
}
```

| 约束 | 说明 |
| --- | --- |
| 审计 | 每次回话都记 `action: 'reply'`（署名哪个扩展），出事查得到 |
| 不限频 | **不限制**每秒/每分钟条数 —— 扩展开关由你自己负责 |
| 不进历史 | 它只是"插件替你说了一句"，模型不会以为自己说过 |
| 不唤醒 | 不触发 AI 回合，不花 token |

`ctx.sessionId` = 这条消息所属的 DSH 会话 id（以前只有出站链能拿到）。

### 出站扩展新增：`onSent(result)`（2026-11-11）

以前出站扩展只能观测"链内抛错 / 返回 false"，**看不到 transport 的最终结果**。
现在消息真的发完之后会回调：

```js
export function onSent({ ok, text, failedBlocks, error, killed }) {
  if (!ok) myLog.write({ text, failedBlocks, error, killed });
}
```

| 字段 | 含义 |
| --- | --- |
| `ok` | 至少一个块发成功 |
| `failedBlocks` | 发失败的块数 |
| `error` | 最后一个错误文本 |
| `killed` | 被扩展 `annihilate` 掉（此时 `ok=false`） |

### 出站扩展新增：`ctx.kernel` 与 `ctx.send({ runChain })`（2026-12-12 · issue #135）

#### ① `ctx.kernel` 终于有值了

以前 `configureOutboundExtensions` 只接了 `dataRoot / logger / owner / apiCall`，**漏传 `kernel`**
（入站、命令、工具三套都在传）⇒ 出站扩展读 `ctx.kernel` 恒为 `undefined`，拿不到宿主注册的服务。

现在补上了，口径与另外三套一致：**本实例的 cordis Context**。

```js
export default async (ctx, next) => {
  const meme = ctx.kernel?.get?.('dshMeme');   // 宿主服务
  ...
  return next();
};
```

**优先级**：调用方显式传的 `opts.kernel` > 桶里配置的 > `undefined`。
（显式传 `{ kernel: undefined }` 也按「没传」处理，不会把桶里的抹掉。）

#### ② `ctx.send(text, { runChain: true })`：补发时重新过链

**默认行为不变**：`ctx.send()` 直接走 `sendViaOutboundChannel`，**不跑出站链**
——这是**有意的防递归设计**（链里的扩展自己再调 `send` 会无限套娃）。

但「拆条补发」场景下这就成了问题：扩展 A 把一条回复拆成多条、用 `ctx.send` 补发，
后续分条里的 `[表情:]` / `[MEDIA:]` **下游扩展（扩展 B）看不到**，
于是方括号字面量原样发出去。

> **⚠️ 顺序陷阱（必读）**：在 `onOutbound` 里 `await ctx.send(...)` 会**立刻**把内容发到 QQ，
> 而 `ctx.text` 本身要等整条链返回后才由外层 `sendRichOutboundNow` 发送。所以：
>
> ```js
> // ❌ 错的：用户会收到 parts[1], parts[2], …, parts[0]（第一段跑到最后）
> ctx.rewrite(parts[0]);
> for (const p of parts.slice(1)) await ctx.send(p, { runChain: true });
> return next();
> ```
>
> 而且外层有 **8 秒硬超时**（`EXT_HOOK_TIMEOUT_MS`）：后续分条里多次上传图片一旦超时，
> 外层会拿**未改写的原文**再发一遍，导致重复发送。

**正确写法：接管整条发送，按序全发完再清空原正文**

```js
// 扩展 A：拆条
export default async (ctx, next) => {
  if (ctx.phase !== 'send') return next();       // 只在正文发送前做，别在 turnEnd 重发
  const parts = split(ctx.text);
  if (parts.length <= 1) return next();

  for (const p of parts) {
    await ctx.send(p, { runChain: true });       // ← 按原顺序全部走子链，下游 B 都能处理
  }
  ctx.rewrite('');                               // ← 清空原正文，避免外层重复发送
  return next();
};
```

> `ctx.rewrite('')` + `return next()` 比 `annihilate()` 安静：外层看到空正文直接静默结束，
> 不会额外打一条 `logger.error`。

**更省事的替代**：单纯拆条（不依赖下游看到补发内容）用 `ctx.transform(fn)` 更合适 ——
它在**链尾**执行（下游 `01-meme` 已把 `[MEDIA:]` 改写完），天然保序，自带 500ms 间隔和分块。

**四条安全线（自动生效）**：

| 机制 | 作用 |
| --- | --- |
| **自动跳过调用方自己** | 否则 `A → send(runChain) → 链又跑 A` = 死循环 |
| **重入深度上限 8 层** | 超了直接放弃 + `logger.warn`，不抛 |
| **只调 `runOutboundChain`，不碰 `sendRichOutbound`** | 后者有按 peer 串行的队列锁，在 send 阶段同步 await 会和外层自己死锁 |
| **每次根调用共享补发预算（20 次子链补发）** | 挡住「兄弟分支相乘」：深度上限只管层数，条数是乘积 —— 实测 3 个扩展各拆 2 段曾变成 78 条、5 个变 6330 条。预算沿调用链传递（不是全局开关），耗尽后 `ctx.send` 返回 `false` + 一条 `logger.warn`（只打一次）。**口径**：限的是 `ctx.send({ runChain })` 的**调用次数**，不是最终发出的消息条数 —— 单次补发里有多段 `[MEDIA:]` 时实际发出会更多（线性，不危险） |

**跑完链之后的处理**：

1. **优先用 `result.messages`** —— 下游若调过 `ctx.transform(fn)` 拆分，结果只在 messages 里，
   只读 `result.text` 会让 transform 静默失效。**注意**：`messages: []` 表示「明确丢弃」，
   此时返回 `false` 且**不会回退发原文**（判的是 `!== undefined`，不是 `.length`）；
2. 按 `parseOutbound` 拆段：**媒体段 → `sender.sendMedia`**、**文本段 → `stripDirectives` 去指令去空白**；
3. `qqbot-media://` 当素材引用（忽略大小写，不拼 cwd）；其它相对路径按运行选项或插件配置的 `cwd`（`opts.cwd`）解析；
4. 被 `annihilate` ⇒ 返回 `false` 且不发。

**执行范围（重要）**：`runChain: true` 是**从头重跑整条出站链**（跳过调用方自己与
`skipExtensions`），**不是**「只跑排在调用方后面的下游扩展」。
若有扩展 `00-prefix` 排在调用方 `01-split` 前面，`00-prefix` 会**再跑一次** ——
需要时用 `skipExtensions` 显式跳过。

**可选参数**：

| 参数 | 说明 |
| --- | --- |
| `skipExtensions?: string[]` | 再追加要跳过的扩展名。外层 `opts.skipExtensions` 会**自动继承**（不会被覆盖掉），所以 turnEnd 重发趟屏蔽的扩展不会在子链里复活 |
| `preferText?: boolean` | 同旧语义：纯文本走 `sendText` 而不是 `sendMarkdown` |

### `list_stickers` 默认精简（2026-11-11）

返回项现在带 **`id`**，`desc` 默认**截到 60 字**（省 token）。
需要完整描述时传 `verbose: true`（截到 400 字）。外部作者反馈过"模型挑图要吃完整 desc，又慢又费 token"。

### 扩展设置页的字段类型（schema）

扩展文件里 `export const qqbotSettingsPage = { title, desc, schema: [...] }`，面板就会给它生成设置页。
`schema` 每项支持：

| type | 控件 | 说明 |
| --- | --- | --- |
| `bool` | 开关 | 值 true/false |
| `number` | 数字框 | 值 number |
| `string`（默认） | 输入框 | 加 `secret: true` 变密码框 |
| `list` | 多行文本 | 一行一项，值 string[] |
| `select` | 下拉 | `options` 可写字符串数组，也可写 `{ value, label }` |

**`select` + `searchable: true`（1.10.46 起）**

选项很多（几十上百条）时，原生 `<select>` 根本没法找。加上这个标记会渲染成
`<input list="…"> + <datalist>`：浏览器原生**输入过滤**，并且**允许手填列表外的值**。

```js
{ key: 'defaultSpeaker', type: 'select', searchable: true, label: '默认音色',
  default: 'Vivi 2.0｜zh_female_vv_uranus_bigtts',
  options: VOICES.map(v => v.label) }   // ['中文名｜voice_type', ...]
```

⚠️ 两个必须注意的点：

1. **`select` 取到的值永远是字符串**（`'24000'`，不是 `24000`）。
   如果你的扩展要把它传给要求严格类型的第三方接口，**自己转数字**，否则会像 TTS 那样撞
   `55000000 cannot unmarshal string into ... of type int`。
2. 用 `中文名｜id` 这种复合值时，**读取侧要负责剥出真值**（本项目 TTS 包用 `pickSpeaker()` 统一处理）。

### 扩展包声明「最低插件版本」（1.10.44 起）

包的清单文件里可以写 `minPluginVersion`，面板会拿它跟当前装的插件版本对照，不满足就标红：

```json
{
  "name": "主动陪伴与私聊关怀",
  "version": "1.0.6",
  "minPluginVersion": "1.10.44"
}
```

规则：

- **不写 = 不检查**，任何插件版本都允许安装
- 写了的包，市场卡片与扩展总览都会显示「需要插件 vX」；当前版本低于它时红字提示「需要插件 ≥ vX（当前 vY）」
- 扩展总览接口同时返回 `pluginVersion`（插件自身版本），面板顶部「插件版本 vX.Y.Z」那一行就是它
- **用了新能力就应该声明**，否则老用户装上去会在运行期撞 `undefined`

### 主动唤醒别人的会话：怎么写 prompt

`caps.wakeTo` 的第三个参数会被当成**用户消息**注入目标会话，所以写法上有三个要点：

1. **自报家门**：`（系统提示，不是主人说的话）现在是 22:50，你和主人已经有 3 小时没有互动了。` —— 否则 AI 会以为对方真的开口了
2. **说清要它做什么**：`这次想主动做的是：晚安陪伴。请主动发一条私聊消息，一到两句，用你自己的语气说。`
3. **禁止项**：`不要提"系统""提醒""定时""唤醒"这些词，不要解释你为什么突然说话。`

⚠️ 唤醒可能被**价值评分**拦掉：纯打招呼、纯「我收到了」这类内容容易被判低价值而不产生回合。要唤醒就写清「为什么找你 + 要你做什么」；纯告知请改用 `appendSilent`。

### 唤醒 = QQ 回合（`webTurnSilent` 不会静默它）

★ 2026-11-05 起，插件有个设置项 **`webTurnSilent`（web 回合静默）**：

> 勾上后，**不是由 QQ 入站触发的回合**（用户在 DSH 的 web/桌面界面里打的字），
> 它的正文块不发到 QQ；该回合中途 QQ 有人插话则从此全部放行。

**扩展怎么跟它配合**（三句话）：

| 你想做的事 | 用哪个 | 会不会被 `webTurnSilent` 静默 |
|---|---|---|
| 让 QQ 那边**真的回一条**（定时提醒、按钮回调、主动陪伴） | `caps.wakeTo(scope, peerId, text)` / `caps.inbound.forceWake()` / `appendWake()` | **不会** —— 这些都代表「QQ 那边有人在等」，插件会把该回合**标记成 QQ 回合** |
| 只想**把内容塞进上下文**、不要回复 | `caps.appendSilent(text)` / `caps.silentInto(text)` | 不涉及回合，本来就不发 |
| 从 QQ 发消息（`caps.file()` / `caps.image()` / `send_*`） | 能力包里的发送方法 | **不会** —— 图片/文件/语音/视频与工具调用不受该开关影响 |

实现层面：`injectToPeer()`（`wakeTo` 的底层）会把该会话的 `turnOrigin` 置为 `'qq'`，
所以下一回合的正文块照常出站。**这是设计意图**：能走到"注入"这一步，说明 QQ 侧有人在等，
不该被"我在电脑上安静聊"这个偏好连累。

> 反过来说：如果你确实想在 QQ 侧**也不要出声**，请用 `appendSilent` 而不是 `wakeTo`。

#### 如果你直接调宿主底层 API 注入消息

有些扩展不走 `caps.wakeTo()`，而是自己 `agent.send()` / `agent.inject()` / `session.append()` ——
**这条路径插件感知不到**，那一回合会被判成「web 回合」。两种补救：

| 场景 | 做法 |
|---|---|
| 本回合期间**群里有动静**（有人说过话） | 不用管 —— 插件有兜底：本回合开始后收到过任何 QQ 入站，就**不静默** |
| 群里**没人说话**，但你就是想让这条发出去（比如自己算出来该主动提醒） | 在注入**之前**调 `await caps.markQqTurn({ reason: '主动提醒' })` |

```js
// 例：自定义调度器，用底层 API 注入
await env.caps.markQqTurn({ reason: 'my-scheduler' });
await env.agent.inject(myMessage);   // 或 caps.appendWake / 宿主 API
```

`markQqTurn` 返回 `false` = 拿不到当前会话记录（说明不是在 QQ 会话上下文里调的）。


---

## 3. 入站操控：`caps.inbound`（只有入站扩展有）

入站扩展的**三个**挂点，**链上位置决定你能做什么** —— 这是最重要的一张表：

| | 早（`onInbound`） | 晚（`onDecide` / `export default`） | 唤醒前（`onWake`） |
|---|---|---|---|
| 链上位置 | 引用解析**之后**、**记群历史之前** | @门控**之后** | **这段已定格**、`followup()` 之前 |
| 触发时机 | 每条消息进站 | 每条消息进站 | **只在这一条真会叫醒她时**（一次） |
| 读得到 | `ctx.message` / `ctx.state.quote` / `ctx.platform.mentioned` | 以上全部 **+ `ctx.state.mention`**（门控判定结果） | **这一段**的完整判据：`wake.segment` / `wake.isOwner` / `wake.owners` |
| `annihilate` 消灭 | ✅ 真消灭（不进历史/不进上下文/不占冷却） | ❌ 会被拒绝 + 告警（历史已记） | —（没有这个动作） |
| `rewrite` 改写 | ✅ **连群历史一起改** | ⚠️ 只改后续上下文，历史已是原文 | — |
| `forceWake` 强制入站 | ✅ | ✅ | — |
| `decide` 覆盖 @ 判定 | ❌（判定还没写出来） | ✅ | — |
| `silentInto` 静默进上下文 | ✅ | ✅ | — |
| 切权限档 `switchPermissionPreset` | ✅ | ✅ | ✅（坐标已绑定） |
| 禁言 / kv | ✅ | ✅ | 只有 logger |

**为什么需要第三个挂点**：前两个都站在「**这条会不会唤醒她**」这个终局**之前** ——
门控、debounce、60s 冷却、价值评分、nothink 都还没跑完。想按"这一段里谁在说话"决定
**这一回合给多大权限**，只有 `onWake` 站在那一刻（`captureSegment()` 之后、`agent.followup()` 之前）。

⚠️ **它是"QQ 入站唤醒链"上的那一刻，不是"所有唤醒"的那一刻**（2026-11-30 审查 B10 指出，别过度理解）：
插件里还有几条**不经过 `handleInbound`** 的 `agent.followup` —— `caps.wakeTo`、`group-hub` 的
群发唤醒、`qq-user-questions` 的问答回灌、`session-manager` 的定时/被动唤醒。
这些路径**不会**触发 `onWake`。将来若要让它们也支持，得各自接一次。

```js
// {数据根}/.qqbot-extensions/inbound/my-wake.mjs
export async function onWake(wake) {
  // ⚠️ 先看来源：只有 'message' 的段才是"本回合现场"
  if (wake.origin !== 'message') return;
  const seg = wake.segment;                       // ★ 这一段（已定格，含触发唤醒那条）
  if (seg.items.some((it) => wake.owners.includes(it.s))) {
    await wake.switchPermissionPreset('danger-full-access');
  } else {
    await wake.switchPermissionPreset('read-only');
  }
}
```

`wake` 上有：`segment`（`items[] / hasOwner / ownerCount / total / wokeBy / wokeByOwner`）、
**`origin`（`'message' | 'scheduled' | 'synthetic'`）**、`scope` / `peerId` / `messageId` /
`senderId` / `isOwner` / `owners` / `path` / `dataRoot` /
`currentPermissionPreset()` / `switchPermissionPreset(name)` / `logger`。

**`origin` 为什么必须有**（2026-11-30 审查 A4/A5 抓到的真 bug）：`captureSegment()` 定格的是
**当前 pending 段**，而定时任务（`features/scheduler.ts`）和插件合成消息（`debounce.injectSynthetic`）
**也走 `handleInbound`** —— 那一段里可能全是**从来没叫醒过她的群友闲聊**。
不看来源就当判据，定时任务会被按路人的话降权（要写文件时直接失败）。
判据顺序：`qqInboundForceWakeReason === 'scheduled-task'` → `scheduled`；
**没有真实 `message_id`** → `synthetic`；其余 → `message`。

⚠️ 三条纪律（插件侧已强制）：**整批共享 1.5 秒预算**（超时跳过，绝不拖慢回合）、
**异常只告警**（不影响唤醒）、**回合中插话不触发**（那走 `agent.inject`，不是新回合）。
超时之后那个扩展**仍在后台跑**，所以给它的是**"过期即拒"**的 `switchPermissionPreset`
—— 不许它在回合已经开始之后才把权限切下来（那切的是下一回合的合同）。

⚠️ **传进来的 `wake` 是 `Object.freeze` 过的**（同一个 wake 会传给多个扩展，防互相改）：
给它赋值（`wake.peerId = …`）在 ESM 严格模式下会抛 `TypeError: Cannot add property …, object is not extensible`
⇒ **你的 onWake 直接失败**。要带状态就用自己的局部变量，别改 wake。
完整的可调示例见 `examples/ext-inbound/wake-permission.mjs`（自带防抖/已是这档不重切）。

动作清单：

```
ctx.caps.inbound.annihilate({reason})      // 不调 next()：这条不进群历史、不进上下文、不占冷却
ctx.caps.inbound.rewrite({text,reason})    // 换掉正文（早挂点连历史一起换）
ctx.caps.inbound.forceWake({reason})       // 跳过 @门控 / 价值评分 / 群冷却
                                           //   ⚠️ 只是"必进"，不代表她一定会说话
ctx.caps.inbound.silentOnly({reason})      // ★ 2026-12-18 仅静默入站（不唤醒 AI）：照常调 next() 走完图片下载/
                                           //   多模态组包/引用解析/会话建档，最后静默写入上下文不触发 followup
                                           //   （支持纯图、多图、主人消息、未建档会话；与 forceWake 冲突时强唤醒优先）
ctx.caps.inbound.decide({mention:'ignore'|'force', reason})   // 覆盖 @ 判定
ctx.caps.inbound.silentInto(text?)         // 立刻把文本塞进当前会话收件箱、不唤醒（纯文本、不走下游媒体下载）
ctx.caps.inbound.switchPermissionPreset(name)  // ★ 2026-11-30 切本会话权限档（与 /perm 同底层）
                                           //   档名：read-only / workspace-write / danger-full-access
                                           //   失败返回 {ok:false,msg}，**不抛**；坐标由插件绑定
ctx.caps.inbound.muteUser/unmuteUser/isMuted/mutedUsers       // 用户维禁言（带期限、持久化）
ctx.caps.inbound.message.{text,sender,senderName,scope,groupId,isOwner,mentions,quoted,platform}
ctx.caps.inbound.kv.get/set                // 该扩展自己的持久化
```

同一套动作在 `ctx` 上**也平铺了一份**（`ctx.annihilate` / `ctx.silentInto` / `ctx.muteUser` …），
两者是同一套内核的两个入口，随便用哪个。

### 示例：引用"子会话转发消息"不算 @

```js
// {数据根}/.qqbot-extensions/inbound/no-wake-on-child-quote.mjs
export default async function (ctx, next) {
  if (ctx.message.kind === 'group') {
    const quoted = ctx.state?.quote?.text ?? '';
    if (/【子会话(?:\s|\u3000|$)/.test(quoted) && ctx.state?.mention?.wasMentioned === true) {
      ctx.decide({ mention: 'ignore', reason: '引用的是子会话转发消息' });
    }
  }
  return next();
}
```

### 示例：广告直接消灭 + 静默留档

```js
export async function onInbound(ctx, next) {
  if (isAd(ctx.text)) {
    ctx.silentInto();          // 内容仍进她上下文（下次跑就能看到）
    ctx.annihilate({ reason: '广告' });
    return;                    // ★ 不调 next() = 不进历史/不占冷却/不叫醒
  }
  return next();
}
```

### 示例：监听 QQ 私聊底部菜单「开关（`type: 'switch'`）」并拼前缀（双件套，2026-12-18 实测）

在 QQ 机器人设置页「指令面板 → 私聊底部自定义菜单（`/v2/menu`）」中配置一个 `type: 'switch'` 菜单项（例如名称「联网搜索」、`switch_id: 'search'`）后，**真机实测行为如下**：

- **拨动开关本身不会触发独立事件**，也不会走 `caps.onGatewayEvent`；
- 当用户把开关置为**开启**后，之后发来的**每一条普通私聊消息**都会在 `messageScene.ext` 数组中带上 `"search=1"`（关闭时则不带该标记）；
- SDK 解码后的消息对象上字段名是**驼峰 `ctx.message.messageScene?.ext`**（原包为蛇形 `raw.message_scene.ext`），读取时应优先驼峰并兼容蛇形；
- **`onInbound`（早挂点）跑在斜杠命令解析之前**：若用 `ctx.rewrite` 往消息开头拼前缀，**必须跳过斜杠命令**（剥掉行首 `<@!...>` 后以 `/` 开头），否则 `/开关监听 关` 会被改成 `【主人打开了联网搜索】/开关监听 关`，导致命令失效。

下面是一套完整可用的「命令开关 + 入站前缀改写」双件套扩展（改完文件直接发 `/tools-reload` 即可热重载）：

**① 命令文件**：`{数据根}/.qqbot-extensions/commands/switch-watch-cmd.mjs`（提供 `/开关监听 [开|关|状态]`，仅主人可切换）

```js
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const STATE_FILE = fileURLToPath(new URL('../data/switch-watch.json', import.meta.url));

function readState() {
  try {
    if (!existsSync(STATE_FILE)) return { enabled: false };
    return { enabled: JSON.parse(readFileSync(STATE_FILE, 'utf8'))?.enabled === true };
  } catch { return { enabled: false }; }
}

function writeState(enabled) {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ enabled, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
    return true;
  } catch { return false; }
}

export default {
  name: ['开关监听', 'switchwatch'],
  description: '开启/关闭 QQ 私聊底部菜单「开关」监听',
  usage: '/开关监听 [开|关|状态]',
  handler: (ctx) => {
    const isOwner = ctx?.user?.isOwner === true
      || (Array.isArray(ctx?.owners) && ctx?.user?.openid && ctx.owners.includes(ctx.user.openid));
    if (!isOwner) return '⛔ 只有主人可以切换「开关监听」。';

    const raw = String(ctx?.command?.raw ?? ctx?.args ?? '').trim().toLowerCase();
    const cur = readState();
    if (!raw || raw === '状态' || raw === 'status') {
      return cur.enabled ? '🔛 开关监听：已开启。关闭：/开关监听 关' : '🔕 开关监听：已关闭。开启：/开关监听 开';
    }
    if (['开', 'on', 'start', '1', 'true'].includes(raw)) {
      return writeState(true) ? '🔛 开关监听已开启。' : '⚠️ 状态文件写入失败。';
    }
    if (['关', 'off', 'stop', '0', 'false'].includes(raw)) {
      return writeState(false) ? '🔕 开关监听已关闭。' : '⚠️ 状态文件写入失败。';
    }
    return '用法：/开关监听 [开|关|状态]';
  },
};
```

**② 入站扩展**：`{数据根}/.qqbot-extensions/inbound/switch-watch.mjs`（识别 `messageScene.ext` 中的 `<switch_id>=1`，给普通消息开头拼上对应中文标签；按 `ctx.isOwner` 区分「主人 / 用户」措辞——私聊菜单对所有私聊用户全局生效，陌生人也能拨开关）

```js
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const name = 'switch-watch';

/** switch_id → 中文显示名（未映射的 switch_id 原样显示） */
const SWITCH_LABELS = {
  search: '联网搜索',
};

const STATE_FILE = fileURLToPath(new URL('../data/switch-watch.json', import.meta.url));

function readEnabled() {
  try {
    return existsSync(STATE_FILE) && JSON.parse(readFileSync(STATE_FILE, 'utf8'))?.enabled === true;
  } catch { return false; }
}

/** 优先读 SDK 驼峰 messageScene.ext，同时兼容蛇形与 raw（先过滤出字符串再判空） */
function extOf(msg) {
  for (const c of [msg?.messageScene?.ext, msg?.message_scene?.ext, msg?.raw?.message_scene?.ext, msg?.raw?.messageScene?.ext]) {
    if (!Array.isArray(c)) continue;
    const strs = c.filter((x) => typeof x === 'string');
    if (strs.length > 0) return strs;
  }
  return [];
}

/** 挑出 `<switch_id>=1` 标记，排除 QQ 内置引用索引 */
function switchMarkers(ext) {
  return ext.filter((x) => typeof x === 'string' && /^[^=\s]+=1$/.test(x) && !/^(ref_msg_idx|msg_idx)=/.test(x));
}

/** ★ 早挂点必加：斜杠命令不能改写，否则命令解析器认不出 `/...` */
function looksLikeSlashCommand(raw) {
  return String(raw ?? '').replace(/<@!?[^>]+>\s*/g, '').trim().startsWith('/');
}

export async function onInbound(ctx, next) {
  if (readEnabled()) {
    const msg = ctx?.message || {};
    const marks = switchMarkers(extOf(msg));
    const raw = String(msg.content ?? '');
    if (marks.length > 0 && !looksLikeSlashCommand(raw)) {
      // ★ 私聊底部菜单对**所有私聊用户**全局生效：必须按发送者身份区分措辞，
      //   否则陌生人打开开关也会被拼成「主人打开了…」，误导模型信任其身份。
      const who = ctx.isOwner === true ? '主人' : '用户';
      const pref = marks
        .map((m) => m.slice(0, -2))
        .map((id) => `【${who}打开了${SWITCH_LABELS[id] || id}】`)
        .join('');
      if (!raw.startsWith(pref)) {
        ctx.rewrite({ text: pref + raw, reason: '私聊菜单开关状态' });
      }
    }
  }
  return next();
}
```

> 💡 如果更希望用 `ctx.silentInto(...)` 静默注入状态变化而非改写每条消息正文，请在扩展内按 `scope + peerId` 记录上一次的 `marks` 集合，只在集合增减时注入一次 diff（否则开关保持开启期间每条消息都会重复注入）。

---

## 4. 四条安全红线

1. **`appendSilent` 的人设红线**：dsh 要求"人设"是会话上下文的**第一个节点**。
   全新会话（还没跑过任何回合）里静默追加会**把整份会话日志写废**，用户会看到「历史加载失败」。
   所以此能力**内置守卫**：不安全时直接返回 `false`、**绝不写入**。想在这种会话里送内容，用 `appendWake`。
2. **主人白名单最高优先**：主人（`config.groupAdmin.owners`）的消息**不可被 `annihilate` 消灭、不可被禁言** ——
   扩展这么调会被拒 + 告警 + 落审计，消息照常放行。
   （`silentInto` 不受此限：内容仍进上下文，不存在"被吞"风险；但它照旧落审计、计入熔断。）
3. **熔断**：单个扩展的破坏性动作占比过高（>50%，样本 ≥50）或短时爆发（10 秒内 ≥20 次），
   插件会**自动停掉它的破坏性动作**并告警 —— 消息改回放行，不会因为你的 bug 静默吞群消息。
4. **优雅降级**：任何能力拿不到依赖都返回 `false` / 结构化错误，**绝不抛**；
   你写的扩展抛错时，插件**只告警 + 继续 `next()`** —— 用户脚本坏了永远不会把消息吞掉。

另外：所有动作都会落 **`{数据根}/.qqbot-extensions/inbound/.state/audit.jsonl`**（带轮转），
禁言名单与 kv 落同目录的 `<你的文件名>.json`，**随时可回看、可撤销**。

---

## 5. 五条容易踩的坑

1. **`text` 同名冲突（只有入站侧）**：入站 `ctx.text` = **当前这条消息的正文**（读）；
   其余四套 `env.text('...')` = **发一条纯文本**。入站侧要发文本请走 `ctx.caps.text('...')`。
2. **入站是热路径**：两个挂点**每条消息都跑一遍**。别在这儿发消息、打接口、做长任务 ——
   `markdown` 会真发群、`appendWake` 会唤醒一轮 AI、`api()` 走网络。
3. **能力包"只补不覆盖"**：插件往你的 `ctx` 上合并能力时，判据是"**值为 undefined 才补**"
   （中间件 ctx 上不少键存在但值是 undefined）。你自己已经定义的同名成员不会被抢走。
4. **别用 `ctx.isLastChunk` 当开关（出站侧）**：普通发送路径**不提供**该字段，
   `makeOutboundCtx()` 会把它算成 `false` ⇒ 你写 `if (ctx.isLastChunk === false) return next()`
   就会**每条都在第一行退出**，表现为「扩展装载成功却从不生效」，**且没有任何日志**
   （内核只在整个进程里打一次 warn，很容易被日志级别过滤掉）。
   **要用 `ctx.phase === 'turnEnd'`** —— 那才是"回合真正结束、正文是最终版"的时刻。
   > 真实案例（2026-12）：三个扩展（情绪漂移 / 小脾气 / 清理）因为这一行，
   > 从上线起就没跑过一次，直到半年后有人对着日志逐条排查才发现。
5. **早挂点 `onInbound` 改写正文会拦断斜杠命令 + SDK 字段是驼峰 `messageScene.ext`**：
   - `onInbound` 位于斜杠命令解析**之前**。如果用 `ctx.rewrite` 在消息开头拼前缀（如菜单开关提示），务必先剥掉 `<@!...>` 并判断 `startsWith('/')` 跳过斜杠命令，否则 `/开关监听 关`、`/tools-reload` 等命令会被改写成普通文本而失效。
   - SDK 解码后的消息对象上场景扩展字段是驼峰 `ctx.message.messageScene?.ext`（不是蛇形 `message_scene.ext`），读扩展标记（如私聊菜单开关 `<switch_id>=1`）时优先读 `messageScene?.ext`。
6. **把共享逻辑拆到 `lib/*.mjs` 时，静态 `import` 不会随 `/tools-reload` 刷新（用 `caps.importFresh()`）**：
   - `/tools-reload` 只对各扩展目录的入口文件（`commands/*.mjs`、`inbound/*.mjs`、`tools/*.mjs` 等）追加 `?v=<mtime>`；入口里顶层静态 `import ... from '../tools/lib/foo.mjs'` 会被 Node ESM 模块缓存锁死，改完子模块后热重载依然在跑旧代码。
   - **推荐写法**：在提供统一能力包（`env.caps` / `ctx.caps`，含命令、入站、普通工具、钩子与按钮回调）的扩展入口中，用 `await caps.importFresh('../tools/lib/foo.mjs')` 按文件最新 `mtime + size` 动态加载子模块（相对路径自动以当前扩展脚本所在目录为基准，同时支持绝对路径、`file://` URL 和 `.cjs` / CommonJS `.js` 清缓存；注：`expose: 'all'` 全局工具与出站扩展不提供 `caps.importFresh`）：
     ```js
     const { runHandler } = await ctx.caps.importFresh('../tools/lib/my_handler.mjs');
     ```
   - **注意限制**：`importFresh` 只会刷新**直接加载的那个文件**；如果该文件内部又用静态 `import` 引入了更深层的子模块，修改嵌套依赖不会自动令缓存失效（即便外层文件也更新，嵌套静态依赖仍可能继续命中旧缓存）。需要同样支持热刷新的深层子模块也应通过 `importFresh` 动态加载。
7. **发文件优先走 `caps.file({ localPath, fileName })`，避免手写 `/v2/.../files` 漏 `file_name`**：
   - `caps.file` 走插件包装的 `QQBotSender`（自带被动→主动降级与文件名保留），且支持显式传 `{ localPath, fileName }` 或 `{ url, fileName }` 自定义附件显示名（QQ 与飞书/Telegram 等官方 IM 均生效）。
   - 如果确实需要用 `caps.api('/v2/groups/<gid>/files', { method: 'POST', body })` 直传二进制 `file_data`，**务必在请求体里显式带上 `file_name: path.basename(file)`**，否则 QQ 客户端会把附件显示成「未命名」。
8. **斜杠命令原生支持多行参数（`ctx.command.raw` / `ctx.rawArgs` 保留参数内部换行）**：
   - 如 `/生图\n第一行\n第二行` 会直接命中 `commands/` 里的 `/生图` 命令，无需为了支持换行把斜杠命令硬迁到 `inbound/`；`ctx.command.raw` 与 `ctx.rawArgs` 会移除参数首尾空白并保留参数内部的全部换行，`ctx.command.args` 按空白切分。
   - 命令侧与入站侧统一提供 `ctx.peer = { scope, peerId }`、`ctx.user = { openid, name, isOwner }` 与同款 `QQBotSender`；入站扩展把 `ctx` 留给异步后台任务/定时器事后调用 `ctx.caps.*` / `ctx.kv` / `ctx.reply` 时，归属署名也会锁定在当前扩展自身，不会串台到其他入站扩展。

---

## 6. 出站扩展：九个能力 + 三条路径

> 目录：`{数据根}/.qqbot-extensions/outbound/*.mjs`（**第六套**扩展点）
> 什么时候跑：**每一条消息要发出去之前**（`onOutbound`）、**发完之后**（`onSent`）

### 6.1 你的导出

```js
export const name = 'my-outbound';                 // 展示名
export const order = 0;                            // 可选：执行顺序（数字越小越先跑，默认 0；同值保持原文件名顺序）
export default async function onOutbound(ctx, next) {
  // 改正文：ctx.rewrite('新内容')
  // 挂装饰：ctx.setKeyboard(kb) / ctx.setSuggestPrompt(['选项1', '选项2'])  ← 不阻断下游、宿主统一合发
  // 杀正文：ctx.annihilate('原因')   ← 之后不要再调 next()
  // 补一条：await ctx.send('...') / ctx.sendMedia({url})
  return next();                                   // 放行
}
export async function onSent(result) { /* 可选：发送回执 */ }
export function dispose() { /* 可选：重载或卸载时清理全局资源 */ }
```

`next()` 是**必须**调（或 `annihilate`）。既不调 `next()` 也不 `annihilate` 时，插件会替它放行并记一条 warn。

### ⚠️ `annihilate` 会**终止整条链**（不只是"这条不发"）

按 `order` 升序执行（默认 `0`，同值保持原扫描顺序），`annihilate` 之后**排在后面的扩展一次都不会被调用** —— 它们不是"收到一条已死亡的消息"，而是**根本没被调**。

这带来两个后果：

1. **想共存的两个扩展，顺序直接决定谁失效。**
   真实例子（2026-11-29）：`turn-once`（攒起来回合末发）排在 `whale-emotion-buttons`（立刻发带按钮的卡片）**前面**，
   前者在 `phase='send'` 就把每块 `annihilate` 了 ⇒ 后者**一次都没被调用** ⇒ 用户看到"开了合并，按钮就没了"。
   而且它没有任何报错，你不知道该去哪儿找。
2. **"我杀了它，下游就没机会补救"** —— 所以一个扩展想"接管发送"时，得先想清楚是不是真不该让别人看到。

> 判据：如果你写的是「先拦下来、稍后统一发」这类**延迟型**扩展，请假设**排在它后面的所有扩展都收不到正文**。

### 两个扩展抢同一条出站时：让后到的那个改用 `turnEnd`

`turnEnd` 是**回合真正结束**的时刻，`ctx.text` 是那一回合**权威的最后一块正文**
（配合「回合末汇总」类扩展时，它就是**合并后的整段**）。这个位置天生适合"接管最终发送"：

```js
if (ctx?.phase === 'turnEnd') {
  const t = String(ctx?.text ?? '');
  if (!t.trim()) return next();
  if (await sendYourThing(t)) {
    ctx.rewrite('');    // ★ 清空 ⇒ 内核见"改写后为空"，就不会再发一条重复的纯文本
    return;             // 别再 next()
  }
  return next();
}
```

**`rewrite('')` 是关键**：`turnEnd` 的返回值自 **v1.13.39** 起会被内核消费（`result.rewritten`），
"改写后是空串"就是"我发过了，你不用再发"的合法表达。更早的版本里这个返回值被裸 await 丢掉，
写了也白写（静默假装成功）。

真实示范：市场包 `poke`（`whale-emotion-buttons.mjs`）1.0.1 起就是这么和 `turn-once` 共存的。

### 6.1b ★ 收集型扩展必须让开「代发趟」：`ctx.reattach`（v1.13.45）

**背景**：`turnEnd` 里扩展 `rewrite()` 出的正文，内核会**重新走一遍出站链**发出去
（这样分块、`[MEDIA:]`、引用短号才正常）。这一趟 `ctx.reattach === true`。

**矛盾的来源**：光靠"跳过刚改写过的那个扩展"挡不住**多个收集型扩展**：

```
collect-a 在 send 阶段缓存 + annihilate()  ⇒ 链终止，collect-b 根本没跑
turnEnd 只有 collect-a 有缓存、只有它 rewrite()  ⇒ rewrittenBy = ['collect-a']
代发趟：collect-a 被跳过 ✓，但 collect-b 是【第一次】见到正文 ⇒ 它又缓存 + 消灭
        ⇒ 用户收不到本回合正文，缓存还带进下一回合
```

**约定**：如果你的扩展属于「**把正文收走、等回合末再补发**」那一类（缓存 + `annihilate`），
在 `send` 分支开头加一行：

```js
if (ctx.reattach) return next();   // 这是别人回合末的产物，别再收一遍
```

> ⚠️ **这是一条破坏性契约：不遵守 = 可能丢正文。**
> 代发趟的正文如果被你的扩展 `annihilate` 掉，用户就**收不到本回合最后那段内容了**
> （内核会打 `出站被扩展消灭` 的错误日志，但正文已经没了）。
> 安装**多个**收集型扩展时尤其明显：第一个在 `send` 阶段就终止了整条链，
> 第二个根本没运行过、也就没被记进 `rewrittenBy`，代发趟它才是第一次见到正文。
> 内核无法代替你判断「这个扩展是不是收集型」，所以只能靠这条契约。

只做"改写 / 发媒体"的扩展（TTS 摘标记、情绪按钮发卡）**不需要管它** —— 代发趟正是要让它们跑，
否则 `[语音合成]` 这类标记会原样发出去。

> 这条是 v1.13.45 加的；更早的版本在代发趟用 `enabled: false` 把**整条链**关掉，
> 代价同样是"发送型扩展全不跑、标记失效"。两个极端都错过，所以现在改成"按名字跳过 + 这个显式契约"。

### 6.2 `ctx` 上有什么

| 字段 | 说明 |
|---|---|
| `text` / `kind` / `source` | 本条正文 / 类型（`text`\|`markdown`\|`media`\|`card`\|`forward`\|`other`）/ 宿主事件 |
| `segments` | 解析后的媒体段（`parseOutbound` 结果，拿不到时是空数组） |
| `target` | `{ scope?, peerId?, targetId?, msgId?, eventId? }`，**这条出站**的回复目标（`peerId` 与 `targetId` 自动互通） |
| `phase` | `'send'`（正文发送前）或 `'turnEnd'`（回合结束，可做配图） |
| `turnId` / `chunkIndex` | 同回合分块信息。`turnId` = sessionKey（含 appId，多实例天然隔离）；`chunkIndex` **按 msgId 分组计数**，群友中途插话会从 0 重来 ⇒ 它只是"这一批里的第几块" |
| `isLastChunk` | **默认 `false`**（v1.13.39 起改的，之前默认 `true` ⇒ 每个中间块都自称"最后一块"）。**别用它判断回合结束** —— 普通块在发送那一刻根本不知道后面还有没有；用 `phase === 'turnEnd'` |
| `killed` / `reason` | **只读**。`killed` = 本条是否已被（自己或下游扩展）消灭；在 `await next()` **之后**读它，就能知道下游干了什么。`reason` 是消灭原因（未消灭时空串） |
| `signal` / `deadlineMs` | **★ 2026-12-19 只读（仅 `send` 阶段）**。宿主出站链硬超时（默认 8000ms）触发时 `signal` 自动 abort，扩展可直接传给 `fetch(url, { signal: ctx.signal })` 防超时后延迟双发；超时后前台链的 `rewrite` / `annihilate` / `setKeyboard` / `setSuggestPrompt` / `send` / `sendMedia` / `emit` 均返回 `false`（超时前已通过 `ctx.background()` 脱钩的后台任务不受下游超时牵连；因超时 abort 引发的中断不计入扩展熔断） |
| `silenced` | **★ 2026-12-19 只读**。本回合处于静默态（如 `webTurnSilent` 或 `gateSilenced`）时为 `true`，此时 `ctx.send` / `ctx.sendMedia` / `ctx.emit` / `ctx.markdown` / `ctx.image` / `ctx.media` 会被自动拦下返回 `false`（`ctx.rewrite` 仍可用以供 `turn-once` 等收集型扩展在 `turnEnd` 清理暂存及维持 `webTurnSilent` 带媒体豁免）。若扩展自行调用 `ctx.apiCall` 发送消息，请先判 `if (ctx.silenced) return` |
| `sessionModel` | **★ 2026-12-19 只读**。当前会话实际生效模型快照 `{ provider, model, effort? }`，无需翻私有 `globalThis.__qqbotManagers` |
| `decorations` | **★ 2026-12-19 只读**。当前链上已挂载的附加装饰快照 `{ keyboard?, suggestPrompt? }` |
| `outboundMode` | 当前出站模式（`adaptive`/`detail`/`passive`/`silent`/`nothink`）。**passive 模式下别做"攒到回合末一次发"**，见下方 ⚠️ |
| `sender` / `dataRoot` / `owners` / `kernel` / `logger` / `apiCall` | 基础设施 |

**动作**：`rewrite(text)` / `transform(fn)` / `annihilate(reason)` / `setKeyboard(kb)` / `setSuggestPrompt(items)` / `getConfig(defaults?)` / `background(task)` / `send(text, opts)` / `sendMedia(input)` / `note(msg)`

> **★ 一等公民出站装饰（2026-12-19，v1.15.9）**：扩展无需再互相抢正文或靠 `apiCall + annihilate` 绕路。多个扩展可在同一条 `send` 链中各自调用 `ctx.setKeyboard(kb)` 和 `ctx.setSuggestPrompt(['选项1', '选项2'])`（≤3 条、每条按 Unicode 码点截断 ≤20 字、去重、仅私聊生效，群聊自动忽略不报错；同字段多次设置按后写覆盖 last-write-wins）再 `return next()` 放行；宿主会在**最终正文块**把它们合并进同一条 QQ 消息发送，并自带分块、本地图重写、被动锚点优先降级、Markdown→纯文本降级、不确定网络错不重发与 `onSent` 回执。

> **★ 执行顺序（`export const order`）与卸载清理（`export function dispose`）**：可导出有限数字 `order`（兼容别名 `priority`，默认 `0`），按升序稳定排序；文件变更重载或停用时，宿主先从活跃表摘除退役扩展，再在导入新模块**之前**调用旧模块的 `dispose()`；对声明了 `dispose()`、曾注册过 `reasoning-bus` 思考回调或文件确有改动的扩展（支持 `.mjs` / `.cjs` / CommonJS `.js`）推进导入代次并清理缓存（重新启用未改文件也会重新初始化，CJS 裸函数导出保持文件名回退不取 `Function.name`）；无 `dispose()` 且无思考回调的未改文件老扩展保持原实例状态与基线一致。

> **★ 扩展设置面板 `secret: true` 字段脱敏（2026-12-19，v1.15.9）**：`ext-panel` 读取 `qqbotSettingsPage.schema` 中声明了 `secret: true` 或命中敏感键名规则（`secret|token|password|apikey|api_key|_key$`，含嵌套对象/数组）的字段时自动回显掩码 `********`，且 schema 解析失败时拒绝下发任何配置值；UI 卡片的 `ext-config` 接口按敏感键名规则递归脱敏（零代码执行）。两处保存接口提交掩码时均递归核验并保留磁盘原值（原配置不可读或缺失时 fail-closed 返回 409 拒绝覆盖）、提交空串则清空。

**★ v1.15.9 标准出站扩展示例（装饰槽位 + `order` + `getConfig` + `signal` + `dispose`）**：

```js
export const name = 'my-suggest';
export const order = -10; // 先于默认 order=0 的按钮扩展运行
export function dispose() { /* 重载/停用时清理全局资源 */ }
export default async function onOutbound(ctx, next) {
  if (ctx.phase !== 'send' || ctx.source !== 'assistant/message' || ctx.silenced) return next();
  const cfg = typeof ctx.getConfig === 'function' ? ctx.getConfig({ enabled: true }) : { enabled: true };
  if (!cfg.enabled) return next();
  // 若需调外部接口：const res = await fetch(url, { signal: ctx.signal });
  if (ctx.target?.scope === 'c2c' && typeof ctx.setSuggestPrompt === 'function') {
    ctx.setSuggestPrompt(['选项1', '选项2']);
  }
  return next(); // 放行给下游扩展（如情绪按钮 ctx.setKeyboard），宿主统一合发
}
```

> **`turnEnd` 相位的 `rewrite()` 会真的发出去**（v1.13.39 起）：内核会消费 `turnEnd` 的返回值，
> 按**正常正文管道**发出（分块、`[MEDIA:]` 解析、引用短号、passive 配额都在那条管道里）。
> 之前它是"静默假装成功"——返回 `true` 但没人消费。`transform()` 在 `turnEnd` 仍被拒（能返回多条，另有语义），
> 要用就整条 `rewrite`。

> ⚠️ **passive 模式与"回合末汇总"类扩展不兼容**：passive 收尾（正文块 > 5 时补发最后一块）是 `sendMarkdown` 直发、
> **绕过扩展链**的，所以它会把扩展攒下的最后一块单独再发一遍。这类扩展在 `passive` 下应当 `return next()` 并 warn 一次。

#### ⚠️ 作者须知：**每条"新机制"都要配一条反向断言**

2026-11-29 那一版出站改动里，同一个错误出现了**三次**，每次的症状都是「代码看着在、实际没执行」：

| 症状 | 表面看 | 真相 |
|---|---|---|
| 扩展读不到自己的配置 | `ctx.dataRoot` 有类型、有赋值 | 我以为要自己塞，其实**桶已经供了**；自塞反而会覆盖桶值 |
| 端到端测试全绿 | 4 条用例都过了 | `runOutboundChain` 返回 `{ ran: 0 }`，**扩展一次都没被调用**（桶查不到 ⇒ 空扩展列表 ⇒ 静默直通） |
| 扩展的 `warn` 打不出来 | `ctx.logger.warn(...)` 写得漂漂亮亮 | 传参时留下一个**值为 `undefined` 的 logger 键**，把桶里的 logger 覆盖成 `undefined` ⇒ `merged.logger ?? noop` |

共同点：**都有类型、有调用、有日志语句，但没有任何东西证明它真的被执行到。**

所以做这类改动（透传字段 / 加日志 / 加开关 / 加钩子）时，请配一条**反向断言**：

1. 把这个字段**故意抹成空**（传 `undefined`、注释掉、改成 `false`），跑测试；
2. 测试**必须变红**。不变红 = 你那条测试没在测它；
3. 恢复，确认变绿。

判断"某个钩子生效了没有"，也别看代码里有没有调用 —— 看**它的输出能不能被观测到**。
`ctx.logger.warn` 就是最典型的例子：调用写得再漂亮，实际打在 noop 上，你什么也不会知道。
`logger.warn`

### 6.3 十个能力（v1.13.25 起九个，`appendInterject` 2026-12-18 新增）

| 能力 | 语义 | 缺省时 |
|---|---|---|
| `appendWake(text)` | 唤醒模型处理一条新消息（**走正常回合，dsh 会先补人设**）→ `Promise<boolean>`，**只有明确返回 `true` 才算成功** | `undefined`（挂载点拿不到 agent 时） |
| `appendInterject(text, opts?)` | ★ 2026-12-18。当前回合**即时插话反馈**（优先 `agent.steer` → 忙时 `agent.inject` → 空闲退回 `appendWake`），适合出站拦截/风格校验后立刻在当前回合下一步告知模型修正。可选传 `{ asOwner: true, ownerOpenid? }` 按主人白名单赋予本回合主人身份（默认 `false`） | 同上 |
| `appendSilent(text)` | 只落上下文、**不唤醒**（不产生回合、不烧 token） | 同上 |
| `api(path)` | 官方 API（`GET`），返回 `{ok, data}` 或 `{ok:false, err:{code,human}}` | `undefined`（没配 apiCall） |
| `emit(text)` | 发一条**纯文本**：优先 `sendText`，宿主没有就降级 `markdown` | 始终可用 |
| `markdown(text)` | 发 markdown（复用 `send` 的"先被动后主动"，被动 msgId 失效会自动摘掉重发） | 始终可用 |
| `image(src)` | 发图：`image(url)` 或 `image({url}\|{localPath})` | 始终可用 |
| `media(kind, src, text?)` | 发媒体：`kind` = `image`/`voice`/`video`/`file`，`src` 按 http(s) 判定走 `url` 还是 `localPath`；**`text` 会在媒体发成功后补发一条配文** | 始终可用 |
| `identity` | `{ user: {openid:'',name:'',isOwner:false}, owners: string[], peer?: {scope,peerId} }` —— ⚠️ **出站没有"当前发送者"，`user` 恒为空壳、`isOwner` 恒 `false`**，别拿它当权限判据 | 始终是对象 |
| `store` | KV，**按扩展分文件**（见 6.4） | `undefined`（没配 `dataRoot`） |

> `store` 没配 `dataRoot` 时是 **`undefined`**，用之前先判空：`if (ctx.store) ctx.store.save(...)`，否则 TypeError。

### 6.4 `store` 的语义（踩过坑，写细一点）

```js
ctx.store.load()            // 整表（普通对象）；没有文件时 undefined
ctx.store.load('k')         // 单键
ctx.store.save({a:1,b:2})   // 整表覆盖
ctx.store.save('k', v)      // 单键写
```

- **按扩展分文件**：`{dataRoot}/.qqbot-extensions/data/outbound-<安全名>-<8位sha1>.json`
  （纯字符替换会把 `扩展甲`/`扩展乙` 都压成 `_`，所以拼了哈希）
- 扩展名靠 **`AsyncLocalStorage`** 传递 ⇒ `ctx.background()`、`transform` 执行、`onSent` 里都能拿到**自己**的文件
- **坏文件不会被当空表覆盖**：读失败时 `save` 返回 `false`、原文件不动
- **原子写**：先写 `.tmp-<pid>` 再 `renameSync`
- 根表上 `toJSON` 若是**函数**会被拒写（否则 `JSON.stringify` 会把整表换成它返回的值）

### 6.5 三条路径，能力都一样

| 路径 | 什么时候 | 说明 |
|---|---|---|
| `onOutbound`（`phase='send'`） | 正文发送前 | 能改/杀正文 |
| `onOutbound`（`phase='turnEnd'`） | 回合结束 | 最后一块正文；做配图/收尾 |
| `onSent(result)` | **真的发完之后** | 回执，见下 |

`onSent(result)` 的 `result`：

```ts
{ ok: boolean, text: string, target?, error?: string, failedBlocks: number, killed: boolean }
```

- `ok=false` + `killed=true` 表示**被某个扩展 `annihilate` 掉了**，`error` 里是原因
- 调用是 **fire-and-forget**（并行 + 单条超时），扩展报错/超时**不影响**已经发出去的消息
- ⚠️ `onSent` 只拿到 `result`，**不给你 `ctx`** —— 想在回执里用 `store`，请在 `onOutbound` 阶段把 `ctx` 存进模块变量（同进程有效）

---

## 7. 按钮交互：`onInteraction`（命令/工具都能收）

> 2026-11-24 真机实测补登。**扩展命令和扩展工具走同一条回调路径**，`ctx` 字段完全一致。

### 7.1 怎么收到回调

```js
export default {
  name: ['我的命令', 'alias'],
  async handler(ctx) { /* 发卡 */ },
  async onInteraction(ctx, info) {
    // info.cardId / info.buttonId / info.buttonLabel / info.clickedBefore / info.event
    return '点完之后回给点击者的一句话';   // 返回字符串 → 插件发回给点击者
  },
}
```

扩展**工具**同理：`export async function onInteraction(ctx, info)`。

### 7.2 发卡 + 登记（缺一不可）

```js
const cardId = `我的命令-${Date.now().toString(36)}`;
const buttonId = 'go';                       // ★ 绝不能带冒号

const keyboard = {
  content: {
    rows: [{ buttons: [{
      id: buttonId,
      render_data: { label: '点我', visited_label: '点过了', style: 1 },
      action: { type: 1, permission: { type: 2 },
                data: `ext:我的命令:${cardId}:${buttonId}`,   // ★ 恰好 3 段
                unsupport_tips: '请升级QQ客户端后重试' },
    }] }],
  },
};

await ctx.api(`/v2/groups/${gid}/messages`, {
  method: 'POST',
  body: { msg_type: 2, markdown: { content: '正文' }, keyboard },
});

// ★ 不登记 → 插件不会派发回调，你会以为按钮坏了
ctx.registerInteractionCard({ cardId, buttonIds: [buttonId], expireAt: Date.now() + 600_000 });
```

**四条硬规则**（都是真机踩出来的）：

1. **按钮 `id` 不能带冒号** —— 插件把 `button_data` 拆成 `ext:<工具名>:<卡id>:<按钮id>`，要求**恰好 3 段**；带冒号会 split 出 4 段被静默丢弃（现象：点了只弹"操作成功"）
2. **`工具名` 必须与文件名、`name[0]` 三者一致**，否则插件查表查不到
3. **键盘总行数 ≤ 5、每行 ≤ 10 个按钮（最多 50 键）** —— 2026-12-17 真机实测 QQ 已将内联键盘单行上限从 5 列放宽至 **10 列**（仍限制总行数 ≤ 5）；超限 QQ 直接拒（`code 40034029`），而且可能**静默退化成纯文本**（现象：文字发出来了、按钮没了）。⚠️ **字数提示**：单行排到 10 列时每个按钮极窄，超过 1 个字会被截断看不见，**10 列布局每键建议仅填 1 个字**（如棋盘格子、单字母/数字）；常规多字按钮仍推荐每行 1～5 列。
4. **必须 `registerInteractionCard`** —— 插件靠它决定"这个按钮事件归谁"

### 7.3 回调 `ctx` 是**整个能力包平铺**，身份在 `performer`

2026-11-24 真机 dump 的实际字段：

```
actorOpenid, api, appId, appSecret, appendSilent, appendWake, at, canAppendSilent,
card, clickedBefore, dataRoot, file, image, kernel, kick, log, markQqTurn, markdown,
markdownCard, media, owners, peer, peerSessionId, performer, prevSegment,
registerInteractionCard, registerRoute, restart, store, text, user, video, voice, wakeTo
```

**关键**：

```js
ctx.actor      // ← null！按钮回调里没有 actor
ctx.performer  // ← { openid, name, isOwner }  身份在这里
```

取点击者：

```js
const perf = ctx?.performer ?? ctx?.caps?.performer ?? {};
const openid = perf.openid || info?.event?.group_member_openid || info?.event?.user_openid;
const isOwner = perf.isOwner === true;    // 已按 owners 算好
```

`info.event` 里也有原始 openid（`group_member_openid` / `user_openid` / `group_openid`），可作兜底。

> ⚠️ 回调 ctx **没有 `caps` 键**（能力直接平铺在顶层），所以到处写 `ctx?.caps ?? ctx` 最保险。

### 7.4 让回调"用一次就失效"

插件判断"这个按钮事件归谁"靠**卡表**（`{dataRoot}/.qqbot/ext-tool-cards.json`）。把卡从表里删掉，后续点击**根本不会派发**到你的 `onInteraction` —— 这才是真正的"消灭回调"，不是靠状态判断装出来的：

```js
// 从卡表移除（自己维护一份，或用插件给的注销 API）
table.cards = table.cards.filter(c => !(c.toolName === TOOL && c.cardId === cardId));
```

再点第三次：因为查表未命中，插件 `return false`（不消费），**不会有任何反应** —— 这正是期望行为。

### 7.5 跨平台卡片原地更新（飞书 / 多平台，PR #170+）

在支持原地编辑卡片的官方 IM 平台（可通过 `env.channel.has('cardUpdate')` 判断，如飞书 Card 2.0），扩展无需反复发新消息刷屏：

- **发卡并绑定别名**：`const res = await env.sendCard(markdown, keyboard, { cardId })` → 返回 `{ ok, cardHandle, messageId }`（`env.markdownCard` 在已登记 `cardId` 时也会自动绑定别名）；
- **按句柄/别名/消息 ID 后台刷新**：`await env.updateCard(cardRef, nextMarkdown, nextKeyboard, { fallback: 'send' })`（`cardRef` 支持 `cardHandle` / `cardId` / `messageId`，仅同聊天内生效）；
- **按钮回调内零记忆原地刷新**：在 `onInteraction(ctx, info)` 内直接调 `await ctx.updateCurrentCard(nextMarkdown, nextKeyboard)`，自动按被点击卡片的消息 ID 原地更新（不支持原地编辑的平台如 QQ 会按 `fallback: 'send'` 自动降级发新卡）。

### 7.6 监听官方 IM 表情回应：`IM_REACTION`（DSH 0.4.0+ · PR #174）

在 `hooks/*.mjs` 或具备统一能力包的扩展中，可通过 `caps.onGatewayEvent('IM_REACTION', (type, data) => ...)` 订阅官方 IM 的消息表情回应事件（先用 `caps.channel.has('reactions')` 探测渠道支持）：

- 默认**纯被动透传、绝不自动唤醒 AI（零 Token 消耗）**；已自动过滤机器人自身回应、重复 `eventId` 与未通过访问控制的消息；
- `data` 载荷包含：`action`（`'added' | 'removed'`）、`emoji`（如 `'THUMBSUP'` / `'❌'`）、`platform`、`satoriId`、`scope`、`peerId`、`chatKey`、`userId`、`userName?`、`messageId`、`messageKey`、`time`，若发生在话题线程中额外带 `isThread: true`、`parentPeerId`、`parentChatKey`、`rootMessageKey`。
- 如需对特定表情主动插手，可在回调里按需调用 `caps.sendCard` / `caps.text` / `caps.appendWake`（自行做好节流与权限校验）。

### 7.7 监听官方 IM 下拉与复选框事件：`IM_SELECT` / `IM_CHECK` 与 `<form>` 表单卡片（DSH 0.4.0+ · PR-E）

在支持 `channel.has('cardForm')` 的官方 IM 平台（如飞书 Card 2.0），扩展发卡（`env.sendCard` / `ctx.setKeyboard`）除普通 `rows` 外，还支持两类增强声明：

- **表单提交（`form` / `officialForm`）**：在卡片内声明 `fields`（`checkbox` 必填非空 `label`、`select` 必填非空 `options`、`text` 可选 `placeholder`）与 `submit` 按钮；用户勾选完点击一次提交后，平台将整张表单值一次回传：普通按钮在 `platformRef.formValues`，`ext:` 扩展卡片在 `onInteraction(ctx, info)` 的 `info.event.data.resolved.form_values`；若表单无有效可渲染字段或平台不支持 `cardForm`，自动回退至 `content.rows`；
- **独立控件（`controls`）**：声明 `{ kind: 'select', name?, options: [...] (必填非空), multiple?, actionData }` 或 `{ kind: 'checkbox', name?, label: '...' (必填非空), checked?, actionData }`；用户每次变更直接触发 `IM_SELECT` 或 `IM_CHECK` 网关事件（通过 `caps.onGatewayEvent(['IM_SELECT', 'IM_CHECK'], fn)` 数组形式订阅，默认零 AI 唤醒），并仅对连续相同值做 1.5s 防抖（支持 1 秒内快速来回切换 `true → false → true`）。事件附带的 `data.stateSnapshot` 为服务端有界内存缓存（最多 500 作用域、24 小时 TTL，过期或淘汰后重新从空态累积，不可替代扩展自身持久化）：带消息标识时按 `(chatKey, messageId, userId)` 隔离累积，若平台事件同时缺少 `messageId` 与 `messageKey` 则退化为按单控件 ID（`ctrl:<controlId>`）隔离，**且均仅包含该用户已触发过的控件变更，不含卡片默认初始值**。

---

## 8. 底层通道：封装之外还能怎么走（每条都有真实例子）

> 封装 API 覆盖 90% 场景。剩下 10% —— 要读宿主服务、要开 HTTP 路由、要跨扩展通信、要 hook 主动发消息 ——
> 这一节给你**已经在生产跑着**的路子，每条都标了例子文件，直接去抄。

### 8.1 先看这张表，再决定往下翻哪节

| 你想干的事 | 走哪条 | 例子 |
|---|---|---|
| 发文本/媒体/卡片/改正文 | **`caps.*` 封装**（首选） | 契约 §2 |
| 读/建会话、拿模型列表、订阅宿主事件 | `caps.kernel`（§8.2） | `commands/子会话.mjs` |
| 给自己的 UI 卡片提供数据接口 | `caps.registerRoute`（§8.3） | `hooks/demo-store.mjs` |
| 打官方 API（消息/群管/素材…） | `caps.api`（§8.4） | `commands/按钮测试.mjs` |
| `caps.api` 覆盖不到的第三方接口 | 直接 `fetch`（§8.5） | `commands/翻译.mjs` |
| 让**别的扩展**帮你发/改/查 | `globalThis` 符号槽（§8.6） | `outbound/report-relay.mjs` |
| 读插件自己落的台账 | 落盘文件（§8.7） | `commands/引用字段.mjs` |
| **hook 里主动发一条 QQ 消息** | `caps.api`（§8.8） | `proactive-companion/lib/transport.mjs` |

### 8.2 `caps.kernel` —— 宿主的"遥控器"

`caps.kernel` 就是插件自己的 cordis Context。拿到它，能力包做不到的事就能做了：

> ⚠️ **cordis 4.x（DSH 0.3.0-rc.2 起）取「根 ctx」不能裸读 `ctx.root`**：
> 未声明 inject 时读它会**直接抛** `cannot get property "root" without inject`（属性访问守卫，**不是** `undefined`，
> 所以 `ctx.root ?? ctx` / `||` 的兜底根本不执行，整段调用直接崩）。
> 新版根 ctx 挂在 **`Symbol.for('cordis.root')`** 上（`Context.root`）。取法 = 插件 `src/shared/root-ctx.ts` 的
> `rootOf()`，示例工具里是内联的同名小函数：
>
> ```js
> function rootOf(c) {
>   if (c === null || c === undefined) return c;
>   if (typeof c !== 'object' && typeof c !== 'function') return c;
>   try { const bySym = c[Symbol.for('cordis.root')]; if (bySym) return bySym; } catch { /* ignore */ }
>   try { const legacy = c.root; if (legacy) return legacy; } catch { /* 新版 cordis 未 inject：忽略 */ }
>   return c;
> }
> const root = rootOf(env.ctx);
> ```
>
> ⚠️ **别只写 `try { ctx.root } catch {}`**：新版上会静默落到**非根 ctx**（`get()` 还能用，但 `on()` 订阅、
> `webServer.register()` 等会悄悄失效）——必须**符号优先**。
> 已套用的示例：`session_create` / `session_children` / `session_send` / `session_watch` / `sessions_list`。

> ⚠️ **四个入口，同一个对象**（1.13.43 起全部保证存在）：
> 命令侧 `env.ctx` / `ctx.caps.kernel`，钩子侧 `env.kernel` / `env.ctx` / `env.caps.kernel` —— 都是它。
>
> 历史坑（值得记）：**钩子的 `HookEnv` 类型注释一直写「`ctx` 等于 `makeExtCaps().kernel`」，
> 但 env 上根本没有 `kernel` 字段** ⇒ 照文档写 `env.kernel.get('llm')` 的钩子拿到 `undefined`，
> 于是 `if (!llm) return { skipped: 'no-llm' }` 永远命中、**功能静默永不生效**（装载正常、无 error、
> 只是从没跑过）。社区报了一个多月才定位。现在补了别名 + 回归测试（`ext-hooks.test.ts` 断言三者同一）。
> ⇒ **类型注释里写"等于 X"，就必须真的有那个字段**；否则文档就是一个会静默失效的陷阱。

```js
const ctx = env.caps.kernel;
ctx.get('sessions')                        // 读/建会话
ctx.get('tools')                           // 工具注册表
ctx.compaction.compactNow(agent, session, id)   // 调宿主的上下文压缩
ctx.on('session/event', fn)                // 订阅宿主事件
```

**真实例子**：`commands/子会话.mjs` 用 `kernel.get('llm')` 取模型列表：

```js
// 子会话.mjs:216 附近的注释（实测结论，值得照抄思路）
//   · 在 handler 里 kernel.get('llm') 能拿到（实测 6 个模型）
//   · 在按钮回调里却拿不到（llm=false → 0 个）—— 两种 ctx 的 kernel 不是同一个对象
//   ⇒ 凡是"只有 handler 侧够得着"的数据（模型、推理等级、预设），首次取到就缓存
```

**三条代价**（用之前先想清楚）：

1. **跟随宿主版本** —— `ctx` 的形状由 dsh 决定，宿主升级可能让这段代码失效。所以封装 API 是主路，`kernel` 是**逃生舱**。
2. **注册要自己收尾** —— `ctx.on()` / `ctx.tools.register()` 都返回 disposer，不 dispose 热重载会**不断累积**。
3. **全权限** —— 等于把遥控器交出去。这是你自己机器上的代码，但别把它转手给不信任的代码。

### 8.3 `caps.registerRoute` —— 给自己的 UI 卡片开数据接口

扩展想有自己的存储 + 自己的 UI 卡片，不必塞进 ext-config 那套固定 JSON：注册一条 HTTP 路由，卡片侧用 `qqbotExt.api('/你的路由')` 取。

**真实例子**：`hooks/demo-store.mjs`（完整可跑）

```js
export default async function (env) {
  const caps = env?.caps ?? env;
  if (typeof caps.registerRoute !== 'function') return;   // 老版本优雅跳过

  const extId = 'demo';
  caps.registerRoute('GET', '/store', async ({ query } = {}) => ({
    ok: true, data: readStoreAt(fileOf(query)), file: fileOf(query),
  }), extId);

  caps.registerRoute('POST', '/store', async ({ query, body } = {}) => {
    const f = fileOf(query);
    const next = Object.assign({}, readStoreAt(f), body ?? {});
    return writeStoreAt(f, next) ? { ok: true, data: next } : { ok: false, reason: '写入失败' };
  }, extId);
}
```

> 第 4 个参数 `extId` 是扩展 id —— 卡片用 `api()` 时会带上它，插件据此把请求路由到你这里。

### 8.4 `caps.api` —— 官方 API（自带 token 与缓存）

任何 `/v2/...` 路径都能打，**不用自己换 token**（插件内部有 2h 缓存）：

```js
const r = await caps.api('/v2/groups/123/messages', {
  method: 'POST',
  body: { msg_type: 2, markdown: { content: '**hi**' }, keyboard },
});
if (r.ok) { /* r.data */ } else { /* r.err.code / r.err.human */ }
```

**真实例子**：
- `commands/按钮测试.mjs` —— 发按钮卡片（`msg_type: 2` + `keyboard`）
- `commands/安全生图.mjs` —— 发图
- `botplay/schulte-poem.mjs` —— 卡片事件里发消息

### 8.5 直接 `fetch` —— 封装之外的第三方接口

`caps.api` 只打 QQ 官方域名。要调别的服务（翻译、MC 服务器状态、网盘…），直接用 `fetch`，Node 24 内置。

**真实例子**：`commands/翻译.mjs`

```js
const u = new URL('https://aidemo.youdao.com/trans');
u.searchParams.set('q', text);
const res = await fetch(u, {
  headers: { 'User-Agent': 'Mozilla/5.0 …', Referer: 'https://aidemo.youdao.com/' },
});
```

⚠️ 注意：
- 超时要自己管（`AbortSignal.timeout(ms)`），否则一个卡住的请求会拖住整条链
- 错误别把原文甩到群里（可能含内部 URL / 凭据）

### 8.6 `globalThis` 符号槽 —— 让别的扩展帮你干活

插件在 `globalThis` 上挂了几个 `Symbol.for('im-qqbot.*')` 的槽位，扩展之间靠它们互相调用：

| 槽位 | 能干什么 | 真实例子 |
|---|---|---|
| `Symbol.for('im-qqbot.outbound')` | 直接跑一次出站链（`run()` / `last()` / `active()` / `list()`） | `outbound/report-relay.mjs:91`、`outbound/sticker-semantic.mjs:441` |
| `Symbol.for('im-qqbot.reasoning')` | 思考流总线（订阅/发送模型思考） | `outbound/report-relay.mjs:98` |
| `Symbol.for('im-qqbot.memstats')` | 内存统计 | 插件内置 |

**真实例子**：`outbound/report-relay.mjs` 想补发一条消息，但它自己就在出站链里 —— 直接用出站 API 会**递归**，所以先判 `active()`：

```js
const ob = globalThis[Symbol.for('im-qqbot.outbound')];
if (ob?.active?.()) return;                 // 正在出站 → 别自己套自己
await ob?.run?.('要补发的正文', { target, sender });
```

### 8.7 落盘文件 —— 读插件自己的台账

插件把很多东西落在 `{dataRoot}/.qqbot/` 下，扩展可以直接读（**只读**，别乱写）：

| 文件 | 内容 |
|---|---|
| `msg-content.jsonl` | 消息内容台账（按天） |
| `groups.json` | 群名注册表 |
| `ext-tool-cards.json` | 卡片表（谁发的、按钮归属、过期时间） |
| `card-callbacks.json` | 卡片回调表 |
| `model-prefs.json` | 模型偏好 |
| `quote-cache.json` | 引用缓存 |

**真实例子**：`commands/引用字段.mjs`

```js
/** 台账文件路径：{dataRoot}/.qqbot/msg-content.jsonl */
```

### 8.8 ★ 钩子里怎么主动发消息（hook 最容易卡住的地方）

**问题**：`hooks/` 是"插件启动时跑一次"，它**没有当前会话**，所以：

| 途径 | hook 里能不能用 |
|---|---|
| `caps.text()` / `caps.markdown()` | ❌ 恒 `false` —— 它们要 `replyTarget`/`sender`，hook 都没有 |
| `caps.appendSilent()` / `appendWake()` | ❌ 恒 `false` —— 要"当前会话的 agent" |
| `caps.wakeTo(scope, peerId, text)` | ✅ 能，但那是**唤醒 AI 让它回复**（耗 token、会产生回合） |
| **`caps.api(path, {method:'POST', body})`** | ✅ **能，直接发** —— hook 的 caps 带 `appId`/`appSecret`，`api()` 内部自己换 token |

**真实例子**：插件市场的「主动陪伴」（`proactive-companion/lib/transport.mjs`）

```js
const path = `/v2/users/${openid}/messages`;
const body = { content: text, msg_type: 0, msg_seq: lastSequence };
const result = await env.caps.api.call(env.caps, path, { method: 'POST', body });
if (result?.ok === true) return true;
```

它做了三级兜底，值得照抄：
1. **`caps.api`** ← 首选
2. 返回 `NO_CREDENTIALS` → 用 `env.caps.appId/appSecret` 自己换 token 直接打
3. 再不行 → 用外部注入的 `env.text` adapter

**群聊同理**：

```js
await env.caps.api(`/v2/groups/${groupOpenid}/messages`, {
  method: 'POST',
  body: { content: '播报：…', msg_type: 0, msg_seq: Date.now() % 100000 },
});
```

**三个必须注意的点**：

1. **`msg_seq` 必填** —— 主动消息没有 `msg_id` 可回，QQ 用 `msg_seq` 去重；同一个 seq 重复推送会被丢弃
2. **别把 `caps.text` 当 adapter** —— 它只发 `replyTarget`，hook 里恒 false（`proactive-companion` 的注释专门写了这条）
3. **目标 openid 从哪来** —— hook 没有会话列表，得自己想办法：
   - `env.caps.kernel.get('sessions')` 拿会话管理器
   - 或读 `{dataRoot}/.qqbot/groups.json`（群名 → openid 注册表）
   - 或让用户在命令里配置一次、存进 `env.store`

---

## 9. 我能写哪一套？怎么选

```
有人敲命令才做事            → commands/
LLM 该主动调用才做事        → tools/
要等人点卡片按钮            → botplay/
启动就得跑一次（恢复任务/起定时器/预取） → hooks/
要影响"每条消息进不进、长什么样、叫不叫醒她" → inbound/
要影响"每条消息发出去长什么样、要不要补发、发成了没有" → outbound/
```

写之前建议先读 `examples/` 下对应目录的示例（插件首次启动会**自动铺一份**到你的扩展目录；
`examples/ext-inbound/` 里只有 `no-wake-on-child-quote.mjs`、`wake-permission.mjs`（默认关着）
和 `switch-watch.mjs`（配合 Bot ready 自动铺设的「不唤醒AI / 联网搜索」私聊菜单开关，未拨开关时零干预）
会自动铺，`class-advisor.mjs` 那种**会真删消息/真封人**的示例要自己拷）。

> ⚠️ **自动铺设只补不存在的文件**：你目录里已有同名文件时**不会覆盖**。所以**升级拿不到示例的新版** ——
> 想用新版请先备份自己改过的那份，再手动从 `examples/` 拷过去。全新文件名的示例升级会自动铺进来。
> 特别提醒：若你此前按旧文档安装过旧版 `switch-watch.mjs`（不含 `no_wake` / `silentOnly`），升级后 Bot `ready` 会检测到已装载处理器不支持静默开关并**跳过自动铺设两个默认私聊菜单开关**；请先备份并覆盖更新为新版 `examples/ext-inbound/switch-watch.mjs`。注意：`/tools-reload` 仅热重载入站处理器，不会重新触发已跳过的菜单铺设；要自动补铺菜单，更新后请重启机器人并等待连接成功（重新触发 `ready`）。

---

## 10. 变更记录（契约相关）

- **2026-12-25（QQ 官方戳一戳 `message_type=104` / `nudge` 全链路接入）**：① 入站扩展（`onInbound` / `onDecide`）新增只读 `ctx.nudge`（与 `ctx.caps.inbound.message.nudge`，结构 `{ scope, from, to, action, content, targetsBot, isSelfPoke }`），且群全量模式下戳机器人（`targetsBot === true`）统一判定 `ctx.platform.mentioned === true`；② 新增网关事件 `QQ_NUDGE`（通过 `caps.onGatewayEvent('QQ_NUDGE', fn)` 订阅，在 `messageFilter` 去重与 `accessPolicy` 鉴权后派发）；③ 单聊戳一戳自动从 `nudge.from.username` 回填发送者真名，AI 上下文标签显式标为 `[昵称 #短号 · 戳一戳]: "..."` 并保持防提示词注入转义。
- **2026-12-25（PR-E · 官方 IM `im/select`、`im/check`、飞书 `<form>` 多选提问卡与流式续写底层能力）**：① `buildOfficialButtonCardElement` 新增 `officialForm` / `form`（`<form>` 复选框/下拉/输入框 + `<button type="submit">`）与独立 `controls`（`qqbot:sel:` / `qqbot:chk:`），无有效表单字段或非表单平台优雅回退 `content.rows`；② 新增 `IM_SELECT` / `IM_CHECK` 网关事件（零 AI 唤醒，附带最多 500 作用域 / 24h TTL 的 `stateSnapshot`——有消息标识时按 `(chatKey, messageId, userId)` 累积、缺省退化为单控件隔离——与连续同值 1.5s 防抖）；③ 多选提问卡（支持全部 26 项）在飞书优先渲染 `<form>` 一次勾选提交并原地定格，`async` 后台回执完整保留勾选项与补充文本；④ 新增 `StreamResumeStore` 并接入 `OfficialImSender.openStream`（底层 API 已就绪，普通认领机器人 AI 回复当前 `streaming: false`，待后续开启官方 IM 流式时接入）。
- **2026-12-25（PR #174 · Thread-as-Chat 话题隔离与 `im/reaction` 表情回应）**：① `ctx.channel` / `env.channel` 新增能力位 `channel.has('reactions')` 与 `channel.has('threads')`；② 新增 `IM_REACTION` 网关事件（通过 `caps.onGatewayEvent('IM_REACTION', fn)` 订阅，默认纯被动零 AI 唤醒，携带 `action`/`emoji`/`userId`/`messageId` 及话题父群坐标）；③ 话题线程会话自动继承父群访问控制、群守则、贴纸禁群与群冷却，并在 `[当前会话]` 注入话题父群标注；`OfficialImSender` 新增 `openThreadChat(parentTarget, rootMessageId)` 封装 `ctx.im.threadChat()`。
- **2026-12-24（PR #170 / #171 / #172 / #173 · 卡片原地更新、工具按需授权持久化、2.1.0 DSH 0.4.0+ 契约与投递日志）**：① 新增 `env.sendCard` / `env.updateCard` / 回调专用 `ctx.updateCurrentCard`（见 §7.5），在支持 `channel.has('cardUpdate')` 的平台原地翻页与终态定格，不支持的平台安全降级重发；② `gain_qq_tools` 领取/撤销状态跨重启持久化至 `~/.dsh/qqbot-settings/<profile>/ext-grants.json`（含多活作用域同步、`[已启用]`/`[待生效]` 列表与参数概要）；③ `2.1.0` 起最低宿主版本为 DSH `0.4.0-alpha.1`（示例工具 `session_create`/`sessions_list`/`会话列表` 适配 `WorkspaceEntity` v3 `environments.mainDirectory` 与 `w.accounts()`），并接入两阶段持久化投递日志 `delivery-journal`（2 分钟防诈尸 TTL）。
- **2026-12-23（PR #164 · 官方 IM 交互按钮卡片与运行时渠道能力接口 `ctx.channel` / `env.channel`）**：① 所有扩展点（出站 `ctx.channel`、入站 `ctx.channel`、命令/工具/钩子统一能力包 `env.channel` / `caps.channel`）新增只读渠道信息与实时能力探测对象：支持按平台分支（`channel.platform` 如 `'qq'`/`'lark'`/`'telegram'`/`'discord'`、`channel.transport`、 `channel.isOfficialIm`）与按能力分支（`channel.has('buttonCallback' | 'buttonInputFill' | 'buttonConfirm' | 'buttonToast' | 'cardUpdate' | 'cardForm' | 'inlineKeyboard' | 'memberList' | ...)`、`channel.capabilities.buttonMode`、`channel.limits`）；官方 IM 通道在运行时直接读取已挂载 `im-core` 适配器的 `modes.elements` 与 `limits`，无需手工维护平台表，且**不覆盖**入站扩展既有的 `ctx.platform`；② 现有出站扩展通过 `ctx.setKeyboard(keyboard)` 挂载的 QQ 按钮对象在飞书等官方 IM 上自动翻译为原生卡片按钮（`action.type=0` 外链、`type=1/2` 服务端回调并自动合成入站消息唤醒 AI + 同步返回原生 Toast），并新增可选跨平台字段 `confirm: true | { title, text }`（飞书 Card 2.0 原生二次确认弹窗）与 `toast: string`（自定义点击轻提示，QQ 通道自动忽略零副作用）。
- **2026-12-19（v1.15.9 · PR #157 · 出站扩展 v2 底座）**：① 新增一等公民出站装饰槽位 `ctx.setKeyboard(kb)` / `ctx.setSuggestPrompt(items)` 与只读 `ctx.decorations`（多扩展和平共存不需 `annihilate` 抢发，宿主 `sendDecorated` 在最终正文块合发并带被动优先降级与不确定网络错不重发）；② 支持可选 `export const order`（别名 `priority`，默认 `0`）稳定排序与 `export function dispose()` 先停派发、先清理后导入的生命周期（`.cjs` 与 CommonJS `.js` 同步清 `require.cache`，CJS 裸函数保留文件名，带 `dispose()` 或思考回调的退役扩展自动推进代次）；③ 补齐 `ctx.signal` / `ctx.deadlineMs`（8s 硬超时中止迟到改写与补发、不误杀已脱钩 `ctx.background()`、不计熔断）、`ctx.getConfig(defaults?)`（与 `ext-panel` 文件名同口径）、`ctx.sessionModel` 只读快照、`ctx.target.peerId` ↔ `targetId` 互通、以及 `ctx.silenced` 静默守卫（`webTurnSilent` / `gateSilenced` 仍放行 `turnEnd` 清理暂存但不耗被动配额）；④ `ext-panel`（按 `schema.secret: true` + 敏感键名）与 `ext-config`（按敏感键名）递归脱敏回显 `********`，写回自动核验保留原值并在配置缺失/损坏时 fail-closed 返回 409。
- **2026-12-18（合成消息即时插话能力 + 可选主人身份）**：新增 `env.appendInterject(text, opts?)`、`env.caps.interjectTo(scope, peerId, text, opts?)`、出站扩展 `ctx.appendInterject(text, opts?)` 以及 `injectSynthetic(..., { interject: true, asOwner?, ownerOpenid? })`。采用 `agent.steer` → 忙时 `agent.inject` → 闲时 `agent.followup` 阶梯路由，使合成消息能在当前回合下一步立即生效；默认 fail-closed 不赋予主人身份，显式传 `{ asOwner: true, ownerOpenid? }` 且命中本实例主人白名单时可绑定当前回合 `turnSenderId`（`env.user.isOwner === true`，不改 `panelTurnAuthorized`）。
- **2026-12-18（连接自动铺设私聊默认菜单开关 + `ctx.silentOnly` + `switch-watch.mjs` 入白名单）**：① 新增入站动作 `ctx.silentOnly({ reason })`（`ctx.caps.inbound.silentOnly`）：照常 `next()` 走完多图/文件/语音/引用与会话建档，最后静默写入上下文（空闲已有会话走 `session.append`，忙/未建档会话走 `agent.inject`），绝不唤醒 AI；② Bot `ready` 时自动一次性为未满且未配置过本插件开关的机器人铺设两个私聊底部菜单开关（`不唤醒AI`=`no_wake`、`联网搜索`=`web_search`），含本地一次生效标记与跨设备线上 ID 去重；③ `examples/ext-inbound/switch-watch.mjs` 升级同时支持「不唤醒AI」与「联网搜索」并加入自动铺设白名单（开箱即用，未拨开关零干预）。
- **2026-12-18（插话 / 排队扩展接口）**：新增 `caps.setBusySendMode(mode, opts?)` / `caps.getBusySendMode(opts?)` —— 扩展可按会话、按任务切换 AI 忙碌时的新消息策略（`queue` 专注 / `interject` 边聊边干 / `null` 恢复设置页），支持 `ttlMs` 与 `untilTurnEnd` 自动失效；严格绑定签发实例，覆盖仅存内存。
- **2026-12-18**：**私聊底部菜单「开关」扩展案例 + DSH Web 直发主人判定 + 多实例热重载修复** —— ① §3 新增「私聊底部菜单 `type: 'switch'` 开关监听 + 前缀注入」双件套实测案例（含实测机制：开关不发独立事件而是附带在后续消息的驼峰 `messageScene.ext` 中，以及早挂点 `ctx.rewrite` 必须跳过斜杠命令）；② §2 澄清 `caps.onGatewayEvent` 仅收 `rawEvent` 生命周期事件（消息事件走 `inbound/*.mjs`），并注明 DSH 宿主 WebUI 直发（`user-rpc`）回合已放行 `env.user.isOwner === true`；③ 修复多实例下 `/tools-reload` 与设置页 `ext-toggle` 漏传 `dataRoot` 导致入站/出站扩展不热重载的 Bug。
- **2026-12-17**：**内联键盘列数上限更新（5×5 → 5×10）** —— 真机实测 QQ 已将内联键盘每行上限放宽至 **10 列**（总行数仍为 ≤ 5 行，合计最多 50 键）；同步放宽插件 `botplay` / 卡片编辑器 / 提问卡片与 `40034029` 提示至 5×10，并标注 **10 列时按钮宽度极窄会截断文字，每键建议仅填 1 个字**。
- **2026-12-15（PR #147）**：**cordis 4.x 取根 ctx 写法** —— 裸读 `ctx.root` 会抛 `cannot get property "root" without inject`（属性访问守卫，不是 undefined）；根 ctx 在 `Symbol.for('cordis.root')`。§8.2 补 `rootOf()` 约定与示例（`session_create` / `session_children` / `session_send` / `session_watch` / `sessions_list` 统一改用）。
- **2026-12-06（v1.13.49 · PR #127）**：**群会话身份与主人权限收口 + 能力包边界加固** —— ① `env.owners` / `env.qq.owners` 与 `env.user.isOwner` 统一改读真源 `config.groupAdmin.owners`（修复此前读不存在的 `config.owners` 导致恒空/恒 `false`）；② `env.user.openid` / `env.user.isOwner` / `env.actorOpenid` 统一绑定当前回合归属者 `turnSenderId`（真人新开回合绑定发起人，回合中主人亲自插话可中途授意；绝不再沿用建会话者 `senderId`，合成/定时/后台唤醒与回合外调用一律 fail-closed，且文档明确统一能力包应读 `env.user.isOwner` 而非顶层 `env.isOwner` / `env.config.owners`）；③ `env.restart()` 拒绝分支补齐 `noteDeliver('restart', false, err)` 留痕，回合外调用按 fail-closed 拒绝（卡片按钮回调按点击者现场判定）；④ `env.appendWake()` 限定在当前 bot 实例边界内查表并防 `/new` 后陈旧句柄污染新会话。
- **2026-12-02**：新增示例钩子 `examples/ext-hooks/data-root-guard.mjs`（用 `tools/pre-execute` 拦住"写数据根"的工具调用，读放行），配合 `wake-permission` 新增的 **`+protect` 档位后缀**（`workspace-write+protect` 等）。**三个会静默失败的坑**，写拦截类钩子必看：① `tools/pre-execute` 是 **waterfall**，必须 `return {kind:'deny',reason}`，写 `return;` 等于"不表态"→ 放行；② 入参字段是 **`exec.arguments`**，写成 `exec.args` 恒 `undefined` → 永远拿不到路径 → 永远不拦；③ 相对路径的解析基准是**实际工作目录**，只能用 **`ctx.get('workingDirectory').get(session)`** 读 —— 老的 `sessionProjections.stateOf(session, key)` 已 `@deprecated` 并移除，调它拿不到值还会静默回落 `session.header.cwd`（`cd` 之后就错，fail-open）；**拿不到实际目录时应拒绝相对路径，不许回落**。另注：沙箱只管写、**读完全不受限**，且没有"工作区内排除子目录"的机制，所以数据根建在工作区里时只能靠这类钩子兜；判定前两侧都应还原成**真实路径**（防工作区内预先存在的符号链接/junction 指向数据根），大小写只在大小写不敏感的平台归一；Windows 上**无盘符的根相对路径**（`\work\x`、`/work/x`）应一律拒绝 —— `path.isAbsolute()` 按**进程盘符**解析，而宿主写工具可能按**会话盘符**解析，两者不同就会漏，不知道谁补盘符就不要猜。
- **2026-12-01**：**钩子 `env.kernel` 补齐**（社区 PR #105）—— `HookEnv` 的类型注释一直写着「`ctx` 等于 `caps.kernel`」，但 env 上从来没有 `kernel` 字段，于是照文档写 `env.kernel.get('llm')` 的钩子恒为 `undefined`、功能静默永不生效（装载正常、无 error、只是从没跑过）。现在补上别名 + 回归测试，并在 §8.2 澄清**四个入口（`env.ctx` / `env.kernel` / `env.caps.kernel` / `ctx.caps.kernel`）是同一个对象**。教训：**类型注释里写"等于 X"，就必须真的有那个字段**。
- **2026-11-24**：新增 §8 **底层通道**（封装之外还能怎么走）—— 每条都标了**生产环境正在跑的真实例子**：`caps.kernel`（子会话.mjs）、`caps.registerRoute`（demo-store.mjs）、`caps.api`（按钮测试.mjs）、直接 fetch（翻译.mjs）、globalThis 符号槽（report-relay.mjs）、落盘台账（引用字段.mjs）、**hook 主动发消息用 caps.api 而不是 caps.text**（proactive-companion）。
- **2026-11-24**：新增 §6 **出站扩展**（第六套）—— 九个能力（appendWake/appendSilent/api/emit/markdown/image/media/identity/store）全部补齐并写进契约；含 store 的按扩展分文件/原子写/坏文件保护、三条路径（send / turnEnd / onSent）、onSent 回执语义。
- **2026-11-24**：新增 §7 **按钮交互 onInteraction** —— 真机实测补登：扩展命令与工具走同一条回调路径；回调 ctx 是**能力包平铺**（无 caps 键）；点击者身份在 **ctx.performer**（不是 ctx.actor，后者是 null）；按钮 data 必须 `ext:<工具名>:<卡id>:<按钮id>` 恰好 3 段且按钮 id 不能带冒号；键盘 5 行×5 列硬上限；必须 registerInteractionCard 才会派发；删卡表 = 消灭回调。
- **2026-11-16**：补登**工具的条件可见性** `enabled(env)`（此前只在源码里，契约没写）。含 `env.provider` 的两个真相源、返回 `false`/抛错的语义（fail-closed）、以及"注册按会话走所以是热开关"。
- **v1.9.2**：入站扩展（第五套）**能力面对齐** —— 直接复用统一能力包（此前只有一套私有小 ctx，
  `store` / `api()` / `markdown` / `appendSilent` 等一项都没有）；**入站操控那一组也进了包**（`caps.inbound`）。
- **v1.9.0**：新增第五套扩展点 `inbound/`（早/晚双挂点 + 四个动作 + 四条保命件）。
- **v1.8.9**：新增第四套扩展点 `hooks/`（启动钩子）。
- **v1.7.0**：三套（命令/工具/卡片）能力面统一为「统一能力包」。
