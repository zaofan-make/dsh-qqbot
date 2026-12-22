/**
 * 官方 IM 栈事件 → 平台无关 InboundEnvelope 转换器。
 *
 * - `fromImMessageEvent(ev)`: 主路径（dsh-im `im/message` 瀑布流）
 * - `fromSatoriSession(session)`: 兜底路径（仅装 cordis-plugin-im-core、未装 dsh-im）
 */
import type { ChatScope } from '../types.js';
import type {
  ImCommandLike,
  ImMessageEventLike,
  InboundEnvelope,
  InboundMediaItem,
  InboundQuote,
  SatoriElementLike,
  SatoriSessionLike,
} from './types.js';

/** 拆解 satoriId（如 `lark:cli_abab8382cb381bcd` → `{ platform: 'lark', selfId: 'cli_abab8382cb381bcd' }`） */
export function parseSatoriBotId(satoriId: string): { platform: string; selfId: string } {
  const raw = String(satoriId ?? '').trim();
  const idx = raw.indexOf(':');
  if (idx <= 0) return { platform: 'unknown', selfId: raw };
  return {
    platform: raw.slice(0, idx).trim().toLowerCase() || 'unknown',
    selfId: raw.slice(idx + 1).trim(),
  };
}

/** 将官方 IM 的 ChatRef.type 映射为本插件的 ChatScope */
export function mapImChatScope(chatType: string | undefined, isDirect?: boolean): ChatScope {
  if (isDirect === true) return 'c2c';
  const t = String(chatType ?? '').trim().toLowerCase();
  if (t === 'direct' || t === 'private' || t === 'c2c' || t === 'dm') return 'c2c';
  return 'group';
}

const MEDIA_TAG_TO_KIND: Readonly<Record<string, InboundMediaItem['kind']>> = {
  img: 'image',
  image: 'image',
  file: 'file',
  audio: 'audio',
  voice: 'audio',
  video: 'video',
};

export interface ExtractedElementSummary {
  text: string;
  media: InboundMediaItem[];
  mentionsSelf: boolean;
  mentionsAll: boolean;
}

/** 递归遍历 Satori Element 树，提取纯文本、媒体项与 @ 标记 */
export function extractElements(
  nodes: SatoriElementLike | readonly SatoriElementLike[] | undefined,
  selfId?: string,
): ExtractedElementSummary {
  const media: InboundMediaItem[] = [];
  const textParts: string[] = [];
  let mentionsSelf = false;
  let mentionsAll = false;

  const visit = (node: SatoriElementLike | undefined): void => {
    if (!node || typeof node !== 'object') return;
    const type = String(node.type ?? '').toLowerCase();
    const attrs = (node.attrs && typeof node.attrs === 'object') ? node.attrs : {};

    if (type === 'text') {
      const content = attrs.content;
      if (typeof content === 'string') textParts.push(content);
    } else if (type === 'br') {
      textParts.push('\n');
    } else if (type === 'at') {
      const atType = String(attrs.type ?? '').toLowerCase();
      const id = String(attrs.id ?? '');
      const name = String(attrs.name ?? '');
      if (atType === 'all' || atType === 'here') {
        mentionsAll = true;
        textParts.push(atType === 'here' ? '@here' : '@all');
      } else {
        if (selfId && id && id === selfId) mentionsSelf = true;
        textParts.push(name ? `@${name}` : (id ? `@${id}` : '@'));
      }
    } else if (MEDIA_TAG_TO_KIND[type]) {
      const kind = MEDIA_TAG_TO_KIND[type]!;
      const src = typeof attrs.src === 'string'
        ? attrs.src
        : (typeof attrs.url === 'string' ? attrs.url : '');
      const nameRaw = kind === 'image' ? (attrs.alt ?? attrs.name) : (attrs.name ?? attrs.title ?? attrs.alt);
      const name = typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim() : undefined;
      const mime = typeof attrs.mime === 'string' && attrs.mime.trim()
        ? attrs.mime.trim()
        : (typeof attrs.type === 'string' && attrs.type.includes('/') ? attrs.type : undefined);
      media.push({ kind, src, ...(name ? { name } : {}), ...(mime ? { mime } : {}) });
    }

    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i += 1) {
        visit(node.children[i]);
      }
      if (type === 'p' || type === 'div') textParts.push('\n');
    }
  };

  if (Array.isArray(nodes)) {
    for (const n of nodes) visit(n);
  } else if (nodes) {
    visit(nodes as SatoriElementLike);
  }

  return {
    text: textParts.join('').replace(/\n{3,}/g, '\n\n').trim(),
    media,
    mentionsSelf,
    mentionsAll,
  };
}

/** 剥离句首对本机器人的 @mention（支持飞书 `@机器人名` / `@ou_xxx`） */
export function stripLeadingBotMention(text: string, botHints?: readonly string[]): string {
  let out = String(text ?? '').trim();
  if (!out) return '';
  if (botHints && botHints.length > 0) {
    for (const hint of botHints) {
      const h = String(hint ?? '').trim();
      if (!h) continue;
      const esc = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`^@${esc}[\\s,，:：]+`, 'i');
      if (re.test(out)) {
        out = out.replace(re, '').trim();
        break;
      }
      const exactRe = new RegExp(`^@${esc}$`, 'i');
      if (exactRe.test(out)) return '';
    }
  }
  return out;
}

/** 轻量斜杠命令解析兜底（当上游未给出 `message.command` 时使用） */
export function parseSlashCommand(text: string): ImCommandLike | undefined {
  const s = String(text ?? '').trim();
  if (!s.startsWith('/')) return undefined;
  const m = /^\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})(?:\s+([\s\S]*))?$/.exec(s);
  if (!m) return undefined;
  return { name: m[1]!, rawInput: m[2] ?? '' };
}

/** 主路径转换：`dsh-im` 的 `ImMessageEvent` → `InboundEnvelope` */
export function fromImMessageEvent(ev: ImMessageEventLike): InboundEnvelope {
  const msg = ev.message;
  const satoriId = String(msg.chat?.bot ?? ev.bot?.id ?? '').trim();
  const parsedBot = parseSatoriBotId(satoriId);
  const platform = String(ev.bot?.platform ?? parsedBot.platform ?? 'unknown').trim().toLowerCase() || 'unknown';
  const selfId = String(ev.bot?.selfId ?? parsedBot.selfId ?? '').trim();

  const scope = mapImChatScope(msg.chat?.ref?.type);
  const peerId = String(msg.chat?.ref?.id ?? '').trim()
    || (msg.chat?.key?.includes('|') ? msg.chat.key.slice(msg.chat.key.indexOf('|') + 1) : msg.chat?.key ?? '');

  const extracted = extractElements(msg.content, selfId);
  const rawText = typeof msg.text === 'string' && msg.text.length > 0 ? msg.text : extracted.text;

  const addressed = Boolean(msg.addressed || scope === 'c2c');
  const mentionsSelf = Boolean(msg.mentions?.self || extracted.mentionsSelf);
  const mentionsAll = Boolean(msg.mentions?.all || extracted.mentionsAll);
  const wasMentioned = Boolean(addressed || mentionsSelf || mentionsAll);

  // 若上游已解析好 command，清洗文本直接重建成 `/name rawInput`，否则剥离前导自 @
  const botHints: string[] = [];
  if (selfId) botHints.push(selfId);
  if (Array.isArray(msg.mentions?.users)) {
    for (const u of msg.mentions.users) {
      if (u?.self && u.name) botHints.push(u.name);
      if (u?.self && u.id) botHints.push(u.id);
    }
  }
  const stripped = (mentionsSelf || addressed) ? stripLeadingBotMention(rawText, botHints) : rawText.trim();
  const command = msg.command ?? parseSlashCommand(stripped);
  const text = command
    ? `/${command.name}${command.rawInput ? ` ${command.rawInput.trim()}` : ''}`.trim()
    : stripped;

  const quote: InboundQuote | undefined = msg.quote
    ? {
        key: msg.quote.key,
        ...(msg.quote.sender?.id ? { senderId: msg.quote.sender.id } : {}),
        ...(msg.quote.sender?.name ? { senderName: msg.quote.sender.name } : {}),
        ...(typeof msg.quote.text === 'string' ? { text: msg.quote.text } : {}),
      }
    : undefined;

  return {
    platform,
    satoriId: satoriId || `${platform}:${selfId}`,
    selfId,
    scope,
    peerId,
    messageId: String(msg.key ?? ''),
    senderId: String(msg.sender?.id ?? ''),
    ...(msg.sender?.name ? { senderName: msg.sender.name } : {}),
    text,
    rawText,
    media: extracted.media,
    ...(quote ? { quote } : {}),
    wasMentioned,
    addressed,
    mentionsAll,
    ...(command ? { command } : {}),
    timestamp: typeof msg.time === 'number' && Number.isFinite(msg.time) ? msg.time : Date.now(),
    platformRef: {
      chatKey: String(msg.chat?.key ?? `${satoriId}|${peerId}`),
      messageKey: String(msg.key ?? ''),
      ...(msg.chat?.ref?.type ? { chatType: msg.chat.ref.type } : {}),
      ...(msg.chat?.ref?.name ? { chatName: msg.chat.ref.name } : {}),
      ...(typeof msg.seq === 'number' ? { seq: msg.seq } : {}),
      ...(msg.referrer !== undefined ? { referrer: msg.referrer } : {}),
      ...(msg.chat?.parent ? { parentChatKey: msg.chat.parent } : {}),
      ...(msg.chat?.rootMessage ? { rootMessageKey: msg.chat.rootMessage } : {}),
      via: 'dsh-im',
    },
    raw: ev,
  };
}

/** 兜底路径转换：纯 `cordis-plugin-im-core` 的 `Session` → `InboundEnvelope` */
export function fromSatoriSession(session: SatoriSessionLike): InboundEnvelope {
  const platform = String(session.platform ?? session.bot?.platform ?? 'unknown').trim().toLowerCase() || 'unknown';
  const selfId = String(session.selfId ?? session.bot?.selfId ?? '').trim();
  const satoriId = String(session.bot?.id ?? `${platform}:${selfId}`).trim();
  const scope = mapImChatScope(session.isDirect ? 'direct' : (session.guildId ? 'group' : 'direct'), session.isDirect);
  const peerId = String(session.channelId ?? session.guildId ?? session.userId ?? '').trim();

  const extracted = extractElements(session.elements, selfId);
  const rawText = typeof session.content === 'string' && session.content.length > 0 ? session.content : extracted.text;
  const addressed = scope === 'c2c' || extracted.mentionsSelf;
  const wasMentioned = addressed || extracted.mentionsAll;
  const text = addressed ? stripLeadingBotMention(rawText, selfId ? [selfId] : []) : rawText.trim();
  const command = parseSlashCommand(text);

  const quote: InboundQuote | undefined = session.quote
    ? {
        ...(session.quote.id ? { key: `${satoriId}|${session.quote.id}` } : {}),
        ...(session.quote.user?.id ? { senderId: session.quote.user.id } : {}),
        ...(session.quote.user?.name ? { senderName: session.quote.user.name } : {}),
        ...(typeof session.quote.content === 'string' ? { text: session.quote.content } : {}),
      }
    : undefined;

  const rawMsgId = String(session.messageId ?? '');
  const messageKey = rawMsgId ? `${satoriId}|${rawMsgId}` : `${satoriId}|${Date.now()}`;

  return {
    platform,
    satoriId,
    selfId,
    scope,
    peerId,
    messageId: messageKey,
    senderId: String(session.userId ?? session.author?.id ?? ''),
    ...((session.author?.nick || session.author?.name || session.username)
      ? { senderName: String(session.author?.nick || session.author?.name || session.username) }
      : {}),
    text,
    rawText,
    media: extracted.media,
    ...(quote ? { quote } : {}),
    wasMentioned,
    addressed,
    mentionsAll: extracted.mentionsAll,
    ...(command ? { command } : {}),
    timestamp: typeof session.timestamp === 'number' && Number.isFinite(session.timestamp) ? session.timestamp : Date.now(),
    platformRef: {
      chatKey: `${satoriId}|${peerId}`,
      messageKey,
      chatType: scope === 'c2c' ? 'direct' : 'group',
      via: 'im-core',
    },
    raw: session,
  };
}
