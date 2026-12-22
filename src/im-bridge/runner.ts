/**
 * 单个被认领官方 IM 机器人的 P0 运行时：
 * - 独立 per-chat `SessionManager`（sessionKey = `im:{platform}:{selfId}:{scope}:{peerId}`）
 * - 独立 `dataRoot`（避免与 QQ 实例共享 `model-prefs.json` 导致跨实例误判与 `pre-step` 串台）
 * - 显式设定 `outboundMode: 'adaptive'`、`webTurnSilent: false`（绝不盲目继承抢占 QQ 实例的 `silent`/`nothink`！）
 * - 优先读取官方 `imConnector` 对应 bot 的 `access.dispatch.{cwd, agentPreset, provider, model}`
 * - 复用 `createOutboundHandler` 自动出站（正文 + `[MEDIA:...|localPath]` + 本地 markdown 图片 → `file://`）
 * - 内置斜杠命令（`/help` / `/new` / `/status` / `/stop` / `/im-send-file`），压赢 `im-session-commands`
 * - `/im-send-file` 严格 fail-closed（仅在显式开启开关且官方 bot.owner / DSH_QQBOT_IM_OWNERS 命中时放行）
 */
import type { Context } from '@deepseek-ai/cordis';
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm';
import { existsSync, statSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import type { ImQQBotConfig } from '../config.js';
import type { Logger, ReplyTarget } from '../types.js';
import { SessionManager, type DshAgentRegistry } from '../session/index.js';
import { clearTurnActive, healStuckTurn, markTurnActive, markTurnDispatched } from '../session/turn-activity.js';
import { createOutboundHandler } from '../transport/outbound.js';
import { dataRootOf } from '../gateway/data-root.js';
import { registerOutboundOwner } from '../features/ext-outbound.js';
import { registerSessionManager } from '../features/session-registry.js';
import { appendGroupMember, appendLedger } from '../features/chat-ledger.js';
import { removeChannelBridge, setChannelBridge } from '../channel-tools.js';
import { rootOf } from '../shared/root-ctx.js';
import { diagWrite } from '../shared/diag.js';
import { createOfficialImSender, type OfficialImSender } from './sender.js';
import type {
  ImConnectorDispatchLike,
  ImCoreBotLike,
  ImMessageEventLike,
  ImServiceLike,
  InboundEnvelope,
} from './types.js';

export interface ClaimedBotRuntimeOptions {
  ctx: Context;
  agents: DshAgentRegistry;
  baseConfig: ImQQBotConfig;
  satoriId: string;
  platform: string;
  selfId: string;
  label?: string;
  /** 官方 imConnector 记录的创建者平台 userId（如飞书 ou_xxx），用于 fail-closed 鉴权 */
  owner?: string;
  /** 官方 imConnector 记录的 dispatch 配置（cwd / agentPreset / provider / model） */
  dispatch?: ImConnectorDispatchLike;
  getIm: () => ImServiceLike | undefined;
  getFallbackBot?: () => ImCoreBotLike | undefined;
  logger: Logger;
  requireMention?: boolean;
  /** true = 本运行体本身就是独立一等 `transport: 'official-im'` 账号，直接使用自身 settingsNs/cwd/dataRoot/outboundMode/requireMention */
  ownedByInstance?: boolean;
  env?: NodeJS.ProcessEnv;
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.opus', '.m4a', '.amr', '.silk']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi']);

function inferFileMediaKind(filePath: string): 'image' | 'voice' | 'video' | 'file' {
  const ext = extname(filePath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'voice';
  if (VIDEO_EXTS.has(ext)) return 'video';
  return 'file';
}

function platformDisplayName(platform: string): string {
  const p = platform.toLowerCase();
  if (p === 'lark' || p === 'feishu') return '飞书';
  if (p === 'qq') return 'QQ';
  return platform;
}

function extractFormatBlocks(formatted: unknown): ContentBlock[] {
  const list = Array.isArray(formatted)
    ? formatted
    : (formatted && typeof formatted === 'object' && Array.isArray((formatted as { content?: unknown }).content)
      ? (formatted as { content: unknown[] }).content
      : []);
  const out: ContentBlock[] = [];
  for (const blk of list) {
    if (blk && typeof blk === 'object' && (blk as { type?: string }).type !== 'text') {
      out.push(blk as ContentBlock);
    }
  }
  return out;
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
  private readonly seenMessages = new Set<string>();
  private readonly peerChains = new Map<string, Promise<void>>();
  private readonly disposers: Array<() => void> = [];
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

    // 一等账号自带独立 dataRoot（来自账号页/自有设置）；环境变量寄生模式隔离到子目录，防止与 QQ 共享 model-prefs.json
    const baseRoot = dataRootOf({ ...opts.baseConfig, cwd: chosenCwd });
    const isolatedDataRoot = owned ? baseRoot : join(baseRoot, 'im-bridge', `${opts.platform}-${safeId}`);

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
    try { setChannelBridge({ manager: this.manager, sender: this.sender }); } catch { /* ignore */ }
    try {
      void (this.manager as unknown as { ensureGroupRules?: (r?: unknown) => Promise<void> })
        .ensureGroupRules?.(undefined)?.catch?.(() => {});
    } catch { /* ignore */ }

    // ★ B3 + M5：注册到 session-registry 与 outbound owner（隔离数据根，确保 QQ 实例实时感知归属且出站桶确定）
    try { registerSessionManager(this.settingsNs, this.manager); } catch { /* ignore */ }
    try { registerOutboundOwner(dataRootOf(this.botConfig), this.sender); } catch { /* ignore */ }

    const outboundHandler = createOutboundHandler(this.manager, this.sender, this.botConfig, this.logger);
    const eventHost = rootOf(opts.ctx) as unknown as {
      on?: (ev: string, fn: (...args: unknown[]) => void) => (() => void) | void;
    };
    const offEvent = eventHost.on?.('session/event', outboundHandler as (...args: unknown[]) => void);
    if (typeof offEvent === 'function') this.disposers.push(offEvent);

    const bootLine = `[im-bridge] 运行时就绪: ${this.label} (${this.satoriId}) cwd=${chosenCwd || process.cwd()} preset=${this.botConfig.preset || '(default)'} outboundMode=${this.botConfig.outboundMode} dataRoot=${isolatedDataRoot}`;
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
    if (live.schedule) this.botConfig.schedule = live.schedule;
    if (live.visibility) this.botConfig.visibility = live.visibility;
    if (typeof live.archiveOnNewSession === 'boolean') this.botConfig.archiveOnNewSession = live.archiveOnNewSession;
    if (typeof live.sessionIdleTimeoutMin === 'number') this.botConfig.sessionIdleTimeoutMin = live.sessionIdleTimeoutMin;
    if (typeof live.stripTimeHead === 'boolean') this.botConfig.stripTimeHead = live.stripTimeHead;
    if (typeof live.turnErrorMode === 'string') this.botConfig.turnErrorMode = live.turnErrorMode;
    if (typeof live.toolErrorMode === 'string') this.botConfig.toolErrorMode = live.toolErrorMode;
  }

  /** 构建标准化的 ReplyTarget（附带官方 platformRef） */
  private buildReplyTarget(env: InboundEnvelope): ReplyTarget {
    return {
      scope: env.scope,
      targetId: env.peerId,
      msgId: env.messageId || undefined,
      platformRef: env.platformRef as unknown as Record<string, unknown>,
    };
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
    if (!this.markSeen(env.messageId)) {
      this.logger.debug?.(`[im-bridge] 跳过重复消息: ${env.messageId}`);
      return { handled: true, reason: 'duplicate' };
    }

    this.sender.rememberInboundContext(env);
    const peerKey = `${env.scope}:${env.peerId}`;
    const prev = this.peerChains.get(peerKey) ?? Promise.resolve();

    let result: { handled: boolean; reason?: string } = { handled: true };
    let caughtError: unknown;
    const next = prev
      .catch(() => {})
      .then(async () => {
        try {
          result = await this.processEnvelopeSerial(env);
        } catch (err) {
          // 瞬态失败时撤回去重记账，允许上游重投或重试
          this.unmarkSeen(env.messageId);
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

  private async processEnvelopeSerial(env: InboundEnvelope): Promise<{ handled: boolean; reason?: string }> {
    if (this.disposed) return { handled: false, reason: 'disposed' };

    const replyTarget = this.buildReplyTarget(env);
    const sessionKey = `im:${this.platform}:${this.selfId}:${env.scope}:${env.peerId}`;

    // 0. 登记聊天台账（供 Dock 侧栏 / 定时任务对象选择器自动发现飞书群与私聊）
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
    } catch { /* 台账写入失败不阻断入站 */ }

    // 1. 斜杠命令优先拦截（压过官方 im-session-commands，避免命中官方空会话）
    if (env.command && (env.scope === 'c2c' || env.wasMentioned || this.botConfig.requireMention === false)) {
      const cmdHandled = await this.tryHandleCommand(env, replyTarget, sessionKey);
      if (cmdHandled) return { handled: true, reason: `command:${env.command.name}` };
    }

    // 2. 群聊 @ 门控：未 @ 且配置 requireMention 时不唤醒模型，但仍返回 handled 防止官方 ImDispatcher 误接
    if (env.scope === 'group' && this.botConfig.requireMention !== false && !env.wasMentioned) {
      this.logger.debug?.(`[im-bridge] 群聊未 @，静默拦截防官方双回 (${env.platformRef.chatKey})`);
      return { handled: true, reason: 'group-unmentioned' };
    }

    // 3. 组装多模态内容块（正文 + 引用原文 + 飞书入站图片）
    const blocks = await this.buildUserBlocks(env);
    if (blocks.length === 0) return { handled: true, reason: 'empty' };

    // 4. 按会话独立路由（每群 / 每私聊独立 DSH session，绝不共用官方单会话）
    const rec = await this.manager.getOrCreate(env.scope, env.peerId, env.senderId, replyTarget);
    healStuckTurn(rec);

    const userMsg = createUserMessage({
      content: blocks,
      source: { kind: 'user' as const },
    });

    // ★ M7：先判 busy 再决定是否改写回合归属与 replyTarget，绝不在忙回合中途篡改正在运行的发送者与引用目标！
    const busy = rec.turnDispatched === true;
    rec.lastInboundAt = Date.now();

    if (busy) {
      if (rec.turnOrigin !== 'qq') rec.interjectLifted = true;
      const busyMode = this.manager.effectiveBusySendMode(env.scope, env.peerId).mode;
      const ag = rec.agent as { steer?: (m: unknown) => void; inject?: (m: unknown) => void; followup: (m: unknown) => void };
      if (busyMode === 'interject' && typeof ag.steer === 'function') {
        ag.steer(userMsg);
        return { handled: true, reason: 'steered' };
      }
      if (busyMode === 'interject' && typeof ag.inject === 'function') {
        ag.inject(userMsg);
        return { handled: true, reason: 'injected' };
      }
      ag.followup(userMsg);
      return { handled: true, reason: 'queued-followup' };
    }

    // 空闲新开回合：绑定本回合目标与发送者，并完整复位跨回合残留权限标记
    rec.replyTarget = replyTarget;
    rec.turnOrigin = 'qq';
    rec.turnSenderId = env.senderId || undefined;
    rec.panelTurnAuthorized = false;
    rec.interjectLifted = false;
    rec.turnStartAt = Date.now();
    try { this.manager.clearWebDirectTurn(rec.sessionId); } catch { /* ignore */ }

    markTurnActive(rec);
    markTurnDispatched(rec);
    try {
      rec.agent.followup(userMsg);
    } catch (err) {
      clearTurnActive(rec);
      throw err;
    }
    return { handled: true, reason: 'dispatched' };
  }

  private async tryHandleCommand(
    env: InboundEnvelope,
    replyTarget: ReplyTarget,
    sessionKey: string,
  ): Promise<boolean> {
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
      const outcome = await this.manager.startNewSession(
        env.scope,
        env.peerId,
        false,
        undefined,
        { replyTarget, senderId: env.senderId },
      );
      if (outcome === 'failed') {
        await this.sender.sendMarkdown(
          replyTarget,
          `❌ 开启新会话失败：${this.manager.lastCreateError || '请稍后重试'}`,
        );
        return true;
      }
      if (outcome === 'superseded') {
        await this.sender.sendMarkdown(
          replyTarget,
          '⚠️ 已有更新的会话重置请求正在执行，本次 `/new` 已被取代，请稍候查看 `/status`。',
        );
        return true;
      }
      const nextSid = this.manager.getActiveSessionId(env.scope, env.peerId) ?? '';
      await this.sender.sendMarkdown(
        replyTarget,
        `已为当前${pLabel}${env.scope === 'c2c' ? '私聊' : '群聊'}开启全新会话${nextSid ? `（\`${nextSid}\`）` : ''}。\n其他群/私聊与官方会话均不受影响。`,
      );
      return true;
    }

    if (name === 'stop') {
      const rec = this.manager.getSessionRecord(env.scope, env.peerId);
      if (rec && (rec.turnActive || rec.turnDispatched)) {
        rec.agent.cancel({ kind: 'user' });
        await this.sender.sendMarkdown(replyTarget, '已中止当前聊天正在进行的回合。');
      } else {
        await this.sender.sendMarkdown(replyTarget, '当前聊天没有正在进行的回合。');
      }
      return true;
    }

    if (name === 'im-send-file' || name === 'im-test-media') {
      // ★ B2（fail-closed）：必须同时满足 ① 显式开启调试开关 + ② 官方主人名单非空且命中当前发送者
      if (!this.allowSendFileCmd) {
        await this.sender.sendMarkdown(
          replyTarget,
          '⚠️ 本地文件调试命令默认关闭；如需测试请设环境变量 `DSH_QQBOT_IM_ALLOW_SEND_FILE=1` 与 `DSH_QQBOT_IM_OWNERS=<你的平台用户ID>`。',
        );
        return true;
      }
      if (this.officialOwners.size === 0 || !this.officialOwners.has(env.senderId)) {
        await this.sender.sendMarkdown(
          replyTarget,
          '⚠️ 拒绝执行 `/im-send-file`：未配置可信主人或当前用户不在主人名单中（fail-closed）。',
        );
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
      const kind = inferFileMediaKind(targetPath);
      const sent = await this.sender.sendMedia(replyTarget, kind, { localPath: targetPath });
      await this.sender.sendMarkdown(
        replyTarget,
        `✅ 已通过 \`file://\` 发送${kind === 'image' ? '图片' : '文件'}：\`${targetPath}\`${sent.id ? ` (id: \`${sent.id}\`)` : ''}`,
      );
      return true;
    }

    return false;
  }

  private async buildUserBlocks(env: InboundEnvelope): Promise<ContentBlock[]> {
    const pLabel = platformDisplayName(this.platform);
    const scopeLabel = env.scope === 'c2c' ? '私聊' : '群聊';
    const senderLabel = env.senderName ? `${env.senderName}(${env.senderId})` : (env.senderId || '未知用户');
    const chatTitle = env.platformRef.chatName ? ` · ${env.platformRef.chatName}` : '';

    const lines: string[] = [`[${pLabel}${scopeLabel}${chatTitle} · 发送者: ${senderLabel}]`];
    if (env.quote) {
      const qWho = env.quote.senderName || env.quote.senderId || '历史消息';
      const qText = (env.quote.text ?? '').trim();
      if (qText) {
        lines.push(`[引用 ${qWho}: ${qText.length > 300 ? `${qText.slice(0, 300)}…` : qText}]`);
      } else if (env.quote.key) {
        lines.push(`[引用消息 ${env.quote.key}]`);
      }
    }

    // 尝试复用 dsh-im 的 format() 下载飞书图片（原生产出 ImageBlock，自动走飞书鉴权与 ctx.attachments）
    const extraBlocks: ContentBlock[] = [];
    if (env.media.length > 0 && env.platformRef.via === 'dsh-im') {
      const im = this.getIm();
      const rawEv = env.raw as ImMessageEventLike | undefined;
      if (im && typeof im.format === 'function' && rawEv?.message) {
        try {
          const formatted = await im.format([rawEv.message], { style: 'line', media: true });
          extraBlocks.push(...extractFormatBlocks(formatted));
        } catch (err) {
          this.logger.warn?.(`[im-bridge] ctx.im.format 下载媒体失败，已回退文本摘要: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    if (env.text) {
      lines.push(env.text);
    } else if (env.media.length > 0) {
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

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try { removeChannelBridge(this.manager); } catch { /* ignore */ }
    try { registerSessionManager(this.settingsNs, undefined); } catch { /* ignore */ }
    for (const off of this.disposers.splice(0)) {
      try { off(); } catch { /* ignore */ }
    }
    try {
      await this.manager.disposeAll();
    } catch { /* ignore */ }
  }
}
