/**
 * `trim-watermark.ts` 的判据级测试（2026-12-05 · 反重力复审 Q6）。
 *
 * ⚠️ 这是**判据级**测试，不是端到端 —— 端到端要构造完整 session 图
 * （`surface.nodes` / `eventAt` / `append` / compaction 事件配对），成本和收益不成比例。
 * 它能保证的是：这条判据本身不会被"顺手简化"掉，且两套调用方的语义差异有据可查。
 * 真正的端到端保护靠 `contextless-trim.ts` 里调用点的注释 + 这段测试的说明。
 */
import { describe, expect, it } from 'vitest';
import { booksTrimWatermark } from './trim-watermark.js';

describe('trim 水位记账判据', () => {
  it('AI 主动压缩（不传 opts / 不带 allowRepeat）要记账', () => {
    expect(booksTrimWatermark()).toBe(true);
    expect(booksTrimWatermark({})).toBe(true);
    expect(booksTrimWatermark({ allowRepeat: false })).toBe(true);
    expect(booksTrimWatermark({ allowRepeat: undefined })).toBe(true);
  });

  it('分段压缩（allowRepeat: true）不记账 —— 否则会挡住自己后面的段，并让 AI 的 keep 请求永久判「没有新历史」', () => {
    expect(booksTrimWatermark({ allowRepeat: true })).toBe(false);
  });
});
