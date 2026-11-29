import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOutboundHandler } from './outbound.js';
import { configureOutboundExtensions, loadOutboundExtensions, registerOutboundOwner, type OutboundCtx } from '../features/ext-outbound.js';
import { sendRichOutbound, type QQBotSender } from './outbound-buffer.js';
import type { ImQQBotConfig } from '../config.js';
import type { SessionManager, SessionRecord } from '../session/index.js';
import type { Logger } from '../types.js';

vi.mock('../features/four-source.js', () => ({
  noteTurnSignals: vi.fn(), applyTurnAttitude: vi.fn(), extractInnerText: () => '',
}));
vi.mock('../features/thinking-log.js', () => ({ noteThinking: vi.fn() }));
vi.mock('./tool-presenter.js', () => ({ formatToolResult: () => '工具结果\n第二行' }));

const inspectKey = Symbol.for('qqbot.test.transport-metadata');
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
let root: string;
let seen: Array<Pick<OutboundCtx, 'source' | 'phase' | 'text'>>;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'transport-metadata-'));
  configureOutboundExtensions({ dataRoot: root, logger });
  seen = [];
  Reflect.set(globalThis, inspectKey, (ctx: OutboundCtx) => {
    seen.push({ source: ctx.source, phase: ctx.phase, text: ctx.text });
  });
  const dir = join(root, '.qqbot-extensions/outbound');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'inspect.mjs'), 'export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.transport-metadata")](ctx); return next(); };');
  expect((await loadOutboundExtensions({ dataRoot: root, logger })).total).toBe(1);
});

afterEach(async () => {
  await loadOutboundExtensions({ dataRoot: join(root, 'empty'), logger });
  Reflect.deleteProperty(globalThis, inspectKey);
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function setup(streaming = false, scope: 'group' | 'c2c' = 'group', webTurnSilent = false) {
  const bot = {
    sendMarkdown: vi.fn(async () => undefined),
    sendMedia: vi.fn(async () => undefined),
    openStream: vi.fn(() => ({ update: vi.fn(async () => undefined), complete: vi.fn(async () => undefined) })),
  } as unknown as QQBotSender;
  registerOutboundOwner(root, bot);
  const record = {
    sessionKey: `${scope}:peer`, replyTarget: { scope, targetId: 'peer', msgId: 'inbound' },
    lastInboundAt: Date.now(), agent: {},
  } as unknown as SessionRecord;
  const config = { dataRoot: root, streaming, textChunkLimit: 4500, outboundMode: 'detail', showToolResults: true, webTurnSilent } as ImQQBotConfig;
  const handler = createOutboundHandler({ findBySessionId: () => record } as unknown as SessionManager, bot, config, logger);
  const emit = (type: string, data: Record<string, unknown>) => handler({ header: { id: 'session' } }, { type, data });
  const reply = (text: string) => emit('assistant/message', { message: { content: [{ type: 'text', text }] } });
  return { bot, record, emit, reply };
}

async function settle() {
  await vi.dynamicImportSettled();
  await vi.runAllTimersAsync();
  await vi.dynamicImportSettled();
  expect(logger.error).not.toHaveBeenCalled();
}

describe('发送入口的来源透传', () => {
  it('完整正文标记为 assistant/message', async () => {
    setup().reply('你好');
    await settle();
    expect(seen).toEqual([expect.objectContaining({ source: 'assistant/message', phase: 'send' })]);
  });

  it('缓冲区静态发送沿用完整正文来源', async () => {
    const h = setup();
    h.emit('assistant/chunk', { chunk: { type: 'text-delta', text: '**重点**' } });
    h.reply('**重点**');
    await settle();
    expect(seen).toEqual([expect.objectContaining({ source: 'assistant/message' })]);
  });

  it('成功的私聊流式发送不新增扩展调用', async () => {
    const h = setup(true, 'c2c');
    h.emit('assistant/chunk', { chunk: { type: 'text-delta', text: '你好' } });
    h.reply('你好');
    await settle();
    expect(h.bot.openStream).toHaveBeenCalledOnce();
    expect(seen).toEqual([]);
  });

  it('私聊流式失败后，静态降级仍标记完整正文来源', async () => {
    const h = setup(true, 'c2c');
    vi.mocked(h.bot.openStream).mockImplementation(() => { throw new Error('no stream'); });
    h.emit('assistant/chunk', { chunk: { type: 'text-delta', text: '你好' } });
    h.reply('你好');
    await settle();
    expect(seen).toEqual([expect.objectContaining({ source: 'assistant/message' })]);
  });

  it('工具调用和工具结果分别标记原事件名', async () => {
    const h = setup();
    h.emit('tool/call', { callId: 'call', name: 'read_file', arguments: '{}' });
    h.emit('tool/result', { message: { source: { callId: 'call' } } });
    await settle();
    expect(seen).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'tool/call' }),
      expect.objectContaining({ source: 'tool/result' }),
    ]));
  });

  it('异常结束提示标记为 turn/end', async () => {
    const h = setup();
    h.emit('turn/end', { reason: { kind: 'error', error: { code: 'FAILED', message: 'failure' } } });
    await settle();
    expect(seen).toEqual([expect.objectContaining({ source: 'turn/end' })]);
  });

  it('回合结束配图钩子保留最后一块正文的来源', async () => {
    const h = setup();
    h.reply('最后一块正文');
    await settle();
    h.emit('turn/end', {});
    await settle();
    expect(seen).toEqual([
      expect.objectContaining({ source: 'assistant/message', phase: 'send' }),
      expect.objectContaining({ source: 'assistant/message', phase: 'turnEnd', text: '最后一块正文' }),
    ]);
  });

  it('★ 扩展在 turnEnd 里 rewrite 了正文 ⇒ 走正常管道真发出去（旧版静默丢弃）', async () => {
    // 2026-11-29：`runOutboundTurnEnd` 的返回值原来被裸 await 丢掉，
    // 扩展在那里 `ctx.rewrite()` 会拿到 true 却**没有任何人消费** —— 静默假装成功。
    // 现在只要改了正文（且没 killed），内核就按 `sendRichOutbound` 发（分块/[MEDIA:]/短号全在）。
    const dir = join(root, '.qqbot-extensions/outbound');
    writeFileSync(
      join(dir, 'turn-rewrite.mjs'),
      [
        'export default (ctx, next) => {',
        "  if (ctx.phase === 'turnEnd') ctx.rewrite('扩展拼好的完整正文');",
        '  return next();',
        '};',
      ].join('\n'),
    );
    expect((await loadOutboundExtensions({ dataRoot: root, logger })).total).toBe(2);

    const h = setup();
    h.reply('第一块');
    await settle();
    h.reply('第二块');
    await settle();
    (h.bot.sendMarkdown as unknown as { mockClear: () => void }).mockClear();

    h.emit('turn/end', {});
    await settle();

    expect(h.bot.sendMarkdown).toHaveBeenCalledWith(expect.anything(), '扩展拼好的完整正文');
  });

  it('★ turnEnd 里 kill 掉的接正文不再发（改写无效）', async () => {
    const dir = join(root, '.qqbot-extensions/outbound');
    writeFileSync(
      join(dir, 'turn-kill.mjs'),
      [
        'export default (ctx, next) => {',
        "  if (ctx.phase === 'turnEnd') { ctx.rewrite('不该发出去'); ctx.annihilate('test'); }",
        '  return next();',
        '};',
      ].join('\n'),
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    const h = setup();
    h.reply('唯一一块');
    await settle();
    (h.bot.sendMarkdown as unknown as { mockClear: () => void }).mockClear();

    h.emit('turn/end', {});
    await settle();

    expect(h.bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('★ web 静默回合里 turnEnd 改写**不该发**（旧版会绕过 webTurnSilent 把正文甩到 QQ）', async () => {
    // 2026-11-29（子代理审查 🟡-1）：webTurnSilent 时 send() 会跳过正文，但 noteGenerated 仍留 st.last；
    // 扩展在 turnEnd 改完这边直接发 ⇒ 本该静默的 web 回合正文进了 QQ。
    // 而且不能在提交时现场重算 —— 轮末提交是异步的，turnOrigin 早在函数末尾就被清了。
    const dir = join(root, '.qqbot-extensions/outbound');
    writeFileSync(
      join(dir, 'turn-rewrite.mjs'),
      [
        'export default (ctx, next) => {',
        "  if (ctx.phase === 'turnEnd') ctx.rewrite('扩展拼好的完整正文');",
        '  return next();',
        '};',
      ].join('\n'),
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    const h = setup(false, 'c2c', true);
    // 造一个 web 回合：不是 QQ 入站触发、期间 QQ 也没动静
    const rec = h.record as unknown as { turnOrigin?: string; turnStartAt?: number; lastInboundAt?: number };
    rec.turnOrigin = undefined;
    rec.turnStartAt = 1_000_000;
    rec.lastInboundAt = 0;

    h.reply('这段本该静默');
    await settle();
    (h.bot.sendMarkdown as unknown as { mockClear: () => void }).mockClear();

    h.emit('turn/end', {});
    await settle();

    expect(h.bot.sendMarkdown).not.toHaveBeenCalled();
  });

  it('旧发送调用没有来源时使用 unknown', async () => {
    const h = setup();
    await sendRichOutbound(h.bot, h.record.replyTarget, '**旧调用**', 4500, undefined);
    expect(seen).toEqual([expect.objectContaining({ source: 'unknown' })]);
  });
});
