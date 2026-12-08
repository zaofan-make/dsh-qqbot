/**
 * dsh-im-qqbot 插件内部类型定义
 */
/** 会话作用域 */
export type ChatScope = 'c2c' | 'group';
/** QQ 回复目标 */
export interface ReplyTarget {
    scope: ChatScope;
    targetId: string;
    msgId?: string;
    /**
     * 交互事件的 `event_id`（2026-12-08 · SDK 1.1.0）。
     *
     * 按钮回调（`INTERACTION_CREATE`）自带一个 `id`，拿它回执走**被动回复**、不占主动消息额度。
     * `ReplyTarget` 同时带 `msgId` 与 `eventId` 时 **以 `msgId` 为准**（SDK 1.1.0 的约定）。
     * 由 `replyTargetOfInteraction()` 从事件里取出来填上。
     */
    eventId?: string;
    /** 引用回复: 出站时带 message_reference 引用这条消息(由正文 [rf:短号] 标签触发, 2026-09-13) */
    referenceMessageId?: string;
}
/** QQ 入站消息（简化） */
export interface QQInboundMessage {
    content?: string;
    senderId: string;
    groupOpenid?: string;
    replyTarget: ReplyTarget;
    attachments?: QQAttachment[];
}
/** QQ 附件 */
export interface QQAttachment {
    contentType: string;
    filename?: string;
    url?: string;
    size?: number;
}
/** SDK 原始消息附件（snake_case 字段，来自 QQ 网关 C2C_MESSAGE_CREATE） */
export interface RawAttachment {
    content_type: string;
    filename: string;
    size: number;
    url: string;
    asr_refer_text?: string;
    width?: number;
    height?: number;
    [key: string]: unknown;
}
/** 插件 Logger 接口 */
export interface Logger {
    info(msg: string, ...args: unknown[]): void;
    warn(msg: string, ...args: unknown[]): void;
    error(msg: string, ...args: unknown[]): void;
    debug(msg: string, ...args: unknown[]): void;
}
//# sourceMappingURL=types.d.ts.map