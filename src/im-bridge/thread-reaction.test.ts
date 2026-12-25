import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
import { listKnownTargets, loadKnownThreadParents } from '../features/warm-sessions.js';
import { registerGatewayEventListener } from '../features/ext-gateway-events.js';
import { reserveCooldownSlot } from '../gateway/debounce.js';
import { SessionManager } from '../session/session-manager.js';
import { getManagerByNs } from '../features/session-registry.js';
import { healStuckTurn, markTurnDispatched, noteTurnProgress } from '../session/turn-activity.js';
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

      // 3. openThreadChat 正常创建子话题并写入 peerContexts，拒绝在子话题下嵌套创建与私聊创建
      const opened = await sender.openThreadChat({ scope: 'group', targetId: 'oc_main_1' }, 'om_root_77');
      expect(opened.ok).toBe(true);
      expect(opened.replyTarget?.targetId).toBe('omt_opened_om_root_77');
      expect((opened.replyTarget?.platformRef as Record<string, unknown>)?.parentPeerId).toBe('oc_main_1');
      expect(sender.getPeerContext('omt_opened_om_root_77')?.parentPeerId).toBe('oc_main_1');
      expect(threadChatSpy).toHaveBeenCalledWith('lark:cli_1|oc_main_1', 'om_root_77');

      const nested = await sender.openThreadChat(opened.replyTarget!, 'om_sub_1');
      expect(nested.ok).toBe(false);
      expect(nested.error).toContain('嵌套');

      const c2cRejected = await sender.openThreadChat({ scope: 'c2c', targetId: 'ou_dm_1' }, 'om_dm_root');
      expect(c2cRejected.ok).toBe(false);
      expect(c2cRejected.error).toContain('私聊');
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

    // 非飞书平台在未探测到 addReaction/removeReaction 时不盲目宣称支持 reactions
    const discordNoReact = probeOfficialChannelInfo({
      platform: 'discord',
      satoriId: 'discord:d_1',
      getFallbackBot: () => ({
        modes: { text: { elements: { has: () => false }, limits: {} } },
      }),
    });
    expect(discordNoReact.has('reactions')).toBe(false);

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

      // 主人对 2 秒前（上一回合，turnStartAt 之前）的旧消息点 ❌ → 严格拒绝（无 5s 宽限窗）
      await emitReaction(makeReaction({
        emoji: '❌',
        user: { id: 'ou_owner_1' },
        message: {
          ...makeReaction().message,
          time: Date.now() - 2_000,
        },
      }));
      expect(cancelSpy).not.toHaveBeenCalled();

      // 主人对当前活跃回合消息（time >= turnStartAt）点 ❌ → 立即 cancel + 通知，紧接着 3s 内再点一次被防抖拦截
      const curTurnMsgTime = Date.now() + 50;
      await emitReaction(makeReaction({
        emoji: '❌',
        user: { id: 'ou_owner_1' },
        message: {
          ...makeReaction().message,
          time: curTurnMsgTime,
        },
      }));
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledWith({ kind: 'user' });
      expect(sentMarkdown.some((m) => m.text.includes('中断当前生成'))).toBe(true);

      await emitReaction(makeReaction({
        emoji: '🛑',
        user: { id: 'ou_owner_1' },
        message: {
          ...makeReaction().message,
          time: curTurnMsgTime,
        },
      }));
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

  it('v2 回归 1（防抖开启 + 令牌回滚保护）：debounce 模式下子话题共享父群冷却，且旧派发回滚不抹除新派发冷却', async () => {
    // 1. 令牌回滚保护单测：A 预占后被 B 覆写，A 回滚不得抹掉 B 的有效时间戳
    const bucket = new Map<string, number>();
    const rbA = reserveCooldownSlot(bucket, 'oc_parent_tok', 1000);
    expect(bucket.get('oc_parent_tok')).toBe(1000);
    const rbB = reserveCooldownSlot(bucket, 'oc_parent_tok', 2000);
    expect(bucket.get('oc_parent_tok')).toBe(2000);
    rbA.restore();
    expect(bucket.get('oc_parent_tok')).toBe(2000);
    // B 自身回滚则正确还原到 prev=1000，二次调用幂等
    rbB.restore();
    expect(bucket.get('oc_parent_tok')).toBe(1000);
    const rbC = reserveCooldownSlot(bucket, 'oc_parent_tok', 3000);
    rbB.restore(); // 过期句柄二次调用不得影响 C
    expect(bucket.get('oc_parent_tok')).toBe(3000);
    rbC.restore();
    expect(bucket.get('oc_parent_tok')).toBe(1000);

    // 2. 防抖开启（生产默认）下：未 @ 普通消息在话题 A 触发 freeIntervalSec 后，话题 B 命中父群冷却延迟不立刻派发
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
      appId: 'cli_deb_1',
      appSecret: '',
      cwd: tmpDir,
      dataRoot: tmpDir,
      settingsNs: 'im-lark-deb',
      ownedByInstance: true,
      outboundMode: 'adaptive',
      requireMention: false,
      behavior: {
        freeIntervalSec: 60,
        mentionIntervalSec: 0,
        directIntervalSec: 0,
        debounce: { enabled: true, maxWaitSec: 0.05, silenceSec: 0.03, maxMessages: 20, busyMode: 'queue' },
      },
      sticker: { gates: { enabled: false, bannedGroups: [] } },
      groupAdmin: { enabled: false, owners: ['ou_owner_1'], manageGroup: '', maxMuteMinutes: 60, autoApprove: false },
      botplayEvents: [],
    } as never, silentLogger, {
      claimsOverride: ['lark:cli_deb_1'],
      ownedByInstance: true,
    });

    try {
      const sendPlain = async (threadId: string, msgKey: string) => {
        for (const fn of [...(listeners.get('im/message') ?? [])]) {
          await fn({
            message: {
              key: msgKey,
              seq: 1,
              chat: {
                key: `lark:cli_deb_1|${threadId}`,
                bot: 'lark:cli_deb_1',
                ref: { id: threadId, type: 'thread', parent: { id: 'oc_deb_parent', type: 'group' } },
                parent: 'lark:cli_deb_1|oc_deb_parent',
              },
              sender: { id: 'ou_u1', name: '群友' },
              content: { type: 'text', attrs: { content: '防抖普通话题消息' }, children: [] },
              text: '防抖普通话题消息',
              addressed: false,
              time: Date.now(),
            },
            reply: async () => ({ status: 'confirmed' }),
            send: async () => ({ status: 'confirmed' }),
          }, async () => ({ kind: 'ignored' }));
        }
      };

      await sendPlain('omt_deb_a', 'lark:cli_deb_1|om_da1');
      await new Promise((r) => setTimeout(r, 120));
      expect(followupSpy).toHaveBeenCalledTimes(1);

      // 兄弟话题 B 在 60s 冷却期内不应立即派发
      await sendPlain('omt_deb_b', 'lark:cli_deb_1|om_db1');
      await new Promise((r) => setTimeout(r, 120));
      expect(followupSpy).toHaveBeenCalledTimes(1);
    } finally {
      await handle.dispose();
    }
  });

  it('v2 回归 2（持久化台账兜底 + file:// URL 拦截 + 自定义目录不穿透读旧台账）', async () => {
    const customStickerDir = join(tmpDir, 'custom-stickers');
    const legacyStickerDir = join(tmpDir, '表情包');
    const libDir = join(customStickerDir, 'lib');
    mkdirSync(libDir, { recursive: true });
    mkdirSync(legacyStickerDir, { recursive: true });

    // 1. 自定义 stickerDir 已有 0 条话题的 known-chats.jsonl 时，绝不穿透回落去读旧 表情包/known-chats.jsonl
    writeFileSync(
      join(legacyStickerDir, 'known-chats.jsonl'),
      `${JSON.stringify({ scope: 'group', id: 'omt_stale', isThread: true, parentId: 'oc_stale' })}\n`,
      'utf8',
    );
    writeFileSync(
      join(customStickerDir, 'known-chats.jsonl'),
      `${JSON.stringify({ scope: 'group', id: 'oc_only_normal' })}\n`,
      'utf8',
    );
    const noFallthrough = loadKnownThreadParents(tmpDir, customStickerDir);
    expect(noFallthrough.size).toBe(0);

    // 2. 写入新话题到 customStickerDir/known-chats.jsonl 后，即使 peerContexts 为空（冷启动/过期）且 Dock 传裸 target，
    //    sendMedia（含 file:// URL 路径）仍能通过台账查出父群并命中 bannedGroups
    writeFileSync(
      join(customStickerDir, 'known-chats.jsonl'),
      `${JSON.stringify({ scope: 'group', id: 'omt_dock_thread', isThread: true, parentId: 'oc_banned_parent_2' })}\n`,
      'utf8',
    );
    const stickerFile = join(libDir, 'meme.png');
    writeFileSync(stickerFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    initStickerGate(customStickerDir, silentLogger, 'ns-v2-ledger');
    const unbind = bindStickerGates(() => ({
      enabled: true,
      bannedGroups: ['oc_banned_parent_2'],
      activityMinMsgs: 0,
      activityWindowSec: 3600,
      maxPerWindow: 0,
      perWindowSec: 600,
      dailyBudgetPerGroup: 0,
      dupTTLHours: 0,
      perTurnMax: 3,
      libRoots: [],
    }), customStickerDir);

    const sendSpy = vi.fn(async () => ({ status: 'confirmed' as const }));
    const sender = createOfficialImSender({
      satoriId: 'lark:cli_v2',
      platform: 'lark',
      getIm: () => ({ send: sendSpy, sendMarkdown: sendSpy } as unknown as ImServiceLike),
      dataRoot: tmpDir,
      stickerDir: customStickerDir,
      logger: silentLogger,
    });

    try {
      // 裸 target（无 platformRef、无 peerContexts）+ 真实路径 → 走 known-chats.jsonl 兜底拦截
      await expect(sender.sendMedia(
        { scope: 'group', targetId: 'omt_dock_thread' },
        'image',
        { localPath: stickerFile },
      )).rejects.toBeInstanceOf(StickerGateDenied);

      // file:// URL 形式路径（分别通过 localPath 和 url 传入）→ 先 fileURLToPath 还原，照样命中 StickerGateDenied
      const fileUrl = pathToFileURL(stickerFile).href;
      await expect(sender.sendMedia(
        { scope: 'group', targetId: 'omt_dock_thread' },
        'image',
        { localPath: fileUrl },
      )).rejects.toBeInstanceOf(StickerGateDenied);

      await expect(sender.sendMedia(
        { scope: 'group', targetId: 'omt_dock_thread' },
        'image',
        { url: fileUrl },
      )).rejects.toBeInstanceOf(StickerGateDenied);

      // 伪造目标/父群错配（扩展传虚假 targetId/parentPeerId 指向非禁群，但实际 chatKey 投递到禁发父群的子话题）→ 按真实目的地拦截
      await expect(sender.sendMedia(
        {
          scope: 'group',
          targetId: 'oc_allowed_decoy',
          platformRef: {
            chatKey: 'lark:cli_v2|omt_dock_thread',
            chatType: 'thread',
            isThread: true,
            parentPeerId: 'oc_allowed_decoy_parent',
          },
        },
        'image',
        { localPath: stickerFile },
      )).rejects.toBeInstanceOf(StickerGateDenied);

      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      unbind();
    }
  });

  it('v2 回归 3（Web 恢复无 platformRef 补齐话题父群坐标 + 表情中断严格绑定 turnDispatched 与 currentTurnMessageIds）', async () => {
    const stickerDir = join(tmpDir, '表情包');
    mkdirSync(stickerDir, { recursive: true });
    writeFileSync(
      join(stickerDir, 'known-chats.jsonl'),
      `${JSON.stringify({ scope: 'group', id: 'omt_web_rec', isThread: true, parentId: 'oc_web_parent' })}\n`,
      'utf8',
    );

    // 1. SessionManager.getOrCreate 传入无 platformRef 的裸 ReplyTarget（模拟 Web 恢复/预热）→ 自动从台账补齐 isThread & parentPeerId
    const fakeAgents = {
      get: () => undefined,
      resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => ({
        agent: { id: resumeSessionId, ctx: {}, session: { id: resumeSessionId, events: [] }, cancel: vi.fn(), followup: vi.fn(), whenIdle: async () => {} },
        dispose: async () => {},
      })),
      create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
        agent: { id: sessionId, ctx: {}, session: { id: sessionId, events: [] }, cancel: vi.fn(), followup: vi.fn(), whenIdle: async () => {} },
        dispose: async () => {},
      })),
    } as never;
    const fakeCtx = { get: () => undefined, on: () => () => {}, root: undefined as unknown };
    fakeCtx.root = fakeCtx;
    const sm = new SessionManager(fakeCtx as never, fakeAgents, {
      appId: 'cli_web_1',
      appSecret: '',
      cwd: tmpDir,
      dataRoot: tmpDir,
      settingsNs: 'im-lark-web-rec',
    } as never, silentLogger);

    try {
      const rec = await sm.getOrCreate('group', 'omt_web_rec', '', { scope: 'group', targetId: 'omt_web_rec' });
      expect(rec.isThread).toBe(true);
      expect(rec.parentPeerId).toBe('oc_web_parent');
    } finally {
      await sm.disposeAll();
    }

    // 2. reactionStopGesture 严格回合绑定：
    //    - 仅 turnActive=true、turnDispatched=false（预占位）不中断；
    //    - 本回合已发消息 ID 记入 currentTurnMessageIds 后，对其他 ID 点 ❌ 不中断，命中本回合 ID 才中断。
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const cancelSpy = vi.fn();
    const liveAgents = new Map<string, unknown>();
    let sendSeq = 0;
    const im: Partial<ImServiceLike> = {
      sendMarkdown: vi.fn(async () => ({
        status: 'confirmed' as const,
        handle: { parts: [{ id: `om_turn_sent_${++sendSeq}` }] },
      })),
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
        const agent = { id: resumeSessionId, ctx: {}, session: { id: resumeSessionId, events: [] }, cancel: cancelSpy, followup: vi.fn(), inject: vi.fn(), whenIdle: async () => {} };
        liveAgents.set(resumeSessionId, agent);
        return { agent, dispose: async () => {} };
      }),
      create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
        const agent = { id: sessionId, ctx: {}, session: { id: sessionId, events: [] }, cancel: cancelSpy, followup: vi.fn(), inject: vi.fn(), whenIdle: async () => {} };
        liveAgents.set(sessionId, agent);
        return { agent, dispose: async () => {} };
      }),
    } as never;

    const handle = installOfficialImBridge(rootCtx as never, agents, {
      appId: 'cli_bind_1',
      appSecret: '',
      cwd: tmpDir,
      dataRoot: tmpDir,
      settingsNs: 'im-lark-bind',
      ownedByInstance: true,
      outboundMode: 'adaptive',
      requireMention: false,
      reactionStopGesture: true,
      behavior: {
        freeIntervalSec: 0,
        mentionIntervalSec: 0,
        directIntervalSec: 0,
        debounce: { enabled: false, maxWaitSec: 0, silenceSec: 0, maxMessages: 20, busyMode: 'queue' },
      },
      sticker: { gates: { enabled: false, bannedGroups: [] } },
      groupAdmin: { enabled: false, owners: ['ou_owner_1'], manageGroup: '', maxMuteMinutes: 60, autoApprove: false },
      botplayEvents: [],
    } as never, silentLogger, {
      claimsOverride: ['lark:cli_bind_1'],
      ownedByInstance: true,
    });

    const emitReaction = async (msgId: string, timeMs: number) => {
      for (const fn of [...(listeners.get('im/reaction') ?? [])]) {
        await fn({
          id: `ev-${Math.random().toString(36).slice(2)}`,
          action: 'added',
          emoji: '❌',
          chat: { key: 'lark:cli_bind_1|oc_g1', bot: 'lark:cli_bind_1', ref: { id: 'oc_g1', type: 'group' } },
          user: { id: 'ou_owner_1', name: '主人' },
          message: {
            key: `lark:cli_bind_1|${msgId}`,
            seq: 1,
            chat: { key: 'lark:cli_bind_1|oc_g1', bot: 'lark:cli_bind_1', ref: { id: 'oc_g1', type: 'group' } },
            sender: { id: 'cli_bind_1', self: true },
            content: { type: 'text', attrs: { content: 'out' }, children: [] },
            text: 'out',
            addressed: false,
            time: timeMs,
            via: 'self',
          },
          time: timeMs,
        });
      }
      await new Promise((r) => setTimeout(r, 10));
    };

    try {
      // 先通过真实消息建立记录
      for (const fn of [...(listeners.get('im/message') ?? [])]) {
        await fn({
          message: {
            key: 'lark:cli_bind_1|om_in_b1',
            seq: 1,
            chat: { key: 'lark:cli_bind_1|oc_g1', bot: 'lark:cli_bind_1', ref: { id: 'oc_g1', type: 'group' } },
            sender: { id: 'ou_owner_1', name: '主人' },
            content: { type: 'text', attrs: { content: '开始任务' }, children: [] },
            text: '开始任务',
            addressed: true,
            time: Date.now(),
          },
          reply: async () => ({ status: 'confirmed' }),
          send: async () => ({ status: 'confirmed' }),
        }, async () => ({ kind: 'ignored' }));
      }
      const mgr = getManagerByNs('im-lark-bind')!;
      const liveSender = mgr.sender!;
      const rec = mgr.findByPeer('group', 'oc_g1')!;

      // A. 模拟仅入站预占位（turnActive=true, turnDispatched=false）→ 严禁取消
      rec.turnActive = true;
      rec.turnDispatched = false;
      await emitReaction('om_any_1', Date.now() + 100);
      expect(cancelSpy).not.toHaveBeenCalled();

      // B. 恢复 turnDispatched=true，通过本实例 sender 发送一条消息写入 currentTurnMessageIds
      rec.turnDispatched = true;
      await liveSender.sendMarkdown({ scope: 'group', targetId: 'oc_g1' }, '正在生成第一段…');
      expect(rec.currentTurnMessageIds?.has('om_turn_sent_1')).toBe(true);

      // 对非本回合 ID（哪怕时间戳更新）点 ❌ → 不中断
      await emitReaction('om_prev_turn_msg', Date.now() + 200);
      expect(cancelSpy).not.toHaveBeenCalled();

      // 对精确命中的本回合消息 ID 点 ❌ → 立即取消
      await emitReaction('om_turn_sent_1', Date.now() + 200);
      expect(cancelSpy).toHaveBeenCalledTimes(1);

      // C. v3 回归：
      //    1) 流式 openStream 首帧 onOpen 立即登记 ID（含多分片），生成中途点 ❌ 可精确命中；
      //    2) healStuckTurn 自愈保活不清空当前回合 ID；
      //    3) 异步发送跨 turnSeq 切回合后绝不污染新回合 currentTurnMessageIds。
      let resolveDelayedSend: ((val: unknown) => void) | undefined;
      const streamCalls: Array<{ onOpen?: (h: unknown) => void }> = [];
      (im as Record<string, unknown>).stream = vi.fn(async (_chatKey: string, opts?: { onOpen?: (h: unknown) => void }) => {
        streamCalls.push(opts ?? {});
        opts?.onOpen?.({ parts: [{ id: 'om_stream_open_1' }, { id: 'om_stream_open_2' }] });
        return {
          update: () => {},
          close: async () => ({ status: 'confirmed' as const, handle: { parts: [{ id: 'om_stream_close_3' }] } }),
        };
      });
      const origSendMd = im.sendMarkdown;
      im.sendMarkdown = vi.fn(() => new Promise((r) => { resolveDelayedSend = r; })) as never;

      // 开启全新回合（turnSeq 递增、清空旧 ID）
      markTurnDispatched(rec, Date.now(), { refresh: true });
      expect(rec.currentTurnMessageIds?.size ?? 0).toBe(0);

      // 发起一条慢异步发送（在回合切代前捕获 turnSeq）
      const slowSendPromise = liveSender.sendMarkdown({ scope: 'group', targetId: 'oc_g1' }, '旧回合慢消息');

      // 在慢发送回来前，流式卡片首帧 onOpen 登记全部分片 ID
      const stream = liveSender.openStream!({ scope: 'group', targetId: 'oc_g1' });
      await stream.update('流式首帧…');
      expect(rec.currentTurnMessageIds?.has('om_stream_open_1')).toBe(true);
      expect(rec.currentTurnMessageIds?.has('om_stream_open_2')).toBe(true);

      // 卡死自愈（keepOrigin: true）后工具恢复进展，不得清空本回合已登记的流式首帧 ID
      rec.turnActiveAt = Date.now() - 30 * 60_000;
      rec.turnProgressAt = undefined;
      expect(healStuckTurn(rec)).toBe(true);
      noteTurnProgress(rec);
      expect(rec.currentTurnMessageIds?.has('om_stream_open_1')).toBe(true);

      // 开启下一全新回合（递增 turnSeq 并清空集合），此时旧回合的慢发送才回来 → 绝不污染新回合
      markTurnDispatched(rec, Date.now(), { refresh: true });
      expect(rec.currentTurnMessageIds?.size ?? 0).toBe(0);
      resolveDelayedSend?.({ status: 'confirmed' as const, handle: { parts: [{ id: 'om_stale_from_prev_turn' }] } });
      await slowSendPromise;
      expect(rec.currentTurnMessageIds?.has('om_stale_from_prev_turn')).toBe(false);
      im.sendMarkdown = origSendMd;
    } finally {
      await handle.dispose();
    }
  });

  it('话题优化回归：新话题首次建档自动从父私聊/父群 fork 上下文（不设 parentSession、不归档父会话）、/new forceNew 不重叉父档，且仅首条消息保留话题根引用', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const followupTextsBySession = new Map<string, string[]>();
    const liveAgents = new Map<string, { id: string; ctx: Record<string, unknown>; session: { id: string; events: unknown[] }; cancel: ReturnType<typeof vi.fn>; followup: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn>; whenIdle: () => Promise<void> }>();
    const forkCalls: Array<{ parentId: string; childId: string; at: number; meta?: Record<string, unknown> }> = [];
    const flushCalls: string[] = [];
    const createdFromDataIds: string[] = [];
    const createdFreshIds: string[] = [];

    const makeAgent = (sid: string) => {
      const followup = vi.fn((msg: unknown) => {
        const text = typeof msg === 'string'
          ? msg
          : (typeof (msg as { content?: unknown })?.content === 'string'
            ? String((msg as { content: string }).content)
            : JSON.stringify(msg));
        const arr = followupTextsBySession.get(sid) ?? [];
        arr.push(text);
        followupTextsBySession.set(sid, arr);
      });
      const agent = {
        id: sid,
        ctx: {},
        session: { id: sid, events: [] },
        cancel: vi.fn(),
        followup,
        inject: vi.fn(),
        whenIdle: async () => {},
      };
      liveAgents.set(sid, agent);
      return agent;
    };

    const im: Partial<ImServiceLike> = {
      sendMarkdown: vi.fn(async () => ({ status: 'confirmed' as const })),
      send: vi.fn(async () => ({ status: 'confirmed' as const })),
      chat: () => undefined,
      bot: () => ({}),
    };
    const sessionsService = {
      flush: vi.fn(async (sess: { id?: string }) => {
        if (sess?.id) flushCalls.push(sess.id);
      }),
    };
    const sessionQuery = {
      observeSession: vi.fn(async (parentId: string) => ({
        events: [
          { seq: 1, type: 'turn/start' },
          { seq: 2, type: 'user/message' },
          { seq: 3, type: 'turn/end' },
        ],
        persistedEventCount: 3,
        data: {
          persistedEventCount: 3,
          fork: async (childId: string, opts: { at: number; meta?: Record<string, unknown> }) => {
            forkCalls.push({ parentId, childId, at: opts.at, meta: opts.meta });
            return { id: childId, forkedFrom: parentId, at: opts.at };
          },
        },
        [Symbol.dispose]: () => {},
      })),
    };

    const rootCtx = {
      get: (name: string) => {
        if (name === 'im') return im;
        if (name === 'sessions') return sessionsService;
        if (name === 'sessionQuery') return sessionQuery;
        return undefined;
      },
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
        // 仅已建档的会话可 resume，首次出现的新会话抛 ENOENT
        if (liveAgents.has(resumeSessionId)) {
          return { agent: liveAgents.get(resumeSessionId)!, dispose: async () => {} };
        }
        throw new Error(`ENOENT: session ${resumeSessionId} not found`);
      }),
      create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
        createdFreshIds.push(sessionId);
        return { agent: makeAgent(sessionId), dispose: async () => {} };
      }),
      createFromData: vi.fn(async (childData: { id: string }) => {
        createdFromDataIds.push(childData.id);
        return { agent: makeAgent(childData.id), dispose: async () => {} };
      }),
    } as never;

    const handle = installOfficialImBridge(rootCtx as never, agents, {
      appId: 'cli_tf_1',
      appSecret: '',
      cwd: tmpDir,
      dataRoot: tmpDir,
      settingsNs: 'im-lark-tf',
      ownedByInstance: true,
      outboundMode: 'adaptive',
      requireMention: false,
      behavior: {
        freeIntervalSec: 0,
        mentionIntervalSec: 0,
        directIntervalSec: 0,
        debounce: { enabled: false, maxWaitSec: 0, silenceSec: 0, maxMessages: 20, busyMode: 'queue' },
      },
      sticker: { gates: { enabled: false, bannedGroups: [] } },
      groupAdmin: { enabled: false, owners: ['ou_owner_1'], manageGroup: '', maxMuteMinutes: 60, autoApprove: false },
      botplayEvents: [],
    } as never, silentLogger, {
      claimsOverride: ['lark:cli_tf_1'],
      ownedByInstance: true,
    });

    const emitMsg = async (msg: Record<string, unknown>) => {
      for (const fn of [...(listeners.get('im/message') ?? [])]) {
        await fn({
          message: msg,
          reply: async () => ({ status: 'confirmed' }),
          send: async () => ({ status: 'confirmed' }),
        }, async () => ({ kind: 'ignored' }));
      }
    };

    try {
      // 1. 先在父私聊（direct → c2c）发一条消息建立父会话
      await emitMsg({
        key: 'lark:cli_tf_1|om_dm_root',
        seq: 1,
        chat: {
          key: 'lark:cli_tf_1|oc_dm_1',
          bot: 'lark:cli_tf_1',
          ref: { id: 'oc_dm_1', type: 'direct' },
        },
        sender: { id: 'ou_owner_1', name: '做早饭' },
        content: { type: 'text', attrs: { content: '父私聊先聊一句' }, children: [] },
        text: '父私聊先聊一句',
        addressed: true,
        time: Date.now(),
      });

      const mgr = getManagerByNs('im-lark-tf')!;
      const parentRec = mgr.findByPeer('c2c', 'oc_dm_1');
      expect(parentRec).toBeDefined();
      const parentSid = String(parentRec!.sessionId);

      // 2. 在父私聊的根消息上展开话题（飞书楼中楼：每条消息都带 parent_id=root_id → quote.key===rootMessageKey）
      const threadChat = {
        key: 'lark:cli_tf_1|oc_dm_1#om_dm_root',
        bot: 'lark:cli_tf_1',
        ref: {
          id: 'oc_dm_1#om_dm_root',
          type: 'thread',
          parent: { id: 'oc_dm_1', type: 'direct' },
          rootMessageId: 'om_dm_root',
        },
        parent: 'lark:cli_tf_1|oc_dm_1',
        rootMessage: 'lark:cli_tf_1|om_dm_root',
      };

      // 第 1 条话题消息：首次建档应从父私聊会话 fork，且保留一次根引用 [引]
      await emitMsg({
        key: 'lark:cli_tf_1|om_th_1',
        seq: 2,
        chat: threadChat,
        sender: { id: 'ou_owner_1', name: '做早饭' },
        content: { type: 'text', attrs: { content: '话题第一句' }, children: [] },
        text: '话题第一句',
        quote: { key: 'lark:cli_tf_1|om_dm_root', text: '根消息原文内容', sender: { id: 'cli_tf_1', name: '鲸鱼' } },
        addressed: true,
        time: Date.now(),
      });

      const threadRec = mgr.findByPeer('group', 'oc_dm_1#om_dm_root');
      expect(threadRec).toBeDefined();
      const threadSid = String(threadRec!.sessionId);
      expect(threadSid).not.toBe(parentSid);
      // 必须调用过 flush(parent) + observeSession(parentSid) + data.fork(threadSid) + createFromData
      expect(flushCalls).toContain(parentSid);
      expect(forkCalls).toHaveLength(1);
      expect(forkCalls[0]?.parentId).toBe(parentSid);
      expect(forkCalls[0]?.childId).toBe(threadSid);
      expect(forkCalls[0]?.at).toBe(3);
      expect(forkCalls[0]?.meta?.parentSession).toBeUndefined();
      expect(createdFromDataIds).toContain(threadSid);
      // 父私聊会话丝毫不受影响（未取消、仍在线）
      expect(parentRec!.agent.cancel).not.toHaveBeenCalled();
      expect(mgr.findByPeer('c2c', 'oc_dm_1')?.sessionId).toBe(parentSid);

      // 模拟第 1 回合完成，以便第 2、3 条消息作为独立新回合进入 followup
      threadRec!.turnActive = false;
      threadRec!.turnDispatched = false;

      // 第 2 条话题消息：飞书仍带 quote=rootMessageKey → 自动剥离冗余 [引]
      await emitMsg({
        key: 'lark:cli_tf_1|om_th_2',
        seq: 3,
        chat: threadChat,
        sender: { id: 'ou_owner_1', name: '做早饭' },
        content: { type: 'text', attrs: { content: '话题第二句' }, children: [] },
        text: '话题第二句',
        quote: { key: 'lark:cli_tf_1|om_dm_root', text: '根消息原文内容', sender: { id: 'cli_tf_1', name: '鲸鱼' } },
        addressed: true,
        time: Date.now(),
      });
      threadRec!.turnActive = false;
      threadRec!.turnDispatched = false;

      // 第 3 条话题消息：真正引用话题内的另一条消息（quote.key !== rootMessageKey）→ 必须保留 [引]
      await emitMsg({
        key: 'lark:cli_tf_1|om_th_3',
        seq: 4,
        chat: threadChat,
        sender: { id: 'ou_owner_1', name: '做早饭' },
        content: { type: 'text', attrs: { content: '针对第一句的追问' }, children: [] },
        text: '针对第一句的追问',
        quote: { key: 'lark:cli_tf_1|om_th_1', text: '话题第一句', sender: { id: 'ou_owner_1', name: '做早饭' } },
        addressed: true,
        time: Date.now(),
      });

      const threadTexts = followupTextsBySession.get(threadSid) ?? [];
      expect(threadTexts).toHaveLength(3);
      expect(threadTexts[0]).toContain('[引]');
      expect(threadTexts[0]).toContain('根消息原文内容');
      expect(threadTexts[1]).not.toContain('[引]');
      expect(threadTexts[1]).not.toContain('根消息原文内容');
      expect(threadTexts[2]).toContain('[引]');
      expect(threadTexts[2]).toContain('话题第一句');

      // 3. 在话题内 forceNew（/new 或 /bot-reset 弃旧开新）：必须建全新空档，绝不重新 fork 父会话
      await mgr.remove('group', 'oc_dm_1#om_dm_root');
      const freshThreadRec = await mgr.getOrCreate(
        'group',
        'oc_dm_1#om_dm_root',
        'ou_owner_1',
        {
          scope: 'group',
          targetId: 'oc_dm_1#om_dm_root',
          platformRef: {
            chatKey: 'lark:cli_tf_1|oc_dm_1#om_dm_root',
            chatType: 'thread',
            isThread: true,
            parentPeerId: 'oc_dm_1',
            parentScope: 'c2c',
            rootMessageKey: 'lark:cli_tf_1|om_dm_root',
          },
        },
        { forceNew: true },
      );
      expect(forkCalls).toHaveLength(1);
      expect(createdFreshIds).toContain(String(freshThreadRec.sessionId));
    } finally {
      await handle.dispose();
    }
  });
});
