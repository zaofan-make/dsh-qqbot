/**
 * `skipExtensions` —— turnEnd 提交时"按扩展名跳过"的回归测试（2026-12-01）。
 *
 * ## 为什么需要这个选项（别改回 `enabled: false`）
 *
 * `transport/outbound.ts` 在「turnEnd 提交」时要防死循环：制造这次重发的扩展（`turn-once`）
 * 不能再看见自己刚发的那条，否则它会把整段再攒一遍。
 *
 * 原来的写法是 `{ enabled: false }` —— **把整条出站链关掉**。副作用：
 * `phase === 'send'` 那批扩展（TTS 摘 `[语音合成]`、情绪按钮发卡）全部不跑，
 * 于是**开了 turn-once 之后所有正文标记都原样发到群里**（主人实测）。
 *
 * 现在只跳过**那一个**扩展，其余照跑。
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
const probeKey = Symbol.for('qqbot.test.skip-ext');

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'outbound-skip-'));
  configureOutboundExtensions({ dataRoot: root, logger });
});

afterEach(async () => {
  await loadOutboundExtensions({ dataRoot: join(root, 'empty'), logger });
  Reflect.deleteProperty(globalThis, probeKey as never);
  rmSync(root, { recursive: true, force: true });
});

/** 造两个扩展：名字分别是 turn-once / tts，各自把名字推进探针数组 */
function writeTwo(): void {
  const dir = join(root, '.qqbot-extensions/outbound');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'a-turn-once.mjs'),
    'export const name = "turn-once";\n'
    + 'export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.skip-ext")].push("turn-once"); return next(); };',
  );
  writeFileSync(
    join(dir, 'b-tts.mjs'),
    'export const name = "tts";\n'
    + 'export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.skip-ext")].push("tts"); return next(); };',
  );
}

async function run(opts: Record<string, unknown> = {}): Promise<string[]> {
  const hits: string[] = [];
  Reflect.set(globalThis, probeKey as never, (n: string) => hits.push(n));
  // 探针要能被 mjs 里的 push 调用 —— 这里换成数组本身
  Reflect.set(globalThis, probeKey as never, hits);
  const sender = {};
  registerOutboundOwner(root, sender);
  await runOutboundChain('正文', { source: 'assistant/message', sender, logger, ...opts });
  return hits;
}

describe('runOutboundChain · skipExtensions', () => {
  it('★ 默认不跳过：两个扩展都跑', async () => {
    writeTwo();
    await loadOutboundExtensions({ dataRoot: root, logger });
    expect(await run()).toEqual(['turn-once', 'tts']);
  });

  it('★★ 跳过 turn-once 时，tts 必须照跑（否则开了 turn-once 标记全失效）', async () => {
    writeTwo();
    await loadOutboundExtensions({ dataRoot: root, logger });
    const hits = await run({ skipExtensions: ['turn-once'] });
    expect(hits).toEqual(['tts']);            // ← 只跳过名单里那个
    expect(hits).not.toContain('turn-once');
  });

  it('名单可以并列多个', async () => {
    writeTwo();
    await loadOutboundExtensions({ dataRoot: root, logger });
    expect(await run({ skipExtensions: ['turn-once', 'tts'] })).toEqual([]);
  });

  it('名单里的名字不存在 ⇒ 不影响任何扩展', async () => {
    writeTwo();
    await loadOutboundExtensions({ dataRoot: root, logger });
    expect(await run({ skipExtensions: ['不存在的扩展'] })).toEqual(['turn-once', 'tts']);
  });

  it('不传 skipExtensions ⇒ 与旧行为一致（不跳过任何东西）', async () => {
    writeTwo();
    await loadOutboundExtensions({ dataRoot: root, logger });
    const hits = await run({});
    expect(hits.length).toBe(2);
  });

  it('★★ 扩展**没导出 name** 时按文件名回退，名单仍命中（真机 turn-once 就是这种）', async () => {
    // ⚠️ 这条是防回归的关键：真机 `turn-once.mjs` 并**没有** `export const name`，
    //    名字来自 `normalizeOutbound` 的 `file.replace(/\.[^.]+$/, '')`。
    //    前面几条用例都显式导出了 name，恰好绕开了这条唯一真机路径。
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'turn-once.mjs'),
      'export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.skip-ext")].push("turn-once"); return next(); };',
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    expect(await run({ skipExtensions: ['turn-once'] })).toEqual([]);   // 按文件名也能跳过
    expect(await run({})).toEqual(['turn-once']);                        // 不传就照跑
  });

  it('★★ 两个扩展先后 rewrite ⇒ rewrittenBy 必须是**含两者的数组**（子代理 A 档防回归）', async () => {
    // 反例背景：真机 report-relay.mjs 按文件名排在 turn-once.mjs 前面、且任何 phase 都会 rewrite()。
    // 如果 rewrittenBy 只记"第一个"（旧实现用 `||`），提交时就会跳 report-relay、
    // 而把**真正会二次收走正文的 turn-once** 放过去 ⇒ 整回合无输出。
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'a-first.mjs'),
      'export const name = "first";\n'
      + 'export default (ctx, next) => { ctx.rewrite("A 改的"); return next(); };',
    );
    writeFileSync(
      join(dir, 'b-second.mjs'),
      'export const name = "second";\n'
      + 'export default (ctx, next) => { ctx.rewrite("B 改的"); return next(); };',
    );
    await loadOutboundExtensions({ dataRoot: root, logger });

    const sender = {};
    registerOutboundOwner(root, sender);
    const result = await runOutboundChain('原文', { source: 'assistant/message', sender, logger });
    expect(result.rewritten).toBe(true);
    expect(result.text).toBe('B 改的');
    // ★ 两个都要在（顺序按执行顺序），这样提交时能把它们**全部跳过**
    expect(result.rewrittenBy).toEqual(['first', 'second']);
  });

  it('★ rewrittenBy 为空时不给该字段（调用方走兜底，不该拿到空数组）', async () => {
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'noop.mjs'),
      'export const name = "noop";\nexport default (ctx, next) => next();',
    );
    await loadOutboundExtensions({ dataRoot: root, logger });
    const sender = {};
    registerOutboundOwner(root, sender);
    const r = await runOutboundChain('原文', { source: 'assistant/message', sender, logger });
    expect(r.rewritten).toBeUndefined();
    expect(r.rewrittenBy).toBeUndefined();
  });
});

// ══════════════════════════════════════════════════════════════
// reattach：回合末"代发"的显式契约（CodeRabbit #118）
// ══════════════════════════════════════════════════════════════

describe('runOutboundChain · reattach（收集型扩展的退让契约）', () => {
  it('★ reattach 透传到 ctx：代发趟为 true，普通发送为 false', async () => {
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    // 探针扩展：把每次看到的 ctx.reattach 记进全局数组
    writeFileSync(
      join(dir, 'probe.mjs'),
      'export const name = "probe";\n'
      + 'export default (ctx, next) => { globalThis[Symbol.for("qqbot.test.skip-ext")].push(ctx.reattach === true); return next(); };',
    );
    await loadOutboundExtensions({ dataRoot: root, logger });
    const seen: boolean[] = [];
    Reflect.set(globalThis, probeKey as never, seen);
    const sender = {};
    registerOutboundOwner(root, sender);

    await runOutboundChain('正文', { source: 'assistant/message', sender, logger, reattach: true });
    await runOutboundChain('正文', { source: 'assistant/message', sender, logger });
    expect(seen).toEqual([true, false]);
  });

  it('★★ 双收集扩展场景：遵守契约的那个在代发趟必须放行（否则正文被二次收走）', async () => {
    // 模拟 CodeRabbit 构造的实机场景：
    //   collect-a 在 send 阶段缓存 + annihilate ⇒ 链终止，collect-b 压根没跑；
    //   turnEnd 只有 collect-a 改写 ⇒ rewrittenBy = ['collect-a']；
    //   代发趟若 collect-b 不退让，它会**第一次**见到正文并再收走 ⇒ 用户收不到本回合正文。
    // 本用例验证契约本身：遵守 `if (ctx.reattach) return next()` 的扩展在代发趟不会吞正文。
    const dir = join(root, '.qqbot-extensions/outbound');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'collect.mjs'),
      'export const name = "collect-b";\n'
      + 'export default async (ctx, next) => {\n'
      + '  if (ctx.reattach) return next();          // ★ 契约：代发趟放行\n'
      + '  ctx.annihilate("collect-b 收走了");\n'
      + '};',
    );
    writeFileSync(
      join(dir, 'tts.mjs'),
      'export const name = "tts";\n'
      + 'export default (ctx, next) => { ctx.rewrite(ctx.text + " [tts已处理]"); return next(); };',
    );
    await loadOutboundExtensions({ dataRoot: root, logger });
    const sender = {};
    registerOutboundOwner(root, sender);

    // 普通发送：collect-b 会吞掉
    const normal = await runOutboundChain('原始正文', { source: 'assistant/message', sender, logger });
    expect(normal.killed).toBe(true);

    // 代发趟：collect-b 退让 ⇒ 正文活下来，且 tts 那种"发送型"扩展照常处理
    const resent = await runOutboundChain('原始正文', {
      source: 'assistant/message', sender, logger, reattach: true,
    });
    expect(resent.killed).toBe(false);
    expect(resent.text).toBe('原始正文 [tts已处理]');
  });
});
