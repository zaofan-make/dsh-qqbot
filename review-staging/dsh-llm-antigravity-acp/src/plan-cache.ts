/**
 * Disk cache of one account's subscription plan.
 *
 * `agy -p /usage` reports remaining windows and not the plan. The plan comes
 * from one `loadCodeAssist` read and then stays on disk, so later quota
 * refreshes keep showing PRO / ULTRA / FREE without asking again.
 * Model lists are not a substitute: a free account and a narrow Pro account
 * can advertise the same families.
 * @module dsh-llm-antigravity-acp/plan-cache
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveKnownSubscriptionTier, type SubscriptionTier } from './cloudcode.ts'

/** Plan remembered for one account. */
export interface CachedPlan {
  subscriptionTier: SubscriptionTier
  subscriptionName?: string
}

const TIERS = new Set<SubscriptionTier>(['ULTRA', 'PRO', 'FREE', 'ENTERPRISE'])

/**
 * Path of the plan file inside an account's `--gemini-dir`.
 * @param geminiDir - account gemini directory.
 * @returns the cache file path.
 */
export function planCachePath(geminiDir: string): string {
  return join(geminiDir, 'plan.json')
}

/**
 * Read a previously stored plan.
 * @param geminiDir - account gemini directory.
 * @returns the plan, or undefined when the file is missing or unusable.
 */
export function readCachedPlan(geminiDir: string): CachedPlan | undefined {
  try {
    const raw = JSON.parse(readFileSync(planCachePath(geminiDir), 'utf8')) as {
      subscriptionTier?: unknown
      subscriptionName?: unknown
    }
    const tier = typeof raw.subscriptionTier === 'string' ? raw.subscriptionTier.trim().toUpperCase() : ''
    if (!TIERS.has(tier as SubscriptionTier)) return undefined
    const name = typeof raw.subscriptionName === 'string' && raw.subscriptionName.trim().length > 0
      ? raw.subscriptionName.trim()
      : undefined
    // Reconcile older cached plans whose `subscriptionName` (e.g. `Gemini Teams Premium`)
    // was misclassified under earlier tier rules.
    const reconciledTier = name !== undefined ? resolveKnownSubscriptionTier(name) : undefined
    return {
      subscriptionTier: reconciledTier ?? (tier as SubscriptionTier),
      ...(name !== undefined ? { subscriptionName: name } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Remember a plan for later quota refreshes.
 * @param geminiDir - account gemini directory.
 * @param plan - tier and display name.
 */
export function writeCachedPlan(geminiDir: string, plan: CachedPlan): void {
  const path = planCachePath(geminiDir)
  mkdirSync(dirname(path), { recursive: true })
  const body = {
    subscriptionTier: plan.subscriptionTier,
    ...(plan.subscriptionName !== undefined ? { subscriptionName: plan.subscriptionName } : {}),
    updatedAt: new Date().toISOString(),
  }
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 })
}

/**
 * Drop a remembered plan, for example after the account signs out.
 * @param geminiDir - account gemini directory.
 */
export function forgetCachedPlan(geminiDir: string): void {
  rmSync(planCachePath(geminiDir), { force: true })
}
