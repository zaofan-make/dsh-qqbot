/**
 * PrefsStore — per-peer 模型偏好持久化
 *
 * 隔离文件 I/O 操作，便于单元测试时 mock。
 * 存储路径：~/.dsh-qqbot/model-prefs.json
 *
 * 2026-10-31 同步上游 e49dadf（tencent-connect/dsh-qqbot）：**并发安全**。
 *   这个文件是**多写者共享**的（同进程多实例、跨进程多 profile 同时跑），旧逻辑每次
 *   「读自己的内存 → 全量覆盖写盘」⇒ 谁最后写谁赢，别人的 `sessionIds` 映射直接被抹掉
 *   （表现：重启后会话绑定丢了 / QQ 里"上下文没了"）。
 *   现在三件事：
 *     · **原子写**：同目录临时文件 + rename；tmp 名带 pid+随机，多进程各自的临时文件互不覆盖
 *     · **写前合并**：重读磁盘，保留其他写者的条目，内存覆盖同 key
 *     · **删除墓碑**：本进程显式删掉的 key，合并不把它复活
 *
 * 2026-09-06 移植上游 tencent-connect/dsh-qqbot PR #41:
 *   - 写入改原子(先写 .tmp 再 renameSync 覆盖, 同卷 rename 由 OS 保证原子,
 *     避免写盘瞬间被 kill 留下半截 JSON);
 *   - load 解析失败不再静默吞掉: 损坏文件改名 .corrupt-<ts> 保留取证, 空偏好继续。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, copyFileSync, unlinkSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import type { ModelRoute } from './types.js';
import { deriveSessionIdFromKey } from '../shared/utils.js';

/**
 * 从 `qqbot:<appId>:<scope>:<peerId>` 里取出 appId（取不到返回空串）。
 *
 * 用途：**同一个 sid 可能对应多个 key** —— 换过 appId 之后，`getSessionId()` 的认领迁移会
 * 为新的 appId 写一条 key，而旧的故意保留不删。要按 appId 判断哪条属于当前实例。
 *
 * ⚠️ 别拿它当唯一归属判据：**同号多开**（同一 bot 凭据复制出两个 profile、共享 dataRoot）时
 * appId 是一样的，那种情况只能靠 dataRoot 隔离。
 */
function appIdOfSessionKey(key: string): string {
  const s = String(key ?? '');
  const mQq = /^qqbot:([^:]*):(?:group|c2c):/.exec(s);
  if (mQq) return String(mQq[1] ?? '');
  const mIm = /^im:[^:]+:([^:]*):(?:group|c2c):/.exec(s);
  return mIm ? String(mIm[1] ?? '') : '';
}

/** 日志回调（可选） */
type DebugFn = (msg: string) => void;

/** 会话创建时的配置指纹(2026-09-08, 响应上游 issue #43: cwd/preset 改了要能换新会话) */
export interface SessionCfgFingerprint {
  cwd?: string;
  preset?: string;
}

/** 隔离偏好文件结构 */
interface PrefsFile {
  overrides: Record<string, ModelRoute>;
  /** sessionKey → 最新 sessionId（fork 后更新，用于重启后恢复到 fork 后的会话） */
  sessionIds: Record<string, string>;
  /** sessionKey → 该会话创建时的 cwd/preset 指纹(判断配置变更, 变了就不 resume 旧会话) */
  sessionCfg?: Record<string, SessionCfgFingerprint>;
  /** sessionKey → 该会话的 preset 覆盖(/new <preset> 指定, 重启后按此恢复) */
  sessionPresets?: Record<string, string>;
  /** sessionKey → 预约给「下次新建会话」的待生效 preset（锁定态 /preset 写入，resume 旧会话绝不读取） */
  pendingPresets?: Record<string, string>;
}

export class PrefsStore {
  /** per-peer 模型偏好（内存态） */
  private overrides = new Map<string, ModelRoute>();
  /** per-peer 最新 sessionId（fork 后更新，内存态） */
  private sessionIds = new Map<string, string>();
  /** per-peer 会话配置指纹（内存态） */
  private sessionCfg = new Map<string, SessionCfgFingerprint>();
  /** per-peer 会话 preset 覆盖（内存态, /new <preset> 用） */
  private sessionPresets = new Map<string, string>();
  /** per-peer 待生效 preset（内存态, /preset 在锁定会话或无活跃会话时预约，仅下次新建会话消费） */
  private pendingPresets = new Map<string, string>();
  /** 隔离偏好文件路径 */
  private readonly prefsPath: string;
  private readonly debugLog?: DebugFn;
  /** 可见告警回调（读写失败升级为 warn —— 映射丢失在旧版是"静默"的，完全无从排查） */
  private readonly onError?: DebugFn;
  /**
   * 本进程**删除过**的 key（四张表各一套）：key → **被删那一刻的值的指纹**。
   *
   * 写前合并磁盘时用它压住"删除被并发写复活"。⚠️ 必须带指纹，不能用裸 `Set`：
   * 淘汰（超 300 项）之后**别的写者可能又写了一条同 key 的新值** —— 拿裸 key 压，
   * 会把那条新值一起吞掉（会话映射消失、重启后恢复不了）。
   * 现在的规则：**只有磁盘值仍等于本进程删掉的那一份**才抑制；被别人改过 ⇒ 那是新意图，保留。
   */
  private readonly deleted = {
    overrides: new Map<string, string>(),
    sessionIds: new Map<string, string>(),
    sessionCfg: new Map<string, string>(),
    sessionPresets: new Map<string, string>(),
    pendingPresets: new Map<string, string>(),
  };
  /**
   * 本进程**显式写过**的 override key（issue #120）。
   *
   * 用途只有一个：写前合并时决定「内存条目缺 `effort`」该当成什么。
   *   · **写过**（在集合里）⇒ 内存就是用户意图，缺 `effort` 表示"不要档位"，
   *     写盘时必须**不要**从磁盘把它补回来（否则用户显式清空会被旧值复活）；
   *   · **没写过**（只来自 `load()` / 磁盘）⇒ 内存可能只是"老读缺字段"，
   *     允许从磁盘同 key 补回 `effort`（跨进程写到一半、手工改文件等）。
   */
  private readonly writtenOverrides = new Set<string>();
  /** 本进程显式写过的 pendingPresets key（防止多实例共享文件时，另一实例的旧加载快照复活已被本实例消费/清除的预约） */
  private readonly writtenPendingPresets = new Set<string>();
  /** 损坏文件只备份一次（避免每次写入都产出新备份） */
  private corruptedBackedUp = false;
  /** 存在尚未成功落盘的内存改动（写盘失败后为 true，仅在 renameSync 成功后清零） */
  private dirty = false;
  /** 最近一次 load()/write() 观测到的共享文件 stat 指纹（防止其他写者改盘后本实例误短路） */
  private lastDiskSig = '';

  private diskSig(): string {
    try {
      const st = statSync(this.prefsPath);
      return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;
    } catch {
      return '';
    }
  }

  private isDiskUnchanged(): boolean {
    if (this.dirty || !this.lastDiskSig) return false;
    return this.diskSig() === this.lastDiskSig;
  }

  /**
   * @param debugLog 调试日志回调
   * @param baseDir  存放目录。**强烈建议传 `{dataRoot}/.qqbot`** ——
   *   2026-09-24 修复：此前硬编码 `homedir()/.dsh-qqbot`，导致用户把 dataRoot 指到 D 盘后，
   *   这个偏好文件仍孤零零留在 C 盘用户目录（其他数据都在 dataRoot，就它漏了）。
   *   不传时回落到 `$DSH_HOME/.dsh-qqbot`（再退 `~/.dsh-qqbot`），保持向后兼容。
   */
  constructor(debugLog?: DebugFn, baseDir?: string, onError?: DebugFn) {
    const root = (baseDir && baseDir.trim())
      || resolve(process.env.DSH_HOME?.trim() || homedir(), '.dsh-qqbot');
    this.prefsPath = resolve(root, 'model-prefs.json');
    this.debugLog = debugLog;
    this.onError = onError;
    this.migrateLegacy();
    this.load();
  }

  /** 把老位置(`~/.dsh-qqbot/model-prefs.json`)的偏好**搬到新位置**（新位置没有时才搬，搬完保留原文件改名 .migrated） */
  private migrateLegacy(): void {
    try {
      const legacy = resolve(homedir(), '.dsh-qqbot', 'model-prefs.json');
      if (legacy === this.prefsPath) return;              // 目标就是老位置 → 不用搬
      if (!existsSync(legacy) || existsSync(this.prefsPath)) return;
      mkdirSync(dirname(this.prefsPath), { recursive: true });
      copyFileSync(legacy, this.prefsPath);
      try { renameSync(legacy, legacy + '.migrated'); } catch { /* 改不了名也无妨，反正已经复制 */ }
      this.debugLog?.(`prefs 已从旧位置迁移: ${legacy} → ${this.prefsPath}`);
    } catch (err) {
      this.debugLog?.(`prefs 迁移失败(不影响运行): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 每个 Map 的条目上限 —— 只增不减会让文件无限膨胀（2026-09-24 主人反馈"越写越长"）。 */
  private static readonly MAX_ENTRIES = 300;

  /**
   * 值指纹（墓碑比对用）：**稳定序列化**，对象按 key 排序，标量带类型前缀
   * （避免 `"1"` 和 `1` 撞车、避免字段顺序不同导致同一个值指纹不同）。
   *
   * ⚠️ **值为 `undefined` 的属性必须省略**（CodeRabbit 2026-12-03）：
   *   `load()` 会补出 `{cwd:'/x', preset:undefined}`，而磁盘上那条只有 `{cwd:'/x'}`。
   *   指纹若把 `preset=null` 也序列化进去，墓碑（内存值）永远对不上磁盘值 ⇒
   *   删除会被误判成"别人重建"，清除结果不落盘。按 JSON 的规则省略 undefined 就同形了。
   */
  private static fpOf(value: unknown): string {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'string') return `s:${value}`;
    if (typeof value !== 'object') return `p:${String(value)}`;
    const o = value as Record<string, unknown>;
    return `o:${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${k}=${PrefsStore.fpOf(o[k])}`)
      .join('\u0001')}`;
  }

  /**
   * `overrides` 条目的指纹：`effort` 先按 `load()` 的规则规范化（**trim，空 ⇒ 无档位**），
   * 再走通用指纹（CodeRabbit 2026-12-03）。
   *
   * 否则磁盘上的 `effort:"   "` 与内存（`load()` 已去掉）指纹不同 ⇒ `clearOverride`
   * 的墓碑对不上，条目会在重启后复活。
   */
  private static fpOfRoute(route: ModelRoute | undefined | null): string {
    if (!route || typeof route !== 'object') return 'null';
    const effort = typeof route.effort === 'string' ? route.effort.trim() : '';
    return PrefsStore.fpOf({
      provider: String(route.provider ?? ''),
      model: String(route.model ?? ''),
      ...(effort ? { effort } : {}),
    });
  }

  /**
   * 清理**孤儿 override**（2026-09-24 主人反馈"还是越写越多"）。
   *
   * override 的 key 是 `sessionKey@sessionId`，而每次新建会话（/new、cwd/preset 变更、
   * 重启后未 resume）都会产生**新 sessionId** → 新 key；`sessionIds` 只记该 key 的最新会话，
   * 于是旧 sessionId 的 override 永远没人删，一个群能攒出十几条。
   *
   * 判定：key 里的 sessionId ≠ `sessionIds` 记录的最新值 → 该 override 已失效（不可能再被读到）→ 删。
   * 老式 peer 级 key（不含 `@sessionId`）保持不动，避免误删兼容路径。
   */
  private pruneOrphanOverrides(): void {
    let removed = 0;
    const removedKeys: string[] = [];
    for (const key of [...this.overrides.keys()]) {
      const at = key.lastIndexOf('@');
      if (at < 0) continue;
      const sessionKey = key.slice(0, at);
      const sid = key.slice(at + 1);
      const latest = this.sessionIds.get(sessionKey);
      if (latest && latest !== sid) {
        const removedRoute = this.overrides.get(key);
        this.overrides.delete(key);
        // ⚠️ **必须立墓碑**（2026-12-03 实测发现）：`write()` 前的 `mergeDisk()` 会把
        //    「磁盘上有、内存里没有」的条目当成"别的写者写的"整条补回来 —— 只从内存删、
        //    不立墓碑 ⇒ 这条刚被 prune 掉的 override **立刻被磁盘复活**（写盘等于没删）。
        //    实测：issue #120 期间写的单测一开始就是这么红的（孤儿清理自 2026-10-31 引入
        //    写前合并以来一直失效，文件只增不减）。
        //    ⚠️ 墓碑带**被删值的指纹**：别的写者之后往同一个 key 写了新值，那是新意图，
        //    不能被这条墓碑连坐删掉（CodeRabbit 2026-12-03 · Major）。
        this.deleted.overrides.set(key, PrefsStore.fpOfRoute(removedRoute));
        this.writtenOverrides.delete(key);
        removed += 1;
        removedKeys.push(key);
      }
    }
    // 可观测：这条删除是**刻意**的（旧会话的偏好不再可达），但用户会看到"设置没了" ——
    // 留一行便于排查，别让人以为是写盘失败。
    if (removed > 0) {
      this.debugLog?.(`prefs 清理孤儿 override ${removed} 条（sessionId 已被新会话替换）: ${removedKeys.slice(0, 5).join(', ')}${removed > 5 ? ' …' : ''}`);
    }
  }

  /** 超出上限时按插入顺序淘汰最旧（Map 保序；用过的键重新 set 会排到末尾，近似 LRU） */
  private prune(): void {
    this.pruneOrphanOverrides();
    // ⚠️ 淘汰同样要立墓碑：否则 mergeDisk 会把刚淘汰的条目从磁盘补回来 ⇒
    //    MAX_ENTRIES 形同虚设、文件继续膨胀（与孤儿清理同一个坑，2026-12-03 实测）。
    //    ⚠️ 墓碑记**被淘汰值的指纹**：别的写者随后往同一 key 写了新值时要保留，
    //    不能因为"这个 key 被淘汰过"就把人家的新映射一起吞掉（CodeRabbit 2026-12-03 · Major）。
    const evict = <T>(m: Map<string, T>, tomb: Map<string, string>, fp: (v: T | undefined) => string): void => {
      while (m.size > PrefsStore.MAX_ENTRIES) {
        const oldest = m.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        const val = m.get(oldest);
        m.delete(oldest);
        tomb.set(oldest, fp(val));
        if (m === this.overrides) this.writtenOverrides.delete(oldest);
        if (m === this.pendingPresets) this.writtenPendingPresets.delete(oldest);
      }
    };
    evict(this.overrides, this.deleted.overrides, (v) => PrefsStore.fpOfRoute(v));
    evict(this.sessionIds, this.deleted.sessionIds, (v) => PrefsStore.fpOf(v));
    evict(this.sessionCfg, this.deleted.sessionCfg, (v) => PrefsStore.fpOf(v));
    evict(this.sessionPresets, this.deleted.sessionPresets, (v) => PrefsStore.fpOf(v));
    evict(this.pendingPresets, this.deleted.pendingPresets, (v) => PrefsStore.fpOf(v));
  }

  // ── Override 操作 ──

  getOverride(sessionKey: string): ModelRoute | undefined {
    return this.overrides.get(sessionKey);
  }

  setOverride(sessionKey: string, route: ModelRoute): void {
    this.overrides.set(sessionKey, route);
    this.deleted.overrides.delete(sessionKey);
    this.writtenOverrides.add(sessionKey);
    this.write();
  }

  clearOverride(sessionKey: string): boolean {
    const old = this.overrides.get(sessionKey);
    const deleted = this.overrides.delete(sessionKey);
    this.writtenOverrides.delete(sessionKey);
    if (deleted) {
      this.deleted.overrides.set(sessionKey, PrefsStore.fpOfRoute(old));
      this.write();
    }
    return deleted;
  }

  hasOverride(sessionKey: string): boolean {
    return this.overrides.has(sessionKey);
  }

  // ── SessionId 操作 ──

  /**
   * 取 sessionKey 对应的 sessionId（**带历史兼容**，2026-11-06）。
   *
   * ## 为什么要兼容
   *
   * sessionKey 形如 `qqbot:<appId>:<scope>:<peerId>`，appId 是隔离维度（一个群多机器人靠它区分）。
   * 但**appId 可能被改过**（换号/迁移）：历史 sessionIds 里的 key 仍是旧 appId 前缀，
   * 而新生成的 sessionKey 用新 appId ⇒ 精确匹配查不到 ⇒ 老会话彻底失联：
   *   · `findBySessionId` 命中不了 → web 回合里所有通道工具报「通道未就绪」
   *   · 会话被当成新会话重建 → 历史上下文接不上
   *
   * ## 做法（对齐维护手册 §16「同一个概念只能有一个真源」+ 第 66 行「不许顺手归一化」）
   *
   * 1. **精确匹配优先** —— 绝大多数情况走这条，零副作用；
   * 2. 不中时按 `(scope, peerId)` **兼容匹配**（忽略 appId 前缀），取**最后一个**（最新写入的）；
   * 3. 命中后**认领迁移**：把该映射写成当前 sessionKey 的形式（旧 key 先留着，不删）。
   *
   * ⚠️ 兼容匹配只在本 store 自己的数据根内做 —— 每个实例一个 prefs 文件，
   *    所以「一个群多机器人」天然隔离，绝不会把 A 机器人的会话认成 B 的。
   * ⚠️ 不做批量改写：只迁移**真正被读到**的那一条（手册：改形式 = 改语义，不能静默批量刷）。
   */
  /**
   * **反向查**：由 DSH 会话 id 找出它属于哪个 QQ peer（`qqbot:<appId>:<scope>:<peerId>`）。
   *
   * 2026-11-11（主人问「不是直接按 model-prefs.json 判断吗」）：对，这正是那份文件里
   * 的 `sessionIds` 映射（`key → sessionId`）反过来用 —— **纯内存 Map 遍历，不读盘**。
   * 用途：判断"某个 agent 到底是不是 QQ 会话"（web 里打开 QQ 会话时用得上）。
   * @returns sessionKey 或 undefined（= 不是我们管的会话）
   */
  findKeyBySessionId(sessionId: string): string | undefined {
    const want = String(sessionId ?? '').trim();
    if (!want) return undefined;
    try {
      for (const [key, sid] of this.sessionIds) if (sid === want) return key;
    } catch { /* ignore */ }
    return undefined;
  }

  /**
   * **反查（含派生兜底）**：由 DSH 会话 id 找出它属于哪个 QQ peer。
   *
   * ⚠️ **返回值仍可能不匹配 `preferredAppId`**：没有匹配项时会**回落到第一个候选**，
   *   命不命中都返回一个 key。所以**调用方必须自己按 appId 校验**（不能 `if (const sk = ...)` 就当它是本实例的）
   *   —— `SessionManager.sessionKeyOfSession()` 就是干这道校验的。想让语义更"零思考"，
   *   可以改成"传了 appId 且无匹配 → undefined"，行为等价（上层本来也会拒）。
   *
   * 为什么需要它：`sessionIds` 只记「显式指定过」的会话（fork / forceNew / create 失败轮换
   * 才写），**普通建档路径不写** —— 那种会话的 id 是 `deriveSessionIdFromKey(key)` 算出来的。
   * 只查 `sessionIds` 就会漏掉它们，症状是「重启后在 web 里打开这个 QQ 会话，认不出它是
   * QQ 会话」⇒ 群守则等 QQ 专属提示全丢。
   *
   * 补的这一路走 `sessionCfg`：它的写入点**全在** QQ 的 `getOrCreate` 路径上
   * （`session-manager.ts` 里 6 处 `setSessionCfg`），纯 web 会话根本不经过
   * ⇒ 拿它当「这是 QQ 会话」的证据，比扫会话历史干净（历史里的块会被压缩影子掉）。
   *
   * 实测（2026-11-28）：本机 8 个 QQ 会话 = 6 条 `sessionIds` 映射 + 2 条派生，两路合计 8/8 全覆盖。
   *
   * ⚠️ `preferredAppId`（2026-11-28 · 复审 R5，**别删**）：同一个 sid 在文件里**可能挂着多个 key** ——
   * `getSessionId()` 的「认领迁移」在换号后会为**新 appId** 写一条，而**旧 key 故意保留不删**。
   * 只取"第一个命中"就永远拿到旧 appId 那条 ⇒ 调用方按 appId 校验时**永久**判空
   * （换过号的用户再也认不出自己的 QQ 会话）。所以这里收齐**所有候选**，
   * 优先返回 appId 匹配的那条；没有匹配的才回落到第一个（由调用方决定拒不拒）。
   */
  findKeyBySessionIdOrDerived(sessionId: string, preferredAppId?: string): string | undefined {
    const want = String(sessionId ?? '').trim();
    if (!want) return undefined;
    const candidates: string[] = [];
    try {
      // ① 显式映射（fork / 轮换过）—— 排在前面，更权威
      for (const [key, sid] of this.sessionIds) if (sid === want) candidates.push(key);
      // ② 普通建档：拿 sessionCfg 的 key 反算派生 id
      for (const key of this.sessionCfg.keys()) {
        if (deriveSessionIdFromKey(key) === want && !candidates.includes(key)) candidates.push(key);
      }
    } catch { return undefined; }
    if (candidates.length === 0) return undefined;
    const appId = String(preferredAppId ?? '').trim();
    if (!appId) return candidates[0];
    const preferred = candidates.find((k) => appIdOfSessionKey(k) === appId);
    return preferred ?? candidates[0];
  }

  getSessionId(sessionKey: string): string | undefined {
    const exact = this.sessionIds.get(sessionKey);
    if (exact) return exact;
    // ── 兼容匹配：qqbot:<任意 appId>:<scope>:<peerId> ──
    const m = /^qqbot:[^:]*:(group|c2c):(.+)$/.exec(sessionKey);
    if (!m) return undefined;
    const tail = `:${m[1]}:${m[2]}`;
    let hitKey: string | undefined;
    let hitVal: string | undefined;
    for (const [k, v] of this.sessionIds) {
      // 只看同样以 "qqbot:" 开头、且 scope:peerId 完全一致的 key
      if (!k.startsWith('qqbot:') || !k.endsWith(tail)) continue;
      // 前缀必须是 "qqbot:<appId>" 形式（避免误匹配更长的尾部）
      const middle = k.slice('qqbot:'.length, k.length - tail.length);
      if (!middle || middle.includes(':')) continue;
      hitKey = k; hitVal = v;   // 取最后一个（Map 迭代顺序 = 写入顺序）
    }
    if (!hitKey || !hitVal) return undefined;
    // ── 认领迁移：写成当前 key 的形式（旧 key 保留，便于回滚/排查） ──
    try {
      this.sessionIds.set(sessionKey, hitVal);
      this.deleted.sessionIds.delete(sessionKey);
      this.write();
    } catch { /* 迁移失败不影响本次返回 */ }
    return hitVal;
  }

  setSessionId(sessionKey: string, sessionId: string): void {
    if (this.isDiskUnchanged() && this.sessionIds.get(sessionKey) === sessionId && !this.deleted.sessionIds.has(sessionKey)) return;
    this.sessionIds.set(sessionKey, sessionId);
    this.deleted.sessionIds.delete(sessionKey);
    this.write();
  }

  clearSessionId(sessionKey: string): boolean {
    const old = this.sessionIds.get(sessionKey);
    const deleted = this.sessionIds.delete(sessionKey);
    if (deleted) {
      this.deleted.sessionIds.set(sessionKey, PrefsStore.fpOf(old));
      this.write();
    }
    return deleted;
  }

  // ── 会话配置指纹操作 ──

  getSessionCfg(sessionKey: string): SessionCfgFingerprint | undefined {
    return this.sessionCfg.get(sessionKey);
  }

  setSessionCfg(sessionKey: string, cfg: SessionCfgFingerprint): void {
    const cur = this.sessionCfg.get(sessionKey);
    if (
      this.isDiskUnchanged()
      && cur
      && cur.cwd === cfg.cwd
      && cur.preset === cfg.preset
      && !this.deleted.sessionCfg.has(sessionKey)
    ) return;
    this.sessionCfg.set(sessionKey, cfg);
    this.deleted.sessionCfg.delete(sessionKey);
    this.write();
  }

  /** 清 sessionId 时连带清指纹(重置会话 = 抛弃旧配置记录) */
  clearSessionCfg(sessionKey: string): boolean {
    const old = this.sessionCfg.get(sessionKey);
    const deleted = this.sessionCfg.delete(sessionKey);
    if (deleted) {
      this.deleted.sessionCfg.set(sessionKey, PrefsStore.fpOf(old));
      this.write();
    }
    return deleted;
  }

  // ── 会话 preset 覆盖操作(/new <preset> 2026-09-08) ──

  getSessionPreset(sessionKey: string): string | undefined {
    return this.sessionPresets.get(sessionKey);
  }

  setSessionPreset(sessionKey: string, preset: string): boolean {
    if (this.isDiskUnchanged() && this.sessionPresets.get(sessionKey) === preset && !this.deleted.sessionPresets.has(sessionKey)) return true;
    this.sessionPresets.set(sessionKey, preset);
    this.deleted.sessionPresets.delete(sessionKey);
    return this.write();
  }

  clearSessionPreset(sessionKey: string): boolean {
    const old = this.sessionPresets.get(sessionKey);
    const deleted = this.sessionPresets.delete(sessionKey);
    if (deleted) {
      this.deleted.sessionPresets.set(sessionKey, PrefsStore.fpOf(old));
      this.write();
    }
    return deleted;
  }

  // ── 下次新会话待生效 preset（/preset 记录式，与当前会话运行 preset 严格分离） ──

  getPendingPreset(sessionKey: string): string | undefined {
    return this.pendingPresets.get(sessionKey);
  }

  setPendingPreset(sessionKey: string, preset: string): boolean {
    if (
      this.isDiskUnchanged()
      && this.pendingPresets.get(sessionKey) === preset
      && !this.deleted.pendingPresets.has(sessionKey)
    ) {
      return true;
    }
    this.pendingPresets.set(sessionKey, preset);
    this.writtenPendingPresets.add(sessionKey);
    this.deleted.pendingPresets.delete(sessionKey);
    return this.write();
  }

  clearPendingPreset(sessionKey: string): boolean {
    const old = this.pendingPresets.get(sessionKey);
    const deleted = this.pendingPresets.delete(sessionKey);
    this.writtenPendingPresets.delete(sessionKey);
    if (deleted) {
      this.deleted.pendingPresets.set(sessionKey, PrefsStore.fpOf(old));
      return this.write();
    }
    // 此前清除曾写盘失败（仍有未落盘墓碑或磁盘状态未确认）时，必须重试落盘而非直接短路返回 true
    if (this.deleted.pendingPresets.has(sessionKey) || !this.isDiskUnchanged()) {
      return this.write();
    }
    return true;
  }

  // ── 私有方法 ──

  private load(): void {
    try {
      if (!existsSync(this.prefsPath)) return;
      const content = readFileSync(this.prefsPath, 'utf8');
      const data = JSON.parse(content) as PrefsFile;
      if (data.overrides && typeof data.overrides === 'object') {
        for (const [key, route] of Object.entries(data.overrides)) {
          if (!route || typeof route !== 'object') continue;
          if (!route.provider || !route.model) continue;
          // ★★ issue #120：**必须保留 effort**。原来这里只放 provider/model ——
          //   重启后内存条目没有档位 ⇒ `getEffectiveRoute` 把这条当"缺档"，
          //   `withEffort` 按 medium→low→… 补一个（deepseek 无 medium ⇒ 落到 low）；
          //   更糟的是任意一次写盘都会用它覆盖磁盘，把文件里的 effort **永久抹掉**。
          //   ⚠️ `effortCleared` 仍然**不往内存里放**（它是运行时判断结果，落盘会让会话永久无档位）。
          const effort = typeof route.effort === 'string' && route.effort.trim() ? route.effort.trim() : undefined;
          this.overrides.set(key, {
            provider: route.provider,
            model: route.model,
            ...(effort ? { effort } : {}),
          });
        }
      }
      if (data.sessionIds && typeof data.sessionIds === 'object') {
        for (const [key, sessionId] of Object.entries(data.sessionIds)) {
          if (typeof sessionId === 'string' && sessionId) {
            this.sessionIds.set(key, sessionId);
          }
        }
      }
      if (data.sessionCfg && typeof data.sessionCfg === 'object') {
        for (const [key, cfg] of Object.entries(data.sessionCfg)) {
          if (cfg && typeof cfg === 'object') {
            this.sessionCfg.set(key, { cwd: cfg.cwd, preset: cfg.preset });
          }
        }
      }
      if (data.sessionPresets && typeof data.sessionPresets === 'object') {
        for (const [key, preset] of Object.entries(data.sessionPresets)) {
          if (typeof preset === 'string' && preset) this.sessionPresets.set(key, preset);
        }
      }
      if (data.pendingPresets && typeof data.pendingPresets === 'object') {
        for (const [key, preset] of Object.entries(data.pendingPresets)) {
          if (typeof preset === 'string' && preset) this.pendingPresets.set(key, preset);
        }
      }
      this.lastDiskSig = this.diskSig();
    } catch (err) {
      // 2026-09-06 (PR #41): 解析失败不静默 —— 损坏文件改名 .corrupt-<ts> 保留取证, 空偏好继续。
      // 旧行为只在 debug 时打一行日志然后以空偏好继续, 坏文件会被下次 write 覆盖, 无法事后排查。
      const msg = `loadPrefs failed: ${err instanceof Error ? err.message : String(err)}`;
      // 解析失败意味着 sessionKey→sessionId 映射丢失（会话连续性受影响），必须可见
      this.onError?.(msg);
      this.debugLog?.(msg);
      try {
        if (existsSync(this.prefsPath)) {
          const quarantine = `${this.prefsPath}.corrupt-${Date.now()}`;
          renameSync(this.prefsPath, quarantine);
          this.debugLog?.(`prefs 文件损坏, 已隔离到 ${quarantine} 保留取证`);
        }
      } catch (qErr) {
        this.debugLog?.(`prefs 损坏文件隔离失败: ${qErr instanceof Error ? qErr.message : String(qErr)}`);
      }
    }
  }

  /**
   * 读磁盘当前状态（用于写前合并）。
   * 不存在 → null（首次写）；**损坏** → 先备份再返回 null（直接覆盖会把仍完好的
   * 条目一起丢掉，用户表现就是"QQ 里丢上下文"且无从恢复）。
   */
  private readDiskState(): PrefsFile | null {
    try {
      if (!existsSync(this.prefsPath)) return null;
      const raw = readFileSync(this.prefsPath, 'utf8');
      const data = JSON.parse(raw) as unknown;
      if (!data || typeof data !== 'object') throw new Error('not an object');
      return data as PrefsFile;
    } catch (err) {
      // 读失败（权限/并发删除）→ 按首次写处理；解析失败 → 备份
      try {
        const raw2 = readFileSync(this.prefsPath, 'utf8');
        if (raw2.trim()) this.backupCorrupted(raw2);
      } catch { /* 读不到就不备份 */ }
      this.debugLog?.(`readDiskState 失败(按首次写处理): ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** 损坏文件只备份一次；失败不阻断写入 */
  private backupCorrupted(raw: string): void {
    if (this.corruptedBackedUp) return;
    this.corruptedBackedUp = true;
    const backupPath = `${this.prefsPath}.corrupted.${Date.now()}`;
    try {
      writeFileSync(backupPath, raw, 'utf8');
      this.onError?.(`model-prefs.json 损坏，已备份到 ${backupPath}（会话映射可能丢失，可从备份人工恢复）`);
    } catch (err) {
      this.onError?.(`model-prefs.json 损坏且备份失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * 合并内存与磁盘：**内存覆盖同 key**，磁盘独有的（别的写者写的）保留。
   *
   * 墓碑只在「磁盘值仍是本进程删掉的那一份」时才压住 —— 别的写者之后写了新值，
   * 那是新意图，必须保留（CodeRabbit 2026-12-03 · Major：拿裸 key 当墓碑会把
   * 淘汰后重建的映射一起吞掉，会话重启就恢复不了）。
   */
  private mergeDisk(disk: PrefsFile | null): PrefsFile {
    const pick = <T>(mem: Map<string, T>, diskMap: Record<string, T> | undefined, tomb: Map<string, string>): Record<string, T> => {
      const out: Record<string, T> = Object.fromEntries(mem.entries());
      if (diskMap && typeof diskMap === 'object') {
        for (const [key, value] of Object.entries(diskMap)) {
          if (key in out) continue;
          const dead = tomb.get(key);
          if (dead !== undefined) {
            if (PrefsStore.fpOf(value) === dead) continue;   // 还是删掉的那份 → 压住
            tomb.delete(key);                                // 被别人改过 → 保留新值
          }
          out[key] = value;
        }
      }
      return out;
    };
    const cfg = pick(this.sessionCfg, disk?.sessionCfg, this.deleted.sessionCfg);
    const pre = pick(this.sessionPresets, disk?.sessionPresets, this.deleted.sessionPresets);
    // pendingPresets 采用写者隔离合并：仅本实例显式写过的键覆盖磁盘；
    // 仅从 load() 读入的快照不覆盖磁盘已完成的删除，避免其他实例无关写入复活已消费预约。
    const pend: Record<string, string> = {};
    if (disk?.pendingPresets && typeof disk.pendingPresets === 'object') {
      for (const [key, value] of Object.entries(disk.pendingPresets)) {
        if (typeof value !== 'string' || !value) continue;
        if (this.writtenPendingPresets.has(key)) continue;
        const dead = this.deleted.pendingPresets.get(key);
        if (dead !== undefined) {
          if (PrefsStore.fpOf(value) === dead) continue;
          this.deleted.pendingPresets.delete(key);
        }
        pend[key] = value;
      }
    }
    for (const key of this.writtenPendingPresets) {
      const v = this.pendingPresets.get(key);
      if (typeof v === 'string' && v) pend[key] = v;
    }
    return {
      overrides: this.mergeOverrides(disk?.overrides),
      sessionIds: pick(this.sessionIds, disk?.sessionIds, this.deleted.sessionIds),
      ...(Object.keys(cfg).length > 0 ? { sessionCfg: cfg } : {}),
      ...(Object.keys(pre).length > 0 ? { sessionPresets: pre } : {}),
      ...(Object.keys(pend).length > 0 ? { pendingPresets: pend } : {}),
    };
  }

  /**
   * `overrides` 的写前合并（issue #120）。
   *
   * 和别的表不同，这里要做**字段级**合并：一条 override 是
   * `{ provider, model, effort? }`，而"内存里没有 `effort`"有两种完全不同的含义 ——
   *
   *   · 本进程**写过** ⇒ 用户/清洗明确不要档位，写盘就不能带（否则清空会被磁盘旧值复活）；
   *   · 本进程**没写过** ⇒ 内存来自 `load()`，缺字段可能只是"老读/别的写者刚补上"，
   *     这时若无条件用整条内存覆盖磁盘，**磁盘上的 `effort` 就被抹掉**（这正是本 issue 的第二半）。
   *
   * 所以：磁盘独有的 key 整条保留；同 key 时 provider/model 以内存为准，
   * 而 `effort` 只在"本进程没写过"且内存缺它时才从磁盘补回来。
   */
  private mergeOverrides(diskMap: Record<string, ModelRoute> | undefined): Record<string, ModelRoute> {
    const out: Record<string, ModelRoute> = {};
    if (diskMap && typeof diskMap === 'object') {
      for (const [key, value] of Object.entries(diskMap)) {
        if (this.overrides.has(key)) continue;
        const dead = this.deleted.overrides.get(key);
        if (dead !== undefined) {
          if (PrefsStore.fpOfRoute(value) === dead) continue;   // 仍是本进程删掉的那份
          this.deleted.overrides.delete(key);              // 别的写者重建过 → 保留
        }
        out[key] = value;
      }
    }
    for (const [key, mem] of this.overrides) {
      const dead = this.deleted.overrides.get(key);
      if (dead !== undefined) this.deleted.overrides.delete(key);   // 内存里又有了 ⇒ 墓碑作废
      const old = diskMap?.[key];
      // ⚠️ 从磁盘补 `effort` 时也要**去掉空白**（CodeRabbit 2026-12-03 · Minor）：
      //   磁盘上写着 `"   "` 时 `load()` 会按"没档位"处理，但这里的真值判断会让它
      //   下一次写盘又复活；统一 trim 后为空就当没写，同时写入规范化后的值。
      const diskEffort = old && typeof old === 'object' && typeof old.effort === 'string'
        ? old.effort.trim()
        : '';
      // 内存条目自己也规范化一次：`setOverride` 收到 `'   '` 时不该原样写进文件。
      const rawEffort = typeof mem.effort === 'string' ? mem.effort : '';
      const memEffort = rawEffort.trim();
      const base = memEffort === rawEffort ? mem : { ...mem, effort: memEffort || undefined };
      if (!this.writtenOverrides.has(key) && !base.effort && diskEffort) {
        out[key] = { ...base, effort: diskEffort };
      } else {
        out[key] = base;
      }
    }
    return out;
  }

  private write(): boolean {
    this.dirty = true;
    try {
      this.prune();   // 防无限膨胀
      mkdirSync(dirname(this.prefsPath), { recursive: true });
      // ★ 2026-10-31（同步上游 e49dadf）：写前**重读磁盘并合并** —— 这个文件是多写者共享的
      //   （同进程多实例 / 跨进程多 profile），旧逻辑拿内存全量覆盖 ⇒ 别人的映射被抹掉。
      //   ⚠️ 本次合并必须使用完整墓碑集合，不能提前裁掉刚由 prune() 产出的墓碑。
      const data = this.mergeDisk(this.readDiskState());
      // 原子写：同目录临时文件 + rename（同分区原子，崩溃不留半份文件）。
      // ⚠️ tmp 名**必须带 pid + 随机后缀**：固定名时两个进程会写同一个 tmp，
      //    A 的 rename 可能把 B 的内容落盘（上游踩过这个）。
      const tmpPath = `${this.prefsPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
        renameSync(tmpPath, this.prefsPath);
        this.dirty = false;
        this.lastDiskSig = this.diskSig();
        // 仅在合并写盘成功后回收超限墓碑，避免未落盘前误丢过滤依据
        for (const tomb of Object.values(this.deleted)) {
          while (tomb.size > 600) {
            const oldest = tomb.keys().next().value;
            if (oldest === undefined) break;
            tomb.delete(oldest);
          }
        }
        return true;
      } catch (err) {
        try { unlinkSync(tmpPath); } catch { /* 可能不存在 */ }
        throw err;
      }
    } catch (err) {
      const msg = `writePrefs failed: ${err instanceof Error ? err.message : String(err)}`;
      // 旧版只 debugLog（默认关）⇒ 写失败完全不可见。升级为可见告警。
      this.onError?.(msg);
      this.debugLog?.(msg);
      return false;
    }
  }
}
