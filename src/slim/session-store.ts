/**
 * 需求 A · POC：工具精简的「会话级持久化锁定」。
 *
 * 为什么不能用内存 WeakSet（反重力 Major 1 实锤）：
 *   - 空闲回收（idle evictor）会 `handle.dispose()` 释放 agentCtx；下次消息走 `agents.resume`，拿到的是新 ctx
 *   - DSH / 插件重启后同样全是新 ctx
 *   ⇒ 进程内 WeakSet 只分得清「本次进程刚建」vs「本次进程恢复」，
 *     分不清「已经按精简版跑过的会话」vs「从未精简的老会话」。
 *   后果：新会话被回收/重启后 resume ⇒ 不挂精简 ⇒ 工具表从精简版 read 退回宿主原版 read
 *         ⇒ 同名工具 Schema 文本变化 ⇒ `redeclared = true` ⇒ **反向再把整条 KV 前缀缓存打穿一次**，
 *         而且该会话从此永久失去精简。
 *
 * 所以：新建会话（且开关开着）时把 sessionId 落盘记一笔；
 *       resume 时按记录续挂（哪怕开关后来关了也续挂 —— 保住缓存一致性）；
 *       没记录的老会话不动（它的缓存本来就是原版 schema 建的）。
 *
 * 文件：`{dataRoot}/.qqbot/tool-slim-sessions.json`
 *   { "<sessionId>": { "at": 1730000000000 }, ... }
 *
 * 写盘：临时文件 + 原子替换；任何失败都吞掉（插件坏了不能连累聊天）。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface SlimSessionRecord { at: number }
export type SlimSessionTable = Record<string, SlimSessionRecord>;

/** `{dataRoot}/.qqbot/tool-slim-sessions.json` */
export function slimSessionFile(dataRoot: string): string {
  return join(dataRoot, '.qqbot', 'tool-slim-sessions.json');
}

export type SlimReadResult =
  | { status: 'ok'; data: SlimSessionTable }
  | { status: 'missing' }
  | { status: 'error' };

/**
 * 三态读取（★ 复审修：不能把 I/O 失败和「文件不存在」混成 {}）：
 *   - ok      → 有内容
 *   - missing → ENOENT：允许从空表建档
 *   - error   → EACCES / EBUSY / EIO / JSON 损坏：**绝不能覆写**（否则其他会话的标记会被抹光）
 */
export function readSlimSessionFile(file: string): SlimReadResult {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'error' };
    const out: SlimSessionTable = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key) continue;
      const at = (value as { at?: unknown } | null)?.at;
      out[key] = { at: typeof at === 'number' && Number.isFinite(at) ? at : 0 };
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

/**
 * 记一笔（原子写；失败静默返回 false，调用方决定要不要打日志）。
 * ★ 复审修（CodeRabbit + 反重力 Major）：读失败 ≠ 空表 ——
 *   只有 ENOENT 才允许从空表建档；EACCES / EBUSY / EIO / 文件损坏一律拒写，保留原文件。
 */
export function markSlimSession(file: string, sessionId: string): boolean {
  if (!sessionId) return false;
  const r = readSlimSessionFile(file);
  if (r.status === 'error') return false;
  const table: SlimSessionTable = r.status === 'ok' ? { ...r.data } : {};
  table[sessionId] = { at: Date.now() };
  // ★ 复审修：tmp 文件名带 randomUUID（同毫秒并发建会话时不会撞名）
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