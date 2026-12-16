import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildGatewayEventScope,
  clearGatewayEventListeners,
  dispatchGatewayEvent,
  MAX_LISTENERS_PER_BUCKET,
  registerGatewayEventListener,
  resolveGatewayEventBucketKey,
  setActiveGatewayOwner,
} from './ext-gateway-events.js';
import { makeExtCaps } from './ext-capabilities.js';
import { disposeStartupHooks, runStartupHooks } from './ext-hooks.js';

describe('ext-gateway-events 总线（实例隔离 / 代次清理 / 异常隔离）', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const r of roots.splice(0)) clearGatewayEventListeners(r);
  });

  it('精确事件匹配、通配符 *、退订与多实例 dataRoot 隔离', () => {
    const rA = 'D:\\tmp\\bot-a';
    const rB = 'D:\\tmp\\bot-b';
    roots.push(rA, rB);

    const seenA: string[] = [];
    const seenWild: string[] = [];
    const seenB: string[] = [];

    const offA = registerGatewayEventListener(rA, ['GROUP_MEMBER_ROLE_CHANGE'], (et) => { seenA.push(et); });
    const offWild = registerGatewayEventListener(rA, '*', (et) => { seenWild.push(et); });
    registerGatewayEventListener(rB, '*', (et) => { seenB.push(et); });

    dispatchGatewayEvent(rA, 'GROUP_MEMBER_ROLE_CHANGE', { group_openid: 'G1' });
    dispatchGatewayEvent(rA, 'FRIEND_ADD', { openid: 'U1' });
    expect(seenA).toEqual(['GROUP_MEMBER_ROLE_CHANGE']);
    expect(seenWild).toEqual(['GROUP_MEMBER_ROLE_CHANGE', 'FRIEND_ADD']);
    expect(seenB).toEqual([]);

    // 退订幂等，不影响其它监听
    offA();
    offA();
    dispatchGatewayEvent(rA, 'GROUP_MEMBER_ROLE_CHANGE', { group_openid: 'G1' });
    expect(seenA).toEqual(['GROUP_MEMBER_ROLE_CHANGE']);
    expect(seenWild).toHaveLength(3);
    offWild();
  });

  it('单个监听器同步抛错或异步 reject 不影响同批其它监听器', async () => {
    const r = 'D:\\tmp\\bot-iso';
    roots.push(r);
    const warn = vi.fn();
    const okCalls: string[] = [];

    registerGatewayEventListener(r, 'GROUP_MEMBER_ROLE_CHANGE', () => { throw new Error('sync boom'); }, { logger: { info() {}, warn, error() {}, debug() {} }, label: 'bad-sync' });
    registerGatewayEventListener(r, 'GROUP_MEMBER_ROLE_CHANGE', async () => { throw new Error('async boom'); }, { logger: { info() {}, warn, error() {}, debug() {} }, label: 'bad-async' });
    registerGatewayEventListener(r, 'GROUP_MEMBER_ROLE_CHANGE', (et) => { okCalls.push(et); });

    const matched = dispatchGatewayEvent(r, 'GROUP_MEMBER_ROLE_CHANGE', {});
    expect(matched).toBe(3);
    expect(okCalls).toEqual(['GROUP_MEMBER_ROLE_CHANGE']);
    await new Promise((res) => setTimeout(res, 20));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('按 ownerToken 精准清理旧网关监听，不误伤新网关监听', () => {
    const r = 'D:\\tmp\\bot-gen';
    roots.push(r);
    const oldTok = { gen: 1 };
    const newTok = { gen: 2 };
    const calls: string[] = [];

    registerGatewayEventListener(r, 'GROUP_MEMBER_ROLE_CHANGE', () => { calls.push('old'); }, { ownerToken: oldTok });
    registerGatewayEventListener(r, 'GROUP_MEMBER_ROLE_CHANGE', () => { calls.push('new'); }, { ownerToken: newTok });

    expect(clearGatewayEventListeners(r, oldTok)).toBe(1);
    dispatchGatewayEvent(r, 'GROUP_MEMBER_ROLE_CHANGE', {});
    expect(calls).toEqual(['new']);
  });

  it('同 profile 多实例共享同一 dataRoot 时，按 settingsNs + appId 严格隔离不串台（§26.3）', () => {
    const sharedRoot = 'D:\\tmp\\shared-cwd\\dshqqbot';
    const scopeA = { settingsNs: 'im-qqbot-2', appId: '190001', dataRoot: sharedRoot };
    const scopeB = { settingsNs: 'im-qqbot-3', appId: '190002', dataRoot: sharedRoot };
    const seenA: string[] = [];
    const seenB: string[] = [];

    const offA = registerGatewayEventListener(scopeA, 'GROUP_MEMBER_ROLE_CHANGE', (_et, d) => {
      seenA.push(String((d as { group_openid?: string })?.group_openid ?? ''));
    });
    const offB = registerGatewayEventListener(scopeB, 'GROUP_MEMBER_ROLE_CHANGE', (_et, d) => {
      seenB.push(String((d as { group_openid?: string })?.group_openid ?? ''));
    });

    try {
      dispatchGatewayEvent(scopeA, 'GROUP_MEMBER_ROLE_CHANGE', { group_openid: 'GA' });
      dispatchGatewayEvent(scopeB, 'GROUP_MEMBER_ROLE_CHANGE', { group_openid: 'GB' });
      expect(seenA).toEqual(['GA']);
      expect(seenB).toEqual(['GB']);
    } finally {
      offA();
      offB();
    }
  });
});

describe('caps.silentTo 与 hooks caps.onGatewayEvent 集成', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      clearGatewayEventListeners(d);
      try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('makeExtCaps.silentTo 走宿主注入实现且校验非法参数', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-caps-silent-'));
    dirs.push(dir);
    const silentSpy = vi.fn(async () => true);
    const caps = makeExtCaps({
      dataRoot: dir,
      silentTo: silentSpy,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });

    expect(await caps.silentTo('group', 'G1', '静默消息')).toBe(true);
    expect(silentSpy).toHaveBeenCalledWith('group', 'G1', '静默消息');

    // 非法 scope / 空内容直接返回 false 不调宿主
    expect(await caps.silentTo('invalid', 'G1', 'hi')).toBe(false);
    expect(await caps.silentTo('group', '', 'hi')).toBe(false);
    expect(await caps.silentTo('group', 'G1', '   ')).toBe(false);
    expect(silentSpy).toHaveBeenCalledTimes(1);
  });

  it('startup hook 通过 caps.onGatewayEvent 订阅 rawEvent + silentTo，且 disposeStartupHooks 自动退订', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-hook-gw-'));
    dirs.push(dir);
    const hooksDir = join(dir, '.qqbot-extensions', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(
      join(hooksDir, 'role-watch.mjs'),
      [
        'export async function run(env) {',
        '  env.caps.onGatewayEvent("GROUP_MEMBER_ROLE_CHANGE", async (et, data) => {',
        '    await env.caps.silentTo("group", data.group_openid, `hook:${et}:${data.member_openid}:${data.member_role}`);',
        '  });',
        '  return "subscribed";',
        '}',
      ].join('\n'),
      'utf8',
    );

    const silentCalls: Array<[string, string, string]> = [];
    const ownerToken = { id: 'gw-1' };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const summary = await runStartupHooks({
      dataRoot: dir,
      logger,
      ownerToken,
      silentTo: async (sc, pid, text) => {
        silentCalls.push([sc, pid, text]);
        return true;
      },
    });
    expect(summary.ok).toBe(1);

    dispatchGatewayEvent(dir, 'GROUP_MEMBER_ROLE_CHANGE', {
      group_openid: 'G_HOOK',
      member_openid: 'M_1',
      member_role: 'admin',
    });
    await vi.waitFor(() => expect(silentCalls).toHaveLength(1));
    expect(silentCalls[0]).toEqual(['group', 'G_HOOK', 'hook:GROUP_MEMBER_ROLE_CHANGE:M_1:admin']);

    // 卸载钩子后自动退订，后续事件不再触发
    await disposeStartupHooks(logger, dir, ownerToken);
    dispatchGatewayEvent(dir, 'GROUP_MEMBER_ROLE_CHANGE', {
      group_openid: 'G_HOOK',
      member_openid: 'M_2',
      member_role: 'member',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(silentCalls).toHaveLength(1);
  });

  it('makeExtCaps 默认实例（settingsNs 未显式传但有 appId）与 bootstrap 的 im-qqbot 作用域精确对齐且不与二号机串台', () => {
    const sharedRoot = 'D:\\tmp\\shared-caps-root';
    const seenDefault: string[] = [];
    const seenSecond: string[] = [];

    const capsDefault = makeExtCaps({
      dataRoot: sharedRoot,
      appId: '1900001',
      // 模拟默认实例 middleware-setup / ext-inbound 未显式传 settingsNs
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    const capsSecond = makeExtCaps({
      dataRoot: sharedRoot,
      settingsNs: 'im-qqbot-2',
      appId: '1900002',
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });

    const off1 = capsDefault.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', (_et, d) => {
      seenDefault.push(String((d as { member_openid?: string })?.member_openid ?? ''));
    });
    const off2 = capsSecond.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', (_et, d) => {
      seenSecond.push(String((d as { member_openid?: string })?.member_openid ?? ''));
    });

    try {
      dispatchGatewayEvent(
        { settingsNs: 'im-qqbot', appId: '1900001', dataRoot: sharedRoot },
        'GROUP_MEMBER_ROLE_CHANGE',
        { member_openid: 'M_DEFAULT' },
      );
      dispatchGatewayEvent(
        { settingsNs: 'im-qqbot-2', appId: '1900002', dataRoot: sharedRoot },
        'GROUP_MEMBER_ROLE_CHANGE',
        { member_openid: 'M_SECOND' },
      );
      expect(seenDefault).toEqual(['M_DEFAULT']);
      expect(seenSecond).toEqual(['M_SECOND']);
    } finally {
      off1();
      off2();
    }
  });

  it('非 hook 订阅自动继承活跃网关 ownerToken，热重建清理旧代不误伤新代；同批靠前监听退订后者不触发', () => {
    const scope = { settingsNs: 'im-qqbot-gen-test', appId: '190099', dataRoot: 'D:\\tmp\\gen-test' };
    const gen1 = { gen: 1 };
    const gen2 = { gen: 2 };
    const hits: string[] = [];

    setActiveGatewayOwner(scope, gen1);
    const caps1 = makeExtCaps({
      settingsNs: scope.settingsNs,
      appId: scope.appId,
      dataRoot: scope.dataRoot,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    let offB: () => void = () => {};
    caps1.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', () => {
      hits.push('g1-A');
      offB(); // 同步退订同批后续监听 B
    });
    offB = caps1.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', () => {
      hits.push('g1-B');
    });

    dispatchGatewayEvent(scope, 'GROUP_MEMBER_ROLE_CHANGE', {});
    expect(hits).toEqual(['g1-A']); // B 被同步退订后本轮不再触发

    // 网关重建：登记 gen2 并拆除 gen1 → gen1 的非 hook 监听应自动清掉，gen2 保留
    setActiveGatewayOwner(scope, gen2);
    const caps2 = makeExtCaps({
      settingsNs: scope.settingsNs,
      appId: scope.appId,
      dataRoot: scope.dataRoot,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    caps2.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', () => { hits.push('g2'); });

    clearGatewayEventListeners(scope, gen1);
    dispatchGatewayEvent(scope, 'GROUP_MEMBER_ROLE_CHANGE', {});
    expect(hits).toEqual(['g1-A', 'g2']);

    clearGatewayEventListeners(scope);
  });

  it('silentTo 参数转换抛错与 onGatewayEvent 回调异常均返回降级结果并写入 ext-deliver.log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-caps-log-'));
    dirs.push(dir);
    const scope = { settingsNs: 'im-qqbot-log-test', appId: '190088', dataRoot: dir };
    const caps = makeExtCaps({
      settingsNs: scope.settingsNs,
      appId: scope.appId,
      dataRoot: dir,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });

    // ① 恶意对象 peerId.toString() 抛错 → 不 reject、返回 false 并留痕
    const badPeer = { toString() { throw new Error('boom-peer'); } } as unknown as string;
    expect(await caps.silentTo('group', badPeer, 'hello')).toBe(false);

    // ② onGatewayEvent 回调同步抛错与异步 reject → 总线隔离且写入 ext-deliver.log
    const off1 = caps.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', () => { throw new Error('cb-sync-err'); });
    const off2 = caps.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', async () => { throw new Error('cb-async-err'); });
    try {
      dispatchGatewayEvent(scope, 'GROUP_MEMBER_ROLE_CHANGE', {});
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      off1();
      off2();
      clearGatewayEventListeners(scope);
    }

    const logContent = readFileSync(join(dir, '.qqbot', 'ext-deliver.log'), 'utf8');
    expect(logContent).toContain('boom-peer');
    expect(logContent).toContain('cb-sync-err');
    expect(logContent).toContain('cb-async-err');
  });

  it('buildGatewayEventScope 对齐 bootstrap/hooks/caps 三端作用域且兼容带空白 appId', () => {
    const sBoot = buildGatewayEventScope({ settingsNs: 'im-qqbot', appId: '190001', dataRoot: 'D:\\a' });
    const sCaps = buildGatewayEventScope({ settingsNs: undefined, appId: ' 190001 ', dataRoot: 'D:\\a' });
    expect(resolveGatewayEventBucketKey(sBoot)).toBe('ns:im-qqbot');
    expect(resolveGatewayEventBucketKey(sCaps)).toBe('ns:im-qqbot');
    const s2 = buildGatewayEventScope({ settingsNs: 'im-qqbot-2', appId: '', dataRoot: 'D:\\a' });
    expect(resolveGatewayEventBucketKey(s2)).toBe('ns:im-qqbot-2');
  });

  it('网关换代后撤销旧非 hook 能力包的延迟订阅与静默写入权限，且达监听上限时写入 ext-deliver.log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-caps-stale-'));
    dirs.push(dir);
    const scope = { settingsNs: 'im-qqbot-stale-gen', appId: '190077', dataRoot: dir };
    const gen1 = { gen: 1 };
    const gen2 = { gen: 2 };
    const hits: string[] = [];

    setActiveGatewayOwner(scope, gen1);
    const staleCaps = makeExtCaps({
      settingsNs: scope.settingsNs,
      appId: scope.appId,
      dataRoot: dir,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });

    // 热重建切换到 gen2 并清理 gen1
    setActiveGatewayOwner(scope, gen2);
    clearGatewayEventListeners(scope, gen1);

    // 旧能力包跨代尝试延迟订阅与静默写入 → 一律拒绝并留痕，不挂入 gen2
    staleCaps.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', () => { hits.push('stale'); });
    expect(await staleCaps.silentTo('group', 'G1', 'stale write')).toBe(false);
    dispatchGatewayEvent(scope, 'GROUP_MEMBER_ROLE_CHANGE', {});
    expect(hits).toEqual([]);

    // 新能力包打满监听上限后再注册一条 → 拒绝并写入 ext-deliver.log
    const freshCaps = makeExtCaps({
      settingsNs: scope.settingsNs,
      appId: scope.appId,
      dataRoot: dir,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    for (let i = 0; i < MAX_LISTENERS_PER_BUCKET; i++) {
      freshCaps.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', () => {});
    }
    freshCaps.onGatewayEvent('GROUP_MEMBER_ROLE_CHANGE', () => {});
    clearGatewayEventListeners(scope);

    const logContent = readFileSync(join(dir, '.qqbot', 'ext-deliver.log'), 'utf8');
    expect(logContent).toContain('网关代次已卸载，拒绝延迟订阅');
    expect(logContent).toContain('网关代次已卸载，拒绝跨代静默写入');
    expect(logContent).toContain(`上限 ${MAX_LISTENERS_PER_BUCKET}`);
  });
});
