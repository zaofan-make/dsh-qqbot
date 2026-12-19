/**
 * ext-outbound-v2.test.ts — 出站扩展 v2 能力回归测试（2026-12-19）：
 *   1. 可选 order / priority 稳定排序 + 重载/卸载 dispose() 生命周期（缓存命中不误调）
 *   2. 一等公民出站装饰：ctx.setKeyboard / ctx.setSuggestPrompt 多扩展协作合发 + 群聊过滤 + 最终块挂载 + 降级回落
 *   3. ctx.signal / ctx.deadlineMs 超时中止防双发 + 超时后 mutator 拒写
 *   4. ctx.target.peerId ↔ targetId 双向互通 + ctx.identity.peer.peerId
 *   5. ctx.getConfig(defaults) 按文件 id 读取面板配置 + 原型污染防御
 *   6. ctx.sessionModel 只读快照
 *   7. ctx.silenced 静默守卫（拦 ctx.send/sendMedia/emit/markdown/image/media，放行 ctx.rewrite）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureOutboundExtensions,
  loadOutboundExtensions,
  makeOutboundCtx,
  registerOutboundOwner,
  runOutboundChain,
} from './ext-outbound.js';
import { sendRichOutbound, type QQBotSender } from '../transport/outbound-buffer.js';
import type { Logger, ReplyTarget } from '../types.js';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
let root: string;
const hookKey = Symbol.for('qqbot.test.outbound-v2');

function makeBot(overrides: Partial<QQBotSender> = {}): QQBotSender {
  return {
    sendMarkdown: vi.fn(async () => ({ id: 'md' })),
    sendMarkdownWithKeyboard: vi.fn(async () => ({ id: 'kb' })),
    openStream: vi.fn() as never,
    sendMedia: vi.fn(async () => ({ id: 'media' })),
    recallLast: vi.fn(async () => true),
    recallByIndex: vi.fn(async () => true),
    sendC2cWakeup: vi.fn(async () => ({ id: 'wake' })),
    ...overrides,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'outbound-v2-'));
  configureOutboundExtensions({ dataRoot: root, logger });
});

afterEach(async () => {
  delete process.env.QQBOT_EXT_HOOK_TIMEOUT_MS;
  await loadOutboundExtensions({ dataRoot: join(root, 'empty-cleanup'), logger });
  Reflect.deleteProperty(globalThis, hookKey);
  rmSync(root, { recursive: true, force: true });
});

describe('出站扩展 order 稳定排序与 dispose() 生命周期', () => {
  it('按 order 升序执行，同 order 保持原有文件名顺序', async () => {
    const trace: string[] = [];
    Reflect.set(globalThis, hookKey, (tag: string) => trace.push(tag));
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a-default.mjs'), 'export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.outbound-v2")]("a-default"); return next(); };');
    writeFileSync(join(dir, 'b-late.mjs'), 'export const order = 10; export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.outbound-v2")]("b-late"); return next(); };');
    writeFileSync(join(dir, 'c-default.mjs'), 'export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.outbound-v2")]("c-default"); return next(); };');
    writeFileSync(join(dir, 'z-early.mjs'), 'export const order = -10; export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.outbound-v2")]("z-early"); return next(); };');

    const loaded = await loadOutboundExtensions({ dataRoot: root, logger });
    expect(loaded.extensions.map((e) => e.name)).toEqual(['z-early', 'a-default', 'c-default', 'b-late']);

    const sender = {};
    registerOutboundOwner(root, sender);
    await runOutboundChain('你好', { sender, logger });
    expect(trace).toEqual(['z-early', 'a-default', 'c-default', 'b-late']);
  });

  it('热重载时仅对修改/卸载的扩展调用 dispose()，未改动命中缓存的模块不误调', async () => {
    const disposed: string[] = [];
    Reflect.set(globalThis, hookKey, (tag: string) => disposed.push(tag));
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    const fKeep = join(dir, '01-keep.mjs');
    const fChange = join(dir, '02-change.mjs');
    writeFileSync(fKeep, 'export const name = "keep"; export function dispose() { globalThis[Symbol.for("qqbot.test.outbound-v2")]("keep"); } export default (ctx, next) => next();');
    writeFileSync(fChange, 'export const name = "change-v1"; export function dispose() { globalThis[Symbol.for("qqbot.test.outbound-v2")]("change-v1"); } export default (ctx, next) => next();');

    await loadOutboundExtensions({ dataRoot: root, logger });
    expect(disposed).toEqual([]);

    // 修改 02-change.mjs 并推进 mtime，01-keep.mjs 保持不动
    writeFileSync(fChange, 'export const name = "change-v2"; export function dispose() { globalThis[Symbol.for("qqbot.test.outbound-v2")]("change-v2"); } export default (ctx, next) => next();');
    const future = new Date(Date.now() + 5000);
    utimesSync(fChange, future, future);

    await loadOutboundExtensions({ dataRoot: root, logger });
    expect(disposed).toEqual(['change-v1']);

    // 删除全部扩展后重载 → 剩余两个都应被 dispose
    rmSync(fKeep);
    rmSync(fChange);
    await loadOutboundExtensions({ dataRoot: root, logger });
    expect(disposed).toEqual(['change-v1', 'keep', 'change-v2']);
  });
});

describe('一等公民出站装饰（setKeyboard + setSuggestPrompt）', () => {
  it('两个独立扩展协作挂载 keyboard + suggestPrompt，由 sendRichOutbound 在最终正文块统一合发', async () => {
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '01-buttons.mjs'),
      'export default (ctx, next) => { ctx.setKeyboard({ content: { rows: [{ buttons: [{ id: "1" }] }] } }); return next(); };',
    );
    writeFileSync(
      join(dir, '02-suggest.mjs'),
      `export default (ctx, next) => {
        ctx.rewrite(ctx.text.replace(/\\[建议\\]([^\\[]+)\\[\\/建议\\]/g, '').trim());
        ctx.setSuggestPrompt(['摸摸头', { text: '喂白饭' }, '摸摸头', '🎉'.repeat(25), '第四条会被截掉']);
        return next();
      };`,
    );

    await loadOutboundExtensions({ dataRoot: root, logger });
    const sendDecorated = vi.fn(async () => ({ id: 'dec-1' }));
    const bot = makeBot({ sendDecorated });
    registerOutboundOwner(root, bot);

    // 1. 私聊分 2 块：第 1 块走普通 sendMarkdown，最终块走 sendDecorated 同时带 keyboard + 3 条合规 suggestPrompt
    const c2cTarget: ReplyTarget = { scope: 'c2c', targetId: 'U_1', msgId: 'M_1' };
    await sendRichOutbound(bot, c2cTarget, '第一段很长的内容需要被切开。\n\n第二段正文[建议]忽略[/建议]', 16, undefined);
    expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
    expect(sendDecorated).toHaveBeenCalledTimes(1);
    const [, finalChunk, dec] = sendDecorated.mock.calls[0]!;
    expect(finalChunk).not.toContain('[建议]');
    expect(dec.keyboard).toEqual({ content: { rows: [{ buttons: [{ id: '1' }] }] } });
    expect(dec.suggestPrompt).toHaveLength(3);
    expect(dec.suggestPrompt![0]).toEqual({ text: '摸摸头' });
    expect(dec.suggestPrompt![1]).toEqual({ text: '喂白饭' });
    // 按 Unicode 码点截断为 20 个完整 emoji，不劈碎代理对
    expect(Array.from(dec.suggestPrompt![2]!.text)).toHaveLength(20);

    // 2. 群聊自动剥掉 suggestPrompt，仅保留 keyboard
    sendDecorated.mockClear();
    const grpTarget: ReplyTarget = { scope: 'group', targetId: 'G_1', msgId: 'M_2' };
    await sendRichOutbound(bot, grpTarget, '群里你好', 200, undefined);
    expect(sendDecorated).toHaveBeenCalledTimes(1);
    const [, , grpDec] = sendDecorated.mock.calls[0]!;
    expect(grpDec.keyboard).toBeDefined();
    expect(grpDec.suggestPrompt).toBeUndefined();
  });

  it('旧 sender 没有 sendDecorated 时：纯 keyboard 降级走 sendMarkdownWithKeyboard，异常再回落 sendMarkdown', async () => {
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '01-kb-only.mjs'),
      'export default (ctx, next) => { ctx.setKeyboard({ id: "tpl-1" }); return next(); };',
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    const bot = makeBot({
      sendMarkdownWithKeyboard: vi.fn(async () => { throw new Error('kb rejected'); }),
    });
    registerOutboundOwner(root, bot);

    await sendRichOutbound(bot, { scope: 'group', targetId: 'G_2' }, '降级测试', 200, undefined);
    expect(bot.sendMarkdownWithKeyboard).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'G_2' }), '降级测试');
  });
});

describe('出站 ctx 新一等能力（signal / target.peerId / getConfig / sessionModel / silenced）', () => {
  it('硬超时触发 ctx.signal.abort()，阻断下游扩展与迟到的 mutator 写入', async () => {
    process.env.QQBOT_EXT_HOOK_TIMEOUT_MS = '500';
    const events: string[] = [];
    Reflect.set(globalThis, hookKey, (ev: string) => events.push(ev));
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '01-slow.mjs'),
      `export default async (ctx, next) => {
        const push = globalThis[Symbol.for("qqbot.test.outbound-v2")];
        if (typeof ctx.deadlineMs === "number") push("has-deadline");
        ctx.signal?.addEventListener("abort", () => push("aborted"));
        await new Promise((r) => setTimeout(r, 700));
        push("late-rewrite=" + ctx.rewrite("迟到改写"));
        push("late-suggest=" + ctx.setSuggestPrompt(["迟到选项"]));
        return next();
      };`,
    );
    writeFileSync(
      join(dir, '02-after.mjs'),
      'export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.outbound-v2")]("ran-02"); return next(); };',
    );

    await loadOutboundExtensions({ dataRoot: root, logger });
    const bot = makeBot();
    registerOutboundOwner(root, bot);

    await sendRichOutbound(bot, { scope: 'c2c', targetId: 'U_T' }, '原文', 200, undefined);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'U_T' }), '原文');

    await new Promise((r) => setTimeout(r, 300));
    expect(events).toContain('has-deadline');
    expect(events).toContain('aborted');
    expect(events).toContain('late-rewrite=false');
    expect(events).toContain('late-suggest=false');
    expect(events).not.toContain('ran-02');
  });

  it('target.peerId ↔ targetId 互通、sessionModel 只读快照、getConfig 读取面板配置并防御原型污染', async () => {
    const cfgDir = join(root, '.qqbot-extensions', '.state', 'ext-config');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, 'my-cfg-ext.json'),
      '{"enabled":true,"limit":2,"__proto__":{"polluted":true}}',
    );

    const captured: Record<string, unknown> = {};
    Reflect.set(globalThis, hookKey, (data: Record<string, unknown>) => Object.assign(captured, data));

    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'my-cfg-ext.mjs'),
      `export const name = "custom-display-name";
      export default (ctx, next) => {
        const cfg = ctx.getConfig({ enabled: false, limit: 3, extra: "keep" });
        globalThis[Symbol.for("qqbot.test.outbound-v2")]({
          peerId: ctx.target?.peerId,
          targetId: ctx.target?.targetId,
          idPeerId: ctx.identity?.peer?.peerId,
          sessionModel: ctx.sessionModel,
          cfg,
        });
        return next();
      };`,
    );

    await loadOutboundExtensions({ dataRoot: root, logger });
    const sender = {};
    registerOutboundOwner(root, sender);
    await runOutboundChain('你好', {
      sender,
      target: { scope: 'c2c', targetId: 'U_ALIAS', msgId: 'M_9' },
      sessionModel: { provider: 'deepseek', model: 'deepseek-chat', effort: 'low' },
      logger,
    });

    expect(captured.peerId).toBe('U_ALIAS');
    expect(captured.targetId).toBe('U_ALIAS');
    expect(captured.idPeerId).toBe('U_ALIAS');
    expect(captured.sessionModel).toEqual({ provider: 'deepseek', model: 'deepseek-chat', effort: 'low' });
    expect(captured.cfg).toEqual({ enabled: true, limit: 2, extra: 'keep' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('silenced=true 拦下所有外发动作（send/sendMedia/emit/markdown/image/media），同时保留 rewrite()', async () => {
    const bot = makeBot({ sendText: vi.fn(async () => ({ id: 't' })) });
    const ctx = makeOutboundCtx('原文', {
      dataRoot: root,
      sender: bot,
      target: { scope: 'c2c', targetId: 'U_S' },
      phase: 'turnEnd',
      silenced: true,
      logger,
    });

    expect(ctx.silenced).toBe(true);
    expect(await ctx.send('不许发')).toBe(false);
    expect(await ctx.sendMedia({ path: '/tmp/a.png' })).toBe(false);
    expect(await ctx.emit!('不许发')).toBe(false);
    expect(await ctx.markdown!('不许发')).toBe(false);
    expect(await ctx.image!('https://example.com/a.png')).toBe(false);
    expect(await ctx.media!('image', 'https://example.com/a.png', '配文')).toBe(false);
    expect(bot.sendMarkdown).not.toHaveBeenCalled();
    expect(bot.sendText).not.toHaveBeenCalled();
    expect(bot.sendMedia).not.toHaveBeenCalled();

    // rewrite 仍可用（供 turn-once 带媒体豁免提交）
    expect(ctx.rewrite('改写后含[MEDIA:image|/tmp/a.png]')).toBe(true);
    expect(ctx.text).toBe('改写后含[MEDIA:image|/tmp/a.png]');
  });
});
