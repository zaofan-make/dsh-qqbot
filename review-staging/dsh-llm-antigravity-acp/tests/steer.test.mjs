// Tests for native mid-turn steering (concurrent session/prompt handoff +
// tool-boundary session/cancel fallback), burst coalescing, prose preservation,
// background-source filtering, orphan cleanup, and bridge-mode steered images.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { AntigravityAdapter } from '../lib/adapter.js'
import { AntigravityRuntime, filterToolsForEngineMode } from '../lib/runtime.js'
import { createNativeMirrorRegistry, createNativeMirrorTool, NATIVE_MIRROR_TOOL_NAME, NATIVE_WAIT_TOOL_NAME } from '../lib/native-mirror.js'

const runtimes = []
const tempDirs = []

afterEach(async () => {
  while (runtimes.length > 0) await runtimes.pop().dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { recursive: true, force: true })
})

/**
 * In-process JSON-RPC ACP harness giving each test exact deterministic control
 * over `session/prompt`, `session/update`, `session/cancel`, and concurrent prompts.
 */
function createMockAcpHarness(handlers) {
  const prompts = []
  const cancels = []
  let nextSession = 1
  const sessions = new Map()
  const children = []

  const spawnAcp = () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let resolveExit
    const exited = new Promise(resolve => { resolveExit = resolve })
    const send = (obj) => {
      if (!stdout.destroyed) stdout.write(`${JSON.stringify(obj)}\n`)
    }
    const update = (sessionId, upd) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: upd } })
    const requestPermission = (() => {
      let reqId = 1000
      const pendingPerm = new Map()
      return {
        ask(sessionId, toolCall) {
          const id = ++reqId
          return new Promise((resolve) => {
            pendingPerm.set(id, resolve)
            send({
              jsonrpc: '2.0',
              id,
              method: 'session/request_permission',
              params: {
                sessionId,
                toolCall,
                options: [
                  { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
                  { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' },
                ],
              },
            })
          })
        },
        resolve(id, result) {
          const fn = pendingPerm.get(id)
          if (fn) {
            pendingPerm.delete(id)
            fn(result?.outcome)
          }
        },
      }
    })()

    let buf = ''
    stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      for (;;) {
        const nl = buf.indexOf('\n')
        if (nl < 0) break
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        if (msg.method === undefined && msg.id !== undefined) {
          requestPermission.resolve(msg.id, msg.result)
          continue
        }
        const { id, method, params } = msg
        if (method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
              agentInfo: { name: 'mock-agy', version: '1.6.0' },
            },
          })
        } else if (method === 'session/new') {
          const sessionId = `mock-s${nextSession++}`
          const s = { id: sessionId, model: 'gemini-4-hydrogen', level: 'low', mcp: params.mcpServers?.[0] }
          sessions.set(sessionId, s)
          send({
            jsonrpc: '2.0',
            id,
            result: {
              sessionId,
              configOptions: [
                { id: 'model', category: 'model', currentValue: s.model, options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }, { value: 'gemini-4-argon', name: 'Gemini 4 Argon' }] },
                { id: 'thought_level', category: 'thought_level', currentValue: s.level, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
              ],
            },
          })
        } else if (method === 'session/set_config_option') {
          const s = sessions.get(params.sessionId)
          if (params.configId === 'model') s.model = params.value
          if (params.configId === 'thought_level') s.level = params.value
          send({
            jsonrpc: '2.0',
            id,
            result: {
              configOptions: [
                { id: 'model', category: 'model', currentValue: s.model, options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }, { value: 'gemini-4-argon', name: 'Gemini 4 Argon' }] },
                { id: 'thought_level', category: 'thought_level', currentValue: s.level, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
              ],
            },
          })
        } else if (method === 'session/prompt') {
          const entry = {
            id,
            sessionId: params.sessionId,
            blocks: params.prompt,
            text: params.prompt.filter(b => b.type === 'text').map(b => b.text).join(''),
            images: params.prompt.filter(b => b.type === 'image'),
            resolve: (result) => send({ jsonrpc: '2.0', id, result }),
            reject: (message, code = -32000) => send({ jsonrpc: '2.0', id, error: { code, message } }),
            update: (upd) => update(params.sessionId, upd),
            askPermission: (toolCall) => requestPermission.ask(params.sessionId, toolCall),
          }
          prompts.push(entry)
          void handlers.onPrompt?.(entry, { prompts, cancels, update })
        } else if (method === 'session/cancel') {
          cancels.push(params.sessionId)
          void handlers.onCancel?.(params.sessionId, { prompts, cancels, update })
        } else if (method === 'session/close') {
          send({ jsonrpc: '2.0', id, result: {} })
        } else if (id !== undefined) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown ${method}` } })
        }
      }
    })

    const child = {
      stdin,
      stdout,
      exited,
      terminate: () => {
        stdin.end()
        stdout.end()
        resolveExit({ code: 0, signal: null })
      },
      stderrTail: () => '',
    }
    children.push(child)
    return child
  }

  return { spawnAcp, prompts, cancels, children }
}

function makeRuntime(harness, { config: configExtra = {}, host: hostExtra = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agy-steer-test-'))
  tempDirs.push(home)
  const runtime = new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: process.execPath,
      home,
      accounts: [{
        id: 'default', displayName: '', home: '', enabled: true, env: {},
        contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1,
      }],
      contextWindow: 0,
      defaultEffort: 'low',
      autoPatch: false,
      patchScript: join(home, 'missing.py'),
      maxLiveSessions: 16,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 50,
      coldSwitchSettleMs: 0,
      keepAliveMs: 1_000,
      longDecodeContinuations: 3,
      warmup: false,
      quotaTtlMs: 60_000,
      engineMode: 'native',
      ...configExtra,
    },
    spawnAcp: harness.spawnAcp,
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? 'mock-agy 1.6.0' : '{}', stderr: '' }),
    readImage: async block => ({ data: `b64:${block.attachment.attachmentId}`, mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
    steerCoalesceMs: 15,
    ...hostExtra,
  })
  runtimes.push(runtime)
  return { runtime, adapter: new AntigravityAdapter(runtime, 'Antigravity', () => true) }
}

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const userWithImage = (id, text, attachmentId) => ({
  id,
  role: 'user',
  content: [
    { type: 'text', text },
    { type: 'image', attachment: { attachmentId, width: 100, height: 100 } },
  ],
  source: { kind: 'user' },
})
const assistantFrom = (id, chunks) => ({
  id,
  role: 'assistant',
  content: chunks.filter(c => c.type === 'block-end').map(c => c.block),
  source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-hydrogen' },
})
const collect = async (iterable) => {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}
const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
const reasoningOf = chunks => chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
const finishOf = chunks => chunks.at(-1)

test('native mid-turn steer hands off via concurrent session/prompt without cancelling the running built-in tool', async () => {
  let toolStarted
  const waitForToolStarted = new Promise(r => { toolStarted = r })
  let p1Entry
  let p2Entry

  const harness = createMockAcpHarness({
    onPrompt: (entry) => {
      if (!p1Entry) {
        p1Entry = entry
        entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Starting command.' } })
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'run_command', title: 'node slow.js', kind: 'execute', status: 'in_progress' })
        toolStarted()
      } else {
        p2Entry = entry
        // Real agy 1.6.0 behavior: concurrent prompt #2 resolves prompt #1 immediately
        // with end_turn while keeping call_1 running, then finishes call_1 and answers prompt #2.
        p1Entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 20, thoughtTokens: 10, totalTokens: 1020 } })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', name: 'run_command', status: 'completed' })
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `STEP1_DONE + ${entry.text}` } })
          entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 200, cachedReadTokens: 800, outputTokens: 30, totalTokens: 1030 } })
        }, 40)
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness)
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-steer-1' }
  const u1 = user('u1', 'Run slow.js')
  const u2 = user('u2', 'BANANA_STEER_OK')

  const step1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitForToolStarted
  // Mid-turn steer arrives while run_command is still executing.
  runtime.notifyNextStepInput('S-steer-1', [u2])

  const step1 = await step1Promise
  assert.equal(finishOf(step1).reason.kind, 'stop', 'Step 1 yields cleanly as stop (never aborted)')
  assert.equal(harness.cancels.length, 0, 'ZERO session/cancel sent on native concurrent steer')
  assert.match(reasoningOf(step1), /\[agy\] run_command/)

  // DSH Step 2 claims u2 from next-step and enters stream().
  const step2 = await collect(adapter.stream({
    ...base,
    messages: [u1, assistantFrom('a1', step1), u2],
  }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  assert.equal(textOf(step2), 'STEP1_DONE + BANANA_STEER_OK')
  assert.doesNotMatch(reasoningOf(step2), /\[agy\] run_command/, 'inherited traced tool id is not emitted twice')
  assert.equal(harness.prompts.length, 2, 'u2 was NOT re-sent a second time on Step 2')
  assert.equal(p2Entry.sessionId, p1Entry.sessionId, 'same ACP session preserved')
})

test('mid-turn steer forwards inline image attachments and chains extra pre-step delta without resending', async () => {
  let toolStarted
  const waitForToolStarted = new Promise(r => { toolStarted = r })
  let p1Entry
  let p2Entry
  let p3Entry

  const harness = createMockAcpHarness({
    onPrompt: (entry) => {
      if (!p1Entry) {
        p1Entry = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'call_img', name: 'run_command', title: 'draw.py', kind: 'execute', status: 'in_progress' })
        toolStarted()
      } else if (!p2Entry) {
        p2Entry = entry
        p1Entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 10, totalTokens: 510 } })
      } else {
        p3Entry = entry
        p2Entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `COMBINED:${p2Entry.images[0]?.data}:${entry.text}` } })
          entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 150, outputTokens: 20, totalTokens: 170 } })
        }, 20)
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness)
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-steer-img' }
  const u1 = user('u1', 'Draw something')
  const u2 = userWithImage('u2', 'Use this reference image', 'att_ref_1')
  const u3 = user('u3', 'Also add a hat')

  const step1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitForToolStarted
  runtime.notifyNextStepInput('S-steer-img', [u2])
  const step1 = await step1Promise
  assert.equal(finishOf(step1).reason.kind, 'stop')
  assert.equal(p2Entry.images.length, 1)
  assert.equal(p2Entry.images[0].data, 'b64:att_ref_1')

  // DSH Step 2 brings both u2 (already sent) and u3 (added during pre-step / burst).
  const step2 = await collect(adapter.stream({
    ...base,
    messages: [u1, assistantFrom('a1', step1), u2, u3],
  }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  assert.equal(textOf(step2), 'COMBINED:b64:att_ref_1:Also add a hat')
  assert.equal(p3Entry.text, 'Also add a hat', 'only the unsent delta u3 was chained')
  assert.equal(harness.cancels.length, 0)
})

test('when concurrent session/prompt is rejected, runtime waits for in-flight built-in tool to finish before tool-boundary session/cancel and continues in-place', async () => {
  let toolStarted
  const waitForToolStarted = new Promise(r => { toolStarted = r })
  let p1Entry
  let toolCompletedBeforeCancel = false

  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1Entry = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'call_fb', name: 'edit_file', title: 'Edit a.ts', kind: 'edit', status: 'in_progress' })
        toolStarted()
      } else if (prompts.length === 2) {
        // Simulate an older/locked agy rejecting concurrent session/prompt.
        entry.reject("Can't add this prompt to session: running prompt busy")
        // Finish the running tool 60ms later — cancel MUST NOT arrive before this!
        setTimeout(() => {
          toolCompletedBeforeCancel = harness.cancels.length === 0
          p1Entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_fb', name: 'edit_file', status: 'completed' })
        }, 60)
      } else {
        // Step 2 in-place prompt on the SAME sessionId!
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FALLBACK_OK:${entry.text}` } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 300, cachedReadTokens: 700, outputTokens: 20, totalTokens: 1020 } })
      }
    },
    onCancel: () => {
      p1Entry.resolve({ stopReason: 'cancelled', usage: { inputTokens: 800, outputTokens: 15, totalTokens: 815 } })
    },
  })

  const { runtime, adapter } = makeRuntime(harness)
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-steer-fb' }
  const u1 = user('u1', 'Edit a.ts')
  const u2 = user('u2', 'Change variable name')

  const step1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitForToolStarted
  runtime.notifyNextStepInput('S-steer-fb', [u2])

  const step1 = await step1Promise
  assert.equal(finishOf(step1).reason.kind, 'stop', 'boundary cancel still finishes as stop for DSH')
  assert.equal(toolCompletedBeforeCancel, true, 'must NEVER cancel while edit_file is still in progress')
  assert.equal(harness.cancels.length, 1, 'sent exactly one session/cancel at tool completed boundary')

  const step2 = await collect(adapter.stream({
    ...base,
    messages: [u1, assistantFrom('a1', step1), u2],
  }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  assert.equal(textOf(step2), 'FALLBACK_OK:Change variable name')
  assert.equal(harness.prompts[2].sessionId, p1Entry.sessionId, 'continued in-place on the SAME ACP session without rebuild')
})

test('does NOT interrupt final streaming prose when no built-in tool is active', async () => {
  let proseStarted
  const waitForProse = new Promise(r => { proseStarted = r })
  let p1Entry

  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1Entry = entry
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First half... ' } })
        proseStarted()
        setTimeout(() => {
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'second half.' } })
          entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 20, totalTokens: 320 } })
        }, 80)
      } else {
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `NEXT:${entry.text}` } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } })
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness)
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-prose' }
  const u1 = user('u1', 'Tell me a story')
  const u2 = user('u2', 'And then?')

  const step1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitForProse
  runtime.notifyNextStepInput('S-prose', [u2])

  const step1 = await step1Promise
  assert.equal(finishOf(step1).reason.kind, 'stop')
  assert.equal(textOf(step1), 'First half... second half.', 'prose finished intact without mid-sentence interruption')
  assert.equal(harness.prompts.length, 1, 'did not send concurrent prompt during final prose')
  assert.equal(harness.cancels.length, 0)

  const step2 = await collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', step1), u2] }))
  assert.equal(textOf(step2), 'NEXT:And then?')
  assert.equal(harness.prompts[1].sessionId, p1Entry.sessionId)
})

test('ignores background context sources and cleans up unclaimed handoff on notifyTurnEnded', async () => {
  let toolStarted
  const waitForToolStarted = new Promise(r => { toolStarted = r })
  let p1Entry

  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1Entry = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'call_bg', name: 'run_command', title: 'work', kind: 'execute', status: 'in_progress' })
        toolStarted()
      } else {
        p1Entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 10, totalTokens: 210 } })
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness)
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-bg' }
  const u1 = user('u1', 'Work')
  const step1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitForToolStarted

  // Background context injection must NOT trigger steering.
  runtime.notifyNextStepInput('S-bg', [
    { id: 'bg1', role: 'user', content: [{ type: 'text', text: 'Current time...' }], source: { kind: 'time-context' } },
    { id: 'bg2', role: 'user', content: [{ type: 'text', text: 'Runtime context...' }], source: { kind: 'runtime-context' } },
  ])
  await new Promise(r => setTimeout(r, 50))
  assert.equal(harness.prompts.length, 1, 'background context sources never trigger mid-turn steer')

  // Now send a real foreground steer, then simulate turn/end (Step 2 rejected) before Step 2 attaches.
  runtime.notifyNextStepInput('S-bg', [user('u2', 'real steer')])
  const step1 = await step1Promise
  assert.equal(finishOf(step1).reason.kind, 'stop')
  assert.equal(harness.prompts.length, 2)
  assert.equal(runtime.status().activeTurns, 1, 'handoff turn is held live awaiting Step 2')

  runtime.notifyTurnEnded('S-bg')
  assert.equal(harness.cancels.length, 1, 'unclaimed handoff cancelled cleanly on turn/end')
  assert.equal(runtime.status().activeTurns, 0)
})

test('consecutive mid-turn steers in the same turn hand off cleanly across 3 steps without cancel', async () => {
  let step1ToolReady
  const wait1 = new Promise(r => { step1ToolReady = r })
  let step2ToolReady
  const wait2 = new Promise(r => { step2ToolReady = r })
  let p1
  let p2

  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_command', title: 'step1', kind: 'execute', status: 'in_progress' })
        step1ToolReady()
      } else if (prompts.length === 2) {
        p2 = entry
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 400, outputTokens: 10, totalTokens: 410 } })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: 'run_command', status: 'completed' })
          entry.update({ sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'run_command', title: 'step2', kind: 'execute', status: 'in_progress' })
          step2ToolReady()
        }, 25)
      } else {
        p2.resolve({ stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 10, totalTokens: 310 } })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', name: 'run_command', status: 'completed' })
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FINAL:${p2.text}|${entry.text}` } })
          entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 200, cachedReadTokens: 500, outputTokens: 20, totalTokens: 720 } })
        }, 25)
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness)
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-multi-steer' }
  const u1 = user('u1', 'Start work')
  const u2 = user('u2', 'Steer A')
  const u3 = user('u3', 'Steer B')

  const s1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await wait1
  runtime.notifyNextStepInput('S-multi-steer', [u2])
  const s1 = await s1Promise
  assert.equal(finishOf(s1).reason.kind, 'stop')

  const s2Promise = collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), u2] }))
  await wait2
  runtime.notifyNextStepInput('S-multi-steer', [u3])
  const s2 = await s2Promise
  assert.equal(finishOf(s2).reason.kind, 'stop')

  const s3 = await collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), u2, assistantFrom('a2', s2), u3] }))
  assert.equal(finishOf(s3).reason.kind, 'stop')
  assert.equal(textOf(s3), 'FINAL:Steer A|Steer B')
  assert.equal(harness.cancels.length, 0)
  assert.equal(harness.prompts.length, 3)
  assert.equal(new Set(harness.prompts.map(p => p.sessionId)).size, 1)
})

test('steers through a silent wait (such as waiting on a native subagent) even after an interim status message', async () => {
  let statusSent
  const waitStatus = new Promise(r => { statusSent = r })
  let p1

  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'sub_1', name: 'invoke_subagent', title: 'image-generator', kind: 'other', status: 'in_progress' })
        entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_1', name: 'invoke_subagent', status: 'completed' })
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Subagent started, waiting...' } })
        statusSent()
        // Keep prompt #1 open silently, mimicking agy waiting on the background subagent.
      } else {
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 400, outputTokens: 15, totalTokens: 415 } })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `SUBAGENT_STEERED:${entry.text}` } })
          entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 200, cachedReadTokens: 300, outputTokens: 20, totalTokens: 520 } })
        }, 20)
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness, { host: { steerCoalesceMs: 15, steerProseQuietMs: 60 } })
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-subagent-wait' }
  const u1 = user('u1', 'Generate an image via subagent')
  const u2 = user('u2', 'Make it blue instead')

  const s1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitStatus
  runtime.notifyNextStepInput('S-subagent-wait', [u2])

  const s1 = await s1Promise
  assert.equal(finishOf(s1).reason.kind, 'stop')
  assert.equal(textOf(s1), 'Subagent started, waiting...', 'interim status line is flushed cleanly in Step 1')
  assert.equal(harness.cancels.length, 0)

  const s2 = await collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), u2] }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(textOf(s2), 'SUBAGENT_STEERED:Make it blue instead')
  assert.equal(harness.prompts.length, 2)
})

const MIRROR_TOOL_SCHEMA = {
  name: NATIVE_MIRROR_TOOL_NAME,
  description: 'mirror',
  parameters: { type: 'object', properties: { tool: { type: 'string' } }, required: ['tool'] },
}

function toolCallsOf(chunks) {
  return chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
}

function toolResultMsg(id, toolCallId, output) {
  return { id, role: 'tool', toolCallId, content: [{ type: 'text', text: output.summary }] }
}

test('native mirror registry scopes agy_native to antigravity agents and strips it from MCP bridge', () => {
  const mirrorTool = createNativeMirrorTool(async (_callId, args) => ({
    tool: args.tool,
    status: 'completed',
    summary: `${args.tool}: completed`,
  }))
  const registry = createNativeMirrorRegistry('antigravity', mirrorTool)

  // Unscoped lookup (UI presenters / replay) resolves the tool.
  assert.equal(registry.get(NATIVE_MIRROR_TOOL_NAME), mirrorTool)
  assert.equal(registry.getAll().length, 1)

  // Antigravity agent sees it; DeepSeek agent does not.
  const agyAgent = { model: { current: () => ({ provider: 'antigravity', model: 'gemini-4-hydrogen' }) } }
  const dsAgent = { model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } }
  assert.equal(registry.get(NATIVE_MIRROR_TOOL_NAME, agyAgent), mirrorTool)
  assert.equal(registry.getAll(agyAgent).length, 1)
  assert.equal(registry.get(NATIVE_MIRROR_TOOL_NAME, dsAgent), undefined)
  assert.equal(registry.getAll(dsAgent).length, 0)

  // Bridge filter strips agy_native in BOTH native and bridge modes.
  const tools = [
    MIRROR_TOOL_SCHEMA,
    { name: 'send_media', description: 'media', parameters: { type: 'object', properties: {} } },
    { name: 'read', description: 'read', parameters: { type: 'object', properties: {} } },
  ]
  assert.deepEqual(filterToolsForEngineMode(tools, 'native').map(t => t.name), ['send_media'])
  assert.deepEqual(filterToolsForEngineMode(tools, 'bridge').map(t => t.name), ['send_media', 'read'])

  // Presentation cards render human-friendly titles.
  assert.equal(mirrorTool.presentCall({ tool: 'read_file', detail: '/tmp/a.ts' }).title, 'agy · read_file (/tmp/a.ts)')
  assert.equal(mirrorTool.presentCall({ tool: NATIVE_WAIT_TOOL_NAME, detail: 'waiting' }).title, 'agy · waiting for background subagent')
  assert.equal(
    mirrorTool.presentResult(
      { tool: NATIVE_WAIT_TOOL_NAME },
      { content: [{ type: 'text', text: 'User interjection received; advancing to next step.' }], isError: false },
    ).title,
    'agy · interjection received, advancing step',
  )

  // Live toggle disables mirror tool for scoped agents while preserving unscoped replay lookup.
  let enabled = false
  const toggled = createNativeMirrorRegistry('antigravity', mirrorTool, () => enabled)
  assert.equal(toggled.get(NATIVE_MIRROR_TOOL_NAME, agyAgent), undefined)
  assert.equal(toggled.getAll(agyAgent).length, 0)
  assert.equal(toggled.get(NATIVE_MIRROR_TOOL_NAME), mirrorTool)
  enabled = true
  assert.equal(toggled.get(NATIVE_MIRROR_TOOL_NAME, agyAgent), mirrorTool)
})

test('mirrors each agy built-in tool step as its own DSH step without extra session/prompt RPCs', async () => {
  const harness = createMockAcpHarness({
    onPrompt: (entry) => {
      // Model step 1: thought 1 + parallel read_file x2 + ignored call_mcp_tool wrapper.
      entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Step 1 thinking' } })
      entry.update({ sessionUpdate: 'tool_call', toolCallId: 'r1', name: 'read_file', title: 'read_file', locations: [{ path: '/a.json' }], status: 'in_progress' })
      entry.update({ sessionUpdate: 'tool_call', toolCallId: 'r2', name: 'read_file', title: 'read_file', locations: [{ path: '/b.json' }], status: 'in_progress' })
      entry.update({ sessionUpdate: 'tool_call', toolCallId: 'mcp_wrap', name: 'call_mcp_tool', title: 'MCP Tool send_media', status: 'in_progress' })
      setTimeout(() => {
        entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'r1', name: 'read_file', status: 'completed' })
        entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'r2', name: 'read_file', status: 'completed' })
        entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'mcp_wrap', name: 'call_mcp_tool', status: 'completed' })
        // Model step 2: thought 2 + edit_file.
        entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Step 2 editing' } })
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', name: 'edit_file', title: 'edit_file', locations: [{ path: '/a.json' }], status: 'in_progress' })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'e1', name: 'edit_file', status: 'completed' })
          // Model step 3: thought 3 + final answer.
          entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Step 3 concluding' } })
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All edits done!' } })
          entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330 } })
        }, 30)
      }, 30)
    },
  })

  const { runtime, adapter } = makeRuntime(harness)
  const base = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-mirror-steps',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const u1 = user('u1', 'Read and edit')

  // DSH Step 1: thought 1 + 2 parallel agy_native(read_file), no [agy] trace noise, call_mcp_tool ignored.
  const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
  assert.equal(finishOf(s1).reason.kind, 'tool-calls')
  assert.equal(reasoningOf(s1), 'Step 1 thinking')
  const calls1 = toolCallsOf(s1)
  assert.equal(calls1.length, 2, 'parallel read_file calls batched into Step 1 (call_mcp_tool filtered out)')
  assert.deepEqual(calls1.map(c => JSON.parse(c.arguments).tool), ['read_file', 'read_file'])

  const out1 = await Promise.all(calls1.map(c => runtime.executeNativeMirrorTool(c.id, JSON.parse(c.arguments))))
  assert.deepEqual(out1.map(o => o.status), ['completed', 'completed'])

  // DSH Step 2: thought 2 + agy_native(edit_file), reusing the SAME ACP turn (still 1 session/prompt).
  const msgs2 = [
    u1,
    assistantFrom('a1', s1),
    toolResultMsg('tr1', calls1[0].id, out1[0]),
    toolResultMsg('tr2', calls1[1].id, out1[1]),
  ]
  const s2 = await collect(adapter.stream({ ...base, messages: msgs2 }))
  assert.equal(finishOf(s2).reason.kind, 'tool-calls')
  assert.equal(reasoningOf(s2), 'Step 2 editing')
  const calls2 = toolCallsOf(s2)
  assert.equal(calls2.length, 1)
  assert.equal(JSON.parse(calls2[0].arguments).tool, 'edit_file')
  const out2 = await runtime.executeNativeMirrorTool(calls2[0].id, JSON.parse(calls2[0].arguments))
  assert.equal(out2.status, 'completed')

  // DSH Step 3: thought 3 + final prose + stop.
  const msgs3 = [...msgs2, assistantFrom('a2', s2), toolResultMsg('tr3', calls2[0].id, out2)]
  const s3 = await collect(adapter.stream({ ...base, messages: msgs3 }))
  assert.equal(finishOf(s3).reason.kind, 'stop')
  assert.equal(reasoningOf(s3), 'Step 3 concluding')
  assert.equal(textOf(s3), 'All edits done!')
  assert.equal(harness.prompts.length, 1, 'entire 3-step native sequence stayed on one ACP prompt')
  assert.equal(harness.cancels.length, 0)
})

test('steers while DSH is awaiting a long-running agy_native tool without cancelling it', async () => {
  let p1
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Running slow shell' } })
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'cmd_slow', name: 'run_command', rawInput: { CommandLine: 'sleep 10' }, status: 'in_progress' })
      } else {
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 10, totalTokens: 310 } })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'cmd_slow', name: 'run_command', status: 'completed' })
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `SLOW_STEERED:${entry.text}` } })
          entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 } })
        }, 25)
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness, { host: { steerCoalesceMs: 15 } })
  const base = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-mirror-steer',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const u1 = user('u1', 'Run slow job')
  const u2 = user('u2', 'Also mention banana')

  const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
  assert.equal(finishOf(s1).reason.kind, 'tool-calls')
  const calls1 = toolCallsOf(s1)
  assert.equal(calls1.length, 1)

  // DSH starts awaiting agy_native(run_command), then user steers mid-execution.
  const execPromise = runtime.executeNativeMirrorTool(calls1[0].id, JSON.parse(calls1[0].arguments))
  runtime.notifyNextStepInput('S-mirror-steer', [u2])
  const out1 = await execPromise
  assert.equal(out1.status, 'running', 'mirror tool yields early so DSH can immediately open Step 2 with steer')
  assert.equal(harness.prompts.length, 1, 'concurrent prompt waits for Step 2 so DSH claims full inbox batch')

  const s2 = await collect(adapter.stream({
    ...base,
    messages: [u1, assistantFrom('a1', s1), toolResultMsg('tr1', calls1[0].id, out1), u2],
  }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(textOf(s2), 'SLOW_STEERED:Also mention banana')
  assert.equal(harness.prompts.length, 2)
  assert.equal(harness.cancels.length, 0)
})

test('auto-commits visible prose via wait_background during a subagent wait across multiple steers', async () => {
  let p1
  let p2
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'sub_1', name: 'invoke_subagent', title: 'timer-10m', status: 'in_progress' })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_1', name: 'invoke_subagent', status: 'completed' })
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到啦喵！已派10分钟子代理' } })
          // Stay silently open waiting on background subagent (no end_turn!).
        }, 20)
      } else if (prompts.length === 2) {
        p2 = entry
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 15, totalTokens: 315 } })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `插话收到:${entry.text}` } })
          // Subagent still alive -> stay silently open again (no end_turn!).
        }, 20)
      } else {
        p2.resolve({ stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 15, totalTokens: 315 } })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'tool_call', toolCallId: 'kill_1', name: 'manage_subagents', title: 'kill subagent', status: 'in_progress' })
          setTimeout(() => {
            entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'kill_1', name: 'manage_subagents', status: 'completed' })
            entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `已停掉:${entry.text}` } })
            entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 } })
          }, 20)
        }, 20)
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness, {
    host: { steerCoalesceMs: 15, backgroundQuietCommitMs: 60 },
  })
  const base = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-subagent-commit',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const u1 = user('u1', '开10分钟子代理')
  const u2 = user('u2', '我喜欢你')
  const u3 = user('u3', '可以停掉子代理了')

  // Step 1: invoke_subagent mirrored as its own DSH step.
  const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
  assert.equal(finishOf(s1).reason.kind, 'tool-calls')
  const calls1 = toolCallsOf(s1)
  assert.equal(JSON.parse(calls1[0].arguments).tool, 'invoke_subagent')
  const out1 = await runtime.executeNativeMirrorTool(calls1[0].id, JSON.parse(calls1[0].arguments))
  assert.equal(out1.status, 'completed')

  // Step 2: visible prose auto-commits after 60ms silence via wait_background (QQ gets it immediately!).
  const msgs2 = [u1, assistantFrom('a1', s1), toolResultMsg('tr1', calls1[0].id, out1)]
  const s2 = await collect(adapter.stream({ ...base, messages: msgs2 }))
  assert.equal(finishOf(s2).reason.kind, 'tool-calls')
  assert.equal(textOf(s2), '收到啦喵！已派10分钟子代理')
  const calls2 = toolCallsOf(s2)
  assert.equal(calls2.length, 1)
  assert.equal(JSON.parse(calls2[0].arguments).tool, NATIVE_WAIT_TOOL_NAME)

  // First interjection while wait_background is active.
  const wait2Promise = runtime.executeNativeMirrorTool(calls2[0].id, JSON.parse(calls2[0].arguments))
  runtime.notifyNextStepInput('S-subagent-commit', [u2])
  const out2 = await wait2Promise
  assert.equal(out2.status, 'yielded')

  // Step 3: bot replies to first interjection; prose ALSO auto-commits via wait_background while subagent stays alive!
  const msgs3 = [...msgs2, assistantFrom('a2', s2), toolResultMsg('tr2', calls2[0].id, out2), u2]
  const s3 = await collect(adapter.stream({ ...base, messages: msgs3 }))
  assert.equal(finishOf(s3).reason.kind, 'tool-calls')
  assert.equal(textOf(s3), '插话收到:我喜欢你')
  const calls3 = toolCallsOf(s3)
  assert.equal(calls3.length, 1)
  assert.equal(JSON.parse(calls3[0].arguments).tool, NATIVE_WAIT_TOOL_NAME)

  // Second interjection while wait_background is active.
  const wait3Promise = runtime.executeNativeMirrorTool(calls3[0].id, JSON.parse(calls3[0].arguments))
  runtime.notifyNextStepInput('S-subagent-commit', [u3])
  const out3 = await wait3Promise
  assert.equal(out3.status, 'yielded')

  // Step 4: manage_subagents mirrored cleanly.
  const msgs4 = [...msgs3, assistantFrom('a3', s3), toolResultMsg('tr3', calls3[0].id, out3), u3]
  const s4 = await collect(adapter.stream({ ...base, messages: msgs4 }))
  assert.equal(finishOf(s4).reason.kind, 'tool-calls')
  const calls4 = toolCallsOf(s4)
  assert.equal(JSON.parse(calls4[0].arguments).tool, 'manage_subagents')
  const out4 = await runtime.executeNativeMirrorTool(calls4[0].id, JSON.parse(calls4[0].arguments))
  assert.equal(out4.status, 'completed')

  // Step 5: final reply + real end_turn.
  const msgs5 = [...msgs4, assistantFrom('a4', s4), toolResultMsg('tr4', calls4[0].id, out4)]
  const s5 = await collect(adapter.stream({ ...base, messages: msgs5 }))
  assert.equal(finishOf(s5).reason.kind, 'stop')
  assert.equal(textOf(s5), '已停掉:可以停掉子代理了')
  assert.equal(harness.prompts.length, 3)
  assert.equal(harness.cancels.length, 0)
})

test('wakes wait_background seamlessly when background subagent finishes on its own (no user steer)', async () => {
  let wakeSubagent
  const harness = createMockAcpHarness({
    onPrompt: (entry) => {
      entry.update({ sessionUpdate: 'tool_call', toolCallId: 'sub_auto', name: 'invoke_subagent', title: 'worker', status: 'completed' })
      entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在等子代理...' } })
      wakeSubagent = () => {
        entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Subagent reported back' } })
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '子代理画好啦！' } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 250, outputTokens: 25, totalTokens: 275 } })
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness, { host: { backgroundQuietCommitMs: 50 } })
  const base = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-subagent-wakeup',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const u1 = user('u1', '画张图')

  // Step 1: invoke_subagent
  const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
  const calls1 = toolCallsOf(s1)
  const out1 = await runtime.executeNativeMirrorTool(calls1[0].id, JSON.parse(calls1[0].arguments))

  // Step 2: interim prose commits via wait_background
  const msgs2 = [u1, assistantFrom('a1', s1), toolResultMsg('tr1', calls1[0].id, out1)]
  const s2 = await collect(adapter.stream({ ...base, messages: msgs2 }))
  assert.equal(textOf(s2), '正在等子代理...')
  const calls2 = toolCallsOf(s2)
  assert.equal(JSON.parse(calls2[0].arguments).tool, NATIVE_WAIT_TOOL_NAME)

  // Subagent finishes 30ms later -> wakes wait_background automatically!
  const waitPromise = runtime.executeNativeMirrorTool(calls2[0].id, JSON.parse(calls2[0].arguments))
  setTimeout(() => wakeSubagent(), 30)
  const out2 = await waitPromise
  assert.equal(out2.status, 'resumed')

  // Step 3: resumes same ACP prompt with zero extra session/prompt RPCs and delivers final answer.
  const msgs3 = [...msgs2, assistantFrom('a2', s2), toolResultMsg('tr2', calls2[0].id, out2)]
  const s3 = await collect(adapter.stream({ ...base, messages: msgs3 }))
  assert.equal(finishOf(s3).reason.kind, 'stop')
  assert.equal(reasoningOf(s3), 'Subagent reported back')
  assert.equal(textOf(s3), '子代理画好啦！')
  assert.equal(harness.prompts.length, 1, 'no extra session/prompt sent when subagent woke up on its own')
})

test('does NOT trigger wait_background on normal non-subagent prose pauses', async () => {
  const harness = createMockAcpHarness({
    onPrompt: (entry) => {
      entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 1... ' } })
      setTimeout(() => {
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Part 2.' } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } })
      }, 110)
    },
  })

  const { adapter } = makeRuntime(harness, { host: { backgroundQuietCommitMs: 40 } })
  const s1 = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-normal-pause',
    tools: [MIRROR_TOOL_SCHEMA],
    messages: [user('u1', 'Say hello')],
  }))
  assert.equal(finishOf(s1).reason.kind, 'stop')
  assert.equal(toolCallsOf(s1).length, 0, 'normal turns without subagent never emit wait_background')
  assert.equal(textOf(s1), 'Part 1... Part 2.')
})

test('Gemini 4 high (holdZeroThoughtText) streams post-tool text immediately and still commits wait_background on zero-thought replies', async () => {
  let p1
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Delegating to Sleep Timer Tester' } })
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'sub_hi', name: 'invoke_subagent', title: 'Sleep Timer Tester', status: 'in_progress' })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_hi', name: 'invoke_subagent', status: 'completed' })
          // Immediately emit visible text with ZERO step-2 thought (exact screenshot repro!).
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到啦喵~！已派10分钟子代理' } })
          // Stay silently open waiting on subagent.
        }, 20)
      } else {
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 15, totalTokens: 315 } })
        setTimeout(() => {
          // Brand-new turn2 ALSO emits zero thought before prose and stays open on subagent!
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `看到了:${entry.text}` } })
        }, 20)
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness, {
    host: { steerCoalesceMs: 15, backgroundQuietCommitMs: 60 },
  })
  const base = {
    provider: 'antigravity',
    model: 'gemini-4-argon',
    reasoningEffort: 'high',
    sessionId: 'S-high-zero-thought',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const u1 = user('u1', '派子代理试试')
  const u2 = user('u2', '看得到我的插话吗')

  // Step 1: thought + invoke_subagent
  const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
  assert.equal(finishOf(s1).reason.kind, 'tool-calls')
  const calls1 = toolCallsOf(s1)
  const out1 = await runtime.executeNativeMirrorTool(calls1[0].id, JSON.parse(calls1[0].arguments))

  // Step 2: zero-thought text right after invoke_subagent must stream immediately AND auto-commit via wait_background.
  const msgs2 = [u1, assistantFrom('a1', s1), toolResultMsg('tr1', calls1[0].id, out1)]
  const s2Chunks = []
  let firstTextDeltaAt = 0
  const s2Start = Date.now()
  for await (const chunk of adapter.stream({ ...base, messages: msgs2 })) {
    if (chunk.type === 'text-delta' && firstTextDeltaAt === 0) firstTextDeltaAt = Date.now() - s2Start
    s2Chunks.push(chunk)
  }
  assert.equal(finishOf(s2Chunks).reason.kind, 'tool-calls')
  assert.equal(textOf(s2Chunks), '收到啦喵~！已派10分钟子代理')
  assert.ok(firstTextDeltaAt < 50, `expected immediate streaming before 60ms quiet commit, got ${firstTextDeltaAt}ms`)
  const calls2 = toolCallsOf(s2Chunks)
  assert.equal(JSON.parse(calls2[0].arguments).tool, NATIVE_WAIT_TOOL_NAME)

  // Steer while wait_background is active -> Step 3 on fresh turn2 with zero thought MUST STILL flush & commit via wait_background!
  const wait2Promise = runtime.executeNativeMirrorTool(calls2[0].id, JSON.parse(calls2[0].arguments))
  runtime.notifyNextStepInput('S-high-zero-thought', [u2])
  const out2 = await wait2Promise
  assert.equal(out2.status, 'yielded')

  const msgs3 = [...msgs2, assistantFrom('a2', s2Chunks), toolResultMsg('tr2', calls2[0].id, out2), u2]
  const s3 = await collect(adapter.stream({ ...base, messages: msgs3 }))
  assert.equal(finishOf(s3).reason.kind, 'tool-calls')
  assert.equal(textOf(s3), '看到了:看得到我的插话吗')
  assert.equal(JSON.parse(toolCallsOf(s3)[0].arguments).tool, NATIVE_WAIT_TOOL_NAME)
  runtime.notifyTurnEnded('S-high-zero-thought')
})
