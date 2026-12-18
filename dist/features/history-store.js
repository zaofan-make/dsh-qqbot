/**
 * 内存群历史存储（兼容 SDK MemoryHistoryStore 全接口，额外提供同步原子的 `removeByIds`）：
 * 删除已消费条目全程零 `await` 让出，与上游 `mediaHistoryBuffer.append` 彻底无竞态窗口。
 */
class AtomicMemoryHistoryStore {
    buffers = new Map();
    append(groupKey, entry, limit) {
        let buf = this.buffers.get(groupKey);
        if (!buf) {
            buf = [];
            this.buffers.set(groupKey, buf);
        }
        if (buf.some((e) => e.messageId === entry.messageId))
            return;
        buf.push(entry);
        if (buf.length > limit)
            buf.splice(0, buf.length - limit);
    }
    list(groupKey, limit) {
        const buf = this.buffers.get(groupKey);
        if (!buf)
            return [];
        return buf.slice(-limit);
    }
    clear(groupKey) {
        this.buffers.delete(groupKey);
    }
    /** 同步原子删除快照内已消费的 messageId，保留快照之后追加的新消息 */
    removeByIds(groupKey, idSet) {
        const buf = this.buffers.get(groupKey);
        if (!buf || buf.length === 0)
            return;
        const kept = buf.filter((h) => {
            const mid = String(h.messageId ?? '').trim();
            return mid ? !idSet.has(mid) : false;
        });
        if (kept.length === 0)
            this.buffers.delete(groupKey);
        else
            this.buffers.set(groupKey, kept);
    }
    size() {
        return this.buffers.size;
    }
}
// ⚠️ 2026-09-11 B类修复: 原 _store 单例被多实例共享(内存 store, key 带 appId 隔离其实无害),
//    但为彻底隔离改为 per-appId —— 每个实例(账号)各持一个 AtomicMemoryHistoryStore。
//    getHistoryStore() 无参保留单例兜底(兼容旧调用)。
const _storesByAppId = new Map();
let _store = null;
/** 获取历史存储。带 appId → 按实例(账号)独立 store; 无参 → 共享单例(兼容旧调用)。 */
export function getHistoryStore(appId) {
    if (appId) {
        let s = _storesByAppId.get(appId);
        if (!s) {
            s = new AtomicMemoryHistoryStore();
            _storesByAppId.set(appId, s);
        }
        return s;
    }
    if (!_store)
        _store = new AtomicMemoryHistoryStore();
    return _store;
}
/** 用 appId 前缀隔离群历史（单账号下等价于 groupOpenid，保留多账号扩展） */
export function historyGroupKey(appId, groupId) {
    return `${appId}:${groupId}`;
}
/** 清空群历史（回复后调用，避免下次 @ 时重复组包） */
export function clearGroupHistory(appId, groupId) {
    getHistoryStore(appId).clear?.(historyGroupKey(appId, groupId));
}
/**
 * 同步原子按快照已消费的 messageId 列表清理群历史（保留快照之后新到达的群消息，2026-12-18 PR #155 复审 Major）。
 * 若未传入有效 consumedIds，则退回整群清空。
 */
export function consumeGroupHistory(appId, groupId, consumedIds) {
    const store = getHistoryStore(appId);
    const key = historyGroupKey(appId, groupId);
    if (!Array.isArray(consumedIds) || consumedIds.length === 0) {
        store.clear(key);
        return;
    }
    const idSet = new Set(consumedIds.map((x) => String(x ?? '').trim()).filter(Boolean));
    if (idSet.size === 0) {
        store.clear(key);
        return;
    }
    store.removeByIds(key, idSet);
}
//# sourceMappingURL=history-store.js.map