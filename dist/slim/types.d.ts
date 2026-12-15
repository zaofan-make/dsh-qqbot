/**
 * 需求 A 正式版：工具提示词精简 + 分性格基础提示词 —— 类型定义。
 * 见 docs/MAINTAINER-NOTES.md §45 / 设计稿 §1。
 */
/** 性格档位 ID（6 档） */
export type SlimTone = 'minimal' | 'cute' | 'tsundere' | 'butler' | 'lazy' | 'queen';
/** 性格生效范围：guidance = 只换 description/guidance（参数说明取 minimal）；full = 参数说明也换 */
export type SlimToneScope = 'guidance' | 'full';
/** 参数结构契约（所有性格共用唯一一份） */
export interface ContractSpec {
    /** parameters.properties 必须存在的 key */
    paramKeys: readonly string[];
    /** 必须 required 的 key */
    required: readonly string[];
    /** 额外允许出现的参数 key（宿主按配置增减的，如 sandbox_permissions / justification / run_in_background） */
    optional?: readonly string[];
    /** 可选：关键字段的 type 校验 */
    paramTypes?: Readonly<Record<string, string>>;
    /** 可选：关键 enum 校验 */
    paramEnums?: Readonly<Record<string, readonly string[]>>;
}
/** 单个工具的纯文案包（不含 contract） */
export interface ToolCopy {
    description: string;
    params?: Readonly<Record<string, string>>;
    /** L1 内置 guidance 替换文本（仅对带 ToolDefinition.guidance 的工具生效） */
    guidance?: string;
}
/** 一套完整性格包 */
export interface TonePack {
    id: SlimTone;
    label: string;
    summary: string;
    /** L3 性格底色段（minimal 档没有） */
    baseSection?: string;
    /** L1 工具文案表（key = 底层工具名，缺项回落 minimal） */
    tools: Readonly<Record<string, ToolCopy>>;
    /** L2 独立工具 section 覆盖表（key = sectionName，缺项回落 minimal） */
    sections?: Readonly<Record<string, {
        text: string;
    }>>;
}
/** 运行时配置（全局 config.toolSlim 的形状） */
export interface SlimRuntimeConfig {
    enabled: boolean;
    tone: SlimTone;
    toneScope: SlimToneScope;
    injectBaseTone?: boolean;
}
//# sourceMappingURL=types.d.ts.map