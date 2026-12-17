import { ownerOnlyAuth } from './auth.js';
import { resolveCommandTarget } from '../features/botplay.js';
import { buildPanelGuidePrompt, getCommandCatalog, isValidPanelListResult } from '../features/panel-manager.js';
export function panelCommand({ manager, config, logger }) {
    const checkOwner = ownerOnlyAuth(config, logger);
    return {
        name: ['panel', '指令面板'],
        description: '开启本会话的 AI 指令面板配置助手（按需注册面板工具并注入规则与命令清单，仅主人）',
        usage: '/panel [具体配置需求]',
        handler: async (cmdCtx) => {
            // 防御性纵深校验：即使命令经自定义按钮或其它路径直调 handler，也必须在任何副作用之前完成主人白名单核验
            const auth = checkOwner(cmdCtx);
            if (auth !== true) {
                return typeof auth === 'string' ? auth : '⚠️ 这个命令只有主人能用。';
            }
            if (config.outboundMode === 'nothink') {
                return '⚠️ 当前账号处于 nothink（不思考）模式，无法唤醒 AI 配置指令面板；请先切换出站模式后重试。';
            }
            const requirement = String(cmdCtx.command?.raw ?? '').trim();
            const ns = String(config.settingsNs ?? '').trim() || 'im-qqbot';
            const { target } = resolveCommandTarget(cmdCtx);
            const scope = target.scope === 'c2c' ? 'c2c' : 'group';
            const peerId = String(target.targetId ?? '').trim();
            if (!peerId)
                return '⚠️ 无法识别当前会话，请在群聊或私聊中使用 `/panel`。';
            // 为本会话开启按需面板配置工具（记录本次租约代次，唤醒失败时仅回滚同代次租约）
            const hadToolBefore = typeof manager.hasPanelToolForPeer === 'function' ? manager.hasPanelToolForPeer(scope, peerId) : false;
            manager.enablePanelToolForPeer(scope, peerId);
            const leaseGen = typeof manager.getPanelToolLeaseGen === 'function' ? manager.getPanelToolLeaseGen(scope, peerId) : undefined;
            // 拉取现有面板快照放进一次性引导；严格区分「查询失败」与「成功返回空列表」
            let existingPanels;
            let panelsFetchNote;
            const api = manager.mediaApi ?? manager.groupAdmin;
            if (api) {
                try {
                    const [gRes, cRes] = await Promise.all([
                        api.listPanels('group', { limit: 50 }),
                        api.listPanels('c2c', { limit: 50 }),
                    ]);
                    const list = [];
                    const fails = [];
                    const gValid = isValidPanelListResult(gRes);
                    const cValid = isValidPanelListResult(cRes);
                    if (gValid && gRes.ok) {
                        if (Array.isArray(gRes.data?.records))
                            list.push(...gRes.data.records);
                    }
                    else {
                        fails.push(`群聊面板查询失败(${gRes.ok ? '返回缺少 records 数组' : gRes.err.human})`);
                    }
                    if (cValid && cRes.ok) {
                        if (Array.isArray(cRes.data?.records))
                            list.push(...cRes.data.records);
                    }
                    else {
                        fails.push(`私聊面板查询失败(${cRes.ok ? '返回缺少 records 数组' : cRes.err.human})`);
                    }
                    if (!gValid && !cValid) {
                        existingPanels = undefined;
                        panelsFetchNote = `现有面板拉取失败（${fails.join('；')}），当前配置未知，请先调用 qq_panel_manage(action="list_panels") 核实，切勿假设当前无面板。`;
                    }
                    else {
                        const toDetail = list.filter((p) => p.scope === scope && p.target_type === 'specific').slice(0, 10);
                        let detailFails = 0;
                        await Promise.all(toDetail.map(async (p) => {
                            const det = await api.getPanel(p.panel_id);
                            if (det.ok && det.data) {
                                p.group_openids = det.data.group_openids;
                                p.user_openids = det.data.user_openids;
                            }
                            else {
                                detailFails += 1;
                            }
                        }));
                        existingPanels = list;
                        const notes = [...fails];
                        if (detailFails > 0)
                            notes.push(`${detailFails} 个 specific 面板的绑定详情未拉取到`);
                        if (notes.length > 0)
                            panelsFetchNote = `快照不完整（${notes.join('；')}），修改前请用 qq_panel_manage 核实。`;
                    }
                }
                catch (err) {
                    existingPanels = undefined;
                    panelsFetchNote = `拉取现有面板异常（${err instanceof Error ? err.message : String(err)}），现有配置未知，请先调用 qq_panel_manage(action="list_panels") 核实。`;
                }
            }
            const guide = buildPanelGuidePrompt({
                ns,
                scope,
                peerId,
                commands: getCommandCatalog(ns),
                existingPanels,
                panelsFetchNote,
                requirement,
            });
            // 由 middleware-setup.ts 与 bootstrap.ts runButtonCommand 统一消费 { wake } 唤醒本会话 AI
            // panelAuthorized: true 仅在调度层确认 cmd.authorized 已通过且命令为内置 /panel 时生效
            return {
                wake: {
                    content: guide,
                    senderName: '指令面板配置',
                    panelAuthorized: true,
                    hadToolBefore,
                    leaseGen,
                },
            };
        },
    };
}
//# sourceMappingURL=panel.js.map