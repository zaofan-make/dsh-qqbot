/**
 * tool-visibility.ts — 宿主「工具条件可见」能力的探测与多版本适配。
 *
 * 背景（2026-12-13，DSH 0.3.0-alpha.1 升级）：
 *   本插件过去用 `ctx.tools.register(tool, { when })` 做**步骤级**条件可见
 *   （`when` 的入参带这一步真实的 `modelSelection.provider/model`）。
 *   能力探测靠 `typeof ctx.tools.resolve === 'function'`。
 *
 *   0.3.0-alpha.1（实际从 0.2.3-alpha.2 起）：
 *     · `resolve()` 被移除 ⇒ 探测恒 false（旧代码会**静默**退化成挂载时判一次）
 *     · `register(tool, { when })` 的第二参数被移除
 *     · 新增 `ctx.tools.include(registry)` + `AgentToolRegistry`（按 Agent 动态 set）
 *
 *   所以这里把三种宿主形状显式建模，**默认行为一字不改**：
 *     'when'            —— 0.2.2 线：有 resolve，继续用 `{ when }`（步骤级，最强）
 *     'agent-registry'  —— 0.3 线：有 include + AgentToolRegistry，按 Agent set
 *     'mount-time'      —— 更老的宿主：挂载时求值一次（既有兜底）
 *
 * ⚠️ AgentToolRegistry 的语义陷阱（读 0.3.0-alpha.1 源码确认）：
 *   `getAll(scope)` 在 scope 有值但**没 set 过该 Agent** 时返回 `[]`
 *   ⇒ 一旦把工具放进这个 registry 却没给某个 Agent `set()`，该 Agent **一个工具都看不见**。
 *   因此 'agent-registry' 分支必须保证：拿得到 agent 就立刻 set；拿不到就**不要**用这个 registry，
 *   退回 'mount-time'（宁可退化，不可静默消失）。
 */
/** 宿主工具可见性能力档位 */
export type ToolVisibilityMode = 'when' | 'agent-registry' | 'mount-time';
export interface ToolSurface {
    /** 注册工具；返回 disposer。两版都有 */
    register?: (tool: unknown, opts?: unknown) => unknown;
    /** 0.2.2 线的步骤级条件标记（0.3 已移除） */
    resolve?: unknown;
    /** 0.3 线的「引入一个子注册表」 */
    include?: (registry: unknown) => unknown;
}
/** 探测结果；纯函数，不读全局、不抛错 */
export interface ToolVisibilityProbe {
    mode: ToolVisibilityMode;
    /** 是否有 `{ when }` 能力（等价于旧代码的 whenSupported） */
    hasWhen: boolean;
    /** 是否有 include + AgentToolRegistry（缺一个都不算） */
    hasAgentRegistry: boolean;
    /** 是否有最基本的 register（没有就什么都不用做） */
    hasRegister: boolean;
}
/**
 * 探测宿主能力。
 *
 * @param tools - `ctx.tools`（可能 undefined：宿主还没装工具服务）
 * @param hasAgentRegistryCtor - 运行时能否拿到 `AgentToolRegistry` 构造器
 *        （0.2.2 的 dsh-tools 没有这个导出 ⇒ false）
 */
export declare function probeToolVisibility(tools: unknown, hasAgentRegistryCtor: boolean): ToolVisibilityProbe;
/**
 * 走到 'agent-registry' 时，判断这一次注册能不能真的用上它。
 *
 * `AgentToolRegistry` 要求对每个 Agent `set()` 一次；拿不到 agent 对象时用它
 * = 该 Agent 看不见任何工具。所以这里刻意保守：没有 agent 就返回 false，
 * 由调用方退回 'mount-time'。
 *
 * @param probe - {@link probeToolVisibility} 的结果
 * @param agent - 本次挂载对应的 Agent（`apply(ctx, { agent })` 传进来的那个）
 */
export declare function canUseAgentRegistry(probe: ToolVisibilityProbe, agent: unknown): boolean;
/**
 * 按 `enabled` 钩子算出「这个 Agent 应该看到哪些工具名」。
 *
 * 与契约和 mount-time 旧路径保持同一套判据：`enabled` 抛错按**不可见**处理（fail-closed）。
 *
 * @param defs - 工具定义（name + 可选 enabled）
 * @param visibility - 求值函数：给定 def 返回是否可见
 * @returns 可见工具名数组（保持 defs 原顺序，便于稳定断言）
 */
export declare function visibleToolNames<T extends {
    name: string;
}>(defs: ReadonlyArray<T>, visibility: (def: T) => Promise<boolean> | boolean, onError?: (def: T, err: unknown) => void): Promise<string[]>;
/**
 * `visibleToolNames` 的**同步优先**版本。
 *
 * 为什么需要它（2026-12-13，Gemini 四轮后补）：
 *   0.3 的 `agent/inbox/claimed` 同样是 `void mountChannelTools(...)` 同步派发，
 *   紧跟宿主 assemble 拍工具表快照。而 `visibleToolNames` 是 async 函数、回调也是 async
 *   ⇒ 即使所有 `enabled()` 都是同步返回，也至少让出 1 个微任务，
 *   `reg.set()` 落到快照之后 ⇒ **第 1 步条件工具为空、第 2 步才出现**（还破坏 1→2 步的 prompt cache）。
 *
 * 行为约定：
 *   · 全部 `enabled()` 同步返回 ⇒ 返回 `string[]`（调用方零 await）；
 *   · 任何一项返回 thenable ⇒ 返回 Promise（从该项起转异步，语义与 {@link visibleToolNames} 一致）；
 *   · 抛错 ⇒ fail-closed（不可见）+ onError。
 */
export declare function visibleToolNamesSyncFirst<T extends {
    name: string;
}>(defs: ReadonlyArray<T>, visibility: (def: T) => boolean | PromiseLike<boolean>, onError?: (def: T, err: unknown) => void): string[] | Promise<string[]>;
/** `AgentToolRegistry` 的最小结构（只依赖我们用到的两个方法） */
export interface AgentToolRegistryLike {
    register(tool: unknown): () => void;
    set(agent: unknown, names: readonly string[]): void;
}
/** 可注入的模块加载器（单测用来验证「先请求 /pipeline」而不污染缓存） */
export type CtorModuleImporter = (spec: string) => Promise<unknown>;
/**
 * **同步**读缓存：`undefined` = 还没探测过，`null` = 探测过且没有，构造器 = 已命中。
 *
 * ★ 2026-12-13（三轮审查）：0.2.2 上不需要探测，但 `await loadAgentToolRegistryCtor()`
 *   哪怕命中缓存也会让出一个微任务 —— 而 `agent/inbox/claimed` 是 `void mountChannelTools(...)`
 *   同步派发，紧跟宿主就拍工具表快照。多这一个 await 会让扩展工具落到快照之后，
 *   破坏「0.2.2 行为一字不变」。所以先用同步 peek 判断，0.2.2 上零 await、零 import。
 */
export declare function peekAgentToolRegistryCtor(): (new () => AgentToolRegistryLike) | null | undefined;
export declare function loadAgentToolRegistryCtor(importer?: CtorModuleImporter): Promise<(new () => AgentToolRegistryLike) | undefined>;
/** 单测用：清掉构造器缓存（避免测试之间互相污染） */
export declare function resetAgentToolRegistryCtorCacheForTest(): void;
/**
 * 取（必要时创建）该 `ctx` 的 AgentToolRegistry，并保证只 `include` 一次。
 *
 * @param ctx - 插件作用域 context（作为缓存键）
 * @param Ctor - `AgentToolRegistry` 构造器
 * @param include - `ctx.tools.include`（把子注册表引入本作用域）
 */
export declare function ensureAgentToolRegistry(ctx: unknown, Ctor: new () => AgentToolRegistryLike, include: (registry: unknown) => unknown): AgentToolRegistryLike;
/** 丢弃该 `ctx` 的 registry（重建/卸载时用；会调用 include 的 disposer） */
export declare function dropAgentToolRegistry(ctx: unknown): void;
/** 取已有的 AgentToolRegistry（不创建）；没有则 undefined */
export declare function getAgentToolRegistry(ctx: unknown): AgentToolRegistryLike | undefined;
/**
 * 标记「这次挂载是最新的」，返回代次。
 * 没有 registry / 没有 agent 时返回 0（`isLatestAgentRegistryMount` 对 0 恒 true）。
 */
export declare function beginAgentRegistryMount(ctx: unknown, agent: unknown): number;
/** 该代次是否仍是最新（0 视为不自带代次，恒 true） */
export declare function isLatestAgentRegistryMount(ctx: unknown, agent: unknown, gen: number): boolean;
//# sourceMappingURL=tool-visibility.d.ts.map