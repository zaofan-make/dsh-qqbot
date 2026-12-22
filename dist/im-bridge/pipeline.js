import { existsSync, statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import { debounceLayer, injectSynthetic } from '../gateway/debounce.js';
import { computeWakeBusy } from '../gateway/middleware-setup.js';
import { buildCommandList } from '../commands/index.js';
import { loadExtensionCommands } from '../features/extension-store.js';
import { publishCommandCatalog } from '../features/panel-manager.js';
import { registerExtCommandReloader, registerExtInboundReloader } from '../features/ext-reload.js';
import { clearInboundWakeRunner, configureInboundWakeRunner, disposeInboundExtensions, loadInboundExtensions, runEarlyInboundExtensions, runInboundExtensions, runWakeExtensions, } from '../features/ext-inbound.js';
import { configureOutboundExtensions, installOutboundApi, reloadOutboundExtensions } from '../features/ext-outbound.js';
import { makeExtCaps } from '../features/ext-capabilities.js';
import { getHistoryStore, historyGroupKey } from '../features/history-store.js';
import { stickerActivityRecorder } from '../features/sticker-gate.js';
import { chatLedgerRecorder } from '../features/chat-ledger.js';
import { attributionLedger, historyRecorder } from '../middleware/attribution.js';
import { mediaHistoryBuffer } from '../middleware/media-history.js';
import { handleInbound } from '../transport/inbound.js';
import { stripLeadingMentions } from '../shared/mention-clean.js';
import { peerOfMessage } from '../shared/peer-key.js';
import { skipSilentAppend } from '../session/surface-guard.js';
import { materializeOfficialMedia } from './media.js';
import { getOfficialPlatformProfile, } from './types.js';
const MAX_PENDING_SILENT_PER_PEER = 20;
const MAX_PENDING_SILENT_PEERS = 200;
/** 非 QQ 平台跳过 QQ 专属指令（如腾讯指令面板 `/panel`） */
const QQ_ONLY_COMMANDS = new Set(['panel', '指令面板']);
function inferFileMediaKind(filePath, platform) {
    const ext = extname(filePath).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext))
        return 'image';
    if (['.mp4', '.mov', '.webm'].includes(ext))
        return 'video';
    if (['.opus', '.ogg', '.mp3', '.wav', '.m4a', '.silk'].includes(ext)) {
        const nativeExts = getOfficialPlatformProfile(platform).voiceNativeExts;
        if (nativeExts !== undefined) {
            return nativeExts.includes(ext) ? 'voice' : 'file';
        }
        return 'voice';
    }
    return 'file';
}
function runMiddlewareChain(mws, ctx) {
    let idx = -1;
    const step = async (i) => {
        if (i <= idx)
            return;
        idx = i;
        const fn = mws[i];
        if (!fn)
            return;
        await fn(ctx, () => step(i + 1));
    };
    return step(0);
}
export function createOfficialImPipeline(opts) {
    const { ctx: pluginCtx, config, manager, sender, logger, satoriId, platform, label, officialOwners, allowSendFileCmd, getIm, } = opts;
    const pLabel = getOfficialPlatformProfile(platform).displayName;
    const cleanupFns = [];
    const lastDispatchAt = new Map();
    /** 冷会话 nothink（尚无 system/message 头部导致 skipSilentAppend）的待交付暂存队列 */
    const pendingSilentByPeer = new Map();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cmdList = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cmdMap = new Map();
    const inboundExts = [];
    let initialized = false;
    let initPromise;
    let disposed = false;
    const enqueuePendingSilent = (peerKey, env) => {
        const who = env.senderName ? `${env.senderName}(${env.senderId})` : (env.senderId || '未知用户');
        const body = env.text
            || (env.media.length > 0 ? env.media.map((m, i) => `[附件#${i + 1} ${m.kind}${m.name ? ` ${m.name}` : ''}]`).join(' ') : '(空消息)');
        const line = `- ${who}: ${body.length > 500 ? `${body.slice(0, 500)}…` : body}`;
        if (!pendingSilentByPeer.has(peerKey) && pendingSilentByPeer.size >= MAX_PENDING_SILENT_PEERS) {
            const oldest = pendingSilentByPeer.keys().next().value;
            if (oldest !== undefined)
                pendingSilentByPeer.delete(oldest);
        }
        const list = pendingSilentByPeer.get(peerKey) ?? [];
        list.push(line);
        if (list.length > MAX_PENDING_SILENT_PER_PEER) {
            list.splice(0, list.length - MAX_PENDING_SILENT_PER_PEER);
        }
        pendingSilentByPeer.set(peerKey, list);
    };
    /** 原子取出本会话暂存队列（避免同防抖窗内多条消息重复拼入）；若未实际送达则由 restorePendingSilent 归还队头 */
    const takePendingSilent = (peerKey) => {
        const list = pendingSilentByPeer.get(peerKey);
        if (!list || list.length === 0)
            return [];
        const taken = list.splice(0, list.length);
        pendingSilentByPeer.delete(peerKey);
        return taken;
    };
    const restorePendingSilent = (peerKey, lines) => {
        if (!lines || lines.length === 0)
            return;
        if (!pendingSilentByPeer.has(peerKey) && pendingSilentByPeer.size >= MAX_PENDING_SILENT_PEERS) {
            const oldest = pendingSilentByPeer.keys().next().value;
            if (oldest !== undefined)
                pendingSilentByPeer.delete(oldest);
        }
        const cur = pendingSilentByPeer.get(peerKey) ?? [];
        const merged = [...lines, ...cur];
        if (merged.length > MAX_PENDING_SILENT_PER_PEER) {
            merged.splice(0, merged.length - MAX_PENDING_SILENT_PER_PEER);
        }
        pendingSilentByPeer.set(peerKey, merged);
    };
    const rebuildCommandTable = async () => {
        const dr = dataRootOf(config);
        const ext = await loadExtensionCommands(dr, logger);
        const rawBuiltin = buildCommandList({ manager, config, logger });
        const builtin = platform === 'qq'
            ? rawBuiltin
            : rawBuiltin.filter((c) => {
                const names = Array.isArray(c.name) ? c.name : [c.name];
                return !names.some((n) => QQ_ONLY_COMMANDS.has(String(n).toLowerCase()));
            });
        const all = [...builtin, ...ext];
        cmdList.length = 0;
        cmdList.push(...all);
        cmdMap.clear();
        for (const c of all) {
            const names = Array.isArray(c.name) ? c.name : [c.name];
            for (const n of names)
                cmdMap.set(String(n).toLowerCase(), c);
        }
        try {
            publishCommandCatalog(String(config.settingsNs ?? '').trim() || `im-${platform}`, builtin, ext);
        }
        catch { /* ignore */ }
        const names = Array.from(new Set(ext.flatMap((c) => (Array.isArray(c.name) ? c.name : [c.name])).map(String)));
        if (names.length > 0) {
            logger.info?.(`[im-bridge] 用户扩展命令已加载(${satoriId}): ${names.length} 个 → ${names.map((n) => '/' + n).join(', ')}`);
        }
        return { names };
    };
    const reloadInboundExtensions = async () => {
        const r = await loadInboundExtensions({ dataRoot: dataRootOf(config), logger });
        inboundExts.length = 0;
        inboundExts.push(...r.extensions);
        return r;
    };
    const knownCmdName = (content) => {
        const t = stripLeadingMentions(content);
        if (!t || !t.startsWith('/'))
            return null;
        const cleaned = t.replace(/<@!?[^>]+>\s*/g, '').trim();
        if (!cleaned.startsWith('/'))
            return null;
        const m = /^(\S+)/.exec(cleaned.slice(1));
        if (!m)
            return null;
        const rawName = String(m[1]).toLowerCase();
        // 兼容 Telegram `/cmd@bot_username` 格式：剥离 @bot 后缀再匹配命令表
        const name = rawName.replace(/@[^@\s]+$/, '');
        if (name === 'stop' || name === 'bot-stop' || name === 'im-send-file' || name === 'help' || name === 'status' || name === 'new') {
            return name;
        }
        return cmdMap.has(name) ? name : null;
    };
    const extRunOpts = (mCtx) => ({
        dataRoot: dataRootOf(config),
        owners: (config.groupAdmin?.owners ?? []).map(String),
        appId: config.appId,
        sender,
        replyTarget: mCtx?.replyTarget,
        appSecret: '',
        settingsNs: config.settingsNs,
        kernel: pluginCtx,
        resolveAgent: (c) => {
            try {
                const { scope, peerId } = peerOfMessage(c.message);
                if (!peerId)
                    return undefined;
                return manager.findByPeer(scope, peerId)?.agent;
            }
            catch {
                return undefined;
            }
        },
        switchPermissionPreset: async (preset) => {
            try {
                const { scope, peerId } = peerOfMessage(mCtx?.message);
                if (!peerId)
                    return { ok: false, msg: '拿不到会话坐标' };
                const sw = manager.switchPermissionPreset;
                if (typeof sw !== 'function')
                    return { ok: false, msg: 'manager 没有 switchPermissionPreset' };
                return await sw.call(manager, scope, peerId, String(preset ?? ''));
            }
            catch (e) {
                return { ok: false, msg: '切换异常: ' + (e instanceof Error ? e.message : String(e)) };
            }
        },
    });
    // 适配内置/扩展命令所需的 bot 最小外观（走 OfficialImSender）
    const botFacade = {
        sendText: async (target, text) => sender.sendMarkdown(target, text),
        sendMarkdown: async (target, text) => sender.sendMarkdown(target, text),
        sendMedia: async (target, kind, source) => sender.sendMedia(target, kind, source),
    };
    // 构建共享中间件实例（debounceLayer 在构建期只建一次，持有所属窗口与 timer）
    let clearDebouncePeer;
    const debounceMw = debounceLayer(config, manager, logger, lastDispatchAt, (fn) => cleanupFns.push(fn), (ctrl) => { clearDebouncePeer = ctrl.clearPeer; });
    const attributionMw = attributionLedger(config, logger);
    const historyRecMw = historyRecorder(config, logger);
    const mediaHistoryMw = mediaHistoryBuffer({
        limit: config.historyLimit,
        store: getHistoryStore(config.appId),
        recordOnSkip: true,
        groupKey: (c) => {
            const p = peerOfMessage(c.message);
            if (p.scope !== 'group' || !p.peerId)
                return undefined;
            return historyGroupKey(config.appId, p.peerId);
        },
        skipWhen: (c) => knownCmdName(c.message.content) !== null,
        appId: config.appId,
        stickerDir: stickerDirOf(config),
    });
    const activityMw = stickerActivityRecorder(stickerDirOf(config));
    const ledgerMw = chatLedgerRecorder(stickerDirOf(config));
    const init = async () => {
        if (initialized)
            return;
        if (initPromise)
            return initPromise;
        initPromise = (async () => {
            const dr = dataRootOf(config);
            // 挂到 globalThis 供 settings-host 面板热重载 & 扩展 UI 卡片静默注入复用（按隔离 dataRoot 互不串台）
            try {
                const g = globalThis;
                g.__qqbotReloaders ||= new Map();
                const reloaderFn = () => manager.reloadAllChannelTools();
                g.__qqbotReloaders.set(dr, reloaderFn);
                g.__qqbotManagers ||= new Map();
                g.__qqbotManagers.set(dr, manager);
                cleanupFns.push(() => {
                    if (g.__qqbotReloaders?.get(dr) === reloaderFn)
                        g.__qqbotReloaders.delete(dr);
                    if (g.__qqbotManagers?.get(dr) === manager)
                        g.__qqbotManagers.delete(dr);
                });
            }
            catch { /* ignore */ }
            try {
                await rebuildCommandTable();
                if (disposed)
                    return;
                registerExtCommandReloader(dr, rebuildCommandTable);
            }
            catch (err) {
                logger.warn?.(`[im-bridge] 命令表初始化失败(不影响主链): ${err instanceof Error ? err.message : String(err)}`);
            }
            if (disposed)
                return;
            try {
                await reloadInboundExtensions();
                if (disposed)
                    return;
                registerExtInboundReloader(dr, async () => {
                    const r = await reloadInboundExtensions();
                    return { count: r.total, names: r.extensions.map((e) => e.name) };
                });
                configureInboundWakeRunner(config, async (wake) => {
                    const busy = await computeWakeBusy(pluginCtx, manager, wake.scope, wake.peerId, logger);
                    return runWakeExtensions(inboundExts, { ...wake, busy }, logger);
                });
            }
            catch (err) {
                logger.warn?.(`[im-bridge] 入站扩展初始化失败(不影响主链): ${err instanceof Error ? err.message : String(err)}`);
            }
            if (disposed)
                return;
            try {
                configureOutboundExtensions({
                    dataRoot: dr,
                    logger,
                    owner: sender,
                    kernel: pluginCtx,
                    cwd: config.cwd,
                });
                installOutboundApi();
                const ro = await reloadOutboundExtensions(dr);
                if (disposed)
                    return;
                if (ro.total > 0) {
                    logger.info?.(`[im-bridge][ext-outbound] 启动装载 ${ro.total} 个出站扩展(${satoriId}): ${ro.extensions.map((e) => e.name).join(', ')}`);
                }
            }
            catch (err) {
                logger.warn?.(`[im-bridge][ext-outbound] 启动装载失败(不影响出站): ${err instanceof Error ? err.message : String(err)}`);
            }
            if (disposed)
                return;
            initialized = true;
        })();
        return initPromise;
    };
    const sendCmdResult = async (replyTarget, result) => {
        if (result === undefined || result === null)
            return;
        if (typeof result === 'string') {
            if (result)
                await sender.sendMarkdown(replyTarget, result);
            return;
        }
        if (typeof result === 'object') {
            const r = result;
            if (r.kind === 'text' && r.content)
                await sender.sendMarkdown(replyTarget, r.content);
        }
    };
    const dispatch = async (env, state) => {
        if (disposed)
            return { handled: false, reason: 'disposed' };
        await init();
        if (disposed)
            return { handled: false, reason: 'disposed' };
        const replyTarget = {
            scope: env.scope,
            targetId: env.peerId,
            msgId: env.messageId || undefined,
            platformRef: env.platformRef,
        };
        const peerKey = `${env.scope}:${env.peerId}`;
        const sessionKey = manager.sessionKeyForPeer(env.scope, env.peerId);
        // 1. 本地落盘官方 IM 入站媒体（图片 → StickerStore / 受控附件 + image-path-cache；文件 → downloadedFiles）
        //    未 @ 群聊且将被 @ 门控拦截时，提前跳过大文件/非必要媒体拉取（若后续 onInbound 扩展 forceWake 再惰性补拉）
        const isUnmentionedGroup = env.scope === 'group' && config.requireMention !== false && !env.wasMentioned;
        const needPreGateImage = Boolean(config.sticker?.collectEnabled || config.imageAggregate?.enabled);
        const skippedNonImagePreGate = isUnmentionedGroup;
        const skippedImagePreGate = isUnmentionedGroup && !needPreGateImage;
        const { attachments, downloadedFiles } = await materializeOfficialMedia(env, getIm(), config, logger, {
            skipNonImageDownload: skippedNonImagePreGate,
            skipImageDownload: skippedImagePreGate,
        });
        if (disposed)
            return { handled: false, reason: 'disposed' };
        const inboundResult = { dispatched: false };
        let outcome = { handled: true, reason: 'dispatched' };
        let stopReason;
        const origStrippedText = stripLeadingMentions(env.text);
        const mCtx = {
            message: {
                rawEventType: env.scope === 'group'
                    ? (env.wasMentioned ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE')
                    : 'C2C_MESSAGE_CREATE',
                kind: env.scope,
                peerId: env.peerId,
                chatName: env.platformRef.chatName,
                groupOpenid: env.scope === 'group' ? env.peerId : undefined,
                senderId: env.senderId,
                senderName: env.senderName,
                content: env.text,
                messageId: env.messageId,
                timestamp: new Date(env.timestamp || Date.now()).toISOString(),
                attachments: attachments.length > 0 ? attachments : undefined,
                wasMentioned: env.wasMentioned,
                platformRef: env.platformRef,
                raw: env.raw,
            },
            replyTarget,
            bot: botFacade,
            log: logger,
            receivedAt: Date.now(),
            state: {
                // 从 Step 1 就初始化 mention，确保 onInbound 扩展（Step 3）与 mediaHistoryMw（Step 4）都能准确读到 @ 状态
                mention: { wasMentioned: env.wasMentioned },
                ...(env.quote ? {
                    quote: {
                        refKey: env.quote.key,
                        text: env.quote.text,
                        senderId: env.quote.senderId,
                        senderName: env.quote.senderName,
                    },
                } : {}),
                ...(downloadedFiles.length > 0 ? { downloadedFiles } : {}),
                qqInboundResult: inboundResult,
            },
            stopped: false,
            stop(reason) {
                mCtx.stopped = true;
                stopReason = reason;
            },
        };
        const chain = [
            // 1-2. 归属回填 + 消息历史台账 + 分段台账
            attributionMw,
            historyRecMw,
            // 3. 入站扩展早挂点（onInbound：annihilate / rewrite / forceWake / silentOnly）
            async (c, next) => {
                let calledNext = false;
                await runEarlyInboundExtensions(inboundExts, c, async () => {
                    calledNext = true;
                    await next();
                }, logger, extRunOpts(c));
                if (!calledNext) {
                    outcome = { handled: true, reason: 'ext-early-stopped' };
                }
            },
            // 4. 群历史缓冲（含媒体折叠与 @ 标注）
            mediaHistoryMw,
            // 5. 表情包活性闸门 + Dock 聊天台账
            activityMw,
            ledgerMw,
            // 6. 官方 IM 群聊 @ 门控（保留 forceWake 豁免；过门控后才刷新 lastMessageKey）
            async (c, next) => {
                const st = c.state;
                if (!st.mention)
                    st.mention = { wasMentioned: env.wasMentioned };
                const forceWake = st.qqInboundForceWake === true;
                if (env.scope === 'group' && config.requireMention !== false && !forceWake && !env.wasMentioned) {
                    outcome = { handled: true, reason: 'group-unmentioned' };
                    return;
                }
                // 若此前因未 @ 跳过了媒体下载、但被 onInbound 扩展 forceWake 放行，此处惰性补拉完整媒体
                if (forceWake && (skippedNonImagePreGate || skippedImagePreGate) && env.media.length > 0) {
                    const lazyMedia = await materializeOfficialMedia(env, getIm(), config, logger, {
                        skipImageDownload: !skippedImagePreGate,
                        skipNonImageDownload: !skippedNonImagePreGate,
                    });
                    if (disposed) {
                        outcome = { handled: false, reason: 'disposed' };
                        return;
                    }
                    if (lazyMedia.attachments.length > 0) {
                        const prevAtts = Array.isArray(c.message.attachments)
                            ? c.message.attachments
                            : [];
                        const prevByUrl = new Map(prevAtts.filter((a) => a?.url).map((a) => [a.url, a]));
                        c.message.attachments = lazyMedia.attachments.map((la) => {
                            const prev = la.url ? prevByUrl.get(la.url) : undefined;
                            return (la.size === 0 && prev && (prev.size ?? 0) > 0) ? prev : la;
                        });
                    }
                    if (lazyMedia.downloadedFiles.length > 0) {
                        const curDl = Array.isArray(st.downloadedFiles) ? st.downloadedFiles : [];
                        st.downloadedFiles = [...curDl, ...lazyMedia.downloadedFiles];
                    }
                }
                sender.rememberInboundContext(env, { updateLastMessage: true });
                await next();
            },
            // 7. 入站扩展晚挂点（onDecide）
            async (c, next) => {
                let calledNext = false;
                await runInboundExtensions(inboundExts, c, async () => {
                    calledNext = true;
                    await next();
                }, logger, extRunOpts(c));
                if (!calledNext) {
                    outcome = { handled: true, reason: 'ext-decide-stopped' };
                }
            },
            // 8. 延迟防抖聚合 + 忙回合排队/插话 + nothink 路由
            async (c, next) => {
                const outMode = config.outboundMode || 'adaptive';
                const content0 = stripLeadingMentions(String(c.message.content ?? ''));
                const isCmd = content0.startsWith('/');
                // 若处于 nothink 且非斜杠命令：先确保不因冷会话/缺 append 能力而退回 followup 唤醒模型！
                //   - 若会话具备 append 能力且已写受保护 system/message 头 → 取出冷转热暂存前缀后交 debounceMw → handleInbound 静默 append；
                //   - 否则（冷会话或 append 失败）→ 保留原暂存并将本条也入队，返回 handled: true 阻断官方连接器抢答。
                if (outMode === 'nothink' && !isCmd) {
                    const rec = manager.findByPeer(env.scope, env.peerId)
                        ?? await manager.getOrCreate(env.scope, env.peerId, env.senderId, replyTarget);
                    const ag = rec.agent;
                    const canAppend = typeof ag?.session?.append === 'function' && !skipSilentAppend(ag, logger, 'nothink');
                    if (!canAppend) {
                        enqueuePendingSilent(peerKey, env);
                        state.committed = true;
                        outcome = { handled: true, reason: 'nothink-queued' };
                        return;
                    }
                    const takenSilent = takePendingSilent(peerKey);
                    if (takenSilent.length > 0) {
                        const curTxt = String(c.message.content ?? '');
                        const prefix = ['[先前静默暂存消息（未唤醒期间）]', ...takenSilent].join('\n');
                        c.message.content = curTxt ? `${prefix}\n\n${curTxt}` : prefix;
                    }
                    await debounceMw(c, next);
                    if (inboundResult.reason === 'nothink') {
                        state.committed = true;
                        outcome = { handled: true, reason: 'nothink' };
                    }
                    else {
                        restorePendingSilent(peerKey, takenSilent);
                        enqueuePendingSilent(peerKey, env);
                        state.committed = true;
                        outcome = { handled: true, reason: 'nothink-queued' };
                    }
                    return;
                }
                // 正常模式：若本会话有冷会话 nothink 期间暂存的未写入摘要，原子取出拼在正文前一起带入上下文；
                // 仅在实际送达 handleInbound（dispatched / nothink / silent-only）后才算消费，若被冷却/低分门控拦截则归还队头！
                const takenSilent = !isCmd ? takePendingSilent(peerKey) : [];
                let restoredSilent = false;
                const restoreTakenSilent = () => {
                    if (restoredSilent || takenSilent.length === 0)
                        return;
                    restoredSilent = true;
                    restorePendingSilent(peerKey, takenSilent);
                };
                if (takenSilent.length > 0) {
                    const curTxt = String(c.message.content ?? '');
                    const prefix = ['[先前静默暂存消息（未唤醒期间）]', ...takenSilent].join('\n');
                    c.message.content = curTxt ? `${prefix}\n\n${curTxt}` : prefix;
                    c.state.qqOnPendingSilentRestore = restoreTakenSilent;
                }
                let passedThrough = false;
                await debounceMw(c, async () => {
                    passedThrough = true;
                    await next();
                });
                if (!passedThrough) {
                    // 已被 debounce 收入窗口（延迟聚合派发；若 flush 后被门控拒收会通过 qqOnPendingSilentRestore 归还暂存）
                    state.committed = true;
                    outcome = { handled: true, reason: 'debounced' };
                }
                else if (takenSilent.length > 0
                    && !(inboundResult.dispatched || inboundResult.reason === 'nothink' || inboundResult.reason === 'silent-only')) {
                    restoreTakenSilent();
                }
            },
            // 9. 统一斜杠命令分发（优先于群冷却；内置 + 扩展命令全通，跳过 QQ 专属 /panel）
            async (c, next) => {
                const rawText = stripLeadingMentions(String(c.message.content ?? ''));
                const cleaned = rawText.replace(/<@!?[^>]+>\s*/g, '').trim();
                const wasRewritten = rawText !== origStrippedText;
                const cmdNameFromEnv = !wasRewritten && env.command?.name ? String(env.command.name).trim().toLowerCase() : '';
                const match = cleaned.startsWith('/') ? /^(\S+)(?:\s+([\s\S]*))?$/.exec(cleaned.slice(1)) : null;
                const rawName = (match ? String(match[1]).toLowerCase() : '') || cmdNameFromEnv;
                // 兼容 Telegram `/cmd@bot_username` 格式
                const name = rawName.replace(/@[^@\s]+$/, '');
                const rawInput = (match ? String(match[2] ?? '').trim() : '')
                    || (!wasRewritten ? String(env.command?.rawInput ?? '').trim() : '');
                if (!name) {
                    await next();
                    return;
                }
                // 9a. /help：展示官方 IM 接管信息 + 全部可用命令
                if (name === 'help') {
                    const extNames = cmdList
                        .filter((x) => Boolean(x.__file))
                        .map((x) => (Array.isArray(x.name) ? x.name[0] : x.name));
                    const msg = [
                        `[${pLabel} · dsh-qqbot 接管模式（P1）]`,
                        `- 机器人：${label} (${satoriId})`,
                        `- 工作区：\`${config.cwd || process.cwd()}\``,
                        `- 当前会话独立键：\`${sessionKey}\``,
                        `- 常用命令：\`/help\` \`/status\` \`/new\` \`/stop\` \`/model\` \`/outmode\` \`/preset\` \`/presets\` \`/perm\` \`/me\` \`/bot-ping\` \`/tools-reload\``,
                        ...(extNames.length > 0 ? [`- 扩展命令：${extNames.map((n) => `\`/${n}\``).join(' ')}`] : []),
                        ...(allowSendFileCmd
                            ? [`- 调试命令：\`/im-send-file <本机绝对路径>\`（仅主人）`]
                            : []),
                    ].join('\n');
                    await sender.sendMarkdown(replyTarget, msg);
                    state.committed = true;
                    outcome = { handled: true, reason: 'command:help' };
                    return;
                }
                // 9b. /status：显示当前平台独立会话状态
                if (name === 'status') {
                    const st = manager.getStatus(env.scope, env.peerId);
                    const lines = [
                        `[${pLabel} · 当前聊天会话状态]`,
                        `- 接管来源：dsh-qqbot (${satoriId})`,
                        `- 工作区：\`${config.cwd || process.cwd()}\``,
                        `- 会话键：\`${sessionKey}\``,
                        `- 聊天：${env.scope === 'c2c' ? '私聊' : '群聊'} (${env.platformRef.chatKey})`,
                        `- 状态：${st.active ? '活跃' : '未建档（发普通消息即可开启）'}`,
                        ...(st.sessionId ? [`- Session ID：\`${st.sessionId}\``] : []),
                        ...(st.provider || st.model ? [`- 模型：${st.provider ?? '(默认)'}/${st.model ?? '(默认)'}`] : []),
                        ...(st.preset ? [`- 预设：${st.preset}`] : []),
                        ...(typeof st.messageCount === 'number' ? [`- 历史事件数：${st.messageCount}`] : []),
                    ];
                    await sender.sendMarkdown(replyTarget, lines.join('\n'));
                    state.committed = true;
                    outcome = { handled: true, reason: 'command:status' };
                    return;
                }
                // 9c. /new（无参）：为当前聊天开新会话，并清理冷会话暂存队列
                if (name === 'new' && !rawInput) {
                    const newOut = await manager.startNewSession(env.scope, env.peerId, false, undefined, { replyTarget, senderId: env.senderId });
                    if (newOut === 'failed') {
                        await sender.sendMarkdown(replyTarget, `❌ 开启新会话失败：${manager.lastCreateError || '请稍后重试'}`);
                        outcome = { handled: true, reason: 'command:new-failed' };
                        return;
                    }
                    if (newOut === 'superseded') {
                        await sender.sendMarkdown(replyTarget, '⚠️ 已有更新的会话重置请求正在执行，本次 `/new` 已被取代，请稍候查看 `/status`。');
                        outcome = { handled: true, reason: 'command:new-superseded' };
                        return;
                    }
                    pendingSilentByPeer.delete(peerKey);
                    clearDebouncePeer?.(peerKey);
                    state.committed = true;
                    const nextSid = manager.getActiveSessionId(env.scope, env.peerId) ?? '';
                    await sender.sendMarkdown(replyTarget, `已为当前${pLabel}${env.scope === 'c2c' ? '私聊' : '群聊'}开启全新会话${nextSid ? `（\`${nextSid}\`）` : ''}。\n其他群/私聊与官方会话均不受影响。`);
                    outcome = { handled: true, reason: 'command:new' };
                    return;
                }
                // 9d. /stop / /bot-stop：中止当前生成回合（仅当回合活跃/在途时才调 cancel）
                if (name === 'stop' || name === 'bot-stop') {
                    const rec = manager.findByPeer(env.scope, env.peerId);
                    if (rec && (rec.turnActive === true || rec.turnDispatched === true) && rec.agent && typeof rec.agent.cancel === 'function') {
                        rec.agent.cancel({ kind: 'user' });
                        state.committed = true;
                        await sender.sendMarkdown(replyTarget, '已停止当前回复。');
                    }
                    else {
                        await sender.sendMarkdown(replyTarget, '当前没有正在进行的回复。');
                    }
                    outcome = { handled: true, reason: 'command:stop' };
                    return;
                }
                // 9e. /im-send-file：调试本机发文件（严格 fail-closed：需环境变量开关 + 官方主人白名单非空命中）
                if (name === 'im-send-file') {
                    if (!allowSendFileCmd) {
                        await sender.sendMarkdown(replyTarget, '⚠️ `/im-send-file` 默认关闭（安全限制）。如需本地调试，请设置 `DSH_QQBOT_IM_ALLOW_SEND_FILE=1` 并确保官方机器人已配置主人。');
                        outcome = { handled: true, reason: 'command:im-send-file-disabled' };
                        return;
                    }
                    if (officialOwners.size === 0 || !officialOwners.has(env.senderId)) {
                        await sender.sendMarkdown(replyTarget, '⚠️ 拒绝执行 `/im-send-file`：未配置可信主人或当前用户不在主人名单中（fail-closed）。');
                        outcome = { handled: true, reason: 'command:im-send-file-denied' };
                        return;
                    }
                    const targetPath = rawInput.replace(/^["']|["']$/g, '').trim();
                    if (!targetPath || !isAbsolute(targetPath)) {
                        await sender.sendMarkdown(replyTarget, '用法：`/im-send-file <本机绝对路径>`（例如 `D:\\path\\to\\test.png`）');
                        outcome = { handled: true, reason: 'command:im-send-file-usage' };
                        return;
                    }
                    if (!existsSync(targetPath) || !statSync(targetPath).isFile()) {
                        await sender.sendMarkdown(replyTarget, `❌ 文件不存在或不是常规文件：\`${targetPath}\``);
                        outcome = { handled: true, reason: 'command:im-send-file-missing' };
                        return;
                    }
                    const kind = inferFileMediaKind(targetPath, platform);
                    const sent = await sender.sendMedia(replyTarget, kind, { localPath: targetPath });
                    state.committed = true;
                    await sender.sendMarkdown(replyTarget, `✅ 已发送${kind === 'image' ? '图片' : '文件'}：\`${targetPath}\`${sent.id ? ` (id: \`${sent.id}\`)` : ''}`);
                    outcome = { handled: true, reason: 'command:im-send-file' };
                    return;
                }
                // 9f. 其余内置命令（/model /outmode /preset /presets /perm /me /ping /version /tools-reload /inject /reset /new <preset>）与用户扩展命令
                const cmd = cmdMap.get(name);
                if (!cmd) {
                    await next();
                    return;
                }
                // 权限校验（与 middleware-setup.ts 同口径）
                const authFn = cmd.authorized;
                if (typeof authFn === 'function') {
                    let auth = true;
                    try {
                        auth = authFn(c);
                    }
                    catch {
                        auth = false;
                    }
                    if (auth !== true) {
                        const authMsg = typeof auth === 'string' ? auth : '⚠️ 无权限执行此命令';
                        await sender.sendMarkdown(replyTarget, authMsg);
                        outcome = { handled: true, reason: `command:unauthorized:${name}` };
                        return;
                    }
                }
                const parsed = { name, args: rawInput ? rawInput.split(/\s+/) : [], raw: rawInput };
                c.state.command = parsed;
                const owners = Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin.owners.map(String) : [];
                const rec = manager.findByPeer(env.scope, env.peerId);
                let capsForCmd;
                try {
                    capsForCmd = makeExtCaps({
                        dataRoot: dataRootOf(config),
                        logger,
                        settingsNs: config.settingsNs,
                        wakeTo: (sc2, pid2, text2) => manager.injectToPeer(sc2, pid2, text2, 'user'),
                        appId: config.appId,
                        appSecret: '',
                        owners,
                        sender: sender,
                        replyTarget,
                        agent: rec?.agent,
                        peerSessionId: manager.sessionIdFor(env.scope, env.peerId),
                        scope: env.scope,
                        peerId: env.peerId,
                        actorOpenid: env.senderId,
                        selfName: name,
                        kind: 'commands',
                        kernel: pluginCtx,
                    });
                }
                catch {
                    capsForCmd = undefined;
                }
                const handlerArg = {
                    ...c,
                    command: parsed,
                    args: rawInput,
                    rawArgs: rawInput,
                    user: {
                        openid: env.senderId || undefined,
                        name: env.senderName,
                        isOwner: Boolean(env.senderId && owners.includes(env.senderId)),
                    },
                    peer: { scope: env.scope, peerId: env.peerId },
                    senderOpenid: env.senderId || undefined,
                    userOpenid: env.senderId || undefined,
                    openid: env.senderId || undefined,
                    owners,
                };
                try {
                    const cmdFile = cmd.__file;
                    if (cmdFile) {
                        const { readExtConfig } = await import('../features/ext-config.js');
                        handlerArg.config = {
                            ...readExtConfig(dataRootOf(config), cmdFile),
                            appId: config.appId,
                            owners,
                        };
                        handlerArg.__file = cmdFile;
                    }
                }
                catch {
                    handlerArg.config = {};
                }
                if (capsForCmd) {
                    for (const [k, v] of Object.entries(capsForCmd)) {
                        if (v === undefined)
                            continue;
                        if (!(k in handlerArg) || handlerArg[k] === undefined)
                            handlerArg[k] = v;
                    }
                    handlerArg.caps = capsForCmd;
                }
                const prevSid = manager.getActiveSessionId(env.scope, env.peerId);
                try {
                    const result = await cmd.handler(handlerArg);
                    state.committed = true;
                    const nextSid = manager.getActiveSessionId(env.scope, env.peerId);
                    const isResetCmd = name === 'new' || name === 'bot-new' || name === 'reset' || name === 'bot-reset' || name === 'bot-clear';
                    if (isResetCmd) {
                        const resText = typeof result === 'string'
                            ? result
                            : (typeof result === 'object' && result !== null && typeof result.content === 'string'
                                ? result.content
                                : '');
                        const looksFailed = /失败|错误|无权限|无法|拒绝/.test(resText);
                        if (nextSid !== prevSid || !looksFailed) {
                            pendingSilentByPeer.delete(peerKey);
                            clearDebouncePeer?.(peerKey);
                        }
                    }
                    try {
                        const wk = result?.wake;
                        const wText = typeof wk?.content === 'string' ? wk.content.trim() : '';
                        if (wText) {
                            injectSynthetic(env.scope, env.peerId, wText, { senderName: wk?.senderName }, manager);
                        }
                    }
                    catch { /* ignore */ }
                    await sendCmdResult(replyTarget, result);
                }
                catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    logger.error?.(`[im-bridge] command "${name}" threw: ${msg}`);
                    try {
                        await sender.sendMarkdown(replyTarget, `命令出错: ${msg}`);
                    }
                    catch { /* ignore */ }
                }
                outcome = { handled: true, reason: `command:${name}` };
            },
            // 10. 冷却调度（群聊 freeIntervalSec/mentionIntervalSec + 私聊 directIntervalSec；带未回复自动回滚 qqCooldownRollback）
            async (c, next) => {
                const st = c.state;
                if (st.qqInboundForceWake === true) {
                    await next();
                    return;
                }
                if (env.scope === 'c2c') {
                    const directSec = Number(config.behavior.directIntervalSec ?? 0);
                    if (!(directSec > 0)) {
                        await next();
                        return;
                    }
                    const c2cKey = `c2c:${env.peerId}`;
                    const now = Date.now();
                    const prev = lastDispatchAt.get(c2cKey);
                    if (now - (prev ?? 0) < directSec * 1000) {
                        outcome = { handled: true, reason: 'c2c-cooldown' };
                        return;
                    }
                    lastDispatchAt.set(c2cKey, now);
                    st.qqCooldownRollback = {
                        prev,
                        restore: () => {
                            if (prev === undefined)
                                lastDispatchAt.delete(c2cKey);
                            else
                                lastDispatchAt.set(c2cKey, prev);
                        },
                    };
                    await next();
                    return;
                }
                const { freeIntervalSec, mentionIntervalSec } = config.behavior;
                const wasMentioned = st.mention?.wasMentioned === true;
                const intervalSec = wasMentioned ? mentionIntervalSec : freeIntervalSec;
                if (!(intervalSec > 0)) {
                    await next();
                    return;
                }
                const now = Date.now();
                const prev = lastDispatchAt.get(env.peerId);
                const last = prev ?? 0;
                if (now - last < intervalSec * 1000) {
                    outcome = { handled: true, reason: 'group-cooldown' };
                    return;
                }
                lastDispatchAt.set(env.peerId, now);
                st.qqCooldownRollback = {
                    prev,
                    restore: () => {
                        if (prev === undefined)
                            lastDispatchAt.delete(env.peerId);
                        else
                            lastDispatchAt.set(env.peerId, prev);
                    },
                };
                if (!wasMentioned)
                    st.batchDispatch = true;
                await next();
            },
            // 11. 最终入站处理器：与 QQ 共享 handleInbound（价值评分 / 熟识度好感度 / 小传 / 提醒 / 图片聚合 / 无上下文 / onWake）
            async (c) => {
                if (mCtx.stopped) {
                    outcome = { handled: true, reason: stopReason || 'stopped' };
                    return;
                }
                await handleInbound(c.message, manager, config, logger, c.state);
                state.committed = true;
                outcome = { handled: true, reason: inboundResult.reason || 'dispatched' };
            },
        ];
        await runMiddlewareChain(chain, mCtx);
        return outcome;
    };
    return {
        init,
        dispatch,
        clearPendingSilent: (peerKey) => {
            pendingSilentByPeer.delete(peerKey);
        },
        dispose: () => {
            if (disposed)
                return;
            disposed = true;
            const dr = dataRootOf(config);
            try {
                registerExtCommandReloader(dr, undefined);
            }
            catch { /* ignore */ }
            try {
                registerExtInboundReloader(dr, undefined);
            }
            catch { /* ignore */ }
            try {
                clearInboundWakeRunner(config);
            }
            catch { /* ignore */ }
            try {
                void disposeInboundExtensions(logger, dr).catch(() => { });
            }
            catch { /* ignore */ }
            for (const fn of cleanupFns.splice(0)) {
                try {
                    fn();
                }
                catch { /* ignore */ }
            }
            lastDispatchAt.clear();
            pendingSilentByPeer.clear();
        },
    };
}
//# sourceMappingURL=pipeline.js.map