import { rootOf } from '../shared/root-ctx.js';
import { fromImMessageEvent, fromSatoriSession, parseSatoriBotId } from './envelope.js';
import { ClaimedBotRuntime } from './runner.js';
/** 同一根 Context 仅挂载一套桥接器，避免多 QQ 实例重复劫持 */
const installedByRoot = new WeakMap();
/** 解析要认领的官方机器人 satoriId 列表（如 `lark:cli_abab8382cb381bcd`） */
export function parseOfficialImClaims(config, env = process.env, claimsOverride) {
    const raw = [];
    if (Array.isArray(claimsOverride)) {
        raw.push(...claimsOverride);
    }
    if (Array.isArray(config.officialImClaims)) {
        raw.push(...config.officialImClaims);
    }
    const envVal = String(env.DSH_QQBOT_CLAIM_IM ?? '').trim();
    if (envVal) {
        raw.push(...envVal.split(/[,;\s]+/));
    }
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const cleaned = String(item ?? '').trim();
        if (!cleaned || !cleaned.includes(':'))
            continue;
        const { platform, selfId } = parseSatoriBotId(cleaned);
        if (!platform || platform === 'unknown' || !selfId)
            continue;
        const norm = `${platform}:${selfId}`;
        if (!seen.has(norm)) {
            seen.add(norm);
            out.push(norm);
        }
    }
    return out;
}
/** 检测 QQ 同 appId 双连碰撞：绝不允许自研 QQ SDK 与官方 QQ 连接器同连一个 appId */
export function checkQqAppIdCollision(satoriId, activeQqAppIds) {
    const { platform, selfId } = parseSatoriBotId(satoriId);
    if (platform !== 'qq')
        return undefined;
    const normalized = new Set(activeQqAppIds.map((x) => String(x ?? '').trim()).filter(Boolean));
    if (normalized.has(selfId)) {
        return `拒绝认领官方 QQ 机器人 ${satoriId}：该 appId 已由本插件自研 QQ SDK 连接，双连会被腾讯网关互踢`;
    }
    return undefined;
}
function getRoot(ctx) {
    return rootOf(ctx);
}
/** 枚举当前宿主中的官方 IM 机器人（优先 `imConnector`，回退 `root.bots`） */
export function discoverOfficialBots(ctx) {
    const root = getRoot(ctx);
    const found = [];
    const seen = new Set();
    const connector = root.get?.('imConnector');
    if (connector && typeof connector.list === 'function') {
        try {
            const list = connector.list() ?? [];
            for (const b of list) {
                if (!b?.satoriId)
                    continue;
                const { platform, selfId } = parseSatoriBotId(b.satoriId);
                const rawState = typeof connector.state === 'function' ? connector.state(b.id) : undefined;
                const stateStr = typeof rawState === 'string'
                    ? rawState
                    : (rawState && typeof rawState === 'object' ? String(rawState.status ?? 'unknown') : 'unknown');
                const users = Array.isArray(b.access?.users) ? b.access.users : [];
                const chats = Array.isArray(b.access?.chats) ? b.access.chats : [];
                const accessMode = b.access === undefined ? 'unknown' : (users.length === 0 && chats.length === 0 ? 'all' : 'restricted');
                seen.add(b.satoriId);
                found.push({
                    source: 'imConnector',
                    id: b.id,
                    satoriId: b.satoriId,
                    platform: b.platform || platform,
                    selfId: b.appId || selfId,
                    ...(b.label ? { label: b.label } : {}),
                    enabled: b.enabled !== false,
                    state: stateStr,
                    accessMode,
                    ...(users.length > 0 ? { restrictedUsers: users } : {}),
                    ...(chats.length > 0 ? { restrictedChats: chats } : {}),
                    ...(typeof b.access?.writable === 'boolean' ? { writable: b.access.writable } : {}),
                });
            }
        }
        catch { /* ignore connector read errors */ }
    }
    const bots = Array.isArray(root.bots) ? root.bots : [];
    for (const b of bots) {
        const satoriId = String(b?.id || (b?.platform && b?.selfId ? `${b.platform}:${b.selfId}` : '')).trim();
        if (!satoriId || seen.has(satoriId))
            continue;
        const { platform, selfId } = parseSatoriBotId(satoriId);
        seen.add(satoriId);
        found.push({
            source: 'satoriBots',
            id: satoriId,
            satoriId,
            platform: String(b?.platform || platform),
            selfId: String(b?.selfId || selfId),
            enabled: true,
            state: String(b?.status ?? 'online'),
            accessMode: 'unknown',
        });
    }
    return found;
}
/** 安装官方 IM 桥接器（幂等：同一根 Context 只挂一次） */
export function installOfficialImBridge(ctx, agents, baseConfig, logger, opts = {}) {
    const root = getRoot(ctx);
    const existing = installedByRoot.get(root);
    if (existing)
        return existing;
    const env = opts.env ?? process.env;
    const discoverOnly = String(env.DSH_QQBOT_IM_DISCOVER ?? '').trim() === '1';
    const rawClaims = parseOfficialImClaims(baseConfig, env, opts.claimsOverride);
    const activeQqAppIds = opts.activeQqAppIds ?? (baseConfig.appId ? [baseConfig.appId] : []);
    const claims = [];
    for (const id of rawClaims) {
        const collision = checkQqAppIdCollision(id, activeQqAppIds);
        if (collision) {
            logger.warn(`[im-bridge] ${collision}`);
            continue;
        }
        claims.push(id);
    }
    if (claims.length === 0 && !discoverOnly) {
        return {
            active: false,
            claimedIds: () => [],
            listDiscoveredBots: () => discoverOfficialBots(ctx),
            rePrepend: () => { },
            dispose: async () => { },
        };
    }
    const getIm = () => {
        try {
            return root.get?.('im');
        }
        catch {
            return undefined;
        }
    };
    const getFallbackBotById = (satoriId) => () => {
        const bots = Array.isArray(root.bots) ? root.bots : [];
        return bots.find((b) => String(b?.id || `${b?.platform}:${b?.selfId}`) === satoriId);
    };
    const runtimes = new Map();
    const supplementalSources = new Map();
    const disposers = [];
    let disposed = false;
    const discovered = discoverOfficialBots(ctx);
    if (discovered.length > 0) {
        logger.info(`[im-bridge] 发现 ${discovered.length} 个官方 IM 机器人: `
            + discovered.map((b) => `${b.label || b.satoriId}(${b.satoriId}, state=${b.state}, access=${b.accessMode})`).join(', '));
    }
    else {
        logger.info('[im-bridge] 当前未发现官方 IM 机器人（若官方 IM 稍后加载，将自动感知）');
    }
    const wantSupplementalSource = opts.provideSupplementalSource === true
        || baseConfig.officialImProvideSource === true
        || String(env.DSH_QQBOT_CLAIM_IM_SOURCE ?? '').trim() === '1';
    const ensureSupplementalSources = () => {
        if (disposed || !wantSupplementalSource)
            return;
        const im = getIm();
        if (!im?.sources || typeof im.sources.provide !== 'function')
            return;
        const latest = discoverOfficialBots(ctx);
        for (const satoriId of claims) {
            if (supplementalSources.has(satoriId))
                continue;
            const botInfo = latest.find((b) => b.satoriId === satoriId);
            if (botInfo && botInfo.accessMode === 'restricted') {
                const sourceId = `qqbot-claim:${satoriId}`;
                try {
                    if (im.sources.get?.(sourceId))
                        continue;
                    const withdraw = im.sources.provide({
                        id: sourceId,
                        bot: satoriId,
                        writable: true,
                        store: 'all',
                    });
                    supplementalSources.set(satoriId, withdraw);
                    logger.info(`[im-bridge] 已为受限机器人 ${satoriId} 补挂无 dispatch 补充准入规则 (${sourceId})`);
                }
                catch (err) {
                    logger.warn(`[im-bridge] 补挂补充准入规则失败 (${satoriId}): ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
    };
    for (const satoriId of claims) {
        const { platform, selfId } = parseSatoriBotId(satoriId);
        const botInfo = discovered.find((b) => b.satoriId === satoriId);
        if (botInfo?.accessMode === 'restricted' && !wantSupplementalSource) {
            logger.warn(`[im-bridge] 注意：官方机器人 ${botInfo.label || satoriId} (${satoriId}) 当前准入为受限模式`
                + `（users=${JSON.stringify(botInfo.restrictedUsers ?? [])}, chats=${JSON.stringify(botInfo.restrictedChats ?? [])}），`
                + `未放行的消息不会进入 im/message；如需全员放行请在官方设置切为「所有人」或设 DSH_QQBOT_CLAIM_IM_SOURCE=1。`);
        }
        const rt = new ClaimedBotRuntime({
            ctx,
            agents,
            baseConfig,
            satoriId,
            platform,
            selfId,
            label: botInfo?.label,
            getIm,
            getFallbackBot: getFallbackBotById(satoriId),
            logger,
        });
        runtimes.set(satoriId, rt);
        logger.info(`[im-bridge] 已认领官方机器人 ${botInfo?.label || satoriId} (${satoriId}) → 独立会话前缀 im:${platform}:${selfId}:*`);
    }
    // ── 主路挂载：`im/message` waterfall（prepend: true + 启动稳定后重新置顶压赢 im-session-commands）──
    let offImMessage;
    const onImMessage = async (event, next) => {
        if (disposed || !event?.message)
            return await next();
        const botId = String(event.message.chat?.bot ?? event.bot?.id ?? '').trim();
        const rt = runtimes.get(botId);
        if (!rt)
            return await next();
        try {
            const envObj = fromImMessageEvent(event);
            await rt.handleEnvelope(envObj);
        }
        catch (err) {
            logger.error(`[im-bridge] 处理官方消息异常 (${botId}): ${err instanceof Error ? err.message : String(err)}`);
        }
        // 绝不调 next()：彻底阻断官方 im-session-commands 与单会话 ImDispatcher
        return { kind: 'handled', by: 'im-qqbot' };
    };
    const rePrepend = () => {
        if (disposed || claims.length === 0)
            return;
        if (typeof root.on !== 'function')
            return;
        try {
            offImMessage?.();
        }
        catch { /* ignore */ }
        const off = root.on('im/message', onImMessage, { prepend: true });
        offImMessage = typeof off === 'function' ? off : undefined;
        ensureSupplementalSources();
    };
    if (claims.length > 0) {
        rePrepend();
        // 1) Cordis ready 时重新置顶
        if (typeof root.on === 'function') {
            const offReady = root.on('ready', () => { rePrepend(); });
            if (typeof offReady === 'function')
                disposers.push(offReady);
            // 2) `im` / `imConnector` 晚到挂载时重新置顶并尝试补挂补充规则
            const offSvc = root.on('internal/service', (name) => {
                if (name === 'im' || name === 'imConnector') {
                    rePrepend();
                }
            });
            if (typeof offSvc === 'function')
                disposers.push(offSvc);
        }
        // 3) 对齐 dsh-im 自身释放闸门：loader.await() 完成后、dsh-im 的 setTimeout(..., 0) 之前重新置顶！
        const loader = root.get?.('loader');
        if (loader && typeof loader.await === 'function') {
            void loader.await().then(() => { rePrepend(); }, () => { rePrepend(); });
        }
        else {
            const t = setTimeout(() => { rePrepend(); }, 0);
            t.unref?.();
            disposers.push(() => clearTimeout(t));
        }
        // ── 兜底挂载：纯 im-core 的 `message` 事件（派发期动态探测 dsh-im，存在即让流，零双份处理）──
        if (typeof root.on === 'function') {
            const offSatori = root.on('message', (session) => {
                if (disposed)
                    return;
                // 派发期仲裁：只要宿主挂载了 dsh-im，一律由 im/message 主路接管
                if (getIm())
                    return;
                const s = session;
                if (!s)
                    return;
                const botId = String(s.bot?.id || (s.platform && s.selfId ? `${s.platform}:${s.selfId}` : '')).trim();
                const rt = runtimes.get(botId);
                if (!rt)
                    return;
                const envObj = fromSatoriSession(s);
                void rt.handleEnvelope(envObj).catch((err) => {
                    logger.error(`[im-bridge] im-core 兜底处理异常 (${botId}): ${err instanceof Error ? err.message : String(err)}`);
                });
            });
            if (typeof offSatori === 'function')
                disposers.push(offSatori);
        }
    }
    // 监听官方连接器机器人变更（如运行时扫码新加或切换准入范围）
    try {
        const connector = root.get?.('imConnector');
        if (connector && typeof connector.observe === 'function') {
            const offObserve = connector.observe(() => {
                if (!disposed)
                    ensureSupplementalSources();
            });
            if (typeof offObserve === 'function')
                disposers.push(offObserve);
        }
    }
    catch { /* ignore */ }
    const dispose = async () => {
        if (disposed)
            return;
        disposed = true;
        installedByRoot.delete(root);
        try {
            offImMessage?.();
        }
        catch { /* ignore */ }
        offImMessage = undefined;
        for (const off of disposers.splice(0)) {
            try {
                off();
            }
            catch { /* ignore */ }
        }
        for (const withdraw of supplementalSources.values()) {
            try {
                withdraw();
            }
            catch { /* ignore */ }
        }
        supplementalSources.clear();
        await Promise.allSettled([...runtimes.values()].map((rt) => rt.dispose()));
        runtimes.clear();
    };
    // 随插件生命周期自动清理
    const offCtxDispose = ctx
        .on?.('dispose', () => { void dispose(); });
    if (typeof offCtxDispose === 'function')
        disposers.push(offCtxDispose);
    const handle = {
        active: claims.length > 0,
        claimedIds: () => [...claims],
        listDiscoveredBots: () => discoverOfficialBots(ctx),
        rePrepend,
        dispose,
    };
    installedByRoot.set(root, handle);
    return handle;
}
//# sourceMappingURL=hook.js.map