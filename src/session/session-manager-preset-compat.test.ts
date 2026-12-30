import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { presetSwitchCommand } from '../commands/session.js';
import { PresetSwitcherController } from '../features/preset-switcher.js';
import { readSlimBinding, slimSessionFile } from '../slim/session-store.js';
import { SessionManager } from './session-manager.js';
import type { DshAgentHandle, DshAgentRegistry } from './types.js';

// 隔离 homedir，防止 PrefsStore 接触真实主目录
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => resolve('.tmp/fake-home-preset-compat') };
});

function makeAgent(sessionId: string, ctx: unknown) {
  const agent = {
    id: sessionId,
    ctx: ctx as DshAgentHandle['agent']['ctx'],
    session: { id: sessionId },
    cancel: vi.fn(),
    followup: vi.fn(),
    whenIdle: async () => {},
  };
  const handle: DshAgentHandle = {
    agent: agent as unknown as DshAgentHandle['agent'],
    dispose: vi.fn(async () => {}),
  };
  return { agent, handle };
}

describe('DSH 0.4.1+ agentPresets.select 兼容与锁定态提示', () => {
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

  function createManagerWithPresets(
    root: string,
    presetsSvc: Record<string, unknown>,
    extraCfg: Record<string, unknown> = {},
  ) {
    const ctx = {
      get: (name: string) => (name === 'agentPresets' ? presetsSvc : undefined),
    };
    let createdAgent: ReturnType<typeof makeAgent> | undefined;
    const agents: DshAgentRegistry = {
      get: () => undefined,
      resume: vi.fn(async () => { throw new Error('no existing session'); }),
      create: vi.fn(async ({ setup }) => {
        createdAgent = makeAgent('sess-preset-1', ctx);
        if (typeof setup === 'function') await setup(createdAgent.agent.ctx);
        return createdAgent.handle;
      }),
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    type Args = ConstructorParameters<typeof SessionManager>;
    const manager = new SessionManager(
      ctx as Args[0],
      agents,
      { appId: 'bot1', cwd: root, dataRoot: root, sessionIdleTimeout: 0, ...extraCfg } as Args[2],
      logger,
    );
    return { manager, getAgent: () => createdAgent?.agent, logger };
  }

  it('优先调用 DSH 0.4.1+ agentPresets.select(agent, id) 并采纳返回的规范预设 ID（含持久化与 slim 快照）', async () => {
    const root = mkTempRoot('preset-select-ok');
    const select = vi.fn(async () => 'whale-canonical');
    const recompose = vi.fn(async () => {});
    const presetsSvc = {
      defaultId: 'default',
      list: async () => [
        { id: 'default', name: '默认' },
        { id: 'whale', name: '鲸鱼娘' },
      ],
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount: async () => {},
      select,
      recompose,
    };

    const { manager, getAgent } = createManagerWithPresets(root, presetsSvc, {
      toolSlim: { enabled: true, tone: 'minimal', toneScope: 'guidance', injectBaseTone: true },
    });
    try {
      await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      const res = await manager.switchPreset('group', 'g1', 'whale');
      expect(res).toBe('ok');
      expect(select).toHaveBeenCalledTimes(1);
      expect(select).toHaveBeenCalledWith(getAgent(), 'whale');
      expect(recompose).not.toHaveBeenCalled();
      expect(manager.getEffectivePreset('group', 'g1')).toBe('whale-canonical');

      // 直接核验持久化 modelResolver 覆盖值（不依赖 record.agentPreset 短路）
      const key = 'qqbot:bot1:group:g1';
      const persistedPreset = (
        manager as unknown as { modelResolver: { getSessionPreset: (k: string) => string | undefined } }
      ).modelResolver.getSessionPreset(key);
      expect(persistedPreset).toBe('whale-canonical');

      // 直接核验 slim 快照文件中的 presetId 同步更新为规范 ID
      const sessions = (manager as unknown as { sessions: Map<string, { sessionId: string }> }).sessions;
      const realSessionId = sessions.get(key)!.sessionId;
      const slimSnap = readSlimBinding(slimSessionFile(root, { appId: 'bot1' }), realSessionId);
      expect(slimSnap.status).toBe('found');
      if (slimSnap.status === 'found') {
        expect(slimSnap.binding.presetId).toBe('whale-canonical');
      }
    } finally {
      await manager.disposeAll();
    }
  });

  it('switchPreset 等待期间若并发 /new 重建了会话，放弃写回旧预设', async () => {
    const root = mkTempRoot('preset-select-stale');
    let releaseSelect!: (v: string) => void;
    const select = vi.fn(() => new Promise<string>((resolve) => { releaseSelect = resolve; }));
    const presetsSvc = {
      defaultId: 'default',
      list: async () => [
        { id: 'default', name: '默认' },
        { id: 'whale', name: '鲸鱼娘' },
        { id: 'cat', name: '猫娘' },
      ],
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount: async () => {},
      select,
    };

    const { manager } = createManagerWithPresets(root, presetsSvc);
    try {
      await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      const key = 'qqbot:bot1:group:g1';

      const pendingSwitch = manager.switchPreset('group', 'g1', 'whale');
      // 等待 switchPreset 进入 await presets.select(...)
      await vi.waitFor(() => expect(select).toHaveBeenCalledTimes(1));

      // 模拟并发 /new cat 原地更新同一 record 为新会话与新预设
      const sessions = (manager as unknown as { sessions: Map<string, { sessionId: string; agent: unknown; agentPreset?: string }> }).sessions;
      const rec = sessions.get(key)!;
      rec.sessionId = 'sess-new-2';
      rec.agent = makeAgent('sess-new-2', {}).agent;
      rec.agentPreset = 'cat';
      (manager as unknown as { modelResolver: { setSessionPreset: (k: string, p: string) => void } })
        .modelResolver.setSessionPreset(key, 'cat');

      releaseSelect('whale');
      expect(await pendingSwitch).toBe('stale');
      // 新会话预设与持久化记录均未被旧 switchPreset 覆写
      expect(rec.agentPreset).toBe('cat');
      const persisted = (
        manager as unknown as { modelResolver: { getSessionPreset: (k: string) => string | undefined } }
      ).modelResolver.getSessionPreset(key);
      expect(persisted).toBe('cat');
    } finally {
      await manager.disposeAll();
    }
  });

  it('hasPreset 等待期间换代返回 stale；借用记录重建仍指向同 agent/sessionId 时正常成功；换代后旧 select 报错也返回 stale', async () => {
    const root = mkTempRoot('preset-select-stale-edges');
    let releaseList!: () => void;
    let blockList = false;
    let rejectSelect!: (e: unknown) => void;
    let selectMode: 'ok' | 'reject' = 'ok';
    const select = vi.fn(() => {
      if (selectMode === 'reject') {
        return new Promise<string>((_res, rej) => { rejectSelect = rej; });
      }
      return Promise.resolve('whale');
    });
    const presetsSvc = {
      defaultId: 'default',
      list: async () => {
        if (blockList) {
          await new Promise<void>((r) => { releaseList = r; });
        }
        return [
          { id: 'default', name: '默认' },
          { id: 'whale', name: '鲸鱼娘' },
        ];
      },
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount: async () => {},
      select,
    };

    const { manager } = createManagerWithPresets(root, presetsSvc);
    try {
      await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      const key = 'qqbot:bot1:group:g1';
      const sessions = (manager as unknown as { sessions: Map<string, { sessionId: string; agent: unknown; agentPreset?: string }> }).sessions;

      // 1. 借用记录对象被重建，但仍指向同一 agent 与 sessionId → 仍视为同一会话并更新新记录
      const oldRec = sessions.get(key)!;
      const clonedRec = { ...oldRec };
      select.mockImplementationOnce(async () => {
        sessions.set(key, clonedRec);
        return 'whale';
      });
      expect(await manager.switchPreset('group', 'g1', 'whale')).toBe('ok');
      expect(clonedRec.agentPreset).toBe('whale');

      // 2. hasPreset 等待期间会话被 /new 换代 → 返回 stale 且不调用 select
      select.mockClear();
      blockList = true;
      const p1 = manager.switchPreset('group', 'g1', 'default');
      await vi.waitFor(() => expect(releaseList).toBeTypeOf('function'));
      clonedRec.sessionId = 'sess-after-new';
      clonedRec.agent = makeAgent('sess-after-new', {}).agent;
      blockList = false;
      releaseList();
      expect(await p1).toBe('stale');
      expect(select).not.toHaveBeenCalled();

      // 3. select 等待期间会话换代，随后旧 select 抛 agent-preset/locked → 返回 stale 而非误报新会话 locked
      selectMode = 'reject';
      const p2 = manager.switchPreset('group', 'g1', 'default');
      await vi.waitFor(() => expect(rejectSelect).toBeTypeOf('function'));
      clonedRec.sessionId = 'sess-after-new-2';
      clonedRec.agent = makeAgent('sess-after-new-2', {}).agent;
      rejectSelect(Object.assign(new Error('locked'), { code: 'agent-preset/locked' }));
      expect(await p2).toBe('stale');
    } finally {
      await manager.disposeAll();
    }
  });

  it('agentPresets.select 抛 agent-preset/locked 时返回 locked 且不覆写当前预设', async () => {
    const root = mkTempRoot('preset-select-locked');
    const lockedErr = Object.assign(new Error('This session has already started'), {
      isDSHRemoteError: true,
      code: 'agent-preset/locked',
    });
    const select = vi.fn(async () => { throw lockedErr; });
    const presetsSvc = {
      defaultId: 'default',
      list: async () => [
        { id: 'default', name: '默认' },
        { id: 'whale', name: '鲸鱼娘' },
      ],
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount: async () => {},
      select,
    };

    const { manager } = createManagerWithPresets(root, presetsSvc);
    try {
      await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      expect(manager.getEffectivePreset('group', 'g1')).toBe('default');

      const res = await manager.switchPreset('group', 'g1', 'whale');
      expect(res).toBe('locked');
      expect(manager.getEffectivePreset('group', 'g1')).toBe('default');

      // 嵌套 cause 中的 code 也应被准确识别为 locked
      select.mockRejectedValueOnce(new Error('wrapped', { cause: { code: 'agent-preset/locked' } }));
      expect(await manager.switchPreset('group', 'g1', 'whale')).toBe('locked');
    } finally {
      await manager.disposeAll();
    }
  });

  it('agentPresets.select 抛 agent-preset/not-found 时返回 no-preset', async () => {
    const root = mkTempRoot('preset-select-not-found');
    const notFoundErr = Object.assign(new Error('Preset not found'), {
      isDSHRemoteError: true,
      code: 'agent-preset/not-found',
    });
    const presetsSvc = {
      defaultId: 'default',
      list: async () => [{ id: 'whale', name: '鲸鱼娘' }],
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount: async () => {},
      select: vi.fn(async () => { throw notFoundErr; }),
    };

    const { manager } = createManagerWithPresets(root, presetsSvc);
    try {
      await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      expect(await manager.switchPreset('group', 'g1', 'whale')).toBe('no-preset');
    } finally {
      await manager.disposeAll();
    }
  });

  it('旧版宿主无 select 时向下兼容回退 agentPresets.recompose(agent.ctx, id)', async () => {
    const root = mkTempRoot('preset-legacy-recompose');
    const recompose = vi.fn(async () => {});
    const presetsSvc = {
      defaultId: 'default',
      list: async () => [
        { id: 'default', name: '默认' },
        { id: 'whale', name: '鲸鱼娘' },
      ],
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount: async () => {},
      recompose,
    };

    const { manager, getAgent } = createManagerWithPresets(root, presetsSvc);
    try {
      await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      const res = await manager.switchPreset('group', 'g1', 'whale');
      expect(res).toBe('ok');
      expect(recompose).toHaveBeenCalledTimes(1);
      expect(recompose).toHaveBeenCalledWith(getAgent()?.ctx, 'whale');
      expect(manager.getEffectivePreset('group', 'g1')).toBe('whale');
    } finally {
      await manager.disposeAll();
    }
  });

  it('/preset 命令与按钮卡片在收到 locked 时返回明确的 /new <id> 引导', async () => {
    const fakeManager = {
      listPresets: vi.fn(async () => [{ id: 'whale', name: '鲸鱼娘' }]),
      switchPreset: vi.fn(async () => 'locked' as const),
      getEffectivePreset: vi.fn(() => 'default'),
    };

    // 1. /preset 命令
    const cmd = presetSwitchCommand({
      manager: fakeManager as never,
      config: { settingsNs: 'im-qqbot' } as never,
    } as never);
    const reply = await cmd.handler({
      platform: 'qqbot',
      chatType: 'group',
      chatId: 'g1',
      senderId: 'u1',
      command: { name: 'preset', raw: 'whale' },
      raw: { id: 'm1' },
    } as never);
    expect(String(reply)).toContain('已开始对话');
    expect(String(reply)).toContain('/new whale');

    // 2. PresetSwitcherController 按钮点击
    const sendMarkdown = vi.fn(async () => {});
    const ctrl = new PresetSwitcherController(
      fakeManager as never,
      { sendMarkdown } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      () => ['u1'],
    );
    const handled = await ctrl.handleInteraction(
      {
        message_id: 'card-1',
        group_member_openid: 'u1',
        data: { type: 11, resolved: { button_data: 'ps:0:0' } },
      },
      { scope: 'group', targetId: 'g1', msgId: 'card-1' } as never,
      'group',
      'g1',
    );
    expect(handled).toBe(true);
    expect(sendMarkdown).toHaveBeenCalledTimes(1);
    const sentText = String((sendMarkdown.mock.calls[0] as unknown[])[1]);
    expect(sentText).toContain('已开始对话');
    expect(sentText).toContain('/new whale');
  });
});
