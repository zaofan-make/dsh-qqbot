import { isTurnStale } from './turn-activity.js';
export class IdleEvictor {
    sessions;
    onEvict;
    timer = null;
    /** 可热改：面板改了回收时间不用重建网关（见 setTimeoutMs） */
    timeoutMs;
    /** 动态取值：每轮 check 重新读 config —— 面板改完立即生效，不需要重建网关 */
    timeoutOf;
    constructor(sessions, timeoutMs, onEvict) {
        this.sessions = sessions;
        this.onEvict = onEvict;
        if (typeof timeoutMs === 'function') {
            this.timeoutOf = timeoutMs;
            this.timeoutMs = Math.max(0, Number(timeoutMs()) || 0);
        }
        else {
            this.timeoutMs = Math.max(0, Number(timeoutMs) || 0);
        }
        this.applyTimer();
    }
    /**
     * 热更新回收时间（2026-12-08 · CodeRabbit Major）。
     *
     * 面板把 30 改成 0（关掉）或反过来时，`index.ts` 只更新了 resolvedConfig、
     * **不会重建网关** ⇒ 回收器还在按旧值跑。这里提供入口让调用方就地改。
     * 0 = 不起定时器（永久关闭）。
     */
    setTimeoutMs(next) {
        const v = Number(next);
        if (!Number.isFinite(v))
            return;
        this.timeoutMs = Math.max(0, v);
        this.applyTimer();
    }
    /** 当前生效的回收时间（ms，0=关闭）；给面板/日志用 */
    currentTimeoutMs() {
        return this.timeoutMs;
    }
    applyTimer() {
        // ★ 2026-12-08：**总是起定时器**（每分钟空转一次，开销可忽略）。
        //   以前是 `if (timeoutMs > 0)` 才起 —— 那样"启动时关着、面板后来打开"就永远不会启动，
        //   反过来"启动开着、面板关掉"又停不掉。现在由 check() 每轮读值决定干不干活。
        if (this.timer)
            return;
        this.timer = setInterval(() => this.check(), 60_000);
        // Background cleanup must not keep short-lived commands (e.g. --help) alive.
        this.timer.unref?.();
    }
    /** 执行一轮回收检查 */
    check() {
        const now = Date.now();
        // ★ 2026-12-08：每轮重新取一次 —— 面板把 30 改成 0（关闭）或反过来时**立即生效**，
        //   不用重建网关（`index.ts` 保存后只更新 resolvedConfig，不会重建 SessionManager）。
        if (this.timeoutOf)
            this.timeoutMs = Math.max(0, Number(this.timeoutOf()) || 0);
        if (this.timeoutMs <= 0)
            return;
        for (const [key, record] of this.sessions) {
            const turnActive = record.turnActive === true;
            const idleFor = now - record.lastActivity;
            // ★★ 2026-12-08（CodeRabbit Major：不要把"等待长工具"当成可取消的卡死）：
            //   活跃回合的保护要取**两者较大值**，不是替换：
            //     ① 传统窗口 `timeoutMs * 4` —— 默认 30 分钟 ×4 = 120 分钟。
            //        这是防"一个工具跑 35 分钟、期间一个事件都没有"：`tool/call` 只在开跑时刷一次
            //        `turnProgressAt`，靠 isTurnStale（20 分钟）判的话第 21 分钟就会把它 cancel 掉。
            //     ② 回合卡死判定 `isTurnStale()` —— 有 tool/result 之类进展就往后推。
            //   面板把回收调到 1 分钟时，①只有 4 分钟，靠 ② 的 20 分钟兜住；反过来长工具靠 ① 兜住。
            //   两条都过不去 = 既超了窗口、回合也确实很久没进展，才真回收。
            //   ⚠️ 下限用**固定 60 分钟**，而不是 TURN_STALE_MS（20 分钟）：
            //   面板把回收调到 1 分钟后，`timeoutMs*4` 只有 4 分钟，20 分钟的下限仍然会把
            //   "跑了 35 分钟的工具"掐掉 —— 那正是这条意见要避免的。
            //   60 分钟足够覆盖生图 / 长命令 / 子代理这类慢工具；真卡死的回合多留 40 分钟也无所谓
            //   （它卡着并不占 CPU，只是占内存）。
            const activeGuardMs = Math.max(this.timeoutMs * 4, 60 * 60_000);
            if (turnActive && idleFor <= activeGuardMs)
                continue;
            if (turnActive && !isTurnStale(record, now))
                continue;
            if (idleFor > this.timeoutMs) {
                this.onEvict(key, record);
            }
        }
    }
    /** 停止回收定时器 */
    dispose() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}
//# sourceMappingURL=idle-evictor.js.map