import { getScopePeer, sendMarkdownChunked } from '../shared/index.js';
import { sendModelCard, pickEffort } from '../features/model-switcher.js';
import { resolveCommandTarget } from '../features/botplay.js';
export function modelCommand({ manager, config }) {
    return {
        name: 'bot-model',
        description: '查看或切换模型（用法: /bot-model [provider/model]）',
        handler: async (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            const args = (cmdCtx.command?.raw ?? '').trim();
            // ── 无参数：先发**模型选择卡片**（2026-10-30 主人要求：点按钮选，比甩一坨列表清楚）
            if (!args) {
                const ns = String(config.settingsNs ?? '').trim() || 'im-qqbot';
                try {
                    const { target } = resolveCommandTarget(cmdCtx);
                    if (target && target.targetId)
                        return sendModelCard(ns, target, scope, peerId, 0);
                }
                catch { /* 拿不到 target 就退回下面的文本列表 */ }
            }
            // 无参数（卡片发不出去时）兜底：显示当前模型 + 可用模型列表
            if (!args) {
                const current = manager.getEffectiveModel(scope, peerId);
                // ★ 2026-10-30 主人要求：**列出全部 provider 的模型**，不要只显示当前这一家
                //   （原注释 2026-09-11 的"只显示当前 provider"作废 —— 那样切不到别的服务商）。
                //   排序按 provider 聚在一起，便于一眼看出归属。
                const models = [...(await manager.listAvailableModels())]
                    .sort((a, b) => String(a.provider).localeCompare(String(b.provider)));
                // 当前模型展示：优先用别名（name），找不到别名时回退到 provider/model id
                let currentDisplay = '宿主默认配置';
                if (current) {
                    const matched = models.find((m) => m.provider === current.provider && m.id === current.model);
                    currentDisplay = `${matched?.name ?? current.model}（${current.provider}）`;
                }
                const lines = [
                    '### 🤖 模型配置',
                    '',
                    `**当前模型:** ${currentDisplay}`,
                ];
                if (models.length > 0) {
                    lines.push('', '**可用模型（点击切换，按服务商分组）:**');
                    let lastGroup = '';
                    for (const m of models) {
                        if (m.provider !== lastGroup) {
                            lines.push('', `**── ${m.provider} ──**`);
                            lastGroup = m.provider;
                        }
                        const modelPath = `${m.provider}/${m.id}`;
                        const displayName = m.name || m.id;
                        lines.push(`<qqbot-cmd-input text="/bot-model ${modelPath}" show="${displayName}"/>`);
                    }
                }
                lines.push('', '手动指定: `/bot-model provider/model`');
                await sendMarkdownChunked(cmdCtx, lines.join('\n'), config.textChunkLimit);
                return { kind: 'noop' };
            }
            // ★ 2026-11-29（CodeRabbit Major）：**先拆出思考档位，再校验模型**。
            //   原来直接把整串按 '/' 切，于是 `/bot-model opencode/xxx medium` 会得到
            //   `model = "xxx medium"`（带空格）⇒ 校验必然对不上 ⇒ 明明有这个模型却报"没有这个模型"。
            //   而档位解析原来写在校验**之后**，等于这条路从来没走通过。
            const parts3 = args.trim().split(/\s+/);
            const explicitEffort = parts3.length >= 2 ? parts3[parts3.length - 1] : '';
            const hasEffort = !!explicitEffort && explicitEffort.indexOf('/') < 0;
            const routeArg = hasEffort ? parts3.slice(0, -1).join(' ') : args.trim();
            // 解析 provider/model 格式
            let provider;
            let model;
            if (routeArg.includes('/')) {
                const parts = routeArg.split('/');
                provider = parts[0] ?? '';
                model = parts.slice(1).join('/');
            }
            else {
                // 仅指定 model 名，provider 从当前路由继承
                const current = manager.getEffectiveModel(scope, peerId);
                provider = current?.provider ?? 'deepseek-official';
                model = routeArg;
            }
            if (!provider || !model) {
                return '用法: /bot-model provider/model\n示例: /bot-model deepseek-official/deepseek-flash';
            }
            // ★ 2026-10-30 修（主人原话：「参数不对，指的是没有对应的模型，以前没输入错误参数也能换模型，
            //   但实际上 api 报错」）—— 现在**先校验模型是否存在**，对不上就发选择卡片，别再假装切换成功。
            const available = await manager.listAvailableModels();
            const hit = available.find((m) => m.provider === provider && (m.id === model || m.name === model));
            if (!hit) {
                const ns = String(config.settingsNs ?? '').trim() || 'im-qqbot';
                const near = available
                    .filter((m) => m.provider === provider || m.id === model)
                    .slice(0, 3)
                    .map((m) => `${m.provider}/${m.id}`)
                    .join('、');
                let cardMsg = '';
                try {
                    const { target } = resolveCommandTarget(cmdCtx);
                    if (target && target.targetId)
                        cardMsg = await sendModelCard(ns, target, scope, peerId, 0);
                }
                catch { /* ignore */ }
                const tip = near ? `\n你是不是想用: ${near}` : '';
                return `⚠️ 没有这个模型: ${provider}/${model}${tip}\n${cardMsg || '可用 /bot-model 不带参数查看全部可选模型'}`;
            }
            // 思考强度已在上面（校验模型之前）拆出来了，直接用 `hasEffort` / `explicitEffort`
            if (hasEffort) {
                // ★ 2026-11-29：回执必须**如实** —— setModelOverride 会按宿主真实能力清洗档位，
                //   原来这里无条件回 "思考强度: xxx / 已生效"，可那句档位可能已经被丢掉了
                //   （模型不支持），用户按假回执去排查只会更困惑。
                const applied = await manager.setModelOverride(scope, peerId, { provider, model: hit.id, effort: explicitEffort });
                const effortLine = applied.effort
                    ? '思考强度: ' + applied.effort
                    : '思考强度: （该模型不支持 "' + explicitEffort + '"，已不设档位）';
                return '✅ 模型已切换: ' + provider + '/' + model + '\n' + effortLine + '\n立即生效，对话上下文保留。';
            }
            // ★ 2026-11-08：手动指定也走「两步」——先弹思考强度卡再落定
            const nsEff = String(config.settingsNs ?? '').trim() || 'im-qqbot';
            try {
                const { target } = resolveCommandTarget(cmdCtx);
                if (target && target.targetId) {
                    const m2 = await pickEffort(nsEff, target, scope, peerId, { provider, model: hit.id, name: hit.name || hit.id });
                    if (m2)
                        return m2;
                }
            }
            catch { /* 拿不到 target 就直切 */ }
            await manager.setModelOverride(scope, peerId, { provider, model: hit.id });
            return '✅ 模型已切换: ' + provider + '/' + model + '\n立即生效，对话上下文保留。';
        },
    };
}
/** /model 简写别名: 复用 /bot-model 同一 handler */
export function modelAliasCommand(deps) {
    const base = modelCommand(deps);
    return { name: 'model', description: '查看或切换模型(简写, 同 /bot-model)', handler: base.handler };
}
//# sourceMappingURL=model.js.map