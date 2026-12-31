// Regression tests for:
// 1. Third-party quota reached notices (marked & unmarked) -> QUOTA without false positives on prose
// 2. Content safety filter refusal notice -> CONTENT_REFUSED (no failover / no retry)
// 3. PTC mode isolation of `agy_native` mirror tool (no leakage into `tools:sdk`, zero re-entrant ctx.tools reads)
// 4. Synchronous LlmAdapter.imageRequestPricing() aligned with ACP placeholders & spill-policy
// 5. workspace/session-stop & workspace/session-deleted ACP worker + persistence cleanup
// 6. Deterministic lexicographic ordering in renderFullToolContracts()
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { AntigravityAdapter } from '../lib/adapter.js'
import { classifyAgentNotice } from '../lib/conversation.js'
import { formatImagePlaceholder, formatUnavailableImagePlaceholder, renderFullToolContracts } from '../lib/history.js'
import { apply } from '../lib/index.js'
import { createNativeMirrorRegistry, createNativeMirrorTool, NATIVE_MIRROR_TOOL_NAME } from '../lib/native-mirror.js'
import { AntigravityRuntime } from '../lib/runtime.js'

const runtimes = []
const tempDirs = []

afterEach(async () => {
  while (runtimes.length > 0) await runtimes.pop().dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { recursive: true, force: true })
})

function tempHome(prefix = 'agy-rel-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createMockAcpHarness(handlers) {
  const prompts = []
  const cancels = []
  const closes = []
  const newSessions = []
  const loadSessions = []
  let nextSession = 1

  const spawnAcp = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let resolveExit
    const exited = new Promise(resolve => { resolveExit = resolve })
    const send = (obj) => {
      if (!stdout.destroyed) stdout.write(`${JSON.stringify(obj)}\n`)
    }
    const update = (sessionId, upd) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: upd } })

    let buf = ''
    stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
        } else if (msg.method === 'session/new') {
          const sessionId = `acp-${nextSession++}`
          newSessions.push(sessionId)
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId,
              models: {
                availableModels: [
                  { modelId: 'gemini-4-neon-high', name: 'Gemini Neon High' },
                  { modelId: 'claude-sonnet-4-6-high', name: 'Claude Sonnet 4.6 High' },
                ],
                currentModelId: 'gemini-4-neon-high',
              },
            },
          })
        } else if (msg.method === 'session/load') {
          loadSessions.push(msg.params.sessionId)
          const resolve = (result) => send({
            jsonrpc: '2.0',
            id: msg.id,
            result: result ?? {
              sessionId: msg.params.sessionId,
              models: {
                availableModels: [
                  { modelId: 'gemini-4-neon-high', name: 'Gemini Neon High' },
                  { modelId: 'claude-sonnet-4-6-high', name: 'Claude Sonnet 4.6 High' },
                ],
                currentModelId: 'gemini-4-neon-high',
              },
            },
          })
          const reject = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } })
          if (handlers.onLoadSession) {
            handlers.onLoadSession({ sessionId: msg.params.sessionId, resolve, reject })
          } else {
            resolve()
          }
        } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        } else if (msg.method === 'session/cancel') {
          cancels.push(msg.params.sessionId)
          handlers.onCancel?.({ sessionId: msg.params.sessionId, send, update })
        } else if (msg.method === 'session/close') {
          closes.push(msg.params.sessionId)
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        } else if (msg.method === 'session/prompt') {
          const entry = { id: msg.id, sessionId: msg.params.sessionId, prompt: msg.params.prompt }
          prompts.push(entry)
          handlers.onPrompt({
            ...entry,
            update: upd => update(msg.params.sessionId, upd),
            resolve: result => send({ jsonrpc: '2.0', id: msg.id, result }),
            reject: (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } }),
          })
        }
      }
    })

    return {
      stdin,
      stdout,
      exited,
      terminate: () => {
        if (!stdout.destroyed) stdout.end()
        resolveExit({ code: 0, signal: null })
      },
      stderrTail: () => '',
    }
  }

  return { spawnAcp, prompts, cancels, closes, newSessions, loadSessions }
}

function makeRuntime(harness, extra = {}) {
  const home = tempHome()
  const config = {
    provider: 'antigravity',
    displayName: 'Antigravity',
    command: process.execPath,
    home,
    accounts: extra.accounts ?? [{ id: 'a1', displayName: 'A1', home: tempHome('agy-a1-'), enabled: true, env: {} }],
    contextWindow: 0,
    defaultEffort: 'high',
    autoPatch: false,
    patchScript: join(home, 'missing.py'),
    maxLiveSessions: 8,
    idleSessionTtlMs: 600_000,
    parkSettleMs: 50,
    keepAliveMs: 1_000,
    longDecodeContinuations: 3,
    warmup: false,
    quotaTtlMs: 60_000,
    engineMode: 'bridge',
    ...extra.config,
  }
  const runtime = new AntigravityRuntime({
    config,
    spawnAcp: harness.spawnAcp,
    runCommand: async (argv) => {
      if (argv.includes('--version')) return { code: 0, stdout: '1.6.1\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
    readImage: extra.readImage ?? (async () => undefined),
    canReadImages: extra.canReadImages ?? (() => true),
    onModelsChanged: () => {},
    log: { info: () => {}, warn: () => {} },
  })
  runtimes.push(runtime)
  return Object.assign(runtime, { testHome: runtime.primaryHome })
}

// 1. Third-party quota reached classification
test('classifyAgentNotice recognizes marked and unmarked third-party quota reached without misclassifying prose', () => {
  const markedLine = '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limit.\n'
  assert.deepEqual(classifyAgentNotice('⚠ Third-party quota', false), { kind: 'hold' })
  const marked = classifyAgentNotice(markedLine, false)
  assert.equal(marked.kind, 'error')
  assert.equal(marked.code, 'QUOTA')

  const unmarked = 'Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limit.'
  assert.deepEqual(classifyAgentNotice('Third-party quota reached.', false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice(unmarked, false), { kind: 'hold' })
  const finalVerdict = classifyAgentNotice(unmarked, true)
  assert.equal(finalVerdict.kind, 'error')
  assert.equal(finalVerdict.code, 'QUOTA')

  const withReset = `${unmarked} Resets in 3h.`
  assert.deepEqual(classifyAgentNotice(withReset, false), { kind: 'hold' })
  assert.equal(classifyAgentNotice(withReset, true).kind, 'error')
  assert.equal(classifyAgentNotice(withReset, true).code, 'QUOTA')

  // Quoted prose explaining the error must remain model text
  const prose = `${unmarked} Here is why Claude models show that message.`
  assert.deepEqual(classifyAgentNotice(prose, false), { kind: 'emit' })
  assert.deepEqual(classifyAgentNotice(prose, true), { kind: 'emit' })
})

// 2. Content safety filter refusal -> CONTENT_REFUSED without account failover
test('classifyAgentNotice maps content safety refusal to CONTENT_REFUSED and never misclassifies quoted prose', () => {
  const exact = 'The response was blocked by content safety filters.'
  assert.deepEqual(classifyAgentNotice('The response was blocked by', false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice(exact, false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice(exact, true), {
    kind: 'error',
    code: 'CONTENT_REFUSED',
    message: exact,
  })
  assert.deepEqual(classifyAgentNotice(`⚠ ${exact}`, false), {
    kind: 'error',
    code: 'CONTENT_REFUSED',
    message: exact,
  })

  const quoted = `${exact} That message means the upstream safety filter triggered.`
  assert.deepEqual(classifyAgentNotice(quoted, false), { kind: 'emit' })
  assert.deepEqual(classifyAgentNotice(quoted, true), { kind: 'emit' })
})

test('CONTENT_REFUSED fails fast without failing over to secondary accounts in the pool', async () => {
  const harness = createMockAcpHarness({
    onPrompt: ({ update, resolve }) => {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The response was blocked by content safety filters.' } })
      resolve({ stopReason: 'end_turn' })
    },
  })
  const runtime = makeRuntime(harness, {
    accounts: [
      { id: 'a1', displayName: 'A1', home: tempHome('agy-refuse-a1-'), enabled: true, env: {} },
      { id: 'a2', displayName: 'A2', home: tempHome('agy-refuse-a2-'), enabled: true, env: {} },
    ],
  })

  let caught
  try {
    for await (const _chunk of runtime.stream({
      sessionId: 'sess-refuse-1',
      model: 'gemini-4-neon',
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'test' }] }],
    })) {
      // consume
    }
  } catch (err) {
    caught = err
  }
  assert.ok(caught, 'expected CONTENT_REFUSED error')
  assert.equal(caught.code, 'CONTENT_REFUSED')
  // Must NOT fail over to account a2: only 1 prompt was ever sent
  assert.equal(harness.prompts.length, 1)
})

// 3. PTC mode hides agy_native from getAll(scope) while keeping unscoped replay & standard mode intact
test('createNativeMirrorRegistry hides agy_native in PTC scopes while preserving standard mode and unscoped UI replay', () => {
  const tool = createNativeMirrorTool(async () => ({ tool: 'read_file', status: 'completed', summary: 'ok' }))
  const ptcFlags = new WeakMap()
  const registry = createNativeMirrorRegistry('antigravity', tool, () => true, scope => ptcFlags.get(scope))

  const ptcAgent = { model: { current: () => ({ provider: 'antigravity' }) }, session: { header: { agentPreset: 'ptc' } } }
  const customPtcAgent = { model: { current: () => ({ provider: 'antigravity' }) }, session: { header: { agentPreset: 'my-custom-ptc' } } }
  const standardAgent = { model: { current: () => ({ provider: 'antigravity' }) }, session: { header: { agentPreset: 'standard' } } }
  const otherProviderAgent = { model: { current: () => ({ provider: 'deepseek' }) }, session: { header: { agentPreset: 'standard' } } }

  // Fallback header detection works even before resolveScopePtc has cached the scope
  assert.deepEqual(registry.getAll(ptcAgent), [])
  assert.equal(registry.get(NATIVE_MIRROR_TOOL_NAME, ptcAgent), tool, 'get() stays available for history replay')
  // Unscoped global UI lookup still resolves the mirror tool
  assert.deepEqual(registry.getAll(undefined), [tool])
  // Standard preset exposes mirror tool to antigravity only
  assert.deepEqual(registry.getAll(standardAgent), [tool])
  assert.deepEqual(registry.getAll(otherProviderAgent), [])
  // Custom PTC preset detected via cached resolveScopePtc
  assert.deepEqual(registry.getAll(customPtcAgent), [tool])
  ptcFlags.set(customPtcAgent, true)
  assert.deepEqual(registry.getAll(customPtcAgent), [])
  // Switching back to non-PTC overrides stale header fallback
  ptcFlags.set(ptcAgent, false)
  assert.deepEqual(registry.getAll(ptcAgent), [tool])
})

test('apply() probes PTC root outside getAll() via agent/created and tools/change without re-entering ctx.tools', async () => {
  const listeners = new Map()
  const cleanups = []
  let includedRegistry
  let insideGetAll = false
  let hasRunCode = true

  const probedScopes = []
  const mockTools = {
    include(reg) {
      includedRegistry = reg
      return () => { includedRegistry = undefined }
    },
    get(name, scope) {
      assert.equal(insideGetAll, false, 'must never call ctx.tools.get() re-entrantly inside getAll()')
      probedScopes.push(scope)
      return name === 'run_code' && hasRunCode ? { name: 'run_code' } : undefined
    },
  }
  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) fn(...args)
  }
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    fiber: { entry: { options: { id: 'llm-antigravity-acp' } } },
    get(service) {
      if (service === 'subprocess') return { spawn: () => { throw new Error('unused') } }
      if (service === 'tools') return mockTools
      return undefined
    },
    emit: () => {},
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    plugin: () => ({ dispose: () => {} }),
    llm: {
      registerConfigurableProviders: () => () => {},
      registerAdapter: () => () => {},
    },
    effect(fn) {
      const gen = fn()
      if (gen && typeof gen[Symbol.iterator] === 'function') {
        for (const cleanup of gen) cleanups.push(cleanup)
      } else if (typeof gen === 'function') {
        cleanups.push(gen)
      }
    },
    inject(deps, cb) {
      if (deps.includes('tools')) cb(ctx)
    },
  }

  const home = tempHome('agy-index-')
  apply(ctx, {
    provider: 'antigravity',
    displayName: 'Antigravity',
    command: process.execPath,
    home,
    accounts: [],
    contextWindow: 0,
    defaultEffort: 'high',
    autoPatch: false,
    patchScript: join(home, 'missing.py'),
    maxLiveSessions: 8,
    idleSessionTtlMs: 600_000,
    parkSettleMs: 50,
    keepAliveMs: 1_000,
    longDecodeContinuations: 3,
    warmup: false,
    quotaTtlMs: 60_000,
    engineMode: 'native',
    mirrorNativeSteps: true,
    visibleModels: [],
    configVersion: 2,
  })

  assert.ok(includedRegistry, 'mirror registry should be included')
  // Custom PTC preset without `agentPreset === 'ptc'`, delivered in DSH 0.4's `{ agent, source }` payload
  const agent = {
    model: { current: () => ({ provider: 'antigravity' }) },
    session: { header: { agentPreset: 'custom-code-mode' } },
  }
  emit('agent/created', { agent, source: 'startup' })

  insideGetAll = true
  assert.deepEqual(includedRegistry.getAll(agent), [], 'hidden when agent root has run_code (unwrapped from { agent } payload)')
  insideGetAll = false

  // Preset switches to standard root -> tools/change refreshes cached PTC state
  hasRunCode = false
  emit('tools/change')
  insideGetAll = true
  assert.equal(includedRegistry.getAll(agent).length, 1, 're-exposed when root switches away from PTC')
  insideGetAll = false

  // Disposing with a distinct `{ agent }` wrapper must remove the tracked agent so no leak or re-probe occurs
  emit('agent/disposed', { agent })
  const countBefore = probedScopes.length
  emit('tools/change')
  assert.equal(probedScopes.length, countBefore, 'disposed agent must not be retained or re-probed on tools/change')

  // Verify workspace/session-stop & workspace/session-deleted listeners are wired and accept { sessionIds }
  assert.ok(listeners.get('workspace/session-stop')?.size >= 1, 'workspace/session-stop listener should be registered')
  assert.ok(listeners.get('workspace/session-deleted')?.size >= 1, 'workspace/session-deleted listener should be registered')
  for (const fn of listeners.get('workspace/session-stop') ?? []) await fn({ sessionIds: ['sess-wired'] })
  for (const fn of listeners.get('workspace/session-deleted') ?? []) await fn({ sessionIds: ['sess-wired'] })

  // Cleanup
  for (const fn of cleanups) {
    if (typeof fn === 'function') void fn()
  }
})

// 4. Synchronous LlmAdapter.imageRequestPricing()
test('AntigravityAdapter.imageRequestPricing prices Gemini, Claude, offloaded, unavailable, and missing-dimension images synchronously', () => {
  const harness = createMockAcpHarness({ onPrompt: () => {} })
  const runtime = makeRuntime(harness)
  let canRead = true
  const adapter = new AntigravityAdapter(runtime, 'Antigravity', () => canRead)

  const geminiPricing = adapter.imageRequestPricing('antigravity', 'gemini-4-neon')
  assert.ok(geminiPricing)
  const geminiPrices = geminiPricing.priceImages([
    { type: 'image', attachment: { attachmentId: 'img-small', width: 256, height: 256 } },
    { type: 'image', attachment: { attachmentId: 'img-hd', width: 1536, height: 1536 } },
    { type: 'image', attachment: { attachmentId: 'img-nodims' } },
    { type: 'image', offloaded: true, attachment: { attachmentId: 'img-off', width: 1920, height: 1080 } },
  ])
  assert.deepEqual(geminiPrices, [
    { visualTokens: 258, text: '' },
    { visualTokens: 1032, text: '' },
    { visualTokens: 1032, text: '' },
    { visualTokens: 0, text: formatImagePlaceholder('img-off', true) },
  ])

  const claudePricing = adapter.imageRequestPricing('antigravity', 'claude-sonnet-4-6')
  assert.ok(claudePricing)
  const claudePrices = claudePricing.priceImages([
    { type: 'image', attachment: { attachmentId: 'c-small', width: 300, height: 300 } },
    { type: 'image', attachment: { attachmentId: 'c-4k', width: 3840, height: 2160 } },
    { type: 'image', attachment: { attachmentId: 'c-nodims' } },
  ])
  assert.equal(claudePrices[0].visualTokens, Math.ceil((300 * 300) / 750))
  assert.equal(claudePrices[0].text, '')
  assert.ok(claudePrices[1].visualTokens > 1000 && claudePrices[1].visualTokens <= 1600)
  assert.equal(claudePrices[2].visualTokens, 1600)

  // Cached pricing instance must observe live attachment capability changes
  canRead = false
  assert.deepEqual(geminiPricing.priceImages([
    { type: 'image', attachment: { attachmentId: 'img-live-toggle', width: 1024, height: 768 } },
  ]), [
    { visualTokens: 0, text: formatUnavailableImagePlaceholder('img-live-toggle') },
  ])

  // When attachments service is unavailable, retained images price as unavailable placeholder text
  const unavailablePricing = adapter.imageRequestPricing('antigravity', 'gemini-4-neon')
  assert.deepEqual(unavailablePricing.priceImages([
    { type: 'image', attachment: { attachmentId: 'img-u1', width: 1024, height: 768 } },
    { type: 'image', offloaded: true, attachment: { attachmentId: 'img-u2', width: 1024, height: 768 } },
  ]), [
    { visualTokens: 0, text: formatUnavailableImagePlaceholder('img-u1') },
    { visualTokens: 0, text: formatImagePlaceholder('img-u2', true) },
  ])
})

// 5. workspace/session-stop & workspace/session-deleted cleanup
test('stopSessions releases live ACP workers, preserves persistence on stop, forgets on delete, and cancels active turns idempotently', async () => {
  let pendingResolve
  const harness = createMockAcpHarness({
    onPrompt: ({ prompt, update, resolve }) => {
      const text = prompt.map(b => b.text ?? '').join('')
      if (text.includes('HANG')) {
        pendingResolve = resolve
        return
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
      resolve({ stopReason: 'end_turn' })
    },
    onCancel: () => {
      pendingResolve?.({ stopReason: 'cancelled' })
      pendingResolve = undefined
    },
  })
  const runtime = makeRuntime(harness)

  // Turn 1: establish an idle persisted session
  for await (const _chunk of runtime.stream({
    sessionId: 'sess-stop-1',
    model: 'gemini-4-neon',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) { /* consume */ }
  assert.equal(runtime.status().liveSessions, 1)

  // Archive/stop: closes live ACP session while preserving persisted binding
  await runtime.stopSessions(['sess-stop-1'], true)
  assert.equal(runtime.status().liveSessions, 0)
  assert.deepEqual(harness.closes, ['acp-1'])
  const indexPath = join(runtime.testHome, 'session-index.json')
  assert.ok(existsSync(indexPath), 'session-index.json should exist')
  const afterStopRaw = readFileSync(indexPath, 'utf8')
  assert.ok(afterStopRaw.includes('sess-stop-1'), 'stopSessions(keepPersisted=true) must keep persisted mapping')

  // Duplicate stop on already-stopped & unknown ids is a safe no-op
  await runtime.stopSessions(['sess-stop-1', 'non-existent'], true)
  assert.equal(harness.closes.length, 1)

  // Permanent delete removes persisted mapping even when already stopped
  await runtime.stopSessions(['sess-stop-1'], false)
  const afterDelIdleRaw = readFileSync(indexPath, 'utf8')
  assert.equal(afterDelIdleRaw.includes('sess-stop-1'), false, 'stopSessions(keepPersisted=false) must forget persisted mapping')

  // Turn 2: start a hanging turn on another session, then permanently delete it
  const hangIter = runtime.stream({
    sessionId: 'sess-del-2',
    model: 'gemini-4-neon',
    messages: [{ id: 'u2', role: 'user', content: [{ type: 'text', text: 'HANG' }] }],
  })[Symbol.asyncIterator]()
  const nextP = hangIter.next().catch(err => ({ caught: err }))
  while (harness.prompts.length < 2) await new Promise(r => setTimeout(r, 15))
  assert.equal(runtime.status().activeTurns, 1)

  await runtime.stopSessions(['sess-del-2'], false)
  const outcome = await nextP
  assert.ok(outcome.caught, 'deleting an active session must abort its live turn')
  assert.equal(outcome.caught.code, 'ABORTED', 'stopping/deleting an active turn must emit non-retryable ABORTED')
  const retryPolicy = new AntigravityAdapter(runtime, 'Antigravity', () => true).providerRetryPolicy('antigravity')
  assert.equal(retryPolicy.retryableCodes.includes('ABORTED'), false, 'ABORTED must not be retryable')
  assert.equal(runtime.status().liveSessions, 0)
  assert.equal(runtime.status().activeTurns, 0)
  assert.ok(harness.cancels.includes('acp-2'))
  assert.ok(harness.closes.includes('acp-2'))
})

test('stopSessions(keepPersisted=true) during active turn, in-flight session/load, async readImage, and auxiliary purpose preserves persisted mapping without resurrecting ACP sessions', async () => {
  let pendingPromptResolve
  let pendingLoadResolve
  let releaseImageRead
  const harness = createMockAcpHarness({
    onLoadSession: ({ resolve }) => {
      pendingLoadResolve = resolve
    },
    onPrompt: ({ prompt, update, resolve }) => {
      const text = prompt.map(b => b.text ?? '').join('')
      if (text.includes('HANG')) {
        pendingPromptResolve = resolve
        return
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      resolve({ stopReason: 'end_turn' })
    },
    onCancel: () => {
      pendingPromptResolve?.({ stopReason: 'cancelled' })
      pendingPromptResolve = undefined
    },
  })
  const runtime = makeRuntime(harness, {
    canReadImages: () => true,
    readImage: async () => new Promise((resolve) => {
      releaseImageRead = () => resolve({ data: 'AA==', mimeType: 'image/png' })
    }),
  })
  const indexPath = join(runtime.testHome, 'session-index.json')

  const waitUntil = async (cond, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
      await new Promise(r => setTimeout(r, 15))
    }
  }

  // Case A: Active turn stopped with keepPersisted=true -> ABORTED + persisted mapping preserved
  for await (const _chunk of runtime.stream({
    sessionId: 'sess-archive-active',
    model: 'gemini-4-neon',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'init' }] }],
  })) { /* establish persisted mapping */ }
  assert.ok(readFileSync(indexPath, 'utf8').includes('sess-archive-active'))

  const activeHang = runtime.stream({
    sessionId: 'sess-archive-active',
    model: 'gemini-4-neon',
    messages: [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'init' }] },
      { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'antigravity' }, content: [{ type: 'text', text: 'ok' }] },
      { id: 'u2', role: 'user', content: [{ type: 'text', text: 'HANG' }] },
    ],
  })[Symbol.asyncIterator]()
  const activeOutcomeP = activeHang.next().catch(err => ({ caught: err }))
  await waitUntil(() => harness.prompts.length >= 2, 'active HANG prompt')
  await runtime.stopSessions(['sess-archive-active'], true)
  const activeOutcome = await activeOutcomeP
  assert.equal(activeOutcome.caught?.code, 'ABORTED', 'stopping an active turn must surface ABORTED')
  assert.ok(readFileSync(indexPath, 'utf8').includes('sess-archive-active'), 'keepPersisted=true must survive pump() catch')

  // Case B: Auxiliary purpose (e.g. title) finishing must NOT wipe MAIN_PURPOSE persistence
  for await (const _chunk of runtime.stream({
    sessionId: 'sess-archive-active',
    purpose: 'title',
    model: 'gemini-4-neon',
    messages: [{ id: 't1', role: 'user', content: [{ type: 'text', text: 'summarize title' }] }],
  })) { /* consume */ }
  assert.ok(readFileSync(indexPath, 'utf8').includes('sess-archive-active'), 'auxiliary purpose cleanup must not forget main persistence')

  // Case C: In-flight session/load interrupted by stopSessions(keepPersisted=true)
  // Must close loadedId, NOT fall back to session/new, keep persisted mapping, and end with ABORTED
  const newCountBeforeLoad = harness.newSessions.length
  const loadIter = runtime.stream({
    sessionId: 'sess-archive-active',
    model: 'gemini-4-neon',
    messages: [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'init' }] },
      { id: 'u3', role: 'user', content: [{ type: 'text', text: 'resume' }] },
    ],
  })[Symbol.asyncIterator]()
  const loadOutcomeP = loadIter.next().catch(err => ({ caught: err }))
  await waitUntil(() => Boolean(pendingLoadResolve), 'in-flight session/load')
  await runtime.stopSessions(['sess-archive-active'], true)
  pendingLoadResolve()
  pendingLoadResolve = undefined
  const loadOutcome = await loadOutcomeP
  assert.equal(loadOutcome.caught?.code, 'ABORTED', 'stopped session/load must propagate ABORTED')
  assert.equal(harness.newSessions.length, newCountBeforeLoad, 'stopped session/load must not fall back to session/new')
  assert.ok(readFileSync(indexPath, 'utf8').includes('sess-archive-active'), 'stopped session/load must keep persisted mapping')

  // Case D: stopSessions(keepPersisted=true) during async readImage before startPrompt
  // Must yield aborted cleanly and NEVER send session/prompt with undefined sessionId
  const promptsBeforeImg = harness.prompts.length
  const imgChunks = []
  const imgRun = (async () => {
    for await (const chunk of runtime.stream({
      sessionId: 'sess-img-stop',
      model: 'gemini-4-neon',
      messages: [{
        id: 'u-img',
        role: 'user',
        content: [{ type: 'image', attachment: { attachmentId: 'att-hang', width: 128, height: 128 } }],
      }],
    })) {
      imgChunks.push(chunk)
    }
  })()
  await waitUntil(() => Boolean(releaseImageRead), 'async readImage')
  await runtime.stopSessions(['sess-img-stop'], true)
  releaseImageRead()
  releaseImageRead = undefined
  await imgRun
  assert.equal(harness.prompts.length, promptsBeforeImg, 'stopped request during readImage must never call session/prompt')
  assert.equal(imgChunks.at(-1)?.reason?.kind, 'aborted')
})

// 6. renderFullToolContracts deterministic lexicographic ordering
test('renderFullToolContracts produces identical output regardless of input tool order', () => {
  const bigDesc = 'x'.repeat(1_600)
  const makeTool = (name) => ({
    name,
    description: `${name}: ${bigDesc}`,
    parameters: {
      type: 'object',
      properties: { target: { type: 'string', description: `target for ${name}` } },
    },
  })
  const a = makeTool('alpha_tool')
  const b = makeTool('middle_tool')
  const c = makeTool('zeta_tool')

  const out1 = renderFullToolContracts([c, a, b], 1_350)
  const out2 = renderFullToolContracts([b, c, a], 1_350)
  assert.equal(out1, out2)
  assert.ok(out1.indexOf('### mcp_dsh_alpha_tool') < out1.indexOf('### mcp_dsh_middle_tool'))
  assert.ok(out1.indexOf('### mcp_dsh_middle_tool') < out1.indexOf('### mcp_dsh_zeta_tool'))
})
