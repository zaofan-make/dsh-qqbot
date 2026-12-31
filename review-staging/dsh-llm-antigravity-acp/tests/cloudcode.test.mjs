// Unit tests for Cloud Code PA tier resolution, Argon eligibility, regional /
// student Pro Claude 4.6 vs 5.5 inventories, and Pro independent Argon weekly buckets.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkArgonEligibility,
  deriveAccountModels,
  inspectCloudCodeAccount,
  normalizeCloudCodeQuotaGroups,
  normalizeSubscriptionTier,
  parseLoadCodeAssist,
  parseStoredOAuthCredential,
  readAccountOAuthCredential,
} from '../lib/cloudcode.js'
import { PassThrough } from 'node:stream'
import { readCachedPlan, writeCachedPlan } from '../lib/plan-cache.js'
import { groupForModel, parseUsage } from '../lib/quota.js'
import { AcpProcess } from '../lib/acp-process.js'
import { apply as applyAntigravity } from '../lib/index.js'
import { McpBridge } from '../lib/mcp-bridge.js'
import { RunFingerprintCache } from '../lib/run-fingerprint.js'
import { slotDeniesModel, slotDisablesModel } from '../lib/slots.js'

test('normalizeSubscriptionTier and parseLoadCodeAssist prioritize paidTier and never guess PRO from unknown strings', () => {
  assert.equal(normalizeSubscriptionTier('g1-ultra-tier'), 'ULTRA')
  assert.equal(normalizeSubscriptionTier('GOOGLE_ONE_HELIUM'), 'ULTRA')
  assert.equal(normalizeSubscriptionTier('g1-pro-tier'), 'PRO')
  assert.equal(normalizeSubscriptionTier('Google AI Pro'), 'PRO')
  assert.equal(normalizeSubscriptionTier('free-tier'), 'FREE')
  assert.equal(normalizeSubscriptionTier('Antigravity Starter Quota'), 'FREE')
  assert.equal(normalizeSubscriptionTier('standard-tier'), 'ENTERPRISE')
  assert.equal(normalizeSubscriptionTier('GCP_ENTERPRISE_TIER'), 'ENTERPRISE')
  assert.equal(normalizeSubscriptionTier('unrecognized-tier'), 'FREE')
  assert.equal(normalizeSubscriptionTier(undefined), 'FREE')

  const ultra = parseLoadCodeAssist({
    cloudaicompanionProject: 'aicode-consumers',
    currentTier: { id: 'free-tier', name: 'Antigravity' },
    paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
  })
  assert.deepEqual(ultra, {
    projectId: 'aicode-consumers',
    subscriptionTier: 'ULTRA',
    subscriptionName: 'Google AI Ultra',
  })

  const pro = parseLoadCodeAssist({
    cloudaicompanionProject: 'aicode-consumers',
    currentTier: { id: 'free-tier', name: 'Antigravity' },
    paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
  })
  assert.deepEqual(pro, {
    projectId: 'aicode-consumers',
    subscriptionTier: 'PRO',
    subscriptionName: 'Google AI Pro',
  })

  const free = parseLoadCodeAssist({
    currentTier: { id: 'free-tier', name: 'Antigravity Starter Quota' },
  })
  assert.equal(free.subscriptionTier, 'FREE')
})

test('Ultra account shares Gemini pool with Carbon + Argon and exposes Claude 5.5 + Argon', () => {
  const summaryGroups = [
    {
      displayName: 'Gemini Models',
      description: '',
      buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.82, resetTime: '2026-11-14T02:58:38Z' },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.85, resetTime: '2026-11-08T11:50:30Z' },
      ],
    },
    {
      displayName: 'Claude and GPT models',
      description: '',
      buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0, resetTime: '2026-11-10T00:57:18Z' },
        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, resetTime: '2026-11-08T15:08:04Z' },
      ],
    },
  ]
  const fetchAvailable = {
    agentModelSorts: [{
      displayName: 'Recommended',
      groups: [{
        modelIds: [
          'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low',
          'gemini-4-argon-medium', 'gemini-4-argon-high', 'gemini-4-argon-low',
          'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
          'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
          'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
          'gpt-oss-120b-medium',
        ],
      }],
    }],
    models: {
      'gemini-4-carbon-medium': { displayName: 'Gemini 4 Carbon (Medium)', maxTokens: 1048576 },
      'gemini-4-carbon-high': { displayName: 'Gemini 4 Carbon (High)', maxTokens: 1048576 },
      'gemini-4-carbon-low': { displayName: 'Gemini 4 Carbon (Low)', maxTokens: 1048576 },
      'gemini-4-argon-medium': { displayName: 'Gemini 4 Argon (Medium)', maxTokens: 1048576 },
      'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)', maxTokens: 1048576 },
      'gemini-4-argon-low': { displayName: 'Gemini 4 Argon (Low)', maxTokens: 1048576 },
      'gemini-3.8-flash-high': { displayName: 'Gemini 3.8 Flash (High)', maxTokens: 1048576 },
      'gemini-3.8-flash-medium': { displayName: 'Gemini 3.8 Flash (Medium)', maxTokens: 1048576 },
      'gemini-3.8-flash-low': { displayName: 'Gemini 3.8 Flash (Low)', maxTokens: 1048576 },
      'claude-opus-5-5-low': { displayName: 'Claude Opus 5.5 (Low)', maxTokens: 1000000 },
      'claude-opus-5-5-medium': { displayName: 'Claude Opus 5.5 (Medium)', maxTokens: 1000000 },
      'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', maxTokens: 1000000 },
      'claude-sonnet-5-5-low': { displayName: 'Claude Sonnet 5.5 (Low)', maxTokens: 1000000 },
      'claude-sonnet-5-5-medium': { displayName: 'Claude Sonnet 5.5 (Medium)', maxTokens: 1000000 },
      'claude-sonnet-5-5-high': { displayName: 'Claude Sonnet 5.5 (High)', maxTokens: 1000000 },
      'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B (Medium)', maxTokens: 131072 },
    },
  }

  const derived = deriveAccountModels(fetchAvailable, summaryGroups, 'ULTRA')
  assert.equal(derived.argonEligible, true)
  assert.deepEqual(derived.models.map(m => m.id), [
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-3.8-flash',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'gpt-oss-120b-medium',
  ])
  assert.deepEqual(derived.effortsByModel['gemini-4-carbon'], ['low', 'medium', 'high'])
  assert.deepEqual(derived.effortsByModel['gemini-4-argon'], ['low', 'medium', 'high'])
  assert.deepEqual(derived.effortsByModel['gpt-oss-120b-medium'], [])
  assert.equal(derived.maxTokensByModel['gemini-4-carbon'], 1048576)

  const normalized = normalizeCloudCodeQuotaGroups(summaryGroups, derived.models, derived.rawModels, 'ULTRA', derived.argonEligible)
  assert.equal(normalized.argonSharedWithGemini, true)
  assert.equal(normalized.groups.length, 2)
  assert.equal(normalized.groups[0].name, 'Gemini 4 Carbon / Argon / 3.8')
  assert.equal(normalized.groups[1].name, 'Claude 5.5 / GPT')
  assert.equal(normalized.groups[1].buckets.find(b => b.id === '3p-5h').disabled, true, 'exhausted 3p-weekly disables 3p-5h')
  assert.equal(groupForModel(normalized.groups, 'gemini-4-carbon').name, 'Gemini 4 Carbon / Argon / 3.8')
  assert.equal(groupForModel(normalized.groups, 'gemini-4-argon').name, 'Gemini 4 Carbon / Argon / 3.8')
})

test('Standard Pro account with dedicated Argon weekly bucket keeps Argon separate from Gemini 3.8', () => {
  const summaryGroups = [
    {
      displayName: 'Gemini Models',
      description: '',
      buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.9, resetTime: '2026-11-14T00:00:00Z' },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.78, resetTime: '2026-11-08T12:00:00Z' },
      ],
    },
    {
      displayName: 'Gemini 4 Argon',
      description: 'Pro Argon weekly cap',
      buckets: [
        { id: 'gemini-argon-wtu-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.41, resetTime: '2026-11-14T00:00:00Z' },
      ],
    },
    {
      displayName: 'Claude and GPT models',
      description: '',
      buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.65, resetTime: '2026-11-14T00:00:00Z' },
        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.88, resetTime: '2026-11-08T12:00:00Z' },
      ],
    },
  ]
  const fetchAvailable = {
    agentModelSorts: [{
      groups: [{
        modelIds: [
          'gemini-4-argon-high', 'gemini-4-argon-medium', 'gemini-4-argon-low',
          'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
          'claude-opus-5-5-high', 'claude-opus-5-5-medium', 'claude-opus-5-5-low',
          'gpt-oss-120b-medium',
        ],
      }],
    }],
    models: {
      'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)', maxTokens: 1048576 },
      'gemini-3.8-flash-high': { displayName: 'Gemini 3.8 Flash (High)', maxTokens: 1048576 },
      'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', maxTokens: 1000000 },
      'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B (Medium)', maxTokens: 131072 },
    },
  }

  const derived = deriveAccountModels(fetchAvailable, summaryGroups, 'PRO')
  assert.equal(derived.argonEligible, true)
  const normalized = normalizeCloudCodeQuotaGroups(summaryGroups, derived.models, derived.rawModels, 'PRO', derived.argonEligible)
  assert.equal(normalized.argonSharedWithGemini, false)
  assert.deepEqual(normalized.groups.map(g => ({ kind: g.kind, name: g.name })), [
    { kind: 'gemini', name: 'Gemini 3.8 Flash' },
    { kind: 'argon', name: 'Gemini 4 Argon' },
    { kind: 'claude', name: 'Claude 5.5 / GPT' },
  ])
  assert.equal(groupForModel(normalized.groups, 'gemini-4-argon').kind, 'argon')
  assert.equal(groupForModel(normalized.groups, 'gemini-4-argon').buckets[0].remainingFraction, 0.41)
  assert.equal(groupForModel(normalized.groups, 'gemini-3.8-flash').kind, 'gemini')
  assert.equal(groupForModel(normalized.groups, 'gemini-3.8-flash').buckets[0].remainingFraction, 0.9)
})

test('Jio / Student Pro account without Carbon or Argon reports Claude 4.6 and marks both disabled', () => {
  const summaryGroups = [
    {
      displayName: 'Gemini Models',
      description: '',
      buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.998, resetTime: '2026-11-14T03:04:13Z' },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, resetTime: '2026-11-08T15:08:11Z' },
      ],
    },
    {
      displayName: 'Claude and GPT models',
      description: '',
      buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1, resetTime: '2026-11-15T10:08:11Z' },
        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, resetTime: '2026-11-08T15:08:11Z' },
      ],
    },
  ]
  const fetchAvailable = {
    agentModelSorts: [{
      displayName: 'Recommended',
      groups: [{
        modelIds: [
          'gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low',
          'claude-sonnet-4-6',
          'claude-opus-4-6-thinking',
          'gpt-oss-120b-medium',
          'gemini-4-argon-disabled',
          'gemini-4-carbon-disabled',
        ],
      }],
    }],
    models: {
      'gemini-3.8-flash-high': { displayName: 'Gemini 3.8 Flash (High)', maxTokens: 1048576 },
      'gemini-3.8-flash-medium': { displayName: 'Gemini 3.8 Flash (Medium)', maxTokens: 1048576 },
      'gemini-3.8-flash-low': { displayName: 'Gemini 3.8 Flash (Low)', maxTokens: 1048576 },
      'claude-sonnet-4-6': { displayName: 'Claude Sonnet 4.6 (Thinking)', maxTokens: 250000 },
      'claude-opus-4-6-thinking': { displayName: 'Claude Opus 4.6 (Thinking)', maxTokens: 250000 },
      'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B (Medium)', maxTokens: 131072 },
      'gemini-4-argon-disabled': { displayName: 'Gemini 4 Argon', disabled: true, maxTokens: 1048576 },
      'gemini-4-carbon-disabled': { displayName: 'Gemini 4 Carbon', disabled: true, maxTokens: 1048576 },
    },
  }

  assert.equal(checkArgonEligibility(summaryGroups, [], 'PRO'), false)
  const derived = deriveAccountModels(fetchAvailable, summaryGroups, 'PRO')
  assert.equal(derived.argonEligible, false)
  assert.deepEqual(derived.disabledModels, ['gemini-4-argon', 'gemini-4-carbon'])
  assert.deepEqual(derived.models.map(m => m.id), [
    'gemini-3.8-flash',
    'claude-sonnet-4-6',
    'claude-opus-4-6-thinking',
    'gpt-oss-120b-medium',
  ])
  assert.deepEqual(derived.effortsByModel['claude-opus-4-6-thinking'], [])
  assert.equal(derived.maxTokensByModel['claude-opus-4-6-thinking'], 250000)

  const normalized = normalizeCloudCodeQuotaGroups(summaryGroups, derived.models, derived.rawModels, 'PRO', derived.argonEligible)
  assert.deepEqual(normalized.groups.map(g => ({ kind: g.kind, name: g.name })), [
    { kind: 'gemini', name: 'Gemini 3.8 Flash' },
    { kind: 'claude', name: 'Claude 4.6 / GPT' },
  ])
})

test('inspectCloudCodeAccount refreshes expired OAuth tokens and falls back from Daily to Sandbox', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cloudcode-'))
  const appDir = join(root, 'agy')
  mkdirSync(appDir, { recursive: true })
  writeFileSync(join(appDir, 'antigravity-oauth-token'), JSON.stringify({
    id_token_email: 'student@example.edu',
    token: {
      access_token: 'expired-tok',
      refresh_token: 'refresh-tok',
      expiry: new Date(Date.now() - 60_000).toISOString(),
    },
  }))
  const layout = {
    id: 'acc-1',
    label: '',
    root,
    declaredHome: '',
    homeDir: join(root, 'home'),
    geminiDir: root,
    appDir,
    workspace: join(root, 'ws'),
    logFile: join(root, 'acp.log'),
    env: {},
    contextWindow: 0,
    visibleModels: [],
    enabled: true,
    system: false,
  }

  const seenUrls = []
  const seenAuth = []
  const renewals = []
  const accountEnv = { HOME: layout.homeDir }
  const result = await inspectCloudCodeAccount({
    layout,
    platform: 'linux',
    binary: 'fixture-agy',
    env: accountEnv,
    runCommand: async (args, timeout, env) => {
      renewals.push({ args, timeout, env })
      writeFileSync(join(appDir, 'antigravity-oauth-token'), JSON.stringify({
        id_token_email: 'student@example.edu', token: { access_token: 'fresh-tok' },
      }))
      return { code: 0, stdout: '', stderr: '' }
    },
    transport: async (url, headers) => {
      seenUrls.push(url)
      seenAuth.push(headers.authorization)
      if (url.startsWith('https://daily-cloudcode-pa.googleapis.com')) {
        return { status: 503, body: 'unavailable' }
      }
      if (url.endsWith(':loadCodeAssist')) {
        return { status: 200, body: { cloudaicompanionProject: 'proj-1', paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } }
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return {
          status: 200,
          body: {
            groups: [{
              displayName: 'Gemini Models',
              buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-11-15T00:00:00Z' }],
            }],
          },
        }
      }
      if (url.endsWith(':fetchAvailableModels')) {
        return {
          status: 200,
          body: {
            agentModelSorts: [{ groups: [{ modelIds: ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium'] }] }],
            models: {
              'gemini-3.8-flash-high': { displayName: 'Gemini 3.8 Flash (High)', maxTokens: 1048576 },
              'gemini-3.8-flash-medium': { displayName: 'Gemini 3.8 Flash (Medium)', maxTokens: 1048576 },
            },
          },
        }
      }
      throw new Error(`unexpected ${url}`)
    },
  })

  assert.ok(result)
  assert.equal(result.subscriptionTier, 'PRO')
  assert.equal(result.subscriptionName, 'Google AI Pro')
  assert.deepEqual(renewals, [{ args: ['fixture-agy', '-p', '/usage', '--output-format', 'json'], timeout: 45000, env: accountEnv }])
  assert.ok(seenUrls.every(url => !url.includes('oauth2.googleapis.com')))
  assert.ok(seenAuth.every(a => a === 'Bearer fresh-tok'))
  assert.ok(seenUrls.some(u => u.startsWith('https://daily-cloudcode-pa.sandbox.googleapis.com')))
  assert.deepEqual(result.models.map(m => m.id), ['gemini-3.8-flash'])
})

test('parseStoredOAuthCredential unwraps go-keyring-base64 with a nested token, and the reader falls back to the token file', async () => {
  const blob = `go-keyring-base64:${Buffer.from(JSON.stringify({
    id_token_email: 'nested@example.com',
    token: { access_token: ' acc ', refresh_token: 'ref', expiry: '2026-11-09T00:00:00Z' },
  })).toString('base64')}\n`
  assert.deepEqual(parseStoredOAuthCredential(blob), {
    accessToken: 'acc',
    refreshToken: 'ref',
    expiryMs: Date.parse('2026-11-09T00:00:00Z'),
    email: 'nested@example.com',
  })
  assert.equal(parseStoredOAuthCredential(''), undefined)
  assert.equal(parseStoredOAuthCredential(JSON.stringify({ token: { access_token: '' } })), undefined)

  const root = mkdtempSync(join(tmpdir(), 'agy-cloudcode-'))
  const appDir = join(root, 'agy')
  mkdirSync(appDir, { recursive: true })
  writeFileSync(join(appDir, 'antigravity-oauth-token'), JSON.stringify({ access_token: 'file-tok' }))
  const stored = await readAccountOAuthCredential(
    { system: false, homeDir: join(root, 'home'), appDir },
    async () => ({ code: 0, stdout: 'not json', stderr: '' }),
    'darwin',
  )
  assert.ok(stored)
  assert.equal(stored.accessToken, 'file-tok')
})

test('RunFingerprintCache invalidates binary digest on file update and never caches missing binaries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-fp-'))
  const binPath = join(root, 'agy')
  const cache = new RunFingerprintCache()

  assert.equal(await cache.binaryDigest(binPath), undefined)
  writeFileSync(binPath, 'build-v1')
  const first = await cache.binaryDigest(binPath)
  assert.match(first ?? '', /^[0-9a-f]{12}$/)

  writeFileSync(binPath, 'build-v2-updated-payload')
  const second = await cache.binaryDigest(binPath)
  assert.match(second ?? '', /^[0-9a-f]{12}$/)
  assert.notEqual(second, first)
  assert.match(cache.pluginDigest(), /^[0-9a-f]{12}$/)
})

test('inspectCloudCodeAccount isolates unhealthy host state per unhealthyHosts map instance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cc-iso-'))
  const appDir = join(root, 'agy')
  mkdirSync(appDir, { recursive: true })
  writeFileSync(join(appDir, 'antigravity-oauth-token'), JSON.stringify({ access_token: 'iso-tok' }))
  const layout = {
    id: 'acc-iso',
    label: '',
    root,
    declaredHome: '',
    homeDir: join(root, 'home'),
    geminiDir: root,
    appDir,
    workspace: join(root, 'ws'),
    logFile: join(root, 'acp.log'),
    env: {},
    contextWindow: 0,
    visibleModels: [],
    enabled: true,
    system: false,
  }
  const mapA = new Map()
  await inspectCloudCodeAccount({
    layout,
    platform: 'linux',
    unhealthyHosts: mapA,
    runCommand: async () => ({ code: 1, stdout: '', stderr: '' }),
    transport: async (url) => {
      if (url.startsWith('https://daily-cloudcode-pa.googleapis.com')) return { status: 503, body: 'down' }
      if (url.endsWith(':loadCodeAssist')) return { status: 200, body: { cloudaicompanionProject: 'p1' } }
      return { status: 200, body: { groups: [], models: {} } }
    },
  })
  assert.equal(mapA.has('https://daily-cloudcode-pa.googleapis.com'), true)

  const seenFirstHostB = []
  const mapB = new Map()
  await inspectCloudCodeAccount({
    layout,
    platform: 'linux',
    unhealthyHosts: mapB,
    runCommand: async () => ({ code: 1, stdout: '', stderr: '' }),
    transport: async (url) => {
      seenFirstHostB.push(url)
      if (url.endsWith(':loadCodeAssist')) return { status: 200, body: { cloudaicompanionProject: 'p1' } }
      return { status: 200, body: { groups: [], models: {} } }
    },
  })
  assert.ok(seenFirstHostB[0].startsWith('https://daily-cloudcode-pa.googleapis.com'))
})

test('McpBridge deduplicates concurrent start() calls and prevents resurrection after close()', async () => {
  const bridge = new McpBridge({ listTools: () => [], callTool: async () => ({ content: [] }) }, { keepAliveMs: 5_000 })
  await Promise.all([bridge.start(), bridge.start(), bridge.start()])
  assert.equal(bridge.listening, true)
  const firstUrl = bridge.url
  await bridge.start()
  assert.equal(bridge.url, firstUrl)
  await bridge.close()
  assert.equal(bridge.listening, false)
  await assert.rejects(() => bridge.start(), /closed/)

  // Closing mid-start never leaves a bound listener behind.
  const racingBridge = new McpBridge({ listTools: () => [], callTool: async () => ({ content: [] }) }, { keepAliveMs: 5_000 })
  const pendingStart = racingBridge.start()
  await racingBridge.close()
  await assert.rejects(() => pendingStart, /closed/)
  assert.equal(racingBridge.listening, false)
})

test('AcpProcess.stop() awaits child exit and apply() withdraws adapter and remote before runtime disposal', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let releaseChildExit
  let childExited = false
  const exited = new Promise((resolve) => {
    releaseChildExit = () => {
      childExited = true
      resolve({ code: 0, signal: null })
    }
  })

  stdin.on('data', (chunk) => {
    const line = chunk.toString('utf8').trim()
    if (!line) return
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`)
    }
  })

  const proc = new AcpProcess({
    argv: ['fake-agy', 'acp'],
    cwd: tmpdir(),
    spawn: () => ({
      stdin,
      stdout,
      exited,
      terminate() {
        setTimeout(() => releaseChildExit(), 35)
      },
      stderrTail: () => '',
    }),
    clientName: 'dsh-test',
    clientVersion: '1.0.0',
  })
  await proc.start(5_000)
  const stopPromise = proc.stop(2_000)
  assert.equal(childExited, false, 'stop() must remain pending until the child exits')
  await stopPromise
  assert.equal(childExited, true)

  const order = []
  const disposers = []
  const ctx = {
    fiber: {},
    logger: { info() {}, warn() {} },
    emit() {},
    get(key) {
      if (key === 'subprocess') {
        return {
          spawn: () => ({
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            done: Promise.resolve({ exitCode: 0, signal: null }),
            terminate() {},
            collected: {},
          }),
        }
      }
      return undefined
    },
    llm: {
      registerConfigurableProviders: () => () => order.push('offConfigurable'),
      registerAdapter: () => () => order.push('offAdapter'),
    },
    plugin: () => ({
      dispose: async () => {
        order.push('offRemote')
      },
    }),
    inject() {},
    effect(fn) {
      const iter = fn()
      for (const d of iter) disposers.push(d)
    },
  }
  applyAntigravity(ctx, {
    provider: 'antigravity',
    displayName: 'Antigravity',
    command: 'agy',
    home: mkdtempSync(join(tmpdir(), 'agy-apply-')),
    patchScript: '',
    autoPatch: false,
    warmup: false,
    maxLiveSessions: 4,
    idleTimeoutMs: 60_000,
    relayAfterMs: 5_000,
    contextWindow: 0,
    defaultEffort: 'high',
    longDecodeContinuations: 0,
    degradeAction: 'reanswer_truncated',
    engineMode: 'bridge',
    visibleModels: [],
    modelDisplayNames: {},
    accounts: [],
    configVersion: 2,
  })
  for (const d of disposers.reverse()) {
    await d()
  }
  assert.deepEqual(order, ['offAdapter', 'offConfigurable', 'offRemote'])
})

test('2026-12-02 Cloud Code lineup handles Hydrogen/Neon xhigh, tiered/sonar filtering, disabled Neon/Carbon/5.5, and skips synthetic Argon', () => {
  const summaryGroups = [
    {
      displayName: 'Gemini Models',
      description: 'Models within this group: Gemini 4 Hydrogen',
      buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.93, resetTime: '2026-12-09T14:16:46Z' },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.84, resetTime: '2026-12-02T19:16:46Z' },
      ],
    },
  ]
  const proFetchAvailable = {
    agentModelSorts: [{
      displayName: 'Recommended',
      groups: [{
        modelIds: [
          'gemini-4-hydrogen-high',
          'gemini-4-hydrogen-xhigh',
          'gemini-4-hydrogen-medium',
          'gemini-4-hydrogen-low',
          'gemini-4-carbon-disabled',
          'gemini-4-neon-disabled',
          'claude-opus-5-5-disabled',
          'claude-sonnet-5-5-disabled',
        ],
      }],
    }],
    models: {
      'gemini-4-hydrogen-tiered-high': { displayName: 'Gemini 4 Hydrogen (High)', maxTokens: 1048576 },
      'gemini-4-hydrogen-tiered-xhigh': { displayName: 'Gemini 4 Hydrogen (XHigh)', maxTokens: 1048576 },
      'gemini-4-hydrogen-sonar': { maxTokens: 1048576 },
      'gemini-4-hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', maxTokens: 1048576 },
      'gemini-4-hydrogen-medium': { displayName: 'Gemini 4 Hydrogen (Medium)', maxTokens: 1048576 },
      'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', maxTokens: 1048576 },
      'gemini-4-hydrogen-xhigh': { displayName: 'Gemini 4 Hydrogen (XHigh)', maxTokens: 1048576 },
      'gemini-4-carbon-disabled': { displayName: 'Gemini 4 Carbon', disabled: true, maxTokens: 1048576 },
      'gemini-4-neon-disabled': { displayName: 'Gemini 4 Neon', disabled: true, maxTokens: 1048576 },
      'claude-opus-5-5-disabled': { displayName: 'Claude Opus 5.5', disabled: true, maxTokens: 1000000 },
      'claude-sonnet-5-5-disabled': { displayName: 'Claude Sonnet 5.5', disabled: true, maxTokens: 1000000 },
    },
  }
  const proDerived = deriveAccountModels(proFetchAvailable, summaryGroups, 'PRO')
  assert.deepEqual(proDerived.models.map(m => m.id), ['gemini-4-hydrogen'])
  assert.deepEqual(proDerived.effortsByModel['gemini-4-hydrogen'], ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(proDerived.disabledModels, ['gemini-4-carbon', 'gemini-4-neon', 'claude-opus-5-5', 'claude-sonnet-5-5'])
  const proSlot = { disabledModels: proDerived.disabledModels, availableModels: proDerived.models }
  assert.equal(slotDisablesModel(proSlot, 'gemini-4-neon'), true)
  assert.equal(slotDeniesModel(proSlot, 'gemini-4-neon'), true)
  assert.equal(slotDeniesModel(proSlot, 'gemini-4-carbon'), true)
  assert.equal(slotDeniesModel(proSlot, 'claude-opus-5-5'), true)
  assert.equal(slotDeniesModel(proSlot, 'claude-sonnet-5-5'), true)
  assert.equal(slotDeniesModel(proSlot, 'gemini-4-hydrogen'), false)

  const ultraFetchAvailable = {
    agentModelSorts: [{
      groups: [{
        modelIds: [
          'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
          'gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low',
          'claude-opus-5-5-max', 'claude-opus-5-5-high', 'claude-opus-5-5-medium', 'claude-opus-5-5-low',
        ],
      }],
    }],
    models: {
      'gemini-4-hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', maxTokens: 1048576 },
      'gemini-4-hydrogen-medium': { displayName: 'Gemini 4 Hydrogen (Medium)', maxTokens: 1048576 },
      'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', maxTokens: 1048576 },
      'gemini-4-hydrogen-xhigh': { displayName: 'Gemini 4 Hydrogen (XHigh)', maxTokens: 1048576 },
      'gemini-4-neon-low': { displayName: 'Gemini 4 Neon (Low)', maxTokens: 1048576 },
      'gemini-4-neon-medium': { displayName: 'Gemini 4 Neon (Medium)', maxTokens: 1048576 },
      'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', maxTokens: 1048576 },
      'gemini-4-neon-xhigh': { displayName: 'Gemini 4 Neon (XHigh)', maxTokens: 1048576 },
      'claude-opus-5-5-low': { displayName: 'Claude Opus 5.5 (Low)', maxTokens: 1000000 },
      'claude-opus-5-5-medium': { displayName: 'Claude Opus 5.5 (Medium)', maxTokens: 1000000 },
      'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', maxTokens: 1000000 },
      'claude-opus-5-5-max': { displayName: 'Claude Opus 5.5 (Max)', maxTokens: 1000000 },
    },
  }
  const ultraDerived = deriveAccountModels(ultraFetchAvailable, summaryGroups, 'ULTRA')
  assert.deepEqual(ultraDerived.models.map(m => m.id), ['gemini-4-hydrogen', 'gemini-4-neon', 'claude-opus-5-5'])
  assert.deepEqual(ultraDerived.effortsByModel['gemini-4-hydrogen'], ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(ultraDerived.effortsByModel['gemini-4-neon'], ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(ultraDerived.effortsByModel['claude-opus-5-5'], ['low', 'medium', 'high', 'max'])
  const ultraGroups = normalizeCloudCodeQuotaGroups(summaryGroups, ultraDerived.models, ultraDerived.rawModels, 'ULTRA', ultraDerived.argonEligible)
  assert.equal(ultraGroups.groups[0].name, 'Gemini 4 Hydrogen / Neon')
})

test('Gemini Helium is a four-effort family in the shared Gemini pool, not a tier or Argon', () => {
  const efforts = ['low', 'medium', 'high', 'xhigh']
  const models = Object.fromEntries(efforts.map(e => [`gemini-helium-${e}`, { maxTokens: 1048576 }]))
  const result = deriveAccountModels({ models }, [], 'ULTRA')
  assert.deepEqual(result.models, [{ id: 'gemini-helium', name: 'Gemini Helium' }])
  assert.deepEqual(result.effortsByModel['gemini-helium'], efforts)
  const summary = [{ displayName: 'Gemini Models', buckets: [{ id: 'gemini-weekly', name: 'weekly', remainingFraction: 0.5 }] }]
  const { groups } = normalizeCloudCodeQuotaGroups(summary, result.models, result.rawModels, 'PRO', false)
  assert.equal(groups[0].name, 'Gemini Helium')
  assert.equal(groups[0].kind, 'gemini')
  assert.equal(groupForModel(groups, 'gemini-helium').kind, 'gemini')
  assert.equal(slotDisablesModel({ disabledModels: ['gemini-helium'] }, 'gemini-helium-xhigh'), true)
  assert.equal(slotDisablesModel({ disabledModels: ['gemini-helium-xhigh'] }, 'gemini-helium-high'), false)
  assert.equal(slotDisablesModel({ disabledModels: ['gemini-4-hydrogen'] }, 'gemini-helium'), false)
})

test('parseUsage surfaces agy error responses and handles empty Go null slices on SUCCESS', () => {
  assert.throws(
    () => parseUsage(JSON.stringify({ status: 'ERROR', response: 'Eligibility check failed: region unsupported' })),
    /agy \/usage failed: Eligibility check failed: region unsupported/,
  )
  assert.throws(
    () => parseUsage(JSON.stringify({ error: { message: 'token expired' } })),
    /agy \/usage failed: token expired/,
  )
  assert.throws(
    () => parseUsage(JSON.stringify({ command: { data: {} } })),
    /agy \/usage returned no quota groups/,
  )
  assert.deepEqual(
    parseUsage(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: null } } })),
    [],
  )
})

test('Google Business, Teams, Workspace, PAYG, and Enterprise tiers normalize cleanly without misclassifying as PRO or FREE', () => {
  const enterpriseTiers = [
    'ws-gemini-teams-premium-tier',
    'WS_GEMINI_TEAMS_PREMIUM_TIER',
    'Gemini Teams Premium',
    'ws-gemini-teams-standard-tier',
    'WS_GEMINI_TEAMS_STANDARD_TIER',
    'Gemini Teams Standard',
    'ws-ai-ultra-business-tier',
    'Google AI Ultra for Business',
    'agy-business-paygo-tier',
    'Workspace Pay-As-You-Go',
    'gcp-ge-paygo-tier',
    'Gemini Enterprise Pay-as-you-go',
    'gcp-ge-plus-tier',
    'gcp-ge-standard-tier',
    'gcp-ge-standard-emerging-tier',
    'gcp-ge-ultra-tier',
    'gcp-ge-edu-tier',
    'gcp-ge-edu-pro-tier',
    'gcp-ge-frontline-worker-tier',
    'gcp-ge-frontline-starter-tier',
    'ge-business-tier',
    'ge-business-trial-tier',
    'ge-business-premium-tier',
    'ge-essentials-tier',
    'ge-workspace-business-starter-tier',
    'ge-workspace-business-standard-tier',
    'ge-workspace-business-plus-tier',
    'ge-workspace-enterprise-starter-tier',
    'ge-workspace-enterprise-standard-tier',
    'ge-workspace-enterprise-plus-tier',
    'ge-workspace-ai-expanded-access-tier',
    'Google AI Expanded Access',
    'enterprise-agent-tier',
    'cs-standard-tier',
    'gcp-standard-tier',
  ]
  for (const raw of enterpriseTiers) {
    assert.equal(normalizeSubscriptionTier(raw), 'ENTERPRISE', `expected ${raw} to normalize to ENTERPRISE`)
  }
  assert.equal(normalizeSubscriptionTier('g1-plus-tier'), 'FREE')
  assert.equal(normalizeSubscriptionTier('Google AI Plus'), 'FREE')
  assert.equal(normalizeSubscriptionTier('Google AI Pro · Trial'), 'PRO')
  assert.equal(normalizeSubscriptionTier('g1-ultra-lite-tier'), 'ULTRA')

  // Real Gemini Teams Premium loadCodeAssist payload.
  const teamsPremium = parseLoadCodeAssist({
    cloudaicompanionProject: 'aicode-workspace',
    currentTier: { id: 'free-tier', name: 'Antigravity' },
    paidTier: { id: 'ws-gemini-teams-premium-tier', name: 'Gemini Teams Premium' },
  })
  assert.deepEqual(teamsPremium, {
    projectId: 'aicode-workspace',
    subscriptionTier: 'ENTERPRISE',
    subscriptionName: 'Gemini Teams Premium',
  })

  // Missing paidTier.name derives an accurate plan name from paidTier.id instead of leaking currentTier.name.
  const teamsStandardNoName = parseLoadCodeAssist({
    currentTier: { id: 'free-tier', name: 'Antigravity Starter Quota' },
    paidTier: { id: 'ws-gemini-teams-standard-tier' },
  })
  assert.deepEqual(teamsStandardNoName, {
    subscriptionTier: 'ENTERPRISE',
    subscriptionName: 'Gemini Teams Standard',
  })

  // Enterprise plans carried on currentTier preserve their specific display name.
  const enterprisePlus = parseLoadCodeAssist({
    currentTier: { id: 'gcp-ge-plus-tier', name: 'Gemini Enterprise Plus' },
  })
  assert.deepEqual(enterprisePlus, {
    subscriptionTier: 'ENTERPRISE',
    subscriptionName: 'Gemini Enterprise Plus',
  })

  const workspacePaygo = parseLoadCodeAssist({
    currentTier: { id: 'agy-business-paygo-tier', name: 'Antigravity' },
  })
  assert.deepEqual(workspacePaygo, {
    subscriptionTier: 'ENTERPRISE',
    subscriptionName: 'Workspace Pay-As-You-Go',
  })
})

test('Gemini Teams Premium handles -paygo-disabled models, bucketless usage descriptions, and legacy plan.json reconciliation', () => {
  const summaryGroups = [
    {
      displayName: 'Gemini Models',
      description: 'Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator. Contact your administrator for usage details.',
      buckets: [],
    },
    {
      displayName: 'Third-Party Models',
      description: 'Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
      buckets: [],
    },
  ]
  const fetchAvailable = {
    agentModelSorts: [{
      displayName: 'Recommended',
      groups: [{
        modelIds: [
          'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
          'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-carbon-low',
          'gemini-helium-high', 'gemini-helium-xhigh', 'gemini-helium-medium', 'gemini-helium-low',
          'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
        ],
      }],
    }],
    models: {
      'gemini-4-neon-high': { displayName: 'Gemini Neon (High)', maxTokens: 1048576 },
      'gemini-4-neon-xhigh': { displayName: 'Gemini Neon (XHigh)', maxTokens: 1048576 },
      'gemini-4-neon-medium': { displayName: 'Gemini Neon (Medium)', maxTokens: 1048576 },
      'gemini-4-neon-low': { displayName: 'Gemini Neon (Low)', maxTokens: 1048576 },
      'gemini-4-carbon-high': { displayName: 'Gemini Carbon (High)', maxTokens: 1048576 },
      'gemini-4-carbon-medium': { displayName: 'Gemini Carbon (Medium)', maxTokens: 1048576 },
      'gemini-4-carbon-low': { displayName: 'Gemini Carbon (Low)', maxTokens: 1048576 },
      'gemini-helium-high': { displayName: 'Gemini Helium (High)', maxTokens: 1048576 },
      'gemini-helium-xhigh': { displayName: 'Gemini Helium (XHigh)', maxTokens: 1048576 },
      'gemini-helium-medium': { displayName: 'Gemini Helium (Medium)', maxTokens: 1048576 },
      'gemini-helium-low': { displayName: 'Gemini Helium (Low)', maxTokens: 1048576 },
      'gemini-4-hydrogen-high': { displayName: 'Gemini Hydrogen (High)', maxTokens: 1048576 },
      'gemini-4-hydrogen-xhigh': { displayName: 'Gemini Hydrogen (XHigh)', maxTokens: 1048576 },
      'gemini-4-hydrogen-medium': { displayName: 'Gemini Hydrogen (Medium)', maxTokens: 1048576 },
      'gemini-4-hydrogen-low': { displayName: 'Gemini Hydrogen (Low)', maxTokens: 1048576 },
      'claude-opus-5-5-paygo-disabled': { displayName: 'Claude Opus 5.5', disabled: true, maxTokens: 1000000 },
      'claude-sonnet-5-5-paygo-disabled': { displayName: 'Claude Sonnet 5.5', disabled: true, maxTokens: 1000000 },
    },
  }

  const derived = deriveAccountModels(fetchAvailable, summaryGroups, 'ENTERPRISE')
  assert.deepEqual(derived.models.map(m => m.id), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen'])
  assert.deepEqual(derived.disabledModels, ['claude-opus-5-5', 'claude-sonnet-5-5'])
  const slot = { disabledModels: derived.disabledModels, availableModels: derived.models }
  assert.equal(slotDisablesModel(slot, 'claude-opus-5-5'), true)
  assert.equal(slotDisablesModel(slot, 'claude-sonnet-5-5'), true)

  const normalized = normalizeCloudCodeQuotaGroups(summaryGroups, derived.models, derived.rawModels, 'ENTERPRISE', derived.argonEligible)
  assert.equal(normalized.groups.length, 2)
  assert.equal(normalized.groups[0].kind, 'gemini')
  assert.match(normalized.groups[0].description, /draws from your quota/)
  assert.equal(normalized.groups[1].kind, 'claude')
  assert.match(normalized.groups[1].description, /Not included in base quota/)

  // CLI `agy usage --output-format json` also classifies `Third-Party Models` as kind `claude`.
  const parsedCli = parseUsage(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', description: 'Your Gemini usage draws from your quota.', buckets: [] },
          { name: 'Third-Party Models', description: 'Not included in base quota.', buckets: [] },
        ],
      },
    },
  }))
  assert.deepEqual(parsedCli.map(g => g.kind), ['gemini', 'claude'])

  // Stale plan.json written by 0.4.7 (`PRO` + `Gemini Teams Premium`) automatically reconciles to `ENTERPRISE`.
  const dir = mkdtempSync(join(tmpdir(), 'agy-plan-reconcile-'))
  writeCachedPlan(dir, { subscriptionTier: 'PRO', subscriptionName: 'Gemini Teams Premium' })
  assert.deepEqual(readCachedPlan(dir), {
    subscriptionTier: 'ENTERPRISE',
    subscriptionName: 'Gemini Teams Premium',
  })
})
