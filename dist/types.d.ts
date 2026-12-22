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
     * 被动回复锚点（2026-12-08 · SDK 1.1.0）。**发消息时当 `event_id` 用**。
     *
     * ⚠️ 别把它和交互事件的 `event.id` 搞混 —— SDK 里这是**两个不同的 id**：
     *   · `event.id`（交互 id，旧注释里写的那个）= 只给 `acknowledgeInteraction()` 回应 loading 用；
     *   · 本字段 = **外层包的 id**，也就是 QQ 侧认的 `event_id`；包上没有 id 时 SDK 自造
     *     `INTERACTION_CREATE:<event.id>`。
     * ⇒ 取值一律走 `ctx.replyTarget.eventId` / `ctx.eventId`，**不要**拿 `event.id` 顶上来，
     *   否则被动回复关联不上（回执被拒或落到错误的消息上）。
     *
     * 与 `msgId` 并存时 **以 `msgId` 为准**（SDK 1.1.0 的约定，此时 `eventId` 被丢弃）。
     * 由 `replyTargetOfInteraction()` 从 `ctx` 取出填上。
     */
    eventId?: string;
    /** 引用回复: 出站时带 message_reference 引用这条消息(由正文 [rf:短号] 标签触发, 2026-09-13) */
    referenceMessageId?: string;
    /** 通道平台扩展引用（官方 IM 栈如飞书使用：chatKey / messageKey / referrer 等，QQ 路径留空） */
    platformRef?: Record<string, unknown>;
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