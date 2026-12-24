/**
 * 会话生命周期门闩（借鉴 `@deepseek-ai/dsh-im` 的 generation + retired 集合设计）
 *
 * 采用无锁乐观并发校验（单调 `resetGen` + 有界 `retiredSessionIds`）：
 * - 长流程（`debounce.flush`、`handleInbound`、`pending-silent` 归还）不持有任何跨异步锁，彻底规避嵌套重入死锁；
 * - 会话换档/重置时同步推进 `resetGen` 并将旧 `sessionId` 标为退役，写入端在提交前做 O(1) 同步核验，阻断旧档迟到写入。
 */
const DEFAULT_MAX_RETIRED = 2000;
export class SessionLifecycleGate {
    resetGenByKey = new Map();
    retiredIds = new Set();
    maxRetired;
    constructor(opts = {}) {
        this.maxRetired = Math.max(50, opts.maxRetired ?? DEFAULT_MAX_RETIRED);
    }
    /** 读取当前会话键的换档/重置代次（O(1) 同步无锁） */
    getResetGen(sessionKey) {
        return this.resetGenByKey.get(sessionKey) ?? 0;
    }
    /** 推进换档/重置代次，并可选将旧 sessionId 标记为已退役 */
    bumpResetGen(sessionKey, retiredSessionId) {
        const next = (this.resetGenByKey.get(sessionKey) ?? 0) + 1;
        this.resetGenByKey.set(sessionKey, next);
        if (retiredSessionId) {
            this.retireSessionId(retiredSessionId);
        }
        return next;
    }
    /** 将已被换档/重置替代的旧 sessionId 加入退役集合（有界 FIFO 淘汰防泄漏） */
    retireSessionId(sessionId) {
        const id = String(sessionId ?? '').trim();
        if (!id)
            return;
        if (this.retiredIds.has(id))
            return;
        if (this.retiredIds.size >= this.maxRetired) {
            const oldest = this.retiredIds.values().next().value;
            if (oldest !== undefined)
                this.retiredIds.delete(oldest);
        }
        this.retiredIds.add(id);
    }
    /** 判断某个 sessionId 是否已被换档/重置退役 */
    isRetired(sessionId) {
        const id = String(sessionId ?? '').trim();
        return id ? this.retiredIds.has(id) : false;
    }
    /**
     * 乐观并发校验：确认自 `expectedGen` 以来未发生换档/重置，且目标 `sessionId` 未退役。
     * 供 `debounce.flush()`、`handleInbound()` 等长流程在提交前做 O(1) 校验。
     */
    isCurrent(sessionKey, expectedGen, sessionId) {
        if (this.getResetGen(sessionKey) !== expectedGen)
            return false;
        if (sessionId && this.isRetired(sessionId))
            return false;
        return true;
    }
    /** 清空所有内存状态（插件卸载/测试清理） */
    clear() {
        this.resetGenByKey.clear();
        this.retiredIds.clear();
    }
}
//# sourceMappingURL=lifecycle-gate.js.map