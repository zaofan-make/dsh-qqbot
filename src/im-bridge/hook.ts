/**
 * 官方 DSH IM 栈双路劫持与认领桥接器（P0 Hook Spike）
 *
 * 核心不变量（见 docs/未完成/CHANNEL-ADAPTER-DESIGN.md v4）：
 * 1. 默认零开销：未配置认领（config.officialImClaims / env DSH_QQBOT_CLAIM_IM）且未开启探测时立即 no-op。
 * 2. 枚举优先走 `rootOf(ctx).get('imConnector')`，回退 `rootOf(ctx).bots`。
 * 3. QQ 同 appId 双连互斥：绝不允许同时通过官方栈认领已由本插件自研 SDK 连接的 QQ appId。
 * 4. 压赢 `im-session-commands`：`im/message` 挂载 `{ prepend: true }`，并在 `ready` / `loader.await()` /
 *    macrotask / `im` 服务就绪时重新置顶（先注销再 `prepend: true`），确保排在官方命令插件之前。
 * 5. 双路挂载 + 派发期仲裁：`im/message` 主路返回 `{ kind: 'handled', by: 'im-qqbot' }` 不调 `next()` 彻底
 *    阻断官方单会话 `ImDispatcher`；`message` 兜底路派发期查 `root.get('im')` 动态让流。
 * 6. 绝不自动 `ctx.im.sessions.reset()`；按需可选补挂无 `dispatch` 的补充 `source` 并在卸载时撤回。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import type { DshAgentRegistry } from '../session/index.js';
import { rootOf } from '../shared/root-ctx.js';
import { fromImMessageEvent, fromSatoriSession, parseSatoriBotId } from './envelope.js';
import { ClaimedBotRuntime } from './runner.js';
import type {
  DiscoveredOfficialBot,
  ImConnectorLike,
  ImMessageEventLike,
  ImOutcomeLike,
  ImServiceLike,
  SatoriSessionLike,
} from './types.js';

export interface InstallOfficialImBridgeOptions {
  /** 本插件自研 SDK 正在使用的 QQ appId 集合（用于 QQ 双连碰撞防护） */
  activeQqAppIds?: readonly string[];
  /** 显式覆盖认领列表（测试或手动调用） */
  claimsOverride?: readonly string[];
  /** 是否在官方 bot 为「仅主人」时自动补挂无 dispatch 的补充 source */
  provideSupplementalSource?: boolean;
  /** 读取环境变量的源（测试可注入） */
  env?: NodeJS.ProcessEnv;
}

export interface OfficialImBridgeHandle {
  readonly active: boolean;
  claimedIds(): string[];
  listDiscoveredBots(): DiscoveredOfficialBot[];
  rePrepend(): void;
  dispose(): Promise<void>;
}

/** 同一根 Context 仅挂载一套桥接器，避免多 QQ 实例重复劫持 */
const installedByRoot = new WeakMap<object, OfficialImBridgeHandle>();

/** 解析要认领的官方机器人 satoriId 列表（如 `lark:cli_abab8382cb381bcd`） */
export function parseOfficialImClaims(
  config: Pick<ImQQBotConfig, 'officialImClaims'>,
  env: NodeJS.ProcessEnv = process.env,
  claimsOverride?: readonly string[],
): string[] {
  const raw: string[] = [];
  if (Array.isArray(claimsOverride)) {
    raw.push(...claimsOverride);
  }
  if (Array.isArray(config.officialImClaims)) {
    raw.push(...config.officialImClaims);
  }
  const envVal = String(env.DSH_QQBOT_CLAIM_IM ?? '').trim();
  if (envVal) {
    raw.push(...envVal.split(/[,;\s]+/));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const cleaned = String(item ?? '').trim();
    if (!cleaned || !cleaned.includes(':')) continue;
    const { platform, selfId } = parseSatoriBotId(cleaned);
    if (!platform || platform === 'unknown' || !selfId) continue;
    const norm = `${platform}:${selfId}`;
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/** 检测 QQ 同 appId 双连碰撞：绝不允许自研 QQ SDK 与官方 QQ 连接器同连一个 appId */
export function checkQqAppIdCollision(
  satoriId: string,
  activeQqAppIds: readonly string[],
): string | undefined {
  const { platform, selfId } = parseSatoriBotId(satoriId);
  if (platform !== 'qq') return undefined;
  const normalized = new Set(activeQqAppIds.map((x) => String(x ?? '').trim()).filter(Boolean));
  if (normalized.has(selfId)) {
    return `拒绝认领官方 QQ 机器人 ${satoriId}：该 appId 已由本插件自研 QQ SDK 连接，双连会被腾讯网关互踢`;
  }
  return undefined;
}

type RootLike = {
  get?: (name: string) => unknown;
  bots?: Array<{ id?: string; platform?: string; selfId?: string; status?: unknown; sendMessage?: (...args: unknown[]) => Promise<unknown> }>;
  on?: (event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean; global?: boolean }) => (() => void) | void;
};

function getRoot(ctx: Context): RootLike {
  return rootOf(ctx) as unknown as RootLike;
}

/** 枚举当前宿主中的官方 IM 机器人（优先 `imConnector`，回退 `root.bots`） */
export function discoverOfficialBots(ctx: Context): DiscoveredOfficialBot[] {
  const root = getRoot(ctx);
  const found: DiscoveredOfficialBot[] = [];
  const seen = new Set<string>();

  const connector = root.get?.('imConnector') as ImConnectorLike | undefined;
  if (connector && typeof connector.list === 'function') {
    try {
      const list = connector.list() ?? [];
      for (const b of list) {
        if (!b?.satoriId) continue;
        const { platform, selfId } = parseSatoriBotId(b.satoriId);
        const rawState = typeof connector.state === 'function' ? connector.state(b.id) : undefined;
        const stateStr = typeof rawState === 'string'
          ? rawState
          : (rawState && typeof rawState === 'object' ? String(rawState.status ?? 'unknown') : 'unknown');
        const users = Array.isArray(b.access?.users) ? b.access!.users : [];
        const chats = Array.isArray(b.access?.chats) ? b.access!.chats : [];
        const accessMode: DiscoveredOfficialBot['accessMode'] =
          b.access === undefined ? 'unknown' : (users.length === 0 && chats.length === 0 ? 'all' : 'restricted');
        seen.add(b.satoriId);
        found.push({
          source: 'imConnector',
          id: b.id,
          satoriId: b.satoriId,
          platform: b.platform || platform,
          selfId: b.appId || selfId,
          ...(b.label ? { label: b.label } : {}),
          enabled: b.enabled !== false,
          state: stateStr,
          accessMode,
          ...(users.length > 0 ? { restrictedUsers: users } : {}),
          ...(chats.length > 0 ? { restrictedChats: chats } : {}),
          ...(typeof b.access?.writable === 'boolean' ? { writable: b.access.writable } : {}),
        });
      }
    } catch { /* ignore connector read errors */ }
  }

  const bots = Array.isArray(root.bots) ? root.bots : [];
  for (const b of bots) {
    const satoriId = String(b?.id || (b?.platform && b?.selfId ? `${b.platform}:${b.selfId}` : '')).trim();
    if (!satoriId || seen.has(satoriId)) continue;
    const { platform, selfId } = parseSatoriBotId(satoriId);
    seen.add(satoriId);
    found.push({
      source: 'satoriBots',
      id: satoriId,
      satoriId,
      platform: String(b?.platform || platform),
      selfId: String(b?.selfId || selfId),
      enabled: true,
      state: String(b?.status ?? 'online'),
      accessMode: 'unknown',
    });
  }

  return found;
}

/** 安装官方 IM 桥接器（幂等：同一根 Context 只挂一次） */
export function installOfficialImBridge(
  ctx: Context,
  agents: DshAgentRegistry,
  baseConfig: ImQQBotConfig,
  logger: Logger,
  opts: InstallOfficialImBridgeOptions = {},
): OfficialImBridgeHandle {
  const root = getRoot(ctx);
  const existing = installedByRoot.get(root as object);
  if (existing) return existing;

  const env = opts.env ?? process.env;
  const discoverOnly = String(env.DSH_QQBOT_IM_DISCOVER ?? '').trim() === '1';
  const rawClaims = parseOfficialImClaims(baseConfig, env, opts.claimsOverride);
  const activeQqAppIds = opts.activeQqAppIds ?? (baseConfig.appId ? [baseConfig.appId] : []);

  const claims: string[] = [];
  for (const id of rawClaims) {
    const collision = checkQqAppIdCollision(id, activeQqAppIds);
    if (collision) {
      logger.warn(`[im-bridge] ${collision}`);
      continue;
    }
    claims.push(id);
  }

  if (claims.length === 0 && !discoverOnly) {
    return {
      active: false,
      claimedIds: () => [],
      listDiscoveredBots: () => discoverOfficialBots(ctx),
      rePrepend: () => {},
      dispose: async () => {},
    };
  }

  const getIm = (): ImServiceLike | undefined => {
    try { return root.get?.('im') as ImServiceLike | undefined; } catch { return undefined; }
  };

  const getFallbackBotById = (satoriId: string) => () => {
    const bots = Array.isArray(root.bots) ? root.bots : [];
    return bots.find((b) => String(b?.id || `${b?.platform}:${b?.selfId}`) === satoriId);
  };

  const runtimes = new Map<string, ClaimedBotRuntime>();
  const supplementalSources = new Map<string, () => void>();
  const disposers: Array<() => void> = [];
  let disposed = false;

  const discovered = discoverOfficialBots(ctx);
  if (discovered.length > 0) {
    logger.info(
      `[im-bridge] 发现 ${discovered.length} 个官方 IM 机器人: `
      + discovered.map((b) => `${b.label || b.satoriId}(${b.satoriId}, state=${b.state}, access=${b.accessMode})`).join(', '),
    );
  } else {
    logger.info('[im-bridge] 当前未发现官方 IM 机器人（若官方 IM 稍后加载，将自动感知）');
  }

  const wantSupplementalSource = opts.provideSupplementalSource === true
    || baseConfig.officialImProvideSource === true
    || String(env.DSH_QQBOT_CLAIM_IM_SOURCE ?? '').trim() === '1';

  const ensureSupplementalSources = (): void => {
    if (disposed || !wantSupplementalSource) return;
    const im = getIm();
    if (!im?.sources || typeof im.sources.provide !== 'function') return;
    const latest = discoverOfficialBots(ctx);
    for (const satoriId of claims) {
      if (supplementalSources.has(satoriId)) continue;
      const botInfo = latest.find((b) => b.satoriId === satoriId);
      if (botInfo && botInfo.accessMode === 'restricted') {
        const sourceId = `qqbot-claim:${satoriId}`;
        try {
          if (im.sources.get?.(sourceId)) continue;
          const withdraw = im.sources.provide({
            id: sourceId,
            bot: satoriId,
            writable: true,
            store: 'all',
          });
          supplementalSources.set(satoriId, withdraw);
          logger.info(`[im-bridge] 已为受限机器人 ${satoriId} 补挂无 dispatch 补充准入规则 (${sourceId})`);
        } catch (err) {
          logger.warn(`[im-bridge] 补挂补充准入规则失败 (${satoriId}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  };

  for (const satoriId of claims) {
    const { platform, selfId } = parseSatoriBotId(satoriId);
    const botInfo = discovered.find((b) => b.satoriId === satoriId);
    if (botInfo?.accessMode === 'restricted' && !wantSupplementalSource) {
      logger.warn(
        `[im-bridge] 注意：官方机器人 ${botInfo.label || satoriId} (${satoriId}) 当前准入为受限模式`
        + `（users=${JSON.stringify(botInfo.restrictedUsers ?? [])}, chats=${JSON.stringify(botInfo.restrictedChats ?? [])}），`
        + `未放行的消息不会进入 im/message；如需全员放行请在官方设置切为「所有人」或设 DSH_QQBOT_CLAIM_IM_SOURCE=1。`,
      );
    }
    const rt = new ClaimedBotRuntime({
      ctx,
      agents,
      baseConfig,
      satoriId,
      platform,
      selfId,
      label: botInfo?.label,
      getIm,
      getFallbackBot: getFallbackBotById(satoriId),
      logger,
    });
    runtimes.set(satoriId, rt);
    logger.info(`[im-bridge] 已认领官方机器人 ${botInfo?.label || satoriId} (${satoriId}) → 独立会话前缀 im:${platform}:${selfId}:*`);
  }

  // ── 主路挂载：`im/message` waterfall（prepend: true + 启动稳定后重新置顶压赢 im-session-commands）──
  let offImMessage: (() => void) | undefined;
  const onImMessage = async (
    event: ImMessageEventLike,
    next: () => Promise<ImOutcomeLike>,
  ): Promise<ImOutcomeLike> => {
    if (disposed || !event?.message) return await next();
    const botId = String(event.message.chat?.bot ?? event.bot?.id ?? '').trim();
    const rt = runtimes.get(botId);
    if (!rt) return await next();

    try {
      const envObj = fromImMessageEvent(event);
      await rt.handleEnvelope(envObj);
    } catch (err) {
      logger.error(`[im-bridge] 处理官方消息异常 (${botId}): ${err instanceof Error ? err.message : String(err)}`);
    }
    // 绝不调 next()：彻底阻断官方 im-session-commands 与单会话 ImDispatcher
    return { kind: 'handled', by: 'im-qqbot' };
  };

  const rePrepend = (): void => {
    if (disposed || claims.length === 0) return;
    if (typeof root.on !== 'function') return;
    try { offImMessage?.(); } catch { /* ignore */ }
    const off = root.on('im/message', onImMessage as (...args: unknown[]) => unknown, { prepend: true });
    offImMessage = typeof off === 'function' ? off : undefined;
    ensureSupplementalSources();
  };

  if (claims.length > 0) {
    rePrepend();

    // 1) Cordis ready 时重新置顶
    if (typeof root.on === 'function') {
      const offReady = root.on('ready', () => { rePrepend(); });
      if (typeof offReady === 'function') disposers.push(offReady);

      // 2) `im` / `imConnector` 晚到挂载时重新置顶并尝试补挂补充规则
      const offSvc = root.on('internal/service', (name: unknown) => {
        if (name === 'im' || name === 'imConnector') {
          rePrepend();
        }
      });
      if (typeof offSvc === 'function') disposers.push(offSvc);
    }

    // 3) 对齐 dsh-im 自身释放闸门：loader.await() 完成后、dsh-im 的 setTimeout(..., 0) 之前重新置顶！
    const loader = root.get?.('loader') as { await?: () => Promise<unknown> } | undefined;
    if (loader && typeof loader.await === 'function') {
      void loader.await().then(
        () => { rePrepend(); },
        () => { rePrepend(); },
      );
    } else {
      const t = setTimeout(() => { rePrepend(); }, 0);
      t.unref?.();
      disposers.push(() => clearTimeout(t));
    }

    // ── 兜底挂载：纯 im-core 的 `message` 事件（派发期动态探测 dsh-im，存在即让流，零双份处理）──
    if (typeof root.on === 'function') {
      const offSatori = root.on('message', (session: unknown) => {
        if (disposed) return;
        // 派发期仲裁：只要宿主挂载了 dsh-im，一律由 im/message 主路接管
        if (getIm()) return;
        const s = session as SatoriSessionLike | undefined;
        if (!s) return;
        const botId = String(s.bot?.id || (s.platform && s.selfId ? `${s.platform}:${s.selfId}` : '')).trim();
        const rt = runtimes.get(botId);
        if (!rt) return;
        const envObj = fromSatoriSession(s);
        void rt.handleEnvelope(envObj).catch((err) => {
          logger.error(`[im-bridge] im-core 兜底处理异常 (${botId}): ${err instanceof Error ? err.message : String(err)}`);
        });
      });
      if (typeof offSatori === 'function') disposers.push(offSatori);
    }
  }

  // 监听官方连接器机器人变更（如运行时扫码新加或切换准入范围）
  try {
    const connector = root.get?.('imConnector') as ImConnectorLike | undefined;
    if (connector && typeof connector.observe === 'function') {
      const offObserve = connector.observe(() => {
        if (!disposed) ensureSupplementalSources();
      });
      if (typeof offObserve === 'function') disposers.push(offObserve);
    }
  } catch { /* ignore */ }

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    installedByRoot.delete(root as object);
    try { offImMessage?.(); } catch { /* ignore */ }
    offImMessage = undefined;
    for (const off of disposers.splice(0)) {
      try { off(); } catch { /* ignore */ }
    }
    for (const withdraw of supplementalSources.values()) {
      try { withdraw(); } catch { /* ignore */ }
    }
    supplementalSources.clear();
    await Promise.allSettled([...runtimes.values()].map((rt) => rt.dispose()));
    runtimes.clear();
  };

  // 随插件生命周期自动清理
  const offCtxDispose = (ctx as unknown as { on?: (ev: string, fn: () => void) => (() => void) | void })
    .on?.('dispose', () => { void dispose(); });
  if (typeof offCtxDispose === 'function') disposers.push(offCtxDispose);

  const handle: OfficialImBridgeHandle = {
    active: claims.length > 0,
    claimedIds: () => [...claims],
    listDiscoveredBots: () => discoverOfficialBots(ctx),
    rePrepend,
    dispose,
  };
  installedByRoot.set(root as object, handle);
  return handle;
}
