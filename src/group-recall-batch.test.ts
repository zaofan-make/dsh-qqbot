import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _clearRecallRefsForTest, apply as applyChannelTools, removeChannelBridge, setChannelBridge } from './channel-tools.js';
import { appendMsgHistory, historyPeerDirName, initMsgHistory } from './features/msg-history.js';
import { closeFileAsync, flushAll } from './shared/async-append.js';

const GID = 'GROUP_RECALL_BATCH_TEST_0001';
const USER_A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'; // 32 chars
const USER_B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'; // 32 chars
const USER_C = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'; // 32 chars
const USER_21 = 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD'; // 32 chars

interface ToolLike {
  name: string;
  description: string;
  execute: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<{ ok: boolean; msg: string }>;
}

describe('A1: group_recall_batch 批量撤回与联动禁言', () => {
  let root: string;
  let recallMessage: ReturnType<typeof vi.fn>;
  let setMemberMute: ReturnType<typeof vi.fn>;
  let mockManager: any;
  let tools: Map<string, ToolLike>;
  let execCtx: Record<string, unknown>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 29, 14, 0, 0, 0));
    root = mkdtempSync(join(tmpdir(), 'qb-recall-a1-'));
    initMsgHistory(root);

    recallMessage = vi.fn(async () => ({ ok: true }));
    setMemberMute = vi.fn(async () => ({ ok: true }));

    const fakeAgent = { id: 'agent-a1', session: { id: 'sess-a1' } };
    mockManager = {
      groupAdmin: {
        recallMessage,
        setMemberMute,
      },
      manageGroup: GID,
      config: { dataRoot: root },
      findByAgent: (a: unknown) => (a === fakeAgent ? { peerId: GID, replyTarget: { scope: 'group', targetId: GID } } : undefined),
    };
    setChannelBridge({ manager: mockManager } as any);

    tools = new Map();
    await applyChannelTools({
      tools: { register: (t: any) => { tools.set(t.name, t); return () => {}; } },
      on: () => () => {},
      effect: () => {},
    } as any, { dataRoot: root, cwd: root, config: { dataRoot: root } as any });

    execCtx = { agent: fakeAgent };
  });

  afterEach(async () => {
    removeChannelBridge(mockManager);
    vi.useRealTimers();
    flushAll();
    const todayFile = join(root, '.qqbot', 'msg-history', historyPeerDirName('group', GID), '2026-12-29.jsonl');
    await closeFileAsync(todayFile);
    rmSync(root, { recursive: true, force: true });
  });

  async function flushHistory() {
    const todayFile = join(root, '.qqbot', 'msg-history', historyPeerDirName('group', GID), '2026-12-29.jsonl');
    vi.useRealTimers();
    await closeFileAsync(todayFile);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 29, 14, 0, 0, 0));
  }

  async function runBatch(args: Record<string, unknown>) {
    await flushHistory();
    const tool = tools.get('group_recall_batch');
    expect(tool).toBeDefined();
    const p = tool!.execute(args, execCtx);
    await vi.runAllTimersAsync();
    return p;
  }

  it('基线复现：同关键词 10s/50s/3h 三条消息且全部撤回失败 → 3h 不入选、0 次禁言、不显示绿色成功标记', async () => {
    const now = Date.now();
    appendMsgHistory('group', GID, { id: 'msg-c', s: USER_C, n: '阿丙', t: now - 3 * 3600_000, k: 'text', x: '违规广告三条' }, root);
    appendMsgHistory('group', GID, { id: 'msg-b', s: USER_A, n: '阿甲', t: now - 50_000, k: 'text', x: '违规广告二条' }, root);
    appendMsgHistory('group', GID, { id: 'msg-a', s: USER_A, n: '阿甲', t: now - 10_000, k: 'text', x: '违规广告一条' }, root);

    recallMessage.mockResolvedValue({ ok: false, err: { human: '超出撤回时限' } });

    const res = await runBatch({ keyword: '违规广告', mute_seconds: 60 });
    expect(res.ok).toBe(false);
    expect(res.msg).not.toContain('✅');
    expect(recallMessage).toHaveBeenCalledTimes(2);
    expect(recallMessage.mock.calls.map((c) => c[1])).toEqual(['msg-a', 'msg-b']);
    expect(setMemberMute).toHaveBeenCalledTimes(0);
    expect(res.msg).not.toContain(USER_A);
    expect(res.msg).not.toContain(USER_C);
  });

  it('A 撤回成功、B 撤回失败（不同作者）→ 仅禁言 A，不禁言 B', async () => {
    const now = Date.now();
    appendMsgHistory('group', GID, { id: 'msg-ok-a', s: USER_A, n: '阿甲', t: now - 10_000, k: 'text', x: '刷屏词' }, root);
    appendMsgHistory('group', GID, { id: 'msg-fail-b', s: USER_B, n: '阿乙', t: now - 20_000, k: 'text', x: '刷屏词' }, root);

    recallMessage.mockImplementation(async (_gid: string, id: string) =>
      id === 'msg-ok-a' ? { ok: true } : { ok: false, err: { human: '权限不足' } },
    );

    const res = await runBatch({ keyword: '刷屏词', mute_seconds: 60 });
    expect(res.ok).toBe(true);
    expect(setMemberMute).toHaveBeenCalledTimes(1);
    expect(setMemberMute.mock.calls[0]?.[1]).toBe(USER_A);
    expect(res.msg).not.toContain(USER_A);
    expect(res.msg).not.toContain(USER_B);
  });

  it('同作者两条都撤回成功 → 只禁言 1 次', async () => {
    const now = Date.now();
    appendMsgHistory('group', GID, { id: 'msg-same-1', s: USER_A, n: '阿甲', t: now - 10_000, k: 'text', x: '刷屏同人' }, root);
    appendMsgHistory('group', GID, { id: 'msg-same-2', s: USER_A, n: '阿甲', t: now - 15_000, k: 'text', x: '刷屏同人' }, root);

    const res = await runBatch({ keyword: '刷屏同人', mute_seconds: 120 });
    expect(res.ok).toBe(true);
    expect(recallMessage).toHaveBeenCalledTimes(2);
    expect(setMemberMute).toHaveBeenCalledTimes(1);
    expect(setMemberMute.mock.calls[0]?.[1]).toBe(USER_A);
  });

  it('显式 msg_ids：去重保序，超 20 条先截断再关联作者，第 21 条及其作者零副作用', async () => {
    const now = Date.now();
    const ids: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const id = `msg-exp-${i}`;
      appendMsgHistory('group', GID, { id, s: USER_A, n: '阿甲', t: now - i * 1000, k: 'text', x: `内容${i}` }, root);
      ids.push(id);
    }
    appendMsgHistory('group', GID, { id: 'msg-exp-21', s: USER_21, n: '第二十一', t: now - 25_000, k: 'text', x: '第21条' }, root);
    // 插入重复项 + 空白项 + 第 21 条
    const rawIds = ['  ', ids[0]!, ids[0]!, ...ids.slice(1), 'msg-exp-21'];

    const res = await runBatch({ msg_ids: rawIds, mute_seconds: 60 });
    expect(res.ok).toBe(true);
    expect(recallMessage).toHaveBeenCalledTimes(20);
    expect(recallMessage.mock.calls.map((c) => c[1])).not.toContain('msg-exp-21');
    expect(setMemberMute).toHaveBeenCalledTimes(1);
    expect(setMemberMute.mock.calls[0]?.[1]).toBe(USER_A);
    expect(setMemberMute.mock.calls.map((c) => c[1])).not.toContain(USER_21);
  });

  it('空 msg_ids 且无有效 keyword/kind → 拒绝执行，不默认全选', async () => {
    const now = Date.now();
    appendMsgHistory('group', GID, { id: 'msg-normal', s: USER_A, n: '阿甲', t: now - 5_000, k: 'text', x: '正常聊天' }, root);

    const res = await runBatch({ msg_ids: [], keyword: '   ' });
    expect(res.ok).toBe(false);
    expect(recallMessage).not.toHaveBeenCalled();
    expect(setMemberMute).not.toHaveBeenCalled();
  });

  it('显式 msg_id 查无本地作者 / 机器人自身 / 非法作者 → 绝不联动禁言', async () => {
    const now = Date.now();
    appendMsgHistory('group', GID, { id: 'msg-bot', s: USER_A, n: '本喵', t: now - 5_000, k: 'text', x: '机器人发的', me: true }, root);
    appendMsgHistory('group', GID, { id: 'msg-bad-sender', s: 'short_bad_id', n: '异常', t: now - 6_000, k: 'text', x: '异常ID' }, root);

    const res = await runBatch({
      msg_ids: ['msg-unknown-not-in-ledger', 'msg-bot', 'msg-bad-sender'],
      mute_seconds: 60,
    });
    expect(res.ok).toBe(true);
    expect(recallMessage).toHaveBeenCalledTimes(3);
    expect(setMemberMute).not.toHaveBeenCalled();
  });

  it('recallMessage 抛异常 → 记为未知/非成功，绝不联动禁言', async () => {
    const now = Date.now();
    appendMsgHistory('group', GID, { id: 'msg-throw', s: USER_A, n: '阿甲', t: now - 5_000, k: 'text', x: '网络异常' }, root);

    recallMessage.mockRejectedValueOnce(new Error('network timeout'));

    const res = await runBatch({ msg_ids: ['msg-throw'], mute_seconds: 60 });
    expect(res.ok).toBe(false);
    expect(res.msg).not.toContain('✅');
    expect(res.msg).toContain('未知');
    expect(setMemberMute).not.toHaveBeenCalled();
  });

  it('dry_run 预览：无任何副作用，标明仅撤回成功才禁言，且不泄露完整身份 ID', async () => {
    const now = Date.now();
    appendMsgHistory('group', GID, { id: 'msg-dry-1', s: USER_A, n: '', t: now - 5_000, k: 'text', x: '预览内容' }, root);

    const res = await runBatch({ keyword: '预览内容', mute_seconds: 60, dry_run: true });
    expect(res.ok).toBe(true);
    expect(recallMessage).not.toHaveBeenCalled();
    expect(setMemberMute).not.toHaveBeenCalled();
    expect(res.msg).toContain('仅');
    expect(res.msg).toContain('成功');
    expect(res.msg).not.toContain(USER_A);
  });
});

describe('A3: group_msg_search 与 group_recall_batch 候选引用协同', () => {
  let root: string;
  let recallMessage: ReturnType<typeof vi.fn>;
  let setMemberMute: ReturnType<typeof vi.fn>;
  let mockManager: any;
  let tools: Map<string, ToolLike>;
  let execCtx: Record<string, unknown>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 29, 15, 0, 0, 0));
    root = mkdtempSync(join(tmpdir(), 'qb-search-a3-'));
    initMsgHistory(root);

    recallMessage = vi.fn(async () => ({ ok: true }));
    setMemberMute = vi.fn(async () => ({ ok: true }));

    const fakeAgent = { id: 'agent-a3', session: { id: 'sess-a3' } };
    mockManager = {
      groupAdmin: { recallMessage, setMemberMute },
      manageGroup: GID,
      config: { dataRoot: root },
      findByAgent: (a: unknown) => (a === fakeAgent ? { peerId: GID, replyTarget: { scope: 'group', targetId: GID } } : undefined),
    };
    setChannelBridge({ manager: mockManager } as any);

    tools = new Map();
    await applyChannelTools({
      tools: { register: (t: any) => { tools.set(t.name, t); return () => {}; } },
      on: () => () => {},
      effect: () => {},
    } as any, { dataRoot: root, cwd: root, config: { dataRoot: root } as any });

    execCtx = { agent: fakeAgent };
  });

  afterEach(async () => {
    removeChannelBridge(mockManager);
    vi.useRealTimers();
    flushAll();
    const todayFile = join(root, '.qqbot', 'msg-history', historyPeerDirName('group', GID), '2026-12-29.jsonl');
    await closeFileAsync(todayFile);
    rmSync(root, { recursive: true, force: true });
  });

  async function flushHistory(gid = GID) {
    const todayFile = join(root, '.qqbot', 'msg-history', historyPeerDirName('group', gid), '2026-12-29.jsonl');
    vi.useRealTimers();
    await closeFileAsync(todayFile);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 29, 15, 0, 0, 0));
  }

  it('两个 ID 前 16 字相同：group_msg_search 返回独立候选引用，选中第二条仅撤回第二条且不泄露完整 ID/openid', async () => {
    const now = Date.now();
    const ID_1 = 'ROBOT1.0_PREFIX1_AAA111';
    const ID_2 = 'ROBOT1.0_PREFIX1_BBB222';
    expect(ID_1.slice(0, 16)).toBe(ID_2.slice(0, 16));

    appendMsgHistory('group', GID, { id: ID_1, s: USER_A, n: '', t: now - 30_000, k: 'text', x: '第一条同前缀' }, root);
    appendMsgHistory('group', GID, { id: ID_2, s: USER_B, n: '', t: now - 10_000, k: 'text', x: '第二条同前缀' }, root);
    await flushHistory();

    const searchTool = tools.get('group_msg_search')!;
    const batchTool = tools.get('group_recall_batch')!;

    expect(searchTool.description).not.toContain('不落盘');
    expect(searchTool.description).not.toContain('重启清空');

    const sr = await searchTool.execute({ keyword: '同前缀' }, execCtx);
    expect(sr.ok).toBe(true);
    expect(sr.msg).toContain('2 分钟');
    expect(sr.msg).not.toContain('2 小时');
    expect(sr.msg).not.toContain(ID_1);
    expect(sr.msg).not.toContain(ID_2);
    expect(sr.msg).not.toContain(USER_A);
    expect(sr.msg).not.toContain(USER_B);

    const refs = [...sr.msg.matchAll(/ref=(rc_[0-9a-f]+)/g)].map((m) => m[1]!);
    expect(refs).toHaveLength(2);
    expect(refs[0]).not.toBe(refs[1]);

    // 列表按新→旧：refs[0] 对应 ID_2（10s 前），refs[1] 对应 ID_1（30s 前）
    const p = batchTool.execute({ msg_ids: [refs[1]!] }, execCtx);
    await vi.runAllTimersAsync();
    const br = await p;
    expect(br.ok).toBe(true);
    expect(recallMessage).toHaveBeenCalledTimes(1);
    expect(recallMessage).toHaveBeenCalledWith(GID, ID_1, 'group');
  });

  it('3 小时旧消息不入选，空结果/默认 20/上限 50 严格一致', async () => {
    const now = Date.now();
    appendMsgHistory('group', GID, { id: 'msg-old-3h', s: USER_A, n: '旧人', t: now - 3 * 3600_000, k: 'text', x: '三小时前秘密' }, root);
    await flushHistory();

    const searchTool = tools.get('group_msg_search')!;
    const emptyRes = await searchTool.execute({ keyword: '三小时前秘密' }, execCtx);
    expect(emptyRes.ok).toBe(true);
    expect(emptyRes.msg).toContain('2 分钟');
    expect(emptyRes.msg).not.toContain('2 小时');
    expect(emptyRes.msg).not.toContain('三小时前秘密');

    // 写入 55 条 2 分钟内消息，验证默认 20、上限 50
    for (let i = 1; i <= 55; i++) {
      appendMsgHistory('group', GID, { id: `msg-lim-${i}`, s: USER_A, n: '刷屏者', t: now - (60 - i) * 1000, k: 'text', x: `批量测试${i}` }, root);
    }
    await flushHistory();

    const defRes = await searchTool.execute({ keyword: '批量测试' }, execCtx);
    expect([...defRes.msg.matchAll(/ref=rc_/g)]).toHaveLength(20);

    const capRes = await searchTool.execute({ keyword: '批量测试', limit: 99 }, execCtx);
    expect([...capRes.msg.matchAll(/ref=rc_/g)]).toHaveLength(50);
  });

  it('跨群与过期的候选引用在 group_recall_batch 中被拒绝，不触发撤回', async () => {
    const now = Date.now();
    appendMsgHistory('group', GID, { id: 'msg-scoped', s: USER_A, n: '甲', t: now - 5_000, k: 'text', x: '本群限定' }, root);
    await flushHistory();

    const searchTool = tools.get('group_msg_search')!;
    const batchTool = tools.get('group_recall_batch')!;

    const sr = await searchTool.execute({ keyword: '本群限定' }, execCtx);
    const ref = sr.msg.match(/ref=(rc_[0-9a-f]+)/)?.[1];
    expect(ref).toBeTruthy();

    // 1. 跨群使用该 ref → 拒绝且零调用
    const crossRes = await batchTool.execute({ gid: 'OTHER_GROUP_999', msg_ids: [ref!] }, execCtx);
    expect(crossRes.ok).toBe(false);
    expect(recallMessage).not.toHaveBeenCalled();

    // 2. 过期后使用该 ref → 拒绝且零调用
    vi.advanceTimersByTime(6 * 60_000);
    const expRes = await batchTool.execute({ msg_ids: [ref!] }, execCtx);
    expect(expRes.ok).toBe(false);
    expect(recallMessage).not.toHaveBeenCalled();
  });

  it('单工具热重挂（保留旧 group_msg_search、重挂新 group_recall_batch）后候选引用仍共享有效', async () => {
    _clearRecallRefsForTest();
    const now = Date.now();
    const ID_REMOUNT = 'ROBOT1.0_REMOUNT_TARGET_001';
    appendMsgHistory('group', GID, { id: ID_REMOUNT, s: USER_A, n: '甲', t: now - 5_000, k: 'text', x: '重挂验证消息' }, root);
    await flushHistory();

    // 模拟真实注册表重名拒绝行为：移除 group_recall_batch，保留已注册的 group_msg_search
    const oldSearchTool = tools.get('group_msg_search')!;
    tools.delete('group_recall_batch');
    await applyChannelTools({
      tools: {
        register: (t: any) => {
          if (tools.has(t.name)) throw new Error(`duplicate tool: ${t.name}`);
          tools.set(t.name, t);
          return () => {};
        },
      },
      on: () => () => {},
      effect: () => {},
    } as any, { dataRoot: root, cwd: root, config: { dataRoot: root } as any });

    const newBatchTool = tools.get('group_recall_batch')!;
    expect(newBatchTool).toBeDefined();
    expect(tools.get('group_msg_search')).toBe(oldSearchTool);

    const sr = await oldSearchTool.execute({ keyword: '重挂验证' }, execCtx);
    const ref = sr.msg.match(/ref=(rc_[0-9a-f]+)/)?.[1];
    expect(ref).toBeTruthy();

    const dryRes = await newBatchTool.execute({ msg_ids: [ref!], dry_run: true }, execCtx);
    expect(dryRes.ok).toBe(true);
    expect(dryRes.msg).toContain('重挂验证');
  });

  it('mute_seconds 超大整数按 30 天上限夹紧，禁言截止时间固定按 +08:00 换算且不泄露与 s 相同的外部昵称 ID', async () => {
    // 固定到一个明确的 UTC 时间戳：2026-12-29T00:00:00Z → 北京时间 08:00:00+08:00
    vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));
    const now = Date.now();
    const EXT_ID = 'ou_1234567890_secret';
    appendMsgHistory('group', GID, { id: 'msg-tz-1', s: USER_A, n: '阿甲', t: now - 5_000, k: 'text', x: '时区校验' }, root);
    appendMsgHistory('group', GID, { id: 'msg-ext-1', s: EXT_ID, n: EXT_ID, t: now - 4_000, k: 'text', x: '外部ID脱敏' }, root);
    await flushHistory();
    // flushHistory 会重置 fake time，重新设回 2026-12-29T00:00:00.000Z
    vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));

    const batchTool = tools.get('group_recall_batch')!;
    const searchTool = tools.get('group_msg_search')!;

    // 外部 ID 与 s 相同 → 必须脱敏
    const sr = await searchTool.execute({ keyword: '外部ID脱敏' }, execCtx);
    expect(sr.msg).not.toContain(EXT_ID);

    // mute_seconds = 60 → 严格等于 2026-12-29T08:01:00+08:00（即使在 TZ=America/New_York 下也不偏移）
    const p60 = batchTool.execute({ msg_ids: ['msg-tz-1'], mute_seconds: 60 }, execCtx);
    await vi.runAllTimersAsync();
    const r60 = await p60;
    expect(r60.ok).toBe(true);
    expect(setMemberMute).toHaveBeenCalledTimes(1);
    expect(setMemberMute.mock.calls[0]?.[2]).toBe('2026-12-29T08:01:00+08:00');

    // mute_seconds = 超大整数 999999999 → 夹紧到 30 天上限（2026-12-29 + 30d = 2027-01-28T08:00:00+08:00）
    setMemberMute.mockClear();
    vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));
    const pMax = batchTool.execute({ msg_ids: ['msg-tz-1'], mute_seconds: 999_999_999 }, execCtx);
    await vi.runAllTimersAsync();
    const rMax = await pMax;
    expect(rMax.ok).toBe(true);
    expect(setMemberMute).toHaveBeenCalledTimes(1);
    expect(setMemberMute.mock.calls[0]?.[2]).toBe('2027-01-28T08:00:00+08:00');
  });

  it('管理员撤回群成员消息不受 2 分钟限制（支持 within_minutes 与 0=7天），非管理员仅限自己 2 分钟内消息', async () => {
    const now = Date.now();
    const USER_OLD_30M = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    // 30 分钟前普通成员消息（独立发送者，确保 within_minutes=0 精确命中该条）
    appendMsgHistory('group', GID, { id: 'msg-old-member-30m', s: USER_OLD_30M, n: '老群友', t: now - 30 * 60_000, k: 'text', x: '三十分钟前的广告' }, root);
    // 3 分钟前机器人自己消息（管理员也不应越过 2 分钟上限，非管理员更不可撤）
    appendMsgHistory('group', GID, { id: 'msg-old-self-3m', s: 'BOT_SELF', n: '机器人', t: now - 3 * 60_000, k: 'text', x: '三分钟前自己发的', me: true, bot: true }, root);
    // 30 秒前机器人自己消息（管理员与非管理员均可撤）
    appendMsgHistory('group', GID, { id: 'msg-fresh-self-30s', s: 'BOT_SELF', n: '机器人', t: now - 30_000, k: 'text', x: '三十秒前自己发的', me: true, bot: true }, root);
    // 30 秒前普通成员消息（仅管理员可撤）
    appendMsgHistory('group', GID, { id: 'msg-fresh-member-30s', s: USER_A, n: '新群友', t: now - 30_000, k: 'text', x: '三十秒前群友发的' }, root);
    await flushHistory();

    const searchTool = tools.get('group_msg_search')!;
    const batchTool = tools.get('group_recall_batch')!;
    const recallTool = tools.get('group_recall')!;

    // 1. 模拟管理员角色：within_minutes=60 可搜到 30 分钟前的群成员消息，但自动过滤 3 分钟前机器人自己消息
    let currentRole: 'admin' | 'member' | undefined = 'admin';
    mockManager.groupAdmin.peekBotState = () => (currentRole ? { member_role: currentRole } : undefined);

    const adminSrAll = await searchTool.execute({ within_minutes: 60 }, execCtx);
    expect(adminSrAll.ok).toBe(true);
    expect(adminSrAll.msg).toContain('三十分钟前的广告');
    expect(adminSrAll.msg).toContain('三十秒前自己发的');
    expect(adminSrAll.msg).not.toContain('三分钟前自己发的');

    // 管理员显式 from_self=true + within_minutes=0：实际查询 2 分钟且文案不误报「全部 7 天台账」
    const adminSrSelfOnly = await searchTool.execute({ from_self: true, within_minutes: 0 }, execCtx);
    expect(adminSrSelfOnly.ok).toBe(true);
    expect(adminSrSelfOnly.msg).toContain('最近 2 分钟');
    expect(adminSrSelfOnly.msg).not.toContain('全部 7 天台账');

    // 管理员显式 from_self=true + within_minutes=1：实际查询 1 分钟，文案保持「最近 1 分钟」
    const adminSrSelf1m = await searchTool.execute({ from_self: true, within_minutes: 1 }, execCtx);
    expect(adminSrSelf1m.ok).toBe(true);
    expect(adminSrSelf1m.msg).toContain('最近 1 分钟');
    expect(adminSrSelf1m.msg).not.toContain('最近 2 分钟');

    const adminSr = await searchTool.execute({ keyword: '三十分钟前', within_minutes: 60 }, execCtx);
    expect(adminSr.ok).toBe(true);
    expect(adminSr.msg).toContain('三十分钟前的广告');
    const oldRef = adminSr.msg.match(/ref=(rc_[0-9a-f]+)/)?.[1];
    expect(oldRef).toBeTruthy();

    const pAdminBatch = batchTool.execute({ msg_ids: [oldRef!] }, execCtx);
    await vi.runAllTimersAsync();
    const adminBatchRes = await pAdminBatch;
    expect(adminBatchRes.ok).toBe(true);
    expect(recallMessage).toHaveBeenCalledWith(GID, 'msg-old-member-30m', 'group');

    // 管理员 group_recall 按 member=USER_OLD_30M + within_minutes=0 精确撤回 30 分钟前消息
    recallMessage.mockClear();
    const adminSingleRes = await recallTool.execute({ member: USER_OLD_30M, within_minutes: 0 }, execCtx);
    expect(adminSingleRes.ok).toBe(true);
    expect(recallMessage).toHaveBeenCalledWith(GID, 'msg-old-member-30m', 'group');

    // 2. 模拟未知角色（unknown）：即使传 within_minutes=60 也保守维持 2 分钟窗口
    currentRole = undefined;
    const unknownSr = await searchTool.execute({ keyword: '三十分钟前', within_minutes: 60 }, execCtx);
    expect(unknownSr.ok).toBe(true);
    expect(unknownSr.msg).not.toContain('三十分钟前的广告');

    // 3. 切换为非管理员（member）：只能搜/撤自己 2 分钟内消息，拒绝他人、超 2 分钟及台账未知 msg_id
    currentRole = 'member';
    recallMessage.mockClear();

    const memberSrOther = await searchTool.execute({ from_self: false }, execCtx);
    expect(memberSrOther.ok).toBe(true);
    expect(memberSrOther.msg).toContain('不是群管理员');

    const memberSrSelf = await searchTool.execute({ within_minutes: 60 }, execCtx);
    expect(memberSrSelf.ok).toBe(true);
    expect(memberSrSelf.msg).toContain('三十秒前自己发的');
    expect(memberSrSelf.msg).not.toContain('三分钟前自己发的');
    expect(memberSrSelf.msg).not.toContain('三十秒前群友发的');

    // 非管理员调用 group_recall 传 member 撤他人 → 拒绝
    const memberRecallOther = await recallTool.execute({ member: USER_A }, execCtx);
    expect(memberRecallOther.ok).toBe(false);
    expect(memberRecallOther.msg).toContain('不是群管理员');
    expect(recallMessage).not.toHaveBeenCalled();

    // 非管理员显式传入台账未知 msg_id → fail-closed 拒绝
    const memberRecallUnknown = await recallTool.execute({ msg_id: 'ROBOT1.0_UNKNOWN_999' }, execCtx);
    expect(memberRecallUnknown.ok).toBe(false);
    expect(memberRecallUnknown.msg).toContain('不是群管理员');
    expect(recallMessage).not.toHaveBeenCalled();

    // 非管理员批量撤回显式传入他人消息、超时自己消息与未知消息 → 全跳过；传入 30 秒前自己消息 → 放行
    const pMemberBatch = batchTool.execute({
      msg_ids: ['msg-fresh-member-30s', 'msg-old-self-3m', 'ROBOT1.0_UNKNOWN_999', 'msg-fresh-self-30s'],
      mute_seconds: 60,
    }, execCtx);
    await vi.runAllTimersAsync();
    const memberBatchRes = await pMemberBatch;
    expect(memberBatchRes.ok).toBe(true);
    expect(recallMessage).toHaveBeenCalledTimes(1);
    expect(recallMessage).toHaveBeenCalledWith(GID, 'msg-fresh-self-30s', 'group');
    expect(memberBatchRes.msg).toContain('已跳过非管理员不可撤回项');
  });
});
