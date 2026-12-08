/**
 * schedule-store.ts — QQ 会话自我定时任务(一次性/每日)存储与调度
 *
 * AI(QQ 会话内)可给自己安排定时提醒/任务: 到点后把 prompt 注入原会话(followup),
 * 她会像收到新消息一样处理并回复到 QQ(带群聊上下文)。
 * 数据落盘 {dataDir}/timers.json, 重启不丢; bootstrap 启动一个 30s ticker 驱动。
 * 类型: once(一次性: seconds 相对秒 或 atTime 今天某时) / daily(每天 HH:MM)。
 *
 * ⚠️ 本地手改功能(fork 新增)。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Logger } from '../types.js';

export type TimerKind = 'once' | 'daily';

export interface TimerJob {
  id: string;
  kind: TimerKind;
  /** 目标会话(scope/peerId 与 qqbot sessionKey 对应) */
  scope: 'group' | 'c2c';
  peerId: string;
  /** 每天触发时刻 HH:MM(daily 必填; once 且用 atTime 时也填) */
  atTime?: string;
  /** 一次性: 绝对触发时间(ms); seconds 相对或 atTime 换算后写入 */
  dueAt?: number;
  /** 到点注入会话的提示内容 */
  prompt: string;
  createdAt: number;
  /** daily 上次触发日期(YYYY-MM-DD), 防同一天重复 */
  lastRunDate?: string;
  enabled: boolean;
}

export interface TimerCreateInput {
  kind?: TimerKind;
  scope: 'group' | 'c2c';
  peerId: string;
  /** 相对秒(once; 至少与 atTime 一个) */
  seconds?: number;
  /** 几点几分 HH:MM(24h; daily 必填; once 可选=今天该点, 已过则明天) */
  atTime?: string;
  prompt: string;
}

const FILE_NAME = 'timers.json';
/** 最小相对秒(与 ticker 粒度对齐) */
const MIN_SECONDS = 30;
/** 单会话(scope:peer)最多启用的任务数 */
const MAX_PER_PEER = 20;
/** 全局任务总数上限 */
const MAX_GLOBAL = 200;

/**
 * 两个 `HH:MM` 是否指同一时刻（2026-12-06 · 审计 1.5）。
 * 历史数据里可能是 `8:30`，新写入统一归一化成 `08:30`，判重时不能直接比字符串。
 */
function sameHHMM(a?: string, b?: string): boolean {
  const mins = (s?: string): number => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim());
    if (!m) return NaN;
    // ★ 2026-12-06（CodeRabbit）：**逐字段夹取，与 due() 保持同一语义**。
    //   历史数据里可能有旧版放过的 07:90 / 08:60，due() 用 Math.min 把它们解释成 07:59 / 08:59；
    //   这里若按分钟直接换算会当成 08:30 / 09:00 ⇒ 新建合法的 08:30 被误判"已存在"。
    return Math.min(23, Number(m[1])) * 60 + Math.min(59, Number(m[2]));
  };
  const x = mins(a);
  return Number.isFinite(x) && x === mins(b);
}

/** 解析 HH:MM → 当天该时刻 ms; 已过则明天 */
function dueAtFromHHMM(hhmm: string, base = Date.now()): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec((hhmm ?? '').trim());
  if (!m) return NaN;
  const h = Math.min(23, Number(m[1]));
  const min = Math.min(59, Number(m[2]));
  const d = new Date(base);
  d.setHours(h, min, 0, 0);
  if (d.getTime() <= base) d.setDate(d.getDate() + 1); // 已过 → 明天
  return d.getTime();
}

export class ScheduleStore {
  private jobs: TimerJob[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  readonly dataDir: string;
  private logger?: Logger;

  constructor(dataDir: string, logger?: Logger) {
    this.dataDir = dataDir;
    this.logger = logger;
    mkdirSync(dataDir, { recursive: true });
    this.load();
  }

  private file(): string {
    return join(this.dataDir, FILE_NAME);
  }

  private load(): void {
    try {
      const p = this.file();
      if (existsSync(p)) {
        const raw = JSON.parse(readFileSync(p, 'utf8')) as { jobs?: TimerJob[] };
        this.jobs = Array.isArray(raw.jobs) ? raw.jobs : [];
      }
    } catch { this.jobs = []; }
  }

  private save(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.dirty) return;
      this.dirty = false;
      try {
        const p = this.file();
        const tmp = `${p}.tmp`;
        writeFileSync(tmp, JSON.stringify({ version: 1, jobs: this.jobs }, null, 2), 'utf8');
        renameSync(tmp, p);
      } catch (err) {
        this.logger?.warn?.(`[schedule] save failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, 300);
  }

  flush(): void {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    if (!this.dirty) return;
    this.dirty = false;
    try { writeFileSync(this.file(), JSON.stringify({ version: 1, jobs: this.jobs }, null, 2), 'utf8'); } catch { /* ignore */ }
  }

  /** 新建任务; 返回 {ok, id?, error?}。kind 缺省: atTime 且无 seconds→daily, 否则 once */
  add(input: TimerCreateInput): { ok: boolean; id?: string; error?: string } {
    const kind = input.kind ?? (input.atTime && !input.seconds ? 'daily' : 'once');
    const now = Date.now();
    const seconds = Number(input.seconds);
    const hasSec = Number.isFinite(seconds) && seconds > 0;
    // ★ 2026-12-06（审计 1.5）：atTime 统一**归一化成 HH:MM** 再存、再比。
    //   原来直接拿 trim() 后的原文，有两个后果：
    //     ① `8:30` 与 `08:30` 被当成两条不同的 daily ⇒ 去重失效，同一时间能建两条；
    //     ② `25:99` 这种越界值会被下游 Math.min 静默夹成 23:59 —— 用户以为设的是别的点。
    const atRaw = (input.atTime ?? '').trim();
    const atM = /^(\d{1,2}):(\d{2})$/.exec(atRaw);
    const atH = atM ? Number(atM[1]) : -1;
    const atMn = atM ? Number(atM[2]) : -1;
    const atNorm = atM ? `${String(atH).padStart(2, '0')}:${atM[2]}` : '';
    const hasAt = !!atM;
    const key = `${input.scope}:${input.peerId}`;
    if (kind === 'once' && hasSec && seconds < MIN_SECONDS) return { ok: false, error: `seconds 不能小于 ${MIN_SECONDS} 秒` };
    if (!hasSec && !hasAt) return { ok: false, error: 'seconds 与 atTime 至少要给一个' };
    if (kind === 'daily' && !hasAt) return { ok: false, error: '每日任务需提供 atTime(几点几分 HH:MM)' };
    if (atRaw && !hasAt) return { ok: false, error: 'atTime 格式应为 HH:MM(如 08:30)' };
    if (hasAt && (atH > 23 || atMn > 59)) return { ok: false, error: 'atTime 超出范围(小时 0-23, 分钟 0-59)' };
    if (kind !== 'once' && kind !== 'daily') return { ok: false, error: 'kind 只能为 once 或 daily' };
    // 配额
    const perPeer = this.jobs.filter(j => `${j.scope}:${j.peerId}` === key && j.enabled).length;
    if (perPeer >= MAX_PER_PEER) return { ok: false, error: `该会话定时任务已达上限(${MAX_PER_PEER}条)` };
    if (this.jobs.filter(j => j.enabled).length >= MAX_GLOBAL) return { ok: false, error: `定时任务总数已达上限(${MAX_GLOBAL}条)` };
    // 去重: 同一会话同一条 daily(同 atTime, 归一化后)不重复建
    if (kind === 'daily') {
      const dup = this.jobs.find(j => j.kind === 'daily' && `${j.scope}:${j.peerId}` === key && sameHHMM(j.atTime, atNorm) && j.enabled);
      if (dup) return { ok: false, error: `已存在相同每日任务(每天 ${dup.atTime}), 请删除后再建` };
    }
    const job: TimerJob = {
      id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      kind,
      scope: input.scope,
      peerId: input.peerId,
      prompt: (input.prompt ?? '').slice(0, 800),
      createdAt: now,
      enabled: true,
      ...(hasAt ? { atTime: atNorm } : {}),
      ...(kind === 'once' ? { dueAt: hasSec && hasAt ? Math.min(now + seconds * 1000, dueAtFromHHMM(atNorm, now)) : hasSec ? now + seconds * 1000 : dueAtFromHHMM(atNorm, now) } : {}),
    };
    // ★ 2026-12-06（审计 1.5）：**daily 建的时候如果今天这个点已经过了，直接把 lastRunDate 记成今天**。
    //   否则 due() 会立刻满足 `curMin >= target && lastRunDate !== ymd` ⇒ 刚建完就触发一次
    //   （"我设了个每天 8 点，现在下午 2 点，它马上提醒我"）。口径与 nextFireAt() 里
    //   `d.getTime() <= now ⇒ 明天` 对齐。
    if (job.kind === 'daily' && hasAt) {
      const d0 = new Date(now);
      const curMin = d0.getHours() * 60 + d0.getMinutes();
      if (curMin >= atH * 60 + atMn) job.lastRunDate = `${d0.getFullYear()}-${d0.getMonth() + 1}-${d0.getDate()}`;
    }
    if (!job.prompt) return { ok: false, error: 'prompt 不能为空' };
    this.jobs.push(job);
    this.save();
    return { ok: true, id: job.id };
  }

  get(id: string): TimerJob | undefined {
    return this.jobs.find(j => j.id === id);
  }

  /** 下次触发时间戳(用于展示; once=dueAt, daily=今天该点(已过则明天); 禁用/null) */
  nextFireAt(job: TimerJob, now = Date.now()): number | null {
    if (!job.enabled) return null;
    if (job.kind === 'once') return job.dueAt ?? null;
    const mm = /^(\d{1,2}):(\d{2})$/.exec(job.atTime ?? '');
    if (!mm) return null;
    const d = new Date(now);
    d.setHours(Math.min(23, Number(mm[1])), Math.min(59, Number(mm[2])), 0, 0);
    const today = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    if (job.lastRunDate === today || d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }

  list(): TimerJob[] {
    return this.jobs.slice().sort((a, b) => (a.createdAt - b.createdAt));
  }

  remove(id: string): boolean {
    const i = this.jobs.findIndex(j => j.id === id);
    if (i < 0) return false;
    this.jobs.splice(i, 1);
    this.save();
    return true;
  }

  /** 当前应触发的任务(由 ticker 调用) */
  due(now = Date.now()): TimerJob[] {
    const today = new Date(now);
    const ymd = `${today.getFullYear()}-${today.getMonth() + 1}-${today.getDate()}`;
    const curMin = today.getHours() * 60 + today.getMinutes();
    return this.jobs.filter(j => {
      if (!j.enabled) return false;
      if (j.kind === 'once') return j.dueAt !== undefined && j.dueAt <= now;
      // daily: 到 HH:MM 且今天还没跑过
      const mm = /^(\d{1,2}):(\d{2})$/.exec(j.atTime ?? '');
      if (!mm) return false;
      const target = Math.min(23, Number(mm[1])) * 60 + Math.min(59, Number(mm[2]));
      return curMin >= target && j.lastRunDate !== ymd;
    });
  }

  /** 触发后记账: once 删除; daily 记今天 */
  markDone(id: string): void {
    const j = this.jobs.find(x => x.id === id);
    if (!j) return;
    if (j.kind === 'once') {
      const i = this.jobs.indexOf(j);
      if (i >= 0) this.jobs.splice(i, 1);
    } else {
      const d = new Date();
      j.lastRunDate = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    }
    this.save();
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const j = this.jobs.find(x => x.id === id);
    if (!j) return false;
    j.enabled = enabled;
    this.save();
    return true;
  }
}

// ── 多例注册表(多账号支持, 2026-09-03): 每账号实例一个 dataDir({cwd}/.qqbot) → 各自定时任务。
// ⚠️ 2026-09-11 B类修复: 单例时序坑同 sticker-store —— primary 按实例(ns)各记一份。
const _stores = new Map<string, ScheduleStore>();
const _primaryByNs = new Map<string, string>();
let _primaryDir: string | undefined;

/** 配置定时任务实例(启动早期每账号按自己 dataDir 预初始化; 同目录幂等)。ns=实例标识。 */
export function configureScheduleStore(dataDir: string, logger?: Logger, ns?: string): ScheduleStore {
  const key = resolve(dataDir);
  let s = _stores.get(key);
  if (!s) {
    s = new ScheduleStore(dataDir, logger);
    _stores.set(key, s);
  }
  if (!_primaryDir) _primaryDir = key;
  if (ns) _primaryByNs.set(ns, key);
  return s;
}

/** 仅按已注册 ns 精确查找定时器存储，不回退到全局 primary（供多实例面板路由防串号） */
export function findScheduleStoreByNs(ns: string): ScheduleStore | undefined {
  const k = String(ns || '').trim();
  if (!k) return undefined;
  const p = _primaryByNs.get(k);
  return p ? _stores.get(p) : undefined;
}

/** 获取实例。带 dataDir → 按目录取(不在则容错新建); 带 ns → 按该实例 primary; 无参 → 全局 primary。 */
export function getScheduleStore(dataDir?: string, logger?: Logger, ns?: string): ScheduleStore {
  if (dataDir) {
    const key = resolve(dataDir);
    let s = _stores.get(key);
    if (!s) {
      s = new ScheduleStore(dataDir, logger);
      _stores.set(key, s);
    }
    return s;
  }
  if (ns) {
    const p = _primaryByNs.get(ns);
    if (p) {
      const s = _stores.get(p);
      if (s) return s;
    }
  }
  // ★ Batch 2.8③ / M10②（2026-12-08）：
  //   `src/` 内调用点（channel-tools.ts、bootstrap.ts）显式传 dataDir；
  //   `settings-host.js` 的 4 条定时任务路由已补齐透传 `ns`（不再无参落进 `_primaryDir`）。
  //   `_primaryDir` 只在首次 configureScheduleStore 时赋值，仅适合单实例兜底；新增调用一律传 dataDir 或 ns。
  if (_primaryDir) {
    const s = _stores.get(_primaryDir);
    if (s) return s;
  }
  if (_stores.size === 1) return _stores.values().next().value as ScheduleStore;
  const dir = join(process.cwd(), '.qqbot');
  const s = new ScheduleStore(dir, logger);
  _stores.set(resolve(dir), s);
  if (!_primaryDir) _primaryDir = resolve(dir);
  if (ns) _primaryByNs.set(ns, resolve(dir));
  return s;
}
