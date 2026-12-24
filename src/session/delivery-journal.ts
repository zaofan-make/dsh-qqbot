/**
 * 两阶段持久化投递日志（借鉴 `@deepseek-ai/dsh-im` Delivery Journal，面向 DSH 0.4.0+）
 *
 * 解决问题：
 *   入站消息在进入 `agent.followup` / `agent.inject` 前后若发生进程崩溃或宿主重启，
 *   未落盘到会话日志的消息可能无声丢失；或在重启重试时被重复注入。
 *
 * 两阶段契约：
 *   1. Phase 1（写意图）：调用 `agent.followup` / `agent.inject` 前同步追加 `intent` 到
 *      `<dataRoot>/.qqbot/delivery-journal.jsonl`，并生成确定性消息 ID：
 *      `qqbot-${sha256(sessionId|deliveryId).slice(0, 32)}`；
 *   2. Phase 2（确认落盘）：调用 `ctx.sessions.flush(agent.session)` 确认事件落盘后，
 *      追加 `delivered` 结算记录；
 *   3. 启动恢复（防诈尸硬约束）：
 *      - 仅扫描未结算且创建时间在 `DEFAULT_RECOVERY_MAX_AGE_MS`（2 分钟）以内的条目；
 *      - 超时、会话已退役（`retiredSessionIds`）或已换档（`currentSessionId !== entry.sessionId`）一律直接丢弃；
 *      - 重放前通过 `ctx.sessionPersistence.open(sessionId, 'read')` 扫描 `agent/inbox/spliced`
 *        （与 `user/message`）中是否已有同 `messageId`，若已落盘则标记 `delivered` 不重发；
 *      - 持久化读取异常时 fail-closed（绝不盲目重放造成重复回复）。
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { rootOf } from '../shared/root-ctx.js';
import { writeTextAtomic } from '../shared/debounced-json.js';
import type { ChatScope, Logger, ReplyTarget } from '../types.js';

export type DeliveryMode = 'followup' | 'inject' | 'steer';

export interface DeliveryJournalEntry {
  /** 本次投递唯一键（优先基于平台消息 ID 派生，合成消息使用 UUID） */
  deliveryId: string;
  /** 确定性宿主消息 ID：`qqbot-${sha256(sessionId|deliveryId).slice(0, 32)}` */
  messageId: string;
  /** SessionManager 会话键（如 `group:<id>` / `c2c:<id>`） */
  sessionKey: string;
  /** 目标宿主 sessionId */
  sessionId: string;
  scope: ChatScope;
  peerId: string;
  /** 发起人 ID（仅真人入站时保留；后台/合成消息留空） */
  senderId?: string;
  /** 可安全序列化的回复目标 */
  replyTarget: ReplyTarget;
  /** 原始投递方式 */
  mode: DeliveryMode;
  /** 仅含文本摘要的可重放正文（绝不落盘大体积图片 base64） */
  text: string;
  /** 消息来源标识（默认 `'user'`） */
  sourceKind?: string;
  /** 是否为真人入站触发（恢复重放时据此决定是否绑定 `turnSenderId`，绝不授予 `panelTurnAuthorized`） */
  isHumanInbound?: boolean;
  /** 意图记录时间（epoch ms，防诈尸 TTL 判定基准） */
  createdAt: number;
}

export interface DeliveryJournalOptions {
  /** JSONL 持久化路径（空串表示纯内存模式） */
  filePath?: string;
  /** 启动恢复防诈尸最大存活时间（默认 120_000ms = 2 分钟） */
  maxAgeMs?: number;
  /** 已结算记录保留时间（默认 10 分钟，供同键短窗防重后自动压实清理） */
  settledRetentionMs?: number;
  /** 内存/落盘最大保留条目数（默认 500） */
  maxEntries?: number;
  /** JSONL 行数达到阈值后触发自动原子压实（默认 200） */
  compactLineThreshold?: number;
  /** 单条持久化正文最大字符数（默认 32_768） */
  maxTextChars?: number;
  /** 可注入时钟（测试用） */
  now?: () => number;
  logger?: Logger;
}

export interface FlushSessionResult {
  ok: boolean;
  reason: 'flushed' | 'unsupported' | 'no-persistence-listener' | 'timeout' | 'error';
  error?: string;
}

export interface SessionLogCheckResult {
  status: 'inserted' | 'not-found' | 'session-not-found' | 'unsupported' | 'error';
  error?: string;
}

export interface RecoverySummary {
  scanned: number;
  replayed: number;
  deduped: number;
  expired: number;
  dropped: number;
  failed: number;
}

interface SettledRecord {
  status: 'delivered' | 'dropped';
  reason?: string;
  settledAt: number;
}

type JournalLineRecord =
  | { op: 'intent'; v: 1; entry: DeliveryJournalEntry }
  | { op: 'settle'; v: 1; deliveryId: string; status: 'delivered' | 'dropped'; reason?: string; settledAt: number };

export const DEFAULT_RECOVERY_MAX_AGE_MS = 120_000;
const DEFAULT_SETTLED_RETENTION_MS = 10 * 60_000;
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_COMPACT_LINE_THRESHOLD = 200;
const DEFAULT_MAX_TEXT_CHARS = 32_768;
const MAX_FUTURE_SKEW_MS = 60_000;
const DEFAULT_FLUSH_TIMEOUT_MS = 5_000;

/**
 * 计算确定性投递消息 ID（对齐 DSH 0.4 `@deepseek-ai/dsh-im` `deliveryMessageId`，使用 `qqbot-` 前缀避免冲突）。
 */
export function deliveryMessageId(sessionId: string, deliveryId: string): string {
  const digest = createHash('sha256')
    .update(`${String(sessionId)}|${String(deliveryId)}`)
    .digest('hex')
    .slice(0, 32);
  return `qqbot-${digest}`;
}

/**
 * 构造保留确定性 `id` 的不可变用户消息对象。
 *
 * 注意：`@deepseek-ai/dsh-llm` 的 `createUserMessage()` 内部会用 `randomUUID()` 覆盖 `id`，
 * 因此两阶段投递必须直接保留确定性 `messageId`（与 `@deepseek-ai/dsh-im` `SessionStore.admit()` 同构）。
 */
export function withDeterministicMessageId<T extends Record<string, unknown>>(message: T, messageId: string): T {
  const id = String(messageId ?? '').trim();
  if (!id) return message;
  return Object.freeze({
    ...message,
    id,
  }) as T;
}

/**
 * 从用户消息中提取适合写入投递日志的纯文本摘要：
 * 绝不把图片 base64 / 二进制块落盘，超长时按上限安全截断。
 */
export function extractJournalText(message: unknown, maxChars: number = DEFAULT_MAX_TEXT_CHARS): string {
  const limit = Math.max(256, Math.floor(maxChars));
  const msg = message as { content?: unknown } | null | undefined;
  const parts: string[] = [];
  let nonTextCount = 0;

  if (typeof msg?.content === 'string') {
    if (msg.content) parts.push(msg.content);
  } else if (Array.isArray(msg?.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === 'text' && typeof b.text === 'string') {
        if (b.text) parts.push(b.text);
      } else {
        nonTextCount += 1;
      }
    }
  } else if (typeof message === 'string') {
    if (message) parts.push(message);
  }

  if (nonTextCount > 0) {
    parts.push(`[附带非文本媒体×${nonTextCount}，崩溃恢复重放仅保留文本摘要]`);
  }

  const joined = parts.join('\n').trim();
  if (joined.length <= limit) return joined;
  return `${joined.slice(0, Math.max(0, limit - 16))}\n…(已截断)`;
}

/**
 * 清洗 `ReplyTarget`，仅保留可安全序列化且重启后仍有效的路由字段（剥离大对象/一次性回调 token）。
 */
export function sanitizeReplyTarget(
  rt: ReplyTarget | undefined,
  fallbackScope: ChatScope,
  fallbackPeerId: string,
): ReplyTarget {
  const scope: ChatScope = rt?.scope === 'group'
    ? 'group'
    : (rt?.scope === 'c2c' ? 'c2c' : fallbackScope);
  const targetId = String(rt?.targetId ?? fallbackPeerId ?? '').trim();
  const out: ReplyTarget = { scope, targetId };

  const msgId = typeof rt?.msgId === 'string' ? rt.msgId.trim() : '';
  if (msgId) out.msgId = msgId;
  const eventId = typeof rt?.eventId === 'string' ? rt.eventId.trim() : '';
  if (eventId) out.eventId = eventId;
  const refId = typeof rt?.referenceMessageId === 'string' ? rt.referenceMessageId.trim() : '';
  if (refId) out.referenceMessageId = refId;

  const pref = rt?.platformRef && typeof rt.platformRef === 'object'
    ? (rt.platformRef as Record<string, unknown>)
    : undefined;
  if (pref) {
    const cleanPref: Record<string, string> = {};
    for (const k of ['chatKey', 'chatType', 'messageKey', 'platform'] as const) {
      const v = typeof pref[k] === 'string' ? pref[k].trim() : '';
      if (v) cleanPref[k] = v;
    }
    if (Object.keys(cleanPref).length > 0) {
      out.platformRef = cleanPref as ReplyTarget['platformRef'];
    }
  }

  return out;
}

/**
 * 调用 DSH 0.4 `ctx.sessions.flush(session)` 确认持久化监听器已把会话事件刷盘。
 */
export async function flushSessionDurably(
  ctx: unknown,
  session: unknown,
  timeoutMs: number = DEFAULT_FLUSH_TIMEOUT_MS,
): Promise<FlushSessionResult> {
  if (!session || typeof session !== 'object') {
    return { ok: false, reason: 'unsupported' };
  }
  const root = ctx ? rootOf(ctx as never) : undefined;
  const sessions = ((root as { sessions?: { flush?: (s: unknown) => Promise<boolean> } } | undefined)?.sessions)
    ?? ((ctx as { sessions?: { flush?: (s: unknown) => Promise<boolean> } } | undefined)?.sessions);
  if (!sessions || typeof sessions.flush !== 'function') {
    return { ok: false, reason: 'unsupported' };
  }

  const ms = Math.max(200, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race<boolean | '__timeout__'>([
      Promise.resolve(sessions.flush(session)).then((v) => Boolean(v)),
      new Promise<'__timeout__'>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout('__timeout__'), ms);
        timer.unref?.();
      }),
    ]);
    if (res === '__timeout__') {
      return { ok: false, reason: 'timeout' };
    }
    if (res === true) {
      return { ok: true, reason: 'flushed' };
    }
    return { ok: false, reason: 'no-persistence-listener' };
  } catch (err) {
    return {
      ok: false,
      reason: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isNotFoundPersistenceError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  const name = String(e.name ?? '');
  const code = String(e.code ?? '');
  const msg = String(e.message ?? '');
  if (name === 'SessionPersistenceNotFoundError') return true;
  if (code === 'ENOENT' || code === 'SESSION_PERSISTENCE_NOT_FOUND') return true;
  return /not\s*found/i.test(msg);
}

/**
 * 查询 DSH 0.4 `ctx.sessionPersistence` 持久化日志，判断目标 `messageId` 是否已写入
 * `agent/inbox/spliced`（或 `user/message`）。
 *
 * - 已存在 → `inserted`（可安全跳过重放）
 * - 未找到 / 会话尚未落盘 → `not-found` / `session-not-found`（允许重放）
 * - 磁盘或服务异常 → `error`（调用方必须 fail-closed，绝不盲目重放造成重复消息）
 */
export async function isMessageInsertedInSessionLog(
  ctx: unknown,
  sessionId: string,
  messageId: string,
): Promise<SessionLogCheckResult> {
  const sid = String(sessionId ?? '').trim();
  const mid = String(messageId ?? '').trim();
  if (!sid || !mid) return { status: 'not-found' };

  const root = ctx ? rootOf(ctx as never) : undefined;
  const persistence = ((root as {
    sessionPersistence?: {
      open?: (id: string, access: 'read') => Promise<{
        read: () => Promise<{ events?: unknown[] } | unknown[]>;
        close: () => Promise<void> | void;
      }>;
    };
  } | undefined)?.sessionPersistence)
    ?? ((ctx as {
      sessionPersistence?: {
        open?: (id: string, access: 'read') => Promise<{
          read: () => Promise<{ events?: unknown[] } | unknown[]>;
          close: () => Promise<void> | void;
        }>;
      };
    } | undefined)?.sessionPersistence);

  if (!persistence || typeof persistence.open !== 'function') {
    return { status: 'unsupported' };
  }

  let reader: { read: () => Promise<{ events?: unknown[] } | unknown[]>; close: () => Promise<void> | void } | undefined;
  try {
    reader = await persistence.open(sid, 'read');
    const raw = await reader.read();
    const events = Array.isArray(raw)
      ? raw
      : (raw && typeof raw === 'object' && Array.isArray((raw as { events?: unknown[] }).events)
        ? (raw as { events: unknown[] }).events
        : []);
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const e = ev as { type?: unknown; data?: { id?: unknown; inserted?: unknown } };
      if (e.type === 'agent/inbox/spliced' && Array.isArray(e.data?.inserted)) {
        for (const msg of e.data.inserted) {
          if (msg && typeof msg === 'object' && (msg as { id?: unknown }).id === mid) {
            return { status: 'inserted' };
          }
        }
      } else if (e.type === 'user/message' && e.data?.id === mid) {
        return { status: 'inserted' };
      }
    }
    return { status: 'not-found' };
  } catch (err) {
    if (isNotFoundPersistenceError(err)) {
      return { status: 'session-not-found' };
    }
    return {
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (reader) {
      try { await reader.close(); } catch { /* ignore */ }
    }
  }
}

function isValidJournalEntry(raw: unknown): raw is DeliveryJournalEntry {
  if (!raw || typeof raw !== 'object') return false;
  const e = raw as Record<string, unknown>;
  if (typeof e.deliveryId !== 'string' || !e.deliveryId.trim()) return false;
  if (typeof e.messageId !== 'string' || !e.messageId.trim()) return false;
  if (typeof e.sessionKey !== 'string' || !e.sessionKey.trim()) return false;
  if (typeof e.sessionId !== 'string' || !e.sessionId.trim()) return false;
  if (e.scope !== 'group' && e.scope !== 'c2c') return false;
  if (typeof e.peerId !== 'string' || !e.peerId.trim()) return false;
  if (e.mode !== 'followup' && e.mode !== 'inject' && e.mode !== 'steer') return false;
  if (typeof e.text !== 'string') return false;
  if (typeof e.createdAt !== 'number' || !Number.isFinite(e.createdAt) || e.createdAt <= 0) return false;
  if (!e.replyTarget || typeof e.replyTarget !== 'object') return false;
  return true;
}

export class DeliveryJournal {
  private readonly filePath: string;
  private readonly maxAgeMs: number;
  private readonly settledRetentionMs: number;
  private readonly maxEntries: number;
  private readonly compactLineThreshold: number;
  private readonly maxTextChars: number;
  private readonly now: () => number;
  private readonly logger?: Logger;

  private readonly pending = new Map<string, DeliveryJournalEntry>();
  private readonly settled = new Map<string, SettledRecord>();
  private loaded = false;
  private lineCount = 0;

  constructor(opts: DeliveryJournalOptions = {}) {
    this.filePath = String(opts.filePath ?? '').trim();
    this.maxAgeMs = Math.max(1_000, opts.maxAgeMs ?? DEFAULT_RECOVERY_MAX_AGE_MS);
    this.settledRetentionMs = Math.max(5_000, opts.settledRetentionMs ?? DEFAULT_SETTLED_RETENTION_MS);
    this.maxEntries = Math.max(20, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.compactLineThreshold = Math.max(20, opts.compactLineThreshold ?? DEFAULT_COMPACT_LINE_THRESHOLD);
    this.maxTextChars = Math.max(256, opts.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS);
    this.now = opts.now ?? (() => Date.now());
    this.logger = opts.logger;
  }

  public get path(): string {
    return this.filePath;
  }

  public get recoveryMaxAgeMs(): number {
    return this.maxAgeMs;
  }

  /** 强制重新从磁盘加载（主要用于测试模拟重启） */
  public reload(): void {
    this.loaded = false;
    this.pending.clear();
    this.settled.clear();
    this.lineCount = 0;
    this.ensureLoaded();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const lines = raw.split(/\r?\n/);
      let parsedLines = 0;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        parsedLines += 1;
        let rec: unknown;
        try {
          rec = JSON.parse(trimmed);
        } catch {
          // 容忍崩溃截断的半行尾数据
          continue;
        }
        if (!rec || typeof rec !== 'object') continue;
        const r = rec as Partial<JournalLineRecord>;
        if (r.op === 'intent' && r.v === 1 && isValidJournalEntry(r.entry)) {
          const id = r.entry.deliveryId;
          // 已结算的旧条目不被重复的 intent 复活
          if (!this.settled.has(id)) {
            this.pending.set(id, {
              ...r.entry,
              replyTarget: sanitizeReplyTarget(r.entry.replyTarget, r.entry.scope, r.entry.peerId),
              text: r.entry.text.length > this.maxTextChars
                ? `${r.entry.text.slice(0, Math.max(0, this.maxTextChars - 16))}\n…(已截断)`
                : r.entry.text,
            });
          }
        } else if (
          r.op === 'settle'
          && r.v === 1
          && typeof r.deliveryId === 'string'
          && r.deliveryId.trim()
          && (r.status === 'delivered' || r.status === 'dropped')
          && typeof r.settledAt === 'number'
          && Number.isFinite(r.settledAt)
        ) {
          this.pending.delete(r.deliveryId);
          this.settled.set(r.deliveryId, {
            status: r.status,
            ...(typeof r.reason === 'string' && r.reason ? { reason: r.reason } : {}),
            settledAt: r.settledAt,
          });
        }
      }
      this.lineCount = parsedLines;
    } catch (err) {
      this.logger?.warn?.(`[delivery-journal] 读取日志失败(已降级为空): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private appendLine(record: JournalLineRecord): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
      this.lineCount += 1;
      if (this.lineCount >= this.compactLineThreshold) {
        this.compact();
      }
    } catch (err) {
      this.logger?.warn?.(`[delivery-journal] 追加写入失败(已忽略): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 判断某 deliveryId 是否已在有效保留期内确认投递成功 */
  public isDelivered(deliveryId: string): boolean {
    this.ensureLoaded();
    const id = String(deliveryId ?? '').trim();
    if (!id) return false;
    const rec = this.settled.get(id);
    if (!rec || rec.status !== 'delivered') return false;
    return this.now() - rec.settledAt <= this.settledRetentionMs;
  }

  /**
   * Phase 1：在调用 `agent.followup` / `agent.inject` 前同步落盘投递意图。
   */
  public recordIntent(input: {
    deliveryId: string;
    sessionKey: string;
    sessionId: string;
    scope: ChatScope;
    peerId: string;
    senderId?: string;
    replyTarget?: ReplyTarget;
    mode: DeliveryMode;
    text: string;
    sourceKind?: string;
    isHumanInbound?: boolean;
    createdAt?: number;
  }): { entry: DeliveryJournalEntry; alreadyDelivered: boolean } {
    this.ensureLoaded();
    const deliveryId = String(input.deliveryId ?? '').trim();
    const sessionId = String(input.sessionId ?? '').trim();
    const messageId = deliveryMessageId(sessionId, deliveryId);
    const createdAt = typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) && input.createdAt > 0
      ? input.createdAt
      : this.now();
    const textRaw = String(input.text ?? '');
    const text = textRaw.length > this.maxTextChars
      ? `${textRaw.slice(0, Math.max(0, this.maxTextChars - 16))}\n…(已截断)`
      : textRaw;

    const entry: DeliveryJournalEntry = {
      deliveryId,
      messageId,
      sessionKey: String(input.sessionKey ?? '').trim(),
      sessionId,
      scope: input.scope,
      peerId: String(input.peerId ?? '').trim(),
      ...(input.senderId ? { senderId: String(input.senderId) } : {}),
      replyTarget: sanitizeReplyTarget(input.replyTarget, input.scope, input.peerId),
      mode: input.mode,
      text,
      ...(input.sourceKind ? { sourceKind: String(input.sourceKind) } : {}),
      ...(input.isHumanInbound === true ? { isHumanInbound: true } : {}),
      createdAt,
    };

    if (this.isDelivered(deliveryId)) {
      return { entry, alreadyDelivered: true };
    }

    // 超出最大挂起条目上限时淘汰最旧条目，防止内存无限增长
    if (!this.pending.has(deliveryId) && this.pending.size >= this.maxEntries) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey !== undefined) this.pending.delete(oldestKey);
    }

    this.settled.delete(deliveryId);
    this.pending.set(deliveryId, entry);
    this.appendLine({ op: 'intent', v: 1, entry });
    return { entry, alreadyDelivered: false };
  }

  /** Phase 2：确认消息已落入宿主持久化日志 */
  public markDelivered(deliveryId: string, reason?: string): void {
    this.ensureLoaded();
    const id = String(deliveryId ?? '').trim();
    if (!id) return;
    this.pending.delete(id);
    const settledAt = this.now();
    this.settled.set(id, { status: 'delivered', ...(reason ? { reason } : {}), settledAt });
    this.appendLine({
      op: 'settle',
      v: 1,
      deliveryId: id,
      status: 'delivered',
      ...(reason ? { reason } : {}),
      settledAt,
    });
  }

  /** 将未决投递标记为丢弃（超时、会话换档/退役、同步派发失败等） */
  public markDropped(deliveryId: string, reason: string): void {
    this.ensureLoaded();
    const id = String(deliveryId ?? '').trim();
    if (!id) return;
    this.pending.delete(id);
    const settledAt = this.now();
    this.settled.set(id, { status: 'dropped', reason, settledAt });
    this.appendLine({
      op: 'settle',
      v: 1,
      deliveryId: id,
      status: 'dropped',
      reason,
      settledAt,
    });
  }

  /** 会话换档/重置/退役时，立即丢弃该旧 `sessionId` 下所有未决投递 */
  public dropBySession(sessionId: string | undefined, reason = 'session-retired'): number {
    this.ensureLoaded();
    const sid = String(sessionId ?? '').trim();
    if (!sid) return 0;
    let dropped = 0;
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.sessionId === sid) {
        this.markDropped(id, reason);
        dropped += 1;
      }
    }
    return dropped;
  }

  /** 清理所有超过防诈尸 TTL（默认 2 分钟）或时间戳异常的未决条目 */
  public pruneExpiredPending(maxAgeMs: number = this.maxAgeMs): number {
    this.ensureLoaded();
    const now = this.now();
    const limit = Math.max(1_000, maxAgeMs);
    let expired = 0;
    for (const [id, entry] of [...this.pending.entries()]) {
      const age = now - entry.createdAt;
      if (!Number.isFinite(age) || age > limit || entry.createdAt > now + MAX_FUTURE_SKEW_MS) {
        this.markDropped(id, 'expired-ttl');
        expired += 1;
      }
    }
    return expired;
  }

  /** 返回当前全部未决条目（按 `createdAt` 升序） */
  public listPending(): DeliveryJournalEntry[] {
    this.ensureLoaded();
    return [...this.pending.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  /** 原子压实 JSONL 文件：剔除过期结算墓碑，控制体积与条目上限 */
  public compact(): void {
    this.ensureLoaded();
    const now = this.now();
    for (const [id, rec] of [...this.settled.entries()]) {
      if (now - rec.settledAt > this.settledRetentionMs) {
        this.settled.delete(id);
      }
    }
    while (this.settled.size > this.maxEntries) {
      const oldest = this.settled.keys().next().value;
      if (oldest === undefined) break;
      this.settled.delete(oldest);
    }
    while (this.pending.size > this.maxEntries) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }

    if (!this.filePath) {
      this.lineCount = this.pending.size + this.settled.size;
      return;
    }

    try {
      const lines: string[] = [];
      for (const entry of this.pending.values()) {
        lines.push(JSON.stringify({ op: 'intent', v: 1, entry } satisfies JournalLineRecord));
      }
      for (const [deliveryId, rec] of this.settled.entries()) {
        lines.push(JSON.stringify({
          op: 'settle',
          v: 1,
          deliveryId,
          status: rec.status,
          ...(rec.reason ? { reason: rec.reason } : {}),
          settledAt: rec.settledAt,
        } satisfies JournalLineRecord));
      }
      writeTextAtomic(this.filePath, lines.length > 0 ? `${lines.join('\n')}\n` : '');
      this.lineCount = lines.length;
    } catch (err) {
      this.logger?.warn?.(`[delivery-journal] 原子压实失败(已忽略): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const journalCache = new Map<string, DeliveryJournal>();

/** 按账号 `dataRoot` 获取（或创建）共享 `DeliveryJournal` 实例 */
export function getDeliveryJournal(dataRoot: string, logger?: Logger): DeliveryJournal {
  const dr = String(dataRoot ?? '').trim();
  const key = dr ? resolve(dr) : '__memory__';
  let j = journalCache.get(key);
  if (!j) {
    j = new DeliveryJournal({
      filePath: dr ? join(key, '.qqbot', 'delivery-journal.jsonl') : '',
      logger,
    });
    journalCache.set(key, j);
  }
  return j;
}

/** 仅用于测试清理全局缓存 */
export function resetDeliveryJournalCache(): void {
  journalCache.clear();
}
