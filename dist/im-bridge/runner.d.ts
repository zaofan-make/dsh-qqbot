/**
 * 单个被认领官方 IM 机器人的 P1 全能力运行时（多平台通用：飞书 / Telegram / Discord / Slack / 钉钉 / 企业微信等）：
 * - 独立 per-chat `SessionManager`（sessionKey = `im:{platform}:{selfId}:{scope}:{peerId}`）
 * - 独立 `dataRoot`（默认 `<cwd>/dshqqbot-im/<platform>-<selfId>`，防共享工作区撞 QQ 数据根）
 * - 共享 P1 平台无关业务管线（`createOfficialImPipeline`）：
 *   · 入站媒体本地落盘（StickerStore 表情包自动收藏 + `image-aggregate` 拼图 + 非图片文件 `downloadedFiles`）
 *   · 防抖聚合（`debounceLayer`）+ 忙回合 `queue`/`interject` + 群冷却（含未回复自动回滚）
 *   · 消息价值评分（`bge-small-zh`）+ 好感度/熟识度 + 群友小传 + 自定义提醒 + 无上下文分段压缩
 *   · 全套入站/出站/唤醒/命令扩展 + 内置斜杠命令（按平台屏蔽 QQ 专属 `/panel`）+ 定时唤醒调度器
 * - 复用 `createOutboundHandler` 自动出站（正文 + `[MEDIA:...|localPath]` + 本地 markdown 图片 → `data:`/`file://`）
 * - `/im-send-file` 严格 fail-closed（仅在显式开启开关且官方 bot.owner / DSH_QQBOT_IM_OWNERS 命中时放行）
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import { SessionManager, type DshAgentRegistry } from '../session/index.js';
import { type OfficialImSender } from './sender.js';
import { type ImButtonRespondPayloadLike, type ImConnectorDispatchLike, type ImCoreBotLike, type ImServiceLike, type InboundEnvelope } from './types.js';
export interface ClaimedBotRuntimeOptions {
    ctx: Context;
    agents: DshAgentRegistry;
    baseConfig: ImQQBotConfig;
    satoriId: string;
    platform: string;
    selfId: string;
    label?: string;
    /** 官方 imConnector 登记的主人 ID（仅用于 `/im-send-file` 等高危调试命令鉴权） */
    owner?: string;
    /** 官方 imConnector 登记的 dispatch 偏好（优先 cwd / preset / provider / model） */
    dispatch?: ImConnectorDispatchLike;
    /** 群聊是否要求 @（默认 true，可通过 DSH_QQBOT_IM_REQUIRE_MENTION=0 关闭） */
    requireMention?: boolean;
    /** true = 本实例是账号页独立认领的一等官方 IM 账号，遵从自身 settingsNs/outboundMode/requireMention/dataRoot */
    ownedByInstance?: boolean;
    getIm: () => ImServiceLike | undefined;
    getFallbackBot?: () => ImCoreBotLike | undefined;
    logger: Logger;
    env?: NodeJS.ProcessEnv;
}
export declare class ClaimedBotRuntime {
    readonly satoriId: string;
    readonly platform: string;
    readonly selfId: string;
    readonly label: string;
    readonly settingsNs: string;
    readonly sender: OfficialImSender;
    readonly manager: SessionManager;
    private readonly botConfig;
    private readonly officialOwners;
    private readonly allowSendFileCmd;
    private readonly getIm;
    private readonly logger;
    private readonly dataRoot;
    private unbindStickerGate;
    private readonly pipeline;
    private readonly seenMessages;
    private readonly peerChains;
    private readonly disposers;
    private stopScheduler;
    private disposed;
    constructor(opts: ClaimedBotRuntimeOptions);
    /** 一等官方账号热更新：设置页保存可热改项后同步到运行中的 botConfig */
    syncLiveConfig(live: ImQQBotConfig): void;
    /** 按账号访问策略校验入站消息（通用跨平台：私聊同时匹配 senderId 与 peerId，群聊匹配 peerId） */
    private isAccessAllowed;
    /** 入站消息幂等去重（防止 dsh-im 恢复重投或双路重复触发） */
    private markSeen;
    private unmarkSeen;
    /** 处理一条已认领机器人的入站信封（按会话串行化）；`opts` 供内部调用方感知提交态与出队前权限复核 */
    handleEnvelope(env: InboundEnvelope, opts?: {
        state?: {
            committed: boolean;
        };
        beforeDispatch?: () => {
            ok: true;
        } | {
            ok: false;
            reason: string;
        };
    }): Promise<{
        handled: boolean;
        reason?: string;
    }>;
    /**
     * 处理官方 IM 交互按钮点击回调（同步校验 + 立即 Toast 回执 + 异步合成入站消息）。
     *
     * 关键时序：
     * - 飞书 `card.action.trigger` 要求在 `callbackAnswerMs`（1.5s）内回执，因此权限、归属、去重与
     *   `respond({ toast })` 都在同步阶段立即完成（绝不等待会话队列或 LLM）；
     * - 仅认领本插件签发前缀（`qqbot:btn:`）的按钮，其它来源的按钮原样放行；
     * - 校验通过后合成 `InboundEnvelope`（`wasMentioned: true`），经 `handleEnvelope` 走完整 P1 管线唤醒 AI。
     */
    handleButtonClick(params: {
        buttonId: string;
        chatKey: string;
        chatType?: string;
        chatName?: string;
        userId: string;
        userName?: string;
        messageId?: string;
        messageKey?: string;
        eventId?: string;
        time?: number;
        referrer?: unknown;
        via: 'dsh-im' | 'im-core';
        raw?: unknown;
        respond?: (reply: ImButtonRespondPayloadLike) => Promise<void> | void;
    }): {
        handled: boolean;
        reason: string;
        dispatchPromise?: Promise<{
            handled: boolean;
            reason?: string;
        }>;
    };
    dispose(): Promise<void>;
}
//# sourceMappingURL=runner.d.ts.map