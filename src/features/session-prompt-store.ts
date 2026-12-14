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
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

/** 单个会话的群守则配置 */
export interface SessionPromptEntry {
  /** append = 全局 + 本会话；override = 只用本会话 */
  mode: 'append' | 'override';
  /** 守则正文 */
  text: string;
  /** 是否启用（便于临时关闭而不丢内容） */
  enabled: boolean;
  /** 最后修改时间（诊断用） */
  updatedAt: number;
}

/** 文件结构 */
interface SessionPromptFile {
  version: 1;
  /** key = sessionKey（`qqbot:${appId}:${kind}:${peerId}`，见 session-manager.ts:4） */
  sessions: Record<string, SessionPromptEntry>;
}

/** 守则正文上限（防止用户粘贴整篇文档） */
export const SESSION_PROMPT_MAX_CHARS = 2000;

/** 实例标识：优先 appId，退而求其次用 settingsNs（都是实例级唯一） */
export interface InstanceId {
  appId?: string;
  ns?: string;
}

/**
 * 侧车文件路径。
 *
 * ⚠️ 路径里的 `<instance>.json` 是**实例级**的，不是会话级 ——
 *   这样两个实例共用同一个 dataRoot 时也不会互相读写。
 */
export function sessionPromptFileOf(dataRoot: string, inst: InstanceId): string {
  const id = String(inst.appId || '').trim() || String(inst.ns || '').trim() || 'default';
  // 文件安全：只保留字母数字与 -_（**不含点号** —— 否则 `../` 会留成 `..`，能穿父目录）
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_') || 'default';
  return join(dataRoot, '.qqbot', 'session-prompts', `${safe}.json`);
}

// ── 模块级缓存（按文件路径分桶，不是全局单例）──────────────────────────
//
// §26.0 铁律：模块级可变状态必须按实例分桶。
// 这里的桶键是**文件路径**——它已经含 appId/ns，等价于实例级标识。
interface Bucket {
  /** 已加载的会话表 */
  table: Map<string, SessionPromptEntry>;
  /** 上次加载时文件的 mtimeMs（0 = 文件不存在） */
  mtimeMs: number;
  /** 是否已加载过 */
  loaded: boolean;
}
const buckets = new Map<string, Bucket>();

/** 取（或建）某个文件的桶 */
function bucketOf(file: string): Bucket {
  let b = buckets.get(file);
  if (!b) {
    b = { table: new Map(), mtimeMs: 0, loaded: false };
    buckets.set(file, b);
  }
  return b;
}

/** 读文件 mtime（不存在返回 0；出错也返回 0） */
function mtimeOf(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** 校验一条 entry 的字段（防手改坏文件导致下游崩） */
function normalizeEntry(raw: unknown): SessionPromptEntry | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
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
function loadFrom(file: string): void {
  const b = bucketOf(file);
  const cur = mtimeOf(file);
  // 磁盘没动且已加载过 ⇒ 直接用缓存
  if (b.loaded && cur === b.mtimeMs) return;

  b.table.clear();
  b.mtimeMs = cur;
  b.loaded = true;
  if (cur === 0) return;   // 文件不存在

  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<SessionPromptFile>;
    if (raw?.version !== 1 || !raw.sessions || typeof raw.sessions !== 'object') return;
    for (const [key, v] of Object.entries(raw.sessions)) {
      const e = normalizeEntry(v);
      if (e) b.table.set(String(key), e);
    }
  } catch {
    /* 文件损坏 ⇒ 当空表（下次写会覆盖） */
  }
}

/**
 * 原子写：临时文件名带 pid + uuid，避免并发踩踏。
 *
 * @returns 是否真的落盘成功（调用方据此决定返回 true/false —— 别让"保存了但没落盘"
 *          被当成成功，那样用户重启后会发现设置丢了）。
 */
function persist(file: string): boolean {
  const b = bucketOf(file);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const data: SessionPromptFile = {
      version: 1,
      sessions: Object.fromEntries(b.table.entries()),
    };
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, file);   // 同目录 rename 是原子的
    b.mtimeMs = mtimeOf(file);
    return true;
  } catch {
    return false;
  }
}

// ── 对外 API ───────────────────────────────────────────────────────────

/**
 * 取某个会话的配置（不存在返回 undefined）。
 *
 * @param sessionKey 形如 `qqbot:1905515836:group:8DABA…`
 */
export function getSessionPrompt(
  dataRoot: string,
  inst: InstanceId,
  sessionKey: string,
): SessionPromptEntry | undefined {
  if (!sessionKey) return undefined;
  const file = sessionPromptFileOf(dataRoot, inst);
  loadFrom(file);
  return bucketOf(file).table.get(sessionKey);
}

/**
 * 写某个会话的配置。返回是否落盘成功。
 *
 * `entry === undefined` 等价于删除该会话（恢复「跟随全局」）。
 */
export function setSessionPrompt(
  dataRoot: string,
  inst: InstanceId,
  sessionKey: string,
  entry: SessionPromptEntry | undefined,
): boolean {
  if (!sessionKey) return false;
  const file = sessionPromptFileOf(dataRoot, inst);
  loadFrom(file);
  const b = bucketOf(file);

  if (entry === undefined) {
    if (!b.table.delete(sessionKey)) return true;   // 本来就没有
  } else {
    const text = String(entry.text ?? '').slice(0, SESSION_PROMPT_MAX_CHARS);
    b.table.set(sessionKey, {
      mode: entry.mode === 'override' ? 'override' : 'append',
      text,
      enabled: entry.enabled === true,
      updatedAt: Date.now(),
    });
  }
  return persist(file);
}

/**
 * 列出某个实例下的全部会话配置（dock 管理页 / 诊断用）。
 *
 * ⚠️ 只返回**本实例文件**里的条目 —— 不会跨 appId 读。
 */
export function listSessionPrompts(
  dataRoot: string,
  inst: InstanceId,
): Array<{ sessionKey: string; entry: SessionPromptEntry }> {
  const file = sessionPromptFileOf(dataRoot, inst);
  loadFrom(file);
  return [...bucketOf(file).table.entries()].map(([sessionKey, entry]) => ({ sessionKey, entry }));
}

/** 删除某个会话的配置（= 恢复跟随全局）。返回是否真的删掉并落盘成功。 */
export function clearSessionPrompt(dataRoot: string, inst: InstanceId, sessionKey: string): boolean {
  if (!sessionKey) return false;
  const file = sessionPromptFileOf(dataRoot, inst);
  loadFrom(file);
  const b = bucketOf(file);
  if (!b.table.delete(sessionKey)) return false;
  return persist(file);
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
export function composeRules(globalRules: string, entry?: SessionPromptEntry): string {
  const g = String(globalRules ?? '').trim();
  if (!entry || !entry.enabled) return g;
  const local = String(entry.text ?? '').trim();
  if (entry.mode === 'override') return local;   // 空串 = 彻底静音全局守则
  return [g, local].filter(Boolean).join('\n\n');
}

/** 测试用：清空所有桶（只影响本进程内存） */
export function __resetSessionPromptBucketsForTest(): void {
  buckets.clear();
}

/** 测试用：判断某个文件是否已被加载（诊断） */
export function __isLoadedForTest(dataRoot: string, inst: InstanceId): boolean {
  const b = buckets.get(sessionPromptFileOf(dataRoot, inst));
  return Boolean(b?.loaded);
}
