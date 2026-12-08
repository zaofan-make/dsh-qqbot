import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdleEvictor } from './idle-evictor.js';
import type { SessionRecord } from './types.js';

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('IdleEvictor lifecycle', () => {
  it('continues sweeping idle sessions while preserving recently active sessions', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const idle = { lastActivity: Date.now() - 90_001 } as SessionRecord;
    const active = { lastActivity: Date.now() } as SessionRecord;
    const sessions = new Map([['idle', idle], ['active', active]]);
    const onEvict = vi.fn((key: string) => { sessions.delete(key); });
    const evictor = new IdleEvictor(sessions, 90_000, onEvict);
    try {
      vi.advanceTimersByTime(60_000);
      expect(onEvict).toHaveBeenCalledExactlyOnceWith('idle', idle);
      expect(sessions.has('active')).toBe(true);

      active.lastActivity = Date.now();
      vi.advanceTimersByTime(60_000);
      expect(onEvict).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(60_000);
      expect(onEvict).toHaveBeenLastCalledWith('active', active);
      expect(sessions.size).toBe(0);
    } finally {
      evictor.dispose();
    }
  });

  it('stops sweeping on disposal and allows repeated disposal', () => {
    vi.useFakeTimers();
    const sessions = new Map([['idle', { lastActivity: 0 } as SessionRecord]]);
    const onEvict = vi.fn();
    const evictor = new IdleEvictor(sessions, 1, onEvict);
    expect(vi.getTimerCount()).toBe(1);
    evictor.dispose();
    evictor.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120_000);
    expect(onEvict).not.toHaveBeenCalled();
  });

  it.each([0, -1])('timeout 为 %s 时绝不清洗会话（定时器常驻但空转）', (timeoutMs) => {
    vi.useFakeTimers();
    const onEvict = vi.fn();
    // ★ 2026-12-08 契约变更（CodeRabbit Major 要求「面板改完要就地生效」）：
    //   定时器改成**总是起**（每分钟空转一次，开销可忽略），由 check() 每轮读值决定干不干活。
    //   以前是「timeout<=0 就不起定时器」—— 那样启动时关着、面板后来打开**就永远起不来**，
    //   反过来启动开着、面板关掉也停不掉，两种情况都得重启宿主。
    //   所以这里断言从「不起定时器」改成「定时器在、但一条都不回收」。
    const sessions = new Map([['k', { lastActivity: 0 } as never]]);
    const evictor = new IdleEvictor(sessions, timeoutMs, onEvict);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(120_000);
    expect(onEvict).not.toHaveBeenCalled();
    evictor.dispose();
  });

  it('长工具跑 35 分钟、期间零事件，也不会被回收（默认配置）', () => {
    // ★ 2026-12-08（CodeRabbit Major）：`tool/call` 只在**开跑时**刷一次 turnProgressAt。
    //   一个老老实实跑 35 分钟、中间一个事件都没有的工具，如果只靠 isTurnStale（20 分钟）判，
    //   第 21 分钟就会被 agent.cancel 掉 —— 用户看到"任务半路没了"。
    //   保护窗口取 max(timeoutMs*4, TURN_STALE_MS) = max(120min, 20min) = 120min。
    vi.useFakeTimers();
    const onEvict = vi.fn();
    const now = Date.now();
    const sessions = new Map([['k', {
      lastActivity: now - 35 * 60_000,
      turnActive: true,
      turnActiveAt: now - 35 * 60_000,
      turnProgressAt: now - 35 * 60_000,   // 35 分钟零进展
    } as never]]);
    const evictor = new IdleEvictor(sessions, 30 * 60_000, onEvict);
    evictor.check();
    expect(onEvict).not.toHaveBeenCalled();
    evictor.dispose();
  });

  it('回合真的卡死（超过 4 倍超时仍 active）才回收', () => {
    vi.useFakeTimers();
    const onEvict = vi.fn();
    const now = Date.now();
    const sessions = new Map([['k', {
      lastActivity: now - 200 * 60_000,           // 200 分钟没动静
      turnActive: true,
      turnActiveAt: now - 200 * 60_000,
      turnProgressAt: now - 200 * 60_000,
    } as never]]);
    const evictor = new IdleEvictor(sessions, 30 * 60_000, onEvict);
    evictor.check();
    expect(onEvict).toHaveBeenCalledTimes(1);
    evictor.dispose();
  });

  it('面板把回收调到 1 分钟，长工具仍靠 20 分钟档位兜住', () => {
    vi.useFakeTimers();
    const onEvict = vi.fn();
    const now = Date.now();
    const sessions = new Map([['k', {
      lastActivity: now - 35 * 60_000,
      turnActive: true,
      turnActiveAt: now - 35 * 60_000,
      turnProgressAt: now - 35 * 60_000,
    } as never]]);
    const evictor = new IdleEvictor(sessions, 1 * 60_000, onEvict);   // 面板设 1 分钟
    // 下限固定 60 分钟兜底 ⇒ 35 分钟的长工具**不该**被回收
    evictor.check();
    expect(onEvict).not.toHaveBeenCalled();
    evictor.dispose();
  });

  it('allows Node to exit naturally with an undisposed compiled evictor', () => {
    // Exercise the build users install, with real Node timers and no process.exit().
    const moduleUrl = new URL('../../dist/session/idle-evictor.js', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { IdleEvictor } from ${JSON.stringify(moduleUrl)};
      new IdleEvictor(new Map(), 30 * 60_000, () => {});
      console.log('initialized');
    `], { encoding: 'utf8', timeout: 3_000 });
    expect(result.stdout.trim()).toBe('initialized');
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
  }, 10_000);
});
