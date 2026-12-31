/**
 * The DSH `LlmAdapter` for the Antigravity route: catalog, exact-model
 * metadata (context window and the three efforts), and streaming through the
 * ACP runtime.
 * @module dsh-llm-antigravity-acp/adapter
 */
import { LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { EFFORT_NAMES, nearestEffort } from "./catalog.js";
import { formatImagePlaceholder, formatUnavailableImagePlaceholder } from "./history.js";
const CLAUDE_IMAGE_MAX_EDGE = 1_568;
const CLAUDE_IMAGE_TOKENS_PER_PIXEL_DIVISOR = 750;
const CLAUDE_IMAGE_MAX_TOKENS = 1_600;
const GEMINI_SMALL_IMAGE_MAX_EDGE = 384;
const GEMINI_TILE_EDGE = 768;
const GEMINI_TOKENS_PER_TILE = 258;
const GEMINI_FALLBACK_IMAGE_TOKENS = 4 * GEMINI_TOKENS_PER_TILE;
function estimateVisualTokens(model, width, height) {
    const validDims = typeof width === 'number' && typeof height === 'number'
        && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
    if (/claude/i.test(model)) {
        if (!validDims)
            return CLAUDE_IMAGE_MAX_TOKENS;
        const longEdge = Math.max(width, height);
        const scale = longEdge > CLAUDE_IMAGE_MAX_EDGE ? CLAUDE_IMAGE_MAX_EDGE / longEdge : 1;
        const scaledW = width * scale;
        const scaledH = height * scale;
        return Math.min(CLAUDE_IMAGE_MAX_TOKENS, Math.max(1, Math.ceil((scaledW * scaledH) / CLAUDE_IMAGE_TOKENS_PER_PIXEL_DIVISOR)));
    }
    if (!validDims)
        return GEMINI_FALLBACK_IMAGE_TOKENS;
    if (width <= GEMINI_SMALL_IMAGE_MAX_EDGE && height <= GEMINI_SMALL_IMAGE_MAX_EDGE) {
        return GEMINI_TOKENS_PER_TILE;
    }
    return Math.ceil(width / GEMINI_TILE_EDGE) * Math.ceil(height / GEMINI_TILE_EDGE) * GEMINI_TOKENS_PER_TILE;
}
/** Only a guarded session rebuild is retryable; an ordinary INVALID_REQUEST is not. */
const RETRYABLE_CODES = ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'DEGRADED_ROUTE', 'ACP_SESSION_REBUILD'];
const ANTIGRAVITY_RETRY_POLICY = resolveRetryPolicy({
    mode: 'normal',
    maxRetries: 4,
    retryableCodes: [...RETRYABLE_CODES],
    backoff: {
        initialDelayMs: 2_000,
        maxDelayMs: 15_000,
        jitterRatio: 0.15,
    },
}, 'llm-antigravity-acp.retryPolicy');
/** Antigravity primary-model adapter. */
export class AntigravityAdapter extends LlmAdapter {
    runtime;
    displayName;
    imageInput;
    /**
     * @param runtime - process and session owner.
     * @param displayName - provider group name.
     * @param imageInput - whether request images can be read.
     */
    constructor(runtime, displayName, imageInput) {
        super();
        this.runtime = runtime;
        this.displayName = displayName;
        this.imageInput = imageInput;
    }
    providerInfo(provider) {
        return { id: provider, name: this.runtime.displayName?.() ?? this.displayName };
    }
    providerRetryPolicy(_provider) {
        return ANTIGRAVITY_RETRY_POLICY;
    }
    listModels(provider) {
        return Promise.resolve(this.runtime.catalog.list().map(model => ({
            provider,
            id: model.id,
            name: this.runtime.modelDisplayName?.(model.id, model.name) ?? model.name,
            description: 'Antigravity via the official ACP server',
            inputModalities: this.imageInput() ? ['text', 'image'] : ['text'],
        })));
    }
    async resolveModel(provider, model) {
        // The host snapshots the capacity before stream() starts, including on a cold boot.
        await this.runtime.prepareContext();
        const entry = this.runtime.catalog.find(model);
        const efforts = this.runtime.catalog.effortsFor(model);
        const defaultEffort = efforts.length > 0 ? nearestEffort(this.runtime.defaultEffort(), efforts) : undefined;
        return {
            provider,
            id: model,
            name: this.runtime.modelDisplayName?.(model, entry?.name ?? model) ?? entry?.name ?? model,
            inputModalities: this.imageInput() ? ['text', 'image'] : ['text'],
            context: { contextWindow: this.runtime.contextWindowFor(model) },
            // A fixed-effort family (gpt-oss-120b-medium) has no selector; its
            // effort already lives in the model id.
            ...efforts.length > 0 ? {
                reasoning: {
                    efforts: efforts.map(id => ({ id: id, name: EFFORT_NAMES[id] })),
                    ...defaultEffort !== undefined ? { defaultEffort: defaultEffort } : {},
                },
            } : {},
            systemPromptUpdate: 'in-history',
            toolUpdate: 'in-history',
        };
    }
    imageRequestPricing(_provider, model) {
        return {
            priceImages: (images) => {
                const canReadImages = this.imageInput();
                return images.map((block) => {
                    const ref = block.attachment;
                    if (block.offloaded === true) {
                        return { visualTokens: 0, text: formatImagePlaceholder(ref.attachmentId, true) };
                    }
                    if (!canReadImages) {
                        return { visualTokens: 0, text: formatUnavailableImagePlaceholder(ref.attachmentId) };
                    }
                    return {
                        visualTokens: estimateVisualTokens(model, ref.width, ref.height),
                        text: '',
                    };
                });
            },
        };
    }
    stream(options) {
        return this.runtime.stream(options);
    }
}
