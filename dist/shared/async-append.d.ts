/** 读取某路径的写入代次（`compactLedgerFile` 用） */
export declare function appendGenOf(file: string): number;
/** 确保目录存在（带进程内缓存，重复调用近乎免费） */
export declare function ensureDir(dir: string): void;
/**
 * ★ 目录被**删除**之后必须调这个（2026-11-15，CodeRabbit 抓到）。
 * 不清缓存的话，`ensureDir` 会一直以为目录还在、直接跳过 mkdir →
 * 之后每次 append 都写进不存在的路径、失败、而且**静默重复下去**。
 */
export declare function forgetDirTree(dir: string): void;
/** 这个路径当前是否挂着写入流（= 有写入正在进行/已排队，目录不能删） */
export declare function hasActiveStream(file: string): boolean;
/** 关掉某个文件的流；**关之前先把内核缓冲刷到盘**（见函数内注释） */
export declare function closeFile(file: string): void;
/** 追加一行（自动补换行、自动建目录）。出错只丢这一条，不抛。 */
export declare function appendLine(file: string, line: string): void;
/**
 * 关闭流并**等待真正 `close`**（异步版，评审 Minor）。
 *
 * `closeFile()` 里的 `s.end()` 是异步的：数据虽已 `fsync` 到盘，
 * 但 **fd 还开着** —— Windows 上紧接着 `renameSync` 覆盖这个文件会撞 `EBUSY`。
 * 压缩/滚动这类"要读盘再替换"的路径必须先 `await` 它的完成。
 *
 * @returns **是否真的关闭了**（`true` = 已 close；`false` = 出错或 1s 超时放弃）
 *
 * ★★ 4.5（第二版修正）：原来返回 `void`，调用方无法区分"已关闭"和"超时放弃" ——
 *   而超时放弃时文件可能还有未落盘的写入，压缩继续 read+rename 就会把尾行写进旧 inode。
 */
export declare function closeFileAsync(file: string): Promise<boolean>;
/** 全部冲刷关闭（进程退出前用；best effort，不强求 fsync） */
export declare function flushAll(): void;
//# sourceMappingURL=async-append.d.ts.map