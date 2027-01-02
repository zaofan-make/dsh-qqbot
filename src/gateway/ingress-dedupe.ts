/**
 * ingress-dedupe.ts — 跨重启持久化入站去重（24 小时 TTL）
 *
 * 参考腾讯官方 openclaw-qqbot（ingress-dedupe）：
 * - 解决 QQ 网关断线重推或 DSH 重启后重放同一条 messageId 导致 AI 重复回复的问题；
 * - 两阶段 claim → commit / release 语义：
 *   · 正在处理中（inflight）或 24 小时内已处理（duplicate）→ 跳过；
 *   · 处理中途抛异常 → release() 允许平台重推时重试；
 *   · 磁盘不可读写时 fail-open（宁可放行，绝不丢用户消息）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DEFAULT_INGRESS_DEDUPE_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_ENTRIES = 5_000;
const FLUSH_DEBOUNCE_MS = 1_500;

export type IngressClaimResult =
  | { claimed: true; commit: () => void; release: () => void }
  | { claimed: false; reason: 'inflight' | 'duplicate' };

export interface PersistentIngressDedupeOptions {
  /** 持久化文件路径（未传时仅内存生效，方便单测） */
  filePath?: string;
  ttlMs?: number;
  maxEntries?: number;
  debounceMs?: number;
  now?: () => number;
}

interface StoredDedupeFile {
  version: number;
  entries: Array<[string, number]>;
}

function safeAccountSuffix(accountKey: string | undefined): string {
  const clean = String(accountKey ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return clean ? `-${clean.slice(0, 64)}` : '';
}

export function ingressDedupePath(dataRoot: string, accountKey?: string): string {
  return join(dataRoot, '.qqbot', `ingress-dedupe${safeAccountSuffix(accountKey)}.json`);
}

export class PersistentIngressDedupe {
  private readonly filePath?: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly debounceMs: number;
  private readonly nowFn: () => number;

  /** 已提交的 messageId → 提交时间戳 ms */
  private readonly committed = new Map<string, number>();
  /** 正在处理中的 messageId */
  private readonly inflight = new Set<string>();
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  public constructor(opts: PersistentIngressDedupeOptions = {}) {
    this.filePath = opts.filePath;
    this.ttlMs = Math.max(60_000, opts.ttlMs ?? DEFAULT_INGRESS_DEDUPE_TTL_MS);
    this.maxEntries = Math.max(100, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.debounceMs = Math.max(0, opts.debounceMs ?? FLUSH_DEBOUNCE_MS);
    this.nowFn = opts.now ?? (() => Date.now());
    this.loadFromDisk();
  }

  /** 认领一条入站消息：成功返回 commit/release 句柄；重复或正在处理则返回 claimed:false */
  public claim(messageId: string | undefined): IngressClaimResult {
    const id = String(messageId ?? '').trim();
    if (!id) {
      return { claimed: true, commit: () => {}, release: () => {} };
    }

    const now = this.nowFn();
    const seenAt = this.committed.get(id);
    if (seenAt !== undefined) {
      if (now - seenAt <= this.ttlMs) {
        return { claimed: false, reason: 'duplicate' };
      }
      this.committed.delete(id);
    }

    if (this.inflight.has(id)) {
      return { claimed: false, reason: 'inflight' };
    }

    this.inflight.add(id);
    let settled = false;

    return {
      claimed: true,
      commit: () => {
        if (settled) return;
        settled = true;
        this.inflight.delete(id);
        this.recordCommitted(id, this.nowFn());
      },
      release: () => {
        if (settled) return;
        settled = true;
        this.inflight.delete(id);
      },
    };
  }

  /** 当前已提交的去重记录条数（含未淘汰的） */
  public get size(): number {
    return this.committed.size;
  }

  /** 立即同步落盘（网关销毁前调用，防止丢最后几条） */
  public flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty || !this.filePath) return;
    this.pruneExpired(this.nowFn());
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;

    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const payload: StoredDedupeFile = {
        version: 1,
        entries: Array.from(this.committed.entries()),
      };
      writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      renameSync(tmp, this.filePath);
      this.dirty = false;
    } catch {
      // fail-open：落盘失败保留 dirty=true，目录恢复后下次 flush/dispose 可继续落盘，并尽力清理临时文件
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  public dispose(): void {
    this.flush();
    this.inflight.clear();
  }

  private recordCommitted(id: string, ts: number): void {
    this.committed.delete(id);
    this.committed.set(id, ts);
    if (this.committed.size > this.maxEntries) {
      this.pruneExpired(ts);
      while (this.committed.size > this.maxEntries) {
        const oldest = this.committed.keys().next().value;
        if (oldest === undefined) break;
        this.committed.delete(oldest);
      }
    }
    this.dirty = true;
    this.scheduleFlush();
  }

  private pruneExpired(now: number): void {
    for (const [k, ts] of this.committed) {
      if (now - ts > this.ttlMs) {
        this.committed.delete(k);
      }
    }
  }

  private scheduleFlush(): void {
    if (!this.filePath || this.flushTimer) return;
    if (this.debounceMs === 0) {
      this.flush();
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, this.debounceMs);
    this.flushTimer.unref?.();
  }

  private loadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredDedupeFile>;
      if (!Array.isArray(raw?.entries)) return;
      const now = this.nowFn();
      for (const item of raw.entries) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const id = String(item[0] ?? '').trim();
        const ts = Number(item[1]);
        if (!id || !Number.isFinite(ts)) continue;
        if (now - ts > this.ttlMs) continue;
        this.committed.set(id, ts);
      }
      while (this.committed.size > this.maxEntries) {
        const oldest = this.committed.keys().next().value;
        if (oldest === undefined) break;
        this.committed.delete(oldest);
      }
    } catch {
      // 损坏文件静默忽略（fail-open）
    }
  }
}
