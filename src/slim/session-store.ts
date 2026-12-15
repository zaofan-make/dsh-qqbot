/**
 * 需求 A 正式版：工具精简的「会话级持久化锁定」—— 按 sessionId 记该会话建档时的精简快照。
 *
 * 为什么不能只靠内存 WeakSet（反重力 Major 1 实锤）：
 *   - 空闲回收（idle evictor）会 `handle.dispose()` 释放 agentCtx；下次消息走 `agents.resume`，拿到的是新 ctx
 *   - DSH / 插件重启后同样全是新 ctx
 *   ⇒ 只分得清「本次进程刚建」vs「本次进程恢复」，分不清「已经按精简版跑过的会话」vs「从未精简的老会话」。
 *   后果：新会话被回收/重启后 resume ⇒ 不挂精简 ⇒ 工具表退回原版 ⇒ `redeclared = true` ⇒ 反向打穿 KV 前缀缓存。
 *
 * 所以：新建会话（建档成功）时把 sessionId → 建档快照（tone / toneScope / injectBaseTone）落盘记一笔；
 *       resume 时按记录续挂（即使全局改了性格 / 关了开关，也按当年的快照续 —— 保缓存一致）；
 *       没记录的老会话不动。
 *
 * 文件（复审 Major 3 修：按实例分文件，多账号共用 dataRoot 不再互相覆盖 / 并发 rename EBUSY）：
 *   `{dataRoot}/.qqbot/tool-slim-sessions/<safeId>.json`（id = appId || ns）
 *   读不到时可回退老单文件 `{dataRoot}/.qqbot/tool-slim-sessions.json`（POC 时代记录，兼容）
 *   { "<sessionId>": { "tone": "cute", "toneScope": "guidance", "injectBaseTone": true, "createdAt": ... } }
 *   兼容 POC 的旧记录：`{ "at": 173... }` ⇒ 视作 minimal / guidance / injectBaseTone:true。
 *
 * 三态读：只有 ENOENT 才可按空表建档；EACCES / EBUSY / EIO / JSON 损坏 ⇒ 拒写（否则会把别的会话抹光）。
 * 不按时间淘汰（复审 CodeRabbit）：每条记录才 ~110 字节，绝不为了瘦身删掉仍可恢复会话的快照。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SlimTone, SlimToneScope } from './types.js';

export interface SlimBinding {
  tone: SlimTone;
  toneScope: SlimToneScope;
  injectBaseTone: boolean;
  createdAt: number;
  /** 建档时的 QQ 会话 key（供 resumeHostAgent 在「被 /new 替换掉的历史随机会话」上还原预设） */
  sessionKey?: string;
}
export type SlimSessionTable = Record<string, SlimBinding>;

const TONES: readonly string[] = ['minimal', 'cute', 'tsundere', 'butler', 'lazy', 'queen'];

function normBinding(v: unknown): SlimBinding | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const createdAt = typeof o.createdAt === 'number' && Number.isFinite(o.createdAt)
    ? o.createdAt
    : (typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : 0);
  // 旧 POC 记录只有 { at } ⇒ 默认 minimal/guidance/injectBaseTone
  const tone: SlimTone = typeof o.tone === 'string' && TONES.includes(o.tone) ? (o.tone as SlimTone) : 'minimal';
  const toneScope: SlimToneScope = o.toneScope === 'full' ? 'full' : 'guidance';
  const sessionKey = typeof o.sessionKey === 'string' && o.sessionKey ? o.sessionKey : undefined;
  return { tone, toneScope, injectBaseTone: o.injectBaseTone !== false, createdAt, ...(sessionKey ? { sessionKey } : {}) };
}

/** 按实例分文件：`{dataRoot}/.qqbot/tool-slim-sessions/<safeId>.json`（id 空 ⇒ 退回老单文件，兼容） */
export function slimSessionFile(dataRoot: string, inst?: { appId?: string; ns?: string }): string {
  const id = String(inst?.appId || '').trim() || String(inst?.ns || '').trim();
  if (!id) return join(dataRoot, '.qqbot', 'tool-slim-sessions.json');
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_');
  return join(dataRoot, '.qqbot', 'tool-slim-sessions', `${safe}.json`);
}

/** POC 时代的单文件路径（只读回退用） */
export function slimLegacySessionFile(dataRoot: string): string {
  return join(dataRoot, '.qqbot', 'tool-slim-sessions.json');
}

/** 进程内缓存（按文件路径分桶）：瞬时 EBUSY / EACCES 时兜底 —— 读失败不等于「没记录」。 */
const tableCache = new Map<string, SlimSessionTable>();

export type SlimBindingRead =
  | { status: 'ok'; data: SlimSessionTable }
  | { status: 'missing' }
  | { status: 'error' };

/**
 * 三态读取（★ 复审修：不能把 I/O 失败和「文件不存在」混成 {}）：
 *   - ok      → 有内容
 *   - missing → ENOENT：允许从空表建档
 *   - error   → EACCES / EBUSY / EIO / JSON 损坏：**绝不能覆写**（否则其他会话的标记会被抹光）
 */
export function readSlimSessionFile(file: string): SlimBindingRead {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'error' };
    const out: SlimSessionTable = Object.create(null) as SlimSessionTable;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key) continue;
      const b = normBinding(value);
      if (b) out[key] = b;
    }
    tableCache.set(file, out);
    return { status: 'ok', data: out };
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error' };
  }
}

/** 读表（失败 / 损坏 ⇒ 空表：宁可不挂，也不误挂） */
export function readSlimSessions(file: string): SlimSessionTable {
  const r = readSlimSessionFile(file);
  return r.status === 'ok' ? r.data : (Object.create(null) as SlimSessionTable);
}

export type SlimBindingLookup =
  | { status: 'found'; binding: SlimBinding }
  | { status: 'missing' }
  | { status: 'error' };

/**
 * 三态查某会话的建档快照（★ 复审修 CodeRabbit）：区分「没有记录」与「读取失败」。
 * - found   → 找到（新文件 → 老单文件 legacy → 内存缓存 兜底）
 * - missing → 确实没有（老会话）
 * - error   → 读失败且缓存也没有（调用方应 warn，但为了不连累 QQ 聊天仍安全降级）
 */
export function readSlimBinding(file: string, sessionId: string, legacyFile?: string): SlimBindingLookup {
  if (!sessionId) return { status: 'missing' };
  const r = readSlimSessionFile(file);
  if (r.status === 'ok') {
    if (Object.prototype.hasOwnProperty.call(r.data, sessionId)) return { status: 'found', binding: r.data[sessionId] as SlimBinding };
  } else if (r.status === 'error') {
    const cached = tableCache.get(file);
    if (cached && Object.prototype.hasOwnProperty.call(cached, sessionId)) return { status: 'found', binding: cached[sessionId] as SlimBinding };
  }
  let legacyErr = false;
  if (legacyFile && legacyFile !== file) {
    const lr = readSlimSessionFile(legacyFile);
    if (lr.status === 'ok') {
      if (Object.prototype.hasOwnProperty.call(lr.data, sessionId)) return { status: 'found', binding: lr.data[sessionId] as SlimBinding };
    } else if (lr.status === 'error') {
      legacyErr = true;
      const lc = tableCache.get(legacyFile);
      if (lc && Object.prototype.hasOwnProperty.call(lc, sessionId)) return { status: 'found', binding: lc[sessionId] as SlimBinding };
    }
  }
  return (r.status === 'error' || legacyErr) ? { status: 'error' } : { status: 'missing' };
}

/** 该会话是否「建档时已启用精简」（自有属性判断，防原型名） */
export function isSlimSession(file: string, sessionId: string): boolean {
  if (!sessionId) return false;
  return Object.prototype.hasOwnProperty.call(readSlimSessions(file), sessionId);
}

/** 取该会话的建档快照（没有 ⇒ undefined）。传 legacyFile 时新文件没命中回退查老单文件。 */
export function getSlimBinding(file: string, sessionId: string, legacyFile?: string): SlimBinding | undefined {
  if (!sessionId) return undefined;
  const table = readSlimSessions(file);
  if (Object.prototype.hasOwnProperty.call(table, sessionId)) return table[sessionId];
  if (legacyFile && legacyFile !== file) {
    const legacy = readSlimSessions(legacyFile);
    if (Object.prototype.hasOwnProperty.call(legacy, sessionId)) return legacy[sessionId];
  }
  return undefined;
}

/**
 * 记一笔（原子写；失败静默返回 false，调用方决定要不要打日志）。
 * ★ 读失败 ≠ 空表 —— 只有 ENOENT 才允许从空表建档；EACCES / EBUSY / EIO / 文件损坏一律拒写。
 */
export function markSlimSession(
  file: string,
  sessionId: string,
  binding?: { tone?: SlimTone; toneScope?: SlimToneScope; injectBaseTone?: boolean; sessionKey?: string },
): boolean {
  if (!sessionId) return false;
  const r = readSlimSessionFile(file);
  if (r.status === 'error') return false;
  const table: SlimSessionTable = Object.assign(Object.create(null), r.status === 'ok' ? r.data : {});
  table[sessionId] = {
    tone: binding?.tone ?? 'minimal',
    toneScope: binding?.toneScope === 'full' ? 'full' : 'guidance',
    injectBaseTone: binding?.injectBaseTone !== false,
    createdAt: Date.now(),
    ...(binding?.sessionKey ? { sessionKey: binding.sessionKey } : {}),
  };
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(table, null, 2), 'utf8');
    renameSync(tmp, file);
    tableCache.set(file, table); // ★ 复审修：写盘成功后同步刷新进程内缓存（EBUSY 兜底才有这一条）
    return true;
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return false;
  }
}
