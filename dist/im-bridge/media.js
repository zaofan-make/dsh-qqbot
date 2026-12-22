/**
 * 官方 IM 入站媒体落盘器（P1 · 多平台通用：飞书 / Telegram / Discord / Slack 等）：
 * - 通过 `ctx.im.media.readFile(chatKey, '#seq.index')` 拉取官方连接器已鉴权的原始字节；
 * - **图片**：
 *   · 开启表情包收藏（`config.sticker.collectEnabled`）时直接进 `StickerStore.captureBuffer()`
 *     （共享魔数校验 / SHA-1 & dHash 去重 / 候选区清理 / 自动打标）；
 *   · 关闭收藏时原子写入 `<dataRoot>/.qqbot/attachments/im/<sha1>.<ext>`（位于 `inbound.ts` 受控目录内）；
 *   · 同步写入 `rememberImagePath(src, localPath)`，使后续 `handleInbound` 自动走本地路径与 `image-aggregate` 拼图，
 *     彻底避免把巨型原图 `ImageBlock` 永久堆在历史上下文里拖慢多轮上传，也天然兼容纯文本模型！
 * - **非图片（文件 / 语音 / 视频）**：
 *   · 原子写入 `<dataRoot>/.qqbot/attachments/im/<ts>-<index>-<safeName>` 并产出 `DownloadedFile[]`
 *     交给 `state.downloadedFiles` 与 `debounce.ts` 复用。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import { rememberImagePath } from '../features/image-path-cache.js';
import { recordImageUrl } from '../features/image-url-ledger.js';
import { getStickerStore } from '../features/sticker-store.js';
import { autoTagImage } from '../features/sticker-tagger.js';
const MAX_ITEMS_PER_MSG = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MEDIA_READ_TIMEOUT_MS = 15_000;
const MAX_CANDIDATES = 500;
const MAX_TRASH = 800;
function sniffImageExtAndMime(buf) {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { ext: 'png', mime: 'image/png' };
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return { ext: 'jpg', mime: 'image/jpeg' };
    }
    if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) {
        return { ext: 'gif', mime: 'image/gif' };
    }
    if (buf.length >= 12
        && buf.subarray(0, 4).toString('ascii') === 'RIFF'
        && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
        return { ext: 'webp', mime: 'image/webp' };
    }
    return undefined;
}
function sanitizeFilename(raw, fallback) {
    const base = basename(String(raw ?? '').replace(/\\/g, '/')).trim();
    const safe = base.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').replace(/^\.+/, '');
    return (safe && safe.length <= 120) ? safe : fallback;
}
function fallbackContentType(kind, mime) {
    if (mime && mime.trim())
        return mime.trim();
    if (kind === 'image')
        return 'image/jpeg';
    if (kind === 'audio')
        return 'audio/ogg';
    if (kind === 'video')
        return 'video/mp4';
    return 'file';
}
function decodeInlineDataUrl(src) {
    const m = /^data:([^;,]+)?;base64,(.+)$/i.exec(src.trim());
    if (!m)
        return undefined;
    try {
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length === 0 || buf.length > MAX_FILE_BYTES)
            return undefined;
        return { buf, mime: m[1]?.trim() };
    }
    catch {
        return undefined;
    }
}
async function writeAtomicFile(dest, buf) {
    const tmp = `${dest}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    try {
        await writeFile(tmp, buf);
        await rename(tmp, dest);
    }
    catch (err) {
        try {
            await unlink(tmp);
        }
        catch { /* ignore */ }
        throw err;
    }
}
/**
 * 把官方 IM 入站信封中的媒体元素落盘到本地受控目录，并产出与 QQ 管线 100% 同构的
 * `attachments` 与 `downloadedFiles`：
 * - 单项失败/超时绝不抛错阻断入站主链，优雅退化为媒体占位描述。
 */
export async function materializeOfficialMedia(env, im, config, logger) {
    if (!Array.isArray(env.media) || env.media.length === 0) {
        return { attachments: [], downloadedFiles: [] };
    }
    const dataRoot = dataRootOf(config);
    const attachDir = join(dataRoot, '.qqbot', 'attachments', 'im');
    const stickerDir = stickerDirOf(config);
    const rawEv = env.raw;
    const seq = typeof rawEv?.message?.seq === 'number' && rawEv.message.seq > 0 ? rawEv.message.seq : 0;
    const chatKey = env.platformRef.chatKey;
    const canReadFile = Boolean(env.platformRef.via === 'dsh-im'
        && seq > 0
        && chatKey
        && typeof im?.media?.readFile === 'function');
    const attachments = [];
    const downloadedFiles = [];
    const items = env.media.slice(0, MAX_ITEMS_PER_MSG);
    for (let i = 0; i < items.length; i += 1) {
        const m = items[i];
        const idx = i + 1;
        const src = String(m.src ?? '').trim();
        if (!src)
            continue;
        let buf;
        let mime = m.mime;
        if (canReadFile) {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), MEDIA_READ_TIMEOUT_MS);
            timer.unref?.();
            try {
                const res = await im.media.readFile(chatKey, `#${seq}.${idx}`, ac.signal);
                if (res?.data && res.data.byteLength > 0) {
                    buf = Buffer.from(res.data);
                    if (res.mime)
                        mime = res.mime;
                }
                else if (res?.skipped) {
                    logger.debug?.(`[im-bridge][media] 跳过下载 ${chatKey} #${seq}.${idx}: ${res.skipped}`);
                }
            }
            catch (err) {
                logger.debug?.(`[im-bridge][media] readFile 失败 ${chatKey} #${seq}.${idx}: ${err instanceof Error ? err.message : String(err)}`);
            }
            finally {
                clearTimeout(timer);
            }
        }
        else if (/^data:/i.test(src)) {
            const decoded = decodeInlineDataUrl(src);
            if (decoded) {
                buf = decoded.buf;
                if (decoded.mime)
                    mime = decoded.mime;
            }
        }
        if (m.kind === 'image') {
            const sniffed = buf ? sniffImageExtAndMime(buf) : undefined;
            const resolvedMime = sniffed?.mime || fallbackContentType('image', mime);
            const ext = sniffed?.ext || extname(m.name || '').replace(/^\./, '').slice(0, 5) || 'jpg';
            let localPath;
            if (buf && buf.length > 0 && buf.length <= MAX_IMAGE_BYTES) {
                if (config.sticker?.collectEnabled) {
                    try {
                        const store = getStickerStore(stickerDir, logger);
                        const cap = await store.captureBuffer(buf, {
                            sourceGroup: env.scope === 'group' ? env.peerId : undefined,
                            senderId: env.senderId,
                            senderName: env.senderName,
                            msgText: env.text ? env.text.slice(0, 120) : undefined,
                            sourceUrl: src,
                        }, resolvedMime, ext);
                        if (cap.id) {
                            recordImageUrl(stickerDir, cap.id, src);
                            const p = store.pathOf(cap.id);
                            if (p) {
                                localPath = p;
                                rememberImagePath(src, p);
                            }
                            if (cap.status === 'new') {
                                try {
                                    store.cleanupCandidates(MAX_CANDIDATES);
                                }
                                catch { /* ignore */ }
                                try {
                                    store.cleanupTrash(MAX_TRASH);
                                }
                                catch { /* ignore */ }
                                try {
                                    store.purgeTrashed();
                                }
                                catch { /* ignore */ }
                                if (localPath && config.sticker.autoTagEnabled !== false) {
                                    const tagPath = localPath;
                                    const tagId = cap.id;
                                    void (async () => {
                                        try {
                                            const tag = await autoTagImage(tagPath, config.sticker.visionCli ?? '', logger);
                                            if (tag)
                                                store.setDescTags(tagId, tag.tags, tag.desc);
                                        }
                                        catch { /* ignore */ }
                                    })();
                                }
                            }
                        }
                    }
                    catch (err) {
                        logger.debug?.(`[im-bridge][media] 表情包入库失败，回落临时附件落盘: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
                if (!localPath) {
                    try {
                        mkdirSync(attachDir, { recursive: true });
                        const hash = createHash('sha1').update(buf).digest('hex').slice(0, 16);
                        const dest = join(attachDir, `img-${hash}.${ext}`);
                        if (!existsSync(dest))
                            await writeAtomicFile(dest, buf);
                        localPath = dest;
                        rememberImagePath(src, dest);
                    }
                    catch (err) {
                        logger.debug?.(`[im-bridge][media] 图片落盘失败: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
            }
            attachments.push({
                url: src,
                content_type: resolvedMime,
                filename: sanitizeFilename(m.name, localPath ? basename(localPath) : `image_${idx}.${ext}`),
                size: buf?.length ?? 0,
            });
            continue;
        }
        // 非图片附件（文件 / 语音 / 视频）
        const ct = fallbackContentType(m.kind, mime);
        const defaultExt = m.kind === 'audio' ? '.ogg' : m.kind === 'video' ? '.mp4' : '.bin';
        const safeName = sanitizeFilename(m.name, `${m.kind}_${idx}${defaultExt}`);
        attachments.push({
            url: src,
            content_type: m.kind === 'file' ? 'file' : ct,
            filename: safeName,
            size: buf?.length ?? 0,
        });
        if (buf && buf.length > 0 && buf.length <= MAX_FILE_BYTES) {
            try {
                mkdirSync(attachDir, { recursive: true });
                const dest = join(attachDir, `${Date.now()}-${idx}-${safeName}`);
                await writeAtomicFile(dest, buf);
                downloadedFiles.push({
                    filename: safeName,
                    url: src,
                    localPath: dest,
                    displayPath: dest,
                    downloaded: true,
                });
            }
            catch (err) {
                logger.debug?.(`[im-bridge][media] 文件落盘失败 ${safeName}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    }
    return { attachments, downloadedFiles };
}
//# sourceMappingURL=media.js.map