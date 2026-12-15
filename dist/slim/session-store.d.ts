export interface SlimSessionRecord {
    at: number;
}
export type SlimSessionTable = Record<string, SlimSessionRecord>;
/** `{dataRoot}/.qqbot/tool-slim-sessions.json` */
export declare function slimSessionFile(dataRoot: string): string;
/** 读表（失败 / 损坏 ⇒ 空表：宁可不挂，也不误挂） */
export declare function readSlimSessions(file: string): SlimSessionTable;
/** 该会话是否「建档时已启用精简」（自有属性判断，防原型名） */
export declare function isSlimSession(file: string, sessionId: string): boolean;
/** 记一笔（原子写；失败静默返回 false，调用方决定要不要打日志） */
export declare function markSlimSession(file: string, sessionId: string): boolean;
//# sourceMappingURL=session-store.d.ts.map