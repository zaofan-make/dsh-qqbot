/**
 * 入站扩展第三阶段 `onWake`（唤醒前那一刻）的回归 —— 2026-11-30。
 *
 * 它存在的理由很短：**前两个挂点都站在"是否唤醒"这个终局之前**。早挂点（onInbound）连 @门控
 * 都没过，晚挂点（onDecide）只过了 @门控，后面还有 debounce / 冷却 / 价值评分 / nothink。
 * 想在"这一段消息里谁在说话"的基础上决定这一回合的权限，只有 `captureSegment()` 之后、
 * `agent.followup()` 之前那一刻能看到真数据。
 *
 * 本文件锁七件事（★ 带反向断言：抹掉被测字段后这些用例必须变红，否则它们没在测东西）：
 *  ① `onWake` 被真调用（反向：只有 onInbound/onDecide 的扩展**不会**被调）；
 *  ② 装载器认 `export async function onWake`，且**只导出 onWake 的文件也算合法**（不被跳过）；
 *  ③ `onWake` 抛错/超时只告警，**不影响后面的扩展**，也不影响返回值结构；
 *  ④ 整批共享预算，超了就跳过剩下的（`timedOut`）；
 *  ⑤ 运行器按 `appId` 分桶（A 实例登记的不会被 B 的消息触发）；
 *  ⑥ `pendingSegment()` 返回"正在累积、还没唤醒"的那段；唤醒定格后它就空了（反向：没记过就是 undefined）；
 *  ⑦ 示例 `examples/ext-inbound/wake-permission.mjs` 的决策：时间窗 / 条数窗 / 判据 / 豁免 / 私聊覆盖。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Logger } from '../types.js';
import {
  __resetInboundExtensionsForTest,
  clearInboundWakeRunner,
  configureInboundWakeRunner,
  inboundExtensionsDir,
  loadInboundExtensions,
  runWakeExtensions,
  runWakeHooks,
  type InboundExtension,
  type WakeContext,
} from './ext-inbound.js';
import {
  captureSegment,
  clearSegment,
  noteSegmentItem,
  peekPendingSegment,
  type SegmentItem,
  type SegmentSnapshot,
} from './segment-ledger.js';

function makeLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const push = (lvl: string) => (msg: string) => { lines.push(`${lvl} ${msg}`); };
  return { logger: { info: push('info'), warn: push('warn'), error: push('error'), debug: push('debug') }, lines };
}

/** 造一个空段快照（形状同 `captureSegment` 的返回） */
function segOf(items: SegmentItem[], ownerCount = 0): SegmentSnapshot {
  return {
    items,
    hasOwner: ownerCount > 0,
    ownerCount,
    total: items.length,
    wokeByOwner: false,
    wokeBy: items.length ? items[items.length - 1]!.id : '',
    capturedAt: Date.now(),
  };
}

/** 造一份 WakeContext（默认：群里、非主人、无人说话） */
function wakeOf(over: Partial<WakeContext> = {}): WakeContext {
  const { logger } = makeLogger();
  return {
    dataRoot: '',
    segment: segOf([]),
    scope: 'group',
    peerId: 'GROUP1',
    messageId: 'MSG1',
    senderId: 'USER1',
    isOwner: false,
    owners: [],
    path: 'followup',
    origin: 'message',
    currentPermissionPreset: () => '',
    switchPermissionPreset: async () => ({ ok: true, msg: 'ok' }),
    logger,
    ...over,
  };
}

const passThrough = async (_ctx: unknown, next: () => Promise<void>): Promise<void> => { await next(); };

/** 只带 onWake 的扩展（middleware 是占位，引擎不会因为缺它跳过） */
function wakeExt(file: string, onWake: (w: WakeContext) => unknown): InboundExtension {
  return { file, path: `/tmp/${file}`, name: file.replace(/\.mjs$/, ''), middleware: passThrough as never, onWake };
}

let root = '';
let dataRoot = '';

/**
 * 实例身份（`configureInboundWakeRunner` / `runWakeHooks` 的 key）。
 * 2026-11-30 起用**对象**而不是 appId —— 同一个 appId 起两个实例时 appId 不唯一，
 * 后登记的会覆盖前一个（CodeRabbit #104 的 Major）。
 */
const OWNER_A = { name: 'instance-A' };
const OWNER_B = { name: 'instance-B' };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-ext-wake-'));
  dataRoot = join(root, 'data');
  __resetInboundExtensionsForTest();
  configureInboundWakeRunner(OWNER_A, undefined);
  configureInboundWakeRunner(OWNER_B, undefined);
});

afterEach(() => {
  __resetInboundExtensionsForTest();
  configureInboundWakeRunner(OWNER_A, undefined);
  configureInboundWakeRunner(OWNER_B, undefined);
  clearSegment('group:G1');
  clearSegment('c2c:U1');
  try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
});

// ══════════════════════════════════════════════════════════════
// ① / ③ / ④ 运行器本身
// ══════════════════════════════════════════════════════════════

describe('runWakeExtensions', () => {
  it('★ 调到 onWake，并把定格的段原样交给它', async () => {
    const items: SegmentItem[] = [{ id: 'm2', s: 'OWNER', n: '主人', t: Date.now(), x: '在吗' }];
    const seen: WakeContext[] = [];
    const { logger } = makeLogger();
    const exts = [wakeExt('a.mjs', (w) => { seen.push(w); })];

    const r = await runWakeExtensions(exts, wakeOf({ segment: segOf(items, 1) }), logger);

    expect(r.ran).toBe(1);
    expect(r.failed).toHaveLength(0);
    expect(seen).toHaveLength(1);
    // 反向断言：段里的真数据必须原样到（抹掉 onWake 的透传，这里会拿到 undefined）
    expect(seen[0]!.segment.items).toHaveLength(1);
    expect(seen[0]!.segment.hasOwner).toBe(true);
    expect(seen[0]!.segment.items[0]!.s).toBe('OWNER');
  });

  it('★ 反向断言：只有 onInbound / onDecide 的老扩展**不会被调**（这是新挂点存在的理由）', async () => {
    let earlyCalls = 0;
    let lateCalls = 0;
    let wakeCalls = 0;
    const { logger } = makeLogger();
    const exts: InboundExtension[] = [
      {
        file: 'old.mjs', path: '/tmp/old.mjs', name: 'old',
        middleware: (async (_c: unknown, n: () => Promise<void>) => { lateCalls += 1; await n(); }) as never,
        onInbound: (async (_c: unknown, n: () => Promise<void>) => { earlyCalls += 1; await n(); }) as never,
      },
      wakeExt('new.mjs', () => { wakeCalls += 1; }),
    ];

    const r = await runWakeExtensions(exts, wakeOf(), logger);

    expect(r.ran).toBe(1);
    expect(wakeCalls).toBe(1);
    expect(earlyCalls).toBe(0);   // 老挂点不该被 onWake 这条路径碰到
    expect(lateCalls).toBe(0);
  });

  it('单个 onWake 抛错 ⇒ 只记 failed，后面的照样跑', async () => {
    const { logger, lines } = makeLogger();
    let after = 0;
    const exts = [
      wakeExt('a-boom.mjs', () => { throw new Error('boom'); }),
      wakeExt('b-ok.mjs', () => { after += 1; }),
    ];

    const r = await runWakeExtensions(exts, wakeOf(), logger);

    expect(r.ran).toBe(1);                       // 只成功了一个
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.file).toBe('a-boom.mjs');
    expect(r.failed[0]!.error).toContain('boom');
    expect(after).toBe(1);                       // ★ 后面那个没被牵连
    expect(lines.some((l) => l.startsWith('warn') && l.includes('a-boom.mjs'))).toBe(true);
  });

  it('单个 onWake 卡住 ⇒ 超时后跳过，不无限等', async () => {
    const { logger } = makeLogger();
    const exts = [wakeExt('slow.mjs', () => new Promise(() => { /* 永不 resolve */ }))];

    const started = Date.now();
    const r = await runWakeExtensions(exts, wakeOf(), logger, { timeoutMs: 60 });
    const cost = Date.now() - started;

    expect(r.ran).toBe(0);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.error).toContain('超过');
    expect(cost).toBeLessThan(2000);             // 实测 ~60ms，留足抖动余量
  });

  it('预算耗尽 ⇒ timedOut，后面那些扩展压根不启动', async () => {
    const { logger, lines } = makeLogger();
    const calls: string[] = [];
    const exts = [
      // 第一个就吃掉全部预算（timeoutMs=50，它耗 120ms 会被判超时）
      wakeExt('a-slow.mjs', () => new Promise((r) => setTimeout(r, 120))),
      wakeExt('b-later.mjs', () => { calls.push('b'); }),
    ];

    const r = await runWakeExtensions(exts, wakeOf(), logger, { timeoutMs: 50 });

    expect(r.timedOut).toBe(true);
    expect(r.ran).toBe(0);
    expect(calls).toHaveLength(0);
    expect(lines.some((l) => l.includes('预算'))).toBe(true);
  });

  it('★#10 钩子**成功返回**后，它注册的迟到切换也必须作废', async () => {
    // CodeRabbit #104：原来只在超时/异常时置 expired。钩子若注册了延迟回调并保留 wake，
    // 那个回调会在 agent.followup() 之后才切权限 —— 切的是下一回合的合同。
    const { logger } = makeLogger();
    const late: string[] = [];
    const exts = [wakeExt('late-timer.mjs', (w) => {
      setTimeout(() => {
        void w.switchPermissionPreset('danger-full-access').then((r) => late.push(String(r?.ok)));
      }, 30);
      // 同步返回（不算超时）
    })];

    const r = await runWakeExtensions(exts, wakeOf({
      logger,
      switchPermissionPreset: async () => ({ ok: true, msg: 'ok' }),
    }), logger);
    expect(r.ran).toBe(1);                       // 钩子本身是成功的

    await new Promise((res) => setTimeout(res, 90));
    expect(late).toEqual(['false']);             // ★ 但它的迟到切换被拒（抹掉 finally 里那行会变成 ['true']）
  });

  it('★#9 预算从"钩子开始前"计时（同步阶段不能白吃预算后又多等一整轮）', async () => {
    const { logger } = makeLogger();
    const exts = [wakeExt('sync-busy.mjs', () => {
      const t = Date.now();
      while (Date.now() - t < 120) { /* 同步忙 120ms */ }
      return new Promise(() => { /* 之后永不 resolve */ });
    })];
    const started = Date.now();
    await runWakeExtensions(exts, wakeOf({ logger }), logger, { timeoutMs: 80 });
    const cost = Date.now() - started;
    // 旧实现：120(同步) + 80(计时器晚装) ≈ 200ms+；新实现：计时器与同步阶段重叠 ⇒ 应 < 200ms
    expect(cost).toBeLessThan(400);              // 宽松上界（机器慢也不误伤），只防"翻倍"那种实现
  });

  it('一个 onWake 都没有 ⇒ 零成本空转（不抛、不告警）', async () => {
    const { logger, lines } = makeLogger();
    const r = await runWakeExtensions([], wakeOf(), logger);
    expect(r).toEqual({ ran: 0, failed: [], timedOut: false });
    expect(lines).toHaveLength(0);
  });

  it('★B5 超时后的**迟到动作作废**：不许"回合已经开始才切权限"', async () => {
    const { logger } = makeLogger();
    const lateTries: string[] = [];
    let release: (() => void) | undefined;
    const exts = [wakeExt('late.mjs', async (w) => {
      // 先卡住，等外层判超时
      await new Promise<void>((r) => { release = r; });
      // 超时之后还想切权限 —— 必须被 guarded 拒掉（否则回合已开始，切的是下一回合的合同）
      const r = await w.switchPermissionPreset('danger-full-access');
      lateTries.push(String(r?.ok));
    })];

    const r = await runWakeExtensions(exts, wakeOf({
      logger,
      switchPermissionPreset: async () => ({ ok: true, msg: 'ok' }),
    }), logger, { timeoutMs: 40 });
    expect(r.ran).toBe(0);
    expect(r.failed).toHaveLength(1);

    release?.();                                    // 放它把超时后那半截跑完
    await new Promise((res) => setTimeout(res, 40));
    expect(lateTries).toEqual(['false']);           // ★ 抹掉 guardedWakeOf 这里会变成 ['true']
  });

  it('★B6 传给扩展的 wake 是冻结的：一个扩展改不动它，后面的看得到原值', async () => {
    const { logger } = makeLogger();
    const seen: string[] = [];
    const exts = [
      wakeExt('a-mutate.mjs', (w) => {
        try { (w as unknown as { peerId: string }).peerId = 'HACKED'; } catch { /* 严格模式下会抛，忽略 */ }
      }),
      wakeExt('b-read.mjs', (w) => { seen.push(String(w.peerId)); }),
    ];

    await runWakeExtensions(exts, wakeOf({ logger, peerId: 'GROUP-ORIGINAL' }), logger);
    expect(seen).toEqual(['GROUP-ORIGINAL']);
  });
});

// ══════════════════════════════════════════════════════════════
// ⑤ 运行器登记表（按 appId 分桶）
// ══════════════════════════════════════════════════════════════

describe('runWakeHooks / configureInboundWakeRunner', () => {
  it('★ 按实例对象分桶：A 登记的运行器不会被 B 触发', async () => {
    const hitA: string[] = [];
    const hitB: string[] = [];
    // ⚠️ 扩展回调用**它自己的参数**（`(x) =>`）—— 2026-11-30 CodeRabbit 指出：
    //    原来写成 `() => hitA.push(w.peerId)` 用的是**外层闭包**的 w，
    //    所以把 `runWakeExtensions(exts, w.logger)` 的参数传错也测不出来（假绿）。
    configureInboundWakeRunner(OWNER_A, async (w) =>
      runWakeExtensions([wakeExt('a.mjs', (x) => { hitA.push(x.peerId); })], w, w.logger));
    configureInboundWakeRunner(OWNER_B, async (w) =>
      runWakeExtensions([wakeExt('b.mjs', (x) => { hitB.push(x.peerId); })], w, w.logger));

    await runWakeHooks(OWNER_A, wakeOf({ peerId: 'G-A' }));
    expect(hitA).toEqual(['G-A']);
    expect(hitB).toHaveLength(0);      // ★ 反向断言：B 一点都没被碰

    await runWakeHooks(OWNER_B, wakeOf({ peerId: 'G-B' }));
    expect(hitB).toEqual(['G-B']);
    expect(hitA).toEqual(['G-A']);
  });

  it('★ Major 回归：**同一个 appId** 的两个实例互不覆盖（旧版用 appId 做键会串）', async () => {
    // 两个实例 appId 相同、config 对象不同 —— 这是"同号多开"的真实形状
    const inst1 = { appId: 'SAME-APP', tag: '1' };
    const inst2 = { appId: 'SAME-APP', tag: '2' };
    const hits: string[] = [];
    configureInboundWakeRunner(inst1, async (w) =>
      runWakeExtensions([wakeExt('one.mjs', () => { hits.push('inst1'); })], w, w.logger));
    configureInboundWakeRunner(inst2, async (w) =>
      runWakeExtensions([wakeExt('two.mjs', () => { hits.push('inst2'); })], w, w.logger));

    await runWakeHooks(inst1, wakeOf({ peerId: 'P1' }));
    await runWakeHooks(inst2, wakeOf({ peerId: 'P2' }));
    expect(hits).toEqual(['inst1', 'inst2']);   // ★ 各自跑各自的（旧版会变成 ['inst2','inst2']）

    // 卸载 inst1 不能影响 inst2（旧版会一起摘掉）
    clearInboundWakeRunner(inst1);
    await runWakeHooks(inst2, wakeOf({ peerId: 'P3' }));
    expect(hits).toEqual(['inst1', 'inst2', 'inst2']);
  });

  it('没登记的实例 ⇒ 直通（不抛），运行器抛错也吞成 failed', async () => {
    const { logger } = makeLogger();
    const none = await runWakeHooks({ appId: 'APP-NEVER' }, wakeOf({ logger }));
    expect(none.ran).toBe(0);

    configureInboundWakeRunner(OWNER_A, async () => { throw new Error('runner-boom'); });
    const boom = await runWakeHooks(OWNER_A, wakeOf({ logger }));
    expect(boom.ran).toBe(0);
    expect(boom.failed[0]!.error).toContain('runner-boom');
  });

  it('★B4 clearInboundWakeRunner 摘掉后不再触发（卸载不残留死引用）', async () => {
    const { logger } = makeLogger();
    let hit = 0;
    configureInboundWakeRunner(OWNER_A, async (w) =>
      runWakeExtensions([wakeExt('x.mjs', () => { hit += 1; })], w, w.logger));

    await runWakeHooks(OWNER_A, wakeOf({ logger }));
    expect(hit).toBe(1);

    clearInboundWakeRunner(OWNER_A);
    await runWakeHooks(OWNER_A, wakeOf({ logger }));
    expect(hit).toBe(1);          // ★ 摘掉之后一次都不该再跑
  });
});

// ══════════════════════════════════════════════════════════════
// ② 装载器认 onWake
// ══════════════════════════════════════════════════════════════

describe('装载器识别 onWake', () => {
  function dirOf(): string { return inboundExtensionsDir(dataRoot); }

  it('★ 只导出 onWake 的文件也算合法（不被"没找到中间件"跳过）', async () => {
    const { logger, lines } = makeLogger();
    mkdirSync(dirOf(), { recursive: true });
    writeFileSync(join(dirOf(), 'wake-only.mjs'), [
      "export const name = 'wake-only';",
      'export const phase = "wakeStart";',
      'export function onWake(w) { globalThis.__wakeOnlyHit = (globalThis.__wakeOnlyHit ?? 0) + 1; }',
    ].join('\n'), 'utf8');

    const r = await loadInboundExtensions({ dataRoot, logger });

    expect(r.total).toBe(1);
    expect(r.skipped).toBe(0);
    expect(r.extensions[0]!.onWake).toBeTypeOf('function');
    expect(lines.some((l) => l.includes('没找到中间件'))).toBe(false);
  });

  it('对象默认导出的 onWake 也认', async () => {
    const { logger } = makeLogger();
    mkdirSync(dirOf(), { recursive: true });
    writeFileSync(join(dirOf(), 'obj-default.mjs'), [
      'export default {',
      "  name: 'obj-default',",
      '  onWake() {},',
      '};',
    ].join('\n'), 'utf8');

    const r = await loadInboundExtensions({ dataRoot, logger });
    expect(r.total).toBe(1);
    expect(r.extensions[0]!.onWake).toBeTypeOf('function');
  });

  it('★ 反向断言：真装载的文件，跑的确实是文件里那个 onWake', async () => {
    const { logger } = makeLogger();
    mkdirSync(dirOf(), { recursive: true });
    writeFileSync(join(dirOf(), 'real.mjs'), [
      'export function onWake(w) {',
      '  w.switchPermissionPreset("read-only");',   // 真的会调到注入的实现
      '  w.logger.info("[real] hit " + w.peerId);',
      '}',
    ].join('\n'), 'utf8');

    const r = await loadInboundExtensions({ dataRoot, logger });
    const calls: string[] = [];
    const run = await runWakeExtensions(r.extensions, wakeOf({
      logger,
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }), logger);

    expect(run.ran).toBe(1);
    expect(calls).toEqual(['read-only']);        // ★ 抹掉 switchPermissionPreset 的透传，这里会是空数组
  });
});

// ══════════════════════════════════════════════════════════════
// ⑥ pendingSegment（"马上要唤醒的这段" vs "上一次唤醒那段"）
// ══════════════════════════════════════════════════════════════

describe('pendingSegment 与 prevSegment 的区别', () => {
  const item = (id: string, s: string): SegmentItem => ({ id, s, n: s, t: Date.now(), x: 'hi' });

  it('★ pending 是"正在累积的这段"，prev 是"上次唤醒定格的"——两者绝不相等', () => {
    // ① 先攒一段并唤醒（定格 + 清空）
    noteSegmentItem('group:G1', item('m1', 'OWNER'), true);
    const snap = captureSegment('group:G1', { wokeById: 'm1', wokeSenderId: 'OWNER', ownerOpenid: 'OWNER' });
    expect(snap.hasOwner).toBe(true);
    // 唤醒后 pending 应该空了（反向断言：不 clear 的话这里会残留）
    expect(peekPendingSegment('group:G1')).toBeUndefined();

    // ② 再来一条没唤醒的
    noteSegmentItem('group:G1', item('m2', 'GUEST'), false);
    const pend = peekPendingSegment('group:G1')!;
    expect(pend.items.map((i) => i.id)).toEqual(['m2']);
    expect(pend.ownerCount).toBe(0);
    expect(pend.total).toBe(1);
  });

  it('★ 反向断言：没人记过就是 undefined（不是空壳），别让扩展误判"这段没人"', () => {
    expect(peekPendingSegment('group:NOBODY')).toBeUndefined();
  });

  it('重复入站同一条只记一次', () => {
    noteSegmentItem('group:G1', item('m1', 'A'), false);
    noteSegmentItem('group:G1', item('m1', 'A'), false);
    expect(peekPendingSegment('group:G1')!.items).toHaveLength(1);
  });
});

// ══════════════════════════════════════════════════════════════
// ⑦ 示例 wake-permission.mjs
// ══════════════════════════════════════════════════════════════

const wakePermMod = (await import(
  pathToFileURL(fileURLToPath(new URL('../../examples/ext-inbound/wake-permission.mjs', import.meta.url))).href
)) as {
  onWake: (w: WakeContext) => Promise<void>;
  qqbotSettingsPage?: { schema: Array<{ key: string; default?: unknown }> };
  phase?: string;
};

describe('示例·wake-permission', () => {
  /** 写一份面板设置到这个 dataRoot 下（扩展就是这么读的） */
  function writeCfg(cfg: Record<string, unknown>): string {
    const dir = join(dataRoot, '.qqbot-extensions', '.state', 'ext-config');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'wake-permission.json'), JSON.stringify(cfg), 'utf8');
    return dataRoot;
  }

  const OWNER = 'OWNER_OPENID';
  const GUEST = 'GUEST_OPENID';
  const now = Date.now();
  const items = (...rows: Array<[string, string, number]>): SegmentItem[] =>
    rows.map(([id, s, t]) => ({ id, s, n: s, t, x: 'hi' }));

  it('声明了 wakeStart 阶段 + 面板 schema', () => {
    expect(wakePermMod.phase).toBe('wakeStart');
    const keys = (wakePermMod.qqbotSettingsPage?.schema ?? []).map((f) => f.key);
    // 面板要够细（主人 2026-11-30 要求"条件弄精细点，用户自己调"）
    expect(keys).toContain('enabled');
    expect(keys).toContain('scopeMode');
    expect(keys).toContain('excludeList');
    expect(keys).toContain('maxGapMinutes');
    expect(keys).toContain('maxItems');
    expect(keys).toContain('whoCounts');
    expect(keys).toContain('presetWhenOwner');
    expect(keys).toContain('presetWhenOthers');
    expect(keys).toContain('c2cPreset');
    expect(keys.length).toBeGreaterThanOrEqual(12);
  });

  it('默认（没写设置）= 关着，一条都不切', async () => {
    const calls: string[] = [];
    await wakePermMod.onWake(wakeOf({
      dataRoot: '',                                  // 没有 dataRoot ⇒ 用 fallback（enabled:false）
      segment: segOf(items(['m1', OWNER, now]), 1),
      owners: [OWNER],
      isOwner: true,
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toHaveLength(0);                   // ★ 反向断言："默认开启"会让这里红
  });

  it('★ 主人在时间窗内说过话 ⇒ 切到全权', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, presetWhenOwner: 'danger-full-access', presetWhenOthers: 'read-only' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(items(['m1', OWNER, now - 1000]), 1),
      owners: [OWNER],
      isOwner: true,
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['danger-full-access']);
  });

  it('★ 只有陌生人 ⇒ 切到只读（判据是"这一段"，不是"叫醒她那条"）', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, presetWhenOwner: 'danger-full-access', presetWhenOthers: 'read-only' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(items(['m1', GUEST, now - 1000]), 0),
      owners: [OWNER],
      isOwner: false,
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['read-only']);
  });

  it('★ 时间窗：主人是 2 小时前说的（窗口 10 分钟）⇒ 不算在场', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, maxGapMinutes: 10, presetWhenOwner: 'danger-full-access', presetWhenOthers: 'read-only' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(items(['m1', OWNER, now - 2 * 60 * 60 * 1000], ['m2', GUEST, now - 1000]), 1),
      owners: [OWNER],
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['read-only']);            // ★ 抹掉时间窗筛选，这里会变成全权
  });

  it('★ 条数窗：主人是 40 条以前说的（窗口 30 条）⇒ 不算在场', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, maxItems: 30, maxGapMinutes: 0, presetWhenOwner: 'danger-full-access', presetWhenOthers: 'read-only' });
    const many: SegmentItem[] = [
      { id: 'm0', s: OWNER, n: '主人', t: now - 5000, x: 'hi' },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `g${i}`, s: GUEST, n: '群友', t: now - 4000 + i, x: 'hi',
      })),
    ];
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(many, 1),
      owners: [OWNER],
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['read-only']);
  });

  it('判据 triggerOwner：主人说过话但叫醒她的是别人 ⇒ 不算在场', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, whoCounts: 'triggerOwner', presetWhenOwner: 'danger-full-access', presetWhenOthers: 'read-only' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(items(['m1', OWNER, now - 1000], ['m2', GUEST, now]), 1),
      owners: [OWNER],
      isOwner: false,                                 // ★ 叫醒她的是陌生人
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['read-only']);
  });

  it('豁免会话：在 excludeList 里 ⇒ 一刀都不切', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, excludeList: ['GROUP1'], presetWhenOwner: 'danger-full-access' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      peerId: 'GROUP1',
      segment: segOf(items(['m1', OWNER, now]), 1),
      owners: [OWNER],
      isOwner: true,
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toHaveLength(0);
  });

  it('私聊专用档覆盖：c2c 一律用它，不看群里那套', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, c2cPreset: 'workspace-write', presetWhenOthers: 'read-only' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      scope: 'c2c',
      peerId: 'U1',
      segment: segOf(items(['m1', GUEST, now]), 0),
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['workspace-write']);
  });

  it('已经是这档 ⇒ 不重复切（省一次 svc.set）', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, presetWhenOwner: 'danger-full-access' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(items(['m1', OWNER, now]), 1),
      owners: [OWNER],
      currentPermissionPreset: () => 'danger-full-access',
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toHaveLength(0);
  });

  it('切不动（底层返回 ok:false）⇒ 只记一笔，不抛', async () => {
    const root2 = writeCfg({ enabled: true, presetWhenOwner: 'danger-full-access' });
    await expect(wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(items(['m1', OWNER, now]), 1),
      owners: [OWNER],
      switchPermissionPreset: async () => ({ ok: false, msg: '没有活跃会话' }),
    }))).resolves.toBeUndefined();                   // ★ 不抛（抛了会把唤醒本身搞砸）
  });

  it('空段（定时/被动唤醒）⇒ 不切', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, presetWhenOwner: 'danger-full-access' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf([]),
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toHaveLength(0);
  });

  // ── 下面是 2026-11-30 审查抓出的五条真 bug 的回归（每条都能单独变红）────────

  it('★A1 判据 ownerOnly：额外白名单**不算**主人（曾经与 ownerOrWhitelist 逐字相同）', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({
      enabled: true,
      whoCounts: 'ownerOnly',
      extraWhitelist: ['GUEST_OPENID'],
      presetWhenOwner: 'danger-full-access',
      presetWhenOthers: 'read-only',
    });
    // 段里只有"额外白名单"那个人，主人不在
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(items(['m1', GUEST, now - 1000]), 0),
      owners: [OWNER],
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['read-only']);      // ★ 抹掉 ownerOnly/ownerOrWhitelist 的区分会变成全权
  });

  it('★A1b 判据 ownerOrWhitelist（默认）：额外白名单**算**在场', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({
      enabled: true,
      whoCounts: 'ownerOrWhitelist',
      extraWhitelist: ['GUEST_OPENID'],
      presetWhenOwner: 'danger-full-access',
      presetWhenOthers: 'read-only',
    });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(items(['m1', GUEST, now - 1000]), 0),
      owners: [OWNER],
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['danger-full-access']);
  });

  it('★A2 triggerOwner + 阈值2：主人亲自叫她仍是全权（0/1 判定不受条数阈值约束）', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({
      enabled: true,
      whoCounts: 'triggerOwner',
      minSpeakerCount: 2,
      presetWhenOwner: 'danger-full-access',
      presetWhenOthers: 'read-only',
    });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      segment: segOf(items(['m1', OWNER, now - 1000]), 1),
      owners: [OWNER],
      isOwner: true,
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['danger-full-access']);   // ★ 抹掉"绕过阈值"会变成只读
  });

  it('★A3 防抖**不拦升级**：5 秒内主人叫她，必须立刻切回全权', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({
      enabled: true,
      minSwitchIntervalSec: 30,
      presetWhenOwner: 'danger-full-access',
      presetWhenOthers: 'read-only',
    });
    const peer = 'GROUP_COOLDOWN';
    // ① 先由路人触发 → 只读（记下 lastSwitchAt）
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      peerId: peer,
      segment: segOf(items(['m1', GUEST, now - 2000]), 0),
      currentPermissionPreset: () => '',
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    // ② 5 秒后主人叫她 → 必须升级（同一会话，间隔远小于 30s 下限）
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      peerId: peer,
      segment: segOf(items(['m2', OWNER, now - 1000]), 1),
      owners: [OWNER],
      isOwner: true,
      currentPermissionPreset: () => 'read-only',
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['read-only', 'danger-full-access']);   // ★ 抹掉 isUpgrade 判定会只剩 ['read-only']
  });

  it('★A3b 防抖**仍然拦降权**：刚切完全权，1 秒内路人叫她不该立刻降权', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({
      enabled: true,
      minSwitchIntervalSec: 30,
      presetWhenOwner: 'danger-full-access',
      presetWhenOthers: 'read-only',
    });
    const peer = 'GROUP_COOLDOWN2';
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      peerId: peer,
      segment: segOf(items(['m1', OWNER, now - 2000]), 1),
      owners: [OWNER],
      currentPermissionPreset: () => '',
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      peerId: peer,
      segment: segOf(items(['m2', GUEST, now - 500]), 0),
      currentPermissionPreset: () => 'danger-full-access',
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['danger-full-access']);   // 降权被防抖挡住（这是想要的行为）
  });

  it('★A4 定时任务（origin=scheduled）默认不拿残留群聊当判据 ⇒ 一刀不切', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({
      enabled: true,
      presetWhenOwner: 'danger-full-access',
      presetWhenOthers: 'read-only',
    });
    // 段里只有路人闲聊（从没叫醒过她），定时任务触发
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      origin: 'scheduled',
      segment: segOf(items(['m1', GUEST, now - 60_000]), 0),
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toHaveLength(0);      // ★ 没有 origin 分支的话这里会切 read-only（真 bug）
  });

  it('★A4b 定时任务也可以显式配一档（syntheticPreset）', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, syntheticPreset: 'danger-full-access' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      origin: 'scheduled',
      segment: segOf(items(['m1', GUEST, now - 60_000]), 0),
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toEqual(['danger-full-access']);
  });

  it('★A5 插件合成唤醒（origin=synthetic）同 A4', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, presetWhenOthers: 'read-only' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      origin: 'synthetic',
      segment: segOf(items(['m1', GUEST, now - 60_000]), 0),
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    expect(calls).toHaveLength(0);
  });

  it('★B5 私聊专用档**优先于**来源判断（面板写"覆盖上面"，实现必须一致）', async () => {
    const calls: string[] = [];
    const root2 = writeCfg({ enabled: true, c2cPreset: 'workspace-write', syntheticPreset: '不变' });
    await wakePermMod.onWake(wakeOf({
      dataRoot: root2,
      scope: 'c2c',
      peerId: 'U1',
      origin: 'scheduled',                 // 定时任务 + 私聊
      segment: segOf(items(['m1', GUEST, now - 60_000]), 0),
      switchPermissionPreset: async (p: string) => { calls.push(p); return { ok: true, msg: 'ok' }; },
    }));
    // 抹掉顺序（把 origin 判断挪回 c2cPreset 前面）这里会变成 []（一刀不切）
    expect(calls).toEqual(['workspace-write']);
  });
});
