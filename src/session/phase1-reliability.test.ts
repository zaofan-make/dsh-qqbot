import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SessionManager } from './session-manager.js';
import { SessionLifecycleGate } from './lifecycle-gate.js';
import type { DshAgent, DshAgentHandle, DshAgentRegistry } from './types.js';
import { StartupHoldGate } from '../shared/startup-gate.js';
import { deriveSessionIdFromKey } from '../shared/utils.js';
import { installOfficialImBridge } from '../im-bridge/hook.js';
import { isDisposedTurnEnd } from '../transport/events.js';
import { createOutboundHandler } from '../transport/outbound.js';
import { CommandReceiptStore, clearCommandReceiptStoresForTest } from '../commands/command-receipts.js';
import { newCommand, resetCommand } from '../commands/session.js';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function makeFakeAgent(id: string): DshAgent {
  return {
    id,
    ctx: undefined as unknown as DshAgent['ctx'],
    session: { id } as unknown as DshAgent['session'],
    cancel: vi.fn(),
    followup: vi.fn(),
    inject: vi.fn(),
    whenIdle: async () => {},
  };
}

describe('Phase 1 (2.0.2) 官方 IM 会话可靠性模式回归', () => {
  it('模式 1：借用 Web 活 Agent（adopted）在闲置回收与 disposeAll 不误杀外部会话，外部关闭后自动重建', async () => {
    vi.useFakeTimers();
    mkdirSync('.tmp', { recursive: true });
    const root = mkdtempSync(resolve('.tmp/phase1-adopted-'));
    try {
      let webLive: DshAgent | undefined;
      const createMock = vi.fn(async ({ sessionId }: { sessionId: string }) => {
        const agent = makeFakeAgent(sessionId);
        return { agent, dispose: vi.fn(async () => {}) } as DshAgentHandle;
      });
      const ctx = { get: () => undefined } as never;
      const agents: DshAgentRegistry = {
        get: (sid) => (webLive && webLive.id === sid ? webLive : undefined),
        resume: async () => { throw new Error('no stored session'); },
        create: createMock,
      };
      const manager = new SessionManager(
        ctx,
        agents,
        {
          appId: 'bot-adopt',
          cwd: root,
          dataRoot: root,
          sessionIdleTimeout: 1000,
          provider: 'test',
          model: 'm1',
        } as never,
        makeLogger(),
      );

      // 预先计算将要复用的 sessionId，并模拟 Web 端已打开该活 Agent
      const targetSid = deriveSessionIdFromKey('qqbot:bot-adopt:c2c:u1');
      webLive = makeFakeAgent(targetSid);

      const rec1 = await manager.getOrCreate('c2c', 'u1', 'u1', { scope: 'c2c', targetId: 'u1' });
      expect(rec1.adopted).toBe(true);
      expect(rec1.agent).toBe(webLive);
      expect(createMock).not.toHaveBeenCalled();

      // 1. 闲置回收（IdleEvictor 巡检间隔 60s）：只摘除本地记录，绝不对 Web 活 Agent 调 cancel()
      await vi.advanceTimersByTimeAsync(65_000);
      expect(manager.getSessionRecord('c2c', 'u1')).toBeUndefined();
      expect(webLive.cancel).not.toHaveBeenCalled();

      // 2. 再次借用后，模拟 Web 端主动关闭该 Agent → 下次 getOrCreate 检测到僵尸记录并干净重建
      const rec2 = await manager.getOrCreate('c2c', 'u1', 'u1', { scope: 'c2c', targetId: 'u1' });
      expect(rec2.adopted).toBe(true);
      webLive = undefined;
      const rec3 = await manager.getOrCreate('c2c', 'u1', 'u1', { scope: 'c2c', targetId: 'u1' });
      expect(rec3.adopted).toBe(false);
      expect(createMock).toHaveBeenCalledTimes(1);

      // 3. 插件卸载 disposeAll：对 adopted 记录绝不 cancel，对自有记录正常 cancel
      const sid2 = deriveSessionIdFromKey('qqbot:bot-adopt:group:g2');
      const webGroup = makeFakeAgent(sid2);
      webLive = webGroup;
      const gRec = await manager.getOrCreate('group', 'g2', 'u2', { scope: 'group', targetId: 'g2' });
      expect(gRec.adopted).toBe(true);
      await manager.disposeAll();
      expect(webGroup.cancel).not.toHaveBeenCalled();
      expect(rec3.agent.cancel).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('模式 2：SessionLifecycleGate 推进代次、退役旧 sessionId（有界淘汰）且短临界区无重入死锁', async () => {
    const gate = new SessionLifecycleGate({ maxRetired: 50 });
    expect(gate.getResetGen('k1')).toBe(0);
    expect(gate.isCurrent('k1', 0, 's-1')).toBe(true);

    const g1 = gate.bumpResetGen('k1', 's-1');
    expect(g1).toBe(1);
    expect(gate.isRetired('s-1')).toBe(true);
    expect(gate.isCurrent('k1', 0, 's-1')).toBe(false);
    expect(gate.isCurrent('k1', 1, 's-1')).toBe(false);
    expect(gate.isCurrent('k1', 1, 's-2')).toBe(true);

    // 超过 maxRetired 时淘汰最早退役项，防无界增长
    for (let i = 0; i < 60; i += 1) gate.retireSessionId(`old-${i}`);
    expect(gate.isRetired('s-1')).toBe(false);
    expect(gate.isRetired('old-59')).toBe(true);

    // 短临界区按 key 串行化
    const order: string[] = [];
    await Promise.all([
      gate.withMutationLock('k1', async () => {
        order.push('a-start');
        await new Promise((r) => setTimeout(r, 10));
        order.push('a-end');
      }),
      gate.withMutationLock('k1', async () => {
        order.push('b-start');
        order.push('b-end');
      }),
    ]);
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });

  it('模式 3：StartupHoldGate 暂存启动期普通消息、超限淘汰、卸载清空，且 im/button 交互回调绝不被拦截', async () => {
    // 1. 单元测试 StartupHoldGate 队列上限与 dispose 释放
    const warnings: string[] = [];
    const gate = new StartupHoldGate({ maxQueued: 2, maxWaitMs: 5000, onWarn: (m) => warnings.push(m) });
    gate.hold();
    const w1 = gate.waitForRelease();
    const w2 = gate.waitForRelease();
    const w3 = gate.waitForRelease();
    expect(await w1).toBe('overflow');
    expect(warnings.length).toBe(1);
    gate.dispose();
    expect(await w2).toBe('disposed');
    expect(await w3).toBe('disposed');

    // 2. 端到端验证 im-bridge/hook.ts：loader.await() 未完成时 im/message 等待放行，im/button 秒回 Toast
    mkdirSync('.tmp', { recursive: true });
    const rootDir = mkdtempSync(resolve('.tmp/phase1-gate-'));
    try {
      let releaseLoader!: () => void;
      const loaderPromise = new Promise<void>((r) => { releaseLoader = r; });
      const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
      const rootCtx = {
        get: (name: string) => {
          if (name === 'loader') return { await: () => loaderPromise };
          return undefined;
        },
        on: (ev: string, fn: (...args: unknown[]) => unknown) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
          return () => {
            const cur = listeners.get(ev);
            if (cur) listeners.set(ev, cur.filter((x) => x !== fn));
          };
        },
      };
      const agents: DshAgentRegistry = {
        get: () => undefined,
        resume: async () => { throw new Error('none'); },
        create: vi.fn(async ({ sessionId }) => ({
          agent: makeFakeAgent(sessionId),
          dispose: async () => {},
        })),
      };
      const bridge = installOfficialImBridge(
        rootCtx as never,
        agents,
        {
          appId: 'lark-gate',
          cwd: rootDir,
          dataRoot: rootDir,
          officialImClaims: ['lark:cli_gate'],
          requireMention: false,
          behavior: {},
          debounce: { enabled: false },
        } as never,
        makeLogger(),
        { ownedByInstance: true, claimsOverride: ['lark:cli_gate'], holdUntilLoaderSettled: true },
      );

      // 按钮回调在启动 hold 期间立刻返回 Toast，绝不等待 loaderPromise
      const respond = vi.fn();
      const btnListeners = listeners.get('im/button') ?? [];
      expect(btnListeners.length).toBeGreaterThan(0);
      btnListeners[0]!({
        id: 'qqbot:btn:any',
        chat: { key: 'lark:cli_gate|oc_1', bot: 'lark:cli_gate', ref: { id: 'oc_1', type: 'direct' } },
        user: { id: 'ou_1', name: '张三' },
        raw: { respond },
      });
      expect(respond).toHaveBeenCalledWith({
        toast: { type: 'info', content: '机器人正在启动，请稍后再试' },
      });

      // 普通消息在 loaderPromise 期间处于暂存，releaseLoader 后正常完成派发
      const msgListeners = listeners.get('im/message') ?? [];
      let msgSettled = false;
      const msgPromise = Promise.resolve(msgListeners[0]!(
        {
          message: {
            key: 'lark:cli_gate|om_1',
            seq: 1,
            chat: { key: 'lark:cli_gate|oc_1', bot: 'lark:cli_gate', ref: { id: 'oc_1', type: 'direct' } },
            sender: { id: 'ou_1', name: '张三', self: false },
            text: '/ping',
            addressed: true,
            via: 'platform',
            time: Date.now(),
          },
          reply: vi.fn(async () => ({ status: 'confirmed' })),
          send: vi.fn(async () => ({ status: 'confirmed' })),
        },
        async () => ({ kind: 'ignored' }),
      )).then((res) => {
        msgSettled = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(msgSettled).toBe(false);

      releaseLoader();
      const outcome = await msgPromise;
      expect(msgSettled).toBe(true);
      expect((outcome as { kind?: string })?.kind).toBe('handled');

      await bridge.dispose();
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('模式 4：turn/end 准确区分宿主重启中断（disposed）与用户主动 /stop，非阻塞短超时发提示', async () => {
    expect(isDisposedTurnEnd({ kind: 'aborted', reason: { kind: 'disposed' } })).toBe(true);
    expect(isDisposedTurnEnd({ kind: 'aborted', reason: { kind: 'user' } })).toBe(false);
    expect(isDisposedTurnEnd({ kind: 'completed' })).toBe(false);

    const sent: string[] = [];
    const sender = {
      sendText: vi.fn(async (_t: unknown, text: string) => { sent.push(text); }),
      sendMarkdown: vi.fn(async (_t: unknown, text: string) => { sent.push(text); }),
    };
    const fakeRec = {
      sessionKey: 'qqbot:group:g1',
      sessionId: 'sid-disp-1',
      scope: 'group' as const,
      peerId: 'g1',
      senderId: 'u1',
      replyTarget: { scope: 'group' as const, targetId: 'g1', msgId: 'm1' },
      agent: makeFakeAgent('sid-disp-1'),
      handle: { agent: makeFakeAgent('sid-disp-1'), dispose: async () => {} },
      lastActivity: Date.now(),
      turnOrigin: 'qq' as const,
    };
    const fakeManager = {
      findBySessionId: (sid: string) => (sid === 'sid-disp-1' ? fakeRec : undefined),
    };
    const handler = createOutboundHandler(
      fakeManager as never,
      sender as never,
      { appId: 'test', outputFormat: 'plain', turnErrorMode: 'notify' } as never,
      makeLogger(),
    );

    // 1. 用户主动 /stop（reason.kind='user'）→ 不发送重启提示
    handler(
      { header: { id: 'sid-disp-1' } },
      { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([]);

    // 2. 宿主重启中断（reason.kind='disposed'）→ 发送简短中断提示
    fakeRec.turnOrigin = 'qq';
    handler(
      { header: { id: 'sid-disp-1' } },
      { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.length).toBe(1);
    expect(sent[0]).toContain('宿主正在重启');
  });

  it('模式 6：CommandReceiptStore 持久化防重放、30 秒 pending 崩溃超时自动恢复、失败不锁定', async () => {
    mkdirSync('.tmp', { recursive: true });
    const root = mkdtempSync(resolve('.tmp/phase1-receipts-'));
    clearCommandReceiptStoresForTest();
    try {
      const filePath = join(root, '.qqbot', 'command-receipts.json');
      let nowMs = 1_000_000;
      const store1 = new CommandReceiptStore({ filePath, pendingCrashTimeoutMs: 30_000, now: () => nowMs });

      let execCount = 0;
      const r1 = await store1.run('bot|group:g1|new|ev_1', async () => {
        execCount += 1;
        return '已开启新会话 ✓';
      });
      expect(r1).toEqual({ reply: '已开启新会话 ✓', replayed: false });
      expect(execCount).toBe(1);

      // 重启后新实例从磁盘恢复回执 → 同 eventId 直接重放，不二次执行
      const store2 = new CommandReceiptStore({ filePath, pendingCrashTimeoutMs: 30_000, now: () => nowMs });
      const r2 = await store2.run('bot|group:g1|new|ev_1', async () => {
        execCount += 1;
        return 'SHOULD_NOT_RUN';
      });
      expect(r2).toEqual({ reply: '已开启新会话 ✓', replayed: true });
      expect(execCount).toBe(1);

      // 模拟进程在 pending 态崩溃：手动落盘一条 pending 记录，30s 内拦截，超过 30s 自动恢复允许执行
      const { writeFileSync } = await import('node:fs');
      writeFileSync(filePath, JSON.stringify({
        'bot|group:g1|new|ev_crash': { status: 'pending', startedAt: nowMs },
      }), 'utf8');
      const store3 = new CommandReceiptStore({ filePath, pendingCrashTimeoutMs: 30_000, now: () => nowMs });
      nowMs += 5_000;
      const rPending = await store3.run('bot|group:g1|new|ev_crash', async () => 'recovered');
      expect(rPending.replayed).toBe(true);
      expect(rPending.reply).toContain('处理中');

      nowMs += 31_000;
      const rRecovered = await store3.run('bot|group:g1|new|ev_crash', async () => '已开启新会话 ✓');
      expect(rRecovered).toEqual({ reply: '已开启新会话 ✓', replayed: false });

      // 端到端接 commands/session.ts：同 msgId 重复投递 /bot-new 与 /bot-reset 只执行一次副作用
      const startNewSession = vi.fn(async () => 'forked' as const);
      const remove = vi.fn(async () => {});
      const deps = {
        manager: { startNewSession, remove, lastCreateError: '' },
        config: { appId: 'app-rcpt', dataRoot: root, cwd: root },
        logger: makeLogger(),
      } as never;
      const botNewCmd = newCommand(deps);
      const resetCmd = resetCommand(deps);
      const cmdCtx = {
        message: { kind: 'group', groupOpenid: 'g9', senderId: 'u9', messageId: 'msg-dup-1' },
      } as never;
      const ans1 = await botNewCmd.handler(cmdCtx);
      const ans2 = await botNewCmd.handler(cmdCtx);
      expect(ans1).toContain('已开启新会话');
      expect(ans2).toBe(ans1);
      expect(startNewSession).toHaveBeenCalledTimes(1);

      const rst1 = await resetCmd.handler({
        message: { kind: 'group', groupOpenid: 'g9', senderId: 'u9', messageId: 'msg-rst-1' },
      } as never);
      const rst2 = await resetCmd.handler({
        message: { kind: 'group', groupOpenid: 'g9', senderId: 'u9', messageId: 'msg-rst-1' },
      } as never);
      expect(rst1).toBe('会话已重置 ✓');
      expect(rst2).toBe(rst1);
      expect(remove).toHaveBeenCalledTimes(1);
    } finally {
      clearCommandReceiptStoresForTest();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
