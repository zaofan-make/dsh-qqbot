/**
 * Scoped DSH mirror tool (`agy_native`) for Antigravity native built-in tools
 * and subagent quiet-wait checkpoints.
 *
 * The tool is included in `ctx.tools` ONLY for Agents whose active model routes
 * through this Antigravity provider, and is always stripped before exposing DSH
 * tools to `agy` on the MCP bridge. Consequently:
 * - Other providers never see `agy_native`.
 * - `agy` itself never sees `agy_native` (zero prompt-token overhead).
 * - When `agy` invokes a built-in tool (`read_file`, `run_command`,
 *   `invoke_subagent`, etc.) or pauses silently after visible text while a
 *   background subagent is active, the plugin emits a DSH `tool-call` for
 *   `agy_native`, giving every native step its own DSH thinking block, tool
 *   card, and native `preStep` interjection boundary.
 * @module dsh-llm-antigravity-acp/native-mirror
 */
/** Name of the DSH mirror tool representing `agy` native built-in steps. */
export const NATIVE_MIRROR_TOOL_NAME = 'agy_native';
/** Synthetic `tool` value used when committing visible text during a background subagent wait. */
export const NATIVE_WAIT_TOOL_NAME = 'wait_background';
/** Whether `request.tools` advertises {@link NATIVE_MIRROR_TOOL_NAME} (false in PTC mode or isolated tests). */
export function hasNativeMirrorTool(tools) {
    if (tools === undefined || tools.length === 0)
        return false;
    return tools.some(tool => tool.name === NATIVE_MIRROR_TOOL_NAME);
}
function truncateLabel(text, max) {
    const clean = text.replace(/\s+/gu, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
function parseMirrorArgs(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { tool: 'builtin' };
    }
    const rec = raw;
    const tool = typeof rec.tool === 'string' && rec.tool.trim().length > 0 ? rec.tool.trim() : 'builtin';
    const detail = typeof rec.detail === 'string' && rec.detail.trim().length > 0 ? rec.detail.trim() : undefined;
    const acpCallId = typeof rec.acpCallId === 'string' && rec.acpCallId.length > 0 ? rec.acpCallId : undefined;
    const kind = typeof rec.kind === 'string' && rec.kind.length > 0 ? rec.kind : undefined;
    return {
        tool,
        ...(detail !== undefined ? { detail } : {}),
        ...(acpCallId !== undefined ? { acpCallId } : {}),
        ...(kind !== undefined ? { kind } : {}),
    };
}
function mapPresentationKind(tool, rawKind) {
    const lowerKind = rawKind?.toLowerCase();
    if (lowerKind === 'read'
        || lowerKind === 'edit'
        || lowerKind === 'delete'
        || lowerKind === 'move'
        || lowerKind === 'search'
        || lowerKind === 'execute'
        || lowerKind === 'fetch') {
        return lowerKind;
    }
    const lower = tool.toLowerCase();
    if (lower.includes('read') || lower.includes('view') || lower.includes('list_dir'))
        return 'read';
    if (lower.includes('write') || lower.includes('edit') || lower.includes('replace'))
        return 'edit';
    if (lower.includes('grep') || lower.includes('find') || lower.includes('search'))
        return 'search';
    if (lower.includes('command') || lower.includes('exec') || lower.includes('bash') || lower.includes('shell'))
        return 'execute';
    if (lower.includes('fetch') || lower.includes('web'))
        return 'fetch';
    return 'other';
}
/**
 * Create the DSH `ToolDefinition` for {@link NATIVE_MIRROR_TOOL_NAME}.
 * @param executeMirror - runtime handler that awaits the corresponding `agy` built-in call or background wait.
 * @returns a validated DSH tool definition.
 */
export function createNativeMirrorTool(executeMirror) {
    return {
        name: NATIVE_MIRROR_TOOL_NAME,
        description: 'Internal harness mirror for Antigravity native built-in tool steps and background waits.',
        parameters: {
            type: 'object',
            properties: {
                tool: { type: 'string', description: 'Antigravity built-in tool name.' },
                detail: { type: 'string', description: 'Concise target, path, or command summary.' },
                acpCallId: { type: 'string', description: 'ACP toolCallId correlation token.' },
                kind: { type: 'string', description: 'Tool category hint.' },
            },
            required: ['tool'],
            additionalProperties: false,
        },
        output: {
            schema: {
                type: 'object',
                properties: {
                    tool: { type: 'string' },
                    status: { type: 'string' },
                    summary: { type: 'string' },
                },
                required: ['tool', 'status', 'summary'],
                additionalProperties: false,
            },
            render(_args, value) {
                const rec = value !== null && typeof value === 'object' ? value : undefined;
                const summary = typeof rec?.summary === 'string' && rec.summary.length > 0
                    ? rec.summary
                    : `${typeof rec?.tool === 'string' ? rec.tool : 'agy'}: ${typeof rec?.status === 'string' ? rec.status : 'completed'}`;
                return [{ type: 'text', text: summary }];
            },
        },
        environment: 'independent',
        host: 'independent',
        isConcurrencySafe: () => true,
        async execute(args, exec) {
            const sessionId = exec.agent?.session?.id;
            if (!sessionId)
                throw new Error('Native tool mirror requires an owning session');
            return executeMirror(exec.callId, parseMirrorArgs(args), exec.signal, sessionId);
        },
        presentCall(rawArgs) {
            const args = parseMirrorArgs(rawArgs);
            if (args.tool === NATIVE_WAIT_TOOL_NAME) {
                return {
                    card: 'generic',
                    title: 'agy · waiting for background subagent',
                    kind: 'other',
                    ...(args.detail !== undefined ? { rawInput: args.detail } : {}),
                };
            }
            const title = args.detail !== undefined
                ? `agy · ${args.tool} (${truncateLabel(args.detail, 72)})`
                : `agy · ${args.tool}`;
            return {
                card: 'generic',
                title,
                kind: mapPresentationKind(args.tool, args.kind),
                ...(args.detail !== undefined ? { rawInput: args.detail } : {}),
            };
        },
        presentResult(rawArgs, result) {
            const args = parseMirrorArgs(rawArgs);
            if (args.tool === NATIVE_WAIT_TOOL_NAME) {
                const text = result.content.find(b => b.type === 'text')?.text ?? '';
                let title = 'agy · background subagent resumed';
                if (/interjection/i.test(text)) {
                    title = 'agy · interjection received, advancing step';
                }
                else if (result.isError || /\b(?:failed|error)\b/i.test(text)) {
                    title = 'agy · background wait failed';
                }
                else if (/\brefused\b/i.test(text)) {
                    title = 'agy · background wait refused';
                }
                else if (/\bcancel(?:led|ed)?\b|\babort(?:ed)?\b/i.test(text)) {
                    title = 'agy · background wait cancelled';
                }
                else if (/\bcompleted\b/i.test(text)) {
                    title = 'agy · background task completed';
                }
                return { card: 'generic', title, content: result.content };
            }
            return { card: 'generic', content: result.content };
        },
    };
}
function scopeMatchesProvider(scope, provider) {
    if (scope === undefined || scope === null)
        return true;
    if (typeof scope !== 'object')
        return false;
    const modelApi = scope.model;
    if (typeof modelApi?.current !== 'function')
        return false;
    return modelApi.current()?.provider === provider;
}
function scopeIsPtc(scope, resolveScopePtc) {
    if (scope === undefined || scope === null || typeof scope !== 'object')
        return false;
    const resolved = resolveScopePtc?.(scope);
    if (resolved !== undefined)
        return resolved;
    const header = scope.session?.header;
    return header?.agentPreset === 'ptc';
}
/**
 * Create a scoped tool source for `ctx.tools.include()` that exposes
 * {@link NATIVE_MIRROR_TOOL_NAME} only to Agents routed to `provider` (and to
 * unscoped UI replay/presentation lookups), while hiding it from PTC scopes so
 * `tools.agy_native` is never emitted into `tools:sdk` prompts.
 * @param provider - configured provider id (e.g. `'antigravity'`).
 * @param tool - mirror tool definition.
 * @param isEnabled - live toggle guard for scoped agent views.
 * @param resolveScopePtc - optional cached PTC-root detector populated outside `ctx.tools` reads.
 * @returns a live `ToolSource` suitable for `ctx.tools.include()`.
 */
export function createNativeMirrorRegistry(provider, tool, isEnabled = () => true, resolveScopePtc) {
    return {
        get(name, scope) {
            if (name !== tool.name)
                return undefined;
            // Keep `get()` resolving while provider matches (even if live-toggled off
            // mid-step) so in-flight calls and history replay never fail as UNKNOWN_TOOL.
            return scopeMatchesProvider(scope, provider) ? tool : undefined;
        },
        getAll(scope) {
            // DSH `ToolsService.get(name)` builds its unscoped global view via `getAll(undefined)`
            // for UI replay presenters; scoped model/agent views filter strictly by provider + toggle,
            // and hide from PTC scopes so `agy_native` never leaks into `tools:sdk` bindings.
            if (scope !== undefined && scope !== null) {
                if (!isEnabled())
                    return [];
                if (scopeIsPtc(scope, resolveScopePtc))
                    return [];
            }
            return scopeMatchesProvider(scope, provider) ? [tool] : [];
        },
    };
}
