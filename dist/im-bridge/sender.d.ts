import type { Logger } from '../types.js';
import type { QQBotSender } from '../transport/outbound-buffer.js';
import { type ChannelCapabilities, type ImCoreBotLike, type ImServiceLike, type InboundEnvelope, type SatoriElementLike } from './types.js';
interface InboundPeerContext {
    chatKey: string;
    chatType?: string;
    lastMessageKey?: string;
    referrer?: unknown;
    updatedAt: number;
}
export interface OfficialImSenderOptions {
    satoriId: string;
    platform: string;
    getIm: () => ImServiceLike | undefined;
    getFallbackBot?: () => ImCoreBotLike | undefined;
    logger: Logger;
}
export interface OfficialImSender extends QQBotSender {
    readonly capabilities: ChannelCapabilities;
    readonly satoriId: string;
    rememberInboundContext(env: InboundEnvelope, opts?: {
        updateLastMessage?: boolean;
    }): void;
    getPeerContext(peerId: string): InboundPeerContext | undefined;
    getImService(): ImServiceLike | undefined;
}
/** 本地文件异步转 `data:<mime>;base64,...`（不阻塞事件循环，直走 `im-core` 内存解码 `inlineResource`） */
export declare function toOfficialDataUrl(localPath: string): Promise<string | undefined>;
/** 构造平台无关 Satori 媒体 `<message>` 元素（普通对象，原生通过 `@deepseek-ai/satori-element` `isElement` 校验） */
export declare function buildOfficialMediaElement(kind: 'image' | 'video' | 'voice' | 'file', src: string, name?: string): SatoriElementLike;
/** 构造 `<markdown>` 元素（供 `ctx.im.stream` 走 `expandMarkdown` 渲染 GFM，而非纯文本） */
export declare function buildOfficialMarkdownElement(text: string): SatoriElementLike;
/** 本地路径转 `file://` URL（Windows 盘符路径经 `pathToFileURL` 规范编码） */
export declare function toOfficialFileUrl(localPath: string): string;
export declare function createOfficialImSender(opts: OfficialImSenderOptions): OfficialImSender;
export {};
//# sourceMappingURL=sender.d.ts.map