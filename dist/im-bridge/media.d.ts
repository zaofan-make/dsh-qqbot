import type { ImQQBotConfig } from '../config.js';
import type { DownloadedFile } from '../transport/attachment.js';
import type { Logger, RawAttachment } from '../types.js';
import type { ImServiceLike, InboundEnvelope } from './types.js';
export interface MaterializedOfficialMedia {
    attachments: RawAttachment[];
    downloadedFiles: DownloadedFile[];
}
export interface MaterializeMediaOptions {
    /** 跳过图片字节拉取与落盘（例如未 @ 群聊且未开收藏/聚合时，避免无谓消耗带宽磁盘） */
    skipImageDownload?: boolean;
    /** 跳过非图片（文件/语音/视频）字节拉取与落盘 */
    skipNonImageDownload?: boolean;
}
/**
 * 把官方 IM 入站信封中的媒体元素落盘到本地受控目录，并产出与 QQ 管线 100% 同构的
 * `attachments` 与 `downloadedFiles`：
 * - 单项失败/超时绝不抛错阻断入站主链，优雅退化为媒体占位描述。
 */
export declare function materializeOfficialMedia(env: InboundEnvelope, im: ImServiceLike | undefined, config: ImQQBotConfig, logger: Logger, opts?: MaterializeMediaOptions): Promise<MaterializedOfficialMedia>;
//# sourceMappingURL=media.d.ts.map