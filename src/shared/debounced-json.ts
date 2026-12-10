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
 * 外改冲突语义：
 *   · `dirty=false`：磁盘指纹变了 → 直接重读（外部改的优先）。
 *   · `dirty=true` ：磁盘指纹变了 → **磁盘为底 + 回放内存增量**（交给 `merge`），绝不丢外改、也不丢未落盘互动。
 *   · `dirty=true` ：磁盘没变 → 直接用内存（**不重读**，否则防抖白做）。
 *   · 写盘前**也要**先比一次指纹并合并 —— 防抖窗口内的外部修改不能被到点 flush 静默抹掉（评审 Major）。
 *
 * ⚠️ 读盘失败（EACCES / 半截损坏）与「文件不存在」是两回事：
 *   前者**绝不能**拿 `empty()` 当磁盘基线去合并（会把盘上没动过的数据全抹掉），
 *   必须中止本次写入并走退避重试。
 *
 * ⚠️ `flush*` 是同步的：`process.on('exit')` 里只能跑同步代码。
 */
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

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
/**
 * ★★ 4.3（第三版修正）：`opts.mode` —— **凭据文件必须从创建瞬间就是 0600**。
 *
 * 反例：设置目录可被其他本地用户遍历、目标文件原本 0600、umask=0022 时，
 *   原来用默认权限创建 tmp 再 rename 替换 ⇒ 文件变成 **0644**，
 *   而这份 JSON 里存着整套实例的 `appSecret`（其他本地用户可直接读）。
 *   只"替换后再 chmod"仍有暴露窗口，所以必须在 `writeFileSync` 时就带 mode。
 *   Windows 上 Node 会安全忽略 mode（ACL 由父目录继承）。
 */
export function writeTextAtomic(p: string, text: string, opts?: { mode?: number }): void {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = join(dirname(p), `.${basenameSafe(p)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    writeFileSync(tmp, text, opts?.mode === undefined
      ? 'utf8'
      : { encoding: 'utf8', mode: opts.mode });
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
  // 用 path.basename 更稳（自带处理两种分隔符）
  try { return basename(p); } catch { return p; }
}

/** 同步小睡（只用于 rename 重试，毫秒级）。 */
function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  // eslint-disable-next-line no-empty
  while (Date.now() < end) { /* spin */ }
}

/**
 * 首次读盘失败时的**哨兵指纹**（评审 Major）。
 *
 * 场景：磁盘上已有整份历史台账，但第一次 `load()`/`save()` 时 `readFileSync`
 * 被 Windows Defender 短暂锁住 → 返回 `null`。如果这时把 `stamp` 记成真实指纹，
 * 到点 `flush()` 一比对「指纹没变」就跳过合并，直接拿一条新数据把整份历史覆盖清零。
 * 记成这个永不等于 `mtimeMs:size` 的哨兵 ⇒ flush 必然走 `reconcileDisk`：
 * 文件恢复可读就安全合并，仍不可读就中止写入并退避重试。
 */
const READ_FAILED_STAMP = '__read_failed__';

/** 深拷贝纯 JSON（调用方会原地改台账，基线必须是独立副本）。 */
function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/**
 * 待回放的「复习日期」，**按人**分桶（评审 Minor）。
 *
 * 原来是整份文件一个 `Set` —— 跨午夜时 B 在周一互动、A 在周二首次互动，
 * 集合里同时有周一和周二，合并时会给 A 错扣一次（因为磁盘 A 的周一也在这个集合里）。
 * 改成 `person:<id> → Set<日期>` 后只扣「这个人自己」与磁盘重叠的日期。
 */
export type PendingDays = Map<string, Set<string>>;

/**
 * 全进程只注册**一次** `process.on('exit')`（评审 Minor）。
 * 每个实例各绑一个会在单测/热重载反复建 store 时触发监听器泄漏告警。
 */
const EXIT_STORES = new Set<{ flushAll(fromExit?: boolean): void }>();
let exitHooked = false;
function hookExit(store: { flushAll(fromExit?: boolean): void }): void {
  EXIT_STORES.add(store);
  if (exitHooked) return;
  exitHooked = true;
  process.once('exit', () => {
    for (const s of EXIT_STORES) {
      try { s.flushAll(true); } catch { /* 退出阶段不抛 */ }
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
  /** 待回放的复习日期（按人） */
  days: PendingDays;
}

export interface DebouncedJsonOptions<T> {
  /** 文件绝对路径 */
  fileOf: (dataRoot: string) => string;
  /** 空台账 */
  empty: () => T;
  /** 把磁盘 JSON 认成台账（可做键名迁移）；返回 null = 不认，按空处理 */
  parse: (raw: unknown) => T | null;
  /**
   * dirty 时磁盘被外改：`disk` 为底，回放 `mem` 相对 `flushed` 的增量。
   * `days` 是**可变**的：合并方要把「已经和磁盘抵扣过的日期」删掉，
   * 否则同一批日期在后续合并里会被二次抵扣。
   */
  merge: (disk: T, mem: T, flushed: T, days: PendingDays) => T;
  /** 写盘前修剪（如按 lastAt 封顶 2000 人）；返回新对象或原地改后返回同一个 */
  prune?: (data: T) => T;
  /** 防抖间隔（默认 1200ms；范围建议 1000~2000） */
  debounceMs?: number;
}

export class DebouncedJsonStore<T> {
  private readonly slots = new Map<string, Slot<T>>();
  private timer: NodeJS.Timeout | null = null;
  /** 连续写盘失败次数（用于退避重试；成功/新写入归零） */
  private retryCount = 0;
  /** 进程正在退出：不再排任何定时器（exit 回调里只能同步跑） */
  private exiting = false;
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
      const disk = this.readDisk(p, diskStamp);
      const data = disk ?? this.opts.empty();
      const created: Slot<T> = {
        data,
        flushed: cloneJson(data),
        // ★ 读失败（磁盘有文件但没读出来）→ 记哨兵，让下一次 flush 必然触发合并；
        //   否则会「指纹相同 → 跳过合并 → 一条新数据把整份历史覆盖」。
        stamp: disk === null ? READ_FAILED_STAMP : diskStamp,
        dirty: false,
        days: new Map(),
      };
      this.slots.set(p, created);
      return created.data;
    }

    if (slot.dirty) {
      // 有未落盘改动：磁盘没变就别重读（否则防抖白做）；变了才合并，且**磁盘为底**。
      if (diskStamp !== slot.stamp) this.reconcileDisk(p, slot, diskStamp);
      return slot.data;
    }

    if (diskStamp !== slot.stamp) {
      const data = this.readDisk(p, diskStamp);
      // 读失败（null）：保持内存现状，等下一次重试；别用空数据覆盖
      if (data !== null) {
        slot.data = data;
        slot.flushed = cloneJson(data);
        slot.stamp = diskStamp;
      }
    }
    return slot.data;
  }

  /** 记一笔改动：更新内存 + 标脏 + 调度防抖落盘 */
  save(dataRoot: string, data: T, touched?: { key: string; day: string }): void {
    const p = this.opts.fileOf(dataRoot);
    let slot = this.slots.get(p);
    if (!slot) {
      const stamp = stampOf(p);
      const disk = stamp ? this.readDisk(p, stamp) : this.opts.empty();
      const base = disk ?? this.opts.empty();
      slot = {
        data,
        flushed: cloneJson(base),
        // ★ 同 load()：读失败记哨兵，别让 flush 误以为"盘上就是空的"
        stamp: disk === null ? READ_FAILED_STAMP : stamp,
        dirty: false,
        days: new Map(),
      };
      this.slots.set(p, slot);
    } else {
      slot.data = data;
    }
    slot.dirty = true;
    if (touched && touched.key && touched.day) {
      let set = slot.days.get(touched.key);
      if (!set) { set = new Set(); slot.days.set(touched.key, set); }
      set.add(touched.day);
    }
    this.retryCount = 0;   // 有新数据进来 → 重置退避
    this.schedule(this.opts.debounceMs);
  }

  /** 立刻同步落盘（dispose / 退出 / 测试断言前） */
  flush(dataRoot?: string): void {
    const targets = dataRoot === undefined
      ? [...this.slots.values()]
      : [this.slots.get(this.opts.fileOf(dataRoot))].filter((s): s is Slot<T> => !!s);
    let failed = false;
    for (const slot of targets) {
      if (!slot.dirty) continue;
      const p = this.findPathOf(slot);
      if (!p) continue;
      try {
        // ★★ 评审 Major：**写盘前必须再查一次外改**。
        //   防抖窗口内外部改了文件、而之后没经过 `load()`（到点自动 flush 或退出 `flushAll`），
        //   直接拿内存覆盖会把外改彻底抹掉。
        const diskStamp = stampOf(p);
        if (diskStamp !== slot.stamp) {
          // 读失败 → 中止本次写入（保持 dirty），别拿空基线覆盖
          if (!this.reconcileDisk(p, slot, diskStamp)) { failed = true; continue; }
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
        failed = true;
        /* 落盘失败不阻塞主链 —— 下面统一排退避重试 */
      }
    }
    if (!failed) {
      this.retryCount = 0;
      // ★ 评审 Minor：所有槽都清脏后顺手清掉定时器 ——
      //   否则假定时器测试/长时间空闲会残留一个未触发的 timer。
      const anyDirty = [...this.slots.values()].some((s) => s.dirty);
      if (!anyDirty && this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    }
    if (failed) this.scheduleRetry();
  }

  /**
   * 落盘所有。
   * @param fromExit `process.on('exit')` 里调用：只同步写，**不再排任何定时器**
   */
  flushAll(fromExit = false): void {
    if (fromExit) this.exiting = true;
    this.flush();
  }

  /** 丢弃内存态（测试隔离；不写盘） */
  reset(): void {
    this.slots.clear();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.retryCount = 0;
  }

  /** 有没有未落盘改动（测试/诊断用） */
  isDirty(dataRoot: string): boolean {
    return this.slots.get(this.opts.fileOf(dataRoot))?.dirty ?? false;
  }

  /** 读盘：`null` = 读/解析失败（≠ 文件不存在） */
  private readDisk(p: string, stampHint?: string): T | null {
    const stamp = stampHint ?? stampOf(p);
    if (!stamp) return this.opts.empty();   // 文件不存在 → 空台账
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8')) as unknown;
      return this.opts.parse(raw) ?? this.opts.empty();
    } catch {
      // ★ 读失败/半截损坏：不能当空台账（否则合并会把盘上未动过的数据抹掉）
      return null;
    }
  }

  /**
   * 外改合并（`load()` 与 `flush()` 共用）。
   * @returns false = 读盘失败，调用方应中止本次写入
   */
  private reconcileDisk(p: string, slot: Slot<T>, diskStamp: string): boolean {
    const disk = this.readDisk(p, diskStamp);
    if (disk === null) return false;
    slot.data = this.opts.merge(disk, slot.data, slot.flushed, slot.days);
    slot.flushed = cloneJson(disk);
    slot.stamp = diskStamp;
    return true;
  }

  private findPathOf(slot: Slot<T>): string | undefined {
    for (const [p, s] of this.slots) if (s === slot) return p;
    return undefined;
  }

  private schedule(delayMs: number): void {
    if (this.exiting) return;
    if (this.timer) return;
    // 模块级单例：只注册一次 exit 钩子，把本次实例挂进集合即可
    hookExit(this);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flushAll();
    }, delayMs);
    // 别为了等一次写盘把进程吊住（CLI 一次性命令/测试跑完就该退）
    this.timer.unref?.();
  }

  /**
   * 写盘失败后**退避重试**（评审 Minor）。
   * 原来失败只把 dirty 留着、定时器却没了 ⇒ 文件恢复可写后不会自己再刷，
   * 空闲期间面板/脚本会一直读到旧文件。
   * 退避：2s → 8s → 18s → 32s…（封顶 15s），成功或新 save 归零。
   */
  private scheduleRetry(): void {
    if (this.exiting) return;
    this.retryCount += 1;
    const delay = Math.min(15000, 2000 * this.retryCount * this.retryCount);
    this.schedule(delay);
  }
}
