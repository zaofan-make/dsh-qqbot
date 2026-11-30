/**
 * `wakeOriginOf()` 的回归（2026-11-30，审查 B3：这个判据原本 0 覆盖）。
 *
 * 它决定 `WakeContext.origin`，而 `origin` 决定「这一段能不能代表本回合现场」——
 * 判错的后果是**定时任务按路人闲聊被降权**（A4 那条真 bug）。
 *
 * 两个判据的顺序是**有讲究**的：scheduled 也满足"没有 message_id"，
 * 先认 message_id 就永远判不出定时任务。这里专门锁这个顺序。
 */
import { describe, expect, it } from 'vitest';
import { wakeOriginOf } from './inbound.js';

describe('wakeOriginOf', () => {
  it('真人消息：有 messageId ⇒ message', () => {
    expect(wakeOriginOf({ messageId: 'MSG-1' }, {})).toBe('message');
  });

  it('★ 定时任务：带 scheduled-task 标记 ⇒ scheduled（哪怕没有 messageId）', () => {
    expect(wakeOriginOf({ messageId: '' }, { qqInboundForceWakeReason: 'scheduled-task' })).toBe('scheduled');
  });

  it('★ 顺序锁定：定时任务**没有** messageId 时也必须判 scheduled（先认 reason）', () => {
    // 这一条才是真正锁顺序的：抹掉顺序（先判 messageId）它会变成 synthetic ⇒ 变红。
    // （审查 2026-11-30 指出：另一条"有 messageId"的输入在顺序调换后仍判 scheduled，
    //   因为它压根不进 synthetic 分支 —— 那种断言测不出顺序。）
    expect(wakeOriginOf({ messageId: '' }, { qqInboundForceWakeReason: 'scheduled-task' })).toBe('scheduled');
  });

  it('防御性：定时任务即便带了 messageId，也仍判 scheduled', () => {
    // 现状确实如此（先认 reason），但**这条测不出顺序** —— 顺序调换后它依然绿。
    // 保留它是因为将来若有人改成"两个都看"，它能逮住。
    expect(wakeOriginOf({ messageId: 'MSG-X' }, { qqInboundForceWakeReason: 'scheduled-task' })).toBe('scheduled');
  });

  it('别的 forceWake 原因（比如"求助关键词"）不算定时 ⇒ 仍按消息判', () => {
    expect(wakeOriginOf({ messageId: 'MSG-1' }, { qqInboundForceWakeReason: '求助关键词' })).toBe('message');
  });

  it('插件合成：没有 messageId 且没有 scheduled 标记 ⇒ synthetic', () => {
    expect(wakeOriginOf({ messageId: '' }, {})).toBe('synthetic');
    expect(wakeOriginOf({}, {})).toBe('synthetic');
    expect(wakeOriginOf({ messageId: undefined }, { mention: { wasMentioned: true } })).toBe('synthetic');
  });

  it('state 整个缺失/异常 ⇒ 退回 message（不抛）', () => {
    expect(wakeOriginOf({ messageId: 'MSG-1' }, undefined)).toBe('message');
    expect(wakeOriginOf({ messageId: 'MSG-1' }, null as never)).toBe('message');
  });
});
