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
import { SLIM_TABLE, type ContractSpec } from './slim-table.js';

/** 防重入：包装过的定义打这个不可枚举标记；再被 applyToolSlim 扫到直接跳过 */
const SLIM_WRAPPED = Symbol.for('im-qqbot.toolSlimWrapped');

export interface ApplyOptions {
  logger: { info(m: string): void; warn(m: string): void }
}

/** 宿主 ToolDefinition 的本地最小面（不引宿主类型，避免 peer 版本耦合） */
export interface ToolLike {
  name: string
  description?: string
  parameters?: {
    type?: string
    properties?: Record<string, unknown>
    required?: string[]
    [k: string]: unknown
  }
  guidance?: unknown
  [k: string]: unknown
}

interface ToolsLike {
  getAll?: (scope?: unknown) => unknown[]
  register?: (t: unknown) => unknown
}

/**
 * 取 agentCtx 上的 dsh-scope key（`Symbol('dsh.scope')` 的值 —— 即 agent 对象）。
 * 宿主里：`this.scope = createScope(loopCtx, this); this.ctx = this.scope.ctx;`
 * `scopeOf(ctx)` 读的就是这个 symbol。
 * ⚠️ `tools.getAll()` 不带 scope 只读 unscoped 的 root（拿不到 agent 的工具表）——
 *    必须 `tools.getAll(scopeOf(ctx))`（宿主同样写法）。
 */
export function scopeKeyOf(ctx: unknown): unknown {
  try {
    for (let o = ctx as object | null; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const sym of Object.getOwnPropertySymbols(o)) {
        if (sym.description === 'dsh.scope') return (o as Record<symbol, unknown>)[sym];
      }
    }
  } catch { /* ignore */ }
  return undefined;
}
/** 契约校验：只比「结构」（参数 key 集合 + required），不比文案。 */
export function contractMatches(tool: ToolLike, expected: ContractSpec): boolean {
  const props = tool?.parameters?.properties ?? {}
  const keys = Object.keys(props).sort()
  const want = [...expected.paramKeys].sort()
  if (keys.length !== want.length) return false
  if (keys.some((k, i) => k !== want[i])) return false
  const req = (tool?.parameters?.required ?? []).slice().sort()
  const wantReq = [...(expected.required ?? [])].slice().sort()
  return req.length === wantReq.length && req.every((k, i) => k === wantReq[i])
}

/**
 * 只覆盖 description，不动 type / required / enum / 结构。
 * ⚠️ `parameters` 是编译后的 JSON Schema（{ type, properties, required }）——
 *    要改的是 `properties[key].description`，不是 `parameters[key]`。
 */
export function slimParameters(
  params: ToolLike['parameters'],
  overrides: Record<string, string> | undefined,
): ToolLike['parameters'] {
  if (!params || !overrides) return params
  const props = params.properties
  if (!props) return params
  const outProps: Record<string, unknown> = { ...props }
  for (const [key, desc] of Object.entries(overrides)) {
    // ★ Minor：只覆盖自有属性（与 SLIM_TABLE 的 Object.hasOwn 同口径，防原型名）
    if (!Object.hasOwn(outProps, key)) continue;
    const field = outProps[key]
    if (field && typeof field === 'object' && !Array.isArray(field)) {
      outProps[key] = { ...(field as Record<string, unknown>), description: desc }
    }
  }
  return { ...params, properties: outProps }
}

/**
 * 在 agent.ctx 上注册包装工具，遮蔽原工具（同名、own 层覆盖 inherited）。
 * 返回 disposer（会话结束 / 热切预设时调用）。
 */
export function applyToolSlim(agentCtx: unknown, opts: ApplyOptions): () => void {
  const tools = (agentCtx as { tools?: ToolsLike } | null | undefined)?.tools
  if (!tools || typeof tools.getAll !== 'function' || typeof tools.register !== 'function') {
    opts.logger.warn('[slim] agentCtx.tools 不可用，跳过')
    return () => {}
  }

  // ⚠️ 坑 1：必须用 getAll()（已应用 restrict）—— 绝不遍历 SLIM_TABLE 去注册（会复活被禁用的工具）
  let visible: ToolLike[]
  try {
    // ★ 修（真机实测）：getAll 必须传 scope（viewing scope = agent，宿主写 ctx.tools.getAll(scopeOf(ctx))）——
    //   不传参只读 unscoped 的 root ⇒ 拿不到 agent 的工具表（空表 / 抛错）⇒ 0 个被匹配。
    visible = (tools.getAll(scopeKeyOf(agentCtx)) ?? []) as ToolLike[]
  } catch (e) {
    opts.logger.warn(`[slim] 读取工具列表失败，跳过：${e instanceof Error ? e.message : String(e)}`)
    return () => {}
  }

  const disposers: Array<() => void> = []
  const applied: string[] = []
  const seen = new Set<string>()
  for (const tool of visible) {
    // ⚠️ exec-host（反重力实锤 · Q4）：getAll() 返回的是**外层 ExecHostToolRegistry** 的副本
    //   （可能带 host 前缀 / 已注入的 host 参数 / origin 链）；而 `agentCtx.tools.register()`
    //   注册进的是**内层 NativeToolRegistry** —— 外层会对我们注册的定义**再包一次**。
    //   ⇒ 必须一路解包到最底层原始定义（origin 链末端）当底座，否则：
    //     ① 双重套娃（execute / render 被 wrap 两次）
    //     ② ParameterStyle 冲突（已注入 host 参数的定义再 derive 会抛 ToolCompositionError）
    //     ③ PrefixStyle 坏（拿 `local__read` 注册遮不住 `read`，还会变成 `local__local__read`）
    let base: ToolLike = tool
    const guard = new Set<unknown>()
    while (base?.origin && typeof base.origin === 'object' && !guard.has(base)) {
      guard.add(base)
      base = base.origin as ToolLike
    }
    // ★ 防重入（Minor）：本插件包装过的定义再被扫到（外部忘了先 dispose）⇒ 跳过，天然幂等
    if ((base as unknown as Record<symbol, unknown>)[SLIM_WRAPPED] === true) continue
    const name = base?.name
    if (!name) continue
    // ★ 只读 SLIM_TABLE 的自有属性 —— `constructor` / `toString` 这类名字不能命中 Object.prototype
    const entry = Object.hasOwn(SLIM_TABLE, name) ? SLIM_TABLE[name] : undefined
    if (!entry || seen.has(name)) continue
    seen.add(name)

    try {
      if (!contractMatches(base, entry.contract)) {
        opts.logger.warn(`[slim] ${name} 的参数契约与内置表不一致（宿主已更新），跳过精简`)
        continue
      }

      // ⚠️ 坑 4：必须先剥离原 guidance —— 否则原 guidance 会被 ...rest 原样带进包装器，
      //   「遮蔽后原 guidance 自动消失」就废了。
        const origGuidance = base.guidance as { order?: unknown } | undefined
        // ★ Minor：有精简文案但原定义没有 order ⇒ 明确告警（否则 entry.guidance 静默蒸发）
        if (entry.guidance !== undefined && origGuidance?.order === undefined) {
          opts.logger.warn(`[slim] ${name} 原定义无 guidance.order，精简 guidance 未写入`)
        }
        // ★ Minor：显式剥掉 origin（防循环引用 / 外层指针残留进 wrapped）
        const { guidance: _dropped, origin: _orig, ...baseRest } = base
      const wrapped: ToolLike = {
        ...baseRest,
        name,
        description: entry.description,
        parameters: slimParameters(base.parameters, entry.params),
        // ★ 反重力 Q7：guidance 保留 order / section / retirement，只换 text ——
        //   否则正式版包 `subagent`（section: DELEGATION_SECTION）会脱离原段落。
        ...(entry.guidance !== undefined && origGuidance?.order !== undefined
          ? { guidance: { ...origGuidance, text: entry.guidance } }
          : {}),
      }

      // ★ 防重入：给包装后的定义打不可枚举标记
      try { Object.defineProperty(wrapped, SLIM_WRAPPED, { value: true, enumerable: false }) } catch { /* ignore */ }

      // ⚠️ 坑 3：只用 register()，绝不调 setHosts()
      const d = tools.register(wrapped)
      if (typeof d === 'function') disposers.push(d as () => void)
      applied.push(name)
    } catch (e) {
      // ★ 复审修：单工具异常隔离 —— 一个畸形工具不能拖垮整批（已挂的 disposer 仍在）
      opts.logger.warn(`[slim] ${name} 精简失败（跳过该工具）：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  opts.logger.info(`[slim] 已精简 ${applied.length} / ${visible.length} 个工具（${applied.join(',') || '无'}）`)
  return () => {
    for (const d of disposers) { try { d() } catch { /* 旧句柄已失效 */ } }
  }
}