/**
 * passive-msgid.ts — QQ 被动回复 msg_id 生命周期与智能借用守卫
 *
 * 参考腾讯官方 openclaw-qqbot（ReplyLimiter + passive-msgid）：
 * 1. 统一 60 分钟窗口：从收到入站消息时刻起算（群聊与私聊一致），超期即视为不可被动回复；
 * 2. 平台拒绝即拉黑（markInvalid）：一旦平台返回 msg_id 无效/过期/超次错误，立刻标记该 msg_id 失效，
 *    同批后续文本/媒体不再拿死锚点反复撞 400，直接走主动或借用更新鲜的锚点；
 * 3. 主动消息智能借用（allowBorrow）：定时推送/跨轮主动消息没带 msg_id 时，可借用该会话 60 分钟内
 *    最近一条未失效、未超借用上限（默认 3 次）的入站 msg_id，节省主动推送额度；
 * 4. 兼容高配额群（highPassiveQuotaGroups）：对调用方显式传入的 msg_id 不强加 4 次硬上限
 *    （配额由上层 adaptive / highPassiveQuotaGroups 管理），只做「已拉黑 / 超 60 分钟」拦截。
 */

export const PASSIVE_REPLY_WINDOW_MS = 60 * 60_000;
const DEFAULT_MAX_TRACKED_MESSAGES = 10_000;
const DEFAULT_MAX_TRACKED_PEERS = 1_000;
/** 主动消息借用同一条入站 msg_id 的保守上限（避免挤占正常回复额度） */
const DEFAULT_MAX_BORROW_USES = 3;

export interface PassiveMsgIdGuardOptions {
  ttlMs?: number;
  maxTrackedMessages?: number;
  maxTrackedPeers?: number;
  maxBorrowUses?: number;
  now?: () => number;
}

interface TrackedInboundMsg {
  firstSeenAt: number;
  invalid: boolean;
  borrowCount: number;
}

export interface PassiveTargetLike {
  scope: 'group' | 'c2c' | string;
  targetId: string;
  msgId?: string;
  eventId?: string;
}

function peerKeyOf(scope: string, targetId: string): string {
  return `${scope}:${targetId}`;
}

export function parseInboundTimestampMs(timestamp: number | string | undefined): number | undefined {
  if (typeof timestamp === 'number') {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return undefined;
    return timestamp < 1e12 ? timestamp * 1000 : timestamp;
  }
  if (typeof timestamp === 'string') {
    const trimmed = timestamp.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return undefined;
      return n < 1e12 ? n * 1000 : n;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

/**
 * 判断一次平台发送错误是否明确指向「msg_id 无效 / 过期 / 被动回复次数已耗尽」。
 * 仅在明确属于锚点/被动配额拒绝时才应把该 msg_id 拉黑，避免因内容审核或网络抖动误杀有效锚点。
 */
export function isMsgIdRejectedError(err: unknown): boolean {
  const rec = err as { httpStatus?: unknown; status?: unknown; code?: unknown; bizCode?: unknown; message?: unknown } | null | undefined;
  const msg = err instanceof Error ? err.message : String(rec?.message ?? err ?? '');
  const code = String(rec?.bizCode ?? rec?.code ?? '');
  const combined = `${code} ${msg}`;

  // QQ 明确被动回复超限 / msg_id 过期或无效码（严格左右非数字边界，避免误匹配 122009 等）
  if (/(?<!\d)(?:40034005|40054005|304023|304103|22009)(?!\d)/.test(combined)) {
    return true;
  }
  // 文本包含 msg_id 且明确说明失效/过期/非法/无权限
  if (/msg[_ -]?id/i.test(combined) && /invalid|unauthori[sz]ed|expired|not\s*found|timeout|limit|exceed|不存在|不合法|过期|失效|超限|次数/i.test(combined)) {
    return true;
  }
  // 中文被动回复上限提示
  if (/被动.*(?:上限|超限|次数|限制|过期)|回复次数.*(?:上限|超限|限制)/.test(combined)) {
    return true;
  }
  return false;
}

export class PassiveMsgIdGuard {
  private readonly ttlMs: number;
  private readonly maxTrackedMessages: number;
  private readonly maxTrackedPeers: number;
  private readonly maxBorrowUses: number;
  private readonly nowFn: () => number;

  private readonly messages = new Map<string, TrackedInboundMsg>();
  private readonly latestByPeer = new Map<string, string>();

  public constructor(opts: PassiveMsgIdGuardOptions = {}) {
    this.ttlMs = Math.max(60_000, opts.ttlMs ?? PASSIVE_REPLY_WINDOW_MS);
    this.maxTrackedMessages = Math.max(100, opts.maxTrackedMessages ?? DEFAULT_MAX_TRACKED_MESSAGES);
    this.maxTrackedPeers = Math.max(50, opts.maxTrackedPeers ?? DEFAULT_MAX_TRACKED_PEERS);
    this.maxBorrowUses = Math.max(1, opts.maxBorrowUses ?? DEFAULT_MAX_BORROW_USES);
    this.nowFn = opts.now ?? (() => Date.now());
  }

  /** 记录入站消息到达时间与该会话最新入站 msg_id（重复到达保留首次到达时间） */
  public observeInbound(
    scope: string,
    targetId: string,
    messageId: string | undefined,
    timestamp?: number | string,
  ): void {
    const id = String(messageId ?? '').trim();
    const tid = String(targetId ?? '').trim();
    if (!id || !tid) return;

    const now = this.nowFn();
    const parsed = parseInboundTimestampMs(timestamp);
    // 防止客户端时钟严重偏差（未来超过 5 分钟则按本地时间算）
    const firstSeenAt = parsed !== undefined && parsed <= now + 5 * 60_000 ? parsed : now;

    let cand = this.messages.get(id);
    if (!cand) {
      this.evictMessagesIfNeeded();
      cand = { firstSeenAt, invalid: false, borrowCount: 0 };
      this.messages.set(id, cand);
    }

    // 仅当候选锚点本身仍有效且未超 60 分钟窗口，才考虑更新会话最新锚点；
    // 防止迟到的过期/较旧/已拉黑旧消息把当前仍然有效的新锚点覆盖掉。
    if (cand.invalid || now - cand.firstSeenAt > this.ttlMs) {
      return;
    }

    const pKey = peerKeyOf(scope, tid);
    const prevId = this.latestByPeer.get(pKey);
    const prevRec = prevId ? this.messages.get(prevId) : undefined;
    const prevBorrowable = !!prevRec
      && !prevRec.invalid
      && now - prevRec.firstSeenAt <= this.ttlMs
      && prevRec.borrowCount < this.maxBorrowUses;
    if (prevBorrowable && cand.firstSeenAt < prevRec.firstSeenAt) {
      return;
    }

    this.latestByPeer.delete(pKey);
    this.latestByPeer.set(pKey, id);
    if (this.latestByPeer.size > this.maxTrackedPeers) {
      const oldest = this.latestByPeer.keys().next().value;
      if (oldest !== undefined) this.latestByPeer.delete(oldest);
    }
  }

  /** 标记某 msg_id 已被平台明确拒绝，后续不再用于被动回复或借用 */
  public markInvalid(messageId: string | undefined): void {
    const id = String(messageId ?? '').trim();
    if (!id) return;
    const existing = this.messages.get(id);
    if (existing) {
      existing.invalid = true;
      this.touchMessage(id, existing);
      return;
    }
    this.evictMessagesIfNeeded();
    this.messages.set(id, { firstSeenAt: this.nowFn(), invalid: true, borrowCount: 0 });
  }

  /** 若错误属于平台拒绝 msg_id，则拉黑该 msg_id 并返回 true */
  public noteSendError(messageId: string | undefined, err: unknown): boolean {
    const id = String(messageId ?? '').trim();
    if (!id || !isMsgIdRejectedError(err)) return false;
    this.markInvalid(id);
    return true;
  }

  /** 检查一个显式 msg_id 是否仍然可用（未拉黑且未超 60 分钟窗口） */
  public isUsable(messageId: string | undefined): boolean {
    const id = String(messageId ?? '').trim();
    if (!id) return false;
    const rec = this.messages.get(id);
    if (!rec) return true; // 未知 msg_id 放行，交由平台判定
    if (rec.invalid) return false;
    if (this.nowFn() - rec.firstSeenAt > this.ttlMs) return false;
    return true;
  }

  /** 为指定会话借用最近一条可用的入站 msg_id（60 分钟内、未拉黑、未超借用上限） */
  public borrowLatest(scope: string, targetId: string, excludeMsgId?: string): string | undefined {
    const tid = String(targetId ?? '').trim();
    if (!tid) return undefined;
    const pKey = peerKeyOf(scope, tid);
    const candidate = this.latestByPeer.get(pKey);
    if (!candidate) return undefined;
    if (excludeMsgId && candidate === excludeMsgId) return undefined;

    const rec = this.messages.get(candidate);
    if (!rec) {
      this.latestByPeer.delete(pKey);
      return undefined;
    }
    if (rec.invalid || this.nowFn() - rec.firstSeenAt > this.ttlMs) {
      return undefined;
    }
    if (rec.borrowCount >= this.maxBorrowUses) {
      return undefined;
    }
    rec.borrowCount += 1;
    this.touchMessage(candidate, rec);
    return candidate;
  }

  /**
   * 规范化发送目标上的被动锚点：
   * - 带了 msgId 且有效 → 原样保留；
   * - 带了 msgId 但已拉黑或超 60 分钟 → 剥离死 msgId（若 allowBorrow 且有更新鲜的会话 msgId 则借用，否则降级为主动）；
   * - 没带 msgId 也没带 eventId → 若 allowBorrow 为 true 则尝试借用会话 60 分钟内最新有效 msgId。
   */
  public resolveTarget<T extends PassiveTargetLike>(
    target: T,
    opts?: { allowBorrow?: boolean },
  ): T {
    const allowBorrow = opts?.allowBorrow === true;
    const curMsgId = typeof target.msgId === 'string' ? target.msgId.trim() : '';

    if (curMsgId) {
      if (this.isUsable(curMsgId)) return target;
      const borrowed = allowBorrow ? this.borrowLatest(target.scope, target.targetId, curMsgId) : undefined;
      const next = { ...target };
      if (borrowed) {
        next.msgId = borrowed;
      } else {
        delete next.msgId;
      }
      return next;
    }

    if (target.eventId) return target;

    if (allowBorrow) {
      const borrowed = this.borrowLatest(target.scope, target.targetId);
      if (borrowed) {
        return { ...target, msgId: borrowed };
      }
    }
    return target;
  }

  public clear(): void {
    this.messages.clear();
    this.latestByPeer.clear();
  }

  private touchMessage(id: string, rec: TrackedInboundMsg): void {
    this.messages.delete(id);
    this.messages.set(id, rec);
  }

  private evictMessagesIfNeeded(): void {
    if (this.messages.size < this.maxTrackedMessages) return;
    const oldest = this.messages.keys().next().value;
    if (oldest !== undefined) this.messages.delete(oldest);
  }
}
