/**
 * warm-sessions.ts — 启动预热已知 QQ 会话（issue #39 问题 1）
 *
 * ## 为什么需要
 *
 * 1.11.13 起扩展工具改成**按 agent 作用域注册**（`applyExtToolVisibility`），
 * 触发点只有 `agent/inbox/claimed` 与 `agent/pre-step` —— 都要求**有回合**。
 *
 * 于是冷启动后：会话记录还在、但没产生过回合 ⇒ 那些工具从来没注册过 ⇒
 * 打开该会话看到的是**没有扩展工具**，必须往群里发一条消息、跑完一个回合才恢复。
 * 无人值守/纯定时任务的场景等于永久失效。
 *
 * ## 做法
 *
 * 启动完成（网关起来）后，读 `{dataRoot}/.qqbot/model-prefs.json` 的 `sessionIds`
 * （形如 `qqbot:<appId>:group:<group_openid>` → `<sessionId>`），对每个 peer：
 *
 *   1. `manager.getOrCreate(scope, peerId, …)` —— **只建 record，不开回合**
 *   2. 拿到 `record.agentCtx` 后**主动**调一次 `applyExtToolVisibility(agentCtx, tag)`
 *
 * 这样不用等任何入站消息，工具就在清单里了。
 *
 * ## 为什么要有开关 / 上限
 *
 * 每个预热都会**真的创建一个 agent 实例**（内存 + 启动耗时）。重度用户可能有几十个群，
 * 全量预热会拖慢启动，所以：
 *   · 设置项 `warmSessionsOnStart`（默认 **true**）
 *   · `warmMaxSessions`（默认 **12**）—— 超出按「最近用过的优先」截断
 *   · 失败静默（单个会话出错不影响启动，也不影响其它会话）
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../types.js';

interface PrefsFile {
  sessionIds?: Record<string, string>;
}

/** 一个待预热的会话 */
export interface WarmTarget {
  scope: 'group' | 'c2c';
  peerId: string;
  sessionKey: string;
}

/**
 * 从 sessionKey 里解析 scope/peerId。
 *
 * key 的形态不统一：可能是 `group:<gid>`、`c2c:<openid>`，
 * 也可能是 `qqbot:<appId>:group:<gid>`（issue #39 的实测形态）。
 * 统一按**最后一个** `group:` / `c2c:` 定位。
 */
export function parseSessionKey(key: string): { scope: 'group' | 'c2c'; peerId: string } | undefined {
  const parts = String(key || '').split('@');
  const k = String(parts[0] ?? '');
  const m = /(?:^|:)(group|c2c):(.+)$/.exec(k);
  if (!m) return undefined;
  const peerId = String(m[2] || '').trim();
  if (!peerId) return undefined;
  return { scope: m[1] as 'group' | 'c2c', peerId };
}

/**
 * 读取台账 `known-chats.jsonl` 中标记为 `isThread: true` 的会话集合（`scope:id`）。
 * 临时楼中楼话题默认不占用启动预热（上限 12 个）配额，避免把主群挤出预热名单。
 */
export function loadKnownThreadKeys(dataRoot: string, stickerDir?: string): Set<string> {
  const out = new Set<string>();
  const candidates = [
    ...(stickerDir ? [join(stickerDir, 'known-chats.jsonl')] : []),
    join(dataRoot, '表情包', 'known-chats.jsonl'),
    join(dataRoot, 'known-chats.jsonl'),
  ];
  for (const file of candidates) {
    try {
      const raw = readFileSync(file, 'utf8');
      for (const line of raw.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try {
          const o = JSON.parse(t) as { scope?: string; id?: string; isThread?: boolean };
          if (o?.isThread === true && (o.scope === 'group' || o.scope === 'c2c') && typeof o.id === 'string' && o.id.trim()) {
            out.add(`${o.scope}:${o.id.trim()}`);
          }
        } catch { /* 坏行忽略 */ }
      }
      if (out.size > 0) break;
    } catch { /* 文件不存在则试下一个候选 */ }
  }
  return out;
}

/** 读 model-prefs.json，列出已知的 QQ 会话（解析不出 scope 的跳过；默认排除 isThread 话题以免挤占预热配额） */
export function listKnownTargets(
  dataRoot: string,
  opts?: { includeThreads?: boolean; stickerDir?: string },
): WarmTarget[] {
  try {
    const raw = readFileSync(join(dataRoot, '.qqbot', 'model-prefs.json'), 'utf8');
    const prefs = JSON.parse(raw) as PrefsFile;
    const ids = prefs && prefs.sessionIds;
    if (!ids || typeof ids !== 'object') return [];
    const threadKeys = opts?.includeThreads === true ? new Set<string>() : loadKnownThreadKeys(dataRoot, opts?.stickerDir);
    const out: WarmTarget[] = [];
    const seen = new Set<string>();
    for (const [key, sid] of Object.entries(ids)) {
      if (!sid) continue;
      const p = parseSessionKey(key);
      if (!p) continue;
      const dedup = p.scope + ':' + p.peerId;
      if (threadKeys.has(dedup)) continue;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      out.push({ scope: p.scope, peerId: p.peerId, sessionKey: String(key) });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 预热：给每个已知会话建出 record 并注册扩展工具。
 *
 * @param deps.getOrCreate  `manager.getOrCreate` 的封装（只建 record，不开回合）
 * @param deps.register     `(agentCtx, tag) => void`，通常是 `applyExtToolVisibility`
 * @param deps.tag          本实例的扩展 tag（空 = 不注册，直接跳过）
 */
export async function warmSessions(opts: {
  dataRoot: string;
  stickerDir?: string;
  includeThreads?: boolean;
  tag: string;
  maxSessions: number;
  logger?: Logger;
  getOrCreate: (scope: 'group' | 'c2c', peerId: string) => Promise<{ agentCtx?: unknown } | undefined>;
  register: (agentCtx: unknown, tag: string) => void;
}): Promise<{ total: number; warmed: number; failed: number }> {
  const { dataRoot, stickerDir, includeThreads, tag, maxSessions, logger, getOrCreate, register } = opts;
  const result = { total: 0, warmed: 0, failed: 0 };
  if (!tag) return result;
  const all = listKnownTargets(dataRoot, { stickerDir, includeThreads });
  result.total = all.length;
  if (all.length === 0) return result;
  const limit = Math.max(0, Math.floor(maxSessions));
  const targets = limit > 0 ? all.slice(0, limit) : all;
  for (const t of targets) {
    try {
      const rec = await getOrCreate(t.scope, t.peerId);
      if (!rec || !rec.agentCtx) { result.failed += 1; continue; }
      register(rec.agentCtx, tag);
      result.warmed += 1;
    } catch (err) {
      result.failed += 1;
      logger?.debug?.(`[warm] ${t.scope}:${t.peerId.slice(0, 8)} 预热失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  logger?.info?.(`[warm] 启动预热：${result.warmed}/${targets.length} 个会话已就绪（共 ${result.total} 个已知会话，失败 ${result.failed}）`);
  return result;
}
