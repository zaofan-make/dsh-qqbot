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
import type { Logger, ReplyTarget } from '../types.js';
import { SessionManager, type DshAgentRegistry } from '../session/index.js';
import { createOutboundHandler } from '../transport/outbound.js';
import { dataRootOf, stickerDirOf } from '../gateway/data-root.js';
import { loadKnownThreadParents } from '../features/warm-sessions.js';
import { isUncertainNetworkError, registerOutboundOwner, unregisterOutboundOwner } from '../features/ext-outbound.js';
import { registerSessionManager } from '../features/session-registry.js';
import {
  QqApprovalController,
  makeApprovalListener,
  registerApprovalController,
  setApprovalDispatch,
} from '../features/qq-approval.js';
import { QqUserQuestionsController, registerQuestionController } from '../features/qq-user-questions.js';
import { PresetSwitcherController, setPresetCardImpl } from '../features/preset-switcher.js';
import {
  ModelSwitcherController,
  setEffortPickerImpl,
  setModelCardImpl,
  setSessionSwitchPickerImpl,
} from '../features/model-switcher.js';
import { createExtToolInteractionController, type ExtToolInteractionController } from '../features/ext-tool-interaction.js';
import { createCardCallbackController } from '../features/card-callback.js';
import {
  BotplayController,
  registerBotplayController,
  setBotplayCatalogImpl,
  setBotplayTriggerImpl,
} from '../features/botplay.js';
import { readBotplayEvents } from '../features/botplay-store.js';
import { makeExtCaps } from '../features/ext-capabilities.js';
import { buildCommandList } from '../commands/index.js';
import { configureStickerStore } from '../features/sticker-store.js';
import { bindStickerGates, flushStickerGate, initStickerGate } from '../features/sticker-gate.js';
import { configureScheduleStore } from '../features/schedule-store.js';
import { startScheduler } from '../features/scheduler.js';
import { initContextlessStore } from '../features/contextless-store.js';
import { initMsgHistory } from '../features/msg-history.js';
import { clearImageAggregateHooks, initAggregateRegistry, noteOurAttachment, setImageAggregateHooks } from '../features/image-aggregate.js';
import {
  buildGatewayEventScope,
  clearGatewayEventListeners,
  dispatchGatewayEvent,
  setActiveGatewayOwner,
} from '../features/ext-gateway-events.js';
import { removeChannelBridge, setChannelBridge } from '../channel-tools.js';
import { rootOf } from '../shared/root-ctx.js';
import { diagWrite } from '../shared/diag.js';
import { createOfficialImSender, type OfficialImSender } from './sender.js';
import { createOfficialImPipeline, type OfficialImPipelineHandle } from './pipeline.js';
import { extractChatIdFromKey, mapImChatScope } from './envelope.js';
import {
  formatOfficialDataSubdir,
  type ImButtonRespondPayloadLike,
  type ImConnectorDispatchLike,
  type ImCoreBotLike,
  type ImReactionEventLike,
  type ImServiceLike,
  type InboundEnvelope,
} from './types.js';
import { OfficialButtonRegistry } from './buttons.js';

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
const MAX_SEEN_REACTIONS = 1000;
const REACTION_STOP_DEBOUNCE_MS = 3_000;
const MAX_REACTION_DEBOUNCE_ENTRIES = 500;

/** 识别用于「中断当前生成」的表情回应符号（兼容飞书枚举名与通用 Unicode 表情） */
const STOP_REACTION_EMOJIS = new Set([
  '❌', '✖', '✖️', '🛑', '🚫', '❎',
  'crossmark', 'cross_mark', 'x', 'no', 'stop', 'stop_sign', 'octagonal_sign', 'forbidden', 'prohibited',
]);

export function isStopReactionEmoji(raw: string | undefined): boolean {
  const s = String(raw ?? '').trim();
  if (!s) return false;
  return STOP_REACTION_EMOJIS.has(s) || STOP_REACTION_EMOJIS.has(s.toLowerCase());
}

/** 透传给扩展系统（`IM_REACTION` 网关事件）的标准化表情回应载荷 */
export interface OfficialImReactionPayload {
  action: 'added' | 'removed';
  emoji: string;
  platform: string;
  satoriId: string;
  scope: 'group' | 'c2c';
  peerId: string;
  isThread?: boolean;
  parentPeerId?: string;
  parentChatKey?: string;
  rootMessageKey?: string;
  chatKey: string;
  userId: string;
  userName?: string;
  messageId: string;
  messageKey: string;
  sessionId?: string;
  eventId?: string;
  time: number;
}
/** 透传给扩展系统（`IM_SELECT` 网关事件）的标准化下拉/多选控件事件载荷 */
export interface OfficialImSelectPayload {
  controlId: string;
  controlName: string;
  actionData: string;
  multiple: boolean;
  values: string[];
  /** 当前卡片/用户累积的控件状态快照 */
  stateSnapshot: Record<string, boolean | string[]>;
  platform: string;
  satoriId: string;
  scope: 'group' | 'c2c';
  peerId: string;
  isThread?: boolean;
  parentPeerId?: string;
  parentChatKey?: string;
  rootMessageKey?: string;
  chatKey: string;
  userId: string;
  userName?: string;
  messageId?: string;
  messageKey?: string;
  eventId?: string;
  time: number;
}

/** 透传给扩展系统（`IM_CHECK` 网关事件）的标准化复选框勾选事件载荷 */
export interface OfficialImCheckPayload {
  controlId: string;
  controlName: string;
  actionData: string;
  checked: boolean;
  /** 当前卡片/用户累积的控件状态快照 */
  stateSnapshot: Record<string, boolean | string[]>;
  platform: string;
  satoriId: string;
  scope: 'group' | 'c2c';
  peerId: string;
  isThread?: boolean;
  parentPeerId?: string;
  parentChatKey?: string;
  rootMessageKey?: string;
  chatKey: string;
  userId: string;
  userName?: string;
  messageId?: string;
  messageKey?: string;
  eventId?: string;
  time: number;
}

/** 规范化表单提交值（仅保留 string / boolean / string[]，防非法嵌套对象污染） */
function sanitizeFormValues(
  raw: Record<string, unknown> | undefined,
): Record<string, string | boolean | string[]> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string | boolean | string[]> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (typeof v === 'string' || typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = String(v);
    } else if (Array.isArray(v)) {
      out[k] = v.filter((x): x is string => typeof x === 'string');
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 内部交互卡片控制器保留前缀（过期或已结算的回调绝不允许回落为普通聊天喂给 AI） */
const INTERNAL_INTERACTION_PREFIX_RE = /^(?:ps|mdl|eff|msw|ap|q|qf|qc|ext|bpk|bp|bpc):/;
/** 非 QQ 平台在自定义卡片按钮执行命令时同样屏蔽 QQ 专属命令 */
const QQ_ONLY_CARD_COMMANDS = new Set(['panel', '指令面板']);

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
  private readonly approvalController: QqApprovalController;
  private readonly questionController: QqUserQuestionsController;
  private readonly presetSwitcher: PresetSwitcherController;
  private readonly modelSwitcher: ModelSwitcherController;
  private readonly botplayController: BotplayController;
  private readonly extToolInteractionController: ExtToolInteractionController;
  private readonly cardCallbackController: ReturnType<typeof createCardCallbackController>;
  private readonly seenMessages = new Set<string>();
  private readonly seenReactions = new Set<string>();
  private readonly reactionStopDebounce = new Map<string, number>();
  private readonly gwEventScope: { settingsNs: string; appId: string; dataRoot: string };
  private readonly gwHookOwner: { at: number; nonce: string };
  private readonly peerChains = new Map<string, Promise<void>>();
  private readonly disposers: Array<() => void> = [];
  private botplaySweeper: ReturnType<typeof setInterval> | undefined;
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
    this.gwEventScope = buildGatewayEventScope({
      settingsNs: this.settingsNs,
      appId: String(this.botConfig.appId ?? this.selfId),
      dataRoot: dr,
    });
    this.gwHookOwner = { at: Date.now(), nonce: Math.random().toString(36).slice(2, 10) };
    setActiveGatewayOwner(this.gwEventScope, this.gwHookOwner);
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
      dataRoot: dr,
      stickerDir,
      beginTurnMessageTrack: (peerId, scope) => {
        const rec = this.manager?.findByPeer(scope, peerId);
        if (!rec || rec.turnDispatched !== true) return undefined;
        const capturedRec = rec;
        const capturedSeq = rec.turnSeq ?? 0;
        return (messageIds) => {
          if (capturedRec.turnDispatched !== true || (capturedRec.turnSeq ?? 0) !== capturedSeq) return;
          if (this.manager?.findByPeer(scope, peerId) !== capturedRec) return;
          if (!capturedRec.currentTurnMessageIds) capturedRec.currentTurnMessageIds = new Set();
          for (const mid of messageIds) {
            if (capturedRec.currentTurnMessageIds.size >= 64) break;
            if (mid) capturedRec.currentTurnMessageIds.add(mid);
          }
        };
      },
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

    // ★ B3 + M5：注册到 session-registry 与 outbound owner（隔离数据根，确保 QQ 实例实时感知归属且出站桶与渠道能力均按 sender 隔离）
    try { registerSessionManager(this.settingsNs, this.manager); } catch { /* ignore */ }
    try { registerOutboundOwner(dr, this.sender, () => this.sender.channelInfo()); } catch { /* ignore */ }

    const ownersProvider = (): string[] => Array.from(new Set([
      ...this.officialOwners,
      ...((this.botConfig.groupAdmin?.owners ?? []).map((x) => String(x ?? '').trim()).filter(Boolean)),
    ]));

    // ★ 远程审批（approval/request）：与自研 QQ 同源控制器，动态读 live enableApprovals / approvalTimeoutMs
    this.approvalController = new QqApprovalController(
      this.manager,
      this.sender as never,
      this.logger,
      () => this.botConfig.approvalTimeoutMs,
    );
    this.disposers.push(registerApprovalController(this.settingsNs, this.approvalController));
    const myApprovalHandler = ((request: unknown, next: () => Promise<string>) => {
      if (!this.botConfig.enableApprovals) return next();
      const reqAgent = (request as { agent?: unknown }).agent;
      if (!reqAgent || !this.manager.findByAgent(reqAgent as never)) return next();
      return this.approvalController.request(request as never, next as never);
    }) as never;
    this.disposers.push(setApprovalDispatch(this.settingsNs, myApprovalHandler));

    // ★ P1 共享入站管线（防抖 / 冷却 / 价值评分 / 图片聚合 / 表情包收藏 / 扩展 / 全套命令 / 审批与提问文字兜底）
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
      approvalController: this.approvalController,
      getQuestionController: () => this.questionController,
    });
    void this.pipeline.init().catch(() => {});

    // ★ 远程提问卡片（user-questions/request）：ask_user_question → 官方 IM 按钮卡片 + 裸文字 & /答 兜底
    this.questionController = new QqUserQuestionsController(
      this.manager,
      this.sender as never,
      this.logger,
      () => this.botConfig.approvalTimeoutMs || 120000,
      () => (this.botConfig.questionsMode === 'blocking' ? 'blocking' : 'async'),
      (_target, openid) => this.pipeline.lookupUserName(openid) || '',
      () => (this.botConfig.intentQuestionsMode === 'auto-session' || this.botConfig.intentQuestionsMode === 'web-only'
        ? this.botConfig.intentQuestionsMode
        : 'blocking'),
    );
    this.disposers.push(registerQuestionController(this.settingsNs, this.questionController));

    // ★ /preset /presets /model 交互卡片控制器（按 settingsNs 注册，与自研 QQ 互不干扰）
    this.presetSwitcher = new PresetSwitcherController(this.manager, this.sender as never, this.logger, ownersProvider);
    this.disposers.push(setPresetCardImpl(this.settingsNs, (target, scope, peerId, page) =>
      this.presetSwitcher.sendCard(target, scope, peerId, page ?? 0)));

    this.modelSwitcher = new ModelSwitcherController(this.manager, this.sender as never, this.logger, ownersProvider);
    this.disposers.push(setModelCardImpl(this.settingsNs, (target, scope, peerId, page) =>
      this.modelSwitcher.sendCard(target, scope, peerId, page ?? 0)));
    this.disposers.push(setEffortPickerImpl(this.settingsNs, (target, scope, peerId, pick) =>
      this.modelSwitcher.beginEffortPick(target, scope, peerId, pick)));
    this.disposers.push(setSessionSwitchPickerImpl(this.settingsNs, (target, scope, peerId, pick) =>
      this.modelSwitcher.confirmOrApplySwitch(target, scope, peerId, pick)));

    // ★ 扩展工具按钮（ext:）与自定义卡片按钮（bpk:）回调控制器
    const runCardCommand = async (
      cmdName: string,
      target: ReplyTarget,
      actorOpenid?: string,
      eventId?: string,
    ): Promise<string> => {
      if (this.platform !== 'qq' && QQ_ONLY_CARD_COMMANDS.has(String(cmdName).toLowerCase())) {
        return `当前平台暂不支持 QQ 专属命令「/${cmdName}」`;
      }
      const cmdList = buildCommandList({ manager: this.manager, config: this.botConfig, logger: this.logger });
      const cmd = cmdList.find((c) => (Array.isArray(c.name) ? c.name : [c.name]).map(String).includes(cmdName));
      if (!cmd) return `未知指令「${cmdName}」`;
      const cmdObj = { name: cmdName, args: [], raw: '' };
      const fakeCtx = {
        message: {
          ...(eventId ? { id: eventId } : {}),
          kind: target.scope === 'group' ? 'group' : 'c2c',
          peerId: target.targetId,
          senderId: String(actorOpenid ?? ''),
          groupOpenid: target.scope === 'group' ? target.targetId : undefined,
        },
        replyTarget: target,
        command: cmdObj,
        state: { command: cmdObj },
        args: '',
        rawArgs: '',
        bot: { sendMarkdown: async (t: unknown, c: string) => this.sender.sendMarkdown((t as ReplyTarget) || target, c) },
      } as never;
      const authFn = (cmd as { authorized?: (c: unknown) => boolean | string }).authorized;
      if (typeof authFn === 'function') {
        let auth: boolean | string = false;
        try { auth = authFn(fakeCtx); } catch { auth = false; }
        if (auth !== true) return typeof auth === 'string' ? auth : '⚠️ 无权限执行此命令';
      }
      const result = await cmd.handler(fakeCtx as never);
      if (typeof result === 'string') return result;
      if (result && typeof result === 'object') {
        const r = result as { kind?: string; content?: string };
        if (r.kind === 'text' && r.content) return r.content;
      }
      return '';
    };
    this.cardCallbackController = createCardCallbackController({
      dataRoot: dr,
      sendText: async (target, text) => { await this.sender.sendMarkdown((target as ReplyTarget) || target, text); },
      commandExecutor: (cmdName, target, actorOpenid, eventId) =>
        runCardCommand(cmdName, target as ReplyTarget, actorOpenid, eventId),
      logger: this.logger,
    });

    // ★ botplay 互动事件控制器（与自研 QQ 同源，按 settingsNs 独立注册 + 支持热重载条件反注册）
    try {
      const seededBotplay = readBotplayEvents(dr, () => (Array.isArray(this.botConfig.botplayEvents) ? this.botConfig.botplayEvents : []));
      if (Array.isArray(seededBotplay) && seededBotplay.length > 0) {
        this.botConfig.botplayEvents = seededBotplay;
      }
    } catch { /* ignore */ }
    this.botplayController = new BotplayController(
      this.manager,
      this.sender as never,
      this.logger,
      () => readBotplayEvents(dr, () => (Array.isArray(this.botConfig.botplayEvents) ? this.botConfig.botplayEvents : [])),
      ownersProvider,
      () => stickerDir,
      () => dr,
    );
    this.botplayController.setKernel(opts.ctx);
    this.botplayController.setUserNameResolver((_target, openid) => this.pipeline.lookupUserName(openid));
    this.botplayController.setCommandExecutor((cmdName, target, actorOpenid) =>
      runCardCommand(cmdName, target as ReplyTarget, actorOpenid));
    this.disposers.push(registerBotplayController(this.settingsNs, this.botplayController));
    this.disposers.push(setBotplayTriggerImpl(this.settingsNs, (target, eventId, triggererId) =>
      this.botplayController.trigger(target, eventId, triggererId)));
    this.disposers.push(setBotplayCatalogImpl(this.settingsNs, (target, page) =>
      this.botplayController.sendCatalog(target, page)));
    this.botplaySweeper = setInterval(() => {
      try { this.botplayController.sweepExpired(); } catch { /* ignore */ }
    }, 60_000);
    this.botplaySweeper.unref?.();
    this.extToolInteractionController = createExtToolInteractionController({
      dataRoot: dr,
      logger: this.logger,
      makeCtx: ({ toolName, replyTarget, actor, scope, peerId, clickedBefore, cardId, messageId, extFilePath }) => {
        const owners = ownersProvider();
        const rt = replyTarget as { scope?: string; targetId?: string; msgId?: string } | undefined;
        // 飞书等官方 IM 私聊中 interactionEvent.user_openid 是点击者 ou_xxx，而会话按聊天 ID oc_xxx 建档：
        // 统一以已验证的 replyTarget.scope / replyTarget.targetId 作为会话坐标，点击者身份仍保留 actor.openid。
        const effScope: 'group' | 'c2c' = rt?.scope === 'group'
          ? 'group'
          : (rt?.scope === 'c2c' ? 'c2c' : (scope === 'group' ? 'group' : 'c2c'));
        const effPeerId = String(rt?.targetId || peerId || '').trim();
        const peerCtx = this.sender.getPeerContext(effPeerId);
        const currentCardRef = String(messageId || rt?.msgId || '').trim() || undefined;
        const caps = makeExtCaps({
          dataRoot: dr,
          logger: this.logger,
          appId: String(this.botConfig.appId ?? ''),
          appSecret: '',
          settingsNs: this.settingsNs,
          sender: this.sender as never,
          replyTarget,
          ...(currentCardRef ? { currentCardRef } : {}),
          ...(cardId ? { currentCardId: cardId } : {}),
          ...(extFilePath ? { extFilePath } : {}),
          scope: effScope,
          peerId: effPeerId,
          actorOpenid: actor.openid,
          selfName: toolName,
          owners,
          kind: 'tools',
          kernel: opts.ctx,
          peerSessionId: this.manager.sessionIdFor(effScope, effPeerId),
          agent: (this.manager.findByPeer(effScope, effPeerId)?.agent ?? undefined) as never,
          channel: () => this.sender.channelInfo(peerCtx?.chatKey),
        }) as unknown as Record<string, unknown>;
        const actorName = this.pipeline.lookupUserName(actor.openid) || '';
        caps['performer'] = { openid: actor.openid, name: actorName, isOwner: !!actor.openid && owners.includes(actor.openid) };
        caps['clickedBefore'] = clickedBefore;
        return caps;
      },
      sendReceipt: async (target, text) => {
        try { await this.sender.sendMarkdown((target as ReplyTarget) || target, text); } catch { /* ignore */ }
      },
    });

    // 一等官方账号启动定时唤醒调度器（与 QQ 实例同款，按隔离 dataRoot 互不干扰；内部按 live config.schedule 判定）
    if (owned) {
      try {
        this.stopScheduler = startScheduler(this.manager, this.botConfig, this.logger);
      } catch { /* ignore */ }
    }

    const outboundHandler = createOutboundHandler(this.manager, this.sender, this.botConfig, this.logger);
    const eventHost = rootOf(opts.ctx) as unknown as {
      on?: (ev: string, fn: (...args: unknown[]) => unknown, cfg?: { prepend?: boolean }) => (() => void) | void;
    };
    const offEvent = eventHost.on?.('session/event', outboundHandler as (...args: unknown[]) => void);
    if (typeof offEvent === 'function') this.disposers.push(offEvent);
    const offApproval = eventHost.on?.('approval/request', makeApprovalListener(myApprovalHandler) as (...args: unknown[]) => unknown, { prepend: true });
    if (typeof offApproval === 'function') this.disposers.push(offApproval);
    const offQuestion = eventHost.on?.('user-questions/request', (async (request: unknown, next: () => Promise<unknown>) => {
      if (this.botConfig.enableUserQuestions === false) return next();
      const reqAgent = (request as { agent?: unknown }).agent;
      if (!reqAgent || !this.manager.findByAgent(reqAgent as never)) return next();
      try {
        return await this.questionController.request(request as never, next as never);
      } catch (err) {
        this.logger.warn?.(`[im-bridge][questions] request 异常: ${err instanceof Error ? err.message : String(err)}`);
        return next();
      }
    }) as (...args: unknown[]) => unknown, { prepend: true });
    if (typeof offQuestion === 'function') this.disposers.push(offQuestion);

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
    if (typeof live.enableApprovals === 'boolean') this.botConfig.enableApprovals = live.enableApprovals;
    if (typeof live.approvalTimeoutMs === 'number') this.botConfig.approvalTimeoutMs = live.approvalTimeoutMs;
    if (typeof live.enableUserQuestions === 'boolean') this.botConfig.enableUserQuestions = live.enableUserQuestions;
    if (live.questionsMode === 'async' || live.questionsMode === 'blocking') this.botConfig.questionsMode = live.questionsMode;
    if (live.intentQuestionsMode === 'blocking' || live.intentQuestionsMode === 'auto-session' || live.intentQuestionsMode === 'web-only') {
      this.botConfig.intentQuestionsMode = live.intentQuestionsMode;
    }
    if (live.access) this.botConfig.access = live.access;
    if (typeof live.reactionStopGesture === 'boolean') this.botConfig.reactionStopGesture = live.reactionStopGesture;
    if (Array.isArray(live.botplayEvents) && live.botplayEvents.length > 0) {
      this.botConfig.botplayEvents = live.botplayEvents;
    }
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
      const parentId = String(env.parentPeerId ?? env.platformRef?.parentPeerId ?? '').trim();
      return allow.includes(env.peerId) || (Boolean(parentId) && allow.includes(parentId));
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

  /** 启动就绪后触发本认领机器人的持久化投递日志恢复（非阻塞、幂等、2 分钟防诈尸 TTL、复核实时访问策略含话题父群继承与台账兜底） */
  triggerPendingDeliveryRecovery(): void {
    if (this.disposed) return;
    void this.manager.recoverPendingDeliveries({
      isAllowed: (entry) => {
        const pref = entry.replyTarget?.platformRef as { isThread?: unknown; parentPeerId?: unknown } | undefined;
        const prefParent = typeof pref?.parentPeerId === 'string' && pref.parentPeerId.trim()
          ? pref.parentPeerId.trim()
          : undefined;
        const ledgerParent = !prefParent && entry.scope === 'group'
          ? (loadKnownThreadParents(this.dataRoot, stickerDirOf(this.botConfig)).get(`group:${entry.peerId}`) || undefined)
          : undefined;
        const parentPeerId = prefParent || ledgerParent;
        const isThread = pref?.isThread === true || Boolean(ledgerParent);
        return this.isAccessAllowed({
          scope: entry.scope,
          peerId: entry.peerId,
          senderId: entry.senderId ?? '',
          ...(isThread ? { isThread: true } : {}),
          ...(parentPeerId ? { parentPeerId } : {}),
        } as InboundEnvelope);
      },
    }).catch((err) => {
      this.logger.warn?.(
        `[im-bridge][delivery-journal] 启动恢复异常 (${this.satoriId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private markReactionSeen(eventId: string | undefined): boolean {
    const id = String(eventId ?? '').trim();
    if (!id) return true;
    if (this.seenReactions.has(id)) return false;
    if (this.seenReactions.size >= MAX_SEEN_REACTIONS) {
      const oldest = this.seenReactions.values().next().value;
      if (oldest !== undefined) this.seenReactions.delete(oldest);
    }
    this.seenReactions.add(id);
    return true;
  }

  /**
   * 处理官方 IM 表情回应事件（`im/reaction`，DSH 0.4.0+）：
   * 1. 过滤自身回应（`user.self === true` 或等于 `selfId`）与重复 eventId；
   * 2. 强制通过 `isAccessAllowed`（含话题父群继承）；
   * 3. 默认仅被动透传 `IM_REACTION` 到本实例扩展网关事件总线，绝不自动唤醒 AI（零 token 消耗）；
   * 4. 仅在显式开启 `reactionStopGesture` 且同时满足「added + 中断表情 + 在册主人 + 目标消息属于当前活跃回合 + 3s 防抖」
   *    时，执行快捷中断当前生成。
   */
  async handleReaction(ev: ImReactionEventLike): Promise<{ handled: boolean; reason: string }> {
    if (this.disposed) return { handled: false, reason: 'disposed' };
    if (!ev || (ev.action !== 'added' && ev.action !== 'removed') || !ev.emoji || !ev.user?.id) {
      return { handled: false, reason: 'invalid' };
    }
    if (ev.user.self === true || (this.selfId && ev.user.id === this.selfId)) {
      return { handled: false, reason: 'self-reaction' };
    }
    if (!this.markReactionSeen(ev.id)) {
      return { handled: false, reason: 'duplicate' };
    }

    const rawChatType = String(ev.chat?.ref?.type ?? '').trim().toLowerCase();
    const isThread = rawChatType === 'thread';
    const scope = mapImChatScope(ev.chat?.ref?.type);
    const peerId = String(ev.chat?.ref?.id ?? '').trim() || extractChatIdFromKey(ev.chat?.key) || '';
    if (!peerId) return { handled: false, reason: 'missing-peer' };

    const parentPeerId = isThread
      ? (String(ev.chat?.ref?.parent?.id ?? '').trim() || extractChatIdFromKey(ev.chat?.parent))
      : undefined;
    const parentChatKey = isThread
      ? (String(ev.chat?.parent ?? '').trim() || (parentPeerId ? `${this.satoriId}|${parentPeerId}` : undefined))
      : undefined;
    const rootMessageKey = isThread
      ? (String(ev.chat?.rootMessage ?? '').trim()
        || (ev.chat?.ref?.rootMessageId ? `${this.satoriId}|${String(ev.chat.ref.rootMessageId).trim()}` : undefined))
      : undefined;

    if (!this.isAccessAllowed({
      scope,
      peerId,
      senderId: ev.user.id,
      ...(isThread ? { isThread: true } : {}),
      ...(parentPeerId ? { parentPeerId } : {}),
    } as InboundEnvelope)) {
      return { handled: false, reason: 'access-denied' };
    }

    const msgKey = String(ev.message?.key ?? '').trim();
    const msgId = extractChatIdFromKey(msgKey) || msgKey;
    const resolvedName = ev.user.name?.trim() || this.pipeline.lookupUserName(ev.user.id);
    if (ev.user.name?.trim()) {
      try { this.pipeline.rememberUserName(ev.user.id, ev.user.name.trim()); } catch { /* ignore */ }
    }

    const payload: OfficialImReactionPayload = {
      action: ev.action,
      emoji: ev.emoji,
      platform: this.platform,
      satoriId: this.satoriId,
      scope,
      peerId,
      ...(isThread ? { isThread: true } : {}),
      ...(parentPeerId ? { parentPeerId } : {}),
      ...(parentChatKey ? { parentChatKey } : {}),
      ...(rootMessageKey ? { rootMessageKey } : {}),
      chatKey: String(ev.chat?.key || `${this.satoriId}|${peerId}`),
      userId: ev.user.id,
      ...(resolvedName ? { userName: resolvedName } : {}),
      messageId: msgId,
      messageKey: msgKey,
      ...(ev.session ? { sessionId: ev.session } : {}),
      ...(ev.id ? { eventId: ev.id } : {}),
      time: typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : Date.now(),
    };

    // 默认被动透传给扩展事件总线（零 AI 唤醒、零 token 消耗）
    try {
      dispatchGatewayEvent(this.gwEventScope, 'IM_REACTION', payload, this.logger);
    } catch (err) {
      this.logger.warn?.(`[im-bridge][reaction] 扩展事件派发异常: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 可选主人快捷中断手势（默认关）：仅在 added + 中断表情 + 在册主人 + 命中当前活跃回合消息 + 3s 防抖时生效
    if (
      this.botConfig.reactionStopGesture === true
      && ev.action === 'added'
      && isStopReactionEmoji(ev.emoji)
    ) {
      const liveOwners = Array.from(new Set([
        ...this.officialOwners,
        ...((this.botConfig.groupAdmin?.owners ?? []).map((x) => String(x ?? '').trim()).filter(Boolean)),
      ]));
      if (liveOwners.length === 0 || !liveOwners.includes(ev.user.id)) {
        return { handled: true, reason: 'reaction-passthrough' };
      }

      const record = this.manager.findByPeer(scope, peerId);
      // 仅对宿主已真实发车的回合生效（排除尚未调用 followup 的 turnActive 入站预占位）
      if (!record || record.turnDispatched !== true) {
        return { handled: true, reason: 'reaction-passthrough' };
      }

      // 严格校验目标消息归属本会话当前活跃回合，防止误点上一回合或旧历史消息中断正在进行的任务
      const msgChatKey = String(ev.message?.chat?.key ?? '').trim();
      if (msgChatKey && msgChatKey !== payload.chatKey) {
        return { handled: true, reason: 'reaction-passthrough' };
      }
      if (ev.session) {
        if (ev.session !== record.sessionId) {
          return { handled: true, reason: 'reaction-passthrough' };
        }
      } else {
        const isBotMessage = ev.message?.via === 'self' || ev.message?.sender?.self === true;
        if (!isBotMessage) {
          return { handled: true, reason: 'reaction-passthrough' };
        }
      }
      const turnMsgIds = record.currentTurnMessageIds;
      const msgTime = typeof ev.message?.time === 'number' && Number.isFinite(ev.message.time)
        ? ev.message.time
        : undefined;
      if (turnMsgIds && turnMsgIds.size > 0) {
        // 本回合已登记外发消息 ID：必须精确命中本回合发出过的消息（彻底区分相邻回合）
        const idMatched = (Boolean(msgId) && turnMsgIds.has(msgId))
          || (Boolean(msgKey) && turnMsgIds.has(msgKey));
        if (!idMatched) {
          return { handled: true, reason: 'reaction-passthrough' };
        }
      } else {
        // 本回合尚未收到外发消息 ID（如流式首帧尚未落盘）：必须具备有效 turnStartAt 且消息时间 >= turnStartAt（fail-closed，无提前宽限）
        if (typeof record.turnStartAt !== 'number' || msgTime === undefined || msgTime < record.turnStartAt) {
          return { handled: true, reason: 'reaction-passthrough' };
        }
      }

      const now = Date.now();
      const lastStop = this.reactionStopDebounce.get(record.sessionKey) ?? 0;
      if (now - lastStop < REACTION_STOP_DEBOUNCE_MS) {
        return { handled: true, reason: 'reaction-stop-debounced' };
      }
      if (this.reactionStopDebounce.size >= MAX_REACTION_DEBOUNCE_ENTRIES && !this.reactionStopDebounce.has(record.sessionKey)) {
        const oldest = this.reactionStopDebounce.keys().next().value;
        if (oldest !== undefined) this.reactionStopDebounce.delete(oldest);
      }
      this.reactionStopDebounce.set(record.sessionKey, now);

      try {
        record.agent.cancel({ kind: 'user' });
        this.logger.info?.(`[im-bridge][reaction] 主人 ${ev.user.id} 通过 ${ev.emoji} 中断当前生成: key=${record.sessionKey}`);
        const notifyTarget: ReplyTarget = {
          scope,
          targetId: peerId,
          platformRef: {
            chatKey: payload.chatKey,
            messageKey: '',
            chatType: ev.chat?.ref?.type || (scope === 'c2c' ? 'direct' : 'group'),
            ...(isThread ? { isThread: true } : {}),
            ...(parentChatKey ? { parentChatKey } : {}),
            ...(parentPeerId ? { parentPeerId } : {}),
            skipTurnTrack: true,
            via: 'dsh-im',
          } as unknown as Record<string, unknown>,
        };
        void this.sender.sendMarkdown(notifyTarget, '⏹️ 已通过表情回应请求中断当前生成').catch(() => {});
        return { handled: true, reason: 'reaction-stop-triggered' };
      } catch (err) {
        this.logger.warn?.(`[im-bridge][reaction] 中断手势执行失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { handled: true, reason: 'reaction-passthrough' };
  }

  /** 处理一条已认领机器人的入站信封（按会话串行化）；`opts` 供内部调用方感知提交态与出队前权限复核 */
  async handleEnvelope(
    env: InboundEnvelope,
    opts?: {
      state?: { committed: boolean };
      beforeDispatch?: () => { ok: true } | { ok: false; reason: string };
    },
  ): Promise<{ handled: boolean; reason?: string }> {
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
    const state = opts?.state ?? { committed: false };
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
          if (opts?.beforeDispatch) {
            const gate = opts.beforeDispatch();
            if (!gate.ok) {
              this.logger.debug?.(`[im-bridge] 出队复核拦截 ${this.satoriId} ${env.scope}:${env.peerId}: ${gate.reason}`);
              result = { handled: true, reason: gate.reason };
              return;
            }
          }
          result = await this.pipeline.dispatch(env, state);
          // 崩溃遗留 pending 与外层超时提示均不锁死 seenMessages，释放后后续重投仍受 CommandReceiptStore 幂等保护
          if (result.reason?.endsWith('-pending') || result.reason === 'command:new-timeout') {
            this.unmarkSeen(env.messageId);
          }
        } catch (err) {
          // 仅在副作用确定未提交且非不确定投递错误时撤回去重；不确定投递视为可能已提交，保留去重防双发
          if (!state.committed && !isUncertainNetworkError(err)) {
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

  /**
   * 处理官方 IM 交互按钮点击回调（同步校验 + 立即 Toast 回执 + 异步合成入站消息）。
   *
   * 关键时序：
   * - 飞书 `card.action.trigger` 要求在 `callbackAnswerMs`（1.5s）内回执，因此权限、归属、去重与
   *   `respond({ toast })` 都在同步阶段立即完成（绝不等待会话队列或 LLM）；
   * - 仅认领本插件签发前缀（`qqbot:btn:`）的按钮，其它来源的按钮原样放行；
   * - 校验通过后合成 `InboundEnvelope`（`wasMentioned: true`），经 `handleEnvelope` 走完整 P1 管线唤醒 AI。
   */
  handleButtonClick(params: {
    buttonId: string;
    chatKey: string;
    chatType?: string;
    chatName?: string;
    parentChatKey?: string;
    parentPeerId?: string;
    rootMessageKey?: string;
    userId: string;
    userName?: string;
    messageId?: string;
    messageKey?: string;
    eventId?: string;
    time?: number;
    values?: Record<string, unknown>;
    referrer?: unknown;
    via: 'dsh-im' | 'im-core';
    raw?: unknown;
    respond?: (reply: ImButtonRespondPayloadLike) => Promise<void> | void;
  }): { handled: boolean; reason: string; dispatchPromise?: Promise<{ handled: boolean; reason?: string }> } {
    if (this.disposed) return { handled: false, reason: 'disposed' };
    if (!OfficialButtonRegistry.isOurs(params.buttonId)) {
      return { handled: false, reason: 'not-ours' };
    }

    const replyToast = (type: 'info' | 'success' | 'warning' | 'error', content: string): void => {
      if (typeof params.respond !== 'function' || !content) return;
      try {
        const p = params.respond({ toast: { type, content } });
        if (p && typeof (p as Promise<unknown>).catch === 'function') {
          void (p as Promise<unknown>).catch(() => {});
        }
      } catch { /* Toast 回执异常不影响主流程 */ }
    };

    const uid = String(params.userId ?? '').trim();
    if (!uid) {
      replyToast('warning', '无法识别操作者身份');
      return { handled: true, reason: 'button-missing-user' };
    }

    const owners = new Set<string>([
      ...this.officialOwners,
      ...((this.botConfig.groupAdmin?.owners ?? []).map((x) => String(x ?? '').trim()).filter(Boolean)),
    ]);

    const effectiveMsgId = String(params.messageId || extractChatIdFromKey(params.messageKey) || '').trim() || undefined;
    const cleanFormValues = sanitizeFormValues(params.values);
    const formValueSig = params.values !== undefined
      ? (() => {
          if (!cleanFormValues) return '__empty__';
          const sorted = Object.keys(cleanFormValues).sort().map((k) => [k, cleanFormValues[k]]);
          return JSON.stringify(sorted);
        })()
      : undefined;

    const verified = this.sender.buttonRegistry.verifyClick({
      buttonId: params.buttonId,
      chatKey: params.chatKey,
      userId: uid,
      messageId: effectiveMsgId,
      eventId: params.eventId,
      ...(formValueSig !== undefined ? { valueSignature: formValueSig } : {}),
      owners,
    });

    if (!verified.ok) {
      if (verified.code === 'not-ours') return { handled: false, reason: 'not-ours' };
      // 同 eventId 重复投递无需重复回执；短窗口新点击（rate-limited）必须同步回执 Toast 结束平台 3s 回调窗口
      if (verified.code === 'duplicate-event') return { handled: true, reason: 'button-duplicate' };
      if (verified.toast) {
        replyToast(verified.code === 'forbidden' ? 'warning' : 'info', verified.toast);
      }
      this.logger.debug?.(
        `[im-bridge] 拒绝按钮回调 (${this.satoriId} ${params.chatKey} btn=${params.buttonId} user=${uid}): ${verified.code}`,
      );
      return { handled: true, reason: `button-${verified.code}` };
    }

    const rec = verified.record;
    const now = params.time ?? Date.now();
    const synthMsgId = `btn:${params.eventId || `${now}:${rec.id}:${params.userId}`}`;
    const isThreadBtn = String(params.chatType ?? '').trim().toLowerCase() === 'thread';
    const btnParentPeerId = isThreadBtn
      ? (String(params.parentPeerId ?? '').trim() || extractChatIdFromKey(params.parentChatKey))
      : undefined;
    const btnParentChatKey = isThreadBtn
      ? (String(params.parentChatKey ?? '').trim() || (btnParentPeerId ? `${this.satoriId}|${btnParentPeerId}` : undefined))
      : undefined;
    const btnRootMessageKey = isThreadBtn && params.rootMessageKey ? String(params.rootMessageKey).trim() : undefined;
    // 仅在存在真实平台消息标识时写入 platformRef.messageKey；缺失时留空，绝不把 synthMsgId 传作平台引用 quote
    const realMessageKey = params.messageKey || (effectiveMsgId ? `${this.satoriId}|${effectiveMsgId}` : '');
    const env: InboundEnvelope = {
      platform: this.platform,
      satoriId: this.satoriId,
      selfId: this.selfId,
      scope: rec.scope,
      peerId: rec.peerId,
      ...(isThreadBtn ? { isThread: true } : {}),
      ...(btnParentChatKey ? { parentChatKey: btnParentChatKey } : {}),
      ...(btnParentPeerId ? { parentPeerId: btnParentPeerId } : {}),
      ...(btnRootMessageKey ? { rootMessageKey: btnRootMessageKey } : {}),
      messageId: synthMsgId,
      senderId: uid,
      ...(params.userName && params.userName.trim() ? { senderName: params.userName.trim() } : {}),
      text: rec.actionData,
      rawText: rec.actionData,
      media: [],
      // 用户主动点击机器人发出的交互按钮，视为明确互动，即使群聊开启 requireMention 也直接唤醒
      wasMentioned: true,
      addressed: true,
      mentionsAll: false,
      timestamp: now,
      platformRef: {
        chatKey: params.chatKey,
        messageKey: realMessageKey,
        ...(params.chatType ? { chatType: params.chatType } : {}),
        ...(params.chatName ? { chatName: params.chatName } : {}),
        ...(params.referrer !== undefined ? { referrer: params.referrer } : {}),
        ...(isThreadBtn ? { isThread: true } : {}),
        ...(btnParentChatKey ? { parentChatKey: btnParentChatKey } : {}),
        ...(btnParentPeerId ? { parentPeerId: btnParentPeerId } : {}),
        ...(btnRootMessageKey ? { rootMessageKey: btnRootMessageKey } : {}),
        via: params.via,
        buttonId: rec.id,
        buttonActionType: rec.actionType,
        ...(cleanFormValues ? { formValues: cleanFormValues } : {}),
      },
      raw: params.raw,
    };

    // 同步核对账号访问策略（私聊/群聊白名单或禁用），被拒时按代次撤销本次点击去重并立刻给 Toast 阻断入站
    if (!this.isAccessAllowed(env)) {
      this.sender.buttonRegistry.unmarkClick(verified.eventId, verified.clickKey, verified.clickToken);
      replyToast('warning', '当前会话未开启交互权限');
      this.logger.debug?.(`[im-bridge] 按钮回调被访问策略拦截: ${this.satoriId} ${rec.scope}:${rec.peerId} user=${uid}`);
      return { handled: true, reason: 'button-access-denied' };
    }

    // 同步回执原生 Toast（0ms 延迟，确保稳稳落在飞书 1.5s 回调窗口内）：
    // 默认用 info 文案「已收到」区分点击受理与会话执行，不提前谎称动作已处理完成
    const okToast = rec.toast || `已收到「${rec.label}」`;
    replyToast('info', okToast);

    // 刷新路由上下文（不覆写 lastMessageKey），保证控制器回执/翻页卡片始终能找到目标 chatKey
    this.sender.rememberInboundContext(env, { updateLastMessage: false });
    if (params.userName && params.userName.trim()) {
      this.pipeline.rememberUserName(uid, params.userName.trim());
    }

    const checkLivePermission = (): { ok: true } | { ok: false; reason: string } => {
      // 出队前同步复核账号访问策略（防排队期间热禁用聊天或收紧白名单后旧点击继续改设置/结算审批）
      if (!this.isAccessAllowed(env)) {
        return { ok: false, reason: 'button-access-denied' };
      }
      // 出队执行前复核按钮是否仍在注册表中（防止排队期间前一次原地翻页/终态编辑已吊销该旧页按钮；内部按钮与普通按钮统一生效）
      if (!this.sender.buttonRegistry.get(rec.id)) {
        return { ok: false, reason: 'button-revoked' };
      }
      const liveOwners = new Set<string>([
        ...this.officialOwners,
        ...((this.botConfig.groupAdmin?.owners ?? []).map((x) => String(x ?? '').trim()).filter(Boolean)),
      ]);
      const recheck = OfficialButtonRegistry.checkPermission(rec.permission, uid, liveOwners);
      return recheck.ok ? { ok: true } : { ok: false, reason: 'button-permission-revoked' };
    };

    const dispatchState = { committed: false };
    const isInternalInteraction = rec.actionType === 1 && INTERNAL_INTERACTION_PREFIX_RE.test(rec.actionData);
    const runButtonDispatch = async (): Promise<{ handled: boolean; reason?: string }> => {
      // 内部交互卡片回调（ps:/mdl:/eff:/msw:/ap:/q:/qc:/ext:/bpk:）统一挂入按会话 peerChains 串行执行：
      // 既消除多题卡片连点并发竞态，又确保过期/已结算卡片绝不回落 handleEnvelope 把内部编码喂给 AI！
      if (isInternalInteraction) {
        const peerKey = `${rec.scope}:${rec.peerId}`;
        const prev = this.peerChains.get(peerKey) ?? Promise.resolve();
        let outcome: { handled: boolean; reason?: string } = { handled: true, reason: 'button-interaction-stale' };
        let caughtErr: unknown;
        const next = prev
          .catch(() => {})
          .then(async () => {
            try {
              if (this.disposed) {
                outcome = { handled: false, reason: 'disposed' };
                return;
              }
              const permGate = checkLivePermission();
              if (!permGate.ok) {
                outcome = { handled: true, reason: permGate.reason };
                return;
              }
              // 若点击人尚未命中名字缓存（如从未发过言的群友首次点卡），在 0ms Toast 回执之后按统一跨平台解析器补查真名
              if (!this.pipeline.lookupUserName(uid)) {
                try { await this.pipeline.enrichEnvelope(env); } catch { /* 查名失败不影响按钮执行 */ }
              }
              const interactionEvent = {
                id: params.eventId || synthMsgId,
                ...(effectiveMsgId ? { message_id: effectiveMsgId } : {}),
                type: 11,
                data: {
                  type: 11,
                  resolved: {
                    button_data: rec.actionData,
                    ...(cleanFormValues ? { form_values: cleanFormValues } : {}),
                  },
                },
                ...(rec.scope === 'group'
                  ? { group_openid: rec.peerId, group_member_openid: uid }
                  : { user_openid: uid }),
              };
              const replyTarget: ReplyTarget = {
                scope: rec.scope,
                targetId: rec.peerId,
                ...(effectiveMsgId ? { msgId: effectiveMsgId } : {}),
              };
              let consumed = false;
              consumed = await this.presetSwitcher.handleInteraction(interactionEvent, replyTarget, rec.scope, rec.peerId);
              if (!consumed) consumed = await this.modelSwitcher.handleInteraction(interactionEvent, replyTarget, rec.scope, rec.peerId);
              if (!consumed) consumed = await this.approvalController.handleInteraction(interactionEvent, replyTarget);
              if (!consumed) consumed = await this.questionController.handleInteraction(interactionEvent, replyTarget);
              if (!consumed) consumed = await this.extToolInteractionController.handleInteraction(interactionEvent, replyTarget);
              if (!consumed) consumed = await this.botplayController.handleInteraction(interactionEvent, replyTarget);
              if (!consumed) consumed = await this.cardCallbackController.handleInteraction(interactionEvent, replyTarget);
              dispatchState.committed = true;
              if (consumed) {
                outcome = { handled: true, reason: 'button-interaction-consumed' };
                return;
              }
              // 内部前缀按钮未被任何控制器消费（例如提问/审批已结束或已超时）：发轻量提示并终止，绝不喂给 AI
              try {
                await this.sender.sendMarkdown(replyTarget, '该卡片操作已过期或已处理，请重新触发~');
              } catch { /* 提示发送失败不致命 */ }
              outcome = { handled: true, reason: 'button-interaction-stale' };
            } catch (err) {
              caughtErr = err;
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
        if (caughtErr !== undefined) throw caughtErr;
        return outcome;
      }
      return await this.handleEnvelope(env, {
        state: dispatchState,
        // 出队执行前实时复核当前主人名单与按钮权限，确保热移除主人后尚未执行的仅主人按钮立即失效
        beforeDispatch: checkLivePermission,
      });
    };

    const dispatchPromise = runButtonDispatch()
      .then((res) => {
        // 若排队期间运行时已释放（未实际提交），按代次撤销按钮点击去重便于恢复后重按
        if (!dispatchState.committed && !res.handled && res.reason === 'disposed') {
          this.sender.buttonRegistry.unmarkClick(verified.eventId, verified.clickKey, verified.clickToken);
        }
        return res;
      })
      .catch((err) => {
        // 仅在确定未提交且非不确定投递错误时按代次撤销按钮去重；不确定投递视为可能已提交，保留两层去重防双发
        if (!dispatchState.committed && !isUncertainNetworkError(err)) {
          this.sender.buttonRegistry.unmarkClick(verified.eventId, verified.clickKey, verified.clickToken);
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error?.(`[im-bridge] 处理按钮点击入站异常 (${this.satoriId} ${rec.id}): ${msg}`);
        console.error(`[im-bridge] 处理按钮点击入站异常 (${this.satoriId} ${rec.id}): ${msg}`);
        return { handled: false, reason: 'button-dispatch-error' };
      });

    return { handled: true, reason: 'button-dispatched', dispatchPromise };
  }

  /**
   * 处理独立 `im/select`（下拉单/多选）交互事件：
   * - 同步完成前缀隔离、会话校验、按 `(controlId, userId, valueSignature)` 细粒度防抖、权限校验与访问控制；
   * - 0ms 同步回执原生 Toast（稳落飞书 1.5s/3s 窗口）；
   * - 更新服务端有界带 TTL 的 `controlStates` 并被动派发 `IM_SELECT` 扩展网关事件（零 AI 唤醒、零 Token）。
   */
  handleSelectEvent(params: {
    controlId: string;
    values: readonly string[];
    chatKey: string;
    chatType?: string;
    parentChatKey?: string;
    parentPeerId?: string;
    rootMessageKey?: string;
    userId: string;
    userName?: string;
    messageId?: string;
    messageKey?: string;
    eventId?: string;
    time?: number;
    respond?: (reply: ImButtonRespondPayloadLike) => Promise<void> | void;
  }): { handled: boolean; reason: string; stateSnapshot?: Record<string, boolean | string[]> } {
    return this.handleStandaloneControlEvent({ ...params, kind: 'select' });
  }

  /**
   * 处理独立 `im/check`（复选框勾选）交互事件：
   * - 细粒度按 `(controlId, userId, checked)` 防抖，支持 1 秒内连勾多个复选框零误拦；
   * - 0ms 同步回执原生 Toast，更新 `controlStates` 并被动派发 `IM_CHECK` 扩展网关事件（零 AI 唤醒）。
   */
  handleCheckEvent(params: {
    controlId: string;
    checked: boolean;
    chatKey: string;
    chatType?: string;
    parentChatKey?: string;
    parentPeerId?: string;
    rootMessageKey?: string;
    userId: string;
    userName?: string;
    messageId?: string;
    messageKey?: string;
    eventId?: string;
    time?: number;
    respond?: (reply: ImButtonRespondPayloadLike) => Promise<void> | void;
  }): { handled: boolean; reason: string; stateSnapshot?: Record<string, boolean | string[]> } {
    return this.handleStandaloneControlEvent({ ...params, kind: 'check' });
  }

  private handleStandaloneControlEvent(params: (
    | { kind: 'select'; values: readonly string[]; checked?: undefined }
    | { kind: 'check'; checked: boolean; values?: undefined }
  ) & {
    controlId: string;
    chatKey: string;
    chatType?: string;
    parentChatKey?: string;
    parentPeerId?: string;
    rootMessageKey?: string;
    userId: string;
    userName?: string;
    messageId?: string;
    messageKey?: string;
    eventId?: string;
    time?: number;
    respond?: (reply: ImButtonRespondPayloadLike) => Promise<void> | void;
  }): { handled: boolean; reason: string; stateSnapshot?: Record<string, boolean | string[]> } {
    if (this.disposed) return { handled: false, reason: 'disposed' };
    const isOurs = params.kind === 'select'
      ? OfficialButtonRegistry.isOurSelect(params.controlId)
      : OfficialButtonRegistry.isOurCheck(params.controlId);
    if (!isOurs) return { handled: false, reason: 'not-ours' };

    const replyToast = (type: 'info' | 'success' | 'warning' | 'error', content: string): void => {
      if (typeof params.respond !== 'function' || !content) return;
      try {
        const p = params.respond({ toast: { type, content } });
        if (p && typeof (p as Promise<unknown>).catch === 'function') {
          void (p as Promise<unknown>).catch(() => {});
        }
      } catch { /* Toast 回执异常不影响主流程 */ }
    };

    const uid = String(params.userId ?? '').trim();
    if (!uid) {
      replyToast('warning', '无法识别操作者身份');
      return { handled: true, reason: `${params.kind}-missing-user` };
    }

    const cleanValues = params.kind === 'select'
      ? (Array.isArray(params.values) ? params.values.map((v) => String(v ?? '').trim()).filter(Boolean) : [])
      : undefined;
    const valueSignature = params.kind === 'select'
      ? `sel:${[...(cleanValues ?? [])].sort().join('\0')}`
      : `chk:${params.checked ? '1' : '0'}`;

    const owners = new Set<string>([
      ...this.officialOwners,
      ...((this.botConfig.groupAdmin?.owners ?? []).map((x) => String(x ?? '').trim()).filter(Boolean)),
    ]);

    const effectiveMsgId = String(params.messageId || extractChatIdFromKey(params.messageKey) || '').trim() || undefined;
    const verified = this.sender.buttonRegistry.verifyControlEvent({
      controlId: params.controlId,
      kind: params.kind,
      valueSignature,
      chatKey: params.chatKey,
      userId: uid,
      messageId: effectiveMsgId,
      eventId: params.eventId,
      owners,
    });

    if (!verified.ok) {
      if (verified.code === 'not-ours') return { handled: false, reason: 'not-ours' };
      if (verified.code === 'duplicate-event') return { handled: true, reason: `${params.kind}-duplicate` };
      if (verified.toast) {
        replyToast(verified.code === 'forbidden' ? 'warning' : 'info', verified.toast);
      }
      return { handled: true, reason: `${params.kind}-${verified.code}` };
    }

    const rec = verified.record;
    const isThread = String(params.chatType ?? '').trim().toLowerCase() === 'thread';
    const parentPeerId = isThread
      ? (String(params.parentPeerId ?? '').trim() || extractChatIdFromKey(params.parentChatKey))
      : undefined;
    const parentChatKey = isThread
      ? (String(params.parentChatKey ?? '').trim() || (parentPeerId ? `${this.satoriId}|${parentPeerId}` : undefined))
      : undefined;
    const rootMessageKey = isThread && params.rootMessageKey ? String(params.rootMessageKey).trim() : undefined;

    if (!this.isAccessAllowed({
      scope: rec.scope,
      peerId: rec.peerId,
      senderId: uid,
      ...(isThread ? { isThread: true } : {}),
      ...(parentPeerId ? { parentPeerId } : {}),
    } as InboundEnvelope)) {
      this.sender.buttonRegistry.unmarkClick(verified.eventId, verified.clickKey, verified.clickToken);
      replyToast('warning', '当前会话未开启交互权限');
      return { handled: true, reason: `${params.kind}-access-denied` };
    }

    const now = typeof params.time === 'number' && Number.isFinite(params.time) ? params.time : Date.now();
    const controlName = rec.controlName || rec.id;
    // 优先按真实消息 ID 隔离整卡快照；缺失消息 ID 时按控件自身 ID 独立隔离，绝不混入共享 '__chat__' 造成跨卡串台
    const stateCardKey = effectiveMsgId || `ctrl:${rec.id}`;
    const stateSnapshot = params.kind === 'select'
      ? this.sender.controlStates.setSelect(params.chatKey, stateCardKey, uid, controlName, cleanValues ?? [], now)
      : this.sender.controlStates.setCheck(params.chatKey, stateCardKey, uid, controlName, params.checked === true, now);

    const okToast = rec.toast
      || (params.kind === 'select'
        ? '已更新选择'
        : (params.checked ? `已勾选「${rec.label}」` : `已取消「${rec.label}」`));
    replyToast('info', okToast);

    const resolvedName = params.userName?.trim() || this.pipeline.lookupUserName(uid);
    if (params.userName?.trim()) {
      try { this.pipeline.rememberUserName(uid, params.userName.trim()); } catch { /* ignore */ }
    }

    const basePayload = {
      controlId: rec.id,
      controlName,
      actionData: rec.actionData,
      stateSnapshot,
      platform: this.platform,
      satoriId: this.satoriId,
      scope: rec.scope,
      peerId: rec.peerId,
      ...(isThread ? { isThread: true } : {}),
      ...(parentPeerId ? { parentPeerId } : {}),
      ...(parentChatKey ? { parentChatKey } : {}),
      ...(rootMessageKey ? { rootMessageKey } : {}),
      chatKey: params.chatKey,
      userId: uid,
      ...(resolvedName ? { userName: resolvedName } : {}),
      ...(effectiveMsgId ? { messageId: effectiveMsgId } : {}),
      ...(params.messageKey ? { messageKey: params.messageKey } : {}),
      ...(params.eventId ? { eventId: params.eventId } : {}),
      time: now,
    };

    try {
      if (params.kind === 'select') {
        const payload: OfficialImSelectPayload = {
          ...basePayload,
          multiple: rec.multiple === true,
          values: [...(cleanValues ?? [])],
        };
        dispatchGatewayEvent(this.gwEventScope, 'IM_SELECT', payload, this.logger);
      } else {
        const payload: OfficialImCheckPayload = {
          ...basePayload,
          checked: params.checked === true,
        };
        dispatchGatewayEvent(this.gwEventScope, 'IM_CHECK', payload, this.logger);
      }
    } catch (err) {
      this.logger.warn?.(`[im-bridge][${params.kind}] 扩展事件派发异常: ${err instanceof Error ? err.message : String(err)}`);
    }

    return { handled: true, reason: `${params.kind}-handled`, stateSnapshot };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try { this.sender.buttonRegistry.clear(); } catch { /* ignore */ }
    try { this.sender.controlStates.clear(); } catch { /* ignore */ }
    try { this.stopScheduler?.(); } catch { /* ignore */ }
    this.stopScheduler = undefined;
    try { this.approvalController.dispose(); } catch { /* ignore */ }
    try { this.questionController.dispose(); } catch { /* ignore */ }
    try { this.botplayController.clear(); } catch { /* ignore */ }
    if (this.botplaySweeper) {
      clearInterval(this.botplaySweeper);
      this.botplaySweeper = undefined;
    }
    try { this.pipeline.dispose(); } catch { /* ignore */ }
    try { clearGatewayEventListeners(this.gwEventScope, this.gwHookOwner); } catch { /* ignore */ }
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
