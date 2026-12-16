/**
 * ext-gateway-events.ts — QQ 网关 rawEvent 扩展订阅总线（按实例 settingsNs 隔离）
 *
 * 背景：QQ 官方新增事件（如 GROUP_MEMBER_ROLE_CHANGE / GROUP_BOT_PERMISSION_CHANGE 等）
 * 经 SDK `bot.on('rawEvent')` 透传到插件，此前扩展只能看到 DSH 宿主的 `session/event`，
 * 拿不到 QQ 网关事件。
 *
 * 设计约束（遵循 docs/MAINTAINER-NOTES.md §26.3 多实例分桶铁律）：
 *  - **不以 `dataRoot` 作为主键**：同 profile 下多台机器人未单独配 `dataRoot` 时共用 `{cwd}/dshqqbot`，
 *    只按 `dataRoot` 分桶会导致 A 机器人的网关事件串到 B 机器人的扩展里；
 *  - 主键为实例级 `settingsNs`（全插件唯一实例槽，与 `session-registry` / `schedule-store` / `qq-approval` 同口径；
 *    无 `settingsNs` 时回退 `appId`，再无则回退规范化 `dataRoot`），消除某侧漏传 `appId` 导致静默不同桶的风险；
 *  - 支持 `ownerToken` 代次标识 + 活跃网关默认 `activeOwnerByKey`：即使 `tools/` / `commands/` / `inbound/` 等
 *    非 hook 扩展未显式传 `ownerToken`，也会自动绑定当前网关代次并在热重建/卸载时统一回收；
 *  - 单桶监听数上限保护（`MAX_LISTENERS_PER_BUCKET = 128`），防止扩展重复注册导致无界泄漏；
 *  - 派发时先拍快照 + 每次调用前复核 `set.has(entry)`（防先执行者同步退订后者仍触发）+ 同步/异步异常隔离。
 */
import type { Logger } from '../types.js';
import { DEFAULT_NS } from './ns-guard.js';

export type GatewayEventHandler = (eventType: string, data: unknown) => unknown | Promise<unknown>;

/**
 * 实例隔离作用域：
 *  - 推荐传对象 `{ settingsNs, appId, dataRoot }`（主键 `settingsNs`，其次 `appId`，最后 `dataRoot`）；
 *  - 传纯字符串时视作 `{ dataRoot }`（兼容简单调用与单测）。
 */
export type GatewayEventScope =
  | string
  | {
      settingsNs?: string;
      appId?: string;
      dataRoot?: string;
    };

/**
 * 统一构造网关事件实例作用域（bootstrap / ext-hooks / ext-capabilities 三处共用，防各处拼装飘移）：
 *  - 有显式 `settingsNs` → 直接采用；
 *  - 缺 `settingsNs` 但有 `appId` → 归一化为默认实例 `DEFAULT_NS`（`im-qqbot`）；
 *  - 两者均空（仅单测/极简场景）→ 保留 `dataRoot` 兜底。
 */
export function buildGatewayEventScope(input: {
  settingsNs?: unknown;
  appId?: unknown;
  dataRoot?: unknown;
}): { settingsNs: string; appId: string; dataRoot: string } {
  const rawNs = String(input.settingsNs ?? '').trim();
  const appId = String(input.appId ?? '').trim();
  const dataRoot = String(input.dataRoot ?? '').trim();
  const settingsNs = rawNs || (appId ? DEFAULT_NS : '');
  return { settingsNs, appId, dataRoot };
}

interface ListenerEntry {
  types: Set<string> | '*';
  handler: GatewayEventHandler;
  ownerToken?: unknown;
  label?: string;
  logger?: Logger;
}

/** 单实例桶允许挂接的最大监听器数（防御工具/入站扩展在每次触发时重复注册未退订导致泄漏） */
export const MAX_LISTENERS_PER_BUCKET = 128;

function normRoot(dataRoot: string | undefined): string {
  const raw = String(dataRoot ?? '').trim();
  if (!raw) return '';
  if (process.platform !== 'win32') return raw.replace(/\/+$/, '');
  return raw.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 计算网关事件总线的实例分桶键（优先 settingsNs，其次 appId，最后 dataRoot）。 */
export function resolveGatewayEventBucketKey(scope: GatewayEventScope | undefined): string {
  if (typeof scope === 'string') {
    const r = normRoot(scope);
    return r ? `root:${r}` : '';
  }
  if (!scope || typeof scope !== 'object') return '';
  const ns = String(scope.settingsNs ?? '').trim();
  if (ns) return `ns:${ns}`;
  const appId = String(scope.appId ?? '').trim();
  if (appId) return `app:${appId}`;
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
/** 当前活跃网关代次表：供 tools/commands/inbound 等非 hook 订阅自动绑进网关生命周期 */
const activeOwnerByKey = new Map<string, unknown>();

/** 登记指定实例当前活跃的网关代次（bootstrapGateway 启动时调用）。 */
export function setActiveGatewayOwner(scope: GatewayEventScope, ownerToken: unknown): void {
  const key = resolveGatewayEventBucketKey(scope);
  if (!key) return;
  if (ownerToken === undefined) activeOwnerByKey.delete(key);
  else activeOwnerByKey.set(key, ownerToken);
}

/** 读取指定实例当前活跃的网关代次（makeExtCaps 签发能力包时捕获，用于热重建后撤销旧能力包）。 */
export function getActiveGatewayOwner(scope: GatewayEventScope): unknown {
  const key = resolveGatewayEventBucketKey(scope);
  return key ? activeOwnerByKey.get(key) : undefined;
}

/** 判断指定代次是否仍是该实例当前活跃的网关代次。 */
export function isGatewayOwnerActive(scope: GatewayEventScope, ownerToken: unknown): boolean {
  if (ownerToken === undefined) return true;
  const key = resolveGatewayEventBucketKey(scope);
  return Boolean(key) && activeOwnerByKey.get(key) === ownerToken;
}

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
  opts?: { logger?: Logger; ownerToken?: unknown; label?: string; onReject?: (reason: string) => void },
): () => void {
  const key = resolveGatewayEventBucketKey(scope);
  const parsed = parseTypes(types);
  if (!key || !parsed || typeof handler !== 'function') {
    opts?.onReject?.('参数非法（缺少实例标识、事件名或 handler）');
    return () => { /* noop */ };
  }
  let set = buckets.get(key);
  if (!set) {
    set = new Set();
    buckets.set(key, set);
  }
  if (set.size >= MAX_LISTENERS_PER_BUCKET) {
    const tag = opts?.label ? `[ext-gw:${opts.label}]` : '[ext-gw]';
    const reason = `实例(${key}) 网关事件监听数已达上限 ${MAX_LISTENERS_PER_BUCKET}，拒绝继续注册（请检查是否漏调 off()）`;
    opts?.logger?.warn?.(`${tag} ${reason}`);
    opts?.onReject?.(reason);
    return () => { /* noop */ };
  }
  const effectiveOwner = opts?.ownerToken !== undefined ? opts.ownerToken : activeOwnerByKey.get(key);
  const entry: ListenerEntry = {
    types: parsed,
    handler,
    ownerToken: effectiveOwner,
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
    // 防止同轮靠前的监听器同步退订了后续监听器，仍被旧快照触发
    if (!set.has(entry)) continue;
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
 * 传入 `ownerToken` 时仅清理归属该代次的监听（热重启防误杀新代），并在活跃代次仍为该 token 时清除活跃登记；
 * 不传则清理整个实例桶与活跃代次登记。
 */
export function clearGatewayEventListeners(scope: GatewayEventScope, ownerToken?: unknown): number {
  const key = resolveGatewayEventBucketKey(scope);
  if (!key) return 0;
  if (ownerToken === undefined) {
    activeOwnerByKey.delete(key);
  } else if (activeOwnerByKey.get(key) === ownerToken) {
    activeOwnerByKey.delete(key);
  }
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
