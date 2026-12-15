#!/usr/bin/env node
/**
 * 宿主工具契约漂移检测（CLI 版）
 *
 *   node scripts/check-host-tools.mjs            拿「本机最新 DSH 会话 header」⇄ src/slim/host-tools.snapshot.json 对比
 *   node scripts/check-host-tools.mjs --write    确认宿主升级后：扫最近 40 个会话的多数派，重写快照
 *
 * 退出码：0 = 一致；1 = 有漂移；2 = 找不到宿主会话 / 环境不支持
 *
 * 漂移判定（同 src/slim/host-tools-drift.test.ts）：
 *   · description sha1 前 12 位变了  → 漂移
 *   · required 变了                   → 漂移
 *   · 快照里的 paramKeys 少了         → 漂移
 *   · 多出可选参数                    → 提示（不算漂移）
 *   · 该会话没启用的工具（restrict）    → 跳过
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib' // ★ 用 namespace 导入：老 Node 没有 zstdDecompressSync 也不会在静态 import 阶段 SyntaxError

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const SNAP_PATH = join(ROOT, 'src', 'slim', 'host-tools.snapshot.json')

const WRITE = process.argv.includes('--write')
const sha12 = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12)
const SESSIONS_DIR = process.env.DSH_HOST_SESSIONS_DIR || join(homedir(), '.dsh', 'sessions')

function listSessionFiles(dir, out = []) {
  let ents = []
  try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of ents) {
    const p = join(dir, e.name)
    if (e.isDirectory()) listSessionFiles(p, out)
    else if (e.name === 'session.v4.jsonl.zstd') out.push(p)
  }
  return out
}

function findToolsArray(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 5) return null
  if (Array.isArray(o) && o.length && o[0] && typeof o[0] === 'object' && 'name' in o[0] && 'parameters' in o[0]) return o
  for (const k of Object.keys(o)) {
    const r = findToolsArray(o[k], depth + 1)
    if (r) return r
  }
  return null
}

function toolsOfSession(file) {
  if (typeof zlib.zstdDecompressSync !== 'function') return null
  try {
    const out = zlib.zstdDecompressSync(readFileSync(file)).toString('utf8')
    for (const ln of out.split('\n')) {
      if (!ln.includes('"tools"')) continue
      try {
        const arr = findToolsArray(JSON.parse(ln))
        if (arr) return arr
      } catch { /* not json */ }
    }
  } catch { /* ignore */ }
  return null
}

function newestFiles(limit) {
  return listSessionFiles(SESSIONS_DIR)
    .map((f) => ({ f, t: statSync(f).mtimeMs }))
    .sort((a, b) => b.t - a.t)
    .slice(0, limit)
}

const CJK = /[\u4e00-\u9fff]/

/** 已启用 slim 的会话 ⇒ description 含中文（跳过：那是我们自己的文案，不是宿主原文） */
function looksSlimmed(tools, names) {
  for (const n of names) {
    const t = tools[n]
    if (t && CJK.test(t.description)) return true
  }
  return false
}

function mapTools(arr) {
  const m = {}
  for (const t of arr) {
    if (!t || !t.name) continue
    m[t.name] = {
      description: String(t.description ?? ''),
      paramKeys: Object.keys(t.parameters?.properties ?? {}).sort(),
      required: (t.parameters?.required ?? []).slice().sort(),
    }
  }
  return m
}

if (!existsSync(SESSIONS_DIR)) {
  console.error('✗ 找不到 DSH 会话目录: ' + SESSIONS_DIR)
  process.exit(2)
}
if (typeof zlib.zstdDecompressSync !== 'function') {
  console.error('✗ 当前 Node 不支持 zlib.zstdDecompressSync（需要 Node >= 22.15）→ 无法读会话文件，退出')
  process.exit(2)
}

if (WRITE) {
  // —— 多会话多数派 → 重写快照 ——
  const snap = existsSync(SNAP_PATH) ? JSON.parse(readFileSync(SNAP_PATH, 'utf8')) : { tools: {} }
  const names = new Set(Object.keys(snap.tools ?? {}))
  // 也把 contracts.ts 里所有名字并进来
  try {
    const cts = readFileSync(join(ROOT, 'src', 'slim', 'contracts.ts'), 'utf8')
    for (const m of cts.matchAll(/^  ([a-z_]+): \{ paramKeys:/gm)) names.add(m[1])
  } catch { /* ignore */ }
  const agg = {}
  let scanned = 0
  const nameList = [...names]
  for (const { f } of newestFiles(90)) {
    const arr = toolsOfSession(f)
    if (!arr) continue
    const m = mapTools(arr)
    if (looksSlimmed(m, nameList)) continue // 跳过已精简会话
    scanned++
    for (const t of arr) {
      if (!names.has(t.name)) continue
      const keys = Object.keys(t.parameters?.properties ?? {}).sort()
      const req = (t.parameters?.required ?? []).slice().sort()
      const h = sha12(String(t.description ?? ''))
      const id = JSON.stringify({ keys, req, h })
      if (!agg[t.name]) agg[t.name] = []
      agg[t.name].push({ t: 0, keys, req, h })
    }
  }
  const tools = {}
  for (const n of names) {
    const list = agg[n]
    if (!list || !list.length) continue
    const latest = list[0] // 新的在前（按 newestFiles 顺序）
    const reqSig = JSON.stringify(latest.req)
    const same = list.filter((o) => JSON.stringify(o.req) === reqSig)
    let core = same[0].keys.slice()
    for (const o of same) core = core.filter((k) => o.keys.includes(k))
    tools[n] = { descriptionHash: latest.h, required: latest.req, coreKeys: core }
  }
  const observed = Object.keys(tools).length
  if (observed === 0) {
    console.error('✗ 没有采集到任何有效工具观测（会话为空 / 不可解析 / 全是精简会话）→ 保留原快照，不覆盖')
    process.exit(2)
  }
  const next = {
    meta: {
      note: '宿主 DSH 基础工具结构基线（最近 40 个会话 header 多数派）。宿主升级改了 description / 参数结构 ⇒ src/slim/host-tools-drift.test.ts 会红；刷新用 node scripts/check-host-tools.mjs --write。',
      dshVersion: snap.meta?.dshVersion ?? '0.3.0-rc.2',
      capturedAt: new Date().toISOString().slice(0, 10),
      sessionsScanned: scanned,
    },
    tools,
  }
  writeFileSync(SNAP_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8')
  console.log(`✓ 快照已重写：${observed} 个工具（扫了 ${scanned} 个会话，多数派）`)
  console.log('  记得一并检查 src/slim/contracts.ts 与 src/slim/tones 的文案是否还匹配。')
  process.exit(0)
}

// —— 默认：最新 clean 候选会话 ⇄ 快照（任一完全吻合 ⇒ OK）——
if (!existsSync(SNAP_PATH)) {
  console.error('✗ 没有快照文件：' + SNAP_PATH + '（先跑 --write）')
  process.exit(2)
}
const snap = JSON.parse(readFileSync(SNAP_PATH, 'utf8'))
const snapNames = Object.keys(snap.tools || {})

function driftOf(tools) {
  const drift = []
  const extra = []
  let skipped = 0
  for (const [name, s] of Object.entries(snap.tools)) {
    const t = tools[name]
    if (!t) { skipped++; continue }
    const h = sha12(t.description)
    const reqNow = t.required.slice().sort()
    const reqSnap = s.required.slice().sort()
    const core = s.coreKeys || []
    const missingKeys = core.filter((k) => !t.paramKeys.includes(k))
    const addedKeys = t.paramKeys.filter((k) => !core.includes(k) && !reqSnap.includes(k))
    if (h !== s.descriptionHash) drift.push(`${name}: description 变了（${s.descriptionHash} → ${h}）\n      现在: ${t.description.replace(/\n/g, ' ').slice(0, 120)}`)
    if (JSON.stringify(reqNow) !== JSON.stringify(reqSnap)) drift.push(`${name}: required 变了（[${reqSnap.join(',')}] → [${reqNow.join(',')}]）`)
    if (missingKeys.length) drift.push(`${name}: 参数少了 ${missingKeys.join(',')}（现在: ${t.paramKeys.join(',')}）`)
    if (addedKeys.length) extra.push(`${name}: 多了可选参数 ${addedKeys.join(',')}`)
  }
  return { drift, extra, skipped }
}

const cands = []
for (const { f } of newestFiles(12)) {
  const arr = toolsOfSession(f)
  if (!arr) continue
  const m = mapTools(arr)
  if (looksSlimmed(m, snapNames)) continue
  // ★ 跳过「零基线工具」的候选（driftOf 会返回空 ⇒ 被误判成完全吻合）
  if (snapNames.filter((n) => m[n]).length === 0) continue
  cands.push({ f, m })
  if (cands.length >= 8) break
}
if (!cands.length) { console.error('✗ 最近 12 个会话里没有「未精简」的可用会话'); process.exit(2) }

console.log(`基线: DSH ${snap.meta?.dshVersion ?? '?'} (${snap.meta?.capturedAt ?? '?'})`)
const results = cands.map(({ f, m }) => ({ f, ...driftOf(m) }))
const okOne = results.find((r) => r.drift.length === 0)
if (okOne) {
  console.log(`对照: ${okOne.f}`)
  console.log('')
  console.log(`✓ 无漂移：宿主工具说明 / 参数结构与快照一致（${Object.keys(snap.tools).length - okOne.skipped} 个已比对，${okOne.skipped} 个本会话未启用）`)
  if (okOne.extra.length) console.log('提示（不算漂移）: ' + okOne.extra.join('；'))
  process.exit(0)
}
results.sort((a, b) => a.drift.length - b.drift.length)
const w = results[0]
console.log(`对照: ${w.f}`)
console.log('')
console.log('✗ 检测到宿主工具漂移 ' + w.drift.length + ' 项:')
for (const d of w.drift) console.log('  • ' + d)
console.log('')
console.log('确认是 DSH 升级后：node scripts/check-host-tools.mjs --write 刷新快照，并同步 contracts.ts / tones 文案。')
process.exit(1)
