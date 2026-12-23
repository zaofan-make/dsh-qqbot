/**
 * 官方 IM 通道发送器（ChannelSender 官方实现）
 *
 * 实现 `QQBotSender` 接口，直接接入现有 `OutboundBuffer` / `createOutboundHandler`：
 * - 文本出站：`ctx.im.sendMarkdown(chatKey, md, { quote, referrer, fitLimit: true })`
 * - 本地媒体出站：`pathToFileURL(localPath).href` + 普通对象 Satori `<message>` 元素 → `ctx.im.send()`
 * - 严格核验 `ImSendResult.status`：
 *   · `'confirmed'` → 确认成功后再标记 `quotedOnce`；
 *   · `'failed'` / `dropped` → 仅当明确为引用过期/缺失错误时剥离 `quote` 重试一次，其余抛错绝不静默吞；
 *   · `'uncertain'` → 严禁重试（防双发），记录告警并抛错；
 *   · `'partial'` → 记录告警（部分已发），不重复补发；
 * - 兼容 `cordis-plugin-im-core@5`（`bot.send(target, content)`）与旧版 `bot.sendMessage` 回退；
 * - 流式发送自动包裹 `<markdown>` 元素并在 `close` 失败时兜底回退静态发送。
 */
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Logger, ReplyTarget } from '../types.js';
import type { QQBotSender, StreamSessionLike } from '../transport/outbound-buffer.js';
import { isUncertainNetworkError, type OutboundDecorations } from '../features/ext-outbound.js';
import { probeOfficialChannelInfo, type ChannelInfo } from '../features/channel-capabilities.js';
import { buildOfficialButtonCardElement, OfficialButtonRegistry } from './buttons.js';
import {
  buildOfficialMarkdownElement,
  getOfficialPlatformProfile,
  type ChannelCapabilities,
  type ImCoreBotLike,
  type ImSendOptionsLike,
  type ImSendResultLike,
  type ImServiceLike,
  type InboundEnvelope,
  type OfficialPlatformRef,
  type SatoriElementLike,
} from './types.js';

export { buildOfficialMarkdownElement };

interface InboundPeerContext {
  chatKey: string;
  chatType?: string;
  lastMessageKey?: string;
  referrer?: unknown;
  updatedAt: number;
}

export interface OfficialImSenderOptions {
  satoriId: string;
  platform: string;
  getIm: () => ImServiceLike | undefined;
  getFallbackBot?: () => ImCoreBotLike | undefined;
  /** 可选外部注入的按钮注册表（未传时内部自动创建） */
  buttonRegistry?: OfficialButtonRegistry;
  logger: Logger;
}

export interface OfficialImSender extends QQBotSender {
  readonly capabilities: ChannelCapabilities;
  readonly satoriId: string;
  readonly buttonRegistry: OfficialButtonRegistry;
  /** 实时探测当前官方 IM 通道能力与平台限额（支持扩展按平台/能力分支） */
  channelInfo(chatKey?: string): ChannelInfo;
  rememberInboundContext(env: InboundEnvelope, opts?: { updateLastMessage?: boolean }): void;
  getPeerContext(peerId: string): InboundPeerContext | undefined;
  getImService(): ImServiceLike | undefined;
}

const MAX_PEER_CTX = 500;
const PEER_CTX_TTL_MS = 2 * 60 * 60_000;
const MAX_QUOTED_KEYS = 500;

const MAX_INLINE_FALLBACK_BYTES = 10 * 1024 * 1024;
const EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
};

function sniffImageMime(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return undefined;
}

/** 本地文件异步转 `data:<mime>;base64,...`（不阻塞事件循环，直走 `im-core` 内存解码 `inlineResource`） */
export async function toOfficialDataUrl(localPath: string): Promise<string | undefined> {
  try {
    const abs = resolvePath(String(localPath ?? '').trim());
    const st = await stat(abs);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_INLINE_FALLBACK_BYTES) return undefined;
    const raw = await readFile(abs);
    const mime = sniffImageMime(raw) ?? EXT_TO_MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream';
    const b64 = raw.toString('base64');
    return `data:${mime};base64,${b64}`;
  } catch {
    return undefined;
  }
}

/** 构造平台无关 Satori 媒体 `<message>` 元素（普通对象，原生通过 `@deepseek-ai/satori-element` `isElement` 校验） */
export function buildOfficialMediaElement(
  kind: 'image' | 'video' | 'voice' | 'file',
  src: string,
  name?: string,
): SatoriElementLike {
  const cleanName = typeof name === 'string' && name.trim() ? name.trim() : undefined;
  let child: SatoriElementLike;
  if (kind === 'image') {
    child = {
      type: 'img',
      attrs: { src, ...(cleanName ? { alt: cleanName } : {}) },
      children: [],
    };
  } else if (kind === 'voice') {
    child = {
      type: 'audio',
      attrs: { src, ...(cleanName ? { name: cleanName } : {}) },
      children: [],
    };
  } else if (kind === 'video') {
    child = {
      type: 'video',
      attrs: { src, ...(cleanName ? { name: cleanName } : {}) },
      children: [],
    };
  } else {
    child = {
      type: 'file',
      attrs: { src, ...(cleanName ? { name: cleanName } : {}) },
      children: [],
    };
  }
  return {
    type: 'message',
    attrs: {},
    children: [child],
  };
}

/** 本地路径转 `file://` URL（Windows 盘符路径经 `pathToFileURL` 规范编码） */
export function toOfficialFileUrl(localPath: string): string {
  const raw = String(localPath ?? '').trim();
  if (/^file:\/\//i.test(raw)) return raw;
  return pathToFileURL(resolvePath(raw)).href;
}

/**
 * 严格判断是否为明确的「投递前被引用原消息失效/撤回/删除」错误：
 * - 移除过宽的 `im_messages` 防止投递后回执超时误重发；
 * - 结合可扩展平台档案（飞书 230011/230110、Telegram reply not found、Discord 10008 等），不误伤权限错误。
 */
function isStrictQuoteError(errOrText: unknown, platform: string): boolean {
  const msg = errOrText instanceof Error ? errOrText.message : String(errOrText ?? '');
  if (/\b(?:quote key|quoted message|referenced message|not quotable|invalid quote)\b|\bquotable\b/i.test(msg)) {
    return true;
  }
  const profile = getOfficialPlatformProfile(platform);
  return profile.quoteErrorPatterns.some((re) => re.test(msg));
}

function extractResultMessageId(res: ImSendResultLike | undefined): string | undefined {
  if (!res || typeof res !== 'object') return undefined;
  return res.message?.key
    ?? res.handle?.parts?.[0]?.id
    ?? res.handle?.ids?.[0]
    ?? res.handle?.id;
}

export function createOfficialImSender(opts: OfficialImSenderOptions): OfficialImSender {
  const { satoriId, platform, getIm, getFallbackBot, logger } = opts;
  const peerContexts = new Map<string, InboundPeerContext>();
  const quotedOnce = new Set<string>();
  const buttonRegistry = opts.buttonRegistry ?? new OfficialButtonRegistry();

  const channelInfo = (chatKey?: string): ChannelInfo => {
    // 若调用方未指定 chatKey，优先复用最近已知聊天的 chatKey 尝试命中 `im.bot(chatKey)`，
    // 防止仅收在 `im` 服务内部、未挂 `root.bots` 的适配器永远跌落到保守基线
    let effChatKey = chatKey;
    if (!effChatKey) {
      for (const ctxEntry of peerContexts.values()) {
        if (ctxEntry.chatKey) {
          effChatKey = ctxEntry.chatKey;
          break;
        }
      }
    }
    return probeOfficialChannelInfo({
      platform,
      satoriId,
      getIm,
      getFallbackBot,
      ...(effChatKey ? { chatKey: effChatKey } : {}),
    });
  };

  /** 判断是否为“投递结果不确定”错误（平台可能已发出去，严禁降级重发导致双发） */
  const isUncertainSendError = (err: unknown): boolean => {
    if (isUncertainNetworkError(err)) return true;
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /出站状态不确定|uncertain/i.test(msg);
  };

  const capabilities: ChannelCapabilities = {
    platform,
    streaming: true,
    get inlineKeyboard(): boolean {
      return channelInfo().has('inlineKeyboard');
    },
    suggestPrompt: false,
    fileUrlMedia: true,
    groupAdmin: false,
    // 撤回链路（recallLast / recallByIndex）尚未接入适配器，实现前保持 false
    recall: false,
    quoteTextNative: true,
  };

  const rememberInboundContext = (env: InboundEnvelope, opts?: { updateLastMessage?: boolean }): void => {
    const peerId = String(env.peerId ?? '').trim();
    if (!peerId) return;
    const prev = peerContexts.get(peerId);
    if (peerContexts.size >= MAX_PEER_CTX && !prev) {
      const oldest = peerContexts.keys().next().value;
      if (oldest !== undefined) peerContexts.delete(oldest);
    }
    const updateMsg = opts?.updateLastMessage !== false;
    peerContexts.delete(peerId);
    peerContexts.set(peerId, {
      chatKey: env.platformRef.chatKey || prev?.chatKey || `${satoriId}|${peerId}`,
      chatType: env.platformRef.chatType || prev?.chatType || (env.scope === 'c2c' ? 'direct' : 'group'),
      lastMessageKey: updateMsg ? (env.platformRef.messageKey || prev?.lastMessageKey) : prev?.lastMessageKey,
      referrer: updateMsg ? (env.platformRef.referrer !== undefined ? env.platformRef.referrer : prev?.referrer) : prev?.referrer,
      updatedAt: Date.now(),
    });
  };

  const getPeerContext = (peerId: string): InboundPeerContext | undefined => {
    const ctx = peerContexts.get(peerId);
    if (!ctx) return undefined;
    if (Date.now() - ctx.updatedAt > PEER_CTX_TTL_MS) {
      peerContexts.delete(peerId);
      return undefined;
    }
    return ctx;
  };

  const markQuoted = (key: string | undefined): void => {
    if (!key) return;
    if (quotedOnce.size >= MAX_QUOTED_KEYS) {
      const oldest = quotedOnce.values().next().value;
      if (oldest !== undefined) quotedOnce.delete(oldest);
    }
    quotedOnce.add(key);
  };

  const resolveSendTarget = (
    target: ReplyTarget,
    options?: { allowImplicitQuote?: boolean },
  ): {
    chatKey: string;
    chatType: string;
    sendOpts: ImSendOptionsLike;
    channelId: string;
    implicitQuoteCandidate?: string;
  } => {
    const pref = (target.platformRef ?? undefined) as Partial<OfficialPlatformRef> | undefined;
    const remembered = getPeerContext(target.targetId);
    const chatKey = String(pref?.chatKey || remembered?.chatKey || `${satoriId}|${target.targetId}`);
    const chatType = String(pref?.chatType || remembered?.chatType || (target.scope === 'c2c' ? 'direct' : 'group'));
    const channelId = chatKey.includes('|') ? chatKey.slice(chatKey.indexOf('|') + 1) : target.targetId;

    const sendOpts: ImSendOptionsLike = { fitLimit: true };
    const referrer = pref?.referrer !== undefined ? pref.referrer : remembered?.referrer;
    if (referrer !== undefined) sendOpts.referrer = referrer;

    // 显式引用优先；否则仅当调用方携带本次入站 messageKey/msgId 时才对首条回复附带 quote，
    // 绝不对 Dock 直发/主动推送（无 msgId 且无 pref.messageKey）自动回退旧 remembered.lastMessageKey 乱引他人旧消息！
    let implicitQuoteCandidate: string | undefined;
    const explicitQuote = String(target.referenceMessageId ?? '').trim();
    if (explicitQuote) {
      sendOpts.quote = explicitQuote.includes('|') ? explicitQuote : `${satoriId}|${explicitQuote}`;
    } else if (options?.allowImplicitQuote !== false) {
      const candidate = String(
        pref?.messageKey
        || (target.msgId && target.msgId.includes('|') ? target.msgId : '')
        || '',
      ).trim();
      if (candidate && !quotedOnce.has(candidate)) {
        sendOpts.quote = candidate;
        implicitQuoteCandidate = candidate;
      }
    }

    return { chatKey, chatType, sendOpts, channelId, implicitQuoteCandidate };
  };

  const fallbackBotSend = async (
    channelId: string,
    chatType: string,
    content: string | SatoriElementLike,
    referrer: unknown,
    chatKey: string,
  ): Promise<unknown> => {
    const bot = getFallbackBot?.();
    if (bot && typeof bot.send === 'function') {
      return await bot.send(
        { chat: { id: channelId, type: chatType }, ...(referrer !== undefined ? { referrer } : {}) },
        content,
      );
    }
    if (bot && typeof bot.sendMessage === 'function') {
      return await bot.sendMessage(channelId, content);
    }
    throw new Error(`[im-bridge] 无法发送消息：ctx.im 与回退 bot 均不可用 (${chatKey})`);
  };

  /**
   * 统一执行 `ctx.im.sendMarkdown` / `ctx.im.send`，同时处理 throw 与 `ImSendResult.status` 返回模型：
   * - `confirmed`：标记 `implicitQuoteCandidate` 并返回；
   * - `partial`：部分已发，记告警但不重试；
   * - `uncertain`：投递结果不确定，严禁重试（防双发），记错并抛出；
   * - `failed` / `dropped`：仅当带了 `quote` 且明确是引用过期/缺失错误时剥离 `quote` 重试一次；否则抛错。
   */
  const executeImSend = async (
    chatKey: string,
    sendOpts: ImSendOptionsLike,
    implicitQuoteCandidate: string | undefined,
    invoke: (optsToUse: ImSendOptionsLike) => Promise<ImSendResultLike | undefined>,
  ): Promise<ImSendResultLike | undefined> => {
    const runOnce = async (optsToUse: ImSendOptionsLike): Promise<{ res?: ImSendResultLike; err?: unknown }> => {
      try {
        const res = await invoke(optsToUse);
        return { res };
      } catch (err) {
        return { err };
      }
    };

    const first = await runOnce(sendOpts);
    const shouldRetryWithoutQuote = (r: { res?: ImSendResultLike; err?: unknown }): boolean => {
      if (!sendOpts.quote) return false;
      if (r.err !== undefined) return isStrictQuoteError(r.err, platform);
      if (r.res && r.res.status === 'failed' && isStrictQuoteError(r.res.error, platform)) return true;
      return false;
    };

    let finalOutcome = first;
    if (shouldRetryWithoutQuote(first)) {
      const retryOpts: ImSendOptionsLike = { ...sendOpts };
      delete retryOpts.quote;
      logger.debug?.(`[im-bridge] quote 失效已降级无引用重发 (${chatKey})`);
      finalOutcome = await runOnce(retryOpts);
    }

    if (finalOutcome.err !== undefined) {
      throw finalOutcome.err;
    }

    const res = finalOutcome.res;
    if (!res || typeof res !== 'object' || !('status' in res)) {
      markQuoted(implicitQuoteCandidate);
      return res;
    }

    if (res.status === 'confirmed') {
      markQuoted(implicitQuoteCandidate);
      return res;
    }

    if (res.status === 'partial') {
      markQuoted(implicitQuoteCandidate);
      logger.warn?.(`[im-bridge] 出站部分成功 (${chatKey}): ${res.error || 'partial send'}`);
      return res;
    }

    if (res.status === 'uncertain') {
      const msg = `[im-bridge] 出站状态不确定（禁止自动重试防双发, ${chatKey}）: ${res.error || 'uncertain'}`;
      logger.warn?.(msg);
      // 附加公共结构化标记，确保外层 sendViaOutboundChannel / outbound-buffer 的 isUncertainNetworkError 统一拦截重发
      const err = new Error(msg) as Error & { uncertainDelivery?: boolean; code?: string };
      err.uncertainDelivery = true;
      err.code = 'UNCERTAIN_DELIVERY';
      throw err;
    }

    // status === 'failed' 或 dropped: true
    const errMsg = `[im-bridge] 出站发送失败 (${chatKey}${res.dropped ? ', dropped' : ''}): ${res.error || 'unknown error'}`;
    logger.error?.(errMsg);
    console.error(errMsg);
    throw new Error(errMsg);
  };

  const callSendMarkdown = async (
    chatKey: string,
    chatType: string,
    channelId: string,
    text: string,
    sendOpts: ImSendOptionsLike,
    implicitQuoteCandidate: string | undefined,
  ): Promise<ImSendResultLike | unknown> => {
    const im = getIm();
    if (im && typeof im.sendMarkdown === 'function') {
      return await executeImSend(chatKey, sendOpts, implicitQuoteCandidate, (o) => im.sendMarkdown(chatKey, text, o));
    }
    if (im && typeof im.send === 'function') {
      return await executeImSend(chatKey, sendOpts, implicitQuoteCandidate, (o) => im.send(chatKey, text, o));
    }
    const res = await fallbackBotSend(channelId, chatType, text, sendOpts.referrer, chatKey);
    markQuoted(implicitQuoteCandidate);
    return res;
  };

  const callSendElement = async (
    chatKey: string,
    chatType: string,
    channelId: string,
    element: SatoriElementLike,
    sendOpts: ImSendOptionsLike,
    implicitQuoteCandidate: string | undefined,
  ): Promise<ImSendResultLike | unknown> => {
    const im = getIm();
    if (im && typeof im.send === 'function') {
      return await executeImSend(chatKey, sendOpts, implicitQuoteCandidate, (o) => im.send(chatKey, element, o));
    }
    const res = await fallbackBotSend(channelId, chatType, element, sendOpts.referrer, chatKey);
    markQuoted(implicitQuoteCandidate);
    return res;
  };

  const sendMarkdown = async (target: ReplyTarget, content: string): Promise<unknown> => {
    const text = String(content ?? '');
    if (!text.trim()) return undefined;
    const { chatKey, chatType, sendOpts, channelId, implicitQuoteCandidate } = resolveSendTarget(target);
    return await callSendMarkdown(chatKey, chatType, channelId, text, sendOpts, implicitQuoteCandidate);
  };

  const sendText = async (target: ReplyTarget, content: string): Promise<unknown> => {
    return await sendMarkdown(target, content);
  };

  /** 为不确定投递错误补打公共结构化标记，确保外层 isUncertainNetworkError 100% 同口径拦截重发 */
  const markUncertainError = (err: unknown): Error => {
    if (err instanceof Error) {
      const flagged = err as Error & { uncertainDelivery?: boolean; code?: string };
      flagged.uncertainDelivery = true;
      if (!flagged.code) flagged.code = 'UNCERTAIN_DELIVERY';
      return flagged;
    }
    const wrapped = new Error(String(err ?? 'uncertain delivery')) as Error & {
      uncertainDelivery?: boolean;
      code?: string;
    };
    wrapped.uncertainDelivery = true;
    wrapped.code = 'UNCERTAIN_DELIVERY';
    return wrapped;
  };

  const sendMarkdownWithKeyboard = async (
    target: ReplyTarget,
    content: string,
    keyboard: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const text = String(content ?? '');
    const { chatKey, chatType, sendOpts, channelId, implicitQuoteCandidate } = resolveSendTarget(target);
    const chan = channelInfo(chatKey);
    const built = buildOfficialButtonCardElement({
      markdownText: text,
      keyboard,
      channel: chan,
      registry: buttonRegistry,
      chatKey,
      scope: target.scope,
      peerId: target.targetId,
    });
    // 无有效按钮或当前渠道不支持内联按钮：直接按普通 Markdown 发送
    if (!built) {
      if (!text.trim()) return undefined;
      return await callSendMarkdown(chatKey, chatType, channelId, text, sendOpts, implicitQuoteCandidate);
    }

    try {
      const res = await callSendElement(chatKey, chatType, channelId, built.element, sendOpts, implicitQuoteCandidate);
      // 平台确认投递（含 confirmed/partial）后才正式提交按钮并执行容量淘汰
      buttonRegistry.commit(built.registeredIds);
      return res;
    } catch (err) {
      // 投递状态不确定时严禁重发（防双发），统一补齐公共不确定标记并转入独立 uncertain 区
      if (isUncertainSendError(err)) {
        buttonRegistry.commitUncertain(built.registeredIds);
        throw markUncertainError(err);
      }
      // 明确发送失败：仅撤销本次暂存按钮（绝不误淘汰既有已投递卡片）
      buttonRegistry.abort(built.registeredIds);
      // 若调用方取消信号已触发（如前台超时中止），绝不再启动新的纯 Markdown 降级投递
      if (signal?.aborted) {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.warn?.(`[im-bridge] 交互按钮卡片发送失败，已回退纯 Markdown (${chatKey}): ${errMsg}`);
      if (!text.trim()) throw err;
      return await callSendMarkdown(chatKey, chatType, channelId, text, sendOpts, implicitQuoteCandidate);
    }
  };

  const sendDecorated = async (
    target: ReplyTarget,
    content: string,
    decorations: OutboundDecorations,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (decorations?.keyboard) {
      return await sendMarkdownWithKeyboard(target, content, decorations.keyboard, signal);
    }
    return await sendMarkdown(target, content);
  };

  const sendMedia = async (
    target: ReplyTarget,
    kind: 'image' | 'video' | 'voice' | 'file',
    source: { url?: string; localPath?: string },
  ): Promise<{ id?: string }> => {
    const localPath = String(source.localPath ?? '').trim();
    const url = String(source.url ?? '').trim();
    // 本地文件 ≤10MB 异步内联为 `data:<mime>;base64,...`（不阻塞事件循环，直走 im-core 内存解码）；>10MB 回退 `file://`。
    const inlineDataUrl = localPath ? await toOfficialDataUrl(localPath) : undefined;
    const src = inlineDataUrl ?? (localPath ? toOfficialFileUrl(localPath) : url);
    if (!src) throw new Error('[im-bridge] sendMedia 需要 localPath 或 url');

    const name = localPath
      ? basename(localPath)
      : (() => {
          try {
            const u = new URL(src);
            const seg = u.pathname.split('/').filter(Boolean).pop();
            return seg ? decodeURIComponent(seg) : undefined;
          } catch {
            return undefined;
          }
        })();

    const element = buildOfficialMediaElement(kind, src, name);
    const { chatKey, chatType, sendOpts, channelId, implicitQuoteCandidate } = resolveSendTarget(target, { allowImplicitQuote: true });
    let res: ImSendResultLike | undefined;
    try {
      res = await callSendElement(chatKey, chatType, channelId, element, sendOpts, implicitQuoteCandidate) as ImSendResultLike | undefined;
    } catch (err) {
      const errStr = err instanceof Error ? err.message : String(err);
      console.error(`[im-bridge] sendMedia(${kind}) 失败 (${localPath || src.slice(0, 80)}): ${errStr}`);
      throw err;
    }
    const id = extractResultMessageId(res);
    return id ? { id } : {};
  };

  const openStream = (target: ReplyTarget): StreamSessionLike => {
    let latest = '';
    let streamPromise: Promise<import('./types.js').ImMessageStreamLike | undefined> | undefined;
    let degraded = false;
    let streamOpened = false;

    const ensureStream = async () => {
      if (degraded) return undefined;
      if (!streamPromise) {
        const im = getIm();
        if (!im || typeof im.stream !== 'function') {
          degraded = true;
          return undefined;
        }
        const { chatKey, sendOpts, implicitQuoteCandidate } = resolveSendTarget(target, { allowImplicitQuote: true });
        streamPromise = im.stream(chatKey, sendOpts).then((st) => {
          streamOpened = true;
          if (implicitQuoteCandidate) markQuoted(implicitQuoteCandidate);
          return st;
        }).catch((err) => {
          degraded = true;
          logger.debug?.(`[im-bridge] openStream 降级为静态发送: ${err instanceof Error ? err.message : String(err)}`);
          return undefined;
        });
      }
      return await streamPromise;
    };

    return {
      async update(content: string): Promise<unknown> {
        latest = String(content ?? '');
        const st = await ensureStream();
        if (st) st.update(buildOfficialMarkdownElement(latest));
        return undefined;
      },
      async complete(): Promise<unknown> {
        if (!latest.trim()) return undefined;
        const st = await ensureStream();
        if (st) {
          try {
            return await st.close(buildOfficialMarkdownElement(latest));
          } catch (err) {
            logger.warn?.(`[im-bridge] stream.close 失败 (${streamOpened ? '流式首帧已发出，不重复发静态整文' : '回退静态发送'}): ${err instanceof Error ? err.message : String(err)}`);
            if (streamOpened) return undefined;
            return await sendMarkdown(target, latest);
          }
        }
        return await sendMarkdown(target, latest);
      },
    };
  };

  const recallLast = async (_target: ReplyTarget): Promise<boolean> => false;
  const recallByIndex = async (_target: ReplyTarget, _index: number): Promise<boolean> => false;
  const sendC2cWakeup = async (target: ReplyTarget, content: string): Promise<unknown> => {
    const { chatKey, chatType, sendOpts, channelId } = resolveSendTarget(target, { allowImplicitQuote: false });
    return await callSendMarkdown(chatKey, chatType, channelId, String(content ?? ''), sendOpts, undefined);
  };

  return {
    capabilities,
    satoriId,
    buttonRegistry,
    channelInfo,
    rememberInboundContext,
    getPeerContext,
    getImService: getIm,
    sendMarkdown,
    sendText,
    sendMarkdownWithKeyboard,
    sendDecorated,
    sendMedia,
    openStream,
    recallLast,
    recallByIndex,
    sendC2cWakeup,
  };
}
