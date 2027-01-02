import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OutboundBuffer } from './outbound-buffer.js';
import type { QQBotSender, StreamSessionLike } from './outbound-buffer.js';
import { stripOutboundArtifacts } from './strip-artifacts.js';
import type { SessionRecord } from '../session/index.js';
import type { Logger, ReplyTarget } from '../types.js';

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
  };
}

function createRecord(target: ReplyTarget): SessionRecord {
  return {
    sessionId: 's1',
    key: 'k',
    replyTarget: target,
    agent: {},
    createdAt: 0,
    lastActiveAt: 0,
  } as unknown as SessionRecord;
}

const c2cTarget: ReplyTarget = { scope: 'c2c', targetId: 'user1', msgId: 'msg1' };

describe('OutboundBuffer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('流式开启：append + flush → openStream + update + complete', async () => {
    const session = createSession();
    const bot = createBot(() => session);
    const buffer = new OutboundBuffer(createRecord(c2cTarget), bot, 4500, createLogger(), true);

    buffer.append('hello');
    await buffer.flush();

    expect(bot.openStream).toHaveBeenCalledTimes(1);
    expect(session.update).toHaveBeenCalledWith('hello');
    expect(session.complete).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('流式关闭：append + flush → 静态 sendMarkdown', async () => {
    const bot = createBot();
    const buffer = new OutboundBuffer(createRecord(c2cTarget), bot, 4500, createLogger(), false);

    buffer.append('hello');
    await buffer.flush();

    expect(bot.openStream).not.toHaveBeenCalled();
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, 'hello');
  });

  it('流式开启但 openStream 失败 → 降级静态 sendMarkdown', async () => {
    const bot = createBot(() => {
      throw new Error('open failed');
    });
    const buffer = new OutboundBuffer(createRecord(c2cTarget), bot, 4500, createLogger(), true);

    buffer.append('hello');
    await vi.advanceTimersByTimeAsync(200);
    await buffer.flush();

    // 流式从未成功发送 → 降级静态
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, 'hello');
  });

  it('cancel → abort 关闭会话', async () => {
    const session = createSession();
    const bot = createBot(() => session);
    const buffer = new OutboundBuffer(createRecord(c2cTarget), bot, 4500, createLogger(), true);

    buffer.append('hello');
    await vi.advanceTimersByTimeAsync(200);
    buffer.cancel();
    await vi.runAllTimersAsync();

    expect(session.complete).toHaveBeenCalledTimes(1);
  });

  it('流式断尾补发时若切分点在句中，stripTimeHead 不会误删句中的 [12:34]（CodeRabbit #9）', async () => {
    let calls = 0;
    const session: StreamSessionLike = {
      update: vi.fn().mockImplementation(async (txt: string) => {
        calls += 1;
        if (calls === 1) return { delivered: true, deliveredText: txt };
        return { delivered: false, deliveredText: '引用时间是 ' };
      }),
      complete: vi.fn().mockRejectedValue(new Error('stream done failed')),
    };
    const bot = createBot(() => session);
    const stripSpy = vi.fn((t: string) => stripOutboundArtifacts(t, { stripTimeHead: true }));
    const buffer = new OutboundBuffer(
      createRecord(c2cTarget),
      bot,
      4500,
      createLogger(),
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      stripSpy,
    );

    buffer.append('引用时间是 ');
    await vi.advanceTimersByTimeAsync(200);
    buffer.append('[12:34]，不是当前时间。');
    await buffer.flush();

    expect(stripSpy).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '[12:34]，不是当前时间。');
  });

  it('流式断尾恰好落在未闭合围栏代码块内时，保留块内 <think> 示例且剥离闭合后的泄漏 <think>', async () => {
    let calls = 0;
    const prefix = '示例：\n```xml\n';
    const session: StreamSessionLike = {
      update: vi.fn().mockImplementation(async (txt: string) => {
        calls += 1;
        if (calls === 1) return { delivered: true, deliveredText: txt };
        return { delivered: false, deliveredText: prefix };
      }),
      complete: vi.fn().mockRejectedValue(new Error('stream done failed')),
    };
    const bot = createBot(() => session);
    const stripSpy = vi.fn((t: string) => stripOutboundArtifacts(t, { stripTimeHead: true }));
    const buffer = new OutboundBuffer(
      createRecord(c2cTarget),
      bot,
      4500,
      createLogger(),
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      stripSpy,
    );

    buffer.append(prefix);
    await vi.advanceTimersByTimeAsync(200);
    buffer.append('<think>块内示例</think>\n```\n<think>漏网草稿</think>正式尾巴');
    await buffer.flush();

    expect(stripSpy).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '<think>块内示例</think>\n```\n正式尾巴');
  });

  it('流式断尾落在未闭合围栏块内句中时，同时保留块内 [12:34] 与 <think> 示例', async () => {
    let calls = 0;
    const prefix = '示例：\n```xml\nlog ';
    const session: StreamSessionLike = {
      update: vi.fn().mockImplementation(async (txt: string) => {
        calls += 1;
        if (calls === 1) return { delivered: true, deliveredText: txt };
        return { delivered: false, deliveredText: prefix };
      }),
      complete: vi.fn().mockRejectedValue(new Error('stream done failed')),
    };
    const bot = createBot(() => session);
    const stripSpy = vi.fn((t: string) => stripOutboundArtifacts(t, { stripTimeHead: true }));
    const buffer = new OutboundBuffer(
      createRecord(c2cTarget),
      bot,
      4500,
      createLogger(),
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      stripSpy,
    );

    buffer.append(prefix);
    await vi.advanceTimersByTimeAsync(200);
    buffer.append('[12:34] <think>块内示例</think>\n```\n<think>漏网草稿</think>正式尾巴');
    await buffer.flush();

    expect(stripSpy).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(c2cTarget, '[12:34] <think>块内示例</think>\n```\n正式尾巴');
  });
});
