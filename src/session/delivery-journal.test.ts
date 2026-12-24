import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { enqueuePendingSilent, takePendingSilent } from '../features/pending-silent.js';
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
        via: 'ws',
        referrer: { secretToken: 'should-be-stripped', nested: { big: true } },
      } as never,
    }, 'c2c', 'fallback');
    expect(rt.scope).toBe('group');
    expect(rt.targetId).toBe('oc_123');
    expect(rt.msgId).toBe('om_999');
    expect((rt.platformRef as Record<string, unknown>)?.chatKey).toBe('lark:bot1|oc_123');
    expect((rt.platformRef as Record<string, unknown>)?.via).toBe('ws');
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

  it('无换行损坏残尾追加前自动补换行隔离；dropped 后重新接纳的 intent 重启后可恢复', () => {
    const filePath = join(tmpDir, 'partial-tail.jsonl');
    let now = 1_700_000_000_000;
    // 写入无末尾 \n 的崩溃截断残尾
    writeFileSync(filePath, '{"op":"intent","v":1,"entry":{"broken-no-newline"', 'utf8');

    const j1 = new DeliveryJournal({ filePath, now: () => now });
    const r1 = j1.recordIntent({
      deliveryId: 'after-tail',
      sessionKey: 'qqbot:app1:group:g1',
      sessionId: 'sid-1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '残尾后追加的新消息',
    });
    expect(r1.persisted).toBe(true);
    // 先 dropped 再重新接纳同一 deliveryId
    j1.markDropped('after-tail', 'dispatch-threw');
    const r2 = j1.recordIntent({
      deliveryId: 'after-tail',
      sessionKey: 'qqbot:app1:group:g1',
      sessionId: 'sid-1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '重试接纳后的消息',
    });
    expect(r2.alreadyDelivered).toBe(false);
    expect(r2.alreadyPending).toBe(false);
    expect(r2.persisted).toBe(true);

    // 重启重新加载：必须恢复出重新接纳的 intent，不被无换行残尾粘坏也不被旧 dropped 墓碑遮蔽
    const j2 = new DeliveryJournal({ filePath, now: () => now });
    const pending = j2.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].deliveryId).toBe('after-tail');
    expect(pending[0].text).toBe('重试接纳后的消息');

    // 同键尚在未过期 pending 时再调用 recordIntent 必须返回 alreadyPending=true 阻止双发
    const dupPending = j2.recordIntent({
      deliveryId: 'after-tail',
      sessionKey: 'qqbot:app1:group:g1',
      sessionId: 'sid-1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '重试接纳后的消息',
    });
    expect(dupPending.alreadyPending).toBe(true);

    // 超过保留期后重新接纳同键 intent，未经压实重启 reload 也必须恢复为 pending
    j2.markDelivered('after-tail', 'flushed');
    now += 11 * 60_000;
    const rReopen = j2.recordIntent({
      deliveryId: 'after-tail',
      sessionKey: 'qqbot:app1:group:g1',
      sessionId: 'sid-1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '过保留期后重新接纳',
    });
    expect(rReopen.alreadyDelivered).toBe(false);
    expect(rReopen.persisted).toBe(true);
    const j3 = new DeliveryJournal({ filePath, now: () => now });
    expect(j3.listPending().map((x) => x.text)).toEqual(['过保留期后重新接纳']);
  });

  it('读盘异常时保持未加载态且拒绝压实覆写，按增量行数触发压实', () => {
    // 目录路径会触发 readFileSync EISDIR，模拟读盘失败
    const dirAsFile = join(tmpDir, 'dir-not-file');
    mkdirSync(dirAsFile);
    const jErr = new DeliveryJournal({ filePath: dirAsFile });
    expect(jErr.ensureLoaded()).toBe(false);
    expect(jErr.isLoaded).toBe(false);
    expect(jErr.hasLoadError).toBe(true);
    const r = jErr.recordIntent({
      deliveryId: 'fail-open',
      sessionKey: 'k1',
      sessionId: 's1',
      scope: 'group',
      peerId: 'g1',
      mode: 'followup',
      text: '读盘失败退化直发',
    });
    expect(r.persisted).toBe(false);
    // 不应抛错也不应覆写
    expect(() => jErr.compact()).not.toThrow();

    // 验证 compactLineThreshold 按压实后的新增行数触发，而非总保留行数
    const filePath = join(tmpDir, 'delta-compact.jsonl');
    const jDelta = new DeliveryJournal({ filePath, compactLineThreshold: 20 });
    const compactSpy = vi.spyOn(jDelta, 'compact');
    for (let i = 0; i < 25; i += 1) {
      jDelta.recordIntent({
        deliveryId: `k-${i}`,
        sessionKey: 'k1',
        sessionId: 's1',
        scope: 'group',
        peerId: 'g1',
        mode: 'followup',
        text: `m-${i}`,
      });
      jDelta.markDelivered(`k-${i}`, 'flushed');
    }
    // 50 次追加，每 20 次压实 1 次 → 2 次压实（若按总行数会在 >=20 后每次都触发 30+ 次）
    expect(compactSpy.mock.calls.length).toBeLessThanOrEqual(3);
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

    // SQLite 损坏的 table not found 绝不能误判成 session-not-found
    const ctxTableErr = {
      sessionPersistence: { open: vi.fn(async () => { throw new Error('no such table: table not found'); }) },
    };
    expect(await isMessageInsertedInSessionLog(ctxTableErr, 'sid-1', 'qqbot-target'))
      .toEqual({ status: 'error', error: 'no such table: table not found' });

    // Cordis 标准 .get('sessions') / .get('sessionPersistence') 查找 + user/message data.message.id 兼容
    const cordisFlush = vi.fn(async () => true);
    const cordisClose = vi.fn(async () => {});
    const cordisCtx = {
      get: (name: string) => {
        if (name === 'sessions') return { flush: cordisFlush };
        if (name === 'sessionPersistence') {
          return {
            open: async () => ({
              read: async () => ({
                events: [{ type: 'user/message', data: { message: { id: 'qqbot-nested' } } }],
              }),
              close: cordisClose,
            }),
          };
        }
        return undefined;
      },
    };
    expect(await flushSessionDurably(cordisCtx, { id: 's-cordis' })).toEqual({ ok: true, reason: 'flushed' });
    expect(cordisFlush).toHaveBeenCalledTimes(1);
    expect(await isMessageInsertedInSessionLog(cordisCtx, 'sid-1', 'qqbot-nested')).toEqual({ status: 'inserted' });
    expect(cordisClose).toHaveBeenCalledTimes(1);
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
    appId?: string;
    persistedEventsBySid?: Map<string, unknown[]>;
    persistenceError?: Error;
    omitPersistence?: boolean;
    useCordisGet?: boolean;
    flushResult?: boolean;
    onFlush?: () => Promise<boolean> | boolean;
    outboundMode?: string;
    access?: Record<string, unknown>;
    withSteer?: boolean;
  } = {}) {
    const persisted = opts.persistedEventsBySid ?? new Map<string, unknown[]>();
    const flushSpy = vi.fn(async () => (opts.onFlush ? await opts.onFlush() : (opts.flushResult ?? true)));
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

    const sessionsSvc = { flush: flushSpy };
    const persistenceSvc = opts.omitPersistence
      ? undefined
      : {
        open: vi.fn(async (sid: string) => {
          if (opts.persistenceError) throw opts.persistenceError;
          if (!persisted.has(sid)) {
            throw Object.assign(new Error('session not found'), { name: 'SessionPersistenceNotFoundError' });
          }
          return {
            read: async () => ({ events: persisted.get(sid) ?? [] }),
            close: async () => {},
          };
        }),
      };

    const ctx = (opts.useCordisGet
      ? {
        get: (name: string) => {
          if (name === 'sessions') return sessionsSvc;
          if (name === 'sessionPersistence') return persistenceSvc;
          return undefined;
        },
        on: () => () => {},
      }
      : {
        sessions: sessionsSvc,
        ...(persistenceSvc ? { sessionPersistence: persistenceSvc } : {}),
        on: () => () => {},
      }) as never;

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
      appId: opts.appId ?? 'app-dj-1',
      appSecret: 'sec',
      cwd: tmpDir,
      dataRoot: tmpDir,
      outboundMode: opts.outboundMode ?? 'full',
      ...(opts.access ? { access: opts.access } : {}),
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

  it('v2 收口：重复消息早退归还新攒静默摘要、pending 态防双发、共用 dataRoot 跨账号隔离、访问撤销拦截与活会话 replyTarget/webTurnSilent 保护', async () => {
    // 1. 重复消息早退绝不吞掉新攒 pending-silent，且 flush=false 留 pending 时重投也防双发
    const hPend = makeHarness({ flushResult: false });
    const r1: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group', senderId: 'U1', senderName: '群友1', content: '第一句',
      messageId: 'pend-msg-1', timestamp: new Date().toISOString(), groupOpenid: 'G_P1', msgType: 0,
    }, hPend.manager, hPend.config, silentLogger, { qqInboundForceWake: true, qqInboundResult: r1 });
    expect(r1.dispatched).toBe(true);
    expect(hPend.manager.getDeliveryJournal().listPending()).toHaveLength(1);

    // 投递之后新攒一条静默摘要
    enqueuePendingSilent(tmpDir, 'group:G_P1', '新到达的静默消息');
    const rDup: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group', senderId: 'U1', senderName: '群友1', content: '第一句',
      messageId: 'pend-msg-1', timestamp: new Date().toISOString(), groupOpenid: 'G_P1', msgType: 0,
    }, hPend.manager, hPend.config, silentLogger, { qqInboundForceWake: true, qqInboundResult: rDup });
    expect(rDup.dispatched).toBe(false);
    expect(rDup.reason).toBe('delivery-duplicate');
    expect(hPend.dispatchedFollowups).toHaveLength(1);
    // 新攒的静默摘要必须被归还保留（没有被 _commitPendingSilent 误销毁）
    const restored = takePendingSilent(tmpDir, 'group:G_P1');
    expect(restored.lines.some((l) => l.includes('新到达的静默消息'))).toBe(true);

    // 2. 共用 dataRoot 多账号隔离：A 账号（即使处于 nothink）绝不能误删 B 账号未决条目
    resetDeliveryJournalCache();
    const hB = makeHarness({ appId: 'app-B', useCordisGet: true });
    const recB = await hB.manager.getOrCreate('group', 'G_SHARED', 'U1', { scope: 'group', targetId: 'G_SHARED' });
    hB.manager.getDeliveryJournal().recordIntent({
      deliveryId: 'acct-b-only',
      sessionKey: recB.sessionKey,
      sessionId: recB.sessionId,
      scope: 'group',
      peerId: 'G_SHARED',
      mode: 'followup',
      text: '属于账号 B 的未决消息',
      createdAt: Date.now() - 5_000,
    });

    const hA = makeHarness({ appId: 'app-A', outboundMode: 'nothink', useCordisGet: true });
    const sumA = await hA.manager.recoverPendingDeliveries();
    expect(sumA.scanned).toBe(0);
    expect(sumA.dropped).toBe(0);
    // 账号 B 的条目必须原封不动，随后由 B 正常恢复
    expect(hB.manager.getDeliveryJournal().listPending().map((x) => x.deliveryId)).toContain('acct-b-only');
    const sumB = await hB.manager.recoverPendingDeliveries();
    expect(sumB.replayed).toBe(1);

    // 3. 真实 Cordis 宿主缺少 sessionPersistence（unsupported）必须 fail-closed 保留 pending
    resetDeliveryJournalCache();
    const hNoSvc = makeHarness({ appId: 'app-nosvc', useCordisGet: true, omitPersistence: true });
    const recNS = await hNoSvc.manager.getOrCreate('group', 'G_NS', 'U1', { scope: 'group', targetId: 'G_NS' });
    hNoSvc.manager.getDeliveryJournal().recordIntent({
      deliveryId: 'nosvc-1',
      sessionKey: recNS.sessionKey,
      sessionId: recNS.sessionId,
      scope: 'group',
      peerId: 'G_NS',
      mode: 'followup',
      text: '服务未就绪不能盲目重放',
      createdAt: Date.now() - 3_000,
    });
    const sumNS = await hNoSvc.manager.recoverPendingDeliveries();
    expect(sumNS.failed).toBe(1);
    expect(sumNS.replayed).toBe(0);
    expect(hNoSvc.manager.getDeliveryJournal().listPending().map((x) => x.deliveryId)).toContain('nosvc-1');

    // 4. 访问策略撤销后必须按 access-revoked 丢弃
    resetDeliveryJournalCache();
    const hRevoke = makeHarness({
      appId: 'app-revoke',
      useCordisGet: true,
      access: { groupMode: 'allowlist', groupAllow: ['G_OTHER'], c2cMode: 'open', c2cAllow: [] },
    });
    const recRev = await hRevoke.manager.getOrCreate('group', 'G_BLOCKED', 'U1', { scope: 'group', targetId: 'G_BLOCKED' });
    hRevoke.manager.getDeliveryJournal().recordIntent({
      deliveryId: 'revoked-1',
      sessionKey: recRev.sessionKey,
      sessionId: recRev.sessionId,
      scope: 'group',
      peerId: 'G_BLOCKED',
      mode: 'followup',
      text: '已被移出白名单的群消息',
      createdAt: Date.now() - 3_000,
    });
    const sumRev = await hRevoke.manager.recoverPendingDeliveries();
    expect(sumRev.dropped).toBe(1);
    expect(sumRev.replayed).toBe(0);

    // 5. 活会话已有实时 replyTarget 且消息已落盘 → 复核去重绝不覆写实时 replyTarget；
    //    活会话处于忙 Web 回合 → 重放不覆写 turnOrigin='qq'；
    //    await preFlush 期间热切 nothink → 最终同步守卫拦截丢弃
    resetDeliveryJournalCache();
    const livePersisted = new Map<string, unknown[]>();
    const hLive = makeHarness({ appId: 'app-live', useCordisGet: true, persistedEventsBySid: livePersisted });
    const recLive = await hLive.manager.getOrCreate('group', 'G_LIVE', 'U1', {
      scope: 'group', targetId: 'G_LIVE', msgId: 'LIVE_NEW_MSG_ID',
    });
    const entLive = hLive.manager.getDeliveryJournal().recordIntent({
      deliveryId: 'live-dedup-1',
      sessionKey: recLive.sessionKey,
      sessionId: recLive.sessionId,
      scope: 'group',
      peerId: 'G_LIVE',
      replyTarget: { scope: 'group', targetId: 'G_LIVE', msgId: 'OLD_CRASH_MSG_ID' },
      mode: 'followup',
      text: '已被实时链路写进日志的消息',
      createdAt: Date.now() - 2_000,
    }).entry;
    livePersisted.set(recLive.sessionId, [
      { type: 'agent/inbox/spliced', data: { inserted: [{ id: entLive.messageId }] } },
    ]);
    const sumLive = await hLive.manager.recoverPendingDeliveries();
    expect(sumLive.deduped).toBe(1);
    expect(recLive.replyTarget.msgId).toBe('LIVE_NEW_MSG_ID');

    // 忙 Web 回合不覆写 turnOrigin
    recLive.turnDispatched = true;
    recLive.turnOrigin = undefined;
    hLive.manager.getDeliveryJournal().recordIntent({
      deliveryId: 'live-busy-web',
      sessionKey: recLive.sessionKey,
      sessionId: recLive.sessionId,
      scope: 'group',
      peerId: 'G_LIVE',
      replyTarget: { scope: 'group', targetId: 'G_LIVE', msgId: 'OLD_MSG_2' },
      mode: 'followup',
      text: 'Web 忙回合期间到达的重放',
      createdAt: Date.now() - 2_000,
    });
    const sumBusy = await hLive.manager.recoverPendingDeliveries({ force: true });
    expect(sumBusy.replayed).toBe(1);
    expect(recLive.turnOrigin).toBeUndefined();
    expect(recLive.replyTarget.msgId).toBe('LIVE_NEW_MSG_ID');

    // await preFlush 期间热切 nothink → 最终同步守卫拦截
    let hotCfg: { outboundMode: string } | undefined;
    const hHot = makeHarness({
      appId: 'app-hot-nt',
      useCordisGet: true,
      onFlush: async () => {
        if (hotCfg) hotCfg.outboundMode = 'nothink';
        return true;
      },
    });
    hotCfg = hHot.config as unknown as { outboundMode: string };
    const recHot = await hHot.manager.getOrCreate('group', 'G_HOT', 'U1', { scope: 'group', targetId: 'G_HOT' });
    hHot.manager.getDeliveryJournal().recordIntent({
      deliveryId: 'hot-nt-1',
      sessionKey: recHot.sessionKey,
      sessionId: recHot.sessionId,
      scope: 'group',
      peerId: 'G_HOT',
      mode: 'followup',
      text: '热切 nothink 测试',
      createdAt: Date.now() - 2_000,
    });
    const sumHot = await hHot.manager.recoverPendingDeliveries();
    expect(sumHot.dropped).toBe(1);
    expect(sumHot.replayed).toBe(0);

    // 6. v3 收口：btn:* 临时按钮合成消息不落盘；空白名单与 middleware-setup.ts 一致放行；
    //    existingLive 在 !turnDispatched 重放时仍保留实时 replyTarget
    resetDeliveryJournalCache();
    const hV3 = makeHarness({
      appId: 'app-v3',
      useCordisGet: true,
      access: { groupMode: 'allowlist', groupAllow: [], c2cMode: 'allowlist', c2cAllow: [] },
    });
    const rBtn: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group', senderId: 'U1', senderName: '群友', content: '摸摸头',
      messageId: 'btn:ev-1', timestamp: new Date().toISOString(), groupOpenid: 'G_V3', msgType: 0,
    }, hV3.manager, hV3.config, silentLogger, { qqInboundForceWake: true, qqInboundResult: rBtn });
    expect(rBtn.dispatched).toBe(true);
    expect(hV3.manager.getDeliveryJournal().listPending().filter((x) => x.peerId === 'G_V3')).toHaveLength(0);
    const recV3 = hV3.manager.findByPeer('group', 'G_V3')!;
    expect(hV3.manager.getDeliveryJournal().isDelivered(`msg:${recV3.sessionId}:btn:ev-1`)).toBe(false);
    recV3.turnDispatched = false;
    recV3.turnActive = false;
    recV3.replyTarget = { scope: 'group', targetId: 'G_V3', msgId: 'LIVE_RT_KEEP' };
    hV3.manager.getDeliveryJournal().recordIntent({
      deliveryId: 'v3-empty-allow',
      sessionKey: recV3.sessionKey,
      sessionId: recV3.sessionId,
      scope: 'group',
      peerId: 'G_V3',
      replyTarget: { scope: 'group', targetId: 'G_V3', msgId: 'STALE_OLD_RT' },
      mode: 'followup',
      text: '空白名单应放行且不覆写活会话 replyTarget',
      createdAt: Date.now() - 2_000,
    });
    const sumV3 = await hV3.manager.recoverPendingDeliveries();
    expect(sumV3.replayed).toBe(1);
    expect(recV3.replyTarget.msgId).toBe('LIVE_RT_KEEP');

    // 7. v4 收口：仅含空白项的 allowlist（[' ']）必须拒绝（绝不误放大成 '*'），且 panelAuth 不落盘
    resetDeliveryJournalCache();
    const hV4 = makeHarness({
      appId: 'app-v4',
      useCordisGet: true,
      access: { groupMode: 'allowlist', groupAllow: [' '], c2cMode: 'allowlist', c2cAllow: [''] },
    });
    const rPanel: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group', senderId: 'OWNER_1', senderName: '指令面板配置', content: 'guide',
      messageId: '', timestamp: new Date().toISOString(), groupOpenid: 'G_V4', msgType: 0,
    }, hV4.manager, hV4.config, silentLogger, {
      qqInboundForceWake: true, qqInboundPanelAuthorized: true, qqInboundResult: rPanel,
    });
    expect(rPanel.dispatched).toBe(true);
    expect(hV4.manager.getDeliveryJournal().listPending().filter((x) => x.peerId === 'G_V4')).toHaveLength(0);

    const recV4 = hV4.manager.findByPeer('group', 'G_V4')!;
    hV4.manager.getDeliveryJournal().recordIntent({
      deliveryId: 'v4-whitespace-allow',
      sessionKey: recV4.sessionKey,
      sessionId: recV4.sessionId,
      scope: 'group',
      peerId: 'G_V4',
      mode: 'followup',
      text: '仅含空白项白名单不应放行',
      createdAt: Date.now() - 2_000,
    });
    const sumV4 = await hV4.manager.recoverPendingDeliveries();
    expect(sumV4.dropped).toBe(1);
    expect(sumV4.replayed).toBe(0);
  });
});
