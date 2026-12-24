/**
 * 会话管理层
 *
 * 管理 QQ peer → dsh Agent 的映射和生命周期。
 */
export { SessionManager } from './session-manager.js';
export { IdleEvictor } from './idle-evictor.js';
export {
  DeliveryJournal,
  DEFAULT_RECOVERY_MAX_AGE_MS,
  deliveryMessageId,
  withDeterministicMessageId,
  extractJournalText,
  sanitizeReplyTarget,
  hasCordisServiceLookup,
  flushSessionDurably,
  isMessageInsertedInSessionLog,
  getDeliveryJournal,
  resetDeliveryJournalCache,
} from './delivery-journal.js';
export type {
  DeliveryMode,
  DeliveryJournalEntry,
  DeliveryJournalOptions,
  RecordIntentResult,
  FlushSessionResult,
  SessionLogCheckResult,
  RecoverySummary,
} from './delivery-journal.js';
export type {
  AgentSetup,
  SessionEventLike,
  DshAgent,
  DshAgentHandle,
  SessionsService,
  DshAgentRegistry,
  AgentPresetsLike,
  PresetComposition,
  SessionRecord,
  SessionStatus,
  TokenUsageStats,
} from './types.js';
