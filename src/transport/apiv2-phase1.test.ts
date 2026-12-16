import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildUserMessage, extractStructuredMsgElements } from './inbound.js';
import { createOutboundHandler, ADAPTIVE_MAX_PASSIVE_ADMIN, ADAPTIVE_MAX_PASSIVE_C2C } from './outbound.js';
import type { SessionRecord } from '../session/types.js';
import type { QQBotSender } from './outbound-buffer.js';

describe('inbound message_type=101/102 structured elements', () => {
  it('提取并行消息(101)与合并转发(102)的 msg_elements 并清洗 BiDi，且不重复 msg.content', () => {
    expect(extractStructuredMsgElements({
      msgType: 101,
      content: '第一句',
      msgElements: [
        { content: '第一句' },
        { content: '\u200b第二\u202e句' },
      ],
    })).toBe('[并行消息]\n第二句');

    expect(extractStructuredMsgElements({
      msgType: 102,
      content: '',
      msgElements: [
        { msg_idx: 'm1', content: 'Alice: 晚上吃啥' },
        {
          msg_idx: 'm2',
          content: '',
          msg_elements: [
            { msg_idx: 'm3', content: '同意' },
            { msg_idx: 'm4', content: '\u200b同意' },
            { msg_idx: 'm3', content: '同意' }, // 同 msg_idx 去重
          ],
        },
      ],
    })).toBe('[合并转发聊天记录]\nAlice: 晚上吃啥\n同意\n同意');

    // 普通消息(0)和引用消息(103)不走此通道
    expect(extractStructuredMsgElements({
      msgType: 103,
      content: '回复',
      msgElements: [{ content: '被引用内容' }],
    })).toBe('');
  });

  it('主人名称含零宽字符时，isNamesakeOfOwner 仍能识别重名群友并附带消歧 openid', () => {
    const out = buildUserMessage(
      '你好',
      '',
      'IMPOSTOR_OPENID_123456',
      'Alice\u200b',
      true,
      false,
      '1216a',
      undefined,
      'OWNER_OPENID_999999',
      'Alice\u200b',
      '',
    );
    expect(out).toContain('IMPOSTOR_OPENID_123456');
  });
});

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: 'sess-1',
    sessionKey: 'group:G1',
    scope: 'group',
    peerId: 'G1',
    senderId: 'U1',
    agent: {} as never,
    replyTarget: { scope: 'group', targetId: 'G1', msgId: 'MSG_1' },
    lastActivity: Date.now(),
    lastInboundAt: Date.now(),
    ...overrides,
  } as SessionRecord;
}

function makeBotSpy() {
  const sentTargets: Array<{ scope: string; targetId: string; msgId?: string }> = [];
  const bot: QQBotSender = {
    sendMarkdown: vi.fn(async (target) => {
      sentTargets.push({ ...(target as { scope: string; targetId: string; msgId?: string }) });
      return undefined;
    }),
    sendText: vi.fn(async (target) => {
      sentTargets.push({ ...(target as { scope: string; targetId: string; msgId?: string }) });
      return undefined;
    }),
    sendMedia: vi.fn(async () => undefined),
    createStreamingWriter: vi.fn(() => undefined as never),
  } as unknown as QQBotSender;
  return { bot, sentTargets };
}

describe('OutboundRouter API v2 Phase 1 (58m window / admin 48x / C2C typing)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('被动回复窗口放宽至 58 分钟（30 分钟内仍带 msgId，59 分钟后切主动）', async () => {
    const { bot, sentTargets } = makeBotSpy();
    const rec = makeRecord({ lastInboundAt: Date.now() - 30 * 60_000 });
    const manager = {
      findBySessionId: () => rec,
      groupAdmin: { peekBotState: () => ({ member_role: 'member' }) },
    } as never;
    const handler = createOutboundHandler(
      manager,
      bot,
      { outboundMode: 'adaptive', streaming: false, textChunkLimit: 2000, cwd: process.cwd() } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );

    handler({ header: { id: 'sess-1' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '30分钟内回复' }] } },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(sentTargets[0]?.msgId).toBe('MSG_1');

    // 59 分钟前入站 → 超过 58 分钟窗口，自动转主动（去 msgId）
    rec.lastInboundAt = Date.now() - 59 * 60_000;
    handler({ header: { id: 'sess-1' } }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '59分钟后回复' }] } },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(sentTargets[1]?.msgId).toBeUndefined();
  });

  it('显式配置 highPassiveQuotaGroups 放宽同一 msg_id 被动上限至 48 条；未配置群限 5 条；C2C 限制 4 条', async () => {
    const { bot, sentTargets } = makeBotSpy();
    const rec = makeRecord({
      sessionKey: 'group:G_ADMIN',
      replyTarget: { scope: 'group', targetId: 'G_ADMIN', msgId: 'M_ADMIN' },
    });
    const manager = {
      findBySessionId: () => rec,
      groupAdmin: undefined,
    } as never;
    const handler = createOutboundHandler(
      manager,
      bot,
      {
        outboundMode: 'adaptive',
        streaming: false,
        highPassiveQuotaGroups: ['G_ADMIN'],
        textChunkLimit: 2000,
        cwd: process.cwd(),
      } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );

    expect(ADAPTIVE_MAX_PASSIVE_ADMIN).toBe(48);
    expect(ADAPTIVE_MAX_PASSIVE_C2C).toBe(4);
    for (let i = 0; i < 6; i++) {
      handler({ header: { id: 'sess-1' } }, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: `第 ${i + 1} 条` }] } },
      });
    }
    await vi.waitFor(() => expect(sentTargets).toHaveLength(6), { timeout: 6000 });
    // 普通群第 6 条就会去 msgId；显式高配额群前 6 条全部保持被动 msgId
    expect(sentTargets.every((t) => t.msgId === 'M_ADMIN')).toBe(true);

    // C2C 第 5 条起自动转主动（官方上限 4 条）
    const c2cSpy = makeBotSpy();
    const c2cRec = makeRecord({
      sessionId: 'sess-c2c',
      sessionKey: 'c2c:U1',
      scope: 'c2c',
      peerId: 'U1',
      replyTarget: { scope: 'c2c', targetId: 'U1', msgId: 'M_C2C' },
    });
    const c2cHandler = createOutboundHandler(
      { findBySessionId: () => c2cRec } as never,
      c2cSpy.bot,
      { outboundMode: 'adaptive', streaming: false, textChunkLimit: 2000, cwd: process.cwd() } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );
    for (let i = 0; i < 5; i++) {
      c2cHandler({ header: { id: 'sess-c2c' } }, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: `私聊 ${i + 1}` }] } },
      });
    }
    await vi.waitFor(() => expect(c2cSpy.sentTargets).toHaveLength(5), { timeout: 6000 });
    expect(c2cSpy.sentTargets.slice(0, 4).every((t) => t.msgId === 'M_C2C')).toBe(true);
    expect(c2cSpy.sentTargets[4]?.msgId).toBeUndefined();
  }, 15_000);

  it('私聊 typing 不受 groupAdmin.enabled 门控（回退 mediaApi）、跨回合保留 25s 节流、触发前复核热更开关', () => {
    vi.useFakeTimers();
    const sendC2cInputNotify = vi.fn(async () => ({ ok: true }));
    const rec = makeRecord({
      sessionId: 'sess-c2c',
      sessionKey: 'c2c:U1',
      scope: 'c2c',
      peerId: 'U1',
      replyTarget: { scope: 'c2c', targetId: 'U1', msgId: 'M_C2C' },
    });
    const { bot } = makeBotSpy();
    const cfg = { outboundMode: 'adaptive', streaming: false, c2cTypingNotify: true, textChunkLimit: 2000, cwd: process.cwd() };
    // groupAdmin 为 undefined（默认未开群管理），回退使用 mediaApi
    const handler = createOutboundHandler(
      { findBySessionId: () => rec, groupAdmin: undefined, mediaApi: { sendC2cInputNotify } } as never,
      bot,
      cfg as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );

    // 触发 tool/call 后 1.5s 发送一次 typing
    handler({ header: { id: 'sess-c2c' } }, {
      type: 'tool/call',
      data: { callId: 'c1', name: 'read', arguments: '{}' },
    });
    vi.advanceTimersByTime(1400);
    expect(sendC2cInputNotify).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(200);
    expect(sendC2cInputNotify).toHaveBeenCalledTimes(1);
    expect(sendC2cInputNotify).toHaveBeenCalledWith('U1', 30, 'M_C2C');

    // 回合很快结束，下一回合仍在 25s 节流期内 → 不应提前重发
    handler({ header: { id: 'sess-c2c' } }, { type: 'turn/end', data: {} });
    vi.advanceTimersByTime(2000);
    handler({ header: { id: 'sess-c2c' } }, {
      type: 'tool/call',
      data: { callId: 'c2', name: 'grep', arguments: '{}' },
    });
    vi.advanceTimersByTime(2000);
    expect(sendC2cInputNotify).toHaveBeenCalledTimes(1);

    // 过完 25s 节流期后排期，但 1.5s 内热更关闭 c2cTypingNotify → 触发前复核拦截，不发送
    vi.advanceTimersByTime(25_000);
    handler({ header: { id: 'sess-c2c' } }, {
      type: 'tool/call',
      data: { callId: 'c3', name: 'read', arguments: '{}' },
    });
    vi.advanceTimersByTime(500);
    cfg.c2cTypingNotify = false;
    vi.advanceTimersByTime(1500);
    expect(sendC2cInputNotify).toHaveBeenCalledTimes(1);

    // 重新打开，若在 1.5s 内会话换代（fork / /new 改写 sessionId）则丢弃旧通知且不消耗 25s 节流
    cfg.c2cTypingNotify = true;
    handler({ header: { id: 'sess-c2c' } }, { type: 'turn/end', data: {} });
    handler({ header: { id: 'sess-c2c' } }, {
      type: 'tool/call',
      data: { callId: 'c4', name: 'read', arguments: '{}' },
    });
    vi.advanceTimersByTime(500);
    rec.sessionId = 'sess-c2c-forked';
    vi.advanceTimersByTime(1500);
    expect(sendC2cInputNotify).toHaveBeenCalledTimes(1);

    // 换代后的新会话可立即正常触发 typing（未被旧会话无效通知占掉节流）
    handler({ header: { id: 'sess-c2c-forked' } }, {
      type: 'tool/call',
      data: { callId: 'c5', name: 'read', arguments: '{}' },
    });
    vi.advanceTimersByTime(1600);
    expect(sendC2cInputNotify).toHaveBeenCalledTimes(2);
  });

  it('未配置 highPassiveQuotaGroups 时，自动用 owners[0] 经 mediaApi 探测群主/管理员并放宽至 48 条被动额度', async () => {
    const { bot, sentTargets } = makeBotSpy();
    const rec = makeRecord({
      sessionKey: 'group:G_DEV_AUTO',
      replyTarget: { scope: 'group', targetId: 'G_DEV_AUTO', msgId: 'M_AUTO' },
    });
    let probed = false;
    const probeDeveloperHighQuota = vi.fn(async () => {
      await Promise.resolve();
      probed = true;
      return true;
    });
    const peekDeveloperHighQuota = vi.fn(() => (probed ? true : undefined));
    // groupAdmin 为 undefined，验证走 mediaApi 回退且不受 groupAdmin.enabled 门控
    const manager = {
      findBySessionId: () => rec,
      groupAdmin: undefined,
      mediaApi: { peekDeveloperHighQuota, probeDeveloperHighQuota },
      adminOwners: () => ['OWNER_0'],
    } as never;
    const handler = createOutboundHandler(
      manager,
      bot,
      {
        outboundMode: 'adaptive',
        streaming: false,
        textChunkLimit: 2000,
        cwd: process.cwd(),
      } as never,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    );

    // 第一条触发异步 probeDeveloperHighQuota，后续第 2..6 条命中 peek=true → 全部保持被动 msgId
    for (let i = 0; i < 6; i++) {
      handler({ header: { id: 'sess-1' } }, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: `自动探测第 ${i + 1} 条` }] } },
      });
    }
    await vi.waitFor(() => expect(sentTargets).toHaveLength(6), { timeout: 6000 });
    expect(probeDeveloperHighQuota).toHaveBeenCalledWith('G_DEV_AUTO', 'OWNER_0');
    expect(sentTargets.every((t) => t.msgId === 'M_AUTO')).toBe(true);
  }, 15_000);
});
