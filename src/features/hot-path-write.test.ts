/**
 * hot-path-write.test.ts — Batch 3.1 业务验收
 *
 * 钉住热路径的写盘行为：
 *   ① 连续 100 次 `touchAffinity` / `touchDaily` → 防抖窗口内**不落盘**，flush 后计数完整
 *   ② 新数据目录首次互动：计数不丢（内存待写缓存覆盖首次读取）
 *   ③ `reviews` 按本地自然日去重：同一天刷 100 条也只 +1
 *   ④ 磁盘被外部改了 → 能正确重读（不被缓存写回"复活"）
 *   ⑤ 外部改 + 内存待写 → 合并（双方都不丢）
 */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flushAffinity, touchAffinity } from './local-signals.js';
import { flushIntimacy, touchDaily } from './intimacy-ledger.js';
import { flushAttitude } from './attitude.js';

function freshRoot(): string {
  return mkdtempSync(join(tmpdir(), 'hotpath-'));
}

const affFile = (root: string): string => join(root, '.qqbot', 'affinity.json');
const ledgerFile = (root: string): string => join(root, '.qqbot', 'intimacy-daily.json');

describe('Batch 3.1：热路径写盘防抖', () => {
  it('连续 100 次 touchAffinity：防抖窗口内不落盘，flush 后计数完整', () => {
    const root = freshRoot();
    const key = 'person:u1';
    for (let i = 0; i < 100; i += 1) touchAffinity(root, key, { name: '小明' });

    // 1.2s 防抖窗口内不该有文件（证明 100 次调用一次都没写）
    expect(existsSync(affFile(root))).toBe(false);

    flushAffinity(root);
    const data = JSON.parse(readFileSync(affFile(root), 'utf8')) as {
      map: Record<string, { msgs: number; reviews?: number; name?: string }>;
    };
    expect(data.map[key]?.msgs).toBe(100);
    // 同一天刷 100 条 → 复习只算 1 次
    expect(data.map[key]?.reviews).toBe(1);
  });

  it('连续 100 次 touchDaily：防抖窗口内不落盘，flush 后计数完整', () => {
    const root = freshRoot();
    for (let i = 0; i < 100; i += 1) {
      touchDaily(root, 'g1', 'u1', { name: '小明', mention: i % 10 === 0, img: i % 20 === 0 });
    }
    expect(existsSync(ledgerFile(root))).toBe(false);

    flushIntimacy(root);
    const data = JSON.parse(readFileSync(ledgerFile(root), 'utf8')) as {
      days: Record<string, Record<string, { msgs: number; mentions: number; imgs: number }>>;
    };
    const buckets = Object.values(data.days);
    expect(buckets).toHaveLength(1);
    const cell = buckets[0]?.['group:g1|u1'];
    expect(cell?.msgs).toBe(100);
    expect(cell?.mentions).toBe(10);
    expect(cell?.imgs).toBe(5);
  });

  it('新目录首次写盘前：待写缓存仍然在累积（不会因文件不存在反复重建空缓存）', () => {
    const root = freshRoot();
    // 新目录 —— 文件根本不存在
    touchAffinity(root, 'person:new', { name: '新人' });
    touchAffinity(root, 'person:new', { name: '新人' });
    touchAffinity(root, 'person:new', { name: '新人' });

    // 没 flush 之前读到的也必须是累加结果（loadAff 走内存）
    flushAffinity(root);
    const data = JSON.parse(readFileSync(affFile(root), 'utf8')) as {
      map: Record<string, { msgs: number }>;
    };
    expect(data.map['person:new']?.msgs).toBe(3);
  });

  it('磁盘被外部改了：下一次 load 重读，不被内存旧值覆盖回去', () => {
    const root = freshRoot();
    touchAffinity(root, 'person:u1', { name: '小明' });
    flushAffinity(root);

    // 手工改盘：把计数改成 50
    const file = affFile(root);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      map: Record<string, { msgs: number; mentions: number; replies: number; firstAt: number; lastAt: number; name?: string }>;
    };
    const cur = raw.map['person:u1'];
    if (cur) cur.msgs = 50;
    writeFileSync(file, JSON.stringify(raw), 'utf8');

    // 再来一条互动 → 应基于磁盘的 50 继续 +1
    touchAffinity(root, 'person:u1', { name: '小明' });
    flushAffinity(root);

    const after = JSON.parse(readFileSync(file, 'utf8')) as { map: Record<string, { msgs: number }> };
    expect(after.map['person:u1']?.msgs).toBe(51);
  });

  it('外部改 + 内存待写并存：合并后双方都不丢', () => {
    const root = freshRoot();
    touchAffinity(root, 'person:u1', { name: '小明' });
    flushAffinity(root);

    // 内存里再攒 3 条（dirty，未落盘）
    touchAffinity(root, 'person:u1', { name: '小明' });
    touchAffinity(root, 'person:u1', { name: '小明' });
    touchAffinity(root, 'person:u1', { name: '小明' });

    // 外部同时把磁盘 mentions 改成 9
    const file = affFile(root);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      map: Record<string, { msgs: number; mentions: number; replies: number; firstAt: number; lastAt: number; name?: string }>;
    };
    const cur = raw.map['person:u1'];
    if (cur) cur.mentions = 9;
    writeFileSync(file, JSON.stringify(raw), 'utf8');

    // 下一次 load 会触发合并；再 flush 落盘
    touchAffinity(root, 'person:u1', { name: '小明' });
    flushAffinity(root);

    const after = JSON.parse(readFileSync(file, 'utf8')) as {
      map: Record<string, { msgs: number; mentions: number }>;
    };
    // msgs = 1(已盘) + 3(待写) + 1(合并后新增) = 5
    expect(after.map['person:u1']?.msgs).toBe(5);
    // 外改的 mentions=9 保留
    expect(after.map['person:u1']?.mentions).toBe(9);
  });

  it('flushAttitude 可被显式调用（单测/退出兜底路径存在）', () => {
    const root = freshRoot();
    // 空目录 flush 不炸
    expect(() => flushAttitude(root)).not.toThrow();
  });

  it('外部删掉的条目：内存里没动过就不复活（flush 前不经 load）', () => {
    const root = freshRoot();
    touchAffinity(root, 'person:a', { name: 'A' });
    touchAffinity(root, 'person:b', { name: 'B' });
    flushAffinity(root);

    // 攒脏：只给 b 加一次（a 自上次落盘后没动过）
    touchAffinity(root, 'person:b', { name: 'B' });

    // 外部删掉 a（不经过 load）
    const file = affFile(root);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { map: Record<string, unknown> };
    delete raw.map['person:a'];
    writeFileSync(file, JSON.stringify(raw), 'utf8');

    // 直接 flush（模拟到点落盘）
    flushAffinity(root);

    const after = JSON.parse(readFileSync(file, 'utf8')) as {
      map: Record<string, { msgs: number }>;
    };
    expect(after.map['person:a']).toBeUndefined();     // ★ 不复活
    expect(after.map['person:b']?.msgs).toBe(2);       // 1(盘) + 1(增量)
  });

  it('跨午夜：B 的复习日期不会误扣 A 的 reviews（评审 Minor）', () => {
    vi.useFakeTimers();
    try {
      const root = freshRoot();
      // 周一 23:00：A、B 各互动一次 → reviews=1、lastReviewDay=周一；**两个都落盘**
      vi.setSystemTime(new Date('2026-12-07T23:00:00'));
      touchAffinity(root, 'person:a', { name: 'A' });
      touchAffinity(root, 'person:b', { name: 'B' });
      flushAffinity(root);

      // 周一 23:30：B 再互动一次（进入脏窗口，B 的待回放日期 = 周一）
      vi.setSystemTime(new Date('2026-12-07T23:30:00'));
      touchAffinity(root, 'person:b', { name: 'B' });

      // 周二 00:10：A 也在周二首次互动（reviews 1 → 2，待回放日期 = 周二）
      vi.setSystemTime(new Date('2026-12-08T00:10:00'));
      touchAffinity(root, 'person:a', { name: 'A' });

      // 外部只改 B（触发合并）
      const file = affFile(root);
      const raw = JSON.parse(readFileSync(file, 'utf8')) as {
        map: Record<string, { name?: string }>;
      };
      const b = raw.map['person:b'];
      if (b) b.name = 'B-外部改';
      writeFileSync(file, JSON.stringify(raw), 'utf8');

      flushAffinity(root);

      const after = JSON.parse(readFileSync(file, 'utf8')) as {
        map: Record<string, { reviews?: number; lastReviewDay?: string }>;
      };
      // A 周二那次是真实新增，不能被"整份文件共用一个日期集合"误扣
      expect(after.map['person:a']?.reviews).toBe(2);
      expect(after.map['person:a']?.lastReviewDay).toBe('2026-12-08');
    } finally {
      vi.useRealTimers();
    }
  });
});
