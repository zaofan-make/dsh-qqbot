/**
 * 官方 IM 统一名称解析转换口（多平台表驱动 · 零硬依赖）：
 *
 * 解决飞书等平台入站事件仅带 `open_id`（不带发送者昵称与群名），同时为未来接入
 * Telegram / Discord / Slack / 钉钉 / 企业微信等任意官方连接器预留统一扩展席位：
 *
 * 解析优先级（从零成本到平台接口，全链路有界等待 + 单飞去重 + 分级冷却 + 按账号隔离持久化缓存）：
 *   1. 事件自带：`env.senderName` / `env.platformRef.chatName` / `env.quote.senderName`；
 *   2. 零成本收割：每次入站自动从 `@mentions`（含 `mentions.users` 与 `<at id name>`，过滤机器人自身 ID）免费收割 `userId → name`；
 *   3. 按账号隔离持久化缓存：`<dataRoot>/.qqbot/im-name-cache-<slug>.json` + 既有 `stickerDir/group-members.jsonl` 只读兜底（跨群与私聊互通，不污染发言台账）；
 *   4. DSH 官方跨平台标准接口：`ctx.im.members(chatKey)`（飞书/TG/Discord/Slack 等只要适配器实现 `members()` 即零配置全通用），
 *      一次拉取整群成员进入本账号名称缓存（同时反哺私聊与 `@昵称` 替换）；
 *   5. 平台可插拔转换口（`PLATFORM_NAME_PROVIDERS` / `registerOfficialNameProvider`）：
 *      - `lark` / `feishu`：`bot.api.getChat(chatId)` 取真实群名（基础权限 `im:chat:readonly` 或 `im:chat:read`）；
 *        `bot.internal.contact.user.get(openId)` 作纯私聊/无群权限时的通讯录兜底（应用级缺权限 30 分钟冷却，单群/单人拒绝仅资源级冷却绝不误杀其他会话）；
 *      - `telegram` / `discord` / `slack` / `dingtalk` / `wecom` / 未知新平台：
 *        自动走标准 `im.chat(chatKey)` + `bot.getUser / getGuildMember / getChat / getChannel / getGuild` 鸭子类型探针，
 *        后续接入新适配器只需按需在 `PLATFORM_NAME_PROVIDERS` 补声明或调用 `registerOfficialNameProvider()`。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { c2cNameFromStickerDir } from '../features/c2c-name.js';
import { writeTextAtomic } from '../shared/debounced-json.js';
import { cleanInboundText } from '../shared/mention-clean.js';
import type { Logger } from '../types.js';
import {
  formatOfficialDataSubdir,
  type ImCoreBotLike,
  type ImMessageEventLike,
  type ImServiceLike,
  type InboundEnvelope,
  type SatoriElementLike,
} from './types.js';

const MAX_CACHED_USERS = 2000;
const MAX_CACHED_CHATS = 500;
const MAX_COOLDOWN_ENTRIES = 2000;
const MAX_NAME_CODEPOINTS = 64;
const DEFAULT_RESOLVE_TIMEOUT_MS = 1500;
const ROSTER_FETCH_TIMEOUT_MS = 5000;
const MAX_ROSTER_PAGES = 3;
const ROSTER_PAGE_SIZE = 100;
const ROSTER_REFRESH_COOLDOWN_MS = 10 * 60_000;
const ROSTER_NEW_MEMBER_MIN_GAP_MS = 60_000;
const CHAT_NAME_TTL_MS = 30 * 60_000;
const USER_NAME_TTL_MS = 30 * 60_000;
const TRANSIENT_ERROR_COOLDOWN_MS = 2 * 60_000;
const PERMISSION_ERROR_COOLDOWN_MS = 30 * 60_000;
const PERSIST_DEBOUNCE_MS = 1500;

export interface NameProviderCallContext {
  platform: string;
  satoriId: string;
  chatKey: string;
  chatId: string;
  scope: 'group' | 'c2c';
  im: ImServiceLike | undefined;
  bot: ImCoreBotLike | undefined;
  signal: AbortSignal;
  logger: Logger;
}

/** 平台级名称解析转换口契约：新增官方 IM 平台只需实现需要的钩子即可 */
export interface OfficialNameProvider {
  /** 从入站事件零成本提取附带的用户名（如平台专属字段） */
  harvestFromEnvelope?(env: InboundEnvelope): Array<{ userId: string; name: string }>;
  /** 查询单个用户显示名（在通用成员表与本地缓存均未命中时调用） */
  fetchUserName?(ctx: NameProviderCallContext, userId: string): Promise<string | undefined>;
  /** 查询聊天/群显示名（供聊天台账、Dock 顶栏与侧栏展示） */
  fetchChatName?(ctx: NameProviderCallContext, chatId: string, scope: 'group' | 'c2c'): Promise<string | undefined>;
  /** 权限不足时的友好一次性提示（可选） */
  permissionHint?: {
    members?: string;
    user?: string;
    chat?: string;
  };
}

export interface OfficialNameResolverOptions {
  platform: string;
  satoriId: string;
  dataRoot: string;
  stickerDir: string;
  getIm: () => ImServiceLike | undefined;
  getFallbackBot?: () => ImCoreBotLike | undefined;
  logger: Logger;
  /** 单条入站等待解析的最长阻塞时间（ms，默认 1500ms；超时后后台继续落缓存不阻塞消息） */
  resolveTimeoutMs?: number;
  /** 内部单次远端调用超时（ms，默认 5000ms；主要供测试覆写） */
  fetchTimeoutMs?: number;
}

export interface OfficialNameResolver {
  /** 充实入站信封的 senderName、platformRef.chatName 与 quote.senderName，并免费收割 @mentions 名单 */
  enrichEnvelope(env: InboundEnvelope): Promise<InboundEnvelope>;
  /** 同步查本地缓存的用户名（不发起网络请求） */
  lookupUserName(userId: string): string | undefined;
  /** 同步查本地缓存的聊天/群名（不发起网络请求） */
  lookupChatName(chatId: string): string | undefined;
  /** 手动写入/更新用户显示名（供外部命令或测试使用） */
  rememberUserName(userId: string, name: string): void;
  /** 手动写入/更新聊天显示名 */
  rememberChatName(chatId: string, name: string): void;
  /** 释放定时器、中止在途请求并立即落盘缓存 */
  dispose(): void;
}

/** 统一清洗外部来源的用户名/群名：剥 BiDi 不可见字符与换行、限长 64 码点、排除与裸 ID 相同的占位名 */
export function sanitizeResolvedName(raw: unknown, excludeId?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = cleanInboundText(raw).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!cleaned) return undefined;
  if (excludeId && cleaned === excludeId.trim()) return undefined;
  const clipped = Array.from(cleaned).slice(0, MAX_NAME_CODEPOINTS).join('').trim();
  return clipped || undefined;
}

type NameErrorClass = 'app-permission' | 'resource-denied' | 'transient';

/**
 * 精准区分「应用/适配器级全局缺权限」与「单群/单人资源级拒绝」：
 * - `app-permission`：应用未开通对应 OpenAPI scope（如飞书 99991672/99991668/99991663）或适配器根本无该接口 → 触发 bot 级 30m 冷却；
 * - `resource-denied`：单个外部群（飞书 232033，注意其报错文案本身含 "scope" 字样！）、单人不在通讯录授权范围（飞书 41050）、
 *   单资源 230027 或普通 HTTP 403 → **仅冷却该群/该用户**，绝不误锁同 bot 下其他正常群/用户！
 * - `transient`：超时/网络抖动/5xx/限流 → 资源级 2m 冷却。
 */
function classifyNameError(err: unknown): NameErrorClass {
  const msg = String(err instanceof Error ? err.message : err ?? '').toLowerCase();
  const rawCode = (err as { code?: unknown; status?: unknown } | undefined)?.code
    ?? (err as { status?: unknown } | undefined)?.status;
  const numCode = typeof rawCode === 'number' ? rawCode : (typeof rawCode === 'string' && /^\d+$/.test(rawCode) ? Number(rawCode) : undefined);

  // 1. 先判明确的单群/单人资源级错误码（飞书 232033 外部群报错文案含 "scope"，必须优先拦截！）
  if (numCode === 232033 || numCode === 41050 || numCode === 230027) {
    return 'resource-denied';
  }
  if (msg.includes('232033') || msg.includes('41050') || msg.includes('230027')) {
    return 'resource-denied';
  }

  // 2. 应用级缺 scope / 适配器不支持（确认是全 bot 级失败；严禁匹配宽泛的 'unavailable' 防 503 Service Unavailable 误锁全号 30m）
  if (numCode === 99991672 || numCode === 99991668 || numCode === 99991663) {
    return 'app-permission';
  }
  if (
    msg.includes('99991672')
    || msg.includes('99991668')
    || msg.includes('99991663')
    || msg.includes('one of the following scopes is required')
    || msg.includes('cannot list the members')
    || msg.includes('method not supported')
    || msg.includes('not implemented')
  ) {
    return 'app-permission';
  }

  // 3. 通用 403 / forbidden / permission / access denied / not authorized：默认按单资源拒绝处理，避免误伤其他会话
  if (
    numCode === 403
    || msg.includes('forbidden')
    || msg.includes('permission')
    || msg.includes('access denied')
    || msg.includes('not authorized')
    || msg.includes('unauthorized')
  ) {
    return 'resource-denied';
  }

  return 'transient';
}

function throwIfLarkErrorPayload(res: unknown): void {
  if (!res || typeof res !== 'object') return;
  const r = res as { code?: unknown; msg?: unknown; message?: unknown };
  if (typeof r.code === 'number' && r.code !== 0) {
    const err = new Error(String(r.msg || r.message || `lark api error ${r.code}`)) as Error & { code?: number };
    err.code = r.code;
    throw err;
  }
}

/** 通用鸭子类型单用户探针（兼容 Satori / im-core 未来 Telegram / Discord / Slack 等适配器） */
async function probeGenericUserName(ctx: NameProviderCallContext, userId: string): Promise<string | undefined> {
  const bot = ctx.bot;
  if (!bot) return undefined;
  if (ctx.scope === 'group' && typeof bot.getGuildMember === 'function') {
    try {
      const m = await bot.getGuildMember(ctx.chatId, userId);
      const name = sanitizeResolvedName(m?.nick || m?.name || m?.user?.nick || m?.user?.name, userId);
      if (name) return name;
    } catch { /* fall through */ }
  }
  if (typeof bot.getUser === 'function') {
    const u = await bot.getUser(userId);
    const name = sanitizeResolvedName(u?.nick || u?.name || u?.username, userId);
    if (name) return name;
  }
  return undefined;
}

/** 通用鸭子类型聊天/群名探针（兼容 `im.chat(chatKey)` 与标准适配器方法） */
async function probeGenericChatName(
  ctx: NameProviderCallContext,
  chatId: string,
  scope: 'group' | 'c2c',
): Promise<string | undefined> {
  if (scope !== 'group') return undefined;
  try {
    const chatRec = ctx.im?.chat?.(ctx.chatKey);
    const fromIm = sanitizeResolvedName(chatRec?.ref?.name, chatId);
    if (fromIm) return fromIm;
  } catch { /* ignore */ }
  const bot = ctx.bot;
  if (!bot) return undefined;
  for (const fn of [bot.getChat, bot.getChannel, bot.getGuild]) {
    if (typeof fn !== 'function') continue;
    try {
      const res = await fn.call(bot, chatId);
      const name = sanitizeResolvedName(res?.name || res?.title, chatId);
      if (name) return name;
    } catch { /* try next */ }
  }
  return undefined;
}

const LARK_NAME_PROVIDER: OfficialNameProvider = {
  async fetchChatName(ctx, chatId, scope) {
    if (scope !== 'group') return undefined;
    const api = ctx.bot?.api as {
      getChat?: (id: string, query?: unknown, signal?: AbortSignal) => Promise<{
        code?: number;
        msg?: string;
        name?: string;
        i18n_names?: { zh_cn?: string; en_us?: string; ja_jp?: string };
        data?: {
          name?: string;
          i18n_names?: { zh_cn?: string; en_us?: string; ja_jp?: string };
        };
      }>;
    } | undefined;
    if (typeof api?.getChat === 'function') {
      const res = await api.getChat(chatId, undefined, ctx.signal);
      throwIfLarkErrorPayload(res);
      // 飞书改名后 i18n_names.zh_cn 会立即更新，而顶层 name 常残留初始默认名（如 "用户902792"），优先取中文名；
      // 逐项清洗后再回退，避免空白串或等于 chatId 的 zh_cn 短路吞掉有效顶层 name
      const zhName = res?.data?.i18n_names?.zh_cn ?? res?.i18n_names?.zh_cn;
      const name = sanitizeResolvedName(zhName, chatId)
        ?? sanitizeResolvedName(res?.data?.name, chatId)
        ?? sanitizeResolvedName(res?.name, chatId);
      if (name) return name;
    }
    return probeGenericChatName(ctx, chatId, scope);
  },
  async fetchUserName(ctx, userId) {
    // 1. 飞书私聊（c2c）优先走 GET /im/v1/chats/{chat_id}/members（仅需基础权限 im:chat:readonly，
    //    实测对 p2p 私聊同样返回对方最新真实昵称，无需额外开通 contact:user.base:readonly 通讯录权限）
    if (ctx.scope === 'c2c' && ctx.chatId) {
      try {
        const page = typeof ctx.im?.members === 'function'
          ? await ctx.im.members(ctx.chatKey, undefined, 20, ctx.signal)
          : typeof ctx.bot?.members === 'function'
            ? await ctx.bot.members({ id: ctx.chatId, type: 'direct' }, undefined, 20)
            : undefined;
        if (ctx.signal.aborted) return undefined;
        const list = Array.isArray(page?.data) ? page.data : [];
        const hit = list.find((u) => u && u.id === userId && u.self !== true);
        const fromMembers = sanitizeResolvedName(hit?.name, userId);
        if (fromMembers) return fromMembers;
      } catch {
        if (ctx.signal.aborted) return undefined;
        // 私聊成员列表无权限或未命中时，静默回落到通讯录 contact.user.get
      }
    }
    // 2. 飞书开放平台 GET /contact/v3/users/{user_id}?user_id_type=open_id（需 contact:user.base:readonly）
    const internal = ctx.bot?.internal as {
      contact?: {
        user?: {
          get?: (id: string, query?: Record<string, unknown>) => Promise<{
            code?: number;
            msg?: string;
            user?: { name?: string; en_name?: string; nickname?: string };
            data?: { user?: { name?: string; en_name?: string; nickname?: string } };
          }>;
        };
      };
    } | undefined;
    const userApi = internal?.contact?.user;
    const getUser = userApi?.get;
    if (typeof getUser === 'function') {
      const res = await getUser.call(userApi, userId, { user_id_type: 'open_id' });
      throwIfLarkErrorPayload(res);
      const u = res?.data?.user ?? res?.user;
      const name = sanitizeResolvedName(u?.name, userId)
        ?? sanitizeResolvedName(u?.nickname, userId)
        ?? sanitizeResolvedName(u?.en_name, userId);
      if (name) return name;
    }
    return probeGenericUserName(ctx, userId);
  },
  permissionHint: {
    members: '在飞书开放平台开启 `im:chat:readonly` 或 `im:chat.members:read` 权限并发布版本后，可自动获取全部群成员姓名（同时反哺私聊）',
    user: '若需在未共群的纯私聊中自动显示飞书用户名，可在开放平台额外开启 `contact:user.base:readonly` 权限',
    chat: '在飞书开放平台开启 `im:chat:readonly`（基础权限）或 `im:chat:read` 权限后，可自动获取真实群名称',
  },
};

/**
 * Telegram 名称解析提供方（优先复用免费事件收割与 `im.chat` 缓存，
 * 仅在未命中时通过官方 `TelegramBot.client` (`@mtcute/core`) 做带安全校验的轻量兜底，避免触发 FLOOD_WAIT）。
 */
const TELEGRAM_NAME_PROVIDER: OfficialNameProvider = {
  async fetchChatName(ctx, chatId, scope) {
    if (scope !== 'group') return undefined;
    const fromGeneric = await probeGenericChatName(ctx, chatId, scope);
    if (fromGeneric) return fromGeneric;
    const client = (ctx.bot as unknown as {
      client?: {
        getChat?: (id: number) => Promise<{ displayName?: string; title?: string; username?: string } | null>;
      };
    } | undefined)?.client;
    if (typeof client?.getChat === 'function' && /^-?[1-9]\d*$/.test(chatId)) {
      const numId = Number(chatId);
      if (Number.isSafeInteger(numId)) {
        const res = await client.getChat(numId);
        const name = sanitizeResolvedName(res?.displayName || res?.title || res?.username, chatId);
        if (name) return name;
      }
    }
    return undefined;
  },
  async fetchUserName(ctx, userId) {
    const fromGeneric = await probeGenericUserName(ctx, userId);
    if (fromGeneric) return fromGeneric;
    const client = (ctx.bot as unknown as {
      client?: {
        getUsers?: (ids: number | number[]) => Promise<Array<{ displayName?: string; username?: string } | null> | { displayName?: string; username?: string } | null>;
      };
    } | undefined)?.client;
    if (typeof client?.getUsers === 'function' && /^[1-9]\d*$/.test(userId)) {
      const numId = Number(userId);
      if (Number.isSafeInteger(numId)) {
        const res = await client.getUsers(numId);
        const u = Array.isArray(res) ? res[0] : res;
        const name = sanitizeResolvedName(u?.displayName || u?.username, userId);
        if (name) return name;
      }
    }
    return undefined;
  },
};

const GENERIC_STANDARD_PROVIDER: OfficialNameProvider = {
  fetchUserName: probeGenericUserName,
  fetchChatName: probeGenericChatName,
};

const BUILTIN_PROVIDERS: Readonly<Record<string, OfficialNameProvider>> = {
  lark: LARK_NAME_PROVIDER,
  feishu: LARK_NAME_PROVIDER,
  telegram: TELEGRAM_NAME_PROVIDER,
  tg: TELEGRAM_NAME_PROVIDER,
  discord: GENERIC_STANDARD_PROVIDER,
  slack: GENERIC_STANDARD_PROVIDER,
  dingtalk: GENERIC_STANDARD_PROVIDER,
  wecom: GENERIC_STANDARD_PROVIDER,
};

/**
 * 多平台名称解析转换口注册表：
 * - `lark` / `feishu`：原生接入 `bot.api.getChat` 与 `bot.internal.contact.user.get`；
 * - `telegram` / `discord` / `slack` / `dingtalk` / `wecom`：预留独立席位并复用标准 `im.members` + 通用探针；
 * - 任意未知新平台自动回退 `GENERIC_STANDARD_PROVIDER`；也可通过 `registerOfficialNameProvider()` 动态扩展。
 */
const PLATFORM_NAME_PROVIDERS: Record<string, OfficialNameProvider> = { ...BUILTIN_PROVIDERS };

/** 注册或覆盖某官方 IM 平台的名称解析转换口（供未来新平台适配器热插拔接入） */
export function registerOfficialNameProvider(platform: string, provider: OfficialNameProvider): void {
  const key = String(platform ?? '').trim().toLowerCase();
  if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return;
  PLATFORM_NAME_PROVIDERS[key] = provider;
}

/** 注销自定义平台名称解析转换口（若是内置平台则恢复默认实现；供扩展卸载与测试清理用） */
export function unregisterOfficialNameProvider(platform: string): void {
  const key = String(platform ?? '').trim().toLowerCase();
  if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return;
  if (Object.prototype.hasOwnProperty.call(BUILTIN_PROVIDERS, key)) {
    PLATFORM_NAME_PROVIDERS[key] = BUILTIN_PROVIDERS[key]!;
  } else {
    delete PLATFORM_NAME_PROVIDERS[key];
  }
}

/** 查询平台对应的名称解析转换口（使用 hasOwnProperty 免疫原型污染） */
export function getOfficialNameProvider(platform: string): OfficialNameProvider {
  const key = String(platform ?? '').trim().toLowerCase();
  if (key && Object.prototype.hasOwnProperty.call(PLATFORM_NAME_PROVIDERS, key)) {
    return PLATFORM_NAME_PROVIDERS[key]!;
  }
  return GENERIC_STANDARD_PROVIDER;
}

interface CachedNameEntry {
  name: string;
  at: number;
  /** 进程内单调写入版本（与 TTL 时间戳 `at` 分离：防早发慢查晚回盖掉后发查询或实时事件） */
  ver?: number;
}

interface PersistedNameCache {
  v: 1;
  users: Record<string, CachedNameEntry>;
  chats: Record<string, CachedNameEntry>;
}

/** 从入站事件里的 mentions.users 与 Satori <at id name> 零成本收割用户姓名（自动跳过机器人自身 ID） */
function harvestMentionsFromEnvelope(env: InboundEnvelope): Array<{ userId: string; name: string }> {
  const out: Array<{ userId: string; name: string }> = [];
  const seen = new Set<string>();
  const selfIds = new Set<string>();
  const rawEv = env.raw as ImMessageEventLike | undefined;

  const satoriRaw = String(env.satoriId ?? '').trim();
  const colonIdx = satoriRaw.indexOf(':');
  if (colonIdx >= 0 && colonIdx + 1 < satoriRaw.length) {
    const sid = satoriRaw.slice(colonIdx + 1).trim();
    if (sid) selfIds.add(sid);
  }
  const evBotSelf = String(rawEv?.bot?.selfId ?? '').trim();
  if (evBotSelf) selfIds.add(evBotSelf);

  const users = rawEv?.message?.mentions?.users;
  if (Array.isArray(users)) {
    for (const u of users) {
      if (!u) continue;
      if (u.self === true) {
        const sid = String(u.id ?? '').trim();
        if (sid) selfIds.add(sid);
      }
    }
  }

  const add = (idRaw: unknown, nameRaw: unknown): void => {
    const id = String(idRaw ?? '').trim();
    if (!id || selfIds.has(id) || seen.has(id)) return;
    const name = sanitizeResolvedName(nameRaw, id);
    if (!name) return;
    seen.add(id);
    out.push({ userId: id, name });
  };

  if (Array.isArray(users)) {
    for (const u of users) {
      if (u && u.self !== true) add(u.id, u.name);
    }
  }
  const visitAt = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) {
      for (const item of node) visitAt(item, depth + 1);
      return;
    }
    const el = node as SatoriElementLike;
    if (String(el.type ?? '').toLowerCase() === 'at') {
      const atType = String(el.attrs?.type ?? '').toLowerCase();
      if (atType !== 'all' && atType !== 'here') {
        add(el.attrs?.id, el.attrs?.name);
      }
    }
    if (Array.isArray(el.children)) {
      for (const child of el.children) visitAt(child, depth + 1);
    }
  };
  visitAt(rawEv?.message?.content, 0);
  return out;
}

async function raceBounded<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  void promise.catch(() => {});
  if (timeoutMs <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 为不接受或忽略 AbortSignal 的底层适配器调用加装硬中止护栏：
 * signal 触发（超时或 dispose）立即 reject，防止 inflight 槽位与 AbortController 永久挂死。
 */
async function callWithSignal<T>(promise: Promise<T> | T, signal: AbortSignal): Promise<T> {
  const p = Promise.resolve(promise);
  void p.catch(() => {});
  if (signal.aborted) {
    throw new Error('aborted');
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new Error('aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function cacheFilenameForAccount(platform: string, satoriId: string): string {
  const colonIdx = satoriId.indexOf(':');
  const rawSelf = colonIdx >= 0 ? satoriId.slice(colonIdx + 1) : satoriId;
  const slug = formatOfficialDataSubdir(platform, rawSelf || 'bot');
  const hash = createHash('sha1').update(`${platform}\0${satoriId}`).digest('hex').slice(0, 8);
  return `im-name-cache-${slug}-${hash}.json`;
}

export function createOfficialNameResolver(opts: OfficialNameResolverOptions): OfficialNameResolver {
  const { platform, satoriId, getIm, getFallbackBot, logger } = opts;
  const dataRoot = resolvePath(opts.dataRoot);
  const stickerDir = opts.stickerDir;
  const resolveTimeoutMs = Math.max(200, opts.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS);
  const fetchTimeoutMs = Math.max(50, opts.fetchTimeoutMs ?? ROSTER_FETCH_TIMEOUT_MS);
  const cacheFile = join(dataRoot, '.qqbot', cacheFilenameForAccount(platform, satoriId));

  const users = new Map<string, CachedNameEntry>();
  const chats = new Map<string, CachedNameEntry>();
  const rosterFetchedAt = new Map<string, number>();
  const truncatedRosterChats = new Set<string>();
  const rosterInflight = new Map<string, Promise<void>>();
  const userInflight = new Map<string, Promise<string | undefined>>();
  const chatInflight = new Map<string, Promise<string | undefined>>();
  const cooldownUntil = new Map<string, number>();
  const hintedPermissions = new Set<string>();
  const activeControllers = new Set<AbortController>();
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let disposed = false;
  let writeSeq = 0;
  const nextWriteVer = (): number => {
    writeSeq += 1;
    return writeSeq;
  };

  const trimMap = (map: Map<string, CachedNameEntry>, max: number): void => {
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      map.delete(oldest);
    }
  };

  // 启动时加载按账号隔离的持久化缓存
  try {
    if (existsSync(cacheFile)) {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as Partial<PersistedNameCache>;
      if (parsed && typeof parsed === 'object') {
        if (parsed.users && typeof parsed.users === 'object') {
          for (const [k, v] of Object.entries(parsed.users)) {
            if (!k || !v || typeof v.name !== 'string') continue;
            const clean = sanitizeResolvedName(v.name, k);
            if (clean) users.set(k, { name: clean, at: Number(v.at) || 0, ver: 0 });
          }
          trimMap(users, MAX_CACHED_USERS);
        }
        if (parsed.chats && typeof parsed.chats === 'object') {
          for (const [k, v] of Object.entries(parsed.chats)) {
            if (!k || !v || typeof v.name !== 'string') continue;
            const clean = sanitizeResolvedName(v.name, k);
            if (clean) chats.set(k, { name: clean, at: Number(v.at) || 0, ver: 0 });
          }
          trimMap(chats, MAX_CACHED_CHATS);
        }
      }
    }
  } catch { /* 损坏缓存忽略，自动重建 */ }

  const flushPersist = (): void => {
    if (!dirty) return;
    try {
      mkdirSync(dirname(cacheFile), { recursive: true });
      const payload: PersistedNameCache = {
        v: 1,
        users: Object.fromEntries([...users.entries()].map(([k, v]) => [k, { name: v.name, at: v.at }])),
        chats: Object.fromEntries([...chats.entries()].map(([k, v]) => [k, { name: v.name, at: v.at }])),
      };
      writeTextAtomic(cacheFile, JSON.stringify(payload));
      dirty = false;
    } catch { /* 落盘失败保持 dirty=true，等待后续写盘或 dispose 重试 */ }
  };

  const schedulePersist = (): void => {
    dirty = true;
    if (disposed || persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = undefined;
      flushPersist();
    }, PERSIST_DEBOUNCE_MS);
    persistTimer.unref?.();
  };

  const rememberUserName = (userId: string, rawName: string, queryVer?: number): void => {
    if (disposed) return;
    const uid = String(userId ?? '').trim();
    const clean = sanitizeResolvedName(rawName, uid);
    if (!uid || !clean) return;
    const prev = users.get(uid);
    // 用独立单调版本 `ver` 而非完成时刻 `at` 判新旧：既防早发慢查覆盖期间实时事件，也允许后发查询更新先发慢查结果
    const ver = queryVer ?? nextWriteVer();
    if (queryVer !== undefined && prev && (prev.ver ?? 0) >= queryVer) return;
    const changed = !prev || prev.name !== clean;
    users.delete(uid);
    users.set(uid, { name: clean, at: Date.now(), ver });
    trimMap(users, MAX_CACHED_USERS);
    if (changed) schedulePersist();
  };

  const rememberChatName = (chatId: string, rawName: string, queryVer?: number): void => {
    if (disposed) return;
    const cid = String(chatId ?? '').trim();
    const clean = sanitizeResolvedName(rawName, cid);
    if (!cid || !clean) return;
    const prev = chats.get(cid);
    const ver = queryVer ?? nextWriteVer();
    if (queryVer !== undefined && prev && (prev.ver ?? 0) >= queryVer) return;
    const changed = !prev || prev.name !== clean;
    chats.delete(cid);
    chats.set(cid, { name: clean, at: Date.now(), ver });
    trimMap(chats, MAX_CACHED_CHATS);
    if (changed) schedulePersist();
  };

  const lookupUserName = (userId: string): string | undefined => {
    const uid = String(userId ?? '').trim();
    if (!uid) return undefined;
    const mem = users.get(uid);
    if (mem) {
      // 刷新 LRU 热度，保护高频活跃用户不被冷门大群成员挤出
      users.delete(uid);
      users.set(uid, mem);
      return mem.name;
    }
    // 只读兼容历史已积累的 group-members.jsonl（按自定义 stickerDir 读；记 at: 0 使本条秒命中且后台自动刷新）
    const fromLedger = sanitizeResolvedName(c2cNameFromStickerDir(stickerDir, uid), uid);
    if (fromLedger) {
      users.set(uid, { name: fromLedger, at: 0 });
      trimMap(users, MAX_CACHED_USERS);
      return fromLedger;
    }
    return undefined;
  };

  const lookupChatName = (chatId: string): string | undefined => {
    const cid = String(chatId ?? '').trim();
    if (!cid) return undefined;
    const mem = chats.get(cid);
    if (!mem) return undefined;
    chats.delete(cid);
    chats.set(cid, mem);
    return mem.name;
  };

  const setCooldown = (key: string, waitMs: number): void => {
    const now = Date.now();
    if (cooldownUntil.size >= MAX_COOLDOWN_ENTRIES) {
      for (const [k, exp] of cooldownUntil) {
        if (exp <= now) cooldownUntil.delete(k);
      }
      while (cooldownUntil.size >= MAX_COOLDOWN_ENTRIES) {
        const oldest = cooldownUntil.keys().next().value;
        if (!oldest) break;
        cooldownUntil.delete(oldest);
      }
    }
    cooldownUntil.delete(key);
    cooldownUntil.set(key, now + waitMs);
  };

  const inCooldown = (key: string): boolean => {
    const exp = cooldownUntil.get(key);
    if (exp === undefined) return false;
    if (exp <= Date.now()) {
      cooldownUntil.delete(key);
      return false;
    }
    return true;
  };

  const noteError = (
    kind: 'members' | 'user' | 'chat',
    appPermKey: string,
    resourceKey: string,
    err: unknown,
  ): void => {
    if (disposed) return;
    const cls = classifyNameError(err);
    if (cls === 'app-permission') {
      setCooldown(appPermKey, PERMISSION_ERROR_COOLDOWN_MS);
      if (!hintedPermissions.has(kind)) {
        hintedPermissions.add(kind);
        const hint = getOfficialNameProvider(platform).permissionHint?.[kind];
        logger.info?.(
          `[im-bridge][name] ${satoriId} 暂无法通过 ${kind} 接口获取名称（已静默冷却 30 分钟）${hint ? `：${hint}` : ''}`,
        );
      }
      return;
    }
    if (cls === 'resource-denied') {
      setCooldown(resourceKey, PERMISSION_ERROR_COOLDOWN_MS);
      logger.debug?.(`[im-bridge][name] ${kind} 单资源无权限(${resourceKey}): ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    setCooldown(resourceKey, TRANSIENT_ERROR_COOLDOWN_MS);
    logger.debug?.(`[im-bridge][name] ${kind} 查询失败(${resourceKey}): ${err instanceof Error ? err.message : String(err)}`);
  };

  const resolveBotForChat = (
    im: ImServiceLike | undefined,
    chatKey: string,
    eventBot?: ImCoreBotLike,
  ): ImCoreBotLike | undefined => {
    try {
      if (typeof im?.bot === 'function') {
        const b = im.bot(chatKey);
        if (b) return b;
      }
    } catch { /* bot 未挂载或未就绪 */ }
    return eventBot ?? getFallbackBot?.();
  };

  const makeScopedAbort = (timeoutMs: number): { ac: AbortController; cleanup: () => void } => {
    const ac = new AbortController();
    activeControllers.add(ac);
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    return {
      ac,
      cleanup: () => {
        clearTimeout(timer);
        activeControllers.delete(ac);
      },
    };
  };

  /** 拉取群成员列表（全平台统一入口：优先 `ctx.im.members(chatKey)`，兜底 `bot.members(chatRef)`） */
  const fetchGroupRoster = (
    chatKey: string,
    chatId: string,
    missingUserId?: string,
    eventBot?: ImCoreBotLike,
  ): Promise<void> => {
    if (disposed || !chatKey || !chatId) return Promise.resolve();
    const permKey = `members:${satoriId}`;
    const chatCooldownKey = `members:${chatKey}`;
    if (inCooldown(permKey) || inCooldown(chatCooldownKey)) return Promise.resolve();

    const lastAt = rosterFetchedAt.get(chatKey) ?? 0;
    const age = Date.now() - lastAt;
    // 10 分钟内常规不重拉；非超大群有新入群未知用户时允许至少间隔 60 秒补拉一次；
    // 超过 300 人的超大群已被截断时遵从完整 10 分钟冷却，避免每 60 秒反复翻前 3 页
    if (lastAt > 0) {
      if ((!missingUserId || truncatedRosterChats.has(chatKey)) && age < ROSTER_REFRESH_COOLDOWN_MS) {
        return Promise.resolve();
      }
      if (missingUserId && age < ROSTER_NEW_MEMBER_MIN_GAP_MS) {
        return Promise.resolve();
      }
    }

    const existing = rosterInflight.get(chatKey);
    if (existing) return existing;

    let task!: Promise<void>;
    task = (async () => {
      let cleanup: (() => void) | undefined;
      try {
        await Promise.resolve();
        if (disposed) return;
        const im = getIm();
        const bot = resolveBotForChat(im, chatKey, eventBot);
        const hasImMembers = typeof im?.members === 'function';
        const hasBotMembers = typeof bot?.members === 'function';
        if (!hasImMembers && !hasBotMembers) {
          // 仅在 im 服务已挂载仍无 members 能力时才做应用级 30m 冷却；服务尚未就绪时直接放行供后续重试
          if (im) setCooldown(permKey, PERMISSION_ERROR_COOLDOWN_MS);
          return;
        }

        const queryVer = nextWriteVer();
        const scoped = makeScopedAbort(fetchTimeoutMs);
        cleanup = scoped.cleanup;
        const { ac } = scoped;
        let cursor: string | undefined;
        let total = 0;
        let truncated = false;
        let completed = false;
        for (let pageIdx = 0; pageIdx < MAX_ROSTER_PAGES; pageIdx += 1) {
          if (disposed || ac.signal.aborted) break;
          const rawPromise = hasImMembers
            ? im!.members!(chatKey, cursor, ROSTER_PAGE_SIZE, ac.signal)
            : bot!.members!({ id: chatId, type: 'group' }, cursor, ROSTER_PAGE_SIZE);
          const page = await callWithSignal(rawPromise, ac.signal);
          if (disposed || ac.signal.aborted) break;
          const list = Array.isArray(page?.data) ? page.data : [];
          for (const u of list) {
            if (!u || !u.id || u.self === true) continue;
            const nm = sanitizeResolvedName(u.name, u.id);
            if (nm) {
              rememberUserName(u.id, nm, queryVer);
              total += 1;
            }
          }
          if (!page?.next || list.length === 0) {
            completed = true;
            break;
          }
          if (pageIdx === MAX_ROSTER_PAGES - 1) {
            truncated = true;
            completed = true;
          }
          cursor = page.next;
        }
        if (disposed || ac.signal.aborted) return;
        if (completed) {
          rosterFetchedAt.set(chatKey, Date.now());
          if (truncated) truncatedRosterChats.add(chatKey);
          else truncatedRosterChats.delete(chatKey);
          if (total > 0) {
            logger.debug?.(`[im-bridge][name] 已同步群成员名称 ${chatKey}: ${total} 人${truncated ? '（已达分页上限）' : ''}`);
          }
        }
      } catch (err) {
        noteError('members', permKey, chatCooldownKey, err);
      } finally {
        cleanup?.();
        if (rosterInflight.get(chatKey) === task) rosterInflight.delete(chatKey);
      }
    })();

    rosterInflight.set(chatKey, task);
    return task;
  };

  /** 查单个用户名称（经平台转换口 `fetchUserName`） */
  const fetchSingleUserName = (
    chatKey: string,
    chatId: string,
    scope: 'group' | 'c2c',
    userId: string,
    eventBot?: ImCoreBotLike,
  ): Promise<string | undefined> => {
    if (disposed || !userId) return Promise.resolve(undefined);
    const permKey = `user:${satoriId}`;
    const itemKey = `user:${satoriId}:${userId}`;
    if (inCooldown(permKey) || inCooldown(itemKey)) return Promise.resolve(undefined);

    const existing = userInflight.get(userId);
    if (existing) return existing;

    let task!: Promise<string | undefined>;
    task = (async (): Promise<string | undefined> => {
      let cleanup: (() => void) | undefined;
      try {
        await Promise.resolve();
        if (disposed) return undefined;
        const provider = getOfficialNameProvider(platform);
        if (typeof provider.fetchUserName !== 'function') return undefined;
        const im = getIm();
        const bot = resolveBotForChat(im, chatKey, eventBot);
        const isBuiltinProvider = provider === LARK_NAME_PROVIDER || provider === GENERIC_STANDARD_PROVIDER;
        if (!im && !bot && isBuiltinProvider) return undefined;
        const queryVer = nextWriteVer();
        const scoped = makeScopedAbort(fetchTimeoutMs);
        cleanup = scoped.cleanup;
        const { ac } = scoped;
        const name = await callWithSignal(
          provider.fetchUserName(
            { platform, satoriId, chatKey, chatId, scope, im, bot, signal: ac.signal, logger },
            userId,
          ),
          ac.signal,
        );
        if (disposed || ac.signal.aborted) return undefined;
        const clean = sanitizeResolvedName(name, userId);
        if (clean) {
          rememberUserName(userId, clean, queryVer);
          return clean;
        }
        // 仅在查询后端实际就绪（或自定义 provider 主动返回空）时记录未命中冷却
        if (im || bot || !isBuiltinProvider) {
          setCooldown(itemKey, TRANSIENT_ERROR_COOLDOWN_MS);
        }
        return undefined;
      } catch (err) {
        noteError('user', permKey, itemKey, err);
        return undefined;
      } finally {
        cleanup?.();
        if (userInflight.get(userId) === task) userInflight.delete(userId);
      }
    })();

    userInflight.set(userId, task);
    return task;
  };

  /** 查聊天/群名（经 `im.chat(chatKey)` 与平台转换口 `fetchChatName`） */
  const fetchSingleChatName = (
    chatKey: string,
    chatId: string,
    scope: 'group' | 'c2c',
    eventBot?: ImCoreBotLike,
  ): Promise<string | undefined> => {
    if (disposed || scope !== 'group' || !chatId) return Promise.resolve(undefined);
    const cached = chats.get(chatId);
    if (cached && Date.now() - cached.at < CHAT_NAME_TTL_MS) {
      return Promise.resolve(cached.name);
    }
    const permKey = `chat:${satoriId}`;
    const itemKey = `chat:${chatKey}`;
    if (inCooldown(permKey) || inCooldown(itemKey)) return Promise.resolve(cached?.name);

    const existing = chatInflight.get(chatId);
    if (existing) return existing;

    let task!: Promise<string | undefined>;
    task = (async (): Promise<string | undefined> => {
      let cleanup: (() => void) | undefined;
      try {
        await Promise.resolve();
        if (disposed) return cached?.name;
        const provider = getOfficialNameProvider(platform);
        const im = getIm();
        const bot = resolveBotForChat(im, chatKey, eventBot);
        const isBuiltinProvider = provider === LARK_NAME_PROVIDER || provider === GENERIC_STANDARD_PROVIDER;
        if (!im && !bot && isBuiltinProvider) return cached?.name;
        const queryVer = nextWriteVer();
        const scoped = makeScopedAbort(fetchTimeoutMs);
        cleanup = scoped.cleanup;
        const { ac } = scoped;
        const fn = provider.fetchChatName ?? probeGenericChatName;
        const name = await callWithSignal(
          fn(
            { platform, satoriId, chatKey, chatId, scope, im, bot, signal: ac.signal, logger },
            chatId,
            scope,
          ),
          ac.signal,
        );
        if (disposed || ac.signal.aborted) return cached?.name;
        const clean = sanitizeResolvedName(name, chatId);
        if (clean) {
          rememberChatName(chatId, clean, queryVer);
          return clean;
        }
        if (im || bot || !isBuiltinProvider) {
          setCooldown(itemKey, TRANSIENT_ERROR_COOLDOWN_MS);
        }
        return cached?.name;
      } catch (err) {
        noteError('chat', permKey, itemKey, err);
        return cached?.name;
      } finally {
        cleanup?.();
        if (chatInflight.get(chatId) === task) chatInflight.delete(chatId);
      }
    })();

    chatInflight.set(chatId, task);
    return task;
  };

  const enrichEnvelope = async (env: InboundEnvelope): Promise<InboundEnvelope> => {
    if (disposed) return env;
    const isThread = env.isThread === true || env.platformRef.isThread === true;
    const parentChatKey = isThread ? (env.parentChatKey || env.platformRef.parentChatKey) : undefined;
    const parentPeerId = isThread ? (env.parentPeerId || env.platformRef.parentPeerId) : undefined;
    // 话题线程（如飞书 omt_xxx / TG Topic）拉成员与群名必须使用父群坐标（oc_xxx），否则平台接口报错
    const chatKey = parentChatKey || env.platformRef.chatKey;
    const chatId = parentPeerId || env.peerId;
    const gid = env.scope === 'group' ? chatId : undefined;
    const eventBot = (env.raw as ImMessageEventLike | undefined)?.bot;
    const provider = getOfficialNameProvider(env.platform || platform);

    // 1. 免费收割：事件自带 senderName / chatName / parentChatName / quote.senderName / @mentions / 平台自定义收割
    const initSenderName = sanitizeResolvedName(env.senderName, env.senderId);
    if (initSenderName && env.senderId) rememberUserName(env.senderId, initSenderName);

    const initParentName = isThread && parentPeerId
      ? sanitizeResolvedName(env.platformRef.parentChatName, parentPeerId)
      : undefined;
    if (initParentName && parentPeerId) rememberChatName(parentPeerId, initParentName);

    const initChatName = sanitizeResolvedName(env.platformRef.chatName, env.peerId);
    if (initChatName && !isThread && gid) rememberChatName(chatId, initChatName);

    const initQuoteName = env.quote?.senderId
      ? sanitizeResolvedName(env.quote.senderName, env.quote.senderId)
      : undefined;
    if (initQuoteName && env.quote?.senderId) rememberUserName(env.quote.senderId, initQuoteName);

    for (const pair of harvestMentionsFromEnvelope(env)) {
      rememberUserName(pair.userId, pair.name);
    }
    if (typeof provider.harvestFromEnvelope === 'function') {
      try {
        for (const pair of provider.harvestFromEnvelope(env) ?? []) {
          rememberUserName(pair.userId, pair.name);
        }
      } catch { /* ignore */ }
    }

    // 2. 先查本地缓存（含按账号持久化缓存与只读历史台账兜底）
    let senderName = initSenderName ?? (env.senderId ? lookupUserName(env.senderId) : undefined);
    let chatName = isThread
      ? (initParentName ?? (gid ? lookupChatName(chatId) : undefined))
      : (initChatName ?? (gid ? lookupChatName(chatId) : undefined));
    let quoteSenderName = initQuoteName ?? (env.quote?.senderId ? lookupUserName(env.quote.senderId) : undefined);

    const now = Date.now();
    const senderEntry = env.senderId ? users.get(env.senderId) : undefined;
    // at === 0 表示仅来自只读历史台账 group-members.jsonl 的陈旧兜底，从未在本进程校验过最新真名
    const senderFromLegacyLedger = Boolean(!initSenderName && senderEntry && senderEntry.at === 0);
    const senderStale = Boolean(senderEntry && now - senderEntry.at > USER_NAME_TTL_MS);
    const chatEntry = gid ? chats.get(chatId) : undefined;
    const chatStale = Boolean(chatEntry && now - chatEntry.at > CHAT_NAME_TTL_MS);

    const missingSenderName = Boolean(env.senderId && !senderName);
    const missingQuoteName = Boolean(env.quote?.senderId && !quoteSenderName);

    // 全程共享单一 resolveTimeoutMs 阻塞预算（绝不叠加成 2x 等待）
    const deadline = Date.now() + resolveTimeoutMs;

    // 3. 按需触发远端解析（有界等待，超时后后台继续落缓存不阻断入站）
    const tasks: Array<Promise<unknown>> = [];

    if (gid && (missingSenderName || missingQuoteName || senderFromLegacyLedger)) {
      tasks.push(fetchGroupRoster(chatKey, chatId, missingSenderName || senderFromLegacyLedger ? env.senderId : env.quote?.senderId, eventBot));
    } else if (gid && senderStale) {
      void fetchGroupRoster(chatKey, chatId, undefined, eventBot);
    } else if (!gid && env.senderId && senderFromLegacyLedger) {
      // 首次从历史台账兜底读到旧名（如改名前的「用户902792」），在有限预算内刷新一次最新真名
      tasks.push(fetchSingleUserName(chatKey, chatId, 'c2c', env.senderId, eventBot));
    } else if (!gid && env.senderId && senderName && senderStale) {
      // 私聊缓存过期后后台静默刷新，绝不阻塞本条消息
      void fetchSingleUserName(chatKey, chatId, 'c2c', env.senderId, eventBot);
    }

    if (gid && !chatName) {
      tasks.push(fetchSingleChatName(chatKey, chatId, 'group', eventBot));
    } else if (gid && chatName && chatStale) {
      // 群名缓存过期后后台静默刷新
      void fetchSingleChatName(chatKey, chatId, 'group', eventBot);
    }

    if (tasks.length > 0) {
      await raceBounded(Promise.allSettled(tasks), Math.max(0, deadline - Date.now()));
      if (disposed) return env;
      if ((!senderName || senderFromLegacyLedger) && env.senderId) {
        senderName = lookupUserName(env.senderId) ?? senderName;
      }
      if (!chatName && gid) chatName = lookupChatName(chatId);
      if (!quoteSenderName && env.quote?.senderId) quoteSenderName = lookupUserName(env.quote.senderId);
    }

    // 4. 若仍未拿到发送者名或被引用者名（如纯私聊从未进过群、或群成员接口无权限），再走单用户平台转换口
    const singleTasks: Array<Promise<unknown>> = [];
    if (env.senderId && !senderName) {
      singleTasks.push(fetchSingleUserName(chatKey, chatId, env.scope, env.senderId, eventBot));
    }
    if (env.quote?.senderId && !quoteSenderName && env.quote.senderId !== env.senderId) {
      singleTasks.push(fetchSingleUserName(chatKey, chatId, env.scope, env.quote.senderId, eventBot));
    }
    if (singleTasks.length > 0) {
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await raceBounded(Promise.allSettled(singleTasks), remaining);
        if (disposed) return env;
        if (!senderName && env.senderId) senderName = lookupUserName(env.senderId);
        if (!quoteSenderName && env.quote?.senderId) quoteSenderName = lookupUserName(env.quote.senderId);
      } else {
        // 阻塞预算耗尽：后台继续拉取落缓存，供下条消息秒命中
        void Promise.allSettled(singleTasks);
      }
    }

    const needUpdateSender = Boolean(senderName && senderName !== env.senderName);
    const needUpdateChat = Boolean(!isThread && chatName && chatName !== env.platformRef.chatName);
    const needUpdateParentChat = Boolean(isThread && chatName && chatName !== env.platformRef.parentChatName);
    const needUpdateQuote = Boolean(env.quote && quoteSenderName && quoteSenderName !== env.quote.senderName);

    if (!needUpdateSender && !needUpdateChat && !needUpdateParentChat && !needUpdateQuote) return env;

    return {
      ...env,
      ...(needUpdateSender ? { senderName } : {}),
      ...(needUpdateChat || needUpdateParentChat
        ? {
            platformRef: {
              ...env.platformRef,
              ...(needUpdateChat ? { chatName } : {}),
              ...(needUpdateParentChat ? { parentChatName: chatName } : {}),
            },
          }
        : {}),
      ...(needUpdateQuote && env.quote ? { quote: { ...env.quote, senderName: quoteSenderName } } : {}),
    };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    for (const ac of activeControllers) {
      try { ac.abort(); } catch { /* ignore */ }
    }
    activeControllers.clear();
    flushPersist();
  };

  return {
    enrichEnvelope,
    lookupUserName,
    lookupChatName,
    rememberUserName,
    rememberChatName,
    dispose,
  };
}
