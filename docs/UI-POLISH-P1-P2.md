# dsh-qqbot 界面整容 P1 / P2 实施文档

> **给接手的 AI / 开发者**：这份文档写给没参与过前面讨论的人。按顺序读完 §0–§3 再动手，每一项的「代码怎么改」都写到了函数级别。
>
> - 基线：`main@98a6b7b`（1.14.0，P0 已合并：#140 / 704c1b2）
> - 主要改动文件：`client/qqbot-settings.js`（手写 bundle，约 9760 行）；P2-3 还会动 `settings-host.js`
> - 上一份方案：工作区里的 `qqbot-ui-plan.md`（v2）。本文是它 §5 里 P1/P2 的展开，以本文为准
> - 作者调研日期：2026-12-14

---

## 0. 必读约束（违反任何一条都可能让整个面板消失）

| # | 约束 | 原因 |
|---|---|---|
| 1 | `client/qqbot-settings.js` **不是 TypeScript，不经过 tsc**。每改一次都要跑 `node --check client/qqbot-settings.js`；改 `settings-host.js` 同理 | 语法错误会让整个客户端脚本不执行，表现为设置页、悬浮球全部消失 |
| 2 | **不要相信本文给的行号**，用函数名或注释锚点定位。行号只是 `main@98a6b7b` 上的参考 | 每合一个 PR 行号都会漂移 |
| 3 | 新分支从 main 拉，例如 `feat/ui-p1-ticker`；**一项一个 commit**，前缀 `style(ui):` / `fix(ui):` / `feat(ui):` / `perf(ui):` / `refactor(ui):`；**不要直接推 main** | 方便单项回退 |
| 4 | **v1 回退开关必须继续可用**：`localStorage['qqs-ui-v2']==='0'` 时，界面要和 1.13.57 一致（允许的例外见各项说明） | 线上出问题时不发版就能回退 |
| 5 | **不要改会话页签的排序和 order**（`slots.inject('conversation.view', …)` 那段） | 主人已经定了：手机端宿主页签截断属于第三方客户端问题，暂不适配；调小 order 会挤掉宿主的「轨迹」页签 |
| 6 | 品牌色 `#6b5ae6`（hover `#5b4bd6`，active `#4f40c4`），暗色主色 `#8b7df5`，不要再引入新的紫色 | P0 已统一 |
| 7 | 所有 `qun/*` 及按账号区分的请求都必须带当前账号 `ns`（`nsQ()` / `nsBody()`） | 多账号下不带 ns 会读写到别的账号：踢错人、清错凭据 |
| 8 | **聊天列表的贴底 / 滚动逻辑**（`renderChatList` 里的几段长注释）只能加，不能删或改写 | 那段已经修过 4 轮，每一行都对应一次真机回归 |
| 9 | 部署点是 `~/dshqqbot-build`（profile 里的软链指向它）；`/storage/emulated/0/大肥鱼/dsh-qqbot` 只是浏览用的副本 | 改完要在部署点重启才能在真机上看到 |

### 0.1 验证方法

1. **语法**：`node --check client/qqbot-settings.js`
2. **设置页冒烟（jsdom + React 18）**：脚本在 `docs/ui-polish/smoke.cjs`。用法：
   ```bash
   mkdir -p /tmp/rt && cd /tmp/rt && npm init -y >/dev/null && npm i react@18 react-dom@18 jsdom@24
   cp <repo>/docs/ui-polish/smoke.cjs . && node smoke.cjs <repo>/client/qqbot-settings.js      # v2
   node smoke.cjs <repo>/client/qqbot-settings.js v1                                           # v1 回退
   ```
   目前覆盖 25 项（v2 20 项、v1 5 项），**只覆盖设置页，不覆盖 dock**。P1-0 会补上 dock 的冒烟（见 §2）。
3. **真机**：每个 PR 合并前过一遍 §7 的真机检查清单（亮色 / 暗色 × 手机 / 桌面）。

---

## 1. 现状速览（接手前需要知道的结构）

### 1.1 bundle 结构

```
window.__ModuleLoader__.load({ id:'@zaofan/dsh-qqbot', factory(require){ ... } })
│
├─ 公共：QQS_V2 开关(L30) · V2(a,b) · T 主题对象(L36) · btnStyle/SButton/StatusBar/DataTable(L85)/TabBar/TargetPicker(L114)
├─ 设置页 React 树：SettingsPage(L1195) · GalleryPage(L1802) · TimersPage(L2589) · QqbotHome(L2680) · 账号绑定弹窗(L3188~3211)
├─ CSS 常量：QQS_THEME_CSS(L3232) · QQS_V2_CSS(L3262) + ensureV2Css(L3496) · AP_FLOAT_CSS(L3509) · DOCK_CSS(L3678) · DOCK_CSS2(L3680)
├─ 审批浮层：startApprovalFloat(L3515)，10s 轮询
├─ 悬浮球 dock：startQqDock(sessionsSvc)(L3683) —— 一个约 4600 行的闭包
│    state 对象 · api()/apiPost()(L3953) · layoutPanel(L3792) · refreshBadge
│    paintHead(L5617) · paintBody(L5750)：拼字符串 → .dk-b.innerHTML 整块替换
│    renderRosterList(L4901) · renderQunMemberList(L6603) · bindBodyEvents(L6765)
│    loadChat(L7438) · chatRowHTML(L7537) · renderChatList(L7594) · loadChatNewer(L7705) · renderMemberList(L8118)
├─ 扩展面板：ExtPanel(L8322) · ExtSettings · 市场卡片 CSS(ensureMarketCss)
└─ apply(ctx)：注入 CSS、slots.inject('settings.section' / 'conversation.view')、取 sessions / pluginNavigation 服务
```

- dock 是**原生 DOM + 字符串模板**，不是 React。`paintBody()` 全文件有 **95 处调用**，每次都把页签栏和正文整块换成新 HTML，然后由 `bindBodyEvents()` 等函数重新绑定事件。
- dock 的页签：`roster 群组管理 / chat 聊天 / join 入群审批 / mute 锤子 / out 出站 / session 单会话 / send / broadcast / card / bp / ext:<id>`，分支在 `paintBody` 的 `if (state.tab === 'xxx')` 链里（约 L5841–6250）。

### 1.2 P0 已完成、P1/P2 可以直接复用的东西

| 已有 | 位置 | P1/P2 怎么用 |
|---|---|---|
| v2 token：品牌色、语义色、`--qqs-fs-*`、`--qqs-hit`、焦点环 | `QQS_V2_CSS` 第 ① 段 | P1-1 的字号 codemod 直接引用 |
| `QQS_V2` / `V2(a,b)` | L30–32 | 只在 JS 里需要二选一时使用 |
| dock 窄屏底部抽屉（85dvh + safe-area），resize / 转屏重排 | `QQS_V2_CSS` 的 dock 段；`startQqDock` 里的 resize 监听 | **P1-5 只剩软键盘避让和拖拽条** |
| 群组管理无限重绘修复：数据没变不重绘；同页签重绘保留 `.dk-b.scrollTop`（`_keepTop`，约 L6377） | `paintBody` 尾部、`loadTgGroupsFromHost` | P2-2 局部更新的雏形 |
| `pointer:coarse` 下 ≥44px、字号上调一档 | `QQS_V2_CSS` | P1-6 / P2-5 的触控尺寸沿用 |

### 1.3 数字（main@98a6b7b 实测）

- JS 内联 `fontSize`：12×58、11×35、13×32、11.5×19、12.5×13、10×8、14×5、10.5×4、20×2、16×2、15.5/19/24/34 各 1
- 字符串里的 `font-size:Npx`：12px×111、11px×53、13px×45、14px×6、15px×4、16px×3、24px×3
- `paintBody()` 调用 95 处；`innerHTML` 赋值 43 处
- 定时器 7 个（见 P1-3 表格）
- bundle 655KB，启动时全部加载

---

## 2. 总体目标与验收指标

| 目标 | 指标 | 对应项 |
|---|---|---|
| 字看得清、有层级 | 正文 ≥13px（触控 ≥14px），全局只剩 5 档字号 | P1-1 |
| 出错时知道发生了什么 | 断网、401/403、5xx、空数据 四种状态显示不同文案和操作按钮 | P1-2 |
| 省电、省请求 | 打开 dock 停留 1 分钟，`/api/qqbot-settings/*` 请求数比 1.14.0 **减少 ≥40%**；dock 关闭时只有红点和审批两个轮询 | P1-2 / P1-3 |
| 长会话不卡 | 聊天上翻到 2000 条，滚动不掉帧；DOM 里最多 500 行 | P1-4 |
| 手机能顺手用 | 键盘弹出时输入框始终可见；所有弹窗、表格、选择器在 360px 宽下不出现横向滚动 | P1-5 / P1-6 |
| 大群不卡 | 1000 名成员时，成员页 DOM 行数 ≤40 | P2-1 |
| 状态不丢 | 后台刷新数据时，滚动位置、输入框焦点和已输入的文字都不丢 | P2-2 |
| 启动更快 | 冷启动解析的 JS ≤250KB（其余按需加载） | P2-3 |

```mermaid
flowchart LR
  P10["P1-0 dock 冒烟与网络计数"] --> P12["P1-2 api 合并与错误态"]
  P10 --> P13["P1-3 统一定时器"]
  P11["P1-1 字号 token 化"] --> P16["P1-6 窄屏布局"]
  P12 --> P22["P2-2 dock 局部更新"]
  P13 --> P22
  P14["P1-4 聊天长列表"] --> P22
  P15["P1-5 键盘避让"] --> P16
  P22 --> P21["P2-1 成员窗口化"]
  P22 --> P26["P2-6 平板双栏"]
  P11 --> P24["P2-4 inline style 迁移"]
  P23["P2-3 拆 bundle"]
  P25["P2-5 触控长按"]
```

---

## 3. P1：JS 层改动，中等风险（约 5.5 天）

### P1-0 准备：dock 冒烟测试 + 网络计数（0.5 天，**先做**）

**目标**：后面每一项都要改 dock，没有自动测试只能靠真机。先补一个最小的 dock 测试和请求计数，后面的 PR 才能量化「请求减少了多少」。

**代码怎么改**
1. `startQqDock` 末尾加一个**只在调试时生效**的测试钩子：
   ```js
   try {
     if (localStorage.getItem('qqs-debug') === '1') {
       window.__qqsDockTest = {
         open: function () { /* 调用现有的展开函数，等同于点球 */ },
         close: function () { /* 收起 */ },
         tab: function (t) { state.tab = t; paintBody() },
         state: function () { return state },
       }
     }
   } catch (e) {}
   ```
   展开/收起函数的名字以代码为准（搜 `open = true`）。
2. 网络计数：同样只在 `qqs-debug=1` 时给 `window.fetch` 包一层，按路径统计次数，挂到 `window.__qqsNet`，提供 `reset()` 和 `dump()`。
3. 在 `docs/ui-polish/` 新增 `dock-smoke.cjs`：沿用 `smoke.cjs` 的 jsdom 和 mock fetch，调用 `apply(ctx)`，其中 `sessions` 服务给一个假的 `list.getSnapshot()`。然后依次打开 dock、切换每个页签，断言：不抛异常；`.dk-b` 不为空；同一页签内 `paintBody` 调用后 `.dk-b.scrollTop` 不归零；用假定时器跑 60 秒后输出 `__qqsNet.dump()`。

**验收**：`node dock-smoke.cjs bundle.js` 能输出每个页签 PASS，以及 60 秒内的请求计数表。**把这张表贴进 PR 描述，作为后面各项对比的基准。**

---

### P1-1 字号 / 间距 token 化（1 天）

**目标**：11 档、近 400 处字面量字号收敛到 5 档 token；鼠标端略放大最小字号，触控端再上调一档；v1 回退不受影响。

**原理（关键技巧）**：把字面量 `N` 换成 `var(--qqs-fs-<档位>, Npx)`。
- `--qqs-fs-*` **只定义在 `QQS_V2_CSS` 里**（动手前用 `grep -n "qqs-fs-" client/qqbot-settings.js` 确认 `QQS_THEME_CSS` 里没有定义；如果有，先挪到 V2 段）。
- v2 开启时：变量有定义，统一走新档位。
- v1 回退时：V2 CSS 不注入，变量未定义，`var()` 落回第二个参数，也就是**原来的字面量**，像素级不变。

所以这项不需要 `V2()` 判断，也不会破坏 v1。

**档位映射**

| 原字面量 | 档位 | 鼠标端 | 触控端（pointer:coarse） | 用途 |
|---|---|---|---|---|
| 10 / 10.5 / 11 / 11.5 | `--qqs-fs-xs` | 12px | 13px | 角标、徽章、辅助说明 |
| 12 / 12.5 | `--qqs-fs-sm` | 12.5px | 13px | 次要文字、表格 |
| 13 | `--qqs-fs-md` | 13px | 14px | 正文、按钮、输入框 |
| 14 / 15 / 15.5 | `--qqs-fs-lg` | 15px | 16px | 区块标题 |
| 16 / 19 / 20 | `--qqs-fs-xl` | 18px | 19px | 页面标题 |
| 24 / 34 | 不动 | — | — | 只用在 emoji 图标 |

**代码怎么改**
1. 在 `QQS_V2_CSS` 第 ① 段按上表定义 5 个变量的鼠标端和触控端取值（触控端写在已有的 `@media (pointer:coarse)` 里）。注意：P0 现在的 `T.fs/fsSm/fsTitle` 已经引用了 `--qqs-fs-md/sm/lg`，改值时要一起核对。
2. 写 codemod 脚本 `scripts/ui-codemod-fontsize.mjs`（只在开发时使用，不进运行时）：
   - JS：`/fontSize:\s*(\d+(?:\.\d+)?)(?=\s*[,}])/g` → `fontSize: 'var(--qqs-fs-xx,Npx)'`
   - 字符串模板和 `style="..."`：`/font-size:\s*(\d+(?:\.\d+)?)px/g` → `font-size:var(--qqs-fs-xx,Npx)`
   - **跳过** `DOCK_CSS`、`DOCK_CSS2`、`AP_FLOAT_CSS`、`QQS_THEME_CSS` 这几个 v1 常量的定义行：v1 常量要原样保留，这些地方的 v2 字号在 `QQS_V2_CSS` 里覆盖。
   - **跳过** 24 和 34。
   - 脚本要输出替换统计，并支持 `--reverse` 反向执行。
3. `btnStyle()`：`fontSize` 改成 `size==='sm' ? 'var(--qqs-fs-sm,12px)' : 'var(--qqs-fs-md,13px)'`；`padding` 用 `V2(sm ? '4px 12px' : '6px 16px', 原值)`；v2 下加 `minHeight: 'var(--qqs-hit,30px)'`。
4. 间距只处理两处高频的：`pageBg.padding`，和 `card` 的内边距（找 `padding: '8px 10px'` 这类写法）。全量间距 token 化放到 P2-4。

**风险**：固定宽度的元素（如 `inputStyle.width:110`、`minWidth:140`）在字号变大后可能溢出。codemod 后在 360px 宽度下逐页检查，溢出的改成 `minWidth` 加 `flex:1`。

**验收**：`grep -cE "fontSize: ?[0-9]" client/qqbot-settings.js` 只剩 emoji 那 2 处；v1 冒烟 5 项通过；真机上没有 <12px 的文字。

---

### P1-2 请求合并 + 缓存 + 结构化错误 + 统一错误/空态组件（1 天）

**目标**：同一个接口同时被调用多次时只发一次请求；只读数据短期缓存；UI 能区分断网、登录失效、服务出错和「确实没有数据」。

**原理**：现在 dock 的 `api()` / `apiPost()`（约 L3953）出错时一律返回 `null`，调用方几乎都写 `if (!d) return`，所以出错和空数据显示的是同一个「暂无」。直接改返回值会牵连几百处调用，所以**分两层**：
- 底层新增 `apiR()`，返回结构化结果 `{ ok, data, err, status }`，并负责请求合并和缓存。
- 旧的 `api()` 改成 `apiR().then(r => r.ok ? r.data : null)`，**语义完全不变**，但自动获得请求合并和缓存。
- 需要显示错误态的页签再逐个改用 `apiR()`。

**代码怎么改**（都在 `startQqDock` 闭包内，替换 `api` / `apiPost`）

```js
var _inflight = new Map(), _cache = new Map(), _lastErr = {}, _epoch = {}
// 只缓存只读 GET。动手前先 grep "api('" 列出全部路径，逐个判断能否缓存
var API_TTL = {
  'accounts': 30e3,
  'group/target-groups': 30e3,
  'visibility': 60e3,
  'qun/members': 15e3,
  // 绝对不能缓存（每次调用都有副作用或必须实时）：
  //   group/broadcast/list（不带 noadvance=1 时会推进任务、真的发消息）
  //   qun/status 和二维码 / 登录轮询
  //   group/join-summary（红点，由 P1-3 定时器控制频率）
}
function apiEpoch(root) { return _epoch[root] || 0 }
function apiR(path, q, opt) {
  var url = 'api/qqbot-settings/' + path + (q ? '?' + q : '')
  var ttl = opt && opt.ttl != null ? opt.ttl : (API_TTL[path] || 0)
  if (/(^|&)noadvance=1/.test(q || '') === false && path === 'group/broadcast/list') ttl = 0
  var hit = _cache.get(url)
  if (ttl && hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.r)
  if (_inflight.has(url)) return _inflight.get(url)
  var root = path.split('/')[0]
  var myEpoch = apiEpoch(root)          // ★ 发出时的代际
  var p = fetch(url).then(function (res) {
    return res.json().catch(function () { return null }).then(function (j) {
      if (res.ok) return { ok: true, data: j, status: res.status }
      return { ok: false, err: (res.status === 401 || res.status === 403) ? 'auth' : 'server', status: res.status, data: j }
    })
  }).catch(function () { return { ok: false, err: 'network', status: 0 } })
    .then(function (r) {
      _inflight.delete(url)
      // ★ 代际变了说明期间发生过写操作 ⇒ 这是**写入前**的数据，不能回填缓存，
      //   否则踢人/改配置之后刷新会读到旧成员表（最长 15 秒）。
      if (r.ok && ttl && apiEpoch(root) === myEpoch) _cache.set(url, { at: Date.now(), r: r })
      if (!r.ok) _lastErr[path] = r; else delete _lastErr[path]
      return r
    })
  _inflight.set(url, p)
  return p
}
function api(path, q, opt) { return apiR(path, q, opt).then(function (r) { return r.ok ? r.data : null }) }
function apiInvalidate(prefix) {
  _cache.forEach(function (_, k) { if (k.indexOf('api/qqbot-settings/' + prefix) === 0) _cache.delete(k) })
  _epoch[prefix] = apiEpoch(prefix) + 1   // ★ 让所有**进行中**的旧 GET 作废（它们还会返回，但不再写缓存）
}
function apiPost(path, body) {
  var root = path.split('/')[0]
  apiInvalidate(root)                          // 写入**开始**：清缓存 + 作废进行中的旧读
  return fetch('api/qqbot-settings/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
    .then(function (r) { return r.json().catch(function () { return null }) })
    .catch(function () { return null })
    .then(function (res) {
      // ★ 写入**结束**：再失效一次。
      //   光在开始时失效不够 —— 一个 GET 如果在「POST 已发出、服务端还没写完」这段窗口里启动，
      //   它会记下**新**代际（因为代际已经 +1 过了），等它返回时会把**写入前**的数据写进缓存。
      //   之后再读就在 TTL 内看到旧值（如 group/target-groups 的 30s）。
      //   所以写入落盘后再把这段时间窗里启动的读一并作废。
      apiInvalidate(root)
      return res
    })
}
```
- 切换账号（`state.ns` 变化）时调用 `_cache.clear()` 并清空 `_epoch`（保留 reset 语义）。缓存键里本来就带 `ns=`，这一步只是保险。
- 点「刷新 / 重查」类按钮时传 `{ ttl: 0 }` 强制刷新。
- **为什么光清 `_cache` 不够**：`_inflight` 里可能正躺着一个写操作**之前**发出的 GET；它返回时仍会执行 `_cache.set`，把旧数据又写回来。所以要用代际号在**回填那一刻**判断——写操作之后回来的旧响应一律丢弃。

**统一错误/空态组件**：dock 用字符串版 `stateBox(kind, opts)`，设置页用 React 版 `StateBox`，两者样式类相同。

| kind | 图标 | 主文案 | 副文案 | 按钮 |
|---|---|---|---|---|
| `loading` | — | （3 行骨架屏，不放文字） | — | — |
| `network` | 📡 | 连不上本机服务 | 检查 DSH 是否还在运行 | [重试] |
| `auth` | 🔒 | 登录状态已失效 | 刷新页面后重试 | [刷新页面] |
| `server` | ⚠️ | 服务出错了（{status}） | 可以复制详情反馈给作者 | [重试] [复制详情] |
| `empty` | 由调用方传 | 由调用方传 | 由调用方传 | 可选 |
| `noTarget` | 🎯 | 还没选聊天对象 | 在上方下拉框里选一个群或私聊 | — |

```js
function stateBox(kind, o) {
  o = o || {}
  var M = { network: ['📡','连不上本机服务','检查 DSH 是否还在运行'], auth: ['🔒','登录状态已失效','刷新页面后重试'],
            server: ['⚠️','服务出错了' + (o.status ? '（' + o.status + '）' : ''),'可以复制详情反馈给作者'],
            noTarget: ['🎯','还没选聊天对象','在上方下拉框里选一个群或私聊'] }
  if (kind === 'loading') return '<div class="qqs-skel"><i></i><i></i><i></i></div>'
  var m = M[kind] || [o.icon || '📭', o.title || '这里还没有内容', o.sub || '']
  var btn = kind === 'network' || kind === 'server' ? '<button class="dk-btn" data-act="retry">重试</button>' : kind === 'auth' ? '<button class="dk-btn" data-act="reload">刷新页面</button>' : (o.btn || '')
  return '<div class="qqs-state"><div class="qqs-state-ic">' + m[0] + '</div><div class="qqs-state-t">' + esc(m[1]) + '</div>'
    + (m[2] ? '<div class="qqs-state-s">' + esc(m[2]) + '</div>' : '') + btn + '</div>'
}
```
- CSS 写进 `QQS_V2_CSS`：`.qqs-state` 居中，上下 padding 28px；图标 28px；主文案用 `--qqs-fs-md` 加粗，颜色 `--qqs-text`；副文案用 `--qqs-fs-sm`，颜色 `--qqs-text3`。骨架屏 `.qqs-skel i` 高 12px、圆角 6px、背景 `--qqs-card-solid`，带 1.2s 闪光动画，`prefers-reduced-motion` 下关闭动画。
- v1 下 `stateBox` 退回原来的 `<div class="dk-empty">原文案</div>`，用 `QQS_V2 ?` 判断，保证 v1 不变。
- `[重试]` 按钮放在面板根节点上统一处理：`data-act="retry"` 时清掉当前页签相关的缓存，然后 `paintBody()`。

**按页签迁移的顺序**（每个页签一个 commit）：聊天 → 成员（锤子）→ 入群审批 → 群组管理 → 其余。各页签现在的空态文案在 P0 方案 §3.4 有对照表。

**风险**：缓存导致写入后读到旧数据，用 `apiPost` 的前缀失效兜底。如果还有漏网的情况，把对应路径的 TTL 设为 0 即可，等于关掉缓存。

**验收**：dock 冒烟中 60 秒请求数比 P1-0 的基准下降；用 mock fetch 返回 500 / 401 / 抛错，三个页签分别显示不同的状态框；v1 冒烟通过。

---

### P1-3 统一定时器调度（0.5 天）

**目标**：7 个各自独立的定时器合成一个调度器。页面不可见时全部暂停；dock 关着时只保留红点和审批两个任务；上一轮请求没回来就跳过本轮。

**现状**

| # | 位置（锚点） | 周期 | 做什么 | 迁移策略 |
|---|---|---|---|---|
| 1 | `GalleryPage` 的 `useEffect`（约 L1861） | 6s | 图库自动同步 | 迁到调度器，`when: 图库页签可见`，组件卸载时注销 |
| 2 | 账号绑定 `pollRef`（约 L3022） | 短周期 | 扫码绑定轮询 | **不迁**：生命周期短、由弹窗控制 |
| 3 | `startApprovalFloat` 的 `setInterval`（约 L3664） | 10s | 审批浮层 | 迁移，**常驻** |
| 4 | `badgeTimer`（约 L3981） | 30s | 入群红点 | 迁移，**常驻** |
| 5 | `state.lmTimer`（约 L4524） | 10s | 单会话评分列表 | 迁移，`when: open && tab==='session'` |
| 6 | `state.bcAdvTimer`（约 L5312） | 3s | 群发任务推进 | 迁移，`when: 有活跃任务`。**注意**：dock 关着时如果还有任务在发，也要继续推进，否则会停发。所以 `when` 只看有没有活跃任务，不看 dock 开没开 |
| 7 | `state.qunPollTimer`（约 L6663） | 短周期 | 锤子页 QQ 扫码登录轮询 | 迁移，`when: open && tab==='hammer' && 账号没变` |

**代码怎么改**：在模块作用域（`apply` 之外）新增：

```js
var qqsTicker = (function () {
  var tasks = {}, timer = 0
  function tick() {
    var now = Date.now()
    try { if (document.hidden) return } catch (e) {}
    Object.keys(tasks).forEach(function (id) {
      var t = tasks[id]
      if (t.busy || now - t.last < t.every) return
      if (t.when && !t.when()) return
      t.last = now; t.busy = true
      Promise.resolve().then(t.run).catch(function () {}).then(function () { t.busy = false })
    })
  }
  function ensure() { if (!timer) timer = setInterval(tick, 1000) }
  try { document.addEventListener('visibilitychange', function () { if (!document.hidden) { Object.keys(tasks).forEach(function (id) { tasks[id].last = 0 }); tick() } }) } catch (e) {}
  return {
    add: function (id, every, run, when) { tasks[id] = { every: every, run: run, when: when, last: Date.now(), busy: false }; ensure() },
    remove: function (id) { delete tasks[id]; if (!Object.keys(tasks).length && timer) { clearInterval(timer); timer = 0 } },
    kick: function (id) { if (tasks[id]) tasks[id].last = 0 },
    _tasks: tasks,
  }
})()
```
- 每个 `run` 必须**返回 Promise**（`return api(...)`），`busy` 标记才有意义。
- 原来 `paintBody` 开头那段「切走页签就 `clearInterval`」改成 `qqsTicker.remove(id)`；或者保留注册，只靠 `when` 判断。推荐后者，逻辑更集中。
- `window.__qqsDockCleanup` 里要 `remove` 掉 dock 注册的所有任务，避免重复初始化后同一任务跑两份。
- 页面重新可见时立即补跑一次（上面的 `visibilitychange` 处理）。

**验收**：dock 冒烟中「dock 关闭 60 秒」只有 `group/join-summary` 和审批两类请求；切到后台再回来会立即刷新；`__qqsDockCleanup()` 之后 `_tasks` 里没有 dock 的任务。

---

### P1-4 聊天长列表（0.5 天）

**目标**：上翻很多页之后也不卡。DOM 里最多保留约 500 行，屏幕外的行不参与布局和绘制，**不碰现有的贴底逻辑**。

**原理**
1. `content-visibility:auto` 让浏览器跳过屏幕外元素的布局和绘制，配合 `contain-intrinsic-size` 给一个估计高度，滚动条不会乱跳。Android WebView（Chrome 85+）支持；不支持的环境会忽略这条规则，没有副作用。
2. `state.chatItems` 设上限，超出部分丢弃，需要时再按 seq 重新拉取。现有的 `chatOldest` / `afterSeq` 分页机制已经支持这样做。

**代码怎么改**
1. `QQS_V2_CSS`：
   ```css
   #qqs-dock-panel .dk-crow{content-visibility:auto;contain-intrinsic-size:auto 72px}
   ```
   `.dk-crow` 是 `chatRowHTML` 输出的行；如果实际的行容器类名不同，以代码为准。
2. 上限常量 `CHAT_CAP = 500`：
   - **⚠️ 裁剪必须以「seq 分组」为单位整组丢，不能按行数硬切。** 一条群历史事件可能展开成**多条同 `seq`** 的记录（`client/qqbot-settings.js` 里群历史事件 → 多行的映射、`settings-host.js` 的分页都基于 seq）。如果 500 行边界正好切开一组，丢弃后 `afterSeq` 从该 seq 的**下一项**开始，这一组被裁掉的行就再也取不回来了。
   - 正确做法：从要丢弃的那一端**整组整组地丢**，直到行数 ≤ `CHAT_CAP`；至少保留最后一组完整。实现时先用 `seq` 把 `chatItems` 归成连续组（`[{seq, rows:[…]}, …]`），按组增删，渲染时再摊平。
   - `loadChat`（上翻、往前拼接）：拼接后如果超过上限，从**最新那一端**按组丢掉多出的部分，并设 `state.chatHasNewer = true`。
   - `loadChatNewer`（往后追加）：追加后如果超过上限，并且**用户就在底部**，从最旧那一端按组丢掉，设 `state.chatMore = true`。用户不在底部时不追加，只显示「有新消息」按钮（复用现有的 `.dk-jump-latest`）。
   - **⚠️ 从最旧一端裁剪后必须把 `state.chatOldest` 更新为「保留列表首条的 seq」。** 现有的 `loadChatNewer()` 不碰 `chatOldest`，而再往上翻时它被当作 `beforeSeq`——不更新的话，上翻会从旧游标继续，**把刚被裁掉的区间重新算一遍，甚至跳过保留区的首条**。
   - `chatHasNewer` 为 true 时，滚到底部会触发 `loadChatNewer`；底部提示文字改成「↓ 继续加载更新的消息」。点「跳到最新」时，如果 `chatHasNewer` 为 true，直接 `loadChat(true)` 重新拉最新一页。
3. 事件委托：`bindChatImgs(box)` 每次渲染后给所有图片绑定事件，改成在 `#dk-chat-box` 上只绑一次 `onclick`，用 `e.target.closest('img[data-full]')` 判断（属性名以代码为准）。
4. 可选的增量追加：`loadChatNewer` 只新增尾部时，用 `box.insertAdjacentHTML('beforeend', fresh.map(chatRowHTML).join(''))` 代替 `renderChatList()` 整块重画。**只在用户位于底部、且没有被丢弃的条目时使用**，其余情况仍走 `renderChatList`。

**风险**：和贴底逻辑相互影响。第 4 步先不做也可以，第 1–3 步已经覆盖了主要收益。

**验收**：mock 2000 条消息，上翻到顶后 `#dk-chat-box` 的子节点数 ≤ 500 + 2；跳到最新正常；有新消息时贴底正常。

---

### P1-5 手机键盘避让 + 抽屉拖拽条（0.5 天，抽屉本体 P0 已完成）

**目标**：手机上在聊天输入框打字时，键盘不挡住输入框；抽屉顶部加拖拽条，下拉可以收起。

**原理**：Android WebView 有两种键盘模式：
- `adjustResize`：`innerHeight` 跟着键盘变小，85dvh 的抽屉会自动缩短，一般不会挡。
- `adjustPan` / 悬浮键盘：`innerHeight` 不变，只有 `visualViewport.height` 变小，抽屉底部就被键盘盖住。

所以用 `visualViewport` 计算被遮挡的高度：`kb = innerHeight - vv.height - vv.offsetTop`。

**代码怎么改**（`startQqDock` 内，挂在 P0 的 resize 监听旁边，并加入 `__qqsDockCleanup`）
```js
function onVV() {
  var vv = window.visualViewport; if (!vv || !panel || !open) return
  var kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))
  panel.style.setProperty('--qqs-kb', kb + 'px')
  if (kb > 0) { var c = panel.querySelector('.dk-composer'); if (c && document.activeElement && c.contains(document.activeElement)) c.scrollIntoView({ block: 'nearest' }) }
}
```
CSS（只在 `max-width:599px` 下生效）：
```css
#qqs-dock-panel:not(.dk-full){bottom:var(--qqs-kb,0px)!important;max-height:calc(85dvh - var(--qqs-kb,0px))!important}
```
拖拽条：`paintHead` 在窄屏下最前面插入 `<div class="dk-grip"></div>`（宽 40、高 5、圆角 3、颜色 `--qqs-border`）。在拖拽条上用 Pointer Events 记录向下位移，写到 `--qqs-sheet-dy` 让抽屉跟手；松手时位移超过 120px 就收起，否则回弹。只有拖拽条响应，**标题栏其他区域不响应**，避免和下拉框、按钮冲突。

**验收**：真机上，聊天页点输入框后输入框可见；在拖拽条上下拉超过 120px 收起，不到 120px 回弹；桌面端看不到拖拽条。

---

### P1-6 窄屏布局：表格变卡片、弹窗全屏、选择器用抽屉（1.5 天）

**目标**：360px 宽度下所有设置页组件都没有横向滚动，触控目标 ≥44px。

#### a. DataTable → 卡片（用于入群审批、禁言列表、成员记录，约 L1652/1673/1685）
- `DataTable` 的根节点加 `className: 'qqs-dt'`，每个 `td` 加 `'data-label': c.label`（列名字段以 `cols` 的实际结构为准）。
- CSS（`QQS_V2_CSS`）：
  ```css
  @media (max-width:599px){
    .qqs-dt table,.qqs-dt tbody,.qqs-dt tr,.qqs-dt td{display:block!important;width:100%!important}
    .qqs-dt thead{display:none}
    .qqs-dt tr{border:1px solid var(--qqs-border);border-radius:var(--qqs-r-md,10px);margin:0 0 10px;padding:6px 12px;background:var(--qqs-card)!important}
    .qqs-dt td{display:flex!important;justify-content:space-between;gap:12px;padding:8px 0!important;border-bottom:1px solid var(--qqs-border-light)!important}
    .qqs-dt td:last-child{border-bottom:none!important}
    .qqs-dt td::before{content:attr(data-label);color:var(--qqs-text3);font-size:var(--qqs-fs-sm,12px);flex:none}
  }
  ```
  `td` 是内联样式，所以这里需要 `!important`。
- 线框：
  ```
  ┌──────────────────────────────┐
  │ 申请人            张三 (1234…) │
  │ 群               深梦、做早饭 │
  │ 时间             12-14 11:02 │
  │ 操作        [同意]   [拒绝]  │
  └──────────────────────────────┘
  ```

#### b. 弹窗 → 窄屏全屏（`className:'qqs-modal'` 共 5 处：图库 2 处约 L1726/1783，绑定 / persona 编辑 3 处约 L3188–3211）
- 这几处内联写死了 `background:'#22252e'` / `'#1f232b'`。先改成 `V2('var(--qqs-panel)', '#22252e')`，文字色同理，正文提示色 `#9fb0c9/#ffa94d/#cfd3dc` 改成 `--qqs-text3/--qqs-warn/--qqs-text2`。
- CSS：
  ```css
  @media (max-width:599px){
    .qqs-modal{position:fixed!important;inset:0!important;max-width:none!important;width:100%!important;height:100dvh;border-radius:0!important;
      display:flex;flex-direction:column;padding:calc(12px + env(safe-area-inset-top,0px)) 16px calc(12px + env(safe-area-inset-bottom,0px))!important;overflow:auto}
    .qqs-modal .qqs-modal-foot{position:sticky;bottom:0;background:inherit;padding-top:10px;display:flex;gap:10px}
    .qqs-modal .qqs-modal-foot>*{flex:1;min-height:44px}
  }
  ```
- 每个弹窗把底部按钮行包进 `className:'qqs-modal-foot'`；顶部加一行标题栏：左边标题，右边 44×44 的 ✕ 按钮。

#### c. TargetPicker → 窄屏底部抽屉（约 L114）
- 新增 hook：
  ```js
  function useMedia(q) {
    var mq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(q) : null
    var [m, setM] = useState(!!(mq && mq.matches))
    useEffect(function () { if (!mq) return; var f = function () { setM(mq.matches) }; mq.addEventListener ? mq.addEventListener('change', f) : mq.addListener(f); return function () { mq.removeEventListener ? mq.removeEventListener('change', f) : mq.removeListener(f) } }, [q])
    return m
  }
  ```
- `const sheet = QQS_V2 && useMedia('(max-width:599px)')`。为 true 时，`open` 状态渲染一个 `position:fixed` 的遮罩，加上贴底面板（最高 75dvh、上圆角 16）。面板内容：顶部拖拽条，44px 高的搜索框（`font-size:16px`，防止 iOS 聚焦时页面放大），然后是分组列表「群 / 私聊」，每项 48px 高（头像首字圆标 + 名称 + id 尾 6 位）。点遮罩关闭。
- 选项点击：桌面现在用 `onMouseDown + preventDefault`；抽屉模式改用 `onClick`。
- hook 调用顺序：`useMedia` 必须在组件顶部无条件调用，不能放进 `QQS_V2 &&` 里。正确写法是 `var narrow = useMedia(...); var sheet = QQS_V2 && narrow`。

#### d. TimersPage 双栏 → 单栏（约 L2589，`leftCol`/`rightCol` 的 `minWidth:280`）
- 两栏的父容器加 `className:'qqs-2col'`，CSS 写 `@media (max-width:599px){.qqs-2col>*{flex:1 1 100%!important;min-width:0!important;max-width:none!important}}`。
- 定时任务表头那行（`flex:'1 1 26%'` 等列宽）在窄屏下隐藏表头，每行改成「对象 / 任务描述」两行堆叠。

#### e. 写死宽度的输入框
- 账号页 `width:320`（AppSecret / preset，约 L3000–3003）、代理输入框 `width:280` 等：改成 `V2({ width:'100%', maxWidth:320 }, { width:320 })`。

**验收**：在 360×780 视口下逐页检查（设置、图库、定时、账号、工具、扩展），`document.documentElement.scrollWidth <= innerWidth`；弹窗全屏，底部按钮吸底；选择器从底部弹出。

---

## 4. P2：结构性改动，高风险或需要确认（约 6.5 天）

### P2-2 dock 从整块重画改成局部更新（2.5 天，P2 的核心，先做）

**目标**：后台数据刷新时不再整块替换 `.dk-b`。每个页签的滚动位置、输入框焦点和未发送的文字都能保留；95 处 `paintBody()` 调用在同一帧内合并成一次。

**原理**：现在的问题不在「用了字符串模板」，而在三件事：
1. 任何数据变化都调用 `paintBody()`，而它重建整块页签栏和正文。
2. 事件是渲染后用 `querySelectorAll(...).onclick = ...` 逐个绑定的，所以每次都必须整块重建，再全部重绑。
3. 所有页签共用一个 `.dk-b` 容器，切换页签就销毁上一个页签的 DOM 和状态。

**分 4 步做，每步一个 PR，每步都能单独上线**

**步骤 1：事件委托（前置条件）**
- 在 `panel` 根节点上绑一次 `click` / `input` / `change` / `keydown`，按 `data-act="xxx"` 分发到处理函数表 `ACT = { send: fn, mute: fn, ... }`。
- 逐个页签把 `bindBodyEvents`、`bindRosterEvents`、`bindBroadcastEvents`、`bindCardEvents` 里的 `el.onclick = fn` 改成在模板里写 `data-act`，处理逻辑挪进 `ACT`。旧的 `bindXxx` 函数在对应页签迁移完后删除。
- 验收：dock 冒烟里各页签的按钮通过 `dispatchEvent(new MouseEvent('click', {bubbles:true}))` 能触发对应动作（mock fetch 能收到相应请求）。

**步骤 2：同帧合并重画**
```js
var _paintReq = 0
function schedulePaint() { if (_paintReq) return; _paintReq = requestAnimationFrame(function () { _paintReq = 0; paintBodyNow() }) }
```
- 把原 `paintBody` 改名为 `paintBodyNow`，新的 `paintBody` 就是 `schedulePaint`。这样 95 处调用都不用改，自动合并到同一帧。
- **例外**：代码里如果有「paintBody 之后立刻 querySelector 新 DOM」的写法（搜 `paintBody()` 后紧跟 `panel.querySelector` 的地方），这些调用点改成直接调用 `paintBodyNow()`。必须逐个检查，这是这一步唯一的风险点。

**步骤 3：页签栏和正文分开、每个页签一个独立容器**
- `.dk-b` 内部结构改成：`<div class="dk-tab">…</div>` 加上若干 `<section class="dk-pane" data-pane="chat" hidden>`。
- `paintTabs()` 只在可见页签列表或当前页签变化时重画页签栏（比较生成的 HTML 字符串，相同就跳过）。
- 每个页签有自己的 `renderPane_xxx(paneEl)` 和一个 dirty 标记。切换页签只切换 `hidden` 属性：已经渲染过、数据没变（不 dirty）的页签不重画，**滚动位置天然保留**。
- 数据回调里不再调 `paintBody()`，改成 `invalidate('chat')`：标记 dirty，如果它是当前页签就安排重画。
- 扩展页签 `ext:<id>` 已经用 Shadow DOM 挂卡片，各自放在自己的 pane 里，切走时不销毁。

**步骤 4：列表按 key 局部更新**
- 写一个约 60 行的 `morphList(container, items, keyOf, renderRow)`，不引入依赖（这个 bundle 没有构建步骤）：
  - 每行带 `data-key`。
  - 新 key 用 `insertAdjacentHTML` 插入到正确位置。
  - 消失的 key 删除。
  - 已有的行比较 `renderRow` 生成的字符串，变了才替换。如果这一行里包含当前聚焦的元素，跳过替换。
- 先应用到：群组管理列表（`renderRosterList`）、入群审批、成员列表。聊天列表用 P1-4 的增量追加，不用 morph。

**风险**：改动面最大，最容易出现「漏了刷新」。对策：
1. 步骤 3、4 加一个开关 `localStorage['qqs-dock-pane']==='0'`，关掉时退回步骤 2 的 `paintBodyNow` 整块重画。
2. 每迁移完一个页签都跑 dock 冒烟。

**验收**：在群组管理页滑到中间，等定时刷新触发后位置不变；在聊天输入框打一半字，切到别的页签再切回来，文字还在；dock 冒烟中同一事件循环内连续调用 10 次 `paintBody()`，`paintBodyNow` 只执行 1 次。

---

### P2-1 成员列表窗口化渲染（0.5 天，依赖 P2-2 的事件委托）

**目标**：成员超过 200 人时只渲染视口附近约 30 行。

**代码怎么改**：`renderMemberList` 和 `renderQunMemberList` 里，`state.members.length > 200` 时改走 `vlist`：
```js
function vlist(box, items, rowH, renderRow) {
  box.style.position = 'relative'; box.style.overflowY = 'auto'; box.style.maxHeight = box.style.maxHeight || '60vh'
  var inner = box.__vin; if (!inner) { box.innerHTML = ''; inner = box.__vin = box.appendChild(document.createElement('div')) }
  box.__items = items
  function paint() {
    var it = box.__items, top = box.scrollTop, hgt = box.clientHeight || 400
    var s = Math.max(0, Math.floor(top / rowH) - 8), e = Math.min(it.length, Math.ceil((top + hgt) / rowH) + 8)
    inner.style.cssText = 'position:relative;height:' + it.length * rowH + 'px'
    var html = ''
    for (var i = s; i < e; i++) html += '<div class="dk-vrow" style="position:absolute;left:0;right:0;top:' + i * rowH + 'px;height:' + rowH + 'px">' + renderRow(it[i]) + '</div>'
    inner.innerHTML = html
  }
  box.onscroll = function () { if (!box.__raf) box.__raf = requestAnimationFrame(function () { box.__raf = 0; paint() }) }
  paint()
}
```
- 行高：触控端 52px，鼠标端 40px，用 `matchMedia('(pointer:coarse)')` 判断。
- 行内的禁言分钟数输入框：值存到 `state.muteSecsBy[mid]`，渲染时读回来，否则滚出视口再滚回来就丢了。现在是全局共用一个 `state.muteSecs`，借这次改成按成员分别保存，没填时回落到全局值。
- **⚠️ `inner.innerHTML = html` 每次滚动会整块重建行，把**仍在视口内**的输入框也换掉 —— 用户正打字时滚一下（或列表轻微抖动触发一次 paint）就会丢焦点、丢光标位置。`muteSecsBy` 只能保**值**，救不了焦点。两种改法任选：**
  - **A（推荐，简单）**：paint 前后记住 `document.activeElement` 的 `data-mid` 和 `selectionStart/End`，重画完按 `mid` 找回来并 `focus()` + `setSelectionRange()`；
  - **B（更彻底）**：不再整块 `innerHTML`，改成按 `data-mid` **复用已经存在的行节点**，只更新位置和内容，视口内的行完全不重建。
- 列表顶部加一个搜索框（按昵称或 id 过滤），1000 人的群没有搜索很难用。

**验收**：mock 1000 名成员，`#dk-member-list` 的子孙节点里 `.dk-vrow` 不超过 40 个；滚动流畅；搜索能找到人；对第 800 名成员点禁言，请求里的 mid 正确。

---

### P2-3 拆分 bundle，按需加载（1.5 天，**需要先做技术验证**）

**目标**：启动时只加载核心部分（`apply`、slot 注册、悬浮球、审批浮层、CSS token），设置页 React 树和 dock 面板在第一次使用时才加载。

**现状**：`package.json` 的 `dsh.client` 是 `{ platform:'web', inject:[…settings, …slots], immediately:true }`，宿主把 `client/qqbot-settings.js` 当作一个模块加载（`window.__ModuleLoader__.load({ id, factory(require) })`）。宿主是否支持一个插件声明多个客户端模块或动态子模块，**目前没有确认**。

**两条路线，先花 0.5 天做验证再选**

| 路线 | 做法 | 优点 | 风险 |
|---|---|---|---|
| A 宿主原生 | 问宿主维护者 / 读 `dsh-client-ui-*` 源码，确认 `__ModuleLoader__` 能否在运行时 `load` 第二个 id，并通过 `require` 共享 React | 最干净 | 依赖宿主，0.3.x 的 API 可能变 |
| B 插件自加载 | 核心保留在 `qqbot-settings.js`；`client/chunks/settings.js`、`client/chunks/dock.js` 写成 `function (shared) { … return { QqbotHome, startQqDock } }`；`settings-host.js` 新增 `GET /api/qqbot-settings/client-chunk?name=dock`，读文件后返回，带 `ETag` 和 `Cache-Control: no-cache`（每次都向服务端确认是否有更新，没变时返回 304）；核心用 `fetch` 拿到源码后执行，传入 `shared = { React, h, T, btnStyle, … }` | 不依赖宿主 | 宿主页面的 CSP 可能禁止 `new Function`。**先查扩展卡片 `extUiLoad` 加载 `card.js` 用的是什么方式**（`/api/qqbot-settings/ext-ui/file` 路由，约 settings-host.js L6276）：它能执行，就照搬它的执行方式和路由写法 |

**路线 B 的拆分边界**
- 核心（约 150–200KB）：公共工具、T、CSS 常量、`apply`、悬浮球（`startQqDock` 里球和抽屉外壳部分）、审批浮层。
- `settings` chunk：`SettingsPage`、`GalleryPage`、`TimersPage`、`QqbotHome`、`ExtPanel` 及其子组件。`settings.section` 的 slot 先渲染一个骨架屏，chunk 加载完后再换成真正的组件。
- `dock` chunk：`paintHead` / `paintBody` 及所有页签渲染。第一次点球时加载，球上显示一个转圈，加载失败就显示 `stateBox('network')`。
- 打包方式：本仓库没有前端构建，仍然手写。可以在 `scripts/` 写一个拆分脚本，按标记注释 `/* @chunk:dock begin */ … /* @chunk:dock end */` 从单文件切出各个 chunk，**单文件继续作为开发源码**。这样所有 PR 仍然只改一个文件，发版前跑脚本生成 chunk。
- `package.json` 的 `files` 要包含 `client/chunks/`；`scripts/check-package.mjs` 要检查 chunk 是否存在。
- 回退：保留完整的单文件构建产物；chunk 加载失败时用 `<script>` 方式加载完整版。

**验收**：冷启动时宿主加载的 JS 体积 ≤250KB；第一次打开设置页或 dock 时额外的加载耗时 <300ms（本机）；断网时提示清楚，不白屏。

---

### P2-4 设置页 inline style 迁移到样式类（1 天以上，可以分批）

**目标**：React 部分的 `style: {…}` 迁到 `.qqs-*` 样式类，以后改视觉只需要改 CSS，并为删除 v1 做准备。

**前置决策（需要主人确认）**：样式类只在 v2 CSS 里定义，迁移后 v1 会失去这些样式。两种做法：
1. **推荐**：在 1.16 宣布 v1 回退开关下线，P2-4 在那之后做，直接删除 v1 路径。
2. 保留 v1：每处写成 `style: QQS_V2 ? undefined : {原样式}`，代码量翻倍，不推荐。

**做法**：按组件分批，每批一个 commit：Button → StatusBar → DataTable → TargetPicker → SettingsPage 字段行 → GalleryPage → TimersPage → 账号页 → ExtPanel。每批提取重复出现 ≥3 次的样式组合，起语义化的名字，比如 `.qqs-card`、`.qqs-row`、`.qqs-muted`、`.qqs-chip`、`.qqs-toolbar`。间距统一用 4px 基准的 `--qqs-sp-*`。

**验收**：每批前后截图对比（亮 / 暗 × 手机 / 桌面）无差异；`grep -c "style: {" client/qqbot-settings.js` 持续下降。

---

### P2-5 图库长按多选 + 悬停提示的触控替代（1 天）

**目标**：手机上能在图库多选表情包；53 处 `title=` 悬停提示在触控上也能看到。

**图库（`GalleryPage`，约 L1802，`onGridDown` 约 L1817 现在只绑了鼠标）**
- 改用 Pointer Events：`onPointerDown` 时如果 `pointerType==='touch'`，启动 500ms 计时器，期间手指移动超过 8px 就取消（让位给页面滚动）。计时到了：进入多选模式、选中当前图、`navigator.vibrate?.(15)`。
- 多选模式下点一下切换选中状态，顶部出现吸顶操作栏：
  ```
  ┌─────────────────────────────────────────┐
  │ ✕  已选 3 张        [全选] [移到…] [删除] │
  └─────────────────────────────────────────┘
  ```
  按钮复用现有的 `batch('promote')` / `batch('restore')` 等批量操作。
- 鼠标框选的逻辑保持不变，用 `pointerType==='mouse'` 区分。
- 选中态：图片右上角显示 22px 的圆形勾选标记（品牌紫底、白色 ✓），图片本身加 `outline:2px solid var(--qqs-primary)`。

**悬停提示**
- 关键提示（会影响用户判断的那些，逐个审查 53 处）：在触控端直接显示成字段下方的灰色小字，CSS 用 `@media (hover:none)` 控制显示。
- 其余提示：在 `document` 上做全局委托，长按带 `title` 的元素 500ms，弹出一个小气泡（`position:fixed`，最大宽度 260px，背景 `--qqs-text`，文字 `--qqs-card`，2.5 秒后自动消失），并拦截紧随其后的那次 click。

**验收**：真机上长按图片进入多选，滑动页面时不会误触发；长按带提示的按钮能看到提示气泡，而且不会触发按钮本身的动作。

---

### P2-6 平板 / 宽面板 dock 双栏（1 天，依赖 P2-2 步骤 3）

**目标**：dock 面板宽度 ≥600px 时（平板、横屏手机、桌面），聊天页改成左边对象列表、右边聊天内容，不用再在下拉框里切来切去。

**原理**：按**面板自身的宽度**判断，不按屏幕宽度，所以用容器查询（Android WebView / Chrome 105+ 支持；不支持的环境忽略这些规则，保持单栏）：
```css
#qqs-dock-panel{container-type:inline-size}
/* ★ 默认（窄屏）隐藏左栏。这条**必须写在 container query 之前** ——
   它和查询里的 `.dk-chat-side{display:block}` 特异性完全相同
   （都是 `#qqs-dock-panel .dk-chat-side`），后写的赢。
   放后面就会把宽屏的 block 覆盖掉：左栏永远出不来、也没法切聊天对象。 */
#qqs-dock-panel .dk-chat-side{display:none}
@container (min-width:600px){
  /* ★ 必须加 :not([hidden])：P2-2 用 `hidden` 属性切 pane，
     而 `display:grid` 会盖掉 [hidden] 的浏览器默认 `display:none`
     ⇒ 切到别的页签时聊天内容还挂在那里。 */
  #qqs-dock-panel .dk-pane[data-pane="chat"]:not([hidden]){display:grid;grid-template-columns:220px 1fr;gap:10px}
  #qqs-dock-panel .dk-chat-side{display:block}
  #qqs-dock-panel .dk-chat-head .dk-target-select{display:none}
}
```
- 左栏 `.dk-chat-side`：搜索框 + 「群」「私聊」两组列表，每项 44px 高（首字圆标 + 名称 + 最近一条消息的时间）；当前选中项用 `--qqs-primary-bg` 底色加左侧 3px 品牌色竖条。数据复用 `state.groups` / `state.c2cs`，点击时走现有的切换目标逻辑。
- 右栏：现有的聊天框和输入框原样放进来。
- 线框：
  ```
  ┌───────────────┬──────────────────────────────────┐
  │ 🔍 搜索        │  深梦、做早饭 · 87E0…             │
  │ 群            │ ┌──────────────────────────────┐ │
  │ ▌深梦、做早饭  │ │  (聊天气泡)                   │ │
  │  测试群        │ │                              │ │
  │ 私聊           │ └──────────────────────────────┘ │
  │  张三          │ [ 输入框 …………………… ] [发送]   │
  └───────────────┴──────────────────────────────────┘
  ```

**验收**：桌面上 dock 面板 720px 宽时是双栏；手机竖屏是单栏；横屏手机按面板实际宽度自动切换。

---

## 5. UI 设计规范（P1/P2 新增的组件都按这个来）

### 5.1 设计语言
- **色彩**：只使用 `--qqs-*` token（定义在 `QQS_V2_CSS` 第 ① 段），**禁止新增 hex 字面量**。语义色：主色 primary、成功 success、警告 warn、危险 danger，每种都有对应的 `-bg` / `-border`。
- **字号**：只用 5 档，见 P1-1。行高：正文 1.55，标题 1.3。
- **间距**：4px 基准，`--qqs-sp-1…6` = 4 / 8 / 12 / 16 / 20 / 24。卡片内边距 12–16，列表行左右 12。
- **圆角**：小控件 6，卡片 10，抽屉和弹窗 16，胶囊 999。
- **触控**：`pointer:coarse` 下所有可点击元素 ≥44×44，危险按钮和输入框之间至少间隔 12px。
- **动效**：过渡 150–220ms ease，全部包在 `prefers-reduced-motion: no-preference` 里，开启「减少动态效果」时不播放。
- **暗色**：每个新组件都必须在 `body[data-ds-dark-theme]` 下截图确认。

### 5.2 组件清单（新增的写进 `QQS_V2_CSS`，类名统一 `qqs-` 前缀）

| 组件 | 类名 | 规格 |
|---|---|---|
| 状态框 | `.qqs-state` / `.qqs-skel` | 见 P1-2 |
| 底部抽屉 | `.qqs-sheet` / `.qqs-sheet-mask` | 贴底，上圆角 16，最高 75–85dvh，顶部拖拽条，底部 safe-area，遮罩 `--qqs-overlay` |
| 全屏弹窗 | `.qqs-modal`（窄屏）+ `.qqs-modal-foot` | 见 P1-6 b |
| 卡片式表格 | `.qqs-dt` | 见 P1-6 a |
| 列表行 | `.qqs-li` | 高 44（触控 52），左图标 / 中标题加副标题 / 右操作，分隔线 `--qqs-border-light` |
| 选中态 | `.is-on` | 背景 `--qqs-primary-bg`，左侧 3px `--qqs-primary` 竖条 |
| 轻提示 | `.qqs-toast` | 底部居中，距底 24px 加 safe-area，2.5s 后消失；颜色 success / danger / 中性 |
| 提示气泡 | `.qqs-tip` | 见 P2-5 |
| 多选操作栏 | `.qqs-selbar` | 吸顶，高 48，左 ✕ + 计数，右操作按钮 |

### 5.3 手机 dock 整体线框（P1/P2 完成后）
```
┌─────────────────────────────────────┐ ← 85dvh 抽屉，上圆角 16
│              ━━━━━━                 │ ← 拖拽条（P1-5）
│ 🛡 QQ 群管理台  [im-qqbot ▾] 🧩 ⛶ ➖ │
│ 直连 QQ 官方 · 面板操作 = 主人直发…   │
│ 📡 当前会话 → 群「深梦、做早饭」  [🔄] │
│ 📇群组管理  💬聊天  📥入群审批  🔨锤… ›│ ← 横滑 + 渐隐
├─────────────────────────────────────┤
│ (当前页签的 pane：每个页签独立保留     │ ← P2-2
│  滚动位置，后台刷新不跳动)             │
│                                     │
│   出错时显示：                        │
│          📡                          │
│     连不上本机服务                     │ ← P1-2
│   检查 DSH 是否还在运行                │
│         [重试]                        │
├─────────────────────────────────────┤
│ [ 输入框……………………… ]  [发送]        │ ← 键盘弹出时上移（P1-5）
└─────────────────────────────────────┘
```

---

## 6. 排期与 PR 拆分

| 顺序 | PR | 内容 | 估时 | 依赖 | 需要主人的数据吗 |
|---|---|---|---|---|---|
| 1 | P1-0 | dock 冒烟 + 网络计数 | 0.5d | — | 否 |
| 2 | P1-3 | 统一定时器 | 0.5d | P1-0 | 否 |
| 3 | P1-2 | apiR + 缓存 + 状态框（按页签分 commit） | 1d | P1-0 | 接口字段（确认哪些能缓存） |
| 4 | P1-4 | 聊天长列表 | 0.5d | — | `chatItems` 最大量（定上限） |
| 5 | P1-1 | 字号 codemod | 1d | — | 否 |
| 6 | P1-5 | 键盘避让 + 拖拽条 | 0.5d | — | 否 |
| 7 | P1-6 | 窄屏布局（按组件分 commit） | 1.5d | P1-1 | 截图 |
| 8 | P2-2 | dock 局部更新（4 步 4 个 PR） | 2.5d | P1-2/3/4 | 否 |
| 9 | P2-1 | 成员窗口化 | 0.5d | P2-2 步骤 1 | 最大群成员数 |
| 10 | P2-6 | 宽面板双栏 | 1d | P2-2 步骤 3 | 否 |
| 11 | P2-5 | 图库长按 + 提示 | 1d | — | 否 |
| 12 | P2-3 | 拆 bundle（先做 0.5d 技术验证） | 1.5d | — | 冷启动耗时 |
| 13 | P2-4 | inline style 迁移 | 1d+ | 主人确认 v1 下线 | 否 |

合计：P1 约 5.5 天，P2 约 6.5 天。

还缺的主人数据：手机亮色 / 暗色各一套截图；冷启动到悬浮球出现、点球到聊天首屏出来的耗时；打开 dock 1 分钟内的请求次数（P1-0 之后可以自己测）；最大群的成员记录数；`chatItems` 最多到过多少条；`qun/members`、`groups`、聊天历史接口的返回字段和分页参数。

---

## 7. 每个 PR 合并前的真机检查清单

- [ ] `node --check` 通过；设置页冒烟 v2 / v1 全过；dock 冒烟全过
- [ ] 手机竖屏（约 392dp）亮色 + 暗色：设置页各页签、dock 各页签、扩展页、审批浮层都没有白块、没有看不清的文字、没有横向滚动条
- [ ] 桌面（鼠标）：尺寸和 1.14.0 一致，没有变大
- [ ] `localStorage.setItem('qqs-ui-v2','0')` 后刷新：回到旧样式，功能正常
- [ ] 转屏、弹出键盘、切到后台再回来：面板位置正确，数据会刷新
- [ ] 群组管理 / 聊天：滑到中间等 30 秒，不会弹回顶部
- [ ] PR 描述里写上：改了什么、为什么、怎么回退、冒烟和真机的结果；涉及请求的改动附上 `__qqsNet.dump()` 的前后对比
