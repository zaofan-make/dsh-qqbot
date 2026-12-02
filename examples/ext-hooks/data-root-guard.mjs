/**
 * data-root-guard.mjs —— 启动钩子：拦「写 dataRoot」的操作
 *
 * ## 它解决什么
 *
 * `workspace-write` 沙箱的可写范围就是整个工作区根（`workspaceRoot`），**没有
 * 「排除某个子目录」的机制**（见 DSH 的 `SandboxExecutionPolicy`，只有 mode /
 * workspaceRoot / sessionId 三个字段）。而 `dshqqbot/`（= dataRoot）就在工作区里，
 * 于是 AI 能顺手把插件自己的配置、扩展、表情包、日志改掉。
 *
 * 本钩子在 `tools/pre-execute` 上补一道闸：**写类工具命中 dataRoot 就拦下**。
 * 读**不拦**（主人要的是「可读不可写」）。
 *
 * ## 为什么用文件而不是内存跟 wake-permission 通信
 *
 * 启动钩子与入站扩展是两个独立的 module 实例，内存不共享。唯一的可靠通道是文件：
 *
 *   {dataRoot}/.qqbot-extensions/.state/data-root-guard.json
 *   { "protect": true, "preset": "workspace-write", "at": 1733... }
 *
 * 由 `wake-permission.mjs` 在切档后写，本钩子每次拦截时读（几百字节，开销可忽略）。
 * 好处：设置页一改**立即生效**，不用重启，也不用 reload。
 *
 * ## 两个 cwd，绝不能混用（这是最容易写错的地方）
 *
 * DSH 0.2.1 起一个会话有两个目录：
 *
 *   · `session.header.cwd` —— **权限边界**（沙箱的 workspaceRoot 取它），`cd` 不改变它
 *   · `workingDirectory`   —— **实际当前目录**，`fs`/`pwsh` 用它解析**相对路径**
 *
 * 混用的后果（dsh-permgate 的源码注释里记着这个真实事故）：
 *
 *     AI 先 `cd` 到别处 → 再 `write a.txt`
 *     工具实际写：<别处>/a.txt
 *     若按 header.cwd 解析：<workspace>/a.txt → 判「区内」→ 闸门整条跳过（fail-open）
 *
 * 所以相对路径必须按 `workingDirectory` 解析，取不到才回落 header.cwd（那时两者恒等，
 * 回落得到的是正确值而非猜测）。
 *
 * ## 已知拦不住的
 *
 * **「先写脚本再执行」**：工作区本身可写，AI 可以合法创建一个 tmp.mjs（内容里去改
 * dataRoot），然后 `node tmp.mjs`。本钩子只看得到「它在跑工作区内的脚本」，不可能
 * 静态分析脚本源码的运行时 IO。要防到这个级别只能下沉到 OS 级（ACL / 独立低权限账户）。
 *
 * @see docs/extension-contract.md §1（hooks 是"插件启动时跑一次"的扩展点）
 */

import { readFileSync } from 'node:fs'
import { join, resolve, isAbsolute, sep } from 'node:path'
import { appendFileSync, mkdirSync as _mkdir } from 'node:fs'

/** 诊断：把每次加载/拦截都写一行到 .state/data-root-guard-diag.log（logger 不一定可见） */
function diag(env, line) {
  try {
    const root = String(env?.dataRoot ?? '')
    if (!root) return
    const dir = join(root, '.qqbot-extensions', '.state')
    _mkdir(dir, { recursive: true })
    appendFileSync(join(dir, 'data-root-guard-diag.log'), `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch { /* ignore */ }
}

/** 写类工具（读类一律放行——本钩子的语义是「可读不可写」） */
const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'str_replace_editor',
  'apply_patch',
  'notebook_edit',
  'multi_edit',
])

/**
 * 路径归一：统一分隔符、去掉尾部多余分隔符。
 * ⚠️ 不做 `toLowerCase`——大小写归一在比较时做，保留原值方便日志阅读。
 */
function norm(p) {
  let s = String(p ?? '').trim()
  if (!s) return ''
  s = s.replace(/[\\/]+/g, sep)
  // 盘根形态（`C:\`）归一后会是 `C:`，补回来，否则下面的前缀比较会丢边界
  if (/^[a-zA-Z]:$/.test(s)) s += sep
  s = s.replace(new RegExp(`\\${sep}+$`), '')
  return s
}

/** abs 是否在 root 之内（含 root 本身）。用分隔符边界比较，避免 /work 误匹配 /work-other */
function isInside(root, abs) {
  const r = norm(root).toLowerCase()
  const a = norm(abs).toLowerCase()
  if (!r || !a) return false
  if (a === r) return true
  return a.startsWith(r.endsWith(sep) ? r : r + sep)
}

/**
 * 取「相对路径的解析基准」= 实际工作目录。
 *
 * 优先 `sessionProjections.stateOf(session, 'workingDirectory')`（`cd` 之后的真实目录），
 * 取不到才回落 `session.header.cwd`（权限边界）。
 */
function baseCwdOf(ctx, exec) {
  const session = exec?.agent?.session
  const boundary = String(session?.header?.cwd ?? '')
  try {
    const proj = ctx?.get?.('sessionProjections')
    if (proj && typeof proj.stateOf === 'function') {
      const d = proj.stateOf(session, 'workingDirectory')
      if (typeof d === 'string' && d.trim()) return d
    }
  } catch { /* 投影服务没装/抛错 ⇒ 回落边界，方向是安全的 */ }
  return boundary
}

export default async function dataRootGuard(env) {
  const { ctx, dataRoot, logger, registerDispose } = env || {}

  diag(env, 'run() | ctx=' + typeof ctx + ' ctx.on=' + (ctx ? typeof ctx.on : 'n/a') + ' dataRoot=' + String(dataRoot || ''))

  if (!ctx || typeof ctx.on !== 'function') {
    diag(env, 'SKIP no-ctx')
    return { skipped: 'no-ctx' }
  }
  if (!dataRoot) {
    diag(env, 'SKIP no-data-root')
    return { skipped: 'no-data-root' }
  }

  const statePath = join(dataRoot, '.qqbot-extensions', '.state', 'data-root-guard.json')
  const root = norm(dataRoot)

  /** 读保护状态；文件不存在/坏掉一律当「不保护」（fail-open 只影响"少保护"，不会误伤） */
  function readState() {
    try {
      const raw = JSON.parse(readFileSync(statePath, 'utf8'))
      return raw && typeof raw === 'object' ? raw : {}
    } catch {
      return {}
    }
  }

  /** 从工具参数里取路径（write/edit 都是 `file_path`） */
  function pathArg(args) {
    if (!args || typeof args !== 'object') return ''
    const a = args
    for (const k of ['file_path', 'filePath', 'path', 'target_file']) {
      const v = a[k]
      if (typeof v === 'string' && v.trim()) return v
    }
    return ''
  }

  /**
   * 取本次调用的参数对象。
   *
   * ★★ 2026-12-02 实测踩到的真正根因：
   *    `ToolExecutionInput` 里的字段名是 **`arguments`**，不是 `args`！
   *      readonly name: string
   *      readonly arguments: unknown      ← 就是这个
   *    写 `exec.args` 永远是 undefined ⇒ 取不到路径 ⇒ 一路 return next() 放行，
   *    而且**完全静默**（handler 跑了、没报错、只是什么都没拦）。
   *    这个错误让人家白测了三轮（写成功了三次）。
   */
  function argsOf(exec) {
    let a = exec?.arguments
    if (typeof a === 'string') {
      try { a = JSON.parse(a) } catch { return null }
    }
    return a && typeof a === 'object' ? a : null
  }

  async function handler(exec, next) {
    // 诊断：先看 handler 到底有没有被调用、叫什么名字、参数长啥样
    try {
      const _a = argsOf(exec); const argKeys = _a ? Object.keys(_a).join(',') : '(无arguments)'
      diag(env, `HIT name=${String(exec?.name ?? '?')} argsKeys=${argKeys} protect=${String(readState().protect)}`)
    } catch { /* ignore */ }

    // ① 未开启保护 ⇒ 直通（这是绝大多数时间的路径，先判它省事）
    const st = readState()
    if (st.protect !== true) return next()

    // ② 只关心写类工具
    const name = String(exec?.name ?? '')
    if (!WRITE_TOOLS.has(name)) return next()

    // ③ 取路径；没有路径参数的工具（如 apply_patch 用 patch 文本）放行，后续可扩展
    const rawPath = pathArg(argsOf(exec))
    if (!rawPath) return next()

    // ④ 绝对化：相对路径按**实际 cwd** 解析（不是 header.cwd！见文件头注释）
    let abs
    try {
      abs = isAbsolute(rawPath) ? rawPath : resolve(baseCwdOf(ctx, exec) || root, rawPath)
    } catch {
      // 解析不出来 ⇒ fail-closed：宁可按"可能在内部"拦下，也别放过去
      try {
        logger?.warn?.(`[data-root-guard] 路径解析失败，按保护处理: ${rawPath}`)
      } catch { /* ignore */ }
      return { kind: 'deny', reason: `路径无法安全解析，按保护处理：${rawPath}` }
    }

    // ⑤ 命中 dataRoot ⇒ 拦下（不调 next）
    if (isInside(root, abs)) {
      diag(env, 'BLOCK ' + name + ' → ' + abs)
      try {
        logger?.warn?.(`[data-root-guard] 已拦截写入 dataRoot: ${name} → ${abs}`)
      } catch { /* ignore */ }
      // ★★ 必须返回 PreToolDecision 的 deny —— 光 return（undefined）会被当成「不表态」放行
      //    这是 2026-12-02 实测踩到的：写成功了两次，就是因为这里返回了 undefined。
      return {
        kind: 'deny',
        reason: `禁止写入插件数据目录（dataRoot）：${abs}。`
          + `该目录存着本插件自己的配置、扩展、表情包与日志，写入会把它弄坏。`
          + `要改文件请写到工作区的其它位置。`,
      }
    }

    return next()
  }

  ctx.on('tools/pre-execute', handler)

  // ⚠️ 必须登记清理：否则 /tools-reload 后监听器会越叠越多，
  //    同一次写入被拦 N 次（日志刷屏、且每次多一层 promise 开销）。
  registerDispose?.(() => {
    try {
      if (typeof ctx.off === 'function') ctx.off('tools/pre-execute', handler)
      else if (typeof ctx.dispose === 'function') { /* cordis 的 ctx 由宿主整体回收 */ }
    } catch { /* ignore */ }
  })

  try {
    logger?.info?.(`[data-root-guard] 已挂载，受保护目录: ${root}（由 wake-permission 切档时开关）`)
  } catch { /* ignore */ }

  return { ok: true, guarded: root }
}
