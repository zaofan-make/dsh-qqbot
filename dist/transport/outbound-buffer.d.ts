/**
 * OutboundBuffer — 出站文本缓冲
 *
 * 收集流式 chunk，流式优先投递（StreamingWriter），降级为静态发送。
 * 独立文件便于单测。
 */
import type { SessionRecord } from '../session/index.js';
import type { Logger, ReplyTarget } from '../types.js';
import { type OutboundCtx, type OutboundDecorations, type OutboundSessionModel } from '../features/ext-outbound.js';
/** QQ 流式会话（openStream 返回） */
export interface StreamSessionLike {
    update(content: string): Promise<unknown>;
    complete(): Promise<unknown>;
}
/** QQ Bot 发送接口 */
export interface QQBotSender {
    sendMarkdown(target: ReplyTarget, content: string): Promise<unknown>;
    /**
     * 纯文本消息（`msg_type=0`）。
     *
     * ★ 2026-11-20 主人实测（本条注释曾是错的，已纠正）：
     *   **LaTeX 只有走 markdown 通道（msg_type=2）才渲染**；
     *   走纯文本（`msg_type=0`）时 `$$\textcolor{#E74C3C}{\text{红}}$$` 会原样显示成源码。
     *
     *   ⇒ 正文含成对 `$…$` 时**不许**被降级到这条；
     *     出站降级判定见 `gateway/bootstrap.ts` 的 `hasMarkdownSyntax`（内含 `hasLatexPair`）。
     *
     * 可选：老宿主/SDK 未必暴露，没有就继续用 markdown。
     */
    sendText?(target: ReplyTarget, content: string): Promise<unknown>;
    /** 发送带内联按钮(keyboard)的 markdown 消息 —— 审批卡片/提问卡片用 */
    sendMarkdownWithKeyboard(target: ReplyTarget, content: string, keyboard: unknown): Promise<unknown>;
    /**
     * ★ 2026-12-19：发送带出站扩展装饰（`keyboard` / `suggest_prompt`）的消息。
     * 可选：未实现的旧 mock / 自定义 sender 自动回落 `sendMarkdownWithKeyboard` 或 `sendMarkdown`。
     */
    sendDecorated?(target: ReplyTarget, content: string, decorations: OutboundDecorations, signal?: AbortSignal): Promise<unknown>;
    /**
     * 发**图文卡片**（官方 20261021 新增 msg_type=8）。
     * `card` 形如 `{ type:'tuwen', content:{ title, description, url, pic_url } }`
     * （官方四个字段都必填：title 1-50 / description 1-200 / url、pic_url 必 https ≤1024）。
     */
    sendTuwenCard?(target: ReplyTarget, card: {
        type: 'tuwen';
        content: {
            title: string;
            description: string;
            url: string;
            pic_url: string;
        };
    }): Promise<unknown>;
    openStream(target: ReplyTarget): StreamSessionLike;
    /** 发送富媒体(图片/语音/视频/文件)；url/localPath 二选一；返回新消息 id(若可得) */
    sendMedia(target: ReplyTarget, kind: 'image' | 'video' | 'voice' | 'file', source: {
        url?: string;
        localPath?: string;
    }): Promise<{
        id?: string;
    }>;
    /** 撤本 bot 最近发给该 peer 的消息；成功返回 true */
    recallLast(target: ReplyTarget): Promise<boolean>;
    /** 撤本 bot 发给该 peer 的最近第 index 条(index=1 最近一条, 2 倒数第二条...)；成功返回 true */
    recallByIndex(target: ReplyTarget, index: number): Promise<boolean>;
    /** c2c 主动召回消息(官方 is_wakeup:true, 30天窗; 群聊目标应走 sendMarkdown)。2026-09-10 修跨会话 c2c 发送 */
    sendC2cWakeup(target: ReplyTarget, content: string): Promise<unknown>;
}
export declare function hasLatexFormula(text: string): boolean;
/**
 * 出站扩展的 hook 参数。
 *
 * ★ 2026-11-29：从 `sendRichOutbound` 的内联匿名类型抽出来（子代理复审 🟡-7）。
 *   原来 `outbound.ts` 的 `outboundHookFor()` 返回 `Record<string, unknown>`，
 *   对目标结构**零编译期约束** —— 把 `turnId` 拼成 `turnid`、或者用 `sessionId` 顶替
 *   都能编译通过，运行期扩展拿到空串，正好重演本 PR 要修的那类 bug。
 *
 * ⚠️ **故意不包含 `dataRoot`**：它的权威来源是"桶"（`runOutboundChain` 会合并
 *   `bucket.cfg.dataRoot`），而调用方传的 `opts` 在合并里**排在最后**、会覆盖桶值。
 *   谁要是往这里塞 `dataRoot`，就会把桶给的值盖掉 ⇒ 扩展的配置/`ctx.store` 落到
 *   与"装载位置"不一致的目录。**这里不含它，正是为了让那种写法编译报错。**
 */
export interface OutboundExtHook {
    enabled?: boolean;
    /**
     * ★ 2026-12-01：按**扩展名**跳过（`enabled:false` 是整条链关掉，粒度太粗）。
     *
     * 用途：turnEnd 提交时要防死循环（制造重发的那个扩展不能再看见自己），
     * 但**不能**因此把 `phase='send'` 那批扩展（TTS 摘标记、情绪按钮发卡）也一起关掉。
     * 详见 `RunOutboundOptions.skipExtensions`。
     */
    skipExtensions?: readonly string[];
    /**
     * ★ 2026-12-01：本次是"回合末改写结果的代发"。
     * 收集型扩展（缓存 + annihilate）见到它必须
  eturn next() 主动退让，
     * 见 `OutboundCtx.reattach` 与 `docs/extension-contract.md`。
     */
    reattach?: boolean;
    /** 本回合 id（同一回合的所有正文块共享） */
    turnId?: string;
    /** 本回合内第几个正文块（从 0 起）。⚠️ 按 msgId 分组计数，群友插话会重置，见 outbound.ts 注释 */
    chunkIndex?: number;
    /** 是否本回合最后一个正文块（默认 **false**；回合真正结束用 `phase === 'turnEnd'` 判断更准） */
    isLastChunk?: boolean;
    /** 这条出站是什么（默认 text） */
    kind?: 'text' | 'markdown' | 'media' | 'card' | 'forward' | 'other';
    /** 产生本条消息的宿主事件（默认 unknown） */
    source?: OutboundCtx['source'];
    /** 当前出站模式（passive 下"回合末汇总"类扩展应退让） */
    outboundMode?: string;
    /** 主人 openid 白名单 */
    owners?: string[];
    /** ★ 2026-12-19：当前会话实际生效的模型只读快照 */
    sessionModel?: OutboundSessionModel;
    /** 插件自己的 cordis Context（扩展的 kernel） */
    kernel?: unknown;
    /** 带 token 的官方 API 调用 */
    apiCall?: unknown;
    /** 插件 logger */
    logger?: Logger;
    appendWake?: (text: string) => unknown;
    appendInterject?: (text: string, opts?: {
        asOwner?: boolean;
        ownerOpenid?: string;
    }) => unknown;
    appendSilent?: (text: string) => unknown;
    /** 发送实例的表情包目录（按实例隔离每轮上限 perTurnMax 与库图判定，防止多账号回退到进程首个闸门） */
    stickerDataDir?: string;
    /** 可选发送截止时间戳（epoch ms）：若在目标串行队列排队结束后已过期，直接跳过本次发送（用于重启中断短超时提示） */
    deadlineAtMs?: number;
}
export declare function sendRichOutbound(bot: QQBotSender, target: ReplyTarget, text: string, limit: number, cwd: string | undefined, logError?: (msg: string) => void, resolveTarget?: () => ReplyTarget, 
/** 逐文本块目标(2026-09-10 主人定 passive 收尾): 传 (块序号i, 总块数total)=>ReplyTarget,
 *  用于「正文块>5 时第 6 块起转主动发送」; undefined=所有块用 resolveTarget/固定 target */
chunkTarget?: (i: number, total: number) => ReplyTarget, 
/** 每成功发出一个正文块后回调(2026-09-10 主人定 passive 收尾 A 方案): outbound.ts 用它统计
 *  「**同一个 msg_id 下**已发出几个正文块」, 回合结束时决定是否把最后一块复制一份主动补发。
 *  带上 target 是因为 QQ 的被动回复 5 条上限**按 msg_id 计** —— msg_id 一变(群友中途发言)
 *  配额即重置, 计数必须跟着归零, 否则会误补发(2026-09-10 主人指出)。 */
onBlockSent?: (text: string, target: ReplyTarget) => void, 
/** 引用短号查表(2026-09-13 主人定): 传短号(如 0913a) → 完整 msg_id; 台账见 transport/msg-index.ts */
refLookup?: (index: string) => string | undefined, 
/**
 * ★ 2026-11-07 主人要的：**正文被平台判违规时告知 AI**。
 *   每块发送失败都会回调 (`err`, `该块文本`)，由上层判断是不是"内容违规"并注入提示；
 *   这里只是把异常**吞掉继续发后续块**（原来一抛就整段中断，后面的正文也全丢了）。
 */
onSendError?: (err: unknown, text: string) => void, 
/**
 * ★★ 2026-10-16 主人定：**出站扩展链**的上下文（第六套扩展点 `.qqbot-extensions/outbound/`）★★
 *
 * 挂在这里的原因：`sendRichOutbound` 是**所有出站**（AI 正文 / 媒体段 / 卡片文本）的必经之路，
 * 出站扩展才有机会"改正文、消灭这条、额外补发媒体"。
 *
 * 缺省（不传）也**照跑链** —— 扩展可能只想按文本/会话判断；`enabled:false` 才是显式关闭
 * （给内部回环调用用，避免"自己发的又被自己拦"）。
 */
extHook?: OutboundExtHook): Promise<void>;
export declare class OutboundBuffer {
    private readonly record;
    private readonly bot;
    private readonly limit;
    private readonly logger;
    private readonly cwd;
    private readonly resolveTarget?;
    /** 逐文本块目标(2026-09-10 passive 收尾; 正文块>5 第6块起转主动) */
    private readonly chunkTarget?;
    /** 每成功发出一个正文块后回调(见 sendRichOutbound 同名参数) */
    private readonly onBlockSent?;
    /** 引用短号查表(见 sendRichOutbound 同名参数; 2026-09-13 主人定) */
    private readonly refLookup?;
    /**
     * 出站正文清洗（issue #72）。
     *
     * ⚠️ 2026-11-19 审查抓到的缺口：缓冲区**直接**调 `sendRichOutbound`，
     *    绕过了 `OutboundRouter.send()` 里那道清洗 ⇒ 时间头照样漏出去（实测确认）。
     *    所以这里要再来一次。
     *
     * 局限：**流式（StreamingWriter）那条路修不了** —— 它是增量 update，
     * 分块到达时时间头可能被切成两半，逐块清洗会把正文切坏。
     * 好在流式只在 c2c + 有 msgId 时开，群里走的是下面这条静态路径。
     */
    private readonly stripFn?;
    /**
     * ★ 2026-11-24（CodeRabbit #87）：回退路径也要带出站扩展的 caps
     *   （appendWake / appendSilent / apiCall）—— 否则流式降级后扩展 `annihilate()` 掉正文，
     *   依然没法通知模型，跟 send() 路径行为不一致。
     */
    private readonly extCaps?;
    /**
     * ★ 4.1（第三版修正）：内容违规通知回调。
     *
     * 为什么必须有：v2 入口开流失败后会走到 `flush()` 的**静态降级**分支，
     * 而 `sendRichOutbound()` 会吞掉发送异常并调可选的 `onSendError`。
     * 原来这里传 `undefined` ⇒ agent 收不到通知，也没有既有的改写重发机会。
     * 同一条 v2 消息在改动前走 `OutboundRouter.send()` 时是传 `onSendErrorFor(record)` 的。
     *
     * 放参数末尾 = 不破坏现有单测的调用顺序。
     */
    private readonly onSendError?;
    private buffer;
    /** 可能是 `[MEDIA:` 前缀的尾巴（还没确认是不是媒体标记） */
    private pendingTail;
    /** 正在收集 `[MEDIA:...]` */
    private inMedia;
    /** `inMedia` 期间累积的内容 */
    private mediaBuf;
    /** ★ 4.1（第四版修正）：媒体标记的闭合符（`]` 或 `>`） */
    private mediaClose;
    /** 方括号配对深度（`C:\pics\[旅行]\a.png` 不提前截断） */
    private mediaDepth;
    /** 已收集的完整媒体段（流式成功后单独补发） */
    private readonly mediaSegments;
    /** 是否真的向 writer 喂过**非空**内容（纯媒体消息要跳过 finish，走静态路径） */
    private writerFed;
    /**
     * ★★ 4.1（第十六版修正）：**流式路径的 [RECALL] 状态** ——
     *   撤回指令原来只在 `sendRichOutbound`（静态）里处理，流式成功后不再走静态
     *   ⇒ `[RECALL]` 会原样显示在聊天里、而且不会撤回。
     *   这里在喂 writer 前把它剥掉并收集序号，`flush()` 里（确认流式成功）统一执行一次。
     */
    private recallPending;
    private pendingRecalls;
    /** 缓冲过大只告警一次（见 append 的注释） */
    private warnedBig;
    private flushing;
    /**
     * ★ 4.1：`StreamingWriter.finish()` **只能调一次**。
     *   finish 之后再来的 chunk 走不了流式（流已终结），必须改走静态发送 ——
     *   原来每次都调 `finish()`，第二次会拿到 `!shouldFallback` 然后**把新 chunk 吞掉**。
     */
    private writerFinished;
    /**
     * ★★ 4.1（第二版修正）：已被 `cancel()` 中止。
     *   `flush()` 在 `await this.writer.finish()` 期间可能被 cancel —— 那时 writer 降级标志变真，
     *   会继续走到下面的 `sendRichOutbound(pending)` 把**已取消的正文**发出去。
     */
    private cancelled;
    private readonly writer;
    constructor(record: SessionRecord, bot: QQBotSender, limit: number, logger: Logger, streamingEnabled: boolean, cwd?: string | undefined, resolveTarget?: (() => ReplyTarget) | undefined, 
    /** 逐文本块目标(2026-09-10 passive 收尾; 正文块>5 第6块起转主动) */
    chunkTarget?: ((i: number, total: number) => ReplyTarget) | undefined, 
    /** 每成功发出一个正文块后回调(见 sendRichOutbound 同名参数) */
    onBlockSent?: ((text: string, target: ReplyTarget) => void) | undefined, 
    /** 引用短号查表(见 sendRichOutbound 同名参数; 2026-09-13 主人定) */
    refLookup?: ((index: string) => string | undefined) | undefined, 
    /**
     * 出站正文清洗（issue #72）。
     *
     * ⚠️ 2026-11-19 审查抓到的缺口：缓冲区**直接**调 `sendRichOutbound`，
     *    绕过了 `OutboundRouter.send()` 里那道清洗 ⇒ 时间头照样漏出去（实测确认）。
     *    所以这里要再来一次。
     *
     * 局限：**流式（StreamingWriter）那条路修不了** —— 它是增量 update，
     * 分块到达时时间头可能被切成两半，逐块清洗会把正文切坏。
     * 好在流式只在 c2c + 有 msgId 时开，群里走的是下面这条静态路径。
     */
    stripFn?: ((text: string) => string) | undefined, 
    /**
     * ★ 2026-11-24（CodeRabbit #87）：回退路径也要带出站扩展的 caps
     *   （appendWake / appendSilent / apiCall）—— 否则流式降级后扩展 `annihilate()` 掉正文，
     *   依然没法通知模型，跟 send() 路径行为不一致。
     */
    extCaps?: Parameters<typeof sendRichOutbound>[11], 
    /**
     * ★ 4.1（第三版修正）：内容违规通知回调。
     *
     * 为什么必须有：v2 入口开流失败后会走到 `flush()` 的**静态降级**分支，
     * 而 `sendRichOutbound()` 会吞掉发送异常并调可选的 `onSendError`。
     * 原来这里传 `undefined` ⇒ agent 收不到通知，也没有既有的改写重发机会。
     * 同一条 v2 消息在改动前走 `OutboundRouter.send()` 时是传 `onSendErrorFor(record)` 的。
     *
     * 放参数末尾 = 不破坏现有单测的调用顺序。
     */
    onSendError?: ((err: unknown) => void) | undefined);
    /**
     * 追加文本增量。
     *
     * 2026-11-12 性能观察：`flush()` 是串行的（`flushing` 锁），发送慢时这段时间新到的
     * 增量会全部堆在 `buffer` 里。正常情况只有几 KB，但极端情况（QQ 端卡住 + AI 狂输出）
     * 可能涨到几 MB，再一次性 `chunkMarkdownText` 会有明显 GC 停顿。
     * 这里**只加可见性、不丢内容**：超过阈值打一条 warn（便于事后从日志确认"是不是堆积了"）。
     * 真正的背压应该在 AI 侧（流式输出本身就受限于上一个 flush），不在传输层做丢弃。
     */
    append(text: string): void;
    /**
     * ★★ 4.1（第四版修正）：把增量喂给 writer，但**跳过媒体指令**。
     *
     * 支持两种写法（与 `rich-media.ts` 的静态解析器同口径）：
     *   · `[MEDIA:kind|src]` —— 闭合符 `]`，路径里的方括号**按配对计数**（`C:\pics\[旅行]\a.png` 不提前截断）
     *   · `<MEDIA:kind|src>` —— 闭合符 `>`（`normalizeMediaMarkers` 会把它转成方括号版）
     *
     * 三态处理：
     *   · `normal`：正常喂；末尾若是前缀的**一部分**（`[`、`[M`…`[MEDIA`），暂存到 `pendingTail` 等下一个 delta；
     *   · `inMedia`：收集到闭合为止；闭合后用 `isExactMediaMarker()` **二次校验** ——
     *     真能解析成媒体的收进 `mediaSegments`，否则（无真实路径的格式说明）当普通文本流出去；
     *   · 遇到换行 / 超过 2048 字仍未闭合 → 立刻中止，把 `mediaBuf` 当普通文本喂出去
     *     （防止未闭合的说明文字吞掉下一行真正的媒体指令）。
     */
    /**
     * ★★ 4.1（第十七版修正）：**统一出口**：先剥 `[RECALL]`、再喂 writer。
     *
     * 为什么要挪到这里：上一版在 `feedWriterFiltered` **入口**就剥，
     *   于是它跑在媒体状态机**之前**，带来两个错：
     *     ① `[MEDIA:image|/tmp/[RECALL]/a.png]` 这种**路径里含** `[RECALL]` 的合法标记被误剥；
     *     ② `说明 [MEDIA:image|/tmp/[RE` 在 flush 时 `recallPending` 被吐在 `mediaBuf` 前面，
     *        正文变成逆序 `说明 [RE[MEDIA:image|/tmp/`。
     *   现在只有"确认要输出普通正文"时才走这里，媒体路径不经过它。
     */
    private emitText;
    /**
     * ★ 4.1（第十七版修正）：把暂存的 `[RECALL` 残段**立刻**当普通正文吐出去。
     *
     * 只在"接下来要进入媒体状态"时调用：`[` / `<` 绝不可能续接 `[RECALL`，
     *   所以这一刻它已经确定不是撤回指令，先吐出去才能保住正文顺序。
     */
    /**
     * ★★ 4.1（第十七版修正）：执行收集到的撤回指令（返回"确实执行过"）。
     *
     * 时序要求：**必须在 `writer.finish()` 之前调用** —— 否则新消息已登记进 `sentByPeer`，
     *   `recallLast()` 会把刚发出的这条自己撤掉。
     *
     * 统一走 `recallByIndex(tgt, n)`（`n=1` 时与 `recallLast` 等价），与静态路径同口径。
     */
    private runPendingRecalls;
    private flushRecallPending;
    /**
     * ★★ 4.1（第十六版修正）：**流式路径的 `[RECALL]` 过滤器**。
     *
     * 撤回指令的静态处理在 `sendRichOutbound` 里（`collectRecallIndices`），
     *   但流式成功后**不再走静态** ⇒ `[RECALL]` 会原样出现在聊天里、也不撤回。
     *   这里在喂 writer 之前把它剥掉、收集序号，等 `flush()` 确认流式成功后再统一执行一次。
     *
     * 跨 delta 支持：`[RE` + `CALL]` 这种也认（未完成的候选暂存在 `recallPending`）。
     * 纯文本 `[RECALL]` 讲解（例如"用 [RECALL] 可以撤回"）也照样会被当指令执行 ——
     *   这与静态路径的历史行为一致，不在这里另做区分。
     */
    private stripRecall;
    private feedWriterFiltered;
    /** 获取当前累积文本 */
    get text(): string;
    /**
     * 发送所有累积文本：流式优先，降级静态。
     *
     * ★★ 4.1 重写（评审「坑 1」第 5 点）：原来 `finally { this.buffer = '' }` 会连
     *   **`await` 期间新 append 进来的 chunk 一起清掉**（发送慢时必然丢正文）。
     *   现在改成：
     *     ① 开头**原子取出**当前 buffer（发送期间新来的进新的 buffer）；
     *     ② `writer.finish()` 只调一次（`writerFinished`）；
     *     ③ 发送完**复查** buffer，非空就继续刷下一批。
     */
    flush(): Promise<void>;
    /** 取消（异常/丢弃），中止流式并清空缓冲 */
    cancel(): void;
}
//# sourceMappingURL=outbound-buffer.d.ts.map