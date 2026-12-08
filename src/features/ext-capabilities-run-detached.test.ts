/**
 * ext-capabilities.runDetached 的契约回归（2026-12-08）
 *
 * 锁三件事：
 *  ① 能力**存在**（扩展可以探测到 `typeof caps.runDetached === 'function'`）；
 *  ② 空任务直接拒（不让调用方白跑一次）；
 *  ③ 宿主**没接**这能力时返回 `{ok:false, reason:'unsupported'}`，
 *    而不是抛错 —— 扩展必须能安全回落到 `wakeTo`。
 *
 * 为什么这三条重要（设计动机见 ext-capabilities.ts 里 runDetached 的注释）：
 *   `wakeTo()` 会让 agent 在**群聊会话**里跑一个新回合，
 *   于是定时任务（日记/群史/自主维护）一唤醒，群友发消息就要排队等它跑完。
 *   `runDetached` 是给这类"后台任务"准备的出口 —— 它不占会话。
 *
 *   本版本只立契约（真实现要接 dsh-subagent，留后续 PR），
 *   所以这里重点断言**降级行为**：拿不到就不崩、明确说 unsupported。
 */
import { describe, expect, it } from 'vitest';
import { makeExtCaps } from './ext-capabilities.js';
import type { Logger } from '../types.js';

function makeLogger(): Logger {
  const noop = () => {};
  return { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;
}

/** 造一个最小可用的 caps（不依赖真宿主）。 */
function makeCaps() {
  return makeExtCaps({
    logger: makeLogger(),
    selfName: 'test-ext.mjs',
    kind: 'hooks',
  });
}

describe('caps.runDetached 契约', () => {
  it('能力存在且是函数（扩展可探测）', () => {
    const caps = makeCaps();
    expect(typeof caps.runDetached).toBe('function');
  });

  it('空任务直接拒绝，不白跑', async () => {
    const caps = makeCaps();
    const r = await caps.runDetached!({ task: '   ' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('empty-task');
  });

  it('宿主未接该能力时返回 unsupported（绝不抛错，便于回落 wakeTo）', async () => {
    const caps = makeCaps();
    const r = await caps.runDetached!({ task: '写今天的日记', label: '日记' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('unsupported');
    // 关键：不能有 text（调用方据此判断"有没有拿到东西"）
    expect(r.text).toBeUndefined();
  });
});
