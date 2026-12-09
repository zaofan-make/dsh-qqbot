/** 磁盘指纹：`mtimeMs:size`。比裸 mtime 稳（同一毫秒内的两次改也能区分）。 */
export declare function stampOf(p: string): string;
/**
 * 原子写任意文本：先写同目录临时文件再 rename 覆盖。
 *
 * 为什么不用「写 .bak 再写正式」那种两段式：rename 是原子的，
 * 中途崩最多留一个孤儿 tmp（下次写时顺手清），正式文件永远完整。
 */
export declare function writeTextAtomic(p: string, text: string): void;
export declare function writeJsonAtomic(p: string, text: string): void;
export interface DebouncedJsonOptions<T> {
    /** 文件绝对路径 */
    fileOf: (dataRoot: string) => string;
    /** 空台账 */
    empty: () => T;
    /** 把磁盘 JSON 认成台账（可做键名迁移）；返回 null = 不认，按空处理 */
    parse: (raw: unknown) => T | null;
    /** dirty 时磁盘被外改：`disk` 为底，回放 `mem` 相对 `flushed` 的增量 */
    merge: (disk: T, mem: T, flushed: T, days: Set<string>) => T;
    /** 写盘前修剪（如按 lastAt 封顶 2000 人）；返回新对象或原地改后返回同一个 */
    prune?: (data: T) => T;
    /** 防抖间隔（默认 1200ms；范围建议 1000~2000） */
    debounceMs?: number;
}
export declare class DebouncedJsonStore<T> {
    private readonly slots;
    private timer;
    private exitHooked;
    private readonly opts;
    constructor(opts: DebouncedJsonOptions<T>);
    /** 读台账（内存优先；外改按上文语义处理） */
    load(dataRoot: string): T;
    /** 记一笔改动：更新内存 + 标脏 + 调度防抖落盘 */
    save(dataRoot: string, data: T, touchedDay?: string): void;
    /** 立刻同步落盘（dispose / 退出 / 测试断言前） */
    flush(dataRoot?: string): void;
    /** 落盘所有（`process.on('exit')` 用） */
    flushAll(): void;
    /** 丢弃内存态（测试隔离；不写盘） */
    reset(): void;
    /** 有没有未落盘改动（测试/诊断用） */
    isDirty(dataRoot: string): boolean;
    private readDisk;
    private findPathOf;
    private schedule;
}
//# sourceMappingURL=debounced-json.d.ts.map