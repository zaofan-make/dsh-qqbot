/**
 * c2c-name.ts —— 私聊昵称**兜底**：用 openid 反查群成员台账（2026-10-30，2026-11-13 改注释）
 *
 * ⚠️ 2026-11-13 起：官方开始在 C2C 事件里下发 `author.username`（以及 `avatar`）。
 *    入站侧优先读 `msg.raw.author.username`（见 inbound.ts 的 handleInbound 顶部那段），
 *    **本模块已降级为兜底** —— 只在官方没给（旧事件 / 未下发 / 空串）时才反查台账。
 *    （SDK 仍然不读 username：qqbot-nodejs 的 C2C 分支只取 user_openid，
 *      但它保留了 raw: ev，所以我们能直接读到。）
 *
 * 背景（主人实测纠正后的结论）：
 *   · **同一机器人实例内，私聊的 openid 与群里的 member_openid 是一致的**
 *     （例：主人在鲸鱼娘的群里和私聊都是 `E9020753...`）。
 *   · 但 SDK 的 C2C 事件解析**漏读了 `author.username`**（见
 *     qqbot-nodejs/dist/protocol/gateway/event-dispatcher.js 的 C2C_MESSAGE_CREATE 分支：
 *     只有 `senderId: ev.author.user_openid`，没有 `senderName`），于是私聊里 senderName 是空，
 *     显示成了 openid，AI 也就不知道在和谁说话。
 *
 * 做法：拿私聊的 senderId 去插件自己维护的群成员台账
 *   `{dataRoot}/表情包/group-members.jsonl`（每行 {ts,gid,mid,name}）里按 `mid` 匹配，
 *   命中就用最近一次的 `name` 当 senderName。
 *
 * 限制（如实记录，别以后又当成 bug）：
 *   台账只收「在群里发过言 / 申请过入群」的人。所以
 *   ① 在群里说过话 + 私聊 → 能反查到昵称 ✅
 *   ② 从没在群里说过话、直接私聊 → 台账里没有他，仍显示 openid（这是数据缺失，不是 bug）
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
/** 台账缓存（按文件路径分槽 + mtime+size 失效，避免多实例相互驱逐缓存） */
const cacheByFile = new Map();
const MAX_CACHED_FILES = 16;
function readLedgerNameByFile(file, openid) {
    const id = String(openid ?? '').trim();
    if (!id || !file || !existsSync(file))
        return '';
    try {
        const st = statSync(file);
        const key = `${st.mtimeMs}|${st.size}`;
        let hit = cacheByFile.get(file);
        if (!hit || hit.key !== key) {
            const map = new Map();
            const text = readFileSync(file, 'utf8');
            for (const line of text.split('\n')) {
                const t = line.trim();
                if (!t)
                    continue;
                try {
                    const o = JSON.parse(t);
                    const mid = String(o.mid ?? '').trim();
                    const name = String(o.name ?? '').trim();
                    // 后出现的覆盖前面的（台账 append-only，越靠后越新）
                    if (mid && name)
                        map.set(mid, name);
                }
                catch { /* 坏行跳过 */ }
            }
            hit = { key, map };
            cacheByFile.delete(file);
            cacheByFile.set(file, hit);
            while (cacheByFile.size > MAX_CACHED_FILES) {
                const oldest = cacheByFile.keys().next().value;
                if (oldest === undefined)
                    break;
                cacheByFile.delete(oldest);
            }
        }
        return hit.map.get(id) ?? '';
    }
    catch {
        return '';
    }
}
/** 从指定表情包目录的 group-members.jsonl 反查 openid → 昵称（支持自定义 stickerDir）。查不到返回空串。 */
export function c2cNameFromStickerDir(stickerDir, openid) {
    const dir = String(stickerDir ?? '').trim();
    if (!dir)
        return '';
    return readLedgerNameByFile(join(dir, 'group-members.jsonl'), openid);
}
/** openid → 昵称（台账里同名多条时取后出现的那个）。查不到返回空串。 */
export function c2cNameOf(dataRoot, openid) {
    const root = String(dataRoot ?? '').trim();
    if (!root)
        return '';
    return c2cNameFromStickerDir(join(root, '表情包'), openid);
}
//# sourceMappingURL=c2c-name.js.map