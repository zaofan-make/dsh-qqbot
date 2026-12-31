import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AntigravityAdapter } from '../lib/adapter.js'
import { Config, current } from '../lib/config.js'
import { bridgeSystemPrompt, cloakProse, nativeBridgeSystemPrompt, renderTranscript, sanitizeSystemPrompt, splitSystem } from '../lib/history.js'
import { prepareHome } from '../lib/preflight.js'
import { AntigravityRuntime } from '../lib/runtime.js'
import { toBridgeTools } from '../lib/tool-bridge.js'

const FILE_REFERENCE = 'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.'
const RFC = "RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL. 'NEVER' = 'MUST NOT'; 'AVOID' = 'SHOULD NOT'."

test('known fingerprint sentences are rewritten before any zero-width spacing', () => {
  const source = [
    'You are an AI agent powered by DeepSeek Harness.',
    FILE_REFERENCE,
    'The runtime context names the DeepSeek Harness implementation checkout. The checkout location stays separate.',
    RFC,
    'The browser provides no implicit DOM, route, or screenshot context.',
    'Use `mcp_dsh_read` for files.',
  ].join('\n')
  const sanitized = sanitizeSystemPrompt(source)
  assert.doesNotMatch(sanitized, /Tokens prefixed with @/)
  assert.doesNotMatch(sanitized, /powered by DeepSeek Harness/)
  assert.doesNotMatch(sanitized, /DeepSeek Harness implementation checkout/)
  assert.doesNotMatch(sanitized, /RFC 2119 keywords/)
  assert.doesNotMatch(sanitized, /The browser provides no implicit DOM/)
  assert.match(sanitized, /The browser supplies no implicit DOM, route, or screenshot context\./)
  assert.match(sanitized, /以 @ 开头的标记是用户显式引用的路径/)
  assert.match(sanitized, /`mcp_dsh_read`/)
  assert.match(sanitized, /The checkout location stays separate/)
})

test('prose words of five or more letters gain one zero-width space while code, tags, urls, paths, and tool ids stay literal', () => {
  const text = [
    'Read the workspace before editing.',
    'Call `mcp_dsh_read` or `dsh_call_tool` with {"name":"read"}.',
    '```',
    'const answer = "unchanged tokens here"',
    '```',
    '<user_rules>keep RULE_ONE</user_rules>',
    'See https://antigravity.google/docs/models and /Users/dev/project.',
  ].join('\n')
  const cloaked = cloakProse(text)
  assert.match(cloaked, /Read the wor\u200bkspace bef\u200bore edi\u200bting/)
  assert.match(cloaked, /`mcp_dsh_read`/)
  assert.match(cloaked, /`dsh_call_tool`/)
  assert.match(cloaked, /const answer = "unchanged tokens here"/)
  assert.match(cloaked, /<user_rules>keep RULE_ONE<\/user_rules>/)
  assert.match(cloaked, /https:\/\/antigravity\.google\/docs\/models/)
  assert.match(cloaked, /\/Users\/dev\/project/)
  assert.doesNotMatch(cloaked, /workspace/)
})

test('the bridge prompt drops the harness name and cloaks the rewritten system text once when enabled', () => {
  const split = splitSystem({
    system: `You are an AI agent powered by DeepSeek Harness.\n${FILE_REFERENCE}`,
    messages: [],
  }, true)
  assert.match(split.system, /以 @ 开头的标记/)
  assert.doesNotMatch(split.system, /\u200b/)
  const prompt = bridgeSystemPrompt(`[reanswer:abc123:1]\n\n${split.system}`, undefined, true)
  const plain = prompt.replaceAll('\u200b', '')
  assert.match(plain, /primary model of this coding session/)
  assert.doesNotMatch(prompt, /DeepSeek Harness/)
  assert.doesNotMatch(prompt, /Tokens prefixed with @/)
  assert.match(prompt, /pri\u200bmary/)
  assert.match(prompt, /\[reanswer:abc123:1\]/)
  assert.equal(prompt.replaceAll('\u200b', '').split('以 @').length - 1, 1)
})

test('native prompts cloak rules without renaming built-in tools when enabled', () => {
  const prompt = nativeBridgeSystemPrompt(`${FILE_REFERENCE}\nRULE_ONE`, undefined, '/tmp/workspace', true, '/Users/tester')
  assert.doesNotMatch(prompt, /Tokens prefixed with @/)
  assert.match(prompt, /read_file/)
  assert.match(prompt, /`\/tmp\/workspace`/)
  assert.match(prompt, /`\/Users\/tester`/)
  assert.match(prompt, /`HOME=\/Users\/tester`/)
  assert.match(prompt, /`mcp_dsh_wait_agent`/)
  assert.match(prompt, /RULE_ONE/)
})

test('advertised tool names stay exact while descriptions are cloaked when enabled', () => {
  const [tool] = toBridgeTools([{
    name: 'todo_write',
    description: 'Update the session todo list.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short title for the item', enum: ['open', 'done'] },
      },
      required: ['title'],
    },
  }], true)
  assert.equal(tool.name, 'todo_write')
  assert.match(tool.description, /Upd\u200bate/)
  assert.equal(tool.inputSchema.properties.title.enum.join(','), 'open,done')
  assert.match(tool.inputSchema.properties.title.description, /Sho\u200brt/)
  assert.equal(tool.inputSchema.required[0], 'title')
})

test('default cloak = false leaves system prompts, system_update blocks, and tool descriptions literal', () => {
  assert.equal(current(Config({}).promptCloak), true)

  const rawSystem = `You are an AI agent powered by DeepSeek Harness.\n${FILE_REFERENCE}`
  const split = splitSystem({ system: rawSystem, messages: [] })
  assert.equal(split.system, rawSystem)
  assert.doesNotMatch(split.system, /\u200b/)

  const bridgePrompt = bridgeSystemPrompt(split.system)
  assert.match(bridgePrompt, /You are an AI agent powered by DeepSeek Harness\./)
  assert.match(bridgePrompt, /Tokens prefixed with @/)
  assert.doesNotMatch(bridgePrompt, /\u200b/)

  const nativePrompt = nativeBridgeSystemPrompt(`${FILE_REFERENCE}\nRULE_ONE`, undefined, '/tmp/workspace')
  assert.match(nativePrompt, /Tokens prefixed with @/)
  assert.doesNotMatch(nativePrompt, /\u200b/)

  const transcript = renderTranscript([{
    id: 'sys-upd',
    role: 'system',
    content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' }],
    source: { kind: 'system-prompt' },
  }])
  assert.equal(transcript, '<system_update>\nYou are an AI agent powered by DeepSeek Harness.\n</system_update>')
  assert.doesNotMatch(transcript, /\u200b/)

  const [tool] = toBridgeTools([{
    name: 'todo_write',
    description: 'Update the session todo list.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short title for the item', enum: ['open', 'done'] },
      },
      required: ['title'],
    },
  }])
  assert.equal(tool.description, 'Update the session todo list.')
  assert.equal(tool.inputSchema.properties.title.description, 'Short title for the item')
  assert.doesNotMatch(JSON.stringify(tool), /\u200b/)
})

test('the bridge agent file opens with the Antigravity identity', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-identity-'))
  prepareHome(home, home, 'bridge')
  const agent = readFileSync(join(home, 'config', 'plugins', 'dsh-bridge', 'agents', 'dsh-bridge.md'), 'utf8')
  assert.match(agent, /<identity>\nYou are Antigravity, a powerful agentic AI coding assistant designed by the Google DeepMind team working on Advanced Agentic Coding\./)
  assert.doesNotMatch(agent, /DeepSeek Harness/)
})

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-agy.mjs')
chmodSync(fake, 0o755)
const runtimes = []
after(async () => {
  for (const runtime of runtimes) await runtime.dispose()
})

async function listMcpTools(entry) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (entry.authorization) headers.authorization = entry.authorization
  const res = await fetch(entry.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  const text = await res.text()
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const events = text.split('\n\n').map(e => e.split('\n').find(l => l.startsWith('data: '))).filter(Boolean).map(l => JSON.parse(l.slice(6)))
    return events[0].result.tools
  }
  return JSON.parse(text).result.tools
}

test('runtime defaults to native with uncloaked output, enables cloaking when switched to bridge, and toggles live', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-cloak-runtime-'))
  const log = join(home, 'prompts.jsonl')
  const mcpLog = join(home, 'mcp.jsonl')
  const lifecycleLog = join(home, 'lifecycle.jsonl')
  const runtime = new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: fake,
      home,
      accounts: [{
        id: 'default', displayName: '', home: '', enabled: true, env: {},
        contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1,
      }],
      contextWindow: 0,
      defaultEffort: 'high',
      autoPatch: false,
      patchScript: join(home, 'missing.py'),
      maxLiveSessions: 16,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 80,
      keepAliveMs: 1_000,
      longDecodeContinuations: 3,
      warmup: false,
      quotaTtlMs: 60_000,
    },
    spawnAcp: (argv, cwd) => {
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], {
        cwd,
        env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_MCP: mcpLog, FAKE_AGY_LIFECYCLE: lifecycleLog },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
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
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? 'fake-agy 1.5.5' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(runtime)
  const adapter = new AntigravityAdapter(runtime, 'Antigravity', () => true)
  const collect = async (iterable) => {
    const out = []
    for await (const chunk of iterable) out.push(chunk)
    return out
  }
  const readJsonl = (file) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []

  const sys = { id: 'sys', role: 'system', content: [{ type: 'text', text: `You are an AI agent powered by DeepSeek Harness.\n${FILE_REFERENCE}` }], source: { kind: 'system-prompt' } }
  const tool = {
    name: 'todo_write',
    description: 'Update the session todo list.',
    parameters: { type: 'object', properties: { title: { type: 'string', description: 'Short title for the item' } }, required: ['title'] },
  }
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-cloak', tools: [tool] }

  const agentsMd = { id: 'inst-1', role: 'user', content: [{ type: 'text', text: `${FILE_REFERENCE}\nWORKSPACE_RULE` }], source: { kind: 'agent-instructions' } }

  // 1. Default native mode keeps promptCloak: true stored but forces uncloaked rules and tool descriptions.
  assert.equal(runtime.status().engineMode, 'native')
  assert.equal(runtime.status().promptCloak, true)
  await collect(adapter.stream({ ...base, messages: [sys, agentsMd, { id: 'u1', role: 'user', content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }] }))
  const prompt1 = readJsonl(log)[0]
  assert.match(prompt1.system, /Tokens prefixed with @/)
  assert.match(prompt1.system, /WORKSPACE_RULE/)
  assert.doesNotMatch(prompt1.system, /\u200b/)
  const mcpTools1 = await listMcpTools(readJsonl(mcpLog).at(-1))
  const todo1 = mcpTools1.find(t => t.name === 'todo_write')
  assert.equal(todo1.description, 'Update the session todo list.')
  assert.equal(todo1.inputSchema.properties.title.description, 'Short title for the item')

  // 2. Switching to bridge mode applies the stored promptCloak: true preference.
  const bridgeStatus = runtime.configure({ engineMode: 'bridge' })
  assert.equal(bridgeStatus.engineMode, 'bridge')
  assert.equal(bridgeStatus.promptCloak, true)
  await collect(adapter.stream({ ...base, messages: [sys, { id: 'u2', role: 'user', content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } }] }))
  const prompt2 = readJsonl(log)[1]
  assert.notEqual(prompt2.session, prompt1.session)
  assert.doesNotMatch(prompt2.system, /DeepSeek Harness/)
  assert.doesNotMatch(prompt2.system, /Tokens prefixed with @/)
  assert.match(prompt2.system, /pri\u200bmary/)
  const mcpTools2 = await listMcpTools(readJsonl(mcpLog).at(-1))
  const todo2 = mcpTools2.find(t => t.name === 'todo_write')
  assert.match(todo2.description, /Upd\u200bate/)
  assert.match(todo2.inputSchema.properties.title.description, /Sho\u200brt/)

  // 3. Disabling promptCloak in bridge mode invalidates the session and sends literal text.
  const disabledStatus = runtime.configure({ promptCloak: false })
  assert.equal(disabledStatus.promptCloak, false)
  await collect(adapter.stream({ ...base, messages: [sys, { id: 'u3', role: 'user', content: [{ type: 'text', text: 'third' }], source: { kind: 'user' } }] }))
  const prompt3 = readJsonl(log)[2]
  assert.notEqual(prompt3.session, prompt2.session)
  assert.match(prompt3.system, /You are an AI agent powered by DeepSeek Harness\./)
  assert.doesNotMatch(prompt3.system, /\u200b/)
  const mcpTools3 = await listMcpTools(readJsonl(mcpLog).at(-1))
  const todo3 = mcpTools3.find(t => t.name === 'todo_write')
  assert.equal(todo3.description, 'Update the session todo list.')
  assert.equal(todo3.inputSchema.properties.title.description, 'Short title for the item')

  // 4. Storing promptCloak: true while switching to native and back to bridge re-applies cloaking.
  const nativeStatus = runtime.configure({ promptCloak: true, engineMode: 'native' })
  assert.equal(nativeStatus.engineMode, 'native')
  assert.equal(nativeStatus.promptCloak, true)
  const bridgeAgain = runtime.configure({ engineMode: 'bridge' })
  assert.equal(bridgeAgain.engineMode, 'bridge')
  assert.equal(bridgeAgain.promptCloak, true)
  await collect(adapter.stream({ ...base, messages: [sys, { id: 'u4', role: 'user', content: [{ type: 'text', text: 'fourth' }], source: { kind: 'user' } }] }))
  const prompt4 = readJsonl(log)[3]
  assert.notEqual(prompt4.session, prompt3.session)
  assert.doesNotMatch(prompt4.system, /DeepSeek Harness/)
  assert.match(prompt4.system, /pri\u200bmary/)
  const mcpTools4 = await listMcpTools(readJsonl(mcpLog).at(-1))
  const todo4 = mcpTools4.find(t => t.name === 'todo_write')
  assert.match(todo4.description, /Upd\u200bate/)
})
