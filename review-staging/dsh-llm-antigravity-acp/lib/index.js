/**
 * DeepSeek Harness primary-model provider for Google Antigravity.
 *
 * The plugin drives the locally installed, signed-in official CLI through its
 * Agent Client Protocol server (`agy acp`), exposes DSH tools to the agent
 * through a loopback MCP bridge, and registers the `antigravity` route with
 * the LLM service so Gemini and Claude models appear in the model picker
 * beside every other provider.
 * @module dsh-llm-antigravity-acp
 */
import { homedir } from 'node:os';
import { accountVisibleModels, cliEnv, pluginHome } from "./accounts.js";
import { AntigravityAdapter } from "./adapter.js";
import { FALLBACK_MODELS } from "./catalog.js";
import { current } from "./config.js";
import { CONFIG_VERSION, migrateConfig, normalizeAccounts, storedEqual } from "./migrate.js";
import { createNativeMirrorRegistry, createNativeMirrorTool } from "./native-mirror.js";
import { legacyDefaultHome, migrateLegacyHome, reapOrphanAntigravityProcesses } from "./preflight.js";
import { AntigravityRemote, registerRemote } from "./remote.js";
import { AntigravityRuntime } from "./runtime.js";
export { Config } from "./config.js";
export const name = 'llm-antigravity-acp';
export const inject = ['llm', 'subprocess'];
/**
 * Read a configuration object as plain data, with every volatile field taken at
 * its current value, so the migration sees arrays and numbers instead of live
 * settings references.
 * @param config - validated configuration.
 * @returns a plain snapshot.
 */
function storedConfig(config) {
    const out = {};
    for (const [key, value] of Object.entries(config))
        out[key] = current(value);
    return out;
}
const REQUEST_IMAGE_MAX_BYTES = 7 * 1024 * 1024;
/** @param version - stored `configVersion`. @returns whether the file already declares the merged shape. */
function isCurrentShape(version) {
    return typeof version === 'number' && Number.isFinite(version) && version >= CONFIG_VERSION;
}
/**
 * Store the migrated configuration in the plugin's settings profile.
 *
 * Only the two volatile fields the migration touches are written, and only
 * when they still differ from what the profile holds, so a second start writes
 * nothing. A write that the host refuses stays in memory for this run: the
 * provider keeps working and the next start simply migrates again.
 * @param input.settings - settings service, when the host offers one.
 * @param input.namespace - plugin settings namespace, the one the card uses.
 * @param input.migrated - result of the boot migration.
 * @param input.accounts - account list the profile holds right now.
 * @param input.configVersion - `configVersion` the profile holds right now.
 * @param input.warn - logger for a write that could not be stored.
 * @returns whether the profile was written, skipped, or refused.
 */
export async function writeMigrationBack(input) {
    const { settings, migrated } = input;
    if (!migrated.changed)
        return 'skipped';
    if (settings?.writable !== true || typeof settings.update !== 'function')
        return 'skipped';
    const values = {};
    if (Object.hasOwn(migrated.config, 'accounts') && !storedEqual(migrated.config.accounts, input.accounts)) {
        values.accounts = migrated.config.accounts;
    }
    if (!storedEqual(migrated.config.configVersion, input.configVersion)) {
        values.configVersion = migrated.config.configVersion;
    }
    if (Object.keys(values).length === 0)
        return 'skipped';
    try {
        await settings.update(input.namespace, values);
        return 'written';
    }
    catch (error) {
        input.warn(`antigravity-acp: could not store the migrated configuration: ${error instanceof Error ? error.message : String(error)}`);
        return 'failed';
    }
}
/**
 * The account list as the runtime reads it.
 *
 * The stored setting stays a live reference, and this view normalizes it on
 * every read: a list edited in the settings page carries the merged shape at
 * once, and a file that already declares `configVersion` 2 never gets the
 * machine account it no longer lists.
 * @param config - validated configuration.
 * @param catalogIds - model ids the current catalog advertises.
 * @returns a view whose `get()` yields the normalized accounts.
 */
export function liveAccounts(config, catalogIds) {
    return {
        get: () => normalizeAccounts(current(config.accounts), {
            modern: isCurrentShape(current(config.configVersion)),
            providerVisible: accountVisibleModels(current(config.visibleModels)),
            catalogIds,
        }),
    };
}
/**
 * Plugin entry.
 * @param ctx - plugin context.
 * @param config - validated configuration.
 */
export function apply(ctx, config) {
    const subprocess = ctx.get('subprocess');
    const attachments = () => ctx.get('attachments');
    // Normalize the stored shape before anything reads it: the account list is
    // the only truth for the machine account, and an older file still carries the
    // retired `useSystemAccount` / `systemProfile` pair and per-account families.
    const catalogIds = FALLBACK_MODELS.map(model => model.id);
    const migrated = migrateConfig(storedConfig(config), catalogIds);
    for (const warning of migrated.warnings)
        ctx.logger.warn(warning);
    const runtimeConfig = {
        ...migrated.config,
        // The account list travels as a live view, so the settings surface keeps
        // editing the same value the scheduler reads.
        accounts: liveAccounts(config, catalogIds),
        // Live settings references must survive the migration: the settings card
        // writes them through the profile patch and the next read sees the change.
        contextWindow: config.contextWindow,
        defaultEffort: config.defaultEffort,
        longDecodeContinuations: config.longDecodeContinuations,
        visibleModels: config.visibleModels,
        degradeAction: config.degradeAction,
        fastDecodeWallTps: config.fastDecodeWallTps,
        engineMode: config.engineMode,
        promptCloak: config.promptCloak,
        quotaSource: config.quotaSource,
        quotaSwitchThreshold: config.quotaSwitchThreshold,
        weeklyWarmup: config.weeklyWarmup,
        weeklyWarmupGroups: config.weeklyWarmupGroups,
        displayName: config.displayName,
        modelDisplayNames: config.modelDisplayNames,
        mirrorNativeSteps: config.mirrorNativeSteps,
    };
    // Every account runs the CLI under its own `$HOME`, which is what keeps its
    // credential store separate; callers pass that overlay, and an omitted
    // overlay keeps the legacy behaviour of running under the real home.
    const spawnAcp = (argv, cwd, env) => {
        const handle = subprocess.spawn({
            argv,
            cwd,
            stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
            graceMs: 5_000,
            env: cliEnv(env),
        });
        if (handle.stdin === undefined || handle.stdout === undefined)
            throw new Error('antigravity-acp: ACP process has no stdio pipes');
        return {
            stdin: handle.stdin,
            stdout: handle.stdout,
            exited: handle.done.then(outcome => ({ code: outcome.exitCode, signal: outcome.signal }), (error) => ({ code: null, signal: error instanceof Error ? error.message : String(error) })),
            terminate: () => handle.terminate(),
            stderrTail: () => handle.collected.stderr?.readFrom(0).text ?? '',
        };
    };
    const runCommand = async (argv, timeoutMs, env) => {
        const handle = subprocess.spawn({
            argv,
            cwd: homedir(),
            stdio: { stdin: 'ignore', stdout: { maxBytes: 8 * 1024 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
            graceMs: 3_000,
            signal: AbortSignal.timeout(timeoutMs),
            env: { ...cliEnv(env), PYTHONUTF8: '1' },
        });
        const outcome = await handle.done;
        return {
            code: outcome.exitCode,
            stdout: handle.collected.stdout?.readFrom(0).text ?? '',
            stderr: handle.collected.stderr?.readFrom(0).text ?? '',
        };
    };
    const readImage = async (block) => {
        const store = attachments();
        if (store === undefined)
            return undefined;
        const ref = block.attachment;
        const image = await store.readImageRequest(ref, {
            width: ref.width,
            height: ref.height,
            maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
            imageTargetBytes: REQUEST_IMAGE_MAX_BYTES,
            maxBytes: REQUEST_IMAGE_MAX_BYTES,
        });
        return { data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType };
    };
    const reapRoots = [
        pluginHome(runtimeConfig.home),
        ...(runtimeConfig.home.length === 0 ? [legacyDefaultHome()] : []),
        ...current(config.accounts).map(account => account.home).filter(h => h.length > 0),
    ];
    const reaped = reapOrphanAntigravityProcesses(reapRoots);
    if (reaped > 0)
        ctx.logger.info(`antigravity-acp: reaped ${reaped} orphan Antigravity ACP process(es)`);
    if (runtimeConfig.home.length === 0) {
        try {
            const migration = migrateLegacyHome();
            if (migration.moved) {
                const suffix = migration.accountsMoved.length > 0 ? ` (accounts: ${migration.accountsMoved.join(', ')})` : '';
                ctx.logger.info(`antigravity-acp: migrated persistent home from cache to storages${suffix}`);
            }
        }
        catch (error) {
            ctx.logger.warn(`antigravity-acp: legacy home migration failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    const runtime = new AntigravityRuntime({
        config: runtimeConfig,
        spawnAcp,
        runCommand,
        readImage,
        canReadImages: () => attachments() !== undefined,
        log: {
            info: message => ctx.logger.info(message),
            warn: message => ctx.logger.warn(message),
        },
        onModelsChanged: () => ctx.emit('llm/models-updated', config.provider),
        isSubagentSession: (sessionId) => {
            const sessions = ctx.get('sessions');
            const header = sessions?.get?.(sessionId)?.header;
            return header?.origin === 'subagent' || header?.parentSession !== undefined;
        },
    });
    const fiberEntry = ctx.fiber.entry;
    const settingsNs = fiberEntry?.options?.id ?? name;
    const adapter = new AntigravityAdapter(runtime, runtime.displayName(), () => attachments() !== undefined);
    let disposed = false;
    let warmupTask;
    registerRemote(ctx);
    ctx.effect(function* () {
        yield async () => {
            disposed = true;
            await runtime.dispose();
            if (warmupTask !== undefined)
                await warmupTask;
        };
        const remoteFiber = ctx.plugin(AntigravityRemote, { runtime, settingsNs });
        if (typeof remoteFiber?.dispose === 'function')
            yield remoteFiber.dispose;
        const offConfigurable = ctx.llm.registerConfigurableProviders([
            {
                provider: config.provider,
                displayName: runtime.displayName(),
                settingsNs,
                settingsPath: [],
                nativeAuth: { env: [], oauth: true },
            },
        ]);
        if (typeof offConfigurable === 'function')
            yield offConfigurable;
        const offAdapter = ctx.llm.registerAdapter([config.provider], adapter);
        if (typeof offAdapter === 'function')
            yield offAdapter;
        const eventsCtx = ctx;
        const offSessionEvent = eventsCtx.on?.('session/event', (sessionArg, eventArg) => {
            const session = sessionArg;
            const event = eventArg;
            const sessionId = (typeof session?.header?.id === 'string' && session.header.id.length > 0)
                ? session.header.id
                : (typeof session?.id === 'string' && session.id.length > 0 ? session.id : '');
            if (sessionId.length === 0)
                return;
            if (event?.type === 'agent/inbox/spliced') {
                const data = event.data;
                if (data?.target === 'next-step') {
                    if (data.outcome === 'canceled' && typeof data.removedCount === 'number' && data.removedCount > 0) {
                        runtime.notifyNextStepCanceled(sessionId);
                    }
                    if (Array.isArray(data.inserted) && data.inserted.length > 0) {
                        runtime.notifyNextStepInput(sessionId, data.inserted);
                    }
                }
            }
            else if (event?.type === 'turn/end') {
                runtime.notifyTurnEnded(sessionId);
            }
        });
        if (typeof offSessionEvent === 'function')
            yield offSessionEvent;
        const extractSessionIds = (payload) => {
            if (payload === null || typeof payload !== 'object')
                return [];
            const record = payload;
            if (Array.isArray(record.sessionIds)) {
                return record.sessionIds.filter((id) => typeof id === 'string' && id.length > 0);
            }
            if (typeof record.sessionId === 'string' && record.sessionId.length > 0)
                return [record.sessionId];
            return [];
        };
        const offSessionStop = eventsCtx.on?.('workspace/session-stop', (payload) => {
            const ids = extractSessionIds(payload);
            if (ids.length > 0)
                return runtime.stopSessions(ids, true);
        });
        if (typeof offSessionStop === 'function')
            yield offSessionStop;
        const offSessionDeleted = eventsCtx.on?.('workspace/session-deleted', (payload) => {
            const ids = extractSessionIds(payload);
            if (ids.length > 0)
                return runtime.stopSessions(ids, false);
        });
        if (typeof offSessionDeleted === 'function')
            yield offSessionDeleted;
    }, 'antigravity-acp: runtime');
    ctx.inject(['tools'], (toolsCtx) => {
        const tools = toolsCtx.get('tools');
        if (typeof tools?.include !== 'function')
            return;
        let ptcScopes = new WeakMap();
        const liveAgents = new Set();
        const probeScopePtc = (scope) => {
            if (typeof tools.get !== 'function')
                return;
            try {
                ptcScopes.set(scope, tools.get('run_code', scope) !== undefined);
            }
            catch {
                // Root registry may not be mounted yet or currently evaluating; keep fallback.
            }
        };
        const unwrapAgent = (payload) => {
            if (payload === null || typeof payload !== 'object')
                return undefined;
            const wrapped = payload.agent;
            if (wrapped !== null && typeof wrapped === 'object')
                return wrapped;
            if ('session' in payload || 'model' in payload)
                return payload;
            return undefined;
        };
        const mirrorTool = createNativeMirrorTool((callId, args, signal, sessionId) => runtime.executeNativeMirrorTool(callId, args, signal, sessionId));
        const mirrorRegistry = createNativeMirrorRegistry(config.provider, mirrorTool, () => runtime.engineMode() === 'native' && runtime.mirrorNativeSteps(), scope => ptcScopes.get(scope));
        toolsCtx.effect(function* () {
            const offInclude = tools.include(mirrorRegistry);
            if (typeof offInclude === 'function')
                yield offInclude;
            const agents = toolsCtx.get('agents');
            if (typeof agents?.list === 'function') {
                for (const agent of agents.list()) {
                    if (agent !== null && typeof agent === 'object') {
                        liveAgents.add(agent);
                        probeScopePtc(agent);
                    }
                }
            }
            const toolsEvents = toolsCtx;
            const offCreated = toolsEvents.on?.('agent/created', (payload) => {
                const agent = unwrapAgent(payload);
                if (agent !== undefined) {
                    liveAgents.add(agent);
                    probeScopePtc(agent);
                }
            });
            if (typeof offCreated === 'function')
                yield offCreated;
            const offDisposed = toolsEvents.on?.('agent/disposed', (payload) => {
                const agent = unwrapAgent(payload);
                if (agent !== undefined) {
                    liveAgents.delete(agent);
                    ptcScopes.delete(agent);
                }
            });
            if (typeof offDisposed === 'function')
                yield offDisposed;
            const offToolsChange = toolsEvents.on?.('tools/change', () => {
                for (const agent of liveAgents)
                    probeScopePtc(agent);
            });
            if (typeof offToolsChange === 'function')
                yield offToolsChange;
            yield () => {
                liveAgents.clear();
                ptcScopes = new WeakMap();
            };
        }, 'antigravity-acp: native mirror tool');
    });
    ctx.inject(['settings'], (settingsCtx) => {
        const settings = settingsCtx.get('settings');
        if (typeof settings?.configure === 'function') {
            settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'antigravity-acp: custom settings card');
        }
        // An older file keeps working from this start onwards either way; writing
        // the merged list back means the next start reads the new shape directly.
        void writeMigrationBack({
            settings,
            namespace: settingsNs,
            migrated,
            accounts: current(config.accounts),
            configVersion: current(config.configVersion),
            warn: message => ctx.logger.warn(message),
        });
    });
    if (config.warmup) {
        warmupTask = runtime.warmup().catch((error) => {
            if (!disposed) {
                ctx.logger.warn(`antigravity-acp: warmup failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        });
    }
}
