/**
 * `examples/ext-outbound/turn-once.mjs` 的**端到端**回归测试。
 *
 * 为什么单独一份（2026-11-29）：这个扩展是本 PR 的实际交付物，但之前**零覆盖**——
 * 子代理正是靠探针在空白处抓到两条静默丢内容的路径：
 *   · web 静默回合里带 `[MEDIA:]` 的块被收走后**图永久丢失**；
 *   · 下游扩展在 turnEnd `annihilate` 时**整回合一个字都不出**。
 * 随手一改就可能把这类路径放回来，所以这里用**真的加载扩展文件**来钉。
 *
 * 另外还有一条**判别性**用例（QQ 回合 + webTurnSilent ⇒ 改写要发）：
 * 之前那条 web 静默用例在旧实现下也能过（两种算法取值相同），等于只测了半边；
 * 这条靠 `lastInboundAt === turnStartAt` 精确区分"清理前算"和"清理后重算"。
 *
 * ## ⚠️ 测试隔离约定（别动，动之前先读这段）
 *
 * 这里的隔离靠**两条**，不是靠 `vi.resetModules()`：
 *   1. 每条用例 `beforeEach` 新建独立 `dataRoot`；
 *   2. `setup()` 里 `registerOutboundOwner(root, bot)` —— 让 `bucketOf(sender)` 靠 ownerKey 命中。
 *
 * **为什么不能加回 `vi.resetModules()`**：它会把"顶层静态 import 的实例"和"测试体里
 * 动态 import 的实例"分裂成两份，桶 / ownerKey 各看各的 ⇒ `runOutboundChain` 拿到空扩展列表
 * （`{ ran: 0 }`）**静默直通**。那时所有断言都"绿"，但扩展一次都没被调用 —— 
 * 2026-11-29 就是被这个坑骗过一轮：4 条用例里只有 1 条真在测。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOutboundHandler } from './outbound.js';
import { configureOutboundExtensions, loadOutboundExtensions, registerOutboundOwner } from '../features/ext-outbound.js';
import type { QQBotSender } from './outbound-buffer.js';
import type { ImQQBotConfig } from '../config.js';
import type { SessionManager, SessionRecord } from '../session/index.js';
import type { Logger } from '../types.js';

vi.mock('../features/four-source.js', () => ({
  noteTurnSignals: vi.fn(), applyTurnAttitude: vi.fn(), extractInnerText: () => '',
}));
vi.mock('../features/thinking-log.js', () => ({ noteThinking: vi.fn() }));
vi.mock('./tool-presenter.js', () => ({ formatToolResult: () => '工具结果' }));

const EXT_SRC = join(process.cwd(), 'examples/ext-outbound/turn-once.mjs');
const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

let root = '';

/** 把扩展文件铺到临时 dataRoot，并写配置把它打开（默认是关的）。 */
function installTurnOnce(enabled = true) {
  const extDir = join(root, '.qqbot-extensions/outbound');
  mkdirSync(extDir, { recursive: true });
  copyFileSync(EXT_SRC, join(extDir, 'turn-once.mjs'));

  const cfgDir = join(root, '.qqbot-extensions/.state/ext-config');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    join(cfgDir, 'turn-once.json'),
    JSON.stringify({ enabled, separator: '空一行', keepAliveMs: 180000, debug: false }),
  );
}

/** 额外铺一个"在 turnEnd 杀掉正文"的下游扩展（模拟查重类扩展）。 */
function installKiller() {
  const extDir = join(root, '.qqbot-extensions/outbound');
  mkdirSync(extDir, { recursive: true });
  writeFileSync(
    join(extDir, 'zz-killer.mjs'),
    [
      'export default (ctx, next) => {',
      "  if (ctx.phase === 'turnEnd') ctx.annihilate('anti-dup: 太像上一条');",
      '  return next();',
      '};',
    ].join('\n'),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'turn-once-'));
  configureOutboundExtensions({ dataRoot: root, logger });
});

afterEach(async () => {
  await loadOutboundExtensions({ dataRoot: join(root, 'empty'), logger });
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

async function settle() {
  await vi.dynamicImportSettled();
  await vi.runAllTimersAsync();
  await vi.dynamicImportSettled();
}

function setup(opts: { webTurnSilent?: boolean; scope?: 'group' | 'c2c'; outboundMode?: string } = {}) {
  const bot = {
    sendMarkdown: vi.fn(async () => undefined),
    sendMedia: vi.fn(async () => undefined),
    openStream: vi.fn(() => ({ update: vi.fn(async () => undefined), complete: vi.fn(async () => undefined) })),
  } as unknown as QQBotSender;

  // ★★ 2026-11-29（子代理复审 🔴）：**必须注册 owner**。
  //   `ensureBucket()` 只加不删，而每条用例都 `configureOutboundExtensions` 一个新 dataRoot
  //   ⇒ 从第 2 条起 `buckets.size > 1`；这时 `bucketOf(sender)` 只能靠 `ownerKey` 命中，
  //   没注册就返回 undefined ⇒ `runOutboundChain` 拿到 `exts = []` ⇒ **链一次都不跑**（ran: 0），
  //   测试看起来是绿的，其实扩展根本没被调用。
  registerOutboundOwner(root, bot);

  const record = {
    sessionKey: `qqbot:1:${opts.scope ?? 'group'}:peer`,
    replyTarget: { scope: opts.scope ?? 'group', targetId: 'peer', msgId: 'inbound' },
    lastInboundAt: Date.now(),
    agent: {},
  } as unknown as SessionRecord;

  const config = {
    dataRoot: root,
    streaming: false,
    textChunkLimit: 4500,
    outboundMode: opts.outboundMode ?? 'detail',
    showToolResults: true,
    webTurnSilent: opts.webTurnSilent === true,
  } as ImQQBotConfig;

  const handler = createOutboundHandler({ findBySessionId: () => record } as unknown as SessionManager, bot, config, logger);
  const emit = (type: string, data: Record<string, unknown>) => handler({ header: { id: 'session' } }, { type, data });
  const reply = (text: string) => emit('assistant/message', { message: { content: [{ type: 'text', text }] } });
  return { bot, record, emit, reply };
}

describe('turn-once 端到端', () => {
  it('★ 中间块一条都不发，回合结束合并成一条', async () => {
    installTurnOnce();
    expect((await loadOutboundExtensions({ dataRoot: root, logger })).total).toBe(1);

    const h = setup();
    h.reply('第一块');
    await settle();
    h.reply('第二块');
    await settle();

    // 两个中间块都被 annihilate ⇒ 一个字都没出去
    expect(h.bot.sendMarkdown).not.toHaveBeenCalled();

    h.emit('turn/end', {});
    await settle();

    // turnEnd 时合并成一条发出
    expect(h.bot.sendMarkdown).toHaveBeenCalledTimes(1);
    const sent = (h.bot.sendMarkdown as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[1];
    expect(String(sent)).toContain('第一块');
    expect(String(sent)).toContain('第二块');
  });

  it('★ web 静默回合 + 带 [MEDIA:] ⇒ 图不丢：合并后由媒体豁免发出去', async () => {
    // 2026-11-29（主人实测指出）：**含媒体标记的块也要拦**，否则含图那块会独立发出、把合并打断。
    // 之所以现在敢拦：`sendRichOutbound` 本来就认 `[MEDIA:]`，合并后照样解析；
    // 而"web 静默时别吞图"由内核的媒体豁免 `(!webSilent || _commitHasMedia)` 兜住。
    //
    // 这条同时守住两件事：① 合并不断（媒体块也进 parts）② 图真的发出去（没被静默吞掉）。
    installTurnOnce();
    await loadOutboundExtensions({ dataRoot: root, logger });

    const h = setup({ webTurnSilent: true, scope: 'c2c' });
    const rec = h.record as unknown as { turnOrigin?: string; turnStartAt?: number; lastInboundAt?: number };
    rec.turnOrigin = undefined;              // web 回合
    rec.turnStartAt = 1_000_000;
    rec.lastInboundAt = 0;                   // 期间 QQ 无动静 ⇒ 纯文本会被静默

    h.reply('[MEDIA:image|https://example.com/a.png]');
    await settle();
    // 被拦下来了（不再即时发，否则合并断掉）
    expect(h.bot.sendMedia).not.toHaveBeenCalled();

    h.emit('turn/end', {});
    await settle();
    // 回合末合并 ⇒ 内含媒体标记 ⇒ 媒体豁免生效 ⇒ 图照发
    expect(h.bot.sendMedia).toHaveBeenCalledTimes(1);
  });

  it('★ 下游在 turnEnd kill ⇒ 丢弃暂存，**不串到下一回合**也不累积', async () => {
    // 子代理审查 🔴-A：上一版 kill 后把暂存"放回去"，而 parts 只增不减、at 每回合刷新
    // ⇒ TTL 永不到期；下游连续 kill 3 回合后，第 4 回合会把 4 个回合的内容拼成一条发出去。
    installTurnOnce();
    installKiller();
    const loaded = await loadOutboundExtensions({ dataRoot: root, logger });
    expect(loaded.total).toBe(2);

    const h = setup();
    for (const t of ['第一回合', '第二回合', '第三回合']) {
      h.reply(t);
      await settle();
      h.emit('turn/end', {});
      await settle();
    }
    // 三回合全被下游杀掉 ⇒ 一条都没发
    expect(h.bot.sendMarkdown).not.toHaveBeenCalled();

    // 第四回合下游不再杀（换掉扩展目录里的 killer）
    rmSync(join(root, '.qqbot-extensions/outbound/zz-killer.mjs'), { force: true });
    await loadOutboundExtensions({ dataRoot: root, logger });

    h.reply('第四回合');
    await settle();
    h.emit('turn/end', {});
    await settle();

    expect(h.bot.sendMarkdown).toHaveBeenCalledTimes(1);
    const sent = String((h.bot.sendMarkdown as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[1]);
    expect(sent).toContain('第四回合');
    // ★ 关键：前三回合被**明确否决**的内容不许偷偷补发
    expect(sent).not.toContain('第一回合');
    expect(sent).not.toContain('第二回合');
    expect(sent).not.toContain('第三回合');
  });

  it('★ passive 模式下主动退让：中间块照发，不拦（否则会与 passive 收尾重复发）', async () => {
    // passive 收尾是 sendMarkdown 直发、绕过扩展链 ⇒ 本扩展拦不住它，硬拦会让用户看到重复。
    installTurnOnce();
    await loadOutboundExtensions({ dataRoot: root, logger });

    const h = setup({ outboundMode: 'passive' });
    h.reply('第一块');
    await settle();

    // 退让 ⇒ 中间块走正常路径发出（没有被 annihilate）
    expect(h.bot.sendMarkdown).toHaveBeenCalled();

    // ★ 2026-11-29（子代理复审 🔴）：`ctx.logger` 曾经在 send 阶段是 **noop** ——
    //   `outbound-buffer.ts` 传了个"值为 undefined 的 logger 键"，把桶里的 logger 覆盖掉了。
    //   那条 fix 之后这个断言才有意义：它同时是"logger 透传没坏"的回归防线。
    expect((logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(" ")).toContain('passive')
  });

  it('★ 未启用 + passive ⇒ 不 warn（别让没开功能的人收到噪音）', async () => {
    // passive 判定必须放在 cfg.enabled 之后：默认 enabled=false，
    // 放前面会让**所有 passive 用户**收到"你开的那个功能不支持"——而他根本没开。
    installTurnOnce(false);   // ← 显式关闭
    await loadOutboundExtensions({ dataRoot: root, logger });
    vi.clearAllMocks();

    const h = setup({ outboundMode: 'passive' });
    h.reply('第一块');
    await settle();

    expect((logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(" ")).not.toContain('passive')
  });

  it('★★ 判别性：QQ 回合 + webTurnSilent ⇒ turnEnd 改写**必须发出去**', async () => {
    // 这条专门区分"清理前算 webSilent" vs "清理后现场重算"：
    //   生产里 QQ 回合同一毫秒写 lastInboundAt 和 turnStartAt（inbound.ts 先 :1110 后 :1121，中间无 await）
    //   ⇒ `lastInboundAt > turnStartAt` 不成立，能放行全靠 turnOrigin === 'qq'。
    //   若有人把计算挪到 turnOrigin 被清之后，这里会判成静默 ⇒ 本用例红。
    installTurnOnce();
    await loadOutboundExtensions({ dataRoot: root, logger });

    const h = setup({ webTurnSilent: true });
    const rec = h.record as unknown as { turnOrigin?: string; turnStartAt?: number; lastInboundAt?: number };
    const t = 2_000_000;
    rec.turnOrigin = 'qq';       // ← QQ 入站触发
    rec.turnStartAt = t;
    rec.lastInboundAt = t;       // ← 同一毫秒（关键）

    h.reply('正文');
    await settle();
    h.emit('turn/end', {});
    await settle();

    // 中间块被收走 + turnEnd 合并发出 ⇒ 至少发生一次发送，且内容含正文
    expect(h.bot.sendMarkdown).toHaveBeenCalled();
    const all = (h.bot.sendMarkdown as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => String(c[1]))
      .join('\n');
    expect(all).toContain('正文');
  });
});
