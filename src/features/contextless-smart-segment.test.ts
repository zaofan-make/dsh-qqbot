/**
 * 「智能判断」与「分段压缩」**可以同时开** —— 回归测试（2026-12-05 主人定）。
 *
 * 背景：PR #123 修「全局 contextlessSmart 被会话默认值遮蔽」时，顺手在读取侧加了
 * `if (rec.segment === true) return false` / `if (s.smart === true) return false` 做互斥。
 * 但面板文案写的是「下面两项可以同时开（做的是不同的事）；与上面的『按条数保留』互斥」：
 *   · 智能判断 = 决定历史怎么筛（结束了就压缩/丢弃）；
 *   · 分段压缩 = 只压「上回合结束 → 本回合开始」那一段，更早的一个字不动。
 * 两者叠起来才最省 token，所以互斥是**回归**，不是修复。
 *
 * 这里钉住四条：
 *   ① 两个都显式开 ⇒ 两个都 true；
 *   ② 只开 segment、全局 smart=true ⇒ smart 走继承（true）、segment 也 true；
 *   ③ 显式 smart:false ⇒ 不再继承全局；
 *   ④ 只有 segment、全局 false ⇒ smart false、segment true。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  initContextlessStore,
  setContextless,
  clearContextless,
  contextlessSmartOf,
  contextlessSegmentOf,
} from './contextless-store.js';

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'qbctx-'));
  initContextlessStore(dir);
});
afterEach(() => {
  // 每个用例清掉自己的 key，避免相互污染
  for (const k of ['g1', 'g2', 'g3', 'g4']) { try { clearContextless(k); } catch { /* ignore */ } }
});
process.on('exit', () => { if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } } });

describe('contextless: 智能判断 × 分段压缩', () => {
  it('① 两个都显式开 ⇒ 两个都生效（不是互斥）', () => {
    setContextless('g1', { enabled: true, smart: true, segment: true, segmentKeep: 3 });
    expect(contextlessSmartOf('g1', false)).toBe(true);
    expect(contextlessSegmentOf('g1')).toBe(true);
  });

  it('② 只开 segment + 全局 smart=true ⇒ smart 继承为 true，segment 也是 true', () => {
    setContextless('g2', { enabled: true, segment: true, segmentKeep: 3 });
    expect(contextlessSmartOf('g2', true)).toBe(true);
    expect(contextlessSegmentOf('g2')).toBe(true);
  });

  it('③ 显式 smart:false ⇒ 不再继承全局 true', () => {
    setContextless('g3', { enabled: true, smart: false });
    expect(contextlessSmartOf('g3', true)).toBe(false);
  });

  it('④ 只有 segment + 全局 false ⇒ smart false、segment true', () => {
    setContextless('g4', { enabled: true, segment: true });
    expect(contextlessSmartOf('g4', false)).toBe(false);
    expect(contextlessSegmentOf('g4')).toBe(true);
  });
});
