import type { SlimTone, SlimToneScope } from './types.js';
export interface SlimBinding {
    tone: SlimTone;
    toneScope: SlimToneScope;
    injectBaseTone: boolean;
    createdAt: number;
    /** 建档时实际生效的预设 ID（'' = 默认预设；undefined = 老快照没记录）—— 历史随机会话恢复时按它还原，不用可变的 sessionKey 反查 */
    presetId?: string;
}
export type SlimSessionTable = Record<string, SlimBinding>;
/** 按实例分文件：`{dataRoot}/.qqbot/tool-slim-sessions/<safeId>.json`（id 空 ⇒ 退回老单文件，兼容） */
export declare function slimSessionFile(dataRoot: string, inst?: {
    appId?: string;
    ns?: string;
}): string;
/** POC 时代的单文件路径（只读回退用） */
export declare function slimLegacySessionFile(dataRoot: string): string;
export type SlimBindingRead = {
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
export declare function readSlimSessionFile(file: string): SlimBindingRead;
/** 读表（失败 / 损坏 ⇒ 空表：宁可不挂，也不误挂） */
export declare function readSlimSessions(file: string): SlimSessionTable;
export type SlimBindingLookup = {
    status: 'found';
    binding: SlimBinding;
} | {
    status: 'missing';
} | {
    status: 'error';
};
/**
 * 三态查某会话的建档快照（★ 复审修 CodeRabbit）：区分「没有记录」与「读取失败」。
 * - found   → 找到（新文件 → 老单文件 legacy → 内存缓存 兜底）
 * - missing → 确实没有（老会话）
 * - error   → 读失败且缓存也没有（调用方应 warn，但为了不连累 QQ 聊天仍安全降级）
 */
export declare function readSlimBinding(file: string, sessionId: string, legacyFile?: string): SlimBindingLookup;
/** 该会话是否「建档时已启用精简」（自有属性判断，防原型名） */
export declare function isSlimSession(file: string, sessionId: string): boolean;
/** 取该会话的建档快照（没有 ⇒ undefined）。传 legacyFile 时新文件没命中回退查老单文件。 */
export declare function getSlimBinding(file: string, sessionId: string, legacyFile?: string): SlimBinding | undefined;
/**
 * 记一笔（原子写；失败静默返回 false，调用方决定要不要打日志）。
 * ★ 读失败 ≠ 空表 —— 只有 ENOENT 才允许从空表建档；EACCES / EBUSY / EIO / 文件损坏一律拒写。
 */
export declare function markSlimSession(file: string, sessionId: string, binding?: {
    tone?: SlimTone;
    toneScope?: SlimToneScope;
    injectBaseTone?: boolean;
    presetId?: string;
}): boolean;
//# sourceMappingURL=session-store.d.ts.map