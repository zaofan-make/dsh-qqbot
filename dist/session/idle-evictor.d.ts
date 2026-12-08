/**
 * IdleEvictor — 闲置会话回收器
 *
 * 定期检查会话最后活跃时间，超时则自动回收释放资源。
 */
import type { SessionRecord } from './types.js';
export declare class IdleEvictor {
    private readonly sessions;
    private readonly onEvict;
    private timer;
    /** 可热改：面板改了回收时间不用重建网关（见 setTimeoutMs） */
    private timeoutMs;
    /** 动态取值：每轮 check 重新读 config —— 面板改完立即生效，不需要重建网关 */
    private readonly timeoutOf?;
    constructor(sessions: Map<string, SessionRecord>, timeoutMs: number | (() => number), onEvict: (key: string, record: SessionRecord) => void);
    /**
     * 热更新回收时间（2026-12-08 · CodeRabbit Major）。
     *
     * 面板把 30 改成 0（关掉）或反过来时，`index.ts` 只更新了 resolvedConfig、
     * **不会重建网关** ⇒ 回收器还在按旧值跑。这里提供入口让调用方就地改。
     * 0 = 不起定时器（永久关闭）。
     */
    setTimeoutMs(next: number): void;
    /** 当前生效的回收时间（ms，0=关闭）；给面板/日志用 */
    currentTimeoutMs(): number;
    private applyTimer;
    /** 执行一轮回收检查 */
    check(): void;
    /** 停止回收定时器 */
    dispose(): void;
}
//# sourceMappingURL=idle-evictor.d.ts.map