/**
 * intimacy-ledger.ts — 亲密度**日报台账**（2026-09-13 主人定, 用来出《本周亲密度小报》）
 *
 * 为什么再记一份: `affinity.json` 是**累计**计数(一辈子总和), 出不了"本周"这种窗口;
 *   这里按**天**分桶, 每桶记每人当天的可观测量 → 出小报时按最近 N 天求和即可。
 *
 * 只记**肉眼可核的事实**(不记内容、不记语义, 群里随时能核对):
 *   · msgs     当天说了多少条
 *   · mentions 当天点名她多少次
 *   · replies  当天"接她的话"多少次(本地小模型判定相关度 ≥ 0.6)
 *   · imgs     当天发的图/表情包多少张(投喂度)
 *
 * 存储: `{dataRoot}/.qqbot/intimacy-daily.json`
 *   `{ "days": { "2026-09-13": { "group:<gid>|<senderId>": { name, msgs, mentions, replies, imgs } } } }`
 * 保留: 最近 {@link KEEP_DAYS} 天(默认 14), 更早的自动丢 —— 文件永远是几十 KB 级别。
 */
import { join } from 'node:path';
import { DebouncedJsonStore } from '../shared/debounced-json.js';

/** 保留天数(14 天: 够出"本周"和"上周对比") */
export const KEEP_DAYS = 14;

export interface DayCell {
  name?: string;
  msgs: number;
  mentions: number;
  replies: number;
  imgs: number;
}

interface LedgerFile {
  days: Record<string, Record<string, DayCell>>;
}

function pathOf(dataRoot: string): string {
  return join(dataRoot, '.qqbot', 'intimacy-daily.json');
}

function todayKey(now = Date.now()): string {
  const d = new Date(now);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function prune(data: LedgerFile): LedgerFile {
  const keys = Object.keys(data.days).sort();
  if (keys.length <= KEEP_DAYS) return data;
  for (const k of keys.slice(0, keys.length - KEEP_DAYS)) delete data.days[k];
  return data;
}

/**
 * 外改合并（Batch 3.1）：这里是**纯累加计数器**（不存在"覆盖语义"），
 * 所以磁盘做底 + 回放内存增量就够，不需要按 lastAt 取新。
 */
function mergeLedger(disk: LedgerFile, mem: LedgerFile, base: LedgerFile): LedgerFile {
  const days: Record<string, Record<string, DayCell>> = {};
  for (const [day, bucket] of Object.entries(disk.days)) days[day] = { ...bucket };
  for (const [day, bucket] of Object.entries(mem.days)) {
    for (const [key, cell] of Object.entries(bucket)) {
      const b = base.days[day]?.[key];
      // ★★ 评审 Major：内存里这条自上次落盘后**没动过** ⇒ 一律以磁盘为准。
      //   外部删掉的日期/成员不复活、外部改过的昵称不被冲回旧值。
      const unchanged = !!b
        && cell.msgs === b.msgs
        && cell.mentions === b.mentions
        && cell.replies === b.replies
        && cell.imgs === b.imgs
        && (cell.name ?? '') === (b.name ?? '');
      if (unchanged) continue;
      // 只有真要写时才建日期桶（避免给"全被跳过"的日期留下空对象）
      const out = (days[day] ??= {});
      const d = out[key];
      if (!d) {
        out[key] = { ...cell };
        continue;
      }
      const add = (k: 'msgs' | 'mentions' | 'replies' | 'imgs'): number =>
        Math.max(0, (cell[k] ?? 0) - (b?.[k] ?? 0));
      out[key] = {
        // ★ 评审 Minor：同 mergeAffinity —— 内存没改昵称时**直接用磁盘的**（尊重外部删除）
        name: (cell.name !== undefined && cell.name !== b?.name) ? cell.name : d.name,
        msgs: d.msgs + add('msgs'),
        mentions: d.mentions + add('mentions'),
        replies: d.replies + add('replies'),
        imgs: d.imgs + add('imgs'),
      };
    }
  }
  return { days };
}

/**
 * 日报台账存储：防抖 1.2s + 原子写 + 写完回写 mtime。
 *
 * ⚠️ 2026-12-09 Batch 3.1：原来每条群消息整文件 writeFileSync（一天几百条 = 几百次全量写）。
 *   现在攒 1.2s 写一次；退出/`flushIntimacy()` 兜底。
 */
const store = new DebouncedJsonStore<LedgerFile>({
  fileOf: pathOf,
  empty: () => ({ days: {} }),
  parse: (raw) => {
    const r = raw as LedgerFile | null;
    if (!r || typeof r !== 'object' || !r.days || typeof r.days !== 'object') return null;
    return { days: r.days };
  },
  merge: mergeLedger,
  prune,
  debounceMs: 1200,
});

function load(dataRoot: string): LedgerFile {
  return store.load(dataRoot);
}

function save(dataRoot: string, data: LedgerFile): void {
  // 这里没有按天的去重语义（纯累加），不需要 touched 日期
  store.save(dataRoot, data);
}

/** 立刻同步落盘（dispose / 退出兜底 / 单测断言前） */
export function flushIntimacy(dataRoot?: string): void {
  store.flush(dataRoot);
}

/** 记一条(每条群消息调一次): key = `group:<gid>|<senderId>` */
export function touchDaily(
  dataRoot: string,
  gid: string,
  senderId: string,
  opts: { name?: string; mention?: boolean; reply?: boolean; img?: boolean } = {},
): void {
  if (!dataRoot || !gid || !senderId) return;
  try {
    const data = load(dataRoot);
    const day = todayKey();
    const bucket = (data.days[day] ??= {});
    const key = `group:${gid}|${senderId}`;
    const cell = (bucket[key] ??= { msgs: 0, mentions: 0, replies: 0, imgs: 0 });
    cell.msgs += 1;
    if (opts.mention) cell.mentions += 1;
    if (opts.reply) cell.replies += 1;
    if (opts.img) cell.imgs += 1;
    if (opts.name) cell.name = String(opts.name).slice(0, 40);
    // 修剪由 store 在落盘时统一做（不用每条消息都排序一遍）
    save(dataRoot, data);
  } catch { /* ignore */ }
}

export interface WeeklyRow {
  key: string;
  name?: string;
  msgs: number;
  mentions: number;
  replies: number;
  imgs: number;
  /** 有互动的天数(体现"常来"还是"来一次爆刷") */
  activeDays: number;
}

/** 汇总最近 days 天(默认 7)的每人数据, 按 msgs 降序 */
export function weeklyRows(dataRoot: string, days = 7, now = Date.now()): WeeklyRow[] {
  const data = load(dataRoot);
  const dayKeys: string[] = [];
  for (let i = 0; i < days; i += 1) dayKeys.push(todayKey(now - i * 86400_000));
  const agg = new Map<string, WeeklyRow & { daySet: Set<string> }>();
  for (const dk of dayKeys) {
    const bucket = data.days[dk];
    if (!bucket) continue;
    for (const [key, cell] of Object.entries(bucket)) {
      const cur = agg.get(key) ?? { key, name: cell.name, msgs: 0, mentions: 0, replies: 0, imgs: 0, activeDays: 0, daySet: new Set<string>() };
      cur.msgs += cell.msgs;
      cur.mentions += cell.mentions;
      cur.replies += cell.replies;
      cur.imgs += cell.imgs;
      cur.name = cell.name || cur.name;
      cur.daySet.add(dk);
      agg.set(key, cur);
    }
  }
  return [...agg.values()]
    .map((x) => ({ ...x, activeDays: x.daySet.size }))
    .sort((a, b) => b.msgs - a.msgs);
}

/** 台账文件路径(脚本/面板用) */
export function ledgerPathOf(dataRoot: string): string {
  return pathOf(dataRoot);
}
