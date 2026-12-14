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
import { SLIM_TABLE, type ContractSpec } from './slim-table.js'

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
  getAll?: () => unknown[]
  register?: (t: unknown) => unknown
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
    visible = (tools.getAll() ?? []) as ToolLike[]
  } catch (e) {
    opts.logger.warn(`[slim] 读取工具列表失败，跳过：${e instanceof Error ? e.message : String(e)}`)
    return () => {}
  }

  const disposers: Array<() => void> = []
  const applied: string[] = []
  for (const tool of visible) {
    const name = tool?.name
    // ★ 复审修（CodeRabbit Minor）：只读 SLIM_TABLE 的**自有属性** ——
    //   工具名可能是 `constructor` / `toString`（扩展名只校验 /^[a-zA-Z0-9_-]+$/），
    //   直接 SLIM_TABLE[name] 会命中 Object.prototype ⇒ entry.contract undefined ⇒ 抛错中断整批 + 漏 disposer。
    const entry = name && Object.hasOwn(SLIM_TABLE, name) ? SLIM_TABLE[name] : undefined
    if (!entry) continue

    try {
      // ⚠️ exec-host：getAll() 返回的可能是 exec-host 包装后的副本（带 origin 指向原始定义）。
      //   · 校验 / 读 parameters 用 base（origin ?? tool）
      //   · 但**展开底座必须用 tool**（不能拿 origin 当底座）——
      //     否则会把 exec-host 的 execute 包装（路由到宿主机/沙箱）剥掉，只剩 origin.execute。
      const base = (tool as { origin?: ToolLike }).origin ?? tool
      if (!contractMatches(base, entry.contract)) {
        opts.logger.warn(`[slim] ${name} 的参数契约与内置表不一致（宿主已更新），跳过精简`)
        continue
      }

      // ⚠️ 坑 4：必须先剥离原 guidance —— 否则原 guidance 会被 ...rest 原样带进包装器，
      //   「遮蔽后原 guidance 自动消失」就废了。
      const origGuidance = (tool.guidance ?? base.guidance) as { order?: unknown } | undefined
      const { guidance: _dropped, ...toolRest } = tool
      const wrapped: ToolLike = {
        ...toolRest,
        name,                       // 用 getAll 里的名字（万一带前缀，也按这个名字遮蔽）
        description: entry.description,
        parameters: slimParameters(base.parameters ?? tool.parameters, entry.params),
        // order 沿用原 guidance 的（不再硬编码 'TOOL_READ' 兜底 —— 以后加别的工具不会串顺序）
        ...(entry.guidance !== undefined && origGuidance?.order !== undefined
          ? { guidance: { order: origGuidance.order, text: entry.guidance } }
          : {}),
      }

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
