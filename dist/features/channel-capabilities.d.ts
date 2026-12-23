/**
 * 跨平台渠道信息与运行时能力探测模块。
 *
 * 设计目标：
 * 1. 同时向所有扩展点提供「按平台分类」(`platform` / `transport`) 与「按能力分类」(`capabilities` / `has()` / `limits`)；
 * 2. 官方 IM 通道不靠手写死板的功能清单，而是优先在运行时直接读取已挂载 `im-core` 适配器的
 *    `modes[id].elements`（`ElementRegistry`）与 `modes[id].limits`，自动发现任意平台（飞书 / Telegram /
 *    Discord / Slack / 钉钉 / 企业微信及未来新接入适配器）的真实能力；
 * 3. 零硬依赖：纯鸭子类型探测，未安装实验性 IM 包或适配器尚未连上时自动降级到保守基线，绝不抛错。
 */
import type { ImCoreBotLike, ImServiceLike } from '../im-bridge/types.js';
/** 底层传输通道类型 */
export type ChannelTransport = 'qq-sdk' | 'official-im';
/**
 * 按钮交互模式分类：
 * - `'input-fill'`：点击后由客户端填入输入框或直接代发（如自研 QQ 官机 `action.type=2`）
 * - `'callback'`：点击后回调给机器人服务端，由插件接管并触发 Toast / 上下文注入（如飞书 Card 2.0 / Telegram / Discord）
 * - `'link-only'`：仅支持外链跳转按钮，不支持交互回调
 * - `'none'`：不支持内联按钮
 */
export type ChannelButtonMode = 'input-fill' | 'callback' | 'link-only' | 'none';
/** 可通过 `channel.has(cap)` 查询的统一能力键 */
export type ChannelCapabilityKey = 'markdown' | 'inlineKeyboard' | 'buttonInputFill' | 'buttonCallback' | 'buttonConfirm' | 'buttonToast' | 'buttonLink' | 'cardUpdate' | 'cardForm' | 'recall' | 'quoteReply' | 'mediaSend' | 'memberList' | 'groupAdmin' | 'suggestPrompt';
/** 渠道能力布尔快照 */
export interface ChannelCapabilitiesSnapshot {
    /** 按钮交互模式 */
    buttonMode: ChannelButtonMode;
    /** 是否支持 Markdown 富文本消息 */
    markdown: boolean;
    /** 是否支持消息底部内联按钮（含外链或交互按钮） */
    inlineKeyboard: boolean;
    /** 按钮是否支持直接填入用户输入框（如 QQ 官机指令按钮） */
    buttonInputFill: boolean;
    /** 按钮是否支持点击回调到机器人服务端 */
    buttonCallback: boolean;
    /** 按钮是否支持原生二次确认弹窗（如飞书 Card 2.0 confirm） */
    buttonConfirm: boolean;
    /** 按钮回调是否支持原生轻提示 Toast 回执 */
    buttonToast: boolean;
    /** 按钮是否支持外链跳转 */
    buttonLink: boolean;
    /** 是否支持原地编辑/更新已发送卡片或消息 */
    cardUpdate: boolean;
    /** 是否支持卡片表单/选择器/输入框 */
    cardForm: boolean;
    /** 是否支持撤回消息 */
    recall: boolean;
    /** 是否支持引用回复 */
    quoteReply: boolean;
    /** 是否支持发送图片/文件等富媒体 */
    mediaSend: boolean;
    /** 是否支持拉取群或会话成员列表 */
    memberList: boolean;
    /** 是否支持群管理操作（禁言/踢人等） */
    groupAdmin: boolean;
    /** 是否支持私聊自动建议气泡（QQ 专属） */
    suggestPrompt: boolean;
}
/** 渠道静态限额快照（来自适配器 `mode.limits` 运行时探测或平台已知规格） */
export interface ChannelLimits {
    /** 单行最多按钮数 */
    buttonsPerRow?: number;
    /** 单条消息最多按钮行数 */
    buttonRows?: number;
    /** 单条文本字符上限 */
    maxTextChars?: number;
    /** 单条消息最大原地编辑次数 */
    maxEdits?: number;
    /** 撤回时间窗（毫秒） */
    deleteWindowMs?: number;
}
/** 暴露给所有扩展点（入站 / 出站 / 命令 / 工具 / 唤醒钩子）的只读渠道信息对象 */
export interface ChannelInfo {
    /** 平台标识（如 `'qq'` / `'lark'` / `'telegram'` / `'discord'` / `'slack'` 等） */
    readonly platform: string;
    /** 传输实现来源（`'qq-sdk'` 为自研 QQ SDK，`'official-im'` 为官方 IM 接管） */
    readonly transport: ChannelTransport;
    /** 是否为官方 IM 接管通道 */
    readonly isOfficialIm: boolean;
    /** 官方 IM 场景下的完整 Satori 机器人 ID（如 `'lark:cli_xxx'`） */
    readonly satoriId?: string;
    /** 能力布尔快照 */
    readonly capabilities: Readonly<ChannelCapabilitiesSnapshot>;
    /** 平台限额快照 */
    readonly limits: Readonly<ChannelLimits>;
    /** 便捷能力判断：`channel.has('buttonCallback')` */
    has(cap: ChannelCapabilityKey): boolean;
}
/** 渠道信息提供器：允许传静态快照或动态读取函数（适配器上线后自动升级为实时探测结果） */
export type ChannelInfoOrProvider = ChannelInfo | (() => ChannelInfo);
/** 将只读快照组装为不可变的 `ChannelInfo` */
export declare function buildChannelInfo(params: {
    platform: string;
    transport: ChannelTransport;
    satoriId?: string;
    capabilities: ChannelCapabilitiesSnapshot;
    limits?: ChannelLimits;
}): ChannelInfo;
/** 构造自研 QQ SDK 通道的渠道能力对象 */
export declare function createQqChannelInfo(opts?: {
    groupAdminEnabled?: boolean;
}): ChannelInfo;
/**
 * 从动态提供器或快照安全解析当前 `ChannelInfo`（缺失时回退保守 QQ 兼容快照）。
 * 若调用方显式提供了 `source`，但其执行抛错或返回无效对象，则通过 `onError` 上报留痕，再安全回退。
 */
export declare function resolveChannelInfo(source?: ChannelInfoOrProvider, fallback?: () => ChannelInfo, onError?: (err: unknown) => void): ChannelInfo;
/**
 * 实时探测官方 IM 通道的运行时能力：
 * 1. 优先从 `im.bot(chatKey)` 或 `getFallbackBot()` 拿到已挂载的 `im-core` 适配器实例；
 * 2. 遍历 `bot.modes` 下所有声明模式的 `elements` 注册表与 `limits` 静态上限，自动汇总真实能力；
 * 3. 若适配器尚未上线或未暴露 `modes`（例如早期 Satori 桩），回退到轻量保守基线，确保永不报错。
 */
export declare function probeOfficialChannelInfo(opts: {
    platform: string;
    satoriId?: string;
    getIm?: () => ImServiceLike | undefined;
    getFallbackBot?: () => ImCoreBotLike | undefined;
    chatKey?: string;
}): ChannelInfo;
//# sourceMappingURL=channel-capabilities.d.ts.map