/**
 * 副作用命令持久化幂等回执存储（借鉴 `@deepseek-ai/dsh-im-session-commands` `StoredCommandReceipt`）
 *
 * 解决的问题：
 * 1. 平台重投同一 `eventId`/`msgId`（或进程刚执行完 `/new`、`/bot-reset` 但还没发完回执就重启）时，
 *    直接重放已记录的 `reply`，防止二次执行开出多余空会话；
 * 2. 若进程在 `'pending'` 状态异常崩溃，超过 `PENDING_CRASH_TIMEOUT_MS`（默认 30 秒）自动失效，
 *    允许安全重试，绝不永久锁死命令；
 * 3. 无有效 `eventId` 的手工/Web 触发命令直接透传执行，不影响正常使用。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface StoredCommandReceipt {
  status: 'pending' | 'done';
  reply?: string;
  startedAt: number;
  completedAt?: number;
}

export interface CommandReceiptStoreOptions {
  /** 回执持久化文件路径（空字符串表示仅内存） */
  filePath?: string;
  /** 已完成回执保留时长（默认 30 分钟） */
  retentionMs?: number;
  /** pending 态崩溃超时恢复时长（默认 30 秒） */
  pendingCrashTimeoutMs?: number;
  /** 最大保留条数（防文件膨胀） */
  maxEntries?: number;
  /** 可注入时钟（测试用） */
  now?: () => number;
}

const DEFAULT_RETENTION_MS = 30 * 60_000;
const DEFAULT_PENDING_CRASH_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 500;

export class CommandReceiptStore {
  private readonly filePath: string;
  private readonly retentionMs: number;
  private readonly pendingCrashTimeoutMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly records = new Map<string, StoredCommandReceipt>();
  private readonly inflight = new Map<string, Promise<string>>();
  private loaded = false;

  constructor(opts: CommandReceiptStoreOptions = {}) {
    this.filePath = String(opts.filePath ?? '').trim();
    this.retentionMs = Math.max(1000, opts.retentionMs ?? DEFAULT_RETENTION_MS);
    this.pendingCrashTimeoutMs = Math.max(1000, opts.pendingCrashTimeoutMs ?? DEFAULT_PENDING_CRASH_TIMEOUT_MS);
    this.maxEntries = Math.max(20, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.now = opts.now ?? (() => Date.now());
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, StoredCommandReceipt>;
      if (!raw || typeof raw !== 'object') return;
      const now = this.now();
      for (const [k, v] of Object.entries(raw)) {
        if (!v || typeof v !== 'object') continue;
        if (v.status !== 'pending' && v.status !== 'done') continue;
        const ts = typeof v.completedAt === 'number' ? v.completedAt : Number(v.startedAt ?? 0);
        if (now - ts > this.retentionMs) continue;
        this.records.set(k, v);
      }
    } catch {
      // 损坏文件容错忽略，后续写盘自动覆盖
    }
  }

  private pruneAndPersist(): void {
    const now = this.now();
    for (const [k, v] of this.records.entries()) {
      const ts = v.status === 'done' ? (v.completedAt ?? v.startedAt) : v.startedAt;
      if (now - ts > this.retentionMs) {
        this.records.delete(k);
      }
    }
    while (this.records.size > this.maxEntries) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
    if (!this.filePath) return;
    let tmp = '';
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const obj: Record<string, StoredCommandReceipt> = {};
      for (const [k, v] of this.records.entries()) obj[k] = v;
      tmp = `${this.filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      writeFileSync(tmp, JSON.stringify(obj), 'utf8');
      renameSync(tmp, this.filePath);
    } catch {
      // 持久化失败清理残留临时文件并降级为内存去重，不阻断命令执行
      if (tmp) {
        try { unlinkSync(tmp); } catch { /* ignore */ }
      }
    }
  }

  /**
   * 幂等执行一条带副作用命令：
   * - `key` 为空：直接执行（不记录）
   * - 同进程并发命中：复用同一在途 Promise 返回相同文案
   * - 已完成回执命中（TTL 内）：直接重放 `reply`，绝不二次执行副作用
   * - 磁盘残留 `pending`（进程崩溃）：超过 `pendingCrashTimeoutMs`（30s）自动放行重试；未超时则提示处理中
   * - 返回值被 `shouldCommit(reply)` 判为失败/超时或抛错：撤销 `pending` 回执，允许用户立刻重试
   */
  async run(
    key: string | undefined,
    exec: () => Promise<string> | string,
    opts?: { shouldCommit?: (reply: string) => boolean },
  ): Promise<{ reply: string; replayed: boolean; pending?: boolean }> {
    const k = String(key ?? '').trim();
    if (!k) {
      return { reply: await exec(), replayed: false };
    }
    this.ensureLoaded();

    // 1. 同进程并发到达：共享在途 Promise
    const running = this.inflight.get(k);
    if (running) {
      return { reply: await running, replayed: true };
    }

    const now = this.now();
    const existing = this.records.get(k);
    if (existing) {
      if (existing.status === 'done' && typeof existing.reply === 'string') {
        const ts = existing.completedAt ?? existing.startedAt;
        if (now - ts <= this.retentionMs) {
          return { reply: existing.reply, replayed: true };
        }
        this.records.delete(k);
      } else if (existing.status === 'pending') {
        if (now - existing.startedAt < this.pendingCrashTimeoutMs) {
          return { reply: '⏳ 该命令正在处理中，请稍候…', replayed: true, pending: true };
        }
        // 超过 30 秒且无同进程 inflight：视为上次进程崩溃遗留，清除后允许安全重执行
        this.records.delete(k);
      }
    }

    // 2. 写入 pending 回执并执行
    this.records.set(k, { status: 'pending', startedAt: now });
    this.pruneAndPersist();

    let task!: Promise<string>;
    task = (async (): Promise<string> => {
      // 先让出一次微任务确保下方 this.inflight.set(k, task) 完成登记，
      // 避免同步 exec() 抛错导致 catch/finally 早于 inflight.set 执行而永久泄漏已拒绝 Promise
      await Promise.resolve();
      try {
        const reply = await exec();
        const commit = opts?.shouldCommit ? opts.shouldCommit(reply) : true;
        if (commit) {
          this.records.set(k, {
            status: 'done',
            reply,
            startedAt: now,
            completedAt: this.now(),
          });
        } else {
          this.records.delete(k);
        }
        this.pruneAndPersist();
        return reply;
      } catch (err) {
        this.records.delete(k);
        this.pruneAndPersist();
        throw err;
      } finally {
        if (this.inflight.get(k) === task) {
          this.inflight.delete(k);
        }
      }
    })();

    this.inflight.set(k, task);
    const reply = await task;
    return { reply, replayed: false };
  }
}

const storesByRoot = new Map<string, CommandReceiptStore>();

/** 按账号数据根目录获取（或创建）持久化的命令幂等回执存储单例 */
export function getCommandReceiptStore(dataRoot: string | undefined): CommandReceiptStore {
  const raw = String(dataRoot ?? '').trim();
  const key = raw ? resolve(raw) : '__memory__';
  let store = storesByRoot.get(key);
  if (!store) {
    store = new CommandReceiptStore({
      filePath: raw ? join(resolve(raw), '.qqbot', 'command-receipts.json') : '',
    });
    storesByRoot.set(key, store);
  }
  return store;
}

/** 仅供测试清理缓存单例 */
export function clearCommandReceiptStoresForTest(): void {
  storesByRoot.clear();
}
