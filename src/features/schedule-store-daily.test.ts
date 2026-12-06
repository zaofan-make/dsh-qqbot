/**
 * 每日定时任务的回归测试（2026-12-06 · 审计 1.5）。
 *
 * 三个真 Bug：
 *   ① **当日已过的时刻会立刻触发**：下午建「每天 08:00」，`lastRunDate` 是空的，
 *      `due()` 的 `curMin >= target && lastRunDate !== ymd` 当场成立 ⇒ 刚建完就提醒一次。
 *   ② **越界时间被静默夹住**：`25:99` 在下游被 `Math.min` 夹成 23:59。
 *   ③ **`8:30` 与 `08:30` 判不了重**：去重直接比字符串。
 *
 * ⚠️ 时钟必须钉死（审查 M2）：原来用「此刻往前 5 分钟」构造目标时刻，在 23:58 / 23:59
 * 跑测试时会撞上「今天已经过了 + 今天再也不会到点」的必红窗口。`vi.useFakeTimers()` 之后
 * 整组用例与"什么时候跑"彻底无关。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureScheduleStore } from './schedule-store.js';

function fresh() {
  return configureScheduleStore(mkdtempSync(join(tmpdir(), 'qbsched-')));
}

const base = { scope: 'group', peerId: 'g-test', prompt: '该说话了' } as const;

/** 固定「2026-12-06 14:00」—— 下午两点，清晨与深夜两个边界都能稳定推演 */
const T0 = new Date(2026, 11, 6, 14, 0, 0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('schedule-store · 每日任务（审计 1.5）', () => {
  it('① 今天这个点已经过了：刚建完不能触发，次日才触发', () => {
    const s = fresh();
    const r = s.add({ ...base, kind: 'daily', atTime: '08:00' });   // 14:00 建 08:00
    expect(r.ok).toBe(true);

    // 修复前：这里会返回 1 条（刚建完就"到点"）
    expect(s.due(Date.now())).toHaveLength(0);

    // 当天之后任意时刻也不该触发（今天已经跑过了）
    expect(s.due(new Date(2026, 11, 6, 23, 59, 0).getTime())).toHaveLength(0);

    // 次日 08:00 必须触发
    expect(s.due(new Date(2026, 11, 7, 8, 0, 30).getTime()).map((j) => j.id)).toEqual([r.id]);
  });

  it('①b 还没到点：当天该点要触发', () => {
    const s = fresh();
    const r = s.add({ ...base, kind: 'daily', atTime: '20:00' });   // 14:00 建 20:00
    expect(r.ok).toBe(true);

    expect(s.due(Date.now())).toHaveLength(0);                     // 还没到
    expect(s.due(new Date(2026, 11, 6, 19, 59, 0).getTime())).toHaveLength(0);
    expect(s.due(new Date(2026, 11, 6, 20, 0, 30).getTime()).map((j) => j.id)).toEqual([r.id]);
  });

  it('② 越界时间要被拒，而不是被静默夹成 23:59', () => {
    const s = fresh();
    for (const bad of ['25:99', '24:00', '08:60', '12:60']) {
      const r = s.add({ ...base, kind: 'daily', atTime: bad });
      expect(r.ok, bad + ' 应该被拒').toBe(false);
      expect(String(r.error)).toContain('范围');
    }
  });

  it('③ `8:30` 与 `08:30` 视为同一条每日任务（已存成 08:30）', () => {
    const s = fresh();
    expect(s.add({ ...base, kind: 'daily', atTime: '8:30' }).ok).toBe(true);
    const dup = s.add({ ...base, kind: 'daily', atTime: '08:30' });
    expect(dup.ok).toBe(false);
    expect(String(dup.error)).toContain('已存在');
  });

  it('④ 午夜前建任务不会被当成"今天已经跑过"而永远不触发', () => {
    vi.setSystemTime(new Date(2026, 11, 6, 23, 50, 0));
    const s = fresh();
    const r = s.add({ ...base, kind: 'daily', atTime: '23:59' });
    expect(r.ok).toBe(true);
    expect(s.due(new Date(2026, 11, 6, 23, 59, 30).getTime()).map((j) => j.id)).toEqual([r.id]);
  });
});
