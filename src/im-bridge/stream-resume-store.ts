/**
 * 流式消息跨重启原地续写句柄持久化存储（DSH 0.4.0 `StreamOptions.onOpen` / `resumeHandle`）。
 *
 * 设计约束：
 * 1. 每实例按 `dataRoot/.qqbot/active-streams.json` 隔离落盘，权限 `0o600`，原子覆写；
 * 2. 仅记录单分片且可 JSON 序列化的 `MessageHandle`（`onOpen` 写入，`close`/`abort` 立即清除）；
 * 3. 有界容量（最多 100 条）+ 短时效 TTL（默认 10 分钟），且仅在「重启后首次续写（非当前进程已结算/在途句柄）」
 *    时消费弹出（一次性 `consume`），避免误复用到当前进程仍在运行或已关闭的流；
 * 4. 任何读写异常均 fail-soft，绝不阻塞主发送链。
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ImMessageHandleLike } from './types.js';

const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 100;
/** 每次进程启动生成一次的唯一启动标识（兼容容器固定 PID 1 重启场景，精准区分同进程在途句柄 vs 跨重启遗留句柄） */
const PROCESS_BOOT_ID = randomBytes(8).toString('hex');

interface PersistedStreamEntry {
  chatKey: string;
  satoriId: string;
  streamId: string;
  handle: ImMessageHandleLike;
  openedAt: number;
  /** 写入进程启动标识（优先用于区分跨重启遗留句柄 vs 同进程仍在途句柄） */
  bootId?: string;
  /** 写入进程 ID（诊断信息） */
  pid: number;
}

interface PersistedFileV1 {
  version: 1;
  entries: Record<string, PersistedStreamEntry>;
}

/** 校验并裁剪为安全可序列化的单分片 `MessageHandle`（跳过多片或含循环引用/不可序列化结构的句柄） */
function sanitizeHandle(raw: unknown): ImMessageHandleLike | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const h = raw as ImMessageHandleLike;
  const parts = Array.isArray(h.parts) ? h.parts : undefined;
  // im-core resumeHandle 严格要求单分片句柄（parts.length === 1）且具备 bot + target
  if (!parts || parts.length !== 1 || !parts[0]?.id) return undefined;
  if (typeof h.bot !== 'string' || !h.bot.trim()) return undefined;
  if (!h.target || typeof h.target !== 'object') return undefined;
  try {
    const cloned = JSON.parse(JSON.stringify({
      bot: h.bot,
      target: h.target,
      ...(typeof h.mode === 'string' ? { mode: h.mode } : {}),
      parts: [parts[0]],
      ...(typeof h.createdAt === 'number' ? { createdAt: h.createdAt } : {}),
      ...(typeof h.edits === 'number' ? { edits: h.edits } : {}),
      ...(h.state !== undefined ? { state: h.state } : {}),
    })) as ImMessageHandleLike;
    return cloned;
  } catch {
    return undefined;
  }
}

export class StreamResumeStore {
  private readonly filePath: string;
  private readonly ttlMs: number;
  private readonly nowFn: () => number;
  private readonly currentBootId: string;
  private readonly currentPid: number;
  /** 启动时从磁盘载入的「上个进程未关闭」可续写句柄（一次性消费） */
  private readonly resumable = new Map<string, PersistedStreamEntry>();
  /** 本进程内已被并发 openStream 预占、正在等待 DSH 确认接管的待续写键（仅内存态，不提前删盘） */
  private readonly claimedResumes = new Set<string>();
  /** 当前进程正在活跃中的流（落盘供崩溃后下一次启动恢复） */
  private readonly active = new Map<string, PersistedStreamEntry>();
  private loaded = false;

  constructor(opts: {
    dataRoot: string;
    satoriId?: string;
    ttlMs?: number;
    now?: () => number;
    bootId?: string;
    pid?: number;
  }) {
    const fileName = (() => {
      const sid = String(opts.satoriId ?? '').trim();
      if (!sid) return 'active-streams.json';
      const slug = sid.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'bot';
      const hash = createHash('sha256').update(sid).digest('hex').slice(0, 8);
      return `active-streams-${slug}-${hash}.json`;
    })();
    this.filePath = join(opts.dataRoot, '.qqbot', fileName);
    this.ttlMs = Math.max(5_000, opts.ttlMs ?? DEFAULT_TTL_MS);
    this.nowFn = opts.now ?? (() => Date.now());
    this.currentBootId = opts.bootId ?? PROCESS_BOOT_ID;
    this.currentPid = opts.pid ?? process.pid;
  }

  /** 首次使用时懒加载上次进程崩溃遗留的未关闭流句柄 */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!existsSync(this.filePath)) return;
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedFileV1>;
      if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') return;
      const now = this.nowFn();
      let dirty = false;
      for (const [k, entry] of Object.entries(parsed.entries)) {
        if (!entry || typeof entry !== 'object') { dirty = true; continue; }
        if (typeof entry.openedAt !== 'number' || now - entry.openedAt > this.ttlMs) { dirty = true; continue; }
        const clean = sanitizeHandle(entry.handle);
        if (!clean || typeof entry.chatKey !== 'string' || typeof entry.satoriId !== 'string') { dirty = true; continue; }
        const entryPid = typeof entry.pid === 'number' ? entry.pid : 0;
        const entryBootId = typeof entry.bootId === 'string' && entry.bootId ? entry.bootId : undefined;
        // 排除当前进程自身仍在途持有的句柄（优先比对进程唯一 bootId，兼容容器固定 PID 1 重启场景）
        if (entryBootId ? entryBootId === this.currentBootId : entryPid === this.currentPid) continue;
        this.resumable.set(k, {
          chatKey: entry.chatKey,
          satoriId: entry.satoriId,
          streamId: typeof entry.streamId === 'string' && entry.streamId ? entry.streamId : `legacy_${entryPid}_${entry.openedAt}`,
          handle: clean,
          openedAt: entry.openedAt,
          ...(entryBootId ? { bootId: entryBootId } : {}),
          pid: entryPid,
        });
      }
      if (dirty) this.flushToDisk();
    } catch { /* fail-soft */ }
  }

  /**
   * 仅查看某聊天的跨重启待续写句柄（不删除磁盘也不修改内存预占）。
   */
  public peek(chatKey: string, satoriId: string): { handle: ImMessageHandleLike; streamId: string } | undefined {
    this.ensureLoaded();
    if (this.claimedResumes.has(chatKey)) return undefined;
    const entry = this.resumable.get(chatKey);
    if (!entry) return undefined;
    if (entry.satoriId !== satoriId) return undefined;
    if (this.nowFn() - entry.openedAt > this.ttlMs) {
      this.resumable.delete(chatKey);
      this.flushToDisk();
      return undefined;
    }
    return { handle: entry.handle, streamId: entry.streamId };
  }

  /**
   * 同步内存预占某聊天的跨重启待续写句柄（不提前删盘，待 `recordOpen` 确认接管或 `clear` 明确回退后再交接/清理）：
   * 既避免二次崩溃丢恢复入口，又防止同进程两个并发 `openStream` 同时拿到同一份 `resumeHandle` 互写覆盖。
   */
  public claimForResume(chatKey: string, satoriId: string): { handle: ImMessageHandleLike; streamId: string } | undefined {
    const found = this.peek(chatKey, satoriId);
    if (!found) return undefined;
    this.claimedResumes.add(chatKey);
    return found;
  }

  /**
   * 一次性弹出某聊天的跨重启待续写句柄（仅当未过期且归属同一 satoriId）。
   * 弹出后即刻移除，防止后续新回合再次误续写同一旧消息。
   */
  public consume(chatKey: string, satoriId: string): ImMessageHandleLike | undefined {
    const found = this.peek(chatKey, satoriId);
    if (!found) return undefined;
    this.claimedResumes.delete(chatKey);
    this.resumable.delete(chatKey);
    this.flushToDisk();
    return found.handle;
  }

  /** 流首帧建好（`onOpen`）或确认续写接管时登记活跃句柄并持久化，绑定唯一 `streamId` 所有者 */
  public recordOpen(chatKey: string, satoriId: string, handle: unknown, streamId?: string): boolean {
    this.ensureLoaded();
    const clean = sanitizeHandle(handle);
    if (!clean) return false;
    // 若存在同聊天旧的未消费待续写句柄，随新流确认开启/接管一并替换并释放内存预占
    this.claimedResumes.delete(chatKey);
    this.resumable.delete(chatKey);
    while (this.active.size >= MAX_ENTRIES && !this.active.has(chatKey)) {
      const oldest = this.active.keys().next().value;
      if (oldest === undefined) break;
      this.active.delete(oldest);
    }
    this.active.delete(chatKey);
    this.active.set(chatKey, {
      chatKey,
      satoriId,
      streamId: streamId || `st_${this.currentBootId.slice(0, 6)}_${this.nowFn()}`,
      handle: clean,
      openedAt: this.nowFn(),
      bootId: this.currentBootId,
      pid: this.currentPid,
    });
    this.flushToDisk();
    return true;
  }

  /**
   * 流正常结束（`close`）或中止（`abort`）时清除持久化记录：
   * 若传入 `streamId`，仅当磁盘/内存中的记录仍归属该流实例时才清除，避免迟到收尾的旧流误删同聊天新流的恢复记录。
   */
  public clear(chatKey: string, streamId?: string): void {
    this.ensureLoaded();
    let changed = false;
    const act = this.active.get(chatKey);
    if (act && (!streamId || act.streamId === streamId)) {
      this.active.delete(chatKey);
      changed = true;
    }
    const res = this.resumable.get(chatKey);
    if (res && (!streamId || res.streamId === streamId)) {
      this.resumable.delete(chatKey);
      this.claimedResumes.delete(chatKey);
      changed = true;
    }
    if (changed) this.flushToDisk();
  }

  /** 查看当前待续写句柄数（诊断与测试用） */
  public get resumableCount(): number {
    this.ensureLoaded();
    return this.resumable.size;
  }

  private flushToDisk(): void {
    try {
      const now = this.nowFn();
      const entries: Record<string, PersistedStreamEntry> = {};
      for (const [k, v] of this.resumable.entries()) {
        if (now - v.openedAt <= this.ttlMs) entries[k] = v;
      }
      for (const [k, v] of this.active.entries()) {
        if (now - v.openedAt <= this.ttlMs) entries[k] = v;
      }
      const dir = dirname(this.filePath);
      mkdirSync(dir, { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      const payload: PersistedFileV1 = { version: 1, entries };
      writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
      try {
        renameSync(tmp, this.filePath);
      } catch {
        // Windows 覆盖兜底
        writeFileSync(this.filePath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
        try { unlinkSync(tmp); } catch { /* ignore */ }
      }
    } catch { /* fail-soft */ }
  }
}
