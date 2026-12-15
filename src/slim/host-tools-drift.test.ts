/**
 * 宿主工具契约漂移检测（vitest）。
 *
 * 背景：slim 的 contracts.ts / tones 按 DSH 0.3.0-rc.2 的本机真实 tool schema 写的。
 * 宿主升级一旦改了某工具的 description 或参数结构，我们不会立刻知道 ——
 * 用一份提交在仓库里的宿主基线快照 `host-tools.snapshot.json` 来报警：
 *
 *   ① 离线：快照 ↔ contracts.ts 必须一致（CI 必跑）
 *   ② 本机有 DSH 会话时：拿「最新一个未精简会话 header 里的 tool schema」实时对比快照
 *        - description sha1 前 12 位不同    ⇒ 宿主工具说明变了（红）
 *        - required 不同                   ⇒ 必填参数变了（红）
 *        - 快照 coreKeys 里的参数没了        ⇒ 参数被删/改名（红）
 *        - 多出可选参数（subagent 的 cwd…）  ⇒ 不算漂移
 *   ⚠️ 已启用 slim 的会话（description 含中文）会被跳过 —— 那是我们自己的文案，不是宿主原文。
 *
 * 确认是宿主升级后：`node scripts/check-host-tools.mjs --write` 刷新快照，
 * 再检查 contracts.ts / tones 文案是否还匹配 → 一起改完提交。
 */
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { TOOL_CONTRACTS } from './contracts.js'

interface SnapshotTool { descriptionHash: string; required: string[]; coreKeys: string[] }
interface Snapshot { meta: Record<string, unknown>; tools: Record<string, SnapshotTool> }

const SNAP_URL = new URL('./host-tools.snapshot.json', import.meta.url)
const snap = JSON.parse(readFileSync(SNAP_URL, 'utf8')) as Snapshot

const sha12 = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 12)
const CJK = /[\u4e00-\u9fff]/

/** 本机从未出现过的工具（Windows 没有 bash）——允许快照里没有 */
const ALLOWED_NO_OBSERVATION = new Set(['bash'])

describe('宿主工具契约漂移：快照 ↔ contracts.ts（离线必过）', () => {
  it('快照里的每个工具都在 contracts 里；required 一致 且 contract.paramKeys ⊆ coreKeys', () => {
    for (const [name, s] of Object.entries(snap.tools)) {
      const c = TOOL_CONTRACTS[name]
      expect(c, `${name} 不在 TOOL_CONTRACTS`).toBeTruthy()
      expect([...c!.required].sort(), `${name} required`).toEqual([...s.required].sort())
      for (const k of c!.paramKeys) expect(s.coreKeys, `${name} 缺 coreKey ${k}`).toContain(k)
    }
  })

  it('contracts 里的工具都在快照里（除本机从未见过的）', () => {
    const missing = Object.keys(TOOL_CONTRACTS).filter((n) => !(n in snap.tools))
    expect(missing.filter((n) => !ALLOWED_NO_OBSERVATION.has(n)), '缺基线快照 → node scripts/check-host-tools.mjs --write').toEqual([])
  })
})

// ── 实时宿主（读本机 DSH 会话 header）─────────────────────────────────

interface LiveTool { description: string; paramKeys: string[]; required: string[] }
type LiveTools = Record<string, LiveTool>

function findToolsArray(o: unknown, depth = 0): unknown[] | null {
  if (!o || typeof o !== 'object' || depth > 5) return null
  if (Array.isArray(o) && o.length && o[0] && typeof o[0] === 'object' && 'name' in (o[0] as object) && 'parameters' in (o[0] as object)) return o
  for (const k of Object.keys(o as object)) {
    const r = findToolsArray((o as Record<string, unknown>)[k], depth + 1)
    if (r) return r
  }
  return null
}

function listSessionFiles(dir: string, out: string[] = []): string[] {
  let ents: import('node:fs').Dirent[] = []
  try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of ents) {
    const p = join(dir, e.name)
    if (e.isDirectory()) listSessionFiles(p, out)
    else if (e.name === 'session.v4.jsonl.zstd') out.push(p)
  }
  return out
}

/** 已启用 slim 的会话 ⇒ description 含中文（跳过：那是我们自己的文案） */
function looksSlimmed(tools: LiveTools): boolean {
  for (const [name, t] of Object.entries(tools)) {
    if (name in snap.tools && CJK.test(t.description)) return true
  }
  return false
}

/** 读本机最近若干个「未精简」的 DSH 会话（最多 8 个）→ 候选列表；拿不到返回 [] */
function readCleanHostSessions(): Array<{ file: string; tools: LiveTools }> {
  const out: Array<{ file: string; tools: LiveTools }> = []
  try {
    const dir = process.env.DSH_HOST_SESSIONS_DIR || join(homedir(), '.dsh', 'sessions')
    if (!existsSync(dir)) return out
    if (typeof zstdDecompressSync !== 'function') return out
    const files = listSessionFiles(dir)
      .map((f) => ({ f, t: statSync(f).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(0, 12)
    for (const { f } of files) {
      let arr: unknown[] | null = null
      try {
        const out = zstdDecompressSync(readFileSync(f)).toString('utf8')
        for (const ln of out.split('\n')) {
          if (!ln.includes('"tools"')) continue
          try { arr = findToolsArray(JSON.parse(ln)); if (arr) break } catch { /* not JSON line */ }
        }
      } catch { continue }
      if (!arr) continue
      const tools: LiveTools = {}
      for (const t of arr as Array<{ name?: string; description?: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } }>) {
        if (!t?.name) continue
        tools[t.name] = {
          description: String(t.description ?? ''),
          paramKeys: Object.keys(t.parameters?.properties ?? {}).sort(),
          required: (t.parameters?.required ?? []).slice().sort(),
        }
      }
      if (looksSlimmed(tools)) continue // 被 slim 改过的会话 → 跳过
      // ★ 跳过「零基线工具」的会话（driftOf 返回空 ⇒ 会被误判成完全吻合）
      if (!Object.keys(tools).some((n) => n in snap.tools)) continue
      out.push({ file: f, tools })
      if (out.length >= 8) break
    }
  } catch { /* ignore */ }
  return out
}

/** 单会话 ⇄ 快照的漂移清单 */
function driftOf(tools: LiveTools): string[] {
  const drift: string[] = []
  for (const [name, s] of Object.entries(snap.tools)) {
    const t = tools[name]
    if (!t) continue // 该会话把工具 restrict 掉了 → 本次跳过
    const h = sha12(t.description)
    if (h !== s.descriptionHash) {
      drift.push(`${name}: description 变了（${s.descriptionHash} → ${h}）\n      现在: ${t.description.replace(/\n/g, ' ').slice(0, 120)}`)
    }
    const reqNow = [...t.required].sort()
    if (JSON.stringify(reqNow) !== JSON.stringify([...s.required].sort())) {
      drift.push(`${name}: required 变了（[${s.required.join(',')}] → [${reqNow.join(',')}]）`)
    }
    for (const k of s.coreKeys) {
      if (!t.paramKeys.includes(k)) drift.push(`${name}: 参数被删/改名 ${k}（现在: ${t.paramKeys.join(',')}）`)
    }
  }
  return drift
}

const candidates = readCleanHostSessions()

describe('宿主工具契约漂移：实时宿主 ⇄ 快照（有本机会话时）', () => {
  it('description 哈希 / required / coreKeys：没有漂移（候选中至少一个会话完全吻合）', () => {
    if (!candidates.length) {
      console.warn('[host-tools-drift] 本机没有可读的「未精简」DSH 会话 → 跳过实时对比')
      return
    }
    const results = candidates.map((x) => ({ file: x.file, drift: driftOf(x.tools) }))
    if (results.some((r) => r.drift.length === 0)) return // 至少一个会话完全一致 ⇒ 宿主没变
    // 全都不吻合 ⇒ 报漂移最少的那份（有些会话用 persistent shell 等变体，不算宿主升级）
    results.sort((a, b) => a.drift.length - b.drift.length)
    const worst = results[0]
    expect(
      worst.drift,
      `宿主工具已变！确认 DSH 升级后：node scripts/check-host-tools.mjs --write 刷新快照，并同步 contracts.ts / tones 文案。
  对照会话: ${worst.file}
  ` + worst.drift.join('\n  '),
    ).toEqual([])
  })
})