import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DeliveryJournal,
  DEFAULT_RECOVERY_MAX_AGE_MS,
  deliveryMessageId,
  extractJournalText,
  flushSessionDurably,
  isMessageInsertedInSessionLog,
  resetDeliveryJournalCache,
  sanitizeReplyTarget,
  withDeterministicMessageId,
} from './delivery-journal.js';
import { SessionManager } from './session-manager.js';
import { handleInbound } from '../transport/inbound.js';
import { createUserMessage } from '@deepseek-ai/dsh-llm';

const noop = () => {};
const silentLogger = { info: noop, warn: noop, debug: noop, error: noop } as never;

describe('delivery-journal 基础契约与持久化', () => {
  let tmpDir = '';

  beforeEach(() => {
    resetDeliveryJournalCache();
    tmpDir = mkdtempSync(join(tmpdir(), 'qqbot-delivery-journal-'));
  });

  afterEach(() => {
    resetDeliveryJournalCache();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deliveryMessageId 与 withDeterministicMessageId 产出稳定确定性 ID', () => {
    const id1 = deliveryMessageId('sess-a', 'msg:1001');
    const id2 = deliveryMessageId('sess-a', 'msg:1001');
    const id3 = deliveryMessageId('sess-b', 'msg:1001');
    expect(id1).toMatch(/^qqbot-[0-9a-f]{32}$/);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);

    const base = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } });
    expect(base.id).not.toBe(id1);
    const tagged = withDeterministicMessageId(base as unknown as Record<string, unknown>, id1);
    expect(tagged.id).toBe(id1);
    expect(tagged.role).toBe('user');
    expect(Object.isFrozen(tagged)).toBe(true);
  });

  it('extractJournalText 剥离非文本大块并安全截断，sanitizeReplyTarget 剥离 referrer', () => {
    const text = extractJournalText({
      content: [
        { type: 'text', text: '第一行' },
        { type: 'image', data: 'data:image/png;base64,' + 'A'.repeat(10_000) },
        { type: 'text', text: '第二行' },
      ],
    }, 300);
    expect(text).toContain('第一行');
    expect(text).toContain('第二行');
    expect(text).toContain('非文本媒体×1');
    expect(text).not.toContain('AAAA');

    const longText = extractJournalText({ content: [{ type: 'text', text: 'x'.repeat(2000) }] }, 300);
    expect(longText.length).toBeLessThanOrEqual(300);
    expect(longText).toContain('已截断');

    const rt = sanitizeReplyTarget({
      scope: 'group',
      targetId: 'oc_123',
      msgId: 'om_999',
      platformRef: {
        chatKey: 'lark:bot1|oc_123',
        chatType: 'group',
        messageKey: 'lark:bot1|om_999',
        platform: 'lark',
        referrer: { secretToken: 'should-be-stripped', nested: { big: true } },
      } as never,
    }, 'c2c', 'fallback');
    expect(rt.scope).toBe('group');
    expect(rt.targetId).toBe('oc_123');
    expect(rt.msgId).toBe('om_999');
    expect((rt.platformRef as Record<string, unknown>)?.chatKey).toBe('lark:bot1|oc_123');
    expect((rt.platformRef as Record<string, unknown>)?.referrer).toBeUndefined();
  });

  it('支持 JSONL 追加、损坏半行容错、重启 reload 与自动原子压实', () => {
    const filePath = join(tmpDir, 'delivery-journal.jsonl');
    let now = 1_700_000_000_000;
    const j1 = new DeliveryJournal({ filePath, now: () => now, compactLineThreshold: 50 });

    j1.recordIntent({
      deliveryId: 'd1',
      sessionKey: 'qqbot:app1:group:g1',
      sessionId: 'sid-1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '第一条未决消息',
      isHumanInbound: true,
      senderId: 'u1',
    });
    j1.recordIntent({
      deliveryId: 'd2',
      sessionKey: 'qqbot:app1:group:g1',
      sessionId: 'sid-1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '第二条已结算消息',
    });
    j1.markDelivered('d2', 'flushed');

    // 模拟崩溃截断残留损坏半行
    appendFileSync(filePath, '{"op":"intent","v":1,"entry":{"broken\n', 'utf8');

    // 模拟进程重启重新加载
    const j2 = new DeliveryJournal({ filePath, now: () => now });
    const pending = j2.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].deliveryId).toBe('d1');
    expect(pending[0].text).toBe('第一条未决消息');
    expect(j2.isDelivered('d2')).toBe(true);
    expect(j2.isDelivered('d1')).toBe(false);

    // 压实后磁盘不再含损坏半行
    j2.compact();
    const raw = readFileSync(filePath, 'utf8');
    expect(raw).not.toContain('broken');
    expect(raw.trim().split('\n')).toHaveLength(2);
  });

  it('防诈尸硬约束：超过 2 分钟（120s）或异常未来时间戳的未决条目必须过期丢弃', () => {
    const filePath = join(tmpDir, 'ttl.jsonl');
    let now = 1_700_000_000_000;
    const j = new DeliveryJournal({ filePath, now: () => now });
    expect(j.recoveryMaxAgeMs).toBe(DEFAULT_RECOVERY_MAX_AGE_MS);

    j.recordIntent({
      deliveryId: 'stale-old',
      sessionKey: 'k1',
      sessionId: 's1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '太旧的消息',
      createdAt: now - 121_000,
    });
    j.recordIntent({
      deliveryId: 'fresh-ok',
      sessionKey: 'k1',
      sessionId: 's1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '两分钟内的新消息',
      createdAt: now - 119_000,
    });
    j.recordIntent({
      deliveryId: 'future-corrupt',
      sessionKey: 'k1',
      sessionId: 's1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '未来时间戳异常消息',
      createdAt: now + 120_000,
    });

    const expired = j.pruneExpiredPending();
    expect(expired).toBe(2);
    const left = j.listPending();
    expect(left.map((x) => x.deliveryId)).toEqual(['fresh-ok']);
  });
});

describe('DSH 0.4 sessions.flush 与 sessionPersistence 日志查重', () => {
  it('flushSessionDurably 准确区分 flushed / no-persistence-listener / unsupported / timeout / error', async () => {
    const session = { id: 's1' };
    expect(await flushSessionDurably({ sessions: { flush: async () => true } }, session))
      .toEqual({ ok: true, reason: 'flushed' });
    expect(await flushSessionDurably({ sessions: { flush: async () => false } }, session))
      .toEqual({ ok: false, reason: 'no-persistence-listener' });
    expect(await flushSessionDurably({}, session))
      .toEqual({ ok: false, reason: 'unsupported' });
    expect(await flushSessionDurably({ sessions: { flush: async () => { throw new Error('disk-err'); } } }, session))
      .toEqual({ ok: false, reason: 'error', error: 'disk-err' });
    expect(await flushSessionDurably({ sessions: { flush: () => new Promise(() => {}) } }, session, 200))
      .toEqual({ ok: false, reason: 'timeout' });
  });

  it('isMessageInsertedInSessionLog 正确识别 agent/inbox/spliced、NotFound 与 I/O 异常且始终关闭 reader', async () => {
    const closeSpy = vi.fn(async () => {});
    const ctxHit = {
      sessionPersistence: {
        open: vi.fn(async () => ({
          read: async () => ({
            events: [
              { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'qqbot-aaa' }, { id: 'qqbot-target' }] } },
            ],
          }),
          close: closeSpy,
        })),
      },
    };
    expect(await isMessageInsertedInSessionLog(ctxHit, 'sid-1', 'qqbot-target')).toEqual({ status: 'inserted' });
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const ctxMiss = {
      sessionPersistence: {
        open: vi.fn(async () => ({
          read: async () => ({ events: [{ type: 'agent/inbox/spliced', data: { inserted: [{ id: 'other' }] } }] }),
          close: closeSpy,
        })),
      },
    };
    expect(await isMessageInsertedInSessionLog(ctxMiss, 'sid-1', 'qqbot-target')).toEqual({ status: 'not-found' });
    expect(closeSpy).toHaveBeenCalledTimes(2);

    const notFoundErr = Object.assign(new Error('Session not found'), { name: 'SessionPersistenceNotFoundError' });
    const ctxNotFound = {
      sessionPersistence: { open: vi.fn(async () => { throw notFoundErr; }) },
    };
    expect(await isMessageInsertedInSessionLog(ctxNotFound, 'sid-1', 'qqbot-target'))
      .toEqual({ status: 'session-not-found' });

    const ctxIoErr = {
      sessionPersistence: { open: vi.fn(async () => { throw new Error('SQLITE_BUSY'); }) },
    };
    expect(await isMessageInsertedInSessionLog(ctxIoErr, 'sid-1', 'qqbot-target'))
      .toEqual({ status: 'error', error: 'SQLITE_BUSY' });
  });
});

describe('SessionManager + handleInbound 两阶段投递与崩溃恢复端到端验证', () => {
  let tmpDir = '';

  beforeEach(() => {
    resetDeliveryJournalCache();
    tmpDir = mkdtempSync(join(tmpdir(), 'qqbot-delivery-e2e-'));
  });

  afterEach(() => {
    resetDeliveryJournalCache();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeHarness(opts: {
    persistedEventsBySid?: Map<string, unknown[]>;
    persistenceError?: Error;
    flushResult?: boolean;
    outboundMode?: string;
    withSteer?: boolean;
  } = {}) {
    const persisted = opts.persistedEventsBySid ?? new Map<string, unknown[]>();
    const flushSpy = vi.fn(async () => opts.flushResult ?? true);
    const liveAgents = new Map<string, ReturnType<typeof makeAgent>>();
    const dispatchedFollowups: Array<{ sid: string; msg: Record<string, unknown> }> = [];
    const dispatchedSteers: Array<{ sid: string; msg: Record<string, unknown> }> = [];

    const makeAgent = (sid: string) => {
      const a = {
        id: sid,
        ctx: {},
        session: { id: sid, events: [] as unknown[] },
        cancel: vi.fn(),
        followup: vi.fn((msg: unknown) => {
          const m = msg as Record<string, unknown>;
          dispatchedFollowups.push({ sid, msg: m });
          const arr = persisted.get(sid) ?? [];
          arr.push({ type: 'agent/inbox/spliced', data: { inserted: [m] } });
          persisted.set(sid, arr);
        }),
        inject: vi.fn(),
        ...(opts.withSteer
          ? {
            steer: vi.fn((msg: unknown) => {
              const m = msg as Record<string, unknown>;
              dispatchedSteers.push({ sid, msg: m });
              const arr = persisted.get(sid) ?? [];
              arr.push({ type: 'agent/inbox/spliced', data: { inserted: [m] } });
              persisted.set(sid, arr);
            }),
          }
          : {}),
        whenIdle: async () => {},
      };
      return a;
    };

    const ctx = {
      sessions: { flush: flushSpy },
      sessionPersistence: {
        open: vi.fn(async (sid: string) => {
          if (opts.persistenceError) throw opts.persistenceError;
          if (!persisted.has(sid)) {
            throw Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' });
          }
          return {
            read: async () => ({ events: persisted.get(sid) ?? [] }),
            close: async () => {},
          };
        }),
      },
      on: () => () => {},
    } as never;

    const agents = {
      get: (sid: string) => liveAgents.get(sid),
      resume: vi.fn(async ({ resumeSessionId }: { resumeSessionId: string }) => {
        const agent = makeAgent(resumeSessionId);
        liveAgents.set(resumeSessionId, agent);
        return { agent, dispose: async () => { liveAgents.delete(resumeSessionId); } };
      }),
      create: vi.fn(async ({ sessionId }: { sessionId: string }) => {
        const agent = makeAgent(sessionId);
        liveAgents.set(sessionId, agent);
        return { agent, dispose: async () => { liveAgents.delete(sessionId); } };
      }),
    } as never;

    const config = {
      appId: 'app-dj-1',
      appSecret: 'sec',
      cwd: tmpDir,
      dataRoot: tmpDir,
      outboundMode: opts.outboundMode ?? 'full',
      groupAdmin: { owners: ['OWNER_1'] },
    } as never;

    const manager = new SessionManager(ctx, agents, config, silentLogger);
    return { manager, ctx, agents, config, flushSpy, persisted, dispatchedFollowups, dispatchedSteers, liveAgents };
  }

  it('正常 handleInbound 写入确定性 messageId 并在 flush 后结算，重启重投同 messageId 自动去重', async () => {
    const h = makeHarness();
    const res1: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group',
      senderId: 'USER_1',
      senderName: '群友A',
      content: '你好猫猫',
      messageId: 'plat-msg-1',
      timestamp: new Date().toISOString(),
      groupOpenid: 'G_1',
      msgType: 0,
    }, h.manager, h.config, silentLogger, { qqInboundForceWake: true, qqInboundResult: res1 });

    expect(res1.dispatched).toBe(true);
    expect(h.dispatchedFollowups).toHaveLength(1);
    const sid = h.dispatchedFollowups[0].sid;
    const expectedMid = deliveryMessageId(sid, `msg:${sid}:plat-msg-1`);
    expect(h.dispatchedFollowups[0].msg.id).toBe(expectedMid);
    expect(h.flushSpy).toHaveBeenCalledTimes(1);
    expect(h.manager.getDeliveryJournal().listPending()).toHaveLength(0);
    expect(h.manager.getDeliveryJournal().isDelivered(`msg:${sid}:plat-msg-1`)).toBe(true);

    // 模拟平台重投同一 messageId → 直接去重跳过，不二次触发 followup
    const resDup: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group',
      senderId: 'USER_1',
      senderName: '群友A',
      content: '你好猫猫',
      messageId: 'plat-msg-1',
      timestamp: new Date().toISOString(),
      groupOpenid: 'G_1',
      msgType: 0,
    }, h.manager, h.config, silentLogger, { qqInboundForceWake: true, qqInboundResult: resDup });

    expect(resDup.dispatched).toBe(false);
    expect(resDup.reason).toBe('delivery-duplicate');
    expect(h.dispatchedFollowups).toHaveLength(1);
  });

  it('崩溃恢复：2 分钟内未落盘条目确定性重放；已入 spliced 日志条目去重；超时/退役/I/O异常绝不误重放', async () => {
    const h1 = makeHarness({ withSteer: true });
    // 先拿到各聊天的确定性 sessionId
    const recReplay = await h1.manager.getOrCreate('group', 'G_REPLAY', 'U1', { scope: 'group', targetId: 'G_REPLAY' });
    const recDedup = await h1.manager.getOrCreate('group', 'G_DEDUP', 'U2', { scope: 'group', targetId: 'G_DEDUP' });
    const recExpired = await h1.manager.getOrCreate('group', 'G_OLD', 'U3', { scope: 'group', targetId: 'G_OLD' });
    const recSteer = await h1.manager.getOrCreate('c2c', 'U_STEER', 'U_STEER', { scope: 'c2c', targetId: 'U_STEER' });
    const recRetired = await h1.manager.getOrCreate('group', 'G_RETIRED', 'U4', { scope: 'group', targetId: 'G_RETIRED' });

    const journal = h1.manager.getDeliveryJournal();
    const now = Date.now();

    // 1. 有效未决 followup（未在 sessionPersistence 中）→ 应重放
    const eReplay = journal.recordIntent({
      deliveryId: 'crash-replay',
      sessionKey: recReplay.sessionKey,
      sessionId: recReplay.sessionId,
      scope: 'group',
      peerId: 'G_REPLAY',
      senderId: 'U1',
      replyTarget: { scope: 'group', targetId: 'G_REPLAY' },
      mode: 'followup',
      text: '崩溃前未落盘的消息',
      isHumanInbound: true,
      createdAt: now - 10_000,
    }).entry;

    // 2. 已落盘到 agent/inbox/spliced 但崩溃在 markDelivered 之前 → 应去重跳过
    const eDedup = journal.recordIntent({
      deliveryId: 'crash-dedup',
      sessionKey: recDedup.sessionKey,
      sessionId: recDedup.sessionId,
      scope: 'group',
      peerId: 'G_DEDUP',
      senderId: 'U2',
      replyTarget: { scope: 'group', targetId: 'G_DEDUP' },
      mode: 'followup',
      text: '其实已经写进宿主日志的消息',
      createdAt: now - 15_000,
    }).entry;

    // 3. 超过 2 分钟的老未决条目 → 必须过期丢弃（防诈尸）
    journal.recordIntent({
      deliveryId: 'crash-zombie',
      sessionKey: recExpired.sessionKey,
      sessionId: recExpired.sessionId,
      scope: 'group',
      peerId: 'G_OLD',
      senderId: 'U3',
      replyTarget: { scope: 'group', targetId: 'G_OLD' },
      mode: 'followup',
      text: '三小时前的僵尸消息',
      createdAt: now - 180_000,
    });

    // 4. 崩溃前在回合中 inject 的消息，重启后会话空闲 → 应走 steer/followup 避免滞留 next-step
    const eSteer = journal.recordIntent({
      deliveryId: 'crash-inject',
      sessionKey: recSteer.sessionKey,
      sessionId: recSteer.sessionId,
      scope: 'c2c',
      peerId: 'U_STEER',
      senderId: 'U_STEER',
      replyTarget: { scope: 'c2c', targetId: 'U_STEER' },
      mode: 'inject',
      text: '插话后崩溃的消息',
      isHumanInbound: true,
      createdAt: now - 5_000,
    }).entry;

    // 5. 崩溃前记录后又被 remove() 重置换档的旧会话 → remove() 应立即丢弃且重启后因 superseded 绝不重放
    journal.recordIntent({
      deliveryId: 'crash-retired',
      sessionKey: recRetired.sessionKey,
      sessionId: recRetired.sessionId,
      scope: 'group',
      peerId: 'G_RETIRED',
      senderId: 'U4',
      replyTarget: { scope: 'group', targetId: 'G_RETIRED' },
      mode: 'followup',
      text: '已被 /bot-reset 淘汰的旧会话消息',
      createdAt: now - 8_000,
    });
    await h1.manager.remove('group', 'G_RETIRED');

    // 模拟进程重启：清缓存并建全新 SessionManager，预设 recDedup 的持久化日志已有 eDedup.messageId
    resetDeliveryJournalCache();
    const persisted = new Map<string, unknown[]>();
    persisted.set(recDedup.sessionId, [
      { type: 'agent/inbox/spliced', data: { inserted: [{ id: eDedup.messageId }] } },
    ]);
    const h2 = makeHarness({ persistedEventsBySid: persisted, withSteer: true });

    const summary = await h2.manager.recoverPendingDeliveries();
    expect(summary.replayed).toBe(2); // crash-replay + crash-inject
    expect(summary.deduped).toBe(1); // crash-dedup
    expect(summary.expired).toBe(1); // crash-zombie
    expect(summary.failed).toBe(0);

    expect(h2.dispatchedFollowups).toHaveLength(1);
    expect(h2.dispatchedFollowups[0].sid).toBe(recReplay.sessionId);
    expect(h2.dispatchedFollowups[0].msg.id).toBe(eReplay.messageId);
    // 重放会话绝不授予 panelTurnAuthorized
    expect(h2.manager.findByPeer('group', 'G_REPLAY')?.panelTurnAuthorized).toBe(false);
    expect(h2.manager.findByPeer('group', 'G_REPLAY')?.turnSenderId).toBe('U1');

    expect(h2.dispatchedSteers).toHaveLength(1);
    expect(h2.dispatchedSteers[0].sid).toBe(recSteer.sessionId);
    expect(h2.dispatchedSteers[0].msg.id).toBe(eSteer.messageId);

    // 确认日志已全部结算
    expect(h2.manager.getDeliveryJournal().listPending()).toHaveLength(0);
    expect(h2.manager.getDeliveryJournal().isDelivered('crash-replay')).toBe(true);
    expect(h2.manager.getDeliveryJournal().isDelivered('crash-dedup')).toBe(true);

    // 二次调用 recoverPendingDeliveries 幂等无副作用
    const summary2 = await h2.manager.recoverPendingDeliveries();
    expect(summary2.replayed).toBe(0);
  });

  it('fail-closed：sessionPersistence 抛出 I/O 异常时绝不盲目重放；nothink 模式直接丢弃不唤醒', async () => {
    const hSeed = makeHarness();
    const rec = await hSeed.manager.getOrCreate('group', 'G_IO', 'U1', { scope: 'group', targetId: 'G_IO' });
    hSeed.manager.getDeliveryJournal().recordIntent({
      deliveryId: 'io-check-1',
      sessionKey: rec.sessionKey,
      sessionId: rec.sessionId,
      scope: 'group',
      peerId: 'G_IO',
      mode: 'followup',
      text: '磁盘异常时不应重放',
      createdAt: Date.now() - 5_000,
    });

    resetDeliveryJournalCache();
    const hErr = makeHarness({ persistenceError: new Error('EIO: disk busy') });
    const sErr = await hErr.manager.recoverPendingDeliveries();
    expect(sErr.failed).toBe(1);
    expect(sErr.replayed).toBe(0);
    expect(hErr.dispatchedFollowups).toHaveLength(0);

    // nothink 模式下直接丢弃，绝不唤醒 AI
    resetDeliveryJournalCache();
    const hNoThink = makeHarness({ outboundMode: 'nothink' });
    const sNoThink = await hNoThink.manager.recoverPendingDeliveries();
    expect(sNoThink.dropped).toBe(1);
    expect(sNoThink.replayed).toBe(0);
    expect(hNoThink.dispatchedFollowups).toHaveLength(0);
  });
});
