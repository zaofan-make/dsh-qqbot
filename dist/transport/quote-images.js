/**
 * 被引用消息里的**图片预取**（2026-10-01 主人要求：「为什么没尽可能地转换成本地路径」）。
 *
 * 场景：有人引用一张图问"这是啥" —— 那张图我们**可能从没收藏过**（别人发的、闸门外、采集关过），
 *   image-path-cache 与图库台账都查不到 → 引用块里只能回退 QQ 的长链接
 *   （`multimedia.nt.qq.com.cn/download?…&rkey=…`，又长又会过期，AI 读不了图）。
 *
 * 做法：入站时（引用解析之后、**拼上下文之前**）异步把被引用的图片**下载到本地**
 *   `{dataRoot}/.qqbot/referenced/<sha1>.<ext>`，并 `rememberImagePath(url → 本地路径)` ——
 *   之后同步的 buildQuotePart / media-history 就能给出本地路径，AI 直接读图。
 *
 * 边界：只处理 http(s) 的**图片**附件；最多 {@link MAX_IMAGES} 张、每张 {@link TIMEOUT_MS} 超时；
 *   已缓存过的直接跳过；任何失败都静默（引用块照旧回退 URL，不影响主链）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lookupImagePath, rememberImagePath } from '../features/image-path-cache.js';
/** 一次最多预取几张（防有人引用一堆图拖慢入站） */
const MAX_IMAGES = 3;
/** 单张下载超时 */
const TIMEOUT_MS = 8000;
/**
 * 预取目录里保留多少天（★ 2026-11-14 修：原来**只写不删**，长跑后 `.qqbot/referenced/` 会无限涨）。
 * 内容寻址（sha1）所以同一张图不会重复写入；这里只负责回收"再也不会被引用到"的旧文件。
 * 每 24 小时最多清理一次，避免每次入站都读目录。
 */
const KEEP_DAYS = 7;
const PRUNE_INTERVAL_MS = 24 * 3600 * 1000;
// ★★ 2026-11-14（CodeRabbit）：**按目录分别记**清理时间 ——
//   原来是模块级单值，同进程两个实例共用：A 清理后 24h 内 B 直接 return，
//   B 的过期图片会长期留在盘上（今天一整天的老毛病：模块级状态没按实例分桶）。
const lastPruneAtByDir = new Map();
function isImageAtt(a) {
    const ct = String(a?.contentType ?? '').toLowerCase();
    const url = String(a?.url ?? '');
    if (ct.startsWith('image/'))
        return true;
    // contentType 不可信（QQ 群聊图片实测会报 'file'）→ 再用文件名 / URL 扩展名兜底
    const name = String(a?.filename ?? url).split(/[?#]/)[0] ?? '';
    return /\.(jpe?g|png|gif|webp|bmp)$/i.test(name);
}
function extOf(a) {
    const ct = String(a?.contentType ?? '').toLowerCase();
    if (ct.includes('png'))
        return '.png';
    if (ct.includes('gif'))
        return '.gif';
    if (ct.includes('webp'))
        return '.webp';
    if (ct.includes('bmp'))
        return '.bmp';
    const name = String(a?.filename ?? a?.url ?? '').split(/[?#]/)[0] ?? '';
    const m = name.match(/\.(jpe?g|png|gif|webp|bmp)$/i);
    return m && m[1] ? '.' + m[1].toLowerCase() : '.jpg';
}
/** 按最终路径共享的「在途写入」—— 同进程并发 peer 引用同内容时只落一次盘 */
const inflightWrites = new Map();
/** 写唯一临时文件再原子发布（同路径并发时共享同一个 Promise） */
async function publishFile(file, buf) {
    const existing = inflightWrites.get(file);
    if (existing) {
        await existing;
        return;
    }
    const task = (async () => {
        const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        try {
            await writeFile(tmp, buf);
            await rename(tmp, file);
        }
        finally {
            try {
                await unlink(tmp);
            }
            catch { /* rename 成功后已不存在 */ }
        }
    })();
    inflightWrites.set(file, task);
    try {
        await task;
    }
    finally {
        inflightWrites.delete(file);
    }
}
/**
 * 把被引用的图片预取到本地（幂等；已缓存/非图片/非 http 的直接跳过）。
 *
 * ★ Batch 3.3：**并发下载**（原来 `for + await` 串行，引用 3 张图要 3 个 RTT 串起来）。
 * ★ 评审 Minor：**按缺口分批补位** —— 原来 `slice(0, MAX_IMAGES)` 取前 3 个候选，
 *   一旦某个 404，它仍占掉一个名额，后面可用的图不会被尝试（和"最多成功 N 张"的语义不符）。
 * @returns 成功预取的张数
 */
export async function prefetchQuoteImages(quote, dataRoot, logger) {
    const atts = Array.isArray(quote?.attachments) ? quote.attachments : [];
    if (!atts.length || !dataRoot)
        return 0;
    // ★★ 2026-11-14（CodeRabbit）：**先清理，再检查/写入** ——
    //   原来清理在写入之后：同内容文件刚好超过 KEEP_DAYS 且 URL 缓存已过期时，
    //   会「判已存在 → 跳过写入 → 立刻被清理删掉 → 仍然 remember 这个已删路径」。
    //   放到循环前（内部有 24h 限流，只会真扫一次）。
    try {
        pruneOldReferenced(join(dataRoot, '.qqbot', 'referenced'));
    }
    catch { /* 清理失败不影响预取 */ }
    // 先剔掉「不用下」的（非 http / 非图 / 已缓存）
    const candidates = atts.filter((a) => {
        const url = String(a?.url ?? '').trim();
        return /^https?:\/\//i.test(url) && isImageAtt(a) && !lookupImagePath(url);
    });
    // 分批补位：每轮只并发「还差几张」，失败的不占名额，直到凑满 MAX_IMAGES 或候选耗尽
    let cursor = 0;
    let succ = 0;
    while (succ < MAX_IMAGES && cursor < candidates.length) {
        const need = MAX_IMAGES - succ;
        const batch = candidates.slice(cursor, cursor + need);
        cursor += batch.length;
        if (batch.length === 0)
            break;
        const results = await Promise.allSettled(batch.map((a) => prefetchOne(a, dataRoot, logger)));
        succ += results.filter((r) => r.status === 'fulfilled' && r.value === true).length;
    }
    return succ;
}
/** 预取单张（失败返回 false，不抛） */
async function prefetchOne(a, dataRoot, logger) {
    const url = String(a?.url ?? '').trim();
    if (!/^https?:\/\//i.test(url))
        return false; // 已经是本机路径 / 非 http → 无需预取
    if (!isImageAtt(a))
        return false;
    if (lookupImagePath(url))
        return false; // 缓存已有 → 同步侧本来就能命中
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (!res.ok) {
            logger?.debug?.(`[引用图片预取] HTTP ${res.status}: ${url.slice(0, 80)}`);
            return false;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0 || buf.length > 12 * 1024 * 1024) {
            logger?.debug?.(`[引用图片预取] 体积异常(${buf.length}B), 跳过`);
            return false;
        }
        const dir = join(dataRoot, '.qqbot', 'referenced');
        mkdirSync(dir, { recursive: true });
        const sha1 = createHash('sha1').update(buf).digest('hex').slice(0, 12);
        const file = join(dir, sha1 + extOf(a));
        // ★ 内容寻址：同内容只写一次。
        //   ★★ 评审 Minor：**不能把"文件存在"当"写完成"** —— 另一个 peer 的异步写可能已创建文件
        //   但还没写完（大小 0），此时直接 remember 会把半截路径交给引用文本。
        //   `publishFile` 用「唯一 tmp + rename 原子发布」+ 同路径共享在途 Promise。
        if (!existsSync(file))
            await publishFile(file, buf);
        rememberImagePath(url, file);
        logger?.debug?.(`[引用图片预取] 已落盘 ${file} (${buf.length}B)`);
        return true;
    }
    catch (e) {
        logger?.debug?.(`[引用图片预取] 失败(忽略): ${e instanceof Error ? e.message : String(e)}`);
        return false;
    }
}
/** 回收预取目录里的旧图片（超过 {@link KEEP_DAYS} 天；24 小时内最多扫一次） */
function pruneOldReferenced(dir) {
    const now = Date.now();
    const last = lastPruneAtByDir.get(dir) ?? 0;
    if (now - last < PRUNE_INTERVAL_MS)
        return;
    lastPruneAtByDir.set(dir, now);
    const cutoff = now - KEEP_DAYS * 24 * 3600 * 1000;
    try {
        for (const name of readdirSync(dir)) {
            const f = join(dir, name);
            try {
                if (statSync(f).mtimeMs < cutoff)
                    unlinkSync(f);
            }
            catch { /* 单个失败不影响其它 */ }
        }
    }
    catch { /* 目录读不了就算了，别影响预取 */ }
}
//# sourceMappingURL=quote-images.js.map