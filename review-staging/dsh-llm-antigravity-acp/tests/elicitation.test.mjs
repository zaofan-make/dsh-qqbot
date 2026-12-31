import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AntigravityAdapter } from '../lib/adapter.js'
import {
  ASK_USER_QUESTION_TOOL,
  buildAskUserQuestionArgs,
  elicitationResultFromToolOutcome,
  isTimedAskUserQuestionSchema,
  normalizeAskUserQuestionArgs,
  normalizeRecommendedOptionLabel,
  parseElicitationForm,
} from '../lib/elicitation.js'
import { NATIVE_MIRROR_TOOL_NAME } from '../lib/native-mirror.js'
import { AntigravityRuntime } from '../lib/runtime.js'
import { answerPermission, nativeReplayRisk } from '../lib/tool-bridge.js'

const FAKE_AGY = fileURLToPath(new URL('./fake-agy.mjs', import.meta.url))
const tempDirs = []

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function legacyAskUserTool() {
  return {
    name: ASK_USER_QUESTION_TOOL,
    description: 'Ask the user structured questions.',
    parameters: {
      type: 'object',
      properties: {
        questions: { type: 'array' },
      },
      required: ['questions'],
    },
  }
}

function timedAskUserTool() {
  return {
    name: ASK_USER_QUESTION_TOOL,
    description: 'Ask the user structured questions with optional foreground timeout.',
    parameters: {
      type: 'object',
      properties: {
        questions: { type: 'array' },
        timeout: { type: 'integer' },
      },
      required: ['questions'],
    },
  }
}

function nativeMirrorTool() {
  return {
    name: NATIVE_MIRROR_TOOL_NAME,
    description: 'Internal harness mirror for Antigravity native built-in tool steps.',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string' },
      },
      required: ['tool'],
    },
  }
}

function makeRuntime(opts = {}) {
  const home = makeTempDir('agy-elicit-home-')
  const logFile = join(home, 'prompts.jsonl')
  const initFile = join(home, 'inits.jsonl')
  const elicitFile = join(home, 'elicitations.jsonl')
  const lifecycleFile = join(home, 'lifecycle.jsonl')
  const warnLogs = []

  const spawnAcp = (argv, cwd, env) => {
    const child = spawn(process.execPath, [FAKE_AGY, ...argv.slice(1)], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...env,
        FAKE_AGY_LOG: logFile,
        FAKE_AGY_INIT: initFile,
        FAKE_AGY_ELICITATION_LOG: elicitFile,
        FAKE_AGY_LIFECYCLE: lifecycleFile,
        ...(opts.plan ? { FAKE_AGY_PLAN: JSON.stringify(opts.plan) } : {}),
      },
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      exited: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))),
      terminate: () => child.kill('SIGTERM'),
      stderrTail: () => stderr,
    }
  }

  const runCommand = async (argv) => {
    if (argv.includes('--version')) return { code: 0, stdout: '1.6.3\n', stderr: '' }
    return { code: 0, stdout: '', stderr: '' }
  }

  const runtime = new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: FAKE_AGY,
      home,
      contextWindow: 0,
      accounts: [{
        id: 'default',
        displayName: 'Test',
        home: '',
        enabled: true,
        env: {},
        contextWindow: 0,
        system: true,
        visibleModels: [],
        priority: 1,
        weight: 1,
      }],
      configVersion: 2,
      visibleModels: [],
      defaultEffort: 'medium',
      autoPatch: false,
      patchScript: '',
      maxLiveSessions: 8,
      idleSessionTtlMs: 300_000,
      subagentSessionTtlMs: 30_000,
      idleProcessTtlMs: 60_000,
      parkSettleMs: 10,
      coldSwitchSettleMs: 0,
      keepAliveMs: 15_000,
      relayAfterMs: 60_000,
      longDecodeContinuations: 2,
      warmup: false,
      quotaTtlMs: 60_000,
      degradeAction: 'observe',
      fastDecodeWallTps: {},
      engineMode: opts.engineMode ?? 'native',
      mirrorNativeSteps: opts.mirrorNativeSteps ?? true,
      promptCloak: false,
      quotaSource: 'cli',
      quotaSwitchThreshold: 5,
    },
    spawnAcp,
    runCommand,
    readImage: async () => undefined,
    canReadImages: () => false,
    log: {
      info: () => undefined,
      warn: msg => warnLogs.push(msg),
    },
    onModelsChanged: () => undefined,
    ...(opts.isSubagentSession ? { isSubagentSession: opts.isSubagentSession } : {}),
  })
  const adapter = new AntigravityAdapter(runtime, 'Antigravity', () => false)
  const readJsonl = (file) => existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []
  return {
    runtime,
    adapter,
    warnLogs,
    inits: () => readJsonl(initFile),
    prompts: () => readJsonl(logFile),
    elicitations: () => readJsonl(elicitFile),
    lifecycle: () => readJsonl(lifecycleFile),
  }
}

async function collect(stream) {
  const chunks = []
  let text = ''
  let reasoning = ''
  const toolCalls = []
  let finish
  for await (const chunk of stream) {
    chunks.push(chunk)
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'reasoning-delta') reasoning += chunk.text
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') toolCalls.push(chunk.block)
    if (chunk.type === 'finish') finish = chunk.reason
  }
  return { chunks, text, reasoning, toolCalls, finish }
}

const userMsg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] })
const assistantToolMsg = (id, calls) => ({
  id,
  role: 'assistant',
  source: { kind: 'model', provider: 'antigravity', model: 'gemini-3.8-flash' },
  content: calls.map(c => ({ type: 'tool-call', id: c.id, name: c.name, arguments: c.arguments })),
})
const toolMsg = (id, callId, text, isError = false) => ({
  id,
  role: 'tool',
  toolCallId: callId,
  source: { kind: 'tool', callId },
  ...(isError ? { isError: true } : {}),
  content: [{ type: 'text', text }],
})

test('normalizeRecommendedOptionLabel converts Antigravity leading prefixes to DSH trailing badge format', () => {
  assert.equal(
    normalizeRecommendedOptionLabel('(Recommended) 双向 @ 会话引用 + 跨端主动发消息调用'),
    '双向 @ 会话引用 + 跨端主动发消息调用 (Recommended)',
  )
  assert.equal(normalizeRecommendedOptionLabel('（推荐）自动切换账号'), '自动切换账号 (Recommended)')
  assert.equal(normalizeRecommendedOptionLabel('[Recommended]: Keep default'), 'Keep default (Recommended)')
  assert.equal(normalizeRecommendedOptionLabel('Already suffixed (Recommended)'), 'Already suffixed (Recommended)')
  assert.equal(normalizeRecommendedOptionLabel('已经是后缀（推荐）'), '已经是后缀（推荐）')
  assert.equal(normalizeRecommendedOptionLabel('Plain option'), 'Plain option')
  assert.equal(normalizeRecommendedOptionLabel('(Recommended)'), '(Recommended)')
})

test('normalizeAskUserQuestionArgs normalizes leading (Recommended) labels without mutating input', () => {
  const input = {
    questions: [
      {
        id: 'q1',
        question: 'Choose strategy',
        options: [
          { label: '(Recommended) Full sync', description: 'Both ways' },
          { label: 'Read-only' },
        ],
      },
    ],
  }
  const normalized = normalizeAskUserQuestionArgs(input)
  assert.notEqual(normalized, input)
  assert.equal(input.questions[0].options[0].label, '(Recommended) Full sync')
  assert.equal(normalized.questions[0].options[0].label, 'Full sync (Recommended)')
  assert.equal(normalized.questions[0].options[1].label, 'Read-only')
})

test('parseElicitationForm + elicitationResultFromToolOutcome handles agy 1-based q1/q2 single-select, multi-select, free-form, custom write-in, and skips', () => {
  const request = {
    sessionId: 's1',
    toolCallId: 'call_1',
    mode: 'form',
    message: 'The agent has 3 questions.',
    requestedSchema: {
      type: 'object',
      properties: {
        q2: {
          type: 'array',
          title: '选择需要开启的模块',
          items: {
            anyOf: [
              { const: 'opt_a', title: '(Recommended) 跨端引用' },
              { const: 'opt_b', title: '主动发消息' },
            ],
          },
        },
        q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 选择需要开启的模块' },
        q1: {
          type: 'string',
          title: '「互相引用互相调用」需要包含哪一层能力？',
          oneOf: [
            { const: 'layer_full', title: '(Recommended) 双向 @ 会话引用 + 跨端主动发消息调用' },
            { const: 'layer_ref', title: '仅双向 @ 会话引用' },
          ],
        },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 「互相引用互相调用」需要包含哪一层能力？' },
        q3_other: { type: 'string', title: '还有其他补充约束吗？' },
      },
    },
  }

  const plan = parseElicitationForm(request)
  assert.ok(plan !== undefined)
  assert.deepEqual(plan.questions.map(q => q.id), ['q1', 'q2', 'q3'])
  assert.equal(plan.questions[0].multi_select, false)
  assert.equal(plan.questions[0].options[0].label, '双向 @ 会话引用 + 跨端主动发消息调用 (Recommended)')
  assert.equal(plan.questions[1].multi_select, true)
  assert.equal(plan.questions[1].options[0].label, '跨端引用 (Recommended)')
  assert.equal(plan.questions[2].options, undefined)
  assert.equal(plan.questions[2].question, '还有其他补充约束吗？')

  const legacyArgs = buildAskUserQuestionArgs(plan, { timed: false })
  assert.equal('timeout' in legacyArgs, false)
  const timedArgs = buildAskUserQuestionArgs(plan, { timed: true })
  assert.equal(timedArgs.timeout, -1)
  assert.equal(isTimedAskUserQuestionSchema(legacyAskUserTool()), false)
  assert.equal(isTimedAskUserQuestionSchema(timedAskUserTool()), true)

  const result = elicitationResultFromToolOutcome(plan, {
    content: [{
      type: 'text',
      text: JSON.stringify({
        answers: [
          { id: 'q1', selected: ['双向 @ 会话引用 + 跨端主动发消息调用'] },
          { id: 'q2', selected: ['跨端引用', '主动发消息'], custom: '顺便支持离线队列' },
          { id: 'q3', selected: [], custom: '保持向后兼容' },
        ],
      }),
    }],
  })
  assert.deepEqual(result, {
    action: 'accept',
    content: {
      q1: 'layer_full',
      q2: ['opt_a', 'opt_b'],
      q2_other: '顺便支持离线队列',
      q3_other: '保持向后兼容',
    },
  })

  const partialSkip = elicitationResultFromToolOutcome(plan, {
    content: [{
      type: 'text',
      text: JSON.stringify({
        answers: [
          { id: 'q1', selected: [], custom: '仅用自定义方案' },
          { id: 'q2', selected: [] },
          { id: 'q3', selected: [] },
        ],
      }),
    }],
  })
  assert.deepEqual(partialSkip, {
    action: 'accept',
    content: { q1_other: '仅用自定义方案' },
  })

  assert.deepEqual(
    elicitationResultFromToolOutcome(plan, {
      isError: true,
      content: [{ type: 'text', text: 'the user cancelled ask_user_question' }],
    }),
    { action: 'cancel' },
  )
  assert.deepEqual(
    elicitationResultFromToolOutcome(plan, {
      isError: true,
      content: [{ type: 'text', text: 'human interaction is unavailable while delegated (DELEGATED_CALLER)' }],
    }),
    { action: 'decline' },
  )
})

test('parseElicitationForm + elicitationResultFromToolOutcome supports generic non-qN MCP form schemas', () => {
  const plan = parseElicitationForm({
    sessionId: 's1',
    mode: 'form',
    requestedSchema: {
      type: 'object',
      properties: {
        env: { type: 'string', title: 'Target environment', enum: ['staging', 'prod'] },
        confirm: { type: 'boolean', title: 'Proceed with rollout?' },
        replicas: { type: 'integer', title: 'Replica count' },
      },
    },
  })
  assert.ok(plan !== undefined)
  assert.deepEqual(plan.questions.map(q => q.id), ['env', 'confirm', 'replicas'])

  const result = elicitationResultFromToolOutcome(plan, {
    content: [{
      type: 'text',
      text: JSON.stringify({
        answers: [
          { id: 'env', selected: ['prod'] },
          { id: 'confirm', selected: ['Yes'] },
          { id: 'replicas', selected: [], custom: '3' },
        ],
      }),
    }],
  })
  assert.deepEqual(result, {
    action: 'accept',
    content: { env: 'prod', confirm: true, replicas: 3 },
  })
})

test('ask_question is permitted in read-only and workspace-write sandbox modes and has no nativeReplayRisk', () => {
  const options = [
    { optionId: 'allow-once', kind: 'allow_once' },
    { optionId: 'reject-once', kind: 'reject_once' },
  ]
  for (const sandboxMode of ['read-only', 'workspace-write', 'danger-full-access']) {
    const reported = new Map([['tc_ask', { name: 'ask_question', kind: 'other', title: 'Run ask_question' }]])
    const outcome = answerPermission(
      {
        sessionId: 's1',
        tenantKey: 't1',
        turnLive: true,
        engineMode: 'native',
        sandboxMode,
        sessionCwd: '/tmp',
        writableRoots: ['/tmp'],
        reportedToolCalls: reported,
        advertisedToolNames: new Set(),
      },
      {
        sessionId: 's1',
        toolCall: { toolCallId: 'tc_ask', name: 'ask_question', kind: 'other', title: 'Run ask_question', rawInput: {} },
        options,
      },
      { hasHandshake: () => true, warn: () => undefined },
    )
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'allow-once' }, `failed for ${sandboxMode}`)
  }
  assert.equal(nativeReplayRisk({ name: 'ask_question', kind: 'other' }), false)
})

test('runtime advertises elicitation.form, skips agy_native mirroring for ask_question, and bridges through native DSH ask_user_question end-to-end', async () => {
  const { adapter, runtime, inits, elicitations, lifecycle } = makeRuntime({
    engineMode: 'native',
    mirrorNativeSteps: true,
    plan: [
      {
        thought: 'Need user confirmation on two options.',
        preText: '动手前确认两个细节：',
        elicitation: {
          mode: 'form',
          message: 'The agent has 2 questions.',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: '「互相引用互相调用」需要包含哪一层能力？',
                oneOf: [
                  { const: 'opt_full', title: '(Recommended) 双向 @ 会话引用 + 跨端主动发消息调用' },
                  { const: 'opt_ref', title: '仅双向 @ 会话引用' },
                ],
              },
              q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 「互相引用互相调用」需要包含哪一层能力？' },
              q2: {
                type: 'string',
                title: '在 @ 候选列表中如何区分对端会话？',
                oneOf: [
                  { const: 'tag_yes', title: '(Recommended) 加 [Windows] / [Mac] 标识' },
                  { const: 'tag_no', title: '保持原样' },
                ],
              },
              q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 在 @ 候选列表中如何区分对端会话？' },
            },
          },
        },
        afterTool: {
          thought: 'Got structured answers, proceeding.',
          text: '已收到你的选择，开始按推荐方案实现。',
        },
      },
    ],
  })

  try {
    const tools = [timedAskUserTool(), nativeMirrorTool()]
    const m1 = userMsg('u1', '帮我设计跨端会话引用')
    const step1 = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-elicit-1',
      tools,
      messages: [m1],
    }))

    assert.deepEqual(inits()[0]?.clientCapabilities, { elicitation: { form: {} } })
    assert.doesNotMatch(step1.reasoning, /Run ask_question/)
    assert.equal(step1.text, '动手前确认两个细节：')
    assert.equal(step1.finish?.kind, 'tool-calls')
    // Must emit ONLY `ask_user_question`, never a duplicate `agy_native` mirror card!
    assert.deepEqual(step1.toolCalls.map(c => c.name), ['ask_user_question'])

    const parsedArgs = JSON.parse(step1.toolCalls[0].arguments)
    assert.equal(parsedArgs.timeout, -1)
    assert.equal(parsedArgs.questions.length, 2)
    assert.equal(parsedArgs.questions[0].options[0].label, '双向 @ 会话引用 + 跨端主动发消息调用 (Recommended)')
    assert.equal(parsedArgs.questions[1].options[0].label, '加 [Windows] / [Mac] 标识 (Recommended)')

    const longNote = '详'.repeat(4000)
    const step2 = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-elicit-1',
      tools,
      messages: [
        m1,
        assistantToolMsg('a1', step1.toolCalls),
        toolMsg('t1', step1.toolCalls[0].id, JSON.stringify({
          answers: [
            { id: 'q1', selected: ['双向 @ 会话引用 + 跨端主动发消息调用'] },
            { id: 'q2', selected: [], custom: longNote },
          ],
        })),
      ],
    }))

    assert.equal(step2.finish?.kind, 'stop')
    assert.equal(step2.text, '已收到你的选择，开始按推荐方案实现。')
    assert.equal(lifecycle().filter(e => e.op === 'new').length, 1)
    assert.deepEqual(elicitations()[0]?.result, {
      action: 'accept',
      content: {
        q1: 'opt_full',
        q2_other: longNote,
      },
    })
  } finally {
    await runtime.dispose()
  }
})

test('runtime maps user cancel (ASK_CANCELLED) to elicitation cancel and flushes deferred steering extras in-place', async () => {
  const { adapter, runtime, elicitations, prompts } = makeRuntime({
    engineMode: 'native',
    plan: [
      {
        elicitation: {
          mode: 'form',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: { type: 'string', title: 'Pick one', oneOf: [{ const: 'a', title: 'A' }] },
              q1_other: { type: 'string', title: 'Other' },
            },
          },
        },
        afterTool: {
          text: 'Understood cancellation.',
        },
      },
      {
        text: ' Also processed the subagent update.',
      },
    ],
  })

  try {
    const tools = [legacyAskUserTool()]
    const m1 = userMsg('u1', 'Start task')
    const step1 = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-elicit-cancel',
      tools,
      messages: [m1],
    }))
    assert.equal(step1.finish?.kind, 'tool-calls')

    const step2 = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-elicit-cancel',
      tools,
      messages: [
        m1,
        assistantToolMsg('a1', step1.toolCalls),
        toolMsg('t1', step1.toolCalls[0].id, 'the user cancelled ask_user_question', true),
        userMsg('u-subagent', 'Background subagent worker-1 finished with report XYZ.'),
      ],
    }))

    assert.equal(step2.finish?.kind, 'stop')
    assert.deepEqual(elicitations()[0]?.result, { action: 'cancel' })
    assert.match(step2.text, /Understood cancellation/)
    assert.match(step2.text, /processed the subagent update/)
    assert.equal(prompts().length, 2)
    assert.match(prompts()[1].text, /worker-1 finished with report XYZ/)
  } finally {
    await runtime.dispose()
  }
})

test('runtime declines elicitation in subagent sessions and refuses -32601 when ask_user_question is unavailable', async () => {
  const { adapter, runtime, elicitations } = makeRuntime({
    engineMode: 'native',
    isSubagentSession: sid => sid === 'dsh-subagent-1',
    plan: [
      {
        elicitation: {
          mode: 'form',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: { type: 'string', title: 'Confirm?', oneOf: [{ const: 'y', title: 'Yes' }] },
            },
          },
        },
        afterTool: { text: 'Subagent continued without blocking.' },
      },
      {
        elicitation: {
          mode: 'form',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: { type: 'string', title: 'Confirm?', oneOf: [{ const: 'y', title: 'Yes' }] },
            },
          },
        },
        afterTool: { text: 'Fell back to chat.' },
      },
    ],
  })

  try {
    const subRes = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-subagent-1',
      tools: [legacyAskUserTool()],
      messages: [userMsg('u1', 'Run subagent work')],
    }))
    assert.equal(subRes.finish?.kind, 'stop')
    assert.equal(subRes.toolCalls.length, 0)
    assert.deepEqual(elicitations()[0]?.result, { action: 'decline' })

    const noToolRes = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-no-ask-tool',
      tools: [],
      messages: [userMsg('u2', 'Run without ask tool')],
    }))
    assert.equal(noToolRes.finish?.kind, 'stop')
    assert.equal(noToolRes.toolCalls.length, 0)
    assert.equal(elicitations()[1]?.error?.code, -32601)
  } finally {
    await runtime.dispose()
  }
})

test('direct mcp_dsh_ask_user_question call also normalizes leading (Recommended) prefixes', async () => {
  const { adapter, runtime } = makeRuntime({
    engineMode: 'native',
    plan: [
      {
        tool: {
          name: 'ask_user_question',
          args: {
            questions: [
              {
                id: 'q1',
                question: 'Choose option',
                options: [
                  { label: '(Recommended) Alpha' },
                  { label: 'Beta' },
                ],
              },
            ],
          },
        },
        afterTool: { text: 'Done.' },
      },
    ],
  })

  try {
    const tools = [legacyAskUserTool()]
    const m1 = userMsg('u1', 'Ask via MCP')
    const step1 = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-mcp-ask',
      tools,
      messages: [m1],
    }))
    assert.equal(step1.finish?.kind, 'tool-calls')
    assert.equal(step1.toolCalls[0].name, 'ask_user_question')
    const args = JSON.parse(step1.toolCalls[0].arguments)
    assert.equal(args.questions[0].options[0].label, 'Alpha (Recommended)')

    const step2 = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-mcp-ask',
      tools,
      messages: [
        m1,
        assistantToolMsg('a1', step1.toolCalls),
        toolMsg('t1', step1.toolCalls[0].id, JSON.stringify({ answers: [{ id: 'q1', selected: ['Alpha'] }] })),
      ],
    }))
    assert.equal(step2.finish?.kind, 'stop')
    assert.match(step2.text, /RESULT\(ask_user_question\)=.*Alpha.*Done\./)
  } finally {
    await runtime.dispose()
  }
})

test('runtime handles multi-round elicitation inside one ACP turn without session rebuild', async () => {
  const { adapter, runtime, elicitations, lifecycle } = makeRuntime({
    engineMode: 'native',
    plan: [
      {
        elicitation: {
          mode: 'form',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: { type: 'string', title: 'Step 1 choice?', oneOf: [{ const: 's1_a', title: '(Recommended) First' }] },
              q1_other: { type: 'string', title: 'Other' },
            },
          },
        },
        afterTool: {
          elicitation: {
            mode: 'form',
            requestedSchema: {
              type: 'object',
              properties: {
                q1_other: { type: 'string', title: 'Any final notes?' },
              },
            },
          },
          afterTool: {
            text: 'All two rounds completed.',
          },
        },
      },
    ],
  })

  try {
    const tools = [legacyAskUserTool()]
    const m1 = userMsg('u1', 'Two-step wizard')
    const step1 = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-multi-round',
      tools,
      messages: [m1],
    }))
    assert.equal(step1.finish?.kind, 'tool-calls')
    assert.equal(step1.toolCalls[0].name, 'ask_user_question')

    const a1 = assistantToolMsg('a1', step1.toolCalls)
    const t1 = toolMsg('t1', step1.toolCalls[0].id, JSON.stringify({
      answers: [{ id: 'q1', selected: ['First'] }],
    }))
    const step2 = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-multi-round',
      tools,
      messages: [m1, a1, t1],
    }))
    assert.equal(step2.finish?.kind, 'tool-calls')
    assert.equal(step2.toolCalls[0].name, 'ask_user_question')
    const step2Args = JSON.parse(step2.toolCalls[0].arguments)
    assert.equal(step2Args.questions[0].question, 'Any final notes?')
    assert.equal(step2Args.questions[0].options, undefined)

    const a2 = assistantToolMsg('a2', step2.toolCalls)
    const t2 = toolMsg('t2', step2.toolCalls[0].id, JSON.stringify({
      answers: [{ id: 'q1', selected: [], custom: 'Ship it' }],
    }))
    const step3 = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-3.8-flash',
      sessionId: 'dsh-multi-round',
      tools,
      messages: [m1, a1, t1, a2, t2],
    }))
    assert.equal(step3.finish?.kind, 'stop')
    assert.equal(step3.text, 'All two rounds completed.')
    assert.equal(lifecycle().filter(e => e.op === 'new').length, 1)
    assert.deepEqual(elicitations().map(e => e.result), [
      { action: 'accept', content: { q1: 's1_a' } },
      { action: 'accept', content: { q1_other: 'Ship it' } },
    ])
  } finally {
    await runtime.dispose()
  }
})
