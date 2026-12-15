/**
 * 需求 A 正式版：工具 Schema + guidance 精简（分性格）+ L2 独立 section 覆盖 + L3 性格底色段。
 *
 * 三层：
 *   L1  在 agent.ctx.tools 的 own 层 register 同名包装器 → 近层遮蔽（own 覆盖 inherited；原 guidance 自动消失）
 *   L2  agent.ctx.systemPrompt.section({ name: 'tool:bash' … }) 同名近层覆盖（text 回调里动态查工具可见性，防幽灵）
 *   L3  agent.ctx.systemPrompt.section({ name: 'qqbot:tone-base' }) 性格底色段（minimal 不做）
 *
 * 四条铁律（§45 / 设计稿 §1）：
 *   · 只遍历 getAll()（已 restrict）→ 不复活被禁用的工具
 *   · 只用 register() / section()，不用 include()，绝不调 setHosts()
 *   · 底座必须解包到 origin 链末端（外层 ExecHostToolRegistry 会再包一次）+ 按 base.name 去重
 *   · 剥掉原 guidance；剥掉 origin；包装对象打 SLIM_WRAPPED 防双包
 */
import { TOOL_CONTRACTS, SECTION_META } from './contracts.js';
import { resolveToolCopy, resolveSectionText, resolveBaseSection } from './tones/index.js';
/** 防重入：包装过的定义打这个不可枚举标记；再被 applyToolSlim 扫到直接跳过 */
const SLIM_WRAPPED = Symbol.for('im-qqbot.toolSlimWrapped');
/**
 * 取 agentCtx 上的 dsh-scope key（`Symbol('dsh.scope')` 的值 —— 即 agent 对象）。
 * 宿主里：`this.scope = createScope(loopCtx, this); this.ctx = this.scope.ctx;`，`scopeOf(ctx)` 读的就是它。
 * ⚠️ `tools.getAll()` 不带 scope 只读 unscoped 的 root（拿不到 agent 的工具表）——
 *    必须 `tools.getAll(scopeOf(ctx))`（宿主同样写法）。
 */
/**
 * L2 守卫：某工具名在 scope 下是否可见。
 * 1) tools.get(name, scope)（宿主同款判据）
 * 2) 回退扫 getAll(scope)：解包 origin 链比对 base.name；PrefixStyle（如 `local__bash`）按 `__name` 后缀认
 */
function visibleInScope(tools, name, scope) {
    try {
        if (typeof tools?.get === 'function' && tools.get(name, scope) !== undefined)
            return true;
    }
    catch { /* ignore */ }
    try {
        const all = tools && typeof tools.getAll === 'function' ? tools.getAll(scope) : undefined;
        if (!Array.isArray(all))
            return false;
        for (const item of all) {
            let b = item;
            const seen = new Set();
            while (b?.origin && typeof b.origin === 'object' && !seen.has(b)) {
                seen.add(b);
                b = b.origin;
            }
            const n = b?.name;
            if (n === name)
                return true;
            if (typeof n === 'string' && n.endsWith('__' + name))
                return true;
        }
    }
    catch { /* ignore */ }
    return false;
}
export function scopeKeyOf(ctx) {
    try {
        for (let o = ctx; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
            for (const sym of Object.getOwnPropertySymbols(o)) {
                if (sym.description === 'dsh.scope')
                    return o[sym];
            }
        }
    }
    catch { /* ignore */ }
    return undefined;
}
/**
 * 契约校验（正式版：paramKeys 必须存在 + required 必须被 required + optional 白名单 + type/enum）。
 * - paramKeys：这些参数 key 必须都在 properties 里（缺一个 ⇒ 宿主改结构了 ⇒ 不匹配）
 * - optional：额外允许出现的 key（宿主按配置增减的 sandbox_permissions 等）；不给 = 不做额外限制
 * - required：这些 key 必须在 required 数组里
 */
export function contractMatches(tool, expected) {
    const props = (tool?.parameters?.properties ?? {});
    const actualKeys = Object.keys(props);
    for (const k of expected.paramKeys) {
        if (!Object.hasOwn(props, k))
            return false;
    }
    const allowed = new Set([...expected.paramKeys, ...(expected.optional ?? [])]);
    for (const k of actualKeys)
        if (!allowed.has(k))
            return false;
    const req = new Set(tool?.parameters?.required ?? []);
    if (req.size !== expected.required.length)
        return false;
    for (const k of expected.required) {
        if (!req.has(k))
            return false;
    }
    for (const k of req)
        if (!allowed.has(k))
            return false;
    if (expected.paramTypes) {
        for (const [k, ty] of Object.entries(expected.paramTypes)) {
            if (props[k]?.type !== ty)
                return false;
        }
    }
    if (expected.paramEnums) {
        for (const [k, want] of Object.entries(expected.paramEnums)) {
            const actual = Array.isArray(props[k]?.enum) ? props[k].enum.map(String).sort() : null;
            const target = [...want].sort();
            if (!actual || actual.length !== target.length || actual.some((v, i) => v !== target[i]))
                return false;
        }
    }
    return true;
}
/**
 * 只覆盖 description，不动 type / required / enum / 结构。
 * ⚠️ `parameters` 是编译后的 JSON Schema（{ type, properties, required }）——
 *    要改的是 `properties[key].description`，不是 `parameters[key]`。
 */
export function slimParameters(params, overrides) {
    if (!params || !overrides)
        return params;
    const props = params.properties;
    if (!props)
        return params;
    const outProps = { ...props };
    for (const [key, desc] of Object.entries(overrides)) {
        // ★ 只覆盖自有属性（与 TOOL_CONTRACTS 的 hasOwn 同口径，防原型名）
        if (!Object.hasOwn(outProps, key))
            continue;
        const field = outProps[key];
        if (field && typeof field === 'object' && !Array.isArray(field)) {
            outProps[key] = { ...field, description: desc };
        }
    }
    return { ...params, properties: outProps };
}
/**
 * 在 agent.ctx 上挂：L1 包装器（tools）+ L2 section 覆盖（systemPrompt）+ L3 底色段。
 * 返回 disposer（会话结束 / 热切预设时调用）。
 */
export function applyToolSlim(agentCtx, opts) {
    const tone = opts.tone ?? 'minimal';
    const toneScope = opts.toneScope === 'full' ? 'full' : 'guidance';
    const tools = agentCtx?.tools;
    const disposers = [];
    const agentScope = scopeKeyOf(agentCtx);
    // ── L1：工具 Schema 遮蔽 ──────────────────────────────────────────────
    if (tools && typeof tools.getAll === 'function' && typeof tools.register === 'function') {
        let visible = [];
        if (agentScope === undefined) {
            // ★ 复审修：拿不到 scope 就**拒绝遮蔽** —— 绝不拿 undefined 去 getAll（那是 unscoped root，会绕过 restrict）
            opts.logger.warn('[slim] 拿不到 agent scope（宿主 dsh-scope 内部变了？），跳过工具精简');
        }
        else {
            try {
                // ★ getAll 必须传 scope（viewing scope = agent，宿主写 ctx.tools.getAll(scopeOf(ctx))）——
                //   不传参只读 unscoped 的 root ⇒ 拿不到 agent 的工具表（空表 / 抛错）⇒ 0 个被匹配。
                visible = (tools.getAll(agentScope) ?? []);
            }
            catch (e) {
                opts.logger.warn(`[slim] 读取工具列表失败，跳过：${e instanceof Error ? e.message : String(e)}`);
            }
        }
        const applied = [];
        const seen = new Set();
        for (const tool of visible) {
            // ⚠️ exec-host：getAll() 返回的是**外层 ExecHostToolRegistry** 的副本（可能带 host 前缀 / 已注入的 host 参数 / origin 链）；
            //   而 agentCtx.tools.register() 注册进的是**内层 NativeToolRegistry** —— 外层会对我们注册的定义再包一次。
            //   ⇒ 必须一路解包到最底层原始定义（origin 链末端）当底座，否则：双重套娃 / ParameterStyle 冲突 / PrefixStyle 坏。
            let base = tool;
            const guard = new Set();
            while (base?.origin && typeof base.origin === 'object' && !guard.has(base)) {
                guard.add(base);
                base = base.origin;
            }
            if (base[SLIM_WRAPPED] === true)
                continue;
            const name = base?.name;
            if (!name || seen.has(name))
                continue;
            if (!Object.hasOwn(TOOL_CONTRACTS, name))
                continue;
            const contract = TOOL_CONTRACTS[name];
            if (!contract)
                continue;
            seen.add(name);
            try {
                if (!contractMatches(base, contract)) {
                    opts.logger.warn(`[slim] ${name} 的参数契约与内置表不一致（宿主已更新），跳过精简`);
                    continue;
                }
                const copy = resolveToolCopy(tone, toneScope, name);
                if (!copy)
                    continue;
                const origGuidance = base.guidance;
                if (copy.guidance !== undefined && origGuidance?.order === undefined) {
                    opts.logger.warn(`[slim] ${name} 原定义无 guidance.order，精简 guidance 未写入`);
                }
                // ★ 显式剥掉 origin（防循环引用 / 外层指针残留进 wrapped）
                const { guidance: _dropped, origin: _orig, ...baseRest } = base;
                const wrapped = {
                    ...baseRest,
                    name,
                    description: copy.description,
                    parameters: slimParameters(base.parameters, copy.params),
                    // guidance 保留原 order / section / retirement，只换 text
                    ...(copy.guidance !== undefined && origGuidance?.order !== undefined
                        ? { guidance: { ...origGuidance, text: copy.guidance } }
                        : {}),
                };
                try {
                    Object.defineProperty(wrapped, SLIM_WRAPPED, { value: true, enumerable: false });
                }
                catch { /* ignore */ }
                const d = tools.register(wrapped);
                if (typeof d === 'function')
                    disposers.push(d);
                applied.push(name);
            }
            catch (e) {
                opts.logger.warn(`[slim] ${name} 精简失败（跳过该工具）：${e instanceof Error ? e.message : String(e)}`);
            }
        }
        opts.logger.info(`[slim] 已精简 ${applied.length} / ${visible.length} 个工具（tone=${tone} scope=${toneScope}）`);
    }
    // ── L2 / L3：systemPrompt.section 覆盖 ───────────────────────────────
    const sp = agentCtx?.systemPrompt;
    if (sp && typeof sp.section === 'function') {
        // L2：同名覆盖宿主独立指导段（text 回调动态查守卫工具是否可见 → 不可见返回 '' 防幽灵）
        // ★ 复审修：L2 依赖 getSectionOrder；旧版 dsh-system-prompt 没有它 ⇒ 只跳过 L2，**别把 L3 也连坐**。
        if (typeof sp.getSectionOrder === 'function') {
            for (const meta of SECTION_META) {
                const text = resolveSectionText(tone, meta.sectionName);
                if (text === undefined)
                    continue;
                let order;
                try {
                    order = sp.getSectionOrder(meta.orderKey);
                }
                catch {
                    continue;
                }
                if (typeof order !== 'number' || !Number.isFinite(order))
                    continue;
                try {
                    const d = sp.section({
                        name: meta.sectionName,
                        order,
                        interpolate: false, // ★ 静态中文段：不走 {{...}} 插值（宿主默认会插，未闭合会抛）
                        text: (context) => {
                            try {
                                // ★ 复审修：部分路径调 text() 可能不带 context.scope ⇒ 回退到 agentBuilder 的 scope
                                const scope = context?.scope ?? agentScope;
                                const has = meta.guardTools.some((t) => visibleInScope(tools, t, scope));
                                return has ? text : '';
                            }
                            catch {
                                return '';
                            }
                        },
                    });
                    if (typeof d === 'function')
                        disposers.push(d);
                }
                catch (e) {
                    opts.logger.warn(`[slim] L2 section ${meta.sectionName} 挂载失败：${e instanceof Error ? e.message : String(e)}`);
                }
            }
        }
        // L3：性格底色段（minimal 无；injectBaseTone=false 则不注）
        if (opts.injectBaseTone !== false) {
            const baseText = resolveBaseSection(tone);
            if (baseText) {
                try {
                    const baseOrder = typeof sp.getSectionOrder === 'function' ? (() => { try {
                        return sp.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX');
                    }
                    catch {
                        return 0;
                    } })() : 0;
                    const d = sp.section({ name: 'qqbot:tone-base', order: (Number.isFinite(baseOrder) ? baseOrder : 0) + 1, text: baseText, interpolate: false });
                    if (typeof d === 'function')
                        disposers.push(d);
                }
                catch (e) {
                    opts.logger.warn(`[slim] L3 底色段挂载失败：${e instanceof Error ? e.message : String(e)}`);
                }
            }
        }
    }
    return () => {
        for (const d of disposers) {
            try {
                d();
            }
            catch { /* 旧句柄已失效 */ }
        }
    };
}
//# sourceMappingURL=apply-tools.js.map