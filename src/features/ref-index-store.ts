/**
 * ref-index-store.ts — 跨重启持久化 QQ 引用索引存储（ext_info.ref_idx）
 *
 * 参考腾讯官方 openclaw-qqbot（features/ref-index-store）：
 * - 实现 `@tencent-connect/qqbot-nodejs` 的 `RefIndexStore` 接口，可直接传入 `quoteRef({ store })`；
 * - 除入站消息外，也记录机器人发出的消息（从 API 响应的 `ext_info.ref_idx` 捕获），
 *   用户换设备或在重启后引用机器人发过的消息时，依然能准确还原原始内容与 messageId；
 * - 内存 Map 同步读取（零阻塞中间件）+ 防抖原子落盘到 `{dataRoot}/.qqbot/ref-index.json`。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RefEntry, RefIndexStore } from '@tencent-connect/qqbot-nodejs';

const DEFAULT_MAX_ENTRIES = 5_000;
const FLUSH_DEBOUNCE_MS = 2_000;
const CONTENT_LIMIT = 240;

export interface PersistentRefIndexStoreOptions {
  /** 持久化文件路径（未传时仅内存生效，方便单测） */
  filePath?: string;
  maxEntries?: number;
  debounceMs?: number;
}

interface StoredRefFile {
  version: number;
  entries: Array<[string, RefEntry]>;
}

function safeAccountSuffix(accountKey: string | undefined): string {
  const clean = String(accountKey ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return clean ? `-${clean.slice(0, 64)}` : '';
}

export function refIndexStorePath(dataRoot: string, accountKey?: string): string {
  return join(dataRoot, '.qqbot', `ref-index${safeAccountSuffix(accountKey)}.json`);
}

export class PersistentRefIndexStore implements RefIndexStore {
  private readonly filePath?: string;
  private readonly maxEntries: number;
  private readonly debounceMs: number;

  private readonly map = new Map<string, RefEntry>();
  private readonly keyByMessageId = new Map<string, string>();
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  public constructor(opts: PersistentRefIndexStoreOptions = {}) {
    this.filePath = opts.filePath;
    this.maxEntries = Math.max(100, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.debounceMs = Math.max(0, opts.debounceMs ?? FLUSH_DEBOUNCE_MS);
    this.loadFromDisk();
  }

  public get(key: string): RefEntry | undefined {
    const k = String(key ?? '').trim();
    if (!k) return undefined;
    const hit = this.map.get(k);
    if (!hit) return undefined;
    // LRU touch
    this.map.delete(k);
    this.map.set(k, hit);
    return hit;
  }

  public set(key: string, entry: RefEntry): void {
    const k = String(key ?? '').trim();
    if (!k || !entry) return;
    const clean: RefEntry = {
      ...entry,
      messageId: String(entry.messageId ?? ''),
      senderId: String(entry.senderId ?? ''),
      content: String(entry.content ?? '').slice(0, CONTENT_LIMIT),
      timestamp: String(entry.timestamp ?? new Date().toISOString()),
    };
    this.remember(k, clean);
    this.dirty = true;
    this.scheduleFlush();
  }

  /** 按消息 ID 反查记录（便于撤回或回溯） */
  public findByMessageId(messageId: string): RefEntry | undefined {
    const id = String(messageId ?? '').trim();
    if (!id) return undefined;
    const k = this.keyByMessageId.get(id);
    return k ? this.map.get(k) : undefined;
  }

  /** 记录机器人发出的消息（从 QQ 响应的 `ext_info.ref_idx` 提取引用键） */
  public recordOutgoing(params: {
    resp: unknown;
    content?: string;
    scope: string;
    targetId: string;
    botAppId?: string;
    botName?: string;
  }): boolean {
    const r = params.resp as {
      id?: string;
      timestamp?: string | number;
      ext_info?: { ref_idx?: string };
      message?: { id?: string; timestamp?: string | number; ext_info?: { ref_idx?: string } };
    } | null | undefined;
    const msgObj = r?.message ?? r;
    const refIdx = String(msgObj?.ext_info?.ref_idx ?? r?.ext_info?.ref_idx ?? '').trim();
    const messageId = String(msgObj?.id ?? r?.id ?? '').trim();
    if (!refIdx || !messageId) return false;

    const tsRaw = msgObj?.timestamp ?? r?.timestamp;
    const timestamp = typeof tsRaw === 'number' && Number.isFinite(tsRaw) && tsRaw > 0
      ? new Date(tsRaw < 1e12 ? tsRaw * 1000 : tsRaw).toISOString()
      : (typeof tsRaw === 'string' && tsRaw.trim() ? tsRaw : new Date().toISOString());

    this.set(refIdx, {
      messageId,
      senderId: String(params.botAppId ?? 'bot'),
      senderName: params.botName || 'bot',
      content: String(params.content ?? '').slice(0, CONTENT_LIMIT),
      timestamp,
      isBot: true,
      scope: params.scope,
      targetId: params.targetId,
    });
    return true;
  }

  public get size(): number {
    return this.map.size;
  }

  public flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty || !this.filePath) return;
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const payload: StoredRefFile = {
        version: 1,
        entries: Array.from(this.map.entries()),
      };
      writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      renameSync(tmp, this.filePath);
      this.dirty = false;
    } catch {
      // 落盘失败保留 dirty=true，目录恢复后下次 flush/dispose 仍可重试；并尽力清理临时文件
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  public dispose(): void {
    this.flush();
  }

  private remember(k: string, entry: RefEntry): void {
    const prev = this.map.get(k);
    if (prev?.messageId && this.keyByMessageId.get(prev.messageId) === k) {
      this.keyByMessageId.delete(prev.messageId);
    }
    this.map.delete(k);
    this.map.set(k, entry);
    if (entry.messageId) {
      this.keyByMessageId.set(entry.messageId, k);
    }
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestVal = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldestVal?.messageId && this.keyByMessageId.get(oldestVal.messageId) === oldestKey) {
        this.keyByMessageId.delete(oldestVal.messageId);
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
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<StoredRefFile>;
      if (!Array.isArray(raw?.entries)) return;
      for (const item of raw.entries) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const k = String(item[0] ?? '').trim();
        const v = item[1];
        if (!k || !v || typeof v !== 'object') continue;
        this.remember(k, v as RefEntry);
      }
    } catch {
      // 损坏文件静默忽略
    }
  }
}
