import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../types.js';
import type { DshAgentRegistry } from '../session/types.js';
import {
  discoverOfficialBots,
  fromImMessageEvent,
  getOfficialNameProvider,
  getOfficialPlatformProfile,
  installOfficialImBridge,
  mountManagedTelegramBot,
  type ImMessageEventLike,
  type ImServiceLike,
} from './index.js';
import {
  ensureRootTelegramStore,
  isCordisFiberDisposed,
  mountCordisPlugin,
} from './telegram-host.js';

function createLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dsh-tg-host-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Telegram official IM bridge adaptations', () => {
  it('maps Satori numeric Status enum (0..4) in discoverOfficialBots and displays @username fallback', () => {
    const fakeRoot = {
      get: () => undefined,
      bots: [
        {
          platform: 'telegram',
          selfId: '1234567890',
          status: 1, // Status.ONLINE
          username: 'sample_test_bot',
          user: { name: '测试机器人' },
        },
        {
          platform: 'telegram',
          selfId: '100001',
          status: 4, // Status.RECONNECT
          username: 'testbot',
        },
      ],
    } as unknown as Context;

    const list = discoverOfficialBots(fakeRoot);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      satoriId: 'telegram:1234567890',
      platform: 'telegram',
      selfId: '1234567890',
      state: 'online',
      label: '测试机器人',
      source: 'satoriBots',
    });
    expect(list[1]).toMatchObject({
      satoriId: 'telegram:100001',
      state: 'reconnecting',
      label: '@testbot',
      source: 'satoriBots',
    });
  });

  it('strips @botusername in Telegram group mentions and parses /cmd@botusername only for own bot', () => {
    const makeEv = (text: string, mentionsSelf = false): ImMessageEventLike => ({
      bot: {
        id: 'telegram:1234567890',
        platform: 'telegram',
        selfId: '1234567890',
        username: 'sample_test_bot',
        user: { name: '测试机器人' },
      } as unknown as ImMessageEventLike['bot'],
      message: {
        id: 'msg-1',
        key: 'telegram:1234567890|msg-1',
        chat: {
          key: 'telegram:1234567890|-1001234567890',
          bot: 'telegram:1234567890',
          ref: { id: '-1001234567890', type: 'group' },
        },
        text,
        mentions: { self: mentionsSelf },
        sender: { id: '42', name: 'Alice' },
      },
    });

    const e1 = fromImMessageEvent(
      makeEv('@sample_test_bot @alice 帮我查一下', true),
      '测试机器人',
      ['sample_test_bot'],
    );
    expect(e1.wasMentioned).toBe(true);
    expect(e1.text).toBe('@alice 帮我查一下');

    const e2 = fromImMessageEvent(
      makeEv('/new@sample_test_bot', false),
      '测试机器人',
      ['sample_test_bot'],
    );
    expect(e2.command).toEqual({ name: 'new', rawInput: '' });

    // Command addressed to a different bot must NOT be claimed as a slash command for our bot
    const e3 = fromImMessageEvent(
      makeEv('/new@otherbot arg1', false),
      '测试机器人',
      ['sample_test_bot'],
    );
    expect(e3.command).toBeUndefined();
  });

  it('auto-registers and withdraws im.sources.provide for claimed standalone satoriBots (Telegram)', async () => {
    const provided: Array<Record<string, unknown>> = [];
    const disposedIds: string[] = [];
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    const imService = {
      sources: {
        list: () => [],
        provide(source: Record<string, unknown>) {
          provided.push(source);
          return () => disposedIds.push(String(source.id));
        },
      },
      send: vi.fn(),
      stream: vi.fn(),
    } as unknown as ImServiceLike;

    const fakeRoot = {
      root: undefined as unknown,
      bots: [
        {
          id: 'telegram:1234567890',
          platform: 'telegram',
          selfId: '1234567890',
          status: 1,
          username: 'sample_test_bot',
        },
      ],
      get(name: string) {
        if (name === 'im') return imService;
        return undefined;
      },
      on(ev: string, fn: (...args: unknown[]) => void) {
        const arr = listeners.get(ev) ?? [];
        arr.push(fn);
        listeners.set(ev, arr);
        return () => {
          const cur = listeners.get(ev);
          if (cur) {
            const idx = cur.indexOf(fn);
            if (idx >= 0) cur.splice(idx, 1);
          }
        };
      },
    };
    fakeRoot.root = fakeRoot;

    const fakeAgents = {
      create: vi.fn(),
      list: vi.fn(() => []),
    } as unknown as DshAgentRegistry;

    const td = makeTempDir();
    const handle = installOfficialImBridge(
      fakeRoot as unknown as Context,
      fakeAgents,
      {
        appId: '1234567890',
        appSecret: '',
        transport: 'official-im',
        platform: 'telegram',
        officialSatoriId: 'telegram:1234567890',
        cwd: td,
        dataRoot: td,
      } as never,
      createLogger(),
      {
        ownedByInstance: true,
        claimsOverride: ['telegram:1234567890'],
      },
    );

    expect(
      provided.some(
        (s) =>
          s.id === 'qqbot-claim:telegram:1234567890'
          && s.bot === 'telegram:1234567890'
          && s.writable === true,
      ),
    ).toBe(true);
    await handle.dispose();
    expect(disposedIds).toContain('qqbot-claim:telegram:1234567890');
  });

  it('does not widen an existing external restricted source on satoriBots unless officialImProvideSource is explicitly set', async () => {
    const provided: Array<Record<string, unknown>> = [];
    const imService = {
      sources: {
        list: () => [{ id: 'admin-restricted', bot: 'telegram:1234567890', chats: ['-100999'], users: [] }],
        provide(source: Record<string, unknown>) {
          provided.push(source);
          return () => {};
        },
      },
      send: vi.fn(),
      stream: vi.fn(),
    } as unknown as ImServiceLike;

    const fakeRoot = {
      root: undefined as unknown,
      bots: [{ id: 'telegram:1234567890', platform: 'telegram', selfId: '1234567890', status: 1 }],
      get(name: string) { return name === 'im' ? imService : undefined; },
      on: () => () => {},
    };
    fakeRoot.root = fakeRoot;

    const td = makeTempDir();
    const handle = installOfficialImBridge(
      fakeRoot as unknown as Context,
      { create: vi.fn(), list: vi.fn(() => []) } as unknown as DshAgentRegistry,
      {
        appId: '1234567890',
        appSecret: '',
        transport: 'official-im',
        platform: 'telegram',
        officialSatoriId: 'telegram:1234567890',
        cwd: td,
        dataRoot: td,
      } as never,
      createLogger(),
      { ownedByInstance: true, claimsOverride: ['telegram:1234567890'] },
    );

    expect(provided).toHaveLength(0);
    await handle.dispose();
  });

  it('fails closed when im.sources cannot enumerate existing sources unless officialImProvideSource is true', async () => {
    const provided: Array<Record<string, unknown>> = [];
    const imService = {
      sources: {
        provide(source: Record<string, unknown>) {
          provided.push(source);
          return () => {};
        },
      },
      send: vi.fn(),
      stream: vi.fn(),
    } as unknown as ImServiceLike;

    const fakeRoot = {
      root: undefined as unknown,
      bots: [{ id: 'telegram:1234567890', platform: 'telegram', selfId: '1234567890', status: 1 }],
      get(name: string) { return name === 'im' ? imService : undefined; },
      on: () => () => {},
    };
    fakeRoot.root = fakeRoot;

    const td = makeTempDir();
    const handle = installOfficialImBridge(
      fakeRoot as unknown as Context,
      { create: vi.fn(), list: vi.fn(() => []) } as unknown as DshAgentRegistry,
      {
        appId: '1234567890',
        appSecret: '',
        transport: 'official-im',
        platform: 'telegram',
        officialSatoriId: 'telegram:1234567890',
        cwd: td,
        dataRoot: td,
      } as never,
      createLogger(),
      { ownedByInstance: true, claimsOverride: ['telegram:1234567890'] },
    );

    expect(provided).toHaveLength(0);
    await handle.dispose();
  });

  it('includes MTProto MESSAGE_ID_INVALID and REPLY_MESSAGE_ID_INVALID in telegram profile quoteErrorPatterns', () => {
    const p1 = getOfficialPlatformProfile('telegram');
    const p2 = getOfficialPlatformProfile('tg');
    expect(p1.quoteErrorPatterns.some((re) => re.test('RPCError: 400 MESSAGE_ID_INVALID'))).toBe(true);
    expect(p1.quoteErrorPatterns.some((re) => re.test('REPLY_MESSAGE_ID_INVALID'))).toBe(true);
    expect(p2.quoteErrorPatterns.some((re) => re.test('MESSAGE_ID_INVALID'))).toBe(true);
  });

  it('OfficialNameResolver uses TELEGRAM_NAME_PROVIDER via bot.client fallback and fails soft', async () => {
    const fakeBot = {
      platform: 'telegram',
      selfId: '1234567890',
      client: {
        getUsers: vi.fn(async () => [{ displayName: '测试用户', username: 'testuser' }]),
        getChat: vi.fn(async () => ({ title: '猫猫测试群' })),
      },
    };
    const provider = getOfficialNameProvider('telegram');
    const callCtx = {
      platform: 'telegram',
      satoriId: 'telegram:1234567890',
      im: undefined,
      bot: fakeBot as never,
      logger: createLogger(),
    };

    const u = await provider.fetchUserName!(callCtx, '123456');
    expect(u).toBe('测试用户');

    const g = await provider.fetchChatName!(callCtx, '-1001234567890', 'group');
    expect(g).toBe('猫猫测试群');
  });

  it('mountManagedTelegramBot skips hosting (reusedExternal=true) when root.bots already holds the same satoriId', async () => {
    const logger = createLogger();
    const fakeRoot = {
      root: undefined as unknown,
      bots: [{ id: 'telegram:1234567890', platform: 'telegram', selfId: '1234567890' }],
      get: () => undefined,
    };
    fakeRoot.root = fakeRoot;

    const handle = await mountManagedTelegramBot(
      fakeRoot as unknown as Context,
      {
        enabled: true,
        botToken: ['1234567890', 'FAKE_TEST_SECRET_VALUE_00001'].join(':'),
        apiId: 123456,
        apiHash: '0123456789abcdef0123456789abcdef',
        proxy: 'http://127.0.0.1:29290',
      },
      logger,
    );
    expect(handle.reusedExternal).toBe(true);
    expect(handle.satoriId).toBe('telegram:1234567890');
    expect(handle.proxyDisplay).toBe('http://127.0.0.1:29290');
    await handle.dispose();
  });

  it('mountManagedTelegramBot reads root.get("satori").bots without throwing when direct root.bots getter throws', async () => {
    const logger = createLogger();
    const fakeRoot = {
      root: undefined as unknown,
      get bots() {
        throw new Error('cannot get property "bots" without inject');
      },
      get(name: string) {
        if (name === 'satori') {
          return { bots: [{ id: 'telegram:1234567890', platform: 'telegram', selfId: '1234567890' }] };
        }
        return undefined;
      },
    };
    fakeRoot.root = fakeRoot;

    const handle = await mountManagedTelegramBot(
      fakeRoot as unknown as Context,
      {
        enabled: true,
        botToken: ['1234567890', 'FAKE_TEST_SECRET_VALUE_00001'].join(':'),
        mode: 'bot-api',
      },
      logger,
    );
    expect(handle.reusedExternal).toBe(true);
    expect(handle.satoriId).toBe('telegram:1234567890');
    await handle.dispose();
  });

  it('mountCordisPlugin prefers Cordis 0.4.1+ ctx.use() and falls back to legacy ctx.plugin()', () => {
    const useFn = vi.fn(() => ({ isDisposed: false }));
    const pluginFn = vi.fn(() => ({ disposed: false }));
    const fakePlugin = { name: 'demo' };

    // 1. Both exist → prefers ctx.use()
    const f1 = mountCordisPlugin({ use: useFn, plugin: pluginFn }, fakePlugin, { a: 1 }, 'missing');
    expect(useFn).toHaveBeenCalledWith(fakePlugin, { a: 1 });
    expect(pluginFn).not.toHaveBeenCalled();
    expect(isCordisFiberDisposed(f1)).toBe(false);

    // 2. Only legacy ctx.plugin() exists → falls back cleanly
    const f2 = mountCordisPlugin({ plugin: pluginFn }, fakePlugin, { b: 2 }, 'missing');
    expect(pluginFn).toHaveBeenCalledWith(fakePlugin, { b: 2 });
    expect(isCordisFiberDisposed(f2)).toBe(false);

    // 3. Neither exists → throws descriptive error
    expect(() => mountCordisPlugin({}, fakePlugin, {}, 'no mount method')).toThrow('no mount method');

    // 4. isCordisFiberDisposed recognizes both isDisposed (0.4.1+) and disposed (legacy)
    expect(isCordisFiberDisposed({ isDisposed: true })).toBe(true);
    expect(isCordisFiberDisposed({ disposed: true })).toBe(true);
    expect(isCordisFiberDisposed(undefined)).toBe(false);
  });

  it('ensureRootTelegramStore uses ctx.use(), fast-fails on PromiseLike<Fiber> rejection and retries cleanly', async () => {
    const logger = createLogger();
    let storeSvc: unknown;
    const failedDispose = vi.fn(async () => {});
    let callCount = 0;

    const fakeRoot = {
      get: (name: string) => (name === 'telegram-store' ? storeSvc : undefined),
      use: vi.fn(() => {
        callCount += 1;
        if (callCount === 1) {
          // 第一次模拟 Cordis 0.4.1+ PromiseLike<Fiber> 启动抛错
          return {
            isDisposed: false,
            dispose: failedDispose,
            then: (_onFulfilled: unknown, onRejected?: (err: unknown) => unknown) =>
              Promise.reject(new Error('store init boom')).then(undefined, onRejected),
          };
        }
        // 第二次成功挂载并提供 telegram-store 服务
        storeSvc = { ok: true };
        return {
          isDisposed: false,
          dispose: vi.fn(async () => {}),
          then: (onFulfilled?: (v: unknown) => unknown) => Promise.resolve(undefined).then(onFulfilled),
        };
      }),
    };

    const loadStore = vi.fn(async () => ({ name: 'fake-store' }));

    // 第一次快速失败并清理残留 fiber + 释放锁
    await expect(
      ensureRootTelegramStore(fakeRoot as unknown as Context, loadStore, logger),
    ).rejects.toThrow('store init boom');
    expect(failedDispose).toHaveBeenCalledTimes(1);

    // 第二次重试正常通过 ctx.use() 挂载成功
    await ensureRootTelegramStore(fakeRoot as unknown as Context, loadStore, logger);
    expect(fakeRoot.use).toHaveBeenCalledTimes(2);
  });

  it('ensureRootTelegramStore preserves resolved Fiber from plain Promise<Fiber>, blocks overlap while unsettled, and cleans up late resolution', async () => {
    const logger = createLogger();
    let storeSvc: unknown;
    const resolvedDispose = vi.fn(async () => {});
    let resolveLate!: (f: unknown) => void;
    let callCount = 0;
    const fakeRoot = {
      get: (name: string) => (name === 'telegram-store' ? storeSvc : undefined),
      // 首次返回尚未解析的普通 Promise<Fiber>（Promise 自身没有 dispose），且在超时后才解析
      use: vi.fn(() => {
        callCount += 1;
        if (callCount === 1) return new Promise((resolve) => { resolveLate = resolve; });
        storeSvc = { ok: true };
        return { isDisposed: false, dispose: vi.fn(async () => {}) };
      }),
    };

    await expect(
      ensureRootTelegramStore(
        fakeRoot as unknown as Context,
        async () => ({ name: 'late-store' }),
        logger,
        { timeoutMs: 60, cleanupTimeoutMs: 50 },
      ),
    ).rejects.toThrow('超时未检测到 telegram-store');

    // 原始 Promise<Fiber> 尚未解析前，二次重挂必须被 pendingCleanup 拦住（带可自动重试关键词）
    await expect(
      ensureRootTelegramStore(
        fakeRoot as unknown as Context,
        async () => ({ name: 'late-store' }),
        logger,
        { timeoutMs: 60, cleanupTimeoutMs: 40 },
      ),
    ).rejects.toThrow('已中止本次重挂载');
    expect(fakeRoot.use).toHaveBeenCalledTimes(1);

    // 超时清理之后 Promise 才解析出真正的 Fiber → 立刻补清该 Fiber，清理完成后自动允许重试成功
    resolveLate({ isDisposed: false, dispose: resolvedDispose });
    await vi.waitFor(() => expect(resolvedDispose).toHaveBeenCalledTimes(1));

    await ensureRootTelegramStore(
      fakeRoot as unknown as Context,
      async () => ({ name: 'late-store' }),
      logger,
      { timeoutMs: 200, cleanupTimeoutMs: 100 },
    );
    expect(fakeRoot.use).toHaveBeenCalledTimes(2);
  });

  it('ensureRootTelegramStore bounds hanging dispose(), surfaces original timeout, blocks overlap, and recovers once cleaned', async () => {
    const logger = createLogger();
    let storeSvc: unknown;
    let releaseDispose!: () => void;
    let callCount = 0;

    const fakeRoot = {
      get: (name: string) => (name === 'telegram-store' ? storeSvc : undefined),
      use: vi.fn(() => {
        callCount += 1;
        if (callCount === 1) {
          return {
            isDisposed: false,
            dispose: () => new Promise<void>((resolve) => { releaseDispose = resolve; }),
          };
        }
        storeSvc = { ok: true };
        return { isDisposed: false, dispose: vi.fn(async () => {}) };
      }),
    };

    // 1. 首次挂载超时且 dispose() 卡住：仍应在有限时间内抛出原超时错误，绝不死锁
    const t0 = Date.now();
    await expect(
      ensureRootTelegramStore(
        fakeRoot as unknown as Context,
        async () => ({ name: 'hung-store' }),
        logger,
        { timeoutMs: 60, cleanupTimeoutMs: 60 },
      ),
    ).rejects.toThrow('超时未检测到 telegram-store');
    expect(Date.now() - t0).toBeLessThan(1500);

    // 2. 清理未结束前，即使旧挂载短暂注册过服务，也必须先等 pendingCleanup，不得误判为外部实例或并发双挂
    storeSvc = { transientFromOldMount: true };
    await expect(
      ensureRootTelegramStore(
        fakeRoot as unknown as Context,
        async () => ({ name: 'hung-store' }),
        logger,
        { timeoutMs: 60, cleanupTimeoutMs: 40 },
      ),
    ).rejects.toThrow('清理尚未完成');
    expect(fakeRoot.use).toHaveBeenCalledTimes(1);

    // 3. 后台清理结束（旧短暂服务已撤掉）后，重试自动恢复成功
    storeSvc = undefined;
    releaseDispose();
    await ensureRootTelegramStore(
      fakeRoot as unknown as Context,
      async () => ({ name: 'hung-store' }),
      logger,
      { timeoutMs: 200, cleanupTimeoutMs: 100 },
    );
    expect(fakeRoot.use).toHaveBeenCalledTimes(2);
  });

  it('ensureRootTelegramStore reports early-disposed fiber distinct from timeout', async () => {
    const logger = createLogger();
    const fakeRoot = {
      get: () => undefined,
      use: vi.fn(() => ({ isDisposed: true, dispose: vi.fn(async () => {}) })),
    };

    const t0 = Date.now();
    await expect(
      ensureRootTelegramStore(
        fakeRoot as unknown as Context,
        async () => ({ name: 'early-exit-store' }),
        logger,
        { timeoutMs: 4000, cleanupTimeoutMs: 100 },
      ),
    ).rejects.toThrow('提前退出/已释放');
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('ensureRootTelegramStore fast-fails even when ready Promise rejects with a falsy value', async () => {
    const logger = createLogger();
    const fakeRoot = {
      get: () => undefined,
      use: vi.fn(() => ({
        isDisposed: false,
        dispose: vi.fn(async () => {}),
        then: (_onFulfilled: unknown, onRejected?: (err: unknown) => unknown) =>
          Promise.reject('').then(undefined, onRejected),
      })),
    };

    const t0 = Date.now();
    await expect(
      ensureRootTelegramStore(
        fakeRoot as unknown as Context,
        async () => ({ name: 'falsy-reject-store' }),
        logger,
        { timeoutMs: 4000, cleanupTimeoutMs: 100 },
      ),
    ).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});
