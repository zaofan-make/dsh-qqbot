/**
 * debounced-json.ts — 「防抖写盘 + 原子替换 + mtime 回写」的 JSON 台账存储底座
 *
 * 解决三个实测痛点（Batch 3.1）：
 *   ① **写完不回写 mtime ⇒ 100% cache miss**：旧 `saveAff` 直接 writeFileSync，
 *      下次 `loadAff` 的 `statSync` 必然看到新 mtime ≠ 缓存里的旧值 → 整文件重读。
 *      这里写盘后立刻记下新指纹（mtimeMs:size），下次 load 直接命中内存。
 *   ② **每条群消息都整文件同步写**：Windows 实时防护下每次 1~3ms 起，群一热闹就积压。
 *      改为 1~2s 防抖，`timer.unref()` 不吊住进程 + `process.on('exit')` 同步兜底。
 *   ③ **写一半崩了会留半截 JSON**：同目录 `*.tmp-*` + `renameSync` 原子替换，读到的永远是完整文件。
 *
 * 外改冲突语义（评审结论）：
 *   · `dirty=false`：磁盘指纹变了 → 直接重读（外部改的优先）。
 *   · `dirty=true` ：磁盘指纹变了 → **磁盘为底 + 回放内存增量**（交给 `merge`），绝不丢外改、也不丢未落盘互动。
 *   · `dirty=true` ：磁盘没变 → 直接用内存（**不重读**，否则防抖白做）。
 *
 * ⚠️ `flush*` 是同步的：`process.on('exit')` 里只能跑同步代码。
 */
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
/** 磁盘指纹：`mtimeMs:size`。比裸 mtime 稳（同一毫秒内的两次改也能区分）。 */
export function stampOf(p) {
    try {
        const st = statSync(p);
        return `${st.mtimeMs}:${st.size}`;
    }
    catch {
        return '';
    }
}
/**
 * 原子写任意文本：先写同目录临时文件再 rename 覆盖。
 *
 * 为什么不用「写 .bak 再写正式」那种两段式：rename 是原子的，
 * 中途崩最多留一个孤儿 tmp（下次写时顺手清），正式文件永远完整。
 */
export function writeTextAtomic(p, text) {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = join(dirname(p), `.${basenameSafe(p)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    try {
        writeFileSync(tmp, text, 'utf8');
        // Windows 上目标被短暂占用（杀毒/索引）会 EBUSY —— 重试几次，别直接丢掉这次写。
        for (let i = 0;; i += 1) {
            try {
                renameSync(tmp, p);
                return;
            }
            catch (err) {
                if (i >= 4)
                    throw err;
                sleepSync(8 * (i + 1));
            }
        }
    }
    finally {
        // 成功 rename 后 tmp 已不存在；失败时清掉，别在数据目录里攒垃圾。
        try {
            unlinkSync(tmp);
        }
        catch { /* 本来就不在 */ }
    }
}
export function writeJsonAtomic(p, text) {
    writeTextAtomic(p, text);
}
function basenameSafe(p) {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    return i >= 0 ? p.slice(i + 1) : p;
}
/** 同步小睡（只用于 rename 重试，毫秒级）。 */
function sleepSync(ms) {
    const end = Date.now() + ms;
    // eslint-disable-next-line no-empty
    while (Date.now() < end) { /* spin */ }
}
/** 深拷贝纯 JSON（调用方会原地改台账，基线必须是独立副本）。 */
function cloneJson(v) {
    return JSON.parse(JSON.stringify(v));
}
export class DebouncedJsonStore {
    slots = new Map();
    timer = null;
    exitHooked = false;
    opts;
    constructor(opts) {
        this.opts = { debounceMs: 1200, ...opts };
    }
    /** 读台账（内存优先；外改按上文语义处理） */
    load(dataRoot) {
        const p = this.opts.fileOf(dataRoot);
        const slot = this.slots.get(p);
        const diskStamp = stampOf(p);
        if (!slot) {
            const data = this.readDisk(p, diskStamp);
            const created = { data, flushed: cloneJson(data), stamp: diskStamp, dirty: false, days: new Set() };
            this.slots.set(p, created);
            return created.data;
        }
        if (slot.dirty) {
            // 有未落盘改动：磁盘没变就别重读（否则防抖白做）；变了才合并，且**磁盘为底**。
            if (diskStamp !== slot.stamp) {
                const disk = this.readDisk(p, diskStamp);
                slot.data = this.opts.merge(disk, slot.data, slot.flushed, slot.days);
                slot.flushed = cloneJson(disk);
                slot.stamp = diskStamp;
            }
            return slot.data;
        }
        if (diskStamp !== slot.stamp) {
            const data = this.readDisk(p, diskStamp);
            slot.data = data;
            slot.flushed = cloneJson(data);
            slot.stamp = diskStamp;
        }
        return slot.data;
    }
    /** 记一笔改动：更新内存 + 标脏 + 调度防抖落盘 */
    save(dataRoot, data, touchedDay) {
        const p = this.opts.fileOf(dataRoot);
        let slot = this.slots.get(p);
        if (!slot) {
            const stamp = stampOf(p);
            const base = stamp ? this.readDisk(p, stamp) : this.opts.empty();
            slot = { data, flushed: cloneJson(base), stamp, dirty: false, days: new Set() };
            this.slots.set(p, slot);
        }
        else {
            slot.data = data;
        }
        slot.dirty = true;
        if (touchedDay)
            slot.days.add(touchedDay);
        this.schedule();
    }
    /** 立刻同步落盘（dispose / 退出 / 测试断言前） */
    flush(dataRoot) {
        const targets = dataRoot === undefined
            ? [...this.slots.values()]
            : [this.slots.get(this.opts.fileOf(dataRoot))].filter((s) => !!s);
        for (const slot of targets) {
            if (!slot.dirty)
                continue;
            const p = this.findPathOf(slot);
            if (!p)
                continue;
            try {
                const out = this.opts.prune ? this.opts.prune(slot.data) : slot.data;
                slot.data = out;
                writeJsonAtomic(p, JSON.stringify(out, null, 1));
                // ★ 关键：写完立刻回写指纹 —— 这是「消除 100% cache miss」的那一刀
                slot.stamp = stampOf(p);
                // 快照跟着更新：下次合并算增量时，基线就是「刚落盘的这份」（必须是独立副本）
                slot.flushed = cloneJson(out);
                slot.dirty = false;
                slot.days.clear();
            }
            catch {
                /* 落盘失败不阻塞主链，下次防抖再试 */
            }
        }
    }
    /** 落盘所有（`process.on('exit')` 用） */
    flushAll() {
        this.flush();
    }
    /** 丢弃内存态（测试隔离；不写盘） */
    reset() {
        this.slots.clear();
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
    /** 有没有未落盘改动（测试/诊断用） */
    isDirty(dataRoot) {
        return this.slots.get(this.opts.fileOf(dataRoot))?.dirty ?? false;
    }
    readDisk(p, stampHint) {
        const stamp = stampHint ?? stampOf(p);
        if (!stamp)
            return this.opts.empty();
        try {
            const raw = JSON.parse(readFileSync(p, 'utf8'));
            return this.opts.parse(raw) ?? this.opts.empty();
        }
        catch {
            return this.opts.empty();
        }
    }
    findPathOf(slot) {
        for (const [p, s] of this.slots)
            if (s === slot)
                return p;
        return undefined;
    }
    schedule() {
        if (this.timer)
            return;
        if (!this.exitHooked) {
            this.exitHooked = true;
            // 一次注册覆盖全部实例：进程退出前把脏数据同步刷干净（`exit` 回调只能同步）
            process.on('exit', () => { this.flushAll(); });
        }
        this.timer = setTimeout(() => {
            this.timer = null;
            this.flushAll();
        }, this.opts.debounceMs);
        // 别为了等一次写盘把进程吊住（CLI 一次性命令/测试跑完就该退）
        this.timer.unref?.();
    }
}
//# sourceMappingURL=debounced-json.js.map