/**
 * pending-silent.ts — 跨渠道共享的「静默未写入暂存队列」（QQ 自研 + 官方 IM 通用）
 *
 * 解决的问题：
 * 1. `nothink` 模式下会话尚未建立受保护 `system/message` 头部（冷会话）、或 `session.append()` 抛错/不可用时，
 *    绝不违反静默语义去唤醒 `followup()`，而是把消息摘要暂存到内存队列中；
 * 2. 下一次进入 `handleInbound()`（无论是 `nothink` 转热追加、低分静默追加还是正常唤醒）时，
 *    原子取出并前置拼入最终 `agentBody`（因此天然免疫群防抖多条合并覆盖）；
 * 3. 若本次 `handleInbound()` 未实际提交（如忙拒收/冷却/无 append 能力等），按代次守卫归还队头；
 * 4. 会话重置（`/new`、`/bot-new`、`/bot-reset`、`/bot-clear`）经 `notifyPeerReset` 递增代次并清空队列，
 *    同时通知订阅的防抖层撤销未派发窗口，彻底阻断旧会话暂存回流污染新会话。
 */
import { resolve } from 'node:path';

const MAX_LINES_PER_PEER = 20;
const MAX_PEERS_PER_ROOT = 200;

interface ResetListenerEntry {
  fn: (peerKey: string) => void;
  accountScope: string;
}

const queuesByKey = new Map<string, string[]>();
const resetGenByKey = new Map<string, number>();
const rootMinGenByRoot = new Map<string, number>();
const resetListenersByRoot = new Map<string, Set<ResetListenerEntry>>();
let globalResetGen = 0;

function normRoot(dataRoot: string | undefined): string {
  const s = String(dataRoot ?? '').trim();
  return s ? resolve(s) : '__default__';
}

function fullKey(dataRoot: string | undefined, peerKey: string): string {
  return `${normRoot(dataRoot)}::${peerKey}`;
}

export function currentPeerResetGen(dataRoot: string | undefined, peerKey: string): number {
  const root = normRoot(dataRoot);
  const k = `${root}::${peerKey}`;
  return Math.max(resetGenByKey.get(k) ?? 0, rootMinGenByRoot.get(root) ?? 0);
}

export function formatPendingSilentLine(
  senderName: string | undefined,
  senderId: string | undefined,
  text: string | undefined,
  attachments?: unknown[],
): string {
  const name = String(senderName ?? '').trim();
  const id = String(senderId ?? '').trim();
  const who = name ? (id && name !== id ? `${name}(${id})` : name) : (id || '未知用户');
  const trimmed = String(text ?? '').trim();
  let body = trimmed;
  if (!body && Array.isArray(attachments) && attachments.length > 0) {
    body = attachments.map((a, i) => {
      const obj = (a ?? {}) as { content_type?: unknown; filename?: unknown; name?: unknown };
      const ct = String(obj.content_type ?? 'file');
      const fn = String(obj.filename ?? obj.name ?? '').trim();
      return `[附件#${i + 1} ${ct}${fn ? ` ${fn}` : ''}]`;
    }).join(' ');
  }
  if (!body) body = '(空消息)';
  return `- ${who}: ${body.length > 500 ? `${body.slice(0, 500)}…` : body}`;
}

export function formatPendingSilentPrefix(lines: readonly string[]): string {
  if (!lines || lines.length === 0) return '';
  return ['[先前静默暂存消息（未唤醒期间）]', ...lines].join('\n');
}

export function enqueuePendingSilent(
  dataRoot: string | undefined,
  peerKey: string,
  line: string,
  expectedGen?: number,
): void {
  if (!peerKey || !line) return;
  const k = fullKey(dataRoot, peerKey);
  if (expectedGen !== undefined && currentPeerResetGen(dataRoot, peerKey) !== expectedGen) return;
  if (!queuesByKey.has(k)) {
    const prefix = `${normRoot(dataRoot)}::`;
    let count = 0;
    let oldest: string | undefined;
    for (const existingKey of queuesByKey.keys()) {
      if (!existingKey.startsWith(prefix)) continue;
      if (oldest === undefined) oldest = existingKey;
      count += 1;
    }
    if (count >= MAX_PEERS_PER_ROOT && oldest !== undefined) {
      queuesByKey.delete(oldest);
    }
  }
  const list = queuesByKey.get(k) ?? [];
  list.push(line);
  if (list.length > MAX_LINES_PER_PEER) {
    list.splice(0, list.length - MAX_LINES_PER_PEER);
  }
  queuesByKey.set(k, list);
}

/** 原子取出本会话暂存队列与当前重置代次 */
export function takePendingSilent(
  dataRoot: string | undefined,
  peerKey: string,
): { lines: string[]; gen: number } {
  const k = fullKey(dataRoot, peerKey);
  const gen = currentPeerResetGen(dataRoot, peerKey);
  const list = queuesByKey.get(k);
  if (!list || list.length === 0) return { lines: [], gen };
  const lines = list.splice(0, list.length);
  queuesByKey.delete(k);
  return { lines, gen };
}

/** 仅当重置代次未变时归还队头，彻底阻止 `/new` 换档或卸载后旧批次把过期摘要塞回新会话 */
export function restorePendingSilent(
  dataRoot: string | undefined,
  peerKey: string,
  lines: readonly string[],
  expectedGen: number,
): void {
  if (!peerKey || !lines || lines.length === 0) return;
  if (currentPeerResetGen(dataRoot, peerKey) !== expectedGen) return;
  const k = fullKey(dataRoot, peerKey);
  const cur = queuesByKey.get(k) ?? [];
  const merged = [...lines, ...cur];
  if (merged.length > MAX_LINES_PER_PEER) {
    merged.splice(0, merged.length - MAX_LINES_PER_PEER);
  }
  queuesByKey.set(k, merged);
}

/** 仅清空某会话暂存并递增代次 */
export function clearPendingSilent(dataRoot: string | undefined, peerKey: string): void {
  if (!peerKey) return;
  const k = fullKey(dataRoot, peerKey);
  queuesByKey.delete(k);
  resetGenByKey.set(k, ++globalResetGen);
}

/** 结构化会话重置通知（由 SessionManager.startNewSession / remove / session-deleted 成功时调用）：清暂存 + 递增代次 + 通知防抖层清窗 */
export function notifyPeerReset(
  dataRoot: string | undefined,
  peerKey: string,
  accountScope?: string,
): void {
  if (!peerKey) return;
  clearPendingSilent(dataRoot, peerKey);
  const root = normRoot(dataRoot);
  const scope = String(accountScope ?? '').trim();
  const listeners = resetListenersByRoot.get(root);
  if (listeners) {
    for (const entry of [...listeners]) {
      // 同进程多账号共用 dataRoot 时按账号身份隔离防抖清窗；任一侧未提供 scope 时保持向后兼容
      if (scope && entry.accountScope && scope !== entry.accountScope) continue;
      try { entry.fn(peerKey); } catch { /* ignore */ }
    }
  }
}

/** 订阅某数据根的会话重置事件（供 debounceLayer 联动 clearPeer；可传入 accountScope 实现共 dataRoot 账号隔离） */
export function onPeerReset(
  dataRoot: string | undefined,
  fn: (peerKey: string) => void,
  accountScope?: string,
): () => void {
  const root = normRoot(dataRoot);
  let set = resetListenersByRoot.get(root);
  if (!set) {
    set = new Set();
    resetListenersByRoot.set(root, set);
  }
  const entry: ResetListenerEntry = { fn, accountScope: String(accountScope ?? '').trim() };
  set.add(entry);
  return () => {
    set?.delete(entry);
    if (set && set.size === 0) resetListenersByRoot.delete(root);
  };
}

/** 实例卸载时清理该数据根下的全部暂存队列，并推进根级最小代次使所有旧任务代次永久失效（绝不回退为 0） */
export function clearPendingSilentByRoot(dataRoot: string | undefined): void {
  const root = normRoot(dataRoot);
  const prefix = `${root}::`;
  for (const k of [...queuesByKey.keys()]) {
    if (k.startsWith(prefix)) queuesByKey.delete(k);
  }
  for (const k of [...resetGenByKey.keys()]) {
    if (k.startsWith(prefix)) resetGenByKey.delete(k);
  }
  rootMinGenByRoot.set(root, ++globalResetGen);
}
