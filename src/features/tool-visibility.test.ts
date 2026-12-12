/**
 * tool-visibility 的回归（2026-12-13 DSH 0.3.0-alpha.1 升级）
 *
 * 锁四件事：
 *   ① 0.2.2 线（有 resolve）继续判成 'when'，不受 0.3 新增 API 干扰；
 *   ② 0.3 线（有 include + AgentToolRegistry、没有 resolve）判成 'agent-registry'；
 *   ③ 更老的宿主（只有 register）判成 'mount-time' —— 既有兜底不能被改坏；
 *   ④ 拿不到 agent 时**不许**用 AgentToolRegistry（否则该 Agent 一个工具都看不见）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  beginAgentRegistryMount,
  canUseAgentRegistry,
  dropAgentToolRegistry,
  getAgentToolRegistry,
  isLatestAgentRegistryMount,
  ensureAgentToolRegistry,
  loadAgentToolRegistryCtor,
  peekAgentToolRegistryCtor,
  probeToolVisibility,
  resetAgentToolRegistryCtorCacheForTest,
  visibleToolNames,
  visibleToolNamesSyncFirst,
  type AgentToolRegistryLike,
} from './tool-visibility.js';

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

  it('enabled 抛错 ⇒ 按不可见处理（fail-closed，与扩展契约一致）并触发 onError', async () => {
    const errs: string[] = [];
    const defs = [
      { name: 'a', enabled: () => { throw new Error('boom'); } },
      { name: 'b', enabled: () => true },
    ];
    const names = await visibleToolNames(
      defs,
      (d) => (typeof d.enabled === 'function' ? (d.enabled as () => boolean)() : true),
      (d, err) => errs.push(`${d.name}:${err instanceof Error ? err.message : String(err)}`),
    );
    expect(names).toEqual(['b']);
    expect(errs).toEqual(['a:boom']);
  });

  it('onError 自身抛错不影响结果', async () => {
    const defs = [{ name: 'a', enabled: () => { throw new Error('x'); } }];
    const names = await visibleToolNames(
      defs,
      (d) => (d.enabled as () => boolean)(),
      () => { throw new Error('logger down'); },
    );
    expect(names).toEqual([]);
  });

  it('没有任何 def ⇒ 空数组', async () => {
    expect(await visibleToolNames([], () => true)).toEqual([]);
  });
});


describe('构造器探测（三轮审查：必须走 /pipeline）', () => {
  beforeEach(() => { resetAgentToolRegistryCtorCacheForTest(); });

  class FakeRegistry implements AgentToolRegistryLike {
    register(): () => void { return () => {}; }
    set(): void {}
  }

  it('优先请求 @deepseek-ai/dsh-tools/pipeline，命中即返回', async () => {
    const calls: string[] = [];
    const ctor = await loadAgentToolRegistryCtor(async (spec) => {
      calls.push(spec);
      if (spec === '@deepseek-ai/dsh-tools/pipeline') return { AgentToolRegistry: FakeRegistry };
      throw new Error('should not reach');
    });
    expect(ctor).toBe(FakeRegistry);
    expect(calls).toEqual(['@deepseek-ai/dsh-tools/pipeline']);
  });

  it('/pipeline 没有导出时回退主入口', async () => {
    const calls: string[] = [];
    const ctor = await loadAgentToolRegistryCtor(async (spec) => {
      calls.push(spec);
      if (spec === '@deepseek-ai/dsh-tools/pipeline') return {};
      return { AgentToolRegistry: FakeRegistry };
    });
    expect(ctor).toBe(FakeRegistry);
    expect(calls).toEqual(['@deepseek-ai/dsh-tools/pipeline', '@deepseek-ai/dsh-tools']);
  });

  it('两个入口都没有 ⇒ undefined', async () => {
    const ctor = await loadAgentToolRegistryCtor(async () => ({}));
    expect(ctor).toBeUndefined();
  });

  it('注入 importer 不污染缓存（peek 仍为 undefined）', async () => {
    await loadAgentToolRegistryCtor(async () => ({ AgentToolRegistry: FakeRegistry }));
    expect(peekAgentToolRegistryCtor()).toBeUndefined();
  });

  it('无参真实加载不抛错（0.2.2 上应为 undefined）', async () => {
    const ctor = await loadAgentToolRegistryCtor();
    expect(ctor === undefined || typeof ctor === 'function').toBe(true);
  });
});

describe('AgentToolRegistry 作用域缓存与释放', () => {
  class FakeRegistry implements AgentToolRegistryLike {
    register(): () => void { return () => {}; }
    set(): void {}
  }

  it('同一个 ctx 只建一次、只 include 一次', () => {
    const ctx = {};
    let includes = 0;
    const include = () => { includes += 1; return () => {}; };
    const a = ensureAgentToolRegistry(ctx, FakeRegistry, include);
    const b = ensureAgentToolRegistry(ctx, FakeRegistry, include);
    expect(a).toBe(b);
    expect(includes).toBe(1);
    dropAgentToolRegistry(ctx);
  });

  it('ctx 销毁时只清自己那份：旧 dispose 回调不误删重建的新 registry', () => {
    const handlers: Array<() => void> = [];
    const ctx = { on: (_ev: string, fn: () => void) => { handlers.push(fn); } };
    const include = () => () => {};
    const first = ensureAgentToolRegistry(ctx, FakeRegistry, include);
    dropAgentToolRegistry(ctx); // 外部先手动释放
    const second = ensureAgentToolRegistry(ctx, FakeRegistry, include); // 重建
    expect(second).not.toBe(first);
    handlers[0]?.(); // 旧作用域的 dispose 回调迟到触发
    // 身份校验生效：新 registry 还在（再取仍是同一个）
    expect(ensureAgentToolRegistry(ctx, FakeRegistry, include)).toBe(second);
    dropAgentToolRegistry(ctx);
  });
});


describe('并发挂载代次（兔子 Major：失败要清零、旧挂载不许覆盖）', () => {
  class FakeRegistry implements AgentToolRegistryLike {
    register(): () => void { return () => {}; }
    set(): void {}
  }

  it('后一次挂载让前一次的代次失效', () => {
    const ctx = {};
    const agent = { id: 'a' };
    ensureAgentToolRegistry(ctx, FakeRegistry, () => () => {});
    const g1 = beginAgentRegistryMount(ctx, agent);
    const g2 = beginAgentRegistryMount(ctx, agent);
    expect(isLatestAgentRegistryMount(ctx, agent, g1)).toBe(false);
    expect(isLatestAgentRegistryMount(ctx, agent, g2)).toBe(true);
    dropAgentToolRegistry(ctx);
  });

  it('没有 registry / 没有 agent 时代次 0 恒为最新（不误判）', () => {
    const ctx = {};
    expect(beginAgentRegistryMount(ctx, {})).toBe(0);
    expect(isLatestAgentRegistryMount(ctx, {}, 0)).toBe(true);
  });

  it('drop 之后 getAgentToolRegistry 为 undefined', () => {
    const ctx = {};
    ensureAgentToolRegistry(ctx, FakeRegistry, () => () => {});
    expect(getAgentToolRegistry(ctx)).toBeDefined();
    dropAgentToolRegistry(ctx);
    expect(getAgentToolRegistry(ctx)).toBeUndefined();
  });
});


describe('同步优先的可见名计算（0.3 第 1 步不抖工具表）', () => {
  it('全部同步 ⇒ 直接返回数组（调用方零 await）', () => {
    const defs = [{ name: 'a' }, { name: 'b', enabled: () => false }, { name: 'c' }];
    const r = visibleToolNamesSyncFirst(defs, (d) =>
      typeof d.enabled === 'function' ? (d.enabled as () => boolean)() : true,
    );
    expect(Array.isArray(r)).toBe(true);
    expect(r).toEqual(['a', 'c']);
  });

  it('出现 thenable ⇒ 转异步且语义一致', async () => {
    const defs = [{ name: 'a' }, { name: 'b', enabled: async () => true }, { name: 'c', enabled: () => false }];
    const r = visibleToolNamesSyncFirst(defs, (d) =>
      typeof d.enabled === 'function'
        ? (d.enabled as () => boolean | Promise<boolean>)()
        : true,
    );
    expect(Array.isArray(r)).toBe(false);
    expect(await (r as Promise<string[]>)).toEqual(['a', 'b']);
  });

  it('同步抛错 ⇒ fail-closed 且继续评估后面的项', () => {
    const errs: string[] = [];
    const defs = [{ name: 'a', enabled: () => { throw new Error('boom'); } }, { name: 'b' }];
    const r = visibleToolNamesSyncFirst(
      defs,
      (d) => (typeof d.enabled === 'function' ? (d.enabled as () => boolean)() : true),
      (d, e) => errs.push(`${d.name}:${e instanceof Error ? e.message : String(e)}`),
    );
    expect(r).toEqual(['b']);
    expect(errs).toEqual(['a:boom']);
  });

  it('异步项 reject ⇒ fail-closed', async () => {
    const defs = [{ name: 'a', enabled: async () => { throw new Error('x'); } }, { name: 'b', enabled: async () => true }];
    const r = visibleToolNamesSyncFirst(defs, (d) =>
      typeof d.enabled === 'function' ? (d.enabled as () => Promise<boolean>)() : true,
    );
    expect(await (r as Promise<string[]>)).toEqual(['b']);
  });
});


describe('终轮边界（兔子 + Gemini 五轮）', () => {
  it('返回对象读取 then getter 抛错 ⇒ 仅该项 fail-closed，不影响其余工具', () => {
    const errs: string[] = [];
    const evil = Object.defineProperty({}, 'then', {
      get() { throw new Error('bad then'); },
    });
    const defs = [{ name: 'a' }, { name: 'b' }];
    const r = visibleToolNamesSyncFirst(
      defs,
      (d) => (d.name === 'a' ? (evil as never) : true),
      (d, e) => errs.push(`${d.name}:${e instanceof Error ? e.message : String(e)}`),
    );
    expect(r).toEqual(['b']);
    expect(errs).toEqual(['a:bad then']);
  });

  it('canUseAgentRegistry 只接受对象（WeakMap 要求）', () => {
    const p = probeToolVisibility({ register() {}, include() {} }, true);
    expect(canUseAgentRegistry(p, { id: 'a' })).toBe(true);
    expect(canUseAgentRegistry(p, 'not-an-object')).toBe(false);
    expect(canUseAgentRegistry(p, 42)).toBe(false);
    expect(canUseAgentRegistry(p, null)).toBe(false);
    expect(canUseAgentRegistry(p, undefined)).toBe(false);
  });
});
