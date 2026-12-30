/**
 * chat-ledger.ts — 聊天台账(M3 v4, 2026-09-03 新增; 2026-09-05 加群成员维度)
 *
 * 定时唤醒/遥控台要"选一个聊天对象"却要主人手抄 openid——体验失败(主人已吐槽)。
 * 本模块把机器人见过的每个聊天(群/私聊)自动记台账：
 *   {dataDir}/known-chats.jsonl  append-only 一行一条
 *   {ts, scope:'group'|'c2c', id, name?}
 *     - c2c: id=用户 openid, name=用户昵称(QQ 平台给的 senderName)
 *     - group: id=group_openid, name=该群最近一条发言者昵称(群无群名, 用成员名帮主人辨认)
 * 同时按群记成员(官方"成员列表"未开放时的本地兜底名单, 供群管理面板选人禁言):
 *   {dataDir}/group-members.jsonl  {ts, gid, mid, name?}  append-only
 * host 半边读此文件聚合出"最近聊过的对象"下拉, ④区点选即填 targetId; 群管理读成员聚合出可选人。
 * 中间件挂在 mentionGate 之前(未@消息也流经), 与活性计数同位置。
 *
 * ⚠️ 本地手改功能（fork 新增）：维护清单见工作区根《插件改动维护注意事项.md》。
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { appendGenOf, appendLine, closeFile, closeFileAsync, hasActiveStream } from '../shared/async-append.js';
import { writeTextAtomic } from '../shared/debounced-json.js';
import { join } from 'node:path';

// 台账自动去重(2026-09-07 主人定): append 照旧(简单并发安全), 文件每攒 COMPACT_EVERY 条自动压缩一次,
// 按对象(群/人 或 群成员)只保留最新一条 → "一个人只记一条", 文件不随发言膨胀; 读端聚合语义不变。
const COMPACT_EVERY = 200;
const NL = String.fromCharCode(10);
const appendCount = new Map<string, number>();
function ledgerKeyOf(o: { scope?: string; id?: string; gid?: string; mid?: string }): string {
  if (o.scope && o.id) return o.scope + ':' + o.id;
  if (o.gid && o.mid) return o.gid + ':' + o.mid;
  return '';
}
/** 正在压缩的文件（防重入：压缩期间又攒满 200 条不叠加第二个压缩） */
const compacting = new Set<string>();
/**
 * 纯函数：把 known-chats.jsonl 或 group-members.jsonl 的多行按对象键合并压缩为每对象一行，
 * 保留最新昵称、头像、unionGroupId 以及退群/拒收状态（不因最新一行是事件行而丢昵称，也不因压缩丢失状态）。
 */
export function compactLedgerLines(raw: string): string {
  const parsed: Array<Record<string, unknown>> = [];
  for (const l of raw.split(NL)) {
    const t = l.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t) as Record<string, unknown>;
      if (typeof o?.ts !== 'number') continue;
      parsed.push(o);
    } catch { /* 坏行跳过 */ }
  }
  if (parsed.length === 0) return '';
  // 仅在存在逆序 ts 时排序，正常 append-only 文件本身有序（O(n) 检查）
  let outOfOrder = false;
  for (let i = 1; i < parsed.length; i++) {
    if ((parsed[i]!.ts as number) < (parsed[i - 1]!.ts as number)) { outOfOrder = true; break; }
  }
  if (outOfOrder) parsed.sort((a, b) => (a.ts as number) - (b.ts as number));

  const map = new Map<string, Record<string, unknown>>();
  for (const o of parsed) {
    const key = ledgerKeyOf(o as { scope?: string; id?: string; gid?: string; mid?: string });
    if (!key) continue;
    const isChat = typeof o.scope === 'string' && typeof o.id === 'string';
    const cur = map.get(key);
    if (isChat) {
      const isLifecycleOnly = o.leftAt !== undefined || o.leftCleared === true || o.rejectAt !== undefined || o.rejectCleared === true;
      const next: Record<string, unknown> = cur
        ? { ...cur }
        : { ts: o.ts, scope: o.scope, id: o.id };
      if ((o.ts as number) >= ((next.ts as number) || 0)) next.ts = o.ts;
      if (typeof o.name === 'string' && o.name) next.name = o.name;
      if (typeof o.unionGroupId === 'string' && o.unionGroupId) next.unionGroupId = o.unionGroupId;
      if (o.isThread === true) next.isThread = true;
      if (typeof o.parentId === 'string' && o.parentId) next.parentId = o.parentId;
      if (typeof o.leftAt === 'number') {
        next.leftAt = o.leftAt;
      } else if (o.leftCleared === true || !isLifecycleOnly) {
        delete next.leftAt;
      }
      delete next.leftCleared;
      if (typeof o.rejectAt === 'number') {
        next.rejectAt = o.rejectAt;
        if (typeof o.rejectReason === 'string' && o.rejectReason) next.rejectReason = o.rejectReason;
      } else if (o.rejectCleared === true) {
        delete next.rejectAt;
        delete next.rejectReason;
      }
      delete next.rejectCleared;
      map.set(key, next);
    } else {
      const next: Record<string, unknown> = cur
        ? { ...cur }
        : { ts: o.ts, gid: o.gid, mid: o.mid };
      if ((o.ts as number) >= ((next.ts as number) || 0)) next.ts = o.ts;
      if (typeof o.name === 'string' && o.name) next.name = o.name;
      if (typeof o.avatar === 'string' && o.avatar) next.avatar = o.avatar;
      map.set(key, next);
    }
  }
  if (map.size === 0) return '';
  return [...map.values()].map((o) => JSON.stringify(o)).join(NL) + NL;
}

async function compactLedgerFile(file: string): Promise<void> {
  if (compacting.has(file)) return;
  compacting.add(file);
  try {
    appendCount.set(file, 0);
    // ★★ 评审实锤（4.5 ⑤）：**先等流真正关闭，再读盘**。
    //   原来先 `readFileSync` 后 `closeFile`：`s.end()` 是异步的 ⇒
    //     ① 读到的是没刷盘的旧内容（会截掉刚写入的尾行）；
    //     ② 紧接着 `renameSync` 时旧 fd 还开着，Windows 上会撞 EBUSY。
    // ★★ 4.5（第二版修正）：**记下代次再等关流** ——
    //   只看 `hasActiveStream` 不够：`flushAll` / `MAX_STREAMS` 淘汰 / `forgetDirTree`
    //   都会把流从表里摘掉，但文件可能仍有未落盘的写入。代次变了就说明等待期间有过
    //   `appendLine`，本轮直接放弃（下次再压）。
    const gen0 = appendGenOf(file);
    // ★ 4.5：`closeFileAsync` 现在返回**是否真的关闭** —— 超时/出错时放弃本轮，
    //   否则继续 read+rename 会把还没落盘的尾行写进被替换掉的旧 inode。
    if (!(await closeFileAsync(file))) return;
    if (appendGenOf(file) !== gen0) return;
    // 等待期间如果该文件又被 `appendLine` 重开了流 → 放弃本轮替换（绝不丢数据，下次再压）
    if (hasActiveStream(file)) return;
    const raw = readFileSync(file, 'utf8');
    const out = compactLedgerLines(raw);
    if (!out) return;
    // ★ 4.5（第二版修正）：**用统一的原子写**（tmp + rename + EBUSY 重试 + finally 清理）——
    //   原来手写 tmp/rename，写失败会留 `.tmp-*` 垃圾，Windows 上也没重试。
    writeTextAtomic(file, out);
  } catch { /* 压缩失败不影响主链 */ } finally {
    compacting.delete(file);
  }
}
function noteLedgerAppend(file: string): void {
  const n = (appendCount.get(file) || 0) + 1;
  appendCount.set(file, n);
  // 压缩是异步的（要等流关闭），这里 fire-and-forget；内部有防重入锁
  if (n >= COMPACT_EVERY) void compactLedgerFile(file);
}
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { cleanInboundText } from '../shared/mention-clean.js';
import { isMessageFromBot } from '../shared/bot-attribution.js';

export interface KnownChatLine {
  ts: number;
  scope: 'group' | 'c2c';
  id: string;
  name?: string;
  /** 跨 AppID 同群标识（2026-11-16 官方新增 union_group_openid） */
  unionGroupId?: string;
  /** true = 话题线程子聊天（DSH 0.4 Thread-as-Chat，默认不占启动预热配额） */
  isThread?: boolean;
  /** 话题所属父群/父频道 ID */
  parentId?: string;
  /** 退群/删好友时间戳（GROUP_DEL_ROBOT / FRIEND_DEL）；收到新消息或 GROUP_ADD_ROBOT 时清除 */
  leftAt?: number;
  /** 显式清除 leftAt（重新入群） */
  leftCleared?: boolean;
  /** 主动消息被关闭时间戳（GROUP_MSG_REJECT / C2C_MSG_REJECT） */
  rejectAt?: number;
  /** 拒收原因 */
  rejectReason?: string;
  /** 显式清除 rejectAt（GROUP_MSG_RECEIVE / C2C_MSG_RECEIVE 重新开启） */
  rejectCleared?: boolean;
}

/** 群成员行(本地兜底名单: 官方成员列表未开放, 用"见过的发言者"近似) */
export interface KnownGroupMember {
  ts: number;
  gid: string;
  mid: string;
  name?: string;
  /** 2026-11-16 官方新增 author.avatar 或 /v2/users/{id}/info 头像 URL */
  avatar?: string;
}

/** 台账文件路径(与图库同 dataDir, host 侧可经 sticker store 推导) */
export function ledgerPath(dataDir: string): string {
  return join(dataDir, 'known-chats.jsonl');
}

/** 群成员台账路径(同 dataDir) */
export function groupMembersPath(dataDir: string): string {
  return join(dataDir, 'group-members.jsonl');
}

/**
 * 内存待写状态覆盖层：appendLedger 底层走 WriteStream 异步落盘，
 * 在流刷新到磁盘前的窗口内，getChatDeliveryStatus 叠加此处状态，保证调度器立刻看到最新退群/恢复/拒收。
 */
interface PendingDeliveryOverlay {
  ts: number;
  unionGroupId?: string;
  leftOp?: { kind: 'set'; at: number } | { kind: 'clear' };
  rejectOp?: { kind: 'set'; at: number; reason?: string } | { kind: 'clear' };
}
const PENDING_OVERLAY_MAX_PER_FILE = 2000;
const pendingDeliveryOverlay = new Map<string, Map<string, PendingDeliveryOverlay>>();

function recordPendingDeliveryOverlay(file: string, line: KnownChatLine): void {
  const key = `${line.scope}:${line.id}`;
  let fileMap = pendingDeliveryOverlay.get(file);
  if (!fileMap) {
    fileMap = new Map();
    pendingDeliveryOverlay.set(file, fileMap);
  }
  const cur = fileMap.get(key) ?? { ts: 0 };
  const isLifecycleOnly = line.leftAt !== undefined || line.leftCleared === true || line.rejectAt !== undefined || line.rejectCleared === true;
  if (typeof line.ts === 'number' && line.ts >= cur.ts) cur.ts = line.ts;
  if (line.unionGroupId) cur.unionGroupId = line.unionGroupId;
  if (line.leftAt !== undefined) {
    cur.leftOp = { kind: 'set', at: line.leftAt };
  } else if (line.leftCleared === true || !isLifecycleOnly) {
    cur.leftOp = { kind: 'clear' };
  }
  if (line.rejectAt !== undefined) {
    cur.rejectOp = { kind: 'set', at: line.rejectAt, ...(line.rejectReason ? { reason: line.rejectReason } : {}) };
  } else if (line.rejectCleared === true) {
    cur.rejectOp = { kind: 'clear' };
  }
  fileMap.delete(key);
  fileMap.set(key, cur);
  while (fileMap.size > PENDING_OVERLAY_MAX_PER_FILE) {
    const oldest = fileMap.keys().next().value;
    if (oldest === undefined) break;
    fileMap.delete(oldest);
  }
}

/** 由 dsh-qqbot 侧写入(中间件); host 侧只读聚合 */
export function appendLedger(dataDir: string, line: KnownChatLine): void {
  try {
    const file = ledgerPath(dataDir);
    recordPendingDeliveryOverlay(file, line);
    appendLine(file, JSON.stringify(line));
    noteLedgerAppend(file);
  } catch { /* 台账失败不影响主链 */ }
}

/** 群成员台账内存待写覆盖层：保证 WriteStream 尚未刷盘前首次查询不会建出遗漏新成员的冷索引 */
const pendingMemberOverlay = new Map<string, Map<string, string>>();
const PENDING_MEMBER_OVERLAY_MAX = 2000;

/** 由 dsh-qqbot 侧写入一条"群成员发言"(中间件); host 侧读聚合出可禁言名单 */
export function appendGroupMember(dataDir: string, line: KnownGroupMember): void {
  try {
    const file = groupMembersPath(dataDir);
    appendLine(file, JSON.stringify(line));
    noteLedgerAppend(file);
    if (line.gid && line.mid && line.name) {
      const gmKey = `${line.gid}\u0000${line.mid}`;
      let ov = pendingMemberOverlay.get(file);
      if (!ov) {
        ov = new Map();
        pendingMemberOverlay.set(file, ov);
      }
      ov.delete(gmKey);
      ov.set(gmKey, line.name);
      while (ov.size > PENDING_MEMBER_OVERLAY_MAX) {
        const oldest = ov.keys().next().value;
        if (oldest === undefined) break;
        ov.delete(oldest);
      }
      // 增量维护内存姓名索引，避免每条消息后 lookupGroupMemberName 因 mtime 变化重读整份 JSONL
      const hit = memberNameCache.get(file);
      if (hit) {
        hit.index.set(gmKey, line.name);
        hit.gen = appendGenOf(file);
        hit.key = 'dirty';
      }
    }
  } catch { /* 台账失败不影响主链 */ }
}

/**
 * 读某群的本地成员清单(聚合: 每成员保留最近昵称/最近时间/发言次数, 按最近发言倒序)
 *
 * @param limit 最多返回几条；`0` = 不限。
 *   ★ Batch 3.6：`lookupGroupMemberName` 建索引时必须传 0 —— 原来固定截断 300，
 *   多群（比如 350 个跨群成员）时会按"全局最近发言"把冷群成员挤出去，
 *   结果 @ 别人查不到昵称、退化成 openid 前 6 位。
 */
export function readGroupMembers(
  dataDir: string,
  gid?: string,
  limit = 300,
): Array<{ gid: string; mid: string; name?: string; avatar?: string; lastSeen: number; count: number }> {
  try {
    const file = groupMembersPath(dataDir);
    const pendingForFile = pruneInvalidatedRemovals(file);
    const raw = readFileSync(file, 'utf8');
    const map = new Map<string, { gid: string; mid: string; name?: string; avatar?: string; lastSeen: number; count: number }>();
    for (const l of raw.split('\n')) {
      const t = l.trim();
      if (!t) continue;
      try {
        const o = JSON.parse(t) as KnownGroupMember;
        if (!o || typeof o.mid !== 'string' || !o.mid || typeof o.gid !== 'string' || !o.gid) continue;
        if (gid && o.gid !== gid) continue;
        // 尚在待删队列且退群代次仍有效的成员不予返回（失效项已在上方 pruneInvalidatedRemovals 触发 onSettled 并清理）
        if (pendingForFile?.has(`${o.gid}\u0000${o.mid}`)) continue;
        const key = `${o.gid}:${o.mid}`;
        const cur = map.get(key);
        if (!cur) map.set(key, { gid: o.gid, mid: o.mid, name: o.name, avatar: o.avatar, lastSeen: o.ts, count: 1 });
        else {
          cur.count += 1;
          if (o.ts >= cur.lastSeen) {
            cur.lastSeen = o.ts;
            if (o.name) cur.name = o.name;
            if (o.avatar) cur.avatar = o.avatar;
          }
        }
      } catch { /* 坏行跳过 */ }
    }
    const all = [...map.values()].sort((a, b) => b.lastSeen - a.lastSeen);
    return limit > 0 ? all.slice(0, limit) : all;
  } catch {
    return [];
  }
}

/** host 侧读台账文件(不存在/坏行容错), 返回按 ts 升序的行 */
export function readLedger(dataDir: string): KnownChatLine[] {
  try {
    const raw = readFileSync(ledgerPath(dataDir), 'utf8');
    const lines: KnownChatLine[] = [];
    for (const l of raw.split('\n')) {
      const t = l.trim();
      if (!t) continue;
      try {
        const o = JSON.parse(t) as KnownChatLine;
        if (o && typeof o.id === 'string' && (o.scope === 'group' || o.scope === 'c2c')) {
          lines.push({
            ts: typeof o.ts === 'number' ? o.ts : 0,
            scope: o.scope,
            id: o.id,
            name: typeof o.name === 'string' ? o.name : undefined,
            ...(typeof o.unionGroupId === 'string' && o.unionGroupId ? { unionGroupId: o.unionGroupId } : {}),
            ...(typeof o.leftAt === 'number' ? { leftAt: o.leftAt } : {}),
            ...(o.leftCleared === true ? { leftCleared: true } : {}),
            ...(typeof o.rejectAt === 'number' ? { rejectAt: o.rejectAt } : {}),
            ...(typeof o.rejectReason === 'string' && o.rejectReason ? { rejectReason: o.rejectReason } : {}),
            ...(o.rejectCleared === true ? { rejectCleared: true } : {}),
          });
        }
      } catch { /* 坏行跳过 */ }
    }
    return lines;
  } catch {
    return [];
  }
}

export interface AggregatedKnownChat {
  scope: 'group' | 'c2c';
  id: string;
  name?: string;
  unionGroupId?: string;
  leftAt?: number;
  rejectAt?: number;
  rejectReason?: string;
  lastSeen: number;
  count: number;
}

/**
 * 聚合"最近聊过的对象"(供下拉 + 主动推送前状态查询): 每对象保留最近 ts/最近昵称 + 消息数 + 退群/拒收状态。
 * c2c 优先展示昵称; group 无群名, name=该群最近发言者昵称。
 */
export function aggregateKnownChats(
  lines: KnownChatLine[],
  limit = 60,
): AggregatedKnownChat[] {
  const map = new Map<string, AggregatedKnownChat>();
  const ordered = lines.slice().sort((a, b) => a.ts - b.ts);
  for (const l of ordered) {
    const key = `${l.scope}:${l.id}`;
    const isLifecycleOnly = l.leftAt !== undefined || l.leftCleared === true || l.rejectAt !== undefined || l.rejectCleared === true;
    let cur = map.get(key);
    if (!cur) {
      cur = { scope: l.scope, id: l.id, name: l.name, lastSeen: l.ts, count: isLifecycleOnly ? 0 : 1 };
      map.set(key, cur);
    } else {
      if (!isLifecycleOnly) cur.count += 1;
      if (l.ts >= cur.lastSeen) {
        cur.lastSeen = l.ts;
        if (l.name) cur.name = l.name; // group: 群名不可得, 用最近发言者昵称帮助辨认
      }
    }
    if (l.unionGroupId) cur.unionGroupId = l.unionGroupId;
    if (l.leftAt !== undefined) {
      cur.leftAt = l.leftAt;
    } else if (l.leftCleared === true || !isLifecycleOnly) {
      // 重新入群或该群/好友又来了真实消息 ⇒ 自动恢复在群/好友状态
      delete cur.leftAt;
    }
    if (l.rejectAt !== undefined) {
      cur.rejectAt = l.rejectAt;
      if (l.rejectReason) cur.rejectReason = l.rejectReason;
    } else if (l.rejectCleared === true) {
      delete cur.rejectAt;
      delete cur.rejectReason;
    }
  }
  const all = [...map.values()].sort((a, b) => b.lastSeen - a.lastSeen);
  return limit > 0 ? all.slice(0, limit) : all;
}

/** 台账投递状态索引缓存（按文件 mtime+size 失效，供 scheduler / 主动发送快速判重） */
interface DiskDeliveryEntry {
  leftAt?: number;
  rejectAt?: number;
  rejectReason?: string;
  unionGroupId?: string;
  lastTs: number;
}
const deliveryStatusCache = new Map<string, { key: string; index: Map<string, DiskDeliveryEntry> }>();

/**
 * 查询某群/私聊的投递状态（是否已退群/删好友、是否关闭主动消息）。
 * 合并磁盘缓存与内存待写覆盖层：即使 appendLedger 的 WriteStream 尚未刷盘，
 * 也能立即反映最新的退群/重入/恢复/拒收状态。
 */
export function getChatDeliveryStatus(
  dataDir: string,
  scope: 'group' | 'c2c',
  id: string,
): { leftAt?: number; rejectAt?: number; rejectReason?: string; unionGroupId?: string } {
  const s = String(id ?? '').trim();
  if (!dataDir || !s) return {};
  const file = ledgerPath(dataDir);
  let key = 'missing';
  try {
    const st = statSync(file);
    key = `${st.mtimeMs}:${st.size}`;
  } catch { /* 尚无台账 */ }
  const hit = deliveryStatusCache.get(file);
  let index: Map<string, DiskDeliveryEntry>;
  if (hit && hit.key === key) {
    index = hit.index;
  } else {
    index = new Map();
    for (const c of aggregateKnownChats(readLedger(dataDir), 0)) {
      index.set(`${c.scope}:${c.id}`, {
        ...(c.leftAt !== undefined ? { leftAt: c.leftAt } : {}),
        ...(c.rejectAt !== undefined ? { rejectAt: c.rejectAt } : {}),
        ...(c.rejectReason ? { rejectReason: c.rejectReason } : {}),
        ...(c.unionGroupId ? { unionGroupId: c.unionGroupId } : {}),
        lastTs: c.lastSeen,
      });
    }
    deliveryStatusCache.set(file, { key, index });
  }
  const targetKey = `${scope}:${s}`;
  const base = index.get(targetKey);
  const out: { leftAt?: number; rejectAt?: number; rejectReason?: string; unionGroupId?: string } = {};
  if (base) {
    if (base.leftAt !== undefined) out.leftAt = base.leftAt;
    if (base.rejectAt !== undefined) out.rejectAt = base.rejectAt;
    if (base.rejectReason) out.rejectReason = base.rejectReason;
    if (base.unionGroupId) out.unionGroupId = base.unionGroupId;
  }
  const fileOv = pendingDeliveryOverlay.get(file);
  const ov = fileOv?.get(targetKey);
  if (ov) {
    if (base && base.lastTs > ov.ts) {
      // 磁盘已包含更新的记录 → 回收过期内存覆盖
      fileOv!.delete(targetKey);
    } else {
      if (ov.unionGroupId) out.unionGroupId = ov.unionGroupId;
      if (ov.leftOp?.kind === 'set') out.leftAt = ov.leftOp.at;
      else if (ov.leftOp?.kind === 'clear') delete out.leftAt;
      if (ov.rejectOp?.kind === 'set') {
        out.rejectAt = ov.rejectOp.at;
        if (ov.rejectOp.reason) out.rejectReason = ov.rejectOp.reason;
      } else if (ov.rejectOp?.kind === 'clear') {
        delete out.rejectAt;
        delete out.rejectReason;
      }
    }
  }
  return out;
}

/** 台账文件大小(给 host 状态用; 不存在返回 0) */
export function ledgerSize(dataDir: string): number {
  try {
    return statSync(ledgerPath(dataDir)).size;
  } catch {
    return 0;
  }
}

/** 按群成员文件串行化删除操作，防止并发删除与异步追加互相覆盖 */
const memberRemoveQueue = new Map<string, Promise<void>>();
interface PendingMemberRemoval {
  gid: string;
  mid: string;
  isStillValid?: () => boolean;
  onSettled?: () => void;
}
/** 尚未落盘完成的待删除成员集合（file -> `${gid}\0${mid}` -> 任务），重试耗尽或关流失败时保留并排期续删 */
const pendingMemberRemovals = new Map<string, Map<string, PendingMemberRemoval>>();
const memberRemoveRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

function pruneInvalidatedRemovals(p: string): Map<string, PendingMemberRemoval> | undefined {
  const bucket = pendingMemberRemovals.get(p);
  if (!bucket) return undefined;
  for (const [k, entry] of bucket) {
    if (entry.isStillValid && !entry.isStillValid()) {
      bucket.delete(k);
      try { entry.onSettled?.(); } catch { /* ignore */ }
    }
  }
  if (bucket.size === 0) {
    pendingMemberRemovals.delete(p);
    return undefined;
  }
  return bucket;
}

function scheduleDeferredMemberRemoval(p: string, delayMs = 250): void {
  if (memberRemoveRetryTimers.has(p)) return;
  const timer = setTimeout(() => {
    memberRemoveRetryTimers.delete(p);
    void enqueueDrainMemberRemovals(p, Math.min(2000, delayMs * 2));
  }, delayMs);
  try { timer.unref?.(); } catch { /* ignore */ }
  memberRemoveRetryTimers.set(p, timer);
}

function enqueueDrainMemberRemovals(p: string, nextDelayMs = 250): Promise<void> {
  const prev = memberRemoveQueue.get(p) ?? Promise.resolve();
  const task = prev.catch(() => undefined).then(async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!pruneInvalidatedRemovals(p)) return;
      const gen0 = appendGenOf(p);
      const closed = await closeFileAsync(p);
      const active = pruneInvalidatedRemovals(p);
      if (!active) return;
      if (!closed || appendGenOf(p) !== gen0 || hasActiveStream(p)) {
        // 关流失败或等待期间有新追加：继续尝试把最新追加一并刷盘后再过滤，绝不覆盖新记录
        continue;
      }
      const deleteKeys = new Set<string>(active.keys());
      try {
        const raw = readFileSync(p, 'utf8');
        const kept: string[] = [];
        let removed = 0;
        for (const l of raw.split('\n')) {
          const t = l.trim();
          if (!t) continue;
          try {
            const o = JSON.parse(t) as KnownGroupMember;
            if (o && deleteKeys.has(`${o.gid}\u0000${o.mid}`)) { removed += 1; continue; }
          } catch { /* 坏行保留 */ }
          kept.push(l);
        }
        if (removed > 0) {
          writeTextAtomic(p, kept.length ? kept.join('\n') + '\n' : '');
          const hit = memberNameCache.get(p);
          if (hit) {
            for (const dk of deleteKeys) hit.index.delete(dk);
          }
          const ov = pendingMemberOverlay.get(p);
          if (ov) {
            for (const dk of deleteKeys) ov.delete(dk);
          }
        }
      } catch (err) {
        // ENOENT 视为文件尚不存在（已无目标记录）；其他 IO 错则保留待删并排期重试
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          scheduleDeferredMemberRemoval(p, nextDelayMs);
          return;
        }
      }
      // 仅清理本轮实际处理掉且未在期间被新请求覆盖的待删项
      const curBucket = pendingMemberRemovals.get(p);
      if (curBucket) {
        for (const dk of deleteKeys) {
          const doneEntry = active.get(dk);
          if (curBucket.get(dk) === doneEntry) {
            curBucket.delete(dk);
            try { doneEntry?.onSettled?.(); } catch { /* ignore */ }
          }
        }
        if (curBucket.size === 0) pendingMemberRemovals.delete(p);
      }
      return;
    }
    // 4 轮即时尝试期间持续有并发追加或关流失败：绝不丢弃待删除任务，安排后续延迟续删
    if (pruneInvalidatedRemovals(p)) {
      scheduleDeferredMemberRemoval(p, nextDelayMs);
    }
  });
  memberRemoveQueue.set(p, task);
  return task.finally(() => {
    if (memberRemoveQueue.get(p) === task) memberRemoveQueue.delete(p);
  });
}

/**
 * 异步安全移除某群某成员的本地记录：
 * - 先登记到待删表，按文件串行化等待已有写流刷盘后原子过滤替换；
 * - 传入 `opts.isStillValid` 时在最终删除前复核退群代次，若成员已重新入群则保留其新记录；
 * - 若因持续并发写入或关流失败未能立即完成，保留待删项并自动排期续删，返回 false（不谎报已删）。
 * @returns true = 已确认完成清理（或因成员重新入群而无需删除）；false = 尚在待删队列等待续删
 */
export async function removeGroupMemberAsync(
  dataDir: string,
  gid: string,
  mid: string,
  opts?: { isStillValid?: () => boolean; onSettled?: () => void },
): Promise<boolean> {
  if (opts?.isStillValid && !opts.isStillValid()) {
    try { opts.onSettled?.(); } catch { /* ignore */ }
    return true;
  }
  const p = groupMembersPath(dataDir);
  const key = `${gid}\u0000${mid}`;
  let bucket = pendingMemberRemovals.get(p);
  if (!bucket) {
    bucket = new Map();
    pendingMemberRemovals.set(p, bucket);
  }
  const prevEntry = bucket.get(key);
  if (prevEntry) {
    try { prevEntry.onSettled?.(); } catch { /* ignore */ }
  }
  const entry: PendingMemberRemoval = { gid, mid, isStillValid: opts?.isStillValid, onSettled: opts?.onSettled };
  bucket.set(key, entry);
  await enqueueDrainMemberRemovals(p);
  // 按成员键判断是否仍有待删任务（避免并发覆盖待删对象后误判已完成）
  const stillPending = pendingMemberRemovals.get(p)?.has(key) === true;
  return !stillPending;
}

/**
 * 移除某群某成员的本地记录(同步版，保留兼容)。
 * 重写文件剔除该 gid+mid 的所有行; 文件不存在/无匹配则不动。
 */
export function removeGroupMember(dataDir: string, gid: string, mid: string): void {
  try {
    const p = groupMembersPath(dataDir);
    const raw = readFileSync(p, 'utf8');
    const kept: string[] = [];
    let removed = 0;
    for (const l of raw.split('\n')) {
      const t = l.trim();
      if (!t) { kept.push(''); continue; }
      try {
        const o = JSON.parse(t) as KnownGroupMember;
        if (o && o.gid === gid && o.mid === mid) { removed += 1; continue; }
      } catch { /* 坏行保留 */ }
      kept.push(l);
    }
    if (removed > 0) {
      closeFile(p);
      writeFileSync(p, kept.join('\n').replace(/\n{2,}/g, '\n').trimEnd() + (kept.length ? '\n' : ''), 'utf8');
      // ★ 评审 Minor：删除后**同步失效索引缓存** —— 否则 `appendGroupMember` 增量写进来的
      //   旧昵称还会被 dirty 新鲜期保住，查到一个已经退群的人。
      const gmKey = `${gid}\u0000${mid}`;
      const hit = memberNameCache.get(p);
      if (hit) hit.index.delete(gmKey);
      pendingMemberOverlay.get(p)?.delete(gmKey);
    }
  } catch { /* 忽略 */ }
}

/** (台账文件 → gid+mid → 昵称) 索引缓存（支持 appendGroupMember 增量保鲜，避免活跃群每条消息重读整份文件） */
const memberNameCache = new Map<string, { key: string; gen?: number; index: Map<string, string> }>();

/** mid → 昵称（查群成员台账；查不到返回 undefined） */
export function lookupGroupMemberName(dataDir: string, gid: string, mid: string): string | undefined {
  const g = String(gid || '');
  const m = String(mid || '');
  if (!g || !m) return undefined;
  const file = groupMembersPath(dataDir);
  const curGen = appendGenOf(file);
  const hit = memberNameCache.get(file);
  let index: Map<string, string>;
  if (hit && hit.key === 'dirty' && hit.gen === curGen) {
    index = hit.index;
  } else {
    let key = 'missing';
    try {
      const st = statSync(file);
      key = `${st.mtimeMs}:${st.size}`;
    } catch { /* 还没有台账 */ }
    if (hit && hit.key === key && hit.gen === curGen) {
      index = hit.index;
    } else {
      index = new Map<string, string>();
      try {
        // ★ Batch 3.6：limit=0（不限量）—— 索引必须覆盖台账里**所有**成员，
        //   原来走默认 300 截断，多群冷成员查不到昵称。
        for (const r of readGroupMembers(dataDir, undefined, 0)) {
          if (r.gid && r.mid && r.name) index.set(`${r.gid}\u0000${r.mid}`, r.name);
        }
      } catch { /* 台账读不出就当空 */ }
      // 合并尚未刷盘的待写覆盖层（防冷启动先 append u1、刷盘前查、再 append u2 导致 u1 永久缺失）
      const pending = pendingMemberOverlay.get(file);
      if (pending) {
        for (const [k, v] of pending) index.set(k, v);
      }
      memberNameCache.set(file, { key, gen: curGen, index });
    }
  }
  return index.get(`${g}\u0000${m}`);
}

/**
 * 把正文里 @ **别人**的 `<@openid>` 换成 `@昵称`。
 *
 * 2026-10-01 主人实测：「别人 @ 别人怎么没转换成昵称，依然是 id」——
 *   群消息里 @ 别人时 content 带 32 位 openid，原样喂给 AI 谁也看不出 @ 的是谁（而且吃 token）。
 *   · 昵称查**群成员台账**（在群里发过言的人都有）；查不到退化成 `@` + id 前 6 位（与 dock 侧 chatDisplayClean 同口径）。
 *   · **省 token**：`<@07B470BDA5052489D2D0532C2CC2A2EB>`(35 字符) → `@难崩`(3 字符)。
 *   · @**我自己**的标记早被 `replaceBotMention` 换成了 `@bot`，这里不会再碰到。
 *   · 只在群聊（有 gid）生效；查不到台账就不动（宁可留 id 也别瞎猜）。
 */
export function resolveMentionNames(
  text: string,
  dataDir: string,
  gid?: string,
  fallbackLookup?: (id: string) => string | undefined,
): string {
  const s = String(text ?? '');
  if (!s || s.indexOf('<@') < 0 || !gid) return s;
  return s.replace(/<@!?([A-Za-z0-9_-]{6,})>/g, (_all, id: string) => {
    const nm = lookupGroupMemberName(dataDir, gid, id) || fallbackLookup?.(id);
    return nm ? `@${nm}` : `@${id.slice(0, 6)}`;
  });
}

/** 中间件: 记录见过的群/私聊 + 群内发言成员(放 mentionGate 之前, 未@消息也流经) */
export function chatLedgerRecorder(dataDir: string) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>): Promise<void> => {
    try {
      const msg = ctx.message as {
        kind?: string;
        peerId?: string;
        chatName?: string;
        senderId?: string;
        senderName?: string;
        groupOpenid?: string;
        isThread?: boolean;
        parentPeerId?: string;
        raw?: { union_group_openid?: string; author?: { avatar?: string } };
      };
      const now = Date.now();
      const cleanName = cleanInboundText(msg.senderName).trim() || undefined;
      const cleanChatName = cleanInboundText(msg.chatName).trim() || undefined;
      const unionGroupId = typeof msg.raw?.union_group_openid === 'string' && msg.raw.union_group_openid.trim()
        ? msg.raw.union_group_openid.trim()
        : undefined;
      const avatar = typeof msg.raw?.author?.avatar === 'string' && msg.raw.author.avatar.trim()
        ? msg.raw.author.avatar.trim()
        : undefined;
      const isThread = msg.isThread === true;
      const parentId = isThread && typeof msg.parentPeerId === 'string' && msg.parentPeerId.trim()
        ? msg.parentPeerId.trim()
        : undefined;
      const fromBot = (msg as { me?: boolean }).me === true || isMessageFromBot(msg);
      const gid = msg.groupOpenid || (msg.kind === 'group' ? msg.peerId : undefined);
      if (msg.kind === 'group' && gid) {
        // 群里其他机器人的发言不污染群名（仅当有真实群名时登记群本身），也不记入群成员禁言台账
        if (!fromBot || cleanChatName || unionGroupId) {
          appendLedger(dataDir, {
            ts: now,
            scope: 'group',
            id: gid,
            name: fromBot ? cleanChatName : (cleanChatName || cleanName),
            ...(unionGroupId ? { unionGroupId } : {}),
            ...(isThread ? { isThread: true } : {}),
            ...(parentId ? { parentId } : {}),
          });
        }
        // 群成员兜底名单(官方成员列表未开放): 每个普通发言者都记, 跳过机器人防混入禁言名单
        if (msg.senderId && !fromBot) {
          appendGroupMember(dataDir, {
            ts: now,
            gid,
            mid: msg.senderId,
            name: cleanName,
            ...(avatar ? { avatar } : {}),
          });
        }
      } else if ((msg.kind === 'c2c' || msg.kind === 'direct') && (msg.peerId || msg.senderId) && !fromBot) {
        appendLedger(dataDir, { ts: now, scope: 'c2c', id: msg.peerId || msg.senderId!, name: cleanName || cleanChatName });
      }
    } catch { /* 记录失败不影响主链 */ }
    await next();
  };
}
