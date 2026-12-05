/**
 * `text_wait`（原 `text_break`）的停顿参数夹紧 —— 回归测试。
 *
 * 为什么要钉这一条（2026-12-05，issue #122 同期改造）：
 *   `text_wait` 是**会真的 sleep 的工具**，模型给的毫秒数不可信：
 *   `0` 等于没停顿（拆条失效）、`60000` 会把整个回合拖住（用户以为卡死）、
 *   `undefined` / `"abc"` 这类脏输入不能变成 NaN 传进 setTimeout（会立刻 resolve，等于 0ms）。
 *   所以夹紧规则必须是确定的：默认 800，范围 [200, 5000]，整数。
 */
import { describe, expect, it } from 'vitest';
import { clampTextWaitMs } from './features/text-wait.js';

describe('clampTextWaitMs — 停顿毫秒数夹紧', () => {
  it('正常值原样返回', () => {
    expect(clampTextWaitMs(600)).toBe(600);
    expect(clampTextWaitMs(1500)).toBe(1500);
    expect(clampTextWaitMs(5000)).toBe(5000);
    expect(clampTextWaitMs(200)).toBe(200);
  });

  it('0 / 负数 / 过小 ⇒ 夹到下限 200（不能等于"没停顿"）', () => {
    expect(clampTextWaitMs(0)).toBe(200);
    expect(clampTextWaitMs(-1)).toBe(200);
    expect(clampTextWaitMs(1.9)).toBe(200);
  });

  it('过大 ⇒ 夹到上限 5000（不能把回合拖死）', () => {
    expect(clampTextWaitMs(6000)).toBe(5000);
    expect(clampTextWaitMs(60_000)).toBe(5000);
    expect(clampTextWaitMs(Number.MAX_SAFE_INTEGER)).toBe(5000);
  });

  it('非数字 / 空值 / 空白串 / NaN / Infinity ⇒ 默认 800', () => {
    expect(clampTextWaitMs(undefined)).toBe(800);
    expect(clampTextWaitMs(null)).toBe(800);
    expect(clampTextWaitMs('')).toBe(800);
    // ⚠️ 2026-12-05（外部审查）：纯空白串也要走默认 —— `Number('   ')` 是 0，
    //    不单独挡就会落到下限 200，语义上却是"没给"。
    expect(clampTextWaitMs('   ')).toBe(800);
    expect(clampTextWaitMs('abc')).toBe(800);
    expect(clampTextWaitMs(Number.NaN)).toBe(800);
    expect(clampTextWaitMs(Number.POSITIVE_INFINITY)).toBe(800);
  });

  it('数字字符串按数字处理 —— 纯函数契约（生产路径到不了这一支）', () => {
    // ⚠️ 宿主在 execute 之前按 `type: 'number'` 校验（`typeof value === 'number'`），
    //    模型写成 `"1200"` 会在进 execute 前被判 INVALID_ARGS。这里断言的只是
    //    "这个纯函数对字符串是确定的"，别据此推断生产行为。
    expect(clampTextWaitMs('1200')).toBe(1200);
    expect(clampTextWaitMs(' 900 ')).toBe(900);
  });
});
