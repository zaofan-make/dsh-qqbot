/**
 * 4.1 验收：**媒体指令绝不能进纯文本流**。
 *
 * 回归背景（PR #134 第三轮审查抓到的 Major）：
 *   私聊开流式且没有出站扩展时，`[MEDIA:image|https://x/a.png]` 会通过守卫进 `StreamingWriter`，
 *   而 `update()` 是把增量**原样**发到平台的 —— 于是插件不会调 `sendMedia()`，
 *   **图片交付变成了指令文本交付**（用户看到一串 `[MEDIA:...]`）。
 *   旧 v2 路径会在完整消息到达后解析并发送图片。
 *
 * 本测试盯三件事：
 *   ① 媒体段**不喂** StreamingWriter；
 *   ② 标记**跨多个 delta 拆分**到达时也能识别（只查单个 delta 不够）；
 *   ③ 普通方括号文本（`[1]`）不受影响。
 */
import { describe, expect, it, vi } from 'vitest';
import type { ReplyTarget } from '../types.js';
import type { SessionRecord } from '../session/types.js';
import { OutboundBuffer, type QQBotSender, type StreamSessionLike } from './outbound-buffer.js';

const c2cTarget: ReplyTarget = { scope: 'c2c', targetId: 'user1', msgId: 'msg1' };

/** 轮询等待（全量跑时机器负载高，固定延时不稳） */
async function waitFor(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** 记录流式 update 收到的每一段文本 */
function createSession(sink: string[]): StreamSessionLike {
  return {
    update: vi.fn(async (text: string) => { sink.push(text); }),
    complete: vi.fn().mockResolvedValue(undefined),
  };
}

function createBot(sink: string[]): QQBotSender {
  return {
    sendMarkdown: vi.fn().mockResolvedValue(undefined),
    sendMedia: vi.fn().mockResolvedValue(undefined),
    // ⚠️ 必须**同步**返回：StreamingWriter 里是 `this.session = bot.openStream(tgt)`（不 await）
    openStream: vi.fn(() => createSession(sink)),
  } as unknown as QQBotSender;
}

function createRecord(): SessionRecord {
  return {
    sessionId: 'agent1',
    key: 'k',
    sessionKey: 'qq:c2c:user1',
    replyTarget: c2cTarget,
    agent: {},
    createdAt: 0,
    lastActiveAt: 0,
    lastActivity: Date.now(),
    lastInboundAt: Date.now(),
    scope: 'c2c',
    peerId: 'user1',
    senderId: 'user1',
  } as unknown as SessionRecord;
}

function makeBuffer(bot: QQBotSender) {
  return new OutboundBuffer(
    createRecord(),
    bot,
    2000,
    createLogger() as never,
    true,          // streamingEnabled
    process.cwd(),
  );
}

describe('4.1 媒体指令不进纯文本流', () => {
  it('① 完整媒体标记：不喂 StreamingWriter', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    buf.append('看图 [MEDIA:image|https://example.com/a.png] 好看吗');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const streamed = fed.join('');
    // ★ Nitpick（第七版修正）：必须断言图片真的交付了 ——
    //   只断言"标记没进正文"不够：若删掉 mediaSegments.push()，图片会被静默丢弃而本测试仍通过。
    const mediaMock = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mediaMock.mock.calls.length).toBe(1);
    expect(JSON.stringify(mediaMock.mock.calls[0])).toContain('a.png');
    // ★ 核心断言：媒体标记绝不能出现在流式正文里
    expect(streamed).not.toContain('[MEDIA:');
    expect(streamed).toContain('看图');
    expect(streamed).toContain('好看吗');
  });

  it('② 标记跨 delta 拆分：仍然识别，不进流', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 故意把 [MEDIA: 切成多段
    buf.append('图：[');
    buf.append('MEDIA');
    buf.append(':image|https://example.com/b.png]');
    buf.append(' 完事');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const streamed = fed.join('');
    // ★ Nitpick：跨 delta 拼出来的标记也必须真的发出图片
    const mediaMock2 = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mediaMock2.mock.calls.length).toBe(1);
    expect(JSON.stringify(mediaMock2.mock.calls[0])).toContain('b.png');
    expect(streamed).not.toContain('[MEDIA:');
    expect(streamed).toContain('图：');
    expect(streamed).toContain('完事');
  });

  it('③ 普通方括号文本不受影响（`[1]` 不该被吞）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    buf.append('引用 [1] 和 [2] 都在');
    await buf.flush();
    await waitFor(() => fed.join('').includes('都在'));

    const streamed = fed.join('');
    expect(streamed).toContain('[1]');
    expect(streamed).toContain('[2]');
  });

  it('④ 路径里的方括号不提前截断（C:\\pics\\[旅行]\\a.png）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    buf.append('看图 [MEDIA:image|C:\\pics\\[旅行]\\a.png] 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0);

    const streamed = fed.join('');
    // ★ 核心断言：路径里的 [旅行] 不能被当成媒体结束符
    expect(streamed).not.toContain('[MEDIA:');
    expect(streamed).not.toContain('旅行');
    expect(streamed).toContain('看图');
    expect(streamed).toContain('完成');
  });

  it('⑤ 尖括号写法 <MEDIA:...> 也不进流', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    buf.append('图 <MEDIA:image|https://example.com/a.png> 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0);

    const streamed = fed.join('');
    // ★ Nitpick：尖括号写法也必须真的发出图片
    const mm5 = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mm5.mock.calls.length).toBe(1);
    expect(JSON.stringify(mm5.mock.calls[0])).toContain('a.png');
    expect(streamed.toLowerCase()).not.toContain('<media:');
    expect(streamed).toContain('图');
    expect(streamed).toContain('完成');
  });

  it('⑥ 未闭合的媒体说明文字要当普通文本发出去（不能丢）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 没有闭合 `]` —— 这是"格式说明"文字，必须原样发出去
    buf.append('说明：[MEDIA: 后面填写类型和路径');
    await buf.flush();
    await waitFor(() => fed.join('').includes('填写类型和路径'));

    const streamed = fed.join('');
    expect(streamed).toContain('说明：');
    expect(streamed).toContain('[MEDIA:');
    expect(streamed).toContain('填写类型和路径');
  });

  it('⑦ 无真实路径的尖括号说明保持为文本（与静态路径同口径）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 没有路径分隔符 ⇒ normalizeMediaMarkers 不会转成媒体标记 ⇒ 当普通文本
    buf.append('格式是 <MEDIA:image|路径> 这样');
    await buf.flush();
    await waitFor(() => fed.join('').includes('这样'));

    const streamed = fed.join('');
    expect(streamed).toContain('格式是');
    expect(streamed).toContain('这样');
  });

  it('⑧ 合法标记内的换行不能判无效（[MEDIA:image|\\nurl]）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // rich-media 的 MEDIA_RE 允许来源带换行（解析时 trim 两端空白）
    buf.append('图 [MEDIA:image|\nhttps://example.com/a.png] 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0);

    const streamed = fed.join('');
    // ★ Nitpick：带换行的合法标记也必须真的发出图片
    const mm8 = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mm8.mock.calls.length).toBe(1);
    // ★ 核心断言：标记整体不进流（换行不该让它退化成文本）
    expect(streamed).not.toContain('[MEDIA:');
    expect(streamed).toContain('图');
    expect(streamed).toContain('完成');
  });

  it('⑨ 小写会变长的字符（İ）不能导致下标错位', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // İ.toLowerCase() 是 2 个码元 —— 用小写副本下标切原串会切错位
    buf.append('İ [MEDIA:image|https://example.com/a.png] 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0);

    const streamed = fed.join('');
    // ★ Nitpick：下标不错位的直接证据 —— 图片真的发出了
    const mm9 = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mm9.mock.calls.length).toBe(1);
    expect(JSON.stringify(mm9.mock.calls[0])).toContain('a.png');
    expect(streamed).not.toContain('[MEDIA:');
    expect(streamed).toContain('İ');
    expect(streamed).toContain('完成');
  });

  it('⑩ 外层假候选不能吞掉后面的真标记', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 外层 `[MEDIA:示例` 未闭合，它的 `[` 会让深度变 2，把后面真正的标记整个吞进来。
    // 修复后：只吐掉开头的 `[MEDIA:`，剩余重新扫描 ⇒ 真标记仍能识别。
    buf.append('说明：[MEDIA:示例\n图 [MEDIA:image|https://example.com/a.png] 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0);

    const streamed = fed.join('');
    // 假候选的前缀与说明文字照常流出
    expect(streamed).toContain('说明：');
    expect(streamed).toContain('示例');
    expect(streamed).toContain('完成');
    // ★ Nitpick：假候选里藏着的真标记也必须真的发出图片
    const mm10 = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mm10.mock.calls.length).toBe(1);
    expect(JSON.stringify(mm10.mock.calls[0])).toContain('a.png');
    // ★ 核心断言：真正的标记不能被吞进正文
    expect(streamed).not.toContain('[MEDIA:image|');
  });

  it('⑪ 超长合法标记不能被扫描上限截断（URL 带 2050 字符查询串）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // rich-media 的 MEDIA_RE 没有长度限制；扫描上限只该作用于"嵌套假候选"
    const longUrl = 'https://example.com/a.png?' + 'q'.repeat(2050);
    buf.append('图 [MEDIA:image|' + longUrl + '] 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const streamed = fed.join('');
    // ★ 核心断言：长标记整体不进流，且真的发出了图片
    expect(streamed).not.toContain('[MEDIA:');
    const mm = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mm.mock.calls.length).toBe(1);
    expect(JSON.stringify(mm.mock.calls[0])).toContain('a.png');
  });

  it('⑫ 尖括号假候选不能触发二次增长的扫描（性能回归）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // '<MEDIA:'.repeat(n) + 'x>' —— 尖括号的 mediaDepth 恒为 0，
    // 旧实现在校验失败后只吐 7 字符重扫 ⇒ O(n²)（兔子实测 28KB 要 5600 万次字符扫描）。
    // 第九版改成"整段用同一个 MEDIA_RE 扫一遍"，严格 O(N)。
    const payload = '<MEDIA:'.repeat(2000) + 'x>';
    const t0 = Date.now();
    buf.append(payload);
    const elapsed = Date.now() - t0;

    // ★ 核心断言：2.8 万字符必须在 200ms 内处理完（旧实现是千万次级扫描，会远超）
    expect(elapsed).toBeLessThan(200);
    // 假候选全是文本，不该产出任何媒体段
    await buf.flush();
    const mm = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mm.mock.calls.length).toBe(0);
  });

  it('⑬ 跨 delta 的内层候选不能丢（前半段 + 后半段拼接）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 外层假候选 + 换行 → 触发"换行放弃"分支；
    // 但内层 [MEDIA:image|... 还没闭合，必须保留为候选等第二段补完。
    buf.append('说明：[MEDIA:示例\n图 [MEDIA:image|https://example.com/a');
    buf.append('.png] 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const streamed = fed.join('');
    // ★ 核心断言：内层标记必须真的发出图片（不能因为跨 delta 就丢）
    const mm = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mm.mock.calls.length).toBe(1);
    expect(JSON.stringify(mm.mock.calls[0])).toContain('a.png');
    // 正文里不该残留标记
    expect(streamed).not.toContain('[MEDIA:image|');
    expect(streamed).toContain('说明：');
    expect(streamed).toContain('完成');
  });

  it('⑭ 末尾"部分前缀"跨 delta 拆分也要接上（…[MED + IA:image|…]）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 前缀本身被 delta 边界切开：第一段末尾只有 `[MED`
    buf.append('说明：[MEDIA:示例\n图 [MED');
    buf.append('IA:image|https://example.com/a.png] 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const mm = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mm.mock.calls.length).toBe(1);
    expect(JSON.stringify(mm.mock.calls[0])).toContain('a.png');
    const streamed = fed.join('');
    expect(streamed).not.toContain('[MEDIA:image|');
  });

  it('⑮ 路径里含 <MEDIA: 时不能把完整标记从中间截断', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // rich-media 的 MEDIA_RE 允许来源包含 `<MEDIA:`；
    // 旧实现倒扫时会把它误判成"未闭合的内层候选"，把整张图截断。
    buf.append('说明：[MEDIA:示例\n图 [MEDIA:image|/tmp/<MEDIA:a.png] 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const mm = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    expect(mm.mock.calls.length).toBe(1);
    expect(JSON.stringify(mm.mock.calls[0])).toContain('a.png');
  });

  it('⑯ 超长未闭合的内层候选不能绕过 MAX_MEDIA（要能吐出去、不卡死）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 外层假候选 + 内层 3000 字符未闭合（超过 MAX_MEDIA=2048）
    buf.append('[MEDIA:outer\n[MEDIA:' + 'a'.repeat(3000));
    // ★ 关键：**再 append 一次**，真正测到「mediaBuf 已超上限、又有新 rest」时的 scanCap 下界，
    //   否则 flush() 自己就会把未闭合的 mediaBuf 吐出去，测不到死锁路径。
    buf.append('尾');
    await buf.flush();
    // ★ 核心断言：必须能在合理时间内走完（不卡在"既不消费也不放弃"的死锁）
    await waitFor(() => fed.length > 0, 3000);
    expect(fed.join('').length).toBeGreaterThan(2000);
  });

  it('⑰ 完整标记前面的假候选不能把后面的完整图片吞回缓冲区', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 外层假候选 `[MEDIA:outer` + `[MEDIA:fake1`，后面跟一张完整图片。
    // 旧实现倒扫时会留到 `[MEDIA:fake1`（它在完整标记区间之外），
    // 把整张图片一起关回 mediaBuf ⇒ 图片发不出去。
    buf.append('[MEDIA:outer\n[MEDIA:fake1\n图 [MEDIA:image|https://example.com/a.png] 完成');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const mm = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    // ★ 核心断言：完整图片必须真的发出
    expect(mm.mock.calls.length).toBe(1);
    expect(JSON.stringify(mm.mock.calls[0])).toContain('a.png');
    const streamed = fed.join('');
    expect(streamed).not.toContain('[MEDIA:image|');
  });

  it('⑱ 不能跨过已抽走的标记拼出原文里不存在的图片（反例 A）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 抽走 a.png 后，rest 末尾正好粘成 `[MEDIA:image`，
    // 若被留成候选，会拼上 delta2 发出一条原文里根本不存在的 b.png。
    buf.append('[MEDIA:outer\n[MEDIA:image[MEDIA:image|https://example.com/a.png]');
    buf.append('|https://example.com/b.png]');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const mm = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    const all = JSON.stringify(mm.mock.calls);
    // ★ 核心断言：a.png 发出，b.png 绝不能出现（它是拼出来的假图）
    expect(all).toContain('a.png');
    expect(all).not.toContain('b.png');
  });

  it('⑲ 完整标记后面的正文不能被前面的假候选锁住（反例 B）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // 同一行无换行；抽走 a.png 后，若倒扫命中前面的 `[MEDIA:示例`，
    // 会把后面的正常正文一起锁回 mediaBuf 直到 flush。
    buf.append('[MEDIA:outer\n说明 [MEDIA:示例 [MEDIA:image|https://example.com/a.png] 后面还有很多正文');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const streamed = fed.join('');
    const mm = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    // ★ 核心断言：图片发出 + 正文完整流出
    expect(mm.mock.calls.length).toBe(1);
    expect(streamed).toContain('后面还有很多正文');
    expect(streamed).not.toContain('[MEDIA:image|');
  });

  it('⑳ 紧挨在完整标记后面的未闭合图也要接上（倒扫下界 minK=0）', async () => {
    const fed: string[] = [];
    const bot = createBot(fed);
    const buf = makeBuffer(bot);

    // a.png 完整闭合，紧跟着 b.png 未闭合、起点正好在 restAfterLast 的 k=0。
    // 旧实现 `lastPref > 0` 会让 0 > 0 为假 ⇒ b.png 被当正文吐掉。
    buf.append('[MEDIA:outer\n[MEDIA:image|https://example.com/a.png][MEDIA:image|https://example.com/b');
    buf.append('.png]');
    await buf.flush();
    await waitFor(() => fed.length > 0 || (bot.sendMedia as unknown as { mock: { calls: unknown[] } }).mock.calls.length > 0);

    const mm = bot.sendMedia as unknown as { mock: { calls: unknown[][] } };
    const all = JSON.stringify(mm.mock.calls);
    // ★ 核心断言：紧挨着的两张图都要发出
    expect(all).toContain('a.png');
    expect(all).toContain('b.png');
  });
});
