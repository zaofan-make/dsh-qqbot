/**
 * issue #120 回归：`model-prefs.json` 的 `effort` 必须**跨重启**存活。
 *
 * 之前的两个断点（都在 `PrefsStore`）：
 *   ① `load()` 只把 provider/model 放进内存 ⇒ 重启后该条 = "缺档"，`withEffort` 又补一个
 *      （deepseek 无 medium ⇒ 落到 low），表现为"每次重启都回到最低档"；
 *   ② 任意一次写盘用内存条目覆盖磁盘同 key ⇒ 文件里的 `effort` 被**永久抹掉**
 *      （手工补回文件也保不住，因为内存里根本没有它）。
 *
 * 这里钉的是**持久化契约**，不是实现细节：
 *   · 磁盘上写了什么，重启后内存里就得有什么（effort 不丢）；
 *   · 一次无关写盘不能改动别的会话的条目；
 *   · 但"本进程显式清空档位"必须压住磁盘旧值（不能反向复活）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrefsStore } from './prefs-store.js';

const PEER = 'qqbot:app1:group:g1';
const KEY = `${PEER}@sid1`;

let dir = '';
let file = '';

function freshStoreWith(
  overrides: Record<string, unknown>,
  sessionIds: Record<string, string> = { [PEER]: 'sid1' },
  sessionCfg: Record<string, unknown> = {},
) {
  dir = mkdtempSync(join(tmpdir(), 'qbprefs-'));
  file = join(dir, 'model-prefs.json');
  writeFileSync(file, JSON.stringify({ overrides, sessionIds, sessionCfg }, null, 2), 'utf8');
  return new PrefsStore(undefined, dir);
}

function readFile(): { overrides: Record<string, { provider?: string; model?: string; effort?: string; effortCleared?: boolean }> } {
  return JSON.parse(readFileSync(file, 'utf8'));
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
  file = '';
});

describe('load — 重启后 effort 必须还在（断点①）', () => {
  it('磁盘写了 effort=high ⇒ 新实例读出来仍是 high', () => {
    const store = freshStoreWith({ [KEY]: { provider: 'p', model: 'm', effort: 'high' } });
    expect(store.getOverride(KEY)).toEqual({ provider: 'p', model: 'm', effort: 'high' });
  });

  it('effort 缺失 / 空串 / 非字符串 ⇒ 不带脏值，也不崩', () => {
    const store = freshStoreWith({
      [`${PEER}@none`]: { provider: 'p', model: 'm' },
      [`${PEER}@empty`]: { provider: 'p', model: 'm', effort: '' },
      [`${PEER}@blank`]: { provider: 'p', model: 'm', effort: '   ' },
      [`${PEER}@num`]: { provider: 'p', model: 'm', effort: 42 },
      [`${PEER}@null`]: { provider: 'p', model: 'm', effort: null },
    });
    for (const sid of ['none', 'empty', 'blank', 'num', 'null']) {
      expect(store.getOverride(`${PEER}@${sid}`)).toEqual({ provider: 'p', model: 'm' });
    }
  });

  it('缺 provider/model 的坏条目照样跳过（老行为不能变）', () => {
    const store = freshStoreWith({ [`${PEER}@bad`]: { effort: 'high' } });
    expect(store.getOverride(`${PEER}@bad`)).toBeUndefined();
  });

  it('effortCleared 是运行时判断，**绝不**从磁盘恢复', () => {
    const store = freshStoreWith({ [KEY]: { provider: 'p', model: 'm', effortCleared: true } });
    expect(store.getOverride(KEY)?.effortCleared).toBeUndefined();
  });
});

describe('mergeDisk — 一次无关写盘不能抹掉 effort（断点②）', () => {
  it('记录别的会话 sessionId ⇒ 这条 override 的 effort 仍在文件里', () => {
    const store = freshStoreWith({ [KEY]: { provider: 'p', model: 'm', effort: 'high' } });
    store.setSessionId('qqbot:app1:group:g2', 'sid2');
    expect(readFile().overrides[KEY]).toEqual({ provider: 'p', model: 'm', effort: 'high' });
  });

  it('磁盘独有的条目（别的写者）整条保留，包含 effort', () => {
    // ⚠️ 必须先构造 store、**再**往文件里加条目（CodeRabbit 2026-12-03 · Nitpick）：
    //    构造前就写进文件的话，`load()` 会把它放进内存，走的不是 mergeOverrides 的
    //    "磁盘独有"分支 —— 删掉那个分支测试照样绿。
    const store = freshStoreWith({}, {});
    const cur = JSON.parse(readFileSync(file, 'utf8')) as { overrides?: Record<string, unknown> };
    cur.overrides = { [`${PEER}@other`]: { provider: 'p2', model: 'm2', effort: 'max' } };
    writeFileSync(file, JSON.stringify(cur, null, 2), 'utf8');

    store.setSessionId('qqbot:app1:group:g2', 'sid2');   // 触发一次无关写盘
    expect(readFile().overrides[`${PEER}@other`]).toEqual({ provider: 'p2', model: 'm2', effort: 'max' });
  });

  it('本进程没写过、内存缺 effort ⇒ 写盘时从磁盘补回（手工改文件不被立刻抹掉）', () => {
    const store = freshStoreWith({ [KEY]: { provider: 'p', model: 'm', effort: 'high' } });
    // 模拟"另一个进程刚补上档位"：内存对象里的 effort 被清掉，但写的不是这个 key
    (store.getOverride(KEY) as { effort?: string }).effort = undefined;
    store.setSessionId('qqbot:app1:group:g2', 'sid2');
    expect(readFile().overrides[KEY].effort).toBe('high');
  });

  it('本进程显式清空档位 ⇒ 磁盘旧值不许复活', () => {
    const store = freshStoreWith({ [KEY]: { provider: 'p', model: 'm', effort: 'high' } });
    store.setOverride(KEY, { provider: 'p', model: 'm' });   // 用户明确不要档位
    expect(readFile().overrides[KEY]).toEqual({ provider: 'p', model: 'm' });
  });

  it('本进程显式设置档位 ⇒ 落盘', () => {
    const store = freshStoreWith({});
    store.setOverride(KEY, { provider: 'p', model: 'm', effort: 'max' });
    expect(readFile().overrides[KEY]).toEqual({ provider: 'p', model: 'm', effort: 'max' });
  });

  it('磁盘里的 effort 是空白 ⇒ 写盘不会把它复活；同文件里合法的 high 照旧', () => {
    // CodeRabbit 2026-12-03 · Minor：`load()` 会去掉空白值，但"从磁盘补 effort"
    // 那条分支的原实现用真值判断 ⇒ `'   '` 会被原样写回文件。
    const store = freshStoreWith({
      [KEY]: { provider: 'p', model: 'm', effort: '   ' },
      [`${PEER}@good`]: { provider: 'p', model: 'm', effort: 'high' },
    }, {});
    expect(store.getOverride(KEY)?.effort).toBeUndefined();       // load 已按无档位处理
    store.setSessionId('qqbot:app1:group:g2', 'sid2');
    expect(readFile().overrides[KEY]).toEqual({ provider: 'p', model: 'm' });
    expect(readFile().overrides[`${PEER}@good`].effort).toBe('high');
  });
});

describe('pruneOrphanOverrides — 孤儿清理行为不变（issue 第 4 点）', () => {
  it('sessionIds 已指向新 sid ⇒ 旧 sid 的 override 被清掉', () => {
    const store = freshStoreWith(
      { [KEY]: { provider: 'p', model: 'm', effort: 'high' } },
      { [PEER]: 'sid-new' },
    );
    store.setSessionId('qqbot:app1:group:g2', 'sid2');   // 触发写盘（内含 prune）
    expect(readFile().overrides[KEY]).toBeUndefined();
  });

  it('没有 sessionIds 记录时**不删**（避免误删兼容路径）', () => {
    const store = freshStoreWith(
      { [KEY]: { provider: 'p', model: 'm', effort: 'high' } },
      {},
    );
    store.setSessionId('qqbot:app1:group:g2', 'sid2');
    expect(readFile().overrides[KEY]).toEqual({ provider: 'p', model: 'm', effort: 'high' });
  });
});

describe('墓碑指纹 — 只压「本进程删掉的那一份」（CodeRabbit 2026-12-03 · Major）', () => {
  it('超限淘汰 k0 之后、别的写者重建 k0 ⇒ 本进程写盘不许吞掉新值', () => {
    // ⚠️ 一次性把 301 条写进文件、再构造 store（load 进内存），然后**一次**写盘触发淘汰。
    //    不要逐条 setSessionId —— 那会写盘 301 次，全量并发跑时直接把 vitest 拖超时。
    const sessionIds: Record<string, string> = {};
    for (let i = 0; i < 301; i += 1) sessionIds[`k${i}`] = `v${i}`;
    const store = freshStoreWith({}, sessionIds);

    store.setSessionId('zzz', 'vvv');                 // 内存 302 条 ⇒ 淘汰最旧的 k0
    expect(readFile().sessionIds.k0).toBeUndefined();

    // 不重建时再来一次无关写盘 ⇒ 仍被压住（淘汰确实生效，不是文件自己长回去）
    store.setSessionId('zzz2', 'vvv2');
    expect(readFile().sessionIds.k0).toBeUndefined();

    // 另一个写者随后把 k0 重建为新值
    const cur = JSON.parse(readFileSync(file, 'utf8')) as { sessionIds: Record<string, string> };
    cur.sessionIds.k0 = 'rebuilt';
    writeFileSync(file, JSON.stringify(cur, null, 2), 'utf8');

    // 本进程一次无关写盘 ⇒ 新值必须保留（拿裸 key 当墓碑就会在这里丢掉）
    store.setSessionId('zzz3', 'vvv3');
    expect(readFile().sessionIds.k0).toBe('rebuilt');
  });

  it('显式 clearSessionId 之后别的写者重建 ⇒ 同样保留新值', () => {
    const store = freshStoreWith({}, { k1: 'v1' });
    store.clearSessionId('k1');
    expect(readFile().sessionIds.k1).toBeUndefined();

    const cur = JSON.parse(readFileSync(file, 'utf8')) as { sessionIds: Record<string, string> };
    cur.sessionIds.k1 = 'v2';
    writeFileSync(file, JSON.stringify(cur, null, 2), 'utf8');

    store.setSessionId('k9', 'v9');
    expect(readFile().sessionIds.k1).toBe('v2');
  });

  it('sessionCfg 的墓碑要和磁盘**同形**（undefined 字段不参与指纹）', () => {
    // CodeRabbit 2026-12-03：磁盘是 `{cwd}`，`load()` 生成的是 `{cwd, preset:undefined}`。
    // 指纹若把 undefined 也序列化，墓碑（含 preset）永远对不上磁盘（不含 preset）⇒
    // 删除被当成"别人重建"，磁盘旧配置被保留下来，清除不生效。
    const store = freshStoreWith({}, {}, { k: { cwd: '/x' } });
    expect(store.getSessionCfg('k')).toEqual({ cwd: '/x', preset: undefined });
    store.clearSessionCfg('k');
    expect(readFile().sessionCfg?.k).toBeUndefined();
  });

  it('磁盘 effort 是空白时，clearOverride 的删除要能持久化', () => {
    // CodeRabbit 2026-12-03：内存条目没有 effort（load 已 trim 掉），墓碑指纹不含该字段；
    // 磁盘原值仍带 `"   "` ⇒ 指纹不同 ⇒ 被当成"别人重建"而保留，重启后条目复活。
    const store = freshStoreWith({ [KEY]: { provider: 'p', model: 'm', effort: '   ' } });
    expect(store.clearOverride(KEY)).toBe(true);
    expect(readFile().overrides[KEY]).toBeUndefined();
  });

  it('setOverride 收到空白 effort ⇒ 落盘时不带该字段', () => {
    const store = freshStoreWith({});
    store.setOverride(KEY, { provider: 'p', model: 'm', effort: '   ' });
    expect(readFile().overrides[KEY]).toEqual({ provider: 'p', model: 'm' });
  });
});

describe('热路径写盘防重（同值短路不重写 model-prefs.json）', () => {
  it('磁盘未变时 setSessionId / setSessionCfg / setSessionPreset 写入相同值不触发重写；其他写者改盘后允许写回', () => {
    dir = mkdtempSync(join(tmpdir(), 'qbprefs-'));
    file = join(dir, 'model-prefs.json');
    writeFileSync(file, JSON.stringify({
      overrides: {},
      sessionIds: { [PEER]: 'sid1' },
      sessionCfg: { [PEER]: { cwd: '/w1', preset: 'p1' } },
      sessionPresets: { [PEER]: 'p1' },
    }, null, 2), 'utf8');
    const oldTime = new Date(2020, 0, 1);
    utimesSync(file, oldTime, oldTime);
    const beforeMtime = statSync(file).mtimeMs;

    const store = new PrefsStore(undefined, dir);
    store.setSessionId(PEER, 'sid1');
    store.setSessionCfg(PEER, { cwd: '/w1', preset: 'p1' });
    store.setSessionPreset(PEER, 'p1');
    expect(statSync(file).mtimeMs).toBe(beforeMtime);

    // 另一个写者把磁盘改成了 p2 ⇒ 本实例再显式设 p1 绝不误短路，必须写回 p1
    const other = new PrefsStore(undefined, dir);
    other.setSessionPreset(PEER, 'p2');
    expect((JSON.parse(readFileSync(file, 'utf8')) as { sessionPresets: Record<string, string> }).sessionPresets[PEER]).toBe('p2');

    store.setSessionPreset(PEER, 'p1');
    expect((JSON.parse(readFileSync(file, 'utf8')) as { sessionPresets: Record<string, string> }).sessionPresets[PEER]).toBe('p1');
  });

  it('pendingPresets 多实例写者隔离：另一实例的无关写入绝不复活已被消费/清除的预约', () => {
    dir = mkdtempSync(join(tmpdir(), 'qbprefs-pend-'));
    file = join(dir, 'model-prefs.json');
    const instA = new PrefsStore(undefined, dir);
    expect(instA.setPendingPreset(PEER, 'whale')).toBe(true);

    // 实例 B 在清除前加载了包含 whale 的旧快照
    const instB = new PrefsStore(undefined, dir);
    expect(instB.getPendingPreset(PEER)).toBe('whale');

    // 实例 A 消费并清除预约
    expect(instA.clearPendingPreset(PEER)).toBe(true);
    expect((JSON.parse(readFileSync(file, 'utf8')) as { pendingPresets?: Record<string, string> }).pendingPresets).toBeUndefined();

    // 实例 B 仅调用无关的 setSessionId，绝不能把旧快照里的 whale 重新写回磁盘
    instB.setSessionId('qqbot:other:group:g2', 'sid-other');
    expect((JSON.parse(readFileSync(file, 'utf8')) as { pendingPresets?: Record<string, string> }).pendingPresets).toBeUndefined();
  });

  it('超过 1000 条淘汰产生 >600 墓碑时，本次 mergeDisk 仍完整过滤旧记录不复活', () => {
    const sessionIds: Record<string, string> = {};
    for (let i = 0; i < 1001; i += 1) sessionIds[`k${i}`] = `v${i}`;
    const store = freshStoreWith({}, sessionIds);
    store.setSessionId('k_new', 'v_new');
    const diskIds = (JSON.parse(readFileSync(file, 'utf8')) as { sessionIds: Record<string, string> }).sessionIds;
    expect(Object.keys(diskIds).length).toBeLessThanOrEqual(300);
    expect(diskIds.k0).toBeUndefined();
    expect(diskIds.k_new).toBe('v_new');
  });
});
