import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import type { DshAgent, DshAgentHandle, DshAgentRegistry } from '../session/types.js';
import {
  buildOfficialMediaElement,
  checkQqAppIdCollision,
  createOfficialImSender,
  discoverOfficialBots,
  fromImMessageEvent,
  fromSatoriSession,
  installOfficialImBridge,
  parseOfficialImClaims,
  toOfficialFileUrl,
  type ImConnectorLike,
  type ImMessageEventLike,
  type ImOutcomeLike,
  type ImServiceLike,
  type SatoriSessionLike,
} from './index.js';

function createLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

function createBaseConfig(cwd: string): ImQQBotConfig {
  return {
    appId: '1905708994',
    appSecret: 'qq-secret',
    cwd,
    dataRoot: cwd,
    requireMention: true,
    textChunkLimit: 4000,
    streaming: false,
    sessionIdleTimeout: 30 * 60_000,
    maxQueue: 20,
    processingTimeoutMs: 120_000,
    historyLimit: 10,
    access: {
      c2cMode: 'open',
      c2cAllow: [],
      groupMode: 'open',
      groupAllow: [],
    },
    behavior: {
      freeIntervalSec: 60,
      mentionIntervalSec: 0,
      directIntervalSec: 0,
      debounce: {
        enabled: false,
        silenceSec: 3,
        maxMsgs: 10,
        mentionDelayed: true,
        busySendMode: 'queue',
      },
    },
    sticker: {
      collectEnabled: false,
      dataDir: '',
      gates: {
        enabled: false,
        perTurnMax: 0,
        perWindowSec: 600,
        maxPerWindow: 0,
        dailyBudgetPerGroup: 0,
        dupTTLHours: 0,
        activityWindowSec: 3600,
        activityMinMsgs: 0,
        bannedGroups: [],
        libRoots: [],
      },
      autoTagEnabled: false,
      visionCli: '',
      fullDownload: false,
    },
    injectRules: [],
    groupAdmin: {
      enabled: false,
      owners: ['ou_owner_1'],
      manageGroup: '',
      maxMuteMinutes: 60,
      autoApprove: false,
    },
    showToolResults: false,
    debug: false,
    outboundMode: 'adaptive',
  } as unknown as ImQQBotConfig;
}

interface MockHost {
  ctx: Context;
  services: Map<string, unknown>;
  bots: Array<Record<string, unknown>>;
  listeners: Map<string, Array<(...args: unknown[]) => unknown>>;
  emit: (event: string, ...args: unknown[]) => void;
  waterfall: (event: string, arg: unknown, fallback: () => Promise<ImOutcomeLike>) => Promise<ImOutcomeLike>;
  resolveLoader: () => void;
}

function createMockHost(): MockHost {
  const services = new Map<string, unknown>();
  const bots: Array<Record<string, unknown>> = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();

  let resolveLoader!: () => void;
  const loaderPromise = new Promise<void>((r) => { resolveLoader = r; });
  services.set('loader', { await: () => loaderPromise });

  const on = (
    event: string,
    fn: (...args: unknown[]) => unknown,
    opts?: { prepend?: boolean; global?: boolean },
  ) => {
    let arr = listeners.get(event);
    if (!arr) {
      arr = [];
      listeners.set(event, arr);
    }
    if (opts?.prepend) arr.unshift(fn);
    else arr.push(fn);
    return () => {
      const idx = arr!.indexOf(fn);
      if (idx >= 0) arr!.splice(idx, 1);
    };
  };

  const rootObj: Record<string, unknown> = {
    get: (name: string) => services.get(name),
    bots,
    on,
  };
  rootObj.root = rootObj;

  const emit = (event: string, ...args: unknown[]) => {
    const arr = [...(listeners.get(event) ?? [])];
    for (const fn of arr) fn(...args);
  };

  const waterfall = async (
    event: string,
    arg: unknown,
    fallback: () => Promise<ImOutcomeLike>,
  ): Promise<ImOutcomeLike> => {
    const arr = [...(listeners.get(event) ?? [])];
    let idx = 0;
    const next = async (): Promise<ImOutcomeLike> => {
      if (idx >= arr.length) return await fallback();
      const fn = arr[idx++]!;
      return await (fn(arg, next) as Promise<ImOutcomeLike>);
    };
    return await next();
  };

  return {
    ctx: rootObj as unknown as Context,
    services,
    bots,
    listeners,
    emit,
    waterfall,
    resolveLoader,
  };
}

function createMockAgents() {
  const created: Array<{ sessionId: string; followups: unknown[]; cancels: unknown[]; agent: DshAgent }> = [];
  const live = new Map<string, DshAgent>();

  const agents: DshAgentRegistry = {
    get: (sid: string) => live.get(sid),
    resume: async ({ resumeSessionId }) => {
      const existing = live.get(resumeSessionId);
      if (!existing) throw new Error('not found');
      return { agent: existing, dispose: async () => { live.delete(resumeSessionId); } };
    },
    create: async ({ sessionId }): Promise<DshAgentHandle> => {
      const followups: unknown[] = [];
      const cancels: unknown[] = [];
      const agent: DshAgent = {
        id: `ag-${sessionId}`,
        ctx: {} as Context,
        session: { id: sessionId, events: [] },
        cancel: (cause) => { cancels.push(cause); },
        followup: (msg) => { followups.push(msg); },
        whenIdle: async () => {},
      };
      live.set(sessionId, agent);
      created.push({ sessionId, followups, cancels, agent });
      return {
        agent,
        dispose: async () => { live.delete(sessionId); },
      };
    },
  };

  return { agents, created, live };
}

function makeImEvent(overrides: Partial<ImMessageEventLike['message']> & { botId?: string; chatType?: string; chatId?: string } = {}): ImMessageEventLike {
  const botId = overrides.botId ?? 'lark:cli_abab8382cb381bcd';
  const chatId = overrides.chatId ?? 'oc_chat_1';
  const chatType = overrides.chatType ?? 'group';
  const msgKey = overrides.key ?? `${botId}|om_${Math.random().toString(36).slice(2, 10)}`;

  return {
    message: {
      key: msgKey,
      seq: overrides.seq ?? 1,
      chat: overrides.chat ?? {
        key: `${botId}|${chatId}`,
        bot: botId,
        ref: { id: chatId, type: chatType, name: '飞书测试群' },
        source: 'im-connector:bot-1',
      },
      sender: overrides.sender ?? { id: 'ou_user_1', name: '早饭', self: false },
      content: overrides.content ?? {
        type: 'message',
        attrs: {},
        children: [{ type: 'text', attrs: { content: overrides.text ?? '你好' }, children: [] }],
      },
      text: overrides.text ?? '你好',
      quote: overrides.quote,
      mentions: overrides.mentions ?? { self: true, all: false },
      addressed: overrides.addressed ?? true,
      command: overrides.command,
      time: overrides.time ?? Date.now(),
      via: 'platform',
      referrer: overrides.referrer ?? { feishuReplyToken: 'tok-1' },
    },
    reply: vi.fn(async () => ({ status: 'confirmed' as const })),
    send: vi.fn(async () => ({ status: 'confirmed' as const })),
  };
}

describe('im-bridge (Official DSH IM P0 Hook Spike)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dsh-im-bridge-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses claims from config and env, and enforces QQ same-appId collision guard', () => {
    const claims = parseOfficialImClaims(
      { officialImClaims: ['lark:cli_abab8382cb381bcd', 'invalid-no-colon'] },
      { DSH_QQBOT_CLAIM_IM: 'lark:cli_abab8382cb381bcd, qq:1905708994; lark:cli_second' },
    );
    expect(claims).toEqual([
      'lark:cli_abab8382cb381bcd',
      'qq:1905708994',
      'lark:cli_second',
    ]);

    expect(checkQqAppIdCollision('qq:1905708994', ['1905708994'])).toMatch(/互踢/);
    expect(checkQqAppIdCollision('qq:999999', ['1905708994'])).toBeUndefined();
    expect(checkQqAppIdCollision('lark:cli_abab8382cb381bcd', ['1905708994'])).toBeUndefined();
  });

  it('discovers bots via imConnector with root.bots fallback and reports access mode', () => {
    const host = createMockHost();
    const connector: ImConnectorLike = {
      list: () => [
        {
          id: 'bot-feiyu',
          platform: 'lark',
          label: '肥鱼',
          appId: 'cli_abab8382cb381bcd',
          satoriId: 'lark:cli_abab8382cb381bcd',
          enabled: true,
          access: { chats: [], users: [], writable: true },
        },
        {
          id: 'bot-owner-only',
          platform: 'lark',
          label: '仅主人',
          appId: 'cli_private',
          satoriId: 'lark:cli_private',
          enabled: true,
          access: { chats: [], users: ['ou_owner'], writable: true },
        },
      ],
      state: (id) => (id === 'bot-feiyu' ? { status: 'running' } : { status: 'stopped' }),
    };
    host.services.set('imConnector', connector);
    host.bots.push({ id: 'lark:cli_abab8382cb381bcd', platform: 'lark', selfId: 'cli_abab8382cb381bcd', status: 1 });
    host.bots.push({ id: 'discord:12345', platform: 'discord', selfId: '12345', status: 1 });

    const bots = discoverOfficialBots(host.ctx);
    expect(bots).toHaveLength(3);
    expect(bots[0]).toMatchObject({
      source: 'imConnector',
      satoriId: 'lark:cli_abab8382cb381bcd',
      label: '肥鱼',
      state: 'running',
      accessMode: 'all',
    });
    expect(bots[1]).toMatchObject({
      satoriId: 'lark:cli_private',
      accessMode: 'restricted',
      restrictedUsers: ['ou_owner'],
    });
    expect(bots[2]).toMatchObject({
      source: 'satoriBots',
      satoriId: 'discord:12345',
      platform: 'discord',
    });
  });

  it('converts ImMessageEvent (group @, media, quote, command) and SatoriSession fallback', () => {
    const ev = makeImEvent({
      botId: 'lark:cli_abab8382cb381bcd',
      chatId: 'oc_group_99',
      chatType: 'group',
      text: '@肥鱼 /status',
      addressed: true,
      mentions: { self: true, all: false, users: [{ id: 'ou_bot', name: '肥鱼', self: true }] },
      command: { name: 'status', rawInput: '' },
      quote: { key: 'lark:cli_abab8382cb381bcd|om_prev', sender: { id: 'ou_a', name: '小明' }, text: '上一条消息' },
      content: {
        type: 'message',
        attrs: {},
        children: [
          { type: 'at', attrs: { id: 'ou_bot', name: '肥鱼' }, children: [] },
          { type: 'text', attrs: { content: ' /status' }, children: [] },
          { type: 'img', attrs: { src: 'satori:lark/img_v3_123', alt: 'shot.png' }, children: [] },
          { type: 'file', attrs: { src: 'satori:lark/file_456', name: 'report.pdf' }, children: [] },
        ],
      },
    });

    const env = fromImMessageEvent(ev);
    expect(env.platform).toBe('lark');
    expect(env.selfId).toBe('cli_abab8382cb381bcd');
    expect(env.scope).toBe('group');
    expect(env.peerId).toBe('oc_group_99');
    expect(env.wasMentioned).toBe(true);
    expect(env.command).toEqual({ name: 'status', rawInput: '' });
    expect(env.quote).toMatchObject({ senderName: '小明', text: '上一条消息' });
    expect(env.media).toEqual([
      { kind: 'image', src: 'satori:lark/img_v3_123', name: 'shot.png' },
      { kind: 'file', src: 'satori:lark/file_456', name: 'report.pdf' },
    ]);

    const satoriSession: SatoriSessionLike = {
      platform: 'lark',
      selfId: 'cli_abab8382cb381bcd',
      channelId: 'oc_dm_1',
      isDirect: true,
      userId: 'ou_u1',
      author: { id: 'ou_u1', name: '早饭' },
      messageId: 'om_dm_1',
      content: '私聊测试',
      elements: [{ type: 'text', attrs: { content: '私聊测试' }, children: [] }],
    };
    const env2 = fromSatoriSession(satoriSession);
    expect(env2.scope).toBe('c2c');
    expect(env2.wasMentioned).toBe(true);
    expect(env2.satoriId).toBe('lark:cli_abab8382cb381bcd');
    expect(env2.platformRef.via).toBe('im-core');
  });

  it('beats im-session-commands even when im-session-commands mounts AFTER us, blocks official ImDispatcher, and passes unclaimed bots through', async () => {
    const host = createMockHost();
    const { agents } = createMockAgents();
    const logger = createLogger();

    const sentMarkdown: Array<{ chat: string; text: string; opts: unknown }> = [];
    const im: ImServiceLike = {
      send: vi.fn(async () => ({ status: 'confirmed' as const })),
      sendMarkdown: vi.fn(async (chat, text, opts) => {
        sentMarkdown.push({ chat, text, opts });
        return { status: 'confirmed' as const };
      }),
    };
    host.services.set('im', im);
    host.services.set('sessions', {});

    const handle = installOfficialImBridge(host.ctx, agents, createBaseConfig(tmpDir), logger, {
      claimsOverride: ['lark:cli_abab8382cb381bcd'],
      activeQqAppIds: ['1905708994'],
    });
    expect(handle.active).toBe(true);

    // 模拟官方 im-session-commands 在我们**之后**挂载，且同样使用 { prepend: true } 抢占队首
    const officialCmdCalled = vi.fn();
    (host.ctx as unknown as { on: (ev: string, fn: unknown, opts?: { prepend?: boolean }) => void }).on(
      'im/message',
      async (ev: ImMessageEventLike, next: () => Promise<ImOutcomeLike>) => {
        if (ev.message.command) {
          officialCmdCalled(ev.message.chat.bot, ev.message.command.name);
          return { kind: 'handled', by: 'session-commands' };
        }
        return await next();
      },
      { prepend: true },
    );

    // loader.await() 完成后（对齐 dsh-im 释放 intake 闸门前），我们自动 rePrepend 抢回绝对队首！
    host.resolveLoader();
    await Promise.resolve();
    await Promise.resolve();

    const officialDispatcherFallback = vi.fn(async (): Promise<ImOutcomeLike> => ({
      kind: 'handled',
      by: 'im-dispatcher',
    }));

    // 1. 被认领机器人的 /help 必须由 dsh-qqbot 接管，绝不能落进 official im-session-commands 或 ImDispatcher
    const helpEv = makeImEvent({
      botId: 'lark:cli_abab8382cb381bcd',
      chatId: 'oc_dm_feiyu',
      chatType: 'direct',
      text: '/help',
      command: { name: 'help', rawInput: '' },
    });
    const out1 = await host.waterfall('im/message', helpEv, officialDispatcherFallback);
    expect(out1).toEqual({ kind: 'handled', by: 'im-qqbot' });
    expect(officialCmdCalled).not.toHaveBeenCalled();
    expect(officialDispatcherFallback).not.toHaveBeenCalled();
    expect(sentMarkdown).toHaveLength(1);
    expect(sentMarkdown[0]!.text).toContain('dsh-qqbot 接管模式');
    expect(sentMarkdown[0]!.text).toContain('im:lark:cli_abab8382cb381bcd:c2c:oc_dm_feiyu');

    // 2. 未认领机器人的 /help 必须透传给官方 im-session-commands
    const unclaimedEv = makeImEvent({
      botId: 'lark:cli_unclaimed',
      chatId: 'oc_other',
      chatType: 'direct',
      text: '/help',
      command: { name: 'help', rawInput: '' },
    });
    const out2 = await host.waterfall('im/message', unclaimedEv, officialDispatcherFallback);
    expect(out2).toEqual({ kind: 'handled', by: 'session-commands' });
    expect(officialCmdCalled).toHaveBeenCalledWith('lark:cli_unclaimed', 'help');

    // 3. 派发期仲裁：存在 dsh-im 时，im-core 的 `message` 事件必须让流，避免双份处理
    host.emit('message', {
      platform: 'lark',
      selfId: 'cli_abab8382cb381bcd',
      channelId: 'oc_dm_feiyu',
      isDirect: true,
      userId: 'ou_u1',
      messageId: 'om_core_dup',
      content: '/help',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(sentMarkdown).toHaveLength(1);

    await handle.dispose();
  });

  it('isolates per-chat DSH sessions (group A vs group B vs DM), routes outbound text & file:// media, and blocks group unmentioned', async () => {
    const host = createMockHost();
    const { agents, created } = createMockAgents();
    const logger = createLogger();

    const sentMarkdown: Array<{ chat: string; text: string; opts: unknown }> = [];
    const sentElements: Array<{ chat: string; content: unknown; opts: unknown }> = [];
    const im: ImServiceLike = {
      send: vi.fn(async (chat, content, opts) => {
        sentElements.push({ chat, content, opts });
        return { status: 'confirmed' as const, message: { key: `${chat.split('|')[0]}|om_sent_media` } as never };
      }),
      sendMarkdown: vi.fn(async (chat, text, opts) => {
        sentMarkdown.push({ chat, text, opts });
        return { status: 'confirmed' as const };
      }),
      format: vi.fn(async () => [
        { type: 'text', text: '[图片 #1.1]' },
        { type: 'image', mediaType: 'image/png', attachmentId: 'att_feishu_1' },
      ]),
    };
    host.services.set('im', im);
    host.services.set('sessions', {});

    const handle = installOfficialImBridge(host.ctx, agents, createBaseConfig(tmpDir), logger, {
      claimsOverride: ['lark:cli_abab8382cb381bcd'],
    });
    host.resolveLoader();
    await Promise.resolve();

    const fallback = vi.fn(async (): Promise<ImOutcomeLike> => ({ kind: 'ignored' }));

    // 1. 群 A 未 @：不唤醒 LLM，但仍拦截防止官方双回
    await host.waterfall('im/message', makeImEvent({
      chatId: 'oc_group_A',
      chatType: 'group',
      text: '路人闲聊',
      addressed: false,
      mentions: { self: false, all: false },
    }), fallback);
    expect(created).toHaveLength(0);
    expect(fallback).not.toHaveBeenCalled();

    // 2. 群 A 被 @（带图）：建群 A 独立会话，且透传 ImageBlock
    await host.waterfall('im/message', makeImEvent({
      chatId: 'oc_group_A',
      chatType: 'group',
      text: '看看这张图',
      addressed: true,
      mentions: { self: true, all: false },
      content: {
        type: 'message',
        attrs: {},
        children: [
          { type: 'text', attrs: { content: '看看这张图' }, children: [] },
          { type: 'img', attrs: { src: 'satori:lark/img_1', alt: 'cat.png' }, children: [] },
        ],
      },
    }), fallback);

    // 3. 群 B 被 @ + 私聊 DM：各建独立会话（总共 3 个不同 sessionId，彻底告别官方单会话串台）
    await host.waterfall('im/message', makeImEvent({
      chatId: 'oc_group_B',
      chatType: 'group',
      text: '群 B 你好',
      addressed: true,
    }), fallback);

    await host.waterfall('im/message', makeImEvent({
      chatId: 'oc_dm_1',
      chatType: 'direct',
      text: '私聊你好',
      addressed: true,
    }), fallback);

    expect(created).toHaveLength(3);
    const sids = new Set(created.map((c) => c.sessionId));
    expect(sids.size).toBe(3);

    // 验证群 A 的入站消息拿到了 ctx.im.format 下载的 ImageBlock
    const firstMsg = created[0]!.followups[0] as { content: Array<{ type: string; attachmentId?: string }> };
    expect(firstMsg.content.some((b) => b.type === 'image' && b.attachmentId === 'att_feishu_1')).toBe(true);

    // 4. 模拟 AI 在私聊会话里产出回复 + 本地图片 [MEDIA:image|...] → 自动经 ctx.im.sendMarkdown & file:// 发回飞书！
    const localPic = join(tmpDir, 'feishu test.png');
    writeFileSync(localPic, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const dmSid = created[2]!.sessionId;
    host.emit('session/event', { header: { id: dmSid } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: `收到啦！[MEDIA:image|${localPic}]` }] } },
    });
    host.emit('session/event', { header: { id: dmSid } }, { type: 'turn/end', data: { reason: 'completed' } });

    await new Promise((r) => setTimeout(r, 80));

    expect(sentMarkdown.some((m) => m.chat === 'lark:cli_abab8382cb381bcd|oc_dm_1' && m.text.includes('收到啦'))).toBe(true);
    expect(sentElements).toHaveLength(1);
    expect(sentElements[0]!.chat).toBe('lark:cli_abab8382cb381bcd|oc_dm_1');
    const el = sentElements[0]!.content as { type: string; children: Array<{ type: string; attrs: { src: string } }> };
    expect(el.type).toBe('message');
    expect(el.children[0]!.type).toBe('img');
    expect(el.children[0]!.attrs.src).toBe(toOfficialFileUrl(localPic));
    expect(el.children[0]!.attrs.src.startsWith('file://')).toBe(true);

    // 5. /new 只重置私聊会话，不影响群 A / 群 B
    await host.waterfall('im/message', makeImEvent({
      chatId: 'oc_dm_1',
      chatType: 'direct',
      text: '/new',
      command: { name: 'new', rawInput: '' },
    }), fallback);
    expect(created).toHaveLength(4);
    expect(created[3]!.sessionId).not.toBe(dmSid);

    await handle.dispose();
  });

  it('retries sendMarkdown without quote when im_messages expired the quoted key, and builds valid Satori elements', async () => {
    const logger = createLogger();
    const calls: Array<{ text: string; opts: unknown }> = [];
    const im: ImServiceLike = {
      send: vi.fn(async () => ({ status: 'confirmed' as const })),
      sendMarkdown: vi.fn(async (_chat, text, opts) => {
        calls.push({ text, opts });
        if ((opts as { quote?: string })?.quote) {
          throw new Error('ImError(access): quote key expired or not stored in im_messages');
        }
        return { status: 'confirmed' as const };
      }),
    };

    const sender = createOfficialImSender({
      satoriId: 'lark:cli_test',
      platform: 'lark',
      getIm: () => im,
      logger,
    });

    await sender.sendMarkdown({
      scope: 'group',
      targetId: 'oc_1',
      msgId: 'lark:cli_test|om_old',
      platformRef: { chatKey: 'lark:cli_test|oc_1', messageKey: 'lark:cli_test|om_old', referrer: { k: 1 } },
    }, '你好飞书');

    expect(calls).toHaveLength(2);
    expect((calls[0]!.opts as { quote?: string }).quote).toBe('lark:cli_test|om_old');
    expect((calls[1]!.opts as { quote?: string }).quote).toBeUndefined();
    expect((calls[1]!.opts as { referrer?: unknown }).referrer).toEqual({ k: 1 });

    // 验证 Satori 媒体元素结构符合 @deepseek-ai/satori-element isElement 鸭子类型
    const fileEl = buildOfficialMediaElement('file', 'file:///D:/doc.pdf', 'doc.pdf');
    expect(fileEl).toEqual({
      type: 'message',
      attrs: {},
      children: [{ type: 'file', attrs: { src: 'file:///D:/doc.pdf', name: 'doc.pdf' }, children: [] }],
    });
  });

  it('provides and withdraws no-dispatch supplemental source for restricted bots when enabled', async () => {
    const host = createMockHost();
    const { agents } = createMockAgents();
    const logger = createLogger();

    const withdraw = vi.fn();
    const provided: unknown[] = [];
    const im: ImServiceLike = {
      sources: {
        provide: vi.fn((src) => {
          provided.push(src);
          return withdraw;
        }),
      },
      send: vi.fn(async () => ({ status: 'confirmed' as const })),
      sendMarkdown: vi.fn(async () => ({ status: 'confirmed' as const })),
    };
    const connector: ImConnectorLike = {
      list: () => [{
        id: 'bot-1',
        platform: 'lark',
        label: '肥鱼',
        appId: 'cli_abab8382cb381bcd',
        satoriId: 'lark:cli_abab8382cb381bcd',
        access: { chats: [], users: ['ou_owner'], writable: true },
      }],
    };
    host.services.set('im', im);
    host.services.set('sessions', {});
    host.services.set('imConnector', connector);

    const handle = installOfficialImBridge(host.ctx, agents, createBaseConfig(tmpDir), logger, {
      claimsOverride: ['lark:cli_abab8382cb381bcd'],
      provideSupplementalSource: true,
    });

    expect(provided).toEqual([{
      id: 'qqbot-claim:lark:cli_abab8382cb381bcd',
      bot: 'lark:cli_abab8382cb381bcd',
      writable: true,
      store: 'all',
    }]);
    // 绝不带 dispatch 字段，防止取消认领后误触发官方 AI
    expect((provided[0] as Record<string, unknown>).dispatch).toBeUndefined();

    await handle.dispose();
    expect(withdraw).toHaveBeenCalledTimes(1);
  });
});
