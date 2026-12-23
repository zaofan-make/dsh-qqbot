/**
 * 纯函数：把 known-chats.jsonl 或 group-members.jsonl 的多行按对象键合并压缩为每对象一行，
 * 保留最新昵称、头像、unionGroupId 以及退群/拒收状态（不因最新一行是事件行而丢昵称，也不因压缩丢失状态）。
 */
export declare function compactLedgerLines(raw: string): string;
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
export interface KnownChatLine {
    ts: number;
    scope: 'group' | 'c2c';
    id: string;
    name?: string;
    /** 跨 AppID 同群标识（2026-11-16 官方新增 union_group_openid） */
    unionGroupId?: string;
    /** 退群/删好友时间戳（GROUP_DEL_ROBOT / FRIEND_DEL）；收到新消息或 GROUP_ADD_ROBOT 时清除 */
    leftAt?: number;
    /** 显式清除 leftAt（重新入群） */
    leftCleared?: boolean;
    /** 主动消息被关闭时间戳（GROUP_MSG_REJECT / C2C_MSG_REJECT） */
    rejectAt?: number;
    /** 拒收原因 */
    rejectReason?: string;
    /** 显式清除 rejectAt（GROUP_MSG_RECEIVE / C2C_MSG_RECEIVE 重新开启） */
    rejectCleared?: boolean;
}
/** 群成员行(本地兜底名单: 官方成员列表未开放, 用"见过的发言者"近似) */
export interface KnownGroupMember {
    ts: number;
    gid: string;
    mid: string;
    name?: string;
    /** 2026-11-16 官方新增 author.avatar 或 /v2/users/{id}/info 头像 URL */
    avatar?: string;
}
/** 台账文件路径(与图库同 dataDir, host 侧可经 sticker store 推导) */
export declare function ledgerPath(dataDir: string): string;
/** 群成员台账路径(同 dataDir) */
export declare function groupMembersPath(dataDir: string): string;
/** 由 dsh-qqbot 侧写入(中间件); host 侧只读聚合 */
export declare function appendLedger(dataDir: string, line: KnownChatLine): void;
/** 由 dsh-qqbot 侧写入一条"群成员发言"(中间件); host 侧读聚合出可禁言名单 */
export declare function appendGroupMember(dataDir: string, line: KnownGroupMember): void;
/**
 * 读某群的本地成员清单(聚合: 每成员保留最近昵称/最近时间/发言次数, 按最近发言倒序)
 *
 * @param limit 最多返回几条；`0` = 不限。
 *   ★ Batch 3.6：`lookupGroupMemberName` 建索引时必须传 0 —— 原来固定截断 300，
 *   多群（比如 350 个跨群成员）时会按"全局最近发言"把冷群成员挤出去，
 *   结果 @ 别人查不到昵称、退化成 openid 前 6 位。
 */
export declare function readGroupMembers(dataDir: string, gid?: string, limit?: number): Array<{
    gid: string;
    mid: string;
    name?: string;
    avatar?: string;
    lastSeen: number;
    count: number;
}>;
/** host 侧读台账文件(不存在/坏行容错), 返回按 ts 升序的行 */
export declare function readLedger(dataDir: string): KnownChatLine[];
export interface AggregatedKnownChat {
    scope: 'group' | 'c2c';
    id: string;
    name?: string;
    unionGroupId?: string;
    leftAt?: number;
    rejectAt?: number;
    rejectReason?: string;
    lastSeen: number;
    count: number;
}
/**
 * 聚合"最近聊过的对象"(供下拉 + 主动推送前状态查询): 每对象保留最近 ts/最近昵称 + 消息数 + 退群/拒收状态。
 * c2c 优先展示昵称; group 无群名, name=该群最近发言者昵称。
 */
export declare function aggregateKnownChats(lines: KnownChatLine[], limit?: number): AggregatedKnownChat[];
/**
 * 查询某群/私聊的投递状态（是否已退群/删好友、是否关闭主动消息）。
 * 合并磁盘缓存与内存待写覆盖层：即使 appendLedger 的 WriteStream 尚未刷盘，
 * 也能立即反映最新的退群/重入/恢复/拒收状态。
 */
export declare function getChatDeliveryStatus(dataDir: string, scope: 'group' | 'c2c', id: string): {
    leftAt?: number;
    rejectAt?: number;
    rejectReason?: string;
    unionGroupId?: string;
};
/** 台账文件大小(给 host 状态用; 不存在返回 0) */
export declare function ledgerSize(dataDir: string): number;
/**
 * 异步安全移除某群某成员的本地记录：
 * - 先登记到待删表，按文件串行化等待已有写流刷盘后原子过滤替换；
 * - 传入 `opts.isStillValid` 时在最终删除前复核退群代次，若成员已重新入群则保留其新记录；
 * - 若因持续并发写入或关流失败未能立即完成，保留待删项并自动排期续删，返回 false（不谎报已删）。
 * @returns true = 已确认完成清理（或因成员重新入群而无需删除）；false = 尚在待删队列等待续删
 */
export declare function removeGroupMemberAsync(dataDir: string, gid: string, mid: string, opts?: {
    isStillValid?: () => boolean;
    onSettled?: () => void;
}): Promise<boolean>;
/**
 * 移除某群某成员的本地记录(同步版，保留兼容)。
 * 重写文件剔除该 gid+mid 的所有行; 文件不存在/无匹配则不动。
 */
export declare function removeGroupMember(dataDir: string, gid: string, mid: string): void;
/** mid → 昵称（查群成员台账；查不到返回 undefined） */
export declare function lookupGroupMemberName(dataDir: string, gid: string, mid: string): string | undefined;
/**
 * 把正文里 @ **别人**的 `<@openid>` 换成 `@昵称`。
 *
 * 2026-10-01 主人实测：「别人 @ 别人怎么没转换成昵称，依然是 id」——
 *   群消息里 @ 别人时 content 带 32 位 openid，原样喂给 AI 谁也看不出 @ 的是谁（而且吃 token）。
 *   · 昵称查**群成员台账**（在群里发过言的人都有）；查不到退化成 `@` + id 前 6 位（与 dock 侧 chatDisplayClean 同口径）。
 *   · **省 token**：`<@07B470BDA5052489D2D0532C2CC2A2EB>`(35 字符) → `@难崩`(3 字符)。
 *   · @**我自己**的标记早被 `replaceBotMention` 换成了 `@bot`，这里不会再碰到。
 *   · 只在群聊（有 gid）生效；查不到台账就不动（宁可留 id 也别瞎猜）。
 */
export declare function resolveMentionNames(text: string, dataDir: string, gid?: string, fallbackLookup?: (id: string) => string | undefined): string;
/** 中间件: 记录见过的群/私聊 + 群内发言成员(放 mentionGate 之前, 未@消息也流经) */
export declare function chatLedgerRecorder(dataDir: string): (ctx: MiddlewareContext, next: () => Promise<void>) => Promise<void>;
//# sourceMappingURL=chat-ledger.d.ts.map