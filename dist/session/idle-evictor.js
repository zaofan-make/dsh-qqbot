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
            // ★★ 2026-12-08（CodeRabbit Major：不要用空闲超时限制活跃回合的总时长）：
            //   活跃回合的豁免**不能用** `timeoutMs * 4` —— 那是按"闲置超时"推算的，
            //   面板把它调到 1 分钟后，一个正常跑着的长任务 4 分钟就会被 cancel（用户看到"任务半路没了"）。
            //   活跃回合改用**回合自身**的卡死判定：有宿主进展（tool/call、tool/result 刷新
            //   turnProgressAt）就一直留着；真卡死（TURN_STALE_MS 内零进展）才回收。
            if (turnActive) {
                if (!isTurnStale(record, now))
                    continue;
                // 落到这里 = 回合已判定卡死，交给下面按闲置规则处理
            }
            const idleFor = now - record.lastActivity;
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