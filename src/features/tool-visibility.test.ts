/**
 * tool-visibility 的回归（2026-12-13 DSH 0.3.0-alpha.1 升级）
 *
 * 锁四件事：
 *   ① 0.2.2 线（有 resolve）继续判成 'when'，不受 0.3 新增 API 干扰；
 *   ② 0.3 线（有 include + AgentToolRegistry、没有 resolve）判成 'agent-registry'；
 *   ③ 更老的宿主（只有 register）判成 'mount-time' —— 既有兜底不能被改坏；
 *   ④ 拿不到 agent 时**不许**用 AgentToolRegistry（否则该 Agent 一个工具都看不见）。
 */
import { describe, expect, it } from 'vitest';
import { canUseAgentRegistry, probeToolVisibility, visibleToolNames } from './tool-visibility.js';

describe('宿主工具可见性能力探测', () => {
  it('0.2.2 线：有 resolve ⇒ when（步骤级）', () => {
    const p = probeToolVisibility({ register() {}, resolve() {}, include() {} }, true);
    expect(p.mode).toBe('when');
    expect(p.hasWhen).toBe(true);
  });

  it('0.3 线：有 include + AgentToolRegistry、无 resolve ⇒ agent-registry', () => {
    const p = probeToolVisibility({ register() {}, include() {} }, true);
    expect(p.mode).toBe('agent-registry');
    expect(p.hasWhen).toBe(false);
    expect(p.hasAgentRegistry).toBe(true);
  });

  it('老宿主：只有 register ⇒ mount-time（既有兜底不变）', () => {
    const p = probeToolVisibility({ register() {} }, false);
    expect(p.mode).toBe('mount-time');
    expect(p.hasWhen).toBe(false);
    expect(p.hasAgentRegistry).toBe(false);
  });

  it('有 include 但运行时拿不到 AgentToolRegistry ⇒ 仍回落 mount-time', () => {
    const p = probeToolVisibility({ register() {}, include() {} }, false);
    expect(p.mode).toBe('mount-time');
  });

  it('ctx.tools 缺失时不抛错，判 mount-time', () => {
    expect(probeToolVisibility(undefined, true).mode).toBe('mount-time');
    expect(probeToolVisibility(undefined, true).hasRegister).toBe(false);
  });
});

describe('AgentToolRegistry 的启用条件', () => {
  it('有 agent 才允许用', () => {
    const p = probeToolVisibility({ register() {}, include() {} }, true);
    expect(canUseAgentRegistry(p, { id: 'a' })).toBe(true);
    expect(canUseAgentRegistry(p, undefined)).toBe(false);
    expect(canUseAgentRegistry(p, null)).toBe(false);
  });

  it('when 模式下不走 AgentToolRegistry（两版优先级不能颠倒）', () => {
    const p = probeToolVisibility({ register() {}, resolve() {}, include() {} }, true);
    expect(canUseAgentRegistry(p, { id: 'a' })).toBe(false);
  });
});

describe('可见工具名计算', () => {
  it('按 enabled 过滤且保持原顺序', async () => {
    const defs = [{ name: 'a' }, { name: 'b', enabled: () => false }, { name: 'c' }];
    const names = await visibleToolNames(defs, async (d) =>
      typeof d.enabled === 'function' ? (d.enabled as () => boolean)() : true,
    );
    expect(names).toEqual(['a', 'c']);
  });

  it('enabled 抛错 ⇒ 按可见处理（宁可见不可炸）', async () => {
    const defs = [{ name: 'a', enabled: () => { throw new Error('boom'); } }];
    const names = await visibleToolNames(defs, (d) => {
      if (typeof d.enabled === 'function') (d.enabled as () => boolean)();
      return true;
    });
    expect(names).toEqual(['a']);
  });

  it('没有任何 def ⇒ 空数组', async () => {
    expect(await visibleToolNames([], () => true)).toEqual([]);
  });
});
