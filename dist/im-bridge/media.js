/**
 * 官方 IM 入站媒体落盘与按需下载器（P1 / P1.5 · 多平台通用：飞书 / Telegram / Discord / Slack 等）：
 * - 通过 `ctx.im.media.readFile(chatKey, '#seq.index')` 拉取官方连接器已鉴权的原始字节；
 * - 统一紧凑引用格式：`im-media:#seq.index`（跨平台稳定、极短、不依赖外网直链）；
 * - **图片**：
 *   · 默认对齐 QQ 逻辑自动落盘：开启表情包收藏（`config.sticker.collectEnabled`）时进 `StickerStore.captureBuffer()`
 *     （共享魔数校验 / SHA-1 & dHash 去重 / 候选区清理 / 自动打标），否则落 `<dataRoot>/.qqbot/attachments/im/img-<sha1>.<ext>`；
 *   · 同时以 `im-media:#seq.index` 与原始 `src` 双键写入 `rememberImagePath`，使 `handleInbound` 与 `image-aggregate` 拼图自动命中本地路径；
 *   · 跳过下载或拉取失败时保留 `im-media:#seq.index`，AI 需要时可调 `download_im_media` 按需补下。
 * - **非图片（文件 / 语音 / 视频）**：
 *   · 官方 `dsh-im` 通道默认 **0 字节按需懒加载**：入站不自动下载，仅暴露 `im-media:#seq.index` + 文件名；
 *   · AI 真正需要查看/处理时，调用通道工具 `download_im_media` 经 `downloadOfficialImMedia()` 拉取落盘（带去重缓存、50MB 上限、30s 超时）。
 */
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync, } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve as resolvePath } from 'node:path';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import { lookupImagePath, rememberImagePath } from '../features/image-path-cache.js';
import { recordImageUrl } from '../features/image-url-ledger.js';
import { getStickerStore } from '../features/sticker-store.js';
import { autoTagImage } from '../features/sticker-tagger.js';
const MAX_ITEMS_PER_MSG = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_ON_DEMAND_BYTES = 50 * 1024 * 1024;
const MEDIA_READ_TIMEOUT_MS = 15_000;
const ON_DEMAND_TIMEOUT_MS = 30_000;
const MAX_CANDIDATES = 500;
const MAX_TRASH = 800;
const MAX_ATTACH_DIR_FILES = 200;
const ATTACH_PRUNE_MIN_AGE_MS = 5 * 60_000;
const MAX_FILENAME_UTF8_BYTES = 120;
const MAX_ON_DEMAND_CACHE = 400;
const IM_IMAGE_INDEX_FILE = 'im-image-index.jsonl';
const IM_IMAGE_INDEX_MAX_ENTRIES = 1000;
const IM_IMAGE_INDEX_COMPACT_BYTES = 512 * 1024;
const VALID_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const MIME_TO_EXT = {
    'image/png': '.png',
    'image/jpg': '.jpg',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/bmp': '.bmp',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'video/x-matroska': '.mkv',
    'audio/ogg': '.ogg',
    'audio/opus': '.opus',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/mp4': '.m4a',
    'audio/amr': '.amr',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'text/csv': '.csv',
    'application/json': '.json',
    'application/zip': '.zip',
    'application/x-tar': '.tar',
    'application/gzip': '.gz',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
};
/** 构造官方 IM 媒体的紧凑短引用（用于上下文、群历史与 download_im_media 工具） */
export function formatOfficialMediaRef(seq, index) {
    return `im-media:#${Math.max(1, Math.floor(seq))}.${Math.max(1, Math.floor(index))}`;
}
/**
 * 严格校验并规范化官方 IM 媒体引用。
 * 允许 `im-media:#63.1` / `#63.1` / `63.1` / `#63`（缺省 index=1），拒绝任何路径遍历或外部 URL。
 * @returns 规范化的 `#seq.index`（供 `ctx.im.media.readFile` 直接使用），非法返回 `undefined`。
 */
export function parseOfficialMediaRef(raw) {
    const s = String(raw ?? '').trim();
    const m = /^(?:im-media:)?#?(\d{1,12})(?:\.(\d{1,4}))?$/i.exec(s);
    if (!m)
        return undefined;
    const seq = Number(m[1]);
    const index = m[2] ? Number(m[2]) : 1;
    if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(index) || index < 1) {
        return undefined;
    }
    return `#${seq}.${index}`;
}
/**
 * 统一判定当前入站信封能否通过官方 `ctx.im.media.readFile` 按需读取媒体。
 * `materializeOfficialMedia()` 与 `pipeline.ts` 复用同一判据，防止 `forceWake` 回退条件分叉。
 */
export function canReadOfficialMedia(env, im) {
    const rawEv = env.raw;
    const seq = typeof rawEv?.message?.seq === 'number' && rawEv.message.seq > 0 ? rawEv.message.seq : 0;
    return Boolean(env.platformRef.via === 'dsh-im'
        && seq > 0
        && env.platformRef.chatKey
        && typeof im?.media?.readFile === 'function');
}
/**
 * 构造绑定机器人与聊天坐标（chatKey）的内部图片缓存键：
 * 对外仍保持紧凑短引用 `im-media:#seq.idx`，对内严禁使用无作用域裸键，彻底封死跨群/跨私聊串图与越权解析。
 */
export function scopedImMediaCacheKey(chatKey, ref) {
    const ck = String(chatKey ?? '').trim();
    const r = String(ref ?? '').trim();
    if (!ck || !r)
        return undefined;
    if (/^im-media:/i.test(r)) {
        const cid = parseOfficialMediaRef(r);
        return cid ? `im-media@${ck}::${cid}` : undefined;
    }
    if (/^satori:/i.test(r)) {
        return `satori@${ck}::${r}`;
    }
    return undefined;
}
const imImageIndexCache = new Map();
/** 独立持久化图片作用域索引位于 `.qqbot/` 顶层，避免落入 `attachments/im/` 被 `pruneAttachDir()` 滚动误删 */
function imImageIndexPath(dataRoot) {
    return join(resolvePath(dataRoot), '.qqbot', IM_IMAGE_INDEX_FILE);
}
function compactImImageIndex(file) {
    try {
        const raw = readFileSync(file, 'utf8');
        const uniq = new Map();
        for (const line of raw.split('\n')) {
            const t = line.trim();
            if (!t)
                continue;
            try {
                const o = JSON.parse(t);
                if (typeof o.k === 'string' && typeof o.p === 'string' && o.k && o.p) {
                    uniq.delete(o.k);
                    uniq.set(o.k, {
                        k: o.k,
                        p: o.p,
                        ...(typeof o.sid === 'string' && o.sid ? { sid: o.sid } : {}),
                        ...(typeof o.sdir === 'string' && o.sdir ? { sdir: o.sdir } : {}),
                        at: Number(o.at) || 0,
                    });
                }
            }
            catch { /* skip corrupt line */ }
        }
        const kept = [...uniq.values()].slice(-IM_IMAGE_INDEX_MAX_ENTRIES);
        const tmp = join(dirname(file), `.tmp-${Date.now()}-${randomBytes(2).toString('hex')}-${basename(file)}`);
        writeFileSync(tmp, kept.map((x) => JSON.stringify(x)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
        renameSync(tmp, file);
        imImageIndexCache.delete(file);
    }
    catch { /* ignore */ }
}
function loadImImageIndex(file) {
    let sig = 'missing';
    try {
        const st = statSync(file);
        sig = `${st.mtimeMs}:${st.size}`;
    }
    catch {
        imImageIndexCache.delete(file);
        return new Map();
    }
    const hit = imImageIndexCache.get(file);
    if (hit && hit.sig === sig)
        return hit.map;
    const map = new Map();
    try {
        const raw = readFileSync(file, 'utf8');
        for (const line of raw.split('\n')) {
            const t = line.trim();
            if (!t)
                continue;
            try {
                const o = JSON.parse(t);
                if (typeof o.k === 'string' && typeof o.p === 'string' && o.k && o.p) {
                    map.set(o.k, {
                        p: o.p,
                        ...(typeof o.sid === 'string' && o.sid ? { sid: o.sid } : {}),
                        ...(typeof o.sdir === 'string' && o.sdir ? { sdir: o.sdir } : {}),
                    });
                }
            }
            catch { /* skip corrupt line */ }
        }
    }
    catch { /* ignore */ }
    imImageIndexCache.set(file, { sig, map });
    return map;
}
/**
 * 以聊天作用域键登记官方 IM 图片本地路径（同步写入内存缓存 + 实例隔离持久索引，不污染 image-url-ledger.jsonl）。
 * 传入 `stickerMeta` 时同步保存 `stickerId` + `stickerDir`，使候选图片 promote/markUsed 搬层后仍能精准找回最新路径。
 */
export function rememberScopedImImagePath(dataRoot, chatKey, ref, localPath, stickerMeta) {
    const key = scopedImMediaCacheKey(chatKey, ref);
    const lp = String(localPath ?? '').trim();
    if (!key || !lp)
        return;
    rememberImagePath(key, lp);
    const root = String(dataRoot ?? '').trim();
    if (!root)
        return;
    const file = imImageIndexPath(root);
    const sid = String(stickerMeta?.stickerId ?? '').trim();
    const sdir = String(stickerMeta?.stickerDir ?? '').trim();
    try {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, JSON.stringify({
            k: key,
            p: lp,
            ...(sid ? { sid } : {}),
            ...(sdir ? { sdir } : {}),
            at: Date.now(),
        }) + '\n', 'utf8');
        imImageIndexCache.delete(file);
        if (statSync(file).size > IM_IMAGE_INDEX_COMPACT_BYTES) {
            compactImImageIndex(file);
        }
    }
    catch { /* ignore */ }
}
/**
 * 按聊天作用域键查询官方 IM 图片本地路径：
 * 内存缓存 → 实例隔离持久索引（旧绝对路径失效时，若记有 `stickerId` 自动通过 `StickerStore.pathOf()` 跨搬层恢复最新位置）。
 */
export function lookupScopedImImagePath(dataRoot, chatKey, ref, logger, fallbackStickerDir) {
    const key = scopedImMediaCacheKey(chatKey, ref);
    if (!key)
        return undefined;
    const mem = lookupImagePath(key, logger);
    if (mem)
        return mem;
    const root = String(dataRoot ?? '').trim();
    if (!root)
        return undefined;
    const map = loadImImageIndex(imImageIndexPath(root));
    const entry = map.get(key);
    if (!entry)
        return undefined;
    if (entry.p && existsSync(entry.p)) {
        rememberImagePath(key, entry.p);
        return entry.p;
    }
    // 候选图 promote / markUsed 搬层后旧绝对路径失效：按已保存的 stickerId + stickerDir 动态解析最新位置
    const sdir = entry.sdir || String(fallbackStickerDir ?? '').trim();
    if (entry.sid && sdir) {
        try {
            const moved = getStickerStore(sdir, logger).pathOf(entry.sid);
            if (moved && existsSync(moved)) {
                rememberImagePath(key, moved);
                return moved;
            }
        }
        catch { /* ignore */ }
    }
    return undefined;
}
/** 仅读文件头前 16 字节做同步图片魔数嗅探（磁盘缓存恢复时验证真实内容而非盲信后缀） */
function sniffImageFileHeader(filePath) {
    let fd;
    try {
        fd = openSync(filePath, 'r');
        const buf = Buffer.alloc(16);
        const n = readSync(fd, buf, 0, 16, 0);
        return n > 0 ? sniffImageExtAndMime(buf.subarray(0, n)) : undefined;
    }
    catch {
        return undefined;
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { /* ignore */ }
        }
    }
}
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
    if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
        return { ext: 'bmp', mime: 'image/bmp' };
    }
    return undefined;
}
/** 按 UTF-8 字节上限清洗并截断文件名（保留后缀），防 Linux/macOS 中文长名触发 ENAMETOOLONG */
function sanitizeFilename(raw, fallback) {
    const base = basename(String(raw ?? '').replace(/\\/g, '/')).trim();
    const safe = base.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').replace(/^\.+/, '');
    if (!safe)
        return fallback;
    if (Buffer.byteLength(safe, 'utf8') <= MAX_FILENAME_UTF8_BYTES)
        return safe;
    const rawExt = extname(safe);
    const ext = (rawExt && Buffer.byteLength(rawExt, 'utf8') <= 16) ? rawExt : '';
    const stem = ext ? safe.slice(0, safe.length - ext.length) : safe;
    const maxStemBytes = Math.max(8, MAX_FILENAME_UTF8_BYTES - Buffer.byteLength(ext, 'utf8'));
    let out = '';
    let used = 0;
    for (const ch of stem) {
        const b = Buffer.byteLength(ch, 'utf8');
        if (used + b > maxStemBytes)
            break;
        out += ch;
        used += b;
    }
    const finalName = `${out || 'file'}${ext}`;
    return Buffer.byteLength(finalName, 'utf8') <= MAX_FILENAME_UTF8_BYTES ? finalName : fallback;
}
/** 轻量滚动清理受控附件目录（仅跳过 .tmp- 前缀原子写临时文件，且保护 5 分钟内新文件防影响在途防抖窗口） */
async function pruneAttachDir(attachDir, maxFiles = MAX_ATTACH_DIR_FILES) {
    try {
        const names = readdirSync(attachDir).filter((n) => !n.startsWith('.tmp-'));
        if (names.length <= maxFiles)
            return;
        const now = Date.now();
        const entries = [];
        for (const n of names) {
            const full = join(attachDir, n);
            try {
                const st = statSync(full);
                if (st.isFile())
                    entries.push({ path: full, mtimeMs: st.mtimeMs });
            }
            catch { /* ignore */ }
        }
        if (entries.length <= maxFiles)
            return;
        entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const excess = entries.length - maxFiles;
        let deleted = 0;
        for (const e of entries) {
            if (deleted >= excess)
                break;
            if (now - e.mtimeMs < ATTACH_PRUNE_MIN_AGE_MS)
                continue;
            try {
                await unlink(e.path);
                deleted += 1;
            }
            catch { /* ignore */ }
        }
    }
    catch { /* ignore */ }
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
async function writeAtomicFile(dest, buf, signal) {
    const tmp = join(dirname(dest), `.tmp-${Date.now()}-${randomBytes(3).toString('hex')}-${basename(dest)}`);
    try {
        await writeFile(tmp, buf);
        if (signal?.aborted) {
            try {
                await unlink(tmp);
            }
            catch { /* ignore */ }
            return false;
        }
        await rename(tmp, dest);
        return true;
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
export async function materializeOfficialMedia(env, im, config, logger, opts) {
    if (!Array.isArray(env.media) || env.media.length === 0) {
        return { attachments: [], downloadedFiles: [] };
    }
    const dataRoot = dataRootOf(config);
    const attachDir = join(dataRoot, '.qqbot', 'attachments', 'im');
    const stickerDir = stickerDirOf(config);
    const rawEv = env.raw;
    const seq = typeof rawEv?.message?.seq === 'number' && rawEv.message.seq > 0 ? rawEv.message.seq : 0;
    const chatKey = env.platformRef.chatKey;
    const canReadFile = canReadOfficialMedia(env, im);
    const attachments = [];
    const downloadedFiles = [];
    const items = env.media.slice(0, MAX_ITEMS_PER_MSG);
    let wroteToAttachDir = false;
    for (let i = 0; i < items.length; i += 1) {
        const m = items[i];
        const idx = i + 1;
        const src = String(m.src ?? '').trim();
        if (!src && !canReadFile)
            continue;
        const mediaRef = canReadFile ? formatOfficialMediaRef(seq, idx) : src;
        // 官方 dsh-im 通道（支持 im.media.readFile）的非图片附件默认按需下载，0 字节预拉；
        // 若原事件已自带可解码内联 data: 载荷、显式开启 eagerNonImage 或无 readFile，则保留入站落盘。
        const hasInlineData = /^data:/i.test(src);
        const skipDownload = m.kind === 'image'
            ? opts?.skipImageDownload === true
            : (opts?.skipNonImageDownload === true || (canReadFile && opts?.eagerNonImage !== true && !hasInlineData));
        let buf;
        let mime = m.mime;
        if (!skipDownload) {
            if (canReadFile) {
                const ac = new AbortController();
                let timer;
                try {
                    const readPromise = im.media.readFile(chatKey, `#${seq}.${idx}`, ac.signal);
                    void readPromise.catch(() => { });
                    const timeoutPromise = new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            ac.abort();
                            reject(new Error(`readFile timeout (${MEDIA_READ_TIMEOUT_MS}ms)`));
                        }, MEDIA_READ_TIMEOUT_MS);
                        timer.unref?.();
                    });
                    const res = await Promise.race([readPromise, timeoutPromise]);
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
                    if (timer)
                        clearTimeout(timer);
                }
            }
            // 独立回退：readFile 未取到字节但 src 为 data: 内联载荷时尝试解码
            if (!buf && /^data:/i.test(src)) {
                const decoded = decodeInlineDataUrl(src);
                if (decoded) {
                    buf = decoded.buf;
                    if (decoded.mime)
                        mime = decoded.mime;
                }
            }
        }
        if (m.kind === 'image') {
            const sniffed = buf ? sniffImageExtAndMime(buf) : undefined;
            const resolvedMime = sniffed?.mime || fallbackContentType('image', mime);
            const rawExt = extname(m.name || '').replace(/^\./, '').replace(/[^a-z0-9]/gi, '').slice(0, 5).toLowerCase();
            const ext = sniffed?.ext || rawExt || 'jpg';
            let localPath;
            if (buf && buf.length > 0 && buf.length <= MAX_IMAGE_BYTES) {
                if (!sniffed) {
                    // 魔数未通过校验（可能是错误页 HTML / 损坏字节）：绝不落盘、绝不写入 image-path-cache 污染后续拼图
                    logger.debug?.(`[im-bridge][media] 图片魔数校验失败（${buf.length}B），跳过落盘与路径缓存: ${src.slice(0, 80)}`);
                }
                else {
                    if (config.sticker?.collectEnabled) {
                        try {
                            const store = getStickerStore(stickerDir, logger);
                            const cap = await store.captureBuffer(buf, {
                                sourceGroup: env.scope === 'group' ? env.peerId : undefined,
                                senderId: env.senderId,
                                senderName: env.senderName,
                                msgText: env.text ? env.text.slice(0, 120) : undefined,
                                sourceUrl: mediaRef,
                            }, resolvedMime, ext);
                            if (cap.id) {
                                if (/^https?:\/\//i.test(src))
                                    recordImageUrl(stickerDir, cap.id, src);
                                const p = store.pathOf(cap.id);
                                if (p) {
                                    localPath = p;
                                    const meta = { stickerId: cap.id, stickerDir };
                                    if (canReadFile) {
                                        rememberScopedImImagePath(dataRoot, chatKey, mediaRef, p, meta);
                                        if (src && /^satori:/i.test(src))
                                            rememberScopedImImagePath(dataRoot, chatKey, src, p, meta);
                                    }
                                    else if (/^satori:/i.test(src) && chatKey) {
                                        rememberScopedImImagePath(dataRoot, chatKey, src, p, meta);
                                    }
                                    else if (src) {
                                        rememberImagePath(src, p);
                                    }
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
                            if (!existsSync(dest)) {
                                await writeAtomicFile(dest, buf);
                                wroteToAttachDir = true;
                            }
                            localPath = dest;
                            if (canReadFile) {
                                rememberScopedImImagePath(dataRoot, chatKey, mediaRef, dest);
                                if (src && /^satori:/i.test(src))
                                    rememberScopedImImagePath(dataRoot, chatKey, src, dest);
                            }
                            else if (/^satori:/i.test(src) && chatKey) {
                                rememberScopedImImagePath(dataRoot, chatKey, src, dest);
                            }
                            else if (src) {
                                rememberImagePath(src, dest);
                            }
                        }
                        catch (err) {
                            logger.debug?.(`[im-bridge][media] 图片落盘失败: ${err instanceof Error ? err.message : String(err)}`);
                        }
                    }
                }
            }
            else if (buf && buf.length > MAX_IMAGE_BYTES) {
                logger.debug?.(`[im-bridge][media] 图片超过大小上限（${buf.length} > ${MAX_IMAGE_BYTES}），跳过落盘`);
            }
            attachments.push({
                url: mediaRef,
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
            url: mediaRef,
            content_type: m.kind === 'file' ? 'file' : ct,
            filename: safeName,
            size: buf?.length ?? 0,
        });
        if (buf && buf.length > MAX_FILE_BYTES) {
            logger.debug?.(`[im-bridge][media] 附件超过大小上限（${buf.length} > ${MAX_FILE_BYTES}），跳过落盘: ${safeName}`);
            downloadedFiles.push({
                filename: safeName,
                url: mediaRef,
                localPath: '',
                displayPath: '',
                downloaded: false,
            });
        }
        else if (buf && buf.length > 0) {
            try {
                mkdirSync(attachDir, { recursive: true });
                const uniq = randomBytes(3).toString('hex');
                const dest = join(attachDir, `${Date.now()}-${idx}-${uniq}-${safeName}`);
                await writeAtomicFile(dest, buf);
                wroteToAttachDir = true;
                downloadedFiles.push({
                    filename: safeName,
                    url: mediaRef,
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
    if (wroteToAttachDir) {
        void pruneAttachDir(attachDir);
    }
    return { attachments, downloadedFiles };
}
const onDemandCache = new Map();
const onDemandInflight = new Map();
function rememberOnDemandCache(key, entry) {
    onDemandCache.delete(key);
    onDemandCache.set(key, entry);
    while (onDemandCache.size > MAX_ON_DEMAND_CACHE) {
        const oldest = onDemandCache.keys().next().value;
        if (!oldest)
            break;
        onDemandCache.delete(oldest);
    }
}
function extFromMime(mime) {
    const base = String(mime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    return MIME_TO_EXT[base] ?? '';
}
const EXT_TO_MIME_FALLBACK = {
    ...Object.fromEntries(Object.entries(MIME_TO_EXT).map(([m, e]) => [e, m])),
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
};
function mimeFromFilename(filename) {
    const ext = extname(filename).toLowerCase();
    return EXT_TO_MIME_FALLBACK[ext] ?? 'application/octet-stream';
}
function findExistingOnDemandFile(attachDir, prefix) {
    try {
        if (!existsSync(attachDir))
            return undefined;
        const names = readdirSync(attachDir);
        for (const n of names) {
            if (!n.startsWith(prefix))
                continue;
            const full = join(attachDir, n);
            try {
                const st = statSync(full);
                if (st.isFile() && st.size > 0)
                    return { localPath: full, bytes: st.size };
            }
            catch { /* ignore */ }
        }
    }
    catch { /* ignore */ }
    return undefined;
}
/**
 * 按需从官方 `dsh-im` 连接器拉取单条媒体附件并落盘到当前实例的受控目录 `<dataRoot>/.qqbot/attachments/im/`。
 * - 仅允许当前会话绑定的 `chatKey` + 合法 `#seq.index`（严格白名单校验，防路径遍历与 SSRF）；
 * - 带内存 + 磁盘双层幂等缓存与并发去重（同一媒体重复调用 0 次冗余下载）；
 * - 支持 50MB 上限、30s 独立超时与 `AbortController` 取消；
 * - 若实际字节通过图片魔数校验，自动按聊天作用域键写入 `rememberScopedImImagePath`（防跨会话串图）。
 */
export async function downloadOfficialImMedia(opts) {
    const rawRef = String(opts.ref ?? '').trim();
    const canonicalId = parseOfficialMediaRef(rawRef);
    if (!canonicalId) {
        return { ok: false, ref: rawRef, error: '无效的媒体引用格式（应为 im-media:#seq.index 或 #seq.index）' };
    }
    const ref = `im-media:${canonicalId}`;
    const chatKey = String(opts.chatKey ?? '').trim();
    if (!chatKey) {
        return { ok: false, ref, error: '当前会话缺少官方 IM 聊天坐标（chatKey）' };
    }
    const rawRoot = String(opts.dataRoot ?? '').trim();
    if (!rawRoot) {
        return { ok: false, ref, error: '当前实例缺少数据目录配置（dataRoot）' };
    }
    if (!opts.im?.media || typeof opts.im.media.readFile !== 'function') {
        return { ok: false, ref, error: '当前 DSH 环境未提供官方 IM 媒体读取服务（ctx.im.media.readFile）' };
    }
    const resolvedDataRoot = resolvePath(rawRoot);
    const attachDir = join(resolvedDataRoot, '.qqbot', 'attachments', 'im');
    const cacheKey = `${resolvedDataRoot}\0${chatKey}\0${canonicalId}`;
    const fileHash = createHash('sha1').update(`${chatKey}|${canonicalId}`).digest('hex').slice(0, 12);
    const filePrefix = `od-${fileHash}-`;
    const hit = onDemandCache.get(cacheKey);
    if (hit && existsSync(hit.localPath)) {
        if (hit.isVerifiedImage) {
            // 首次落盘 / 磁盘命中已写入持久索引，内存命中仅续命内存 TTL，避免重复写盘追加行
            const scopedKey = scopedImMediaCacheKey(chatKey, ref);
            if (scopedKey)
                rememberImagePath(scopedKey, hit.localPath);
        }
        return {
            ok: true,
            ref,
            canonicalId,
            localPath: hit.localPath,
            filename: hit.filename,
            mime: hit.mime,
            bytes: hit.bytes,
            cached: true,
        };
    }
    const diskHit = findExistingOnDemandFile(attachDir, filePrefix);
    if (diskHit) {
        const filename = basename(diskHit.localPath).slice(filePrefix.length) || basename(diskHit.localPath);
        // 磁盘命中必须重验前 16 字节真实魔数，不盲信文件名后缀；未通过图片魔数校验的伪造图片后缀一律回落 application/octet-stream
        const sniffed = sniffImageFileHeader(diskHit.localPath);
        // 沿用原有 10 MiB 图片落盘/聚合上限：超过 MAX_IMAGE_BYTES 的巨图仍可供工具返回本地路径，但不自动登记进图片聚合索引
        const isVerifiedImage = Boolean(sniffed) && diskHit.bytes <= MAX_IMAGE_BYTES;
        const guessedMime = mimeFromFilename(filename);
        const mime = sniffed?.mime ?? (guessedMime.startsWith('image/') ? 'application/octet-stream' : guessedMime);
        if (isVerifiedImage) {
            rememberScopedImImagePath(resolvedDataRoot, chatKey, ref, diskHit.localPath);
        }
        const entry = {
            localPath: diskHit.localPath,
            filename,
            mime,
            bytes: diskHit.bytes,
            isVerifiedImage,
        };
        rememberOnDemandCache(cacheKey, entry);
        return {
            ok: true,
            ref,
            canonicalId,
            localPath: entry.localPath,
            filename: entry.filename,
            mime: entry.mime,
            bytes: entry.bytes,
            cached: true,
        };
    }
    if (opts.signal?.aborted) {
        return { ok: false, ref, error: '下载已取消' };
    }
    const awaitWithCallerSignal = (entry) => {
        entry.waiters += 1;
        const callerSignal = opts.signal;
        if (!callerSignal) {
            return entry.promise.finally(() => {
                entry.waiters = Math.max(0, entry.waiters - 1);
            });
        }
        return new Promise((resolve) => {
            let settled = false;
            const onAbort = () => {
                if (settled)
                    return;
                settled = true;
                entry.waiters = Math.max(0, entry.waiters - 1);
                // 仅当全部等待者均取消时才中止底层共享读取并立即移出在途表，防止后续新重试加入已中止任务
                if (entry.waiters === 0) {
                    entry.ac.abort();
                    if (onDemandInflight.get(cacheKey) === entry)
                        onDemandInflight.delete(cacheKey);
                }
                resolve({ ok: false, ref, error: '下载已取消' });
            };
            if (callerSignal.aborted) {
                onAbort();
                return;
            }
            callerSignal.addEventListener('abort', onAbort, { once: true });
            void entry.promise.then((res) => {
                if (settled)
                    return;
                settled = true;
                callerSignal.removeEventListener('abort', onAbort);
                entry.waiters = Math.max(0, entry.waiters - 1);
                resolve(res);
            });
        });
    };
    const pending = onDemandInflight.get(cacheKey);
    if (pending && !pending.ac.signal.aborted)
        return awaitWithCallerSignal(pending);
    const ac = new AbortController();
    const entry = {
        ac,
        waiters: 0,
        promise: undefined,
    };
    entry.promise = (async () => {
        // 确保 onDemandInflight.set(cacheKey, entry) 永远先于 readFile 与 finally.delete 执行，防宿主同步抛错永久卡死在途表
        await Promise.resolve();
        let timer;
        let timedOut = false;
        const timeoutMsg = `下载超时 (${Math.round(ON_DEMAND_TIMEOUT_MS / 1000)}s)`;
        try {
            if (ac.signal.aborted) {
                return { ok: false, ref, error: '下载已取消' };
            }
            const readPromise = Promise.resolve().then(() => opts.im.media.readFile(chatKey, canonicalId, ac.signal));
            void readPromise.catch(() => { });
            const timeoutPromise = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    timedOut = true;
                    ac.abort();
                    reject(new Error(timeoutMsg));
                }, ON_DEMAND_TIMEOUT_MS);
                timer.unref?.();
            });
            const res = await Promise.race([readPromise, timeoutPromise]);
            if (timedOut)
                return { ok: false, ref, error: timeoutMsg };
            if (ac.signal.aborted)
                return { ok: false, ref, error: '下载已取消' };
            if (!res) {
                return { ok: false, ref, error: '未找到对应媒体记录（可能已超出官方存储保留期或不属于当前会话）' };
            }
            if (res.skipped) {
                return { ok: false, ref, error: `官方媒体服务跳过下载: ${res.skipped}` };
            }
            if (!res.data || res.data.byteLength === 0) {
                return { ok: false, ref, error: '拉取到的媒体字节为空' };
            }
            if (res.data.byteLength > MAX_ON_DEMAND_BYTES) {
                return {
                    ok: false,
                    ref,
                    error: `文件过大（${(res.data.byteLength / 1048576).toFixed(1)}MB），超过按需下载上限 ${Math.round(MAX_ON_DEMAND_BYTES / 1048576)}MB`,
                };
            }
            const buf = Buffer.from(res.data);
            const sniffed = sniffImageExtAndMime(buf);
            // 沿用 10 MiB 图片自动聚合上限：>10 MiB 但 <=50 MiB 的大图仍允许按需落盘返回，但不登记进自动图片索引
            const isVerifiedImage = Boolean(sniffed) && buf.length <= MAX_IMAGE_BYTES;
            const mime = sniffed?.mime || String(res.mime ?? res.ref?.mime ?? '').trim() || 'application/octet-stream';
            const inferredExt = sniffed ? `.${sniffed.ext}` : extFromMime(mime);
            // 优先信任连接器返回的真实文件名，缺失时才回退调用方建议名
            const rawName = String(res.ref?.name ?? '').trim() || String(opts.filename ?? '').trim();
            const seqSlug = canonicalId.replace(/^#/, '').replace(/\./g, '_');
            let safeName = sanitizeFilename(rawName, `media_${seqSlug}${inferredExt || '.bin'}`);
            const curExt = extname(safeName).toLowerCase();
            if (sniffed && !VALID_IMAGE_EXTS.has(curExt)) {
                // 真实字节已验证为图片但后缀非法（如模型误传 report.pdf），强制纠正为真实图片扩展名
                const stem = curExt ? safeName.slice(0, -curExt.length) : safeName;
                safeName = sanitizeFilename(`${stem || `media_${seqSlug}`}.${sniffed.ext}`, `media_${seqSlug}.${sniffed.ext}`);
            }
            else if (!curExt && inferredExt) {
                safeName = sanitizeFilename(`${safeName}${inferredExt}`, safeName);
            }
            // 预留 `od-<12hex>-` 前缀空间，确保完整文件名不超 UTF-8 字节限制
            const maxSuffix = MAX_FILENAME_UTF8_BYTES - Buffer.byteLength(filePrefix, 'utf8');
            if (Buffer.byteLength(safeName, 'utf8') > maxSuffix) {
                const ext = extname(safeName);
                const keepExt = ext && Buffer.byteLength(ext, 'utf8') <= 16 ? ext : '';
                let trimmed = '';
                let used = 0;
                const limit = Math.max(8, maxSuffix - Buffer.byteLength(keepExt, 'utf8'));
                for (const ch of safeName.slice(0, safeName.length - keepExt.length)) {
                    const b = Buffer.byteLength(ch, 'utf8');
                    if (used + b > limit)
                        break;
                    trimmed += ch;
                    used += b;
                }
                safeName = `${trimmed || 'file'}${keepExt}`;
            }
            if (timedOut)
                return { ok: false, ref, error: timeoutMsg };
            if (ac.signal.aborted)
                return { ok: false, ref, error: '下载已取消' };
            mkdirSync(attachDir, { recursive: true });
            const dest = join(attachDir, `${filePrefix}${safeName}`);
            const writePromise = writeAtomicFile(dest, buf, ac.signal);
            void writePromise.catch(() => { });
            const committed = await Promise.race([writePromise, timeoutPromise]);
            if (timedOut)
                return { ok: false, ref, error: timeoutMsg };
            if (!committed || ac.signal.aborted) {
                return { ok: false, ref, error: '下载已取消' };
            }
            void pruneAttachDir(attachDir);
            if (isVerifiedImage) {
                rememberScopedImImagePath(resolvedDataRoot, chatKey, ref, dest);
                if (res.ref?.src && /^satori:/i.test(res.ref.src)) {
                    rememberScopedImImagePath(resolvedDataRoot, chatKey, res.ref.src, dest);
                }
            }
            const cacheEntry = {
                localPath: dest,
                filename: safeName,
                mime,
                bytes: buf.length,
                isVerifiedImage,
            };
            rememberOnDemandCache(cacheKey, cacheEntry);
            opts.logger?.debug?.(`[im-bridge][media] 按需下载完成 ${chatKey} ${canonicalId} -> ${dest} (${buf.length}B)`);
            return {
                ok: true,
                ref,
                canonicalId,
                localPath: cacheEntry.localPath,
                filename: cacheEntry.filename,
                mime: cacheEntry.mime,
                bytes: cacheEntry.bytes,
                cached: false,
            };
        }
        catch (err) {
            if (timedOut)
                return { ok: false, ref, error: timeoutMsg };
            if (ac.signal.aborted)
                return { ok: false, ref, error: '下载已取消' };
            return { ok: false, ref, error: err instanceof Error ? err.message : String(err) };
        }
        finally {
            if (timer)
                clearTimeout(timer);
            if (onDemandInflight.get(cacheKey) === entry)
                onDemandInflight.delete(cacheKey);
        }
    })();
    onDemandInflight.set(cacheKey, entry);
    return awaitWithCallerSignal(entry);
}
//# sourceMappingURL=media.js.map