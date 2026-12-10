/** 磁盘指纹：`mtimeMs:size`。比裸 mtime 稳（同一毫秒内的两次改也能区分）。 */
export declare function stampOf(p: string): string;
/**
 * 原子写任意文本：先写同目录临时文件再 rename 覆盖。
 *
 * 为什么不用「写 .bak 再写正式」那种两段式：rename 是原子的，
 * 中途崩最多留一个孤儿 tmp（下次写时顺手清），正式文件永远完整。
 */
/**
 * ★★ 4.3（第三版修正）：`opts.mode` —— **凭据文件必须从创建瞬间就是 0600**。
 *
 * 反例：设置目录可被其他本地用户遍历、目标文件原本 0600、umask=0022 时，
 *   原来用默认权限创建 tmp 再 rename 替换 ⇒ 文件变成 **0644**，
 *   而这份 JSON 里存着整套实例的 `appSecret`（其他本地用户可直接读）。
 *   只"替换后再 chmod"仍有暴露窗口，所以必须在 `writeFileSync` 时就带 mode。
 *   Windows 上 Node 会安全忽略 mode（ACL 由父目录继承）。
 */
export declare function writeTextAtomic(p: string, text: string, opts?: {
    mode?: number;
}): void;
export declare function writeJsonAtomic(p: string, text: string): void;
/**
 * 待回放的「复习日期」，**按人**分桶（评审 Minor）。
 *
 * 原来是整份文件一个 `Set` —— 跨午夜时 B 在周一互动、A 在周二首次互动，
 * 集合里同时有周一和周二，合并时会给 A 错扣一次（因为磁盘 A 的周一也在这个集合里）。
 * 改成 `person:<id> → Set<日期>` 后只扣「这个人自己」与磁盘重叠的日期。
 */
export type PendingDays = Map<string, Set<string>>;
export interface DebouncedJsonOptions<T> {
    /** 文件绝对路径 */
    fileOf: (dataRoot: string) => string;
    /** 空台账 */
    empty: () => T;
    /** 把磁盘 JSON 认成台账（可做键名迁移）；返回 null = 不认，按空处理 */
    parse: (raw: unknown) => T | null;
    /**
     * dirty 时磁盘被外改：`disk` 为底，回放 `mem` 相对 `flushed` 的增量。
     * `days` 是**可变**的：合并方要把「已经和磁盘抵扣过的日期」删掉，
     * 否则同一批日期在后续合并里会被二次抵扣。
     */
    merge: (disk: T, mem: T, flushed: T, days: PendingDays) => T;
    /** 写盘前修剪（如按 lastAt 封顶 2000 人）；返回新对象或原地改后返回同一个 */
    prune?: (data: T) => T;
    /** 防抖间隔（默认 1200ms；范围建议 1000~2000） */
    debounceMs?: number;
}
export declare class DebouncedJsonStore<T> {
    private readonly slots;
    private timer;
    /** 连续写盘失败次数（用于退避重试；成功/新写入归零） */
    private retryCount;
    /** 进程正在退出：不再排任何定时器（exit 回调里只能同步跑） */
    private exiting;
    private readonly opts;
    constructor(opts: DebouncedJsonOptions<T>);
    /** 读台账（内存优先；外改按上文语义处理） */
    load(dataRoot: string): T;
    /** 记一笔改动：更新内存 + 标脏 + 调度防抖落盘 */
    save(dataRoot: string, data: T, touched?: {
        key: string;
        day: string;
    }): void;
    /** 立刻同步落盘（dispose / 退出 / 测试断言前） */
    flush(dataRoot?: string): void;
    /**
     * 落盘所有。
     * @param fromExit `process.on('exit')` 里调用：只同步写，**不再排任何定时器**
     */
    flushAll(fromExit?: boolean): void;
    /** 丢弃内存态（测试隔离；不写盘） */
    reset(): void;
    /** 有没有未落盘改动（测试/诊断用） */
    isDirty(dataRoot: string): boolean;
    /** 读盘：`null` = 读/解析失败（≠ 文件不存在） */
    private readDisk;
    /**
     * 外改合并（`load()` 与 `flush()` 共用）。
     * @returns false = 读盘失败，调用方应中止本次写入
     */
    private reconcileDisk;
    private findPathOf;
    private schedule;
    /**
     * 写盘失败后**退避重试**（评审 Minor）。
     * 原来失败只把 dirty 留着、定时器却没了 ⇒ 文件恢复可写后不会自己再刷，
     * 空闲期间面板/脚本会一直读到旧文件。
     * 退避：2s → 8s → 18s → 32s…（封顶 15s），成功或新 save 归零。
     */
    private scheduleRetry;
}
//# sourceMappingURL=debounced-json.d.ts.map