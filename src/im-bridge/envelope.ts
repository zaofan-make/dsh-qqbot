/**
 * 官方 IM 栈事件 → 平台无关 InboundEnvelope 转换器。
 *
 * - `fromImMessageEvent(ev)`: 主路径（dsh-im `im/message` 瀑布流）
 * - `fromSatoriSession(session)`: 兜底路径（兼容 `cordis-plugin-im-core@5` 的 `session.message` 与旧 Satori v3）
 */
import type { ChatScope } from '../types.js';
import { extractSlashCommandTextForSelf } from '../shared/mention-clean.js';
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

/** 归一化 satoriId（平台段统一小写） */
export function normalizeSatoriBotId(satoriId: string): string {
  const { platform, selfId } = parseSatoriBotId(satoriId);
  if (!platform || platform === 'unknown' || !selfId) return '';
  return `${platform}:${selfId}`;
}

/** 将官方 IM 的 ChatRef.type 映射为本插件的 ChatScope */
export function mapImChatScope(chatType: string | undefined, isDirect?: boolean): ChatScope {
  if (isDirect === true) return 'c2c';
  const t = String(chatType ?? '').trim().toLowerCase();
  if (t === 'direct' || t === 'private' || t === 'c2c' || t === 'dm') return 'c2c';
  return 'group';
}

/** 从完整 `ImChatKey`（如 `lark:cli_xxx|oc_123`）中提取裸平台 ID */
export function extractChatIdFromKey(chatKey: string | undefined): string | undefined {
  const raw = String(chatKey ?? '').trim();
  if (!raw) return undefined;
  const sep = raw.indexOf('|');
  const id = sep >= 0 ? raw.slice(sep + 1).trim() : raw;
  return id || undefined;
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

/** 剥离句首对本机器人的 @mention（支持飞书 `@机器人名`、`@ou_xxx` 与飞书原生占位符 `@_user_1`） */
export function stripLeadingBotMention(text: string, botHints?: readonly string[]): string {
  let out = String(text ?? '').trim();
  if (!out) return '';
  const tryStrip = (pattern: RegExp, exactPattern: RegExp): boolean => {
    if (pattern.test(out)) {
      out = out.replace(pattern, '').trim();
      return true;
    }
    if (exactPattern.test(out)) {
      out = '';
      return true;
    }
    return false;
  };
  if (botHints && botHints.length > 0) {
    for (const hint of botHints) {
      const h = String(hint ?? '').trim();
      if (!h) continue;
      const esc = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (tryStrip(new RegExp(`^@${esc}[\\s,，:：]+`, 'i'), new RegExp(`^@${esc}$`, 'i'))) {
        return out;
      }
    }
  }
  // 飞书群聊未展开的原生占位符（如 `@_user_1 /help`）
  tryStrip(/^@_user_\d+[\s,，:：]+/i, /^@_user_\d+$/i);
  return out;
}

/** 找到消息树最前端的首个 `<at type="user">`（跳过空白文本和外层 `<message>/<p>` 包装） */
function findLeadingAtUser(node: SatoriElementLike | undefined): { id?: string; name?: string } | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const type = String(node.type ?? '').toLowerCase();
  if (type === 'at') {
    const atType = String(node.attrs?.type ?? '').toLowerCase();
    if (atType === 'all' || atType === 'here') return undefined;
    const id = typeof node.attrs?.id === 'string' ? node.attrs.id : undefined;
    const name = typeof node.attrs?.name === 'string' ? node.attrs.name : undefined;
    return (id || name) ? { id, name } : undefined;
  }
  if (type === 'message' || type === 'p' || type === 'div') {
    if (!Array.isArray(node.children)) return undefined;
    for (const child of node.children) {
      if (!child || typeof child !== 'object') continue;
      const ct = String(child.type ?? '').toLowerCase();
      if (ct === 'text') {
        if (String(child.attrs?.content ?? '').trim() === '') continue;
        return undefined;
      }
      return findLeadingAtUser(child);
    }
  }
  return undefined;
}

/** 轻量斜杠命令解析兜底（支持 Telegram `/cmd@botusername`；若带 `@目标` 且已知本机候选名，仅匹配本机才认领，不抢同群其他机器人命令） */
export function parseSlashCommand(text: string, botHints?: readonly string[]): ImCommandLike | undefined {
  const s = String(text ?? '').trim();
  if (!s.startsWith('/')) return undefined;
  const m = /^\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})(?:@([a-zA-Z0-9_]{2,64}))?(?:\s+([\s\S]*))?$/.exec(s);
  if (!m) return undefined;
  const targetBot = m[2];
  if (targetBot && botHints && botHints.length > 0) {
    const lowTarget = targetBot.toLowerCase();
    const matched = botHints.some((h) => String(h ?? '').trim().replace(/^@/, '').toLowerCase() === lowTarget);
    if (!matched) return undefined;
  }
  return { name: m[1]!, rawInput: m[3] ?? '' };
}

/**
 * 收集可安全剥离的前导「@机器人」候选名/ID（跨飞书 / Telegram / Discord / QQ 通用）：
 * - 始终包含 selfId、明确标注 `self: true` 的被提及成员、以及已知 botLabel；
 * - 仅当 `mentionsSelf === true` 且 `users.length === 1` 时，才把唯一被提及成员纳入候选（解决飞书 `mentions.users[]` 缺 `self: true` 且 id 为 `ou_xxx`）；
 * - 多 `@` 场景（如 `@张三 @鲸鱼 ...`）严禁盲剥首个 `<at>`，仅当首个 `<at>` 明确匹配机器人身份或名称时才纳入候选，防止误删普通群友。
 */
function collectBotMentionHints(
  selfId: string,
  mentionsSelf: boolean,
  users: readonly { id?: string; name?: string; self?: boolean }[],
  content: unknown,
  botLabel?: string,
): string[] {
  const botHints: string[] = [];
  const push = (v: unknown) => {
    const s = String(v ?? '').trim();
    if (s && !botHints.includes(s)) botHints.push(s);
  };
  if (selfId) push(selfId);
  if (botLabel) push(botLabel);
  for (const u of users) {
    if (u?.self) {
      push(u.name);
      push(u.id);
    }
  }
  if (mentionsSelf) {
    if (users.length === 1) {
      push(users[0]?.name);
      push(users[0]?.id);
    }
    const firstAt = findLeadingAtUser(content as SatoriElementLike | undefined);
    if (firstAt) {
      const matchedSelfUser = firstAt.id
        ? users.find((u) => u?.id === firstAt.id && u.self === true)
        : undefined;
      const matchesSelfId = Boolean(selfId && firstAt.id && firstAt.id === selfId);
      const matchesLabel = Boolean(botLabel && firstAt.name && firstAt.name.toLowerCase() === botLabel.trim().toLowerCase());
      const isOnlyMention = users.length <= 1;
      if (matchedSelfUser || matchesSelfId || matchesLabel || isOnlyMention) {
        push(firstAt.name);
        push(firstAt.id);
      }
    }
  }
  return botHints;
}

/** 主路径转换：`dsh-im` 的 `ImMessageEvent` → `InboundEnvelope` */
export function fromImMessageEvent(
  ev: ImMessageEventLike,
  botLabel?: string,
  extraBotHints?: readonly string[],
): InboundEnvelope {
  const msg = ev.message;
  const rawSatoriId = String(msg.chat?.bot ?? ev.bot?.id ?? '').trim();
  const parsedBot = parseSatoriBotId(rawSatoriId);
  const platform = String(ev.bot?.platform ?? parsedBot.platform ?? 'unknown').trim().toLowerCase() || 'unknown';
  const selfId = String(ev.bot?.selfId ?? parsedBot.selfId ?? '').trim();
  const satoriId = normalizeSatoriBotId(rawSatoriId) || `${platform}:${selfId}`;

  const rawChatType = String(msg.chat?.ref?.type ?? '').trim().toLowerCase();
  const isThread = rawChatType === 'thread';
  const scope = mapImChatScope(msg.chat?.ref?.type);
  const peerId = String(msg.chat?.ref?.id ?? '').trim()
    || (msg.chat?.key?.includes('|') ? msg.chat.key.slice(msg.chat.key.indexOf('|') + 1) : msg.chat?.key ?? '');
  const rawParentPeerId = isThread
    ? (String(msg.chat?.ref?.parent?.id ?? '').trim() || extractChatIdFromKey(msg.chat?.parent))
    : undefined;
  const parentChatKey = isThread
    ? (String(msg.chat?.parent ?? '').trim() || (rawParentPeerId ? `${satoriId}|${rawParentPeerId}` : undefined))
    : undefined;
  const parentPeerId = isThread ? (rawParentPeerId || extractChatIdFromKey(parentChatKey)) : undefined;
  const parentScope = isThread && msg.chat?.ref?.parent?.type
    ? mapImChatScope(msg.chat.ref.parent.type)
    : undefined;
  const parentChatName = isThread && typeof msg.chat?.ref?.parent?.name === 'string' && msg.chat.ref.parent.name.trim()
    ? msg.chat.ref.parent.name.trim()
    : undefined;
  const rootMessageKey = isThread
    ? (String(msg.chat?.rootMessage ?? '').trim()
      || (msg.chat?.ref?.rootMessageId ? `${satoriId}|${String(msg.chat.ref.rootMessageId).trim()}` : undefined))
    : undefined;

  const extracted = extractElements(msg.content, selfId);
  const rawText = typeof msg.text === 'string' && msg.text.length > 0 ? msg.text : extracted.text;

  const addressed = Boolean(msg.addressed || scope === 'c2c');
  const mentionsSelf = Boolean(msg.mentions?.self || extracted.mentionsSelf);
  const mentionsAll = Boolean(msg.mentions?.all || extracted.mentionsAll);
  const wasMentioned = Boolean(addressed || mentionsSelf || mentionsAll);
  const isSelfMessage = Boolean(msg.via === 'self' || msg.sender?.self === true);
  const senderIsBot = Boolean(!isSelfMessage && (msg.sender?.isBot === true || msg.sender?.bot === true));

  const users = Array.isArray(msg.mentions?.users) ? msg.mentions.users : [];
  const botHints = collectBotMentionHints(selfId, mentionsSelf, users, msg.content, botLabel);
  const botMeta = ev.bot as unknown as { username?: string; user?: { name?: string } } | undefined;
  for (const h of [botMeta?.username, botMeta?.user?.name, ...(extraBotHints ?? [])]) {
    const s = String(h ?? '').trim().replace(/^@/, '');
    if (s && !botHints.includes(s)) botHints.push(s);
  }
  const stripped = (mentionsSelf || addressed) ? stripLeadingBotMention(rawText, botHints) : rawText.trim();
  // 群聊下无论是否 addressed/mentionsSelf（例如回复本机消息时写了 `/preset@other_bot`），
  // 只要正文含指向其他机器人的命令后缀或行首 @其他机器人，就一律拒收上游命令与本地解析
  const groupSelfCmd = scope === 'group' && rawText.trim()
    ? extractSlashCommandTextForSelf({
        content: stripped,
        isGroup: true,
        wasMentioned: Boolean(mentionsSelf || addressed),
        selfHints: botHints,
      })
    : undefined;
  const upstreamCommand = (() => {
    if (!msg.command) return undefined;
    if (scope === 'group') {
      const mAt = /^([^@\s]+)@([^\s]+)$/.exec(String(msg.command.name ?? '').trim());
      if (mAt) {
        const target = mAt[2]!.toLowerCase();
        const matched = botHints.some((h) => String(h ?? '').trim().replace(/^@/, '').toLowerCase() === target);
        if (!matched) return undefined;
        return { name: mAt[1]!, rawInput: msg.command.rawInput };
      }
      if (rawText.trim() && groupSelfCmd === null) {
        return undefined;
      }
    }
    return msg.command;
  })();
  const command = upstreamCommand ?? (scope === 'group' && rawText.trim() && groupSelfCmd === null
    ? undefined
    : parseSlashCommand(stripped, botHints));
  const text = command
    ? `/${command.name}${command.rawInput ? ` ${command.rawInput.trim()}` : ''}`.trim()
    : stripped;

  const quote: InboundQuote | undefined = msg.quote
    ? {
        ...(msg.quote.key ? { key: msg.quote.key } : (msg.quote.id ? { key: `${satoriId}|${msg.quote.id}` } : {})),
        ...(msg.quote.sender?.id ? { senderId: msg.quote.sender.id } : {}),
        ...(msg.quote.sender?.name ? { senderName: msg.quote.sender.name } : {}),
        ...(typeof msg.quote.text === 'string' ? { text: msg.quote.text } : {}),
      }
    : undefined;

  return {
    platform,
    satoriId,
    selfId,
    scope,
    peerId,
    ...(isThread ? { isThread: true } : {}),
    ...(parentChatKey ? { parentChatKey } : {}),
    ...(parentPeerId ? { parentPeerId } : {}),
    ...(parentScope ? { parentScope } : {}),
    ...(rootMessageKey ? { rootMessageKey } : {}),
    messageId: String(msg.key ?? ''),
    senderId: String(msg.sender?.id ?? ''),
    ...(msg.sender?.name ? { senderName: msg.sender.name } : {}),
    text,
    rawText,
    media: extracted.media,
    ...(quote ? { quote } : {}),
    wasMentioned,
    mentionsSelf,
    ...(botHints.length > 0 ? { botHints } : {}),
    addressed,
    mentionsAll,
    isSelfMessage,
    ...(senderIsBot ? { senderIsBot: true } : {}),
    ...(command ? { command } : {}),
    timestamp: typeof msg.time === 'number' && Number.isFinite(msg.time) ? msg.time : Date.now(),
    platformRef: {
      chatKey: String(msg.chat?.key ?? `${satoriId}|${peerId}`),
      messageKey: String(msg.key ?? ''),
      ...(msg.chat?.ref?.type ? { chatType: msg.chat.ref.type } : {}),
      ...(msg.chat?.ref?.name ? { chatName: msg.chat.ref.name } : {}),
      ...(typeof msg.seq === 'number' ? { seq: msg.seq } : {}),
      ...(msg.referrer !== undefined ? { referrer: msg.referrer } : {}),
      ...(isThread ? { isThread: true } : {}),
      ...(parentChatKey ? { parentChatKey } : {}),
      ...(parentPeerId ? { parentPeerId } : {}),
      ...(parentScope ? { parentScope } : {}),
      ...(parentChatName ? { parentChatName } : {}),
      ...(rootMessageKey ? { rootMessageKey } : {}),
      via: 'dsh-im',
    },
    raw: ev,
  };
}

/**
 * 兜底路径转换：纯 `cordis-plugin-im-core@5` 的 `Session`（`session.message` + `session.bot`）→ `InboundEnvelope`
 */
export function fromSatoriSession(session: SatoriSessionLike, botLabel?: string): InboundEnvelope {
  const rawBotId = String(session.bot?.id ?? '').trim();
  const parsedBot = parseSatoriBotId(rawBotId);
  const platform = String(session.bot?.platform ?? session.platform ?? parsedBot.platform ?? 'unknown').trim().toLowerCase() || 'unknown';
  const selfId = String(session.bot?.selfId ?? session.selfId ?? parsedBot.selfId ?? '').trim();
  const satoriId = normalizeSatoriBotId(rawBotId) || `${platform}:${selfId}`;

  const v5 = session.message && typeof session.message === 'object' ? session.message : undefined;
  const isThread = String(v5?.chat?.type ?? '').trim().toLowerCase() === 'thread';
  const scope = mapImChatScope(v5?.chat?.type);
  const peerId = String(v5?.chat?.id ?? '').trim();
  const parentPeerId = isThread ? (String(v5?.chat?.parent?.id ?? '').trim() || undefined) : undefined;
  const parentScope = isThread && v5?.chat?.parent?.type
    ? mapImChatScope(v5.chat.parent.type)
    : undefined;
  const parentChatKey = isThread && parentPeerId ? `${satoriId}|${parentPeerId}` : undefined;
  const parentChatName = isThread && typeof v5?.chat?.parent?.name === 'string' && v5.chat.parent.name.trim()
    ? v5.chat.parent.name.trim()
    : undefined;
  const rootMessageKey = isThread && v5?.chat?.rootMessageId
    ? `${satoriId}|${String(v5.chat.rootMessageId).trim()}`
    : undefined;
  const extracted = extractElements(v5?.content, selfId);
  const rawText = typeof v5?.text === 'string' && v5.text.length > 0 ? v5.text : extracted.text;
  const mentionsSelf = Boolean(v5?.mentions?.self || extracted.mentionsSelf);
  const mentionsAll = Boolean(v5?.mentions?.all || extracted.mentionsAll);
  const addressed = scope === 'c2c' || mentionsSelf;
  const wasMentioned = addressed || mentionsAll;
  const isSelfMessage = Boolean(v5?.sender?.self === true || (selfId && v5?.sender?.id === selfId));
  const legacyAuthor = session.author as { isBot?: boolean; bot?: boolean } | undefined;
  const legacyUser = (session as unknown as { user?: { isBot?: boolean; bot?: boolean } }).user;
  const senderIsBot = Boolean(
    !isSelfMessage
    && (v5?.sender?.isBot === true
      || v5?.sender?.bot === true
      || legacyAuthor?.isBot === true
      || legacyAuthor?.bot === true
      || legacyUser?.isBot === true
      || legacyUser?.bot === true),
  );

  const v5Users = Array.isArray(v5?.mentions?.users) ? v5.mentions.users : [];
  const botHints = collectBotMentionHints(selfId, mentionsSelf, v5Users, v5?.content, botLabel);
  const satoriBotMeta = session.bot as unknown as { username?: string; name?: string; user?: { name?: string; username?: string } } | undefined;
  for (const h of [satoriBotMeta?.username, satoriBotMeta?.name, satoriBotMeta?.user?.username, satoriBotMeta?.user?.name]) {
    const s = String(h ?? '').trim().replace(/^@/, '');
    if (s && !botHints.includes(s)) botHints.push(s);
  }
  const stripped = addressed ? stripLeadingBotMention(rawText, botHints) : rawText.trim();
  const command = parseSlashCommand(stripped, botHints);
  const text = command
    ? `/${command.name}${command.rawInput ? ` ${command.rawInput.trim()}` : ''}`.trim()
    : stripped;

  const quote: InboundQuote | undefined = v5?.quote
    ? {
        ...(v5.quote.id ? { key: `${satoriId}|${v5.quote.id}` } : {}),
        ...(v5.quote.sender?.id ? { senderId: v5.quote.sender.id } : {}),
        ...(v5.quote.sender?.name ? { senderName: v5.quote.sender.name } : {}),
        ...(typeof v5.quote.text === 'string' ? { text: v5.quote.text } : {}),
      }
    : undefined;

  const rawMsgId = String(v5?.id ?? '').trim();
  const messageKey = rawMsgId ? `${satoriId}|${rawMsgId}` : `${satoriId}|${Date.now()}`;
  const referrer = v5?.referrer !== undefined ? v5.referrer : session.referrer;

  return {
    platform,
    satoriId,
    selfId,
    scope,
    peerId,
    ...(isThread ? { isThread: true } : {}),
    ...(parentChatKey ? { parentChatKey } : {}),
    ...(parentPeerId ? { parentPeerId } : {}),
    ...(parentScope ? { parentScope } : {}),
    ...(rootMessageKey ? { rootMessageKey } : {}),
    messageId: messageKey,
    senderId: String(v5?.sender?.id ?? ''),
    ...(v5?.sender?.name ? { senderName: v5.sender.name } : {}),
    text,
    rawText,
    media: extracted.media,
    ...(quote ? { quote } : {}),
    wasMentioned,
    mentionsSelf,
    ...(botHints.length > 0 ? { botHints } : {}),
    addressed,
    mentionsAll,
    isSelfMessage,
    ...(senderIsBot ? { senderIsBot: true } : {}),
    ...(command ? { command } : {}),
    timestamp: typeof v5?.time === 'number' && Number.isFinite(v5.time)
      ? v5.time
      : (typeof session.timestamp === 'number' && Number.isFinite(session.timestamp) ? session.timestamp : Date.now()),
    platformRef: {
      chatKey: `${satoriId}|${peerId}`,
      messageKey,
      ...(v5?.chat?.type ? { chatType: v5.chat.type } : {}),
      ...(v5?.chat?.name ? { chatName: v5.chat.name } : {}),
      ...(referrer !== undefined ? { referrer } : {}),
      ...(isThread ? { isThread: true } : {}),
      ...(parentChatKey ? { parentChatKey } : {}),
      ...(parentPeerId ? { parentPeerId } : {}),
      ...(parentScope ? { parentScope } : {}),
      ...(parentChatName ? { parentChatName } : {}),
      ...(rootMessageKey ? { rootMessageKey } : {}),
      via: 'im-core',
    },
    raw: session,
  };
}
