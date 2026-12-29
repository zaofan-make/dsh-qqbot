import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionManager } from './session-manager.js';
import type { DshAgentHandle, DshAgentRegistry } from './types.js';

// 隔离 homedir，防止 PrefsStore 接触真实主目录
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => resolve('.tmp/fake-home-resume-model') };
});

type Selection = { provider: string; model: string; reasoningEffort?: string };

function makeManagedAgent(sessionId: string, ctx: unknown, initialRecorded: Selection | null, fallbackOpts?: Selection) {
  let recorded: Selection | null = initialRecorded ? { ...initialRecorded } : null;
  const select = vi.fn((next: Selection) => {
    recorded = { ...next };
  });
  const current = vi.fn(() => {
    if (recorded !== null) return { ...recorded };
    return fallbackOpts?.provider && fallbackOpts?.model ? { ...fallbackOpts } : undefined;
  });
  const agent = {
    id: sessionId,
    ctx: ctx as DshAgentHandle['agent']['ctx'],
    session: { id: sessionId },
    cancel: vi.fn(),
    followup: vi.fn(),
    whenIdle: async () => {},
    model: { current, select },
  };
  const handle: DshAgentHandle = {
    agent: agent as unknown as DshAgentHandle['agent'],
    dispose: vi.fn(async () => {}),
  };
  return { handle, agent, current, select };
}

describe('SessionManager.getOrCreate(resume) 保留会话自身模型，不被全局默认模型覆写', () => {
  const cleanups: string[] = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const dir = cleanups.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function mkTempRoot(prefix: string): string {
    mkdirSync('.tmp', { recursive: true });
    const dir = mkdtempSync(resolve(`.tmp/${prefix}-`));
    cleanups.push(dir);
    return dir;
  }

  it('无 QQ override 时重启 resume：其他会话改过全局 agentDefaultModel，绝不覆写本会话已有模型', async () => {
    const root = mkTempRoot('resume-keep-own');
    // 模拟用户在别的 Web 会话切到了 gpt-6.3-astra，宿主的全局默认随之变为 gpt-6.3-astra
    const globalDefault = { provider: 'dream', model: 'gpt-6.3-astra' };
    const ctx = {
      get: (name: string) => {
        if (name === 'agentDefaultModel') return { currentSelection: () => globalDefault };
        return undefined;
      },
    };

    let resumedMock: ReturnType<typeof makeManagedAgent> | undefined;
    const agents: DshAgentRegistry = {
      get: () => undefined,
      resume: vi.fn(async ({ resumeSessionId, agentOptions }) => {
        // 模拟 DSH 宿主 AgentModel：本会话历史档案里记着 deepseek-chat (low)
        resumedMock = makeManagedAgent(
          resumeSessionId,
          ctx,
          { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'low' },
          agentOptions as Selection | undefined,
        );
        return resumedMock.handle;
      }),
      create: vi.fn(async () => { throw new Error('should not create'); }),
    };

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    type Args = ConstructorParameters<typeof SessionManager>;
    const manager = new SessionManager(
      ctx as Args[0],
      agents,
      { appId: 'bot1', cwd: root, dataRoot: root, sessionIdleTimeout: 0 } as Args[2],
      logger,
    );

    try {
      await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      expect(agents.resume).toHaveBeenCalledTimes(1);
      expect(resumedMock).toBeDefined();
      // 关键断言：绝不调用 agent.model.select 用全局默认覆盖会话原模型！
      expect(resumedMock!.select).not.toHaveBeenCalled();
      expect(manager.getEffectiveModel('group', 'g1')).toEqual({
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        effort: 'low',
      });
    } finally {
      await manager.disposeAll();
    }
  });

  it('实例配置了默认 provider/model 但无会话级 override 时，重启 resume 仍尊重 Web 端切过的会话模型', async () => {
    const root = mkTempRoot('resume-keep-web-over-cfg');
    const ctx = { get: () => undefined };
    let resumedMock: ReturnType<typeof makeManagedAgent> | undefined;
    const agents: DshAgentRegistry = {
      get: () => undefined,
      resume: vi.fn(async ({ resumeSessionId, agentOptions }) => {
        resumedMock = makeManagedAgent(
          resumeSessionId,
          ctx,
          { provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' },
          agentOptions as Selection | undefined,
        );
        return resumedMock.handle;
      }),
      create: vi.fn(async () => { throw new Error('should not create'); }),
    };

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    type Args = ConstructorParameters<typeof SessionManager>;
    const manager = new SessionManager(
      ctx as Args[0],
      agents,
      {
        appId: 'bot2',
        cwd: root,
        dataRoot: root,
        sessionIdleTimeout: 0,
        provider: 'deepseek-official',
        model: 'deepseek-flash',
      } as Args[2],
      logger,
    );

    try {
      await manager.getOrCreate('group', 'g2', 'u1', { scope: 'group', targetId: 'g2' });
      expect(resumedMock!.select).not.toHaveBeenCalled();
      expect(manager.getEffectiveModel('group', 'g2')).toEqual({
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'high',
      });
    } finally {
      await manager.disposeAll();
    }
  });

  it('有 QQ 侧显式 override（/bot-model）时，重启 resume 仍按 override 应用模型', async () => {
    const root = mkTempRoot('resume-apply-override');
    const ctx = {
      get: (name: string) => {
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'dream', model: 'gpt-6.3-astra' }) };
        return undefined;
      },
    };
    let resumedMock: ReturnType<typeof makeManagedAgent> | undefined;
    const agents: DshAgentRegistry = {
      get: () => undefined,
      resume: vi.fn(async ({ resumeSessionId, agentOptions }) => {
        resumedMock = makeManagedAgent(
          resumeSessionId,
          ctx,
          { provider: 'deepseek-official', model: 'deepseek-chat' },
          agentOptions as Selection | undefined,
        );
        return resumedMock.handle;
      }),
      create: vi.fn(async () => { throw new Error('should not create'); }),
    };

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    type Args = ConstructorParameters<typeof SessionManager>;
    const manager = new SessionManager(
      ctx as Args[0],
      agents,
      { appId: 'bot3', cwd: root, dataRoot: root, sessionIdleTimeout: 0 } as Args[2],
      logger,
    );

    try {
      // 模拟此前通过 /bot-model 持久化了会话级 override
      const key = 'qqbot:bot3:group:g3';
      const sid = (manager as unknown as { currentSessionId: (k: string) => string }).currentSessionId(key);
      const resolver = (manager as unknown as {
        modelResolver: { setOverride: (k: string, s: string, r: Selection & { effort?: string }) => void };
      }).modelResolver;
      resolver.setOverride(key, sid, { provider: 'antigravity', model: 'gemini-helium', effort: 'medium' });

      await manager.getOrCreate('group', 'g3', 'u1', { scope: 'group', targetId: 'g3' });
      expect(resumedMock!.select).toHaveBeenCalledTimes(1);
      expect(resumedMock!.select).toHaveBeenCalledWith({
        provider: 'antigravity',
        model: 'gemini-helium',
        reasoningEffort: 'medium',
      });
    } finally {
      await manager.disposeAll();
    }
  });

  it('无 override 且恢复出来的 agent 没有任何模型（空/旧档案）时，回退应用 resumeRoute 兜底', async () => {
    const root = mkTempRoot('resume-empty-fallback');
    const ctx = {
      get: (name: string) => {
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) };
        return undefined;
      },
    };
    let resumedMock: ReturnType<typeof makeManagedAgent> | undefined;
    const agents: DshAgentRegistry = {
      get: () => undefined,
      resume: vi.fn(async ({ resumeSessionId }) => {
        // 模拟极端情况：既无 recordedSelection 也忽略了 agentOptions，导致 current() 返回 undefined
        resumedMock = makeManagedAgent(resumeSessionId, ctx, null, undefined);
        return resumedMock.handle;
      }),
      create: vi.fn(async () => { throw new Error('should not create'); }),
    };

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    type Args = ConstructorParameters<typeof SessionManager>;
    const manager = new SessionManager(
      ctx as Args[0],
      agents,
      { appId: 'bot4', cwd: root, dataRoot: root, sessionIdleTimeout: 0 } as Args[2],
      logger,
    );

    try {
      await manager.getOrCreate('group', 'g4', 'u1', { scope: 'group', targetId: 'g4' });
      expect(resumedMock!.select).toHaveBeenCalledTimes(1);
      expect(resumedMock!.select).toHaveBeenCalledWith({
        provider: 'deepseek-official',
        model: 'deepseek-flash',
      });
    } finally {
      await manager.disposeAll();
    }
  });
});
