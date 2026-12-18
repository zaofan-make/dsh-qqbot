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

  it('v3 M1 + 回滚 + 降级保真 + webTurnSilent 解除：预占位窗口不抢跑 steer、抛错回滚 turnSenderId、忙 followup 拒 asOwner、QQ 插话进 Web 回合置 interjectLifted', async () => {
    // ① 预占位窗口（turnActive=true, turnDispatched=false）：非主人走 inject 不调 steer 且不置 turnDispatched；asOwner 直接拒绝
    const pre = makeMgrWithRecord({ busy: false, turnSenderId: undefined });
    pre.rec.turnActive = true;
    pre.rec.turnActiveAt = Date.now();
    pre.rec.turnDispatched = false;
    expect(await pre.mgr.interjectToPeer('group', 'G1', '预占位普通插话')).toBe(true);
    expect(pre.steer).not.toHaveBeenCalled();
    expect(pre.inject).toHaveBeenCalledTimes(1);
    expect(pre.rec.turnDispatched).toBe(false);
    expect(await pre.mgr.interjectToPeer('group', 'G1', '预占位主人插话', 'user', { asOwner: true })).toBe(false);

    // ② 宿主 steer 抛错 → 完整回滚 turnSenderId，不残留错误主人归属
    const boom = makeMgrWithRecord({ busy: true, turnSenderId: 'MEMBER_ORIG' });
    boom.steer!.mockImplementation(() => { throw new Error('driver error'); });
    expect(await boom.mgr.interjectToPeer('group', 'G1', '抛错插话', 'user', { asOwner: true })).toBe(false);
    expect(boom.rec.turnSenderId).toBe('MEMBER_ORIG');

    // ③ 仅支持 followup 且当前回合忙碌 → 请求 asOwner 必须 fail-closed 返回 false，不得静默丢身份
    const onlyFollowup = makeMgrWithRecord({ busy: true, turnSenderId: 'MEMBER_Z', hasSteer: false, hasInject: false });
    expect(await onlyFollowup.mgr.interjectToPeer('group', 'G1', '忙降级', 'user', { asOwner: true })).toBe(false);
    expect(onlyFollowup.followup).not.toHaveBeenCalled();
    expect(onlyFollowup.rec.turnSenderId).toBe('MEMBER_Z');

    // ④ QQ 合成插话进正在跑的 Web 回合 → 同步置 interjectLifted=true 解除 webTurnSilent，但不刷新 lastInboundAt
    const webTurn = makeMgrWithRecord({ busy: true, turnSenderId: 'OWNER_1' });
    webTurn.rec.turnOrigin = 'external';
    webTurn.rec.interjectLifted = false;
    webTurn.rec.lastInboundAt = 12345;
    expect(await webTurn.mgr.interjectToPeer('group', 'G1', 'QQ 侧插话')).toBe(true);
    expect(webTurn.rec.interjectLifted).toBe(true);
    expect(webTurn.rec.lastInboundAt).toBe(12345);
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
      owners: ['OWN_A'],
      agent: { steer: oldSteer, followup: vi.fn() },
      logger: noopLogger,
    });

    // ① fork 换代后发给最新 rec.agent，并赋予主人身份
    expect(await caps.appendInterject('换代后插话', { asOwner: true })).toBe(true);
    expect(oldSteer).not.toHaveBeenCalled();
    expect(newSteer).toHaveBeenCalledTimes(1);
    expect(rec.turnSenderId).toBe('OWN_A');

    // ② 非法 ownerOpenid 与不可字符串化对象均 fail-closed 返回 false（不拒绝 Promise）
    expect(await caps.appendInterject('越权', { asOwner: true, ownerOpenid: 'NOT_OWNER' })).toBe(false);
    expect(await caps.appendInterject(Object.create(null) as never)).toBe(false);
    expect(newSteer).toHaveBeenCalledTimes(1);

    // ③ 网关热重建后旧能力包失效
    setActiveGatewayOwner(scopeKey, Symbol('gw2'));
    expect(await caps.appendInterject('过期包')).toBe(false);
    expect(newSteer).toHaveBeenCalledTimes(1);

    // ④ 会话记录已回收时拒绝向悬空 baseAgent 投递；无坐标且请求 asOwner 时同样拒绝
    const scopeKey2 = buildGatewayEventScope({ settingsNs: ns, appId: 'appCap1', dataRoot: '/tmp/interject-1' });
    setActiveGatewayOwner(scopeKey2, Symbol('gw3'));
    fakeMgr.findByPeer = vi.fn(() => undefined as never);
    const detachedSteer = vi.fn();
    const capsDetached = makeExtCaps({
      scope: 'group',
      peerId: 'G_GONE',
      appId: 'appCap1',
      dataRoot: '/tmp/interject-1',
      settingsNs: ns,
      owners: ['OWN_A'],
      agent: { steer: detachedSteer },
      logger: noopLogger,
    });
    expect(await capsDetached.appendInterject('不应发给悬空 agent')).toBe(false);
    expect(detachedSteer).not.toHaveBeenCalled();

    const capsNoCoord = makeExtCaps({
      owners: ['OWN_A'],
      agent: { steer: detachedSteer },
      logger: noopLogger,
    });
    expect(await capsNoCoord.appendInterject('无记录不能绑主人', { asOwner: true })).toBe(false);
    expect(detachedSteer).not.toHaveBeenCalled();
  });

  it('interjectTo 严守本实例隔离、支持自动 getOrCreate 与 asOwner，getOrCreate 后重查代次，非法 ownerOpenid 不触发 getOrCreate', async () => {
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

    // ③ getOrCreate 等待期间网关换代 → 完成后重查代次拒绝投递
    getOrCreateA.mockImplementationOnce(async () => {
      setActiveGatewayOwner(scopeA, Symbol('gwA-next'));
      return {};
    });
    expect(await capsA.interjectTo('group', 'G_TARGET', '重建期间卸载')).toBe(false);
    expect(interjectA).toHaveBeenCalledTimes(1);
  });
});

describe('debounce.injectSynthetic({ interject: true, asOwner }) — 绕过防抖直达即时插话', () => {
  it('即使 debounce 开启且 busySendMode=queue，仍立刻走 interjectToPeer 并透传 asOwner；纯空白正文与多实例缺 owner 拒绝', () => {
    const interjectToPeer = vi.fn(async () => true);
    const rec = {
      sessionKey: 'qqbot:appD:group:G_D',
      sessionId: 'sid-d1',
      turnActive: true,
      turnActiveAt: Date.now(),
      turnDispatched: true,
    };
    const mgr = {
      getOwners: () => ['OWN_D1'],
      findByPeer: vi.fn(() => rec),
      interjectToPeer,
    } as never;
    const mgr2 = {
      getOwners: () => ['OWN_D2'],
      findByPeer: vi.fn(() => undefined),
      interjectToPeer: vi.fn(async () => true),
    } as never;
    const cfg = {
      appId: 'appD',
      groupAdmin: { owners: ['OWN_D1'] },
      behavior: { debounce: { enabled: true, silenceSec: 30, busySendMode: 'queue' } },
    } as never;

    let dispose1: (() => void) | undefined;
    let dispose2: (() => void) | undefined;
    debounceLayer(cfg, mgr, noopLogger, new Map(), (fn) => { dispose1 = fn; });
    debounceLayer({ ...cfg, appId: 'appD2' } as never, mgr2, noopLogger, new Map(), (fn) => { dispose2 = fn; });
    try {
      // 多实例下省略 owner → 拒绝（绝不猜第一个实例）
      expect(injectSynthetic('group', 'G_D', '多实例无 owner', { interject: true })).toBe(false);
      // 带 senderName 但正文纯空白 → 拒绝（绝不发孤立 [巡检员]）
      expect(injectSynthetic('group', 'G_D', '   ', { senderName: '巡检员', interject: true }, mgr)).toBe(false);
      // 非法 ownerOpenid 同步返回 false
      expect(injectSynthetic('group', 'G_D', '伪造', { interject: true, asOwner: true, ownerOpenid: 'NOPE' }, mgr)).toBe(false);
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
      dispose1?.();
      dispose2?.();
    }
  });
});
