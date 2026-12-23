import type { Middleware, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import type { Logger } from '../types.js';
import type { SegmentSnapshot } from './segment-ledger.js';
import type { ChannelInfoOrProvider } from './channel-capabilities.js';
/** 一个已装载的入站扩展 */
export interface InboundExtension {
    /** 文件名（含扩展名），日志与诊断用 */
    file: string;
    /** 绝对路径 */
    path: string;
    /** 展示名：模块导出的 `name` 优先，否则去扩展名的文件名 */
    name: string;
    /** **晚**挂点（onDecide / 默认导出 / middleware）—— 与 `bot.use(mw)` 同一个签名 */
    middleware: Middleware;
    /** **早**挂点（onInbound）—— 可选；没有就是纯晚挂点扩展 */
    onInbound?: Middleware;
    /**
     * **唤醒前**挂点（onWake / `phase: 'wakeStart'`）—— 可选（2026-11-30 新增）。
     * 在 `captureSegment()` 之后、`agent.followup()` 之前跑：此刻"这段消息"已定格、回合还没开始。
     */
    onWake?: WakeHook;
    /** 可选：模块导出的 `dispose()`，插件卸载时调用 */
    dispose?: () => unknown;
    /** 本扩展是否实际支持消费私聊菜单 `no_wake` 静默开关（装载时判定，供 Bot ready 自动铺设前确认） */
    supportsNoWake?: boolean;
    /** 可选：运行时检查该 `no_wake` 消费者当前是否处于启用状态（如 switch-watch.json 的 enabled:false） */
    isNoWakeActive?: () => boolean;
}
/** 一次装载的汇总 */
export interface InboundLoadResult {
    /** 形状合法、已装载的扩展数 */
    total: number;
    /** 形状不合法（没有中间件）或 import 就炸，被跳过的数 */
    skipped: number;
    /** 装载到的**晚**挂点中间件，按文件名升序（直接交给 {@link runInboundExtensions}） */
    middleware: Middleware[];
    /** 装载到的**早**挂点中间件，按文件名升序（直接交给 {@link runEarlyInboundExtensions}） */
    early: Middleware[];
    /** 明细（诊断用） */
    extensions: InboundExtension[];
    /** 目录里被发现、扩展名合法的文件名（升序） */
    files: string[];
}
/** `loadInboundExtensions` 的入参 */
export interface LoadInboundOptions {
    dataRoot: string;
    logger: Logger;
}
/** 运行器入参：动作 API 需要的环境（缺 dataRoot 时名单/kv/审计一律降级为空操作，绝不往相对路径写盘） */
export interface ExtRunOptions {
    /** 数据根（状态文件 + 审计落它下面） */
    dataRoot?: string;
    /** 主人 openid 白名单（`config.groupAdmin.owners`）—— 白名单最高优先靠它 */
    owners?: string[];
    /** bot 的 appId（`ctx.platform.mentioned` 的内容兜底扫描用，与 SDK mentionGate 同款判据） */
    appId?: string;
    /** ★ 2026-12-14：本实例的 settingsNs（扩展读写群守则要用它，否则会串到默认实例） */
    settingsNs?: string;
    /** 当前会话的发送器（发消息/发富媒体用） */
    sender?: unknown;
    /** 当前这条消息的回复目标（被动回复优先） */
    replyTarget?: unknown;
    /** bot 密钥（`api()` 自建 token 兜底） */
    appSecret?: string;
    /** 带 token 的官方 API 调用（挂载点取 `manager.groupAdmin.apiCall`） */
    apiCall?: unknown;
    /** 插件自己的 cordis Context → 能力包里的 `kernel`（"遥控器"） */
    kernel?: unknown;
    /** 当前渠道信息或其动态探测提供器（注入到 `ctx.channel` / `ctx.caps.channel`） */
    channel?: ChannelInfoOrProvider;
    /** `silentInto` 用：把"这条消息所属会话的宿主 agent"解析出来 */
    resolveAgent?: (ctx: MiddlewareContext) => unknown;
    /**
     * ★ 2026-11-30：**切当前会话的权限档**（与 `/perm` 同一条底层调用）。
     * 挂载点用 `manager.switchPermissionPreset(scope, peerId, name)` 实现并在闭包里绑定坐标，
     * 扩展只管传档名（`read-only` / `workspace-write` / `danger-full-access`）。
     */
    switchPermissionPreset?: (preset: string) => Promise<{
        ok: boolean;
        msg: string;
    }>;
}
/** 入站扩展目录（相对数据根） */
export declare function inboundExtensionsDir(dataRoot: string): string;
/**
 * 这次唤醒**是谁发起的**（`WakeContext.origin`，2026-11-30 加）。
 *
 * 为什么要区分（审查抓出来的真 bug）：`captureSegment()` 定格的是**当前 pending 段**，
 * 而定时任务/合成消息也走 `handleInbound` ⇒ 段里可能真的有"没叫醒她的群友聊天"。
 * 若把这种段当"真人这一回合的现场"，定时任务就会被按路人的话降权（实测可复现）。
 *
 *   · `'message'`   —— 真人 QQ 消息唤醒（唯一一种"段内容 = 本回合现场"的来源）；
 *   · `'scheduled'` —— 定时任务（`features/scheduler.ts` 伪造入站，`senderId='master'`、**没有 message_id**）；
 *   · `'synthetic'` —— 插件自己合成的消息（`debounce.injectSynthetic` 等，同样没有真实 message_id）。
 */
export type WakeOrigin = 'message' | 'scheduled' | 'synthetic';
/**
 * ★★★ 第三个挂点：**唤醒前那一刻**（`phase: 'wakeStart'`，2026-11-30 主人定）★★★
 *
 * ── 为什么要它（三个挂点的时间轴）──────────────────────────────────────────
 * ```
 * 每条消息入站
 *   → ★ onInbound（早）   ← 还不知道会不会唤醒（门控/冷却/评分/debounce 全没跑）
 *   → mentionGate → ★ onDecide（晚）  ← 只知道"@ 没 @"，后面还有 debounce/冷却/评分
 *   → debounce → 冷却 → 价值评分 → 【这里才决定唤醒】→ captureSegment → ★ onWake ★
 *   → agent.followup()   ← AI 回合真的开始
 * ```
 * 前两个挂点都**早于"是否唤醒"这个终局**，所以「这条会不会叫醒她」它们看不到、也不该猜。
 * `onWake` 是**唯一**站在"这一刻之前"的位置：此刻这段消息已经定格、agent 还没启动。
 *
 * ── 能拿到的（都是真的，不是猜测）──────────────────────────────────────────
 *   · `segment` —— **刚定格的那一段**（含触发唤醒那条）：`hasOwner` / `ownerCount` /
 *     `items[].t`（毫秒时间戳，算"隔了多久"就靠它）。与 `caps.prevSegment()` 同一份数据，
 *     但这里**不用自己去查、也不会滞后一拍**。
 *   · `isOwner` —— 触发唤醒那条是不是主人发的。
 *   · `switchPermissionPreset()` —— 切当前会话权限档（已绑定 scope+peerId）。
 *
 * ── 纪律（照抄出站 `turnEnd` 的教训）──────────────────────────────────────
 *   ① **不能让扩展拖慢回合**：整批共享 {@link DEFAULT_WAKE_TIMEOUT_MS} 预算，超时只告警；
 *   ② **异常一律吞掉**（只 warn）：钩子坏了绝不许影响唤醒本身；
 *   ③ **回合中插话不跑**（那走 `agent.inject`，不是新回合）；
 *   ④ 只跑**显式导出了 `onWake`** 的扩展 —— 老扩展一个字节都不用改。
 */
export interface WakeContext {
    /** 数据根（扩展读自己的设置文件用；空串 = 拿不到，别拿它拼相对路径） */
    dataRoot: string;
    /** 刚定格的那一段（含触发唤醒的那条消息） */
    segment: SegmentSnapshot;
    scope: 'group' | 'c2c';
    /** 会话坐标（群 openid / 用户 openid） */
    peerId: string;
    /** 触发唤醒那条的 message_id / 发送者 openid */
    messageId: string;
    senderId: string;
    /** 触发唤醒那条是不是**主人**发的 */
    isOwner: boolean;
    /**
     * 主人 openid 白名单（`config.groupAdmin.owners`）。
     *
     * 为什么必须给：`isOwner` 只说"**触发唤醒那条**是不是主人"，而这里最典型的用法是
     * 「**这一段**里主人说过话吗」—— 那要自己拿 `segment.items[].s` 去比，没有这份名单只能靠猜。
     */
    owners: string[];
    /** 这条唤醒走的哪条路：正常 followup / nothink 兜底 followup（都算"新回合"） */
    path: 'followup' | 'nothink-followup';
    /**
     * 这次唤醒**是谁发起的**（见 {@link WakeOrigin}）。
     *
     * ⚠️ **判"这一段里谁在场"之前先看它**：只有 `'message'` 才代表"段内容 = 本回合现场"。
     * `'scheduled'` / `'synthetic'` 的段里可能混着**从来没叫醒过她的群友闲聊**，
     * 拿它当判据会把定时任务按路人的话降权（2026-11-30 审查实测）。
     */
    origin: WakeOrigin;
    /**
     * ★ **本会话此刻还有没有活**（2026-12-01，主人实测后要求）。
     *
     * ## 为什么必须有它
     *
     * 切权限档在 DSH 底层 = 往会话追加 `sandbox/mode` 事件，而**有两处消费者会当场炸**：
     *
     * | 消费者 | 触发条件 | 后果 |
     * |---|---|---|
     * | `dsh-ptc-runtime-node` | sandbox 模式一变 | **abort 正在跑的 PTC 程序**（`workflow` 就是这么死的：`workflow execution failed (abort): sandbox mode changed`） |
     * | `dsh-terminal-bash` | 本会话有活跃 pty | **同步抛错**：`cannot change sandbox mode … while persistent terminal sessions are open` |
     *
     * 而且 `permissionPresets.apply()` 是**先 append `permission/preset`、再 setSandboxMode** ——
     * 一旦后者抛错，就会出现「会话记录说是 read-only，sandbox 实际还是全权」的**半切换状态**（比不切更糟，且看不出来）。
     *
     * ⇒ 扩展想切权限，**先看这里**：任何一项非零/非假就本轮别切。
     *
     * 查不到（服务没装 / 拿不到 agent）时**全部为 0/false** —— 那是 fail-open：
     * 既然宿主没装那些服务，也就没有那些守卫会因为切模式而炸。
     */
    busy?: WakeBusy;
    /** 当前会话的权限档名（拿不到 = 空串）。用它避免"已经是这档还反复切" */
    currentPermissionPreset(): string;
    /** 切当前会话权限档（`read-only` / `workspace-write` / `danger-full-access`）；失败返回 `{ok:false,msg}` 不抛 */
    switchPermissionPreset(preset: string): Promise<{
        ok: boolean;
        msg: string;
    }>;
    logger: Logger;
}
/** 本会话的"活跃工作"快照（见 {@link WakeContext.busy}） */
export interface WakeBusy {
    /** 有活跃的**持久终端**（pty）—— 切 sandbox 模式会**同步抛错**，这是最硬的一条 */
    pty: boolean;
    /** 有几个 `status === 'running'` 的后台任务（含 `run_in_background` 的 workflow）—— 切模式会被 abort */
    jobs: number;
    /** 有几个 `activity === 'running'` 的子代理 —— 同上（它们可能挂在同一个 runtime 上） */
    children: number;
    /** 一句话说明（给日志用，如 `pty+2jobs`）；全空则空串 */
    reason: string;
}
/** `onWake` 的签名（同步/异步都行，返回值丢弃） */
export type WakeHook = (wake: WakeContext) => unknown;
/** 整批 onWake 的默认预算（ms）—— 这是**阻塞在唤醒前**的路径，宁可跳过也不能拖慢回合 */
export declare const DEFAULT_WAKE_TIMEOUT_MS = 1500;
/**
 * 扫描 `{dataRoot}/.qqbot-extensions/inbound/*.mjs` 并装载。
 *
 * 目录不存在 / 为空 → 返回空结果，**不打任何日志**。
 * 单个文件 import 失败或形状不合法 → 只记 `warn`，继续下一个；本函数**永不抛出**。
 * 重新调用 = 热重载：`loaded` 被整体替换成新一批（旧版模块留给 dispose 收尾），
 * 并**复位每个文件的熔断记录**（这是文档写明的熔断恢复通道）。
 */
export declare function loadInboundExtensions(opts: LoadInboundOptions): Promise<InboundLoadResult>;
/**
 * 跑一遍**早**挂点（`onInbound`）：挂载点在 quoteRef 之后、**记群历史之前**。
 *
 * 与晚挂点共用同一套兜底（单扩展 try/catch、next() 幂等且一定被 await、下游异常原样上抛），
 * 外加一条：`ctx.annihilate()` 置位后，**即便扩展又调了 next() 也不再往下走**
 * （消灭的语义是"不进历史、不进上下文、不占冷却"，只能靠"链停在这里"实现）。
 * 没导出 `onInbound` 的扩展自动跳过（不占一层 next）。
 */
export declare function runEarlyInboundExtensions(exts: InboundExtension[], ctx: MiddlewareContext, finalNext: () => Promise<void>, logger: Logger, opts?: ExtRunOptions): Promise<void>;
/**
 * 跑一遍**晚**挂点（`onDecide` / 默认导出）：挂载点在 mentionGate 之后、contentSanitizer 之前。
 *
 * 这是本扩展点自 2026-10-12 起的原有契约（洋葱模型：ext0 → ext1 → … → finalNext），
 * 挂载点与单元测试都直接调它（不依赖 SDK 的 `runMiddlewareChain`）。
 *
 * 三条兜底（见文件头"铁律"）：
 *   · 扩展抛错且**还没往下走** ⇒ 告警 + 替它 `next()`（用户脚本坏了，消息也绝不能被吞掉）；
 *   · 扩展抛错但**已经往下走** ⇒ 原样把下游的异常上抛（那是下游的错，不能记成"扩展坏了"）；
 *   · 扩展忘了 await `next()` ⇒ 引擎替它 await（保证中间件链的顺序语义）。
 * 扩展**不调** `next()` ⇒ 整条链到此为止（这是合法用法：这条消息被拦掉；但群历史**已经**记过）。
 */
export declare function runInboundExtensions(exts: InboundExtension[], ctx: MiddlewareContext, finalNext: () => Promise<void>, logger: Logger, opts?: ExtRunOptions): Promise<void>;
/**
 * 把已装载的扩展组合成一个中间件（等价于 {@link runInboundExtensions} 的中间件写法）。
 * 挂载点用的是"可变列表 + runInboundExtensions"（为了热重载），这个组合版给需要固定列表的场景用。
 */
export declare function composeInboundExtensions(exts: InboundExtension[], logger: Logger, opts?: ExtRunOptions): Middleware;
/** {@link runWakeExtensions} 的结果（诊断用；扩展本身不看它） */
export interface WakeRunResult {
    /** 真正跑到并成功的 onWake 数量 */
    ran: number;
    /** 失败的（异常/超时），只用于告警与诊断 */
    failed: Array<{
        file: string;
        error: string;
    }>;
    /** 预算耗尽、有扩展被跳过 */
    timedOut: boolean;
}
/**
 * 跑一遍**唤醒前**挂点（`onWake`，第三阶段）。
 *
 * 调用点只有一个：`transport/inbound.ts` 在 `captureSegment()` 之后、`agent.followup()` 之前
 * （含 nothink 兜底那条 followup；**回合中 inject 那条不跑**，那不是新回合）。
 *
 * 纪律（每条都有代价，别改）：
 *   · **串行**（不是一个接一个跑就失去"最后说话者覆盖前一个"的语义 —— 切权限档正靠这个）；
 *   · **整批共享一个预算** {@link DEFAULT_WAKE_TIMEOUT_MS}，超了就跳过剩下的，**绝不拖慢回合**；
 *   · 单个扩展抛错/超时**只告警**，不影响唤醒本身，也不影响后面的扩展；
 *   · 超时之后那个扩展**仍在后台跑**，所以给它的 wake 包了"过期即拒"（见 {@link guardedWakeOf}）。
 */
export declare function runWakeExtensions(exts: InboundExtension[], wake: WakeContext, logger: Logger, opts?: {
    timeoutMs?: number;
}): Promise<WakeRunResult>;
/** 登记/摘除本实例的唤醒前运行器（`fn` 省略 = 摘除） */
export declare function configureInboundWakeRunner(owner: object, fn?: (wake: WakeContext) => Promise<WakeRunResult>): void;
/**
 * 按实例摘掉运行器（卸载 / 网关重建时用）。
 *
 * 保留成独立函数而不是"`configureInboundWakeRunner(owner)`"：
 * 调用点写成带名的调用更不容易传错参数（这个坑本轮已经踩过一次）。
 */
export declare function clearInboundWakeRunner(owner: object): void;
/** 诊断：当前登记了几个（`WeakMap` 查不了长度，只能给计数） */
export declare function wakeRunnerCountOf(): number;
/**
 * 检查给定的入站扩展列表（绑定当前网关实际运行的 `inboundExts`）中是否存在**已装载且当前启用**的 `no_wake` 消费者。
 */
export declare function hasActiveNoWakeInList(list: readonly InboundExtension[] | undefined): boolean;
/**
 * 确认本数据根当前**实际已装载且处于启用态**的入站扩展里，是否存在支持 `no_wake`（静默不唤醒）开关的处理器。
 * 供 Bot `ready` 自动铺设私聊默认菜单前校验：若用户停用了 `switch-watch.mjs`、复制失败、或换了新版文件却未重载，
 * 均返回 `false` 跳过铺设（不覆盖用户停用配置，也不写本地完成标记）。
 */
export declare function hasActiveNoWakeConsumer(dataRoot: string): boolean;
/** 按**实例对象**跑一遍登记的 onWake 扩展；没登记（=没装扩展点/已卸载）直接返回空结果 */
export declare function runWakeHooks(owner: object, wake: WakeContext): Promise<WakeRunResult>;
/**
 * 只把 ctx 的动作 API 提前挂上（不跑任何扩展）。
 * 正常使用不必调 —— 两个运行器都会自动挂；需要它的场景是调用方自己写了
 * "早挂点之后、晚挂点之前"的中间件，想读 `ctx.state.qqInboundForceWake` 之类由动作设置的标记。
 */
export declare function attachExtContext(ctx: MiddlewareContext, logger: Logger, opts?: ExtRunOptions): void;
/**
 * 调用所有入站扩展的 `dispose()`（插件卸载 / 宿主退出 / 保存连接设置后重建网关）。
 *
 * 纪律：**逆序**执行（后装载的先清理）、单个失败只告警、整体永不抛出、幂等、清空登记。
 * 返回本次真正调用成功的 dispose 数量（没有导出的 dispose 就不算）。
 * 同时把 ext-reload 里的热重载入口摘掉 —— 否则它会一直指向这个已经死掉的实例。
 */
export declare function disposeInboundExtensions(logger: Logger, dataRoot?: string): Promise<number>;
/** 重置模块级状态（仅供单元测试；生产不要调 —— 会把正在生效的扩展登记丢掉） */
export declare function __resetInboundExtensionsForTest(): void;
/** 当前登记在册的扩展数（诊断用） */
export declare function inboundExtensionsCount(): number;
/** 当前生效的那一批（诊断用；返回副本，防外部改动） */
export declare function currentInboundExtensions(): InboundExtension[];
//# sourceMappingURL=ext-inbound.d.ts.map