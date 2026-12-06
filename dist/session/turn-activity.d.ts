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
export declare const TURN_STALE_MS: number;
/** 置「回合进行中」。`refresh=false` 用于"插话"—— 只保持忙标记，**不**刷新时间戳（见下）。 */
export declare function markTurnActive(record: SessionRecord, now?: number, opts?: {
    refresh?: boolean;
}): void;
/**
 * 同步调用 `agent.followup(...)` 发车时调用：同时置 `turnActive` 与 `turnDispatched = true`。
 * 与 `markTurnActive`（入站预占位）分离，确保后台唤醒只认宿主已真实发车的回合。
 */
export declare function markTurnDispatched(record: SessionRecord, now?: number, opts?: {
    refresh?: boolean;
}): void;
/**
 * 宿主**有进展**（`assistant/*`、`tool/*` 事件）—— 刷新 `turnProgressAt`，并确认宿主正在运行回合。
 * 长工具期间靠它把"卡死"的时间线往后推，避免把"正在跑的长回合"误判成卡死。
 */
export declare function noteTurnProgress(record: SessionRecord, now?: number): void;
/** 复位「回合进行中」标记、发车标记、两个时间戳与当前回合权限发起者（严格 fail-closed，不搞影子队列猜顺序） */
export declare function clearTurnActive(record: SessionRecord): void;
/**
 * 把一整组「回合内」状态清干净。
 *
 * **换代时必须调用**：新档是全新的会话，不该继承旧档的回合标记、输入来源、
 * 插话计数与回合起点（否则 `/new` 之后新会话一出生就是"忙"的）。
 *
 * ⚠️ `keepOrigin` 的用途（2026-12-06 · 审查 S-d）：`turnOrigin` / `interjectLifted` / `turnStartAt`
 *   描述的是「**本回合**从哪来 / 有没有解除静默 / 什么时候开始的」。如果哪天真出现
 *   「活回合中途 fork」，把它们一起清掉会让 `outbound.send()` 的 `qqActiveThisTurn` 变 false
 *   ⇒ 勾了 `webTurnSilent` 的用户会**吞掉该回合此后的正文**。
 *   今天所有 fork 入口（`/new`·`/bot-new`·`/model`·卡片回调·cwd 迁移）都**不在活回合内**，
 *   所以打不到；换代处传 `{ keepOrigin: true }` 纯属给未来上保险 ——
 *   真要全量清（确认不在回合内）时不传即可。
 */
export declare function resetTurnState(record: SessionRecord, opts?: {
    keepOrigin?: boolean;
}): void;
/**
 * 标记为活跃、但**宿主已经很久没有任何进展** ⇒ 视为卡死。
 *
 * 判据取 `max(turnActiveAt, turnProgressAt)`：
 *   · 长工具期间 `tool/call` → `tool/result` 会刷新 `turnProgressAt` ⇒ 不误判（不会打断插话）；
 *   · `turn/end` 丢了之后，用户再怎么发消息也只在"插话"路径、不刷新任何时间戳 ⇒ 超时能自愈。
 * 两个时间戳都没有的老记录**不算**卡死 —— 没有依据就不乱清。
 */
export declare function isTurnStale(record: SessionRecord, now?: number, staleMs?: number): boolean;
/**
 * 判忙 / 派发之前调它：卡死就地复位。
 *
 * ⚠️ 用 `keepOrigin`：`turnOrigin` / `interjectLifted` / `turnStartAt` 描述的是「本回合从哪来」，
 *   与"忙不忙"无关。全量清会让 `outbound.send()` 的 `qqActiveThisTurn` 变 false ⇒
 *   勾了 `webTurnSilent` 的用户会吞掉该回合此后的正文（CodeRabbit 抓到的）。
 * @returns 刚才是不是清掉了一个卡死的标记（调用方据此留痕，别静默）
 */
export declare function healStuckTurn(record: SessionRecord, now?: number, staleMs?: number): boolean;
//# sourceMappingURL=turn-activity.d.ts.map