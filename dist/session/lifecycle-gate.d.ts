/**
 * 会话生命周期门闩（借鉴 `@deepseek-ai/dsh-im` 的 generation + retired 集合设计）
 *
 * 设计红线（防重入死锁）：
 * 1. `withMutationLock(key, fn)` **只允许包裹极短的会话状态变更临界区**
 *    （写入/删除 sessions Map、推进代次、标记 retired），严禁包裹慢速异步
 *    （`flush` 附件下载、价值评分、`onWake`、模型网络调用），也严禁嵌套调用自身；
 * 2. 长流程（`debounce.flush`、`handleInbound`、`pending-silent` 归还）完全不持锁，
 *    采用**乐观代次校验（`resetGen`）+ 已退役会话集合（`retiredSessionIds`）**，
 *    在取会话前与最终提交收件箱前做 O(1) 同步核验，结构性杜绝换档串场且零死锁风险。
 */
export declare class SessionLifecycleGate {
    private readonly resetGenByKey;
    private readonly retiredIds;
    private readonly mutationChains;
    private readonly maxRetired;
    constructor(opts?: {
        maxRetired?: number;
    });
    /** 读取当前会话键的换档/重置代次（O(1) 同步无锁） */
    getResetGen(sessionKey: string): number;
    /** 推进换档/重置代次，并可选将旧 sessionId 标记为已退役 */
    bumpResetGen(sessionKey: string, retiredSessionId?: string): number;
    /** 将已被换档/重置替代的旧 sessionId 加入退役集合（有界 FIFO 淘汰防泄漏） */
    retireSessionId(sessionId: string): void;
    /** 判断某个 sessionId 是否已被换档/重置退役 */
    isRetired(sessionId: string | undefined): boolean;
    /**
     * 乐观并发校验：确认自 `expectedGen` 以来未发生换档/重置，且目标 `sessionId` 未退役。
     * 供 `debounce.flush()`、`handleInbound()` 等长流程在提交前做 O(1) 校验。
     */
    isCurrent(sessionKey: string, expectedGen: number, sessionId?: string): boolean;
    /**
     * 按会话键串行化**短临界区**状态变更（绝不包裹慢速外部 I/O 或嵌套自身）。
     */
    withMutationLock<T>(sessionKey: string, fn: () => Promise<T> | T): Promise<T>;
    /** 清空所有内存状态（插件卸载/测试清理） */
    clear(): void;
}
//# sourceMappingURL=lifecycle-gate.d.ts.map