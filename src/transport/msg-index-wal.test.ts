/**
 * msg-index-wal.test.ts — Batch 3.2 验收
 *
 * 钉住 WAL 台账的四条底线：
 *   ① 正常登记只 append WAL，不整表重写（refs.json 可暂时不存在）
 *   ② 写完快照、清 WAL 前崩溃 → 重启重放**不重复**（walApplied 幂等检查点）
 *   ③ append 中途被杀留下半行残片 → 下次登记前截断，短号仍可解析
 *   ④ 满 MAX + HYSTERESIS 才压缩（不是每写一行就压）
 *   ⑤ 发送者 s/n 字段保留（USER-GUIDE：「带时间与发送者昵称，可直接打开查」）
 */
import { describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MSG_INDEX_MAX,
  flushMsgIndex,
  msgIndexFile,
  registerMsgIndex,
  resetMsgIndexCache,
  resolveMsgIndex,
} from './msg-index.js';

const SCP = 'group';
const PID = 'g1';

function freshRoot(): string {
  resetMsgIndexCache();
  return mkdtempSync(join(tmpdir(), 'msg-index-'));
}

const fileOf = (root: string): string => msgIndexFile(root, SCP, PID);
const walOf = (root: string): string => fileOf(root).replace(/refs\.json$/, 'refs.wal.jsonl');

describe('Batch 3.2：msg-index WAL 台账', () => {
  it('登记只写 WAL；refs.json 只建空骨架（条目还没压缩进去），短号能查', () => {
    const root = freshRoot();
    const a = registerMsgIndex(root, SCP, PID, 'ROBOT1.0_aaa', { senderId: 'u1', senderName: '小明' });
    const b = registerMsgIndex(root, SCP, PID, 'ROBOT1.0_bbb');
    expect(a).not.toBe('');
    expect(b).not.toBe('');
    // ★ 新会话首次登记就建 refs.json 骨架（USER-GUIDE 承诺「可直接打开查」），
    //   但条目还在 WAL 里，快照 entries 为空。
    const snap = JSON.parse(readFileSync(fileOf(root), 'utf8')) as {
      seq: number; entries: unknown[]; walApplied?: number;
    };
    expect(snap.entries).toHaveLength(0);
    expect(snap.walApplied).toBe(0);
    // WAL 有两行
    expect(readFileSync(walOf(root), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(resolveMsgIndex(root, SCP, PID, a)).toBe('ROBOT1.0_aaa');
  });

  it('发送者 s/n 写进 WAL 并在重放后保留', () => {
    const root = freshRoot();
    const idx = registerMsgIndex(root, SCP, PID, 'ROBOT1.0_meta', { senderId: 'u9', senderName: '哈基米' });
    resetMsgIndexCache();
    expect(resolveMsgIndex(root, SCP, PID, idx)).toBe('ROBOT1.0_meta');
    const raw = readFileSync(walOf(root), 'utf8');
    expect(raw).toContain('"s":"u9"');
    expect(raw).toContain('"n":"哈基米"');
  });

  it('写完 refs.json、清 WAL 前崩溃 → 重放不重复（walApplied 幂等）', () => {
    const root = freshRoot();
    registerMsgIndex(root, SCP, PID, 'ROBOT1.0_x1');
    registerMsgIndex(root, SCP, PID, 'ROBOT1.0_x2');
    flushMsgIndex(root, SCP, PID);
    const snapshot = JSON.parse(readFileSync(fileOf(root), 'utf8')) as {
      seq: number; entries: unknown[]; walApplied?: number;
    };
    expect(snapshot.walApplied).toBe(2);
    expect(snapshot.entries).toHaveLength(2);
    // 模拟：快照写完、WAL 还没来得及清就崩了 → 把 WAL 还原成清空前的内容
    const walLines = readFileSync(walOf(root), 'utf8');
    expect(walLines.trim()).toBe('');           // flush 已清空
    writeFileSync(walOf(root), // 手工造回两条已合并过的行（w ≤ walApplied）
      '{"w":1,"i":"old1","id":"ROBOT1.0_x1","t":"2026-12-09T00:00:00Z"}\n'
      + '{"w":2,"i":"old2","id":"ROBOT1.0_x2","t":"2026-12-09T00:00:00Z"}\n', 'utf8');
    resetMsgIndexCache();
    // 重放会跳过 w ≤ walApplied 的行 → 不重复
    flushMsgIndex(root, SCP, PID);
    const after = JSON.parse(readFileSync(fileOf(root), 'utf8')) as { entries: unknown[] };
    expect(after.entries).toHaveLength(2);
  });

  it('append 中途留下半行残片 → 下次登记截断它，新旧短号都能解析', () => {
    const root = freshRoot();
    const a = registerMsgIndex(root, SCP, PID, 'ROBOT1.0_h1');
    const b = registerMsgIndex(root, SCP, PID, 'ROBOT1.0_h2');
    // 注入一条**没有换行符**的残片（模拟 append 中途被杀）
    appendFileSync(walOf(root), '{"w":99,"i":"bad","id":"ROBOT1.0_half', 'utf8');
    resetMsgIndexCache();

    // 下一次登记：应先截断残片再 append
    const c = registerMsgIndex(root, SCP, PID, 'ROBOT1.0_h3');
    resetMsgIndexCache();

    expect(resolveMsgIndex(root, SCP, PID, a)).toBe('ROBOT1.0_h1');
    expect(resolveMsgIndex(root, SCP, PID, b)).toBe('ROBOT1.0_h2');
    expect(resolveMsgIndex(root, SCP, PID, c)).toBe('ROBOT1.0_h3');
    // 残片那行没被当成合法记录
    expect(resolveMsgIndex(root, SCP, PID, 'bad')).toBeUndefined();
  });

  it('满 MAX + 500 才压缩；压缩后 entries ≤ MAX 且最新短号可查', () => {
    const root = freshRoot();
    let last = '';
    let lastId = '';
    for (let i = 0; i < MSG_INDEX_MAX + 600; i += 1) {
      lastId = `ROBOT1.0_n${i}`;
      last = registerMsgIndex(root, SCP, PID, lastId);
    }
    // 已经越过阈值 → 压缩过至少一次，快照存在
    expect(readFileSync(fileOf(root), 'utf8').length).toBeGreaterThan(0);
    const snap = JSON.parse(readFileSync(fileOf(root), 'utf8')) as { entries: unknown[] };
    expect(snap.entries.length).toBeLessThanOrEqual(MSG_INDEX_MAX);

    // 最新那条（压缩后保留在尾部）仍可解析
    resetMsgIndexCache();
    expect(resolveMsgIndex(root, SCP, PID, last)).toBe(lastId);
  }, 30_000);
});
