// Unit tests for Antigravity 2.40+ Unified (884 + flexible-api) & Dual-Channel auth support.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { accountEnv, loginCommand, readAccountAuthIdentity } from '../lib/accounts.js'
import {
  AuthRejectedError,
  inspectCloudCodeAccount,
  OFFICIAL_HUB_USER_AGENT,
  parseLoadCodeAssist,
  parseStoredOAuthCredential,
  readSubscriptionPlan,
  VerificationRequiredError,
} from '../lib/cloudcode.js'
import { classifyAgentNotice } from '../lib/conversation.js'
import { hasDualChannelCredentials, readStoredCredential } from '../lib/credential.js'
import { writeCachedPlan, readCachedPlan } from '../lib/plan-cache.js'
import { loginArgs, supportsUnifiedLogin } from '../lib/preflight.js'
import { QuotaReader } from '../lib/quota.js'
import { AntigravityRemote } from '../lib/remote.js'
import { AntigravityRuntime, mapError } from '../lib/runtime.js'

const LEGACY_TOKEN = 'antigravity-oauth-token'
const UNIFIED_TOKEN = 'antigravity-oauth-token-unified'
const UNIFIED_MARKER = 'antigravity-oauth-token-unified-session'

const missingCmd = async () => ({ code: 1, stdout: '', stderr: '' })

function makeFixture(t, system = false) {
  const root = mkdtempSync(join(tmpdir(), 'agy-unified-upgrade-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const homeDir = join(root, 'home')
  const geminiDir = join(root, 'gemini')
  const appDir = join(geminiDir, 'agy')
  const cliDir = join(homeDir, '.gemini', 'antigravity-cli')
  const workspace = join(root, 'workspace')
  mkdirSync(cliDir, { recursive: true })
  mkdirSync(appDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const layout = {
    id: 'acc-1',
    label: 'Account 1',
    system,
    root,
    homeDir,
    geminiDir,
    appDir,
    workspace,
    env: {},
  }
  return { root, homeDir, geminiDir, appDir, cliDir, workspace, layout }
}

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

function makeFakeLoginChild(urlLine, exitCode = 0, stderrText = '') {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdin = new PassThrough()
  let resolveExited
  const exited = new Promise((resolve) => { resolveExited = resolve })
  const received = []
  stdin.on('data', (chunk) => {
    received.push(chunk.toString('utf8'))
    if (stderrText) stderr.write(stderrText)
    stdout.end()
    stderr.end()
    resolveExited({ code: exitCode, signal: null })
  })
  if (urlLine) {
    queueMicrotask(() => { stdout.write(`${urlLine}\n`) })
  } else {
    queueMicrotask(() => {
      if (stderrText) stderr.write(stderrText)
      stdout.end()
      stderr.end()
      resolveExited({ code: exitCode, signal: null })
    })
  }
  return {
    stdout,
    stderr,
    stdin,
    exited,
    received,
    stderrTail: () => stderrText,
    terminate: () => {
      stdout.end()
      stderr.end()
      resolveExited({ code: null, signal: 'SIGTERM' })
    },
  }
}

test('supportsUnifiedLogin, loginArgs, and loginCommand route modern CLIs to agy login --no-browser', () => {
  assert.equal(supportsUnifiedLogin('Antigravity CLI 1.6.3'), true)
  assert.equal(supportsUnifiedLogin('1.5.28'), true)
  assert.equal(supportsUnifiedLogin('1.5.27'), false)
  assert.equal(supportsUnifiedLogin(undefined), false)

  assert.deepEqual(loginArgs('agy', '1.6.3', 'unified'), { argv: ['agy', 'login', '--no-browser'], channel: 'unified' })
  assert.deepEqual(loginArgs('agy', '1.6.3', 'legacy'), { argv: ['agy', 'login', '--no-browser'], channel: 'legacy' })
  assert.deepEqual(loginArgs('agy', '1.5.21', 'unified'), { argv: ['agy', 'acp', '--login'], channel: 'legacy' })

  const layout = {
    id: 'acc-1',
    system: false,
    homeDir: '/tmp/agy-home',
    geminiDir: '/tmp/agy-gemini',
    appDir: '/tmp/agy-gemini/agy',
    workspace: '/tmp/agy-ws',
    env: {},
  }
  // 3-arg call keeps legacy backward compatibility.
  assert.match(loginCommand(layout, 'agy', 'darwin'), /acp --login$/)
  // Modern 4-arg call emits login --no-browser with channel env.
  assert.equal(
    loginCommand(layout, 'agy', 'darwin', { channel: 'unified', version: '1.6.3' }),
    'HOME=/tmp/agy-home agy login --no-browser',
  )
  assert.equal(
    loginCommand(layout, 'agy', 'darwin', { channel: 'legacy', version: '1.6.3' }),
    'HOME=/tmp/agy-home AGY_UNIFIED_LOGIN=0 agy login --no-browser',
  )
  assert.equal(
    loginCommand({ ...layout, env: { AGY_UNIFIED_LOGIN: '0' } }, 'agy', 'darwin', { channel: 'unified', version: '1.6.3' }),
    'HOME=/tmp/agy-home AGY_UNIFIED_LOGIN=1 agy login --no-browser',
  )
  assert.equal(
    loginCommand(layout, 'agy', 'win32', { channel: 'legacy', version: '1.6.3' }),
    "$env:USERPROFILE='/tmp/agy-home'; $env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'; $env:AGY_UNIFIED_LOGIN='0'; & 'agy' login --no-browser",
  )
})

test('readStoredCredential, hasDualChannelCredentials, and readAccountAuthIdentity report legacy, unified, and dual-channel state', async (t) => {
  const { layout, cliDir } = makeFixture(t)
  const legacyBlob = JSON.stringify({ id_token_email: 'user@example.test', token: { access_token: 'leg-tok' } })
  const unifiedBlob = JSON.stringify({
    auth_method: 'consumer',
    unified: true,
    id_token: makeFakeJwt({ email: 'user@example.test' }),
    writer_id: 'agy-cli',
    user_tier: 'g1-pro-tier',
    token: { access_token: 'uni-tok', refresh_token: 'uni-ref' },
  })

  // Legacy only
  writeFileSync(join(cliDir, LEGACY_TOKEN), legacyBlob)
  const legId = await readAccountAuthIdentity(layout, missingCmd, 'linux')
  assert.deepEqual(legId, { email: 'user@example.test', authChannel: 'legacy', dualChannel: false })

  // Add Unified token + session marker -> switches to unified + dualChannel: true
  writeFileSync(join(cliDir, UNIFIED_TOKEN), unifiedBlob)
  writeFileSync(join(cliDir, UNIFIED_MARKER), '')
  const read = await readStoredCredential({ ...layout, env: accountEnv(layout, 'linux') }, missingCmd, 'linux')
  assert.equal(read?.channel, 'unified')
  assert.equal(read?.storage, 'file')
  const dualId = await readAccountAuthIdentity(layout, missingCmd, 'linux')
  assert.deepEqual(dualId, { email: 'user@example.test', authChannel: 'unified', dualChannel: true })

  // Verify parseStoredOAuthCredential extracts unified metadata + JWT id_token email fallback
  const parsed = parseStoredOAuthCredential(unifiedBlob, { channel: 'unified' })
  assert.deepEqual(parsed, {
    accessToken: 'uni-tok',
    refreshToken: 'uni-ref',
    email: 'user@example.test',
    unified: true,
    authMethod: 'consumer',
    writerId: 'agy-cli',
    userTier: 'g1-pro-tier',
  })

  // macOS keychain dual-channel probe skips redundant unlock & already-known channel
  const darwinCalls = []
  const darwinRun = async (argv) => {
    darwinCalls.push(argv)
    if (argv.includes('antigravity')) return { code: 0, stdout: legacyBlob, stderr: '' }
    return { code: 1, stdout: '', stderr: '' }
  }
  const hasDual = await hasDualChannelCredentials(
    { appDir: join(layout.root, 'empty-app'), homeDir: join(layout.root, 'empty-home'), system: false },
    darwinRun,
    'darwin',
    { channel: 'unified', storage: 'keychain' },
  )
  assert.equal(hasDual, true)
  assert.deepEqual(darwinCalls, [['security', 'find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']])
})

test('Cloud Code sends X-Aicode-Account-Track: consumer for Unified consumer accounts, retries once on track mismatch, and respects Workspace/GCP/Verification', async (t) => {
  assert.match(OFFICIAL_HUB_USER_AGENT, /^antigravity\/hub\/2\.42\.0\b/)

  const { layout, cliDir } = makeFixture(t)
  const unifiedConsumer = JSON.stringify({
    auth_method: 'consumer',
    unified: true,
    id_token_email: 'consumer@example.test',
    token: { access_token: 'tok-consumer', refresh_token: 'ref-consumer', expiry: '2099-01-01T00:00:00Z' },
  })
  writeFileSync(join(cliDir, UNIFIED_TOKEN), unifiedConsumer)
  writeFileSync(join(cliDir, UNIFIED_MARKER), '')

  // 1. Unified consumer sends x-aicode-account-track: consumer across loadCodeAssist + quota + models
  const seenHeaders = []
  const transport = async (url, headers) => {
    const endpoint = new URL(url).pathname
    seenHeaders.push({ endpoint, track: headers['x-aicode-account-track'] })
    if (endpoint.endsWith('loadCodeAssist')) {
      return {
        status: 200,
        body: {
          cloudaicompanionProject: 'aicode-consumers',
          paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        },
      }
    }
    if (endpoint.endsWith('retrieveUserQuotaSummary')) {
      return { status: 200, body: { quotaGroups: [] } }
    }
    return { status: 200, body: { models: {} } }
  }
  const inspected = await inspectCloudCodeAccount({
    layout,
    runCommand: missingCmd,
    platform: 'linux',
    transport,
  })
  assert.equal(inspected?.subscriptionTier, 'PRO')
  assert.deepEqual(seenHeaders, [
    { endpoint: '/v1internal:loadCodeAssist', track: 'consumer' },
    { endpoint: '/v1internal:retrieveUserQuotaSummary', track: 'consumer' },
    { endpoint: '/v1internal:fetchAvailableModels', track: 'consumer' },
  ])

  // 2. Unified account that is actually a Workspace account: retries once dropping consumer track on GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT,
  // and keeps consumer track OFF on downstream quota/models because isWorkspaceUser === true.
  const wsSeen = []
  let loadAttempt = 0
  const wsTransport = async (url, headers) => {
    const endpoint = new URL(url).pathname
    wsSeen.push({ endpoint, track: headers['x-aicode-account-track'] })
    if (endpoint.endsWith('loadCodeAssist')) {
      loadAttempt++
      if (loadAttempt === 1) {
        return { status: 403, body: { error: { status: 'PERMISSION_DENIED', message: 'GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT' } } }
      }
      return {
        status: 200,
        body: {
          cloudaicompanionProject: 'ws-proj-1',
          isWorkspaceUser: true,
          currentTier: { id: 'ws-gemini-teams-standard-tier', name: 'Gemini Teams Standard' },
        },
      }
    }
    if (endpoint.endsWith('retrieveUserQuotaSummary')) return { status: 200, body: { quotaGroups: [] } }
    return { status: 200, body: { models: {} } }
  }
  const wsInspected = await inspectCloudCodeAccount({
    layout,
    runCommand: missingCmd,
    platform: 'linux',
    transport: wsTransport,
  })
  assert.equal(wsInspected?.subscriptionTier, 'ENTERPRISE')
  assert.equal(parseLoadCodeAssist({ isWorkspaceUser: true, currentTier: { id: 'free-tier' } }).isWorkspaceUser, true)
  assert.deepEqual(wsSeen, [
    { endpoint: '/v1internal:loadCodeAssist', track: 'consumer' },
    { endpoint: '/v1internal:loadCodeAssist', track: undefined },
    { endpoint: '/v1internal:retrieveUserQuotaSummary', track: undefined },
    { endpoint: '/v1internal:fetchAvailableModels', track: undefined },
  ])

  // 3. 403 VALIDATION_REQUIRED must NEVER retry toggling track — immediately throws VerificationRequiredError
  let verifyCalls = 0
  await assert.rejects(
    readSubscriptionPlan({
      layout,
      runCommand: missingCmd,
      platform: 'linux',
      transport: async () => {
        verifyCalls++
        return {
          status: 403,
          body: {
            error: {
              message: 'Verify your account',
              details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://accounts.google.com/v3/signin' } }],
            },
          },
        }
      },
    }),
    VerificationRequiredError,
  )
  assert.equal(verifyCalls, 1)
})

test('renewOnce and QuotaReader surface unauthorized_client as AuthRejectedError / reloginRequired', async (t) => {
  const { layout, cliDir } = makeFixture(t)
  const expiredBlob = JSON.stringify({
    id_token_email: 'old@example.test',
    token: { access_token: 'stale-tok', refresh_token: 'old-10710-ref', expiry: '2020-01-01T00:00:00Z' },
  })
  writeFileSync(join(cliDir, LEGACY_TOKEN), expiredBlob)

  const rejectedRun = async () => ({
    code: 1,
    stdout: '',
    stderr: 'Error: oauth2: "unauthorized_client" "Unauthorized"',
  })
  await assert.rejects(
    inspectCloudCodeAccount({
      layout,
      runCommand: rejectedRun,
      binary: 'agy',
      version: '1.6.3',
      platform: 'linux',
      env: accountEnv(layout, 'linux'),
      transport: async () => ({ status: 401, body: {} }),
    }),
    AuthRejectedError,
  )

  const reader = new QuotaReader(() => 'agy', rejectedRun, 60_000, undefined, () => 'cli', () => '1.6.3')
  const snap = await reader.readFor(layout.id, accountEnv(layout, 'linux'), true, layout)
  assert.equal(snap.status, 'error')
  assert.equal(snap.reloginRequired, true)
  assert.equal(snap.notSignedIn, true)
})

test('mapError and streaming classifyMarkedAuth catch unauthorized_client even across split chunks', async () => {
  assert.equal(mapError(new Error('oauth2: "unauthorized_client" "Unauthorized"')).code, 'AUTH')
  assert.equal(mapError(new Error('GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT')).code, 'AUTH')
  assert.equal(mapError(new Error('UNSUPPORTED_CLIENT')).code, 'AUTH')
  assert.equal(mapError(new Error('invalid_client')).code, 'AUTH')

  // Verify chunk-by-chunk prefix holding & final AUTH classification for `⚠ oauth2: "unauthorized_client" "Unauthorized"\n`
  assert.deepEqual(classifyAgentNotice('⚠ ', false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice('⚠ oauth2:', false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice('⚠ oauth2: "unauthorized_client"', false), { kind: 'hold' })
  const verdict = classifyAgentNotice('⚠ oauth2: "unauthorized_client" "Unauthorized"\n', false)
  assert.equal(verdict.kind, 'error')
  assert.equal(verdict.code, 'AUTH')
  assert.match(verdict.message, /unauthorized_client/i)
  assert.equal(classifyAgentNotice('⚠ GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT\n', false).code, 'AUTH')
  assert.equal(classifyAgentNotice('⚠ UNSUPPORTED_CLIENT: old client\n', false).code, 'AUTH')
  // Unmarked prose mentioning unauthorized_client must NEVER fail as AUTH
  assert.deepEqual(classifyAgentNotice('The server returned unauthorized_client during testing.', true), { kind: 'emit' })
})

test('AntigravityRuntime beginLogin/completeLogin use agy login --no-browser, force refresh while pending, and upgrade same-email accounts without wiping cold plan cache', async (t) => {
  const { root } = makeFixture(t)
  const spawned = []
  const pluginHomeDir = join(root, 'plugin-home')
  const fakeBin = join(root, 'fake-agy')
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeBin, 0o755)
  const runtime = new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: fakeBin,
      home: pluginHomeDir,
      quotaSource: 'cli',
      accounts: [{ id: 'acc-1', displayName: 'Primary', home: '', enabled: true, env: {}, contextWindow: 0, system: false, visibleModels: [], priority: 1, weight: 1 }],
      contextWindow: 0,
      defaultEffort: 'high',
      autoPatch: false,
      patchScript: join(root, 'missing.py'),
      maxLiveSessions: 16,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 80,
      keepAliveMs: 1_000,
      longDecodeContinuations: 3,
      warmup: false,
      quotaTtlMs: 60_000,
      engineMode: 'bridge',
    },
    log: { info: () => {}, warn: () => {} },
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    runCommand: async (argv) => {
      if (argv[1] === '--version') return { code: 0, stdout: 'Antigravity CLI 1.6.3\n', stderr: '' }
      if (argv[0] === 'security' && (argv[1] === 'create-keychain' || argv[1] === 'unlock-keychain' || argv[1] === 'set-keychain-settings')) {
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: '' }
    },
    spawnAcp: (argv, _cwd, env) => {
      const child = makeFakeLoginChild('https://accounts.google.com/o/oauth2/v2/auth?client_id=884354919052-xxx&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fflexible-api')
      spawned.push({ argv, env, child })
      return child
    },
  })
  t.after(() => runtime.dispose())

  // Seed legacy token + cached plan BEFORE first email refresh (cold hydration must keep disk plan.json!)
  const slot = runtime.accounts().find(a => a.id === 'acc-1')
  assert.ok(slot)
  const accGeminiDir = join(pluginHomeDir, 'accounts', 'acc-1', 'gemini')
  const accCliDir = join(pluginHomeDir, 'accounts', 'acc-1', 'home', '.gemini', 'antigravity-cli')
  mkdirSync(accCliDir, { recursive: true })
  mkdirSync(accGeminiDir, { recursive: true })
  writeFileSync(join(accCliDir, LEGACY_TOKEN), JSON.stringify({ id_token_email: 'same@example.test', token: { access_token: 'leg-1' } }))
  writeCachedPlan(accGeminiDir, { subscriptionTier: 'PRO', subscriptionName: 'Google AI Pro' })

  await runtime.refreshAccountEmails({ force: true })
  assert.ok(readCachedPlan(accGeminiDir), 'cold hydration from undefined authChannel must preserve cached plan.json')
  const row = runtime.accounts().find(a => a.id === 'acc-1')
  assert.equal(row?.email, 'same@example.test')
  assert.equal(row?.authChannel, 'legacy')
  assert.equal(row?.dualChannel, undefined)

  // Start unified upgrade login
  const ticket = await runtime.beginLogin('acc-1', 'unified')
  assert.equal(ticket.channel, 'unified')
  assert.match(ticket.command, /login --no-browser$/)
  assert.deepEqual(spawned[0].argv, [fakeBin, 'login', '--no-browser'])
  assert.equal(spawned[0].env.AGY_UNIFIED_LOGIN, '1')
  assert.equal(runtime.hasPendingLogins(), true)

  // Verify AntigravityRemote.accounts() forces refresh while login is pending and detects external same-email upgrade
  writeFileSync(join(accCliDir, UNIFIED_TOKEN), JSON.stringify({
    auth_method: 'consumer',
    unified: true,
    id_token_email: 'same@example.test',
    token: { access_token: 'uni-1' },
  }))
  writeFileSync(join(accCliDir, UNIFIED_MARKER), '')

  const ctx = new Context()
  const remote = new AntigravityRemote(ctx, { runtime, saveConfig: () => {} })
  t.after(() => ctx.stop?.())
  const rows = await remote.accounts()
  const upgraded = rows.find(a => a.id === 'acc-1')
  assert.equal(upgraded?.email, 'same@example.test')
  assert.equal(upgraded?.authChannel, 'unified')
  assert.equal(upgraded?.dualChannel, true)
  assert.equal(readCachedPlan(accGeminiDir), undefined, 'same-email legacy->unified upgrade should clear stale cached plan')

  // Complete login explicitly and verify legacy option sets AGY_UNIFIED_LOGIN=0
  const finished = await runtime.completeLogin('acc-1', 'auth-code-123')
  assert.equal(finished.ok, true)
  assert.equal(finished.authChannel, 'unified')
  assert.equal(finished.dualChannel, true)
  assert.equal(runtime.hasPendingLogins(), false)

  const legacyTicket = await runtime.beginLogin('acc-1', 'legacy')
  assert.equal(legacyTicket.channel, 'legacy')
  assert.equal(spawned[1].env.AGY_UNIFIED_LOGIN, '0')
  assert.match(legacyTicket.command, /AGY_UNIFIED_LOGIN=0.*login --no-browser$/)
  runtime.cancelLogin('acc-1')
  assert.equal(runtime.hasPendingLogins(), false)
})
