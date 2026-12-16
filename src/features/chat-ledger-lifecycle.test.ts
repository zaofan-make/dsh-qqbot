import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  aggregateKnownChats,
  appendGroupMember,
  appendLedger,
  compactLedgerLines,
  getChatDeliveryStatus,
  readGroupMembers,
  readLedger,
  removeGroupMember,
  removeGroupMemberAsync,
} from './chat-ledger.js';
import {
  handleFriendAddEvent,
  handleFriendDelEvent,
  handleGroupBotProactiveMsgChangeEvent,
  handleGroupMemberAddEvent,
  handleGroupMemberRemoveEvent,
} from './group-hub.js';
import * as asyncAppend from '../shared/async-append.js';
import { closeFileAsync } from '../shared/async-append.js';

describe('chat-ledger lifecycle & compaction', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      await closeFileAsync(join(d, 'known-chats.jsonl'));
      await closeFileAsync(join(d, 'group-members.jsonl'));
      try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('退群/重入群、拒收/开启主动、普通消息与 unionGroupId 聚合语义正确', () => {
    const t0 = 1_700_000_000_000;
    const aggregated = aggregateKnownChats([
      { ts: t0, scope: 'group', id: 'G1', name: 'Alice', unionGroupId: 'UG_1' },
      { ts: t0 + 100, scope: 'group', id: 'G1', rejectAt: t0 + 100, rejectReason: 'GROUP_MSG_REJECT' },
      // 普通消息不清除 rejectAt（用户可以关主动消息但继续被动聊天）
      { ts: t0 + 200, scope: 'group', id: 'G1', name: 'Bob' },
      // 退群同时保留原 name 与 unionGroupId
      { ts: t0 + 300, scope: 'group', id: 'G1', leftAt: t0 + 300 },
    ]);
    expect(aggregated).toHaveLength(1);
    expect(aggregated[0]?.name).toBe('Bob');
    expect(aggregated[0]?.unionGroupId).toBe('UG_1');
    expect(aggregated[0]?.rejectAt).toBe(t0 + 100);
    expect(aggregated[0]?.leftAt).toBe(t0 + 300);

    // 重新入群 + 重新开启主动
    const recovered = aggregateKnownChats([
      { ts: t0, scope: 'group', id: 'G1', name: 'Alice', unionGroupId: 'UG_1' },
      { ts: t0 + 100, scope: 'group', id: 'G1', leftAt: t0 + 100 },
      { ts: t0 + 200, scope: 'group', id: 'G1', rejectAt: t0 + 200 },
      { ts: t0 + 300, scope: 'group', id: 'G1', leftCleared: true },
      { ts: t0 + 400, scope: 'group', id: 'G1', rejectCleared: true },
    ]);
    expect(recovered[0]?.leftAt).toBeUndefined();
    expect(recovered[0]?.rejectAt).toBeUndefined();
    expect(recovered[0]?.name).toBe('Alice');
    expect(recovered[0]?.unionGroupId).toBe('UG_1');
  });

  it('compactLedgerLines 压缩时保留昵称、unionGroupId、头像和退群/拒收状态', () => {
    const t0 = 1_700_000_000_000;
    const chatRaw = [
      JSON.stringify({ ts: t0, scope: 'group', id: 'G1', name: 'Alice', unionGroupId: 'UG_1' }),
      JSON.stringify({ ts: t0 + 10, scope: 'group', id: 'G1', rejectAt: t0 + 10, rejectReason: 'GROUP_MSG_REJECT' }),
      JSON.stringify({ ts: t0 + 20, scope: 'group', id: 'G1', leftAt: t0 + 20 }),
    ].join('\n') + '\n';

    const compacted = compactLedgerLines(chatRaw);
    const lines = compacted.trim().split('\n').map((s) => JSON.parse(s) as Record<string, unknown>);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      ts: t0 + 20,
      scope: 'group',
      id: 'G1',
      name: 'Alice',
      unionGroupId: 'UG_1',
      rejectAt: t0 + 10,
      rejectReason: 'GROUP_MSG_REJECT',
      leftAt: t0 + 20,
    });

    const memberRaw = [
      JSON.stringify({ ts: t0, gid: 'G1', mid: 'M1', name: 'Alice', avatar: 'https://a.png' }),
      JSON.stringify({ ts: t0 + 50, gid: 'G1', mid: 'M1', name: 'Alice2' }),
    ].join('\n') + '\n';
    const compactedMem = compactLedgerLines(memberRaw);
    const memLines = compactedMem.trim().split('\n').map((s) => JSON.parse(s) as Record<string, unknown>);
    expect(memLines).toHaveLength(1);
    expect(memLines[0]).toMatchObject({
      ts: t0 + 50,
      gid: 'G1',
      mid: 'M1',
      name: 'Alice2',
      avatar: 'https://a.png',
    });
  });

  it('磁盘读写：avatar / removeGroupMember / getChatDeliveryStatus', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-ledger-lc-'));
    dirs.push(dir);
    const t0 = 1_700_000_000_000;

    appendGroupMember(dir, { ts: t0, gid: 'G1', mid: 'M1', name: 'Alice', avatar: 'https://a.png' });
    appendGroupMember(dir, { ts: t0 + 1, gid: 'G1', mid: 'M2', name: 'Bob' });
    await closeFileAsync(join(dir, 'group-members.jsonl'));

    const m1 = readGroupMembers(dir, 'G1');
    expect(m1.find((x) => x.mid === 'M1')?.avatar).toBe('https://a.png');

    removeGroupMember(dir, 'G1', 'M1');
    const m2 = readGroupMembers(dir, 'G1');
    expect(m2.map((x) => x.mid)).toEqual(['M2']);

    appendLedger(dir, { ts: t0, scope: 'group', id: 'G9', unionGroupId: 'UG_9', leftAt: t0 });
    await closeFileAsync(join(dir, 'known-chats.jsonl'));
    expect(readLedger(dir)).toHaveLength(1);
    expect(getChatDeliveryStatus(dir, 'group', 'G9')).toEqual({
      leftAt: t0,
      unionGroupId: 'UG_9',
    });
  });

  it('appendLedger 尚未刷盘时，getChatDeliveryStatus 立即反映最新拒收/恢复/退群状态', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-ledger-pending-'));
    dirs.push(dir);
    const t0 = Date.now();

    // 不调 closeFileAsync：验证内存待写覆盖层立即可见
    appendLedger(dir, { ts: t0, scope: 'group', id: 'G_PEND', rejectAt: t0, rejectReason: 'GROUP_MSG_REJECT' });
    expect(getChatDeliveryStatus(dir, 'group', 'G_PEND').rejectAt).toBe(t0);

    appendLedger(dir, { ts: t0 + 1, scope: 'group', id: 'G_PEND', rejectCleared: true });
    expect(getChatDeliveryStatus(dir, 'group', 'G_PEND').rejectAt).toBeUndefined();

    appendLedger(dir, { ts: t0 + 2, scope: 'c2c', id: 'U_PEND', leftAt: t0 + 2 });
    expect(getChatDeliveryStatus(dir, 'c2c', 'U_PEND').leftAt).toBe(t0 + 2);

    appendLedger(dir, { ts: t0 + 3, scope: 'c2c', id: 'U_PEND', leftCleared: true });
    expect(getChatDeliveryStatus(dir, 'c2c', 'U_PEND').leftAt).toBeUndefined();
  });

  it('removeGroupMemberAsync 等待未刷盘追加后再删除，且不丢失并发成员', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-ledger-rm-async-'));
    dirs.push(dir);
    const t0 = Date.now();

    // 不先 closeFileAsync，直接调 removeGroupMemberAsync
    appendGroupMember(dir, { ts: t0, gid: 'G1', mid: 'M_DEL', name: 'Leaving' });
    appendGroupMember(dir, { ts: t0 + 1, gid: 'G1', mid: 'M_KEEP', name: 'Staying' });
    const confirmed = await removeGroupMemberAsync(dir, 'G1', 'M_DEL');
    expect(confirmed).toBe(true);

    const members = readGroupMembers(dir, 'G1');
    expect(members.map((m) => m.mid)).toEqual(['M_KEEP']);

    // 删除已入队并暂停在 closeFileAsync 期间，成员重新入群使旧代次失效 → 释放后必须保留新入群记录
    let valid = true;
    appendGroupMember(dir, { ts: t0 + 2, gid: 'G1', mid: 'M_REJOIN', name: 'OldRecord' });
    await closeFileAsync(join(dir, 'group-members.jsonl'));
    let releaseClose!: (ok: boolean) => void;
    let closeEntered = false;
    const realClose = asyncAppend.closeFileAsync;
    const spy = vi.spyOn(asyncAppend, 'closeFileAsync').mockImplementationOnce(async (fp: string) => {
      closeEntered = true;
      await realClose(fp);
      return await new Promise<boolean>((r) => { releaseClose = r; });
    });
    const rmPromise = removeGroupMemberAsync(dir, 'G1', 'M_REJOIN', { isStillValid: () => valid });
    await vi.waitFor(() => expect(closeEntered).toBe(true));
    // 删除已入队暂停中：成员重新入群，推进代次并追加新记录
    valid = false;
    appendGroupMember(dir, { ts: t0 + 3, gid: 'G1', mid: 'M_REJOIN', name: 'BackAgain' });
    releaseClose(true);
    await rmPromise;
    spy.mockRestore();
    await closeFileAsync(join(dir, 'group-members.jsonl'));
    expect(readGroupMembers(dir, 'G1').find((m) => m.mid === 'M_REJOIN')?.name).toBe('BackAgain');
  });

  it('group-hub 生命周期：自定义 sticker.dataDir + FRIEND_DEL/FRIEND_ADD + GROUP_BOT_PROACTIVE_MSG_CHANGE + 并发退群防复活', async () => {
    const customDir = mkdtempSync(join(tmpdir(), 'qqbot-custom-sticker-'));
    dirs.push(customDir);
    const cfg = {
      cwd: join(customDir, 'ignored-cwd'),
      sticker: { dataDir: customDir },
    } as never;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

    // 1. FRIEND_DEL → FRIEND_ADD（写入 customDir，立即生效）
    await handleFriendDelEvent({ openid: 'U_FRIEND' }, { config: cfg, logger });
    expect(getChatDeliveryStatus(customDir, 'c2c', 'U_FRIEND').leftAt).toBeTypeOf('number');
    await handleFriendAddEvent({ openid: 'U_FRIEND' }, { config: cfg, logger });
    expect(getChatDeliveryStatus(customDir, 'c2c', 'U_FRIEND').leftAt).toBeUndefined();

    // 2. GROUP_BOT_PROACTIVE_MSG_CHANGE（2026-12-11 新事件）
    const fakeManager = { groupAdmin: undefined, mediaApi: undefined } as never;
    await handleGroupBotProactiveMsgChangeEvent(
      { group_openid: 'G_SW', allow_proactive_msg: false },
      { config: cfg, logger, manager: fakeManager },
    );
    expect(getChatDeliveryStatus(customDir, 'group', 'G_SW').rejectAt).toBeTypeOf('number');
    await handleGroupBotProactiveMsgChangeEvent(
      { group_openid: 'G_SW', allow_proactive_msg: true },
      { config: cfg, logger, manager: fakeManager },
    );
    expect(getChatDeliveryStatus(customDir, 'group', 'G_SW').rejectAt).toBeUndefined();

    // 3. 并发入群 getUserInfo 延迟返回时，若期间已退群则不得复活成员
    let resolveUserInfo!: (v: unknown) => void;
    const slowMediaApi = {
      getUserInfo: () => new Promise((r) => { resolveUserInfo = r; }),
    };
    const mgrWithSlowApi = { groupAdmin: undefined, mediaApi: slowMediaApi } as never;
    const addPromise = handleGroupMemberAddEvent(
      { group_openid: 'G_RACE', member_openid: 'M_RACE' },
      { config: cfg, logger, manager: mgrWithSlowApi },
    );
    // 成员立刻退群
    await handleGroupMemberRemoveEvent(
      { group_openid: 'G_RACE', member_openid: 'M_RACE' },
      { config: cfg, logger, manager: mgrWithSlowApi },
    );
    // 旧 getUserInfo 此时才返回
    resolveUserInfo({ ok: true, data: { username: 'Ghost', avatar: 'https://g.png' } });
    await addPromise;
    await closeFileAsync(join(customDir, 'group-members.jsonl'));
    expect(readGroupMembers(customDir, 'G_RACE')).toEqual([]);
  });
});
