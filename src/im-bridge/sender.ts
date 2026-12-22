/**
 * 官方 IM 通道发送器（ChannelSender 官方实现）
 *
 * 实现 `QQBotSender` 接口，直接接入现有 `OutboundBuffer` / `createOutboundHandler`：
 * - 文本出站：`ctx.im.sendMarkdown(chatKey, md, { quote, referrer, fitLimit: true })`
 * - 本地媒体出站：`pathToFileURL(localPath).href` + 普通对象 Satori `<message>` 元素 → `ctx.im.send()`
 *   （`im-http` 原生读取本机 `file://` URL，无需 base64，不占 `im_messages` 配额）
 * - 引用过期容错：若 `im_messages` 淘汰了被引用消息导致 `quote` 报 access 错误，自动剥离 `quote` 重试一次
 * - 零硬依赖：纯运行时鸭子类型，未装 `dsh-im` 时可退化到 `im-core` `bot.sendMessage`
 */
import { basename, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Logger, ReplyTarget } from '../types.js';
import type { QQBotSender, StreamSessionLike } from '../transport/outbound-buffer.js';
import type { OutboundDecorations } from '../features/ext-outbound.js';
import type {
  ChannelCapabilities,
  ImSendOptionsLike,
  ImSendResultLike,
  ImServiceLike,
  InboundEnvelope,
  OfficialPlatformRef,
  SatoriElementLike,
  SatoriFragmentLike,
} from './types.js';

interface InboundPeerContext {
  chatKey: string;
  lastMessageKey?: string;
  referrer?: unknown;
  updatedAt: number;
}

export interface OfficialImSenderOptions {
  satoriId: string;
  platform: string;
  getIm: () => ImServiceLike | undefined;
  getFallbackBot?: () => {
    sendMessage?: (channelId: string, content: SatoriFragmentLike, ...rest: unknown[]) => Promise<unknown>;
  } | undefined;
  logger: Logger;
}

export interface OfficialImSender extends QQBotSender {
  readonly capabilities: ChannelCapabilities;
  readonly satoriId: string;
  rememberInboundContext(env: InboundEnvelope): void;
  getPeerContext(peerId: string): InboundPeerContext | undefined;
}

const MAX_PEER_CTX = 500;
const PEER_CTX_TTL_MS = 2 * 60 * 60_000;
const MAX_QUOTED_KEYS = 500;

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

function isQuoteAccessError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /quote|im_messages|access|expired|not found|stored/i.test(msg);
}

export function createOfficialImSender(opts: OfficialImSenderOptions): OfficialImSender {
  const { satoriId, platform, getIm, getFallbackBot, logger } = opts;
  const peerContexts = new Map<string, InboundPeerContext>();
  const quotedOnce = new Set<string>();

  const capabilities: ChannelCapabilities = {
    platform,
    streaming: true,
    inlineKeyboard: false,
    suggestPrompt: false,
    fileUrlMedia: true,
    groupAdmin: false,
    recall: false,
    quoteTextNative: true,
  };

  const rememberInboundContext = (env: InboundEnvelope): void => {
    const peerId = String(env.peerId ?? '').trim();
    if (!peerId) return;
    if (peerContexts.size >= MAX_PEER_CTX && !peerContexts.has(peerId)) {
      const oldest = peerContexts.keys().next().value;
      if (oldest !== undefined) peerContexts.delete(oldest);
    }
    peerContexts.delete(peerId);
    peerContexts.set(peerId, {
      chatKey: env.platformRef.chatKey || `${satoriId}|${peerId}`,
      lastMessageKey: env.platformRef.messageKey || undefined,
      referrer: env.platformRef.referrer,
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

  const markQuoted = (key: string): void => {
    if (quotedOnce.size >= MAX_QUOTED_KEYS) {
      const oldest = quotedOnce.values().next().value;
      if (oldest !== undefined) quotedOnce.delete(oldest);
    }
    quotedOnce.add(key);
  };

  const resolveSendTarget = (
    target: ReplyTarget,
    options?: { allowImplicitQuote?: boolean },
  ): { chatKey: string; sendOpts: ImSendOptionsLike; channelId: string } => {
    const pref = (target.platformRef ?? undefined) as Partial<OfficialPlatformRef> | undefined;
    const remembered = getPeerContext(target.targetId);
    const chatKey = String(pref?.chatKey || remembered?.chatKey || `${satoriId}|${target.targetId}`);
    const channelId = chatKey.includes('|') ? chatKey.slice(chatKey.indexOf('|') + 1) : target.targetId;

    const sendOpts: ImSendOptionsLike = { fitLimit: true };
    const referrer = pref?.referrer !== undefined ? pref.referrer : remembered?.referrer;
    if (referrer !== undefined) sendOpts.referrer = referrer;

    // 显式引用优先；否则仅对每条入站消息的**首条回复**附带 quote，避免长文分块连续刷引用气泡
    const explicitQuote = String(target.referenceMessageId ?? '').trim();
    if (explicitQuote) {
      sendOpts.quote = explicitQuote.includes('|') ? explicitQuote : `${satoriId}|${explicitQuote}`;
    } else if (options?.allowImplicitQuote !== false) {
      const candidate = String(
        pref?.messageKey
        || (target.msgId && target.msgId.includes('|') ? target.msgId : '')
        || remembered?.lastMessageKey
        || '',
      ).trim();
      if (candidate && !quotedOnce.has(candidate)) {
        sendOpts.quote = candidate;
        markQuoted(candidate);
      }
    }

    return { chatKey, sendOpts, channelId };
  };

  const callSendMarkdown = async (
    chatKey: string,
    channelId: string,
    text: string,
    sendOpts: ImSendOptionsLike,
  ): Promise<ImSendResultLike | unknown> => {
    const im = getIm();
    if (im && typeof im.sendMarkdown === 'function') {
      try {
        return await im.sendMarkdown(chatKey, text, sendOpts);
      } catch (err) {
        if (sendOpts.quote && isQuoteAccessError(err)) {
          const retryOpts: ImSendOptionsLike = { ...sendOpts };
          delete retryOpts.quote;
          logger.debug?.(`[im-bridge] quote 失效已降级无引用重发 (${chatKey}): ${err instanceof Error ? err.message : String(err)}`);
          return await im.sendMarkdown(chatKey, text, retryOpts);
        }
        throw err;
      }
    }
    if (im && typeof im.send === 'function') {
      return await im.send(chatKey, text, sendOpts);
    }
    const bot = getFallbackBot?.();
    if (bot && typeof bot.sendMessage === 'function') {
      return await bot.sendMessage(channelId, text);
    }
    throw new Error(`[im-bridge] 无法发送消息：ctx.im 与回退 bot 均不可用 (${chatKey})`);
  };

  const callSendElement = async (
    chatKey: string,
    channelId: string,
    element: SatoriElementLike,
    sendOpts: ImSendOptionsLike,
  ): Promise<ImSendResultLike | unknown> => {
    const im = getIm();
    if (im && typeof im.send === 'function') {
      try {
        return await im.send(chatKey, element, sendOpts);
      } catch (err) {
        if (sendOpts.quote && isQuoteAccessError(err)) {
          const retryOpts: ImSendOptionsLike = { ...sendOpts };
          delete retryOpts.quote;
          logger.debug?.(`[im-bridge] 媒体发送 quote 失效已降级无引用重发 (${chatKey})`);
          return await im.send(chatKey, element, retryOpts);
        }
        throw err;
      }
    }
    const bot = getFallbackBot?.();
    if (bot && typeof bot.sendMessage === 'function') {
      return await bot.sendMessage(channelId, element);
    }
    throw new Error(`[im-bridge] 无法发送媒体：ctx.im 与回退 bot 均不可用 (${chatKey})`);
  };

  const sendMarkdown = async (target: ReplyTarget, content: string): Promise<unknown> => {
    const text = String(content ?? '');
    if (!text.trim()) return undefined;
    const { chatKey, sendOpts, channelId } = resolveSendTarget(target);
    return await callSendMarkdown(chatKey, channelId, text, sendOpts);
  };

  const sendText = async (target: ReplyTarget, content: string): Promise<unknown> => {
    return await sendMarkdown(target, content);
  };

  const sendMarkdownWithKeyboard = async (
    target: ReplyTarget,
    content: string,
    _keyboard: unknown,
  ): Promise<unknown> => {
    // 非 QQ 平台降级为纯 markdown 发送，避免泄漏 QQ 内联按钮 JSON
    return await sendMarkdown(target, content);
  };

  const sendDecorated = async (
    target: ReplyTarget,
    content: string,
    _decorations: OutboundDecorations,
    _signal?: AbortSignal,
  ): Promise<unknown> => {
    return await sendMarkdown(target, content);
  };

  const sendMedia = async (
    target: ReplyTarget,
    kind: 'image' | 'video' | 'voice' | 'file',
    source: { url?: string; localPath?: string },
  ): Promise<{ id?: string }> => {
    const localPath = String(source.localPath ?? '').trim();
    const url = String(source.url ?? '').trim();
    const src = localPath ? toOfficialFileUrl(localPath) : url;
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
    const { chatKey, sendOpts, channelId } = resolveSendTarget(target, { allowImplicitQuote: true });
    const res = await callSendElement(chatKey, channelId, element, sendOpts) as ImSendResultLike | undefined;
    const id = res?.message?.key ?? res?.handle?.ids?.[0] ?? res?.handle?.id;
    return id ? { id } : {};
  };

  const openStream = (target: ReplyTarget): StreamSessionLike => {
    let latest = '';
    let streamPromise: Promise<import('./types.js').ImMessageStreamLike | undefined> | undefined;
    let degraded = false;

    const ensureStream = async () => {
      if (degraded) return undefined;
      if (!streamPromise) {
        const im = getIm();
        if (!im || typeof im.stream !== 'function') {
          degraded = true;
          return undefined;
        }
        const { chatKey, sendOpts } = resolveSendTarget(target, { allowImplicitQuote: true });
        streamPromise = im.stream(chatKey, sendOpts).catch((err) => {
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
        if (st) st.update(latest);
        return undefined;
      },
      async complete(): Promise<unknown> {
        if (!latest.trim()) return undefined;
        const st = await ensureStream();
        if (st) return await st.close(latest);
        return await sendMarkdown(target, latest);
      },
    };
  };

  const recallLast = async (_target: ReplyTarget): Promise<boolean> => false;
  const recallByIndex = async (_target: ReplyTarget, _index: number): Promise<boolean> => false;
  const sendC2cWakeup = async (target: ReplyTarget, content: string): Promise<unknown> => {
    const { chatKey, sendOpts, channelId } = resolveSendTarget(target, { allowImplicitQuote: false });
    return await callSendMarkdown(chatKey, channelId, String(content ?? ''), sendOpts);
  };

  return {
    capabilities,
    satoriId,
    rememberInboundContext,
    getPeerContext,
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
