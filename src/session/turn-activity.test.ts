/**
 * 「回合进行中」标记的回归测试（2026-12-06 · fork `958c8d3` 移植 + CodeRabbit 两轮 Major 收口）。
 *
 * 钉住五件事：
 *   ① 置位带时间戳；**插话（refresh:false）只保持忙、不刷时间戳** —— 否则用户持续说话时
 *      `turnActiveAt` 一直被刷新，卡死判定永远命中不了，会话永远哑着；
 *   ② 宿主**有进展**（`assistant/*`、`tool/*`）刷新 `turnProgressAt`，长工具期间靠它撑住时间线；
 *   ③ 卡死判定取 `max(turnActiveAt, turnProgressAt)`：长工具不误判、turn/end 丢了能自愈；
 *   ④ 自愈**保留回合来源**（`keepOrigin`）—— 否则 `webTurnSilent` 的用户会被吞正文；
 *   ⑤ 换代全量清（`resetTurnState` 不带 keepOrigin）时字段一个不留。
 *
 * 阈值为什么是 20 分钟而不是上游的 5 分钟：本项目回合里可能有长工具（浏览器 / pyenv_install /
 * 子代理 / 长 pwsh）。阈值太小会把"正在跑的长回合"误判成卡死 ⇒ 复位后新消息从
 * inject(next-step) 变成 followup(next-turn) ⇒ 正在跑那轮看不到插话。
 */
import { describe, expect, it } from 'vitest';
import {
  TURN_STALE_MS, markTurnActive, markTurnDispatched, noteTurnProgress, clearTurnActive, resetTurnState,
  isTurnStale, healStuckTurn,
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

describe('turn-activity（fork 移植 + 复核收口）', () => {
  it('① 置位记时间戳；插话（refresh:false）只保持忙、不刷时间戳', () => {
    const r = makeRec();
    markTurnActive(r, 1000);
    expect(r.turnActive).toBe(true);
    expect(r.turnActiveAt).toBe(1000);

    markTurnActive(r, 5000, { refresh: false });
    expect(r.turnActive).toBe(true);
    expect(r.turnActiveAt).toBe(1000);        // ← 关键：没被刷新

    clearTurnActive(r);
    expect(r.turnActive).toBe(false);
    expect(r.turnActiveAt).toBeUndefined();
    expect(r.turnProgressAt).toBeUndefined();
  });

  it('② 宿主进展刷新 turnProgressAt', () => {
    const r = makeRec();
    noteTurnProgress(r, 2000);
    expect(r.turnActive).toBe(true);
    expect(r.turnProgressAt).toBe(2000);
  });

  it('③ 卡死判定取 max(开启时刻, 宿主进展)：长工具不误判、纯插话能自愈', () => {
    // 长工具：回合 10s 开，宿主在 50s 还有 tool/result
    const busy = makeRec();
    markTurnActive(busy, 10_000);
    noteTurnProgress(busy, 50_000);
    expect(isTurnStale(busy, 60_000, 20_000)).toBe(false);   // 10s 前还有进展
    expect(isTurnStale(busy, 80_000, 20_000)).toBe(true);    // 30s 没动静了

    // turn/end 丢了：用户持续插话（refresh:false）不该把判死时间往后推
    const stuck = makeRec();
    markTurnActive(stuck, 10_000);
    markTurnActive(stuck, 30_000, { refresh: false });
    expect(stuck.turnActiveAt).toBe(10_000);
    expect(isTurnStale(stuck, 40_000, 20_000)).toBe(true);   // 仍按 10s 算 ⇒ 30s > 20s

    // 没有时间戳的老记录不算卡死
    const legacy = makeRec();
    legacy.turnActive = true;
    expect(isTurnStale(legacy, 999_999, 1000)).toBe(false);
  });

  it('④ 自愈保留回合来源（否则 webTurnSilent 会吞掉该回合正文）', () => {
    const r = makeRec();
    markTurnActive(r, 10_000);
    expect(healStuckTurn(r, 40_000, 1000)).toBe(true);
    expect(r.turnActive).toBe(false);
    expect(r.turnOrigin).toBe('qq');           // ← 必须保留
    expect(r.interjectSeq).toBe(0);

    // 没卡死时一个字节都不动
    const ok = makeRec();
    markTurnActive(ok, 10_000);
    expect(healStuckTurn(ok, 10_500, 1000)).toBe(false);
    expect(ok.turnActive).toBe(true);
    expect(ok.interjectSeq).toBe(3);
  });

  it('⑤ 换代全量清（不传 keepOrigin）时字段一个不留', () => {
    const r = makeRec();
    markTurnActive(r, 1000);
    resetTurnState(r);

    expect(r.turnActive).toBe(false);
    expect(r.turnActiveAt).toBeUndefined();
    expect(r.turnProgressAt).toBeUndefined();
    expect(r.turnOrigin).toBeUndefined();
    expect(r.interjectLifted).toBe(false);
    expect(r.interjectSeq).toBe(0);
    expect(r.turnStartAt).toBeUndefined();
  });

  it('⑤b keepOrigin：只清「忙」相关，保留回合来源', () => {
    const r = makeRec();
    markTurnActive(r, 1000);
    resetTurnState(r, { keepOrigin: true });

    expect(r.turnActive).toBe(false);
    expect(r.interjectSeq).toBe(0);
    expect(r.turnOrigin).toBe('qq');
    expect(r.turnStartAt).toBe(1);
  });

  it('⑥ 默认阈值是 20 分钟级，不是上游的 5 分钟（没被 env 覆盖时）', () => {
    if (!process.env.QQBOT_TURN_STALE_MS) {
      expect(TURN_STALE_MS).toBe(20 * 60_000);
    }
    expect(TURN_STALE_MS).toBeGreaterThanOrEqual(60_000);
  });

  it('⑦ clearTurnActive 与 resetTurnState 严格清空 turnSenderId 与 turnDispatched（fail-closed）', () => {
    const r = makeRec();
    // 预占位：仅置 turnActive，不置 turnDispatched（后台抢跑仍能识别宿主未发车）
    markTurnActive(r, 1000);
    expect(r.turnActive).toBe(true);
    expect(r.turnDispatched).not.toBe(true);

    // 真实发车：同步置 turnDispatched = true
    r.turnSenderId = 'owner-A';
    markTurnDispatched(r, 1100);
    expect(r.turnDispatched).toBe(true);

    clearTurnActive(r);
    expect(r.turnActive).toBe(false);
    expect(r.turnDispatched).toBe(false);
    expect(r.turnSenderId).toBeUndefined();

    markTurnDispatched(r, 2000);
    r.turnSenderId = 'owner-B';
    resetTurnState(r, { keepOrigin: true });
    expect(r.turnDispatched).toBe(false);
    expect(r.turnSenderId).toBeUndefined();
  });
});
