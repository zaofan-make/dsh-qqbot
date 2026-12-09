/** 引用里能拿到的附件形状（SDK 的 QuotedAttachment） */
export interface QuoteImageAttachment {
    contentType?: string;
    url?: string;
    filename?: string;
}
/**
 * 把被引用的图片预取到本地（幂等；已缓存/非图片/非 http 的直接跳过）。
 *
 * ★ Batch 3.3：**并发下载**（原来 `for + await` 串行，引用 3 张图要 3 个 RTT 串起来）。
 *   用 `Promise.allSettled` 并发，写盘也改成异步（`fs.promises.writeFile`，不阻塞事件循环）。
 *   单张失败只影响自己（allSettled），不会拖垮整批。
 * @returns 成功预取的张数
 */
export declare function prefetchQuoteImages(quote: {
    attachments?: QuoteImageAttachment[];
} | undefined, dataRoot: string, logger?: {
    debug?: (m: string) => void;
    warn?: (m: string) => void;
}): Promise<number>;
//# sourceMappingURL=quote-images.d.ts.map