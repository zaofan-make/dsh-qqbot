/**
 * peer-serial-gate.ts — 按会话（peer）分桶的消息串行闸（Batch 3.3）
 *
 * 背景：SDK 收帧处 `void Promise.resolve(onMessage(...))` 不等待 ⇒ 快速连发时多条消息
 * 的中间件链会并发交错，到达下游的顺序 ≠ 官方推送顺序。原实现用**一条全局 Promise 链**
 * 串行化，正确但代价是：任何一个群里有慢中间件（下载图、等模型），**所有群一起排队**。
 *
 * 本模块只做一件事：同一个 key 严格保序，不同 key 完全并行。
 *
 * 三个必须遵守的细节（评审实锤）：
 *   ① key 是**稳定字符串**（调用方负责拼 `scope:peerId`）——对象当键永远命不中；
 *   ② 尾指针**身份比对**再删：M1 跑完时若 M2 已挂上，无脑 delete 会删掉 M2 的链，
 *      导致 M3 与 M2 并行；
 *   ③ 前一条失败必须放行后一条（闸门不能把整条链卡死）。
 */
export interface PeerSerialGate {
    /** 在 `key` 桶里串行执行 `fn`；返回本次执行的结果/异常。 */
    run<T>(key: string, fn: () => Promise<T>): Promise<T>;
    /** 当前活跃桶数（诊断/测试用） */
    size(): number;
}
export declare function createPeerSerialGate(): PeerSerialGate;
//# sourceMappingURL=peer-serial-gate.d.ts.map