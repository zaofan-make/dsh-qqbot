/**
 * async-append.ts —— 把「每条消息都同步写盘」换成**常开 WriteStream**（2026-11-14）
 *
 * ── 为什么 ──────────────────────────────────────────────────────────────────
 * 本机实测（Windows 11 + 实时防护开启，Node 24）：
 *   · `appendFileSync`      **1465 µs / 次**
 *   · `WriteStream.write`   **   4 µs / 次**   ← 差 366 倍
 *   · `statSync`             56 µs / 次
 *
 * 而入站链路上一条普普通通的群消息至少有 3 处同步追加：
 *   消息历史（msg-history）、会话台账（chat-ledger ×2）、评分日志（value-score）。
 *   ⇒ **每条消息白等约 4.4ms**，群消息一密集就排队卡顿。
 *
 * ── 怎么用 ──────────────────────────────────────────────────────────────────
 *   `appendLine(file, line)` —— 语义等价于 `appendFileSync(file, line + '\n')`，
 *     但只把数据交给内核缓冲就返回（µs 级）。目录不存在会自动建。
 *   ⚠️ **重写/删除该文件之前必须先 `closeFile(file)`** ——
 *     否则旧 fd 还指向被替换掉的 inode，后续写入会落到"已消失的旧文件"里。
 *
 * ── 取舍 ────────────────────────────────────────────────────────────────────
 * 崩溃时最多丢最后几条还没落盘的行。这些都是**历史/日志类**数据，
 * 丢几条无所谓；用 4.4ms×每条消息 换这个，不值。
 */
import { createWriteStream, fsyncSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
const NL = String.fromCharCode(10);
/** 文件路径 → 常开的写入流（Map 迭代顺序＝打开顺序，最旧的在前） */
const streams = new Map();
/**
 * ★★ 4.5（第二版修正）：按路径的**写入代次**。
 *
 * `compactLedgerFile` 用它判断"等待关流期间有没有新写入"：
 * 只看 `hasActiveStream` 不够 —— `flushAll` / `MAX_STREAMS` 淘汰 / `forgetDirTree`
 * 都会把流从表里摘掉，但文件可能仍有未落盘的写入。记代次后，只要等待期间发生过
 * `appendLine`，代次就变了，压缩直接放弃本轮（下次再试）。
 */
const appendGen = new Map();
/**
 * ★★ 4.5（第三版修正）：**已 end() 但还没触发 `close` 的流**（按路径）。
 *
 * 反例：`closeFileAsync` 超时返回 `false` 后，如果把这条流**从所有登记里删掉**，
 *   后续调用就找不到它了 —— 再追加 200 条会新建 S2、再压一次；只要 S2 关闭成功、
 *   且第二轮等待期间没有新追加，守卫全部通过 ⇒ 压缩替换文件 ⇒ **S1 的迟到写入落进旧 inode**。
 *   所以超时**不能丢弃登记**，要让后续 `closeFileAsync` 把历史未完成的一起等。
 */
const closingStreams = new Map();
/** ★ 4.5（第四版修正）：出过错的流（`close` 时可能已 `closed=true`，靠它判失败） */
const erroredStreams = new WeakSet();
/** ★ 4.5（第六版修正）：已经挂过"最终摘表"监听的流（防每次超时重复 once） */
const finalPruneHooked = new WeakSet();
/** 读取某路径的写入代次（`compactLedgerFile` 用） */
export function appendGenOf(file) {
    return appendGen.get(file) ?? 0;
}
/**
 * 同时打开的写入流上限（CodeRabbit 审查指出）。
 * 流的键是**文件路径**，而历史台账是"群 × 天"一个文件 ——
 * 群一多、跑得久 fd 会一直涨。超限时把最旧的关掉，下次写它再重新开。
 */
const MAX_STREAMS = 64;
/**
 * 已确认存在的目录（`mkdirSync` 即使目录已存在也要一次系统调用，实测约 50~100µs）。
 * 每条群消息都会走到建目录这一步，缓存一下就是纯赚。
 *
 * ⚠️ **缓存必须能被失效**：`msg-history.pruneOld` 会删掉过期群的目录，
 *   如果这里还记着"已建"，后续 `ensureDir` 直接跳过 → 目录永远不会被重建 →
 *   **那个群从此写不进历史**（直到重启）。所以有 `forgetDirTree`。
 */
const ensuredDirs = new Set();
/** 确保目录存在（带进程内缓存，重复调用近乎免费） */
export function ensureDir(dir) {
    if (!dir || ensuredDirs.has(dir))
        return;
    try {
        mkdirSync(dir, { recursive: true });
        ensuredDirs.add(dir);
    }
    catch {
        /* 建不出来就让后续写入自己失败 */
    }
}
/**
 * ★ 目录被**删除**之后必须调这个（2026-11-15，CodeRabbit 抓到）。
 * 不清缓存的话，`ensureDir` 会一直以为目录还在、直接跳过 mkdir →
 * 之后每次 append 都写进不存在的路径、失败、而且**静默重复下去**。
 */
export function forgetDirTree(dir) {
    if (!dir)
        return;
    ensuredDirs.delete(dir);
    for (const key of [...streams.keys()]) {
        if (key.startsWith(dir))
            closeFile(key);
    }
}
/**
 * 空闲多久后自动关闭文件流（毫秒）。
 *
 * ★ 2026-11-15（主人实测反馈）：常开 WriteStream 会把文件**占住**，VS Code 打不开
 *   `.qqbot/msg-history/*.jsonl` —— 而历史台账本来就是给人翻的，这样等于把它锁死了。
 *   所以改成「写完等一会儿就关」：群消息密集时整段时间内只开一次流（还是微秒级），
 *   停下来 2 秒后自动 fsync + end，文件立刻可被其它程序打开。
 */
const IDLE_CLOSE_MS = 2000;
/** 文件路径 → 空闲关闭定时器 */
const idleTimers = new Map();
/** 重置某个文件的"空闲关闭"计时器 */
function touchIdle(file) {
    const old = idleTimers.get(file);
    if (old)
        clearTimeout(old);
    const t = setTimeout(() => {
        idleTimers.delete(file);
        closeFile(file);
    }, IDLE_CLOSE_MS);
    // 不要因为这个定时器把进程吊住
    t.unref?.();
    idleTimers.set(file, t);
}
/** 这个路径当前是否挂着写入流（= 有写入正在进行/已排队，目录不能删） */
export function hasActiveStream(file) {
    return streams.has(file);
}
/** 关掉某个文件的流；**关之前先把内核缓冲刷到盘**（见函数内注释） */
export function closeFile(file) {
    const it = idleTimers.get(file);
    if (it) {
        clearTimeout(it);
        idleTimers.delete(file);
    }
    const s = streams.get(file);
    if (!s)
        return;
    streams.delete(file);
    try {
        // ★ 2026-11-15（CodeRabbit 抓到）：原来只有 `s.end()`，它是异步的 ——
        //   调用方紧接着 `readFileSync` 可能读到**还没落盘**的内容，
        //   压缩/滚动时据此生成快照就会把最新几行截掉。
        //   这里先对 fd 做一次同步 fsync，保证"关之前数据已经在盘上"。
        const fd = s.fd;
        if (typeof fd === 'number' && fd >= 0)
            fsyncSync(fd);
    }
    catch { /* 刷不动也只能继续 */ }
    try {
        s.end();
    }
    catch { /* ignore */ }
}
/** 追加一行（自动补换行、自动建目录）。出错只丢这一条，不抛。 */
export function appendLine(file, line) {
    const text = String(line ?? '');
    if (!file || !text)
        return;
    let s = streams.get(file);
    if (!s) {
        // 超上限：淘汰最旧的那条流
        if (streams.size >= MAX_STREAMS) {
            const oldest = streams.keys().next().value;
            if (oldest !== undefined)
                closeFile(oldest);
        }
        try {
            ensureDir(dirname(file));
            s = createWriteStream(file, { flags: 'a' });
            // 流坏了就从表里摘掉，下次重新开（不然会一直往死流里写）
            // ★★ 4.5（第二版修正）：**按对象身份删，不能按路径删** ——
            //   `closeFileAsync` 会先把这条流从表里摘掉再等它关闭；等待期间同一路径可能被
            //   `appendLine` 新建了另一条流 S2。此时若 S1 迟到触发 error，按路径 delete 会把
            //   **S2 的登记也删掉** ⇒ `hasActiveStream` 返回 false ⇒ 压缩守卫误判通过 ⇒
            //   S2 还在排队的写入落到被 rename 掉的旧 inode（数据丢）。
            const created = s;
            s.on('error', () => {
                erroredStreams.add(created);
                if (streams.get(file) === created)
                    streams.delete(file);
            });
            streams.set(file, s);
        }
        catch {
            return;
        }
    }
    try {
        s.write(text.endsWith(NL) ? text : text + NL);
        appendGen.set(file, (appendGen.get(file) ?? 0) + 1);
        touchIdle(file);
    }
    catch {
        streams.delete(file);
    }
}
/**
 * 关闭流并**等待真正 `close`**（异步版，评审 Minor）。
 *
 * `closeFile()` 里的 `s.end()` 是异步的：数据虽已 `fsync` 到盘，
 * 但 **fd 还开着** —— Windows 上紧接着 `renameSync` 覆盖这个文件会撞 `EBUSY`。
 * 压缩/滚动这类"要读盘再替换"的路径必须先 `await` 它的完成。
 *
 * @returns **是否真的关闭了**（`true` = 已 close；`false` = 出错或 1s 超时放弃）
 *
 * ★★ 4.5（第二版修正）：原来返回 `void`，调用方无法区分"已关闭"和"超时放弃" ——
 *   而超时放弃时文件可能还有未落盘的写入，压缩继续 read+rename 就会把尾行写进旧 inode。
 */
export function closeFileAsync(file) {
    const it = idleTimers.get(file);
    if (it) {
        clearTimeout(it);
        idleTimers.delete(file);
    }
    // ★★ 4.5（第三版修正）：把"当前活动流"移进 closingStreams，和历史未完成的一起等。
    //   超时**不丢弃登记** —— 否则后续调用找不到那条还在关闭中的流，压缩守卫会误判通过。
    const set = closingStreams.get(file) ?? new Set();
    const active = streams.get(file);
    if (active) {
        streams.delete(file);
        const st0 = active;
        // ★★ 4.5（第七版修正）：**所有尚未 `closed` 的活动流都要纳入等待集合** ——
        //   反例：前一次写入 EIO 后，流可能 `destroyed=true && closed=false` 却仍在 `streams` 里。
        //   下一次追加达到压缩阈值时，若跳过它并立刻返回 `true`，调用方就会在**实际关闭之前**
        //   继续读盘 + 替换文件（代次没变、活动登记又被删了，守卫拦不住）。
        //   `fsync` / `end()` 只对**还没 destroyed** 的流执行（已销毁的不能再碰）。
        if (!st0.closed) {
            if (!st0.destroyed) {
                try {
                    const fd = active.fd;
                    if (typeof fd === 'number' && fd >= 0)
                        fsyncSync(fd);
                }
                catch { /* 刷不动也只能继续 */ }
                try {
                    active.end();
                }
                catch { /* 下面靠 close 事件兜 */ }
            }
            set.add(active);
        }
    }
    if (set.size === 0) {
        closingStreams.delete(file);
        return Promise.resolve(true);
    }
    closingStreams.set(file, set);
    return new Promise((resolve) => {
        let done = false;
        let sawError = false;
        let timer;
        const listeners = [];
        const finish = (ok) => {
            if (done)
                return;
            done = true;
            if (timer)
                clearTimeout(timer);
            for (const l of listeners) {
                try {
                    l.st.off('close', l.onClose);
                    l.st.off('error', l.onErr);
                }
                catch { /* ignore */ }
            }
            resolve(ok);
        };
        // ★★ 4.5（第六版修正）：**只按 `closed` 摘表** ——
        //   `autoDestroy` 后流可能 `destroyed=true` 但 `closed=false`（实际关闭还没完成）。
        //   按 `destroyed` 摘表会让它在下一轮等待里被提前删掉，于是 S2 正常关闭后这里返回 `true`，
        //   而 S1 的关闭其实还没完成 ⇒ `chat-ledger` 继续读盘 + 替换文件（本该放弃本轮）。
        const pruneClosed = () => {
            for (const st of [...set]) {
                const x = st;
                if (x.closed)
                    set.delete(st);
            }
            if (set.size === 0)
                closingStreams.delete(file);
        };
        // ★ 4.5（第四版修正）：**error 一律返回 false** ——
        //   原来 error 与 close 共用 check()，而 EIO 时流可能已经 `closed=true` ⇒ check() 摘掉它
        //   并 resolve(true) ⇒ 绕过 chat-ledger 的失败分支，让本该中止的压缩继续跑。
        const onErr = (st) => {
            sawError = true;
            erroredStreams.add(st);
            pruneClosed();
            if (set.size === 0)
                finish(false);
        };
        // ★★ 4.5（第五版修正）：**正常关闭必须 finish(true)** ——
        //   上一版把 selfClean 写成"只摘表不 finish"，于是正常 close 后 Promise 一直等到 1s 定时器
        //   才返回 `false` ⇒ `chat-ledger.ts` 每次都跳过压缩 ⇒ 台账持续追加不去重。
        //   （这是"每满 200 条就压缩"的核心路径，等于压缩功能整个失效。）
        const onClose = () => {
            pruneClosed();
            if (set.size === 0)
                finish(!sawError);
        };
        // ★ 4.5（第五版修正）：**超时后仍要保留一个独立的摘表监听器** ——
        //   原来 finish 会把所有监听器 `off()` 掉，超时后流真正关闭时没人再从 closingStreams 摘它
        //   ⇒ 集合永久强引用已关闭的流。
        const pruneOnly = () => { pruneClosed(); };
        for (const st of set) {
            if (erroredStreams.has(st))
                sawError = true;
            const errCb = () => onErr(st);
            listeners.push({ st, onClose, onErr: errCb });
            try {
                st.once('close', onClose);
            }
            catch { /* ignore */ }
            try {
                st.once('error', errCb);
            }
            catch { /* ignore */ }
            // ★★ 4.5（第六版修正）：**每个流只挂一次最终清理** ——
            //   原来每次超时都 `once` 一次，`finish()` 又不会摘它 ⇒ 连续 N 轮超时就是 N 个监听器
            //   （兔子实测 12 轮后触发 MaxListenersExceededWarning）。用 WeakSet 去重。
            if (!finalPruneHooked.has(st)) {
                finalPruneHooked.add(st);
                try {
                    st.once('close', pruneOnly);
                }
                catch { /* ignore */ }
            }
        }
        pruneClosed();
        if (set.size === 0) {
            finish(!sawError);
            return;
        }
        // 超时 → false，但 **set 保留在 closingStreams 里**（下次调用会继续等这些流）
        timer = setTimeout(() => finish(false), 1000);
        timer.unref?.();
    });
}
/** 全部冲刷关闭（进程退出前用；best effort，不强求 fsync） */
export function flushAll() {
    for (const [k, s] of [...streams.entries()]) {
        streams.delete(k);
        try {
            s.end();
        }
        catch { /* ignore */ }
    }
}
// 正常退出时尽量把缓冲交出去。注意：'exit' 里不能做异步等待，
// 但 `write()` 的数据此时已经在 Node 的写队列里，`end()` 会触发一次同步刷。
process.on('exit', flushAll);
//# sourceMappingURL=async-append.js.map