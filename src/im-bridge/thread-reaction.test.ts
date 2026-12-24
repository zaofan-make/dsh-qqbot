import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromImMessageEvent, fromSatoriSession } from './envelope.js';
import { createOfficialNameResolver } from './name-resolver.js';
import { createOfficialImSender } from './sender.js';
import { installOfficialImBridge } from './hook.js';
import { isStopReactionEmoji, type OfficialImReactionPayload } from './runner.js';
import type { ImMessageEventLike, ImReactionEventLike, ImServiceLike, SatoriSessionLike } from './types.js';
import { buildSessionKindHint } from '../features/session-kind.js';
import { createQqChannelInfo, probeOfficialChannelInfo } from '../features/channel-capabilities.js';
import { bindStickerGates, getStickerGate, initStickerGate, StickerGateDenied } from '../features/sticker-gate.js';
import { chatLedgerRecorder, compactLedgerLines, ledgerPath } from '../features/chat-ledger.js';
import { listKnownTargets } from '../features/warm-sessions.js';
import { registerGatewayEventListener } from '../features/ext-gateway-events.js';
import { closeFileAsync } from '../shared/async-append.js';

const noop = () => {};
const silentLogger = { info: noop, warn: noop, debug: noop, error: noop } as never;

describe('PR-D: Thread-as-Chat（isolated 模式 + 父群 4 链继承）', () => {
  let tmpDir = '';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'qqbot-thread-react-'));
  });

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('信封转换：fromImMessageEvent 与 fromSatoriSession 正确提取 thread 坐标与父群信息', () => {
    const ev: ImMessageEventLike = {
      message: {
        key: 'lark:cli_bot1|om_msg_1',
        seq: 12,
        chat: {
          key: 'lark:cli_bot1|omt_thread_1',
          bot: 'lark:cli_bot1',
          ref: {
            id: 'omt_thread_1',
            type: 'thread',
            name: '子话题A',
            parent: { id: 'oc_parent_1', type: 'group', name: '研发主群' },
            rootMessageId: 'om_root_1',
          },
          parent: 'lark:cli_bot1|oc_parent_1',
          rootMessage: 'lark:cli_bot1|om_root_1',
        },
        sender: { id: 'ou_u1', name: '张三' },
        content: { type: 'text', attrs: { content: '在话题里提问' }, children: [] },
        text: '在话题里提问',
        addressed: true,
        time: 1_700_000_000_000,
      },
      reply: async () => ({ status: 'confirmed' }),
      send: async () => ({ status: 'confirmed' }),
    };

    const env = fromImMessageEvent(ev, '小鲸鱼');
    expect(env.scope).toBe('group');
    expect(env.peerId).toBe('omt_thread_1');
    expect(env.isThread).toBe(true);
    expect(env.parentPeerId).toBe('oc_parent_1');
    expect(env.parentChatKey).toBe('lark:cli_bot1|oc_parent_1');
    expect(env.rootMessageKey).toBe('lark:cli_bot1|om_root_1');
    expect(env.platformRef.isThread).toBe(true);
    expect(env.platformRef.parentPeerId).toBe('oc_parent_1');
    expect(env.platformRef.parentChatName).toBe('研发主群');

    // im-core 兜底路径同样解析 thread
    const satoriSession: SatoriSessionLike = {
      bot: { id: 'telegram:tg_bot', platform: 'telegram', selfId: 'tg_bot' },
      message: {
        id: '999',
        chat: {
          id: '-100123:42',
          type: 'thread',
          name: 'Bug Topic',
          parent: { id: '-100123', type: 'group', name: 'TG Forum' },
          rootMessageId: '42',
        },
        sender: { id: 'u_tg_1', name: 'Alice' },
        text: 'hello topic',
      },
    };
    const env2 = fromSatoriSession(satoriSession);
    expect(env2.isThread).toBe(true);
    expect(env2.peerId).toBe('-100123:42');
    expect(env2.parentPeerId).toBe('-100123');
    expect(env2.parentChatKey).toBe('telegram:tg_bot|-100123');
    expect(env2.rootMessageKey).toBe('telegram:tg_bot|42');
  });

  it('链 2（名称与成员解析继承）：OfficialNameResolver 使用父群 chatKey/chatId 拉成员和群名，绝不用子话题 ID', async () => {
    const membersSpy = vi.fn(async (chatKey: string) => {
      if (chatKey === 'lark:cli_b|oc_parent_9') {
        return { data: [{ id: 'ou_bob', name: '鲍勃' }] };
      }
      throw new Error(`unexpected thread chatKey: ${chatKey}`);
    });
    const getChatSpy = vi.fn(async (chatId: string) => {
      if (chatId === 'oc_parent_9') {
        return { code: 0, data: { i18n_names: { zh_cn: '核心研发群' } } };
      }
      throw new Error(`unexpected thread chatId: ${chatId}`);
    });

    const im: Partial<ImServiceLike> = {
      members: membersSpy,
      bot: () => ({ api: { getChat: getChatSpy } }),
    };

    const resolver = createOfficialNameResolver({
      platform: 'lark',
      satoriId: 'lark:cli_b',
      dataRoot: tmpDir,
      stickerDir: join(tmpDir, '表情包'),
      getIm: () => im as ImServiceLike,
      logger: silentLogger,
    });

    const enriched = await resolver.enrichEnvelope({
      platform: 'lark',
      satoriId: 'lark:cli_b',
      selfId: 'cli_b',
      scope: 'group',
      peerId: 'omt_sub_thread_88',
      isThread: true,
      parentPeerId: 'oc_parent_9',
      parentChatKey: 'lark:cli_b|oc_parent_9',
      rootMessageKey: 'lark:cli_b|om_root_88',
      messageId: 'lark:cli_b|om_1',
      senderId: 'ou_bob',
      text: 'hi',
      rawText: 'hi',
      media: [],
      wasMentioned: true,
      addressed: true,
      mentionsAll: false,
      timestamp: Date.now(),
      platformRef: {
        chatKey: 'lark:cli_b|omt_sub_thread_88',
        messageKey: 'lark:cli_b|om_1',
        chatType: 'thread',
        isThread: true,
        parentChatKey: 'lark:cli_b|oc_parent_9',
        parentPeerId: 'oc_parent_9',
        via: 'dsh-im',
      },
      raw: {},
    });
    resolver.dispose();

    expect(membersSpy).toHaveBeenCalledWith('lark:cli_b|oc_parent_9', undefined, 100, expect.anything());
    expect(getChatSpy).toHaveBeenCalledWith('oc_parent_9', undefined, expect.anything());
    expect(enriched.senderName).toBe('鲍勃');
    expect(enriched.platformRef.parentChatName).toBe('核心研发群');
  });

  it('链 1b（贴纸禁群继承）与链 4（上下文标注 + openThreadChat）：子话题继承父群 bannedGroups 并正确格式化提示', async () => {
    // 1. session-kind 话题标注
    const hint = buildSessionKindHint({
      kind: 'group',
      name: 'Bug讨论',
      peerId: 'omt_th_1',
      platform: 'lark',
      isThread: true,
      parentPeerId: 'oc_main_1',
      parentName: '产品大群',
    });
    expect(hint).toContain('渠道=飞书 话题（父群「产品大群」/oc_main_1）');
    expect(hint).toContain('话题「Bug讨论」');
    expect(hint).toContain('thread_id=omt_th_1');

    // 2. StickerGate 父群 bannedGroups 继承（经 OfficialImSender.sendMedia 实测）
    const stickerDir = join(tmpDir, '表情包');
    const libDir = join(stickerDir, 'lib');
    mkdirSync(libDir, { recursive: true });
    const stickerFile = join(libDir, 'cat.png');
    writeFileSync(stickerFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    initStickerGate(stickerDir, silentLogger, 'ns-thread-test');
    const unbind = bindStickerGates(() => ({
      enabled: true,
      bannedGroups: ['oc_banned_parent'],
      activityMinMsgs: 0,
      activityWindowSec: 3600,
      maxPerWindow: 0,
      perWindowSec: 600,
      dailyBudgetPerGroup: 0,
      dupTTLHours: 0,
      perTurnMax: 3,
      libRoots: [],
    }), stickerDir);

    const threadChatSpy = vi.fn(async (parent: string, rootMessage: string) => ({
      key: `lark:cli_1|omt_opened_${rootMessage}`,
      bot: 'lark:cli_1',
      ref: { id: `omt_opened_${rootMessage}`, type: 'thread' as const },
      parent,
      rootMessage: `lark:cli_1|${rootMessage}`,
    }));
    const sendSpy = vi.fn(async () => ({ status: 'confirmed' as const, handle: { parts: [{ id: 'om_sent_1' }] } }));
    const im: Partial<ImServiceLike> = {
      send: sendSpy,
      sendMarkdown: sendSpy,
      threadChat: threadChatSpy,
    };

    const sender = createOfficialImSender({
      satoriId: 'lark:cli_1',
      platform: 'lark',
      getIm: () => im as ImServiceLike,
      stickerDir,
      logger: silentLogger,
    });

    try {
      // 直接检查 StickerGate
      const v = getStickerGate(stickerDir).checkMedia({
        groupId: 'omt_child_9',
        parentGroupId: 'oc_banned_parent',
        kind: 'image',
        localPath: stickerFile,
      });
      expect(v.allowed).toBe(false);

      // 通过 OfficialImSender.sendMedia 在子话题发送表情包 → 抛出 StickerGateDenied，不触达 im.send
      await expect(sender.sendMedia({
        scope: 'group',
        targetId: 'omt_child_9',
        platformRef: {
          chatKey: 'lark:cli_1|omt_child_9',
          chatType: 'thread',
          isThread: true,
          parentPeerId: 'oc_banned_parent',
        },
      }, 'image', { localPath: stickerFile })).rejects.toBeInstanceOf(StickerGateDenied);
      expect(sendSpy).not.toHaveBeenCalled();

      // 3. openThreadChat 正常创建子话题，且拒绝在子话题下嵌套创建
      const opened = await sender.openThreadChat({ scope: 'group', targetId: 'oc_main_1' }, 'om_root_77');
      expect(opened.ok).toBe(true);
      expect(opened.replyTarget?.targetId).toBe('omt_opened_om_root_77');
      expect((opened.replyTarget?.platformRef as Record<string, unknown>)?.parentPeerId).toBe('oc_main_1');
      expect(threadChatSpy).toHaveBeenCalledWith('lark:cli_1|oc_main_1', 'om_root_77');

      const nested = await sender.openThreadChat(opened.replyTarget!, 'om_sub_1');
      expect(nested.ok).toBe(false);
      expect(nested.error).toContain('嵌套');
    } finally {
      unbind();
    }
  });

  it('链 3（台账与预热配额保护）：known-chats.jsonl 标记 isThread=true，压实保留且默认排除出 12 个启动预热配额', async () => {
    const stickerDir = join(tmpDir, '表情包');
    mkdirSync(join(tmpDir, '.qqbot'), { recursive: true });
    mkdirSync(stickerDir, { recursive: true });

    const mw = chatLedgerRecorder(stickerDir);
    await mw({
      message: {
        kind: 'group',
        peerId: 'omt_temp_thread_1',
        groupOpenid: 'omt_temp_thread_1',
        chatName: '临时楼中楼',
        isThread: true,
        parentPeerId: 'oc_main_group',
        senderId: 'ou_1',
        senderName: '小明',
      },
    } as never, async () => {});
    await mw({
      message: {
        kind: 'group',
        peerId: 'oc_main_group',
        groupOpenid: 'oc_main_group',
        chatName: '主群',
        senderId: 'ou_1',
        senderName: '小明',
      },
    } as never, async () => {});
    await closeFileAsync(ledgerPath(stickerDir));

    const raw = readFileSync(ledgerPath(stickerDir), 'utf8');
    const compacted = compactLedgerLines(raw);
    expect(compacted).toContain('"isThread":true');
    expect(compacted).toContain('"parentId":"oc_main_group"');

    // model-prefs.json 里同时记录了临时话题和主群
    writeFileSync(join(tmpDir, '.qqbot', 'model-prefs.json'), JSON.stringify({
      sessionIds: {
        'im:lark:cli_1:group:omt_temp_thread_1': 'sid-thread',
        'im:lark:cli_1:group:oc_main_group': 'sid-main',
      },
    }), 'utf8');

    const warmed = listKnownTargets(tmpDir);
    expect(warmed.map((t) => t.peerId)).toEqual(['oc_main_group']);
    // 显式 includeThreads: true 时可包含
    const withThreads = listKnownTargets(tmpDir, { includeThreads: true });
    expect(withThreads.map((t) => t.peerId)).toEqual(['omt_temp_thread_1', 'oc_main_group']);
  });
});

describe('PR-D: 渠道能力探测与 im/reaction（安全过滤 + 扩展透传 + 可选主人中断手势）', () => {
  let tmpDir = '';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'qqbot-reaction-'));
  });

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ChannelCapabilities 正确探测 reactions 与 threads 能力，且 isStopReactionEmoji 覆盖飞书与 Unicode', () => {
    const qqInfo = createQqChannelInfo();
    expect(qqInfo.has('reactions')).toBe(false);
    expect(qqInfo.has('threads')).toBe(false);

    const larkInfo = probeOfficialChannelInfo({
      platform: 'lark',
      satoriId: 'lark:cli_1',
      getFallbackBot: () => ({
        threadChat: () => ({ id: 't1', type: 'thread' }),
        addReaction: async () => {},
        modes: { card: { elements: { has: () => false }, limits: {} } },
      }),
    });
    expect(larkInfo.has('reactions')).toBe(true);
    expect(larkInfo.has('threads')).toBe(true);

    expect(isStopReactionEmoji('❌')).toBe(true);
    expect(isStopReactionEmoji('CROSSMARK')).toBe(true);
    expect(isStopReactionEmoji('🛑')).toBe(true);
    expect(isStopReactionEmoji('THUMBSUP')).toBe(false);
  });

  it('im/reaction 端到端：未认领机器人零干扰、过滤自身/重复/越权、默认被动透传不唤醒 AI、开启手势后仅主人可中断当前活跃回合', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const sentMarkdown: Array<{ chatKey: string; text: string }> = [];
    const cancelSpy = vi.fn();
    const followupSpy = vi.fn();
    const liveAgents = new Map<string, unknown>();

    const im: Partial<ImServiceLike> = {
      sendMarkdown: vi.fn(async (chatKey: string, text: string) => {
        sentMarkdown.push({ chatKey, text });
        return { status: 'confirmed' as const };
      }),
      send: vi.fn(async () => ({ status: 'confirmed' as const })),
      chat: () => undefined,
      bot: () => ({}),
    };

    const rootCtx = {
      get: (name: string) => (name === 'im' ? im : undefined),
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        const arr = listeners.get(ev) ?? [];
        arr.push(fn);
        listeners.set(ev, arr);
        return () => {
          const list = listeners.get(ev);
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      root: undefined as unknown,
    };
    rootCtx.root = rootCtx;

    const agents = {
      get: (sid: string) => liveAgents.get(sid),
      resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
        const agent = {
          id: resumeSessionId,
          ctx: {},
          session: { id: resumeSessionId, events: [] },
          cancel: cancelSpy,
          followup: followupSpy,
          inject: vi.fn(),
          whenIdle: async () => {},
        };
        liveAgents.set(resumeSessionId, agent);
        return { agent, dispose: async () => { liveAgents.delete(resumeSessionId); } };
      }),
      create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
        const agent = {
          id: sessionId,
          ctx: {},
          session: { id: sessionId, events: [] },
          cancel: cancelSpy,
          followup: followupSpy,
          inject: vi.fn(),
          whenIdle: async () => {},
        };
        liveAgents.set(sessionId, agent);
        return { agent, dispose: async () => { liveAgents.delete(sessionId); } };
      }),
    } as never;

    const baseConfig = {
      appId: 'cli_react_1',
      appSecret: '',
      cwd: tmpDir,
      dataRoot: tmpDir,
      settingsNs: 'im-lark-react',
      ownedByInstance: true,
      outboundMode: 'adaptive',
      requireMention: false,
      reactionStopGesture: false,
      access: {
        c2cMode: 'open',
        c2cAllow: [],
        groupMode: 'allowlist',
        groupAllow: ['oc_allowed_group'],
      },
      behavior: {
        freeIntervalSec: 0,
        mentionIntervalSec: 0,
        directIntervalSec: 0,
        debounce: { enabled: false, maxWaitSec: 0, silenceSec: 0, maxMessages: 20, busyMode: 'queue' },
      },
      sticker: { gates: { enabled: false, bannedGroups: [] } },
      groupAdmin: { enabled: false, owners: ['ou_owner_1'], manageGroup: '', maxMuteMinutes: 60, autoApprove: false },
      botplayEvents: [],
    } as never;

    const handle = installOfficialImBridge(rootCtx as never, agents, baseConfig, silentLogger, {
      claimsOverride: ['lark:cli_react_1'],
      ownedByInstance: true,
    });

    const receivedExtEvents: OfficialImReactionPayload[] = [];
    const offExt = registerGatewayEventListener(
      { settingsNs: 'im-lark-react', appId: 'cli_react_1', dataRoot: tmpDir },
      'IM_REACTION',
      (_type, data) => { receivedExtEvents.push(data as OfficialImReactionPayload); },
    );

    const emitReaction = async (ev: ImReactionEventLike): Promise<void> => {
      for (const fn of [...(listeners.get('im/reaction') ?? [])]) {
        await fn(ev);
      }
      await new Promise((r) => setTimeout(r, 10));
    };

    const now = Date.now();
    const makeReaction = (overrides: Partial<ImReactionEventLike> = {}): ImReactionEventLike => ({
      id: `ev-${Math.random().toString(36).slice(2)}`,
      action: 'added',
      emoji: 'THUMBSUP',
      chat: {
        key: 'lark:cli_react_1|omt_thread_ok',
        bot: 'lark:cli_react_1',
        ref: {
          id: 'omt_thread_ok',
          type: 'thread',
          parent: { id: 'oc_allowed_group', type: 'group' },
        },
        parent: 'lark:cli_react_1|oc_allowed_group',
      },
      user: { id: 'ou_member_1', name: '群友' },
      message: {
        key: 'lark:cli_react_1|om_bot_msg_1',
        seq: 1,
        chat: {
          key: 'lark:cli_react_1|omt_thread_ok',
          bot: 'lark:cli_react_1',
          ref: { id: 'omt_thread_ok', type: 'thread' },
        },
        sender: { id: 'cli_react_1', self: true },
        content: { type: 'text', attrs: { content: 'hi' }, children: [] },
        text: 'hi',
        addressed: false,
        time: now,
        via: 'self',
      },
      time: now,
      ...overrides,
    });

    try {
      // 1. 未认领机器人的 reaction 绝不干扰
      await emitReaction(makeReaction({
        chat: { key: 'lark:cli_unclaimed|oc_allowed_group', bot: 'lark:cli_unclaimed', ref: { id: 'oc_allowed_group', type: 'group' } },
      }));
      expect(receivedExtEvents).toHaveLength(0);

      // 2. 自身回应必须过滤
      await emitReaction(makeReaction({ user: { id: 'cli_react_1', self: true } }));
      expect(receivedExtEvents).toHaveLength(0);

      // 3. 非白名单父群的话题回应必须被访问策略拦截
      await emitReaction(makeReaction({
        chat: {
          key: 'lark:cli_react_1|omt_denied',
          bot: 'lark:cli_react_1',
          ref: { id: 'omt_denied', type: 'thread', parent: { id: 'oc_denied_group', type: 'group' } },
          parent: 'lark:cli_react_1|oc_denied_group',
        },
      }));
      expect(receivedExtEvents).toHaveLength(0);

      // 4. 白名单父群的话题回应通过继承放行，被动透传给扩展，绝不唤醒 AI，且同 eventId 去重
      await emitReaction(makeReaction({ id: 'ev-dup-1' }));
      await emitReaction(makeReaction({ id: 'ev-dup-1' }));
      expect(receivedExtEvents).toHaveLength(1);
      expect(receivedExtEvents[0].isThread).toBe(true);
      expect(receivedExtEvents[0].parentPeerId).toBe('oc_allowed_group');
      expect(receivedExtEvents[0].emoji).toBe('THUMBSUP');
      expect(followupSpy).not.toHaveBeenCalled();

      // 5. 默认关闭 reactionStopGesture 时，即便主人点 ❌ 也不触发中断
      // 先在话题建立一个活跃回合（走真实 im/message 入站）
      for (const fn of [...(listeners.get('im/message') ?? [])]) {
        await fn({
          message: {
            key: 'lark:cli_react_1|om_in_1',
            seq: 1,
            chat: {
              key: 'lark:cli_react_1|omt_thread_ok',
              bot: 'lark:cli_react_1',
              ref: { id: 'omt_thread_ok', type: 'thread', parent: { id: 'oc_allowed_group', type: 'group' } },
              parent: 'lark:cli_react_1|oc_allowed_group',
            },
            sender: { id: 'ou_owner_1', name: '主人' },
            content: { type: 'text', attrs: { content: '开始长任务' }, children: [] },
            text: '开始长任务',
            addressed: true,
            time: now,
          },
          reply: async () => ({ status: 'confirmed' }),
          send: async () => ({ status: 'confirmed' }),
        }, async () => ({ kind: 'ignored' }));
      }
      expect(followupSpy).toHaveBeenCalledTimes(1);

      await emitReaction(makeReaction({ emoji: '❌', user: { id: 'ou_owner_1' } }));
      expect(cancelSpy).not.toHaveBeenCalled();

      // 6. 开启 reactionStopGesture 后：非主人/removed/过期旧消息均不中断；主人对当前回合消息点 ❌ 立即中断且 3s 防抖
      handle.syncLiveConfig({ ...(baseConfig as object), reactionStopGesture: true } as never);

      // 非主人点 ❌ → 不中断
      await emitReaction(makeReaction({ emoji: '❌', user: { id: 'ou_member_1' } }));
      expect(cancelSpy).not.toHaveBeenCalled();

      // 主人取消 ❌（removed）→ 不中断
      await emitReaction(makeReaction({ action: 'removed', emoji: '❌', user: { id: 'ou_owner_1' } }));
      expect(cancelSpy).not.toHaveBeenCalled();

      // 主人对 10 分钟前的旧消息点 ❌ → 不中断
      await emitReaction(makeReaction({
        emoji: '❌',
        user: { id: 'ou_owner_1' },
        message: {
          ...makeReaction().message,
          time: now - 10 * 60_000,
        },
      }));
      expect(cancelSpy).not.toHaveBeenCalled();

      // 主人对当前活跃回合消息点 ❌ → 立即 cancel + 通知，紧接着 3s 内再点一次被防抖拦截
      await emitReaction(makeReaction({ emoji: '❌', user: { id: 'ou_owner_1' } }));
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledWith({ kind: 'user' });
      expect(sentMarkdown.some((m) => m.text.includes('中断当前生成'))).toBe(true);

      await emitReaction(makeReaction({ emoji: '🛑', user: { id: 'ou_owner_1' } }));
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      offExt();
      await handle.dispose();
    }
  });

  it('链 1c（群冷却继承）：同父群下话题 A 触发冷却后，话题 B 共享父群冷却预算不被并发绕过', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const followupSpy = vi.fn();
    const liveAgents = new Map<string, unknown>();
    const im: Partial<ImServiceLike> = {
      sendMarkdown: vi.fn(async () => ({ status: 'confirmed' as const })),
      send: vi.fn(async () => ({ status: 'confirmed' as const })),
      chat: () => undefined,
      bot: () => ({}),
    };
    const rootCtx = {
      get: (name: string) => (name === 'im' ? im : undefined),
      on: (ev: string, fn: (...args: unknown[]) => unknown) => {
        const arr = listeners.get(ev) ?? [];
        arr.push(fn);
        listeners.set(ev, arr);
        return () => {};
      },
      root: undefined as unknown,
    };
    rootCtx.root = rootCtx;
    const agents = {
      get: (sid: string) => liveAgents.get(sid),
      resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
        const agent = { id: resumeSessionId, ctx: {}, session: { id: resumeSessionId, events: [] }, cancel: vi.fn(), followup: followupSpy, inject: vi.fn(), whenIdle: async () => {} };
        liveAgents.set(resumeSessionId, agent);
        return { agent, dispose: async () => {} };
      }),
      create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
        const agent = { id: sessionId, ctx: {}, session: { id: sessionId, events: [] }, cancel: vi.fn(), followup: followupSpy, inject: vi.fn(), whenIdle: async () => {} };
        liveAgents.set(sessionId, agent);
        return { agent, dispose: async () => {} };
      }),
    } as never;

    const handle = installOfficialImBridge(rootCtx as never, agents, {
      appId: 'cli_cd_1',
      appSecret: '',
      cwd: tmpDir,
      dataRoot: tmpDir,
      settingsNs: 'im-lark-cd',
      ownedByInstance: true,
      outboundMode: 'adaptive',
      requireMention: false,
      behavior: {
        freeIntervalSec: 0,
        mentionIntervalSec: 60,
        directIntervalSec: 0,
        debounce: { enabled: false, maxWaitSec: 0, silenceSec: 0, maxMessages: 20, busyMode: 'queue' },
      },
      sticker: { gates: { enabled: false, bannedGroups: [] } },
      groupAdmin: { enabled: false, owners: ['ou_owner_1'], manageGroup: '', maxMuteMinutes: 60, autoApprove: false },
      botplayEvents: [],
    } as never, silentLogger, {
      claimsOverride: ['lark:cli_cd_1'],
      ownedByInstance: true,
    });

    try {
      const sendThreadMsg = async (threadId: string, msgKey: string) => {
        let out: unknown;
        for (const fn of [...(listeners.get('im/message') ?? [])]) {
          out = await fn({
            message: {
              key: msgKey,
              seq: 1,
              chat: {
                key: `lark:cli_cd_1|${threadId}`,
                bot: 'lark:cli_cd_1',
                ref: { id: threadId, type: 'thread', parent: { id: 'oc_shared_parent', type: 'group' } },
                parent: 'lark:cli_cd_1|oc_shared_parent',
              },
              sender: { id: 'ou_u1', name: '群友' },
              content: { type: 'text', attrs: { content: '测试话题冷却' }, children: [] },
              text: '测试话题冷却',
              addressed: true,
              time: Date.now(),
            },
            reply: async () => ({ status: 'confirmed' }),
            send: async () => ({ status: 'confirmed' }),
          }, async () => ({ kind: 'ignored' }));
        }
        return out;
      };

      await sendThreadMsg('omt_a', 'lark:cli_cd_1|om_a1');
      expect(followupSpy).toHaveBeenCalledTimes(1);

      // 话题 B 属于同一父群 oc_shared_parent，60s 冷却期内应被拦截（不额外唤醒 AI）
      await sendThreadMsg('omt_b', 'lark:cli_cd_1|om_b1');
      expect(followupSpy).toHaveBeenCalledTimes(1);
    } finally {
      await handle.dispose();
    }
  });
});
