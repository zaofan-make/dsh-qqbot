/**
 * 启动期 hold() / release() 闸门（借鉴 `@deepseek-ai/dsh-im` 启动防抢跑设计）
 *
 * 职责与硬约束：
 * 1. 宿主重启期间等待 Cordis Loader 完成插件/工具/扩展组装后再放行普通入站消息，
 *    避免抢跑建出缺工具、缺扩展的半成品会话；
 * 2. 仅作用于普通入站消息，**绝不阻塞**按钮/卡片等短超时交互回调（由调用方检查 `isHolding` 并秒回 Toast）；
 * 3. 有界排队（默认上限 50 条）+ 超时兜底自动放行（默认 15s）+ `dispose()` 立即清空释放等待方，
 *    绝不造成内存泄漏或卸载挂死。
 */
export class StartupHoldGate {
    maxQueued;
    maxWaitMs;
    onWarn;
    holding = false;
    disposed = false;
    waiters = [];
    fallbackTimer;
    macroTimer;
    constructor(opts = {}) {
        this.maxQueued = Math.max(1, opts.maxQueued ?? 50);
        this.maxWaitMs = Math.max(50, opts.maxWaitMs ?? 15_000);
        this.onWarn = opts.onWarn;
    }
    get isHolding() {
        return this.holding && !this.disposed;
    }
    get pendingCount() {
        return this.waiters.length;
    }
    /** 进入暂存状态（幂等；已释放/已销毁时忽略） */
    hold() {
        if (this.disposed || this.holding)
            return;
        this.holding = true;
        this.clearTimers();
        this.fallbackTimer = setTimeout(() => {
            if (!this.holding || this.disposed)
                return;
            this.onWarn?.(`[startup-gate] 等待宿主组装超过 ${this.maxWaitMs}ms，已自动放行（暂存 ${this.waiters.length} 条入站消息）`);
            this.release();
        }, this.maxWaitMs);
        this.fallbackTimer.unref?.();
    }
    /** 绑定 Cordis loader.await()：组装完成后在下一个宏任务放行（无 loader 时不阻塞） */
    armWithLoader(loader, onSettled) {
        if (this.disposed)
            return;
        if (!loader || typeof loader.await !== 'function') {
            // 无 loader 环境（如独立单测或手工组装）直接放行，避免引入额外延迟
            this.release();
            onSettled?.();
            return;
        }
        this.hold();
        const finish = () => {
            if (this.disposed)
                return;
            // 先执行外部回调（如 rePrepend 置顶），再于宏任务放行队列，确保所有嵌套 inject 就绪
            try {
                onSettled?.();
            }
            catch { /* ignore */ }
            if (this.macroTimer)
                clearTimeout(this.macroTimer);
            this.macroTimer = setTimeout(() => {
                this.macroTimer = undefined;
                this.release();
            }, 0);
            this.macroTimer.unref?.();
        };
        void loader.await().then(finish, finish);
    }
    /**
     * 普通入站消息等待闸门放行。
     * - 未处于 hold 状态：立即返回 `'released'`（零异步开销）
     * - 处于 hold 状态：排队等待；若超出 `maxQueued`，淘汰最早一条并返回 `'overflow'`
     * - `dispose()` 时全部立即返回 `'disposed'`
     */
    waitForRelease() {
        if (this.disposed)
            return Promise.resolve('disposed');
        if (!this.holding)
            return Promise.resolve('released');
        return new Promise((resolve) => {
            if (this.waiters.length >= this.maxQueued) {
                const evicted = this.waiters.shift();
                evicted?.resolve('overflow');
                this.onWarn?.(`[startup-gate] 启动暂存队列已满（上限 ${this.maxQueued}），已丢弃最早一条待派发消息`);
            }
            this.waiters.push({ resolve });
        });
    }
    /** 按到达顺序释放全部暂存消息 */
    release() {
        this.clearTimers();
        if (!this.holding)
            return;
        this.holding = false;
        const list = this.waiters;
        this.waiters = [];
        for (const w of list) {
            w.resolve('released');
        }
    }
    /** 插件卸载时立即清空等待队列并释放定时器 */
    dispose() {
        this.disposed = true;
        this.holding = false;
        this.clearTimers();
        const list = this.waiters;
        this.waiters = [];
        for (const w of list) {
            w.resolve('disposed');
        }
    }
    clearTimers() {
        if (this.fallbackTimer !== undefined) {
            clearTimeout(this.fallbackTimer);
            this.fallbackTimer = undefined;
        }
        if (this.macroTimer !== undefined) {
            clearTimeout(this.macroTimer);
            this.macroTimer = undefined;
        }
    }
}
//# sourceMappingURL=startup-gate.js.map