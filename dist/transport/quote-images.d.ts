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
 * ★ 评审 Minor：**按缺口分批补位** —— 原来 `slice(0, MAX_IMAGES)` 取前 3 个候选，
 *   一旦某个 404，它仍占掉一个名额，后面可用的图不会被尝试（和"最多成功 N 张"的语义不符）。
 * @returns 成功预取的张数
 */
export declare function prefetchQuoteImages(quote: {
    attachments?: QuoteImageAttachment[];
} | undefined, dataRoot: string, logger?: {
    debug?: (m: string) => void;
    warn?: (m: string) => void;
}): Promise<number>;
//# sourceMappingURL=quote-images.d.ts.map