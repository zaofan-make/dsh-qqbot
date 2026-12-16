/**
 * ext-gateway-events.ts — QQ 网关 rawEvent 扩展订阅总线（按实例 settingsNs + appId 隔离）
 *
 * 背景：QQ 官方新增事件（如 GROUP_MEMBER_ROLE_CHANGE / GROUP_BOT_PERMISSION_CHANGE 等）
 * 经 SDK `bot.on('rawEvent')` 透传到插件，此前扩展只能看到 DSH 宿主的 `session/event`，
 * 拿不到 QQ 网关事件。
 *
 * 设计约束（遵循 docs/MAINTAINER-NOTES.md §26.3 多实例分桶铁律）：
 *  - **不以 `dataRoot` 作为主键**：同 profile 下多台机器人未单独配 `dataRoot` 时共用 `{cwd}/dshqqbot`，
 *    只按 `dataRoot` 分桶会导致 A 机器人的网关事件串到 B 机器人的扩展里；
 *  - 优先按 `settingsNs + appId` 组合键分桶（每实例天然唯一），仅在无 `settingsNs/appId` 的
 *    简单调用方/单测场景回退到规范化 `dataRoot`；
 *  - 支持 `ownerToken` 代次标识：网关重建/卸载时只清自己这一代，不误杀新网关刚挂上的监听；
 *  - 派发时先拍快照 + 逐个 try/catch + Promise 拒绝兜底，单个扩展异常绝不影响内置处理与其他扩展。
 */
import type { Logger } from '../types.js';

export type GatewayEventHandler = (eventType: string, data: unknown) => unknown | Promise<unknown>;

/**
 * 实例隔离作用域：
 *  - 推荐传对象 `{ settingsNs, appId, dataRoot }`（主键为 `settingsNs + appId`，彻底防共享 dataRoot 串台）；
 *  - 传纯字符串时视作 `{ dataRoot }`（兼容简单调用与单测）。
 */
export type GatewayEventScope =
  | string
  | {
      settingsNs?: string;
      appId?: string;
      dataRoot?: string;
    };

interface ListenerEntry {
  types: Set<string> | '*';
  handler: GatewayEventHandler;
  ownerToken?: unknown;
  label?: string;
  logger?: Logger;
}

function normRoot(dataRoot: string | undefined): string {
  const raw = String(dataRoot ?? '').trim();
  if (!raw) return '';
  if (process.platform !== 'win32') return raw.replace(/\/+$/, '');
  return raw.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 计算网关事件总线的实例分桶键（优先 settingsNs + appId，无实例标识时再回退 dataRoot）。 */
export function resolveGatewayEventBucketKey(scope: GatewayEventScope | undefined): string {
  if (typeof scope === 'string') {
    const r = normRoot(scope);
    return r ? `root:${r}` : '';
  }
  if (!scope || typeof scope !== 'object') return '';
  const ns = String(scope.settingsNs ?? '').trim();
  const appId = String(scope.appId ?? '').trim();
  if (ns || appId) {
    return `inst:${ns}|${appId}`;
  }
  const r = normRoot(scope.dataRoot);
  return r ? `root:${r}` : '';
}

function parseTypes(types: string | string[]): Set<string> | '*' | null {
  const list = Array.isArray(types) ? types : [types];
  const out = new Set<string>();
  for (const raw of list) {
    const s = String(raw ?? '').trim();
    if (!s) continue;
    if (s === '*') return '*';
    out.add(s);
  }
  return out.size > 0 ? out : null;
}

const buckets = new Map<string, Set<ListenerEntry>>();

/**
 * 订阅指定实例的 QQ 网关 rawEvent。
 * @param scope 实例标识 `{ settingsNs, appId, dataRoot }`（或兼容单测的 dataRoot 字符串）
 * @param types 事件名或事件名数组，如 `'GROUP_MEMBER_ROLE_CHANGE'` / `['GROUP_MEMBER_ROLE_CHANGE', 'GROUP_BOT_PERMISSION_CHANGE']` / `'*'`
 * @returns 幂等退订函数
 */
export function registerGatewayEventListener(
  scope: GatewayEventScope,
  types: string | string[],
  handler: GatewayEventHandler,
  opts?: { logger?: Logger; ownerToken?: unknown; label?: string },
): () => void {
  const key = resolveGatewayEventBucketKey(scope);
  const parsed = parseTypes(types);
  if (!key || !parsed || typeof handler !== 'function') {
    return () => { /* noop */ };
  }
  let set = buckets.get(key);
  if (!set) {
    set = new Set();
    buckets.set(key, set);
  }
  const entry: ListenerEntry = {
    types: parsed,
    handler,
    ownerToken: opts?.ownerToken,
    label: opts?.label,
    logger: opts?.logger,
  };
  set.add(entry);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    set!.delete(entry);
    if (set!.size === 0 && buckets.get(key) === set) {
      buckets.delete(key);
    }
  };
}

/**
 * 将一条 QQ 网关 rawEvent 派发给当前实例的所有匹配扩展监听器。
 * 单个监听同步抛错或异步 reject 均完全隔离，绝不抛向调用方。
 */
export function dispatchGatewayEvent(
  scope: GatewayEventScope,
  eventType: string | undefined,
  data: unknown,
  logger?: Logger,
): number {
  const key = resolveGatewayEventBucketKey(scope);
  const et = String(eventType ?? '').trim();
  if (!key || !et) return 0;
  const set = buckets.get(key);
  if (!set || set.size === 0) return 0;
  const snapshot = [...set];
  let matched = 0;
  for (const entry of snapshot) {
    if (entry.types !== '*' && !entry.types.has(et)) continue;
    matched += 1;
    const log = entry.logger ?? logger;
    const tag = entry.label ? `[ext-gw:${entry.label}]` : '[ext-gw]';
    try {
      const ret = entry.handler(et, data);
      if (ret && typeof (ret as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(ret).catch((err: unknown) => {
          log?.warn?.(`${tag} 处理 ${et} 异步异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    } catch (err) {
      log?.warn?.(`${tag} 处理 ${et} 异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return matched;
}

/**
 * 清理指定实例的扩展网关监听器。
 * 传入 `ownerToken` 时仅清理归属该代次的监听（热重启防误杀新代）；不传则清理整个实例桶。
 */
export function clearGatewayEventListeners(scope: GatewayEventScope, ownerToken?: unknown): number {
  const key = resolveGatewayEventBucketKey(scope);
  if (!key) return 0;
  const set = buckets.get(key);
  if (!set || set.size === 0) return 0;
  if (ownerToken === undefined) {
    const n = set.size;
    buckets.delete(key);
    return n;
  }
  let removed = 0;
  for (const entry of [...set]) {
    if (entry.ownerToken === ownerToken) {
      set.delete(entry);
      removed += 1;
    }
  }
  if (set.size === 0) buckets.delete(key);
  return removed;
}
