/**
 * attitude.ts — 好感度：她对某个人的**态度**（A 值）· 2026-09-14 主人"直接推进"
 *
 * 与「熟识度」的分工（设计稿 §10，两个维度别混）：
 *   · **熟识度** = 她把他**记多牢**（客观计数 + 记忆曲线，慢变，可从聊天记录核对）—— 已有，在 local-signals.ts
 *   · **好感度** = 她对他**什么态度**（主观，随事件**可升可降**）—— **本模块**
 *
 * 公式（§10）：
 *   A ← clamp( A + Δ × k(F), −R(F), +R(F) )
 *     · F       = 熟识度 0~1（memoryStrength）
 *     · R(F)    = 1 + 2F     好感度**范围**：陌生人 ±1、45 天熟人 ≈ ±2.5（越熟能走得越极端）
 *     · k(F)    = 1/(1+3F)   **阻尼**：熟识度越高，同一件事改变越小（惯性）
 *     · Δ       = 本回合事件分（见 computeDelta）
 *
 * Δ（**定案口径 2026-09-14 主人："扣不扣看内心，不看表面"**）：
 *   Δ = 0.1 × score，其中：
 *   · **内心**（s_think）：亲近 +0.5 / 任务 0 / 拒绝 −0.5
 *   · **表面只在"内心拒绝"时参与**（用来分辨"照顾"还是"敷衍"）：
 *       · 正文**仍暖且够长**（≥40 字） → **让步 +0.8**（心里不肯还是照顾了你 → 净正）
 *       · 正文**冷 / 过短**（<20 字） → **重罚 −0.5**（又烦又冷又敷衍 → 净更负）
 *       · 其它 → 不加不减
 *   · 内心是**亲近 / 任务**时，**表面再冷也不扣** —— 那只是语气，不是态度。
 *     （起因：主人 2026-09-14 问"内心亲近正文冷为什么算减🤔"，拍板统一为"看内心"。）
 *   · 群友情绪（仅背景）：**第二版再加**（需把入站侧的群友情绪与出站回合对齐，先不做）
 *
 *   换算（EVENT_SCALE = 0.1）：亲近 **+0.05** · 任务 **0** · 拒绝 **−0.05** ·
 *                              拒绝但让步 **+0.03** · 拒绝且又冷 **−0.10**
 *
 * 红线（§10，硬约束）：**负好感只退礼貌档**（减少主动、措辞客气），**绝不冷落 / 阴阳 / 攻击**。
 *   行为侧这一版**不接**（观察期只看数据）；要接也必须"一次一档 + 可一键回滚"。
 *
 * ⚠️ 主人口径（2026-09-14）："我们是看差值的……又不是人格测试系统，不需要分类出特定性格。"
 *   ⇒ 这里的分类只用来**算差**，不追求精细人格画像。
 */
import { join } from 'node:path';
import { getAffinityEntry, memoryStrength } from './local-signals.js';
import { DebouncedJsonStore } from '../shared/debounced-json.js';
/** 每次事件的最大变化量（Δ 上限）—— 太小看不出，太大几次就顶格 */
const EVENT_SCALE = 0.1;
/** 「让步」判定：正文够"具体照顾"的字数门槛 */
const YIELD_MIN_CHARS = 40;
/** 「敷衍」判定：正文过短（退成模板）的门槛 */
const SLACK_MAX_CHARS = 20;
/** 每人保留的最近事件条数（面板/排查用） */
const RECENT_MAX = 8;
/** 台账上限（人） */
const MAX_PEOPLE = 500;
/** 算档位：a = 好感度，f = 熟识度 0~1 */
export function attitudeTier(a, f) {
    const r = attitudeRange(f);
    const ratio = r > 0 ? a / r : 0;
    if (ratio >= 0.6)
        return '很亲近';
    if (ratio >= 0.2)
        return '亲近';
    if (ratio > -0.2)
        return '中立';
    if (ratio > -0.6)
        return '冷淡';
    return '疏远';
}
/**
 * 分数偏移（**按好感度数值连续算**，2026-09-14 定稿：偏移加在分数上）。
 *
 *   偏移 = +0.1 × 占比            （占比 = 好感度 ÷ 它的范围，−1 ~ +1）
 *   · 越亲近（占比正）→ 偏移越正 → 他那句话在人家眼里更值钱 → 更容易接话
 *   · 越冷淡（占比负）→ 偏移越负 → 那句话没那么值 → 更难被叫醒（少主动）
 *   · **死区 ±5%**：占比太小（刚认识、A 在 0 附近晃）就不偏移，免得噪声乱跳
 *   · 幅度封顶 ±0.10（不翻盘；红线不变：负档只是少主动，绝不冷落 / 阴阳）
 *
 * ⚠️ 2026-09-14 修符号：主人看到「好感 −1.129（冷淡）却 [+0.06] 加分」，问
 * "我好感度是负数，为什么分数是加的" —— 对的，那时候是**门槛版**的公式直接搬过来的，
 * 符号没跟着翻：门槛 +0.06（更难）换算成加分会变成 −0.06，写成 −0.1×ratio 就成了
 * 冷淡反而加分、更容易被叫醒，完全反了。现在按语义直写：正占比加分、负占比减分。
 *
 * 与档位的关系：**档位名仍保留，但只用于面板显示** —— 它不再是偏移的依据，
 * 所以不会出现"占比 19.9% 和 20.0% 偏移一样、跨过 20% 却突然跳一档"的台阶感。
 */
export function scoreOffsetByRatio(ratio) {
    const r = Math.max(-1, Math.min(1, ratio));
    if (Math.abs(r) < 0.05)
        return 0; // 死区
    const off = 0.1 * r;
    return Math.round(off * 1000) / 1000;
}
/** 按**档位**算的旧版偏移（离散），仅供对照/回退；实际生效的是 `scoreOffsetByRatio` */
export function thresholdOffset(tier) {
    switch (tier) {
        case '很亲近': return 0.10;
        case '亲近': return 0.05;
        case '冷淡': return -0.05;
        case '疏远': return -0.10;
        default: return 0; // 中立
    }
}
/**
 * 一步到位：给某人算「好感度档位 + 分数偏移」。
 * 没有好感度记录 → 中立 / 偏移 0（新人不受影响）。
 */
export function attitudeGateFor(dataRoot, key) {
    let a = 0;
    let f = 0;
    try {
        a = attitudeOf(dataRoot, key)?.a ?? 0;
        const aff = getAffinityEntry(dataRoot, key);
        if (aff)
            f = memoryStrength(aff);
    }
    catch { /* 读不到 → 按中立 */ }
    const r = attitudeRange(f);
    const ratio = r > 0 ? a / r : 0;
    const tier = attitudeTier(a, f);
    // 偏移**按数值连续算**（档位只用于显示）
    return { tier, offset: scoreOffsetByRatio(ratio), a, ratio };
}
/**
 * 门槛偏移的**总开关**（纪律：一次一档 + 可一键回滚）。
 *   关掉 = 回到"门槛只按会话设"的老行为，好感度不再影响叫醒判定。
 */
export const ATTITUDE_GATE_ENABLED = true;
/** 好感度范围 R(F) = 1 + 2F：陌生人 ±1，45 天熟人 ≈ ±2.5 */
export function attitudeRange(f) {
    return 1 + 2 * Math.max(0, Math.min(1, f));
}
/** 阻尼 k(F) = 1/(1+3F)：同样一件事，陌生人变 1.0，老熟人只变 0.25 */
export function attitudeDamping(f) {
    return 1 / (1 + 3 * Math.max(0, Math.min(1, f)));
}
/**
 * 本回合事件分（纯函数：便于测试，也便于面板解释）。
 *
 * **定案口径（2026-09-14 主人）：扣不扣看内心，不看表面。**
 *   表面（正文）只在"内心拒绝"时参与 —— 用来区分**让步**与**重罚**；
 *   内心是亲近/任务时，表面再冷也**不扣**（那只是语气，不是态度）。
 */
export function computeDelta(ev) {
    const parts = [];
    const codes = [];
    let score = 0;
    const think = ev.thinkTen;
    const emo = ev.replyEmo;
    const chars = ev.replyChars ?? 0;
    if (think === '亲近') {
        score += 0.5;
        parts.push('内心亲近 +0.5');
        codes.push('near');
    }
    else if (think === '拒绝') {
        score -= 0.5;
        parts.push('内心拒绝 −0.5');
        codes.push('refuse');
        // 表面只在"内心拒绝"时参与：是照顾还是敷衍，全看这一句
        if (emo === '暖' && chars >= YIELD_MIN_CHARS) {
            score += 0.8;
            parts.push('让步(心里不肯仍照顾) +0.8');
            codes.push('yield');
        }
        else if (emo === '冷' || chars < SLACK_MAX_CHARS) {
            score -= 0.5;
            parts.push('又烦又冷(重罚) −0.5');
            codes.push('harsh');
        }
    }
    // 内心"任务/中性"：0 分；表面冷也**不扣**（只是语气）
    // ── 对比放大（主人 2026-09-14）：看"**对方语气 × 她的方向**" ──
    const user = ev.userEmo;
    if (user && score !== 0) {
        if (user === '暖' && score < 0) {
            score *= 1.5;
            parts.push('对方夸她还掉好感(不领情) ×1.5');
            codes.push('amp:cold-praise');
        }
        else if (user === '冷' && score > 0) {
            score *= 1.5;
            parts.push('对方冷她还涨好感(讨好) ×1.5');
            codes.push('amp:flatter');
        }
        else if (user === '暖' && score > 0) {
            score *= 1.2;
            parts.push('两好相凑 ×1.2');
            codes.push('amp:both-warm');
        }
        else if (user === '冷' && score < 0) {
            score *= 1.2;
            parts.push('两冷相叠 ×1.2');
            codes.push('amp:both-cold');
        }
    }
    return { delta: Math.round(score * EVENT_SCALE * 1000) / 1000, parts, codes };
}
function attPath(dataRoot) {
    return join(dataRoot, '.qqbot', 'attitude.json');
}
/**
 * 外改冲突合并（Batch 3.1）：**按人挑，不按值算**。
 *
 * `a` 是「带阻尼/限幅」的事件累积值（A ← clamp(A + Δ×k(F))），不是线性计数器，
 * 没法像熟识度那样「磁盘 + 增量」回放；硬累加会把限幅/阻尼算两遍。
 * ⇒ 判定「这个人内存里动过没有」：
 *   · 没动过（内存与上次落盘快照完全一致）→ **保留磁盘**（人工调的分数不被冲掉）
 *   · 动过 → 用内存这份（它的 `a` 已经包含本次会话的结算）
 */
function mergeAttitude(disk, mem, base) {
    const map = { ...disk.map };
    for (const [k, m] of Object.entries(mem.map)) {
        const b = base.map[k];
        if (b && JSON.stringify(m) === JSON.stringify(b))
            continue;
        map[k] = m;
    }
    return { map };
}
/**
 * 好感度台账存储：防抖 1.2s + 原子写 + 写完回写 mtime。
 *
 * ⚠️ 2026-12-09 Batch 3.1：原来每次结算 statSync + 整文件写；回合多时写盘频繁。
 *   现在攒着写，`flushAttitude()` 供 dispose/单测兜底。
 */
const attStore = new DebouncedJsonStore({
    fileOf: attPath,
    empty: () => ({ map: {} }),
    parse: (raw) => {
        const r = raw;
        if (!r || typeof r !== 'object' || !r.map || typeof r.map !== 'object')
            return null;
        return { map: r.map };
    },
    merge: mergeAttitude,
    debounceMs: 1200,
});
function loadAtt(dataRoot) {
    return attStore.load(dataRoot);
}
function saveAtt(dataRoot, data) {
    attStore.save(dataRoot, data);
}
/**
 * 立刻同步落盘（Batch 3.1）：dispose / 退出兜底 / **单测断言前**。
 * ⚠️ 现有 `four-source.test.ts` 是「写完立刻 readFileSync」，防抖后必须补这次 flush。
 */
export function flushAttitude(dataRoot) {
    attStore.flush(dataRoot);
}
/**
 * 记一次事件、更新该人的好感度。返回更新后的条目（失败返回 undefined）。
 *
 * @param key   建议用 `person:<openid>`（与熟识度台账同键，方便两列对齐）
 * @param ev    本回合的内心倾向 / 正文情绪 / 正文长度
 */
export function applyAttitudeEvent(dataRoot, key, ev, logger) {
    if (!dataRoot || !key)
        return undefined;
    try {
        const now = Date.now();
        const file = loadAtt(dataRoot);
        const cur = file.map[key] ?? { a: 0, events: 0, firstAt: now };
        const { delta, parts, codes } = computeDelta(ev);
        // F = 熟识度（记忆强度 0~1）；没这个人就按 0 算（陌生人：范围小、变化快）
        let f = 0;
        try {
            const aff = getAffinityEntry(dataRoot, key);
            if (aff)
                f = memoryStrength(aff, now);
        }
        catch { /* 熟识度读不到 → 按陌生人 */ }
        const k = attitudeDamping(f);
        const r = attitudeRange(f);
        const next = Math.max(-r, Math.min(r, cur.a + delta * k));
        cur.a = Math.round(next * 1000) / 1000;
        cur.events += 1;
        cur.lastAt = now;
        if (ev.name)
            cur.name = String(ev.name).slice(0, 40);
        if (delta !== 0 || parts.length > 0) {
            cur.lastDelta = delta;
            cur.lastWhy = parts.join(' / ') || '无变化';
            cur.lastCodes = codes;
            const recent = cur.recent ?? [];
            recent.push({ ts: now, d: cur.a, why: cur.lastWhy });
            cur.recent = recent.slice(-RECENT_MAX);
        }
        file.map[key] = cur;
        // 上限保护：人太多时丢掉最久没动的（保留最近活跃的 MAX_PEOPLE 个）
        const keys = Object.keys(file.map);
        if (keys.length > MAX_PEOPLE) {
            keys.sort((x, y) => (file.map[y].lastAt ?? 0) - (file.map[x].lastAt ?? 0));
            for (const dead of keys.slice(MAX_PEOPLE))
                delete file.map[dead];
        }
        saveAtt(dataRoot, file);
        return cur;
    }
    catch (err) {
        logger?.debug?.(`[attitude] 更新失败(忽略): ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
}
/** 按好感度排序（面板用） */
export function topAttitude(dataRoot, limit = 10) {
    const data = loadAtt(dataRoot);
    return Object.entries(data.map)
        .map(([key, e]) => ({ key, name: e.name, a: e.a, events: e.events, lastAt: e.lastAt, lastWhy: e.lastWhy, lastCodes: e.lastCodes }))
        .sort((x, y) => y.a - x.a)
        .slice(0, Math.max(1, limit));
}
/** 单查 */
export function attitudeOf(dataRoot, key) {
    return loadAtt(dataRoot).map[key];
}
// ── 会话 → 最近一次入站消息的发送者（出站时才知道"这一轮在跟谁说话"） ──
// 为什么需要：好感度是"她对**某个人**的态度"，但出站事件只带会话（群），不带发送者。
// 做法与本插件既有风格一致（bot-reply-memo 同款）：入站时记一下，出站时取用。
const lastSender = new Map();
/** 入站时调用（每收到一条群友消息）；emo = 这条消息的语气（暖/冷/中性），供"对比放大"用 */
export function noteLastSender(sessionKey, id, name, emo) {
    if (!sessionKey || !id)
        return;
    lastSender.set(sessionKey, { id, name, emo, at: Date.now() });
}
/** 出站时调用：取"本轮在跟谁说话"（10 分钟内有效，过期视为无） */
export function getLastSender(sessionKey) {
    const hit = lastSender.get(sessionKey);
    if (!hit)
        return undefined;
    if (Date.now() - hit.at > 10 * 60_000)
        return undefined;
    return { id: hit.id, name: hit.name, emo: hit.emo };
}
//# sourceMappingURL=attitude.js.map