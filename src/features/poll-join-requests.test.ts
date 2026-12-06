/**
 * 入群申请轮询的三个真 Bug（2026-12-06 · 审计 1.6）。
 *
 *   ① **冷却期丢申请**：原来先把新申请写进 `state.seen`、再判冷却 ⇒ 冷却中那几条既没进
 *      `join-pending.json`、又被标成"见过" ⇒ 下一轮 `known` 里有它们、不再是 fresh ⇒
 *      **永久丢失**（注释写的"攒着下轮再报"一条也做不到）。
 *   ② **`slice(0, N)` 留的是最旧的**：`state.seen` 与落盘两处都这样 ⇒ 每群第 201 条之后的
 *      id 永远写不进去，重启后被当成没见过**整批重报**；30 个群之后同理。
 *   ③ 落盘非原子：正好在写的时候被读到，整份当空表 ⇒ 全部重报。
 *
 * 测法：`startJoinRequestPolling` 已经导出，喂假 manager / 假 config / 静音 logger 即可；
 * 三个通知开关全关，pollOnce 只做"拉列表 → 判新鲜 → 记 seen → 落 pending"，
 * 不碰 hub / 群会话，所以不需要 mock 那半条链路。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { startJoinRequestPolling } from './poll-join-requests.js';

interface Req { join_request_id?: string; member_openid?: string; username?: string }

function setup(opts: { seen?: string[]; lastWakeAt?: number; requests: Req[] }) {
  const cwd = mkdtempSync(join(tmpdir(), 'qbjoin-'));
  const qb = join(cwd, 'dshqqbot', '.qqbot');
  mkdirSync(qb, { recursive: true });
  writeFileSync(join(qb, 'groups.json'), JSON.stringify({ g1: { name: '测试群' } }), 'utf8');
  const stateFile = join(qb, 'join-poll-state.json');
  writeFileSync(stateFile, JSON.stringify({
    seen: { g1: opts.seen ?? [] },
    lastWakeAt: { g1: opts.lastWakeAt ?? 0 },
  }), 'utf8');

  const config = {
    cwd,
    groupAdmin: {
      enabled: true,
      pollJoinRequests: {
        enabled: true, intervalMin: 5, minCount: 1,
        wakeLlm: false, hubNotify: false, notifyGroup: false, wakeGroup: false,
      },
    },
  } as never;
  const manager = {
    groupAdmin: { listJoinRequests: async () => ({ ok: true, data: { list: opts.requests } }) },
  } as never;
  const logs: string[] = [];
  const logger = {
    info: (m: unknown) => logs.push(String(m)),
    warn: (m: unknown) => logs.push(String(m)),
    error: () => {},
    debug: () => {},
  } as never;
  return { config, manager, logger, stateFile, logs };
}

/** 启动轮询 → 等一拍 → 停下（stop 里会 persist 一次，正好拿到最终状态） */
async function runOnce(ctx: ReturnType<typeof setup>): Promise<void> {
  const stop = startJoinRequestPolling(ctx.manager, ctx.config, ctx.logger);
  await new Promise((r) => setTimeout(r, 60));
  stop();
}

function readState(file: string): { seen: Record<string, string[]> } {
  return JSON.parse(readFileSync(file, 'utf8')) as { seen: Record<string, string[]> };
}

describe('poll-join-requests（1.6）', () => {
  it('① 冷却期的新申请不能被记成"已见过"（否则永久丢）', async () => {
    const ctx = setup({
      seen: [],
      lastWakeAt: Date.now(),                      // 刚唤醒过 ⇒ 本轮一定在冷却窗口内
      requests: [{ join_request_id: 'jr-1', member_openid: 'm1', username: '小明' }],
    });
    await runOnce(ctx);

    // ⚠️ 只断言"不含"会有**假绿**风险（pollOnce 压根没跑也一样绿）。
    //    先证明它真跑了、且真进了冷却分支（审查 S-c）。
    expect(ctx.logs.some((l) => l.includes('冷却中'))).toBe(true);
    // 修复前：先写 seen 再判冷却 ⇒ 这里会包含 jr-1，而它从未被通知过 ⇒ 永久静默丢弃
    expect(readState(ctx.stateFile).seen.g1 ?? []).not.toContain('jr-1');
  });

  it('② 不冷却时要正常记 seen（别把修复做成"永远不记"）', async () => {
    const ctx = setup({
      seen: [],
      lastWakeAt: 0,
      requests: [{ join_request_id: 'jr-2', member_openid: 'm2', username: '小红' }],
    });
    await runOnce(ctx);

    expect(readState(ctx.stateFile).seen.g1 ?? []).toContain('jr-2');
  });

  it('③ 落盘保留的是**最近** 200 条，不是最旧 200 条', async () => {
    const seen = Array.from({ length: 250 }, (_, i) => 'old-' + i);
    const ctx = setup({ seen, lastWakeAt: 0, requests: [] });
    await runOnce(ctx);

    const got = readState(ctx.stateFile).seen.g1 ?? [];
    expect(got.length).toBeLessThanOrEqual(200);
    expect(got).toContain('old-249');            // 修复前被 slice(0,200) 丢掉 ⇒ 重启后会重报
    expect(got).not.toContain('old-0');          // 最旧的应该被裁掉
  });

  it('④ 仍在待审批列表中的旧申请不会被新申请顶出 seen 导致重复上报（PR #127 Minor）', async () => {
    const initialSeen = Array.from({ length: 200 }, (_, i) => `r${i + 1}`);
    let round = 0;
    const ctx = setup({ seen: initialSeen, lastWakeAt: 0, requests: [] });
    (ctx.manager as { groupAdmin: { listJoinRequests: () => Promise<unknown> } }).groupAdmin.listJoinRequests = async () => {
      round += 1;
      if (round === 1) {
        return {
          ok: true,
          data: {
            list: [
              { join_request_id: 'r1', member_openid: 'm1', username: '旧人' },
              { join_request_id: 'r201', member_openid: 'm201', username: '新人' },
            ],
          },
        };
      }
      return {
        ok: true,
        data: { list: [{ join_request_id: 'r1', member_openid: 'm1', username: '旧人' }] },
      };
    };

    // 第 1 轮：r201 新到达，r1 仍在待审批列表 ⇒ r1 应被保活进最新 200 条
    await runOnce(ctx);
    const afterRound1 = readState(ctx.stateFile).seen.g1 ?? [];
    expect(afterRound1).toContain('r1');
    expect(afterRound1).toContain('r201');
    expect(afterRound1.length).toBeLessThanOrEqual(200);

    // 第 2 轮：先重置冷却时间确保真跑去重判断（而非被冷却分支挡掉），且仅返回仍在待审批列表的 r1
    const stAfter1 = JSON.parse(readFileSync(ctx.stateFile, 'utf8')) as {
      seen: Record<string, string[]>;
      lastWakeAt: Record<string, number>;
    };
    stAfter1.lastWakeAt.g1 = 0;
    writeFileSync(ctx.stateFile, JSON.stringify(stAfter1), 'utf8');

    const logsBeforeRound2 = ctx.logs.length;
    await runOnce(ctx);
    expect(round).toBe(2);
    const round2Logs = ctx.logs.slice(logsBeforeRound2);
    expect(round2Logs.some((l) => l.includes('冷却中'))).toBe(false);
    expect(round2Logs.some((l) => l.includes('新入群申请'))).toBe(false);

    // 核验 join-pending.json：有第 1 轮的新申请 r201，但绝没有重复落盘的 r1
    const pendingFile = join(dirname(ctx.stateFile), 'join-pending.json');
    const pendingByGroup = JSON.parse(readFileSync(pendingFile, 'utf8')) as Record<string, Array<{ join_request_id?: string }>>;
    const pendingIds = (pendingByGroup.g1 ?? []).map((x) => x.join_request_id);
    expect(pendingIds).toContain('r201');
    expect(pendingIds).not.toContain('r1');
  });
});
