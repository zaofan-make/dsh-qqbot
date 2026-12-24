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
import { sendRichOutbound } from '../transport/outbound-buffer.js';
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

      // 3. /bot-reset (remove) 退役旧派生 ID 后持久化新随机 ID，并推进 sessionEpoch 使在途恢复失效
      const beforeResetSid = rec3.sessionId;
      await manager.remove('c2c', 'u1');
      expect(manager.isSessionRetired(beforeResetSid)).toBe(true);
      const genAfterReset = manager.getLifecycleGen('c2c', 'u1');
      const rec4 = await manager.getOrCreate('c2c', 'u1', 'u1', { scope: 'c2c', targetId: 'u1' });
      expect(rec4.sessionId).not.toBe(beforeResetSid);
      expect(manager.isSessionRetired(rec4.sessionId)).toBe(false);
      expect(manager.isSessionCurrent('c2c', 'u1', genAfterReset, rec4.sessionId)).toBe(true);

      // 3b. 无内存记录的在途 getOrCreate 正在 await create/resume 时触发 remove() → 晚到的旧恢复必须被 sessionEpoch 丢弃，绝不覆写新档
      let resolveSlowCreate!: (h: DshAgentHandle) => void;
      const slowOldAgent = makeFakeAgent('slow-old');
      const slowDispose = vi.fn(async () => {});
      createMock.mockImplementationOnce(async ({ sessionId }: { sessionId: string }) => {
        slowOldAgent.id = sessionId;
        (slowOldAgent.session as unknown as { id: string }).id = sessionId;
        return await new Promise<DshAgentHandle>((r) => { resolveSlowCreate = r; });
      });
      const inflightCreate = manager.getOrCreate('group', 'g-race', 'u1', { scope: 'group', targetId: 'g-race' });
      await Promise.resolve();
      await manager.remove('group', 'g-race');
      resolveSlowCreate({ agent: slowOldAgent, dispose: slowDispose });
      const recAfterRace = await inflightCreate;
      expect(slowDispose).toHaveBeenCalledTimes(1);
      // 旧恢复已被 sessionEpoch 拦截丢弃，绝不把已退役旧 ID 写回记录，而是自动切到新轮换的未退役会话
      expect(manager.isSessionRetired(slowOldAgent.id)).toBe(true);
      expect(recAfterRace.sessionId).not.toBe(slowOldAgent.id);
      expect(manager.isSessionRetired(recAfterRace.sessionId)).toBe(false);
      // 随后新消息复用该全新未退役会话也完全正常
      const recFresh = await manager.getOrCreate('group', 'g-race', 'u1', { scope: 'group', targetId: 'g-race' });
      expect(recFresh.sessionId).toBe(recAfterRace.sessionId);
      expect(manager.isSessionRetired(recFresh.sessionId)).toBe(false);

      // 4. 插件卸载 disposeAll：对 adopted 记录绝不 cancel，对自有记录正常 cancel
      const sid2 = deriveSessionIdFromKey('qqbot:bot-adopt:group:g2');
      const webGroup = makeFakeAgent(sid2);
      webLive = webGroup;
      const gRec = await manager.getOrCreate('group', 'g2', 'u2', { scope: 'group', targetId: 'g2' });
      expect(gRec.adopted).toBe(true);
      await manager.disposeAll();
      expect(webGroup.cancel).not.toHaveBeenCalled();
      expect(rec4.agent.cancel).toHaveBeenCalledTimes(1);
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
  });

  it('模式 3：StartupHoldGate 按 bot 独立分桶暂存、卸载释放，且仅对本插件前缀按钮秒回 Toast（绝不劫持外部按钮）', async () => {
    // 1. 单元测试 StartupHoldGate 按桶隔离容量与 dispose 释放
    const warnings: string[] = [];
    const gate = new StartupHoldGate({ maxQueued: 2, maxWaitMs: 5000, onWarn: (m) => warnings.push(m) });
    gate.hold();
    const wA1 = gate.waitForRelease('botA');
    const wA2 = gate.waitForRelease('botA');
    const wB1 = gate.waitForRelease('botB');
    const wA3 = gate.waitForRelease('botA'); // 仅挤掉 botA 最早一条，绝不影响 botB
    expect(await wA1).toBe('overflow');
    expect(warnings.length).toBe(1);
    gate.dispose();
    expect(await wA2).toBe('disposed');
    expect(await wA3).toBe('disposed');
    expect(await wB1).toBe('disposed');

    // 2. 端到端验证 im-bridge/hook.ts：loader.await() 未完成时 im/message 等待放行，im/button 秒回 Toast
    mkdirSync('.tmp', { recursive: true });
    const rootDir = mkdtempSync(resolve('.tmp/phase1-gate-'));
    try {
      let releaseLoader!: () => void;
      const loaderPromise = new Promise<void>((r) => { releaseLoader = r; });
      const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
      const sendMarkdownMock = vi.fn(async () => ({ status: 'confirmed' as const }));
      const rootCtx = {
        get: (name: string) => {
          if (name === 'loader') return { await: () => loaderPromise };
          if (name === 'im') return { sendMarkdown: sendMarkdownMock };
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

      // 非本插件前缀按钮在启动 hold 期间绝不触发 respond，严禁劫持其他插件的一次性回调通道
      const foreignRespond = vi.fn();
      const btnListeners = listeners.get('im/button') ?? [];
      expect(btnListeners.length).toBeGreaterThan(0);
      btnListeners[0]!({
        id: 'official:other:btn',
        chat: { key: 'lark:cli_gate|oc_1', bot: 'lark:cli_gate', ref: { id: 'oc_1', type: 'direct' } },
        user: { id: 'ou_1', name: '张三' },
        raw: { respond: foreignRespond },
      });
      expect(foreignRespond).not.toHaveBeenCalled();

      // 本插件前缀按钮在启动 hold 期间立刻返回 Toast，绝不等待 loaderPromise
      const respond = vi.fn();
      btnListeners[0]!({
        id: 'qqbot:btn:any',
        chat: { key: 'lark:cli_gate|oc_1', bot: 'lark:cli_gate', ref: { id: 'oc_1', type: 'direct' } },
        user: { id: 'ou_1', name: '张三' },
        raw: { respond },
      });
      expect(respond).toHaveBeenCalledWith({
        toast: { type: 'info', content: '机器人正在启动，请稍后再试' },
      });

      // 普通消息在 loaderPromise 期间处于暂存，releaseLoader 后正常完成派发；
      // 顺带验证官方 IM 无参 /new 重投同一 messageId 命中 CommandReceiptStore 只开一次新档
      const msgListeners = listeners.get('im/message') ?? [];
      const replyNew = vi.fn(async () => ({ status: 'confirmed' }));
      let msgSettled = false;
      const newEvent = {
        message: {
          key: 'lark:cli_gate|om_new_dup',
          seq: 1,
          chat: { key: 'lark:cli_gate|oc_1', bot: 'lark:cli_gate', ref: { id: 'oc_1', type: 'direct' } },
          sender: { id: 'ou_1', name: '张三', self: false },
          text: '/new',
          addressed: true,
          via: 'platform',
          time: Date.now(),
        },
        reply: replyNew,
        send: replyNew,
      };
      const msgPromise = Promise.resolve(msgListeners[0]!(newEvent, async () => ({ kind: 'ignored' }))).then((res) => {
        msgSettled = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(msgSettled).toBe(false);

      releaseLoader();
      const outcome = await msgPromise;
      expect(msgSettled).toBe(true);
      expect((outcome as { kind?: string })?.kind).toBe('handled');
      const createsAfterFirst = (agents.create as ReturnType<typeof vi.fn>).mock.calls.length;
      expect(createsAfterFirst).toBe(1);

      // 重投同一 messageId 的无参 /new → 直接重放回执，绝不再次调用 agents.create
      const outcome2 = await msgListeners[0]!(newEvent, async () => ({ kind: 'ignored' }));
      expect((outcome2 as { kind?: string })?.kind).toBe('handled');
      expect((agents.create as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);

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

    // 3. 真实 deadlineAtMs 约束：排队后已过截止时间的提示会被 sendRichOutbound 真正跳过，不再迟发
    const beforeCount = sent.length;
    await sendRichOutbound(
      sender as never,
      fakeRec.replyTarget,
      '过期通知不应发出',
      2000,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { enabled: false, deadlineAtMs: Date.now() - 10 },
    );
    expect(sent.length).toBe(beforeCount);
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
      expect(rPending.pending).toBe(true);
      expect(rPending.reply).toContain('处理中');

      nowMs += 31_000;
      const rRecovered = await store3.run('bot|group:g1|new|ev_crash', async () => '已开启新会话 ✓');
      expect(rRecovered).toEqual({ reply: '已开启新会话 ✓', replayed: false });

      // 同步抛错防护：exec() 同步 throw 时绝不永久泄漏 rejected Promise 到 inflight，下次同键可正常重试
      await expect(store1.run('bot|sync-err', () => {
        throw new Error('sync boom');
      })).rejects.toThrow('sync boom');
      const rAfterSyncErr = await store1.run('bot|sync-err', () => 'recovered-ok');
      expect(rAfterSyncErr).toEqual({ reply: 'recovered-ok', replayed: false });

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
