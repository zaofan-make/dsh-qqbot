import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDailyTaskDue, shouldSkipScheduledTarget } from './scheduler.js';
import { appendLedger } from './chat-ledger.js';
import { closeFileAsync } from '../shared/async-append.js';

function atTime(hh: number, mm: number): Date {
  return new Date(2026, 11, 16, hh, mm, 0, 0);
}

describe('scheduler catch-up window (isDailyTaskDue)', () => {
  it('命中设定整分钟与宽限窗口内（默认 30 分钟）', () => {
    expect(isDailyTaskDue('09:00', atTime(9, 0), 30)).toBe(true);
    expect(isDailyTaskDue('09:00', atTime(9, 1), 30)).toBe(true);
    expect(isDailyTaskDue('09:00', atTime(9, 5), 30)).toBe(true);
    expect(isDailyTaskDue('09:00', atTime(9, 30), 30)).toBe(true);
  });

  it('未到设定时刻或超出宽限窗口返回 false', () => {
    expect(isDailyTaskDue('09:00', atTime(8, 59), 30)).toBe(false);
    expect(isDailyTaskDue('09:00', atTime(9, 31), 30)).toBe(false);
    expect(isDailyTaskDue('09:00', atTime(12, 0), 30)).toBe(false);
  });

  it('catchUpMin=0 退化为严格同分钟匹配', () => {
    expect(isDailyTaskDue('09:00', atTime(9, 0), 0)).toBe(true);
    expect(isDailyTaskDue('09:00', atTime(9, 1), 0)).toBe(false);
  });

  it('绝不跨午夜补发昨天的任务（23:55 在 00:05 不触发）', () => {
    expect(isDailyTaskDue('23:55', atTime(0, 5), 30)).toBe(false);
    expect(isDailyTaskDue('23:55', atTime(23, 59), 30)).toBe(true);
  });

  it('非法时间格式安全返回 false', () => {
    expect(isDailyTaskDue('', atTime(9, 0), 30)).toBe(false);
    expect(isDailyTaskDue(undefined, atTime(9, 0), 30)).toBe(false);
    expect(isDailyTaskDue('25:00', atTime(9, 0), 30)).toBe(false);
    expect(isDailyTaskDue('09:60', atTime(9, 0), 30)).toBe(false);
  });
});

describe('scheduler dead/rejected target skip (shouldSkipScheduledTarget)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await closeFileAsync(join(d, 'known-chats.jsonl'));
      try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('已退群 / 删好友 / 拒收主动消息的目标跳过推送，恢复后放行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-sched-skip-'));
    dirs.push(dir);
    const t0 = 1_700_000_000_000;

    // 正常群不跳过
    appendLedger(dir, { ts: t0, scope: 'group', id: 'G1', name: 'Alice' });
    await closeFileAsync(join(dir, 'known-chats.jsonl'));
    expect(shouldSkipScheduledTarget(dir, 'group', 'G1').skip).toBe(false);

    // 退群后跳过
    appendLedger(dir, { ts: t0 + 1000, scope: 'group', id: 'G1', leftAt: t0 + 1000 });
    await closeFileAsync(join(dir, 'known-chats.jsonl'));
    const s1 = shouldSkipScheduledTarget(dir, 'group', 'G1');
    expect(s1.skip).toBe(true);
    expect(s1.reason).toContain('GROUP_DEL_ROBOT');

    // 重新拉入群后恢复
    appendLedger(dir, { ts: t0 + 2000, scope: 'group', id: 'G1', leftCleared: true });
    await closeFileAsync(join(dir, 'known-chats.jsonl'));
    expect(shouldSkipScheduledTarget(dir, 'group', 'G1').skip).toBe(false);

    // 群关闭主动消息后跳过
    appendLedger(dir, { ts: t0 + 3000, scope: 'group', id: 'G1', rejectAt: t0 + 3000, rejectReason: 'GROUP_MSG_REJECT' });
    await closeFileAsync(join(dir, 'known-chats.jsonl'));
    expect(shouldSkipScheduledTarget(dir, 'group', 'G1').skip).toBe(true);

    // 群重新开启主动消息后恢复
    appendLedger(dir, { ts: t0 + 4000, scope: 'group', id: 'G1', rejectCleared: true });
    await closeFileAsync(join(dir, 'known-chats.jsonl'));
    expect(shouldSkipScheduledTarget(dir, 'group', 'G1').skip).toBe(false);

    // 私聊删好友后跳过
    appendLedger(dir, { ts: t0 + 5000, scope: 'c2c', id: 'U1', leftAt: t0 + 5000 });
    await closeFileAsync(join(dir, 'known-chats.jsonl'));
    const s2 = shouldSkipScheduledTarget(dir, 'c2c', 'U1');
    expect(s2.skip).toBe(true);
    expect(s2.reason).toContain('FRIEND_DEL');
  });
});
