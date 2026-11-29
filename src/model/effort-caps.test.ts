/**
 * 思考档位的「校验 / 补档 / 丢弃」回归测试。
 *
 * 为什么需要这一份（2026-11-29）：
 *   这条链路连发三版才对，前两版**改完等于没改**，而且全靠人肉复现才发现：
 *     · 1.13.36 硬补 `'medium'` → 不支持的模型整个回合「本轮运行失败」；
 *     · 1.13.37 整个关掉 → 又完全不管了；
 *     · 1.13.38 第一稿读错了数据源（以为 `listModels()` 返回里有 `reasoningEfforts`，
 *       实际门面用白名单重建对象、字段到不了调用方）⇒ 运行时和 1.13.37 完全等价。
 *   每一版都是「测试全绿」，因为这个维度**一条断言都没有**。
 *
 * 这里钉住的是**行为契约**，不是实现细节：
 *   · 宿主说支持什么，就只能在那个范围内挑；
 *   · 已存的档位如果模型不认，必须丢掉（这是 1.13.36 写进用户 prefs 的存量止血点）；
 *   · 拿不到能力信息时，**一个档位都不许传**（宁可没思考，也不能整轮失败）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelResolver } from './model-resolver.js';
import type { ModelRoute } from './types.js';

/**
 * 测试用的临时 dataRoot。
 *
 * ⚠️ 2026-11-29 自检发现：原来这里传 `{} as never`，而 `dataRootOf()` 在 config 没有 `dataRoot`
 * 时会退化成 `{cwd}/dshqqbot` ⇒ `PrefsStore` 把 `model-prefs.json` **写进了仓库工作区**
 * （`git add -A` 时被当成新文件提交了）。虽然是假数据，但污染仓库、也会让测试互相影响。
 * 现在固定写临时目录，跑完删掉。
 */
let dataRoot = '';
beforeAll(() => { dataRoot = mkdtempSync(join(tmpdir(), 'qbeff-')); });
afterAll(() => { if (dataRoot) rmSync(dataRoot, { recursive: true, force: true }); });

/** 假 llm 服务：按 provider/model 给出 `reasoning.efforts`，并记录调用次数。 */
function mkResolver(info: (p: string, m: string) => unknown, calls?: { n: number }) {
  const llm = {
    resolveModelInfo: async (p: string, m: string) => {
      if (calls) calls.n += 1;
      return info(p, m);
    },
  };
  const ctx = { get: (k: string) => (k === 'llm' ? llm : undefined) };
  return new ModelResolver(ctx as never, { dataRoot } as never, undefined);
}

/** 宿主 `resolveModelInfo` 的典型形状：`reasoning.efforts[].id`。 */
const supports = (...ids: string[]) => ({ reasoning: { efforts: ids.map((id) => ({ id, name: id })) } });

const route = (effort?: string): ModelRoute => ({
  provider: 'prov',
  model: 'mod',
  ...(effort ? { effort } : {}),
});

describe('sanitizeRouteAsync — 缺档时按模型真实支持的挑', () => {
  it('支持 off/low/high/max（deepseek 形态）⇒ 补 low，**不能**补 medium/xhigh', async () => {
    const r = mkResolver(() => supports('off', 'low', 'high', 'max'));
    expect((await r.sanitizeRouteAsync(route())).effort).toBe('low');
  });

  it('支持 medium ⇒ 优先 medium（而不是 low）', async () => {
    const r = mkResolver(() => supports('off', 'low', 'medium', 'high'));
    expect((await r.sanitizeRouteAsync(route())).effort).toBe('medium');
  });

  it('只有 off ⇒ 不补（保持无档位）', async () => {
    const r = mkResolver(() => supports('off'));
    expect((await r.sanitizeRouteAsync(route())).effort).toBeUndefined();
  });
});

describe('sanitizeRouteAsync — 已存档位必须校验（1.13.36 存量止血）', () => {
  it('模型只支持 off/low，而路由带着 medium ⇒ **丢掉**（这就是那句报错的来源）', async () => {
    const r = mkResolver(() => supports('off', 'low'));
    const out = await r.sanitizeRouteAsync(route('medium'));
    expect(out.effort).toBeUndefined();
    expect(out.provider).toBe('prov');
    expect(out.model).toBe('mod');
  });

  it('模型支持 medium ⇒ 已存的 medium 保留', async () => {
    const r = mkResolver(() => supports('off', 'low', 'medium', 'high'));
    expect((await r.sanitizeRouteAsync(route('medium'))).effort).toBe('medium');
  });

  it('模型声明了别的档位、用户存的也支持 ⇒ 原样保留（尊重用户选择）', async () => {
    const r = mkResolver(() => supports('off', 'low', 'high'));
    expect((await r.sanitizeRouteAsync(route('high'))).effort).toBe('high');
  });
});

describe('sanitizeRouteAsync — 拿不到能力时一律不传（fail-safe）', () => {
  it('非思考模型（没有 reasoning 键）⇒ 不补也不清出别的东西', async () => {
    const r = mkResolver(() => ({}));
    expect((await r.sanitizeRouteAsync(route())).effort).toBeUndefined();
  });

  it('非思考模型 + 已存档位 ⇒ 丢掉', async () => {
    const r = mkResolver(() => ({}));
    expect((await r.sanitizeRouteAsync(route('high'))).effort).toBeUndefined();
  });

  it('★ resolveModelInfo 抛错 ⇒ **保留**原档位（未知 ≠ 不支持）', async () => {
    // 2026-11-29 修正：原来这里是"一律丢掉"，但主人指出 opencode 本来就支持 max ——
    // 把"未知"当"不支持"会误杀合法档位，等于把用户配好的功能弄坏。
    // 现在只有宿主**明确**说没有 reasoning 能力时才清（见下一条）。
    const r = mkResolver(() => { throw new Error('boom'); });
    expect((await r.sanitizeRouteAsync(route('medium'))).effort).toBe('medium');
    expect((await r.sanitizeRouteAsync(route())).effort).toBeUndefined();
  });

  it('★ 宿主没有 resolveModelInfo ⇒ 也**保留**原档位（老宿主/未知，不误杀）', async () => {
    const ctx = { get: () => ({ /* 老宿主：没有 resolveModelInfo */ }) };
    const r = new ModelResolver(ctx as never, { dataRoot } as never, undefined);
    expect((await r.sanitizeRouteAsync(route('high'))).effort).toBe('high');
  });

  it('efforts 是空数组 ⇒ 不传', async () => {
    const r = mkResolver(() => supports());
    expect((await r.sanitizeRouteAsync(route('low'))).effort).toBeUndefined();
  });

  it('efforts 里混了非字符串 id ⇒ 过滤掉，不影响其余判断', async () => {
    const r = mkResolver(() => ({ reasoning: { efforts: [{ id: 'low' }, { id: '' }, { id: null }, {}] } }));
    expect((await r.sanitizeRouteAsync(route())).effort).toBe('low');
  });

  it('★ 能力为空时**即使路由没带档位**也要给清空标记（否则宿主的旧档位会被沿用写回）', async () => {
    // CodeRabbit 2026-11-29 · Major：原来只在 `route.effort` 存在时才置 effortCleared，
    // 于是"路由本身没带档位"原样返回 ⇒ applyModelRoute 沿用宿主当前的 medium 并写回去 ⇒
    // `/bot-model <不支持思考的模型>` 之后每次请求都因那个档位失败。
    const r = mkResolver(() => ({}));
    const out = await r.sanitizeRouteAsync(route());          // ← 没有 effort
    expect(out.effort).toBeUndefined();
    expect(out.effortCleared).toBe(true);
  });

  it('★ 已标「明确清空」的路由读回来不会被补档（否则"清空"每次读都被推翻一次）', async () => {
    // CodeRabbit 2026-11-29 · Minor：getEffectiveRoute 会对存下来的 override 调 withEffort，
    // 若 effortCleared 的路由被缺档分支补上一个档，就出现"同时带 effortCleared 和新 effort"的自相矛盾，
    // 而且每次读都补一次（读不写回）。
    const r = mkResolver(() => supports('off', 'low', 'high'));
    const cleared: ModelRoute = { provider: 'prov', model: 'mod', effortCleared: true };
    const out = await r.sanitizeRouteAsync(cleared);
    expect(out.effort).toBeUndefined();                       // 没被补成 low
  });
});

describe('getEffortsFor — 给卡片列"这个模型真实支持的档位"', () => {
  it('模型支持 off/low/high/max ⇒ 原样返回', async () => {
    const r = mkResolver(() => supports('off', 'low', 'high', 'max'));
    expect(await r.getEffortsFor('prov', 'mod')).toEqual(['off', 'low', 'high', 'max']);
  });

  it('★ 模型没配思考档位 ⇒ 返回**空数组**（卡片该因此不列选项，而不是回落到全局四档）', async () => {
    // 用户实测：火山豆包没配思考档位，卡片照样给他列 off/low/high/max ——
    // 因为旧实现调 `llm.reasoningEfforts()`（宿主门面里不存在），永远回落成硬编码列表。
    const r = mkResolver(() => ({}));
    expect(await r.getEffortsFor('prov', 'mod')).toEqual([]);
  });

  it('拿不到能力（抛错）⇒ 也是空数组，不猜', async () => {
    const r = mkResolver(() => { throw new Error('boom'); });
    expect(await r.getEffortsFor('prov', 'mod')).toEqual([]);
  });
});

describe('setOverride — 运行时标记不落盘', () => {
  it('★ effortCleared 不能写进 model-prefs（否则重启后该会话永久无档位）', () => {
    // 2026-11-29 自检发现：`effortCleared` 是"宿主此刻不认这个档位"的**运行时判断**，
    // 不是用户意图。一旦落盘，重启后 getEffectiveRoute 读回来带着它，
    // withEffort 开头那条短路 `if (route.effortCleared && !route.effort) return route`
    // 就再也不评估了 —— 换了支持思考的模型、或宿主能力声明变了，都回不来。
    const r = mkResolver(() => supports('off', 'low'));
    const anyR = r as unknown as { prefs: { getOverride(k: string): Record<string, unknown> | undefined } };

    r.setOverride('qqbot:1:group:AAA', 'sess-1', {
      provider: 'prov', model: 'mod', effort: undefined, effortCleared: true,
    });

    const stored = anyR.prefs.getOverride('qqbot:1:group:AAA@sess-1');
    expect(stored).toBeDefined();
    expect(stored!.effortCleared).toBeUndefined();   // ← 关键断言
    expect(stored!.provider).toBe('prov');
    expect(stored!.model).toBe('mod');
  });

  it('正常档位照旧落盘（别把 effort 也一起剥了）', () => {
    const r = mkResolver(() => supports('off', 'low', 'high'));
    const anyR = r as unknown as { prefs: { getOverride(k: string): Record<string, unknown> | undefined } };
    r.setOverride('k', 'sid', { provider: 'p', model: 'm', effort: 'low' });
    const stored = anyR.prefs.getOverride('k@sid');
    expect(stored!.effort).toBe('low');
    expect(stored!.effortCleared).toBeUndefined();
  });
});

describe('能力缓存 — 去重与 TTL', () => {
  it('同一 provider/model 连续调用只拉一次（写路径会被高频调用）', async () => {
    const calls = { n: 0 };
    const r = mkResolver(() => supports('off', 'low'), calls);
    await r.sanitizeRouteAsync(route());
    await r.sanitizeRouteAsync(route('low'));
    await r.sanitizeRouteAsync(route());
    expect(calls.n).toBe(1);
  });

  it('不同模型各拉各的', async () => {
    const calls = { n: 0 };
    const r = mkResolver(() => supports('off', 'low'), calls);
    await r.sanitizeRouteAsync({ provider: 'prov', model: 'a' });
    await r.sanitizeRouteAsync({ provider: 'prov', model: 'b' });
    expect(calls.n).toBe(2);
  });

  it('★ 早退路径不能污染去重表：首次没方法 → 过期 → 补上方法后必须能重查（capsInflight 泄漏回归）', async () => {
    // 这是 CodeRabbit 两次都盯着的那个洞，判据要**真的走进早退分支**才有意义：
    //   `.finally{delete}` 若写在 async IIFE 内部，而 body 在第一个 `await` 之前就返回
    //   （宿主没有 resolveModelInfo 那条早退），delete 会先于 set 执行 ⇒ 留下一个早已 resolve 的
    //   promise 永久占着去重表 ⇒ 之后每次都在 inflight 上早退，**永远不再拉**（TTL 形同虚设）。
    //
    // ⚠️ 所以这里**一开始不提供** `resolveModelInfo`（否则一定会 await，走不到那条分支），
    //    等确认去重表是干净的之后，再补上方法并强制过期，验证"真的重查了"。
    const svc: { resolveModelInfo?: (p: string, m: string) => Promise<unknown> } = {};
    const ctx = { get: (k: string) => (k === 'llm' ? svc : undefined) };
    const r = new ModelResolver(ctx as never, { dataRoot } as never, undefined);
    const anyR = r as unknown as {
      modelCaps: Map<string, { levels: string[]; at: number }>;
      capsInflight: Map<string, Promise<void>>;
    };

    // ① 第一次：没有这个方法 ⇒ 走早退分支
    const first = await r.sanitizeRouteAsync({ provider: 'p', model: 'm' });
    expect(first.effort).toBeUndefined();
    // ★ 关键断言：早退也必须把去重表清干净（泄漏时这里会残留一条）
    expect(anyR.capsInflight.size).toBe(0);
    // 早退分支记的是 `null`（**未知**），不是 `[]`（确定不支持）——
    // 这个区别决定了 `withEffort` 是"保留原档位"还是"清掉"，别写混。
    expect(anyR.modelCaps.get('p/m')?.levels).toBeNull();

    // ② 强制过期（模拟 TTL 到期 / 宿主配置恢复）
    anyR.modelCaps.get('p/m')!.at = 0;

    // ③ 补上方法：必须能真的重新查、拿到档位
    svc.resolveModelInfo = async () => supports('off', 'high');
    const second = await r.sanitizeRouteAsync({ provider: 'p', model: 'm' });
    expect(second.effort).toBe('high');
    expect(anyR.capsInflight.size).toBe(0);
  });
});
