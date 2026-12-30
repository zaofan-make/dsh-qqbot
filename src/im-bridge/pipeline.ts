/**
 * 官方 IM 共享入站业务管线（P1 · 平台无关：飞书 / Telegram / Discord / Slack / 钉钉 / 企业微信等通用）
 *
 * 将官方 IM 信封桥接到本插件既有的成熟业务中间件栈，做到与 QQ 自研通道能力对齐且零重复造轮子：
 *   1. `materializeOfficialMedia`：借 `ctx.im.media.readFile` 落盘图片（进 StickerStore 或受控附件目录 + `image-path-cache`）与非图片文件（`downloadedFiles`）
 *   2. `attributionLedger` + `historyRecorder`：引用归属回填 + 消息历史台账 + 分段台账
 *   3. `runEarlyInboundExtensions`（`onInbound` 早挂点：annihilate / rewrite / forceWake / silentOnly）
 *   4. `mediaHistoryBuffer`：按机器人隔离的群历史缓冲（含媒体折叠与 @ 标注）
 *   5. `stickerActivityRecorder` + `chatLedgerRecorder`：表情包活性闸门 + Dock 聊天台账
 *   6. 官方 IM `@` 门控（`requireMention` + `forceWake` 豁免）
 *   7. `runInboundExtensions`（`onDecide` 晚挂点）
 *   8. `debounceLayer`：连发防抖聚合 + 忙回合 `queue`/`interject` + `injectSynthetic` + `nothink`
 *   9. 统一斜杠命令层（`/im-send-file` / `/stop` / `/new` / `/status` / `/help` + 全部内置命令 + 用户扩展命令，按平台屏蔽 QQ 专属 `/panel`）
 *  10. 群冷却调度（`freeIntervalSec` / `mentionIntervalSec` + 未回复自动回滚 `qqCooldownRollback`）
 *  11. `handleInbound`：本地小模型价值评分、好感度/熟识度、群友小传、自定义提醒、图片聚合、无上下文分段压缩、`onWake` 唤醒钩子！
 */
import type { Context } from '@deepseek-ai/cordis';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { existsSync, statSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import type { ImQQBotConfig } from '../config.js';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import { getCommandReceiptStore } from '../commands/command-receipts.js';
import { debounceLayer, injectSynthetic, reserveCooldownSlot } from '../gateway/debounce.js';
import { computeWakeBusy } from '../gateway/middleware-setup.js';
import type { SessionManager } from '../session/index.js';
import type { Logger, ReplyTarget } from '../types.js';
import { parseApprovalCommand, type QqApprovalController } from '../features/qq-approval.js';
import type { QqUserQuestionsController } from '../features/qq-user-questions.js';
import { buildCommandList } from '../commands/index.js';
import { loadExtensionCommands } from '../features/extension-store.js';
import { publishCommandCatalog } from '../features/panel-manager.js';
import { registerExtCommandReloader, registerExtInboundReloader, type ExtCommandReloadResult } from '../features/ext-reload.js';
import {
  clearInboundWakeRunner,
  configureInboundWakeRunner,
  disposeInboundExtensions,
  loadInboundExtensions,
  runEarlyInboundExtensions,
  runInboundExtensions,
  runWakeExtensions,
  type ExtRunOptions,
  type InboundExtension,
  type InboundLoadResult,
} from '../features/ext-inbound.js';
import { configureOutboundExtensions, installOutboundApi, reloadOutboundExtensions } from '../features/ext-outbound.js';
import { makeExtCaps } from '../features/ext-capabilities.js';
import { getHistoryStore, historyGroupKey } from '../features/history-store.js';
import { stickerActivityRecorder } from '../features/sticker-gate.js';
import { chatLedgerRecorder } from '../features/chat-ledger.js';
import { attributionLedger, historyRecorder } from '../middleware/attribution.js';
import { mediaHistoryBuffer } from '../middleware/media-history.js';
import { handleInbound } from '../transport/inbound.js';
import { extractSlashCommandTextForSelf, stripLeadingMentions } from '../shared/mention-clean.js';
import { peerOfMessage } from '../shared/peer-key.js';
import {
  clearPendingSilent as clearSharedPendingSilent,
  clearPendingSilentByRoot,
  enqueuePendingSilent as enqueueSharedPendingSilent,
  formatPendingSilentLine,
} from '../features/pending-silent.js';
import { canReadOfficialMedia, materializeOfficialMedia } from './media.js';
import { extractChatIdFromKey } from './envelope.js';
import { createOfficialNameResolver } from './name-resolver.js';
import { rememberGroupName, rememberUserName } from '../features/session-kind.js';
import type { OfficialImSender } from './sender.js';
import {
  getOfficialPlatformProfile,
  type ImCoreBotLike,
  type ImServiceLike,
  type InboundEnvelope,
} from './types.js';

/** 非 QQ 平台跳过 QQ 专属指令（如腾讯指令面板 `/panel`） */
const QQ_ONLY_COMMANDS = new Set(['panel', '指令面板']);

function inferFileMediaKind(filePath: string, platform: string): 'image' | 'voice' | 'video' | 'file' {
  const ext = extname(filePath).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) return 'image';
  if (['.mp4', '.mov', '.webm'].includes(ext)) return 'video';
  if (['.opus', '.ogg', '.mp3', '.wav', '.m4a', '.silk'].includes(ext)) {
    const nativeExts = getOfficialPlatformProfile(platform).voiceNativeExts;
    if (nativeExts !== undefined) {
      return nativeExts.includes(ext) ? 'voice' : 'file';
    }
    return 'voice';
  }
  return 'file';
}

export interface OfficialImPipelineOptions {
  ctx: Context;
  config: ImQQBotConfig;
  manager: SessionManager;
  sender: OfficialImSender;
  logger: Logger;
  satoriId: string;
  platform: string;
  label: string;
  officialOwners: Set<string>;
  allowSendFileCmd: boolean;
  getIm: () => ImServiceLike | undefined;
  getFallbackBot?: () => ImCoreBotLike | undefined;
  /** 可选：本官方 IM 实例的远程审批控制器，用于接管 `/approve` / `/deny` / `允许` / `拒绝` 文字兜底 */
  approvalController?: QqApprovalController;
  /** 可选：惰性获取本官方 IM 实例的提问控制器，用于接管裸文字回答待答提问 */
  getQuestionController?: () => QqUserQuestionsController | undefined;
}

export interface OfficialImPipelineHandle {
  init(): Promise<void>;
  dispatch(env: InboundEnvelope, state: { committed: boolean }): Promise<{ handled: boolean; reason?: string }>;
  clearPendingSilent(peerKey: string): void;
  lookupUserName(userId: string): string | undefined;
  rememberUserName(userId: string, name: string): void;
  enrichEnvelope(env: InboundEnvelope): Promise<InboundEnvelope>;
  dispose(): void;
}

type MwFn = (ctx: MiddlewareContext, next: () => Promise<void>) => void | Promise<void>;

function runMiddlewareChain(mws: MwFn[], ctx: MiddlewareContext): Promise<void> {
  let idx = -1;
  const step = async (i: number): Promise<void> => {
    if (i <= idx) return;
    idx = i;
    const fn = mws[i];
    if (!fn) return;
    await fn(ctx, () => step(i + 1));
  };
  return step(0);
}

export function createOfficialImPipeline(opts: OfficialImPipelineOptions): OfficialImPipelineHandle {
  const {
    ctx: pluginCtx,
    config,
    manager,
    sender,
    logger,
    satoriId,
    platform,
    label,
    officialOwners,
    allowSendFileCmd,
    getIm,
    getFallbackBot,
    approvalController,
    getQuestionController,
  } = opts;

  const pLabel = getOfficialPlatformProfile(platform).displayName;
  const cleanupFns: Array<() => void> = [];
  const lastDispatchAt = new Map<string, number>();
  /** 话题根引用去重集合：飞书楼中楼每条发言都会自动附带 parent_id=root_id，仅首条保留 [引] 其余剥离（有界 500 条） */
  const shownThreadRootQuotes = new Set<string>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cmdList: any[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cmdMap = new Map<string, any>();
  const inboundExts: InboundExtension[] = [];

  let initialized = false;
  let initPromise: Promise<void> | undefined;
  let disposed = false;

  const rebuildCommandTable = async (): Promise<ExtCommandReloadResult> => {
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
      for (const n of names) cmdMap.set(String(n).toLowerCase(), c);
    }
    try {
      publishCommandCatalog(String(config.settingsNs ?? '').trim() || `im-${platform}`, builtin, ext);
    } catch { /* ignore */ }
    const names = Array.from(new Set(ext.flatMap((c) => (Array.isArray(c.name) ? c.name : [c.name])).map(String)));
    if (names.length > 0) {
      logger.info?.(`[im-bridge] 用户扩展命令已加载(${satoriId}): ${names.length} 个 → ${names.map((n) => '/' + n).join(', ')}`);
    }
    return { names };
  };

  const reloadInboundExtensions = async (): Promise<InboundLoadResult> => {
    const r = await loadInboundExtensions({ dataRoot: dataRootOf(config), logger });
    inboundExts.length = 0;
    inboundExts.push(...r.extensions);
    return r;
  };

  const extractOfficialSelfCmdText = (c: MiddlewareContext): string | null => {
    const m = (c.message ?? {}) as { kind?: string; content?: string };
    const st = c.state as { commandMentionsSelf?: boolean; mention?: { wasMentioned?: boolean }; botHints?: readonly string[] } | undefined;
    const wm = typeof st?.commandMentionsSelf === 'boolean'
      ? st.commandMentionsSelf
      : (typeof st?.mention?.wasMentioned === 'boolean' ? st.mention.wasMentioned : undefined);
    return extractSlashCommandTextForSelf({
      content: m.content,
      isGroup: m.kind === 'group',
      wasMentioned: wm,
      selfHints: Array.isArray(st?.botHints) ? st.botHints : [satoriId, label],
    });
  };

  const knownCmdName = (c: MiddlewareContext): string | null => {
    const t = extractOfficialSelfCmdText(c);
    if (!t || !t.startsWith('/')) return null;
    const cleaned = t.replace(/<@!?[^>]+>\s*/g, '').trim();
    if (!cleaned.startsWith('/')) return null;
    const m = /^(\S+)/.exec(cleaned.slice(1));
    if (!m) return null;
    const name = String(m[1]).toLowerCase();
    if (name === 'stop' || name === 'bot-stop' || name === 'im-send-file' || name === 'help' || name === 'status' || name === 'new') {
      return name;
    }
    return cmdMap.has(name) ? name : null;
  };

  const extRunOpts = (mCtx?: {
    message?: { kind?: string; peerId?: string; groupOpenid?: string; senderId?: string };
    bot?: unknown;
    replyTarget?: unknown;
  }): ExtRunOptions => ({
    dataRoot: dataRootOf(config),
    owners: (config.groupAdmin?.owners ?? []).map(String),
    appId: config.appId,
    sender,
    replyTarget: mCtx?.replyTarget,
    appSecret: '',
    settingsNs: config.settingsNs,
    kernel: pluginCtx,
    // 实时探测当前官方 IM 渠道能力（不覆盖已有 ctx.platform）
    channel: () => sender.channelInfo(),
    resolveAgent: (c: { message?: { kind?: string; peerId?: string; groupOpenid?: string; senderId?: string } }) => {
      try {
        const { scope, peerId } = peerOfMessage(c.message);
        if (!peerId) return undefined;
        return manager.findByPeer(scope, peerId)?.agent;
      } catch {
        return undefined;
      }
    },
    switchPermissionPreset: async (preset: string) => {
      try {
        const { scope, peerId } = peerOfMessage(mCtx?.message);
        if (!peerId) return { ok: false, msg: '拿不到会话坐标' };
        const sw = (manager as unknown as {
          switchPermissionPreset?: (sc: string, p: string, name: string) => Promise<{ ok: boolean; msg: string }>;
        }).switchPermissionPreset;
        if (typeof sw !== 'function') return { ok: false, msg: 'manager 没有 switchPermissionPreset' };
        return await sw.call(manager, scope, peerId, String(preset ?? ''));
      } catch (e) {
        return { ok: false, msg: '切换异常: ' + (e instanceof Error ? e.message : String(e)) };
      }
    },
  });

  // 适配内置/扩展命令所需的 bot 最小外观（走 OfficialImSender）
  const botFacade = {
    sendText: async (target: ReplyTarget, text: string) => sender.sendMarkdown(target, text),
    sendMarkdown: async (target: ReplyTarget, text: string) => sender.sendMarkdown(target, text),
    sendMedia: async (target: ReplyTarget, kind: 'image' | 'voice' | 'video' | 'file', source: { url?: string; localPath?: string; fileName?: string }) =>
      sender.sendMedia(target, kind, source),
  };

  // 构建共享中间件实例（debounceLayer 在构建期只建一次，持有所属窗口与 timer；会话重置通过 onPeerReset 自动清窗）
  const debounceMw = debounceLayer(
    config,
    manager,
    logger,
    lastDispatchAt,
    (fn) => cleanupFns.push(fn),
  );
  const attributionMw = attributionLedger(config, logger);
  const historyRecMw = historyRecorder(config, logger);
  const mediaHistoryMw = mediaHistoryBuffer({
    limit: config.historyLimit,
    store: getHistoryStore(config.appId),
    recordOnSkip: true,
    groupKey: (c) => {
      const p = peerOfMessage(c.message as { kind?: string; peerId?: string; groupOpenid?: string; senderId?: string });
      if (p.scope !== 'group' || !p.peerId) return undefined;
      return historyGroupKey(config.appId, p.peerId);
    },
    skipWhen: (c) => knownCmdName(c) !== null,
    appId: config.appId,
    stickerDir: stickerDirOf(config),
  });
  const activityMw = stickerActivityRecorder(stickerDirOf(config));
  const ledgerMw = chatLedgerRecorder(stickerDirOf(config));
  const nameResolver = createOfficialNameResolver({
    platform,
    satoriId,
    dataRoot: dataRootOf(config),
    stickerDir: stickerDirOf(config),
    getIm,
    getFallbackBot,
    logger,
  });
  cleanupFns.push(() => nameResolver.dispose());

  const init = async (): Promise<void> => {
    if (initialized) return;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const dr = dataRootOf(config);
      // 挂到 globalThis 供 settings-host 面板热重载 & 扩展 UI 卡片静默注入复用（按隔离 dataRoot 互不串台）
      try {
        const g = globalThis as unknown as {
          __qqbotReloaders?: Map<string, () => Promise<string>>;
          __qqbotManagers?: Map<string, unknown>;
        };
        g.__qqbotReloaders ||= new Map();
        const reloaderFn = () => manager.reloadAllChannelTools();
        g.__qqbotReloaders.set(dr, reloaderFn);
        g.__qqbotManagers ||= new Map();
        g.__qqbotManagers.set(dr, manager);
        cleanupFns.push(() => {
          if (g.__qqbotReloaders?.get(dr) === reloaderFn) g.__qqbotReloaders.delete(dr);
          if (g.__qqbotManagers?.get(dr) === manager) g.__qqbotManagers.delete(dr);
        });
      } catch { /* ignore */ }

      try {
        await rebuildCommandTable();
        if (disposed) return;
        registerExtCommandReloader(dr, rebuildCommandTable);
      } catch (err) {
        logger.warn?.(`[im-bridge] 命令表初始化失败(不影响主链): ${err instanceof Error ? err.message : String(err)}`);
      }
      if (disposed) return;

      try {
        await reloadInboundExtensions();
        if (disposed) return;
        registerExtInboundReloader(dr, async () => {
          const r = await reloadInboundExtensions();
          return { count: r.total, names: r.extensions.map((e) => e.name) };
        });
        configureInboundWakeRunner(config, async (wake) => {
          const busy = await computeWakeBusy(pluginCtx, manager, wake.scope, wake.peerId, logger);
          return runWakeExtensions(inboundExts, { ...wake, busy }, logger);
        });
      } catch (err) {
        logger.warn?.(`[im-bridge] 入站扩展初始化失败(不影响主链): ${err instanceof Error ? err.message : String(err)}`);
      }
      if (disposed) return;

      try {
        configureOutboundExtensions({
          dataRoot: dr,
          logger,
          owner: sender as unknown as object,
          kernel: pluginCtx,
          cwd: config.cwd,
          // 为官方 IM 出站扩展注入实时渠道能力探测（供按平台或按能力分支）
          channel: () => sender.channelInfo(),
        });
        installOutboundApi();
        const ro = await reloadOutboundExtensions(dr);
        if (disposed) return;
        if (ro.total > 0) {
          logger.info?.(`[im-bridge][ext-outbound] 启动装载 ${ro.total} 个出站扩展(${satoriId}): ${ro.extensions.map((e) => e.name).join(', ')}`);
        }
      } catch (err) {
        logger.warn?.(`[im-bridge][ext-outbound] 启动装载失败(不影响出站): ${err instanceof Error ? err.message : String(err)}`);
      }
      if (disposed) return;

      initialized = true;
    })();
    return initPromise;
  };

  const sendCmdResult = async (replyTarget: ReplyTarget, result: unknown): Promise<void> => {
    if (result === undefined || result === null) return;
    if (typeof result === 'string') {
      if (result) await sender.sendMarkdown(replyTarget, result);
      return;
    }
    if (typeof result === 'object') {
      const r = result as { kind?: string; content?: string };
      if (r.kind === 'text' && r.content) await sender.sendMarkdown(replyTarget, r.content);
    }
  };

  const dispatch = async (
    rawEnv: InboundEnvelope,
    state: { committed: boolean },
  ): Promise<{ handled: boolean; reason?: string }> => {
    if (disposed) return { handled: false, reason: 'disposed' };
    await init();
    if (disposed) return { handled: false, reason: 'disposed' };

    // 0. 统一名称解析转换口（补齐 senderName / chatName / quote.senderName，跨平台通用且有界不阻塞）
    const env = await nameResolver.enrichEnvelope(rawEnv);
    if (disposed) return { handled: false, reason: 'disposed' };

    // 同步把解析后的群名/对方姓名写入 session-kind 缓存，供 pre-step 注入 `[当前会话]` 上下文块
    // 与 session-manager.ts 读取口径保持一致：QQ 平台用裸 appId，其余平台用 `${platform}:${appId}`
    const kindBotId = platform === 'qq' ? String(config.appId ?? '') : `${platform}:${String(config.appId ?? '')}`;
    if (env.scope === 'group') {
      if (env.platformRef.chatName) rememberGroupName(kindBotId, env.peerId, env.platformRef.chatName);
      if (env.isThread && env.parentPeerId && env.platformRef.parentChatName) {
        rememberGroupName(kindBotId, env.parentPeerId, env.platformRef.parentChatName);
      }
    } else if (env.scope === 'c2c') {
      if (env.senderName && env.senderName !== env.senderId) {
        rememberUserName(kindBotId, env.peerId, env.senderName);
        if (env.senderId) rememberUserName(kindBotId, env.senderId, env.senderName);
      }
      const existingRec = manager.findByPeer('c2c', env.peerId);
      if (existingRec && env.senderId) existingRec.senderId = env.senderId;
    }

    const replyTarget: ReplyTarget = {
      scope: env.scope,
      targetId: env.peerId,
      msgId: env.messageId || undefined,
      platformRef: env.platformRef as unknown as Record<string, unknown>,
    };
    const peerKey = `${env.scope}:${env.peerId}`;
    const sessionKey = manager.sessionKeyForPeer(env.scope, env.peerId);

    // 1. 本地落盘官方 IM 入站媒体：
    //    - 图片：保持与 QQ 一致的默认行为（收藏/聚合或触发会话时落盘，未 @ 群聊且未开收藏/聚合时跳过）；
    //    - 非图片（文件/视频/语音）：官方 dsh-im 通道默认 0 字节按需懒加载，仅暴露 im-media:#seq.index，AI 需要时调 download_im_media。
    const isUnmentionedGroup = env.scope === 'group' && config.requireMention !== false && !env.wasMentioned;
    const needPreGateImage = Boolean(config.sticker?.collectEnabled || config.imageAggregate?.enabled);
    const skippedNonImagePreGate = isUnmentionedGroup;
    const skippedImagePreGate = isUnmentionedGroup && !needPreGateImage;
    const { attachments, downloadedFiles } = await materializeOfficialMedia(env, getIm(), config, logger, {
      skipNonImageDownload: skippedNonImagePreGate,
      skipImageDownload: skippedImagePreGate,
    });
    if (disposed) return { handled: false, reason: 'disposed' };

    const inboundResult: { dispatched: boolean; reason?: string } = { dispatched: false };
    let outcome: { handled: boolean; reason?: string } = { handled: true, reason: 'dispatched' };
    let stopReason: string | undefined;
    const origStrippedText = stripLeadingMentions(env.text);

    // 飞书等平台的话题（楼中楼）每条普通消息都会自动附带 parent_id = root_id，
    // 若不加过滤会导致每句话都重复挂出同一条根消息的 [引] 并挤爆 quote_view 缓存：
    // - 话题首条有效消息保留一次根引用（帮 AI 锚定分叉点）；
    // - 同一话题后续消息（含重启后已有会话的话题）若 quote 仍指向 rootMessageKey 则自动剥离；
    // - 若引用了话题内其他不同消息（quote.key !== rootMessageKey），原样保留！
    const quoteRefKey = env.quote?.key;
    const isThreadRootQuote = Boolean(
      env.isThread
      && env.rootMessageKey
      && quoteRefKey
      && (quoteRefKey === env.rootMessageKey
        || extractChatIdFromKey(quoteRefKey) === extractChatIdFromKey(env.rootMessageKey)),
    );
    const threadRootQuoteScopeKey = isThreadRootQuote ? `${sessionKey}|${env.rootMessageKey}` : '';
    const suppressThreadRootQuote = isThreadRootQuote && (
      shownThreadRootQuotes.has(threadRootQuoteScopeKey)
      || manager.hasKnownSession(env.scope, env.peerId)
    );
    const effectiveQuote = suppressThreadRootQuote ? undefined : env.quote;

    const mCtx = {
      message: {
        rawEventType: env.scope === 'group'
          ? (env.wasMentioned ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE')
          : 'C2C_MESSAGE_CREATE',
        kind: env.scope,
        peerId: env.peerId,
        chatName: env.platformRef.chatName,
        groupOpenid: env.scope === 'group' ? env.peerId : undefined,
        ...(env.isThread ? { isThread: true } : {}),
        ...(env.parentPeerId ? { parentPeerId: env.parentPeerId } : {}),
        senderId: env.senderId,
        senderName: env.senderName,
        ...(env.senderIsBot ? { senderIsBot: true } : {}),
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
        // 命令级归属判定：仅认明确 @ 本机或私聊（不含 @all），供 debounce 与斜杠命令层隔离 `@其他机器人 /cmd`
        commandMentionsSelf: env.scope !== 'group' || Boolean(env.mentionsSelf ?? (env.addressed || (env.wasMentioned && !env.mentionsAll))),
        botHints: Array.isArray(env.botHints) && env.botHints.length > 0 ? env.botHints : [env.selfId, label].filter(Boolean),
        // 只读按实例缓存查名：供 @昵称 替换与主人撞名检测兜底，绝不污染 group-members.jsonl 发言台账
        nameLookup: (id: string) => nameResolver.lookupUserName(id),
        ...(effectiveQuote ? {
          quote: {
            refKey: effectiveQuote.key,
            text: effectiveQuote.text,
            senderId: effectiveQuote.senderId,
            senderName: effectiveQuote.senderName,
          },
        } : {}),
        ...(downloadedFiles.length > 0 ? { downloadedFiles } : {}),
        qqInboundResult: inboundResult,
      } as Record<string, unknown>,
      stopped: false,
      stop(reason?: string) {
        (mCtx as unknown as { stopped: boolean }).stopped = true;
        stopReason = reason;
      },
    } as unknown as MiddlewareContext;

    const chain: MwFn[] = [
      // 1-2. 归属回填 + 消息历史台账 + 分段台账
      attributionMw,
      historyRecMw,

      // 3. 入站扩展早挂点（onInbound：annihilate / rewrite / forceWake / silentOnly）
      async (c, next) => {
        let calledNext = false;
        await runEarlyInboundExtensions(inboundExts, c, async () => {
          calledNext = true;
          await next();
        }, logger, extRunOpts(c as never));
        if (!calledNext) {
          outcome = { handled: true, reason: 'ext-early-stopped' };
        }
      },

      // 4. 群历史缓冲（含媒体折叠与 @ 标注）
      mediaHistoryMw,

      // 5. 表情包活性闸门 + Dock 聊天台账
      activityMw,
      ledgerMw,

      // 5.5 远程审批文字兜底（/approve CODE、/deny CODE、允许 CODE、拒绝 CODE）放在群聊 @ 门控之前：
      //     仅匹配精确 6 位随机码绝不误伤群聊闲聊，避免 requireMention: true 群里主人回复「允许 ABC123」被 @ 门控静默丢弃
      async (c, next) => {
        if (approvalController) {
          const textForApproval = stripLeadingMentions(String((c.message as { content?: string }).content ?? ''));
          if (parseApprovalCommand(textForApproval)) {
            sender.rememberInboundContext(env, { updateLastMessage: false });
            const consumedApproval = await approvalController.handleInbound(
              {
                kind: env.scope,
                senderId: env.senderId,
                groupOpenid: env.scope === 'group' ? env.peerId : undefined,
                content: textForApproval,
              },
              replyTarget,
            );
            if (consumedApproval) {
              sender.rememberInboundContext(env, { updateLastMessage: true });
              state.committed = true;
              outcome = { handled: true, reason: 'approval:text' };
              return;
            }
          }
        }
        await next();
      },

      // 6. 官方 IM 群聊 @ 门控（保留 forceWake 豁免；过门控后才刷新 lastMessageKey）
      async (c, next) => {
        const st = c.state as {
          mention?: { wasMentioned?: boolean };
          qqInboundForceWake?: boolean;
          downloadedFiles?: unknown[];
        };
        if (!st.mention) st.mention = { wasMentioned: env.wasMentioned };
        const forceWake = st.qqInboundForceWake === true;
        if (env.scope === 'group' && config.requireMention !== false && !forceWake && !env.wasMentioned) {
          outcome = { handled: true, reason: 'group-unmentioned' };
          return;
        }
        // 若此前因未 @ 跳过了图片下载（或无 readFile / 自带 data: 内联载荷的非图片）、但被 onInbound 扩展 forceWake 放行，此处惰性补拉
        const canReadMedia = canReadOfficialMedia(env, getIm());
        const hasInlineNonImageFallback = env.media.some(
          (m) => m.kind !== 'image' && (!canReadMedia || /^data:/i.test(String(m.src ?? '').trim())),
        );
        const needLazyImage = skippedImagePreGate && env.media.some((m) => m.kind === 'image');
        const needLazyNonImage = skippedNonImagePreGate && hasInlineNonImageFallback;
        if (forceWake && (needLazyImage || needLazyNonImage)) {
          const lazyMedia = await materializeOfficialMedia(env, getIm(), config, logger, {
            skipImageDownload: !needLazyImage,
            skipNonImageDownload: !needLazyNonImage,
          });
          if (disposed) {
            outcome = { handled: false, reason: 'disposed' };
            return;
          }
          if (lazyMedia.attachments.length > 0) {
            const prevAtts = Array.isArray((c.message as { attachments?: Array<{ url?: string; size?: number }> }).attachments)
              ? (c.message as { attachments: Array<{ url?: string; size?: number }> }).attachments
              : [];
            const prevByUrl = new Map(prevAtts.filter((a) => a?.url).map((a) => [a.url!, a]));
            (c.message as { attachments?: unknown[] }).attachments = lazyMedia.attachments.map((la) => {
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
        // 6.5 待答提问裸文字兜底（如直接回复「火锅」/「A」/「1」）：优先于防抖与 AI 对话，结算后不惊动 AI
        const questionCtrl = getQuestionController?.();
        if (questionCtrl) {
          const textForQuestion = stripLeadingMentions(String((c.message as { content?: string }).content ?? ''));
          const consumedQuestion = await questionCtrl.handleInbound(
            {
              kind: env.scope,
              peerId: env.peerId,
              senderId: env.senderId,
              groupOpenid: env.scope === 'group' ? env.peerId : undefined,
              content: textForQuestion,
            },
            replyTarget,
          );
          if (consumedQuestion) {
            state.committed = true;
            outcome = { handled: true, reason: 'question:text' };
            return;
          }
        }
        await next();
      },

      // 7. 入站扩展晚挂点（onDecide）
      async (c, next) => {
        let calledNext = false;
        await runInboundExtensions(inboundExts, c, async () => {
          calledNext = true;
          await next();
        }, logger, extRunOpts(c as never));
        if (!calledNext) {
          outcome = { handled: true, reason: 'ext-decide-stopped' };
        }
      },

      // 8. 延迟防抖聚合 + 忙回合排队/插话 + nothink 路由
      //    （静默暂存由 shared features/pending-silent.ts 在 handleInbound 内统一接管，天然免疫群防抖覆盖与 /new 换档回流）
      async (c, next) => {
        const outMode = config.outboundMode || 'adaptive';
        const isCmd = extractOfficialSelfCmdText(c) !== null;

        if (outMode === 'nothink' && !isCmd) {
          let passedThrough = false;
          await debounceMw(c, async () => {
            passedThrough = true;
            await next();
          });
          if (!passedThrough && !inboundResult.reason) {
            // 极端兜底：debounceMw 未执行到 handleInbound 时保底暂存，绝不丢消息也不唤醒
            enqueueSharedPendingSilent(
              dataRootOf(config),
              peerKey,
              formatPendingSilentLine(env.senderName, env.senderId, env.text, env.media),
            );
          }
          state.committed = true;
          outcome = {
            handled: true,
            reason: inboundResult.reason === 'nothink' ? 'nothink' : 'nothink-queued',
          };
          return;
        }

        let passedThrough = false;
        await debounceMw(c, async () => {
          passedThrough = true;
          await next();
        });
        if (!passedThrough) {
          // 已被 debounce 收入窗口（延迟聚合派发；静默暂存留在 pending-silent.ts，待真正 flush 进 handleInbound 时再原子取出）
          state.committed = true;
          outcome = { handled: true, reason: 'debounced' };
        }
      },

      // 9. 统一斜杠命令分发（优先于群冷却；内置 + 扩展命令全通，跳过 QQ 专属 /panel）
      async (c, next) => {
        const rawText = stripLeadingMentions(String((c.message as { content?: string }).content ?? ''));
        const selfCmdText = extractOfficialSelfCmdText(c);
        const cleaned = selfCmdText ? selfCmdText.replace(/<@!?[^>]+>[ \t]*/g, '').trim() : '';
        const wasRewritten = rawText !== origStrippedText;
        // 群聊中若 extractOfficialSelfCmdText 已判定命令不属于本机（如 /cmd@other_bot 或 @other /cmd），严禁回退 env.command
        const allowEnvFallback = !wasRewritten && (env.scope !== 'group' || selfCmdText !== null);
        const cmdNameFromEnv = allowEnvFallback && env.command?.name ? String(env.command.name).trim().toLowerCase() : '';
        const match = cleaned.startsWith('/') ? /^(\S+)(?:\s+([\s\S]*))?$/.exec(cleaned.slice(1)) : null;
        const name = (match ? String(match[1]).toLowerCase() : '') || cmdNameFromEnv;
        const rawInput = (match ? String(match[2] ?? '').trim() : '')
          || (allowEnvFallback ? String(env.command?.rawInput ?? '').trim() : '');

        if (!name) {
          await next();
          return;
        }

        // 9a. /help：展示官方 IM 接管信息 + 全部可用命令
        if (name === 'help') {
          const extNames = cmdList
            .filter((x) => Boolean((x as { __file?: string }).__file))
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
            ...(() => {
              if (st.preset) {
                return [`- 预设：${st.preset}${st.nextPreset ? `（下次新会话：${st.nextPreset}）` : ''}`];
              }
              if (st.nextPreset) {
                return [st.active
                  ? `- 预设：宿主当前（下次新会话：${st.nextPreset}）`
                  : `- 预设：${st.nextPreset}（下次新会话生效，请使用 \`/new\`）`];
              }
              const recPreset = !st.active ? manager.getRecordedPreset(env.scope, env.peerId) : undefined;
              return recPreset ? [`- 预设：${recPreset}（下次新会话生效，请使用 \`/new\`）`] : [];
            })(),
            ...(typeof st.messageCount === 'number' ? [`- 历史事件数：${st.messageCount}`] : []),
          ];
          await sender.sendMarkdown(replyTarget, lines.join('\n'));
          state.committed = true;
          outcome = { handled: true, reason: 'command:status' };
          return;
        }

        // 9c. /new（无参）：为当前聊天开新会话，并接入命令幂等回执防平台 webhook 重投二次开档
        if (name === 'new' && !rawInput) {
          const eventId = String(env.messageId ?? '').trim();
          const receiptKey = eventId
            ? `${satoriId}|${env.scope}:${env.peerId}|new|${eventId}`
            : undefined;
          const receiptStore = getCommandReceiptStore(dataRootOf(config));
          let finalReason = 'command:new';
          let committedOk = false;
          const newTimeoutMs = Math.max(1000, Number(process.env.QQBOT_FORK_TIMEOUT_MS) || 25_000);
          // 将超时赛跑放在 receiptStore.run 外层：超时只结束前台等待，后台任务继续持有 inflight，
          // 迟到成功后仍落盘 done 回执；此时 runner 放开 command:new-timeout 去重也绝不会二次开档
          const runPromise = receiptStore.run(
            receiptKey,
            async () => {
              const newOut = await manager.startNewSession(
                env.scope,
                env.peerId,
                false,
                undefined,
                { replyTarget, senderId: env.senderId },
              );
              if (newOut === 'failed') {
                finalReason = 'command:new-failed';
                return `❌ 开启新会话失败：${manager.lastCreateError || '请稍后重试'}`;
              }
              if (newOut === 'superseded') {
                finalReason = 'command:new-superseded';
                return '⚠️ 已有更新的会话重置请求正在执行，本次 `/new` 已被取代，请稍候查看 `/status`。';
              }
              committedOk = true;
              const nextSid = manager.getActiveSessionId(env.scope, env.peerId) ?? '';
              const nextPreset = manager.getEffectivePreset(env.scope, env.peerId);
              return `已为当前${pLabel}${env.scope === 'c2c' ? '私聊' : '群聊'}开启全新会话${nextSid ? `（\`${nextSid}\`）` : ''}${nextPreset ? `，当前人格：${nextPreset}` : ''}。\n其他群/私聊与官方会话均不受影响。`;
            },
            { shouldCommit: (text) => text.startsWith('已为当前') },
          );
          void runPromise.catch(() => {});
          let timer: ReturnType<typeof setTimeout> | undefined;
          const raced = await Promise.race([
            runPromise,
            new Promise<'timeout'>((resolve) => {
              timer = setTimeout(() => resolve('timeout'), newTimeoutMs);
              timer.unref?.();
            }),
          ]).finally(() => {
            if (timer !== undefined) clearTimeout(timer);
          });
          if (raced === 'timeout') {
            await sender.sendMarkdown(
              replyTarget,
              '开新会话等待超时（宿主可能卡住；若后台稍后完成仍可能生效，请稍候发 `/status` 确认或直接重试）。',
            );
            outcome = { handled: true, reason: 'command:new-timeout' };
            return;
          }
          const { reply, replayed, pending } = raced;
          if (committedOk || (replayed && !pending && reply.startsWith('已为当前'))) {
            state.committed = true;
          }
          await sender.sendMarkdown(replyTarget, reply);
          outcome = {
            handled: true,
            reason: pending ? 'command:new-pending' : (replayed ? 'command:new-replayed' : finalReason),
          };
          return;
        }

        // 9d. /stop / /bot-stop：中止当前生成回合（仅当回合活跃/在途时才调 cancel）
        if (name === 'stop' || name === 'bot-stop') {
          const rec = manager.findByPeer(env.scope, env.peerId);
          if (rec && (rec.turnActive === true || rec.turnDispatched === true) && rec.agent && typeof rec.agent.cancel === 'function') {
            rec.agent.cancel({ kind: 'user' });
            state.committed = true;
            await sender.sendMarkdown(replyTarget, '已停止当前回复。');
          } else {
            await sender.sendMarkdown(replyTarget, '当前没有正在进行的回复。');
          }
          outcome = { handled: true, reason: 'command:stop' };
          return;
        }

        // 9e. /im-send-file：调试本机发文件（严格 fail-closed：需环境变量开关 + 官方主人白名单非空命中）
        if (name === 'im-send-file') {
          if (!allowSendFileCmd) {
            await sender.sendMarkdown(
              replyTarget,
              '⚠️ `/im-send-file` 默认关闭（安全限制）。如需本地调试，请设置 `DSH_QQBOT_IM_ALLOW_SEND_FILE=1` 并确保官方机器人已配置主人。',
            );
            outcome = { handled: true, reason: 'command:im-send-file-disabled' };
            return;
          }
          if (officialOwners.size === 0 || !officialOwners.has(env.senderId)) {
            await sender.sendMarkdown(
              replyTarget,
              '⚠️ 拒绝执行 `/im-send-file`：未配置可信主人或当前用户不在主人名单中（fail-closed）。',
            );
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
          await sender.sendMarkdown(
            replyTarget,
            `✅ 已发送${kind === 'image' ? '图片' : '文件'}：\`${targetPath}\`${sent.id ? ` (id: \`${sent.id}\`)` : ''}`,
          );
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
        const authFn = (cmd as { authorized?: (x: unknown) => boolean | string }).authorized;
        if (typeof authFn === 'function') {
          let auth: boolean | string = true;
          try { auth = authFn(c); } catch { auth = false; }
          if (auth !== true) {
            const authMsg = typeof auth === 'string' ? auth : '⚠️ 无权限执行此命令';
            await sender.sendMarkdown(replyTarget, authMsg);
            outcome = { handled: true, reason: `command:unauthorized:${name}` };
            return;
          }
        }

        const parsed = { name, args: rawInput ? rawInput.split(/\s+/).filter(Boolean) : [], raw: rawInput };
        (c.state as Record<string, unknown>).command = parsed;
        const cMeta = cmd as unknown as { __absPath?: string; __file?: string };
        const cmdFilePath = cMeta.__absPath
          || (cMeta.__file ? (isAbsolute(cMeta.__file) ? cMeta.__file : join(dataRootOf(config), '.qqbot-extensions', 'commands', cMeta.__file)) : undefined);
        const owners = Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin!.owners!.map(String) : [];
        const rec = manager.findByPeer(env.scope, env.peerId);
        let capsForCmd: Record<string, unknown> | undefined;
        try {
          capsForCmd = makeExtCaps({
            dataRoot: dataRootOf(config),
            logger,
            settingsNs: config.settingsNs,
            wakeTo: (sc2: string, pid2: string, text2: string) => manager.injectToPeer(sc2 as never, pid2, text2, 'user'),
            appId: config.appId,
            appSecret: '',
            owners,
            sender: sender as never,
            replyTarget,
            agent: (rec as { agent?: unknown } | undefined)?.agent as never,
            peerSessionId: manager.sessionIdFor(env.scope, env.peerId),
            scope: env.scope,
            peerId: env.peerId,
            actorOpenid: env.senderId,
            selfName: name,
            kind: 'commands',
            ...(cmdFilePath ? { extFilePath: cmdFilePath } : {}),
            kernel: pluginCtx,
            // 为官方 IM 自定义命令注入实时渠道能力探测
            channel: () => sender.channelInfo(env.platformRef.chatKey),
          }) as unknown as Record<string, unknown>;
        } catch {
          capsForCmd = undefined;
        }

        const handlerArg: Record<string, unknown> = {
          ...(c as unknown as Record<string, unknown>),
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
          const cmdFile = (cmd as unknown as { __file?: string }).__file;
          if (cmdFile) {
            const { readExtConfig } = await import('../features/ext-config.js');
            handlerArg.config = {
              ...(readExtConfig(dataRootOf(config), cmdFile) as Record<string, unknown>),
              appId: config.appId,
              owners,
            };
            handlerArg.__file = cmdFile;
          }
        } catch {
          handlerArg.config = {};
        }
        if (capsForCmd) {
          for (const [k, v] of Object.entries(capsForCmd)) {
            if (v === undefined) continue;
            if (!(k in handlerArg) || handlerArg[k] === undefined) handlerArg[k] = v;
          }
          handlerArg.caps = capsForCmd;
        }

        let isCmdPending = false;
        try {
          const result = await cmd.handler(handlerArg as never);
          isCmdPending = Boolean((handlerArg.state as { qqCommandPending?: boolean } | undefined)?.qqCommandPending);
          if (!isCmdPending) {
            state.committed = true;
          }
          // 会话重置成功（startNewSession 返回 forked/rotated 或 manager.remove）已由 SessionManager 结构化触发 notifyPeerReset，
          // 失败 / 找不到人格 / 超时 / 被取代均不会误清静默暂存与防抖窗口。
          try {
            const wk = (result as { wake?: { content?: string; senderName?: string } } | null)?.wake;
            const wText = typeof wk?.content === 'string' ? wk.content.trim() : '';
            if (wText) {
              injectSynthetic(env.scope, env.peerId, wText, { senderName: wk?.senderName }, manager);
            }
          } catch { /* ignore */ }
          await sendCmdResult(replyTarget, result);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.error?.(`[im-bridge] command "${name}" threw: ${msg}`);
          try { await sender.sendMarkdown(replyTarget, `命令出错: ${msg}`); } catch { /* ignore */ }
        }
        outcome = { handled: true, reason: isCmdPending ? `command:${name}-pending` : `command:${name}` };
      },

      // 10. 冷却调度（群聊 freeIntervalSec/mentionIntervalSec + 私聊 directIntervalSec；带未回复自动回滚 qqCooldownRollback）
      async (c, next) => {
        if ((config.outboundMode || 'adaptive') === 'nothink') {
          await next();
          return;
        }
        const st = c.state as {
          mention?: { wasMentioned?: boolean };
          qqInboundForceWake?: boolean;
          qqCooldownRollback?: { prev: number | undefined; restore: () => void };
          batchDispatch?: boolean;
        };
        if (st.qqInboundForceWake === true) {
          await next();
          return;
        }
        if (env.scope === 'c2c') {
          const directSec = Number((config.behavior as { directIntervalSec?: unknown }).directIntervalSec ?? 0);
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
          st.qqCooldownRollback = reserveCooldownSlot(lastDispatchAt, c2cKey, now);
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
        // 话题线程继承父群冷却配额，防止多话题并发绕过主群回复冷却
        const cooldownKey = env.isThread && env.parentPeerId ? env.parentPeerId : env.peerId;
        const prev = lastDispatchAt.get(cooldownKey);
        const last = prev ?? 0;
        if (now - last < intervalSec * 1000) {
          outcome = { handled: true, reason: 'group-cooldown' };
          return;
        }
        st.qqCooldownRollback = reserveCooldownSlot(lastDispatchAt, cooldownKey, now);
        if (!wasMentioned) st.batchDispatch = true;
        await next();
      },

      // 11. 最终入站处理器：与 QQ 共享 handleInbound（价值评分 / 熟识度好感度 / 小传 / 提醒 / 图片聚合 / 无上下文 / onWake）
      async (c) => {
        if (mCtx.stopped) {
          outcome = { handled: true, reason: stopReason || 'stopped' };
          return;
        }
        await handleInbound(c.message, manager, config, logger, c.state as Record<string, unknown>);
        state.committed = true;
        outcome = { handled: true, reason: inboundResult.reason || 'dispatched' };
      },
    ];

    await runMiddlewareChain(chain, mCtx);
    if (isThreadRootQuote && !suppressThreadRootQuote && state.committed) {
      if (shownThreadRootQuotes.size >= 500 && !shownThreadRootQuotes.has(threadRootQuoteScopeKey)) {
        const oldest = shownThreadRootQuotes.values().next().value;
        if (oldest !== undefined) shownThreadRootQuotes.delete(oldest);
      }
      shownThreadRootQuotes.add(threadRootQuoteScopeKey);
    }
    return outcome;
  };

  return {
    init,
    dispatch,
    clearPendingSilent: (peerKey: string) => {
      clearSharedPendingSilent(dataRootOf(config), peerKey);
    },
    lookupUserName: (userId: string) => nameResolver.lookupUserName(userId),
    rememberUserName: (userId: string, name: string) => { nameResolver.rememberUserName(userId, name); },
    enrichEnvelope: (env: InboundEnvelope) => nameResolver.enrichEnvelope(env),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      const dr = dataRootOf(config);
      try { registerExtCommandReloader(dr, undefined); } catch { /* ignore */ }
      try { registerExtInboundReloader(dr, undefined); } catch { /* ignore */ }
      try { clearInboundWakeRunner(config); } catch { /* ignore */ }
      try { void disposeInboundExtensions(logger, dr).catch(() => {}); } catch { /* ignore */ }
      try { clearPendingSilentByRoot(dr); } catch { /* ignore */ }
      for (const fn of cleanupFns.splice(0)) {
        try { fn(); } catch { /* ignore */ }
      }
      lastDispatchAt.clear();
      shownThreadRootQuotes.clear();
    },
  };
}
