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
import { isForegroundSteerMessage } from '../lib/acp-session.js'
import { AntigravityRuntime, filterToolsForEngineMode } from '../lib/runtime.js'
import { AcpTurn, pumpStep } from '../lib/conversation.js'
import { renderTranscript, replayPrompt } from '../lib/history.js'
import { createNativeMirrorRegistry, createNativeMirrorTool, NATIVE_MIRROR_TOOL_NAME, NATIVE_WAIT_TOOL_NAME } from '../lib/native-mirror.js'
import { parseConfigureRequest } from '../lib/remote.js'
import { JsonRpcPeer } from '../lib/jsonrpc.js'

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
            mcp: sessions.get(params.sessionId)?.mcp,
            blocks: params.prompt,
            text: params.prompt.filter(b => b.type === 'text').map(b => b.text).join(''),
            images: params.prompt.filter(b => b.type === 'image'),
            resolve: (result) => send({ jsonrpc: '2.0', id, result }),
            reject: (message, code = -32000) => send({ jsonrpc: '2.0', id, error: { code, message } }),
            update: (upd) => update(params.sessionId, upd),
            askPermission: (toolCall) => requestPermission.ask(params.sessionId, toolCall),
          }
          prompts.push(entry)
          Promise.resolve(handlers.onPrompt?.(entry, { prompts, cancels, update })).catch((err) => {
            entry.reject(err instanceof Error ? err.message : String(err))
          })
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
        id: 'default', displayName: '', home: join(home, 'acct'), enabled: true, env: {},
        contextWindow: 0, system: false, visibleModels: [], priority: 1, weight: 1,
      }],
      quotaSource: 'cli',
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
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }),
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

test('same-read ACP updates follow their response continuation even at EOF', async () => {
  const input = new PassThrough(), output = new PassThrough(), order = []
  const closed = Promise.withResolvers()
  const peer = new JsonRpcPeer(input, output, {
    onRequest: () => null, onNotification: name => order.push(name),
    onClose: () => { order.push('end'); closed.resolve() },
  })
  const reply = peer.request('session/prompt', {}).then(() => order.push('reply'))
  input.end('{"jsonrpc":"2.0","id":1,"result":{}}\n{"jsonrpc":"2.0","method":"session/update","params":{}}\n')
  await Promise.all([reply, closed.promise])
  assert.deepEqual(order, ['reply', 'session/update', 'end'])
  output.end()
})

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

test('a steer deferred by streaming prose is not sent again when the next prompt is steered', { timeout: 3000 }, async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers()
  const harness = createMockAcpHarness({ onPrompt(entry, { prompts }) {
    if (prompts.length === 1) {
      entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Prose' } })
      first.resolve(entry)
    } else if (prompts.length === 2) {
      entry.update({ sessionUpdate: 'tool_call', toolCallId: 'read', name: 'read_file', status: 'in_progress' })
      second.resolve(entry)
    } else {
      prompts[1].resolve({ stopReason: 'end_turn' })
      entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final' } })
      entry.resolve({ stopReason: 'end_turn' })
    }
  } })
  const { runtime, adapter } = makeRuntime(harness, { host: { steerProseQuietMs: 5000 } })
  const sessionId = 'S-prose-cleanup'
  const messages = [user('one', 'Start')]
  const ask = () => collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-hydrogen', sessionId, messages: [...messages] }))
  const u2 = user('two', 'First followup'), u3 = user('three', 'New input')
  const step1 = ask()
  const p1 = await first.promise
  runtime.notifyNextStepInput(sessionId, [u2])
  p1.resolve({ stopReason: 'end_turn' })
  messages.push(assistantFrom('a1', await step1), u2)
  const step2 = ask()
  await second.promise
  runtime.notifyNextStepInput(sessionId, [u3])
  messages.push(assistantFrom('a2', await step2), u3)
  assert.equal(harness.prompts[2].text, 'New input')
  assert.equal(textOf(await ask()), 'Final')
  assert.equal(harness.prompts.length, 3)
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
  assert.equal(mirrorTool.environment, 'independent')
  assert.equal(mirrorTool.host, 'independent')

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
  assert.equal(
    mirrorTool.presentResult(
      { tool: NATIVE_WAIT_TOOL_NAME },
      { content: [{ type: 'text', text: 'Request aborted' }], isError: true },
    ).title,
    'agy · background wait failed',
  )
  assert.equal(
    mirrorTool.presentResult(
      { tool: NATIVE_WAIT_TOOL_NAME },
      { content: [{ type: 'text', text: 'Background task cancelled.' }], isError: false },
    ).title,
    'agy · background wait cancelled',
  )
  assert.equal(
    mirrorTool.presentResult(
      { tool: NATIVE_WAIT_TOOL_NAME },
      { content: [{ type: 'text', text: 'Background task completed.' }], isError: false },
    ).title,
    'agy · background task completed',
  )
  assert.equal(
    mirrorTool.presentResult(
      { tool: NATIVE_WAIT_TOOL_NAME },
      { content: [{ type: 'text', text: 'Background task reported new progress.' }], isError: false },
    ).title,
    'agy · background subagent resumed',
  )

  // Live toggle hides mirror tool from getAll() for scoped agents while preserving get() for in-flight calls and replay.
  let enabled = false
  const toggled = createNativeMirrorRegistry('antigravity', mirrorTool, () => enabled)
  assert.equal(toggled.getAll(agyAgent).length, 0)
  assert.equal(toggled.get(NATIVE_MIRROR_TOOL_NAME, agyAgent), mirrorTool)
  assert.equal(toggled.get(NATIVE_MIRROR_TOOL_NAME), mirrorTool)
  assert.equal(toggled.get(NATIVE_MIRROR_TOOL_NAME, dsAgent), undefined)
  enabled = true
  assert.equal(toggled.getAll(agyAgent).length, 1)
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

test('a failed prompt during a native mirror step is not replaced by a new steer', { timeout: 3000 }, async () => {
  const harness = createMockAcpHarness({ onPrompt(entry) {
    entry.update({ sessionUpdate: 'tool_call', toolCallId: 'read-1', name: 'read_file', status: 'in_progress' })
  } })
  const { runtime, adapter } = makeRuntime(harness)
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', sessionId: 'S-error-mirror', tools: [MIRROR_TOOL_SCHEMA] }
  const start = user('u1', 'read')
  const step = await collect(adapter.stream({ ...base, messages: [start] }))
  const [call] = toolCallsOf(step)
  const result = runtime.executeNativeMirrorTool(call.id, JSON.parse(call.arguments))
  harness.prompts[0].reject('You have reached your individual quota limit', -32000)
  const settled = await result
  assert.equal(settled.status, 'failed')
  const messages = [start, assistantFrom('a', step), toolResultMsg('r', call.id, settled), user('u2', 'new input')]
  await assert.rejects(collect(adapter.stream({ ...base, messages })), error => /QUOTA|RATE_LIMIT/.test(error?.code))
  assert.equal(harness.prompts.length, 1)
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

  // The host's unscoped registry is also used for presentation, never for execution.
  const mirror = createNativeMirrorTool((...args) => runtime.executeNativeMirrorTool(...args))
  const args = JSON.parse(calls1[0].arguments)
  const exec = { callId: calls1[0].id, agent: { session: { id: base.sessionId } } }
  await assert.rejects(mirror.execute(args, { callId: exec.callId }), /owning session/)
  await assert.rejects(mirror.execute(args, { ...exec, agent: { session: { id: 'other' } }, signal: AbortSignal.abort() }), /this session/)
  await assert.rejects(mirror.execute(args, { ...exec, callId: 'stale' }), /this session/)
  // DSH starts awaiting agy_native(run_command), then user steers mid-execution.
  const execPromise = mirror.execute(args, exec)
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

test('Gemini 4 high (holdZeroThoughtText) holds zero-thought prose until verifyEndTurn/quiet commit and streams thought-backed prose before quiet commit', async () => {
  let p1
  let step2TextDispatched, step3TextDispatched
  const waitStep2TextDispatched = new Promise((resolve) => { step2TextDispatched = resolve })
  const waitStep3TextDispatched = new Promise((resolve) => { step3TextDispatched = resolve })
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Delegating to Sleep Timer Tester' } })
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'sub_hi', name: 'invoke_subagent', title: 'Sleep Timer Tester', status: 'in_progress' })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_hi', name: 'invoke_subagent', status: 'completed' })
          // Step 2: thought + prose streams immediately before quiet commit.
          entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Status confirmed' } })
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到啦喵~！已派10分钟子代理' } })
          step2TextDispatched()
          // Stay silently open waiting on subagent.
        }, 20)
      } else {
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 15, totalTokens: 315 } })
        setTimeout(() => {
          // Brand-new turn2 emits ZERO thought before prose and stays open on subagent:
          // held until quietCommitMs verifies & flushes it cleanly with wait_background.
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `看到了:${entry.text}` } })
          step3TextDispatched()
        }, 20)
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness, {
    host: { steerCoalesceMs: 15, backgroundQuietCommitMs: 120 },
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

  // Step 2: thought-backed prose must arrive BEFORE the 120ms quiet commit fires wait_background.
  const msgs2 = [u1, assistantFrom('a1', s1), toolResultMsg('tr1', calls1[0].id, out1)]
  const s2Chunks = []
  const s2Done = (async () => {
    for await (const chunk of adapter.stream({ ...base, messages: msgs2 })) s2Chunks.push(chunk)
  })()
  await waitStep2TextDispatched
  await new Promise(r => setTimeout(r, 35))
  assert.equal(textOf(s2Chunks), '收到啦喵~！已派10分钟子代理', 'thought-backed prose emits before quiet commit fires')
  assert.equal(toolCallsOf(s2Chunks).length, 0, 'wait_background must not have fired yet before quiet commit')
  await s2Done
  assert.equal(finishOf(s2Chunks).reason.kind, 'tool-calls')
  const calls2 = toolCallsOf(s2Chunks)
  assert.equal(JSON.parse(calls2[0].arguments).tool, NATIVE_WAIT_TOOL_NAME)

  // Steer while wait_background is active -> Step 3 on fresh turn2 with zero thought MUST BE HELD
  // until quietCommitMs runs verifyEndTurn, then flush prose & commit wait_background.
  const wait2Promise = runtime.executeNativeMirrorTool(calls2[0].id, JSON.parse(calls2[0].arguments))
  runtime.notifyNextStepInput('S-high-zero-thought', [u2])
  const out2 = await wait2Promise
  assert.equal(out2.status, 'yielded')

  const msgs3 = [...msgs2, assistantFrom('a2', s2Chunks), toolResultMsg('tr2', calls2[0].id, out2), u2]
  const s3Chunks = []
  const s3Done = (async () => {
    for await (const chunk of adapter.stream({ ...base, messages: msgs3 })) s3Chunks.push(chunk)
  })()
  await waitStep3TextDispatched
  await new Promise(r => setTimeout(r, 35))
  assert.equal(textOf(s3Chunks), '', 'zero-thought high-effort prose must stay held until quietCommitMs verifyEndTurn')
  await s3Done
  assert.equal(finishOf(s3Chunks).reason.kind, 'tool-calls')
  assert.equal(textOf(s3Chunks), '看到了:看得到我的插话吗')
  assert.equal(JSON.parse(toolCallsOf(s3Chunks)[0].arguments).tool, NATIVE_WAIT_TOOL_NAME)
  runtime.notifyTurnEnded('S-high-zero-thought')
})

test('pumpStep blocks degraded zero-thought prose BEFORE quietCommitMs wait_background leaks text', async () => {
  const turn = new AcpTurn('t_deg', true, true)
  // Simulate a prior step having seen thought; step 2 has zero thought and must STILL verify!
  turn.sawThought = true
  turn.events.push({ kind: 'text', text: 'Degraded zero-thought prose' })
  let verifyCalls = 0
  let cancelCalls = 0
  const emitted = []
  await assert.rejects(async () => {
    for await (const chunk of pumpStep(turn, {
      parkSettleMs: 10,
      backgroundQuietCommitMs: 30,
      shouldCommitBackgroundWait: () => true,
      holdZeroThoughtText: true,
      cancel: () => { cancelCalls++ },
      verifyEndTurn: async (hadZeroThoughtHold) => {
        verifyCalls++
        assert.equal(hadZeroThoughtHold, true)
        return 'degrade'
      },
    })) {
      emitted.push(chunk)
    }
  }, err => err?.code === 'DEGRADED_ROUTE')
  assert.equal(verifyCalls, 1)
  assert.equal(cancelCalls, 1, 'quietCommitMs DEGRADED_ROUTE must cancel the still-open ACP prompt')
  assert.equal(textOf(emitted), '', 'zero-thought degraded prose must never leak before verifyEndTurn')
  assert.equal(toolCallsOf(emitted).length, 0)
})

test('already streamed prose must pass the same quiet-commit check before a wait step is persisted', async () => {
  const turn = new AcpTurn('t_visible', true, true)
  turn.events.push({ kind: 'thought', text: 'Reasoning' })
  turn.events.push({ kind: 'text', text: 'Status update' })
  const emitted = []
  await assert.rejects(async () => {
    for await (const chunk of pumpStep(turn, {
      parkSettleMs: 10, backgroundQuietCommitMs: 15, shouldCommitBackgroundWait: () => true,
      holdZeroThoughtText: true, cancel() {},
      verifyEndTurn: async held => { assert.equal(held, false); return 'degrade' },
    })) emitted.push(chunk)
  }, err => err?.code === 'DEGRADED_ROUTE')
  assert.equal(emitted.some(c => c.type === 'finish' || c.type === 'usage'), false)
  assert.equal(toolCallsOf(emitted).length, 0)
})

test('zero-delay consecutive 3-step steers never lose early p3 chunks across async step transitions', async () => {
  let p1, p2
  let t1Ready, t2Ready
  const waitT1 = new Promise(r => { t1Ready = r })
  const waitT2 = new Promise(r => { t2Ready = r })

  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'tool_1', name: 'run_command', title: 'step1', status: 'in_progress' })
        t1Ready()
      } else if (prompts.length === 2) {
        p2 = entry
        // Immediately resolve p1 synchronously, then start tool_2 synchronously.
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'tool_2', name: 'run_command', title: 'step2', status: 'in_progress' })
        t2Ready()
      } else if (prompts.length === 3) {
        // Resolve p2 AND immediately emit p3's early chunk on the VERY NEXT frame (zero delay!).
        p2.resolve({ stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 5, totalTokens: 125 } })
        entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'EARLY_P3_THOUGHT' } })
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `EARLY_P3:${entry.text}` } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 140, outputTokens: 10, totalTokens: 150 } })
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness, { host: { steerCoalesceMs: 10 } })
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-zero-delay-3' }
  const u1 = user('u1', 'Step 1')
  const u2 = user('u2', 'Steer 2')
  const u3 = user('u3', 'Steer 3')

  const s1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitT1
  runtime.notifyNextStepInput('S-zero-delay-3', [u2])
  const s1 = await s1Promise
  assert.equal(finishOf(s1).reason.kind, 'stop')

  const s2Promise = collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), u2] }))
  await waitT2
  runtime.notifyNextStepInput('S-zero-delay-3', [u3])
  const s2 = await s2Promise
  assert.equal(finishOf(s2).reason.kind, 'stop')

  const s3 = await collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), u2, assistantFrom('a2', s2), u3] }))
  assert.equal(finishOf(s3).reason.kind, 'stop')
  assert.equal(reasoningOf(s3), 'EARLY_P3_THOUGHT', 'zero-delay p3 early thought must not be lost')
  assert.equal(textOf(s3), 'EARLY_P3:Steer 3', 'zero-delay p3 early text must not be lost')
  assert.equal(harness.cancels.length, 0)
})

test('non-busy concurrent prompt error (QUOTA) does NOT cancel running subagent or resend, and dropTurn escapes tool wait without deadlock', async () => {
  // Part A: QUOTA error during subagent wait must NOT call session/cancel or resend p2.
  let p1
  let subDone
  const waitSub = new Promise(r => { subDone = r })
  const harnessA = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'sub_q', name: 'invoke_subagent', title: 'worker', status: 'in_progress' })
        entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_q', name: 'invoke_subagent', status: 'completed' })
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } })
        subDone()
      } else if (prompts.length === 2) {
        entry.reject('You have reached your individual quota limit', -32000)
      }
    },
  })
  const { runtime: rtA, adapter: adA } = makeRuntime(harnessA, {
    host: { steerCoalesceMs: 10, steerProseQuietMs: 40 },
  })
  const baseA = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-quota-no-cancel' }
  const u1 = user('u1', 'Start subagent')
  const u2 = user('u2', 'Steer during quota error')

  const s1Promise = collect(adA.stream({ ...baseA, messages: [u1] }))
  await waitSub
  rtA.notifyNextStepInput('S-quota-no-cancel', [u2])
  // Wait for concurrent steer dispatch + rejection; p1 resolves shortly after.
  await new Promise(r => setTimeout(r, 90))
  p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
  const s1 = await s1Promise
  assert.equal(finishOf(s1).reason.kind, 'stop')
  assert.equal(harnessA.cancels.length, 0, 'QUOTA rejection must NEVER call session/cancel and kill background subagent')
  assert.equal(harnessA.prompts.length, 2, 'QUOTA rejection must NEVER blindly resend the prompt')

  // Part B: aborting while startConcurrentSteerPrompt is waiting for an in-flight tool escapes cleanly (no deadlock).
  let pB1, pB2
  let toolStarted, busyRejected
  const waitTool = new Promise(r => { toolStarted = r })
  const waitBusyRejected = new Promise(r => { busyRejected = r })
  const harnessB = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        pB1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'long_tool', name: 'run_command', title: 'sleep 999', status: 'in_progress' })
        toolStarted()
      } else if (prompts.length === 2) {
        pB2 = entry
        // Reject as concurrent busy while long_tool is still in_progress.
        entry.reject('Prompt already in progress for this session', -32000)
        busyRejected()
      }
    },
  })
  const { runtime: rtB, adapter: adB } = makeRuntime(harnessB, {
    host: { steerCoalesceMs: 10 },
  })
  const baseB = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-abort-no-deadlock',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const sB1 = await collect(adB.stream({ ...baseB, messages: [u1] }))
  await waitTool
  const callsB1 = toolCallsOf(sB1)
  const mirrorExec = rtB.executeNativeMirrorTool(callsB1[0].id, JSON.parse(callsB1[0].arguments))
  // Yield mirror call via steer so Step 2 invokes startConcurrentSteerPrompt -> busy rejection -> tool-boundary wait.
  rtB.notifyNextStepInput('S-abort-no-deadlock', [u2])
  const outB1 = await mirrorExec
  assert.equal(outB1.status, 'running')
  const ac = new AbortController()
  const sB2Promise = collect(adB.stream({
    ...baseB,
    messages: [u1, assistantFrom('a1', sB1), toolResultMsg('tr1', callsB1[0].id, outB1), u2],
    signal: ac.signal,
  }))
  await waitBusyRejected
  await new Promise(r => setTimeout(r, 20))
  const abortStart = Date.now()
  ac.abort()
  const sB2 = await sB2Promise
  const abortElapsed = Date.now() - abortStart
  assert.equal(finishOf(sB2).reason.kind, 'aborted')
  assert.ok(abortElapsed < 1_000, `abort must escape waitForNativeToolsOrEscape & turnSettled promptly, got ${abortElapsed}ms`)
  assert.equal(rtB.status().activeTurns, 0, 'aborted turn must be cleared before dispose')
  assert.ok(pB1 && pB2)
  await rtB.dispose()
  runtimes.pop()
})

test('sparse ACP tool_call_update omitting name/title for an MCP tool does NOT pollute inFlightNativeTools or emit ghost agy_native card', async () => {
  const turn = new AcpTurn('t_sparse', true, true)
  // Initial tool_call has MCP markers.
  turn.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'mcp_42',
    name: 'call_mcp_tool',
    title: 'MCP Tool send_media',
    status: 'in_progress',
  })
  // Sparse update omits name, title, and _meta.
  turn.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'mcp_42',
    status: 'in_progress',
    kind: 'other',
  })
  assert.equal(turn.inFlightNativeTools.size, 0, 'sparse MCP update must not enter inFlightNativeTools')
  assert.equal(turn.mirrorCalls.size, 0, 'sparse MCP update must not emit ghost agy_native call')
  // Child turn inherits known MCP toolCallIds across handoffs (including non-terminal updates with non-MCP kind).
  const child = new AcpTurn('t_sparse_2', true, true)
  child.inheritNativeStateFrom(turn)
  child.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'mcp_42',
    status: 'in_progress',
    kind: 'execute',
  })
  assert.equal(child.inFlightNativeTools.size, 0, 'inherited sparse in_progress MCP update must not enter inFlightNativeTools')
  assert.equal(child.mirrorCalls.size, 0, 'inherited sparse in_progress MCP update with execute kind must not emit ghost card')
  child.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'mcp_42',
    status: 'completed',
  })
  assert.equal(child.inFlightNativeTools.size, 0)
  assert.equal(child.mirrorCalls.size, 0)
})

test('handoff turn already promptEnded with buffered text + Step 2 unsent steer preserves buffered prose and delivers unsent message', async () => {
  let p1, p2
  let t1Started, p2Ended
  const waitT1 = new Promise(r => { t1Started = r })
  const waitP2Ended = new Promise(r => { p2Ended = r })

  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'tc_h1', name: 'run_command', title: 'build', status: 'in_progress' })
        t1Started()
      } else if (prompts.length === 2) {
        p2 = entry
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
        // p2 finishes COMPLETELY before Step 2 enters adapter.stream()!
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P2_BUFFERED|' } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 5, totalTokens: 125 } })
        p2Ended()
      } else if (prompts.length === 3) {
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `P3_EXTRA:${entry.text}` } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 140, outputTokens: 10, totalTokens: 150 } })
      }
    },
  })

  const { runtime, adapter } = makeRuntime(harness, { host: { steerCoalesceMs: 10 } })
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-handoff-ended' }
  const u1 = user('u1', 'Start')
  const u2 = user('u2', 'First steer')
  const u3 = user('u3', 'Second unsent steer')
  const bgTime = { id: 'bg_t', role: 'user', content: [{ type: 'text', text: 'Current time: 19:00' }], source: { kind: 'time-context' } }

  const s1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitT1
  runtime.notifyNextStepInput('S-handoff-ended', [u2])
  const s1 = await s1Promise
  await waitP2Ended
  await new Promise(r => setTimeout(r, 20))
  assert.ok(p2)

  // Step 2 claims u2 AND carries unsent u3 + background time-context (which must be ignored).
  const s2 = await collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), bgTime, u2, u3] }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(textOf(s2), 'P2_BUFFERED|P3_EXTRA:Second unsent steer')
  assert.equal(harness.prompts.length, 3)
  assert.ok(!harness.prompts[2].text.includes('Current time'), 'background time-context must not be sent as unsent steer')
})

test('renderTranscript and renderBlocks keep agy_native neutral and omit synthetic wait_background', async () => {
  const msgs = [
    user('u1', 'check files'),
    {
      id: 'a1',
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking now.' },
        { type: 'tool-call', id: 'mc1', name: NATIVE_MIRROR_TOOL_NAME, arguments: JSON.stringify({ tool: 'read_file', detail: '/tmp/foo.ts' }) },
        { type: 'tool-call', id: 'wc1', name: NATIVE_MIRROR_TOOL_NAME, arguments: JSON.stringify({ tool: NATIVE_WAIT_TOOL_NAME, detail: 'waiting' }) },
      ],
    },
    { id: 't1', role: 'tool', toolCallId: 'mc1', content: [{ type: 'text', text: 'read_file (/tmp/foo.ts): completed' }] },
    { id: 't2', role: 'tool', toolCallId: 'wc1', content: [{ type: 'text', text: 'User interjection received; advancing to next step.' }] },
    {
      id: 'd1',
      role: 'developer',
      content: [
        { type: 'tool-addition', toolName: NATIVE_MIRROR_TOOL_NAME },
        { type: 'tool-removal', toolName: NATIVE_MIRROR_TOOL_NAME },
      ],
    },
  ]
  const rendered = renderTranscript(msgs, false)
  assert.ok(rendered.includes('<native_tool id="mc1" name="read_file">'), 'real native mirror renders neutrally')
  assert.ok(rendered.includes('<native_tool_result id="mc1">\nread_file (/tmp/foo.ts): completed\n</native_tool_result>'))
  assert.ok(!rendered.includes('mcp_dsh_agy_native'), 'must never expose mcp_dsh_agy_native to agy')
  assert.ok(!rendered.includes(NATIVE_WAIT_TOOL_NAME), 'synthetic wait_background must be omitted from replay')
  assert.ok(!rendered.includes('User interjection received'), 'wait_background result must be omitted from replay')
  assert.equal(renderTranscript([msgs[4]], false), '', 'tool-addition/removal for agy_native must render empty')

  // Cold replay via replayPrompt / historyTranscript (per-message packing) must preserve mirrored ID correlation.
  const replayed = await replayPrompt(msgs, [user('u2', 'continue')], async () => undefined)
  const replayedText = replayed.filter(b => b.type === 'text').map(b => b.text).join('\n')
  assert.ok(replayedText.includes('<native_tool id="mc1" name="read_file">'), 'cold replay preserves real native tool')
  assert.ok(replayedText.includes('<native_tool_result id="mc1">\nread_file (/tmp/foo.ts): completed\n</native_tool_result>'), 'cold replay preserves native tool result tag')
  assert.ok(!replayedText.includes('<tool_result id="wc1"'), 'cold replay must omit wait_background tool result')
  assert.ok(!replayedText.includes('User interjection received'), 'cold replay must omit wait_background result text')
  assert.ok(!replayedText.includes('mcp_dsh_agy_native'), 'cold replay must never expose mcp_dsh_agy_native')
})

test('notifyTurnEnded cleans up suspended wait_background turn without steerHandoff, and cancelled prompt settles mirror calls as cancelled', async () => {
  // Part A: pushDone({ stopReason: 'cancelled' }) settles waiting mirror call as 'cancelled'.
  const turn = new AcpTurn('t_cancel', true, true)
  const waitCall = turn.createBackgroundWaitCall('waiting')
  turn.pendingMirrorCalls.set(waitCall.id, waitCall)
  turn.pushDone({ stopReason: 'cancelled' })
  const settled = await waitCall.result.promise
  assert.equal(settled.status, 'cancelled')
  assert.match(settled.summary, /cancelled/i)

  // Part B: filtered ACP retry notice does NOT wake wait_background.
  const turn2 = new AcpTurn('t_retry', true, true)
  const waitCall2 = turn2.createBackgroundWaitCall('waiting')
  turn2.pendingMirrorCalls.set(waitCall2.id, waitCall2)
  turn2.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ API error (attempt 1): transient 503\n' } })
  assert.equal(waitCall2.result.settled, false, 'filtered retry notice must NOT wake wait_background')
  turn2.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Real progress now!' } })
  assert.equal(waitCall2.result.settled, true, 'real emitted prose wakes wait_background')
  assert.equal((await waitCall2.result.promise).status, 'resumed')

  // Part C: notifyTurnEnded cleans up suspended wait_background turn when no steerHandoff exists.
  const harness = createMockAcpHarness({
    onPrompt: (entry) => {
      entry.update({ sessionUpdate: 'tool_call', toolCallId: 'sub_end', name: 'invoke_subagent', title: 'worker', status: 'in_progress' })
      entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_end', name: 'invoke_subagent', status: 'completed' })
      entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting on subagent...' } })
    },
  })
  const { runtime, adapter } = makeRuntime(harness, {
    host: { steerCoalesceMs: 10, backgroundQuietCommitMs: 40 },
  })
  const base = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-turn-end-cleanup',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const u1 = user('u1', 'Run subagent')
  const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
  const c1 = toolCallsOf(s1)
  const o1 = await runtime.executeNativeMirrorTool(c1[0].id, JSON.parse(c1[0].arguments))
  const s2 = await collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), toolResultMsg('tr1', c1[0].id, o1)] }))
  assert.equal(JSON.parse(toolCallsOf(s2)[0].arguments).tool, NATIVE_WAIT_TOOL_NAME)
  assert.equal(runtime.status().activeTurns, 1)

  // Host rejects next step and ends the turn without claiming wait_background.
  runtime.notifyTurnEnded('S-turn-end-cleanup')
  assert.equal(runtime.status().activeTurns, 0, 'notifyTurnEnded must clean up unclaimed suspended wait_background turn')
  assert.equal(harness.cancels.length, 1)
})

test('ACP -32800 cancel error during steerHandedOff maps to clean stop, and parseConfigureRequest handles mirrorNativeSteps', async () => {
  let p1
  let toolStarted
  const waitTool = new Promise(r => { toolStarted = r })
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 't_32800', name: 'run_command', title: 'work', status: 'in_progress' })
        toolStarted()
      } else {
        // Reject p1 with ACP -32800 Request cancelled (legal per ACP v1 cancellation spec).
        p1.reject('Request cancelled', -32800)
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CLEAN_32800' } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
      }
    },
  })
  const { runtime, adapter } = makeRuntime(harness, { host: { steerCoalesceMs: 10 } })
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-32800' }
  const u1 = user('u1', 'Go')
  const u2 = user('u2', 'Steer')

  const s1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitTool
  runtime.notifyNextStepInput('S-32800', [u2])
  const s1 = await s1Promise
  assert.equal(finishOf(s1).reason.kind, 'stop', '-32800 cancel during steerHandedOff must settle cleanly without TRANSPORT error')
  const s2 = await collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), u2] }))
  assert.equal(textOf(s2), 'CLEAN_32800')

  // Live configure toggle for mirrorNativeSteps + remote parser.
  assert.equal(runtime.mirrorNativeSteps(), true)
  const parsed = parseConfigureRequest({ mirrorNativeSteps: false })
  assert.equal(parsed.mirrorNativeSteps, false)
  runtime.configure(parsed)
  assert.equal(runtime.mirrorNativeSteps(), false)
  assert.equal(runtime.status().mirrorNativeSteps, false)
})

async function callMockMcp(server, body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  for (const h of server.headers) headers[h.name.toLowerCase()] = h.value
  const res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify(body) })
  const text = await res.text()
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const events = text.split('\n\n').map(e => e.split('\n').find(l => l.startsWith('data: '))).filter(Boolean).map(l => JSON.parse(l.slice(6)))
    return events.find(e => e.id === body.id)
  }
  return text ? JSON.parse(text) : undefined
}

test('deliverResults catches steered readImage failure gracefully without blocking MCP tool delivery', async () => {
  // Direct unit check on AcpTurn.hasUnsettledParkedCalls() covering the parkSettleMs window:
  const turn = new AcpTurn('t_park_race', true, true)
  assert.equal(turn.hasUnsettledParkedCalls(), false)
  const parked = turn.park('send_media', { kind: 'image' })
  assert.equal(turn.pendingCalls.size, 0, 'not yet moved to pendingCalls during parkSettleMs')
  assert.equal(turn.hasUnsettledParkedCalls(), true, 'hasUnsettledParkedCalls detects parked call during parkSettleMs')
  parked.result.resolve({ content: [{ type: 'text', text: 'ok' }], isError: false })
  assert.equal(turn.hasUnsettledParkedCalls(), false)

  // End-to-end MCP tool call + steered image whose readImage throws: deliverResults must STILL deliver MCP result!
  let imageCalls = 0
  let deliveredMcpText = ''
  const harness = createMockAcpHarness({
    onPrompt: async (entry) => {
      await callMockMcp(entry.mcp, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mock', version: '1.0' } } })
      const mcpResp = await callMockMcp(entry.mcp, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'send_media', arguments: { kind: 'image' } },
      })
      deliveredMcpText = (mcpResp?.result?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n')
      entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MCP_DELIVERED_OK' } })
      entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
    },
  })
  const { adapter } = makeRuntime(harness, {
    host: {
      readImage: async () => {
        imageCalls++
        throw new Error('disk read failed')
      },
    },
  })
  const base = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-img-err',
    tools: [{ name: 'send_media', description: 'send media', parameters: { type: 'object', properties: { kind: { type: 'string' } } } }],
  }
  const u1 = user('u1', 'send a sticker')
  const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
  assert.equal(finishOf(s1).reason.kind, 'tool-calls')
  const mcpCalls = toolCallsOf(s1)
  assert.equal(mcpCalls.length, 1)
  assert.equal(mcpCalls[0].name, 'send_media')

  // Resume with matching MCP tool result + steered user image that fails readImage().
  const uImg = userWithImage('u_img', 'check this too', 'att_bad')
  const s2 = await collect(adapter.stream({
    ...base,
    messages: [
      u1,
      assistantFrom('a1', s1),
      { id: 'tr_mcp', role: 'tool', toolCallId: mcpCalls[0].id, content: [{ type: 'text', text: 'sticker sent' }] },
      uImg,
    ],
  }))
  assert.equal(imageCalls, 1, 'readImage must have been invoked by deliverResults')
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(textOf(s2), 'MCP_DELIVERED_OK')
  assert.ok(deliveredMcpText.includes('sticker sent'), 'original MCP tool result must be delivered')
  assert.ok(deliveredMcpText.includes('[image att_bad unavailable]'), 'failed steered image must degrade to unavailable note')
})

test('turn handoff syncs latest inFlightNativeTools at switch time and late busy rejection after p1 ends resends cleanly', async () => {
  // Part A: tool completing on turn1 between pre-dispatch and p1 settlement must NOT remain stuck in turn2.inFlightNativeTools.
  const t1 = new AcpTurn('t_sync_1', true, true)
  t1.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tool_a', name: 'run_command', title: 'work', status: 'in_progress' })
  const t2 = new AcpTurn('t_sync_2', true, true)
  t2.inheritNativeStateFrom(t1)
  assert.equal(t2.inFlightNativeTools.has('tool_a'), true)
  // tool_a finishes on t1 before conv.turn actually switches to t2.
  t1.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tool_a', name: 'run_command', status: 'completed' })
  t2.inheritNativeStateFrom(t1)
  assert.equal(t2.inFlightNativeTools.size, 0, 'syncing at actual switch clears tools completed on turn1')

  // Part B: busy rejection arriving AFTER previousTurn already ended resends in place without error or cancel.
  let p1
  let toolStarted
  const waitTool = new Promise(r => { toolStarted = r })
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'late_tool', name: 'run_command', title: 'quick', status: 'in_progress' })
        toolStarted()
      } else if (prompts.length === 2) {
        // p1 completes FIRST, then p2's late busy rejection arrives on the wire right after!
        p1.update({ sessionUpdate: 'tool_call_update', toolCallId: 'late_tool', name: 'run_command', status: 'completed' })
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
        setTimeout(() => entry.reject('Prompt already in progress', -32000), 10)
      } else if (prompts.length === 3) {
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `LATE_BUSY_RESENT:${entry.text}` } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 10, totalTokens: 130 } })
      }
    },
  })
  const { runtime, adapter } = makeRuntime(harness, { host: { steerCoalesceMs: 10 } })
  const base = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-late-busy',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const u1 = user('u1', 'Run quick command')
  const u2 = user('u2', 'Follow up immediately')
  const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
  await waitTool
  const calls1 = toolCallsOf(s1)
  const exec1 = runtime.executeNativeMirrorTool(calls1[0].id, JSON.parse(calls1[0].arguments))
  runtime.notifyNextStepInput('S-late-busy', [u2])
  const out1 = await exec1
  const s2 = await collect(adapter.stream({
    ...base,
    messages: [u1, assistantFrom('a1', s1), toolResultMsg('tr1', calls1[0].id, out1), u2],
  }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(textOf(s2), 'LATE_BUSY_RESENT:Follow up immediately')
  assert.equal(harness.cancels.length, 0, 'late busy after p1 ended resends without unnecessary session/cancel')
  assert.equal(harness.prompts.length, 3)
})

test('isForegroundSteerMessage filters DSH ContextFormed & plugin injections, and notifyNextStepCanceled prevents sending canceled steers', async () => {
  for (const kind of ['schedule', 'ptc-mode']) {
    assert.equal(isForegroundSteerMessage({ ...user(kind, 'passive change'), source: { kind } }), false)
  }
  // Part A: ContextFormed passive forms & kind:'plugin' are filtered; real user/QQ/Web/scheduled inputs pass.
  assert.equal(isForegroundSteerMessage({ id: 'm1', role: 'user', content: [{ type: 'text', text: 'memo' }], source: { kind: 'qqbot:people-memo', form: 'instructions' } }), false)
  assert.equal(isForegroundSteerMessage({ id: 'm2', role: 'user', content: [{ type: 'text', text: 'ctx' }], source: { kind: 'plugin', plugin: 'time-context', form: 'snapshot' } }), false)
  assert.equal(isForegroundSteerMessage({ id: 'm3', role: 'user', content: [{ type: 'text', text: 'ref' }], source: { kind: 'session-reference', form: 'recall' } }), false)
  assert.equal(isForegroundSteerMessage({ id: 'm4', role: 'user', content: [{ type: 'text', text: 'notice' }], source: { kind: 'subagent', form: 'notice' } }), false)
  assert.equal(isForegroundSteerMessage({ id: 'm5', role: 'user', content: [{ type: 'text', text: 'plug' }], source: { kind: 'plugin', plugin: 'agent-instructions' } }), false)
  assert.equal(isForegroundSteerMessage({ id: 'u_qq', role: 'user', content: [{ type: 'text', text: '群友插话' }], source: { kind: 'user' } }), true)
  assert.equal(isForegroundSteerMessage({ id: 'u_web', role: 'user', content: [{ type: 'text', text: '界面直发' }], source: { kind: 'user', rpcId: 'req-1' } }), true)
  assert.equal(isForegroundSteerMessage({ id: 'u_sched', role: 'user', content: [{ type: 'text', text: '[定时任务]' }], source: { kind: 'subagent-settled' } }), true)
  assert.equal(isForegroundSteerMessage({ id: 'u_raw', role: 'user', content: [{ type: 'text', text: 'plain' }] }), true)

  // Part B: notifyNextStepCanceled during coalesce window cancels pending steer without dispatching or dropping live turn.
  let p1
  let toolStarted
  const waitTool = new Promise(r => { toolStarted = r })
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'c_tool', name: 'run_command', title: 'work', status: 'in_progress' })
        toolStarted()
      }
    },
  })
  const { runtime, adapter } = makeRuntime(harness, { host: { steerCoalesceMs: 60 } })
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-inbox-cancel' }
  const u1 = user('u1', 'Start work')
  const u2 = user('u2', 'Oops cancel this')

  const s1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitTool
  runtime.notifyNextStepInput('S-inbox-cancel', [u2])
  // User deletes u2 from DSH queue bar before 60ms coalesce window fires.
  runtime.notifyNextStepCanceled('S-inbox-cancel')
  await new Promise(r => setTimeout(r, 90))
  assert.equal(harness.prompts.length, 1, 'canceled next-step message must NEVER be dispatched to agy')
  assert.equal(harness.cancels.length, 0, 'canceling buffered steer must not cancel the active turn')
  p1.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c_tool', name: 'run_command', status: 'completed' })
  p1.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STILL_ALIVE' } })
  p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
  const s1 = await s1Promise
  assert.equal(finishOf(s1).reason.kind, 'stop')
  assert.equal(textOf(s1), 'STILL_ALIVE')
})

test('agent/pre-step content rewrite with same message id invalidates stale handoff and delivers rewritten text', async () => {
  let p1
  let toolStarted
  const waitTool = new Promise(r => { toolStarted = r })
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'rw_tool', name: 'run_command', title: 'work', status: 'in_progress' })
        toolStarted()
      } else if (prompts.length === 2) {
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `STALE:${entry.text}` } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 110, outputTokens: 5, totalTokens: 115 } })
      } else if (prompts.length === 3) {
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `REWRITTEN:${entry.text}` } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 5, totalTokens: 125 } })
      }
    },
  })
  const { runtime, adapter } = makeRuntime(harness, { host: { steerCoalesceMs: 10 } })
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-prestep-rewrite' }
  const u1 = user('u1', 'Start')
  const u2Raw = { id: 'u2', role: 'user', content: [{ type: 'text', text: '帮我停掉' }], source: { kind: 'user', rpcId: 'rpc-1' } }
  // Simulated dsh-qqbot agent/pre-step rewrite keeping the exact same id 'u2':
  const u2Rewritten = { id: 'u2', role: 'user', content: [{ type: 'text', text: '【主人在 DSH 宿主界面直接发送】帮我停掉' }], source: { kind: 'user', rpcId: 'rpc-1' } }

  const s1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitTool
  runtime.notifyNextStepInput('S-prestep-rewrite', [u2Raw])
  const s1 = await s1Promise
  assert.equal(finishOf(s1).reason.kind, 'stop')

  // Step 2 arrives with agent/pre-step rewritten u2 (same id, different content).
  const s2 = await collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), u2Rewritten] }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.ok(textOf(s2).includes('【主人在 DSH 宿主界面直接发送】帮我停掉'), 'model must receive the authoritative post-pre-step rewritten text')
  assert.ok(!textOf(s2).startsWith('STALE:'), 'stale pre-rewrite handoff must not be used')
})

test('failed invoke_subagent resets backgroundSubagentActive and notifyNextStepCanceled preserves an active handoff', async () => {
  // Part A: invoke_subagent starts in_progress then ends failed -> backgroundSubagentActive resets to false.
  const turn = new AcpTurn('t_sub_fail', true, true)
  const states = []
  turn.onBackgroundSubagent = active => states.push(active)
  turn.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sub_f1', name: 'invoke_subagent', title: 'worker', status: 'in_progress' })
  assert.deepEqual(states, [true])
  turn.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_f1', name: 'invoke_subagent', status: 'failed' })
  assert.deepEqual(states, [true, false], 'failed subagent launch must reset backgroundSubagentActive')

  // Part B: canceling a later queued item (u3) via notifyNextStepCanceled must NOT drop an already-dispatched handoff for u2.
  let p1
  let toolStarted, p2Started
  const waitTool = new Promise(r => { toolStarted = r })
  const waitP2 = new Promise(r => { p2Started = r })
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'keep_tool', name: 'run_command', title: 'work', status: 'in_progress' })
        toolStarted()
      } else if (prompts.length === 2) {
        p2Started()
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
        setTimeout(() => {
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `KEPT_U2:${entry.text}` } })
          entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 5, totalTokens: 125 } })
        }, 30)
      }
    },
  })
  const { runtime, adapter } = makeRuntime(harness, { host: { steerCoalesceMs: 10 } })
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-cancel-u3-keep-u2' }
  const u1 = user('u1', 'Start')
  const u2 = user('u2', 'Keep this steer')
  const u3 = user('u3', 'Delete this later steer')

  const s1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitTool
  runtime.notifyNextStepInput('S-cancel-u3-keep-u2', [u2])
  await waitP2
  // User queues u3 then immediately deletes u3 before Step 2 claims u2.
  runtime.notifyNextStepInput('S-cancel-u3-keep-u2', [u3])
  runtime.notifyNextStepCanceled('S-cancel-u3-keep-u2')
  const s1 = await s1Promise
  assert.equal(finishOf(s1).reason.kind, 'stop')
  const s2 = await collect(adapter.stream({ ...base, messages: [u1, assistantFrom('a1', s1), u2] }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(textOf(s2), 'KEPT_U2:Keep this steer')
  assert.equal(harness.cancels.length, 0, 'canceling u3 must not cancel u2 handoff')
})

test('claimed timer-handoff late busy rejection resends in place, and [text, error] handoff preserves error over unsent steer', async () => {
  // Part A: timer pre-dispatch -> p1 ends -> Step 2 claims handoff -> THEN p2 rejects late as busy -> resends cleanly!
  let p1, p2
  let toolStarted, p2Started
  const waitTool = new Promise(r => { toolStarted = r })
  const waitP2 = new Promise(r => { p2Started = r })
  const harnessA = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'late_c', name: 'run_command', title: 'work', status: 'in_progress' })
        toolStarted()
      } else if (prompts.length === 2) {
        p2 = entry
        // p1 ends immediately so Step 1 finishes and Step 2 claims handoff BEFORE p2 rejects as busy!
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
        p2Started()
      } else if (prompts.length === 3) {
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `CLAIMED_LATE_RESENT:${entry.text}` } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 5, totalTokens: 125 } })
      }
    },
  })
  const { runtime: rtA, adapter: adA } = makeRuntime(harnessA, { host: { steerCoalesceMs: 10 } })
  const baseA = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-claimed-late-busy' }
  const u1 = user('u1', 'Go')
  const u2 = user('u2', 'Steer late busy')

  const s1Promise = collect(adA.stream({ ...baseA, messages: [u1] }))
  await waitTool
  rtA.notifyNextStepInput('S-claimed-late-busy', [u2])
  await waitP2
  const s1 = await s1Promise
  // Step 2 starts & claims handoff BEFORE p2 rejects late as busy:
  const s2Promise = collect(adA.stream({ ...baseA, messages: [u1, assistantFrom('a1', s1), u2] }))
  await new Promise(r => setTimeout(r, 25))
  p2.reject('Prompt already in progress for this session', -32000)
  const s2 = await s2Promise
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(textOf(s2), 'CLAIMED_LATE_RESENT:Steer late busy')
  assert.equal(harnessA.prompts.length, 3)

  // Part B: [text, error] on pre-dispatched handoff + Step 2 unsent u3 must surface QUOTA error (not swallow it).
  let pB1
  let toolBStarted, pB2Ended
  const waitToolB = new Promise(r => { toolBStarted = r })
  const waitPB2Ended = new Promise(r => { pB2Ended = r })
  const harnessB = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        pB1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'err_t', name: 'run_command', title: 'work', status: 'in_progress' })
        toolBStarted()
      } else if (prompts.length === 2) {
        pB1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial before quota' } })
        entry.reject('You have reached your individual quota limit', -32000)
        pB2Ended()
      }
    },
  })
  const { runtime: rtB, adapter: adB } = makeRuntime(harnessB, { host: { steerCoalesceMs: 10 } })
  const baseB = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-text-then-error' }
  const u3 = user('u3', 'Unsent extra')

  const sB1Promise = collect(adB.stream({ ...baseB, messages: [u1] }))
  await waitToolB
  rtB.notifyNextStepInput('S-text-then-error', [u2])
  const sB1 = await sB1Promise
  await waitPB2Ended
  await new Promise(r => setTimeout(r, 20))
  await assert.rejects(
    collect(adB.stream({ ...baseB, messages: [u1, assistantFrom('a1', sB1), u2, u3] })),
    err => err?.code === 'QUOTA',
    'queued [text, error] on handoff must surface QUOTA error even when Step 2 brings unsent u3',
  )
})

test('notifyNextStepCanceled invalidates in-flight image-preparing steer batch and structured fingerprint detects image-vs-text rewrite', async () => {
  // Part A: cancel arrives while dispatchMidTurnSteer is awaiting readImage -> canceled batch is NEVER sent!
  let p1
  let toolStarted, releaseImage
  const waitTool = new Promise(r => { toolStarted = r })
  const imageGate = new Promise(r => { releaseImage = r })
  let readStarted
  const waitReadStarted = new Promise(r => { readStarted = r })
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'prep_tool', name: 'run_command', title: 'work', status: 'in_progress' })
        toolStarted()
      }
    },
  })
  const { runtime, adapter } = makeRuntime(harness, {
    host: {
      steerCoalesceMs: 10,
      readImage: async (block) => {
        readStarted()
        await imageGate
        return { data: `b64:${block.attachment.attachmentId}`, mimeType: 'image/png' }
      },
    },
  })
  const base = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-cancel-inflight-prep' }
  const u1 = user('u1', 'Start')
  const uImg = userWithImage('u_img_cancel', 'Cancel me while reading', 'att_1')

  const s1Promise = collect(adapter.stream({ ...base, messages: [u1] }))
  await waitTool
  runtime.notifyNextStepInput('S-cancel-inflight-prep', [uImg])
  await waitReadStarted
  // User cancels the queued image message while readImage is still awaiting!
  runtime.notifyNextStepCanceled('S-cancel-inflight-prep')
  releaseImage()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(harness.prompts.length, 1, 'batch canceled during async readImage must NEVER be dispatched')
  p1.update({ sessionUpdate: 'tool_call_update', toolCallId: 'prep_tool', name: 'run_command', status: 'completed' })
  p1.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CLEAN_FINISH' } })
  p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
  const s1 = await s1Promise
  assert.equal(textOf(s1), 'CLEAN_FINISH')

  // Part B: structured fingerprint distinguishes `{ type: 'image' }` from literal `"[image att_x]"` with same id!
  let pB1
  let toolBStarted
  const waitToolB = new Promise(r => { toolBStarted = r })
  const harnessB = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        pB1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'fp_tool', name: 'run_command', title: 'work', status: 'in_progress' })
        toolBStarted()
      } else if (prompts.length === 2) {
        pB1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 5, totalTokens: 105 } })
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE_TEXT_ONLY' } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 110, outputTokens: 5, totalTokens: 115 } })
      } else if (prompts.length === 3) {
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `FRESH_IMAGES:${entry.images.length}` } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 5, totalTokens: 125 } })
      }
    },
  })
  const { runtime: rtB, adapter: adB } = makeRuntime(harnessB, { host: { steerCoalesceMs: 10 } })
  const baseB = { provider: 'antigravity', model: 'gemini-4-hydrogen', reasoningEffort: 'low', sessionId: 'S-struct-fp' }
  const uTextPlaceholder = user('u_same', '[image att_x]')
  const uRealImage = { id: 'u_same', role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'att_x', width: 10, height: 10 } }], source: { kind: 'user' } }

  const sB1Promise = collect(adB.stream({ ...baseB, messages: [u1] }))
  await waitToolB
  rtB.notifyNextStepInput('S-struct-fp', [uTextPlaceholder])
  const sB1 = await sB1Promise
  const sB2 = await collect(adB.stream({ ...baseB, messages: [u1, assistantFrom('a1', sB1), uRealImage] }))
  assert.equal(textOf(sB2), 'FRESH_IMAGES:1', 'structured fingerprint must invalidate handoff when text placeholder is replaced by real image block')
})

test('inheritNativeStateFrom carries backgroundSubagentCallIds and steerHandedOff skips emitting native-tool', async () => {
  // Part A: backgroundSubagentCallIds transfers across turns; failing sub_1 resets only when no other subagent is active.
  const t1 = new AcpTurn('t_bg_1', true, true)
  const states1 = []
  t1.onBackgroundSubagent = a => states1.push(a)
  t1.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sub_1', name: 'invoke_subagent', title: 'w1', status: 'in_progress' })
  t1.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sub_2', name: 'invoke_subagent', title: 'w2', status: 'in_progress' })
  const t2 = new AcpTurn('t_bg_2', true, true)
  const states2 = []
  t2.onBackgroundSubagent = a => states2.push(a)
  t2.inheritNativeStateFrom(t1)
  t2.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_1', name: 'invoke_subagent', status: 'failed' })
  assert.deepEqual(states2, [], 'sub_2 is still active so backgroundSubagentActive stays true')
  t2.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_2', name: 'invoke_subagent', status: 'failed' })
  assert.deepEqual(states2, [false], 'once all inherited subagents fail, backgroundSubagentActive resets to false')

  // Part B: native-tool entering batch[0] BEFORE steerHandedOff flips during parkSettleMs is still filtered out.
  const tYield = new AcpTurn('t_skip_mirror', true, true)
  tYield.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'late_rf', name: 'read_file', title: 'read_file', status: 'in_progress' })
  setTimeout(() => {
    tYield.steerHandedOff = true
    tYield.pushDone({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } })
  }, 15)
  const chunks = []
  for await (const c of pumpStep(tYield, {
    parkSettleMs: 50,
    maxContinuations: 0,
    continuePrompt: async () => ({ stopReason: 'end_turn' }),
    cancel: () => undefined,
    recordUsage: () => undefined,
  }, undefined)) {
    chunks.push(c)
  }
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.equal(toolCallsOf(chunks).length, 0, 'native-tool in batch[0] must be dropped if steerHandedOff flips during parkSettleMs')
})

test('MCP call parked during mirror-step steer image read preserves deferred steer for deliverResults, and signal abort cleans up active turn', async () => {
  // Part A: MCP call parks while resumeAfterToolStep awaits readImage(steerImage) -> MCP call executes first,
  // and deliverResults delivers BOTH the MCP result AND the deferred steer message!
  let readStarted, releaseRead, mcpParked
  const waitRead = new Promise(r => { readStarted = r })
  const readGate = new Promise(r => { releaseRead = r })
  const waitMcpParked = new Promise(r => { mcpParked = r })
  const origPark = AcpTurn.prototype.park
  AcpTurn.prototype.park = function (...args) {
    const res = origPark.apply(this, args)
    mcpParked()
    return res
  }
  let deliveredMcpText = ''
  try {
    const harness = createMockAcpHarness({
      onPrompt: async (entry) => {
        await callMockMcp(entry.mcp, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mock', version: '1.0' } } })
        // Step 1: native tool starts & yields for steer
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'nt_1', name: 'run_command', title: 'prep', status: 'in_progress' })
        // Wait until Step 2 enters resumeAfterToolStep and starts reading the steered image, THEN fire an MCP tool call!
        await waitRead
        const mcpPromise = callMockMcp(entry.mcp, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'send_media', arguments: { kind: 'image' } },
        })
        // Wait deterministically until turn.park() actually executes before releasing readImage.
        await waitMcpParked
        releaseRead()
        const mcpResp = await mcpPromise
        deliveredMcpText = (mcpResp?.result?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n')
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DEFERRED_STEER_DELIVERED' } })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } })
      },
    })
    const { runtime, adapter } = makeRuntime(harness, {
      host: {
        steerCoalesceMs: 10,
        readImage: async (block) => {
          readStarted()
          await readGate
          return { data: `b64:${block.attachment.attachmentId}`, mimeType: 'image/png' }
        },
      },
    })
    const base = {
      provider: 'antigravity',
      model: 'gemini-4-hydrogen',
      reasoningEffort: 'low',
      sessionId: 'S-defer-steer-mcp',
      tools: [
        MIRROR_TOOL_SCHEMA,
        { name: 'send_media', description: 'media', parameters: { type: 'object', properties: { kind: { type: 'string' } } } },
      ],
    }
    const u1 = user('u1', 'Start')
    const uSteer = userWithImage('u_steer_deferred', 'KEEP_THIS_STEER_TEXT', 'att_def')

    const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
    const c1 = toolCallsOf(s1)
    const mirrorExec = runtime.executeNativeMirrorTool(c1[0].id, JSON.parse(c1[0].arguments))
    runtime.notifyNextStepInput('S-defer-steer-mcp', [uSteer])
    const o1 = await mirrorExec

    // Step 2: resumeAfterToolStep awaits readImage(uSteer); send_media parks during that await -> Step 2 emits send_media!
    const msgs2 = [u1, assistantFrom('a1', s1), toolResultMsg('tr1', c1[0].id, o1), uSteer]
    const s2 = await collect(adapter.stream({ ...base, messages: msgs2 }))
    assert.equal(finishOf(s2).reason.kind, 'tool-calls')
    const c2 = toolCallsOf(s2)
    assert.equal(c2[0].name, 'send_media', 'parked MCP call must be handed to DSH instead of abandoned')

    // Step 3: DSH returns send_media result (with no new messages after it) -> deliverResults MUST still deliver deferred uSteer!
    const msgs3 = [
      ...msgs2,
      assistantFrom('a2', s2),
      { id: 'tr2', role: 'tool', toolCallId: c2[0].id, content: [{ type: 'text', text: 'media ok' }] },
    ]
    const s3 = await collect(adapter.stream({ ...base, messages: msgs3 }))
    assert.equal(finishOf(s3).reason.kind, 'stop')
    assert.equal(textOf(s3), 'DEFERRED_STEER_DELIVERED')
    assert.ok(deliveredMcpText.includes('media ok'), 'MCP result delivered')
    assert.ok(deliveredMcpText.includes('KEEP_THIS_STEER_TEXT'), 'deferred steer text must not be lost when MCP parks mid-read')
  } finally {
    AcpTurn.prototype.park = origPark
  }

  // Part B: aborting options.signal during resumeAfterToolStep readImage tears down the active turn cleanly (no leak).
  const u1 = user('u1', 'Start')
  const uSteer = userWithImage('u_steer_deferred', 'KEEP_THIS_STEER_TEXT', 'att_def')
  let readBStarted, releaseReadB
  const waitReadB = new Promise(r => { readBStarted = r })
  const readBGate = new Promise(r => { releaseReadB = r })
  const harnessB = createMockAcpHarness({
    onPrompt: (entry) => {
      entry.update({ sessionUpdate: 'tool_call', toolCallId: 'ab_nt', name: 'run_command', title: 'work', status: 'in_progress' })
    },
  })
  const { runtime: rtB, adapter: adB } = makeRuntime(harnessB, {
    host: {
      steerCoalesceMs: 10,
      readImage: async (block) => {
        readBStarted()
        await readBGate
        return { data: `b64:${block.attachment.attachmentId}`, mimeType: 'image/png' }
      },
    },
  })
  const baseB = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-abort-read-cleanup',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const sB1 = await collect(adB.stream({ ...baseB, messages: [u1] }))
  const cB1 = toolCallsOf(sB1)
  const mExecB = rtB.executeNativeMirrorTool(cB1[0].id, JSON.parse(cB1[0].arguments))
  rtB.notifyNextStepInput('S-abort-read-cleanup', [uSteer])
  const oB1 = await mExecB
  const ac = new AbortController()
  const sB2Promise = collect(adB.stream({
    ...baseB,
    messages: [u1, assistantFrom('a1', sB1), toolResultMsg('tr1', cB1[0].id, oB1), uSteer],
    signal: ac.signal,
  }))
  await waitReadB
  ac.abort()
  releaseReadB()
  const sB2 = await sB2Promise
  assert.equal(finishOf(sB2).reason.kind, 'aborted')
  assert.equal(rtB.status().activeTurns, 0, 'aborted async readImage must dropTurn and leave zero leaked active turns')
  assert.ok(harnessB.cancels.length >= 1, 'aborted async readImage must cancel the underlying ACP session')
})

test('agy 1.6.x one-shot schedule background handoff settles mirror, commits quiet wait_background, allows steering, and clears on completion', async () => {
  // Part A: unit state machine for single-frame array content handoff + non-schedule false-positive guard
  const tUnit = new AcpTurn('t_sched_unit', true, true)
  const bgStates = []
  tUnit.onBackgroundSubagent = a => bgStates.push(a)
  // Non-object update.content (null / string) must never throw inside onUpdate
  tUnit.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'null_content', content: null })
  tUnit.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'str_content', content: 'raw' })
  // read_file touching a file named schedule.ts must NOT be misclassified as schedule
  tUnit.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'rf_sched',
    name: 'read_file',
    title: 'read_file (src/schedule.ts)',
    status: 'in_progress',
    content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: fake' } }],
  })
  assert.deepEqual(bgStates, [], 'read_file mentioning schedule.ts must not arm backgroundSubagentActive')
  assert.equal(tUnit.inFlightNativeTools.has('rf_sched'), true, 'non-schedule tool stays inFlightNativeTools')
  tUnit.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'rf_sched', status: 'completed' })

  // Single-frame schedule tool_call already carrying array-form handoff text settles immediately as background
  tUnit.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'sched_one',
    name: 'schedule',
    title: 'Run schedule',
    status: 'in_progress',
    content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: task-7' } }],
  })
  assert.deepEqual(bgStates, [true])
  assert.equal(tUnit.inFlightNativeTools.has('sched_one'), false, 'handed-off schedule must not stay in inFlightNativeTools')
  const schedMirror = [...tUnit.mirrorCalls.values()].find(m => m.acpToolCallId === 'sched_one')
  assert.ok(schedMirror?.settled, 'single-frame handed-off schedule mirror must settle immediately')
  assert.equal((await schedMirror.result.promise).status, 'background')
  assert.equal(tUnit.completedMirrors.has('sched_one'), false, 'background handoff must NOT record completedMirrors prematurely')
  // Subsequent sparse in_progress heartbeat must not re-add to inFlightNativeTools
  tUnit.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sched_one', status: 'in_progress' })
  assert.equal(tUnit.inFlightNativeTools.has('sched_one'), false)
  // Coexisting invoke_subagent: completing inherited schedule records completedMirrors WITHOUT clearing backgroundSubagentActive while subagent lives
  tUnit.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sub_coexist', name: 'invoke_subagent', title: 'worker', status: 'completed' })
  const tUnit2 = new AcpTurn('t_sched_unit_2', true, true)
  const bgStates2 = []
  tUnit2.onBackgroundSubagent = a => bgStates2.push(a)
  tUnit2.inheritNativeStateFrom(tUnit)
  tUnit2.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sched_one', status: 'completed' })
  assert.equal(tUnit2.completedMirrors.get('sched_one'), schedMirror.id, 'real ACP completed after background handoff must record completedMirrors across turn handoff')
  assert.deepEqual(bgStates2, [], 'coexisting invoke_subagent keeps backgroundSubagentActive true')
  tUnit2.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sub_coexist', status: 'failed' })
  assert.deepEqual(bgStates2, [false], 'once all background tasks finish/fail, backgroundSubagentActive resets to false')

  // Part A2: synchronous non-handoff schedule completion must NEVER leak backgroundSubagentActive;
  // suppressIncomingUpdates === true still drains inFlightNativeTools on rawOutput handoff;
  // parameterized title (`Run schedule: 10m`) is recognized and failed terminal wakes wait_background with 'failed'.
  const tSync = new AcpTurn('t_sched_sync', true, true)
  const syncBg = []
  tSync.onBackgroundSubagent = a => syncBg.push(a)
  tSync.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sched_sync', title: 'Run schedule: 10m', status: 'in_progress' })
  assert.deepEqual(syncBg, [], 'plain in_progress schedule without handoff does not prematurely flip backgroundSubagentActive')
  tSync.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sched_sync', status: 'completed' })
  assert.deepEqual(syncBg, [], 'synchronous schedule completion without handoff must not leak backgroundSubagentActive')
  assert.ok(tSync.completedMirrors.has('sched_sync'), 'synchronous schedule completion records completedMirrors')

  const tSup = new AcpTurn('t_sched_suppress', true, true)
  let settledCount = 0
  const supBg = []
  tSup.onNativeToolSettled = () => { settledCount++ }
  tSup.onBackgroundSubagent = a => supBg.push(a)
  tSup.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sched_sup', title: 'schedule (60s)', status: 'in_progress' })
  assert.equal(tSup.inFlightNativeTools.has('sched_sup'), true)
  tSup.suppressIncomingUpdates = true
  tSup.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sched_sup',
    status: 'in_progress',
    rawOutput: { content: [{ type: 'text', text: 'Tool is running as a background task with task id: task-sup' }] },
  })
  assert.equal(tSup.inFlightNativeTools.has('sched_sup'), false, 'suppressIncomingUpdates must still drain inFlightNativeTools on schedule handoff')
  assert.equal(settledCount, 1, 'onNativeToolSettled fires even while suppressIncomingUpdates is true')
  assert.deepEqual(supBg, [], 'suppressIncomingUpdates keeps onBackgroundSubagent side-effect suppressed')
  // Once suppression ends, a surviving background schedule reconciles backgroundSubagentActive to true and clears on terminal
  tSup.suppressIncomingUpdates = false
  assert.deepEqual(supBg, [true], 'unsuppressing reconciles surviving background schedule state')
  tSup.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sched_sup', status: 'completed' })
  assert.deepEqual(supBg, [true, false], 'completing reconciled schedule clears backgroundSubagentActive')
  assert.ok(tSup.completedMirrors.has('sched_sup'), 'completing reconciled schedule records completedMirrors')

  // Part A3: handoff arriving on a successor turn after turn handoff still records completedMirrors
  const tPre = new AcpTurn('t_sched_pre', true, true)
  tPre.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sched_xturn', title: 'Run schedule 10m', status: 'in_progress' })
  const xMirror = [...tPre.mirrorCalls.values()].find(m => m.acpToolCallId === 'sched_xturn')
  assert.ok(xMirror, 'Run schedule 10m creates a mirror call')
  const tPost = new AcpTurn('t_sched_post', true, true)
  const postBg = []
  tPost.onBackgroundSubagent = a => postBg.push(a)
  tPost.inheritNativeStateFrom(tPre)
  tPost.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sched_xturn',
    status: 'in_progress',
    rawOutput: { output: { content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: task-deep' } }] } },
  })
  assert.deepEqual(postBg, [true], 'deep rawOutput handoff on successor turn arms backgroundSubagentActive')
  assert.equal(tPost.inFlightNativeTools.has('sched_xturn'), false)
  tPost.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sched_xturn', status: 'completed' })
  assert.equal(tPost.completedMirrors.get('sched_xturn'), xMirror.id, 'completion on successor turn after late handoff still records completedMirrors')
  assert.deepEqual(postBg, [true, false])

  // Part A4: legacy completed-with-handoff frame stays idempotent on duplicate and clears on subsequent non-handoff terminal update
  const tLeg = new AcpTurn('t_sched_legacy', true, true)
  const legBg = []
  tLeg.onBackgroundSubagent = a => legBg.push(a)
  tLeg.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sched_leg', name: 'schedule', status: 'in_progress' })
  tLeg.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sched_leg',
    status: 'completed',
    content: { type: 'text', text: 'Tool is running as a background task with task id: task-leg' },
  })
  assert.deepEqual(legBg, [true])
  // Duplicate handoff frame must stay idempotent and not falsely wake/clear
  tLeg.onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sched_leg',
    status: 'completed',
    content: { type: 'text', text: 'Tool is running as a background task with task id: task-leg' },
  })
  assert.deepEqual(legBg, [true])
  const legWait = tLeg.createBackgroundWaitCall('waiting')
  tLeg.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sched_leg', status: 'completed' })
  assert.deepEqual(legBg, [true, false], 'subsequent non-handoff terminal update clears legacy schedule from backgroundSubagentActive')
  assert.equal((await legWait.result.promise).status, 'resumed')

  // Part A5: refused background schedule maps to refused card title instead of resumed
  const mirrorTool = createNativeMirrorTool(async () => ({ tool: 'wait_background', status: 'refused', summary: 'Scheduled background task refused.' }))
  const refusedPres = mirrorTool.presentResult(
    { tool: NATIVE_WAIT_TOOL_NAME },
    { content: [{ type: 'text', text: 'Scheduled background task refused.' }], isError: false },
  )
  assert.equal(refusedPres.title, 'agy · background wait refused')

  const tFail = new AcpTurn('t_sched_fail', true, true)
  tFail.onUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'sched_f',
    name: 'schedule',
    title: 'Run schedule',
    status: 'in_progress',
    rawOutput: 'Tool is running as a background task with task id: task-f',
  })
  const waitCall = tFail.createBackgroundWaitCall('waiting')
  tFail.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sched_f', status: 'failed' })
  assert.equal((await waitCall.result.promise).status, 'failed', 'failed schedule wakes wait_background with failed status')

  // Part B: full runtime flow — schedule starts in_progress, sparse update hands off to background,
  // transitional prose commits via wait_background, user steers mid-wait without cancelling schedule,
  // and schedule completion finishes cleanly.
  let p1, p2
  const harness = createMockAcpHarness({
    onPrompt: (entry, { prompts }) => {
      if (prompts.length === 1) {
        p1 = entry
        entry.update({ sessionUpdate: 'tool_call', toolCallId: 'sched_bg', name: 'schedule', title: 'Run schedule', status: 'in_progress' })
        // Sparse agy 1.6.x handoff update (keeps status: in_progress!)
        setTimeout(() => {
          entry.update({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'sched_bg',
            status: 'in_progress',
            content: { type: 'text', text: 'Tool is running as a background task with task id: task-9' },
          })
          entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Timer scheduled.' } })
          entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reminder armed for 10 minutes.' } })
        }, 15)
      } else if (prompts.length === 2) {
        p2 = entry
        p1.resolve({ stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 10, totalTokens: 90 } })
        entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Answering steer while timer sleeps.' } })
        entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Got your mid-timer steer!' } })
        entry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sched_bg', status: 'completed' })
        entry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 12, totalTokens: 112 } })
      }
    },
  })
  const { runtime, adapter } = makeRuntime(harness, {
    host: { backgroundQuietCommitMs: 40, steerCoalesceMs: 10 },
  })
  const base = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-schedule-bg',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const u1 = user('u1', 'Remind me in 10 minutes')
  const uSteer = user('u2', 'Are you still awake?')

  // Step 1: emits agy_native · schedule; handoff update settles it as 'background' without waiting 10 minutes
  const s1 = await collect(adapter.stream({ ...base, messages: [u1] }))
  assert.equal(finishOf(s1).reason.kind, 'tool-calls')
  const c1 = toolCallsOf(s1)
  assert.equal(c1.length, 1)
  assert.equal(JSON.parse(c1[0].arguments).tool, 'schedule')
  const o1 = await runtime.executeNativeMirrorTool(c1[0].id, JSON.parse(c1[0].arguments), undefined, 'S-schedule-bg')
  assert.equal(o1.status, 'background')

  // Step 2: transitional prose streams out and auto-commits via wait_background after 40ms quiet window
  const msgs2 = [u1, assistantFrom('a1', s1), toolResultMsg('tr1', c1[0].id, o1)]
  const s2 = await collect(adapter.stream({ ...base, messages: msgs2 }))
  assert.equal(textOf(s2), 'Reminder armed for 10 minutes.')
  assert.equal(finishOf(s2).reason.kind, 'tool-calls')
  const c2 = toolCallsOf(s2)
  assert.equal(JSON.parse(c2[0].arguments).tool, 'wait_background')

  // User steers while wait_background is active -> yields immediately without cancelling session
  const waitExec = runtime.executeNativeMirrorTool(c2[0].id, JSON.parse(c2[0].arguments), undefined, 'S-schedule-bg')
  runtime.notifyNextStepInput('S-schedule-bg', [uSteer])
  const o2 = await waitExec
  assert.equal(o2.status, 'yielded')

  // Step 3: concurrent prompt delivers steer and finishes cleanly
  const msgs3 = [...msgs2, assistantFrom('a2', s2), toolResultMsg('tr2', c2[0].id, o2), uSteer]
  const s3 = await collect(adapter.stream({ ...base, messages: msgs3 }))
  assert.equal(finishOf(s3).reason.kind, 'stop')
  assert.equal(textOf(s3), 'Got your mid-timer steer!')
  assert.equal(harness.cancels.length, 0, 'mid-timer steer must not cancel the sleeping schedule')
  assert.ok(p2 !== undefined)

  // Part C: natural timer expiry (NO user steer) wakes wait_background automatically,
  // records completedMirrors, resets backgroundSubagentActive, and streams the final reminder.
  let naturalEntry
  const natHarness = createMockAcpHarness({
    onPrompt: (entry) => {
      naturalEntry = entry
      entry.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'sched_nat',
        name: 'schedule',
        title: 'Run schedule',
        status: 'in_progress',
        content: { type: 'text', text: 'Tool is running as a background task with task id: task-nat' },
      })
      entry.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Armed natural timer.' } })
      entry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Standing by for timer.' } })
    },
  })
  const { runtime: natRt, adapter: natAd } = makeRuntime(natHarness, {
    host: { backgroundQuietCommitMs: 40, steerCoalesceMs: 10 },
  })
  const natBase = {
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    sessionId: 'S-schedule-natural',
    tools: [MIRROR_TOOL_SCHEMA],
  }
  const n1 = await collect(natAd.stream({ ...natBase, messages: [u1] }))
  const nc1 = toolCallsOf(n1)
  const no1 = await natRt.executeNativeMirrorTool(nc1[0].id, JSON.parse(nc1[0].arguments), undefined, 'S-schedule-natural')
  assert.equal(no1.status, 'background')
  const nMsgs2 = [u1, assistantFrom('na1', n1), toolResultMsg('ntr1', nc1[0].id, no1)]
  const n2 = await collect(natAd.stream({ ...natBase, messages: nMsgs2 }))
  assert.equal(textOf(n2), 'Standing by for timer.')
  const nc2 = toolCallsOf(n2)
  assert.equal(JSON.parse(nc2[0].arguments).tool, 'wait_background')

  // Simulate natural timer firing with zero user steer
  const natWaitExec = natRt.executeNativeMirrorTool(nc2[0].id, JSON.parse(nc2[0].arguments), undefined, 'S-schedule-natural')
  setTimeout(() => {
    naturalEntry.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sched_nat', status: 'completed' })
    naturalEntry.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Time is up!' } })
    naturalEntry.resolve({ stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 8, totalTokens: 98 } })
  }, 15)
  const no2 = await natWaitExec
  assert.equal(no2.status, 'resumed')
  const n3 = await collect(natAd.stream({ ...natBase, messages: [...nMsgs2, assistantFrom('na2', n2), toolResultMsg('ntr2', nc2[0].id, no2)] }))
  assert.equal(finishOf(n3).reason.kind, 'stop')
  assert.equal(textOf(n3), 'Time is up!')
  assert.equal(natRt.conversations.get('S-schedule-natural|main')?.backgroundSubagentActive, false)
})
