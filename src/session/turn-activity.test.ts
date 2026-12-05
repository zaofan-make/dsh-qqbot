/**
 * 「回合进行中」标记的回归测试（2026-12-06 · fork `958c8d3` 移植）。
 *
 * 钉住三件事：
 *   ① 置位必须带时间戳（`turnActiveAt`）—— 否则 `turn/end` 一丢就永久卡死、只能重启；
 *   ② 换代（`resetTurnState`）要把整组「回合内」字段清干净，不能把旧档的"忙"带给新会话；
 *   ③ 超时自愈只看「有没有时间戳 + 超没超阈值」，**没有时间戳的老记录不算卡死**（没有依据不乱清）。
 *
 * 阈值为什么是 20 分钟而不是上游的 5 分钟：本项目回合里可能有长工具（浏览器 / pyenv_install /
 * 子代理 / 长 pwsh），`tool/call` → `tool/result` 之间可能几十分钟。阈值太小会把"正在跑的长回合"
 * 误判成卡死 ⇒ 复位后新消息从 inject(next-step) 变成 followup(next-turn) ⇒ 正在跑那轮看不到插话。
 */
import { describe, expect, it } from 'vitest';
import {
  TURN_STALE_MS, markTurnActive, clearTurnActive, resetTurnState, isTurnStale, healStuckTurn,
} from './turn-activity.js';
import type { SessionRecord } from './types.js';

function makeRec(): SessionRecord {
  return {
    sessionKey: 'group:g1',
    sessionId: 's-1',
    agent: {} as never,
    handle: {} as never,
    replyTarget: { scope: 'group', targetId: 'g1' } as never,
    scope: 'group',
    peerId: 'g1',
    senderId: 'u1',
    lastActivity: 0,
    turnOrigin: 'qq',
    interjectLifted: true,
    interjectSeq: 3,
    turnStartAt: 1,
  };
}

describe('turn-activity（fork 移植）', () => {
  it('① 置位会记时间戳，复位会清掉', () => {
    const r = makeRec();
    markTurnActive(r, 1000);
    expect(r.turnActive).toBe(true);
    expect(r.turnActiveAt).toBe(1000);

    clearTurnActive(r);
    expect(r.turnActive).toBe(false);
    expect(r.turnActiveAt).toBeUndefined();
  });

  it('② 换代要把「回合内」字段全清掉', () => {
    const r = makeRec();
    markTurnActive(r, 1000);
    resetTurnState(r);

    expect(r.turnActive).toBe(false);
    expect(r.turnActiveAt).toBeUndefined();
    expect(r.turnOrigin).toBeUndefined();
    expect(r.interjectLifted).toBe(false);
    expect(r.interjectSeq).toBe(0);
    expect(r.turnStartAt).toBeUndefined();
  });

  it('②b keepOrigin：只清「忙」相关，保留回合来源（给"活回合中途 fork"上保险）', () => {
    const r = makeRec();
    markTurnActive(r, 1000);

    resetTurnState(r, { keepOrigin: true });

    expect(r.turnActive).toBe(false);
    expect(r.turnActiveAt).toBeUndefined();
    expect(r.interjectSeq).toBe(0);
    expect(r.turnOrigin).toBe('qq');       // 保留：新会话/当前回合的"来源"另有地方维护
    expect(r.turnStartAt).toBe(1);         // 保留
  });

  it('③ 卡死判定：无时间戳不算、没超时不算、超了才算', () => {
    const r = makeRec();
    r.turnActive = true;                       // 老记录：只有布尔、没有时间戳
    expect(isTurnStale(r, Date.now(), 1000)).toBe(false);

    markTurnActive(r, 10_000);
    expect(isTurnStale(r, 10_500, 1000)).toBe(false);
    expect(isTurnStale(r, 12_000, 1000)).toBe(true);

    clearTurnActive(r);
    expect(isTurnStale(r, 999_999, 1000)).toBe(false);
  });

  it('④ 自愈：卡死就地复位并留痕（返回 true），没卡死一个字节都不动', () => {
    const r = makeRec();
    markTurnActive(r, 10_000);
    r.turnOrigin = 'qq';
    r.interjectSeq = 2;

    expect(healStuckTurn(r, 10_500, 1000)).toBe(false);
    expect(r.turnActive).toBe(true);
    expect(r.interjectSeq).toBe(2);

    expect(healStuckTurn(r, 12_000, 1000)).toBe(true);
    expect(r.turnActive).toBe(false);
    expect(r.turnActiveAt).toBeUndefined();
    expect(r.interjectSeq).toBe(0);
  });

  it('⑤ 默认阈值是 20 分钟级，不是上游的 5 分钟（没被 env 覆盖时）', () => {
    if (!process.env.QQBOT_TURN_STALE_MS) {
      expect(TURN_STALE_MS).toBe(20 * 60_000);
    }
    expect(TURN_STALE_MS).toBeGreaterThanOrEqual(60_000);   // 下限保护
  });
});
