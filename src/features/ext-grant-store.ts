/**
 * ext-grant-store.ts — `gain_qq_tools` 会话级按需授权的跨重启持久化存储
 *
 * 背景：
 *   此前 `extGrantSet` / `extUserOff` 仅存于进程内存 WeakMap 中，DSH 重启后会彻底丢失。
 *   非 QQ 会话（如 Web 工作区 / 子代理会话）在重启后工具表里会突然少了此前通过
 *   `gain_qq_tools.enable` 领取的扩展工具（宿主会向历史写入 tool-removal），导致模型
 *   上下文与实际可见工具漂移、重启后调用失败。
 *
 * 设计要点：
 *   1. 按 DSH profile 隔离落盘：`~/.dsh/qqbot-settings/<profile>/ext-grants.json`
 *      （与 auto-recall / settings-host 同一路径口径，跨 QQ 实例的会话共享同一份台账）；
 *   2. 读路径带 `stampOf()`（mtimeMs:size）缓存，高频 pre-step / claimed 钩子零 JSON 解析开销；
 *   3. 写路径走 `writeTextAtomic()`（原子替换 + Windows EBUSY 重试），且写前按磁盘最新状态合并，
 *      读盘异常（非 ENOENT）时中止写入，绝不拿空表覆盖盘上原有记录；
 *   4. 严格容量与 TTL 护栏：单会话上限 128 项、总表上限 500 会话、30 天自动淘汰、空记录自动移除。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dshHomePath, resolveProfileName } from '../shared/utils.js';
import { stampOf, writeTextAtomic } from '../shared/debounced-json.js';
import { diagWrite } from '../shared/diag.js';

export interface SessionExtGrantRecord {
  granted: string[];
  off: string[];
  updatedAt: number;
}

interface ExtGrantStoreFile {
  version: 1;
  sessions: Record<string, SessionExtGrantRecord>;
}

const MAX_SESSIONS = 500;
const MAX_TOOLS_PER_SESSION = 128;
const MAX_SESSION_ID_LEN = 128;
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const VALID_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,128}$/;

let testOverridePath: string | null = null;
let cachedPath = '';
let cachedStamp = '';
let cachedSessions: Map<string, SessionExtGrantRecord> | null = null;

function resolveStorePath(): string {
  if (testOverridePath) return testOverridePath;
  return join(dshHomePath(), 'qqbot-settings', resolveProfileName(), 'ext-grants.json');
}

function normalizeSessionId(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s || s.length > MAX_SESSION_ID_LEN) return '';
  return s;
}

function sanitizeToolList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const name = String(item ?? '').trim();
    if (!VALID_TOOL_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= MAX_TOOLS_PER_SESSION) break;
  }
  return out;
}

function pruneAndClone(
  map: Map<string, SessionExtGrantRecord>,
  now = Date.now(),
): Map<string, SessionExtGrantRecord> {
  const entries: Array<[string, SessionExtGrantRecord]> = [];
  for (const [sid, rec] of map.entries()) {
    const cleanSid = normalizeSessionId(sid);
    if (!cleanSid) continue;
    const updatedAt = Number.isFinite(rec.updatedAt) && rec.updatedAt > 0 ? Math.trunc(rec.updatedAt) : now;
    if (now - updatedAt > TTL_MS) continue;
    const off = sanitizeToolList(rec.off);
    const offSet = new Set(off);
    const granted = sanitizeToolList(rec.granted).filter((n) => !offSet.has(n));
    if (granted.length === 0 && off.length === 0) continue;
    entries.push([cleanSid, { granted, off, updatedAt }]);
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const kept = entries.slice(0, MAX_SESSIONS);
  return new Map(kept);
}

type DiskReadResult =
  | { kind: 'missing'; sessions: Map<string, SessionExtGrantRecord> }
  | { kind: 'ok'; sessions: Map<string, SessionExtGrantRecord>; stamp: string }
  | { kind: 'error' };

function readDisk(filePath: string): DiskReadResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && typeof err === 'object' && (err as { code?: string }).code === 'ENOENT') {
      return { kind: 'missing', sessions: new Map() };
    }
    diagWrite('qqbot-ext-grants', `read-error path=${filePath} err=${err instanceof Error ? err.message : String(err)}`);
    return { kind: 'error' };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ExtGrantStoreFile> | null;
    if (!parsed || typeof parsed !== 'object') return { kind: 'error' };
    const rawSessions = parsed.sessions;
    const map = new Map<string, SessionExtGrantRecord>();
    if (rawSessions && typeof rawSessions === 'object' && !Array.isArray(rawSessions)) {
      for (const [sid, rec] of Object.entries(rawSessions)) {
        if (!rec || typeof rec !== 'object') continue;
        const r = rec as Partial<SessionExtGrantRecord>;
        map.set(sid, {
          granted: sanitizeToolList(r.granted),
          off: sanitizeToolList(r.off),
          updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now(),
        });
      }
    }
    return { kind: 'ok', sessions: pruneAndClone(map), stamp: stampOf(filePath) };
  } catch (err) {
    diagWrite('qqbot-ext-grants', `parse-error path=${filePath} err=${err instanceof Error ? err.message : String(err)}`);
    return { kind: 'error' };
  }
}

function loadCached(): Map<string, SessionExtGrantRecord> {
  const filePath = resolveStorePath();
  const stamp = stampOf(filePath);
  if (cachedSessions && cachedPath === filePath && cachedStamp === stamp) {
    return cachedSessions;
  }
  const disk = readDisk(filePath);
  if (disk.kind === 'error') {
    // 读盘异常时尽量沿用同路径旧内存缓存，绝不覆盖磁盘文件
    if (cachedSessions && cachedPath === filePath) return cachedSessions;
    return new Map();
  }
  cachedPath = filePath;
  cachedStamp = disk.kind === 'ok' ? disk.stamp : '';
  cachedSessions = disk.sessions;
  return cachedSessions;
}

function mutateAndSave(
  sessionId: string,
  mutate: (rec: SessionExtGrantRecord, now: number) => void,
): boolean {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return false;
  const filePath = resolveStorePath();
  const disk = readDisk(filePath);
  if (disk.kind === 'error') {
    // 磁盘暂时不可读或损坏时中止覆盖写，避免抹掉其余会话的持久化授权
    return false;
  }
  const now = Date.now();
  const map = disk.sessions;
  const cur = map.get(sid) ?? { granted: [], off: [], updatedAt: now };
  const next: SessionExtGrantRecord = {
    granted: [...cur.granted],
    off: [...cur.off],
    updatedAt: now,
  };
  mutate(next, now);
  next.off = sanitizeToolList(next.off);
  const offSet = new Set(next.off);
  next.granted = sanitizeToolList(next.granted).filter((n) => !offSet.has(n));
  next.updatedAt = now;
  if (next.granted.length === 0 && next.off.length === 0) {
    map.delete(sid);
  } else {
    map.set(sid, next);
  }
  const pruned = pruneAndClone(map, now);
  const payload: ExtGrantStoreFile = {
    version: 1,
    sessions: Object.fromEntries(pruned.entries()),
  };
  try {
    writeTextAtomic(filePath, JSON.stringify(payload, null, 2));
    cachedPath = filePath;
    cachedStamp = stampOf(filePath);
    cachedSessions = pruned;
    return true;
  } catch (err) {
    diagWrite('qqbot-ext-grants', `write-error path=${filePath} err=${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** 读取指定会话的持久化按需授权与关闭列表（不存在时返回 undefined） */
export function getSessionExtGrants(
  sessionId: string,
): { granted: Set<string>; off: Set<string>; updatedAt: number } | undefined {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return undefined;
  const rec = loadCached().get(sid);
  if (!rec) return undefined;
  if (Date.now() - rec.updatedAt > TTL_MS) return undefined;
  return {
    granted: new Set(rec.granted),
    off: new Set(rec.off),
    updatedAt: rec.updatedAt,
  };
}

/** 快速判断某会话是否有跨重启待恢复的显式授权（供非 QQ 会话在 created/claimed 钩子零分配短路） */
export function hasPersistedExtGrants(sessionId: string): boolean {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return false;
  const rec = loadCached().get(sid);
  if (!rec) return false;
  if (Date.now() - rec.updatedAt > TTL_MS) return false;
  return rec.granted.length > 0;
}

/** 记录 `gain_qq_tools.enable`：加入 granted、移出 off 并原子落盘 */
export function recordSessionExtEnable(sessionId: string, fullNames: readonly string[]): boolean {
  const clean = sanitizeToolList([...fullNames]);
  if (!clean.length) return false;
  return mutateAndSave(sessionId, (rec) => {
    const offSet = new Set(rec.off);
    const grantedSet = new Set(rec.granted);
    for (const name of clean) {
      offSet.delete(name);
      grantedSet.add(name);
    }
    rec.off = [...offSet];
    rec.granted = [...grantedSet];
  });
}

/**
 * 记录 `gain_qq_tools.disable`：
 * - 从 `granted` 移除指定工具（或 `clearAllGranted: true` 清空全部 `granted`）；
 * - 仅对 `offNames`（例如本实例自动附带的 `ownSuffix` 工具）写入 `off`，普通外部工具撤回后不留冗余墓碑。
 */
export function recordSessionExtDisable(
  sessionId: string,
  opts: {
    removeGranted?: readonly string[];
    clearAllGranted?: boolean;
    addOff?: readonly string[];
  },
): boolean {
  const removeSet = new Set(sanitizeToolList([...(opts.removeGranted ?? [])]));
  const addOff = sanitizeToolList([...(opts.addOff ?? [])]);
  if (!opts.clearAllGranted && removeSet.size === 0 && addOff.length === 0) return false;
  return mutateAndSave(sessionId, (rec) => {
    if (opts.clearAllGranted) {
      rec.granted = [];
    } else if (removeSet.size > 0) {
      rec.granted = rec.granted.filter((n) => !removeSet.has(n));
    }
    if (addOff.length > 0) {
      const offSet = new Set(rec.off);
      for (const n of addOff) offSet.add(n);
      rec.off = [...offSet];
    }
  });
}

/** 单测专用：重定向存储路径并清空内存缓存（传 null/undefined 恢复默认路径） */
export function resetExtGrantStoreForTest(filePath?: string | null): void {
  testOverridePath = filePath ? String(filePath) : null;
  cachedPath = '';
  cachedStamp = '';
  cachedSessions = null;
}
