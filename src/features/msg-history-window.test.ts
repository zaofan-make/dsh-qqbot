import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findSenderByQuote, historyPeerDirName, initMsgHistory, readMsgHistory } from './msg-history.js';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function localDayStr(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function writeDayJsonl(root: string, scope: 'group' | 'c2c', peerId: string, day: string, rows: Record<string, unknown>[]) {
  const dir = join(root, '.qqbot', 'msg-history', historyPeerDirName(scope, peerId));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${day}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('A2: msg-history 跨午夜与日历日期窗口查询', () => {
  let root: string;

  beforeEach(() => {
    vi.useFakeTimers();
    root = mkdtempSync(join(tmpdir(), 'qb-a2-window-'));
    initMsgHistory(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('跨午夜 00:00:30 查 120s 窗口：返回今天 00:00:20 与昨天 23:59:40（最新优先）', () => {
    const now = new Date(2026, 11, 29, 0, 0, 30, 0);
    vi.setSystemTime(now);
    const tToday = new Date(2026, 11, 29, 0, 0, 20, 0).getTime();
    const tYest = new Date(2026, 11, 28, 23, 59, 40, 0).getTime();

    writeDayJsonl(root, 'group', 'g-mid', '2026-12-28', [
      { id: 'm-yest', s: 'u1', n: '甲', t: tYest, k: 'text', x: '昨天刚发' },
    ]);
    writeDayJsonl(root, 'group', 'g-mid', '2026-12-29', [
      { id: 'm-today', s: 'u2', n: '乙', t: tToday, k: 'text', x: '今天刚发' },
    ]);

    const list = readMsgHistory('group', 'g-mid', { withinMs: 120_000, limit: 20 }, root);
    expect(list.map((r) => r.id)).toEqual(['m-today', 'm-yest']);
  });

  it('边界精确性：正好 120 秒包含，120 秒 + 1ms 排除', () => {
    const now = new Date(2026, 11, 29, 0, 0, 30, 0);
    vi.setSystemTime(now);
    const tExact = now.getTime() - 120_000; // 23:58:30.000
    const tTooOld = now.getTime() - 120_001; // 23:58:29.999

    writeDayJsonl(root, 'group', 'g-bound', '2026-12-28', [
      { id: 'm-too-old', s: 'u1', n: '旧', t: tTooOld, k: 'text', x: '超 1ms' },
      { id: 'm-exact', s: 'u2', n: '准', t: tExact, k: 'text', x: '正好 120s' },
    ]);

    const list = readMsgHistory('group', 'g-bound', { withinMs: 120_000, limit: 20 }, root);
    expect(list.map((r) => r.id)).toEqual(['m-exact']);
  });

  it('跨月（3 月 1 日 00:00:30 查 2 月 28 日 23:59:40）', () => {
    const now = new Date(2026, 2, 1, 0, 0, 30, 0);
    vi.setSystemTime(now);
    const tPrev = new Date(2026, 1, 28, 23, 59, 40, 0).getTime();
    const tCurr = new Date(2026, 2, 1, 0, 0, 10, 0).getTime();

    writeDayJsonl(root, 'group', 'g-month', '2026-02-28', [
      { id: 'm-feb', s: 'u1', n: '二月', t: tPrev, k: 'text', x: '月末' },
    ]);
    writeDayJsonl(root, 'group', 'g-month', '2026-03-01', [
      { id: 'm-mar', s: 'u2', n: '三月', t: tCurr, k: 'text', x: '月初' },
    ]);

    const list = readMsgHistory('group', 'g-month', { withinMs: 120_000 }, root);
    expect(list.map((r) => r.id)).toEqual(['m-mar', 'm-feb']);
  });

  it('跨年（2027-01-01 00:00:30 查 2026-12-31 23:59:40）', () => {
    const now = new Date(2027, 0, 1, 0, 0, 30, 0);
    vi.setSystemTime(now);
    const tPrev = new Date(2026, 11, 31, 23, 59, 40, 0).getTime();
    const tCurr = new Date(2027, 0, 1, 0, 0, 10, 0).getTime();

    writeDayJsonl(root, 'group', 'g-year', '2026-12-31', [
      { id: 'm-2026', s: 'u1', n: '去年', t: tPrev, k: 'text', x: '跨年前' },
    ]);
    writeDayJsonl(root, 'group', 'g-year', '2027-01-01', [
      { id: 'm-2027', s: 'u2', n: '今年', t: tCurr, k: 'text', x: '新年好' },
    ]);

    const list = readMsgHistory('group', 'g-year', { withinMs: 120_000 }, root);
    expect(list.map((r) => r.id)).toEqual(['m-2027', 'm-2026']);
  });

  it('同日查询、缺失昨日文件、不同群隔离、limit 与 maxScan 生效', () => {
    const now = new Date(2026, 11, 29, 0, 0, 30, 0);
    vi.setSystemTime(now);
    const tToday1 = new Date(2026, 11, 29, 0, 0, 10, 0).getTime();
    const tToday2 = new Date(2026, 11, 29, 0, 0, 20, 0).getTime();
    const tOtherYest = new Date(2026, 11, 28, 23, 59, 50, 0).getTime();

    // g-same 没有昨日文件，只有今天两条
    writeDayJsonl(root, 'group', 'g-same', localDayStr(now), [
      { id: 'm-1', s: 'u1', n: '一', t: tToday1, k: 'text', x: '第一条' },
      { id: 'm-2', s: 'u2', n: '二', t: tToday2, k: 'text', x: '第二条' },
    ]);
    // 另一个群有昨日文件，绝不可串群
    writeDayJsonl(root, 'group', 'g-other', '2026-12-28', [
      { id: 'm-other', s: 'u9', n: '别群', t: tOtherYest, k: 'text', x: '别群消息' },
    ]);

    expect(readMsgHistory('group', 'g-same', { withinMs: 120_000 }, root).map((r) => r.id)).toEqual(['m-2', 'm-1']);
    expect(readMsgHistory('group', 'g-same', { withinMs: 120_000, limit: 1 }, root).map((r) => r.id)).toEqual(['m-2']);
    expect(readMsgHistory('group', 'g-same', { withinMs: 120_000, maxScan: 1 }, root).map((r) => r.id)).toEqual(['m-2']);
  });

  it('findSenderByQuote 跨午夜仍能按昨日正文与图片指纹反查原发送者', () => {
    const now = new Date(2026, 11, 29, 0, 0, 30, 0);
    vi.setSystemTime(now);
    const tYest = new Date(2026, 11, 28, 23, 59, 50, 0).getTime();

    writeDayJsonl(root, 'group', 'g-quote', '2026-12-28', [
      { id: 'm-q1', s: 'u-q1', n: '夜猫子', t: tYest, k: 'text', x: '跨午夜引用原话测试', f: ['abcdef0123456789abcdef0123456789'] },
    ]);

    expect(findSenderByQuote('group', 'g-quote', '跨午夜引用原话测试', undefined, root)).toEqual({
      senderName: '夜猫子',
      senderId: 'u-q1',
    });
    expect(findSenderByQuote('group', 'g-quote', undefined, ['abcdef0123456789abcdef0123456789'], root)).toEqual({
      senderName: '夜猫子',
      senderId: 'u-q1',
    });
  });

  it('夏令时切换次日凌晨（2026-03-09 00:00:30）查前一日 23:59:40 不跳日', () => {
    const now = new Date(2026, 2, 9, 0, 0, 30, 0);
    vi.setSystemTime(now);
    const tPrev = new Date(2026, 2, 8, 23, 59, 40, 0).getTime();
    const tCurr = new Date(2026, 2, 9, 0, 0, 10, 0).getTime();

    writeDayJsonl(root, 'group', 'g-dst', '2026-03-08', [
      { id: 'm-dst-prev', s: 'u1', n: '甲', t: tPrev, k: 'text', x: '夏令时当晚消息' },
    ]);
    writeDayJsonl(root, 'group', 'g-dst', '2026-03-09', [
      { id: 'm-dst-curr', s: 'u2', n: '乙', t: tCurr, k: 'text', x: '次日凌晨消息' },
    ]);

    const list = readMsgHistory('group', 'g-dst', { withinMs: 120_000 }, root);
    expect(list.map((r) => r.id)).toEqual(['m-dst-curr', 'm-dst-prev']);
    expect(findSenderByQuote('group', 'g-dst', '夏令时当晚消息', undefined, root)).toEqual({
      senderName: '甲',
      senderId: 'u1',
    });
  });

  it('春季夏令时 168h 周窗口横跨 9 个日历日时不漏最老一天（2026-03-09 00:30 查 2026-03-01 23:45）', () => {
    const prevTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      // 在 America/New_York 下 2026-03-09 00:30 EDT 倒推 7*24h = 2026-03-01 23:30 EST（共跨 9 个日历日）
      const now = new Date(2026, 2, 9, 0, 30, 0, 0);
      vi.setSystemTime(now);
      const tOldestInWindow = now.getTime() - (7 * 24 * 60 * 60 * 1000 - 15 * 60 * 1000); // 窗口内，距今 167h45m
      const oldestDay = localDayStr(new Date(tOldestInWindow));
      expect(oldestDay).toBe('2026-03-01');

      writeDayJsonl(root, 'group', 'g-dst-week', oldestDay, [
        { id: 'm-dst-9th-day', s: 'u1', n: '九日', t: tOldestInWindow, k: 'text', x: '夏令时第9日历日记录' },
      ]);

      const list = readMsgHistory('group', 'g-dst-week', {}, root);
      expect(list.map((r) => r.id)).toEqual(['m-dst-9th-day']);
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });
});
