/**
 * contextless-store 的**多实例并发**回归测试（2026-12-05 · CodeRabbit 抓的三条）。
 *
 * 背景：设置面板的桥（`settings-host.js`）原来只做 `initContextlessStore(ns)` 就把请求交给
 * 模块级 `storePath`，而 GET / POST 是并发的：
 *
 *   · 请求 A：`load(nsA)` 绑到 A 根 → 让出事件循环（await import / await body）
 *   · 请求 B：`load(nsB)` 绑到 B 根
 *   · 请求 A：回来调 `setContextless()` —— 新 key 的归属取的是**当前的** storePath（= B）
 *     ⇒ A 的会话写进了 B 的文件；删除同样会动到共享 table 与错的根
 *
 * 修法：写路径显式带根（`setContextlessIn` / `clearContextlessIn`），存储层不再依赖
 * "当前绑定到哪"。手册 §13.3④「数据根跟着请求走」与 §26「模块级可变状态按实例分桶」。
 *
 * 这里钉住九条（①①②③⑤⑥⑦⑧ 在修复前会红）：
 *   ① 并发换根后，写请求仍落回自己的根
 *   ①b 反向对照：不带根的老 API 确实会被"当前绑定"带走（所以桥不能用它）
 *   ② 某实例的最后一个会话被删掉后，它的文件被重写成 `{}`，重新加载不会复活
 *   ③ `memoMax` 真的能存下来（原写回路径把它整个丢掉了 —— 典型的假接口）
 *   ④ 首次写一个从未 init 过的根，会先读它已有的条目，不会把别人的数据整体覆盖
 *   ⑤ 已有归属的会话不会被"另一个根"搬走（面板 ns 给错时不丢设置）
 *   ⑥ 写一个根时不会把别的根写成空（别的进程刚写进去的不能抹）
 *   ⑦ 别的模块实例改了盘上文件后，读不能还给旧值（幂等短路必须带 mtime 校验）
 *   ⑧ 写 A 时不能用缓存把 B 里别人的新增条目抹掉（persist 只写本次涉及的文件）
 *   ⑨ 目标文件读不出来时，不能把缓存里别的条目整份丢掉（先读成功、再替换缓存）
 *   ⑩ 写下 A 之后不能顺手把 B 的新 mtime 也"确认"掉（只登记真的写过的文件）
 *   ⑪ 冷启动后不写 B 也能看见 B 的外部改动（`init` 读完必须把 `loaded` 置回 true）
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  contextlessFileOf,
  initContextlessStore,
  setContextless,
  setContextlessIn,
  clearContextlessIn,
  getContextless,
} from './contextless-store.js';

/** 落盘的原始形态（读不出来就当空文件） */
type Raw = Record<string, { enabled?: boolean; window?: number; memoMax?: number } | undefined>;

let base = '';
beforeAll(() => { base = mkdtempSync(join(tmpdir(), 'qbctx-mi-')); });
afterAll(() => { try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });

function mkRoot(name: string): string {
  const p = join(base, name);
  mkdirSync(p, { recursive: true });
  return p;
}

function fileOf(root: string): Raw {
  try { return JSON.parse(readFileSync(contextlessFileOf(root), 'utf8')) as Raw; } catch { return {}; }
}

describe('contextless-store · 多实例并发', () => {
  it('① 换根之后写，仍落在本次请求自己的数据根', () => {
    const rootA = mkRoot('a1');
    const rootB = mkRoot('b1');

    initContextlessStore(rootA);   // 请求 A 先绑 A 根
    initContextlessStore(rootB);   // 请求 B 插进来，把模块级 storePath 换成 B

    // 请求 A 回来写 —— 显式带 rootA（这就是修复本身）
    setContextlessIn(rootA, 'sess-a', { enabled: true, window: 7 });

    expect(fileOf(rootA)['sess-a']).toMatchObject({ enabled: true, window: 7 });
    expect(fileOf(rootB)['sess-a']).toBeUndefined();
  });

  it('①b 反向对照：不带根的老 API 确实会被当前绑定带走（所以桥不能用它）', () => {
    const rootA = mkRoot('a1b');
    const rootB = mkRoot('b1b');

    initContextlessStore(rootA);
    initContextlessStore(rootB);          // storePath 现在是 B
    setContextless('sess-old', { enabled: true });

    // 老行为没变：写到"当前绑定的根"。这条用来证明 ① 不是"两边都写"。
    expect(fileOf(rootB)['sess-old']).toBeDefined();
    expect(fileOf(rootA)['sess-old']).toBeUndefined();
  });

  it('② 删空某实例后，它的文件被重写成空；重新加载不会复活', () => {
    const rootA = mkRoot('a2');
    const rootB = mkRoot('b2');

    initContextlessStore(rootA);
    setContextlessIn(rootA, 'keep-a', { enabled: true });
    initContextlessStore(rootB);
    setContextlessIn(rootB, 'gone-b', { enabled: true });
    expect(fileOf(rootB)['gone-b']).toBeDefined();

    expect(clearContextlessIn(rootB, 'gone-b')).toBe(true);

    // 修复前：persist() 只为"还有条目的文件"建桶 ⇒ B 文件不在桶里 ⇒ 旧条目原样留着
    expect(fileOf(rootB)['gone-b']).toBeUndefined();
    expect(fileOf(rootA)['keep-a']).toBeDefined();   // 没误伤 A

    // 用一个全新的根中转，绕过 init 的幂等短路，逼出真正的"重新加载"
    initContextlessStore(mkRoot('c2'));
    initContextlessStore(rootB);
    expect(getContextless('gone-b').enabled).toBe(false);
  });

  it('③ memoMax 能存下来（原写回路径把它整个丢掉了）', () => {
    const root = mkRoot('m3');
    initContextlessStore(root);

    setContextlessIn(root, 'sess-memo', { enabled: true, memoMax: 12 });

    expect(fileOf(root)['sess-memo']?.memoMax).toBe(12);
    expect(getContextless('sess-memo').memoMax).toBe(12);
  });

  it('④ 首次写一个从未 init 过的根：先读它已有条目，不整体覆盖', () => {
    const root = mkRoot('r4');
    mkdirSync(join(root, '.qqbot'), { recursive: true });
    writeFileSync(
      contextlessFileOf(root),
      JSON.stringify({ 'other-key-4': { enabled: true, window: 2 } }),
      'utf8',
    );

    setContextlessIn(root, 'new-key-4', { enabled: true });

    expect(fileOf(root)['other-key-4']).toMatchObject({ enabled: true, window: 2 });
    expect(fileOf(root)['new-key-4']).toBeDefined();
  });

  it('⑤ 已有归属的会话不会被「另一个根」搬走（面板 ns 给错时不丢设置）', () => {
    const rootA = mkRoot('a5');
    const rootB = mkRoot('b5');

    initContextlessStore(rootA);
    setContextlessIn(rootA, 'stay-a', { enabled: true, window: 4 });
    expect(fileOf(rootA)['stay-a']).toBeDefined();

    // 面板带着**错的 ns** 保存同一条会话：根推成了 B，但这条记录真实住在 A
    initContextlessStore(rootB);
    setContextlessIn(rootB, 'stay-a', { enabled: true, window: 9 });

    expect(fileOf(rootA)['stay-a']?.window).toBe(9);   // 值更新了……
    expect(fileOf(rootB)['stay-a']).toBeUndefined();   // ……但没搬家
  });

  it('⑥ 写一个根时不会把别的根写成空（别的进程刚写进去的不能抹）', () => {
    const rootA = mkRoot('a6');
    const rootB = mkRoot('b6');
    initContextlessStore(rootA);
    initContextlessStore(rootB);            // B 此刻是空的，已读过

    // 模拟"另一个进程 / 另一份模块实例"在这之后往 B 写了一条（本模块当然不知道）
    mkdirSync(join(rootB, '.qqbot'), { recursive: true });
    writeFileSync(
      contextlessFileOf(rootB),
      JSON.stringify({ 'foreign-6': { enabled: true, window: 6 } }),
      'utf8',
    );

    // 我们又去写 A。修复前 persist() 会给"所有已知根"补空桶 ⇒ B 被 `{}` 覆盖。
    setContextlessIn(rootA, 'k-a6', { enabled: true });

    expect(fileOf(rootB)['foreign-6']).toBeDefined();
    expect(fileOf(rootA)['k-a6']).toBeDefined();
  });

  it('⑦ 别的模块实例改了盘上文件之后，读不能还给我旧值', async () => {
    const root = mkRoot('r7');
    initContextlessStore(root);
    setContextlessIn(root, 'k7', { enabled: true, window: 3 });
    expect(getContextless('k7').enabled).toBe(true);

    // 模拟"桥的另一份模块实例 / 用户另开的 dsh"把 enabled 改成 false
    await new Promise((r) => setTimeout(r, 20));   // 让 mtime 真的变
    writeFileSync(contextlessFileOf(root), JSON.stringify({ k7: { enabled: false, window: 3 } }), 'utf8');

    // 面板下一次请求就会调 init —— 必须发现磁盘变了（只比"路径 + loaded"是发现不了的）
    initContextlessStore(root);
    expect(getContextless('k7').enabled).toBe(false);
  });

  it('⑧ 写 A 的时候不会用缓存把 B 里别人的新增条目抹掉', async () => {
    const rootA = mkRoot('a8');
    const rootB = mkRoot('b8');
    initContextlessStore(rootA);
    initContextlessStore(rootB);
    setContextlessIn(rootB, 'k-b8', { enabled: true });   // B 有条目进了缓存

    await new Promise((r) => setTimeout(r, 20));
    // 另一份模块实例往 B 又加了一条（我们的缓存里没有它）
    const cur = fileOf(rootB) as Record<string, unknown>;
    writeFileSync(
      contextlessFileOf(rootB),
      JSON.stringify({ ...cur, 'k-b8-new': { enabled: true, window: 8 } }),
      'utf8',
    );

    // 现在去写 A。修复前 persist() 会按 table 全量分组 ⇒ B 被整份写回 ⇒ 新增那条丢了。
    setContextlessIn(rootA, 'k-a8', { enabled: true });

    expect(fileOf(rootB)['k-b8-new']).toBeDefined();
    expect(fileOf(rootA)['k-a8']).toBeDefined();
  });

  it('⑨ 目标文件读不出来时，不能把缓存里别的条目整份丢掉', () => {
    const root = mkRoot('r9');
    initContextlessStore(root);
    setContextlessIn(root, 'keep9', { enabled: true });
    setContextlessIn(root, 'other9', { enabled: true, window: 2 });
    expect(fileOf(root)['other9']).toBeDefined();

    // 模拟"文件损坏 / 读失败"：refreshFromDisk 读不出来
    writeFileSync(contextlessFileOf(root), '{ 这不是 json', 'utf8');

    // 再改 keep9：修复前 refreshFromDisk 会先删缓存再 loadFrom（loadFrom 吞异常）
    // ⇒ 缓存里 other9 被清掉 ⇒ 写回只剩 keep9 ⇒ other9 永久丢失
    setContextlessIn(root, 'keep9', { window: 5 });

    const raw = fileOf(root);
    expect(raw['other9']).toBeDefined();
    expect(raw['keep9']?.window).toBe(5);
  });

  it('⑩ 写下 A 之后，B 的新 mtime 不该被"顺手确认"掉', async () => {
    const rootA = mkRoot('a10');
    const rootB = mkRoot('b10');
    initContextlessStore(rootA);
    initContextlessStore(rootB);                 // storePath = B
    setContextlessIn(rootB, 'kb10', { enabled: true });

    await new Promise((r) => setTimeout(r, 20));
    // 外部把 B 改了
    writeFileSync(contextlessFileOf(rootB), JSON.stringify({ kb10: { enabled: false, window: 1 } }), 'utf8');

    // 这次只写 A。修复前 persist 末尾用 rememberMtimes() 会把 B 的新 mtime 一起记上
    // ⇒ 下一次 init(B) 短路 ⇒ 面板继续读旧值。
    setContextlessIn(rootA, 'ka10', { enabled: true });

    initContextlessStore(rootB);
    expect(getContextless('kb10').enabled).toBe(false);
  });

  it('⑪ 冷启动后不写 B，也要能看见 B 的外部改动', async () => {
    const rootA = mkRoot('a11');
    const rootB = mkRoot('b11');
    mkdirSync(join(rootB, '.qqbot'), { recursive: true });
    writeFileSync(
      contextlessFileOf(rootB),
      JSON.stringify({ kb11: { enabled: true, window: 5 } }),
      'utf8',
    );

    initContextlessStore(rootA);
    initContextlessStore(rootB);            // ← 冷启动，之后再没写过 B

    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(
      contextlessFileOf(rootB),
      JSON.stringify({ kb11: { enabled: false, window: 9 } }),
      'utf8',
    );

    // 这次只写 A。修复前 `initContextlessStore` 漏设 `loaded = true` ⇒ 这里的 load() 会
    // 全量重读（`applyRaw` 见 key 已存在就跳过，保留旧值）并在末尾 `rememberMtimes()`
    // 把 B 的新指纹登记成"已是最新" ⇒ 下一次 init(B) 短路 ⇒ 永久读到过期的 enabled:true。
    setContextlessIn(rootA, 'ka11', { enabled: true });

    initContextlessStore(rootB);
    expect(getContextless('kb11').enabled).toBe(false);
  });
});
