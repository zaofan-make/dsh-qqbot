import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _evictDayCacheForTest,
  _inspectDayCacheForTest,
  appendMsgHistory,
  findSenderByQuote,
  historyPeerDirName,
  initMsgHistory,
  readMsgHistory,
} from './msg-history.js';
import { closeFileAsync, flushAll } from '../shared/async-append.js';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function localDayStr(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

describe('B1: 单日热缓存 5000 条封顶与冷热/索引一致性', () => {
  let root: string;
  const baseTime = new Date(2026, 11, 29, 12, 0, 0, 0);
  const todayStr = localDayStr(baseTime);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    root = mkdtempSync(join(tmpdir(), 'qb-b1-cache-'));
    initMsgHistory(root);
  });

  afterEach(async () => {
    vi.useRealTimers();
    flushAll();
    // 稍等让后台流关闭，再删临时目录
    await new Promise((r) => setTimeout(r, 30));
    rmSync(root, { recursive: true, force: true });
  });

  function dayFileOf(peerId: string): string {
    return join(root, '.qqbot', 'msg-history', historyPeerDirName('group', peerId), `${todayStr}.jsonl`);
  }

  it('冷读边界：0/1/4999/5000/5001 条，含尾换行与坏行时不丢有效名额', () => {
    const t0 = baseTime.getTime();
    const cases: Array<{ peer: string; count: number; trailingNl: boolean; injectBad: boolean; expectCount: number }> = [
      { peer: 'c-0', count: 0, trailingNl: false, injectBad: false, expectCount: 0 },
      { peer: 'c-1', count: 1, trailingNl: true, injectBad: false, expectCount: 1 },
      { peer: 'c-4999', count: 4999, trailingNl: true, injectBad: false, expectCount: 4999 },
      { peer: 'c-5000-nl', count: 5000, trailingNl: true, injectBad: false, expectCount: 5000 },
      { peer: 'c-5000-nonl', count: 5000, trailingNl: false, injectBad: false, expectCount: 5000 },
      { peer: 'c-5001-bad', count: 5001, trailingNl: true, injectBad: true, expectCount: 5000 },
    ];

    for (const tc of cases) {
      const fp = dayFileOf(tc.peer);
      mkdirSync(join(fp, '..'), { recursive: true });
      const lines: string[] = [];
      for (let i = 1; i <= tc.count; i++) {
        lines.push(JSON.stringify({ id: `m-${i}`, s: `u-${i}`, n: `人${i}`, t: t0 - (tc.count - i), k: 'text', x: `唯一正文_${tc.peer}_${i}_END` }));
        if (tc.injectBad && i % 500 === 0) {
          lines.push('{broken-json-line');
          lines.push('');
        }
      }
      writeFileSync(fp, lines.join('\n') + (tc.trailingNl ? '\n' : ''), 'utf8');

      // 查最早一条与最新一条：正好保留最近 expectCount 条
      if (tc.expectCount > 0) {
        const newest = findSenderByQuote('group', tc.peer, `唯一正文_${tc.peer}_${tc.count}_END`, undefined, root);
        expect(newest?.senderId, `${tc.peer} newest`).toBe(`u-${tc.count}`);

        const oldestKeptIdx = tc.count - tc.expectCount + 1;
        const oldestKept = findSenderByQuote('group', tc.peer, `唯一正文_${tc.peer}_${oldestKeptIdx}_END`, undefined, root);
        expect(oldestKept?.senderId, `${tc.peer} oldestKept #${oldestKeptIdx}`).toBe(`u-${oldestKeptIdx}`);

        if (oldestKeptIdx > 1) {
          const evicted = findSenderByQuote('group', tc.peer, `唯一正文_${tc.peer}_1_END`, undefined, root);
          expect(evicted, `${tc.peer} evicted #1`).toBeUndefined();
        }
        const snap = _inspectDayCacheForTest('group', tc.peer, todayStr, root);
        expect(snap?.rowsLen).toBe(tc.expectCount);
        expect(snap?.byNxSize).toBe(tc.expectCount);
        expect(snap?.sortedLen).toBe(tc.expectCount);
        expect(snap?.danglingRefCount).toBe(0);
      } else {
        expect(readMsgHistory('group', tc.peer, { limit: 10 }, root)).toEqual([]);
      }
    }
  });

  it('12000 条增量追加：热缓存封顶 5000，已淘汰记录不再命中，磁盘仍保留全部 12000 行且冷热一致', async () => {
    const t0 = baseTime.getTime();
    const peer = 'g-12k';
    for (let i = 1; i <= 12000; i++) {
      appendMsgHistory('group', peer, {
        id: `m-${i}`,
        s: `u-${i}`,
        n: `用户${i}`,
        t: t0 - (12000 - i),
        k: 'text',
        x: `独一无二消息号_${i}_正文`,
      }, root);
    }

    // 热读：rows/byNx/sorted 全部封顶 5000，零悬空引用
    const hotSnap = _inspectDayCacheForTest('group', peer, todayStr, root);
    expect(hotSnap?.rowsLen).toBe(5000);
    expect(hotSnap?.byNxSize).toBe(5000);
    expect(hotSnap?.sortedLen).toBe(5000);
    expect(hotSnap?.danglingRefCount).toBe(0);

    // 第 1 条与第 7000 条已淘汰，第 7001 条与第 12000 条仍在热缓存中
    expect(findSenderByQuote('group', peer, '独一无二消息号_1_正文', undefined, root)).toBeUndefined();
    expect(findSenderByQuote('group', peer, '独一无二消息号_7000_正文', undefined, root)).toBeUndefined();
    expect(findSenderByQuote('group', peer, '独一无二消息号_7001_正文', undefined, root)?.senderId).toBe('u-7001');
    expect(findSenderByQuote('group', peer, '独一无二消息号_12000_正文', undefined, root)?.senderId).toBe('u-12000');

    // 刷盘后验证磁盘文件未截断（全部 12000 行仍在磁盘），清缓存冷重载与热缓存完全一致
    vi.useRealTimers();
    await closeFileAsync(dayFileOf(peer));
    const diskLines = readFileSync(dayFileOf(peer), 'utf8').split('\n').filter(Boolean);
    expect(diskLines).toHaveLength(12000);

    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    _evictDayCacheForTest('group', peer, todayStr, root);
    expect(findSenderByQuote('group', peer, '独一无二消息号_7001_正文', undefined, root)?.senderId).toBe('u-7001');
    expect(findSenderByQuote('group', peer, '独一无二消息号_7000_正文', undefined, root)).toBeUndefined();
    const coldSnap = _inspectDayCacheForTest('group', peer, todayStr, root);
    expect(coldSnap?.rowsLen).toBe(5000);
    expect(coldSnap?.byNxSize).toBe(5000);
    expect(coldSnap?.sortedLen).toBe(5000);
    expect(coldSnap?.danglingRefCount).toBe(0);
    expect(coldSnap?.rowIds).toEqual(hotSnap?.rowIds);
  });

  it('同文/同图/多图/纯图淘汰不影响同键新行，且新增未落盘记录即时可见', () => {
    const t0 = baseTime.getTime();
    const peer = 'g-idx';
    const MD_SHARED = '11111111111111111111111111111111';
    const MD_OLD_ONLY = '22222222222222222222222222222222';
    const MD_MULTI_A = '33333333333333333333333333333333';
    const MD_MULTI_B = '44444444444444444444444444444444';

    // 先写 3 条旧记录（后面会被 5000 条新记录挤出缓存）
    appendMsgHistory('group', peer, { id: 'old-text', s: 'u-old-1', n: '旧甲', t: t0 - 6000, k: 'text', x: '大家都在说的同一句话' }, root);
    appendMsgHistory('group', peer, { id: 'old-img', s: 'u-old-2', n: '旧乙', t: t0 - 5999, k: 'image', x: '', f: [MD_SHARED, MD_OLD_ONLY] }, root);
    appendMsgHistory('group', peer, { id: 'old-multi', s: 'u-old-3', n: '旧丙', t: t0 - 5998, k: 'image', x: '', f: [MD_MULTI_A, MD_MULTI_B] }, root);

    // 未刷盘时立即可见！
    expect(readMsgHistory('group', peer, { limit: 10 }, root).map((r) => r.id)).toContain('old-text');
    expect(findSenderByQuote('group', peer, '大家都在说的同一句话', undefined, root)?.senderId).toBe('u-old-1');

    // 写入 4998 条填充 + 2 条同文/同图新记录（共 5000 条新记录 → 把前 3 条挤出热缓存）
    for (let i = 1; i <= 4998; i++) {
      appendMsgHistory('group', peer, { id: `pad-${i}`, s: 'u-pad', n: '路人', t: t0 - 5000 + i, k: 'text', x: `填充内容_${i}` }, root);
    }
    appendMsgHistory('group', peer, { id: 'new-text', s: 'u-new-1', n: '新甲', t: t0 - 1, k: 'text', x: '大家都在说的同一句话' }, root);
    appendMsgHistory('group', peer, { id: 'new-img', s: 'u-new-2', n: '新乙', t: t0, k: 'image', x: '', f: [MD_SHARED] }, root);

    // 同键新行健在且指向新发送者
    expect(findSenderByQuote('group', peer, '大家都在说的同一句话', undefined, root)?.senderId).toBe('u-new-1');
    expect(findSenderByQuote('group', peer, undefined, [MD_SHARED], root)?.senderId).toBe('u-new-2');
    // 仅旧行持有的图片指纹已从索引移除，且缓存零悬空引用
    expect(findSenderByQuote('group', peer, undefined, [MD_OLD_ONLY], root)).toBeUndefined();
    expect(findSenderByQuote('group', peer, undefined, [MD_MULTI_A], root)).toBeUndefined();
    expect(findSenderByQuote('group', peer, undefined, [MD_MULTI_B], root)).toBeUndefined();
    const idxSnap = _inspectDayCacheForTest('group', peer, todayStr, root);
    expect(idxSnap?.rowsLen).toBe(5000);
    expect(idxSnap?.byMd5Size).toBe(1);
    expect(idxSnap?.danglingRefCount).toBe(0);
  });

  it('65 个群轮换淘汰热缓存不丢磁盘历史', async () => {
    const t0 = baseTime.getTime();
    for (let g = 1; g <= 65; g++) {
      appendMsgHistory('group', `rot-${g}`, {
        id: `m-rot-${g}`,
        s: `u-${g}`,
        n: `群友${g}`,
        t: t0 - (70 - g),
        k: 'text',
        x: `轮换群消息_${g}`,
      }, root);
    }
    vi.useRealTimers();
    for (let g = 1; g <= 65; g++) {
      await closeFileAsync(dayFileOf(`rot-${g}`));
    }
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);

    // 第 1 个群虽已被 64 上限 LRU 踢出 dayCache，仍可从磁盘完整读回
    expect(existsSync(dayFileOf('rot-1'))).toBe(true);
    expect(readMsgHistory('group', 'rot-1', { limit: 10 }, root).map((r) => r.id)).toEqual(['m-rot-1']);
    expect(readMsgHistory('group', 'rot-65', { limit: 10 }, root).map((r) => r.id)).toEqual(['m-rot-65']);
  });
});
