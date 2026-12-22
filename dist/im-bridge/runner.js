import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { existsSync, statSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import { SessionManager } from '../session/index.js';
import { clearTurnActive, healStuckTurn, markTurnActive, markTurnDispatched } from '../session/turn-activity.js';
import { createOutboundHandler } from '../transport/outbound.js';
import { dataRootOf } from '../gateway/data-root.js';
import { registerOutboundOwner, unregisterOutboundOwner } from '../features/ext-outbound.js';
import { registerSessionManager } from '../features/session-registry.js';
import { appendGroupMember, appendLedger } from '../features/chat-ledger.js';
import { removeChannelBridge, setChannelBridge } from '../channel-tools.js';
import { skipSilentAppend } from '../session/surface-guard.js';
import { rootOf } from '../shared/root-ctx.js';
import { diagWrite } from '../shared/diag.js';
import { createOfficialImSender } from './sender.js';
import { formatOfficialDataSubdir, getOfficialPlatformProfile, } from './types.js';
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.opus', '.m4a', '.amr', '.silk']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi']);
function inferFileMediaKind(filePath, platform) {
    const ext = extname(filePath).toLowerCase();
    if (IMAGE_EXTS.has(ext))
        return 'image';
    if (AUDIO_EXTS.has(ext)) {
        const profile = getOfficialPlatformProfile(platform);
        if (Array.isArray(profile.voiceNativeExts) && !profile.voiceNativeExts.includes(ext)) {
            return 'file';
        }
        return 'voice';
    }
    if (VIDEO_EXTS.has(ext))
        return 'video';
    return 'file';
}
function platformDisplayName(platform) {
    return getOfficialPlatformProfile(platform).displayName;
}
function extractFormatBlocks(formatted) {
    const list = Array.isArray(formatted)
        ? formatted
        : (formatted && typeof formatted === 'object' && Array.isArray(formatted.content)
            ? formatted.content
            : []);
    const out = [];
    for (const blk of list) {
        if (blk && typeof blk === 'object' && blk.type !== 'text') {
            out.push(blk);
        }
    }
    return out;
}
const MAX_SEEN_MSG_KEYS = 1000;
const MAX_PENDING_SILENT_PER_PEER = 20;
const MAX_PENDING_SILENT_PEERS = 200;
export class ClaimedBotRuntime {
    satoriId;
    platform;
    selfId;
    label;
    settingsNs;
    sender;
    manager;
    botConfig;
    officialOwners;
    allowSendFileCmd;
    getIm;
    logger;
    seenMessages = new Set();
    peerChains = new Map();
    /** 冷会话尚未写入 system/message 头部或 append 失败时，暂存 nothink 期间的未写入摘要（不唤醒模型、不丢消息） */
    pendingSilentByPeer = new Map();
    disposers = [];
    disposed = false;
    constructor(opts) {
        this.satoriId = opts.satoriId;
        this.platform = opts.platform;
        this.selfId = opts.selfId;
        this.label = opts.label || opts.satoriId;
        this.getIm = opts.getIm;
        this.logger = opts.logger;
        const env = opts.env ?? process.env;
        const safeId = opts.selfId.replace(/[^a-zA-Z0-9_-]/g, '_');
        const owned = opts.ownedByInstance === true;
        this.settingsNs = owned
            ? (String(opts.baseConfig.settingsNs ?? '').trim() || `im-${opts.platform}-${safeId}`)
            : `im-${opts.platform}-${safeId}`;
        // 一等账号优先用用户在本账号页保存的 cwd，留空才回退官方 imConnector 的 dispatch.cwd；
        // 环境变量寄生模式则优先官方 dispatch.cwd，避免被某个 QQ 实例 cwd 劫持。
        let chosenCwd = opts.baseConfig.cwd;
        const dispatchCwd = String(opts.dispatch?.cwd ?? '').trim();
        if (owned) {
            if (!chosenCwd && dispatchCwd && existsSync(dispatchCwd)) {
                chosenCwd = dispatchCwd;
            }
        }
        else if (dispatchCwd) {
            if (existsSync(dispatchCwd)) {
                chosenCwd = dispatchCwd;
            }
            else {
                const msg = `[im-bridge] 官方机器人 ${this.label} (${this.satoriId}) 配置的 cwd 不存在 (${dispatchCwd})，已回退到 ${chosenCwd || process.cwd()}`;
                this.logger.warn?.(msg);
                console.warn(msg);
            }
        }
        // 一等账号若显式配置了 dataRoot 则遵从；否则按平台+机器人 ID 隔离到 `<cwd>/dshqqbot-im/<platform>-<selfId>`，
        // 与 settings-host.js 保持单一事实口径，防止后续在账号页补填与 QQ 共用的 cwd 时重新撞数据根！
        // 环境变量寄生模式隔离到 `<baseRoot>/im-bridge/<platform>-<selfId>`。
        const explicitDataRoot = String(opts.baseConfig.dataRoot ?? '').trim();
        const isolatedDataRoot = owned
            ? (explicitDataRoot
                ? dataRootOf({ ...opts.baseConfig, cwd: chosenCwd, dataRoot: explicitDataRoot })
                : join(chosenCwd || process.cwd(), 'dshqqbot-im', formatOfficialDataSubdir(opts.platform, opts.selfId)))
            : join(dataRootOf({ ...opts.baseConfig, cwd: chosenCwd }), 'im-bridge', `${opts.platform}-${safeId}`);
        this.botConfig = {
            ...opts.baseConfig,
            transport: 'official-im',
            platform: opts.platform,
            officialSatoriId: opts.satoriId,
            officialLabel: this.label,
            appId: opts.selfId,
            appSecret: '',
            settingsNs: this.settingsNs,
            cwd: chosenCwd,
            dataRoot: isolatedDataRoot,
            preset: owned
                ? ((opts.baseConfig.preset && opts.baseConfig.preset.trim()) || (opts.dispatch?.agentPreset && opts.dispatch.agentPreset.trim()) || undefined)
                : ((opts.dispatch?.agentPreset && opts.dispatch.agentPreset.trim()) || opts.baseConfig.preset),
            provider: owned
                ? ((opts.baseConfig.provider && opts.baseConfig.provider.trim()) || (opts.dispatch?.provider && opts.dispatch.provider.trim()) || undefined)
                : ((opts.dispatch?.provider && opts.dispatch.provider.trim()) || opts.baseConfig.provider),
            model: owned
                ? ((opts.baseConfig.model && opts.baseConfig.model.trim()) || (opts.dispatch?.model && opts.dispatch.model.trim()) || undefined)
                : ((opts.dispatch?.model && opts.dispatch.model.trim()) || opts.baseConfig.model),
            requireMention: owned
                ? (typeof opts.baseConfig.requireMention === 'boolean' ? opts.baseConfig.requireMention : (opts.requireMention ?? true))
                : (opts.requireMention ?? true),
            // ★ B1：一等账号遵从自己的设置页 outboundMode / webTurnSilent；环境变量寄生模式强制 adaptive 防继承 QQ silent
            outboundMode: owned ? (opts.baseConfig.outboundMode || 'adaptive') : 'adaptive',
            webTurnSilent: owned ? (opts.baseConfig.webTurnSilent === true) : false,
            streaming: false,
            c2cTypingNotify: false,
            c2cShowBotAvatar: false,
            groupAdmin: {
                ...(opts.baseConfig.groupAdmin ?? {
                    enabled: false,
                    owners: [],
                    manageGroup: '',
                    maxMuteMinutes: 60,
                    autoApprove: false,
                }),
                enabled: false,
                owners: [],
            },
        };
        // ★ B2 根治：官方通道独立主人集合（仅认官方 bot.owner + 显式 DSH_QQBOT_IM_OWNERS；空即全拒绝）
        this.officialOwners = new Set();
        if (opts.owner && opts.owner.trim())
            this.officialOwners.add(opts.owner.trim());
        const envOwners = String(env.DSH_QQBOT_IM_OWNERS ?? '').trim();
        if (envOwners) {
            for (const o of envOwners.split(/[,;\s]+/)) {
                const t = o.trim();
                if (t)
                    this.officialOwners.add(t);
            }
        }
        this.allowSendFileCmd = String(env.DSH_QQBOT_IM_ALLOW_SEND_FILE ?? '').trim() === '1';
        this.sender = createOfficialImSender({
            satoriId: this.satoriId,
            platform: this.platform,
            getIm: this.getIm,
            getFallbackBot: opts.getFallbackBot,
            logger: this.logger,
        });
        this.manager = new SessionManager(opts.ctx, opts.agents, this.botConfig, this.logger);
        this.manager.installChannelSender(this.sender);
        // ★ 注册到 channel-tools 全局桥 + 挂载群守则/通道工具钩子，确保 send_media / list_stickers 等工具
        //   能按当前飞书/官方 IM 会话精确路由到本实例的 sender 与 stickerDataDir，绝不串到 QQ 实例！
        try {
            setChannelBridge({ manager: this.manager, sender: this.sender });
        }
        catch { /* ignore */ }
        try {
            void this.manager
                .ensureGroupRules?.(undefined)?.catch?.(() => { });
        }
        catch { /* ignore */ }
        // ★ B3 + M5：注册到 session-registry 与 outbound owner（隔离数据根，确保 QQ 实例实时感知归属且出站桶确定）
        try {
            registerSessionManager(this.settingsNs, this.manager);
        }
        catch { /* ignore */ }
        try {
            registerOutboundOwner(dataRootOf(this.botConfig), this.sender);
        }
        catch { /* ignore */ }
        const outboundHandler = createOutboundHandler(this.manager, this.sender, this.botConfig, this.logger);
        const eventHost = rootOf(opts.ctx);
        const offEvent = eventHost.on?.('session/event', outboundHandler);
        if (typeof offEvent === 'function')
            this.disposers.push(offEvent);
        const bootLine = `[im-bridge] 运行时就绪: ${this.label} (${this.satoriId}) cwd=${chosenCwd || process.cwd()} preset=${this.botConfig.preset || '(default)'} outboundMode=${this.botConfig.outboundMode} dataRoot=${isolatedDataRoot}`;
        this.logger.info?.(bootLine);
        try {
            diagWrite('qqbot-boot-diag', bootLine);
        }
        catch { /* ignore */ }
    }
    /** 一等官方账号热更新：设置页保存可热改项后同步到运行中的 botConfig */
    syncLiveConfig(live) {
        if (this.disposed)
            return;
        if (typeof live.requireMention === 'boolean')
            this.botConfig.requireMention = live.requireMention;
        if (live.outboundMode)
            this.botConfig.outboundMode = live.outboundMode;
        if (typeof live.webTurnSilent === 'boolean')
            this.botConfig.webTurnSilent = live.webTurnSilent;
        if (live.groupPrompt !== undefined)
            this.botConfig.groupPrompt = live.groupPrompt;
        if (live.directPrompt !== undefined)
            this.botConfig.directPrompt = live.directPrompt;
        if (live.behavior)
            this.botConfig.behavior = live.behavior;
        if (live.sticker)
            this.botConfig.sticker = live.sticker;
        if (live.injectRules)
            this.botConfig.injectRules = live.injectRules;
        if (live.localModel)
            this.botConfig.localModel = live.localModel;
        if (live.schedule)
            this.botConfig.schedule = live.schedule;
        if (live.visibility)
            this.botConfig.visibility = live.visibility;
        if (typeof live.archiveOnNewSession === 'boolean')
            this.botConfig.archiveOnNewSession = live.archiveOnNewSession;
        if (typeof live.sessionIdleTimeoutMin === 'number')
            this.botConfig.sessionIdleTimeoutMin = live.sessionIdleTimeoutMin;
        if (typeof live.stripTimeHead === 'boolean')
            this.botConfig.stripTimeHead = live.stripTimeHead;
        if (typeof live.turnErrorMode === 'string')
            this.botConfig.turnErrorMode = live.turnErrorMode;
        if (typeof live.toolErrorMode === 'string')
            this.botConfig.toolErrorMode = live.toolErrorMode;
        if (live.access)
            this.botConfig.access = live.access;
    }
    /** 按账号访问策略校验入站消息（通用跨平台：私聊同时匹配 senderId 与 peerId，群聊匹配 peerId） */
    isAccessAllowed(env) {
        const acc = this.botConfig.access;
        if (!acc)
            return true;
        if (env.scope === 'c2c') {
            if (acc.c2cMode === 'disabled')
                return false;
            if (acc.c2cMode === 'allowlist') {
                const allow = Array.isArray(acc.c2cAllow) ? acc.c2cAllow.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
                return allow.includes(env.senderId) || allow.includes(env.peerId);
            }
            return true;
        }
        if (acc.groupMode === 'disabled')
            return false;
        if (acc.groupMode === 'allowlist') {
            const allow = Array.isArray(acc.groupAllow) ? acc.groupAllow.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
            return allow.includes(env.peerId);
        }
        return true;
    }
    /** 构建标准化的 ReplyTarget（附带官方 platformRef） */
    buildReplyTarget(env) {
        return {
            scope: env.scope,
            targetId: env.peerId,
            msgId: env.messageId || undefined,
            platformRef: env.platformRef,
        };
    }
    /** 入站消息幂等去重（防止 dsh-im 恢复重投或双路重复触发） */
    markSeen(messageKey) {
        if (!messageKey)
            return true;
        if (this.seenMessages.has(messageKey))
            return false;
        if (this.seenMessages.size >= MAX_SEEN_MSG_KEYS) {
            const oldest = this.seenMessages.values().next().value;
            if (oldest !== undefined)
                this.seenMessages.delete(oldest);
        }
        this.seenMessages.add(messageKey);
        return true;
    }
    unmarkSeen(messageKey) {
        if (messageKey)
            this.seenMessages.delete(messageKey);
    }
    /** 处理一条已认领机器人的入站信封（按会话串行化） */
    async handleEnvelope(env) {
        if (this.disposed)
            return { handled: false, reason: 'disposed' };
        // 防自身回声死循环（via === 'self' 或 sender.self === true）
        if (env.isSelfMessage) {
            return { handled: false, reason: 'self-echo' };
        }
        if (!this.markSeen(env.messageId)) {
            this.logger.debug?.(`[im-bridge] 跳过重复消息: ${env.messageId}`);
            return { handled: true, reason: 'duplicate' };
        }
        // 仅登记 chatKey/chatType，不提前污染 lastMessageKey（待通过门控后再刷新 lastMessageKey）
        this.sender.rememberInboundContext(env, { updateLastMessage: false });
        const peerKey = `${env.scope}:${env.peerId}`;
        const prev = this.peerChains.get(peerKey) ?? Promise.resolve();
        let result = { handled: true };
        let caughtError;
        const state = { committed: false };
        const next = prev
            .catch(() => { })
            .then(async () => {
            try {
                result = await this.processEnvelopeSerial(env, state);
            }
            catch (err) {
                // 仅在副作用动作尚未提交时撤回去重记账；动作已提交仅回执失败时绝不撤销去重，防重复执行
                if (!state.committed) {
                    this.unmarkSeen(env.messageId);
                }
                caughtError = err;
            }
        });
        this.peerChains.set(peerKey, next);
        try {
            await next;
        }
        finally {
            if (this.peerChains.get(peerKey) === next) {
                this.peerChains.delete(peerKey);
            }
        }
        if (caughtError !== undefined)
            throw caughtError;
        return result;
    }
    async processEnvelopeSerial(env, state) {
        if (this.disposed)
            return { handled: false, reason: 'disposed' };
        // 0. 账号访问策略检查（在台账、命令、模型派发之前执行；拒收时返回 handled 防官方分发器误接）
        if (!this.isAccessAllowed(env)) {
            this.logger.debug?.(`[im-bridge] 访问策略拒收 (${env.scope}:${env.peerId} sender=${env.senderId})`);
            return { handled: true, reason: 'access-denied' };
        }
        const replyTarget = this.buildReplyTarget(env);
        const sessionKey = this.manager.sessionKeyForPeer(env.scope, env.peerId);
        // 0b. 登记聊天台账（供 Dock 侧栏 / 定时任务对象选择器自动发现群与私聊）
        try {
            const dataDir = this.manager.stickerDataDir;
            const now = Date.now();
            const displayName = env.scope === 'group'
                ? (env.platformRef.chatName || env.senderName || undefined)
                : (env.senderName || env.platformRef.chatName || undefined);
            appendLedger(dataDir, {
                ts: now,
                scope: env.scope,
                id: env.peerId,
                ...(displayName ? { name: displayName } : {}),
            });
            if (env.scope === 'group' && env.senderId) {
                appendGroupMember(dataDir, {
                    ts: now,
                    gid: env.peerId,
                    mid: env.senderId,
                    ...(env.senderName ? { name: env.senderName } : {}),
                });
            }
        }
        catch { /* 台账写入失败不阻断入站 */ }
        // 1. 斜杠命令优先拦截（压过官方 im-session-commands，避免命中官方空会话）
        if (env.command && (env.scope === 'c2c' || env.wasMentioned || this.botConfig.requireMention === false)) {
            this.sender.rememberInboundContext(env, { updateLastMessage: true });
            const cmdHandled = await this.tryHandleCommand(env, replyTarget, sessionKey, state);
            if (cmdHandled)
                return { handled: true, reason: `command:${env.command.name}` };
        }
        // 2. 群聊 @ 门控：未 @ 且配置 requireMention 时不唤醒模型，也不覆盖 lastMessageKey
        if (env.scope === 'group' && this.botConfig.requireMention !== false && !env.wasMentioned) {
            this.logger.debug?.(`[im-bridge] 群聊未 @，静默拦截防官方双回 (${env.platformRef.chatKey})`);
            return { handled: true, reason: 'group-unmentioned' };
        }
        // 通过门控后再更新 lastMessageKey 与 referrer
        this.sender.rememberInboundContext(env, { updateLastMessage: true });
        // 3. 组装多模态内容块（正文 + 引用原文 + 官方入站图片）
        const peerKey = `${env.scope}:${env.peerId}`;
        const blocks = await this.buildUserBlocks(env, peerKey);
        if (blocks.length === 0)
            return { handled: true, reason: 'empty' };
        const userMsg = createUserMessage({
            content: blocks,
            source: { kind: 'user' },
        });
        // 4. 先检查是否已有忙回合：若正在运行，绝不经 getOrCreate 覆盖当前回合的 replyTarget！
        const existingRec = this.manager.findByPeer(env.scope, env.peerId);
        if (existingRec)
            healStuckTurn(existingRec);
        const rec = (existingRec && existingRec.turnDispatched === true)
            ? existingRec
            : await this.manager.getOrCreate(env.scope, env.peerId, env.senderId, replyTarget);
        if (rec !== existingRec)
            healStuckTurn(rec);
        // 4b. nothink 模式：不唤醒模型（不调 followup），仅在安全时机把消息静默 append 进会话上下文；
        //     若冷会话尚无 system/message 头部（skipSilentAppend）或 append 异常，把消息暂存入本会话待交付队列，
        //     仍返回 handled: true 阻断官方连接器抢答，等下次可写/正常唤醒时一并补交（不丢消息、不击穿静默）。
        if (this.botConfig.outboundMode === 'nothink') {
            const ag = rec.agent;
            const sess = ag?.session;
            rec.lastInboundAt = Date.now();
            let appendedOk = false;
            if (sess && typeof sess.append === 'function' && !skipSilentAppend(ag, this.logger, 'nothink')) {
                if (typeof ag?.whenIdle === 'function') {
                    try {
                        await Promise.race([ag.whenIdle(), new Promise((r) => setTimeout(r, 60_000))]);
                    }
                    catch { /* ignore */ }
                }
                if (!this.disposed && !skipSilentAppend(ag, this.logger, 'nothink')) {
                    try {
                        sess.append('user/message', userMsg, { surfaceOp: 'append' });
                        this.pendingSilentByPeer.delete(peerKey);
                        appendedOk = true;
                        state.committed = true;
                    }
                    catch (err) {
                        this.logger.warn?.(`[im-bridge][nothink] append 失败，已转入待交付暂存: ${err instanceof Error ? err.message : String(err)}`);
                    }
                }
            }
            if (!appendedOk) {
                this.enqueuePendingSilent(peerKey, env);
                state.committed = true;
                return { handled: true, reason: 'nothink-queued' };
            }
            return { handled: true, reason: 'nothink' };
        }
        // ★ M7：先判 busy 再决定是否改写回合归属与 replyTarget，绝不在忙回合中途篡改正在运行的发送者与引用目标！
        const busy = rec.turnDispatched === true;
        rec.lastInboundAt = Date.now();
        if (busy) {
            if (rec.turnOrigin !== 'qq')
                rec.interjectLifted = true;
            const busyMode = this.manager.effectiveBusySendMode(env.scope, env.peerId).mode;
            const ag = rec.agent;
            if (busyMode === 'interject' && typeof ag.steer === 'function') {
                ag.steer(userMsg);
                this.pendingSilentByPeer.delete(peerKey);
                state.committed = true;
                return { handled: true, reason: 'steered' };
            }
            if (busyMode === 'interject' && typeof ag.inject === 'function') {
                ag.inject(userMsg);
                this.pendingSilentByPeer.delete(peerKey);
                state.committed = true;
                return { handled: true, reason: 'injected' };
            }
            ag.followup(userMsg);
            this.pendingSilentByPeer.delete(peerKey);
            state.committed = true;
            return { handled: true, reason: 'queued-followup' };
        }
        // 空闲新开回合：绑定本回合目标与发送者，并完整复位跨回合残留权限标记
        rec.replyTarget = replyTarget;
        rec.turnOrigin = 'qq';
        rec.turnSenderId = env.senderId || undefined;
        rec.panelTurnAuthorized = false;
        rec.interjectLifted = false;
        rec.turnStartAt = Date.now();
        try {
            this.manager.clearWebDirectTurn(rec.sessionId);
        }
        catch { /* ignore */ }
        markTurnActive(rec);
        markTurnDispatched(rec);
        try {
            rec.agent.followup(userMsg);
            this.pendingSilentByPeer.delete(peerKey);
            state.committed = true;
        }
        catch (err) {
            clearTurnActive(rec);
            throw err;
        }
        return { handled: true, reason: 'dispatched' };
    }
    async tryHandleCommand(env, replyTarget, sessionKey, state) {
        const name = String(env.command?.name ?? '').trim().toLowerCase();
        const rawInput = String(env.command?.rawInput ?? '').trim();
        const pLabel = platformDisplayName(this.platform);
        if (name === 'help') {
            const msg = [
                `[${pLabel} · dsh-qqbot 接管模式（P0）]`,
                `- 机器人：${this.label} (${this.satoriId})`,
                `- 工作区：\`${this.botConfig.cwd || process.cwd()}\``,
                `- 当前会话独立键：\`${sessionKey}\``,
                `- 可用命令：`,
                `  · \`/help\` — 查看当前接管状态与命令`,
                `  · \`/status\` — 查看本聊天独立 DSH 会话状态`,
                `  · \`/new\` — 为当前聊天开启全新 DSH 会话（不影响其他群/私聊与官方会话）`,
                `  · \`/stop\` — 中止当前聊天正在运行的回复`,
                ...(this.allowSendFileCmd
                    ? [`  · \`/im-send-file <本机绝对路径>\` — 调试：经 \`file://\` 发送本机文件（仅主人）`]
                    : []),
            ].join('\n');
            await this.sender.sendMarkdown(replyTarget, msg);
            return true;
        }
        if (name === 'status') {
            const st = this.manager.getStatus(env.scope, env.peerId);
            const lines = [
                `[${pLabel} · 当前聊天会话状态]`,
                `- 接管来源：dsh-qqbot (${this.satoriId})`,
                `- 工作区：\`${this.botConfig.cwd || process.cwd()}\``,
                `- 会话键：\`${sessionKey}\``,
                `- 聊天：${env.scope === 'c2c' ? '私聊' : '群聊'} (${env.platformRef.chatKey})`,
                `- 状态：${st.active ? '活跃' : '未建档（发普通消息即可开启）'}`,
                ...(st.sessionId ? [`- Session ID：\`${st.sessionId}\``] : []),
                ...(st.provider || st.model ? [`- 模型：${st.provider ?? '(默认)'}/${st.model ?? '(默认)'}`] : []),
                ...(st.preset ? [`- 预设：${st.preset}`] : []),
                ...(typeof st.messageCount === 'number' ? [`- 历史事件数：${st.messageCount}`] : []),
            ];
            await this.sender.sendMarkdown(replyTarget, lines.join('\n'));
            return true;
        }
        if (name === 'new') {
            const outcome = await this.manager.startNewSession(env.scope, env.peerId, false, undefined, { replyTarget, senderId: env.senderId });
            if (outcome === 'failed') {
                await this.sender.sendMarkdown(replyTarget, `❌ 开启新会话失败：${this.manager.lastCreateError || '请稍后重试'}`);
                return true;
            }
            if (outcome === 'superseded') {
                await this.sender.sendMarkdown(replyTarget, '⚠️ 已有更新的会话重置请求正在执行，本次 `/new` 已被取代，请稍候查看 `/status`。');
                return true;
            }
            state.committed = true;
            const nextSid = this.manager.getActiveSessionId(env.scope, env.peerId) ?? '';
            await this.sender.sendMarkdown(replyTarget, `已为当前${pLabel}${env.scope === 'c2c' ? '私聊' : '群聊'}开启全新会话${nextSid ? `（\`${nextSid}\`）` : ''}。\n其他群/私聊与官方会话均不受影响。`);
            return true;
        }
        if (name === 'stop') {
            const rec = this.manager.getSessionRecord(env.scope, env.peerId);
            if (rec && (rec.turnActive || rec.turnDispatched)) {
                rec.agent.cancel({ kind: 'user' });
                state.committed = true;
                await this.sender.sendMarkdown(replyTarget, '已中止当前聊天正在进行的回合。');
            }
            else {
                await this.sender.sendMarkdown(replyTarget, '当前聊天没有正在进行的回合。');
            }
            return true;
        }
        if (name === 'im-send-file' || name === 'im-test-media') {
            // ★ B2（fail-closed）：必须同时满足 ① 显式开启调试开关 + ② 官方主人名单非空且命中当前发送者
            if (!this.allowSendFileCmd) {
                await this.sender.sendMarkdown(replyTarget, '⚠️ 本地文件调试命令默认关闭；如需测试请设环境变量 `DSH_QQBOT_IM_ALLOW_SEND_FILE=1` 与 `DSH_QQBOT_IM_OWNERS=<你的平台用户ID>`。');
                return true;
            }
            if (this.officialOwners.size === 0 || !this.officialOwners.has(env.senderId)) {
                await this.sender.sendMarkdown(replyTarget, '⚠️ 拒绝执行 `/im-send-file`：未配置可信主人或当前用户不在主人名单中（fail-closed）。');
                return true;
            }
            const targetPath = rawInput.replace(/^["']|["']$/g, '').trim();
            if (!targetPath || !isAbsolute(targetPath)) {
                await this.sender.sendMarkdown(replyTarget, '用法：`/im-send-file <本机绝对路径>`（例如 `D:\\path\\to\\test.png`）');
                return true;
            }
            if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
                await this.sender.sendMarkdown(replyTarget, `❌ 文件不存在或不是常规文件：\`${targetPath}\``);
                return true;
            }
            const kind = inferFileMediaKind(targetPath, this.platform);
            const sent = await this.sender.sendMedia(replyTarget, kind, { localPath: targetPath });
            state.committed = true;
            await this.sender.sendMarkdown(replyTarget, `✅ 已发送${kind === 'image' ? '图片' : '文件'}：\`${targetPath}\`${sent.id ? ` (id: \`${sent.id}\`)` : ''}`);
            return true;
        }
        return false;
    }
    enqueuePendingSilent(peerKey, env) {
        const who = env.senderName ? `${env.senderName}(${env.senderId})` : (env.senderId || '未知用户');
        const body = env.text
            || (env.media.length > 0 ? env.media.map((m, i) => `[附件#${i + 1} ${m.kind}${m.name ? ` ${m.name}` : ''}]`).join(' ') : '(空消息)');
        const line = `- ${who}: ${body.length > 500 ? `${body.slice(0, 500)}…` : body}`;
        if (!this.pendingSilentByPeer.has(peerKey) && this.pendingSilentByPeer.size >= MAX_PENDING_SILENT_PEERS) {
            const oldest = this.pendingSilentByPeer.keys().next().value;
            if (oldest !== undefined)
                this.pendingSilentByPeer.delete(oldest);
        }
        const list = this.pendingSilentByPeer.get(peerKey) ?? [];
        list.push(line);
        if (list.length > MAX_PENDING_SILENT_PER_PEER) {
            list.splice(0, list.length - MAX_PENDING_SILENT_PER_PEER);
        }
        this.pendingSilentByPeer.set(peerKey, list);
    }
    async buildUserBlocks(env, peerKey) {
        const pLabel = platformDisplayName(this.platform);
        const scopeLabel = env.scope === 'c2c' ? '私聊' : '群聊';
        const senderLabel = env.senderName ? `${env.senderName}(${env.senderId})` : (env.senderId || '未知用户');
        const chatTitle = env.platformRef.chatName ? ` · ${env.platformRef.chatName}` : '';
        const lines = [];
        const pendingSilent = peerKey ? this.pendingSilentByPeer.get(peerKey) : undefined;
        if (pendingSilent && pendingSilent.length > 0) {
            lines.push('[先前静默暂存消息（未唤醒期间）]', ...pendingSilent, '');
        }
        lines.push(`[${pLabel}${scopeLabel}${chatTitle} · 发送者: ${senderLabel}]`);
        if (env.quote) {
            const qWho = env.quote.senderName || env.quote.senderId || '历史消息';
            const qText = (env.quote.text ?? '').trim();
            if (qText) {
                lines.push(`[引用 ${qWho}: ${qText.length > 300 ? `${qText.slice(0, 300)}…` : qText}]`);
            }
            else if (env.quote.key) {
                lines.push(`[引用消息 ${env.quote.key}]`);
            }
        }
        // 尝试复用 dsh-im 的 format() 下载飞书图片（原生产出 ImageBlock，自动走飞书鉴权与 ctx.attachments）
        const extraBlocks = [];
        if (env.media.length > 0 && env.platformRef.via === 'dsh-im') {
            const im = this.getIm();
            const rawEv = env.raw;
            if (im && typeof im.format === 'function' && rawEv?.message) {
                try {
                    const formatted = await im.format([rawEv.message], { style: 'line', media: true });
                    extraBlocks.push(...extractFormatBlocks(formatted));
                }
                catch (err) {
                    this.logger.warn?.(`[im-bridge] ctx.im.format 下载媒体失败，已回退文本摘要: ${err instanceof Error ? err.message : String(err)}`);
                }
            }
        }
        if (env.text) {
            lines.push(env.text);
        }
        else if (env.media.length > 0) {
            lines.push('(发送了媒体附件)');
        }
        // 仅在未拿到真实多模态块时补充简洁附件描述（不暴露内部 `satori:...` 伪协议诱发模型误调工具）
        if (env.media.length > 0 && extraBlocks.length === 0) {
            const summary = env.media
                .map((m, i) => `[附件#${i + 1} ${m.kind}${m.name ? ` ${m.name}` : ''}]`)
                .join(' ');
            lines.push(summary);
        }
        return [{ type: 'text', text: lines.join('\n') }, ...extraBlocks];
    }
    async dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        try {
            removeChannelBridge(this.manager);
        }
        catch { /* ignore */ }
        try {
            unregisterOutboundOwner(this.sender);
        }
        catch { /* ignore */ }
        try {
            registerSessionManager(this.settingsNs, undefined);
        }
        catch { /* ignore */ }
        for (const off of this.disposers.splice(0)) {
            try {
                off();
            }
            catch { /* ignore */ }
        }
        try {
            await this.manager.disposeAll();
        }
        catch { /* ignore */ }
    }
}
//# sourceMappingURL=runner.js.map