// Unit & integration tests for 7-day weekly quota warmup:
// cycle detection, model picking, persistent cooldown store, Cloud Code PA HTTP
// ping envelopes/fallbacks, runtime scheduler & manual triggers, and remote RPC.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { buildLayouts } from '../lib/accounts.js'
import {
  buildWarmupRequestEnvelope,
  isRetiredModelResponse,
  sendCloudCodeWarmupPing,
  VerificationRequiredError,
} from '../lib/cloudcode.js'
import { asWeeklyWarmupGroups, Config, current, DEFAULT_WEEKLY_WARMUP_GROUPS } from '../lib/config.js'
import { AntigravityRemote, parseConfigureRequest, parseQuotaWarmupRequest } from '../lib/remote.js'
import { AntigravityRuntime } from '../lib/runtime.js'
import {
  collectWeeklyWarmupBuckets,
  MANUAL_WARMUP_COOLDOWN_MS,
  parseResetTimeMs,
  pendingWeeklyWarmupFamilies,
  pickWarmupModelForGroup,
  WarmupHistoryStore,
  WEEKLY_WARMUP_FAILURE_COOLDOWN_MS,
  WEEKLY_WARMUP_SUCCESS_COOLDOWN_MS,
  weeklyWarmupCycleId,
} from '../lib/warmup.js'

const FIXED_NOW = Date.parse('2026-12-24T17:30:00Z')

test('parseResetTimeMs parses RFC3339, offset slash/dash, and naive UTC formats safely', () => {
  assert.equal(parseResetTimeMs(''), undefined)
  assert.equal(parseResetTimeMs('   '), undefined)
  assert.equal(parseResetTimeMs('not-a-timestamp'), undefined)
  assert.equal(parseResetTimeMs('2026-12-30T23:39:27Z'), Date.parse('2026-12-30T23:39:27Z'))
  assert.equal(parseResetTimeMs('2026/12/30 23:39:27 +0000'), Date.parse('2026-12-30T23:39:27Z'))
  assert.equal(parseResetTimeMs('2026-12-30 23:39:27'), Date.parse('2026-12-30T23:39:27Z'))
  assert.equal(parseResetTimeMs('2026/12/30 23:39'), Date.parse('2026-12-30T23:39:00Z'))
})

test('weeklyWarmupCycleId matches uninitialized, rollover, and sliding full 7d buckets without premature pings', () => {
  // Empty resetTime at 100% -> uninitialized weekly timer ('initial')
  assert.equal(weeklyWarmupCycleId('', 1.0, FIXED_NOW), 'initial')
  assert.equal(weeklyWarmupCycleId('   ', 0.9995, FIXED_NOW), 'initial')

  // Spent quota (< 99.9%) never triggers even if resetTime is empty or past
  assert.equal(weeklyWarmupCycleId('', 0.98, FIXED_NOW), undefined)
  assert.equal(weeklyWarmupCycleId('2026-12-24T17:00:00Z', 0.5, FIXED_NOW), undefined)

  // Rollover tolerance: within 60s before resetTime or already elapsed
  const inThirtySec = new Date(FIXED_NOW + 30_000).toISOString()
  assert.equal(weeklyWarmupCycleId(inThirtySec, 1.0, FIXED_NOW), String(Math.floor((FIXED_NOW + 30_000) / 1000)))
  const pastReset = new Date(FIXED_NOW - 120_000).toISOString()
  assert.equal(weeklyWarmupCycleId(pastReset, 1.0, FIXED_NOW), String(Math.floor((FIXED_NOW - 120_000) / 1000)))

  // Sliding full 7-day timestamp (now + 7d) at 1.0 -> 'sliding-full'
  const sliding7d = new Date(FIXED_NOW + 7 * 86_400_000).toISOString()
  assert.equal(weeklyWarmupCycleId(sliding7d, 1.0, FIXED_NOW), 'sliding-full')

  // Active future countdown (e.g. 5 days left) or unparseable non-empty string -> never triggers
  const active5d = new Date(FIXED_NOW + 5 * 86_400_000).toISOString()
  assert.equal(weeklyWarmupCycleId(active5d, 1.0, FIXED_NOW), undefined)
  assert.equal(weeklyWarmupCycleId('garbage-date', 1.0, FIXED_NOW), undefined)
})

test('collectWeeklyWarmupBuckets filters 5h, disabled, unentitled Argon/Claude, and respects enabledGroups', () => {
  const snapshot = {
    status: 'ok',
    updatedAt: new Date(FIXED_NOW).toISOString(),
    availableModels: [
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    ],
    disabledModels: ['gemini-4-argon'],
    groups: [
      {
        kind: 'gemini',
        name: 'Gemini Models',
        description: '',
        buckets: [
          { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.72, resetTime: '2026-12-30T23:39:27Z' },
          { id: 'gemini-5h', name: '5h', window: '5h', remainingFraction: 1.0, resetTime: '' },
        ],
      },
      {
        kind: 'argon',
        name: 'Gemini 4 Argon',
        description: '',
        buckets: [
          { id: 'gemini-argon-wtu-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 1.0, resetTime: '' },
        ],
      },
      {
        kind: 'claude',
        name: 'Claude and GPT models',
        description: '',
        buckets: [
          { id: '3p-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 1.0, resetTime: '' },
          { id: '3p-5h', name: '5h', window: '5h', remainingFraction: 1.0, resetTime: '' },
        ],
      },
    ],
  }

  const all = collectWeeklyWarmupBuckets(snapshot, ['gemini', 'argon', 'claude'], FIXED_NOW)
  assert.deepEqual(all.map(c => [c.group, c.bucket.id, c.cycleId]), [['claude', '3p-weekly', 'initial']])
  assert.deepEqual(pendingWeeklyWarmupFamilies(snapshot, ['gemini', 'argon', 'claude'], FIXED_NOW), ['claude'])
  assert.deepEqual(pendingWeeklyWarmupFamilies(snapshot, ['gemini'], FIXED_NOW), [])
})

test('pickWarmupModelForGroup selects the lightest active upstream model and never returns placeholders or disabled models', () => {
  const rawModels = [
    'gemini-4-neon-high',
    'gemini-4-neon-low',
    'gemini-3.8-flash-high',
    'gemini-3.8-flash-low',
    'gemini-3.1-flash-image',
    'gemini-4-argon-high',
    'gemini-4-argon-low',
    'claude-opus-5-5-high',
    'claude-sonnet-5-5-high',
    'claude-sonnet-5-5-low',
    'claude-sonnet-4-6-disabled',
    'gpt-oss-120b-medium',
    'gemini-flash-worker-agy',
  ]

  assert.equal(pickWarmupModelForGroup('gemini', rawModels), 'gemini-3.8-flash-low')
  assert.equal(pickWarmupModelForGroup('argon', rawModels), 'gemini-4-argon-low')
  assert.equal(pickWarmupModelForGroup('claude', rawModels), 'claude-sonnet-5-5-low')

  // Disabled argon returns undefined
  assert.equal(pickWarmupModelForGroup('argon', rawModels, { disabledModels: ['gemini-4-argon'] }), undefined)

  // Bare placeholders are rejected
  assert.equal(pickWarmupModelForGroup('claude', ['claude', 'gemini']), undefined)

  // Fallback synthesis from catalog + effortsByModel
  assert.equal(
    pickWarmupModelForGroup('gemini', [], {
      catalogModels: ['gemini-4-carbon', 'gemini-3.8-flash'],
      effortsByModel: { 'gemini-4-carbon': ['low', 'high'], 'gemini-3.8-flash': ['low', 'medium', 'high'] },
    }),
    'gemini-3.8-flash-low',
  )
})

test('WarmupHistoryStore enforces 6d success, 1h failure, 4h manual cooldowns and persists atomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-warmup-hist-'))
  try {
    const file = join(dir, 'warmup-history.json')
    const store = new WarmupHistoryStore(file)
    assert.equal(store.isWeeklyCoolingDown('user@example.com', '3p-weekly', 'initial', FIXED_NOW), false)

    // Failure cooldown: 1 hour
    store.recordWeeklyFailure('user@example.com', '3p-weekly', 'initial', FIXED_NOW)
    assert.equal(store.isWeeklyCoolingDown('user@example.com', '3p-weekly', 'initial', FIXED_NOW + 30 * 60_000), true)
    assert.equal(store.isWeeklyCoolingDown('user@example.com', '3p-weekly', 'initial', FIXED_NOW + WEEKLY_WARMUP_FAILURE_COOLDOWN_MS + 1_000), false)

    // Success cooldown: 6 days across both exact cycle key and bucket key
    store.recordWeeklySuccess('user@example.com', '3p-weekly', 'initial', 'acc-1', FIXED_NOW)
    assert.equal(store.isWeeklyCoolingDown('user@example.com', '3p-weekly', 'initial', FIXED_NOW + 5 * 86_400_000), true)
    assert.equal(store.isWeeklyCoolingDown('user@example.com', '3p-weekly', 'sliding-full', FIXED_NOW + 5 * 86_400_000), true)
    assert.equal(store.isWeeklyCoolingDown('user@example.com', '3p-weekly', 'initial', FIXED_NOW + WEEKLY_WARMUP_SUCCESS_COOLDOWN_MS + 1_000), false)
    assert.equal(store.lastWarmedAt('acc-1'), new Date(FIXED_NOW).toISOString())

    // Manual cooldown: 4 hours
    assert.equal(store.isManualCoolingDown('user@example.com', 'gemini', FIXED_NOW), false)
    store.recordManualSuccess('user@example.com', 'gemini', 'gemini-weekly', 'initial', 'acc-1', FIXED_NOW)
    assert.equal(store.isManualCoolingDown('user@example.com', 'gemini', FIXED_NOW + 2 * 3_600_000), true)
    assert.equal(store.isManualCoolingDown('user@example.com', 'gemini', FIXED_NOW + MANUAL_WARMUP_COOLDOWN_MS + 1_000), false)
    // Manual success also sets weekly bucket cooldown so auto-warmup won't double-ping
    assert.equal(store.isWeeklyCoolingDown('user@example.com', 'gemini-weekly', 'initial', FIXED_NOW + 86_400_000), true)

    // Reload from disk preserves entries
    const reloaded = new WarmupHistoryStore(file)
    assert.equal(reloaded.isWeeklyCoolingDown('user@example.com', '3p-weekly', 'initial', FIXED_NOW + 86_400_000), true)
    assert.equal(reloaded.lastWarmedAt('acc-1'), new Date(FIXED_NOW).toISOString())
    const rawJson = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(rawJson.version, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildWarmupRequestEnvelope aligns official Protobuf key order and project credit rules', () => {
  const consumer = buildWarmupRequestEnvelope('claude-sonnet-5-5-low', 'aicode-consumers')
  assert.deepEqual(Object.keys(consumer.envelope), ['project', 'requestId', 'request', 'model', 'userAgent'])
  assert.equal(consumer.envelope.project, 'aicode-consumers')
  assert.equal(consumer.envelope.userAgent, 'antigravity')
  assert.match(String(consumer.envelope.requestId), /^agent\/[0-9a-f]{16}\/\d+\/[0-9a-f]{8}\/1$/)
  assert.deepEqual(consumer.envelope.request.generationConfig, { maxOutputTokens: 1, temperature: 0 })
  assert.equal(consumer.envelope.request.contents[0].parts[0].text, 'ping')

  const gcp = buildWarmupRequestEnvelope('gemini-3.8-flash-low', 'my-gcp-project-123')
  assert.deepEqual(Object.keys(gcp.envelope), ['project', 'requestId', 'request', 'model', 'userAgent', 'enabledCreditTypes'])
  assert.deepEqual(gcp.envelope.enabledCreditTypes, ['GOOGLE_ONE_AI'])
  assert.deepEqual(gcp.envelope.request.generationConfig, { maxOutputTokens: 8, temperature: 0 })
  assert.equal(gcp.envelope.request.contents[0].parts[0].text, 'Say hi')

  const thinking = buildWarmupRequestEnvelope('claude-opus-4-6-thinking', 'aicode-consumers')
  assert.deepEqual(thinking.envelope.request.generationConfig, { temperature: 0 })

  assert.equal(isRetiredModelResponse('Model is no longer available. Please switch to newer model.'), true)
  assert.equal(isRetiredModelResponse('data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}'), false)
})

test('sendCloudCodeWarmupPing sets consumer/Claude headers, retries budget 400 & non-stream fallback, and surfaces verification 403', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-warmup-ping-'))
  try {
    const [layout] = buildLayouts({
      home: dir,
      accounts: [{ id: 'acc-1', displayName: 'One', home: '', enabled: true, env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }, contextWindow: 0, visibleModels: [] }],
    })
    const credDir = join(layout.homeDir, '.gemini', 'antigravity-cli')
    mkdirSync(credDir, { recursive: true })
    writeFileSync(join(credDir, 'antigravity-oauth-token-unified-session'), '')
    writeFileSync(join(credDir, 'antigravity-oauth-token-unified'), JSON.stringify({
      token: { access_token: 'tok-abc', refresh_token: 'ref-abc', expiry: new Date(Date.now() + 3_600_000).toISOString() },
      email: 'one@example.com',
      unified: true,
    }))

    const calls = []
    const okRes = await sendCloudCodeWarmupPing({
      layout,
      model: 'claude-sonnet-5-5-low',
      projectId: 'aicode-consumers',
      consumerTrack: true,
      env: { ...layout.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
      runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
      transport: async (url, headers, body) => {
        calls.push({ url, headers, body: JSON.parse(body) })
        if (calls.length === 1) {
          // Simulate a strict thinking budget 400 on first try
          return { status: 400, body: { error: { message: 'maxOutputTokens must exceed thinking budget' } } }
        }
        return { status: 200, body: 'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}' }
      },
    })
    assert.equal(okRes.ok, true)
    assert.equal(calls.length, 2)
    assert.match(calls[0].url, /\/v1internal:streamGenerateContent\?alt=sse$/)
    assert.equal(calls[0].headers['x-aicode-account-track'], 'consumer')
    assert.equal(calls[0].headers['x-goog-user-project'], undefined)
    assert.equal(calls[0].headers['anthropic-beta'], 'claude-code-20250219')
    assert.equal(calls[0].body.request.generationConfig.maxOutputTokens, 1)
    assert.equal(calls[1].body.request.generationConfig.maxOutputTokens, undefined)

    // Fallback from streamGenerateContent 500 -> generateContent 200
    const fallbackUrls = []
    const fbRes = await sendCloudCodeWarmupPing({
      layout,
      model: 'gemini-3.8-flash-low',
      projectId: 'my-enterprise-proj',
      consumerTrack: false,
      env: { ...layout.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
      runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
      transport: async (url, headers) => {
        fallbackUrls.push({ url, headers })
        if (url.includes('streamGenerateContent')) return { status: 500, body: 'upstream error' }
        return { status: 200, body: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } }
      },
    })
    assert.equal(fbRes.ok, true)
    assert.equal(fallbackUrls.some(c => c.url.includes('generateContent') && !c.url.includes('stream')), true)
    assert.equal(fallbackUrls[0].headers['x-goog-user-project'], 'my-enterprise-proj')
    assert.equal(fallbackUrls[0].headers['x-aicode-account-track'], undefined)

    // 403 VALIDATION_REQUIRED surfaces VerificationRequiredError
    await assert.rejects(
      () => sendCloudCodeWarmupPing({
        layout,
        model: 'gemini-3.8-flash-low',
        projectId: 'aicode-consumers',
        consumerTrack: true,
        env: { ...layout.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
        runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
        transport: async () => ({
          status: 403,
          body: {
            error: {
              message: 'Verify your account to continue.',
              details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://accounts.google.com/verify' } }],
            },
          },
        }),
      }),
      (err) => err instanceof VerificationRequiredError && err.verificationUrl === 'https://accounts.google.com/verify',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('config and remote codecs validate weeklyWarmup, weeklyWarmupGroups, and quotaWarmup requests', async () => {
  const cfg = Config({})
  assert.equal(current(cfg.weeklyWarmup), false)
  assert.deepEqual(current(cfg.weeklyWarmupGroups), [...DEFAULT_WEEKLY_WARMUP_GROUPS])
  assert.deepEqual(asWeeklyWarmupGroups(['claude', 'gemini', 'claude']), ['claude', 'gemini'])
  assert.equal(asWeeklyWarmupGroups([]), undefined)
  assert.equal(asWeeklyWarmupGroups(['invalid']), undefined)

  const parsedCfg = parseConfigureRequest({ weeklyWarmup: true, weeklyWarmupGroups: ['gemini', 'claude'] })
  assert.equal(parsedCfg.weeklyWarmup, true)
  assert.deepEqual(parsedCfg.weeklyWarmupGroups, ['gemini', 'claude'])
  assert.throws(() => parseConfigureRequest({ weeklyWarmup: 'yes' }), /weeklyWarmup/)
  assert.throws(() => parseConfigureRequest({ weeklyWarmupGroups: [] }), /weeklyWarmupGroups/)

  assert.equal(parseQuotaWarmupRequest(undefined), undefined)
  assert.deepEqual(parseQuotaWarmupRequest({ accountId: ' acc-1 ', groups: ['claude'], force: true }), {
    accountId: 'acc-1',
    groups: ['claude'],
    force: true,
  })
  assert.throws(() => parseQuotaWarmupRequest({ accountId: '' }), /accountId/)
  assert.throws(() => parseQuotaWarmupRequest({ groups: ['bad'] }), /groups/)

  const ctx = new Context()
  let received = null
  const remote = new AntigravityRemote(ctx, {
    runtime: {
      quotaWarmup: async (req) => {
        received = req
        return { triggeredAt: new Date().toISOString(), mode: 'manual-account', warmed: 1, skipped: 0, failed: 0, items: [] }
      },
    },
    settingsNs: 'llm-antigravity-acp',
  })
  const summary = await remote.quotaWarmup({ accountId: 'acc-1' })
  assert.equal(summary.warmed, 1)
  assert.deepEqual(received, { accountId: 'acc-1' })
})

test('AntigravityRuntime executes auto and manual weekly warmup with cooldown isolation and post-warmup quota refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-warmup-rt-'))
  const historyFile = join(dir, 'warmup-history.json')
  const warmedBuckets = new Set()
  const pingLog = []

  const makeTransport = () => async (url, _headers, _body, env) => {
    const isAcc1 = String(env?.HOME ?? '').includes('acc-1')
    const accId = isAcc1 ? 'acc-1' : 'acc-2'
    if (url.includes('loadCodeAssist')) {
      return {
        status: 200,
        body: {
          cloudaicompanionProject: 'aicode-consumers',
          paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
        },
      }
    }
    if (url.includes('fetchAvailableModels')) {
      return {
        status: 200,
        body: {
          agentModelSorts: [{ groups: [{ modelIds: ['gemini-3.8-flash-low', 'claude-sonnet-5-5-low'] }] }],
          models: {
            'gemini-3.8-flash-low': { displayName: 'Gemini 3.8 Flash (Low)', maxTokens: 1048576 },
            'claude-sonnet-5-5-low': { displayName: 'Claude Sonnet 5.5 (Low)', maxTokens: 1000000 },
          },
        },
      }
    }
    if (url.includes('retrieveUserQuotaSummary')) {
      const geminiReset = warmedBuckets.has(`${accId}:gemini-weekly`)
        ? new Date(Date.now() + 6 * 86_400_000).toISOString()
        : (accId === 'acc-1' ? new Date(Date.now() + 5 * 86_400_000).toISOString() : '')
      const claudeReset = warmedBuckets.has(`${accId}:3p-weekly`)
        ? new Date(Date.now() + 6 * 86_400_000).toISOString()
        : ''
      return {
        status: 200,
        body: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                { bucketId: 'gemini-weekly', displayName: 'Weekly', window: 'weekly', remainingFraction: accId === 'acc-1' ? 0.72 : 1.0, resetTime: geminiReset },
                { bucketId: 'gemini-5h', displayName: '5h', window: '5h', remainingFraction: 1.0, resetTime: '' },
              ],
            },
            {
              displayName: 'Claude and GPT models',
              buckets: [
                { bucketId: '3p-weekly', displayName: 'Weekly', window: 'weekly', remainingFraction: 1.0, resetTime: claudeReset },
                { bucketId: '3p-5h', displayName: '5h', window: '5h', remainingFraction: 1.0, resetTime: '' },
              ],
            },
          ],
        },
      }
    }
    return { status: 404, body: 'not found' }
  }

  const accounts = [
    { id: 'acc-1', displayName: 'Primary', home: '', enabled: true, env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }, contextWindow: 0, visibleModels: [] },
    { id: 'acc-2', displayName: 'Standby', home: '', enabled: true, env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }, contextWindow: 0, visibleModels: [] },
    { id: 'acc-disabled', displayName: 'Off', home: '', enabled: false, env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }, contextWindow: 0, visibleModels: [] },
  ]
  const layouts = buildLayouts({ home: dir, accounts })
  for (const layout of layouts) {
    const credDir = join(layout.homeDir, '.gemini', 'antigravity-cli')
    mkdirSync(credDir, { recursive: true })
    writeFileSync(join(credDir, 'antigravity-oauth-token-unified-session'), '')
    writeFileSync(join(credDir, 'antigravity-oauth-token-unified'), JSON.stringify({
      token: { access_token: `tok-${layout.id}`, refresh_token: `ref-${layout.id}`, expiry: new Date(Date.now() + 3_600_000).toISOString() },
      email: `${layout.id}@example.com`,
      unified: true,
    }))
  }

  const runtime = new AntigravityRuntime({
    config: Config({
      home: dir,
      accounts,
      configVersion: 2,
      quotaSource: 'cloudcode',
      warmup: false,
      weeklyWarmup: false,
    }),
    spawnAcp: () => { throw new Error('ACP must not be spawned for HTTP weekly warmup') },
    runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
    readImage: async () => undefined,
    canReadImages: () => false,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
    cloudCodeTransport: makeTransport(),
    warmupHistoryPath: historyFile,
    warmupStepDelayMs: 0,
    warmupPostRefreshDelayMs: 0,
    warmupPing: async (opts) => {
      pingLog.push({ accountId: opts.layout.id, model: opts.model })
      if (opts.model.startsWith('claude')) warmedBuckets.add(`${opts.layout.id}:3p-weekly`)
      else warmedBuckets.add(`${opts.layout.id}:gemini-weekly`)
      return { ok: true, status: 200, durationMs: 12 }
    },
  })

  try {
    await runtime.refreshAccountEmails({ force: true })
    // Default off: auto warmup does nothing
    const disabledRun = await runtime.runAutoWeeklyWarmup()
    assert.equal(disabledRun.warmed, 0)
    assert.equal(pingLog.length, 0)

    // Before warmup, status surfaces weeklyWarmupPending on acc-1 (claude) and acc-2 (gemini, claude)
    const before = runtime.status()
    assert.equal(before.weeklyWarmup, false)
    assert.deepEqual(before.accounts.find(a => a.id === 'acc-1')?.weeklyWarmupPending, ['claude'])
    assert.deepEqual(before.accounts.find(a => a.id === 'acc-2')?.weeklyWarmupPending, ['gemini', 'claude'])
    assert.equal(before.accounts.find(a => a.id === 'acc-disabled')?.weeklyWarmupPending, undefined)

    // Manual single-account warmup on acc-1 warms ONLY claude (gemini already at 72% with active timer)
    const single = await runtime.quotaWarmup({ accountId: 'acc-1' })
    assert.equal(single.mode, 'manual-account')
    assert.equal(single.warmed, 1)
    assert.deepEqual(pingLog, [{ accountId: 'acc-1', model: 'claude-sonnet-5-5-low' }])
    // Post-warmup quota refresh cleared weeklyWarmupPending on acc-1
    assert.equal(runtime.status().accounts.find(a => a.id === 'acc-1')?.weeklyWarmupPending, undefined)
    assert.ok(runtime.status().accounts.find(a => a.id === 'acc-1')?.lastQuotaWarmupAt)

    // Manual all-accounts warmup warms acc-2 (both gemini & claude), skips acc-disabled & already-ticking acc-1
    const all = await runtime.quotaWarmup({})
    assert.equal(all.mode, 'manual-all')
    assert.equal(all.warmed, 2)
    assert.deepEqual(pingLog.slice(1).map(p => `${p.accountId}:${p.model}`).sort(), [
      'acc-2:claude-sonnet-5-5-low',
      'acc-2:gemini-3.8-flash-low',
    ])
    assert.equal(runtime.status().accounts.find(a => a.id === 'acc-2')?.weeklyWarmupPending, undefined)

    // Even if upstream still returned empty resetTime, 4h manual cooldown skips manual-all while manual-account bypasses it
    warmedBuckets.delete('acc-2:3p-weekly')
    const cooledAll = await runtime.quotaWarmup({})
    assert.equal(cooledAll.warmed, 0)
    assert.equal(cooledAll.items.some(i => i.accountId === 'acc-2' && i.reason === 'cooldown'), true)

    const bypassSingle = await runtime.quotaWarmup({ accountId: 'acc-2' })
    assert.equal(bypassSingle.warmed, 1)
    assert.equal(bypassSingle.items[0].model, 'claude-sonnet-5-5-low')
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
