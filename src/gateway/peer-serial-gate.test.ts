/**
 * peer-serial-gate.test.ts — Batch 3.3 验收
 *
 * 钉住分桶串行闸的四条契约：
 *   ① 同 key 严格保序（官方帧序不能被破坏）
 *   ② 不同 key 完全并行（群 A 慢 500ms，群 B 不受拖累）
 *   ③ 完成后桶自动清空；中间节点完成**不能**删掉后来者的尾指针
 *   ④ 前一条失败必须放行后一条（闸门不能把链卡死）
 */
import { describe, expect, it } from 'vitest';
import { createPeerSerialGate } from './peer-serial-gate.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('Batch 3.3：peer-serial-gate', () => {
  it('同 key 严格保序', async () => {
    const gate = createPeerSerialGate();
    const order: number[] = [];
    await Promise.all([
      gate.run('group:A', async () => { order.push(1); await sleep(30); order.push(4); }),
      gate.run('group:A', async () => { order.push(2); await sleep(10); order.push(5); }),
      gate.run('group:A', async () => { order.push(3); }),
    ]);
    expect(order).toEqual([1, 4, 2, 5, 3]);
  });

  it('不同 key 完全并行：群 A 挂 500ms，群 B 不被拖累', async () => {
    const gate = createPeerSerialGate();
    const start = Date.now();
    let bElapsed = -1;
    const a = gate.run('group:A', async () => { await sleep(500); });
    const b = gate.run('group:B', async () => { await sleep(20); bElapsed = Date.now() - start; });
    await Promise.all([a, b]);
    // B 在 A 跑完前就结束了（串行会 ≥ 500ms）
    expect(bElapsed).toBeGreaterThanOrEqual(0);
    expect(bElapsed).toBeLessThan(300);
  });

  it('完成后桶清空；中间节点完成不删后来者的尾指针', async () => {
    const gate = createPeerSerialGate();
    let sizeWhenAFdone = -1;
    const a = gate.run('k', async () => { await sleep(40); });
    const b = gate.run('k', async () => { await sleep(40); });
    await a;
    sizeWhenAFdone = gate.size();   // A 完成时 B 的链应该还在
    await b;
    expect(sizeWhenAFdone).toBe(1);
    await sleep(10);
    expect(gate.size()).toBe(0);    // 全部完成后清干净
  });

  it('前一条失败不卡死后一条', async () => {
    const gate = createPeerSerialGate();
    const order: string[] = [];
    await expect(gate.run('k', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await gate.run('k', async () => { order.push('after'); });
    expect(order).toEqual(['after']);
    // 失败那次的尾指针也被清理了
    await sleep(10);
    expect(gate.size()).toBe(0);
  });
});
