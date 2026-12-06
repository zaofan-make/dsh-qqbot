/**
 * 模型切换卡片(2026-10-30)：`/model`、`/bot-model` 不带参数**或参数不是已存在的模型**时，
 * 发一张带按钮的卡片让主人点选，而不是回一行干巴巴的"用法: /xxx provider/model"。
 *
 * 结构完全照 `features/preset-switcher.ts`（主人要求"参考扩展命令/子会话"那套）：
 *   · 每行 2 个按钮、最多 4 行 = 8 个/页，第 5 行留给翻页导航（QQ 按钮最多 5 行）
 *   · 按钮 data = `mdl:<page>:<idx>`
 *   · interaction（INTERACTION_CREATE type=11）解析后直接调 manager.setModelOverride
 *
 * ⚠️ 为什么要做这个（主人原话）：
 *   「参数不对，指的是没有对应的模型，以前没输入错误参数也能"换模型"，但实际上 api 报错」
 *   —— 以前 `setModelOverride` 不校验模型存不存在，传个瞎写的 model 也回"✅ 已切换"，
 *   直到下一句话真的去调 API 才炸。现在改成：**校验不通过就发卡片**，让用户点真实的模型。
 */
import type { QQBotSender } from '../transport/outbound-buffer.js';
import type { SessionManager } from '../session/session-manager.js';
type ModelCardImpl = (target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, page?: number) => Promise<string>;
export declare function setModelCardImpl(ns: string, impl: ModelCardImpl | undefined): void;
/** 命令层调用：发模型选择卡片 */
export declare function sendModelCard(ns: string, target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, page?: number): Promise<string>;
/**
 * 解析思考强度卡片的按钮 data：`eff:<idx>` 或 `eff:skip`。
 * @returns idx / 'skip' / null（不是强度卡）
 */
export declare function parseEffortButton(data: string | undefined): {
    idx: number;
} | 'skip' | null;
/** 解析按钮 data：`mdl:<page>:<idx|prev|next>` */
/** 「发思考强度卡片」的实现登记表（按实例 ns），给命令侧复用 */
type EffortPickerImpl = (target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, pick: {
    provider: string;
    model: string;
    name: string;
}) => Promise<string>;
/** bootstrap 装配期调用：把 controller 的强度卡片挂到实例 ns 上 */
export declare function setEffortPickerImpl(ns: string, impl: EffortPickerImpl): void;
/**
 * 命令侧入口：手动 `/bot-model provider/model` 选定后用这个**接着弹强度卡**，
 * 与卡片点击走同一条两步流程（2026-11-08 主人要求）。
 */
export declare function pickEffort(ns: string, target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, pick: {
    provider: string;
    model: string;
    name: string;
}): Promise<string>;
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
    /** 点击者是否有权（白名单为空 ⇒ 放行到"提示去配置"那一步，与命令侧一致） */
    private clickerAllowed;
    /** 发模型选择卡片（某页）。返回给人看的摘要文本。 */
    sendCard(target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, page?: number): Promise<string>;
    /** 命令侧：外部选定模型后，登记 pending 并发强度卡 */
    beginEffortPick(target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string, pick: {
        provider: string;
        model: string;
        name: string;
    }): Promise<string>;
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
    /** interaction 回调：`mdl:<page>:<idx|prev|next>`。@returns true=已消费 */
    handleInteraction(event: unknown, target: Parameters<QQBotSender['sendMarkdownWithKeyboard']>[0], scope: 'group' | 'c2c', peerId: string): Promise<boolean>;
}
export {};
//# sourceMappingURL=model-switcher.d.ts.map