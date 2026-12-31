/**
 * Process, session, and conversation orchestration for the Antigravity ACP
 * provider. One `agy acp` front serves every conversation; each DSH session
 * (and each auxiliary purpose within it) owns one ACP session whose history
 * advances incrementally, so subagents and the main conversation run
 * concurrently without sharing a turn.
 * @module dsh-llm-antigravity-acp/runtime
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { freemem, homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { AcpProcess } from "./acp-process.js";
import { applyModelAndEffort, detachBridge, freshReanswer, historyPrefixIntact, isForegroundSteerMessage, isOwnMessage, MAIN_PURPOSE, mountBridge, pendingInput, permissionState, planPrompt, } from "./acp-session.js";
import { AccountPool, accountEnv, accountProfileOf, accountVisibleModels, buildLayouts, ensureLayout, familyForModel, loginCommand, pluginHome, proxyUrlFromEnv, readAccountAuthIdentity, readAccountEmail, SYSTEM_ACCOUNT_ID, TRANSIENT_COOLDOWN_MS, } from "./accounts.js";
import { ModelCatalog, intersectVisible, isListedModel, nearestEffort } from "./catalog.js";
import { asDegradeAction, asEffort, asEngineMode, asQuotaSource, asQuotaSwitchThreshold, asWeeklyWarmupGroups, current, DEFAULT_QUOTA_SWITCH_THRESHOLD, DEFAULT_WEEKLY_WARMUP_GROUPS, EFFORTS } from "./config.js";
import { AcpTurn, AWAIT_TOOL, AWAIT_TOOL_NAME, CALL_TOOL, CALL_TOOL_NAME, degradedRouteError, INVALID_ARGUMENT_NOTICE, isModelCapacityFailure, isReanswerFailure, pumpStep, relayNotice } from "./conversation.js";
import { ASK_USER_QUESTION_TOOL, buildAskUserQuestionArgs, elicitationResultFromToolOutcome, isTimedAskUserQuestionSchema, normalizeAskUserQuestionArgs, parseElicitationForm, } from "./elicitation.js";
import { AuthRejectedError, inspectCloudCodeAccount, readSubscriptionPlan, sendCloudCodeWarmupPing, VerificationRequiredError, } from "./cloudcode.js";
import { COMPACT_ENV, ContextProbe, officialWindow } from "./context-window.js";
import { hasFileSession, loginFiles } from "./credential-files.js";
import { forgetCachedPlan, readCachedPlan, writeCachedPlan } from "./plan-cache.js";
import { AGENT_TOOL_PREFIX, formatUnavailableImagePlaceholder, inputPrompt, LOCKED_REPLAY_BUDGET_BYTES, prepareNativeRequest, renderFullToolContracts, renderTranscript, replayPrompt, splitSystem, UNLOCKED_REPLAY_BUDGET_BYTES, } from "./history.js";
import { labeled } from "./labels.js";
import { JsonRpcClosedError, JsonRpcRemoteError } from "./jsonrpc.js";
import { McpBridge } from "./mcp-bridge.js";
import { hasNativeMirrorTool, NATIVE_MIRROR_TOOL_NAME } from "./native-mirror.js";
import { agyAtLeast, BRIDGE_AGENT, GPT_OSS_CONTEXT_WINDOW, LOCKED_CONTEXT_WINDOW, loginArgs, readVersion, resolveAgyBinary, syncBridgeAgent, syncOAuthToken, UNLOCKED_CONTEXT_WINDOW, } from "./preflight.js";
import { blockingExhaustedBucket, effectiveRemainingFraction, groupKindOf, QUOTA_EXHAUSTED_FRACTION, QuotaReader, resolveModelQuota } from "./quota.js";
import { AUTO_WARMUP_SCAN_INTERVAL_MS, AUTO_WARMUP_STEP_DELAY_MS, AUTO_WARMUP_STEP_JITTER_MS, collectWeeklyWarmupBuckets, MANUAL_WARMUP_ACCOUNT_CONCURRENCY, MANUAL_WARMUP_BUCKET_DELAY_MS, pendingWeeklyWarmupFamilies, pickWarmupModelForGroup, WARMUP_POST_REFRESH_DELAY_MS, warmupAccountKey, WarmupHistoryStore, } from "./warmup.js";
import { RouteHealth } from "./route-health.js";
import { RunFingerprintCache } from "./run-fingerprint.js";
import { SessionStore } from "./session-store.js";
import { newSlot, rebaseSlot, slotDeniesModel, slotDisablesModel } from "./slots.js";
import { answerPermission as decidePermission, boundBridgeContent, consumeToolDelta, filterToolsForEngineMode, MAX_EAGER_BRIDGE_TOOL_BYTES, nativeReplayRisk, resolveActiveToolSchemas, toBridgeTools, } from "./tool-bridge.js";
import { hasGenMetadata, isGemini4Flagship, peekMaxGenMetadataIdx, peekMaxModelStepIdx, readGenUsageAfter, readModelStepTail, readModelStepsAfter, sessionDbPath, } from "./usage-db.js";
import { delay, digest, KeyedMutex } from "./util.js";
// The tool-bridge helpers stay importable from this module for existing consumers.
export { boundBridgeContent, boundBridgeToolText, compactBridgeTool, consumeToolDelta, filterToolsForEngineMode, MAX_BRIDGE_RESULT_BYTES, MAX_EAGER_BRIDGE_TOOL_BYTES, NATIVE_OVERLAPPING_DSH_TOOLS, resolveActiveToolSchemas, } from "./tool-bridge.js";
/** Parked calls answer with a still-running notice before Gemini cache TTL expiry and agy's 180-second MCP deadline. */
export const DEFAULT_RELAY_AFTER_MS = 85_000;
/** Short burst-coalesce window before forwarding `next-step` steer/inject messages mid-turn. */
export const DEFAULT_STEER_COALESCE_MS = 150;
/** Quiet window after the latest visible prose chunk before assuming the turn is waiting (e.g. on a subagent) rather than finishing a sentence. */
const DEFAULT_STEER_PROSE_QUIET_MS = 1_500;
/** Silence duration after visible prose before committing a background-subagent wait checkpoint (`agy_native(wait_background)`). */
export const DEFAULT_BACKGROUND_QUIET_COMMIT_MS = 2_500;
/** Safety TTL for an unclaimed mid-turn steer handoff if DSH never opens the next step. */
const DEFAULT_STEER_HANDOFF_ORPHAN_MS = 60_000;
const DEFAULT_SUBAGENT_SESSION_TTL_MS = 45_000;
const DEFAULT_IDLE_PROCESS_TTL_MS = 180_000;
const SWEEP_INTERVAL_MS = 15_000;
const LOW_MEMORY_BYTES = 1.5 * 1024 * 1024 * 1024;
const LOW_MEMORY_IDLE_TTL_MS = 60_000;
const WARMUP_ACP_CONCURRENCY = 3;
/** Preserve the original failure for scheduling while forbidding automatic replay. */
class InterruptedNativeAction extends Error {
    failure;
    constructor(failure) {
        super(failure.message, { cause: failure });
        this.failure = failure;
    }
}
/** A mirror counts only after both ACP completion and a successful DSH tool result. */
function nativeActionUnconfirmed(conv, turn, messages) {
    const actions = new Set(turn.nativeActions);
    for (const [id, call] of conv.reportedToolCalls) {
        if (nativeReplayRisk(call))
            actions.add(id);
    }
    if (actions.size === 0)
        return false;
    const recorded = new Set();
    for (const message of messages) {
        if (message.role === 'tool' && !message.isError)
            recorded.add(message.toolCallId);
    }
    for (const id of actions) {
        const mirrorId = turn.completedMirrors.get(id);
        if (mirrorId === undefined || !recorded.has(mirrorId))
            return true;
    }
    return false;
}
/** Only a fresh session with a different tool set can repair a failed discovery exchange. */
function canRebuildDiscovery(conv, turn, messages) {
    if (conv.purpose !== MAIN_PURPOSE || !conv.dshSessionId || turn.calls.size === 0 || turn.pendingCalls.size > 0)
        return false;
    if (turn.hasAnswerText || turn.abandoned || turn.pendingMirrorCalls.size > 0 || turn.hasUnsettledParkedCalls())
        return false;
    if (conv.backgroundSubagentActive || conv.steerHandoff || conv.steerDispatching || conv.pendingSteerMessages.length > 0)
        return false;
    if (turn.nativeActions.size > 0 || [...conv.reportedToolCalls.values()].some(nativeReplayRisk))
        return false;
    if (![...conv.toolNames].some(name => !conv.advertisedToolNames.has(name)))
        return false;
    const completed = new Set(messages.flatMap(m => m.role === 'tool' && !m.isError ? [m.toolCallId] : []));
    return [...turn.calls.values()].every(call => call.name === 'tool_list' && completed.has(call.id));
}
function availableMemoryBytes() {
    // On macOS and Linux, `os.freemem()` excludes reclaimable page cache; prefer
    // `process.availableMemory()` so healthy hosts do not drop into 60s eviction.
    const available = typeof process.availableMemory === 'function' ? process.availableMemory() : 0;
    return available > 0 ? available : freemem();
}
/** Automatic re-answers granted for one identical request before a degraded answer is delivered as it is. Matches the harness request-retry budget so the plugin never gives up while DSH would still retry. */
const MAX_REANSWERS_PER_REQUEST = 4;
/**
 * Automatic re-answers granted across every step of one user turn (the steps
 * that answer the same latest user message). Without it each tool step is a new
 * request and would get a fresh per-request budget, so one user turn could be
 * refused and re-rolled dozens of times.
 */
const MAX_REANSWERS_PER_USER_TURN = 4;
/**
 * Re-answers that stay in the same ACP session before the next one is forced into a
 * fresh session. The fallback pool's block-quantized prefix cache keeps matching a
 * warm session's prefix, so a reroll that already failed once rarely escapes in place.
 */
const SAME_SESSION_REANSWERS = 2;
/**
 * How long a completed account-email pass stays usable. One pass spawns a
 * `security find-generic-password` per account on macOS, so the account panel
 * reuses a recent pass instead of paying that again on every poll.
 */
const EMAIL_REFRESH_TTL_MS = 60_000;
/** How long a failed plan lookup waits before `loadCodeAssist` is tried again. */
const PLAN_LOOKUP_RETRY_MS = 10 * 60_000;
/** ACP `clientInfo.name` in `bridge` mode, matching the official Antigravity client identity. */
const ACP_CLIENT_NAME = 'antigravity';
/** ACP `clientInfo.name` in `native` mode, identifying DeepSeek Harness directly. */
export const NATIVE_ACP_CLIENT_NAME = 'deepseek-harness';
/** ACP `clientInfo.version` when `agy --version` reports no semver. */
const FALLBACK_ACP_CLIENT_VERSION = '1.5.5';
/** Failure text of a provider whose account list is empty, which only the settings page can fix. */
const NO_ACCOUNT_MESSAGE = '没有可用的 Antigravity 账号，请在设置页添加账号或使用本机登录。';
const CONTINUE_PROMPT = 'Continue exactly where your previous output stopped. Do not repeat any earlier text.';
const REROLL_CONTINUATION_PROMPT = '[HARNESS_NOTICE] Your previous attempt was discarded before reaching the user because upstream routed it to a degraded fallback node without executing any tools. Disregard any prior unexecuted draft, inspect the full context and workspace with your tools as needed, and complete my latest request above from scratch.';
/** Owner of the ACP processes, the MCP bridge, and every conversation. */
export class AntigravityRuntime {
    host;
    bridge;
    catalog;
    quota;
    /** Gemini home of the account that owns the shared model catalog. */
    primaryHome;
    sessions;
    pool;
    slots = new Map();
    logins = new Map();
    binary;
    lastError;
    lastAccount;
    conversations = new Map();
    tenants = new Map();
    /** Per-turn call-id tags already issued or observed in history; keeps `<rootCallId>:ptc:<n>` unique session-wide. */
    usedTurnTags = new Set();
    mutex = new KeyedMutex();
    /** Serializes capacity checks and session creation so concurrent requests cannot overshoot maxLiveSessions. */
    capacityMutex = new KeyedMutex();
    /** Serializes pre-execution `gen_metadata` checks for parallel tool calls within the same conversation. */
    gateMutex = new KeyedMutex();
    /** Re-answer budget of each conversation's current user turn; survives ACP session replacement. */
    turnBudgets = new WeakMap();
    fingerprints = new RunFingerprintCache();
    sweeper;
    lastTurn;
    overrides = {};
    emailRefreshTasks = new Set();
    quotaRefreshTasks = new Set();
    quotaRefreshInFlight = new Set();
    quotaSweepAt = 0;
    warmupHistory;
    warmupUnhealthyHosts = new Map();
    warmupAbort = new AbortController();
    quotaWarmupTasks = new Set();
    accountAutoWarmupInFlight = new Set();
    autoWarmupInFlight;
    manualWarmupCount = 0;
    weeklyWarmupSweepAt = 0;
    lastQuotaWarmup;
    /** Shared account-email pass, so concurrent callers pay for at most one round trip. */
    emailRefreshInFlight;
    /** Completion time of the last account-email pass; `0` forces the next call. */
    emailRefreshAt = 0;
    /** One in-flight `loadCodeAssist` plan lookup per account. */
    planReads = new Map();
    /** Earliest time a failed plan lookup may run again, keyed by account id. */
    planRetryAt = new Map();
    /** Shared in-flight unparameterized `warmup()` pass so concurrent callers join instead of spawning duplicate ACP processes. */
    warmupInFlight;
    contextProbe;
    frontWindows = new WeakMap();
    disposed = false;
    disposing;
    /** @param host - host services. */
    constructor(host) {
        this.host = host;
        this.contextProbe = new ContextProbe(host.config, host.runCommand);
        const layouts = this.resolveLayouts(host.config);
        this.pool = new AccountPool(layouts);
        for (const layout of layouts) {
            this.slots.set(layout.id, newSlot(layout));
        }
        // The plugin's own data (session index, catalog cache) lives in the primary
        // account's directory when there is one. A provider with no account at all
        // keeps it under the plugin home, so a list the user emptied still boots and
        // can gain an account from the settings page afterwards.
        this.primaryHome = (this.pool.get(SYSTEM_ACCOUNT_ID) ?? layouts[0])?.geminiDir ?? pluginHome(host.config.home);
        const historyPath = host.warmupHistoryPath !== undefined
            ? (host.warmupHistoryPath.length > 0 ? host.warmupHistoryPath : undefined)
            : join(pluginHome(host.config.home), 'warmup-history.json');
        this.warmupHistory = new WarmupHistoryStore(historyPath);
        this.sessions = new SessionStore(join(this.primaryHome, 'session-index.json'));
        this.catalog = new ModelCatalog(join(this.primaryHome, 'catalog.json'));
        this.catalog.applyVisibility(this.providerVisible());
        for (const slot of this.slots.values()) {
            this.hydrateSlotFromCache(slot);
        }
        this.recomputeUnionCatalog();
        this.bridge = new McpBridge({
            listTools: tenantKey => this.listTools(tenantKey),
            callTool: request => this.callTool(request),
            authorize: (tenantKey, bearerToken) => this.authorizeTenant(tenantKey, bearerToken),
        }, { keepAliveMs: host.config.keepAliveMs, log: message => host.log.info(message) });
        this.quota = new QuotaReader(() => this.binary, host.runCommand, host.config.quotaTtlMs, host.cloudCodeTransport, () => this.quotaSource(), () => this.contextProbe.current?.version);
        this.trackEmailRefresh();
        this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
        this.sweeper.unref?.();
    }
    /**
     * Record the binding of one conversation so a later process can resume it.
     * Only a main conversation that is clean and fully identified is durable.
     * @param conv - the conversation to record.
     */
    persistConversation(conv) {
        if (conv.purpose !== MAIN_PURPOSE
            || conv.dshSessionId === undefined
            || conv.key.startsWith('anon-')
            || conv.sessionId === undefined
            || conv.accountId === undefined
            || conv.systemHash === undefined
            || conv.knownIds === undefined
            || conv.dirty) {
            return;
        }
        this.sessions.save(conv.dshSessionId, {
            acpSessionId: conv.sessionId,
            accountId: conv.accountId,
            engineMode: conv.engineMode ?? this.engineMode(),
            promptCloak: conv.promptCloak ?? (conv.engineMode === 'native' ? false : true),
            ...(conv.sessionCwd !== undefined ? { sessionCwd: conv.sessionCwd } : {}),
            systemHash: conv.systemHash,
            knownIds: [...conv.knownIds],
            advertisedTools: conv.advertisedTools.map(t => ({ ...t })),
            knownTools: [...conv.knownTools.entries()],
            issuedIds: [...conv.issuedIds],
        });
    }
    /**
     * Build the account layouts, degrading to the machine account when the
     * declared list is malformed: one bad entry must not take the provider down.
     */
    resolveLayouts(config) {
        const accounts = this.overrides.accounts ?? current(config.accounts) ?? [];
        try {
            return buildLayouts({ home: config.home, accounts });
        }
        catch (error) {
            this.host.log.warn(`antigravity-acp: ${error instanceof Error ? error.message : String(error)}; falling back to the machine account only`);
            return buildLayouts({
                home: config.home,
                accounts: [{ id: SYSTEM_ACCOUNT_ID, displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [] }],
            });
        }
    }
    /** Configured context window (0 = auto). */
    configuredContextWindow() {
        return this.overrides.contextWindow ?? current(this.host.config.contextWindow);
    }
    /** Read-only metadata probe. A missing executable must not hide the model picker. */
    async prepareContext() {
        if (this.disposed || !this.pool.list().some(layout => layout.enabled))
            return;
        await this.contextProbe.inspect('metadata').catch(() => undefined);
    }
    accountWindow(layout, capacity = UNLOCKED_CONTEXT_WINDOW) {
        const env = layout.env[COMPACT_ENV] ?? process.env[COMPACT_ENV];
        const target = this.contextProbe.current?.unlock?.status === 'official'
            ? officialWindow(this.configuredContextWindow(), env, capacity)
            : this.contextWindow();
        return Math.min(this.contextWindow(), target, layout.contextWindow || target, capacity);
    }
    /** Global policy before account, model and live-process constraints. */
    contextWindow() {
        const configured = this.configuredContextWindow();
        const source = this.contextProbe.current?.unlock?.status;
        if (source === 'official')
            return officialWindow(configured, process.env[COMPACT_ENV]);
        if (source === 'unlocked')
            return configured || UNLOCKED_CONTEXT_WINDOW;
        return Math.min(configured || LOCKED_CONTEXT_WINDOW, LOCKED_CONTEXT_WINDOW);
    }
    /** Safe across failover: an eligible account or its advertised model can only narrow the window. */
    contextWindowFor(model) {
        return this.modelWindow(model).limit;
    }
    modelWindow(model) {
        // Antigravity's documented Helium window differs from the Gemini API raw capacity.
        const modelLimit = model.startsWith('gpt-oss') ? GPT_OSS_CONTEXT_WINDOW
            : /^gemini-helium(?:-|$)/.test(model) ? 512_000 : UNLOCKED_CONTEXT_WINDOW;
        const capacity = Math.min(this.catalog.maxTokensFor(model) || UNLOCKED_CONTEXT_WINDOW, modelLimit);
        const global = this.contextWindow();
        let limit = Math.min(capacity, global);
        let reason = limit < global ? 'model' : 'global';
        for (const slot of this.slots.values()) {
            const { layout, process: proc } = slot;
            if (!layout.enabled || !this.servesModel(layout.id, model) || slotDeniesModel(slot, model))
                continue;
            const max = Math.min(capacity, slot.maxTokensByModel?.[model] || capacity);
            const account = this.accountWindow(layout, max);
            if (account < limit) {
                limit = account;
                reason = max === limit ? 'model' : 'account';
            }
            // A change of env must wait for a parked tool/active turn on the same front.
            const running = proc && this.frontWindows.get(proc);
            if (running && running.limit < limit && this.frontBusy(slot)) {
                limit = running.limit;
                reason = 'busy';
            }
        }
        return { limit, reason };
    }
    /**
     * Effort one family will actually run at: the nearest offered effort, or the
     * one baked into a fixed-variant id such as `gpt-oss-120b-medium`.
     * @param model - family id.
     * @param requested - effort the caller asked for.
     * @returns the effort to apply.
     */
    effectiveEffort(model, requested) {
        const offered = this.catalog.effortsFor(model);
        if (offered.length > 0)
            return nearestEffort(requested, offered);
        return this.catalog.fixedEffort(model) ?? requested;
    }
    /** Default effort. */
    defaultEffort() {
        return this.overrides.defaultEffort ?? current(this.host.config.defaultEffort);
    }
    /** Current provider alias; never used as a route id. */
    displayName() {
        return (this.overrides.displayName ?? current(this.host.config.displayName) ?? '').trim() || 'Antigravity';
    }
    /** Saved aliases include temporarily undiscovered models. */
    modelDisplayNames() {
        return { ...(this.overrides.modelDisplayNames ?? current(this.host.config.modelDisplayNames) ?? {}) };
    }
    /** Resolve a presentation label without mutating the canonical catalog. */
    modelDisplayName(id, fallback) {
        const names = this.overrides.modelDisplayNames ?? current(this.host.config.modelDisplayNames) ?? {};
        return Object.hasOwn(names, id) && names[id]?.trim() ? names[id].trim() : fallback;
    }
    /** Maximum automatic long-decode continuations. */
    longDecodeContinuations() {
        return this.overrides.longDecodeContinuations ?? current(this.host.config.longDecodeContinuations);
    }
    /**
     * Active ACP agent engine mode: the settings-card override, then the volatile
     * config field, then `native`.
     * @returns the active engine mode.
     */
    engineMode() {
        return this.overrides.engineMode
            ?? asEngineMode(current(this.host.config.engineMode))
            ?? 'native';
    }
    /**
     * Configured `bridge`-mode prompt-cloaking preference: the settings-card
     * override, then the volatile config field, then `true`.
     * @returns true when `bridge` mode should cloak outgoing prompts and tool descriptions.
     */
    promptCloak() {
        const raw = this.overrides.promptCloak ?? current(this.host.config.promptCloak);
        return typeof raw === 'boolean' ? raw : true;
    }
    /**
     * Effective prompt-cloaking state for `mode`: active only in `bridge` mode
     * when {@link promptCloak} is enabled; always `false` in `native` mode.
     */
    effectivePromptCloak(mode = this.engineMode()) {
        return mode === 'bridge' && this.promptCloak();
    }
    /**
     * Per-family `fast_decode` ceilings from the volatile config field, read on
     * every verdict so a profile edit applies to the next step.
     * @returns the configured ceilings; families left out use the defaults.
     */
    fastDecodeWallTps() {
        const raw = current(this.host.config.fastDecodeWallTps);
        return raw !== null && typeof raw === 'object' ? raw : {};
    }
    /**
     * How plan quota is queried: the settings-card override, then the volatile
     * config field, then `cli`.
     * @returns the active quota query source (`'cli'` or `'cloudcode'`).
     */
    quotaSource() {
        return this.overrides.quotaSource
            ?? asQuotaSource(current(this.host.config.quotaSource))
            ?? 'cli';
    }
    /**
     * Proactive low-quota rotation threshold in percent (`0..50`).
     * Accounts whose active weekly or 5-hour window falls to or below this
     * percentage are rotated off when another healthier account can serve.
     * @returns threshold percent (`0` switches only on hard 0% exhaustion).
     */
    quotaSwitchThreshold() {
        return this.overrides.quotaSwitchThreshold
            ?? asQuotaSwitchThreshold(current(this.host.config.quotaSwitchThreshold))
            ?? DEFAULT_QUOTA_SWITCH_THRESHOLD;
    }
    /** Whether automatic 7-day weekly quota warmup is enabled. */
    weeklyWarmup() {
        const raw = this.overrides.weeklyWarmup ?? current(this.host.config.weeklyWarmup);
        return raw === true;
    }
    /** Quota groups included in 7-day weekly quota warmup. */
    weeklyWarmupGroups() {
        const raw = this.overrides.weeklyWarmupGroups ?? current(this.host.config.weeklyWarmupGroups);
        return asWeeklyWarmupGroups(raw) ?? [...DEFAULT_WEEKLY_WARMUP_GROUPS];
    }
    /** Provider-level model allowlist; empty offers every advertised family. */
    providerVisible() {
        return accountVisibleModels(this.overrides.visibleModels ?? current(this.host.config.visibleModels));
    }
    /**
     * Model ids one account may serve.
     * @param accountId - account key, or undefined for the provider ceiling.
     * @returns the effective ids; empty means every advertised family.
     */
    effectiveVisible(accountId) {
        const provider = this.providerVisible();
        if (accountId === undefined)
            return provider;
        const layout = this.slots.get(accountId)?.layout;
        if (layout === undefined)
            return provider;
        return intersectVisible(provider, accountVisibleModels(layout.visibleModels));
    }
    /**
     * Whether an account may serve one family.
     * @param accountId - account key, or undefined for the provider ceiling.
     * @param model - family id.
     * @returns true when the provider and the account both offer it.
     */
    servesModel(accountId, model) {
        const provider = this.providerVisible();
        if (!isListedModel(model, provider))
            return false;
        if (accountId === undefined)
            return true;
        const layout = this.slots.get(accountId)?.layout;
        if (layout === undefined)
            return true;
        return isListedModel(model, accountVisibleModels(layout.visibleModels));
    }
    /**
     * Apply live runtime settings immediately and notify catalog observers.
     * @param patch - updated fields.
     * @returns updated status.
     */
    configure(patch) {
        const prevEngineMode = this.engineMode();
        const prevEffectiveCloak = this.effectivePromptCloak(prevEngineMode);
        const prevQuotaSource = this.quotaSource();
        const prevWeeklyWarmup = this.weeklyWarmup();
        const next = { ...patch };
        if (next.visibleModels !== undefined)
            next.visibleModels = accountVisibleModels(next.visibleModels);
        let accounts = next.accounts;
        if (accounts !== undefined) {
            const declared = accounts;
            // Re-resolve through the layouts so auto-assigned ids and normalized
            // remarks are what gets stored, and the machine entry keeps `system`.
            accounts = buildLayouts({ home: this.host.config.home, accounts: declared }).map((layout, index) => accountProfileOf(layout, layout.system ? declared[index]?.displayName : undefined));
        }
        this.overrides = { ...this.overrides, ...next, ...accounts !== undefined ? { accounts } : {} };
        const nextEngineMode = this.engineMode();
        if (prevEngineMode !== nextEngineMode)
            this.applyEngineModeChange(nextEngineMode);
        const nextEffectiveCloak = this.effectivePromptCloak(nextEngineMode);
        if (prevEffectiveCloak !== nextEffectiveCloak)
            this.applyPromptCloakChange(nextEffectiveCloak);
        const nextQuotaSource = this.quotaSource();
        if (prevQuotaSource !== nextQuotaSource) {
            this.quota.clear();
            if (nextQuotaSource === 'cli') {
                for (const slot of this.slots.values())
                    this.rememberPlan(slot);
            }
            this.trackEmailRefresh(true);
        }
        if (next.accounts !== undefined)
            this.applyAccounts();
        if (next.visibleModels !== undefined)
            this.catalog.applyVisibility(this.providerVisible());
        if (!prevWeeklyWarmup && this.weeklyWarmup()) {
            this.weeklyWarmupSweepAt = 0;
            this.scheduleAutoWeeklyWarmup();
        }
        this.notifyModelsChanged();
        return this.status();
    }
    notifyModelsChanged() {
        if (!this.disposed)
            this.host.onModelsChanged();
    }
    applyEngineModeChange(nextMode) {
        for (const conv of this.conversations.values()) {
            if (conv.engineMode !== undefined && conv.engineMode !== nextMode) {
                this.dropTurn(conv, 'Antigravity engine mode changed; restarting ACP session.');
                void this.resetSession(conv);
            }
        }
        for (const slot of this.slots.values()) {
            if (slot.process !== undefined || slot.starting !== undefined || (slot.engineMode !== undefined && slot.engineMode !== nextMode)) {
                this.stopSlotProcess(slot, 'Antigravity engine mode changed; restarting ACP front.');
            }
        }
    }
    applyPromptCloakChange(nextCloak) {
        for (const conv of this.conversations.values()) {
            if (conv.promptCloak !== undefined && conv.promptCloak !== nextCloak) {
                this.dropTurn(conv, 'Antigravity prompt cloaking changed; restarting ACP session.');
                void this.resetSession(conv);
            }
        }
    }
    stopSlotProcess(slot, reason) {
        const proc = slot.process;
        for (const conv of this.conversations.values()) {
            if (conv.accountId === slot.layout.id || (proc !== undefined && conv.process === proc)) {
                this.dropTurn(conv, reason);
                void this.resetSession(conv);
            }
        }
        slot.process = undefined;
        slot.starting = undefined;
        slot.engineMode = undefined;
        slot.frontCwd = undefined;
        slot.state = 'idle';
        slot.error = undefined;
        proc?.stop();
    }
    applyAccounts() {
        const layouts = this.resolveLayouts(this.host.config);
        this.pool.sync(layouts);
        const live = new Set(layouts.map(layout => layout.id));
        for (const [id, slot] of [...this.slots]) {
            if (live.has(id))
                continue;
            for (const conv of this.conversations.values()) {
                if (conv.accountId !== id)
                    continue;
                this.dropTurn(conv, 'The account serving this conversation was removed.');
                void this.resetSession(conv);
                conv.accountId = undefined;
            }
            slot.process?.stop();
            this.slots.delete(id);
        }
        for (const layout of layouts) {
            const slot = this.slots.get(layout.id);
            if (slot === undefined) {
                const created = newSlot(layout);
                this.hydrateSlotFromCache(created);
                this.slots.set(layout.id, created);
                continue;
            }
            const previousEnv = slot.env;
            if (rebaseSlot(slot, layout) && slot.process !== undefined) {
                // Compaction-only changes are picked up on the next idle front. Preserve
                // active tools, but keep immediate isolation for all other env changes.
                const keys = new Set([...Object.keys(previousEnv), ...Object.keys(slot.env)]);
                if (this.contextProbe.current?.unlock?.status === 'official'
                    && [...keys].every(key => key === COMPACT_ENV || previousEnv[key] === slot.env[key]))
                    continue;
                this.stopSlotProcess(slot, 'Account environment changed; restarting ACP front.');
            }
        }
        this.quota.clear();
        this.catalog.pruneAccounts(new Set(this.slots.keys()));
        this.recomputeUnionCatalog();
        this.trackEmailRefresh(true);
    }
    hydrateSlotFromCache(slot) {
        const cached = this.catalog.accountInventory(slot.layout.id);
        if (cached === undefined || cached.models.length === 0)
            return;
        slot.availableModels = cached.models.map(m => ({ ...m }));
        if (cached.effortsByModel !== undefined) {
            slot.effortsByModel = Object.fromEntries(Object.entries(cached.effortsByModel).map(([id, list]) => [id, [...list]]));
        }
        if (cached.maxTokensByModel !== undefined) {
            slot.maxTokensByModel = { ...cached.maxTokensByModel };
        }
    }
    syncSlotCatalogCache(slot) {
        if (slot.availableModels === undefined || slot.availableModels.length === 0)
            return;
        this.catalog.setAccountInventory(slot.layout.id, {
            models: slot.availableModels,
            ...(slot.effortsByModel !== undefined ? { effortsByModel: slot.effortsByModel } : {}),
            ...(slot.maxTokensByModel !== undefined ? { maxTokensByModel: slot.maxTokensByModel } : {}),
        });
    }
    clearSlotAuthState(slot, options = {}) {
        if (options.keepEmail !== true)
            slot.email = undefined;
        slot.subscriptionTier = undefined;
        slot.subscriptionName = undefined;
        slot.verification = undefined;
        slot.relogin = undefined;
        slot.availableModels = undefined;
        slot.rawModelIds = undefined;
        slot.projectId = undefined;
        slot.consumerTrack = undefined;
        slot.catalogObserved = false;
        slot.effortsByModel = undefined;
        slot.maxTokensByModel = undefined;
        slot.disabledModels = undefined;
        forgetCachedPlan(slot.layout.geminiDir);
        this.planRetryAt.delete(slot.layout.id);
        const forgot = this.catalog.forgetAccount(slot.layout.id);
        const recomputed = this.recomputeUnionCatalog();
        return forgot || recomputed;
    }
    /**
     * Start an account-email pass without awaiting it, keeping the promise owned
     * by the runtime so disposal can settle it.
     * @param force - start a new pass even when the cached one is still fresh.
     */
    trackEmailRefresh(force = false) {
        if (this.disposed)
            return;
        const task = this.refreshAccountEmails({ force }).catch(() => undefined).finally(() => {
            this.emailRefreshTasks.delete(task);
        });
        this.emailRefreshTasks.add(task);
    }
    applyQuotaToSlot(slot, snapshot) {
        if (snapshot.subscriptionTier !== undefined) {
            slot.subscriptionTier = snapshot.subscriptionTier;
            if (snapshot.subscriptionName !== undefined)
                slot.subscriptionName = snapshot.subscriptionName;
            writeCachedPlan(slot.layout.geminiDir, {
                subscriptionTier: snapshot.subscriptionTier,
                ...(snapshot.subscriptionName !== undefined ? { subscriptionName: snapshot.subscriptionName } : {}),
            });
        }
        else if (snapshot.subscriptionName !== undefined) {
            slot.subscriptionName = snapshot.subscriptionName;
        }
        if (snapshot.disabledModels !== undefined)
            slot.disabledModels = [...snapshot.disabledModels];
        if (snapshot.rawModelIds !== undefined && snapshot.rawModelIds.length > 0)
            slot.rawModelIds = [...snapshot.rawModelIds];
        if (snapshot.projectId !== undefined)
            slot.projectId = snapshot.projectId;
        if (snapshot.consumerTrack !== undefined)
            slot.consumerTrack = snapshot.consumerTrack;
        if (snapshot.effortsByModel !== undefined)
            slot.effortsByModel = { ...snapshot.effortsByModel };
        if (snapshot.maxTokensByModel !== undefined)
            slot.maxTokensByModel = { ...snapshot.maxTokensByModel };
        if (snapshot.availableModels !== undefined && snapshot.availableModels.length > 0) {
            slot.availableModels = snapshot.availableModels.map(m => ({ ...m }));
            slot.catalogObserved = true;
            this.syncSlotCatalogCache(slot);
        }
        const now = Date.now();
        for (const group of snapshot.groups) {
            const kind = groupKindOf(group);
            const key = kind === 'argon'
                ? 'argon'
                : (kind === 'claude' ? 'claude' : 'gemini');
            const blocked = blockingExhaustedBucket(group, now, QUOTA_EXHAUSTED_FRACTION);
            if (blocked !== undefined) {
                const windowTag = blocked.kind === 'weekly' ? 'weekly' : (blocked.bucket.window || '5h');
                const reason = `${group.name || key} ${windowTag} quota exhausted`;
                const hasReset = blocked.bucket.resetTime.trim().length > 0;
                if (hasReset || this.pool.cooldownMs(slot.layout.id, key, now) === 0) {
                    this.pool.exhaustFor(slot.layout.id, key, hasReset ? blocked.bucket.resetTime : undefined, reason);
                }
                if (key === 'claude' && (hasReset || this.pool.cooldownMs(slot.layout.id, 'gpt-oss', now) === 0)) {
                    this.pool.exhaustFor(slot.layout.id, 'gpt-oss', hasReset ? blocked.bucket.resetTime : undefined, reason);
                }
            }
            else {
                const existingReason = this.pool.cooldownReason(slot.layout.id, key, now);
                if (existingReason !== undefined && existingReason.endsWith('quota exhausted')) {
                    this.pool.clear(slot.layout.id, key);
                    if (key === 'claude')
                        this.pool.clear(slot.layout.id, 'gpt-oss');
                }
            }
        }
        if (this.recomputeUnionCatalog())
            this.notifyModelsChanged();
    }
    allActiveSlotsObserved() {
        const enabled = [...this.slots.values()].filter(slot => slot.layout.enabled);
        if (enabled.length === 0)
            return true;
        const signedIn = enabled.filter(slot => typeof slot.email === 'string' && slot.email.length > 0);
        if (signedIn.length > 0) {
            // Until the initial email pass settles, another enabled slot may still be
            // waiting for its credential check and could hold broader entitlements.
            if (this.emailRefreshAt === 0 && enabled.some(slot => slot.availableModels === undefined || slot.availableModels.length === 0)) {
                return false;
            }
            return signedIn.every(slot => slot.availableModels !== undefined && slot.availableModels.length > 0);
        }
        return enabled.every(slot => slot.availableModels !== undefined && slot.availableModels.length > 0);
    }
    recomputeUnionCatalog() {
        const inventories = [];
        const effortsByModel = {};
        const maxTokensByModel = {};
        for (const slot of this.slots.values()) {
            if (!slot.layout.enabled || slot.availableModels === undefined || slot.availableModels.length === 0)
                continue;
            inventories.push(slot.availableModels);
            for (const [id, efforts] of Object.entries(slot.effortsByModel ?? {})) {
                const currentEfforts = effortsByModel[id];
                if (currentEfforts === undefined) {
                    effortsByModel[id] = [...efforts];
                }
                else if (efforts.length > 0) {
                    effortsByModel[id] = EFFORTS.filter(e => currentEfforts.includes(e) || efforts.includes(e));
                }
            }
            for (const [id, maxTokens] of Object.entries(slot.maxTokensByModel ?? {})) {
                maxTokensByModel[id] = Math.max(maxTokensByModel[id] ?? 0, maxTokens);
            }
        }
        if (inventories.length === 0)
            return false;
        return this.catalog.mergeAccountInventories(inventories, effortsByModel, maxTokensByModel, this.providerVisible(), !this.allActiveSlotsObserved());
    }
    observeSlotCatalog(slot, options, available) {
        const effortsUpdated = this.catalog.observeEffortOptions(options);
        const modelOption = options?.find(o => o.id === 'model' || o.category === 'model');
        if (modelOption?.options !== undefined && modelOption.options.length > 0) {
            slot.availableModels = modelOption.options.map(o => ({ id: o.value, name: o.name ?? o.value }));
            slot.catalogObserved = true;
            if (available !== undefined && available.length > 0) {
                const map = { ...(slot.effortsByModel ?? {}) };
                for (const model of slot.availableModels) {
                    const offered = EFFORTS.filter(e => available.some(a => a.modelId === `${model.id}-${e}`));
                    if (offered.length > 0) {
                        map[model.id] = [...offered];
                    }
                    else if (available.some(a => a.modelId === model.id || a.modelId.startsWith(`${model.id}-`))) {
                        map[model.id] = [];
                    }
                }
                slot.effortsByModel = map;
            }
            this.syncSlotCatalogCache(slot);
            if (this.recomputeUnionCatalog() || effortsUpdated) {
                this.notifyModelsChanged();
            }
            return;
        }
        if (this.catalog.observe(options, available, this.providerVisible()) || effortsUpdated) {
            this.notifyModelsChanged();
        }
    }
    /**
     * Read the stored email and upstream Cloud Code tier/catalog/quota of every
     * configured account so newly added or restarted slots display their real
     * subscription tier and entitled models immediately.
     *
     * Concurrent callers share one in-flight pass, and a pass younger than
     * {@link EMAIL_REFRESH_TTL_MS} is reused. Opening the account panel therefore
     * does not spawn one `security` subprocess per account per poll; callers that
     * just changed a credential pass `force`.
     * @param options - `force` starts a new pass even when the cached one is fresh.
     * @returns resolves when the pass settled; never rejects.
     */
    async refreshAccountEmails(options = {}) {
        if (this.disposed)
            return;
        if (this.emailRefreshInFlight !== undefined) {
            await this.emailRefreshInFlight;
            if (this.disposed)
                return;
        }
        if (options.force !== true && Date.now() - this.emailRefreshAt < EMAIL_REFRESH_TTL_MS)
            return;
        const pass = this.refreshAccountEmailsOnce();
        this.emailRefreshInFlight = pass;
        try {
            await pass;
        }
        finally {
            if (this.emailRefreshInFlight === pass)
                this.emailRefreshInFlight = undefined;
        }
    }
    /** Ask agy for the Windows machine identity without copying WinCred into the plugin. */
    async slotEmail(slot) {
        const env = accountEnv(slot.layout);
        if (process.platform === 'win32' && slot.layout.system && env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1') {
            const cli = this.contextProbe.current ?? await this.contextProbe.inspect('metadata').catch(() => undefined);
            if (cli && agyAtLeast(cli.version, [1, 5, 28])) {
                const status = await this.host.runCommand([cli.binary, 'login', '--status'], 10_000, env).catch(() => undefined);
                const text = status && `${status.stdout}\n${status.stderr}`;
                if (status?.code === 0 && text)
                    return /^Signed in as\s+([^\s@]+@[^\s@]+?)(?:\s|\.?$)/im.exec(text)?.[1] ?? slot.email;
                if (status?.code === 1 && text && /not signed in/i.test(text))
                    return undefined;
                return slot.email;
            }
        }
        return readAccountEmail(slot.layout, this.host.runCommand).catch(() => undefined);
    }
    /**
     * Read one account's email, login channel, and dual-channel state. Keeps the
     * Windows machine-account `agy login --status` fallback for WinCred-only logins.
     * @param slot - account slot.
     * @param env - optional environment carrying the sign-in channel override.
     * @returns the identity facts; unsigned-in accounts carry no email or channel.
     */
    async slotAuthIdentity(slot, env) {
        const channelEnv = env?.AGY_UNIFIED_LOGIN;
        const layout = channelEnv !== undefined
            ? { ...slot.layout, env: { ...slot.layout.env, AGY_UNIFIED_LOGIN: channelEnv } }
            : slot.layout;
        const identity = await readAccountAuthIdentity(layout, this.host.runCommand).catch(() => ({ email: undefined, authChannel: undefined, dualChannel: false }));
        if (identity.email !== undefined)
            return identity;
        const baseEnv = accountEnv(slot.layout);
        if (process.platform === 'win32' && slot.layout.system && baseEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1') {
            const email = await this.slotEmail(slot);
            return { email, authChannel: identity.authChannel, dualChannel: identity.dualChannel };
        }
        return identity;
    }
    /** One uncached account-email pass; records its completion for {@link EMAIL_REFRESH_TTL_MS}. */
    async refreshAccountEmailsOnce() {
        await Promise.all([...this.slots.values()].map(async (slot) => {
            if (this.disposed)
                return;
            const identity = await this.slotAuthIdentity(slot);
            if (this.disposed)
                return;
            const email = identity.email;
            const emailChanged = slot.email !== undefined && slot.email !== email;
            const channelChanged = slot.authChannel !== undefined && ((identity.authChannel !== undefined && slot.authChannel !== identity.authChannel)
                || (identity.dualChannel && !slot.dualChannel));
            if (emailChanged || channelChanged) {
                slot.relogin = undefined;
                slot.verification = undefined;
                this.quota.forget(slot.layout.id);
                forgetCachedPlan(slot.layout.geminiDir);
                slot.preflight = undefined;
                if (slot.process)
                    this.frontWindows.delete(slot.process);
                if (this.clearSlotAuthState(slot))
                    this.notifyModelsChanged();
                this.retireStaleFront(slot);
            }
            if (email && slot.relogin?.notSignedIn && !slot.email)
                slot.relogin = undefined;
            slot.email = email;
            slot.authChannel = identity.authChannel;
            slot.dualChannel = identity.dualChannel;
            if (email === undefined || email.length === 0) {
                slot.verification = undefined;
            }
            else if (slot.relogin !== undefined) {
                return;
            }
            else if (this.quotaSource() === 'cloudcode') {
                const snap = await this.quota.readFor(slot.layout.id, accountEnv(slot.layout), false, slot.layout).catch(() => undefined);
                if (slot.relogin !== undefined || this.slots.get(slot.layout.id) !== slot)
                    return;
                if (!this.disposed && snap !== undefined) {
                    noteVerification(slot, snap);
                    if (snap.reloginRequired === true) {
                        const catalogChanged = this.clearSlotAuthState(slot);
                        slot.relogin = { message: snap.error ?? 'Sign in to Antigravity again.', at: Date.now(), notSignedIn: true };
                        if (catalogChanged)
                            this.notifyModelsChanged();
                    }
                    else if (snap.status === 'ok') {
                        this.applyQuotaToSlot(slot, snap);
                    }
                }
            }
            else {
                await this.ensureSubscriptionPlan(slot);
            }
        }));
        if (!this.disposed)
            this.emailRefreshAt = Date.now();
    }
    /**
     * Restore the plan last written for this account. Official CLI quota reads
     * do not carry a tier, so the disk copy is what the badge keeps showing.
     * @param slot - account slot.
     */
    rememberPlan(slot) {
        const plan = readCachedPlan(slot.layout.geminiDir);
        slot.subscriptionTier = plan?.subscriptionTier;
        slot.subscriptionName = plan?.subscriptionName;
    }
    /**
     * Learn the subscription plan once, then keep the cached copy.
     * A missing cache triggers one `loadCodeAssist` call. Later quota refreshes
     * through `agy -p /usage` reuse that result. Model lists are not used: a
     * free account can advertise the same families as a narrow Pro account.
     * @param slot - signed-in account slot.
     */
    ensureSubscriptionPlan(slot) {
        if (slot.subscriptionTier !== undefined || this.disposed)
            return Promise.resolve();
        const pending = this.planReads.get(slot.layout.id);
        if (pending !== undefined)
            return pending;
        const task = this.readPlanOnce(slot).finally(() => {
            if (this.planReads.get(slot.layout.id) === task)
                this.planReads.delete(slot.layout.id);
        });
        this.planReads.set(slot.layout.id, task);
        return task;
    }
    /** One plan lookup, skipped until {@link PLAN_LOOKUP_RETRY_MS} after a failure. */
    async readPlanOnce(slot) {
        if (slot.subscriptionTier !== undefined || this.disposed)
            return;
        const cached = readCachedPlan(slot.layout.geminiDir);
        if (cached !== undefined) {
            slot.subscriptionTier = cached.subscriptionTier;
            slot.subscriptionName = cached.subscriptionName;
            return;
        }
        const retryAt = this.planRetryAt.get(slot.layout.id) ?? 0;
        if (Date.now() < retryAt)
            return;
        try {
            const plan = await readSubscriptionPlan({
                layout: slot.layout,
                binary: this.binary,
                version: this.contextProbe.current?.version,
                env: accountEnv(slot.layout),
                runCommand: this.host.runCommand,
                ...this.host.cloudCodeTransport !== undefined ? { transport: this.host.cloudCodeTransport } : {},
            });
            if (this.disposed || slot.subscriptionTier !== undefined)
                return;
            if (plan === undefined) {
                this.planRetryAt.set(slot.layout.id, Date.now() + PLAN_LOOKUP_RETRY_MS);
                return;
            }
            slot.subscriptionTier = plan.subscriptionTier;
            slot.subscriptionName = plan.subscriptionName;
            this.planRetryAt.delete(slot.layout.id);
            writeCachedPlan(slot.layout.geminiDir, plan);
        }
        catch (error) {
            this.planRetryAt.set(slot.layout.id, Date.now() + PLAN_LOOKUP_RETRY_MS);
            if (error instanceof VerificationRequiredError) {
                slot.verification = {
                    message: error.message,
                    url: error.verificationUrl,
                    at: Date.now(),
                };
            }
            else if (error instanceof AuthRejectedError) {
                slot.relogin = { message: error.message, at: Date.now(), notSignedIn: true };
            }
        }
    }
    /**
     * Copy a remembered plan onto a CLI quota snapshot, which has windows only.
     * @param slot - account the snapshot belongs to.
     * @param snapshot - quota snapshot about to be returned.
     * @returns the snapshot, with the plan filled in when one is known.
     */
    attachKnownPlan(slot, snapshot) {
        if (snapshot.notSignedIn === true || snapshot.subscriptionTier !== undefined || slot.subscriptionTier === undefined)
            return snapshot;
        return {
            ...snapshot,
            subscriptionTier: slot.subscriptionTier,
            ...(snapshot.subscriptionName === undefined && slot.subscriptionName !== undefined
                ? { subscriptionName: slot.subscriptionName } : {}),
        };
    }
    overallState() {
        const states = [...this.slots.values()].map(slot => slot.state);
        if (states.includes('ready'))
            return 'ready';
        if (states.includes('starting'))
            return 'starting';
        if (states.includes('error'))
            return 'error';
        return 'idle';
    }
    /**
     * Current status for diagnostics surfaces.
     * @returns the status snapshot.
     */
    status() {
        const preflight = this.contextProbe.current;
        const sessionHealth = this.collectSessionHealth();
        const windows = this.catalog.list().map(({ id }) => ({ id, ...this.modelWindow(id) }));
        return {
            displayName: this.displayName(),
            provider: this.host.config.provider,
            modelDisplayNames: this.modelDisplayNames(),
            state: this.overallState(),
            ...this.lastError !== undefined ? { error: this.lastError } : {},
            ...preflight !== undefined ? {
                binary: preflight.binary,
                version: preflight.version,
                home: this.primaryHome,
                ...preflight.unlock ? { unlock: preflight.unlock } : {},
            } : {},
            contextWindow: this.contextWindow(),
            contextSource: preflight?.unlock?.status ?? 'pending',
            contextWindows: Object.fromEntries(windows.map(({ id, limit }) => [id, limit])),
            contextLimits: Object.fromEntries(windows.map(({ id, reason }) => [id, reason])),
            configuredContextWindow: this.configuredContextWindow(),
            defaultEffort: this.defaultEffort(),
            longDecodeContinuations: this.longDecodeContinuations(),
            degradeAction: this.degradeAction(),
            engineMode: this.engineMode(),
            promptCloak: this.promptCloak(),
            quotaSource: this.quotaSource(),
            quotaSwitchThreshold: this.quotaSwitchThreshold(),
            weeklyWarmup: this.weeklyWarmup(),
            weeklyWarmupGroups: this.weeklyWarmupGroups(),
            quotaWarmupRunning: this.autoWarmupInFlight !== undefined || this.manualWarmupCount > 0 || this.accountAutoWarmupInFlight.size > 0,
            ...(this.lastQuotaWarmup !== undefined ? { lastQuotaWarmup: this.lastQuotaWarmup } : {}),
            mirrorNativeSteps: this.mirrorNativeSteps(),
            models: this.catalog.list().map(m => ({ ...m })),
            availableModels: this.catalog.availableModels().map(m => ({ ...m })),
            visibleModels: this.providerVisible(),
            efforts: [...this.catalog.effortList()],
            liveSessions: [...this.conversations.values()].filter(c => c.sessionId !== undefined).length,
            activeTurns: [...this.conversations.values()].filter(c => c.turn !== undefined && !c.turn.finished).length,
            accounts: this.accounts(),
            ...this.lastAccount !== undefined ? { lastAccount: this.lastAccount } : {},
            ...this.lastTurn !== undefined ? { lastTurn: this.lastTurn } : {},
            ...Object.keys(sessionHealth).length > 0 ? { sessionHealth } : {},
        };
    }
    /**
     * Read the live shadow-degradation health snapshot of one DSH session.
     * @param dshSessionId - DSH session id.
     * @returns health status when recorded, otherwise `undefined`.
     */
    sessionHealthFor(dshSessionId) {
        return this.collectSessionHealth()[dshSessionId];
    }
    collectSessionHealth() {
        const out = {};
        for (const conv of this.conversations.values()) {
            if (conv.purpose !== MAIN_PURPOSE || conv.dshSessionId === undefined || conv.sessionId === undefined)
                continue;
            const health = conv.health.snapshot();
            if (health === undefined)
                continue;
            out[conv.dshSessionId] = { sessionId: conv.dshSessionId, acpSessionId: conv.sessionId, ...health };
        }
        return out;
    }
    /**
     * Plan quota of one account, read through that account's own credential store.
     * @param accountId - account to read; defaults to the account that served the last step.
     * @param force - bypass the cache.
     * @returns the quota snapshot.
     */
    async quotaFor(accountId, force = false) {
        return this.quotaForInternal(accountId, force, {});
    }
    async quotaForInternal(accountId, force = false, options = {}) {
        const id = accountId
            ?? this.lastAccount
            ?? (this.slots.has(SYSTEM_ACCOUNT_ID)
                ? SYSTEM_ACCOUNT_ID
                : ([...this.slots.values()].find(s => s.layout.enabled)?.layout.id ?? SYSTEM_ACCOUNT_ID));
        const slot = this.slots.get(id);
        if (this.binary === undefined) {
            const target = slot ?? this.slots.get(SYSTEM_ACCOUNT_ID) ?? [...this.slots.values()][0];
            if (target !== undefined)
                await this.runPreflightSlot(target).catch(() => undefined);
        }
        if (slot === undefined) {
            return {
                status: 'error',
                updatedAt: new Date().toISOString(),
                groups: [],
                error: accountId !== undefined
                    ? `Antigravity account "${accountId}" is not configured.`
                    : 'No enabled Antigravity account is configured.',
            };
        }
        const prior = slot.relogin;
        if (prior && !force) {
            return {
                status: 'error', updatedAt: new Date(prior.at).toISOString(), groups: [], error: prior.message,
                ...(prior.notSignedIn ? { notSignedIn: true } : {}),
            };
        }
        const effectiveForce = force || this.hasElapsedExhaustedBucket(id, Date.now());
        let snapshot;
        try {
            snapshot = await this.quota.readFor(id, accountEnv(slot.layout), effectiveForce, slot.layout);
        }
        catch (error) {
            if (!(error instanceof AuthRejectedError))
                throw error;
            const rejected = {
                status: 'error',
                updatedAt: new Date().toISOString(),
                groups: [],
                error: error.message,
                reloginRequired: true,
                notSignedIn: true,
            };
            if (this.disposed || this.slots.get(id) !== slot)
                return rejected;
            const catalogChanged = this.clearSlotAuthState(slot);
            slot.relogin = { message: error.message, at: Date.now(), notSignedIn: true };
            this.emailRefreshAt = 0;
            if (catalogChanged)
                this.notifyModelsChanged();
            return rejected;
        }
        if (this.disposed || this.slots.get(id) !== slot || prior !== slot.relogin)
            return snapshot;
        if (snapshot.status === 'ok')
            slot.relogin = undefined;
        noteVerification(slot, snapshot);
        if (snapshot.notSignedIn === true || snapshot.reloginRequired === true) {
            const catalogChanged = this.clearSlotAuthState(slot);
            slot.relogin = { message: snapshot.error ?? 'Sign in to Antigravity again.', at: Date.now(), notSignedIn: true };
            this.emailRefreshAt = 0;
            if (catalogChanged)
                this.notifyModelsChanged();
        }
        else if (slot.subscriptionTier === undefined) {
            await this.ensureSubscriptionPlan(slot);
        }
        if (snapshot.status === 'ok') {
            this.applyQuotaToSlot(slot, snapshot);
            if (options.skipAutoWarmup !== true && this.weeklyWarmup() && !this.disposed) {
                const pending = pendingWeeklyWarmupFamilies(snapshot, this.weeklyWarmupGroups(), Date.now());
                if (pending.length > 0)
                    this.scheduleAccountWeeklyWarmup(slot.layout.id);
            }
        }
        return this.attachKnownPlan(slot, snapshot);
    }
    /**
     * Plan quota of the account that serves one model right now.
     *
     * A surface that reads "the account that served the last step" hands a model
     * another account's numbers: a Pro account that just ran a Flash turn lends
     * its untouched Gemini window to Argon, which that plan cannot spend at all.
     * Resolving the account with the scheduler's own rule keeps the number and
     * the model on one subscription, and the echoed `model` lets a caller drop an
     * answer that arrived after the user switched models.
     * @param model - model asked about.
     * @param force - bypass the cache.
     * @param sessionId - DSH session whose bound account should be preferred, so
     * the number belongs to the account this conversation actually spends.
     * @returns the snapshot plus the resolved account and the governing windows.
     */
    async quotaForModel(model, force = false, sessionId) {
        const visited = new Set();
        const seen = new Map();
        let layout = this.accountForModel(model, sessionId);
        while (layout !== undefined) {
            visited.add(layout.id);
            const snapshot = this.withSlotEntitlements(layout.id, await this.quotaFor(layout.id, force));
            seen.set(layout.id, { layout, snapshot });
            const next = this.accountForModel(model, sessionId);
            if (next !== undefined && next.id !== layout.id && this.slotCanServeModel(next.id, model, Date.now())) {
                const cached = seen.get(next.id);
                if (cached !== undefined) {
                    return {
                        ...cached.snapshot,
                        accountId: cached.layout.id,
                        accountLabel: this.accountLabel(cached.layout),
                        model,
                        focus: resolveModelQuota(cached.snapshot, model),
                    };
                }
                if (!visited.has(next.id)) {
                    layout = next;
                    continue;
                }
            }
            return {
                ...snapshot,
                accountId: layout.id,
                accountLabel: this.accountLabel(layout),
                model,
                focus: resolveModelQuota(snapshot, model),
            };
        }
        const snapshot = {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            error: 'No enabled Antigravity account is configured for this model.',
        };
        return { ...snapshot, model, focus: resolveModelQuota(snapshot, model) };
    }
    /**
     * Fold the entitlements the ACP front already reported into a CLI-read
     * snapshot, which carries windows only. Without this a Pro account whose
     * Argon is disabled upstream would look merely unlisted instead of denied.
     * @param accountId - account the snapshot belongs to.
     * @param snapshot - windows read through the account's credential store.
     * @returns the snapshot with the account's known entitlements filled in.
     */
    withSlotEntitlements(accountId, snapshot) {
        const slot = this.slots.get(accountId);
        if (slot === undefined)
            return snapshot;
        const merged = { ...snapshot };
        if ((merged.availableModels === undefined || merged.availableModels.length === 0)
            && slot.availableModels !== undefined && slot.availableModels.length > 0) {
            merged.availableModels = slot.availableModels;
        }
        if (merged.disabledModels === undefined && slot.disabledModels !== undefined)
            merged.disabledModels = [...slot.disabledModels];
        if (merged.subscriptionTier === undefined && slot.subscriptionTier !== undefined)
            merged.subscriptionTier = slot.subscriptionTier;
        if (merged.subscriptionName === undefined && slot.subscriptionName !== undefined)
            merged.subscriptionName = slot.subscriptionName;
        if (merged.argonSharedWithGemini === undefined && (merged.subscriptionTier === 'ULTRA' || merged.subscriptionTier === 'ENTERPRISE')) {
            merged.argonSharedWithGemini = true;
        }
        return merged;
    }
    /**
     * Account the scheduler would spend one model on, without reserving anything.
     * Preference order: an account that does not deny the model, then the
     * scheduler's own pick, then the best owner of the family when every
     * candidate is parked (its exhausted window is exactly what a person wants to
     * see), then any enabled account of the family.
     * @param model - model asked about.
     * @param sessionId - DSH session that owns the conversation being described.
     * @returns the account layout, or undefined when no account serves the model.
     */
    accountForModel(model, sessionId) {
        const family = familyForModel(model);
        const now = Date.now();
        // The session that already ran keeps its account, so the number belongs to
        // the subscription this conversation actually spends; a fresh conversation
        // follows the pool's own pick.
        const sticky = this.sessionAccount(sessionId) ?? this.lastAccount;
        // Attribution first: an account whose own announced catalog omits the model
        // cannot spend it, even before any other account has announced it — the
        // state right after a restart, or before the first warm-up. Scheduling stays
        // as tolerant as before; only what the pill reports is resolved here.
        const undenying = this.chooseAccountForModel(family, model, sticky, now, {
            extraAccept: layout => !this.accountDeniesModel(layout.id, model),
        });
        if (undenying !== undefined)
            return undenying;
        const ready = this.chooseAccountForModel(family, model, sticky, now);
        if (ready !== undefined)
            return ready;
        const parked = this.pool.choose(family, sticky, now);
        if (parked !== undefined)
            return parked;
        return this.pool.list().find(layout => layout.enabled && this.servesModel(layout.id, model));
    }
    /**
     * Account bound to the main conversation of one DSH session, when it has
     * already run a step.
     * @param sessionId - DSH session id.
     * @returns the account key, or undefined before the first step.
     */
    sessionAccount(sessionId) {
        if (sessionId === undefined || sessionId.length === 0)
            return undefined;
        for (const conv of this.conversations.values()) {
            if (conv.dshSessionId === sessionId && conv.purpose === MAIN_PURPOSE && conv.accountId !== undefined)
                return conv.accountId;
        }
        return undefined;
    }
    /**
     * Whether one account's own report rules out a model: it is in the announced
     * catalogue without the model, or upstream marked it disabled.
     * @param accountId - account key.
     * @param model - model asked about.
     * @returns true when the account positively cannot serve the model.
     */
    accountDeniesModel(accountId, model) {
        const slot = this.slots.get(accountId);
        if (slot === undefined)
            return false;
        return slotDeniesModel(slot, model);
    }
    /**
     * Human-readable attribution of one account: remark, then address, then key.
     * @param layout - account layout.
     * @returns the label a surface can show beside a quota number.
     */
    accountLabel(layout) {
        const remark = layout.label.trim();
        if (remark.length > 0)
            return remark;
        const email = this.slots.get(layout.id)?.email;
        if (email !== undefined && email.length > 0)
            return email;
        return layout.id;
    }
    /**
     * Every configured account with its live process state, cooldowns, and sign-in.
     * @returns one row per account in configured order.
     */
    accounts() {
        const sessions = new Map();
        for (const conv of this.conversations.values()) {
            if (conv.sessionId === undefined || conv.accountId === undefined)
                continue;
            sessions.set(conv.accountId, (sessions.get(conv.accountId) ?? 0) + 1);
        }
        return this.pool.list().map((layout) => {
            const slot = this.slots.get(layout.id);
            const ownAllow = accountVisibleModels(layout.visibleModels);
            const accountAvailable = slot?.availableModels !== undefined && slot.availableModels.length > 0
                ? slot.availableModels.map(m => ({
                    id: m.id,
                    name: m.name,
                    enabled: isListedModel(m.id, ownAllow),
                }))
                : undefined;
            return {
                id: layout.id,
                label: layout.label,
                system: layout.system,
                enabled: layout.enabled,
                root: layout.root,
                home: layout.declaredHome,
                env: { ...layout.env },
                homeDir: layout.homeDir,
                geminiDir: layout.geminiDir,
                state: slot?.state ?? 'idle',
                error: slot?.relogin?.message ?? slot?.error ?? undefined,
                ...(slot?.relogin !== undefined ? { reloginRequired: true } : {}),
                cooldowns: this.pool.cooldowns(layout.id),
                sessions: sessions.get(layout.id) ?? 0,
                email: slot?.email ?? undefined,
                ...(slot?.authChannel !== undefined ? { authChannel: slot.authChannel } : {}),
                ...(slot?.dualChannel === true ? { dualChannel: true } : {}),
                ...(slot?.verification !== undefined ? {
                    verificationRequired: true,
                    ...(slot.verification.url !== undefined ? { verificationUrl: slot.verification.url } : {}),
                    verificationMessage: slot.verification.message,
                } : {}),
                ...(slot?.subscriptionTier !== undefined ? { subscriptionTier: slot.subscriptionTier } : {}),
                ...(slot?.subscriptionName !== undefined ? { subscriptionName: slot.subscriptionName } : {}),
                ...(accountAvailable !== undefined ? { availableModels: accountAvailable } : {}),
                ...(slot?.disabledModels !== undefined && slot.disabledModels.length > 0 ? { disabledModels: [...slot.disabledModels] } : {}),
                contextWindow: layout.contextWindow,
                visibleModels: [...layout.visibleModels],
                priority: layout.priority,
                weight: layout.weight,
                proxyUrl: proxyUrlFromEnv(layout.env),
                ...(() => {
                    if (!layout.enabled || slot?.verification !== undefined || slot?.relogin !== undefined)
                        return {};
                    const pending = pendingWeeklyWarmupFamilies(this.quota.peekFor(layout.id), this.weeklyWarmupGroups(), Date.now());
                    return pending.length > 0 ? { weeklyWarmupPending: pending } : {};
                })(),
                ...(() => {
                    const warmedAt = this.warmupHistory.lastWarmedAt(layout.id);
                    return warmedAt !== undefined ? { lastQuotaWarmupAt: warmedAt } : {};
                })(),
                usage: {
                    inputTokens: slot?.usage.inputTokens ?? 0,
                    outputTokens: slot?.usage.outputTokens ?? 0,
                    totalTokens: slot?.usage.totalTokens ?? 0,
                },
            };
        });
    }
    /**
     * Run preflight and start one account's ACP front.
     * @param accountId - account to start; defaults to the first enabled one.
     * @returns the running process.
     */
    async ensureReady(accountId) {
        if (this.disposed)
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        const slot = accountId !== undefined ? this.slotFor(accountId) : this.defaultSlot();
        return this.ensureSlotReady(slot);
    }
    slotFor(accountId) {
        const slot = this.slots.get(accountId);
        if (slot === undefined)
            throw new LlmError(labeled('UNKNOWN_MODEL', `Unknown Antigravity account "${accountId}"`), 'UNKNOWN_MODEL');
        return slot;
    }
    defaultSlot() {
        for (const slot of this.slots.values())
            if (slot.layout.enabled)
                return slot;
        throw new LlmError(labeled('AUTH', 'No enabled Antigravity account is configured'), 'AUTH');
    }
    slotHasLiveSessions(proc) {
        for (const conv of this.conversations.values()) {
            if (conv.process !== proc)
                continue;
            if (conv.sessionId !== undefined || (conv.turn !== undefined && !conv.turn.finished))
                return true;
        }
        return false;
    }
    frontBusy(slot, opening) {
        for (const conv of this.conversations.values()) {
            if (conv.accountId !== slot.layout.id)
                continue;
            if ((conv.opening && conv !== opening) || conv.turn !== undefined || conv.steerDispatching || conv.steerHandoff)
                return true;
        }
        return false;
    }
    /** A normal same-slot token refresh must not restart a running agent. */
    frontLogin(layout, env) {
        const files = loginFiles(layout.appDir, layout.homeDir, env);
        return `${files.forced}:${files.unified}:${files.desktop}:${!!files.newest}`;
    }
    /** Whether a sandboxed account mirrors refreshed credentials into its own CLI home. */
    mirrorsCliToken(slot, env) {
        if (slot.layout.system)
            return false;
        return process.platform !== 'darwin' || env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === '1' || hasFileSession(slot.layout.homeDir, env);
    }
    /** A CLI environment is fixed at spawn. Preserve resumable sessions, never interrupt a live turn. */
    retireStaleFront(slot, opening) {
        const proc = slot.process;
        const cli = this.contextProbe.current;
        if (!proc || !cli?.unlock || slot.starting || this.frontBusy(slot, opening))
            return;
        const launch = this.frontWindows.get(proc);
        if (launch?.version === cli.version && launch.binary === cli.binary && launch.limit === this.accountWindow(slot.layout)
            && launch.login === this.frontLogin(slot.layout, accountEnv(slot.layout)))
            return;
        for (const conv of this.conversations.values()) {
            if (conv.process !== proc)
                continue;
            this.persistConversation(conv);
            void this.resetSession(conv, true);
        }
        slot.process = undefined;
        slot.state = 'idle';
        slot.frontCwd = undefined;
        void proc.stop();
    }
    async ensureSlotReady(slot, preferredCwd, opening) {
        if (this.disposed)
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        if (slot.process?.alive && !this.frontBusy(slot, opening)) {
            await this.ensureBinaryPreflight();
            this.retireStaleFront(slot, opening);
        }
        const activeMode = this.engineMode();
        if (slot.engineMode !== undefined && slot.engineMode !== activeMode) {
            this.stopSlotProcess(slot, 'Antigravity engine mode changed; restarting ACP front.');
        }
        else if (activeMode === 'native'
            && preferredCwd !== undefined
            && slot.process?.alive === true
            && slot.frontCwd !== undefined
            && slot.frontCwd !== preferredCwd
            && !this.slotHasLiveSessions(slot.process)) {
            this.stopSlotProcess(slot, 'Restarting idle native ACP front in session working directory.');
        }
        if (slot.process?.alive === true)
            return slot.process;
        slot.starting ??= this.startSlot(slot, preferredCwd).finally(() => { slot.starting = undefined; });
        const proc = await slot.starting;
        if (slot.engineMode !== this.engineMode()) {
            this.stopSlotProcess(slot, 'Antigravity engine mode changed during startup; restarting ACP front.');
            slot.starting ??= this.startSlot(slot, preferredCwd).finally(() => { slot.starting = undefined; });
            return slot.starting;
        }
        return proc;
    }
    /**
     * Warm one or all accounts and refresh their per-account catalogs.
     * @param accountId - optional single account to refresh.
     * @returns resolves when discovery finished.
     */
    async warmup(accountId, refreshContext = false) {
        if (this.disposed)
            return;
        // Nothing to discover while the account list is empty; the provider stays
        // idle until the settings page adds an account.
        if (this.pool.list().length === 0)
            return;
        if (refreshContext) {
            try {
                await this.ensureBinaryPreflight(true);
            }
            catch (error) {
                this.lastError = error instanceof Error ? error.message : String(error);
                this.notifyModelsChanged();
                throw error;
            }
            for (const slot of this.slots.values())
                this.retireStaleFront(slot);
            this.notifyModelsChanged();
        }
        if (accountId !== undefined) {
            const target = this.slotFor(accountId);
            target.email = await this.slotEmail(target);
            if (this.disposed)
                return;
            if (target.email !== undefined && target.email.length > 0 && this.quotaSource() === 'cloudcode') {
                const snap = await this.quotaFor(target.layout.id, true).catch(() => undefined);
                if (this.disposed)
                    return;
                if (snap?.status === 'ok' && snap.availableModels !== undefined && snap.availableModels.length > 0) {
                    this.lastError = undefined;
                    return;
                }
            }
            try {
                await this.warmupSlotViaAcp(target);
                if (!this.disposed)
                    this.lastError = undefined;
            }
            catch (error) {
                if (!this.disposed)
                    this.lastError = error instanceof Error ? error.message : String(error);
                throw error;
            }
            return;
        }
        while (this.warmupInFlight !== undefined) {
            await this.warmupInFlight.catch(() => undefined);
            if (this.disposed)
                return;
            const stillMissing = [...this.slots.values()].some(slot => slot.layout.enabled && typeof slot.email === 'string' && slot.email.length > 0 && !slot.catalogObserved);
            if (!stillMissing)
                return;
        }
        const task = this.warmupAll().finally(() => {
            if (this.warmupInFlight === task)
                this.warmupInFlight = undefined;
        });
        this.warmupInFlight = task;
        return task;
    }
    async warmupAll() {
        await this.refreshAccountEmails({ force: true });
        if (this.disposed)
            return;
        const signedIn = [...this.slots.values()].filter(c => c.layout.enabled && typeof c.email === 'string' && c.email.length > 0);
        if (signedIn.length === 0) {
            const slot = this.defaultSlot();
            try {
                await this.warmupSlotViaAcp(slot);
                if (!this.disposed)
                    this.lastError = undefined;
            }
            catch (error) {
                if (!this.disposed)
                    this.lastError = error instanceof Error ? error.message : String(error);
                throw error;
            }
            return;
        }
        let successCount = 0;
        const failures = [];
        let acpTargets;
        if (this.quotaSource() === 'cloudcode') {
            const results = await Promise.allSettled(signedIn.map(slot => this.quotaFor(slot.layout.id, true)));
            if (this.disposed)
                return;
            acpTargets = [];
            for (const [index, result] of results.entries()) {
                const slot = signedIn[index];
                if (result.status === 'fulfilled'
                    && result.value.status === 'ok'
                    && result.value.availableModels !== undefined
                    && result.value.availableModels.length > 0) {
                    successCount += 1;
                }
                else if (slot.verification === undefined && (result.status !== 'fulfilled' || result.value.verificationRequired !== true)) {
                    acpTargets.push(slot);
                }
                else {
                    failures.push({
                        accountId: slot.layout.id,
                        error: result.status === 'rejected'
                            ? result.reason
                            : new Error(result.value.error ?? 'Google account verification required'),
                    });
                }
            }
        }
        else {
            const unobserved = signedIn.filter(slot => !slot.catalogObserved);
            acpTargets = unobserved.length > 0 ? unobserved : signedIn;
        }
        if (acpTargets.length > 0 && !this.disposed) {
            // Complete binary-level preflight (version + unlock patch) once before
            // concurrent ACP slot startups run so `agy-patch.py --in-place` never
            // races against another slot on Windows.
            await this.ensureBinaryPreflight().catch(() => undefined);
            if (this.disposed)
                return;
            const concurrency = Math.min(WARMUP_ACP_CONCURRENCY, acpTargets.length);
            let cursor = 0;
            const worker = async () => {
                for (;;) {
                    if (this.disposed)
                        return;
                    const slot = acpTargets[cursor++];
                    if (slot === undefined)
                        return;
                    try {
                        await this.warmupSlotViaAcp(slot);
                        successCount += 1;
                    }
                    catch (error) {
                        failures.push({ accountId: slot.layout.id, error });
                    }
                }
            };
            await Promise.all(Array.from({ length: concurrency }, () => worker()));
        }
        if (this.disposed)
            return;
        for (const failure of failures) {
            const message = failure.error instanceof Error ? failure.error.message : String(failure.error);
            this.host.log.warn(`antigravity-acp: warmup for account "${failure.accountId}" failed: ${message}`);
        }
        if (successCount > 0) {
            this.lastError = undefined;
            return;
        }
        const firstError = failures[0]?.error;
        if (firstError !== undefined) {
            this.lastError = firstError instanceof Error ? firstError.message : String(firstError);
            throw firstError;
        }
    }
    async warmupSlotViaAcp(slot) {
        const proc = await this.ensureSlotReady(slot);
        this.pool.touch(slot.layout.id);
        const result = await proc.newSession({
            cwd: slot.preflight?.workspace ?? slot.layout.workspace,
            mcpServers: [],
        }, { onUpdate: () => undefined }, 120_000);
        try {
            this.observeSlotCatalog(slot, result.configOptions, result.models?.availableModels);
        }
        finally {
            await proc.closeSession(result.sessionId);
        }
    }
    /** Stop every session, every account process, the bridge, and pending sign-ins. */
    dispose() {
        this.disposing ??= this.disposeOnce();
        return this.disposing;
    }
    async disposeOnce() {
        this.disposed = true;
        this.warmupAbort.abort();
        if (this.sweeper !== undefined)
            clearInterval(this.sweeper);
        if (this.emailRefreshInFlight !== undefined) {
            await this.emailRefreshInFlight.catch(() => undefined);
        }
        if (this.emailRefreshTasks.size > 0) {
            await Promise.allSettled([...this.emailRefreshTasks]);
        }
        if (this.quotaRefreshTasks.size > 0) {
            await Promise.allSettled([...this.quotaRefreshTasks]);
        }
        if (this.quotaWarmupTasks.size > 0) {
            await Promise.allSettled([...this.quotaWarmupTasks]);
        }
        const pendingExits = [];
        const awaitBoundedChildExit = (child) => new Promise((resolve) => {
            const timer = setTimeout(resolve, 6_000);
            timer.unref?.();
            void child.exited.finally(() => {
                clearTimeout(timer);
                resolve();
            });
        });
        for (const session of this.logins.values()) {
            session.child.terminate();
            pendingExits.push(awaitBoundedChildExit(session.child));
        }
        this.logins.clear();
        for (const conv of this.conversations.values()) {
            this.clearSteerState(conv, 'The harness provider was unloaded.');
            if (conv.turn === undefined)
                this.persistConversation(conv);
            else
                conv.turn.abandon('The harness provider was unloaded.');
        }
        this.conversations.clear();
        this.tenants.clear();
        const inFlightStarts = [...this.slots.values()]
            .map(slot => slot.starting)
            .filter((task) => task !== undefined);
        if (inFlightStarts.length > 0) {
            await Promise.allSettled(inFlightStarts);
        }
        for (const slot of this.slots.values()) {
            if (slot.process !== undefined) {
                pendingExits.push(slot.process.stop());
            }
            slot.process = undefined;
            slot.starting = undefined;
            slot.engineMode = undefined;
            slot.frontCwd = undefined;
            slot.state = 'idle';
        }
        await Promise.allSettled(pendingExits);
        if (this.warmupInFlight !== undefined) {
            await this.warmupInFlight.catch(() => undefined);
        }
        await this.bridge.close();
    }
    noteUsage(slot, usage) {
        if (usage === undefined)
            return;
        const input = Math.max(0, Math.round(usage.inputTokens ?? 0));
        const output = Math.max(0, Math.round(usage.outputTokens ?? 0));
        slot.usage.inputTokens += input;
        slot.usage.outputTokens += output;
        slot.usage.totalTokens += Math.max(0, Math.round(usage.totalTokens ?? input + output));
    }
    quotaRemainingFor(accountId, model, now) {
        const cachedQuota = this.quota.peekFor(accountId);
        if (cachedQuota?.status !== 'ok' || cachedQuota.groups.length === 0)
            return undefined;
        const focus = resolveModelQuota(cachedQuota, model);
        if (!focus.entitled)
            return undefined;
        return effectiveRemainingFraction(focus.group, now);
    }
    slotModelAndQuotaReady(accountId, model, now, minRemaining = QUOTA_EXHAUSTED_FRACTION) {
        if (!this.servesModel(accountId, model))
            return false;
        if (/argon/i.test(model) && this.pool.cooldownMs(accountId, 'argon', now) > 0)
            return false;
        const slot = this.slots.get(accountId);
        if (slot === undefined)
            return true;
        if (slot.relogin !== undefined)
            return false;
        if (slotDisablesModel(slot, model)) {
            return false;
        }
        if (slot.availableModels !== undefined && slot.availableModels.length > 0) {
            const anySlotListsModel = [...this.slots.values()].some(s => s.layout.enabled && s.availableModels?.some(m => m.id === model) === true);
            if (anySlotListsModel && !slot.availableModels.some(m => m.id === model)) {
                return false;
            }
        }
        const cachedQuota = this.quota.peekFor(accountId);
        if (cachedQuota?.status === 'ok' && cachedQuota.groups.length > 0) {
            const focus = resolveModelQuota(cachedQuota, model);
            if (!focus.entitled && focus.reason === 'model-not-entitled')
                return false;
            if (focus.group !== undefined && blockingExhaustedBucket(focus.group, now, minRemaining) !== undefined) {
                return false;
            }
        }
        return true;
    }
    slotCanServeModel(accountId, model, now = Date.now(), minRemaining = QUOTA_EXHAUSTED_FRACTION) {
        if (this.slots.get(accountId)?.verification !== undefined)
            return false;
        return this.slotModelAndQuotaReady(accountId, model, now, minRemaining);
    }
    slotBlockedOnlyByVerification(accountId, model, now = Date.now()) {
        if (this.slots.get(accountId)?.verification === undefined)
            return false;
        return this.slotModelAndQuotaReady(accountId, model, now, QUOTA_EXHAUSTED_FRACTION);
    }
    /**
     * Two-pass quota-aware account selector:
     * 1. Prefer accounts above the proactive low-quota threshold (`quotaSwitchThreshold%`),
     *    rotating away from a sticky account once its weekly or 5-hour window drops low
     *    while another healthier account can serve.
     * 2. Fall back to any non-exhausted account (`> 0.5%`) so remaining capacity is never
     *    wasted when every account is below the reserve threshold.
     */
    chooseAccountForModel(family, model, stickyId, now, options) {
        const reserveFraction = Math.max(QUOTA_EXHAUSTED_FRACTION, this.quotaSwitchThreshold() / 100);
        const quotaOf = (id) => this.quotaRemainingFor(id, model, now);
        const baseAccept = (layout) => options?.excluded?.has(layout.id) !== true
            && (options?.extraAccept === undefined || options.extraAccept(layout));
        if (reserveFraction > QUOTA_EXHAUSTED_FRACTION) {
            const preferred = this.pool.choose(family, stickyId, now, candidate => baseAccept(candidate) && this.slotCanServeModel(candidate.id, model, now, reserveFraction), options?.activeLoad, quotaOf);
            if (preferred !== undefined)
                return preferred;
        }
        return this.pool.choose(family, stickyId, now, candidate => baseAccept(candidate) && this.slotCanServeModel(candidate.id, model, now, QUOTA_EXHAUSTED_FRACTION), options?.activeLoad, quotaOf);
    }
    /**
     * Execute one DSH `agy_native` mirror tool call by awaiting the underlying
     * `agy` built-in tool's completion update (or waking on a background-wait
     * resumption / user interjection).
     * @param callId - DSH `tool-call` id emitted by {@link pumpStep}.
     * @param args - parsed mirror call arguments.
     * @param signal - DSH tool execution abort signal.
     * @returns lossless JSON summary for DSH's `tool/result`.
     */
    async executeNativeMirrorTool(callId, args, signal, sessionId) {
        let matchedConv;
        let matchedCall = undefined;
        for (const conv of this.conversations.values()) {
            if (sessionId !== undefined && conv.dshSessionId !== sessionId)
                continue;
            const fromTurn = conv.turn?.mirrorCalls.get(callId);
            if (fromTurn !== undefined) {
                matchedConv = conv;
                matchedCall = fromTurn;
                break;
            }
            const fromHandoff = conv.steerHandoff?.turn.mirrorCalls.get(callId);
            if (fromHandoff !== undefined) {
                matchedConv = conv;
                matchedCall = fromHandoff;
                break;
            }
        }
        if (!matchedConv || !matchedCall || matchedCall.tool !== args.tool
            || (args.acpCallId !== undefined && args.acpCallId !== matchedCall.acpToolCallId)) {
            throw new Error('Native tool mirror no longer belongs to this session');
        }
        const cancelOwner = () => {
            if (!matchedCall.settled && (matchedConv.turn?.mirrorCalls.get(callId) === matchedCall
                || matchedConv.steerHandoff?.turn.mirrorCalls.get(callId) === matchedCall)) {
                this.dropTurn(matchedConv, 'The harness cancelled this request.');
            }
        };
        if (signal?.aborted === true) {
            cancelOwner();
            throw new LlmError('Request aborted', 'ABORTED');
        }
        if (signal === undefined)
            return await matchedCall.result.promise;
        return await new Promise((resolve, reject) => {
            const onAbort = () => {
                cancelOwner();
                reject(new LlmError('Request aborted', 'ABORTED'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            matchedCall.result.promise.then((output) => {
                signal.removeEventListener('abort', onAbort);
                resolve(output);
            }, (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            });
        });
    }
    /** Whether native built-in tool mirroring (`agy_native`) is enabled. */
    mirrorNativeSteps() {
        const raw = this.overrides.mirrorNativeSteps ?? current(this.host.config.mirrorNativeSteps);
        return typeof raw === 'boolean' ? raw : true;
    }
    newTurn(conv, messages, engineMode, mirrorNativeTools) {
        const turn = new AcpTurn(this.nextTurnTag(messages), engineMode === 'native', mirrorNativeTools);
        turn.onBackgroundSubagent = (active) => {
            conv.backgroundSubagentActive = active;
        };
        return turn;
    }
    /**
     * Observe newly inserted DSH `next-step` inbox messages (`agent.steer` / `agent.inject`)
     * for a live session. When the main conversation is actively running an ACP prompt
     * (thinking or executing native built-in tools, not parked on a DSH MCP tool and not
     * mid-final prose), coalesce bursts briefly and forward a concurrent `session/prompt`
     * so `agy` yields the current step cleanly without cancelling in-flight tools.
     * When DSH is currently awaiting a mirrored `agy_native` tool (or `wait_background`),
     * release the mirror tool instead so DSH immediately advances to the next step and
     * hands the claimed interjection into the live ACP session.
     * @param dshSessionId - DSH session id.
     * @param inserted - messages inserted into `next-step`.
     */
    notifyNextStepInput(dshSessionId, inserted) {
        if (this.disposed || dshSessionId.length === 0 || inserted.length === 0)
            return;
        const conv = this.conversations.get(`${dshSessionId}|${MAIN_PURPOSE}`);
        if (conv === undefined || conv.engineMode !== 'native' || conv.sessionId === undefined || conv.process === undefined)
            return;
        const turn = conv.turn;
        if (turn === undefined || turn.finished || turn.promptEnded || turn.hasUnsettledParkedCalls())
            return;
        const foreground = inserted.filter(isForegroundSteerMessage);
        if (foreground.length === 0)
            return;
        for (const message of foreground) {
            const hasId = typeof message.id === 'string' && message.id.length > 0;
            if (hasId && conv.pendingSteerMessages.some(existing => existing.id === message.id)) {
                continue;
            }
            if (!hasId) {
                const fp = steerMessageFingerprint(message);
                if (conv.pendingSteerMessages.some(existing => steerMessageFingerprint(existing) === fp))
                    continue;
            }
            conv.pendingSteerMessages.push(message);
        }
        if (conv.steerHandoff !== undefined || turn.steerHandedOff || conv.steerDispatching)
            return;
        if (conv.steerTimer !== undefined)
            return;
        this.scheduleSteerDispatch(conv, Math.max(0, this.host.steerCoalesceMs ?? DEFAULT_STEER_COALESCE_MS));
    }
    scheduleSteerDispatch(conv, waitMs) {
        if (conv.steerTimer !== undefined || this.disposed)
            return;
        conv.steerTimer = setTimeout(() => {
            conv.steerTimer = undefined;
            void this.dispatchMidTurnSteer(conv);
        }, Math.max(0, waitMs));
        conv.steerTimer.unref?.();
    }
    /**
     * Observe a DSH `agent/inbox/spliced` cancellation (`outcome: 'canceled'`) for
     * `next-step`: clear buffered pending steers and timer so user-canceled queue
     * entries are never dispatched. An already-dispatched `steerHandoff` is kept
     * intact (since `removedCount` may only have removed a later queued item); if
     * the handed-off message itself was canceled, `attempt()` (`allSentClaimed`)
     * or `notifyTurnEnded` tears it down cleanly.
     * @param dshSessionId - DSH session id.
     */
    notifyNextStepCanceled(dshSessionId) {
        if (dshSessionId.length === 0)
            return;
        const conv = this.conversations.get(`${dshSessionId}|${MAIN_PURPOSE}`);
        if (conv === undefined)
            return;
        conv.steerCancelEpoch++;
        this.clearSteerTimer(conv);
        conv.pendingSteerMessages = [];
    }
    /**
     * Observe DSH `turn/end` for a session: clear any pending steer timer, drop an
     * unclaimed mid-turn steer handoff, and tear down any still-suspended tool-calls
     * turn (such as a released `wait_background` whose follow-up step was rejected).
     * @param dshSessionId - DSH session id.
     */
    notifyTurnEnded(dshSessionId) {
        if (dshSessionId.length === 0)
            return;
        const conv = this.conversations.get(`${dshSessionId}|${MAIN_PURPOSE}`);
        if (conv === undefined)
            return;
        this.clearSteerTimer(conv);
        conv.pendingSteerMessages = [];
        conv.backgroundSubagentActive = false;
        if (conv.steerHandoff !== undefined) {
            const handoff = conv.steerHandoff;
            this.clearSteerHandoffTimer(handoff);
            conv.steerHandoff = undefined;
            if (conv.turn === handoff.turn) {
                this.dropTurn(conv, 'The harness turn ended before claiming the mid-turn steer handoff.');
            }
            else {
                if (conv.sessionId !== undefined)
                    conv.process?.cancel(conv.sessionId);
                handoff.turn.abandon('The harness turn ended before claiming the mid-turn steer handoff.');
            }
        }
        if (conv.turn !== undefined
            && (!conv.turn.finished || conv.turn.hasUnsettledParkedCalls() || conv.turn.pendingMirrorCalls.size > 0)) {
            this.dropTurn(conv, 'The harness turn ended.');
        }
    }
    isOwned(conv) {
        return this.conversations.get(conv.key) === conv;
    }
    stoppedError(keepPersisted = true) {
        return new LlmError(keepPersisted ? 'The session was stopped.' : 'The session was deleted.', 'ABORTED');
    }
    /**
     * Release live ACP conversations and workers owned by stopped or deleted DSH
     * sessions (called from `workspace/session-stop` and `workspace/session-deleted`).
     * Keeps persisted `session-index.json` mappings when `keepPersisted` is true
     * (archive/stop) and removes them when false (permanent deletion).
     * @param sessionIds - DSH session ids to stop or delete.
     * @param keepPersisted - true to keep persisted session mappings for later unarchive.
     */
    async stopSessions(sessionIds, keepPersisted = true) {
        const idSet = new Set(sessionIds.filter(id => id.length > 0));
        if (idSet.size === 0)
            return;
        if (!keepPersisted) {
            for (const id of idSet)
                this.sessions.forget(id);
        }
        const matching = [];
        for (const conv of this.conversations.values()) {
            if (conv.dshSessionId !== undefined && idSet.has(conv.dshSessionId))
                matching.push(conv);
        }
        const reason = keepPersisted ? 'The session was stopped.' : 'The session was deleted.';
        for (const conv of matching) {
            if (keepPersisted && conv.turn === undefined && !conv.opening) {
                this.persistConversation(conv);
            }
            conv.promptGen++;
            this.conversations.delete(conv.key);
            this.turnBudgets.delete(conv);
            this.dropTurn(conv, reason, keepPersisted, 'ABORTED');
        }
        for (const conv of matching) {
            await this.resetSession(conv, keepPersisted);
        }
    }
    clearSteerTimer(conv) {
        if (conv.steerTimer !== undefined) {
            clearTimeout(conv.steerTimer);
            conv.steerTimer = undefined;
        }
    }
    clearSteerHandoffTimer(handoff) {
        if (handoff.orphanTimer !== undefined) {
            clearTimeout(handoff.orphanTimer);
            handoff.orphanTimer = undefined;
        }
    }
    clearSteerState(conv, reason) {
        this.clearSteerTimer(conv);
        conv.pendingSteerMessages = [];
        const handoff = conv.steerHandoff;
        if (handoff !== undefined) {
            this.clearSteerHandoffTimer(handoff);
            conv.steerHandoff = undefined;
            if (reason !== undefined) {
                if (conv.sessionId !== undefined && conv.turn !== handoff.turn)
                    conv.process?.cancel(conv.sessionId);
                handoff.turn.abandon(reason);
            }
        }
    }
    armToolBoundaryCancel(conv, turn, proc, sessionId) {
        if (turn.finished || conv.turn !== turn)
            return;
        if (turn.inFlightNativeTools.size === 0) {
            proc.cancel(sessionId);
            return;
        }
        turn.steerCancelPending = true;
        turn.onNativeToolSettled = () => {
            if (!turn.finished && turn.steerCancelPending && conv.turn === turn) {
                turn.steerCancelPending = false;
                turn.onNativeToolSettled = undefined;
                proc.cancel(sessionId);
            }
        };
    }
    async dispatchMidTurnSteer(conv) {
        if (this.disposed || conv.steerDispatching)
            return;
        const turn1 = conv.turn;
        const proc = conv.process;
        const sessionId = conv.sessionId;
        if (conv.steerHandoff !== undefined)
            return;
        if (turn1 === undefined
            || turn1.finished
            || turn1.promptEnded
            || turn1.hasUnsettledParkedCalls()
            || turn1.steerHandedOff
            || proc === undefined
            || sessionId === undefined) {
            conv.pendingSteerMessages = [];
            return;
        }
        // If DSH is currently awaiting a mirrored `agy_native` tool (or `wait_background`),
        // release the mirror tool so DSH immediately advances to Step N+1 and delivers
        // the claimed steer message(s) cleanly through `resumeAfterToolStep`.
        if (turn1.pendingMirrorCalls.size > 0) {
            conv.pendingSteerMessages = [];
            turn1.yieldPendingMirrorCallsForSteer();
            return;
        }
        // Never interrupt prose that is actively streaming with no active tools; wait
        // until text goes quiet for `proseQuietMs` so normal final answers finish intact,
        // while turns paused after a status line (e.g. waiting on a subagent) still steer.
        const proseQuietMs = Math.max(0, this.host.steerProseQuietMs ?? DEFAULT_STEER_PROSE_QUIET_MS);
        if (turn1.inFlightNativeTools.size === 0 && turn1.lastVisibleTextAt > 0) {
            const quietFor = Date.now() - turn1.lastVisibleTextAt;
            if (quietFor < proseQuietMs) {
                this.scheduleSteerDispatch(conv, Math.max(10, proseQuietMs - quietFor));
                return;
            }
        }
        const batch = conv.pendingSteerMessages.splice(0);
        if (batch.length === 0)
            return;
        const cancelEpoch = conv.steerCancelEpoch;
        conv.steerDispatching = true;
        try {
            let blocks;
            try {
                blocks = await inputPrompt(batch, this.safeReadImage, {
                    omitPureToolUpdates: true,
                    cloak: conv.promptCloak === true,
                });
            }
            catch (error) {
                this.host.log.warn(`antigravity-acp: failed to prepare mid-turn steer prompt: ${error instanceof Error ? error.message : String(error)}`);
                return;
            }
            // Re-check liveness and inbox cancellation after async image resolution.
            if (this.disposed
                || conv.steerCancelEpoch !== cancelEpoch
                || conv.turn !== turn1
                || turn1.finished
                || turn1.promptEnded
                || turn1.hasUnsettledParkedCalls()
                || turn1.steerHandedOff
                || conv.steerHandoff !== undefined
                || conv.process !== proc
                || conv.sessionId !== sessionId) {
                return;
            }
            if (turn1.pendingMirrorCalls.size > 0) {
                turn1.yieldPendingMirrorCallsForSteer();
                return;
            }
            if (turn1.inFlightNativeTools.size === 0 && turn1.lastVisibleTextAt > 0) {
                const quietFor = Date.now() - turn1.lastVisibleTextAt;
                if (quietFor < proseQuietMs) {
                    // Restore batch at head so ordering stays intact and retry after the quiet window.
                    conv.pendingSteerMessages.unshift(...batch);
                    this.scheduleSteerDispatch(conv, Math.max(10, proseQuietMs - quietFor));
                    return;
                }
            }
            const turn2 = this.newTurn(conv, batch, conv.engineMode ?? 'native', turn1.mirrorNativeTools);
            turn2.inheritNativeStateFrom(turn1);
            const sentIds = new Set(batch.map(m => (typeof m.id === 'string' ? m.id : '')).filter(id => id.length > 0));
            const sentFingerprints = new Set(batch.map(steerMessageFingerprint));
            const sentContentHashes = new Map();
            for (const m of batch) {
                if (typeof m.id === 'string' && m.id.length > 0) {
                    sentContentHashes.set(m.id, steerContentFingerprint(m));
                }
            }
            const gen2 = ++conv.promptGen;
            turn2.promptGen = gen2;
            const handoff = {
                turn: turn2,
                sentIds,
                sentFingerprints,
                sentContentHashes,
                promptGen: gen2,
                orphanTimer: undefined,
            };
            const orphanMs = this.host.steerHandoffOrphanMs ?? DEFAULT_STEER_HANDOFF_ORPHAN_MS;
            handoff.orphanTimer = setTimeout(() => {
                if (conv.steerHandoff !== handoff)
                    return;
                conv.steerHandoff = undefined;
                if (conv.turn === handoff.turn) {
                    this.dropTurn(conv, 'Unclaimed mid-turn steer handoff expired.');
                }
                else {
                    if (conv.sessionId !== undefined)
                        conv.process?.cancel(conv.sessionId);
                    handoff.turn.abandon('Unclaimed mid-turn steer handoff expired.');
                }
            }, orphanMs);
            handoff.orphanTimer.unref?.();
            this.clearSteerTimer(conv);
            conv.steerHandoff = handoff;
            turn1.steerHandedOff = true;
            const p2 = proc.prompt(sessionId, blocks).then((result) => {
                this.settlePromptSuccess(conv, turn2, gen2, result, handoff);
            }, (error) => {
                if (turn2.promptGen !== gen2)
                    return;
                // Only fall back to tool-boundary cancel when the CLI explicitly rejected
                // concurrent `session/prompt` while turn1 is still running; real quota/auth/
                // network errors must surface directly without cancelling live subagents.
                if (isConcurrentPromptRejection(error)) {
                    if (conv.steerHandoff === handoff) {
                        this.clearSteerHandoffTimer(handoff);
                        conv.steerHandoff = undefined;
                        if (conv.turn === turn1 && !turn1.promptEnded && !turn1.finished) {
                            this.host.log.info(`antigravity-acp: concurrent steer prompt rejected (${error instanceof Error ? error.message : String(error)}); falling back to tool-boundary yield`);
                            this.armToolBoundaryCancel(conv, turn1, proc, sessionId);
                            return;
                        }
                        // `turn1` already finished before this busy rejection arrived; drop the
                        // rejected handoff quietly so Step 2 sends cleanly on the now-idle session.
                        turn2.abandon('Concurrent steer prompt rejected as previous prompt ended; retrying on next step.');
                        if (conv.turn === turn2)
                            conv.turn = undefined;
                        return;
                    }
                    // Step 2 already claimed `handoff` before this late busy rejection arrived:
                    // resend in place on the same session rather than failing Step 2 with a spurious error.
                    if (conv.turn === turn2
                        && !this.disposed
                        && conv.process === proc
                        && conv.sessionId === sessionId
                        && !turn2.finished
                        && !turn2.abandoned) {
                        if (turn1.promptEnded || turn1.finished) {
                            this.host.log.info('antigravity-acp: claimed steer handoff rejected late as busy after previous turn ended; resending in place');
                            this.startPrompt(conv, proc, blocks);
                        }
                        else {
                            this.startConcurrentSteerPrompt(conv, proc, turn1, turn2, blocks);
                        }
                        return;
                    }
                }
                this.settlePromptError(conv, turn2, gen2, error, handoff);
            });
            const prevSettled = conv.promptSettled;
            conv.promptSettled = Promise.allSettled([prevSettled, p2]).then(() => undefined);
        }
        finally {
            conv.steerDispatching = false;
            if (!this.disposed
                && this.isOwned(conv)
                && conv.pendingSteerMessages.length > 0
                && conv.steerTimer === undefined
                && conv.steerHandoff === undefined
                && conv.turn !== undefined
                && !conv.turn.steerHandedOff
                && !conv.turn.finished
                && !conv.turn.promptEnded) {
                this.scheduleSteerDispatch(conv, Math.max(0, this.host.steerCoalesceMs ?? DEFAULT_STEER_COALESCE_MS));
            }
        }
    }
    /**
     * Stream one model step, failing over to another enabled account when the
     * chosen account hits a quota window or lacks model entitlement before any output is emitted.
     * @param options - the model request.
     * @yields stream chunks.
     */
    async *stream(options) {
        if (options.signal?.aborted === true) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
            return;
        }
        // An empty account list is a configuration the user can repair in one step
        // from the settings page, so it reports as a sign-in failure instead of
        // surfacing as a quota exhaustion with no account rows.
        if (!this.pool.list().some(layout => layout.enabled)) {
            throw new LlmError(labeled('AUTH', NO_ACCOUNT_MESSAGE), 'AUTH');
        }
        const declaredPurpose = options.purpose;
        const purpose = declaredPurpose !== undefined && declaredPurpose.length > 0 ? declaredPurpose : MAIN_PURPOSE;
        const scope = options.sessionId ?? `anon-${randomBytes(6).toString('hex')}`;
        const key = `${scope}|${purpose}`;
        const release = await this.mutex.acquire(key);
        const family = familyForModel(options.model);
        const cooldownKey = /argon/i.test(options.model) ? 'argon' : family;
        const attempted = new Set();
        const recheckedVerification = new Set();
        let conv;
        let emitted = false;
        try {
            conv = await this.acquireConversation(key, purpose, options.sessionId);
            conv.lastUsed = Date.now();
            for (;;) {
                if (!this.isOwned(conv) || options.signal?.aborted) {
                    yield { type: 'finish', reason: { kind: 'aborted', failure: { message: this.isOwned(conv) ? 'Request aborted' : 'The session was stopped.', code: 'ABORTED' } } };
                    return;
                }
                const now = Date.now();
                const liveByAccount = new Map();
                for (const c of this.conversations.values()) {
                    if (c.sessionId !== undefined && c.accountId !== undefined) {
                        liveByAccount.set(c.accountId, (liveByAccount.get(c.accountId) ?? 0) + 1);
                    }
                }
                const prevSticky = conv.accountId;
                const layout = this.chooseAccountForModel(family, options.model, conv.accountId, now, {
                    excluded: attempted,
                    activeLoad: id => liveByAccount.get(id) ?? 0,
                });
                if (layout === undefined) {
                    const pendingVerify = this.pool.list().find(c => c.enabled && !attempted.has(c.id) && !recheckedVerification.has(c.id)
                        && this.pool.cooldownMs(c.id, family, now) === 0
                        && this.slotBlockedOnlyByVerification(c.id, options.model, now));
                    if (pendingVerify !== undefined) {
                        recheckedVerification.add(pendingVerify.id);
                        const snap = await this.quotaFor(pendingVerify.id, true).catch(() => undefined);
                        if (snap?.status === 'ok' && this.slots.get(pendingVerify.id)?.verification === undefined) {
                            continue;
                        }
                    }
                    throw this.poolExhausted(family, attempted, options.model, cooldownKey);
                }
                if (prevSticky !== undefined && prevSticky !== layout.id && !attempted.has(prevSticky)) {
                    this.host.log.info(`antigravity-acp: proactively rotating ${conv.key} on ${options.model} from "${prevSticky}" to "${layout.id}"`);
                }
                const slot = this.slotFor(layout.id);
                try {
                    for await (const chunk of this.attempt(conv, slot, options)) {
                        emitted = true;
                        yield chunk;
                    }
                    return;
                }
                catch (error) {
                    if (!this.isOwned(conv)) {
                        throw error instanceof LlmError && error.code === 'ABORTED' ? error : this.stoppedError(true);
                    }
                    // Bad requests, aborts, and content safety refusals are not account failures, even if text mentions quota.
                    if (error instanceof LlmError && (error.code === 'INVALID_REQUEST' || error.code === 'ACP_SESSION_REBUILD' || error.code === 'CONTENT_REFUSED' || error.code === 'ABORTED'))
                        throw error;
                    if (error instanceof InterruptedNativeAction) {
                        if (failureCode(error.failure) === 'INVALID_REQUEST') {
                            throw LlmError.fromFailure({
                                code: 'NATIVE_ACTION_UNCERTAIN',
                                message: `${error.message} 原生工具可能已执行，为避免重复操作，未自动重放。请核对执行结果。`,
                            });
                        }
                        const retry = await this.recordPostEmitFailure(conv, slot, options.model, family, cooldownKey, attempted, error.failure);
                        // Preserve a terminal quota diagnostic when the pool cannot retry anyway.
                        const terminalQuota = retry === undefined && failureCode(error.failure) === 'QUOTA';
                        throw LlmError.fromFailure({
                            code: terminalQuota ? 'QUOTA' : 'NATIVE_ACTION_UNCERTAIN',
                            message: `Antigravity (${layout.id}, ${options.model}): ${error.message} 原生工具可能已执行，为避免重复操作，未自动重放。请核对执行结果后说明从哪里继续，系统将重新选择可用账号。`,
                        });
                    }
                    if (emitted) {
                        // Chunks were already delivered to the caller so we cannot replay this step
                        // inline, but we still record the account failure and release stickiness.
                        // When another healthy account can serve right now, return a fast retryable
                        // failure so the harness retry layer immediately re-runs this step on it.
                        const retryable = await this.recordPostEmitFailure(conv, slot, options.model, family, cooldownKey, attempted, error);
                        throw retryable ?? error;
                    }
                    if (attempted.has(layout.id))
                        throw error;
                    if (isUnknownModelFailure(error)) {
                        slot.disabledModels = [...new Set([...(slot.disabledModels ?? []), options.model])];
                        await this.failover(conv, slot, options.model, attempted, {
                            reject: () => error,
                            log: `antigravity-acp: account "${layout.id}" is not entitled to ${options.model}; failing over to another account`,
                            reason: 'The account serving this conversation does not offer the requested model.',
                        });
                        continue;
                    }
                    // Degraded-route failures ask the harness retry layer for the identical
                    // request instead of upstream quota: they must never cool an account
                    // down, park one, or fail the step over to another account.
                    if (isReanswerFailure(error))
                        throw error;
                    if (isVerificationFailure(error)) {
                        const message = error instanceof Error ? error.message : String(error);
                        slot.verification = { message, url: slot.verification?.url, at: Date.now() };
                        // The prompt error carries no link; Cloud Code's 403 does.
                        if (this.quotaSource() === 'cloudcode')
                            void this.quotaFor(layout.id, true).catch(() => undefined);
                        await this.failover(conv, slot, options.model, attempted, {
                            reject: () => {
                                this.host.log.warn(`antigravity-acp: account "${layout.id}" needs Google account verification (${message})`);
                                return mapError(error);
                            },
                            log: `antigravity-acp: account "${layout.id}" needs Google account verification (${message}); failing over to another account`,
                            reason: 'The account serving this conversation requires Google account verification.',
                        });
                        continue;
                    }
                    const code = failureCode(error);
                    if (code === 'AUTH') {
                        slot.relogin = { message: error instanceof Error ? error.message : String(error), at: Date.now() };
                        await this.failover(conv, slot, options.model, attempted, {
                            log: `antigravity-acp: account "${layout.id}" needs sign-in; checking other accounts`,
                            reason: 'The account serving this conversation requires signing in again.',
                        });
                        continue;
                    }
                    if (code === 'RATE_LIMIT') {
                        // Upstream overload, not an exhausted window: cool the account for
                        // the stated delay and fail over when someone else can serve the
                        // model; with no other account, rethrow so the harness retry layer
                        // asks upstream again instead of burning a whole family window.
                        const message = error instanceof Error ? error.message : String(error);
                        const retryAfterMs = retryAfterMsFromError(error);
                        await this.failover(conv, slot, options.model, attempted, {
                            reject: () => new LlmError(message, 'RATE_LIMIT', {
                                cause: error,
                                ...retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs },
                            }),
                            cool: () => {
                                const transientKey = cooldownKey === 'argon' && slot.subscriptionTier !== 'ULTRA' ? 'argon' : family;
                                this.pool.exhaust(layout.id, transientKey, Date.now() + (retryAfterMs ?? TRANSIENT_COOLDOWN_MS), message);
                            },
                            log: `antigravity-acp: account "${layout.id}" is briefly rate limited on ${options.model} (${message}); cooling down and moving to the next account`,
                            reason: 'The account serving this conversation is briefly rate limited.',
                        });
                        continue;
                    }
                    if (!isQuotaFailure(error))
                        throw error;
                    const message = error instanceof Error ? error.message : String(error);
                    const resetTime = resetTimeFromError(error);
                    await this.failover(conv, slot, options.model, attempted, {
                        cool: () => {
                            const parkKey = cooldownKey === 'argon' && slot.subscriptionTier !== 'ULTRA' ? 'argon' : family;
                            this.pool.exhaustFor(layout.id, parkKey, resetTime, message);
                            this.scheduleQuotaRefresh(layout.id, true);
                        },
                        log: `antigravity-acp: account "${layout.id}" cannot serve ${options.model} (${message}); moving to the next account`,
                        reason: 'The account serving this conversation ran out of quota.',
                    });
                }
            }
        }
        finally {
            release();
            if (conv !== undefined) {
                conv.opening = false;
                await this.afterStep(conv);
            }
        }
    }
    /**
     * Record an account failure that happened after chunks were already emitted
     * (for example XHigh streamed reasoning or a native tool trace before hitting
     * a 5-hour quota limit): park the exhausted account and detach stickiness so
     * the next retry or user turn automatically rotates to a healthy account.
     * When another healthy account can serve right now, returns a fast retryable
     * `RATE_LIMIT` error (`providerRetryAfterMs: 100`) so `dsh-llm-retry` retries
     * the step immediately on the fresh account instead of surfacing a hard stop.
     */
    async recordPostEmitFailure(conv, slot, model, family, cooldownKey, attempted, error) {
        if (isReanswerFailure(error))
            return undefined;
        const failoverRetry = (message) => {
            if (!this.hasAnotherAccount(slot.layout.id, attempted, model))
                return undefined;
            return new LlmError(labeled('RATE_LIMIT', `${message} (switching to another Antigravity account)`), 'RATE_LIMIT', {
                cause: error,
                providerRetryAfterMs: 100,
            });
        };
        if (isUnknownModelFailure(error)) {
            slot.disabledModels = [...new Set([...(slot.disabledModels ?? []), model])];
            this.dropTurn(conv, 'The account serving this conversation does not offer the requested model.');
            await this.resetSession(conv);
            conv.accountId = undefined;
            return failoverRetry(error instanceof Error ? error.message : String(error));
        }
        if (isVerificationFailure(error)) {
            const message = error instanceof Error ? error.message : String(error);
            slot.verification = { message, url: slot.verification?.url, at: Date.now() };
            if (this.quotaSource() === 'cloudcode')
                void this.quotaFor(slot.layout.id, true).catch(() => undefined);
            this.dropTurn(conv, 'The account serving this conversation requires Google account verification.');
            await this.resetSession(conv);
            conv.accountId = undefined;
            return failoverRetry(message);
        }
        const code = failureCode(error);
        if (code === 'AUTH') {
            const message = error instanceof Error ? error.message : String(error);
            slot.relogin = { message, at: Date.now() };
            this.dropTurn(conv, 'The account serving this conversation requires signing in again.');
            await this.resetSession(conv);
            conv.accountId = undefined;
            return failoverRetry(message);
        }
        if (code === 'RATE_LIMIT') {
            if (!this.hasAnotherAccount(slot.layout.id, attempted, model))
                return undefined;
            const message = error instanceof Error ? error.message : String(error);
            const retryAfterMs = retryAfterMsFromError(error);
            const transientKey = cooldownKey === 'argon' && slot.subscriptionTier !== 'ULTRA' ? 'argon' : family;
            this.pool.exhaust(slot.layout.id, transientKey, Date.now() + (retryAfterMs ?? TRANSIENT_COOLDOWN_MS), message);
            this.host.log.warn(`antigravity-acp: account "${slot.layout.id}" hit post-emit rate limit on ${model} (${message}); cooled down for next step`);
            this.dropTurn(conv, 'The account serving this conversation is briefly rate limited.');
            await this.resetSession(conv);
            conv.accountId = undefined;
            return failoverRetry(message);
        }
        if (!isQuotaFailure(error))
            return undefined;
        const message = error instanceof Error ? error.message : String(error);
        const resetTime = resetTimeFromError(error);
        const parkKey = cooldownKey === 'argon' && slot.subscriptionTier !== 'ULTRA' ? 'argon' : family;
        this.pool.exhaustFor(slot.layout.id, parkKey, resetTime, message);
        this.scheduleQuotaRefresh(slot.layout.id, true);
        this.host.log.warn(`antigravity-acp: account "${slot.layout.id}" hit post-emit quota limit on ${model} (${message}); parked for next step`);
        this.dropTurn(conv, 'The account serving this conversation ran out of quota.');
        await this.resetSession(conv);
        conv.accountId = undefined;
        return failoverRetry(message);
    }
    /**
     * Move one failed step to the next account: record the failure on the account
     * that served it, then reset the conversation so the retry opens a fresh ACP
     * session elsewhere.
     * @param conv - the conversation being served.
     * @param slot - the account whose attempt failed.
     * @param model - requested model id.
     * @param attempted - accounts already tried in this step.
     * @param outcome.reject - builds the error rethrown when no other account can serve the step; omitted when the account is parked unconditionally.
     * @param outcome.cool - records this account's own cooldown; omitted when the failure already marked the account (a model denial).
     * @param outcome.log - warning line for the server log.
     * @param outcome.reason - why the abandoned turn was dropped.
     */
    async failover(conv, slot, model, attempted, outcome) {
        if (outcome.reject !== undefined && !this.hasAnotherAccount(slot.layout.id, attempted, model))
            throw outcome.reject();
        attempted.add(slot.layout.id);
        outcome.cool?.();
        this.host.log.warn(outcome.log);
        this.dropTurn(conv, outcome.reason);
        await this.resetSession(conv);
        conv.accountId = undefined;
    }
    /**
     * Whether an account other than the failed one could still serve this step.
     * @param accountId - account whose attempt failed.
     * @param attempted - accounts already tried in this step.
     * @param model - requested model id.
     * @returns true when one enabled, untried account can serve the model now.
     */
    hasAnotherAccount(accountId, attempted, model) {
        const now = Date.now();
        const family = familyForModel(model);
        return this.pool.list().some(c => c.enabled
            && c.id !== accountId
            && !attempted.has(c.id)
            && this.pool.cooldownMs(c.id, family, now) === 0
            && this.slotCanServeModel(c.id, model, now));
    }
    /** One attempt of a step on one account; throws when that account cannot serve it. */
    async *attempt(conv, slot, options) {
        if (conv.accountId !== slot.layout.id) {
            this.dropTurn(conv, 'Rebuilding on another account.');
            await this.resetSession(conv);
            conv.accountId = slot.layout.id;
        }
        const desiredMode = this.engineMode();
        let promptCloak = this.effectivePromptCloak(desiredMode);
        let systemText;
        let preparedMessages;
        let nativeReq;
        let preferredNativeCwd;
        if (desiredMode === 'native') {
            nativeReq = prepareNativeRequest(options);
            systemText = nativeReq.rulesText;
            preparedMessages = nativeReq.messages;
            preferredNativeCwd = canonicalizeExistingDir(nativeReq.sessionContext.cwd);
        }
        else {
            const split = splitSystem(options, promptCloak);
            systemText = split.system;
            preparedMessages = split.messages;
        }
        const preCheckCwd = desiredMode === 'native'
            ? (preferredNativeCwd ?? canonicalizeExistingDir(slot.layout.workspace) ?? slot.layout.workspace)
            : slot.layout.workspace;
        if (conv.sessionId !== undefined
            && ((conv.engineMode !== undefined && conv.engineMode !== desiredMode)
                || (conv.promptCloak !== undefined && conv.promptCloak !== promptCloak)
                || (conv.sessionCwd !== undefined && conv.sessionCwd !== preCheckCwd))) {
            this.dropTurn(conv, 'Session engine mode, prompt cloaking, or working directory changed; rebuilding ACP session.');
            await this.resetSession(conv);
        }
        const proc = await this.ensureSlotReady(slot, desiredMode === 'native' ? preferredNativeCwd : undefined, conv);
        if (!this.isOwned(conv)) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'The session was stopped.', code: 'ABORTED' } } };
            return;
        }
        const engineMode = slot.engineMode ?? desiredMode;
        const activeCloak = this.effectivePromptCloak(engineMode);
        if (engineMode !== desiredMode || activeCloak !== promptCloak) {
            promptCloak = activeCloak;
            // Mode or cloaking flipped while ensureSlotReady awaited; align prepared request to the running state.
            if (engineMode === 'native') {
                nativeReq = prepareNativeRequest(options);
                systemText = nativeReq.rulesText;
                preparedMessages = nativeReq.messages;
                preferredNativeCwd = canonicalizeExistingDir(nativeReq.sessionContext.cwd);
            }
            else {
                nativeReq = undefined;
                const split = splitSystem(options, promptCloak);
                systemText = split.system;
                preparedMessages = split.messages;
            }
        }
        const effectiveCwd = engineMode === 'native'
            ? (preferredNativeCwd ?? canonicalizeExistingDir(slot.layout.workspace) ?? slot.layout.workspace)
            : slot.layout.workspace;
        const sandboxMode = engineMode === 'native'
            ? (nativeReq?.sessionContext.sandboxMode ?? 'workspace-write')
            : undefined;
        const writableRoots = engineMode === 'native'
            ? buildWritableRoots(effectiveCwd, nativeReq?.sessionContext ?? {})
            : [];
        if (conv.sessionId !== undefined
            && ((conv.engineMode !== undefined && conv.engineMode !== engineMode)
                || (conv.promptCloak !== undefined && conv.promptCloak !== promptCloak)
                || (conv.sessionCwd !== undefined && conv.sessionCwd !== effectiveCwd))) {
            this.dropTurn(conv, 'Session engine mode, prompt cloaking, or working directory changed; rebuilding ACP session.');
            await this.resetSession(conv);
        }
        const mirrorEnabled = engineMode === 'native' && conv.purpose === MAIN_PURPOSE && this.mirrorNativeSteps() && hasNativeMirrorTool(options.tools);
        const allActiveSchemas = resolveActiveToolSchemas(options.tools, preparedMessages);
        const askUserSchema = allActiveSchemas.find(t => t.name === ASK_USER_QUESTION_TOOL);
        const filteredTools = filterToolsForEngineMode(options.tools, engineMode);
        const activeSchemas = resolveActiveToolSchemas(filteredTools, preparedMessages);
        const tools = toBridgeTools(activeSchemas, promptCloak);
        conv.toolNames = new Set(tools.map(t => t.name));
        conv.askUserQuestionAvailable = askUserSchema !== undefined;
        conv.askUserQuestionTimed = isTimedAskUserQuestionSchema(askUserSchema);
        conv.sandboxMode = sandboxMode;
        conv.writableRoots = writableRoots;
        const effort = this.effectiveEffort(options.model, asEffort(options.reasoningEffort) ?? this.defaultEffort());
        const key = reanswerKey(options, `${String(promptCloak)}|${systemText}`);
        const turnKey = userTurnKey(options, preparedMessages);
        if (this.turnBudgets.get(conv)?.turnKey !== turnKey)
            this.turnBudgets.set(conv, { turnKey, granted: 0 });
        if (conv.reanswer.key !== key) {
            // A different request: a pending re-answer is stale, this one starts fresh.
            conv.reanswer.key = key;
            conv.reanswer.granted = 0;
            conv.reanswer.blocks = [];
            conv.reanswer.blocksAreReplay = false;
            conv.reanswer.awaiting = false;
            conv.reanswer.freshSession = false;
        }
        if (conv.reanswer.awaiting) {
            yield* this.reanswer(conv, slot, proc, options, effort, systemText, preparedMessages, activeSchemas, tools, engineMode, promptCloak, effectiveCwd, sandboxMode, writableRoots);
            return;
        }
        if (conv.steerHandoff !== undefined) {
            const handoff = conv.steerHandoff;
            this.clearSteerHandoffTimer(handoff);
            conv.steerHandoff = undefined;
            const priorTurn = conv.turn;
            const hasUndeliveredPriorMcp = priorTurn !== undefined
                && priorTurn !== handoff.turn
                && priorTurn.hasUnsettledParkedCalls();
            if (!hasUndeliveredPriorMcp
                && conv.sessionId !== undefined
                && !conv.dirty
                && conv.purpose === MAIN_PURPOSE
                && historyPrefixIntact(conv, systemText, preparedMessages)
                && conv.model === options.model
                && conv.effort === effort) {
                const known = conv.knownIds;
                const incoming = pendingInput(preparedMessages.slice(known.length), message => isOwnMessage(message, this.host.config.provider, conv.issuedIds));
                const incomingById = new Map();
                for (const m of incoming) {
                    if (typeof m.id === 'string' && m.id.length > 0)
                        incomingById.set(m.id, m);
                }
                const incomingIds = new Set(incomingById.keys());
                const incomingFingerprints = new Set(incoming.map(steerMessageFingerprint));
                const contentUnchanged = [...handoff.sentContentHashes.entries()].every(([id, hash]) => {
                    const claimed = incomingById.get(id);
                    return claimed !== undefined && steerContentFingerprint(claimed) === hash;
                });
                const hasRealMcpToolResult = incoming.some(m => m.role === 'tool' && !isMirroredToolResult(preparedMessages, m.toolCallId));
                const allSentClaimed = !hasRealMcpToolResult
                    && [...handoff.sentIds].every(id => incomingIds.has(id))
                    && [...handoff.sentFingerprints].every(fp => incomingFingerprints.has(fp))
                    && contentUnchanged;
                if (incoming.length > 0 && allSentClaimed) {
                    if (priorTurn !== undefined && priorTurn !== handoff.turn) {
                        handoff.turn.inheritNativeStateFrom(priorTurn);
                    }
                    conv.turn = handoff.turn;
                    const handoffSessionId = conv.sessionId;
                    conv.pendingSteerMessages = conv.pendingSteerMessages.filter((m) => {
                        if (typeof m.id === 'string' && m.id.length > 0)
                            return !incomingIds.has(m.id);
                        return !incomingFingerprints.has(steerMessageFingerprint(m));
                    });
                    this.clearSteerTimer(conv);
                    const unsent = incoming.filter((m) => {
                        if (m.role === 'tool')
                            return false;
                        if (m.role === 'developer' && m.content.length > 0 && m.content.every(b => b.type === 'tool-addition' || b.type === 'tool-removal')) {
                            return false;
                        }
                        if (m.role === 'user' && !isForegroundSteerMessage(m))
                            return false;
                        if (typeof m.id === 'string' && m.id.length > 0)
                            return !handoff.sentIds.has(m.id);
                        return !handoff.sentFingerprints.has(steerMessageFingerprint(m));
                    });
                    const toolDelta = consumeToolDelta(conv, tools);
                    let handoffStillValid = true;
                    // Preserve a failed pre-dispatched handoff (including `[text, error]`) so `pump()`
                    // surfaces the error (e.g. QUOTA failover) instead of discarding it under `unsent`.
                    const handoffFailed = handoff.turn.promptError !== undefined;
                    if (!handoffFailed && (unsent.length > 0 || toolDelta.length > 0)) {
                        conv.steerDispatching = true;
                        try {
                            const extraBlocks = unsent.length > 0
                                ? await inputPrompt(unsent, this.safeReadImage, { omitPureToolUpdates: true, cloak: promptCloak })
                                : [];
                            if (this.disposed
                                || !this.isOwned(conv)
                                || Boolean(options.signal?.aborted)
                                || conv.turn !== handoff.turn
                                || conv.process !== proc
                                || conv.sessionId !== handoffSessionId
                                || handoff.turn.abandoned
                                || conv.steerHandoff !== undefined
                                || handoff.turn.steerHandedOff) {
                                handoffStillValid = false;
                            }
                            else if (handoff.turn.hasUnsettledParkedCalls()) {
                                // An MCP tool call parked on `handoff.turn` during async image reads: stay on
                                // `handoff.turn` to deliver that MCP work first and flush unsent/toolDelta in `deliverResults`.
                                handoff.turn.deferredSteerExtras.push(...unsent);
                                if (toolDelta.length > 0)
                                    handoff.turn.deferredToolDeltas.push(toolDelta);
                            }
                            else {
                                if (toolDelta.length > 0)
                                    extraBlocks.unshift({ type: 'text', text: `${toolDelta}\n\n` });
                                if (extraBlocks.length > 0) {
                                    if (this.isTurnLive(handoff.turn)) {
                                        const turn3 = this.newTurn(conv, preparedMessages, engineMode, mirrorEnabled);
                                        turn3.inheritNativeStateFrom(handoff.turn);
                                        for (const ev of handoff.turn.drainBufferedVisibleEvents())
                                            turn3.events.push(ev);
                                        handoff.turn.steerHandedOff = true;
                                        conv.turn = turn3;
                                        this.startConcurrentSteerPrompt(conv, proc, handoff.turn, turn3, extraBlocks);
                                    }
                                    else if (handoff.turn.promptError === undefined) {
                                        // Pre-dispatched turn2 already completed before Step 2 attached;
                                        // preserve any buffered visible prose and open a fresh in-place turn for the delta.
                                        await Promise.race([conv.promptSettled, delay(3_000)]);
                                        if (this.disposed
                                            || !this.isOwned(conv)
                                            || Boolean(options.signal?.aborted)
                                            || conv.turn !== handoff.turn
                                            || conv.process !== proc
                                            || conv.sessionId !== handoffSessionId
                                            || handoff.turn.abandoned
                                            || conv.steerHandoff !== undefined) {
                                            handoffStillValid = false;
                                        }
                                        else if (handoff.turn.hasUnsettledParkedCalls()) {
                                            handoff.turn.deferredSteerExtras.push(...unsent);
                                            if (toolDelta.length > 0)
                                                handoff.turn.deferredToolDeltas.push(toolDelta);
                                        }
                                        else if (handoff.turn.promptError === undefined) {
                                            const turn3 = this.newTurn(conv, preparedMessages, engineMode, mirrorEnabled);
                                            turn3.inheritNativeStateFrom(handoff.turn);
                                            for (const ev of handoff.turn.drainBufferedVisibleEvents())
                                                turn3.events.push(ev);
                                            conv.turn = turn3;
                                            this.startPrompt(conv, proc, extraBlocks);
                                        }
                                    }
                                }
                            }
                        }
                        finally {
                            conv.steerDispatching = false;
                        }
                    }
                    if (!handoffStillValid) {
                        // If this request was aborted while it still owns `handoff.turn`, cancel and tear down
                        // that turn cleanly instead of leaving an orphan prompt running; if ownership already
                        // transferred to a newer turn/session, leave the new owner untouched.
                        if (Boolean(options.signal?.aborted)
                            && conv.turn === handoff.turn
                            && conv.process === proc
                            && conv.sessionId === handoffSessionId
                            && !handoff.turn.abandoned) {
                            this.dropTurn(conv, 'The harness cancelled this request.');
                        }
                        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
                        return;
                    }
                    if (!this.disposed
                        && this.isOwned(conv)
                        && conv.pendingSteerMessages.length > 0
                        && conv.steerTimer === undefined
                        && conv.steerHandoff === undefined
                        && conv.turn !== undefined
                        && !conv.turn.steerHandedOff
                        && !conv.turn.finished
                        && !conv.turn.promptEnded) {
                        this.scheduleSteerDispatch(conv, this.host.steerCoalesceMs ?? DEFAULT_STEER_COALESCE_MS);
                    }
                    conv.reanswer.key = key;
                    conv.reanswer.blocks = [];
                    conv.reanswer.blocksAreReplay = false;
                    conv.reanswer.awaiting = false;
                    conv.reanswer.freshSession = false;
                    this.lastAccount = slot.layout.id;
                    this.pool.touch(slot.layout.id);
                    yield* this.pump(conv, slot, proc, options, effort, { nextKnownIds: messageIds(preparedMessages) });
                    return;
                }
            }
            if (hasUndeliveredPriorMcp) {
                // An MCP call parked on `priorTurn` must receive its DSH tool result; drop only the premature handoff.
                handoff.turn.abandon('Mid-turn steer handoff deferred to deliver pending MCP tool results.');
            }
            else {
                if (priorTurn !== undefined && priorTurn !== handoff.turn) {
                    priorTurn.abandon('Mid-turn steer handoff superseded by rewritten history or model change.');
                }
                conv.turn = handoff.turn;
                this.dropTurn(conv, 'Mid-turn steer handoff superseded by rewritten history or model change.');
            }
        }
        if (conv.turn !== undefined && (conv.turn.pendingCalls.size > 0 || conv.turn.pendingMirrorCalls.size > 0)) {
            if (!historyPrefixIntact(conv, systemText, preparedMessages)) {
                this.dropTurn(conv, 'The conversation history was compacted or rewritten; rebuilding the session from the harness history.');
            }
            else {
                const resumeOutcome = await this.resumeAfterToolStep(conv, slot, preparedMessages, proc, tools, promptCloak, engineMode, mirrorEnabled, options.signal);
                if (resumeOutcome === 'resumed') {
                    if (conv.reanswer.key !== key) {
                        conv.reanswer.key = key;
                        conv.reanswer.blocks = [];
                        conv.reanswer.blocksAreReplay = false;
                        conv.reanswer.awaiting = false;
                        conv.reanswer.freshSession = false;
                    }
                    yield* this.pump(conv, slot, proc, options, effort, { nextKnownIds: messageIds(preparedMessages) });
                    return;
                }
                if (resumeOutcome === 'lost') {
                    yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
                    return;
                }
                this.dropTurn(conv, 'The conversation history changed; the harness restarted this turn.');
            }
        }
        else if (conv.turn !== undefined) {
            this.dropTurn(conv, 'Superseded by a newer request.');
        }
        let resumedFromDisk = false;
        if (conv.sessionId === undefined && !conv.dirty && conv.purpose === MAIN_PURPOSE && conv.dshSessionId !== undefined) {
            resumedFromDisk = await this.tryResumePersistedSession(conv, slot, engineMode, promptCloak, effectiveCwd, systemText, preparedMessages, activeSchemas, proc);
        }
        const plan = planPrompt(conv, systemText, preparedMessages, this.host.config.provider);
        if (plan.rebuild)
            await this.resetSession(conv);
        conv.sandboxMode = sandboxMode;
        conv.writableRoots = writableRoots;
        const freshSession = conv.sessionId === undefined;
        if (freshSession) {
            conv.systemHash = digest(systemText);
            await this.openSession(conv, slot, engineMode, promptCloak, effectiveCwd, systemText, activeSchemas, tools, proc);
        }
        const switched = await this.select(conv, proc, options.model, effort);
        const settleMs = this.host.config.coldSwitchSettleMs ?? 80;
        if ((freshSession || resumedFromDisk) && switched && settleMs > 0) {
            await new Promise(resolve => setTimeout(resolve, settleMs));
        }
        const replayBudget = slot.preflight?.unlock.status === 'unlocked'
            ? UNLOCKED_REPLAY_BUDGET_BYTES
            : LOCKED_REPLAY_BUDGET_BYTES;
        let blocks;
        if (plan.rebuild) {
            blocks = await replayPrompt(plan.history, plan.input, this.host.readImage, replayBudget, promptCloak);
        }
        else {
            blocks = await inputPrompt(plan.input, this.host.readImage, { omitPureToolUpdates: true, cloak: promptCloak });
            const toolDelta = consumeToolDelta(conv, tools);
            if (toolDelta.length > 0)
                blocks.unshift({ type: 'text', text: `${toolDelta}\n\n` });
        }
        if (!this.isOwned(conv) || conv.sessionId === undefined) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'The session was stopped.', code: 'ABORTED' } } };
            return;
        }
        if (options.signal?.aborted) {
            await this.resetSession(conv);
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
            return;
        }
        const nextKnownIds = messageIds(preparedMessages);
        conv.reportedToolCalls.clear();
        conv.turn = this.newTurn(conv, preparedMessages, engineMode, mirrorEnabled);
        conv.health.beginTurn();
        // Record the request this prompt belongs to; a rebuild above (which
        // replaced the whole bookkeeping object) already cleared it.
        conv.reanswer.key = key;
        conv.reanswer.blocks = blocks;
        conv.reanswer.blocksAreReplay = plan.rebuild;
        conv.reanswer.awaiting = false;
        conv.reanswer.freshSession = false;
        if (conv.sessionId !== undefined)
            this.pinUsageCursors(conv, sessionDbPath(slot.layout.geminiDir, conv.sessionId));
        this.lastAccount = slot.layout.id;
        this.pool.touch(slot.layout.id);
        this.startPrompt(conv, proc, blocks);
        yield* this.pump(conv, slot, proc, options, effort, { nextKnownIds });
    }
    /**
     * Re-send one request that DSH retried after a degraded attempt: continue the
     * warm ACP session with the reroll notice, or — when the degraded attempt never
     * completed a round in a cold session, or the same session's reroll already
     * failed once and the fallback pool's block cache keeps matching its prefix —
     * replace the session and re-send the original prompt (cold) or a full history
     * replay (warm).
     * @param conv - the conversation whose bookkeeping holds the pending record.
     * @param slot - account serving this conversation.
     * @param proc - its ACP front.
     * @param options - the repeated request.
     * @param effort - resolved reasoning effort.
     * @param system - request system text.
     * @param messages - prepared conversation messages.
     * @param activeSchemas - tools active for this step.
     * @param tools - their bridge descriptors.
     * @param engineMode - active engine mode.
     * @param promptCloak - whether outgoing prompts and tool descriptions are cloaked.
     * @param effectiveCwd - working directory for the ACP session.
     * @param sandboxMode - extracted file sandbox mode in `native` mode.
     * @param writableRoots - writable roots under `workspace-write` in `native` mode.
     * @yields stream chunks of the re-answer.
     */
    async *reanswer(conv, slot, proc, options, effort, system, messages, activeSchemas, tools, engineMode, promptCloak, effectiveCwd, sandboxMode, writableRoots) {
        const state = conv.reanswer;
        const reanswerMessages = engineMode === 'native' ? messages : options.messages;
        const fresh = state.freshSession || conv.sessionId === undefined;
        const original = state.blocks;
        state.awaiting = false;
        state.freshSession = false;
        conv.reportedToolCalls.clear();
        conv.health.beginTurn();
        let blocks;
        if (fresh) {
            // A cold session that never finished a round is replaced with its own prompt
            // replayed verbatim; a session whose recorded blocks were incremental gets a
            // full history replay instead, so escaping the poisoned session never loses
            // the conversation that session was already carrying.
            const replayEscaped = state.blocksAreReplay !== true;
            await this.resetSession(conv);
            const plan = replayEscaped
                ? planPrompt(conv, system, reanswerMessages, this.host.config.provider)
                : undefined;
            conv.reanswer.key = state.key;
            conv.reanswer.granted = state.granted;
            conv.reanswer.blocks = original;
            conv.reanswer.blocksAreReplay = state.blocksAreReplay;
            conv.systemHash = digest(system);
            // Tag the replayed system text so the fresh session's first 2048-token block hashes
            // differently upstream: the fallback pool's prefix cache no longer matches this request.
            await this.openSession(conv, slot, engineMode, promptCloak, effectiveCwd, `[reanswer:${conv.tag}:${state.granted}]\n\n${system}`, activeSchemas, tools, proc);
            const freshDb = sessionDbPath(slot.layout.geminiDir, conv.sessionId);
            this.pinUsageCursors(conv, freshDb);
            await this.select(conv, proc, options.model, effort);
            if (plan !== undefined) {
                const replayBudget = slot.preflight?.unlock.status === 'unlocked'
                    ? UNLOCKED_REPLAY_BUDGET_BYTES
                    : LOCKED_REPLAY_BUDGET_BYTES;
                blocks = await replayPrompt(plan.history, plan.input, this.host.readImage, replayBudget, promptCloak);
                // A later replacement of this session must re-send the full replay, not the
                // stale incremental input the replaced session was originally sent.
                conv.reanswer.blocks = blocks;
                conv.reanswer.blocksAreReplay = true;
            }
            else {
                blocks = original.length > 0 ? original : [{ type: 'text', text: REROLL_CONTINUATION_PROMPT }];
            }
        }
        else {
            conv.promptGen++;
            await Promise.race([conv.promptSettled, delay(3_000)]);
            blocks = [{ type: 'text', text: REROLL_CONTINUATION_PROMPT }];
        }
        if (!this.isOwned(conv) || conv.sessionId === undefined || options.signal?.aborted) {
            if (this.isOwned(conv) && options.signal?.aborted) {
                await this.resetSession(conv);
            }
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: this.isOwned(conv) ? 'Request aborted' : 'The session was stopped.', code: 'ABORTED' } } };
            return;
        }
        conv.sandboxMode = sandboxMode;
        conv.writableRoots = writableRoots;
        const mirrorEnabled = engineMode === 'native' && conv.purpose === MAIN_PURPOSE && this.mirrorNativeSteps() && hasNativeMirrorTool(options.tools);
        conv.turn = this.newTurn(conv, reanswerMessages, engineMode, mirrorEnabled);
        this.lastAccount = slot.layout.id;
        this.pool.touch(slot.layout.id);
        this.startPrompt(conv, proc, blocks);
        yield* this.pump(conv, slot, proc, options, effort, { nextKnownIds: messageIds(reanswerMessages) });
    }
    async tryResumePersistedSession(conv, slot, engineMode, promptCloak, effectiveCwd, system, messages, activeSchemas, proc) {
        const dshId = conv.dshSessionId;
        if (dshId === undefined)
            return false;
        const persisted = this.sessions.get(dshId);
        if (persisted === undefined || persisted.accountId !== slot.layout.id)
            return false;
        if ((persisted.engineMode ?? 'bridge') !== engineMode) {
            this.sessions.forget(dshId);
            return false;
        }
        if (persisted.promptCloak !== promptCloak) {
            this.sessions.forget(dshId);
            return false;
        }
        if ((persisted.sessionCwd ?? slot.layout.workspace) !== effectiveCwd) {
            this.sessions.forget(dshId);
            return false;
        }
        if (persisted.systemHash !== digest(system)) {
            this.sessions.forget(dshId);
            return false;
        }
        if (persisted.knownIds.length > messages.length
            || !persisted.knownIds.every((id, idx) => messages[idx]?.id === id)) {
            this.sessions.forget(dshId);
            return false;
        }
        const issued = new Set(persisted.issuedIds);
        const rest = pendingInput(messages.slice(persisted.knownIds.length), message => isOwnMessage(message, this.host.config.provider, issued));
        if (rest.length === 0) {
            this.sessions.forget(dshId);
            return false;
        }
        const caps = proc.initializeResult?.agentCapabilities;
        const dbExists = existsSync(sessionDbPath(slot.layout.geminiDir, persisted.acpSessionId));
        if (!dbExists && caps?.loadSession !== true && caps?.sessionCapabilities?.load === undefined) {
            return false;
        }
        conv.reportedToolCalls.clear();
        conv.advertisedTools = persisted.advertisedTools.map(t => ({ ...t }));
        conv.advertisedToolNames = new Set(persisted.advertisedTools.map(t => t.name));
        conv.knownTools = new Map(persisted.knownTools);
        conv.engineMode = engineMode;
        conv.promptCloak = promptCloak;
        conv.sessionCwd = effectiveCwd;
        const mount = this.mountConversationBridge(conv, slot, engineMode, promptCloak, system, activeSchemas);
        this.pool.touch(slot.layout.id);
        try {
            const result = await proc.loadSession({
                sessionId: persisted.acpSessionId,
                cwd: effectiveCwd,
                mcpServers: mount.mcpServers,
                _meta: { antigravity: { systemPrompt: { append: mount.systemAppend } } },
            }, mount.listener, 60_000);
            const loadedId = result.sessionId || persisted.acpSessionId;
            if (!this.isOwned(conv)) {
                void proc.closeSession(loadedId);
                detachBridge(conv, tenant => this.releaseTenant(tenant));
                throw this.stoppedError(true);
            }
            conv.sessionId = loadedId;
            conv.process = proc;
            conv.engineMode = engineMode;
            conv.promptCloak = promptCloak;
            conv.sessionCwd = effectiveCwd;
            conv.configOptions = result.configOptions ?? [];
            conv.systemHash = persisted.systemHash;
            conv.knownIds = [...persisted.knownIds];
            conv.issuedIds = new Set(persisted.issuedIds);
            conv.model = undefined;
            conv.effort = undefined;
            conv.dirty = false;
            this.observeSlotCatalog(slot, result.configOptions, result.models?.availableModels);
            return true;
        }
        catch (error) {
            conv.engineMode = undefined;
            conv.promptCloak = undefined;
            conv.sessionCwd = undefined;
            detachBridge(conv, tenant => this.releaseTenant(tenant));
            if (!this.isOwned(conv)) {
                throw error instanceof LlmError && error.code === 'ABORTED' ? error : this.stoppedError(true);
            }
            this.sessions.forget(dshId);
            this.host.log.info(`antigravity-acp: session/load unavailable for ${persisted.acpSessionId} (${error instanceof Error ? error.message : String(error)}); falling back to session/new`);
            return false;
        }
    }
    /** Explain why no account could serve a step, one line per account. */
    poolExhausted(family, attempted, model, cooldownKey) {
        const now = Date.now();
        const cooldownOf = (accountId) => {
            const familyRemaining = this.pool.cooldownMs(accountId, family, now);
            const argonRemaining = cooldownKey === 'argon' || /argon/i.test(model) ? this.pool.cooldownMs(accountId, 'argon', now) : 0;
            return { remaining: Math.max(familyRemaining, argonRemaining), familyRemaining, argonRemaining };
        };
        const entitledEnabled = this.pool.list().filter(layout => layout.enabled && this.servesModel(layout.id, model) && !this.accountDeniesModel(layout.id, model));
        if (entitledEnabled.length > 0
            && entitledEnabled.every(layout => this.slots.get(layout.id)?.verification !== undefined && cooldownOf(layout.id).remaining <= 0)) {
            const first = this.slots.get(entitledEnabled[0].id).verification;
            return mapError(new Error(first.message));
        }
        if (entitledEnabled.length > 0 && entitledEnabled.every(layout => this.slots.get(layout.id)?.relogin !== undefined)) {
            return new LlmError(labeled('AUTH', `Sign in again in Settings → Antigravity: ${entitledEnabled.map(row => row.id).join(', ')}.`), 'AUTH');
        }
        let retryAfterMs;
        const rows = this.pool.list().map((layout) => {
            const failed = attempted.has(layout.id) ? ' (failed this step)' : '';
            if (!layout.enabled)
                return `${layout.id} disabled${failed}`;
            if (!this.servesModel(layout.id, model) || this.accountDeniesModel(layout.id, model)) {
                return `${layout.id} not entitled to ${model}${failed}`;
            }
            const { remaining, familyRemaining, argonRemaining } = cooldownOf(layout.id);
            if (this.slots.get(layout.id)?.relogin !== undefined)
                return `${layout.id} needs sign-in${failed}`;
            if (this.slots.get(layout.id)?.verification !== undefined && remaining <= 0) {
                return `${layout.id} needs Google account verification${failed}`;
            }
            if (remaining <= 0) {
                const cached = this.quota.peekFor(layout.id);
                const focus = cached?.status === 'ok' ? resolveModelQuota(cached, model) : undefined;
                const blocked = focus?.entitled === true ? blockingExhaustedBucket(focus.group, now, QUOTA_EXHAUSTED_FRACTION) : undefined;
                if (blocked !== undefined) {
                    const waitMs = blocked.resetMs !== undefined && blocked.resetMs > now ? blocked.resetMs - now : undefined;
                    if (waitMs !== undefined)
                        retryAfterMs = retryAfterMs === undefined ? waitMs : Math.min(retryAfterMs, waitMs);
                    const windowTag = blocked.kind === 'weekly' ? 'weekly' : (blocked.bucket.window || '5h');
                    const suffix = waitMs === undefined ? '' : ` ${Math.ceil(waitMs / 60_000)}m`;
                    return `${layout.id} ${windowTag} quota exhausted${suffix}${failed}`;
                }
                return `${layout.id} unavailable${failed}`;
            }
            const parkedBucket = argonRemaining > familyRemaining ? 'argon' : family;
            const reason = this.pool.cooldownReason(layout.id, parkedBucket, now);
            const detail = reason === undefined || reason.length === 0 ? '' : ` (last error: ${reason.slice(0, 160)})`;
            const parked = `${layout.id} parked ${Math.ceil(remaining / 60_000)}m${detail}${failed}`;
            retryAfterMs = retryAfterMs === undefined ? remaining : Math.min(retryAfterMs, remaining);
            return parked;
        });
        const message = `No Antigravity account can serve ${model} right now: ${rows.length > 0 ? rows.join('; ') : 'none configured'}`;
        return new LlmError(labeled('RATE_LIMIT', message), 'RATE_LIMIT', retryAfterMs === undefined ? undefined : { providerRetryAfterMs: retryAfterMs });
    }
    async acquireConversation(key, purpose, dshSessionId) {
        const existing = this.conversations.get(key);
        if (existing !== undefined) {
            existing.opening = true;
            return existing;
        }
        const unlock = await this.capacityMutex.acquire('capacity');
        try {
            const again = this.conversations.get(key);
            if (again !== undefined) {
                again.opening = true;
                return again;
            }
            const max = Math.max(1, this.host.config.maxLiveSessions);
            if (this.conversations.size >= max) {
                const idle = [...this.conversations.values()]
                    .filter(c => c.turn === undefined && !c.opening)
                    .sort((a, b) => a.lastUsed - b.lastUsed);
                while (this.conversations.size >= max && idle.length > 0) {
                    const victim = idle.shift();
                    this.persistConversation(victim);
                    this.conversations.delete(victim.key);
                    await this.resetSession(victim, true);
                }
            }
            if (this.conversations.size >= max) {
                throw new LlmError(labeled('RATE_LIMIT', `CAPACITY_EXCEEDED: maxLiveSessions (${max}) reached`), 'RATE_LIMIT');
            }
            const conv = this.createConversation(key, purpose, dshSessionId);
            conv.opening = true;
            return conv;
        }
        finally {
            unlock();
        }
    }
    createConversation(key, purpose, dshSessionId) {
        const cleanDshId = dshSessionId !== undefined && dshSessionId.length > 0 ? dshSessionId : undefined;
        const persistedAccount = purpose === MAIN_PURPOSE && cleanDshId !== undefined
            ? this.sessions.get(cleanDshId)?.accountId
            : undefined;
        const conv = {
            key,
            dshSessionId: cleanDshId,
            isSubagent: cleanDshId !== undefined && this.host.isSubagentSession?.(cleanDshId) === true,
            purpose,
            tag: randomBytes(3).toString('hex'),
            accountId: persistedAccount !== undefined && this.slots.has(persistedAccount) ? persistedAccount : undefined,
            tenantKey: undefined,
            tenantSecret: undefined,
            sessionId: undefined,
            process: undefined,
            engineMode: undefined,
            promptCloak: undefined,
            sessionCwd: undefined,
            sandboxMode: undefined,
            writableRoots: [],
            configOptions: [],
            systemHash: undefined,
            advertisedTools: [],
            advertisedToolNames: new Set(),
            knownTools: new Map(),
            toolNames: new Set(),
            askUserQuestionAvailable: false,
            askUserQuestionTimed: false,
            reportedToolCalls: new Map(),
            opening: false,
            usageSource: undefined,
            genMetaCursor: -1,
            usageCursor: -1,
            backfilledSteps: 0,
            health: new RouteHealth(purpose === MAIN_PURPOSE, () => this.fastDecodeWallTps()),
            reanswer: freshReanswer(),
            promptGen: 0,
            promptSettled: Promise.resolve(),
            knownIds: undefined,
            issuedIds: new Set(),
            turn: undefined,
            pendingSteerMessages: [],
            steerTimer: undefined,
            steerDispatching: false,
            steerCancelEpoch: 0,
            steerHandoff: undefined,
            backgroundSubagentActive: false,
            dirty: false,
            lastUsed: Date.now(),
            model: undefined,
            effort: undefined,
        };
        this.conversations.set(key, conv);
        return conv;
    }
    async startSlot(slot, preferredCwd) {
        if (this.disposed)
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        slot.state = 'starting';
        slot.error = undefined;
        const engineMode = this.engineMode();
        slot.engineMode = engineMode;
        let proc;
        try {
            const preflight = await this.runPreflightSlot(slot, engineMode);
            if (this.disposed)
                throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
            // Preflight may be cached across a terminal login. Single-process ACP
            // resolves its credentials at startup, before the first session/new.
            slot.env = accountEnv(slot.layout);
            if (!syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, this.mirrorsCliToken(slot, slot.env), slot.env)) {
                throw new LlmError('Antigravity CLI signed out. Sign in again before starting a session.', 'AUTH');
            }
            const login = this.frontLogin(slot.layout, slot.env);
            syncBridgeAgent(preflight.home, engineMode);
            await this.bridge.start();
            if (this.disposed)
                throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
            const defaultWorkspace = engineMode === 'native'
                ? (canonicalizeExistingDir(preflight.workspace) ?? preflight.workspace)
                : preflight.workspace;
            const frontCwd = engineMode === 'native' && preferredCwd !== undefined
                ? (canonicalizeExistingDir(preferredCwd) ?? defaultWorkspace)
                : defaultWorkspace;
            slot.frontCwd = frontCwd;
            const argv = [
                preflight.binary, 'acp',
                '--gemini-dir', preflight.home,
                '--app-data-dir', 'agy',
                ...(engineMode === 'bridge' ? ['--agent', BRIDGE_AGENT] : []),
                // The Android front tries to exec the subcommand "acp" as a worker path.
                ...(process.platform === 'android' ? [] : ['--process-per-session']),
                '--disable-telemetry',
                ...(engineMode === 'bridge' ? ['--override_user_agent_name', 'antigravity'] : []),
                '--log-file', preflight.logFile,
            ];
            const limit = this.accountWindow(slot.layout);
            const env = preflight.unlock.status === 'official'
                ? { ...slot.env, [COMPACT_ENV]: String(limit) }
                : slot.env;
            proc = new AcpProcess({
                argv,
                cwd: frontCwd,
                spawn: this.host.spawnAcp,
                env,
                clientName: engineMode === 'native' ? NATIVE_ACP_CLIENT_NAME : ACP_CLIENT_NAME,
                clientVersion: engineMode === 'native' ? this.fingerprints.pluginVersion() : acpClientVersion(preflight.version),
                log: message => this.host.log.warn(message),
            });
            this.frontWindows.set(proc, { version: preflight.version, binary: preflight.binary, limit, login });
            proc.onExit(error => this.onProcessExit(proc, error));
            await proc.start(120_000);
            if (this.disposed) {
                await proc.stop();
                throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
            }
            void this.fingerprints.binaryDigest(preflight.binary).then((agyDigest) => {
                if (this.disposed)
                    return;
                this.host.log.info(`antigravity-acp: [${slot.layout.id}] run plugin=${this.fingerprints.pluginDigest()} agy=${preflight.version} sha256:${agyDigest ?? 'unknown'} engineMode=${engineMode} degradeAction=${this.degradeAction()} promptCloak=${String(this.effectivePromptCloak(engineMode))} quotaSource=${this.quotaSource()} argv=${JSON.stringify(argv.slice(1))}`);
            });
            slot.process = proc;
            slot.state = 'ready';
            slot.readyAt = Date.now();
            this.lastError = undefined;
            return proc;
        }
        catch (error) {
            if (proc !== undefined)
                await proc.stop();
            slot.engineMode = undefined;
            slot.frontCwd = undefined;
            if (!this.disposed) {
                slot.state = 'error';
                slot.error = error instanceof Error ? error.message : String(error);
                this.lastError = slot.error;
                if (isVerificationFailure(error)) {
                    slot.verification = { message: slot.error, url: slot.verification?.url, at: Date.now() };
                    if (this.quotaSource() === 'cloudcode')
                        void this.quotaFor(slot.layout.id, true).catch(() => undefined);
                }
            }
            else {
                slot.state = 'idle';
            }
            throw mapError(error);
        }
    }
    async ensureBinaryPreflight(refresh = false) {
        const { binary, version, unlock } = await this.contextProbe.inspect(refresh ? 'refresh' : 'start');
        if (!unlock)
            throw new Error('Antigravity context check did not complete');
        this.binary = binary;
        return { binary, version, unlock };
    }
    async runPreflightSlot(slot, engineMode = this.engineMode()) {
        const { binary, version, unlock } = await this.ensureBinaryPreflight();
        if (slot.preflight?.unlock === unlock)
            return slot.preflight;
        slot.preflightPromise ??= (async () => {
            this.host.log.info(`antigravity-acp: [${slot.layout.id}] ${unlock.detail}`);
            const configuredWindow = this.configuredContextWindow();
            if (configuredWindow > this.contextWindow()) {
                this.host.log.warn(`antigravity-acp: [${slot.layout.id}] contextWindow ${configuredWindow} capped at ${this.contextWindow()} (${unlock.status})`);
            }
            await ensureLayout(slot.layout, this.host.runCommand, process.platform, engineMode);
            const email = await this.slotEmail(slot);
            slot.email = email;
            const result = {
                binary,
                version,
                home: slot.layout.geminiDir,
                workspace: slot.layout.workspace,
                logFile: slot.layout.logFile,
                unlock,
            };
            slot.preflight = result;
            this.notifyModelsChanged();
            return result;
        })().finally(() => { slot.preflightPromise = undefined; });
        return slot.preflightPromise;
    }
    onProcessExit(proc, error) {
        for (const slot of this.slots.values()) {
            if (slot.process !== proc)
                continue;
            slot.process = undefined;
            slot.engineMode = undefined;
            slot.frontCwd = undefined;
            if (!this.disposed) {
                slot.state = 'error';
                slot.error = error.message;
                this.lastError = error.message;
                this.host.log.warn(`antigravity-acp: [${slot.layout.id}] ${error.message}`);
            }
        }
        for (const conv of this.conversations.values()) {
            if (conv.process !== proc)
                continue;
            const crashedMidTurn = conv.turn !== undefined && !conv.turn.finished;
            this.clearSteerState(conv, `Antigravity ACP process exited: ${error.message}`);
            conv.backgroundSubagentActive = false;
            if (crashedMidTurn) {
                this.sessions.forget(conv.dshSessionId);
                conv.turn?.pushError(new LlmError(labeled('TRANSPORT', `Antigravity ACP process exited: ${error.message}`), 'TRANSPORT'));
            }
            else {
                this.persistConversation(conv);
            }
            this.releaseTenant(conv);
            conv.sessionId = undefined;
            conv.process = undefined;
            conv.engineMode = undefined;
            conv.promptCloak = undefined;
            conv.sessionCwd = undefined;
            conv.sandboxMode = undefined;
            conv.writableRoots = [];
            conv.tenantKey = undefined;
            conv.tenantSecret = undefined;
            conv.advertisedTools = [];
            conv.advertisedToolNames.clear();
            conv.knownTools.clear();
            conv.reportedToolCalls.clear();
            this.resetUsageReading(conv);
            // Same process, same session history of refused answers: keep what the
            // pill already reported about them.
            conv.health = conv.health.reset({ keep: ['interceptedSteps', 'lastInterceptedState'] });
            conv.reanswer = freshReanswer();
            conv.dirty = crashedMidTurn;
        }
    }
    mountConversationBridge(conv, slot, engineMode, promptCloak, system, activeSchemas) {
        const realHome = homedir();
        return mountBridge(conv, {
            bridgeUrl: this.bridge.url,
            engineMode,
            promptCloak,
            system,
            toolContracts: renderFullToolContracts(activeSchemas, MAX_EAGER_BRIDGE_TOOL_BYTES),
            ...(slot.layout.system === true || slot.layout.homeDir === realHome ? {} : { userHome: realHome }),
            registerTenant: (tenantKey, tenant) => this.tenants.set(tenantKey, tenant),
            observeConfigOptions: options => this.observeSlotCatalog(slot, options, undefined),
            permission: request => this.answerPermission(conv, request),
            elicitation: request => this.answerElicitation(conv, request),
            warn: message => this.host.log.warn(message),
        });
    }
    async openSession(conv, slot, engineMode, promptCloak, effectiveCwd, system, activeSchemas, tools, proc) {
        if (!syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, this.mirrorsCliToken(slot, slot.env), slot.env)) {
            throw new LlmError('Antigravity CLI signed out. Sign in again before starting a session.', 'AUTH');
        }
        this.pool.touch(slot.layout.id);
        conv.reportedToolCalls.clear();
        conv.advertisedTools = [...tools];
        conv.advertisedToolNames = new Set(tools.map(t => t.name));
        conv.knownTools = new Map(tools.map(t => [t.name, digest(t)]));
        conv.engineMode = engineMode;
        conv.promptCloak = promptCloak;
        conv.sessionCwd = effectiveCwd;
        const mount = this.mountConversationBridge(conv, slot, engineMode, promptCloak, system, activeSchemas);
        try {
            const result = await proc.newSession({
                cwd: effectiveCwd,
                mcpServers: mount.mcpServers,
                _meta: { antigravity: { systemPrompt: { append: mount.systemAppend } } },
            }, mount.listener, 120_000);
            if (!this.isOwned(conv)) {
                void proc.closeSession(result.sessionId);
                detachBridge(conv, tenant => this.releaseTenant(tenant));
                throw this.stoppedError(true);
            }
            conv.sessionId = result.sessionId;
            conv.process = proc;
            conv.engineMode = engineMode;
            conv.promptCloak = promptCloak;
            conv.sessionCwd = effectiveCwd;
            conv.configOptions = result.configOptions ?? [];
            conv.model = undefined;
            conv.effort = undefined;
            this.resetUsageReading(conv);
            conv.dirty = false;
            conv.issuedIds.clear();
            this.observeSlotCatalog(slot, result.configOptions, result.models?.availableModels);
        }
        catch (error) {
            conv.engineMode = undefined;
            conv.promptCloak = undefined;
            conv.sessionCwd = undefined;
            detachBridge(conv, tenant => this.releaseTenant(tenant));
            throw mapError(error);
        }
    }
    /** Constant-time check of one tenant's current bearer credential. */
    authorizeTenant(tenantKey, bearerToken) {
        if (tenantKey === undefined || bearerToken === undefined)
            return false;
        const secret = this.tenants.get(tenantKey)?.tenantSecret;
        if (secret === undefined)
            return false;
        const left = Buffer.from(bearerToken, 'utf8');
        const right = Buffer.from(secret, 'utf8');
        if (left.length !== right.length) {
            timingSafeEqual(left, left);
            return false;
        }
        return timingSafeEqual(left, right);
    }
    releaseTenant(conv) {
        if (conv.tenantKey === undefined)
            return;
        this.tenants.delete(conv.tenantKey);
        this.bridge.forgetTenant(conv.tenantKey);
    }
    answerPermission(conv, request) {
        return decidePermission(permissionState(conv), request, {
            hasHandshake: tenantKey => this.bridge.hasHandshake(tenantKey),
            warn: message => this.host.log.warn(message),
            onNativeBuiltinRejected: denial => conv.turn?.noteNativeDenial(denial),
            onNativeActionAllowed: id => conv.turn?.nativeActions.add(id),
            onMcpRejected: denial => conv.turn?.noteMcpDenial(denial),
        });
    }
    /**
     * Bridge an ACP `elicitation/create` form request (emitted when `agy` calls
     * its built-in `ask_question` tool) into a native DSH `ask_user_question`
     * tool step so DSH presents its native composer card, records the reply
     * bubble in the session transcript, and resumes the same ACP turn with the
     * structured answer.
     * @param conv - conversation bound to the ACP session.
     * @param request - incoming `elicitation/create` parameters.
     * @returns elicitation result, or `undefined` to reject with `-32601` so `agy` can fall back.
     */
    async answerElicitation(conv, request) {
        if (conv.sessionId === undefined || request.sessionId !== conv.sessionId)
            return undefined;
        if (request.mode !== 'form')
            return undefined;
        const turn = conv.turn;
        if (turn === undefined || turn.finished || turn.abandoned)
            return { action: 'cancel' };
        if (conv.isSubagent === true)
            return { action: 'decline' };
        if (!conv.askUserQuestionAvailable)
            return undefined;
        const plan = parseElicitationForm(request);
        if (plan === undefined)
            return undefined;
        const args = buildAskUserQuestionArgs(plan, { timed: conv.askUserQuestionTimed });
        const call = turn.park(ASK_USER_QUESTION_TOOL, args, { rawResult: true });
        const outcome = await call.result.promise;
        return elicitationResultFromToolOutcome(plan, outcome);
    }
    async select(conv, proc, model, effort) {
        if (!this.servesModel(conv.accountId, model)) {
            throw new LlmError(labeled('UNKNOWN_MODEL', `Antigravity account "${conv.accountId ?? 'auto'}" is not allowed to serve model "${model}".`), 'UNKNOWN_MODEL');
        }
        return applyModelAndEffort(conv, proc, model, effort, {
            selectableEfforts: id => this.catalog.effortsFor(id),
            fail: mapError,
        });
    }
    async resetSession(conv, keepPersisted = false) {
        this.clearSteerState(conv);
        conv.backgroundSubagentActive = false;
        if (!keepPersisted && conv.purpose === MAIN_PURPOSE)
            this.sessions.forget(conv.dshSessionId);
        if (conv.sessionId !== undefined && conv.process !== undefined) {
            void conv.process.closeSession(conv.sessionId);
        }
        this.releaseTenant(conv);
        conv.sessionId = undefined;
        conv.tenantKey = undefined;
        conv.tenantSecret = undefined;
        conv.process = undefined;
        conv.engineMode = undefined;
        conv.promptCloak = undefined;
        conv.sessionCwd = undefined;
        conv.sandboxMode = undefined;
        conv.writableRoots = [];
        conv.advertisedTools = [];
        conv.advertisedToolNames.clear();
        conv.knownTools.clear();
        conv.reportedToolCalls.clear();
        this.resetUsageReading(conv);
        conv.health = conv.health.reset();
        conv.reanswer = freshReanswer();
        conv.knownIds = undefined;
        conv.dirty = false;
    }
    settlePromptSuccess(conv, turn, generation, result, handoff) {
        if (turn.promptGen !== generation)
            return;
        turn.promptEnded = true;
        if (conv.turn === turn || (handoff !== undefined && conv.steerHandoff === handoff)) {
            turn.pushDone(result);
            if (conv.turn === turn && turn.steerHandedOff && conv.steerHandoff !== undefined && !turn.hasUnsettledParkedCalls()) {
                conv.steerHandoff.turn.inheritNativeStateFrom(turn);
                conv.turn = conv.steerHandoff.turn;
            }
        }
    }
    settlePromptError(conv, turn, generation, error, handoff) {
        if (turn.promptGen !== generation)
            return;
        turn.promptEnded = true;
        if (conv.turn === turn || (handoff !== undefined && conv.steerHandoff === handoff)) {
            // Per ACP v1 cancellation spec, a cancelled prompt may reject with JSON-RPC -32800
            // instead of resolving `{ stopReason: 'cancelled' }`.
            if (turn.steerHandedOff && isAcpCancelError(error)) {
                turn.pushDone({ stopReason: 'cancelled' });
                if (conv.turn === turn && conv.steerHandoff !== undefined && !turn.hasUnsettledParkedCalls()) {
                    conv.steerHandoff.turn.inheritNativeStateFrom(turn);
                    conv.turn = conv.steerHandoff.turn;
                }
                return;
            }
            turn.pushError(mapError(error));
        }
    }
    startPrompt(conv, proc, blocks) {
        const turn = conv.turn;
        const generation = ++conv.promptGen;
        turn.promptGen = generation;
        turn.promptEnded = false;
        const p = proc.prompt(conv.sessionId, blocks).then(result => this.settlePromptSuccess(conv, turn, generation, result), (error) => this.settlePromptError(conv, turn, generation, error));
        conv.promptSettled = p.then(() => undefined, () => undefined);
    }
    waitForNativeToolsOrEscape(turn, prevSettled, timeoutMs = 30_000) {
        if (turn.abandoned || turn.inFlightNativeTools.size === 0)
            return Promise.resolve();
        return new Promise((resolve) => {
            let done = false;
            const prevCb = turn.onNativeToolSettled;
            const offAbandon = turn.onAbandon(() => finish());
            const timer = setTimeout(() => finish(), timeoutMs);
            timer.unref?.();
            const finish = () => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                offAbandon();
                if (turn.onNativeToolSettled === onSettled)
                    turn.onNativeToolSettled = prevCb;
                resolve();
            };
            const onSettled = () => {
                prevCb?.();
                finish();
            };
            turn.onNativeToolSettled = onSettled;
            void prevSettled.then(finish, finish);
        });
    }
    /**
     * Dispatch a concurrent `session/prompt` on `nextTurn` while `previousTurn`'s
     * prompt is still running on `agy`. Falls back to tool-boundary `session/cancel`
     * + in-place resend ONLY when the CLI explicitly rejects concurrent prompts.
     */
    startConcurrentSteerPrompt(conv, proc, previousTurn, nextTurn, blocks) {
        const sessionId = conv.sessionId;
        const generation = ++conv.promptGen;
        nextTurn.promptGen = generation;
        nextTurn.promptEnded = false;
        const prevSettled = conv.promptSettled;
        const p2 = proc.prompt(sessionId, blocks).then(result => this.settlePromptSuccess(conv, nextTurn, generation, result), async (error) => {
            if (nextTurn.promptGen !== generation)
                return;
            if (conv.turn === nextTurn
                && !this.disposed
                && conv.sessionId === sessionId
                && !nextTurn.finished
                && !nextTurn.abandoned
                && isConcurrentPromptRejection(error)) {
                if (previousTurn.promptEnded || previousTurn.finished) {
                    // `previousTurn` already settled right before this busy error arrived;
                    // the session is now idle, so resend in place without cancelling anything.
                    this.host.log.info(`antigravity-acp: concurrent mirror-steer prompt rejected after previous turn settled (${error instanceof Error ? error.message : String(error)}); resending in place`);
                    this.startPrompt(conv, proc, blocks);
                    return;
                }
                this.host.log.info(`antigravity-acp: concurrent mirror-steer prompt rejected (${error instanceof Error ? error.message : String(error)}); falling back to tool-boundary cancel`);
                // Suppress stale `previousTurn` text/thought chunks while waiting for its tools to settle and cancel.
                nextTurn.suppressIncomingUpdates = true;
                try {
                    await this.waitForNativeToolsOrEscape(nextTurn, prevSettled);
                    if (this.disposed || conv.turn !== nextTurn || conv.sessionId !== sessionId || nextTurn.finished || nextTurn.abandoned) {
                        nextTurn.promptEnded = true;
                        return;
                    }
                    proc.cancel(sessionId);
                    await new Promise((resolve) => {
                        let settled = false;
                        const done = () => {
                            if (settled)
                                return;
                            settled = true;
                            clearTimeout(timer);
                            offAbandon();
                            resolve();
                        };
                        const timer = setTimeout(done, 5_000);
                        timer.unref?.();
                        const offAbandon = nextTurn.onAbandon(done);
                        void prevSettled.then(done, done);
                    });
                    if (this.disposed || conv.turn !== nextTurn || conv.sessionId !== sessionId || nextTurn.finished || nextTurn.abandoned) {
                        nextTurn.promptEnded = true;
                        return;
                    }
                }
                finally {
                    nextTurn.suppressIncomingUpdates = false;
                }
                this.startPrompt(conv, proc, blocks);
                return;
            }
            this.settlePromptError(conv, nextTurn, generation, error);
        });
        conv.promptSettled = Promise.allSettled([prevSettled, p2]).then(() => undefined);
    }
    /**
     * Start one turn's usage reading after everything the session DB already holds:
     * the merged `gen_metadata` cursor and, for the legacy fallback only, the `steps`
     * cursor. Each entry point re-pins both, so no turn reports an earlier turn's rows.
     * @param conv - the conversation starting a turn.
     * @param dbPath - path to its session DB.
     */
    pinUsageCursors(conv, dbPath) {
        conv.genMetaCursor = peekMaxGenMetadataIdx(dbPath);
        conv.usageCursor = peekMaxModelStepIdx(dbPath);
    }
    /**
     * Forget everything known about one ACP session's usage reading: its cursors, the
     * table it reads, and the steps already back-filled from `steps`.
     * @param conv - the conversation whose ACP session is replaced.
     */
    resetUsageReading(conv) {
        conv.usageSource = undefined;
        conv.genMetaCursor = -1;
        conv.usageCursor = -1;
        conv.backfilledSteps = 0;
    }
    /**
     * Which table reports this ACP session's per-step usage. Decided once per session,
     * when the session DB exists: a DB carrying `gen_metadata` rows is read only through
     * the merged generation path, so one generation is never billed by both paths; an
     * old `agy` without the table keeps reading `steps`, exactly as before.
     * @param conv - the conversation being read.
     * @param dbPath - path to its session DB.
     * @returns the source, or `undefined` while the DB does not exist yet.
     */
    usageSource(conv, dbPath) {
        if (conv.usageSource !== undefined)
            return conv.usageSource;
        if (!existsSync(dbPath))
            return undefined;
        conv.usageSource = hasGenMetadata(dbPath) ? 'gen' : 'steps';
        return conv.usageSource;
    }
    /**
     * The one read path: read the generations committed since the last read, judge their
     * route health, and stage their usage for the DSH step that is ending. The same batch
     * therefore reports the usage and feeds the fingerprint without being read twice.
     * @param conv - the conversation reading its own session DB.
     * @param dbPath - path to that session DB.
     * @param model - model that produced the generations.
     * @param effort - resolved reasoning effort.
     * @param options - whether the ending step is a tool step, whether its last
     * generation could still be refused, and how many polls to allow while the expected
     * row has not been committed yet.
     * @returns the verdict of the last billed generation, when any.
     */
    async readGenStepSample(conv, owner, dbPath, model, effort, options) {
        let batch = readGenUsageAfter(dbPath, conv.genMetaCursor);
        for (let attempt = 0; batch === undefined && attempt < (options.polls ?? 3); attempt++) {
            await delay(15);
            batch = readGenUsageAfter(dbPath, conv.genMetaCursor);
        }
        if (batch === undefined)
            return undefined;
        // The cursor advances past the all-zero rows too: a failed or refused request has
        // no step behind it, and its row must never be read a second time.
        conv.genMetaCursor = batch.maxIdx;
        if (batch.calls === 0)
            return undefined;
        owner?.stageStepUsage(batch);
        return conv.health.observeGenBatchHealth(model, effort, batch, options.isToolStep, options.isInterceptable ?? options.isToolStep);
    }
    /**
     * Reconcile one finished ACP turn: when the session DB holds more completed model
     * steps than billed `gen_metadata` rows, `agy` never committed the last steps'
     * generation rows, so their usage is back-filled from `steps` and judged without the
     * pre-send context estimate. Each table is counted in its own coordinates (the two
     * `idx` columns are unrelated), so a gap is found by count and reported once.
     * @param conv - the conversation whose turn just ended.
     * @param owner - the turn being finalized (avoid misattributing to a newer handoff turn).
     * @param dbPath - path to its session DB.
     * @param model - model that produced the steps.
     * @param effort - resolved reasoning effort.
     */
    reconcileTurnUsage(conv, owner, dbPath, model, effort) {
        const stepsDone = readModelStepsAfter(dbPath, -1)?.calls ?? 0;
        const genBilled = readGenUsageAfter(dbPath, -1)?.calls ?? 0;
        const missing = stepsDone - genBilled - conv.backfilledSteps;
        if (missing <= 0)
            return;
        const gap = readModelStepTail(dbPath, missing);
        if (gap === undefined)
            return;
        conv.backfilledSteps += gap.calls;
        owner?.stageStepUsage(gap);
        conv.health.observeStepBatchHealth(model, effort, gap);
        this.host.log.warn(`antigravity-acp: usage-gap ${basename(dbPath)}: back-filled ${gap.usage.totalTokens ?? 0} tokens from ${gap.calls} completed step(s) that gen_metadata never billed (${stepsDone} steps, ${genBilled} billed generations)`);
    }
    async *pump(conv, slot, proc, options, effort, ctx) {
        const turn = conv.turn;
        // Text is held only while a verdict could still refuse it; observation never refuses.
        const holdZeroThoughtText = conv.purpose === MAIN_PURPOSE && isGemini4Flagship(options.model) && effort === 'high'
            && this.degradeAction() !== 'observe';
        let finishKind;
        try {
            for await (const chunk of pumpStep(turn, {
                parkSettleMs: this.host.config.parkSettleMs,
                maxContinuations: this.longDecodeContinuations(),
                holdZeroThoughtText,
                backgroundQuietCommitMs: this.host.backgroundQuietCommitMs ?? DEFAULT_BACKGROUND_QUIET_COMMIT_MS,
                shouldCommitBackgroundWait: () => conv.backgroundSubagentActive,
                continuePrompt: () => {
                    const p = proc.prompt(conv.sessionId, [{ type: 'text', text: CONTINUE_PROMPT }]);
                    conv.promptSettled = Promise.allSettled([conv.promptSettled, p]).then(() => undefined);
                    return p;
                },
                continueAfterPermissionDenial: (denials) => {
                    const p = proc.prompt(conv.sessionId, [{ type: 'text', text: formatPermissionDenialContinuation(denials, conv.sessionCwd) }]);
                    conv.promptSettled = Promise.allSettled([conv.promptSettled, p]).then(() => undefined);
                    return p;
                },
                continueWithExtras: (blocks) => {
                    const p = proc.prompt(conv.sessionId, blocks);
                    conv.promptSettled = Promise.allSettled([conv.promptSettled, p]).then(() => undefined);
                    return p;
                },
                cancel: () => {
                    if (conv.sessionId !== undefined)
                        proc.cancel(conv.sessionId);
                },
                recordUsage: (usage, steps) => {
                    this.lastTurn = { model: options.model, effort, steps, ...usage !== undefined ? { usage } : {}, at: new Date().toISOString() };
                },
                verifyEndTurn: async () => {
                    if (conv.purpose !== MAIN_PURPOSE || !isGemini4Flagship(options.model) || conv.sessionId === undefined) {
                        return 'ok';
                    }
                    const dbPath = sessionDbPath(slot.layout.geminiDir, conv.sessionId);
                    if (!existsSync(dbPath))
                        return 'ok';
                    if (this.usageSource(conv, dbPath) !== 'gen')
                        return 'ok';
                    // The merged read both reports this step's usage and judges its route, so
                    // the answer is refused before the usage chunk is ever produced.
                    const verdict = await this.readGenStepSample(conv, turn, dbPath, options.model, effort, {
                        isToolStep: false,
                        isInterceptable: false,
                    });
                    if (verdict?.degraded !== true)
                        return 'ok';
                    // A verdict outside the intervention level is recorded (the end-of-turn
                    // read already counts it as this turn's hit) and the answer is delivered.
                    if (!this.intervenes(verdict))
                        return 'ok';
                    if (!this.spendReanswer(conv)) {
                        // The budget is spent: deliver this degraded answer as it is.
                        this.host.log.warn(`antigravity-acp: re-answer budget spent for ${conv.key}; delivering the flagged answer (${describeVerdict(verdict)})`);
                        return 'ok';
                    }
                    conv.health.noteDegradedAttempt(verdict, options.model);
                    this.host.log.warn(`antigravity-acp: refusing a flagged ${options.model} answer in ${conv.key} and re-asking (${describeVerdict(verdict)})`);
                    // The same-session reroll already failed once: the fallback pool's block-quantized
                    // prefix cache keeps matching this session's prefix, so the next re-answer must
                    // escape into a fresh tagged session instead of continuing in place.
                    conv.reanswer.freshSession = conv.reanswer.granted >= SAME_SESSION_REANSWERS;
                    // The refused answer is never delivered, so its usage is never reported.
                    turn.discardStagedUsage();
                    return 'degrade';
                },
                consumeStepUsage: async (sampleOptions) => {
                    const currentSessionId = conv.sessionId;
                    if (currentSessionId === undefined)
                        return undefined;
                    const dbPath = sessionDbPath(slot.layout.geminiDir, currentSessionId);
                    if (!existsSync(dbPath))
                        return undefined;
                    const source = this.usageSource(conv, dbPath);
                    if (source === 'steps') {
                        // Legacy fallback for an old `agy` without `gen_metadata`: completed steps
                        // stay the only usage and health source, exactly as before the merge.
                        let batch = readModelStepsAfter(dbPath, conv.usageCursor);
                        for (let attempt = 0; batch === undefined && attempt < 3; attempt++) {
                            await delay(25);
                            batch = readModelStepsAfter(dbPath, conv.usageCursor);
                        }
                        if (batch === undefined)
                            return undefined;
                        conv.usageCursor = batch.maxIdx;
                        conv.health.observeStepBatchHealth(options.model, effort, batch);
                        turn.recordStepBatch(batch);
                        return summarizeStepBatchUsage(batch);
                    }
                    if (source !== 'gen')
                        return undefined;
                    // A tool step already read its generation in the gate and a text step in the
                    // end-of-turn check; reading again would only find an empty cursor.
                    if (!turn.hasStagedUsage()) {
                        await this.readGenStepSample(conv, turn, dbPath, options.model, effort, { isToolStep: false, isInterceptable: false });
                    }
                    if (sampleOptions.final) {
                        // Last step of the ACP turn: the only point where a tail `gen_metadata`
                        // never billed can still be reported inside this step's usage.
                        this.reconcileTurnUsage(conv, turn, dbPath, options.model, effort);
                    }
                    const staged = turn.takeStepUsage();
                    if (staged === undefined)
                        return undefined;
                    turn.recordStepBatch(staged);
                    return summarizeStepBatchUsage(staged);
                },
            }, options.signal)) {
                if (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
                    conv.issuedIds.add(chunk.block.id);
                if (chunk.type === 'usage')
                    this.noteUsage(slot, chunk.usage);
                if (chunk.type === 'finish')
                    finishKind = chunk.reason.kind;
                yield chunk;
            }
        }
        catch (error) {
            if (isReanswerFailure(error)) {
                // A degraded step keeps its ACP session unless a concurrent steer prompt
                // already polluted the session or the refusal fired during a live background
                // wait (prompt still running); cancel promptly and escape to a fresh session.
                if (conv.steerHandoff !== undefined)
                    conv.reanswer.freshSession = true;
                if (!turn.promptEnded && conv.backgroundSubagentActive) {
                    conv.reanswer.freshSession = true;
                    conv.backgroundSubagentActive = false;
                    if (conv.sessionId !== undefined)
                        proc.cancel(conv.sessionId);
                }
                this.clearSteerState(conv, 'The active step was refused for re-answer.');
                conv.promptGen++;
                turn.promptGen++;
                conv.reportedToolCalls.clear();
                if (conv.turn === turn)
                    conv.turn = undefined;
                if (failureCode(error) === 'DEGRADED_ROUTE')
                    conv.knownIds = ctx.nextKnownIds;
                await Promise.race([conv.promptSettled, delay(3_000)]);
                throw error;
            }
            const failure = mapError(error);
            const code = failureCode(failure);
            const unsafe = conv.engineMode === 'native' && (code === 'QUOTA' || code === 'RATE_LIMIT' || code === 'AUTH' || code === 'INVALID_REQUEST')
                && nativeActionUnconfirmed(conv, turn, options.messages);
            // Check the current tool reports and steer state before tearing the turn down.
            // The dirty session will be rebuilt with the expanded tool set on DSH retry.
            const budget = this.turnBudgets.get(conv);
            const rebuild = code === 'INVALID_REQUEST' && failure.message.endsWith(INVALID_ARGUMENT_NOTICE)
                && !unsafe && !options.signal?.aborted && budget !== undefined && !budget.discoveryRebuilt
                && canRebuildDiscovery(conv, turn, options.messages);
            this.clearSteerState(conv, 'The active step failed.');
            conv.backgroundSubagentActive = false;
            conv.reportedToolCalls.clear();
            if (conv.turn === turn)
                conv.turn = undefined;
            conv.dirty = true;
            if (this.isOwned(conv) && conv.purpose === MAIN_PURPOSE)
                this.sessions.forget(conv.dshSessionId);
            if (unsafe)
                throw new InterruptedNativeAction(failure);
            if (rebuild) {
                budget.discoveryRebuilt = true;
                throw LlmError.fromFailure({
                    code: 'ACP_SESSION_REBUILD', providerRetryAfterMs: 100,
                    message: `${failure.message} Antigravity 将在新会话中沿用已有工具结果。`,
                });
            }
            throw failure;
        }
        if (finishKind === 'tool-calls') {
            conv.knownIds = ctx.nextKnownIds;
            return;
        }
        if (finishKind === 'aborted') {
            this.clearSteerState(conv, 'The harness cancelled this request.');
            conv.backgroundSubagentActive = false;
            await turnSettled(turn, 5_000);
            conv.dirty = true;
            if (this.isOwned(conv) && conv.purpose === MAIN_PURPOSE)
                this.sessions.forget(conv.dshSessionId);
        }
        else if (turn.steerHandedOff) {
            this.clearSteerTimer(conv);
            conv.knownIds = ctx.nextKnownIds;
            conv.reanswer.rounds += 1;
            if (conv.steerHandoff !== undefined && conv.turn === turn) {
                conv.steerHandoff.turn.inheritNativeStateFrom(turn);
                conv.turn = conv.steerHandoff.turn;
            }
            if (conv.steerHandoff === undefined) {
                // Tool-boundary cancel fallback: wait for the cancelled prompt to settle so
                // DSH Step N+1 can immediately continue in-place on the same ACP session.
                conv.pendingSteerMessages = [];
                await Promise.race([conv.promptSettled, delay(3_000)]);
                conv.reportedToolCalls.clear();
                if (conv.turn === turn)
                    conv.turn = undefined;
            }
            return;
        }
        else {
            this.clearSteerTimer(conv);
            // DSH still owns the queued input. The next ordinary prompt will claim
            // it; retaining this speculative copy would resend it on a later steer.
            conv.pendingSteerMessages = [];
            conv.backgroundSubagentActive = false;
            conv.knownIds = ctx.nextKnownIds;
            conv.reanswer.rounds += 1;
            conv.health.finalizeTurnHealth(options.model);
            if (this.isOwned(conv))
                this.persistConversation(conv);
        }
        conv.reportedToolCalls.clear();
        if (conv.turn === turn)
            conv.turn = undefined;
    }
    async resumeAfterToolStep(conv, slot, messages, proc, tools, promptCloak, engineMode, mirrorEnabled, signal) {
        const turn = conv.turn;
        const sessionId = conv.sessionId;
        const expectedTotal = turn.pendingCalls.size + turn.pendingMirrorCalls.size;
        if (expectedTotal === 0)
            return 'mismatch';
        const mcpResults = new Map();
        const matchedMirror = new Set();
        let last = -1;
        messages.forEach((message, index) => {
            if (message.role !== 'tool')
                return;
            if (turn.pendingCalls.has(message.toolCallId)) {
                mcpResults.set(message.toolCallId, message);
                last = Math.max(last, index);
            }
            else if (turn.pendingMirrorCalls.has(message.toolCallId)) {
                matchedMirror.add(message.toolCallId);
                last = Math.max(last, index);
            }
        });
        if (mcpResults.size !== turn.pendingCalls.size || matchedMirror.size !== turn.pendingMirrorCalls.size)
            return 'mismatch';
        const extras = messages.slice(last + 1);
        if (extras.some(m => m.role === 'assistant' || m.role === 'tool'))
            return 'mismatch';
        turn.pendingMirrorCalls.clear();
        if (turn.pendingCalls.size > 0) {
            return await this.deliverResults(conv, slot, messages, proc, tools, promptCloak, mcpResults, extras, mirrorEnabled, signal);
        }
        // Pure `agy_native` mirror step: `agy` already ran its built-in tool (or is
        // waiting on a background subagent). Filter out passive background context
        // snapshots so normal steps resume pumping the same ACP turn with zero RPCs,
        // while foreground user interjections steer cleanly via concurrent `session/prompt`.
        const nonPureExtras = extras.filter(m => !(m.role === 'developer' && m.content.length > 0 && m.content.every(b => b.type === 'tool-addition' || b.type === 'tool-removal')));
        const steerExtras = nonPureExtras.filter(m => m.role !== 'user' || isForegroundSteerMessage(m));
        const toolDelta = consumeToolDelta(conv, tools);
        if (steerExtras.length === 0 && toolDelta.length === 0) {
            return (!turn.finished || turn.events.size > 0) ? 'resumed' : 'mismatch';
        }
        const steerIds = new Set(steerExtras.map(m => (typeof m.id === 'string' ? m.id : '')).filter(id => id.length > 0));
        const steerFingerprints = new Set(steerExtras.map(steerMessageFingerprint));
        conv.pendingSteerMessages = conv.pendingSteerMessages.filter((m) => {
            if (typeof m.id === 'string' && m.id.length > 0)
                return !steerIds.has(m.id);
            return !steerFingerprints.has(steerMessageFingerprint(m));
        });
        this.clearSteerTimer(conv);
        conv.steerDispatching = true;
        try {
            const extraBlocks = steerExtras.length > 0
                ? await inputPrompt(steerExtras, this.safeReadImage, { omitPureToolUpdates: true, cloak: promptCloak })
                : [];
            // Re-check abort, liveness, and ownership after async image resolution.
            if (Boolean(signal?.aborted)) {
                if (conv.turn === turn && conv.process === proc && conv.sessionId === sessionId && !turn.abandoned) {
                    this.dropTurn(conv, 'The harness cancelled this request.');
                }
                return 'lost';
            }
            if (this.disposed
                || conv.turn !== turn
                || conv.process !== proc
                || conv.sessionId !== sessionId
                || turn.abandoned
                || conv.steerHandoff !== undefined
                || turn.steerHandedOff) {
                return 'lost';
            }
            // If an MCP tool call parked on `turn` during async image reads, stay on `turn`
            // so `pump()` hands that MCP call to DSH and defer steerExtras/toolDelta to `deliverResults`.
            if (turn.hasUnsettledParkedCalls()) {
                turn.deferredSteerExtras.push(...steerExtras);
                if (toolDelta.length > 0)
                    turn.deferredToolDeltas.push(toolDelta);
                return 'resumed';
            }
            if (toolDelta.length > 0)
                extraBlocks.unshift({ type: 'text', text: `${toolDelta}\n\n` });
            if (turn.promptError !== undefined)
                return 'resumed';
            if (extraBlocks.length === 0) {
                return (!turn.finished || turn.events.size > 0) ? 'resumed' : 'mismatch';
            }
            if (this.isTurnLive(turn)) {
                const turn2 = this.newTurn(conv, messages, engineMode, mirrorEnabled);
                turn2.inheritNativeStateFrom(turn);
                for (const ev of turn.drainBufferedVisibleEvents())
                    turn2.events.push(ev);
                turn.steerHandedOff = true;
                conv.turn = turn2;
                this.startConcurrentSteerPrompt(conv, proc, turn, turn2, extraBlocks);
                return 'resumed';
            }
            // Previous ACP prompt already settled before Step N+1 attached; preserve any
            // buffered thought/text events from `turn` so visible prose is never dropped.
            await Promise.race([conv.promptSettled, delay(3_000)]);
            if (Boolean(signal?.aborted)) {
                if (conv.turn === turn && conv.process === proc && conv.sessionId === sessionId && !turn.abandoned) {
                    this.dropTurn(conv, 'The harness cancelled this request.');
                }
                return 'lost';
            }
            if (this.disposed
                || !this.isOwned(conv)
                || conv.turn !== turn
                || conv.process !== proc
                || conv.sessionId !== sessionId
                || turn.abandoned
                || conv.steerHandoff !== undefined) {
                return 'lost';
            }
            if (turn.hasUnsettledParkedCalls()) {
                turn.deferredSteerExtras.push(...steerExtras);
                if (toolDelta.length > 0)
                    turn.deferredToolDeltas.push(toolDelta);
                return 'resumed';
            }
            // A queued error belongs to this step. Let pump() surface it rather
            // than replacing the failed turn with a fresh prompt for the extras.
            if (turn.promptError !== undefined)
                return 'resumed';
            const turn2 = this.newTurn(conv, messages, engineMode, mirrorEnabled);
            turn2.inheritNativeStateFrom(turn);
            for (const ev of turn.drainBufferedVisibleEvents())
                turn2.events.push(ev);
            conv.turn = turn2;
            if (conv.sessionId !== undefined)
                this.pinUsageCursors(conv, sessionDbPath(slot.layout.geminiDir, conv.sessionId));
            this.startPrompt(conv, proc, extraBlocks);
            return 'resumed';
        }
        finally {
            conv.steerDispatching = false;
            if (!this.disposed
                && this.isOwned(conv)
                && conv.pendingSteerMessages.length > 0
                && conv.steerTimer === undefined
                && conv.steerHandoff === undefined
                && conv.turn !== undefined
                && !conv.turn.steerHandedOff
                && !conv.turn.finished
                && !conv.turn.promptEnded) {
                this.scheduleSteerDispatch(conv, Math.max(0, this.host.steerCoalesceMs ?? DEFAULT_STEER_COALESCE_MS));
            }
        }
    }
    async deliverResults(conv, slot, messages, proc, tools, promptCloak, prematchedResults, prematchedExtras, mirrorEnabled = false, signal) {
        const turn = conv.turn;
        const sessionId = conv.sessionId;
        let results = prematchedResults;
        let extras = prematchedExtras;
        if (results === undefined || extras === undefined) {
            results = new Map();
            let last = -1;
            messages.forEach((message, index) => {
                if (message.role === 'tool' && turn.pendingCalls.has(message.toolCallId)) {
                    results.set(message.toolCallId, message);
                    last = Math.max(last, index);
                }
            });
            if (results.size !== turn.pendingCalls.size)
                return 'mismatch';
            extras = messages.slice(last + 1);
            if (extras.some(m => m.role === 'assistant' || m.role === 'tool'))
                return 'mismatch';
        }
        const currentById = new Map();
        for (const m of messages) {
            if (typeof m.id === 'string' && m.id.length > 0)
                currentById.set(m.id, m);
        }
        const deferredExtras = turn.deferredSteerExtras.map(m => (typeof m.id === 'string' && m.id.length > 0 ? currentById.get(m.id) ?? m : m));
        const deferredDeltas = [...turn.deferredToolDeltas];
        const freshNonPure = extras.filter(m => !(m.role === 'developer' && m.content.length > 0 && m.content.every(b => b.type === 'tool-addition' || b.type === 'tool-removal')));
        const seenExtraKeys = new Set();
        const nonPureExtras = [];
        for (const m of [...deferredExtras, ...freshNonPure]) {
            const k = steerMessageFingerprint(m);
            if (seenExtraKeys.has(k))
                continue;
            seenExtraKeys.add(k);
            nonPureExtras.push(m);
        }
        const extraText = nonPureExtras.length > 0 ? renderTranscript(nonPureExtras, promptCloak) : '';
        const extraImages = [];
        const unavailableImageNotes = [];
        if (this.host.canReadImages()) {
            for (const extra of nonPureExtras) {
                if (extra.role !== 'user')
                    continue;
                for (const block of extra.content) {
                    if (block.type !== 'image' || block.offloaded === true)
                        continue;
                    try {
                        const resolved = await this.host.readImage(block);
                        if (resolved !== undefined) {
                            extraImages.push({ type: 'image', data: resolved.data, mimeType: resolved.mimeType });
                        }
                        else {
                            unavailableImageNotes.push(formatUnavailableImagePlaceholder(block.attachment.attachmentId));
                        }
                    }
                    catch (error) {
                        this.host.log.warn(`antigravity-acp: failed to read steered image ${block.attachment.attachmentId}: ${error instanceof Error ? error.message : String(error)}`);
                        unavailableImageNotes.push(formatUnavailableImagePlaceholder(block.attachment.attachmentId));
                    }
                }
            }
        }
        // Re-check abort and ownership after async image reads before mutating tool delta, pendingCalls, or conv.turn.
        if (Boolean(signal?.aborted)) {
            if (this.isOwned(conv) && conv.turn === turn && conv.process === proc && conv.sessionId === sessionId && !turn.abandoned) {
                this.dropTurn(conv, 'The harness cancelled this request.');
            }
            return 'lost';
        }
        if (this.disposed
            || !this.isOwned(conv)
            || conv.turn !== turn
            || conv.process !== proc
            || conv.sessionId !== sessionId
            || turn.abandoned) {
            return 'lost';
        }
        const pending = [...turn.pendingCalls.values()];
        turn.pendingCalls.clear();
        turn.deferredSteerExtras.length = 0;
        const allRaw = pending.every(call => call.rawResult === true);
        if (turn.finished || !this.isTurnLive(turn)) {
            const queuedBlocks = turn.pendingSteerBlocks.splice(0);
            const queuedTexts = queuedBlocks.filter((b) => b.type === 'text').map(b => b.text);
            const queuedImages = queuedBlocks.filter((b) => b.type === 'image');
            const toolDelta = consumeToolDelta(conv, tools);
            turn.deferredToolDeltas.length = 0;
            const suffix = [...deferredDeltas, toolDelta, ...queuedTexts, extraText, ...unavailableImageNotes].filter(Boolean).join('\n\n');
            const transcript = renderTranscript(pending.map(call => results.get(call.id)), promptCloak);
            conv.reportedToolCalls.clear();
            const nextTurn = this.newTurn(conv, messages, conv.engineMode ?? 'bridge', mirrorEnabled);
            for (const ev of turn.drainBufferedVisibleEvents())
                nextTurn.events.push(ev);
            conv.turn = nextTurn;
            if (conv.sessionId !== undefined)
                this.pinUsageCursors(conv, sessionDbPath(slot.layout.geminiDir, conv.sessionId));
            const replayBlocks = [
                { type: 'text', text: `${transcript}${suffix ? `\n\n${suffix}` : ''}\n\nContinue the task with these tool results.` },
                ...queuedImages,
                ...extraImages.map(img => ({ type: 'image', data: img.data, mimeType: img.mimeType })),
            ];
            this.startPrompt(conv, proc, replayBlocks);
            return 'resumed';
        }
        if (allRaw) {
            const extraBlockText = [extraText, ...unavailableImageNotes].filter(Boolean).join('\n\n');
            if (extraBlockText.length > 0)
                turn.pendingSteerBlocks.push({ type: 'text', text: extraBlockText });
            for (const img of extraImages)
                turn.pendingSteerBlocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
            for (const call of pending) {
                const message = results.get(call.id);
                call.result.resolve(this.toRawBridgeResult(message.content, message.isError === true));
            }
            return 'resumed';
        }
        const queuedBlocks = turn.pendingSteerBlocks.splice(0);
        const queuedTexts = queuedBlocks.filter((b) => b.type === 'text').map(b => b.text);
        const queuedImages = queuedBlocks
            .filter((b) => b.type === 'image')
            .map(img => ({ type: 'image', data: img.data, mimeType: img.mimeType }));
        const allExtraImages = [...queuedImages, ...extraImages];
        const toolDelta = consumeToolDelta(conv, tools);
        turn.deferredToolDeltas.length = 0;
        const suffix = [...deferredDeltas, toolDelta, ...queuedTexts, extraText, ...unavailableImageNotes].filter(Boolean).join('\n\n');
        let lastMcpIndex = -1;
        for (let i = pending.length - 1; i >= 0; i--) {
            if (pending[i]?.rawResult !== true) {
                lastMcpIndex = i;
                break;
            }
        }
        for (const [index, call] of pending.entries()) {
            const message = results.get(call.id);
            if (call.rawResult === true) {
                call.result.resolve(this.toRawBridgeResult(message.content, message.isError === true));
                continue;
            }
            const isLast = index === lastMcpIndex;
            const tail = isLast && suffix.length > 0 ? `\n\n${suffix}` : '';
            const result = await this.toBridgeResult(call.name, message.content, message.isError === true, Buffer.byteLength(tail, 'utf8'));
            if (this.disposed
                || !this.isOwned(conv)
                || conv.turn !== turn
                || conv.process !== proc
                || conv.sessionId !== sessionId
                || turn.abandoned) {
                for (const remaining of pending.slice(index)) {
                    remaining.result.resolve({ isError: true, content: [{ type: 'text', text: 'The session was stopped.' }] });
                }
                return 'lost';
            }
            if (tail.length > 0)
                result.content.push({ type: 'text', text: tail });
            if (isLast && allExtraImages.length > 0)
                result.content.push(...allExtraImages);
            call.result.resolve(result);
        }
        return 'resumed';
    }
    toRawBridgeResult(content, isError) {
        const items = [];
        for (const block of content) {
            if (block.type === 'text') {
                if (block.text.length > 0)
                    items.push({ type: 'text', text: block.text });
            }
            else {
                const rendered = renderTranscript([{ role: 'user', content: [block] }]);
                if (rendered.length > 0)
                    items.push({ type: 'text', text: rendered });
            }
        }
        if (items.length === 0)
            items.push({ type: 'text', text: '(no output)' });
        return { content: items, ...isError ? { isError: true } : {} };
    }
    isTurnLive(turn) {
        return !turn.finished && !turn.promptEnded;
    }
    /** Fault-tolerant image resolver for steer prompts: logs and degrades to `[image ... unavailable]`. */
    safeReadImage = async (block) => {
        try {
            return await this.host.readImage(block);
        }
        catch (error) {
            this.host.log.warn(`antigravity-acp: failed to read steered image ${block.attachment.attachmentId}: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
    };
    /**
     * Convert one DSH tool result into MCP content whose text stays within
     * `MAX_BRIDGE_RESULT_BYTES`, so `agy`'s own output truncation never cuts the
     * middle out of it.
     * @param toolName - DSH tool name, which selects the bounding strategy.
     * @param content - DSH result blocks.
     * @param isError - whether the tool failed.
     * @param reservedBytes - UTF-8 bytes the caller appends afterwards (a tool delta or steering suffix);
     * a suffix over three quarters of the ceiling is kept whole and can carry the result past it.
     * @returns the bridge result.
     */
    async toBridgeResult(toolName, content, isError, reservedBytes = 0) {
        const items = [];
        for (const block of content) {
            if (block.type === 'text') {
                if (block.text.length > 0)
                    items.push({ type: 'text', text: block.text });
            }
            else if (block.type === 'image' && block.offloaded !== true && this.host.canReadImages()) {
                let image;
                try {
                    image = await this.host.readImage(block);
                }
                catch (error) {
                    this.host.log.warn(`antigravity-acp: failed to read tool result image ${block.attachment.attachmentId}: ${error instanceof Error ? error.message : String(error)}`);
                }
                if (image !== undefined)
                    items.push({ type: 'image', data: image.data, mimeType: image.mimeType });
                else
                    items.push({ type: 'text', text: formatUnavailableImagePlaceholder(block.attachment.attachmentId) });
            }
            else {
                const rendered = renderTranscript([{ role: 'user', content: [block] }]);
                if (rendered.length > 0)
                    items.push({ type: 'text', text: rendered });
            }
        }
        if (items.length === 0)
            items.push({ type: 'text', text: '(no output)' });
        return { content: boundBridgeContent(toolName, items, reservedBytes, isError), ...isError ? { isError: true } : {} };
    }
    /** Abandon the live turn and end any in-flight step with a `TRANSPORT` or `ABORTED` failure. */
    dropTurn(conv, reason, keepPersisted = false, code = 'TRANSPORT') {
        this.clearSteerState(conv, reason);
        conv.backgroundSubagentActive = false;
        const turn = conv.turn;
        if (turn === undefined)
            return;
        turn.steerCancelPending = false;
        turn.onNativeToolSettled = undefined;
        if (!turn.finished && conv.sessionId !== undefined)
            conv.process?.cancel(conv.sessionId);
        turn.abandon(reason);
        if (!turn.finished) {
            turn.pushError(new LlmError(labeled(code, reason), code));
        }
        conv.turn = undefined;
        conv.dirty = true;
        conv.reportedToolCalls.clear();
        if (!keepPersisted && conv.purpose === MAIN_PURPOSE)
            this.sessions.forget(conv.dshSessionId);
    }
    isIdle(conv) {
        return conv.turn === undefined && !conv.opening;
    }
    async afterStep(conv) {
        conv.lastUsed = Date.now();
        const servedAccountId = conv.accountId;
        if (servedAccountId !== undefined) {
            this.pool.touch(servedAccountId);
            this.maybeRefreshPoolQuotas(servedAccountId);
        }
        const idle = this.isIdle(conv);
        if (idle && (conv.purpose !== MAIN_PURPOSE || conv.key.startsWith('anon-'))) {
            await this.resetSession(conv, true);
            if (this.isOwned(conv))
                this.conversations.delete(conv.key);
            return;
        }
        if (idle && conv.sessionId === undefined && this.isOwned(conv)) {
            this.conversations.delete(conv.key);
        }
    }
    isSlotQuotaRefreshable(slot) {
        return slot !== undefined
            && slot.layout.enabled
            && slot.verification === undefined
            && slot.relogin === undefined
            && typeof slot.email === 'string'
            && slot.email.length > 0;
    }
    hasElapsedExhaustedBucket(accountId, now) {
        const cached = this.quota.peekFor(accountId);
        if (cached?.status !== 'ok' || cached.groups.length === 0)
            return false;
        for (const group of cached.groups) {
            for (const bucket of group.buckets) {
                if (bucket.disabled !== true && bucket.remainingFraction <= QUOTA_EXHAUSTED_FRACTION && bucket.resetTime.trim().length > 0) {
                    const resetMs = Date.parse(bucket.resetTime);
                    if (Number.isFinite(resetMs) && resetMs <= now)
                        return true;
                }
            }
        }
        return false;
    }
    quotaRefreshIntervalFor(accountId, now) {
        const baseTtl = this.host.config.quotaTtlMs;
        const cached = this.quota.peekFor(accountId);
        if (cached?.status === 'ok' && cached.groups.length > 0) {
            if (this.hasElapsedExhaustedBucket(accountId, now))
                return 0;
            let minRemaining = 1;
            let sawActive = false;
            for (const group of cached.groups) {
                const rem = effectiveRemainingFraction(group, now);
                if (rem !== undefined) {
                    sawActive = true;
                    if (rem < minRemaining)
                        minRemaining = rem;
                }
            }
            if (sawActive) {
                if (minRemaining <= QUOTA_EXHAUSTED_FRACTION)
                    return Math.max(baseTtl, 300_000);
                if (minRemaining <= 0.15)
                    return Math.min(baseTtl, 30_000);
                if (minRemaining <= 0.35)
                    return Math.min(baseTtl, 60_000);
            }
        }
        return baseTtl;
    }
    scheduleQuotaRefresh(accountId, force = false) {
        if (this.disposed || this.binary === undefined)
            return;
        const slot = this.slots.get(accountId);
        if (!this.isSlotQuotaRefreshable(slot))
            return;
        if (this.quotaRefreshInFlight.has(accountId))
            return;
        const now = Date.now();
        const age = this.quota.ageMsFor(accountId, now);
        const interval = this.quotaRefreshIntervalFor(accountId, now);
        if (!force && age !== undefined && age < interval)
            return;
        // Once the adaptive refresh interval has elapsed (e.g. 30s when remaining <= 15%,
        // or 0ms right after an exhausted window resets), bypass QuotaReader's static TTL.
        const bypassCache = force || (age !== undefined && age >= interval && interval < this.host.config.quotaTtlMs);
        this.quotaRefreshInFlight.add(accountId);
        const task = this.quotaFor(accountId, bypassCache).then(() => undefined, () => undefined).finally(() => {
            this.quotaRefreshInFlight.delete(accountId);
            this.quotaRefreshTasks.delete(task);
        });
        this.quotaRefreshTasks.add(task);
    }
    maybeRefreshPoolQuotas(activeAccountId) {
        if (this.disposed || this.binary === undefined)
            return;
        const signedIn = [...this.slots.values()].filter(slot => this.isSlotQuotaRefreshable(slot));
        if (signedIn.length < 2)
            return;
        if (activeAccountId !== undefined)
            this.scheduleQuotaRefresh(activeAccountId, false);
        const now = Date.now();
        const peer = signedIn
            .filter(slot => slot.layout.id !== activeAccountId)
            .filter((slot) => {
            const age = this.quota.ageMsFor(slot.layout.id, now);
            return age === undefined || age >= this.quotaRefreshIntervalFor(slot.layout.id, now);
        })
            .sort((a, b) => {
            const ageA = this.quota.ageMsFor(a.layout.id, now);
            const ageB = this.quota.ageMsFor(b.layout.id, now);
            if (ageA === undefined && ageB !== undefined)
                return -1;
            if (ageA !== undefined && ageB === undefined)
                return 1;
            return (ageB ?? 0) - (ageA ?? 0);
        })[0];
        if (peer !== undefined)
            this.scheduleQuotaRefresh(peer.layout.id, false);
    }
    listTools(tenantKey) {
        const conv = tenantKey === undefined ? undefined : this.tenants.get(tenantKey);
        if (conv === undefined)
            return [];
        return [...conv.advertisedTools, AWAIT_TOOL, CALL_TOOL];
    }
    /**
     * Judge the `gen_metadata` row of the generation that is about to run one
     * tool call. A degraded route never executes the tool: the call is refused,
     * the prompt is cancelled, and the step fails with `DEGRADED_ROUTE` so the
     * harness re-asks the identical request and the plugin re-answers.
     * @param conv - the conversation issuing the call.
     * @param turn - its live ACP turn.
     * @param signal - DSH cancellation of the MCP call.
     * @returns an error result that refuses the call, or undefined to allow it.
     */
    async evaluateToolGate(conv, turn, signal) {
        if (conv.purpose !== MAIN_PURPOSE
            || conv.sessionId === undefined
            || conv.accountId === undefined
            || !isGemini4Flagship(conv.model ?? '')) {
            return undefined;
        }
        const slot = this.slots.get(conv.accountId);
        if (slot === undefined)
            return undefined;
        const dbPath = sessionDbPath(slot.layout.geminiDir, conv.sessionId);
        if (!existsSync(dbPath))
            return undefined;
        if (this.usageSource(conv, dbPath) !== 'gen')
            return undefined;
        const model = conv.model ?? 'gemini-4-hydrogen';
        const effort = conv.effort ?? this.defaultEffort();
        let verdict;
        const unlock = await this.gateMutex.acquire(conv.key);
        try {
            if (conv.turn !== turn || turn.abandoned) {
                return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true };
            }
            // The merged read judges the generation that is about to run this tool call and
            // stages its usage for the step that ends when the call is handed over.
            verdict = await this.readGenStepSample(conv, turn, dbPath, model, effort, { isToolStep: true });
        }
        finally {
            unlock();
        }
        if (signal.aborted || conv.turn !== turn || turn.abandoned || turn.finished) {
            return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true };
        }
        if (verdict?.degraded !== true)
            return undefined;
        // Speed, cache-granularity, and thinking-depth signals are evidence about the
        // route, not about this tool call: outside the intervention level, or once the
        // user turn's re-answer budget is spent, the call goes to the harness, whose own
        // permissions and approvals still apply, and the verdict stays on record.
        if (!this.intervenes(verdict) || !this.spendReanswer(conv)) {
            conv.health.recordDeliveredHit(verdict, model);
            if (this.intervenes(verdict)) {
                this.host.log.warn(`antigravity-acp: re-answer budget spent for ${conv.key}; handing the flagged tool call to the harness (${describeVerdict(verdict)})`);
            }
            return undefined;
        }
        conv.health.noteDegradedAttempt(verdict, model);
        this.host.log.warn(`antigravity-acp: refusing a flagged ${model} tool call in ${conv.key} and re-asking (${describeVerdict(verdict)})`);
        // The refused generation is never delivered, so its usage is never reported.
        turn.discardStagedUsage();
        // Only a cold session that never finished a round cannot be continued in
        // place once its turn was cancelled mid-tool-call; a reroll that already failed
        // once escapes too, because the fallback pool's block cache keeps matching the prefix.
        conv.reanswer.freshSession = (conv.reanswer.rounds === 0 && turn.toolSteps === 0)
            || conv.reanswer.granted >= SAME_SESSION_REANSWERS;
        if (conv.sessionId !== undefined)
            conv.process?.cancel(conv.sessionId);
        turn.events.push({ kind: 'error', error: degradedRouteError() });
        return {
            content: [{
                    type: 'text',
                    text: 'The harness is re-answering this request, so this tool call was NOT executed and no state changed.',
                }],
            isError: true,
        };
    }
    /**
     * Live intervention level of the route-health fingerprint: the settings-card
     * override, then the volatile config field, then `truncation`.
     * @returns the level the next verdict is judged against.
     */
    degradeAction() {
        return this.overrides.degradeAction ?? asDegradeAction(current(this.host.config.degradeAction)) ?? 'truncation';
    }
    /**
     * Whether a degraded verdict may refuse the answer or tool call it judged.
     * @param verdict - the degraded fingerprint.
     * @returns true when the configured intervention level covers this verdict.
     */
    intervenes(verdict) {
        if (!verdict.degraded)
            return false;
        const action = this.degradeAction();
        if (action === 'observe')
            return false;
        if (action === 'legacy')
            return true;
        return verdict.signals.some(signal => signal.kind === 'context_truncated');
    }
    /**
     * Spend one automatic re-answer from both the request budget and the user-turn
     * budget, and mark the conversation as awaiting the harness retry.
     * @param conv - the conversation whose attempt is being refused.
     * @returns false, spending nothing, when either budget is already exhausted.
     */
    spendReanswer(conv) {
        const budget = this.turnBudgets.get(conv);
        if (conv.reanswer.granted >= MAX_REANSWERS_PER_REQUEST)
            return false;
        if (budget !== undefined && budget.granted >= MAX_REANSWERS_PER_USER_TURN)
            return false;
        if (budget !== undefined)
            budget.granted += 1;
        conv.health.interceptedSteps += 1;
        conv.reanswer.granted += 1;
        conv.reanswer.awaiting = true;
        return true;
    }
    async callTool(request) {
        const conv = request.tenantKey !== undefined ? this.tenants.get(request.tenantKey) : undefined;
        if (conv === undefined) {
            return { content: [{ type: 'text', text: 'No harness turn is waiting for this tool call.' }], isError: true };
        }
        if (request.conversationId !== undefined && (conv.sessionId === undefined || request.conversationId !== conv.sessionId)) {
            return { content: [{ type: 'text', text: 'Tenant session mismatch.' }], isError: true };
        }
        const turn = conv.turn;
        if (turn === undefined || turn.finished) {
            return { content: [{ type: 'text', text: 'No harness turn is waiting for this tool call.' }], isError: true };
        }
        if (request.name === AWAIT_TOOL_NAME) {
            const callId = typeof request.arguments.call_id === 'string' ? request.arguments.call_id : '';
            const call = turn.calls.get(callId);
            if (call === undefined)
                return { content: [{ type: 'text', text: `Unknown harness call id ${callId}.` }], isError: true };
            turn.relaying = false;
            return this.awaitCall(turn, call, request.signal);
        }
        if (request.name === CALL_TOOL_NAME) {
            const rawTarget = typeof request.arguments.name === 'string' ? request.arguments.name.trim() : '';
            const targetName = rawTarget.startsWith(AGENT_TOOL_PREFIX) ? rawTarget.slice(AGENT_TOOL_PREFIX.length) : rawTarget;
            const rawArgs = request.arguments.arguments;
            const targetArgs = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
                ? rawArgs
                : {};
            if (!conv.toolNames.has(targetName)) {
                return { content: [{ type: 'text', text: `The harness has no tool named ${targetName}.` }], isError: true };
            }
            const gated = await this.evaluateToolGate(conv, turn, request.signal);
            if (gated !== undefined)
                return gated;
            if (request.signal.aborted || conv.turn !== turn || turn.abandoned || turn.finished) {
                return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true };
            }
            const normalizedArgs = targetName === ASK_USER_QUESTION_TOOL ? normalizeAskUserQuestionArgs(targetArgs) : targetArgs;
            const call = turn.park(targetName, normalizedArgs);
            return this.awaitCall(turn, call, request.signal);
        }
        if (!conv.toolNames.has(request.name)) {
            return { content: [{ type: 'text', text: `The harness has no tool named ${request.name}.` }], isError: true };
        }
        const gated = await this.evaluateToolGate(conv, turn, request.signal);
        if (gated !== undefined)
            return gated;
        if (request.signal.aborted || conv.turn !== turn || turn.abandoned || turn.finished) {
            return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true };
        }
        const normalizedArgs = request.name === ASK_USER_QUESTION_TOOL ? normalizeAskUserQuestionArgs(request.arguments) : request.arguments;
        const call = turn.park(request.name, normalizedArgs);
        return this.awaitCall(turn, call, request.signal);
    }
    async awaitCall(turn, call, signal) {
        let timer;
        let onAbort;
        const relayAfterMs = this.host.relayAfterMs ?? this.host.config.relayAfterMs ?? DEFAULT_RELAY_AFTER_MS;
        const relay = new Promise(resolve => { timer = setTimeout(() => resolve('relay'), relayAfterMs); });
        const aborted = new Promise(resolve => {
            if (signal.aborted) {
                resolve('aborted');
            }
            else {
                onAbort = () => resolve('aborted');
                signal.addEventListener('abort', onAbort, { once: true });
            }
        });
        try {
            const outcome = await Promise.race([call.result.promise, relay, aborted]);
            if (outcome === 'relay') {
                turn.relaying = true;
                return relayNotice(call);
            }
            if (outcome === 'aborted')
                return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true };
            return outcome;
        }
        finally {
            if (timer !== undefined)
                clearTimeout(timer);
            if (onAbort !== undefined)
                signal.removeEventListener('abort', onAbort);
        }
    }
    sweep() {
        const mainTtl = this.host.config.idleSessionTtlMs;
        const lowMem = availableMemoryBytes() < LOW_MEMORY_BYTES;
        const effectiveMainTtl = lowMem ? Math.min(mainTtl, LOW_MEMORY_IDLE_TTL_MS) : mainTtl;
        const subTtl = this.host.config.subagentSessionTtlMs ?? DEFAULT_SUBAGENT_SESSION_TTL_MS;
        const procTtl = this.host.config.idleProcessTtlMs ?? DEFAULT_IDLE_PROCESS_TTL_MS;
        const effectiveProcTtl = lowMem ? Math.min(procTtl, LOW_MEMORY_IDLE_TTL_MS) : procTtl;
        const now = Date.now();
        for (const conv of [...this.conversations.values()]) {
            const ttl = conv.isSubagent === true ? Math.min(effectiveMainTtl, subTtl) : effectiveMainTtl;
            if (this.isIdle(conv) && now - conv.lastUsed > ttl) {
                this.persistConversation(conv);
                void this.resetSession(conv, true);
                this.conversations.delete(conv.key);
            }
        }
        const busy = new Set();
        for (const conv of this.conversations.values()) {
            if (conv.accountId !== undefined && (conv.sessionId !== undefined || conv.opening || conv.turn !== undefined)) {
                busy.add(conv.accountId);
            }
        }
        for (const slot of this.slots.values()) {
            if (slot.process === undefined || slot.starting !== undefined || busy.has(slot.layout.id))
                continue;
            if (now - Math.max(this.pool.lastUsed(slot.layout.id), slot.readyAt) < effectiveProcTtl)
                continue;
            const proc = slot.process;
            slot.process = undefined;
            slot.engineMode = undefined;
            slot.frontCwd = undefined;
            slot.state = 'idle';
            slot.error = undefined;
            proc.stop();
        }
        if (!this.disposed && this.binary !== undefined && this.quotaRefreshTasks.size === 0) {
            const signedIn = [...this.slots.values()].filter(slot => this.isSlotQuotaRefreshable(slot));
            const sweepInterval = Math.min(this.host.config.quotaTtlMs, 30_000);
            if (signedIn.length >= 2 && now - this.quotaSweepAt >= sweepInterval) {
                this.quotaSweepAt = now;
                const stale = signedIn
                    .filter((slot) => {
                    const age = this.quota.ageMsFor(slot.layout.id, now);
                    return age === undefined || age >= this.quotaRefreshIntervalFor(slot.layout.id, now);
                })
                    .sort((a, b) => {
                    const ageA = this.quota.ageMsFor(a.layout.id, now);
                    const ageB = this.quota.ageMsFor(b.layout.id, now);
                    if (ageA === undefined && ageB !== undefined)
                        return -1;
                    if (ageA !== undefined && ageB === undefined)
                        return 1;
                    return (ageB ?? 0) - (ageA ?? 0);
                })
                    .slice(0, 2);
                for (const slot of stale)
                    this.scheduleQuotaRefresh(slot.layout.id, false);
            }
        }
        if (!this.disposed && this.weeklyWarmup()) {
            const scanInterval = this.host.warmupScanIntervalMs ?? AUTO_WARMUP_SCAN_INTERVAL_MS;
            if (now - this.weeklyWarmupSweepAt >= scanInterval && this.autoWarmupInFlight === undefined) {
                this.weeklyWarmupSweepAt = now;
                this.scheduleAutoWeeklyWarmup();
            }
        }
    }
    sleepWarmup(ms) {
        if (ms <= 0 || this.disposed || this.warmupAbort.signal.aborted)
            return Promise.resolve();
        return new Promise((resolve) => {
            const onAbort = () => {
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                this.warmupAbort.signal.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            timer.unref?.();
            this.warmupAbort.signal.addEventListener('abort', onAbort, { once: true });
        });
    }
    isSlotWarmupEligible(slot) {
        if (slot === undefined || !slot.layout.enabled)
            return false;
        if (slot.verification !== undefined || slot.relogin !== undefined)
            return false;
        if (typeof slot.email !== 'string' || slot.email.trim().length === 0)
            return false;
        return true;
    }
    async ensureWarmupInventory(slot) {
        if (slot.rawModelIds !== undefined && slot.rawModelIds.length > 0 && slot.projectId !== undefined)
            return;
        const env = accountEnv(slot.layout);
        const inspected = await inspectCloudCodeAccount({
            layout: slot.layout,
            binary: this.binary,
            version: this.contextProbe.current?.version,
            env,
            runCommand: this.host.runCommand,
            unhealthyHosts: this.warmupUnhealthyHosts,
            ...(this.host.cloudCodeTransport !== undefined ? { transport: this.host.cloudCodeTransport } : {}),
        });
        if (inspected === undefined || this.disposed || this.slots.get(slot.layout.id) !== slot)
            return;
        if (inspected.projectId !== undefined)
            slot.projectId = inspected.projectId;
        if (inspected.consumerTrack !== undefined)
            slot.consumerTrack = inspected.consumerTrack;
        if (inspected.rawModelIds !== undefined && inspected.rawModelIds.length > 0) {
            slot.rawModelIds = [...inspected.rawModelIds];
        }
        if (inspected.disabledModels.length > 0)
            slot.disabledModels = [...inspected.disabledModels];
        if (inspected.models.length > 0) {
            slot.availableModels = inspected.models.map(m => ({ ...m }));
            slot.effortsByModel = { ...inspected.effortsByModel };
            slot.maxTokensByModel = { ...inspected.maxTokensByModel };
            slot.catalogObserved = true;
            this.syncSlotCatalogCache(slot);
        }
        if (inspected.subscriptionTier !== undefined) {
            slot.subscriptionTier = inspected.subscriptionTier;
            if (inspected.subscriptionName !== undefined)
                slot.subscriptionName = inspected.subscriptionName;
            writeCachedPlan(slot.layout.geminiDir, {
                subscriptionTier: inspected.subscriptionTier,
                ...(inspected.subscriptionName !== undefined ? { subscriptionName: inspected.subscriptionName } : {}),
            });
        }
    }
    async warmAccountWeeklyBuckets(slot, options) {
        const items = [];
        const accountId = slot.layout.id;
        const accountLabel = this.accountLabel(slot.layout);
        if (!slot.layout.enabled) {
            if (options.mode === 'manual-account') {
                items.push({ accountId, accountLabel, group: options.groups[0] ?? 'gemini', bucketId: '', status: 'skipped', reason: 'disabled' });
            }
            return { items, warmedAny: false };
        }
        if (slot.verification !== undefined) {
            if (options.mode === 'manual-account') {
                items.push({
                    accountId,
                    accountLabel,
                    group: options.groups[0] ?? 'gemini',
                    bucketId: '',
                    status: 'skipped',
                    reason: 'verification-required',
                    error: slot.verification.message,
                });
            }
            return { items, warmedAny: false };
        }
        if (slot.relogin !== undefined) {
            if (options.mode === 'manual-account') {
                items.push({
                    accountId,
                    accountLabel,
                    group: options.groups[0] ?? 'gemini',
                    bucketId: '',
                    status: 'skipped',
                    reason: 'relogin-required',
                    error: slot.relogin.message,
                });
            }
            return { items, warmedAny: false };
        }
        if (typeof slot.email !== 'string' || slot.email.trim().length === 0) {
            slot.email = await this.slotEmail(slot);
            if (this.disposed)
                return { items, warmedAny: false };
            if (typeof slot.email !== 'string' || slot.email.trim().length === 0) {
                if (options.mode === 'manual-account') {
                    items.push({ accountId, accountLabel, group: options.groups[0] ?? 'gemini', bucketId: '', status: 'skipped', reason: 'not-signed-in' });
                }
                return { items, warmedAny: false };
            }
        }
        const forceRead = options.mode !== 'auto';
        const snapshot = await this.quotaForInternal(accountId, forceRead, { skipAutoWarmup: true });
        if (this.disposed || this.slots.get(accountId) !== slot)
            return { items, warmedAny: false };
        if (snapshot.status !== 'ok') {
            if (options.mode === 'manual-account') {
                items.push({
                    accountId,
                    accountLabel,
                    group: options.groups[0] ?? 'gemini',
                    bucketId: '',
                    status: snapshot.verificationRequired || snapshot.reloginRequired || snapshot.notSignedIn ? 'skipped' : 'failed',
                    reason: snapshot.verificationRequired ? 'verification-required' : (snapshot.reloginRequired || snapshot.notSignedIn ? 'relogin-required' : 'quota-error'),
                    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
                });
            }
            return { items, warmedAny: false };
        }
        const now = Date.now();
        const candidates = collectWeeklyWarmupBuckets(snapshot, options.groups, now);
        if (candidates.length === 0) {
            if (options.mode === 'manual-account') {
                items.push({
                    accountId,
                    accountLabel,
                    group: options.groups[0] ?? 'gemini',
                    bucketId: '',
                    status: 'skipped',
                    reason: 'timer-active',
                });
            }
            return { items, warmedAny: false };
        }
        const accountKey = warmupAccountKey(accountId, slot.email);
        const eligible = [];
        for (const candidate of candidates) {
            if (options.mode === 'auto' && this.warmupHistory.isWeeklyCoolingDown(accountKey, candidate.bucket.id, candidate.cycleId, now)) {
                items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, status: 'skipped', reason: 'cooldown' });
                continue;
            }
            if (options.mode === 'manual-all' && options.force !== true && this.warmupHistory.isManualCoolingDown(accountKey, candidate.group, now)) {
                items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, status: 'skipped', reason: 'cooldown' });
                continue;
            }
            eligible.push(candidate);
        }
        if (eligible.length === 0)
            return { items, warmedAny: false };
        if (this.host.warmupPing === undefined) {
            try {
                await this.ensureWarmupInventory(slot);
            }
            catch (error) {
                if (error instanceof VerificationRequiredError) {
                    slot.verification = { message: error.message, url: error.verificationUrl, at: Date.now() };
                    for (const candidate of eligible) {
                        items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, status: 'failed', reason: 'verification-required', error: error.message });
                    }
                    return { items, warmedAny: false };
                }
                if (error instanceof AuthRejectedError) {
                    const catalogChanged = this.clearSlotAuthState(slot);
                    slot.relogin = { message: error.message, at: Date.now(), notSignedIn: true };
                    this.emailRefreshAt = 0;
                    if (catalogChanged)
                        this.notifyModelsChanged();
                    for (const candidate of eligible) {
                        items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, status: 'failed', reason: 'relogin-required', error: error.message });
                    }
                    return { items, warmedAny: false };
                }
                // Inventory discovery can fail transiently while cached models still allow picking a target.
            }
        }
        if (this.disposed || this.slots.get(accountId) !== slot)
            return { items, warmedAny: false };
        const pinger = this.host.warmupPing ?? sendCloudCodeWarmupPing;
        let warmedAny = false;
        for (let i = 0; i < eligible.length; i += 1) {
            if (this.disposed || this.slots.get(accountId) !== slot)
                break;
            const candidate = eligible[i];
            const model = pickWarmupModelForGroup(candidate.group, slot.rawModelIds ?? [], {
                catalogModels: slot.availableModels?.map(m => m.id),
                effortsByModel: slot.effortsByModel,
                disabledModels: slot.disabledModels,
            });
            if (model === undefined) {
                items.push({
                    accountId,
                    accountLabel,
                    group: candidate.group,
                    bucketId: candidate.bucket.id,
                    status: 'skipped',
                    reason: 'no-entitled-model',
                });
                continue;
            }
            if (i > 0 && options.stepDelayMs > 0) {
                const extra = options.jitterMs > 0 ? Math.floor(Math.random() * options.jitterMs) : 0;
                await this.sleepWarmup(options.stepDelayMs + extra);
                if (this.disposed)
                    break;
            }
            try {
                const res = await pinger({
                    layout: slot.layout,
                    model,
                    ...(slot.projectId !== undefined ? { projectId: slot.projectId } : {}),
                    ...(slot.consumerTrack !== undefined ? { consumerTrack: slot.consumerTrack } : {}),
                    binary: this.binary,
                    version: this.contextProbe.current?.version,
                    env: accountEnv(slot.layout),
                    runCommand: this.host.runCommand,
                    unhealthyHosts: this.warmupUnhealthyHosts,
                    ...(this.host.cloudCodeTransport !== undefined ? { transport: this.host.cloudCodeTransport } : {}),
                });
                if (res.ok) {
                    warmedAny = true;
                    const ts = Date.now();
                    if (options.mode === 'auto') {
                        this.warmupHistory.recordWeeklySuccess(accountKey, candidate.bucket.id, candidate.cycleId, accountId, ts);
                    }
                    else {
                        this.warmupHistory.recordManualSuccess(accountKey, candidate.group, candidate.bucket.id, candidate.cycleId, accountId, ts);
                    }
                    items.push({
                        accountId,
                        accountLabel,
                        group: candidate.group,
                        bucketId: candidate.bucket.id,
                        model,
                        status: 'warmed',
                        durationMs: res.durationMs,
                    });
                    this.host.log.info(`antigravity-acp: weekly warmup started ${candidate.group} (${candidate.bucket.id}) on "${accountId}" via ${model} (${String(res.durationMs)}ms)`);
                }
                else {
                    if (options.mode === 'auto') {
                        this.warmupHistory.recordWeeklyFailure(accountKey, candidate.bucket.id, candidate.cycleId, Date.now());
                    }
                    items.push({
                        accountId,
                        accountLabel,
                        group: candidate.group,
                        bucketId: candidate.bucket.id,
                        model,
                        status: 'failed',
                        reason: res.retired ? 'retired' : (res.forbidden ? 'forbidden' : 'upstream-error'),
                        durationMs: res.durationMs,
                        ...(res.error !== undefined ? { error: res.error } : {}),
                    });
                    this.host.log.warn(`antigravity-acp: weekly warmup failed for ${candidate.group} (${candidate.bucket.id}) on "${accountId}" via ${model}: ${res.error ?? `HTTP ${String(res.status)}`}`);
                }
            }
            catch (error) {
                if (error instanceof VerificationRequiredError) {
                    slot.verification = { message: error.message, url: error.verificationUrl, at: Date.now() };
                    items.push({
                        accountId,
                        accountLabel,
                        group: candidate.group,
                        bucketId: candidate.bucket.id,
                        model,
                        status: 'failed',
                        reason: 'verification-required',
                        error: error.message,
                    });
                    this.host.log.warn(`antigravity-acp: weekly warmup paused "${accountId}" (verification required): ${error.message}`);
                    break;
                }
                if (error instanceof AuthRejectedError) {
                    const catalogChanged = this.clearSlotAuthState(slot);
                    slot.relogin = { message: error.message, at: Date.now(), notSignedIn: true };
                    this.emailRefreshAt = 0;
                    if (catalogChanged)
                        this.notifyModelsChanged();
                    items.push({
                        accountId,
                        accountLabel,
                        group: candidate.group,
                        bucketId: candidate.bucket.id,
                        model,
                        status: 'failed',
                        reason: 'relogin-required',
                        error: error.message,
                    });
                    break;
                }
                if (options.mode === 'auto') {
                    this.warmupHistory.recordWeeklyFailure(accountKey, candidate.bucket.id, candidate.cycleId, Date.now());
                }
                const message = error instanceof Error ? error.message : String(error);
                items.push({
                    accountId,
                    accountLabel,
                    group: candidate.group,
                    bucketId: candidate.bucket.id,
                    model,
                    status: 'failed',
                    reason: 'error',
                    error: message,
                });
                this.host.log.warn(`antigravity-acp: weekly warmup errored for ${candidate.group} on "${accountId}": ${message}`);
            }
        }
        if (warmedAny && !this.disposed) {
            if (options.postRefreshDelayMs > 0)
                await this.sleepWarmup(options.postRefreshDelayMs);
            if (!this.disposed && this.slots.get(accountId) === slot) {
                await this.quotaForInternal(accountId, true, { skipAutoWarmup: true }).catch(() => undefined);
            }
        }
        return { items, warmedAny };
    }
    summarizeWarmup(mode, items) {
        let warmed = 0;
        let skipped = 0;
        let failed = 0;
        for (const item of items) {
            if (item.status === 'warmed')
                warmed += 1;
            else if (item.status === 'failed')
                failed += 1;
            else
                skipped += 1;
        }
        const summary = {
            triggeredAt: new Date().toISOString(),
            mode,
            warmed,
            skipped,
            failed,
            items,
        };
        if (mode !== 'auto' || warmed > 0 || failed > 0) {
            this.lastQuotaWarmup = summary;
        }
        return summary;
    }
    scheduleAutoWeeklyWarmup() {
        if (this.disposed || !this.weeklyWarmup() || this.autoWarmupInFlight !== undefined)
            return;
        const task = this.runAutoWeeklyWarmup().finally(() => {
            if (this.autoWarmupInFlight === task)
                this.autoWarmupInFlight = undefined;
            this.quotaWarmupTasks.delete(task);
        });
        this.autoWarmupInFlight = task;
        this.quotaWarmupTasks.add(task);
    }
    scheduleAccountWeeklyWarmup(accountId) {
        if (this.disposed || !this.weeklyWarmup())
            return;
        if (this.autoWarmupInFlight !== undefined || this.accountAutoWarmupInFlight.has(accountId))
            return;
        const slot = this.slots.get(accountId);
        if (!this.isSlotWarmupEligible(slot))
            return;
        this.accountAutoWarmupInFlight.add(accountId);
        const task = this.warmAccountWeeklyBuckets(slot, {
            mode: 'auto',
            groups: this.weeklyWarmupGroups(),
            stepDelayMs: this.host.warmupStepDelayMs ?? AUTO_WARMUP_STEP_DELAY_MS,
            jitterMs: this.host.warmupStepDelayMs !== undefined ? 0 : AUTO_WARMUP_STEP_JITTER_MS,
            postRefreshDelayMs: this.host.warmupPostRefreshDelayMs ?? WARMUP_POST_REFRESH_DELAY_MS,
        }).then(({ items }) => {
            if (items.some(item => item.status === 'warmed' || item.status === 'failed')) {
                this.summarizeWarmup('auto', items);
            }
        }, () => undefined).finally(() => {
            this.accountAutoWarmupInFlight.delete(accountId);
            this.quotaWarmupTasks.delete(task);
        });
        this.quotaWarmupTasks.add(task);
    }
    /**
     * Automatic 7-day weekly reset warmup scan across every eligible account in the pool.
     * Executes strictly serially across accounts and buckets with pacing to avoid bursts.
     */
    async runAutoWeeklyWarmup() {
        if (this.disposed || !this.weeklyWarmup()) {
            return { triggeredAt: new Date().toISOString(), mode: 'auto', warmed: 0, skipped: 0, failed: 0, items: [] };
        }
        await this.refreshAccountEmails({ force: false });
        if (this.disposed) {
            return { triggeredAt: new Date().toISOString(), mode: 'auto', warmed: 0, skipped: 0, failed: 0, items: [] };
        }
        const groups = this.weeklyWarmupGroups();
        const stepDelayMs = this.host.warmupStepDelayMs ?? AUTO_WARMUP_STEP_DELAY_MS;
        const jitterMs = this.host.warmupStepDelayMs !== undefined ? 0 : AUTO_WARMUP_STEP_JITTER_MS;
        const postRefreshDelayMs = this.host.warmupPostRefreshDelayMs ?? WARMUP_POST_REFRESH_DELAY_MS;
        const eligibleSlots = [...this.slots.values()].filter(slot => this.isSlotWarmupEligible(slot));
        const allItems = [];
        for (let i = 0; i < eligibleSlots.length; i += 1) {
            if (this.disposed || !this.weeklyWarmup())
                break;
            const slot = eligibleSlots[i];
            const { items, warmedAny } = await this.warmAccountWeeklyBuckets(slot, {
                mode: 'auto',
                groups,
                stepDelayMs,
                jitterMs,
                postRefreshDelayMs,
            });
            allItems.push(...items);
            if (warmedAny && i + 1 < eligibleSlots.length && stepDelayMs > 0) {
                const extra = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
                await this.sleepWarmup(stepDelayMs + extra);
            }
        }
        this.warmupHistory.prune();
        return this.summarizeWarmup('auto', allItems);
    }
    /**
     * Manually trigger 7-day weekly quota warmup for one account (bypasses the
     * 4-hour manual cooldown) or all eligible accounts in the pool (bounded
     * concurrency, respects 4-hour manual cooldown unless `force: true`).
     * @param request - optional account id, group subset, and force flag.
     * @returns aggregated warmup summary.
     */
    async quotaWarmup(request = {}) {
        const groups = request.groups !== undefined && request.groups.length > 0
            ? request.groups
            : this.weeklyWarmupGroups();
        const stepDelayMs = this.host.warmupStepDelayMs ?? MANUAL_WARMUP_BUCKET_DELAY_MS;
        const postRefreshDelayMs = this.host.warmupPostRefreshDelayMs ?? WARMUP_POST_REFRESH_DELAY_MS;
        if (request.accountId !== undefined) {
            const slot = this.slotFor(request.accountId);
            this.manualWarmupCount += 1;
            const task = this.warmAccountWeeklyBuckets(slot, {
                mode: 'manual-account',
                groups,
                force: true,
                stepDelayMs,
                jitterMs: 0,
                postRefreshDelayMs,
            }).finally(() => {
                this.manualWarmupCount = Math.max(0, this.manualWarmupCount - 1);
                this.quotaWarmupTasks.delete(task);
            });
            this.quotaWarmupTasks.add(task);
            const { items } = await task;
            return this.summarizeWarmup('manual-account', items);
        }
        this.manualWarmupCount += 1;
        const runAll = async () => {
            await this.refreshAccountEmails({ force: false });
            if (this.disposed) {
                return { triggeredAt: new Date().toISOString(), mode: 'manual-all', warmed: 0, skipped: 0, failed: 0, items: [] };
            }
            const candidates = [...this.slots.values()].filter(slot => this.isSlotWarmupEligible(slot));
            const resultsByIndex = Array.from({ length: candidates.length }, () => []);
            const concurrency = Math.min(MANUAL_WARMUP_ACCOUNT_CONCURRENCY, Math.max(1, candidates.length));
            let cursor = 0;
            const worker = async () => {
                for (;;) {
                    if (this.disposed)
                        return;
                    const index = cursor++;
                    const slot = candidates[index];
                    if (slot === undefined)
                        return;
                    const { items } = await this.warmAccountWeeklyBuckets(slot, {
                        mode: 'manual-all',
                        groups,
                        force: request.force === true,
                        stepDelayMs,
                        jitterMs: 0,
                        postRefreshDelayMs,
                    });
                    resultsByIndex[index] = items;
                }
            };
            if (candidates.length > 0) {
                await Promise.all(Array.from({ length: concurrency }, () => worker()));
            }
            return this.summarizeWarmup('manual-all', resultsByIndex.flat());
        };
        const task = runAll().finally(() => {
            this.manualWarmupCount = Math.max(0, this.manualWarmupCount - 1);
            this.quotaWarmupTasks.delete(task);
        });
        this.quotaWarmupTasks.add(task);
        return task;
    }
    /**
     * Prepare an account sandbox and start an interactive sign-in.
     * @param accountId - account to sign in.
     * @param channel - login channel to start (`unified` by default).
     * @returns the authorization URL and a terminal command fallback.
     */
    async beginLogin(accountId, channel = 'unified') {
        if (this.disposed)
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        const slot = this.slotFor(accountId);
        const binary = this.binary ?? resolveAgyBinary(this.host.config.command);
        this.binary = binary;
        await ensureLayout(slot.layout, this.host.runCommand, process.platform, this.engineMode());
        if (this.disposed)
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        const version = this.contextProbe.current?.version ?? await readVersion(binary, this.host.runCommand);
        const resolved = loginArgs(binary, version, channel);
        const loginEnv = {
            ...accountEnv(slot.layout),
            AGY_UNIFIED_LOGIN: resolved.channel === 'legacy' ? '0' : '1',
        };
        const command = loginCommand(slot.layout, binary, process.platform, { channel: resolved.channel, version });
        this.logins.get(accountId)?.child.terminate();
        this.logins.delete(accountId);
        const child = this.host.spawnAcp(resolved.argv, slot.layout.workspace, loginEnv);
        const url = await readLoginUrl(child, 45_000);
        if (this.disposed) {
            child.terminate();
            await child.exited.catch(() => undefined);
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        }
        if (url.length === 0) {
            const stderr = child.stderrTail().trim();
            child.terminate();
            throw new LlmError(`Antigravity returned no sign-in URL for account "${accountId}".${stderr.length > 0 ? ` ${stderr}` : ''} Run this in a terminal instead: ${command}`, 'AUTH');
        }
        void child.exited.then(() => { if (this.logins.get(accountId)?.child === child)
            this.logins.delete(accountId); });
        this.logins.set(accountId, { child, url, channel: resolved.channel, env: loginEnv });
        return { accountId, url, command, channel: resolved.channel };
    }
    /** Whether an interactive sign-in is currently pending for any account. */
    hasPendingLogins() {
        return this.logins.size > 0;
    }
    /**
     * Finish an interactive sign-in with the authorization code from the browser.
     * @param accountId - account being signed in.
     * @param code - authorization code pasted from the browser.
     * @returns whether the account now holds a credential.
     */
    async completeLogin(accountId, code) {
        const session = this.logins.get(accountId);
        if (session === undefined)
            return { ok: false, email: undefined, error: 'No sign-in is pending for this account.' };
        const slot = this.slotFor(accountId);
        session.child.stdin.write(`${code.trim()}\n`);
        let timeoutHandle;
        const outcome = await Promise.race([
            session.child.exited,
            new Promise((resolve) => {
                timeoutHandle = setTimeout(() => resolve('timeout'), 120_000);
                timeoutHandle.unref?.();
            }),
        ]).finally(() => {
            if (timeoutHandle !== undefined)
                clearTimeout(timeoutHandle);
        });
        if (this.logins.get(accountId)?.child === session.child)
            this.logins.delete(accountId);
        if (outcome === 'timeout') {
            session.child.terminate();
            return { ok: false, email: undefined, error: 'The sign-in did not finish within 120 seconds.' };
        }
        if (outcome.code === 0) {
            try {
                syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, false, session.env);
            }
            catch {
                // The credential read below decides whether the sign-in actually landed.
            }
        }
        let identity = await this.slotAuthIdentity(slot, session.env);
        for (let attempt = 0; identity.email === undefined && outcome.code === 0 && attempt < 3; attempt++) {
            await delay(150);
            identity = await this.slotAuthIdentity(slot, session.env);
        }
        slot.email = identity.email;
        slot.authChannel = identity.authChannel;
        slot.dualChannel = identity.dualChannel;
        this.quota.clear();
        // This account's credential just changed; the cached pass predates it.
        this.emailRefreshAt = 0;
        const ok = identity.email !== undefined || outcome.code === 0;
        if (ok) {
            // Even a same-slot re-login can replace the identity. Retire the old
            // process on the next idle request rather than interrupt a live tool.
            this.quota.forget(slot.layout.id);
            forgetCachedPlan(slot.layout.geminiDir);
            slot.env = accountEnv(slot.layout);
            slot.preflight = undefined;
            if (slot.process)
                this.frontWindows.delete(slot.process);
            if (this.clearSlotAuthState(slot, { keepEmail: true }))
                this.notifyModelsChanged();
        }
        return {
            ok,
            email: slot.email,
            ...(slot.authChannel !== undefined ? { authChannel: slot.authChannel } : {}),
            ...(slot.dualChannel ? { dualChannel: true } : {}),
            error: ok ? undefined : `agy exited with code ${String(outcome.code)} ${session.child.stderrTail()}`.trim(),
        };
    }
    /**
     * Abandon a pending sign-in.
     * @param accountId - account whose sign-in should stop.
     */
    cancelLogin(accountId) {
        const session = this.logins.get(accountId);
        if (session === undefined)
            return;
        this.logins.delete(accountId);
        session.child.terminate();
    }
    /**
     * Mint a fresh 48-bit hex turn tag (`agy_<tag>_<n>`) disjoint from every
     * call id already issued by this runtime or present in `messages`, so
     * multi-turn tool calls and derived `<rootCallId>:ptc:<n>` sub-call ids
     * never collide within a durable session.
     */
    nextTurnTag(messages) {
        collectUsedTurnTags(messages, this.usedTurnTags);
        for (;;) {
            const candidate = randomBytes(6).toString('hex');
            if (!this.usedTurnTags.has(candidate)) {
                this.usedTurnTags.add(candidate);
                return candidate;
            }
        }
    }
}
function collectUsedTurnTags(messages, into) {
    const recordId = (id) => {
        if (typeof id !== 'string')
            return;
        const match = /^agy_([0-9a-f]+)_/i.exec(id);
        if (match?.[1] !== undefined)
            into.add(match[1].toLowerCase());
    };
    for (const message of messages) {
        if (message.role === 'tool') {
            recordId(message.toolCallId);
        }
        else if (message.role === 'assistant') {
            for (const block of message.content) {
                if (block.type === 'tool-call')
                    recordId(block.id);
            }
        }
    }
}
async function readLoginUrl(child, timeoutMs) {
    let buffer = '';
    const match = () => /https:\/\/accounts\.google\.com\/[^\s"'<>]+/.exec(buffer)?.[0];
    return new Promise((resolve) => {
        const finish = () => {
            clearTimeout(timer);
            child.stdout.off('data', onData);
            resolve(match() ?? '');
        };
        const onData = (chunk) => {
            buffer += chunk.toString();
            if (match() !== undefined)
                finish();
        };
        const timer = setTimeout(finish, timeoutMs);
        child.stdout.on('data', onData);
        void child.exited.then(finish, finish);
    });
}
function isUnknownModelFailure(error) {
    return error?.code === 'UNKNOWN_MODEL';
}
function isQuotaFailure(error) {
    const code = failureCode(error);
    if (code === 'QUOTA' || code === 'RATE_LIMIT')
        return true;
    const message = error instanceof Error ? error.message : String(error);
    return /quota|resource.?exhausted|limit reached|exceeded your|rate.?limit|429|too many requests/i.test(message);
}
/**
 * Identity of one model request: its message ids, system digest, model, and
 * purpose. DSH's request-retry layer repeats a failed step with the identical
 * request, which is exactly what this key recognizes.
 * @param options - the request.
 * @param system - its system text.
 * @returns the opaque key.
 */
/**
 * Identity of the user turn one request belongs to: every step that answers the
 * same latest user message shares it, a new user message starts a new one.
 * @param options - the request.
 * @param messages - its history without the system prompt.
 * @returns purpose, model, and the id of the latest user message.
 */
function userTurnKey(options, messages) {
    let lastUser = '';
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.role === 'user') {
            lastUser = String(message.id ?? '');
            break;
        }
    }
    return `${String(options.purpose ?? '')}|${options.model}|${lastUser}`;
}
/**
 * ACP `clientInfo.version` derived from the `agy --version` text.
 * @param version - version text reported by the preflight.
 * @returns its `major.minor.patch`, or the fallback version when it carries none.
 */
export function acpClientVersion(version) {
    return /(\d+\.\d+\.\d+)/u.exec(version)?.[1] ?? FALLBACK_ACP_CLIENT_VERSION;
}
/** Compact signal list for logs, e.g. `score 4: fast_decode+2, block_cache+2`. */
function describeVerdict(verdict) {
    return `score ${verdict.score}: ${verdict.signals.map(signal => `${signal.kind}+${signal.points}`).join(', ') || 'no signals'}`;
}
function reanswerKey(options, system) {
    return `${String(options.purpose ?? '')}|${options.model}|${digest(system)}|${messageIds(options.messages).join(',')}`;
}
/**
 * Stable failure code of an error. Errors raised inside the plugin already
 * carry one; anything else is classified through {@link mapError}, so a plain
 * transport failure is judged by the same wording the transcript would show.
 * @param error - the failure.
 * @returns the code, or undefined when none can be derived.
 */
function failureCode(error) {
    const own = error?.code;
    if (typeof own === 'string' && own.length > 0)
        return own;
    const mapped = mapError(error);
    return typeof mapped.code === 'string' && mapped.code.length > 0 ? mapped.code : undefined;
}
/**
 * Parse a duration such as `41.2s`, `45m`, `2h3m4s`, `1h 44m 7s`, `2d 14h`,
 * or `1 hour, 34 minutes` into milliseconds.
 * @param text - the duration text.
 * @returns the duration, or undefined when the text carries no valid units.
 */
function parseDurationMs(text) {
    const cleaned = text.trim().replace(/[.,;]+$/, '').trim();
    if (cleaned.length === 0)
        return undefined;
    const unitRe = /(\d+(?:\.\d+)?)\s*(d(?:ays?)?|h(?:r|rs|ours?)?|m(?:in|ins|inutes?)?|s(?:ec|ecs|econds?)?)(?![a-z])/gi;
    let cursor = 0;
    let totalSeconds = 0;
    let matched = 0;
    for (const match of cleaned.matchAll(unitRe)) {
        const start = match.index ?? 0;
        const between = cleaned.slice(cursor, start);
        if (!/^[\s,]*(?:and[\s,]+)?$/i.test(between))
            return undefined;
        const amount = Number(match[1]);
        if (!Number.isFinite(amount))
            return undefined;
        const unit = (match[2] ?? '').toLowerCase()[0];
        if (unit === 'd')
            totalSeconds += amount * 86_400;
        else if (unit === 'h')
            totalSeconds += amount * 3_600;
        else if (unit === 'm')
            totalSeconds += amount * 60;
        else if (unit === 's')
            totalSeconds += amount;
        else
            return undefined;
        matched += 1;
        cursor = start + match[0].length;
    }
    if (matched === 0 || cleaned.slice(cursor).trim().length > 0)
        return undefined;
    const ms = totalSeconds * 1_000;
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}
/**
 * Delay upstream asked the caller to wait before retrying, when it stated one
 * in relative terms (`retry in 41.2s`, `reset after 2h3m4s`, `resets in 1h 44m 7s`,
 * `resets in 1 hour, 34 minutes`, `"retryDelay": "41s"`).
 * @param error - the failure.
 * @returns the delay in milliseconds, or undefined when unstated.
 */
function retryAfterMsFromError(error) {
    const message = error instanceof Error ? error.message : String(error);
    const quoted = /"retryDelay"\s*:\s*"([^"]+)"/i.exec(message)?.[1];
    if (quoted !== undefined) {
        const ms = parseDurationMs(quoted);
        if (ms !== undefined)
            return ms;
    }
    const relative = /(?:retry|resets?)\s+(?:after|in)\s+(\d+(?:\.\d+)?\s*(?:d(?:ays?)?|h(?:r|rs|ours?)?|m(?:in|ins|inutes?)?|s(?:ec|ecs|econds?)?)(?![a-z])(?:(?:[\s,]+(?:and[\s,]+)?|\s*)\d+(?:\.\d+)?\s*(?:d(?:ays?)?|h(?:r|rs|ours?)?|m(?:in|ins|inutes?)?|s(?:ec|ecs|econds?)?)(?![a-z]))*)/i.exec(message)?.[1];
    return relative === undefined ? undefined : parseDurationMs(relative);
}
/**
 * Reset time an error reports, as an ISO timestamp. A stated absolute reset
 * wins; a relative delay is converted to `now + delay`.
 * @param error - the failure.
 * @returns the ISO reset timestamp, or undefined when unstated.
 */
function resetTimeFromError(error) {
    const message = error instanceof Error ? error.message : String(error);
    const absolute = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/.exec(message)?.[0];
    if (absolute !== undefined)
        return absolute;
    const delayMs = retryAfterMsFromError(error);
    return delayMs === undefined ? undefined : new Date(Date.now() + delayMs).toISOString();
}
function canonicalizeExistingDir(dir) {
    if (dir === undefined || dir.length === 0)
        return undefined;
    try {
        if (!existsSync(dir) || !statSync(dir).isDirectory())
            return undefined;
        try {
            return realpathSync(dir);
        }
        catch {
            return dir;
        }
    }
    catch {
        return undefined;
    }
}
function formatPermissionDenialContinuation(denials, sessionCwd) {
    const mode = denials[0]?.sandboxMode ?? 'workspace-write';
    const summary = denials.map(d => `${d.tool} (${d.reason})`).join('; ');
    const guidance = mode === 'read-only'
        ? 'This session is in read-only mode: file modifications and shell commands are disabled. Use only read/search tools (or allowed `mcp_dsh_*` tools) and answer the user directly.'
        : `This session is in workspace-write mode: file modifications are restricted to the session workspace${sessionCwd !== undefined ? ` (\`${sessionCwd}\`)` : ''} and configured writable roots. Do not write outside those directories; stay within the workspace or explain the restriction to the user.`;
    return `[HARNESS_SANDBOX_NOTICE] Native tool call refused by DSH sandbox policy: ${summary}. ${guidance}`;
}
function buildWritableRoots(effectiveCwd, sessionContext) {
    const candidates = [
        effectiveCwd,
        sessionContext.workspaceRoot,
        ...(sessionContext.additionalWritableRoots ?? []),
        tmpdir(),
        ...(process.platform === 'win32' ? [] : ['/tmp', '/private/tmp']),
    ];
    const roots = [];
    for (const candidate of candidates) {
        if (typeof candidate !== 'string' || candidate.trim().length === 0)
            continue;
        const trimmed = candidate.trim();
        if (!roots.includes(trimmed))
            roots.push(trimmed);
        const canonical = canonicalizeExistingDir(trimmed);
        if (canonical !== undefined && !roots.includes(canonical))
            roots.push(canonical);
    }
    return roots;
}
function messageIds(messages) {
    return messages.map(m => m.id ?? '');
}
function isMirroredToolResult(messages, toolCallId) {
    for (const m of messages) {
        if (m.role !== 'assistant')
            continue;
        for (const block of m.content) {
            if (block.type === 'tool-call' && block.id === toolCallId && block.name === NATIVE_MIRROR_TOOL_NAME) {
                return true;
            }
        }
    }
    return false;
}
function steerContentFingerprint(message) {
    const blocks = Array.isArray(message.content)
        ? message.content.map((block) => {
            switch (block.type) {
                case 'text':
                    return { type: 'text', text: block.text };
                case 'image':
                    return { type: 'image', attachmentId: block.attachment.attachmentId, offloaded: block.offloaded === true };
                case 'file':
                    return { type: 'file', attachmentId: block.attachment.attachmentId };
                case 'tool-addition':
                    return { type: 'tool-addition', toolName: block.toolName };
                case 'tool-removal':
                    return { type: 'tool-removal', toolName: block.toolName };
                default:
                    return block;
            }
        })
        : [];
    return `fp:${digest(JSON.stringify({ role: message.role, blocks }))}`;
}
function steerMessageFingerprint(message) {
    if (typeof message.id === 'string' && message.id.length > 0)
        return `id:${message.id}`;
    return steerContentFingerprint(message);
}
/** Whether a `session/prompt` error indicates ACP cancellation (`-32800` or cancelled text). */
function isAcpCancelError(error) {
    if (error instanceof JsonRpcRemoteError && error.rpc.code === -32800)
        return true;
    const message = error instanceof Error ? error.message : String(error ?? '');
    return /\bcancel(?:led|ed)\b|-32800/i.test(message);
}
/**
 * Whether a concurrent `session/prompt` rejection is a concurrency/busy refusal
 * (safe to fall back to tool-boundary `session/cancel`) rather than a real quota,
 * auth, verification, network, or upstream server error.
 */
function isConcurrentPromptRejection(error) {
    if (error instanceof JsonRpcClosedError)
        return false;
    if (isVerificationFailure(error))
        return false;
    if (isAcpCancelError(error))
        return false;
    const mapped = mapError(error);
    const code = failureCode(mapped);
    if (code === 'AUTH'
        || code === 'QUOTA'
        || code === 'RATE_LIMIT'
        || code === 'CONTEXT_WINDOW_EXCEEDED'
        || code === 'TIMEOUT'
        || code === 'TRANSPORT') {
        return false;
    }
    const message = error instanceof Error ? error.message : String(error ?? '');
    return /busy|concurrent|already\s+(?:in\s+progress|running|active|prompt)|in\s+progress|active\s+(?:turn|prompt)|not\s+idle|invalid\s+state/i.test(message);
}
function turnSettled(turn, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    return (async () => {
        while ((turn.events.size > 0 || (!turn.finished && !turn.promptEnded)) && Date.now() < deadline) {
            const head = turn.events.peek();
            if (head?.kind === 'done' || head?.kind === 'error')
                return;
            await delay(100);
        }
    })();
}
/**
 * Whether a failure is Google's account-verification demand (403 VALIDATION_REQUIRED).
 * @param error - the failure.
 * @returns true when the account owner must verify the account in a browser.
 */
function isVerificationFailure(error) {
    if (error?.code === 'VALIDATION_REQUIRED')
        return true;
    const message = error instanceof Error ? error.message : String(error ?? '');
    return /VALIDATION_REQUIRED|verify your account/i.test(message);
}
/**
 * Record or clear one account's pending verification from a quota snapshot.
 * @param slot - account slot.
 * @param snapshot - quota snapshot just read for it.
 */
function noteVerification(slot, snapshot) {
    if (snapshot.verificationRequired === true) {
        slot.verification = {
            message: snapshot.error ?? 'Verify your account to continue.',
            url: snapshot.verificationUrl ?? slot.verification?.url,
            at: Date.now(),
        };
    }
    else if (snapshot.status === 'ok') {
        slot.verification = undefined;
    }
}
/**
 * Map transport and agent failures onto stable DSH failure codes.
 * @param error - the failure.
 * @returns an LlmError.
 */
export function mapError(error) {
    if (error instanceof LlmError)
        return error;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof JsonRpcClosedError)
        return new LlmError(labeled('TRANSPORT', `Antigravity ACP link closed: ${message}`), 'TRANSPORT', { cause: error });
    if (/\bINVALID_ARGUMENT\b|\bInvalidArgument,\s*HTTP 400\b/i.test(message)) {
        return new LlmError(labeled('INVALID_REQUEST', message), 'INVALID_REQUEST', { cause: error });
    }
    if (/the response was blocked by content safety filters/i.test(message)) {
        return new LlmError(labeled('CONTENT_REFUSED', message), 'CONTENT_REFUSED', { cause: error });
    }
    if (/VALIDATION_REQUIRED|verify your account/i.test(message)) {
        return new LlmError(`${message} Open Settings → Antigravity and use "Verify" on the account card to finish Google account verification.`, 'AUTH', { cause: error });
    }
    if (/authentication required|not (?:signed|logged) in|unauthenticated|sign in|\binvalid_grant\b|\bSUBSCRIPTION_REQUIRED\b|\bunauthorized_client\b|\binvalid_client\b|\bGOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT\b|\bUNSUPPORTED_CLIENT\b|you do not have a valid license of this product/i.test(message)) {
        return new LlmError(labeled('AUTH', message), 'AUTH', { cause: error });
    }
    if (isModelCapacityFailure(message) || /quota|resource.?exhausted|limit reached|exceeded your/i.test(message))
        return new LlmError(labeled('QUOTA', message), 'QUOTA', { cause: error });
    if (/rate.?limit|429|too many requests|overloaded|capacity/i.test(message))
        return new LlmError(labeled('RATE_LIMIT', message), 'RATE_LIMIT', { cause: error });
    if (/context|too long|token limit|maximum.*tokens/i.test(message))
        return new LlmError(labeled('CONTEXT_WINDOW_EXCEEDED', message), 'CONTEXT_WINDOW_EXCEEDED', { cause: error });
    if (/timeout|timed out|deadline/i.test(message))
        return new LlmError(labeled('TIMEOUT', message), 'TIMEOUT', { cause: error });
    if (error instanceof JsonRpcRemoteError)
        return new LlmError(labeled('SERVER', `Antigravity: ${message}`), 'SERVER', { cause: error });
    return new LlmError(labeled('TRANSPORT', message), 'TRANSPORT', { cause: error });
}
function summarizeStepBatchUsage(batch) {
    const decodeMs = Math.round(batch.steps.reduce((sum, step) => sum + (step.streamSeconds ?? 0), 0) * 1_000);
    const lastStep = batch.steps[batch.steps.length - 1];
    if (batch.steps.length > 1 && lastStep !== undefined) {
        const sumOut = batch.usage.outputTokens ?? 0;
        const sumThought = batch.usage.thoughtTokens ?? 0;
        const latestUsage = {
            inputTokens: lastStep.inputTokens,
            outputTokens: sumOut,
            cachedReadTokens: lastStep.cachedReadTokens,
            cachedWriteTokens: lastStep.cachedWriteTokens,
            thoughtTokens: sumThought,
            totalTokens: lastStep.inputTokens + lastStep.cachedReadTokens + lastStep.cachedWriteTokens + sumOut,
        };
        return { usage: latestUsage, calls: 1, ...decodeMs > 0 ? { decodeMs } : {} };
    }
    return { usage: batch.usage, calls: batch.calls, ...decodeMs > 0 ? { decodeMs } : {} };
}
