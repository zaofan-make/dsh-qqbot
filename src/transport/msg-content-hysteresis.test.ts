/**
 * msg-content-hysteresis.test.ts — Batch 3.2 验收（滞回压缩）
 *
 * 旧行为：`> MAX_LINES(2000)` 就整文件重写 ⇒ 满载后**每条消息都重写 2000+ 行**。
 * 新行为：满 `MAX_LINES + 500` 才压一次；压缩时重建 index。
 *
 * 钉住：
 *   ① 写满 2000 条后继续写到 2500 条，**不触发**全量重写（行数就是 2500）
 *   ② 第 2501 条才压缩回 2000 行
 *   ③ 压缩后 index 不残留被淘汰的键（lookup 旧短号 → undefined）
 *   ④ 压缩后最新那条仍能回查
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookupMsgContent, rememberMsgContent } from './msg-content-cache.js';

const MAX = 2000;
const HYST = 500;

function freshRoot(): string {
  return mkdtempSync(join(tmpdir(), 'msg-content-'));
}

function lineCount(file: string): number {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

describe('Batch 3.2：msg-content-cache 滞回压缩', () => {
  it('2001~2500 条不触发全量重写，第 2501 条才压缩回 2000', () => {
    const root = freshRoot();
    const file = join(root, '.qqbot', 'msg-content.jsonl');
    const peer = 'group:g1';

    for (let i = 0; i < MAX; i += 1) {
      rememberMsgContent(root, peer, `m${i}`, { t: `文本${i}`, k: 'text' });
    }
    expect(lineCount(file)).toBe(MAX);

    // 再写 500 条（第 2001~2500 条）：只 append，不重写
    for (let i = MAX; i < MAX + HYST; i += 1) {
      rememberMsgContent(root, peer, `m${i}`, { t: `文本${i}`, k: 'text' });
    }
    expect(lineCount(file)).toBe(MAX + HYST);

    // 第 2501 条：越过阈值 → 压缩回 2000 行
    rememberMsgContent(root, peer, `m${MAX + HYST}`, { t: '触发压缩', k: 'text' });
    expect(lineCount(file)).toBe(MAX);
  }, 30_000);

  it('压缩后 index 不残留被淘汰的键，最新条目仍可回查', () => {
    const root = freshRoot();
    const peer = 'group:g2';
    for (let i = 0; i < MAX + HYST + 5; i += 1) {
      rememberMsgContent(root, peer, `k${i}`, { t: `v${i}`, k: 'text' });
    }
    // 最早那批已被淘汰（物理删除）
    expect(lookupMsgContent(root, peer, 'k0')).toBeUndefined();
    // 最新那条在
    const last = lookupMsgContent(root, peer, `k${MAX + HYST + 4}`);
    expect(last?.t).toBe(`v${MAX + HYST + 4}`);
  }, 30_000);
});
