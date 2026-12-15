import type { ContractSpec, SlimTone, SlimToneScope } from './types.js';
export interface ApplyOptions {
    logger: {
        info(m: string): void;
        warn(m: string): void;
    };
    /** 性格档位（默认 minimal） */
    tone?: SlimTone;
    /** 性格范围：guidance = 仅 description/guidance；full = 参数说明也换（默认 guidance） */
    toneScope?: SlimToneScope;
    /** 是否注入 L3 性格底色段（默认 true；minimal 档自然没有） */
    injectBaseTone?: boolean;
}
/** 宿主 ToolDefinition 的本地最小面（不引宿主类型，避免 peer 版本耦合） */
export interface ToolLike {
    name: string;
    description?: string;
    parameters?: {
        type?: string;
        properties?: Record<string, unknown>;
        required?: string[];
        [k: string]: unknown;
    };
    guidance?: unknown;
    [k: string]: unknown;
}
/**
 * 取 agentCtx 上的 dsh-scope key（`Symbol('dsh.scope')` 的值 —— 即 agent 对象）。
 * 宿主里：`this.scope = createScope(loopCtx, this); this.ctx = this.scope.ctx;`，`scopeOf(ctx)` 读的就是它。
 * ⚠️ `tools.getAll()` 不带 scope 只读 unscoped 的 root（拿不到 agent 的工具表）——
 *    必须 `tools.getAll(scopeOf(ctx))`（宿主同样写法）。
 */
export declare function scopeKeyOf(ctx: unknown): unknown;
/**
 * 契约校验（正式版：paramKeys 必须存在 + required 必须被 required + optional 白名单 + type/enum）。
 * - paramKeys：这些参数 key 必须都在 properties 里（缺一个 ⇒ 宿主改结构了 ⇒ 不匹配）
 * - optional：额外允许出现的 key（宿主按配置增减的 sandbox_permissions 等）；不给 = 不做额外限制
 * - required：这些 key 必须在 required 数组里
 */
export declare function contractMatches(tool: ToolLike, expected: ContractSpec): boolean;
/**
 * 只覆盖 description，不动 type / required / enum / 结构。
 * ⚠️ `parameters` 是编译后的 JSON Schema（{ type, properties, required }）——
 *    要改的是 `properties[key].description`，不是 `parameters[key]`。
 */
export declare function slimParameters(params: ToolLike['parameters'], overrides: Record<string, string> | undefined): ToolLike['parameters'];
/**
 * 在 agent.ctx 上挂：L1 包装器（tools）+ L2 section 覆盖（systemPrompt）+ L3 底色段。
 * 返回 disposer（会话结束 / 热切预设时调用）。
 */
export declare function applyToolSlim(agentCtx: unknown, opts: ApplyOptions): () => void;
//# sourceMappingURL=apply-tools.d.ts.map