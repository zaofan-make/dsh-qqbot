import type { ChatScope } from '../types.js';
import type { ChannelInfo } from '../features/channel-capabilities.js';
import { type SatoriElementLike } from './types.js';
/** 本插件签发的官方 IM 交互按钮统一前缀（非此前缀的按钮由宿主/其他插件自行处理，本桥接器绝不拦截） */
export declare const OFFICIAL_BUTTON_ID_PREFIX = "qqbot:btn:";
/** 规范化后的按钮权限约束（对齐 QQ 按钮 `action.permission` 语义） */
export interface OfficialButtonPermission {
    /** 0=仅指定用户可点；1=仅主人/管理员可点；2=所有人可点；3=身份组（非 QQ 降级为仅主人） */
    type: 0 | 1 | 2 | 3;
    /** `type === 0` 时允许点击的用户 ID 列表 */
    specifyUserIds?: string[];
}
/** 登记在内存中的按钮元数据（绑定到具体机器人与具体会话） */
export interface RegisteredOfficialButton {
    readonly id: string;
    readonly chatKey: string;
    readonly scope: ChatScope;
    readonly peerId: string;
    /** 原始动作类型：1=回调型按钮，2=指令/发送文本型按钮 */
    readonly actionType: 1 | 2;
    /** 按钮文案（展示给用户的标签） */
    readonly label: string;
    /** 点击后注入会话或透传的载荷文本 */
    readonly actionData: string;
    /** 点击后的原生 Toast 提示语（可选） */
    readonly toast?: string;
    /** 权限约束 */
    readonly permission: OfficialButtonPermission;
    /** 登记时间戳（毫秒） */
    readonly createdAt: number;
}
/** 按钮权限与归属校验结果（区分同事件重复投递 `duplicate-event` 与短窗口连点防抖 `rate-limited`） */
export type ButtonClickAuthResult = {
    ok: true;
    record: RegisteredOfficialButton;
    clickKey: string;
    clickToken: number;
    eventId?: string;
} | {
    ok: false;
    code: 'not-ours' | 'expired' | 'wrong-chat' | 'forbidden' | 'duplicate-event' | 'rate-limited';
    toast?: string;
};
/**
 * 单个官方 IM 机器人的有界按钮注册表：
 * - 两阶段提交：`stage()` 先写入在途暂存区 `pending`（在发送结算前绝不过期提前删除，也绝不淘汰既有已投递卡片），
 *   投递确认时调 `commit()` 转入正式区 `records`；投递结果不确定时调 `commitUncertain()` 转入独立有界区
 *   `uncertainRecords`（绝不淘汰已确认卡片）；明确失败时调 `abort()` 无损撤销；
 * - 防抖去重记录携带单调递增 `clickToken`，`unmarkClick()` 仅撤销仍归本次点击所有的记录，避免误清后续新点击的防抖窗。
 */
export declare class OfficialButtonRegistry {
    private readonly records;
    /** 正在发往平台、尚未结算的按钮暂存区（仅由 commit / commitUncertain / abort 结算，不按时间提前清理） */
    private readonly pending;
    /** 投递结果不确定（uncertain）的按钮独立有界存储，避免一次不确定发送淘汰其他已确认卡片的按钮 */
    private readonly uncertainRecords;
    private readonly seenEventIds;
    private readonly recentClicks;
    private nextClickToken;
    private readonly maxEntries;
    private readonly ttlMs;
    constructor(opts?: {
        maxEntries?: number;
        ttlMs?: number;
    });
    /** 判断按钮 ID 是否由本插件签发 */
    static isOurs(buttonId: string): boolean;
    /**
     * 阶段 1（暂存）：为即将发送的卡片签发按钮 ID 并写入 `pending` 在途暂存区。
     * 不会淘汰 `records` 中任何已投递卡片的按钮，且一直存活至发送结算（commit / commitUncertain / abort）。
     */
    stage(spec: Omit<RegisteredOfficialButton, 'id' | 'createdAt'>, now?: number): RegisteredOfficialButton;
    /**
     * 阶段 2a（确认提交）：卡片已确认送达时，将暂存区按钮转入正式区 `records` 并执行有界 FIFO 淘汰。
     */
    commit(ids: readonly string[], now?: number): void;
    /**
     * 阶段 2b（不确定提交）：卡片投递结果不确定时转入独立 `uncertainRecords`（单独有界淘汰），
     * 既保留潜在已送达卡片的交互能力，又绝不淘汰其他会话已确认送达的按钮。
     */
    commitUncertain(ids: readonly string[], now?: number): void;
    /** 阶段 2c（撤销）：卡片明确发送失败时仅删除暂存区条目，绝不影响既有已投递卡片 */
    abort(ids: readonly string[]): void;
    /** 一步直接登记并提交（供单测或无需两阶段回滚的场景调用） */
    register(spec: Omit<RegisteredOfficialButton, 'id' | 'createdAt'>, now?: number): RegisteredOfficialButton;
    /** 兼容别名：撤销暂存、不确定或已登记条目 */
    rollback(ids: readonly string[]): void;
    /** 查询未过期的按钮元数据（依次检索正式区、在途暂存区与不确定区，不提前删除仍在途的暂存项） */
    get(buttonId: string, now?: number): RegisteredOfficialButton | undefined;
    /** 校验当前操作者是否满足按钮权限（供入队前与出队前实时复核共用） */
    static checkPermission(permission: OfficialButtonPermission, userId: string, owners: ReadonlySet<string>): {
        ok: true;
    } | {
        ok: false;
        toast: string;
    };
    /**
     * 当异步入站管线在明确未提交前失败或运行时已释放时，撤销本次点击写入的去重记录：
     * 仅当 `recentClicks` 中仍归本次 `clickToken` 所有时才删除防抖键，绝不误删后续新点击写入的防抖保护。
     */
    unmarkClick(eventId?: string, clickKey?: string, clickToken?: number): void;
    /**
     * 同步校验一次按钮点击事件（归属 / 过期 / 跨会话 / 双路去重 / 连点去重 / 权限）：
     * 必须在回调进入第一个 `await` 前完成，便于在飞书 1.5s 窗口内立刻返回原生 Toast。
     */
    verifyClick(params: {
        buttonId: string;
        chatKey: string;
        userId: string;
        messageId?: string;
        eventId?: string;
        owners: ReadonlySet<string>;
        now?: number;
    }): ButtonClickAuthResult;
    clear(): void;
    get size(): number;
    get pendingSize(): number;
    get uncertainSize(): number;
    private prune;
    private pruneUncertain;
    private markSeenEvent;
    private pruneSeenEvents;
    private pruneRecentClicks;
}
/** 按钮卡片构造结果 */
export interface BuiltButtonCardResult {
    /** 可直接传给 `im.send(chatKey, element, opts)` 的 Satori `<message>` 元素树 */
    element: SatoriElementLike;
    /** 本次在注册表中新登记的交互按钮 ID 列表（若发送失败需调用 `registry.rollback(registeredIds)`） */
    registeredIds: string[];
    /** 实际纳入卡片的按钮总数（含外链与交互按钮） */
    buttonCount: number;
}
/**
 * 将 Markdown 正文 + QQ/跨平台 `keyboard` 对象翻译为标准 Satori 按钮卡片元素树。
 *
 * - 若渠道不支持任何按钮，或 `keyboard` 中没有可渲染的有效按钮，返回 `null`（调用方应退回普通 `sendMarkdown`）；
 * - 自动按运行时探测到的 `channel.limits.buttonsPerRow` / `buttonRows` 折行与限额裁剪，防止触发平台硬限制报错。
 */
export declare function buildOfficialButtonCardElement(params: {
    markdownText: string;
    keyboard: unknown;
    channel: ChannelInfo;
    registry: OfficialButtonRegistry;
    chatKey: string;
    scope: ChatScope;
    peerId: string;
}): BuiltButtonCardResult | null;
//# sourceMappingURL=buttons.d.ts.map