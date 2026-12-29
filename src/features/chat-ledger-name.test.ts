/**
 * chat-ledger-name.test.ts — Batch 3.6 验收
 *
 * 钉住两件事：
 *   ① `lookupGroupMemberName` 建索引时**不限量** —— 350 个跨群成员必须全部命中
 *      （旧实现走 `readGroupMembers` 默认的全局 300 截断，冷群成员查不到昵称）
 *   ② 面板下拉用的 `readGroupMembers` 默认仍是 300 条（不被撑爆），但传 0 时给全量
 *
 * ★ 评审 Minor：夹具改用 `writeFileSync` 直接写 JSONL —— 不再依赖异步 WriteStream
 *   的 open/end 时序（原来 `closeFile` + 60ms 延时在慢机器上会 flaky）。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendGroupMember, groupMembersPath, lookupGroupMemberName, readGroupMembers } from './chat-ledger.js';

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), 'chat-ledger-'));
}

/** 直接写 350 行夹具（同步、无时序依赖） */
function writeMembers(dir: string, rows: Array<{ gid: string; mid: string; name?: string }>): void {
  const now = Date.now();
  const text = rows
    .map((r, i) => JSON.stringify({ ts: now + i, gid: r.gid, mid: r.mid, name: r.name }))
    .join('\n');
  writeFileSync(groupMembersPath(dir), text + '\n', 'utf8');
}

describe('Batch 3.6：群成员昵称索引', () => {
  it('350 个跨群成员全部命中（不再被全局 300 截断）', () => {
    const dir = freshDir();
    const rows = Array.from({ length: 350 }, (_, i) => ({
      gid: `g${i % 5}`,
      mid: `m${i}`,
      name: `昵称${i}`,
    }));
    writeMembers(dir, rows);

    for (let i = 0; i < 350; i += 1) {
      expect(lookupGroupMemberName(dir, `g${i % 5}`, `m${i}`)).toBe(`昵称${i}`);
    }
  });

  it('readGroupMembers 默认仍只给 300 条，传 0 才给全量', () => {
    const dir = freshDir();
    const rows = Array.from({ length: 350 }, (_, i) => ({ gid: 'g1', mid: `x${i}`, name: `n${i}` }));
    writeMembers(dir, rows);

    expect(readGroupMembers(dir).length).toBe(300);
    expect(readGroupMembers(dir, 'g1', 0).length).toBe(350);
    expect(readGroupMembers(dir, 'g1').length).toBe(300);
  });

  it('appendGroupMember 增量更新昵称缓存，新成员和改名立即可查', () => {
    const dir = freshDir();
    writeMembers(dir, [{ gid: 'g1', mid: 'u1', name: '旧名' }]);
    expect(lookupGroupMemberName(dir, 'g1', 'u1')).toBe('旧名');

    appendGroupMember(dir, { ts: Date.now(), gid: 'g1', mid: 'u1', name: '新名' });
    appendGroupMember(dir, { ts: Date.now() + 1, gid: 'g1', mid: 'u2', name: '新人' });
    expect(lookupGroupMemberName(dir, 'g1', 'u1')).toBe('新名');
    expect(lookupGroupMemberName(dir, 'g1', 'u2')).toBe('新人');
  });

  it('冷启动顺序（先 append u1 → 刷盘前首次查询 → 再 append u2）不会永久丢失 u1', () => {
    const dir = freshDir();
    appendGroupMember(dir, { ts: Date.now(), gid: 'g1', mid: 'u1', name: '早到君' });
    expect(lookupGroupMemberName(dir, 'g1', 'u1')).toBe('早到君');
    appendGroupMember(dir, { ts: Date.now() + 1, gid: 'g1', mid: 'u2', name: '后到君' });
    expect(lookupGroupMemberName(dir, 'g1', 'u1')).toBe('早到君');
    expect(lookupGroupMemberName(dir, 'g1', 'u2')).toBe('后到君');
  });
});
