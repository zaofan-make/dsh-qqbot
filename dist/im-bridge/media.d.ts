import type { ImQQBotConfig } from '../config.js';
import type { DownloadedFile } from '../transport/attachment.js';
import type { Logger, RawAttachment } from '../types.js';
import type { ImServiceLike, InboundEnvelope } from './types.js';
/** 构造官方 IM 媒体的紧凑短引用（用于上下文、群历史与 download_im_media 工具） */
export declare function formatOfficialMediaRef(seq: number, index: number): string;
/**
 * 严格校验并规范化官方 IM 媒体引用。
 * 允许 `im-media:#63.1` / `#63.1` / `63.1` / `#63`（缺省 index=1），拒绝任何路径遍历或外部 URL。
 * @returns 规范化的 `#seq.index`（供 `ctx.im.media.readFile` 直接使用），非法返回 `undefined`。
 */
export declare function parseOfficialMediaRef(raw: string): string | undefined;
/**
 * 统一判定当前入站信封能否通过官方 `ctx.im.media.readFile` 按需读取媒体。
 * `materializeOfficialMedia()` 与 `pipeline.ts` 复用同一判据，防止 `forceWake` 回退条件分叉。
 */
export declare function canReadOfficialMedia(env: InboundEnvelope, im: ImServiceLike | undefined): boolean;
/**
 * 构造绑定机器人与聊天坐标（chatKey）的内部图片缓存键：
 * 对外仍保持紧凑短引用 `im-media:#seq.idx`，对内严禁使用无作用域裸键，彻底封死跨群/跨私聊串图与越权解析。
 */
export declare function scopedImMediaCacheKey(chatKey: string | undefined, ref: string | undefined): string | undefined;
/**
 * 以聊天作用域键登记官方 IM 图片本地路径（同步写入内存缓存 + 实例隔离持久索引，不污染 image-url-ledger.jsonl）。
 * 传入 `stickerMeta` 时同步保存 `stickerId` + `stickerDir`，使候选图片 promote/markUsed 搬层后仍能精准找回最新路径。
 */
export declare function rememberScopedImImagePath(dataRoot: string | undefined, chatKey: string | undefined, ref: string | undefined, localPath: string | undefined, stickerMeta?: {
    stickerId?: string;
    stickerDir?: string;
}): void;
/**
 * 按聊天作用域键查询官方 IM 图片本地路径：
 * 内存缓存 → 实例隔离持久索引（旧绝对路径失效时，若记有 `stickerId` 自动通过 `StickerStore.pathOf()` 跨搬层恢复最新位置）。
 */
export declare function lookupScopedImImagePath(dataRoot: string | undefined, chatKey: string | undefined, ref: string | undefined, logger?: Logger, fallbackStickerDir?: string): string | undefined;
export interface MaterializedOfficialMedia {
    attachments: RawAttachment[];
    downloadedFiles: DownloadedFile[];
}
export interface MaterializeMediaOptions {
    /** 跳过图片字节拉取与落盘（例如未 @ 群聊且未开收藏/聚合时，避免无谓消耗带宽磁盘） */
    skipImageDownload?: boolean;
    /** 跳过非图片（文件/语音/视频）字节拉取与落盘 */
    skipNonImageDownload?: boolean;
    /** 强制在入站阶段立即下载非图片媒体（默认 false：官方 dsh-im 通道非图片一律走按需下载） */
    eagerNonImage?: boolean;
}
export interface DownloadOfficialImMediaOptions {
    im: ImServiceLike | undefined;
    chatKey: string;
    ref: string;
    dataRoot: string;
    filename?: string;
    logger?: Logger;
    /** 可选：来自工具执行的取消信号（多等待者共享同一在途任务时，仅当全部等待者均取消才中止底层读取） */
    signal?: AbortSignal;
}
export type DownloadOfficialImMediaResult = {
    ok: true;
    ref: string;
    canonicalId: string;
    localPath: string;
    filename: string;
    mime: string;
    bytes: number;
    cached: boolean;
} | {
    ok: false;
    ref: string;
    error: string;
};
/**
 * 把官方 IM 入站信封中的媒体元素落盘到本地受控目录，并产出与 QQ 管线 100% 同构的
 * `attachments` 与 `downloadedFiles`：
 * - 单项失败/超时绝不抛错阻断入站主链，优雅退化为媒体占位描述。
 */
export declare function materializeOfficialMedia(env: InboundEnvelope, im: ImServiceLike | undefined, config: ImQQBotConfig, logger: Logger, opts?: MaterializeMediaOptions): Promise<MaterializedOfficialMedia>;
/**
 * 按需从官方 `dsh-im` 连接器拉取单条媒体附件并落盘到当前实例的受控目录 `<dataRoot>/.qqbot/attachments/im/`。
 * - 仅允许当前会话绑定的 `chatKey` + 合法 `#seq.index`（严格白名单校验，防路径遍历与 SSRF）；
 * - 带内存 + 磁盘双层幂等缓存与并发去重（同一媒体重复调用 0 次冗余下载）；
 * - 支持 50MB 上限、30s 独立超时与 `AbortController` 取消；
 * - 若实际字节通过图片魔数校验，自动按聊天作用域键写入 `rememberScopedImImagePath`（防跨会话串图）。
 */
export declare function downloadOfficialImMedia(opts: DownloadOfficialImMediaOptions): Promise<DownloadOfficialImMediaResult>;
//# sourceMappingURL=media.d.ts.map