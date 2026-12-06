/**
 * 会话管理层类型定义
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ChatScope, ReplyTarget } from '../types.js';
/** AgentSetup hook 类型 */
export type AgentSetup = (agentCtx: Context) => Promise<void> | void;
/** dsh SessionEvent 简化类型（用于统计 token 用量 / 导出） */
export interface SessionEventLike {
    type: string;
    seq?: number;
    usage?: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
    };
    message?: {
        content?: Array<{
            type: string;
            text?: string;
        }>;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}
/** dsh Agent 简化接口 */
export interface DshAgent {
    readonly id: string;
    readonly ctx: Context;
    /** 底层 session（fork 时作为 source，events 用于统计/导出） */
    readonly session: {
        readonly id: string;
        readonly events?: readonly SessionEventLike[];
    };
    cancel(cause: {
        kind: string;
    }): void;
    followup(message: unknown): void;
    /** 宿主实例能力(可选探测): 注入消息不唤醒 agent, 排队到下个 step 组包(事件通知用) */
    inject?(message: unknown): void;
    whenIdle(): Promise<void>;
}
export interface DshAgentHandle {
    agent: DshAgent;
    dispose(): Promise<void>;
}
/** sessions 服务（fork 能力） */
export interface SessionsService {
    fork(source: unknown, boundary?: number): {
        events: readonly unknown[];
    };
}
export interface DshAgentRegistry {
    /** 获取进程内已存活的 agent */
    get(sessionId: string): DshAgent | undefined;
    /** 从持久化存储恢复 session */
    resume(options: {
        resumeSessionId: string;
        agentOptions?: {
            provider?: string;
            model?: string;
        };
        setup?: AgentSetup;
    }): Promise<DshAgentHandle>;
    /** 创建全新 session */
    create(options: {
        sessionId: string;
        meta?: {
            cwd?: string;
            parentSession?: string;
            seedLength?: number;
            agentPreset?: string;
        };
        seed?: readonly unknown[];
        agentOptions?: {
            provider?: string;
            model?: string;
        };
        setup?: AgentSetup;
    }): Promise<DshAgentHandle>;
}
/** agent-presets 服务接口（可选，部署中可能没有） */
export interface AgentPresetsLike {
    readonly defaultId: string;
    resolve(id?: string): Promise<{
        id: string;
    }>;
    mount(agentCtx: Context, id?: string): Promise<unknown>;
}
/** preset 组合结果 */
export interface PresetComposition {
    agentPreset?: string;
    setup?: AgentSetup;
}
/** 单个会话记录 */
export interface SessionRecord {
    sessionKey: string;
    sessionId: string;
    agent: DshAgent;
    handle: DshAgentHandle;
    replyTarget: ReplyTarget;
    scope: ChatScope;
    peerId: string;
    senderId: string;
    lastActivity: number;
    agentPreset?: string;
    /** 会话内最近一次真实入站(QQ 收到消息)时间戳; 定时注入/injectToPeer 不刷新 → 「适配主动」用它判最近 */
    lastInboundAt?: number;
    /**
     * **最近一次真正说话的那个人**（2026-12-06 加，安全修复）。
     *
     * ⚠️ 别拿 `senderId` 判"当前发言人"：那个字段是**建会话时**记的，群会话被复用时
     * `getOrCreate` 只更新 `replyTarget` / `lastActivity`，`senderId` 一直是**最初创建会话的人**
     * （通常就是主人）。用它判 `env.isOwner` 会出现：群里普通成员触发扩展 → 读到主人的 id →
     * 被判成主人 → 拿到主人权限。
     *
     * 这个字段在每次真实入站时刷新；**没有它就别判主人**（fail-closed，等价于修复前的"恒 false"）。
     */
    lastSenderId?: string;
    /**
     * **发起当前回合的那个人**（2026-12-06 · CodeRabbit 第六轮 Major · 安全修复）。
     *
     * 为什么不能用 `lastSenderId` 判扩展工具的主人权限：
     *   非主人 A 发起的回合正在运行时，若主人 B 在群里插话（`inject`）或发一条静默消息，
     *   `lastSenderId` 会立刻变成 B ⇒ 正在跑的 A 回合调用扩展工具 / `restart()` 时会拿到 `isOwner=true`（提权）。
     *
     * 语义：仅在**真正开启新回合**（`followup`）时绑定到发起者；回合进行中的插话与静默入站
     * 绝不修改此字段；回合结束（`clearTurnActive`）/ 换代 / 自愈时一律清为 `undefined`（fail-closed）。
     */
    turnSenderId?: string;
    /**
     * 最近一次**写入** `lastSenderId` 的入站序号（2026-12-06 加，防"旧消息覆盖新身份"）。
     *
     * 入站处理是并发的：主人消息 O 可能在低分拦截分支里 await 价值评分/`whenIdle()`，
     * 期间成员消息 N 已经完成写入并唤醒 agent；之后 O 的延迟写入会把 `lastSenderId` 改回主人
     * ⇒ N 那一回合里，成员可能通过主人权限检查。
     * 写入时比这个序号，**只让序号更大的（更晚到达的）覆盖**。
     */
    lastInboundSeq?: number;
    /** LLM 回合进行中标记: 出站事件(assistant/tool)期间=true, turn/end 复位 → debounce 见它忙就把新消息全攒着 */
    turnActive?: boolean;
    /**
     * 最近一次置 `turnActive = true` 的时刻（2026-12-06 加）。
     *
     * 用途：`turn/end` 一旦丢了（`/new` fork 换掉 sessionId 是最典型的），`turnActive` 会永远为真，
     * 该会话后面每条消息都被当成"插话"塞进队列，**只有重启才能恢复**。
     * 有了时间戳就能做超时自愈（见 `session/turn-activity.ts` 的 `isTurnStale` / `healStuckTurn`）。
     * 没有这个字段的老记录一律"不算卡死"—— 没有依据不乱清。
     */
    turnActiveAt?: number;
    /**
     * **宿主**最近一次真正有进展的时刻（2026-12-06 加，配合 `turnActiveAt` 做卡死判定）。
     *
     * 为什么不能只用 `turnActiveAt`：入站每来一条消息都会把它刷新一遍 —— 只要用户持续说话
     * （间隔小于阈值），卡死判定就**永远不会命中**，会话永远哑着。
     * 所以分开记：
     *   · `turnActiveAt`  = 「**开启**这个回合的时刻」（只有真正新开回合才写，插话不写）；
     *   · `turnProgressAt` = 「宿主有动静」（`assistant/*`、`tool/*` 事件才写）。
     * 卡死判定取两者的**较大值**：长工具期间有 `tool/call`→`tool/result` 撑着不会误判；
     * `turn/end` 丢了之后用户再怎么发消息也刷不新手戳，超时就能自愈。
     */
    turnProgressAt?: number;
    /**
     * 本回合已插话几次（2026-10-09 加，用于**逐次缩短**插话提示省 token）：
     * 0/undefined = 还没插过 → 用完整提示；≥1 → 用更短的提示（语义已在上下文里）。
     * 回合结束（turn/end）时由 outbound 清零。
     */
    interjectSeq?: number;
    /** setup 收到的 agent ctx(工具自愈用；setup 竞态失败时可能缺) */
    agentCtx?: unknown;
    /** 通道工具是否已确认装载(自愈幂等标记) */
    channelToolsReady?: boolean;
    /**
     * 本回合的**输入来源**（2026-11-05 加，配合设置项 `webTurnSilent`）。
     *
     * - `'qq'`：这一回合由 QQ 入站触发（含定时任务/面板任务那种伪造入站）→ 正常发 QQ
     * - `undefined`：没有 QQ 入站 → 视为 **web/外部界面发起的回合**
     *
     * 用途：勾了「web 回合静默」后，`undefined` 的回合**正文块不发 QQ**（见 outbound.send）。
     * 回合结束（turn/end）时清空。
     */
    turnOrigin?: 'qq' | 'external';
    /**
     * 本回合是否**因插话而解除静默**（2026-11-05 主人定：插话后**全部放行**，不是只放一块）。
     * `interjectBatch` 注入成功时置 true，turn/end 清零。
     */
    interjectLifted?: boolean;
    /**
     * 本回合开始的时刻（epoch ms；2026-11-05 加）。
     * 用途：配合 `lastInboundAt` 判断「**这个回合期间 QQ 侧有没有动静**」——
     * 兜底那些「扩展直接调宿主底层 API 注入、插件感知不到」的情况：
     * 只要本回合开始后群里有人说过话，`webTurnSilent` 就不静默。
     */
    turnStartAt?: number;
}
/** 会话状态信息（/status 用） */
export interface SessionStatus {
    active: boolean;
    sessionId?: string;
    provider?: string;
    model?: string;
    preset?: string;
    lastActivity?: number;
    messageCount?: number;
}
/** token 用量统计（/cost 用） */
export interface TokenUsageStats {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}
//# sourceMappingURL=types.d.ts.map