/**
 * 4.2 验收：`debounceLayer` 的清理登记**必须真的生效**。
 *
 * 回归背景（PR #134 第一版被审查抓到的阻断级 Bug）：
 *   `onDispose?.(...)` 被写在了 `return async (ctx, next) => {...}` **之后** ——
 *   JS 里 `return` 后面的语句永远不执行，所以整段清理是**死代码**：
 *     · `INJECTORS` 每建一次实例就多一个注入器（热重建越叠越多，旧实例还会往旧 manager 塞消息）
 *     · 窗口 timer 不会被清（`unref` 只保证不吊住进程，到期照样调旧 flush）
 *
 * 这个测试专门盯"登记有没有发生" —— 只要有人把它挪回 return 之后，这里立刻红。
 */
import { describe, expect, it, vi } from 'vitest';
import { debounceLayer, __injectorCountForTest } from './debounce.js';

/** 最小 config：只要能构造出层就行（本测试不跑中间件） */
function createConfig(): never {
  return {
    appId: 'test-app',
    appSecret: 'test-secret',
    cwd: process.cwd(),
    behavior: {},
  } as never;
}

/** 最小 manager：本测试只关心 INJECTORS 计数，不碰 manager 内部 */
function createManager(): never {
  return {} as never;
}

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

describe('4.2 debounceLayer 清理登记', () => {
  it('构造后应登记 1 个注入器，清理后归零', () => {
    const before = __injectorCountForTest();
    const disposers: Array<() => void> = [];

    // 构造一次（等价于一次网关启动）
    debounceLayer(createConfig(), createManager(), logger, new Map(), (fn) => {
      disposers.push(fn);
    });

    // ★ 核心断言①：登记确实发生了（第一版死代码时这里是 0）
    expect(disposers.length).toBe(1);
    expect(__injectorCountForTest()).toBe(before + 1);

    // 执行清理（等价于网关 dispose）
    disposers[0]?.();

    // ★ 核心断言②：注入器被按引用摘掉，计数回到原值
    expect(__injectorCountForTest()).toBe(before);
  });

  it('清理重复调用是幂等的（不会多摘别人的注入器）', () => {
    const before = __injectorCountForTest();
    const disposers: Array<() => void> = [];

    debounceLayer(createConfig(), createManager(), logger, new Map(), (fn) => {
      disposers.push(fn);
    });
    // 再造一个（模拟热重建后的新实例）
    debounceLayer(createConfig(), createManager(), logger, new Map(), (fn) => {
      disposers.push(fn);
    });
    expect(__injectorCountForTest()).toBe(before + 2);

    // 只清第一个
    disposers[0]?.();
    expect(__injectorCountForTest()).toBe(before + 1);

    // 再调一次第一个（幂等：disposed 标志挡住，不会把第二个也摘了）
    disposers[0]?.();
    expect(__injectorCountForTest()).toBe(before + 1);

    // 清第二个
    disposers[1]?.();
    expect(__injectorCountForTest()).toBe(before);
  });

  it('不传 onDispose 时不报错（可选参数兼容旧调用方）', () => {
    const before = __injectorCountForTest();
    // 老调用方式（4 个参数）—— 不能抛
    expect(() => debounceLayer(createConfig(), createManager(), logger, new Map())).not.toThrow();
    // 注入器照常登记（只是没人清 —— 这是旧行为，由网关 dispose 兜底不了，但至少不崩）
    expect(__injectorCountForTest()).toBe(before + 1);
  });

  it('忙回合插话成功（interject）时调用 ingressClaim.commit() 落盘去重', async () => {
    vi.useFakeTimers();
    const disposers: Array<() => void> = [];
    try {
      const inject = vi.fn().mockReturnValue(true);
      const busyRec = {
        sessionId: 's-busy',
        turnActive: true,
        turnStartedAt: Date.now(),
        agent: { inject },
      };
      const manager = {
        findByPeer: vi.fn().mockReturnValue(busyRec),
      } as never;
      const cfg = {
        appId: 'test-app',
        appSecret: 'test-secret',
        cwd: process.cwd(),
        behavior: {
          debounce: { enabled: true, silenceSec: 1, maxMsgs: 1, busySendMode: 'interject' },
        },
      } as never;
      const mw = debounceLayer(cfg, manager, logger, new Map(), (fn) => disposers.push(fn));

      const claim = { take: vi.fn(), commit: vi.fn(), release: vi.fn() };
      await mw(
        {
          message: {
            kind: 'c2c',
            messageId: 'm-interject-1',
            senderId: 'user-1',
            content: '插话测试',
            timestamp: new Date().toISOString(),
          },
          state: { __ingressClaim: claim },
        } as never,
        async () => {},
      );
      await vi.advanceTimersByTimeAsync(100);

      expect(claim.take).toHaveBeenCalledTimes(1);
      expect(inject).toHaveBeenCalledTimes(1);
      expect(claim.commit).toHaveBeenCalledTimes(1);
      expect(claim.release).not.toHaveBeenCalled();
    } finally {
      for (const d of disposers) d();
      vi.useRealTimers();
    }
  });

  it('handleInbound 因 getOrCreate 失败产生可重试错误时，释放 ingressClaim 而非 commit', async () => {
    vi.useFakeTimers();
    const disposers: Array<() => void> = [];
    try {
      const manager = {
        findByPeer: vi.fn().mockReturnValue(undefined),
        getOrCreate: vi.fn().mockRejectedValue(new Error('transient session init failure')),
      } as never;
      const cfg = {
        appId: 'test-app',
        appSecret: 'test-secret',
        cwd: process.cwd(),
        behavior: {
          debounce: { enabled: true, silenceSec: 1, maxMsgs: 1 },
        },
      } as never;
      const mw = debounceLayer(cfg, manager, logger, new Map(), (fn) => disposers.push(fn));

      const claim = { take: vi.fn(), commit: vi.fn(), release: vi.fn() };
      await mw(
        {
          message: {
            kind: 'c2c',
            messageId: 'm-retry-1',
            senderId: 'user-2',
            content: '重试测试',
            timestamp: new Date().toISOString(),
          },
          state: { __ingressClaim: claim },
        } as never,
        async () => {},
      );
      await vi.advanceTimersByTimeAsync(100);

      expect(claim.take).toHaveBeenCalledTimes(1);
      expect(claim.release).toHaveBeenCalledTimes(1);
      expect(claim.commit).not.toHaveBeenCalled();
    } finally {
      for (const d of disposers) d();
      vi.useRealTimers();
    }
  });
});
