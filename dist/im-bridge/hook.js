import { rootOf } from '../shared/root-ctx.js';
import { StartupHoldGate } from '../shared/startup-gate.js';
import { setBotOnline } from '../features/session-registry.js';
import { diagWrite } from '../shared/diag.js';
import { fromImMessageEvent, fromSatoriSession, normalizeSatoriBotId, parseSatoriBotId } from './envelope.js';
import { OfficialButtonRegistry } from './buttons.js';
import { ClaimedBotRuntime } from './runner.js';
/** 解析要认领的官方机器人 satoriId 列表（一等账号传入 claimsOverride 时严格独占，不再合并环境认领） */
export function parseOfficialImClaims(config, env = process.env, claimsOverride, ownedByInstance = false) {
    const raw = [];
    if (ownedByInstance && Array.isArray(claimsOverride)) {
        raw.push(...claimsOverride);
    }
    else {
        if (Array.isArray(claimsOverride))
            raw.push(...claimsOverride);
        if (Array.isArray(config.officialImClaims))
            raw.push(...config.officialImClaims);
        const envVal = String(env.DSH_QQBOT_CLAIM_IM ?? '').trim();
        if (envVal)
            raw.push(...envVal.split(/[,;\s]+/));
    }
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const norm = normalizeSatoriBotId(String(item ?? ''));
        if (norm && !seen.has(norm)) {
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
    for (const id of activeQqAppIds) {
        if (String(id ?? '').trim() === selfId) {
            return `拒绝认领官方 QQ 机器人 ${satoriId}：该 appId 已由本插件自研 QQ SDK 连接，双连会被腾讯网关互踢`;
        }
    }
    return undefined;
}
function getRoot(ctx) {
    return rootOf(ctx);
}
/** 按官方 `@deepseek-ai/dsh-im-connector` 真实判别联合 `ImBotState`（键为 `kind`）格式化状态 */
export function formatConnectorBotState(rawState) {
    if (typeof rawState === 'string')
        return rawState || 'unknown';
    if (!rawState || typeof rawState !== 'object')
        return 'unknown';
    const obj = rawState;
    const kind = typeof obj.kind === 'string' && obj.kind.trim() ? obj.kind.trim() : '';
    if (kind) {
        if (kind === 'failed' && obj.error)
            return `failed(${obj.error})`;
        if (kind === 'running' && obj.status !== undefined)
            return `running(${String(obj.status)})`;
        return kind;
    }
    if (obj.status !== undefined)
        return String(obj.status);
    return 'unknown';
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
                const normId = normalizeSatoriBotId(b.satoriId) || b.satoriId;
                const { platform, selfId } = parseSatoriBotId(normId);
                const rawState = typeof connector.state === 'function' ? connector.state(b.id) : undefined;
                const stateStr = formatConnectorBotState(rawState);
                const users = Array.isArray(b.access?.users) ? b.access.users : [];
                const chats = Array.isArray(b.access?.chats) ? b.access.chats : [];
                const accessMode = b.access === undefined ? 'unknown' : (users.length === 0 && chats.length === 0 ? 'all' : 'restricted');
                seen.add(normId);
                found.push({
                    source: 'imConnector',
                    id: b.id,
                    satoriId: normId,
                    platform: b.platform || platform,
                    selfId: b.appId || selfId,
                    ...(b.label ? { label: b.label } : {}),
                    ...(b.owner ? { owner: b.owner } : {}),
                    enabled: b.enabled !== false,
                    state: stateStr,
                    accessMode,
                    ...(users.length > 0 ? { restrictedUsers: users } : {}),
                    ...(chats.length > 0 ? { restrictedChats: chats } : {}),
                    ...(typeof b.access?.writable === 'boolean' ? { writable: b.access.writable } : {}),
                    ...(b.access?.dispatch ? { dispatch: b.access.dispatch } : {}),
                });
            }
        }
        catch { /* ignore connector read errors */ }
    }
    const bots = Array.isArray(root.bots) ? root.bots : [];
    for (const b of bots) {
        const rawId = String(b?.id || (b?.platform && b?.selfId ? `${b.platform}:${b.selfId}` : '')).trim();
        const satoriId = normalizeSatoriBotId(rawId) || rawId;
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
/** 根级多实例协调器：统一维护所有 QQ 实例的碰撞表、合并认领与引用计数生命周期 */
class RootImBridgeCoordinator {
    root;
    members = new Map();
    runtimes = new Map();
    supplementalSources = new Map();
    disposers = [];
    startupGate = new StartupHoldGate({
        maxQueued: 50,
        maxWaitMs: 15_000,
        onWarn: (msg) => { this.logWarn(msg, this.primaryLogger()); },
    });
    offImMessage;
    offConnectorObserve;
    observedConnector;
    nextMemberId = 1;
    hooksInstalled = false;
    startupHoldRequested = false;
    disposed = false;
    constructor(root) {
        this.root = root;
    }
    logInfo(msg, logger) {
        logger?.info?.(msg);
        console.log(msg);
        try {
            diagWrite('qqbot-boot-diag', msg);
        }
        catch { /* ignore */ }
    }
    logWarn(msg, logger) {
        logger?.warn?.(msg);
        console.warn(msg);
        try {
            diagWrite('qqbot-boot-diag', msg);
        }
        catch { /* ignore */ }
    }
    logError(msg, logger) {
        logger?.error?.(msg);
        console.error(msg);
        try {
            diagWrite('qqbot-boot-diag', msg);
        }
        catch { /* ignore */ }
    }
    primaryLogger() {
        for (const m of this.members.values())
            return m.logger;
        return undefined;
    }
    allActiveQqAppIds() {
        const out = new Set();
        for (const m of this.members.values()) {
            for (const id of m.qqAppIds)
                out.add(id);
        }
        const standalone = activeQqAppIdsByRoot.get(this.root);
        if (standalone) {
            for (const ids of standalone.values()) {
                for (const id of ids)
                    out.add(id);
            }
        }
        return out;
    }
    /** 实时核验所有活跃自研 QQ appId，若与已认领官方 QQ 冲突立即撤销防双连互踢 */
    enforceQqCollisionGuard(logger) {
        const allQqIds = this.allActiveQqAppIds();
        for (const [claimedId, entry] of [...this.runtimes.entries()]) {
            const collision = checkQqAppIdCollision(claimedId, allQqIds);
            if (collision) {
                this.logWarn(`[im-bridge] ${collision}（已实时撤回认领）`, logger ?? this.primaryLogger());
                this.runtimes.delete(claimedId);
                try {
                    setBotOnline(entry.runtime.settingsNs, false);
                }
                catch { /* ignore */ }
                void entry.runtime.dispose().catch(() => { });
                const withdraw = this.supplementalSources.get(claimedId);
                if (withdraw) {
                    try {
                        withdraw();
                    }
                    catch { /* ignore */ }
                    this.supplementalSources.delete(claimedId);
                }
            }
        }
    }
    anyWantSupplementalSource() {
        for (const m of this.members.values()) {
            if (m.wantSupplementalSource)
                return true;
        }
        return false;
    }
    getIm() {
        try {
            return this.root.get?.('im');
        }
        catch {
            return undefined;
        }
    }
    getFallbackBotById(satoriId) {
        return () => {
            const bots = Array.isArray(this.root.bots) ? this.root.bots : [];
            return bots.find((b) => {
                const rawId = String(b?.id || (b?.platform && b?.selfId ? `${b.platform}:${b.selfId}` : ''));
                return normalizeSatoriBotId(rawId) === satoriId;
            });
        };
    }
    bindConnectorObserveIfNeeded() {
        if (this.disposed)
            return;
        try {
            const connector = this.root.get?.('imConnector');
            if (!connector || typeof connector.observe !== 'function')
                return;
            if (this.observedConnector === connector)
                return;
            try {
                this.offConnectorObserve?.();
            }
            catch { /* ignore */ }
            this.observedConnector = connector;
            const off = connector.observe(() => {
                if (!this.disposed) {
                    this.syncSupplementalSources();
                    this.syncOnlineStates();
                }
            });
            this.offConnectorObserve = typeof off === 'function' ? off : undefined;
        }
        catch { /* ignore */ }
    }
    /** 同步每个被认领官方机器人的在线绿点状态到 session-registry（供账号页展示） */
    syncOnlineStates() {
        if (this.disposed)
            return;
        const discovered = discoverOfficialBots(this.root);
        for (const [satoriId, entry] of this.runtimes.entries()) {
            const info = discovered.find((b) => b.satoriId === satoriId);
            const isOnline = Boolean(info && info.enabled && /^running\b|^online\b/i.test(info.state));
            try {
                setBotOnline(entry.runtime.settingsNs, isOnline);
            }
            catch { /* ignore */ }
        }
    }
    /** 按当前 imConnector 状态动态增挂/撤回无 dispatch 补充准入规则 */
    syncSupplementalSources() {
        if (this.disposed)
            return;
        const im = this.getIm();
        const canProvide = Boolean(im?.sources && typeof im.sources.provide === 'function');
        const want = this.anyWantSupplementalSource();
        const discovered = discoverOfficialBots(this.root);
        for (const satoriId of this.runtimes.keys()) {
            const botInfo = discovered.find((b) => b.satoriId === satoriId);
            const shouldHave = want && canProvide && Boolean(botInfo && botInfo.enabled && botInfo.accessMode === 'restricted');
            const existingWithdraw = this.supplementalSources.get(satoriId);
            if (shouldHave && !existingWithdraw) {
                const sourceId = `qqbot-claim:${satoriId}`;
                try {
                    if (im.sources.get?.(sourceId))
                        continue;
                    const withdraw = im.sources.provide({
                        id: sourceId,
                        bot: satoriId,
                        chats: [],
                        users: [],
                        writable: true,
                        store: 'all',
                    });
                    this.supplementalSources.set(satoriId, withdraw);
                    this.logInfo(`[im-bridge] 已为受限机器人 ${satoriId} 补挂无 dispatch 补充准入规则 (${sourceId})`, this.primaryLogger());
                }
                catch (err) {
                    this.logWarn(`[im-bridge] 补挂补充准入规则失败 (${satoriId}): ${err instanceof Error ? err.message : String(err)}`, this.primaryLogger());
                }
            }
            else if (!shouldHave && existingWithdraw) {
                try {
                    existingWithdraw();
                }
                catch { /* ignore */ }
                this.supplementalSources.delete(satoriId);
                this.logInfo(`[im-bridge] 已自动撤回补充准入规则 (qqbot-claim:${satoriId})`, this.primaryLogger());
            }
        }
        // 清理已不再认领的残留补充规则
        for (const [satoriId, withdraw] of [...this.supplementalSources.entries()]) {
            if (!this.runtimes.has(satoriId)) {
                try {
                    withdraw();
                }
                catch { /* ignore */ }
                this.supplementalSources.delete(satoriId);
            }
        }
    }
    onImMessage = async (event, next) => {
        if (this.disposed || !event?.message)
            return await next();
        const rawBotId = String(event.message.chat?.bot ?? event.bot?.id ?? '').trim();
        const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
        const entry = this.runtimes.get(botId);
        if (!entry)
            return await next();
        // 防自身回声死循环（无论 dsh-im 版本是否经 im/message 派发自身出站，入口直接忽略）
        if (event.message.via === 'self' || event.message.sender?.self === true) {
            return { kind: 'ignored' };
        }
        // 启动期 hold/release 闸门：按 botId 独立桶等待宿主 Loader 完成组装再放行普通消息（交互回调绝不阻塞）
        let activeEntry = entry;
        if (this.startupGate.isHolding) {
            const gate = await this.startupGate.waitForRelease(botId);
            if (this.disposed || gate === 'disposed') {
                // 与函数入口 disposed 分支保持一致：让流给上游 next()，不吞掉消息
                return await next();
            }
            if (gate === 'overflow') {
                return { kind: 'ignored', reason: 'startup-queue-overflow' };
            }
            // 等待结束后重新读取最新 runtime，防止启动期间热重载替换后误派发给已销毁旧实例
            const liveEntry = this.runtimes.get(botId);
            if (!liveEntry)
                return await next();
            activeEntry = liveEntry;
        }
        try {
            const envObj = fromImMessageEvent(event, activeEntry.runtime.label);
            const res = await activeEntry.runtime.handleEnvelope(envObj);
            if (!res.handled)
                return await next();
            return { kind: 'handled', by: 'im-qqbot' };
        }
        catch (err) {
            const msg = err instanceof Error ? (err.stack || err.message) : String(err);
            this.logError(`[im-bridge] 处理官方消息异常 (${botId}): ${msg}`, this.primaryLogger());
            // 抛错时不假装 handled，避免无声吞掉可重试故障；交回 dsh-im 记日志并按策略处理
            throw err;
        }
    };
    /** 处理 `dsh-im` 派发的 `im/button` 交互按钮点击事件 */
    onImButton = (event) => {
        if (this.disposed || !event?.id || !event?.chat)
            return;
        if (event.user?.self === true)
            return;
        const rawBotId = String(event.chat.bot ?? event.bot?.id ?? '').trim();
        const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
        const entry = this.runtimes.get(botId);
        if (!entry)
            return;
        const buttonId = String(event.id);
        // 严格隔离红线：非本插件前缀按钮绝不响应（含启动闸门期间，避免劫持宿主或其他插件的一次性回调通道）
        if (!OfficialButtonRegistry.isOurs(buttonId))
            return;
        // 🔴 启动闸门豁免交互回调：飞书/TG/Discord 有 1.5s~3s 回调硬超时，严禁扣留排队，直接秒回 Toast
        if (this.startupGate.isHolding) {
            try {
                void Promise.resolve(event.raw?.respond?.({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } })).catch(() => { });
            }
            catch { /* ignore */ }
            return;
        }
        const refEventId = (() => {
            const r = event.raw?.referrer;
            const cand = r?.event_id ?? r?.header?.event_id ?? r?.token;
            return typeof cand === 'string' && cand.trim() ? cand.trim() : undefined;
        })();
        entry.runtime.handleButtonClick({
            buttonId: String(event.id),
            chatKey: String(event.chat.key || `${botId}|${event.chat.ref?.id ?? ''}`),
            chatType: event.chat.ref?.type,
            chatName: event.chat.ref?.name,
            userId: String(event.user?.id ?? ''),
            userName: event.user?.name,
            messageId: event.raw?.message?.id,
            messageKey: event.message?.key,
            eventId: refEventId,
            time: event.time ?? event.raw?.time,
            referrer: event.raw?.referrer,
            via: 'dsh-im',
            raw: event,
            respond: event.raw?.respond,
        });
    };
    /**
     * 兜底处理 `im-core` 直接派发的 `interaction/button` 事件：
     * 与 `message` 兜底路保持同一不变量——存在 `dsh-im` 时直接让流给 `im/button`，
     * 避免绕过 `dsh-im` 的 `admitsChat` / `source.users` 准入限制；仅在无 `dsh-im` 的纯 `im-core` 宿主体内生效。
     */
    onInteractionButton = (session) => {
        if (this.disposed || !session)
            return;
        if (this.getIm())
            return;
        const btn = session.button ?? session.event?.button;
        if (!btn?.id)
            return;
        if (btn.user?.self === true)
            return;
        const rawBotId = String(btn.bot?.id
            || session.bot?.id
            || (session.platform && session.selfId ? `${session.platform}:${session.selfId}` : '')).trim();
        const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
        const entry = this.runtimes.get(botId);
        if (!entry)
            return;
        // 严格隔离红线：非本插件前缀按钮绝不响应
        if (!OfficialButtonRegistry.isOurs(String(btn.id)))
            return;
        // 🔴 启动闸门豁免交互回调：直接秒回 Toast，绝不触发平台回调超时
        if (this.startupGate.isHolding) {
            try {
                void Promise.resolve(btn.respond?.({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } })).catch(() => { });
            }
            catch { /* ignore */ }
            return;
        }
        const chatId = String(btn.chat?.id ?? btn.message?.chat?.id ?? '').trim();
        if (!chatId)
            return;
        const chatKey = `${botId}|${chatId}`;
        const refEventId = (() => {
            if (typeof session.event?.id === 'string' && session.event.id.trim())
                return session.event.id.trim();
            const r = (btn.referrer ?? session.referrer);
            const cand = r?.event_id ?? r?.header?.event_id ?? r?.token;
            return typeof cand === 'string' && cand.trim() ? cand.trim() : undefined;
        })();
        entry.runtime.handleButtonClick({
            buttonId: String(btn.id),
            chatKey,
            chatType: btn.chat?.type ?? btn.message?.chat?.type,
            chatName: btn.chat?.name ?? btn.message?.chat?.name,
            userId: String(btn.user?.id ?? ''),
            userName: btn.user?.name,
            messageId: btn.message?.id,
            messageKey: btn.message?.id ? `${botId}|${btn.message.id}` : undefined,
            eventId: refEventId,
            time: btn.time ?? session.timestamp,
            referrer: btn.referrer ?? session.referrer,
            via: 'im-core',
            raw: session,
            respond: btn.respond,
        });
    };
    rePrepend() {
        if (this.disposed || this.runtimes.size === 0)
            return;
        if (typeof this.root.on !== 'function')
            return;
        try {
            this.offImMessage?.();
        }
        catch { /* ignore */ }
        const off = this.root.on('im/message', this.onImMessage, { prepend: true });
        this.offImMessage = typeof off === 'function' ? off : undefined;
        this.bindConnectorObserveIfNeeded();
        this.syncOnlineStates();
        this.syncSupplementalSources();
    }
    ensureRootHooks() {
        if (this.hooksInstalled || this.disposed)
            return;
        this.hooksInstalled = true;
        this.rePrepend();
        if (typeof this.root.on === 'function') {
            const offReady = this.root.on('ready', () => { this.rePrepend(); });
            if (typeof offReady === 'function')
                this.disposers.push(offReady);
            const offSvc = this.root.on('internal/service', (name) => {
                if (name === 'im' || name === 'imConnector') {
                    this.rePrepend();
                }
            });
            if (typeof offSvc === 'function')
                this.disposers.push(offSvc);
            // 兜底挂载：纯 im-core 的 `message` 事件（派发期动态探测 dsh-im，存在即让流，零双份处理）
            const offSatori = this.root.on('message', (session) => {
                if (this.disposed)
                    return;
                if (this.getIm())
                    return;
                const s = session;
                if (!s)
                    return;
                const rawBotId = String(s.bot?.id || (s.platform && s.selfId ? `${s.platform}:${s.selfId}` : '')).trim();
                const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
                const entry = this.runtimes.get(botId);
                if (!entry)
                    return;
                const envObj = fromSatoriSession(s, entry.runtime.label);
                if (envObj.isSelfMessage)
                    return;
                void entry.runtime.handleEnvelope(envObj).catch((err) => {
                    this.logError(`[im-bridge] im-core 兜底处理异常 (${botId}): ${err instanceof Error ? err.message : String(err)}`, this.primaryLogger());
                });
            });
            if (typeof offSatori === 'function')
                this.disposers.push(offSatori);
            // 双路交互按钮点击接管：主路监听 dsh-im 的 `im/button`，兜底路监听 im-core 的 `interaction/button`
            // （两者在 OfficialButtonRegistry 内部按 eventId 与短窗口精确去重，绝不重复触发）
            const offImBtn = this.root.on('im/button', this.onImButton);
            if (typeof offImBtn === 'function')
                this.disposers.push(offImBtn);
            const offCoreBtn = this.root.on('interaction/button', this.onInteractionButton);
            if (typeof offCoreBtn === 'function')
                this.disposers.push(offCoreBtn);
        }
        // 对齐 dsh-im 释放闸门：loader.await() 完成后先 rePrepend 置顶；启用启动闸门时再于下一个宏任务放行暂存消息
        const loader = this.root.get?.('loader');
        if (loader && typeof loader.await === 'function') {
            if (this.startupHoldRequested) {
                this.startupGate.armWithLoader(loader, () => { this.rePrepend(); });
            }
            else {
                void loader.await().then(() => { this.rePrepend(); }, () => { this.rePrepend(); });
            }
        }
        else {
            const t = setTimeout(() => { this.rePrepend(); }, 0);
            t.unref?.();
            this.disposers.push(() => clearTimeout(t));
        }
    }
    addMember(ctx, agents, baseConfig, logger, opts) {
        const env = opts.env ?? process.env;
        const discoverOnly = String(env.DSH_QQBOT_IM_DISCOVER ?? '').trim() === '1';
        const rawClaims = parseOfficialImClaims(baseConfig, env, opts.claimsOverride, opts.ownedByInstance === true);
        if (opts.holdUntilLoaderSettled === true) {
            this.startupHoldRequested = true;
        }
        const qqAppIds = new Set((opts.activeQqAppIds ?? (baseConfig.appId ? [baseConfig.appId] : []))
            .map((x) => String(x ?? '').trim())
            .filter(Boolean));
        const wantSupplementalSource = opts.provideSupplementalSource === true
            || baseConfig.officialImProvideSource === true
            || String(env.DSH_QQBOT_CLAIM_IM_SOURCE ?? '').trim() === '1';
        const memberId = this.nextMemberId++;
        const reg = {
            id: memberId,
            ctx,
            agents,
            baseConfig,
            logger,
            env,
            qqAppIds,
            claims: new Set(rawClaims),
            wantSupplementalSource,
            disposed: false,
        };
        this.members.set(memberId, reg);
        // 1. 实时检查新注册的 QQ appId 是否与已认领的官方 QQ 机器人冲突（冲突则立即卸载防互踢！）
        this.enforceQqCollisionGuard(logger);
        const allQqIds = this.allActiveQqAppIds();
        const discovered = discoverOfficialBots(ctx);
        if ((rawClaims.length > 0 || discoverOnly) && this.members.size === 1) {
            if (discovered.length > 0) {
                this.logInfo(`[im-bridge] 发现 ${discovered.length} 个官方 IM 机器人: `
                    + discovered.map((b) => `${b.label || b.satoriId}(${b.satoriId}, state=${b.state}, access=${b.accessMode})`).join(', '), logger);
            }
            else {
                this.logInfo('[im-bridge] 当前未发现官方 IM 机器人（若官方 IM 稍后加载，将自动感知）', logger);
            }
        }
        // 2. 挂载本实例声明的新认领机器人（跳过冲突与已认领的）
        for (const satoriId of rawClaims) {
            const collision = checkQqAppIdCollision(satoriId, allQqIds);
            if (collision) {
                this.logWarn(`[im-bridge] ${collision}`, logger);
                continue;
            }
            if (this.runtimes.has(satoriId))
                continue;
            const { platform, selfId } = parseSatoriBotId(satoriId);
            const botInfo = discovered.find((b) => b.satoriId === satoriId);
            if (botInfo?.accessMode === 'restricted' && !this.anyWantSupplementalSource()) {
                this.logWarn(`[im-bridge] 注意：官方机器人 ${botInfo.label || satoriId} (${satoriId}) 当前准入为受限模式`
                    + `（users=${JSON.stringify(botInfo.restrictedUsers ?? [])}, chats=${JSON.stringify(botInfo.restrictedChats ?? [])}），`
                    + `未放行的消息不会进入 im/message；如需全员放行请在官方设置切为「所有人」或设 DSH_QQBOT_CLAIM_IM_SOURCE=1。`, logger);
            }
            const rt = new ClaimedBotRuntime({
                ctx,
                agents,
                baseConfig,
                satoriId,
                platform,
                selfId,
                label: botInfo?.label || baseConfig.officialLabel,
                owner: botInfo?.owner,
                dispatch: botInfo?.dispatch,
                ownedByInstance: opts.ownedByInstance === true,
                getIm: () => this.getIm(),
                getFallbackBot: this.getFallbackBotById(satoriId),
                logger,
                env,
            });
            this.runtimes.set(satoriId, { runtime: rt, ownerMemberId: memberId });
            this.syncOnlineStates();
            this.logInfo(`[im-bridge] 已认领官方机器人 ${botInfo?.label || satoriId} (${satoriId}) → 独立会话前缀 im:${platform}:${selfId}:*`, logger);
        }
        if (this.runtimes.size > 0) {
            this.ensureRootHooks();
            this.rePrepend();
        }
        else {
            this.bindConnectorObserveIfNeeded();
        }
        let offCtxDispose;
        const disposeMember = async () => {
            if (reg.disposed)
                return;
            reg.disposed = true;
            try {
                offCtxDispose?.();
            }
            catch { /* ignore */ }
            offCtxDispose = undefined;
            this.members.delete(memberId);
            // 若没有其他成员仍声明某个由当前成员创建的 runtime，则清理它；若仍有其他成员需要该认领则转交归属权
            for (const [satoriId, entry] of [...this.runtimes.entries()]) {
                if (entry.ownerMemberId !== memberId)
                    continue;
                let replacementOwner;
                for (const other of this.members.values()) {
                    if (other.claims.has(satoriId)) {
                        replacementOwner = other.id;
                        break;
                    }
                }
                if (replacementOwner !== undefined) {
                    entry.ownerMemberId = replacementOwner;
                }
                else {
                    this.runtimes.delete(satoriId);
                    try {
                        setBotOnline(entry.runtime.settingsNs, false);
                    }
                    catch { /* ignore */ }
                    await entry.runtime.dispose().catch(() => { });
                }
            }
            this.syncSupplementalSources();
            // 最后一个成员退出时彻底清理根协调器
            if (this.members.size === 0) {
                await this.disposeAll();
            }
        };
        const rawOff = ctx
            .on?.('dispose', () => { void disposeMember(); });
        if (typeof rawOff === 'function')
            offCtxDispose = rawOff;
        return {
            get active() {
                return !reg.disposed && coordinatorHasClaims(reg);
            },
            claimedIds: () => [...this.runtimes.keys()],
            listDiscoveredBots: () => discoverOfficialBots(ctx),
            rePrepend: () => this.rePrepend(),
            syncLiveConfig: (live) => {
                if (reg.disposed)
                    return;
                for (const entry of this.runtimes.values()) {
                    if (entry.ownerMemberId === memberId)
                        entry.runtime.syncLiveConfig(live);
                }
            },
            dispose: disposeMember,
        };
    }
    async disposeAll() {
        if (this.disposed)
            return;
        this.disposed = true;
        this.startupGate.dispose();
        coordinatorsByRoot.delete(this.root);
        try {
            this.offImMessage?.();
        }
        catch { /* ignore */ }
        this.offImMessage = undefined;
        try {
            this.offConnectorObserve?.();
        }
        catch { /* ignore */ }
        this.offConnectorObserve = undefined;
        this.observedConnector = undefined;
        for (const off of this.disposers.splice(0)) {
            try {
                off();
            }
            catch { /* ignore */ }
        }
        for (const withdraw of this.supplementalSources.values()) {
            try {
                withdraw();
            }
            catch { /* ignore */ }
        }
        this.supplementalSources.clear();
        const rts = [...this.runtimes.values()].map((e) => e.runtime);
        this.runtimes.clear();
        this.members.clear();
        await Promise.allSettled(rts.map((rt) => rt.dispose()));
    }
}
const coordinatorsByRoot = new WeakMap();
/** 与事件钩子完全解耦的轻量活跃 QQ appId 登记表（零监听、零开销，彻底堵死先启 QQ 后启官方 IM 绕过撞号） */
const activeQqAppIdsByRoot = new WeakMap();
/**
 * 登记当前根上下文上已启用的自研 QQ 实例 appId（零事件开销），返回幂等注销函数。
 * 若此时根上已有官方 IM 协调器认领了同号 `qq:<appId>`，立即触发撤回防双连互踢。
 */
export function registerActiveQqAppIds(ctx, appIds, logger) {
    const root = getRoot(ctx);
    const cleaned = new Set();
    for (const x of appIds) {
        const s = String(x ?? '').trim();
        if (s)
            cleaned.add(s);
    }
    if (cleaned.size === 0)
        return () => { };
    let bucket = activeQqAppIdsByRoot.get(root);
    if (!bucket) {
        bucket = new Map();
        activeQqAppIdsByRoot.set(root, bucket);
    }
    const token = Symbol('qq-app-ids');
    bucket.set(token, cleaned);
    const existing = coordinatorsByRoot.get(root);
    if (existing)
        existing.enforceQqCollisionGuard(logger);
    let disposed = false;
    let offCtx;
    const unregister = () => {
        if (disposed)
            return;
        disposed = true;
        try {
            offCtx?.();
        }
        catch { /* ignore */ }
        offCtx = undefined;
        const b = activeQqAppIdsByRoot.get(root);
        if (b) {
            b.delete(token);
            if (b.size === 0)
                activeQqAppIdsByRoot.delete(root);
        }
    };
    const rawOff = ctx
        .on?.('dispose', unregister);
    if (typeof rawOff === 'function')
        offCtx = rawOff;
    return unregister;
}
function coordinatorHasClaims(reg) {
    const coord = coordinatorsByRoot.get(getRoot(reg.ctx));
    return Boolean(coord && coord['runtimes'].size > 0);
}
/** 安装官方 IM 桥接器（多 QQ 实例自动并入同一根协调器，零双连漏洞与卸载连坐） */
export function installOfficialImBridge(ctx, agents, baseConfig, logger, opts = {}) {
    const root = getRoot(ctx);
    const env = opts.env ?? process.env;
    const discoverOnly = String(env.DSH_QQBOT_IM_DISCOVER ?? '').trim() === '1';
    const rawClaims = parseOfficialImClaims(baseConfig, env, opts.claimsOverride, opts.ownedByInstance === true);
    const existingCoord = coordinatorsByRoot.get(root);
    // 零开销快路径：不安装任何消息钩子，但仍将本实例活跃 QQ appId 记入轻量 WeakMap，防止后启官方 QQ 绕过撞号校验
    if (rawClaims.length === 0 && !discoverOnly && !existingCoord) {
        const qqIds = opts.activeQqAppIds ?? (baseConfig.appId && baseConfig.transport !== 'official-im' ? [baseConfig.appId] : []);
        const unregisterQq = registerActiveQqAppIds(ctx, qqIds, logger);
        return {
            active: false,
            claimedIds: () => [],
            listDiscoveredBots: () => discoverOfficialBots(ctx),
            rePrepend: () => { },
            syncLiveConfig: () => { },
            dispose: async () => { unregisterQq(); },
        };
    }
    let coord = existingCoord;
    if (!coord) {
        coord = new RootImBridgeCoordinator(root);
        coordinatorsByRoot.set(root, coord);
    }
    return coord.addMember(ctx, agents, baseConfig, logger, opts);
}
//# sourceMappingURL=hook.js.map