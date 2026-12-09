/**
 * debounced-json.test.ts — Batch 3.1 底座验收
 *
 * 钉住四件事：
 *   ① 防抖：连写 N 次，**只在 flush 时落一次盘**（不是每次都写）
 *   ② 写完回写指纹：第二次 load 不重读（消除 100% cache miss）
 *   ③ 外改语义：非 dirty → 重读；dirty → 磁盘为底 + 回放增量
 *   ④ 原子写：数据目录里不留 `*.tmp-*` 垃圾
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DebouncedJsonStore, stampOf, writeJsonAtomic } from './debounced-json.js';

function freshRoot(): string {
  return mkdtempSync(join(tmpdir(), 'deb-json-'));
}

interface Doc {
  n: number;
  tags: string[];
}

function makeStore(debounceMs = 120): DebouncedJsonStore<Doc> {
  return new DebouncedJsonStore<Doc>({
    fileOf: (r: string) => join(r, 'x.json'),
    empty: () => ({ n: 0, tags: [] }),
    parse: (raw) => {
      const d = raw as Doc | null;
      return d && typeof d.n === 'number' && Array.isArray(d.tags) ? d : null;
    },
    // 累加 + 并集：能验证「磁盘为底 + 回放增量」
    merge: (disk, mem, base) => ({
      n: disk.n + Math.max(0, mem.n - base.n),
      tags: [...new Set([...disk.tags, ...mem.tags])],
    }),
    debounceMs,
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('DebouncedJsonStore', () => {
  it('连写 100 次，防抖窗口内不落盘；flush 后只落一次且计数完整', async () => {
    const root = freshRoot();
    const store = makeStore(400);
    const file = join(root, 'x.json');

    const data = store.load(root);
    for (let i = 0; i < 100; i += 1) {
      data.n += 1;
      store.save(root, data);
    }
    // 防抖窗口内：文件还不该存在
    await sleep(80);
    expect(() => readFileSync(file, 'utf8')).toThrow();

    store.flush(root);
    expect(JSON.parse(readFileSync(file, 'utf8')).n).toBe(100);
  });

  it('写完回写指纹：第二次 load 命中内存，不因为「自己写的文件」误判外改', () => {
    const root = freshRoot();
    const store = makeStore();
    const data = store.load(root);
    data.n = 7;
    store.save(root, data);
    store.flush(root);

    const first = JSON.parse(readFileSync(join(root, 'x.json'), 'utf8')).n;
    expect(first).toBe(7);

    // 再 load：应拿到内存同一份（n=7），不重读成空
    const again = store.load(root);
    expect(again.n).toBe(7);
    // 指纹确实回写了（文件存在且 stamp 非空）
    expect(stampOf(join(root, 'x.json'))).not.toBe('');
  });

  it('非 dirty 时磁盘被外改 → 重读外部值', () => {
    const root = freshRoot();
    const store = makeStore();
    const data = store.load(root);
    data.n = 1;
    store.save(root, data);
    store.flush(root);

    // 外部手工改
    writeFileSync(join(root, 'x.json'), JSON.stringify({ n: 42, tags: ['ext'] }), 'utf8');
    const reloaded = store.load(root);
    expect(reloaded.n).toBe(42);
    expect(reloaded.tags).toEqual(['ext']);
  });

  it('dirty 时磁盘被外改 → 磁盘为底 + 回放增量（双方都不丢）', () => {
    const root = freshRoot();
    const store = makeStore();
    const data = store.load(root);
    data.n = 5;
    data.tags = ['a'];
    store.save(root, data);
    store.flush(root);

    // 会话内再攒 3 次（dirty，未落盘）
    for (let i = 0; i < 3; i += 1) {
      data.n += 1;
      data.tags.push(`t${i}`);
      store.save(root, data);
    }
    // 外部同时改了磁盘（n=10）
    writeFileSync(join(root, 'x.json'), JSON.stringify({ n: 10, tags: ['ext'] }), 'utf8');

    // dirty 状态下再 load：合并（10 + 3，标签并集）
    const merged = store.load(root);
    expect(merged.n).toBe(13);
    expect(merged.tags.sort()).toEqual(['a', 'ext', 't0', 't1', 't2'].sort());
  });

  it('★ 防抖窗口内外改、之后不经 load 直接 flush → 仍能合并（评审 Major）', async () => {
    const root = freshRoot();
    const store = makeStore(200);
    const file = join(root, 'x.json');

    // 先落一份基线 n=5
    const data = store.load(root);
    data.n = 5;
    data.tags = ['a'];
    store.save(root, data);
    store.flush(root);

    // 防抖窗口内再攒 3 次（dirty，未落盘）
    for (let i = 0; i < 3; i += 1) {
      data.n += 1;
      store.save(root, data);
    }
    // 外部改磁盘（**不经过 load()**）
    writeFileSync(file, JSON.stringify({ n: 10, tags: ['ext'] }), 'utf8');

    // 模拟"到点自动落盘"：直接 flush
    store.flush(root);

    const disk = JSON.parse(readFileSync(file, 'utf8')) as { n: number; tags: string[] };
    // 修复前：这里会是 8（内存），外改的 10 被静默抹掉
    expect(disk.n).toBe(13);
    expect(disk.tags.sort()).toEqual(['a', 'ext'].sort());
    // 落盘后 dirty 清掉、指纹回写
    expect(store.isDirty(root)).toBe(false);
  });

  it('原子写不留下 tmp 垃圾', () => {
    const root = freshRoot();
    const p = join(root, 'x.json');
    writeJsonAtomic(p, JSON.stringify({ n: 1 }));
    writeJsonAtomic(p, JSON.stringify({ n: 2 }));
    const leftovers = readdirSync(root).filter((f) => f.includes('.tmp-'));
    expect(leftovers).toEqual([]);
    expect(JSON.parse(readFileSync(p, 'utf8')).n).toBe(2);
  });
});
