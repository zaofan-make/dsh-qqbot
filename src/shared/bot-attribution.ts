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

/** 构造「其他机器人」的唯一展示标签：`其他机器人:名字#短码`（同名机器人不串台） */
export function formatOtherBotLabel(
  senderName: string | undefined | null,
  senderId: string | undefined | null,
): string {
  const sid = String(senderId ?? '').trim();
  const short = shortBotId(sid);
  const cleanName = cleanInboundText(senderName)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
    .trim();
  const hasRealName = Boolean(cleanName && cleanName !== sid && !/^其他机器人(?::|$)/.test(cleanName));
  if (hasRealName) {
    return short ? `其他机器人:${cleanName}#${short}` : `其他机器人:${cleanName}`;
  }
  if (/^其他机器人(?::|$)/.test(cleanName)) {
    return cleanName;
  }
  return short ? `其他机器人:#${short}` : '其他机器人';
}

/** 历史台账引用归属回填的统一格式化（自己→「你」；其他机器人→「其他机器人:名字#短码」；群友→原样） */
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
    return { senderName: formatOtherBotLabel(rec.n, rec.s), senderId: rec.s, bot: true };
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
