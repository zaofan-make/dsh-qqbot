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
    opts?: {
      withSessionsService?: boolean;
      liveAgent?: DshAgentHandle['agent'];
      onResume?: (args: { resumeSessionId: string; setup?: (ctx: unknown) => Promise<void> | void }) => Promise<DshAgentHandle>;
    },
  ) {
    const ctx = {
      get: (name: string) => {
        if (name === 'agentPresets') return presetsSvc;
        if (name === 'sessions' && opts?.withSessionsService) return { fork: vi.fn() };
        return undefined;
      },
    };
    const createdAgents: Array<{ sessionId: string; agentPreset?: string; agent: ReturnType<typeof makeAgent>['agent'] }> = [];
    let seq = 0;
    const agents: DshAgentRegistry = {
      get: () => opts?.liveAgent,
      resume: vi.fn(async (args) => {
        if (opts?.onResume) return opts.onResume(args);
        throw new Error('no existing session');
      }),
      create: vi.fn(async ({ sessionId, meta, setup }) => {
        seq += 1;
        const sid = sessionId || `sess-preset-${seq}`;
        const built = makeAgent(sid, ctx);
        if (typeof setup === 'function') await setup(built.agent.ctx);
        createdAgents.push({ sessionId: sid, agentPreset: meta?.agentPreset, agent: built.agent });
        return built.handle;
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
    return {
      manager,
      agents,
      createdAgents,
      getAgent: () => createdAgents[createdAgents.length - 1]?.agent,
      logger,
    };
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

  it('agentPresets.select 抛 agent-preset/locked 时返回 deferred：保持当前会话预设不变，空闲 resume 不提前挂载，仅在 /new 建新会话时消费生效', async () => {
    const root = mkTempRoot('preset-select-locked');
    const lockedErr = Object.assign(new Error('This session has already started'), {
      isDSHRemoteError: true,
      code: 'agent-preset/locked',
    });
    const select = vi.fn(async () => { throw lockedErr; });
    const mount = vi.fn(async () => {});
    const presetsSvc = {
      defaultId: 'default',
      list: async () => [
        { id: 'default', name: '默认' },
        { id: 'whale', name: '鲸鱼娘' },
        { id: 'cat', name: '猫娘' },
      ],
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount,
      select,
    };

    let resumedCount = 0;
    const { manager, createdAgents } = createManagerWithPresets(root, presetsSvc, {}, {
      withSessionsService: true,
      onResume: async ({ resumeSessionId, setup }) => {
        // 仅在首次已建档后的恢复模拟磁盘已有旧会话
        if (createdAgents.length === 0) throw new Error('no existing session');
        resumedCount += 1;
        const built = makeAgent(resumeSessionId, { get: (n: string) => (n === 'agentPresets' ? presetsSvc : undefined) });
        if (typeof setup === 'function') await setup(built.agent.ctx);
        return built.handle;
      },
    });
    try {
      await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      expect(manager.getEffectivePreset('group', 'g1')).toBe('default');
      expect(createdAgents).toHaveLength(1);

      const res = await manager.switchPreset('group', 'g1', 'whale');
      expect(res).toBe('deferred');
      // 当前正在运行的会话仍保持 default，不被误改
      expect(manager.getEffectivePreset('group', 'g1')).toBe('default');
      expect(manager.getPendingPreset('group', 'g1')).toBe('whale');
      expect(manager.getStatus('group', 'g1').nextPreset).toBe('whale');

      // 模拟空闲回收：从内存摘除活跃记录后再来消息触发 resume → 必须沿用旧会话 default，绝不把 pending whale 挂到旧会话！
      const sessionsMap = (manager as unknown as { sessions: Map<string, unknown> }).sessions;
      const key = 'qqbot:bot1:group:g1';
      sessionsMap.delete(key);
      mount.mockClear();
      await manager.getOrCreate('group', 'g1', 'u1', { scope: 'group', targetId: 'g1' });
      expect(resumedCount).toBe(1);
      expect(mount).toHaveBeenCalledWith(expect.anything(), 'default');
      expect(manager.getEffectivePreset('group', 'g1')).toBe('default');
      expect(manager.getPendingPreset('group', 'g1')).toBe('whale');

      // 嵌套 cause 中的 code 也应被准确识别为 locked → deferred 并更新待生效记录为 cat
      select.mockRejectedValueOnce(new Error('wrapped', { cause: { code: 'agent-preset/locked' } }));
      expect(await manager.switchPreset('group', 'g1', 'cat')).toBe('deferred');
      expect(manager.getPendingPreset('group', 'g1')).toBe('cat');

      // 下次调用 startNewSession（无参 /new 或 /bot-new）真正新建 Agent，并挂载 cat
      mount.mockClear();
      const startRes = await manager.startNewSession('group', 'g1', false);
      expect(startRes).toBe('forked');
      expect(createdAgents).toHaveLength(2);
      expect(createdAgents[1]?.agentPreset).toBe('cat');
      expect(mount).toHaveBeenCalledWith(expect.anything(), 'cat');
      expect(manager.getStatus('group', 'g1').active).toBe(true);
      expect(manager.getStatus('group', 'g1').preset).toBe('cat');
      expect(manager.getEffectivePreset('group', 'g1')).toBe('cat');
      expect(manager.getPendingPreset('group', 'g1')).toBeUndefined();
    } finally {
      await manager.disposeAll();
    }
  });

  it('借用宿主活 Agent（无 agentPreset）时 deferred 仍保留待生效预设，且不把它冒充为当前预设', async () => {
    const root = mkTempRoot('preset-adopted-pending');
    const lockedErr = Object.assign(new Error('This session has already started'), { code: 'agent-preset/locked' });
    const presetsSvc = {
      defaultId: 'default',
      list: async () => [
        { id: 'default', name: '默认' },
        { id: 'whale', name: '鲸鱼娘' },
      ],
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount: async () => {},
      select: vi.fn(async () => { throw lockedErr; }),
    };
    const adopted = makeAgent('sess-adopted-1', { get: (n: string) => (n === 'agentPresets' ? presetsSvc : undefined) });
    const { manager } = createManagerWithPresets(root, presetsSvc, {}, { liveAgent: adopted.agent });
    try {
      await manager.getOrCreate('group', 'g-adopt', 'u1', { scope: 'group', targetId: 'g-adopt' });
      expect(await manager.switchPreset('group', 'g-adopt', 'whale')).toBe('deferred');
      // 借用活 Agent 未知当前预设 → 不应把待生效 whale 错标成当前预设
      expect(manager.getEffectivePreset('group', 'g-adopt')).toBeUndefined();
      expect(manager.getPendingPreset('group', 'g-adopt')).toBe('whale');
      expect(manager.getStatus('group', 'g-adopt').nextPreset).toBe('whale');
    } finally {
      await manager.disposeAll();
    }
  });

  it('model-prefs.json 写盘失败时 switchPreset 绝不伪报 recorded/deferred 成功', async () => {
    const { writeFileSync } = await import('node:fs');
    const root = mkTempRoot('preset-write-fail');
    // 把 .qqbot 占位成普通文件，强制触发 PrefsStore.write() 失败
    writeFileSync(resolve(root, '.qqbot'), 'not-a-dir', 'utf8');
    const presetsSvc = {
      defaultId: 'default',
      list: async () => [{ id: 'whale', name: '鲸鱼娘' }],
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount: async () => {},
      select: vi.fn(async () => { throw Object.assign(new Error('locked'), { code: 'agent-preset/locked' }); }),
    };
    const { manager } = createManagerWithPresets(root, presetsSvc);
    try {
      expect(await manager.switchPreset('group', 'g-ro', 'whale')).toBe('recompose-failed');
    } finally {
      await manager.disposeAll();
    }
  });

  it('无活跃会话时 switchPreset 直接记录到 model-prefs.json（返回 recorded），下次开会话自动启用', async () => {
    const root = mkTempRoot('preset-record-no-session');
    const presetsSvc = {
      defaultId: 'default',
      list: async () => [
        { id: 'default', name: '默认' },
        { id: 'whale', name: '鲸鱼娘' },
      ],
      resolve: async (id?: string) => ({ id: id || 'default' }),
      mount: async () => {},
      select: vi.fn(async () => 'whale'),
    };

    const { manager } = createManagerWithPresets(root, presetsSvc);
    try {
      const res = await manager.switchPreset('group', 'g-new', 'whale');
      expect(res).toBe('recorded');
      expect(manager.getRecordedPreset('group', 'g-new')).toBe('whale');
      expect(manager.getEffectivePreset('group', 'g-new')).toBe('whale');

      // 随后首次开会话自动按 whale 挂载
      await manager.getOrCreate('group', 'g-new', 'u1', { scope: 'group', targetId: 'g-new' });
      expect(manager.getEffectivePreset('group', 'g-new')).toBe('whale');
      expect(manager.getPendingPreset('group', 'g-new')).toBeUndefined();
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

  it('/preset 命令与按钮卡片在收到 deferred / recorded 时给出清晰的记录式提示，卡片展示待生效预设', async () => {
    const fakeManager = {
      listPresets: vi.fn(async () => [
        { id: 'default', name: '默认' },
        { id: 'whale', name: '鲸鱼娘' },
      ]),
      switchPreset: vi.fn(async () => 'deferred' as const),
      getEffectivePreset: vi.fn(() => 'default'),
      getPendingPreset: vi.fn(() => 'whale'),
    };

    // 1. /preset 命令（deferred）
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
    expect(String(reply)).toContain('已为本会话记录预设');
    expect(String(reply)).toContain('/new');

    // 2. PresetSwitcherController 发卡展示当前生效与下次新会话预设
    const sendMarkdown = vi.fn(async () => {});
    const sendMarkdownWithKeyboard = vi.fn(async () => {});
    const ctrl = new PresetSwitcherController(
      fakeManager as never,
      { sendMarkdown, sendMarkdownWithKeyboard } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      () => ['u1'],
    );
    await ctrl.sendCard({ scope: 'group', targetId: 'g1' } as never, 'group', 'g1', 0);
    expect(sendMarkdownWithKeyboard).toHaveBeenCalledTimes(1);
    const cardMd = String((sendMarkdownWithKeyboard.mock.calls[0] as unknown[])[1]);
    expect(cardMd).toContain('当前生效');
    expect(cardMd).toContain('下次新会话');
    expect(cardMd).toContain('whale');

    // 3. PresetSwitcherController 按钮点击（deferred）
    const handled = await ctrl.handleInteraction(
      {
        message_id: 'card-1',
        group_member_openid: 'u1',
        data: { type: 11, resolved: { button_data: 'ps:0:1' } },
      },
      { scope: 'group', targetId: 'g1', msgId: 'card-1' } as never,
      'group',
      'g1',
    );
    expect(handled).toBe(true);
    expect(sendMarkdown).toHaveBeenCalledTimes(1);
    const sentText = String((sendMarkdown.mock.calls[0] as unknown[])[1]);
    expect(sentText).toContain('已为本会话记录预设');
    expect(sentText).toContain('/new');
  });
});
