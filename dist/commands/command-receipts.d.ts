export interface StoredCommandReceipt {
    status: 'pending' | 'done';
    reply?: string;
    startedAt: number;
    completedAt?: number;
}
export interface CommandReceiptStoreOptions {
    /** 回执持久化文件路径（空字符串表示仅内存） */
    filePath?: string;
    /** 已完成回执保留时长（默认 30 分钟） */
    retentionMs?: number;
    /** pending 态崩溃超时恢复时长（默认 30 秒） */
    pendingCrashTimeoutMs?: number;
    /** 最大保留条数（防文件膨胀） */
    maxEntries?: number;
    /** 可注入时钟（测试用） */
    now?: () => number;
}
export declare class CommandReceiptStore {
    private readonly filePath;
    private readonly retentionMs;
    private readonly pendingCrashTimeoutMs;
    private readonly maxEntries;
    private readonly now;
    private readonly records;
    private readonly inflight;
    private loaded;
    constructor(opts?: CommandReceiptStoreOptions);
    private ensureLoaded;
    private pruneAndPersist;
    /**
     * 幂等执行一条带副作用命令：
     * - `key` 为空：直接执行（不记录）
     * - 同进程并发命中：复用同一在途 Promise 返回相同文案
     * - 已完成回执命中（TTL 内）：直接重放 `reply`，绝不二次执行副作用
     * - 磁盘残留 `pending`（进程崩溃）：超过 `pendingCrashTimeoutMs`（30s）自动放行重试；未超时则提示处理中
     * - 返回值被 `shouldCommit(reply)` 判为失败/超时或抛错：撤销 `pending` 回执，允许用户立刻重试
     */
    run(key: string | undefined, exec: () => Promise<string> | string, opts?: {
        shouldCommit?: (reply: string) => boolean;
    }): Promise<{
        reply: string;
        replayed: boolean;
        pending?: boolean;
    }>;
}
/** 按账号数据根目录获取（或创建）持久化的命令幂等回执存储单例 */
export declare function getCommandReceiptStore(dataRoot: string | undefined): CommandReceiptStore;
/** 仅供测试清理缓存单例 */
export declare function clearCommandReceiptStoresForTest(): void;
//# sourceMappingURL=command-receipts.d.ts.map