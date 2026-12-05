/**
 * turn-activity.ts — 「回合进行中」标记的唯一读写口径
 * （2026-12-06 移植自 fork `sterraMind/dsh-qqbot@958c8d3`，按本项目情况调整阈值）
 *
 * 为什么要有这个文件：
 *   `record.turnActive` 原来只有 outbound 的 `turn/end` 会置回 false。一旦某个回合的
 *   `turn/end` 丢了，这个标记就永远是真 —— 最典型的丢法：回合还没跑完就 `/new` fork，
 *   旧档 sessionId 被换掉，旧档的 `turn/end` 到达时 `findBySessionId` 查不到记录、
 *   整条被丢弃。之后每条入站都被当成「插话」塞进 next-step（不唤醒、不产生新回合），
 *   debounce 也一直判忙 ⇒ **该会话彻底哑掉，只有重启才恢复**。
 *
 * 所以把读写收到一处，并提供三件事：
 *   1. `markTurnActive` / `clearTurnActive` —— 带时间戳的置位与复位；
 *   2. `resetTurnState` —— 换代（`/new`、fork）时把整组「回合内」字段一次清干净；
 *   3. `isTurnStale` / `healStuckTurn` —— 超时自愈。
 */
import type { SessionRecord } from './types.js';

/**
 * 回合多久没有任何**新的置位**就算卡死。
 *
 * ⚠️ 这里与上游 fork 的 5 分钟**故意不同**：本项目回合里可能有长工具（浏览器 / `pyenv_install` /
 *    子代理 / 长 pwsh），`tool/call` → `tool/result` 之间可能几十分钟、期间没有任何事件去刷新
 *    时间戳。阈值太小会把「正在跑的长回合」误判成卡死 ⇒ 复位后新消息从 `inject(next-step)`
 *    变成 `followup(next-turn)` ⇒ **正在跑的那一轮看不到插话**（交互退步）。
 *    默认 **20 分钟**，可用 `QQBOT_TURN_STALE_MS` 覆盖（下限 60 秒）。
 */
export const TURN_STALE_MS = Math.max(60_000, Number(process.env.QQBOT_TURN_STALE_MS) || 20 * 60_000);

/** 置「回合进行中」，并记下这一次活跃的时刻（卡死判定用） */
export function markTurnActive(record: SessionRecord, now: number = Date.now()): void {
  record.turnActive = true;
  record.turnActiveAt = now;
}

/** 复位「回合进行中」标记与时间戳 */
export function clearTurnActive(record: SessionRecord): void {
  record.turnActive = false;
  record.turnActiveAt = undefined;
}

/**
 * 把一整组「回合内」状态清干净。
 *
 * **换代时必须调用**：新档是全新的会话，不该继承旧档的回合标记、输入来源、
 * 插话计数与回合起点（否则 `/new` 之后新会话一出生就是"忙"的）。
 */
export function resetTurnState(record: SessionRecord): void {
  clearTurnActive(record);
  record.turnOrigin = undefined;
  record.interjectLifted = false;
  record.interjectSeq = 0;
  record.turnStartAt = undefined;
}

/**
 * 标记为活跃、但已经超过 `staleMs` 没有任何新的置位 ⇒ 视为卡死。
 * 没有时间戳的（老记录 / 非入站路径置的位）**不算**卡死 —— 没有依据就不乱清。
 */
export function isTurnStale(
  record: SessionRecord,
  now: number = Date.now(),
  staleMs: number = TURN_STALE_MS,
): boolean {
  if (record.turnActive !== true) return false;
  const at = record.turnActiveAt;
  if (typeof at !== 'number') return false;
  return now - at > staleMs;
}

/**
 * 判忙 / 派发之前调它：卡死就地复位。
 * @returns 刚才是不是清掉了一个卡死的标记（调用方据此留痕，别静默）
 */
export function healStuckTurn(
  record: SessionRecord,
  now: number = Date.now(),
  staleMs: number = TURN_STALE_MS,
): boolean {
  if (!isTurnStale(record, now, staleMs)) return false;
  resetTurnState(record);
  return true;
}
