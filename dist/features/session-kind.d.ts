/**
 * session-kind.ts —— 「当前是什么渠道 + 对方/群叫什么」（issue #79，2026-11-21）
 *
 * 问题：私聊消息注入格式（`[昵称 #ref]: "正文"`）与群聊几乎同构，插件全程没有
 * 任何"这是私聊/群聊"的显式标注 ⇒ 模型只能靠猜，实测把私聊判成群聊（按群规矩回复）。
 *
 * 名字来源（主人 2026-11-21 定：**直接走官方 API，不读台账**）：
 *   · 群聊：`GET /v2/groups/{group_openid}/info` → `group_name`
 *     （`api/group-admin.ts` 已有 `getGroupInfo`；30 QPM、需白名单权限，11253 = 无权限）
 *   · 私聊：`GET /v2/users/{user_openid}/info` → `username`
 *     （2026-11-17 官方新增的 `getUserInfo`，唯一一条还开着的"拿名字"的路）
 * 两者都**缓存 + 后台预取**：注入是同步回调，绝不能在回合里等网络；
 * 拿不到就只写"群聊/私聊"，不编名字。
 *
 * 注入方式：由 `session-manager` 以**独立 user/message 事件**注入
 * （`source.kind = 'qqbot:session-kind'`；带 `qqbot:` 前缀是维护手册 §11.21 的硬要求，
 * 否则 dock 聊天视图会把注入内容当成对方说的话）。不拼进真实用户消息的 content。
 */
import type { BotGroupState } from '../api/group-admin.js';
/** `getGroupInfo` / `getUserInfo` 的最小形状（只用到这两个） */
export interface SessionKindClient {
    getGroupInfo?: (gid: string) => Promise<{
        ok?: boolean;
        data?: {
            group_name?: string;
        };
    } | undefined>;
    getUserInfo?: (openid: string) => Promise<{
        ok?: boolean;
        data?: {
            username?: string;
        };
    } | undefined>;
}
/** 同步读群名缓存（注入时用）：未命中返回空串 */
export declare function cachedGroupName(botId: string, gid: string): string;
/** 同步读使用者昵称缓存（注入时用） */
export declare function cachedUserName(botId: string, openid: string): string;
/** 记下入站消息自带或刚解析的昵称（私聊 `senderName`、群名片），比 API 快且免费；名字变更时立即刷新 */
export declare function rememberUserName(botId: string, openid: string, name: string): void;
/** 手动写入群名（别处已经拿到时用，例如群名接口的调用方） */
export declare function rememberGroupName(botId: string, gid: string, name: string): void;
/**
 * 后台拉群名并缓存（**不阻塞**当前回合）。没有缓存时，这一轮注入只能写"群名未取到"，
 * 下一轮就有了。失败也写空串（短 TTL），免得对着没权限的群每轮打接口。
 */
export declare function prefetchGroupName(client: SessionKindClient | undefined, botId: string, gid: string): void;
/** 后台拉用户名并缓存；已有未过期缓存时跳过（省一次接口调用） */
export declare function prefetchUserName(client: SessionKindClient | undefined, botId: string, openid: string): void;
export interface SessionKindInfo {
    /** `group` = 群聊；`c2c` = 私聊 */
    kind: 'group' | 'c2c';
    /** 群名 / 对方昵称；取不到为空串 */
    name: string;
    /** QQ 为群/用户 openid；官方 IM（飞书/TG/Discord 等）为平台 chat_id */
    peerId: string;
    /** 渠道平台标识（缺省或 `'qq'` 表示自研 QQ 通道；`'lark'`/`'telegram'`/`'discord'` 等为官方 IM 通道） */
    platform?: string;
    /** 官方 IM 私聊对端真实用户 ID（当 `peerId` 为 `chat_id` 如飞书 `oc_xxx` 时，此处为对方 `ou_xxx`） */
    senderId?: string;
    /** 仅 QQ 群聊：缓存的机器人群内状态（角色 / 管理员权限授权 / 收消息模式 / 主动推送开关） */
    botState?: BotGroupState;
}
/**
 * 描述当前会话的渠道与名字（**同步**：内存缓存命中时零磁盘 I/O，仅缺失时懒读历史兜底）。
 *
 * @param dataRoot 数据根（读 `{dataRoot}/.qqbot/msg-history/…` 兜底用）
 * @param scope    `group` / `c2c`
 * @param peerId   QQ 为群/用户 openid；官方 IM 为平台 chat_id
 * @param peerName 入站消息自带的昵称（私聊 senderName / 群名片），优先级最高
 * @param opts     可选多平台元信息（`platform` / `senderId`）
 */
export declare function describeSessionKind(dataRoot: string, botId: string, scope: string, peerId: string, peerName?: string, opts?: {
    platform?: string;
    senderId?: string;
}): SessionKindInfo;
/** 把缓存的 bot_state 压成一行简洁事实，便于 AI 直观知晓本群权限边界 */
export declare function formatBotGroupStateLine(state: BotGroupState | undefined): string;
/**
 * 拼注入正文（调用方包进 `<system-reminder>`，放进**独立**的 user/message 事件）。
 *
 * 只陈述事实 + 一句用途提醒，不写"请按群规矩回复"这种指令 ——
 * 宿主实测：框架文本容易被模型当成模板复述出来。
 *
 * - QQ 通道：保持既有尾号格式，零变更；
 * - 官方 IM 通道（飞书/Telegram/Discord/Slack 等）：提供完整 `chat_id` 与对端用户 ID，
 *   既让 AI 一眼认清当前在和谁/在哪个群对话，也方便兜底调用平台工具（如 `lark-cli`）时直接使用精确坐标。
 */
export declare function buildSessionKindHint(info: SessionKindInfo): string;
//# sourceMappingURL=session-kind.d.ts.map