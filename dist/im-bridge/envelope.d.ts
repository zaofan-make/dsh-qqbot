/**
 * 官方 IM 栈事件 → 平台无关 InboundEnvelope 转换器。
 *
 * - `fromImMessageEvent(ev)`: 主路径（dsh-im `im/message` 瀑布流）
 * - `fromSatoriSession(session)`: 兜底路径（兼容 `cordis-plugin-im-core@5` 的 `session.message` 与旧 Satori v3）
 */
import type { ChatScope } from '../types.js';
import type { ImCommandLike, ImMessageEventLike, InboundEnvelope, InboundMediaItem, SatoriElementLike, SatoriSessionLike } from './types.js';
/** 拆解 satoriId（如 `lark:cli_abab8382cb381bcd` → `{ platform: 'lark', selfId: 'cli_abab8382cb381bcd' }`） */
export declare function parseSatoriBotId(satoriId: string): {
    platform: string;
    selfId: string;
};
/** 归一化 satoriId（平台段统一小写） */
export declare function normalizeSatoriBotId(satoriId: string): string;
/** 将官方 IM 的 ChatRef.type 映射为本插件的 ChatScope */
export declare function mapImChatScope(chatType: string | undefined, isDirect?: boolean): ChatScope;
export interface ExtractedElementSummary {
    text: string;
    media: InboundMediaItem[];
    mentionsSelf: boolean;
    mentionsAll: boolean;
}
/** 递归遍历 Satori Element 树，提取纯文本、媒体项与 @ 标记 */
export declare function extractElements(nodes: SatoriElementLike | readonly SatoriElementLike[] | undefined, selfId?: string): ExtractedElementSummary;
/** 剥离句首对本机器人的 @mention（支持飞书 `@机器人名`、`@ou_xxx` 与飞书原生占位符 `@_user_1`） */
export declare function stripLeadingBotMention(text: string, botHints?: readonly string[]): string;
/** 轻量斜杠命令解析兜底（当上游未给出 `message.command` 时使用） */
export declare function parseSlashCommand(text: string): ImCommandLike | undefined;
/** 主路径转换：`dsh-im` 的 `ImMessageEvent` → `InboundEnvelope` */
export declare function fromImMessageEvent(ev: ImMessageEventLike, botLabel?: string): InboundEnvelope;
/**
 * 兜底路径转换：纯 `cordis-plugin-im-core` 的 `Session` → `InboundEnvelope`
 * - 优先按 `cordis-plugin-im-core@5.0.2` 真实结构（`session.message` + `session.bot`）提取；
 * - 向下兼容旧版 Satori v3 扁平字段（`session.channelId` / `session.content`）。
 */
export declare function fromSatoriSession(session: SatoriSessionLike, botLabel?: string): InboundEnvelope;
//# sourceMappingURL=envelope.d.ts.map