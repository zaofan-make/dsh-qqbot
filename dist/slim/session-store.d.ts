export interface SlimSessionRecord {
    at: number;
}
export type SlimSessionTable = Record<string, SlimSessionRecord>;
/** `{dataRoot}/.qqbot/tool-slim-sessions.json` */
export declare function slimSessionFile(dataRoot: string): string;
export type SlimReadResult = {
    status: 'ok';
    data: SlimSessionTable;
} | {
    status: 'missing';
} | {
    status: 'error';
};
/**
 * 三态读取（★ 复审修：不能把 I/O 失败和「文件不存在」混成 {}）：
 *   - ok      → 有内容
 *   - missing → ENOENT：允许从空表建档
 *   - error   → EACCES / EBUSY / EIO / JSON 损坏：**绝不能覆写**（否则其他会话的标记会被抹光）
 */
export declare function readSlimSessionFile(file: string): SlimReadResult;
/** 读表（失败 / 损坏 ⇒ 空表：宁可不挂，也不误挂） */
export declare function readSlimSessions(file: string): SlimSessionTable;
/** 该会话是否「建档时已启用精简」（自有属性判断，防原型名） */
export declare function isSlimSession(file: string, sessionId: string): boolean;
/**
 * 记一笔（原子写；失败静默返回 false，调用方决定要不要打日志）。
 * ★ 复审修（CodeRabbit + 反重力 Major）：读失败 ≠ 空表 ——
 *   只有 ENOENT 才允许从空表建档；EACCES / EBUSY / EIO / 文件损坏一律拒写，保留原文件。
 */
export declare function markSlimSession(file: string, sessionId: string): boolean;
//# sourceMappingURL=session-store.d.ts.map