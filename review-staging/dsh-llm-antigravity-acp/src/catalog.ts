/**
 * Model catalog derived from the agent's session configuration options. The
 * ACP server advertises model families (`gemini-4-argon`, `claude-opus-5-5`)
 * and a separate `thought_level` option; DSH lists each family once with the
 * efforts that family actually offers. Fixed-effort families such as
 * `gpt-oss-120b-medium` carry their effort in the id and expose no selector.
 * @module dsh-llm-antigravity-acp/catalog
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { AcpConfigOption } from './acp-process.ts'
import { EFFORTS, type Effort } from './config.ts'

/** One advertised model family. */
export interface CatalogModel {
  id: string
  name: string
}

/** One entry of the ACP `models.availableModels` list. */
export interface AvailableModel {
  modelId: string
  name?: string
}

/** One advertised family with the visibility the current allowlist gives it. */
export interface CatalogAvailableModel {
  id: string
  name: string
  enabled: boolean
}

/** Cached model inventory of one configured account. */
export interface AccountCatalogEntry {
  models: CatalogModel[]
  effortsByModel?: Record<string, Effort[]>
  maxTokensByModel?: Record<string, number>
}

/**
 * Whether one id is offered by an allowlist that may only narrow.
 * @param id - family id.
 * @param allow - configured ids; empty means "every id".
 * @returns true when the id survives the allowlist.
 */
export function isListedModel(id: string, allow: readonly string[]): boolean {
  return allow.length === 0 || allow.includes(id)
}

/**
 * Intersect two narrowing allowlists. An empty list means "everything", so the
 * empty side always defers to the other one.
 * @param provider - provider-level ids.
 * @param account - account-level ids.
 * @returns the ids the pair permits; empty when both are unrestricted.
 */
export function intersectVisible(provider: readonly string[], account: readonly string[]): string[] {
  if (provider.length === 0) return [...account]
  if (account.length === 0) return [...provider]
  return provider.filter(id => account.includes(id))
}

/** Families shown before the first ACP session reports the account's catalog. */
export const FALLBACK_MODELS: readonly CatalogModel[] = [
  { id: 'gemini-helium', name: 'Gemini Helium' },
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
]

/** Per-family efforts assumed before an account reports its live catalog. */
const FALLBACK_EFFORTS_BY_MODEL: Readonly<Record<string, readonly Effort[]>> = {
  'gemini-helium': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'claude-opus-5-5': ['low', 'medium', 'high', 'max'],
  'claude-sonnet-5-5': ['low', 'medium', 'high', 'max'],
}

/** Display names of the efforts. */
export const EFFORT_NAMES: Record<Effort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

/** An id that already names one fixed effort instead of a selectable family. */
const FIXED_EFFORT = /-(low|medium|high|xhigh|max)$/

/**
 * Pick the offered effort closest to the requested one.
 * @param wanted - requested effort.
 * @param offered - efforts the model exposes.
 * @returns one of `offered`, or `wanted` when nothing is offered.
 */
export function nearestEffort(wanted: Effort, offered: readonly Effort[]): Effort {
  if (offered.includes(wanted)) return wanted
  const distance = (effort: Effort): number => Math.abs(EFFORTS.indexOf(effort) - EFFORTS.indexOf(wanted))
  let best: Effort | undefined
  for (const effort of offered) {
    if (best === undefined || distance(effort) < distance(best)) best = effort
  }
  return best ?? wanted
}

/** Observed catalog with a disk cache. */
export class ModelCatalog {
  private models: CatalogModel[]
  /**
   * Every family the CLI advertises on `session/new`. Visibility is derived
   * from this through `visibleModels`, so widening the allowlist after an
   * observation never needs another ACP session.
   */
  private advertised: CatalogModel[]
  /** Current allowlist; empty offers every advertised family. */
  private visible: string[] = []
  private efforts: Effort[] = ['low', 'medium', 'high']
  /** Efforts per model family; an empty array marks a fixed-effort model. */
  private byModel = new Map<string, Effort[]>()
  /** Upstream max input tokens per model family, when discovered. */
  private maxTokens = new Map<string, number>()
  /** Per-account observed model inventories, persisted alongside the union cache. */
  private accountCatalogs = new Map<string, AccountCatalogEntry>()
  /** Latest `availableModels` snapshot, kept for later option updates. */
  private available: readonly AvailableModel[] | undefined
  /** Whether a live ACP session has reported the catalog. */
  observed = false

  /** @param cachePath - JSON cache file. */
  constructor(private readonly cachePath: string) {
    this.advertised = this.load() ?? [...FALLBACK_MODELS]
    this.models = this.advertised
  }

  /** Current families (the advertised set narrowed by the allowlist). */
  list(): readonly CatalogModel[] {
    return this.models
  }

  /**
   * Advertised families with their current visibility, for the model picker.
   * @returns one row per advertised family, in CLI order.
   */
  availableModels(): readonly CatalogAvailableModel[] {
    return this.advertised.map(model => ({
      id: model.id,
      name: model.name,
      enabled: isListedModel(model.id, this.visible),
    }))
  }

  /** Current allowlist; empty means every advertised family. */
  visibleModels(): readonly string[] {
    return this.visible
  }

  /**
   * Narrow the offered families without a new observation.
   * @param visible - configured ids; empty restores every advertised family.
   * @returns whether the offered list changed.
   */
  applyVisibility(visible: readonly string[]): boolean {
    const before = JSON.stringify(this.models)
    this.visible = [...visible]
    this.models = this.advertised.filter(model => isListedModel(model.id, this.visible))
    return before !== JSON.stringify(this.models)
  }

  /** Efforts the account offers globally, in escalation order. */
  effortList(): readonly Effort[] {
    return this.efforts
  }

  /**
   * Efforts one family actually offers. Empty means the family is a single
   * fixed variant (for example `gpt-oss-120b-medium`).
   * @param id - family id.
   * @returns offered efforts.
   */
  effortsFor(id: string): readonly Effort[] {
    const observed = this.byModel.get(id)
    if (observed !== undefined) return observed
    if (this.fixedEffort(id) !== undefined) return []
    return FALLBACK_EFFORTS_BY_MODEL[id] ?? this.efforts
  }

  /**
   * Effort baked into a fixed-variant id.
   * @param id - family id.
   * @returns the effort, or undefined for a selectable family.
   */
  fixedEffort(id: string): Effort | undefined {
    const match = FIXED_EFFORT.exec(id)
    return match === null ? undefined : match[1] as Effort
  }

  /**
   * Find one family.
   * @param id - family id.
   * @returns the catalog entry.
   */
  find(id: string): CatalogModel | undefined {
    return this.models.find(model => model.id === id) ?? this.advertised.find(model => model.id === id)
  }

  /**
   * Upstream context window reported for one family, if discovered.
   * @param id - family id.
   * @returns max input tokens, or undefined when unknown.
   */
  maxTokensFor(id: string): number | undefined {
    return this.maxTokens.get(id)
  }

  /**
   * Cached model inventory remembered for one account.
   * @param accountId - account key.
   * @returns a defensive copy of the cached inventory, or undefined when none was saved.
   */
  accountInventory(accountId: string): AccountCatalogEntry | undefined {
    const entry = this.accountCatalogs.get(accountId)
    if (entry === undefined) return undefined
    return cloneAccountEntry(entry)
  }

  /**
   * Persist one account's observed model inventory in the catalog cache.
   * @param accountId - account key.
   * @param entry - observed models and metadata for that account.
   * @param persist - whether to flush `catalog.json` immediately when the entry changed.
   * @returns whether the cached entry changed.
   */
  setAccountInventory(accountId: string, entry: AccountCatalogEntry, persist = true): boolean {
    const normalized = normalizeAccountEntry(entry)
    if (normalized === undefined) return false
    const prev = this.accountCatalogs.get(accountId)
    if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(normalized)) return false
    this.accountCatalogs.set(accountId, normalized)
    if (persist) this.save()
    return true
  }

  /**
   * Drop one account's cached inventory (for example after sign-out).
   * @param accountId - account key.
   * @param persist - whether to flush `catalog.json` immediately when an entry was removed.
   * @returns whether an entry was removed.
   */
  forgetAccount(accountId: string, persist = true): boolean {
    const removed = this.accountCatalogs.delete(accountId)
    if (removed && persist) this.save()
    return removed
  }

  /**
   * Remove cached inventories belonging to accounts no longer configured.
   * @param validIds - current account ids.
   * @returns whether any stale entry was dropped.
   */
  pruneAccounts(validIds: ReadonlySet<string>): boolean {
    let changed = false
    for (const id of [...this.accountCatalogs.keys()]) {
      if (!validIds.has(id)) {
        this.accountCatalogs.delete(id)
        changed = true
      }
    }
    if (changed) this.save()
    return changed
  }

  /**
   * Fold `thought_level` option values into the catalog's fallback effort list
   * without touching `advertised` models.
   * @param options - options from `session/new`, `session/load`, or `config_option_update`.
   * @returns whether the global effort list changed.
   */
  observeEffortOptions(options: readonly AcpConfigOption[] | undefined): boolean {
    if (options === undefined) return false
    const levelOption = options.find(o => o.id === 'thought_level' || o.category === 'thought_level')
    if (levelOption?.options === undefined) return false
    const offered = levelOption.options.map(o => o.value).filter((v): v is Effort => (EFFORTS as readonly string[]).includes(v))
    if (offered.length === 0) return false
    const next = EFFORTS.filter(e => offered.includes(e))
    if (JSON.stringify(next) === JSON.stringify(this.efforts)) return false
    this.efforts = next
    this.save()
    return true
  }

  /**
   * Merge per-account model inventories into the provider-level catalog union.
   * An account on Ultra may offer `claude-opus-5-5` + `gemini-4-argon` while a
   * promotional/student Pro account offers `claude-opus-4-6-thinking`; the
   * provider union exposes every entitled model so requests route to the
   * account that supports them.
   * @param inventories - ordered model lists of enabled signed-in accounts.
   * @param effortsByModel - merged per-model efforts across accounts.
   * @param maxTokensByModel - merged per-model context windows across accounts.
   * @param visible - provider allowlist.
   * @param preserveExisting - when true (other active accounts are still unobserved),
   * retain previously known/cached families not yet in `inventories`.
   * @returns whether the offered list changed.
   */
  mergeAccountInventories(
    inventories: readonly (readonly CatalogModel[])[],
    effortsByModel: Readonly<Record<string, readonly Effort[]>>,
    maxTokensByModel: Readonly<Record<string, number>>,
    visible?: readonly string[],
    preserveExisting = false,
  ): boolean {
    if (visible !== undefined) this.visible = [...visible]
    const union: CatalogModel[] = []
    const seen = new Set<string>()
    for (const list of inventories) {
      for (const item of list) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        union.push({ id: item.id, name: item.name })
      }
    }
    if (preserveExisting) {
      for (const existing of this.advertised) {
        if (seen.has(existing.id)) continue
        seen.add(existing.id)
        union.push({ id: existing.id, name: existing.name })
      }
    }
    if (union.length === 0) return false
    this.observed = true
    let metaChanged = false
    for (const [id, offered] of Object.entries(effortsByModel)) {
      const next = EFFORTS.filter(e => offered.includes(e))
      if (JSON.stringify(this.byModel.get(id)) !== JSON.stringify(next)) {
        this.byModel.set(id, next)
        metaChanged = true
      }
    }
    for (const [id, tokens] of Object.entries(maxTokensByModel)) {
      if (tokens > 0 && this.maxTokens.get(id) !== tokens) {
        this.maxTokens.set(id, tokens)
        metaChanged = true
      }
    }
    const changed = JSON.stringify(union) !== JSON.stringify(this.advertised)
    if (changed) this.advertised = union
    const narrowed = this.applyVisibility(this.visible)
    if (changed || narrowed || metaChanged) this.save()
    return changed || narrowed || metaChanged
  }

  /**
   * Fold session configuration options and the session's model inventory into
   * the catalog.
   * @param options - options from `session/new` or `config_option_update`.
   * @param available - `models.availableModels` from `session/new`.
   * @param visible - allowlist to apply; omitted keeps the current one.
   * @returns whether the family list changed.
   */
  observe(
    options: readonly AcpConfigOption[] | undefined,
    available?: readonly AvailableModel[] | undefined,
    visible?: readonly string[] | undefined,
  ): boolean {
    if (visible !== undefined) this.visible = [...visible]
    if (available !== undefined && available.length > 0) this.available = available
    if (options === undefined) return false
    const modelOption = options.find(o => o.id === 'model' || o.category === 'model')
    const levelOption = options.find(o => o.id === 'thought_level' || o.category === 'thought_level')
    const beforeEfforts = JSON.stringify(this.efforts)
    if (levelOption?.options !== undefined) {
      const offered = levelOption.options.map(o => o.value).filter((v): v is Effort => (EFFORTS as readonly string[]).includes(v))
      if (offered.length > 0) this.efforts = EFFORTS.filter(e => offered.includes(e))
    }
    if (modelOption?.options === undefined || modelOption.options.length === 0) return false
    const advertised = modelOption.options
      .map(o => ({ id: o.value, name: o.name ?? o.value }))
    this.observed = true
    const changed = JSON.stringify(advertised) !== JSON.stringify(this.advertised)
    if (changed) this.advertised = advertised
    const narrowed = this.applyVisibility(this.visible)
    const effortsChanged = this.deriveEfforts() || beforeEfforts !== JSON.stringify(this.efforts)
    if (changed || narrowed || effortsChanged) this.save()
    return changed || narrowed || effortsChanged
  }

  /** Recompute per-family efforts from the latest inventory across all advertised models. */
  private deriveEfforts(): boolean {
    if (this.available === undefined) return false
    let changed = false
    for (const model of this.advertised) {
      const offered = EFFORTS.filter(effort => this.available!.some(entry => entry.modelId === `${model.id}-${effort}`))
      if (offered.length > 0) {
        if (JSON.stringify(this.byModel.get(model.id)) !== JSON.stringify(offered)) {
          this.byModel.set(model.id, offered)
          changed = true
        }
        continue
      }
      const present = this.available.some(entry => entry.modelId === model.id || entry.modelId.startsWith(`${model.id}-`))
      if (!present) continue
      if ((this.byModel.get(model.id) ?? []).length !== 0) {
        this.byModel.set(model.id, [])
        changed = true
      }
    }
    return changed
  }

  private save(): void {
    try {
      const accountCatalogs: Record<string, AccountCatalogEntry> = {}
      for (const [id, entry] of this.accountCatalogs) {
        accountCatalogs[id] = cloneAccountEntry(entry)
      }
      writeFileSync(this.cachePath, `${JSON.stringify({
        // Persist the advertised set, not the narrowed one: a later widen of
        // the allowlist must be able to restore families the CLI reported.
        models: this.advertised,
        efforts: this.efforts,
        byModel: Object.fromEntries(this.byModel),
        maxTokens: Object.fromEntries(this.maxTokens),
        ...(Object.keys(accountCatalogs).length > 0 ? { accountCatalogs } : {}),
      }, null, 2)}\n`)
    } catch (_cacheWrite) {
      // The cache only speeds up the next cold start.
    }
  }

  private load(): CatalogModel[] | undefined {
    if (!existsSync(this.cachePath)) return undefined
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as {
        models?: CatalogModel[]
        efforts?: string[]
        byModel?: Record<string, string[]>
        maxTokens?: Record<string, number>
        accountCatalogs?: Record<string, unknown>
      }
      if (Array.isArray(parsed.efforts)) {
        const efforts = parsed.efforts.filter((v): v is Effort => (EFFORTS as readonly string[]).includes(v))
        if (efforts.length > 0) this.efforts = efforts
      }
      if (parsed.byModel !== null && typeof parsed.byModel === 'object') {
        for (const [id, values] of Object.entries(parsed.byModel)) {
          if (!Array.isArray(values)) continue
          const efforts = values.filter((v): v is Effort => (EFFORTS as readonly string[]).includes(v))
          this.byModel.set(id, efforts)
        }
      }
      if (parsed.maxTokens !== null && typeof parsed.maxTokens === 'object') {
        for (const [id, tokens] of Object.entries(parsed.maxTokens)) {
          if (typeof tokens === 'number' && tokens > 0) this.maxTokens.set(id, tokens)
        }
      }
      if (parsed.accountCatalogs !== null && typeof parsed.accountCatalogs === 'object' && !Array.isArray(parsed.accountCatalogs)) {
        for (const [accountId, rawEntry] of Object.entries(parsed.accountCatalogs)) {
          if (accountId.trim().length === 0) continue
          const normalized = normalizeAccountEntry(rawEntry)
          if (normalized !== undefined) this.accountCatalogs.set(accountId, normalized)
        }
      }
      for (const id of [...this.byModel.keys()]) {
        const match = FIXED_EFFORT.exec(id)
        if (match === null) continue
        const stem = id.slice(0, -match[0].length)
        const effort = match[1] as Effort
        const stemEfforts = this.byModel.get(stem)
        if (stemEfforts === undefined || stemEfforts.length === 0) continue
        if (!stemEfforts.includes(effort)) {
          this.byModel.set(stem, EFFORTS.filter(e => stemEfforts.includes(e) || e === effort))
        }
        this.byModel.delete(id)
        const splitMax = this.maxTokens.get(id)
        if (splitMax !== undefined) {
          this.maxTokens.set(stem, Math.max(this.maxTokens.get(stem) ?? 0, splitMax))
          this.maxTokens.delete(id)
        }
      }
      const models = Array.isArray(parsed.models)
        ? parsed.models.filter(m => typeof m?.id === 'string' && typeof m?.name === 'string')
        : []
      return models.length > 0 ? models : undefined
    } catch (_cacheRead) {
      // A corrupt cache falls back to the built-in families.
      return undefined
    }
  }
}

function normalizeAccountEntry(raw: unknown): AccountCatalogEntry | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as {
    models?: unknown
    effortsByModel?: unknown
    maxTokensByModel?: unknown
  }
  if (!Array.isArray(record.models)) return undefined
  const models: CatalogModel[] = []
  const seen = new Set<string>()
  for (const item of record.models) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const id = (item as { id?: unknown }).id
    const name = (item as { name?: unknown }).name
    if (typeof id !== 'string' || id.trim().length === 0 || seen.has(id)) continue
    seen.add(id)
    models.push({ id, name: typeof name === 'string' && name.length > 0 ? name : id })
  }
  if (models.length === 0) return undefined
  let effortsByModel: Record<string, Effort[]> | undefined
  if (record.effortsByModel !== null && typeof record.effortsByModel === 'object' && !Array.isArray(record.effortsByModel)) {
    const out: Record<string, Effort[]> = {}
    for (const [id, values] of Object.entries(record.effortsByModel as Record<string, unknown>)) {
      if (!Array.isArray(values)) continue
      out[id] = EFFORTS.filter(e => values.includes(e))
    }
    if (Object.keys(out).length > 0) effortsByModel = out
  }
  let maxTokensByModel: Record<string, number> | undefined
  if (record.maxTokensByModel !== null && typeof record.maxTokensByModel === 'object' && !Array.isArray(record.maxTokensByModel)) {
    const out: Record<string, number> = {}
    for (const [id, tokens] of Object.entries(record.maxTokensByModel as Record<string, unknown>)) {
      if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) out[id] = tokens
    }
    if (Object.keys(out).length > 0) maxTokensByModel = out
  }
  return {
    models,
    ...(effortsByModel !== undefined ? { effortsByModel } : {}),
    ...(maxTokensByModel !== undefined ? { maxTokensByModel } : {}),
  }
}

function cloneAccountEntry(entry: AccountCatalogEntry): AccountCatalogEntry {
  const effortsByModel: Record<string, Effort[]> | undefined = entry.effortsByModel === undefined
    ? undefined
    : Object.fromEntries(Object.entries(entry.effortsByModel).map(([id, list]) => [id, [...list]]))
  const maxTokensByModel: Record<string, number> | undefined = entry.maxTokensByModel === undefined
    ? undefined
    : { ...entry.maxTokensByModel }
  return {
    models: entry.models.map(m => ({ ...m })),
    ...(effortsByModel !== undefined ? { effortsByModel } : {}),
    ...(maxTokensByModel !== undefined ? { maxTokensByModel } : {}),
  }
}
