import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionManager } from './session-manager.js';
import { onPeerReset } from '../features/pending-silent.js';
import { archiveSessionDurably, unarchiveSession } from './workspace-attach.js';
import type { DshAgentHandle, DshAgentRegistry } from './types.js';

it.each(['new session', 'model switch'] as const)(
  'attaches the forked child to the configured workspace after a %s, retrying until persisted',
  async (action) => {
    vi.useFakeTimers();
    mkdirSync('.tmp', { recursive: true });
    const root = mkdtempSync(resolve('.tmp/session-manager-workspace-'));
    const attachSession = vi.fn(async (_sessionId: string) => {});
    const createWorkspace = vi.fn(async (_cwd: string) => ({ attachSession }));
    const dataFork = vi.fn(async (cid: string, _opts: unknown) => ({ sessionId: cid }));
    const ctx = {
      get: (name: string) => {
        if (name === 'workspaceRegistry') return { create: createWorkspace };
        if (name === 'sessions') return {};
        if (name === 'sessionQuery') {
          return {
            observeSession: vi.fn(async () => ({
              events: [{ seq: 0, type: 'system/message' }, { seq: 1, type: 'turn/end' }],
              data: { fork: dataFork },
              [Symbol.dispose]: vi.fn(),
            })),
          };
        }
        return undefined;
      },
    };
    const handles: DshAgentHandle[] = [];
    const makeHandle = (sessionId: string): DshAgentHandle => {
      const handle: DshAgentHandle = {
        agent: {
          id: sessionId, ctx: ctx as DshAgentHandle['agent']['ctx'],
          session: { id: sessionId }, cancel: vi.fn(), followup: vi.fn(),
          whenIdle: async () => {},
        },
        dispose: vi.fn(async () => {}),
      };
      handles.push(handle);
      return handle;
    };
    const agents: DshAgentRegistry = {
      get: () => undefined,
      resume: async () => { throw new Error('No stored session'); },
      create: vi.fn(async ({ sessionId }) => makeHandle(sessionId)),
      createFromData: vi.fn(async (data: unknown) => {
        const sid = String((data as { sessionId?: string }).sessionId ?? '');
        return makeHandle(sid);
      }),
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    type Args = ConstructorParameters<typeof SessionManager>;
    const manager = new SessionManager(ctx as Args[0], agents, {
      appId: 'test', cwd: root, dataRoot: root, sessionIdleTimeout: 0,
      provider: 'test', model: 'initial',
    } as Args[2], logger);
    try {
      const record = await manager.getOrCreate('group', 'peer', 'sender', {
        scope: 'group', targetId: 'peer',
      });
      await vi.advanceTimersByTimeAsync(0);
      const parentId = record.sessionId;
      attachSession.mockClear();
      createWorkspace.mockClear();
      attachSession.mockRejectedValueOnce(new Error('session persistence holds no such session'));

      if (action === 'new session') {
        expect(await manager.startNewSession('group', 'peer')).toBe('forked');
      } else {
        await manager.setModelOverride('group', 'peer', { provider: 'test', model: 'next' });
      }
      const childId = record.sessionId;
      expect(childId).not.toBe(parentId);
      // 普通 fork 与 /new 均省略 parentSession，避免被 deep-ptc 等插件误判成子 Agent
      if (action === 'new session') {
        expect(agents.create).toHaveBeenLastCalledWith(expect.objectContaining({
          sessionId: childId, meta: expect.objectContaining({ cwd: root }),
        }));
        const lastCreateArg = (agents.create as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as { meta?: Record<string, unknown> } | undefined;
        expect(lastCreateArg?.meta?.parentSession).toBeUndefined();
      } else {
        expect(dataFork).toHaveBeenCalledOnce();
        const forkOpts = dataFork.mock.calls[0]?.[1] as { meta?: Record<string, unknown> } | undefined;
        expect(forkOpts?.meta?.cwd).toBe(root);
        expect(forkOpts?.meta?.parentSession).toBeUndefined();
        expect(agents.createFromData).toHaveBeenCalledOnce();
      }
      expect(handles[0]!.dispose).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(0);
      expect(attachSession).toHaveBeenCalledExactlyOnceWith(childId);
      await vi.advanceTimersByTimeAsync(300);
      expect(attachSession.mock.calls).toEqual([[childId], [childId]]);
      expect(createWorkspace.mock.calls).toEqual([[root], [root]]);
    } finally {
      await manager.disposeAll();
      vi.clearAllTimers();
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it('DSH 0.4.0：archiveSessionDurably 与 unarchiveSession 优先调用官方公开接口且保持幂等', async () => {
  let archived = ['s-old'];
  const setState = vi.fn(async () => {});
  const archiveSession = vi.fn(async (id: string) => {
    if (!archived.includes(id)) archived = [...archived, id];
  });
  const unarchiveSessionApi = vi.fn(async (id: string) => {
    archived = archived.filter((x) => x !== id);
  });
  const registry = {
    get archivedSessionIds() { return archived; },
    archiveSession,
    unarchiveSession: unarchiveSessionApi,
    setState,
  };
  const ctx = { get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined) } as never;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  // 1. 已归档会话再次归档 → 交由宿主串行队列幂等处理，返回 false 且不重复写入
  expect(await archiveSessionDurably(ctx, 's-old', logger)).toBe(false);
  expect(archived).toEqual(['s-old']);

  // 2. 新会话归档（默认 opt-in stopActivity: false，不强停未知归属/外部会话；显式传 true 才带 stopActivity: true）
  expect(await archiveSessionDurably(ctx, 's-new', logger)).toBe(true);
  expect(archiveSession).toHaveBeenLastCalledWith('s-new', {});
  expect(setState).not.toHaveBeenCalled();

  // 2b. 确认本插件自有会话显式传 stopActivity: true → 透传给宿主
  expect(await archiveSessionDurably(ctx, 's-owned', logger, { stopActivity: true })).toBe(true);
  expect(archiveSession).toHaveBeenLastCalledWith('s-owned', { stopActivity: true });

  // 2c. 借用自 Web 的旧会话归档（stopActivity: false）→ 绝不请求宿主强停外部 Web 活动
  expect(await archiveSessionDurably(ctx, 's-web', logger, { stopActivity: false })).toBe(true);
  expect(archiveSession).toHaveBeenLastCalledWith('s-web', {});

  // 3. 反归档 → 调用官方 unarchiveSession(id)，不触碰内部 setState
  expect(await unarchiveSession(ctx, 's-new', logger)).toBe(true);
  expect(unarchiveSessionApi).toHaveBeenLastCalledWith('s-new');
  expect(setState).not.toHaveBeenCalled();

  // 4. 未归档会话再次反归档 → 交由宿主幂等处理，返回 false
  expect(await unarchiveSession(ctx, 's-new', logger)).toBe(false);

  // 5. 官方 archiveSession 对未落盘/未知会话抛 WorkspaceUnknownSessionError → fail-soft 返回 false 且不误调 setState
  const errArchive = vi.fn(async () => {
    const e = new Error('session unknown');
    e.name = 'WorkspaceUnknownSessionError';
    throw e;
  });
  const errCtx = {
    get: (name: string) => (name === 'workspaceRegistry'
      ? { archivedSessionIds: [], archiveSession: errArchive, setState }
      : undefined),
  } as never;
  expect(await archiveSessionDurably(errCtx, 's-ghost', logger)).toBe(false);
  expect(errArchive).toHaveBeenCalledExactlyOnceWith('s-ghost', {});
  expect(setState).not.toHaveBeenCalled();
});

it('2.1.0 (DSH 0.4.0+)：缺少官方公开归档/反归档方法时 fail-soft 返回 false，绝不触碰内部私有 setState', async () => {
  const state = { initialized: true, workspaceIds: ['w1'], archivedSessionIds: ['s-1'] };
  const setState = vi.fn(async () => {});
  const enqueueOperation = vi.fn(async <T,>(op: () => Promise<T>) => await op());
  const registry = {
    get archivedSessionIds() { return state.archivedSessionIds; },
    state,
    setState,
    enqueueOperation,
  };
  const ctx = { get: (name: string) => (name === 'workspaceRegistry' ? registry : undefined) } as never;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  expect(await archiveSessionDurably(ctx, 's-2', logger)).toBe(false);
  expect(await unarchiveSession(ctx, 's-1', logger)).toBe(false);
  expect(enqueueOperation).not.toHaveBeenCalled();
  expect(setState).not.toHaveBeenCalled();
  expect(state.archivedSessionIds).toEqual(['s-1']);
});

it('DSH 0.4.0-alpha.2：workspace/session-stop({ sessionIds }) 及时释放自有 AgentHandle 并保留归档映射；workspace/session-deleted 轮换持久化映射与清理投递日志', async () => {
  mkdirSync('.tmp', { recursive: true });
  const root = mkdtempSync(resolve('.tmp/session-manager-alpha2-'));
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const ctx = {
    get: () => undefined,
    on: (ev: string, fn: (...args: unknown[]) => unknown) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
      return () => {
        const arr = listeners.get(ev);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
  };
  const emitParallel = async (ev: string, payload: unknown) => {
    const fns = [...(listeners.get(ev) ?? [])];
    await Promise.all(fns.map((fn) => Promise.resolve(fn(payload))));
  };

  const disposedIds: string[] = [];
  const cancelledIds: string[] = [];
  const makeHandle = (sessionId: string): DshAgentHandle => ({
    agent: {
      id: sessionId,
      ctx: ctx as DshAgentHandle['agent']['ctx'],
      session: { id: sessionId },
      cancel: vi.fn(() => { cancelledIds.push(sessionId); }),
      followup: vi.fn(),
      whenIdle: async () => {},
    },
    dispose: vi.fn(async () => { disposedIds.push(sessionId); }),
  });

  const externalAgent = {
    id: 'ext-adopted-sid',
    ctx: ctx as DshAgentHandle['agent']['ctx'],
    session: { id: 'ext-adopted-sid' },
    cancel: vi.fn(() => { cancelledIds.push('ext-adopted-sid'); }),
    followup: vi.fn(),
    whenIdle: async () => {},
  };

  const agents: DshAgentRegistry = {
    get: (id: string) => (id === 'ext-adopted-sid' ? externalAgent : undefined),
    resume: async () => { throw new Error('No stored session'); },
    create: vi.fn(async ({ sessionId }) => makeHandle(sessionId)),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  type Args = ConstructorParameters<typeof SessionManager>;
  const manager = new SessionManager(ctx as unknown as Args[0], agents, {
    appId: 'app-a2', cwd: root, dataRoot: root, sessionIdleTimeout: 0,
    provider: 'test', model: 'initial',
  } as Args[2], logger);

  try {
    // 1. 创建自有会话 + 借用会话
    const recOwned = await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
    const ownedSid = String(recOwned.sessionId);
    const ownedKey = manager.sessionKey('group', 'g1');

    // 2. 派发 DSH 0.4.0-alpha.2 的 workspace/session-stop({ sessionIds })
    const genBeforeStop = manager.lifecycleGate.getResetGen(ownedKey);
    await emitParallel('workspace/session-stop', { sessionIds: [ownedSid, 'unrelated-sid'] });
    expect(cancelledIds).toContain(ownedSid);
    expect(disposedIds).toContain(ownedSid);
    expect(manager.findByPeer('group', 'g1')).toBeUndefined();
    // 推进 lifecycleGate 代次阻断已持有旧记录的在途入站，但绝不退役 sessionId（确保可逆归档后续接）
    expect(manager.lifecycleGate.getResetGen(ownedKey)).toBeGreaterThan(genBeforeStop);
    expect(manager.lifecycleGate.isRetired(ownedSid)).toBe(false);
    // 归档/停止阶段不破坏映射，确保若是归档而非删除，后续入站仍可反归档恢复
    expect(manager.currentSessionId(ownedKey)).toBe(ownedSid);

    // 3. 在投递日志登记一条待恢复记录，然后派发 workspace/session-deleted({ sessionIds })
    manager.getDeliveryJournal().recordIntent({
      deliveryId: `msg:${ownedSid}:m1`,
      sessionKey: ownedKey,
      sessionId: ownedSid,
      scope: 'group',
      peerId: 'g1',
      senderId: 'u1',
      mode: 'followup',
      text: 'hi',
      replyTarget: { scope: 'group', targetId: 'g1' },
    });
    expect(manager.getDeliveryJournal().listPending().some((e) => e.sessionId === ownedSid)).toBe(true);

    await emitParallel('workspace/session-deleted', { sessionIds: [ownedSid] });
    // 永久删除后：投递日志已丢弃、映射已轮换为全新随机 ID，避免下次入站复用已删除会话
    expect(manager.getDeliveryJournal().listPending().some((e) => e.sessionId === ownedSid)).toBe(false);
    const rotatedSid = manager.currentSessionId(ownedKey);
    expect(rotatedSid).not.toBe(ownedSid);
    expect(rotatedSid).toMatch(/^[0-9a-f-]{36}$/i);

    // 4. 借用自 Web 的 adopted 会话遇 session-stop：只摘除本插件记录，绝不 dispose 外部句柄
    const adoptedKey = manager.sessionKey('c2c', 'u-adopted');
    (manager as unknown as { modelResolver: { setSessionId: (k: string, s: string) => void } })
      .modelResolver.setSessionId(adoptedKey, 'ext-adopted-sid');
    const recAdopted = await manager.getOrCreate('c2c', 'u-adopted', 'u-adopted', { scope: 'c2c', targetId: 'u-adopted' });
    expect(recAdopted.adopted).toBe(true);
    await emitParallel('workspace/session-stop', { sessionIds: ['ext-adopted-sid'] });
    expect(manager.findByPeer('c2c', 'u-adopted')).toBeUndefined();
    expect(externalAgent.cancel).not.toHaveBeenCalled();

    // 5. 并发竞态①：getOrCreate 悬停在 agents.create 期间收到 workspace/session-stop（尚未进 this.sessions）
    //    应通过持久化映射反查推进 epoch，在途创建返回后丢弃并 dispose 旧句柄，绝不挂入 this.sessions
    const inflightKey = manager.sessionKey('group', 'g-inflight');
    const inflightSid = manager.currentSessionId(inflightKey);
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const origCreate = agents.create;
    agents.create = vi.fn(async ({ sessionId }) => {
      if (sessionId === inflightSid) await createGate;
      return makeHandle(sessionId);
    });
    const pendingCreate = manager.getOrCreate('group', 'g-inflight', 'u1', { scope: 'group', targetId: 'g-inflight' })
      .then(() => 'resolved', (err) => String((err as Error)?.message ?? err));
    await new Promise((r) => setTimeout(r, 15));
    await emitParallel('workspace/session-stop', { sessionIds: [inflightSid] });
    releaseCreate();
    await pendingCreate;
    expect(manager.findByPeer('group', 'g-inflight')).toBeUndefined();
    expect(disposedIds).toContain(inflightSid);

    // 6. 并发竞态②：workspace/session-deleted 的 handle.dispose() 尚未 resolve 时，
    //    并发到来的 getOrCreate 应立刻拿到轮换后的全新 sessionId，绝不复活已删 ID
    let releaseSlowDispose!: () => void;
    const slowDisposeGate = new Promise<void>((resolve) => { releaseSlowDispose = resolve; });
    const slowKey = manager.sessionKey('group', 'g-slow-del');
    const slowSid = manager.currentSessionId(slowKey);
    agents.create = vi.fn(async ({ sessionId }) => {
      const h = makeHandle(sessionId);
      if (sessionId === slowSid) {
        h.dispose = vi.fn(async () => {
          await slowDisposeGate;
          disposedIds.push(sessionId);
        });
      }
      return h;
    });
    const recSlow = await manager.getOrCreate('group', 'g-slow-del', 'u1', { scope: 'group', targetId: 'g-slow-del' });
    expect(String(recSlow.sessionId)).toBe(slowSid);
    const delPromise = emitParallel('workspace/session-deleted', { sessionIds: [slowSid] });
    // 不等 slowDisposeGate，直接发起并发入站
    const recAfterDel = await manager.getOrCreate('group', 'g-slow-del', 'u1', { scope: 'group', targetId: 'g-slow-del' });
    expect(String(recAfterDel.sessionId)).not.toBe(slowSid);
    expect(String(recAfterDel.sessionId)).toMatch(/^[0-9a-f-]{36}$/i);
    releaseSlowDispose();
    await delPromise;
    agents.create = origCreate;

    // 7. 历史归属 vs 当前绑定隔离（CR Major）：群聊原使用派生 ID D，换档到后继 F 后永久删除旧档 D；
    //    必须只清理 D 的投递日志，绝不改写当前已提交的后继绑定 F，也不驱逐活着的 F 会话
    const succKey = manager.sessionKey('group', 'g-succ');
    const derivedOldSid = manager.currentSessionId(succKey);
    // 先为派生旧档建档（写入 sessionCfg 指纹），再走真实 startNewSession（/new）换档到后继 F
    const recOld = await manager.getOrCreate('group', 'g-succ', 'u1', { scope: 'group', targetId: 'g-succ' });
    expect(String(recOld.sessionId)).toBe(derivedOldSid);
    const newRes = await manager.startNewSession('group', 'g-succ', false);
    expect(newRes === 'rotated' || newRes === 'forked').toBe(true);
    const succSid = String(manager.currentSessionId(succKey));
    expect(succSid).not.toBe(derivedOldSid);
    // 激活后继档 F 进入内存活跃表
    const recSuccLive = await manager.getOrCreate('group', 'g-succ', 'u1', { scope: 'group', targetId: 'g-succ' });
    expect(String(recSuccLive.sessionId)).toBe(succSid);
    manager.getDeliveryJournal().recordIntent({
      deliveryId: `msg:${derivedOldSid}:old1`,
      sessionKey: succKey,
      sessionId: derivedOldSid,
      scope: 'group',
      peerId: 'g-succ',
      senderId: 'u1',
      mode: 'followup',
      text: 'stale old msg',
      replyTarget: { scope: 'group', targetId: 'g-succ' },
    });
    await emitParallel('workspace/session-deleted', { sessionIds: [derivedOldSid] });
    // 旧档 D 的投递日志已清理
    expect(manager.getDeliveryJournal().listPending().some((e) => e.sessionId === derivedOldSid)).toBe(false);
    // 后继档 F 的绑定与内存活会话原封不动
    expect(manager.currentSessionId(succKey)).toBe(succSid);
    expect(String(manager.findByPeer('group', 'g-succ')?.sessionId)).toBe(succSid);

    // 8. dispose() 首次失败后暂存并在后续 session-stop 重试成功（CR Arch Minor #2）
    let failOnce = true;
    const retryKey = manager.sessionKey('group', 'g-retry-dispose');
    const retrySid = manager.currentSessionId(retryKey);
    agents.create = vi.fn(async ({ sessionId }) => {
      const h = makeHandle(sessionId);
      if (sessionId === retrySid) {
        h.dispose = vi.fn(async () => {
          if (failOnce) {
            failOnce = false;
            throw new Error('transient dispose error');
          }
          disposedIds.push(sessionId);
        });
      }
      return h;
    });
    await manager.getOrCreate('group', 'g-retry-dispose', 'u1', { scope: 'group', targetId: 'g-retry-dispose' });
    await emitParallel('workspace/session-stop', { sessionIds: [retrySid] });
    expect(disposedIds).not.toContain(retrySid);
    await emitParallel('workspace/session-stop', { sessionIds: [retrySid] });
    expect(disposedIds).toContain(retrySid);
    agents.create = origCreate;

    // 9. 同进程共享 dataRoot 账号隔离（CR Arch Major #2）：删除 app-a2 的会话只通知 app-a2 的订阅者，不误清其他账号的防抖窗口
    const resetHitsA: string[] = [];
    const resetHitsB: string[] = [];
    const offA = onPeerReset(root, (pk) => resetHitsA.push(pk), manager.resetAccountScope());
    const offB = onPeerReset(root, (pk) => resetHitsB.push(pk), `${manager.resetAccountScope()}-other`);
    try {
      const isoRec = await manager.getOrCreate('group', 'g-iso', 'u1', { scope: 'group', targetId: 'g-iso' });
      await emitParallel('workspace/session-deleted', { sessionIds: [String(isoRec.sessionId)] });
      expect(resetHitsA).toContain('group:g-iso');
      expect(resetHitsB).toEqual([]);
    } finally {
      offA();
      offB();
    }
  } finally {
    await manager.disposeAll();
    expect(listeners.get('workspace/session-stop')?.length ?? 0).toBe(0);
    expect(listeners.get('workspace/session-deleted')?.length ?? 0).toBe(0);
    rmSync(root, { recursive: true, force: true });
  }
});
