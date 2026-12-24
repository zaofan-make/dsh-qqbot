/**
 * Startup preparation: locate the official `agy` binary, verify (and when
 * allowed, apply) the local context-window unlock, and lay out the isolated
 * Antigravity home that ACP sessions use.
 *
 * The isolated home keeps the user's global Antigravity rules, skills, and
 * MCP servers out of DSH sessions and, in `bridge` mode only, installs the
 * `dsh-bridge` agent that removes every built-in tool so the agent acts only
 * through DSH tools.
 * @module dsh-llm-antigravity-acp/preflight
 */

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import type { EngineMode } from './config.ts'
import { syncOAuthToken } from './credential-files.ts'

export { syncOAuthToken }

/** Agent id installed in the isolated home. */
export const BRIDGE_AGENT = 'dsh-bridge'
/** Minimum official CLI version supporting `agy acp --process-per-session`. */
export const MIN_AGY_VERSION: readonly [number, number, number] = [1, 4, 12]
/** Default model display name pre-seeded into isolated `settings.json` files. */
export const DEFAULT_SEEDED_MODEL = 'Gemini 4 Hydrogen (High)'
/** Default context-window label aligned with `~/.gemini/antigravity-cli/settings.json`. */
export const DEFAULT_SEEDED_CONTEXT_WINDOW = '512K'
/** Conservative fallback for legacy or unrecognized CLIs, not a model capacity. */
export const LOCKED_CONTEXT_WINDOW = 256_000
/** Physical context window of the Gemini 4, Gemini 3.8, and Claude 5.5 families. */
export const UNLOCKED_CONTEXT_WINDOW = 1_048_576
/** GPT-OSS 120B keeps its own 128K-class window and is not covered by the unlock. */
export const GPT_OSS_CONTEXT_WINDOW = 131_072

/** Output of one finished helper command. */
export interface CommandOutput {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs one helper command to completion. */
export type CommandRunner = (argv: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<CommandOutput>

/** Result of the context-unlock check. */
export interface UnlockState {
  /** Official ACP compaction support is not evidence of a legacy single-message unlock. */
  status: 'official' | 'unlocked' | 'locked' | 'unknown'
  /** Whether this preflight applied the unlock. */
  applied: boolean
  /** Human-readable summary. */
  detail: string
}

/** Prepared launch facts. */
export interface PreflightResult {
  binary: string
  version: string
  home: string
  workspace: string
  logFile: string
  unlock: UnlockState
}

/** Platform and environment overrides for executable discovery tests. */
export interface ResolveBinaryOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
}

function isUsableBinary(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(candidate)
    return st.isFile() && (platform !== 'win32' || st.size > 0)
  } catch (_missingBinary) {
    return false
  }
}

function sameResolvedPath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
function splitPathDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : delimiter
  const dirs: string[] = []
  for (const part of raw.split(sep)) {
    const cleaned = part.trim().replace(/^"(.*)"$/, '$1')
    if (cleaned.length > 0) dirs.push(cleaned)
  }
  return dirs
}

/**
 * Locate the `agy` executable.
 * @param configured - configured absolute path, or empty.
 * @param options - optional platform/env overrides for testing.
 * @returns the executable path.
 */
export function resolveAgyBinary(configured: string, options: ResolveBinaryOptions = {}): string {
  const platform = options.platform ?? process.platform
  if (configured.length > 0) {
    if (!isAbsolute(configured)) throw new Error(`antigravity-acp: command must be an absolute path, got ${configured}`)
    if (!existsSync(configured)) throw new Error(`antigravity-acp: configured agy binary not found at ${configured}`)
    return configured
  }
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const exeName = platform === 'win32' ? 'agy.exe' : 'agy'
  const candidates: string[] = []
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA && env.LOCALAPPDATA.length > 0
      ? env.LOCALAPPDATA
      : join(home, 'AppData', 'Local')
    candidates.push(join(localAppData, 'agy', 'bin', 'agy.exe'))
    candidates.push(join(home, '.local', 'bin', 'agy.exe'))
  } else {
    candidates.push(join(home, '.local', 'bin', 'agy'))
  }
  for (const dir of splitPathDirs(env, platform)) {
    candidates.push(join(dir, exeName))
  }
  const found = candidates.find(candidate => isUsableBinary(candidate, platform))
  if (found === undefined) {
    throw new Error('antigravity-acp: the Antigravity CLI (agy) was not found; install it from https://antigravity.google/docs/install?tab=cli and sign in once with `agy`')
  }
  return found
}

/**
 * Locate a working Python 3 command for `agy-patch.py`, skipping Windows Store
 * zero-byte `WindowsApps\python*.exe` alias stubs.
 * @param options - optional platform/env overrides for testing.
 * @returns command argv prefix (e.g. `['D:\\Python\\python.exe']` or `['C:\\Windows\\py.exe', '-3']`).
 */
export function resolvePythonArgv(options: ResolveBinaryOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return [existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3']
  }
  const env = options.env ?? process.env
  for (const dir of splitPathDirs(env, platform)) {
    if (/[/\\]Microsoft[/\\]WindowsApps(?:[/\\]|$)/i.test(dir)) continue
    for (const name of ['python.exe', 'python3.exe']) {
      const candidate = join(dir, name)
      try {
        if (statSync(candidate).size > 0) return [candidate]
      } catch (_missingPython) {
        // Candidate does not exist in this PATH entry.
      }
    }
  }
  const sysRoot = env.SystemRoot && env.SystemRoot.length > 0 ? env.SystemRoot : 'C:\\Windows'
  const pyLauncher = join(sysRoot, 'py.exe')
  if (existsSync(pyLauncher)) return [pyLauncher, '-3']
  return ['python']
}

/** Unknown version strings never opt into a new command or block startup. */
export function agyAtLeast(version: string | undefined, minimum: readonly [number, number, number]): boolean | undefined {
  const match = /^(?:(?:antigravity(?:\s+cli)?|agy)\s+)?v?(\d+)\.(\d+)\.(\d+)(?:\s|[+-]|$)/i.exec(version?.trim() ?? '')
  if (!match) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const [minMajor, minMinor, minPatch] = minimum
  return major > minMajor
    || (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)))
}

/** Interactive sign-in channel of the official CLI. */
export type LoginChannel = 'unified' | 'legacy'

/** Whether the installed CLI supports the unified (`agy login --no-browser`) sign-in. */
export function supportsUnifiedLogin(version: string | undefined): boolean {
  return agyAtLeast(version, [1, 5, 28]) === true
}

/**
 * Arguments that start the official CLI's interactive sign-in for one channel.
 * Modern CLIs use `agy login --no-browser`; older ones fall back to `acp --login`,
 * which only supports the legacy channel.
 * @param binary - `agy` executable path.
 * @param version - CLI version text.
 * @param channel - requested login channel.
 * @returns the argv and the channel the CLI will actually sign in.
 */
export function loginArgs(
  binary: string,
  version: string | undefined,
  channel: LoginChannel = 'unified',
): { argv: string[]; channel: LoginChannel } {
  if (supportsUnifiedLogin(version)) {
    return { argv: [binary, 'login', '--no-browser'], channel }
  }
  return { argv: [binary, 'acp', '--login'], channel: 'legacy' }
}

/** Unlike print mode, the dedicated quota command never initiates interactive OAuth. */
export function usageCommand(binary: string, version: string | undefined): string[] {
  return agyAtLeast(version, [1, 5, 22])
    ? [binary, 'usage', '--json']
    : [binary, '-p', '/usage', '--output-format', 'json']
}

/** Single-process ACP gained the HTTP MCP transport used by both engines in 1.5.26. */
export function assertSupportedAgyVersion(version: string, binary: string, platform: NodeJS.Platform = process.platform): void {
  const minimum = platform === 'android' ? [1, 5, 26] as const : MIN_AGY_VERSION
  if (agyAtLeast(version, minimum) === false) {
    throw new Error(
      `antigravity-acp: Antigravity CLI ${version.trim()} at ${binary} is too old (requires >= ${minimum.join('.')}); run \`agy update\` to upgrade`,
    )
  }
}

function resolveDshHome(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  return env.DSH_HOME && env.DSH_HOME.length > 0 ? env.DSH_HOME : join(homedir(), '.dsh')
}

/**
 * Legacy default isolated home used before persistent account sandboxes moved
 * out of the cache tree.
 * @param env - optional environment override for tests.
 * @returns `$DSH_HOME/cache/antigravity-acp`, or `~/.dsh/cache/antigravity-acp`.
 */
export function legacyDefaultHome(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  return join(resolveDshHome(env), 'cache', 'antigravity-acp')
}

/**
 * Default isolated home.
 * @param env - optional environment override for tests.
 * @returns `$DSH_HOME/storages/antigravity-acp`, or `~/.dsh/storages/antigravity-acp`.
 */
export function defaultHome(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  return join(resolveDshHome(env), 'storages', 'antigravity-acp')
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch (_unreadableFile) {
    // Missing or unreadable entries are treated as absent.
    return false
  }
}

function hasRegularFile(dir: string): boolean {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (_unreadableDir) {
    // Unreadable directories carry no recoverable regular files.
    return false
  }
  for (const name of entries) {
    const entryPath = join(dir, name)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(entryPath)
    } catch (_unreadableEntry) {
      // Skip entries that vanish or cannot be stat'd.
      continue
    }
    if (st.isFile()) return true
    if (st.isDirectory() && hasRegularFile(entryPath)) return true
  }
  return false
}

const CROSS_OR_LOCKED_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'EBUSY'])

function movePath(src: string, dst: string): void {
  try {
    renameSync(src, dst)
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (!code || !CROSS_OR_LOCKED_CODES.has(code)) throw error
  }
  try {
    cpSync(src, dst, { recursive: true, verbatimSymlinks: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EACCES') throw error
    cpSync(src, dst, {
      recursive: true,
      filter: (entryPath) => {
        try {
          return !lstatSync(entryPath).isSymbolicLink()
        } catch (_vanishedEntry) {
          // Skip entries that vanish during copy.
          return false
        }
      },
    })
  }
  try {
    rmSync(src, { recursive: true, force: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error
  }
}

/**
 * Move persistent account sandboxes and catalog state from the legacy cache
 * directory into `targetHome`, ignoring wiped skeletons that hold only empty
 * directories or broken symlinks.
 * @param targetHome - destination persistent home.
 * @param legacyHome - legacy cache home to migrate from.
 * @returns whether anything moved and the list of migrated account ids.
 */
export function migrateLegacyHome(
  targetHome: string = defaultHome(),
  legacyHome: string = legacyDefaultHome(),
): { moved: boolean; accountsMoved: string[] } {
  if (sameResolvedPath(targetHome, legacyHome) || !existsSync(legacyHome) || !hasRegularFile(legacyHome)) {
    return { moved: false, accountsMoved: [] }
  }
  const accountsMoved: string[] = []
  if (!existsSync(targetHome)) {
    mkdirSync(dirname(targetHome), { recursive: true })
    movePath(legacyHome, targetHome)
    const targetAccounts = join(targetHome, 'accounts')
    if (existsSync(targetAccounts)) {
      let entries: string[]
      try {
        entries = readdirSync(targetAccounts)
      } catch (_unreadableAccounts) {
        // An unreadable target accounts directory yields no account list.
        entries = []
      }
      for (const name of entries) {
        let isDir = false
        try {
          isDir = lstatSync(join(targetAccounts, name)).isDirectory()
        } catch (_unreadableAccount) {
          // Skip entries that vanish between readdir and lstat.
          isDir = false
        }
        if (isDir) accountsMoved.push(name)
      }
    }
    return { moved: true, accountsMoved }
  }
  const legacyAccounts = join(legacyHome, 'accounts')
  const targetAccounts = join(targetHome, 'accounts')
  if (existsSync(legacyAccounts)) {
    let entries: string[]
    try {
      entries = readdirSync(legacyAccounts)
    } catch (_unreadableLegacyAccounts) {
      // Unreadable legacy accounts dir cannot be enumerated.
      entries = []
    }
    for (const name of entries) {
      const src = join(legacyAccounts, name)
      const dst = join(targetAccounts, name)
      let isDir = false
      try {
        isDir = lstatSync(src).isDirectory()
      } catch (_unreadableLegacyAccount) {
        // Skip entries that vanish between readdir and lstat.
        isDir = false
      }
      if (!isDir || !hasRegularFile(src)) continue
      if (existsSync(dst)) {
        let dstIsEmptyDir = false
        try {
          dstIsEmptyDir = lstatSync(dst).isDirectory() && !hasRegularFile(dst)
        } catch (_unreadableDst) {
          // Leave unreadable existing targets untouched.
          dstIsEmptyDir = false
        }
        if (!dstIsEmptyDir) continue
        rmSync(dst, { recursive: true, force: true })
      }
      mkdirSync(targetAccounts, { recursive: true })
      movePath(src, dst)
      accountsMoved.push(name)
    }
  }
  let movedTopLevel = false
  for (const name of ['catalog.json', 'session-index.json']) {
    const src = join(legacyHome, name)
    const dst = join(targetHome, name)
    if (!existsSync(dst) && isRegularFile(src)) {
      movePath(src, dst)
      movedTopLevel = true
    }
  }
  return { moved: accountsMoved.length > 0 || movedTopLevel, accountsMoved }
}

/**
 * Ensure the `dsh-bridge` agent directory matches the active engine mode:
 * written when `engineMode` is `'bridge'`, and removed (along with its
 * `agy/plugin_data/dsh-bridge` state) when `'native'`.
 * @param home - absolute home directory used as `--gemini-dir`.
 * @param engineMode - active ACP agent engine mode.
 */
export function syncBridgeAgent(home: string, engineMode: EngineMode): void {
  const pluginDir = join(home, 'config', 'plugins', BRIDGE_AGENT)
  const pluginDataDir = join(home, 'agy', 'plugin_data', BRIDGE_AGENT)
  if (engineMode === 'native') {
    rmSync(pluginDir, { recursive: true, force: true })
    rmSync(pluginDataDir, { recursive: true, force: true })
    return
  }
  const agentDir = join(pluginDir, 'agents')
  mkdirSync(agentDir, { recursive: true })
  writeIfChanged(join(pluginDir, 'plugin.json'), `${JSON.stringify({ name: BRIDGE_AGENT }, null, 2)}\n`)
  writeIfChanged(join(agentDir, `${BRIDGE_AGENT}.md`), [
    '---',
    `name: ${BRIDGE_AGENT}`,
    'description: "Primary-model bridge: no built-in tools, harness tools only"',
    'tools: []',
    'excludeDefaultComponents: true',
    'mainAgent: true',
    '---',
    '<identity>',
    'You are Antigravity, a powerful agentic AI coding assistant designed by the Google DeepMind team working on Advanced Agentic Coding.',
    'You are an interactive CLI tool that helps users with software engineering tasks.',
    '</identity>',
    'Follow the appended system instructions exactly. Act only through the harness tools you are given.',
    '',
  ].join('\n'))
}

/**
 * Write the isolated Antigravity home: ACP settings, the default CLI project
 * record, completed onboarding state, and the `dsh-bridge` agent in `bridge`
 * mode (or clean up any pre-existing `dsh-bridge` directories in `native` mode).
 * @param home - absolute home directory used as `--gemini-dir`.
 * @param userHome - optional user home override for file-backed token sync.
 * @param engineMode - active ACP engine mode (`'native'` by default).
 * @returns the empty workspace directory used as every session's cwd.
 */
export function prepareHome(home: string, userHome: string = homedir(), engineMode: EngineMode = 'native', env?: NodeJS.ProcessEnv): string {
  syncBridgeAgent(home, engineMode)
  const appData = join(home, 'agy')
  mkdirSync(join(appData, 'conversations'), { recursive: true })
  mkdirSync(join(home, 'antigravity', 'conversations'), { recursive: true })
  syncOAuthToken(home, userHome, false, env)
  const hostUseAiCredits = readHostUseAiCredits(userHome)
  seedHostAiCreditsConfig(join(home, 'config', 'config.json'), hostUseAiCredits)
  seedCliSettingsFile(join(appData, 'settings.json'), userHome, hostUseAiCredits)
  const defaultCliAppData = join(home, 'antigravity-cli')
  mkdirSync(defaultCliAppData, { recursive: true })
  seedCliSettingsFile(join(defaultCliAppData, 'settings.json'), userHome, hostUseAiCredits)
  seedDefaultCliProject(join(home, 'config', 'projects', `${DEFAULT_CLI_PROJECT_ID}.json`))
  seedOnboardingFile(join(appData, 'cache', 'onboarding.json'))
  seedOnboardingFile(join(defaultCliAppData, 'cache', 'onboarding.json'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  return workspace
}

/** Project id `agy` resolves for every CLI conversation that names no project. */
export const DEFAULT_CLI_PROJECT_ID = 'default-cli-project'
/** Onboarding state seeded into both isolated app-data directories. */
export const SEEDED_ONBOARDING = { consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true } as const

/**
 * Seed the default CLI project record that `agy` reads on every step; a missing
 * file logs `project_store_get_file_missing`. A valid record already on disk is
 * kept, because `agy` owns its `projectResources`.
 */
function seedDefaultCliProject(projectPath: string): void {
  if (readJson(projectPath).id === DEFAULT_CLI_PROJECT_ID) return
  mkdirSync(dirname(projectPath), { recursive: true })
  writeFileSync(projectPath, `${JSON.stringify({ id: DEFAULT_CLI_PROJECT_ID, name: 'CLI Project', projectResources: {} }, null, 2)}\n`)
}

/** Mark onboarding complete so the isolated CLI never waits on its interactive onboarding flow. */
function seedOnboardingFile(onboardingPath: string): void {
  const existing = readJson(onboardingPath)
  if (existing.consumerOnboardingComplete === true && existing.onboardingComplete === true) return
  mkdirSync(dirname(onboardingPath), { recursive: true })
  writeFileSync(onboardingPath, `${JSON.stringify({
    ...existing,
    consumerOnboardingComplete: true,
    enterpriseOnboardingComplete: typeof existing.enterpriseOnboardingComplete === 'boolean'
      ? existing.enterpriseOnboardingComplete
      : SEEDED_ONBOARDING.enterpriseOnboardingComplete,
    onboardingComplete: true,
  })}\n`)
}

function readHostUseAiCredits(userHome: string): boolean | undefined {
  const hostConfig = readJson(join(userHome, '.gemini', 'config', 'config.json'))
  const userSettings = hostConfig.userSettings
  if (userSettings !== null && typeof userSettings === 'object' && !Array.isArray(userSettings)) {
    const flag = (userSettings as Record<string, unknown>).useAiCredits
    if (typeof flag === 'boolean') return flag
  }
  return undefined
}

function seedHostAiCreditsConfig(configPath: string, useAiCredits: boolean | undefined): void {
  if (useAiCredits === undefined) return
  const existing = readJson(configPath)
  const rawSettings = existing.userSettings
  const existingSettings = rawSettings !== null && typeof rawSettings === 'object' && !Array.isArray(rawSettings)
    ? rawSettings as Record<string, unknown>
    : {}
  mkdirSync(dirname(configPath), { recursive: true })
  writeIfChanged(
    configPath,
    `${JSON.stringify({
      ...existing,
      userSettings: {
        ...existingSettings,
        useAiCredits,
      },
    }, null, 2)}\n`,
  )
}

function seedCliSettingsFile(settingsPath: string, userHome: string = homedir(), hostUseAiCredits?: boolean): void {
  const settings = readJson(settingsPath)
  const hostCliSettings = readJson(join(userHome, '.gemini', 'antigravity-cli', 'settings.json'))
  const rawModel = typeof settings.model === 'string' ? settings.model.trim() : ''
  const model = rawModel.length > 0 && rawModel !== 'Gemini 4 Argon (Medium)' && rawModel !== 'Gemini 4 Argon (High)'
    ? rawModel
    : DEFAULT_SEEDED_MODEL
  const contextWindow = typeof settings.contextWindow === 'string' && settings.contextWindow.trim().length > 0
    ? settings.contextWindow
    : DEFAULT_SEEDED_CONTEXT_WINDOW
  const useG1Credits = typeof settings.useG1Credits === 'boolean'
    ? settings.useG1Credits
    : typeof hostCliSettings.useG1Credits === 'boolean'
      ? hostCliSettings.useG1Credits
      : hostUseAiCredits
  writeIfChanged(
    settingsPath,
    `${JSON.stringify({
      ...settings,
      ...(useG1Credits !== undefined ? { useG1Credits } : {}),
      contextWindow,
      model,
      toolPermission: 'request-review',
      agentMode: '',
    }, null, 2)}\n`,
  )
}

/**
 * Check the context-window unlock and apply it when allowed.
 * @param binary - agy executable.
 * @param script - unlock script path.
 * @param apply - whether to patch a locked binary.
 * @param run - helper command runner.
 * @param options - optional platform/env overrides for testing.
 * @returns the unlock state.
 */
export async function checkUnlock(
  binary: string,
  script: string,
  apply: boolean,
  run: CommandRunner,
  options: ResolveBinaryOptions = {},
): Promise<UnlockState> {
  if (!existsSync(script)) {
    return { status: 'unknown', applied: false, detail: `unlock script not found at ${script}; the 256K default applies` }
  }
  const python = resolvePythonArgv(options)
  const dry = await run([...python, script, '--binary', binary, '--dry-run'], 120_000)
  const text = `${dry.stdout}\n${dry.stderr}`
  if (/all gates already unlocked/i.test(text)) return { status: 'unlocked', applied: false, detail: 'context gates already unlocked' }
  if (!/dry run complete/i.test(text)) {
    return { status: 'unknown', applied: false, detail: `unlock check inconclusive (exit ${dry.code ?? 'null'})` }
  }
  if (!apply) return { status: 'locked', applied: false, detail: 'binary is locked to 256K and autoPatch is off' }
  const patched = await run([...python, script, '--binary', binary, '--in-place'], 300_000)
  if (patched.code !== 0) {
    return { status: 'locked', applied: false, detail: `unlock failed (exit ${patched.code ?? 'null'}): ${patched.stderr.trim().split('\n').slice(-2).join(' ')}` }
  }
  const verify = await run([...python, script, '--binary', binary, '--dry-run'], 120_000)
  return /all gates already unlocked/i.test(`${verify.stdout}\n${verify.stderr}`)
    ? { status: 'unlocked', applied: true, detail: 'context gates unlocked by this preflight' }
    : { status: 'unknown', applied: true, detail: 'unlock applied but verification was inconclusive' }
}

/**
 * Read the agy version.
 * @param binary - agy executable.
 * @param run - helper command runner.
 * @returns the version text, or `unknown`.
 */
export async function readVersion(binary: string, run: CommandRunner): Promise<string> {
  try {
    const result = await run([binary, '--version'], 30_000)
    return (result.stdout.trim() || result.stderr.trim()).split('\n')[0] ?? 'unknown'
  } catch (_versionFailure) {
    // The version is diagnostic only.
    return 'unknown'
  }
}

/**
 * Default unlock script location.
 * @returns `~/.gemini/antigravity/tools/agy-patch.py`.
 */
export function defaultPatchScript(): string {
  return join(homedir(), '.gemini', 'antigravity', 'tools', 'agy-patch.py')
}

/**
 * Reap orphan DSH-spawned Antigravity ACP processes left with `PPID == 1`
 * under isolated DSH homes (`--gemini-dir` roots). Processes referencing
 * `~/.gemini/` or `Antigravity.app` desktop instances are never signalled.
 * @param homes - isolated home root(s) owned by this plugin.
 * @param options - optional platform and process-table overrides for unit tests.
 * @returns count of signalled orphan processes.
 */
export function reapOrphanAntigravityProcesses(
  homes: string | readonly string[],
  options?: {
    platform?: NodeJS.Platform
    listProcesses?: () => string
    killPid?: (pid: number) => void
  },
): number {
  const platform = options?.platform ?? process.platform
  if (platform === 'win32') return 0
  const rawRoots = Array.isArray(homes) ? homes : [homes]
  const roots = new Set<string>()
  for (const raw of rawRoots) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue
    const abs = resolve(raw)
    if (!abs.includes('/.gemini/') && !abs.endsWith('/.gemini')) roots.add(abs)
    try {
      const real = realpathSync(abs)
      if (!real.includes('/.gemini/') && !real.endsWith('/.gemini')) roots.add(real)
    } catch { /* directory may not exist before first run */ }
  }
  if (roots.size === 0) return 0

  let output = ''
  try {
    output = options?.listProcesses
      ? options.listProcesses()
      : execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 2_000 })
  } catch {
    return 0
  }
  const killPid = options?.killPid ?? ((pid: number) => { process.kill(pid, 'SIGTERM') })
  let reaped = 0
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const cmd = match[3] ?? ''
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || ppid !== 1) continue
    if (cmd.includes('/.gemini/') || cmd.includes('Antigravity.app') || cmd.includes('--user-data-dir=')) continue
    const looksLikeAgy = cmd.includes('agy') || cmd.includes('antigravity') || cmd.includes('language_server')
    if (!looksLikeAgy) continue
    let matchesIsolatedRoot = false
    for (const root of roots) {
      if (cmd.includes(root)) {
        matchesIsolatedRoot = true
        break
      }
    }
    if (!matchesIsolatedRoot) continue
    try {
      killPid(pid)
      reaped += 1
    } catch {
      // Process exited between ps and kill.
    }
  }
  return reaped
}

function writeIfChanged(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return
  writeFileSync(path, content)
}

function readJson(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch (_missingSettings) {
    // A missing or unreadable settings file starts empty.
    return {}
  }
}
