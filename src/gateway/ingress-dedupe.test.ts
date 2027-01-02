import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_INGRESS_DEDUPE_TTL_MS, PersistentIngressDedupe } from './ingress-dedupe.js';

const dirs: string[] = [];
function makeTempFile(name = 'ingress-dedupe.json'): string {
  const d = mkdtempSync(join(tmpdir(), 'dsh-dedupe-'));
  dirs.push(d);
  return join(d, name);
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('PersistentIngressDedupe', () => {
  it('两阶段 claim → commit 防止重复投递，inflight 并发同样拦截，release 允许失败重试', () => {
    const dedupe = new PersistentIngressDedupe({ debounceMs: 0 });
    const c1 = dedupe.claim('msg-1');
    expect(c1.claimed).toBe(true);

    // 处理中重复到达 → inflight 拒绝
    const cDupInflight = dedupe.claim('msg-1');
    expect(cDupInflight).toEqual({ claimed: false, reason: 'inflight' });

    // 处理失败释放 → 允许重试
    if (c1.claimed) c1.release();
    const cRetry = dedupe.claim('msg-1');
    expect(cRetry.claimed).toBe(true);
    if (cRetry.claimed) cRetry.commit();

    // 已提交 → duplicate 拒绝
    const cDupDone = dedupe.claim('msg-1');
    expect(cDupDone).toEqual({ claimed: false, reason: 'duplicate' });
  });

  it('跨重启落盘恢复去重记录，超过 24h TTL 自动失效', () => {
    const fp = makeTempFile();
    let now = 1_700_000_000_000;

    const d1 = new PersistentIngressDedupe({ filePath: fp, debounceMs: 0, now: () => now });
    const c = d1.claim('msg-persist');
    expect(c.claimed).toBe(true);
    if (c.claimed) c.commit();
    d1.dispose();

    // 模拟进程重启（1 小时后）→ 仍拦截
    now += 60 * 60_000;
    const d2 = new PersistentIngressDedupe({ filePath: fp, debounceMs: 0, now: () => now });
    expect(d2.claim('msg-persist')).toEqual({ claimed: false, reason: 'duplicate' });
    d2.dispose();

    // 超过 24h → 放行
    now += DEFAULT_INGRESS_DEDUPE_TTL_MS + 1;
    const d3 = new PersistentIngressDedupe({ filePath: fp, debounceMs: 0, now: () => now });
    expect(d3.claim('msg-persist').claimed).toBe(true);
    d3.dispose();
  });

  it('损坏的磁盘文件 fail-open 不崩且不丢消息', () => {
    const fp = makeTempFile();
    writeFileSync(fp, '{broken json', 'utf8');
    const dedupe = new PersistentIngressDedupe({ filePath: fp, debounceMs: 0 });
    expect(dedupe.claim('msg-ok').claimed).toBe(true);
    dedupe.dispose();
  });

  it('首次写盘失败后保留 dirty 状态，恢复目录再 flush 成功落盘，且按 accountKey 隔离路径', async () => {
    const { existsSync, unlinkSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'dsh-dedupe-dirty-'));
    dirs.push(dir);
    const blocker = join(dir, 'sub');
    writeFileSync(blocker, 'block dir', 'utf8');
    const fp = join(blocker, 'ingress-dedupe.json');

    const dedupe = new PersistentIngressDedupe({ filePath: fp, debounceMs: 60_000 });
    const c = dedupe.claim('msg-dirty');
    expect(c.claimed).toBe(true);
    if (c.claimed) c.commit();
    dedupe.flush();
    expect(existsSync(fp)).toBe(false);

    unlinkSync(blocker);
    dedupe.flush();
    expect(existsSync(fp)).toBe(true);
    dedupe.dispose();

    const { ingressDedupePath } = await import('./ingress-dedupe.js');
    expect(ingressDedupePath(dir, 'appA')).not.toBe(ingressDedupePath(dir, 'appB'));
  });
});
