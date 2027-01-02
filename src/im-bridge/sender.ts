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
import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Logger, ReplyTarget } from '../types.js';
import type {
  QQBotSender,
  StreamSessionLike,
  UpdateMarkdownCardOptions,
  UpdateMarkdownCardResult,
} from '../transport/outbound-buffer.js';
import { isUncertainNetworkError, type OutboundDecorations } from '../features/ext-outbound.js';
import { getStickerGate, StickerGateDenied } from '../features/sticker-gate.js';
import { loadKnownThreadParents } from '../features/warm-sessions.js';
import { maskMarkdownFencedBlocks } from '../transport/strip-artifacts.js';
import { probeOfficialChannelInfo, type ChannelInfo } from '../features/channel-capabilities.js';
import { buildOfficialButtonCardElement, OfficialButtonRegistry, OfficialControlStateStore } from './buttons.js';
import { StreamResumeStore } from './stream-resume-store.js';
import {
  buildOfficialMarkdownElement,
  getOfficialPlatformProfile,
  type ChannelCapabilities,
  type ImChatLike,
  type ImCoreBotLike,
  type ImMessageHandleLike,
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
  isThread?: boolean;
  parentPeerId?: string;
  parentChatKey?: string;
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
  /** 可选外部注入的独立控件状态缓存（未传时内部自动创建） */
  controlStates?: OfficialControlStateStore;
  /** 可选外部注入的流式续写句柄持久化存储（未传且存在 dataRoot 时内部自动创建） */
  streamResumeStore?: StreamResumeStore;
  /** 可选实例数据根（用于 `known-chats.jsonl` 持久化话题父群兜底查找与流式续写句柄落盘） */
  dataRoot?: string;
  /** 可选表情包图库目录（传入后 `sendMedia` 同步执行 `StickerGate` 检查并继承父群 `bannedGroups`） */
  stickerDir?: string;
  /** 可选回合消息追踪器：在发送进入异步链路前同步捕获当前会话与回合代次，回执到达后按代次安全登记全部消息分片 ID */
  beginTurnMessageTrack?: (
    peerId: string,
    scope: 'group' | 'c2c',
  ) => ((messageIds: readonly string[]) => void) | undefined;
  logger: Logger;
}

export interface OpenThreadChatResult {
  ok: boolean;
  chat?: ImChatLike;
  replyTarget?: ReplyTarget;
  error?: string;
}

export interface OfficialImSender extends QQBotSender {
  readonly capabilities: ChannelCapabilities;
  readonly satoriId: string;
  readonly buttonRegistry: OfficialButtonRegistry;
  /** 独立 `im/select` / `im/check` 控件的服务端有界带 TTL 状态缓存 */
  readonly controlStates: OfficialControlStateStore;
  /** 跨重启流式续写句柄存储（仅配置了 `dataRoot` 或显式注入时可用） */
  readonly streamResumeStore?: StreamResumeStore;
  /** 实时探测当前官方 IM 通道能力与平台限额（支持扩展按平台/能力分支） */
  channelInfo(chatKey?: string): ChannelInfo;
  /** DSH 0.4：封装 `ctx.im.threadChat(parentChatKey, rootMessageId)` 打开子话题聊天 */
  openThreadChat(parentTarget: ReplyTarget, rootMessageId: string): Promise<OpenThreadChatResult>;
  rememberInboundContext(env: InboundEnvelope, opts?: { updateLastMessage?: boolean }): void;
  getPeerContext(peerId: string): InboundPeerContext | undefined;
  getImService(): ImServiceLike | undefined;
}

const MAX_PEER_CTX = 500;
const PEER_CTX_TTL_MS = 2 * 60 * 60_000;
const MAX_QUOTED_KEYS = 500;
const MAX_TRACKED_CARDS = 500;

interface TrackedCardEntry {
  cardHandle: string;
  chatKey: string;
  scope: 'group' | 'c2c';
  peerId: string;
  messageId?: string;
  handle: ImMessageHandleLike;
  buttonIds: string[];
  aliases: Set<string>;
  updatedAt: number;
}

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

/**
 * 官方 IM 通道（飞书 Card 2.0 / Telegram sendPhoto+caption 等）原生支持 Markdown 图文混排：
 * `im-markdown` 会把 `![alt](src)` 转为标准 Satori `<img src="...">` 并由平台适配器自动上传。
 * 但 `im-core` 资源解析器只认 `file://` / `http(s)://` / `data:`，不认 Windows 裸盘符 `D:\...`；
 * 这里把 Markdown 中真实存在的本地绝对路径规范写为 `file://` URL，开箱即享图文同发。
 */
const OFFICIAL_MD_IMG_RE = /!\[((?:\\.|[^\\\[\]]|\[(?:\\.|[^\\\[\]])*\])*)\]\(\s*(?:<([^>\n]+)>|((?:[^()\s"\n<>]|\([^()"\n]*\))+(?:[ \t\u00a0]+(?:[^()\s"\n<>]|\([^()"\n]*\))+)*))([ \t]+"[^"\n]*")?\s*\)/g;
const OFFICIAL_INLINE_CODE_RE = /(`+)[^\r\n]*?\1/g;

function isExistingRegularFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function rewriteLocalMarkdownImagesToFileUrls(
  text: string,
  fileExists: (p: string) => boolean = isExistingRegularFile,
): string {
  const src = String(text ?? '');
  if (!src || src.indexOf('![') < 0) return src;

  // 先按 CommonMark 规则掩码围栏代码块（支持闭合围栏长于开启围栏及缩进差异），再掩码行内代码
  const fenced = maskMarkdownFencedBlocks(src, '\uE001IMF');
  const held: string[] = [];
  const masked = fenced.text.replace(OFFICIAL_INLINE_CODE_RE, (m) => {
    const idx = held.length;
    held.push(m);
    return `\uE001IMC${idx}\uE002`;
  });

  let rewritten = masked.replace(
    OFFICIAL_MD_IMG_RE,
    (full, alt: string, angleSrc?: string, bareSrc?: string, title?: string, offset?: number, whole?: string) => {
      // 跳过被反斜杠转义的 `\![alt](path)`（前面连续奇数个反斜杠）
      if (typeof offset === 'number' && typeof whole === 'string') {
        let bs = 0;
        for (let i = offset - 1; i >= 0 && whole[i] === '\\'; i -= 1) bs += 1;
        if (bs % 2 === 1) return full;
      }
      const rawTarget = String(angleSrc ?? bareSrc ?? '').trim();
      if (!rawTarget || /^(https?:|file:|data:|qqbot-media:)/i.test(rawTarget)) return full;
      if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(rawTarget)) return full;
      try {
        const abs = resolvePath(rawTarget);
        if (!fileExists(abs)) return full;
        // 编码路径中的圆括号，防止 `file:///.../a)b.png` 截断 Markdown 图片语法
        const href = pathToFileURL(abs).href.replace(/\(/g, '%28').replace(/\)/g, '%29');
        return `![${alt}](${href}${title ?? ''})`;
      } catch {
        return full;
      }
    },
  );

  for (let i = held.length - 1; i >= 0; i -= 1) {
    rewritten = rewritten.replace(`\uE001IMC${i}\uE002`, () => held[i]!);
  }
  return fenced.restore(rewritten);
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

function extractResultMessageId(res: unknown): string | undefined {
  if (!res || typeof res !== 'object') return undefined;
  const r = res as Omit<ImSendResultLike, 'message'> & {
    id?: string;
    message?: { id?: string; key?: string };
    parts?: readonly { id?: string }[];
    ids?: readonly string[];
  };
  return r.handle?.parts?.[0]?.id
    ?? r.message?.id
    ?? r.message?.key
    ?? r.handle?.ids?.[0]
    ?? r.handle?.id
    ?? r.parts?.[0]?.id
    ?? r.ids?.[0]
    ?? r.id;
}

export function createOfficialImSender(opts: OfficialImSenderOptions): OfficialImSender {
  const { satoriId, platform, getIm, getFallbackBot, stickerDir, logger } = opts;
  const peerContexts = new Map<string, InboundPeerContext>();
  const quotedOnce = new Set<string>();
  const buttonRegistry = opts.buttonRegistry ?? new OfficialButtonRegistry();
  const controlStates = opts.controlStates ?? new OfficialControlStateStore();
  const streamResumeStore = opts.streamResumeStore ?? (opts.dataRoot ? new StreamResumeStore({ dataRoot: opts.dataRoot, satoriId }) : undefined);
  // 按发送器实例隔离的已发卡片句柄表（LRU 上限 500；键为不透明短句柄 ch_<8hex>）
  const trackedCards = new Map<string, TrackedCardEntry>();
  const cardByMessageId = new Map<string, string>();
  // 业务 cardId 别名按 `${chatKey}\0${alias}` 作用域隔离，杜绝跨群/跨私聊同名 cardId 互相篡改
  const cardByScopedAlias = new Map<string, string>();
  // 按 cardHandle 串行化原地编辑，防止并发响应乱序吊销当前可见页按钮或抢答覆盖终态
  const cardEditChains = new Map<string, Promise<unknown>>();

  const aliasKeyOf = (chatKey: string, alias: string): string => `${chatKey}\0${alias}`;
  const normalizeMsgId = (raw?: string): string | undefined => {
    const s = String(raw ?? '').trim();
    if (!s) return undefined;
    const prefix = `${satoriId}|`;
    return s.startsWith(prefix) ? s.slice(prefix.length) : s;
  };

  const extractAllResultMessageIds = (res: unknown): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    const addId = (raw: unknown): void => {
      if (typeof raw !== 'string') return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      const clean = normalizeMsgId(trimmed);
      if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); }
      if (!seen.has(trimmed)) { seen.add(trimmed); out.push(trimmed); }
    };
    if (res && typeof res === 'object') {
      const r = res as Omit<ImSendResultLike, 'message'> & {
        id?: string;
        message?: { id?: string; key?: string };
        parts?: readonly { id?: string }[];
        ids?: readonly string[];
      };
      if (Array.isArray(r.handle?.parts)) {
        for (const p of r.handle.parts) addId(p?.id);
      }
      if (Array.isArray(r.handle?.ids)) {
        for (const id of r.handle.ids) addId(id);
      }
      addId(r.handle?.id);
      addId(r.message?.id);
      addId(r.message?.key);
      if (Array.isArray(r.parts)) {
        for (const p of r.parts) addId(p?.id);
      }
      if (Array.isArray(r.ids)) {
        for (const id of r.ids) addId(id);
      }
      addId(r.id);
    }
    return out;
  };

  /** 在异步发送发起前同步固定本回合归属，异步回执/流式 onOpen 到来时登记全部分片 ID */
  const startTurnTrack = (target: ReplyTarget): ((res: unknown) => void) => {
    const pref = target.platformRef as { skipTurnTrack?: boolean } | undefined;
    if (!opts.beginTurnMessageTrack || pref?.skipTurnTrack === true) {
      return () => {};
    }
    const commit = opts.beginTurnMessageTrack(target.targetId, target.scope);
    if (!commit) return () => {};
    return (res: unknown) => {
      const ids = extractAllResultMessageIds(res);
      if (ids.length === 0) return;
      try { commit(ids); } catch { /* ignore */ }
    };
  };

  const removeTrackedCard = (cardHandle: string): void => {
    const entry = trackedCards.get(cardHandle);
    if (!entry) return;
    trackedCards.delete(cardHandle);
    if (entry.messageId && cardByMessageId.get(entry.messageId) === cardHandle) {
      cardByMessageId.delete(entry.messageId);
    }
    for (const sk of entry.aliases) {
      if (cardByScopedAlias.get(sk) === cardHandle) {
        cardByScopedAlias.delete(sk);
      }
    }
  };

  const extractHandleFromSendRes = (res: unknown): ImMessageHandleLike | undefined => {
    if (!res || typeof res !== 'object') return undefined;
    const r = res as { handle?: unknown; parts?: unknown; ids?: unknown; id?: unknown };
    if (r.handle && typeof r.handle === 'object') {
      return r.handle as ImMessageHandleLike;
    }
    if (Array.isArray(r.parts) || Array.isArray(r.ids)) {
      return r as ImMessageHandleLike;
    }
    return undefined;
  };

  const trackSentCard = (
    chatKey: string,
    target: ReplyTarget,
    sendRes: unknown,
    buttonIds: readonly string[],
  ): { cardHandle?: string; messageId?: string } => {
    const handle = extractHandleFromSendRes(sendRes);
    const messageId = normalizeMsgId(extractResultMessageId(sendRes));
    if (!handle) {
      return messageId ? { messageId } : {};
    }
    while (trackedCards.size >= MAX_TRACKED_CARDS) {
      const oldest = trackedCards.keys().next().value;
      if (oldest === undefined) break;
      removeTrackedCard(oldest);
    }
    const cardHandle = `ch_${randomBytes(4).toString('hex')}`;
    const entry: TrackedCardEntry = {
      cardHandle,
      chatKey,
      scope: target.scope,
      peerId: target.targetId,
      ...(messageId ? { messageId } : {}),
      handle,
      buttonIds: [...buttonIds],
      aliases: new Set(),
      updatedAt: Date.now(),
    };
    trackedCards.set(cardHandle, entry);
    if (messageId) {
      cardByMessageId.set(messageId, cardHandle);
    }
    return { cardHandle, ...(messageId ? { messageId } : {}) };
  };

  const attachAliasToEntry = (entry: TrackedCardEntry, alias: string): void => {
    const clean = String(alias ?? '').trim();
    if (!clean) return;
    const sk = aliasKeyOf(entry.chatKey, clean);
    const prevHandle = cardByScopedAlias.get(sk);
    if (prevHandle && prevHandle !== entry.cardHandle) {
      trackedCards.get(prevHandle)?.aliases.delete(sk);
    }
    cardByScopedAlias.set(sk, entry.cardHandle);
    entry.aliases.add(sk);
  };

  /**
   * 编辑完成后安全重入 LRU 表并恢复消息 ID 与仍有效的别名索引（防止 await 期间被淘汰后索引分裂或突破容量上限）。
   */
  const reinsertTrackedEntry = (entry: TrackedCardEntry, updatedMsgId?: string, extraAlias?: string): void => {
    const prevMsgId = entry.messageId;
    if (updatedMsgId && updatedMsgId !== prevMsgId) {
      if (prevMsgId && cardByMessageId.get(prevMsgId) === entry.cardHandle) {
        cardByMessageId.delete(prevMsgId);
      }
      entry.messageId = updatedMsgId;
    }
    if (!trackedCards.has(entry.cardHandle)) {
      while (trackedCards.size >= MAX_TRACKED_CARDS) {
        const oldest = trackedCards.keys().next().value;
        if (oldest === undefined) break;
        removeTrackedCard(oldest);
      }
    } else {
      trackedCards.delete(entry.cardHandle);
    }
    trackedCards.set(entry.cardHandle, entry);
    // 恢复或更新 messageId 索引（若尚未被更新的卡片占用）
    if (entry.messageId) {
      const owner = cardByMessageId.get(entry.messageId);
      if (!owner || owner === entry.cardHandle || !trackedCards.has(owner)) {
        cardByMessageId.set(entry.messageId, entry.cardHandle);
      }
    }
    // 恢复未被其他存活卡片抢占的原别名，剔除已被新卡接管的别名
    for (const sk of [...entry.aliases]) {
      const owner = cardByScopedAlias.get(sk);
      if (!owner || owner === entry.cardHandle || !trackedCards.has(owner)) {
        cardByScopedAlias.set(sk, entry.cardHandle);
      } else {
        entry.aliases.delete(sk);
      }
    }
    if (extraAlias) attachAliasToEntry(entry, extraAlias);
  };

  const resolveTrackedCard = (cardRef: string, expectedChatKey?: string): TrackedCardEntry | undefined => {
    const ref = String(cardRef ?? '').trim();
    if (!ref) return undefined;
    const normMsgRef = normalizeMsgId(ref);
    let handleId: string | undefined;
    if (trackedCards.has(ref)) {
      handleId = ref;
    } else if (normMsgRef && cardByMessageId.has(normMsgRef)) {
      handleId = cardByMessageId.get(normMsgRef);
    } else if (cardByMessageId.has(ref)) {
      handleId = cardByMessageId.get(ref);
    } else if (expectedChatKey && cardByScopedAlias.has(aliasKeyOf(expectedChatKey, ref))) {
      handleId = cardByScopedAlias.get(aliasKeyOf(expectedChatKey, ref));
    }
    if (!handleId) return undefined;
    const entry = trackedCards.get(handleId);
    if (!entry) return undefined;
    // 强校验会话归属，杜绝跨群/跨私聊篡改别会话卡片
    if (expectedChatKey && entry.chatKey !== expectedChatKey) {
      return undefined;
    }
    return entry;
  };

  const resolveEditableBot = (chatKey?: string): ImCoreBotLike | undefined => {
    const im = getIm();
    if (im && typeof im.bot === 'function') {
      const candidateKey = chatKey || (() => {
        for (const ctxEntry of peerContexts.values()) {
          if (ctxEntry.chatKey) return ctxEntry.chatKey;
        }
        return undefined;
      })();
      if (candidateKey) {
        try {
          const b = im.bot(candidateKey);
          if (b && typeof b.edit === 'function') return b;
        } catch { /* bot 暂未挂载，继续兜底 */ }
      }
    }
    const fb = getFallbackBot?.();
    if (fb && typeof fb.edit === 'function') return fb;
    return undefined;
  };

  const supportsCardUpdate = (target?: ReplyTarget): boolean => {
    const chatKey = target ? resolveSendTarget(target, { allowImplicitQuote: false }).chatKey : undefined;
    if (!channelInfo(chatKey).has('cardUpdate')) return false;
    return Boolean(resolveEditableBot(chatKey));
  };

  const bindCardAlias = (alias: string, cardRef: string, target?: ReplyTarget): boolean => {
    const cleanAlias = String(alias ?? '').trim();
    const cleanRef = String(cardRef ?? '').trim();
    if (!cleanAlias || !cleanRef) return false;
    const expectedChatKey = target ? resolveSendTarget(target, { allowImplicitQuote: false }).chatKey : undefined;
    const entry = resolveTrackedCard(cleanRef, expectedChatKey);
    if (!entry) return false;
    attachAliasToEntry(entry, cleanAlias);
    return true;
  };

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
    if (err && typeof err === 'object' && (err as { published?: unknown }).published === 'unknown') {
      return true;
    }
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
    get reactions(): boolean {
      return channelInfo().has('reactions');
    },
    get threads(): boolean {
      return channelInfo().has('threads');
    },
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
      ...(env.isThread || env.platformRef.isThread || prev?.isThread ? { isThread: true } : {}),
      ...(env.parentPeerId || env.platformRef.parentPeerId || prev?.parentPeerId
        ? { parentPeerId: env.parentPeerId || env.platformRef.parentPeerId || prev?.parentPeerId }
        : {}),
      ...(env.parentChatKey || env.platformRef.parentChatKey || prev?.parentChatKey
        ? { parentChatKey: env.parentChatKey || env.platformRef.parentChatKey || prev?.parentChatKey }
        : {}),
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
    const text = rewriteLocalMarkdownImagesToFileUrls(String(content ?? ''));
    if (!text.trim()) return undefined;
    const track = startTurnTrack(target);
    const { chatKey, chatType, sendOpts, channelId, implicitQuoteCandidate } = resolveSendTarget(target);
    const res = await callSendMarkdown(chatKey, chatType, channelId, text, sendOpts, implicitQuoteCandidate);
    track(res);
    return res;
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
    const text = rewriteLocalMarkdownImagesToFileUrls(String(content ?? ''));
    const track = startTurnTrack(target);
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
    // 无有效按钮或当前渠道不支持内联按钮：直接按普通 Markdown 发送，并托管返回句柄便于无按钮卡片也能按别名后续原地更新
    if (!built) {
      if (!text.trim()) return undefined;
      const plainRes = await callSendMarkdown(chatKey, chatType, channelId, text, sendOpts, implicitQuoteCandidate);
      track(plainRes);
      const trackedPlain = trackSentCard(chatKey, target, plainRes, []);
      if (trackedPlain.cardHandle || trackedPlain.messageId) {
        if (plainRes && typeof plainRes === 'object') {
          return {
            ...(plainRes as Record<string, unknown>),
            ...(trackedPlain.cardHandle ? { cardHandle: trackedPlain.cardHandle } : {}),
            ...(trackedPlain.messageId ? { messageId: trackedPlain.messageId } : {}),
          };
        }
        return trackedPlain;
      }
      return plainRes;
    }

    try {
      const res = await callSendElement(chatKey, chatType, channelId, built.element, sendOpts, implicitQuoteCandidate);
      track(res);
      // 平台确认投递（含 confirmed/partial）后才正式提交按钮并执行容量淘汰
      buttonRegistry.commit(built.registeredIds);
      const tracked = trackSentCard(chatKey, target, res, built.registeredIds);
      if (tracked.cardHandle || tracked.messageId) {
        if (res && typeof res === 'object') {
          return {
            ...(res as Record<string, unknown>),
            ...(tracked.cardHandle ? { cardHandle: tracked.cardHandle } : {}),
            ...(tracked.messageId ? { messageId: tracked.messageId } : {}),
          };
        }
        return tracked;
      }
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
      const fallbackRes = await callSendMarkdown(chatKey, chatType, channelId, text, sendOpts, implicitQuoteCandidate);
      track(fallbackRes);
      return fallbackRes;
    }
  };

  const updateMarkdownCard = async (
    cardRef: string,
    target: ReplyTarget,
    content: string,
    keyboard?: unknown,
    opts?: UpdateMarkdownCardOptions,
  ): Promise<UpdateMarkdownCardResult> => {
    const text = String(content ?? '');
    const fallback = opts?.fallback ?? 'none';
    const { chatKey } = resolveSendTarget(target, { allowImplicitQuote: false });
    const chan = channelInfo(chatKey);

    const runFallbackSend = async (
      prevAliases?: Iterable<string>,
    ): Promise<UpdateMarkdownCardResult> => {
      if (opts?.signal?.aborted) {
        return { updated: false, mode: 'failed', error: 'aborted' };
      }
      try {
        // 无论是否带按钮，均走统一的 sendMarkdownWithKeyboard 路径，确保无按钮降级消息同样托管句柄并完成别名迁移
        const res = await sendMarkdownWithKeyboard(target, text, keyboard, opts?.signal);
        const r = (res && typeof res === 'object' ? res : {}) as {
          cardHandle?: string;
          messageId?: string;
        };
        const nextHandle = typeof r.cardHandle === 'string' ? r.cardHandle : undefined;
        const nextMsgId = typeof r.messageId === 'string' ? r.messageId : extractResultMessageId(res);
        // 降级发新卡成功后，把原卡片的所有业务别名 + 本次指定的 cardId 自动迁移到新卡句柄
        if (nextHandle) {
          const nextEntry = trackedCards.get(nextHandle);
          if (nextEntry) {
            if (prevAliases) {
              for (const sk of prevAliases) {
                const sep = sk.indexOf('\0');
                if (sep >= 0 && sk.slice(0, sep) === chatKey) {
                  attachAliasToEntry(nextEntry, sk.slice(sep + 1));
                }
              }
            }
            if (opts?.cardId) attachAliasToEntry(nextEntry, opts.cardId);
          }
        }
        return {
          updated: true,
          mode: 'fallback-send',
          ...(nextHandle ? { cardHandle: nextHandle } : {}),
          ...(nextMsgId ? { messageId: nextMsgId } : {}),
        };
      } catch (fbErr) {
        const errMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
        return {
          updated: false,
          mode: isUncertainSendError(fbErr) ? 'uncertain' : 'failed',
          error: errMsg,
        };
      }
    };

    // 当调用方明确提供 cardRef（例如点击事件的 messageId）时，只按该精确引用查找，不静默回退到可重绑的 opts.cardId，
    // 防止旧卡已淘汰而同名 cardId 已绑到另一张卡时错改他人卡片；仅当 cardRef 为空时才按 opts.cardId 解析。
    const lookupRef = String(cardRef ?? '').trim() || String(opts?.cardId ?? '').trim();
    const resolvedEntry = lookupRef ? resolveTrackedCard(lookupRef, chatKey) : undefined;

    const editableBot = chan.has('cardUpdate') ? resolveEditableBot(chatKey) : undefined;
    if (!editableBot || typeof editableBot.edit !== 'function') {
      if (fallback === 'send') {
        return await runFallbackSend(resolvedEntry ? [...resolvedEntry.aliases] : undefined);
      }
      return { updated: false, mode: 'unsupported', error: '当前渠道不支持原地更新卡片' };
    }

    if (!resolvedEntry) {
      if (fallback === 'send') return await runFallbackSend();
      return { updated: false, mode: 'not-found', error: '未找到可原地更新的卡片句柄（可能已过期或进程刚重启）' };
    }

    // 按 cardHandle 串行执行原地编辑与按钮结算，杜绝同卡并发编辑响应乱序吊销当前可见页按钮
    const chainKey = resolvedEntry.cardHandle;
    const prevChain = cardEditChains.get(chainKey) ?? Promise.resolve();
    const runSingleEdit = async (): Promise<UpdateMarkdownCardResult> => {
      const entry = resolvedEntry;
      // 构造更新后的卡片元素：有有效 keyboard → 带新按钮的卡片（两阶段暂存）；无 keyboard → 无按钮终态 Markdown 卡片
      let nextElement: SatoriElementLike;
      let stagedIds: string[] = [];
      if (keyboard !== undefined && keyboard !== null) {
        const built = buildOfficialButtonCardElement({
          markdownText: text,
          keyboard,
          channel: chan,
          registry: buttonRegistry,
          chatKey,
          scope: target.scope,
          peerId: target.targetId,
        });
        if (built) {
          nextElement = built.element;
          stagedIds = built.registeredIds;
        } else {
          nextElement = { type: 'message', attrs: {}, children: [buildOfficialMarkdownElement(text)] };
        }
      } else {
        nextElement = { type: 'message', attrs: {}, children: [buildOfficialMarkdownElement(text)] };
      }

      // 与 ctx.im.send() 对齐：若宿主 dsh-im 提供 im.markdown.expand()，先展开 <markdown> 为标准 Satori 富文本元素再交给 bot.edit()
      let editPayloadElement: SatoriElementLike = nextElement;
      const imSvc = getIm();
      if (imSvc?.markdown && typeof imSvc.markdown.expand === 'function') {
        try {
          const expanded = imSvc.markdown.expand(nextElement);
          const contentEl = (expanded && typeof expanded === 'object' && 'content' in expanded && expanded.content)
            ? expanded.content
            : expanded;
          if (contentEl && typeof contentEl === 'object') {
            editPayloadElement = contentEl as SatoriElementLike;
          }
        } catch (expErr) {
          logger.debug?.(`[im-bridge] im.markdown.expand 失败，回退原始元素: ${expErr instanceof Error ? expErr.message : String(expErr)}`);
        }
      }

      try {
        const editRes = await editableBot.edit!(entry.handle, editPayloadElement, {
          strategy: 'in-place',
          ...(opts?.signal ? { signal: opts.signal } : {}),
        });
        // 若 edit 返回结构化 status 且失败/不确定，同样走错误分支处理
        if (editRes && typeof editRes === 'object' && 'status' in editRes) {
          const st = (editRes as { status?: string; error?: string }).status;
          if (st === 'uncertain') {
            throw markUncertainError(new Error((editRes as { error?: string }).error || '卡片原地更新状态不确定'));
          }
          if (st === 'failed') {
            throw new Error((editRes as { error?: string }).error || '卡片原地更新失败');
          }
        }
        // 明确成功：提交新按钮、安全吊销上一页（含历次 uncertain）旧按钮、刷新最新 MessageHandle 与 LRU 索引
        const prevButtonIds = entry.buttonIds;
        if (stagedIds.length > 0) buttonRegistry.commit(stagedIds);
        if (prevButtonIds.length > 0) buttonRegistry.revokeIds(prevButtonIds);
        const updatedHandle = extractHandleFromSendRes(editRes);
        if (updatedHandle) entry.handle = updatedHandle;
        const updatedMsgId = normalizeMsgId(extractResultMessageId(editRes)) || entry.messageId;
        entry.buttonIds = [...stagedIds];
        entry.updatedAt = Date.now();
        reinsertTrackedEntry(entry, updatedMsgId, opts?.cardId);
        return {
          updated: true,
          mode: 'in-place',
          cardHandle: entry.cardHandle,
          ...(entry.messageId ? { messageId: entry.messageId } : {}),
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // Telegram editMessageText 等平台在内容完全未变时返回 "message is not modified" → 视为幂等成功，不降级发双卡
        if (/message is not modified/i.test(errMsg)) {
          if (stagedIds.length > 0) buttonRegistry.abort(stagedIds);
          entry.updatedAt = Date.now();
          reinsertTrackedEntry(entry, entry.messageId, opts?.cardId);
          return {
            updated: true,
            mode: 'in-place',
            cardHandle: entry.cardHandle,
            ...(entry.messageId ? { messageId: entry.messageId } : {}),
          };
        }
        // 不确定投递错误：严禁降级发新卡（防双卡），保留旧按钮并将新按钮转入 uncertain 区，
        // 同时把新按钮 ID 并入 entry.buttonIds，确保下一次明确替换成功时统一吊销全部历史按钮
        if (isUncertainSendError(err)) {
          if (stagedIds.length > 0) {
            buttonRegistry.commitUncertain(stagedIds);
            entry.buttonIds = Array.from(new Set([...entry.buttonIds, ...stagedIds]));
          }
          logger.warn?.(`[im-bridge] 卡片原地更新状态不确定，跳过降级重发 (${chatKey}): ${errMsg}`);
          return { updated: false, mode: 'uncertain', error: errMsg };
        }
        // 明确失败（如超过 maxEdits 上限、卡片过期）：仅撤销本次暂存按钮，保留旧按钮完好
        if (stagedIds.length > 0) buttonRegistry.abort(stagedIds);
        logger.warn?.(`[im-bridge] 卡片原地更新失败 (${chatKey} ref=${cardRef}): ${errMsg}`);
        if (fallback === 'send' && !opts?.signal?.aborted) {
          return await runFallbackSend([...entry.aliases]);
        }
        return { updated: false, mode: 'failed', error: errMsg };
      }
    };

    const nextTask = prevChain.catch(() => undefined).then(runSingleEdit);
    cardEditChains.set(chainKey, nextTask);
    try {
      return await nextTask;
    } finally {
      if (cardEditChains.get(chainKey) === nextTask) {
        cardEditChains.delete(chainKey);
      }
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
    source: { url?: string; localPath?: string; fileName?: string },
  ): Promise<{ id?: string }> => {
    const track = startTurnTrack(target);
    const rawLocalPath = String(source.localPath ?? '').trim();
    const rawUrl = String(source.url ?? '').trim();
    // 统一先将 source.localPath 或 source.url 中的 file:// URL 还原为本地路径，防止绕过 StickerGate 校验
    const localSourceRaw = rawLocalPath || (/^file:\/\//i.test(rawUrl) ? rawUrl : '');
    const localPath = (() => {
      if (!localSourceRaw) return '';
      if (/^file:\/\//i.test(localSourceRaw)) {
        try { return fileURLToPath(localSourceRaw); } catch { return localSourceRaw; }
      }
      return localSourceRaw;
    })();
    const url = rawLocalPath || !(/^file:\/\//i.test(rawUrl)) ? rawUrl : '';

    // 先解析真实投递目的地，按实际 chatKey/channelId 校验贴纸闸门，防止扩展传入错配的 target/parentPeerId 绕过父群禁发
    const { chatKey, chatType, sendOpts, channelId, implicitQuoteCandidate } = resolveSendTarget(target, { allowImplicitQuote: true });
    const destPeerId = String(channelId || target.targetId || '').trim();
    const isGroupDestination = target.scope === 'group' || chatType === 'group' || chatType === 'thread';

    let stickerChecked = false;
    let stickerGroupId: string | undefined;
    if (stickerDir && localPath && isGroupDestination && destPeerId) {
      const pref = target.platformRef as Partial<OfficialPlatformRef> | undefined;
      const ledgerParents = loadKnownThreadParents(opts.dataRoot ?? '', stickerDir);
      const trustedParentFromCtx = getPeerContext(destPeerId)?.parentPeerId;
      const trustedParentFromLedger = ledgerParents.get(`group:${destPeerId}`) || undefined;
      const trustedParentId = trustedParentFromCtx || trustedParentFromLedger || undefined;
      const callerParentId = typeof pref?.parentPeerId === 'string' && pref.parentPeerId.trim()
        ? pref.parentPeerId.trim()
        : undefined;
      const declaredTargetId = target.targetId && target.targetId !== destPeerId ? target.targetId.trim() : undefined;
      const declaredTargetParent = declaredTargetId
        ? (getPeerContext(declaredTargetId)?.parentPeerId || ledgerParents.get(`group:${declaredTargetId}`) || undefined)
        : undefined;

      // 主体以真实投递目的地 + 可信父群优先；若调用方额外声明的 target/parent 命中 bannedGroups 也一并拒绝（严格 fail-closed）
      const gate = getStickerGate(stickerDir, logger);
      stickerGroupId = destPeerId;
      const primaryVerdict = gate.checkMedia({
        groupId: destPeerId,
        ...(trustedParentId ? { parentGroupId: trustedParentId } : {}),
        kind,
        localPath,
      });
      if (!primaryVerdict.allowed) {
        throw new StickerGateDenied(primaryVerdict.reason ?? '被表情包闸门拦截');
      }
      const extraChecks: Array<{ groupId: string; parentGroupId?: string }> = [];
      if (callerParentId && callerParentId !== trustedParentId) {
        extraChecks.push({ groupId: destPeerId, parentGroupId: callerParentId });
      }
      if (declaredTargetId) {
        extraChecks.push({
          groupId: declaredTargetId,
          ...(declaredTargetParent ? { parentGroupId: declaredTargetParent } : {}),
        });
      }
      for (const extra of extraChecks) {
        const ev = gate.checkMedia({ ...extra, kind, localPath });
        if (!ev.allowed) {
          throw new StickerGateDenied(ev.reason ?? '被表情包闸门拦截');
        }
      }
      stickerChecked = primaryVerdict.isSticker;
    }
    // 本地文件 ≤10MB 异步内联为 `data:<mime>;base64,...`（不阻塞事件循环，直走 im-core 内存解码）；>10MB 回退 `file://`。
    const inlineDataUrl = localPath ? await toOfficialDataUrl(localPath) : undefined;
    const src = inlineDataUrl ?? (localPath ? toOfficialFileUrl(localPath) : url);
    if (!src) throw new Error('[im-bridge] sendMedia 需要 localPath 或 url');

    const rawExplicitName = typeof source.fileName === 'string'
      ? basename(source.fileName.replace(/\\/g, '/')).replace(/[\r\n\0]/g, '').trim()
      : '';
    const explicitName = rawExplicitName && rawExplicitName !== '.' && rawExplicitName !== '..'
      ? rawExplicitName
      : undefined;
    const name = explicitName || (localPath
      ? basename(localPath)
      : (() => {
          try {
            const u = new URL(src);
            const seg = u.pathname.split('/').filter(Boolean).pop();
            return seg ? decodeURIComponent(seg) : undefined;
          } catch {
            return undefined;
          }
        })());

    const element = buildOfficialMediaElement(kind, src, name);
    let res: ImSendResultLike | undefined;
    try {
      res = await callSendElement(chatKey, chatType, channelId, element, sendOpts, implicitQuoteCandidate) as ImSendResultLike | undefined;
    } catch (err) {
      const errStr = err instanceof Error ? err.message : String(err);
      console.error(`[im-bridge] sendMedia(${kind}) 失败 (${localPath || src.slice(0, 80)}): ${errStr}`);
      throw err;
    }
    if (stickerChecked && stickerDir && stickerGroupId && localPath) {
      try { getStickerGate(stickerDir, logger).noteSent(stickerGroupId, localPath); } catch { /* ignore */ }
    }
    track(res);
    const id = extractResultMessageId(res);
    return id ? { id } : {};
  };

  const openThreadChat = async (parentTarget: ReplyTarget, rootMessageId: string): Promise<OpenThreadChatResult> => {
    const rootId = String(rootMessageId ?? '').trim();
    if (!rootId) return { ok: false, error: 'rootMessageId 不能为空' };
    const im = getIm();
    if (!im || typeof im.threadChat !== 'function') {
      return { ok: false, error: '当前宿主 IM 服务不支持 threadChat()' };
    }
    const resolved = resolveSendTarget(parentTarget, { allowImplicitQuote: false });
    const pref = parentTarget.platformRef as { isThread?: boolean } | undefined;
    if (parentTarget.scope === 'c2c' || resolved.chatType === 'direct') {
      return { ok: false, error: '私聊会话不支持创建话题线程' };
    }
    if (resolved.chatType === 'thread' || pref?.isThread === true) {
      return { ok: false, error: '不支持在话题线程下嵌套创建子话题' };
    }
    try {
      const child = await im.threadChat(resolved.chatKey, rootId);
      if (!child) {
        return { ok: false, error: '当前平台或聊天不支持话题线程' };
      }
      const childId = String(child.ref?.id ?? '').trim()
        || (child.key.includes('|') ? child.key.slice(child.key.indexOf('|') + 1) : child.key);
      const parentChatKeyStr = child.parent || resolved.chatKey;
      const rootMsgKeyStr = child.rootMessage || (rootId.includes('|') ? rootId : `${satoriId}|${rootId}`);
      if (childId) {
        if (peerContexts.size >= MAX_PEER_CTX && !peerContexts.has(childId)) {
          const oldest = peerContexts.keys().next().value;
          if (oldest !== undefined) peerContexts.delete(oldest);
        }
        peerContexts.delete(childId);
        peerContexts.set(childId, {
          chatKey: child.key,
          chatType: 'thread',
          isThread: true,
          parentPeerId: parentTarget.targetId,
          parentChatKey: parentChatKeyStr,
          updatedAt: Date.now(),
        });
      }
      const childTarget: ReplyTarget = {
        scope: 'group',
        targetId: childId,
        platformRef: {
          chatKey: child.key,
          messageKey: '',
          chatType: 'thread',
          isThread: true,
          parentChatKey: parentChatKeyStr,
          parentPeerId: parentTarget.targetId,
          rootMessageKey: rootMsgKeyStr,
          via: 'dsh-im',
        } as unknown as Record<string, unknown>,
      };
      return { ok: true, chat: child, replyTarget: childTarget };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const openStream = (target: ReplyTarget): StreamSessionLike => {
    let latest = '';
    let streamPromise: Promise<import('./types.js').ImMessageStreamLike | undefined> | undefined;
    let degraded = false;
    let streamOpened = false;
    let openedChatKey: string | undefined;
    // 每条流绑定唯一 streamId，防止旧流迟到收尾误删同聊天已开启的新流持久化句柄
    const streamId = randomBytes(6).toString('hex');
    // 在流式会话建链前同步固定回合归属，首帧建好（onOpen）与收尾（close）均立即登记全部分片 ID
    const track = startTurnTrack(target);

    const ensureStream = async () => {
      if (degraded) return undefined;
      if (!streamPromise) {
        const im = getIm();
        if (!im || typeof im.stream !== 'function') {
          degraded = true;
          return undefined;
        }
        const { chatKey, sendOpts, implicitQuoteCandidate } = resolveSendTarget(target, { allowImplicitQuote: true });
        openedChatKey = chatKey;
        const handleOpen = (handle: ImMessageHandleLike): void => {
          track({ handle });
          streamResumeStore?.recordOpen(chatKey, satoriId, handle, streamId);
        };
        // 同步内存预占待续写句柄（不提前删盘），防止同进程并发 openStream 重复领到同一旧句柄，同时保留二次崩溃恢复能力
        const peeked = streamResumeStore?.claimForResume(chatKey, satoriId);
        const resumeHandle = peeked?.handle;
        let resumedInPlace = false;
        // 统一经 Promise.resolve().then(...) 包裹，确保 im-core 同步抛出的 resumeHandle 校验错也能进入降级分支
        const startFreshStream = () => Promise.resolve().then(() => im.stream!(chatKey, {
          ...sendOpts,
          onOpen: handleOpen,
        }));
        const attempt = resumeHandle
          ? Promise.resolve().then(() => im.stream!(chatKey, {
              ...sendOpts,
              resumeHandle,
              onOpen: handleOpen,
            })).then((st) => {
              resumedInPlace = true;
              return st;
            }).catch((resumeErr) => {
              resumedInPlace = false;
              // 目标模式明确拒绝旧句柄：清理该已失效的旧待续写记录，再无痛降级新建流
              if (peeked) streamResumeStore?.clear(chatKey, peeked.streamId);
              logger.debug?.(
                `[im-bridge] openStream resumeHandle 不适用，已自动回退新建流 (${chatKey}): ${resumeErr instanceof Error ? resumeErr.message : String(resumeErr)}`,
              );
              return startFreshStream();
            })
          : startFreshStream();
        streamPromise = attempt.then((st) => {
          streamOpened = true;
          if (implicitQuoteCandidate) markQuoted(implicitQuoteCandidate);
          // 仅在真正命中续写（driver.open 被跳过）时以当前 streamId 接管登记该 resumeHandle
          if (resumedInPlace && resumeHandle) {
            track({ handle: resumeHandle });
            streamResumeStore?.recordOpen(chatKey, satoriId, resumeHandle, streamId);
          }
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
        if (!latest.trim()) {
          if (openedChatKey) streamResumeStore?.clear(openedChatKey, streamId);
          return undefined;
        }
        const st = await ensureStream();
        if (st) {
          try {
            const closeRes = await st.close(buildOfficialMarkdownElement(latest));
            track(closeRes);
            return closeRes;
          } catch (err) {
            logger.warn?.(`[im-bridge] stream.close 失败 (${streamOpened ? '流式首帧已发出，不重复发静态整文' : '回退静态发送'}): ${err instanceof Error ? err.message : String(err)}`);
            if (streamOpened) return undefined;
            return await sendMarkdown(target, latest);
          } finally {
            if (openedChatKey) streamResumeStore?.clear(openedChatKey, streamId);
          }
        }
        if (openedChatKey) streamResumeStore?.clear(openedChatKey, streamId);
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
    controlStates,
    ...(streamResumeStore ? { streamResumeStore } : {}),
    channelInfo,
    openThreadChat,
    rememberInboundContext,
    getPeerContext,
    getImService: getIm,
    sendMarkdown,
    sendText,
    sendMarkdownWithKeyboard,
    updateMarkdownCard,
    bindCardAlias,
    supportsCardUpdate,
    sendDecorated,
    sendMedia,
    openStream,
    recallLast,
    recallByIndex,
    sendC2cWakeup,
  };
}
