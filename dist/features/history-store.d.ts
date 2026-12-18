/**
 * 群历史存储共享模块
 *
 * historyBuffer 中间件需要一个跨调用可访问的 HistoryStore 实例，
 * 以便在回复完成后按已消费快照原子移除群历史（保留下载/派发期间新到达的消息）。
 * 对齐 openclaw-qqbot 的 features/history-store。
 */
import type { HistoryStore } from '@tencent-connect/qqbot-nodejs';
/** 获取历史存储。带 appId → 按实例(账号)独立 store; 无参 → 共享单例(兼容旧调用)。 */
export declare function getHistoryStore(appId?: string): HistoryStore;
/** 用 appId 前缀隔离群历史（单账号下等价于 groupOpenid，保留多账号扩展） */
export declare function historyGroupKey(appId: string, groupId: string): string;
/** 清空群历史（回复后调用，避免下次 @ 时重复组包） */
export declare function clearGroupHistory(appId: string, groupId: string): void;
/**
 * 同步原子按快照已消费的 messageId 列表清理群历史（保留快照之后新到达的群消息，2026-12-18 PR #155 复审）。
 * 未传入有效 consumedIds（如定时任务/面板任务等不经过群历史缓冲的伪造消息）时直接跳过，绝不清空整群历史。
 */
export declare function consumeGroupHistory(appId: string, groupId: string, consumedIds?: readonly string[]): void;
//# sourceMappingURL=history-store.d.ts.map