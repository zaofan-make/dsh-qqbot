import type { ChatScope } from '../types.js';
import type { ChannelInfo } from '../features/channel-capabilities.js';
import type { SatoriElementLike } from './types.js';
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
/** 按钮权限与归属校验结果 */
export type ButtonClickAuthResult = {
    ok: true;
    record: RegisteredOfficialButton;
} | {
    ok: false;
    code: 'not-ours' | 'expired' | 'wrong-chat' | 'forbidden' | 'duplicate';
    toast?: string;
};
/**
 * 单个官方 IM 机器人的有界按钮注册表：
 * - 按 FIFO + TTL 自动淘汰旧按钮，防止长跑进程内存增长；
 * - 统一承担发送失败回滚、跨会话校验、权限校验与双路/连点去重。
 */
export declare class OfficialButtonRegistry {
    private readonly records;
    private readonly seenEventIds;
    private readonly recentClicks;
    private readonly maxEntries;
    private readonly ttlMs;
    constructor(opts?: {
        maxEntries?: number;
        ttlMs?: number;
    });
    /** 判断按钮 ID 是否由本插件签发 */
    static isOurs(buttonId: string): boolean;
    /** 登记一个交互按钮并返回本插件签发的唯一短 ID */
    register(spec: Omit<RegisteredOfficialButton, 'id' | 'createdAt'>, now?: number): RegisteredOfficialButton;
    /** 发送失败时撤销刚登记的按钮条目，避免残留无效记录 */
    rollback(ids: readonly string[]): void;
    /** 查询未过期的按钮元数据 */
    get(buttonId: string, now?: number): RegisteredOfficialButton | undefined;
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
    private prune;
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