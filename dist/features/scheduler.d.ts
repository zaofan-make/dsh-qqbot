import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import type { SessionManager } from '../session/index.js';
/** 每日定时任务默认补发宽限窗口（分钟）：覆盖事件循环卡顿、短重启、笔记本休眠唤醒 */
export declare const DEFAULT_SCHEDULER_CATCH_UP_MIN = 30;
/**
 * 判断每日定时任务在 `now` 时刻是否到期（含宽限补发窗口，不跨午夜）。
 * - `catchUpMin = 0`：退化为严格同分钟匹配。
 * - `catchUpMin = 30`（默认）：只要今天已过设定时刻且距设定时刻 <= 30 分钟即视为到期。
 * - 跨午夜（例如 23:55 设定的任务在次日 00:05）：`elapsedMin < 0`，不补发昨天任务。
 */
export declare function isDailyTaskDue(taskTime: string | undefined, now: Date, catchUpMin?: number): boolean;
/**
 * 查询定时任务目标是否已退群/删好友或关闭主动消息（源自 chat-ledger 生命周期事件）。
 */
export declare function shouldSkipScheduledTarget(dataDir: string, scope: 'group' | 'c2c', targetId: string): {
    skip: boolean;
    reason?: string;
};
/**
 * 启动定时调度器。返回 stop()：停止轮询并落盘。
 * config 为 live 对象引用(schedule.targets 现读, Web 设置热更新即时生效)。
 */
export declare function startScheduler(manager: SessionManager, config: ImQQBotConfig, logger: Logger): () => void;
//# sourceMappingURL=scheduler.d.ts.map