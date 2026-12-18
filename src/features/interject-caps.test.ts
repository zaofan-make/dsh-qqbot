/**
 * interject-caps.test.ts — 合成消息即时插话 + 可选主人身份全链路单测（2026-12-18）
 *
 * 覆盖：
 *   1. resolveInterjectOwner（默认 fail-closed、asOwner 取 owners[0]、指定 ownerOpenid 白名单校验、空白名单拒绝）
 *   2. SessionManager.interjectToPeer（steer → 忙时 inject → followup；idle/busy 下 asOwner 与 panelTurnAuthorized 隔离）
 *   3. Outbound 扩展 ctx.appendInterject（透传 opts、fork 换代拒绝、抛错 fail-soft）
 *   4. makeExtCaps.appendInterject & caps.interjectTo（严格本实例隔离、网关换代撤销、自动重建、asOwner 校验）
 *   5. debounce.injectSynthetic({ interject: true, asOwner })（绕过防抖静默与 queue 排队直达 interjectToPeer）
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { resolveInterjectOwner } from '../session/interject-owner.js';
import { SessionManager } from '../session/session-manager.js';
import { makeExtCaps } from './ext-capabilities.js';
import { makeOutboundCtx } from './ext-outbound.js';
import { registerSessionManager, unregisterSessionManager } from './session-registry.js';
import { buildGatewayEventScope, setActiveGatewayOwner } from './ext-gateway-events.js';
import { debounceLayer, injectSynthetic } from '../gateway/debounce.js';

const noopLogger = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };

const registeredNs: string[] = [];
afterEach(() => {
  while (registeredNs.length > 0) {
    const ns = registeredNs.pop()!;
    try { unregisterSessionManager(ns); } catch { /* ignore */ }
  }
});

describe('resolveInterjectOwner — 可选主人身份参数校验', () => {
  it('默认不赋予主人身份；asOwner:true 取 owners[0] 或指定白名单 ownerOpenid；非法/空白名单拒绝', () => {
    expect(resolveInterjectOwner(['O1', 'O2'])).toEqual({ ok: true, ownerId: undefined });
    expect(resolveInterjectOwner(['O1', 'O2'], { asOwner: false, ownerOpenid: 'O1' })).toEqual({ ok: true, ownerId: undefined });
    expect(resolveInterjectOwner([' O1 ', 'O2'], { asOwner: true })).toEqual({ ok: true, ownerId: 'O1' });
    expect(resolveInterjectOwner(['O1', 'O2'], { asOwner: true, ownerOpenid: 'O2' })).toEqual({ ok: true, ownerId: 'O2' });

    const rInvalid = resolveInterjectOwner(['O1'], { asOwner: true, ownerOpenid: 'STRANGER' });
    expect(rInvalid.ok).toBe(false);

    const rEmpty = resolveInterjectOwner([], { asOwner: true });
    expect(rEmpty.ok).toBe(false);
  });
});

describe('SessionManager.interjectToPeer — 阶梯路由与可选主人身份', () => {
  function makeMgrWithRecord(opts: {
    owners?: string[];
    busy?: boolean;
    turnSenderId?: string;
    hasSteer?: boolean;
    hasInject?: boolean;
    hasFollowup?: boolean;
  }) {
    const steer = opts.hasSteer === false ? undefined : vi.fn();
    const inject = opts.hasInject === false ? undefined : vi.fn();
    const followup = opts.hasFollowup === false ? undefined : vi.fn();
    const mgr = Object.create(SessionManager.prototype) as SessionManager & {
      sessions: Map<string, Record<string, unknown>>;
      config: Record<string, unknown>;
      logger: typeof noopLogger;
      clearWebDirectTurn: ReturnType<typeof vi.fn>;
    };
    mgr.config = { appId: 'appI', groupAdmin: { owners: opts.owners ?? ['OWNER_1', 'OWNER_2'] } };
    mgr.logger = noopLogger;
    mgr.clearWebDirectTurn = vi.fn();
    const key = 'qqbot:appI:group:G1';
    const rec: Record<string, unknown> = {
      sessionKey: key,
      sessionId: 'sid-i1',
      scope: 'group',
      peerId: 'G1',
      turnActive: opts.busy === true,
      turnActiveAt: opts.busy === true ? Date.now() : 0,
      turnDispatched: opts.busy === true,
      turnSenderId: opts.turnSenderId,
      panelTurnAuthorized: false,
      agent: {
        ...(steer ? { steer } : {}),
        ...(inject ? { inject } : {}),
        ...(followup ? { followup } : {}),
      },
    };
    mgr.sessions = new Map([[key, rec]]);
    return { mgr, rec, steer, inject, followup };
  }

  it('优先走 steer：空闲默认清空主人归属，传 asOwner:true 绑定 owners[0]（不授 panelTurnAuthorized）', async () => {
    const { mgr, rec, steer, inject, followup } = makeMgrWithRecord({ busy: false, turnSenderId: 'OLD_USER' });

    const ok1 = await mgr.interjectToPeer('group', 'G1', '普通插话');
    expect(ok1).toBe(true);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(inject).not.toHaveBeenCalled();
    expect(followup).not.toHaveBeenCalled();
    expect(rec.turnSenderId).toBeUndefined();
    expect(rec.panelTurnAuthorized).toBe(false);
    expect(rec.turnOrigin).toBe('qq');

    // 复位为空闲后再以主人身份插话
    rec.turnActive = false;
    rec.turnDispatched = false;
    const ok2 = await mgr.interjectToPeer('group', 'G1', '主人指令插话', 'user', { asOwner: true });
    expect(ok2).toBe(true);
    expect(rec.turnSenderId).toBe('OWNER_1');
    expect(rec.panelTurnAuthorized).toBe(false);

    // 忙碌回合中用第二位主人插话 → 升级 turnSenderId 为 OWNER_2，仍不授 panelTurnAuthorized
    rec.turnActive = true;
    rec.turnDispatched = true;
    rec.turnSenderId = 'MEMBER_A';
    const ok3 = await mgr.interjectToPeer('group', 'G1', '主人中途授意', 'user', { asOwner: true, ownerOpenid: 'OWNER_2' });
    expect(ok3).toBe(true);
    expect(rec.turnSenderId).toBe('OWNER_2');
    expect(rec.panelTurnAuthorized).toBe(false);
  });

  it('无 steer 时：忙走 agent.inject（支持 asOwner 升级），闲走 agent.followup（支持 asOwner）', async () => {
    const busyCase = makeMgrWithRecord({ busy: true, turnSenderId: 'MEMBER_B', hasSteer: false });
    expect(await busyCase.mgr.interjectToPeer('group', 'G1', '无 steer 忙插话', 'user', { asOwner: true })).toBe(true);
    expect(busyCase.inject).toHaveBeenCalledTimes(1);
    expect(busyCase.followup).not.toHaveBeenCalled();
    expect(busyCase.rec.turnSenderId).toBe('OWNER_1');

    const idleCase = makeMgrWithRecord({ busy: false, hasSteer: false });
    expect(await idleCase.mgr.interjectToPeer('group', 'G1', '无 steer 闲插话', 'user', { asOwner: true, ownerOpenid: 'OWNER_2' })).toBe(true);
    expect(idleCase.followup).toHaveBeenCalledTimes(1);
    expect(idleCase.rec.turnSenderId).toBe('OWNER_2');
  });

  it('非法 ownerOpenid / 空白名单 / 空正文 / 会话不存在均 fail-closed 返回 false', async () => {
    const { mgr, steer } = makeMgrWithRecord({ owners: ['OWNER_1'] });
    expect(await mgr.interjectToPeer('group', 'G1', '假冒主人', 'user', { asOwner: true, ownerOpenid: 'EVIL' })).toBe(false);
    expect(await mgr.interjectToPeer('group', 'G1', '   ')).toBe(false);
    expect(await mgr.interjectToPeer('group', 'MISSING', 'hi')).toBe(false);
    expect(steer).not.toHaveBeenCalled();

    const noOwners = makeMgrWithRecord({ owners: [] });
    expect(await noOwners.mgr.interjectToPeer('group', 'G1', '无白名单', 'user', { asOwner: true })).toBe(false);
    expect(noOwners.steer).not.toHaveBeenCalled();
  });
});

describe('makeOutboundCtx — 出站扩展 ctx.appendInterject', () => {
  it('透传 text 与 { asOwner, ownerOpenid }，抛错时 fail-soft 返回 false', async () => {
    const spy = vi.fn(async (_t: string, _o?: { asOwner?: boolean; ownerOpenid?: string }) => true);
    const ctx = makeOutboundCtx('hello', { appendInterject: spy, logger: noopLogger });
    expect(await ctx.appendInterject?.('立刻重说', { asOwner: true, ownerOpenid: 'O1' })).toBe(true);
    expect(spy).toHaveBeenCalledWith('立刻重说', { asOwner: true, ownerOpenid: 'O1' });

    const errCtx = makeOutboundCtx('hello', {
      appendInterject: () => { throw new Error('boom'); },
      logger: noopLogger,
    });
    expect(await errCtx.appendInterject?.('boom')).toBe(false);
  });
});

describe('makeExtCaps — caps.appendInterject & caps.interjectTo（隔离 + 换代 + 主人身份）', () => {
  it('appendInterject 追踪 fork 后的新 rec.agent，支持 asOwner，且网关换代后失效', async () => {
    const ns = 'test-interject-ns-1';
    const scopeKey = buildGatewayEventScope({ settingsNs: ns, appId: 'appCap1', dataRoot: '/tmp/interject-1' });
    const gw1 = Symbol('gw1');
    setActiveGatewayOwner(scopeKey, gw1);

    const oldSteer = vi.fn();
    const newSteer = vi.fn();
    const rec: Record<string, unknown> = {
      sessionId: 'sid-fork-2',
      turnActive: true,
      turnActiveAt: Date.now(),
      turnDispatched: true,
      turnSenderId: 'MEMBER_X',
      agent: { steer: newSteer },
    };
    const fakeMgr = {
      config: { appId: 'appCap1', groupAdmin: { owners: ['OWN_A'] } },
      dataRoot: '/tmp/interject-1',
      getOwners: () => ['OWN_A'],
      findByPeer: vi.fn(() => rec),
      clearWebDirectTurn: vi.fn(),
    };
    registerSessionManager(ns, fakeMgr as never);
    registeredNs.push(ns);

    const caps = makeExtCaps({
      scope: 'group',
      peerId: 'G_CAP',
      appId: 'appCap1',
      dataRoot: '/tmp/interject-1',
      settingsNs: ns,
      gatewayOwnerToken: gw1,
      owners: ['OWN_A'],
      agent: { steer: oldSteer, followup: vi.fn() },
      logger: noopLogger,
    });

    // ① fork 换代后发给最新 rec.agent，并赋予主人身份
    expect(await caps.appendInterject('换代后插话', { asOwner: true })).toBe(true);
    expect(oldSteer).not.toHaveBeenCalled();
    expect(newSteer).toHaveBeenCalledTimes(1);
    expect(rec.turnSenderId).toBe('OWN_A');

    // ② 非法 ownerOpenid 拒绝
    expect(await caps.appendInterject('越权', { asOwner: true, ownerOpenid: 'NOT_OWNER' })).toBe(false);
    expect(newSteer).toHaveBeenCalledTimes(1);

    // ③ 网关热重建后旧能力包失效
    setActiveGatewayOwner(scopeKey, Symbol('gw2'));
    expect(await caps.appendInterject('过期包')).toBe(false);
    expect(newSteer).toHaveBeenCalledTimes(1);
  });

  it('interjectTo 严守本实例隔离、支持自动 getOrCreate 与 asOwner，非法 ownerOpenid 不触发 getOrCreate', async () => {
    const nsA = 'test-interject-ns-A';
    const nsB = 'test-interject-ns-B';
    const scopeA = buildGatewayEventScope({ settingsNs: nsA, appId: 'appA', dataRoot: '/tmp/interject-shared' });
    const gwA = Symbol('gwA');
    setActiveGatewayOwner(scopeA, gwA);

    const getOrCreateA = vi.fn(async () => ({}));
    const interjectA = vi.fn(async () => true);
    const interjectB = vi.fn(async () => true);

    registerSessionManager(nsA, {
      config: { appId: 'appA', groupAdmin: { owners: ['OWN_A1', 'OWN_A2'] } },
      dataRoot: '/tmp/interject-shared',
      getOwners: () => ['OWN_A1', 'OWN_A2'],
      findByPeer: vi.fn(() => undefined),
      getOrCreate: getOrCreateA,
      interjectToPeer: interjectA,
    } as never);
    registeredNs.push(nsA);

    registerSessionManager(nsB, {
      config: { appId: 'appB', groupAdmin: { owners: ['OWN_B1'] } },
      dataRoot: '/tmp/interject-shared',
      getOwners: () => ['OWN_B1'],
      findByPeer: vi.fn(() => ({})),
      interjectToPeer: interjectB,
    } as never);
    registeredNs.push(nsB);

    const capsA = makeExtCaps({
      appId: 'appA',
      dataRoot: '/tmp/interject-shared',
      settingsNs: nsA,
      gatewayOwnerToken: gwA,
      owners: ['OWN_A1', 'OWN_A2'],
      logger: noopLogger,
    });

    // ① 非法 ownerOpenid 在 getOrCreate 之前即被拒绝
    expect(await capsA.interjectTo('group', 'G_TARGET', '坏身份', { asOwner: true, ownerOpenid: 'OWN_B1' })).toBe(false);
    expect(getOrCreateA).not.toHaveBeenCalled();
    expect(interjectA).not.toHaveBeenCalled();
    expect(interjectB).not.toHaveBeenCalled();

    // ② 合法调用：自动重建并只路由到本实例 A，透传 { asOwner: true, ownerOpenid: 'OWN_A2' }
    expect(await capsA.interjectTo('group', 'G_TARGET', '跨会话主人插话', { asOwner: true, ownerOpenid: 'OWN_A2' })).toBe(true);
    expect(getOrCreateA).toHaveBeenCalledTimes(1);
    expect(interjectA).toHaveBeenCalledWith('group', 'G_TARGET', '跨会话主人插话', 'user', { asOwner: true, ownerOpenid: 'OWN_A2' });
    expect(interjectB).not.toHaveBeenCalled();
  });
});

describe('debounce.injectSynthetic({ interject: true, asOwner }) — 绕过防抖直达即时插话', () => {
  it('即使 debounce 开启且 busySendMode=queue，仍立刻走 interjectToPeer 并透传 asOwner；非法 ownerOpenid 同步返回 false', () => {
    const interjectToPeer = vi.fn(async () => true);
    const rec = {
      sessionKey: 'qqbot:appD:group:G_D',
      sessionId: 'sid-d1',
      turnActive: true,
      turnActiveAt: Date.now(),
      turnDispatched: true,
    };
    const mgr = {
      findByPeer: vi.fn(() => rec),
      interjectToPeer,
    } as never;
    const cfg = {
      appId: 'appD',
      groupAdmin: { owners: ['OWN_D1'] },
      behavior: { debounce: { enabled: true, silenceSec: 30, busySendMode: 'queue' } },
    } as never;

    let dispose: (() => void) | undefined;
    debounceLayer(cfg, mgr, noopLogger, new Map(), (fn) => { dispose = fn; });
    try {
      // 非法 ownerOpenid 同步返回 false
      const bad = injectSynthetic('group', 'G_D', '伪造', { interject: true, asOwner: true, ownerOpenid: 'NOPE' }, mgr);
      expect(bad).toBe(false);
      expect(interjectToPeer).not.toHaveBeenCalled();

      // 合法 asOwner: true 立刻调 interjectToPeer
      const ok = injectSynthetic('group', 'G_D', '任务完成请汇报', {
        senderName: '巡检员',
        interject: true,
        asOwner: true,
      }, mgr);
      expect(ok).toBe(true);
      expect(interjectToPeer).toHaveBeenCalledTimes(1);
      expect(interjectToPeer).toHaveBeenCalledWith('group', 'G_D', '[巡检员] 任务完成请汇报', 'user', { asOwner: true });
    } finally {
      dispose?.();
    }
  });
});
