/**
 * Per-conversation ACP session state and the turn pump that maps one ACP
 * prompt turn onto DSH model steps.
 *
 * An ACP prompt turn can span many model calls: the agent calls a DSH tool
 * through the MCP bridge, the call parks, and the pump ends the current DSH
 * step with `finish(tool-calls)`. DSH runs the tool through its own pipeline
 * and opens the next step with the result, which resolves the parked call and
 * resumes the same ACP turn. Parked calls that outlive the agent's MCP
 * deadline are relayed through the `dsh_await_result` tool.
 * @module dsh-llm-antigravity-acp/conversation
 */
import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm';
import { AGENT_TOOL_PREFIX, CALL_TOOL_NAME } from "./history.js";
import { labeled } from "./labels.js";
import { NATIVE_MIRROR_TOOL_NAME, NATIVE_WAIT_TOOL_NAME } from "./native-mirror.js";
import { AsyncQueue, deferred } from "./util.js";
export { CALL_TOOL_NAME };
/** Agent-side transport retry notice streamed as message text, e.g. `⚠ API error (attempt 1): …`. */
const AGENT_RETRY_NOTICE = /^\s*⚠\ufe0f?\s*(?:Error:\s*)?API error \(attempt \d+\)/i;
/** Prefix of `AGENT_RETRY_NOTICE` while its opening words arrive across chunks. */
const AGENT_RETRY_PREFIX = /^\s*⚠\ufe0f?\s*(?:e(?:r(?:r(?:o(?:r:?)?)?)?)?\s*)?(?:a(?:p(?:i(?:\s+e(?:r(?:r(?:o(?:r(?:\s*\((?:a(?:t(?:t(?:e(?:m(?:p(?:t(?:\s*\d*)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i;
/** Lone warning prefix (`⚠`, `⚠️`, or `⚠ Error:`) before the notice body arrives. */
const WARNING_PREFIX = /^\s*⚠\ufe0f?(?:\s*e(?:r(?:r(?:o(?:r:?)?)?)?)?)?\s*$/i;
/** First sentence of the notice agy inserts when one generation hits its own output cap. */
const OUTPUT_LIMIT_HEAD = 'your previous response was cut off because it exceeded the output token limit';
/** Second sentence of that same notice. */
const OUTPUT_LIMIT_TAIL = 'please continue from where you left off, keeping your response shorter';
/** Terminal step error agy streams as message text when upstream connection attempts fail. */
const NETWORK_ISSUE_MESSAGE = 'There was a network issue connecting to the server, please try again.';
const NETWORK_ISSUE_HEAD = 'there was a network issue connecting to the server, please try again';
/** Terminal step error agy streams as message text when upstream rejects the turn for high traffic. */
const HIGH_TRAFFIC_MESSAGE = 'Our servers are experiencing high traffic right now, please try again in a minute.';
const HIGH_TRAFFIC_HEAD = 'our servers are experiencing high traffic right now, please try again in a minute';
/** Terminal 429 overload notice agy 1.5.22+ streams as message text after exhausting its internal retries. */
const RESOURCE_EXHAUSTED_PREFIX = 'RESOURCE_EXHAUSTED';
/** agy 1.6.1 reports this upstream failure as assistant text followed by end_turn. */
const INVALID_ARGUMENT_HEAD = 'INVALID_ARGUMENT (code 400):';
export const INVALID_ARGUMENT_NOTICE = `${INVALID_ARGUMENT_HEAD} Request contains an invalid argument.`;
// agy 1.6 may omit both the HTTP code and the warning sign. Its conditional
// license reminder is part of the quota notice, not a sign-in failure.
const CAPACITY_HEAD = 'you have exhausted your capacity on this model';
const CAPACITY_NOTICE = `${CAPACITY_HEAD}. if you believe this is an error, please confirm that there is a valid license associated with your account.`;
const AUTH_NOTICE_HEADS = [
    'unauthenticated',
    'authentication required',
    'not logged in',
    'not signed in',
    'invalid_grant',
    'validation_required',
    'unauthorized_client',
    'invalid_client',
    'google_tos_not_supported_by_client',
    'unsupported_client',
];
/** Upstream OAuth/TOS rejections that only appear inside a marked notice. */
const AUTH_NOTICE_PATTERNS = [
    /oauth2:\s*"?unauthorized_client"?/i,
    /GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT/i,
    /UNSUPPORTED_CLIENT/i,
];
/**
 * Quota notices agy streams behind a warning mark. Each entry is a complete
 * opening; a shorter buffer that is still a prefix of one of them is held.
 */
const QUOTA_NOTICE_PHRASES = [
    'individual quota reached',
    'third-party quota reached',
    'third party quota reached',
    'quota exceeded',
    'quota limit',
    'quota reached',
    'model quota',
    'weekly limit',
    'five hour limit',
    'five-hour limit',
    '5-hour limit',
    '5 hour limit',
    'usage limit',
    'you have reached your',
    'you have exceeded your',
    "you've reached your",
    "you've exceeded your",
    'insufficient quota',
    'insufficient credits',
];
/** Personal or window exhaustion inside an otherwise generic 429 notice. */
const QUOTA_WINDOW_SEMANTIC = /individual quota|third[- ]party quota|quota (?:reached|limit|exceeded)|weekly limit|(?:five|5)[- ]?hour limit|upgrade your subscription|exceeded your|resets?\s+(?:in|after|at|on)\b/i;
/** Unmarked prose that is exactly agy's quota exhaustion sentence, optionally followed by a reset clause. */
const UNMARKED_QUOTA_HEADS = [
    'individual quota reached. please upgrade your subscription to increase your limits.',
    'third-party quota reached. please switch to gemini models or upgrade your subscription to increase your limit.',
    'third-party quota reached. please switch to gemini models or upgrade your subscription to increase your limits.',
];
/** Terminal safety-filter refusal notice emitted by agy 1.6.7+. */
const CONTENT_SAFETY_HEAD = 'the response was blocked by content safety filters';
const CONTENT_SAFETY_MESSAGE = 'The response was blocked by content safety filters.';
/**
 * @param message - provider error, possibly wrapped in an RPC or HTTP diagnostic.
 * @returns whether the provider named the account's model capacity, not server load.
 */
export function isModelCapacityFailure(message) {
    return message.toLowerCase().includes(CAPACITY_HEAD);
}
/** Collapse agy's warning mark and line breaks so the notice can be recognized across chunks. */
function noticeText(raw) {
    return raw.replace(/⚠\ufe0f?/g, ' ').replace(/\bError:/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}
/** `hit` starts a quota notice, `prefix` may still grow into one, `none` is ordinary text. */
function matchQuotaPhrase(body) {
    const text = body.trim().toLowerCase().replace(/\u2019/g, "'");
    if (text.length === 0)
        return 'none';
    let prefix = false;
    for (const phrase of QUOTA_NOTICE_PHRASES) {
        if (text.startsWith(phrase))
            return 'hit';
        if (phrase.startsWith(text))
            prefix = true;
    }
    return prefix ? 'prefix' : 'none';
}
/** Whether the warning line has closed, so a reset clause cannot still be in flight. */
function warningLineEnded(raw) {
    const at = raw.indexOf('⚠');
    return at >= 0 && raw.slice(at + 1).includes('\n');
}
/**
 * Hold a warning-prefixed quota notice until its line closes, then fail it as `QUOTA`.
 * A buffer that is only a prefix of a quota phrase is held while the stream continues
 * and emitted once the line ends without becoming one of those phrases.
 */
function classifyMarkedQuota(raw, exhaustedBody, final) {
    if (!raw.includes('⚠'))
        return undefined;
    const line = exhaustedBody.split('\n')[0] ?? exhaustedBody;
    const phrase = matchQuotaPhrase(line);
    if (phrase === 'none')
        return undefined;
    const lineEnded = warningLineEnded(raw);
    if (phrase === 'prefix')
        return !final && !lineEnded ? { kind: 'hold' } : undefined;
    if (!final && !lineEnded)
        return { kind: 'hold' };
    return { kind: 'error', code: 'QUOTA', message: line.trim() };
}
/** Only a standalone notice may change accounts; a quoted error in an answer is text. */
function classifyCapacity(raw, text, final) {
    const marked = raw.trimStart().startsWith('⚠');
    const short = `${CAPACITY_HEAD}.`;
    let complete = text === CAPACITY_NOTICE || text === short || text === CAPACITY_HEAD;
    if (!CAPACITY_NOTICE.startsWith(text)) {
        if (!text.startsWith(short))
            return undefined;
        const base = text.startsWith(CAPACITY_NOTICE) ? CAPACITY_NOTICE : short;
        const tail = text.slice(base.length).trimStart();
        if (!final && 'resets'.startsWith(tail))
            return { kind: 'hold' };
        if (!/^resets?\b/.test(tail))
            return undefined;
        complete = true;
    }
    if (complete && (final || (marked && raw.endsWith('\n')))) {
        return { kind: 'error', code: 'QUOTA', message: raw.trim().replace(/^⚠\s*(?:Error:\s*)?/i, '') };
    }
    if (!final)
        return { kind: 'hold' };
    return undefined;
}
/** Match only warning-prefixed ACP status codes or standalone sign-in prompts. */
function classifyMarkedAuth(raw, body, final) {
    const text = body.toLowerCase();
    for (const head of AUTH_NOTICE_HEADS) {
        if (!final && head.startsWith(text) && !warningLineEnded(raw))
            return { kind: 'hold' };
        if (!text.startsWith(head))
            continue;
        const tail = text.slice(head.length).trimStart();
        if (tail !== '' && tail !== '.' && !tail.startsWith(':') && !tail.startsWith('('))
            continue;
        if (!final && !warningLineEnded(raw))
            return { kind: 'hold' };
        return { kind: 'error', code: 'AUTH', message: body };
    }
    if (AUTH_NOTICE_PATTERNS.some(pattern => pattern.test(body))) {
        if (!final && !warningLineEnded(raw))
            return { kind: 'hold' };
        return { kind: 'error', code: 'AUTH', message: body };
    }
    if (!final && !warningLineEnded(raw) && text.length <= 80 && ('oauth2:'.startsWith(text) || text.startsWith('oauth2:'))) {
        return { kind: 'hold' };
    }
    return undefined;
}
/**
 * Unmarked quota-exhaustion sentences are `QUOTA` only when the stream has ended.
 * Any other sentence that merely mentions or continues quoting the words is model text.
 */
function classifyUnmarkedQuota(raw, text, final) {
    if (raw.includes('⚠') || text.length === 0)
        return undefined;
    let prefix = false;
    for (const head of UNMARKED_QUOTA_HEADS) {
        if (text.startsWith(head)) {
            const tail = text.slice(head.length).trimStart();
            const exact = tail.length === 0 || /^resets?\b/.test(tail);
            if (exact) {
                return final ? { kind: 'error', code: 'QUOTA', message: raw.trim() } : { kind: 'hold' };
            }
            if (!final && ('resets'.startsWith(tail.trim()) || 'reset'.startsWith(tail.trim())))
                return { kind: 'hold' };
            return undefined;
        }
        if (!final && head.startsWith(text))
            prefix = true;
    }
    return prefix ? { kind: 'hold' } : undefined;
}
function matchTerminalNotice(raw, text, head, code, message, final) {
    const full = `${head}.`;
    const marked = raw.includes('⚠');
    if (text === full || (marked && text.startsWith(`${full} `))) {
        // Without `⚠`, hold until `final` so a model reply that quotes the sentence
        // and continues explaining it is emitted intact.
        return marked || final ? { kind: 'error', code, message } : { kind: 'hold' };
    }
    if (text === head) {
        return final ? { kind: 'error', code, message } : { kind: 'hold' };
    }
    if (!final && full.startsWith(text)) {
        return { kind: 'hold' };
    }
    return undefined;
}
/**
 * Classify text against agy's output-cap continuation notice.
 * `drop` is only that notice, `hold` is still a prefix of it, `emit` is model text.
 */
export function classifyOutputLimitNotice(raw) {
    const text = noticeText(raw);
    if (text.length === 0)
        return 'emit';
    const stripped = text.replace(/\s*retries remaining:\s*\d*\s*$/i, '').trim();
    const retry = text.slice(stripped.length).trim();
    if (retry.length > 0 && !/^retries remaining:\s*\d*$/i.test(retry))
        return 'emit';
    if (stripped.length === 0)
        return /^retries remaining:\s*\d+$/i.test(text) ? 'drop' : 'emit';
    const full = `${OUTPUT_LIMIT_HEAD} ${OUTPUT_LIMIT_TAIL}`;
    if (stripped === full || stripped === OUTPUT_LIMIT_HEAD || stripped === OUTPUT_LIMIT_TAIL)
        return 'drop';
    if (full.startsWith(stripped) && stripped.startsWith('your previous'))
        return 'hold';
    if (OUTPUT_LIMIT_TAIL.startsWith(stripped) && stripped.startsWith('please continue from where you left off'))
        return 'hold';
    if ('retries remaining:'.startsWith(text) && text.startsWith('retries'))
        return 'hold';
    return 'emit';
}
/**
 * Classify buffered `agent_message_chunk` text against agy's non-model notices.
 * @param raw - buffered message text since the last emitted or dropped chunk.
 * @param final - true when the message stream ended or switched away from text.
 * @returns how the turn should handle `raw`.
 */
export function classifyAgentNotice(raw, final = false) {
    const normalized = raw.replace(/⚠\ufe0f/g, '⚠');
    const outputLimit = classifyOutputLimitNotice(normalized);
    if (outputLimit === 'drop')
        return { kind: 'drop' };
    if (outputLimit === 'hold')
        return final ? { kind: 'emit' } : { kind: 'hold' };
    if (AGENT_RETRY_NOTICE.test(normalized))
        return { kind: 'drop' };
    const exhaustedBody = normalized.trim().replace(/^⚠\ufe0f?\s*(?:Error:\s*)?/i, '');
    if (normalized.includes('⚠') && /^RESOURCE_EXHAUSTED\b/i.test(exhaustedBody)) {
        // agy's terminal notice after its own retry loop; hold until the line ends.
        const lineEnded = /\n/.test(normalized.slice(normalized.search(/RESOURCE_EXHAUSTED/i)));
        if (!final && !lineEnded)
            return { kind: 'hold' };
        const message = (exhaustedBody.split('\n')[0] ?? exhaustedBody).trim();
        const code = QUOTA_WINDOW_SEMANTIC.test(exhaustedBody) || isModelCapacityFailure(message) ? 'QUOTA' : 'RATE_LIMIT';
        return { kind: 'error', code, message };
    }
    if (!final && normalized.includes('⚠') && exhaustedBody.length > 0 && RESOURCE_EXHAUSTED_PREFIX.startsWith(exhaustedBody.toUpperCase())) {
        return { kind: 'hold' };
    }
    const markedQuota = classifyMarkedQuota(normalized, exhaustedBody, final);
    if (markedQuota !== undefined)
        return markedQuota;
    if (!final && (WARNING_PREFIX.test(normalized) || AGENT_RETRY_PREFIX.test(normalized.trim()))) {
        return { kind: 'hold' };
    }
    if (normalized.trimStart().startsWith('⚠') && exhaustedBody.length > 0) {
        // Match the whole warning line, never a mention of 400 in a normal reply.
        if (!final && !warningLineEnded(normalized) && INVALID_ARGUMENT_HEAD.startsWith(exhaustedBody))
            return { kind: 'hold' };
        if (exhaustedBody.startsWith(INVALID_ARGUMENT_HEAD) && !exhaustedBody.includes('\n')) {
            if (!final && !warningLineEnded(normalized))
                return { kind: 'hold' };
            return { kind: 'error', code: 'INVALID_REQUEST', message: exhaustedBody };
        }
        const auth = classifyMarkedAuth(normalized, exhaustedBody, final);
        if (auth !== undefined)
            return auth;
    }
    const text = noticeText(normalized);
    if (text.length === 0)
        return { kind: 'emit' };
    if (text.startsWith('y')) {
        const capacity = classifyCapacity(normalized, text, final);
        if (capacity !== undefined)
            return capacity;
    }
    const network = matchTerminalNotice(normalized, text, NETWORK_ISSUE_HEAD, 'TRANSPORT', NETWORK_ISSUE_MESSAGE, final);
    if (network !== undefined)
        return network;
    const traffic = matchTerminalNotice(normalized, text, HIGH_TRAFFIC_HEAD, 'RATE_LIMIT', HIGH_TRAFFIC_MESSAGE, final);
    if (traffic !== undefined)
        return traffic;
    const safety = matchTerminalNotice(normalized, text, CONTENT_SAFETY_HEAD, 'CONTENT_REFUSED', CONTENT_SAFETY_MESSAGE, final);
    if (safety !== undefined)
        return safety;
    const unmarkedQuota = classifyUnmarkedQuota(normalized, text, final);
    if (unmarkedQuota !== undefined)
        return unmarkedQuota;
    return { kind: 'emit' };
}
/** Tool the agent calls to keep waiting on a relayed DSH tool result. */
export const AWAIT_TOOL_NAME = 'dsh_await_result';
/** MCP descriptor of {@link AWAIT_TOOL_NAME}. */
export const AWAIT_TOOL = {
    name: AWAIT_TOOL_NAME,
    description: 'Wait for the result of a harness tool call that reported it is still running. Call this only when a tool result tells you to, passing the call_id it gave.',
    inputSchema: {
        type: 'object',
        properties: { call_id: { type: 'string', description: 'The call id from the still-running notice.' } },
        required: ['call_id'],
    },
};
/** MCP descriptor of {@link CALL_TOOL_NAME} (~340B, stays below agy's lazy cutoff). */
export const CALL_TOOL = {
    name: CALL_TOOL_NAME,
    description: 'Invoke any harness tool by exact name when mcp_dsh_<name> is absent from your direct tool declarations.',
    inputSchema: {
        type: 'object',
        properties: {
            name: { type: 'string', description: 'Exact DSH tool name without mcp_dsh_ prefix.' },
            arguments: { type: 'object', description: 'Arguments object matching that tool schema.' },
        },
        required: ['name'],
    },
};
/** Maximum in-place continuation prompts sent per turn when `agy` ends a turn right after a native permission denial. */
export const MAX_PERMISSION_CONTINUATIONS = 2;
/** Maximum in-place continuation prompts sent per turn to flush deferred steering/notification extras after an elicitation step. */
export const MAX_STEER_CONTINUATIONS = 4;
/**
 * Failure that ends one step as degraded, so the harness request-retry layer
 * asks for the identical request again about a second later and the plugin
 * re-answers inside the same ACP session.
 * @returns the tagged failure with the harness retry hint.
 */
export function degradedRouteError() {
    return LlmError.fromFailure({
        message: labeled('DEGRADED_ROUTE', '上游把这次回答分到了降级线路，已在原会话重新生成。'),
        code: 'DEGRADED_ROUTE',
        providerRetryAfterMs: 1_000,
    });
}
/**
 * Failure that ends a step whose degraded tool call never recovered within the
 * automatic re-answer budget; the tool was never executed.
 * @returns the terminal failure.
 */
export function degradedExhaustedError() {
    return LlmError.fromFailure({
        message: labeled('DEGRADED_ROUTE_EXHAUSTED', '上游连续把这次回答分到了降级线路；本次工具调用没有执行，请稍后重试。'),
        code: 'DEGRADED_ROUTE_EXHAUSTED',
    });
}
/**
 * Whether a failure asks for (or reports the end of) an automatic re-answer.
 * Neither is upstream quota: such failures must never cool an account down,
 * fail a step over to another account, or reset the ACP session.
 * @param error - the failure.
 * @returns true for {@link degradedRouteError} and {@link degradedExhaustedError}.
 */
export function isReanswerFailure(error) {
    const code = error?.code;
    return code === 'DEGRADED_ROUTE' || code === 'DEGRADED_ROUTE_EXHAUSTED';
}
/** Terminal `tool_call_update.status` values indicating a native built-in tool finished. */
const TERMINAL_TOOL_STATUSES = new Set([
    'completed',
    'failed',
    'refused',
    'cancelled',
    'canceled',
    'error',
]);
/** One running ACP prompt turn. */
export class AcpTurn {
    turnTag;
    nativeMode;
    mirrorNativeTools;
    events = new AsyncQueue();
    /** Calls handed to DSH whose results have not arrived yet. */
    pendingCalls = new Map();
    /** Calls the agent issued during this turn. */
    calls = new Map();
    /** Mirrored native built-in / background-wait calls handed to DSH for the current step. */
    pendingMirrorCalls = new Map();
    /** All mirrored native calls issued in this turn, keyed by DSH `ToolCallId`. */
    mirrorCalls = new Map();
    /** Mirrored native calls keyed by ACP `toolCallId` for completion updates. */
    nativeMirrorByAcpId = new Map();
    /** Currently active `wait_background` mirror call waiting for new ACP activity or a user steer. */
    activeBackgroundWait;
    /** Invoked when a background subagent/workflow native tool activates or fails cleanly. */
    onBackgroundSubagent;
    /** ACP toolCallIds of `invoke_subagent` / `run_workflow` calls that have started and not failed. */
    backgroundSubagentCallIds = new Set();
    /** ACP `toolCallId`s identified as built-in `schedule` calls (which stay `in_progress` after background handoff in `agy 1.6.x`). */
    scheduleToolCallIds = new Set();
    /** Background `schedule` calls that already handed off to a background task. */
    backgroundHandedOffCallIds = new Set();
    /** DSH mirror call ids keyed by ACP `toolCallId`, carried across turn handoffs so genuine ACP completion still records `completedMirrors`. */
    mirrorIdByAcpCallId = new Map();
    /** Claimed steer messages deferred when an MCP call parked during mirror-step image reads; flushed on MCP delivery. */
    deferredSteerExtras = [];
    /** Tool-delta notices deferred alongside {@link deferredSteerExtras} until MCP delivery settles. */
    deferredToolDeltas = [];
    /** DSH steps this turn has ended with `tool-calls`. */
    toolSteps = 0;
    /** Long-decode continuations sent in this turn. */
    continuations = 0;
    /** In-place continuations sent after `agy` aborted `session/prompt` on a denied native built-in tool call. */
    permissionContinuations = 0;
    /** In-place continuations sent to deliver steering/notification messages that arrived during a raw elicitation step. */
    steerContinuations = 0;
    /** Unhandled native built-in permission denials since the last visible text or MCP tool park. */
    pendingNativeDenials = [];
    /** Prompt blocks queued for steering/notification messages that arrived during a raw elicitation call. */
    pendingSteerBlocks = [];
    /** Most recent native built-in permission denial in this turn, used as visible fallback after continuation cap. */
    lastNativeDenial;
    /** Most recent MCP tool permission denial in this turn, so a zero-output abort surfaces PERMISSION_DENIED instead of EMPTY_RESPONSE. */
    lastMcpDenial;
    /** The agent ended the prompt and pumpStep consumed the terminal event. */
    finished = false;
    /** True once {@link abandon} has torn this turn down (immediately observable even before `pump()` finishes). */
    abandoned = false;
    /** True as soon as the underlying ACP `session/prompt` RPC settled (before pumpStep drains queued events). */
    promptEnded = false;
    /** Terminal error recorded by {@link pushError}, observable even when earlier visible text is still queued ahead of it. */
    promptError;
    _suppressIncomingUpdates = false;
    /** True when `backgroundSubagentCallIds` changed while incoming updates were suppressed and needs syncing on unsuppress. */
    backgroundSubagentDirtyWhileSuppressed = false;
    /** True while waiting for a rejected concurrent prompt to cancel `previousTurn`; ignores stale chunks except tool completions. */
    get suppressIncomingUpdates() {
        return this._suppressIncomingUpdates;
    }
    set suppressIncomingUpdates(value) {
        const wasSuppressed = this._suppressIncomingUpdates;
        this._suppressIncomingUpdates = value;
        if (wasSuppressed && !value && this.backgroundSubagentDirtyWhileSuppressed) {
            this.backgroundSubagentDirtyWhileSuppressed = false;
            this.onBackgroundSubagent?.(this.backgroundSubagentCallIds.size > 0);
        }
    }
    /** A parked call was answered with a still-running notice and the agent has not resumed waiting yet. */
    relaying = false;
    /** The turn produced visible text or a tool call. */
    produced = false;
    /** Non-notice answer text received, even if the route check is still buffering it. */
    hasAnswerText = false;
    /** Whether any step of this ACP turn already streamed reasoning (`thought`). */
    sawThought = false;
    /** Prompt generation bound to this turn's currently active `session/prompt` RPC. */
    promptGen = 0;
    /**
     * True once this turn is yielding cleanly to a DSH `next-step` steer/inject
     * (either via concurrent `session/prompt` handoff or tool-boundary `session/cancel`).
     */
    steerHandedOff = false;
    /** True when concurrent `session/prompt` failed and we are waiting for in-flight native tools to finish before `session/cancel`. */
    steerCancelPending = false;
    /** Native built-in (non-MCP) toolCallIds currently executing inside `agy`. */
    inFlightNativeTools = new Set();
    /** ACP toolCallIds known to be MCP calls (protects against sparse `tool_call_update` payloads omitting `name`/`title`). */
    mcpToolCallIds = new Set();
    /** ACP toolCallIds of built-in `ask_question` calls bridged via `elicitation/create` (never mirrored as `agy_native`). */
    bridgedAskQuestionIds = new Set();
    /** Parked MCP calls created via `park()` whose deferreds have not been resolved yet (covers the `parkSettleMs` window). */
    unsettledParkedIds = new Set();
    /** Listeners invoked when this turn is abandoned so waiting fallbacks escape promptly. */
    abandonListeners = new Set();
    /** Timestamp (`Date.now()`) of the latest visible prose chunk since the most recent native tool call (`0` = none). */
    lastVisibleTextAt = 0;
    /** Invoked when `inFlightNativeTools` drains back to empty. */
    onNativeToolSettled;
    /** Agent-side transport retry notices dropped from the output. */
    retryNotices = 0;
    /** Terminal transport or overload failure reported as message text by agy. */
    agentFailure;
    /** Native actions authorized by ACP, including permission-only calls. */
    nativeActions = new Set();
    /** ACP-confirmed mirror completions, excluding synthetic completions on prompt end. */
    completedMirrors = new Map();
    /** Message text that may still be the start of an agy status notice. */
    noticeHold = '';
    /** Model calls inside this turn whose usage was already emitted per-step from SQLite. */
    emittedCalls = 0;
    /** Cumulative raw token counts already emitted per-step from SQLite during this turn. */
    emittedRaw = {
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
    };
    /** Usage read from the session DB for the step that is ending, not yet reported. */
    stagedUsage;
    /** Built-in non-MCP toolCallIds already traced to `reasoning` in `native` mode. */
    tracedToolCallIds = new Set();
    nextCall = 0;
    /**
     * @param turnTag - unique per-turn hex tag used in synthesized call ids (`agy_<turnTag>_<n>`).
     * @param nativeMode - whether to observe/trace built-in tool calls in `native` mode.
     * @param mirrorNativeTools - whether to mirror built-in tool calls as independent DSH `agy_native` steps.
     */
    constructor(turnTag, nativeMode = false, mirrorNativeTools = false) {
        this.turnTag = turnTag;
        this.nativeMode = nativeMode;
        this.mirrorNativeTools = mirrorNativeTools;
    }
    /** Resolve one mirrored native tool call once. */
    resolveMirrorCall(call, output) {
        if (call.settled)
            return;
        call.settled = true;
        if (this.activeBackgroundWait === call)
            this.activeBackgroundWait = undefined;
        call.result.resolve(output);
    }
    /** Wake an active `wait_background` mirror call when new ACP activity or completion arrives. */
    wakeBackgroundWait(status, summary) {
        const waitCall = this.activeBackgroundWait;
        if (waitCall === undefined || waitCall.settled)
            return;
        this.resolveMirrorCall(waitCall, { tool: waitCall.tool, status, summary });
    }
    /** Resolve every still-open mirror call (e.g. on turn end or abandonment). */
    resolveAllMirrorCalls(status, summary) {
        for (const call of this.mirrorCalls.values()) {
            if (!call.settled) {
                this.resolveMirrorCall(call, { tool: call.tool, status, summary });
            }
        }
    }
    /**
     * Release any pending mirror calls when a foreground user steer arrives while
     * DSH is executing `agy_native`, so DSH immediately advances to the next step.
     */
    yieldPendingMirrorCallsForSteer() {
        if (this.pendingMirrorCalls.size === 0)
            return false;
        for (const call of this.pendingMirrorCalls.values()) {
            if (!call.settled) {
                this.resolveMirrorCall(call, {
                    tool: call.tool,
                    status: call.isBackgroundWait === true ? 'yielded' : 'running',
                    summary: call.isBackgroundWait === true
                        ? 'User interjection received; advancing to next step.'
                        : `Native tool ${call.tool} is still running in background; yielding for user interjection.`,
                });
            }
        }
        return true;
    }
    /** Create a synthetic `wait_background` mirror call to commit visible prose during a subagent wait. */
    createBackgroundWaitCall(detail) {
        const seq = ++this.nextCall;
        const acpToolCallId = `wait_${this.turnTag}_${seq}`;
        const args = {
            tool: NATIVE_WAIT_TOOL_NAME,
            detail,
            acpCallId: acpToolCallId,
            kind: 'other',
        };
        const call = {
            id: ToolCallId(`agy_${this.turnTag}_${seq}`),
            acpToolCallId,
            tool: NATIVE_WAIT_TOOL_NAME,
            detail,
            kind: 'other',
            argumentsJson: JSON.stringify(args),
            isBackgroundWait: true,
            result: deferred(),
            settled: false,
        };
        this.mirrorCalls.set(call.id, call);
        this.activeBackgroundWait = call;
        return call;
    }
    /** Whether any MCP call has been parked on this turn and has not received its result yet (including during `parkSettleMs`). */
    hasUnsettledParkedCalls() {
        return this.pendingCalls.size > 0 || this.unsettledParkedIds.size > 0;
    }
    /** Register a listener invoked when {@link abandon} tears this turn down. */
    onAbandon(listener) {
        if (this.abandoned) {
            queueMicrotask(() => { try {
                listener();
            }
            catch { /* ignore */ } });
            return () => undefined;
        }
        this.abandonListeners.add(listener);
        return () => { this.abandonListeners.delete(listener); };
    }
    /**
     * Drain leading buffered visible events (`thought` / `text`) so an already-ended
     * turn's prose is preserved when handing off to a follow-up turn.
     */
    drainBufferedVisibleEvents() {
        const out = [];
        for (;;) {
            const head = this.events.peek();
            if (head?.kind !== 'thought' && head?.kind !== 'text')
                break;
            this.events.shift();
            out.push(head);
        }
        return out;
    }
    /** Record prompt completion and release any waiting mirror calls so DSH never hangs. */
    pushDone(result) {
        this.promptEnded = true;
        if (result.stopReason === 'cancelled') {
            this.resolveAllMirrorCalls('cancelled', 'Request cancelled.');
        }
        else {
            this.resolveAllMirrorCalls('completed', 'Background task completed.');
        }
        this.events.push({ kind: 'done', result });
    }
    /** Record a prompt error and release any waiting mirror calls. */
    pushError(error) {
        this.promptEnded = true;
        this.promptError = error;
        this.resolveAllMirrorCalls('failed', error.message);
        this.events.push({ kind: 'error', error });
    }
    /**
     * Synchronize still-running native built-in tool tracking, known MCP call ids,
     * and already-traced ids from `previous` at the actual turn handoff point.
     * Replaces `inFlightNativeTools` so tools that completed on `previous` between
     * pre-dispatch and handoff are never left stuck on the successor turn.
     * @param previous - the turn handing off to this turn.
     */
    inheritNativeStateFrom(previous) {
        for (const id of previous.nativeActions)
            this.nativeActions.add(id);
        for (const [id, mirrorId] of previous.completedMirrors)
            this.completedMirrors.set(id, mirrorId);
        this.inFlightNativeTools.clear();
        for (const id of previous.inFlightNativeTools)
            this.inFlightNativeTools.add(id);
        for (const id of previous.mcpToolCallIds)
            this.mcpToolCallIds.add(id);
        for (const id of previous.bridgedAskQuestionIds)
            this.bridgedAskQuestionIds.add(id);
        for (const id of previous.tracedToolCallIds)
            this.tracedToolCallIds.add(id);
        this.backgroundSubagentCallIds.clear();
        for (const id of previous.backgroundSubagentCallIds)
            this.backgroundSubagentCallIds.add(id);
        this.scheduleToolCallIds.clear();
        for (const id of previous.scheduleToolCallIds)
            this.scheduleToolCallIds.add(id);
        this.backgroundHandedOffCallIds.clear();
        for (const id of previous.backgroundHandedOffCallIds)
            this.backgroundHandedOffCallIds.add(id);
        this.mirrorIdByAcpCallId.clear();
        for (const [id, mirrorId] of previous.mirrorIdByAcpCallId)
            this.mirrorIdByAcpCallId.set(id, mirrorId);
    }
    /**
     * Record one batch of per-step model usage read from the local session DB.
     * @param batch - per-step usage batch consumed since the previous cursor.
     */
    recordStepBatch(batch) {
        this.emittedCalls += batch.calls;
        this.emittedRaw.inputTokens += batch.usage.inputTokens ?? 0;
        this.emittedRaw.outputTokens += batch.usage.outputTokens ?? 0;
        this.emittedRaw.cachedReadTokens += batch.usage.cachedReadTokens ?? 0;
        this.emittedRaw.cachedWriteTokens += batch.usage.cachedWriteTokens ?? 0;
        this.emittedRaw.thoughtTokens += batch.usage.thoughtTokens ?? 0;
    }
    /**
     * Hold usage a read consumed for the step that is ending, so it is reported exactly
     * once: the degradation gate and the end-of-turn check read the same batch the step
     * reports, and a second read would find nothing left.
     * @param sample - usage of the model steps read so far in this step.
     */
    stageStepUsage(sample) {
        const staged = this.stagedUsage;
        if (staged === undefined) {
            this.stagedUsage = { calls: sample.calls, usage: { ...sample.usage }, steps: [...sample.steps] };
            return;
        }
        staged.calls += sample.calls;
        staged.steps.push(...sample.steps);
        staged.usage.inputTokens = (staged.usage.inputTokens ?? 0) + (sample.usage.inputTokens ?? 0);
        staged.usage.outputTokens = (staged.usage.outputTokens ?? 0) + (sample.usage.outputTokens ?? 0);
        staged.usage.cachedReadTokens = (staged.usage.cachedReadTokens ?? 0) + (sample.usage.cachedReadTokens ?? 0);
        staged.usage.cachedWriteTokens = (staged.usage.cachedWriteTokens ?? 0) + (sample.usage.cachedWriteTokens ?? 0);
        staged.usage.thoughtTokens = (staged.usage.thoughtTokens ?? 0) + (sample.usage.thoughtTokens ?? 0);
        staged.usage.totalTokens = (staged.usage.totalTokens ?? 0) + (sample.usage.totalTokens ?? 0);
    }
    /**
     * Take the usage staged for the step that is ending.
     * @returns the staged sample and clears it.
     */
    takeStepUsage() {
        const staged = this.stagedUsage;
        this.stagedUsage = undefined;
        return staged;
    }
    /**
     * Whether an earlier read already staged usage for the step that is ending: the
     * tool gate and the end-of-turn check read the generation this step reports.
     */
    hasStagedUsage() {
        return this.stagedUsage !== undefined;
    }
    /**
     * Drop the usage staged for a step that will never be delivered, counting it as
     * already emitted so a later fallback subtraction never reports it twice.
     */
    discardStagedUsage() {
        const staged = this.takeStepUsage();
        if (staged !== undefined)
            this.recordStepBatch(staged);
    }
    /**
     * Record one denied native built-in tool call so an immediate zero-output
     * `end_turn` from `agy` can continue in-place instead of failing with `EMPTY_RESPONSE`.
     * @param denial - the refused native built-in call details.
     */
    noteNativeDenial(denial) {
        this.pendingNativeDenials.push(denial);
        this.lastNativeDenial = denial;
    }
    /**
     * Record one refused MCP tool permission request so a subsequent zero-output
     * `end_turn` surfaces `PERMISSION_DENIED` rather than retrying as `EMPTY_RESPONSE`.
     * @param denial - the refused MCP tool details.
     */
    noteMcpDenial(denial) {
        this.lastMcpDenial = denial;
    }
    /**
     * Register one agent tool call.
     * @param name - DSH tool name.
     * @param args - parsed arguments.
     * @param options - optional parking behavior (e.g. `rawResult` for ACP elicitation bridging).
     * @returns the parked call.
     */
    park(name, args, options) {
        this.wakeBackgroundWait('resumed', 'Background task initiated a tool call.');
        const held = this.recoverNoticeHold();
        if (held.length > 0 && !this.relaying)
            this.events.push({ kind: 'text', text: held });
        this.agentFailure = undefined;
        this.pendingNativeDenials.length = 0;
        this.lastMcpDenial = undefined;
        const id = ToolCallId(`agy_${this.turnTag}_${++this.nextCall}`);
        const rawDeferred = deferred();
        this.unsettledParkedIds.add(id);
        const trackedDeferred = {
            promise: rawDeferred.promise,
            get settled() { return rawDeferred.settled; },
            resolve: (value) => {
                this.unsettledParkedIds.delete(id);
                rawDeferred.resolve(value);
            },
            reject: (error) => {
                this.unsettledParkedIds.delete(id);
                rawDeferred.reject(error);
            },
        };
        const call = {
            id,
            name,
            argumentsJson: JSON.stringify(args),
            ...(options?.rawResult === true ? { rawResult: true } : {}),
            result: trackedDeferred,
        };
        this.calls.set(call.id, call);
        this.events.push({ kind: 'park', call });
        return call;
    }
    /**
     * Route one ACP session update into the event queue.
     * @param update - the agent notification.
     */
    onUpdate(update) {
        const content = update.content;
        const text = content !== null && typeof content === 'object' && !Array.isArray(content) && 'type' in content && content.type === 'text'
            ? content.text ?? ''
            : '';
        if (update.sessionUpdate === 'agent_message_chunk' && text.length > 0) {
            if (this.suppressIncomingUpdates)
                return;
            this.consumeMessage(text);
            return;
        }
        if (update.sessionUpdate === 'agent_thought_chunk') {
            if (this.suppressIncomingUpdates)
                return;
            if (text.length > 0 && !this.relaying)
                this.wakeBackgroundWait('resumed', 'Background task reported new progress.');
            const held = this.recoverNoticeHold();
            if (held.length > 0 && !this.relaying)
                this.events.push({ kind: 'text', text: held });
            if (text.length > 0 && !this.relaying)
                this.events.push({ kind: 'thought', text });
            return;
        }
        if (this.nativeMode
            && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
            && typeof update.toolCallId === 'string'
            && update.toolCallId.length > 0) {
            if (this.mcpToolCallIds.has(update.toolCallId) || isMcpToolUpdate(update)) {
                this.mcpToolCallIds.add(update.toolCallId);
                const wasBusy = this.inFlightNativeTools.size > 0;
                this.inFlightNativeTools.delete(update.toolCallId);
                if (wasBusy && this.inFlightNativeTools.size === 0) {
                    this.onNativeToolSettled?.();
                }
                return;
            }
            if (this.bridgedAskQuestionIds.has(update.toolCallId) || isBridgedAskQuestionUpdate(update)) {
                this.bridgedAskQuestionIds.add(update.toolCallId);
                const wasBusy = this.inFlightNativeTools.size > 0;
                this.inFlightNativeTools.delete(update.toolCallId);
                if (wasBusy && this.inFlightNativeTools.size === 0) {
                    this.onNativeToolSettled?.();
                }
                return;
            }
            const status = typeof update.status === 'string' ? update.status.toLowerCase() : undefined;
            const isTerminal = status !== undefined && TERMINAL_TOOL_STATUSES.has(status);
            const isSchedule = this.scheduleToolCallIds.has(update.toolCallId) || isScheduleToolUpdate(update);
            if (isSchedule && !isTerminal)
                this.scheduleToolCallIds.add(update.toolCallId);
            const updateText = isSchedule ? extractUpdateText(update) : '';
            const hasBackgroundHandoffText = isSchedule && BACKGROUND_HANDOFF_RE.test(updateText);
            const alreadyHandedOff = this.backgroundHandedOffCallIds.has(update.toolCallId);
            const isLegacyScheduleHandoff = isSchedule && status === 'completed' && hasBackgroundHandoffText;
            // Detect background handoff even while `suppressIncomingUpdates` is true so
            // `inFlightNativeTools` drains and tool-boundary cancel waits never deadlock.
            const handedOffNow = isSchedule && !isTerminal && !alreadyHandedOff && hasBackgroundHandoffText;
            if (handedOffNow)
                this.backgroundHandedOffCallIds.add(update.toolCallId);
            const isBackgroundHandedOff = alreadyHandedOff || handedOffNow;
            let wasHandedOffOnTerminal = false;
            const wasBusy = this.inFlightNativeTools.size > 0;
            if (isTerminal) {
                this.inFlightNativeTools.delete(update.toolCallId);
                if (wasBusy && this.inFlightNativeTools.size === 0) {
                    this.onNativeToolSettled?.();
                }
                const trackedMirrorId = this.mirrorIdByAcpCallId.get(update.toolCallId);
                if (!isLegacyScheduleHandoff) {
                    wasHandedOffOnTerminal = this.backgroundHandedOffCallIds.delete(update.toolCallId);
                    this.mirrorIdByAcpCallId.delete(update.toolCallId);
                    this.scheduleToolCallIds.delete(update.toolCallId);
                }
                else {
                    this.scheduleToolCallIds.add(update.toolCallId);
                    this.backgroundHandedOffCallIds.add(update.toolCallId);
                }
                const existingMirror = this.nativeMirrorByAcpId.get(update.toolCallId);
                if (existingMirror !== undefined) {
                    // Record real ACP completion even when the mirror was settled early as `background`
                    // on handoff; never record prematurely at handoff or on synthetic `pushDone` settlement.
                    if (status === 'completed' && (!existingMirror.settled || wasHandedOffOnTerminal)) {
                        this.completedMirrors.set(update.toolCallId, existingMirror.id);
                    }
                    if (!this._suppressIncomingUpdates) {
                        this.resolveMirrorCall(existingMirror, {
                            tool: existingMirror.tool,
                            status,
                            summary: formatNativeToolResultSummary(existingMirror.tool, existingMirror.detail, status),
                        });
                    }
                }
                else if (status === 'completed' && trackedMirrorId !== undefined) {
                    this.completedMirrors.set(update.toolCallId, trackedMirrorId);
                }
                if (isLegacyScheduleHandoff) {
                    // Legacy `agy`: `schedule` resolves `completed` immediately while handing off a background timer.
                    // Keeping it in `backgroundHandedOffCallIds` also lets a later non-handoff terminal update clear it cleanly.
                    if (!this.backgroundSubagentCallIds.has(update.toolCallId)) {
                        this.backgroundSubagentCallIds.add(update.toolCallId);
                        if (this._suppressIncomingUpdates) {
                            this.backgroundSubagentDirtyWhileSuppressed = true;
                        }
                        else {
                            this.onBackgroundSubagent?.(true);
                        }
                    }
                }
                else if ((status !== 'completed' || wasHandedOffOnTerminal) && this.backgroundSubagentCallIds.delete(update.toolCallId)) {
                    if (this._suppressIncomingUpdates) {
                        this.backgroundSubagentDirtyWhileSuppressed = true;
                    }
                    else if (this.backgroundSubagentCallIds.size === 0) {
                        this.onBackgroundSubagent?.(false);
                    }
                }
                if (wasHandedOffOnTerminal && !this._suppressIncomingUpdates && !this.relaying) {
                    const wakeStatus = status === 'completed' ? 'resumed' : status;
                    const wakeSummary = status === 'completed'
                        ? 'Scheduled background task finished.'
                        : `Scheduled background task ${status}.`;
                    this.wakeBackgroundWait(wakeStatus, wakeSummary);
                }
            }
            else if (isBackgroundHandedOff) {
                this.inFlightNativeTools.delete(update.toolCallId);
                if (wasBusy && this.inFlightNativeTools.size === 0) {
                    this.onNativeToolSettled?.();
                }
                if (!this.backgroundSubagentCallIds.has(update.toolCallId)) {
                    this.backgroundSubagentCallIds.add(update.toolCallId);
                    if (this._suppressIncomingUpdates) {
                        this.backgroundSubagentDirtyWhileSuppressed = true;
                    }
                    else {
                        this.onBackgroundSubagent?.(true);
                    }
                }
                const existingMirror = this.nativeMirrorByAcpId.get(update.toolCallId);
                if (existingMirror !== undefined) {
                    this.mirrorIdByAcpCallId.set(update.toolCallId, existingMirror.id);
                    if (!this._suppressIncomingUpdates) {
                        this.resolveMirrorCall(existingMirror, {
                            tool: existingMirror.tool,
                            status: 'background',
                            summary: formatNativeToolResultSummary(existingMirror.tool, existingMirror.detail, 'background'),
                        });
                    }
                }
            }
            else if (!this._suppressIncomingUpdates) {
                this.inFlightNativeTools.add(update.toolCallId);
                this.lastVisibleTextAt = 0;
            }
            if (this._suppressIncomingUpdates)
                return;
            if (!this.tracedToolCallIds.has(update.toolCallId)) {
                const desc = describeNativeBuiltinToolUpdate(update);
                if (desc !== undefined) {
                    this.tracedToolCallIds.add(update.toolCallId);
                    this.wakeBackgroundWait('resumed', `Background task invoked ${desc.tool}.`);
                    if (isBackgroundSubagentTool(desc.tool, desc.title) && (!isTerminal || status === 'completed')) {
                        if (!this.backgroundSubagentCallIds.has(update.toolCallId)) {
                            this.backgroundSubagentCallIds.add(update.toolCallId);
                            this.onBackgroundSubagent?.(true);
                        }
                    }
                    const held = this.recoverNoticeHold();
                    if (held.length > 0 && !this.relaying)
                        this.events.push({ kind: 'text', text: held });
                    if (this.mirrorNativeTools) {
                        const args = {
                            tool: desc.tool,
                            ...(desc.detail !== undefined ? { detail: desc.detail } : {}),
                            acpCallId: update.toolCallId,
                            ...(desc.kind !== undefined ? { kind: desc.kind } : {}),
                        };
                        const mirror = {
                            id: ToolCallId(`agy_${this.turnTag}_${++this.nextCall}`),
                            acpToolCallId: update.toolCallId,
                            tool: desc.tool,
                            ...(desc.detail !== undefined ? { detail: desc.detail } : {}),
                            ...(desc.kind !== undefined ? { kind: desc.kind } : {}),
                            argumentsJson: JSON.stringify(args),
                            result: deferred(),
                            settled: false,
                        };
                        this.mirrorCalls.set(mirror.id, mirror);
                        this.nativeMirrorByAcpId.set(update.toolCallId, mirror);
                        if (isTerminal) {
                            if (status === 'completed')
                                this.completedMirrors.set(update.toolCallId, mirror.id);
                            this.resolveMirrorCall(mirror, {
                                tool: desc.tool,
                                status,
                                summary: formatNativeToolResultSummary(desc.tool, desc.detail, status),
                            });
                        }
                        else {
                            this.mirrorIdByAcpCallId.set(update.toolCallId, mirror.id);
                            if (isBackgroundHandedOff) {
                                this.resolveMirrorCall(mirror, {
                                    tool: desc.tool,
                                    status: 'background',
                                    summary: formatNativeToolResultSummary(desc.tool, desc.detail, 'background'),
                                });
                            }
                        }
                        if (!this.relaying)
                            this.events.push({ kind: 'native-tool', call: mirror });
                    }
                    else if (!this.relaying) {
                        this.events.push({ kind: 'thought', text: `\n[agy] ${desc.summary}\n` });
                    }
                }
            }
        }
    }
    /**
     * Keep a message chunk out of the chat while it matches or may still complete an agy status notice.
     * @param text - one streamed message chunk.
     */
    consumeMessage(text) {
        // A standalone newline before ⚠ must not commit an otherwise empty attempt.
        if (text.trim().length === 0 && this.noticeHold.trim().length === 0) {
            if (this.agentFailure === undefined)
                this.noticeHold += text;
            return;
        }
        const combined = this.noticeHold + text;
        const verdict = classifyAgentNotice(combined, false);
        if (verdict.kind === 'hold') {
            this.noticeHold = combined;
            return;
        }
        this.noticeHold = '';
        if (verdict.kind === 'drop') {
            this.retryNotices++;
            return;
        }
        if (verdict.kind === 'error') {
            this.retryNotices++;
            this.agentFailure = new LlmError(labeled(verdict.code, verdict.message), verdict.code);
            this.wakeBackgroundWait('failed', `Error: ${verdict.message}`);
            return;
        }
        if (combined.trim().length > 0) {
            this.hasAnswerText = true;
            this.agentFailure = undefined;
            this.pendingNativeDenials.length = 0;
            this.lastMcpDenial = undefined;
            if (!this.relaying) {
                this.lastVisibleTextAt = Date.now();
                this.wakeBackgroundWait('resumed', 'Background task reported new progress.');
            }
        }
        if (!this.relaying)
            this.events.push({ kind: 'text', text: combined });
    }
    /**
     * Release a held prefix once the message stream moves on.
     * A finished agy notice is counted and discarded (or recorded on `agentFailure`); anything else is returned for emission.
     * @returns model text to show, or an empty string.
     */
    recoverNoticeHold() {
        if (this.noticeHold.length === 0)
            return '';
        const held = this.noticeHold;
        this.noticeHold = '';
        const verdict = classifyAgentNotice(held, true);
        if (verdict.kind === 'drop') {
            this.retryNotices++;
            return '';
        }
        if (verdict.kind === 'error') {
            this.retryNotices++;
            this.agentFailure = new LlmError(labeled(verdict.code, verdict.message), verdict.code);
            this.wakeBackgroundWait('failed', `Error: ${verdict.message}`);
            return '';
        }
        if (this.agentFailure !== undefined && WARNING_PREFIX.test(held)) {
            return '';
        }
        if (held.trim().length > 0) {
            this.hasAnswerText = true;
            this.agentFailure = undefined;
            this.pendingNativeDenials.length = 0;
            this.lastMcpDenial = undefined;
            if (!this.relaying) {
                this.lastVisibleTextAt = Date.now();
                this.wakeBackgroundWait('resumed', 'Background task reported new progress.');
            }
        }
        return this.relaying ? '' : held;
    }
    /**
     * Abandon every parked call with an error result.
     * @param reason - message delivered to the agent.
     */
    abandon(reason) {
        for (const call of this.calls.values()) {
            call.result.resolve({ content: [{ type: 'text', text: reason }], isError: true });
        }
        this.abandoned = true;
        this.deferredSteerExtras.length = 0;
        this.deferredToolDeltas.length = 0;
        this.pendingSteerBlocks.length = 0;
        this.pendingCalls.clear();
        this.unsettledParkedIds.clear();
        this.resolveAllMirrorCalls('cancelled', reason);
        this.pendingMirrorCalls.clear();
        for (const listener of [...this.abandonListeners]) {
            this.abandonListeners.delete(listener);
            try {
                listener();
            }
            catch { /* ignore */ }
        }
    }
}
function isMcpToolUpdate(update) {
    const meta = update._meta;
    const mcpServer = update.mcpServerName ?? meta?.mcpServerName ?? meta?.serverName ?? meta?.server;
    if (typeof mcpServer === 'string' && mcpServer.length > 0)
        return true;
    if (typeof update.mcpToolName === 'string' && update.mcpToolName.length > 0)
        return true;
    if (typeof meta?.mcpToolName === 'string' && meta?.mcpToolName.length > 0)
        return true;
    const rawName = typeof update.name === 'string' && update.name.trim().length > 0
        ? update.name.trim()
        : (typeof meta?.name === 'string' && meta.name.trim().length > 0 ? meta.name.trim() : '');
    const rawTitle = typeof update.title === 'string' ? update.title.replace(/\s+/gu, ' ').trim() : '';
    if (rawName === 'call_mcp_tool' || rawTitle.startsWith('MCP Tool '))
        return true;
    return rawName.startsWith('mcp_') || rawTitle.startsWith('mcp_');
}
function isBridgedAskQuestionUpdate(update) {
    const meta = update._meta;
    const rawName = typeof update.name === 'string' && update.name.trim().length > 0
        ? update.name.trim()
        : (typeof meta?.name === 'string' && meta.name.trim().length > 0 ? meta.name.trim() : '');
    const rawTitle = typeof update.title === 'string' ? update.title.replace(/\s+/gu, ' ').trim() : '';
    return rawName === 'ask_question' || rawTitle === 'Run ask_question' || rawTitle === 'ask_question';
}
const BACKGROUND_HANDOFF_RE = /\brunning as a background task\b/i;
function extractTextFromValue(value, parts, depth = 0, seen = new Set()) {
    if (depth > 8 || value === null || value === undefined)
        return;
    if (typeof value === 'string') {
        if (value.trim().length > 0)
            parts.push(value);
        return;
    }
    if (typeof value !== 'object')
        return;
    if (seen.has(value))
        return;
    seen.add(value);
    if (Array.isArray(value)) {
        for (const item of value)
            extractTextFromValue(item, parts, depth + 1, seen);
        return;
    }
    const rec = value;
    for (const key of ['text', 'output', 'message', 'content']) {
        if (rec[key] !== undefined)
            extractTextFromValue(rec[key], parts, depth + 1, seen);
    }
}
function extractUpdateText(update) {
    const parts = [];
    extractTextFromValue(update.content, parts);
    extractTextFromValue(update.rawOutput, parts);
    return parts.join('\n');
}
function isScheduleToolUpdate(update) {
    const meta = update._meta;
    const rawName = typeof update.name === 'string' && update.name.trim().length > 0
        ? update.name.trim()
        : (typeof meta?.name === 'string' && meta.name.trim().length > 0 ? meta.name.trim() : '');
    if (rawName.length > 0)
        return rawName.toLowerCase() === 'schedule';
    const rawTitle = typeof update.title === 'string' ? update.title.replace(/\s+/gu, ' ').trim() : '';
    return /^(?:run\s+schedule(?:\s|$|[:(])|schedule(?:\s*[:(]|$))/i.test(rawTitle);
}
function isBackgroundSubagentTool(toolName, title) {
    const lower = toolName.toLowerCase();
    if (lower === 'manage_subagents' || lower === 'manage_task')
        return false;
    if (lower === 'invoke_subagent' || lower === 'run_workflow')
        return true;
    return /\b(?:invoke_subagent|run_workflow)\b/i.test(title);
}
function formatNativeToolResultSummary(tool, detail, status) {
    const target = detail !== undefined && detail.length > 0 ? ` (${detail})` : '';
    return `${tool}${target}: ${status}`;
}
function describeNativeBuiltinToolUpdate(update) {
    if (isMcpToolUpdate(update))
        return undefined;
    const meta = update._meta;
    const rawName = typeof update.name === 'string' && update.name.trim().length > 0
        ? update.name.trim()
        : (typeof meta?.name === 'string' && meta.name.trim().length > 0 ? meta.name.trim() : '');
    const rawTitle = typeof update.title === 'string' ? update.title.replace(/\s+/gu, ' ').trim() : '';
    let detail = '';
    if (Array.isArray(update.locations) && typeof update.locations[0]?.path === 'string') {
        detail = update.locations[0].path.trim();
    }
    else if (update.rawInput !== null && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)) {
        const rec = update.rawInput;
        const candidate = rec.Path ?? rec.path ?? rec.CommandLine ?? rec.command ?? rec.query ?? rec.Role ?? rec.TypeName;
        if (typeof candidate === 'string')
            detail = candidate.replace(/\s+/gu, ' ').trim();
    }
    if (detail.length > 100)
        detail = `${detail.slice(0, 99)}…`;
    const kind = typeof update.kind === 'string' && update.kind.length > 0 ? update.kind : undefined;
    const head = rawTitle.length > 0
        ? (rawName.length > 0 && rawTitle !== rawName && !rawTitle.includes(rawName) ? `${rawName}: ${rawTitle}` : rawTitle)
        : (rawName.length > 0 ? rawName : (kind !== undefined && kind !== 'other' ? kind : ''));
    if (head.length === 0)
        return undefined;
    const full = detail.length > 0 && !head.includes(detail) ? `${head} (${detail})` : head;
    const summary = full.length > 160 ? `${full.slice(0, 159)}…` : full;
    const tool = rawName.length > 0 ? rawName : (rawTitle.length > 0 ? rawTitle : (kind ?? 'builtin'));
    const effectiveDetail = detail.length > 0
        ? detail
        : (rawTitle.length > 0 && rawTitle !== tool ? rawTitle : undefined);
    return {
        tool,
        title: rawTitle,
        ...(effectiveDetail !== undefined ? { detail: effectiveDetail.length > 140 ? `${effectiveDetail.slice(0, 139)}…` : effectiveDetail } : {}),
        ...(kind !== undefined ? { kind } : {}),
        summary,
    };
}
/**
 * Map one completed prompt or step sample to DSH token usage. When a single
 * sample spanned `calls` internal model steps (tool rounds or continuations),
 * prompt buckets are normalized by `calls` so DSH's native ContextMeter reflects
 * single-request context occupancy rather than the multi-step sum.
 *
 * `agy acp` reports `inputTokens` as uncached input only, disjoint from
 * `cachedReadTokens` and `cachedWriteTokens`, so every bucket is kept as
 * reported and the total is their sum.
 * @param usage - the agent's step or turn usage.
 * @param calls - model calls executed inside this sample (>= 1).
 * @param decodeMs - summed provider output streaming time in ms across the sample's model calls.
 * @returns DSH usage.
 */
export function toTokenUsage(usage, calls = 1, decodeMs) {
    if (usage === undefined)
        return undefined;
    const scale = Math.max(1, calls);
    const input = Math.max(0, Math.round((usage.inputTokens ?? 0) / scale));
    const cacheRead = Math.max(0, Math.round((usage.cachedReadTokens ?? 0) / scale));
    const cacheWrite = Math.max(0, Math.round((usage.cachedWriteTokens ?? 0) / scale));
    const output = Math.max(0, usage.outputTokens ?? 0);
    const reasoning = usage.thoughtTokens !== undefined && usage.thoughtTokens > 0
        ? Math.min(output, usage.thoughtTokens)
        : undefined;
    return {
        inputTokens: input,
        outputTokens: output,
        ...usage.cachedReadTokens !== undefined || cacheRead > 0 ? { cacheReadTokens: cacheRead } : {},
        ...cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {},
        ...reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {},
        ...decodeMs !== undefined && Number.isFinite(decodeMs) && decodeMs > 0 ? { decodeMs: Math.round(decodeMs) } : {},
        totalTokens: input + cacheRead + cacheWrite + output,
    };
}
/**
 * Stream one DSH step out of the running turn.
 * @param turn - the running ACP turn.
 * @param host - owner effects.
 * @param signal - DSH cancellation.
 * @yields DSH stream chunks ending with one finish chunk.
 */
export async function* pumpStep(turn, host, signal) {
    let index = 0;
    let open;
    const close = function* () {
        if (open === undefined)
            return;
        const block = open.type === 'text' ? { type: 'text', text: open.text } : { type: 'reasoning', text: open.text };
        yield { type: 'block-end', index: open.index, block };
        open = undefined;
    };
    const append = function* (type, text) {
        if (open?.type !== type) {
            yield* close();
            open = { index: index++, type, text: '' };
            yield { type: 'block-start', index: open.index, blockType: type };
        }
        open.text += text;
        yield type === 'text' ? { type: 'text-delta', index: open.index, text } : { type: 'reasoning-delta', index: open.index, text };
    };
    let sawStepThought = false;
    let heldZeroThoughtText = '';
    let emittedVisibleText = false;
    const holdZeroThought = host.holdZeroThoughtText === true;
    const flushHeldText = function* () {
        if (heldZeroThoughtText.length === 0)
            return;
        const text = heldZeroThoughtText;
        heldZeroThoughtText = '';
        turn.produced = true;
        emittedVisibleText = true;
        yield* append('text', text);
    };
    for (;;) {
        const hasVisibleOrHeldText = emittedVisibleText || heldZeroThoughtText.length > 0;
        const quietCommitMs = (turn.mirrorNativeTools
            && hasVisibleOrHeldText
            && turn.inFlightNativeTools.size === 0
            && !turn.hasUnsettledParkedCalls()
            && !turn.steerHandedOff
            && !turn.promptEnded
            && host.shouldCommitBackgroundWait?.() === true
            && host.backgroundQuietCommitMs !== undefined
            && host.backgroundQuietCommitMs > 0) ? host.backgroundQuietCommitMs : undefined;
        const ready = await turn.events.wait(signal, quietCommitMs);
        if (!ready) {
            if (signal?.aborted === true || quietCommitMs === undefined) {
                host.cancel();
                turn.abandon('The harness cancelled this request.');
                heldZeroThoughtText = '';
                yield* close();
                yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
                return;
            }
            const held = turn.recoverNoticeHold();
            if (held.length > 0) {
                if (holdZeroThought && !sawStepThought && !emittedVisibleText) {
                    heldZeroThoughtText += held;
                }
                else {
                    turn.produced = true;
                    emittedVisibleText = true;
                    yield* append('text', held);
                }
                continue;
            }
            if (turn.inFlightNativeTools.size > 0
                || turn.hasUnsettledParkedCalls()
                || turn.steerHandedOff
                || turn.promptEnded
                || turn.finished
                || turn.events.size > 0
                || host.shouldCommitBackgroundWait?.() !== true) {
                continue;
            }
            // A quiet checkpoint commits already-streamed prose too. Verify before
            // consuming this step's usage, otherwise the final check misses its sample.
            if (host.verifyEndTurn !== undefined) {
                const hadZeroThoughtHold = heldZeroThoughtText.length > 0 && !sawStepThought && !emittedVisibleText;
                const verdict = await host.verifyEndTurn(hadZeroThoughtHold);
                if (Boolean(signal?.aborted)) {
                    host.cancel();
                    turn.abandon('The harness cancelled this request.');
                    heldZeroThoughtText = '';
                    turn.finished = true;
                    yield* close();
                    yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
                    return;
                }
                if (verdict === 'degrade') {
                    heldZeroThoughtText = '';
                    turn.finished = true;
                    host.cancel();
                    yield* close();
                    throw degradedRouteError();
                }
            }
            if (turn.inFlightNativeTools.size > 0
                || turn.hasUnsettledParkedCalls()
                || turn.steerHandedOff
                || turn.promptEnded
                || turn.finished
                || turn.events.size > 0
                || host.shouldCommitBackgroundWait?.() !== true) {
                continue;
            }
            yield* flushHeldText();
            yield* close();
            // Re-check after yield boundaries in case ACP sent `end_turn` or new output while yielding.
            if (turn.events.size > 0 || turn.promptEnded || turn.finished || turn.steerHandedOff) {
                continue;
            }
            const waitCall = turn.createBackgroundWaitCall('Waiting for background subagent completion or incoming interjection');
            turn.pendingMirrorCalls.set(waitCall.id, waitCall);
            const blockIndex = index++;
            yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index: blockIndex, id: waitCall.id, name: NATIVE_MIRROR_TOOL_NAME, argumentsDelta: waitCall.argumentsJson };
            yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: waitCall.id, name: NATIVE_MIRROR_TOOL_NAME, arguments: waitCall.argumentsJson } };
            const stepSample = await host.consumeStepUsage?.({ final: false });
            if (stepSample !== undefined) {
                const usage = toTokenUsage(stepSample.usage, stepSample.calls, stepSample.decodeMs);
                if (usage !== undefined)
                    yield { type: 'usage', usage };
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
        }
        // onUpdate/park flush at the producer boundary. A queued thought may predate
        // a partial warning already in noticeHold; only a terminal event closes it here.
        const nextKind = turn.events.peek()?.kind;
        if (nextKind === 'done' || nextKind === 'error') {
            const held = turn.recoverNoticeHold();
            if (held.length > 0) {
                if (holdZeroThought && !sawStepThought && !emittedVisibleText) {
                    heldZeroThoughtText += held;
                }
                else {
                    turn.produced = true;
                    emittedVisibleText = true;
                    yield* append('text', held);
                }
            }
        }
        const event = turn.events.shift();
        switch (event.kind) {
            case 'thought':
                sawStepThought = true;
                turn.sawThought = true;
                yield* flushHeldText();
                yield* append('reasoning', event.text);
                break;
            case 'text':
                if (holdZeroThought && !sawStepThought && !emittedVisibleText) {
                    heldZeroThoughtText += event.text;
                }
                else {
                    turn.produced = true;
                    emittedVisibleText = true;
                    yield* append('text', event.text);
                }
                break;
            case 'park':
            case 'native-tool': {
                // When this turn is already yielding mid-turn to a pre-dispatched steer handoff,
                // skip emitting synthetic `agy_native` calls so Step 1 yields cleanly with `stop`
                // instead of leaking a synthetic mirror tool result into Step 2's handoff batch.
                if (event.kind === 'native-tool' && turn.steerHandedOff)
                    break;
                yield* flushHeldText();
                turn.produced = true;
                yield* close();
                const batch = [event];
                // Parallel calls of one model response arrive within a short window;
                // stop immediately if a thought/text/done event marks the next step.
                while (await turn.events.wait(signal, host.parkSettleMs)) {
                    const next = turn.events.peek();
                    if (next?.kind !== 'park' && next?.kind !== 'native-tool')
                        break;
                    turn.events.shift();
                    if (next.kind === 'native-tool' && turn.steerHandedOff)
                        continue;
                    batch.push(next);
                }
                // Re-filter after the `parkSettleMs` window in case a steer handoff armed
                // while waiting for sibling calls; real parked MCP calls still proceed.
                const effectiveBatch = turn.steerHandedOff
                    ? batch.filter(item => item.kind === 'park')
                    : batch;
                if (effectiveBatch.length === 0)
                    break;
                // Register the full batch before yielding any block so a steer arriving
                // between yields sees every call in the batch atomically.
                for (const item of effectiveBatch) {
                    if (item.kind === 'park')
                        turn.pendingCalls.set(item.call.id, item.call);
                    else
                        turn.pendingMirrorCalls.set(item.call.id, item.call);
                }
                for (const item of effectiveBatch) {
                    const blockIndex = index++;
                    if (item.kind === 'park') {
                        const call = item.call;
                        yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' };
                        yield { type: 'tool-call-delta', index: blockIndex, id: call.id, name: call.name, argumentsDelta: call.argumentsJson };
                        yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsJson } };
                    }
                    else {
                        const call = item.call;
                        yield { type: 'block-start', index: blockIndex, blockType: 'tool-call' };
                        yield { type: 'tool-call-delta', index: blockIndex, id: call.id, name: NATIVE_MIRROR_TOOL_NAME, argumentsDelta: call.argumentsJson };
                        yield { type: 'block-end', index: blockIndex, block: { type: 'tool-call', id: call.id, name: NATIVE_MIRROR_TOOL_NAME, arguments: call.argumentsJson } };
                    }
                }
                const stepSample = await host.consumeStepUsage?.({ final: false });
                if (stepSample !== undefined) {
                    const usage = toTokenUsage(stepSample.usage, stepSample.calls, stepSample.decodeMs);
                    if (usage !== undefined)
                        yield { type: 'usage', usage };
                }
                turn.toolSteps++;
                yield { type: 'finish', reason: { kind: 'tool-calls' } };
                return;
            }
            case 'done': {
                if (turn.agentFailure !== undefined) {
                    heldZeroThoughtText = '';
                    turn.finished = true;
                    yield* close();
                    throw turn.agentFailure;
                }
                const stop = event.result.stopReason;
                const steerYield = turn.steerHandedOff && signal?.aborted !== true;
                if (!steerYield && stop === 'max_tokens' && turn.continuations < host.maxContinuations) {
                    yield* flushHeldText();
                    turn.continuations++;
                    turn.promptEnded = false;
                    void host.continuePrompt().then(result => turn.pushDone(result), (error) => turn.pushError(error instanceof Error ? error : new Error(String(error))));
                    break;
                }
                if (!steerYield && stop === 'end_turn' && turn.pendingNativeDenials.length > 0) {
                    const denials = turn.pendingNativeDenials.splice(0);
                    const maxPermCont = host.maxPermissionContinuations ?? MAX_PERMISSION_CONTINUATIONS;
                    if (host.continueAfterPermissionDenial !== undefined && turn.permissionContinuations < maxPermCont) {
                        yield* flushHeldText();
                        turn.permissionContinuations++;
                        turn.promptEnded = false;
                        void host.continueAfterPermissionDenial(denials).then(result => turn.pushDone(result), (error) => turn.pushError(error instanceof Error ? error : new Error(String(error))));
                        break;
                    }
                }
                if (!steerYield && stop === 'end_turn' && turn.pendingSteerBlocks.length > 0) {
                    const extras = turn.pendingSteerBlocks.splice(0);
                    if (host.continueWithExtras !== undefined && turn.steerContinuations < MAX_STEER_CONTINUATIONS) {
                        yield* flushHeldText();
                        turn.steerContinuations++;
                        turn.promptEnded = false;
                        void host.continueWithExtras(extras).then(result => turn.pushDone(result), (error) => turn.pushError(error instanceof Error ? error : new Error(String(error))));
                        break;
                    }
                }
                if (!steerYield && stop === 'end_turn' && host.verifyEndTurn !== undefined) {
                    const hadZeroThoughtHold = !sawStepThought && heldZeroThoughtText.length > 0 && !emittedVisibleText;
                    if (await host.verifyEndTurn(hadZeroThoughtHold) === 'degrade') {
                        // The degraded answer is discarded: held text never reaches the
                        // transcript, and the step fails so the harness re-asks the same
                        // request. Reasoning already streamed stays.
                        heldZeroThoughtText = '';
                        turn.finished = true;
                        yield* close();
                        throw degradedRouteError();
                    }
                }
                yield* flushHeldText();
                if (!steerYield && stop === 'end_turn' && !turn.produced && turn.lastNativeDenial !== undefined) {
                    const d = turn.lastNativeDenial;
                    const fallback = `Operation refused by DSH sandbox policy (${d.sandboxMode}): ${d.tool} (${d.reason}).`;
                    turn.produced = true;
                    emittedVisibleText = true;
                    yield* append('text', fallback);
                }
                turn.finished = true;
                yield* close();
                const calls = turn.toolSteps + turn.continuations + turn.permissionContinuations + turn.steerContinuations + 1;
                host.recordUsage(event.result.usage, calls);
                const finalSample = await host.consumeStepUsage?.({ final: !steerYield });
                let usage;
                if (finalSample !== undefined) {
                    usage = toTokenUsage(finalSample.usage, finalSample.calls, finalSample.decodeMs);
                }
                else if (turn.emittedCalls > 0 && event.result.usage !== undefined) {
                    const total = event.result.usage;
                    const remInput = Math.max(0, (total.inputTokens ?? 0) - turn.emittedRaw.inputTokens);
                    const remOutput = Math.max(0, (total.outputTokens ?? 0) - turn.emittedRaw.outputTokens);
                    const remCacheRead = Math.max(0, (total.cachedReadTokens ?? 0) - turn.emittedRaw.cachedReadTokens);
                    const remCacheWrite = Math.max(0, (total.cachedWriteTokens ?? 0) - turn.emittedRaw.cachedWriteTokens);
                    const remThought = Math.max(0, (total.thoughtTokens ?? 0) - turn.emittedRaw.thoughtTokens);
                    const rem = {
                        inputTokens: remInput,
                        outputTokens: remOutput,
                        ...total.cachedReadTokens !== undefined ? { cachedReadTokens: remCacheRead } : {},
                        cachedWriteTokens: remCacheWrite,
                        thoughtTokens: remThought,
                        totalTokens: remInput + remCacheRead + remCacheWrite + remOutput,
                    };
                    const remCalls = Math.max(1, calls - turn.emittedCalls);
                    usage = toTokenUsage(rem, remCalls);
                }
                else {
                    usage = toTokenUsage(event.result.usage, calls);
                }
                if (usage !== undefined)
                    yield { type: 'usage', usage };
                if (steerYield && (stop === 'end_turn' || stop === 'cancelled')) {
                    yield { type: 'finish', reason: { kind: 'stop' } };
                    return;
                }
                if (stop === 'end_turn' && !turn.produced && turn.lastMcpDenial !== undefined) {
                    const d = turn.lastMcpDenial;
                    throw LlmError.fromFailure({
                        message: labeled('PERMISSION_DENIED', `Antigravity MCP tool call refused (${d.tool}: ${d.reason})`),
                        code: 'PERMISSION_DENIED',
                    });
                }
                if (stop === 'end_turn' && !turn.produced) {
                    throw new LlmError(labeled('EMPTY_RESPONSE', 'Antigravity ended the turn without visible output'), 'EMPTY_RESPONSE');
                }
                switch (stop) {
                    case 'end_turn':
                        yield { type: 'finish', reason: { kind: 'stop' } };
                        return;
                    case 'max_tokens':
                        yield { type: 'finish', reason: { kind: 'max-tokens' } };
                        return;
                    case 'cancelled':
                        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Antigravity cancelled the turn', code: 'ABORTED' } } };
                        return;
                    case 'refusal':
                        yield { type: 'finish', reason: { kind: 'error', failure: { message: labeled('REFUSAL', 'Antigravity refused the request'), code: 'REFUSAL' } } };
                        return;
                    default:
                        yield { type: 'finish', reason: { kind: 'error', failure: { message: `Antigravity stopped: ${stop}`, code: 'PROVIDER_ERROR' } } };
                        return;
                }
            }
            case 'error':
                turn.finished = true;
                yield* close();
                throw event.error;
        }
    }
}
/**
 * Notice returned to the agent when a DSH tool outlives the MCP call deadline.
 * @param call - the still-running call.
 * @returns MCP result instructing the agent to keep waiting.
 */
export function relayNotice(call) {
    return {
        content: [{
                type: 'text',
                text: `The harness is still running tool call ${call.id} (${call.name}). Call ${AGENT_TOOL_PREFIX}${AWAIT_TOOL_NAME} with {"call_id":"${call.id}"} now to receive its result. Do not repeat the original call and do not answer the user before the result arrives.`,
            }],
    };
}
