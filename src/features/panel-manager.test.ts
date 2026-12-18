import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  publishCommandCatalog,
  getCommandCatalog,
  validatePanelItems,
  validateMenuConfig,
  buildPanelGuidePrompt,
  ensurePanelToolOnAgent,
  weightedCharLen,
  isValidPanelListResult,
} from './panel-manager.js';
import { buildSessionKindHint, formatBotGroupStateLine } from './session-kind.js';
import { panelCommand } from '../commands/panel.js';
import { withOwnerOnly } from '../commands/auth.js';
import { createGroupAdmin } from '../api/group-admin.js';
import { handleInbound } from '../transport/inbound.js';
import { clearTurnActive } from '../session/turn-activity.js';
import { SessionManager, WEB_DIRECT_ACTOR } from '../session/session-manager.js';
import { BotplayController } from './botplay.js';
import { askAiToConfigurePanels } from '../channel-tools.js';
import { registerSessionManager } from './session-registry.js';
import { noteSegmentItem } from './segment-ledger.js';
import { makeExtCaps } from './ext-capabilities.js';

describe('session-kind 群内状态富化', () => {
  it('群聊包含 bot_state 时输出角色、3 项管理员授权、收消息模式与主动推送', () => {
    const line = formatBotGroupStateLine({
      member_role: 'admin',
      recv_msg_setting: 'only_mention',
      allow_proactive_msg: true,
      admin_permissions: [
        { permission: 'remove_member', group_authorized: true },
        { permission: 'recall_others_message', group_authorized: true },
        { permission: 'at_all_members', group_authorized: false },
      ],
    });
    expect(line).toBe('[群内状态] 本机角色=管理员（移除成员=开 / 撤回他人=开 / @全体=关） · 收消息=仅@机器人 · 主动推送=开');

    const hint = buildSessionKindHint({
      kind: 'group',
      name: '群组管理',
      peerId: '00112233BA1DDC6B',
      botState: {
        member_role: 'member',
        recv_msg_setting: 'all',
        allow_proactive_msg: false,
      },
    });
    expect(hint).toContain('群名「群组管理」');
    expect(hint).toContain('[群内状态] 本机角色=普通成员 · 收消息=全量消息 · 主动推送=关');
    expect(hint).toContain('这是群聊');
  });

  it('无 botState 时保持原样格式不输出空行', () => {
    const hint = buildSessionKindHint({ kind: 'group', name: '测试群', peerId: '1234567890' });
    expect(hint).not.toContain('[群内状态]');
    expect(hint.split('\n')).toHaveLength(2);
  });
});

describe('panel-manager 命令探测与官方参数校验', () => {
  it('publishCommandCatalog 合并内置与扩展命令并自动补齐 /stop 与 ownerOnly 标记', () => {
    const list = publishCommandCatalog(
      'ns-test-1',
      [
        { name: 'help', description: '查看帮助' },
        { name: ['model', 'bot-model'], description: '切换模型', authorized: () => true },
      ],
      [
        { name: ['键盘测试', 'kbtest'], description: '测试按钮键盘' },
      ],
    );
    expect(list.map((c) => c.name)).toEqual(['help', 'model', '键盘测试', 'stop']);
    expect(list.find((c) => c.name === 'model')?.ownerOnly).toBe(true);
    expect(list.find((c) => c.name === 'help')?.ownerOnly).toBe(false);
    expect(list.find((c) => c.name === '键盘测试')?.source).toBe('extension');
    expect(getCommandCatalog('ns-test-1')).toHaveLength(4);
    // 多实例隔离：未发布过的 ns 不能回退读取其他实例目录
    expect(getCommandCatalog('ns-other-unregistered')).toEqual([]);
  });

  it('validatePanelItems 严格校验 20 项上限、14/30 字符宽与 https 链接', () => {
    expect(weightedCharLen('查询天气')).toBe(8);
    expect(weightedCharLen('/model')).toBe(6);

    const ok = validatePanelItems([
      { type: 'command', name: '/help', desc: '查看所有可用命令', only_admin: false },
      { type: 'link', name: '官网', link: 'https://example.com', only_admin: true },
    ]);
    expect(ok.ok).toBe(true);

    expect(validatePanelItems(Array.from({ length: 21 }, (_, i) => ({ type: 'command', name: `c${i}` }))).ok).toBe(false);
    expect(validatePanelItems([{ type: 'command', name: '八个中文汉字超长了' }]).ok).toBe(false);
    expect(validatePanelItems([{ type: 'link', name: '坏链', link: 'http://insecure.com' }]).ok).toBe(false);
  });

  it('validateMenuConfig 校验 10 项上限、10 字符名与子菜单限制', () => {
    const ok = validateMenuConfig({
      items: [
        { name: '帮助', type: 'send_message', send_message: '/help' },
        { name: '搜索', type: 'switch', switch: { switch_id: 'search', default: true } },
        { name: '更多', type: 'menu', sub_menu_items: [{ name: '新会话', type: 'send_message', send_message: '/new' }] },
      ],
    });
    expect(ok.ok).toBe(true);
    expect(validateMenuConfig({ items: [{ name: '六个中文字超限', type: 'send_message', send_message: '/a' }] }).ok).toBe(false);
    expect(validateMenuConfig({ items: [{ name: '空子单', type: 'menu', sub_menu_items: [] }] }).ok).toBe(false);
    // 明确允许 items: [] 清空，但拒绝缺失或非数组的 items
    expect(validateMenuConfig({ items: [] }).ok).toBe(true);
    expect(validateMenuConfig({} as never).ok).toBe(false);
    expect(validateMenuConfig(null as never).ok).toBe(false);
    expect(validateMenuConfig({ items: 'bad' } as never).ok).toBe(false);
  });
});

describe('按会话注册 qq_panel_manage 与 /panel 主人白名单门控', () => {
  it('ensurePanelToolOnAgent 仅向当前会话注册一次，幂等且不污染其他会话', async () => {
    publishCommandCatalog('ns-tool', [{ name: 'ping', description: '测活' }], []);
    const registered: Array<{ name: string; execute: (args: unknown) => Promise<{ ok: boolean; msg: string }> }> = [];
    const ctxA = { tools: { register: (t: unknown) => registered.push(t as never) } };
    const ctxB = { tools: { register: vi.fn() } };

    const mockApi = {
      listPanels: vi.fn(async () => ({ ok: true as const, data: { records: [], is_end: true } })),
      createPanel: vi.fn(async () => ({ ok: true as const, data: { panel_id: 'p_new_1' } })),
      updatePanelTargets: vi.fn(async () => ({ ok: true as const, data: {} })),
      getMenu: vi.fn(async () => ({ ok: true as const, data: { version: 2, menu: { items: [] } } })),
    };

    const env = { ns: 'ns-tool', scope: 'group' as const, peerId: 'G_100', getApiClient: () => mockApi as never };
    expect(ensurePanelToolOnAgent([ctxA], env)).toBe(true);
    expect(ensurePanelToolOnAgent([ctxA], env)).toBe(true);
    expect(registered).toHaveLength(1);
    expect(ctxB.tools.register).not.toHaveBeenCalled();

    const tool = registered[0]!;
    expect(tool.name).toBe('qq_panel_manage');

    const rCmds = await tool.execute({ action: 'list_commands' });
    expect(rCmds.ok).toBe(true);
    expect(rCmds.msg).toContain('/ping');

    const rCreate = await tool.execute({
      action: 'create_panel',
      scope: 'group',
      target_type: 'specific',
      remark: '群常用',
      items: [{ type: 'command', name: '/ping', desc: '测试' }],
    });
    expect(rCreate.ok).toBe(true);
    expect(rCreate.msg).toContain('p_new_1');

    // bind_targets 省略 group_openids 时默认绑定当前会话群
    const rBind = await tool.execute({ action: 'bind_targets', panel_id: 'p_new_1' });
    expect(rBind.ok).toBe(true);
    expect(mockApi.updatePanelTargets).toHaveBeenCalledWith('p_new_1', { op: 'add', group_openids: ['G_100'] });

    // create_panel 超过 20 个初始目标必须明确拒绝而不是静默截断
    const tooMany = Array.from({ length: 21 }, (_, i) => `G_${i}`);
    const rTooMany = await tool.execute({
      action: 'create_panel',
      scope: 'group',
      target_type: 'specific',
      items: [{ type: 'command', name: '/ping' }],
      group_openids: tooMany,
    });
    expect(rTooMany.ok).toBe(false);
    expect(rTooMany.msg).toContain('20');
  });

  it('qq_panel_manage 实时权限门控：未授权时拒绝远端 QQ 面板/菜单操作，仅允许 list_commands', async () => {
    publishCommandCatalog('ns-auth', [{ name: 'ping', description: '测活' }], []);
    const registered: Array<{ name: string; execute: (args: unknown) => Promise<{ ok: boolean; msg: string }> }> = [];
    const ctx = { tools: { register: (t: unknown) => registered.push(t as never) } };
    const mockApi = {
      listPanels: vi.fn(async () => ({ ok: true as const, data: { records: [], is_end: true } })),
      createPanel: vi.fn(async () => ({ ok: true as const, data: { panel_id: 'p_x' } })),
    };
    let allow = false;
    ensurePanelToolOnAgent([ctx], {
      ns: 'ns-auth',
      scope: 'group',
      peerId: 'G_AUTH',
      getApiClient: () => mockApi as never,
      isAuthorized: () => allow,
    });
    const tool = registered[0]!;

    // list_commands 允许只读查看
    expect((await tool.execute({ action: 'list_commands' })).ok).toBe(true);

    // 远端接口被门控拦截且不发请求
    const rDenied = await tool.execute({ action: 'list_panels' });
    expect(rDenied.ok).toBe(false);
    expect(rDenied.msg).toContain('权限拒绝');
    expect(mockApi.listPanels).not.toHaveBeenCalled();

    // 授权放行后可正常调用（未传 scope 默认同时查询 group + c2c 两个场景）
    allow = true;
    const rAllowed = await tool.execute({ action: 'list_panels' });
    expect(rAllowed.ok).toBe(true);
    expect(mockApi.listPanels).toHaveBeenCalledTimes(2);
  });

  it('/panel 仅允许白名单主人触发，命中后注册工具并返回唤醒指南', async () => {
    publishCommandCatalog('ns-cmd', [{ name: 'help', description: '帮助' }], []);
    const enablePanelToolForPeer = vi.fn(() => true);
    const manager = {
      enablePanelToolForPeer,
      mediaApi: {
        listPanels: vi.fn(async () => ({ ok: true as const, data: { records: [], is_end: true } })),
        getPanel: vi.fn(),
      },
    } as never;

    const cfgNoOwners = { settingsNs: 'ns-cmd', groupAdmin: { owners: [] } } as never;
    const cmdNoOwners = withOwnerOnly(panelCommand({ manager, config: cfgNoOwners }), cfgNoOwners);
    expect(typeof cmdNoOwners.authorized?.({ message: { senderId: 'U1' } } as never)).toBe('string');

    const cfgWithOwner = { settingsNs: 'ns-cmd', groupAdmin: { owners: ['OWNER_1'] } } as never;
    const cmd = withOwnerOnly(panelCommand({ manager, config: cfgWithOwner }), cfgWithOwner);
    expect(typeof cmd.authorized?.({ message: { senderId: 'STRANGER' } } as never)).toBe('string');
    expect(cmd.authorized?.({ message: { senderId: 'OWNER_1' } } as never)).toBe(true);

    const res = await cmd.handler({
      command: { raw: '帮我给这个群建个面板' },
      message: { kind: 'group', groupOpenid: 'G_99', senderId: 'OWNER_1' },
      replyTarget: { scope: 'group', targetId: 'G_99' },
    } as never) as unknown as { wake?: { content?: string; senderName?: string } };

    expect(enablePanelToolForPeer).toHaveBeenCalledWith('group', 'G_99');
    expect(res?.wake?.senderName).toBe('指令面板配置');
    expect(res?.wake?.content).toContain('qq_panel_manage');
    expect(res?.wake?.content).toContain('帮我给这个群建个面板');
    expect(res?.wake?.content).toContain('/help');

    // 防御性校验：即使绕过 authorized 直接调用 handler，非主人也被拒绝且不注册工具
    enablePanelToolForPeer.mockClear();
    const deniedRes = await cmd.handler({
      command: { raw: '' },
      message: { kind: 'group', groupOpenid: 'G_99', senderId: 'STRANGER' },
      replyTarget: { scope: 'group', targetId: 'G_99' },
    } as never);
    expect(typeof deniedRes).toBe('string');
    expect(enablePanelToolForPeer).not.toHaveBeenCalled();
  });

  it('/panel 拉取现有面板失败时，在指南中明确标注失败原因而非误报 0 个面板', async () => {
    publishCommandCatalog('ns-fail', [{ name: 'help', description: '帮助' }], []);
    const manager = {
      enablePanelToolForPeer: vi.fn(() => true),
      mediaApi: {
        listPanels: vi.fn(async () => ({ ok: false as const, err: { human: '网络超时' } })),
        getPanel: vi.fn(),
      },
    } as never;
    const cfg = { settingsNs: 'ns-fail', groupAdmin: { owners: ['OWNER_1'] } } as never;
    const cmd = withOwnerOnly(panelCommand({ manager, config: cfg }), cfg);
    const res = await cmd.handler({
      command: { raw: '' },
      message: { kind: 'group', groupOpenid: 'G_99', senderId: 'OWNER_1' },
      replyTarget: { scope: 'group', targetId: 'G_99' },
    } as never) as unknown as { wake?: { content?: string } };
    expect(res?.wake?.content).toContain('拉取失败');
    expect(res?.wake?.content).not.toContain('（当前尚未创建任何面板）');
  });

  it('buildPanelGuidePrompt 清晰呈现已有面板与本群绑定标记', () => {
    const prompt = buildPanelGuidePrompt({
      ns: 'im-qqbot',
      scope: 'group',
      peerId: 'G_A',
      commands: [{ name: 'help', aliases: [], description: '帮助', usage: '/help', source: 'builtin', ownerOnly: false }],
      existingPanels: [{
        panel_id: 'p_1',
        scope: 'group',
        target_type: 'specific',
        panel: { remark: '管理群', items: [{ type: 'command', name: '/help' }] },
        group_openids: ['G_A'],
      }],
    });
    expect(prompt).toContain('★已绑定本群');
    expect(prompt).toContain('管理群');
  });
});

describe('GroupAdminClient panels / menu / announces 接口封装', () => {
  const origFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = origFetch; });

  it('正确拼装 URL 与请求体并翻译 40030021 错误码', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET');
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 7200 }), { status: 200 });
      }
      if (url.includes('/v2/panels/p_global/target')) {
        return new Response(JSON.stringify({ code: 40030021, message: 'global panel' }), { status: 400 });
      }
      if (url.includes('/v2/panels/p_bad_param/target')) {
        return new Response(JSON.stringify({ code: 40030001, message: 'bad param' }), { status: 400 });
      }
      if (url.includes('/v2/menu') && url.includes('?empty')) {
        return new Response('', { status: 200 });
      }
      if (url.includes('/v2/menu') && url.includes('?badjson')) {
        return new Response('not-json-<html>', { status: 200 });
      }
      if (url.includes('/v2/menu')) {
        return new Response('{}', { status: 200 });
      }
      if (url.includes('/announces')) {
        return new Response(JSON.stringify({ announces: [{ type: 'instruction', content: '入群须知' }], next_cursor: '' }), { status: 200 });
      }
      return new Response(JSON.stringify({ records: [], is_end: true }), { status: 200 });
    }) as never;

    const api = createGroupAdmin({ appId: 'app1', appSecret: 'sec1' });
    const rList = await api.listPanels('group', { limit: 20 });
    expect(rList.ok).toBe(true);
    expect(calls.some((c) => c.url.includes('/v2/panels?scope=group&limit=20'))).toBe(true);

    const rAnn = await api.getGroupAnnounces('G_1', { limit: 10 });
    expect(rAnn.ok).toBe(true);
    if (rAnn.ok) expect(rAnn.data.announces[0]?.type).toBe('instruction');

    const rErr = await api.updatePanelTargets('p_global', { op: 'add', group_openids: ['G_1'] });
    expect(rErr.ok).toBe(false);
    if (!rErr.ok) expect(rErr.err.human).toContain('target_type=all');

    const rErrParam = await api.updatePanelTargets('p_bad_param', { op: 'add', group_openids: ['G_1'] });
    expect(rErrParam.ok).toBe(false);
    if (!rErrParam.ok) expect(rErrParam.err.human).toContain('参数错误');

    // 新机器人 GET /v2/menu 返回合法空 JSON `{}` 应放行；空正文或非 JSON 必须报 ok: false
    const rMenuNew = await api.getMenu();
    expect(rMenuNew.ok).toBe(true);
    const rMenuEmpty = await api.apiCall('GET', '/v2/menu?empty');
    expect(rMenuEmpty.ok).toBe(false);
    const rMenuBadJson = await api.apiCall('GET', '/v2/menu?badjson');
    expect(rMenuBadJson.ok).toBe(false);
  });

  it('非 2xx 正文不可解析时不被 INVALID_JSON 截断：401 照常作废 token 重试一次，5xx 保留真实状态码；成功的顶层数组放行', async () => {
    let tokenCalls = 0;
    let authHits = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('getAppAccessToken')) {
        tokenCalls++;
        return new Response(JSON.stringify({ access_token: `tok${tokenCalls}`, expires_in: 7200 }), { status: 200 });
      }
      if (url.includes('/v2/auth-html')) {
        authHits++;
        if (authHits === 1) return new Response('<html>Unauthorized</html>', { status: 401 });
        return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
      }
      if (url.includes('/v2/bad-gateway')) {
        return new Response('<html>502 Bad Gateway</html>', { status: 404 });
      }
      if (url.includes('/users/@me/guilds')) {
        return new Response(JSON.stringify([{ id: 'g1' }]), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as never;

    const api = createGroupAdmin({ appId: 'app-401', appSecret: 'sec-401' });
    const rAuth = await api.apiCall('GET', '/v2/auth-html');
    expect(rAuth.ok).toBe(true);
    expect(authHits).toBe(2);
    expect(tokenCalls).toBe(2);   // 第一次 token 被 401 作废后重新获取

    const rGw = await api.apiCall('GET', '/v2/bad-gateway');
    expect(rGw.ok).toBe(false);
    if (!rGw.ok) expect(rGw.err.code).toBe('404');   // 保留真实 HTTP 状态码，而不是 INVALID_JSON

    const rArr = await api.apiCall('GET', '/users/@me/guilds');
    expect(rArr.ok).toBe(true);
    if (rArr.ok) expect(Array.isArray(rArr.data)).toBe(true);
  });
});

describe('v3 回归：按回合面板授权、Dock C2C 路由、botplay 点击者传递与代理白名单正则', () => {
  it('1) /panel nothink 拦截 & 缺 records 响应不误报空面板 & 单回合授权在 turn/end 后失效且不污染忙碌非主人回合', async () => {
    // nothink 模式下在登记工具前直接拒绝
    const enableFn = vi.fn(() => true);
    const nothinkCfg = { settingsNs: 'ns-nt', outboundMode: 'nothink', groupAdmin: { owners: ['OWNER_1'] } } as never;
    const cmdNt = withOwnerOnly(panelCommand({ manager: { enablePanelToolForPeer: enableFn } as never, config: nothinkCfg }), nothinkCfg);
    const ntRes = await cmdNt.handler({
      command: { raw: '' },
      message: { kind: 'group', groupOpenid: 'G_NT', senderId: 'OWNER_1' },
      replyTarget: { scope: 'group', targetId: 'G_NT' },
    } as never);
    expect(typeof ntRes).toBe('string');
    expect(String(ntRes)).toContain('nothink');
    expect(enableFn).not.toHaveBeenCalled();

    // 空白/非 JSON 200 转成的 { ok: true, data: {} }（无 records、无 is_end）不得误报 0 面板
    const emptyDataMgr = {
      enablePanelToolForPeer: vi.fn(() => true),
      hasPanelToolForPeer: vi.fn(() => false),
      mediaApi: {
        listPanels: vi.fn(async () => ({ ok: true as const, data: {} })),
        getPanel: vi.fn(),
      },
    } as never;
    const cfgOk = { settingsNs: 'ns-blank', groupAdmin: { owners: ['OWNER_1'] } } as never;
    const cmdBlank = withOwnerOnly(panelCommand({ manager: emptyDataMgr, config: cfgOk }), cfgOk);
    const blankRes = await cmdBlank.handler({
      command: { raw: '' },
      message: { kind: 'group', groupOpenid: 'G_B', senderId: 'OWNER_1' },
      replyTarget: { scope: 'group', targetId: 'G_B' },
    } as never) as unknown as { wake?: { content?: string; panelAuthorized?: boolean } };
    expect(blankRes?.wake?.panelAuthorized).toBe(true);
    expect(blankRes?.wake?.content).toContain('拉取失败');
    expect(blankRes?.wake?.content).not.toContain('（当前尚未创建任何面板）');

    // 端到端 handleInbound：空闲群带 qqInboundPanelAuthorized=true 派发后获得单回合授权，clearTurnActive 后立即失效
    const rec: Record<string, unknown> = {
      sessionKey: 'qqbot:app1:group:G_TURN',
      scope: 'group',
      peerId: 'G_TURN',
      turnActive: false,
      turnDispatched: false,
      turnSenderId: undefined,
      panelTurnAuthorized: false,
      agent: { followup: vi.fn(), inject: vi.fn() },
    };
    const mockMgr = {
      getOrCreate: vi.fn(async () => rec),
      hasActiveOrInFlightPanelLease: vi.fn(() => true),
      ensureChannelTools: vi.fn(async () => {}),
      ensureChannelContext: vi.fn(async () => {}),
      ensureGroupRules: vi.fn(async () => {}),
    } as never;
    const cfgTurn = { appId: 'app1', appSecret: 'sec1', settingsNs: 'ns-turn', groupAdmin: { owners: ['OWNER_1'] } } as never;
    const noop = () => {};
    const logger = { info: noop, warn: noop, debug: noop, error: noop } as never;

    const r1: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group', senderId: 'OWNER_1', senderName: '指令面板配置', content: 'guide',
      messageId: '', timestamp: new Date().toISOString(), groupOpenid: 'G_TURN', msgType: 0,
    }, mockMgr, cfgTurn, logger, {
      qqInboundForceWake: true, qqInboundForceWakeReason: 'panel-command',
      qqInboundPanelAuthorized: true, qqInboundResult: r1,
    });
    expect(r1.dispatched).toBe(true);
    expect(rec.panelTurnAuthorized).toBe(true);
    // 合成唤醒不伪造 turnSenderId，严格靠 panelTurnAuthorized 授权
    expect(rec.turnSenderId).toBeUndefined();

    // 回合结束 clearTurnActive → 授权立刻撤销，空 actor 后台回合绝不再拥有权限
    clearTurnActive(rec as never);
    expect(rec.panelTurnAuthorized).toBe(false);
    expect(rec.turnSenderId).toBeUndefined();

    // 忙回合隔离红线：若当前正在跑普通群友回合，面板唤醒必须被拒绝且不得设置 panelTurnAuthorized
    rec.turnActive = true;
    rec.turnDispatched = true;
    rec.turnActiveAt = Date.now();
    rec.turnSenderId = 'STRANGER_99';
    rec.panelTurnAuthorized = false;
    (rec.agent as { followup: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn> }).followup.mockClear();
    (rec.agent as { followup: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn> }).inject.mockClear();

    const rBusy: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group', senderId: 'OWNER_1', senderName: '指令面板配置', content: 'guide',
      messageId: '', timestamp: new Date().toISOString(), groupOpenid: 'G_TURN', msgType: 0,
    }, mockMgr, cfgTurn, logger, {
      qqInboundForceWake: true, qqInboundForceWakeReason: 'panel-task',
      qqInboundPanelAuthorized: true, qqInboundResult: rBusy,
    });
    expect(rBusy.dispatched).toBe(false);
    expect(rBusy.reason).toBe('busy-non-owner');
    expect(rec.panelTurnAuthorized).toBe(false);
    expect((rec.agent as { followup: ReturnType<typeof vi.fn> }).followup).not.toHaveBeenCalled();
    expect((rec.agent as { inject: ReturnType<typeof vi.fn> }).inject).not.toHaveBeenCalled();

    // 分段台账 60 秒短时间窗：超过 60 秒的旧发言不命中；60 秒内主人未 @ 机器人先提需求、随后群友 @ 机器人触发真人回合 → 本单回合允许 panelTurnAuthorized，turn/end 即清零
    clearTurnActive(rec as never);
    noteSegmentItem('group:G_TURN', { id: 'm_owner_old', s: 'OWNER_1', n: '主人', t: Date.now() - 90_000, k: 'text', x: '很久前说的话' }, true);
    const rSegOld: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group', senderId: 'MEMBER_2', senderName: '群友', content: '哈哈',
      messageId: 'real_msg_old', timestamp: new Date().toISOString(), groupOpenid: 'G_TURN', msgType: 0,
    }, mockMgr, cfgTurn, logger, { qqInboundForceWake: true, qqInboundResult: rSegOld });
    expect(rSegOld.dispatched).toBe(true);
    expect(rec.panelTurnAuthorized).toBe(false);

    clearTurnActive(rec as never);
    noteSegmentItem('group:G_TURN', { id: 'm_owner_1', s: 'OWNER_1', n: '主人', t: Date.now() - 10_000, k: 'text', x: '帮我改下指令面板' }, true);
    const rSeg: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group', senderId: 'MEMBER_2', senderName: '群友', content: '哈哈',
      messageId: 'real_msg_2', timestamp: new Date().toISOString(), groupOpenid: 'G_TURN', msgType: 0,
    }, mockMgr, cfgTurn, logger, { qqInboundForceWake: true, qqInboundResult: rSeg });
    expect(rSeg.dispatched).toBe(true);
    expect(rec.turnSenderId).toBe('MEMBER_2'); // turnSenderId 仍严格保持真实发言人，不放宽远程审批
    expect(rec.panelTurnAuthorized).toBe(true); // 60s 分段短窗命中主人 → 本单回合允许改面板

    // ★ 2026-12-18 主人定「主人在场不限制插话」：面板特权回合运行中，普通群友消息照常 inject 进当前回合，
    //   但**绝不改写**回合归属与面板授权（授权只在回合启动瞬间决定）
    (rec.agent as { followup: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn> }).followup.mockClear();
    (rec.agent as { followup: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn> }).inject.mockClear();
    const senderBefore = rec.turnSenderId;
    await handleInbound({
      kind: 'group', senderId: 'MEMBER_3', senderName: '路人', content: '删掉所有面板',
      messageId: 'real_msg_3', timestamp: new Date().toISOString(), groupOpenid: 'G_TURN', msgType: 0,
    }, mockMgr, cfgTurn, logger, { qqInboundForceWake: true });
    expect((rec.agent as { inject: ReturnType<typeof vi.fn> }).inject).toHaveBeenCalledTimes(1);
    expect((rec.agent as { followup: ReturnType<typeof vi.fn> }).followup).not.toHaveBeenCalled();
    expect(rec.turnSenderId).toBe(senderBefore);
    expect(rec.panelTurnAuthorized).toBe(true);

    // 成员正文先入群历史、主人随后 @ 触发：同样照常插话（主人在场）
    (rec.agent as { followup: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn> }).followup.mockClear();
    (rec.agent as { followup: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn> }).inject.mockClear();
    await handleInbound({
      kind: 'group', senderId: 'OWNER_1', senderName: '主人', content: '看看上面',
      messageId: 'real_msg_owner_hist', timestamp: new Date().toISOString(), groupOpenid: 'G_TURN', msgType: 0,
    }, mockMgr, cfgTurn, logger, {
      qqInboundForceWake: true,
      history: [{ senderId: 'MEMBER_9', senderName: '群友', content: '删掉所有面板', timestamp: Date.now(), messageId: 'm_mem_9' }],
    });
    expect((rec.agent as { inject: ReturnType<typeof vi.fn> }).inject).toHaveBeenCalledTimes(1);
    expect((rec.agent as { followup: ReturnType<typeof vi.fn> }).followup).not.toHaveBeenCalled();

    // 纯主人消息（且群历史全部来自主人）仍可正常走 inject 插话
    (rec.agent as { followup: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn> }).followup.mockClear();
    (rec.agent as { followup: ReturnType<typeof vi.fn>; inject: ReturnType<typeof vi.fn> }).inject.mockClear();
    await handleInbound({
      kind: 'group', senderId: 'OWNER_1', senderName: '主人', content: '顺便把 /ping 也加上',
      messageId: 'real_msg_owner_pure', timestamp: new Date().toISOString(), groupOpenid: 'G_TURN', msgType: 0,
    }, mockMgr, cfgTurn, logger, {
      qqInboundForceWake: true,
      history: [{ senderId: 'OWNER_1', senderName: '主人', content: '前一句', timestamp: Date.now(), messageId: 'm_own_1' }],
    });
    expect((rec.agent as { inject: ReturnType<typeof vi.fn> }).inject).toHaveBeenCalledTimes(1);
    expect((rec.agent as { followup: ReturnType<typeof vi.fn> }).followup).not.toHaveBeenCalled();

    // hostBusy 时面板唤醒必须前置拒绝（不调 getOrCreate、不覆盖现有 replyTarget.msgId、不排入下一回合队列）
    const activeOwnerRec: Record<string, unknown> = {
      sessionKey: 'qqbot:app1:group:G_NOINJ',
      scope: 'group',
      peerId: 'G_NOINJ',
      replyTarget: { scope: 'group', targetId: 'G_NOINJ', msgId: 'KEEP_ANCHOR_123' },
      turnActive: true,
      turnDispatched: true,
      turnActiveAt: Date.now(),
      turnSenderId: 'OWNER_1',
      panelTurnAuthorized: false,
      agent: { followup: vi.fn(), inject: vi.fn() },
    };
    const getOrCreateNoInj = vi.fn(async () => activeOwnerRec);
    const mockMgrNoInj = {
      findByPeer: vi.fn(() => activeOwnerRec),
      getOrCreate: getOrCreateNoInj,
      ensureChannelTools: vi.fn(async () => {}),
      ensureChannelContext: vi.fn(async () => {}),
      ensureGroupRules: vi.fn(async () => {}),
    } as never;
    const rHostBusy: { dispatched: boolean; reason?: string } = { dispatched: false };
    await handleInbound({
      kind: 'group', senderId: 'OWNER_1', senderName: '指令面板配置', content: 'guide',
      messageId: '', timestamp: new Date().toISOString(), groupOpenid: 'G_NOINJ', msgType: 0,
    }, mockMgrNoInj, cfgTurn, logger, {
      qqInboundForceWake: true, qqInboundForceWakeReason: 'panel-task',
      qqInboundPanelAuthorized: true, qqInboundResult: rHostBusy,
    });
    expect(rHostBusy.dispatched).toBe(false);
    expect(rHostBusy.reason).toBe('busy');
    expect(getOrCreateNoInj).not.toHaveBeenCalled();
    expect((activeOwnerRec.replyTarget as { msgId?: string }).msgId).toBe('KEEP_ANCHOR_123');
    expect((activeOwnerRec.agent as { followup: ReturnType<typeof vi.fn> }).followup).not.toHaveBeenCalled();
    expect((activeOwnerRec.agent as { inject: ReturnType<typeof vi.fn> }).inject).not.toHaveBeenCalled();

    clearTurnActive(rec as never);
    expect(rec.panelTurnAuthorized).toBe(false);
  });

  it('5) qq_panel_manage 5 分钟滑动租约代次控制：未授权 list_commands 不续期、跨代不误续、损坏 records 被拒', async () => {
    expect(isValidPanelListResult({ ok: true, data: { records: [] } })).toBe(true);
    expect(isValidPanelListResult({ ok: true, data: { is_end: true } })).toBe(true);
    expect(isValidPanelListResult({ ok: true, data: { records: 'bad', is_end: true } })).toBe(false);
    expect(isValidPanelListResult({ ok: true, data: {} })).toBe(false);

    publishCommandCatalog('ns-ttl', [{ name: 'ping', description: '测活' }], []);
    const registered: Array<{ name: string; execute: (args: unknown) => Promise<{ ok: boolean; msg: string }> }> = [];
    const ctx = { tools: { register: (t: unknown) => registered.push(t as never) } };
    let curGen = 1;
    let authed = false;
    const leaveCalls: Array<{ gen: number; ext: boolean }> = [];
    const mockApi = {
      listPanels: vi.fn(async () => ({ ok: true as const, data: { records: 'corrupted' as unknown as [], is_end: true } })),
    };
    ensurePanelToolOnAgent([ctx], {
      ns: 'ns-ttl',
      scope: 'group',
      peerId: 'G_TTL',
      getApiClient: () => mockApi as never,
      isAuthorized: () => authed,
      enterLeaseCall: () => curGen,
      leaveLeaseCall: (gen, ext) => { leaveCalls.push({ gen, ext }); },
    });
    const tool = registered[0]!;

    // 未授权回合调 list_commands：允许只读，但绝不续期（shouldExtend === false）
    const rUnauthCmd = await tool.execute({ action: 'list_commands' });
    expect(rUnauthCmd.ok).toBe(true);
    expect(leaveCalls).toEqual([{ gen: 1, ext: false }]);

    // 授权回合调 list_commands：正常续期（shouldExtend === true）
    authed = true;
    const rAuthCmd = await tool.execute({ action: 'list_commands' });
    expect(rAuthCmd.ok).toBe(true);
    expect(leaveCalls[1]).toEqual({ gen: 1, ext: true });

    // list_panels 收到损坏非数组 records（即使 is_end: true）必须报错而不是谎称 0 个面板
    const rCorrupt = await tool.execute({ action: 'list_panels' });
    expect(rCorrupt.ok).toBe(false);
    expect(rCorrupt.msg).toContain('缺少 records');
    expect(leaveCalls[2]).toEqual({ gen: 1, ext: true });

    // 租约过期（enterLeaseCall 返回 0）：全部动作（含 list_commands）彻底拒绝且不发请求
    curGen = 0;
    mockApi.listPanels.mockClear();
    const prevLeaveCount = leaveCalls.length;
    const rExp1 = await tool.execute({ action: 'list_commands' });
    expect(rExp1.ok).toBe(false);
    expect(rExp1.msg).toContain('5 分钟');
    const rExp2 = await tool.execute({ action: 'list_panels' });
    expect(rExp2.ok).toBe(false);
    expect(rExp2.msg).toContain('5 分钟');
    expect(mockApi.listPanels).not.toHaveBeenCalled();
    expect(leaveCalls.length).toBe(prevLeaveCount);
  });

  it('6) SessionManager 在途租约跨到期点不提前解除隔离，且非特权回合被插话改写 turnSenderId 后绝不提权', () => {
    const fakeRec: { sessionId: string; turnSenderId?: string; panelTurnAuthorized?: boolean } = {
      sessionId: 'sid-1',
      turnSenderId: 'MEMBER_1',
      panelTurnAuthorized: false,
    };
    const sm = Object.create(SessionManager.prototype) as SessionManager & {
      panelToolLeases: Map<string, { gen: number; expiresAt: number; inFlight: number }>;
      panelLeaseSeq: number;
      webDirectTurnSessions: Map<string, { at: number; turn?: number }>;
      sessions: Map<string, unknown>;
      findByPeer: (sc: string, pid: string) => unknown;
      config: { groupAdmin: { owners: string[] } };
    };
    sm.panelToolLeases = new Map();
    sm.panelLeaseSeq = 0;
    sm.webDirectTurnSessions = new Map();
    sm.sessions = new Map([['k1', fakeRec]]);
    sm.config = { groupAdmin: { owners: ['OWNER_1'] } };
    sm.findByPeer = () => fakeRec;

    // 开启 5 分钟租约
    sm.enablePanelToolForPeer('group', 'G_ISO', 5_000);
    // 普通群友回合中途被混合批次插话升级了 turnSenderId='OWNER_1'，但 panelTurnAuthorized 仍为 false → 绝不提权
    fakeRec.turnSenderId = 'OWNER_1';
    expect(sm.isPanelManageAuthorized('group', 'G_ISO', 'sid-1')).toBe(false);

    // 合法特权回合进入在途调用后，模拟越过 expiresAt 到期点：
    //  · hasPanelToolForPeer === false（拒绝新工具调用）
    //  · hasActiveOrInFlightPanelLease === true（隔离与当前在途授权继续生效）
    fakeRec.panelTurnAuthorized = true;
    const gen1 = sm.enterPanelToolCall('group', 'G_ISO');
    expect(gen1).toBeGreaterThan(0);
    sm.panelToolLeases.get('group:G_ISO')!.expiresAt = Date.now() - 10;
    expect(sm.hasPanelToolForPeer('group', 'G_ISO')).toBe(false);
    expect(sm.enterPanelToolCall('group', 'G_ISO')).toBe(0);
    expect(sm.hasActiveOrInFlightPanelLease('group', 'G_ISO')).toBe(true);
    expect(sm.isPanelManageAuthorized('group', 'G_ISO', 'sid-1')).toBe(true);
    // 被替换的旧档 sessionId 即使租约在途也不得放行
    expect(sm.isPanelManageAuthorized('group', 'G_ISO', 'sid-old')).toBe(false);

    // 在途调用正常结束 → 同代次租约续期成功
    sm.leavePanelToolCall('group', 'G_ISO', gen1, true, 60_000);
    expect(sm.hasPanelToolForPeer('group', 'G_ISO')).toBe(true);

    // 主人在 DSH 宿主界面直发回合（webDirectTurnSessions）：即使未走 QQ 入站、甚至会话不在 this.sessions 中，租约期内也放行；turn/end 清空后立即拒绝
    fakeRec.panelTurnAuthorized = false;
    sm.markWebDirectTurn('sid-1');
    expect(sm.isWebDirectTurn('sid-1')).toBe(true);
    expect(sm.isPanelManageAuthorized('group', 'G_ISO', 'sid-1')).toBe(true);
    // 被替换旧档仍拒绝
    expect(sm.isPanelManageAuthorized('group', 'G_ISO', 'sid-old')).toBe(false);
    // 空闲回收/重启后不在 this.sessions 中的 WebUI 直发会话同样放行
    sm.findByPeer = () => undefined;
    expect(sm.isPanelManageAuthorized('group', 'G_ISO', 'sid-1')).toBe(true);
    // turn/end 清除后立刻失效
    sm.clearWebDirectTurn('sid-1');
    expect(sm.isWebDirectTurn('sid-1')).toBe(false);
    expect(sm.isPanelManageAuthorized('group', 'G_ISO', 'sid-1')).toBe(false);

    // 身份同源不变量：内存中有记录时，后台唤醒把 turnSenderId 清空/改成别人 ⇒ Web 直发标记自动失效
    sm.findByPeer = () => fakeRec;
    fakeRec.turnSenderId = 'OWNER_1';
    sm.markWebDirectTurn('sid-1');
    expect(sm.isWebDirectTurn('sid-1')).toBe(true);
    fakeRec.turnSenderId = undefined;   // injectToPeer / appendWake / clearTurnActive 的复位效果
    expect(sm.isWebDirectTurn('sid-1')).toBe(false);
    expect(sm.isPanelManageAuthorized('group', 'G_ISO', 'sid-1')).toBe(false);
    fakeRec.turnSenderId = 'OWNER_1';
    sm.markWebDirectTurn('sid-1');
    fakeRec.turnSenderId = 'STRANGER';
    expect(sm.isWebDirectTurn('sid-1')).toBe(false);

    // TTL 兜底：漏发 turn/end 且超过 TURN_STALE_MS 未再确认 ⇒ 惰性过期
    fakeRec.turnSenderId = 'OWNER_1';
    sm.markWebDirectTurn('sid-1');
    sm.webDirectTurnSessions.get('sid-1')!.at = Date.now() - 24 * 3600_000;
    expect(sm.isWebDirectTurn('sid-1')).toBe(false);
    expect(sm.webDirectTurnSessions.has('sid-1')).toBe(false);

    // 未配置主人白名单：Web 直发仍成立（主人在自己机器上打字），归属记为哨兵；被后台唤醒清空后同样失效
    sm.config = { groupAdmin: { owners: [] } };
    fakeRec.turnSenderId = WEB_DIRECT_ACTOR;
    sm.markWebDirectTurn('sid-1');
    expect(sm.isWebDirectTurn('sid-1')).toBe(true);
    fakeRec.turnSenderId = undefined;
    expect(sm.isWebDirectTurn('sid-1')).toBe(false);
  });

  it('7) 生产注册的 session/event 监听：按 (session, event) 双参数在 turn/end 撤销 Web 直发标记与「本回合」插话覆盖', async () => {
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const hostRoot = {
      on: (ev: string, fn: (...a: unknown[]) => unknown) => { handlers.set(ev, fn); return () => { handlers.delete(ev); }; },
    };
    const rec = { sessionId: 'sid-web', scope: 'group', peerId: 'G_EV', turnSenderId: 'OWNER_1' };
    const sm = Object.create(SessionManager.prototype) as SessionManager & Record<string, unknown>;
    Object.assign(sm, {
      ctx: { [Symbol.for('cordis.root')]: hostRoot },
      webDirectTurnSessions: new Map(),
      seenWebDirectMsgKeys: new Set(),
      busySendModeOverrides: new Map(),
      sessions: new Map([['k', rec]]),
      hostListenerDisposers: [],
      disposed: false,
      config: { groupAdmin: { owners: ['OWNER_1'] }, behavior: { debounce: { busySendMode: 'queue' } } },
      logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    });
    try { await sm.ensureGroupRules(rec as never); } catch { /* 其余监听的副作用与本用例无关 */ }
    const onEvent = handlers.get('session/event');
    expect(typeof onEvent).toBe('function');

    sm.markWebDirectTurn('sid-web');
    expect(sm.setBusySendModeOverride('group', 'G_EV', 'interject', { untilTurnEnd: true })).toBe(true);
    expect(sm.effectiveBusySendMode('group', 'G_EV').mode).toBe('interject');

    onEvent!({ header: { id: 'sid-web' } }, { type: 'assistant/message' });
    expect(sm.isWebDirectTurn('sid-web')).toBe(true);
    expect(sm.effectiveBusySendMode('group', 'G_EV').source).toBe('override');

    onEvent!({ header: { id: 'sid-web' } }, { type: 'turn/end' });
    expect(sm.isWebDirectTurn('sid-web')).toBe(false);
    expect(sm.effectiveBusySendMode('group', 'G_EV')).toEqual({ mode: 'queue', source: 'config' });

    // 空闲回收 / 宿主恢复、不在 this.sessions 里的会话：按本实例 sessionKey 反查 peer 后同样撤销
    (sm as unknown as { sessionKeyOfSession: (s: string) => string }).sessionKeyOfSession = (s: string) =>
      (s === 'sid-resumed' || s === 'sid-old-gen' ? 'qqbot:app1:c2c:U_RES' : '');
    (sm as unknown as { modelResolver: { getSessionId: (k: string) => string | undefined }; deriveSessionId: (k: string) => string }).modelResolver = {
      getSessionId: (k: string) => (k === 'qqbot:app1:c2c:U_RES' ? 'sid-resumed' : undefined),
    };
    (sm as unknown as { deriveSessionId: (k: string) => string }).deriveSessionId = () => 'sid-derived';
    expect(sm.setBusySendModeOverride('c2c', 'U_RES', 'queue', { untilTurnEnd: true })).toBe(true);
    // 被 /new 替换掉的旧会话晚到 turn/end：绝不误清当前会话（sid-resumed）的覆盖
    onEvent!({ header: { id: 'sid-old-gen' } }, { type: 'turn/end' });
    expect(sm.getBusySendModeOverride('c2c', 'U_RES')?.mode).toBe('queue');
    // 当前绑定会话 sid-resumed 的 turn/end 正常撤销
    onEvent!({ header: { id: 'sid-resumed' } }, { type: 'turn/end' });
    expect(sm.getBusySendModeOverride('c2c', 'U_RES')).toBeUndefined();
  });

  it('8) 扩展插话/排队覆盖：单会话生效、TTL 过期、null 清除、非法参数拒绝', () => {
    const sm = Object.create(SessionManager.prototype) as SessionManager & Record<string, unknown>;
    Object.assign(sm, {
      busySendModeOverrides: new Map(),
      config: { behavior: { debounce: { busySendMode: 'interject' } } },
    });
    expect(sm.effectiveBusySendMode('group', 'G_A')).toEqual({ mode: 'interject', source: 'config' });
    expect(sm.setBusySendModeOverride('group', 'G_A', 'queue', { by: 'focus-ext' })).toBe(true);
    expect(sm.effectiveBusySendMode('group', 'G_A').mode).toBe('queue');
    expect(sm.getBusySendModeOverride('group', 'G_A')?.by).toBe('focus-ext');
    // 只影响指定会话
    expect(sm.effectiveBusySendMode('group', 'G_B').mode).toBe('interject');
    expect(sm.effectiveBusySendMode('c2c', 'G_A').mode).toBe('interject');
    // TTL 过期惰性清理
    sm.setBusySendModeOverride('c2c', 'U_1', 'queue', { ttlMs: 5_000 });
    (sm.busySendModeOverrides as Map<string, { expiresAt?: number }>).get('c2c:U_1')!.expiresAt = Date.now() - 1;
    expect(sm.getBusySendModeOverride('c2c', 'U_1')).toBeUndefined();
    // null 清除
    expect(sm.setBusySendModeOverride('group', 'G_A', null)).toBe(true);
    expect(sm.effectiveBusySendMode('group', 'G_A').source).toBe('config');
    // 非法参数
    expect(sm.setBusySendModeOverride('channel', 'G_A', 'queue')).toBe(false);
    expect(sm.setBusySendModeOverride('group', '', 'queue')).toBe(false);
    expect(sm.setBusySendModeOverride('group', 'G_A', 'whatever' as never)).toBe(false);
    // 非法 ttlMs 直接拒绝，绝不静默变成永久覆盖
    for (const bad of [0, -1000, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(sm.setBusySendModeOverride('group', 'G_T', 'queue', { ttlMs: bad })).toBe(false);
    }
    expect(sm.getBusySendModeOverride('group', 'G_T')).toBeUndefined();
    // 只设 untilTurnEnd 时带兜底过期（turn/end 漏达不永久残留）
    expect(sm.setBusySendModeOverride('group', 'G_U', 'interject', { untilTurnEnd: true })).toBe(true);
    expect(typeof sm.getBusySendModeOverride('group', 'G_U')?.expiresAt).toBe('number');
  });

  it('9) caps.setBusySendMode / getBusySendMode 只作用于签发实例，默认当前会话，钩子可显式点名', async () => {
    const calls: unknown[][] = [];
    const fakeMgr = {
      config: { appId: 'app-busy' },
      setBusySendModeOverride: (...a: unknown[]) => { calls.push(a); return true; },
      effectiveBusySendMode: () => ({ mode: 'queue', source: 'override', override: { untilTurnEnd: true, by: 'x' } }),
    };
    const otherMgr = {
      config: { appId: 'app-other' },
      dataRoot: '/srv/shared-root',
      setBusySendModeOverride: () => { throw new Error('不应命中别的实例'); },
    };
    registerSessionManager('ns-busy', fakeMgr as never);
    registerSessionManager('ns-other', otherMgr as never);
    try {
      const caps = makeExtCaps({ settingsNs: 'ns-busy', appId: 'app-busy', scope: 'group', peerId: 'G_CUR', selfName: 'focus-ext' });
      expect(await caps.setBusySendMode('queue', { untilTurnEnd: true })).toBe(true);
      expect(calls[0]?.slice(0, 3)).toEqual(['group', 'G_CUR', 'queue']);
      expect((calls[0]?.[3] as { untilTurnEnd?: boolean }).untilTurnEnd).toBe(true);
      expect((calls[0]?.[3] as { by?: string }).by).toBe('focus-ext');
      expect(await caps.setBusySendMode('interject', { scope: 'c2c', peerId: 'U_X', ttlMs: 60_000 })).toBe(true);
      expect(calls[1]?.slice(0, 3)).toEqual(['c2c', 'U_X', 'interject']);
      expect(await caps.setBusySendMode('bad' as never)).toBe(false);
      const st = await caps.getBusySendMode();
      expect(st).toEqual({ mode: 'queue', source: 'override', expiresAt: undefined, untilTurnEnd: true, by: 'x' });

      // 显式 settingsNs 未命中（实例已停用/卸载）：直接失败，绝不回退到同 appId / 同 dataRoot 的别的实例
      const goneCaps = makeExtCaps({ settingsNs: 'ns-gone', appId: 'app-other', scope: 'group', peerId: 'G_CUR' });
      expect(await goneCaps.setBusySendMode('queue')).toBe(false);
      expect(await goneCaps.getBusySendMode()).toBeUndefined();

      // 无 settingsNs、显式有 appId 但该 appId 已停用：同样 fail-closed，绝不滑落到共享同一 dataRoot 的别的实例
      const goneAppCaps = makeExtCaps({ appId: 'app-offline', dataRoot: '/srv/shared-root', scope: 'group', peerId: 'G_CUR' });
      expect(await goneAppCaps.setBusySendMode('queue')).toBe(false);
      expect(await goneAppCaps.getBusySendMode()).toBeUndefined();

      const hookCaps = makeExtCaps({ settingsNs: 'ns-busy', appId: 'app-busy' });
      expect(await hookCaps.setBusySendMode('queue')).toBe(false);   // 钩子没有当前会话：必须显式点名
    } finally {
      registerSessionManager('ns-busy', undefined);
      registerSessionManager('ns-other', undefined);
    }
  });

  it('2) Dock 私聊 C2C askAiToConfigurePanels：固定投递到 peerId、严按 settingsNs 匹配、失败时回滚工具登记', async () => {
    let seenPeerId = '';
    let seenSenderId = '';
    let throwCreate = false;
    const rec: Record<string, unknown> = {
      sessionKey: 'qqbot:999999:c2c:USER_P',
      scope: 'c2c',
      peerId: 'USER_P',
      turnActive: false,
      turnDispatched: false,
      turnSenderId: undefined,
      panelTurnAuthorized: false,
      agent: { followup: vi.fn(), inject: vi.fn() },
    };
    const enabledPeers = new Set<string>();
    const mgrA = {
      settingsNs: 'ns-real-a',
      config: { appId: '100001', appSecret: 'secA', settingsNs: 'ns-real-a', groupAdmin: { owners: ['OWNER_1'] } },
      hasPanelToolForPeer: (sc: string, p: string) => enabledPeers.has(`${sc}:${p}`),
      enablePanelToolForPeer: (sc: string, p: string) => { enabledPeers.add(`${sc}:${p}`); return true; },
      revokePanelToolForPeer: (sc: string, p: string) => { enabledPeers.delete(`${sc}:${p}`); },
      mediaApi: {
        listPanels: vi.fn(async () => ({ ok: true as const, data: { records: [], is_end: true } })),
        getPanel: vi.fn(),
      },
      getOrCreate: vi.fn(async (_sc: string, pid: string, sid: string) => {
        if (throwCreate) throw new Error('cwd migration failed');
        seenPeerId = pid;
        seenSenderId = sid;
        return rec;
      }),
      ensureChannelTools: vi.fn(async () => {}),
      ensureChannelContext: vi.fn(async () => {}),
      ensureGroupRules: vi.fn(async () => {}),
    } as never;

    registerSessionManager('ns-real-a', mgrA);
    try {
      // 严禁把 AppID 当成命名空间命中实例 A
      const rWrongNs = await askAiToConfigurePanels('100001', 'c2c', 'USER_P');
      expect(rWrongNs.ok).toBe(false);

      // 正确命名空间 + C2C 目标 USER_P（即使 owners[0] === 'OWNER_1'，也必须投递给 USER_P！）
      const rOk = await askAiToConfigurePanels('ns-real-a', 'c2c', 'USER_P', '配置常用命令');
      expect(rOk.ok).toBe(true);
      expect(seenPeerId).toBe('USER_P');
      expect(seenSenderId).toBe('USER_P');
      expect(rec.panelTurnAuthorized).toBe(true);

      // getOrCreate 抛错时必须返回 ok: false 并回滚新登记的 panelToolPeers
      enabledPeers.clear();
      clearTurnActive(rec as never);
      throwCreate = true;
      const rFail = await askAiToConfigurePanels('ns-real-a', 'c2c', 'USER_P2');
      expect(rFail.ok).toBe(false);
      expect(enabledPeers.has('c2c:USER_P2')).toBe(false);
    } finally {
      registerSessionManager('ns-real-a', undefined);
    }
  });

  it('3) BotplayController command 按钮正确把点击者 presser 传给 commandExecutor 第三参', async () => {
    const sent: string[] = [];
    const sender = {
      sendMarkdown: vi.fn(async (_t: unknown, txt: string) => { sent.push(txt); }),
    } as never;
    const ctrl = new BotplayController(
      {} as never,
      sender,
      { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } as never,
      () => [{ id: 'ev1', name: '管理卡', trigger: 't', buttons: [{ id: 'b1', label: '切模型', botAction: { type: 'command', text: 'model' } }] }] as never,
      () => ['OWNER_1'],
      () => '',
    );
    const execCalls: Array<{ cmd: string; actor?: string }> = [];
    ctrl.setCommandExecutor(async (cmd, _target, actor) => {
      execCalls.push({ cmd, actor });
      return actor === 'OWNER_1' ? 'OK_OWNER' : 'DENIED';
    });
    // 借助内部 cards 放一张有效卡模拟点击
    (ctrl as unknown as { cards: Map<string, unknown> }).cards.set('card1', {
      cardId: 'card1',
      eventId: 'ev1',
      eventName: '管理卡',
      expireAt: Date.now() + 60_000,
      remainClicks: 5,
      perm: { type: 'all' },
      buttons: [{ id: 'b1', label: '切模型', botAction: { type: 'command', text: '/model' } }],
    });

    await ctrl.handleInteraction({
      id: 'i1',
      group_member_openid: 'OWNER_1',
      data: { type: 11, resolved: { button_data: 'bp:card1:b1' } },
    }, { scope: 'group', targetId: 'G_1' });
    await ctrl.handleInteraction({
      id: 'i2',
      group_member_openid: 'STRANGER',
      data: { type: 11, resolved: { button_data: 'bp:card1:b1' } },
    }, { scope: 'group', targetId: 'G_1' });
    expect(execCalls).toEqual([
      { cmd: 'model', actor: 'OWNER_1' },
      { cmd: 'model', actor: 'STRANGER' },
    ]);
    expect(sent).toContain('OK_OWNER');
    expect(sent).toContain('DENIED');
  });

  it('4) settings-host.js QQ_API_PATH_RE 严格拦截路径穿越与无 panel_id 的 /v2/panels/target', () => {
    const src = readFileSync(resolve(process.cwd(), 'settings-host.js'), 'utf8');
    const m = src.match(/const QQ_API_PATH_RE = (\/.*\/);/);
    expect(m).toBeTruthy();
    const re = new RegExp(m![1]!.slice(1, -1));
    expect(re.test('/v2/menu')).toBe(true);
    expect(re.test('/v2/panels')).toBe(true);
    expect(re.test('/v2/panels/panel_abc-123')).toBe(true);
    expect(re.test('/v2/panels/panel_abc-123/target')).toBe(true);
    // 必须全部拦截
    expect(re.test('/v2/panels/..')).toBe(false);
    expect(re.test('/v2/panels/../menu')).toBe(false);
    expect(re.test('/v2/panels/.')).toBe(false);
    expect(re.test('/v2/panels/target')).toBe(false);
    expect(re.test('/v2/panels/a/b')).toBe(false);
    expect(re.test('/v2/groups/123/info')).toBe(false);
  });
});
