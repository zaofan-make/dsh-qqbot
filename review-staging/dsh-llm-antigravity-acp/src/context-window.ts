/** Keep agy's compaction target separate from model capacity and single-message replay limits. */
import { statSync } from 'node:fs'
import {
  agyAtLeast, assertSupportedAgyVersion, checkUnlock, defaultPatchScript, readVersion, resolveAgyBinary,
  LOCKED_CONTEXT_WINDOW, UNLOCKED_CONTEXT_WINDOW, type CommandRunner, type UnlockState,
} from './preflight.ts'

export const COMPACT_ENV = 'AGY_CLI_AUTO_COMPACT_OVERRIDE'
const OFFICIAL_DEFAULT = 512_000
// Conservative plugin policy, not a claim about every model's physical capacity.
// See google-antigravity/antigravity-cli#2028: 950K can compact at 786,432.
export const OFFICIAL_LIMIT = 786_432

/** agy 1.5.32 is the first release that honors the override in ACP, not just the TUI. */
export function supportsAcpCompact(version: string): boolean {
  return agyAtLeast(version, [1, 5, 32]) === true
}

/** Parse documented decimal K/M and model-relative percentage overrides. */
export function compactTokens(value: string | undefined, capacity = UNLOCKED_CONTEXT_WINDOW): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([KM%]?)$/i.exec(value?.trim() ?? '')
  if (!match) return undefined
  const suffix = match[2]?.toUpperCase()
  const n = Number(match[1])
  if (suffix === '%' && n > 100) return undefined
  const tokens = Math.floor(suffix === '%' ? n * capacity / 100 : n * (suffix === 'M' ? 1_000_000 : suffix === 'K' ? 1000 : 1))
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
}

/** User-specified overrides are ceilings. Auto follows the CLI override when present. */
export function officialWindow(configured: number, override: string | undefined, capacity = UNLOCKED_CONTEXT_WINDOW): number {
  const env = compactTokens(override, capacity)
  return Math.min(configured || env || OFFICIAL_DEFAULT, env ?? OFFICIAL_LIMIT, OFFICIAL_LIMIT, capacity)
}

interface ProbeOptions { command: string; patchScript: string; autoPatch: boolean }
interface CliInfo { binary: string; version: string; unlock?: UnlockState; retryAtStart?: boolean }

function stamp(path: string): string {
  try {
    const stat = statSync(path, { throwIfNoEntry: false })
    return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : '-'
  } catch { return 'unavailable' }
}

/** Single flight across accounts. Resolving model metadata must never install a patch. */
export class ContextProbe {
  current: CliInfo | undefined
  private key = ''
  private running: Promise<CliInfo> | undefined
  private refreshing = false

  constructor(private readonly config: ProbeOptions, private readonly run: CommandRunner) {}

  async inspect(mode: 'metadata' | 'start' | 'refresh'): Promise<CliInfo> {
    if (this.running) {
      if (mode === 'refresh' && !this.refreshing) {
        await this.running.catch(() => undefined)
        return this.inspect('refresh')
      }
      const result = await this.running
      if (mode === 'metadata' || !result.retryAtStart) return result
      return this.inspect('start')
    }
    this.refreshing = mode === 'refresh'
    this.running = this.probe(mode).catch(error => {
      this.current = undefined
      throw error
    }).finally(() => { this.running = undefined })
    return this.running
  }

  private async probe(mode: 'metadata' | 'start' | 'refresh'): Promise<CliInfo> {
    const binary = resolveAgyBinary(this.config.command ?? '')
    const script = this.config.patchScript || defaultPatchScript()
    // A missing or inaccessible legacy script must not block an official-capable CLI.
    const binaryStamp = stamp(binary)
    const fingerprint = (legacy: boolean, revision = binaryStamp) => JSON.stringify([binary, revision,
      ...(legacy ? [script, stamp(script), this.config.autoPatch] : [])])
    const key = fingerprint(this.current?.unlock?.status !== 'official' && !!this.current)
    const cached = key === this.key ? this.current : undefined
    if (mode !== 'refresh' && cached && (!cached.retryAtStart || mode === 'metadata')) return cached
    const version = await readVersion(binary, this.run)
    assertSupportedAgyVersion(version, binary)
    const info: CliInfo = { binary, version }
    if (supportsAcpCompact(version)) {
      info.unlock = { status: 'official', applied: false, detail: 'using official ACP auto-compaction' }
    } else if (!/\b\d+\.\d+\.\d+\b/.test(version.replace(/^v/, ''))) {
      info.unlock = { status: 'unknown', applied: false, detail: `unknown CLI version; using ${LOCKED_CONTEXT_WINDOW} tokens` }
      info.retryAtStart = mode === 'metadata'
    } else {
      // Legacy binaries may already be unlocked at cold start. Metadata is read-only.
      info.unlock = await checkUnlock(binary, script, mode !== 'metadata' && this.config.autoPatch, this.run)
        .catch((): UnlockState => ({ status: 'unknown', applied: false, detail: 'legacy context check unavailable' }))
      info.retryAtStart = mode === 'metadata' && this.config.autoPatch && info.unlock.status === 'locked'
    }
    this.key = fingerprint(info.unlock?.status !== 'official', info.unlock?.applied ? stamp(binary) : binaryStamp)
    this.current = info
    return info
  }
}
