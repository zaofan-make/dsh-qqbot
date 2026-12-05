/**
 * contextless-store.ts — 「无上下文模式」的**按会话**开关存储（2026-09-27 主人定）。
 *
 * 需求（主人原话）：
 *   「无上下文模式，开启后自动删除历史对话，在 dock 页面但会话里开启」
 *   —— 在 dock 面板里对**某个会话**开启；开启后该会话**每轮都丢掉历史对话**
 *      （只保留系统规则 + 「@ 之前 N 条群消息」），用来大幅省 token。
 *
 * 与其他配置的区别：
 *   - 全局配置（`config.contextlessMode`）是"所有会话都这样"；
 *   - 本文件是"**只有这个会话**这样"（会话级覆盖，优先级高于全局）。
 *
 * 存储：`{dataRoot}/.qqbot/contextless.json`，结构 `{ "<sessionKey>": { enabled, window } }`。
 *   ⚠️ 只放"开关 + 条数"，不放任何消息内容 —— 群消息内容由既有的 mediaHistoryBuffer 管。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, renameSync } from 'node:fs';
import { diagWrite } from '../shared/diag.js';
import { join, dirname } from 'node:path';

/** 单个会话的无上下文设置 */
export interface ContextlessSetting {
  /** 是否对该会话开启"每轮丢历史" */
  enabled: boolean;
  /** 保留「@ 之前」多少条群消息（0 = 一条都不带，只留系统规则） */
  window: number;
  /**
   * 「智能判断」子模式（2026-10-01 主人设计）—— **与 window 互斥**。
   *   true  = 不按固定条数：交给 AI **每轮自己判断话题**，结束就调 `context_compact` /
   *           `context_drop` 自主压缩或丢弃历史，只需留下自己写的要点（存独立文件，压缩碰不到）；
   *   false/缺省 = 老行为：每轮只带「@ 之前 window 条」。
   * ⚠️ 与 window 互斥（勾它时面板会把「按条数保留」取消）；
   *    ⚠️ 但**与 segment 不互斥**（2026-12-05 主人纠正）：两者做的是不同的事，可以同时开。
   */
  smart?: boolean;
  /**
   * **分段压缩**（2026-11-06 主人定）：只压「上回合结束 → 本回合开始」这一段，
   * 更早的历史一个字都不动（前缀不变 ⇒ 缓存照样命中）。
   * 与 window 互斥（window 是"每轮只带 N 条"）；**与 smart 可以同时开**（2026-12-05 主人纠正）。
   */
  segment?: boolean;
  /** 分段压缩保留条数：这段里最后 N 条普通消息留下，更旧的压成一个占位节点 */
  segmentKeep?: number;
  /**
   * 分段压缩·**价值分保命门槛**（0 = 关闭）：入站时本地小模型给每条消息打过分（0~1），
   * 分数 ≥ 这个值的消息**即使排在 N 条之外也保留**。主人举例：填 0.78，那 0.99 和 0.79 两个都留。
   */
  segmentScoreMin?: number;
  /** 备忘条数上限（面板可设；超出自动丢最旧） */
  memoMax?: number;
}

const DEFAULT_SETTING: ContextlessSetting = { enabled: false, window: 5, smart: undefined };

let storePath = '';
let loaded = false;
const table = new Map<string, ContextlessSetting>();

function ensureDir(p: string): void {
  try { mkdirSync(dirname(p), { recursive: true }); } catch { /* ignore */ }
}

/**
 * 兜底：若没人调过 initContextlessStore（例如"桥"那份模块实例与插件侧不是同一个），
 * 就按 DSH_HOME / 家目录推一个路径，**至少要能落盘**（2026-09-27 群聊AI排查发现：
 * storePath 为空时 persist() 直接 return，前端照样收到 ok，造成"开关永远存不上"）。
 */
function ensurePath(): void {
  if (storePath) return;
  try {
    // ⚠️ 这只是"最后兜底"：正常路径应由 bootstrap(插件侧) 或桥的 loadContextlessStore() 显式 init。
    //    兜底路径放在 {DSH_HOME} 下，若真的用到它，说明调用方没 init（两份模块实例的老问题）。
    const home = (process.env.DSH_HOME && process.env.DSH_HOME.trim())
      || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh');
    storePath = join(home, 'qqbot-contextless.json');
  } catch { /* ignore */ }
}

/**
 * dataRoot → `contextless.json` 的完整路径。
 * 与 `initContextlessStore` 同口径；设置面板的桥（settings-host.js）用它**按请求钉根**。
 */
export function contextlessFileOf(dataRoot: string): string {
  return join(dataRoot, '.qqbot', 'contextless.json');
}

/** 绑定 dataRoot（apply 时调一次；之后所有读写都落在这里） */
export function initContextlessStore(dataRoot: string): void {
  const next = contextlessFileOf(dataRoot);
  // ★ 2026-12-05：幂等短路 —— **但必须带磁盘校验**。
  //   只看"路径没变且加载过"不够：另一份模块实例（桥 vs 插件）或另一个 dsh 进程随时会改同一个
  //   contextless.json。那时我们按缓存读，面板会一直显示旧值；更糟的是下一次写会把旧值写回去。
  //   所以只有**所有已知根的 mtime 都没动**才跳过。
  if (next === storePath && loaded && !rootsChangedOnDisk()) return;
  // ⚠️ 2026-09-27 修：多实例共享一个模块级 storePath 时，后 init 的会覆盖前面的
  //   （实测：A 实例读到了 B 实例的目录）。这里改为**记住多个根**，
  //   读的时候把各根合并（同一 key 取先出现的），写的时候写回"该 key 原来所在的根"。
  if (!storePath) storePath = next;
  if (!roots.includes(storePath)) roots.push(storePath);
  if (!roots.includes(next)) roots.push(next);
  storePath = next;
  loaded = false;
  table.clear();
  // ★ 2026-12-05 补：重读前必须清归属表。否则会留下指向旧文件（甚至已删除 key）的残影，
  //   persist() 照着残影把条目写进错误的文件 —— 正是 CodeRabbit 说的那类跨实例污染。
  keyOwner.clear();
  for (const p of roots) loadFrom(p);
  rememberMtimes();
  // ★★ 2026-12-05（反重力复审 P0）：这里**必须**把 loaded 置回 true。
  //
  //   原来只写了 `loaded = false`（为了让下面的 re-read 生效），却没在读完后再置 true。
  //   后果是组合性的、单看每一段都不像问题：
  //     ① 上面那条幂等短路 `loaded && …` 永远不成立 ⇒ init 一路空转；
  //     ② 更要命的是紧接着任何一次 `load()` 都会**再全量重读一遍**，并在末尾
  //        `rememberMtimes()` —— 把"别人刚写进去的新 mtime"登记成"我已经是最新"；
  //     ③ 于是下一次 `init(同一个根)` 判定"磁盘没动"直接短路 ⇒ **永久读到过期旧值**。
  //   这正好把第四轮"只确认真正写过的 mtime"那条修复从背后击穿。
  loaded = true;
}

/** 已知的数据根文件路径（多实例场景下不止一个） */
const roots: string[] = [];
/** 每个 key 归属哪个文件（写回时用它，避免把 A 实例的开关写到 B 实例目录） */
const keyOwner = new Map<string, string>();

/** 把一个文件纳入"已知根"并读进表（幂等；**不改变** storePath） */
function adoptRoot(file: string): void {
  if (!file) return;
  if (!roots.includes(file)) {
    roots.push(file);
    // ★ 2026-12-05（反重力复审 P2）：新纳入的根要顺手登记指纹。
    //   不登记的话它在 `rootsChangedOnDisk()` 里恒为"变了"，每次 init 都白重读一遍。
    //   这里记的是"我刚读完它时的样子"（loadFrom 紧随其后）。
    rememberMtime(file);
  }
  loadFrom(file);
}

/** 把一个 JSON 对象里的条目填进表（已存在的 key 不覆盖，先到的优先） */
function applyRaw(file: string, raw: Record<string, unknown>): void {
  for (const [key, v] of Object.entries(raw)) {
    if (table.has(key)) continue;
    const o = v as { enabled?: unknown; window?: unknown; smart?: unknown; memoMax?: unknown; segment?: unknown; segmentKeep?: unknown; segmentScoreMin?: unknown };
    table.set(key, {
      enabled: o?.enabled === true,
      smart: o?.smart === undefined ? undefined : o.smart === true,
      segment: o?.segment === true,
      segmentKeep: Number(o?.segmentKeep) > 0 ? Math.max(1, Math.trunc(Number(o.segmentKeep))) : undefined,
      segmentScoreMin: Number(o?.segmentScoreMin) > 0 ? Math.min(1, Number(o.segmentScoreMin)) : undefined,
      memoMax: Number(o?.memoMax) > 0 ? Number(o.memoMax) : undefined,
      window: Number.isFinite(Number(o?.window)) ? Math.max(0, Math.trunc(Number(o.window))) : DEFAULT_SETTING.window,
    });
    keyOwner.set(key, file);   // 记住这个 key 是从哪个文件读来的
  }
}

/** 从某个文件读入表（已存在的不覆盖，先到的优先） */
function loadFrom(p: string): void {
  try {
    if (!p || !existsSync(p)) return;
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return;
    applyRaw(p, raw);
  } catch { /* 损坏的文件当空表 */ }
}

/** 所有已知文件路径（诊断用） */
export function describeStorePaths(): string {
  try { ensurePath(); return [storePath, ...roots].filter(Boolean).join(' | '); } catch { return '(err)'; }
}

function load(): void {
  if (loaded) return;
  loaded = true;
  ensurePath();
  const targets = [storePath, ...roots].filter(Boolean);
  for (const p of targets) loadFrom(p);
  rememberMtimes();
}

/**
 * 各已知根上次读 / 写时的**文件指纹**（mtime + size）。
 * 用来回答一个只有文件系统能回答的问题：**我读过之后，别人改过它吗？**
 */
const rootFingerprints = new Map<string, string>();

/**
 * 文件指纹：`mtimeMs:size`（单次 stat）。
 * ⚠️ 只看 `mtimeMs` 的话，同一毫秒内的两次写会被判成"没变" —— 加 size 把碰撞面收窄，
 *   而且不多花一次系统调用（反重力复审 P2 建议）。
 */
function fingerprintOf(p: string): string {
  try {
    if (!p || !existsSync(p)) return 'none';
    const st = statSync(p);
    return st.mtimeMs + ':' + st.size;
  } catch { return 'err'; }
}

function rememberMtimes(): void {
  for (const p of roots) rootFingerprints.set(p, fingerprintOf(p));
}

/**
 * 只登记**本次真的读 / 写过的那个文件**（2026-12-05 · CodeRabbit Major）。
 *
 * 用全量的 `rememberMtimes()` 会连"根本没刷新过的根"一起标成"已是最新"：比如当前绑定 B、
 * 外部改了 B，我们再 `setContextlessIn(A, …)` —— 只写了 A，却把 B 的新指纹也记上，
 * 于是下一次 `init(B)` 短路，面板继续读旧值。
 */
function rememberMtime(file: string): void {
  if (file) rootFingerprints.set(file, fingerprintOf(file));
}

/** 已知根里有没有文件在我们读过之后被改过（另一份模块实例 / 另一个进程） */
function rootsChangedOnDisk(): boolean {
  // 没登记过（`''`）一律当"变了"，宁可多重读一次
  for (const p of roots) if (fingerprintOf(p) !== (rootFingerprints.get(p) ?? '')) return true;
  return false;
}

/**
 * 写之前把某个文件**按磁盘重建**（2026-12-05 · CodeRabbit Major）。
 *
 * 缓存里的值可能就是旧的：桥和插件是两份模块实例，另一边（或用户另开的 dsh）改过文件而我们
 * 没重读。拿旧值 merge 再写回 = 把对方那次修改抹掉。真实症状：只需提交 `window=9`，
 * 磁盘上已经被改成 `enabled:false` 的那条却被缓存里的 `enabled:true` 覆盖回去。
 *
 * ⚠️ 必须**先读到内容、成功了才替换缓存**（CodeRabbit Major）：原来"先删缓存再 loadFrom"，
 *   而 loadFrom 会把读取异常吞掉 —— 文件存在但读不出来（权限/占用/瞬时 IO）时，缓存里该文件
 *   的条目被清空，紧接着的写回就只剩本次改的那一条，**其他 key 全被删掉**，接口还返回成功。
 *   文件不存在可以当空表（合法）；其它读失败一律不动缓存，宁可写旧值也不能丢数据。
 */
function refreshFromDisk(file: string): void {
  if (!file) return;
  let parsed: Record<string, unknown> | null = null;
  try {
    if (!existsSync(file)) {
      parsed = {};                                   // 文件不存在 = 空表
    } else {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;   // 形态不对：不动缓存
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    return;                                          // 读/解析失败：不动缓存
  }
  for (const k of Array.from(table.keys())) {
    if (keyOwner.get(k) === file) { table.delete(k); keyOwner.delete(k); }
  }
  applyRaw(file, parsed);
  rememberMtime(file);
}

function persist(touched?: Iterable<string>): void {
  try {
    ensurePath();
    if (!storePath) return;
    // ★ 2026-12-05（CodeRabbit Major · 只写本次涉及的文件）：
    //   上一版虽然把"补空桶"限定在 touched，但**写回**仍然按 table 全量分组 —— 只要某个文件
    //   在缓存里还有条目（可能是别的模块实例读完之后又被改过的），就会被这份过期快照整个覆盖。
    //   现在只写 touched 里的文件，其余文件**一个字节都不碰**；touched 里没条目的照样写 `{}`
    //   （"删到空"必须落盘，否则下次 init 又读回来）。
    const files = new Set<string>();
    for (const p of (touched ?? [storePath])) if (p) files.add(p);
    if (!files.size) files.add(storePath);
    for (const file of files) {
      const obj: Record<string, ContextlessSetting> = {};
      for (const [k, v] of table) if ((keyOwner.get(k) || storePath) === file) obj[k] = v;
      try {
        ensureDir(file);
        // ★ 2026-12-05（反重力复审 P2）：**原子写**（同目录 tmp → rename）。
        //   直接覆盖时，另一个进程/模块实例可能读到半截 JSON，`loadFrom` 会把整份当空表，
        //   紧接着的写回就把对方所有条目抹掉。
        const tmp = file + '.' + process.pid + '.tmp';
        writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
        renameSync(tmp, file);
        rememberMtime(file);          // ★ 只登记真的写过的那个文件，别的根保持旧指纹
      } catch { /* 单个文件失败不影响其它 */ }
    }
  } catch { /* 写失败不影响运行 */ }
}

/**
 * 落盘追踪（2026-09-27 加，专治"静默失败"）：
 * 这个功能前后踩了 9 个坑，其中 8 个都不报错 —— 全靠反复试探。
 * 现在把「被调用 / 跳过原因 / 结果 / 异常」统统追加到 {dataRoot}/.qqbot/contextless-trace.log，
 * 一出问题先看这个文件，别再猜。
 */
export function traceContextless(line: string): void {
  // ★ 2026-10-06 还债：收口到统一诊断底座（默认关 / 2MB 上限 / 自动轮转 / 只写一个位置）。
  //   以前这里**没有任何上限**（实测一路涨到 25 MB），同一条内容还往三个地方各写一份，
  //   并且每行都往终端 console.error 刷屏。要排查时开配置项 `diagLog`
  //   （或 `set DSH_QQBOT_DIAG=1` 重启）即可。
  diagWrite('contextless-trace', line);
}


/** 诊断：当前绑定的文件路径（trace 用） */
export function describeStorePath(): string {
  try { ensurePath(); return storePath || '(empty)'; } catch { return '(err)'; }
}

/** 读某会话的设置（未设置 → 默认关） */
export function getContextless(sessionKey: string): ContextlessSetting {
  ensurePath();
  load();
  return table.get(sessionKey) ?? { ...DEFAULT_SETTING };
}

/**
 * 把一次 patch 合进当前值（纯函数：写盘与"按请求钉根"两条路径共用一份合并规则）。
 *
 * ⚠️ 2026-12-05 顺手补：原实现的返回值里**漏了 `memoMax`**（接口有这个字段、`loadFrom`
 *   也读它、面板 POST 也传它，只有写回时被丢掉）—— 属于典型的"假接口"：面板上改备忘条数
 *   上限，存下去就没了。这里补上，合并口径与 `loadFrom` 保持一致。
 */
function mergeSetting(cur: ContextlessSetting, patch: Partial<ContextlessSetting>): ContextlessSetting {
  return {
    enabled: patch.enabled === undefined ? cur.enabled : patch.enabled === true,
    window: patch.window === undefined
      ? cur.window
      : Math.max(0, Math.trunc(Number(patch.window)) || 0),
    // 2026-10-01: 「智能判断」子模式（与 window **互斥**）——
    //   这里只**存值、不互斥清零**，这样主人在 UI 上来回切换时 window 的旧值不会丢；
    // 2026-12-05 主人纠正：smart 与 **segment** 不互斥（两件事），写入侧不做任何互斥，
    //   只有「按条数」那条由面板联动取消（window 与 smart 互斥）。
    smart: patch.smart === undefined ? cur.smart : patch.smart === true,
    segment: patch.segment === undefined ? (cur.segment === true) : patch.segment === true,
    segmentKeep: patch.segmentKeep === undefined
      ? cur.segmentKeep
      : (Number.isFinite(Number(patch.segmentKeep)) ? Math.max(1, Math.trunc(Number(patch.segmentKeep))) : undefined),
    segmentScoreMin: patch.segmentScoreMin === undefined
      ? cur.segmentScoreMin
      : (Number(patch.segmentScoreMin) > 0 ? Math.min(1, Number(patch.segmentScoreMin)) : undefined),
    memoMax: patch.memoMax === undefined
      ? cur.memoMax
      : (Number(patch.memoMax) > 0 ? Number(patch.memoMax) : undefined),
  };
}

/** 写某会话的设置（dock 面板调用；只对有值的字段覆盖） */
export function setContextless(sessionKey: string, patch: Partial<ContextlessSetting>): ContextlessSetting {
  ensurePath();
  load();
  const owner = keyOwner.get(sessionKey) || storePath;
  refreshFromDisk(owner);                        // 写前以磁盘为准，别拿过期缓存 merge
  const next = mergeSetting(table.get(sessionKey) ?? { ...DEFAULT_SETTING }, patch);
  table.set(sessionKey, next);
  // ★ 2026-12-05（反重力复审 P1）：与 setContextlessIn 对齐。
  //   原来这里写的是 `keyOwner.set(key, storePath)` —— 如果 refreshFromDisk 刚因为
  //   "外部把这个 key 删了"而清掉归属，就会退化成 storePath，而那个根**没被刷新过**
  //   ⇒ 把过期缓存写进别人的文件。已有归属优先，没有再退本次绑定的根。
  const target = keyOwner.get(sessionKey) || owner;
  if (!keyOwner.has(sessionKey)) keyOwner.set(sessionKey, target);
  persist([target]);
  return next;
}

/**
 * 在**指定实例的数据根**上写一个会话设置（2026-12-05 · CodeRabbit Major）。
 *
 * 为什么必须有它：`initContextlessStore` 改的是**模块级** `storePath`，而设置面板的
 * GET / POST 是并发的 ——
 *   · 请求 A：`load(nsA)` 把 storePath 绑到 A 根 → 让出事件循环（await import / await body）
 *   · 请求 B：`load(nsB)` 把 storePath 绑到 B 根
 *   · 请求 A：`setContextless()` 里新 key 的归属取 `storePath` ⇒ **A 的会话写进了 B 的文件**
 * 删除同理（`clearContextless` 动的是共享 table + 当时绑定的 `storePath`）。
 *
 * 所以写入路径不能靠"当前绑定的 storePath"，必须由调用方把本次请求的根传进来。
 * 读路径（`listContextless` / `getContextless`）不受影响：它读的是合并后的表。
 */
export function setContextlessIn(dataRoot: string, sessionKey: string, patch: Partial<ContextlessSetting>): ContextlessSetting {
  ensurePath();
  load();                                        // 先把已知根都读进来，免得 persist 时把别的根的条目抹掉
  const file = contextlessFileOf(dataRoot);
  adoptRoot(file);                               // 本请求的根可能是第一次见
  // ★ 2026-12-05（CodeRabbit Major · 已有归属优先）：这个 key 若**原本就住在另一个已知文件里**，
  //   那是"读盘读出来的事实"；而本次请求的根是从 patch 推出来的（`cwd` / `dataRoot` 可能
  //   滞后于面板已保存的值）。无条件 `keyOwner.set(key, file)` 会有两个后果：
  //     ① 设置被搬到旧根，插件按新根读 ⇒ 重启后"这条会话的设置丢了"；
  //     ② 旧文件没被写、新文件多一条 ⇒ 两份不一致。
  //   所以：只在**没有归属**时才钉根；已有归属一律以它为准。
  const owner = keyOwner.get(sessionKey) || file;
  refreshFromDisk(owner);                        // ★ 写前以磁盘为准（别拿过期缓存 merge）
  const next = mergeSetting(table.get(sessionKey) ?? { ...DEFAULT_SETTING }, patch);
  table.set(sessionKey, next);
  const target = keyOwner.get(sessionKey) || owner;
  if (!keyOwner.has(sessionKey)) keyOwner.set(sessionKey, target);
  persist([target]);
  return next;
}

/** 全表（给 dock 面板列出来） */
export function listContextless(): Record<string, ContextlessSetting> {
  load();
  const out: Record<string, ContextlessSetting> = {};
  for (const [k, v] of table) out[k] = v;
  return out;
}

/** 删某会话的设置（用该 key 的归属文件；未知道归属时按当前绑定的根） */
export function clearContextless(sessionKey: string): boolean {
  load();
  const owner = keyOwner.get(sessionKey) || storePath;
  refreshFromDisk(owner);                        // 删除同样以磁盘为准（否则可能"删了个影子"）
  const ok = table.delete(sessionKey);
  // ★ 2026-12-05：归属也要一起清。留着的话同一个 key 再次写入时带着旧文件路径，
  //   persist() 会照着残影把条目写进错误的文件。
  keyOwner.delete(sessionKey);
  if (ok) persist([owner]);
  return ok;
}

/**
 * 在**指定实例的数据根**上删一个会话设置（2026-12-05 · CodeRabbit Major + Minor）。
 *
 * 删除同样是「写」：并发下不带根就会动到别的实例的表。落盘交给 persist() ——
 * 它会为被删空的根补写 `{}`（否则下一次 init 又把已删条目读回来，见 persist 注释）。
 */
export function clearContextlessIn(dataRoot: string, sessionKey: string): boolean {
  load();
  const file = contextlessFileOf(dataRoot);
  adoptRoot(file);
  const owner = keyOwner.get(sessionKey) || file;
  refreshFromDisk(owner);                        // 删除同样以磁盘为准
  const ok = table.delete(sessionKey);
  keyOwner.delete(sessionKey);
  // 只重写"这条记录真正被删掉的那个文件"，别的根一个字都不碰
  if (ok) persist([owner]);
  return ok;
}

/** 会话是否处于"无上下文模式"（全局开 **或** 该会话单独开） */
export function isContextlessActive(sessionKey: string, globalEnabled?: boolean): boolean {
  if (globalEnabled === true) return true;
  return getContextless(sessionKey).enabled;
}

/**
 * 该会话是否用「智能判断」子模式（2026-10-01 主人设计）。
 *
 * ⚠️ **与 window 互斥**：返回 true 时，`contextlessWindowOf` 的条数**不生效** ——
 *   由 AI 每轮自己判断话题，自主调用 context_compact / context_drop。
 *   会话级优先；没设过时用全局默认（config.contextlessSmart）。
 */
/** 该会话的备忘条数上限（未设置则 undefined，由默认值兜底） */
export function contextlessMemoMaxOf(sessionKey: string): number | undefined {
  try {
    const v = getContextless(sessionKey).memoMax;
    return Number(v) > 0 ? Number(v) : undefined;
  } catch {
    return undefined;
  }
}

export function contextlessSmartOf(sessionKey: string, globalDefault?: boolean): boolean {
  try {
    ensurePath();
    load();
    const rec = table.get(sessionKey);
    if (rec && rec.smart !== undefined) return rec.smart === true;
    // ⚠️ 2026-12-05 主人纠正：**这里不能因为 segment 就返回 false**。
    //   「智能判断」与「分段压缩」做的是两件不同的事（前者决定历史怎么筛，后者只压
    //   「上回合结束 → 本回合开始」那一段），面板文案写的就是"下面两项可以同时开"。
    //   PR #123 曾经加了 `if (rec.segment === true) return false` 做"互斥"，
    //   那会把「两个都开」的会话静默变成只开分段 —— 是回归，不是修复。
    return globalDefault === true;
  } catch {
    return globalDefault === true;
  }
}

/** 该会话应携带的「@ 之前」群消息条数（会话级优先，其次全局默认 5） */
export function contextlessWindowOf(sessionKey: string, fallback = 5): number {
  const s = getContextless(sessionKey);
  if (s.enabled) return s.window;
  return Math.max(0, Math.trunc(fallback) || 0);
}

/**
 * 该会话是否开启**分段压缩**（2026-11-06）。
 *
 * ⚠️ 2026-12-05 主人纠正：它与「智能判断」**可以同时开**（做的是不同的事）——
 *   分段压缩不改变"每轮带多少条历史"，只把「上回合结束 → 本回合开始」这段里的旧消息
 *   压成一行占位，更早的（缓存前缀）一个字都不动。
 *   所以这里**不再**用 `if (s.smart === true) return false` 做互斥（PR #123 引入的回归）。
 */
export function contextlessSegmentOf(sessionKey: string): boolean {
  try {
    return getContextless(sessionKey).segment === true;
  } catch {
    return false;
  }
}

/** 分段压缩保留的条数（默认 3） */
export function contextlessSegmentKeepOf(sessionKey: string, fallback = 3): number {
  try {
    const v = getContextless(sessionKey).segmentKeep;
    return Number(v) > 0 ? Math.max(1, Math.trunc(Number(v))) : Math.max(1, Math.trunc(fallback) || 3);
  } catch {
    return Math.max(1, Math.trunc(fallback) || 3);
  }
}

/**
 * 分段压缩的**价值分保命门槛**（2026-11-06 主人定）：0/未设 = 关闭。
 * 分数 ≥ 门槛的消息即使排在"最近 N 条"之外也保留。
 */
export function contextlessSegmentScoreMinOf(sessionKey: string): number | undefined {
  try {
    const v = getContextless(sessionKey).segmentScoreMin;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(1, n) : undefined;
  } catch {
    return undefined;
  }
}
