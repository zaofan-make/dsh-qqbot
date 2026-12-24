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
export interface StartupGateOptions {
    /** 最大暂存等待条数（超限时淘汰最早一条，防止启动卡住时 OOM） */
    maxQueued?: number;
    /** 等待 loader 组装的最大毫秒数（超时后自动放行并记告警） */
    maxWaitMs?: number;
    /** 告警回调（超时或队列溢出时触发） */
    onWarn?: (msg: string) => void;
}
export declare class StartupHoldGate {
    private readonly maxQueued;
    private readonly maxWaitMs;
    private readonly onWarn?;
    private holding;
    private disposed;
    private waiters;
    private fallbackTimer;
    private macroTimer;
    constructor(opts?: StartupGateOptions);
    get isHolding(): boolean;
    get pendingCount(): number;
    /** 进入暂存状态（幂等；已释放/已销毁时忽略） */
    hold(): void;
    /** 绑定 Cordis loader.await()：组装完成后在下一个宏任务放行（无 loader 时不阻塞） */
    armWithLoader(loader: {
        await?: () => Promise<unknown>;
    } | undefined, onSettled?: () => void): void;
    /**
     * 普通入站消息等待闸门放行。
     * - 未处于 hold 状态：立即返回 `'released'`（零异步开销）
     * - 处于 hold 状态：排队等待；若超出 `maxQueued`，淘汰最早一条并返回 `'overflow'`
     * - `dispose()` 时全部立即返回 `'disposed'`
     */
    waitForRelease(): Promise<'released' | 'disposed' | 'overflow'>;
    /** 按到达顺序释放全部暂存消息 */
    release(): void;
    /** 插件卸载时立即清空等待队列并释放定时器 */
    dispose(): void;
    private clearTimers;
}
//# sourceMappingURL=startup-gate.d.ts.map