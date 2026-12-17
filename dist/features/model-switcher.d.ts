import type { QQBotSender } from '../transport/outbound-buffer.js';
import type { SessionManager } from '../session/session-manager.js';
import type { ModelSwitchMode, ModelSwitchModeUsed } from '../session/types.js';
import type { InteractionAckCode } from '../api/group-admin.js';
/** 切换方式确认卡片选项（含 cancel） */
export type SessionSwitchButtonAction = ModelSwitchMode | 'cancel';
/** 解析后的换会话确认按钮载荷 */
export interface ParsedSessionSwitchButton {
    reqId: string;
    action: SessionSwitchButtonAction;
}
/** 待确认切换方式的模型选型 */
export interface PendingModelSwitch {
    provider: string;
    model: string;
    name: string;
    effort?: string;
    /** 仅用于回执展示用户显式点选但被模型清洗掉时的原始请求档位 */
    requestedEffort?: string;
}
type ModelCardImpl = (target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, page?: number) => Promise<string>;
export declare function setModelCardImpl(ns: string, impl: ModelCardImpl | undefined): () => void;
/** 命令层调用：发模型选择卡片 */
export declare function sendModelCard(ns: string, target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, page?: number): Promise<string>;
/** 解析思考强度卡片的按钮 data：`eff:<idx>` 或 `eff:skip`。 */
export declare function parseEffortButton(data: string | undefined): {
    idx: number;
} | 'skip' | null;
/** 解析「切换方式」确认卡片的按钮 data：`msw:<reqId>:fork|fresh|inplace|cancel`。 */
export declare function parseSessionSwitchButton(data: string | undefined): ParsedSessionSwitchButton | null;
/** 根据实际执行结果构造诚实、清晰的模型切换回执文案 */
export declare function formatModelSwitchReceipt(pick: {
    provider: string;
    model: string;
    name: string;
}, applied: {
    effort?: string;
    superseded?: boolean;
    sessionChanged?: boolean;
    modeUsed?: ModelSwitchModeUsed;
    archiveRequested?: boolean;
    noCompletedTurnFallback?: boolean;
}, opts?: {
    requestedEffort?: string;
    noEffortOptions?: boolean;
    effortStale?: boolean;
}): string;
/** 「发思考强度卡片」的实现登记表（按实例 ns），给命令侧复用 */
type EffortPickerImpl = (target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, pick: {
    provider: string;
    model: string;
    name: string;
}) => Promise<string>;
/** bootstrap 装配期调用：把 controller 的强度卡片挂到实例 ns 上（返回按引用校验的注销闭包） */
export declare function setEffortPickerImpl(ns: string, impl: EffortPickerImpl | undefined): () => void;
/**
 * 命令侧入口：手动 `/bot-model provider/model` 选定后用这个**接着弹强度卡**，
 * 与卡片点击走同一条两步流程（2026-11-08 主人要求）。
 */
export declare function pickEffort(ns: string, target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, pick: {
    provider: string;
    model: string;
    name: string;
}): Promise<string>;
/** 「发切换方式确认卡片（是否换会话）」的实现登记表（按实例 ns），给命令侧带 effort 直切时复用 */
type SessionSwitchPickerImpl = (target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, pick: PendingModelSwitch) => Promise<string>;
/** bootstrap 装配期调用：把 controller 的换会话确认卡挂到实例 ns 上（返回按引用校验的注销闭包） */
export declare function setSessionSwitchPickerImpl(ns: string, impl: SessionSwitchPickerImpl | undefined): () => void;
/** 命令侧入口：带显式 effort 且会触发换会话时，先弹切换方式确认卡（按 ns 严格隔离，未命中 fail-closed） */
export declare function pickSessionSwitch(ns: string, target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, pick: PendingModelSwitch): Promise<string>;
export declare function parseModelButton(data: string | undefined): {
    page: number;
    idx: number;
} | 'prev' | 'next' | null;
export declare class ModelSwitcherController {
    private readonly manager;
    private readonly sender;
    private readonly logger;
    /** 主人白名单（config.groupAdmin.owners）。按钮点击也要校验 —— 卡片可能被转发给别人 */
    private readonly owners;
    /** 按控制器实例隔离待选状态（多实例零串台，带过期与上限裁剪） */
    private readonly pendingEffort;
    private readonly pendingSessionSwitch;
    /** 按 peerKey 单调递增的切换请求序号（防发卡失败回退在 sanitizeRouteAsync 期间被新请求取代后仍执行旧分叉） */
    private readonly switchSeq;
    private bumpSwitchSeq;
    private prunePending;
    /**
     * 取**全部**服务商的模型，按 provider 分组排序（照 `/子会话` 的做法）。
     *
     * 2026-10-30 主人要求：「其余服务商的也要显示出来啊，包括翻页功能」
     *   —— 以前这里 `filter(m => m.provider === current.provider)`，只能看到当前那一家。
     */
    private allModels;
    constructor(manager: SessionManager, sender: QQBotSender, logger: {
        info?: (m: string) => void;
        warn?: (m: string) => void;
    }, 
    /** 主人白名单（config.groupAdmin.owners）。按钮点击也要校验 —— 卡片可能被转发给别人 */
    owners?: () => string[]);
    /** 点击者是否有权（白名单为空时 fail-closed 拒绝，与命令侧 src/commands/auth.ts 一致） */
    private clickerAllowed;
    /** 发模型选择卡片（某页）。返回给人看的摘要文本。 */
    sendCard(target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, page?: number): Promise<string>;
    /** 命令侧：外部选定模型后，登记 pending 并发强度卡（同时清旧换会话待确认项） */
    beginEffortPick(target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, pick: {
        provider: string;
        model: string;
        name: string;
    }): Promise<string>;
    /**
     * 命令侧 / 卡片侧统一收口：若目标模型会触发换会话分支（活跃会话且服务商或模型改变），
     * 先弹「是否换会话」选择卡片；否则直接应用切换（含 TOCTOU 复检：若等待清洗期间出现了新活跃会话仍转弹确认卡）。
     */
    confirmOrApplySwitch(target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, pick: PendingModelSwitch, opts?: {
        sendDirectResult?: boolean;
        noEffortOptions?: boolean;
        effortStale?: boolean;
    }): Promise<string>;
    private enqueueAndSendSessionSwitchCard;
    /** 发「是否换会话」选择卡片（触发换会话分支时弹出） */
    private sendSessionSwitchCard;
    /**
     * 发「思考强度」卡片（第二步）。
     *
     * 档位来自 `listModelEfforts(provider, model)` → `llm.resolveModelInfo()` →
     * `reasoning.efforts[].id`，即**这个模型真实支持的档位**。
     * ⚠️ 不要退回 `listReasoningEfforts()` —— 它问的 `llm.reasoningEfforts()` 在宿主门面里
     * **不存在**（0 命中），永远回落硬编码的 `['off','low','high','max']`，
     * 于是"不管什么模型都列这四档"（用户实测：火山豆包没配档位也照样列）。
     * 拿不到能力信息时**不列任何档位**，直接告诉用户这个模型没有可选档 —— 别拿兜底糊上去。
     *
     * 另给一个「默认(跳过)」——注意：默认 ≠ 关闭思考。
     */
    sendEffortCard(target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, opts?: {
        sendDirectResult?: boolean;
    }): Promise<string>;
    /** interaction 回调：`mdl:*` / `eff:*` / `msw:*`。@returns true=已消费 */
    handleInteraction(event: unknown, target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, setAckCode?: (code: InteractionAckCode) => void): Promise<boolean>;
}
export {};
//# sourceMappingURL=model-switcher.d.ts.map