/**
 * 7-day weekly quota warmup planner, model picker, and persistent cooldown store.
 *
 * Standby accounts in a multi-account pool often sit at 100% weekly quota with
 * an uninitialized or elapsed 7-day reset window (empty `resetTime`, elapsed
 * `resetTime`, or sliding 7-day window). Until one lightweight request touches
 * each independent weekly bucket (`gemini`, dedicated Pro `argon`, `claude`/3P),
 * the 7-day countdown does not advance. Modeled on `lbjlaq/Antigravity-Manager`'s
 * `scheduler.rs` and `quota.rs`, adapted to direct Cloud Code PA pings.
 * @module dsh-llm-antigravity-acp/warmup
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { WeeklyWarmupGroup } from './config.ts'
import { groupKindOf, isWeeklyBucket, type QuotaBucket, type QuotaFamily, type QuotaSnapshot } from './quota.ts'

/** Success cooldown for automatic weekly warmup: 6 days (clears 1 day before the next 7-day reset). */
export const WEEKLY_WARMUP_SUCCESS_COOLDOWN_MS = 6 * 86_400_000
/** Failure cooldown for automatic weekly warmup: 1 hour to prevent retry storms. */
export const WEEKLY_WARMUP_FAILURE_COOLDOWN_MS = 60 * 60_000
/** Cooldown for manual all-accounts warmup: 4 hours (single-account manual warmup bypasses this). */
export const MANUAL_WARMUP_COOLDOWN_MS = 4 * 3_600_000
/** Retention horizon for persisted warmup history entries (30 days). */
export const WARMUP_HISTORY_RETENTION_MS = 30 * 86_400_000
/** Remaining-fraction floor treated as 100% full for weekly warmup eligibility. */
export const WARMUP_FULL_FRACTION = 0.999
/** Remaining-fraction floor for treating a sliding `now + 7d` timestamp as untouched (exact 1.0, since even a 1-token ping drops below 1.0). */
export const WARMUP_SLIDING_FULL_FRACTION = 1
/** Lead tolerance before `resetTime` where a cycle rollover is already eligible (60s). */
export const WEEKLY_RESET_LEAD_TOLERANCE_MS = 60_000
/** Length of one weekly quota window (7 days). */
export const WEEKLY_FULL_WINDOW_MS = 7 * 86_400_000
/** Tolerance below a full 7-day horizon when upstream reports a sliding `now + 7d` timestamp (5 minutes). */
export const WEEKLY_SLIDING_WINDOW_TOLERANCE_MS = 5 * 60_000
/** Background weekly scheduler scan interval (5 minutes). */
export const AUTO_WARMUP_SCAN_INTERVAL_MS = 5 * 60_000
/** Delay between sequential auto-warmup pings (2 seconds). */
export const AUTO_WARMUP_STEP_DELAY_MS = 2_000
/** Extra random jitter ceiling added to auto-warmup spacing (600 ms). */
export const AUTO_WARMUP_STEP_JITTER_MS = 600
/** Delay between multiple buckets warmed on the same account during manual warmup (1.5 seconds). */
export const MANUAL_WARMUP_BUCKET_DELAY_MS = 1_500
/** Maximum accounts warmed in parallel during manual all-accounts warmup. */
export const MANUAL_WARMUP_ACCOUNT_CONCURRENCY = 3
/** Wait after warming an account before forcing a quota refresh so upstream reflects the started timer. */
export const WARMUP_POST_REFRESH_DELAY_MS = 2_000

/** How one warmup run was initiated. */
export type QuotaWarmupMode = 'auto' | 'manual-all' | 'manual-account'

/** Request accepted by `runtime.quotaWarmup()` and remote `quotaWarmup`. */
export interface QuotaWarmupRequest {
  /** Target a single account; omitted warms all eligible accounts in the pool. */
  accountId?: string
  /** Subset of quota groups to warm; defaults to the configured `weeklyWarmupGroups`. */
  groups?: WeeklyWarmupGroup[]
  /** Bypass the 4-hour manual all-accounts cooldown when set. */
  force?: boolean
}

/** Per-bucket warmup outcome. */
export type QuotaWarmupItemStatus = 'warmed' | 'skipped' | 'failed'

/** Outcome of evaluating or warming one weekly bucket on one account. */
export interface QuotaWarmupItemResult {
  accountId: string
  accountLabel: string
  group: QuotaFamily
  bucketId: string
  model?: string
  status: QuotaWarmupItemStatus
  reason?: string
  durationMs?: number
  error?: string
}

/** Aggregated result of one warmup pass (manual or automatic). */
export interface QuotaWarmupSummary {
  triggeredAt: string
  mode: QuotaWarmupMode
  warmed: number
  skipped: number
  failed: number
  items: QuotaWarmupItemResult[]
}

/** One weekly bucket candidate eligible to be pinged. */
export interface WarmupCandidate {
  group: QuotaFamily
  groupName: string
  bucket: QuotaBucket
  cycleId: string
}

/** On-disk shape of `warmup-history.json`. */
export interface WarmupHistoryFile {
  version: 1
  entries: Record<string, number>
  accountLastWarmedAt: Record<string, string>
}

const SLASH_OR_DASH_TZ = /^(\d{4})[/-](\d{2})[/-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\s*([+-]\d{2}:?\d{2}|Z)$/i
const SLASH_OR_DASH_UTC = /^(\d{4})[/-](\d{2})[/-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/

/**
 * Parse an upstream quota `resetTime` string (RFC3339/ISO8601 or slash/dash
 * UTC date-time) into epoch milliseconds.
 * @param resetTime - raw upstream reset timestamp.
 * @returns epoch milliseconds, or undefined when empty or unparseable.
 */
export function parseResetTimeMs(resetTime: string): number | undefined {
  const trimmed = resetTime.trim()
  if (trimmed.length === 0) return undefined
  const withTz = SLASH_OR_DASH_TZ.exec(trimmed)
  if (withTz !== null) {
    const [, y, m, d, hh, mm, ss = '00', rawTz] = withTz
    const tz = rawTz!.toUpperCase() === 'Z'
      ? 'Z'
      : (rawTz!.includes(':') ? rawTz! : `${rawTz!.slice(0, 3)}:${rawTz!.slice(3)}`)
    const parsed = Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}${tz}`)
    if (Number.isFinite(parsed)) return parsed
  }
  const naiveUtc = SLASH_OR_DASH_UTC.exec(trimmed)
  if (naiveUtc !== null) {
    const [, y, m, d, hh, mm, ss = '00'] = naiveUtc
    const parsed = Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}Z`)
    if (Number.isFinite(parsed)) return parsed
  }
  const direct = Date.parse(trimmed)
  if (Number.isFinite(direct)) return direct
  return undefined
}

/**
 * Determine the weekly warmup cycle identifier for a weekly quota bucket.
 *
 * Returns a non-empty cycle id only when the bucket is ~100% full AND its
 * 7-day countdown has not started yet (or just reached rollover):
 * - Empty `resetTime` → `'initial'` (uninitialized weekly timer).
 * - Valid timestamp with `nowMs >= resetMs - 60s` → `String(Math.floor(resetMs / 1000))`.
 * - Valid timestamp with `remainingFraction >= 0.9999` and `resetMs - nowMs >= 7d - 5m`
 *   → `'sliding-full'` (upstream reports a sliding full 7-day window until touched).
 * - Future active countdown or unparseable non-empty string → `undefined`.
 * @param resetTime - bucket `resetTime` string.
 * @param remainingFraction - bucket remaining fraction in `[0, 1]`.
 * @param nowMs - current epoch ms.
 * @returns cycle id when warmup is needed, otherwise undefined.
 */
export function weeklyWarmupCycleId(
  resetTime: string,
  remainingFraction: number,
  nowMs = Date.now(),
): string | undefined {
  if (!Number.isFinite(remainingFraction) || remainingFraction < WARMUP_FULL_FRACTION) return undefined
  if (resetTime.trim().length === 0) return 'initial'
  const resetMs = parseResetTimeMs(resetTime)
  if (resetMs === undefined) return undefined
  if (nowMs >= resetMs - WEEKLY_RESET_LEAD_TOLERANCE_MS) {
    return String(Math.floor(resetMs / 1000))
  }
  if (
    remainingFraction >= WARMUP_SLIDING_FULL_FRACTION
    && resetMs - nowMs >= WEEKLY_FULL_WINDOW_MS - WEEKLY_SLIDING_WINDOW_TOLERANCE_MS
  ) {
    return 'sliding-full'
  }
  return undefined
}

function accountEntitledForGroup(snapshot: QuotaSnapshot, family: QuotaFamily): boolean {
  if (family === 'argon') {
    if ((snapshot.disabledModels ?? []).some(m => /argon/i.test(m))) return false
    if (Array.isArray(snapshot.availableModels) && snapshot.availableModels.length > 0) {
      if (!snapshot.availableModels.some(m => /argon/i.test(m.id))) return false
    }
  }
  if (family === 'claude' && Array.isArray(snapshot.availableModels) && snapshot.availableModels.length > 0) {
    if (!snapshot.availableModels.some(m => /^(?:claude|gpt)/i.test(m.id))) return false
  }
  return true
}

/**
 * Collect every weekly bucket in `snapshot` that belongs to `enabledGroups` and
 * needs a warmup ping at `nowMs` (deduplicated per group + bucket id).
 * @param snapshot - account quota snapshot.
 * @param enabledGroups - allowed quota groups.
 * @param nowMs - current epoch ms.
 * @returns ordered list of eligible weekly bucket candidates.
 */
export function collectWeeklyWarmupBuckets(
  snapshot: QuotaSnapshot | undefined,
  enabledGroups: readonly QuotaFamily[],
  nowMs = Date.now(),
): WarmupCandidate[] {
  if (snapshot === undefined || snapshot.status !== 'ok' || !Array.isArray(snapshot.groups)) return []
  const allowed = new Set<QuotaFamily>(enabledGroups)
  const out: WarmupCandidate[] = []
  const seen = new Set<string>()
  for (const group of snapshot.groups) {
    const family = groupKindOf(group)
    if (!allowed.has(family)) continue
    if (!accountEntitledForGroup(snapshot, family)) continue
    for (const bucket of group.buckets) {
      if (bucket.disabled === true || !isWeeklyBucket(bucket)) continue
      const cycleId = weeklyWarmupCycleId(bucket.resetTime, bucket.remainingFraction, nowMs)
      if (cycleId === undefined) continue
      const bucketKey = `${family}:${bucket.id || `${family}-weekly`}`
      if (seen.has(bucketKey)) continue
      seen.add(bucketKey)
      out.push({
        group: family,
        groupName: group.name,
        bucket: {
          ...bucket,
          id: bucket.id.trim().length > 0 ? bucket.id.trim() : `${family}-weekly`,
        },
        cycleId,
      })
    }
  }
  return out
}

/**
 * Distinct quota families on `snapshot` that currently have an unstarted or
 * reset 100% weekly bucket.
 * @param snapshot - cached or fresh quota snapshot.
 * @param enabledGroups - monitored quota groups.
 * @param nowMs - current epoch ms.
 * @returns unique pending families in stable order.
 */
export function pendingWeeklyWarmupFamilies(
  snapshot: QuotaSnapshot | undefined,
  enabledGroups: readonly QuotaFamily[],
  nowMs = Date.now(),
): QuotaFamily[] {
  const candidates = collectWeeklyWarmupBuckets(snapshot, enabledGroups, nowMs)
  const out: QuotaFamily[] = []
  for (const candidate of candidates) {
    if (!out.includes(candidate.group)) out.push(candidate.group)
  }
  return out
}

function isUsableWarmupModelId(id: string, disabled: ReadonlySet<string>): boolean {
  const trimmed = id.trim()
  const lower = trimmed.toLowerCase()
  if (
    lower.length === 0
    || lower === 'gemini'
    || lower === 'claude'
    || lower === 'argon'
    || lower.includes('-disabled')
    || lower.endsWith('_disabled')
    || lower.startsWith('chat_')
    || lower.startsWith('tab_')
    || lower.includes('internal')
    || lower.includes('-exp')
    || lower.endsWith('-agent')
    || lower.endsWith('-tiered')
    || lower.includes('-tiered-')
    || lower.endsWith('-sonar')
    || lower.endsWith('-image')
    || lower.includes('imagen')
    || lower === 'gemini-flash-worker-agy'
  ) {
    return false
  }
  for (const entry of disabled) {
    if (entry === lower || lower.startsWith(`${entry}-`)) return false
  }
  return true
}

function parseVersionScore(id: string): number {
  const m = /(\d+)(?:[.-](\d+))?/.exec(id)
  if (m === null) return 0
  return Number.parseInt(m[1]!, 10) * 100 + Number.parseInt(m[2] ?? '0', 10)
}

function geminiRank(id: string): number {
  const lower = id.toLowerCase()
  const versionPenalty = Math.max(0, 999 - parseVersionScore(lower))
  if (lower.includes('flash') && lower.endsWith('-low') && !lower.includes('thinking')) return 1_000 + versionPenalty
  if (lower.includes('flash') && !lower.includes('thinking') && !/-(?:medium|high|xhigh|max)$/.test(lower)) return 2_000 + versionPenalty
  if (lower.includes('flash') && lower.endsWith('-medium')) return 3_000 + versionPenalty
  if (lower.includes('flash')) return 4_000 + versionPenalty
  if (lower.endsWith('-low') && !lower.includes('thinking')) return 5_000 + versionPenalty
  if (!lower.includes('thinking') && !/-(?:high|xhigh|max)$/.test(lower)) return 6_000 + versionPenalty
  if (lower.endsWith('-medium')) return 7_000 + versionPenalty
  return 8_000 + versionPenalty
}

function argonRank(id: string): number {
  const lower = id.toLowerCase()
  if (lower.endsWith('-low')) return 10
  if (lower.endsWith('-medium')) return 20
  if (!/-(?:high|xhigh|max)$/.test(lower)) return 30
  if (lower.endsWith('-high')) return 40
  return 50
}

function claudeRank(id: string): number {
  const lower = id.toLowerCase()
  const versionPenalty = Math.max(0, 999 - parseVersionScore(lower))
  if (lower.includes('sonnet') && lower.endsWith('-low') && !lower.includes('thinking')) return 1_000 + versionPenalty
  if (lower.includes('sonnet') && !lower.includes('thinking')) return 2_000 + versionPenalty
  if (lower.includes('haiku')) return 2_500 + versionPenalty
  if (lower.includes('sonnet') && lower.endsWith('-low')) return 3_000 + versionPenalty
  if (lower.includes('sonnet')) return 3_500 + versionPenalty
  if (lower.startsWith('gpt')) return 4_000 + versionPenalty
  if (lower.includes('opus') && lower.endsWith('-low')) return 5_000 + versionPenalty
  if (lower.includes('opus')) return 6_000 + versionPenalty
  return 7_000 + versionPenalty
}

function synthesizeFallbackCandidates(
  catalogModels: readonly string[] | undefined,
  effortsByModel: Record<string, readonly string[]> | undefined,
): string[] {
  if (!Array.isArray(catalogModels) || catalogModels.length === 0) return []
  const out: string[] = []
  for (const id of catalogModels) {
    const trimmed = id.trim()
    if (trimmed.length === 0) continue
    const efforts = effortsByModel?.[trimmed]
    if (Array.isArray(efforts) && efforts.length > 0 && !/-(?:low|medium|high|xhigh|max)$/i.test(trimmed)) {
      const preferred = efforts.includes('low') ? 'low' : (efforts.includes('medium') ? 'medium' : efforts[0]!)
      out.push(`${trimmed}-${preferred}`)
    } else {
      out.push(trimmed)
    }
  }
  return out
}

/**
 * Pick the lightest real upstream model id to ping for `group` on an account.
 * Never returns bare group placeholders (`"claude"`, `"gemini"`, `"argon"`) or
 * disabled/unentitled model ids.
 * @param group - target quota family.
 * @param rawModels - raw active upstream model ids from `fetchAvailableModels`.
 * @param options - fallback catalog models, per-model efforts, and disabled list.
 * @returns a concrete upstream model id, or undefined when none is available.
 */
export function pickWarmupModelForGroup(
  group: QuotaFamily,
  rawModels: readonly string[],
  options?: {
    catalogModels?: readonly string[] | undefined
    effortsByModel?: Record<string, readonly string[]> | undefined
    disabledModels?: readonly string[] | undefined
  },
): string | undefined {
  const disabled = new Set((options?.disabledModels ?? []).map(m => m.trim().toLowerCase()).filter(Boolean))
  const pool = rawModels.length > 0
    ? rawModels
    : synthesizeFallbackCandidates(options?.catalogModels, options?.effortsByModel)
  const usable = [...new Set(pool.map(m => m.trim()).filter(m => isUsableWarmupModelId(m, disabled)))]
  if (usable.length === 0) return undefined

  if (group === 'argon') {
    const matched = usable.filter(m => /argon/i.test(m)).sort((a, b) => argonRank(a) - argonRank(b))
    return matched[0]
  }
  if (group === 'claude') {
    const matched = usable
      .filter(m => /^(?:claude|gpt)/i.test(m))
      .sort((a, b) => claudeRank(a) - claudeRank(b))
    return matched[0]
  }
  const matched = usable
    .filter(m => /^gemini-/i.test(m) && !/argon/i.test(m))
    .sort((a, b) => geminiRank(a) - geminiRank(b))
  if (matched.length > 0) return matched[0]
  return usable.find(m => /^gemini-/i.test(m))
}

/** Normalized account key used in persistent cooldown history (prefers lowercase email). */
export function warmupAccountKey(accountId: string, email?: string): string {
  const normalized = email?.trim().toLowerCase()
  return normalized && normalized.length > 0 ? normalized : accountId
}

/**
 * Atomic JSON store for weekly and manual warmup cooldown history.
 *
 * Isolates three namespaces so manual actions and automatic weekly recovery
 * never collide:
 * - `weekly:<account>:<bucket>:<cycle>` + `weekly-bucket:<account>:<bucket>` (6d success cooldown)
 * - `weekly-fail:<account>:<bucket>:<cycle>` (1h failure cooldown)
 * - `manual:<account>:<group>` (4h cooldown for manual all-accounts warmup)
 */
export class WarmupHistoryStore {
  private entries: Record<string, number> = {}
  private accountLastWarmedAt: Record<string, string> = {}

  /** @param filePath - path to `warmup-history.json` (undefined disables disk persistence). */
  constructor(private readonly filePath?: string) {
    this.load()
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<WarmupHistoryFile>
      if (parsed && typeof parsed === 'object') {
        if (parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
          for (const [k, v] of Object.entries(parsed.entries)) {
            if (typeof v === 'number' && Number.isFinite(v)) this.entries[k] = v
          }
        }
        if (parsed.accountLastWarmedAt && typeof parsed.accountLastWarmedAt === 'object' && !Array.isArray(parsed.accountLastWarmedAt)) {
          for (const [k, v] of Object.entries(parsed.accountLastWarmedAt)) {
            if (typeof v === 'string' && v.length > 0) this.accountLastWarmedAt[k] = v
          }
        }
      }
    } catch {
      this.entries = {}
      this.accountLastWarmedAt = {}
    }
  }

  private persist(nowMs: number): void {
    this.pruneInMemory(nowMs)
    if (!this.filePath) return
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      const payload: WarmupHistoryFile = {
        version: 1,
        entries: this.entries,
        accountLastWarmedAt: this.accountLastWarmedAt,
      }
      const tmp = `${this.filePath}.tmp.${String(process.pid)}.${randomBytes(4).toString('hex')}`
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
      try {
        renameSync(tmp, this.filePath)
      } catch (renameErr) {
        try { unlinkSync(tmp) } catch { /* ignore cleanup error */ }
        throw renameErr
      }
    } catch {
      // Persistence failure never breaks warmup execution; in-memory cooldown remains active.
    }
  }

  private pruneInMemory(nowMs: number): boolean {
    const cutoff = nowMs - WARMUP_HISTORY_RETENTION_MS
    let changed = false
    for (const [key, ts] of Object.entries(this.entries)) {
      if (ts <= cutoff) {
        delete this.entries[key]
        changed = true
      }
    }
    return changed
  }

  private static cycleKey(accountKey: string, bucketId: string, cycleId: string): string {
    return `weekly:${accountKey}:${bucketId}:${cycleId}`
  }

  private static bucketKey(accountKey: string, bucketId: string): string {
    return `weekly-bucket:${accountKey}:${bucketId}`
  }

  private static failureKey(accountKey: string, bucketId: string, cycleId: string): string {
    return `weekly-fail:${accountKey}:${bucketId}:${cycleId}`
  }

  private static manualKey(accountKey: string, group: QuotaFamily): string {
    return `manual:${accountKey}:${group}`
  }

  /** Whether automatic weekly warmup is suppressed by either the 6-day success or 1-hour failure cooldown. */
  isWeeklyCoolingDown(accountKey: string, bucketId: string, cycleId: string, nowMs = Date.now()): boolean {
    const cycleTs = this.entries[WarmupHistoryStore.cycleKey(accountKey, bucketId, cycleId)]
    if (cycleTs !== undefined && nowMs - cycleTs < WEEKLY_WARMUP_SUCCESS_COOLDOWN_MS) return true
    const bucketTs = this.entries[WarmupHistoryStore.bucketKey(accountKey, bucketId)]
    if (bucketTs !== undefined && nowMs - bucketTs < WEEKLY_WARMUP_SUCCESS_COOLDOWN_MS) return true
    const failTs = this.entries[WarmupHistoryStore.failureKey(accountKey, bucketId, cycleId)]
    if (failTs !== undefined && nowMs - failTs < WEEKLY_WARMUP_FAILURE_COOLDOWN_MS) return true
    return false
  }

  /** Record a successful weekly warmup ping (sets 6-day cycle & bucket cooldowns and account timestamp). */
  recordWeeklySuccess(accountKey: string, bucketId: string, cycleId: string, accountId: string, nowMs = Date.now()): void {
    this.entries[WarmupHistoryStore.cycleKey(accountKey, bucketId, cycleId)] = nowMs
    this.entries[WarmupHistoryStore.bucketKey(accountKey, bucketId)] = nowMs
    delete this.entries[WarmupHistoryStore.failureKey(accountKey, bucketId, cycleId)]
    this.accountLastWarmedAt[accountId] = new Date(nowMs).toISOString()
    this.persist(nowMs)
  }

  /** Record a failed weekly warmup ping (sets 1-hour failure cooldown without touching success history). */
  recordWeeklyFailure(accountKey: string, bucketId: string, cycleId: string, nowMs = Date.now()): void {
    this.entries[WarmupHistoryStore.failureKey(accountKey, bucketId, cycleId)] = nowMs
    this.persist(nowMs)
  }

  /** Whether manual all-accounts warmup is within the 4-hour cooldown window for this account+group. */
  isManualCoolingDown(accountKey: string, group: QuotaFamily, nowMs = Date.now()): boolean {
    const ts = this.entries[WarmupHistoryStore.manualKey(accountKey, group)]
    return ts !== undefined && nowMs - ts < MANUAL_WARMUP_COOLDOWN_MS
  }

  /** Record a successful manual warmup ping (also populates weekly bucket cooldown so auto-warmup won't double-ping). */
  recordManualSuccess(
    accountKey: string,
    group: QuotaFamily,
    bucketId: string,
    cycleId: string,
    accountId: string,
    nowMs = Date.now(),
  ): void {
    this.entries[WarmupHistoryStore.manualKey(accountKey, group)] = nowMs
    this.entries[WarmupHistoryStore.cycleKey(accountKey, bucketId, cycleId)] = nowMs
    this.entries[WarmupHistoryStore.bucketKey(accountKey, bucketId)] = nowMs
    delete this.entries[WarmupHistoryStore.failureKey(accountKey, bucketId, cycleId)]
    this.accountLastWarmedAt[accountId] = new Date(nowMs).toISOString()
    this.persist(nowMs)
  }

  /** Last successful quota warmup ISO timestamp recorded for `accountId`. */
  lastWarmedAt(accountId: string): string | undefined {
    return this.accountLastWarmedAt[accountId]
  }

  /** Prune expired entries (> 30 days old) and persist when anything was removed. */
  prune(nowMs = Date.now()): void {
    if (this.pruneInMemory(nowMs)) this.persist(nowMs)
  }
}
