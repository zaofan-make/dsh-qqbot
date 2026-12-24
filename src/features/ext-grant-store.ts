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
 *   2. 读路径带 `stampOf()`（mtimeMs:size）缓存，并严格区分 ok / missing / error，
 *      确保临时读取失败不会把会话永久锁死在“已恢复”；
 *   3. 写路径走 `writeTextAtomic()`（原子替换 + Windows EBUSY 重试），严格校验根结构
 *      `{ version: 1, sessions: { ... } }`，结构损坏或读盘失败时中止覆写保护存量数据；
 *   4. 严格容量、TTL 与原型保留键护栏：单会话上限 128 项（删除输入本身不截断）、
 *      总表上限 500 会话、30 天自动淘汰、空记录自动移除。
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

export interface SessionExtGrantView {
  granted: Set<string>;
  off: Set<string>;
  updatedAt: number;
}

export type ExtGrantReadResult =
  | { kind: 'ok'; record: SessionExtGrantView }
  | { kind: 'missing' }
  | { kind: 'error' };

export interface ExtGrantWriteOutcome {
  status: 'ok' | 'noop' | 'error';
  /** 因单会话持久化容量上限被截断、未能写入磁盘的工具名 */
  truncated?: string[];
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
const RESERVED_SESSION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 判断工具全名是否符合持久化命名与长度上限口径（1~128 字符，仅字母/数字/下划线/短横线） */
export function isPersistableExtToolName(name: string): boolean {
  return VALID_TOOL_NAME_RE.test(String(name ?? '').trim());
}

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
  if (!s || s.length > MAX_SESSION_ID_LEN || RESERVED_SESSION_KEYS.has(s)) return '';
  return s;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeToolList(raw: unknown, maxLen = MAX_TOOLS_PER_SESSION): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const name = String(item ?? '').trim();
    if (!VALID_TOOL_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= maxLen) break;
  }
  return out;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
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
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      diagWrite('qqbot-ext-grants', `invalid-root path=${filePath}`);
      return { kind: 'error' };
    }
    if (parsed.version !== 1 || !isPlainObject(parsed.sessions)) {
      diagWrite('qqbot-ext-grants', `invalid-schema path=${filePath} version=${String(parsed.version)}`);
      return { kind: 'error' };
    }
    const map = new Map<string, SessionExtGrantRecord>();
    for (const [sid, rec] of Object.entries(parsed.sessions)) {
      const cleanSid = normalizeSessionId(sid);
      if (!cleanSid || !isPlainObject(rec)) continue;
      map.set(cleanSid, {
        granted: sanitizeToolList(rec.granted),
        off: sanitizeToolList(rec.off),
        updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now(),
      });
    }
    return { kind: 'ok', sessions: pruneAndClone(map), stamp: stampOf(filePath) };
  } catch (err) {
    diagWrite('qqbot-ext-grants', `parse-error path=${filePath} err=${err instanceof Error ? err.message : String(err)}`);
    return { kind: 'error' };
  }
}

function loadCachedWithStatus(): { kind: 'ok'; sessions: Map<string, SessionExtGrantRecord> } | { kind: 'error' } {
  const filePath = resolveStorePath();
  const stamp = stampOf(filePath);
  if (cachedSessions && cachedPath === filePath && cachedStamp === stamp) {
    return { kind: 'ok', sessions: cachedSessions };
  }
  const disk = readDisk(filePath);
  if (disk.kind === 'error') {
    return { kind: 'error' };
  }
  cachedPath = filePath;
  cachedStamp = disk.kind === 'ok' ? disk.stamp : '';
  cachedSessions = disk.sessions;
  return { kind: 'ok', sessions: cachedSessions };
}

function serializeSessionsObject(map: Map<string, SessionExtGrantRecord>): Record<string, SessionExtGrantRecord> {
  const out = Object.create(null) as Record<string, SessionExtGrantRecord>;
  for (const [sid, rec] of map.entries()) {
    if (!normalizeSessionId(sid)) continue;
    out[sid] = rec;
  }
  return out;
}

function mutateAndSave(
  sessionId: string,
  mutate: (rec: SessionExtGrantRecord, now: number) => { checkTracked?: string[]; trackField?: 'granted' | 'off' },
): ExtGrantWriteOutcome {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { status: 'noop' };
  const filePath = resolveStorePath();
  const disk = readDisk(filePath);
  if (disk.kind === 'error') {
    // 磁盘暂时不可读或结构损坏时中止覆盖写，避免抹掉其余会话的持久化授权
    return { status: 'error' };
  }
  const now = Date.now();
  const map = disk.sessions;
  const prev = map.get(sid);
  const prevGranted = prev ? [...prev.granted] : [];
  const prevOff = prev ? [...prev.off] : [];
  const next: SessionExtGrantRecord = {
    granted: [...prevGranted],
    off: [...prevOff],
    updatedAt: now,
  };
  const info = mutate(next, now);
  next.off = sanitizeToolList(next.off);
  const offSet = new Set(next.off);
  next.granted = sanitizeToolList(next.granted).filter((n) => !offSet.has(n));
  next.updatedAt = now;

  // 检查本次请求追踪的工具是否因单会话上限（128）被静默截断
  let truncated: string[] | undefined;
  if (info.checkTracked?.length && info.trackField) {
    const savedSet = new Set(info.trackField === 'granted' ? next.granted : next.off);
    const dropped = info.checkTracked.filter((n) => !savedSet.has(n));
    if (dropped.length > 0) truncated = dropped;
  }

  const unchanged = sameStringList(prevGranted, next.granted) && sameStringList(prevOff, next.off);
  if (unchanged && !truncated) {
    return { status: 'noop' };
  }

  if (next.granted.length === 0 && next.off.length === 0) {
    map.delete(sid);
  } else {
    map.set(sid, next);
  }
  const pruned = pruneAndClone(map, now);
  const payload: ExtGrantStoreFile = {
    version: 1,
    sessions: serializeSessionsObject(pruned),
  };
  try {
    writeTextAtomic(filePath, JSON.stringify(payload, null, 2));
    cachedPath = filePath;
    cachedStamp = stampOf(filePath);
    cachedSessions = pruned;
    return truncated ? { status: 'ok', truncated } : { status: 'ok' };
  } catch (err) {
    diagWrite('qqbot-ext-grants', `write-error path=${filePath} err=${err instanceof Error ? err.message : String(err)}`);
    return { status: 'error' };
  }
}

/** 带状态读取指定会话的持久化按需授权：严格区分 ok / missing / error */
export function readSessionExtGrants(sessionId: string): ExtGrantReadResult {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { kind: 'missing' };
  const loaded = loadCachedWithStatus();
  if (loaded.kind === 'error') return { kind: 'error' };
  const rec = loaded.sessions.get(sid);
  if (!rec) return { kind: 'missing' };
  if (Date.now() - rec.updatedAt > TTL_MS) return { kind: 'missing' };
  return {
    kind: 'ok',
    record: {
      granted: new Set(rec.granted),
      off: new Set(rec.off),
      updatedAt: rec.updatedAt,
    },
  };
}

/** 读取指定会话的持久化按需授权与关闭列表（不存在或读盘异常时返回 undefined） */
export function getSessionExtGrants(sessionId: string): SessionExtGrantView | undefined {
  const res = readSessionExtGrants(sessionId);
  return res.kind === 'ok' ? res.record : undefined;
}

/** 快速判断某会话是否有跨重启待恢复的显式授权（供非 QQ 会话在 created/claimed 钩子零分配短路） */
export function hasPersistedExtGrants(sessionId: string): boolean {
  const res = readSessionExtGrants(sessionId);
  return res.kind === 'ok' && res.record.granted.size > 0;
}

/** 记录 `gain_qq_tools.enable`：加入 granted、移出 off 并原子落盘 */
export function recordSessionExtEnable(sessionId: string, fullNames: readonly string[]): ExtGrantWriteOutcome {
  const clean = sanitizeToolList([...fullNames], Number.POSITIVE_INFINITY);
  if (!clean.length) return { status: 'noop' };
  return mutateAndSave(sessionId, (rec) => {
    const offSet = new Set(rec.off);
    const grantedSet = new Set(rec.granted);
    for (const name of clean) {
      offSet.delete(name);
      grantedSet.add(name);
    }
    rec.off = [...offSet];
    rec.granted = [...grantedSet];
    return { checkTracked: clean, trackField: 'granted' };
  });
}

/**
 * 记录 `gain_qq_tools.disable`：
 * - 从 `granted` 移除指定工具（输入列表不截断，只做名称校验与去重）；
 * - 仅对 `addOff`（例如本实例自动附带的 `ownSuffix` 工具）写入 `off`，普通外部工具撤回后不留冗余墓碑。
 */
export function recordSessionExtDisable(
  sessionId: string,
  opts: {
    removeGranted?: readonly string[];
    clearAllGranted?: boolean;
    addOff?: readonly string[];
  },
): ExtGrantWriteOutcome {
  const removeSet = new Set(sanitizeToolList([...(opts.removeGranted ?? [])], Number.POSITIVE_INFINITY));
  const addOff = sanitizeToolList([...(opts.addOff ?? [])], Number.POSITIVE_INFINITY);
  if (!opts.clearAllGranted && removeSet.size === 0 && addOff.length === 0) return { status: 'noop' };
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
    return addOff.length > 0 ? { checkTracked: addOff, trackField: 'off' } : {};
  });
}

/** 单测专用：重定向存储路径并清空内存缓存（传 null/undefined 恢复默认路径） */
export function resetExtGrantStoreForTest(filePath?: string | null): void {
  testOverridePath = filePath ? String(filePath) : null;
  cachedPath = '';
  cachedStamp = '';
  cachedSessions = null;
}
