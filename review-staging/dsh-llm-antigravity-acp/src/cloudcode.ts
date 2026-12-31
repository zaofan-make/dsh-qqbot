/**
 * Direct Cloud Code PA account inspector (`loadCodeAssist`,
 * `retrieveUserQuotaSummary`, `fetchAvailableModels`) modeled on official
 * Antigravity Hub traffic and `lbjlaq/Antigravity-Manager`.
 *
 * Querying the upstream endpoints with each account's own OAuth credential
 * yields three facts that `agy -p /usage` omits:
 * 1. Authoritative subscription tier (`ULTRA` / `PRO` / `FREE` / `ENTERPRISE`)
 *    from `v1internal:loadCodeAssist` (`paidTier` -> `currentTier`).
 * 2. Per-account entitled model inventory (`agentModelSorts` + `models` from
 *    `v1internal:fetchAvailableModels`), which differs between Ultra (`5.5` +
 *    Argon), standard Pro (dedicated Argon weekly bucket), and promotional /
 *    Jio / Student Pro (`4.6` Claude, `gemini-4-argon-disabled`).
 * 3. Live grouped quota windows from `daily-cloudcode-pa.googleapis.com`
 *    (primary; `cloudcode-pa.googleapis.com` is kept only as a fallback because
 *    it can report stale `1.0` Gemini fractions), preserving any dedicated Pro
 *    Argon weekly bucket (`gemini-argon-wtu-weekly`) separately from Gemini 3.8.
 * @module dsh-llm-antigravity-acp/cloudcode
 */

import { createHash, randomBytes } from 'node:crypto'
import { accountEnv, proxyUrlFromEnv, type AccountLayout } from './accounts.ts'
import type { CatalogModel } from './catalog.ts'
import { EFFORTS, type Effort } from './config.ts'
import { decodeStoredCredential, readStoredCredential } from './credential.ts'
import { usageCommand, type CommandRunner, type LoginChannel } from './preflight.ts'
import type { QuotaBucket, QuotaGroup } from './quota.ts'

/** Normalized subscription tier of an Antigravity account. */
export type SubscriptionTier = 'ULTRA' | 'PRO' | 'FREE' | 'ENTERPRISE'

/** Fallback order: Daily first (authoritative live usage), Sandbox second. Production `cloudcode-pa` rejects consumer OAuth tokens with HTTP 429 and is excluded. */
export const CLOUD_CODE_HOSTS = [
  'https://daily-cloudcode-pa.googleapis.com',
  'https://daily-cloudcode-pa.sandbox.googleapis.com',
] as const

/** Official Hub egress User-Agent matching installed Antigravity 2.42.0 (`cl=1047352452`). */
export const OFFICIAL_HUB_USER_AGENT = 'antigravity/hub/2.42.0 (aidev_client; os_type=darwin; arch=arm64; cl=1047352452)'

const TOKEN_REFRESH_SKEW_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 15_000
const WARMUP_PING_TIMEOUT_MS = 30_000
const ENDPOINT_UNHEALTHY_TTL_MS = 60_000

/** Stored OAuth credential decoded from keychain or token file. */
export interface StoredOAuthCredential {
  accessToken: string
  refreshToken?: string
  expiryMs?: number
  email?: string
  /** Unified (2.40+) login blob rather than the legacy channel. */
  unified?: boolean
  /** Upstream auth method recorded by the CLI (`oauth-personal`, `gcp`, `enterprise`, ...). */
  authMethod?: string
  /** CLI writer id recorded alongside the token. */
  writerId?: string
  /** Upstream user tier recorded alongside the token. */
  userTier?: string
  /** Whether this credential is a GCP / enterprise TOS login. */
  isGcpTos?: boolean
}

/** HTTP response shape for injectable Cloud Code transport. */
export interface CloudCodeHttpResponse {
  status: number
  body: unknown
}

/** Injectable HTTP POST transport (supports per-account proxy environment). */
export type CloudCodeTransport = (
  url: string,
  headers: Record<string, string>,
  body: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<CloudCodeHttpResponse>

/** Full per-account inspection result from Cloud Code endpoints. */
export interface CloudCodeInspection {
  email?: string
  projectId?: string
  consumerTrack?: boolean
  subscriptionTier: SubscriptionTier
  subscriptionName?: string
  groups: QuotaGroup[]
  models: CatalogModel[]
  /** Active non-disabled raw upstream model ids returned by `fetchAvailableModels`. */
  rawModelIds?: string[]
  effortsByModel: Record<string, Effort[]>
  maxTokensByModel: Record<string, number>
  disabledModels: string[]
  argonSharedWithGemini: boolean
}

/**
 * Raised when the CLI's own credential renewal was rejected by OAuth
 * (`unauthorized_client`, `invalid_grant`, `invalid_client`): the stored login
 * is no longer usable and the account owner has to sign in again.
 */
export class AuthRejectedError extends Error {
  readonly code = 'AUTH_REJECTED'
  /** @param message - upstream rejection text. */
  constructor(message: string) {
    super(message)
    this.name = 'AuthRejectedError'
  }
}

function orderedHosts(unhealthyUntil: Map<string, number>, now = Date.now()): string[] {
  const healthy: string[] = []
  const degraded: string[] = []
  for (const host of CLOUD_CODE_HOSTS) {
    const until = unhealthyUntil.get(host)
    if (until !== undefined && until > now) degraded.push(host)
    else {
      if (until !== undefined) unhealthyUntil.delete(host)
      healthy.push(host)
    }
  }
  return [...healthy, ...degraded]
}

function markHostFailure(unhealthyUntil: Map<string, number>, host: string, now = Date.now()): void {
  unhealthyUntil.set(host, now + ENDPOINT_UNHEALTHY_TTL_MS)
}

function markHostSuccess(unhealthyUntil: Map<string, number>, host: string): void {
  unhealthyUntil.delete(host)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Decode a stored keychain or oauth-token payload into its OAuth fields.
 * @param raw - raw string from `security find-generic-password` or token file.
 * @returns decoded credential, or undefined when malformed or missing tokens.
 */
export function parseStoredOAuthCredential(
  raw: string,
  meta?: { channel?: LoginChannel },
): StoredOAuthCredential | undefined {
  const jsonText = decodeStoredCredential(raw)
  if (jsonText === undefined) return undefined
  try {
    const outer = asRecord(JSON.parse(jsonText))
    if (outer === undefined) return undefined
    const inner = asRecord(outer.token) ?? outer
    const accessToken = typeof inner.access_token === 'string' ? inner.access_token.trim() : ''
    const refreshToken = typeof inner.refresh_token === 'string' && inner.refresh_token.trim().length > 0
      ? inner.refresh_token.trim()
      : undefined
    if (accessToken.length === 0 && refreshToken === undefined) return undefined
    let expiryMs: number | undefined
    if (typeof inner.expiry === 'string') {
      const parsed = Date.parse(inner.expiry)
      if (Number.isFinite(parsed)) expiryMs = parsed
    } else if (typeof inner.expires_at === 'number' && Number.isFinite(inner.expires_at)) {
      expiryMs = inner.expires_at > 1e12 ? inner.expires_at : inner.expires_at * 1000
    }
    let email = typeof outer.id_token_email === 'string' && outer.id_token_email.trim().length > 0
      ? outer.id_token_email.trim()
      : (typeof outer.email === 'string' && outer.email.trim().length > 0 ? outer.email.trim() : undefined)
    if (email === undefined && typeof outer.id_token === 'string') {
      const segment = outer.id_token.split('.')[1]
      if (segment !== undefined && segment.length > 0) {
        try {
          const claims = asRecord(JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')))
          if (typeof claims?.email === 'string' && claims.email.trim().length > 0) email = claims.email.trim()
        } catch {
          // A malformed id_token claim leaves the email absent.
        }
      }
    }
    const unified = outer.unified === true || meta?.channel === 'unified'
    const authMethod = typeof outer.auth_method === 'string' && outer.auth_method.trim().length > 0
      ? outer.auth_method.trim()
      : undefined
    const writerId = typeof outer.writer_id === 'string' && outer.writer_id.trim().length > 0
      ? outer.writer_id.trim()
      : undefined
    const userTier = typeof outer.user_tier === 'string' && outer.user_tier.trim().length > 0
      ? outer.user_tier.trim()
      : undefined
    const isGcpTos = outer.is_gcp_tos === true || authMethod === 'gcp' || authMethod === 'enterprise'
    return {
      accessToken,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      ...(expiryMs !== undefined ? { expiryMs } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(unified ? { unified: true } : {}),
      ...(authMethod !== undefined ? { authMethod } : {}),
      ...(writerId !== undefined ? { writerId } : {}),
      ...(userTier !== undefined ? { userTier } : {}),
      ...(isGcpTos ? { isGcpTos: true } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Read one account's stored OAuth credential from its isolated keychain or file.
 * @param layout - account layout.
 * @param run - command runner.
 * @param platform - host platform.
 * @returns the stored credential, or undefined when not signed in.
 */
export async function readAccountOAuthCredential(
  layout: AccountLayout,
  run: CommandRunner,
  platform: NodeJS.Platform = process.platform,
): Promise<StoredOAuthCredential | undefined> {
  const read = await readStoredCredential(
    { ...layout, env: accountEnv(layout, platform) },
    run,
    platform,
    (blob) => parseStoredOAuthCredential(blob) !== undefined,
  )
  return read === undefined ? undefined : parseStoredOAuthCredential(read.raw, { channel: read.channel })
}

/**
 * Default HTTP POST transport. Uses direct `fetch` when the account declares no
 * custom proxy, and `curl` with `env` when the account configures its own HTTP /
 * HTTPS / SOCKS5 proxy so per-account egress isolation is strictly preserved.
 * @param run - command runner for proxied curl calls.
 * @returns transport function.
 */
export function createCloudCodeTransport(run: CommandRunner): CloudCodeTransport {
  return async (url, headers, body, env, timeoutMs = REQUEST_TIMEOUT_MS) => {
    const effectiveTimeoutMs = Math.max(5_000, timeoutMs)
    const proxy = env !== undefined ? proxyUrlFromEnv(env as Record<string, string>) : ''
    if (proxy.length > 0) {
      const maxTimeSec = String(Math.ceil(effectiveTimeoutMs / 1_000))
      const argv = ['curl', '-sS', '--max-time', maxTimeSec, '-X', 'POST', url, '-w', '\n__HTTP_STATUS__:%{http_code}']
      for (const [key, value] of Object.entries(headers)) {
        argv.push('-H', `${key}: ${value}`)
      }
      argv.push('--data-raw', body)
      const res = await run(argv, effectiveTimeoutMs + 2_000, env)
      if (res.code !== 0) throw new Error(res.stderr.trim() || `curl exit ${String(res.code)}`)
      const marker = '\n__HTTP_STATUS__:'
      const idx = res.stdout.lastIndexOf(marker)
      if (idx < 0) throw new Error('missing HTTP status from curl')
      const rawBody = res.stdout.slice(0, idx)
      const status = Number(res.stdout.slice(idx + marker.length).trim())
      let parsed: unknown = rawBody
      try { parsed = JSON.parse(rawBody) } catch { /* non-JSON error text */ }
      return { status, body: parsed }
    }
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    })
    const text = await response.text()
    let parsed: unknown = text
    try { parsed = JSON.parse(text) } catch { /* non-JSON error text */ }
    return { status: response.status, body: parsed }
  }
}

// Renewal belongs to the signed-in CLI. Never bundle an OAuth client secret,
// submit a refresh token ourselves, or pass either one on a command line.
function renewOnce(options: {
  layout: AccountLayout
  binary?: string | undefined
  version?: string | undefined
  runCommand: CommandRunner
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}, previous: StoredOAuthCredential) {
  let attempted = false
  return async (): Promise<string | undefined> => {
    if (attempted || !options.binary || !previous.refreshToken || !options.env) return undefined
    attempted = true
    try {
      const result = await options.runCommand(usageCommand(options.binary, options.version), 45_000, options.env)
      if (result.code !== 0) {
        const text = `${result.stdout}\n${result.stderr}`.trim()
        if (/\b(?:unauthorized_client|invalid_grant|invalid_client)\b/i.test(text)) {
          throw new AuthRejectedError(text || 'Antigravity OAuth refresh was rejected.')
        }
        return undefined
      }
      const fresh = await readAccountOAuthCredential(options.layout, options.runCommand, options.platform)
      if (!fresh?.accessToken || fresh.accessToken === previous.accessToken) return undefined
      if (previous.email && fresh.email !== previous.email) return undefined
      return fresh.accessToken
    } catch (error) {
      if (error instanceof AuthRejectedError) throw error
      return undefined
    }
  }
}

const ENTERPRISE_TIER_WORD = /(?:^|[-_\s])(?:enterprise|business|workspace|teams?|paygo|standard|vertex)(?:[-_\s]|$)/
const ENTERPRISE_TIER_PREFIX = /^(?:ws|gcp|ge)[-_]/
const ENTERPRISE_TIER_PHRASE = /pay[-_\s]+as[-_\s]+you[-_\s]+go|expanded[-_\s]+access/

/**
 * Resolve a recognized `loadCodeAssist` tier id or display name into a
 * canonical tier, returning `undefined` when the string does not match any
 * known plan.
 *
 * Enterprise, Google Workspace, Gemini Teams, and Pay-As-You-Go identifiers
 * are matched before consumer `pro` / `premium` / `ultra` / `starter` keywords
 * so plans like `ws-gemini-teams-premium-tier`, `ws-ai-ultra-business-tier`,
 * `ge-workspace-business-starter-tier`, and `gcp-ge-edu-pro-tier` are never
 * misclassified as personal consumer subscriptions.
 * @param raw - raw tier id or display name.
 * @returns canonical tier, or `undefined` when unrecognized.
 */
export function resolveKnownSubscriptionTier(raw: string | undefined): SubscriptionTier | undefined {
  const lower = (raw ?? '').trim().toLowerCase()
  if (lower.length === 0) return undefined
  if (
    ENTERPRISE_TIER_PREFIX.test(lower)
    || ENTERPRISE_TIER_WORD.test(lower)
    || ENTERPRISE_TIER_PHRASE.test(lower)
    || lower.includes('enterprise')
    || lower.includes('workspace')
    || lower.includes('business')
    || lower.includes('paygo')
    || lower.includes('vertex')
  ) {
    return 'ENTERPRISE'
  }
  if (lower.includes('ultra') || lower.includes('helium')) return 'ULTRA'
  if (
    lower.includes('free')
    || lower.includes('starter')
    || lower.includes('unlicensed')
    || /(?:^|[-_\s])plus(?:[-_\s]|$)/.test(lower)
  ) {
    return 'FREE'
  }
  if (lower.includes('pro') || lower.includes('premium') || lower.includes('advanced')) return 'PRO'
  return undefined
}

/**
 * Normalize a raw `loadCodeAssist` tier id or name into a canonical tier.
 * Mirrors `Antigravity-Manager`'s `normalize_subscription_tier` and never infers
 * tier from model lists.
 * @param raw - raw tier id or display name.
 * @returns canonical tier, or `'FREE'` when unrecognized.
 */
export function normalizeSubscriptionTier(raw: string | undefined): SubscriptionTier {
  return resolveKnownSubscriptionTier(raw) ?? 'FREE'
}

function meaningfulTierName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'antigravity') return undefined
  return trimmed
}

function defaultSubscriptionName(rawTier: string | undefined, tier: SubscriptionTier): string {
  const lower = (rawTier ?? '').trim().toLowerCase()
  if (/(?:^|[-_\s])teams?(?:[-_\s]|$)/.test(lower)) {
    if (lower.includes('premium')) return 'Gemini Teams Premium'
    if (lower.includes('standard')) return 'Gemini Teams Standard'
    return 'Gemini Teams'
  }
  if (lower.includes('ultra') && (lower.includes('business') || lower.includes('workspace') || lower.startsWith('ws-') || lower.startsWith('ws_'))) {
    return 'Google AI Ultra for Business'
  }
  if (lower.includes('paygo') || /pay[-_\s]+as[-_\s]+you[-_\s]+go/.test(lower)) {
    if (lower.includes('workspace') || lower.includes('agy-business') || lower.includes('agy_business')) {
      return 'Workspace Pay-As-You-Go'
    }
    return 'Gemini Enterprise Pay-as-you-go'
  }
  if (/expanded[-_\s]+access/.test(lower)) return 'Google AI Expanded Access'
  if (lower.includes('workspace')) {
    if (lower.includes('enterprise')) {
      if (lower.includes('plus')) return 'Google Workspace Enterprise Plus'
      if (lower.includes('standard')) return 'Google Workspace Enterprise Standard'
      if (lower.includes('starter')) return 'Google Workspace Enterprise Starter'
      return 'Google Workspace Enterprise'
    }
    if (lower.includes('business')) {
      if (lower.includes('plus')) return 'Google Workspace Business Plus'
      if (lower.includes('standard')) return 'Google Workspace Business Standard'
      if (lower.includes('starter')) return 'Google Workspace Business Starter'
      return 'Google Workspace Business'
    }
    return 'Google Workspace'
  }
  if (/^gcp[-_]ge[-_]/.test(lower)) {
    if (lower.includes('ultra')) return 'Gemini Enterprise Ultra'
    if (lower.includes('plus')) return 'Gemini Enterprise Plus'
    if (lower.includes('edu')) return 'Gemini Enterprise for Education'
    if (lower.includes('frontline')) return 'Gemini Enterprise Frontline'
    if (lower.includes('standard')) return 'Gemini Enterprise Standard'
    return 'Gemini Enterprise'
  }
  if (/^ge[-_]business/.test(lower)) {
    if (lower.includes('premium')) return 'Gemini Enterprise Business Premium'
    if (lower.includes('trial')) return 'Gemini Enterprise Business Trial'
    return 'Gemini Enterprise Business'
  }
  if (/^ge[-_]essentials/.test(lower)) return 'Gemini Enterprise Essentials'
  if (/^g1[-_]plus/.test(lower)) return 'Google AI Plus'
  if (tier === 'ULTRA') return 'Google AI Ultra'
  if (tier === 'PRO') return 'Google AI Pro'
  if (tier === 'ENTERPRISE') return 'Enterprise'
  return 'Free / Starter'
}

/**
 * Extract project id and authoritative subscription tier from `loadCodeAssist`.
 * Priority: `paidTier` -> `currentTier` -> `allowedTiers` default/`free-tier` -> `FREE`.
 * @param body - parsed JSON response from `v1internal:loadCodeAssist`.
 * @returns project id, normalized tier, and human-readable plan name.
 */
export function parseLoadCodeAssist(body: unknown): {
  projectId?: string
  subscriptionTier: SubscriptionTier
  subscriptionName?: string
  isWorkspaceUser?: boolean
} {
  const data = asRecord(body)
  if (data === undefined) return { subscriptionTier: 'FREE' }
  const projectId = typeof data.cloudaicompanionProject === 'string' && data.cloudaicompanionProject.trim().length > 0
    ? data.cloudaicompanionProject.trim()
    : undefined
  const paidTier = asRecord(data.paidTier)
  const currentTier = asRecord(data.currentTier)
  const allowedTiers = Array.isArray(data.allowedTiers) ? data.allowedTiers.map(asRecord).filter((t): t is Record<string, unknown> => t !== undefined) : []

  const tierIdOf = (tier: Record<string, unknown> | undefined): string | undefined => {
    if (tier === undefined) return undefined
    if (typeof tier.id === 'string' && tier.id.trim().length > 0) return tier.id.trim()
    return undefined
  }
  const paidId = tierIdOf(paidTier)
  const paidName = meaningfulTierName(paidTier?.name)
  const currentId = tierIdOf(currentTier)
  const currentName = meaningfulTierName(currentTier?.name)
  const defaultAllowed = allowedTiers.find(t => t.id === 'free-tier' || t.isDefault === true)
  const allowedId = tierIdOf(defaultAllowed)

  const subscriptionTier = resolveKnownSubscriptionTier(paidId)
    ?? resolveKnownSubscriptionTier(paidName)
    ?? resolveKnownSubscriptionTier(currentId)
    ?? resolveKnownSubscriptionTier(currentName)
    ?? normalizeSubscriptionTier(allowedId)

  const rawPrimary = paidTier !== undefined
    ? (paidId ?? paidName)
    : (currentId ?? currentName ?? allowedId)
  const subscriptionName = paidTier !== undefined
    ? (paidName ?? defaultSubscriptionName(rawPrimary, subscriptionTier))
    : (currentName ?? defaultSubscriptionName(rawPrimary, subscriptionTier))

  return {
    ...(projectId !== undefined ? { projectId } : {}),
    subscriptionTier,
    subscriptionName,
    ...(data.isWorkspaceUser === true ? { isWorkspaceUser: true } : {}),
  }
}

interface RawSummaryGroup {
  displayName: string
  description: string
  buckets: QuotaBucket[]
}

interface RawModelEntry {
  id: string
  displayName?: string
  disabled: boolean
  maxTokens?: number
  remainingFraction?: number
  resetTime?: string
}

function parseQuotaSummaryGroups(body: unknown): RawSummaryGroup[] {
  const data = asRecord(body)
  const rawGroups = Array.isArray(data?.groups) ? data.groups : []
  return rawGroups.map((entry) => {
    const group = asRecord(entry) ?? {}
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : []
    const buckets: QuotaBucket[] = []
    for (const rawBucket of rawBuckets) {
      const b = asRecord(rawBucket)
      if (b === undefined) continue
      const fraction = typeof b.remainingFraction === 'number'
        ? b.remainingFraction
        : (typeof b.remaining_fraction === 'number' ? b.remaining_fraction : undefined)
      if (fraction === undefined && b.disabled !== true) continue
      buckets.push({
        id: String(b.bucketId ?? b.id ?? ''),
        name: String(b.displayName ?? b.name ?? ''),
        window: String(b.window ?? ''),
        remainingFraction: fraction ?? 0,
        resetTime: String(b.resetTime ?? b.reset_time ?? ''),
        ...(b.disabled === true ? { disabled: true } : {}),
      })
    }
    return {
      displayName: String(group.displayName ?? group.name ?? ''),
      description: String(group.description ?? ''),
      buckets,
    }
  })
}

function isGroupArgon(group: { displayName: string; buckets: readonly QuotaBucket[] }): boolean {
  if (/argon/i.test(group.displayName)) return true
  return group.buckets.some(b => /argon/i.test(`${b.id} ${b.name}`))
}

function isGroupThirdParty(group: { displayName: string; buckets: readonly QuotaBucket[] }): boolean {
  if (/claude|gpt|oss|3p|third[-_\s]*party/i.test(group.displayName)) return true
  return group.buckets.some(b => /3p|claude|gpt/i.test(b.id))
}

/**
 * Determine whether one account is genuinely entitled to Gemini 4 Argon.
 * Mirrors `Antigravity-Manager`'s `checkArgonEligibility`:
 * 1. `ULTRA` / `ENTERPRISE` enjoy Argon via the privileged shared pool unless
 *    upstream explicitly marks Argon disabled.
 * 2. `PRO` requires a dedicated Argon quota group/bucket in
 *    `retrieveUserQuotaSummary` (such as `gemini-argon-wtu-weekly`), or when
 *    summary groups are absent, an active non-disabled Argon model entry.
 * 3. `FREE` or `PRO` without an Argon bucket (e.g. Jio/Student Pro returning
 *    `gemini-4-argon-disabled`) is not eligible.
 * @param summaryGroups - parsed summary groups.
 * @param rawModels - parsed `fetchAvailableModels` entries.
 * @param tier - normalized subscription tier.
 * @returns true when Argon is usable on this account.
 */
export function checkArgonEligibility(
  summaryGroups: readonly RawSummaryGroup[],
  rawModels: readonly RawModelEntry[],
  tier: SubscriptionTier,
): boolean {
  const hasExplicitDisabled = rawModels.some(m => /argon/i.test(m.id) && m.disabled)
  if (tier === 'ULTRA' || tier === 'ENTERPRISE') {
    return !hasExplicitDisabled
  }
  if (summaryGroups.some(isGroupArgon)) {
    return !hasExplicitDisabled
  }
  if (summaryGroups.length === 0) {
    return rawModels.some(m => /argon/i.test(m.id) && !m.disabled)
  }
  return false
}

function isCompliantAgentModel(id: string): boolean {
  const lower = id.trim().toLowerCase()
  if (
    lower.length === 0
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
    || lower === 'gemini-3-flash'
    || lower.startsWith('gemini-2.')
    || lower.startsWith('gemini-2-')
    || lower.startsWith('gemini-1.')
  ) {
    return false
  }
  return true
}

const EFFORT_VARIANT_SUFFIX = /^(.+)-(low|medium|high|xhigh|max)$/

function stripEffortLabel(displayName: string): string {
  return displayName.replace(/\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i, '').trim()
}

const DEFAULT_FAMILY_DISPLAY_NAMES: Record<string, string> = {
  'gemini-helium': 'Gemini Helium',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-opus-4-6-thinking': 'Claude Opus 4.6 (Thinking)',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6 (Thinking)',
  'gpt-oss-120b-medium': 'GPT-OSS 120B (Medium)',
}

/**
 * Derive an account's exact ACP-selectable models, per-model efforts, context
 * windows, and disabled model ids from `fetchAvailableModels` + `quotaSummary`.
 * @param body - parsed JSON from `v1internal:fetchAvailableModels`.
 * @param summaryGroups - parsed groups from `v1internal:retrieveUserQuotaSummary`.
 * @param tier - authoritative subscription tier.
 * @returns derived per-account model inventory.
 */
export function deriveAccountModels(
  body: unknown,
  summaryGroups: readonly RawSummaryGroup[],
  tier: SubscriptionTier,
): {
  models: CatalogModel[]
  effortsByModel: Record<string, Effort[]>
  maxTokensByModel: Record<string, number>
  disabledModels: string[]
  rawModels: RawModelEntry[]
  argonEligible: boolean
} {
  const data = asRecord(body)
  const modelsMap = asRecord(data?.models) ?? {}
  const rawModels: RawModelEntry[] = []
  const byId = new Map<string, RawModelEntry>()
  const disabledSet = new Set<string>()

  for (const [rawId, rawInfo] of Object.entries(modelsMap)) {
    const id = rawId.trim()
    const info = asRecord(rawInfo) ?? {}
    const lower = id.toLowerCase()
    const disabled = info.disabled === true || lower.includes('-disabled') || lower.endsWith('_disabled')
    const quotaInfo = asRecord(info.quotaInfo)
    const entry: RawModelEntry = {
      id,
      ...(typeof info.displayName === 'string' && info.displayName.trim().length > 0 ? { displayName: info.displayName.trim() } : {}),
      disabled,
      ...(typeof info.maxTokens === 'number' && info.maxTokens > 0 ? { maxTokens: info.maxTokens } : {}),
      ...(typeof quotaInfo?.remainingFraction === 'number' ? { remainingFraction: quotaInfo.remainingFraction } : {}),
      ...(typeof quotaInfo?.resetTime === 'string' && quotaInfo.resetTime.length > 0 ? { resetTime: quotaInfo.resetTime } : {}),
    }
    rawModels.push(entry)
    byId.set(id, entry)
    if (disabled) {
      const baseDisabled = id.replace(/(?:[-_]paygo)?(?:[-_]disabled)$/i, '')
      if (baseDisabled.length > 0) disabledSet.add(baseDisabled)
    }
  }

  const argonEligible = checkArgonEligibility(summaryGroups, rawModels, tier)
  if (!argonEligible && rawModels.some(m => /argon/i.test(m.id))) {
    disabledSet.add('gemini-4-argon')
  }

  // Ordered candidate ids from `agentModelSorts` (`Recommended`), matching
  // official Antigravity IDE and `agy acp` ordering.
  const orderedRawIds: string[] = []
  const sorts = Array.isArray(data?.agentModelSorts) ? data.agentModelSorts : []
  for (const sort of sorts) {
    const groups = Array.isArray(asRecord(sort)?.groups) ? (asRecord(sort)!.groups as unknown[]) : []
    for (const group of groups) {
      const ids = Array.isArray(asRecord(group)?.modelIds) ? (asRecord(group)!.modelIds as unknown[]) : []
      for (const candidate of ids) {
        if (typeof candidate === 'string' && candidate.trim().length > 0 && !orderedRawIds.includes(candidate.trim())) {
          orderedRawIds.push(candidate.trim())
        }
      }
    }
  }
  if (orderedRawIds.length === 0) {
    for (const entry of rawModels) {
      if (!entry.disabled && isCompliantAgentModel(entry.id)) orderedRawIds.push(entry.id)
    }
  }

  // Keep only active, compliant, and Argon-eligible raw ids.
  const activeRawIds = orderedRawIds.filter((id) => {
    if (!isCompliantAgentModel(id)) return false
    const info = byId.get(id)
    if (info?.disabled === true) return false
    if (/argon/i.test(id) && !argonEligible) return false
    return true
  })

  // Count how many distinct effort variants share a stem: families with >=2
  // variants (`gemini-4-argon-{low,medium,high}`, `claude-opus-5-5-{low,medium,high}`)
  // collapse into their base family id, while standalone fixed variants like
  // `gpt-oss-120b-medium` stay intact.
  const stemEfforts = new Map<string, Effort[]>()
  for (const id of activeRawIds) {
    const match = EFFORT_VARIANT_SUFFIX.exec(id)
    if (match === null) continue
    const stem = match[1] as string
    const effort = match[2] as Effort
    const list = stemEfforts.get(stem) ?? []
    if (!list.includes(effort)) list.push(effort)
    stemEfforts.set(stem, list)
  }

  const models: CatalogModel[] = []
  const effortsByModel: Record<string, Effort[]> = {}
  const maxTokensByModel: Record<string, number> = {}
  const seenFamilies = new Set<string>()

  for (const rawId of activeRawIds) {
    const match = EFFORT_VARIANT_SUFFIX.exec(rawId)
    const stem = match?.[1]
    const variants = stem !== undefined ? stemEfforts.get(stem) : undefined
    const collapsible = stem !== undefined && variants !== undefined && (variants.length >= 2 || byId.has(stem))
    const familyId = collapsible ? stem : rawId
    const info = byId.get(rawId) ?? byId.get(familyId)
    if (info?.maxTokens !== undefined) {
      maxTokensByModel[familyId] = Math.max(maxTokensByModel[familyId] ?? 0, info.maxTokens)
    }
    if (seenFamilies.has(familyId)) continue
    seenFamilies.add(familyId)

    if (collapsible && variants !== undefined) {
      effortsByModel[familyId] = EFFORTS.filter(e => variants.includes(e))
      const baseName = info?.displayName !== undefined ? stripEffortLabel(info.displayName) : undefined
      models.push({
        id: familyId,
        name: DEFAULT_FAMILY_DISPLAY_NAMES[familyId] ?? (baseName && baseName.length > 0 ? baseName : familyId),
      })
    } else {
      effortsByModel[familyId] = []
      models.push({
        id: familyId,
        name: info?.displayName ?? DEFAULT_FAMILY_DISPLAY_NAMES[familyId] ?? familyId,
      })
    }
  }

  // If upstream granted Argon via a dedicated Pro group or Ultra tier without
  // listing split Argon entries in `models`, inject `gemini-4-argon` (matching
  // Antigravity-Manager lines 715-791) unless the account already lists newer Gemini flagship models.
  const hasNewerGemini = models.some(m => /hydrogen|neon|helium/i.test(m.id))
  if (argonEligible && !models.some(m => /argon/i.test(m.id)) && rawModels.length > 0 && (summaryGroups.some(isGroupArgon) || !hasNewerGemini)) {
    models.unshift({ id: 'gemini-4-argon', name: 'Gemini 4 Argon' })
    effortsByModel['gemini-4-argon'] = ['low', 'medium', 'high']
    maxTokensByModel['gemini-4-argon'] = 1_048_576
  }

  return {
    models,
    effortsByModel,
    maxTokensByModel,
    disabledModels: [...disabledSet],
    rawModels,
    argonEligible,
  }
}

function summarizeClaudeGptLabel(models: readonly CatalogModel[]): string {
  const versions = new Set<string>()
  let hasClaude = false
  let hasGpt = false
  for (const model of models) {
    const lower = model.id.toLowerCase()
    if (lower.startsWith('claude')) {
      hasClaude = true
      const m = /claude-[a-z]+-(\d+)[.-](\d+)/i.exec(lower) ?? /claude-(\d+)[.-](\d+)/i.exec(lower)
      if (m !== null) versions.add(`${m[1]}.${m[2]}`)
    } else if (lower.startsWith('gpt')) {
      hasGpt = true
    }
  }
  const sorted = [...versions].sort((a, b) => Number.parseFloat(b) - Number.parseFloat(a))
  const claudePart = sorted.length > 0 ? `Claude ${sorted.join('/')}` : (hasClaude ? 'Claude' : '')
  if (claudePart && hasGpt) return `${claudePart} / GPT`
  if (claudePart) return claudePart
  return hasGpt ? 'GPT-OSS' : 'Claude / GPT'
}

function summarizeGeminiLabel(models: readonly CatalogModel[], includeArgon: boolean): string {
  const hasHelium = models.some(m => m.id.toLowerCase().startsWith('gemini-helium'))
  const hasHydrogen = models.some(m => m.id.toLowerCase().startsWith('gemini-4-hydrogen'))
  const hasNeon = models.some(m => m.id.toLowerCase().startsWith('gemini-4-neon'))
  const hasCarbon = models.some(m => m.id.toLowerCase().startsWith('gemini-4-carbon'))
  const hasArgon = models.some(m => m.id.toLowerCase().startsWith('gemini-4-argon'))
  const hasFlash38 = models.some(m => m.id.toLowerCase().startsWith('gemini-3.8'))
  const g4: string[] = []
  if (hasHydrogen) g4.push('Hydrogen')
  if (hasNeon) g4.push('Neon')
  if (hasCarbon) g4.push('Carbon')
  if (includeArgon && (hasArgon || (!hasHydrogen && !hasNeon && !hasHelium))) g4.push('Argon')
  if (hasHelium) {
    const base = `Gemini ${['Helium', ...g4].join(' / ')}`
    return hasFlash38 ? `${base} / 3.8` : base
  }
  if (g4.length > 0) {
    return hasFlash38 ? `Gemini 4 ${g4.join(' / ')} / 3.8` : `Gemini 4 ${g4.join(' / ')}`
  }
  if (hasFlash38) return 'Gemini 3.8 Flash'
  return 'Gemini'
}

function applyWeeklyExhaustionConstraint(buckets: readonly QuotaBucket[], isFreeTier: boolean): QuotaBucket[] {
  const filtered = isFreeTier
    ? buckets.filter(b => !/5h|hour/i.test(`${b.window} ${b.id}`))
    : [...buckets]
  const weeklyExhausted = filtered.some(b => /week|7d/i.test(`${b.window} ${b.id}`) && b.remainingFraction <= 0.005 && !b.disabled)
  if (!weeklyExhausted) return filtered
  return filtered.map((b) => {
    if (/5h|hour/i.test(`${b.window} ${b.id}`)) {
      return { ...b, disabled: true }
    }
    return b
  })
}

/**
 * Normalize upstream quota groups with full subscription-tier and per-account
 * model awareness:
 * - Preserves dedicated Pro Argon weekly groups (`kind: 'argon'`) separately.
 * - Marks Ultra's shared Gemini+Argon pool (`argonSharedWithGemini: true`).
 * - Applies `[3P ISOLATION]` (drops phantom 3P buckets when the account has no
 *   active Claude/GPT models) and labels actual Claude versions (`5.5` vs `4.6`).
 * @param summaryGroups - parsed groups from `retrieveUserQuotaSummary`.
 * @param accountModels - derived active models of this account.
 * @param rawModels - raw entries from `fetchAvailableModels` (fallback quotaInfo).
 * @param tier - normalized subscription tier.
 * @param argonEligible - whether Argon is active on this account.
 * @returns normalized quota groups and Argon sharing flag.
 */
export function normalizeCloudCodeQuotaGroups(
  summaryGroups: readonly RawSummaryGroup[],
  accountModels: readonly CatalogModel[],
  rawModels: readonly RawModelEntry[],
  tier: SubscriptionTier,
  argonEligible: boolean,
): { groups: QuotaGroup[]; argonSharedWithGemini: boolean } {
  const isFreeTier = tier === 'FREE'
  const hasClaudeOrGpt = accountModels.some((m) => {
    const lower = m.id.toLowerCase()
    return lower.startsWith('claude') || lower.startsWith('gpt')
  })

  const dedicatedArgonGroups = summaryGroups.filter(isGroupArgon)
  const hasDedicatedArgon = dedicatedArgonGroups.length > 0
  const argonSharedWithGemini = argonEligible && !hasDedicatedArgon && (tier === 'ULTRA' || tier === 'ENTERPRISE')

  const out: QuotaGroup[] = []

  if (summaryGroups.length > 0) {
    // 1. Standard Gemini pool (or shared Gemini + Argon pool on Ultra),
    // preserving bucketless informational summaries on Workspace / Teams plans.
    const geminiSource = summaryGroups.filter(g => !isGroupArgon(g) && !isGroupThirdParty(g))
    const geminiBuckets = applyWeeklyExhaustionConstraint(
      geminiSource.flatMap(g => g.buckets),
      isFreeTier,
    )
    const geminiDescription = geminiSource.map(g => (g.description ?? '').trim()).find(d => d.length > 0) ?? ''
    if (geminiBuckets.length > 0 || geminiDescription.length > 0) {
      out.push({
        kind: 'gemini',
        name: summarizeGeminiLabel(accountModels, argonSharedWithGemini),
        description: geminiDescription,
        buckets: geminiBuckets,
      })
    }

    // 2. Independent Argon weekly pool (e.g. Google AI Pro `gemini-argon-wtu-weekly`).
    if (argonEligible && hasDedicatedArgon) {
      const argonBuckets = dedicatedArgonGroups.flatMap(g => g.buckets)
      if (argonBuckets.length > 0) {
        out.push({
          kind: 'argon',
          name: 'Gemini 4 Argon',
          description: dedicatedArgonGroups[0]?.description || 'Independent weekly limit',
          buckets: argonBuckets,
        })
      }
    }

    // 3. Claude & GPT pool (drops phantom 3P buckets when the account has zero
    // active 3P models, while keeping bucketless Workspace / Teams PAYG notices).
    const thirdPartySource = summaryGroups.filter(g => !isGroupArgon(g) && isGroupThirdParty(g))
    const thirdPartyDescription = thirdPartySource.map(g => (g.description ?? '').trim()).find(d => d.length > 0) ?? ''
    if (hasClaudeOrGpt || accountModels.length === 0) {
      const thirdPartyBuckets = applyWeeklyExhaustionConstraint(
        thirdPartySource.flatMap(g => g.buckets),
        isFreeTier,
      )
      if (thirdPartyBuckets.length > 0 || thirdPartyDescription.length > 0) {
        out.push({
          kind: 'claude',
          name: accountModels.length > 0 ? summarizeClaudeGptLabel(accountModels) : (thirdPartySource[0]?.displayName || 'Claude / GPT'),
          description: thirdPartyDescription,
          buckets: thirdPartyBuckets,
        })
      }
    } else if (thirdPartyDescription.length > 0 && thirdPartySource.every(g => g.buckets.length === 0)) {
      out.push({
        kind: 'claude',
        name: thirdPartySource[0]?.displayName || 'Third-Party Models',
        description: thirdPartyDescription,
        buckets: [],
      })
    }

    return { groups: out, argonSharedWithGemini }
  }

  // Fallback when `retrieveUserQuotaSummary` returned no groups: synthesize from
  // `fetchAvailableModels` per-model `quotaInfo` (distinguishing <=6h vs >6h).
  const now = Date.now()
  const buildFallbackBuckets = (predicate: (id: string) => boolean, forceWeeklyOnly: boolean): QuotaBucket[] => {
    const matched = rawModels.filter(m => !m.disabled && predicate(m.id.toLowerCase()) && m.remainingFraction !== undefined)
    if (matched.length === 0) return []
    const fiveHour = matched.filter((m) => {
      if (!m.resetTime || forceWeeklyOnly) return false
      const diff = Date.parse(m.resetTime) - now
      return diff > 0 && diff <= 6 * 3600_000
    })
    const weekly = matched.filter((m) => {
      if (!m.resetTime) return forceWeeklyOnly
      const diff = Date.parse(m.resetTime) - now
      return forceWeeklyOnly || diff > 6 * 3600_000
    })
    const buckets: QuotaBucket[] = []
    if (weekly.length > 0) {
      const minW = weekly.reduce((a, b) => (b.remainingFraction! < a.remainingFraction! ? b : a))
      buckets.push({
        id: 'fallback-weekly',
        name: 'Weekly Limit Remaining',
        window: 'weekly',
        remainingFraction: minW.remainingFraction!,
        resetTime: minW.resetTime ?? '',
      })
    }
    if (!isFreeTier && !forceWeeklyOnly && fiveHour.length > 0) {
      const minH = fiveHour.reduce((a, b) => (b.remainingFraction! < a.remainingFraction! ? b : a))
      buckets.push({
        id: 'fallback-5h',
        name: 'Five Hour Limit Remaining',
        window: '5h',
        remainingFraction: minH.remainingFraction!,
        resetTime: minH.resetTime ?? '',
      })
    }
    return applyWeeklyExhaustionConstraint(buckets, isFreeTier)
  }

  const gemBuckets = buildFallbackBuckets(id => id.startsWith('gemini') && !id.includes('argon'), false)
  if (gemBuckets.length > 0) {
    out.push({
      kind: 'gemini',
      name: summarizeGeminiLabel(accountModels, argonSharedWithGemini),
      description: '',
      buckets: gemBuckets,
    })
  }
  if (argonEligible && !argonSharedWithGemini) {
    const argBuckets = buildFallbackBuckets(id => id.includes('argon'), true)
    if (argBuckets.length > 0) {
      out.push({
        kind: 'argon',
        name: 'Gemini 4 Argon',
        description: 'Independent weekly limit',
        buckets: argBuckets,
      })
    }
  }
  if (hasClaudeOrGpt) {
    const claudeBuckets = buildFallbackBuckets(id => id.startsWith('claude') || id.startsWith('gpt'), false)
    if (claudeBuckets.length > 0) {
      out.push({
        kind: 'claude',
        name: summarizeClaudeGptLabel(accountModels),
        description: '',
        buckets: claudeBuckets,
      })
    }
  }

  return { groups: out, argonSharedWithGemini }
}

async function postWithFallback(
  path: string,
  accessToken: string,
  payload: Record<string, unknown>,
  transport: CloudCodeTransport,
  unhealthyUntil: Map<string, number>,
  env?: NodeJS.ProcessEnv,
  extraHeaders?: Record<string, string>,
  timeoutMs?: number,
  options?: { stopOn400?: boolean },
): Promise<CloudCodeHttpResponse> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
    'user-agent': OFFICIAL_HUB_USER_AGENT,
    ...extraHeaders,
  }
  const body = JSON.stringify(payload)
  const hosts = orderedHosts(unhealthyUntil)
  let lastResponse: CloudCodeHttpResponse = { status: 0, body: undefined }
  for (const [index, host] of hosts.entries()) {
    try {
      const res = await transport(`${host}${path}`, headers, body, env, timeoutMs)
      if (res.status >= 200 && res.status < 300) {
        markHostSuccess(unhealthyUntil, host)
        return res
      }
      // 401/403 (and 400 when caller handles payload retries) is not a host outage.
      if (res.status === 401 || res.status === 403 || (options?.stopOn400 === true && res.status === 400)) {
        return res
      }
      markHostFailure(unhealthyUntil, host)
      lastResponse = res
      if (index + 1 < hosts.length) continue
    } catch (error) {
      markHostFailure(unhealthyUntil, host)
      lastResponse = { status: 0, body: error instanceof Error ? error.message : String(error) }
    }
  }
  return lastResponse
}

/**
 * Raised when Cloud Code PA answers 403 `VALIDATION_REQUIRED`: Google wants the
 * account owner to confirm the account in a browser before it serves again.
 */
export class VerificationRequiredError extends Error {
  readonly code = 'VALIDATION_REQUIRED'
  /**
   * @param message - upstream message, e.g. "Verify your account to continue."
   * @param verificationUrl - browser link that clears the check, when upstream gave one.
   */
  constructor(message: string, readonly verificationUrl?: string) {
    super(message)
    this.name = 'VerificationRequiredError'
  }
}

/**
 * Validate that an upstream verification link is an HTTPS Google URL.
 * @param value - candidate URL string.
 * @param options.excludeSupport - omit `support.google.com` help pages so a Learn-More link never shadows the verification URL.
 * @returns true when the URL is safe to expose on the account card.
 */
function isAllowedVerificationUrl(value: unknown, options?: { excludeSupport?: boolean }): value is string {
  if (typeof value !== 'string') return false
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (options?.excludeSupport === true && host === 'support.google.com') return false
    return host === 'google.com' || host.endsWith('.google.com')
  } catch {
    return false
  }
}

/**
 * Read a Cloud Code 403 body for Google's account-verification demand.
 * @param body - parsed JSON body or raw text.
 * @returns the message and link, or undefined when the body is not a verification demand.
 */
export function parseVerificationRequired(body: unknown): { message: string, verificationUrl?: string } | undefined {
  let data: unknown = body
  if (typeof body === 'string') {
    try {
      data = JSON.parse(body)
    } catch {
      if (!/VALIDATION_REQUIRED|verify your account/i.test(body)) return undefined
      const link = /https:\/\/[^\s"'<>\\]+/.exec(body)
      const url = link && isAllowedVerificationUrl(link[0], { excludeSupport: true }) ? link[0] : undefined
      return { message: 'Verify your account to continue.', ...(url !== undefined ? { verificationUrl: url } : {}) }
    }
  }
  const record = asRecord(data)
  const error = asRecord(record?.error) ?? record
  const rawDetails = Array.isArray(error?.details) ? error.details : []
  const details = rawDetails.map(asRecord).filter((d): d is Record<string, unknown> => d !== undefined)
  const info = details.find(d => d.reason === 'VALIDATION_REQUIRED')
  const helpUrl = details
    .flatMap(d => (Array.isArray(d.links) ? d.links : []))
    .map(l => asRecord(l)?.url)
    .find((u): u is string => isAllowedVerificationUrl(u, { excludeSupport: true }))
  if (info === undefined && !/verify your account/i.test(String(error?.message ?? ''))) return undefined
  const metadata = asRecord(info?.metadata)
  const validationUrl = metadata?.validation_url
  const url = isAllowedVerificationUrl(validationUrl) ? validationUrl : helpUrl
  const message = String(metadata?.validation_error_message ?? error?.message ?? 'Verify your account to continue.')
  return { message, ...(url !== undefined ? { verificationUrl: url } : {}) }
}

/**
 * Whether upstream rejected the request because the account's billing track
 * (consumer vs. legacy/GCP) did not match the credential's login channel.
 * A `VALIDATION_REQUIRED` demand is never a track mismatch.
 * @param res - upstream HTTP response.
 * @returns true when retrying with the opposite `x-aicode-account-track` may succeed.
 */
export function isTrackMismatchError(res: CloudCodeHttpResponse): boolean {
  if (res.status !== 403 && res.status !== 400) return false
  if (parseVerificationRequired(res.body) !== undefined) return false
  const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '')
  return /\b(?:GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT|UNSUPPORTED_CLIENT|SUBSCRIPTION_REQUIRED|PERMISSION_DENIED)\b/i.test(text)
}

function trackHeaders(enabled: boolean): Record<string, string> | undefined {
  return enabled ? { 'x-aicode-account-track': 'consumer' } : undefined
}

/**
 * Read only the subscription plan (`loadCodeAssist`). Quota windows stay on
 * `agy -p /usage`. The caller caches the result; this function does not.
 * @param options - account layout, environment, command runner, and optional transport override.
 * @returns the plan, or undefined when the account is unsigned-in or the endpoint did not answer.
 * @throws {VerificationRequiredError} when Google demands browser verification.
 */
export async function readSubscriptionPlan(options: {
  layout: AccountLayout
  binary?: string | undefined
  version?: string | undefined
  env?: NodeJS.ProcessEnv
  runCommand: CommandRunner
  transport?: CloudCodeTransport
  platform?: NodeJS.Platform
  unhealthyHosts?: Map<string, number>
}): Promise<{ subscriptionTier: SubscriptionTier, subscriptionName?: string } | undefined> {
  const cred = await readAccountOAuthCredential(options.layout, options.runCommand, options.platform)
  if (cred === undefined) return undefined

  const unhealthyHosts = options.unhealthyHosts ?? new Map<string, number>()
  const transport = options.transport ?? createCloudCodeTransport(options.runCommand)
  const renew = renewOnce(options, cred)
  let accessToken = cred.accessToken
  const needsRefresh = accessToken.length === 0
    || (cred.expiryMs !== undefined && cred.expiryMs <= Date.now() + TOKEN_REFRESH_SKEW_MS)
  if (needsRefresh && cred.refreshToken !== undefined) {
    const refreshed = await renew()
    if (refreshed !== undefined) accessToken = refreshed
  }
  if (accessToken.length === 0) return undefined

  let useConsumerTrack = cred.unified === true && cred.isGcpTos !== true
  let loadRes = await postWithFallback(
    '/v1internal:loadCodeAssist',
    accessToken,
    { metadata: { ideType: 'ANTIGRAVITY' } },
    transport,
    unhealthyHosts,
    options.env,
    trackHeaders(useConsumerTrack),
  )
  if (loadRes.status === 401 && cred.refreshToken !== undefined) {
    const refreshed = await renew()
    if (refreshed !== undefined) {
      accessToken = refreshed
      loadRes = await postWithFallback(
        '/v1internal:loadCodeAssist',
        accessToken,
        { metadata: { ideType: 'ANTIGRAVITY' } },
        transport,
        unhealthyHosts,
        options.env,
        trackHeaders(useConsumerTrack),
      )
    }
  }
  if (isTrackMismatchError(loadRes)) {
    const flipped = !useConsumerTrack
    const retried = await postWithFallback(
      '/v1internal:loadCodeAssist',
      accessToken,
      { metadata: { ideType: 'ANTIGRAVITY' } },
      transport,
      unhealthyHosts,
      options.env,
      trackHeaders(flipped),
    )
    if (retried.status >= 200 && retried.status < 300) {
      useConsumerTrack = flipped
      loadRes = retried
    }
  }
  if (loadRes.status === 403) {
    const verification = parseVerificationRequired(loadRes.body)
    if (verification !== undefined) throw new VerificationRequiredError(verification.message, verification.verificationUrl)
    return undefined
  }
  if (loadRes.status < 200 || loadRes.status >= 300) return undefined
  const tierInfo = parseLoadCodeAssist(loadRes.body)
  return {
    subscriptionTier: tierInfo.subscriptionTier,
    ...(tierInfo.subscriptionName !== undefined ? { subscriptionName: tierInfo.subscriptionName } : {}),
  }
}

/**
 * Inspect one Antigravity account directly against Cloud Code PA (`loadCodeAssist`,
 * `retrieveUserQuotaSummary`, `fetchAvailableModels`).
 * @param options - account layout, environment, command runner, and optional transport override.
 * @returns structured inspection, or undefined when no OAuth token is stored locally.
 * @throws when the stored token is rejected or all upstream endpoints fail.
 */
export async function inspectCloudCodeAccount(options: {
  layout: AccountLayout
  binary?: string | undefined
  version?: string | undefined
  env?: NodeJS.ProcessEnv
  runCommand: CommandRunner
  transport?: CloudCodeTransport
  platform?: NodeJS.Platform
  unhealthyHosts?: Map<string, number>
}): Promise<CloudCodeInspection | undefined> {
  const cred = await readAccountOAuthCredential(options.layout, options.runCommand, options.platform)
  if (cred === undefined) return undefined

  const unhealthyHosts = options.unhealthyHosts ?? new Map<string, number>()
  const transport = options.transport ?? createCloudCodeTransport(options.runCommand)
  const renew = renewOnce(options, cred)
  let accessToken = cred.accessToken
  const needsRefresh = accessToken.length === 0
    || (cred.expiryMs !== undefined && cred.expiryMs <= Date.now() + TOKEN_REFRESH_SKEW_MS)
  if (needsRefresh && cred.refreshToken !== undefined) {
    const refreshed = await renew()
    if (refreshed !== undefined) accessToken = refreshed
  }
  if (accessToken.length === 0) return undefined

  let useConsumerTrack = cred.unified === true && cred.isGcpTos !== true
  let loadRes = await postWithFallback(
    '/v1internal:loadCodeAssist',
    accessToken,
    { metadata: { ideType: 'ANTIGRAVITY' } },
    transport,
    unhealthyHosts,
    options.env,
    trackHeaders(useConsumerTrack),
  )
  // Retry once on 401 if a refresh token is available.
  if (loadRes.status === 401 && cred.refreshToken !== undefined) {
    const refreshed = await renew()
    if (refreshed !== undefined) {
      accessToken = refreshed
      loadRes = await postWithFallback(
        '/v1internal:loadCodeAssist',
        accessToken,
        { metadata: { ideType: 'ANTIGRAVITY' } },
        transport,
        unhealthyHosts,
        options.env,
        trackHeaders(useConsumerTrack),
      )
    }
  }
  if (isTrackMismatchError(loadRes)) {
    const flipped = !useConsumerTrack
    const retried = await postWithFallback(
      '/v1internal:loadCodeAssist',
      accessToken,
      { metadata: { ideType: 'ANTIGRAVITY' } },
      transport,
      unhealthyHosts,
      options.env,
      trackHeaders(flipped),
    )
    if (retried.status >= 200 && retried.status < 300) {
      useConsumerTrack = flipped
      loadRes = retried
    }
  }
  if (loadRes.status === 401) {
    throw new Error('Antigravity OAuth token expired or revoked (HTTP 401)')
  }

  const tierInfo = loadRes.status >= 200 && loadRes.status < 300
    ? parseLoadCodeAssist(loadRes.body)
    : { subscriptionTier: 'FREE' as SubscriptionTier }

  const quotaConsumerTrack = tierInfo.projectId === 'aicode-consumers'
    ? true
    : (tierInfo.isWorkspaceUser === true || tierInfo.subscriptionTier === 'ENTERPRISE')
      ? false
      : useConsumerTrack
  const projectPayload: Record<string, unknown> = tierInfo.projectId !== undefined
    ? { project: tierInfo.projectId }
    : {}

  let [summaryRes, modelsRes] = await Promise.all([
    postWithFallback('/v1internal:retrieveUserQuotaSummary', accessToken, projectPayload, transport, unhealthyHosts, options.env, trackHeaders(quotaConsumerTrack)),
    postWithFallback('/v1internal:fetchAvailableModels', accessToken, projectPayload, transport, unhealthyHosts, options.env, trackHeaders(quotaConsumerTrack)),
  ])
  if (isTrackMismatchError(summaryRes)) {
    summaryRes = await postWithFallback(
      '/v1internal:retrieveUserQuotaSummary',
      accessToken,
      projectPayload,
      transport,
      unhealthyHosts,
      options.env,
      trackHeaders(!quotaConsumerTrack),
    )
  }
  if (isTrackMismatchError(modelsRes)) {
    modelsRes = await postWithFallback(
      '/v1internal:fetchAvailableModels',
      accessToken,
      projectPayload,
      transport,
      unhealthyHosts,
      options.env,
      trackHeaders(!quotaConsumerTrack),
    )
  }

  // A verification demand shows up on `retrieveUserQuotaSummary` (and sometimes
  // `loadCodeAssist`) while `fetchAvailableModels` still answers 200, so check
  // every 403 before deciding the account is fine. Prefer a response carrying the
  // verification URL when another 403 omits it.
  let firstVerification: { message: string, verificationUrl?: string } | undefined
  for (const res of [summaryRes, loadRes, modelsRes]) {
    if (res.status !== 403) continue
    const verification = parseVerificationRequired(res.body)
    if (verification === undefined) continue
    if (verification.verificationUrl !== undefined) {
      throw new VerificationRequiredError(verification.message, verification.verificationUrl)
    }
    firstVerification ??= verification
  }
  if (firstVerification !== undefined) {
    throw new VerificationRequiredError(firstVerification.message, firstVerification.verificationUrl)
  }

  if (modelsRes.status === 403) {
    throw new Error(`Account forbidden (HTTP 403): ${typeof modelsRes.body === 'string' ? modelsRes.body : JSON.stringify(modelsRes.body)}`)
  }
  if ((summaryRes.status < 200 || summaryRes.status >= 300) && (modelsRes.status < 200 || modelsRes.status >= 300)) {
    throw new Error(`Cloud Code quota endpoints failed (summary HTTP ${String(summaryRes.status)}, models HTTP ${String(modelsRes.status)})`)
  }

  const summaryGroups = summaryRes.status >= 200 && summaryRes.status < 300
    ? parseQuotaSummaryGroups(summaryRes.body)
    : []

  const derived = modelsRes.status >= 200 && modelsRes.status < 300
    ? deriveAccountModels(modelsRes.body, summaryGroups, tierInfo.subscriptionTier)
    : {
      models: [] as CatalogModel[],
      effortsByModel: {} as Record<string, Effort[]>,
      maxTokensByModel: {} as Record<string, number>,
      disabledModels: [] as string[],
      rawModels: [] as RawModelEntry[],
      argonEligible: checkArgonEligibility(summaryGroups, [], tierInfo.subscriptionTier),
    }

  const normalized = normalizeCloudCodeQuotaGroups(
    summaryGroups,
    derived.models,
    derived.rawModels,
    tierInfo.subscriptionTier,
    derived.argonEligible,
  )

  const rawModelIds = derived.rawModels
    .filter(m => !m.disabled && isCompliantAgentModel(m.id) && (!/argon/i.test(m.id) || derived.argonEligible))
    .map(m => m.id)

  return {
    ...(cred.email !== undefined ? { email: cred.email } : {}),
    ...(tierInfo.projectId !== undefined ? { projectId: tierInfo.projectId } : {}),
    consumerTrack: quotaConsumerTrack,
    subscriptionTier: tierInfo.subscriptionTier,
    ...(tierInfo.subscriptionName !== undefined ? { subscriptionName: tierInfo.subscriptionName } : {}),
    groups: normalized.groups,
    models: derived.models,
    rawModelIds,
    effortsByModel: derived.effortsByModel,
    maxTokensByModel: derived.maxTokensByModel,
    disabledModels: derived.disabledModels,
    argonSharedWithGemini: normalized.argonSharedWithGemini,
  }
}

/** Result of one minimal Cloud Code PA warmup ping. */
export interface CloudCodeWarmupPingResult {
  ok: boolean
  status: number
  durationMs: number
  retired?: boolean
  forbidden?: boolean
  error?: string
}

/** Options for sending one direct warmup ping via Cloud Code PA. */
export interface CloudCodeWarmupPingOptions {
  layout: AccountLayout
  model: string
  projectId?: string
  consumerTrack?: boolean
  binary?: string | undefined
  version?: string | undefined
  env?: NodeJS.ProcessEnv
  runCommand: CommandRunner
  transport?: CloudCodeTransport
  platform?: NodeJS.Platform
  unhealthyHosts?: Map<string, number>
}

const DEFAULT_WARMUP_PROJECT = 'aicode-consumers'
const PLACEHOLDER_PROJECTS = new Set(['aicode-consumers', 'test-project', 'project-id'])

function isCustomGcpProject(project: string): boolean {
  return project.length > 0 && !PLACEHOLDER_PROJECTS.has(project)
}

/**
 * Detect upstream 2xx payloads that actually report a retired or unavailable model.
 * @param body - raw or parsed upstream response body.
 * @returns true when the text indicates model retirement/unavailability.
 */
export function isRetiredModelResponse(body: unknown): boolean {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '')
  return /no longer available|is not available|is retired|Please switch to/i.test(text)
}

function isGenerationConfigBudgetError(res: CloudCodeHttpResponse): boolean {
  if (res.status !== 400) return false
  const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '')
  return /maxOutputTokens|max_output_tokens|thinking|budget/i.test(text)
}

/**
 * Build a minimal, official-shaped `v1internal` generateContent envelope in the
 * exact Protobuf field order expected by Cloud Code PA (`project`, `requestId`,
 * `request`, `model`, `userAgent`, optional `enabledCreditTypes`).
 * @param model - concrete upstream model id.
 * @param projectId - account's `loadCodeAssist` project id.
 * @param options - optional `omitMaxOutputTokens` fallback for strict thinking models.
 * @returns normalized request payload and resolved project id.
 */
export function buildWarmupRequestEnvelope(
  model: string,
  projectId?: string,
  options?: { omitMaxOutputTokens?: boolean },
): { envelope: Record<string, unknown>; project: string } {
  const project = projectId !== undefined && projectId.trim().length > 0
    ? projectId.trim()
    : DEFAULT_WARMUP_PROJECT
  const now = Date.now()
  const sessionId = `warmup_${String(now)}_${randomBytes(4).toString('hex')}`
  const convHash = createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
  const trajectory = randomBytes(4).toString('hex')
  const requestId = `agent/${convHash}/${String(now)}/${trajectory}/1`
  const lower = model.toLowerCase()
  const isClaude = lower.includes('claude')
  const isImage = lower.includes('image') || lower.includes('imagen')
  const isThinking = lower.includes('thinking')

  const generationConfig: Record<string, unknown> = isImage
    ? { maxOutputTokens: 10, temperature: 0, responseModalities: ['TEXT'] }
    : (options?.omitMaxOutputTokens === true || isThinking)
      ? { temperature: 0 }
      : isClaude
        ? { maxOutputTokens: 1, temperature: 0 }
        : { maxOutputTokens: 8, temperature: 0 }

  const innerRequest: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: isClaude ? 'ping' : 'Say hi' }] }],
    generationConfig,
    sessionId,
  }

  const envelope: Record<string, unknown> = {
    project,
    requestId,
    request: innerRequest,
    model,
    userAgent: 'antigravity',
  }
  if (isCustomGcpProject(project)) {
    envelope.enabledCreditTypes = ['GOOGLE_ONE_AI']
  }
  return { envelope, project }
}

function warmupHeaders(model: string, project: string, consumerTrack: boolean): Record<string, string> {
  const headers: Record<string, string> = {}
  const useConsumer = project === DEFAULT_WARMUP_PROJECT || consumerTrack
  if (useConsumer) {
    headers['x-aicode-account-track'] = 'consumer'
  }
  if (isCustomGcpProject(project)) {
    headers['x-goog-user-project'] = project
  }
  if (model.toLowerCase().includes('claude')) {
    headers['anthropic-beta'] = 'claude-code-20250219'
  }
  return headers
}

function formatWarmupErrorBody(body: unknown, status: number): string {
  if (typeof body === 'string') {
    const trimmed = body.trim()
    return trimmed.length > 0 ? trimmed.slice(0, 280) : `HTTP ${String(status)}`
  }
  const rec = asRecord(body)
  const err = asRecord(rec?.error)
  if (typeof err?.message === 'string' && err.message.trim().length > 0) {
    return err.message.trim().slice(0, 280)
  }
  const serialized = JSON.stringify(body ?? '')
  return serialized && serialized !== '""' ? serialized.slice(0, 280) : `HTTP ${String(status)}`
}

/**
 * Send one minimal token ping directly to Cloud Code PA (`v1internal:streamGenerateContent?alt=sse`,
 * falling back to `v1internal:generateContent`) to start an account's 7-day weekly quota timer
 * without spawning an `agy acp` process.
 * @param options - account layout, concrete upstream model id, and optional project/track hints.
 * @returns ping outcome.
 * @throws {VerificationRequiredError} when Google demands browser verification (403 `VALIDATION_REQUIRED`).
 * @throws {AuthRejectedError} when CLI OAuth renewal was rejected (`invalid_grant` / `unauthorized_client`).
 */
export async function sendCloudCodeWarmupPing(
  options: CloudCodeWarmupPingOptions,
): Promise<CloudCodeWarmupPingResult> {
  const startedAt = Date.now()
  const cred = await readAccountOAuthCredential(options.layout, options.runCommand, options.platform)
  if (cred === undefined) {
    return {
      ok: false,
      status: 0,
      durationMs: Date.now() - startedAt,
      error: 'No stored Antigravity OAuth credential available for HTTP warmup.',
    }
  }

  const unhealthyHosts = options.unhealthyHosts ?? new Map<string, number>()
  const transport = options.transport ?? createCloudCodeTransport(options.runCommand)
  const renew = renewOnce(options, cred)
  let accessToken = cred.accessToken
  const needsRefresh = accessToken.length === 0
    || (cred.expiryMs !== undefined && cred.expiryMs <= Date.now() + TOKEN_REFRESH_SKEW_MS)
  if (needsRefresh && cred.refreshToken !== undefined) {
    const refreshed = await renew()
    if (refreshed !== undefined) accessToken = refreshed
  }
  if (accessToken.length === 0) {
    return {
      ok: false,
      status: 0,
      durationMs: Date.now() - startedAt,
      error: 'Stored Antigravity OAuth access token is empty.',
    }
  }

  let projectId = options.projectId
  let useConsumerTrack = options.consumerTrack ?? (cred.unified === true && cred.isGcpTos !== true)

  if (projectId === undefined) {
    let loadRes = await postWithFallback(
      '/v1internal:loadCodeAssist',
      accessToken,
      { metadata: { ideType: 'ANTIGRAVITY' } },
      transport,
      unhealthyHosts,
      options.env,
      trackHeaders(useConsumerTrack),
    )
    if (loadRes.status === 401 && cred.refreshToken !== undefined) {
      const refreshed = await renew()
      if (refreshed !== undefined) {
        accessToken = refreshed
        loadRes = await postWithFallback(
          '/v1internal:loadCodeAssist',
          accessToken,
          { metadata: { ideType: 'ANTIGRAVITY' } },
          transport,
          unhealthyHosts,
          options.env,
          trackHeaders(useConsumerTrack),
        )
      }
    }
    if (isTrackMismatchError(loadRes)) {
      const flipped = !useConsumerTrack
      const retried = await postWithFallback(
        '/v1internal:loadCodeAssist',
        accessToken,
        { metadata: { ideType: 'ANTIGRAVITY' } },
        transport,
        unhealthyHosts,
        options.env,
        trackHeaders(flipped),
      )
      if (retried.status >= 200 && retried.status < 300) {
        useConsumerTrack = flipped
        loadRes = retried
      }
    }
    if (loadRes.status === 403) {
      const verification = parseVerificationRequired(loadRes.body)
      if (verification !== undefined) throw new VerificationRequiredError(verification.message, verification.verificationUrl)
    }
    if (loadRes.status >= 200 && loadRes.status < 300) {
      const tierInfo = parseLoadCodeAssist(loadRes.body)
      projectId = tierInfo.projectId
      if (tierInfo.projectId === DEFAULT_WARMUP_PROJECT) useConsumerTrack = true
      else if (tierInfo.isWorkspaceUser === true || tierInfo.subscriptionTier === 'ENTERPRISE') useConsumerTrack = false
    }
  }

  const preferNonStream = /flash-lite|2\.5-pro/i.test(options.model)
  const primaryPath = preferNonStream ? '/v1internal:generateContent' : '/v1internal:streamGenerateContent?alt=sse'

  const sendOnce = async (path: string, consumer: boolean, omitMaxOutputTokens = false): Promise<CloudCodeHttpResponse> => {
    const { envelope, project } = buildWarmupRequestEnvelope(options.model, projectId, { omitMaxOutputTokens })
    const headers = warmupHeaders(options.model, project, consumer)
    return postWithFallback(path, accessToken, envelope, transport, unhealthyHosts, options.env, headers, WARMUP_PING_TIMEOUT_MS, { stopOn400: true })
  }

  let res = await sendOnce(primaryPath, useConsumerTrack)

  if (res.status === 401 && cred.refreshToken !== undefined) {
    const refreshed = await renew()
    if (refreshed !== undefined) {
      accessToken = refreshed
      res = await sendOnce(primaryPath, useConsumerTrack)
    }
  }

  if (isTrackMismatchError(res)) {
    const flipped = !useConsumerTrack
    const retried = await sendOnce(primaryPath, flipped)
    if (retried.status >= 200 && retried.status < 300) {
      useConsumerTrack = flipped
      res = retried
    }
  }

  if (isGenerationConfigBudgetError(res)) {
    res = await sendOnce(primaryPath, useConsumerTrack, true)
  }

  if (!preferNonStream && (res.status === 0 || res.status === 404 || res.status >= 500)) {
    const fallbackRes = await sendOnce('/v1internal:generateContent', useConsumerTrack)
    if (fallbackRes.status >= 200 && fallbackRes.status < 300) {
      res = fallbackRes
    } else if (res.status === 0) {
      res = fallbackRes
    }
  }

  const durationMs = Date.now() - startedAt
  if (res.status === 403) {
    const verification = parseVerificationRequired(res.body)
    if (verification !== undefined) throw new VerificationRequiredError(verification.message, verification.verificationUrl)
    return {
      ok: false,
      status: 403,
      durationMs,
      forbidden: true,
      error: formatWarmupErrorBody(res.body, 403),
    }
  }
  if (res.status >= 200 && res.status < 300) {
    if (isRetiredModelResponse(res.body)) {
      return {
        ok: false,
        status: res.status,
        durationMs,
        retired: true,
        error: `Model "${options.model}" is retired or unavailable.`,
      }
    }
    return { ok: true, status: res.status, durationMs }
  }
  return {
    ok: false,
    status: res.status,
    durationMs,
    error: formatWarmupErrorBody(res.body, res.status),
  }
}
