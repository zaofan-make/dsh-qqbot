/**
 * chat-ledger-name.test.ts — Batch 3.6 验收
 *
 * 钉住两件事：
 *   ① `lookupGroupMemberName` 建索引时**不限量** —— 350 个跨群成员必须全部命中
 *      （旧实现走 `readGroupMembers` 默认的全局 300 截断，冷群成员查不到昵称）
 *   ② 面板下拉用的 `readGroupMembers` 默认仍是 300 条（不被撑爆），但传 0 时给全量
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendGroupMember, groupMembersPath, lookupGroupMemberName, readGroupMembers } from './chat-ledger.js';
import { closeFile } from '../shared/async-append.js';

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), 'chat-ledger-'));
}

/**
 * 台账是异步 WriteStream 写的：断言前必须强制落盘并等一拍
 * （CreateWriteStream 的 open 与 end 都是异步的，closeFile 里 fsync 只在 fd 就绪后有效）。
 */
async function flushFile(dir: string): Promise<void> {
  closeFile(groupMembersPath(dir));
  await new Promise((r) => setTimeout(r, 60));
}

describe('Batch 3.6：群成员昵称索引', () => {
  it('350 个跨群成员全部命中（不再被全局 300 截断）', async () => {
    const dir = freshDir();
    const now = Date.now();
    for (let i = 0; i < 350; i += 1) {
      appendGroupMember(dir, { ts: now + i, gid: `g${i % 5}`, mid: `m${i}`, name: `昵称${i}` });
    }
    await flushFile(dir);
    for (let i = 0; i < 350; i += 1) {
      expect(lookupGroupMemberName(dir, `g${i % 5}`, `m${i}`)).toBe(`昵称${i}`);
    }
  });

  it('readGroupMembers 默认仍只给 300 条，传 0 才给全量', async () => {
    const dir = freshDir();
    const now = Date.now();
    for (let i = 0; i < 350; i += 1) {
      appendGroupMember(dir, { ts: now + i, gid: 'g1', mid: `x${i}`, name: `n${i}` });
    }
    await flushFile(dir);
    expect(readGroupMembers(dir).length).toBe(300);
    expect(readGroupMembers(dir, 'g1', 0).length).toBe(350);
    expect(readGroupMembers(dir, 'g1').length).toBe(300);
  });
});
