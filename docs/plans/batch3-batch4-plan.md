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
- **改为 append-only JSONL + 滞回压缩**：短号分配只 `appendFileSync` 一行极小的 `{i,id,t}`（不新建临时文件、不整表重序列化）；满 `MSG_INDEX_MAX + 500` 时再防抖原子压缩一次——同时满足「不卡盘」和「崩溃不丢映射」。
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
- **入站图片预检**：① 优先复用 `mwState.downloadedFiles` 已落盘文件（按 `filename` 匹配 `localPath`，直接读盘算 sha1），连第一遍 `fetchImageBuffer` 都省；② 预检只抓 `_imgUrls[0]`，下游要按 `url` 核对（存 `Map<url,{buf,sha1}>`）防多图错配；③ 预检是 `!_first && !lookupImagePath(...)` 时才跑——预检未产出时必须保留原兜底路径。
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
