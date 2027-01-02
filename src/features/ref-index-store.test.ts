import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PersistentRefIndexStore } from './ref-index-store.js';

const dirs: string[] = [];
function makeTempFile(name = 'ref-index.json'): string {
  const d = mkdtempSync(join(tmpdir(), 'dsh-refidx-'));
  dirs.push(d);
  return join(d, name);
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('PersistentRefIndexStore', () => {
  it('记录机器人出站 ext_info.ref_idx，跨重启仍可通过 ref_idx 与 messageId 反查', () => {
    const fp = makeTempFile();
    const s1 = new PersistentRefIndexStore({ filePath: fp, debounceMs: 0 });

    const ok = s1.recordOutgoing({
      resp: {
        id: 'bot-msg-100',
        timestamp: '2027-01-02T00:00:00.000Z',
        ext_info: { ref_idx: 'REFIDX_ABC123' },
      },
      content: '这是机器人发的消息',
      scope: 'group',
      targetId: 'g1',
      botAppId: 'app-999',
    });
    expect(ok).toBe(true);
    s1.dispose();

    const s2 = new PersistentRefIndexStore({ filePath: fp, debounceMs: 0 });
    const byRef = s2.get('REFIDX_ABC123');
    expect(byRef?.messageId).toBe('bot-msg-100');
    expect(byRef?.content).toBe('这是机器人发的消息');
    expect(byRef?.isBot).toBe(true);

    const byId = s2.findByMessageId('bot-msg-100');
    expect(byId?.messageId).toBe('bot-msg-100');
    s2.dispose();
  });

  it('响应不含 ext_info.ref_idx 时安静返回 false 不写入脏记录', () => {
    const s = new PersistentRefIndexStore({ debounceMs: 0 });
    expect(s.recordOutgoing({ resp: { id: 'm1' }, scope: 'c2c', targetId: 'u1' })).toBe(false);
    expect(s.size).toBe(0);
  });
});
