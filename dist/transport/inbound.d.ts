import { type WakeOrigin } from '../features/ext-inbound.js';
import type { SessionManager } from '../session/index.js';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
/**
 * 统一读取消息的 `message_scene.ext` 字符串数组（2026-12-18 修）：
 *   `@tencent-connect/qqbot-nodejs` SDK 解码后的消息对象上是驼峰 `msg.messageScene.ext`，
 *   而旧代码只读蛇形 `msg.message_scene.ext`，导致实机引用兜底（ref_msg_idx）永远读空。
 *   按 `messageScene.ext` → `message_scene.ext` → `raw.message_scene.ext` → `raw.messageScene.ext` 顺次提取。
 */
export declare function extractMessageSceneExt(msg: {
    messageScene?: {
        ext?: unknown;
    };
    message_scene?: {
        ext?: unknown;
    };
    raw?: unknown;
} | null | undefined): string[];
export interface ResolvedQuote {
    /** SDK 给的被引用消息索引（msg_idx）—— 本地台账回查用 */
    refKey?: string;
    text?: string;
    entry?: {
        senderId?: string;
        content?: string;
    };
    /**
     * ★ 2026-11-14：被引用消息**是谁发的**。
     *
     * 为什么要有：QQ 引用消息（message_type=103）的 `msg_elements` 元素里，
     *   官方文档写了 `author`（"该元素对应的消息发送者"），但**官方事件示例里这条根本没填**
     *   —— 两份独立证据（官方 103 示例 + 495258544 分支的实测）都指向"线上不下发"。
     *   于是引用块只能显示"被引原文"，模型永远不知道那句话是谁说的。
     *
     * 来源优先级（高 → 低）：
     *   ① `msg_elements[].author`（哪天腾讯填了就能直接用，见 inbound 里的提取）
     *   ② **本地台账** `msg-content.jsonl` 的 `n`/`s`（入站那一刻我们自己记的，最可靠）
     * 两者都没有时留空 —— 引用块会退化成原来的"无条件样子"，不编造名字。
     */
    senderName?: string;
    senderId?: string;
    attachments?: {
        contentType?: string;
        url?: string;
        filename?: string;
        asrText?: string;
    }[];
}
/**
 * 群消息时间头：同一会话**同一分钟内只注入一次**。
 *
 * 2026-10-01 主人要求（省 token）：「同一分钟的消息或聚合消息不重复显示时间」。
 * 原来每轮入站都无条件在最前面加 `[YYYY-MM-DD 周X HH:MM]` —— 同一分钟里连发几轮 / 聚合一波，
 * 上下文里就堆出好几行一模一样的时间头（每行 ~25 字符，纯浪费）。
 * 现在同分钟内的后续回合不再重复注入：时间信息不变（最近那条时间头就是当前时间），信息量零损失。
 *
 * @param cache 会话 → 上次时间头（进程内缓存，重启自然清空 → 重启后第一条会重新带上）
 * @returns 要注入的时间行（形如 `[2026-10-01 周四 20:47]`），本次不需注入时返回 null
 */
export declare function groupTimeHead(cache: Map<string, string>, scope: string, peerId: string, now?: Date): string | null;
/**
 * 这次唤醒是**谁发起的**（`WakeContext.origin` 的来源）。
 *
 * 判据（2026-11-30，审查 A4 抓出的真 bug：不加这个，定时任务会按路人的聊天被降权）：
 *   · `features/scheduler.ts` 伪造入站时带 `qqInboundForceWakeReason: 'scheduled-task'` ⇒ `scheduled`；
 *   · 插件自己合成的消息**没有真实 message_id**（scheduler / `debounce.injectSynthetic` 都是 `''`）⇒ `synthetic`；
 *   · 其余 = 真人 QQ 消息 ⇒ `message`。
 *
 * 为什么先认 reason 再认 message_id：`scheduled` 也满足"没有 message_id"，
 * 顺序反过来就永远判不出定时任务。
 *
 * ★ 导出**只为测试**（2026-11-30 审查 B3：这个判据 0 覆盖，判错了没人知道）。
 *   不属于对外 API，别在别处 import 它。
 */
export declare function wakeOriginOf(msg: {
    messageId?: string;
}, mwState: Record<string, unknown> | undefined): WakeOrigin;
/**
 * 处理 QQ 入站消息（已经过 SDK 中间件链）
 */
export declare function handleInbound(rawMsg: unknown, manager: SessionManager, config: ImQQBotConfig, logger: Logger, state?: Record<string, unknown>): Promise<void>;
/**
 * 图片预检专用下载(2026-09-13): 直接用 node:https 取 Buffer, **不经 attachment.ts 的 download()**
 * —— 那个带 SSRF 防护(assertSafeHostname), 在宿主环境里会静默失败(实测: 手工 https 能下、运行时却命中不了)。
 * 任何失败 → undefined(调用方当"判不了"处理, 绝不拦消息)。
 */
type ImageFetcherFn = (url: string, maxBytes?: number) => Promise<Buffer | undefined>;
export declare function __setImageFetcherForTest(fn: ImageFetcherFn | undefined): void;
export declare function buildQuoteBlock(quote: ResolvedQuote | undefined, stickerDir: string, imgCtx?: ImageResolveContext): string;
/**
 * Layer 2 成品：引用块 + 紧随其后的 `[当前]`（短标记见 markers.ts）。
 * ⚠️ 历史行请用 {@link buildQuoteBlock} —— 那边不该出现 `[当前]` 标记。
 */
export declare function buildQuotePart(quote: ResolvedQuote | undefined, stickerDir: string, imgCtx?: ImageResolveContext): string;
export interface ImageResolveContext {
    dataRoot?: string;
    chatKey?: string;
    logger?: Logger;
}
/**
 * 结构化消息元素提取（API v2 message_type=101 并行消息 / 102 合并转发聊天记录）：
 * 递归从 msg_elements[] 提取文本（支持 102 嵌套子元素，最多 6 层防环）并清洗 BiDi 不可见字符；
 * 若 msg.content 已包含相同内容则跳过防重复。
 */
export declare function extractStructuredMsgElements(msg: {
    msgType?: number;
    content?: string;
    msgElements?: Array<{
        content?: string;
        msg_idx?: string;
        message_type?: number;
        msg_elements?: unknown[];
        msgElements?: unknown[];
    }>;
}): string;
/**
 * Layer 3: 带发送者标签的用户消息
 * 引用消息功能开启时, 每条入站都带**短消息号**(msgRef, 形如 0913a; 群聊挂发送者标签, 私聊独立一行)
 * —— AI 想引用对方时在正文写 [rf:短号](2026-09-13 主人定: 短号省 token, 台账见 msg-index.ts)。
 * 群聊标签的形状(2026-09-15 定稿, 与历史行同口径):
 *   没被 @  → `[昵称 #短号]`            ← 不带 openid(省 token; 32 位 id 每行 20+ token)
 *   被 @ 了 → `[昵称 (openid) #短号]` + 正文后 ` (@you)`  ← 要回 @ 他/认人才给 id
 *   短号两边都留(引用标记 + id_lookup 反查 openid 的入口, 不能省)。
 * ★ 2026-11-13：标签里的名字改用"显示名"（可带群名片后缀），`#短号` 位置与格式**不变**。
 */
export declare function buildUserMessage(userContent: string, quotePart: string, senderId: string, senderName: string | undefined, isGroup: boolean, wasMentioned: boolean, msgRef: string, memberNick?: string, 
/** 白名单第一位的 openid（主人）—— 仅用于"撞名时附 id"，不影响 @ 逻辑 */
ownerOpenid?: string, 
/** 白名单第一位的显示名（台账反查）—— 同上 */
ownerName?: string, ownerNick?: string): string;
export {};
//# sourceMappingURL=inbound.d.ts.map