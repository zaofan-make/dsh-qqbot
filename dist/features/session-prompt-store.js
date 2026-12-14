/**
 * session-prompt-store.ts — 单会话群守则存储（2026-12-14）
 *
 * 需求（主人原话）：
 *   「在 dock 球的单会话设置里多一个提示词页签，可以独立设置一个群守则，
 *     群守则可以用追加或者覆盖模式。」
 *
 * 与全局群守则的关系：
 *   - 全局 `config.groupPrompt` 仍在 QQ 机器人设置页编辑，**本文件不改它**；
 *   - 本文件是「会话级叠加层」：
 *       · 未配置        → 只有全局
 *       · mode='append' → 全局 + 本会话
 *       · mode='override' → 只有本会话（空串 = 彻底静音全局守则）
 *
 * ── 多实例隔离（MAINTAINER-NOTES §26.0 铁律）──────────────────────────
 *   ⚠️ `dataRootOf()` 在未配置 dataRoot 时会退化成 `{cwd}/dshqqbot`，
 *      **同一 profile 下两个号共用 cwd 时 dataRoot 完全相同**。
 *      所以**不能**用 `{dataRoot}/.qqbot/session-prompts.json` 单文件存所有实例 ——
 *      那样 A 实例的会话守则会写进 B 实例也能读到的文件里。
 *
 *   ⇒ 本实现按 **appId 分文件**：`{dataRoot}/.qqbot/session-prompts/<appId>.json`
 *      · 每个实例只读自己那份
 *      · 天然隔离，不需要「读-改-写整文件」
 *      · 拿不到 appId 时退化成 `<ns>.json`（settingsNs 也是实例级唯一）
 */
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
/** 守则正文上限（防止用户粘贴整篇文档） */
export const SESSION_PROMPT_MAX_CHARS = 2000;
/**
 * 侧车文件路径。
 *
 * ⚠️ 路径里的 `<instance>.json` 是**实例级**的，不是会话级 ——
 *   这样两个实例共用同一个 dataRoot 时也不会互相读写。
 */
export function sessionPromptFileOf(dataRoot, inst) {
    const id = String(inst.appId || '').trim() || String(inst.ns || '').trim();
    // ★ 2026-12-14 复审修（Gemini）：**appId 与 ns 都为空 ⇒ 返回空串（fail-closed）**。
    //   原来退化成 `default.json` —— 两个都没配实例标识的机器人会共用一个文件而互相串。
    //   调用方见空串就拒绝读写（而不是"写进一个大家都能读的地方"）。
    if (!id)
        return '';
    // 文件安全：只保留字母数字与 -_（**不含点号** —— 否则 `../` 会留成 `..`，能穿父目录）
    const safe = id.replace(/[^A-Za-z0-9_-]/g, '_'); // 非空 id 替换后不可能变空（上面已挡 id 为空）
    return join(dataRoot, '.qqbot', 'session-prompts', `${safe}.json`);
}
const buckets = new Map();
/** 桶键归一化：Windows 折大小写与分隔符，POSIX 保持原样 */
function bucketKey(file) {
    if (process.platform !== 'win32')
        return file;
    return file.replace(/[\\/]+/g, '/').toLowerCase();
}
/** 取（或建）某个文件的桶 */
function bucketOf(file) {
    const key = bucketKey(file);
    let b = buckets.get(key);
    if (!b) {
        b = { table: new Map(), stamp: '', loaded: false };
        buckets.set(key, b);
    }
    return b;
}
function statFile(file) {
    try {
        const st = statSync(file);
        return { ok: true, exists: true, stamp: `${st.mtimeMs}:${st.size}` };
    }
    catch (err) {
        return err?.code === 'ENOENT'
            ? { ok: true, exists: false, stamp: '' }
            : { ok: false };
    }
}
/** 同步 stat 指纹（仅供 persist 成功后刷新缓存用；失败返回 ''） */
function stampOf(file) {
    const st = statFile(file);
    return st.ok && st.exists ? st.stamp : '';
}
/** 校验一条 entry 的字段（防手改坏文件导致下游崩） */
function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object')
        return undefined;
    const o = raw;
    const mode = o.mode === 'override' ? 'override' : 'append';
    const text = typeof o.text === 'string' ? o.text.slice(0, SESSION_PROMPT_MAX_CHARS) : '';
    return {
        mode,
        text,
        enabled: o.enabled === true,
        updatedAt: Number.isFinite(Number(o.updatedAt)) ? Number(o.updatedAt) : 0,
    };
}
/** 从磁盘读进桶（幂等；磁盘没变就跳过） */
function loadFrom(file) {
    const b = bucketOf(file);
    const st = statFile(file);
    // ★ 2026-12-14 复审修（CodeRabbit Major）：stat 本身读不到（EACCES/EIO/EBUSY）⇒
    //   **不提交任何缓存状态**，返回 false 让调用方停手（写回会把别的内容抹掉）。
    if (!st.ok)
        return false;
    // 磁盘没动且已加载过 ⇒ 直接用缓存
    if (b.loaded && st.stamp === b.stamp)
        return true;
    if (!st.exists) {
        b.table.clear();
        b.stamp = '';
        b.loaded = true;
        return true;
    }
    // ★ 先读文本，**读失败不动缓存**（这是本函数的关键：读取失败 ≠ 文件损坏）
    let rawText;
    try {
        rawText = readFileSync(file, 'utf8');
    }
    catch (err) {
        if (err?.code === 'ENOENT') {
            // stat 说有、读的时候没了（并发删）⇒ 当空表
            b.table.clear();
            b.stamp = '';
            b.loaded = true;
            return true;
        }
        // 临时读失败（EACCES / EIO / Windows EBUSY）⇒ 保留原缓存，且**不提交 stamp**
        //   （下次还会重试；若提交了 stamp，读取恢复后会被误判"磁盘没变"而永久用空表）
        return false;
    }
    const next = new Map();
    try {
        const raw = JSON.parse(rawText);
        if (raw?.version === 1 && raw.sessions && typeof raw.sessions === 'object') {
            for (const [key, v] of Object.entries(raw.sessions)) {
                const e = normalizeEntry(v);
                if (e)
                    next.set(String(key), e);
            }
        }
    }
    catch {
        /* 文件内容损坏（JSON 语法错）⇒ 按空表处理（保持既有语义：
           下次写会用新内容覆盖掉坏文件）。注意这与"读取失败"是两回事。 */
    }
    b.table = next;
    b.stamp = st.stamp;
    b.loaded = true;
    return true;
}
/**
 * 原子写：把**给定的表**序列化落盘。
 *
 * ⚠️ 2026-12-14 复审修（Gemini + CodeRabbit 两条合并）：
 *   ① **不再直接 `renameSync` 后返回 true** —— 写盘失败时不能让调用方以为成功；
 *   ② **`finally` 清理 `.tmp`** —— write 成功但 rename 失败会留垃圾，每次重试都换个新名，
 *      残留会持续累积（磁盘满 / 权限不足 / Windows 杀软短暂 EBUSY 都会触发）；
 *   ③ 接受一个**独立的 table 参数**，这样调用方可以先在副本上改、落盘成功才提交到内存 ——
 *      避免「写失败但内存已改」造成内存与磁盘永久分叉。
 *
 * @returns 是否真的落盘成功
 */
function persistTable(file, table) {
    let tmp = '';
    let renamed = false;
    try {
        mkdirSync(dirname(file), { recursive: true });
        const data = {
            version: 1,
            sessions: Object.fromEntries(table.entries()),
        };
        tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
        writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
        renameSync(tmp, file); // 同目录 rename 是原子的
        renamed = true;
        return true;
    }
    catch {
        return false;
    }
    finally {
        // 没 rename 成功就一定有残留的 .tmp（write 成功但 rename 失败，或 write 中途失败）
        if (tmp && !renamed) {
            try {
                unlinkSync(tmp);
            }
            catch { /* ignore：删不掉也没别的办法 */ }
        }
    }
}
// ── 对外 API ───────────────────────────────────────────────────────────
/**
 * 取某个会话的配置（不存在返回 undefined）。
 *
 * @param sessionKey 形如 `qqbot:1905515836:group:8DABA…`
 */
export function getSessionPrompt(dataRoot, inst, sessionKey) {
    if (!sessionKey)
        return undefined;
    const file = sessionPromptFileOf(dataRoot, inst);
    if (!file)
        return undefined; // fail-closed：appId 与 ns 都空
    loadFrom(file);
    return bucketOf(file).table.get(sessionKey);
}
/**
 * 写某个会话的配置。返回是否落盘成功。
 *
 * `entry === undefined` 等价于删除该会话（恢复「跟随全局」）。
 */
export function setSessionPrompt(dataRoot, inst, sessionKey, entry) {
    if (!sessionKey)
        return false;
    const file = sessionPromptFileOf(dataRoot, inst);
    if (!file)
        return false; // fail-closed：appId 与 ns 都空
    if (!loadFrom(file))
        return false; // ★ 读失败（EACCES/EIO）⇒ 禁止写回，否则会把别的内容抹掉
    const b = bucketOf(file);
    // ★ 2026-12-14 复审修（Gemini + CodeRabbit）：在**副本**上改，落盘成功才提交到内存。
    //   直接改 b.table 再 persist 的话，写盘失败会留下"内存已改、磁盘没变"的分叉 ——
    //   而 mtimeMs 没变 ⇒ 下次 loadFrom 判定"磁盘没动"直接跳过重载 ⇒ 分叉永久留着，
    //   机器人继续按没落盘的内容跑，直到重启才突然回滚。
    const next = new Map(b.table);
    if (entry === undefined) {
        if (!next.delete(sessionKey))
            return true; // 本来就没有，无需落盘
    }
    else {
        const text = String(entry.text ?? '').slice(0, SESSION_PROMPT_MAX_CHARS);
        next.set(sessionKey, {
            mode: entry.mode === 'override' ? 'override' : 'append',
            text,
            enabled: entry.enabled === true,
            updatedAt: Date.now(),
        });
    }
    if (!persistTable(file, next))
        return false; // ← 落盘失败：内存一颗字节没动
    b.table = next;
    b.stamp = stampOf(file);
    b.loaded = true;
    return true;
}
/**
 * 列出某个实例下的全部会话配置（dock 管理页 / 诊断用）。
 *
 * ⚠️ 只返回**本实例文件**里的条目 —— 不会跨 appId 读。
 */
export function listSessionPrompts(dataRoot, inst) {
    const file = sessionPromptFileOf(dataRoot, inst);
    if (!file)
        return []; // fail-closed：appId 与 ns 都空
    loadFrom(file);
    return [...bucketOf(file).table.entries()].map(([sessionKey, entry]) => ({ sessionKey, entry }));
}
/** 删除某个会话的配置（= 恢复跟随全局）。返回是否真的删掉并落盘成功。 */
export function clearSessionPrompt(dataRoot, inst, sessionKey) {
    if (!sessionKey)
        return false;
    const file = sessionPromptFileOf(dataRoot, inst);
    if (!file)
        return false; // fail-closed：appId 与 ns 都空
    if (!loadFrom(file))
        return false; // ★ 读失败（EACCES/EIO）⇒ 禁止写回，否则会把别的内容抹掉
    const b = bucketOf(file);
    // 同 setSessionPrompt：副本上改，成功才提交
    const next = new Map(b.table);
    if (!next.delete(sessionKey))
        return false; // 本来就没有
    if (!persistTable(file, next))
        return false;
    b.table = next;
    b.stamp = stampOf(file);
    b.loaded = true;
    return true;
}
/**
 * 合并全局群守则与本会话守则。
 *
 * ⚠️ **只覆盖 `groupPrompt`**，不动 `FIXED_CHANNEL_CONTEXT` 和 `refCtx` ——
 *   那两块是机器人基础渠道协议（@人语法 / 富媒体标记 / 引用写法），
 *   覆盖掉会直接坏功能（见设计稿 §2.2）。
 *
 * @param globalRules 实例级 `config.groupPrompt`（现读）
 * @param entry       本会话配置（undefined = 跟随全局）
 * @returns 最终要拼进 body 的守则文本（可能为空串）
 */
export function composeRules(globalRules, entry) {
    const g = String(globalRules ?? '').trim();
    if (!entry || !entry.enabled)
        return g;
    const local = String(entry.text ?? '').trim();
    if (entry.mode === 'override')
        return local; // 空串 = 彻底静音全局守则
    return [g, local].filter(Boolean).join('\n\n');
}
/** 测试用：清空所有桶（只影响本进程内存） */
export function __resetSessionPromptBucketsForTest() {
    buckets.clear();
}
/** 测试用：判断某个文件是否已被加载（诊断） */
export function __isLoadedForTest(dataRoot, inst) {
    const file = sessionPromptFileOf(dataRoot, inst);
    return Boolean(file && buckets.get(bucketKey(file))?.loaded); // ⚠️ 必须走 bucketKey 归一化
}
//# sourceMappingURL=session-prompt-store.js.map