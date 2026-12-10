/**
 * 流式路径的 `[RECALL]` 处理（第十六版修正）。
 *
 * 背景：撤回指令原来只在 `sendRichOutbound`（静态）里处理，
 *   而流式成功后**不再走静态** ⇒ `[RECALL]` 会原样显示在聊天里、也不撤回。
 *
 * 这里钉死三件事：
 *   ① 指令不正文流；
 *   ② 流式成功后真的调了 `recallLast` / `recallByIndex`；
 *   ③ 跨 delta 拆分（`[RE` + `CALL]`）也认。
 */
import { describe, expect, it, vi } from 'vitest';
import { OutboundBuffer } from './outbound-buffer.js';
import type { StreamSessionLike } from './outbound-buffer.js';

function createSession(sink: string[]): StreamSessionLike {
  return {
    update: vi.fn(async (t: string) => { sink.push(t); }),
    complete: vi.fn(async () => undefined),
  };
}

function createBot(sink: string[]) {
  return {
    sendMarkdown: vi.fn(async () => ({ id: 'm1' })),
    sendText: vi.fn(async () => ({ id: 'm1' })),
    sendMedia: vi.fn(async () => ({ id: 'm2' })),
    recallLast: vi.fn(async () => true),
    recallByIndex: vi.fn(async () => true),
    // ⚠️ 必须**同步**返回（`this.session = bot.openStream(tgt)` 不 await）
    openStream: vi.fn(() => createSession(sink)),
  };
}

const RECORD = {
  sessionKey: 'k',
  sessionId: 's',
  replyTarget: { scope: 'c2c' as const, targetId: 'user1' },
  scope: 'c2c' as const,
  peerId: 'user1',
  senderId: 'user1',
  lastActivity: Date.now(),
};

const LOGGER = { debug() {}, info() {}, warn() {}, error() {} } as never;

function makeBuffer(bot: unknown): OutboundBuffer {
  return new OutboundBuffer(RECORD as never, bot as never, 2000, LOGGER, true, process.cwd());
}

async function waitFor(fn: () => boolean, timeout = 1000): Promise<void> {
  const t0 = Date.now();
  while (!fn() && Date.now() - t0 < timeout) await new Promise((r) => setTimeout(r, 10));
}

describe('流式路径的 [RECALL]', () => {
  it('① 指令不进正文流，且流式成功后执行撤回', async () => {
    const sink: string[] = [];
    const bot = createBot(sink);
    const buf = makeBuffer(bot);

    buf.append('好的，撤掉上一条 [RECALL]');
    await buf.flush();
    await waitFor(() => bot.recallLast.mock.calls.length > 0 || sink.length > 0);

    const streamed = sink.join('');
    // ★ 核心：标记不能出现在正文里
    expect(streamed).not.toContain('[RECALL]');
    expect(streamed).toContain('撤掉上一条');
    // ★ 核心：真的执行了撤回（统一走 recallByIndex，与静态路径同口径）
    expect(bot.recallByIndex).toHaveBeenCalledTimes(1);
    expect(bot.recallByIndex.mock.calls[0]?.[1]).toBe(1);
    // 流式成功时不该再走静态重发
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('② [RECALL:3] 走 recallByIndex(3)', async () => {
    const sink: string[] = [];
    const bot = createBot(sink);
    const buf = makeBuffer(bot);

    buf.append('清理 [RECALL:3] 结束');
    await buf.flush();
    await waitFor(() => bot.recallByIndex.mock.calls.length > 0 || sink.length > 0);

    expect(sink.join('')).not.toContain('[RECALL:3]');
    expect(bot.recallByIndex).toHaveBeenCalledTimes(1);
    expect(bot.recallByIndex.mock.calls[0]?.[1]).toBe(3);
    expect(bot.recallLast).not.toHaveBeenCalled();
  });

  it('③ 跨 delta 拆分的 [RE + CALL] 也要识别', async () => {
    const sink: string[] = [];
    const bot = createBot(sink);
    const buf = makeBuffer(bot);

    buf.append('前文 [RE');
    buf.append('CALL] 后文');
    await buf.flush();
    await waitFor(() => bot.recallLast.mock.calls.length > 0 || sink.length > 0);

    const streamed = sink.join('');
    expect(streamed).not.toContain('[RE');
    expect(streamed).not.toContain('CALL]');
    expect(streamed).toContain('前文');
    expect(streamed).toContain('后文');
    expect(bot.recallByIndex).toHaveBeenCalledTimes(1);
    expect(bot.recallByIndex.mock.calls[0]?.[1]).toBe(1);
  });

  it('⑤ [RECALLING] 这种无效候选不能吃掉后面的真指令', async () => {
    const sink: string[] = [];
    const bot = createBot(sink);
    const buf = makeBuffer(bot);

    // `[RECALLING]` 校验失败后，旧实现会 `return out` 把后面真正的 `[RECALL]` 一起漏进正文。
    buf.append('说明 [RECALLING] [RECALL]');
    await buf.flush();
    await waitFor(() => bot.recallByIndex.mock.calls.length > 0 || sink.length > 0);

    const streamed = sink.join('');
    expect(streamed).toContain('[RECALLING]');      // 无效候选照常当正文
    expect(bot.recallByIndex).toHaveBeenCalledTimes(1);   // 真指令仍被执行
  });

  it('⑥ 媒体候选与 [RECALL 残段同时存在时正文保序', async () => {
    const sink: string[] = [];
    const bot = createBot(sink);
    const buf = makeBuffer(bot);

    // `[RE` 残段与未闭合媒体候选同时在缓冲里时，正文必须保序：
    //   不能变成 `说明 [RE[MEDIA:image|/tmp/`。
    buf.append('说明 [MEDIA:image|/tmp/[RE');
    await buf.flush();

    const streamed = sink.join('');
    // ★ 核心：`说明` 必须在最前
    expect(streamed.indexOf('说明')).toBe(0);
  });

  it('④ 纯 [RECALL] 消息（无可撤回）也不该把指令发出去', async () => {
    const sink: string[] = [];
    const bot = createBot(sink);
    bot.recallLast.mockResolvedValue(false);
    const buf = makeBuffer(bot);

    buf.append('[RECALL]');
    await buf.flush();

    // 纯指令：没有正文可流式，静态路径会处理（这里只断言正文流里没有标记）
    expect(sink.join('')).not.toContain('[RECALL]');
  });
});
