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
 * 文件：`{dataRoot}/.qqbot/tool-slim-sessions.json`
 *   { "<sessionId>": { "tone": "cute", "toneScope": "guidance", "injectBaseTone": true, "createdAt": ... } }
 * 兼容 POC 的旧记录：`{ "at": 173... }` ⇒ 视作 minimal / guidance / injectBaseTone:true。
 *
 * 三态读：只有 ENOENT 才可按空表建档；EACCES / EBUSY / EIO / JSON 损坏 ⇒ 拒写（否则会把别的会话抹光）。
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
  return { tone, toneScope, injectBaseTone: o.injectBaseTone !== false, createdAt };
}

/** `{dataRoot}/.qqbot/tool-slim-sessions.json` */
export function slimSessionFile(dataRoot: string): string {
  return join(dataRoot, '.qqbot', 'tool-slim-sessions.json');
}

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
    const out: SlimSessionTable = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key) continue;
      const b = normBinding(value);
      if (b) out[key] = b;
    }
    return { status: 'ok', data: out };
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error' };
  }
}

/** 读表（失败 / 损坏 ⇒ 空表：宁可不挂，也不误挂） */
export function readSlimSessions(file: string): SlimSessionTable {
  const r = readSlimSessionFile(file);
  return r.status === 'ok' ? r.data : {};
}

/** 该会话是否「建档时已启用精简」（自有属性判断，防原型名） */
export function isSlimSession(file: string, sessionId: string): boolean {
  if (!sessionId) return false;
  return Object.prototype.hasOwnProperty.call(readSlimSessions(file), sessionId);
}

/** 取该会话的建档快照（没有 ⇒ undefined） */
export function getSlimBinding(file: string, sessionId: string): SlimBinding | undefined {
  if (!sessionId) return undefined;
  const table = readSlimSessions(file);
  return Object.prototype.hasOwnProperty.call(table, sessionId) ? table[sessionId] : undefined;
}

/**
 * 记一笔（原子写；失败静默返回 false，调用方决定要不要打日志）。
 * ★ 读失败 ≠ 空表 —— 只有 ENOENT 才允许从空表建档；EACCES / EBUSY / EIO / 文件损坏一律拒写。
 */
export function markSlimSession(
  file: string,
  sessionId: string,
  binding?: { tone?: SlimTone; toneScope?: SlimToneScope; injectBaseTone?: boolean },
): boolean {
  if (!sessionId) return false;
  const r = readSlimSessionFile(file);
  if (r.status === 'error') return false;
  const table: SlimSessionTable = r.status === 'ok' ? { ...r.data } : {};
  table[sessionId] = {
    tone: binding?.tone ?? 'minimal',
    toneScope: binding?.toneScope === 'full' ? 'full' : 'guidance',
    injectBaseTone: binding?.injectBaseTone !== false,
    createdAt: Date.now(),
  };
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(table, null, 2), 'utf8');
    renameSync(tmp, file);
    return true;
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return false;
  }
}
