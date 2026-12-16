function normRoot(dataRoot) {
    const raw = String(dataRoot ?? '').trim();
    if (!raw)
        return '';
    if (process.platform !== 'win32')
        return raw.replace(/\/+$/, '');
    return raw.replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}
/** 计算网关事件总线的实例分桶键（优先 settingsNs + appId，无实例标识时再回退 dataRoot）。 */
export function resolveGatewayEventBucketKey(scope) {
    if (typeof scope === 'string') {
        const r = normRoot(scope);
        return r ? `root:${r}` : '';
    }
    if (!scope || typeof scope !== 'object')
        return '';
    const ns = String(scope.settingsNs ?? '').trim();
    const appId = String(scope.appId ?? '').trim();
    if (ns || appId) {
        return `inst:${ns}|${appId}`;
    }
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
        return () => { };
    }
    let set = buckets.get(key);
    if (!set) {
        set = new Set();
        buckets.set(key, set);
    }
    const entry = {
        types: parsed,
        handler,
        ownerToken: opts?.ownerToken,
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
 * 传入 `ownerToken` 时仅清理归属该代次的监听（热重启防误杀新代）；不传则清理整个实例桶。
 */
export function clearGatewayEventListeners(scope, ownerToken) {
    const key = resolveGatewayEventBucketKey(scope);
    if (!key)
        return 0;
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