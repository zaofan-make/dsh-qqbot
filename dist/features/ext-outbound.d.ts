import type { Logger } from '../types.js';
import { type ChannelInfo, type ChannelInfoOrProvider } from './channel-capabilities.js';
export declare const EXT_OUTBOUND_SUBDIR = "outbound";
/** 其他扩展取"出站操控器"的全局键（Symbol.for ⇒ 跨模块实例单例，同 ext-inbound 的 HANDLER_KEY 手法） */
export declare const OUTBOUND_API_KEY: unique symbol;
/** 一条待发送内容 */
export interface OutboundMessage {
    text: string;
    kind: OutboundCtx['kind'];
    source: OutboundCtx['source'];
}
/** QQ 单聊自动建议项（官方 API v2：单条最多 3 项，每项最多 20 汉字、不能为空） */
export interface SuggestPromptItem {
    text: string;
}
/**
 * ★ 2026-12-19：出站消息附加装饰（一等公民，替代扩展自行 apiCall + annihilate 的绕路方案）。
 *
 * 多个扩展可在同一条出站链里协作挂载不同字段（例如 A 挂 keyboard，B 挂 suggestPrompt），
 * 由宿主在最终正文块统一合并发送并负责分块、被动→主动降级、纯文本兜底与 `onSent` 回执。
 */
export interface OutboundDecorations {
    /** QQ 内联按钮键盘对象（对应官方 `keyboard` 字段，群聊/私聊均支持） */
    keyboard?: unknown;
    /** QQ 自动建议气泡（对应官方 `suggest_prompt` 字段，仅私聊 c2c 生效，最多 3 条） */
    suggestPrompt?: SuggestPromptItem[];
}
/** 当前会话生效模型只读快照（省去扩展翻私有 globalThis.__qqbotManagers） */
export interface OutboundSessionModel {
    provider: string;
    model: string;
    effort?: string;
}
/** 同步内容变换；返回一条、多条或 null/[] */
export type OutboundTransform = (message: Readonly<OutboundMessage>) => OutboundMessage | OutboundMessage[] | null;
/** 一次出站的载体（正文 + 元信息），扩展可读写 `text` */
export interface OutboundCtx {
    /** 本条出站正文（扩展可读；改它请用 rewrite()） */
    text: string;
    /** 解析后的段（rich-media.parseOutbound 的结果；拿不到时是空数组） */
    segments: unknown[];
    /** 这条出站是什么 */
    kind: 'text' | 'markdown' | 'media' | 'card' | 'forward' | 'other';
    /** 产生本条消息的宿主事件 */
    source: 'assistant/message' | 'tool/call' | 'tool/result' | 'turn/end' | 'unknown';
    /** 回复目标（被动回复优先靠它自带的 msgId；targetId 与 peerId 自动互通） */
    target: {
        scope?: string;
        peerId?: string;
        targetId?: string;
        msgId?: string;
        eventId?: string;
    } | null;
    /** ★ 2026-11-29：当前出站模式。**`passive` 下"回合末汇总"类扩展应主动退让**（见 RunOutboundOptions 注释） */
    outboundMode: string;
    /** 本回合 id（同一回合的所有正文块共享；没有回合概念时是空串） */
    turnId: string;
    /** 本回合内的第几个正文块（从 0 起） */
    chunkIndex: number;
    /**
     * **是否本回合最后一个正文块**。
     *
     * ⚠️ 2026-11-30 契约修正：**不要用它做「只在最后一块动手」的开关** —— 该值恒为 `false`。
     *
     * 背景：`transport/outbound.ts` 的 `outboundHookFor()` **不传**这个字段
     * （那里也写着「普通块在发送那一刻无法知道后面还有没有，硬给只会误导」），
     * 而 `makeOutboundCtx()` 从 1.13.29 起把它改成了 `opts.isLastChunk === true`
     * ⇒ 不传就是 `false`。于是任何 `if (ctx.isLastChunk === false) return next()` 的扩展
     * **永远在第一条就退出**（实测：一个真实扩展因此整条链路失效）。
     *
     * 想做「回合最后一次」请判 `ctx.phase === 'turnEnd'`（那条路径显式传 `isLastChunk: true`）。
     * 本字段保留只为兼容 turnEnd 路径的旧写法。
     */
    isLastChunk: boolean;
    /**
     * ★ 2026-11-29：**本条出站是否已被消灭**（只读）。
     *
     * 在 `await next()` **之后**读它，就能知道"下游扩展有没有把这条杀掉"。
     * 典型场景：一个扩展先 `rewrite()` 了新内容、又把原内容从自己的缓存里删了，
     * 结果被下游 `annihilate`。**知道它之后该怎么办，由扩展自己决定** —— 注意"放回去"是个坑：
     * 暂存若在 kill 后放回，而它只增不减、时间戳又被新块刷新，就会**跨回合累积**（实测会越滚越长）。
     * 实务上建议直接丢弃：下游说别发，那就别发。
     */
    readonly killed: boolean;
    /** 被消灭的原因（未消灭时是空串） */
    readonly reason: string;
    /** ★ 当前渠道信息与运行时能力（按平台分支请读 `channel.platform`，按能力分支请用 `channel.has(...)` / `channel.capabilities`） */
    readonly channel: ChannelInfo;
    /** ★ 2026-12-19：出站链超时中止信号（到达宿主硬超时预算时自动 abort，扩展可直接传给 fetch） */
    readonly signal?: AbortSignal;
    /** ★ 2026-12-19：本次出站链截止时间戳（ms，与 signal 配套） */
    readonly deadlineMs?: number;
    /** ★ 2026-12-19：当前回合是否处于静默态（如 webTurnSilent；静默态下 ctx.send/sendMedia 等外发动作会被拦） */
    readonly silenced?: boolean;
    /** ★ 2026-12-19：当前会话实际生效的模型只读快照（拿不到时为 undefined） */
    readonly sessionModel?: Readonly<OutboundSessionModel>;
    /** ★ 2026-12-19：本条出站已挂载的装饰（keyboard / suggestPrompt，只读快照） */
    readonly decorations?: Readonly<OutboundDecorations>;
    /** 当前发送器（发媒体/文本用） */
    sender: unknown;
    /** 数据根 */
    dataRoot: string;
    /** 主人 openid 白名单 */
    owners: string[];
    /** 带 token 的官方 API 调用 */
    apiCall?: unknown;
    /** 插件自己的 cordis Context（能力包里的 kernel） */
    kernel?: unknown;
    /** 插件 logger */
    logger: Logger;
    /** 改写本条出站正文；返回 false = 已经消灭了（改也没意义） */
    rewrite(newText: string): boolean;
    /** 登记同步内容变换（仅 send 阶段） */
    transform(fn: OutboundTransform): boolean;
    /** 消灭本条出站（**之后不要调 next()**，否则引擎会记 warn）；返回 false = 已熔断/被拒 */
    annihilate(reason: string): boolean;
    /**
     * ★ 2026-12-19：为最终发送的正文挂载 QQ 内联按钮键盘（`keyboard`），不阻断下游扩展。
     * 传 `null`/`undefined` 可清除已挂载的键盘；仅 `send` 阶段且未消灭/未超时时生效。
     */
    setKeyboard?(keyboard: unknown | null): boolean;
    /**
     * ★ 2026-12-19：为最终发送的私聊正文挂载 QQ 自动建议气泡（`suggest_prompt`，≤3 条、每条 ≤20 字符）。
     * 接受字符串数组或 `{ text }[]`；传 `null`/空数组可清除；群聊会在发送层自动忽略不报错。
     */
    setSuggestPrompt?(items: ReadonlyArray<string | SuggestPromptItem> | null): boolean;
    /**
     * ★ 2026-12-19：读取本扩展在设置面板保存的配置（`{dataRoot}/.qqbot-extensions/.state/ext-config/<文件id>.json`）。
     * 文件不存在或损坏时安全回落 `defaults`；绝不抛出。
     */
    getConfig?<T extends Record<string, unknown> = Record<string, unknown>>(defaults?: T): T;
    /**
     * ★★ 2026-10-16 主人定的架构：**丢后台** ★★
     *
     * 出站链与"正文发送"唯一的联系就是**读一眼内容**；任何"选图/算分/发媒体"这类重活
     * **一律丢到后台独立跑**，绝不 await、绝不阻塞正文 —— 正文该多快就多快，
     * 图片是**事后补发**的（走 `ctx.sendMedia` 的"先被动后主动"独立通道）。
     *
     * 用法（扩展里）：
     * ```js
     * ctx.background(async () => {
     *   const kw = await 选图耗时逻辑(ctx.text);
     *   await ctx.sendMedia({ path });
     * });
     * return next();     // ← 立刻放行正文，不等上面跑完
     * ```
     */
    /**
     * ★★ 2026-10-16：**这一趟是哪个阶段**（主人实测指出：一段回复有多段正文，
     *   每段都各走一次 `sendRichOutbound` ⇒ "第一段"根本不是回合最后一块）★★
     *   · `'send'`    = 正文**发送前**（挂载点在 `sendRichOutbound` 入口）—— 只做**改写/消灭**
     *                   这类必须同步生效的事；**配图不要放这里**。
     *   · `'turnEnd'` = **回合真正结束**（挂载点在 `outbound.ts` 的 `turn/end`：flush 之后、
     *                   与 passive 收尾同一时机）—— 这里 `text` 就是 `turnBlocks.last`，
     *                   **是这一回合权威的最后一块正文**，且正文早发完了，配图随便慢。
     */
    phase: 'send' | 'turnEnd';
    /**
     * ★★ 2026-12-01（CodeRabbit #118 Major）：**这是"回合末改写结果的代发"，不是新的正文块**。
     *
     * ## 收集型扩展必须据此退让
     *
     * `turnEnd` 里某扩展 `rewrite()` 出完整正文后，内核会把它**重新走一遍出站链**发出去
     * （这样 `[MEDIA:]`、分块、引用短号才正常）。这一趟 `reattach === true`。
     *
     * 为什么必须有这个标记：光靠"跳过刚改写过的那个扩展"挡不住**多个收集型扩展**。
     * 实机反例（CodeRabbit 构造并验证）：
     *   · `collect-a` 在 send 阶段缓存 + `annihilate()` ⇒ **链终止，`collect-b` 根本没跑**；
     *   · turnEnd 时只有 `collect-a` 有缓存、只有它 `rewrite()` ⇒ `rewrittenBy = ['collect-a']`；
     *   · 重发那趟跳过了 `collect-a`，但 `collect-b` **是第一次见到正文** ⇒ 它又缓存 + 消灭
     *     ⇒ 用户收不到本回合正文，缓存还会带进下一回合。
     *
     * ## 怎么用（契约，`docs/extension-contract.md` 有同款说明）
     *
     * 如果你的扩展属于"**把正文收走、等回合末再补发**"那一类（缓存 + `annihilate`），
     * 在 `send` 分支开头加一行：
     *
     * ```js
     * if (ctx.reattach) return next();   // 这是别人回合末的产物，别再收一遍
     * ```
     *
     * 只做"改写/发媒体"的扩展（TTS 摘标记、情绪按钮发卡）**不用管它**，照常处理即可。
     */
    reattach?: boolean;
    background(task: () => unknown): void;
    /** 额外发一条媒体（**先被动后主动**）；返回是否成功 */
    sendMedia(input: {
        path?: string;
        url?: string;
        text?: string;
    }): Promise<boolean>;
    /** 额外发一条文本（**先被动后主动**）；返回是否成功 */
    /**
     * 发一条文本（先被动后主动）。要纯文本语义（不走 markdown）请用 `emit`，或传 `preferText: true`
     *
     * ★ issue #135：默认 **不跑出站链**（防递归 —— 链里的扩展自己再调 send 会无限套娃）。
     *   拆条补发想让下游扩展继续处理时，传 `runChain: true`：
     *   · 会自动跳过调用方自己（`skipExtensions` 可再追加）；
     *   · 用 AsyncLocalStorage 记重入深度，超过 {@link RUN_CHAIN_DEPTH_LIMIT} 层直接放弃；
     *   · 跑完链后按 `parseOutbound` 拆段，媒体段走 `sender.sendMedia`、文本段走原通道
     *     （`sendViaOutboundChannel` 本身只发文本，不认 `[MEDIA:]`）。
     */
    send(text: string, opts?: {
        adaptive?: boolean;
        preferText?: boolean;
        /** 是否让正文再过一遍出站链（默认 false，保持旧行为） */
        runChain?: boolean;
        /** 额外跳过的扩展名（`runChain` 时生效；调用方自己总会被跳过） */
        skipExtensions?: readonly string[];
    }): Promise<boolean>;
    /** 审计/诊断一行（走 logger.debug + 落盘审计，最坏也只是丢日志，绝不抛） */
    note(msg: string): void;
    /** 发一条**纯文本**（优先 sendText，宿主没有就降级 markdown）。⚠️ 出站版**不支持** `emit(text, at)` 的 @ 参数 */
    emit?: (text: string) => unknown;
    markdown?: (text: string) => unknown;
    /** 发图：`image(url)` 或 `image({url}|{localPath})`（与 media 同口径判 url/本地路径） */
    image?: (src: string | {
        url?: string;
        localPath?: string;
    }) => unknown;
    media?: (kind: string, source: string, text?: string) => unknown;
    /**
     * 出站扩展的 KV。**兼容两种写法**（子代理审查 M1：此前只实现 keyed 形态，
     * 照文档写 `save(obj)` 会把 key 存成 "[object Object]" 并静默返回 true）：
     * - `load()` → 整对象；`load('k')` → 单键
     * - `save(obj)` → 整表覆盖；`save('k', v)` → 单键
     *
     * 按扩展名分文件（`outbound-<name>.json`）；坏文件不会被当成空表覆盖（读失败 → 写入返回 false）。
     */
    store?: {
        load: (k?: string) => unknown;
        save: (k: string | Record<string, unknown>, v?: unknown) => boolean;
    };
    identity?: {
        user?: unknown;
        owners?: string[];
        peer?: unknown;
    };
    api?: (path: string) => Promise<unknown>;
    appendSilent?: (text: string) => unknown;
    /**
     * 唤醒模型处理一条新消息（走正常回合，dsh 会先补人设）。
     *
     * ★ 2026-11-24（社区补丁 Bemly/dsh-plug 指出）：这个能力类型里早就有，但 `makeOutboundCtx`
     *   从来没挂上 ⇒ 扩展里 `typeof ctx.appendWake === 'function'` 恒为 false，
     *   `annihilate()` 掉正文后**无法告知模型**，消息静默蒸发、turn/end 还报 completed。
     *   现在由挂载点喂进来；拿不到就是 undefined，调用方自己判空。
     */
    appendWake?: (text: string) => Promise<boolean>;
    /**
     * ★ 2026-12-18：当前回合即时插话反馈（优先 `agent.steer` → 忙时 `agent.inject` → 空闲退回 `appendWake`）。
     * 适合出站拦截/风格校验后立刻在当前回合下一步告知模型重写，不必等整回合结束后再开下一轮。
     * 可选传 `{ asOwner: true, ownerOpenid? }` 按主人白名单赋予本回合主人身份（默认 `false`）。
     */
    appendInterject?: (text: string, opts?: {
        asOwner?: boolean;
        ownerOpenid?: string;
    }) => Promise<boolean>;
}
/** 出站中间件签名：与 inbound 的 `(ctx, next)` 对称 */
export type OutboundMiddleware = (ctx: OutboundCtx, next: () => Promise<void>) => unknown;
/** 一个已装载的出站扩展 */
/** 一次出站的结果（给扩展的 `onSent`） */
export interface OutboundSentResult {
    /** 是否至少有一个块发成功 */
    ok: boolean;
    /** 最终发出去的正文（可能被扩展改写过） */
    text: string;
    /** 目标 */
    target?: unknown;
    /** 失败原因（ok=false 时有） */
    error?: string;
    /** 发失败的块数 */
    failedBlocks: number;
    /**
     * ★ 2026-12-01（子代理 B2）：本次被 `skipExtensions` 跳过的扩展名。
     *
     * 放进 result 而不是只靠 `notifyOutboundSent` 的第三个形参：
     * 它现在有两处调用点，但将来任何新路径（第三方、内部重构）直接调它都会
     * **静默退回"不过滤"**（`Array.isArray(skip) ? skip : []` 是 fail-open）。
     * 放在结果对象里 ——「谁发起的就由谁带上」，调用点漏传也不会错。
     */
    skipped?: readonly string[];
    /** 被杀（扩展 annihilate）时为 true，此时 ok=false */
    killed: boolean;
}
export interface OutboundExtension {
    /** 文件名（含扩展名） */
    file: string;
    /** 绝对路径 */
    path: string;
    /** 展示名：模块导出的 `name` 优先，否则去扩展名的文件名 */
    name: string;
    /** ★ 2026-12-19：可选执行顺序（数字越小越先执行，默认 0；同值保持原有文件名稳定顺序） */
    order?: number;
    /** 中间件 */
    middleware: OutboundMiddleware;
    /** 可选：`dispose()` */
    dispose?: () => unknown;
    /**
     * 可选：**发送结果回执**（2026-11-11 新增）。
     * 出站链跑完、消息真的发出去之后调用，告诉扩展"这条到底发成了没有"。
     * 以前扩展只能看到"链内抛错"，看不到 transport 的最终结果（外部作者实测上报过）。
     */
    onSent?: (result: OutboundSentResult) => unknown;
}
/** 一次装载的汇总 */
export interface OutboundLoadResult {
    total: number;
    skipped: number;
    /** 按 order 升序（默认 0，同值保持文件名稳定顺序；直接交给 runOutboundChain） */
    middleware: OutboundMiddleware[];
    extensions: OutboundExtension[];
    files: string[];
    /**
     * 本次**命中 ESM 缓存**、模块没重新执行的文件（URL 与上次相同）。
     *
     * ★ CodeRabbit #80（第 3 轮）：思考回调清理后要不要恢复，全看这个 ——
     *   命中缓存 ⇒ 模块里那句 `onDelta(...)` 没再执行 ⇒ 得把旧回调放回去；
     *   没命中（文件改了）⇒ 以新模块的注册结果为准，**不恢复**（用户可能就是想删掉注册）。
     */
    cachedPaths: string[];
    /** 本次扫到的全部扩展文件（绝对路径；用来判断"哪些文件这次根本没装载"，例如被停用） */
    scannedPaths: string[];
}
export interface LoadOutboundOptions {
    dataRoot: string;
    logger: Logger;
    /** ★ 2026-12-19：由 reloadExtOutbound 传入清理前快照中的思考回调归属集合（`${dataRoot}#${abs}`） */
    activeReasoningOwners?: ReadonlySet<string>;
}
/** 跑链的入参（除正文外都可缺，缺了对应能力降级） */
export interface RunOutboundOptions {
    /** ★ 2026-12-01：本次是"回合末改写结果的代发"（见 OutboundCtx.reattach） */
    reattach?: boolean;
    /**
     * ★ 2026-12-01：按**扩展名**跳过（不是整条链关掉）。
     *
     * 起因：`transport/outbound.ts` 在「turnEnd 提交」时传 `enabled: false` 防死循环
     * （turn-once 那种扩展不能再看见自己刚重发的正文），但那会把**整条链**关掉 ——
     * 于是 `phase='send'` 那批扩展（TTS 摘标记、情绪按钮发卡）全部不跑，
     * 表现就是「开了 turn-once 之后 `[语音合成]` 原样发出去」。
     *
     * 现在改成只跳过**制造这次重发的那一个扩展**，其余照跑。
     */
    skipExtensions?: readonly string[];
    dataRoot?: string;
    /**
     * ★ issue #135：agent 工作目录。
     *   `runChain: true` 时要把链产出的正文按 Segment 拆开，媒体段的**相对路径**要靠它解析
     *   （绝对路径/URL 不需要）。缺省 undefined ⇒ 相对路径原样交给底层，由底层决定成败。
     */
    cwd?: string;
    owners?: string[];
    sender?: unknown;
    target?: unknown;
    turnId?: string;
    chunkIndex?: number;
    isLastChunk?: boolean;
    kind?: OutboundCtx['kind'];
    source?: OutboundCtx['source'];
    segments?: unknown[];
    apiCall?: unknown;
    kernel?: unknown;
    /** 当前渠道信息或其动态探测提供器（官方 IM 实时探测适配器能力，QQ 自研返回静态快照） */
    channel?: ChannelInfoOrProvider;
    logger?: Logger;
    /** ★ 2026-12-19：出站链超时中止信号与截止时间戳 */
    signal?: AbortSignal;
    deadlineMs?: number;
    /** ★ 2026-12-19：本回合是否处于静默态（webTurnSilent 等；true 时 ctx.send/sendMedia 等被拒发） */
    silenced?: boolean;
    /** ★ 2026-12-19：当前会话实际生效模型快照 */
    sessionModel?: OutboundSessionModel;
    /** ★ 2026-10-16：'send'（正文发送前，默认）或 'turnEnd'（回合结束，可做配图） */
    phase?: 'send' | 'turnEnd';
    /**
     * ★ 2026-11-29：当前出站模式（adaptive / detail / passive / silent / nothink）。
     *
     * 为什么扩展需要它：**passive 收尾**（正文块 > 5 时补发最后一块）是 `sendMarkdown` 直发、
     * **绕过出站扩展链**的。所以"攒到回合末一次发"这类扩展在 passive 下会把内容发两遍 ——
     * 而那是静默发生的，用户只会看到重复。给扩展一个判据，让它自己主动退让。
     */
    outboundMode?: string;
    /**
     * ★ 2026-11-24（社区补丁指出）：挂载点喂进来的"唤醒模型"能力 ——
     *   扩展 `annihilate()` 掉正文后，靠它告诉模型"这条被拦了，重写一版"。
     *   缺了就降级成 undefined，扩展自己判空。
     */
    appendWake?: (text: string) => unknown;
    /** ★ 2026-12-18：当前回合即时插话反馈（steer → 忙时 inject → followup；支持可选 `{ asOwner, ownerOpenid }`） */
    appendInterject?: (text: string, opts?: {
        asOwner?: boolean;
        ownerOpenid?: string;
    }) => unknown;
    /**
     * ★ 2026-11-24：静默注入（只落上下文、不唤醒）—— 与能力包的 `appendSilent` 同义。
     *   由挂载点喂进来，缺了就 undefined。
     */
    appendSilent?: (text: string) => unknown;
}
export declare function outboundExtensionsDir(dataRoot: string): string;
/** 统一扩展配置文件 ID 规范化（与 settings-host.js extConfigPath 100% 同口径：保留中文，其余非安全字符转下划线） */
export declare function sanitizeExtConfigId(rawId: string): string;
/**
 * 判定是否为“投递结果不确定”的网络/超时异常（沿 cause 链最多查 5 层，兼容 Node fetch undici 与普通对象错误）。
 * 这类错误下平台可能已收到请求，禁止外层剥锚点再重发以免重复送达。
 */
export declare function isUncertainNetworkError(err: unknown): boolean;
/** 配置出站扩展的数据根与日志器（插件启动时调一次；热刷时复用） */
export declare function configureOutboundExtensions(opts: {
    dataRoot: string;
    logger: Logger;
    owner?: object;
    apiCall?: unknown;
    /**
     * ★ issue #135：本实例的 cordis Context。
     *   入站（middleware-setup ~412）、命令（~786）、工具三套早就在传，**只有出站漏了**
     *   ⇒ 出站扩展 `ctx.kernel` 恒为 undefined，拿不到宿主注册的服务。
     */
    kernel?: unknown;
    /** ★ issue #135：agent 工作目录，供 `ctx.send({ runChain: true })` 解析媒体相对路径 */
    cwd?: string;
    /** 当前渠道信息或其动态探测提供器，自动注入到每条出站 `ctx.channel` */
    channel?: ChannelInfoOrProvider;
}): void;
/** 当前已配置的出站扩展数据根（空串=没配）—— 供热刷判断"刷的是不是你要的那个实例" */
/**
 * 登记真正走发送链的对象，用于 runOutboundChain / notifyOutboundSent 反查桶。
 *
 * ★★ 2026-11-14（CodeRabbit）：**不能用 middleware-setup 里的 SDK bot 当 owner** ——
 *   实际走链的是 bootstrap 另建的 sender 字面量（createOutboundHandler 传的是它），
 *   两个对象不是同一个 ⇒ WeakMap 永远 miss ⇒ 多实例下所有出站都会跳过扩展。
 *   所以 sender 创建后要单独登记一次（SDK bot 可同时登记，无害）。
 */
export declare function registerOutboundOwner(dataRoot: string, owner: unknown, channel?: ChannelInfoOrProvider): void;
export declare function unregisterOutboundOwner(owner: unknown): void;
export declare function currentOutboundDataRoot(): string;
/** 重新装载（供热刷用）：没配置过则安静返回空结果 */
export declare function reloadOutboundExtensions(dataRoot?: string, extraOpts?: {
    activeReasoningOwners?: ReadonlySet<string>;
}): Promise<OutboundLoadResult>;
/**
 * 扫描 `{dataRoot}/.qqbot-extensions/outbound/*.mjs` 并装载。
 *
 * 目录不存在 / 为空 → 返回空结果、**不打日志**；
 * 单文件失败 → 只 warn 并继续；本函数**永不抛出**。
 * 重新调用 = 热重载（按桶串行化，先清理被卸载/变更的旧扩展并推进导入代次，再装载新模块）。
 */
export declare function loadOutboundExtensions(opts: LoadOutboundOptions): Promise<OutboundLoadResult>;
export declare function notifyOutboundSent(result: OutboundSentResult, owner?: unknown, 
/**
 * ★ 2026-12-01（子代理 B3）：本次被 `skipExtensions` 跳过的扩展名 —— 它们**不该收 onSent 回执**。
 *
 * 语义上 skipExtensions 等价于"当作没装"，但回执原来仍会发给它们：
 * turn-once 那种扩展收到"这条发出去了"会以为自己的合并生效了，而实际上它这趟根本没跑。
 * 当前内置 turn-once 没实现 onSent 所以无实害，但契约不该自相矛盾。
 */
skip?: readonly string[]): Promise<void>;
export declare function listOutboundExtensions(): OutboundExtension[];
/**
 * ★★ 4.1（第二版修正）：**当前是否有启用的出站扩展**。
 *
 * 为什么流式必须问这一句：`StreamingWriter` 直接把增量 `update()` 到平台，
 * **不经过** `sendRichOutbound()` —— 而 `rewrite()` / `annihilate()` / `transform()`
 * 全都挂在那条路上（`docs/extension-contract.md` 明确约定"每条消息发送前运行出站扩展"）。
 * 装了出站扩展的实例，流式会让扩展**完全失效**（包括查重扩展 annihilate 掉正文）。
 *
 * 取舍：有出站扩展 → 私聊**回落完整正文静态路径**（100% 保留扩展语义）；
 *   没装 → 正常流式。这比"流式里跑一遍扩展"安全得多（流式是增量，扩展要完整正文）。
 */
export declare function hasActiveOutboundExtensions(dataRoot?: string): boolean;
/** 改文件 + tools_reload = 复位通道 */
export declare function resetOutboundBreaker(name?: string): void;
/** 由 bootstrap 按配置设置（每个实例各自一份，互不影响） */
export declare function setOutboundLastCtxFallback(owner: unknown, v: boolean): void;
export declare function setOutboundSender(ns: string, sender: unknown): void;
export declare function outboundSenderOf(ns: string): object | null;
/** 诊断用：该发送器是否允许回落 */
export declare function outboundLastCtxFallbackEnabled(owner?: unknown): boolean;
/** 当前是否正在跑出站链（其他扩展可用于"别在我发消息时又触发我"） */
export declare function outboundActive(): boolean;
/** 最近一次出站的 ctx（其他扩展可用它拿 target 往同一个会话补发） */
export declare function lastOutboundCtx(): OutboundCtx | null;
interface OutboundChainState {
    text: string;
    killed: boolean;
    reason: string;
    /** ★ 2026-11-29：扩展**主动改写**过正文（用于 turnEnd 判断"要不要提交"）。
     *  不能用"文本变没变"判断 —— 单块回合里内容本来就没变，但扩展确实要求发回来。 */
    rewritten?: boolean;
    /**
     * ★ 2026-12-01（CodeRabbit + 子代理独立指出同一个 Major）：**真正改写正文的那个扩展名**。
     *
     * 为什么要它：transport/outbound.ts 在 turnEnd 提交后要重发这趟结果，重发时必须
     * 「跳过刚刚改写的那一个扩展」—— 否则它会在 send 阶段把这趟正文**再收走一次**
     * （任何"回合末汇总"类扩展都会中招），整回合一个字都不出，且全程零日志。
     *
     * 以前那里写死 turn-once 字面量，只覆盖了内置示例；用户自己写的 collect 一样会中招，
     * 扩展一改名还会静默失效。现在由链自己记：谁改的就跳谁。
     */
    rewrittenBy?: string[];
    transforms?: Array<{
        fn: OutboundTransform;
        extension?: OutboundExtension;
    }>;
    /** ★ 2026-12-19：出站装饰（keyboard / suggestPrompt），由宿主在最终文本块统一合并发送 */
    decorations?: OutboundDecorations;
    extension?: OutboundExtension;
}
/**
 * 构造一条出站的 ctx（**导出**出来，方便其他扩展/工具直接造一条去发）。
 */
export declare function makeOutboundCtx(initialText: string, opts?: RunOutboundOptions, state?: OutboundChainState): OutboundCtx;
/** 一条出站的执行结果 */
export interface OutboundRunResult {
    /** 最终要发的正文（可能被扩展改写） */
    text: string;
    /**
     * ★ 2026-11-29：扩展**主动调过** `ctx.rewrite()`。
     *
     * 判断"这次改写要不要真的发出去"请看它，**别看 text 有没有变** ——
     * 单块回合里扩展 rewrite 的内容与原文相同，用"变了才发"会把整条回复吞掉。
     */
    rewritten?: boolean;
    /** 真正改写正文的扩展名（见 OutboundChainState.rewrittenBy）：调用方据此"跳过它自己"避免二次收走 */
    rewrittenBy?: string[];
    /** 变换后的消息（省略时沿用 text） */
    messages?: OutboundMessage[];
    /** ★ 2026-12-19：扩展挂载的附加装饰（keyboard / suggestPrompt），仅非空时存在 */
    decorations?: OutboundDecorations;
    /** 是否被消灭（调用方应**跳过发送**） */
    killed: boolean;
    /** 消灭原因（诊断用） */
    reason: string;
    /** 跑过的扩展数 */
    ran: number;
}
/**
 * 出站链入口（对外签名不变）。
 *
 * ★ 2026-12-13：内部拆成「建立根状态」+「跑链」两步 —— 根状态（深度 0 + 共享配额）
 *   必须在这里建立：扩展 A 在**外层链**里连续两次 `ctx.send({ runChain: true })` 时，
 *   若每次各开一份配额，兄弟分支的总量又不受控了。
 */
export declare function runOutboundChain(text: string, opts?: RunOutboundOptions): Promise<OutboundRunResult>;
/**
 * ★★ 回合结束钩子（2026-10-16 主人定）★★
 *
 * 挂载点：`transport/outbound.ts` 的 `turn/end` —— 在 `buffer.flush()` 之后、
 * 与 passive 收尾（`maybeResendLastBlock`）**同一时机**。传进来的 `lastText`
 * 就是 `turnBlocks.last`，**是这一回合权威的最后一块正文**。
 *
 * 为什么需要它：一段 assistant 回复可能包含"正文 → 工具调用 → 正文"多段，
 * 每段都各走一次 `sendRichOutbound`。若把配图挂在入口（phase='send'），
 * 第一段就会被当成本回合正文拿去判定 —— **错得离谱**（主人 2026-10-16 实测抓到）。
 *
 * 扩展怎么写：在 `onOutbound(ctx, next)` 里判 `ctx.phase === 'turnEnd'` ⇒ 做配图；
 * `phase === 'send'` ⇒ 只做改写/消灭（或直接 `next()`）。
 */
export declare function runOutboundTurnEnd(lastText: string, opts?: RunOutboundOptions): Promise<OutboundRunResult>;
/**
 * 直接经"先被动后主动"通道发一条东西。
 *
 * ⚠️ 这条通道**不跑出站扩展链**（否则自己发的又会被自己拦，形成回环）；
 *    要走链请用 {@link runOutboundChain}。
 */
export declare function sendViaOutboundChannel(payload: {
    text?: string;
    path?: string;
    url?: string;
    kind?: string;
    decorations?: OutboundDecorations;
}, opts?: RunOutboundOptions, sendOpts?: {
    adaptive?: boolean;
    preferText?: boolean;
}): Promise<boolean>;
/**
 * 其他扩展获取"出站操控器"的入口（`globalThis[OUTBOUND_API_KEY]`）。
 *
 * 用法（任何扩展里）：
 * ```js
 * const ob = globalThis[Symbol.for('im-qqbot.outbound')];
 * await ob?.send('补一句', { adaptive: true });
 * await ob?.sendMedia({ path: 'D:/pics/a.png' });
 * const target = ob?.last()?.target;   // 往"刚才那个会话"发
 * const scores = await ob?.embed('正文', ['标签A', '标签B']);  // 本地小模型语义分（可为 null）
 * ```
 */
export declare function installOutboundApi(): void;
export {};
//# sourceMappingURL=ext-outbound.d.ts.map