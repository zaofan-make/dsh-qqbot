/**
 * Plan quota and per-account subscription/model entitlement reader.
 *
 * When the account holds an OAuth credential in its isolated keychain or token
 * file, reads directly from Google Cloud Code PA (`loadCodeAssist`,
 * `retrieveUserQuotaSummary`, `fetchAvailableModels` on `daily-cloudcode-pa`
 * first) so subscription tiers (`ULTRA` / `PRO` / `FREE`), Pro's independent
 * Argon weekly bucket, and regional/student model differences (`Claude 4.6` vs
 * `Claude 5.5`, `gemini-4-argon-disabled`) are reported verbatim. Falls back to
 * the official quota command when direct credentials are unavailable.
 * @module dsh-llm-antigravity-acp/quota
 */

import { SYSTEM_ACCOUNT_ID, type AccountLayout } from './accounts.ts'
import type { CatalogModel } from './catalog.ts'
import {
  AuthRejectedError,
  inspectCloudCodeAccount,
  VerificationRequiredError,
  type CloudCodeTransport,
  type SubscriptionTier,
} from './cloudcode.ts'
import type { Effort, QuotaSource } from './config.ts'
import { readStoredCredentialRaw } from './credential.ts'
import { hasFileSession } from './credential-files.ts'
import { readVersion, syncOAuthToken, usageCommand, type CommandRunner } from './preflight.ts'

/** One quota window. */
export interface QuotaBucket {
  id: string
  name: string
  window: string
  remainingFraction: number
  resetTime: string
  /** The CLI or upstream says this window does not apply right now, such as a 5-hour window paused after the weekly window is spent. */
  disabled?: boolean
}

/** Remaining fraction at or below which an active quota window is treated as exhausted (`<= 0.5%`, displays as `0%`). */
export const QUOTA_EXHAUSTED_FRACTION = 0.005

/**
 * Whether one window is the weekly (7-day) bucket. Upstream either names the
 * window `weekly` or encodes it in the bucket id (`gemini-weekly`, `3p-7d`), so
 * both fields are matched. A bucket upstream marked disabled is still the
 * weekly bucket; each caller decides what an inactive window means for it.
 * @param bucket - quota window.
 * @returns true when the bucket is the weekly window.
 */
export function isWeeklyBucket(bucket: Pick<QuotaBucket, 'id' | 'window'>): boolean {
  return /week|7d/i.test(`${bucket.window} ${bucket.id}`)
}

/**
 * Whether one window is the short rolling (5-hour) bucket.
 * @param bucket - quota window.
 * @returns true when the bucket represents the 5-hour rolling cap.
 */
export function isShortBucket(bucket: Pick<QuotaBucket, 'id' | 'window' | 'name'>): boolean {
  if (bucket.window === '5h') return true
  return /\b5\s*h\b|five[-_\s]*hour|5\s*小时/i.test(`${bucket.window} ${bucket.id} ${bucket.name}`)
}

/**
 * Whether a quota bucket is actively constraining traffic at `now`.
 * Disabled buckets (e.g. a 5h window paused once the weekly window hits 0%)
 * and buckets whose `resetTime` has already elapsed are inactive.
 * @param bucket - quota window.
 * @param now - current epoch ms.
 * @returns true when the bucket is active.
 */
export function isBucketActive(bucket: QuotaBucket, now = Date.now()): boolean {
  if (bucket.disabled === true) return false
  if (bucket.resetTime.trim().length > 0) {
    const resetMs = Date.parse(bucket.resetTime)
    if (Number.isFinite(resetMs) && resetMs <= now) return false
  }
  return true
}

/** Active bucket whose remaining fraction is at or below a threshold. */
export interface ExhaustedBucket {
  bucket: QuotaBucket
  kind: 'weekly' | 'short'
  resetMs: number | undefined
}

/**
 * Return the active bucket (weekly, 5-hour, or other rolling window) that
 * blocks traffic for `group` at `now` because its remaining fraction is at or
 * below `threshold`. When multiple buckets are blocked, picks the one that
 * stays blocked the longest (preferring weekly on ties).
 * @param group - model quota group.
 * @param now - current epoch ms.
 * @param threshold - remaining fraction ceiling (default `QUOTA_EXHAUSTED_FRACTION`).
 * @returns the blocking bucket, or undefined when every active bucket is above `threshold`.
 */
export function blockingExhaustedBucket(
  group: QuotaGroup | undefined,
  now = Date.now(),
  threshold = QUOTA_EXHAUSTED_FRACTION,
): ExhaustedBucket | undefined {
  if (group === undefined) return undefined
  let best: ExhaustedBucket | undefined
  for (const bucket of group.buckets) {
    if (!isBucketActive(bucket, now)) continue
    if (bucket.remainingFraction > threshold) continue
    const parsedReset = bucket.resetTime.trim().length > 0 ? Date.parse(bucket.resetTime) : Number.NaN
    const candidate: ExhaustedBucket = {
      bucket,
      kind: isWeeklyBucket(bucket) ? 'weekly' : 'short',
      resetMs: Number.isFinite(parsedReset) ? parsedReset : undefined,
    }
    if (best === undefined) {
      best = candidate
      continue
    }
    if (candidate.resetMs !== undefined && best.resetMs !== undefined) {
      if (candidate.resetMs > best.resetMs || (candidate.resetMs === best.resetMs && candidate.kind === 'weekly' && best.kind !== 'weekly')) {
        best = candidate
      }
    } else if (candidate.kind === 'weekly' && best.kind !== 'weekly') {
      best = candidate
    } else if (candidate.kind === best.kind && candidate.resetMs !== undefined && best.resetMs === undefined) {
      best = candidate
    }
  }
  return best
}

/**
 * Effective remaining fraction of one quota group at `now`: the tightest
 * (minimum) remaining fraction across all active windows (weekly, 5h, etc.).
 * @param group - model quota group.
 * @param now - current epoch ms.
 * @returns clamped fraction in `[0, 1]`, or undefined when no active bucket exists.
 */
export function effectiveRemainingFraction(group: QuotaGroup | undefined, now = Date.now()): number | undefined {
  if (group === undefined) return undefined
  let min: number | undefined
  for (const bucket of group.buckets) {
    if (!isBucketActive(bucket, now)) continue
    const fraction = Math.max(0, Math.min(1, bucket.remainingFraction))
    if (min === undefined || fraction < min) min = fraction
  }
  return min
}

/** One model group sharing its windows. */
export interface QuotaGroup {
  kind?: 'gemini' | 'argon' | 'claude'
  name: string
  description: string
  buckets: QuotaBucket[]
}

/** Quota and entitlement snapshot of one account. */
export interface QuotaSnapshot {
  status: 'ok' | 'error'
  updatedAt: string
  groups: QuotaGroup[]
  error?: string
  /** The CLI reported no login, or a legacy print-mode preflight found no credential. */
  notSignedIn?: boolean
  /** The stored OAuth login was rejected and must be renewed by signing in again. */
  reloginRequired?: boolean
  /** Google asks the owner to verify this account (Cloud Code 403 `VALIDATION_REQUIRED`). */
  verificationRequired?: boolean
  /** Browser link that clears the verification, when upstream gave one. */
  verificationUrl?: string
  /** Authoritative subscription tier from `loadCodeAssist`. */
  subscriptionTier?: SubscriptionTier
  /** Human-readable subscription plan name (e.g. `Google AI Ultra`, `Google AI Pro`). */
  subscriptionName?: string
  /** Active ACP models actually entitled on this account. */
  availableModels?: CatalogModel[]
  /** Active raw upstream model ids discovered from `fetchAvailableModels`. */
  rawModelIds?: string[]
  /** Upstream Cloud Code project id discovered from `loadCodeAssist`. */
  projectId?: string
  /** Whether this account uses the consumer Cloud Code track (`aicode-consumers`). */
  consumerTrack?: boolean
  /** Per-model offered efforts discovered from upstream. */
  effortsByModel?: Record<string, Effort[]>
  /** Per-model context window ceiling discovered from upstream. */
  maxTokensByModel?: Record<string, number>
  /** Models explicitly marked disabled for this account (e.g. `gemini-4-argon`). */
  disabledModels?: string[]
  /** True on Ultra/Enterprise where Argon shares the Gemini pool instead of a split bucket. */
  argonSharedWithGemini?: boolean
  /**
   * Account this snapshot was read from. Set by the runtime so a caller can
   * tell which subscription a number belongs to instead of assuming the account
   * that happened to serve the previous step.
   */
  accountId?: string
  /** Display name or address of that account. */
  accountLabel?: string
  /**
   * Model the caller asked about, echoed back. A client keeps a response only
   * while it still matches the model on screen, so a slow read for the previous
   * model can never overwrite the new one.
   */
  model?: string
  /** Windows that govern `model` on this account, resolved against its entitlements. */
  focus?: ModelQuotaFocus
}

/** Quota family that governs one model. */
export type QuotaFamily = 'gemini' | 'argon' | 'claude'

/**
 * Resolution of the windows that govern one model on one account.
 *
 * `entitled: false` means this account cannot serve the model at all — Argon on
 * a Pro plan, for example — and the caller must not substitute another family's
 * windows: a Pro account's untouched Gemini pool is not Argon capacity.
 */
export interface ModelQuotaFocus {
  model: string
  family: QuotaFamily
  /** Whether this account may spend the model. */
  entitled: boolean
  /** Why the model has no windows here. */
  reason?: 'model-not-entitled' | 'no-groups'
  /** Windows that govern the model; absent unless `entitled`. */
  group?: QuotaGroup
}

/**
 * Parse `agy -p /usage --output-format json` output.
 * @param stdout - command stdout.
 * @returns the quota groups.
 */
export function parseUsage(stdout: string): QuotaGroup[] {
  const parsed = JSON.parse(stdout) as {
    status?: unknown
    response?: unknown
    error?: unknown
    command?: { name?: unknown; data?: { groups?: unknown; error?: unknown } }
  }
  const explicitError = extractUsageError(parsed)
  if (explicitError !== undefined) throw new Error(`agy /usage failed: ${explicitError}`)
  const groups = parsed.command?.data?.groups
  if (groups === null && parsed.status === 'SUCCESS' && parsed.command?.name === 'usage') return []
  if (!Array.isArray(groups)) {
    const response = typeof parsed.response === 'string' && parsed.response.trim().length > 0 && parsed.status !== 'SUCCESS'
      ? parsed.response.trim()
      : undefined
    throw new Error(response !== undefined ? `agy /usage failed: ${response}` : 'agy /usage returned no quota groups')
  }
  return groups.map((raw) => {
    const group = raw as { name?: string; description?: string; buckets?: unknown[] }
    const name = String(group.name ?? '')
    const lower = name.toLowerCase()
    const kind: QuotaGroup['kind'] = lower.includes('argon')
      ? 'argon'
      : (/claude|gpt|oss|3p|third[-_\s]*party/.test(lower) ? 'claude' : 'gemini')
    return {
      kind,
      name,
      description: String(group.description ?? ''),
      buckets: (Array.isArray(group.buckets) ? group.buckets : []).map((b) => {
        const bucket = b as Record<string, unknown>
        return {
          id: String(bucket.id ?? ''),
          name: String(bucket.name ?? ''),
          window: String(bucket.window ?? ''),
          remainingFraction: typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction : 0,
          resetTime: String(bucket.reset_time ?? ''),
          ...(bucket.disabled === true ? { disabled: true } : {}),
        }
      }),
    }
  })
}

/**
 * Pick the quota group that serves one model family.
 * Checks dedicated Argon groups first (`gemini-4-argon` on Pro), then falls
 * back to Gemini (shared pool on Ultra) or Claude/GPT.
 * @param groups - quota groups.
 * @param model - model family id.
 * @returns the matching group.
 */
export function groupForModel(groups: readonly QuotaGroup[], model: string): QuotaGroup | undefined {
  const lower = model.toLowerCase()
  if (lower.includes('argon')) {
    const argonGroup = groups.find(g => g.kind === 'argon' || (/\bargon\b/i.test(g.name) && g.kind !== 'gemini'))
    if (argonGroup !== undefined) return argonGroup
    return groups.find(g => g.kind === 'gemini' || (/gemini/i.test(g.name) && !/claude|gpt|3p/i.test(g.name))) ?? groups[0]
  }
  const gemini = lower.includes('gemini')
  if (gemini) {
    return groups.find(g => g.kind === 'gemini' || (/gemini/i.test(g.name) && g.kind !== 'argon')) ?? groups[0]
  }
  return groups.find(g => g.kind === 'claude' || /claude|gpt|3p/i.test(g.name)) ?? groups[0]
}

/**
 * Quota family that governs one model id.
 * Argon keeps its own bucket on Pro, so it is not folded into `gemini` here.
 * @param model - model id.
 * @returns the family.
 */
export function quotaFamilyFor(model: string): QuotaFamily {
  if (/argon/i.test(model)) return 'argon'
  if (/claude|gpt|oss/i.test(model)) return 'claude'
  return 'gemini'
}

/** Kind of one group, deriving it from the name when upstream omitted it. */
export function groupKindOf(group: QuotaGroup): QuotaFamily {
  return group.kind ?? (/argon/i.test(group.name) ? 'argon' : (/claude|gpt|oss|3p|third[-_\s]*party/i.test(group.name) ? 'claude' : 'gemini'))
}

function modelExplicitlyDenied(snapshot: QuotaSnapshot, model: string): boolean {
  const lower = model.toLowerCase()
  if ((snapshot.disabledModels ?? []).some((entry) => {
    const e = entry.toLowerCase()
    return e === lower || lower.startsWith(`${e}-`) || (/argon/i.test(e) && /argon/i.test(lower))
  })) {
    return true
  }
  const entitled = snapshot.availableModels
  if (Array.isArray(entitled) && entitled.length > 0) {
    const listed = entitled.some((entry) => {
      const e = entry.id.toLowerCase()
      return e === lower || lower.startsWith(`${e}-`) || (/argon/i.test(e) && /argon/i.test(lower))
    })
    if (!listed) return true
  }
  return false
}

/**
 * Whether this account positively cannot serve Argon. Only evidence counts, so
 * a snapshot that reports no entitlements at all keeps the historic behaviour
 * of trusting the group list; a plan that lists its models, disables Argon by
 * name, or is a Pro/Free plan never borrows the Gemini pool for it.
 * @param snapshot - account snapshot.
 * @param model - requested model id.
 * @returns true when Argon is known to be unavailable.
 */
function argonUnavailable(snapshot: QuotaSnapshot, model: string): boolean {
  if ((snapshot.disabledModels ?? []).some(entry => entry === model || /argon/i.test(entry))) return true
  const entitled = snapshot.availableModels
  if (Array.isArray(entitled) && entitled.length > 0 && !entitled.some(entry => entry.id === model || /argon/i.test(entry.id))) return true
  const tier = snapshot.subscriptionTier
  return tier === 'PRO' || tier === 'FREE'
}

/**
 * Resolve the windows that govern one model on one account.
 *
 * The families do not fall back into each other: a missing Argon bucket on a
 * Pro plan is reported as `model-not-entitled` instead of borrowing the Gemini
 * pool, which is what made an untouched Pro plan read as 100% Argon capacity.
 * Ultra shares one pool between Argon and Gemini, and upstream flags that with
 * `argonSharedWithGemini`, so only that case reuses the Gemini windows.
 * @param snapshot - account snapshot.
 * @param model - requested model id.
 * @returns the focus, including the group when the account may spend the model.
 */
export function resolveModelQuota(snapshot: QuotaSnapshot, model: string): ModelQuotaFocus {
  const groups = Array.isArray(snapshot.groups) ? snapshot.groups : []
  const family = quotaFamilyFor(model)
  const pick = (kind: QuotaFamily): QuotaGroup | undefined => groups.find(group => groupKindOf(group) === kind)

  if (modelExplicitlyDenied(snapshot, model)) {
    return { model, family, entitled: false, reason: 'model-not-entitled' }
  }

  if (family === 'argon') {
    const argon = pick('argon')
    if (argon !== undefined) return { model, family, entitled: true, group: argon }
    const gemini = pick('gemini')
    const shared = snapshot.argonSharedWithGemini === true || snapshot.subscriptionTier === 'ULTRA' || snapshot.subscriptionTier === 'ENTERPRISE'
    if (gemini !== undefined && (shared || !argonUnavailable(snapshot, model))) {
      return { model, family, entitled: true, group: gemini }
    }
    return {
      model,
      family,
      entitled: false,
      reason: argonUnavailable(snapshot, model) ? 'model-not-entitled' : 'no-groups',
    }
  }
  if (family === 'claude') {
    const claude = pick('claude')
    return claude !== undefined
      ? { model, family, entitled: true, group: claude }
      : { model, family, entitled: false, reason: 'no-groups' }
  }
  const gemini = pick('gemini') ?? (snapshot.argonSharedWithGemini === true || snapshot.subscriptionTier === 'ULTRA' || snapshot.subscriptionTier === 'ENTERPRISE' ? pick('argon') : undefined)
  return gemini !== undefined
    ? { model, family, entitled: true, group: gemini }
    : { model, family, entitled: false, reason: 'no-groups' }
}

/**
 * Cached quota reader. Every account keeps its own cache entry and in-flight
 * request so one account's windows and entitlements never bleed into another.
 */
export class QuotaReader {
  private readonly cached = new Map<string, { snapshot: QuotaSnapshot; at: number }>()
  private readonly inflight = new Map<string, Promise<QuotaSnapshot>>()

  /**
   * @param binary - returns the agy executable for CLI fallback.
   * @param run - helper command runner.
   * @param ttlMs - cache lifetime.
   * @param transport - optional Cloud Code HTTP transport override for tests.
   * @param source - returns the active quota query source (`cli` or `cloudcode`).
   * @param version - shared preflight result for the current binary.
   */
  constructor(
    private readonly binary: () => string | undefined,
    private readonly run: CommandRunner,
    private readonly ttlMs: number,
    private readonly transport?: CloudCodeTransport,
    private readonly source: () => QuotaSource = () => 'cli',
    private readonly version: () => string | undefined = () => undefined,
  ) {}

  /**
   * Return the cached snapshot of one account without triggering I/O.
   * @param accountId - account key.
   * @returns cached snapshot, if any.
   */
  peekFor(accountId: string): QuotaSnapshot | undefined {
    return this.cached.get(accountId)?.snapshot
  }

  /**
   * Age in milliseconds of one account's cached snapshot, or undefined when absent.
   * @param accountId - account key.
   * @param now - current epoch ms.
   * @returns age in ms, or undefined.
   */
  ageMsFor(accountId: string, now = Date.now()): number | undefined {
    const hit = this.cached.get(accountId)
    return hit === undefined ? undefined : Math.max(0, now - hit.at)
  }

  /**
   * Read the quota and entitlement snapshot of one account.
   * @param accountId - account the snapshot belongs to.
   * @param env - environment that selects that account's credential store.
   * @param force - bypass the cache.
   * @param layout - optional account layout enabling direct Cloud Code inspection.
   * @returns the snapshot; failures resolve as `status: 'error'`.
   */
  async readFor(accountId: string, env: NodeJS.ProcessEnv, force = false, layout?: AccountLayout): Promise<QuotaSnapshot> {
    const hit = this.cached.get(accountId)
    if (!force && hit !== undefined && Date.now() - hit.at < this.ttlMs) return hit.snapshot
    const running = this.inflight.get(accountId)
    if (!force && running !== undefined) return running
    const pending = this.fetch(accountId, env, layout).finally(() => {
      if (this.inflight.get(accountId) === pending) this.inflight.delete(accountId)
    })
    this.inflight.set(accountId, pending)
    return pending
  }

  /**
   * Read the quota snapshot of the implicit account that uses this machine's login.
   * @param force - bypass the cache.
   * @returns the snapshot.
   */
  read(force = false): Promise<QuotaSnapshot> {
    return this.readFor(SYSTEM_ACCOUNT_ID, {}, force)
  }

  /** A terminal login can replace the identity behind the same account id. */
  forget(accountId: string): void {
    this.cached.delete(accountId)
  }

  /** Forget every cached snapshot, for example after the account list changed. */
  clear(): void {
    this.cached.clear()
    this.unhealthyHosts.clear()
  }

  private readonly unhealthyHosts = new Map<string, number>()

  private signedOut(accountId: string): QuotaSnapshot {
    this.cached.delete(accountId)
    return {
      status: 'error', updatedAt: new Date().toISOString(), groups: [],
      error: 'Account is not signed in to Antigravity.', notSignedIn: true,
    }
  }

  private async fetch(accountId: string, env: NodeJS.ProcessEnv, layout?: AccountLayout): Promise<QuotaSnapshot> {
    const useCloudCode = this.source() === 'cloudcode'
    if (layout !== undefined && useCloudCode) {
      try {
        const inspected = await inspectCloudCodeAccount({
          layout,
          binary: this.binary(),
          version: this.version(),
          env,
          runCommand: this.run,
          unhealthyHosts: this.unhealthyHosts,
          ...(this.transport !== undefined ? { transport: this.transport } : {}),
        })
        if (inspected !== undefined) {
          const snapshot: QuotaSnapshot = {
            status: 'ok',
            updatedAt: new Date().toISOString(),
            groups: inspected.groups,
            subscriptionTier: inspected.subscriptionTier,
            ...(inspected.subscriptionName !== undefined ? { subscriptionName: inspected.subscriptionName } : {}),
            ...(inspected.projectId !== undefined ? { projectId: inspected.projectId } : {}),
            ...(inspected.consumerTrack !== undefined ? { consumerTrack: inspected.consumerTrack } : {}),
            availableModels: inspected.models,
            ...(inspected.rawModelIds !== undefined ? { rawModelIds: inspected.rawModelIds } : {}),
            effortsByModel: inspected.effortsByModel,
            maxTokensByModel: inspected.maxTokensByModel,
            disabledModels: inspected.disabledModels,
            argonSharedWithGemini: inspected.argonSharedWithGemini,
          }
          this.cached.set(accountId, { snapshot, at: Date.now() })
          return snapshot
        }
      } catch (cloudError) {
        // The CLI's own OAuth renewal was rejected: no other read can recover it.
        if (cloudError instanceof AuthRejectedError) {
          this.cached.delete(accountId)
          return {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            error: cloudError.message,
            reloginRequired: true,
            notSignedIn: true,
          }
        }
        // Google wants the owner to verify the account: `agy /usage` would
        // only hide the demand and its link, so report it as-is.
        if (cloudError instanceof VerificationRequiredError) {
          return {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: this.cached.get(accountId)?.snapshot.groups ?? [],
            error: cloudError.message,
            verificationRequired: true,
            ...(cloudError.verificationUrl !== undefined ? { verificationUrl: cloudError.verificationUrl } : {}),
          }
        }
        // Fall through to `agy -p /usage` if available; otherwise report the Cloud Code error.
        const binary = this.binary()
        if (binary === undefined) {
          return {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: this.cached.get(accountId)?.snapshot.groups ?? [],
            error: cloudError instanceof Error ? cloudError.message : String(cloudError),
          }
        }
      }
    }

    const binary = this.binary()
    if (binary === undefined) return { status: 'error', updatedAt: new Date().toISOString(), groups: [], error: 'agy binary not resolved yet' }
    try {
      const version = this.version() ?? await readVersion(binary, this.run)
      const argv = usageCommand(binary, version)
      // Only legacy print mode can open a browser. Modern agy is authoritative
      // even when its login is private to WinCred or a desktop secret service.
      if (layout && argv[1] === '-p') {
        const stored = await readStoredCredentialRaw({ ...layout, env }, this.run)
        if (!stored) {
          if (process.platform !== 'win32' || !layout.system || env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === '1') {
            return this.signedOut(accountId)
          }
          // Pre-1.5.22: check only this target's metadata, never export the secret.
          const probe = await this.run(['cmdkey.exe', '/list:gemini:antigravity'], 5_000, env)
          if (probe.code !== 0) throw new Error('Could not check Windows Antigravity sign-in. Update agy and retry.')
          if (!/(?:^|[=\s])gemini:antigravity\s*$/im.test(probe.stdout)) return this.signedOut(accountId)
        }
      }
      if (layout && !layout.system && (process.platform !== 'darwin' || env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === '1' || hasFileSession(layout.homeDir, env))) {
        if (!syncOAuthToken(layout.geminiDir, layout.homeDir, true, env)) return this.signedOut(accountId)
      }
      const result = await this.run(argv, 45_000, env)
      if (argv[1] === 'usage') {
        const text = `${result.stdout}\n${result.stderr}`
        let failed = (result.code !== null && result.code !== 0) || result.stderr.trim().length > 0
        if (!failed && result.stdout.trim()) {
          try { failed = extractUsageError(JSON.parse(result.stdout)) !== undefined } catch { /* non-JSON success output */ }
        }
        if (failed && /\b(?:unauthorized_client|invalid_grant|invalid_client)\b/i.test(text)) {
          let errorText = result.stderr.trim() || result.stdout.trim()
          if (result.stdout.trim()) {
            try {
              const parsedError = extractUsageError(JSON.parse(result.stdout))
              if (parsedError !== undefined) errorText = parsedError
            } catch { /* keep raw output */ }
          }
          this.cached.delete(accountId)
          return {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            error: errorText || 'Antigravity OAuth credential was rejected.',
            notSignedIn: true,
            reloginRequired: true,
          }
        }
      }
      if (argv[1] === 'usage' && usageRequiresLogin(result.stdout, result.stderr)) {
        return this.signedOut(accountId)
      }
      if (result.code !== null && result.code !== 0 && result.stdout.trim().length === 0) {
        throw new Error(result.stderr.trim() || `agy /usage exited with code ${String(result.code)}`)
      }
      const previous = this.cached.get(accountId)?.snapshot
      const snapshot: QuotaSnapshot = {
        status: 'ok',
        updatedAt: new Date().toISOString(),
        groups: (() => {
          try {
            return parseUsage(result.stdout)
          } catch (parseError) {
            if (result.code !== null && result.code !== 0 && result.stderr.trim().length > 0) {
              throw new Error(`${parseError instanceof Error ? parseError.message : String(parseError)} (${result.stderr.trim()})`)
            }
            throw parseError
          }
        })(),
        ...(useCloudCode && previous?.subscriptionTier !== undefined ? { subscriptionTier: previous.subscriptionTier } : {}),
        ...(useCloudCode && previous?.subscriptionName !== undefined ? { subscriptionName: previous.subscriptionName } : {}),
        ...(useCloudCode && previous?.availableModels !== undefined ? { availableModels: previous.availableModels } : {}),
        ...(useCloudCode && previous?.disabledModels !== undefined ? { disabledModels: previous.disabledModels } : {}),
      }
      this.cached.set(accountId, { snapshot, at: Date.now() })
      return snapshot
    } catch (error) {
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: this.cached.get(accountId)?.snapshot.groups ?? [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
}

/** Never infer sign-out from an exit code, a transient network error or a warning on success. */
function usageRequiresLogin(stdout: string, stderr: string): boolean {
  let error: string | undefined
  if (stdout.trim()) {
    try { error = extractUsageError(JSON.parse(stdout)) } catch { return false }
    if (!error) return false
  }
  return /^(?:error:\s*)?(?:please sign in to view account usage|(?:you are |account is )?not (?:signed|logged) in|authentication required)\b/im.test((error ?? stderr).trim())
}

function extractUsageError(parsed: {
  status?: unknown
  response?: unknown
  error?: unknown
  command?: { name?: unknown; data?: { groups?: unknown; error?: unknown } }
}): string | undefined {
  const candidates = [
    parsed.command?.data?.error,
    parsed.error,
    parsed.status === 'ERROR' ? parsed.response : undefined,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
    if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const message = (candidate as { message?: unknown }).message
      if (typeof message === 'string' && message.trim().length > 0) return message.trim()
    }
  }
  return undefined
}
