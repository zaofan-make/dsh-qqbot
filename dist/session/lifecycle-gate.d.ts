/**
 * 会话生命周期门闩（借鉴 `@deepseek-ai/dsh-im` 的 generation + retired 集合设计）
 *
 * 采用无锁乐观并发校验（单调 `resetGen` + 有界 `retiredSessionIds`）：
 * - 长流程（`debounce.flush`、`handleInbound`、`pending-silent` 归还）不持有任何跨异步锁，彻底规避嵌套重入死锁；
 * - 会话换档/重置时同步推进 `resetGen` 并将旧 `sessionId` 标为退役，写入端在提交前做 O(1) 同步核验，阻断旧档迟到写入。
 */
export declare class SessionLifecycleGate {
    private readonly resetGenByKey;
    private readonly retiredIds;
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
    /** 清空所有内存状态（插件卸载/测试清理） */
    clear(): void;
}
//# sourceMappingURL=lifecycle-gate.d.ts.map