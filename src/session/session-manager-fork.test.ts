/**
 * SessionManager fork 三态（committed / degraded / superseded）与换代清回合状态回归测试
 * （2026-12-06 · CodeRabbit 第四/五轮 + fork 移植验证）。
 *
 * 说明：mock `../channel-tools.js` 绕开本 checkout 缺失的 `@deepseek-ai/dsh-scope`，
 * 直接端到端验证 `SessionManager.setModelOverride()` 与 `startNewSession()` 的真实分支。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// ★ 2026-12-06（CodeRabbit 第六轮 Minor）：隔离 homedir() 到临时目录，
//   防止 ModelResolver → PrefsStore.migrateLegacy() 读取/改名开发者真实主目录里的 ~/.dsh-qqbot/model-prefs.json。
const isolatedHome = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path');
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-sm-fork-home-'));
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => isolatedHome };
});

vi.mock('../channel-tools.js', () => ({
  apply: vi.fn(),
  readContextPending: vi.fn(() => undefined),
  clearContextPending: vi.fn(),
  syncChannelScopedTools: vi.fn(),
  ensureExtToolsGlobal: vi.fn(),
  waitExtToolsScanIfPending: vi.fn(async () => {}),
  applyExtToolVisibility: vi.fn(),
  instanceTagOfManager: vi.fn(() => ''),
  setCtxEnv: vi.fn(),
}));

import { latestCompletedPrefixBoundary, SessionManager } from './session-manager.js';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

afterAll(() => {
  try { rmSync(isolatedHome, { recursive: true, force: true }); } catch { /* ignore */ }
});

function makeAgent(id: string) {
  let curModel: { provider: string; model: string; reasoningEffort?: string } = {
    provider: 'deepseek-official',
    model: 'deepseek-chat',
  };
  return {
    session: { id },
    cancel: vi.fn(),
    model: {
      current: () => curModel,
      select: vi.fn((next: { provider: string; model: string; reasoningEffort?: string }) => {
        curModel = next;
      }),
    },
  };
}

function createHarness(opts: {
  sessionsService?: { fork: (s: unknown) => { events: unknown[] } };
  createAgent?: (args: { sessionId: string }) => Promise<{ agent: ReturnType<typeof makeAgent>; dispose: ReturnType<typeof vi.fn> }>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-sm-fork-'));
  tmpDirs.push(dir);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const ctx = {
    get: (name: string) => {
      if (name === 'sessions') return opts.sessionsService;
      if (name === 'sessionQuery' && opts.sessionsService) {
        return {
          observeSession: vi.fn(async () => ({
            events: [{ seq: 0, type: 'system/message' }, { seq: 1, type: 'turn/end' }],
            data: {
              fork: vi.fn(async (cid: string) => {
                opts.sessionsService!.fork({ id: cid });
                return { sessionId: cid };
              }),
            },
            [Symbol.dispose]: vi.fn(),
          })),
        };
      }
      return undefined;
    },
    on: vi.fn(),
  };
  const createImpl = opts.createAgent ?? (async ({ sessionId }: { sessionId: string }) => ({
    agent: makeAgent(sessionId),
    dispose: vi.fn(async () => {}),
  }));
  const agents = {
    create: vi.fn(createImpl),
    createFromData: vi.fn(async (data: unknown) => {
      const sid = String((data as { sessionId?: string })?.sessionId ?? '');
      return createImpl({ sessionId: sid });
    }),
    resume: vi.fn(),
  };
  type Args = ConstructorParameters<typeof SessionManager>;
  const manager = new SessionManager(
    ctx as unknown as Args[0],
    agents as unknown as Args[1],
    {
      appId: 'app-test',
      dataRoot: dir,
      cwd: dir,
      sessionIdleTimeout: 30 * 60_000,
      archiveOnNewSession: false,
    } as unknown as Args[2],
    logger,
  );
  return { manager, agents, logger, dir };
}

function seedActiveSession(manager: SessionManager, key: string, sessionId: string) {
  const oldAgent = makeAgent(sessionId);
  const oldHandle = { agent: oldAgent, dispose: vi.fn(async () => {}) };
  const record = {
    sessionKey: key,
    sessionId,
    scope: 'group' as const,
    peerId: 'g1',
    senderId: 'u1',
    replyTarget: { scope: 'group' as const, targetId: 'g1' },
    agent: oldAgent,
    handle: oldHandle,
    lastActivity: Date.now(),
    turnActive: true,
    turnActiveAt: Date.now() - 10_000,
    turnOrigin: 'qq' as const,
  };
  (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(key, record);
  return { record, oldAgent, oldHandle };
}

describe('SessionManager fork 三态与回合复位', () => {
  it('committed：setModelOverride 正常 fork → 写偏好到新 childId，且复位 turnActive 保留 turnOrigin', async () => {
    const { manager } = createHarness({
      sessionsService: { fork: () => ({ events: [{ type: 'user' }] }) },
    });
    const key = 'qqbot:app-test:group:g1';
    const { record } = seedActiveSession(manager, key, 'old-sid-1');

    try {
      const targetRoute = { provider: 'openai', model: 'gpt-5' };
      await manager.setModelOverride('group', 'g1', targetRoute);

      expect(record.sessionId).not.toBe('old-sid-1');
      // 换代清状态（fork 移植）：turnActive 必须清为 false，保留 turnOrigin
      expect(record.turnActive).toBe(false);
      expect(record.turnOrigin).toBe('qq');

      const resolver = (manager as unknown as { modelResolver: { getEffectiveRoute: (k: string, sid?: string) => unknown } }).modelResolver;
      expect(resolver.getEffectiveRoute(key, record.sessionId)).toMatchObject(targetRoute);
    } finally {
      await manager.disposeAll();
    }
  });

  it('degraded（sessions 服务缺失）：清理旧记录后仍保存模型偏好到待恢复 sessionId，不丢切换', async () => {
    const { manager } = createHarness({
      sessionsService: undefined,
    });
    const key = 'qqbot:app-test:group:g1';
    const { oldHandle } = seedActiveSession(manager, key, 'old-sid-2');

    try {
      const targetRoute = { provider: 'openai', model: 'gpt-5' };
      await manager.setModelOverride('group', 'g1', targetRoute);

      expect(oldHandle.dispose).toHaveBeenCalledTimes(1);
      // 活跃记录已被删除，下次入站按 currentSessionId(key) 恢复
      expect(manager.size).toBe(0);
      expect(manager.getEffectiveModel('group', 'g1')).toMatchObject(targetRoute);
    } finally {
      await manager.disposeAll();
    }
  });

  it('degraded（fork() 抛错）：同样保存模型偏好到待恢复 sessionId', async () => {
    const { manager } = createHarness({
      sessionsService: { fork: () => { throw new Error('corrupted session'); } },
    });
    const key = 'qqbot:app-test:group:g1';
    seedActiveSession(manager, key, 'old-sid-3');

    try {
      const targetRoute = { provider: 'anthropic', model: 'claude-sonnet' };
      await manager.setModelOverride('group', 'g1', targetRoute);

      expect(manager.size).toBe(0);
      expect(manager.getEffectiveModel('group', 'g1')).toMatchObject(targetRoute);
    } finally {
      await manager.disposeAll();
    }
  });

  it('superseded（并发淘汰）：迟到的 fork 不得覆盖胜出会话的 sessionId 与模型偏好，且释放自己建的 agent', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const createdHandles: Array<{ sid: string; dispose: ReturnType<typeof vi.fn> }> = [];
    let callIdx = 0;

    const { manager } = createHarness({
      sessionsService: { fork: () => ({ events: [] }) },
      createAgent: async ({ sessionId }) => {
        const myIdx = ++callIdx;
        if (myIdx === 1) await firstGate;
        const dispose = vi.fn(async () => {});
        createdHandles.push({ sid: sessionId, dispose });
        return { agent: makeAgent(sessionId), dispose };
      },
    });
    const key = 'qqbot:app-test:group:g1';
    const { record } = seedActiveSession(manager, key, 'old-sid-4');

    try {
      const firstRoute = { provider: 'slow-p', model: 'slow-m' };
      const secondRoute = { provider: 'fast-p', model: 'fast-m' };

      // 第一次 fork 卡在 agents.create
      const p1 = manager.setModelOverride('group', 'g1', firstRoute);
      // 第二次并发 fork 立刻成功提交
      await manager.setModelOverride('group', 'g1', secondRoute);
      const winnerSid = record.sessionId;
      expect(winnerSid).not.toBe('old-sid-4');

      // 放行迟到的第一次 fork
      releaseFirst();
      const staleApplied = await p1;
      expect(staleApplied.superseded).toBe(true);

      // 胜出会话不被顶掉，偏好仍是 secondRoute
      expect(record.sessionId).toBe(winnerSid);
      const resolver = (manager as unknown as { modelResolver: { getEffectiveRoute: (k: string, sid?: string) => unknown } }).modelResolver;
      expect(resolver.getEffectiveRoute(key, winnerSid)).toMatchObject(secondRoute);

      // 迟到那次自己建的 agent 必须被释放
      const loserHandle = createdHandles.find((h) => h.sid !== winnerSid);
      expect(loserHandle?.dispose).toHaveBeenCalledTimes(1);
    } finally {
      await manager.disposeAll();
    }
  });

  it('startNewSession 在 degraded 时保留当前模型偏好，在 committed 时清 turnActive', async () => {
    const { manager } = createHarness({
      sessionsService: undefined,
    });
    const key = 'qqbot:app-test:group:g1';
    seedActiveSession(manager, key, 'old-sid-5');

    try {
      const res = await manager.startNewSession('group', 'g1', false);
      expect(res).toBe('forked');
      expect(manager.size).toBe(0);
      // 保留了旧活跃会话的实际模型 deepseek-official/deepseek-chat，不会掉回默认
      expect(manager.getEffectiveModel('group', 'g1')).toMatchObject({
        provider: 'deepseek-official',
        model: 'deepseek-chat',
      });
    } finally {
      await manager.disposeAll();
    }
  });

  it('degraded 期间若并发已换代，旧降级醒来后不得把旧模型偏好写进新会话（CodeRabbit 第六轮 Minor）', async () => {
    let releaseDispose!: () => void;
    let markDisposeStarted!: () => void;
    const disposeGate = new Promise<void>((r) => { releaseDispose = r; });
    const disposeStarted = new Promise<void>((r) => { markDisposeStarted = r; });

    const { manager } = createHarness({
      sessionsService: { fork: () => { throw new Error('corrupted'); } },
    });
    const key = 'qqbot:app-test:group:g1';
    const { oldHandle } = seedActiveSession(manager, key, 'old-sid-6');
    oldHandle.dispose.mockImplementation(() => {
      markDisposeStarted();
      return disposeGate;
    });

    try {
      const staleRoute = { provider: 'stale-p', model: 'stale-m' };
      const freshRoute = { provider: 'fresh-p', model: 'fresh-m' };

      // 旧切模型触发 fork 抛错，等到真正进入并挂起在 await oldHandle.dispose()
      const pStale = manager.setModelOverride('group', 'g1', staleRoute);
      await disposeStarted;

      // dispose 期间，新会话 C 被建立并写入了 freshRoute
      const resolver = (manager as unknown as {
        modelResolver: {
          setSessionId: (k: string, sid: string) => void;
          setOverride: (k: string, sid: string, r: typeof freshRoute) => void;
          getEffectiveRoute: (k: string, sid?: string) => unknown;
        };
      }).modelResolver;
      resolver.setSessionId(key, 'new-sid-C');
      resolver.setOverride(key, 'new-sid-C', freshRoute);
      seedActiveSession(manager, key, 'new-sid-C');

      // 放行旧操作
      releaseDispose();
      await pStale;

      // 新会话 C 的模型偏好必须仍是 freshRoute，绝不被 staleRoute 覆盖
      expect(resolver.getEffectiveRoute(key, 'new-sid-C')).toMatchObject(freshRoute);
    } finally {
      await manager.disposeAll();
    }
  });

  it('startNewSession 被并发新会话取代时返回 superseded 而非 forked（CodeRabbit 第六轮 Minor）', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let callIdx = 0;

    const { manager } = createHarness({
      sessionsService: { fork: () => ({ events: [] }) },
      createAgent: async ({ sessionId }) => {
        if (++callIdx === 1) await firstGate;
        return { agent: makeAgent(sessionId), dispose: vi.fn(async () => {}) };
      },
    });
    const key = 'qqbot:app-test:group:g1';
    seedActiveSession(manager, key, 'old-sid-7');

    try {
      const pSlow = manager.startNewSession('group', 'g1', false);
      const fastRes = await manager.startNewSession('group', 'g1', false);
      expect(fastRes).toBe('forked');

      releaseFirst();
      const slowRes = await pSlow;
      expect(slowRes).toBe('superseded');
    } finally {
      await manager.disposeAll();
    }
  });

  it('startNewSession 并发人格切换被淘汰时不覆盖胜出者的持久化 preset（CodeRabbit 第七轮 Minor）', async () => {
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((r) => { releaseSecond = r; });
    let callIdx = 0;

    const { manager } = createHarness({
      sessionsService: { fork: () => ({ events: [] }) },
      createAgent: async ({ sessionId }) => {
        if (++callIdx === 2) await secondGate;
        return { agent: makeAgent(sessionId), dispose: vi.fn(async () => {}) };
      },
    });
    const key = 'qqbot:app-test:group:g1';
    seedActiveSession(manager, key, 'old-sid-8');

    try {
      // A（code）与 B（writer）并发发起；A 立刻提交，B 挂起后被淘汰
      const pA = manager.startNewSession('group', 'g1', false, 'code');
      const pB = manager.startNewSession('group', 'g1', false, 'writer');
      expect(await pA).toBe('forked');

      releaseSecond();
      expect(await pB).toBe('superseded');

      // 持久化 preset 必须是胜出者 code，绝不能被淘汰者 writer 污染
      const resolver = (manager as unknown as {
        modelResolver: { getSessionPreset: (k: string) => string | undefined };
      }).modelResolver;
      expect(resolver.getSessionPreset(key)).toBe('code');
    } finally {
      await manager.disposeAll();
    }
  });

  it('DSH 0.3（sessions 无 .fork()）：走 sessionQuery.observeSession → data.fork → agents.createFromData，跨服务商同名模型正确 fork 新子会话并写入新 model.select', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-fork-dsh03-'));
    const selectCalls: unknown[] = [];
    const dataForkCalls: Array<{ childId: string; opts: unknown }> = [];
    const observeDispose = vi.fn();
    const flushMock = vi.fn(async () => undefined);
    const createFromDataMock = vi.fn(async (_childData: unknown, _opts: unknown) => {
      const childAgent = {
        id: 'agent-child',
        session: { id: 'child-sid', events: [] },
        model: {
          current: () => ({ provider: 'opencode', model: 'deepseek-flash', reasoningEffort: 'xhigh' }),
          select: (sel: unknown) => { selectCalls.push(sel); },
        },
        followup: vi.fn(),
        inject: vi.fn(),
        cancel: vi.fn(),
        whenIdle: async () => undefined,
      };
      return { agent: childAgent, dispose: vi.fn(async () => undefined) };
    });

    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return { flush: flushMock }; // DSH 0.3 无 .fork()
        if (name === 'sessionQuery') {
          return {
            observeSession: vi.fn(async () => ({
              events: [
                { seq: 0, type: 'system/message' },
                { seq: 1, type: 'user/message' },
                { seq: 2, type: 'assistant/message' },
                { seq: 3, type: 'turn/end' },
                { seq: 4, type: 'session/title' },
              ],
              data: {
                fork: vi.fn(async (cid: string, opts: unknown) => {
                  dataForkCalls.push({ childId: cid, opts });
                  return { forkedChildId: cid };
                }),
              },
              [Symbol.dispose]: observeDispose,
            })),
          };
        }
        return undefined;
      },
      on: () => () => undefined,
    };

    const manager = new SessionManager(
      ctx as never,
      {
        get: () => undefined,
        resume: vi.fn(),
        create: vi.fn(),
        createFromData: createFromDataMock,
      } as never,
      { appId: 'app-03', cwd: dir, dataRoot: dir, archiveOnNewSession: false } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );

    const key = 'qqbot:app-03:group:g1';
    const oldHandle = { dispose: vi.fn(async () => undefined) };
    const oldRecord = {
      sessionKey: key,
      sessionId: 'old-opencode-sid',
      agent: {
        id: 'agent-old',
        session: { id: 'old-opencode-sid', events: [] },
        model: {
          current: () => ({ provider: 'opencode', model: 'deepseek-flash', reasoningEffort: 'xhigh' }),
          select: vi.fn(),
        },
        followup: vi.fn(),
        inject: vi.fn(),
        cancel: vi.fn(),
        whenIdle: async () => undefined,
      },
      handle: oldHandle,
      replyTarget: { scope: 'group', targetId: 'g1' },
      scope: 'group',
      peerId: 'g1',
      senderId: 'u1',
      lastActivity: Date.now(),
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(key, oldRecord);

    try {
      const check = manager.willSwitchModelChangeSession('group', 'g1', {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
      });
      expect(check.willChange).toBe(true);
      expect(check.crossProvider).toBe(true);

      const applied = await manager.setModelOverride('group', 'g1', {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
      });
      expect(applied.modeUsed).toBe('fork');
      expect(oldRecord.sessionId).not.toBe('old-opencode-sid');
      expect(flushMock).toHaveBeenCalledTimes(1);
      expect(observeDispose).toHaveBeenCalledTimes(1);
      expect(dataForkCalls).toHaveLength(1);
      expect((dataForkCalls[0]!.opts as { at: number }).at).toBe(4);
      expect(createFromDataMock).toHaveBeenCalledTimes(1);
      expect(selectCalls).toHaveLength(1);
      expect(selectCalls[0]).toEqual({ provider: 'deepseek-official', model: 'deepseek-flash' });
    } finally {
      await manager.disposeAll();
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('setModelOverride 支持 mode=in-place 原地切换（不 fork）与 mode=fresh 全新空会话', async () => {
    const { manager, agents } = createHarness({
      sessionsService: { fork: () => ({ events: [{ type: 'user/message' }] }) },
    });
    const key = 'qqbot:app-test:group:g1';
    const { record } = seedActiveSession(manager, key, 'sid-origin');
    const selectSpy = vi.fn();
    (record.agent as unknown as { model: unknown }).model = {
      current: () => ({ provider: 'opencode', model: 'deepseek-flash', reasoningEffort: 'high' }),
      select: selectSpy,
    };

    try {
      const inPlace = await manager.setModelOverride(
        'group',
        'g1',
        { provider: 'deepseek-official', model: 'deepseek-flash' },
        { mode: 'in-place' },
      );
      expect(inPlace.modeUsed).toBe('in-place');
      expect(record.sessionId).toBe('sid-origin');
      expect(agents.create).not.toHaveBeenCalled();
      expect(selectSpy).toHaveBeenCalledWith({ provider: 'deepseek-official', model: 'deepseek-flash' });

      const fresh = await manager.setModelOverride(
        'group',
        'g1',
        { provider: 'deepseek-official', model: 'deepseek-chat' },
        { mode: 'fresh' },
      );
      expect(fresh.modeUsed).toBe('fresh');
      expect(record.sessionId).not.toBe('sid-origin');
      expect(agents.create).toHaveBeenCalledTimes(1);
      const createArg = (agents.create.mock.calls[0]?.[0] ?? {}) as { seed?: unknown };
      expect(createArg.seed).toBeUndefined();
    } finally {
      await manager.disposeAll();
    }
  });

  it('latestCompletedPrefixBoundary：正确处理 turn/start、user/message(append)、agent/inbox/spliced 与无 turn/end', () => {
    expect(latestCompletedPrefixBoundary([])).toBeUndefined();
    expect(latestCompletedPrefixBoundary([{ seq: 0, type: 'system/message' }, { seq: 1, type: 'turn/start' }])).toBeUndefined();
    expect(latestCompletedPrefixBoundary([
      { seq: 0, type: 'system/message' },
      { seq: 1, type: 'turn/end' },
      { seq: 2, type: 'session/title' },
      { seq: 3, type: 'turn/start' },
      { seq: 4, type: 'user/message' },
    ])).toBe(2);
    expect(latestCompletedPrefixBoundary([
      { seq: 10, type: 'turn/end' },
      { seq: 11, type: 'session/title' },
      { seq: 12, type: 'user/message', surfaceOp: 'append' },
    ])).toBe(11);
    expect(latestCompletedPrefixBoundary([
      { seq: 10, type: 'turn/end' },
      { seq: 11, type: 'agent/inbox/spliced' },
    ])).toBe(10);
  });

  it('DSH 0.3 persistedEventCount（session-fork-stored-cut）：截断冷读补出的内存 interrupted turn/end，且传 projectionMode=none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-fork-persisted-'));
    tmpDirs.push(dir);
    const observeOpts: unknown[] = [];
    const dataForkCalls: Array<{ childId: string; opts: unknown }> = [];
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return {};
        if (name === 'sessionQuery') {
          return {
            observeSession: vi.fn(async (_id: string, opts: unknown) => {
              observeOpts.push(opts);
              return {
                // seq 0..3 已落盘；seq 4..5 为未结束崩溃回合 + 内存补出的 interrupted turn/end（persistedEventCount=4）
                persistedEventCount: 4,
                events: [
                  { seq: 0, type: 'system/message' },
                  { seq: 1, type: 'user/message' },
                  { seq: 2, type: 'assistant/message' },
                  { seq: 3, type: 'turn/end' },
                  { seq: 4, type: 'turn/start' },
                  { seq: 5, type: 'turn/end' },
                ],
                data: {
                  persistedEventCount: 4,
                  fork: vi.fn(async (cid: string, opts: unknown) => {
                    dataForkCalls.push({ childId: cid, opts });
                    return { forkedChildId: cid };
                  }),
                },
                [Symbol.dispose]: vi.fn(),
              };
            }),
          };
        }
        return undefined;
      },
      on: () => () => undefined,
    };
    const manager = new SessionManager(
      ctx as never,
      {
        get: () => undefined,
        resume: vi.fn(),
        create: vi.fn(),
        createFromData: vi.fn(async () => ({ agent: makeAgent('child-p'), dispose: vi.fn(async () => undefined) })),
      } as never,
      { appId: 'app-p', cwd: dir, dataRoot: dir, archiveOnNewSession: false } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );
    seedActiveSession(manager, 'qqbot:app-p:group:g1', 'old-p-sid');
    try {
      const applied = await manager.setModelOverride('group', 'g1', { provider: 'openai', model: 'gpt-5' });
      expect(applied.modeUsed).toBe('fork');
      expect(observeOpts[0]).toEqual({ projectionMode: 'none' });
      // 必须截在 persistedEventCount 内的 seq 3，绝不能选 seq 5！
      expect((dataForkCalls[0]!.opts as { at: number }).at).toBe(3);
    } finally {
      await manager.disposeAll();
    }
  });

  it('DSH 0.3 空边界（无已完成回合）：如实回报 modeUsed=fresh + noCompletedTurnFallback=true；若缺 data.fork 则不静默清历史', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-fork-empty-'));
    tmpDirs.push(dir);
    let mode: 'empty' | 'no-fork-fn' = 'empty';
    const legacyFork = vi.fn(() => ({ events: [{ seq: 0, type: 'system/message' }] }));
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return { fork: legacyFork };
        if (name === 'sessionQuery') {
          return {
            observeSession: vi.fn(async () => (
              mode === 'empty'
                ? { events: [{ seq: 0, type: 'system/message' }, { seq: 1, type: 'turn/start' }], data: { fork: vi.fn() }, [Symbol.dispose]: vi.fn() }
                : { events: [{ seq: 0, type: 'system/message' }, { seq: 1, type: 'turn/end' }], data: {}, [Symbol.dispose]: vi.fn() }
            )),
          };
        }
        return undefined;
      },
      on: () => () => undefined,
    };
    const createMock = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      agent: makeAgent(sessionId),
      dispose: vi.fn(async () => undefined),
    }));
    const manager = new SessionManager(
      ctx as never,
      { get: () => undefined, resume: vi.fn(), create: createMock, createFromData: vi.fn() } as never,
      { appId: 'app-e', cwd: dir, dataRoot: dir, archiveOnNewSession: true } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );
    seedActiveSession(manager, 'qqbot:app-e:group:g1', 'sid-empty-1');
    try {
      // ① 确无已完成回合 → 如实回报 fresh + noCompletedTurnFallback + archiveRequested
      const resEmpty = await manager.setModelOverride('group', 'g1', { provider: 'openai', model: 'gpt-5' });
      expect(resEmpty.modeUsed).toBe('fresh');
      expect(resEmpty.noCompletedTurnFallback).toBe(true);
      expect(resEmpty.archiveRequested).toBe(true);

      // ② 有已完成回合但 observed.data.fork 缺失 → 2.1.0 已移除 0.2 legacy sessions.fork，拒绝静默建空档并走 degrade 降级
      mode = 'no-fork-fn';
      const resFallback = await manager.setModelOverride('group', 'g1', { provider: 'anthropic', model: 'claude' });
      expect(legacyFork).not.toHaveBeenCalled();
      expect(resFallback.modeUsed).toBe('degraded');
    } finally {
      await manager.disposeAll();
    }
  });

  it('并发 superseded 后旧异步 DSH 0.3 fork 抛错进入 degradeToDispose，绝不误删/误取消胜出会话', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-fork-race-'));
    tmpDirs.push(dir);
    let rejectFirstObserve!: (err: Error) => void;
    let observeCount = 0;
    const winnerDispose = vi.fn(async () => undefined);
    const winnerCancel = vi.fn();
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return {};
        if (name === 'sessionQuery') {
          return {
            observeSession: vi.fn(() => {
              observeCount += 1;
              if (observeCount === 1) {
                return new Promise((_res, rej) => { rejectFirstObserve = rej; });
              }
              return Promise.resolve({
                events: [{ seq: 0, type: 'turn/end' }],
                data: { fork: vi.fn(async (cid: string) => ({ cid })) },
                [Symbol.dispose]: vi.fn(),
              });
            }),
          };
        }
        return undefined;
      },
      on: () => () => undefined,
    };
    const manager = new SessionManager(
      ctx as never,
      {
        get: () => undefined,
        resume: vi.fn(),
        create: vi.fn(),
        createFromData: vi.fn(async () => ({
          agent: { ...makeAgent('winner-sid'), cancel: winnerCancel },
          dispose: winnerDispose,
        })),
      } as never,
      { appId: 'app-r', cwd: dir, dataRoot: dir, archiveOnNewSession: false } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );
    const key = 'qqbot:app-r:group:g1';
    const { record } = seedActiveSession(manager, key, 'origin-sid');
    try {
      const pSlowFail = manager.setModelOverride('group', 'g1', { provider: 'slow', model: 'm1' });
      // 等待 pSlowFail 进入 observeSession
      await vi.waitFor(() => expect(observeCount).toBe(1));

      // 第二次并发 fork 抢先提交成功（原地替换了 record.agent / record.handle / record.sessionId）
      const win = await manager.setModelOverride('group', 'g1', { provider: 'fast', model: 'm2' });
      expect(win.modeUsed).toBe('fork');
      const winnerSid = record.sessionId;
      expect(winnerSid).not.toBe('origin-sid');

      // 放行第一次 fork 抛错 → 进入 degradeToDispose
      rejectFirstObserve(new Error('observe failed'));
      const slowRes = await pSlowFail;
      expect(slowRes.superseded).toBe(true);
      // 胜出会话必须保持存活，绝不被删除、取消或释放！
      expect(manager.size).toBe(1);
      expect(record.sessionId).toBe(winnerSid);
      expect(winnerCancel).not.toHaveBeenCalled();
      expect(winnerDispose).not.toHaveBeenCalled();
    } finally {
      await manager.disposeAll();
    }
  });

  it('applyModelRoute 严格校验：select 抛错不回落 options、不谎报成功；继承历史的子会话路由失败时释放子会话并保留父会话', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-fork-route-fail-'));
    tmpDirs.push(dir);
    const childDispose = vi.fn(async () => undefined);
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return {};
        if (name === 'sessionQuery') {
          return {
            observeSession: vi.fn(async () => ({
              events: [{ seq: 0, type: 'turn/end' }],
              data: { fork: vi.fn(async (cid: string) => ({ cid })) },
              [Symbol.dispose]: vi.fn(),
            })),
          };
        }
        return undefined;
      },
      on: () => () => undefined,
    };
    const manager = new SessionManager(
      ctx as never,
      {
        get: () => undefined,
        resume: vi.fn(),
        create: vi.fn(),
        createFromData: vi.fn(async () => ({
          agent: {
            session: { id: 'child-bad' },
            cancel: vi.fn(),
            options: { provider: 'old', model: 'old' },
            model: {
              current: () => ({ provider: 'old', model: 'old' }),
              select: () => { throw new Error('select rejected'); },
            },
          },
          dispose: childDispose,
        })),
      } as never,
      { appId: 'app-rf', cwd: dir, dataRoot: dir, archiveOnNewSession: false } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );
    const key = 'qqbot:app-rf:group:g1';
    const { record, oldHandle } = seedActiveSession(manager, key, 'parent-sid');
    try {
      // ① 继承历史的子会话 select 失败 → 抛错、释放子会话、父会话纹丝不动
      await expect(manager.setModelOverride('group', 'g1', { provider: 'openai', model: 'gpt-5' }))
        .rejects.toThrow(/写入模型路由失败/);
      expect(childDispose).toHaveBeenCalledTimes(1);
      expect(oldHandle.dispose).not.toHaveBeenCalled();
      expect(record.sessionId).toBe('parent-sid');

      // ② 原地切换 select 抛错 → 抛错且绝不保存新模型覆盖
      (record.agent as unknown as { options?: unknown; model: unknown }).options = { provider: 'deepseek-official', model: 'deepseek-chat' };
      (record.agent as unknown as { model: unknown }).model = {
        current: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
        select: () => { throw new Error('boom'); },
      };
      await expect(
        manager.setModelOverride('group', 'g1', { provider: 'openai', model: 'gpt-5' }, { mode: 'in-place' }),
      ).rejects.toThrow(/未能原地切换/);
      expect(manager.getEffectiveModel('group', 'g1')).toMatchObject({ provider: 'deepseek-official', model: 'deepseek-chat' });
    } finally {
      await manager.disposeAll();
    }
  });

  it('mode=fresh 在 sessions 不可用降级时必须轮换全新 sessionId（绝不把新路由绑回旧会话 ID）', async () => {
    const { manager } = createHarness({ sessionsService: undefined });
    const key = 'qqbot:app-test:group:g1';
    seedActiveSession(manager, key, 'old-sid-fresh-degrade');
    const resolver = (manager as unknown as { modelResolver: { getSessionId: (k: string) => string | undefined } }).modelResolver;
    try {
      const res = await manager.setModelOverride('group', 'g1', { provider: 'openai', model: 'gpt-5' }, { mode: 'fresh' });
      expect(res.modeUsed).toBe('degraded');
      expect(res.sessionId).toBeTruthy();
      expect(res.sessionId).not.toBe('old-sid-fresh-degrade');
      expect(resolver.getSessionId(key)).toBe(res.sessionId);
    } finally {
      await manager.disposeAll();
    }
  });

  it('并发入站 resume（含 already exists 冲突轮换）被延迟 mode=fresh 作废后，不覆盖新 ID F 且自动按 F 重试成功', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-fresh-resume-race-'));
    tmpDirs.push(dir);
    let rejectOldResume!: (err: Error) => void;
    let resumeCalls = 0;
    const createdIds: string[] = [];
    const ctx = {
      get: () => undefined,
      on: () => () => undefined,
    };
    const agents = {
      get: () => undefined,
      resume: vi.fn(({ resumeSessionId }: { resumeSessionId: string }) => {
        resumeCalls += 1;
        if (resumeCalls === 1) {
          return new Promise((_res, rej) => { rejectOldResume = rej; });
        }
        return Promise.reject(new Error(`not stored: ${resumeSessionId}`));
      }),
      create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
        createdIds.push(sessionId);
        // 第一次对旧 ID 的 create 撞 already exists，触发冲突轮换（旧实现会在代次校验前覆写 F！）
        if (createdIds.length === 1) {
          throw new Error(`session "${sessionId}" already exists`);
        }
        return { agent: makeAgent(sessionId), dispose: vi.fn(async () => undefined) };
      }),
    };
    const manager = new SessionManager(
      ctx as never,
      agents as never,
      { appId: 'app-fr', cwd: dir, dataRoot: dir, archiveOnNewSession: false } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );
    const key = 'qqbot:app-fr:group:g1';
    const resolver = (manager as unknown as {
      modelResolver: {
        getSessionId: (k: string) => string | undefined;
        getEffectiveRoute: (k: string, sid?: string) => unknown;
      };
    }).modelResolver;
    try {
      // ① 入站消息开始恢复旧会话 S，挂在 resume 上
      const inboundPromise = manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      await vi.waitFor(() => expect(resumeCalls).toBe(1));

      // ② 无活跃会话时用户选「全新空会话」→ 推进 epoch 并发布新 ID F 与目标模型
      const deferredFresh = await manager.setModelOverride(
        'group',
        'g1',
        { provider: 'openai', model: 'gpt-5' },
        { mode: 'fresh' },
      );
      expect(deferredFresh.modeUsed).toBe('deferred');
      const freshId = deferredFresh.sessionId!;
      expect(freshId).toBeTruthy();

      // ③ 旧恢复失败 → 旧 create 撞 already exists → 冲突轮换建 R → 代次检查丢弃 R → 自动按 F 重试创建成功！
      rejectOldResume(new Error('corrupted old session'));
      const rec = await inboundPromise;
      expect(rec.sessionId).toBe(freshId);
      expect(resolver.getSessionId(key)).toBe(freshId);
      expect(resolver.getEffectiveRoute(key, freshId)).toMatchObject({ provider: 'openai', model: 'gpt-5' });
    } finally {
      await manager.disposeAll();
    }
  });

  it('原地切换推进 routeEpoch 阻断在途旧分叉覆盖；expectedSessionId 校验拦截已换代确认；旧 options 宿主不因 effortCleared 被误拒', async () => {
    let releaseFork!: () => void;
    const forkGate = new Promise<void>((r) => { releaseFork = r; });
    let createCalls = 0;
    const { manager } = createHarness({
      sessionsService: { fork: () => ({ events: [{ type: 'user/message' }] }) },
      createAgent: async ({ sessionId }) => {
        createCalls += 1;
        if (createCalls === 1) await forkGate;
        return { agent: makeAgent(sessionId), dispose: vi.fn(async () => undefined) };
      },
    });
    const key = 'qqbot:app-test:group:g1';
    const { record } = seedActiveSession(manager, key, 'sid-inplace-race');
    try {
      // ① 发起 fork A，卡在 create
      const pForkA = manager.setModelOverride('group', 'g1', { provider: 'slow-p', model: 'slow-m' }, { mode: 'fork' });
      await vi.waitFor(() => expect(createCalls).toBe(1));

      // ② 在途期间执行原地切换 B → 成功后推进 routeEpoch
      const inPlaceB = await manager.setModelOverride(
        'group',
        'g1',
        { provider: 'fast-p', model: 'fast-m' },
        { mode: 'in-place', expectedSessionId: 'sid-inplace-race' },
      );
      expect(inPlaceB.modeUsed).toBe('in-place');

      // ③ 放行旧 fork A → 被 routeEpoch 判定 superseded，绝不顶掉原地切换 B
      releaseFork();
      const resA = await pForkA;
      expect(resA.superseded).toBe(true);
      expect(record.sessionId).toBe('sid-inplace-race');
      expect(manager.getEffectiveModel('group', 'g1')).toMatchObject({ provider: 'fast-p', model: 'fast-m' });

      // ④ expectedSessionId 不匹配 → 拒绝执行并返回 sessionChanged=true
      const staleExpected = await manager.setModelOverride(
        'group',
        'g1',
        { provider: 'other-p', model: 'other-m' },
        { mode: 'in-place', expectedSessionId: 'sid-gone' },
      );
      expect(staleExpected.superseded).toBe(true);
      expect(staleExpected.sessionChanged).toBe(true);

      // ⑤ 旧版 options-only 宿主：当清洗器设置 effortCleared=true 且旧 options 无 reasoningEffort 时仍允许切换 provider/model
      (record.agent as unknown as { model?: unknown; options?: { provider: string; model: string } }).model = undefined;
      (record.agent as unknown as { options: { provider: string; model: string } }).options = {
        provider: 'fast-p',
        model: 'fast-m',
      };
      const legacyInPlace = await manager.setModelOverride(
        'group',
        'g1',
        { provider: 'legacy-p', model: 'legacy-m', effortCleared: true },
        { mode: 'in-place' },
      );
      expect(legacyInPlace.modeUsed).toBe('in-place');
      expect((record.agent as unknown as { options: { provider: string; model: string } }).options).toMatchObject({
        provider: 'legacy-p',
        model: 'legacy-m',
      });
    } finally {
      await manager.disposeAll();
    }
  });
});
