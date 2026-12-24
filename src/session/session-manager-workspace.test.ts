import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionManager } from './session-manager.js';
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
