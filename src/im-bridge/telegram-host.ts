/**
 * telegram-host.ts — 基于 DSH 官方 Telegram 组件的零 Fork 单实例托管器
 *
 * 架构要点：
 * 1. 按需动态加载 DSH profile 中安装的官方包（不打进本插件硬依赖）：
 *    - `@deepseek-ai/dsh-im-telegram-store`（官方凭据/游标/回调存储）
 *    - `@deepseek-ai/cordis-plugin-im-adapter-telegram`（官方 MTProto Satori 适配器）
 *    并从 `adapter-telegram` 自身依赖树用 `createRequire(adapterEntry).resolve(...)` + `pathToFileURL`
 *    安全加载 `@fuman/node` 与 `@mtcute/core`（彻底规避 pnpm 严格模式找不到间接依赖与 ERR_REQUIRE_ESM）。
 * 2. 根级 `telegram-store` 常驻单例：通过 `Symbol.for` 同步抢占防并发双挂，且不随单账号热重载/停用而卸载。
 * 3. 单实例代理注入：通过子类 `ProxiedTelegramBot extends TelegramBot` 仅覆写 `createClient()` 注入
 *    `createTelegramProxyTransport(proxy)`，100% 复用官方 MTProto / 富文本 / 流式 / 内联键盘 / 话题实现。
 * 4. 按 `satoriId` 串行异步热重载锁：严格 `await` 旧实例断开并摘出 `root.bots` 后再启动新实例，
 *    彻底杜绝改代理/换 Token 时的 MTProto `AUTH_KEY_DUPLICATED` 双连互踢。
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../types.js';
import { rootOf } from '../shared/root-ctx.js';
import {
  createTelegramProxyTransport,
  parseProxyUrl,
  type TcpConnectionLike,
  type TelegramTransportLike,
} from './telegram-proxy.js';
import {
  createBotApiTelegramAdapterClass,
  type BotApiConfig,
  type LoadedImCoreModule,
} from './telegram-bot-api.js';

export const OFFICIAL_TG_STORE_PKG = '@deepseek-ai/dsh-im-telegram-store';
export const OFFICIAL_TG_ADAPTER_PKG = '@deepseek-ai/cordis-plugin-im-adapter-telegram';
export const OFFICIAL_IM_CORE_PKG = '@deepseek-ai/cordis-plugin-im-core';
export const OFFICIAL_IM_BUNDLE_PKG = '@deepseek-ai/dsh-im-bundle';
export const OFFICIAL_TG_INSTALL_CMD =
  'dsh plugin --profile web install @deepseek-ai/dsh-im-telegram-store@alpha @deepseek-ai/cordis-plugin-im-adapter-telegram@next';

const BOT_TOKEN_RE = /^(\d{5,20}):([A-Za-z0-9_-]{20,})$/;

export type TelegramHostMode = 'bot-api' | 'mtproto';

export interface TelegramHostConfig {
  /** 是否启用由 dsh-qqbot 托管 Telegram 适配器 */
  enabled?: boolean;
  /** 接入模式：'bot-api'（推荐，仅需 Bot Token 免 api_id）或 'mtproto'（官方 MTProto，需 api_id/api_hash，支持 2GB 大文件） */
  mode?: TelegramHostMode;
  /** BotFather 签发的机器人 Token（`<bot_id>:<secret>`） */
  botToken?: string;
  /** my.telegram.org 申请的 MTProto api_id（仅 mtproto 模式需要，正整数） */
  apiId?: number | string;
  /** my.telegram.org 申请的 MTProto api_hash（仅 mtproto 模式需要） */
  apiHash?: string;
  /** 单实例代理地址（可选，支持 http://host:port 或 socks5://host:port；留空直连/TUN） */
  proxy?: string;
  /** 富文本模式（仅 mtproto 模式有效，默认 auto） */
  richMessages?: 'auto' | 'on' | 'off';
  /** 纯文本链接预览（默认 false） */
  linkPreview?: boolean;
  /** 底层测试 DC 开关（默认 false，不在 UI 暴露） */
  testMode?: boolean;
}

/** 解析当前 Telegram 托管配置的有效接入模式（未显式指定时：填有 apiId+apiHash 保持兼容 mtproto，否则默认 bot-api） */
export function resolveTelegramHostMode(cfg?: TelegramHostConfig): TelegramHostMode {
  if (cfg?.mode === 'bot-api') return 'bot-api';
  if (cfg?.mode === 'mtproto') return 'mtproto';
  const hasApiId = Number.isInteger(Number(cfg?.apiId)) && Number(cfg?.apiId) > 0;
  const hasApiHash = Boolean(String(cfg?.apiHash ?? '').trim());
  return hasApiId && hasApiHash ? 'mtproto' : 'bot-api';
}

export interface ParsedTelegramToken {
  readonly botId: string;
  readonly satoriId: string;
  readonly token: string;
}

/** 校验 BotFather Token 格式并派生标准 `satoriId = telegram:<botId>` */
export function parseTelegramBotToken(raw: string | undefined): ParsedTelegramToken | undefined {
  const token = String(raw ?? '').trim();
  const m = BOT_TOKEN_RE.exec(token);
  if (!m) return undefined;
  const botId = m[1]!;
  return {
    botId,
    satoriId: `telegram:${botId}`,
    token,
  };
}

/** 从环境变量和默认位置收集用于解析官方包的候选基准路径 */
function candidateResolveAnchors(): string[] {
  const anchors: string[] = [];
  const pushIfExists = (p: string): void => {
    if (p && !anchors.includes(p) && existsSync(p)) anchors.push(p);
  };
  const dshHome = String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh');
  const dshProfile = String(process.env.DSH_PROFILE || '').trim() || 'web';
  pushIfExists(join(dshHome, 'profiles', dshProfile, 'package.json'));
  pushIfExists(join(dshHome, 'profiles', 'web', 'package.json'));
  pushIfExists(join(process.cwd(), 'package.json'));
  // 本文件自身位置（当 dsh-qqbot 装在 profile/node_modules/@zaofan/dsh-qqbot 时可顺级向上解析）
  try {
    const here = fileURLToPath(import.meta.url);
    pushIfExists(here);
    // 也向上检查所属 profile 的 node_modules 父目录
    let cur = dirname(here);
    for (let i = 0; i < 6; i += 1) {
      pushIfExists(join(cur, 'package.json'));
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch { /* ignore */ }
  return anchors;
}

/**
 * 从包目录 `package.json` 的 `exports` 中提取 ESM `import` 入口，
 * 避免 `createRequire().resolve()` 命中已弃用的 `.cjs` 产物导致与官方适配器（ESM）出现双实例 / `instanceof` 失配。
 */
function pickEsmExportTarget(exp: unknown): string | undefined {
  if (typeof exp === 'string') return exp;
  if (!exp || typeof exp !== 'object') return undefined;
  const obj = exp as Record<string, unknown>;
  for (const key of ['import', 'node', 'default']) {
    const val = obj[key];
    if (typeof val === 'string') return val;
    if (val && typeof val === 'object') {
      const nested = pickEsmExportTarget(val);
      if (nested) return nested;
    }
  }
  return undefined;
}

function preferEsmEntry(resolvedPath: string, pkgName: string, subpath: string): string {
  let dir = dirname(resolvedPath);
  for (let i = 0; i < 6; i += 1) {
    const pkgJsonPath = join(dir, 'package.json');
    if (existsSync(pkgJsonPath)) {
      try {
        const pj = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
          name?: string;
          exports?: Record<string, unknown> | string;
          module?: string;
          main?: string;
        };
        if (pj.name === pkgName) {
          let rel: string | undefined;
          if (typeof pj.exports === 'string' && subpath === '.') {
            rel = pj.exports;
          } else if (pj.exports && typeof pj.exports === 'object') {
            const expMap = pj.exports as Record<string, unknown>;
            const entry = expMap[subpath] ?? (subpath === '.' ? expMap : undefined);
            rel = pickEsmExportTarget(entry);
          }
          if (!rel && subpath === '.') rel = pj.module || pj.main;
          if (rel) {
            const candidate = join(dir, rel);
            if (existsSync(candidate)) return candidate;
          }
          break;
        }
      } catch { /* fallback to resolvedPath */ }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolvedPath;
}

function resolvePackageEntry(
  pkgName: string,
  extraAnchors: readonly string[] = [],
  subpath = '.',
): string | undefined {
  const spec = subpath === '.' ? pkgName : `${pkgName}/${subpath.replace(/^\.\//, '')}`;
  const anchors = [...extraAnchors, ...candidateResolveAnchors()];
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      const resolved = req.resolve(spec);
      return preferEsmEntry(resolved, pkgName, subpath);
    } catch { /* try next anchor */ }
  }
  return undefined;
}

export interface OfficialTelegramEnvStatus {
  readonly installed: boolean;
  readonly hasStore: boolean;
  readonly hasAdapter: boolean;
  /** 宿主是否内置 im-core（Bot API 免 api_id 模式仅需此项，零额外包安装） */
  readonly hasBotApiCore: boolean;
  readonly storePath?: string;
  readonly adapterPath?: string;
  readonly imCorePath?: string;
  readonly installCommand: string;
}

function resolveImCoreEntry(): string | undefined {
  const direct = resolvePackageEntry(OFFICIAL_IM_CORE_PKG);
  if (direct) return direct;
  const bundlePath = resolvePackageEntry(OFFICIAL_IM_BUNDLE_PKG);
  if (bundlePath) return resolvePackageEntry(OFFICIAL_IM_CORE_PKG, [bundlePath]);
  return undefined;
}

/** 探测当前宿主环境是否已安装官方 Telegram 存储与适配器包，以及 Bot API 模式所需的 im-core */
export function probeOfficialTelegramEnv(): OfficialTelegramEnvStatus {
  const storePath = resolvePackageEntry(OFFICIAL_TG_STORE_PKG);
  const adapterPath = resolvePackageEntry(OFFICIAL_TG_ADAPTER_PKG);
  const imCorePath = resolveImCoreEntry();
  return {
    installed: Boolean(storePath && adapterPath),
    hasStore: Boolean(storePath),
    hasAdapter: Boolean(adapterPath),
    hasBotApiCore: Boolean(imCorePath),
    ...(storePath ? { storePath } : {}),
    ...(adapterPath ? { adapterPath } : {}),
    ...(imCorePath ? { imCorePath } : {}),
    installCommand: OFFICIAL_TG_INSTALL_CMD,
  };
}

/** 加载宿主内置 `@deepseek-ai/cordis-plugin-im-core`（供 Bot API 免 api_id 适配器继承） */
export async function loadImCoreModule(): Promise<LoadedImCoreModule> {
  const imCorePath = resolveImCoreEntry();
  if (!imCorePath) {
    throw new Error('未检测到宿主 @deepseek-ai/cordis-plugin-im-core（请确认已安装 @deepseek-ai/dsh-im-bundle）');
  }
  const mod = (await import(pathToFileURL(imCorePath).href)) as Record<string, unknown>;
  const reqKeys = [
    'Adapter', 'PlatformError', 'StreamLimitError', 'Status', 'ElementRegistry', 'defineMode',
    'coreFallbacks', 'createEditDriver', 'createThreadChat', 'parentChatOf', 'isThreadChat',
    'h', 'normalize', 'isPhrasingContainer',
  ];
  for (const k of reqKeys) {
    if (!(k in mod)) {
      throw new Error(`宿主 @deepseek-ai/cordis-plugin-im-core 缺少导出 ${k}，请确认 DSH 版本 >= 0.4.0-alpha.1`);
    }
  }
  return mod as unknown as LoadedImCoreModule;
}

interface LoadedOfficialTelegramModules {
  readonly storePlugin: unknown;
  readonly TelegramBot: new (ctx: Context, config: Record<string, unknown>) => {
    id?: string;
    config: Record<string, unknown>;
    storage: unknown;
    ctx: { logger: unknown };
    createClient(): unknown;
    disconnect?: () => Promise<void>;
  };
  readonly NodeCrypto: new () => unknown;
  readonly createNodePlatform: (logger: unknown) => unknown;
  readonly TcpConnection: new (socket: import('node:net').Socket) => TcpConnectionLike;
  readonly IntermediatePacketCodec: new () => unknown;
  readonly BaseTelegramClient: new (opts: Record<string, unknown>) => unknown;
  readonly TelegramClient: new (opts: Record<string, unknown>) => unknown;
}

export async function loadOfficialTelegramModules(): Promise<LoadedOfficialTelegramModules> {
  const env = probeOfficialTelegramEnv();
  if (!env.storePath || !env.adapterPath) {
    const missing = [
      !env.storePath ? OFFICIAL_TG_STORE_PKG : '',
      !env.adapterPath ? OFFICIAL_TG_ADAPTER_PKG : '',
    ].filter(Boolean).join(', ');
    throw new Error(
      `未检测到官方 Telegram 组件 (${missing})。请先在终端运行：\n${OFFICIAL_TG_INSTALL_CMD}`,
    );
  }

  // 从 adapter-telegram 自身所在路径解析 ESM 间接依赖（兼容 pnpm 严格隔离，且与官方适配器共享同一 ESM 实例，防 dual-package hazard）
  const adapterAnchor = env.adapterPath;
  const fumanEntry = resolvePackageEntry('@fuman/node', [adapterAnchor], '.');
  const mtcuteCoreEntry = resolvePackageEntry('@mtcute/core', [adapterAnchor], '.');
  const mtcuteClientEntry = resolvePackageEntry('@mtcute/core', [adapterAnchor], './client.js');
  if (!fumanEntry || !mtcuteCoreEntry || !mtcuteClientEntry) {
    throw new Error('官方 Telegram 适配器缺少底层运行时依赖 (@fuman/node / @mtcute/core)，请重新安装适配器包');
  }

  const [storeMod, adapterMod, fumanMod, mtcuteMod, mtcuteClientMod] = await Promise.all([
    import(pathToFileURL(env.storePath).href) as Promise<Record<string, unknown>>,
    import(pathToFileURL(env.adapterPath).href) as Promise<Record<string, unknown>>,
    import(pathToFileURL(fumanEntry).href) as Promise<Record<string, unknown>>,
    import(pathToFileURL(mtcuteCoreEntry).href) as Promise<Record<string, unknown>>,
    import(pathToFileURL(mtcuteClientEntry).href) as Promise<Record<string, unknown>>,
  ]);

  const TelegramBot = (adapterMod.TelegramBot ?? adapterMod.default) as LoadedOfficialTelegramModules['TelegramBot'] | undefined;
  const NodeCrypto = adapterMod.NodeCrypto as LoadedOfficialTelegramModules['NodeCrypto'] | undefined;
  const createNodePlatform = adapterMod.createNodePlatform as LoadedOfficialTelegramModules['createNodePlatform'] | undefined;
  const TcpConnection = fumanMod.TcpConnection as LoadedOfficialTelegramModules['TcpConnection'] | undefined;
  const IntermediatePacketCodec = mtcuteMod.IntermediatePacketCodec as LoadedOfficialTelegramModules['IntermediatePacketCodec'] | undefined;
  const BaseTelegramClient = mtcuteClientMod.BaseTelegramClient as LoadedOfficialTelegramModules['BaseTelegramClient'] | undefined;
  const TelegramClient = mtcuteClientMod.TelegramClient as LoadedOfficialTelegramModules['TelegramClient'] | undefined;

  if (!TelegramBot || !NodeCrypto || !createNodePlatform || !TcpConnection || !IntermediatePacketCodec || !BaseTelegramClient || !TelegramClient) {
    throw new Error('已安装的官方 Telegram 组件导出结构与预期不符，请确认版本为 dsh-v0.4.0-alpha.2 配套版本');
  }

  return {
    storePlugin: storeMod,
    TelegramBot,
    NodeCrypto,
    createNodePlatform,
    TcpConnection,
    IntermediatePacketCodec,
    BaseTelegramClient,
    TelegramClient,
  };
}

const TG_STORE_HOST_SYM = Symbol.for('dsh-qqbot:telegram-store-host');
const TG_SATORI_LOCKS_SYM = Symbol.for('dsh-qqbot:telegram-host-locks');
const TG_MANAGED_FORKS_SYM = Symbol.for('dsh-qqbot:telegram-managed-forks');
const TG_BOT_CLEANUPS_SYM = Symbol.for('dsh-qqbot:telegram-bot-pending-cleanups');

interface ManagedForkRecord {
  state: 'active' | 'lingering';
  dispose: () => Promise<void>;
  retryTimer?: ReturnType<typeof setTimeout>;
}

function getManagedForks(root: object): Map<string, ManagedForkRecord> {
  const host = root as Record<symbol, Map<string, ManagedForkRecord> | undefined>;
  let map = host[TG_MANAGED_FORKS_SYM];
  if (!map) {
    map = new Map();
    host[TG_MANAGED_FORKS_SYM] = map;
  }
  return map;
}

function getPendingBotCleanups(root: object): Map<string, Promise<void>> {
  const host = root as Record<symbol, Map<string, Promise<void>> | undefined>;
  let map = host[TG_BOT_CLEANUPS_SYM];
  if (!map) {
    map = new Map();
    host[TG_BOT_CLEANUPS_SYM] = map;
  }
  return map;
}

function trackPendingBotCleanup(root: object, satoriId: string, done: Promise<void>): void {
  const map = getPendingBotCleanups(root);
  const prev = map.get(satoriId);
  const combined = (prev ? prev.then(() => done) : done).finally(() => {
    if (map.get(satoriId) === combined) map.delete(satoriId);
  });
  map.set(satoriId, combined);
}

interface TelegramStoreHostState {
  readyPromise?: Promise<void>;
  /** 上次挂载失败但 dispose() 在期限内尚未完成时的后台清理 Promise，防清理完成前并发双挂 */
  pendingCleanup?: Promise<void>;
  external?: boolean;
}

function getRootStoreState(root: object): TelegramStoreHostState {
  const host = root as Record<symbol, TelegramStoreHostState | undefined>;
  let st = host[TG_STORE_HOST_SYM];
  if (!st) {
    st = {};
    host[TG_STORE_HOST_SYM] = st;
  }
  return st;
}

function getSatoriLocks(): Map<string, Promise<void>> {
  const g = globalThis as Record<symbol, Map<string, Promise<void>> | undefined>;
  let map = g[TG_SATORI_LOCKS_SYM];
  if (!map) {
    map = new Map<string, Promise<void>>();
    g[TG_SATORI_LOCKS_SYM] = map;
  }
  return map;
}

/** 按 `satoriId` 串行化单实例启停，确保旧连接彻底断开落盘后再建新连接（防 `AUTH_KEY_DUPLICATED`） */
async function withSatoriLock<T>(satoriId: string, fn: () => Promise<T>): Promise<T> {
  const locks = getSatoriLocks();
  const prev = locks.get(satoriId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  const tail = prev.catch(() => {}).then(() => next);
  locks.set(satoriId, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(satoriId) === tail) locks.delete(satoriId);
  }
}

export type CordisFiberLike = {
  dispose?: () => Promise<void> | void;
  ready?: Promise<unknown>;
  then?: PromiseLike<unknown>['then'];
  state?: number | string;
  /** Cordis 0.4.1+ 标准释放标记 */
  isDisposed?: boolean;
  /** 旧版 Cordis / 测试 mock 兜底标记 */
  disposed?: boolean;
};

/** 兼容 Cordis 0.4.1+ `fiber.isDisposed` 与旧版 `fiber.disposed` */
export function isCordisFiberDisposed(fork: CordisFiberLike | undefined): boolean {
  return Boolean(fork?.isDisposed || fork?.disposed);
}

/** 优先使用 Cordis 0.4.1+ `ctx.use()`，旧版宿主回退 `ctx.plugin()` */
export function mountCordisPlugin(
  targetCtx: unknown,
  plugin: unknown,
  config: unknown,
  missingMsg: string,
): CordisFiberLike | undefined {
  const anyCtx = targetCtx as {
    use?: (p: unknown, cfg?: unknown) => CordisFiberLike | undefined;
    plugin?: (p: unknown, cfg?: unknown) => CordisFiberLike | undefined;
  };
  if (typeof anyCtx?.use === 'function') {
    return anyCtx.use(plugin, config);
  }
  if (typeof anyCtx?.plugin === 'function') {
    return anyCtx.plugin(plugin, config);
  }
  throw new Error(missingMsg);
}

function fiberReadyThenable(fork: CordisFiberLike | undefined): PromiseLike<unknown> | undefined {
  if (!fork) return undefined;
  if (typeof fork.ready?.then === 'function') return fork.ready;
  if (typeof fork.then === 'function') return fork as PromiseLike<unknown>;
  return undefined;
}

/** 从 Promise<Fiber> 解析结果中提取真正的 Fiber 句柄（排除无特征的普通值） */
function extractCordisFiber(val: unknown): CordisFiberLike | undefined {
  if (!val || typeof val !== 'object') return undefined;
  const f = val as CordisFiberLike;
  if (
    typeof f.dispose === 'function'
    || typeof f.isDisposed === 'boolean'
    || typeof f.disposed === 'boolean'
  ) {
    return f;
  }
  return undefined;
}

/**
 * 限时触发一个或多个 Fiber 句柄的 `dispose()`（自动去重）：
 *   - Cordis 4.0.1+ 的 `fiber.dispose()` 会等待进行中的初始化 `inertia`；
 *   - 若初始化本身卡死，无上限 `await dispose()` 会永久吞掉超时错误并死锁；
 *   - 返回 `{ settled, done }`：`settled` 在 `timeoutMs` 内一定完成（true=清理已完成，false=仍在后台继续清理），
 *     `done` 追踪后台真正清理完毕的时刻（内部吞掉异常，绝不产生 unhandledRejection）。
 */
function disposeFiberHandlesBounded(
  handles: ReadonlyArray<CordisFiberLike | undefined>,
  timeoutMs = 2000,
): { settled: Promise<boolean>; done: Promise<void> } {
  const unique: CordisFiberLike[] = [];
  const seenDispose = new Set<Function>();
  for (const h of handles) {
    if (h && typeof h.dispose === 'function' && !unique.includes(h) && !seenDispose.has(h.dispose)) {
      unique.push(h);
      seenDispose.add(h.dispose);
    }
  }
  if (unique.length === 0) {
    return { settled: Promise.resolve(true), done: Promise.resolve() };
  }
  const done = Promise.all(
    unique.map((h) => Promise.resolve().then(() => h.dispose?.()).catch(() => {})),
  ).then(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = Promise.race([
    done.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });

  return { settled, done };
}

/**
 * 根级常驻单例挂载官方 `im-telegram-store`（不随单账号卸载而拆，防多 TG 实例并发双挂）。
 * 必须在首个 await 之前同步抢占 Symbol 锁。
 */
export async function ensureRootTelegramStore(
  root: Context,
  loadStorePlugin: () => Promise<unknown>,
  logger: Logger,
  opts?: { timeoutMs?: number; cleanupTimeoutMs?: number },
): Promise<void> {
  const timeoutMs = opts?.timeoutMs ?? 8000;
  const cleanupTimeoutMs = opts?.cleanupTimeoutMs ?? 2000;
  const rootAny = root as unknown as {
    get?: (name: string) => unknown;
    use?: (plugin: unknown, config?: unknown) => CordisFiberLike | undefined;
    plugin?: (plugin: unknown, config?: unknown) => CordisFiberLike | undefined;
    once?: (event: string, fn: (...args: unknown[]) => void) => (() => void) | unknown;
  };
  const st = getRootStoreState(root as unknown as object);
  // 必须在检查 root.get('telegram-store') 之前先处理上次失败残留的 pendingCleanup（循环重读防迟到链替换）：
  // 防止旧卡死挂载刚刚完成注册的瞬间被误判为外部常驻实例，紧接着又被后台 dispose() 拆掉。
  const cleanDeadline = Date.now() + cleanupTimeoutMs;
  while (st.pendingCleanup) {
    const pending = st.pendingCleanup;
    let cleanTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanDone = await Promise.race([
      pending.then(() => true),
      new Promise<boolean>((resolve) => {
        cleanTimer = setTimeout(() => resolve(false), Math.max(0, cleanDeadline - Date.now()));
        cleanTimer.unref?.();
      }),
    ]).finally(() => {
      if (cleanTimer) clearTimeout(cleanTimer);
    });
    if (!cleanDone) {
      throw new Error('已中止本次重挂载：上一次 telegram-store 挂载失败后的清理尚未完成，请稍后重试');
    }
  }
  if (rootAny.get?.('telegram-store')) {
    st.external = true;
    return;
  }
  if (st.readyPromise) {
    await st.readyPromise;
    return;
  }

  let ready!: Promise<void>;
  ready = (async () => {
    let rawFork: CordisFiberLike | undefined;
    let resolvedFork: CordisFiberLike | undefined;
    let cancelled = false;
    let storeThenableSettled = true;
    let storeLateCleanupTracked = false;
    let storeLateCleanupPromise: Promise<void> | undefined;
    try {
      const storePlugin = await loadStorePlugin();
      if (rootAny.get?.('telegram-store')) {
        st.external = true;
        return;
      }
      rawFork = mountCordisPlugin(
        rootAny,
        storePlugin,
        {},
        '宿主根上下文缺少 use() / plugin() 方法，无法挂载 telegram-store',
      );
      let storeInitFailed = false;
      let storeInitErr: unknown;
      const storeThenable = fiberReadyThenable(rawFork);
      if (storeThenable) {
        storeThenableSettled = false;
        storeLateCleanupPromise = Promise.resolve(storeThenable).then(
          async (val) => {
            storeThenableSettled = true;
            const rf = extractCordisFiber(val);
            if (rf) {
              resolvedFork = rf;
              if (cancelled && typeof rf.dispose === 'function' && rf.dispose !== rawFork?.dispose) {
                // Promise 在失败/超时清理之后才解析出尚未清理的 Fiber：立刻补清
                const late = disposeFiberHandlesBounded([rf], cleanupTimeoutMs);
                if (!storeLateCleanupTracked) {
                  const prevCleanup = st.pendingCleanup;
                  const combined = (prevCleanup ? prevCleanup.then(() => late.done) : late.done).finally(() => {
                    if (st.pendingCleanup === combined) st.pendingCleanup = undefined;
                  });
                  st.pendingCleanup = combined;
                }
                await late.done;
              }
            }
          },
          (err) => {
            storeThenableSettled = true;
            storeInitFailed = true;
            storeInitErr = err;
          },
        );
      }
      // 等待 telegram-store 服务就绪（通常在几毫秒内完成 domain 打开）
      const deadline = Date.now() + timeoutMs;
      while (
        !rootAny.get?.('telegram-store')
        && !storeInitFailed
        && !isCordisFiberDisposed(resolvedFork ?? rawFork)
        && Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 40));
      }
      if (!rootAny.get?.('telegram-store')) {
        if (storeInitFailed) {
          throw storeInitErr instanceof Error
            ? storeInitErr
            : new Error(String(storeInitErr || 'telegram-store 初始化失败'));
        }
        if (isCordisFiberDisposed(resolvedFork ?? rawFork)) {
          throw new Error('挂载官方 @deepseek-ai/dsh-im-telegram-store 后组件提前退出/已释放，未能提供 telegram-store 服务');
        }
        throw new Error('挂载官方 @deepseek-ai/dsh-im-telegram-store 后超时未检测到 telegram-store 服务');
      }
      logger.info('[telegram-host] 已在宿主根作用域按需挂载官方 telegram-store 常驻单例');
    } catch (err) {
      cancelled = true;
      const { settled, done } = disposeFiberHandlesBounded([resolvedFork, rawFork], cleanupTimeoutMs);
      const finished = await settled;
      // 若 dispose() 未在期限内结束，或原始 Promise<Fiber> 仍未解析（未来可能迟到吐出 Fiber），
      // 一并纳入 st.pendingCleanup，确保真正清理完成前阻止同一 store 并发重挂。
      if (!finished || !storeThenableSettled) {
        storeLateCleanupTracked = !storeThenableSettled && Boolean(storeLateCleanupPromise);
        const pendingWork = storeLateCleanupTracked
          ? Promise.all([done, storeLateCleanupPromise!]).then(() => undefined)
          : done;
        const prevCleanup = st.pendingCleanup;
        const tracked = (prevCleanup ? prevCleanup.then(() => pendingWork) : pendingWork).finally(() => {
          if (st.pendingCleanup === tracked) st.pendingCleanup = undefined;
        });
        st.pendingCleanup = tracked;
      }
      // 挂载失败清空锁，确保原错误正常传播、后续调用不复用已失败的 readyPromise
      if (st.readyPromise === ready) st.readyPromise = undefined;
      throw err;
    }
  })();

  st.readyPromise = ready;
  await ready;
}

/** 检测 `root.bots` 中是否已存在同 `satoriId` 的在线/挂起机器人（防同 Token 双连互踢） */
function hasLiveBotWithSatoriId(root: Context, satoriId: string): boolean {
  let bots: Array<{ id?: string; platform?: string; selfId?: string }> | undefined;
  try {
    const satoriSvc = (root as unknown as {
      get?: (name: string) => { bots?: Array<{ id?: string; platform?: string; selfId?: string }> } | undefined;
    }).get?.('satori');
    bots = Array.isArray(satoriSvc?.bots)
      ? satoriSvc.bots
      : (root as unknown as { bots?: Array<{ id?: string; platform?: string; selfId?: string }> }).bots;
  } catch {
    return false;
  }
  if (!Array.isArray(bots)) return false;
  const want = satoriId.trim().toLowerCase();
  return bots.some((b) => {
    const id = String(b?.id || (b?.platform && b?.selfId ? `${b.platform}:${b.selfId}` : '')).trim().toLowerCase();
    return id === want;
  });
}

export interface ManagedTelegramBotHandle {
  readonly satoriId: string;
  readonly botId: string;
  readonly proxyDisplay: string;
  /** 是否跳过了托管（因为宿主或外部已存在同 satoriId 的机器人） */
  readonly reusedExternal: boolean;
  /** 严格等待官方适配器断开连接、落盘 session 并从 root.bots 摘除 */
  dispose(): Promise<void>;
}

/**
 * 为单个 `dsh-qqbot` 账号托管挂载官方 Telegram 适配器实例（支持单实例 HTTP CONNECT / SOCKS5 代理）。
 */
export async function mountManagedTelegramBot(
  ctx: Context,
  hostCfg: TelegramHostConfig,
  logger: Logger,
  opts?: { mountTimeoutMs?: number; signal?: AbortSignal },
): Promise<ManagedTelegramBotHandle> {
  const parsedToken = parseTelegramBotToken(hostCfg.botToken);
  if (!parsedToken) {
    throw new Error('Telegram Bot Token 格式无效（应为 BotFather 签发的 <数字ID>:<密钥>）');
  }
  const mode = resolveTelegramHostMode(hostCfg);
  const apiId = Number(hostCfg.apiId);
  const apiHash = String(hostCfg.apiHash ?? '').trim();
  if (mode === 'mtproto') {
    if (!Number.isInteger(apiId) || apiId < 1) {
      throw new Error('Telegram MTProto api_id 无效（请在 my.telegram.org 申请并填写正整数，或切换为免 api_id 的 Bot API 模式）');
    }
    if (!apiHash) {
      throw new Error('Telegram MTProto api_hash 不能为空（请在 my.telegram.org 申请，或切换为免 api_id 的 Bot API 模式）');
    }
  }

  const rawProxy = String(hostCfg.proxy ?? '').trim();
  let proxyDisplay = '直连 (Direct / TUN)';
  if (rawProxy) {
    // 提前校验代理 URL 格式（报错只打印脱敏地址）
    proxyDisplay = parseProxyUrl(rawProxy).safeDisplay;
  }

  const root = rootOf(ctx);
  const { botId, satoriId, token } = parsedToken;
  const abortSig = opts?.signal;
  const throwIfAborted = (): void => {
    if (abortSig?.aborted) {
      throw new Error(`挂载官方 Telegram 适配器 ${satoriId} 已中止`);
    }
  };
  throwIfAborted();

  return await withSatoriLock(satoriId, async () => {
    throwIfAborted();
    const pendingCleanups = getPendingBotCleanups(root as unknown as object);
    const botCleanDeadline = Date.now() + 500;
    while (pendingCleanups.get(satoriId)) {
      const pendingCleanup = pendingCleanups.get(satoriId)!;
      let cleanTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanDone = await Promise.race([
        pendingCleanup.then(() => true),
        new Promise<boolean>((resolve) => {
          cleanTimer = setTimeout(() => resolve(false), Math.max(0, botCleanDeadline - Date.now()));
          cleanTimer.unref?.();
        }),
      ]).finally(() => {
        if (cleanTimer) clearTimeout(cleanTimer);
      });
      if (!cleanDone) {
        throw new Error(`已中止本次重挂载：上一次托管实例 ${satoriId} 的失败清理尚未完成，请稍后重试`);
      }
    }

    const managedForks = getManagedForks(root as unknown as object);
    const existingRec = managedForks.get(satoriId);
    if (existingRec) {
      if (existingRec.state === 'active') {
        if (hasLiveBotWithSatoriId(root, satoriId)) {
          // 另一个仍在活跃运行的托管账号已持有同一 satoriId：绝不借用其生命周期（否则原账号停用会连坐导致本账号永久失联），明确拒绝重复挂载
          throw new Error(
            `本进程内已有另一活跃账号正在托管 ${satoriId}，已拒绝重复挂载（请先停用原账号或更换 Bot Token）`,
          );
        }
        // 标记为活跃但 root.bots 已不存在，清理过期登记后允许重新挂载
        managedForks.delete(satoriId);
      } else {
        // state === 'lingering'：上一次主动卸载后超时未退出，这里重试清理
        if (existingRec.retryTimer) {
          clearTimeout(existingRec.retryTimer);
          existingRec.retryTimer = undefined;
        }
        logger.warn(`[telegram-host] 检测到上一次卸载的托管实例 ${satoriId} 尚未彻底退出，先重试清理…`);
        try { await existingRec.dispose(); } catch { /* handled below */ }
        if (hasLiveBotWithSatoriId(root, satoriId)) {
          throw new Error(
            `旧托管实例 ${satoriId} 仍在退出中（未从 root.bots 摘除），已中止本次重挂载以防代理配置未生效或双连互踢；请稍后重试或重启宿主`,
          );
        }
        managedForks.delete(satoriId);
      }
    }

    // 1. 冲突防线：若宿主已存在非本托管器创建的同 satoriId 机器人（如用户手动在 cordis.patch.yml 或官方 connector 挂过），
    //    严禁双连同 Token 互踢，直接复用现有外部实例供 im-bridge 认领！
    if (hasLiveBotWithSatoriId(root, satoriId)) {
      logger.warn(
        `[telegram-host] 检测到宿主已存在外部实例 ${satoriId}，跳过托管挂载直接复用现有实例（避免 MTProto AUTH_KEY_DUPLICATED 互踢）`,
      );
      return {
        satoriId,
        botId,
        proxyDisplay,
        reusedExternal: true,
        dispose: async () => {},
      };
    }

    // 2. 按接入模式准备适配器类与配置（bot-api 免 api_id 仅需 im-core；mtproto 走官方 adapter-telegram + telegram-store）
    let initFailed = false;
    let initError: unknown;
    let constructed = false;
    let AdapterCtor: unknown;
    let adapterConfig: Record<string, unknown>;
    let modeDesc: string;

    if (mode === 'bot-api') {
      const imCore = await loadImCoreModule();
      const BaseBotApiAdapter = createBotApiTelegramAdapterClass(imCore, logger);
      class ManagedBotApiTelegramBot extends BaseBotApiAdapter {
        constructor(botCtx: Context, botCfg: BotApiConfig) {
          try {
            super(botCtx, botCfg);
            constructed = true;
          } catch (err) {
            initFailed = true;
            initError = err;
            throw err;
          }
        }
      }
      AdapterCtor = ManagedBotApiTelegramBot;
      adapterConfig = {
        token,
        botId,
        ...(rawProxy ? { proxy: rawProxy } : {}),
        linkPreview: Boolean(hostCfg.linkPreview),
        callbackAnswerMs: 1500,
        editIntervalMs: 900,
      };
      modeDesc = 'Bot API (免 api_id)';
    } else {
      const mods = await loadOfficialTelegramModules();
      await ensureRootTelegramStore(root, async () => mods.storePlugin, logger);

      let transport: TelegramTransportLike | undefined;
      if (rawProxy) {
        transport = createTelegramProxyTransport(rawProxy, {
          TcpConnection: mods.TcpConnection,
          IntermediatePacketCodec: mods.IntermediatePacketCodec,
        });
      }

      const BaseTelegramBot = mods.TelegramBot;
      class ManagedTelegramBot extends BaseTelegramBot {
        constructor(botCtx: Context, botCfg: Record<string, unknown>) {
          try {
            super(botCtx, botCfg);
            constructed = true;
          } catch (err) {
            initFailed = true;
            initError = err;
            throw err;
          }
        }

        override createClient(): unknown {
          if (!transport) return super.createClient();
          const cfg = this.config as {
            apiId: number;
            apiHash: string;
            testMode?: boolean;
            messageGroupingMs?: number;
          };
          const base = new mods.BaseTelegramClient({
            apiId: cfg.apiId,
            apiHash: cfg.apiHash,
            storage: this.storage,
            crypto: new mods.NodeCrypto(),
            transport,
            platform: mods.createNodePlatform(this.ctx.logger),
            testMode: Boolean(cfg.testMode),
            updates: { catchUp: true },
          });
          return new mods.TelegramClient({
            client: base,
            updates: { messageGroupingInterval: cfg.messageGroupingMs ?? 500 },
          });
        }
      }

      const richMessages = hostCfg.richMessages === 'on' || hostCfg.richMessages === 'off'
        ? hostCfg.richMessages
        : 'auto';

      AdapterCtor = ManagedTelegramBot;
      adapterConfig = {
        apiId,
        apiHash,
        account: { type: 'bot', token },
        testMode: Boolean(hostCfg.testMode),
        richMessages,
        linkPreview: Boolean(hostCfg.linkPreview),
        stream: {
          draft: true,
          draftIntervalMs: 300,
          editIntervalMs: 1000,
          canStop: false,
        },
        callbackAnswerMs: 1500,
        messageGroupingMs: 500,
        receiveOutgoing: false,
      };
      modeDesc = `MTProto (rich=${richMessages})`;
    }

    // 4. 在当前账号上下文中挂载适配器子纤维（随账号热重载/卸载自动断开），并等待初始化完成以捕获启动异常
    // 异步模块加载 / telegram-store 等待期间若已收到中止信号，直接退出绝不产生挂载副作用
    throwIfAborted();
    const rawFork = mountCordisPlugin(
      ctx,
      AdapterCtor,
      adapterConfig,
      '当前上下文不支持 use() / plugin() 挂载 Telegram 适配器',
    );
    let resolvedFork: CordisFiberLike | undefined;
    let mountAborted = false;
    let forkReadySettled = true;
    let forkLateCleanupTracked = false;
    let forkLateCleanupPromise: Promise<void> | undefined;
    const activeFork = (): CordisFiberLike | undefined => resolvedFork ?? rawFork;
    const rawMountTimeout = opts?.mountTimeoutMs;
    const parsedMountTimeout = rawMountTimeout === undefined ? 12_000 : Number(rawMountTimeout);
    const mountTimeoutMs = Number.isFinite(parsedMountTimeout) ? Math.max(500, parsedMountTimeout) : 12_000;
    const waitDeadline = Date.now() + mountTimeoutMs;
    const forkReady = fiberReadyThenable(rawFork);
    if (forkReady) {
      forkReadySettled = false;
      const readyPromise = Promise.resolve(forkReady).then(
        async (val) => {
          forkReadySettled = true;
          const rf = extractCordisFiber(val);
          if (rf) {
            resolvedFork = rf;
            if (mountAborted && typeof rf.dispose === 'function' && rf.dispose !== rawFork?.dispose) {
              // Promise 在失败/超时清理之后才解析出尚未清理的 Fiber：立刻补清并登记后台清理
              const late = disposeFiberHandlesBounded([rf], 2000);
              if (!forkLateCleanupTracked) {
                trackPendingBotCleanup(root as unknown as object, satoriId, late.done);
              }
              await late.done;
            }
          }
        },
        (err) => {
          forkReadySettled = true;
          if (!initFailed) {
            initFailed = true;
            initError = err;
          }
        },
      );
      forkLateCleanupPromise = readyPromise;
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const racers: Array<Promise<'settled' | 'timeout' | 'aborted'>> = [
          readyPromise.then(() => 'settled' as const),
          new Promise<'timeout'>((resolve) => {
            waitTimer = setTimeout(() => resolve('timeout'), Math.max(0, waitDeadline - Date.now()));
            waitTimer.unref?.();
          }),
        ];
        if (abortSig) {
          racers.push(new Promise<'aborted'>((resolve) => {
            if (abortSig.aborted) { resolve('aborted'); return; }
            onAbort = () => resolve('aborted');
            abortSig.addEventListener('abort', onAbort, { once: true });
          }));
        }
        const outcome = await Promise.race(racers);
        // 明确区分「就绪 Promise 真正完成」、「外部中止」与「等待超时」：
        // 只要外部已中止，即使 ready 恰好刚 settle 也必须走失败清理，不得带着过期配置返回成功句柄
        if ((outcome === 'aborted' || abortSig?.aborted) && !initFailed) {
          initFailed = true;
          initError = new Error(`挂载官方 Telegram 适配器 ${satoriId} 已中止`);
        } else if (outcome === 'timeout' && !forkReadySettled && !initFailed) {
          initFailed = true;
          initError = new Error(`挂载官方 Telegram 适配器 ${satoriId} 等待就绪超时`);
        }
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
        if (abortSig && onAbort) abortSig.removeEventListener('abort', onAbort);
      }
    }
    // 轮询短暂窗口等待异步 fiber 构造适配器并注册到 root.bots（保留在 satoriId 锁内防止并发双挂）
    if (!initFailed && !constructed && !hasLiveBotWithSatoriId(root, satoriId)) {
      while (!initFailed && !constructed && !hasLiveBotWithSatoriId(root, satoriId) && !isCordisFiberDisposed(activeFork()) && !abortSig?.aborted && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    if (!initFailed && abortSig?.aborted) {
      initFailed = true;
      initError = new Error(`挂载官方 Telegram 适配器 ${satoriId} 已中止`);
    }
    const finalizeFailedMount = async (): Promise<void> => {
      mountAborted = true;
      const { settled, done } = disposeFiberHandlesBounded([resolvedFork, rawFork], 2000);
      const finished = await settled;
      if (!finished || !forkReadySettled) {
        forkLateCleanupTracked = !forkReadySettled && Boolean(forkLateCleanupPromise);
        const pendingWork = forkLateCleanupTracked
          ? Promise.all([done, forkLateCleanupPromise!]).then(() => undefined)
          : done;
        trackPendingBotCleanup(root as unknown as object, satoriId, pendingWork);
      }
    };
    if (initFailed) {
      await finalizeFailedMount();
      throw initError instanceof Error ? initError : new Error(String(initError || `挂载官方 Telegram 适配器 ${satoriId} 失败`));
    }
    if (isCordisFiberDisposed(activeFork()) || (!constructed && !hasLiveBotWithSatoriId(root, satoriId))) {
      await finalizeFailedMount();
      throw new Error(`挂载官方 Telegram 适配器 ${satoriId} 初始化失败或超时未注册到宿主`);
    }

    const forkRec: ManagedForkRecord = {
      state: 'active',
      dispose: async () => {},
    };
    const disposeManagedFork = async (): Promise<void> => {
      const targets: CordisFiberLike[] = [];
      for (const h of [resolvedFork, rawFork]) {
        if (h && typeof h.dispose === 'function' && !targets.includes(h)) targets.push(h);
      }
      for (const h of targets) {
        await h.dispose?.();
      }
    };
    const cleanupFork = async (): Promise<void> => {
      mountAborted = true;
      forkRec.state = 'lingering';
      if (forkRec.retryTimer) {
        clearTimeout(forkRec.retryTimer);
        forkRec.retryTimer = undefined;
      }
      try {
        await disposeManagedFork();
      } catch (err) {
        logger.warn(
          `[telegram-host] 卸载 ${satoriId} 适配器失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // 等待最多 5 秒确认已从 root.bots 摘除，防止热重载新旧连接瞬间重叠
      const deadline = Date.now() + 5000;
      while (hasLiveBotWithSatoriId(root, satoriId) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (hasLiveBotWithSatoriId(root, satoriId)) {
        logger.warn(
          `[telegram-host] 卸载 ${satoriId} 超过 5 秒仍残留在 root.bots 中，已标记 lingering 并安排后台退避补清（不会误判为外部实例）`,
        );
        // 即使停用账号不再重新挂载，也在后台按退避节奏最多重试 4 次，确保残留连接彻底摘除
        const retryDelays = [3000, 5000, 8000, 12000];
        const scheduleRetry = (attempt: number): void => {
          if (attempt >= retryDelays.length) return;
          forkRec.retryTimer = setTimeout(() => {
            forkRec.retryTimer = undefined;
            if (managedForks.get(satoriId) !== forkRec || forkRec.state !== 'lingering') return;
            void withSatoriLock(satoriId, async () => {
              if (managedForks.get(satoriId) !== forkRec || forkRec.state !== 'lingering') return;
              try { await disposeManagedFork(); } catch { /* ignore */ }
              if (!hasLiveBotWithSatoriId(root, satoriId)) {
                managedForks.delete(satoriId);
                logger.info(`[telegram-host] 后台补清已完成（第 ${attempt + 1} 次）：${satoriId} 已从 root.bots 摘除`);
              } else if (attempt + 1 < retryDelays.length) {
                scheduleRetry(attempt + 1);
              } else {
                logger.warn(`[telegram-host] ${satoriId} 后台补清重试耗尽仍残留在 root.bots，建议重启宿主`);
              }
            });
          }, retryDelays[attempt]);
          forkRec.retryTimer.unref?.();
        };
        scheduleRetry(0);
      } else {
        if (managedForks.get(satoriId) === forkRec) {
          managedForks.delete(satoriId);
        }
        logger.info(`[telegram-host] 已完成 ${satoriId} 断开与卸载清理`);
      }
    };
    forkRec.dispose = cleanupFork;
    managedForks.set(satoriId, forkRec);

    logger.info(
      `[telegram-host] 已挂载 Telegram 适配器 ${satoriId}（模式=${modeDesc}，通路=${proxyDisplay}）`,
    );

    let disposed = false;
    return {
      satoriId,
      botId,
      proxyDisplay,
      reusedExternal: false,
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        await withSatoriLock(satoriId, cleanupFork);
      },
    };
  });
}
