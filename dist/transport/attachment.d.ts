import type { Logger, RawAttachment } from '../types.js';
/** 下载结果 */
export interface DownloadedFile {
    /** 原始文件名（用于与消息附件关联） */
    filename: string;
    /** 原始附件 URL（用于同名文件精确一对一关联，避免两个同名附件互相串路径） */
    url?: string;
    /** 本地绝对路径 */
    localPath: string;
    /** 相对 cwd 的显示路径（@提及 / 工具访问用） */
    displayPath: string;
    /** 是否确实已下载落盘；因超大小限制跳过时为 false（调用方应保留原 URL 而不替换为不存在路径） */
    downloaded?: boolean;
}
/**
 * 安全下载：仅 HTTPS + SSRF 防护 + 大小上限 + 超时，返回下载字节数。
 * (2026-09-13 起 export: 图片预检要复用它下载后算内容哈希 —— QQ 的 fileid/rkey 都会变, 只有字节哈希恒定)
 *
 * ★ Batch 3.3：**流式 + 累计上限 + 异步写盘**。
 *   原来 `resp.arrayBuffer()` 会把整个文件先塞进内存（只有拿到后才判 maxBytes ——
 *   一个伪造/超大的附件能在判之前就把堆吃满），而且 `writeFileSync` 阻塞事件循环。
 *   现在：Content-Length 预检 → 流式读 → 每块累计超限立刻 cancel → `fs.promises.writeFile`。
 */
export declare function download(url: string, destPath: string, maxBytes: number): Promise<number>;
/**
 * 下载消息中的 file 附件到本地
 *
 * 下载目录为 {cwd}/.qqbot/{messageId}，用 messageId 隔离跨消息重名。
 * 下载失败不返回（由调用方回退描述），下载成功仅保留路径供模型用工具读取。
 */
export declare function downloadFileAttachments(attachments: RawAttachment[] | undefined, cwd: string, _messageId: string, // 保留形参(调用方按位置传): 2026-09-13 起目录名不再用 msg_id(会堆空目录)
logger: Logger): Promise<DownloadedFile[]>;
//# sourceMappingURL=attachment.d.ts.map