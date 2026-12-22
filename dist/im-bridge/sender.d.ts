import type { Logger } from '../types.js';
import type { QQBotSender } from '../transport/outbound-buffer.js';
import type { ChannelCapabilities, ImServiceLike, InboundEnvelope, SatoriElementLike, SatoriFragmentLike } from './types.js';
interface InboundPeerContext {
    chatKey: string;
    lastMessageKey?: string;
    referrer?: unknown;
    updatedAt: number;
}
export interface OfficialImSenderOptions {
    satoriId: string;
    platform: string;
    getIm: () => ImServiceLike | undefined;
    getFallbackBot?: () => {
        sendMessage?: (channelId: string, content: SatoriFragmentLike, ...rest: unknown[]) => Promise<unknown>;
    } | undefined;
    logger: Logger;
}
export interface OfficialImSender extends QQBotSender {
    readonly capabilities: ChannelCapabilities;
    readonly satoriId: string;
    rememberInboundContext(env: InboundEnvelope): void;
    getPeerContext(peerId: string): InboundPeerContext | undefined;
}
/** 构造平台无关 Satori 媒体 `<message>` 元素（普通对象，原生通过 `@deepseek-ai/satori-element` `isElement` 校验） */
export declare function buildOfficialMediaElement(kind: 'image' | 'video' | 'voice' | 'file', src: string, name?: string): SatoriElementLike;
/** 本地路径转 `file://` URL（Windows 盘符路径经 `pathToFileURL` 规范编码） */
export declare function toOfficialFileUrl(localPath: string): string;
export declare function createOfficialImSender(opts: OfficialImSenderOptions): OfficialImSender;
export {};
//# sourceMappingURL=sender.d.ts.map