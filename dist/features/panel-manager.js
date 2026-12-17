/**
 * panel-manager.ts —— QQ 指令面板（/v2/panels）与私聊自定义菜单（/v2/menu）核心模块
 *
 * 职责：
 *  1. 维护每个机器人实例（按 settingsNs 隔离）实时探测到的全部斜杠命令目录（内置 + 扩展），
 *     挂到 globalThis[Symbol.for('dsh-qqbot.commandCatalog')]，供设置页与 AI 工具共享。
 *  2. 校验面板元素 / 菜单项是否符合官方 2026-12-16 规格（20 面板 × 20 项、name ≤ 14 字符、desc ≤ 30 字符、https 链接等）。
 *  3. 按会话按需注册 `qq_panel_manage` 工具 —— 不做全局注册、不做 restrict 显隐，
 *     仅在用户点 Dock「🤖 让 AI 帮配指令面板」或发 `/panel` 时向该会话注册一次，其他会话零开销。
 *  4. 拼装一次性指令面板配置指南，供按钮唤醒与 `/panel` 共用。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
const CATALOG_KEY = Symbol.for('dsh-qqbot.commandCatalog');
function catalogMap() {
    const g = globalThis;
    if (!g[CATALOG_KEY])
        g[CATALOG_KEY] = new Map();
    return g[CATALOG_KEY];
}
function normalizeCommandEntry(raw, source) {
    if (!raw || typeof raw !== 'object')
        return null;
    const c = raw;
    const names = (Array.isArray(c.name) ? c.name : [c.name])
        .map((s) => String(s ?? '').trim().replace(/^\/+/, ''))
        .filter(Boolean);
    if (names.length === 0)
        return null;
    const primary = names[0];
    const aliases = Array.from(new Set(names.slice(1)));
    // 严格按真实门控判定（authorized 回调或显式 ownerOnly），不再手写猜测名册
    const ownerOnly = Boolean(c.ownerOnly || typeof c.authorized === 'function');
    return {
        name: primary,
        aliases,
        description: String(c.description ?? '').trim(),
        usage: String(c.usage ?? `/${primary}`).trim(),
        source,
        ownerOnly,
    };
}
/** 由 middleware-setup 在首次启动及热重载命令表时发布本实例命令目录 */
export function publishCommandCatalog(ns, builtinCmds, extCmds) {
    const key = String(ns || '').trim() || 'im-qqbot';
    const out = [];
    const seen = new Set();
    const pushAll = (list, src) => {
        for (const raw of list) {
            const entry = normalizeCommandEntry(raw, src);
            if (!entry)
                continue;
            const id = entry.name.toLowerCase();
            if (seen.has(id))
                continue;
            seen.add(id);
            out.push(entry);
        }
    };
    pushAll(builtinCmds, 'builtin');
    pushAll(extCmds, 'extension');
    // 确保被中间件提前拦截的 /stop 也在列表内
    if (!seen.has('stop')) {
        out.push({
            name: 'stop',
            aliases: ['bot-stop'],
            description: '停止当前正在生成的回复',
            usage: '/stop',
            source: 'builtin',
            ownerOnly: false,
        });
    }
    catalogMap().set(key, out);
    return out;
}
/** 读取指定实例当前已探测到的命令目录（严格按 settingsNs 精确匹配，绝不跨实例回退） */
export function getCommandCatalog(ns) {
    const map = catalogMap();
    const key = String(ns || '').trim();
    if (!key)
        return [];
    const exact = map.get(key);
    return Array.isArray(exact) ? exact.slice() : [];
}
/** 按官方口径计算字符宽（1 个非 ASCII 汉字算 2 字符，ASCII 算 1） */
export function weightedCharLen(s) {
    let n = 0;
    for (const ch of String(s ?? '')) {
        n += ch.charCodeAt(0) > 0x7f ? 2 : 1;
    }
    return n;
}
export function validatePanelItems(rawItems) {
    if (!Array.isArray(rawItems))
        return { ok: false, error: 'items 必须是数组' };
    if (rawItems.length > 20)
        return { ok: false, error: `单个指令面板最多 20 个元素（当前 ${rawItems.length} 个）` };
    const items = [];
    for (let i = 0; i < rawItems.length; i += 1) {
        const it = rawItems[i];
        if (!it || typeof it !== 'object')
            return { ok: false, error: `第 ${i + 1} 项必须是对象` };
        const type = String(it.type ?? 'command').trim();
        if (type !== 'command' && type !== 'link') {
            return { ok: false, error: `第 ${i + 1} 项 type 只能是 command 或 link（收到 ${type}）` };
        }
        const name = String(it.name ?? '').trim();
        if (!name)
            return { ok: false, error: `第 ${i + 1} 项缺少 name` };
        if (weightedCharLen(name) > 14) {
            return { ok: false, error: `第 ${i + 1} 项 name「${name}」超过官方上限 14 字符（约 7 个汉字）` };
        }
        const desc = it.desc !== undefined ? String(it.desc).trim() : '';
        if (desc && weightedCharLen(desc) > 30) {
            return { ok: false, error: `第 ${i + 1} 项 desc 超过官方上限 30 字符（约 15 个汉字）` };
        }
        const item = { type, name };
        if (desc)
            item.desc = desc;
        if (typeof it.only_admin === 'boolean')
            item.only_admin = it.only_admin;
        if (type === 'link') {
            const link = String(it.link ?? '').trim();
            if (!/^https:\/\//i.test(link)) {
                return { ok: false, error: `第 ${i + 1} 项为 link 类型，link 必须以 https:// 开头` };
            }
            item.link = link;
        }
        items.push(item);
    }
    return { ok: true, items };
}
export function validateMenuConfig(rawMenu) {
    if (!rawMenu || typeof rawMenu !== 'object' || Array.isArray(rawMenu)) {
        return { ok: false, error: '缺少有效的 menu 对象（清空菜单请显式传 { items: [] }）' };
    }
    const m = rawMenu;
    if (!Array.isArray(m.items)) {
        return { ok: false, error: 'menu.items 必须是数组（清空菜单请显式传 items: []，禁止省略或传非数组）' };
    }
    const rawItems = m.items;
    if (rawItems.length > 10)
        return { ok: false, error: `自定义菜单最多 10 项（当前 ${rawItems.length} 项）` };
    const items = [];
    for (let i = 0; i < rawItems.length; i += 1) {
        const it = rawItems[i];
        if (!it || typeof it !== 'object')
            return { ok: false, error: `菜单第 ${i + 1} 项必须是对象` };
        const type = String(it.type ?? '').trim();
        if (!['switch', 'send_message', 'link', 'menu'].includes(type)) {
            return { ok: false, error: `菜单第 ${i + 1} 项 type 只能是 switch / send_message / link / menu` };
        }
        const name = String(it.name ?? '').trim();
        if (!name)
            return { ok: false, error: `菜单第 ${i + 1} 项缺少 name` };
        if (weightedCharLen(name) > 10) {
            return { ok: false, error: `菜单第 ${i + 1} 项 name「${name}」超过官方上限 10 字符（约 5 个汉字）` };
        }
        const out = { name, type: type };
        if (type === 'send_message') {
            const msg = String(it.send_message ?? '').trim();
            if (!msg)
                return { ok: false, error: `菜单第 ${i + 1} 项为 send_message，缺少 send_message` };
            out.send_message = msg;
        }
        else if (type === 'link') {
            const link = String(it.link ?? '').trim();
            if (!/^https:\/\//i.test(link))
                return { ok: false, error: `菜单第 ${i + 1} 项 link 必须以 https:// 开头` };
            out.link = link;
        }
        else if (type === 'switch') {
            const sw = (it.switch && typeof it.switch === 'object' ? it.switch : {});
            const sid = String(sw.switch_id ?? '').trim();
            if (!sid)
                return { ok: false, error: `菜单第 ${i + 1} 项为 switch，缺少 switch.switch_id` };
            out.switch = { switch_id: sid, default: Boolean(sw.default) };
        }
        else if (type === 'menu') {
            const subs = Array.isArray(it.sub_menu_items) ? it.sub_menu_items : [];
            if (subs.length === 0 || subs.length > 5) {
                return { ok: false, error: `菜单第 ${i + 1} 项为折叠子菜单，sub_menu_items 须为 1~5 项` };
            }
            out.sub_menu_items = [];
            for (let j = 0; j < subs.length; j += 1) {
                const sub = subs[j];
                const st = String(sub?.type ?? '').trim();
                const sn = String(sub?.name ?? '').trim();
                if (!sn || weightedCharLen(sn) > 14) {
                    return { ok: false, error: `菜单第 ${i + 1} 项第 ${j + 1} 个子项 name 须为 1~14 字符` };
                }
                if (st === 'send_message') {
                    const sm = String(sub?.send_message ?? '').trim();
                    if (!sm)
                        return { ok: false, error: `菜单第 ${i + 1} 项第 ${j + 1} 个子项缺少 send_message` };
                    out.sub_menu_items.push({ name: sn, type: 'send_message', send_message: sm });
                }
                else if (st === 'link') {
                    const sl = String(sub?.link ?? '').trim();
                    if (!/^https:\/\//i.test(sl))
                        return { ok: false, error: `菜单第 ${i + 1} 项第 ${j + 1} 个子项 link 必须以 https:// 开头` };
                    out.sub_menu_items.push({ name: sn, type: 'link', link: sl });
                }
                else {
                    return { ok: false, error: `子菜单仅支持 send_message 或 link（不支持嵌套 menu）` };
                }
            }
        }
        items.push(out);
    }
    return { ok: true, menu: { items } };
}
/** 一次性上下文指南（供 Dock 按钮唤醒与 /panel 斜杠命令共用） */
export function buildPanelGuidePrompt(opts) {
    const builtin = opts.commands.filter((c) => c.source === 'builtin');
    const ext = opts.commands.filter((c) => c.source === 'extension');
    const fmtCmd = (c) => {
        const aliasPart = c.aliases.length ? `（别名: ${c.aliases.map((a) => '/' + a).join(', ')}）` : '';
        const adminPart = c.ownerOnly ? ' [建议仅管理员/主人]' : '';
        const descPart = c.description ? ` — ${c.description}` : '';
        return `  · /${c.name}${aliasPart}${adminPart}${descPart}`;
    };
    const lines = [
        '【指令面板配置模式】已为本会话注册工具 `qq_panel_manage`，你可以直接用它管理 QQ 机器人的指令面板（/v2/panels）和私聊底部自定义菜单（/v2/menu）。',
        `· 当前会话：${opts.scope === 'group' ? 'QQ 群聊' : 'QQ 私聊'}（scope=${opts.scope}, peerId=${opts.peerId}, ns=${opts.ns}）`,
        '',
        '【官方规格与硬限制】',
        '1. 指令面板（/v2/panels）：每个机器人最多 **20 个面板**；每个面板最多 **20 个元素**。',
        '2. 场景与范围：`scope` 区分 `group`（群聊）和 `c2c`（私聊）；`target_type` 可选 `all`（对该场景所有群/用户生效）或 `specific`（仅对指定群/用户生效，可用 `bind_targets`/`unbind_targets` 绑定当前会话，单次最多 20 个、单面板最多 1000 个）。',
        '3. 元素字段：`type` = `command`（指令）或 `link`（https:// 跳转）；`name` **最多 14 字符（约 7 汉字，点击 command 时会直接填入聊天输入框，建议填 `/命令名`）**；`desc` **最多 30 字符（约 15 汉字）**；`only_admin` = true 表示仅群管理员可点；`remark`（≤255 字）用于标记面板名称/用途，不对用户展示。',
        '4. 私聊底部菜单（/v2/menu）：**仅 C2C 私聊全局生效**，最多 10 项（name ≤ 10 字符 / 5 汉字），支持 `send_message` / `link` / `menu`（≤5 子项）/ `switch`。',
        '',
        `【当前实例已探测到的内置斜杠命令（${builtin.length} 个）】`,
        ...(builtin.length ? builtin.map(fmtCmd) : ['  （暂未探测到）']),
        '',
        `【当前实例已探测到的扩展斜杠命令（${ext.length} 个）】`,
        ...(ext.length ? ext.map(fmtCmd) : ['  （无扩展命令）']),
    ];
    if (Array.isArray(opts.existingPanels)) {
        lines.push('', `【当前已存在的指令面板（共 ${opts.existingPanels.length} / 20 个）】`);
        if (opts.panelsFetchNote)
            lines.push(`  ⚠️ ${opts.panelsFetchNote}`);
        if (opts.existingPanels.length === 0) {
            lines.push(opts.panelsFetchNote ? '  （拉取不完整，请先用 qq_panel_manage 核实）' : '  （暂无，可以直接创建）');
        }
        else {
            for (const p of opts.existingPanels) {
                const title = p.panel?.remark || p.panel_id;
                const cnt = Array.isArray(p.panel?.items) ? p.panel.items.length : 0;
                const bound = p.target_type === 'specific'
                    ? (p.scope === 'group'
                        ? (Array.isArray(p.group_openids)
                            ? (p.group_openids.includes(opts.peerId) ? ' · ★已绑定本群' : ` · 已绑 ${p.group_openids.length} 群`)
                            : ' · 绑定名单待查')
                        : (Array.isArray(p.user_openids)
                            ? (p.user_openids.includes(opts.peerId) ? ' · ★已绑定本私聊' : ` · 已绑 ${p.user_openids.length} 人`)
                            : ' · 绑定名单待查'))
                    : '';
                lines.push(`  · [${p.scope}/${p.target_type}] ${title}（id=${p.panel_id}，${cnt} 项${bound}）`);
            }
        }
    }
    else if (opts.panelsFetchNote) {
        lines.push('', '【当前已存在的指令面板】', `  ⚠️ ${opts.panelsFetchNote}`);
    }
    lines.push('（说明：本工具仅注册在当前会话；任何读写远端面板/菜单的操作都会实时校验当前回合是否由主人或本机设置面板触发。）');
    lines.push('');
    if (opts.requirement && opts.requirement.trim()) {
        lines.push(`【主人具体需求】${opts.requirement.trim()}`);
        lines.push('请按主人需求使用 `qq_panel_manage` 查看或修改配置，并在操作完成后简明汇报结果（面板 ID、包含哪些指令、生效范围）。');
    }
    else {
        lines.push('请先简要确认主人想给哪些场景（当前群 / 全部群 / 私聊）配哪些常用命令或链接，也可以先给出一套清晰的推荐方案征求确认后再调 `qq_panel_manage` 保存。');
    }
    return lines.join('\n');
}
/** 校验 listPanels 返回体是否为有效列表（显式 records 数组，或 records 缺失且 is_end: true；拦截损坏的非数组 records 或空白 HTTP 200 {}） */
export function isValidPanelListResult(r) {
    return !!(r && r.ok === true && r.data && (Array.isArray(r.data.records) || (r.data.records === undefined && r.data.is_end === true)));
}
/** 构造可按会话注册一次的 `qq_panel_manage` 工具 */
export function createPanelManageTool(env) {
    return defineTool({
        name: 'qq_panel_manage',
        description: '【仅主人明确要求时调用】管理 QQ 机器人的指令面板（/v2/panels，支持群聊/私聊、all/specific、最多 20 面板 × 20 项）和私聊底部自定义菜单（/v2/menu，仅 C2C 全局生效），以及探测当前机器人全部内置和扩展斜杠命令。普通群友请求一律拒绝。',
        parameters: {
            action: {
                type: 'string',
                required: true,
                enum: [
                    'list_commands',
                    'list_panels',
                    'get_panel',
                    'create_panel',
                    'update_panel',
                    'delete_panel',
                    'bind_targets',
                    'unbind_targets',
                    'get_menu',
                    'update_menu',
                ],
                description: 'list_commands=探测全部可用斜杠命令 | list_panels=查已有面板 | get_panel=查单个面板详情及绑定名单 | create_panel=新建面板 | update_panel=改面板内容和备注 | delete_panel=删面板 | bind_targets=绑定群/用户到 specific 面板 | unbind_targets=解绑 | get_menu=查私聊底部菜单 | update_menu=改私聊底部菜单',
            },
            scope: {
                type: 'string',
                enum: ['group', 'c2c', 'all'],
                description: 'list_panels 时可选 group/c2c/all（默认 all）；create_panel 时必填 group 或 c2c',
            },
            include_targets: {
                type: 'boolean',
                description: 'list_panels 时设为 true 会顺带拉取每个 specific 面板的绑定群/用户名单',
            },
            panel_id: {
                type: 'string',
                description: 'get_panel / update_panel / delete_panel / bind_targets / unbind_targets 时的面板 ID',
            },
            target_type: {
                type: 'string',
                enum: ['all', 'specific'],
                description: 'create_panel 时的生效范围：all=该场景全生效 / specific=仅对指定群或用户生效（默认 specific）',
            },
            remark: {
                type: 'string',
                description: '面板备注/用途名（≤255 字，不对用户展示，便于区分）',
            },
            items: {
                type: 'array',
                description: 'create_panel / update_panel 时的面板元素（≤20 项）：[{ type: "command"|"link", name: "≤14字符", desc?: "≤30字符", only_admin?: boolean, link?: "https://..." }]',
                items: { type: 'object', additionalProperties: true, properties: {} },
            },
            group_openids: {
                type: 'array',
                description: 'group 场景 specific 面板绑定的群 openid 列表（≤20 个；bind_targets/unbind_targets 在群聊中省略时默认取当前群）',
                items: { type: 'string' },
            },
            user_openids: {
                type: 'array',
                description: 'c2c 场景 specific 面板绑定的用户 openid 列表（≤20 个；bind_targets/unbind_targets 在私聊中省略时默认取当前用户）',
                items: { type: 'string' },
            },
            menu: {
                type: 'object',
                additionalProperties: true,
                description: 'update_menu 时的菜单配置：{ items: [{ name, type: "send_message"|"link"|"menu"|"switch", send_message?, link?, sub_menu_items?, switch? }] }（≤10 项）',
                properties: {},
            },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: true,
                properties: {
                    ok: { type: 'boolean', required: true },
                    msg: { type: 'string', required: true },
                },
            },
            render: (_a, v) => [{ type: 'text', text: String(v?.msg ?? '') }],
        },
        async execute(rawArgs) {
            // 5 分钟滑动失效守卫（带代次与在途计数）：超时后本工具彻底不可用，必须由主人在 Dock 或通过 /panel 重新触发注册
            let leaseGen = 0;
            if (typeof env.enterLeaseCall === 'function') {
                leaseGen = env.enterLeaseCall();
                if (leaseGen <= 0) {
                    return {
                        ok: false,
                        msg: '⏰ 指令面板配置工具已超过 5 分钟未使用并自动失效，请由主人重新在悬浮球「单会话设置 → 🎛 指令面板」点击「🤖 让 AI 帮配指令面板」或发送 /panel 再次开启。',
                    };
                }
            }
            else if (typeof env.isLeaseActive === 'function' && !env.isLeaseActive()) {
                return {
                    ok: false,
                    msg: '⏰ 指令面板配置工具已超过 5 分钟未使用并自动失效，请由主人重新在悬浮球「单会话设置 → 🎛 指令面板」点击「🤖 让 AI 帮配指令面板」或发送 /panel 再次开启。',
                };
            }
            const a = (rawArgs ?? {});
            const action = String(a.action ?? '').trim();
            const run = async () => {
                if (action === 'list_commands') {
                    const cmds = getCommandCatalog(env.ns);
                    const lines = cmds.map((c) => `/${c.name}${c.aliases.length ? ` (${c.aliases.map((x) => '/' + x).join(', ')})` : ''} [${c.source}${c.ownerOnly ? ', 仅管理' : ''}] ${c.description}`);
                    return {
                        ok: true,
                        // 未授权回合即便只读了命令清单，也绝不延长 5 分钟租约
                        touched: typeof env.isAuthorized !== 'function' || env.isAuthorized(),
                        msg: `共探测到 ${cmds.length} 个斜杠命令（内置 ${cmds.filter((c) => c.source === 'builtin').length} + 扩展 ${cmds.filter((c) => c.source === 'extension').length}）：\n${lines.join('\n')}`,
                    };
                }
                // 除 list_commands 外，所有远端面板/菜单读写操作均实时校验当前回合是否由白名单主人（或本机设置面板）触发（fail-closed）
                if (typeof env.isAuthorized === 'function' && !env.isAuthorized()) {
                    return {
                        ok: false,
                        touched: false,
                        msg: '⚠️ 权限拒绝：指令面板与私聊菜单操作仅允许白名单主人（或本机设置面板触发的回合）执行，普通群成员的请求已拦截。',
                    };
                }
                const api = env.getApiClient();
                if (!api)
                    return { ok: false, touched: true, msg: '当前机器人 API 客户端未就绪（缺少 appId/appSecret）' };
                if (action === 'list_panels') {
                    const sc = String(a.scope ?? 'all');
                    const scopes = sc === 'group' || sc === 'c2c' ? [sc] : ['group', 'c2c'];
                    const all = [];
                    const errs = [];
                    let okScopes = 0;
                    for (const s of scopes) {
                        let cursor = '';
                        let scOk = false;
                        for (let page = 0; page < 5; page += 1) {
                            const r = await api.listPanels(s, { cursor, limit: 50 });
                            if (!isValidPanelListResult(r)) {
                                errs.push(`${s}: ${r.ok ? '返回缺少 records 数据' : r.err.human}`);
                                scOk = false;
                                break;
                            }
                            scOk = true;
                            const recs = Array.isArray(r.data?.records) ? r.data.records : [];
                            all.push(...recs);
                            if (r.data?.is_end || !r.data?.next_cursor)
                                break;
                            cursor = String(r.data.next_cursor);
                        }
                        if (scOk)
                            okScopes += 1;
                    }
                    if (a.include_targets === true) {
                        for (let i = 0; i < all.length; i += 1) {
                            const p = all[i];
                            if (p.target_type !== 'specific')
                                continue;
                            const det = await api.getPanel(p.panel_id);
                            if (det.ok && det.data)
                                all[i] = { ...p, ...det.data };
                        }
                    }
                    if (okScopes === 0 && errs.length > 0) {
                        return { ok: false, touched: true, msg: `查询指令面板失败：${errs.join('；')}` };
                    }
                    const summary = all.length === 0
                        ? (errs.length > 0 ? '部分场景查询失败，无法确认当前是否无面板' : '当前没有任何指令面板（0 / 20）')
                        : all.map((p) => {
                            const itemsStr = (p.panel?.items ?? []).map((it) => `${it.name}${it.only_admin ? '(管)' : ''}`).join(', ');
                            const bound = p.target_type === 'specific' && (p.group_openids || p.user_openids)
                                ? ` · 绑定=${(p.scope === 'group' ? p.group_openids : p.user_openids)?.length ?? 0}`
                                : '';
                            return `- ${p.panel_id} [${p.scope}/${p.target_type}] ${p.panel?.remark || '(无备注)'}${bound} · ${p.panel?.items?.length ?? 0}项: ${itemsStr || '(空)'}`;
                        }).join('\n');
                    return {
                        ok: true,
                        touched: true,
                        msg: `共 ${all.length} / 20 个指令面板${errs.length ? `（部分查询告警：${errs.join('；')}）` : ''}：\n${summary}`,
                    };
                }
                const inner = await (async () => {
                    if (action === 'get_panel') {
                        const pid = String(a.panel_id ?? '').trim();
                        if (!pid)
                            return { ok: false, msg: '缺少 panel_id' };
                        const r = await api.getPanel(pid);
                        if (!r.ok)
                            return { ok: false, msg: `查询面板失败：${r.err.human}` };
                        return { ok: true, msg: JSON.stringify(r.data, null, 2) };
                    }
                    if (action === 'create_panel') {
                        const sc = String(a.scope ?? env.scope).trim();
                        if (sc !== 'group' && sc !== 'c2c')
                            return { ok: false, msg: 'scope 必须是 group 或 c2c' };
                        const tt = (String(a.target_type ?? 'specific').trim() === 'all' ? 'all' : 'specific');
                        const v = validatePanelItems(a.items);
                        if (!v.ok)
                            return { ok: false, msg: `面板元素校验失败：${v.error}` };
                        const remark = String(a.remark ?? '').trim().slice(0, 255);
                        const panel = { items: v.items, ...(remark ? { remark } : {}) };
                        const body = { scope: sc, target_type: tt, panel };
                        if (tt === 'specific') {
                            if (sc === 'group' && Array.isArray(a.group_openids) && a.group_openids.length > 0) {
                                const gids = Array.from(new Set(a.group_openids.map((x) => String(x).trim()).filter(Boolean)));
                                if (gids.length > 20) {
                                    return { ok: false, msg: `单次最多绑定 20 个群（收到 ${gids.length} 个），请先创建或先绑前 20 个后再分批调用 bind_targets` };
                                }
                                if (gids.length > 0)
                                    body.group_openids = gids;
                            }
                            else if (sc === 'c2c' && Array.isArray(a.user_openids) && a.user_openids.length > 0) {
                                const uids = Array.from(new Set(a.user_openids.map((x) => String(x).trim()).filter(Boolean)));
                                if (uids.length > 20) {
                                    return { ok: false, msg: `单次最多绑定 20 个私聊用户（收到 ${uids.length} 个），请先创建或先绑前 20 个后再分批调用 bind_targets` };
                                }
                                if (uids.length > 0)
                                    body.user_openids = uids;
                            }
                        }
                        const r = await api.createPanel(body);
                        if (!r.ok)
                            return { ok: false, msg: `创建指令面板失败：${r.err.human}` };
                        return {
                            ok: true,
                            msg: `✅ 已创建 ${sc}/${tt} 指令面板：panel_id=${r.data.panel_id}（${v.items.length} 项${remark ? `，备注「${remark}」` : ''}）`,
                        };
                    }
                    if (action === 'update_panel') {
                        const pid = String(a.panel_id ?? '').trim();
                        if (!pid)
                            return { ok: false, msg: '缺少 panel_id' };
                        const v = validatePanelItems(a.items);
                        if (!v.ok)
                            return { ok: false, msg: `面板元素校验失败：${v.error}` };
                        const remark = a.remark !== undefined ? String(a.remark).trim().slice(0, 255) : undefined;
                        const panel = { items: v.items, ...(remark !== undefined ? { remark } : {}) };
                        const r = await api.updatePanel(pid, panel);
                        if (!r.ok)
                            return { ok: false, msg: `修改指令面板失败：${r.err.human}` };
                        return {
                            ok: true,
                            msg: `✅ 已更新指令面板 ${pid}（${v.items.length} 项，version=${r.data?.version ?? '?'}）`,
                        };
                    }
                    if (action === 'delete_panel') {
                        const pid = String(a.panel_id ?? '').trim();
                        if (!pid)
                            return { ok: false, msg: '缺少 panel_id' };
                        const r = await api.deletePanel(pid);
                        if (!r.ok)
                            return { ok: false, msg: `删除指令面板失败：${r.err.human}` };
                        return { ok: true, msg: `✅ 已删除指令面板 ${pid}` };
                    }
                    if (action === 'bind_targets' || action === 'unbind_targets') {
                        const pid = String(a.panel_id ?? '').trim();
                        if (!pid)
                            return { ok: false, msg: '缺少 panel_id' };
                        const op = action === 'bind_targets' ? 'add' : 'del';
                        let gids = Array.isArray(a.group_openids) ? a.group_openids.map((x) => String(x).trim()).filter(Boolean) : [];
                        let uids = Array.isArray(a.user_openids) ? a.user_openids.map((x) => String(x).trim()).filter(Boolean) : [];
                        if (gids.length === 0 && uids.length === 0 && env.peerId) {
                            if (env.scope === 'group')
                                gids = [env.peerId];
                            else
                                uids = [env.peerId];
                        }
                        if (gids.length === 0 && uids.length === 0) {
                            return { ok: false, msg: '请提供 group_openids 或 user_openids' };
                        }
                        if (gids.length > 20 || uids.length > 20) {
                            return { ok: false, msg: '单次最多绑定/解绑 20 个对象，请分批调用' };
                        }
                        const payload = gids.length > 0 ? { op, group_openids: gids } : { op, user_openids: uids };
                        const r = await api.updatePanelTargets(pid, payload);
                        if (!r.ok)
                            return { ok: false, msg: `${op === 'add' ? '绑定' : '解绑'}目标失败：${r.err.human}` };
                        const targets = gids.length > 0 ? gids : uids;
                        return {
                            ok: true,
                            msg: `✅ 已${op === 'add' ? '绑定' : '解绑'} ${targets.length} 个${gids.length > 0 ? '群' : '私聊用户'}到面板 ${pid}`,
                        };
                    }
                    if (action === 'get_menu') {
                        const r = await api.getMenu();
                        if (!r.ok)
                            return { ok: false, msg: `查询私聊自定义菜单失败：${r.err.human}` };
                        return { ok: true, msg: JSON.stringify(r.data, null, 2) };
                    }
                    if (action === 'update_menu') {
                        const v = validateMenuConfig(a.menu);
                        if (!v.ok)
                            return { ok: false, msg: `自定义菜单校验失败：${v.error}` };
                        const r = await api.updateMenu(v.menu);
                        if (!r.ok)
                            return { ok: false, msg: `保存私聊自定义菜单失败：${r.err.human}` };
                        return {
                            ok: true,
                            msg: `✅ 已更新私聊全局自定义菜单（${v.menu.items.length} 项，version=${r.data?.version ?? '?'}）`,
                        };
                    }
                    return { ok: false, msg: `未知 action: ${action}` };
                })();
                return { ok: inner.ok, msg: inner.msg, touched: true };
            };
            let shouldExtend = false;
            try {
                const res = await run();
                shouldExtend = res.touched;
                return { ok: res.ok, msg: res.msg };
            }
            finally {
                if (leaseGen > 0 && typeof env.leaveLeaseCall === 'function') {
                    try {
                        env.leaveLeaseCall(leaseGen, shouldExtend);
                    }
                    catch { /* ignore */ }
                }
                else if (shouldExtend) {
                    try {
                        env.touchLease?.();
                    }
                    catch { /* ignore */ }
                }
            }
        },
    });
}
/** 已注册过 `qq_panel_manage` 的 agentCtx（WeakSet，零泄漏，防重复注册） */
const registeredPanelToolCtxs = new WeakSet();
/**
 * 向单个会话的 agentCtx 注册一次 `qq_panel_manage` 工具（不做全局注册、不影响其他会话）。
 * 同时兼容 `agent.ctx` 与 `record.agentCtx`（见 session-manager.ts:2487）。
 */
export function ensurePanelToolOnAgent(targets, env) {
    let registered = false;
    for (const rawCtx of targets) {
        if (!rawCtx || typeof rawCtx !== 'object')
            continue;
        if (registeredPanelToolCtxs.has(rawCtx)) {
            registered = true;
            continue;
        }
        const toolsSvc = rawCtx.tools;
        if (!toolsSvc || typeof toolsSvc.register !== 'function')
            continue;
        try {
            toolsSvc.register(createPanelManageTool(env));
            registeredPanelToolCtxs.add(rawCtx);
            registered = true;
        }
        catch {
            /* 单 ctx 失败继续尝试下一个 */
        }
    }
    return registered;
}
//# sourceMappingURL=panel-manager.js.map