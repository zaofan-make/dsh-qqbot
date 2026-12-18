/**
 * menu-seed + switch-watch + silentOnly 综合回归测试（2026-12-18）
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_C2C_MENU_SWITCHES,
  SEED_SWITCH_NO_WAKE,
  SEED_SWITCH_WEB_SEARCH,
  maybeSeedDefaultPrivateMenu,
  type MenuSeedApiLike,
} from './menu-seed.js';
import { handleInbound } from '../transport/inbound.js';
import {
  pushAggImage,
  pendingAggImages,
  clearAggImages,
  prepareAggregateBlocks,
  setImageAggregateHooks,
  resetImageAggregateHooksForTest,
} from './image-aggregate.js';
import { getHistoryStore, historyGroupKey, consumeGroupHistory } from './history-store.js';
import { debounceLayer } from '../gateway/debounce.js';
import type { MenuConfig, MenuItem } from '../api/group-admin.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'qqbot-menu-seed-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  resetImageAggregateHooksForTest();
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('maybeSeedDefaultPrivateMenu — 连接成功自动铺设私聊默认开关菜单', () => {
  it('全新机器人（GET 返回 {}）→ 写入 2 个默认开关，二次启动零网络请求不再重复配置', async () => {
    const dataRoot = makeTmpDir();
    let putBody: MenuConfig | undefined;
    const getMenu = vi.fn(async () => ({ ok: true as const, data: {} }));
    const updateMenu = vi.fn(async (m: MenuConfig) => {
      putBody = m;
      return { ok: true as const, data: { version: 1 } };
    });
    const api: MenuSeedApiLike = { getMenu, updateMenu };

    const r1 = await maybeSeedDefaultPrivateMenu({ appId: '1900001', dataRoot, api });
    expect(r1).toEqual({
      outcome: 'seeded',
      addedIds: [SEED_SWITCH_NO_WAKE, SEED_SWITCH_WEB_SEARCH],
      existingCount: 0,
    });
    expect(getMenu).toHaveBeenCalledTimes(1);
    expect(updateMenu).toHaveBeenCalledTimes(1);
    expect(putBody?.items).toEqual([...DEFAULT_C2C_MENU_SWITCHES]);

    // 即使后续用户把菜单清空了，本地一次生效标记仍拦截（不发任何网络请求）
    const r2 = await maybeSeedDefaultPrivateMenu({ appId: '1900001', dataRoot, api });
    expect(r2).toEqual({ outcome: 'already-seeded-local' });
    expect(getMenu).toHaveBeenCalledTimes(1);
    expect(updateMenu).toHaveBeenCalledTimes(1);

    // 同一 dataRoot 下不同 appId 互不影响
    const rOther = await maybeSeedDefaultPrivateMenu({ appId: '1900002', dataRoot, api });
    expect(rOther.outcome).toBe('seeded');
    expect(getMenu).toHaveBeenCalledTimes(2);
  });

  it('已有用户菜单未满（3 项 / 9 项）→ 完整保留原有项，仅追加剩余槽位能放下的开关', async () => {
    const dataRoot = makeTmpDir();
    const userItems3: MenuItem[] = [
      { name: '帮助', type: 'send_message', send_message: '/help' },
      { name: '官网', type: 'link', link: 'https://example.com' },
      { name: '状态', type: 'send_message', send_message: '/status' },
    ];
    let saved3: MenuItem[] = [];
    const r3 = await maybeSeedDefaultPrivateMenu({
      appId: '1900010',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: { version: 3, menu: { items: userItems3 } } })),
        updateMenu: vi.fn(async (m) => { saved3 = m.items; return { ok: true as const, data: { version: 4 } }; }),
      },
    });
    expect(r3).toEqual({ outcome: 'seeded', addedIds: [SEED_SWITCH_NO_WAKE, SEED_SWITCH_WEB_SEARCH], existingCount: 3 });
    expect(saved3).toHaveLength(5);
    expect(saved3.slice(0, 3)).toEqual(userItems3);

    // 已有 9 项 → 只剩 1 槽位 → 只追加第 1 项（不唤醒AI），总长不超过 10
    const userItems9: MenuItem[] = Array.from({ length: 9 }, (_, i) => ({
      name: `项${i + 1}`,
      type: 'send_message' as const,
      send_message: `/c${i + 1}`,
    }));
    let saved9: MenuItem[] = [];
    const r9 = await maybeSeedDefaultPrivateMenu({
      appId: '1900011',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: { version: 5, menu: { items: userItems9 } } })),
        updateMenu: vi.fn(async (m) => { saved9 = m.items; return { ok: true as const, data: { version: 6 } }; }),
      },
    });
    expect(r9).toEqual({ outcome: 'seeded', addedIds: [SEED_SWITCH_NO_WAKE], existingCount: 9 });
    expect(saved9).toHaveLength(10);
    expect(saved9[9]?.switch?.switch_id).toBe(SEED_SWITCH_NO_WAKE);
  });

  it('菜单已满（10 项）→ 不调用 PUT，记录一次生效状态', async () => {
    const dataRoot = makeTmpDir();
    const fullItems: MenuItem[] = Array.from({ length: 10 }, (_, i) => ({
      name: `满${i + 1}`,
      type: 'send_message' as const,
      send_message: `/f${i + 1}`,
    }));
    const updateMenu = vi.fn(async () => ({ ok: true as const, data: { version: 2 } }));
    const r = await maybeSeedDefaultPrivateMenu({
      appId: '1900020',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: { version: 1, menu: { items: fullItems } } })),
        updateMenu,
      },
    });
    expect(r).toEqual({ outcome: 'full', existingCount: 10 });
    expect(updateMenu).not.toHaveBeenCalled();

    // 再次调用直接走本地标记
    const r2 = await maybeSeedDefaultPrivateMenu({
      appId: '1900020',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: {} })),
        updateMenu,
      },
    });
    expect(r2).toEqual({ outcome: 'already-seeded-local' });
  });

  it('跨设备防重复：无本地标记但线上菜单非空且已含插件开关 ID（哪怕只剩其一）→ 跳过 PUT 并补记本地状态', async () => {
    const dataRoot = makeTmpDir();
    const updateMenu = vi.fn(async () => ({ ok: true as const, data: { version: 2 } }));
    const existing: MenuItem[] = [
      { name: '帮助', type: 'send_message', send_message: '/help' },
      { name: '不唤醒AI', type: 'switch', switch: { switch_id: SEED_SWITCH_NO_WAKE, default: false } },
    ];
    const r = await maybeSeedDefaultPrivateMenu({
      appId: '1900030',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: { version: 2, menu: { items: existing } } })),
        updateMenu,
      },
    });
    expect(r).toEqual({ outcome: 'already-present', existingCount: 2 });
    expect(updateMenu).not.toHaveBeenCalled();
    expect(existsSync(join(dataRoot, '.qqbot', 'menu-seed-state.json'))).toBe(true);
  });

  it('GET 失败或返回结构异常（如 menu 为数组）→ 不覆盖也不记本地完成标记，下次可重试', async () => {
    const dataRoot = makeTmpDir();
    const updateMenu = vi.fn(async () => ({ ok: true as const, data: { version: 1 } }));

    const rErr = await maybeSeedDefaultPrivateMenu({
      appId: '1900040',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: false as const, err: { code: 'TIMEOUT', human: '超时' } })),
        updateMenu,
      },
    });
    expect(rErr.outcome).toBe('get-failed');
    expect(updateMenu).not.toHaveBeenCalled();

    const rBad = await maybeSeedDefaultPrivateMenu({
      appId: '1900040',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: { menu: [] } as never })),
        updateMenu,
      },
    });
    expect(rBad.outcome).toBe('get-failed');
    expect(updateMenu).not.toHaveBeenCalled();

    // 恢复正常后可成功重试
    const rOk = await maybeSeedDefaultPrivateMenu({
      appId: '1900040',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: {} })),
        updateMenu,
      },
    });
    expect(rOk.outcome).toBe('seeded');
    expect(updateMenu).toHaveBeenCalledTimes(1);
  });

  it('同 appId 并发触发只执行一次 GET/PUT（单飞锁）', async () => {
    const dataRoot = makeTmpDir();
    let resolveGet!: () => void;
    const getWait = new Promise<void>((r) => { resolveGet = r; });
    const getMenu = vi.fn(async () => {
      await getWait;
      return { ok: true as const, data: {} };
    });
    const updateMenu = vi.fn(async () => ({ ok: true as const, data: { version: 1 } }));
    const api: MenuSeedApiLike = { getMenu, updateMenu };

    const p1 = maybeSeedDefaultPrivateMenu({ appId: '1900050', dataRoot, api });
    const p2 = maybeSeedDefaultPrivateMenu({ appId: '1900050', dataRoot, api });
    resolveGet();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.outcome).toBe('seeded');
    expect(r2.outcome).toBe('seeded');
    expect(getMenu).toHaveBeenCalledTimes(1);
    expect(updateMenu).toHaveBeenCalledTimes(1);
  });
});

describe('examples/ext-inbound/switch-watch.mjs 行为与自动铺设白名单', () => {
  it('已加入 extension-store.ts 自动铺设白名单且文件存在', () => {
    const extPath = fileURLToPath(new URL('../../examples/ext-inbound/switch-watch.mjs', import.meta.url));
    expect(existsSync(extPath)).toBe(true);
    const storeSrc = readFileSync(fileURLToPath(new URL('./extension-store.ts', import.meta.url)), 'utf8');
    expect(storeSrc).toContain("'switch-watch.mjs'");
  });

  it('no_wake=1 调用 ctx.silentOnly（含纯图无正文），web_search=1 按身份拼前缀，斜杠命令跳过', async () => {
    const modUrl = pathToFileURL(fileURLToPath(new URL('../../examples/ext-inbound/switch-watch.mjs', import.meta.url))).href;
    const mod = await import(modUrl) as {
      onInbound: (ctx: Record<string, unknown>, next: () => Promise<void>) => Promise<void>;
    };

    // ① 纯图 + no_wake=1 → 调 silentOnly 且照常 next()，不改写正文
    const silentOnly = vi.fn(() => true);
    const rewrite = vi.fn(() => true);
    const next1 = vi.fn(async () => {});
    await mod.onInbound({
      message: { kind: 'c2c', content: '', messageScene: { ext: ['no_wake=1'] } },
      isOwner: true,
      silentOnly,
      rewrite,
    }, next1);
    expect(silentOnly).toHaveBeenCalledTimes(1);
    expect(rewrite).not.toHaveBeenCalled();
    expect(next1).toHaveBeenCalledTimes(1);

    // ② no_wake=1 与 web_search=1 同时开 → 优先静默，不拼搜索前缀
    silentOnly.mockClear();
    rewrite.mockClear();
    const next2 = vi.fn(async () => {});
    await mod.onInbound({
      message: { kind: 'c2c', content: '补充说明', messageScene: { ext: ['no_wake=1', 'web_search=1'] } },
      isOwner: true,
      silentOnly,
      rewrite,
    }, next2);
    expect(silentOnly).toHaveBeenCalledTimes(1);
    expect(rewrite).not.toHaveBeenCalled();
    expect(next2).toHaveBeenCalledTimes(1);

    // ③ 仅 web_search=1（主人 / 普通用户）→ 区分身份拼前缀
    const rewrittenTexts: string[] = [];
    const rewriteCap = vi.fn((o: { text?: string }) => { rewrittenTexts.push(String(o?.text ?? '')); return true; });
    await mod.onInbound({
      message: { kind: 'c2c', content: '杭州天气', messageScene: { ext: ['web_search=1'] } },
      isOwner: true,
      silentOnly,
      rewrite: rewriteCap,
    }, async () => {});
    await mod.onInbound({
      message: { kind: 'c2c', content: '北京天气', messageScene: { ext: ['search=1'] } },
      isOwner: false,
      silentOnly,
      rewrite: rewriteCap,
    }, async () => {});
    expect(rewrittenTexts).toEqual(['【主人打开了联网搜索】杭州天气', '【用户打开了联网搜索】北京天气']);

    // ④ 斜杠命令（即使开着 no_wake=1 / web_search=1）一律跳过
    silentOnly.mockClear();
    rewriteCap.mockClear();
    const nextCmd = vi.fn(async () => {});
    await mod.onInbound({
      message: { kind: 'c2c', content: '/tools-reload', messageScene: { ext: ['no_wake=1', 'web_search=1'] } },
      isOwner: true,
      silentOnly,
      rewrite: rewriteCap,
    }, nextCmd);
    expect(silentOnly).not.toHaveBeenCalled();
    expect(rewriteCap).not.toHaveBeenCalled();
    expect(nextCmd).toHaveBeenCalledTimes(1);

    // ⑤ 未知开关 ID（foo_flag=1）忽略不改写正文；silentOnly 返回 false 时退回 silentInto + annihilate 并调 next() 终止链路
    rewriteCap.mockClear();
    const nextUnknown = vi.fn(async () => {});
    await mod.onInbound({
      message: { kind: 'c2c', content: '你好', messageScene: { ext: ['foo_flag=1'] } },
      isOwner: true,
      silentOnly,
      rewrite: rewriteCap,
    }, nextUnknown);
    expect(rewriteCap).not.toHaveBeenCalled();
    expect(nextUnknown).toHaveBeenCalledTimes(1);

    const silentInto = vi.fn(() => true);
    const annihilate = vi.fn(() => true);
    const nextFallback = vi.fn(async () => {});
    await mod.onInbound({
      message: { kind: 'c2c', content: '补充图说明', messageScene: { ext: ['no_wake=1'] } },
      isOwner: true,
      silentOnly: vi.fn(() => false),
      silentInto,
      annihilate,
    }, nextFallback);
    expect(silentInto).toHaveBeenCalledTimes(1);
    expect(annihilate).toHaveBeenCalledTimes(1);
    expect(nextFallback).toHaveBeenCalledTimes(1);
  });
});

describe('handleInbound qqInboundSilentOnly — 仅静默入站不唤醒 AI', () => {
  const logger = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };

  it('空闲已有会话走 session.append 不唤醒；忙碌或新会话走 agent.inject 不唤醒；forceWake 优先于 silentOnly', async () => {
    const appendFn = vi.fn(() => ({ seq: 10 }));
    const injectFn = vi.fn();
    const followupFn = vi.fn();

    const makeRec = (opts: { busy?: boolean; hasPersona?: boolean }) => ({
      sessionKey: 'qqbot:app1:c2c:U_1',
      sessionId: 'sid-1',
      scope: 'c2c',
      peerId: 'U_1',
      turnActive: opts.busy === true,
      turnDispatched: opts.busy === true,
      turnSenderId: undefined,
      panelTurnAuthorized: false,
      agent: {
        whenIdle: vi.fn(async () => {}),
        inject: injectFn,
        followup: followupFn,
        session: {
          log: opts.hasPersona === false ? [] : [{ type: 'system/message' }],
          append: appendFn,
        },
      },
    });

    let activeRec = makeRec({ busy: false, hasPersona: true });
    const mockMgr = {
      findByPeer: vi.fn(() => activeRec),
      getOrCreate: vi.fn(async () => activeRec),
      ensureChannelTools: vi.fn(async () => {}),
      ensureChannelContext: vi.fn(async () => {}),
      ensureGroupRules: vi.fn(async () => {}),
    } as never;
    const cfg = { appId: 'app1', outboundMode: 'normal', groupAdmin: { owners: ['U_1'] } } as never;

    // ① 空闲已有会话 → session.append，不调 followup
    const res1: { dispatched: boolean; reason?: string } = { dispatched: true };
    await handleInbound({
      kind: 'c2c', senderId: 'U_1', senderName: '主人', content: '这是第一张图说明',
      messageId: 'm1', timestamp: new Date().toISOString(), msgType: 0,
    }, mockMgr, cfg, logger, { qqInboundSilentOnly: true, qqInboundSilentOnlyReason: '不唤醒AI', qqInboundResult: res1 });
    expect(appendFn).toHaveBeenCalledTimes(1);
    expect(followupFn).not.toHaveBeenCalled();
    expect(res1).toEqual({ dispatched: false, reason: 'silent-only' });

    // ② 全新会话（surface 为空，人设未落盘）→ 降级 agent.inject，不调 session.append 也不调 followup
    appendFn.mockClear();
    injectFn.mockClear();
    followupFn.mockClear();
    activeRec = makeRec({ busy: false, hasPersona: false });
    await handleInbound({
      kind: 'c2c', senderId: 'U_1', senderName: '主人', content: '新会话第一条说明',
      messageId: 'm2', timestamp: new Date().toISOString(), msgType: 0,
    }, mockMgr, cfg, logger, { qqInboundSilentOnly: true });
    expect(appendFn).not.toHaveBeenCalled();
    expect(injectFn).toHaveBeenCalledTimes(1);
    expect(followupFn).not.toHaveBeenCalled();

    // ③ 忙碌回合中 → 走 agent.inject，不调 session.append 也不调 followup
    appendFn.mockClear();
    injectFn.mockClear();
    followupFn.mockClear();
    activeRec = makeRec({ busy: true, hasPersona: true });
    await handleInbound({
      kind: 'c2c', senderId: 'U_1', senderName: '主人', content: '忙时静默补充',
      messageId: 'm3', timestamp: new Date().toISOString(), msgType: 0,
    }, mockMgr, cfg, logger, { qqInboundSilentOnly: true });
    expect(appendFn).not.toHaveBeenCalled();
    expect(injectFn).toHaveBeenCalledTimes(1);
    expect(followupFn).not.toHaveBeenCalled();

    // ④ forceWake 与 silentOnly 同时置位 → 强唤醒优先（调 followup）
    appendFn.mockClear();
    injectFn.mockClear();
    followupFn.mockClear();
    activeRec = makeRec({ busy: false, hasPersona: true });
    await handleInbound({
      kind: 'c2c', senderId: 'U_1', senderName: '主人', content: '紧急消息',
      messageId: 'm4', timestamp: new Date().toISOString(), msgType: 0,
    }, mockMgr, cfg, logger, { qqInboundSilentOnly: true, qqInboundForceWake: true });
    expect(followupFn).toHaveBeenCalledTimes(1);
  });

  it('复审 Major #1 + Minor #5：silentOnly 在写入前构建多模态图片块、不置 turnActive、并归还上游冷却', async () => {
    const dataRoot = makeTmpDir();
    // 准备一张真实 1x1 PNG 供 buildAggregateBlocks 拼接为多模态图片块
    const imgPath = join(dataRoot, 'tiny.png');
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(imgPath, png1x1);

    const appendedMsgs: unknown[] = [];
    const appendFn = vi.fn((_type: string, msg: unknown) => {
      appendedMsgs.push(msg);
      return { seq: 11 };
    });
    const followupFn = vi.fn();
    const restoreCooldown = vi.fn();

    const activeRec = {
      sessionKey: 'qqbot:appImg:group:G_SILENT_IMG',
      sessionId: 'sid-img-1',
      scope: 'group',
      peerId: 'G_SILENT_IMG',
      turnActive: false,
      turnDispatched: false,
      turnSenderId: undefined,
      panelTurnAuthorized: false,
      agent: {
        whenIdle: vi.fn(async () => {}),
        inject: vi.fn(),
        followup: followupFn,
        model: { capabilities: { input: ['text', 'image'] } },
        session: {
          log: [{ type: 'system/message' }],
          append: appendFn,
        },
      },
    };
    const mockMgr = {
      findByPeer: vi.fn(() => activeRec),
      getOrCreate: vi.fn(async () => activeRec),
      ensureChannelTools: vi.fn(async () => {}),
      ensureChannelContext: vi.fn(async () => {}),
      ensureGroupRules: vi.fn(async () => {}),
    } as never;
    const cfg = {
      appId: 'appImg',
      dataRoot,
      outboundMode: 'normal',
      groupAdmin: { owners: ['U_1'] },
      imageAggregate: { enabled: true, max: 4 },
    } as never;

    setImageAggregateHooks({
      probeImageInput: async () => true,
      saveImage: async (_data, mediaType) => ({
        attachment: { id: 'att-silent-1', mediaType, size: png1x1.length },
        width: 1,
        height: 1,
      }),
    });
    pushAggImage('group:G_SILENT_IMG', imgPath, '主人', 4);

    await handleInbound({
      kind: 'group',
      groupOpenid: 'G_SILENT_IMG',
      senderId: 'U_1',
      senderName: '主人',
      content: '静默附带图片说明',
      messageId: 'm-img-1',
      timestamp: new Date().toISOString(),
      msgType: 0,
    }, mockMgr, cfg, logger, {
      qqInboundSilentOnly: true,
      qqCooldownRollback: { prev: 0, restore: restoreCooldown },
    });

    expect(appendFn).toHaveBeenCalledTimes(1);
    expect(followupFn).not.toHaveBeenCalled();
    // 红线：绝不能在静默分支里把 turnActive 置 true
    expect(activeRec.turnActive).toBe(false);
    // 归还上游占用的群回复冷却
    expect(restoreCooldown).toHaveBeenCalledTimes(1);
    // 写入的消息包含多模态图片块（不仅仅是纯文本）
    const written = appendedMsgs[0] as { content?: Array<{ type?: string }> } | undefined;
    expect(Array.isArray(written?.content)).toBe(true);
    expect(written?.content?.some((b) => b.type === 'image')).toBe(true);
  });
});

describe('PR #155 复审回归：menu-seed 严格结构校验 / 旧版 switch-watch 保护 / 重连补跑 / debounce 静默排队', () => {
  it('复审 Major #3：拒绝含未知字段的菜单响应（{ menu: { buttons: [] } } / { version: 1, items: [] }），不调用 PUT 也不写标记', async () => {
    const dataRoot = makeTmpDir();
    const updateMenu = vi.fn(async () => ({ ok: true as const, data: { version: 1 } }));

    const rButtons = await maybeSeedDefaultPrivateMenu({
      appId: '1900061',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: { menu: { buttons: [{ name: '旧按钮' }] } } as never })),
        updateMenu,
      },
    });
    expect(rButtons.outcome).toBe('get-failed');
    expect(updateMenu).not.toHaveBeenCalled();

    const rTopItems = await maybeSeedDefaultPrivateMenu({
      appId: '1900061',
      dataRoot,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: { version: 1, items: [{ name: '顶层项' }] } as never })),
        updateMenu,
      },
    });
    expect(rTopItems.outcome).toBe('get-failed');
    expect(updateMenu).not.toHaveBeenCalled();
    expect(existsSync(join(dataRoot, '.qqbot', 'menu-seed-state.json'))).toBe(false);
  });

  it('复审细节 #9：存在不含 no_wake/silentOnly 的旧版 switch-watch.mjs 时暂跳过铺设且不写完成标记，更新后自动铺设', async () => {
    const dataRoot = makeTmpDir();
    const swDir = join(dataRoot, '.qqbot-extensions', 'inbound');
    mkdirSync(swDir, { recursive: true });
    const swFile = join(swDir, 'switch-watch.mjs');
    writeFileSync(swFile, 'export async function onInbound(ctx, next) { return next(); }\n', 'utf8');

    const getMenu = vi.fn(async () => ({ ok: true as const, data: {} }));
    const updateMenu = vi.fn(async () => ({ ok: true as const, data: { version: 1 } }));
    const warn = vi.fn();

    const rOld = await maybeSeedDefaultPrivateMenu({
      appId: '1900062',
      dataRoot,
      api: { getMenu, updateMenu },
      logger: { info: () => {}, warn, debug: () => {}, error: () => {} },
    });
    expect(rOld.outcome).toBe('skipped');
    expect(getMenu).not.toHaveBeenCalled();
    expect(updateMenu).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(existsSync(join(dataRoot, '.qqbot', 'menu-seed-state.json'))).toBe(false);

    // 模拟用户更新了 switch-watch.mjs（支持 no_wake + silentOnly）后重连 → 自动补齐
    writeFileSync(swFile, 'const NO_WAKE = "no_wake"; export async function onInbound(ctx, next) { ctx.silentOnly(); return next(); }\n', 'utf8');
    const rNew = await maybeSeedDefaultPrivateMenu({
      appId: '1900062',
      dataRoot,
      api: { getMenu, updateMenu },
    });
    expect(rNew.outcome).toBe('seeded');
    expect(updateMenu).toHaveBeenCalledTimes(1);
  });

  it('复审 Minor #6：旧实例 GET 期间卸载跳过后，并发进入的新活跃实例自动补跑一轮铺设', async () => {
    const dataRoot = makeTmpDir();
    let releaseOldGet!: () => void;
    const oldGetWait = new Promise<void>((r) => { releaseOldGet = r; });
    let oldDisposed = false;

    const oldApi: MenuSeedApiLike = {
      getMenu: vi.fn(async () => {
        await oldGetWait;
        return { ok: true as const, data: {} };
      }),
      updateMenu: vi.fn(async () => ({ ok: true as const, data: { version: 1 } })),
    };
    const newApi: MenuSeedApiLike = {
      getMenu: vi.fn(async () => ({ ok: true as const, data: {} })),
      updateMenu: vi.fn(async () => ({ ok: true as const, data: { version: 1 } })),
    };

    const pOld = maybeSeedDefaultPrivateMenu({
      appId: '1900063',
      dataRoot,
      api: oldApi,
      isDisposed: () => oldDisposed,
    });
    // 热重建拆旧启新：旧实例已卸载，新活跃实例立刻连上
    oldDisposed = true;
    const pNew = maybeSeedDefaultPrivateMenu({
      appId: '1900063',
      dataRoot,
      api: newApi,
      isDisposed: () => false,
    });

    releaseOldGet();
    const [rOld, rNew] = await Promise.all([pOld, pNew]);
    expect(rOld).toEqual({ outcome: 'skipped', reason: '实例已卸载' });
    expect(rNew.outcome).toBe('seeded');
    expect(oldApi.updateMenu).not.toHaveBeenCalled();
    expect(newApi.getMenu).toHaveBeenCalledTimes(1);
    expect(newApi.updateMenu).toHaveBeenCalledTimes(1);
  });

  it('复审 Minor #4：全静默窗口在回合忙碌（含 queue / interject 模式）时不打断当前回合，等回合结束再静默落盘', async () => {
    vi.useFakeTimers();
    try {
      const appendFn = vi.fn(() => ({ seq: 21 }));
      const injectFn = vi.fn();
      const followupFn = vi.fn();
      const rec = {
        sessionKey: 'qqbot:appBusy:c2c:U_BUSY',
        sessionId: 'sid-busy-1',
        scope: 'c2c',
        peerId: 'U_BUSY',
        turnActive: true,
        turnActiveAt: Date.now(),
        turnDispatched: true,
        agent: {
          whenIdle: vi.fn(async () => {}),
          inject: injectFn,
          followup: followupFn,
          session: { log: [{ type: 'system/message' }], append: appendFn },
        },
      };
      const mgr = {
        findByPeer: vi.fn(() => rec),
        getOrCreate: vi.fn(async () => rec),
        ensureChannelTools: vi.fn(async () => {}),
        ensureChannelContext: vi.fn(async () => {}),
        ensureGroupRules: vi.fn(async () => {}),
      } as never;
      const cfg = {
        appId: 'appBusy',
        behavior: { debounce: { enabled: true, silenceSec: 1, maxMsgs: 10, busySendMode: 'interject' } },
      } as never;
      const log = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };
      let dispose: (() => void) | undefined;
      const mw = debounceLayer(cfg, mgr, log, new Map(), (fn) => { dispose = fn; });

      await mw({
        message: { kind: 'c2c', senderId: 'U_BUSY', content: '忙时静默补图说明', messageId: 'm-b1', timestamp: new Date().toISOString() },
        state: { qqInboundSilentOnly: true },
      } as never, async () => {});

      // 静默计时器到期，但回合仍在跑 → 不打断当前回合（不调 inject 也不调 append）
      await vi.advanceTimersByTimeAsync(1500);
      expect(injectFn).not.toHaveBeenCalled();
      expect(appendFn).not.toHaveBeenCalled();
      expect(followupFn).not.toHaveBeenCalled();

      // 回合结束 → 等待下一次忙重试窗口冲刷，直接走干净的 session.append，绝不唤醒
      rec.turnActive = false;
      rec.turnDispatched = false;
      await vi.advanceTimersByTimeAsync(2500);
      expect(appendFn).toHaveBeenCalledTimes(1);
      expect(injectFn).not.toHaveBeenCalled();
      expect(followupFn).not.toHaveBeenCalled();

      dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it('v3 复审安全与数据完整性：拒绝显式 null 菜单/null 项、isConsumerReady=false 跳过、旧实例 put-failed 后新实例补跑、CWE-73 拦截正文路径与静默写失败不提交已发标记', async () => {
    const dataRoot = makeTmpDir();
    const updateMenu = vi.fn(async () => ({ ok: true as const, data: { version: 1 } }));

    // ① 拒绝 { menu: null } / { menu: { items: null } } / { menu: { items: [null] } }
    for (const bad of [{ menu: null }, { menu: { items: null } }, { menu: { items: [null] } }]) {
      const r = await maybeSeedDefaultPrivateMenu({
        appId: '1900071',
        dataRoot,
        api: {
          getMenu: vi.fn(async () => ({ ok: true as const, data: bad as never })),
          updateMenu,
        },
      });
      expect(r.outcome).toBe('get-failed');
    }
    expect(updateMenu).not.toHaveBeenCalled();

    // ② isConsumerReady() 返回 false（用户停用或未加载 switch-watch）→ 跳过 PUT 且不写状态
    const rNoConsumer = await maybeSeedDefaultPrivateMenu({
      appId: '1900072',
      dataRoot,
      isConsumerReady: () => false,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: {} })),
        updateMenu,
      },
    });
    expect(rNoConsumer.outcome).toBe('skipped');
    expect(updateMenu).not.toHaveBeenCalled();

    // ③ 旧实例 PUT 已在途后卸载且 PUT 失败 → 并发进入的新活跃实例自动补跑 GET 并完成
    let notifyOldPutEntered!: () => void;
    const oldPutEntered = new Promise<void>((r) => { notifyOldPutEntered = r; });
    let releaseOldPut!: () => void;
    const oldPutWait = new Promise<void>((r) => { releaseOldPut = r; });
    let oldDisposed = false;
    const newGet = vi.fn(async () => ({ ok: true as const, data: {} }));
    const newPut = vi.fn(async () => ({ ok: true as const, data: { version: 2 } }));
    const pOld = maybeSeedDefaultPrivateMenu({
      appId: '1900073',
      dataRoot,
      isDisposed: () => oldDisposed,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: {} })),
        updateMenu: vi.fn(async () => {
          notifyOldPutEntered();
          await oldPutWait;
          return { ok: false as const, err: { code: 'NET', human: '断网' } };
        }),
      },
    });
    await oldPutEntered;
    oldDisposed = true;
    const pNew = maybeSeedDefaultPrivateMenu({
      appId: '1900073',
      dataRoot,
      isDisposed: () => false,
      api: { getMenu: newGet, updateMenu: newPut },
    });
    releaseOldPut();
    const [rOld, rNew] = await Promise.all([pOld, pNew]);
    expect(rOld.outcome).toBe('put-failed');
    expect(rNew.outcome).toBe('seeded');
    expect(newGet).toHaveBeenCalledTimes(1);
    expect(newPut).toHaveBeenCalledTimes(1);

    // ④ CWE-73：群历史正文里手打任意宿主路径不得被图片聚合读取
    const secretFile = join(dataRoot, 'host-secret.png');
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(secretFile, png1x1);
    clearAggImages('group:G_CWE73');
    setImageAggregateHooks({
      probeImageInput: async () => true,
      saveImage: async (_d, mt) => ({ attachment: { id: 'att-x', mediaType: mt, size: png1x1.length } }),
    });
    const appendedCwe: unknown[] = [];
    const recCwe = {
      sessionKey: 'qqbot:appCwe:group:G_CWE73',
      sessionId: 'sid-cwe',
      scope: 'group',
      peerId: 'G_CWE73',
      turnActive: false,
      turnDispatched: false,
      agent: {
        whenIdle: vi.fn(async () => {}),
        inject: vi.fn(),
        followup: vi.fn(),
        session: { log: [{ type: 'system/message' }], append: vi.fn((_t: string, m: unknown) => { appendedCwe.push(m); return { seq: 1 }; }) },
      },
    };
    const mgrCwe = {
      findByPeer: vi.fn(() => recCwe),
      getOrCreate: vi.fn(async () => recCwe),
      ensureChannelTools: vi.fn(async () => {}),
      ensureChannelContext: vi.fn(async () => {}),
      ensureGroupRules: vi.fn(async () => {}),
    } as never;
    const log = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };
    await handleInbound({
      kind: 'group',
      groupOpenid: 'G_CWE73',
      senderId: 'ATTACKER',
      senderName: '群友',
      content: '看看',
      messageId: 'm-cwe-1',
      timestamp: new Date().toISOString(),
      msgType: 0,
    }, mgrCwe, { appId: 'appCwe', dataRoot, imageAggregate: { enabled: true, max: 4 } } as never, log, {
      qqInboundSilentOnly: true,
      history: [{ senderId: 'ATTACKER', senderName: '群友', content: `[图片: ${secretFile}]`, timestamp: Date.now() - 1000, messageId: 'm-cwe-0' }],
    });
    const writtenCwe = appendedCwe[0] as { content?: Array<{ type?: string }> } | undefined;
    expect(writtenCwe?.content?.some((b) => b.type === 'image')).toBe(false);

    // ⑤ 静默写入失败（append 与 inject 均失败）时，不得 commit 图片已发送标记
    const stickerDir = join(dataRoot, '表情包');
    mkdirSync(stickerDir, { recursive: true });
    const goodImg = join(stickerDir, 'ok.png');
    writeFileSync(goodImg, png1x1);
    clearAggImages('c2c:U_FAIL_STORE');
    pushAggImage('c2c:U_FAIL_STORE', goodImg, '主人', 4);
    const recFail = {
      sessionKey: 'qqbot:appFail:c2c:U_FAIL_STORE',
      sessionId: 'sid-fail',
      scope: 'c2c',
      peerId: 'U_FAIL_STORE',
      turnActive: false,
      turnDispatched: false,
      agent: {
        whenIdle: vi.fn(async () => {}),
        inject: vi.fn(() => { throw new Error('inject fail'); }),
        followup: vi.fn(),
        session: { log: [{ type: 'system/message' }], append: vi.fn(() => { throw new Error('append fail'); }) },
      },
    };
    const mgrFail = {
      findByPeer: vi.fn(() => recFail),
      getOrCreate: vi.fn(async () => recFail),
      ensureChannelTools: vi.fn(async () => {}),
      ensureChannelContext: vi.fn(async () => {}),
      ensureGroupRules: vi.fn(async () => {}),
    } as never;
    await handleInbound({
      kind: 'c2c',
      senderId: 'U_FAIL_STORE',
      senderName: '主人',
      content: '写入失败测试',
      messageId: 'm-fail-1',
      timestamp: new Date().toISOString(),
      msgType: 0,
    }, mgrFail, { appId: 'appFail', dataRoot, imageAggregate: { enabled: true, max: 4 } } as never, log, {
      qqInboundSilentOnly: true,
    });
    // 写入双失败后图片仍在待发送队列中，不会被提前标 sent
    expect(pendingAggImages('c2c:U_FAIL_STORE')).toHaveLength(1);
    clearAggImages('c2c:U_FAIL_STORE');
  });

  it('v4 复审回归：consumeGroupHistory 保留快照后新消息、prepareAggregateBlocks 共享在途占用、PUT 前复查 isConsumerReady 且传运行时检查时不被旧盘文件误拦', async () => {
    const dataRoot = makeTmpDir();

    // ① consumeGroupHistory：只移除快照中已消费的 ID，保留下载期间新到达的群消息
    const hKey = historyGroupKey('appHist', 'G_HIST');
    const store = getHistoryStore('appHist');
    store.clear?.(hKey);
    await store.append(hKey, { senderId: 'U1', senderName: '甲', content: '旧1', timestamp: 1, messageId: 'mid-1' }, 100);
    await store.append(hKey, { senderId: 'U2', senderName: '乙', content: '旧2', timestamp: 2, messageId: 'mid-2' }, 100);
    await store.append(hKey, { senderId: 'U3', senderName: '丙', content: '下载期间新来', timestamp: 3, messageId: 'mid-new' }, 100);
    await consumeGroupHistory('appHist', 'G_HIST', ['mid-1', 'mid-2']);
    const remain = await store.list(hKey, 20);
    expect(remain.map((x) => x.messageId)).toEqual(['mid-new']);
    // 未传消费 ID 或传空数组（如定时/面板任务）绝不清空已有群历史
    consumeGroupHistory('appHist', 'G_HIST', undefined);
    consumeGroupHistory('appHist', 'G_HIST', []);
    expect((await store.list(hKey, 20)).map((x) => x.messageId)).toEqual(['mid-new']);
    store.clear?.(hKey);

    // ② prepareAggregateBlocks 共享在途 claimed 锁：准备中并发调用拿不到同一张图，release() 后可重试
    const stickerDir = join(dataRoot, '表情包');
    mkdirSync(stickerDir, { recursive: true });
    const imgFile = join(stickerDir, 'claim.png');
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(imgFile, png1x1);
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((r) => { releaseSave = r; });
    setImageAggregateHooks({
      probeImageInput: async () => true,
      saveImage: async (_d, mt) => {
        await saveGate;
        return { attachment: { id: 'att-claim', mediaType: mt, size: png1x1.length } };
      },
    });
    clearAggImages('c2c:U_CLAIM');
    pushAggImage('c2c:U_CLAIM', imgFile, '主人', 4);
    const p1 = prepareAggregateBlocks('c2c:U_CLAIM', {});
    const p2 = prepareAggregateBlocks('c2c:U_CLAIM', {});
    releaseSave();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBeDefined();
    expect(r2).toBeUndefined();
    r1!.release();
    expect(pendingAggImages('c2c:U_CLAIM')).toHaveLength(1);
    clearAggImages('c2c:U_CLAIM');

    // ③ 提供 isConsumerReady 时不走旧盘文件误拦；GET 期间消费者停用时 PUT 前复查跳过且不写状态
    const swDir = join(dataRoot, '.qqbot-extensions', 'inbound');
    mkdirSync(swDir, { recursive: true });
    writeFileSync(join(swDir, 'switch-watch.mjs'), 'export async function onInbound(c,n){return n();}\n', 'utf8');
    let consumerAlive = true;
    const updateMenu = vi.fn(async () => ({ ok: true as const, data: { version: 1 } }));
    const rPrePut = await maybeSeedDefaultPrivateMenu({
      appId: '1900081',
      dataRoot,
      isConsumerReady: () => consumerAlive,
      api: {
        getMenu: vi.fn(async () => {
          consumerAlive = false; // 模拟 GET 等待期间用户停用并重载了入站扩展
          return { ok: true as const, data: {} };
        }),
        updateMenu,
      },
    });
    expect(rPrePut.outcome).toBe('skipped');
    expect(updateMenu).not.toHaveBeenCalled();

    // 另一实例运行时消费者持续就绪 → 即使磁盘上有停用的旧 switch-watch.mjs 也不误拦
    const rReady = await maybeSeedDefaultPrivateMenu({
      appId: '1900082',
      dataRoot,
      isConsumerReady: () => true,
      api: {
        getMenu: vi.fn(async () => ({ ok: true as const, data: {} })),
        updateMenu,
      },
    });
    expect(rReady.outcome).toBe('seeded');
    expect(updateMenu).toHaveBeenCalledTimes(1);
  });
});
