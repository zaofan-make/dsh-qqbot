/**
 * 单个被认领官方 IM 机器人的 P0 运行时：
 * - 独立 per-chat `SessionManager`（sessionKey = `im:{platform}:{selfId}:{scope}:{peerId}`）
 * - 复用 `createOutboundHandler` 自动出站（正文 + `[MEDIA:...|localPath]` + 本地 markdown 图片 → `file://`）
 * - 内置斜杠命令（`/help` / `/new` / `/status` / `/stop` / `/im-send-file`），在 `im-session-commands` 之前拦截执行
 * - 飞书入站图片经 `ctx.im.format([msg], { style: 'line', media: true })` 原生转为 DSH `ImageBlock`
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import { SessionManager, type DshAgentRegistry } from '../session/index.js';
import { type OfficialImSender } from './sender.js';
import type { ImServiceLike, InboundEnvelope, SatoriFragmentLike } from './types.js';
export interface ClaimedBotRuntimeOptions {
    ctx: Context;
    agents: DshAgentRegistry;
    baseConfig: ImQQBotConfig;
    satoriId: string;
    platform: string;
    selfId: string;
    label?: string;
    getIm: () => ImServiceLike | undefined;
    getFallbackBot?: () => {
        sendMessage?: (channelId: string, content: SatoriFragmentLike, ...rest: unknown[]) => Promise<unknown>;
    } | undefined;
    logger: Logger;
    /** 允许单测注入已有 SessionManager 或自定义出站 */
    requireMention?: boolean;
}
export declare class ClaimedBotRuntime {
    readonly satoriId: string;
    readonly platform: string;
    readonly selfId: string;
    readonly label: string;
    readonly sender: OfficialImSender;
    readonly manager: SessionManager;
    private readonly botConfig;
    private readonly getIm;
    private readonly logger;
    private readonly seenMessages;
    private readonly peerChains;
    private readonly disposers;
    private disposed;
    constructor(opts: ClaimedBotRuntimeOptions);
    /** 构建标准化的 ReplyTarget（附带官方 platformRef） */
    private buildReplyTarget;
    /** 入站消息幂等去重（防止 dsh-im 恢复重投或双路重复触发） */
    private markSeen;
    /** 处理一条已认领机器人的入站信封（按会话串行化） */
    handleEnvelope(env: InboundEnvelope): Promise<{
        handled: boolean;
        reason?: string;
    }>;
    private processEnvelopeSerial;
    private tryHandleCommand;
    private buildUserBlocks;
    dispose(): Promise<void>;
}
//# sourceMappingURL=runner.d.ts.map