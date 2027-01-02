import { describe, expect, it } from 'vitest';
import {
  PASSIVE_REPLY_WINDOW_MS,
  PassiveMsgIdGuard,
  isMsgIdRejectedError,
} from './passive-msgid.js';

describe('PassiveMsgIdGuard', () => {
  it('显式 msgId 在 60 分钟内且未拉黑时原样保留，超过 60 分钟后自动剥离转主动', () => {
    let now = 1_700_000_000_000;
    const guard = new PassiveMsgIdGuard({ now: () => now });
    guard.observeInbound('group', 'g1', 'm1', now);

    const ok = guard.resolveTarget({ scope: 'group', targetId: 'g1', msgId: 'm1' });
    expect(ok.msgId).toBe('m1');

    now += PASSIVE_REPLY_WINDOW_MS + 1;
    const expired = guard.resolveTarget({ scope: 'group', targetId: 'g1', msgId: 'm1' });
    expect(expired.msgId).toBeUndefined();
  });

  it('被平台明确拒绝的 msgId 立即拉黑，后续同批消息不再复用，若有更新鲜锚点可借用', () => {
    let now = 1_700_000_000_000;
    const guard = new PassiveMsgIdGuard({ now: () => now });
    guard.observeInbound('group', 'g1', 'm1', now);

    const rejected = guard.noteSendError('m1', new Error('HTTP 400: msg_id expired (code 40034005)'));
    expect(rejected).toBe(true);
    expect(guard.isUsable('m1')).toBe(false);

    // 没有更新鲜消息时直接剥离转主动
    const stripped = guard.resolveTarget({ scope: 'group', targetId: 'g1', msgId: 'm1' }, { allowBorrow: true });
    expect(stripped.msgId).toBeUndefined();

    // 收到更新鲜入站消息后可自动借用新锚点
    now += 5_000;
    guard.observeInbound('group', 'g1', 'm2', now);
    const borrowed = guard.resolveTarget({ scope: 'group', targetId: 'g1', msgId: 'm1' }, { allowBorrow: true });
    expect(borrowed.msgId).toBe('m2');
  });

  it('纯主动目标允许借用 60 分钟内最新有效入站 msgId，并在达到借用上限后退回主动', () => {
    const now = 1_700_000_000_000;
    const guard = new PassiveMsgIdGuard({ now: () => now, maxBorrowUses: 2 });
    guard.observeInbound('c2c', 'u1', 'm-c2c', now);

    const t1 = guard.resolveTarget({ scope: 'c2c', targetId: 'u1' }, { allowBorrow: true });
    const t2 = guard.resolveTarget({ scope: 'c2c', targetId: 'u1' }, { allowBorrow: true });
    const t3 = guard.resolveTarget({ scope: 'c2c', targetId: 'u1' }, { allowBorrow: true });
    expect(t1.msgId).toBe('m-c2c');
    expect(t2.msgId).toBe('m-c2c');
    expect(t3.msgId).toBeUndefined();
  });

  it('带 eventId 的交互回执目标不会被借用的 msgId 覆盖', () => {
    const now = 1_700_000_000_000;
    const guard = new PassiveMsgIdGuard({ now: () => now });
    guard.observeInbound('group', 'g1', 'm1', now);
    const res = guard.resolveTarget({ scope: 'group', targetId: 'g1', eventId: 'ev1' }, { allowBorrow: true });
    expect(res.eventId).toBe('ev1');
    expect(res.msgId).toBeUndefined();
  });

  it('isMsgIdRejectedError 仅命中明确 msg_id / 被动超限错误，不误杀内容审核或网络错', () => {
    expect(isMsgIdRejectedError(new Error('HTTP 400: msg_id is expired'))).toBe(true);
    expect(isMsgIdRejectedError(new Error('code 304023: 被动回复次数超限'))).toBe(true);
    expect(isMsgIdRejectedError(new Error('content audit rejected'))).toBe(false);
    expect(isMsgIdRejectedError(new Error('ETIMEDOUT socket hang up'))).toBe(false);
  });
});
