/**
 * msg-index.ts — 入站消息短索引台账(2026-09-13 主人定)
 *
 * 背景: 完整 msg_id(ROBOT1.0_… 60+ 字符)每轮注入太耗 token。
 * 方案: 入站时给每条消息发一个**短消息号**(形如 `0913a` = 月日 + base36 流水号),
 *       台账落 `{dataRoot}/.qqbot/msg-index/{peer}/refs.json`(分 dsh 会话/peer 建文件夹),
 *       记录 短号 ↔ 完整 msg_id; 注入给 AI 的只有短号; 出站正文写 [rf:短号] → 查表还原
 *       msg_id → message_reference 以"引用"形式发出。
 * 容量: 每个 peer 目录上限 500 条, 超出 FIFO 淘汰最旧(旧消息本就难再引用)。
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeJsonAtomic } from '../shared/debounced-json.js';

/** 每个 peer 台账上限(超出丢最旧) */
export const MSG_INDEX_MAX = 500;
/** 滞回余量：满 MAX + 500 才压缩一次（不能每写一行就整文件重写） */
const HYSTERESIS = 500;
const NL = String.fromCharCode(10);

export interface MsgIndexEntry {
  /** 短消息号(索引), 如 0913a */
  i: string;
  /** 完整 QQ msg_id(ROBOT1.0_…) */
  id: string;
  /** 登记时间 ISO(排查用) */
  t: string;
  /** 发送者 openid(排查用) */
  s?: string;
  /** 发送者昵称(排查用) */
  n?: string;
}

interface StoreFile {
  /** 流水号计数器(base36 递增, 不因淘汰回退) */
  seq: number;
  entries: MsgIndexEntry[];
  /**
   * 已合并到的 WAL 序号（幂等检查点，Batch 3.2）。
   * 崩溃在「写完 refs.json、清 WAL 前」时，重启重放只合并 `w > walApplied`，不会重复入账。
   */
  walApplied?: number;
}

/** WAL 行 = 条目 + 单调序号（+ 流水号，供快照尚未生成时恢复计数器） */
interface WalRow extends MsgIndexEntry {
  w: number;
  /** 登记时的 seq（不因淘汰回退）。老 WAL 没有这个字段时从短号里解码兜底。 */
  q?: number;
}

/** 文件路径 → 内存态（跨调用复用，避免每次都重读整份台账） */
const mem = new Map<string, MemState>();

/** peer 文件夹名(scope + 目标 openid; openid 本身是十六进制安全, 兜底清洗特殊字符) */
export function msgIndexPeerKey(scope: string, targetId: string): string {
  return `${scope}_${String(targetId || '').replace(/[^A-Za-z0-9._-]/g, '_')}`;
}

/** 台账文件路径: {dataRoot}/.qqbot/msg-index/{peer}/refs.json */
export function msgIndexFile(dataRoot: string, scope: string, targetId: string): string {
  return join(dataRoot, '.qqbot', 'msg-index', msgIndexPeerKey(scope, targetId), 'refs.json');
}

/** 伴生 WAL 路径（与 refs.json 同目录） */
function walFileOf(file: string): string {
  return file.replace(/refs\.json$/, 'refs.wal.jsonl');
}

/**
 * 截断 WAL 里**没有换行符的半条记录**。
 *
 * 进程在 `appendFileSync` 中途被杀会留下残片；不截断就继续 append，
 * 新记录会跟残片拼成一整行坏 JSON ⇒ 那条新短号重启后永远解析不出来。
 *
 * ★ 评审 Major：**先 `closeSync(fd)` 再 `truncateSync`** —— Windows 上对仍被打开的句柄
 *   做按路径截断容易撞 `EBUSY`/`EPERM`。
 * ★ 返回 boolean：失败时调用方必须保留 `walReady=false`，下条消息继续重试；
 *   原来吞掉异常还无条件标 ready，截断失败一次后坏尾巴会被新记录拼坏。
 * ★ 从尾部**往前按 4KB 块续找**最后一个换行（不再只读尾部 4KB 就清零）。
 */
function truncatePartialTail(file: string): boolean {
  let keep = -1;
  let size = 0;
  try {
    const st = statSync(file);
    size = st.size;
    if (size === 0) return true;   // 空文件无需截断
    const fd = openSync(file, 'r');
    try {
      const CHUNK = 4096;
      let pos = size;
      while (pos > 0) {
        const len = Math.min(CHUNK, pos);
        pos -= len;
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, pos);
        const idx = buf.lastIndexOf(0x0a);
        if (idx >= 0) { keep = pos + idx + 1; break; }
      }
      if (keep < 0) keep = 0;   // 整个文件都没有换行 = 全残 → 清零
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    // ★ 评审 Bug：新会话**第一次写 WAL 时文件还不存在** —— ENOENT 不是失败，直接算"无需截断"，
    //   否则第一条消息会因为 walReady=false 被守卫跳过、永远写不进 WAL。
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
    return false;   // 其他错误：让调用方保留下次重试
  }
  if (keep >= size) return true;   // 没有残片
  try {
    truncateSync(file, keep);
    return true;
  } catch {
    return false;
  }
}

interface MemState {
  seq: number;
  entries: MsgIndexEntry[];
  /** 最后一条已 append 的 WAL 序号（压缩后写进 refs.json 的 walApplied） */
  lastW: number;
  /** 已截过残片（新会话/append 失败后复位，避免每条消息都跑 4 次 syscall） */
  walReady: boolean;
  /** 快照写失败次数（评审 Minor：用于退避，别每写一条就重试一次坏盘） */
  compactFailCount: number;
  /** 下次允许尝试压缩的时间戳 */
  compactRetryAfter: number;
  /**
   * 本次加载**不完整**（快照或 WAL 读失败，非 ENOENT）——
   * 只读查询可以继续用已验证的条目，但**绝不能**拿它分配新短号。
   */
  incomplete: boolean;
}

function loadState(file: string): MemState {
  const hit = mem.get(file);
  if (hit) return hit;

  let seq = 0;
  const entries: MsgIndexEntry[] = [];
  let walApplied = 0;
  /**
   * 快照读取三态（评审 Minor）：
   *   `ok`      = 读到了；
   *   `missing` = 文件不存在（正常首次建账）；
   *   `error`   = 读失败/格式坏（**不能**当空台账缓存，否则恢复后可能复用旧短号）。
   */
  let loadStatus: 'ok' | 'missing' | 'error' = 'missing';
  try {
    const d = JSON.parse(readFileSync(file, 'utf8')) as StoreFile;
    if (d && Array.isArray(d.entries)) {
      loadStatus = 'ok';
      seq = Number(d.seq) || d.entries.length;
      walApplied = Number(d.walApplied) || 0;
      for (const e of d.entries) {
        if (e && e.i && e.id) {
          entries.push({ i: String(e.i), id: String(e.id), t: String(e.t ?? ''), s: e.s, n: e.n });
        }
      }
    } else {
      loadStatus = 'error';   // 文件在、但结构不对
    }
  } catch (e) {
    loadStatus = (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'error';
  }
  // ★ 读失败：返回**临时空状态**但不写 mem —— 下次调用会重新读盘
  if (loadStatus === 'error') {
    return { seq: 0, entries: [], lastW: 0, walReady: false, compactFailCount: 0, compactRetryAfter: 0, incomplete: true };
  }

  // 重放 WAL：只认完整行（坏行是 append 中途崩的残片）+ 只合并 w > walApplied（幂等）
  // ★★ 评审 Major：**不要在这里截断** ——
  //   ① `resolveMsgIndex` 会走 loadState，只读路径不该改盘；
  //   ② 重放已经用 lastNl 只吃完整行，残片不会污染结果。
  //   截断交给下一次 `registerMsgIndex`（截成功才把 walReady 置 true；失败下条继续重试）。
  let lastW = walApplied;
  try {
    const raw = readFileSync(walFileOf(file), 'utf8');
    // ★ 评审 Minor：**只重放以换行结尾的记录** —— 与截断用同一套完整行边界。
    //   （否则崩溃只丢了最后一个换行时，JSON.parse 仍会接受尾行；重复登记能返回短号，
    //    但下一条新消息会把它截掉 ⇒ 重启后同一短号解析不出来。）
    const lastNl = raw.lastIndexOf(NL);
    if (lastNl >= 0) {
      for (const line of raw.slice(0, lastNl).split(NL)) {
        const s = line.trim();
        if (!s) continue;
        let r: WalRow;
        try { r = JSON.parse(s) as WalRow; } catch { continue; }
        if (!r || typeof r.w !== 'number' || !r.i || !r.id) continue;
        if (r.w <= walApplied) continue;   // 快照已含
        entries.push({ i: String(r.i), id: String(r.id), t: String(r.t ?? ''), s: r.s, n: r.n });
        lastW = Math.max(lastW, r.w);
        // ★ 关键：快照还没生成时 seq 只能从 WAL 恢复 —— 否则每次 load 都从 0 起，
        //   短号会**重复分配**（实测 h3 拿到和 h1 一样的号）。
        const q = typeof r.q === 'number' ? r.q : decodeSeq(r.i);
        if (q !== undefined && Number.isFinite(q)) seq = Math.max(seq, q);
      }
    }
  } catch (e) {
    // WAL 不存在是正常情况；**读失败（非 ENOENT）同样不缓存** ——
    // 否则会用不完整状态给新消息分配短号，恢复后可能与旧短号撞车。
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      // ★ 评审 Minor：快照条目是**已验证**的，别丢（只读查询还能用）；
      //   但标 incomplete —— 不写 mem，也不允许拿它分配新短号。
      return { seq, entries, lastW, walReady: false, compactFailCount: 0, compactRetryAfter: 0, incomplete: true };
    }
  }

  const st: MemState = { seq, entries, lastW, walReady: false, compactFailCount: 0, compactRetryAfter: 0, incomplete: false };
  mem.set(file, st);
  return st;
}

/**
 * 压缩：原子写回 refs.json（带 `walApplied` 检查点）→ 清空 WAL。
 * 顺序不能反：先写快照再清 WAL，中间崩了重放也只合并未合并过的行。
 */
function compact(file: string, st: MemState): void {
  const keep = st.entries.slice(-MSG_INDEX_MAX);
  // ★ 评审 Minor：**先裁内存** —— 快照写失败时也要裁，否则数组一直超限、
  //   每条消息的 `entries.find` 都在超限数组上线性扫描。
  st.entries = keep;
  const data: StoreFile = { seq: st.seq, entries: keep, walApplied: st.lastW };
  try {
    writeJsonAtomic(file, JSON.stringify(data));
    writeFileSync(walFileOf(file), '', 'utf8');
    st.walReady = true;   // WAL 已清空 → 没有残片可截
    st.compactFailCount = 0;
    st.compactRetryAfter = 0;
  } catch {
    // 快照写失败：**不清 WAL**、内存已裁（性能不退化）；退避后再试
    st.walReady = false;
    st.compactFailCount += 1;
    st.compactRetryAfter = Date.now() + Math.min(60_000, 5_000 * st.compactFailCount);
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * 从短号反解 seq（短号 = 月日 4 位 + seq 的 base36）。
 * 只用于兼容"没有 `q` 字段的老 WAL 行"，解不出就返回 undefined（不参与恢复）。
 */
function decodeSeq(i: string): number | undefined {
  const raw = String(i ?? '');
  if (raw.length <= 4) return undefined;
  const n = parseInt(raw.slice(4), 36);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 登记一条入站消息, 返回短消息号(空 msgId → 返回 '')。
 * 同一 msg_id 重复登记 → 复用原短号(防重试/多中间件重复触发)。
 *
 * 落盘策略（Batch 3.2）：
 *   · 正常只 `appendFileSync` 一行极小的 WAL（不新建临时文件、不整表重序列化）
 *   · 满 `MSG_INDEX_MAX + 500` 才原子压缩一次
 *   · append 失败不阻塞消息流：短号照常返回，靠后续压缩落 refs.json 兜底
 */
export function registerMsgIndex(
  dataRoot: string,
  scope: string,
  targetId: string,
  msgId: string,
  meta?: { senderId?: string; senderName?: string },
): string {
  const id = String(msgId || '').trim();
  if (!id || !dataRoot) return '';
  const file = msgIndexFile(dataRoot, scope, targetId);
  const st = loadState(file);
  // ★ 评审 Minor：加载不完整（快照/WAL 读失败）→ **不分配新短号**（等下条恢复后重试），
  //   否则可能复用已被占用的短号，出站解析就会串消息。
  if (st.incomplete) return '';
  const dup = st.entries.find((e) => e.id === id);
  if (dup) return dup.i;

  // ★ 评审 Minor：**新会话首次登记就建 `refs.json` 骨架** ——
  //   USER-GUIDE 承诺「可直接打开查」，不能等到第 1001 条压缩时才存在。
  //   用 `flag: 'wx'` 独占创建：已存在就抛 EEXIST 并被吞掉，绝不会竞态覆盖已有快照。
  try {
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ seq: 0, entries: [], walApplied: 0 }), { flag: 'wx' });
    }
  } catch { /* EEXIST / 写失败 → 忽略 */ }

  const now = new Date();
  st.seq += 1;
  const idx = `${pad2(now.getMonth() + 1)}${pad2(now.getDate())}${st.seq.toString(36)}`;
  // s/n 是排查信息（USER-GUIDE：「带时间与发送者昵称，可直接打开查」）—— 不能丢
  const entry: MsgIndexEntry = { i: idx, id, t: now.toISOString(), s: meta?.senderId, n: meta?.senderName };
  st.entries.push(entry);
  st.lastW += 1;
  try {
    const wal = walFileOf(file);
    mkdirSync(dirname(wal), { recursive: true });
    // ★★ 评审 Major：只在"还没截成功过"时截；**返回 false 就保持未就绪**，下条继续重试
    if (!st.walReady) st.walReady = truncatePartialTail(wal);
    // ★ 评审 Bug：截断失败（残片没清掉）时**绝不能 append** —— 否则新记录会拼在坏尾巴后面写坏。
    //   短号仍在内存里（resolve 查得到），等权限恢复后下条再截断 + 补写。
    if (st.walReady) {
      appendFileSync(wal, JSON.stringify({ w: st.lastW, q: st.seq, ...entry }) + NL, 'utf8');
    }
  } catch {
    // append 失败 → 可能留下残片，下次 append 前重截；不阻塞消息流
    st.walReady = false;
  }
  // ★ 评审 Minor：压缩带**退避** —— 快照连续写失败时别每条消息都重试一次坏盘
  if (st.entries.length > MSG_INDEX_MAX + HYSTERESIS && Date.now() >= st.compactRetryAfter) {
    try { compact(file, st); } catch { /* ignore */ }
  }
  return idx;
}

/** 立刻压缩落盘（测试/诊断用；正常靠阈值自动触发） */
export function flushMsgIndex(dataRoot: string, scope: string, targetId: string): void {
  const file = msgIndexFile(dataRoot, scope, targetId);
  const st = loadState(file);
  // ★ 评审 Minor：**加载不完整时绝不能 compact** ——
  //   场景：快照有 A、WAL 有尚未合并的 B，WAL 读失败会返回"含 A 的 incomplete 状态"；
  //   这时若 compact 成功，会清空 WAL，把 B 永久删掉。
  //   保留完整状态的正常刷新，不完整的等下次重新加载。
  if (st.incomplete) return;
  if (st.entries.length > 0) compact(file, st);
}

/** 丢弃内存态（测试隔离用；不写盘） */
export function resetMsgIndexCache(): void {
  mem.clear();
}

/** 按短消息号查完整 msg_id(大小写不敏感); 查不到返回 undefined */
export function resolveMsgIndex(
  dataRoot: string,
  scope: string,
  targetId: string,
  index: string,
): string | undefined {
  const key = String(index || '').trim().toLowerCase();
  if (!key || !dataRoot) return undefined;
  const st = loadState(msgIndexFile(dataRoot, scope, targetId));
  const hit = st.entries.find((e) => String(e.i).toLowerCase() === key);
  return hit?.id;
}
