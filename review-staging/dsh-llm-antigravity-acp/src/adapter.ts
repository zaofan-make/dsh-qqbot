/**
 * The DSH `LlmAdapter` for the Antigravity route: catalog, exact-model
 * metadata (context window and the three efforts), and streaming through the
 * ACP runtime.
 * @module dsh-llm-antigravity-acp/adapter
 */

import { LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, ReasoningEffortId, ResolvedRetryPolicy, StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { EFFORT_NAMES, nearestEffort } from './catalog.ts'
import type { AntigravityRuntime } from './runtime.ts'

/** Only a guarded session rebuild is retryable; an ordinary INVALID_REQUEST is not. */
const RETRYABLE_CODES = ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'DEGRADED_ROUTE', 'ACP_SESSION_REBUILD']

const ANTIGRAVITY_RETRY_POLICY: ResolvedRetryPolicy = resolveRetryPolicy({
  mode: 'normal',
  maxRetries: 4,
  retryableCodes: [...RETRYABLE_CODES],
  backoff: {
    initialDelayMs: 2_000,
    maxDelayMs: 15_000,
    jitterRatio: 0.15,
  },
}, 'llm-antigravity-acp.retryPolicy')

/** Antigravity primary-model adapter. */
export class AntigravityAdapter extends LlmAdapter {
  /**
   * @param runtime - process and session owner.
   * @param displayName - provider group name.
   * @param imageInput - whether request images can be read.
   */
  constructor(
    private readonly runtime: AntigravityRuntime,
    private readonly displayName: string,
    private readonly imageInput: () => boolean,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.runtime.displayName?.() ?? this.displayName }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return ANTIGRAVITY_RETRY_POLICY
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.runtime.catalog.list().map(model => ({
      provider,
      id: model.id,
      name: this.runtime.modelDisplayName?.(model.id, model.name) ?? model.name,
      description: 'Antigravity via the official ACP server',
      inputModalities: this.imageInput() ? ['text', 'image'] as const : ['text'] as const,
    })))
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    // The host snapshots the capacity before stream() starts, including on a cold boot.
    await this.runtime.prepareContext()
    const entry = this.runtime.catalog.find(model)
    const efforts = this.runtime.catalog.effortsFor(model)
    const defaultEffort = efforts.length > 0 ? nearestEffort(this.runtime.defaultEffort(), efforts) : undefined
    return {
      provider,
      id: model,
      name: this.runtime.modelDisplayName?.(model, entry?.name ?? model) ?? entry?.name ?? model,
      inputModalities: this.imageInput() ? ['text', 'image'] as const : ['text'] as const,
      context: { contextWindow: this.runtime.contextWindowFor(model) },
      // A fixed-effort family (gpt-oss-120b-medium) has no selector; its
      // effort already lives in the model id.
      ...efforts.length > 0 ? {
        reasoning: {
          efforts: efforts.map(id => ({ id: id as ReasoningEffortId, name: EFFORT_NAMES[id] })),
          ...defaultEffort !== undefined ? { defaultEffort: defaultEffort as ReasoningEffortId } : {},
        },
      } : {},
      systemPromptUpdate: 'in-history',
      toolUpdate: 'in-history',
    }
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.runtime.stream(options)
  }
}
