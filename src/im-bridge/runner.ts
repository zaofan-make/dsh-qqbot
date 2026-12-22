/**
 * 单个被认领官方 IM 机器人的 P0 运行时：
 * - 独立 per-chat `SessionManager`（sessionKey = `im:{platform}:{selfId}:{scope}:{peerId}`）
 * - 复用 `createOutboundHandler` 自动出站（正文 + `[MEDIA:...|localPath]` + 本地 markdown 图片 → `file://`）
 * - 内置斜杠命令（`/help` / `/new` / `/status` / `/stop` / `/im-send-file`），在 `im-session-commands` 之前拦截执行
 * - 飞书入站图片经 `ctx.im.format([msg], { style: 'line', media: true })` 原生转为 DSH `ImageBlock`
 */
import type { Context } from '@deepseek-ai/cordis';
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm';
import { existsSync, statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import type { ImQQBotConfig } from '../config.js';
import type { Logger, ReplyTarget } from '../types.js';
import { SessionManager, type DshAgentRegistry } from '../session/index.js';
import { healStuckTurn, markTurnActive, markTurnDispatched } from '../session/turn-activity.js';
import { createOutboundHandler } from '../transport/outbound.js';
import { createOfficialImSender, type OfficialImSender } from './sender.js';
import type {
  ImMessageEventLike,
  ImServiceLike,
  InboundEnvelope,
  SatoriFragmentLike,
} from './types.js';

export interface ClaimedBotRuntimeOptions {
  ctx: Context;
  agents: DshAgentRegistry;
  baseConfig: ImQQBotConfig;
  satoriId: string;
  platform: string;
  selfId: string;
  label?: string;
  getIm: () => ImServiceLike | undefined;
  getFallbackBot?: () => {
    sendMessage?: (channelId: string, content: SatoriFragmentLike, ...rest: unknown[]) => Promise<unknown>;
  } | undefined;
  logger: Logger;
  /** 允许单测注入已有 SessionManager 或自定义出站 */
  requireMention?: boolean;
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

const MAX_SEEN_MSG_KEYS = 1000;

export class ClaimedBotRuntime {
  public readonly satoriId: string;
  public readonly platform: string;
  public readonly selfId: string;
  public readonly label: string;
  public readonly sender: OfficialImSender;
  public readonly manager: SessionManager;
  private readonly botConfig: ImQQBotConfig;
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

    const safeId = opts.selfId.replace(/[^a-zA-Z0-9_-]/g, '_');
    this.botConfig = {
      ...opts.baseConfig,
      platform: opts.platform,
      appId: opts.selfId,
      appSecret: '',
      settingsNs: `im-${opts.platform}-${safeId}`,
      requireMention: opts.requireMention ?? opts.baseConfig.requireMention ?? true,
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
      },
    };

    this.sender = createOfficialImSender({
      satoriId: this.satoriId,
      platform: this.platform,
      getIm: this.getIm,
      getFallbackBot: opts.getFallbackBot,
      logger: this.logger,
    });

    this.manager = new SessionManager(opts.ctx, opts.agents, this.botConfig, this.logger);
    this.manager.installChannelSender(this.sender);

    const outboundHandler = createOutboundHandler(this.manager, this.sender, this.botConfig, this.logger);
    const offEvent = (opts.ctx as unknown as {
      on?: (ev: string, fn: (...args: unknown[]) => void) => (() => void) | void;
    }).on?.('session/event', outboundHandler as (...args: unknown[]) => void);
    if (typeof offEvent === 'function') this.disposers.push(offEvent);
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
    const next = prev
      .catch(() => {})
      .then(async () => {
        result = await this.processEnvelopeSerial(env);
      });

    this.peerChains.set(peerKey, next);
    try {
      await next;
    } finally {
      if (this.peerChains.get(peerKey) === next) {
        this.peerChains.delete(peerKey);
      }
    }
    return result;
  }

  private async processEnvelopeSerial(env: InboundEnvelope): Promise<{ handled: boolean; reason?: string }> {
    if (this.disposed) return { handled: false, reason: 'disposed' };

    const replyTarget = this.buildReplyTarget(env);
    const sessionKey = `im:${this.platform}:${this.selfId}:${env.scope}:${env.peerId}`;

    // 1. 斜杠命令优先拦截（压过官方 im-session-commands，避免命中官方空会话）
    if (env.command && (env.scope === 'c2c' || env.wasMentioned)) {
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
    rec.replyTarget = replyTarget;
    rec.lastInboundAt = Date.now();
    rec.turnOrigin = 'qq';
    rec.turnSenderId = env.senderId || undefined;

    const userMsg = createUserMessage({
      content: blocks,
      source: { kind: 'user' as const },
    });
    const busy = rec.turnDispatched === true;
    if (busy) {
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

    markTurnActive(rec);
    markTurnDispatched(rec);
    rec.agent.followup(userMsg);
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
        `- 当前会话独立键：\`${sessionKey}\``,
        `- 可用命令：`,
        `  · \`/help\` — 查看当前接管状态与命令`,
        `  · \`/status\` — 查看本聊天独立 DSH 会话状态`,
        `  · \`/new\` — 为当前聊天开启全新 DSH 会话（不影响其他群/私聊与官方会话）`,
        `  · \`/stop\` — 中止当前聊天正在运行的回复`,
        `  · \`/im-send-file <本机绝对路径>\` — P0 实测：经 \`file://\` 发送本机图片或文件`,
      ].join('\n');
      await this.sender.sendMarkdown(replyTarget, msg);
      return true;
    }

    if (name === 'status') {
      const st = this.manager.getStatus(env.scope, env.peerId);
      const lines = [
        `[${pLabel} · 当前聊天会话状态]`,
        `- 接管来源：dsh-qqbot (${this.satoriId})`,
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
      const owners = Array.isArray(this.botConfig.groupAdmin?.owners)
        ? this.botConfig.groupAdmin.owners.map((x) => String(x ?? '').trim()).filter(Boolean)
        : [];
      if (owners.length > 0 && !owners.includes(env.senderId)) {
        await this.sender.sendMarkdown(replyTarget, '⚠️ 仅主人白名单成员可执行 `/im-send-file` 本地文件测试命令。');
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
          if (Array.isArray(formatted)) {
            for (const blk of formatted) {
              if (blk && typeof blk === 'object' && (blk as { type?: string }).type !== 'text') {
                extraBlocks.push(blk as ContentBlock);
              }
            }
          }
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

    if (env.media.length > 0) {
      const summary = env.media
        .map((m, i) => `[附件#${i + 1} ${m.kind}${m.name ? ` ${m.name}` : ''}${m.src ? ` src=${m.src}` : ''}]`)
        .join(' ');
      lines.push(summary);
    }

    const blocks: ContentBlock[] = [{ type: 'text', text: lines.join('\n') }, ...extraBlocks];
    return blocks;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.disposers.splice(0)) {
      try { off(); } catch { /* ignore */ }
    }
    try {
      await this.manager.disposeAll();
    } catch { /* ignore */ }
  }
}
