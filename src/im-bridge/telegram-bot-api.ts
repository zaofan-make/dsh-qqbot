/**
 * telegram-bot-api.ts — 免 api_id / api_hash 的 Telegram Bot API 适配器（原生接入 DSH 官方 im-core）
 *
 * 定位与设计要点：
 * 1. 仅需 BotFather 签发的 `botToken`（无需 my.telegram.org 的 `api_id` / `api_hash`），
 *    彻底解决国内用户申请 `my.telegram.org/apps` 频繁触发 `Too many attempts` 的上手痛点；
 * 2. 动态继承宿主内置 `@deepseek-ai/cordis-plugin-im-core` 的 `Adapter` 基类并挂入 `root.bots`（`telegram:<botId>`），
 *    无需额外安装官方 MTProto 包，同时 100% 复用 DSH 官方 `dsh-im` + `im-bridge` 全链路：
 *    Markdown 富文本（原生 UTF-16 `entities`，零 HTML/MarkdownV2 转义爆裂）、流式原地编辑、内联按钮卡片与 Toast 回调、
 *    卡片原地更新、群聊/论坛话题（`message_thread_id`）、表情回应（`message_reaction`）、图片/音频/视频/文件收发；
 * 3. 全程经由 `httpsRequestViaProxy` 走单实例 HTTP CONNECT / SOCKS5 代理或直连，所有错误自动剥离 `bot<TOKEN>`。
 */
import { randomBytes } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../types.js';
import {
  httpsRequestViaProxy,
  sanitizeProxyUrl,
  sanitizeTelegramSecretText,
} from './telegram-proxy.js';

const BOT_API_BASE = 'https://api.telegram.org';
const TEXT_LIMIT = 4096;
const CAPTION_LIMIT = 1024;
const KEYBOARD_ROW = 8;
const KEYBOARD_ROWS = 100;
const DELETE_WINDOW_MS = 48 * 60 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024; // Bot API getFile 官方硬上限 20MB
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;   // Bot API 上传官方硬上限 50MB
const MAX_CALLBACK_BYTES = 64;
const CALLBACK_CACHE_MAX = 4096;
const CALLBACK_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ALBUM_DEBOUNCE_MS = 350;
const TOAST_LIMIT = 200;

export interface BotApiConfig {
  readonly token: string;
  readonly botId: string;
  readonly proxy?: string;
  readonly linkPreview?: boolean;
  readonly callbackAnswerMs?: number;
  readonly editIntervalMs?: number;
  readonly apiBase?: string;
  /** 首次 connect() 等待 getMe 快速收敛的上限毫秒数（默认 1500；超时后立即释放 Cordis 启动并由后台轮询继续上线） */
  readonly connectWaitMs?: number;
}

/** Bot API 标准 UTF-16 文本实体 */
export interface BotApiEntity {
  type: string;
  offset: number;
  length: number;
  url?: string;
  language?: string;
  user?: { id: number };
  custom_emoji_id?: string;
}

interface BotApiButton {
  text: string;
  url?: string;
  callback_data?: string;
}

interface BotApiMediaItem {
  kind: 'photo' | 'video' | 'audio' | 'voice' | 'document';
  data?: Buffer;
  url?: string;
  fileId?: string;
  filename?: string;
  mime?: string;
}

type BotApiPayload =
  | {
      kind: 'text';
      text: string;
      entities: BotApiEntity[];
      keyboard?: BotApiButton[][];
    }
  | {
      kind: 'media';
      media: BotApiMediaItem;
      caption: string;
      captionEntities: BotApiEntity[];
      keyboard?: BotApiButton[][];
    };

export class BotApiRpcError extends Error {
  public readonly status: number;
  public readonly errorCode: number;
  public readonly description: string;
  public readonly retryAfterSec?: number;

  constructor(status: number, errorCode: number, description: string, retryAfterSec?: number) {
    super(sanitizeTelegramSecretText(`Telegram Bot API error ${errorCode}: ${description}`));
    this.name = 'BotApiRpcError';
    this.status = status;
    this.errorCode = errorCode;
    this.description = sanitizeTelegramSecretText(description);
    this.retryAfterSec = retryAfterSec;
  }
}

/** 构造 RFC 7578 multipart/form-data 请求体（零外部依赖，支持 UTF-8 文件名） */
export function buildMultipartBody(
  fields: Record<string, string | number | boolean | undefined>,
  file?: { field: string; data: Buffer; filename: string; contentType?: string },
): { contentType: string; body: Buffer } {
  const boundary = `----dshqqbot${randomBytes(12).toString('hex')}`;
  const chunks: Buffer[] = [];
  const crlf = Buffer.from('\r\n');

  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`, 'utf8'),
    );
  }
  if (file) {
    const safeName = file.filename.replace(/["\r\n\\]/g, '_') || 'file.bin';
    const ct = file.contentType || 'application/octet-stream';
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${safeName}"\r\nContent-Type: ${ct}\r\n\r\n`,
        'utf8',
      ),
    );
    chunks.push(file.data);
    chunks.push(crlf);
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  };
}

/** 轻量无依赖 Bot API 客户端（走单实例代理 / 直连） */
export class TelegramBotApiClient {
  private readonly base: string;
  private readonly token: string;
  private readonly proxy?: string;

  constructor(opts: { token: string; proxy?: string; apiBase?: string }) {
    this.token = opts.token;
    this.proxy = opts.proxy?.trim() || undefined;
    this.base = (opts.apiBase?.trim() || BOT_API_BASE).replace(/\/+$/, '');
  }

  /**
   * 仅在「尚未向远端发送任何 HTTP 报文字节」（代理建连 / TLS 握手失败，beforeRequestSent=true）时
   * 自动重试最多 2 次，平滑吸收国内代理节点的偶发 TLS ECONNRESET 抖动且保证零双发风险。
   */
  private async requestWithHandshakeRetry(
    reqOpts: Parameters<typeof httpsRequestViaProxy>[0],
  ): Promise<Awaited<ReturnType<typeof httpsRequestViaProxy>>> {
    const maxAttempts = 3;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await httpsRequestViaProxy(reqOpts);
      } catch (err) {
        lastErr = err;
        const canRetry = Boolean((err as { beforeRequestSent?: boolean })?.beforeRequestSent)
          && !reqOpts.signal?.aborted
          && attempt < maxAttempts;
        if (!canRetry) throw err;
        await waitAbortable(350 * attempt, reqOpts.signal);
      }
    }
    throw lastErr;
  }

  public async call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const url = `${this.base}/bot${this.token}/${method}`;
    const body = JSON.stringify(params ?? {});
    const res = await this.requestWithHandshakeRetry({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Accept': 'application/json',
      },
      body,
      proxyUrl: this.proxy,
      timeoutMs: opts?.timeoutMs ?? 20_000,
      maxResponseBytes: 4 * 1024 * 1024,
      signal: opts?.signal,
    });
    return this.parseJsonResponse<T>(res.status, res.body);
  }

  public async callMultipart<T = unknown>(
    method: string,
    fields: Record<string, string | number | boolean | undefined>,
    file: { field: string; data: Buffer; filename: string; contentType?: string },
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (file.data.length > MAX_UPLOAD_BYTES) {
      throw new BotApiRpcError(413, 413, `File exceeds Telegram Bot API 50MB upload limit (${file.data.length} bytes)`);
    }
    const url = `${this.base}/bot${this.token}/${method}`;
    const mp = buildMultipartBody(fields, file);
    const res = await this.requestWithHandshakeRetry({
      url,
      method: 'POST',
      headers: {
        'Content-Type': mp.contentType,
        'Accept': 'application/json',
      },
      body: mp.body,
      proxyUrl: this.proxy,
      timeoutMs: opts?.timeoutMs ?? 60_000,
      maxResponseBytes: 4 * 1024 * 1024,
      signal: opts?.signal,
    });
    return this.parseJsonResponse<T>(res.status, res.body);
  }

  public async downloadFile(
    filePath: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<Buffer> {
    const clean = String(filePath ?? '').trim().replace(/^\/+/, '');
    if (!clean || clean.includes('..') || /[\r\n\0]/.test(clean)) {
      throw new BotApiRpcError(400, 400, 'Invalid Telegram file_path');
    }
    const encodedPath = clean.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const url = `${this.base}/file/bot${this.token}/${encodedPath}`;
    const res = await this.requestWithHandshakeRetry({
      url,
      method: 'GET',
      proxyUrl: this.proxy,
      timeoutMs: opts?.timeoutMs ?? 30_000,
      maxResponseBytes: MAX_DOWNLOAD_BYTES,
      signal: opts?.signal,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new BotApiRpcError(res.status, res.status, `Failed to download Telegram file (HTTP ${res.status})`);
    }
    return res.body;
  }

  private parseJsonResponse<T>(status: number, body: Buffer): T {
    let parsed: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } };
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      throw new BotApiRpcError(status, status || 502, `Invalid JSON from Telegram Bot API (HTTP ${status})`);
    }
    if (!parsed.ok) {
      throw new BotApiRpcError(
        status,
        Number(parsed.error_code ?? status ?? 500),
        String(parsed.description || `HTTP ${status}`),
        typeof parsed.parameters?.retry_after === 'number' ? parsed.parameters.retry_after : undefined,
      );
    }
    return parsed.result as T;
  }
}

/** 64 字节 callback_data 紧凑编解码器（超长自动落入有界内存 LRU 映射表） */
export class BotApiCallbackStore {
  private readonly entries = new Map<string, { id: string; data?: string; expiresAt: number }>();
  private seq = 0;

  public encode(id: string, data?: string): string {
    const plain = data === undefined ? id : `${id}\u0000${data}`;
    if (!plain.startsWith('~') && Buffer.byteLength(plain, 'utf8') <= MAX_CALLBACK_BYTES) {
      return plain;
    }
    this.prune();
    this.seq += 1;
    const key = `~${this.seq.toString(36)}_${randomBytes(3).toString('hex')}`;
    this.entries.set(key, { id, ...(data === undefined ? {} : { data }), expiresAt: Date.now() + CALLBACK_CACHE_TTL_MS });
    while (this.entries.size > CALLBACK_CACHE_MAX) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return key;
  }

  public decode(raw: string): { id: string; data?: string } | undefined {
    const s = String(raw ?? '');
    if (!s) return undefined;
    if (s.startsWith('~')) {
      const hit = this.entries.get(s);
      if (!hit) return undefined;
      if (hit.expiresAt <= Date.now()) {
        this.entries.delete(s);
        return undefined;
      }
      return { id: hit.id, ...(hit.data === undefined ? {} : { data: hit.data }) };
    }
    const nul = s.indexOf('\u0000');
    if (nul < 0) return { id: s };
    return { id: s.slice(0, nul), data: s.slice(nul + 1) };
  }

  private prune(): void {
    const now = Date.now();
    for (const [k, v] of this.entries.entries()) {
      if (v.expiresAt <= now) this.entries.delete(k);
    }
  }
}

/** 按 UTF-16 长度安全切分带实体文本，绝不截断代理对且精确裁剪/偏移每个 entity */
export function splitFormattedEntities(
  text: string,
  entities: readonly BotApiEntity[],
  maxLen: number,
): Array<{ text: string; entities: BotApiEntity[] }> {
  if (text.length <= maxLen) {
    return [{ text, entities: entities.map((e) => ({ ...e })) }];
  }
  const chunks: Array<{ text: string; entities: BotApiEntity[] }> = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxLen, text.length);
    if (end < text.length) {
      // 尽量在段落、换行或空格处断开（保证含分隔符在内的分片长度严格 <= maxLen）
      const minCut = start + Math.floor(maxLen * 0.5);
      const paraBreak = end >= start + 2 ? text.lastIndexOf('\n\n', end - 2) : -1;
      const lineBreak = end >= start + 1 ? text.lastIndexOf('\n', end - 1) : -1;
      const spaceBreak = end >= start + 1 ? text.lastIndexOf(' ', end - 1) : -1;
      if (paraBreak >= minCut) end = paraBreak + 2;
      else if (lineBreak >= minCut) end = lineBreak + 1;
      else if (spaceBreak >= minCut) end = spaceBreak + 1;
      // 防止切在 UTF-16 高代理项中间
      const prevCode = text.charCodeAt(end - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff && end > start + 1) {
        end -= 1;
      }
    }
    const slice = text.slice(start, end);
    const subEntities: BotApiEntity[] = [];
    for (const ent of entities) {
      const eStart = ent.offset;
      const eEnd = ent.offset + ent.length;
      if (eEnd <= start || eStart >= end) continue;
      const clippedStart = Math.max(eStart, start);
      const clippedEnd = Math.min(eEnd, end);
      if (clippedEnd > clippedStart) {
        subEntities.push({ ...ent, offset: clippedStart - start, length: clippedEnd - clippedStart });
      }
    }
    chunks.push({ text: slice, entities: subEntities });
    start = end;
  }
  return chunks;
}

interface SegNode {
  kind: 'seg';
  text: string;
  entities: BotApiEntity[];
}
interface BlockMark {
  kind: 'block';
}
interface MediaDraftNode {
  kind: 'media';
  mediaKind: 'photo' | 'video' | 'audio' | 'voice' | 'document';
  ref: unknown;
  filename?: string;
  mime?: string;
}
interface ButtonDraftNode {
  kind: 'button';
  label: string;
  url?: string;
  id?: string;
  data?: string;
  row: string;
}
type ModeNode = SegNode | BlockMark | MediaDraftNode | ButtonDraftNode;

const BLOCK_MARK: BlockMark = Object.freeze({ kind: 'block' });

function seg(text: string, entities: BotApiEntity[] = []): SegNode {
  return { kind: 'seg', text, entities };
}

function joinSegs(segs: readonly SegNode[]): SegNode {
  if (segs.length === 1) return segs[0]!;
  let text = '';
  const entities: BotApiEntity[] = [];
  for (const part of segs) {
    for (const e of part.entities) entities.push({ ...e, offset: e.offset + text.length });
    text += part.text;
  }
  return seg(text, entities);
}

function mapRuns(nodes: readonly ModeNode[], fn: (run: SegNode) => ModeNode[]): ModeNode[] {
  const out: ModeNode[] = [];
  let run: SegNode[] = [];
  const flush = (): void => {
    if (run.length) out.push(...fn(joinSegs(run)));
    run = [];
  };
  for (const n of nodes) {
    if (n.kind === 'seg') run.push(n);
    else {
      flush();
      out.push(n);
    }
  }
  flush();
  return out;
}

function wrapEntities(nodes: readonly ModeNode[], make: (offset: number, length: number) => BotApiEntity): ModeNode[] {
  return mapRuns(nodes, (run) => {
    const start = run.text.length - run.text.trimStart().length;
    const end = run.text.trimEnd().length;
    if (end <= start) return [run];
    return [seg(run.text, [make(start, end - start), ...run.entities])];
  });
}

function flattenNodes(nodes: readonly ModeNode[], separator = '\n\n'): ModeNode[] {
  const out: ModeNode[] = [];
  let pending = false;
  let run: SegNode[] = [];
  const flush = (): void => {
    if (run.length) out.push(joinSegs(run));
    run = [];
    pending = false;
  };
  for (const n of nodes) {
    if (n.kind === 'block') {
      if (run.length) pending = true;
    } else if (n.kind === 'seg') {
      if (!n.text) continue;
      if (pending) {
        run.push(seg(separator));
        pending = false;
      }
      run.push(n);
    } else {
      flush();
      out.push(n);
    }
  }
  flush();
  return out;
}

function parsePeerId(raw: string): number | undefined {
  if (!/^-?[1-9]\d*$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
}

function parseTopicId(raw: string): number | undefined {
  if (!/^[1-9]\d*$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** 宿主 `@deepseek-ai/cordis-plugin-im-core` 最小运行时契约接口 */
export interface LoadedImCoreModule {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly Adapter: new (ctx: Context, config: any, init: { id: string; platform: string; adapter?: string }) => any;
  readonly PlatformError: new (
    kind: string,
    message: string,
    opts?: { code?: string; retryAfterMs?: number; published?: string; cause?: unknown },
  ) => Error;
  readonly StreamLimitError: new (violation: { kind: string; message: string }, handle?: unknown) => Error;
  readonly Status: Record<string, number>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly ElementRegistry: new () => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly defineMode: () => (spec: any) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly coreFallbacks: Record<string, (el: any, ctx: any) => any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly createEditDriver: (adapter: any, options?: { limit?: number }) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly createThreadChat: (parent: any, rootMessageId: string, name?: string) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly parentChatOf: (chat: any) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly isThreadChat: (chat: any) => boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly h: (type: string, attrs?: any, ...children: any[]) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly normalize: (children: any) => any;
  readonly isPhrasingContainer: (tag: string) => boolean;
}

/** 把 Telegram Bot API 的 UTF-16 entities 转为 Satori Element 树 */
export function botApiEntitiesToElements(
  imCore: Pick<LoadedImCoreModule, 'h'>,
  text: string,
  entities: readonly BotApiEntity[] = [],
): unknown[] {
  const { h } = imCore;
  const lines = (s: string): unknown[] => {
    const out: unknown[] = [];
    s.split('\n').forEach((line, idx) => {
      if (idx) out.push(h('br'));
      if (line) out.push(line);
    });
    return out;
  };
  if (!text) return [];
  if (!entities.length) return lines(text);

  interface Mark { at: number; entity: BotApiEntity; open: boolean; order: number }
  const marks: Mark[] = [];
  entities.forEach((entity, order) => {
    if (!entity || entity.length <= 0) return;
    const start = Math.max(0, Math.min(text.length, entity.offset));
    const end = Math.max(start, Math.min(text.length, entity.offset + entity.length));
    if (end <= start) return;
    marks.push({ at: start, entity, open: true, order });
    marks.push({ at: end, entity, open: false, order });
  });
  marks.sort(
    (a, b) =>
      a.at - b.at
      || Number(a.open) - Number(b.open)
      || (a.open
        ? b.entity.length - a.entity.length || a.order - b.order
        : a.entity.length - b.entity.length || b.order - a.order),
  );

  const wrap = (ent: BotApiEntity, slice: string, children: unknown[], top: boolean): unknown[] => {
    switch (ent.type) {
      case 'bold': return [h('b', ...children)];
      case 'italic': return [h('i', ...children)];
      case 'underline': return [h('u', ...children)];
      case 'strikethrough': return [h('s', ...children)];
      case 'spoiler': return [h('spoiler', ...children)];
      case 'code': return [h('code', slice)];
      case 'pre': return top ? [h('pre', ent.language ? { lang: ent.language } : {}, slice)] : [h('code', slice)];
      case 'text_link': return ent.url ? [h('a', { href: ent.url }, ...children)] : children;
      case 'url': return [h('a', { href: /^[a-z][\w+.-]*:/i.test(slice) ? slice : `https://${slice}` }, ...children)];
      case 'email': return [h('a', { href: `mailto:${slice}` }, ...children)];
      case 'text_mention': return ent.user?.id ? [h('at', { type: 'user', id: String(ent.user.id), name: slice.replace(/^@/, '') })] : children;
      case 'mention': return [h('at', { type: 'user', id: slice, name: slice.replace(/^@/, '') })];
      case 'custom_emoji': return ent.custom_emoji_id ? [h('emoji', { id: ent.custom_emoji_id, name: slice })] : children;
      case 'blockquote':
      case 'expandable_blockquote':
        return top ? [h('blockquote', ...children)] : children;
      default: return children;
    }
  };

  interface Frame { entity?: BotApiEntity; start: number; children: unknown[] }
  const stack: Frame[] = [{ start: 0, children: [] }];
  let pos = 0;
  const emit = (to: number): void => {
    if (to > pos) stack[stack.length - 1]!.children.push(...lines(text.slice(pos, to)));
    pos = Math.max(pos, to);
  };
  const closeTop = (at: number): void => {
    const frame = stack.pop()!;
    const parent = stack[stack.length - 1]!;
    parent.children.push(...wrap(frame.entity!, text.slice(frame.start, at), frame.children, stack.length === 1));
  };
  for (const mark of marks) {
    emit(mark.at);
    if (mark.open) {
      stack.push({ entity: mark.entity, start: mark.at, children: [] });
      continue;
    }
    const idx = stack.findIndex((f) => f.entity === mark.entity);
    if (idx < 0) continue;
    const reopen: BotApiEntity[] = [];
    while (stack.length - 1 > idx) {
      reopen.unshift(stack[stack.length - 1]!.entity!);
      closeTop(mark.at);
    }
    closeTop(mark.at);
    for (const ent of reopen) stack.push({ entity: ent, start: mark.at, children: [] });
  }
  emit(text.length);
  while (stack.length > 1) closeTop(text.length);
  return stack[0]!.children;
}

interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

interface TgMessage {
  message_id: number;
  date: number;
  chat: TgChat;
  from?: TgUser;
  sender_chat?: TgChat;
  message_thread_id?: number;
  is_topic_message?: boolean;
  media_group_id?: string;
  text?: string;
  caption?: string;
  entities?: BotApiEntity[];
  caption_entities?: BotApiEntity[];
  reply_to_message?: TgMessage;
  photo?: Array<{ file_id: string; width?: number; height?: number; file_size?: number }>;
  sticker?: { file_id: string; emoji?: string; width?: number; height?: number; is_animated?: boolean; is_video?: boolean };
  video?: { file_id: string; file_name?: string; mime_type?: string; duration?: number; file_size?: number };
  animation?: { file_id: string; file_name?: string; mime_type?: string; duration?: number; file_size?: number };
  audio?: { file_id: string; file_name?: string; mime_type?: string; duration?: number; file_size?: number };
  voice?: { file_id: string; mime_type?: string; duration?: number; file_size?: number };
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
}

interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

interface TgReactionType {
  type: 'emoji' | 'custom_emoji' | 'paid';
  emoji?: string;
  custom_emoji_id?: string;
}

interface TgMessageReactionUpdated {
  chat: TgChat;
  message_id: number;
  user?: TgUser;
  actor_chat?: TgChat;
  date: number;
  old_reaction?: TgReactionType[];
  new_reaction?: TgReactionType[];
}

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
  message_reaction?: TgMessageReactionUpdated;
}

function userDisplayName(u?: TgUser): string | undefined {
  if (!u) return undefined;
  const full = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  return full || (u.username ? `@${u.username}` : undefined);
}

function chatRefOfTg(chat: TgChat): { id: string; type: 'direct' | 'group'; name?: string } {
  if (chat.type === 'private') {
    const name = [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim()
      || (chat.username ? `@${chat.username}` : undefined);
    return { id: String(chat.id), type: 'direct', ...(name ? { name } : {}) };
  }
  return { id: String(chat.id), type: 'group', ...(chat.title ? { name: chat.title } : {}) };
}

function userRefOfTg(user?: TgUser, senderChat?: TgChat): { id: string; name?: string; isBot?: boolean } {
  if (user) {
    const name = userDisplayName(user);
    return {
      id: String(user.id),
      ...(name ? { name } : {}),
      ...(user.is_bot ? { isBot: true } : {}),
    };
  }
  if (senderChat) {
    return { id: String(senderChat.id), ...(senderChat.title ? { name: senderChat.title } : {}) };
  }
  return { id: '' };
}

function buildTextMode(imCore: LoadedImCoreModule, cbStore: BotApiCallbackStore, editIntervalMs: number): unknown {
  const { ElementRegistry, defineMode, coreFallbacks, h, isPhrasingContainer } = imCore;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tightList = (el: any, ctx: any): unknown[] => {
    const lowered = coreFallbacks[el.type]?.(el, ctx);
    const blocks = (Array.isArray(lowered) ? lowered : [lowered]).filter(Boolean);
    const out: unknown[] = [];
    let lines: unknown[] = [];
    const flush = (): void => {
      if (lines.length) out.push(h('p', ...lines));
      lines = [];
    };
    for (const item of blocks) {
      if (typeof item !== 'string' && item?.type === 'p') {
        if (lines.length) lines.push(h('br'));
        lines.push(...(item.children || []));
      } else {
        flush();
        out.push(item);
      }
    }
    flush();
    return out;
  };

  const pickNonEmpty = (...values: unknown[]): string | undefined => {
    for (const v of values) {
      if (v === undefined || v === null) continue;
      const s = String(v).trim();
      if (s) return s;
    }
    return undefined;
  };
  const parsePositiveNumber = (v: unknown): number | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v === 'string' && !v.trim()) return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const resourceKindOf = (mediaKind: MediaDraftNode['mediaKind']): 'image' | 'video' | 'audio' | 'file' => {
    if (mediaKind === 'photo') return 'image';
    if (mediaKind === 'video') return 'video';
    if (mediaKind === 'audio' || mediaKind === 'voice') return 'audio';
    return 'file';
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mediaHandler = (mediaKind: MediaDraftNode['mediaKind']) => (el: any, ctx: any): ModeNode[] => {
    // 对齐 @deepseek-ai/cordis-plugin-im-core 契约：ctx.resource(kind, src, meta)
    const resKind = resourceKindOf(mediaKind);
    const src = pickNonEmpty(el.attrs?.src, el.attrs?.url);
    if (!src) {
      ctx.report?.dropped?.push({ tag: el.type, reason: 'missing-src', path: ctx.stableId(el) });
      return [];
    }
    const meta: {
      name?: string;
      mime?: string;
      duration?: number;
      width?: number;
      height?: number;
    } = {};
    const name = pickNonEmpty(el.attrs?.name, el.attrs?.title);
    if (name !== undefined) meta.name = name;
    const mime = pickNonEmpty(el.attrs?.mime, el.attrs?.type);
    if (mime !== undefined) meta.mime = mime;
    const duration = parsePositiveNumber(el.attrs?.duration);
    if (duration !== undefined) meta.duration = duration;
    const width = parsePositiveNumber(el.attrs?.width);
    if (width !== undefined) meta.width = width;
    const height = parsePositiveNumber(el.attrs?.height);
    if (height !== undefined) meta.height = height;

    const ref = ctx.resource(resKind, src, Object.keys(meta).length > 0 ? meta : undefined);
    const parent = ctx.ancestors?.[ctx.ancestors.length - 1];
    if (parent && isPhrasingContainer(parent.type)) {
      ctx.report?.moved?.push({ tag: el.type, reason: 'telegram-media-split', path: ctx.stableId(el) });
    }
    return [{
      kind: 'media',
      mediaKind,
      ref,
      filename: meta.name,
      mime: meta.mime,
    }];
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const makeButtonNode = (el: any, ctx: any, rowKey?: string): ButtonDraftNode => {
    const label = String(ctx.text(el.children) || el.attrs?.label || el.attrs?.id || '按钮').trim().slice(0, 64);
    const path = ctx.stableId(el);
    const parent = ctx.ancestors?.[ctx.ancestors.length - 1];
    if (rowKey === undefined && parent && isPhrasingContainer(parent.type)) {
      ctx.report?.moved?.push({ tag: 'button', reason: 'telegram-keyboard', path });
    }
    const kind = String(el.attrs?.type ?? 'action');
    if (kind === 'link' && el.attrs?.href) {
      return { kind: 'button', label, url: String(el.attrs.href), row: rowKey ?? path };
    }
    const id = String(el.attrs?.id || path);
    const data = el.attrs?.data !== undefined ? String(el.attrs.data) : undefined;
    if (typeof el.attrs?.onClick === 'function') {
      ctx.registerAction?.({ kind: 'button', id, callback: el.attrs.onClick });
    }
    return { kind: 'button', label, id, data, row: rowKey ?? path };
  };

  const elements = new ElementRegistry()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('text', (el: any) => seg(String(el.attrs?.content ?? '')))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('p', (el: any, ctx: any) => [BLOCK_MARK, ...ctx.render(el.children), BLOCK_MARK])
    .register('br', () => seg('\n'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('b', (el: any, ctx: any) => wrapEntities(ctx.render(el.children), (o, l) => ({ type: 'bold', offset: o, length: l })))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('i', (el: any, ctx: any) => wrapEntities(ctx.render(el.children), (o, l) => ({ type: 'italic', offset: o, length: l })))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('u', (el: any, ctx: any) => wrapEntities(ctx.render(el.children), (o, l) => ({ type: 'underline', offset: o, length: l })))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('s', (el: any, ctx: any) => wrapEntities(ctx.render(el.children), (o, l) => ({ type: 'strikethrough', offset: o, length: l })))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('spoiler', (el: any, ctx: any) => wrapEntities(ctx.render(el.children), (o, l) => ({ type: 'spoiler', offset: o, length: l })))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('code', (el: any, ctx: any) => {
      const t = String(ctx.text(el.children)).replace(/\s*\n\s*/g, ' ');
      return t ? seg(t, [{ type: 'code', offset: 0, length: t.length }]) : seg('');
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('pre', (el: any, ctx: any) => {
      const t = String(ctx.text(el.children)).replace(/^\n+|\n+$/g, '');
      if (!t) return [];
      const lang = el.attrs?.lang ? String(el.attrs.lang).trim() : undefined;
      return [BLOCK_MARK, seg(t, [{ type: 'pre', offset: 0, length: t.length, ...(lang ? { language: lang } : {}) }]), BLOCK_MARK];
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('a', (el: any, ctx: any) => {
      const href = String(el.attrs?.href ?? '').trim();
      const rendered = ctx.render(el.children);
      if (!href) return rendered;
      return wrapEntities(rendered, (o, l) => ({ type: 'text_link', offset: o, length: l, url: href }));
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('blockquote', (el: any, ctx: any) => [
      BLOCK_MARK,
      ...wrapEntities(flattenNodes(ctx.render(el.children)), (o, l) => ({ type: 'blockquote', offset: o, length: l })),
      BLOCK_MARK,
    ])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('details', (el: any, ctx: any) => [
      BLOCK_MARK,
      ...wrapEntities(flattenNodes(ctx.render(el.children)), (o, l) => ({ type: 'expandable_blockquote', offset: o, length: l })),
      BLOCK_MARK,
    ])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('summary', (el: any, ctx: any) => [
      ...wrapEntities(ctx.render(el.children), (o, l) => ({ type: 'bold', offset: o, length: l })),
      seg('\n'),
    ])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('at', (el: any) => {
      const idStr = String(el.attrs?.id ?? '').trim();
      const name = String(el.attrs?.name || idStr || 'user').trim();
      const label = name.startsWith('@') ? name : `@${name}`;
      const numId = parsePeerId(idStr);
      if (numId !== undefined && numId > 0) {
        return seg(label, [{ type: 'text_mention', offset: 0, length: label.length, user: { id: numId } }]);
      }
      return seg(label);
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('emoji', (el: any) => {
      const name = String(el.attrs?.name || '🙂');
      const id = String(el.attrs?.id ?? '').trim();
      if (id && /^\d+$/.test(id)) {
        return seg(name, [{ type: 'custom_emoji', offset: 0, length: name.length, custom_emoji_id: id }]);
      }
      return seg(name);
    })
    .register('img', mediaHandler('photo'))
    .register('video', mediaHandler('video'))
    .register('audio', mediaHandler('audio'))
    .register('file', mediaHandler('document'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('button', (el: any, ctx: any) => [makeButtonNode(el, ctx)], { variants: ['action', 'link', 'inline'] })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .register('button-group', (el: any, ctx: any) => {
      const rowKey = ctx.stableId(el);
      const out: ModeNode[] = [];
      for (const ch of (el.children || [])) {
        if (ch && typeof ch === 'object' && ch.type === 'button') {
          out.push(makeButtonNode(ch, ctx, rowKey));
        }
      }
      return out;
    })
    .fallback('ul', tightList)
    .fallback('ol', tightList);

  interface Draft {
    kind: 'text' | 'media';
    text: string;
    entities: BotApiEntity[];
    media?: MediaDraftNode;
    keyboard?: ButtonDraftNode[][];
  }

  return defineMode()({
    id: 'text',
    elements,
    limits: {
      'limit.text.chars': TEXT_LIMIT,
      'limit.buttons.row': KEYBOARD_ROW,
      'limit.buttons.rows': KEYBOARD_ROWS,
      'limit.update.count': 100,
      'limit.stream.interval': editIntervalMs,
      'limit.delete.window': DELETE_WINDOW_MS,
    },
    assemble(nodes: ModeNode[]): Draft[] {
      const flat = flattenNodes(nodes);
      const keyboardRowsMap = new Map<string, ButtonDraftNode[]>();
      const contentNodes: Array<SegNode | MediaDraftNode> = [];
      for (const n of flat) {
        if (n.kind === 'button') {
          const arr = keyboardRowsMap.get(n.row) ?? [];
          arr.push(n);
          keyboardRowsMap.set(n.row, arr);
        } else if (n.kind === 'seg' || n.kind === 'media') {
          contentNodes.push(n);
        }
      }

      const keyboard: ButtonDraftNode[][] = [];
      for (const row of keyboardRowsMap.values()) {
        for (let i = 0; i < row.length; i += KEYBOARD_ROW) {
          keyboard.push(row.slice(i, i + KEYBOARD_ROW));
        }
      }
      const trimmedKeyboard = keyboard.slice(0, KEYBOARD_ROWS);

      const drafts: Draft[] = [];
      let i = 0;
      while (i < contentNodes.length) {
        const cur = contentNodes[i]!;
        if (cur.kind === 'seg') {
          const next = contentNodes[i + 1];
          // 如果紧跟一个媒体且本段适合做 caption（≤1024），合入该媒体作为 caption
          if (next?.kind === 'media' && cur.text.length <= CAPTION_LIMIT) {
            drafts.push({ kind: 'media', text: cur.text, entities: cur.entities, media: next });
            i += 2;
            continue;
          }
          for (const part of splitFormattedEntities(cur.text, cur.entities, TEXT_LIMIT)) {
            if (part.text.trim() || part.text.length > 0) {
              drafts.push({ kind: 'text', text: part.text, entities: part.entities });
            }
          }
          i += 1;
        } else {
          // cur.kind === 'media'：若后方只剩一段 ≤1024 的文字，作为 caption
          const next = contentNodes[i + 1];
          if (next?.kind === 'seg' && i + 2 === contentNodes.length && next.text.length <= CAPTION_LIMIT) {
            drafts.push({ kind: 'media', text: next.text, entities: next.entities, media: cur });
            i += 2;
          } else {
            drafts.push({ kind: 'media', text: '', entities: [], media: cur });
            i += 1;
          }
        }
      }

      if (trimmedKeyboard.length > 0) {
        if (drafts.length > 0) {
          drafts[drafts.length - 1]!.keyboard = trimmedKeyboard;
        } else {
          drafts.push({ kind: 'text', text: '请选择：', entities: [], keyboard: trimmedKeyboard });
        }
      }
      if (drafts.length === 0) {
        drafts.push({ kind: 'text', text: ' ', entities: [] });
      }
      return drafts;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    serialize(msg: { draft?: Draft; resolved?: Map<unknown, { key?: string; extra?: { data?: Buffer; filename?: string; mime?: string } }> } | Draft): BotApiPayload {
      // im-core RenderEngine 传入 { draft, resolved }；同时兼容直接传 Draft 的单测调用
      const isEnvelope = Boolean(msg && typeof msg === 'object' && 'draft' in msg && msg.draft);
      const draft: Draft = isEnvelope
        ? (msg as { draft: Draft }).draft
        : (msg as Draft);
      const resolvedMap = isEnvelope
        ? (msg as { resolved?: Map<unknown, { key?: string; extra?: { data?: Buffer; filename?: string; mime?: string } }> }).resolved
        : undefined;
      const kb: BotApiButton[][] | undefined = draft.keyboard?.map((row) =>
        row.map((btn) =>
          btn.url
            ? { text: btn.label, url: btn.url }
            : { text: btn.label, callback_data: cbStore.encode(btn.id || btn.label, btn.data) },
        ),
      );
      if (draft.kind === 'media' && draft.media) {
        // im-core prepare() 会把 ResourceRef 解析为 upload() 返回的 { key, extra: { data, filename, mime } } 并存入 msg.resolved Map
        const hit = resolvedMap?.get(draft.media.ref);
        const extra = hit?.extra;
        const refFallback = draft.media.ref as {
          src?: string;
          id?: string;
          data?: Buffer;
          url?: string;
          filename?: string;
          mime?: string;
        } | undefined;
        const dataBuf = extra?.data ?? refFallback?.data;
        const urlVal = !dataBuf
          ? (refFallback?.url || (typeof refFallback?.src === 'string' && /^https?:\/\//i.test(refFallback.src) ? refFallback.src : undefined))
          : undefined;
        const fileIdVal = !dataBuf && !urlVal ? (refFallback?.id) : undefined;
        return {
          kind: 'media',
          media: {
            kind: draft.media.mediaKind,
            ...(dataBuf ? { data: dataBuf } : {}),
            ...(urlVal ? { url: urlVal } : {}),
            ...(fileIdVal ? { fileId: fileIdVal } : {}),
            filename: extra?.filename || draft.media.filename || refFallback?.filename,
            mime: extra?.mime || draft.media.mime || refFallback?.mime,
          },
          caption: draft.text ?? '',
          captionEntities: Array.isArray(draft.entities) ? draft.entities : [],
          ...(kb && kb.length > 0 ? { keyboard: kb } : {}),
        };
      }
      return {
        kind: 'text',
        text: draft.text ?? '',
        entities: Array.isArray(draft.entities) ? draft.entities : [],
        ...(kb && kb.length > 0 ? { keyboard: kb } : {}),
      };
    },
  });
}

/**
 * 动态构造继承自宿主 `@deepseek-ai/cordis-plugin-im-core` `Adapter` 的 Bot API 适配器类。
 * 可直接经 `ctx.plugin(BotApiTelegramAdapter, config)` 挂载进宿主 `root.bots`。
 */
export function createBotApiTelegramAdapterClass(
  imCore: LoadedImCoreModule,
  logger: Logger,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): new (ctx: Context, config: BotApiConfig) => any {
  const {
    Adapter,
    PlatformError,
    StreamLimitError,
    Status,
    createEditDriver,
    createThreadChat,
    parentChatOf,
    isThreadChat,
    h,
    normalize,
  } = imCore;

  return class BotApiTelegramAdapter extends Adapter {
    public static readonly inject = ['satori'];
    public static readonly reusable = true;

    public username = '';
    private readonly api: TelegramBotApiClient;
    private readonly cbStore = new BotApiCallbackStore();
    private readonly modeMap: Record<string, unknown>;
    private readonly editIntervalMs: number;
    private readonly callbackAnswerMs: number;
    private pollController: AbortController | undefined;
    private pollPromise: Promise<void> | undefined;
    private albumTimers = new Map<string, { messages: TgMessage[]; timer: ReturnType<typeof setTimeout> }>();
    private offset = 0;
    private uploadSeq = 0;

    constructor(ctx: Context, config: BotApiConfig) {
      super(ctx, config, { id: `telegram:${config.botId}`, platform: 'telegram', adapter: 'telegram-bot-api' });
      this.selfId = String(config.botId);
      this.api = new TelegramBotApiClient({
        token: config.token,
        proxy: config.proxy,
        apiBase: config.apiBase,
      });
      this.editIntervalMs = Math.max(400, Number(config.editIntervalMs) || 900);
      this.callbackAnswerMs = Math.max(300, Number(config.callbackAnswerMs) || 1500);
      this.modeMap = { text: buildTextMode(imCore, this.cbStore, this.editIntervalMs) };

      // 供 dsh-im / im-bridge 按需拉取媒体文件（对齐官方 adapter-telegram 的 /file/:fileId 契约）
      this.defineInternalRoute('/file/:fileId', async (request: {
        params: { fileId: string };
        query: URLSearchParams;
        signal?: AbortSignal;
      }) => {
        const fileId = decodeURIComponent(request.params.fileId);
        const info = await this.api.call<{ file_path?: string; file_size?: number }>(
          'getFile',
          { file_id: fileId },
          { timeoutMs: 20_000, signal: request.signal },
        );
        if (typeof info.file_size === 'number' && info.file_size > MAX_DOWNLOAD_BYTES) {
          throw new PlatformError('invalid', `telegram-bot-api: file exceeds 20MB limit (${info.file_size}B)`, { published: 'no' });
        }
        if (!info.file_path) {
          throw new PlatformError('not-found', `telegram-bot-api: file ${fileId} has no file_path`, { published: 'no' });
        }
        const bytes = await this.api.downloadFile(info.file_path, { timeoutMs: 30_000, signal: request.signal });
        const rawMime = (request.query.get('mime') || '').trim();
        const safeMime = rawMime && !/^(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/javascript|application\/javascript)(?:\s*;|$)/i.test(rawMime)
          ? rawMime
          : 'application/octet-stream';
        const rawName = (request.query.get('name') || '').trim() || 'file.bin';
        const headers: Record<string, string> = {
          'content-type': safeMime,
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(rawName)}`,
          'x-content-type-options': 'nosniff',
        };
        return new Response(new Uint8Array(bytes), { headers });
      });
    }

    get modes(): Record<string, unknown> {
      return this.modeMap;
    }

    get modeOrder(): readonly string[] {
      return ['text'];
    }

    resourceScope(): string {
      return 'account';
    }

    async upload(
      ref: { src?: string; url?: string; kind?: string; meta?: { name?: string; mime?: string }; filename?: string; mime?: string },
      _scope: string,
      prepareCtx: {
        fetch: (src: string, signal?: AbortSignal) => Promise<{ data: Uint8Array; name?: string; filename?: string; mime?: string }>;
        signal?: AbortSignal;
      },
    ): Promise<{ key: string; cacheable: boolean; extra: { data: Buffer; filename: string; mime?: string } }> {
      // 对齐官方 im-core prepareCtx.fetch(ref.src, ctx.signal) 与 { key, extra } 返回契约
      const src = String(ref.src || ref.url || '');
      if (!src) {
        throw new PlatformError('invalid', 'telegram-bot-api: resource ref is missing src', { published: 'no' });
      }
      const fetched = await prepareCtx.fetch(src, prepareCtx.signal);
      const buf = Buffer.from(fetched.data.buffer, fetched.data.byteOffset, fetched.data.byteLength);
      if (!buf.length) {
        throw new PlatformError('invalid', `telegram-bot-api: resource ${src} is empty`, { published: 'no' });
      }
      if (buf.length > MAX_UPLOAD_BYTES) {
        throw new PlatformError('invalid', `telegram-bot-api: upload exceeds 50MB limit (${buf.length}B)`, { published: 'no' });
      }
      const filename = ref.meta?.name || fetched.name || fetched.filename || ref.filename || 'file.bin';
      const mime = ref.meta?.mime || fetched.mime || ref.mime;
      return {
        key: `buf:${++this.uploadSeq}:${buf.length}`,
        // 本地 Buffer 仅用于本次 multipart 直传，避免跨消息驻留在 MemoryResourceCache 导致大文件内存堆积
        cacheable: false,
        extra: { data: buf, filename, ...(mime ? { mime } : {}) },
      };
    }

    classify(error: unknown): Error {
      if (error instanceof PlatformError) return error;
      if (error instanceof BotApiRpcError) {
        if (error.errorCode === 429) {
          return new PlatformError('rate-limit', error.description, {
            code: 'FLOOD_WAIT',
            retryAfterMs: (error.retryAfterSec ?? 3) * 1000,
            published: 'no',
            cause: error,
          });
        }
        if (error.errorCode === 401) {
          return new PlatformError('auth', error.description, { code: 'UNAUTHORIZED', published: 'no', cause: error });
        }
        if (error.errorCode === 403) {
          return new PlatformError('permission', error.description, { code: 'FORBIDDEN', published: 'no', cause: error });
        }
        if (error.errorCode === 400) {
          const isQuote = /message to be replied not found|reply message not found|MESSAGE_ID_INVALID|REPLY_MESSAGE_ID_INVALID/i.test(error.description);
          return new PlatformError('invalid', error.description, {
            code: isQuote ? 'REPLY_MESSAGE_ID_INVALID' : 'BAD_REQUEST',
            published: 'no',
            cause: error,
          });
        }
        if (error.errorCode >= 500 || error.status >= 500) {
          return new PlatformError('retryable', error.description, { code: `HTTP_${error.errorCode}`, published: 'unknown', cause: error });
        }
      }
      const msg = sanitizeTelegramSecretText(error);
      // 代理隧道建连或 TLS 握手阶段失败时，尚未向 api.telegram.org 发出任何 HTTP 报文字节，
      // 100% 未投递（published: 'no'），可交由 im-core 管道安全自动重试，避免代理偶发抖动导致消息报错
      const beforeSent = Boolean((error as { beforeRequestSent?: boolean })?.beforeRequestSent)
        || /TLS 握手失败|TLS 握手期间连接关闭|代理隧道连接失败|代理隧道超时|HTTP CONNECT 握手|SOCKS5|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(msg);
      if (beforeSent) {
        return new PlatformError('retryable', msg, { published: 'no', cause: error });
      }
      if (/timeout|超时|ECONNRESET|ETIMEDOUT|socket hang up/i.test(msg)) {
        return new PlatformError('retryable', msg, { published: 'unknown', cause: error });
      }
      return new PlatformError('fatal', msg, { published: 'unknown', cause: error });
    }

    private resolveTargetIds(target: { chat: { id: string; type: string; rootMessageId?: string } }): {
      chatId: number;
      threadId?: number;
    } {
      if (target.chat.type === 'thread' && !isThreadChat(target.chat)) {
        throw new PlatformError('invalid', `telegram-bot-api: thread chat "${target.chat.id}" is missing parent/rootMessageId`, { published: 'no' });
      }
      const parent = parentChatOf(target.chat);
      const chatId = parsePeerId(String(parent.id));
      if (chatId === undefined) {
        throw new PlatformError('invalid', `telegram-bot-api: invalid chat id "${parent.id}"`, { published: 'no' });
      }
      let threadId: number | undefined;
      if (target.chat.type === 'thread') {
        threadId = parseTopicId(String(target.chat.rootMessageId ?? ''));
        if (threadId === undefined) {
          throw new PlatformError('invalid', `telegram-bot-api: invalid topic id "${target.chat.rootMessageId}"`, { published: 'no' });
        }
      }
      return { chatId, threadId };
    }

    async sendPayload(
      payload: BotApiPayload,
      target: { chat: { id: string; type: string; rootMessageId?: string } },
      sendCtx: { index: number; quote?: string; options?: { silent?: boolean; signal?: AbortSignal } },
    ): Promise<{ id: string; kind: string; time: number; referrer: { chat: string; message: number } }> {
      const { chatId, threadId } = this.resolveTargetIds(target);
      const quoteNum = sendCtx.index === 0 && sendCtx.quote ? parseTopicId(sendCtx.quote) : undefined;
      const replyParameters = quoteNum !== undefined
        ? { message_id: quoteNum, allow_sending_without_reply: true }
        : undefined;
      const replyMarkup = payload.keyboard?.length ? { inline_keyboard: payload.keyboard } : undefined;
      const disableNotification = sendCtx.options?.silent === true ? true : undefined;
      const signal = sendCtx.options?.signal;

      if (payload.kind === 'text') {
        const params: Record<string, unknown> = {
          chat_id: chatId,
          text: payload.text || ' ',
          ...(payload.entities.length > 0 ? { entities: payload.entities } : {}),
          ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
          ...(replyParameters ? { reply_parameters: replyParameters } : {}),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          ...(disableNotification ? { disable_notification: true } : {}),
          ...(this.config.linkPreview ? {} : { link_preview_options: { is_disabled: true } }),
        };
        const sent = await this.api.call<TgMessage>('sendMessage', params, { signal });
        return {
          id: String(sent.message_id),
          kind: 'text',
          time: (sent.date ? sent.date * 1000 : Date.now()),
          referrer: { chat: String(chatId), message: sent.message_id },
        };
      }

      // 媒体消息
      const m = payload.media;
      const methodMap: Record<BotApiMediaItem['kind'], { method: string; field: string }> = {
        photo: { method: 'sendPhoto', field: 'photo' },
        video: { method: 'sendVideo', field: 'video' },
        audio: { method: 'sendAudio', field: 'audio' },
        voice: { method: 'sendVoice', field: 'voice' },
        document: { method: 'sendDocument', field: 'document' },
      };
      const spec = methodMap[m.kind] ?? methodMap.document;
      let sent: TgMessage;
      if (m.data) {
        const fields: Record<string, string | number | boolean | undefined> = {
          chat_id: chatId,
          ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
          ...(payload.caption ? { caption: payload.caption } : {}),
          ...(payload.captionEntities.length > 0 ? { caption_entities: JSON.stringify(payload.captionEntities) } : {}),
          ...(replyParameters ? { reply_parameters: JSON.stringify(replyParameters) } : {}),
          ...(replyMarkup ? { reply_markup: JSON.stringify(replyMarkup) } : {}),
          ...(disableNotification ? { disable_notification: true } : {}),
        };
        sent = await this.api.callMultipart<TgMessage>(
          spec.method,
          fields,
          { field: spec.field, data: m.data, filename: m.filename || 'file.bin', contentType: m.mime },
          { signal },
        );
      } else {
        const refVal = m.fileId || m.url;
        if (!refVal) {
          throw new PlatformError('invalid', 'telegram-bot-api: media payload has no data/url/fileId', { published: 'no' });
        }
        const params: Record<string, unknown> = {
          chat_id: chatId,
          [spec.field]: refVal,
          ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
          ...(payload.caption ? { caption: payload.caption } : {}),
          ...(payload.captionEntities.length > 0 ? { caption_entities: payload.captionEntities } : {}),
          ...(replyParameters ? { reply_parameters: replyParameters } : {}),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          ...(disableNotification ? { disable_notification: true } : {}),
        };
        sent = await this.api.call<TgMessage>(spec.method, params, { signal });
      }
      return {
        id: String(sent.message_id),
        kind: 'media',
        time: (sent.date ? sent.date * 1000 : Date.now()),
        referrer: { chat: String(chatId), message: sent.message_id },
      };
    }

    async editPayload(
      part: { id: string; kind: string },
      payload: BotApiPayload,
      handle: { target: { chat: { id: string; type: string; rootMessageId?: string } } },
      signal?: AbortSignal,
    ): Promise<void> {
      if (part.kind !== payload.kind) {
        throw new StreamLimitError(
          { kind: 'shape', message: `a ${part.kind} message cannot become a ${payload.kind} message in place` },
          handle,
        );
      }
      const { chatId } = this.resolveTargetIds(handle.target);
      const messageId = parseTopicId(part.id);
      if (messageId === undefined) {
        throw new PlatformError('invalid', `telegram-bot-api: invalid message id "${part.id}"`, { published: 'no' });
      }
      const replyMarkup = payload.keyboard?.length ? { inline_keyboard: payload.keyboard } : { inline_keyboard: [] };
      try {
        if (payload.kind === 'text') {
          await this.api.call('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: payload.text || ' ',
            ...(payload.entities.length > 0 ? { entities: payload.entities } : {}),
            reply_markup: replyMarkup,
            ...(this.config.linkPreview ? {} : { link_preview_options: { is_disabled: true } }),
          }, { signal });
        } else {
          await this.api.call('editMessageCaption', {
            chat_id: chatId,
            message_id: messageId,
            caption: payload.caption || '',
            ...(payload.captionEntities.length > 0 ? { caption_entities: payload.captionEntities } : {}),
            reply_markup: replyMarkup,
          }, { signal });
        }
      } catch (err) {
        if (err instanceof BotApiRpcError && /message is not modified/i.test(err.description)) {
          return;
        }
        throw err;
      }
    }

    async deletePart(
      part: { id: string },
      handle: { target: { chat: { id: string; type: string; rootMessageId?: string } } },
    ): Promise<void> {
      const { chatId } = this.resolveTargetIds(handle.target);
      const messageId = parseTopicId(part.id);
      if (messageId === undefined) return;
      try {
        await this.api.call('deleteMessage', { chat_id: chatId, message_id: messageId });
      } catch (err) {
        if (err instanceof BotApiRpcError && /message to delete not found/i.test(err.description)) {
          return;
        }
        throw err;
      }
    }

    streamDriver(): unknown {
      return createEditDriver(this, { limit: 60 });
    }

    threadChat(
      parent: { id: string; type: string; name?: string },
      rootMessageId: string,
      name?: string,
    ): unknown {
      if (parent.type !== 'group' || parsePeerId(parent.id) === undefined) return undefined;
      if (parseTopicId(rootMessageId) === undefined) return undefined;
      return createThreadChat(parent, rootMessageId, name);
    }

    async createReaction(
      message: { id: string; chat: { id: string; type: string; rootMessageId?: string } },
      emoji: string,
    ): Promise<void> {
      const { chatId } = this.resolveTargetIds({ chat: message.chat });
      const messageId = parseTopicId(message.id);
      if (messageId === undefined) return;
      await this.api.call('setMessageReaction', {
        chat_id: chatId,
        message_id: messageId,
        reaction: [{ type: 'emoji', emoji }],
      });
    }

    async deleteReaction(
      message: { id: string; chat: { id: string; type: string; rootMessageId?: string } },
    ): Promise<void> {
      const { chatId } = this.resolveTargetIds({ chat: message.chat });
      const messageId = parseTopicId(message.id);
      if (messageId === undefined) return;
      await this.api.call('setMessageReaction', {
        chat_id: chatId,
        message_id: messageId,
        reaction: [],
      });
    }

    private fileUrl(fileId: string, query: { name?: string; mime?: string }): string {
      const params: Record<string, string> = {};
      if (query.name) params.name = query.name;
      if (query.mime) params.mime = query.mime;
      return this.getInternalUrl(`/file/${encodeURIComponent(fileId)}`, params);
    }

    private extractMediaElements(msg: TgMessage): unknown[] {
      const out: unknown[] = [];
      if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const best = msg.photo[msg.photo.length - 1]!;
        out.push(h('img', {
          src: this.fileUrl(best.file_id, { mime: 'image/jpeg' }),
          ...(best.width ? { width: best.width } : {}),
          ...(best.height ? { height: best.height } : {}),
        }));
      }
      if (msg.sticker) {
        const mime = msg.sticker.is_video ? 'video/webm' : (msg.sticker.is_animated ? 'application/x-tgsticker' : 'image/webp');
        out.push(h('img', {
          src: this.fileUrl(msg.sticker.file_id, { mime }),
          ...(msg.sticker.emoji ? { alt: msg.sticker.emoji } : {}),
          ...(msg.sticker.width ? { width: msg.sticker.width } : {}),
          ...(msg.sticker.height ? { height: msg.sticker.height } : {}),
        }));
      }
      if (msg.video) {
        out.push(h('video', {
          src: this.fileUrl(msg.video.file_id, { name: msg.video.file_name, mime: msg.video.mime_type || 'video/mp4' }),
          ...(msg.video.file_name ? { name: msg.video.file_name } : {}),
          ...(msg.video.duration ? { duration: msg.video.duration } : {}),
        }));
      }
      if (msg.animation) {
        out.push(h('video', {
          src: this.fileUrl(msg.animation.file_id, { name: msg.animation.file_name, mime: msg.animation.mime_type || 'video/mp4' }),
          ...(msg.animation.file_name ? { name: msg.animation.file_name } : {}),
        }));
      }
      if (msg.voice) {
        out.push(h('audio', {
          src: this.fileUrl(msg.voice.file_id, { mime: msg.voice.mime_type || 'audio/ogg' }),
          ...(msg.voice.duration ? { duration: msg.voice.duration } : {}),
        }));
      }
      if (msg.audio) {
        out.push(h('audio', {
          src: this.fileUrl(msg.audio.file_id, { name: msg.audio.file_name, mime: msg.audio.mime_type || 'audio/mpeg' }),
          ...(msg.audio.file_name ? { name: msg.audio.file_name } : {}),
          ...(msg.audio.duration ? { duration: msg.audio.duration } : {}),
        }));
      }
      if (msg.document) {
        out.push(h('file', {
          src: this.fileUrl(msg.document.file_id, { name: msg.document.file_name, mime: msg.document.mime_type }),
          ...(msg.document.file_name ? { name: msg.document.file_name } : {}),
          ...(msg.document.file_size !== undefined ? { size: msg.document.file_size } : {}),
        }));
      }
      return out;
    }

    private emitMessageGroup(messages: readonly TgMessage[]): void {
      const first = messages[0];
      if (!first) return;
      // 丢弃机器人自身回显
      if (first.from && String(first.from.id) === String(this.selfId)) return;

      const captioned = messages.find((m) => m.text || m.caption) ?? first;
      const text = captioned.text ?? captioned.caption ?? '';
      const entities = captioned.entities ?? captioned.caption_entities ?? [];
      const children: unknown[] = [...botApiEntitiesToElements(imCore, text, entities)];
      for (const m of messages) children.push(...this.extractMediaElements(m));
      if (children.length === 0) return;

      const baseChat = chatRefOfTg(first.chat);
      const threadId = first.is_topic_message && Number.isSafeInteger(first.message_thread_id) && (first.message_thread_id as number) > 1
        ? first.message_thread_id
        : undefined;
      const chat = threadId !== undefined ? createThreadChat(baseChat, String(threadId)) : baseChat;

      const lowerUser = this.username ? this.username.toLowerCase() : '';
      const entityMentionsSelf = entities.some((e) => {
        const slice = text.slice(e.offset, e.offset + e.length).toLowerCase();
        if (e.type === 'text_mention') return String(e.user?.id ?? '') === String(this.selfId);
        if (e.type === 'mention') return Boolean(lowerUser && slice === `@${lowerUser}`);
        if (e.type === 'bot_command') return Boolean(lowerUser && slice.endsWith(`@${lowerUser}`));
        return false;
      });
      const reply = first.reply_to_message;
      const isTopicRootReply = Boolean(threadId !== undefined && reply && reply.message_id === threadId);
      const replyToSelf = Boolean(reply && !isTopicRootReply && reply.from && String(reply.from.id) === String(this.selfId));
      const mentionsSelf = baseChat.type === 'direct' || entityMentionsSelf || replyToSelf;

      const users: Array<{ id: string; name?: string }> = [];
      for (const e of entities) {
        const slice = text.slice(e.offset, e.offset + e.length);
        if (e.type === 'text_mention' && e.user?.id) {
          users.push({ id: String(e.user.id), name: slice.replace(/^@/, '') });
        } else if (e.type === 'mention') {
          users.push({ id: slice, name: slice.replace(/^@/, '') });
        }
      }

      const quote = reply && !isTopicRootReply
        ? {
            id: String(reply.message_id),
            ...(reply.from || reply.sender_chat ? { sender: userRefOfTg(reply.from, reply.sender_chat) } : {}),
          }
        : undefined;
      const referrer = { chat: baseChat.id, message: first.message_id };
      const timestamp = (first.date ? first.date * 1000 : Date.now());
      const session = this.session({
        type: 'message',
        id: `${baseChat.id}:${first.message_id}`,
        timestamp,
        message: {
          id: String(first.message_id),
          chat,
          sender: userRefOfTg(first.from, first.sender_chat),
          content: normalize(children),
          ...(quote ? { quote } : {}),
          mentions: { self: mentionsSelf, all: false, users },
          time: timestamp,
          referrer,
          raw: { ids: messages.map((m) => m.message_id), chat: baseChat.id },
        },
        referrer,
      });
      void Promise.resolve(this.receive(session)).catch((err) => {
        logger.warn(`[telegram-bot-api] 派发入站消息异常: ${sanitizeTelegramSecretText(err)}`);
      });
    }

    private handleIncomingMessage(msg: TgMessage): void {
      if (msg.media_group_id) {
        const key = `${msg.chat.id}:${msg.media_group_id}`;
        const existing = this.albumTimers.get(key);
        if (existing) {
          existing.messages.push(msg);
          return;
        }
        const bucket = {
          messages: [msg],
          timer: setTimeout(() => {
            this.albumTimers.delete(key);
            this.emitMessageGroup(bucket.messages);
          }, ALBUM_DEBOUNCE_MS),
        };
        bucket.timer.unref?.();
        this.albumTimers.set(key, bucket);
        return;
      }
      this.emitMessageGroup([msg]);
    }

    private async handleCallbackQuery(query: TgCallbackQuery): Promise<void> {
      const target = this.cbStore.decode(query.data ?? '');
      if (!target || !query.message) {
        await this.api.call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
        return;
      }
      const baseChat = chatRefOfTg(query.message.chat);
      const threadId = query.message.is_topic_message
        && Number.isSafeInteger(query.message.message_thread_id)
        && (query.message.message_thread_id as number) > 1
        ? query.message.message_thread_id
        : undefined;
      const chat = threadId !== undefined ? createThreadChat(baseChat, String(threadId)) : baseChat;
      const referrer = { chat: baseChat.id, message: query.message.message_id, callbackQuery: query.id };

      let answered = false;
      const answer = async (params: { text?: string; show_alert?: boolean }): Promise<void> => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        await this.api.call('answerCallbackQuery', {
          callback_query_id: query.id,
          ...(params.text ? { text: params.text.slice(0, TOAST_LIMIT) } : {}),
          ...(params.show_alert ? { show_alert: true } : {}),
        }).catch(() => {});
      };
      const timer = setTimeout(() => { void answer({}); }, this.callbackAnswerMs);
      timer.unref?.();
      let deferred = false;
      try {
        const session = this.session({
          type: 'interaction/button',
          id: `callback:${query.id}`,
          timestamp: Date.now(),
          button: {
            id: target.id,
            ...(target.data === undefined ? {} : { data: target.data }),
            referrer,
            time: Date.now(),
            bot: this,
            user: userRefOfTg(query.from),
            chat,
            message: { id: String(query.message.message_id), chat },
            respond: async (reply: { toast?: { type?: string; content?: string } }) => {
              const t = reply?.toast;
              if (!t?.content) return answer({});
              return answer({
                text: String(t.content),
                show_alert: t.type === 'warning' || t.type === 'error',
              });
            },
            defer: () => { deferred = true; },
          },
          referrer,
        });
        await this.receive(session);
      } finally {
        if (!deferred) await answer({});
      }
    }

    private handleMessageReaction(ev: TgMessageReactionUpdated): void {
      const baseChat = chatRefOfTg(ev.chat);
      const user = userRefOfTg(ev.user, ev.actor_chat);
      const oldSet = new Set((ev.old_reaction ?? []).map((r) => r.emoji || r.custom_emoji_id || '').filter(Boolean));
      const newSet = new Set((ev.new_reaction ?? []).map((r) => r.emoji || r.custom_emoji_id || '').filter(Boolean));
      const ts = ev.date ? ev.date * 1000 : Date.now();
      for (const emoji of newSet) {
        if (oldSet.has(emoji)) continue;
        const session = this.session({
          type: 'reaction-added',
          id: `react:+:${baseChat.id}:${ev.message_id}:${user.id}:${emoji}:${ts}`,
          timestamp: ts,
          reaction: { message: { id: String(ev.message_id), chat: baseChat }, emoji, user },
        });
        void Promise.resolve(this.receive(session)).catch(() => {});
      }
      for (const emoji of oldSet) {
        if (newSet.has(emoji)) continue;
        const session = this.session({
          type: 'reaction-removed',
          id: `react:-:${baseChat.id}:${ev.message_id}:${user.id}:${emoji}:${ts}`,
          timestamp: ts,
          reaction: { message: { id: String(ev.message_id), chat: baseChat }, emoji, user },
        });
        void Promise.resolve(this.receive(session)).catch(() => {});
      }
    }

    private identityReady = false;
    private webhookChecked = false;
    private webhookChecking = false;
    private hasLoggedOnline = false;

    private checkWebhookOnceInBackground(signal: AbortSignal): void {
      if (this.webhookChecked || this.webhookChecking) return;
      this.webhookChecking = true;
      // 仅只读探测是否存在外部已配置的 Webhook（绝不静默 deleteWebhook，且不阻塞上线或长轮询）
      void this.api.call<{ url?: string }>('getWebhookInfo', {}, { timeoutMs: 10_000, signal })
        .then((wh) => {
          if (signal.aborted || this.pollController?.signal !== signal) return;
          this.webhookChecked = true;
          if (!wh?.url) return;
          let safeWh = '<webhook>';
          try { safeWh = new URL(wh.url).origin; } catch { /* ignore */ }
          logger.warn(
            `[telegram-bot-api] ${this.id} 检测到 Telegram 远端已配置 Webhook (${safeWh})，与长轮询模式互斥且本插件不会自动删除它；如需改用长轮询请先手动调用 deleteWebhook`,
          );
        })
        .catch(() => { /* 探测失败不阻塞启动，下次上线后可再探测一次 */ })
        .finally(() => {
          this.webhookChecking = false;
        });
    }

    private async ensureIdentity(signal: AbortSignal): Promise<void> {
      const me = await this.api.call<TgUser>('getMe', {}, { timeoutMs: 15_000, signal });
      if (signal.aborted || this.pollController?.signal !== signal) return;
      this.username = String(me.username || '').trim();
      this.user = {
        id: String(me.id || this.selfId),
        name: userDisplayName(me) || this.username || this.selfId,
        isBot: true,
      };
      this.identityReady = true;
      this.checkWebhookOnceInBackground(signal);
    }

    private async pollLoop(signal: AbortSignal, onFirstAttemptDone?: () => void): Promise<void> {
      let backoffMs = 1500;
      const proxyLabel = this.config.proxy ? sanitizeProxyUrl(this.config.proxy) : '直连';
      let notifiedFirst = false;
      const notifyFirst = (): void => {
        if (notifiedFirst) return;
        notifiedFirst = true;
        onFirstAttemptDone?.();
      };
      const isCurrent = (): boolean => !signal.aborted && this.pollController?.signal === signal;
      try {
        while (isCurrent()) {
          try {
            if (!this.identityReady) {
              await this.ensureIdentity(signal);
              if (!isCurrent()) break;
              if (this.status !== Status.ONLINE) this.online();
              if (!this.hasLoggedOnline) {
                this.hasLoggedOnline = true;
                logger.info(
                  `[telegram-bot-api] 已上线 ${this.id} (@${this.username || this.selfId}，模式=Bot API 免 api_id，通路=${proxyLabel})`,
                );
              } else {
                logger.info(
                  `[telegram-bot-api] 重连后已补齐身份 ${this.id} (@${this.username || this.selfId}，模式=Bot API 免 api_id，通路=${proxyLabel})`,
                );
              }
              notifyFirst();
            } else {
              // 注意：绝不在此处未验连通性就提前调用 this.online()，避免 409 / 断网期间 RECONNECT ↔ ONLINE 无限震荡
              notifyFirst();
            }
            const updates = await this.api.call<TgUpdate[]>(
              'getUpdates',
              {
                ...(this.offset > 0 ? { offset: this.offset } : {}),
                timeout: 25,
                allowed_updates: ['message', 'callback_query', 'message_reaction'],
              },
              { timeoutMs: 40_000, signal },
            );
            if (!isCurrent()) break;
            backoffMs = 1500;
            if (this.status !== Status.ONLINE) this.online();
            if (Array.isArray(updates)) {
              for (const upd of updates) {
                if (!isCurrent()) break;
                if (typeof upd.update_id === 'number' && upd.update_id >= this.offset) {
                  this.offset = upd.update_id + 1;
                }
                if (upd.message) this.handleIncomingMessage(upd.message);
                else if (upd.callback_query) {
                  void this.handleCallbackQuery(upd.callback_query).catch((err) => {
                    logger.warn(`[telegram-bot-api] callback_query 处理失败: ${sanitizeTelegramSecretText(err)}`);
                  });
                } else if (upd.message_reaction) {
                  this.handleMessageReaction(upd.message_reaction);
                }
              }
            }
          } catch (err) {
            if (!isCurrent()) break;
            let waitMs = backoffMs;
            if (err instanceof BotApiRpcError) {
              if (err.errorCode === 409) {
                waitMs = Math.max(backoffMs, 5000);
                logger.warn(
                  `[telegram-bot-api] ${this.id} getUpdates 409 冲突（疑似同 Token 在其他进程同时长轮询或挂有 Webhook），${Math.round(waitMs / 1000)}s 后重试`,
                );
              } else if (err.errorCode === 429 && err.retryAfterSec) {
                waitMs = (err.retryAfterSec + 1) * 1000;
                logger.warn(`[telegram-bot-api] ${this.id} 触发限流 429，等待 ${Math.ceil(waitMs / 1000)}s`);
              } else if (err.errorCode === 401) {
                logger.error(`[telegram-bot-api] ${this.id} Bot Token 无效 (401 Unauthorized)，停止轮询`);
                this.offline(err);
                notifyFirst();
                break;
              } else {
                const safeDesc = sanitizeTelegramSecretText(err.description);
                logger.warn(
                  !this.identityReady
                    ? `[telegram-bot-api] ${this.id} 初始连接 getMe 失败: ${safeDesc}`
                    : `[telegram-bot-api] ${this.id} 长轮询失败: ${safeDesc}`,
                );
              }
            } else if (!this.identityReady) {
              logger.warn(
                `[telegram-bot-api] ${this.id} 初始连接 getMe 失败（将在后台继续重连并补齐身份）: ${sanitizeTelegramSecretText(err)}`,
              );
            } else {
              // 普通网络/代理中断后重置 identityReady，网络恢复时可通过 ~200ms 的 getMe 立刻切回 ONLINE 而不必干等 25s getUpdates；
              // 409/429 保持 identityReady=true，严格等 getUpdates 真正成功再翻 ONLINE，杜绝假上线震荡。
              this.identityReady = false;
              logger.warn(`[telegram-bot-api] ${this.id} 长轮询网络异常: ${sanitizeTelegramSecretText(err)}`);
            }
            if (isCurrent() && this.status !== Status.RECONNECT) {
              this.status = Status.RECONNECT;
            }
            notifyFirst();
            backoffMs = Math.min(30_000, backoffMs * 2);
            await waitAbortable(waitMs, signal);
          }
        }
      } finally {
        notifyFirst();
      }
    }

    async connect(): Promise<void> {
      const prevController = this.pollController;
      const prevPoll = this.pollPromise;
      const ac = new AbortController();
      this.pollController = ac;
      this.identityReady = false;
      if (prevController && !prevController.signal.aborted) {
        prevController.abort(new Error('reconnect'));
      }
      if (prevPoll) {
        // 有界等待上一条轮询协程收尾，防止新旧 getUpdates 短暂重叠触发 409
        await Promise.race([prevPoll.catch(() => {}), waitAbortable(500, ac.signal)]);
      }
      if (this.pollController !== ac || ac.signal.aborted) return;

      let resolveFirst!: () => void;
      const firstAttempt = new Promise<void>((resolve) => { resolveFirst = resolve; });
      const currentPoll = this.pollLoop(ac.signal, resolveFirst);
      this.pollPromise = currentPoll;

      // 快速路径等待首次 getMe（默认 1.5s），避免冷启动代理抖动阻塞 Cordis fiber 就绪导致挂载超时卸载；
      // 超时后绝不中断 ac.signal，由后台 pollLoop 继续完成 getMe 并自动翻为 ONLINE。
      const rawWait = this.config.connectWaitMs;
      const parsedWait = rawWait === undefined ? 1500 : Number(rawWait);
      const waitMs = Number.isFinite(parsedWait) ? Math.max(0, parsedWait) : 1500;
      if (waitMs <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => { resolveFirst(); };
      ac.signal.addEventListener('abort', onAbort, { once: true });
      try {
        await Promise.race([
          firstAttempt,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        ac.signal.removeEventListener('abort', onAbort);
      }
    }

    async disconnect(): Promise<void> {
      const ac = this.pollController;
      this.pollController = undefined;
      if (ac && !ac.signal.aborted) ac.abort(new Error('disconnect'));
      if (this.pollPromise) {
        try { await Promise.race([this.pollPromise, waitAbortable(3000)]); } catch { /* ignore */ }
        this.pollPromise = undefined;
      }
      // 断开前冲刷所有在 350ms 聚合窗口内已推进 offset 确认的相册消息，绝不静默丢弃
      const pendingAlbums = [...this.albumTimers.values()];
      this.albumTimers.clear();
      for (const b of pendingAlbums) {
        clearTimeout(b.timer);
        try { this.emitMessageGroup(b.messages); } catch { /* ignore */ }
      }
      this.offline();
    }
  };
}
