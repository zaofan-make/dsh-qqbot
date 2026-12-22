export declare function currentPeerResetGen(dataRoot: string | undefined, peerKey: string): number;
export declare function formatPendingSilentLine(senderName: string | undefined, senderId: string | undefined, text: string | undefined, attachments?: unknown[]): string;
export declare function formatPendingSilentPrefix(lines: readonly string[]): string;
export declare function enqueuePendingSilent(dataRoot: string | undefined, peerKey: string, line: string, expectedGen?: number): void;
/** 原子取出本会话暂存队列与当前重置代次 */
export declare function takePendingSilent(dataRoot: string | undefined, peerKey: string): {
    lines: string[];
    gen: number;
};
/** 仅当重置代次未变时归还队头，彻底阻止 `/new` 换档或卸载后旧批次把过期摘要塞回新会话 */
export declare function restorePendingSilent(dataRoot: string | undefined, peerKey: string, lines: readonly string[], expectedGen: number): void;
/** 仅清空某会话暂存并递增代次 */
export declare function clearPendingSilent(dataRoot: string | undefined, peerKey: string): void;
/** 结构化会话重置通知（由 SessionManager.startNewSession / remove 成功时调用）：清暂存 + 递增代次 + 通知防抖层清窗 */
export declare function notifyPeerReset(dataRoot: string | undefined, peerKey: string): void;
/** 订阅某数据根的会话重置事件（供 debounceLayer 联动 clearPeer） */
export declare function onPeerReset(dataRoot: string | undefined, fn: (peerKey: string) => void): () => void;
/** 实例卸载时清理该数据根下的全部暂存队列，并推进根级最小代次使所有旧任务代次永久失效（绝不回退为 0） */
export declare function clearPendingSilentByRoot(dataRoot: string | undefined): void;
//# sourceMappingURL=pending-silent.d.ts.map