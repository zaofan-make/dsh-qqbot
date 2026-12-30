/**
 * 多机器人群聊归属判定与展示标签（清洁室实现）：
 * - 精准区分「本机自己（me: true / s='self'）」「同群其他机器人（senderIsBot / author.bot / sender.isBot）」与「普通群友」；
 * - 历史/引用/当前消息/插话里：自己标「你」，别的机器人标「其他机器人:名字#senderId短码」（同名机器人也可区分）。
 */
import { cleanInboundText } from './mention-clean.js';

/** 判断一条入站消息是否来自机器人账号（兼容 QQ SDK、QQ raw.author.bot 与官方 IM sender.isBot） */
export function isMessageFromBot(msg: unknown): boolean {
  if (!msg || typeof msg !== 'object') return false;
  const m = msg as {
    senderIsBot?: unknown;
    isBot?: unknown;
    bot?: unknown;
    author?: { bot?: unknown; is_bot?: unknown };
    sender?: { isBot?: unknown; bot?: unknown };
    raw?: {
      author?: { bot?: unknown; is_bot?: unknown };
      message?: { sender?: { isBot?: unknown; bot?: unknown } };
    };
  };
  return (
    m.senderIsBot === true
    || m.isBot === true
    || m.bot === true
    || m.author?.bot === true
    || m.author?.is_bot === true
    || m.sender?.isBot === true
    || m.sender?.bot === true
    || m.raw?.author?.bot === true
    || m.raw?.author?.is_bot === true
    || m.raw?.message?.sender?.isBot === true
    || m.raw?.message?.sender?.bot === true
  );
}

/** 提取用于区分同名其他机器人的短码（取 senderId 末尾 6 位；过短则原样返回） */
export function shortBotId(senderId: string | undefined | null): string {
  const s = String(senderId ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '');
  if (!s || s === 'self') return '';
  return s.length > 6 ? s.slice(-6) : s;
}

/** 按 UTF-16 长度上限安全截断字符串（绝不拆断代理对） */
function clipUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (text.length <= maxUnits) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

/** 构造「其他机器人」的唯一展示标签：`其他机器人:名字#短码`（同名机器人不串台；可选 maxLen 仅截断中间昵称，完整保留前缀与 `#短码`） */
export function formatOtherBotLabel(
  senderName: string | undefined | null,
  senderId: string | undefined | null,
  maxLen?: number,
): string {
  const sid = String(senderId ?? '').trim();
  const short = shortBotId(sid);
  const suffix = short ? `#${short}` : '';
  const prefix = '其他机器人:';
  const cleanName = cleanInboundText(senderName)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
    .trim();

  // 若原始昵称本身以「其他机器人:」开头：仅当已自带当前 senderId 的完整短码后缀时才复用，否则剥离前缀后按当前 senderId 重建
  let body = cleanName;
  if (body.startsWith(prefix)) {
    if (!short || body.endsWith(suffix)) {
      body = body.slice(prefix.length, suffix && body.endsWith(suffix) ? body.length - suffix.length : body.length).trim();
    } else {
      body = body.slice(prefix.length).trim();
    }
  } else if (body === '其他机器人') {
    body = '';
  }

  const hasRealName = Boolean(body && body !== sid);
  let namePart = hasRealName ? body : '';
  if (typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0) {
    const budget = Math.max(0, Math.floor(maxLen) - prefix.length - suffix.length);
    if (namePart.length > budget) {
      namePart = clipUtf16Safe(namePart, budget);
    }
  }
  if (namePart) return `${prefix}${namePart}${suffix}`;
  return suffix ? `${prefix}${suffix}` : '其他机器人';
}

/** 历史台账引用归属回填的统一格式化（自己→「你」；其他机器人→「其他机器人:名字#短码」且预留 32 码元防下游截断短码；群友→原样） */
export function formatHistoryQuoteSender(rec: {
  s?: string;
  n?: string;
  me?: boolean;
  bot?: boolean;
}): { senderName?: string; senderId?: string; me?: boolean; bot?: boolean } {
  if (rec.me === true || rec.s === 'self') {
    return { senderName: '你', senderId: 'self', me: true };
  }
  if (rec.bot === true) {
    return { senderName: formatOtherBotLabel(rec.n, rec.s, 32), senderId: rec.s, bot: true };
  }
  return { senderName: rec.n, senderId: rec.s };
}

/** 有界自身出站 messageId 回声追踪器（按本实例隔离，仅过滤自己发出的回声，不误伤同群其他机器人） */
export function createSelfEchoTracker(maxSize = 200): {
  remember: (id: string | undefined | null) => void;
  has: (id: string | undefined | null) => boolean;
} {
  const ids = new Set<string>();
  const cap = Math.max(16, Math.floor(maxSize));
  return {
    remember(id) {
      const k = String(id ?? '').trim();
      if (!k) return;
      ids.delete(k);
      ids.add(k);
      while (ids.size > cap) {
        const oldest = ids.values().next().value as string | undefined;
        if (oldest === undefined) break;
        ids.delete(oldest);
      }
    },
    has(id) {
      const k = String(id ?? '').trim();
      return Boolean(k && ids.has(k));
    },
  };
}
