/**
 * 每日定时任务的回归测试（2026-12-06 · 审计 1.5）。
 *
 * 三个真 Bug：
 *   ① **当日已过的时刻会立刻触发**：下午建「每天 08:00」，`lastRunDate` 是空的，
 *      `due()` 的 `curMin >= target && lastRunDate !== ymd` 当场成立 ⇒ 刚建完就提醒一次。
 *      和 `nextFireAt()` 展示的"明天"自相矛盾。
 *   ② **越界时间被静默夹住**：`25:99` 在下游被 `Math.min` 夹成 23:59，用户以为设的是别的点。
 *   ③ **`8:30` 与 `08:30` 判不了重**：去重直接比字符串，同一时刻能建两条。
 *
 * 测试不依赖"跑测试时是几点"：目标时刻取「此刻往前 5 分钟、不跨天」，
 * 这样 `curMin >= target` 恒成立，①的两个分支都能稳定复现。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureScheduleStore } from './schedule-store.js';

function fresh() {
  return configureScheduleStore(mkdtempSync(join(tmpdir(), 'qbsched-')));
}

/** 「此刻往前 5 分钟」的 HH:MM（不跨天：最小是 00:00） */
function justPastHHMM(): { hhmm: string; minutes: number } {
  const d = new Date();
  const minutes = Math.max(0, d.getHours() * 60 + d.getMinutes() - 5);
  const hhmm = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  return { hhmm, minutes };
}

const base = { scope: 'group', peerId: 'g-test', prompt: '该说话了' } as const;

describe('schedule-store · 每日任务（审计 1.5）', () => {
  it('① 今天这个点已经过了，刚建完不能立刻触发；次日才触发', () => {
    const s = fresh();
    const { hhmm, minutes } = justPastHHMM();
    const r = s.add({ ...base, kind: 'daily', atTime: hhmm });
    expect(r.ok).toBe(true);

    // 修复前：这里会返回 1 条（刚建完就"到点"）
    expect(s.due(Date.now())).toHaveLength(0);

    // 次日同一时刻必须触发
    const t = new Date();
    t.setDate(t.getDate() + 1);
    const atNext = new Date(
      t.getFullYear(), t.getMonth(), t.getDate(),
      Math.floor(minutes / 60), minutes % 60, 30,
    ).getTime();
    expect(s.due(atNext).map((j) => j.id)).toEqual([r.id]);
  });

  it('①b 还没到点的每日任务，当天该点要触发', () => {
    const s = fresh();
    const d = new Date();
    const target = Math.min(23 * 60 + 58, d.getHours() * 60 + d.getMinutes() + 1);
    const hhmm = `${String(Math.floor(target / 60)).padStart(2, '0')}:${String(target % 60).padStart(2, '0')}`;
    const r = s.add({ ...base, kind: 'daily', atTime: hhmm });
    expect(r.ok).toBe(true);
    expect(s.due(Date.now())).toHaveLength(0);          // 还没到

    const atTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(target / 60), target % 60, 30).getTime();
    expect(s.due(atTarget).map((j) => j.id)).toEqual([r.id]);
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
});
