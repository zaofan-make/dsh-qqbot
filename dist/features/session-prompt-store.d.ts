/** 单个会话的群守则配置 */
export interface SessionPromptEntry {
    /** append = 全局 + 本会话；override = 只用本会话 */
    mode: 'append' | 'override';
    /** 守则正文 */
    text: string;
    /** 是否启用（便于临时关闭而不丢内容） */
    enabled: boolean;
    /** 最后修改时间（诊断用） */
    updatedAt: number;
}
/** 守则正文上限（防止用户粘贴整篇文档） */
export declare const SESSION_PROMPT_MAX_CHARS = 2000;
/**
 * 写入时的入参：**不含 `updatedAt`**（由 store 内部填 `Date.now()`）。
 *
 * ⚠️ 2026-12-14 复审修（Gemini）：原来签名是 `SessionPromptEntry | undefined`，
 *   而 `updatedAt` 是必填字段 ⇒ 测试里 15 处调用全都没传，靠 `tsconfig` 排除
 *   `*.test.ts` 才没报错。将来任何 `.ts` 生产代码或外部包调用都会直接 TS 报错。
 */
export type SessionPromptEntryInput = Omit<SessionPromptEntry, 'updatedAt'>;
/** 实例标识：优先 appId，退而求其次用 settingsNs（都是实例级唯一） */
export interface InstanceId {
    appId?: string;
    ns?: string;
}
/**
 * 侧车文件路径。
 *
 * ⚠️ 路径里的 `<instance>.json` 是**实例级**的，不是会话级 ——
 *   这样两个实例共用同一个 dataRoot 时也不会互相读写。
 */
export declare function sessionPromptFileOf(dataRoot: string, inst: InstanceId): string;
/**
 * 取某个会话的配置（不存在返回 undefined）。
 *
 * @param sessionKey 形如 `qqbot:1905515836:group:8DABA…`
 */
export declare function getSessionPrompt(dataRoot: string, inst: InstanceId, sessionKey: string): SessionPromptEntry | undefined;
/**
 * 写某个会话的配置。返回是否落盘成功。
 *
 * `entry === undefined` 等价于删除该会话（恢复「跟随全局」）。
 */
export declare function setSessionPrompt(dataRoot: string, inst: InstanceId, sessionKey: string, entry: SessionPromptEntryInput | undefined): boolean;
/**
 * 列出某个实例下的全部会话配置（dock 管理页 / 诊断用）。
 *
 * ⚠️ 只返回**本实例文件**里的条目 —— 不会跨 appId 读。
 */
export declare function listSessionPrompts(dataRoot: string, inst: InstanceId): Array<{
    sessionKey: string;
    entry: SessionPromptEntry;
}>;
/** 删除某个会话的配置（= 恢复跟随全局）。返回是否真的删掉并落盘成功。 */
export declare function clearSessionPrompt(dataRoot: string, inst: InstanceId, sessionKey: string): boolean;
/**
 * 合并全局群守则与本会话守则。
 *
 * ⚠️ **只覆盖 `groupPrompt`**，不动 `FIXED_CHANNEL_CONTEXT` 和 `refCtx` ——
 *   那两块是机器人基础渠道协议（@人语法 / 富媒体标记 / 引用写法），
 *   覆盖掉会直接坏功能（见设计稿 §2.2）。
 *
 * @param globalRules 实例级 `config.groupPrompt`（现读）
 * @param entry       本会话配置（undefined = 跟随全局）
 * @returns 最终要拼进 body 的守则文本（可能为空串）
 */
export declare function composeRules(globalRules: string, entry?: SessionPromptEntry): string;
/** 测试用：清空所有桶（只影响本进程内存） */
export declare function __resetSessionPromptBucketsForTest(): void;
/** 测试用：判断某个文件是否已被加载（诊断） */
export declare function __isLoadedForTest(dataRoot: string, inst: InstanceId): boolean;
//# sourceMappingURL=session-prompt-store.d.ts.map