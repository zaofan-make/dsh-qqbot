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
export function stampOf(p: string): string {
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

/**
 * 原子写任意文本：先写同目录临时文件再 rename 覆盖。
 *
 * 为什么不用「写 .bak 再写正式」那种两段式：rename 是原子的，
 * 中途崩最多留一个孤儿 tmp（下次写时顺手清），正式文件永远完整。
 */
export function writeTextAtomic(p: string, text: string): void {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = join(dirname(p), `.${basenameSafe(p)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    writeFileSync(tmp, text, 'utf8');
    // Windows 上目标被短暂占用（杀毒/索引）会 EBUSY —— 重试几次，别直接丢掉这次写。
    for (let i = 0; ; i += 1) {
      try {
        renameSync(tmp, p);
        return;
      } catch (err) {
        if (i >= 4) throw err;
        sleepSync(8 * (i + 1));
      }
    }
  } finally {
    // 成功 rename 后 tmp 已不存在；失败时清掉，别在数据目录里攒垃圾。
    try { unlinkSync(tmp); } catch { /* 本来就不在 */ }
  }
}

export function writeJsonAtomic(p: string, text: string): void {
  writeTextAtomic(p, text);
}

function basenameSafe(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}

/** 同步小睡（只用于 rename 重试，毫秒级）。 */
function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  // eslint-disable-next-line no-empty
  while (Date.now() < end) { /* spin */ }
}

/** 深拷贝纯 JSON（调用方会原地改台账，基线必须是独立副本）。 */
function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/**
 * 全进程只注册**一次** `process.on('exit')`（评审 Minor）。
 * 每个实例各绑一个会在单测/热重载反复建 store 时触发监听器泄漏告警。
 */
const EXIT_STORES = new Set<{ flushAll(): void }>();
let exitHooked = false;
function hookExit(store: { flushAll(): void }): void {
  EXIT_STORES.add(store);
  if (exitHooked) return;
  exitHooked = true;
  process.once('exit', () => {
    for (const s of EXIT_STORES) {
      try { s.flushAll(); } catch { /* 退出阶段不抛 */ }
    }
  });
}

interface Slot<T> {
  data: T;
  /**
   * 上次成功落盘（或刚读盘）时的数据快照。
   * `merge` 靠它算「内存相对磁盘的增量」——没有它只能整份覆盖或整份累加，两者都会错。
   */
  flushed: T;
  /** 上次读/写成功时磁盘的指纹；'' = 文件不存在 */
  stamp: string;
  /** 内存里有未落盘改动 */
  dirty: boolean;
  /** 本次脏窗口里被碰过的日期集合（affinity 的 reviews 按天去重要用） */
  days: Set<string>;
}

export interface DebouncedJsonOptions<T> {
  /** 文件绝对路径 */
  fileOf: (dataRoot: string) => string;
  /** 空台账 */
  empty: () => T;
  /** 把磁盘 JSON 认成台账（可做键名迁移）；返回 null = 不认，按空处理 */
  parse: (raw: unknown) => T | null;
  /** dirty 时磁盘被外改：`disk` 为底，回放 `mem` 相对 `flushed` 的增量 */
  merge: (disk: T, mem: T, flushed: T, days: Set<string>) => T;
  /** 写盘前修剪（如按 lastAt 封顶 2000 人）；返回新对象或原地改后返回同一个 */
  prune?: (data: T) => T;
  /** 防抖间隔（默认 1200ms；范围建议 1000~2000） */
  debounceMs?: number;
}

export class DebouncedJsonStore<T> {
  private readonly slots = new Map<string, Slot<T>>();
  private timer: NodeJS.Timeout | null = null;
  private readonly opts: Required<Omit<DebouncedJsonOptions<T>, 'prune'>> & Pick<DebouncedJsonOptions<T>, 'prune'>;

  constructor(opts: DebouncedJsonOptions<T>) {
    this.opts = { debounceMs: 1200, ...opts } as Required<Omit<DebouncedJsonOptions<T>, 'prune'>> & Pick<DebouncedJsonOptions<T>, 'prune'>;
  }

  /** 读台账（内存优先；外改按上文语义处理） */
  load(dataRoot: string): T {
    const p = this.opts.fileOf(dataRoot);
    const slot = this.slots.get(p);
    const diskStamp = stampOf(p);

    if (!slot) {
      const data = this.readDisk(p, diskStamp);
      const created: Slot<T> = { data, flushed: cloneJson(data), stamp: diskStamp, dirty: false, days: new Set() };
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
  save(dataRoot: string, data: T, touchedDay?: string): void {
    const p = this.opts.fileOf(dataRoot);
    let slot = this.slots.get(p);
    if (!slot) {
      const stamp = stampOf(p);
      const base = stamp ? this.readDisk(p, stamp) : this.opts.empty();
      slot = { data, flushed: cloneJson(base), stamp, dirty: false, days: new Set() };
      this.slots.set(p, slot);
    } else {
      slot.data = data;
    }
    slot.dirty = true;
    if (touchedDay) slot.days.add(touchedDay);
    this.schedule();
  }

  /** 立刻同步落盘（dispose / 退出 / 测试断言前） */
  flush(dataRoot?: string): void {
    const targets = dataRoot === undefined
      ? [...this.slots.values()]
      : [this.slots.get(this.opts.fileOf(dataRoot))].filter((s): s is Slot<T> => !!s);
    for (const slot of targets) {
      if (!slot.dirty) continue;
      const p = this.findPathOf(slot);
      if (!p) continue;
      try {
        // ★★ 评审 Major：**写盘前必须再查一次外改**。
        //   防抖窗口内外部改了文件、而之后没经过 `load()`（到点自动 flush 或退出 `flushAll`），
        //   直接拿内存覆盖会把外改彻底抹掉。这里和 `load()` 同口径合并一次。
        const diskStamp = stampOf(p);
        if (diskStamp !== slot.stamp) {
          const disk = this.readDisk(p, diskStamp);
          slot.data = this.opts.merge(disk, slot.data, slot.flushed, slot.days);
          slot.flushed = cloneJson(disk);
          slot.stamp = diskStamp;
        }
        const out = this.opts.prune ? this.opts.prune(slot.data) : slot.data;
        slot.data = out;
        writeJsonAtomic(p, JSON.stringify(out, null, 1));
        // ★ 关键：写完立刻回写指纹 —— 这是「消除 100% cache miss」的那一刀
        slot.stamp = stampOf(p);
        // 快照跟着更新：下次合并算增量时，基线就是「刚落盘的这份」（必须是独立副本）
        slot.flushed = cloneJson(out);
        slot.dirty = false;
        slot.days.clear();
      } catch {
        /* 落盘失败不阻塞主链，下次防抖再试 */
      }
    }
  }

  /** 落盘所有（`process.on('exit')` 用） */
  flushAll(): void {
    this.flush();
  }

  /** 丢弃内存态（测试隔离；不写盘） */
  reset(): void {
    this.slots.clear();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** 有没有未落盘改动（测试/诊断用） */
  isDirty(dataRoot: string): boolean {
    return this.slots.get(this.opts.fileOf(dataRoot))?.dirty ?? false;
  }

  private readDisk(p: string, stampHint?: string): T {
    const stamp = stampHint ?? stampOf(p);
    if (!stamp) return this.opts.empty();
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8')) as unknown;
      return this.opts.parse(raw) ?? this.opts.empty();
    } catch {
      return this.opts.empty();
    }
  }

  private findPathOf(slot: Slot<T>): string | undefined {
    for (const [p, s] of this.slots) if (s === slot) return p;
    return undefined;
  }

  private schedule(): void {
    if (this.timer) return;
    // 模块级单例：只注册一次 exit 钩子，把本次实例挂进集合即可
    hookExit(this);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flushAll();
    }, this.opts.debounceMs);
    // 别为了等一次写盘把进程吊住（CLI 一次性命令/测试跑完就该退）
    this.timer.unref?.();
  }
}
