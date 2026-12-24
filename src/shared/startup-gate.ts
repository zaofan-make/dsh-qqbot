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

interface QueuedWaiter {
  resolve: (outcome: 'released' | 'disposed' | 'overflow') => void;
}

export class StartupHoldGate {
  private readonly maxQueued: number;
  private readonly maxWaitMs: number;
  private readonly onWarn?: (msg: string) => void;
  private holding = false;
  private disposed = false;
  private waiters: QueuedWaiter[] = [];
  private fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  private macroTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(opts: StartupGateOptions = {}) {
    this.maxQueued = Math.max(1, opts.maxQueued ?? 50);
    this.maxWaitMs = Math.max(50, opts.maxWaitMs ?? 15_000);
    this.onWarn = opts.onWarn;
  }

  get isHolding(): boolean {
    return this.holding && !this.disposed;
  }

  get pendingCount(): number {
    return this.waiters.length;
  }

  /** 进入暂存状态（幂等；已释放/已销毁时忽略） */
  hold(): void {
    if (this.disposed || this.holding) return;
    this.holding = true;
    this.clearTimers();
    this.fallbackTimer = setTimeout(() => {
      if (!this.holding || this.disposed) return;
      this.onWarn?.(
        `[startup-gate] 等待宿主组装超过 ${this.maxWaitMs}ms，已自动放行（暂存 ${this.waiters.length} 条入站消息）`,
      );
      this.release();
    }, this.maxWaitMs);
    this.fallbackTimer.unref?.();
  }

  /** 绑定 Cordis loader.await()：组装完成后在下一个宏任务放行（无 loader 时不阻塞） */
  armWithLoader(
    loader: { await?: () => Promise<unknown> } | undefined,
    onSettled?: () => void,
  ): void {
    if (this.disposed) return;
    if (!loader || typeof loader.await !== 'function') {
      // 无 loader 环境（如独立单测或手工组装）直接放行，避免引入额外延迟
      this.release();
      onSettled?.();
      return;
    }
    this.hold();
    const finish = (): void => {
      if (this.disposed) return;
      // 先执行外部回调（如 rePrepend 置顶），再于宏任务放行队列，确保所有嵌套 inject 就绪
      try { onSettled?.(); } catch { /* ignore */ }
      if (this.macroTimer) clearTimeout(this.macroTimer);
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
  waitForRelease(): Promise<'released' | 'disposed' | 'overflow'> {
    if (this.disposed) return Promise.resolve('disposed');
    if (!this.holding) return Promise.resolve('released');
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
  release(): void {
    this.clearTimers();
    if (!this.holding) return;
    this.holding = false;
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) {
      w.resolve('released');
    }
  }

  /** 插件卸载时立即清空等待队列并释放定时器 */
  dispose(): void {
    this.disposed = true;
    this.holding = false;
    this.clearTimers();
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) {
      w.resolve('disposed');
    }
  }

  private clearTimers(): void {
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
