/**
 * Shared storage layer for an account's Antigravity login blob: the one place
 * that knows how `agy` stores credentials (`go-keyring-base64:`-prefixed
 * base64 JSON in the OS keychain, plain JSON in the active OAuth file).
 *
 * Both the account pool (which only needs the email) and the Cloud Code client
 * (which needs the whole OAuth credential) decode the same blobs, so the keychain
 * unlock, the `security` argv, the timeouts and the file fallback live here only.
 * This module deliberately imports nothing from `accounts.ts` or `cloudcode.ts`
 * so both can depend on it without a cycle.
 * @module dsh-llm-antigravity-acp/credential
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loginFiles } from './credential-files.ts'
import type { CommandRunner, LoginChannel } from './preflight.ts'

/** Prefix `agy` writes in front of the base64 JSON blob stored by `go-keyring`. */
export const GO_KEYRING_BASE64_PREFIX = 'go-keyring-base64:'

/** Layout fields the credential reader needs; structurally satisfied by `AccountLayout`. */
export interface CredentialLayout {
  /** True when the account reuses this machine's own login (no sandboxed `$HOME`). */
  system: boolean
  /** `$HOME` the keychain lookup is scoped to. */
  homeDir: string
  /** `--app-data-dir` that owns the `antigravity-oauth-token` fallback file. */
  appDir: string
  env?: NodeJS.ProcessEnv
}

/**
 * Unwrap one stored credential blob into its JSON text.
 * Supports `go-keyring-base64:<base64>` (written by `agy` via `go-keyring` on
 * macOS Keychain) and plain JSON token files; JWT payloads stay to the caller.
 * @param raw - token payload from the keychain or oauth-token file.
 * @returns the JSON text, or undefined when the blob is empty or undecodable.
 */
export function decodeStoredCredential(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (!trimmed.startsWith(GO_KEYRING_BASE64_PREFIX)) return trimmed
  try {
    return Buffer.from(trimmed.slice(GO_KEYRING_BASE64_PREFIX.length).trim(), 'base64').toString('utf8')
  } catch {
    return undefined
  }
}

/**
 * Unlock the empty-password login keychain of a sandboxed account. macOS
 * resolves the default keychain from `$HOME/Library/Keychains`, so a non-system
 * account has to be unlocked before any `security find-generic-password` lookup
 * scoped to that home can succeed. Missing keychain files and failed unlocks are
 * both ignored: the caller falls back to the token file.
 * @param layout - account layout (or any object carrying `homeDir`).
 * @param run - helper command runner.
 */
export async function unlockAccountKeychain(layout: Pick<CredentialLayout, 'homeDir'>, run: CommandRunner): Promise<void> {
  const kcPath = join(layout.homeDir, 'Library', 'Keychains', 'login.keychain-db')
  if (!existsSync(kcPath)) return
  await run(['security', 'unlock-keychain', '-p', '', kcPath], 5_000, { HOME: layout.homeDir }).catch(() => undefined)
}

/** One stored credential plus the channel and storage it was read from. */
export interface StoredCredentialRead {
  raw: string
  channel: LoginChannel
  desktop: boolean
  forced: boolean
  storage: 'keychain' | 'file'
}

function blobUnified(raw: string): boolean {
  const jsonText = decodeStoredCredential(raw)
  if (jsonText === undefined) return false
  try {
    const parsed: unknown = JSON.parse(jsonText)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      && (parsed as Record<string, unknown>).unified === true
  } catch {
    return false
  }
}

/**
 * Read one account's stored credential: the sandboxed keychain first, the
 * active token file second. A keychain blob the caller cannot use
 * (`accept` returns false) falls through to the file exactly as before.
 *
 * macOS resolves the default keychain from `$HOME/Library/Keychains`, so a
 * non-system account unlocks its own empty-password keychain first (only when
 * the file exists) and every lookup then runs with `HOME` pointing at it.
 * @param layout - account layout (or any object carrying these three fields).
 * @param run - helper command runner.
 * @param platform - host platform, injectable for tests.
 * @param accept - predicate deciding whether a raw blob is usable.
 * @returns the blob with its channel and storage, or undefined when the account is not signed in.
 */
export async function readStoredCredential(
  layout: CredentialLayout,
  run: CommandRunner,
  platform: NodeJS.Platform = process.platform,
  accept: (raw: string) => boolean = () => true,
): Promise<StoredCredentialRead | undefined> {
  const files = loginFiles(layout.appDir, layout.homeDir, layout.env)
  const channelOf = (raw: string): LoginChannel => (files.unified || blobUnified(raw) ? 'unified' : 'legacy')
  const keychain = platform === 'darwin' && !files.forced && (!files.unified || files.desktop)
  if (keychain) {
    if (!layout.system) await unlockAccountKeychain(layout, run)
    const account = files.desktop ? 'antigravity-unified' : 'antigravity'
    const argv = ['security', 'find-generic-password', '-s', 'gemini', '-a', account, '-w']
    const stored = layout.system ? await run(argv, 10_000) : await run(argv, 10_000, { HOME: layout.homeDir })
    if (stored.code === 0 && stored.stdout.trim() && accept(stored.stdout)) {
      return {
        raw: stored.stdout,
        channel: channelOf(stored.stdout),
        desktop: files.desktop,
        forced: files.forced,
        storage: 'keychain',
      }
    }
  }
  if (files.signedOut) return undefined
  const file = layout.system && keychain ? files.app : files.newest
  if (!file) return undefined
  try {
    const raw = readFileSync(file.path, 'utf8')
    if (!raw.trim() || !accept(raw)) return undefined
    return {
      raw,
      channel: channelOf(raw),
      desktop: files.desktop,
      forced: files.forced,
      storage: 'file',
    }
  } catch {
    return undefined
  }
}

/**
 * Read one account's raw stored credential: the sandboxed keychain first, the
 * active token file second. A keychain blob the caller cannot use
 * (`accept` returns false) falls through to the file exactly as before.
 * @param layout - account layout (or any object carrying these three fields).
 * @param run - helper command runner.
 * @param platform - host platform, injectable for tests.
 * @param accept - predicate deciding whether a raw blob is usable.
 * @returns the raw blob, or undefined when the account is not signed in.
 */
export async function readStoredCredentialRaw(
  layout: CredentialLayout,
  run: CommandRunner,
  platform: NodeJS.Platform = process.platform,
  accept: (raw: string) => boolean = () => true,
): Promise<string | undefined> {
  return (await readStoredCredential(layout, run, platform, accept))?.raw
}

const LEGACY_TOKEN_FILE = 'antigravity-oauth-token'
const UNIFIED_TOKEN_FILE = `${LEGACY_TOKEN_FILE}-unified`

function hasTokenFile(dir: string, name: string): boolean {
  try {
    const stat = lstatSync(join(dir, name))
    return stat.isFile() && stat.size > 0
  } catch {
    return false
  }
}

/**
 * Whether an account holds BOTH a unified and a legacy credential in its own
 * storage (token files in its sandbox, or the secondary keychain item on macOS).
 * Never throws; any unreadable store reports false.
 * @param layout - account layout.
 * @param run - helper command runner.
 * @param platform - host platform, injectable for tests.
 * @returns true when both channels have a stored credential.
 */
export async function hasDualChannelCredentials(
  layout: CredentialLayout,
  run: CommandRunner,
  platform: NodeJS.Platform = process.platform,
  known?: { channel: LoginChannel; storage?: 'keychain' | 'file' },
): Promise<boolean> {
  try {
    const files = loginFiles(layout.appDir, layout.homeDir, layout.env)
    const base = join(layout.homeDir, '.gemini')
    const dirs = [layout.appDir, join(base, 'antigravity-cli'), join(base, 'antigravity')]
    let unified = known?.channel === 'unified' || dirs.some(dir => hasTokenFile(dir, UNIFIED_TOKEN_FILE))
    let legacy = known?.channel === 'legacy' || dirs.some(dir => hasTokenFile(dir, LEGACY_TOKEN_FILE))
    if (unified && legacy) return true
    if (platform === 'darwin' && !files.forced) {
      if (!layout.system && known?.storage !== 'keychain') await unlockAccountKeychain(layout, run)
      const probe = async (account: 'antigravity' | 'antigravity-unified'): Promise<boolean> => {
        const argv = ['security', 'find-generic-password', '-s', 'gemini', '-a', account, '-w']
        const stored = layout.system ? await run(argv, 10_000) : await run(argv, 10_000, { HOME: layout.homeDir })
        return stored.code === 0 && stored.stdout.trim().length > 0
      }
      if (!unified && await probe('antigravity-unified')) unified = true
      if (!legacy && await probe('antigravity')) legacy = true
    }
    return unified && legacy
  } catch {
    return false
  }
}
