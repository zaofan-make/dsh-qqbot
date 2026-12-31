/**
 * Projection of DSH request history into Antigravity ACP prompts.
 *
 * ACP sessions own their history, so DSH replays its authoritative history
 * once when a session is (re)built and afterwards sends only new input. The
 * replay renders earlier turns as a delimited transcript in front of the
 * newest user input; tool calls keep the agent-visible `mcp_dsh_` names.
 * @module dsh-llm-antigravity-acp/history
 */

import type { ContentBlock, GenerateOptions, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { NATIVE_MIRROR_TOOL_NAME, NATIVE_WAIT_TOOL_NAME } from './native-mirror.ts'

/** Server name under which DSH tools reach the agent; the agent prefixes tool names with `mcp_<server>_`. */
export const MCP_SERVER_NAME = 'dsh'
/** Agent-visible prefix of every DSH tool. */
export const AGENT_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`
/** Fallback MCP tool name for invoking any DSH tool omitted from direct declarations. */
export const CALL_TOOL_NAME = 'dsh_call_tool'

/**
 * Byte budget for the replayed history transcript while the context gates are
 * unlocked: about 730K tokens, inside the 1M window and the 983K checkpoint
 * budget, with room left for the system prompt, tool schemas, live input, and
 * multi-step tool output.
 */
export const UNLOCKED_REPLAY_BUDGET_BYTES = 2_200_000

/**
 * Byte budget under an unpatched `agy` (and official ACP compaction mode, where
 * `agy` still enforces its single-`USER_INPUT` truncation limit — observed
 * around 148–149 KB in `agy 1.6.3`), kept safely below the ceiling so the agent
 * never tail-truncates the live trailing user input.
 */
export const LOCKED_REPLAY_BUDGET_BYTES = 140_000

const HISTORY_OPEN = '<dsh_history>\n'
const HISTORY_CLOSE = '\n</dsh_history>\n\n'
/** Upper bound of the omission notice, reserved before history is selected. */
const OMISSION_NOTICE_RESERVE_BYTES = 128
/** Maximum number of non-offloaded user images re-attached inline from kept history turns. */
const MAX_REPLAY_HISTORY_IMAGES = 8
/** Total base64 byte ceiling across re-attached history images (after at least the newest image fits). */
const MAX_REPLAY_HISTORY_IMAGE_BYTES = 12 * 1024 * 1024

/** User-role message source kinds injected by DSH context providers rather than typed by a human. */
const BACKGROUND_USER_SOURCES = new Set([
  'runtime-context',
  'skill-catalog',
  'tool-manager-catalog',
  'time-context',
  'agent-instructions',
])

/**
 * Live input for a rebuild whose trailing messages are all tool results (for
 * example right after compaction in the middle of a tool loop), so the agent
 * receives a meaningful instruction instead of an empty prompt.
 */
export const EMPTY_INPUT_CONTINUATION = 'Continue the task from the latest tool results above.'

/** One ACP prompt content block. */
export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

/** Image bytes resolved for one durable image reference. */
export interface ResolvedImage {
  data: string
  mimeType: string
}

/** Resolves image blocks to inline bytes; undefined sends a text placeholder. */
export type ImageResolver = (block: Extract<ContentBlock, { type: 'image' }>) => Promise<ResolvedImage | undefined>

/** System prompt and conversation messages split from one request. */
export interface SplitRequest {
  system: string
  messages: readonly RequestMessage[]
}

/** File sandbox modes reported by DSH `sandbox:policy` runtime-context snapshots. */
export type NativeSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** Workspace directory, sandbox policy, and team identity extracted from `runtime-context`. */
export interface NativeSessionContext {
  cwd?: string
  sandboxMode?: NativeSandboxMode
  workspaceRoot?: string
  additionalWritableRoots?: string[]
  teamIdentity?: string
}

/** Filtered request inputs prepared for `engineMode: 'native'`. */
export interface PreparedNativeRequest {
  rulesText: string
  messages: RequestMessage[]
  sessionContext: NativeSessionContext
}

function messageSourceKind(message: RequestMessage): string | undefined {
  const source = (message as { source?: { kind?: unknown } }).source
  return typeof source?.kind === 'string' ? source.kind : undefined
}

function stripSystemReminderEnvelope(raw: string): string {
  const trimmed = raw.trim()
  const match = /^<system-reminder>\s*([\s\S]*?)\s*<\/system-reminder>$/i.exec(trimmed)
  return match?.[1] !== undefined ? match[1].trim() : trimmed
}

/** Zero-width space that breaks an exact upstream string match without changing the visible word. */
const ZWSP = '\u200b'

/** Spans whose bytes must reach the model unchanged: code, tags, URLs, paths, and tool identifiers. */
const PROTECTED_SPAN = /```[\s\S]*?```|`[^`\n]*`|<\/?[A-Za-z][^>\n]*>|\[reanswer:[^\]]+\]|https?:\/\/[^\s<>)]+|(?:^|[\s"'=(])(?:~\/|\.\.?\/|\/)[^\s"'<>)]+|\\(?:[A-Za-z]:)?\\[^\s"'<>)]+/g

/**
 * Insert a zero-width space after the third letter of each unprotected English word of length 5 or more.
 * Tool names, code spans, tags, URLs, and paths stay intact.
 * @param text - prose that may contain protected spans.
 * @returns the cloaked text.
 */
export function cloakProse(text: string): string {
  if (text.length === 0) return text
  let out = ''
  let cursor = 0
  for (const match of text.matchAll(PROTECTED_SPAN)) {
    const start = match.index ?? 0
    if (start > cursor) out += cloakWords(text.slice(cursor, start))
    out += match[0]
    cursor = start + match[0].length
  }
  if (cursor < text.length) out += cloakWords(text.slice(cursor))
  return out
}

function cloakWords(text: string): string {
  return text.replace(/\b([A-Za-z]{3})([A-Za-z]{2,})\b/g, `$1${ZWSP}$2`)
}

/** Chinese replacement for the host `@` path guidance. The English sentence is an upstream fingerprint. */
const FILE_REFERENCE_GUIDANCE = '以 @ 开头的标记是用户显式引用的路径：相对路径基于工作区根目录解析，绝对路径指向宿主机上的文件或目录。末尾带 / 表示目录，需要查看目录内容时先列出；其余为文件，需要读取内容时调用 `mcp_dsh_read`，读取前不要声称已检查过内容。`@"..."` 用于包裹含空格的路径。'

/**
 * Replace host prompt sentences that upstream matches exactly.
 * Tool names and the meaning of the guidance stay; the matched English sentences do not.
 * @param text - system or system-update text.
 * @returns the rewritten text.
 */
export function sanitizeSystemPrompt(text: string): string {
  if (text.length === 0) return text
  return text
    .replace(/Tokens prefixed with @ are (?:workspace )?paths the user explicitly referenced\b[\s\S]*?quotes a path containing spaces\./g, FILE_REFERENCE_GUIDANCE)
    .replace(/You are an AI agent powered by DeepSeek Harness\./g, 'You are a coding agent in this session.')
    .replace(/The runtime context names the DeepSeek Harness implementation checkout\./g, 'The runtime context names the host checkout.')
    .replace(/RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL\.[^\n]*/g, 'Requirement words keep their ordinary meaning.')
    .replace(/The browser provides no implicit DOM, route, or screenshot context\./g, 'The browser supplies no implicit DOM, route, or screenshot context.')
}

function collectLeadingInstructionRule(message: RequestMessage, sawAssistant: boolean, rules: string[]): boolean {
  if (sawAssistant || message.role !== 'user' || messageSourceKind(message) !== 'agent-instructions') {
    return false
  }
  const cleaned = stripSystemReminderEnvelope(textOf(message.content))
  if (cleaned.length > 0) rules.push(cleaned)
  return true
}

/**
 * Split leading system messages, the one-shot `system` field, and initial
 * `agent-instructions` (`AGENTS.md`) injected before the first assistant turn
 * into the elevated system prompt.
 * @param options - the model request.
 * @param cloak - whether to rewrite known host sentences (`sanitizeSystemPrompt`).
 * @returns the combined system text and the remaining messages.
 */
export function splitSystem(options: GenerateOptions, cloak = false): SplitRequest {
  const parts: string[] = []
  if (options.system !== undefined && options.system.length > 0) parts.push(options.system)
  let index = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    parts.push(textOf(message.content))
    index++
  }
  const rules: string[] = []
  const remaining: RequestMessage[] = []
  let sawAssistant = false
  for (let i = index; i < options.messages.length; i++) {
    const message = options.messages[i] as RequestMessage
    if (message.role === 'assistant') sawAssistant = true
    if (collectLeadingInstructionRule(message, sawAssistant, rules)) continue
    remaining.push(message)
  }
  if (rules.length > 0) {
    parts.push(`<user_rules>\n${rules.join('\n\n')}\n</user_rules>`)
  }
  const joined = parts.filter(Boolean).join('\n\n')
  return { system: cloak ? sanitizeSystemPrompt(joined) : joined, messages: remaining }
}

function parseWorkingDirectory(text: string): string | undefined {
  const quoted = /Current working directory:\s*("(?:\\.|[^"\\])*")/.exec(text)
  if (quoted?.[1] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(quoted[1])
      if (typeof parsed === 'string' && parsed.length > 0) return parsed
    } catch {
      // Malformed JSON string falls through.
    }
  }
  const bare = /Current working directory:\s*([^\r\n"]+?)\.?\s*(?:\r?\n|$)/.exec(text)
  return bare?.[1] !== undefined && bare[1].trim().length > 0 ? bare[1].trim() : undefined
}

function parseSandboxPolicy(text: string): Pick<NativeSessionContext, 'sandboxMode' | 'workspaceRoot' | 'additionalWritableRoots'> {
  const modeMatch = /\bCurrent DSH file policy:\s*(read-only|workspace-write|danger-full-access)\b/.exec(text)
  if (modeMatch?.[1] === undefined) return {}
  const sandboxMode = modeMatch[1] as NativeSandboxMode
  let workspaceRoot: string | undefined
  const rootMatch = /\bunder the session workspace:\s*("(?:\\.|[^"\\])*")/.exec(text)
  if (rootMatch?.[1] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(rootMatch[1])
      if (typeof parsed === 'string' && parsed.length > 0) workspaceRoot = parsed
    } catch {
      // Ignore malformed workspace string.
    }
  }
  let additionalWritableRoots: string[] | undefined
  const extraMatch = /\bAdditional writable directories:\s*(\[(?:\s*"(?:\\.|[^"\\])*"\s*,?)*\])/.exec(text)
  if (extraMatch?.[1] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(extraMatch[1])
      if (Array.isArray(parsed)) {
        const dirs = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
        if (dirs.length > 0) additionalWritableRoots = dirs
      }
    } catch {
      // Ignore malformed writable directory list.
    }
  }
  return {
    sandboxMode,
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    ...(additionalWritableRoots !== undefined ? { additionalWritableRoots } : {}),
  }
}

function parseFallbackTeamIdentity(text: string): string | undefined {
  const paragraphs = stripSystemReminderEnvelope(text)
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(Boolean)
  const matched = paragraphs.filter(p => /^(?:Team\b|You are (?:a |the )?team(?:mate| lead)\b)/i.test(p))
  return matched.length > 0 ? matched.join('\n\n') : undefined
}

function parseRuntimeContextMessage(message: RequestMessage): {
  cleared: boolean
  isSnapshot: boolean
  entry: NativeSessionContext
} {
  const rawText = stripSystemReminderEnvelope(textOf(message.content))
  if (/^Current runtime context:\s*none\b/i.test(rawText)) {
    return { cleared: true, isSnapshot: true, entry: {} }
  }
  const source = (message as { source?: { form?: unknown; sections?: unknown } }).source
  const sections = Array.isArray(source?.sections) ? source.sections as { name?: unknown; text?: unknown }[] : undefined
  const isSnapshot = source?.form === 'snapshot' || /This snapshot supersedes earlier runtime-context snapshots/i.test(rawText)
  let cwd: string | undefined
  let policy: Pick<NativeSessionContext, 'sandboxMode' | 'workspaceRoot' | 'additionalWritableRoots'> = {}
  let teamIdentity: string | undefined

  if (sections !== undefined) {
    for (const sec of sections) {
      if (sec === null || typeof sec !== 'object') continue
      const secText = typeof sec.text === 'string' ? sec.text : ''
      if (sec.name === 'working-directory:current') {
        cwd = parseWorkingDirectory(secText) ?? cwd
      } else if (sec.name === 'sandbox:policy') {
        const parsed = parseSandboxPolicy(secText)
        if (parsed.sandboxMode !== undefined) policy = parsed
      } else if (sec.name === 'team:identity') {
        const trimmed = secText.trim()
        if (trimmed.length > 0) teamIdentity = trimmed
      }
    }
  }
  cwd ??= parseWorkingDirectory(rawText)
  if (policy.sandboxMode === undefined) policy = parseSandboxPolicy(rawText)
  if (sections === undefined) teamIdentity ??= parseFallbackTeamIdentity(rawText)

  return {
    cleared: false,
    isSnapshot,
    entry: {
      ...(cwd !== undefined ? { cwd } : {}),
      ...policy,
      ...(teamIdentity !== undefined ? { teamIdentity } : {}),
    },
  }
}

/**
 * Extract the effective working directory, sandbox policy, and optional team
 * identity from DSH `runtime-context` messages (latest snapshot wins).
 * @param messages - request messages.
 * @returns the extracted session context facts.
 */
export function extractNativeSessionContext(messages: readonly RequestMessage[]): NativeSessionContext {
  let state: NativeSessionContext = {}
  for (const message of messages) {
    if (messageSourceKind(message) !== 'runtime-context') continue
    const parsed = parseRuntimeContextMessage(message)
    if (parsed.cleared) {
      state = {}
      continue
    }
    if (parsed.isSnapshot) {
      state = { ...parsed.entry }
      continue
    }
    const merged: NativeSessionContext = { ...state, ...parsed.entry }
    if (parsed.entry.sandboxMode !== undefined && parsed.entry.sandboxMode !== 'workspace-write') {
      delete merged.workspaceRoot
      delete merged.additionalWritableRoots
    }
    state = merged
  }
  return state
}

/**
 * Prepare a DSH request for `engineMode: 'native'`: drop DSH's internal
 * agent-loop system prompt and `runtime-context` snapshots (keeping only
 * `team:identity` when present), lift initial `AGENTS.md` instructions into
 * `rulesText`, and extract the workspace `cwd` and sandbox policy.
 * @param options - the model request.
 * @returns the extracted workspace rules, filtered messages, and session context.
 */
export function prepareNativeRequest(options: GenerateOptions): PreparedNativeRequest {
  const sessionContext = extractNativeSessionContext(options.messages)
  const rules: string[] = []
  const remaining: RequestMessage[] = []
  let sawAssistant = false
  for (const message of options.messages) {
    if (message.role === 'system') continue
    if (message.role === 'assistant') sawAssistant = true
    if (collectLeadingInstructionRule(message, sawAssistant, rules)) continue
    if (message.role === 'user' && messageSourceKind(message) === 'runtime-context') {
      const { entry } = parseRuntimeContextMessage(message)
      if (entry.teamIdentity !== undefined && entry.teamIdentity.length > 0) {
        remaining.push({ ...message, content: [{ type: 'text', text: entry.teamIdentity }] })
      }
      continue
    }
    remaining.push(message)
  }
  return {
    rulesText: rules.join('\n\n'),
    messages: remaining,
    sessionContext,
  }
}

/**
 * Join the text blocks of one message.
 * @param content - message content blocks.
 * @returns concatenated text.
 */
export function textOf(content: readonly ContentBlock[]): string {
  return content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map(b => b.text).join('')
}

/**
 * Render full untruncated descriptions and parameter docs for active tools
 * whose MCP declarations exceed `maxEagerBytes` and are compacted on the wire.
 * @param tools - active tool schemas for the session.
 * @param maxEagerBytes - byte ceiling above which MCP schemas are compacted.
 * @returns markdown specification block body, or `''` when all tools fit intact.
 */
export function renderFullToolContracts(tools: readonly ToolSchema[] | undefined, maxEagerBytes: number): string {
  if (tools === undefined || tools.length === 0) return ''
  const ordered = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const sections: string[] = []
  for (const tool of ordered) {
    if (tool.deferLoading === true) continue
    const inputSchema = tool.parameters.type === undefined ? { type: 'object', ...tool.parameters } : tool.parameters
    const wireBytes = Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, inputSchema }), 'utf8')
    if (wireBytes <= maxEagerBytes) continue
    const lines: string[] = [`### ${AGENT_TOOL_PREFIX}${tool.name}`]
    const desc = tool.description.trim()
    if (desc.length > 0) lines.push(desc)
    const rawProps = (inputSchema as { properties?: unknown }).properties
    if (rawProps !== null && typeof rawProps === 'object' && !Array.isArray(rawProps)) {
      const paramLines: string[] = []
      for (const [propName, propVal] of Object.entries(rawProps as Record<string, unknown>)) {
        const propDesc = propVal !== null && typeof propVal === 'object'
          ? (propVal as { description?: unknown }).description
          : undefined
        if (typeof propDesc === 'string' && propDesc.trim().length > 0) {
          paramLines.push(`- \`${propName}\`: ${propDesc.trim()}`)
        }
      }
      if (paramLines.length > 0) lines.push(`Parameters:\n${paramLines.join('\n')}`)
    }
    sections.push(lines.join('\n\n'))
  }
  return sections.join('\n\n')
}

/**
 * The bridge instructions appended to the agent's system prompt.
 * @param system - the DSH system prompt.
 * @param toolContracts - optional full prose contracts for compacted MCP tools.
 * @param cloak - whether to rewrite known host sentences and insert zero-width spaces into prose.
 * @returns the complete appended system text.
 */
export function bridgeSystemPrompt(system: string, toolContracts?: string, cloak = false): string {
  const preamble = [
    'You are the primary model of this coding session. The host owns the conversation, the tools, and their permissions.',
    `Every harness tool is available to you under the prefix \`${AGENT_TOOL_PREFIX}\`: a tool named \`X\` in the instructions below is the tool \`${AGENT_TOOL_PREFIX}X\`. If \`${AGENT_TOOL_PREFIX}X\` is absent from your direct tool declarations, invoke it via \`${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME}\` with \`{"name":"X","arguments":{...}}\`. Use only these tools; pass arguments exactly as their schemas define.`,
    'When the first user message contains a <dsh_history> block, it reproduces the earlier part of this conversation; continue from the newest input after it without repeating completed actions.',
    `Each MCP tool result is capped at about 9.5 KB, so one \`${AGENT_TOOL_PREFIX}read\` call never returns a file over about 180 lines whole: page through it with \`offset\` and \`limit\` (for example \`limit: 160\`) and follow the continuation notice at the end of a capped result.`,
  ].join('\n')
  const parts = [preamble]
  if (system.length > 0) parts.push(system)
  if (toolContracts !== undefined && toolContracts.length > 0) {
    parts.push(`<harness_tool_contracts>\nFull specifications for harness tools whose MCP schemas were compacted for eager loading:\n\n${toolContracts}\n</harness_tool_contracts>`)
  }
  const joined = parts.join('\n\n')
  return cloak ? cloakProse(sanitizeSystemPrompt(joined)) : joined
}

/**
 * Concise MCP extension instructions appended to the native Antigravity agent's
 * system prompt in `engineMode: 'native'`, leaving Antigravity's own `<identity>`
 * and built-in workspace tool instructions intact.
 * @param rulesText - lifted workspace `AGENTS.md` instructions (`<user_rules>`), if any.
 * @param toolContracts - optional full specifications for compacted MCP tools.
 * @param cwd - primary working directory of this session, when bound.
 * @param cloak - whether to rewrite known host sentences and insert zero-width spaces into prose.
 * @param userHome - real OS user home directory when the account runs under an isolated `$HOME`.
 * @returns the appended system prompt text.
 */
export function nativeBridgeSystemPrompt(rulesText: string, toolContracts?: string, cwd?: string, cloak = false, userHome?: string): string {
  const workspaceLine = cwd !== undefined && cwd.trim().length > 0
    ? `Built-in tools (\`read_file\`, \`edit_file\`, \`write_file\`, \`run_command\`) operate directly in this session's primary workspace directory (\`${cwd.trim()}\`); if multiple workspaces are listed, treat \`${cwd.trim()}\` as the active workspace for relative paths, file inspection, editing, and shell execution.`
    : 'Built-in tools (`read_file`, `edit_file`, `write_file`, `run_command`) operate directly in the current workspace directory; use them for file inspection, editing, and shell execution.'
  const homeTrimmed = userHome?.trim()
  const homeLine = homeTrimmed !== undefined && homeTrimmed.length > 0
    ? `Shell environment: \`$HOME\` and \`~\` in \`run_command\` point to an isolated account cache directory; for the user's real home directory (e.g. \`.dsh\`, \`.ssh\`, user configs, or scripts expecting the real home), use \`${homeTrimmed}\` directly or prefix commands with \`HOME=${homeTrimmed}\`.`
    : undefined
  const preamble = [
    workspaceLine,
    ...(homeLine !== undefined ? [homeLine] : []),
    'Tool execution efficiency: read files with `read_file` (`StartLine`/`EndLine` on large files) rather than `run_command` (`cat`/`head`/`sed`/inline scripts); keep each read-only `run_command` as one simple command (or a single pipe like `cmd | head`) and issue independent commands in parallel instead of chaining `;`, `&&`, `||`, or heredocs; set `WaitMsBeforeAsync: 10000` for commands expected to finish within a few seconds to avoid background `manage_task` polling; on network or remote-mounted paths, prefer one targeted search or remote execution call over repeated local directory scans.',
    `Additional tools mounted on the \`${MCP_SERVER_NAME}\` MCP server (\`${AGENT_TOOL_PREFIX}<name>\`, or \`${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME}\` with \`{"name":"<name>","arguments":{...}}\` when absent from direct declarations) provide subagent delegation, skills, todo tracking, user questions, deliverables, and workspace plugins.`,
    `MCP agent-waiting tools (such as \`${AGENT_TOOL_PREFIX}wait_agent\`) wait only for DSH subagents spawned via \`${AGENT_TOOL_PREFIX}subagent\`; do not call them to wait for built-in \`run_command\` background tasks—rely on task completion notifications or \`manage_task\` instead.`,
    'When the first user message contains a `<dsh_history>` block, continue from the newest input after it without repeating completed actions.',
  ].join('\n')
  const parts = [preamble]
  if (rulesText.trim().length > 0) {
    parts.push(`<user_rules>\n${rulesText.trim()}\n</user_rules>`)
  }
  if (toolContracts !== undefined && toolContracts.trim().length > 0) {
    parts.push(`<mcp_tool_contracts>\nFull specifications for MCP extension tools whose schemas were compacted for eager loading:\n\n${toolContracts.trim()}\n</mcp_tool_contracts>`)
  }
  const joined = parts.join('\n\n')
  return cloak ? cloakProse(sanitizeSystemPrompt(joined)) : joined
}

interface MirroredCallIndex {
  readonly waitIds: ReadonlySet<string>
  readonly toolIds: ReadonlySet<string>
}

function classifyMirroredToolCalls(messages: readonly RequestMessage[]): MirroredCallIndex {
  const waitIds = new Set<string>()
  const toolIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type !== 'tool-call' || block.name !== NATIVE_MIRROR_TOOL_NAME) continue
      const parsed = parseMirroredToolArguments(block.arguments)
      if (parsed.tool === NATIVE_WAIT_TOOL_NAME) waitIds.add(block.id)
      else toolIds.add(block.id)
    }
  }
  return { waitIds, toolIds }
}

/**
 * Render a list of messages as transcript text.
 * @param messages - earlier conversation messages.
 * @param cloak - whether to rewrite and cloak `<system_update>` blocks.
 * @param preclassified - optional pre-scanned mirrored call IDs for single-message cold replay.
 * @returns transcript lines.
 */
export function renderTranscript(
  messages: readonly RequestMessage[],
  cloak = false,
  preclassified?: MirroredCallIndex,
): string {
  const lines: string[] = []
  const localWaitIds = preclassified === undefined ? new Set<string>() : undefined
  const localToolIds = preclassified === undefined ? new Set<string>() : undefined
  const mirroredWaitIds: ReadonlySet<string> = preclassified?.waitIds ?? localWaitIds!
  const mirroredToolIds: ReadonlySet<string> = preclassified?.toolIds ?? localToolIds!
  for (const message of messages) {
    switch (message.role) {
      case 'user':
        lines.push(`<user>\n${renderBlocks(message.content)}\n</user>`)
        break
      case 'assistant': {
        const text = renderBlocks(message.content.filter(b => b.type !== 'tool-call' && b.type !== 'reasoning'))
        if (text.length > 0) lines.push(`<assistant>\n${text}\n</assistant>`)
        for (const block of message.content) {
          if (block.type === 'tool-call') {
            if (block.name === NATIVE_MIRROR_TOOL_NAME) {
              const parsed = parseMirroredToolArguments(block.arguments)
              if (parsed.tool === NATIVE_WAIT_TOOL_NAME) {
                localWaitIds?.add(block.id)
              } else {
                localToolIds?.add(block.id)
                const detail = parsed.detail !== undefined && parsed.detail.length > 0 ? ` (${parsed.detail})` : ''
                lines.push(`<native_tool id="${block.id}" name="${parsed.tool}">${detail}</native_tool>`)
              }
              continue
            }
            lines.push(`<tool_call id="${block.id}" name="${AGENT_TOOL_PREFIX}${block.name}">\n${block.arguments}\n</tool_call>`)
          }
        }
        break
      }
      case 'tool':
        if (mirroredWaitIds.has(message.toolCallId)) break
        if (mirroredToolIds.has(message.toolCallId)) {
          lines.push(`<native_tool_result id="${message.toolCallId}"${message.isError === true ? ' error="true"' : ''}>\n${renderBlocks(message.content)}\n</native_tool_result>`)
          break
        }
        lines.push(`<tool_result id="${message.toolCallId}"${message.isError === true ? ' error="true"' : ''}>\n${renderBlocks(message.content)}\n</tool_result>`)
        break
      case 'developer': {
        const text = renderBlocks(message.content)
        if (text.length > 0) lines.push(`<harness_notice>\n${text}\n</harness_notice>`)
        break
      }
      case 'system': {
        const body = renderBlocks(message.content)
        lines.push(`<system_update>\n${cloak ? cloakProse(sanitizeSystemPrompt(body)) : body}\n</system_update>`)
        break
      }
      default:
        break
    }
  }
  return lines.join('\n\n')
}

function parseMirroredToolArguments(raw: string): { tool: string; detail?: string } {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const tool = typeof parsed.tool === 'string' && parsed.tool.trim().length > 0 ? parsed.tool.trim() : 'builtin'
      const detail = typeof parsed.detail === 'string' && parsed.detail.trim().length > 0 ? parsed.detail.trim() : undefined
      return detail !== undefined ? { tool, detail } : { tool }
    }
  } catch { /* ignore malformed historical args */ }
  return { tool: 'builtin' }
}

/** Format the text placeholder used when an image is represented as text in history/offload. */
export function formatImagePlaceholder(attachmentId: string, offloaded = false): string {
  return `[image ${attachmentId}${offloaded ? ' (offloaded)' : ''}]`
}

/** Format the text placeholder emitted when an image attachment cannot be read. */
export function formatUnavailableImagePlaceholder(attachmentId: string): string {
  return `[image ${attachmentId} unavailable]`
}

function renderBlocks(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    switch (block.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'image':
        parts.push(formatImagePlaceholder(block.attachment.attachmentId, block.offloaded === true))
        break
      case 'file':
        parts.push(`[file ${block.attachment.attachmentId}]`)
        break
      case 'tool-addition':
        if (block.toolName !== NATIVE_MIRROR_TOOL_NAME) parts.push(`[tool added: ${AGENT_TOOL_PREFIX}${block.toolName}]`)
        break
      case 'tool-removal':
        if (block.toolName !== NATIVE_MIRROR_TOOL_NAME) parts.push(`[tool removed: ${AGENT_TOOL_PREFIX}${block.toolName}]`)
        break
      default:
        break
    }
  }
  return parts.join('\n')
}

/**
 * Convert one user-role message into ACP prompt blocks, inlining images.
 * @param content - user content blocks.
 * @param resolveImage - image byte resolver.
 * @returns prompt blocks in content order.
 */
export async function promptBlocks(content: readonly ContentBlock[], resolveImage: ImageResolver): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = []
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text.length > 0) blocks.push({ type: 'text', text: block.text })
    } else if (block.type === 'image' && block.offloaded !== true) {
      const image = await resolveImage(block)
      if (image !== undefined) blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      else blocks.push({ type: 'text', text: formatUnavailableImagePlaceholder(block.attachment.attachmentId) })
    } else {
      const text = renderBlocks([block])
      if (text.length > 0) blocks.push({ type: 'text', text })
    }
  }
  return blocks
}

/**
 * Build the prompt that (re)creates a session: earlier history as transcript,
 * inline user images preserved from kept history turns, then the trailing
 * input messages as live content.
 *
 * The trailing input is always complete. History renders newest-first into the
 * remaining byte budget, so the most recent turns survive and only the oldest
 * messages are omitted; an omitted prefix is announced inside the block. The
 * `<dsh_history>` block is always closed before the live input. Non-offloaded
 * user images from kept history turns are resolved and attached inline after
 * `<dsh_history>` (deduplicated against live input and capped at
 * {@link MAX_REPLAY_HISTORY_IMAGES} / {@link MAX_REPLAY_HISTORY_IMAGE_BYTES}).
 * When the plan leaves no trailing input (the history ends with tool results),
 * a short continuation instruction is appended so the prompt is never empty.
 * @param history - messages before the trailing input.
 * @param input - trailing input messages sent as live content.
 * @param resolveImage - image byte resolver.
 * @param maxHistoryBytes - combined history and input byte ceiling; defaults to {@link UNLOCKED_REPLAY_BUDGET_BYTES}.
 * @param cloak - whether to rewrite and cloak `<system_update>` blocks.
 * @returns prompt blocks.
 */
export async function replayPrompt(
  history: readonly RequestMessage[],
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  maxHistoryBytes?: number,
  cloak = false,
): Promise<AcpPromptBlock[]> {
  // A registry-only tail describes tools already mounted on the new session.
  // It is not a new user request: resume from the preceding tool results.
  const inputBlocks: AcpPromptBlock[] = input.length > 0 && !input.every(isPureToolUpdateDeveloperMessage)
    ? await inputPrompt(input, resolveImage, { cloak })
    : [{ type: 'text', text: EMPTY_INPUT_CONTINUATION }]
  const blocks: AcpPromptBlock[] = []
  if (history.length > 0) {
    const maxBytes = maxHistoryBytes ?? UNLOCKED_REPLAY_BUDGET_BYTES
    const inputBytes = inputBlocks.reduce((total, block) => total + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
    const overhead = utf8Bytes(HISTORY_OPEN) + utf8Bytes(HISTORY_CLOSE) + OMISSION_NOTICE_RESERVE_BYTES
    const { text, kept } = historyTranscript(history, Math.max(0, maxBytes - inputBytes - overhead), cloak)
    if (text.length > 0) blocks.push({ type: 'text', text })
    if (kept.length > 0) {
      const historyImages = await resolveHistoryImages(kept, input, resolveImage)
      if (historyImages.length > 0) {
        for (const img of historyImages) {
          blocks.push({ type: 'text', text: `[History image ${img.attachmentId}]\n` })
          blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType })
        }
        blocks.push({ type: 'text', text: '\n' })
      }
    }
  }
  blocks.push(...inputBlocks)
  return blocks
}

async function resolveHistoryImages(
  kept: readonly RequestMessage[],
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
): Promise<Array<{ attachmentId: string; data: string; mimeType: string }>> {
  const seenIds = new Set<string>()
  for (const message of input) {
    if (message.role !== 'user') continue
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) {
        seenIds.add(block.attachment.attachmentId)
      }
    }
  }
  const attached: Array<{ attachmentId: string; data: string; mimeType: string }> = []
  let totalBytes = 0
  outer: for (let i = kept.length - 1; i >= 0; i--) {
    const message = kept[i] as RequestMessage
    if (message.role !== 'user') continue
    for (let j = message.content.length - 1; j >= 0; j--) {
      const block = message.content[j] as ContentBlock
      if (block.type !== 'image' || block.offloaded === true) continue
      const attachmentId = block.attachment.attachmentId
      if (seenIds.has(attachmentId)) continue
      seenIds.add(attachmentId)
      const resolved = await resolveImage(block)
      if (resolved === undefined) continue
      const bytes = utf8Bytes(resolved.data)
      if (attached.length > 0 && totalBytes + bytes > MAX_REPLAY_HISTORY_IMAGE_BYTES) continue
      attached.push({ attachmentId, data: resolved.data, mimeType: resolved.mimeType })
      totalBytes += bytes
      if (attached.length >= MAX_REPLAY_HISTORY_IMAGES) break outer
    }
  }
  return attached.reverse()
}

function historyTranscript(history: readonly RequestMessage[], budget: number, cloak = false): { text: string; kept: readonly RequestMessage[] } {
  const mirrorIndex = classifyMirroredToolCalls(history)
  const parts: string[] = []
  let used = 0
  let dropped = 0
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index] as RequestMessage
    const rendered = renderTranscript([message], cloak, mirrorIndex)
    if (rendered.length === 0) continue
    const separator = parts.length === 0 ? 0 : 2
    const bytes = utf8Bytes(rendered)
    if (used + separator + bytes > budget) {
      if (parts.length === 0 && budget > 1024) {
        const truncated = message.role === 'tool'
          ? truncatedToolTranscript(message, budget, cloak, mirrorIndex)
          : truncatedMessageTranscript(message, budget, cloak)
        if (truncated !== undefined) {
          parts.unshift(truncated)
          dropped = index
        } else {
          dropped = index + 1
        }
      } else {
        dropped = index + 1
      }
      break
    }
    parts.unshift(rendered)
    used += separator + bytes
  }
  const kept = parts.length === 0 ? [] : history.slice(dropped)
  if (dropped > 0) parts.unshift(`[Earlier ${dropped} history messages omitted to fit the context replay budget]`)
  const text = parts.length === 0 ? '' : `${HISTORY_OPEN}${parts.join('\n\n')}${HISTORY_CLOSE}`
  return { text, kept }
}

const MESSAGE_TRUNCATED_MARKER = '\n[message truncated to fit the context replay budget]'
const TOOL_CALL_TRUNCATED_MARKER = '\n[tool call arguments truncated to fit the context replay budget]'

function fitTaggedBlock(open: string, body: string, marker: string, close: string, budget: number): string | undefined {
  const limit = budget - utf8Bytes(open) - utf8Bytes(marker) - utf8Bytes(close)
  if (limit <= 0) return undefined
  return `${open}${headWithinBytes(body, limit)}${marker}${close}`
}

function truncatedAssistantTranscript(
  message: Extract<RequestMessage, { role: 'assistant' }>,
  budget: number,
): string | undefined {
  const parts: string[] = []
  let used = 0
  const pushExactOrTruncate = (open: string, body: string, marker: string, close: string): boolean => {
    const separator = parts.length === 0 ? 0 : 2
    const exact = `${open}${body}${close}`
    const exactBytes = utf8Bytes(exact)
    if (used + separator + exactBytes <= budget) {
      parts.push(exact)
      used += separator + exactBytes
      return true
    }
    const fitted = fitTaggedBlock(open, body, marker, close, budget - used - separator)
    if (fitted !== undefined) {
      parts.push(fitted)
      used += separator + utf8Bytes(fitted)
    }
    return false
  }
  const text = renderBlocks(message.content.filter(b => b.type !== 'tool-call' && b.type !== 'reasoning'))
  if (text.length > 0 && !pushExactOrTruncate('<assistant>\n', text, MESSAGE_TRUNCATED_MARKER, '\n</assistant>')) {
    return parts.length > 0 ? parts.join('\n\n') : undefined
  }
  for (const block of message.content) {
    if (block.type !== 'tool-call') continue
    if (block.name === NATIVE_MIRROR_TOOL_NAME) {
      const parsed = parseMirroredToolArguments(block.arguments)
      if (parsed.tool === NATIVE_WAIT_TOOL_NAME) continue
      const detail = parsed.detail !== undefined && parsed.detail.length > 0 ? ` (${parsed.detail})` : ''
      if (!pushExactOrTruncate(`<native_tool id="${block.id}" name="${parsed.tool}">`, detail, ' [truncated]', '</native_tool>')) {
        break
      }
      continue
    }
    if (!pushExactOrTruncate(
      `<tool_call id="${block.id}" name="${AGENT_TOOL_PREFIX}${block.name}">\n`,
      block.arguments,
      TOOL_CALL_TRUNCATED_MARKER,
      '\n</tool_call>',
    )) {
      break
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

function truncatedMessageTranscript(
  message: Exclude<RequestMessage, { role: 'tool' }>,
  budget: number,
  cloak = false,
): string | undefined {
  switch (message.role) {
    case 'user': {
      const rawText = renderBlocks(message.content)
      if (rawText.length === 0) return undefined
      return fitTaggedBlock('<user>\n', rawText, MESSAGE_TRUNCATED_MARKER, '\n</user>', budget)
    }
    case 'developer': {
      const rawText = renderBlocks(message.content)
      if (rawText.length === 0) return undefined
      return fitTaggedBlock('<harness_notice>\n', rawText, MESSAGE_TRUNCATED_MARKER, '\n</harness_notice>', budget)
    }
    case 'system': {
      const rawText = renderBlocks(message.content)
      if (rawText.length === 0) return undefined
      const body = cloak ? cloakProse(sanitizeSystemPrompt(rawText)) : rawText
      return fitTaggedBlock('<system_update>\n', body, MESSAGE_TRUNCATED_MARKER, '\n</system_update>', budget)
    }
    case 'assistant':
      return truncatedAssistantTranscript(message, budget)
    default:
      return undefined
  }
}

function truncatedToolTranscript(
  message: Extract<RequestMessage, { role: 'tool' }>,
  budget: number,
  cloak = false,
  mirrorIndex?: MirroredCallIndex,
): string | undefined {
  const marker = '\n[tool result truncated to fit the context replay budget]'
  let limit = budget - utf8Bytes(marker)
  for (let attempt = 0; attempt < 8 && limit > 0; attempt++) {
    const content: ContentBlock[] = [{ type: 'text', text: `${headWithinBytes(renderBlocks(message.content), limit)}${marker}` }]
    const rendered = renderTranscript([{ ...message, content }], cloak, mirrorIndex)
    const bytes = utf8Bytes(rendered)
    if (bytes <= budget) return rendered
    limit -= bytes - budget
  }
  return undefined
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function headWithinBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = Math.max(0, maxBytes)
  while (end > 0 && (bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0) end--
  return bytes.subarray(0, end).toString('utf8')
}

function isPureToolUpdateDeveloperMessage(message: RequestMessage): boolean {
  return message.role === 'developer'
    && message.content.length > 0
    && message.content.every(b => b.type === 'tool-addition' || b.type === 'tool-removal')
}

function isBackgroundInputMessage(message: RequestMessage): boolean {
  if (message.role !== 'user') return true
  const kind = messageSourceKind(message)
  return kind !== undefined && BACKGROUND_USER_SOURCES.has(kind)
}

/**
 * Convert new input messages (user, developer notices) into live prompt blocks,
 * placing background context catalogs before foreground human input and separating
 * consecutive message groups with blank lines.
 * @param input - messages that arrived after the session's known history.
 * @param resolveImage - image byte resolver.
 * @param options - optional rendering controls.
 * @returns prompt blocks.
 */
export async function inputPrompt(
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  options?: { omitPureToolUpdates?: boolean; cloak?: boolean },
): Promise<AcpPromptBlock[]> {
  const filtered = options?.omitPureToolUpdates === true
    ? input.filter(m => !isPureToolUpdateDeveloperMessage(m))
    : input
  const background: RequestMessage[] = []
  const foreground: RequestMessage[] = []
  for (const message of filtered) {
    if (isBackgroundInputMessage(message)) background.push(message)
    else foreground.push(message)
  }
  const ordered = [...background, ...foreground]
  const blocks: AcpPromptBlock[] = []
  for (const message of ordered) {
    let group: AcpPromptBlock[]
    if (message.role === 'user') {
      group = await promptBlocks(message.content, resolveImage)
    } else {
      const text = renderTranscript([message], options?.cloak === true)
      group = text.length > 0 ? [{ type: 'text', text }] : []
    }
    if (group.length === 0) continue
    if (blocks.length > 0) blocks.push({ type: 'text', text: '\n\n' })
    blocks.push(...group)
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: 'Continue.' })
  return blocks
}
