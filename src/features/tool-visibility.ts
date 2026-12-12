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
export function probeToolVisibility(tools: unknown, hasAgentRegistryCtor: boolean): ToolVisibilityProbe {
  const t = (tools ?? {}) as ToolSurface;
  const hasRegister = typeof t.register === 'function';
  const hasWhen = typeof t.resolve === 'function';
  const hasAgentRegistry = typeof t.include === 'function' && hasAgentRegistryCtor;
  // 顺序即优先级：步骤级 > 按 Agent > 挂载时。
  // 注意：0.3 同时有 register 和 include，但**没有** resolve，所以不会误判成 'when'。
  const mode: ToolVisibilityMode = hasWhen ? 'when' : hasAgentRegistry ? 'agent-registry' : 'mount-time';
  return { mode, hasWhen, hasAgentRegistry, hasRegister };
}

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
export function canUseAgentRegistry(probe: ToolVisibilityProbe, agent: unknown): boolean {
  return probe.mode === 'agent-registry' && agent !== undefined && agent !== null;
}

/**
 * 按 `enabled` 钩子算出「这个 Agent 应该看到哪些工具名」。
 *
 * 与旧路径（挂载时求值）保持同一套判据：`enabled` 抛错一律按**可见**处理
 * （宁可见不可炸；与 channel-tools 里 `when` 的 catch 同一条纪律）。
 *
 * @param defs - 工具定义（name + 可选 enabled）
 * @param visibility - 求值函数：给定 def 返回是否可见
 * @returns 可见工具名数组（保持 defs 原顺序，便于稳定断言）
 */
export async function visibleToolNames<T extends { name: string }>(
  defs: ReadonlyArray<T>,
  visibility: (def: T) => Promise<boolean> | boolean,
): Promise<string[]> {
  const names: string[] = [];
  for (const def of defs) {
    let visible = true;
    try {
      visible = (await visibility(def)) !== false;
    } catch {
      visible = true; // 判据出错 ⇒ 放行（与 when 的 catch 一致）
    }
    if (visible) names.push(def.name);
  }
  return names;
}

// ══════════════════════════════════════════════════════════════════════════
// 运行时助手：动态取构造器 + 按 ctx 复用 AgentToolRegistry
// ══════════════════════════════════════════════════════════════════════════

/** `AgentToolRegistry` 的最小结构（只依赖我们用到的两个方法） */
export interface AgentToolRegistryLike {
  register(tool: unknown): () => void;
  set(agent: unknown, names: readonly string[]): void;
}

interface RegistryBundle {
  reg: AgentToolRegistryLike;
  /** include 的 disposer（ctx 卸载时随之释放） */
  dispose: () => void;
}

/**
 * 全局缓存：`ctx` → 该作用域的 AgentToolRegistry。
 *
 * ⚠️ 必须挂在 `globalThis` 上：插件热重载会用 `?hot=<ts>` 重新 import 本模块，
 *    模块级 Map 是新的、认不出上次建的那个 registry（与 channel-tools 里
 *    disposer 缓存同一套理由）。
 */
const REGISTRY_KEY = Symbol.for('im-qqbot.agentToolRegistry');

function registryStore(): WeakMap<object, RegistryBundle> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, RegistryBundle> | undefined>;
  let store = g[REGISTRY_KEY];
  if (!store) {
    store = new WeakMap();
    g[REGISTRY_KEY] = store;
  }
  return store;
}

/**
 * 动态取 `AgentToolRegistry` 构造器；0.2.2 线没有这个导出 ⇒ 返回 undefined。
 * 任何异常都吞掉：探测失败只该降级，不该让插件起不来。
 */
export async function loadAgentToolRegistryCtor(): Promise<(new () => AgentToolRegistryLike) | undefined> {
  try {
    const mod = (await import('@deepseek-ai/dsh-tools')) as { AgentToolRegistry?: unknown };
    return typeof mod.AgentToolRegistry === 'function'
      ? (mod.AgentToolRegistry as new () => AgentToolRegistryLike)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 取（必要时创建）该 `ctx` 的 AgentToolRegistry，并保证只 `include` 一次。
 *
 * @param ctx - 插件作用域 context（作为缓存键）
 * @param Ctor - `AgentToolRegistry` 构造器
 * @param include - `ctx.tools.include`（把子注册表引入本作用域）
 */
export function ensureAgentToolRegistry(
  ctx: unknown,
  Ctor: new () => AgentToolRegistryLike,
  include: (registry: unknown) => unknown,
): AgentToolRegistryLike {
  const key = ctx as object;
  const store = registryStore();
  const hit = store.get(key);
  if (hit) return hit.reg;
  const reg = new Ctor();
  const dispose = include(reg);
  const bundle: RegistryBundle = {
    reg,
    dispose: typeof dispose === 'function' ? (dispose as () => void) : () => {},
  };
  store.set(key, bundle);
  return reg;
}

/** 丢弃该 `ctx` 的 registry（重建/卸载时用；会调用 include 的 disposer） */
export function dropAgentToolRegistry(ctx: unknown): void {
  const store = registryStore();
  const key = ctx as object;
  const hit = store.get(key);
  if (!hit) return;
  try { hit.dispose(); } catch { /* 释放失败不影响主流程 */ }
  store.delete(key);
}
