import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import type { SessionManager } from '../session/index.js';
export interface HubNotice {
    /** 事件类型(文案前缀/分类用) */
    kind: 'join_request' | 'member_add' | 'add_robot' | 'del_robot' | 'member_remove' | 'msg_reject' | 'msg_receive' | 'member_role_change' | 'bot_permission_change' | 'bot_recv_scope_change';
    /** 群 openid */
    gid: string;
    /** 群内成员/操作者 openid(有则给) */
    memberOpenid?: string;
    /** 昵称(join_request 有 username; member_add 事件不带) */
    name?: string;
    /** 额外说明(申请来源/验证/风险等) */
    extra?: string;
    /** member_remove 专用：本地名单删除尚未立即落盘、已进入延迟重试队列时为 true */
    removalPending?: boolean;
}
/**
 * 回合安全地把一条"模拟用户消息"append 进目标会话(web 流可见、不唤醒、不坏记录)。
 * 优先级: ①agent.whenIdle() 空闲后 session.append; ②无 whenIdle 时 agent.inject(宿主回合安全)。
 * @returns 'ok' | 'no-agent' | 'no-append' | 'busy' | 'fail'
 */
export declare function safeAppendUserMessage(agent: unknown, text: string, logger: Logger): Promise<'ok' | 'no-agent' | 'no-append' | 'busy' | 'fail'>;
/**
 * 群事件 → 群组管理器会话(hub)注入。hubSessionId 空/hubNotify=false → 'no-hub'。
 * 会话寻址: manager.findBySessionId(hubSessionId)(宿主 QQ 会话 record, fork 后仍为当前 id)。
 * @returns 'ok' | 'no-hub' | 'no-session' | 其它见 safeAppendUserMessage
 */
export declare function notifyGroupHub(manager: SessionManager, config: ImQQBotConfig, logger: Logger, ev: HubNotice): Promise<string>;
/**
 * 判断某 scope/peer 是否就是群组管理器(hub)会话绑定的目标(2026-09-11):
 * 事件/poll 通知申请所在群前调用——申请群即 hub 群时, hub 注记已覆盖,
 * 再对同一会话 notifyGroup/wakeGroup 就是重复。返回 true=应跳过。
 */
export declare function isHubPeerOf(manager: SessionManager, config: ImQQBotConfig, scope: 'group' | 'c2c', peerId: string): Promise<boolean>;
/**
 * 唤醒指定会话的 LLM: 把 text 作为"用户消息" followup 给该会话的 agent,
 * AI 开回合即可主动处理。可用于 hub 轮询唤醒, 也可跨会话发送+唤醒(工具用)。
 * @returns 'ok' | 'no-session' | 'no-followup' | 'fail'
 */
export declare function wakeSessionAgent(manager: SessionManager, sessionId: string, logger: Logger, text: string): Promise<string>;
/**
 * 唤醒群组管理器会话的 LLM(轮询用): 把待审批摘要 followup 给 hub 会话的 agent,
 * AI 开回合即可主动处理(查列表/按主人指令批拒)。不依赖普通群会话。
 * @returns 'ok' | 'no-hub' | 'no-session' | 'no-followup'
 */
export declare function wakeHubAgent(manager: SessionManager, config: ImQQBotConfig, logger: Logger, text: string): Promise<string>;
/** GROUP_MEMBER_ADD: 新成员入群 → 记成员台账(事件无 username, 只落 openid)+ hub 通知 */
export declare function handleGroupMemberAddEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/** GROUP_ADD_ROBOT: 机器人被拉进新群 → 记群台账(known-chats group 首见 + 清除旧 leftAt)+ hub 通知 */
export declare function handleGroupAddRobotEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/** GROUP_DEL_ROBOT: 机器人被移出群 → 标记台账 leftAt（后续定时/主动推送自动跳过）+ hub 通知 */
export declare function handleGroupDelRobotEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/** GROUP_MEMBER_REMOVE: 群成员退群/被移出 → 清理本地成员台账 + hub 通知 */
export declare function handleGroupMemberRemoveEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/** FRIEND_ADD: 用户添加/重新添加机器人为好友 → 清除私聊台账 leftAt，恢复可投递状态 */
export declare function handleFriendAddEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
}): Promise<boolean>;
/** FRIEND_DEL: 用户删除机器人好友 → 标记私聊台账 leftAt */
export declare function handleFriendDelEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
}): Promise<boolean>;
/** GROUP_MSG_REJECT / C2C_MSG_REJECT: 群或用户关闭机器人主动消息 → 标记台账 rejectAt */
export declare function handleMsgRejectEvent(data: unknown, scope: 'group' | 'c2c', opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/** GROUP_MSG_RECEIVE / C2C_MSG_RECEIVE: 群或用户重新开启机器人主动消息 → 清除台账 rejectAt */
export declare function handleMsgReceiveEvent(data: unknown, scope: 'group' | 'c2c', opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/**
 * GROUP_BOT_PROACTIVE_MSG_CHANGE（2026-12-11 官方新增事件，intent 1<<25）：
 * 群主或管理员开启/关闭机器人主动消息开关 → 同步写入 rejectAt / rejectCleared。
 */
export declare function handleGroupBotProactiveMsgChangeEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/**
 * GROUP_MEMBER_ROLE_CHANGE（2026-12-11 官方新增事件，intent 1<<25）：
 * 群成员角色变更（当前 QQ 官方仅推送机器人自身，同时兼容未来可能扩展到其他群友）→
 *   1) 通过 botState / bot-self.json / 一次按需 getBotState 精准判定是否为本机器人自身；
 *   2) 立即失效该群 bot_state 与开发者高配额缓存；
 *   3) 静默注入该群活跃会话上下文：机器人自身写「【你的身份变化】」，其他群友写「【群成员身份变更】群友名字」；
 *   4) 同步转发至群管 Hub（若该群本身即 Hub 群且静默注入成功则不重复注入）。
 */
export declare function handleGroupMemberRoleChangeEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/**
 * GROUP_BOT_PERMISSION_CHANGE（2026-12-11 官方新增事件，intent 1<<25）：
 * 机器人管理员权限项变更 → 失效 bot_state 缓存 + 静默注入本群上下文 + 转发 Hub。
 */
export declare function handleGroupBotPermissionChangeEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/**
 * GROUP_BOT_RECV_SCOPE_CHANGE（2026-12-11 官方新增事件，intent 1<<25）：
 * 机器人群内接收消息范围变更 → 失效 bot_state 缓存 + 静默注入本群上下文 + 转发 Hub。
 */
export declare function handleGroupBotRecvScopeChangeEvent(data: unknown, opts: {
    config: ImQQBotConfig;
    logger: Logger;
    manager: SessionManager;
}): Promise<boolean>;
/** 与 chat-ledger / middleware-setup / scheduler 统一的台账目录（始终走 stickerDirOf(config)，支持自定义 sticker.dataDir） */
export declare function joinDataDir(config: ImQQBotConfig): string;
//# sourceMappingURL=group-hub.d.ts.map