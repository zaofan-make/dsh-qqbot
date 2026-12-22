/** 拆解 satoriId（如 `lark:cli_abab8382cb381bcd` → `{ platform: 'lark', selfId: 'cli_abab8382cb381bcd' }`） */
export function parseSatoriBotId(satoriId) {
    const raw = String(satoriId ?? '').trim();
    const idx = raw.indexOf(':');
    if (idx <= 0)
        return { platform: 'unknown', selfId: raw };
    return {
        platform: raw.slice(0, idx).trim().toLowerCase() || 'unknown',
        selfId: raw.slice(idx + 1).trim(),
    };
}
/** 归一化 satoriId（平台段统一小写） */
export function normalizeSatoriBotId(satoriId) {
    const { platform, selfId } = parseSatoriBotId(satoriId);
    if (!platform || platform === 'unknown' || !selfId)
        return '';
    return `${platform}:${selfId}`;
}
/** 将官方 IM 的 ChatRef.type 映射为本插件的 ChatScope */
export function mapImChatScope(chatType, isDirect) {
    if (isDirect === true)
        return 'c2c';
    const t = String(chatType ?? '').trim().toLowerCase();
    if (t === 'direct' || t === 'private' || t === 'c2c' || t === 'dm')
        return 'c2c';
    return 'group';
}
const MEDIA_TAG_TO_KIND = {
    img: 'image',
    image: 'image',
    file: 'file',
    audio: 'audio',
    voice: 'audio',
    video: 'video',
};
/** 递归遍历 Satori Element 树，提取纯文本、媒体项与 @ 标记 */
export function extractElements(nodes, selfId) {
    const media = [];
    const textParts = [];
    let mentionsSelf = false;
    let mentionsAll = false;
    const visit = (node) => {
        if (!node || typeof node !== 'object')
            return;
        const type = String(node.type ?? '').toLowerCase();
        const attrs = (node.attrs && typeof node.attrs === 'object') ? node.attrs : {};
        if (type === 'text') {
            const content = attrs.content;
            if (typeof content === 'string')
                textParts.push(content);
        }
        else if (type === 'br') {
            textParts.push('\n');
        }
        else if (type === 'at') {
            const atType = String(attrs.type ?? '').toLowerCase();
            const id = String(attrs.id ?? '');
            const name = String(attrs.name ?? '');
            if (atType === 'all' || atType === 'here') {
                mentionsAll = true;
                textParts.push(atType === 'here' ? '@here' : '@all');
            }
            else {
                if (selfId && id && id === selfId)
                    mentionsSelf = true;
                textParts.push(name ? `@${name}` : (id ? `@${id}` : '@'));
            }
        }
        else if (MEDIA_TAG_TO_KIND[type]) {
            const kind = MEDIA_TAG_TO_KIND[type];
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
            if (type === 'p' || type === 'div')
                textParts.push('\n');
        }
    };
    if (Array.isArray(nodes)) {
        for (const n of nodes)
            visit(n);
    }
    else if (nodes) {
        visit(nodes);
    }
    return {
        text: textParts.join('').replace(/\n{3,}/g, '\n\n').trim(),
        media,
        mentionsSelf,
        mentionsAll,
    };
}
/** 剥离句首对本机器人的 @mention（支持飞书 `@机器人名`、`@ou_xxx` 与飞书原生占位符 `@_user_1`） */
export function stripLeadingBotMention(text, botHints) {
    let out = String(text ?? '').trim();
    if (!out)
        return '';
    const tryStrip = (pattern, exactPattern) => {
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
            if (!h)
                continue;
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
function findLeadingAtUser(node) {
    if (!node || typeof node !== 'object')
        return undefined;
    const type = String(node.type ?? '').toLowerCase();
    if (type === 'at') {
        const atType = String(node.attrs?.type ?? '').toLowerCase();
        if (atType === 'all' || atType === 'here')
            return undefined;
        const id = typeof node.attrs?.id === 'string' ? node.attrs.id : undefined;
        const name = typeof node.attrs?.name === 'string' ? node.attrs.name : undefined;
        return (id || name) ? { id, name } : undefined;
    }
    if (type === 'message' || type === 'p' || type === 'div') {
        if (!Array.isArray(node.children))
            return undefined;
        for (const child of node.children) {
            if (!child || typeof child !== 'object')
                continue;
            const ct = String(child.type ?? '').toLowerCase();
            if (ct === 'text') {
                if (String(child.attrs?.content ?? '').trim() === '')
                    continue;
                return undefined;
            }
            return findLeadingAtUser(child);
        }
    }
    return undefined;
}
/** 轻量斜杠命令解析兜底（当上游未给出 `message.command` 时使用） */
export function parseSlashCommand(text) {
    const s = String(text ?? '').trim();
    if (!s.startsWith('/'))
        return undefined;
    const m = /^\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})(?:\s+([\s\S]*))?$/.exec(s);
    if (!m)
        return undefined;
    return { name: m[1], rawInput: m[2] ?? '' };
}
/** 主路径转换：`dsh-im` 的 `ImMessageEvent` → `InboundEnvelope` */
export function fromImMessageEvent(ev) {
    const msg = ev.message;
    const rawSatoriId = String(msg.chat?.bot ?? ev.bot?.id ?? '').trim();
    const parsedBot = parseSatoriBotId(rawSatoriId);
    const platform = String(ev.bot?.platform ?? parsedBot.platform ?? 'unknown').trim().toLowerCase() || 'unknown';
    const selfId = String(ev.bot?.selfId ?? parsedBot.selfId ?? '').trim();
    const satoriId = normalizeSatoriBotId(rawSatoriId) || `${platform}:${selfId}`;
    const scope = mapImChatScope(msg.chat?.ref?.type);
    const peerId = String(msg.chat?.ref?.id ?? '').trim()
        || (msg.chat?.key?.includes('|') ? msg.chat.key.slice(msg.chat.key.indexOf('|') + 1) : msg.chat?.key ?? '');
    const extracted = extractElements(msg.content, selfId);
    const rawText = typeof msg.text === 'string' && msg.text.length > 0 ? msg.text : extracted.text;
    const addressed = Boolean(msg.addressed || scope === 'c2c');
    const mentionsSelf = Boolean(msg.mentions?.self || extracted.mentionsSelf);
    const mentionsAll = Boolean(msg.mentions?.all || extracted.mentionsAll);
    const wasMentioned = Boolean(addressed || mentionsSelf || mentionsAll);
    const botHints = [];
    if (selfId)
        botHints.push(selfId);
    const users = Array.isArray(msg.mentions?.users) ? msg.mentions.users : [];
    for (const u of users) {
        if (u?.self && u.name)
            botHints.push(u.name);
        if (u?.self && u.id)
            botHints.push(u.id);
    }
    // 飞书实机抓包：群聊 @机器人 时 mentions.self=true，但 mentions.users[] 里没有 self:true 字段且 id 为机器人 open_id（ou_xxx）；
    // 当仅 @ 了 1 位用户且 mentions.self=true，或消息首节点为 <at type="user"> 时，将其 name/id 纳入剥离候选。
    if (mentionsSelf) {
        if (users.length === 1) {
            if (users[0]?.name)
                botHints.push(users[0].name);
            if (users[0]?.id)
                botHints.push(users[0].id);
        }
        const firstAt = findLeadingAtUser(msg.content);
        if (firstAt?.name)
            botHints.push(firstAt.name);
        if (firstAt?.id)
            botHints.push(firstAt.id);
    }
    const stripped = (mentionsSelf || addressed) ? stripLeadingBotMention(rawText, botHints) : rawText.trim();
    const command = msg.command ?? parseSlashCommand(stripped);
    const text = command
        ? `/${command.name}${command.rawInput ? ` ${command.rawInput.trim()}` : ''}`.trim()
        : stripped;
    const quote = msg.quote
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
/**
 * 兜底路径转换：纯 `cordis-plugin-im-core` 的 `Session` → `InboundEnvelope`
 * - 优先按 `cordis-plugin-im-core@5.0.2` 真实结构（`session.message` + `session.bot`）提取；
 * - 向下兼容旧版 Satori v3 扁平字段（`session.channelId` / `session.content`）。
 */
export function fromSatoriSession(session) {
    const rawBotId = String(session.bot?.id ?? '').trim();
    const parsedBot = parseSatoriBotId(rawBotId);
    const platform = String(session.bot?.platform ?? session.platform ?? parsedBot.platform ?? 'unknown').trim().toLowerCase() || 'unknown';
    const selfId = String(session.bot?.selfId ?? session.selfId ?? parsedBot.selfId ?? '').trim();
    const satoriId = normalizeSatoriBotId(rawBotId) || `${platform}:${selfId}`;
    // ── 路径 A：`cordis-plugin-im-core@5` (`session.message`) ──
    const v5 = session.message;
    if (v5 && typeof v5 === 'object') {
        const scope = mapImChatScope(v5.chat?.type);
        const peerId = String(v5.chat?.id ?? '').trim();
        const extracted = extractElements(v5.content, selfId);
        const rawText = typeof v5.text === 'string' && v5.text.length > 0 ? v5.text : extracted.text;
        const mentionsSelf = Boolean(v5.mentions?.self || extracted.mentionsSelf);
        const mentionsAll = Boolean(v5.mentions?.all || extracted.mentionsAll);
        const addressed = scope === 'c2c' || mentionsSelf;
        const wasMentioned = addressed || mentionsAll;
        const botHints = [];
        if (selfId)
            botHints.push(selfId);
        if (Array.isArray(v5.mentions?.users)) {
            for (const u of v5.mentions.users) {
                if (u?.self && u.name)
                    botHints.push(u.name);
                if (u?.self && u.id)
                    botHints.push(u.id);
            }
        }
        const stripped = addressed ? stripLeadingBotMention(rawText, botHints) : rawText.trim();
        const command = parseSlashCommand(stripped);
        const text = command
            ? `/${command.name}${command.rawInput ? ` ${command.rawInput.trim()}` : ''}`.trim()
            : stripped;
        const quote = v5.quote
            ? {
                ...(v5.quote.id ? { key: `${satoriId}|${v5.quote.id}` } : {}),
                ...(v5.quote.sender?.id ? { senderId: v5.quote.sender.id } : {}),
                ...(v5.quote.sender?.name ? { senderName: v5.quote.sender.name } : {}),
                ...(typeof v5.quote.text === 'string' ? { text: v5.quote.text } : {}),
            }
            : undefined;
        const rawMsgId = String(v5.id ?? '').trim();
        const messageKey = rawMsgId ? `${satoriId}|${rawMsgId}` : `${satoriId}|${Date.now()}`;
        const referrer = v5.referrer !== undefined ? v5.referrer : session.referrer;
        return {
            platform,
            satoriId,
            selfId,
            scope,
            peerId,
            messageId: messageKey,
            senderId: String(v5.sender?.id ?? ''),
            ...(v5.sender?.name ? { senderName: v5.sender.name } : {}),
            text,
            rawText,
            media: extracted.media,
            ...(quote ? { quote } : {}),
            wasMentioned,
            addressed,
            mentionsAll,
            ...(command ? { command } : {}),
            timestamp: typeof v5.time === 'number' && Number.isFinite(v5.time)
                ? v5.time
                : (typeof session.timestamp === 'number' && Number.isFinite(session.timestamp) ? session.timestamp : Date.now()),
            platformRef: {
                chatKey: `${satoriId}|${peerId}`,
                messageKey,
                ...(v5.chat?.type ? { chatType: v5.chat.type } : {}),
                ...(v5.chat?.name ? { chatName: v5.chat.name } : {}),
                ...(referrer !== undefined ? { referrer } : {}),
                via: 'im-core',
            },
            raw: session,
        };
    }
    // ── 路径 B：兼容旧版 Satori v3 扁平结构 ──
    const scope = mapImChatScope(session.isDirect ? 'direct' : (session.guildId ? 'group' : 'direct'), session.isDirect);
    const peerId = String(session.channelId ?? session.guildId ?? session.userId ?? '').trim();
    const extracted = extractElements(session.elements, selfId);
    const rawText = typeof session.content === 'string' && session.content.length > 0 ? session.content : extracted.text;
    const addressed = scope === 'c2c' || extracted.mentionsSelf;
    const wasMentioned = addressed || extracted.mentionsAll;
    const text = addressed ? stripLeadingBotMention(rawText, selfId ? [selfId] : []) : rawText.trim();
    const command = parseSlashCommand(text);
    const quote = session.quote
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
            ...(session.referrer !== undefined ? { referrer: session.referrer } : {}),
            via: 'im-core',
        },
        raw: session,
    };
}
//# sourceMappingURL=envelope.js.map