/**
 * 启动期 hold() / release() 闸门（借鉴 `@deepseek-ai/dsh-im` 启动防抢跑设计）
 *
 * 职责与硬约束：
 * 1. 宿主重启期间等待 Cordis Loader 完成插件/工具/扩展组装后再放行普通入站消息，
 *    避免抢跑建出缺工具、缺扩展的半成品会话；
 * 2. 仅作用于普通入站消息，**绝不阻塞**按钮/卡片等短超时交互回调（由调用方检查归属与 `isHolding` 并秒回 Toast）；
 * 3. 按桶（如 `botId`）独立有界排队（每桶默认上限 50 条，防止一个高流量机器人挤掉其他机器人的待派发消息）
 *    + 超时兜底自动放行（默认 15s）+ `dispose()` 立即清空释放等待方。
 */

export interface StartupGateOptions {
  /** 单个桶（如单个机器人）最大暂存等待条数（超限时淘汰该桶最早一条） */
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
  private readonly buckets = new Map<string, QueuedWaiter[]>();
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
    let total = 0;
    for (const list of this.buckets.values()) total += list.length;
    return total;
  }

  /** 进入暂存状态（幂等；已释放/已销毁时忽略） */
  hold(): void {
    if (this.disposed || this.holding) return;
    this.holding = true;
    this.clearTimers();
    this.fallbackTimer = setTimeout(() => {
      if (!this.holding || this.disposed) return;
      this.onWarn?.(
        `[startup-gate] 等待宿主组装超过 ${this.maxWaitMs}ms，已自动放行（暂存 ${this.pendingCount} 条入站消息）`,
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
      this.release();
      onSettled?.();
      return;
    }
    this.hold();
    const finish = (): void => {
      if (this.disposed) return;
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
   * 普通入站消息等待闸门放行（按 `bucketKey` 隔离容量，防止多机器人互相挤出队列）。
   */
  waitForRelease(bucketKey = '__default__'): Promise<'released' | 'disposed' | 'overflow'> {
    if (this.disposed) return Promise.resolve('disposed');
    if (!this.holding) return Promise.resolve('released');
    const key = String(bucketKey || '__default__');
    return new Promise((resolve) => {
      let list = this.buckets.get(key);
      if (!list) {
        list = [];
        this.buckets.set(key, list);
      }
      if (list.length >= this.maxQueued) {
        const evicted = list.shift();
        evicted?.resolve('overflow');
        this.onWarn?.(`[startup-gate] 桶 ${key} 启动暂存队列已满（上限 ${this.maxQueued}），已丢弃该桶最早一条待派发消息`);
      }
      list.push({ resolve });
    });
  }

  /** 按桶内到达顺序释放全部暂存消息 */
  release(): void {
    this.clearTimers();
    if (!this.holding) return;
    this.holding = false;
    const snapshot = [...this.buckets.values()];
    this.buckets.clear();
    for (const list of snapshot) {
      for (const w of list) w.resolve('released');
    }
  }

  /** 插件卸载时立即清空等待队列并释放定时器 */
  dispose(): void {
    this.disposed = true;
    this.holding = false;
    this.clearTimers();
    const snapshot = [...this.buckets.values()];
    this.buckets.clear();
    for (const list of snapshot) {
      for (const w of list) w.resolve('disposed');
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
