# Batch 3 / Batch 4 实施计划（1.13.51 / 1.13.52）

> **状态：规划中，待实现。**
> 本 PR 只提交计划文档，供 CodeRabbit 评审计划本身（目标文件行号、改法风险、验收标准是否可测）；实现另开 PR。
>
> **背景**：1.13.50 已发版，首条即「变快了」——掐断后台空转（面板定时器泄漏、23MB ONNX 反复卸载重载、出站向量缓存预热期全库重编码、模型状态检查加 30s 缓存）。本计划继续沿「热路径提速 + 稳定性」方向推进。

---

## Batch 3（建议 1.13.51）：热路径性能优化 & 队头阻塞解除

**目标**：显著降低 Windows 实时防护下的入站同步写盘卡顿、消除多群互相卡死、削减每条消息与每步 `pre-step` 的无效开销。

| 任务 | 目标文件 | 具体改法 | 验收标准 |
|---|---|---|---|
| **3.1 热路径同步全量写盘 → 防抖 + 原子写 + mtime 回写** | `src/features/local-signals.ts:144-210`、`src/features/attitude.ts:269-291`、`src/features/intimacy-ledger.ts:65-95` | ① `saveAff` / `saveAtt` 写盘后回写 `statSync(p).mtimeMs` 消除 100% cache miss；② 三者统一改为 **1~2s 防抖写盘（`timer.unref?.()` + `process.on('exit')` 同步 flush）+ 同目录 `tmp+renameSync` 原子写**；③ `affinity.json` 按 `lastAt` 封顶 2000 人；④ **首次写盘前**：内存待写缓存优先，`loadAff`/`loadAtt` 在文件不存在时不得因 `mtime === 0` 反复重建空缓存（否则延迟写盘期间连续互动不累积）；⑤ **外部修改冲突**：写盘前比对 `mtimeMs`，若磁盘被外部修改且有未落盘增量 → 合并（磁盘为底 + 叠加内存增量）或按 `lastAt` 取新，策略必须显式实现，不允许静默覆盖 | 写基准/单测：连续调用 100 次 `touchAffinity` / `touchDaily`，验证落盘次数 ≤ 2 且退出 flush 后数据 100% 完整；**新目录**跑 100 次互动验证计数完整；**防抖期间外部改文件**后验证双方数据均保留；外改磁盘 mtime 后能正确重读 |
| **3.2 `msg-content-cache` 滞回压缩 + `msg-index` 内存缓存** | `src/transport/msg-content-cache.ts:18, 70-139`、`src/transport/msg-index.ts:46-105` | ① `msg-content-cache` 改为满 `MAX_LINES + 500` 才裁剪回 `MAX_LINES`（重写频率降 500 倍）、先判 `dirty` 再 `statSync`、压缩时重建 `index` Map；② `msg-index` 增加按 `file` 缓存的双 Map（O(1) 查找）+ 防抖原子落盘（保持对外同步签名不变）；③ **短号崩溃安全**：短号在返回给入站消息之前必须保证**短号 → 消息 ID 的映射**也可恢复（先原子落盘 `seq` + 该映射再返回，或重启时从文件恢复并跳过已分配短号）——只持久化 `seq` 不够：映射若丢，重启后 `resolveMsgIndex` 解析不到该短号，引用回复会降级为普通消息；也绝不允许「返回了短号但没持久化」导致同一短号分给另一条消息 | 单测验证写入第 2001~2499 条不触发全量重写，第 2501 条才压缩回 2000 且 `index.size <= 2000`；**崩溃恢复**：分配短号后模拟进程重启，验证短号不重复分配 **且短号仍能解析到原消息** |
| **3.3 `middleware-setup` 按 peer 分桶解除跨群队头阻塞** | `src/gateway/middleware-setup.ts:292-297`、`src/transport/quote-images.ts:83-106`、`src/transport/attachment.ts:81-143` | ① `inboundTail` 改为 `Map<string, Promise<void>>`（key 为**稳定字符串** `scope + ':' + peerId` —— `peerOfMessage` 返回的是对象，不能直接当 Map 键，否则每次都是新引用、同一会话永远命不中同一桶；`.finally()` 自清），同会话严格保序、跨群/私聊完全并行；② `prefetchQuoteImages` 改 `Promise.allSettled` 并发下载 + `fs.promises.writeFile`；③ `attachment.ts` 先查 `content-length` / 流式累计 `maxBytes` 防 OOM + 异步写盘 | 单测验证群 A 慢中间件挂起 500ms 时，群 B 消息 50ms 内完成放行；同群 A 两条消息仍严格按序执行；同群连续 3 条消息按序 + 桶在完成/被拒后正确清理 |
| **3.4 消除每条消息 3× `mountChannelTools` & `pre-step` 过载** | `src/session/session-manager.ts:950-1662, 1781-2625, 2744-2751`、`src/channel-tools.ts:2974-3064`、`src/model/settings-reader.ts:98-122`、`src/shared/diag.ts` | ① 按 `WeakMap<agentCtx, { sig, gen }>` 缓存内置工具挂载（**可见性签名与 `reloadGen` 均未变化**时才跳过；任一变化都必须刷新挂载，**绝不先拆再装**，遵守 §4.7/§19）；`loadExtensionTools` 加 3~5s TTL 缓存（`tools_reload` 显式清）；② `SettingsReader.loadSettings` 改 `mtimeMs:size` + TTL 缓存；③ `pre-step` 顶部缓存一次 `rec = findByAgent(agent)`，6 次 `surface.nodes` 合并为单次遍历；④ `shared/diag.ts` 暴露 `isDiagEnabled()` 守卫重型 `traceContextless` 拼串 | 单测验证同一 `agentCtx` 连续 10 条入站消息仅注册 1 次（0 次 `'already registered'` 异常），修改可见性或调 `reloadAllChannelTools()` 后自动刷新；全量单测绿 |
| **3.5 `settings-host.js` 空载轮询与主线程大 I/O 治理** | `settings-host.js`（锚点 2026-12-09 实测：`qunRoot` 998、`known-chats` 路由 1249、`readOwnSettings` 411、`parsePatch` 1505 / `parsePatchFrom` 1416、`value-scores` 路由 3666、`chat/history` 路由 5117、`chat/raw-media` 路由 5458、`curlText` 7294、`bcTick` 7696） | ① `bcTick` 无活跃群发任务时退避至 15~30s（创建/确认任务时立刻唤醒）；② `parsePatch` / `readOwnSettings`（写入时失效） / `known-chats` / `value-scores` 补 `mtimeMs:size` 缓存；③ `chat/raw-media` 改 `createReadStream({ start, end }).pipe(res)`；④ `curlText` 改异步 `execFile`；⑤ `chat/history` 仅 `?debug=1` 跑 `winProbe`；⑥ 顺带补齐 Batch 2.7 尾项 `qunRoot(ns)` 透传 | `node --check` 通过；空载 1 分钟 `parsePatch` 读盘次数从 ~400 次降至 ≤ 4 次；大视频播放不阻塞心跳 |
| **3.6 入站图片去重下载 + 观察项并行 + 台账增量缓存** | `src/transport/inbound.ts:379-404, 747-786, 975-986, 1099-1178`、`src/features/chat-ledger.ts:31-59, 129, 217-244`、`src/features/session-kind.ts:150-200` | ① `handleInbound` 复用预检的 `{ url, buf, sha1 }` 消除二次下载与二次 `readFileSync`；② `computeRelevance` 与 `classifyEmo` 改 `Promise.all` 并行，四处 `Promise.race` 补 `clearTimeout`；③ `chat-ledger` `appendGroupMember` 增量写 `memberNameCache` 并移除全局 300 人截断（避免多群丢昵称）；`compactLedgerFile` 先安全落盘再重读避免 Windows `EBUSY`；④ `session-kind` `nameFromHistory` 加 TTL 缓存 | 单测验证同图只调 1 次 `fetch`；350 个跨群成员的 `lookupGroupMemberName` 全部命中 |

---

## Batch 4（建议 1.13.52）：流式复活、内存防泄漏、稳定性与体验打磨

**目标**：复活 dsh v2+ 私聊流式输出、消除长跑内存泄漏与热重连串台、持续省 Token。

| 任务 | 目标文件 | 具体改法 | 验收标准 |
|---|---|---|---|
| **4.1 复活 dsh v2+ 私聊流式输出** | `src/transport/outbound.ts:185-225, 758-783, 918`、`src/transport/outbound-buffer.ts:523-561` | ① 抽 `getOrCreateBuffer(sessionId, record)` 供 `routeStreamFrame()` 懒建 buffer（排除 `silent`/`nothink`）；② L223-224 `maybeAbort.call(buffer)` 改为 `buffer.cancel()`（⚠️ L215 是 reasoning 分支的 `return`，别改错行）；③ `onTurnEnd` 清理 `streamAttempt`；④ `OutboundBuffer.flush()` 开头原子取出并清空 `this.buffer`，发送期间新来的 chunk 不被丢弃；⑤ **重试必须换 writer**：`cancel()` 会终止旧 `StreamingWriter`，继续用同一 buffer 时新 attempt 的文本会被旧 writer 忽略（旧 writer `shouldFallback=false`，回合结束也不会静态发送）——重试时为新 attempt 重建 buffer / `StreamingWriter` | 单测模拟 v2+ 仅发 `agent/assistant-stream`（无 `assistant/chunk`），验证 `StreamingWriter` 收到增量、重试时 `cancel()` 被调 **且新 attempt 的正文能送达用户**、`endReasoningTurn` 收到 `hasText=true` |
| **4.2 网关热重建监听器回收 + 长跑无界 Map/文件封顶** | `src/gateway/bootstrap.ts:869-1375`、`src/session/session-manager.ts:123, 844, 1089, 1546-1668, 2824-2833`、`src/gateway/debounce.ts:741-775`、`src/index.ts:222, 481-503`、`src/channel-tools.ts:4184`、`settings-host.js:471, 1506-1553, 2496-2540` | ① 保存并统一在 `dispose()` 回收 7 个 `ctx`/`root` 监听器；`debounceLayer` 返回清理回调摘 `INJECTORS` + 清 pending timer；`settings-changed` 加串行锁防双建 WS；② `session-manager` 删除实例级 `this.lastSetupCtx`（改 `composePreset` 局部闭包）+ 加 `inflightCreates` 单飞锁（同步核正手册 §26.2）；③ `extSeenCtx` 改 `WeakRef`+`WeakMap`；`qqApprovalDiag` 封顶 200 条；`OutboundRouter` 回收 `toolCalls`/`adaptiveState`；④ `writeOwnSettings` 自动保留最近 5 份 `.bak-*`、合并 `saveInstances` 双写、`bindSessions` 加 10 分钟 TTL | 单测验证 `dispose` 后无残留回调执行、并发 `getOrCreate` 只创建 1 个句柄且 `agentCtx` 不串台 |
| **4.3 表情包链路 & 外部 API 稳定性加固** | `src/channel-tools.ts:774, 819-822`、`src/features/sticker-store.ts:299-392, 558`、`src/features/sticker-gate.ts:130-196`、`src/middleware/sticker-capture.ts:133-145`、`src/api/group-admin.ts:144-216`、`src/transport/inbound.ts:1793, 1886-1928`、`src/gateway/debounce.ts:683-685, 845-852` | ① `lookupId` 先提文件名 stem 走 `store.get(stem)`；`list_stickers` `render()` 不再把 `verbose:true` 截死在 120 字；② `StickerStore` `index.json` 改原子写 + `saveTimer.unref?.()` + `healExtensionMismatches` 落 `.ext-healed` 标记；**`unref()` 前必须把 `flush()` 接入网关关闭 / Root dispose 的同步收尾**，否则进程可能在 500ms 定时器执行前自然退出、丢索引更新；`StickerGate` 惰性清理过期 `used`/`budget` + 原子写；`autoTagImage` 视觉子进程限并发 1~2；③ `GroupAdminClient` 加 10s 超时 + `try/catch` + 401 清 token 重试一次；`resolveOwnerDisplayName` 回落 `mediaApi` + 60s 短负缓存；④ 补修 `debounce.ts` 引用串挂（`!lastMid && w.quote`）与 `lastInboundAt` 更新、`inbound.ts` `QUOTE_ATT_LINE_RE`、`index.ts:222` `DSH_PROFILE`（注：`schedule-store._primaryDir` 已于 PR #130 收口） | 单测覆盖 >50 张图库 `lookupId`、401 自动刷新、无引用消息不被挂旧引用；**待写状态下退出不丢索引** |
| **4.4 上下文 Token 瘦身 & 面板/命令细节收口** | `src/channel-tools.ts`、`client/qqbot-settings.js:1352-1381, 1693-1748`、`src/commands/model.ts:16`、`src/commands/session.ts:61-66, 114`、`src/commands/help.ts:25`、`src/transport/outbound.ts:961-970`、`entry.js:41` | ① 在**严守手册 §1 铁律 9**（保留全部防误判/静默成功红线说明）前提下，精简 `session_wake`/`qq_group_admin`/`broadcast_send`/`target_group` 等重复参数描述（目标减少 30%~40%，每轮省 ~2.5K–4K tokens）；② `GalleryPage` 加 200ms 搜索防抖 + `reqSeqRef` + `Set` 查选中 + `loading="lazy"` + 分批展开；`GroupAdminPanel` 加 `reqSeqRef`；③ `/model` 补 `stripMentions`、`/new` 补 `forkWithTimeout(20s)` 且清 timer、`/help` 改用 `PLUGIN_VERSION`、`outbound.ts` 按 `effectiveErrorMode` 补记 `friendly` 原始错误 warn、`entry.js:41` 修错字 | 对比瘦身前后工具 schema 字符数与全部现有工具测试；实测群聊 `/model deepseek-flash @机器人` 命中 |

---

## 实施顺序建议（供评审挑刺）

1. **3.1 / 3.2**（纯本地写盘，风险最低、收益最直接）先行；
2. **3.4**（工具挂载缓存，注意别违反 §4.7 / §19 的「绝不先拆再装」）；
3. **3.3 / 3.6** 同属入站链路，建议一起做；
4. **3.5** 动 `settings-host.js` 单文件，放最后；
5. Batch 4 独立排期，不与 Batch 3 混发。

## 风险与注意点（供评审挑刺）

- **3.4** 缓存必须带 `reloadGen` / 可见性签名失效条件，否则工具列表改了不生效；
- **3.3** 分桶 key 必须用 `peerOfMessage`（群/私聊维度），不要用 sender —— 否则同群多人仍串行、私聊又分不清；
- **3.5** `parsePatch` 缓存要在「写入时」失效（自己写的要自己清），否则面板改配置不生效；
- **4.1** 流式复活依赖 dsh v2+ 的 `agent/assistant-stream` 事件，旧版仍需兼容（不能只认流式帧）；
- **3.1** 防抖写盘要覆盖「首次写盘前」的缓存未命中与「外部改文件」的冲突策略，否则延迟写盘期间互动会丢、外部修改会被静默覆盖；
- **3.2** 短号分配在崩溃场景必须可恢复，防抖落盘不能把「已返回但未持久化」的短号变成重启后的重复分配；
- **4.2** `dispose()` 回收顺序需与创建顺序相反，避免回调执行时依赖已销毁对象；
- **4.3** `unref()` 与生命周期 flush 必须成对出现，`unref` 只是防挂住进程，不是替代 flush。


---

## 补充：外部审查意见（Gemini 网页版，2026-12-09，已逐条核实）

> 以下为对上述计划的实现级补充与修正。**与原文冲突处按本节执行**；标「实锤」的为已在源码中当场确认。

### 3.1 防抖写盘补充

- **外部修改合并别用 `lastAt` 整份覆盖**：会覆盖人工修改、甚至复活已删记录。维护 `dirtyKeys` + 可累加增量；写前发现 `mtimeMs:size` 变了 → 以磁盘为底，只回放增量。
- **`intimacy-ledger` 用增量回放**：`intimacy-daily.json` 是天级纯累加计数器（`msgs`/`mentions`/`replies`/`imgs`），不存在 `lastAt` 覆盖语义——防抖期间磁盘被外改时，把内存未落盘的 delta 叠加到重读后的磁盘值上。
- **`process.on('exit')` 单例**：别每个 dataRoot/每次重载各绑一个——模块级 `Set<flush>` + 一个 `process.once('exit')`，同时接插件 `dispose()`（SIGTERM/热重载时 exit 不一定跑）。
- **指纹统一 `mtimeMs:size`**（与 3.4/3.5 一致）。

### 3.2 msg-index 修正（实锤：L88 淘汰不同步内存 Map；原文 ②③ 自相矛盾）

- **原文 ②「防抖原子落盘」与 ③「返回前先落盘 seq+映射」自相矛盾**：每次返回前 `tmp+rename` 会让防抖完全失效，且 Windows 实时防护下比裸写更卡。
- **改为「refs.json 标准 JSON + refs.wal.jsonl 伴生 WAL」**（`msgIndexFile()` 是对外导出的函数、`refs.json` 承诺可直接打开查 JSON，不能把它改成多行 JSONL）：短号分配只 `appendFileSync` 一行极小的 `{w,i,id,t,s,n}` 到同目录 **`refs.wal.jsonl`**（`s`/`n` = 发送者 ID/昵称，**必须保留**——USER-GUIDE 明确台账「带时间与发送者昵称，可直接打开查」）；加载 = 读 `refs.json` + 重放 WAL；满 `MSG_INDEX_MAX + 500` 或 flush 时原子写回 `refs.json` 再清空 WAL——同时满足「不卡盘」「崩溃不丢映射」「refs.json 格式 100% 向后兼容」。
- **WAL 幂等恢复（崩溃点：写完 refs.json、清 WAL 前）**：`refs.json` 头加 `walApplied`（已合并到的 WAL 记录序号），每行 WAL 记 `{w,...}`（`w` 单调递增）；重放只合并 `w > walApplied`。快照写回顺序 = 写 `refs.json`（含新 `walApplied`）→ 清空 WAL；中途崩溃重启重放也只合并未合并过的行，**不会重复入账/挤占 500 条配额**。验收：在「写完 refs.json、清 WAL 前」注入崩溃，重启后 entries 与 seq 不变。
- **WAL 不完整尾行（崩溃点：appendFileSync 中途被杀）**：追加可能留下**没有换行符的半条记录**——重启后若直接 continue 追加，新记录会与残片拼成坏行，已返回的短号下次重启就解析不出来。规定：① **重放时只认「以 \n 结尾且 JSON.parse 成功」的完整行**，其余丢弃；② **再次追加前先截断不完整尾行**（`truncate` 到最后一个 \n 之后，无 \n 则清空文件）；③ 单行写入失败不阻断消息流（短号照常返回，靠后续 flush 落 `refs.json` 兜底）。验收：注入「追加中途中断」→ 重启 → 验证完整记录保留、残片丢弃 → 再次登记短号 → 再次重启验证新短号仍可解析。
- **保留直接查询能力**：新会话首次登记时懒创建 `refs.json` 骨架（`{ seq: 0, entries: [], walApplied: 0 }`），保证 USER-GUIDE 承诺的「可直接打开查」路径始终存在；完整台账 = `refs.json` + `refs.wal.jsonl`，`USER-GUIDE.md` L1335 同步更新（补 WAL 语义与「快照可能落后于 WAL」的说明）。
- **淘汰同步删 Map**：L88 截断旧条目时，必须同步从两个内存 Map 里 `delete` 被淘汰项；`idx→id` 的 key 统一转小写（对齐 `resolveMsgIndex` 大小写不敏感），否则双 Map 无限增长、还会命中已淘汰旧短号。

### 3.3 补充

- **尾指针身份比对**（防竞态）：M1 未完成、M2 已挂同 key 时，M1 结束无脑 `delete` 会删掉 M2 的尾指针 → M3 与 M2 并行。必须：
  ```ts
  const tail = run.catch(() => undefined);
  inboundTails.set(key, tail);
  tail.finally(() => { if (inboundTails.get(key) === tail) inboundTails.delete(key); });
  ```
- **跨群同名附件写冲突**：解除全局串行后，群 A 群 B 同时发同一张图，并发 `writeFile` 同一路径会 `EBUSY`/半截文件——写唯一临时文件再 `rename`，或按 URL/hash inflight 去重。
- **attachment 流式限流**：即使有 `content-length` 也要流式累计字节（防 gzip 膨胀/伪造头），超限 `controller.abort()`。
- **分桶 key 兜底**：非 group/c2c 或缺 `peerId` 的消息（如系统事件）用 `${scope}:${peerId || 'unknown'}` 兜底，别让 `undefined` 拼出的 key 混乱。

### 3.4 补充（高优先，涉及 PR #130 不变量）

- **6 次 `surface.nodes` 不能无脑合并**：`trimHistoryForContextless` 会在 `pre-step` 中途原地修改 `surface.nodes`；只合并「裁剪前」的只读遍历，裁剪后的检查必须重读，否则破坏 Write-Ahead 恢复不变量。
- **WeakMap 只缓存内置工具**（或把扩展工具清单指纹并入 `sig`）：`loadExtensionTools` 的 TTL 过期发现新增/改动（用户没手动 reload、`reloadGen` 未变）时不能被一并跳过。
- **替换现有 `CTX_TOOLS_READY` symbol 守卫**，别两套标记打架。
- **与 4.2 联动**：`inflightCreates` 不能合并 `forceNew: true`（`/new` 会搭上旧档的恢复车）；用 `sessionEpoch` 递增让旧 inflight 过期，或 `forceNew` 独立串行。

### 3.5 补充（实锤：saveInstances L1682 双写 bug、L1679/L1714 原地改 readOwnSettings 返回对象）

- **缓存命中必须深拷贝**：`saveInstances` 用 `Object.assign(readOwnSettings(nsKey), ...)` 和 `const cur = readOwnSettings(nsKey); cur.appId = ...` 原地改返回对象——缓存直接返回引用会被永久改脏（写盘失败/NS_CONFLICT 时尤其）。
- **缓存键用解析后的真实路径**（`nsProfileDir()` 惰性 + 新/旧路径回退），不能只用 `ns`；`parsePatch` 同理。
- **qun/* 透传三处**：① `qun-qr` 只在指定 ns 数据根找，禁止兜底扫全部 `parsed.bots`（多账号会露 B 的二维码给 A）；② 显式 ns 的 `qun/*` 路由（含 `qun/kick`、`qun/logout`）补 `isKnownNs(ns)` → 404，防回退首实例踢错群；③ `qun/logout` 允许空 body：`ns = body?.ns || searchParams.get('ns')`，不能因没 JSON body 返回 400。
- **known-chats 缓存**：键带完整 `dataDir` 路径 + Map 上限（如 32）；文件不存在时别长缓存空数组（新建台账后面板会一直看不到群）。
- **raw-media 流式防 FD 泄漏**：校验 `start <= end && end < fileSize`，`res.on('close', () => stream.destroy())` + `stream.on('error')`——否则拖进度条中止请求时 Windows 泄漏句柄、锁死文件。
- **顺手修 `saveInstances` 双写**：L1682 `if (Object.keys(kv).length) updates.push(...)` 后紧跟 L1683 无条件 `updates.push(...)`，删掉后者。
- **前端配合**：`client/qqbot-settings.js` 的 `qun/*` 请求也要带 `ns`，否则后端透传无效。

### 3.6 补充（实锤：computeRelevance L70 与 classifyEmo 各自 embedQuery）

- **别直接 `Promise.all([computeRelevance, classifyEmo])`**：两者各跑一次 `embedQuery(cur)`（L70 / L390），冷启动还会一起撞 ONNX 初始化。改法：先算一次 `qv = await embedder.embedQuery(cur)`，把 `qv` 作为可选参数透传给两个信号函数，再并行后续。
- **入站图片预检**：① 优先复用 `mwState.downloadedFiles` 已落盘文件（按 `filename` 匹配 `localPath`，直接读盘算 sha1），连第一遍 `fetchImageBuffer` 都省；② 预检只抓 `_imgUrls[0]`，下游要按 `url` 核对（存 `Map<url,{buf,sha1}>`）防多图错配；③ 预检条件是 **`_first && !lookupImagePath(...)`**（有图且图库查不到本地路径时才预检，原文写成 `!_first` 会挡住有图消息）——预检未产出时必须保留原兜底路径；④ 复用 `downloadedFiles` 必须按**来源 URL** 匹配（它只记 `filename`/`localPath`、不记 URL，且只含 **file 类**附件；仅按文件名匹配会用 file 附件的字节算成 image 的 sha1），下载记录补存来源 URL，无法确认身份时回退下载；⑤ **落盘路径必须唯一**：`attachment.ts` 现在 `localPath = join(dir, sanitizeFilename(filename))`（L117-118），同一消息里同名不同 URL 的 file 附件会写同一路径、后者覆盖前者——即使记录来源 URL，按 URL 找到的路径字节也可能已是别人的。改用 **`join(dir, urlHash8, sanitizeFilename(filename))`**（URL hash 子目录比文件名前缀更好：既彻底防同名不同 URL 互相覆盖，又让 `basename(localPath)` 保持原文件名，不破坏下游显示/后缀判断）；预检复用前按「URL + 路径」双键核对；验收：同名不同 URL 两个 file 附件 → 两个不同路径、字节各自正确。
- **chat-ledger 加封顶**：移除全局 300 截断后要设上限（按群 500~1000 或全局 LRU 5000），否则与 4.2「长跑无界 Map 封顶」冲突。

### 4.1 补充

- **`flush()` 循环复查**：原子取出并清空后，发送期间新来的 chunk 在 `await` 结束后要再查一次 `this.buffer` 非空继续刷（防被防重入锁晾在缓冲区）；明确发送抛错时已取出文本是丢弃还是回填。
- **重试重建按引用比对**：清理/删除 buffer、writer 时按对象引用比对，防旧 attempt 晚到回调清掉新 attempt 的 `streamAttempt`。

### 4.2 补充

- **`settings-changed` 串行锁 + `disposed` 检查**：热重建 `await` 途中触发 `dispose()`，重建结束必须检查 `disposed`，否则拉起无人管的僵尸 WS。
- **`inflightCreates` 与 `forceNew` 隔离**（见 3.4 补充）。
- **`saveInstances` 双写顺手删**（见 3.5 补充）。

### 4.3 补充

- **`resolveOwnerDisplayName` 加 inflight 单飞**：按 `${ownerOpenid}:${gid}` 去重 + 60s 短负缓存——3.3 解串后启动瞬间多群并发会打出多条重复 API。

### 4.4 补充

- **`/new` 的 `forkWithTimeout(20s)`**：`Promise.race` 不中止底层 `fork()`——确认宿主是否支持 `AbortSignal`，否则处理晚到结果（丢弃或对齐），防孤儿会话/覆盖用户重跑的新会话。


---

## 补充：二轮审查（完整源码通读后，2026-12-09，已核实）

> Batch 3 全部目标行段已通读，以下为新增的 8 个实锤坑、1 处对上一轮判断的更正、1 个当前 `main` 上的现成 Bug。

### 3.1 外改冲突的精确语义（local-signals.ts:150-216、attitude.ts:269-310、intimacy-ledger.ts:50-95）

- **防抖期内 load 遇外改不能直接覆盖内存**：内存 `dirty === true`（有未落盘互动）时 `loadAff`/`loadAtt` 发现磁盘 `mtimeMs:size` 变了，必须先「磁盘为底 + 回放未落盘增量」，不能直接重读把待写缓存冲掉。
- **`touchAffinity` 的 `reviews` 不是纯加法**：按本地自然日去重（`lastReviewDay`）——重放时 `msgs`/`mentions`/`replies` 累加，但 `reviews` 要按**实际待回放的互动日**合并：记录待回放期间涉及的日期集合（`dirtyDays`），重放时逐日检查磁盘是否已计入该日（磁盘 `lastReviewDay === 该日` 或已含该日记录）→ 已计入跳过、未计入才 `+1`。**不能只用 `disk.lastReviewDay !== dirty.lastReviewDay` 判断**：磁盘已计入周一、本地周一待写、周二外部写入后 disk 日期≠local 日期时会重复 +1。
- **`attitude.ts` 不是线性计数器**：`a` 是带阻尼/限幅的事件更新值（L265 注释明确提到手工改 `attitude.json` 调分测试）——外改冲突用 `dirtyKeys` 按人合并：没动过的人全盘保留磁盘人工修改，动过的人再处理。
- **同步 `flush*` 导出（防单测变红）**：`local-signals` / `attitude` / `intimacy-ledger` 三者统一导出同步 `flushAffinity()` / `flushAttitude()` / `flushLedger()`（供 `dispose()`、退出兜底与单测调用）；现有 `four-source.test.ts` L127/L167 是「写完态度立刻 `readFileSync('attitude.json')`」——防抖后必须在这两处补 `flushAttitude()` 再断言，否则测试直接变红。

### 3.2 压缩原子写 & 旧文件兼容（msg-content-cache.ts:129-137）

- **`msg-content-cache.ts` L133** 压缩重写现在还是裸 `writeFileSync`——改成满 `MAX_LINES + 500` 才压一次后，顺手升级 `tmp + renameSync` 原子写（防压缩中途崩盘清空台账），触发条件用 `nextLines > MAX_LINES + 500`（精准匹配「第 2501 条才压」）。
- **`msg-index.ts` 改 append-only JSONL 后**：启动加载要兼容老盘已有的整块 JSON `{ seq, entries }` 格式；每行追加记录或压缩头要保留单调递增的 `seq`（防旧条目淘汰后重启 `seq` 回退撞号）。

### 3.3 （见文末「现成 Bug」与 3.4 行号校准）

### 3.4 双模块实例陷阱（高危 · session-manager.ts:1560-1573）

- 顶部静态导入 `../channel-tools.js`（无 query），`hotReloadChannelTools` 动态导入 `../channel-tools.js?hot=<mtime>`——Node ESM 里带 query 的 URL 会加载**两份独立模块实例**。`reloadGen`/`WeakMap` 若放模块级变量，`reloadAllChannelTools()` 改的是一份实例、静态 `mountChannelTools` 读的是另一份，**缓存失效直接失灵**。
- **修法**：`reloadGen` 和 `WeakMap` 挂 `globalThis` 单例；或 `hotReloadChannelTools` 显式传 `{ force: true }` 并同步递增 `globalThis` 上的 `reloadGen`。
- **更正上一轮判断**：6–7 次 `surface.nodes` 遍历（`summaryInSurface` L2536、`memoPick` L2612、`group-rules` L2678、`ctx-smart` L2818、`self-memo` L2854/2887、`latex-hint` L2923、`session-kind` L2977）**全部位于裁剪之后、纯只读、互不改 `surface`**——合并成单次扫描**安全**，不会破坏 PR #130 不变量；只要别把 L2028/L2046/L2359 裁剪前后的探针并进去；`memoPick` 改成边扫边消 probe，省掉拼接整段 `seenText`。
- **顺手收益**：`traceContextless` L1961-1968 每次 pre-step 无条件 `JSON.stringify(listContextless())`、`findByAgent` L3062-3069 每次拼全部活跃会话诊断串 → `isDiagEnabled()` 守住；`rec = findByAgent(agent)` 缓存必须放在 **`await next()` 之后**（L1918 附近），不能跨 `await next()` 复用 L1866 的结果。
- **行号校准（PR #130 合入后漂移）**：`composePreset` L998-1056、`getOrCreate` L1059-1315、`reloadAllChannelTools` L1579-1614、`pre-step` L1845-3015、`findByAgent` L3062-3093；`inbound.ts` 观察项 L981-992。
- **TTL 缓存按数据根分桶**：`loadExtensionTools(cwd, logger)` 在多账号下会传不同 `cwd`（`ext-tool-interaction.ts` 也直接调）——缓存必须用 `Map<resolvedDir, { at, defs }>`（resolvedDir = `extensionToolsDir(cwd)` 解析后的绝对路径），且除 `tools_reload` 外，PR #130 新加的 `applyExampleOverrides()` 有覆盖更新时也要清对应 `dataRoot` 的 TTL 缓存。
- **替换 `CTX_TOOLS_READY` 别漏读点**：现有 `session-manager.ts` L196（定义）、L1028/L1034（mountChannelTools 判定/设置）、L1269（`getOrCreate` 的 `channelToolsReady` 判定）、L1520（设置）——全部要一起换。

### 3.5 parsePatch 缓存污染（高危 · settings-host.js:5679-5683）

- `GET /group/join-summary` 里 `bot.cfg = mergeOwnIntoCfg(bot.cfg || {}, ...)` **原地改 `parsePatch()` 返回值**——缓存直接返回引用会把 `ownSettings`（含 `appSecret`/`cwd`/`dataRoot`）永久写进缓存，破坏 `effectiveRootOf` 的「清空覆盖」和 `saveInstances` 回填。
- **修法**：`parsePatch()` 缓存命中必须返回深拷贝（`structuredClone`）；5 处写 `PATCH_FILE` 的入口（`saveInstances`、`copyPresetDecl`、`copyPresetViaDocument`、`mergeEntryConfigInPatch`、`writePresetPersona`）主动失效缓存。

### 3.5 chat/raw-media 两个必炸细节（settings-host.js:6、5471-5486）

- 文件顶部第 6 行目前只 import 了 `createWriteStream`，**没 import `createReadStream`**（`node --check` 查不出缺失的命名导出，跑起来才炸）——先补 import。
- 0 字节文件 `end = st.size - 1` 等于 `-1`，`createReadStream(p, { start: 0, end: -1 })` 会抛 `RangeError`——必须先单独放行 `st.size === 0` 返回空体。

### 3.5 curlText 异步 + bcTick 退避的联动点（settings-host.js:7294、7696）

- `curlText` 改异步 `execFile` 后，**所有调用点补 `await`**（连带检查外层函数是否已是 `async`），漏一处就把 Promise 当字符串解析。
- `bcTick` 退避 15–30s 后：面板 `broadcast/confirm`（注意 `create` 只是 draft，真正入队的是 `confirm`）要唤醒它；AI 侧 `broadcast_send` 直接写 `broadcast-tasks.json` 不经 HTTP 路由——接受最多 15s 延迟，或挂 `globalThis.__qqbotWakeBcTick?.()` 给 `broadcast.ts` 戳一下。
- `bcTick` 定时器放进 `ctx.effect` 清理回调，防热重载泄漏。
- 顺手：`/chat/history` L5170 每刷一次都在同步重读整个 `known-chats.jsonl` → 复用 3.5 给 `known-chats` 加的 `mtimeMs:size` 缓存；`?debug=1` 顺便把 `diag`/`_probe` 一起门控掉。
- **接线确认（2026-12-09 实测，本地版本含未提交的 explorer 修复，行号相对 GitHub 分支约 +9）**：`curlText` 全文件仅 2 处调用（L7377、L7492），均在 `async` 函数内，改异步 `execFile` 后补 `await` 即可；`qunRoot()` 共 6 处调用（L1006/1030/1060/1087/1107/1161），统一透传 `ns` + `isKnownNs` 校验。

### 3.6 复用 qv 必须同步校验 mode（M6/M7 红线）

- `inbound.ts:981-992` 先算 `qv = await embedder.embedQuery(cur)` 时，**必须同步把紧随读到的 `mode = embedder.currentMode()` 透传**给 `computeRelevance` 和 `classifyEmo`，且两函数内部在 `embedPassages` 前后继续校验 `embedder.currentMode() === mode`——守住 `model` 与 `lexical` 向量混点积的红线。
- 顺手：`settings-host.js:5570` 的 `waitTurnIdle` 与 `inbound.ts:1106/1183` 同样的 60s `Promise.race` 未清 timer 问题，一起补 `clearTimeout`。

---

### 现成 Bug（当前 `main` 上，PR #130 漏网）

- **位置**：`session-manager.ts:2046-2051`
- **问题**：L2065 已经写了 `nodesS !== null && !nodesS.includes(...)`，但 L2046-2051 的 `nodesS` 定义漏改，异常或非数组时仍返回 `[]`（而不是像 L2359 `nodesNow` 那样返回 `null`）。一旦读 `surface.nodes` 异常，`[]` 会让 `!nodesS.includes(...)` 恒为 `true`，**把未提交的 pre-trim 摘要提前解锁**。
- **修法**：3.4 动 `session-manager.ts` 时顺手把 L2046-2051 改成 `number[] | null`（失败返回 `null`），并给 L2053 补上 `nodesS !== null`。


---

## 实施状态（2026-12-09，PR #133）

### 已落地

| 计划项 | 状态 | 关键实现 |
|---|---|---|
| 3.1 热路径写盘 | ✅ | 防抖 1.2s + 原子写 + mtime 回写 + 外改增量合并 + **写盘前再查外改** + 失败退避重试 + 按人记复习日期 |
| 3.2 台账压缩 | ✅ | 滞回压缩（2000+500）；短号台账 `refs.json` + `refs.wal.jsonl`（`walApplied` 幂等、残片截断、`seq` 恢复、首次建骨架、重放只认完整行、截断往前续找） |
| 3.3 队头阻塞 | ✅ | 按 `scope:peerId` 分桶（尾指针身份比对、失败放行）；引用图并发 + **补位循环** + 在途写入共享；附件流式限流 + **路径唯一化 + 原子写** |
| 3.4 工具挂载 | ✅ 核心 | globalThis 代次 + disposer 桶；签名缓存（**注册失败不缓存并删旧签名**）；扩展 TTL 按数据根（**resolve 统一键**）；SettingsReader 指纹；pre-step trace 守卫 |
| 3.5 面板轮询 | ✅ 核心 | parsePatch 指纹缓存（**TDZ 修复 + 5 处写后失效**）；bcTick 退避 + **卸载守卫 / 唤醒不丢 / 限频**；raw-media 流式；readOwnSettings 深拷贝缓存；curlText 异步 |
| 3.6 入站图片 | ✅ 核心 | qv 复用 + 并行（守 M6/M7）；预检字节复用；群成员索引不限量；session-kind TTL（空结果 30s） |

### 刻意未做（建议另开 PR）

- **3.4 `pre-step` 7 次 `surface.nodes` 遍历合并** —— 涉及 PR #130 的 Write-Ahead 时序，风险高
- **3.4 `findByAgent` 单次缓存** —— 同上
- **3.2 `msg-index` 双 Map O(1) 查找** —— 当前 `entries.find` 线性扫描；压缩阈值是「500 上限 + 500 滞回」，所以数组实际可达 **1000 条**（第 1001 条才压缩）。1000 条以内线性扫描可接受，再大就该上双 Map
- **3.5 `known-chats` / `value-scores` 缓存** —— 面板轮询路径，收益中等
- **3.5 `chat/history` 的 `?debug=1` 门控**、`qunRoot(ns)` 透传
- **3.6 `Promise.race` 补 `clearTimeout`**、`appendGroupMember` 增量写 `memberNameCache`

### 测试

新增 27 个单测：`debounced-json`(6) / `hot-path-write`(8) / `msg-index-wal`(5) / `msg-content-hysteresis`(2) / `peer-serial-gate`(4) / `chat-ledger-name`(2)。
全量 864 passed / 3 failed（3 条为仓库原有 pre-existing）。


---

## Batch 4 审查修正补充（2026-12-10，Gemini 逐行核对 batch4-core/rest 切片）

> 施工前**必须先读这一节**。以下都是按当前 `main@137c4c5` 实测源码得出的结论，
> 与上面 Batch 4 计划表有冲突时，**以本节为准**（计划表是 PR #133 之前的行号与假设）。

### 一、8 个高危实现坑（动手前必须改方案）

#### 坑 1 · 4.1 `routeStreamFrame` **绝不能**为非流式会话懒建 `OutboundBuffer`

- `outbound.ts` L805–825：`onMessage` 一旦看到 `buffer && buffer.text.trim()` 就会直接走
  `buffer.flush()` → `sendRichOutbound`，**彻底绕开 `OutboundRouter.send()`**
  （里面还有 `webTurnSilent` / `gateSilenced` / `turnBlocks` / `adaptiveState` 等守卫）。
- 正确做法：
  1. 只有 `this.shouldStream(record)` **为真**（私聊 + 开流式 + 有 msgId），**且**非
     `silent`/`nothink`、非 `gateSilenced`、非 `webSilentThisTurn` 时，才在收到
     **`text-delta`** 时懒建 buffer（不要在 `attempt-start` 建，防纯工具步白建 writer）；
  2. 群聊/非流式会话在 `routeStreamFrame` 里**只**追踪 `streamAttempt` 和
     `streamSawText.add(agentId)`，**不建 buffer**，正文继续交给 `onMessage` 走 `this.send()`；
  3. `attempt-start` 必须排在 `if (!buffer)` **之前**更新 `streamAttempt`；发现重试
     （`cur !== undefined && cur !== delta.attemptId`）时，若旧 buffer 存在就 `cancel()`
     并按**对象引用**从 `this.buffers` 删除，等新 attempt 的 `text-delta` 自然新建干净 buffer；
  4. `onMessage` L824 兜底删 `this.buffers.delete(sessionId)` 前，若存在空 buffer 顺手
     `buffer.cancel()`，防空 `StreamingWriter` 挂起；
  5. `OutboundBuffer.flush()` 循环复查时注意：**`this.writer.finish()` 只能对同一个 writer 调一次**。
     若 `await this.writer.finish()` 期间又来新 chunk，下一轮必须**跳过 writer 直接静态发送**，
     不能再调一次 `finish()` 后因 `!shouldFallback` 把新 chunk 吞掉。

#### 坑 2 · 4.2 监听器回收别漏 `SessionManager.ensureGroupRules` 的 3 个根监听器 + bootstrap 2 处异步泄漏

- `bootstrap.ts` 挂在 `ctx`/`root` 上的是 **4 个**（`approval/request`、`user-questions/request`、
  `session/event`、`agent/assistant-stream`）；另有 **3 个**（`agent/created`、
  `agent/inbox/claimed`、`agent/pre-step`）挂在 `SessionManager.ensureGroupRules`（`session-manager.ts` L1737）
  的 `rootOf(this.ctx)` 上 —— `disposeAll()` 目前**根本没拆它们**，热重建一次就永久叠一套指向旧
  `SessionManager` 的僵尸监听器。
- `bootstrap.ts` L960–966 的 `expose:all` 12×5s 启动重试循环在 `dispose()` 后**不会停**；
  L985–1023 的 `runStartupHooks` 若在 dispose 之后跑完还会反向泄漏新钩子。
  两者都要接入 `disposed` 守卫（重试循环加可取消 timer；启动钩子完成后若已 disposed 立刻补一次
  `disposeStartupHooks`）。

#### 坑 3 · 4.2 `settings-changed` 串行锁的三个细节

- 不要在锁外算 `before = connSnapshot()`：改记录上次启动网关时的快照 `lastBootConnSnap`，
  在串行队列**内部**现读 `ownSettings` 比对；
- `await gatewayDispose()` 后、`await bootstrapGateway()` 后都要复查 `pluginDisposed`
  （若在 bootstrap 途中卸载，立刻补调 `gatewayDispose()` 防僵尸 WS）。

#### 坑 4 · 4.2 `debounceLayer` 改签名会破坏调用方

- `debounce.ts` L798 直接返回中间件函数；改返回 `{ middleware, dispose }` 会影响所有调用方和单测。
- 建议加**可选参数** `onDispose?: (fn: () => void) => void`（对齐 `bootstrapGateway` 的
  `hooks.onDisposer` 风格）；清理回调里摘 `INJECTORS`、清全部 `windows` timer、置 `disposed = true`。

#### 坑 5 · 4.2 `OutboundRouter` 的 `toolCalls` / `adaptiveState` 回收方式

- `outbound.ts` L232 的 `toolCalls` 是按 **`event.callId`** 索引的，不是 sessionKey。
  要回收必须先在 `ToolCallRecord` 里补存 `sessionKey`（和 `at`），才能在 `onTurnEnd` 按
  `record.sessionKey` 精确清理未闭合的 callId。
- `adaptiveState` 的被动回复 5 条配额**跨回合共享同一 msgId**，**不能**在 `onTurnEnd` 删除；
  改用 TTL（>10 分钟清理）+ 上限 500 封顶。

#### 坑 6 · 4.2 `getOrCreate` 的 `inflightCreates` 两个必踩竞态

1. 并发命中同一 inflight Promise 时，后来的调用方带着更新的 `replyTarget`（新 msgId），
   `await` 返回后必须刷新 `record.replyTarget` / `record.lastActivity`，否则丢最新被动回复锚点；
2. `forceNew: true` 与普通 `getOrCreate` 并发时：旧调用在 `await resume/create` 之后、
   写 `this.sessions.set(key, record)` **之前**必须核对 `sessionEpoch`；若已被 forceNew 换代，
   立刻 `cancel + dispose` 自己建出的句柄，避免旧档覆盖新档。

#### 坑 7 · 4.3 `StickerStore` / `StickerGate` 的 `dirty` 时序 + `GroupAdminClient` 401 竞态

- `sticker-store.ts` L325/342 与 `sticker-gate.ts` L187 都是**先置 `this.dirty = false` 再
  `writeFileSync`** —— 写盘失败会把脏标记永久吃掉（且 `StickerGate.flush()` 没清 `saveTimer`）。
  改原子写时必须**写盘成功后再置 dirty = false**，并把 `flushAllStickerStores()` 接到
  `bootstrap.ts dispose()`、`index.ts ctx.on('dispose')`、单例 `process.once('exit')`。
- `healExtensionMismatches()` 仅在**全量扫描 `errorCount === 0`** 时才落 `.ext-healed` 标记
  （否则半途读盘失败会让剩余坏名图永久跳过自愈）。
- `group-admin.ts` L150 `TokenCache.get` 也要补 `AbortSignal.timeout(10_000)` 与
  `res.json().catch(() => ({}))`（防 502 HTML 炸出 SyntaxError）；
  401 重试调 `tokens.invalidate` 时必须**比对 `expectedToken`**，防并发两个 401 里后到的
  把刚换好的新 token 清掉。
- `autoTagImage` 的并发信号量（1–2 路）+ 有界等待队列（上限 20，满了返回 `null` 留作
  `needsDescribe`）**下沉到 `sticker-tagger.ts` 内部** —— 一次管住 `sticker-capture.ts` 与
  `channel-tools.ts` 两处调用。

#### 坑 8 · 4.5 `compactLedgerFile` 顺序反了 + `memberNameCache` 异步指纹失配

- `chat-ledger.ts` L34 先 `readFileSync(file)`、L54 才 `closeFile(file)`，而
  `async-append.ts` L120 的 `s.end()` 是**异步**的 ⇒ 压缩既会**截掉刚写入流里还没刷盘的尾行**，
  又会在 Windows 上撞 `EBUSY`。
- 改法：`async-append.ts` 补 `closeFileAsync(file)`（`end()` 后等 `'close'` 事件）；
  `compactLedgerFile` 改为 先 `await closeFileAsync(file)`（按 file 防重入锁）→ 再
  `readFileSync` → 写唯一 `.tmp` → `rename`（若等待期间该 file 又被 `appendLine` 重开了流，
  放弃本轮替换、不丢数据）。
- `appendGroupMember` 增量更新 `memberNameCache` 时：底层是异步 WriteStream，文件
  `mtimeMs:size` 要几毫秒后才变 —— 若 `lookupGroupMemberName` 仍严格比对 `statSync`，
  下次查询会因指纹变了立刻推翻整表重读。改为 `dirty` / 短 TTL + `removeGroupMember` 主动删键 +
  每文件 index LRU 上限（5000 条）。

### 二、5 处「计划与现状偏差」（省工 / 防改错）

| 计划描述 | 当前 main 现状 | 实际要做的 |
|---|---|---|
| 4.3 `resolveOwnerDisplayName` 要加 openid:gid 单飞 | `inbound.ts` L1956–2007 **已有** `ownerNameInflight`，按 `oid` 单飞（`getUserInfo` 只依赖 oid，**按 oid 分桶更优**：5 群同醒只打 1 次 API） | 只补：回落 `manager?.mediaApi` + 失败改 **60s 短负缓存**（现为永久缓存 `{name:''}`）+ 清理 L1990 的 3s timer |
| 4.4 `/new` 要补 `forkWithTimeout(20s)` | `session.ts` L118/L145 **已包**；`session-manager.ts` L648–680 已有 `forkStartSessionId` 晚到丢弃保护 | 只补：`forkWithTimeout`（L61–66）在 `finally` 里 `clearTimeout` + `unref` + 吞掉超时后晚到 rejection |
| 4.3 `debounce.ts` L873 补 `lastInboundAt` | `outbound.ts` L942 用 `lastInboundAt > turnStartAt` 判断是否解除 `webTurnSilent` | **先决定语义**：入窗即更新 = QQ 群有人说话就允许回应；只更新 `replyTarget.msgId` = 真正派发后才解除。选一个再动手 |
| 4.2 `context-memo.ts` 改参数透传 | `session-manager.ts` L1980 有 `setMemoMaxItems(...)` | `appendMemo` 加可选 `maxItems?: number`（保留默认兜底），同步停用 `setMemoMaxItems`，并检查 `channel-tools.ts` 所有调用点把 `contextlessMemoMaxOf(sk) ?? config.contextMemoMaxItems ?? 20` 传进去 |
| 4.5 `client` 的 `qun/*` 前端调用点 | 刚 grep `qun-qr` 只命中 L6114 | 施工时本地全量 `grep -n "qun" client/qqbot-settings.js`，把 `qun/status|login|poll|members|kick|logout` 的拼参全部带上 `ns` |

### 三、行号漂移校准（施工前按当前 `main` 实测对齐）

| 任务 | 计划旧行号 | 当前 main 实测 |
|---|---|---|
| 4.2 `settings-host.js` `.bak-*` / `saveInstances` 双写 / `bindSessions` | 471, 1798-1799, 2496-2540 | **~523** / **~1773-1774** / **~2600+**（按函数名定位） |
| 4.3 `channel-tools.ts` `lookupId` / `list_stickers` | 774, 819-822 | L750–860 现为摘要槽位函数，表情包工具已整体后移（**按函数名定位**） |
| 4.3 `debounce.ts` 引用串挂 / `lastInboundAt` | 683-685, 845-852 | **L705–707** / **L867–874** |
| 4.3 `inbound.ts` `QUOTE_ATT_LINE_RE` | 1793, 1886-1928 | **L1769**（发送者前缀）& **L1872**（正则缺可选 `[发送者]` 前缀） |
| 4.3 `index.ts` `DSH_PROFILE` 错名 | 222 | **L232**（误写成 `DSH_PROFILE_NAME`，L172 才是 `DSH_PROFILE`） |
| 4.4 `outbound.ts` friendly 原始错误 warn | 961-970 | **L973–982**（L974 未按 `record.scope` 取 `effectiveErrorMode`） |
| 4.5 `Promise.race` 定时器 | 1145, 1222, 1988 | **L1145、L1222、L1988–1991**（`settings-host.js waitTurnIdle` 在 **~5665**） |

### 四、4.4 `GalleryPage` 分批展开的额外红线

- `client/qqbot-settings.js` L1694–1698 框选逻辑是直接拿 `gridRef.current.children` 的 DOM 下标
  索引 `items[i]` ⇒ 分批展开（`items.slice(0, showLimit)`）时，**「加载更多」按钮必须放在
  `gridRef` 容器外面**，否则最后一项下标越界/错位；切 `layer`/`untagged`/搜索词时要重置 `showLimit`。
- 顺手修的现成 Bug：① L1750 `onClick: load` 把 React 事件对象当 `quiet` 传入
  （点刷新吞报错且不清勾选）→ 改 `() => load(false)`；② L1748 & L1758 重复写两次 `className`；
  ③ `GroupAdminPanel` L1394 `useEffect(loadAccounts, [])` 缺 `[props.ns]` 依赖（切账号不刷新群列表）。

### 五、排期建议

- **4.6 拆出 1.13.52 单独做**：4.1–4.5 改动面已经够大；4.6 ① 动 `session-manager.ts` 的 pre-step
  遍历合并，单独小 PR + 完整 Write-Ahead 回归测试最稳。
  合并时只合并**裁剪之后**的 7 次只读遍历；`findByAgent` 缓存必须放在 `await next()` 之后。


---

## Batch 4 实施状态（2026-12-10，分支 `feat/batch4`）

### 已落地

| 计划项 | 状态 | 关键实现 |
|---|---|---|
| **4.1 流式复活** | ✅ | `routeStreamFrame` 在 **text-delta** 懒建 buffer（不在 attempt-start，防纯工具步白建 writer）；`streamableNow()` 四道守卫（silent/nothink、gateSilenced、webTurnSilent）；attempt-start **前置** + 重试按引用作废旧 buffer；`flush()` 原子取出 + 循环复查（不再吞新 chunk）+ writer 只 finish 一次；turn-end 清 `streamAttempt`；`streaming` **默认改 false** |
| **4.2 监听器回收** | ✅ 部分（见下方未做项） | bootstrap 4 个 `ctx/root` 监听器存 disposer 逆序清理；`expose:all` 重试循环加 `gatewayDisposed` 守卫 + 可取消等待；启动钩子跑完复查补清理；SessionManager 3 个根监听器用 `onHost()` 包装器 + `disposeAll` 逆序拆；`debounceLayer` 加可选 `onDispose`（不改返回值）；`getOrCreate` 加 `sessionEpoch` 晚到校验；`OutboundRouter` 回收 `toolCalls`（补 sessionKey）+ `adaptiveState`（TTL 10min / 上限 500） |
| **4.3 表情包/API 加固** | ✅ 部分（见下方未做项） | `dirty` 改写盘成功后清（store 2 处 + gate 1 处）；gate flush 先清 saveTimer；saveTimer unref；**新增 `flushAllStickerStores()`** 接 bootstrap+index dispose；`TokenCache` 10s 超时 + res.ok 检查 + json 兜底 + `invalidate(expected)`；`call()` 15s 超时 + 401/11244 自动重试一次；`auto-recall` 单槽缓存改 Map + `resolveProfileName`+`nsPathsOf`；`recall_keywords` 去硬编码 + **list 纯只读**（未传 `enable`/`muteSeconds` 时；传了就会写盘）；`autoTagImage` 下沉并发闸（2 路 + 队列 20） |
| **4.4 Token/面板** | ✅ 部分 | `/bot-model` 补 `stripMentions`；`/bot-help` 改用 `PLUGIN_VERSION`；`entry.js` 错字；GalleryPage 刷新按钮包一层（事件对象被当 quiet）；去掉重复 `className`；`loadAccounts` 补 `props.ns` 依赖 |
| **4.5 现成 Bug 收尾** | ✅ | `nodesS` 异常返回 `null`（防误解锁摘要）；`msg-history` groups.json 只读一次 + `c2c_` 切片；`Promise.race` 统一 `clearTimeout`（3 处 + waitTurnIdle）；`compactLedgerFile` 先关流再读（代次判据）+ `removeGroupMember` 同步删键；`qun/*` 全链路 ns 透传（含 qun-qr 不串号、前端 7 处）；known-chats/value-scores 缓存 + chat-history debug 门控 |

### 本轮审查后补修的（2026-12-10 第二轮）

PR #134 首轮被 CodeRabbit + 外部审查抓到 2 个阻断级 + 10 Major + 6 Minor，已全部修复：

| 级别 | 问题 | 修法 |
|---|---|---|
| **阻断** | `debounceLayer` 的 `onDispose` 写在 `return` **之后**（死代码）+ bootstrap 走单槽 `onDisposer`（会被覆盖） | 挪到 return 之前；改 `trackListener` 并进主 dispose |
| **阻断** | `getOrCreate` 四个并发竞态（普通调用反杀 `/new`、过期 forceNew 仍归档、误 cancel 活 agent、`lastSetupCtx` 跨群串台） | forceNew 轮换时推进代次并自任 entryEpoch；归档移到校验之后；只在安全时 cancel；被取代抛 `SESSION_SUPERSEDED` |
| Major | 流式绕过出站扩展（`rewrite`/`annihilate`/`transform` 全失效） | `hasActiveOutboundExtensions()` 为真 → 回落完整正文静态路径 |
| Major | `webTurnSilent` 中途解除静默 → 只发后缀 | `streamSkipped` 记下"本回合跳过过增量"，后续继续跳过 |
| Major | `OutboundBuffer` `flush` 期间被 `cancel` 仍降级静态发送 | 加 `cancelled` 标记，循环头与 `await` 后都检查 |
| Major | `reply_gate` 回合中途静默未取消已建 buffer | `gateSilenced` 置位时立刻 `cancel` 并按引用删 |
| Major | 非本实例 agent 泄漏 `streamAttempt`/`streamSawText` | `routeStreamFrame` 先验归属，查不到直接 return |
| Major | `res.json().catch(()=>({}))` 把超时吞成成功 | 改 `text()`；`call()` 包 try/catch 收敛成 `TIMEOUT`/`NETWORK_ERROR` |
| Major | 启动钩子跨代误杀（旧网关慢钩子拆掉新网关的） | `runStartupHooks` 带 `ownerToken`，`disposeStartupHooks` 按代过滤 |
| Major | `recall_keywords` 写回跨 profile 共享的旧文件 | 读写路径分离：读 legacy 兜底、写一律落 `paths.file` |
| Major | `sticker-store` 注释写了 `process.once('exit')` 但**没注册** | 模块级 `hookStickerExit()` 单例注册 + 原子写 + 写失败退避 |
| Major | dock 切账号不清 `qunLogged`/`qunGc`/`qunMembers` | `clearQunState()` + 异步回写前校验 ns |
| Major | `GroupAdminPanel` 切 `props.ns` 后 `gid` 仍是旧账号的 | `setGid('')` + `loadAccounts(true)` 强制选首群 + 第二 useEffect 加依赖 |
| Minor | `async-append` error 回调按**路径**删（会误删同路径新建的流） | 按**对象身份**删 + `appendGen` 代次判据 |
| Minor | `closeFileAsync` 超时被当成功 | 返回 `boolean`，`compactLedgerFile` 超时放弃本轮 |
| Minor | `stripMentions` 折叠模型名内部空格 | 改成只剥 mention 标记 |
| Minor | `raceWithTimeout`/`waitTurnIdle` 晚到 rejection | 进 `Promise.race` 前 `void p.catch(() => {})` |
| Minor | `sticker-tagger` 无 CLI 也要排队 | `resolvePlan()` 提前到排队之前 |
| Minor | `compactLedgerFile` 失败留 `.tmp-*` | 改用 `writeTextAtomic` |

新增 6 条单测：`debounce-dispose.test.ts`（3 例，死代码回归保护）、`group-admin-timeout.test.ts`（3 例，超时/断网收敛 + 正文超时不当成功）。


### 刻意未做（建议单独 PR）

- **4.4 ① 工具 schema 瘦身（30~40%）** —— 需要实测所有工具的 AI 调用成功率，且要严守手册 §1 铁律 9（保留全部防误判/静默成功红线说明）；一次改太多描述会静默降低工具调用准确率，**建议单独 PR + 逐工具回归**。
- **4.4 ② GalleryPage 搜索防抖 + reqSeqRef + 分批展开** —— 分批展开会让「加载更多」按钮与框选逻辑（按 `gridRef.children` 下标索引 `items[i]`）耦合，必须把按钮放容器外 + 切 layer/搜索词时重置 `showLimit`，风险中等，单独 PR 更稳。
- **4.6 ① pre-step 7 次 surface.nodes 遍历合并** —— 涉及 PR #130 的 Write-Ahead 时序，单独 PR + 完整回归。
- **4.6 ② msg-index 双 Map O(1)** —— 1000 条内线性扫描够用。
- **`extSeenCtx` 改 `WeakRef`**（`src/channel-tools.ts`）—— 仍是强引用 Map。
- **`QUOTE_ATT_LINE_RE` 引用附件正则**（`src/transport/inbound.ts:1872`）—— 仍是旧正则。
- **`index.ts` 的 `DSH_PROFILE_NAME`**（`:235`）—— 仍用旧变量名。
- **`settings-host.js` 的 `saveInstances` 双写 bug**（`if (Object.keys(kv).length) updates.push(...)` 后紧跟无条件 `updates.push(...)`）。
- **`index.ts` 的 `qqbot/settings-changed` 串行锁**。
- **`context-memo.ts` 的 `MAX_ITEMS` 参数化**（全局常量 → 参数透传）。
- **`bindSessions` 10 分钟 TTL**。

### 测试

新增 `src/transport/outbound-stream-v2.test.ts`（7 例）：v2+ 只发 text-delta 能开流 / silent·群聊·webTurnSilent 三种情况不建 buffer / 重试换 attempt 不丢新正文 / flush 期间新 chunk 补发 / cancel 后不再喂 writer。

全量 872 passed / 3 failed（3 条为仓库原有 pre-existing）。
