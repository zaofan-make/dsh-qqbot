/**
 * 单个被认领官方 IM 机器人的 P0 运行时：
 * - 独立 per-chat `SessionManager`（sessionKey = `im:{platform}:{selfId}:{scope}:{peerId}`）
 * - 独立 `dataRoot`（避免与 QQ 实例共享 `model-prefs.json` 导致跨实例误判与 `pre-step` 串台）
 * - 显式设定 `outboundMode: 'adaptive'`、`webTurnSilent: false`（绝不盲目继承抢占 QQ 实例的 `silent`/`nothink`！）
 * - 优先读取官方 `imConnector` 对应 bot 的 `access.dispatch.{cwd, agentPreset, provider, model}`
 * - 复用 `createOutboundHandler` 自动出站（正文 + `[MEDIA:...|localPath]` + 本地 markdown 图片 → `file://`）
 * - 内置斜杠命令（`/help` / `/new` / `/status` / `/stop` / `/im-send-file`），压赢 `im-session-commands`
 * - `/im-send-file` 严格 fail-closed（仅在显式开启开关且官方 bot.owner / DSH_QQBOT_IM_OWNERS 命中时放行）
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import { SessionManager, type DshAgentRegistry } from '../session/index.js';
import { type OfficialImSender } from './sender.js';
import { type ImConnectorDispatchLike, type ImCoreBotLike, type ImServiceLike, type InboundEnvelope } from './types.js';
export interface ClaimedBotRuntimeOptions {
    ctx: Context;
    agents: DshAgentRegistry;
    baseConfig: ImQQBotConfig;
    satoriId: string;
    platform: string;
    selfId: string;
    label?: string;
    /** 官方 imConnector 记录的创建者平台 userId（如飞书 ou_xxx），用于 fail-closed 鉴权 */
    owner?: string;
    /** 官方 imConnector 记录的 dispatch 配置（cwd / agentPreset / provider / model） */
    dispatch?: ImConnectorDispatchLike;
    getIm: () => ImServiceLike | undefined;
    getFallbackBot?: () => ImCoreBotLike | undefined;
    logger: Logger;
    requireMention?: boolean;
    /** true = 本运行体本身就是独立一等 `transport: 'official-im'` 账号，直接使用自身 settingsNs/cwd/dataRoot/outboundMode/requireMention */
    ownedByInstance?: boolean;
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
    private readonly seenMessages;
    private readonly peerChains;
    /** 冷会话尚未写入 system/message 头部或 append 失败时，暂存 nothink 期间的未写入摘要（不唤醒模型、不丢消息） */
    private readonly pendingSilentByPeer;
    private readonly disposers;
    private disposed;
    constructor(opts: ClaimedBotRuntimeOptions);
    /** 一等官方账号热更新：设置页保存可热改项后同步到运行中的 botConfig */
    syncLiveConfig(live: ImQQBotConfig): void;
    /** 按账号访问策略校验入站消息（通用跨平台：私聊同时匹配 senderId 与 peerId，群聊匹配 peerId） */
    private isAccessAllowed;
    /** 构建标准化的 ReplyTarget（附带官方 platformRef） */
    private buildReplyTarget;
    /** 入站消息幂等去重（防止 dsh-im 恢复重投或双路重复触发） */
    private markSeen;
    private unmarkSeen;
    /** 处理一条已认领机器人的入站信封（按会话串行化） */
    handleEnvelope(env: InboundEnvelope): Promise<{
        handled: boolean;
        reason?: string;
    }>;
    private processEnvelopeSerial;
    private tryHandleCommand;
    private enqueuePendingSilent;
    private buildUserBlocks;
    dispose(): Promise<void>;
}
//# sourceMappingURL=runner.d.ts.map