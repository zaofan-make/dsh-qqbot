/**
 * outbound-stream-v2.test.ts — Batch 4.1 验收（v2+ 私聊流式复活）
 *
 * 背景：v2+ 宿主**只发** `agent/assistant-stream`（不再有 `assistant/chunk`），
 *   而 buffer 原来只在 `onChunk()`（旧事件）里建 ⇒ 流式永远建不起来、等于死的。
 *
 * 本文件钉住 4 件事：
 *   ① 只发 text-delta 也能让正文送达（流式真的活了）
 *   ② **不该流式的会话绝不建 buffer** —— 建了就等于绕开 `send()` 的全部闸门
 *      （silent / gateSilenced / webTurnSilent）
 *   ③ 重试（attempt 换代）时旧 buffer 作废、新 attempt 正文仍能送达
 *   ④ `flush()` 发送期间新到的 chunk **不会丢**（原实现 `finally` 会一起清掉）
 */
import { describe, it, expect, vi } from 'vitest';
import { createOutboundHandler } from './outbound.js';
import type { SessionLike } from './outbound.js';
import type { SessionRecord } from '../session/index.js';
import type { Logger, ReplyTarget, ImQQBotConfig } from '../types.js';
import type { QQBotSender, StreamSessionLike } from './outbound-buffer.js';
import { OutboundBuffer } from './outbound-buffer.js';

const c2cTarget: ReplyTarget = { scope: 'c2c', targetId: 'user1', msgId: 'msg1' };

/**
 * 轮询等待条件成立（最多 timeoutMs）。
 * ⚠️ 全量跑时机器负载高，`setTimeout(20)` 这种固定延时不够稳 —— 会偶发失败。
 */
async function waitFor(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}
const groupTarget: ReplyTarget = { scope: 'group', targetId: 'g1', msgId: 'msg2' };

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function createSession(): StreamSessionLike {
  return { update: vi.fn().mockResolvedValue(undefined), complete: vi.fn().mockResolvedValue(undefined) };
}

function createBot(openStreamImpl?: () => StreamSessionLike): QQBotSender {
  return {
    sendMarkdown: vi.fn().mockResolvedValue(undefined),
    openStream: vi.fn(openStreamImpl ?? (() => createSession())),
  } as unknown as QQBotSender;
}

function createRecord(target: ReplyTarget, extra?: Partial<SessionRecord>): SessionRecord {
  return {
    sessionId: 'agent1',
    key: 'k',
    sessionKey: 'qq:group:g1:user1',
    replyTarget: target,
    agent: {},
    createdAt: 0,
    lastActiveAt: 0,
    ...extra,
  } as unknown as SessionRecord;
}

function createConfig(over?: Partial<ImQQBotConfig>): ImQQBotConfig {
  return {
    streaming: true,
    outboundMode: 'adaptive',
    textChunkLimit: 4500,
    webTurnSilent: false,
    ...over,
  } as unknown as ImQQBotConfig;
}

/** 造一个只认 agent1 的假 SessionManager */
function createManager(record: SessionRecord): unknown {
  return {
    findBySessionId: (id: string) => (id === 'agent1' ? record : undefined),
    groupAdmin: undefined,
    mediaApi: undefined,
  };
}

function makeHandler(record: SessionRecord, config: ImQQBotConfig, bot: QQBotSender) {
  const manager = createManager(record);
  return createOutboundHandler(
    manager as never,
    bot,
    config,
    createLogger(),
  );
}

const session1: SessionLike = { header: { id: 'agent1' } };

describe('4.1 v2+ 流式复活', { timeout: 30_000 }, () => {
  it('① 只发 text-delta（无 assistant/chunk）→ 流式 writer 收到增量', async () => {
    const stream = createSession();
    const bot = createBot(() => stream);
    const handler = makeHandler(createRecord(c2cTarget), createConfig(), bot);

    handler.routeStreamFrame('agent1', { kind: 'attempt-start', attemptId: 'a1' });
    handler.routeStreamFrame('agent1', { kind: 'text-delta', attemptId: 'a1', text: '你' });
    handler.routeStreamFrame('agent1', { kind: 'text-delta', attemptId: 'a1', text: '好' });

    // 完整消息到达 → buffer.flush() → writer.finish() → openStream + update + complete
    handler(session1, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '你好' }] } },
    } as never);
    // flush 是 `void trackSend(...)`（不 await）→ 轮询等流式通道打开
    await waitFor(() => (bot.openStream as unknown as { mock: { calls: unknown[][] } }).mock.calls.length > 0);

    // ① 流式通道被打开（v2+ 只发 text-delta 也能开起来 = 流式真的活了）
    expect(bot.openStream).toHaveBeenCalled();
    // ② 增量确实喂给了 writer（不是空跑）
    const updateCalls = (stream.update as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const allText = updateCalls.map((c) => String(c[0] ?? "")).join("");
    expect(allText).toContain("你");
    // ③ 收尾
    expect(stream.complete).toHaveBeenCalled();
  });

  it('② silent 模式：绝不建 buffer（正文不该绕过 send 直接出站）', async () => {
    const stream = createSession();
    const bot = createBot(() => stream);
    const handler = makeHandler(createRecord(c2cTarget), createConfig({ outboundMode: 'silent' }), bot);

    handler.routeStreamFrame('agent1', { kind: 'attempt-start', attemptId: 'a1' });
    handler.routeStreamFrame('agent1', { kind: 'text-delta', attemptId: 'a1', text: '不该发出去' });
    handler(session1, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '不该发出去' }] } },
    } as never);
    await Promise.resolve();

    // 关键断言：既没开流，也没走静态发送
    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('② 群聊：不建 buffer（群聊始终不流式）', async () => {
    const stream = createSession();
    const bot = createBot(() => stream);
    const handler = makeHandler(createRecord(groupTarget), createConfig(), bot);

    handler.routeStreamFrame('agent1', { kind: 'text-delta', attemptId: 'a1', text: '群消息' });
    handler(session1, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '群消息' }] } },
    } as never);
    await Promise.resolve();

    // 关键：群聊**不建 buffer** ⇒ 不开流（正文由 onMessage → send() 走静态路径）
    expect(bot.openStream).not.toHaveBeenCalled();
  });

  it('② webTurnSilent 且本回合 QQ 无活动：不建 buffer', async () => {
    const stream = createSession();
    const bot = createBot(() => stream);
    const rec = createRecord(c2cTarget, {
      turnOrigin: 'web',
      turnStartAt: 1000,
      lastInboundAt: 500,
    } as never);
    const handler = makeHandler(rec, createConfig({ webTurnSilent: true }), bot);

    handler.routeStreamFrame('agent1', { kind: 'text-delta', attemptId: 'a1', text: 'web 回合正文' });
    handler(session1, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'web 回合正文' }] } },
    } as never);
    await new Promise((r) => setTimeout(r, 30));

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).not.toHaveBeenCalled();   // send() 里被 webTurnSilent 拦掉
  });

  it('③ 重试换 attempt：旧 buffer 作废，新 attempt 正文仍能送达', async () => {
    const stream = createSession();
    const bot = createBot(() => stream);
    const handler = makeHandler(createRecord(c2cTarget), createConfig(), bot);

    handler.routeStreamFrame('agent1', { kind: 'attempt-start', attemptId: 'a1' });
    handler.routeStreamFrame('agent1', { kind: 'text-delta', attemptId: 'a1', text: '第一次（作废）' });
    // 重试：换 attemptId
    handler.routeStreamFrame('agent1', { kind: 'attempt-start', attemptId: 'a2' });
    handler.routeStreamFrame('agent1', { kind: 'text-delta', attemptId: 'a2', text: '第二次（要送达）' });
    handler(session1, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '第二次（要送达）' }] } },
    } as never);
    // flush 是 fire-and-forget → 轮询等 writer 收到增量（全量跑时机器慢，固定 tick 不稳）
    await waitFor(() =>
      (stream.update as unknown as { mock: { calls: unknown[][] } }).mock.calls.length > 0,
    );

    // 关键：新 attempt 的正文**没有**因为"attempt 不一致"被当成旧帧丢掉
    const updates = (stream.update as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => String(c[0] ?? "")).join("");
    expect(updates).toContain("第二次");
    // 旧 attempt 的内容不该出现在最终流里（buffer 被 cancel 过）
    expect(updates).not.toContain("第一次");
  });
});

describe('4.1 flush 不再吞 chunk', { timeout: 30_000 }, () => {
  it('④ 发送期间新 append 的 chunk 会补发（原实现 finally 会一起清掉）', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const sent: string[] = [];
    const bot = {
      sendMarkdown: vi.fn(async (_t: ReplyTarget, text: string) => {
        sent.push(text);
        if (sent.length === 1) await gate;   // 第一批卡住，模拟"发送慢"
      }),
    } as unknown as QQBotSender;

    // streamingEnabled=false → 走静态路径，行为可预测
    const buffer = new OutboundBuffer(createRecord(c2cTarget), bot, 4500, createLogger(), false);
    buffer.append('A');
    const p = buffer.flush();
    // 等第一批真正开始发送（卡在 gate 上）
    await waitFor(() => sent.length >= 1);
    // 发送还在进行中时，又来了新 chunk
    buffer.append('B');
    try {
      release?.();
      await p;
    } finally {
      release?.();   // 兜底：异常路径也放行，别让 timer 挂着
    }

    expect(sent).toEqual(['A', 'B']);
  });

  it('④ cancel 之后 append 不再喂给已中止的 writer', async () => {
    const stream = createSession();
    const bot = createBot(() => stream);
    const buffer = new OutboundBuffer(createRecord(c2cTarget), bot, 4500, createLogger(), true);

    buffer.append('前半');
    buffer.cancel();
    const before = (stream.update as unknown as { mock: { calls: unknown[][] } }).mock.calls.length;
    buffer.append('后半（已取消，不该再喂 writer）');
    const after = (stream.update as unknown as { mock: { calls: unknown[][] } }).mock.calls.length;
    expect(after).toBe(before);
  });
});
