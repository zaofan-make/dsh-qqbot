import { getScopePeer, sendMarkdownChunked } from '../shared/index.js';
import { sendModelCard, pickEffort, pickSessionSwitch, formatModelSwitchReceipt } from '../features/model-switcher.js';
import { resolveCommandTarget } from '../features/botplay.js';
export function modelCommand({ manager, config }) {
    return {
        name: 'bot-model',
        description: '查看或切换模型（用法: /bot-model [provider/model]）',
        handler: async (cmdCtx) => {
            const { scope, peerId } = getScopePeer(cmdCtx);
            // ★ 4.4：**剥掉 @ 再解析** —— 群里 `/bot-model deepseek-flash @机器人` 时，
            //   raw 里带着 `<@openid>` / `@昵称`，不剥的话模型名后面粘着一串 mention，永远匹配不上。
            // ★ 4.4（第二版修正）：**不能用 stripMentions** —— 它会折叠内部连续空格，
            //   而模型别名可能本身带空格（`Example  Model`），折叠后就精确匹配不上了。
            //   这里只剥 mention 标记，其余原样保留。
            const rawArgs = String(cmdCtx.command?.raw ?? '');
            // ★ 4.4（第四版修正）：**连同两侧空白一起吃掉**，别留多余分隔空格 ——
            //   `p/Example @bot Model` 原来会变成 `p/Example  Model`（两个空格），
            //   而别名 `Example Model` 是单空格 ⇒ 整串匹配失败、回退分支把 Model 当 effort。
            //   连续 mention 也一次吃掉；模型名内部的连续空格与 `p/model@v2` 都不受影响。
            const args = rawArgs
                // ★ 4.4（第五版修正）：**边界空白要含全角空格 U+3000** ——
                //   QQ 输入法下 `/bot-model p/model　@机器人 high` 里那个是 U+3000，
                //   只认 `[ \t]` 时 mention 会留在串里进模型匹配 ⇒ 整串失败、报"没有这个模型"。
                //   模型名**内部**的空白不受影响（这里只吃 mention 两侧）。
                .replace(/(?:[ \t\u3000]*<@!?[A-Za-z0-9_-]+>)+[ \t\u3000]*/g, ' ') // <@openid> / <@!openid>（含连续）
                .replace(/(?:^|[ \t\u3000]+)(?:@\S+(?:[ \t\u3000]+|$))+/g, ' ') // 独立出现的 @昵称（保留 p/model@v2）
                .trim();
            // ★★ 4.4（第九版修正）：**先看原始参数能不能精确命中别名，再决定"算不算无参数"** ——
            //   反例：模型别名就叫 `@Home` 时，`/bot-model @Home` 会被 mention 清理成空串，
            //   于是直接返回模型列表卡片，后面的原始精确匹配**根本没机会执行**
            //   （配置读取器允许该别名、网关也保留纯文本 `@Home`，上一版能匹配）。
            //
            // ★★ 第九版补充（审查提醒）：**只在真的需要时才拉模型列表** ——
            //   真正的无参 `/bot-model`（`rawPre === ''`）只要发卡片、根本不需要列表；
            //   原来无条件 `await listAvailableModels()` 会让它白等一次异步查询，
            //   而且那个查询偶发抛错时**连卡片都发不出去**（原本能发）。
            //   改成惰性单次缓存：卡片路径零查询，兜底列表与后面共用同一份。
            const rawPre = rawArgs.trim();
            let availableCache;
            const getAvailable = async () => {
                if (availableCache === undefined)
                    availableCache = await manager.listAvailableModels();
                // await 之后 TS 不再收窄模块级 let，这里显式断言（逻辑上必然已赋值）
                return availableCache;
            };
            let rawPreHit = false;
            // 只有"清理后为空、但原始参数非空"（即真的是 mention 被剥掉）时才需要预检
            if (!args && rawPre) {
                const list = await getAvailable();
                if (rawPre.includes('/')) {
                    const seg = rawPre.split('/');
                    const pv = seg[0] ?? '';
                    const md = seg.slice(1).join('/');
                    rawPreHit = !!pv && !!md && list.some((m) => m.provider === pv && (m.id === md || m.name === md));
                }
                else {
                    const pv0 = manager.getEffectiveModel(scope, peerId)?.provider ?? 'deepseek-official';
                    rawPreHit = list.some((m) => m.provider === pv0 && (m.id === rawPre || m.name === rawPre));
                }
            }
            // ── 无参数：先发**模型选择卡片**（2026-10-30 主人要求：点按钮选，比甩一坨列表清楚）
            if (!args && !rawPreHit) {
                const ns = String(config.settingsNs ?? '').trim() || 'im-qqbot';
                try {
                    const { target } = resolveCommandTarget(cmdCtx);
                    if (target && target.targetId)
                        return sendModelCard(ns, target, scope, peerId, 0);
                }
                catch { /* 拿不到 target 就退回下面的文本列表 */ }
            }
            // 无参数（卡片发不出去时）兜底：显示当前模型 + 可用模型列表
            if (!args && !rawPreHit) {
                const current = manager.getEffectiveModel(scope, peerId);
                // ★ 2026-10-30 主人要求：**列出全部 provider 的模型**，不要只显示当前这一家
                //   （原注释 2026-09-11 的"只显示当前 provider"作废 —— 那样切不到别的服务商）。
                //   排序按 provider 聚在一起，便于一眼看出归属。
                // ★ 第九版：走惰性缓存（最多拉一次）
                const models = [...(await getAvailable())]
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
            // ★ 2026-11-29（CodeRabbit）：**先按整串匹配模型，再考虑拆思考档位**。
            //
            //   两版都踩过：
            //   ① 最早直接按 '/' 切整串 ⇒ `/bot-model opencode/xxx medium` 得到 `model = "xxx medium"`（带空格）
            //      ⇒ 校验必然对不上 ⇒ 明明有这个模型却报"没有这个模型"。带档位的用法从来没走通过。
            //   ② 改成"无条件把末段当档位"又撞另一个坑：模型 **name 可以带空格**（比如 `Example Model`），
            //      于是 `/bot-model p/Example Model` 会被拆成 `p/Example` + 档位 `Model` ⇒ 同样误报不存在。
            //
            //   正确顺序：**整串先试**；整串对不上、且末段不像路径时，再试"末段当档位"。
            const available = await getAvailable(); // ★ 第九版：惰性缓存，全路径最多拉一次
            /**
             * 解析 + 匹配。**即使没命中也会给出解析出的 provider/model** ——
             * 因为"参数格式无效"和"模型未命中"是两件事：
             *   · 前者 (`/bot-model` 后面啥都没有) 该回用法；
             *   · 后者 (`p/missing`) 该进"没有这个模型 + 你是不是想用 + 选择卡片"那条恢复流程。
             * （CodeRabbit 2026-11-29：上一版把两者混成 `?? ''`，于是 `p/missing` 直接掉进用法提示，
             *   错误的提示方式 + 丢掉了恢复入口。）
             */
            const resolveArg = (raw) => {
                const s = raw.trim();
                if (!s)
                    return undefined;
                if (s.includes('/')) {
                    const p = s.split('/');
                    const provider0 = p[0] ?? '';
                    const model0 = p.slice(1).join('/');
                    if (!provider0 || !model0)
                        return undefined;
                    const h = available.find((m) => m.provider === provider0 && (m.id === model0 || m.name === model0));
                    return { provider: provider0, model: model0, hit: h };
                }
                // 只给模型名：provider 从当前路由继承
                const cur = manager.getEffectiveModel(scope, peerId);
                const provider0 = cur?.provider ?? 'deepseek-official';
                const h = available.find((m) => m.provider === provider0 && (m.id === s || m.name === s));
                return { provider: provider0, model: s, hit: h };
            };
            /**
             * 一次完整的参数尝试：整串优先 → 没命中再试"末段当档位"。
             *
             * ★ 4.4（第六版修正）：抽成函数，让"原始参数"和"清理 mention 后"各跑一遍 ——
             *   模型别名**可能自带 `@`**（如 `Example　@Home`，中间是全角空格），
             *   先清理 mention 会把合法别名拆坏 ⇒ 必须先拿原始参数试精确匹配。
             */
            const attempt = (raw) => {
                let p = resolveArg(raw);
                let effort = '';
                // 整串没命中 ⇒ 再看末段能不能当思考档位（**只有拆完能命中才采用**，
                // 否则 `p/Example Model` 这种打错时会误报成 `p/Example`）
                if (!p?.hit) {
                    const parts3 = raw.split(/\s+/);
                    const maybe = parts3.length >= 2 ? (parts3[parts3.length - 1] ?? '') : '';
                    if (maybe && maybe.indexOf('/') < 0) {
                        const h2 = resolveArg(parts3.slice(0, -1).join(' '));
                        if (h2?.hit) {
                            p = h2;
                            effort = maybe;
                        }
                    }
                }
                return { parsed: p, effort };
            };
            // ★★ 4.4（第八版修正）：**四段优先级**，同时兼顾"带 @ 的别名"和"末尾 @机器人"两种情况。
            //
            // 两条互相拉扯的需求：
            //   · `p/Example @Home high` —— `@Home` 是**别名的一部分**，必须先按原始参数拆档位
            //     （`p/Example @Home` + `high`），不能一上来就清理成 `p/Example high`（那会命中错的模型）；
            //   · `p/model @机器人 high` —— 末尾 `@机器人` 是 mention，必须清理后才能对上 `p/model`。
            //
            // 区分点：**原始参数的末段是不是一个纯 mention**。
            //   不是 mention → 先按原始拆分试（保别名）；
            //   是 mention   → 直接走清理版（保 mention 命令）。
            //   最后无论哪条都再兜一次，保证 `p/Example Model` 这种"末段是档位"的写法不退化。
            const rawFull = rawArgs.trim();
            let parsed;
            let explicitEffort = '';
            /** 末段是不是纯 mention（`@昵称` / `<@openid>` / `<@!openid>`） */
            const lastRawSeg = rawFull.split(/\s+/).pop() ?? '';
            const lastIsMention = /^<@!?[A-Za-z0-9_-]+>$/.test(lastRawSeg) || /^@\S+$/.test(lastRawSeg);
            // ① 原始整串精确匹配（不拆档位 —— 保 `Example　@Home` 这种整串别名）
            const exact = resolveArg(rawFull);
            if (exact?.hit) {
                parsed = exact;
            }
            // ② 末段不是 mention → 先按**原始参数**拆档位（保 `p/Example @Home high`）
            if (!parsed?.hit && !lastIsMention) {
                const rawAttempt = attempt(rawFull);
                if (rawAttempt.parsed?.hit) {
                    parsed = rawAttempt.parsed;
                    explicitEffort = rawAttempt.effort;
                }
            }
            // ③ 清理 mention 后的完整尝试（群里 `p/model @机器人 high` 靠这步）
            if (!parsed?.hit && args !== rawFull) {
                const cleaned = attempt(args);
                if (cleaned.parsed?.hit || !parsed) {
                    parsed = cleaned.parsed;
                    explicitEffort = cleaned.effort;
                }
            }
            // ④ 仍未命中 → 原始参数拆档位兜底（`p/Example Model`；②已跑过时只是重复一次便宜操作）
            if (!parsed?.hit) {
                const raw3 = attempt(rawFull);
                if (raw3.parsed?.hit) {
                    parsed = raw3.parsed;
                    explicitEffort = raw3.effort;
                }
                else if (!parsed) {
                    parsed = raw3.parsed;
                    explicitEffort = raw3.effort;
                }
            }
            const provider = parsed?.provider ?? '';
            const model = parsed?.model ?? '';
            const hit = parsed?.hit;
            // 格式都不成立（比如只发了个 `/bot-model`）⇒ 用法提示
            if (!provider || !model) {
                return '用法: /bot-model provider/model\n示例: /bot-model deepseek-official/deepseek-flash';
            }
            // ★ 2026-10-30 修（主人原话：「参数不对，指的是没有对应的模型，以前没输入错误参数也能换模型，
            //   但实际上 api 报错」）—— **校验模型是否存在**，对不上就发选择卡片，别再假装切换成功。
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
            // 思考强度已在上面（校验模型之前）拆出来了
            const nsCmd = String(config.settingsNs ?? '').trim() || 'im-qqbot';
            const resolvedProvider = hit.provider || provider;
            const pickInfo = { provider: resolvedProvider, model: hit.id, name: hit.name || hit.id };
            // 只把 resolveCommandTarget 单独包在 try/catch 里；pickSessionSwitch / pickEffort 内部已尝试切换时抛出的
            // 业务错误绝不能吞成"拿不到 target"，否则会重复调用 setModelOverride 2~3 次。
            const safeResolveTarget = () => {
                try {
                    const { target } = resolveCommandTarget(cmdCtx);
                    return target && target.targetId ? target : undefined;
                }
                catch {
                    return undefined;
                }
            };
            if (explicitEffort) {
                const trySendSwitchCard = async () => {
                    const target = safeResolveTarget();
                    if (!target)
                        return '';
                    return await pickSessionSwitch(nsCmd, target, scope, peerId, {
                        ...pickInfo,
                        effort: explicitEffort,
                        requestedEffort: explicitEffort,
                    });
                };
                try {
                    // 触发换会话分支时，先弹「是否换会话」选择卡片（用户可选新开子会话 / 全新空会话 / 原地切换 / 取消）
                    if (manager.willSwitchModelChangeSession?.(scope, peerId, { provider: resolvedProvider, model: hit.id }).willChange) {
                        const swMsg = await trySendSwitchCard();
                        if (swMsg)
                            return swMsg;
                    }
                    let applied = await manager.setModelOverride(scope, peerId, { provider: resolvedProvider, model: hit.id, effort: explicitEffort }, { confirmIfActive: true });
                    // TOCTOU 复检：异步清洗期间出现了活跃会话 ⇒ 仍先发确认卡，卡片不可用（无 target / 未接线）才回落默认 fork
                    if (applied.modeUsed === 'confirm-needed') {
                        const swMsg = await trySendSwitchCard();
                        if (swMsg)
                            return swMsg;
                        applied = await manager.setModelOverride(scope, peerId, { provider: resolvedProvider, model: hit.id, effort: explicitEffort }, { mode: 'fork' });
                    }
                    return formatModelSwitchReceipt(pickInfo, applied, { requestedEffort: explicitEffort });
                }
                catch (err) {
                    return `⚠️ 切换模型失败：${err instanceof Error ? err.message : String(err)}`;
                }
            }
            // ★ 2026-11-08：手动指定也走「两步」——先弹思考强度卡再落定（若触发换会话再弹换会话确认卡）
            try {
                const target = safeResolveTarget();
                if (target) {
                    const m2 = await pickEffort(nsCmd, target, scope, peerId, pickInfo);
                    if (m2)
                        return m2;
                }
                const applied = await manager.setModelOverride(scope, peerId, { provider: resolvedProvider, model: hit.id });
                return formatModelSwitchReceipt(pickInfo, applied);
            }
            catch (err) {
                return `⚠️ 切换模型失败：${err instanceof Error ? err.message : String(err)}`;
            }
        },
    };
}
/** /model 简写别名: 复用 /bot-model 同一 handler */
export function modelAliasCommand(deps) {
    const base = modelCommand(deps);
    return { name: 'model', description: '查看或切换模型(简写, 同 /bot-model)', handler: base.handler };
}
//# sourceMappingURL=model.js.map