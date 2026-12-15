/**
 * 需求 A：工具 Schema + guidance 精简 —— 在 agent.ctx 上注册同名包装器，近层遮蔽原工具。
 *
 * 设计稿 §1.1 ~ §1.5、§1.7（四个坑）：
 *   坑 1 不能复活被 restrict() 禁用的工具 ⇒ 只遍历 `getAll()`（已应用 restrict）的结果
 *   坑 2 不在 include() 回调里查 getAll()（重入会抛 inclusionCycle）⇒ 只用 register()
 *   坑 3 绝不调 setHosts()（exec-host 已占用）
 *   坑 4 必须把原 guidance 从包装器上剥离 —— 否则「原 guidance 自动消失」失效
 *
 * POC 阶段：只在 DSH_QQBOT_TOOL_SLIM=1 时启用，且 SLIM_TABLE 里只有 read。
 */
import { type ContractSpec } from './slim-table.js';
export interface ApplyOptions {
    logger: {
        info(m: string): void;
        warn(m: string): void;
    };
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
 * 宿主里：`this.scope = createScope(loopCtx, this); this.ctx = this.scope.ctx;`
 * `scopeOf(ctx)` 读的就是这个 symbol。
 * ⚠️ `tools.getAll()` 不带 scope 只读 unscoped 的 root（拿不到 agent 的工具表）——
 *    必须 `tools.getAll(scopeOf(ctx))`（宿主同样写法）。
 */
export declare function scopeKeyOf(ctx: unknown): unknown;
/** 契约校验：只比「结构」（参数 key 集合 + required），不比文案。 */
export declare function contractMatches(tool: ToolLike, expected: ContractSpec): boolean;
/**
 * 只覆盖 description，不动 type / required / enum / 结构。
 * ⚠️ `parameters` 是编译后的 JSON Schema（{ type, properties, required }）——
 *    要改的是 `properties[key].description`，不是 `parameters[key]`。
 */
export declare function slimParameters(params: ToolLike['parameters'], overrides: Record<string, string> | undefined): ToolLike['parameters'];
/**
 * 在 agent.ctx 上注册包装工具，遮蔽原工具（同名、own 层覆盖 inherited）。
 * 返回 disposer（会话结束 / 热切预设时调用）。
 */
export declare function applyToolSlim(agentCtx: unknown, opts: ApplyOptions): () => void;
//# sourceMappingURL=apply-tools.d.ts.map