/**
 * 单个被认领官方 IM 机器人的 P1 全能力运行时（多平台通用：飞书 / Telegram / Discord / Slack / 钉钉 / 企业微信等）：
 * - 独立 per-chat `SessionManager`（sessionKey = `im:{platform}:{selfId}:{scope}:{peerId}`）
 * - 独立 `dataRoot`（默认 `<cwd>/dshqqbot-im/<platform>-<selfId>`，防共享工作区撞 QQ 数据根）
 * - 共享 P1 平台无关业务管线（`createOfficialImPipeline`）：
 *   · 入站媒体本地落盘（StickerStore 表情包自动收藏 + `image-aggregate` 拼图 + 非图片文件 `downloadedFiles`）
 *   · 防抖聚合（`debounceLayer`）+ 忙回合 `queue`/`interject` + 群冷却（含未回复自动回滚）
 *   · 消息价值评分（`bge-small-zh`）+ 好感度/熟识度 + 群友小传 + 自定义提醒 + 无上下文分段压缩
 *   · 全套入站/出站/唤醒/命令扩展 + 内置斜杠命令（按平台屏蔽 QQ 专属 `/panel`）+ 定时唤醒调度器
 * - 复用 `createOutboundHandler` 自动出站（正文 + `[MEDIA:...|localPath]` + 本地 markdown 图片 → `data:`/`file://`）
 * - `/im-send-file` 严格 fail-closed（仅在显式开启开关且官方 bot.owner / DSH_QQBOT_IM_OWNERS 命中时放行）
 */
import type { Context } from '@deepseek-ai/cordis';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import { SessionManager, type DshAgentRegistry } from '../session/index.js';
import { createOutboundHandler } from '../transport/outbound.js';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import { registerOutboundOwner, unregisterOutboundOwner } from '../features/ext-outbound.js';
import { registerSessionManager } from '../features/session-registry.js';
import { configureStickerStore } from '../features/sticker-store.js';
import { bindStickerGates, flushStickerGate, initStickerGate } from '../features/sticker-gate.js';
import { configureScheduleStore } from '../features/schedule-store.js';
import { startScheduler } from '../features/scheduler.js';
import { initContextlessStore } from '../features/contextless-store.js';
import { initMsgHistory } from '../features/msg-history.js';
import { clearImageAggregateHooks, initAggregateRegistry, noteOurAttachment, setImageAggregateHooks } from '../features/image-aggregate.js';
import { removeChannelBridge, setChannelBridge } from '../channel-tools.js';
import { rootOf } from '../shared/root-ctx.js';
import { diagWrite } from '../shared/diag.js';
import { createOfficialImSender, type OfficialImSender } from './sender.js';
import { createOfficialImPipeline, type OfficialImPipelineHandle } from './pipeline.js';
import {
  formatOfficialDataSubdir,
  type ImConnectorDispatchLike,
  type ImCoreBotLike,
  type ImServiceLike,
  type InboundEnvelope,
} from './types.js';

export interface ClaimedBotRuntimeOptions {
  ctx: Context;
  agents: DshAgentRegistry;
  baseConfig: ImQQBotConfig;
  satoriId: string;
  platform: string;
  selfId: string;
  label?: string;
  /** 官方 imConnector 登记的主人 ID（仅用于 `/im-send-file` 等高危调试命令鉴权） */
  owner?: string;
  /** 官方 imConnector 登记的 dispatch 偏好（优先 cwd / preset / provider / model） */
  dispatch?: ImConnectorDispatchLike;
  /** 群聊是否要求 @（默认 true，可通过 DSH_QQBOT_IM_REQUIRE_MENTION=0 关闭） */
  requireMention?: boolean;
  /** true = 本实例是账号页独立认领的一等官方 IM 账号，遵从自身 settingsNs/outboundMode/requireMention/dataRoot */
  ownedByInstance?: boolean;
  getIm: () => ImServiceLike | undefined;
  getFallbackBot?: () => ImCoreBotLike | undefined;
  logger: Logger;
  env?: NodeJS.ProcessEnv;
}

const MAX_SEEN_MSG_KEYS = 1000;

export class ClaimedBotRuntime {
  public readonly satoriId: string;
  public readonly platform: string;
  public readonly selfId: string;
  public readonly label: string;
  public readonly settingsNs: string;
  public readonly sender: OfficialImSender;
  public readonly manager: SessionManager;
  private readonly botConfig: ImQQBotConfig;
  private readonly officialOwners: Set<string>;
  private readonly allowSendFileCmd: boolean;
  private readonly getIm: () => ImServiceLike | undefined;
  private readonly logger: Logger;
  private readonly dataRoot: string;
  private unbindStickerGate: (() => void) | undefined;
  private readonly pipeline: OfficialImPipelineHandle;
  private readonly seenMessages = new Set<string>();
  private readonly peerChains = new Map<string, Promise<void>>();
  private readonly disposers: Array<() => void> = [];
  private stopScheduler: (() => void) | undefined;
  private disposed = false;

  constructor(opts: ClaimedBotRuntimeOptions) {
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
    } else if (dispatchCwd) {
      if (existsSync(dispatchCwd)) {
        chosenCwd = dispatchCwd;
      } else {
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

    // ★ B2 根治：官方通道独立主人集合（仅认官方 bot.owner + 显式 DSH_QQBOT_IM_OWNERS；空即全拒绝 `/im-send-file`）
    this.officialOwners = new Set<string>();
    if (opts.owner && opts.owner.trim()) this.officialOwners.add(opts.owner.trim());
    const envOwners = String(env.DSH_QQBOT_IM_OWNERS ?? '').trim();
    if (envOwners) {
      for (const o of envOwners.split(/[,;\s]+/)) {
        const t = o.trim();
        if (t) this.officialOwners.add(t);
      }
    }
    this.allowSendFileCmd = String(env.DSH_QQBOT_IM_ALLOW_SEND_FILE ?? '').trim() === '1';

    // 普通管理命令（/model /preset 等）与入站扩展的主人集合：合并官方 bot.owner + 本官方账号自有配置的 owners
    const mergedOwners = Array.from(new Set([
      ...this.officialOwners,
      ...(owned && Array.isArray(opts.baseConfig.groupAdmin?.owners)
        ? opts.baseConfig.groupAdmin!.owners!.map((x) => String(x ?? '').trim()).filter(Boolean)
        : []),
    ]));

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
        owners: mergedOwners,
      },
    };

    // ── 初始化隔离数据根下的全套 P1 支撑服务（图库/闸门/定时/无上下文/历史/图片聚合钩子，全部按 dataRoot/stickerDir 隔离） ──
    const dr = dataRootOf(this.botConfig);
    const stickerDir = stickerDirOf(this.botConfig);
    this.dataRoot = dr;
    const schedDir = join(dr, '.qqbot');
    try { configureStickerStore(stickerDir, this.logger, this.settingsNs); } catch { /* ignore */ }
    try {
      initStickerGate(stickerDir, this.logger, this.settingsNs);
      this.unbindStickerGate = bindStickerGates(() => this.botConfig.sticker?.gates, stickerDir);
    } catch { /* ignore */ }
    try { configureScheduleStore(schedDir, this.logger, this.settingsNs); } catch { /* ignore */ }
    try { initContextlessStore(dr); } catch { /* ignore */ }
    try { initMsgHistory(dr); } catch { /* ignore */ }
    try {
      const rootCtx = rootOf(opts.ctx) as unknown as { get?: (name: string) => unknown };
      setImageAggregateHooks({
        probeImageInput: async (agent: unknown) => {
          const llm = rootCtx?.get?.('llm') as
            | { resolveModelInfo?: (p: string, m: string, s?: AbortSignal) => Promise<{ inputModalities?: readonly string[] }> }
            | undefined;
          const a = agent as
            | {
                session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined };
                options?: { provider?: string; model?: string };
              }
            | undefined;
          const routed = a?.session?.requestHeader?.()?.config;
          const provider = routed?.provider ?? a?.options?.provider;
          const model = routed?.model ?? a?.options?.model;
          if (!llm?.resolveModelInfo || !provider || !model) return undefined;
          const info = await llm.resolveModelInfo(provider, model);
          return info?.inputModalities?.includes('image') === true;
        },
        saveImage: async (data: Uint8Array, mediaType: string, callerDataRoot?: string) => {
          const att = rootCtx?.get?.('attachments') as
            | { saveImages?: (inputs: unknown[]) => Promise<Array<Record<string, unknown>>> }
            | undefined;
          if (!att?.saveImages) return undefined;
          const refs = await att.saveImages([{ data, mediaType, name: 'aggregate.jpg' }]);
          const ref = refs?.[0];
          try {
            const id = (ref as { attachmentId?: string } | undefined)?.attachmentId;
            if (id) noteOurAttachment(id, callerDataRoot || dr);
          } catch { /* ignore */ }
          return ref ? { attachment: ref } : undefined;
        },
      }, dr);
      initAggregateRegistry(dr);
    } catch { /* ignore */ }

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
    //   能按当前官方 IM 会话精确路由到本实例的 sender 与 stickerDataDir，绝不串到 QQ 实例！
    try { setChannelBridge({ manager: this.manager, sender: this.sender }); } catch { /* ignore */ }
    try {
      void (this.manager as unknown as { ensureGroupRules?: (r?: unknown) => Promise<void> })
        .ensureGroupRules?.(undefined)?.catch?.(() => {});
    } catch { /* ignore */ }

    // ★ B3 + M5：注册到 session-registry 与 outbound owner（隔离数据根，确保 QQ 实例实时感知归属且出站桶确定）
    try { registerSessionManager(this.settingsNs, this.manager); } catch { /* ignore */ }
    try { registerOutboundOwner(dr, this.sender); } catch { /* ignore */ }

    // ★ P1 共享入站管线（防抖 / 冷却 / 价值评分 / 图片聚合 / 表情包收藏 / 扩展 / 全套命令）
    this.pipeline = createOfficialImPipeline({
      ctx: opts.ctx,
      config: this.botConfig,
      manager: this.manager,
      sender: this.sender,
      logger: this.logger,
      satoriId: this.satoriId,
      platform: this.platform,
      label: this.label,
      officialOwners: this.officialOwners,
      allowSendFileCmd: this.allowSendFileCmd,
      getIm: this.getIm,
      getFallbackBot: opts.getFallbackBot,
    });
    void this.pipeline.init().catch(() => {});

    // 一等官方账号启动定时唤醒调度器（与 QQ 实例同款，按隔离 dataRoot 互不干扰；内部按 live config.schedule 判定）
    if (owned) {
      try {
        this.stopScheduler = startScheduler(this.manager, this.botConfig, this.logger);
      } catch { /* ignore */ }
    }

    const outboundHandler = createOutboundHandler(this.manager, this.sender, this.botConfig, this.logger);
    const eventHost = rootOf(opts.ctx) as unknown as {
      on?: (ev: string, fn: (...args: unknown[]) => void) => (() => void) | void;
    };
    const offEvent = eventHost.on?.('session/event', outboundHandler as (...args: unknown[]) => void);
    if (typeof offEvent === 'function') this.disposers.push(offEvent);

    const bootLine = `[im-bridge] P1 运行时就绪: ${this.label} (${this.satoriId}) cwd=${chosenCwd || process.cwd()} preset=${this.botConfig.preset || '(default)'} outboundMode=${this.botConfig.outboundMode} dataRoot=${isolatedDataRoot}`;
    this.logger.info?.(bootLine);
    try { diagWrite('qqbot-boot-diag', bootLine); } catch { /* ignore */ }
  }

  /** 一等官方账号热更新：设置页保存可热改项后同步到运行中的 botConfig */
  syncLiveConfig(live: ImQQBotConfig): void {
    if (this.disposed) return;
    if (typeof live.requireMention === 'boolean') this.botConfig.requireMention = live.requireMention;
    if (live.outboundMode) this.botConfig.outboundMode = live.outboundMode;
    if (typeof live.webTurnSilent === 'boolean') this.botConfig.webTurnSilent = live.webTurnSilent;
    if (live.groupPrompt !== undefined) this.botConfig.groupPrompt = live.groupPrompt;
    if (live.directPrompt !== undefined) this.botConfig.directPrompt = live.directPrompt;
    if (live.behavior) this.botConfig.behavior = live.behavior;
    if (live.sticker) this.botConfig.sticker = live.sticker;
    if (live.injectRules) this.botConfig.injectRules = live.injectRules;
    if (live.localModel) this.botConfig.localModel = live.localModel;
    if (live.imageAggregate) this.botConfig.imageAggregate = live.imageAggregate;
    if (typeof live.imageHint === 'boolean') this.botConfig.imageHint = live.imageHint;
    if (typeof live.messageReference === 'boolean') this.botConfig.messageReference = live.messageReference;
    if (live.schedule) this.botConfig.schedule = live.schedule;
    if (live.visibility) this.botConfig.visibility = live.visibility;
    if (typeof live.archiveOnNewSession === 'boolean') this.botConfig.archiveOnNewSession = live.archiveOnNewSession;
    if (typeof live.sessionIdleTimeoutMin === 'number') this.botConfig.sessionIdleTimeoutMin = live.sessionIdleTimeoutMin;
    if (typeof live.stripTimeHead === 'boolean') this.botConfig.stripTimeHead = live.stripTimeHead;
    if (typeof live.turnErrorMode === 'string') this.botConfig.turnErrorMode = live.turnErrorMode;
    if (typeof live.toolErrorMode === 'string') this.botConfig.toolErrorMode = live.toolErrorMode;
    if (typeof live.imageOffload === 'boolean') this.botConfig.imageOffload = live.imageOffload;
    if (typeof live.imagePathSurface === 'boolean') this.botConfig.imagePathSurface = live.imagePathSurface;
    if (typeof live.selfDisclosureHint === 'boolean') this.botConfig.selfDisclosureHint = live.selfDisclosureHint;
    if (typeof live.extMetaTool === 'boolean') this.botConfig.extMetaTool = live.extMetaTool;
    if (typeof live.maxQueue === 'number') this.botConfig.maxQueue = live.maxQueue;
    if (typeof live.processingTimeoutMs === 'number') this.botConfig.processingTimeoutMs = live.processingTimeoutMs;
    if (typeof live.historyLimit === 'number') this.botConfig.historyLimit = live.historyLimit;
    if (typeof live.textChunkLimit === 'number') this.botConfig.textChunkLimit = live.textChunkLimit;
    if (typeof live.debug === 'boolean') this.botConfig.debug = live.debug;
    if (typeof live.showToolResults === 'boolean') this.botConfig.showToolResults = live.showToolResults;
    if (live.access) this.botConfig.access = live.access;
    if (Array.isArray(live.groupAdmin?.owners)) {
      this.botConfig.groupAdmin = {
        ...this.botConfig.groupAdmin,
        enabled: false,
        owners: Array.from(new Set([
          ...this.officialOwners,
          ...live.groupAdmin.owners.map((x) => String(x ?? '').trim()).filter(Boolean),
        ])),
      };
    }
  }

  /** 按账号访问策略校验入站消息（通用跨平台：私聊同时匹配 senderId 与 peerId，群聊匹配 peerId） */
  private isAccessAllowed(env: InboundEnvelope): boolean {
    const acc = this.botConfig.access;
    if (!acc) return true;
    if (env.scope === 'c2c') {
      if (acc.c2cMode === 'disabled') return false;
      if (acc.c2cMode === 'allowlist') {
        const allow = Array.isArray(acc.c2cAllow) ? acc.c2cAllow.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
        return allow.includes(env.senderId) || allow.includes(env.peerId);
      }
      return true;
    }
    if (acc.groupMode === 'disabled') return false;
    if (acc.groupMode === 'allowlist') {
      const allow = Array.isArray(acc.groupAllow) ? acc.groupAllow.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
      return allow.includes(env.peerId);
    }
    return true;
  }

  /** 入站消息幂等去重（防止 dsh-im 恢复重投或双路重复触发） */
  private markSeen(messageKey: string): boolean {
    if (!messageKey) return true;
    if (this.seenMessages.has(messageKey)) return false;
    if (this.seenMessages.size >= MAX_SEEN_MSG_KEYS) {
      const oldest = this.seenMessages.values().next().value;
      if (oldest !== undefined) this.seenMessages.delete(oldest);
    }
    this.seenMessages.add(messageKey);
    return true;
  }

  private unmarkSeen(messageKey: string): void {
    if (messageKey) this.seenMessages.delete(messageKey);
  }

  /** 处理一条已认领机器人的入站信封（按会话串行化） */
  async handleEnvelope(env: InboundEnvelope): Promise<{ handled: boolean; reason?: string }> {
    if (this.disposed) return { handled: false, reason: 'disposed' };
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

    let result: { handled: boolean; reason?: string } = { handled: true };
    let caughtError: unknown;
    const state = { committed: false };
    const next = prev
      .catch(() => {})
      .then(async () => {
        try {
          if (this.disposed) {
            result = { handled: false, reason: 'disposed' };
            return;
          }
          if (!this.isAccessAllowed(env)) {
            this.logger.debug?.(`[im-bridge] 访问策略拦截 ${this.satoriId} ${env.scope}:${env.peerId} sender=${env.senderId}`);
            result = { handled: true, reason: 'access-denied' };
            return;
          }
          result = await this.pipeline.dispatch(env, state);
        } catch (err) {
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
    } finally {
      if (this.peerChains.get(peerKey) === next) {
        this.peerChains.delete(peerKey);
      }
    }
    if (caughtError !== undefined) throw caughtError;
    return result;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try { this.stopScheduler?.(); } catch { /* ignore */ }
    this.stopScheduler = undefined;
    try { this.pipeline.dispose(); } catch { /* ignore */ }
    try { flushStickerGate(); } catch { /* ignore */ }
    try { this.unbindStickerGate?.(); } catch { /* ignore */ }
    this.unbindStickerGate = undefined;
    try { clearImageAggregateHooks(this.dataRoot); } catch { /* ignore */ }
    try { removeChannelBridge(this.manager); } catch { /* ignore */ }
    try { unregisterOutboundOwner(this.sender); } catch { /* ignore */ }
    try { registerSessionManager(this.settingsNs, undefined); } catch { /* ignore */ }
    for (const off of this.disposers.splice(0)) {
      try { off(); } catch { /* ignore */ }
    }
    try {
      await this.manager.disposeAll();
    } catch { /* ignore */ }
  }
}
