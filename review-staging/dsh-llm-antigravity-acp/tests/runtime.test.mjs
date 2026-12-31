// End-to-end tests of the runtime against the scripted fake ACP agent.
import { test, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, utimesSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { acpClientVersion, AntigravityRuntime, compactBridgeTool, DEFAULT_RELAY_AFTER_MS, mapError, MAX_EAGER_BRIDGE_TOOL_BYTES } from '../lib/runtime.js'
import { JsonRpcRemoteError } from '../lib/jsonrpc.js'
import { AntigravityAdapter } from '../lib/adapter.js'
import { COMPACT_ENV, ContextProbe, compactTokens, officialWindow, supportsAcpCompact } from '../lib/context-window.js'
import { Config } from '../lib/config.js'
import { ModelCatalog } from '../lib/catalog.js'
import { classifyAgentNotice, toTokenUsage } from '../lib/conversation.js'
import { EMPTY_INPUT_CONTINUATION, LOCKED_REPLAY_BUDGET_BYTES, replayPrompt } from '../lib/history.js'
import { McpBridge } from '../lib/mcp-bridge.js'
import { assertSupportedAgyVersion, checkUnlock, prepareHome, reapOrphanAntigravityProcesses, resolveAgyBinary, resolvePythonArgv, syncOAuthToken } from '../lib/preflight.js'
import { AntigravityRemote, INVOCATIONS } from '../lib/remote.js'
import { answerPermission, nativeReplayRisk, recordReportedToolCall } from '../lib/tool-bridge.js'
import {
  decodeGenMetadata, decodeStepMetadata,
  evaluateDegradeFingerprint, sessionDbPath,
} from '../lib/usage-db.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-agy.mjs')
chmodSync(fake, 0o755)
const runtimes = []

function makeRuntime(extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agy-acp-test-'))
  const log = join(home, 'prompts.jsonl')
  const initLog = join(home, 'init.jsonl')
  const mcpLog = join(home, 'mcp.jsonl')
  const config = {
    provider: 'antigravity', displayName: 'Antigravity', command: fake, home,
    // The machine account is an ordinary list entry that reuses this Mac's login.
    accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
    contextWindow: 0, defaultEffort: 'high', autoPatch: false, patchScript: join(home, 'missing.py'),
    maxLiveSessions: 16, idleSessionTtlMs: 600_000, parkSettleMs: 80, keepAliveMs: 1_000,
    longDecodeContinuations: 3, warmup: false, quotaTtlMs: 60_000, engineMode: 'bridge', ...extra.config,
  }
  const runtime = new AntigravityRuntime({
    config,
    spawnAcp: (argv, cwd, env) => {
      extra.onSpawnEnv?.(env)
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_INIT: initLog, FAKE_AGY_MCP: mcpLog, ...extra.env }, stdio: ['pipe', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
        terminate: () => child.kill(),
        stderrTail: () => stderr,
      }
    },
    runCommand: async (argv) => ({ code: 0, stdout: argv.includes('--version') ? 'fake-agy 0.0.1' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
    ...extra.host,
  })
  runtimes.push(runtime)
  const prompts = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  const inits = () => existsSync(initLog) ? readFileSync(initLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  const mcps = () => existsSync(mcpLog) ? readFileSync(mcpLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  return { home, runtime, prompts, inits, mcps, adapter: new AntigravityAdapter(runtime, 'Antigravity', () => true) }
}

afterEach(async () => { while (runtimes.length > 0) await runtimes.pop().dispose() })
after(async () => { for (const r of runtimes) await r.dispose() })

const sys = { id: 'sys', role: 'system', content: [{ type: 'text', text: 'You are DSH.' }], source: { kind: 'system-prompt' } }
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (id, content) => ({ id, role: 'assistant', content, source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' } })
const tool = (id, callId, text, isError) => ({ id, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId }, ...isError ? { isError: true } : {} })
const bash = { name: 'bash', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }
const read = { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}
const finishOf = chunks => chunks.at(-1)
const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
const callsOf = chunks => chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
/** Assemble the assistant message DSH would log for one step. */
const assistantFrom = (id, chunks) => assistant(id, chunks.filter(c => c.type === 'block-end').map(c => c.block))

test('single turn streams reasoning, text, exact usage, and the selected model and effort', async () => {
  const { adapter, prompts } = makeRuntime()
  const chunks = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-3.8-flash', reasoningEffort: 'low', sessionId: 'S1', messages: [sys, user('u1', 'hello')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.ok(chunks.some(c => c.type === 'reasoning-delta' && c.text === 'thinking(low)'))
  assert.match(textOf(chunks), /^echo:gemini-3\.8-flash:low:/)
  const usage = chunks.find(c => c.type === 'usage').usage
  assert.deepEqual(usage, { inputTokens: 600, outputTokens: 50, cacheReadTokens: 400, reasoningTokens: 20, totalTokens: 1050 })
  assert.match(prompts()[0].system.replaceAll('\u200b', ''), /primary model of this coding session/)
  assert.doesNotMatch(prompts()[0].system, /DeepSeek Harness/)
})

async function verifiedRuntime(config, onModelsChanged = () => {}) {
  const fixture = makeRuntime({ config: { ...config, patchScript: fake }, host: {
    onModelsChanged,
    runCommand: async argv => ({ code: 0, stderr: '', stdout: argv.includes('--version') ? '1.5.21'
      : argv.includes('--dry-run') ? 'all gates already unlocked' : '{}' }),
  } })
  await fixture.runtime.ensureReady()
  return fixture
}

test('resolveModel declares the context window, three efforts, and in-history system updates', async () => {
  const { adapter } = await verifiedRuntime({ contextWindow: 1_048_576, defaultEffort: 'medium' })
  const info = await adapter.resolveModel('antigravity', 'gemini-4-argon')
  assert.equal(info.context.contextWindow, 1_048_576)
  assert.equal(info.defaultMaxTokens, undefined)
  assert.deepEqual(info.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high'])
  assert.equal(info.reasoning.defaultEffort, 'medium')
  assert.equal(info.systemPromptUpdate, 'in-history')
  const listed = await adapter.listModels('antigravity')
  assert.deepEqual(listed.map(m => m.id), ['gemini-helium', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5', 'claude-sonnet-5-5'])
})

test('a tool call parks, ends the step, and resumes the same ACP turn with the DSH result', async () => {
  const { adapter, prompts } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S2', tools: [bash] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CALL bash {"command":"ls"}')] }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const [call] = callsOf(step1)
  assert.equal(call.name, 'bash')
  assert.deepEqual(JSON.parse(call.arguments), { command: 'ls' })
  assert.deepEqual(prompts()[0].tools, ['bash', 'dsh_await_result', 'dsh_call_tool'])
  const history = [sys, user('u1', 'CALL bash {"command":"ls"}'), assistantFrom('a1', step1), tool('t1', call.id, 'file-a')]
  const step2 = await collect(adapter.stream({ ...base, messages: history }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  assert.equal(textOf(step2), 'RESULT(bash)=file-a')
  assert.deepEqual(step2.find(c => c.type === 'usage').usage, { inputTokens: 300, outputTokens: 50, cacheReadTokens: 200, reasoningTokens: 20, totalTokens: 550 })
  assert.equal(prompts().length, 1, 'tool results resume the running prompt instead of sending a new one')

  // The next user turn reuses the ACP session and sends only the new input.
  const next = [...history, assistantFrom('a2', step2), user('u2', 'second question')]
  const step3 = await collect(adapter.stream({ ...base, messages: next }))
  assert.equal(finishOf(step3).reason.kind, 'stop')
  const third = prompts()[1]
  assert.equal(third.text, 'second question')
  assert.equal(third.session, prompts()[0].session)
})

test('parallel tool calls arrive as one DSH step', async () => {
  const { adapter } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S3', tools: [bash, read] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'PCALL bash {"command":"pwd"} ;; read_file {"path":"a.txt"}')] }))
  const calls = callsOf(step1)
  assert.deepEqual(calls.map(c => c.name).sort(), ['bash', 'read_file'])
  const history = [sys, user('u1', 'x'), assistantFrom('a1', step1), ...calls.map((c, i) => tool(`t${i}`, c.id, `out-${c.name}`))]
  const step2 = await collect(adapter.stream({ ...base, messages: history }))
  assert.match(textOf(step2), /RESULT\(bash\)=out-bash/)
  assert.match(textOf(step2), /RESULT\(read_file\)=out-read_file/)
})

test('changed history rebuilds the session with a transcript replay', async () => {
  const { adapter, prompts } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S4' }
  await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'first')] }))
  // A compaction replaced the earlier history with a summary node.
  const compacted = [sys, user('sum', 'Summary of earlier work'), assistant('a9', [{ type: 'text', text: 'ok' }]), user('u3', 'continue please')]
  await collect(adapter.stream({ ...base, messages: compacted }))
  const replay = prompts()[1]
  assert.notEqual(replay.session, prompts()[0].session)
  assert.match(replay.text, /<dsh_history>[\s\S]*Summary of earlier work[\s\S]*<\/dsh_history>/)
  assert.match(replay.text, /continue please$/)
})

test('a compaction rewrite while a tool call is parked rebuilds instead of resuming the stale turn', async () => {
  const { adapter, prompts } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S22', tools: [bash] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CALL bash {"command":"ls"}')] }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const [call] = callsOf(step1)
  assert.equal(prompts().length, 1)

  // Mid-turn compaction replaced the earlier history with a summary checkpoint.
  // The turn is still parked on the tool result and the history ends with it.
  const compacted = [
    sys,
    user('compact-summary', 'Summary of earlier work: listed the workspace.'),
    assistantFrom('a1', step1),
    tool('t1', call.id, 'file-a'),
  ]
  const step2 = await collect(adapter.stream({ ...base, messages: compacted }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  assert.equal(prompts().length, 2, 'the parked turn must not absorb the compacted history')
  const rebuilt = prompts()[1]
  assert.notEqual(rebuilt.session, prompts()[0].session, 'a new ACP session rebuilds from the compacted history')
  const historyBlock = /<dsh_history>\n([\s\S]*?)\n<\/dsh_history>/.exec(rebuilt.text)
  assert.ok(historyBlock !== null, 'the rebuild sends a <dsh_history> block')
  assert.ok(historyBlock[1].includes('Summary of earlier work: listed the workspace.'))
  assert.ok(historyBlock[1].includes('<tool_call id="' + call.id + '"'))
  assert.ok(historyBlock[1].includes('<tool_result id="' + call.id + '">'))
  assert.ok(historyBlock[1].includes('file-a'))
  assert.ok(rebuilt.text.endsWith(EMPTY_INPUT_CONTINUATION), 'the prompt ends with a live continuation instruction')
  assert.ok(rebuilt.text.trim().length > 0)
})

test('append-only tool results still resume the parked turn in the same ACP session', async () => {
  const { adapter, prompts } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S23', tools: [bash] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CALL bash {"command":"pwd"}')] }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const [call] = callsOf(step1)
  const history = [sys, user('u1', 'CALL bash {"command":"pwd"}'), assistantFrom('a1', step1), tool('t1', call.id, '/workspace')]
  const step2 = await collect(adapter.stream({ ...base, messages: history }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  assert.equal(textOf(step2), 'RESULT(bash)=/workspace')
  assert.equal(prompts().length, 1, 'append-only history resumes in place without opening a new session')
})

test('an empty-input rebuild sends a non-empty continuation prompt after <dsh_history>', async () => {
  const { adapter, prompts } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S24' }
  await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'start')] }))
  // Compaction leaves the history ending in an assistant tool call plus its
  // result, so plan() has no trailing user/developer/system input to deliver.
  const compacted = [
    sys,
    user('compact-summary', 'Summary: earlier work only.'),
    assistant('a1', [{ type: 'tool-call', id: 'agy_old_1', name: 'bash', arguments: '{"command":"ls"}' }]),
    tool('t1', 'agy_old_1', 'file-a'),
  ]
  const chunks = await collect(adapter.stream({ ...base, messages: compacted }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.equal(prompts().length, 2)
  const rebuilt = prompts()[1]
  assert.notEqual(rebuilt.session, prompts()[0].session)
  const historyBlock = /<dsh_history>\n([\s\S]*?)\n<\/dsh_history>/.exec(rebuilt.text)
  assert.ok(historyBlock !== null)
  assert.ok(historyBlock[1].includes('Summary: earlier work only.'))
  assert.ok(historyBlock[1].includes('file-a'))
  assert.ok(rebuilt.text.endsWith(EMPTY_INPUT_CONTINUATION), 'the prompt ends with a live continuation instruction')
  assert.ok(rebuilt.text.trim().length > 0)
})

test('subagent sessions run concurrently while the parent waits on a tool', async () => {
  const { adapter } = makeRuntime()
  const parent = collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'P', tools: [bash], messages: [sys, user('p1', 'CALL bash {"command":"spawn"}')] }))
  const childA = collect(adapter.stream({ provider: 'antigravity', model: 'gemini-3.8-flash', reasoningEffort: 'low', sessionId: 'C1', messages: [sys, user('c1', 'child one')] }))
  const childB = collect(adapter.stream({ provider: 'antigravity', model: 'gemini-3.8-flash', reasoningEffort: 'low', sessionId: 'C2', tools: [read], messages: [sys, user('c2', 'CALL read_file {"path":"b"}')] }))
  const [p, a, b] = await Promise.all([parent, childA, childB])
  assert.equal(finishOf(p).reason.kind, 'tool-calls')
  assert.equal(finishOf(a).reason.kind, 'stop')
  assert.equal(finishOf(b).reason.kind, 'tool-calls')
  const status = runtimes.at(-1).status()
  assert.equal(status.activeTurns, 2)
})

test('a tool that outlives the MCP deadline is relayed through dsh_await_result', async () => {
  const { adapter } = makeRuntime({ host: { relayAfterMs: 150 } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S5', tools: [bash] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CALL bash {"command":"long"}')] }))
  const [call] = callsOf(step1)
  await new Promise(r => setTimeout(r, 700))
  const step2 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'x'), assistantFrom('a1', step1), tool('t1', call.id, 'done-late')] }))
  assert.equal(textOf(step2), 'RESULT(bash)=done-late')
})

test('steering input after tool results reaches the agent with the last result', async () => {
  const { adapter } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S6', tools: [bash] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CALL bash {"command":"ls"}')] }))
  const [call] = callsOf(step1)
  const step2 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'x'), assistantFrom('a1', step1), tool('t1', call.id, 'r'), user('u2', 'also check tests')] }))
  assert.match(textOf(step2), /RESULT\(bash\)=r[\s\S]*also check tests/)
})

test('cancellation aborts the step and the next turn rebuilds', async () => {
  const { adapter, prompts } = makeRuntime()
  const controller = new AbortController()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S7' }
  // Abort a prompt already in flight, independently of cold-start latency.
  const chunks = []
  for await (const chunk of adapter.stream({ ...base, signal: controller.signal, messages: [sys, user('u1', 'SLEEP 2000')] })) {
    chunks.push(chunk)
    if (chunk.type === 'reasoning-delta') controller.abort()
  }
  assert.equal(prompts().length, 1)
  assert.equal(finishOf(chunks).reason.kind, 'aborted')
  await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'SLEEP 2000'), assistant('a1', [{ type: 'text', text: 'partial' }]), user('u2', 'again')] }))
  const rebuilt = prompts().at(-1)
  assert.notEqual(rebuilt.session, prompts()[0].session)
  assert.match(rebuilt.text, /<dsh_history>[\s\S]*partial[\s\S]*<\/dsh_history>[\s\S]*again$/)
})

test('an output-length stop continues automatically (long decode)', async () => {
  const { adapter } = makeRuntime()
  const chunks = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S8', messages: [sys, user('u1', 'MAXTOK write a lot')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.match(textOf(chunks), /^part-one echo:/)
})

test('auxiliary purposes use a separate one-shot session', async () => {
  const { adapter, runtime, prompts } = makeRuntime()
  await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S9', messages: [sys, user('u1', 'main')] }))
  const title = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-3.8-flash', sessionId: 'S9', purpose: 'session-title', messages: [{ role: 'user', content: [{ type: 'text', text: 'title this' }] }] }))
  assert.equal(finishOf(title).reason.kind, 'stop')
  assert.notEqual(prompts()[1].session, prompts()[0].session)
  assert.equal(runtime.status().liveSessions, 1)
})

test('images in user input are sent as ACP image blocks', async () => {
  const { adapter, prompts } = makeRuntime()
  const image = { type: 'image', attachment: { attachmentId: 'img1', width: 10, height: 10, bytes: 3, mediaType: 'image/png' } }
  await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S10', messages: [sys, { id: 'u1', role: 'user', content: [{ type: 'text', text: 'see' }, image], source: { kind: 'user' } }] }))
  assert.equal(prompts()[0].images, 1)
})

test('agent transport retry notices never reach the model output', async () => {
  const { adapter } = makeRuntime()
  const chunks = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S11', messages: [sys, user('u1', 'NOTICE hi')] }))
  assert.doesNotMatch(textOf(chunks), /API error/)
  assert.match(textOf(chunks), /^echo:/)
})

test('agy output-limit continuation notices never reach the model output', async () => {
  const { adapter } = makeRuntime()
  const chunks = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S11b', messages: [sys, user('u1', 'OUTLIMIT hi')] }))
  assert.doesNotMatch(textOf(chunks), /output token limit/)
  assert.doesNotMatch(textOf(chunks), /Retries remaining/)
  assert.match(textOf(chunks), /^echo:/)
})

test('classifyAgentNotice intercepts network-issue and high-traffic warnings without dropping quoted prose', () => {
  assert.deepEqual(
    classifyAgentNotice('\n⚠ There was a network issue connecting to the server, please try again.\n'),
    { kind: 'error', code: 'TRANSPORT', message: 'There was a network issue connecting to the server, please try again.' },
  )
  assert.deepEqual(
    classifyAgentNotice('⚠ Error: There was a network issue connecting to the server, please try again.'),
    { kind: 'error', code: 'TRANSPORT', message: 'There was a network issue connecting to the server, please try again.' },
  )
  assert.deepEqual(classifyAgentNotice('\n⚠ '), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice('⚠ API error (attempt '), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice('There was a network issue connecting'), { kind: 'hold' })
  assert.deepEqual(
    classifyAgentNotice('There was a network issue connecting to the server, please try again.'),
    { kind: 'hold' },
  )
  assert.deepEqual(
    classifyAgentNotice('There was a network issue connecting to the server, please try again', true),
    { kind: 'error', code: 'TRANSPORT', message: 'There was a network issue connecting to the server, please try again.' },
  )
  assert.deepEqual(
    classifyAgentNotice('There was a network issue connecting to the server, please try again. This warning comes from agy.'),
    { kind: 'emit' },
  )
  assert.deepEqual(
    classifyAgentNotice('\n⚠ Our servers are experiencing high traffic right now, please try again in a minute.\n'),
    { kind: 'error', code: 'RATE_LIMIT', message: 'Our servers are experiencing high traffic right now, please try again in a minute.' },
  )
})

test('classifyAgentNotice intercepts terminal RESOURCE_EXHAUSTED 429 notices without dropping quoted prose', () => {
  assert.deepEqual(
    classifyAgentNotice('\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n'),
    { kind: 'error', code: 'RATE_LIMIT', message: 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).' },
  )
  assert.deepEqual(classifyAgentNotice('\n⚠ '), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice('\n⚠ RESOURCE_EXH'), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice('\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has'), { kind: 'hold' })
  assert.deepEqual(
    classifyAgentNotice('\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has', true),
    { kind: 'error', code: 'RATE_LIMIT', message: 'RESOURCE_EXHAUSTED (code 429): Resource has' },
  )
  assert.deepEqual(
    classifyAgentNotice('RESOURCE_EXHAUSTED means the quota is gone.'),
    { kind: 'emit' },
  )
})

const invalidArgument = 'INVALID_ARGUMENT (code 400): Request contains an invalid argument.'
const invalidFrame = `\n⚠ ${invalidArgument}\n`

test('agy 400 notices survive chunk splits without treating explanations as failures', () => {
  for (const prefix of ['⚠ ', '⚠️ Error: ']) {
    const line = prefix + invalidArgument
    for (let i = 1; i < line.length; i++) {
      assert.deepEqual(classifyAgentNotice(line.slice(0, i)), { kind: 'hold' }, line.slice(0, i))
    }
    for (const result of [classifyAgentNotice(`${line}\n`), classifyAgentNotice(line, true)]) {
      assert.deepEqual(result, { kind: 'error', code: 'INVALID_REQUEST', message: invalidArgument })
    }
  }
  for (const prose of [`The error was ${invalidArgument}`, `⚠ INVALID_ARGUMENT means bad input`, `${invalidArgument} Check your request.`, `${invalidFrame}Example only.`]) {
    assert.deepEqual(classifyAgentNotice(prose, true), { kind: 'emit' })
  }
  for (const error of [new Error(`transport error (InvalidArgument, HTTP 400): ${invalidArgument}`),
    new JsonRpcRemoteError('session/prompt', { code: -32000, message: 'INVALID_ARGUMENT (code 400): bad quota context' })]) {
    assert.equal(mapError(error).code, 'INVALID_REQUEST')
  }
})

test('agy 400 after four lazy tool groups: retry with the completed results and expanded tool set, not the broken session', async () => {
  const groups = ['chats', 'status', 'topics', 'links']
  const discovery = groups.reduceRight((afterTool, group) => ({
    tool: { name: 'tool_list', args: { group }, lazy: true }, text: '', afterTool,
  }), { thought: 'planning', chunks: ['\n', '⚠', ' INVAL', 'ID_ARGUMENT (code 400): Request contains an invalid argument.', '\n'] })
  discovery.builtin = { name: 'read_file', kind: 'read' }
  const { adapter, prompts } = makeRuntime({ config: { engineMode: 'native' }, env: {
    FAKE_AGY_EXTRA_MODELS: 'gemini-4-neon', FAKE_AGY_EFFORTS: 'high,xhigh',
    FAKE_AGY_PLAN: JSON.stringify([discovery, { text: 'recovered' }]),
  } })
  const messages = [sys, user('u1', 'lookup')]
  const tools = [{ ...read, name: 'tool_list' }, ...groups.map(name => ({ ...read, name, deferLoading: true }))]
  const options = { provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'xhigh', sessionId: 'discovery-400', tools, messages }
  for (const group of groups) {
    const chunks = await collect(adapter.stream(options))
    const [call] = callsOf(chunks)
    assert.equal(call?.name, 'tool_list')
    assert.equal(JSON.parse(call.arguments).group, group)
    messages.push(assistantFrom(`a-${group}`, chunks), tool(`t-${group}`, call.id, `loaded-${group}`),
      { id: `d-${group}`, role: 'developer', content: [{ type: 'tool-addition', toolName: group }], source: { kind: 'tool-registry' } })
  }
  const leaked = []
  await assert.rejects(async () => {
    for await (const c of adapter.stream(options)) leaked.push(c)
  }, { code: 'ACP_SESSION_REBUILD' })
  assert.ok(adapter.providerRetryPolicy().retryableCodes.includes('ACP_SESSION_REBUILD'))
  assert.equal(textOf(leaked), '')
  assert.equal(leaked.some(c => c.type === 'finish'), false)
  const recovered = await collect(adapter.stream(options))
  assert.equal(textOf(recovered), 'recovered')
  assert.equal(callsOf(recovered).length, 0)
  assert.equal(prompts().length, 2)
  const [first, retry] = prompts()
  assert.notEqual(retry.session, first.session)
  for (const group of groups) {
    assert.ok(!first.tools.includes(group) && retry.tools.includes(group))
    assert.equal(retry.text.split(`loaded-${group}`).length, 2)
  }
  assert.doesNotMatch(retry.text, /INVALID_ARGUMENT/)
  assert.ok(retry.text.endsWith(EMPTY_INPUT_CONTINUATION))
})

test('agy 400 does not blindly retry plain requests, prior commands, or repeated discovery failures', async () => {
  const discovery = { tool: { name: 'tool_list' }, text: invalidFrame }
  const plan = [{ text: invalidFrame }, { ...discovery, builtin: { name: 'run_command', kind: 'execute' } }, discovery, discovery]
  const { adapter, prompts } = makeRuntime({ config: { engineMode: 'native' }, env: { FAKE_AGY_PLAN: JSON.stringify(plan) } })
  const messages = [sys, user('u1', 'hello')]
  const tools = [{ ...read, name: 'tool_list' }]
  const opts = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'bounded-400', messages, tools }
  assert.ok(!adapter.providerRetryPolicy().retryableCodes.includes('INVALID_REQUEST'))
  await assert.rejects(collect(adapter.stream(opts)), { code: 'INVALID_REQUEST' })
  for (const [i, code] of ['NATIVE_ACTION_UNCERTAIN', 'ACP_SESSION_REBUILD', 'INVALID_REQUEST'].entries()) {
    if (i === 1) messages.push(user('u2', 'new request'))
    const chunks = await collect(adapter.stream(opts))
    const [call] = callsOf(chunks)
    messages.push(assistantFrom(`a${i}`, chunks), tool(`result${i}`, call.id, 'loaded'))
    tools.push({ ...read, name: `added${i}` })
    await assert.rejects(collect(adapter.stream(opts)), { code })
  }
  assert.equal(prompts().length, 4)
})

test('agy 400 only rebuilds on generic failure after successful tool discovery, with no partial answer', async () => {
  const cases = [
    { name: 'send' }, { name: 'tool_list', isError: true }, { name: 'tool_list', unchanged: true },
    { name: 'tool_list', chunks: ['partial answer', invalidFrame] },
    { name: 'tool_list', chunks: ['⚠ INVALID_ARGUMENT (code 400): invalid quota field.\n'] },
  ]
  const plan = cases.map(({ name, chunks }) => ({ tool: { name }, text: '', afterTool: { chunks: chunks ?? [invalidFrame] } }))
  const { adapter, prompts } = makeRuntime({ env: { FAKE_AGY_PLAN: JSON.stringify(plan) } })
  for (const [i, { name, isError, unchanged }] of cases.entries()) {
    const tools = [{ ...read, name }]
    const messages = [sys, user(`u${i}`, 'test')]
    const opts = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: `no-replay-${i}`, messages, tools }
    const chunks = await collect(adapter.stream(opts))
    const [call] = callsOf(chunks)
    messages.push(assistantFrom(`a${i}`, chunks), tool(`t${i}`, call.id, 'result', isError))
    if (!unchanged) tools.push({ ...read, name: `new${i}` })
    await assert.rejects(collect(adapter.stream(opts)), { code: 'INVALID_REQUEST' })
  }
  assert.equal(prompts().length, cases.length)
})

test('agy 400 lazy MCP discovery exception is not granted to other servers, actions or display titles', () => {
  const wrapper = { kind: 'execute', name: 'call_mcp_tool', rawInput: { ServerName: 'dsh', ToolName: 'tool_list', Arguments: {} } }
  assert.equal(nativeReplayRisk(wrapper), false)
  for (const other of [{ conflict: true }, { name: 'run_command' }, { name: undefined, title: 'MCP Tool tool_list' },
    { rawInput: { ServerName: 'other', ToolName: 'tool_list' } }, { rawInput: { ServerName: 'dsh', ToolName: 'send' } }]) {
    assert.equal(nativeReplayRisk({ ...wrapper, ...other }), true)
  }
})

test('agy network-issue text warnings fail as retryable TRANSPORT with zero leaked text and rebuild cleanly on retry', async () => {
  const plan = [
    { chunks: ['\n⚠ ', 'There was a network issue ', 'connecting to the server, please try again', '.\n'] },
    { chunks: ['There was a network issue connecting to the server, ', 'please try again'] },
    { chunks: ['There was a network issue connecting to the server, please try again.', ' This sentence is quoted in prose.'] },
    { chunks: ['\n⚠ There was a network issue connecting to the server, please try again.\n', 'recovered answer'] },
    { tool: { name: 'bash', args: { command: 'pwd' } }, afterTool: { chunks: ['\n⚠ There was a network issue connecting to the server, please try again.\n'] } },
    { text: 'after-tool retry ok' },
  ]
  const { adapter, prompts } = makeRuntime({ env: { FAKE_AGY_PLAN: JSON.stringify(plan) } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S11c' }

  const leaked1 = []
  await assert.rejects(
    async () => {
      for await (const chunk of adapter.stream({ ...base, messages: [sys, user('u1', 'ping')] })) leaked1.push(chunk)
    },
    error => error?.code === 'TRANSPORT' && /\[连接中断\] There was a network issue/.test(error.message),
  )
  assert.deepEqual(leaked1, [])

  const leaked2 = []
  await assert.rejects(
    async () => {
      for await (const chunk of adapter.stream({ ...base, messages: [sys, user('u1', 'ping')] })) leaked2.push(chunk)
    },
    error => error?.code === 'TRANSPORT',
  )
  assert.deepEqual(leaked2, [])
  assert.notEqual(prompts()[1].session, prompts()[0].session, 'a failed network turn discards the poisoned ACP session')

  const quoted = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'explain it')] }))
  assert.equal(
    textOf(quoted),
    'There was a network issue connecting to the server, please try again. This sentence is quoted in prose.',
  )

  const recovered = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'explain it'), assistantFrom('a1', quoted), user('u2', 'retry inline')] }))
  assert.equal(textOf(recovered), 'recovered answer')

  const step1 = await collect(adapter.stream({
    ...base,
    sessionId: 'S11d',
    tools: [bash],
    messages: [sys, user('u1', 'run pwd')],
  }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const call = callsOf(step1)[0]
  const step2Messages = [sys, user('u1', 'run pwd'), assistantFrom('a1', step1), tool('t1', call.id, '/workspace')]

  const leakedStep2 = []
  await assert.rejects(
    async () => {
      for await (const chunk of adapter.stream({ ...base, sessionId: 'S11d', tools: [bash], messages: step2Messages })) leakedStep2.push(chunk)
    },
    error => error?.code === 'TRANSPORT',
  )
  assert.deepEqual(leakedStep2, [])

  const retriedStep2 = await collect(adapter.stream({ ...base, sessionId: 'S11d', tools: [bash], messages: step2Messages }))
  assert.equal(finishOf(retriedStep2).reason.kind, 'stop')
  assert.equal(textOf(retriedStep2), 'after-tool retry ok')
})

async function assertRateLimitFailoverOnNotice({ chunksForA, sessionId, leakedPattern }) {
  const rootA = mkdtempSync(join(tmpdir(), 'agy-traffic-a-'))
  const rootB = mkdtempSync(join(tmpdir(), 'agy-traffic-b-'))
  const homeA = join(rootA, 'home')
  const { adapter, runtime } = makeRuntime({
    config: {
      accounts: [
        { id: 'a', displayName: 'A', home: rootA, enabled: true, env: {}, contextWindow: 0, system: false, visibleModels: [], priority: 1, weight: 1 },
        { id: 'b', displayName: 'B', home: rootB, enabled: true, env: {}, contextWindow: 0, system: false, visibleModels: [], priority: 2, weight: 1 },
      ],
    },
    host: {
      spawnAcp: (argv, cwd, env) => {
        const childEnv = { ...process.env, ...env }
        if (env?.HOME === homeA) {
          childEnv.FAKE_AGY_PLAN = JSON.stringify([{ chunks: chunksForA }])
        }
        const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
        let stderr = ''
        child.stderr.on('data', d => { stderr += d })
        return {
          stdin: child.stdin,
          stdout: child.stdout,
          exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
          terminate: () => child.kill(),
          stderrTail: () => stderr,
        }
      },
    },
  })

  const chunks = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-3.8-flash',
    sessionId,
    messages: [sys, user('u1', 'hello failover')],
  }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.doesNotMatch(textOf(chunks), leakedPattern)
  assert.match(textOf(chunks), /^echo:gemini-3\.8-flash:high:hello failover$/)
  assert.equal(runtime.status().lastAccount, 'b')
  assert.equal(runtime.status().accounts.find(row => row.id === 'a').cooldowns.length, 1)
}

test('agy high-traffic text warnings fail as RATE_LIMIT and fail over to a healthy account without leaking text', async () => {
  await assertRateLimitFailoverOnNotice({
    chunksForA: ['\n⚠ Our servers are experiencing high traffic right now, please try again in a minute.\n'],
    sessionId: 'S11e',
    leakedPattern: /high traffic/,
  })
})

test('agy RESOURCE_EXHAUSTED text notice fails as RATE_LIMIT and fails over without leaking text', async () => {
  await assertRateLimitFailoverOnNotice({
    chunksForA: ['\n⚠ RESOURCE_EXHAUSTED (code 429): ', 'Resource has been exhausted (e.g. check quota).\n'],
    sessionId: 'S11f',
    leakedPattern: /RESOURCE_EXHAUSTED/,
  })
})

test('cache reads stay disjoint from the uncached input count', () => {
  const usage = toTokenUsage({ inputTokens: 11_677, outputTokens: 321, cachedReadTokens: 31_377, cachedWriteTokens: 0, totalTokens: 43_375 })
  assert.deepEqual(usage, {
    inputTokens: 11_677,
    outputTokens: 321,
    cacheReadTokens: 31_377,
    totalTokens: 11_677 + 31_377 + 321,
  })
  assert.deepEqual(
    toTokenUsage({ inputTokens: 10, outputTokens: 50 }, 1, 1234.4),
    { inputTokens: 10, outputTokens: 50, totalTokens: 60, decodeMs: 1234 },
  )
  assert.equal('decodeMs' in toTokenUsage({ inputTokens: 10, outputTokens: 50 }, 1, 0), false)
  assert.equal('decodeMs' in toTokenUsage({ inputTokens: 10, outputTokens: 50 }, 1, undefined), false)
  assert.equal(toTokenUsage(undefined), undefined)
})

test('locked replay drops the oldest history, closes the block, and keeps the latest input intact', async () => {
  const { adapter, prompts } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S12' }
  await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'bootstrap')] }))
  const old1 = `OLD-1 ${'x'.repeat(55_000)}`
  const old2 = `OLD-2 ${'y'.repeat(55_000)}`
  const old3 = `OLD-3 ${'z'.repeat(55_000)}`
  const old4 = `OLD-4 ${'w'.repeat(55_000)}`
  const latest = `LATEST ${'keep this question '.repeat(100)}`
  const history = [
    sys,
    user('u1', old1),
    assistant('a1', [{ type: 'text', text: 'ack one' }]),
    user('u2', old2),
    assistant('a2', [{ type: 'text', text: 'ack two' }]),
    user('u3', old3),
    assistant('a3', [{ type: 'text', text: 'ack three' }]),
    user('u4', old4),
    assistant('a4', [{ type: 'text', text: 'ack four' }]),
  ]
  await collect(adapter.stream({ ...base, messages: [...history, user('u9', latest)] }))
  const replay = prompts().at(-1)
  assert.notEqual(replay.session, prompts()[0].session)
  assert.match(replay.text, /^<dsh_history>\n/)
  assert.match(replay.text, /\n<\/dsh_history>\n\nLATEST /)
  assert.ok(replay.text.endsWith(latest))
  assert.ok(!replay.text.includes('OLD-1'))
  assert.ok(!replay.text.includes('OLD-2'))
  assert.ok(replay.text.includes('OLD-3'))
  assert.ok(replay.text.includes('OLD-4'))
  assert.match(replay.text, /Earlier 3 history messages omitted to fit the context replay budget/)
  const inputBytes = Buffer.byteLength(latest, 'utf8')
  assert.ok(LOCKED_REPLAY_BUDGET_BYTES <= 145_000, 'locked replay budget stays safely below agy 1.6.3 ~148 KB USER_INPUT ceiling')
  assert.ok(Buffer.byteLength(replay.text, 'utf8') <= LOCKED_REPLAY_BUDGET_BYTES + inputBytes)

  // A newest non-tool history message slightly above the 140 KB budget is truncated
  // within budget rather than dropping all context on cold replay.
  const hugeUser = user('u_big', `KEEP-PREFIX ${'a'.repeat(145_000)}`)
  const blocks = await replayPrompt([user('u_old', 'older'), hugeUser], [user('u_now', 'short follow-up')], async () => undefined, LOCKED_REPLAY_BUDGET_BYTES)
  const historyBlock = blocks[0]?.type === 'text' ? blocks[0].text : ''
  assert.ok(historyBlock.includes('KEEP-PREFIX'), 'oversized newest user message keeps its leading prefix within budget')
  assert.ok(historyBlock.includes('[message truncated to fit the context replay budget]'))
  assert.ok(Buffer.byteLength(historyBlock, 'utf8') <= LOCKED_REPLAY_BUDGET_BYTES)

  // Oversized assistant message with short text + huge tool-call keeps both prose and truncated tool-call header/args.
  const hugeToolArgs = JSON.stringify({ path: 'src/big.ts', content: `PAYLOAD-HEAD ${'b'.repeat(150_000)}` })
  const mixedAssistant = assistant('a_mixed', [
    { type: 'text', text: 'Writing large file now.' },
    { type: 'tool-call', id: 'tc_big_1', name: 'write', arguments: hugeToolArgs },
  ])
  const mixedBlocks = await replayPrompt([user('u_prev', 'earlier'), mixedAssistant], [user('u_now2', 'continue')], async () => undefined, LOCKED_REPLAY_BUDGET_BYTES)
  const mixedHist = mixedBlocks[0]?.type === 'text' ? mixedBlocks[0].text : ''
  assert.ok(mixedHist.includes('Writing large file now.'), 'mixed assistant keeps leading prose')
  assert.ok(mixedHist.includes('<tool_call id="tc_big_1" name="mcp_dsh_write">'), 'mixed assistant preserves tool-call identity')
  assert.ok(mixedHist.includes('PAYLOAD-HEAD'), 'mixed assistant keeps tool-call arguments prefix')
  assert.ok(mixedHist.includes('[tool call arguments truncated to fit the context replay budget]'))
  assert.ok(Buffer.byteLength(mixedHist, 'utf8') <= LOCKED_REPLAY_BUDGET_BYTES)

  // Oversized pure tool-call assistant message (no prose) must not wipe out history.
  const pureToolAssistant = assistant('a_pure_tool', [
    { type: 'tool-call', id: 'tc_big_2', name: 'write', arguments: hugeToolArgs },
  ])
  const pureBlocks = await replayPrompt([user('u_prev2', 'earlier'), pureToolAssistant], [user('u_now3', 'next')], async () => undefined, LOCKED_REPLAY_BUDGET_BYTES)
  const pureHist = pureBlocks[0]?.type === 'text' ? pureBlocks[0].text : ''
  assert.ok(pureHist.includes('<tool_call id="tc_big_2" name="mcp_dsh_write">'), 'pure tool-call assistant is truncated instead of dropped')
  assert.ok(pureHist.includes('[tool call arguments truncated to fit the context replay budget]'))
  assert.ok(Buffer.byteLength(pureHist, 'utf8') <= LOCKED_REPLAY_BUDGET_BYTES)

  // Oversized system message with cloak=true stays within budget and preserves an uncloaked truncation marker.
  const hugeSystem = { id: 'sys_big', role: 'system', content: [{ type: 'text', text: 'system prompt words '.repeat(9_000) }] }
  const sysBlocks = await replayPrompt([user('u_prev3', 'earlier'), hugeSystem], [user('u_now4', 'go')], async () => undefined, LOCKED_REPLAY_BUDGET_BYTES, true)
  const sysHist = sysBlocks[0]?.type === 'text' ? sysBlocks[0].text : ''
  assert.ok(sysHist.includes('<system_update>\n'))
  assert.ok(sysHist.includes('\n[message truncated to fit the context replay budget]\n</system_update>'), 'cloaked system truncation keeps clean marker')
  assert.ok(Buffer.byteLength(sysHist, 'utf8') <= LOCKED_REPLAY_BUDGET_BYTES)
})

test('live configure updates context window, default effort, and long-decode continuations immediately', async () => {
  let notified = 0
  const { adapter, runtime } = await verifiedRuntime({}, () => { notified++ })
  notified = 0
  const updated = runtime.configure({ contextWindow: 900_000, defaultEffort: 'low', longDecodeContinuations: 8 })
  assert.equal(updated.contextWindow, 900_000)
  assert.equal(updated.configuredContextWindow, 900_000)
  assert.equal(updated.defaultEffort, 'low')
  assert.equal(updated.longDecodeContinuations, 8)
  assert.ok(notified >= 1)
  const info = await adapter.resolveModel('antigravity', 'gemini-4-argon')
  assert.equal(info.context.contextWindow, 900_000)
  assert.equal(info.reasoning.defaultEffort, 'low')
})
test('the ACP client identifies as the official Antigravity client with the agy semver', async () => {
  const argvLog = join(mkdtempSync(join(tmpdir(), 'agy-argv-')), 'argv.jsonl')
  const { adapter, inits } = makeRuntime({ env: { FAKE_AGY_ARGV: argvLog } })
  await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S13', messages: [sys, user('u1', 'hello')] }))
  assert.deepEqual(inits()[0].clientInfo, { name: 'antigravity', version: '0.0.1' })
  const argv = JSON.parse(readFileSync(argvLog, 'utf8').trim().split('\n')[0])
  const flag = argv.indexOf('--override_user_agent_name')
  assert.ok(flag > 0, `agy acp argv carries the user-agent override: ${JSON.stringify(argv)}`)
  assert.equal(argv[flag + 1], 'antigravity')
  assert.equal(argv[0], 'acp')
  assert.equal(argv.includes('--process-per-session'), process.platform !== 'android')
})

test('#26: Windows machine identity and quota come from agy without a plaintext export', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  const { HOME, USERPROFILE } = process.env
  const isolated = mkdtempSync(join(tmpdir(), 'agy-test-wincred-'))
  process.env.HOME = process.env.USERPROFILE = isolated
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    let signedIn = true
    const calls = []
    const { runtime, home } = makeRuntime({ host: {
      runCommand: async argv => {
        calls.push(argv.slice(1))
        if (argv[1] === '--version') return { code: 0, stdout: '1.6.0', stderr: '' }
        if (argv[1] === 'login') return { code: 0, stdout: 'Signed in as local@example.test (Google OAuth).', stderr: '' }
        if (argv[1] === 'usage') return signedIn
          ? { code: 0, stdout: JSON.stringify({ command: { data: { groups: [] } } }), stderr: '' }
          : { code: 1, stdout: '', stderr: 'Error: Please sign in to view account usage.' }
        throw new Error('unexpected command')
      },
    } })
    await runtime.refreshAccountEmails()
    assert.equal(runtime.accounts()[0].homeDir, isolated)
    assert.equal(runtime.accounts()[0].email, 'local@example.test')
    assert.equal((await runtime.quotaFor('default', true)).status, 'ok')
    signedIn = false
    assert.equal((await runtime.quotaFor('default', true)).notSignedIn, true)
    assert.equal(runtime.accounts()[0].email, undefined)
    assert.equal(existsSync(join(home, 'agy', 'antigravity-oauth-token')), false)
    assert.ok(calls.some(args => args.join(' ') === 'login --status'))
    assert.deepEqual(calls.filter(args => args[0] !== '--version' && args[0] !== 'login'), [['usage', '--json'], ['usage', '--json']])
    await runtime.dispose()
  } finally {
    Object.defineProperty(process, 'platform', original)
    if (HOME === undefined) delete process.env.HOME; else process.env.HOME = HOME
    if (USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = USERPROFILE
  }
})

test('#27: Termux runs concurrent sessions over single-process ACP in both engines', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'android' })
  try {
    for (const engineMode of ['native', 'bridge']) {
      const root = mkdtempSync(join(tmpdir(), 'agy-termux-'))
      const argvLog = join(root, 'argv.jsonl')
      const { adapter, mcps } = makeRuntime({
        config: { engineMode, accounts: [{ id: 'android', displayName: '', home: root, enabled: true, env: {}, visibleModels: [], contextWindow: 0 }] },
        env: { FAKE_AGY_ARGV: argvLog },
        onSpawnEnv: env => assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1'),
        host: { runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.5.30' : '{}', stderr: '' }) },
      })
      const replies = await Promise.all(['first', 'second'].map(sessionId => collect(adapter.stream({
        provider: 'antigravity', model: 'gemini-4-argon', sessionId, messages: [sys, user('u1', sessionId)],
      }))))
      assert.ok(replies.every(chunks => finishOf(chunks).reason.kind === 'stop'))
      const argv = JSON.parse(readFileSync(argvLog, 'utf8').trim())
      assert.equal(argv.includes('--process-per-session'), false)
      assert.equal(argv.includes('--agent'), engineMode === 'bridge')
      assert.equal(new Set(mcps().map(entry => entry.session)).size, 2)
    }
  } finally { Object.defineProperty(process, 'platform', original) }
})

test('#27: idle Android front reopens on unified login but not an ordinary refresh', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'android' })
  try {
    const root = mkdtempSync(join(tmpdir(), 'agy-termux-relogin-'))
    const { runtime } = makeRuntime({
      config: { accounts: [{ id: 'android', displayName: '', home: root, enabled: true, env: {}, visibleModels: [], contextWindow: 0 }] },
      host: { runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }) },
    })
    const before = await runtime.ensureReady('android')
    const dir = join(root, 'home', '.gemini', 'antigravity-cli')
    mkdirSync(dir, { recursive: true })
    const token = join(dir, 'antigravity-oauth-token-unified')
    writeFileSync(token, JSON.stringify({ id_token_email: 'fresh@example.test' }))
    writeFileSync(`${token}-session`, '')
    const active = await runtime.ensureReady('android')
    assert.notEqual(before, active)
    assert.ok(existsSync(join(root, 'gemini', 'agy', 'antigravity-oauth-token-unified-session')))
    writeFileSync(token, JSON.stringify({ id_token_email: 'fresh@example.test', token: { access_token: 'updated' } }))
    assert.equal(await runtime.ensureReady('android'), active)
    await runtime.dispose()
  } finally { Object.defineProperty(process, 'platform', original) }
})

test('acpClientVersion keeps the agy semver and falls back to 1.5.5', () => {
  assert.equal(acpClientVersion('Antigravity CLI 1.5.7'), '1.5.7')
  assert.equal(acpClientVersion('v1.6.0-beta.2'), '1.6.0')
  assert.equal(acpClientVersion('unknown'), '1.5.5')
})

test('every endpoint-advertised family including Sonnet and GPT-OSS appears in the picker and resolves cleanly', async () => {
  const { adapter } = makeRuntime()
  const listed = (await adapter.listModels('antigravity')).map(m => m.id)
  assert.deepEqual(listed, ['gemini-helium', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'claude-opus-5-5', 'claude-sonnet-5-5'])
  const helium = await adapter.resolveModel('antigravity', 'gemini-helium')
  assert.equal(helium.name, 'Gemini Helium')
  assert.deepEqual(helium.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  const hydrogen = await adapter.resolveModel('antigravity', 'gemini-4-hydrogen')
  assert.deepEqual(hydrogen.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(hydrogen.context.contextWindow, 256_000)
  const neon = await adapter.resolveModel('antigravity', 'gemini-4-neon')
  assert.deepEqual(neon.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  const claude = await adapter.resolveModel('antigravity', 'claude-opus-5-5')
  assert.deepEqual(claude.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'max'])
  assert.equal(claude.context.contextWindow, 256_000)
  const sonnet = await adapter.resolveModel('antigravity', 'claude-sonnet-5-5')
  assert.deepEqual(sonnet.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'max'])
  const gpt = await adapter.resolveModel('antigravity', 'gpt-oss-120b-medium')
  assert.equal(gpt.reasoning, undefined)
  assert.equal(gpt.context.contextWindow, 131_072)
})

test('Claude honors the requested thinking level', async () => {
  const { adapter, prompts } = makeRuntime()
  const chunks = await collect(adapter.stream({ provider: 'antigravity', model: 'claude-opus-5-5', reasoningEffort: 'high', sessionId: 'S14', messages: [sys, user('u1', 'hello')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.equal(prompts()[0].model, 'claude-opus-5-5')
  assert.equal(prompts()[0].level, 'high')
})

test('a live session folds availableModels into per-family efforts', async () => {
  const { adapter } = makeRuntime()
  await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S16', messages: [sys, user('u1', 'hello')] }))
  const claude = await adapter.resolveModel('antigravity', 'claude-opus-5-5')
  assert.deepEqual(claude.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high'])
  const listed = (await adapter.listModels('antigravity')).map(m => m.id)
  assert.deepEqual(listed, ['gemini-4-argon', 'gemini-3.8-flash', 'claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-oss-120b-medium'])
})

test('a hidden fixed-effort family still runs at medium without a thought_level write', async () => {
  const { adapter, prompts } = makeRuntime()
  const chunks = await collect(adapter.stream({ provider: 'antigravity', model: 'gpt-oss-120b-medium', reasoningEffort: 'high', sessionId: 'S15', messages: [sys, user('u1', 'hello')] }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.match(textOf(chunks), /^echo:gpt-oss-120b-medium:medium:/)
  assert.equal(prompts()[0].level, 'medium')
})

test('oversized tool schemas compact below agy eager cutoff and dsh_call_tool dispatches native calls', async () => {
  const hugeTool = {
    name: 'bash',
    description: `${'Execute a bash command and return stdout/stderr. '.repeat(25)}Provide description first.`,
    inputSchema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Verbose example description. '.repeat(20) },
        command: { type: 'string', description: 'Command string to run. '.repeat(20) },
        sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'Escalation mode. '.repeat(20) },
      },
      required: ['description', 'command'],
    },
  }
  assert.ok(Buffer.byteLength(JSON.stringify(hugeTool), 'utf8') > 2200)
  const compacted = compactBridgeTool(hugeTool)
  assert.ok(Buffer.byteLength(JSON.stringify(compacted), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES)
  assert.deepEqual(compacted.inputSchema.required, ['description', 'command'])
  assert.deepEqual(compacted.inputSchema.properties.sandbox_permissions.enum, ['workspace-write', 'danger-full-access'])

  const { adapter } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S17', tools: [bash] }
  const step1 = await collect(adapter.stream({
    ...base,
    messages: [sys, user('u1', 'CALL dsh_call_tool {"name":"mcp_dsh_bash","arguments":{"command":"pwd"}}')],
  }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const [call] = callsOf(step1)
  assert.equal(call.name, 'bash')
  assert.deepEqual(JSON.parse(call.arguments), { command: 'pwd' })
  const history = [sys, user('u1', 'x'), assistantFrom('a1', step1), tool('t1', call.id, '/workspace')]
  const step2 = await collect(adapter.stream({ ...base, messages: history }))
  assert.equal(textOf(step2), 'RESULT(dsh_call_tool)=/workspace')
})

test('permission gate rejects spoofed native tools and grants genuinely reported bridge calls', async () => {
  const { adapter } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S25', tools: [bash, read] }

  // ① A native tool whose rawInput merely embeds "mcp_dsh_bash" must be rejected.
  // ② A title faking "mcp_dsh_read" without structured metadata must be rejected.
  const hostile = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'DENYCALL bash {"command":"ls"}\nSPOOFCALL read_file {"path":"a"}')] }))
  assert.equal(finishOf(hostile).reason.kind, 'stop')
  assert.match(textOf(hostile), /RESULT\(bash\)=PERMISSION_REJECTED/)
  assert.match(textOf(hostile), /RESULT\(read_file\)=PERMISSION_REJECTED/)

  // A permission request whose structured claim was never reported is rejected.
  const stale = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'STALECALL bash {"command":"ls"}')] }))
  assert.match(textOf(stale), /RESULT\(bash\)=PERMISSION_REJECTED/)

  // A permission request that contradicts the reported tool name is rejected.
  const conflict = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CONFLICTCALL bash {"command":"ls"} ;; read_file')] }))
  assert.match(textOf(conflict), /RESULT\(bash\)=PERMISSION_REJECTED/)

  // ③ Real structured reporting of bash is allowed end-to-end: permission grants the call.
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CALL bash {"command":"pwd"}')] }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const [call] = callsOf(step1)
  const resumed = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CALL bash {"command":"pwd"}'), assistantFrom('a1', step1), tool('t1', call.id, '/workspace')] }))
  assert.equal(finishOf(resumed).reason.kind, 'stop')
  assert.equal(textOf(resumed), 'RESULT(bash)=/workspace')

  // dsh_call_tool is allowed by the gate and dispatches to the target DSH tool.
  const dispatch = await collect(adapter.stream({ ...base, messages: [sys, user('u2', 'CALL dsh_call_tool {"name":"mcp_dsh_read_file","arguments":{"path":"README.md"}}')] }))
  assert.equal(finishOf(dispatch).reason.kind, 'tool-calls')
  const [dispatched] = callsOf(dispatch)
  assert.equal(dispatched.name, 'read_file')
  assert.deepEqual(JSON.parse(dispatched.arguments), { path: 'README.md' })

  // The MCP server loading probe (no tool name, no identity) is allowed exactly
  // once — never as allow_always.
  const probe = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'PROBECALL')] }))
  assert.match(textOf(probe), /PROBE_OK:allow-once/)
})

test('the permission gate binds the loading probe to a handshake and keeps identities across updates', async () => {
  const { adapter } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S31', tools: [bash, read] }

  // A probe whose options only offer allow_always is refused outright.
  const alwaysOnlyProbe = await collect(adapter.stream({ ...base, messages: [sys, user('u2', 'PROBECALL_ALWAYSONLY')] }))
  assert.match(textOf(alwaysOnlyProbe), /PROBE_DENIED:cancelled/)

  // A genuinely reported call is likewise never granted allow_always.
  const alwaysOnlyCall = await collect(adapter.stream({ ...base, messages: [sys, user('u3', 'CALL_ALWAYSONLY bash {"command":"ls"}')] }))
  assert.equal(finishOf(alwaysOnlyCall).reason.kind, 'stop')
  assert.match(textOf(alwaysOnlyCall), /RESULT\(bash\)=PERMISSION_CANCELLED/)

  // A status-only tool_call_update preserves the established identity.
  const statusStep = await collect(adapter.stream({ ...base, messages: [sys, user('u4', 'STATUSUPDCALL read_file {"path":"README.md"}')] }))
  assert.equal(finishOf(statusStep).reason.kind, 'tool-calls')
  const [statusCall] = callsOf(statusStep)
  assert.equal(statusCall.name, 'read_file')
  const statusHistory = [sys, user('u4', 'STATUSUPDCALL read_file {"path":"README.md"}'), assistantFrom('a1', statusStep), tool('t1', statusCall.id, 'ok')]
  const statusResumed = await collect(adapter.stream({ ...base, messages: statusHistory }))
  assert.equal(finishOf(statusResumed).reason.kind, 'stop')
  assert.equal(textOf(statusResumed), 'RESULT(read_file)=ok')

  // A tool_call_update contradicting the reported identity marks the call
  // anomalous: neither the original claim nor the conflicting one may pass.
  const conflictUpdate = await collect(adapter.stream({ ...base, messages: [sys, user('u5', 'CONFLICTUPDCALL bash {"command":"ls"} ;; read_file')] }))
  assert.equal(finishOf(conflictUpdate).reason.kind, 'stop')
  assert.match(textOf(conflictUpdate), /RESULT\(bash\)=PERMISSION_REJECTED CONFLICT_CLAIM_read_file_DENIED/)

  // Reported identities are cleared with their turn: replaying a previous
  // turn's id in the same (reused) session is rejected even though the claimed
  // identity itself matches what was once reported.
  const callStep = await collect(adapter.stream({ ...base, messages: [sys, user('u6', 'CALL bash {"command":"pwd"}')] }))
  assert.equal(finishOf(callStep).reason.kind, 'tool-calls')
  const [call] = callsOf(callStep)
  const callHistory = [sys, user('u6', 'CALL bash {"command":"pwd"}'), assistantFrom('a1', callStep), tool('t1', call.id, '/workspace')]
  const resumed = await collect(adapter.stream({ ...base, messages: callHistory }))
  assert.equal(textOf(resumed), 'RESULT(bash)=/workspace')
  const nextTurn = [...callHistory, assistantFrom('a2', resumed), user('u7', 'REPLAYCALL bash {"command":"ls"}')]
  const replay = await collect(adapter.stream({ ...base, messages: nextTurn }))
  assert.match(textOf(replay), /RESULT\(bash\)=PERMISSION_REJECTED/)
})

test('a session whose agent never completed the MCP handshake refuses identity-less probes', async () => {
  const { adapter } = makeRuntime({ env: { FAKE_AGY_NO_HANDSHAKE: '1' } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S32', tools: [bash] }
  const probe = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'PROBECALL')] }))
  assert.match(textOf(probe), /PROBE_DENIED:reject-once/)
})

test('permission requests naming another session are refused', async () => {
  const { adapter } = makeRuntime()
  await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S26', tools: [bash], messages: [sys, user('u1', 'hello')] }))
  const step = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S27', tools: [bash], messages: [sys, user('u1', 'CROSSCALL s1 bash {"command":"ls"}')] }))
  assert.match(textOf(step), /RESULT\(bash\)=PERMISSION_REJECTED/)
})

test('the MCP bridge enforces per-tenant bearer secrets and drops the conversationId fallback', async () => {
  const { adapter, mcps } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', tools: [bash] }
  await collect(adapter.stream({ ...base, sessionId: 'S28', messages: [sys, user('u1', 'hello')] }))
  await collect(adapter.stream({ ...base, sessionId: 'S29', messages: [sys, user('u1', 'hello')] }))
  const records = mcps().slice(-2)
  assert.equal(records.length, 2)
  const [first, second] = records
  const post = (url, authorization, body) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(authorization !== undefined ? { authorization } : {}) },
    body: JSON.stringify(body),
  })

  // Tenant A's secret is rejected on Tenant B's endpoint.
  const cross = await post(second.url, first.authorization, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  assert.equal(cross.status, 401)

  // The tenant-less root path never exposes tools/list, even with a valid secret.
  const rootUrl = new URL(second.url)
  rootUrl.pathname = '/mcp'
  const root = await post(rootUrl.href, second.authorization, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  assert.equal(root.status, 401)

  // A valid tenant whose conversationId names another session fails with a tenant mismatch.
  const forged = await post(first.url, first.authorization, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'bash', arguments: { command: 'ls' }, _meta: { 'antigravity.google/conversation_id': 's1-forged' } },
  })
  assert.equal(forged.status, 200)
  const forgedText = await forged.text()
  assert.match(forgedText, /Tenant session mismatch/)
  assert.match(forgedText, /"isError":true/)

  // The genuine tenant still lists its own tools.
  const own = await post(second.url, second.authorization, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} })
  assert.equal(own.status, 200)
  const ownBody = await own.json()
  assert.ok(ownBody.result.tools.some(t => t.name === 'dsh_call_tool'))
})

test('a session reset revokes its tenant secret immediately', async () => {
  const { adapter, mcps } = makeRuntime()
  // Auxiliary purposes release their session (and tenant) at the end of the step.
  await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S30', purpose: 'session-title', tools: [bash], messages: [{ role: 'user', content: [{ type: 'text', text: 'title this' }] }] }))
  const [record] = mcps().slice(-1)
  assert.ok(record.url, 'the auxiliary session mounted the MCP bridge')
  const res = await fetch(record.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: record.authorization },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  assert.equal(res.status, 401)
})

test('maxLiveSessions rejects overflow with CAPACITY_EXCEEDED and evicts the oldest idle session', async () => {
  const { adapter, runtime } = makeRuntime({ config: { maxLiveSessions: 2 } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon' }
  const slow1 = collect(adapter.stream({ ...base, sessionId: 'CAP-A', messages: [sys, user('a', 'SLEEP 300')] }))
  const slow2 = collect(adapter.stream({ ...base, sessionId: 'CAP-B', messages: [sys, user('b', 'SLEEP 300')] }))
  for (let i = 0; i < 100 && runtime.status().activeTurns < 2; i++) {
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(runtime.status().activeTurns, 2)
  assert.ok(runtime.status().liveSessions <= 2)

  // The third concurrent session is rejected immediately instead of queueing.
  await assert.rejects(
    collect(adapter.stream({ ...base, sessionId: 'CAP-C', messages: [sys, user('c', 'hello')] })),
    (error) => error?.code === 'RATE_LIMIT' && /CAPACITY_EXCEEDED/.test(error.message),
  )
  assert.ok(runtime.status().liveSessions <= 2)

  // Once a live session finishes, a new one evicts the oldest idle and succeeds.
  await Promise.all([slow1, slow2])
  const third = await collect(adapter.stream({ ...base, sessionId: 'CAP-C', messages: [sys, user('c', 'hello')] }))
  assert.equal(finishOf(third).reason.kind, 'stop')
  const live = runtime.status().liveSessions
  assert.ok(live <= 2, `liveSessions=${live} exceeded the cap`)
  assert.ok(runtime.conversations.has('CAP-C|main'))
})

function encodeVarint(value) {
  let n = BigInt.asUintN(64, BigInt(value))
  const out = []
  while (n >= 0x80n) {
    out.push(Number(n & 0x7fn) | 0x80)
    n >>= 7n
  }
  out.push(Number(n))
  return out
}

function encodeLengthDelimited(field, bytes) {
  return [...encodeVarint((BigInt(field) << 3n) | 2n), ...encodeVarint(bytes.length), ...bytes]
}

function encodeModelStepMetadata(stats) {
  const modelName = Buffer.from('gemini-4-argon', 'utf8')
  const sub = [
    ...encodeLengthDelimited(1, modelName),
    ...encodeVarint((2n << 3n) | 0n), ...encodeVarint(stats.inputTokens ?? 0),
    ...encodeVarint((3n << 3n) | 0n), ...encodeVarint(stats.outputTokens ?? 0),
    ...encodeVarint((4n << 3n) | 0n), ...encodeVarint(stats.cachedWriteTokens ?? 0),
    ...encodeVarint((5n << 3n) | 0n), ...encodeVarint(stats.cachedReadTokens ?? 0),
    ...encodeVarint((9n << 3n) | 0n), ...encodeVarint(stats.thoughtTokens ?? 0),
  ]
  const top = [
    // Unrelated top-level fields covering wire types 0, 2, 5, and 1.
    ...encodeVarint((1n << 3n) | 0n), ...encodeVarint(42),
    ...encodeLengthDelimited(2, Buffer.from('step-meta', 'utf8')),
    ...encodeVarint((3n << 3n) | 5n), 1, 2, 3, 4,
    ...encodeVarint((4n << 3n) | 1n), 1, 2, 3, 4, 5, 6, 7, 8,
    ...encodeLengthDelimited(9, sub),
  ]
  return new Uint8Array(top)
}

const requireSqlite = createRequire(import.meta.url)
const { DatabaseSync } = requireSqlite('node:sqlite')

function writeModelStep(dbPath, idx, stats, status = 3) {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)')
    db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, metadata) VALUES (?, 15, ?, ?)').run(idx, status, encodeModelStepMetadata(stats))
  } finally {
    db.close()
  }
}

test('dynamic tool additions, removals, and same-turn unlocks keep the ACP session alive and dispatch via dsh_call_tool', async () => {
  const { adapter, prompts } = makeRuntime()
  const session = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S18' }
  const toolList = { name: 'tool_list', description: 'Open a tool group', parameters: { type: 'object', properties: { group: { type: 'string' } }, required: ['group'] } }
  const preview = { name: 'preview_page', description: 'Preview a page URL', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } }

  // Scenario A: same-turn unlock during deliverResults immediately allows dsh_call_tool without session rebuild.
  const turn1Prompt = [
    'CALL tool_list {"group":"ui"}',
    'CALL dsh_call_tool {"name":"preview_page","arguments":{"url":"http://127.0.0.1:3000"}}',
  ].join('\n')
  const s1 = await collect(adapter.stream({ ...session, tools: [toolList], messages: [sys, user('u1', turn1Prompt)] }))
  assert.equal(finishOf(s1).reason.kind, 'tool-calls')
  const [c1] = callsOf(s1)
  assert.equal(c1.name, 'tool_list')
  assert.deepEqual(prompts()[0].tools, ['tool_list', 'dsh_await_result', 'dsh_call_tool'])

  let hist = [sys, user('u1', turn1Prompt), assistantFrom('a1', s1), tool('t1', c1.id, 'opened ui')]
  const s2 = await collect(adapter.stream({ ...session, tools: [toolList, preview], messages: hist }))
  assert.equal(finishOf(s2).reason.kind, 'tool-calls')
  const [c2] = callsOf(s2)
  assert.equal(c2.name, 'preview_page')
  assert.deepEqual(JSON.parse(c2.arguments), { url: 'http://127.0.0.1:3000' })

  hist = [...hist, assistantFrom('a2', s2), tool('t2', c2.id, 'preview-ready')]
  const s3 = await collect(adapter.stream({ ...session, tools: [toolList, preview], messages: hist }))
  assert.equal(finishOf(s3).reason.kind, 'stop')
  assert.equal(prompts().length, 1, 'same-turn unlock resumed the live ACP turn without sending a second prompt')
  assert.match(textOf(s3), /<harness_tool_update>[\s\S]*tool available via mcp_dsh_dsh_call_tool with \{"name":"preview_page"/)
  assert.match(textOf(s3), /RESULT\(dsh_call_tool\)=preview-ready/)

  // Scenario B: cross-turn tool addition sends <harness_tool_update>, keeps the same ACP session, and has no <dsh_history>.
  hist = [...hist, assistantFrom('a3', s3), user('u2', 'CALL dsh_call_tool {"name":"read_file","arguments":{"path":"README.md"}}')]
  const s4 = await collect(adapter.stream({ ...session, tools: [toolList, preview, read], messages: hist }))
  assert.equal(finishOf(s4).reason.kind, 'tool-calls')
  assert.equal(prompts()[1].session, prompts()[0].session)
  assert.doesNotMatch(prompts()[1].text, /<dsh_history>/)
  assert.match(prompts()[1].text, /^<harness_tool_update>\n\[tool available via mcp_dsh_dsh_call_tool with \{"name":"read_file"/)
  assert.deepEqual(prompts()[1].tools, ['tool_list', 'dsh_await_result', 'dsh_call_tool'], 'advertised MCP tool prefix stays frozen')
  const [c3] = callsOf(s4)
  assert.equal(c3.name, 'read_file')
  hist = [...hist, assistantFrom('a4', s4), tool('t3', c3.id, 'readme-body')]
  const s5 = await collect(adapter.stream({ ...session, tools: [toolList, preview, read], messages: hist }))
  assert.equal(finishOf(s5).reason.kind, 'stop')
  assert.equal(textOf(s5), 'RESULT(dsh_call_tool)=readme-body')

  // Scenario C: removing tools notifies <harness_tool_update> and rejects dsh_call_tool without rebuilding the session.
  hist = [...hist, assistantFrom('a5', s5), user('u3', 'CALL dsh_call_tool {"name":"read_file","arguments":{"path":"README.md"}}')]
  const s6 = await collect(adapter.stream({ ...session, tools: [], messages: hist }))
  assert.equal(finishOf(s6).reason.kind, 'stop')
  assert.equal(prompts()[2].session, prompts()[0].session)
  assert.doesNotMatch(prompts()[2].text, /<dsh_history>/)
  assert.match(prompts()[2].text, /\[tool disabled: read_file\]/)
  assert.match(prompts()[2].text, /\[tool disabled: tool_list\]/)
  assert.match(textOf(s6), /The harness has no tool named read_file/)

  // Scenario D: re-enabling an initially advertised tool emits [tool restored: ...] on the same session.
  hist = [...hist, assistantFrom('a6', s6), user('u4', 'CALL tool_list {"group":"core"}')]
  const s7 = await collect(adapter.stream({ ...session, tools: [toolList], messages: hist }))
  assert.equal(finishOf(s7).reason.kind, 'tool-calls')
  assert.equal(prompts()[3].session, prompts()[0].session)
  assert.match(prompts()[3].text, /\[tool restored: mcp_dsh_tool_list\]/)
  const [c4] = callsOf(s7)
  hist = [...hist, assistantFrom('a7', s7), tool('t4', c4.id, 'restored-ok')]
  const s8 = await collect(adapter.stream({ ...session, tools: [toolList], messages: hist }))
  assert.equal(textOf(s8), 'RESULT(tool_list)=restored-ok')

  // Scenario E: a main session opened with no initial tools still mounts the MCP bridge for later dynamic tools.
  const emptyInit = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S18-empty' }
  const e1 = await collect(adapter.stream({ ...emptyInit, tools: [], messages: [sys, user('eu1', 'hello')] }))
  assert.deepEqual(prompts().at(-1).tools, ['dsh_await_result', 'dsh_call_tool'])
  const eHist = [sys, user('eu1', 'hello'), assistantFrom('ea1', e1), user('eu2', 'CALL dsh_call_tool {"name":"bash","arguments":{"command":"echo hi"}}')]
  const e2 = await collect(adapter.stream({ ...emptyInit, tools: [bash], messages: eHist }))
  assert.equal(finishOf(e2).reason.kind, 'tool-calls')
  assert.equal(prompts().at(-1).session, prompts().at(-2).session)
  const [ec] = callsOf(e2)
  const e3 = await collect(adapter.stream({ ...emptyInit, tools: [bash], messages: [...eHist, assistantFrom('ea2', e2), tool('et1', ec.id, 'hi')] }))
  assert.equal(textOf(e3), 'RESULT(dsh_call_tool)=hi')
})

test('Config defaults relayAfterMs to 85_000ms and config.relayAfterMs overrides the relay threshold', async () => {
  assert.equal(DEFAULT_RELAY_AFTER_MS, 85_000)
  const defaults = Config({})
  assert.equal(defaults.relayAfterMs, 85_000)
  assert.equal(defaults.idleSessionTtlMs, 480_000)
  assert.equal(defaults.subagentSessionTtlMs, 45_000)
  assert.equal(defaults.idleProcessTtlMs, 180_000)
  const custom = Config({ relayAfterMs: 60_000 })
  assert.equal(custom.relayAfterMs, 60_000)

  const { adapter } = makeRuntime({ config: { relayAfterMs: 120 } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S19', tools: [bash] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'CALL bash {"command":"slow"}')] }))
  const [call] = callsOf(step1)
  await new Promise(r => setTimeout(r, 450))
  const step2 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'x'), assistantFrom('a1', step1), tool('t1', call.id, 'relayed-by-config')] }))
  assert.equal(textOf(step2), 'RESULT(bash)=relayed-by-config')
})

test('SQLite steps table emits exact per-step TokenUsage on every tool-calls and stop step', async () => {
  const { home, adapter, prompts } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S20', tools: [bash] }
  const dbPath = () => sessionDbPath(home, prompts()[0].session)
  const promptText = ['CALL bash {"command":"step-one"}', 'CALL bash {"command":"step-two"}'].join('\n')

  // Step 1 (tool-calls): initial uncached prompt -> explicit cacheReadTokens: 0
  const step1 = []
  for await (const chunk of adapter.stream({ ...base, messages: [sys, user('u1', promptText)] })) {
    step1.push(chunk)
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      writeModelStep(dbPath(), 0, { inputTokens: 12_000, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 140, thoughtTokens: 50 })
    }
  }
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const u1 = step1.find(c => c.type === 'usage')?.usage
  assert.deepEqual(u1, {
    inputTokens: 12_000,
    outputTokens: 140,
    cacheReadTokens: 0,
    reasoningTokens: 50,
    totalTokens: 12_140,
  })

  // Step 2 (tool-calls): prefix hits cache
  const [c1] = callsOf(step1)
  let hist = [sys, user('u1', promptText), assistantFrom('a1', step1), tool('t1', c1.id, 'out-1')]
  const step2 = []
  for await (const chunk of adapter.stream({ ...base, messages: hist })) {
    step2.push(chunk)
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      writeModelStep(dbPath(), 1, { inputTokens: 1_800, cachedReadTokens: 11_500, cachedWriteTokens: 0, outputTokens: 160, thoughtTokens: 60 })
    }
  }
  assert.equal(finishOf(step2).reason.kind, 'tool-calls')
  const u2 = step2.find(c => c.type === 'usage')?.usage
  assert.deepEqual(u2, {
    inputTokens: 1_800,
    outputTokens: 160,
    cacheReadTokens: 11_500,
    reasoningTokens: 60,
    totalTokens: 13_460,
  })

  // Step 3 (stop): final step context is single-step occupancy, not multi-step sum
  const [c2] = callsOf(step2)
  hist = [...hist, assistantFrom('a2', step2), tool('t2', c2.id, 'out-2')]
  writeModelStep(dbPath(), 2, { inputTokens: 2_100, cachedReadTokens: 13_200, cachedWriteTokens: 0, outputTokens: 220, thoughtTokens: 80 })
  const step3 = await collect(adapter.stream({ ...base, messages: hist }))
  assert.equal(finishOf(step3).reason.kind, 'stop')
  const u3 = step3.find(c => c.type === 'usage')?.usage
  assert.deepEqual(u3, {
    inputTokens: 2_100,
    outputTokens: 220,
    cacheReadTokens: 13_200,
    reasoningTokens: 80,
    totalTokens: 15_520,
  })
  assert.equal(u3.inputTokens + u3.cacheReadTokens, 15_300, 'final step context equals single-step prompt size')
  assert.equal(u1.totalTokens + u2.totalTokens + u3.totalTokens, 12_140 + 13_460 + 15_520)

  // Next user turn on the same session starts its cursor after idx=2 via peekMaxModelStepIdx
  hist = [...hist, assistantFrom('a3', step3), user('u2', 'follow up')]
  const turn2 = []
  for await (const chunk of adapter.stream({ ...base, messages: hist })) {
    turn2.push(chunk)
    if (chunk.type === 'block-end' && chunk.block.type === 'text') {
      writeModelStep(dbPath(), 3, { inputTokens: 900, cachedReadTokens: 15_400, cachedWriteTokens: 0, outputTokens: 80, thoughtTokens: 20 })
    }
  }
  assert.deepEqual(turn2.find(c => c.type === 'usage')?.usage, {
    inputTokens: 900,
    outputTokens: 80,
    cacheReadTokens: 15_400,
    reasoningTokens: 20,
    totalTokens: 16_380,
  })
})

test('mixed SQLite step usage and final result.usage fallback subtracts already-emitted tokens without double counting', async () => {
  const { home, adapter, prompts } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S21', tools: [bash] }

  const step1 = []
  for await (const chunk of adapter.stream({ ...base, messages: [sys, user('u1', 'CALL bash {"command":"ls"}')] })) {
    step1.push(chunk)
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      writeModelStep(sessionDbPath(home, prompts()[0].session), 0, {
        inputTokens: 420,
        cachedReadTokens: 150,
        cachedWriteTokens: 0,
        outputTokens: 18,
        thoughtTokens: 6,
      })
    }
  }
  const u1 = step1.find(c => c.type === 'usage')?.usage
  assert.deepEqual(u1, {
    inputTokens: 420,
    outputTokens: 18,
    cacheReadTokens: 150,
    reasoningTokens: 6,
    totalTokens: 588,
  })

  // Step 2 writes no new SQLite row (e.g. status != 3), so done falls back to (result.usage - emittedRaw).
  writeModelStep(sessionDbPath(home, prompts()[0].session), 1, {
    inputTokens: 9999,
    cachedReadTokens: 9999,
    outputTokens: 999,
  }, 1)
  const [call] = callsOf(step1)
  const hist = [sys, user('u1', 'CALL bash {"command":"ls"}'), assistantFrom('a1', step1), tool('t1', call.id, 'ok')]
  const step2 = await collect(adapter.stream({ ...base, messages: hist }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  const u2 = step2.find(c => c.type === 'usage')?.usage
  // fake-agy returns { inputTokens: 600, outputTokens: 50, cachedReadTokens: 400, cachedWriteTokens: 0, thoughtTokens: 20, totalTokens: 1050 }
  assert.deepEqual(u2, {
    inputTokens: 180,
    outputTokens: 32,
    cacheReadTokens: 250,
    reasoningTokens: 14,
    totalTokens: 462,
  })
  assert.equal(u1.totalTokens + u2.totalTokens, 1050)
})

function encodeTimestamp(secFloat) {
  const whole = Math.floor(secFloat)
  const nanos = Math.round((secFloat - whole) * 1_000_000_000)
  return [
    ...encodeVarint((1n << 3n) | 0n), ...encodeVarint(whole),
    ...encodeVarint((2n << 3n) | 0n), ...encodeVarint(nanos),
  ]
}

function encodeDurationProto(secFloat) {
  const whole = Math.floor(Math.max(0, secFloat))
  const nanos = Math.round((Math.max(0, secFloat) - whole) * 1_000_000_000)
  const out = []
  if (whole > 0) out.push(...encodeVarint((1n << 3n) | 0n), ...encodeVarint(whole))
  if (nanos > 0) out.push(...encodeVarint((2n << 3n) | 0n), ...encodeVarint(nanos))
  return out
}

function writeRichModelStep(dbPath, idx, stats, genIdx, cwmEstTokens) {
  mkdirSync(dirname(dbPath), { recursive: true })
  const startSec = stats.startSec ?? 1_794_040_000
  const firstSec = startSec + (stats.ttftSeconds ?? 10)
  const endSec = firstSec + (stats.streamSeconds ?? 8)
  const sub = [
    ...encodeVarint((1n << 3n) | 0n), ...encodeVarint(1417),
    ...encodeVarint((2n << 3n) | 0n), ...encodeVarint(stats.inputTokens ?? 0),
    ...encodeVarint((3n << 3n) | 0n), ...encodeVarint(stats.outputTokens ?? 0),
    ...encodeVarint((4n << 3n) | 0n), ...encodeVarint(stats.cachedWriteTokens ?? 0),
    ...encodeVarint((5n << 3n) | 0n), ...encodeVarint(stats.cachedReadTokens ?? 0),
    ...encodeVarint((9n << 3n) | 0n), ...encodeVarint(stats.thoughtTokens ?? 0),
    ...encodeVarint((10n << 3n) | 0n), ...encodeVarint(stats.textOutTokens ?? 0),
  ]
  const top = new Uint8Array([
    ...encodeLengthDelimited(1, encodeTimestamp(startSec)),
    ...encodeLengthDelimited(6, encodeTimestamp(firstSec)),
    ...encodeLengthDelimited(7, encodeTimestamp(endSec)),
    ...encodeLengthDelimited(9, sub),
  ])
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)')
    db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)').run(idx, top)
    if (genIdx !== undefined) {
      db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)')
      const chat = [
        ...encodeVarint((3n << 3n) | 0n), ...encodeVarint(1417),
        ...encodeLengthDelimited(4, sub),
        ...(cwmEstTokens !== undefined
          ? encodeLengthDelimited(9, encodeLengthDelimited(10, [...encodeVarint((1n << 3n) | 0n), ...encodeVarint(cwmEstTokens)]))
          : []),
        ...encodeLengthDelimited(11, encodeDurationProto(stats.ttftSeconds ?? 10)),
        ...encodeLengthDelimited(12, encodeDurationProto(stats.streamSeconds ?? 8)),
      ]
      const genBlob = new Uint8Array(encodeLengthDelimited(1, chat))
      db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(genIdx, genBlob, genBlob.length)
    }
  } finally {
    db.close()
  }
}

test('prepareHome pre-seeds Gemini 4 Hydrogen (High) in settings.json without overwriting an explicit choice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-preflight-'))
  prepareHome(dir)
  const settingsPath = join(dir, 'agy', 'settings.json')
  const seeded = JSON.parse(readFileSync(settingsPath, 'utf8'))
  assert.equal(seeded.model, 'Gemini 4 Hydrogen (High)')
  assert.equal(seeded.contextWindow, '512K')
  assert.equal(seeded.toolPermission, 'request-review')

  const cliSettingsPath = join(dir, 'antigravity-cli', 'settings.json')
  const cliSeeded = JSON.parse(readFileSync(cliSettingsPath, 'utf8'))
  assert.equal(cliSeeded.model, 'Gemini 4 Hydrogen (High)')
  assert.equal(cliSeeded.contextWindow, '512K')

  const { writeFileSync } = requireSqlite('node:fs')
  // Legacy Argon defaults (Medium and High) upgrade to Gemini 4 Hydrogen (High).
  const mediumDir = mkdtempSync(join(tmpdir(), 'agy-preflight-medium-'))
  mkdirSync(join(mediumDir, 'agy'), { recursive: true })
  const mediumSettings = join(mediumDir, 'agy', 'settings.json')
  writeFileSync(mediumSettings, JSON.stringify({ model: 'Gemini 4 Argon (Medium)' }))
  prepareHome(mediumDir)
  assert.equal(JSON.parse(readFileSync(mediumSettings, 'utf8')).model, 'Gemini 4 Hydrogen (High)')

  const argonHighDir = mkdtempSync(join(tmpdir(), 'agy-preflight-argon-high-'))
  mkdirSync(join(argonHighDir, 'agy'), { recursive: true })
  const argonHighSettings = join(argonHighDir, 'agy', 'settings.json')
  writeFileSync(argonHighSettings, JSON.stringify({ model: 'Gemini 4 Argon (High)' }))
  prepareHome(argonHighDir)
  assert.equal(JSON.parse(readFileSync(argonHighSettings, 'utf8')).model, 'Gemini 4 Hydrogen (High)')

  // Explicit model and useG1Credits already present on disk are preserved.
  const customDir = mkdtempSync(join(tmpdir(), 'agy-preflight-custom-'))
  mkdirSync(join(customDir, 'agy'), { recursive: true })
  mkdirSync(join(customDir, 'antigravity-cli'), { recursive: true })
  const customSettings = join(customDir, 'agy', 'settings.json')
  const customCliSettings = join(customDir, 'antigravity-cli', 'settings.json')
  writeFileSync(customSettings, JSON.stringify({ model: 'Claude Opus 5.5' }))
  writeFileSync(customCliSettings, JSON.stringify({ useG1Credits: true }))
  prepareHome(customDir)
  assert.equal(JSON.parse(readFileSync(customSettings, 'utf8')).model, 'Claude Opus 5.5')
  assert.equal(JSON.parse(readFileSync(customCliSettings, 'utf8')).useG1Credits, true)
})

test('prepareHome seeds the default CLI project and completed onboarding without clobbering agy-owned state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-preflight-seed-'))
  prepareHome(dir)
  const projectPath = join(dir, 'config', 'projects', 'default-cli-project.json')
  assert.deepEqual(JSON.parse(readFileSync(projectPath, 'utf8')), { id: 'default-cli-project', name: 'CLI Project', projectResources: {} })
  const expectedOnboarding = '{"consumerOnboardingComplete":true,"enterpriseOnboardingComplete":false,"onboardingComplete":true}\n'
  for (const appData of ['agy', 'antigravity-cli']) {
    assert.equal(readFileSync(join(dir, appData, 'cache', 'onboarding.json'), 'utf8'), expectedOnboarding, `${appData} onboarding`)
  }

  // agy owns projectResources once it writes them; a valid record is kept as is.
  const owned = { id: 'default-cli-project', name: 'CLI Project', projectResources: { repo: { path: '/w' } } }
  writeFileSync(projectPath, JSON.stringify(owned))
  // A pretty-printed incomplete onboarding written by agy is completed in place, extra keys kept.
  const cliOnboarding = join(dir, 'antigravity-cli', 'cache', 'onboarding.json')
  writeFileSync(cliOnboarding, JSON.stringify({ consumerOnboardingComplete: false, enterpriseOnboardingComplete: true, onboardingComplete: false, seenAt: 7 }, null, 2))
  prepareHome(dir)
  assert.deepEqual(JSON.parse(readFileSync(projectPath, 'utf8')), owned)
  assert.deepEqual(JSON.parse(readFileSync(cliOnboarding, 'utf8')), { consumerOnboardingComplete: true, enterpriseOnboardingComplete: true, onboardingComplete: true, seenAt: 7 })

  // A corrupt project record is replaced.
  writeFileSync(projectPath, '{not json')
  prepareHome(dir)
  assert.equal(JSON.parse(readFileSync(projectPath, 'utf8')).id, 'default-cli-project')
})

test('evaluateDegradeFingerprint decodes real-time gen_metadata billing and catches 128K truncation without compaction false positives', () => {
  const tmpDb = join(mkdtempSync(join(tmpdir(), 'agy-fp-')), 'conv.db')
  writeRichModelStep(tmpDb, 0, {
    inputTokens: 3508, cachedReadTokens: 20480, outputTokens: 1183, thoughtTokens: 581, textOutTokens: 602,
    ttftSeconds: 2.33, streamSeconds: 0.42,
  }, 0, 29412)
  const db = new DatabaseSync(tmpDb, { readOnly: true })
  const stepRow = db.prepare('SELECT metadata FROM steps WHERE idx = 0').get()
  const genRow = db.prepare('SELECT data FROM gen_metadata WHERE idx = 0').get()
  db.close()

  const decoded = decodeStepMetadata(new Uint8Array(stepRow.metadata.buffer, stepRow.metadata.byteOffset, stepRow.metadata.byteLength))
  assert.equal(decoded.textOutTokens, 602)
  assert.ok(Math.abs(decoded.ttftSeconds - 2.33) < 0.01)
  assert.ok(Math.abs(decoded.streamSeconds - 0.42) < 0.01)

  const genDecoded = decodeGenMetadata(new Uint8Array(genRow.data.buffer, genRow.data.byteOffset, genRow.data.byteLength))
  assert.ok(genDecoded)
  assert.equal(genDecoded.cwmEstTokens, 29412)
  assert.equal(genDecoded.cachedReadTokens, 20480)
  assert.ok(Math.abs(genDecoded.streamSeconds - 0.42) < 0.01, 'sub-1s Duration with omitted seconds=0 decodes nanos accurately')

  // 1. A fast-TTFT answer that still thinks raises no signal (no false positive).
  const singleFastTtft = evaluateDegradeFingerprint({
    model: 'gemini-4-argon',
    effort: 'high',
    step: { inputTokens: 4000, cachedReadTokens: 25159, outputTokens: 500, thoughtTokens: 500, textOutTokens: 300, ttftSeconds: 3.9, streamSeconds: 3.5, wallSeconds: 7.4 },
  })
  assert.equal(singleFastTtft.score, 0)
  assert.deepEqual(singleFastTtft.signals, [])
  assert.equal(singleFastTtft.degraded, false)

  const singleAlignedBlock = evaluateDegradeFingerprint({
    model: 'gemini-4-argon',
    effort: 'high',
    step: { inputTokens: 2000, cachedReadTokens: 20480, outputTokens: 300, thoughtTokens: 1200, textOutTokens: 200, ttftSeconds: 11.0, streamSeconds: 2.5, wallSeconds: 13.5 },
  })
  assert.equal(singleAlignedBlock.score, 2)
  assert.equal(singleAlignedBlock.degraded, false)

  // 2. Hard 128K head-slice truncation (`127,997` cap on fallback pool) scores >= 5 immediately.
  const truncated = evaluateDegradeFingerprint({
    model: 'gemini-4-argon',
    effort: 'high',
    cwmEstTokens: 378_421,
    step: { inputTokens: 3069, cachedReadTokens: 124928, outputTokens: 90, thoughtTokens: 15, textOutTokens: 75, ttftSeconds: 3.1, streamSeconds: 0.4, wallSeconds: 3.5 },
  })
  assert.equal(truncated.degraded, true)
  assert.ok(truncated.signals.some(s => s.kind === 'context_truncated'))

  // 3. Legitimate client-side trajectory compaction (cwmEstTokens also drops) is NOT flagged as cache_cliff,
  //    whereas upstream thoughtSignature stripping without compaction IS flagged (+4) and degrades
  //    once a second signal corroborates it.
  const compacted = evaluateDegradeFingerprint({
    model: 'gemini-4-argon',
    effort: 'high',
    cwmEstTokens: 35_573,
    prevCacheRead: 265_000,
    prevTotalInput: 269_406,
    step: { inputTokens: 25_700, cachedReadTokens: 0, outputTokens: 447, thoughtTokens: 165, textOutTokens: 282, ttftSeconds: 5.39, streamSeconds: 4.1, wallSeconds: 9.49 },
  })
  assert.equal(compacted.degraded, false)

  const cliffStep = { inputTokens: 93_797, cachedReadTokens: 0, outputTokens: 150, thoughtTokens: 40, textOutTokens: 110, ttftSeconds: 4.6, streamSeconds: 0.6, wallSeconds: 5.2 }
  const cliff = evaluateDegradeFingerprint({
    model: 'gemini-4-argon',
    effort: 'high',
    cwmEstTokens: 126_000,
    prevCacheRead: 112_126,
    prevTotalInput: 114_532,
    step: cliffStep,
  })
  assert.deepEqual(cliff.signals.map(s => s.kind), ['cache_cliff'])
  assert.equal(cliff.degraded, false, 'a cache miss alone also follows TTL expiry')

  const cliffNoThought = evaluateDegradeFingerprint({
    model: 'gemini-4-argon',
    effort: 'high',
    cwmEstTokens: 126_000,
    prevCacheRead: 112_126,
    prevTotalInput: 114_532,
    step: { ...cliffStep, thoughtTokens: 0 },
  })
  assert.deepEqual(cliffNoThought.signals.map(s => s.kind), ['cache_cliff', 'shallow_thought'])
  assert.equal(cliffNoThought.degraded, true)

  // 4. Non-Argon models are never flagged.
  const flash = evaluateDegradeFingerprint({
    model: 'gemini-3.8-flash',
    effort: 'high',
    step: genDecoded,
  })
  assert.equal(flash.evaluated, false)
  assert.equal(flash.degraded, false)
})

test('session-index.json resumes ACP sessions via native session/load across capacity eviction and full runtime restart', async () => {
  const first = makeRuntime({ config: { maxLiveSessions: 1 } })
  const baseA = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-persist-A', tools: [bash] }
  const baseB = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-persist-B', tools: [bash] }

  const a1 = await collect(first.adapter.stream({ ...baseA, messages: [sys, user('au1', 'turn one')] }))
  const sessionA = first.prompts()[0].session
  let histA = [sys, user('au1', 'turn one'), assistantFrom('aa1', a1)]

  // Opening S-persist-B under maxLiveSessions=1 evicts S-persist-A from memory while persisting it.
  await collect(first.adapter.stream({ ...baseB, messages: [sys, user('bu1', 'other session')] }))

  // Turn 2 on S-persist-A resumes `sessionA` via `session/load` with NO <dsh_history> replay!
  histA = [...histA, user('au2', 'turn two after eviction')]
  const a2 = await collect(first.adapter.stream({ ...baseA, messages: histA }))
  assert.equal(first.prompts().at(-1).session, sessionA, 'evicted session resumes original ACP sessionId via session/load')
  assert.doesNotMatch(first.prompts().at(-1).text, /<dsh_history>/)
  assert.ok(first.mcps().some(m => m.op === 'load' && m.session === sessionA))
  histA = [...histA, assistantFrom('aa2', a2)]

  // Full provider restart on the same `home` directory also resumes `sessionA` via `session/load`!
  await first.runtime.dispose()
  const log2 = join(first.home, 'prompts2.jsonl')
  const mcp2 = join(first.home, 'mcp2.jsonl')
  const restarted = new AntigravityRuntime({
    config: {
      provider: 'antigravity', displayName: 'Antigravity', command: fake, home: first.home,
      accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
      contextWindow: 0, defaultEffort: 'high', autoPatch: false, patchScript: join(first.home, 'missing.py'),
      maxLiveSessions: 16, idleSessionTtlMs: 600_000, parkSettleMs: 80, keepAliveMs: 1_000,
      longDecodeContinuations: 3, warmup: false, quotaTtlMs: 60_000, engineMode: 'bridge',
    },
    spawnAcp: (argv, cwd) => {
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env: { ...process.env, FAKE_AGY_LOG: log2, FAKE_AGY_MCP: mcp2 }, stdio: ['pipe', 'pipe', 'pipe'] })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
        terminate: () => child.kill(),
        stderrTail: () => '',
      }
    },
    runCommand: async (argv) => ({ code: 0, stdout: argv.includes('--version') ? 'fake-agy 0.0.1' : '{}', stderr: '' }),
    readImage: async () => undefined,
    canReadImages: () => false,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(restarted)
  const adapter2 = new AntigravityAdapter(restarted, 'Antigravity', () => false)
  histA = [...histA, user('au3', 'turn three after restart')]
  await collect(adapter2.stream({ ...baseA, messages: histA }))
  const prompts2 = readFileSync(log2, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const mcps2 = readFileSync(mcp2, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(prompts2[0].session, sessionA, 'restarted runtime resumes original ACP sessionId via session/load')
  assert.doesNotMatch(prompts2[0].text, /<dsh_history>/)
  assert.ok(mcps2.some(m => m.op === 'load' && m.session === sessionA))

  // Compaction (pruned message prefix) invalidates the persisted session and rebuilds cleanly.
  const compactedHist = [
    sys,
    user('summary-1', 'Compacted summary'),
    assistant('sum-a1', [{ type: 'text', text: 'Acknowledged.' }]),
    user('au4', 'after compaction'),
  ]
  await collect(adapter2.stream({ ...baseA, messages: compactedHist }))
  const promptsAfterCompact = readFileSync(log2, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.notEqual(promptsAfterCompact.at(-1).session, sessionA)
  assert.match(promptsAfterCompact.at(-1).text, /<dsh_history>/)
})

test('prompt hierarchy lifts AGENTS.md into <user_rules>, preserves oversized tool contracts, orders human input last, and supports toolUpdate in-history', async () => {
  const { adapter, prompts } = makeRuntime()
  const resolved = await adapter.resolveModel('antigravity', 'gemini-4-argon')
  assert.equal(resolved.toolUpdate, 'in-history')

  const oversizedSubagent = {
    name: 'subagent',
    description: `${'Delegate isolated multi-step research or coding work to a dedicated subagent. '.repeat(22)}CRITICAL_DELEGATION_RULE: never poll in a loop after spawning.`,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Complete self-contained task specification for the subagent.' },
      },
      required: ['prompt'],
    },
  }
  const deferredExtra = {
    name: 'inspect_metrics',
    description: 'Inspect live telemetry counters',
    deferLoading: true,
    parameters: { type: 'object', properties: { metric: { type: 'string' } }, required: ['metric'] },
  }
  const agentsMd = {
    id: 'inst-1',
    role: 'user',
    source: { kind: 'agent-instructions' },
    content: [{ type: 'text', text: '<system-reminder>\nMANDATORY_REPO_RULE: preserve trailing newlines.\n</system-reminder>' }],
  }
  const skillCatalog = {
    id: 'skills-1',
    role: 'user',
    source: { kind: 'skill-catalog' },
    content: [{ type: 'text', text: '<system-reminder>Available skills: dsh-code-review</system-reminder>' }],
  }
  const humanMsg = user('hu-1', 'Please review runtime.ts')

  // Even when humanMsg precedes skillCatalog in DSH's event array, inputPrompt places background context first and humanMsg last, separated by \n\n.
  const turn1 = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-hierarchy',
    tools: [oversizedSubagent, deferredExtra],
    messages: [sys, agentsMd, humanMsg, skillCatalog],
  }))
  assert.equal(finishOf(turn1).reason.kind, 'stop')

  const p1 = prompts()[0]
  const plainSystem = p1.system.replaceAll('\u200b', '')
  assert.match(plainSystem, /<user_rules>\nMANDATORY_REPO_RULE: preserve trailing newlines\.\n<\/user_rules>/)
  assert.match(plainSystem, /<harness_tool_contracts>[\s\S]*CRITICAL_DELEGATION_RULE: never poll in a loop after spawning\./)
  assert.doesNotMatch(p1.text, /MANDATORY_REPO_RULE/, 'lifted initial agent-instructions are not duplicated in user input')
  assert.equal(p1.text, '<system-reminder>Available skills: dsh-code-review</system-reminder>\n\nPlease review runtime.ts')

  // Turn 2: activating a deferred tool via developer `tool-addition` (in-history) keeps the exact ACP session alive!
  const devAdd = {
    id: 'dev-add-1',
    role: 'developer',
    content: [{ type: 'tool-addition', toolName: 'inspect_metrics' }],
    source: { kind: 'tool-registry' },
  }
  const turn2Prompt = 'CALL dsh_call_tool {"name":"inspect_metrics","arguments":{"metric":"qps"}}'
  const hist2 = [sys, agentsMd, humanMsg, skillCatalog, assistantFrom('ha1', turn1), devAdd, user('hu-2', turn2Prompt)]
  const turn2 = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-hierarchy',
    tools: [oversizedSubagent, deferredExtra],
    messages: hist2,
  }))
  assert.equal(finishOf(turn2).reason.kind, 'tool-calls')
  assert.equal(prompts()[1].session, p1.session, 'in-history tool-addition keeps the live ACP session intact')
  const [call] = callsOf(turn2)
  assert.equal(call.name, 'inspect_metrics')
})

/** One account as a live configure request spells it. */
const runtimeAccount = (id, extra = {}) => ({
  id, displayName: '', home: '', enabled: true, env: {}, contextWindow: 0,
  visibleModels: [], priority: 1, weight: 1, ...extra,
})

test('live configure keeps the machine account row and its system flag', () => {
  const { runtime } = makeRuntime()
  const status = runtime.configure({
    accounts: [runtimeAccount('default', { system: true, displayName: '本机' }), runtimeAccount('work', { displayName: 'Work' })],
  })
  assert.deepEqual(status.accounts.map(row => [row.id, row.system]), [['default', true], ['work', false]])
  assert.equal(status.accounts[0].label, '本机', 'the machine remark survives the round trip')
  // The list is the only truth: a save without the machine entry removes it.
  const removed = runtime.configure({ accounts: [runtimeAccount('work', { displayName: 'Work' })] })
  assert.deepEqual(removed.accounts.map(row => row.id), ['work'])
})

test('the context window is a global default narrowed by every account that can serve the model', async () => {
  const { runtime } = await verifiedRuntime({ contextWindow: 900_000 })
  const windows = () => runtime.contextWindowFor('gemini-4-carbon')
  assert.equal(runtime.contextWindowFor('gpt-oss-120b-medium'), 131_072, 'even explicit overrides respect smaller model ceilings')
  assert.equal(windows(), 900_000, 'the global default applies while every account follows it')
  runtime.configure({ accounts: [runtimeAccount('default', { system: true, contextWindow: 512_000 })] })
  assert.equal(windows(), 512_000)
  runtime.configure({ accounts: [runtimeAccount('default', { system: true, contextWindow: 1_048_576 })] })
  assert.equal(windows(), 900_000, 'an account can narrow the global window, never widen it')
  runtime.configure({ contextWindow: 0, accounts: [runtimeAccount('default', { system: true })] })
  assert.equal(runtime.contextWindowFor('gpt-oss-120b-medium'), 131_072, 'with no global override GPT-OSS keeps its own window')
  runtime.configure({ accounts: [runtimeAccount('default', { system: true, contextWindow: 100_000 })] })
  assert.equal(windows(), 100_000)
  runtime.configure({
    contextWindow: 900_000,
    accounts: [runtimeAccount('default', { system: true, contextWindow: 512_000, visibleModels: ['claude-opus-5-5'] })],
  })
  assert.equal(runtime.servesModel('default', 'gpt-oss-120b-medium'), false, 'an account visibleModels list still narrows on its own')
  assert.equal(runtime.servesModel('default', 'gemini-4-carbon'), false)
  assert.equal(windows(), 900_000, 'an account that cannot serve the model never narrows its window')
})

test('configured contextWindow > 256K caps at 256K when preflight reports unknown/locked and keeps 900K when unlocked', async () => {
  const lockedWarnings = []
  const lockedRuntime = makeRuntime({
    config: { contextWindow: 900_000 },
    host: { log: { info: () => undefined, warn: msg => { lockedWarnings.push(msg) } } },
  })
  assert.equal(lockedRuntime.runtime.status().configuredContextWindow, 900_000)
  assert.equal(lockedRuntime.runtime.status().contextSource, 'pending')
  assert.equal(lockedRuntime.runtime.contextWindow(), 256_000, 'never advertise unverified capacity even during cold start')
  await collect(lockedRuntime.adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-cap-locked',
    messages: [sys, user('u1', 'hi')],
  }))
  assert.equal(lockedRuntime.runtime.status().unlock?.status, 'unknown')
  assert.equal(lockedRuntime.runtime.status().configuredContextWindow, 900_000)
  assert.equal(lockedRuntime.runtime.contextWindow(), 256_000, 'unverified unlock caps effective contextWindow at 256K')
  assert.equal(lockedRuntime.runtime.contextWindowFor('gemini-4-argon'), 256_000)
  assert.ok(lockedWarnings.some(w => /contextWindow 900000 capped at 256000/.test(w)))

  const unlockedRoot = mkdtempSync(join(tmpdir(), 'agy-unlocked-win-'))
  const unlockedScript = join(unlockedRoot, 'agy-patch.py')
  writeFileSync(unlockedScript, 'print("[=] all gates already unlocked; nothing to write")\n')
  const unlockedRuntime = makeRuntime({
    config: { contextWindow: 900_000, autoPatch: false, patchScript: unlockedScript },
    host: {
      runCommand: async (argv) => {
        if (argv.includes('--version')) return { code: 0, stdout: 'fake-agy 1.5.28', stderr: '' }
        if (argv.includes('--dry-run')) return { code: 0, stdout: '[=] all gates already unlocked; nothing to write\n', stderr: '' }
        return { code: 0, stdout: '{}', stderr: '' }
      },
    },
  })
  await collect(unlockedRuntime.adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-keep-unlocked',
    messages: [sys, user('u1', 'hi')],
  }))
  assert.equal(unlockedRuntime.runtime.status().unlock?.status, 'unlocked')
  assert.equal(unlockedRuntime.runtime.contextWindow(), 900_000, 'verified unlock preserves configured 900K')
  assert.equal(unlockedRuntime.runtime.contextWindowFor('gemini-4-argon'), 900_000)
})

test('official context starts at ACP 1.5.32 and validates decimal K/M and relative overrides', () => {
  for (const v of ['1.5.31', '1.4.99', 'unknown', 'not 1.6.0']) assert.equal(supportsAcpCompact(v), false)
  for (const v of ['1.5.32', 'Antigravity CLI v1.5.33', 'agy 1.6.0', '1.10.0', '2.0.0']) assert.ok(supportsAcpCompact(v))
  assert.equal(officialWindow(0), 512000)
  assert.equal(officialWindow(900000), 786432)
  assert.equal(officialWindow(0, '950K'), 786432)
  assert.equal(officialWindow(0, '0.5M'), 500000)
  assert.equal(officialWindow(750000, '350000'), 350000)
  assert.equal(officialWindow(0, '40K'), 40000)
  assert.equal(officialWindow(750000, '50%', 400000), 200000)
  for (const v of ['1.2.3', '-1', '101%', '', '0', '1e6', 'foo']) assert.equal(compactTokens(v), undefined)
})

test('preflight shares probes, rechecks CLI and script replacement, and refreshes a cached result', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-context-'))
  const command = join(home, 'cli'), patchScript = join(home, 'check')
  writeFileSync(command, 'old')
  let version = '1.5.21', reads = 0, checks = 0
  const probe = new ContextProbe({ command, patchScript, autoPatch: false }, async argv => {
    if (argv.includes('--version')) { reads++; return { code: 0, stdout: version, stderr: '' } }
    assert.ok(argv.includes('--dry-run'))
    checks++
    return { code: 0, stdout: 'all gates already unlocked', stderr: '' }
  })
  const [, first, second] = await Promise.all([probe.inspect('metadata'), probe.inspect('start'), probe.inspect('start')])
  assert.equal(first.unlock.status, 'unknown')
  assert.equal(first, second)
  assert.equal(reads, 1)
  writeFileSync(patchScript, 'stub')
  assert.equal((await probe.inspect('start')).unlock.status, 'unlocked')
  version = '1.5.32'
  writeFileSync(command, 'replacement')
  assert.equal((await probe.inspect('metadata')).unlock.status, 'official')
  version = '1.6.0'
  assert.equal((await probe.inspect('refresh')).version, version)
  assert.equal(checks, 1, 'official path never runs a legacy script')
})

test('cold metadata rechecks transient version errors and recognizes already verified legacy CLIs read-only', async () => {
  const config = { command: fake, patchScript: fake, autoPatch: true }
  const { promise, resolve } = Promise.withResolvers()
  let calls = 0
  const probe = new ContextProbe(config, async argv => {
    assert.ok(argv.includes('--version'))
    if (++calls === 1) throw new Error('transient version lookup failure')
    if (calls === 2) await promise
    return { code: 0, stderr: '', stdout: calls === 2 ? '1.5.32' : '1.6.0' }
  })
  assert.equal((await probe.inspect('metadata')).unlock.status, 'unknown')
  const start = probe.inspect('start')
  const refresh = probe.inspect('refresh')
  resolve()
  assert.equal((await start).unlock.status, 'official')
  assert.equal((await refresh).version, '1.6.0')
  assert.equal(calls, 3)
  const legacy = new ContextProbe(config, async argv => {
    assert.ok(argv.includes('--version') || argv.includes('--dry-run'))
    return { code: 0, stdout: argv.includes('--version') ? '1.5.21' : 'all gates already unlocked', stderr: '' }
  })
  assert.equal((await legacy.inspect('metadata')).unlock.status, 'unlocked')
})

test('#23: Carbon on agy 1.5.32 uses the official window on the first request, including across live changes', async () => {
  const launches = [], commands = []
  const { adapter, runtime, prompts } = makeRuntime({
    config: { autoPatch: true, patchScript: fake },
    env: { FAKE_AGY_EXTRA_MODELS: 'gemini-4-carbon,gemini-helium', FAKE_AGY_EFFORTS: 'low,medium,high,xhigh' },
    onSpawnEnv: env => launches.push(env[COMPACT_ENV]),
    host: { runCommand: async argv => {
      commands.push(argv)
      return { code: 0, stdout: argv.includes('--version') ? '1.5.32' : '{}', stderr: '' }
    } },
  })
  const carbon = 'gemini-4-carbon'
  const info = await adapter.resolveModel('antigravity', carbon)
  assert.equal(info.context.contextWindow, 512000)
  assert.equal(launches.length, 0)
  assert.equal(runtime.status().contextSource, 'official')
  assert.equal(runtime.status().contextWindows[carbon], 512000)
  const request = { provider: 'antigravity', model: carbon, sessionId: 'window', messages: [sys, user('u', 'hello')] }
  await collect(adapter.stream(request))
  assert.deepEqual(launches, ['512000'])
  const windows = runtime.configure({ contextWindow: 750000 }).contextWindows
  assert.equal(windows[carbon], 750000)
  assert.equal(windows['gemini-helium'], 512000)
  assert.equal(runtime.status().contextLimits['gemini-helium'], 'model')
  await collect(adapter.stream({ ...request, sessionId: 'helium', model: 'gemini-helium', reasoningEffort: 'xhigh' }))
  assert.deepEqual(launches, ['512000', '750000'])
  assert.equal(prompts().at(-1).model, 'gemini-helium')
  assert.match(prompts().at(-1).level, /xhigh/)
  assert.equal(runtime.configure({ contextWindow: 900000 }).contextWindows[carbon], 786432)
  assert.equal(runtime.status().configuredContextWindow, 900000)
  assert.equal(runtime.contextWindowFor('gpt-oss-120b-medium'), 131072)
  assert.ok(!commands.some(argv => argv.includes('--dry-run') || argv.includes('--in-place')))
  assert.equal(commands.filter(argv => argv.includes('--version')).length, 1)
})

test('changing a window while a tool is parked never drops its result or inflates the live window', async () => {
  const launches = []
  const { runtime, adapter } = makeRuntime({
    host: { runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }) },
    onSpawnEnv: env => launches.push(env[COMPACT_ENV]),
  })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'context-parked', tools: [bash] }
  const messages = [sys, user('u1', 'CALL bash {"command":"ls"}')]
  const start = await collect(adapter.stream({ ...base, messages }))
  const [call] = callsOf(start)
  assert.equal(runtime.configure({ contextWindow: 750000 }).contextWindows[base.model], 512000)
  assert.equal(runtime.status().contextLimits[base.model], 'busy')
  runtime.configure({ accounts: [runtimeAccount('default', { system: true, env: { [COMPACT_ENV]: '700K' } })] })
  messages.push(assistantFrom('a1', start), tool('t1', call.id, 'done'))
  const resumed = await collect(adapter.stream({ ...base, messages }))
  assert.equal(textOf(resumed), 'RESULT(bash)=done')
  assert.deepEqual(launches, ['512000'])
  messages.push(assistantFrom('a2', resumed), user('u2', 'continue'))
  const next = await collect(adapter.stream({ ...base, messages }))
  assert.equal(finishOf(next).reason.kind, 'stop')
  assert.deepEqual(launches, ['512000', '700000'])
})

test('model inventory, account cap and precise environment override can all narrow 1.6.0', async () => {
  const launches = []
  const { runtime, adapter } = makeRuntime({
    config: { accounts: [runtimeAccount('default', { system: true, contextWindow: 400000, env: { [COMPACT_ENV]: '350K' } })] },
    host: { runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }) },
    onSpawnEnv: env => launches.push(env[COMPACT_ENV]),
  })
  const model = 'gemini-helium'
  assert.equal((await adapter.resolveModel('antigravity', model)).context.contextWindow, 350000)
  await runtime.ensureReady()
  assert.deepEqual(launches, ['350000'])
  assert.equal(runtime.status().contextWindows[model], 350000)
  assert.equal(runtime.status().contextLimits[model], 'account')
  runtime.configure({ contextWindow: 750000 })
  runtime.catalog.mergeAccountInventories([[{ id: model, name: 'Gemini Helium' }]], {}, { [model]: 250000 })
  assert.equal(runtime.status().contextWindows[model], 250000)
  assert.equal((await adapter.resolveModel('antigravity', model)).context.contextWindow, 250000)
})

test('Windows preflight locates agy.exe in LOCALAPPDATA and PATH while skipping IDE shims and WindowsApps stubs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-win-preflight-'))
  const ideBin = join(root, 'Programs', 'Antigravity', 'bin')
  const pathBin = join(root, 'custom-bin')
  const localAppData = join(root, 'AppData', 'Local')
  mkdirSync(ideBin, { recursive: true })
  mkdirSync(pathBin, { recursive: true })
  // Extensionless IDE shell shim, .cmd wrapper, directories, and zero-byte stubs must not match on win32.
  writeFileSync(join(ideBin, 'agy'), '#!/bin/sh\n')
  writeFileSync(join(ideBin, 'agy.cmd'), '@echo off\r\n')
  const zeroStubDir = join(root, 'stub-bin')
  mkdirSync(join(zeroStubDir, 'agy.exe'), { recursive: true })
  const zeroFileDir = join(root, 'zero-file-bin')
  mkdirSync(zeroFileDir, { recursive: true })
  writeFileSync(join(zeroFileDir, 'agy.exe'), '')
  const pathAgyExe = join(pathBin, 'agy.exe')
  writeFileSync(pathAgyExe, 'MZ')

  assert.equal(
    resolveAgyBinary('', {
      platform: 'win32',
      home: root,
      env: { LOCALAPPDATA: localAppData, Path: `${ideBin};${zeroStubDir};${zeroFileDir};"${pathBin}"` },
    }),
    pathAgyExe,
  )

  const defaultWinExe = join(localAppData, 'agy', 'bin', 'agy.exe')
  mkdirSync(dirname(defaultWinExe), { recursive: true })
  writeFileSync(defaultWinExe, 'MZ')
  assert.equal(
    resolveAgyBinary('', {
      platform: 'win32',
      home: root,
      env: { LOCALAPPDATA: localAppData, PATH: `${ideBin};${pathBin}` },
    }),
    defaultWinExe,
  )

  // Python lookup skips zero-byte Microsoft\WindowsApps stubs and picks real python.exe, or falls back to py.exe -3.
  const winApps = join(localAppData, 'Microsoft', 'WindowsApps')
  const condaDir = join(root, 'Python311')
  const sysRoot = join(root, 'Windows')
  mkdirSync(winApps, { recursive: true })
  mkdirSync(condaDir, { recursive: true })
  mkdirSync(sysRoot, { recursive: true })
  writeFileSync(join(winApps, 'python.exe'), '')
  writeFileSync(join(winApps, 'python3.exe'), '')
  writeFileSync(join(sysRoot, 'py.exe'), 'MZ-py')

  assert.deepEqual(
    resolvePythonArgv({
      platform: 'win32',
      home: root,
      env: { PATH: winApps, SystemRoot: sysRoot },
    }),
    [join(sysRoot, 'py.exe'), '-3'],
  )

  const realPy = join(condaDir, 'python.exe')
  writeFileSync(realPy, 'MZ-python')
  assert.deepEqual(
    resolvePythonArgv({
      platform: 'win32',
      home: root,
      env: { PATH: `${winApps};${condaDir}`, SystemRoot: sysRoot },
    }),
    [realPy],
  )

  const script = join(root, 'agy-patch.py')
  writeFileSync(script, '# stub\n')
  const calls = []
  const unlock = await checkUnlock(
    defaultWinExe,
    script,
    true,
    async (argv) => {
      calls.push(argv)
      return { code: 0, stdout: '[=] all gates already unlocked; nothing to write\n', stderr: '' }
    },
    { platform: 'win32', home: root, env: { PATH: `${winApps};${condaDir}`, SystemRoot: sysRoot } },
  )
  assert.equal(unlock.status, 'unlocked')
  assert.equal(calls[0][0], realPy)

  assert.throws(() => assertSupportedAgyVersion('1.2.7', defaultWinExe), /1\.2\.7.*agy update/)
  assert.doesNotThrow(() => assertSupportedAgyVersion('1.5.2', defaultWinExe))
  assert.doesNotThrow(() => assertSupportedAgyVersion('Antigravity CLI 1.5.2', defaultWinExe))
  assert.doesNotThrow(() => assertSupportedAgyVersion('fake-agy 0.0.1', defaultWinExe))

  // File-backed OAuth token sync seeds isolated home and updates only when source is newer.
  const cliAuthDir = join(root, '.gemini', 'antigravity-cli')
  const isolatedHome = join(root, '.dsh', 'cache', 'antigravity-acp')
  mkdirSync(cliAuthDir, { recursive: true })
  const srcToken = join(cliAuthDir, 'antigravity-oauth-token')
  const dstToken = join(isolatedHome, 'agy', 'antigravity-oauth-token')
  writeFileSync(srcToken, 'token-v1')
  utimesSync(srcToken, 1_700_000_100, 1_700_000_100)
  prepareHome(isolatedHome, root)
  assert.equal(readFileSync(dstToken, 'utf8'), 'token-v1')

  // Newer refreshed token in isolated home is preserved over older CLI token; with mirrorToCli it also updates sandboxed CLI home.
  writeFileSync(dstToken, 'token-refreshed')
  utimesSync(dstToken, 1_700_000_200, 1_700_000_200)
  syncOAuthToken(isolatedHome, root)
  assert.equal(readFileSync(dstToken, 'utf8'), 'token-refreshed')
  assert.equal(readFileSync(srcToken, 'utf8'), 'token-v1')
  syncOAuthToken(isolatedHome, root, true)
  assert.equal(readFileSync(srcToken, 'utf8'), 'token-refreshed')

  // Fresh terminal `agy` sign-in updates isolated home when source mtime advances.
  writeFileSync(srcToken, 'token-v3')
  utimesSync(srcToken, 1_700_000_300, 1_700_000_300)
  syncOAuthToken(isolatedHome, root)
  assert.equal(readFileSync(dstToken, 'utf8'), 'token-v3')
})

test('multi-turn tool calls mint distinct session-wide ToolCallIds so PTC subCallIds (<id>:ptc:1) never repeat across turns', async () => {
  const { adapter } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-ptc-unique', tools: [bash] }
  let history = [sys]
  const seenCallIds = new Set()
  const seenPtcSubCallIds = new Set()

  for (let turnIdx = 1; turnIdx <= 3; turnIdx++) {
    history = [...history, user(`u${turnIdx}`, `CALL bash {"command":"echo turn-${turnIdx}"}`)]
    const step1 = await collect(adapter.stream({ ...base, messages: history }))
    assert.equal(finishOf(step1).reason.kind, 'tool-calls')
    const [call] = callsOf(step1)
    assert.match(call.id, /^agy_[0-9a-f]{12}_1$/, 'ToolCallId uses [a-z0-9_] only for cross-provider safety')
    assert.equal(seenCallIds.has(call.id), false, `turn ${turnIdx} repeated ToolCallId ${call.id}`)
    seenCallIds.add(call.id)
    const ptcSubId = `${call.id}:ptc:1`
    assert.equal(seenPtcSubCallIds.has(ptcSubId), false, `turn ${turnIdx} repeated PTC subCallId ${ptcSubId}`)
    seenPtcSubCallIds.add(ptcSubId)

    history = [...history, assistantFrom(`a${turnIdx}-1`, step1), tool(`t${turnIdx}`, call.id, `out-${turnIdx}`)]
    const step2 = await collect(adapter.stream({ ...base, messages: history }))
    assert.equal(finishOf(step2).reason.kind, 'stop')
    history = [...history, assistantFrom(`a${turnIdx}-2`, step2)]
  }
  assert.equal(seenCallIds.size, 3)
  assert.equal(seenPtcSubCallIds.size, 3)
})

test('subagent sessions expire at subagentSessionTtlMs while main sessions keep the slot live', async () => {
  const { adapter, runtime } = makeRuntime({
    config: { idleSessionTtlMs: 60_000, subagentSessionTtlMs: 15, idleProcessTtlMs: 60_000 },
    host: { isSubagentSession: id => id === 'sub-1' },
  })
  const mainChunks = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'main-1', messages: [sys, user('u1', 'hi')] }))
  const subChunks = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'sub-1', messages: [sys, user('u2', 'hi')] }))
  assert.equal(finishOf(mainChunks).reason.kind, 'stop')
  assert.equal(finishOf(subChunks).reason.kind, 'stop')
  assert.equal(runtime.status().liveSessions, 2)

  await new Promise(resolve => setTimeout(resolve, 35))
  runtime.sweep()
  assert.equal(runtime.status().liveSessions, 1)
  assert.equal(runtime.conversations.size, 1)
  assert.ok(runtime.slots.get('default')?.process?.alive, 'slot process stays alive for active main session')
})

test('idle account slot processes stop at idleProcessTtlMs once no session remains', async () => {
  let procStopped = false
  const { adapter, runtime } = makeRuntime({
    config: { idleSessionTtlMs: 60_000, subagentSessionTtlMs: 15, idleProcessTtlMs: 25 },
    host: {
      isSubagentSession: id => id === 'sub-1',
      spawnAcp: (argv, cwd) => {
        const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
        child.on('exit', () => { procStopped = true })
        return {
          stdin: child.stdin,
          stdout: child.stdout,
          exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
          terminate: () => child.kill(),
          stderrTail: () => '',
        }
      },
    },
  })
  const subChunks = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'sub-1', messages: [sys, user('u1', 'hi')] }))
  assert.equal(finishOf(subChunks).reason.kind, 'stop')
  assert.equal(runtime.slots.get('default')?.process?.alive, true)

  await new Promise(resolve => setTimeout(resolve, 45))
  runtime.sweep()
  assert.equal(runtime.status().liveSessions, 0)
  assert.equal(runtime.slots.get('default')?.process, undefined)
  assert.equal(runtime.slots.get('default')?.state, 'idle')
  assert.equal(runtime.slots.get('default')?.error, undefined)
  assert.equal(runtime.status().lastError, undefined)
  const deadline = Date.now() + 3_000
  while (!procStopped && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  assert.equal(procStopped, true, 'idle ACP slot child process terminated')
})

test('reapOrphanAntigravityProcesses targets only PPID=1 isolated DSH roots and spares IDE/.gemini', () => {
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'agy-reap-root-'))
  const killed = []
  const psOutput = [
    `  301     1 /usr/local/bin/agy acp --gemini-dir ${isolatedRoot}/default --app-data-dir agy`,
    `  302     1 /opt/agy/language_server_macos_arm --gemini-dir ${isolatedRoot}/work`,
    `  303     1 /Applications/Antigravity.app/Contents/MacOS/Antigravity --gemini-dir ${isolatedRoot}/default`,
    '  304     1 /usr/local/bin/agy acp --gemini-dir /Users/dev/.gemini/antigravity-cli',
    `  305 99999 /usr/local/bin/agy acp --gemini-dir ${isolatedRoot}/default --app-data-dir agy`,
  ].join('\n')
  const reaped = reapOrphanAntigravityProcesses(isolatedRoot, {
    platform: 'darwin',
    listProcesses: () => psOutput,
    killPid: pid => killed.push(pid),
  })
  assert.equal(reaped, 2)
  assert.deepEqual(killed, [301, 302])
})

test('permission gate accepts agy >= 1.5.8 name-only MCP reports in bridge and native modes while rejecting spoofs/conflicts', async () => {
  const { adapter } = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-nameonly', tools: [bash, read] }
  const step1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'NAMEONLYCALL bash {"command":"pwd"}')] }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const [call] = callsOf(step1)
  assert.equal(call.name, 'bash')
  const resumed = await collect(adapter.stream({
    ...base,
    messages: [sys, user('u1', 'NAMEONLYCALL bash {"command":"pwd"}'), assistantFrom('a1', step1), tool('t1', call.id, '/workspace')],
  }))
  assert.equal(finishOf(resumed).reason.kind, 'stop')
  assert.equal(textOf(resumed), 'RESULT(bash)=/workspace')

  const warnings = []
  const options = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }]
  const makeState = (reportedToolCalls, overrides = {}) => ({
    sessionId: 's1',
    tenantKey: 't1',
    turnLive: true,
    engineMode: 'bridge',
    reportedToolCalls,
    advertisedToolNames: new Set(['bash']),
    ...overrides,
  })

  for (const engineMode of ['bridge', 'native']) {
    const reported = new Map()
    assert.equal(recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_1',
      name: 'mcp_dsh_bash',
      kind: 'other',
      title: 'Run mcp_dsh_bash',
      rawInput: { command: 'pwd' },
    }), 'created')
    assert.equal(recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_1',
      name: 'mcp_dsh_bash',
      kind: 'other',
      status: 'pending',
    }), 'merged')
    const outcome = answerPermission(makeState(reported, { engineMode }), {
      sessionId: 's1',
      toolCall: { toolCallId: 'call_1', name: 'mcp_dsh_bash', kind: 'other', title: 'Run mcp_dsh_bash', rawInput: { command: 'pwd' } },
      options,
    }, { hasHandshake: () => true, warn: m => warnings.push(m) })
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'allow' })
  }

  {
    const reported = new Map()
    recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_meta',
      name: 'mcp_dsh_dsh_call_tool',
      kind: 'other',
      title: 'Run mcp_dsh_dsh_call_tool',
    })
    const outcome = answerPermission(makeState(reported), {
      sessionId: 's1',
      toolCall: { toolCallId: 'call_meta', name: 'mcp_dsh_dsh_call_tool', kind: 'other', title: 'Run mcp_dsh_dsh_call_tool' },
      options,
    }, { hasHandshake: () => true, warn: m => warnings.push(m) })
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'allow' })
  }

  {
    const reported = new Map()
    recordReportedToolCall({ reportedToolCalls: reported }, { sessionUpdate: 'tool_call', toolCallId: 'call_unoffered', name: 'mcp_dsh_write', kind: 'other' })
    assert.deepEqual(answerPermission(makeState(reported), {
      sessionId: 's1',
      toolCall: { toolCallId: 'call_unoffered', name: 'mcp_dsh_write', kind: 'other' },
      options,
    }, { hasHandshake: () => true, warn: m => warnings.push(m) }), { outcome: 'selected', optionId: 'deny' })

    assert.deepEqual(answerPermission(makeState(new Map()), {
      sessionId: 's1',
      toolCall: { toolCallId: 'call_stale', name: 'mcp_dsh_bash', kind: 'other' },
      options,
    }, { hasHandshake: () => true, warn: m => warnings.push(m) }), { outcome: 'selected', optionId: 'deny' })

    const mismatch = new Map()
    recordReportedToolCall({ reportedToolCalls: mismatch }, { sessionUpdate: 'tool_call', toolCallId: 'call_ok', name: 'mcp_dsh_bash', kind: 'other' })
    assert.deepEqual(answerPermission(makeState(mismatch), {
      sessionId: 's1',
      toolCall: { toolCallId: 'call_ok', name: 'mcp_dsh_read_file', kind: 'other' },
      options,
    }, { hasHandshake: () => true, warn: m => warnings.push(m) }), { outcome: 'selected', optionId: 'deny' })

    const selfConflict = new Map()
    assert.equal(recordReportedToolCall({ reportedToolCalls: selfConflict }, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_bad',
      name: 'mcp_dsh_bash',
      mcpToolName: 'read_file',
      mcpServerName: 'dsh',
    }), 'conflict')
    assert.deepEqual(answerPermission(makeState(selfConflict), {
      sessionId: 's1',
      toolCall: { toolCallId: 'call_bad', name: 'mcp_dsh_bash' },
      options,
    }, { hasHandshake: () => true, warn: m => warnings.push(m) }), { outcome: 'selected', optionId: 'deny' })

    assert.deepEqual(answerPermission(makeState(new Map()), {
      sessionId: 's1',
      toolCall: { toolCallId: 'call_builtin_probe', name: 'bash', kind: 'other', rawInput: {} },
      options,
    }, { hasHandshake: () => true, warn: m => warnings.push(m) }), { outcome: 'selected', optionId: 'deny' })
  }
})

test('McpBridge answers HTTP 400 on malformed request target URLs without crashing', async () => {
  const bridge = new McpBridge({
    authorize: () => false,
    listTools: () => [],
    callTool: async () => ({ content: [] }),
  }, { keepAliveMs: 1_000 })
  await bridge.start()
  try {
    const port = Number(new URL(bridge.url).port)
    for (const target of ['//[', '//', 'http://[::1']) {
      const response = await new Promise((resolve, reject) => {
        const socket = createConnection({ host: '127.0.0.1', port }, () => {
          socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
        })
        let raw = ''
        socket.setEncoding('utf8')
        socket.on('data', chunk => { raw += chunk })
        socket.on('end', () => resolve(raw))
        socket.on('error', reject)
      })
      assert.match(response, /^HTTP\/1\.1 400 /)
    }
  } finally {
    await bridge.close()
  }
})

test('Gemini 4 Hydrogen/Neon xhigh and Claude 5.5 max efforts discover, fold stale caches, and snap cleanly', async () => {
  const cachePath = join(mkdtempSync(join(tmpdir(), 'agy-xhigh-cache-')), 'catalog.json')
  writeFileSync(cachePath, JSON.stringify({
    models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
    efforts: ['low', 'medium', 'high'],
    byModel: {
      'gemini-4-hydrogen': ['low', 'medium', 'high'],
      'gemini-4-hydrogen-xhigh': [],
    },
    maxTokens: {
      'gemini-4-hydrogen': 256_000,
      'gemini-4-hydrogen-xhigh': 1_048_576,
    },
  }))
  const catalog = new ModelCatalog(cachePath)
  assert.deepEqual(catalog.effortsFor('gemini-4-hydrogen'), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(catalog.maxTokensFor('gemini-4-hydrogen'), 1_048_576)

  const { adapter, prompts } = makeRuntime({
    env: {
      FAKE_AGY_EXTRA_MODELS: 'gemini-4-hydrogen,gemini-4-neon',
      FAKE_AGY_EFFORTS: 'low,medium,high,xhigh',
    },
  })
  const xhighChunks = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'xhigh',
    sessionId: 'S-xhigh',
    messages: [sys, user('u1', 'hello xhigh')],
  }))
  assert.equal(finishOf(xhighChunks).reason.kind, 'stop')
  assert.equal(prompts()[0].model, 'gemini-4-hydrogen')
  assert.equal(prompts()[0].level, 'xhigh')
  const resolved = await adapter.resolveModel('antigravity', 'gemini-4-hydrogen')
  assert.deepEqual(resolved.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])

  // When a session reports only low/medium/high for thought_level, requesting xhigh snaps to high.
  const snapRuntime = makeRuntime({
    env: { FAKE_AGY_EXTRA_MODELS: 'gemini-4-carbon', FAKE_AGY_EFFORTS: 'low,medium,high' },
  })
  const snapped = await collect(snapRuntime.adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-carbon',
    reasoningEffort: 'xhigh',
    sessionId: 'S-snap',
    messages: [sys, user('u1', 'hello carbon')],
  }))
  assert.equal(finishOf(snapped).reason.kind, 'stop')
  assert.equal(snapRuntime.prompts()[0].level, 'high')
})

test('MCP permission refusal that ends the turn with zero output throws PERMISSION_DENIED instead of EMPTY_RESPONSE', async () => {
  const { adapter } = makeRuntime({ env: { FAKE_AGY_EXTRA_MODELS: 'gemini-4-hydrogen' } })
  await assert.rejects(
    collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-hydrogen',
      sessionId: 'S-mcp-deny',
      tools: [bash],
      messages: [sys, user('u1', 'MCPREJECTABORT read {"path":"a.txt"}')],
    })),
    err => err.code === 'PERMISSION_DENIED' && /Antigravity MCP tool call refused/.test(err.message),
  )
})

test('replayPrompt preserves non-offloaded user images from kept history while skipping duplicates, offloaded blocks, and dropped turns', async () => {
  const img = (attachmentId, offloaded = false) => ({
    type: 'image',
    attachment: { attachmentId, width: 10, height: 10, bytes: 3, mediaType: 'image/png' },
    ...(offloaded ? { offloaded: true } : {}),
  })
  const resolvedIds = []
  const history = [
    { id: 'u-dropped', role: 'user', content: [{ type: 'text', text: `DROP_TURN ${'x'.repeat(240)}` }, img('img-dropped')], source: { kind: 'user' } },
    { id: 'a-dropped', role: 'assistant', content: [{ type: 'text', text: 'drop reply' }], source: { kind: 'model', provider: 'antigravity' } },
    {
      id: 'u-kept',
      role: 'user',
      content: [
        { type: 'text', text: 'check images' },
        img('img-kept-1'),
        img('img-offloaded', true),
        img('img-dup-with-input'),
      ],
      source: { kind: 'user' },
    },
    { id: 'a-kept', role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', provider: 'antigravity' } },
  ]
  const input = [
    { id: 'u-live', role: 'user', content: [{ type: 'text', text: 'next' }, img('img-dup-with-input')], source: { kind: 'user' } },
  ]
  const blocks = await replayPrompt(
    history,
    input,
    async (block) => {
      resolvedIds.push(block.attachment.attachmentId)
      return { data: `data:${block.attachment.attachmentId}`, mimeType: 'image/png' }
    },
    310,
  )
  assert.deepEqual(resolvedIds, ['img-dup-with-input', 'img-kept-1'])
  const images = blocks.filter(b => b.type === 'image')
  assert.equal(images.length, 2)
  assert.equal(images[0].data, 'data:img-kept-1')
  assert.equal(images[1].data, 'data:img-dup-with-input')
  const historyText = blocks[0].text
  assert.match(historyText, /^<dsh_history>/)
  assert.match(historyText, /Earlier 2 history messages omitted/)
  assert.doesNotMatch(historyText, /DROP_TURN/)
  assert.equal(blocks[1].text, '[History image img-kept-1]\n')

  // Full runtime rebuild on a fresh runtime (e.g. after ACP restart) also delivers the earlier user image inline.
  const firstRun = makeRuntime()
  const turn1 = await collect(firstRun.adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-replay-img',
    messages: [sys, { id: 'u-img', role: 'user', content: [{ type: 'text', text: 'first' }, img('img-turn1')], source: { kind: 'user' } }],
  }))
  assert.equal(finishOf(turn1).reason.kind, 'stop')
  const restartedRun = makeRuntime()
  const turn2 = await collect(restartedRun.adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-replay-img',
    messages: [
      sys,
      { id: 'u-img', role: 'user', content: [{ type: 'text', text: 'first' }, img('img-turn1')], source: { kind: 'user' } },
      assistantFrom('a1', turn1),
      user('u2', 'second without image'),
    ],
  }))
  assert.equal(finishOf(turn2).reason.kind, 'stop')
  assert.match(restartedRun.prompts()[0].text, /<dsh_history>/)
  assert.equal(restartedRun.prompts()[0].images, 1)
})

test('sweep preserves an account process while a conversation is opening', async () => {
  let procStopped = false
  const { adapter, runtime } = makeRuntime({
    config: { idleSessionTtlMs: 60_000, subagentSessionTtlMs: 15, idleProcessTtlMs: 25 },
    host: {
      isSubagentSession: id => id === 'sub-1',
      spawnAcp: (argv, cwd) => {
        const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
        child.on('exit', () => { procStopped = true })
        return {
          stdin: child.stdin,
          stdout: child.stdout,
          exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
          terminate: () => child.kill(),
          stderrTail: () => '',
        }
      },
    },
  })
  const subChunks = await collect(adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'sub-1', messages: [sys, user('u1', 'hi')] }))
  assert.equal(finishOf(subChunks).reason.kind, 'stop')

  const openingConv = {
    key: 'main-open|main',
    dshSessionId: 'main-open',
    purpose: 'main',
    tag: 'open1',
    accountId: 'default',
    sessionId: undefined,
    opening: true,
    turn: undefined,
    lastUsed: Date.now(),
  }
  runtime.conversations.set(openingConv.key, openingConv)

  await new Promise(resolve => setTimeout(resolve, 45))
  runtime.sweep()
  assert.equal(runtime.slots.get('default')?.process?.alive, true, 'sweep must spare process while conv.opening is true')
  assert.equal(procStopped, false)

  openingConv.opening = false
  runtime.sweep()
  assert.equal(runtime.slots.get('default')?.process, undefined)
  const deadline = Date.now() + 3_000
  while (!procStopped && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  assert.equal(procStopped, true, 'process stops once conv.opening clears and slot stays idle')
})
