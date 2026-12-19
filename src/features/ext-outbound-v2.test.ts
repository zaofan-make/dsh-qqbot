/**
 * ext-outbound-v2.test.ts — 出站扩展 v2 能力与复审回归测试（2026-12-19）：
 *   1. 可选 order / priority 稳定排序 + dispose() 先清理后加载 + 停用再启用不复用已退役模块
 *   2. 一等公民出站装饰：ctx.setKeyboard / ctx.setSuggestPrompt 多扩展协作合发 + 群聊过滤 + 最终块挂载 + 老 sender 保留键盘降级
 *   3. ctx.signal / ctx.deadlineMs 超时中止：拦 mutator 与前台 send/sendMedia/emit、不误杀已脱钩 background、不计熔断
 *   4. sendViaOutboundChannel 遇 sendDecorated 不确定网络错（含 undici cause 链 / 普通对象）绝不二次重发
 *   5. ctx.target.peerId ↔ targetId & ctx.identity.peer 双向互通 + 中文/带点文件名 ctx.getConfig 同口径读取 + 原型污染防御
 *   6. ctx.sessionModel 只读快照
 *   7. ctx.silenced 静默守卫（拦外发、放行 rewrite 供 turn-once 清理暂存）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureOutboundExtensions,
  isUncertainNetworkError,
  loadOutboundExtensions,
  makeOutboundCtx,
  registerOutboundOwner,
  runOutboundChain,
  sanitizeExtConfigId,
  sendViaOutboundChannel,
} from './ext-outbound.js';
import { sendRichOutbound, type QQBotSender } from '../transport/outbound-buffer.js';
import type { Logger, ReplyTarget } from '../types.js';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
let root: string;
const hookKey = Symbol.for('qqbot.test.outbound-v2');
const regKey = Symbol.for('qqbot.test.outbound-v2-reg');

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
  // 先清空本用例 root 的扩展并重载，确保旧扩展 dispose 干净、不残留脏桶
  rmSync(join(root, '.qqbot-extensions'), { recursive: true, force: true });
  await loadOutboundExtensions({ dataRoot: root, logger });
  Reflect.deleteProperty(globalThis, hookKey);
  Reflect.deleteProperty(globalThis, regKey);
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

  it('热重载先 dispose 旧模块再导入新模块（不把新注册删掉），且未改动缓存模块不误调 dispose', async () => {
    const trace: string[] = [];
    Reflect.set(globalThis, hookKey, (tag: string) => trace.push(tag));
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    const fKeep = join(dir, '01-keep.mjs');
    const fChange = join(dir, '02-change.mjs');
    writeFileSync(
      fKeep,
      `export const name = "keep";
      export function dispose() { globalThis[Symbol.for("qqbot.test.outbound-v2")]("dispose:keep"); }
      export default (ctx, next) => next();`,
    );
    writeFileSync(
      fChange,
      `export const name = "change";
      globalThis[Symbol.for("qqbot.test.outbound-v2-reg")] = "v1";
      globalThis[Symbol.for("qqbot.test.outbound-v2")]("init:v1");
      export function dispose() {
        globalThis[Symbol.for("qqbot.test.outbound-v2")]("dispose:v1");
        globalThis[Symbol.for("qqbot.test.outbound-v2-reg")] = undefined;
      }
      export default (ctx, next) => next();`,
    );

    await loadOutboundExtensions({ dataRoot: root, logger });
    expect(Reflect.get(globalThis, regKey)).toBe('v1');
    expect(trace).toEqual(['init:v1']);

    // 修改 02-change.mjs 并推进 mtime，01-keep.mjs 保持不动
    writeFileSync(
      fChange,
      `export const name = "change";
      globalThis[Symbol.for("qqbot.test.outbound-v2-reg")] = "v2";
      globalThis[Symbol.for("qqbot.test.outbound-v2")]("init:v2");
      export function dispose() {
        globalThis[Symbol.for("qqbot.test.outbound-v2")]("dispose:v2");
        globalThis[Symbol.for("qqbot.test.outbound-v2-reg")] = undefined;
      }
      export default (ctx, next) => next();`,
    );
    const future = new Date(Date.now() + 5000);
    utimesSync(fChange, future, future);

    await loadOutboundExtensions({ dataRoot: root, logger });
    // 旧 dispose 必须在新模块 init 之前执行，且全局注册最终保留 v2，keep 未被误调 dispose
    expect(trace).toEqual(['init:v1', 'dispose:v1', 'init:v2']);
    expect(Reflect.get(globalThis, regKey)).toBe('v2');
  });

  it('停用并重新启用未修改的文件时推进导入代次，重新执行模块顶层初始化而非复用已 dispose 实例', async () => {
    const trace: string[] = [];
    Reflect.set(globalThis, hookKey, (tag: string) => trace.push(tag));
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    const activeFile = join(dir, '01-toggle.mjs');
    const disabledFile = join(dir, '01-toggle.mjs.off');
    writeFileSync(
      activeFile,
      `export const name = "toggle";
      globalThis[Symbol.for("qqbot.test.outbound-v2-reg")] = (globalThis[Symbol.for("qqbot.test.outbound-v2-reg")] || 0) + 1;
      globalThis[Symbol.for("qqbot.test.outbound-v2")]("init#" + globalThis[Symbol.for("qqbot.test.outbound-v2-reg")]);
      export function dispose() { globalThis[Symbol.for("qqbot.test.outbound-v2")]("dispose"); }
      export default (ctx, next) => next();`,
    );

    const r1 = await loadOutboundExtensions({ dataRoot: root, logger });
    expect(r1.total).toBe(1);
    expect(trace).toEqual(['init#1']);

    // 停用（改名移出扫描，不改内容/mtime）
    renameSync(activeFile, disabledFile);
    const r2 = await loadOutboundExtensions({ dataRoot: root, logger });
    expect(r2.total).toBe(0);
    expect(trace).toEqual(['init#1', 'dispose']);

    // 重新启用（原封不动移回，mtime 完全一致）→ 必须重新执行顶层 init#2，且不报为 cached
    renameSync(disabledFile, activeFile);
    const r3 = await loadOutboundExtensions({ dataRoot: root, logger });
    expect(r3.total).toBe(1);
    expect(r3.cachedPaths).toEqual([]);
    expect(trace).toEqual(['init#1', 'dispose', 'init#2']);
  });

  it('.cjs 扩展停用并重新启用时清掉 require.cache，真正重新执行模块初始化', async () => {
    const trace: string[] = [];
    Reflect.set(globalThis, hookKey, (tag: string) => trace.push(tag));
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    const activeCjs = join(dir, '01-cjs-toggle.cjs');
    const disabledCjs = join(dir, '01-cjs-toggle.cjs.off');
    writeFileSync(
      activeCjs,
      `const regKey = Symbol.for("qqbot.test.outbound-v2-reg");
      globalThis[regKey] = (globalThis[regKey] || 0) + 1;
      globalThis[Symbol.for("qqbot.test.outbound-v2")]("cjs-init#" + globalThis[regKey]);
      module.exports = {
        name: "cjs-toggle",
        dispose() { globalThis[Symbol.for("qqbot.test.outbound-v2")]("cjs-dispose"); },
        default: (_ctx, next) => next(),
      };`,
    );

    const r1 = await loadOutboundExtensions({ dataRoot: root, logger });
    expect(r1.total).toBe(1);
    expect(trace).toEqual(['cjs-init#1']);

    renameSync(activeCjs, disabledCjs);
    await loadOutboundExtensions({ dataRoot: root, logger });
    expect(trace).toEqual(['cjs-init#1', 'cjs-dispose']);

    renameSync(disabledCjs, activeCjs);
    const r3 = await loadOutboundExtensions({ dataRoot: root, logger });
    expect(r3.total).toBe(1);
    expect(r3.cachedPaths).toEqual([]);
    expect(trace).toEqual(['cjs-init#1', 'cjs-dispose', 'cjs-init#2']);
  });
});

describe('一等公民出站装饰（setKeyboard + setSuggestPrompt）与不确定错误保护', () => {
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
    expect(Array.from(dec.suggestPrompt![2]!.text)).toHaveLength(20);

    // 群聊自动剥掉 suggestPrompt，仅保留 keyboard
    sendDecorated.mockClear();
    const grpTarget: ReplyTarget = { scope: 'group', targetId: 'G_1', msgId: 'M_2' };
    await sendRichOutbound(bot, grpTarget, '群里你好', 200, undefined);
    expect(sendDecorated).toHaveBeenCalledTimes(1);
    const [, , grpDec] = sendDecorated.mock.calls[0]!;
    expect(grpDec.keyboard).toBeDefined();
    expect(grpDec.suggestPrompt).toBeUndefined();
  });

  it('旧 sender 没有 sendDecorated 时：私聊同时带 keyboard + suggestPrompt 仍保留 keyboard 走 sendMarkdownWithKeyboard，异常再回落 sendMarkdown', async () => {
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '01-kb-and-sp.mjs'),
      'export default (ctx, next) => { ctx.setKeyboard({ id: "tpl-1" }); ctx.setSuggestPrompt(["选项1"]); return next(); };',
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    const botOk = makeBot();
    registerOutboundOwner(root, botOk);
    await sendRichOutbound(botOk, { scope: 'c2c', targetId: 'U_OLD' }, '旧发送器保留键盘', 200, undefined);
    expect(botOk.sendMarkdownWithKeyboard).toHaveBeenCalledTimes(1);
    expect(botOk.sendMarkdown).not.toHaveBeenCalled();

    const botFail = makeBot({
      sendMarkdownWithKeyboard: vi.fn(async () => { throw new Error('kb rejected'); }),
    });
    registerOutboundOwner(root, botFail);
    await sendRichOutbound(botFail, { scope: 'c2c', targetId: 'U_OLD2' }, '降级测试', 200, undefined);
    expect(botFail.sendMarkdownWithKeyboard).toHaveBeenCalledTimes(1);
    expect(botFail.sendMarkdown).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'U_OLD2' }), '降级测试');
  });

  it('isUncertainNetworkError 识别仅存在于内层 cause 的网络错误码（含反向对照）与普通对象错误；sendViaOutboundChannel 遇不确定错绝不二次重发', async () => {
    // 外层消息本身不命中正则，仅内层 cause.code 命中 —— 真正验证 cause 链遍历
    const outerNoCause = new TypeError('opaque transport error');
    expect(isUncertainNetworkError(outerNoCause)).toBe(false);
    const causeOnlyErr = new TypeError('opaque transport error', {
      cause: Object.assign(new Error('inner'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
    });
    expect(isUncertainNetworkError(causeOnlyErr)).toBe(true);
    expect(isUncertainNetworkError({ code: 'ECONNRESET', message: 'reset' })).toBe(true);
    expect(isUncertainNetworkError(new Error('40034105 invalid request'))).toBe(false);

    const sendDecorated = vi.fn(async () => { throw causeOnlyErr; });
    const bot = makeBot({ sendDecorated });
    const ok = await sendViaOutboundChannel(
      { text: '别重发', decorations: { suggestPrompt: [{ text: '摸摸头' }] } },
      { sender: bot, target: { scope: 'c2c', targetId: 'U_NET', msgId: 'M_NET' }, logger },
    );
    expect(ok).toBe(false);
    expect(sendDecorated).toHaveBeenCalledTimes(1);
  });
});

describe('出站 ctx 新一等能力（signal / target.peerId / getConfig / sessionModel / silenced）', () => {
  it('硬超时触发 ctx.signal.abort()：拦 mutator 与迟到的前台 send/sendMedia/emit、不误杀超时前已脱钩的 background、不计熔断', async () => {
    process.env.QQBOT_EXT_HOOK_TIMEOUT_MS = '500';
    const events: string[] = [];
    Reflect.set(globalThis, hookKey, (ev: string) => events.push(ev));
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '01-bg-before-timeout.mjs'),
      `export default (ctx, next) => {
        ctx.background(async () => {
          await new Promise((r) => setTimeout(r, 650));
          const ok = await ctx.sendMedia({ path: '/tmp/ok-bg.png' });
          globalThis[Symbol.for("qqbot.test.outbound-v2")]("bg-media=" + ok);
        });
        return next();
      };`,
    );
    writeFileSync(
      join(dir, '02-slow.mjs'),
      `export default async (ctx, next) => {
        const push = globalThis[Symbol.for("qqbot.test.outbound-v2")];
        if (typeof ctx.deadlineMs === "number") push("has-deadline");
        ctx.signal?.addEventListener("abort", () => push("aborted"));
        await new Promise((r) => setTimeout(r, 700));
        push("late-rewrite=" + ctx.rewrite("迟到改写"));
        push("late-suggest=" + ctx.setSuggestPrompt(["迟到选项"]));
        push("late-send=" + (await ctx.send("迟到补发")));
        push("late-media=" + (await ctx.sendMedia({ path: "/tmp/late.png" })));
        push("late-emit=" + (await ctx.emit("迟到emit")));
        return next();
      };`,
    );
    writeFileSync(
      join(dir, '03-after.mjs'),
      'export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.outbound-v2")]("ran-03"); return next(); };',
    );

    await loadOutboundExtensions({ dataRoot: root, logger });
    const bot = makeBot({ sendText: vi.fn(async () => ({ id: 'txt' })) });
    registerOutboundOwner(root, bot);

    await sendRichOutbound(bot, { scope: 'c2c', targetId: 'U_T' }, '原文', 200, undefined);
    expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
    expect(bot.sendMarkdown).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'U_T' }), '原文');

    await new Promise((r) => setTimeout(r, 350));
    expect(events).toContain('has-deadline');
    expect(events).toContain('aborted');
    expect(events).toContain('late-rewrite=false');
    expect(events).toContain('late-suggest=false');
    expect(events).toContain('late-send=false');
    expect(events).toContain('late-media=false');
    expect(events).toContain('late-emit=false');
    expect(events).toContain('bg-media=true');
    expect(events).not.toContain('ran-03');
    // 只有原文 1 次 sendMarkdown + 超时前已脱钩的 1 次 background sendMedia，绝无迟到消息
    expect(bot.sendMarkdown).toHaveBeenCalledTimes(1);
    expect(bot.sendText).not.toHaveBeenCalled();
    expect(bot.sendMedia).toHaveBeenCalledTimes(1);
  });

  it('因 ctx.signal 中止而拒绝抛错的扩展连续超时 6 次（超过熔断阈值 5）后仍正常运行、不被熔断', async () => {
    let runs = 0;
    Reflect.set(globalThis, hookKey, () => { runs += 1; });
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '01-abort-reject.mjs'),
      `export default async (ctx, next) => {
        globalThis[Symbol.for("qqbot.test.outbound-v2")]();
        if (ctx.signal) {
          await new Promise((_res, rej) => {
            if (ctx.signal.aborted) return rej(new Error("aborted"));
            ctx.signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
          });
        }
        return next();
      };`,
    );

    await loadOutboundExtensions({ dataRoot: root, logger });
    const sender = {};
    registerOutboundOwner(root, sender);

    // 连续 6 次因 signal.abort 抛错（超过 BREAKER_LIMIT=5）
    for (let k = 0; k < 6; k++) {
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('timeout')), 10);
      await runOutboundChain('x', { sender, signal: ac.signal, logger });
    }
    expect(runs).toBe(6);

    // 第 7 次正常执行（无 abort）：仍应被调用，证明未被熔断
    await runOutboundChain('ok', { sender, logger });
    expect(runs).toBe(7);
  });

  it('target.peerId ↔ targetId & identity.peer 互通、sessionModel 只读快照、中文与带点文件名 getConfig 正确读配置并防御原型污染', async () => {
    expect(sanitizeExtConfigId('情绪按钮')).toBe('情绪按钮');
    expect(sanitizeExtConfigId('my.ext')).toBe('my_ext');

    const cfgDir = join(root, '.qqbot-extensions', '.state', 'ext-config');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, '情绪按钮.json'),
      '{"enabled":true,"limit":2,"__proto__":{"polluted":true}}',
    );
    writeFileSync(join(cfgDir, 'my_ext.json'), '{"tag":"dot-ok"}');

    const captured: Record<string, unknown> = {};
    Reflect.set(globalThis, hookKey, (k: string, data: unknown) => { captured[k] = data; });

    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '情绪按钮.mjs'),
      `export const name = "custom-display-name";
      export default (ctx, next) => {
        const cfg = ctx.getConfig({ enabled: false, limit: 3, extra: "keep" });
        globalThis[Symbol.for("qqbot.test.outbound-v2")]("cn", {
          peerId: ctx.target?.peerId,
          targetId: ctx.target?.targetId,
          idPeerId: ctx.identity?.peer?.peerId,
          idTargetId: ctx.identity?.peer?.targetId,
          sessionModel: ctx.sessionModel,
          cfg,
        });
        return next();
      };`,
    );
    writeFileSync(
      join(dir, 'my.ext.mjs'),
      `export default (ctx, next) => {
        globalThis[Symbol.for("qqbot.test.outbound-v2")]("dot", ctx.getConfig({ tag: "default" }));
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

    const cn = captured.cn as Record<string, unknown>;
    expect(cn.peerId).toBe('U_ALIAS');
    expect(cn.targetId).toBe('U_ALIAS');
    expect(cn.idPeerId).toBe('U_ALIAS');
    expect(cn.idTargetId).toBe('U_ALIAS');
    expect(cn.sessionModel).toEqual({ provider: 'deepseek', model: 'deepseek-chat', effort: 'low' });
    expect(cn.cfg).toEqual({ enabled: true, limit: 2, extra: 'keep' });
    expect(captured.dot).toEqual({ tag: 'dot-ok' });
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

    // rewrite 仍可用（供 turn-once 在 gateSilenced / webTurnSilent 下清理暂存或走媒体豁免）
    expect(ctx.rewrite('改写后含[MEDIA:image|/tmp/a.png]')).toBe(true);
    expect(ctx.text).toBe('改写后含[MEDIA:image|/tmp/a.png]');
  });

  it('CommonJS 裸函数导出保留文件名（不把 Function.name 当扩展名），对象导出保留显式 name', async () => {
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'alpha.cjs'),
      `module.exports = function middleware(ctx, next) { return next(); };`,
    );
    writeFileSync(
      join(dir, 'beta.cjs'),
      `module.exports = function middleware(ctx, next) { return next(); };`,
    );
    writeFileSync(
      join(dir, 'gamma.cjs'),
      `module.exports = { name: 'explicit-gamma', default(ctx, next) { return next(); } };`,
    );

    const res = await loadOutboundExtensions({ dataRoot: root, logger });
    expect(res.extensions.map((e) => e.name)).toEqual(['alpha', 'beta', 'explicit-gamma']);
  });

  it('CommonJS 格式的 .js 扩展停用重启用可清缓存并重初始化；无 dispose() 的未改文件老扩展则保留原实例状态', async () => {
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    // 明确 CommonJS 目录（type: commonjs）
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'commonjs' }));
    const cjsJsFile = join(dir, 'cjs_disposable.js');
    writeFileSync(
      cjsJsFile,
      `let status = 'OPEN';
      module.exports = {
        name: 'cjs-js-disp',
        dispose() { status = 'CLOSED'; },
        default(ctx, next) { ctx.rewrite(ctx.text + ':' + status); return next(); },
      };`,
    );
    const keepStateFile = join(dir, 'no_dispose_keep.mjs');
    writeFileSync(
      keepStateFile,
      `let count = 0;
      export default function (ctx, next) {
        count += 1;
        ctx.rewrite(ctx.text + '#' + count);
        return next();
      }`,
    );

    const sender = {};
    registerOutboundOwner(root, sender);
    await loadOutboundExtensions({ dataRoot: root, logger });
    const r1 = await runOutboundChain('A', { sender, target: { scope: 'c2c', targetId: 'U1' }, logger });
    expect(r1.text).toBe('A:OPEN#1');

    // 临时停用两个扩展（移走文件）并重载：cjs_disposable.js 触发 dispose()，no_dispose_keep.mjs 无 dispose()
    const tmp1 = join(root, 'cjs_disposable.js.bak');
    const tmp2 = join(root, 'no_dispose_keep.mjs.bak');
    renameSync(cjsJsFile, tmp1);
    renameSync(keepStateFile, tmp2);
    await loadOutboundExtensions({ dataRoot: root, logger });

    // 原样移回并重新启用（未修改 mtime）
    renameSync(tmp1, cjsJsFile);
    renameSync(tmp2, keepStateFile);
    await loadOutboundExtensions({ dataRoot: root, logger });

    const r2 = await runOutboundChain('B', { sender, target: { scope: 'c2c', targetId: 'U1' }, logger });
    // cjs_disposable.js 重新初始化恢复 OPEN；no_dispose_keep.mjs 保留模块内 count 继续递增到 2
    expect(r2.text).toBe('B:OPEN#2');
  });

  it('sendViaOutboundChannel 仅在前台把 AbortSignal 透传给 sendDecorated，后台任务传 undefined', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const sendDecorated = vi.fn(async (_t: unknown, _c: string, _d: unknown, sig?: AbortSignal) => {
      signals.push(sig);
      return { id: 'ok' };
    });
    const bot = makeBot({ sendDecorated });
    const ac = new AbortController();

    const fgOk = await sendViaOutboundChannel(
      { text: '前台带装饰', decorations: { suggestPrompt: [{ text: '继续' }] } },
      { sender: bot, target: { scope: 'c2c', targetId: 'U_SIG', msgId: 'M1' }, signal: ac.signal, logger },
    );
    expect(fgOk).toBe(true);
    expect(signals[0]).toBe(ac.signal);

    // 已经 aborted 的前台 signal 根本不会进入 sendDecorated
    ac.abort();
    const fgAborted = await sendViaOutboundChannel(
      { text: '已中止', decorations: { suggestPrompt: [{ text: '继续' }] } },
      { sender: bot, target: { scope: 'c2c', targetId: 'U_SIG', msgId: 'M1' }, signal: ac.signal, logger },
    );
    expect(fgAborted).toBe(false);
    expect(sendDecorated).toHaveBeenCalledTimes(1);
  });

  it('无 dispose() 但注册了 reasoning-bus 思考回调的扩展：停用再原样启用后思考回调仍能重新注册并触发', async () => {
    const rb = await import('./reasoning-bus.js');
    const { reloadExtOutbound } = await import('./ext-reload.js');
    const seen: string[] = [];
    const capKey = Symbol.for('qqbot.test.reasoning-reenable');
    Reflect.set(globalThis, capKey, (txt: string) => seen.push(txt));

    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 'think_no_dispose.mjs');
    writeFileSync(
      f,
      `const rb = globalThis[Symbol.for('im-qqbot.reasoning')];
      rb?.onDelta?.((_aid, text) => {
        globalThis[Symbol.for('qqbot.test.reasoning-reenable')]?.(text);
      });
      export default function (ctx, next) { return next(); }`,
    );

    try {
      await reloadExtOutbound(root);
      rb.feedReasoning('agent-1', 'first');
      expect(seen).toEqual(['first']);

      // 停用扩展并重载：思考回调应被摘除
      const bak = join(root, 'think_no_dispose.mjs.bak');
      renameSync(f, bak);
      await reloadExtOutbound(root);
      rb.feedReasoning('agent-1', 'while-disabled');
      expect(seen).toEqual(['first']);

      // 原样移回（未改 mtime）并重载：必须重新执行顶层注册回调
      renameSync(bak, f);
      await reloadExtOutbound(root);
      rb.feedReasoning('agent-1', 'after-reenable');
      expect(seen).toEqual(['first', 'after-reenable']);
    } finally {
      rb.clearReasoningHandlers(root);
      Reflect.deleteProperty(globalThis, capKey);
    }
  });
});
