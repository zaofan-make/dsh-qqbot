/**
 * issue #135 回归测试
 *
 * 两个修复点：
 *   ① 出站 ctx.kernel 一直是 undefined（configureOutboundExtensions 漏接线）
 *   ② 拆条补发 ctx.send 绕过出站链（[表情:]/[MEDIA:] 到不了下游扩展）
 *
 * ⚠️ 扩展是独立 .mjs 模块，**访问不到测试里的局部变量** —— 跨模块数据一律经
 *    globalThis 上的 Symbol 中转。
 * ⚠️ 顺序：01 里 `await ctx.send({ runChain: true })` 是同步等待的，
 *    所以下游扩展先看到补发内容、再看到主流程正文。
 * ⚠️ 用例尽量合并（每个用例都要 loadOutboundExtensions → 动态 import，
 *    全量并发时开销很重，会拖慢同批跑的 four-source 那类 CPU 密集型测试）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureOutboundExtensions,
  loadOutboundExtensions,
  registerOutboundOwner,
  runOutboundChain,
} from './ext-outbound.js';
import type { Logger } from '../types.js';

const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const KEY = 'qqbot.test.outbound-runchain';
const slot = (): string => `globalThis[Symbol.for(${JSON.stringify(KEY)})]`;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'outbound-runchain-'));
  Reflect.set(globalThis, Symbol.for(KEY), {});
  // ⚠️ 必须先建桶：runOutboundChain 靠 opts.sender 反查 bucket，
  //    查不到就 fail-closed 直通（扩展根本不会跑）。
  configureOutboundExtensions({ dataRoot: root, logger });
  vi.clearAllMocks();
});

afterEach(async () => {
  // ⚠️ 必须用**同一个 root** 调 loadOutboundExtensions 清空该桶的 loaded。
  //   原来写的是 join(root, 'empty') —— 那是个在 buckets 里根本不存在的 key，
  //   于是 root 的桶和 loaded 永远留在模块级 Map 里：① buckets.size 持续膨胀，
  //   破坏其他测试依赖的「单桶兜底」；② 残留的非空 loaded 让无参
  //   hasActiveOutboundExtensions() 恒为 true，同 worker 的流式测试会被直接挡死。
  rmSync(root, { recursive: true, force: true });
  await loadOutboundExtensions({ dataRoot: root, logger });
  Reflect.deleteProperty(globalThis, Symbol.for(KEY));
});

const getBus = (): Record<string, any> => (Reflect.get(globalThis, Symbol.for(KEY)) ?? {}) as Record<string, any>;

const writeExt = (name: string, body: string): void => {
  const dir = join(root, '.qqbot-extensions/outbound');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), body);
};

const makeSender = () => ({
  sendText: vi.fn().mockResolvedValue(undefined),
  sendMarkdown: vi.fn().mockResolvedValue(undefined),
  sendMedia: vi.fn().mockResolvedValue(undefined),
});

const run = async (sender: ReturnType<typeof makeSender>, extra: Record<string, unknown> = {}) => {
  registerOutboundOwner(root, sender);
  return runOutboundChain('正文', {
    source: 'assistant/message',
    sender,
    logger,
    target: { scope: 'c2c', peerId: 'U1' },
    ...extra,
  });
};

/** 文本到底走了哪条通道（sendText 还是 sendMarkdown 取决于 preferText） */
const sentTexts = (s: ReturnType<typeof makeSender>): unknown[] =>
  [...s.sendText.mock.calls, ...s.sendMarkdown.mock.calls].map((c) => c[1]);

describe('issue #135 · ctx.kernel 接线', () => {
  it('桶里接好的 kernel 能到扩展；调用方显式传的优先', async () => {
    const bucketKernel = { from: 'bucket' };
    const callKernel = { from: 'call' };
    configureOutboundExtensions({ dataRoot: root, logger, kernel: bucketKernel });

    writeExt('01-kernel.mjs', `export default (ctx, next) => { (${slot()}.seen ||= []).push(ctx.kernel); return next(); };`);
    const loaded = await loadOutboundExtensions({ dataRoot: root, logger });
    expect(loaded.total).toBe(1);

    await run(makeSender());
    expect(getBus().seen[0]).toBe(bucketKernel);

    // 同一个桶，调用方显式指定 → 以调用方为准
    await run(makeSender(), { kernel: callKernel });
    expect(getBus().seen[1]).toBe(callKernel);

    // 显式传 { kernel: undefined } 不能把桶里的抹掉
    await run(makeSender(), { kernel: undefined });
    expect(getBus().seen[2]).toBe(bucketKernel);
  });
});

describe('issue #135 · ctx.send({ runChain })', () => {
  it('默认 false：补发不过链，[MEDIA:] 当纯文本直发', async () => {
    writeExt(
      '01-split.mjs',
      `export default async (ctx, next) => {
         if (ctx.text === '正文') await ctx.send('[MEDIA:image|https://example.com/a.png]');
         return next();
       };`,
    );
    writeExt('02-observe.mjs', `export default (ctx, next) => { (${slot()}.second ||= []).push(ctx.text); return next(); };`);
    await loadOutboundExtensions({ dataRoot: root, logger });

    const sender = makeSender();
    await run(sender);

    expect(getBus().second).toEqual(['正文']);
    expect(sender.sendMedia).not.toHaveBeenCalled();
    expect(sentTexts(sender)).toContain('[MEDIA:image|https://example.com/a.png]');
  });

  it('true：补发重投链（下游可见），媒体段拆出来走 sendMedia，文本段去指令去空白', async () => {
    writeExt(
      '01-split.mjs',
      `export default async (ctx, next) => {
         if (ctx.text === '正文') {
           await ctx.send('前缀 [MEDIA:image|https://example.com/x.png] 后缀', { runChain: true });
         }
         return next();
       };`,
    );
    writeExt('02-observe.mjs', `export default (ctx, next) => { (${slot()}.second ||= []).push(ctx.text); return next(); };`);
    await loadOutboundExtensions({ dataRoot: root, logger });

    const sender = makeSender();
    await run(sender);

    // 补发先跑（01 里 await），然后才是主流程
    expect(getBus().second).toEqual(['前缀 [MEDIA:image|https://example.com/x.png] 后缀', '正文']);
    expect(sender.sendMedia).toHaveBeenCalledWith(
      expect.anything(),
      'image',
      expect.objectContaining({ url: 'https://example.com/x.png' }),
    );
    // 文本段过 stripDirectives ⇒ 不带首尾空格
    expect(sentTexts(sender)).toContain('前缀');
    expect(sentTexts(sender)).toContain('后缀');
  });

  it('true：下游把标记改写成媒体 ⇒ 真的走 sendMedia', async () => {
    writeExt(
      '01-split.mjs',
      `export default async (ctx, next) => {
         if (ctx.text === '正文') await ctx.send('[表情: 开心]', { runChain: true });
         return next();
       };`,
    );
    writeExt(
      '02-meme.mjs',
      `export default (ctx, next) => {
         if (ctx.text.includes('[表情:')) ctx.rewrite('[MEDIA:image|https://example.com/meme.png]');
         return next();
       };`,
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    const sender = makeSender();
    await run(sender);

    expect(sender.sendMedia).toHaveBeenCalledWith(
      expect.anything(),
      'image',
      expect.objectContaining({ url: 'https://example.com/meme.png' }),
    );
  });

  it('true：跳过调用方自己（无条件补发也不会递归）', async () => {
    // ⚠️ 故意不加「打过补丁就不再补发」的守卫 —— 加了它，跳过机制真坏了
    //    也会因为内容不变而停下，calls 凑巧落在某个数上骗过断言。
    //    这里每次都无条件补发：跳过机制失效就是真无限递归。
    writeExt(
      '01-self.mjs',
      `export default async (ctx, next) => {
         ${slot()}.calls = (${slot()}.calls || 0) + 1;
         await ctx.send(ctx.text + ' PATCHED', { runChain: true });
         return next();
       };`,
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    await run(makeSender());
    // 只有主流程那次能进 01；补发因「跳过自己」不再进 ⇒ 恰好 1 次
    expect(getBus().calls).toBe(1);
  });

  it('true：链把补发 annihilate 掉 ⇒ 不发且返回 false', async () => {
    writeExt(
      '01-split.mjs',
      `export default async (ctx, next) => {
         if (ctx.text === '正文') ${slot()}.sendResult = await ctx.send('要被杀掉的', { runChain: true });
         return next();
       };`,
    );
    writeExt(
      '02-kill.mjs',
      `export default (ctx, next) => {
         if (ctx.text === '要被杀掉的') { ctx.annihilate('test'); return; }
         return next();
       };`,
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    const sender = makeSender();
    await run(sender);

    expect(getBus().sendResult).toBe(false);
    expect(sentTexts(sender)).not.toContain('要被杀掉的');
  });

  it('true：子链要继承外层 opts.skipExtensions（否则被屏蔽的扩展会复活）', async () => {
    writeExt(
      '01-split.mjs',
      `export default async (ctx, next) => {
         if (ctx.text === '正文') await ctx.send('补发内容', { runChain: true });
         return next();
       };`,
    );
    writeExt('02-should-skip.mjs', `export default (ctx, next) => { (${slot()}.skippedSaw ||= []).push(ctx.text); return next(); };`);
    await loadOutboundExtensions({ dataRoot: root, logger });

    const sender = makeSender();
    // 外层显式屏蔽 02-should-skip（模拟 turnEnd 重发趟按扩展名跳过）
    await run(sender, { skipExtensions: ['02-should-skip'] });

    // 02 应该一次都没看到（主流程 + 子链都不该跑它）
    expect(getBus().skippedSaw).toBeUndefined();
  });

  it('true：下游用 transform 丢弃这条 ⇒ 返回 false 且**不发原文**', async () => {
    // ⚠️ 钉死 Major：`ctx.transform(() => [])` 让链返回 `messages: []`，
    //    若按 `.length` 判真就会回退到 result.text，把被丢弃的原文发出去。
    writeExt(
      '01-split.mjs',
      `export default async (ctx, next) => {
         if (ctx.text === '正文') ${slot()}.sendResult = await ctx.send('要被丢掉的', { runChain: true });
         return next();
       };`,
    );
    writeExt(
      '02-drop.mjs',
      `export default (ctx, next) => {
         if (ctx.text === '要被丢掉的') ctx.transform(() => []);
         return next();
       };`,
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    const sender = makeSender();
    await run(sender);

    expect(getBus().sendResult).toBe(false);
    expect(sentTexts(sender)).not.toContain('要被丢掉的');
  });

  it('true：多扩展链式补发能收敛（skip 累积 + 深度上限兜底）', async () => {
    // ⚠️ 注：「跳过调用方自己」使得**单扩展**的递归不可能发生（每次都会把自己加进 skip），
    //    所以 RUN_CHAIN_DEPTH_LIMIT 是防御性兜底，正常路径摸不到。
    //    这里用 3 个扩展互相补发，验证 skip 累积能让链条收敛、不会无限扩散。
    for (let i = 1; i <= 3; i += 1) {
      const n = String(i).padStart(2, '0');
      writeExt(
        `${n}-chain.mjs`,
        `export default async (ctx, next) => {
           ${slot()}.calls = (${slot()}.calls || 0) + 1;
           await ctx.send(ctx.text + '.', { runChain: true });
           return next();
         };`,
      );
    }
    await loadOutboundExtensions({ dataRoot: root, logger });

    await run(makeSender());

    // 每层都会跳过自己 + 上游 ⇒ 层数被扩展数量卡住，不会指数爆炸
    expect(getBus().calls).toBeLessThan(20);
    expect(getBus().calls).toBeGreaterThan(1);
  });

  // ── ★ CodeRabbit #136 第 4 条复审：光有深度上限挡不住「兄弟分支相乘」 ──────────
  //   实测（2026-12-13 本仓）：3 个扩展各拆 2 段 ⇒ 一条回复变 78 条；5 个 ⇒ 6330 条。
  //   深度上限只管层数（= 沿途扩展数），条数是乘积 ⇒ 加了「每个根调用共享的补发总量预算」。
  it('预算：单扩展正常拆 5 段，必须全部发出（不能把正常拆条也拦掉）', async () => {
    writeExt(
      '01-split5.mjs',
      `export default async (ctx, next) => {
         for (const p of ['a', 'b', 'c', 'd', 'e']) await ctx.send(p, { runChain: true });
         ctx.rewrite('');
         return next();
       };`,
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    const sender = makeSender();
    await run(sender);
    expect(sentTexts(sender)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('预算：3 个扩展各拆 2 段的乘积爆炸被截住（修复前 = 78 条）', async () => {
    for (let i = 1; i <= 3; i += 1) {
      const n = String(i).padStart(2, '0');
      writeExt(
        `${n}-branch.mjs`,
        `export default async (ctx, next) => {
           ${slot()}.calls = (${slot()}.calls || 0) + 1;
           await ctx.send(ctx.text + 'x', { runChain: true });
           await ctx.send(ctx.text + 'y', { runChain: true });
           return next();
         };`,
      );
    }
    await loadOutboundExtensions({ dataRoot: root, logger });

    const sender = makeSender();
    await run(sender);
    const got = sentTexts(sender).length;
    // ⚠️ 口径：`run()` 只调 runOutboundChain，根正文**不经过** sendText/sendMarkdown
    //   ⇒ sentTexts 里只有补发内容，上限就是预算 20 本身（不是 20 + 1 条根正文）。
    expect(got).toBeGreaterThan(3);
    expect(got).toBeLessThanOrEqual(20);
    // 配额打满后，已进栈的兄弟分支还会各自再走一遍检查 ⇒ 必须只告警一次（不能刷几十行）
    const warns = (logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(warns.filter((c) => String(c[0]).includes('补发次数已达上限'))).toHaveLength(1);
  });

  it('预算按根调用隔离：第二次发送不会被上一次耗尽（不是进程级全局开关）', async () => {
    for (let i = 1; i <= 3; i += 1) {
      const n = String(i).padStart(2, '0');
      writeExt(
        `${n}-branch.mjs`,
        `export default async (ctx, next) => {
           await ctx.send(ctx.text + 'x', { runChain: true });
           await ctx.send(ctx.text + 'y', { runChain: true });
           return next();
         };`,
      );
    }
    await loadOutboundExtensions({ dataRoot: root, logger });

    const first = makeSender();
    const second = makeSender();
    // ★ 并发跑（不是串行）：串行只能证明"不是持久全局计数器"，
    //   并发才能真正验掉 AsyncLocalStorage 的隔离 —— 两条链的 budget 不能串台。
    await Promise.all([run(first), run(second)]);
    // ★ 断言必须钉死「两条链**各自**都吃到完整上限」（Gemini 复审发现的假绿洞）：
    //   写成 expect(second).toBe(first) 只在"同一个计数器"下才有效；
    //   万一有人误改回进程级共享计数器（上限 20），两条链会一人抢一半、各发 10 条，
    //   此时 10 === 10、10 > 3 全都会**假绿**通过 —— 恰恰把要防的 bug 放过去了。
    expect(sentTexts(first).length).toBe(20);
    expect(sentTexts(second).length).toBe(20);
  });

  it('ensureBucket 二次调用不传 kernel/cwd ⇒ 不抹掉已接好的配置', async () => {
    const kernel = { marker: 'keep-me' };
    configureOutboundExtensions({ dataRoot: root, logger, kernel, cwd: '/tmp/x' });
    // 第二次只传 dataRoot + logger（真实场景：热刷/重连时不会带 kernel）
    configureOutboundExtensions({ dataRoot: root, logger });

    writeExt('01-kernel.mjs', `export default (ctx, next) => { ${slot()}.seen = ctx.kernel; return next(); };`);
    await loadOutboundExtensions({ dataRoot: root, logger });

    await run(makeSender());
    expect(getBus().seen).toBe(kernel);
  });
});
