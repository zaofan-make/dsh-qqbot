export interface AutoRecallCfg {
    enabled?: boolean;
    mode?: string;
    keywords?: string[];
    kinds?: string[];
    muteSeconds?: number;
    dryRun?: boolean;
}
/**
 * 解析自动撤回配置：**磁盘（面板值）优先 → 闭包兜底**。
 *
 * 注意：磁盘读失败（文件不存在 / JSON 坏）时退回闭包值，这是**故意**的 ——
 * 读不到盘不该让自动撤回整体失效。这与"实例归属解析必须 fail-closed"是两回事：
 * 这里兜的是同一实例内的两份配置副本，不是另一个实例的状态。
 */
export declare function resolveAutoRecall(cfg: unknown): AutoRecallCfg | undefined;
/**
 * ★★ 4.3（第二版修正）：按文件路径**立刻失效**缓存。
 *
 * 为什么需要：`recall_keywords` 写完设置文件后，本模块的 1s TTL 缓存里可能还是旧值 ——
 * 工具描述写着"改完 live 生效"，实际最多要等 1 秒，且如果同一 tick 内被读会读到旧规则。
 * 传多个路径（新 + 老）是因为读取时会按"新优先、老兜底"选，两个键都得清。
 */
export declare function invalidateAutoRecallCache(...files: string[]): void;
/** 测试用：清缓存 */
export declare function __resetAutoRecallCache(): void;
//# sourceMappingURL=auto-recall.d.ts.map