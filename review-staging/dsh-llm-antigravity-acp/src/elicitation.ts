/**
 * Translation between Antigravity ACP `elicitation/create` form requests (emitted
 * for the agent's built-in `ask_question` tool) and DeepSeek Harness's native
 * `ask_user_question` tool contract.
 *
 * Keeping this module pure lets the ACP runtime park a built-in `ask_question`
 * call as an ordinary DSH `ask_user_question` step, so the user gets the full
 * native DSH composer card, transcript reply bubble, session-log persistence,
 * and subagent/cancellation semantics without losing ACP turn continuity.
 * @module dsh-llm-antigravity-acp/elicitation
 */

import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { BridgeToolResult } from './mcp-bridge.ts'

/** Canonical DSH user-question tool name recognized by DSH UI and projections. */
export const ASK_USER_QUESTION_TOOL = 'ask_user_question'

/** Parameter present only on the opt-in timed `ask_user_question` schema. */
const TIMED_WAIT_PARAMETER = 'timeout'

/** One titled enum option inside `oneOf` or `items.anyOf` of an ACP form schema. */
export interface AcpElicitationEnumOption {
  const: string
  title?: string
}

/** Multi-select item schema (`type: "array"`). */
export interface AcpElicitationMultiSelectItems {
  anyOf?: readonly (AcpElicitationEnumOption | string)[]
  oneOf?: readonly (AcpElicitationEnumOption | string)[]
  enum?: readonly (AcpElicitationEnumOption | string)[]
}

/** One property inside `requestedSchema.properties`. */
export interface AcpElicitationProperty {
  type?: string
  title?: string
  description?: string
  oneOf?: readonly (AcpElicitationEnumOption | string)[]
  enum?: readonly (AcpElicitationEnumOption | string)[]
  items?: AcpElicitationMultiSelectItems
  [key: string]: unknown
}

/** `requestedSchema` of a form `elicitation/create` request. */
export interface AcpElicitationSchema {
  type?: string
  properties?: Record<string, AcpElicitationProperty>
  required?: readonly string[]
}

/** `elicitation/create` JSON-RPC request parameters sent by `agy acp`. */
export interface AcpElicitationRequest {
  sessionId: string
  toolCallId?: string
  mode: string
  message?: string
  requestedSchema?: AcpElicitationSchema
  [key: string]: unknown
}

/** `elicitation/create` JSON-RPC result returned to `agy acp`. */
export interface AcpElicitationResult {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, unknown>
}

/** One selectable option in DSH `ask_user_question` tool arguments. */
export interface DshAskQuestionOption {
  label: string
  description?: string
}

/** One question in DSH `ask_user_question` tool arguments. */
export interface DshAskQuestionItem {
  id: string
  question: string
  header?: string
  options?: DshAskQuestionOption[]
  multi_select?: boolean
}

/** DSH `ask_user_question` tool call arguments. */
export interface DshAskUserQuestionArgs extends Record<string, unknown> {
  questions: DshAskQuestionItem[]
  timeout?: number
}

/** Reverse-mapping descriptor for one question translated into DSH `ask_user_question`. */
export type ElicitationQuestionBinding =
  | {
    readonly kind: 'choice'
    readonly id: string
    readonly selectKey: string
    readonly otherKey?: string
    readonly multiSelect: boolean
    readonly labelToConst: ReadonlyMap<string, string>
  }
  | {
    readonly kind: 'text'
    readonly id: string
    readonly fieldKey: string
  }
  | {
    readonly kind: 'boolean'
    readonly id: string
    readonly fieldKey: string
  }
  | {
    readonly kind: 'number'
    readonly id: string
    readonly fieldKey: string
    readonly integer: boolean
  }

/** Parsed ACP form ready to park as DSH `ask_user_question` and translate back. */
export interface ElicitationFormPlan {
  readonly questions: readonly DshAskQuestionItem[]
  readonly bindings: readonly ElicitationQuestionBinding[]
}

const TRAILING_RECOMMENDED = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
const LEADING_RECOMMENDED = /^\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）|\[(?:recommended|推荐)\]|【(?:recommended|推荐)】)\s*(?:[:：\-—]\s*)?/i
const INDEXED_QUESTION_KEY = /^q(\d+)(_other)?$/
const OTHER_DESCRIPTION_PREFIX = /^Optional free-form answer to:\s*/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Strip DSH's recognized recommendation suffix so reverse-mapping matches the
 * submitted label returned by DSH's `QuestionComposer`.
 */
export function stripRecommendedSuffix(label: string): string {
  return label.replace(TRAILING_RECOMMENDED, '').trim()
}

/**
 * Normalize an option label so Antigravity's leading `(Recommended)` prefix
 * becomes DSH's trailing ` (Recommended)` convention. DSH's `QuestionComposer`
 * recognizes trailing `(Recommended)` / `（推荐）` to render the native
 * recommendation badge and pre-select the recommended choice.
 * @param raw - raw option label.
 * @returns normalized label with recommendation marker moved to the end when leading.
 */
export function normalizeRecommendedOptionLabel(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return raw
  if (TRAILING_RECOMMENDED.test(trimmed)) return trimmed
  if (!LEADING_RECOMMENDED.test(trimmed)) return trimmed
  const body = trimmed.replace(LEADING_RECOMMENDED, '').trim()
  return body.length > 0 ? `${body} (Recommended)` : trimmed
}

/**
 * Normalize `options[].label` on direct `ask_user_question` MCP calls so
 * leading `(Recommended)` prefixes also get DSH's native recommendation badge.
 * Returns the original object when nothing changes.
 * @param args - raw tool arguments for `ask_user_question`.
 * @returns normalized arguments object.
 */
export function normalizeAskUserQuestionArgs(args: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(args.questions)) return args
  let changed = false
  const questions = args.questions.map((item) => {
    if (!isRecord(item) || !Array.isArray(item.options)) return item
    let itemChanged = false
    const options = item.options.map((opt) => {
      if (!isRecord(opt) || typeof opt.label !== 'string') return opt
      const normalized = normalizeRecommendedOptionLabel(opt.label)
      if (normalized === opt.label) return opt
      itemChanged = true
      return { ...opt, label: normalized }
    })
    if (!itemChanged) return item
    changed = true
    return { ...item, options }
  })
  return changed ? { ...args, questions } : args
}

/**
 * Whether a DSH tool schema is the timed `ask_user_question` tool (which accepts
 * `timeout: -1` for indefinite call-id-keyed waits).
 * @param tool - active `ask_user_question` tool schema, if present.
 * @returns true when the schema declares the `timeout` wait parameter.
 */
export function isTimedAskUserQuestionSchema(tool: Pick<ToolSchema, 'name' | 'parameters'> | undefined): boolean {
  if (tool === undefined || tool.name !== ASK_USER_QUESTION_TOOL) return false
  const properties = tool.parameters['properties']
  return isRecord(properties) && TIMED_WAIT_PARAMETER in properties
}

function parseEnumEntries(entries: unknown): Array<{ constVal: string; title: string }> {
  if (!Array.isArray(entries)) return []
  const out: Array<{ constVal: string; title: string }> = []
  for (const entry of entries) {
    if (typeof entry === 'string') {
      if (entry.length > 0) out.push({ constVal: entry, title: entry })
      continue
    }
    if (isRecord(entry) && typeof entry.const === 'string') {
      const title = typeof entry.title === 'string' && entry.title.trim().length > 0 ? entry.title : entry.const
      out.push({ constVal: entry.const, title })
    }
  }
  return out
}

function extractChoices(prop: AcpElicitationProperty): { multiSelect: boolean; entries: Array<{ constVal: string; title: string }> } | undefined {
  if (prop.type === 'array' && isRecord(prop.items)) {
    const items = prop.items
    const entries = parseEnumEntries(items['anyOf'] ?? items['oneOf'] ?? items['enum'])
    if (entries.length > 0) return { multiSelect: true, entries }
    return undefined
  }
  const entries = parseEnumEntries(prop.oneOf ?? prop.enum)
  if (entries.length > 0) return { multiSelect: false, entries }
  return undefined
}

function buildChoiceOptions(entries: readonly { constVal: string; title: string }[]): {
  options: DshAskQuestionOption[]
  labelToConst: Map<string, string>
} {
  const options: DshAskQuestionOption[] = []
  const labelToConst = new Map<string, string>()
  const usedStripped = new Set<string>()
  const register = (key: string, constVal: string): void => {
    if (key.length > 0 && !labelToConst.has(key)) labelToConst.set(key, constVal)
  }

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    let label = normalizeRecommendedOptionLabel(entry.title)
    let stripped = stripRecommendedSuffix(label)
    if (stripped.length === 0) stripped = label
    if (usedStripped.has(stripped)) {
      const recommended = TRAILING_RECOMMENDED.test(label)
      const disambiguated = `${stripped} (${i + 1})`
      label = recommended ? `${disambiguated} (Recommended)` : disambiguated
      stripped = disambiguated
    }
    usedStripped.add(stripped)
    options.push({ label })
    register(label, entry.constVal)
    register(stripped, entry.constVal)
    register(entry.title.trim(), entry.constVal)
    register(entry.constVal, entry.constVal)
  }

  return { options, labelToConst }
}

function questionFromOtherDescription(description: string | undefined): string | undefined {
  const trimmed = nonEmpty(description)
  if (trimmed === undefined) return undefined
  if (!OTHER_DESCRIPTION_PREFIX.test(trimmed)) return undefined
  return nonEmpty(trimmed.replace(OTHER_DESCRIPTION_PREFIX, ''))
}

function buildPropertyQuestion(
  id: string,
  propKey: string,
  prop: AcpElicitationProperty,
  otherKey: string | undefined,
  otherProp: AcpElicitationProperty | undefined,
  fallbackMessage: string | undefined,
): { question: DshAskQuestionItem; binding: ElicitationQuestionBinding } {
  const choices = extractChoices(prop)
  if (choices !== undefined) {
    const { options, labelToConst } = buildChoiceOptions(choices.entries)
    const questionText = nonEmpty(prop.title)
      ?? nonEmpty(prop.description)
      ?? questionFromOtherDescription(otherProp?.description)
      ?? fallbackMessage
      ?? propKey
    return {
      question: {
        id,
        question: questionText,
        options,
        multi_select: choices.multiSelect,
      },
      binding: {
        kind: 'choice',
        id,
        selectKey: propKey,
        ...(otherKey !== undefined ? { otherKey } : {}),
        multiSelect: choices.multiSelect,
        labelToConst,
      },
    }
  }

  const questionText = nonEmpty(prop.title) ?? nonEmpty(prop.description) ?? fallbackMessage ?? propKey
  if (prop.type === 'boolean') {
    return {
      question: {
        id,
        question: questionText,
        options: [{ label: 'Yes' }, { label: 'No' }],
        multi_select: false,
      },
      binding: { kind: 'boolean', id, fieldKey: propKey },
    }
  }
  if (prop.type === 'number' || prop.type === 'integer') {
    return {
      question: { id, question: questionText },
      binding: { kind: 'number', id, fieldKey: propKey, integer: prop.type === 'integer' },
    }
  }
  return {
    question: { id, question: questionText },
    binding: { kind: 'text', id, fieldKey: propKey },
  }
}

/**
 * Parse an ACP `elicitation/create` form request into DSH `ask_user_question`
 * items plus reverse-mapping bindings.
 *
 * `agy acp`'s `buildQuestionElicitation` emits 1-based paired properties `q1` /
 * `q1_other`, `q2` / `q2_other`, ... (or only `qN_other` for optionless
 * free-form questions). Any non-`qN` schema properties are also mapped cleanly
 * in declaration order for forward compatibility.
 * @param request - incoming `elicitation/create` params.
 * @returns parsed form plan, or `undefined` when not a valid form elicitation.
 */
export function parseElicitationForm(request: AcpElicitationRequest): ElicitationFormPlan | undefined {
  if (request.mode !== 'form') return undefined
  const properties = request.requestedSchema?.properties
  if (!isRecord(properties)) return undefined
  const entries = Object.entries(properties).filter(([, value]) => isRecord(value))
  if (entries.length === 0) return undefined

  interface IndexedGroup {
    index: number
    selectKey?: string
    selectProp?: AcpElicitationProperty
    otherKey?: string
    otherProp?: AcpElicitationProperty
  }
  const indexed = new Map<number, IndexedGroup>()
  const generic: Array<[string, AcpElicitationProperty]> = []

  for (const [key, prop] of entries) {
    const match = INDEXED_QUESTION_KEY.exec(key)
    if (match !== null) {
      const idx = Number(match[1])
      const isOther = match[2] === '_other'
      const group = indexed.get(idx) ?? { index: idx }
      if (isOther) {
        group.otherKey = key
        group.otherProp = prop
      } else {
        group.selectKey = key
        group.selectProp = prop
      }
      indexed.set(idx, group)
    } else {
      generic.push([key, prop])
    }
  }

  const questions: DshAskQuestionItem[] = []
  const bindings: ElicitationQuestionBinding[] = []
  const usedIds = new Set<string>()
  const uniqueId = (base: string): string => {
    let candidate = base
    let suffix = 2
    while (usedIds.has(candidate)) {
      candidate = `${base}_${suffix++}`
    }
    usedIds.add(candidate)
    return candidate
  }

  const fallbackMessage = indexed.size + generic.length === 1 ? nonEmpty(request.message) : undefined

  const sortedGroups = [...indexed.values()].sort((a, b) => a.index - b.index)
  for (const group of sortedGroups) {
    if (group.selectKey !== undefined && group.selectProp !== undefined) {
      const id = uniqueId(group.selectKey)
      const built = buildPropertyQuestion(id, group.selectKey, group.selectProp, group.otherKey, group.otherProp, fallbackMessage)
      questions.push(built.question)
      bindings.push(built.binding)
    } else if (group.otherKey !== undefined && group.otherProp !== undefined) {
      // Optionless free-form question (`agy` emits only `qN_other` with `title: question`).
      const id = uniqueId(`q${group.index}`)
      const questionText = nonEmpty(group.otherProp.title)
        ?? nonEmpty(group.otherProp.description)
        ?? fallbackMessage
        ?? group.otherKey
      questions.push({ id, question: questionText })
      bindings.push({ kind: 'text', id, fieldKey: group.otherKey })
    }
  }

  for (const [key, prop] of generic) {
    const id = uniqueId(key)
    const built = buildPropertyQuestion(id, key, prop, undefined, undefined, fallbackMessage)
    questions.push(built.question)
    bindings.push(built.binding)
  }

  if (questions.length === 0) return undefined
  return { questions, bindings }
}

/**
 * Build DSH `ask_user_question` tool arguments from a parsed elicitation form.
 * When DSH runs `tool-ask-user` in `timed` mode, `timeout: -1` requests an
 * indefinite `callId`-keyed wait so the panel stays reopenable without
 * prematurely timing out while `agy acp` is blocked on `elicitation/create`.
 * @param plan - parsed elicitation form.
 * @param options.timed - whether the active DSH `ask_user_question` tool declares `timeout`.
 * @returns arguments passed to `turn.park('ask_user_question', ...)`.
 */
export function buildAskUserQuestionArgs(
  plan: ElicitationFormPlan,
  options: { timed: boolean },
): DshAskUserQuestionArgs {
  return {
    questions: plan.questions.map(q => ({
      id: q.id,
      question: q.question,
      ...(q.header !== undefined ? { header: q.header } : {}),
      ...(q.options !== undefined ? { options: q.options.map(o => ({ ...o })) } : {}),
      ...(q.multi_select !== undefined ? { multi_select: q.multi_select } : {}),
    })),
    ...(options.timed ? { timeout: -1 } : {}),
  }
}

interface DshAnswerEntry {
  id?: string
  selected: string[]
  custom?: string
}

function resolveOptionConst(binding: Extract<ElicitationQuestionBinding, { kind: 'choice' }>, label: string): string {
  const exact = binding.labelToConst.get(label)
  if (exact !== undefined) return exact
  const trimmed = label.trim()
  const byTrimmed = binding.labelToConst.get(trimmed)
  if (byTrimmed !== undefined) return byTrimmed
  const stripped = stripRecommendedSuffix(trimmed)
  const byStripped = binding.labelToConst.get(stripped)
  if (byStripped !== undefined) return byStripped
  return trimmed
}

function parseDshAnswerPayload(outcome: BridgeToolResult): { kind: 'answers'; answers: DshAnswerEntry[] } | { kind: 'pending' } | { kind: 'invalid' } {
  const textBlock = outcome.content.find((item): item is { type: 'text'; text: string } => item.type === 'text')
  if (textBlock === undefined) return { kind: 'invalid' }
  let parsed: unknown
  try {
    parsed = JSON.parse(textBlock.text)
  } catch {
    return { kind: 'invalid' }
  }
  if (!isRecord(parsed)) return { kind: 'invalid' }
  if (parsed.pending === true) return { kind: 'pending' }
  if (!Array.isArray(parsed.answers)) return { kind: 'invalid' }
  const answers: DshAnswerEntry[] = []
  for (const item of parsed.answers) {
    if (!isRecord(item)) continue
    const selected = Array.isArray(item.selected)
      ? item.selected.filter((v): v is string => typeof v === 'string')
      : []
    answers.push({
      ...(typeof item.id === 'string' ? { id: item.id } : {}),
      selected,
      ...(typeof item.custom === 'string' ? { custom: item.custom } : {}),
    })
  }
  return { kind: 'answers', answers }
}

/**
 * Translate the DSH `ask_user_question` tool result back into `agy acp`'s
 * `CreateElicitationResult`.
 *
 * - Submitted answer batches return `{ action: 'accept', content }`. Individually
 *   skipped questions omit their keys so `agy`'s `questionAnswersFromElicitation`
 *   marks them `skipped = true` without affecting answered sibling questions.
 * - User cancellation or turn abort returns `{ action: 'cancel' }`.
 * - Non-cancellation errors (e.g. `DELEGATED_CALLER` / `NO_PROVIDER`) return
 *   `{ action: 'decline' }`.
 * @param plan - form plan built from the original `elicitation/create` request.
 * @param outcome - DSH `ask_user_question` tool result.
 * @returns `CreateElicitationResult` payload for `agy acp`.
 */
export function elicitationResultFromToolOutcome(
  plan: ElicitationFormPlan,
  outcome: BridgeToolResult,
): AcpElicitationResult {
  if (outcome.isError === true) {
    const errorText = outcome.content
      .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
      .map(item => item.text)
      .join(' ')
    if (/\b(?:ASK_CANCELLED|ASK_ABORTED)\b|\bcancell?ed\b|\baborted\b/i.test(errorText)) {
      return { action: 'cancel' }
    }
    return { action: 'decline' }
  }

  const parsed = parseDshAnswerPayload(outcome)
  if (parsed.kind === 'pending') return { action: 'cancel' }
  if (parsed.kind === 'invalid') return { action: 'decline' }

  const byId = new Map<string, DshAnswerEntry>()
  for (const entry of parsed.answers) {
    if (entry.id !== undefined && !byId.has(entry.id)) byId.set(entry.id, entry)
  }

  const content: Record<string, unknown> = {}
  for (let i = 0; i < plan.bindings.length; i++) {
    const binding = plan.bindings[i]!
    const answer = byId.get(binding.id) ?? (parsed.answers[i]?.id === undefined ? parsed.answers[i] : undefined)
    if (answer === undefined) continue
    const selected = answer.selected.map(s => s.trim()).filter(s => s.length > 0)
    const custom = answer.custom?.trim() ?? ''
    if (selected.length === 0 && custom.length === 0) continue

    switch (binding.kind) {
      case 'choice': {
        const resolved: string[] = []
        for (const label of selected) {
          const val = resolveOptionConst(binding, label)
          if (val.length > 0 && !resolved.includes(val)) resolved.push(val)
        }
        if (binding.multiSelect) {
          if (resolved.length > 0) content[binding.selectKey] = resolved
        } else if (resolved[0] !== undefined) {
          content[binding.selectKey] = resolved[0]
        }
        if (custom.length > 0) {
          if (binding.otherKey !== undefined) {
            content[binding.otherKey] = custom
          } else if (content[binding.selectKey] === undefined) {
            content[binding.selectKey] = binding.multiSelect ? [custom] : custom
          }
        }
        break
      }
      case 'text': {
        const value = custom.length > 0 ? custom : (selected[0] ?? '')
        if (value.length > 0) content[binding.fieldKey] = value
        break
      }
      case 'boolean': {
        const raw = (selected[0] ?? custom).toLowerCase()
        if (raw === 'yes' || raw === 'true' || raw === '1' || raw === '是') {
          content[binding.fieldKey] = true
        } else if (raw === 'no' || raw === 'false' || raw === '0' || raw === '否') {
          content[binding.fieldKey] = false
        }
        break
      }
      case 'number': {
        const raw = custom.length > 0 ? custom : (selected[0] ?? '')
        const num = Number(raw)
        if (raw.length > 0 && Number.isFinite(num)) {
          content[binding.fieldKey] = binding.integer ? Math.trunc(num) : num
        }
        break
      }
    }
  }

  return { action: 'accept', content }
}
