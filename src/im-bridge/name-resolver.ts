/**
 * 官方 IM 统一名称解析转换口（多平台表驱动 · 零硬依赖）：
 *
 * 解决飞书等平台入站事件仅带 `open_id`（不带发送者昵称与群名），同时为未来接入
 * Telegram / Discord / Slack / 钉钉 / 企业微信等任意官方连接器预留统一扩展席位：
 *
 * 解析优先级（从零成本到平台接口，全链路有界等待 + 单飞去重 + 分级冷却 + 持久化缓存）：
 *   1. 事件自带：`env.senderName` / `env.platformRef.chatName` / `env.quote.senderName`；
 *   2. 零成本收割：每次入站自动从 `@mentions`（含 `mentions.users` 与 `<at id name>`）免费收割 `userId → name`；
 *   3. 实例隔离持久化缓存：`<dataRoot>/.qqbot/im-name-cache.json` + 既有 `group-members.jsonl`（跨群与私聊互通，重启秒命中）；
 *   4. DSH 官方跨平台标准接口：`ctx.im.members(chatKey)`（飞书/TG/Discord/Slack 等只要适配器实现 `members()` 即零配置全通用），
 *      一次拉取整群成员并反哺 `group-members.jsonl` 与私聊查询；
 *   5. 平台可插拔转换口（`PLATFORM_NAME_PROVIDERS` / `registerOfficialNameProvider`）：
 *      - `lark` / `feishu`：`bot.api.getChat(chatId)` 取真实群名（仅需默认 `im:chat:read`）；
 *        `bot.internal.contact.user.get(openId)` 作纯私聊/无群权限时的通讯录兜底（无权限自动 30 分钟冷却，绝不刷屏）；
 *      - `telegram` / `discord` / `slack` / `dingtalk` / `wecom` / 未知新平台：
 *        自动走标准 `im.chat(chatKey)` + `bot.getUser / getGuildMember / getChat / getChannel / getGuild` 鸭子类型探针，
 *        后续接入新适配器只需按需在 `PLATFORM_NAME_PROVIDERS` 补声明或调用 `registerOfficialNameProvider()`。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { c2cNameOf } from '../features/c2c-name.js';
import { appendGroupMember } from '../features/chat-ledger.js';
import { writeTextAtomic } from '../shared/debounced-json.js';
import { cleanInboundText } from '../shared/mention-clean.js';
import type { Logger } from '../types.js';
import type {
  ImCoreBotLike,
  ImMessageEventLike,
  ImServiceLike,
  InboundEnvelope,
  SatoriElementLike,
} from './types.js';

const NAME_CACHE_FILE = 'im-name-cache.json';
const MAX_CACHED_USERS = 2000;
const MAX_CACHED_CHATS = 500;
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
}

export interface OfficialNameResolver {
  /** 充实入站信封的 senderName、platformRef.chatName 与 quote.senderName，并免费收割 @mentions 名单 */
  enrichEnvelope(env: InboundEnvelope): Promise<InboundEnvelope>;
  /** 同步查本地缓存的用户名（不发起网络请求） */
  lookupUserName(userId: string): string | undefined;
  /** 同步查本地缓存的聊天/群名（不发起网络请求） */
  lookupChatName(chatId: string): string | undefined;
  /** 手动写入/更新用户显示名（供外部命令或测试使用） */
  rememberUserName(userId: string, name: string, gid?: string): void;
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

function isPermissionOrUnavailableError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err ?? '').toLowerCase();
  const code = (err as { code?: unknown; status?: unknown } | undefined)?.code
    ?? (err as { status?: unknown } | undefined)?.status;
  if (code === 403 || code === 99991672 || code === 99991668 || code === 99991663 || code === 230027) {
    return true;
  }
  return (
    msg.includes('permission')
    || msg.includes('forbidden')
    || msg.includes('99991672')
    || msg.includes('99991668')
    || msg.includes('scope')
    || msg.includes('unavailable')
    || msg.includes('cannot list the members')
    || msg.includes('access denied')
    || msg.includes('not authorized')
  );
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
      getChat?: (id: string, query?: unknown, signal?: AbortSignal) => Promise<{ name?: string }>;
    } | undefined;
    if (typeof api?.getChat === 'function') {
      const res = await api.getChat(chatId, undefined, ctx.signal);
      const name = sanitizeResolvedName(res?.name, chatId);
      if (name) return name;
    }
    return probeGenericChatName(ctx, chatId, scope);
  },
  async fetchUserName(ctx, userId) {
    // 飞书开放平台 GET /contact/v3/users/{user_id}?user_id_type=open_id（需 contact:user.base:readonly）
    const internal = ctx.bot?.internal as {
      contact?: {
        user?: {
          get?: (id: string, query?: Record<string, unknown>) => Promise<{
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
      const u = res?.data?.user ?? res?.user;
      const name = sanitizeResolvedName(u?.name || u?.nickname || u?.en_name, userId);
      if (name) return name;
    }
    return probeGenericUserName(ctx, userId);
  },
  permissionHint: {
    members: '在飞书开放平台开启 `im:chat:readonly` 或 `im:chat.members:read` 权限并发布版本后，可自动获取全部群成员姓名（同时反哺私聊）',
    user: '若需在未共群的纯私聊中自动显示飞书用户名，可在开放平台额外开启 `contact:user.base:readonly` 权限',
    chat: '在飞书开放平台开启 `im:chat:read` 权限后，可自动获取真实群名称',
  },
};

const GENERIC_STANDARD_PROVIDER: OfficialNameProvider = {
  fetchUserName: probeGenericUserName,
  fetchChatName: probeGenericChatName,
};

/**
 * 多平台名称解析转换口注册表：
 * - `lark` / `feishu`：原生接入 `bot.api.getChat` 与 `bot.internal.contact.user.get`；
 * - `telegram` / `discord` / `slack` / `dingtalk` / `wecom`：预留独立席位并复用标准 `im.members` + 通用探针；
 * - 任意未知新平台自动回退 `GENERIC_STANDARD_PROVIDER`；也可通过 `registerOfficialNameProvider()` 动态扩展。
 */
const PLATFORM_NAME_PROVIDERS: Record<string, OfficialNameProvider> = {
  lark: LARK_NAME_PROVIDER,
  feishu: LARK_NAME_PROVIDER,
  telegram: GENERIC_STANDARD_PROVIDER,
  discord: GENERIC_STANDARD_PROVIDER,
  slack: GENERIC_STANDARD_PROVIDER,
  dingtalk: GENERIC_STANDARD_PROVIDER,
  wecom: GENERIC_STANDARD_PROVIDER,
};

/** 注册或覆盖某官方 IM 平台的名称解析转换口（供未来新平台适配器热插拔接入） */
export function registerOfficialNameProvider(platform: string, provider: OfficialNameProvider): void {
  const key = String(platform ?? '').trim().toLowerCase();
  if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return;
  PLATFORM_NAME_PROVIDERS[key] = provider;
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
}

interface PersistedNameCache {
  v: 1;
  users: Record<string, CachedNameEntry>;
  chats: Record<string, CachedNameEntry>;
}

/** 从入站事件里的 mentions.users 与 Satori <at id name> 零成本收割用户姓名 */
function harvestMentionsFromEnvelope(env: InboundEnvelope): Array<{ userId: string; name: string }> {
  const out: Array<{ userId: string; name: string }> = [];
  const seen = new Set<string>();
  const add = (idRaw: unknown, nameRaw: unknown): void => {
    const id = String(idRaw ?? '').trim();
    const name = sanitizeResolvedName(nameRaw, id);
    if (!id || !name || seen.has(id)) return;
    seen.add(id);
    out.push({ userId: id, name });
  };

  const rawEv = env.raw as ImMessageEventLike | undefined;
  const users = rawEv?.message?.mentions?.users;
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

export function createOfficialNameResolver(opts: OfficialNameResolverOptions): OfficialNameResolver {
  const { platform, satoriId, getIm, getFallbackBot, logger } = opts;
  const dataRoot = resolvePath(opts.dataRoot);
  const stickerDir = opts.stickerDir;
  const resolveTimeoutMs = Math.max(200, opts.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS);
  const cacheFile = join(dataRoot, '.qqbot', NAME_CACHE_FILE);

  const users = new Map<string, CachedNameEntry>();
  const chats = new Map<string, CachedNameEntry>();
  const rosterFetchedAt = new Map<string, number>();
  const rosterInflight = new Map<string, Promise<void>>();
  const userInflight = new Map<string, Promise<string | undefined>>();
  const chatInflight = new Map<string, Promise<string | undefined>>();
  const cooldownUntil = new Map<string, number>();
  const hintedPermissions = new Set<string>();
  const activeControllers = new Set<AbortController>();
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let disposed = false;

  // 启动时加载实例隔离持久化缓存
  try {
    if (existsSync(cacheFile)) {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as Partial<PersistedNameCache>;
      if (parsed && typeof parsed === 'object') {
        if (parsed.users && typeof parsed.users === 'object') {
          for (const [k, v] of Object.entries(parsed.users)) {
            if (!k || !v || typeof v.name !== 'string') continue;
            const clean = sanitizeResolvedName(v.name, k);
            if (clean) users.set(k, { name: clean, at: Number(v.at) || 0 });
          }
        }
        if (parsed.chats && typeof parsed.chats === 'object') {
          for (const [k, v] of Object.entries(parsed.chats)) {
            if (!k || !v || typeof v.name !== 'string') continue;
            const clean = sanitizeResolvedName(v.name, k);
            if (clean) chats.set(k, { name: clean, at: Number(v.at) || 0 });
          }
        }
      }
    }
  } catch { /* 损坏缓存忽略，自动重建 */ }

  const trimMap = (map: Map<string, CachedNameEntry>, max: number): void => {
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      map.delete(oldest);
    }
  };

  const flushPersist = (): void => {
    if (!dirty) return;
    dirty = false;
    try {
      mkdirSync(dirname(cacheFile), { recursive: true });
      const payload: PersistedNameCache = {
        v: 1,
        users: Object.fromEntries(users.entries()),
        chats: Object.fromEntries(chats.entries()),
      };
      writeTextAtomic(cacheFile, JSON.stringify(payload));
    } catch { /* 落盘失败不影响入站主链 */ }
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

  const rememberUserName = (userId: string, rawName: string, gid?: string): void => {
    const uid = String(userId ?? '').trim();
    const clean = sanitizeResolvedName(rawName, uid);
    if (!uid || !clean) return;
    const prev = users.get(uid);
    const changed = !prev || prev.name !== clean;
    users.delete(uid);
    users.set(uid, { name: clean, at: Date.now() });
    trimMap(users, MAX_CACHED_USERS);
    if (changed) {
      schedulePersist();
      // 同步反哺本实例群成员台账（仅新增/改名时追加一次，避免重复膨胀）
      if (gid && stickerDir) {
        try {
          appendGroupMember(stickerDir, { ts: Date.now(), gid, mid: uid, name: clean });
        } catch { /* ignore */ }
      }
    }
  };

  const rememberChatName = (chatId: string, rawName: string): void => {
    const cid = String(chatId ?? '').trim();
    const clean = sanitizeResolvedName(rawName, cid);
    if (!cid || !clean) return;
    const prev = chats.get(cid);
    const changed = !prev || prev.name !== clean;
    chats.delete(cid);
    chats.set(cid, { name: clean, at: Date.now() });
    trimMap(chats, MAX_CACHED_CHATS);
    if (changed) schedulePersist();
  };

  const lookupUserName = (userId: string): string | undefined => {
    const uid = String(userId ?? '').trim();
    if (!uid) return undefined;
    const mem = users.get(uid);
    if (mem) return mem.name;
    // 兼容历史已积累的 group-members.jsonl（例如升级前已有成员台账）
    const fromLedger = sanitizeResolvedName(c2cNameOf(dataRoot, uid), uid);
    if (fromLedger) {
      users.set(uid, { name: fromLedger, at: Date.now() });
      trimMap(users, MAX_CACHED_USERS);
      return fromLedger;
    }
    return undefined;
  };

  const lookupChatName = (chatId: string): string | undefined => {
    const cid = String(chatId ?? '').trim();
    if (!cid) return undefined;
    return chats.get(cid)?.name;
  };

  const inCooldown = (key: string): boolean => (cooldownUntil.get(key) ?? 0) > Date.now();

  const noteError = (kind: 'members' | 'user' | 'chat', scopeKey: string, err: unknown): void => {
    const isPerm = isPermissionOrUnavailableError(err);
    const waitMs = isPerm ? PERMISSION_ERROR_COOLDOWN_MS : TRANSIENT_ERROR_COOLDOWN_MS;
    cooldownUntil.set(scopeKey, Date.now() + waitMs);
    if (isPerm && !hintedPermissions.has(kind)) {
      hintedPermissions.add(kind);
      const hint = getOfficialNameProvider(platform).permissionHint?.[kind];
      logger.info?.(
        `[im-bridge][name] ${satoriId} 暂无法通过 ${kind} 接口获取名称（已静默冷却 30 分钟）${hint ? `：${hint}` : ''}`,
      );
    } else {
      logger.debug?.(`[im-bridge][name] ${kind} 查询失败(${scopeKey}): ${err instanceof Error ? err.message : String(err)}`);
    }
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
    // 10 分钟内常规不重拉；若有新入群未知用户，允许至少间隔 60 秒补拉一次
    if (lastAt > 0) {
      if (!missingUserId && age < ROSTER_REFRESH_COOLDOWN_MS) return Promise.resolve();
      if (missingUserId && age < ROSTER_NEW_MEMBER_MIN_GAP_MS) return Promise.resolve();
    }

    const existing = rosterInflight.get(chatKey);
    if (existing) return existing;

    let task!: Promise<void>;
    task = (async () => {
      await Promise.resolve();
      if (disposed) return;
      const im = getIm();
      const bot = resolveBotForChat(im, chatKey, eventBot);
      const hasImMembers = typeof im?.members === 'function';
      const hasBotMembers = typeof bot?.members === 'function';
      if (!hasImMembers && !hasBotMembers) {
        cooldownUntil.set(permKey, Date.now() + PERMISSION_ERROR_COOLDOWN_MS);
        return;
      }

      const { ac, cleanup } = makeScopedAbort(ROSTER_FETCH_TIMEOUT_MS);
      try {
        let cursor: string | undefined;
        let total = 0;
        for (let pageIdx = 0; pageIdx < MAX_ROSTER_PAGES; pageIdx += 1) {
          if (disposed || ac.signal.aborted) break;
          const page = hasImMembers
            ? await im!.members!(chatKey, cursor, ROSTER_PAGE_SIZE, ac.signal)
            : await bot!.members!({ id: chatId, type: 'group' }, cursor, ROSTER_PAGE_SIZE);
          const list = Array.isArray(page?.data) ? page.data : [];
          for (const u of list) {
            if (!u || !u.id || u.self === true) continue;
            const nm = sanitizeResolvedName(u.name, u.id);
            if (nm) {
              rememberUserName(u.id, nm, chatId);
              total += 1;
            }
          }
          if (!page?.next || list.length === 0) break;
          cursor = page.next;
        }
        rosterFetchedAt.set(chatKey, Date.now());
        if (total > 0) {
          logger.debug?.(`[im-bridge][name] 已同步群成员名称 ${chatKey}: ${total} 人`);
        }
      } catch (err) {
        noteError('members', isPermissionOrUnavailableError(err) ? permKey : chatCooldownKey, err);
      } finally {
        cleanup();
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
      await Promise.resolve();
      if (disposed) return undefined;
      const provider = getOfficialNameProvider(platform);
      if (typeof provider.fetchUserName !== 'function') return undefined;
      const im = getIm();
      const bot = resolveBotForChat(im, chatKey, eventBot);
      const { ac, cleanup } = makeScopedAbort(ROSTER_FETCH_TIMEOUT_MS);
      try {
        const name = await provider.fetchUserName(
          { platform, satoriId, chatKey, chatId, scope, im, bot, signal: ac.signal, logger },
          userId,
        );
        const clean = sanitizeResolvedName(name, userId);
        if (clean) {
          rememberUserName(userId, clean, scope === 'group' ? chatId : undefined);
          return clean;
        }
        cooldownUntil.set(itemKey, Date.now() + TRANSIENT_ERROR_COOLDOWN_MS);
        return undefined;
      } catch (err) {
        noteError('user', isPermissionOrUnavailableError(err) ? permKey : itemKey, err);
        return undefined;
      } finally {
        cleanup();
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
      await Promise.resolve();
      if (disposed) return cached?.name;
      const provider = getOfficialNameProvider(platform);
      const im = getIm();
      const bot = resolveBotForChat(im, chatKey, eventBot);
      const { ac, cleanup } = makeScopedAbort(ROSTER_FETCH_TIMEOUT_MS);
      try {
        const fn = provider.fetchChatName ?? probeGenericChatName;
        const name = await fn(
          { platform, satoriId, chatKey, chatId, scope, im, bot, signal: ac.signal, logger },
          chatId,
          scope,
        );
        const clean = sanitizeResolvedName(name, chatId);
        if (clean) {
          rememberChatName(chatId, clean);
          return clean;
        }
        cooldownUntil.set(itemKey, Date.now() + TRANSIENT_ERROR_COOLDOWN_MS);
        return cached?.name;
      } catch (err) {
        noteError('chat', isPermissionOrUnavailableError(err) ? permKey : itemKey, err);
        return cached?.name;
      } finally {
        cleanup();
        if (chatInflight.get(chatId) === task) chatInflight.delete(chatId);
      }
    })();

    chatInflight.set(chatId, task);
    return task;
  };

  const enrichEnvelope = async (env: InboundEnvelope): Promise<InboundEnvelope> => {
    if (disposed) return env;
    const chatKey = env.platformRef.chatKey;
    const chatId = env.peerId;
    const gid = env.scope === 'group' ? chatId : undefined;
    const eventBot = (env.raw as ImMessageEventLike | undefined)?.bot;
    const provider = getOfficialNameProvider(env.platform || platform);

    // 1. 免费收割：事件自带 senderName / chatName / quote.senderName / @mentions / 平台自定义收割
    const initSenderName = sanitizeResolvedName(env.senderName, env.senderId);
    if (initSenderName && env.senderId) rememberUserName(env.senderId, initSenderName, gid);

    const initChatName = sanitizeResolvedName(env.platformRef.chatName, chatId);
    if (initChatName && gid) rememberChatName(chatId, initChatName);

    const initQuoteName = env.quote?.senderId
      ? sanitizeResolvedName(env.quote.senderName, env.quote.senderId)
      : undefined;
    if (initQuoteName && env.quote?.senderId) rememberUserName(env.quote.senderId, initQuoteName, gid);

    for (const pair of harvestMentionsFromEnvelope(env)) {
      rememberUserName(pair.userId, pair.name, gid);
    }
    if (typeof provider.harvestFromEnvelope === 'function') {
      try {
        for (const pair of provider.harvestFromEnvelope(env) ?? []) {
          rememberUserName(pair.userId, pair.name, gid);
        }
      } catch { /* ignore */ }
    }

    // 2. 先查本地缓存（含持久化与 group-members.jsonl）
    let senderName = initSenderName ?? (env.senderId ? lookupUserName(env.senderId) : undefined);
    let chatName = initChatName ?? (gid ? lookupChatName(chatId) : undefined);
    let quoteSenderName = initQuoteName ?? (env.quote?.senderId ? lookupUserName(env.quote.senderId) : undefined);

    // 判断用户缓存是否过期（即使已有旧名字，过期后后台静默刷新，绝不阻塞本条消息）
    const senderEntry = env.senderId ? users.get(env.senderId) : undefined;
    const senderStale = Boolean(senderEntry && Date.now() - senderEntry.at > USER_NAME_TTL_MS);

    // 3. 按需触发远端解析（有界等待 resolveTimeoutMs，超时不阻断入站）
    const tasks: Array<Promise<unknown>> = [];

    if (gid && (!senderName || !quoteSenderName)) {
      tasks.push(fetchGroupRoster(chatKey, chatId, !senderName ? env.senderId : env.quote?.senderId, eventBot));
    } else if (gid && senderStale) {
      // 已有缓存但超 TTL → 后台静默刷新
      void fetchGroupRoster(chatKey, chatId, undefined, eventBot);
    }

    if (gid && !chatName) {
      tasks.push(fetchSingleChatName(chatKey, chatId, 'group', eventBot));
    }

    if (tasks.length > 0) {
      await raceBounded(Promise.allSettled(tasks), resolveTimeoutMs);
      if (disposed) return env;
      if (!senderName && env.senderId) senderName = lookupUserName(env.senderId);
      if (!chatName && gid) chatName = lookupChatName(chatId);
      if (!quoteSenderName && env.quote?.senderId) quoteSenderName = lookupUserName(env.quote.senderId);
    }

    // 4. 若仍未拿到发送者名（如纯私聊从未进过群、或群成员接口无权限），再尝试单用户平台转换口
    if (!senderName && env.senderId) {
      const fetched = await raceBounded(
        fetchSingleUserName(chatKey, chatId, env.scope, env.senderId, eventBot),
        resolveTimeoutMs,
      );
      if (disposed) return env;
      senderName = fetched ?? lookupUserName(env.senderId);
    }

    const needUpdateSender = Boolean(senderName && senderName !== env.senderName);
    const needUpdateChat = Boolean(chatName && chatName !== env.platformRef.chatName);
    const needUpdateQuote = Boolean(env.quote && quoteSenderName && quoteSenderName !== env.quote.senderName);

    if (!needUpdateSender && !needUpdateChat && !needUpdateQuote) return env;

    return {
      ...env,
      ...(needUpdateSender ? { senderName } : {}),
      ...(needUpdateChat ? { platformRef: { ...env.platformRef, chatName } } : {}),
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
