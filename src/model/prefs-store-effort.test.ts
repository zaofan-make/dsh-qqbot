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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrefsStore } from './prefs-store.js';

const PEER = 'qqbot:app1:group:g1';
const KEY = `${PEER}@sid1`;

let dir = '';
let file = '';

function freshStoreWith(overrides: Record<string, unknown>, sessionIds: Record<string, string> = { [PEER]: 'sid1' }) {
  dir = mkdtempSync(join(tmpdir(), 'qbprefs-'));
  file = join(dir, 'model-prefs.json');
  writeFileSync(file, JSON.stringify({ overrides, sessionIds }, null, 2), 'utf8');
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
    // ⚠️ sessionIds 留空：否则 `@other` 会被孤儿清理判定成"旧 sid"（那是另一条用例）。
    const store = freshStoreWith({
      [`${PEER}@other`]: { provider: 'p2', model: 'm2', effort: 'max' },
    }, {});
    store.setSessionId('qqbot:app1:group:g2', 'sid2');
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
