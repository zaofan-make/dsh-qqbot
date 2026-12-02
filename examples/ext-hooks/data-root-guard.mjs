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
 * 读**不拦**（要的是「可读不可写」）。
 *
 * ## 为什么用文件而不是内存跟 wake-permission 通信
 *
 * 启动钩子与入站扩展是两个独立的 module 实例，内存不共享。唯一的可靠通道是文件：
 *
 *   {dataRoot}/.qqbot-extensions/.state/data-root-guard.json
 *   { "protect": true, "preset": "workspace-write", "at": 1733... }
 *
 * 由 `wake-permission.mjs` 在切档后写，本钩子每次拦截时读（几百字节）。
 * 好处：设置页一改**立即生效**，不用重启，也不用 reload。
 *
 * ## 两个 cwd，绝不能混用（这是最容易写错的地方）
 *
 *   · `session.header.cwd` —— **权限边界**（沙箱的 workspaceRoot 取它），`cd` 不改变它
 *   · 实际工作目录        —— **相对路径的解析基准**，`cd` 会改变它
 *
 * 混用的后果：AI 先 `cd` 到 dataRoot → 再 `write a.txt` → 工具实际写进 dataRoot，
 * 而按 `header.cwd` 解析会判成「工作区里的 a.txt」（区外）→ 闸门整条跳过（fail-open）。
 *
 * 所以：**绝对路径直接判；相对路径必须拿到实际工作目录，拿不到就拒绝**（不认识就拦，
 * 不猜）。实际目录只认宿主 `workingDirectory` 服务 —— 老的
 * `sessionProjections.stateOf(session, key)` 在宿主里已 `@deprecated` 并移除，
 * 调用它只会拿到 undefined 然后静默回落，等于把漏洞留在原地。
 *
 * ## 已知拦不住的
 *
 * · **shell 命令**（`pwsh` 里 `Set-Content …`）—— 本钩子只挂结构化写工具；
 * · **「先写脚本再执行」**：工作区本身可写，AI 可以合法建一个 tmp.mjs（内容里去改
 *   dataRoot），然后 `node tmp.mjs`。静态分析脚本运行时 IO 是做不到的；
 * · **补丁文本里解析不出路径的写入**（格式变体）—— 会放行，见 `patchPathsOf`。
 *
 * 要防到这些级别只能下沉到 OS 级（ACL / 独立低权限账户）。
 *
 * @see docs/extension-contract.md §1（hooks 是"插件启动时跑一次"的扩展点）
 */

import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

/** 诊断日志：超过这个大小就轮转成 `.1`（只留一份旧的，别无限长） */
const DIAG_MAX_BYTES = 512 * 1024

/** 大小写是否不敏感（只在 Windows / macOS 上按不敏感比较；Linux 上区分大小写） */
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin'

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
 * ⚠️ 不做大小写归一 —— 那件事只在 `isInside` 里按平台做（Linux 上区分大小写，
 * 无条件 `toLowerCase` 会把两个不同目录误判成同一个，进而误拦）。
 */
function norm(p) {
  let s = String(p ?? '').trim()
  if (!s) return ''
  // ⚠️ Windows 上 `\` 与 `/` 都是分隔符；POSIX 上 `\` 只是**普通字符**
  //    （`a\b.txt` 是一个合法文件名）—— 无条件按分隔符拆会把两个不同文件误判成同一个。
  s = process.platform === 'win32'
    ? s.replace(/[\\/]+/g, sep)
    : s.replace(/\/+/g, sep)
  // 盘根形态（`C:\`）归一后会是 `C:`，补回来，否则下面的前缀比较会丢边界
  if (/^[a-zA-Z]:$/.test(s)) s += sep
  s = s.replace(new RegExp(`\\${sep}+$`), '')
  return s
}

function foldCase(s) {
  return CASE_INSENSITIVE ? s.toLowerCase() : s
}

/**
 * 解析「路径的真实形态」，但对**尚不存在的部分**不报错：
 * 从最深一级往上找到第一个存在的祖先，对它 `realpath`，再把剩下的尾部拼回去。
 *
 * 为什么需要：`isInside` 只做字符串比较，如果工作区里事先存在一个指向 dataRoot 的
 * 符号链接/目录联接（junction），AI 走链接写入时字面路径在工作区、真实落点在 dataRoot
 * —— 纯词法比较会漏。本函数把链接两侧都还原成真实路径再比。
 */
function realAncestor(abs) {
  let cur = norm(abs)
  if (!cur) return ''
  const tail = []
  // 不设迭代上限：每轮都往上一层，`parent === cur`（到根）自然终止。
  // 设上限反而给了绕过口子 —— 尾部不存在层级特别深时上限先到，函数退回**词法形态**，
  // 而 rootReal 是真实路径形态，两边不同维度 ⇒ isInside 判区外 ⇒ 放行。
  for (;;) {
    try {
      const real = realpathSync.native ? realpathSync.native(cur) : realpathSync(cur)
      return tail.length ? join(real, ...tail.reverse()) : norm(real)
    } catch { /* 不存在 / 无权限 ⇒ 往上退一层 */ }
    const parent = dirname(cur)
    if (!parent || parent === cur) break
    tail.push(basename(cur))
    cur = parent
  }
  // 一路退到根还解析不出来（盘符不存在、权限异常）：退回词法形态 —— 此时与非真实路径
  // 比较仍是"同一维度"，不会凭空放大可写面。
  return norm(abs)
}

/**
 * Windows 的「根相对路径」：`\work\x`（单斜杠开头、不是 UNC）。
 *
 * `path.isAbsolute('\\work\\x')` 在 Windows 上返回 **true**，于是会被当成绝对路径直接比 ——
 * 可 Node 解析它时补的是**进程当前盘符**，不是会话所在盘符。会话在 `D:\work`、进程在 `C:`
 * 时，守卫看的是 `C:\work\x`（区外 ⇒ 放行），而宿主写工具若按会话目录补盘符，
 * 落点就是 `D:\work\x`（区内）—— 等于漏。
 *
 * 怎么处理：**直接拒绝**。两个理由：
 *  ① 这类路径在模型输出里几乎不出现，拒绝几乎不误伤；
 *  ② 「谁补盘符」取决于宿主写工具的实现（进程盘符 vs 会话盘符），我们没法确知 ——
 *     既然不知道，就不猜（猜错的那一边是 fail-open）。
 */
function isRootedNoDrive(p) {
  return process.platform === 'win32' && /^[\\/](?![\\/])/.test(String(p ?? ''))
}

/** abs 是否在 root 之内（含 root 本身）。分隔符边界比较，避免 /work 误匹配 /work-other */
function isInside(root, abs) {
  const r = foldCase(norm(root))
  const a = foldCase(norm(abs))
  if (!r || !a) return false
  if (a === r) return true
  return a.startsWith(r.endsWith(sep) ? r : r + sep)
}

/**
 * 取「相对路径的解析基准」= 会话的**实际工作目录**。
 *
 * 只认宿主 `workingDirectory` 服务（`get(session)` 读已提交的有效绝对目录，无 FS I/O）。
 * 老通道 `sessionProjections.stateOf(session, key)` 已 `@deprecated` 且移除，**不走**。
 *
 * @returns {string|null} 拿不到就是 `null` —— 调用方**必须**据此拒绝相对路径，
 *   不许回落 `header.cwd`（`cd` 之后那是错的，回落到它正是 fail-open 的来源）。
 */
function actualCwdOf(ctx, session) {
  try {
    const wd = ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory
    if (wd && typeof wd.get === 'function') {
      const d = wd.get(session)
      if (typeof d === 'string' && d.trim()) return d
    }
  } catch { /* 服务没装 / 读失败 ⇒ 当作拿不到 */ }
  return null
}

/** 取本次调用的参数对象（`ToolExecutionInput` 的字段是 `arguments`，不是 `args`） */
function argsOf(exec) {
  let a = exec?.arguments
  if (typeof a === 'string') {
    try { a = JSON.parse(a) } catch { return null }
  }
  return a && typeof a === 'object' ? a : null
}

/** 结构化写工具的目标路径（`write`/`edit` 用 `file_path`，编辑器系用 `path`） */
function pathArg(args) {
  if (!args || typeof args !== 'object') return ''
  for (const k of ['file_path', 'filePath', 'path', 'target_file']) {
    const v = args[k]
    if (typeof v === 'string' && v.trim()) return v
  }
  return ''
}

/**
 * `apply_patch` 的目标路径：从补丁文本的头里抠。
 *
 * 认这四种头（V4A 格式，与宿主 apply_patch 工具一致）：
 *
 *     *** Update File: <path>
 *     *** Add File: <path>
 *     *** Delete File: <path>
 *     *** Move to: <path>
 *
 * 解析不出来就返回空数组 → 调用方放行（文档里已把这条列进「拦不住的」）。
 */
function patchPathsOf(args) {
  const text = typeof args?.patch === 'string' ? args.patch
    : typeof args?.input === 'string' ? args.input
      : ''
  if (!text) return []
  const out = []
  const re = /^\*\*\* (?:Update|Add|Delete) File:[ \t]*(.+?)[ \t]*$/gm
  const reMove = /^\*\*\* Move to:[ \t]*(.+?)[ \t]*$/gm
  for (const re1 of [re, reMove]) {
    re1.lastIndex = 0
    let m
    while ((m = re1.exec(text)) !== null) {
      const p = m[1].replace(/^["']|["']$/g, '').trim()
      if (p) out.push(p)
    }
  }
  return out
}

/** 某个工具调用要检查的全部目标路径 */
function targetsOf(name, args) {
  if (name === 'apply_patch') return patchPathsOf(args)
  const one = pathArg(args)
  return one ? [one] : []
}

/** 诊断：把每次加载/拦截写一行到 .state/data-root-guard-diag.log（logger 不一定可见） */
function makeDiag(env, stateDir) {
  if (!stateDir) return () => {}
  const file = join(stateDir, 'data-root-guard-diag.log')
  try { mkdirSync(stateDir, { recursive: true }) } catch { return () => {} }
  return (line) => {
    try {
      try {
        if (statSync(file).size > DIAG_MAX_BYTES) renameSync(file, `${file}.1`)
      } catch { /* 文件还不存在 */ }
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
    } catch { /* ignore */ }
  }
}

export default async function dataRootGuard(env) {
  const { ctx, dataRoot, logger, registerDispose } = env || {}

  if (!ctx || typeof ctx.on !== 'function') return { skipped: 'no-ctx' }
  if (!dataRoot) return { skipped: 'no-data-root' }

  const stateDir = join(dataRoot, '.qqbot-extensions', '.state')
  const statePath = join(stateDir, 'data-root-guard.json')
  const root = norm(dataRoot)
  const diag = makeDiag(env, stateDir)

  diag(`run() | ctx=object dataRoot=${root}`)

  /** 读保护状态；文件不存在/坏掉一律当「不保护」—— 只影响"少保护"，不会误伤正常写入 */
  function readState() {
    try {
      const raw = JSON.parse(readFileSync(statePath, 'utf8'))
      return raw && typeof raw === 'object' ? raw : {}
    } catch {
      return {}
    }
  }

  function deny(abs, extra) {
    return {
      kind: 'deny',
      reason: `禁止写入插件数据目录（dataRoot）：${abs}。`
        + `该目录存着本插件自己的配置、扩展、表情包与日志，写入会把它弄坏。`
        + `要改文件请写到工作区的其它位置。`
        + (extra ? `（${extra}）` : ''),
    }
  }

  async function handler(exec, next) {
    // ① 状态只读一次（每次工具调用都读盘太浪费；保护关着时这是唯一的一次开销）
    const st = readState()
    if (st.protect !== true) return next()

    // ② 只关心写类工具
    const name = String(exec?.name ?? '')
    if (!WRITE_TOOLS.has(name)) return next()

    const args = argsOf(exec)
    const targets = targetsOf(name, args)
    // ③ 解析不出目标路径（补丁格式变体 / 无路径参数）⇒ 放行，文档已说明
    if (targets.length === 0) return next()

    const session = exec?.agent?.session
    const cwd = actualCwdOf(ctx, session)
    const rootReal = realAncestor(root)

    for (const rawIn of targets) {
      const raw = String(rawIn).trim()
      if (!raw) continue

      let abs
      if (isRootedNoDrive(raw)) {
        // Windows 根相对路径（`\work\x`）：`isAbsolute` 说它是绝对路径、补的是**进程**盘符，
        // 而宿主写工具可能补的是**会话**盘符 —— 两者不同就会漏。不猜，直接拒绝。
        diag(`BLOCK ${name} → 根相对路径无盘符: ${raw}`)
        try {
          logger?.warn?.(`[data-root-guard] 拒绝无盘符的根相对路径: ${raw}`)
        } catch { /* ignore */ }
        return {
          kind: 'deny',
          reason: `路径「${raw}」缺少盘符（以分隔符开头），无法确定它落在哪个盘。`
            + `请改写成带盘符的绝对路径（如 D:\\…）或写相对路径。`,
        }
      }
      if (isAbsolute(raw)) {
        abs = raw
      } else if (cwd) {
        abs = resolve(cwd, raw)
      } else {
        // ④ 拿不到实际工作目录 ⇒ **不认识就拦**：相对路径没法安全校验，
        //    回落 header.cwd 正是 `cd` 之后失效的那个方向（fail-open），所以不回落。
        diag(`BLOCK ${name} → 相对路径但无 cwd: ${raw}`)
        try {
          logger?.warn?.(`[data-root-guard] 拿不到实际工作目录，拒绝相对路径写入: ${raw}`)
        } catch { /* ignore */ }
        return {
          kind: 'deny',
          reason: `无法确定当前工作目录，不能安全校验相对路径「${raw}」。`
            + `请改用绝对路径，或先让会话记录一个工作目录。`,
        }
      }

      // ⑤ 两侧都还原成真实路径再比（防符号链接 / junction 绕过）
      const absReal = realAncestor(abs)
      if (isInside(rootReal, absReal)) {
        diag(`BLOCK ${name} → ${absReal}${absReal !== norm(abs) ? ` (via ${abs})` : ''}`)
        try {
          logger?.warn?.(`[data-root-guard] 已拦截写入 dataRoot: ${name} → ${absReal}`)
        } catch { /* ignore */ }
        // ★ 必须返回 PreToolDecision 的 deny —— 光 return（undefined）会被当成「不表态」放行
        return deny(absReal, absReal !== norm(abs) ? `经链接 ${abs}` : '')
      }
    }

    return next()
  }

  ctx.on('tools/pre-execute', handler)

  // ⚠️ 必须登记清理：否则 /tools-reload 后监听器会越叠越多，同一次写入被拦 N 次
  registerDispose?.(() => {
    try {
      if (typeof ctx.off === 'function') ctx.off('tools/pre-execute', handler)
    } catch { /* ignore */ }
  })

  try {
    logger?.info?.(`[data-root-guard] 已挂载，受保护目录: ${root}（由 wake-permission 切档时开关）`)
  } catch { /* ignore */ }

  diag(`mounted | protect=${String(readState().protect)}`)
  return { ok: true, guarded: root }
}
