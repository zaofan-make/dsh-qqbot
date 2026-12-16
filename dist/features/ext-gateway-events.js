import { DEFAULT_NS } from './ns-guard.js';
/**
 * 统一构造网关事件实例作用域（bootstrap / ext-hooks / ext-capabilities 三处共用，防各处拼装飘移）：
 *  - 有显式 `settingsNs` → 直接采用；
 *  - 缺 `settingsNs` 但有 `appId` → 归一化为默认实例 `DEFAULT_NS`（`im-qqbot`）；
 *  - 两者均空（仅单测/极简场景）→ 保留 `dataRoot` 兜底。
 */
export function buildGatewayEventScope(input) {
    const rawNs = String(input.settingsNs ?? '').trim();
    const appId = String(input.appId ?? '').trim();
    const dataRoot = String(input.dataRoot ?? '').trim();
    const settingsNs = rawNs || (appId ? DEFAULT_NS : '');
    return { settingsNs, appId, dataRoot };
}
/** 单实例桶允许挂接的最大监听器数（防御工具/入站扩展在每次触发时重复注册未退订导致泄漏） */
export const MAX_LISTENERS_PER_BUCKET = 128;
function normRoot(dataRoot) {
    const raw = String(dataRoot ?? '').trim();
    if (!raw)
        return '';
    if (process.platform !== 'win32')
        return raw.replace(/\/+$/, '');
    return raw.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}
/** 计算网关事件总线的实例分桶键（优先 settingsNs，其次 appId，最后 dataRoot）。 */
export function resolveGatewayEventBucketKey(scope) {
    if (typeof scope === 'string') {
        const r = normRoot(scope);
        return r ? `root:${r}` : '';
    }
    if (!scope || typeof scope !== 'object')
        return '';
    const ns = String(scope.settingsNs ?? '').trim();
    if (ns)
        return `ns:${ns}`;
    const appId = String(scope.appId ?? '').trim();
    if (appId)
        return `app:${appId}`;
    const r = normRoot(scope.dataRoot);
    return r ? `root:${r}` : '';
}
function parseTypes(types) {
    const list = Array.isArray(types) ? types : [types];
    const out = new Set();
    for (const raw of list) {
        const s = String(raw ?? '').trim();
        if (!s)
            continue;
        if (s === '*')
            return '*';
        out.add(s);
    }
    return out.size > 0 ? out : null;
}
const buckets = new Map();
/** 当前活跃网关代次表：供 tools/commands/inbound 等非 hook 订阅自动绑进网关生命周期 */
const activeOwnerByKey = new Map();
/** 登记指定实例当前活跃的网关代次（bootstrapGateway 启动时调用）。 */
export function setActiveGatewayOwner(scope, ownerToken) {
    const key = resolveGatewayEventBucketKey(scope);
    if (!key)
        return;
    if (ownerToken === undefined)
        activeOwnerByKey.delete(key);
    else
        activeOwnerByKey.set(key, ownerToken);
}
/** 读取指定实例当前活跃的网关代次（makeExtCaps 签发能力包时捕获，用于热重建后撤销旧能力包）。 */
export function getActiveGatewayOwner(scope) {
    const key = resolveGatewayEventBucketKey(scope);
    return key ? activeOwnerByKey.get(key) : undefined;
}
/** 判断指定代次是否仍是该实例当前活跃的网关代次。 */
export function isGatewayOwnerActive(scope, ownerToken) {
    if (ownerToken === undefined)
        return true;
    const key = resolveGatewayEventBucketKey(scope);
    return Boolean(key) && activeOwnerByKey.get(key) === ownerToken;
}
/**
 * 订阅指定实例的 QQ 网关 rawEvent。
 * @param scope 实例标识 `{ settingsNs, appId, dataRoot }`（或兼容单测的 dataRoot 字符串）
 * @param types 事件名或事件名数组，如 `'GROUP_MEMBER_ROLE_CHANGE'` / `['GROUP_MEMBER_ROLE_CHANGE', 'GROUP_BOT_PERMISSION_CHANGE']` / `'*'`
 * @returns 幂等退订函数
 */
export function registerGatewayEventListener(scope, types, handler, opts) {
    const key = resolveGatewayEventBucketKey(scope);
    const parsed = parseTypes(types);
    if (!key || !parsed || typeof handler !== 'function') {
        opts?.onReject?.('参数非法（缺少实例标识、事件名或 handler）');
        return () => { };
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
        return () => { };
    }
    const effectiveOwner = opts?.ownerToken !== undefined ? opts.ownerToken : activeOwnerByKey.get(key);
    const entry = {
        types: parsed,
        handler,
        ownerToken: effectiveOwner,
        label: opts?.label,
        logger: opts?.logger,
    };
    set.add(entry);
    let removed = false;
    return () => {
        if (removed)
            return;
        removed = true;
        set.delete(entry);
        if (set.size === 0 && buckets.get(key) === set) {
            buckets.delete(key);
        }
    };
}
/**
 * 将一条 QQ 网关 rawEvent 派发给当前实例的所有匹配扩展监听器。
 * 单个监听同步抛错或异步 reject 均完全隔离，绝不抛向调用方。
 */
export function dispatchGatewayEvent(scope, eventType, data, logger) {
    const key = resolveGatewayEventBucketKey(scope);
    const et = String(eventType ?? '').trim();
    if (!key || !et)
        return 0;
    const set = buckets.get(key);
    if (!set || set.size === 0)
        return 0;
    const snapshot = [...set];
    let matched = 0;
    for (const entry of snapshot) {
        // 防止同轮靠前的监听器同步退订了后续监听器，仍被旧快照触发
        if (!set.has(entry))
            continue;
        if (entry.types !== '*' && !entry.types.has(et))
            continue;
        matched += 1;
        const log = entry.logger ?? logger;
        const tag = entry.label ? `[ext-gw:${entry.label}]` : '[ext-gw]';
        try {
            const ret = entry.handler(et, data);
            if (ret && typeof ret.then === 'function') {
                void Promise.resolve(ret).catch((err) => {
                    log?.warn?.(`${tag} 处理 ${et} 异步异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
                });
            }
        }
        catch (err) {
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
export function clearGatewayEventListeners(scope, ownerToken) {
    const key = resolveGatewayEventBucketKey(scope);
    if (!key)
        return 0;
    if (ownerToken === undefined) {
        activeOwnerByKey.delete(key);
    }
    else if (activeOwnerByKey.get(key) === ownerToken) {
        activeOwnerByKey.delete(key);
    }
    const set = buckets.get(key);
    if (!set || set.size === 0)
        return 0;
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
    if (set.size === 0)
        buckets.delete(key);
    return removed;
}
//# sourceMappingURL=ext-gateway-events.js.map