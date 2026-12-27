/**
 * 官方 DSH IM 栈双路劫持与多实例认领协调器（P0 Hook Spike）
 *
 * 核心不变量（见 docs/未完成/CHANNEL-ADAPTER-DESIGN.md v4）：
 * 1. 默认零开销：未配置认领（config.officialImClaims / env DSH_QQBOT_CLAIM_IM）且未开启探测时立即 no-op。
 * 2. 枚举优先走 `rootOf(ctx).get('imConnector')`，按真实 `ImBotState.kind` 读取状态与 `access.dispatch` / `owner`。
 * 3. 多 QQ 实例根级协调器（修复 M4）：
 *    - 所有 QQ 实例共享同一个根协调器，合并所有实例的 `activeQqAppIds` 与 `officialImClaims`；
 *    - 后挂载的 QQ 实例若带入与已认领 `qq:<appId>` 冲突的 appId，协调器立刻卸载冲突 runtime 防互踢；
 *    - 引用计数生命周期：单个 QQ 实例重载/停用不会连坐拆毁其他实例还在用的桥接器。
 * 4. 压赢 `im-session-commands`：`im/message` 挂载 `{ prepend: true }`，并在 `ready` / `loader.await()` /
 *    macrotask / `im` 服务就绪时重新置顶。
 * 5. 双路挂载 + 派发期仲裁：`im/message` 主路仅在 `handleEnvelope` 返回 `{ handled: true }` 时拦截并阻断
 *    官方 `ImDispatcher`；`message` 兜底路派发期查 `root.get('im')` 动态让流。
 * 6. 绝不自动 `ctx.im.sessions.reset()`；按需补挂无 `dispatch` 的补充 `source`（显式 `chats:[], users:[]`），
 *    且当机器人切回 `all` 或被禁用时自动撤回。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.js';
import type { Logger } from '../types.js';
import type { DshAgentRegistry } from '../session/index.js';
import { rootOf } from '../shared/root-ctx.js';
import { StartupHoldGate } from '../shared/startup-gate.js';
import { setBotOnline } from '../features/session-registry.js';
import { diagWrite } from '../shared/diag.js';
import { fromImMessageEvent, fromSatoriSession, normalizeSatoriBotId, parseSatoriBotId } from './envelope.js';
import { OfficialButtonRegistry } from './buttons.js';
import { ClaimedBotRuntime } from './runner.js';
import type {
  DiscoveredOfficialBot,
  ImButtonEventLike,
  ImCheckEventLike,
  ImConnectorLike,
  ImConnectorStateLike,
  ImCoreBotLike,
  ImMessageEventLike,
  ImOutcomeLike,
  ImPublishContextLike,
  ImReactionEventLike,
  ImSelectEventLike,
  ImServiceLike,
  SatoriSessionLike,
} from './types.js';

export interface InstallOfficialImBridgeOptions {
  /** 本实例自研 SDK 正在使用的 QQ appId 集合（跨实例合并用于 QQ 双连碰撞防护） */
  activeQqAppIds?: readonly string[];
  /** 显式覆盖认领列表（测试或手动调用） */
  claimsOverride?: readonly string[];
  /** true = 一等 `transport: 'official-im'` 账号模式（独立 settingsNs/cwd/dataRoot/outboundMode + 同步在线状态） */
  ownedByInstance?: boolean;
  /** 是否在官方 bot 为「仅主人」时自动补挂无 dispatch 的补充 source */
  provideSupplementalSource?: boolean;
  /** 是否启用启动期 hold/release 闸门（等待 loader.await() 完成后放行普通入站消息，交互回调始终豁免秒回 Toast） */
  holdUntilLoaderSettled?: boolean;
  /** 读取环境变量的源（测试可注入） */
  env?: NodeJS.ProcessEnv;
}

export interface OfficialImBridgeHandle {
  readonly active: boolean;
  claimedIds(): string[];
  listDiscoveredBots(): DiscoveredOfficialBot[];
  rePrepend(): void;
  syncLiveConfig(live: ImQQBotConfig): void;
  dispose(): Promise<void>;
}

/** 解析要认领的官方机器人 satoriId 列表（一等账号传入 claimsOverride 时严格独占，不再合并环境认领） */
export function parseOfficialImClaims(
  config: Pick<ImQQBotConfig, 'officialImClaims'>,
  env: NodeJS.ProcessEnv = process.env,
  claimsOverride?: readonly string[],
  ownedByInstance = false,
): string[] {
  const raw: string[] = [];
  if (ownedByInstance && Array.isArray(claimsOverride)) {
    raw.push(...claimsOverride);
  } else {
    if (Array.isArray(claimsOverride)) raw.push(...claimsOverride);
    if (Array.isArray(config.officialImClaims)) raw.push(...config.officialImClaims);
    const envVal = String(env.DSH_QQBOT_CLAIM_IM ?? '').trim();
    if (envVal) raw.push(...envVal.split(/[,;\s]+/));
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const norm = normalizeSatoriBotId(String(item ?? ''));
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/** 检测 QQ 同 appId 双连碰撞：绝不允许自研 QQ SDK 与官方 QQ 连接器同连一个 appId */
export function checkQqAppIdCollision(
  satoriId: string,
  activeQqAppIds: Iterable<string>,
): string | undefined {
  const { platform, selfId } = parseSatoriBotId(satoriId);
  if (platform !== 'qq') return undefined;
  for (const id of activeQqAppIds) {
    if (String(id ?? '').trim() === selfId) {
      return `拒绝认领官方 QQ 机器人 ${satoriId}：该 appId 已由本插件自研 QQ SDK 连接，双连会被腾讯网关互踢`;
    }
  }
  return undefined;
}

type RootLike = {
  get?: (name: string) => unknown;
  bots?: Array<ImCoreBotLike & { status?: unknown }>;
  on?: (event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean; global?: boolean }) => (() => void) | void;
};

function getRoot(ctx: Context): RootLike {
  return rootOf(ctx) as unknown as RootLike;
}

/** 按官方 `@deepseek-ai/dsh-im-connector` 真实判别联合 `ImBotState`（键为 `kind`）格式化状态 */
export function formatConnectorBotState(rawState: ImConnectorStateLike | string | undefined): string {
  if (typeof rawState === 'string') return rawState || 'unknown';
  if (!rawState || typeof rawState !== 'object') return 'unknown';
  const obj = rawState as { kind?: string; status?: number | string; error?: string };
  const kind = typeof obj.kind === 'string' && obj.kind.trim() ? obj.kind.trim() : '';
  if (kind) {
    if (kind === 'failed' && obj.error) return `failed(${obj.error})`;
    if (kind === 'running' && obj.status !== undefined) return `running(${String(obj.status)})`;
    return kind;
  }
  if (obj.status !== undefined) return String(obj.status);
  return 'unknown';
}

/** 将 Satori / im-core 数字 Status 枚举或字符串状态归一化为统一可读文本 */
function formatSatoriBotStatus(rawStatus: unknown): string {
  if (typeof rawStatus === 'number') {
    switch (rawStatus) {
      case 0: return 'offline';
      case 1: return 'online';
      case 2: return 'connecting';
      case 3: return 'disconnecting';
      case 4: return 'reconnecting';
      default: return `status(${rawStatus})`;
    }
  }
  const s = String(rawStatus ?? '').trim();
  if (!s) return 'online';
  if (/^[0-4]$/.test(s)) return formatSatoriBotStatus(Number(s));
  return s;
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
        const normId = normalizeSatoriBotId(b.satoriId) || b.satoriId;
        const { platform, selfId } = parseSatoriBotId(normId);
        const rawState = typeof connector.state === 'function' ? connector.state(b.id) : undefined;
        const stateStr = formatConnectorBotState(rawState);
        const users = Array.isArray(b.access?.users) ? b.access!.users : [];
        const chats = Array.isArray(b.access?.chats) ? b.access!.chats : [];
        const accessMode: DiscoveredOfficialBot['accessMode'] =
          b.access === undefined ? 'unknown' : (users.length === 0 && chats.length === 0 ? 'all' : 'restricted');
        seen.add(normId);
        found.push({
          source: 'imConnector',
          id: b.id,
          satoriId: normId,
          platform: b.platform || platform,
          selfId: b.appId || selfId,
          ...(b.label ? { label: b.label } : {}),
          ...(b.owner ? { owner: b.owner } : {}),
          enabled: b.enabled !== false,
          state: stateStr,
          accessMode,
          ...(users.length > 0 ? { restrictedUsers: users } : {}),
          ...(chats.length > 0 ? { restrictedChats: chats } : {}),
          ...(typeof b.access?.writable === 'boolean' ? { writable: b.access.writable } : {}),
          ...(b.access?.dispatch ? { dispatch: b.access.dispatch } : {}),
        });
      }
    } catch { /* ignore connector read errors */ }
  }

  const bots = Array.isArray(root.bots) ? root.bots : [];
  for (const b of bots) {
    const rawId = String(b?.id || (b?.platform && b?.selfId ? `${b.platform}:${b.selfId}` : '')).trim();
    const satoriId = normalizeSatoriBotId(rawId) || rawId;
    if (!satoriId || seen.has(satoriId)) continue;
    const { platform, selfId } = parseSatoriBotId(satoriId);
    const botAny = b as unknown as {
      user?: { name?: string };
      username?: string;
    };
    const fallbackLabel = String(botAny?.user?.name || (botAny?.username ? `@${botAny.username}` : '')).trim();
    seen.add(satoriId);
    found.push({
      source: 'satoriBots',
      id: satoriId,
      satoriId,
      platform: String(b?.platform || platform),
      selfId: String(b?.selfId || selfId),
      ...(fallbackLabel ? { label: fallbackLabel } : {}),
      enabled: true,
      state: formatSatoriBotStatus(b?.status),
      accessMode: 'unknown',
    });
  }

  return found;
}

interface MemberRegistration {
  id: number;
  ctx: Context;
  agents: DshAgentRegistry;
  baseConfig: ImQQBotConfig;
  logger: Logger;
  env: NodeJS.ProcessEnv;
  qqAppIds: Set<string>;
  claims: Set<string>;
  wantSupplementalSource: boolean;
  disposed: boolean;
}

/** 根级多实例协调器：统一维护所有 QQ 实例的碰撞表、合并认领与引用计数生命周期 */
class RootImBridgeCoordinator {
  private readonly members = new Map<number, MemberRegistration>();
  private readonly runtimes = new Map<string, { runtime: ClaimedBotRuntime; ownerMemberId: number }>();
  private readonly supplementalSources = new Map<string, () => void>();
  private readonly disposers: Array<() => void> = [];
  private readonly startupGate = new StartupHoldGate({
    maxQueued: 50,
    maxWaitMs: 15_000,
    onWarn: (msg) => { this.logWarn(msg, this.primaryLogger()); },
  });
  private offImMessage: (() => void) | undefined;
  private offConnectorObserve: (() => void) | undefined;
  private observedConnector: ImConnectorLike | undefined;
  private nextMemberId = 1;
  private hooksInstalled = false;
  private startupHoldRequested = false;
  private loaderSettled = false;
  private disposed = false;

  constructor(private readonly root: RootLike) {}

  private logInfo(msg: string, logger?: Logger): void {
    logger?.info?.(msg);
    console.log(msg);
    try { diagWrite('qqbot-boot-diag', msg); } catch { /* ignore */ }
  }

  private logWarn(msg: string, logger?: Logger): void {
    logger?.warn?.(msg);
    console.warn(msg);
    try { diagWrite('qqbot-boot-diag', msg); } catch { /* ignore */ }
  }

  private logError(msg: string, logger?: Logger): void {
    logger?.error?.(msg);
    console.error(msg);
    try { diagWrite('qqbot-boot-diag', msg); } catch { /* ignore */ }
  }

  private primaryLogger(): Logger | undefined {
    for (const m of this.members.values()) return m.logger;
    return undefined;
  }

  private allActiveQqAppIds(): Set<string> {
    const out = new Set<string>();
    for (const m of this.members.values()) {
      for (const id of m.qqAppIds) out.add(id);
    }
    const standalone = activeQqAppIdsByRoot.get(this.root as object);
    if (standalone) {
      for (const ids of standalone.values()) {
        for (const id of ids) out.add(id);
      }
    }
    return out;
  }

  /** 实时核验所有活跃自研 QQ appId，若与已认领官方 QQ 冲突立即撤销防双连互踢 */
  public enforceQqCollisionGuard(logger?: Logger): void {
    const allQqIds = this.allActiveQqAppIds();
    for (const [claimedId, entry] of [...this.runtimes.entries()]) {
      const collision = checkQqAppIdCollision(claimedId, allQqIds);
      if (collision) {
        this.logWarn(`[im-bridge] ${collision}（已实时撤回认领）`, logger ?? this.primaryLogger());
        this.runtimes.delete(claimedId);
        try { setBotOnline(entry.runtime.settingsNs, false); } catch { /* ignore */ }
        void entry.runtime.dispose().catch(() => {});
        const withdraw = this.supplementalSources.get(claimedId);
        if (withdraw) {
          try { withdraw(); } catch { /* ignore */ }
          this.supplementalSources.delete(claimedId);
        }
      }
    }
  }

  private wantSupplementalSourceFor(satoriId: string): boolean {
    const entry = this.runtimes.get(satoriId);
    if (!entry) return false;
    const owner = this.members.get(entry.ownerMemberId);
    return Boolean(owner && owner.wantSupplementalSource && owner.claims.has(satoriId));
  }

  private anyWantSupplementalSource(): boolean {
    for (const m of this.members.values()) {
      if (m.wantSupplementalSource) return true;
    }
    return false;
  }

  private getIm(): ImServiceLike | undefined {
    try { return this.root.get?.('im') as ImServiceLike | undefined; } catch { return undefined; }
  }

  private getFallbackBotById(satoriId: string): () => ImCoreBotLike | undefined {
    return () => {
      const bots = Array.isArray(this.root.bots) ? this.root.bots : [];
      return bots.find((b) => {
        const rawId = String(b?.id || (b?.platform && b?.selfId ? `${b.platform}:${b.selfId}` : ''));
        return normalizeSatoriBotId(rawId) === satoriId;
      });
    };
  }

  private bindConnectorObserveIfNeeded(): void {
    if (this.disposed) return;
    try {
      const connector = this.root.get?.('imConnector') as ImConnectorLike | undefined;
      if (!connector || typeof connector.observe !== 'function') return;
      if (this.observedConnector === connector) return;
      try { this.offConnectorObserve?.(); } catch { /* ignore */ }
      this.observedConnector = connector;
      const off = connector.observe(() => {
        if (!this.disposed) {
          this.syncSupplementalSources();
          this.syncOnlineStates();
        }
      });
      this.offConnectorObserve = typeof off === 'function' ? off : undefined;
    } catch { /* ignore */ }
  }

  /** 同步每个被认领官方机器人的在线绿点状态到 session-registry（供账号页展示） */
  private syncOnlineStates(): void {
    if (this.disposed) return;
    const discovered = discoverOfficialBots(this.root as unknown as Context);
    for (const [satoriId, entry] of this.runtimes.entries()) {
      const info = discovered.find((b) => b.satoriId === satoriId);
      const isOnline = Boolean(info && info.enabled && /^running\b|^online\b/i.test(info.state));
      try { setBotOnline(entry.runtime.settingsNs, isOnline); } catch { /* ignore */ }
    }
  }

  /** 按当前 imConnector 状态动态增挂/撤回无 dispatch 补充准入规则 */
  private syncSupplementalSources(): void {
    if (this.disposed) return;
    const im = this.getIm();
    const canProvide = Boolean(im?.sources && typeof im.sources.provide === 'function');
    const discovered = discoverOfficialBots(this.root as unknown as Context);

    const existingExternalSourceBots = new Set<string>();
    let canEnumerateSources = false;
    try {
      const srcObj = im?.sources as unknown as {
        list?: () => Iterable<{ id?: string; bot?: string }>;
        all?: () => Iterable<{ id?: string; bot?: string }>;
        values?: () => Iterable<{ id?: string; bot?: string }>;
      } | undefined;
      const enumFn = srcObj?.list ?? srcObj?.all ?? srcObj?.values;
      if (typeof enumFn === 'function') {
        const iter = enumFn.call(srcObj);
        if (iter) {
          for (const s of iter) {
            const id = String(s?.id ?? '');
            const b = normalizeSatoriBotId(String(s?.bot ?? ''));
            if (b && !id.startsWith('qqbot-claim:')) existingExternalSourceBots.add(b);
          }
          canEnumerateSources = true;
        }
      }
    } catch {
      canEnumerateSources = false;
    }

    for (const satoriId of this.runtimes.keys()) {
      const botInfo = discovered.find((b) => b.satoriId === satoriId);
      const wantThisBot = this.wantSupplementalSourceFor(satoriId);
      // 两类官方机器人需由本插件补挂无 dispatch 的 im.sources 准入规则（严格按该 bot 所属成员开关判定，不跨成员扩权）：
      // 1. imConnector 受限模式（restricted，受该 bot 成员的 officialImProvideSource 控制）；
      // 2. 不经 imConnector 直接挂入 root.bots 的独立官方适配器（如 Telegram 适配器，source === 'satoriBots'）：
      //    仅在可成功枚举宿主 im.sources 且确认不存在任何外部准入规则（或该 bot 所属成员显式开启 officialImProvideSource）时补挂；
      //    若无法枚举 im.sources 则 fail-closed，避免盲目扩权覆盖管理员策略。
      const hasExternalSource = !canEnumerateSources || existingExternalSourceBots.has(satoriId);
      const shouldHave = canProvide && Boolean(
        botInfo && botInfo.enabled && (
          (botInfo.source === 'satoriBots' && (!hasExternalSource || wantThisBot))
          || (wantThisBot && botInfo.accessMode === 'restricted')
        ),
      );
      const existingWithdraw = this.supplementalSources.get(satoriId);

      if (shouldHave && !existingWithdraw) {
        const sourceId = `qqbot-claim:${satoriId}`;
        try {
          if (im!.sources!.get?.(sourceId)) continue;
          const withdraw = im!.sources!.provide({
            id: sourceId,
            bot: satoriId,
            chats: [],
            users: [],
            writable: true,
            store: 'all',
          });
          this.supplementalSources.set(satoriId, withdraw);
          const why = botInfo?.source === 'satoriBots' ? '独立官方适配器机器人' : '受限机器人';
          this.logInfo(`[im-bridge] 已为${why} ${satoriId} 补挂无 dispatch 补充准入规则 (${sourceId})`, this.primaryLogger());
        } catch (err) {
          this.logWarn(
            `[im-bridge] 补挂补充准入规则失败 (${satoriId}): ${err instanceof Error ? err.message : String(err)}`,
            this.primaryLogger(),
          );
        }
      } else if (!shouldHave && existingWithdraw) {
        try { existingWithdraw(); } catch { /* ignore */ }
        this.supplementalSources.delete(satoriId);
        this.logInfo(`[im-bridge] 已自动撤回补充准入规则 (qqbot-claim:${satoriId})`, this.primaryLogger());
      }
    }

    // 清理已不再认领的残留补充规则
    for (const [satoriId, withdraw] of [...this.supplementalSources.entries()]) {
      if (!this.runtimes.has(satoriId)) {
        try { withdraw(); } catch { /* ignore */ }
        this.supplementalSources.delete(satoriId);
      }
    }
  }

  private readonly onImMessage = async (
    event: ImMessageEventLike,
    next: () => Promise<ImOutcomeLike>,
  ): Promise<ImOutcomeLike> => {
    if (this.disposed || !event?.message) return await next();
    const rawBotId = String(event.message.chat?.bot ?? event.bot?.id ?? '').trim();
    const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
    const entry = this.runtimes.get(botId);
    if (!entry) return await next();

    // 防自身回声死循环（无论 dsh-im 版本是否经 im/message 派发自身出站，入口直接忽略）
    if (event.message.via === 'self' || event.message.sender?.self === true) {
      return { kind: 'ignored' };
    }

    // 启动期 hold/release 闸门：按 botId 独立桶等待宿主 Loader 完成组装再放行普通消息（交互回调绝不阻塞）
    let activeEntry = entry;
    if (this.startupGate.isHolding) {
      const gate = await this.startupGate.waitForRelease(botId);
      if (this.disposed || gate === 'disposed') {
        // 与函数入口 disposed 分支保持一致：让流给上游 next()，不吞掉消息
        return await next();
      }
      if (gate === 'overflow') {
        return { kind: 'ignored', reason: 'startup-queue-overflow' };
      }
      // 等待结束后重新读取最新 runtime，防止启动期间热重载替换后误派发给已销毁旧实例
      const liveEntry = this.runtimes.get(botId);
      if (!liveEntry) return await next();
      activeEntry = liveEntry;
    }

    try {
      const liveBot = (Array.isArray(this.root.bots) ? this.root.bots : []).find((b) => {
        const bid = normalizeSatoriBotId(String(b?.id || (b?.platform && b?.selfId ? `${b.platform}:${b.selfId}` : '')));
        return bid === botId;
      }) as { username?: string; user?: { name?: string } } | undefined;
      const extraHints = [liveBot?.username, liveBot?.user?.name].filter((s): s is string => Boolean(s && s.trim()));
      const envObj = fromImMessageEvent(event, activeEntry.runtime.label, extraHints);
      const res = await activeEntry.runtime.handleEnvelope(envObj);
      if (!res.handled) return await next();
      return { kind: 'handled', by: 'im-qqbot' };
    } catch (err) {
      const msg = err instanceof Error ? (err.stack || err.message) : String(err);
      this.logError(`[im-bridge] 处理官方消息异常 (${botId}): ${msg}`, this.primaryLogger());
      // 抛错时不假装 handled，避免无声吞掉可重试故障；交回 dsh-im 记日志并按策略处理
      throw err;
    }
  };

  /** 处理 `dsh-im` 派发的 `im/button` 交互按钮点击事件 */
  private readonly onImButton = (event: ImButtonEventLike): void => {
    if (this.disposed || !event?.id || !event?.chat) return;
    if (event.user?.self === true) return;
    const rawBotId = String(event.chat.bot ?? event.bot?.id ?? '').trim();
    const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
    const entry = this.runtimes.get(botId);
    if (!entry) return;
    const buttonId = String(event.id);
    // 严格隔离红线：非本插件前缀按钮绝不响应（含启动闸门期间，避免劫持宿主或其他插件的一次性回调通道）
    if (!OfficialButtonRegistry.isOurs(buttonId)) return;
    // 🔴 启动闸门豁免交互回调：飞书/TG/Discord 有 1.5s~3s 回调硬超时，严禁扣留排队，直接秒回 Toast
    if (this.startupGate.isHolding) {
      try {
        void Promise.resolve(event.raw?.respond?.({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } })).catch(() => {});
      } catch { /* ignore */ }
      return;
    }
    const refEventId = (() => {
      const r = event.raw?.referrer as { event_id?: unknown; header?: { event_id?: unknown }; token?: unknown } | undefined;
      const cand = r?.event_id ?? r?.header?.event_id ?? r?.token;
      return typeof cand === 'string' && cand.trim() ? cand.trim() : undefined;
    })();
    entry.runtime.handleButtonClick({
      buttonId: String(event.id),
      chatKey: String(event.chat.key || `${botId}|${event.chat.ref?.id ?? ''}`),
      chatType: event.chat.ref?.type,
      chatName: event.chat.ref?.name,
      parentChatKey: event.chat.parent,
      parentPeerId: event.chat.ref?.parent?.id,
      rootMessageKey: event.chat.rootMessage,
      userId: String(event.user?.id ?? ''),
      userName: event.user?.name,
      messageId: event.raw?.message?.id,
      messageKey: event.message?.key,
      eventId: refEventId,
      time: event.time ?? event.raw?.time,
      values: event.values ?? event.raw?.values,
      referrer: event.raw?.referrer,
      via: 'dsh-im',
      raw: event,
      respond: event.raw?.respond,
    });
  };

  /**
   * 兜底处理 `im-core` 直接派发的 `interaction/button` 事件：
   * 与 `message` 兜底路保持同一不变量——存在 `dsh-im` 时直接让流给 `im/button`，
   * 避免绕过 `dsh-im` 的 `admitsChat` / `source.users` 准入限制；仅在无 `dsh-im` 的纯 `im-core` 宿主体内生效。
   */
  private readonly onInteractionButton = (session: SatoriSessionLike): void => {
    if (this.disposed || !session) return;
    if (this.getIm()) return;
    const btn = session.button ?? session.event?.button;
    if (!btn?.id) return;
    if (btn.user?.self === true) return;
    const rawBotId = String(
      btn.bot?.id
      || session.bot?.id
      || (session.platform && session.selfId ? `${session.platform}:${session.selfId}` : ''),
    ).trim();
    const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
    const entry = this.runtimes.get(botId);
    if (!entry) return;
    // 严格隔离红线：非本插件前缀按钮绝不响应
    if (!OfficialButtonRegistry.isOurs(String(btn.id))) return;
    // 🔴 启动闸门豁免交互回调：直接秒回 Toast，绝不触发平台回调超时
    if (this.startupGate.isHolding) {
      try {
        void Promise.resolve(btn.respond?.({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } })).catch(() => {});
      } catch { /* ignore */ }
      return;
    }
    const chatId = String(btn.chat?.id ?? btn.message?.chat?.id ?? '').trim();
    if (!chatId) return;
    const chatKey = `${botId}|${chatId}`;
    const refEventId = (() => {
      if (typeof session.event?.id === 'string' && session.event.id.trim()) return session.event.id.trim();
      const r = (btn.referrer ?? session.referrer) as { event_id?: unknown; header?: { event_id?: unknown }; token?: unknown } | undefined;
      const cand = r?.event_id ?? r?.header?.event_id ?? r?.token;
      return typeof cand === 'string' && cand.trim() ? cand.trim() : undefined;
    })();
    entry.runtime.handleButtonClick({
      buttonId: String(btn.id),
      chatKey,
      chatType: btn.chat?.type ?? btn.message?.chat?.type,
      chatName: btn.chat?.name ?? btn.message?.chat?.name,
      parentPeerId: btn.chat?.parent?.id ?? btn.message?.chat?.parent?.id,
      userId: String(btn.user?.id ?? ''),
      userName: btn.user?.name,
      messageId: btn.message?.id,
      messageKey: btn.message?.id ? `${botId}|${btn.message.id}` : undefined,
      eventId: refEventId,
      time: btn.time ?? session.timestamp,
      values: btn.values,
      referrer: btn.referrer ?? session.referrer,
      via: 'im-core',
      raw: session,
      respond: btn.respond,
    });
  };

  /** 处理 `dsh-im` 派发的 `im/select` 独立下拉/多选交互事件（严格前缀隔离 + 启动闸门豁免秒回 Toast） */
  private readonly onImSelect = (event: ImSelectEventLike): void => {
    if (this.disposed || !event?.id || !event?.chat) return;
    if (event.user?.self === true) return;
    const rawBotId = String(event.chat.bot ?? event.bot?.id ?? '').trim();
    const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
    const entry = this.runtimes.get(botId);
    if (!entry) return;
    const controlId = String(event.id);
    if (!OfficialButtonRegistry.isOurSelect(controlId)) return;
    if (this.startupGate.isHolding) {
      try {
        void Promise.resolve(event.raw?.respond?.({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } })).catch(() => {});
      } catch { /* ignore */ }
      return;
    }
    const refEventId = (() => {
      const r = event.raw?.referrer as { event_id?: unknown; header?: { event_id?: unknown }; token?: unknown } | undefined;
      const cand = r?.event_id ?? r?.header?.event_id ?? r?.token;
      return typeof cand === 'string' && cand.trim() ? cand.trim() : undefined;
    })();
    entry.runtime.handleSelectEvent({
      controlId,
      values: Array.isArray(event.values) ? event.values : [],
      chatKey: String(event.chat.key || `${botId}|${event.chat.ref?.id ?? ''}`),
      chatType: event.chat.ref?.type,
      parentChatKey: event.chat.parent,
      parentPeerId: event.chat.ref?.parent?.id,
      rootMessageKey: event.chat.rootMessage,
      userId: String(event.user?.id ?? ''),
      userName: event.user?.name,
      messageId: event.raw?.message?.id,
      messageKey: event.message?.key,
      eventId: refEventId,
      time: event.time ?? event.raw?.time,
      respond: event.raw?.respond,
    });
  };

  /** 兜底处理纯 `im-core` 派发的 `interaction/select`（存在 `dsh-im` 时严格让流不绕过准入） */
  private readonly onInteractionSelect = (session: SatoriSessionLike): void => {
    if (this.disposed || !session || this.getIm()) return;
    const sel = session.select ?? session.event?.select;
    if (!sel?.id || sel.user?.self === true) return;
    const rawBotId = String(
      sel.bot?.id
      || session.bot?.id
      || (session.platform && session.selfId ? `${session.platform}:${session.selfId}` : ''),
    ).trim();
    const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
    const entry = this.runtimes.get(botId);
    if (!entry) return;
    if (!OfficialButtonRegistry.isOurSelect(String(sel.id))) return;
    if (this.startupGate.isHolding) {
      try {
        void Promise.resolve(sel.respond?.({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } })).catch(() => {});
      } catch { /* ignore */ }
      return;
    }
    const chatId = String(sel.chat?.id ?? sel.message?.chat?.id ?? '').trim();
    if (!chatId) return;
    const refEventId = (() => {
      if (typeof session.event?.id === 'string' && session.event.id.trim()) return session.event.id.trim();
      const r = (sel.referrer ?? session.referrer) as { event_id?: unknown; header?: { event_id?: unknown }; token?: unknown } | undefined;
      const cand = r?.event_id ?? r?.header?.event_id ?? r?.token;
      return typeof cand === 'string' && cand.trim() ? cand.trim() : undefined;
    })();
    entry.runtime.handleSelectEvent({
      controlId: String(sel.id),
      values: Array.isArray(sel.values) ? sel.values : [],
      chatKey: `${botId}|${chatId}`,
      chatType: sel.chat?.type ?? sel.message?.chat?.type,
      parentPeerId: sel.chat?.parent?.id ?? sel.message?.chat?.parent?.id,
      userId: String(sel.user?.id ?? ''),
      userName: sel.user?.name,
      messageId: sel.message?.id,
      messageKey: sel.message?.id ? `${botId}|${sel.message.id}` : undefined,
      eventId: refEventId,
      time: sel.time ?? session.timestamp,
      respond: sel.respond,
    });
  };

  /** 处理 `dsh-im` 派发的 `im/check` 独立复选框勾选交互事件 */
  private readonly onImCheck = (event: ImCheckEventLike): void => {
    if (this.disposed || !event?.id || !event?.chat) return;
    if (event.user?.self === true) return;
    const rawBotId = String(event.chat.bot ?? event.bot?.id ?? '').trim();
    const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
    const entry = this.runtimes.get(botId);
    if (!entry) return;
    const controlId = String(event.id);
    if (!OfficialButtonRegistry.isOurCheck(controlId)) return;
    if (this.startupGate.isHolding) {
      try {
        void Promise.resolve(event.raw?.respond?.({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } })).catch(() => {});
      } catch { /* ignore */ }
      return;
    }
    const refEventId = (() => {
      const r = event.raw?.referrer as { event_id?: unknown; header?: { event_id?: unknown }; token?: unknown } | undefined;
      const cand = r?.event_id ?? r?.header?.event_id ?? r?.token;
      return typeof cand === 'string' && cand.trim() ? cand.trim() : undefined;
    })();
    entry.runtime.handleCheckEvent({
      controlId,
      checked: event.checked === true,
      chatKey: String(event.chat.key || `${botId}|${event.chat.ref?.id ?? ''}`),
      chatType: event.chat.ref?.type,
      parentChatKey: event.chat.parent,
      parentPeerId: event.chat.ref?.parent?.id,
      rootMessageKey: event.chat.rootMessage,
      userId: String(event.user?.id ?? ''),
      userName: event.user?.name,
      messageId: event.raw?.message?.id,
      messageKey: event.message?.key,
      eventId: refEventId,
      time: event.time ?? event.raw?.time,
      respond: event.raw?.respond,
    });
  };

  /** 兜底处理纯 `im-core` 派发的 `interaction/check`（存在 `dsh-im` 时严格让流不绕过准入） */
  private readonly onInteractionCheck = (session: SatoriSessionLike): void => {
    if (this.disposed || !session || this.getIm()) return;
    const chk = session.check ?? session.event?.check;
    if (!chk?.id || chk.user?.self === true) return;
    const rawBotId = String(
      chk.bot?.id
      || session.bot?.id
      || (session.platform && session.selfId ? `${session.platform}:${session.selfId}` : ''),
    ).trim();
    const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
    const entry = this.runtimes.get(botId);
    if (!entry) return;
    if (!OfficialButtonRegistry.isOurCheck(String(chk.id))) return;
    if (this.startupGate.isHolding) {
      try {
        void Promise.resolve(chk.respond?.({ toast: { type: 'info', content: '机器人正在启动，请稍后再试' } })).catch(() => {});
      } catch { /* ignore */ }
      return;
    }
    const chatId = String(chk.chat?.id ?? chk.message?.chat?.id ?? '').trim();
    if (!chatId) return;
    const refEventId = (() => {
      if (typeof session.event?.id === 'string' && session.event.id.trim()) return session.event.id.trim();
      const r = (chk.referrer ?? session.referrer) as { event_id?: unknown; header?: { event_id?: unknown }; token?: unknown } | undefined;
      const cand = r?.event_id ?? r?.header?.event_id ?? r?.token;
      return typeof cand === 'string' && cand.trim() ? cand.trim() : undefined;
    })();
    entry.runtime.handleCheckEvent({
      controlId: String(chk.id),
      checked: chk.checked === true,
      chatKey: `${botId}|${chatId}`,
      chatType: chk.chat?.type ?? chk.message?.chat?.type,
      parentPeerId: chk.chat?.parent?.id ?? chk.message?.chat?.parent?.id,
      userId: String(chk.user?.id ?? ''),
      userName: chk.user?.name,
      messageId: chk.message?.id,
      messageKey: chk.message?.id ? `${botId}|${chk.message.id}` : undefined,
      eventId: refEventId,
      time: chk.time ?? session.timestamp,
      respond: chk.respond,
    });
  };

  /**
   * 只读观测 `dsh-im` 的 `im/publish` 瀑布流：
   * 仅对已认领机器人记录降级/部分成功诊断日志，绝不修改 `publishCtx`，始终透传 `await next()` 结果。
   */
  private readonly onImPublish = async (
    publishCtx: ImPublishContextLike,
    next: () => Promise<unknown>,
  ): Promise<unknown> => {
    const result = typeof next === 'function' ? await next() : undefined;
    if (this.disposed) return result;
    try {
      const chatKey = String(publishCtx?.chat ?? '').trim();
      const rawBotId = String(
        publishCtx?.chatInfo?.bot
        || (chatKey.includes('|') ? chatKey.slice(0, chatKey.indexOf('|')) : ''),
      ).trim();
      const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
      if (!botId || !this.runtimes.has(botId)) return result;
      const r = (result && typeof result === 'object' ? result : undefined) as {
        status?: string;
        error?: string;
        report?: { degraded?: readonly unknown[]; dropped?: readonly unknown[]; moved?: readonly unknown[] };
      } | undefined;
      if (!r) return result;
      const degradedCount = Array.isArray(r.report?.degraded) ? r.report!.degraded.length : 0;
      const droppedCount = Array.isArray(r.report?.dropped) ? r.report!.dropped.length : 0;
      if (r.status === 'partial' || degradedCount > 0 || droppedCount > 0) {
        this.primaryLogger()?.debug?.(
          `[im-bridge][publish] ${chatKey} status=${r.status ?? 'ok'} final=${publishCtx?.final !== false} degraded=${degradedCount} dropped=${droppedCount}${r.error ? ` err=${r.error}` : ''}`,
        );
      }
    } catch { /* 诊断观测绝不影响发送主链 */ }
    return result;
  };

  /**
   * 监听 `dsh-im` 的 `im/reaction` 表情回应事件：
   * 仅接管已认领机器人，绝不干扰未认领的官方原生机器人。
   */
  private readonly onImReaction = (rawEvent: unknown): void => {
    if (this.disposed || this.startupGate.isHolding) return;
    const ev = rawEvent as ImReactionEventLike | undefined;
    if (!ev || !ev.chat || !ev.user?.id || !ev.emoji) return;
    const rawBotId = String(ev.chat.bot || ev.bot?.id || '').trim();
    const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
    const entry = this.runtimes.get(botId);
    if (!entry) return;
    void entry.runtime.handleReaction(ev).catch((err) => {
      this.logError(
        `[im-bridge] 处理表情回应异常 (${botId}): ${err instanceof Error ? err.message : String(err)}`,
        this.primaryLogger(),
      );
    });
  };

  public rePrepend(): void {
    if (this.disposed || this.runtimes.size === 0) return;
    if (typeof this.root.on !== 'function') return;
    try { this.offImMessage?.(); } catch { /* ignore */ }
    const off = this.root.on('im/message', this.onImMessage as (...args: unknown[]) => unknown, { prepend: true });
    this.offImMessage = typeof off === 'function' ? off : undefined;
    this.bindConnectorObserveIfNeeded();
    this.syncOnlineStates();
    this.syncSupplementalSources();
  }

  private ensureRootHooks(): void {
    if (this.hooksInstalled || this.disposed) return;
    this.hooksInstalled = true;

    this.rePrepend();

    if (typeof this.root.on === 'function') {
      const offReady = this.root.on('ready', () => { this.rePrepend(); });
      if (typeof offReady === 'function') this.disposers.push(offReady);

      const offSvc = this.root.on('internal/service', (name: unknown) => {
        if (name === 'im' || name === 'imConnector') {
          this.rePrepend();
        }
      });
      if (typeof offSvc === 'function') this.disposers.push(offSvc);

      // 监听 Satori 机器人上下线事件（覆盖不经 imConnector 直接挂入 root.bots 的官方 Telegram 等适配器）
      const onBotLifecycle = (): void => {
        if (this.disposed) return;
        this.syncOnlineStates();
        this.syncSupplementalSources();
      };
      for (const evt of ['bot-added', 'bot-removed', 'bot-status-updated', 'login-added', 'login-updated', 'login-removed']) {
        try {
          const offEvt = this.root.on(evt, onBotLifecycle);
          if (typeof offEvt === 'function') this.disposers.push(offEvt);
        } catch { /* ignore unsupported events */ }
      }

      // 兜底挂载：纯 im-core 的 `message` 事件（派发期动态探测 dsh-im，存在即让流，零双份处理）
      const offSatori = this.root.on('message', (session: unknown) => {
        if (this.disposed) return;
        if (this.getIm()) return;
        const s = session as SatoriSessionLike | undefined;
        if (!s) return;
        const rawBotId = String(s.bot?.id || (s.platform && s.selfId ? `${s.platform}:${s.selfId}` : '')).trim();
        const botId = normalizeSatoriBotId(rawBotId) || rawBotId;
        const entry = this.runtimes.get(botId);
        if (!entry) return;
        const envObj = fromSatoriSession(s, entry.runtime.label);
        if (envObj.isSelfMessage) return;
        void entry.runtime.handleEnvelope(envObj).catch((err) => {
          this.logError(
            `[im-bridge] im-core 兜底处理异常 (${botId}): ${err instanceof Error ? err.message : String(err)}`,
            this.primaryLogger(),
          );
        });
      });
      if (typeof offSatori === 'function') this.disposers.push(offSatori);

      // 双路交互按钮点击接管：主路监听 dsh-im 的 `im/button`，兜底路监听 im-core 的 `interaction/button`
      // （两者在 OfficialButtonRegistry 内部按 eventId 与短窗口精确去重，绝不重复触发）
      const offImBtn = this.root.on('im/button', this.onImButton as (...args: unknown[]) => unknown);
      if (typeof offImBtn === 'function') this.disposers.push(offImBtn);
      const offCoreBtn = this.root.on('interaction/button', this.onInteractionButton as (...args: unknown[]) => unknown);
      if (typeof offCoreBtn === 'function') this.disposers.push(offCoreBtn);
      const offImSel = this.root.on('im/select', this.onImSelect as (...args: unknown[]) => unknown);
      if (typeof offImSel === 'function') this.disposers.push(offImSel);
      const offCoreSel = this.root.on('interaction/select', this.onInteractionSelect as (...args: unknown[]) => unknown);
      if (typeof offCoreSel === 'function') this.disposers.push(offCoreSel);
      const offImChk = this.root.on('im/check', this.onImCheck as (...args: unknown[]) => unknown);
      if (typeof offImChk === 'function') this.disposers.push(offImChk);
      const offCoreChk = this.root.on('interaction/check', this.onInteractionCheck as (...args: unknown[]) => unknown);
      if (typeof offCoreChk === 'function') this.disposers.push(offCoreChk);
      const offImReaction = this.root.on('im/reaction', this.onImReaction as (...args: unknown[]) => unknown);
      if (typeof offImReaction === 'function') this.disposers.push(offImReaction);
      const offImPublish = this.root.on('im/publish', this.onImPublish as (...args: unknown[]) => unknown);
      if (typeof offImPublish === 'function') this.disposers.push(offImPublish);
    }

    const onLoaderSettled = (): void => {
      if (this.disposed) return;
      this.loaderSettled = true;
      this.rePrepend();
      for (const entry of this.runtimes.values()) {
        entry.runtime.triggerPendingDeliveryRecovery();
      }
    };

    // 对齐 dsh-im 释放闸门：loader.await() 完成后先 rePrepend 置顶并触发投递日志恢复；启用启动闸门时再于下一个宏任务放行暂存消息
    const loader = this.root.get?.('loader') as { await?: () => Promise<unknown> } | undefined;
    if (loader && typeof loader.await === 'function') {
      if (this.startupHoldRequested) {
        this.startupGate.armWithLoader(loader, onLoaderSettled);
      } else {
        void loader.await().then(onLoaderSettled, onLoaderSettled);
      }
    } else {
      const t = setTimeout(onLoaderSettled, 0);
      t.unref?.();
      this.disposers.push(() => clearTimeout(t));
    }
  }

  public addMember(
    ctx: Context,
    agents: DshAgentRegistry,
    baseConfig: ImQQBotConfig,
    logger: Logger,
    opts: InstallOfficialImBridgeOptions,
  ): OfficialImBridgeHandle {
    const env = opts.env ?? process.env;
    const discoverOnly = String(env.DSH_QQBOT_IM_DISCOVER ?? '').trim() === '1';
    const rawClaims = parseOfficialImClaims(baseConfig, env, opts.claimsOverride, opts.ownedByInstance === true);
    if (opts.holdUntilLoaderSettled === true) {
      this.startupHoldRequested = true;
    }
    const qqAppIds = new Set<string>(
      (opts.activeQqAppIds ?? (baseConfig.appId ? [baseConfig.appId] : []))
        .map((x) => String(x ?? '').trim())
        .filter(Boolean),
    );
    const wantSupplementalSource = opts.provideSupplementalSource === true
      || baseConfig.officialImProvideSource === true
      || String(env.DSH_QQBOT_CLAIM_IM_SOURCE ?? '').trim() === '1';

    const memberId = this.nextMemberId++;
    const reg: MemberRegistration = {
      id: memberId,
      ctx,
      agents,
      baseConfig,
      logger,
      env,
      qqAppIds,
      claims: new Set(rawClaims),
      wantSupplementalSource,
      disposed: false,
    };
    this.members.set(memberId, reg);

    // 1. 实时检查新注册的 QQ appId 是否与已认领的官方 QQ 机器人冲突（冲突则立即卸载防互踢！）
    this.enforceQqCollisionGuard(logger);
    const allQqIds = this.allActiveQqAppIds();

    const discovered = discoverOfficialBots(ctx);
    if ((rawClaims.length > 0 || discoverOnly) && this.members.size === 1) {
      if (discovered.length > 0) {
        this.logInfo(
          `[im-bridge] 发现 ${discovered.length} 个官方 IM 机器人: `
          + discovered.map((b) => `${b.label || b.satoriId}(${b.satoriId}, state=${b.state}, access=${b.accessMode})`).join(', '),
          logger,
        );
      } else {
        this.logInfo('[im-bridge] 当前未发现官方 IM 机器人（若官方 IM 稍后加载，将自动感知）', logger);
      }
    }

    // 2. 挂载本实例声明的新认领机器人（跳过冲突与已认领的）
    for (const satoriId of rawClaims) {
      const collision = checkQqAppIdCollision(satoriId, allQqIds);
      if (collision) {
        this.logWarn(`[im-bridge] ${collision}`, logger);
        continue;
      }
      if (this.runtimes.has(satoriId)) continue;

      const { platform, selfId } = parseSatoriBotId(satoriId);
      const botInfo = discovered.find((b) => b.satoriId === satoriId);
      if (botInfo?.accessMode === 'restricted' && !this.anyWantSupplementalSource()) {
        this.logWarn(
          `[im-bridge] 注意：官方机器人 ${botInfo.label || satoriId} (${satoriId}) 当前准入为受限模式`
          + `（users=${JSON.stringify(botInfo.restrictedUsers ?? [])}, chats=${JSON.stringify(botInfo.restrictedChats ?? [])}），`
          + `未放行的消息不会进入 im/message；如需全员放行请在官方设置切为「所有人」或设 DSH_QQBOT_CLAIM_IM_SOURCE=1。`,
          logger,
        );
      }

      const rt = new ClaimedBotRuntime({
        ctx,
        agents,
        baseConfig,
        satoriId,
        platform,
        selfId,
        label: botInfo?.label || baseConfig.officialLabel,
        owner: botInfo?.owner,
        dispatch: botInfo?.dispatch,
        ownedByInstance: opts.ownedByInstance === true,
        getIm: () => this.getIm(),
        getFallbackBot: this.getFallbackBotById(satoriId),
        logger,
        env,
      });
      this.runtimes.set(satoriId, { runtime: rt, ownerMemberId: memberId });
      this.syncOnlineStates();
      if (this.loaderSettled) {
        rt.triggerPendingDeliveryRecovery();
      }
      this.logInfo(
        `[im-bridge] 已认领官方机器人 ${botInfo?.label || satoriId} (${satoriId}) → 独立会话前缀 im:${platform}:${selfId}:*`,
        logger,
      );
    }

    if (this.runtimes.size > 0) {
      this.ensureRootHooks();
      this.rePrepend();
    } else {
      this.bindConnectorObserveIfNeeded();
    }

    let offCtxDispose: (() => void) | undefined;
    const disposeMember = async (): Promise<void> => {
      if (reg.disposed) return;
      reg.disposed = true;
      try { offCtxDispose?.(); } catch { /* ignore */ }
      offCtxDispose = undefined;
      this.members.delete(memberId);

      // 若没有其他成员仍声明某个由当前成员创建的 runtime，则清理它；若仍有其他成员需要该认领则转交归属权
      for (const [satoriId, entry] of [...this.runtimes.entries()]) {
        if (entry.ownerMemberId !== memberId) continue;
        let replacementOwner: number | undefined;
        for (const other of this.members.values()) {
          if (other.claims.has(satoriId)) {
            replacementOwner = other.id;
            break;
          }
        }
        if (replacementOwner !== undefined) {
          entry.ownerMemberId = replacementOwner;
        } else {
          this.runtimes.delete(satoriId);
          try { setBotOnline(entry.runtime.settingsNs, false); } catch { /* ignore */ }
          await entry.runtime.dispose().catch(() => {});
        }
      }

      this.syncSupplementalSources();

      // 最后一个成员退出时彻底清理根协调器
      if (this.members.size === 0) {
        await this.disposeAll();
      }
    };

    const rawOff = (ctx as unknown as { on?: (ev: string, fn: () => void) => (() => void) | void })
      .on?.('dispose', () => { void disposeMember(); });
    if (typeof rawOff === 'function') offCtxDispose = rawOff;

    return {
      get active() {
        return !reg.disposed && coordinatorHasClaims(reg);
      },
      claimedIds: () => [...this.runtimes.keys()],
      listDiscoveredBots: () => discoverOfficialBots(ctx),
      rePrepend: () => this.rePrepend(),
      syncLiveConfig: (live: ImQQBotConfig) => {
        if (reg.disposed) return;
        for (const entry of this.runtimes.values()) {
          if (entry.ownerMemberId === memberId) entry.runtime.syncLiveConfig(live);
        }
      },
      dispose: disposeMember,
    };
  }

  public async disposeAll(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.startupGate.dispose();
    coordinatorsByRoot.delete(this.root as object);
    try { this.offImMessage?.(); } catch { /* ignore */ }
    this.offImMessage = undefined;
    try { this.offConnectorObserve?.(); } catch { /* ignore */ }
    this.offConnectorObserve = undefined;
    this.observedConnector = undefined;
    for (const off of this.disposers.splice(0)) {
      try { off(); } catch { /* ignore */ }
    }
    for (const withdraw of this.supplementalSources.values()) {
      try { withdraw(); } catch { /* ignore */ }
    }
    this.supplementalSources.clear();
    const rts = [...this.runtimes.values()].map((e) => e.runtime);
    this.runtimes.clear();
    this.members.clear();
    await Promise.allSettled(rts.map((rt) => rt.dispose()));
  }
}

const coordinatorsByRoot = new WeakMap<object, RootImBridgeCoordinator>();
/** 与事件钩子完全解耦的轻量活跃 QQ appId 登记表（零监听、零开销，彻底堵死先启 QQ 后启官方 IM 绕过撞号） */
const activeQqAppIdsByRoot = new WeakMap<object, Map<symbol, Set<string>>>();

/**
 * 登记当前根上下文上已启用的自研 QQ 实例 appId（零事件开销），返回幂等注销函数。
 * 若此时根上已有官方 IM 协调器认领了同号 `qq:<appId>`，立即触发撤回防双连互踢。
 */
export function registerActiveQqAppIds(ctx: Context, appIds: Iterable<string>, logger?: Logger): () => void {
  const root = getRoot(ctx) as object;
  const cleaned = new Set<string>();
  for (const x of appIds) {
    const s = String(x ?? '').trim();
    if (s) cleaned.add(s);
  }
  if (cleaned.size === 0) return () => {};
  let bucket = activeQqAppIdsByRoot.get(root);
  if (!bucket) {
    bucket = new Map();
    activeQqAppIdsByRoot.set(root, bucket);
  }
  const token = Symbol('qq-app-ids');
  bucket.set(token, cleaned);
  const existing = coordinatorsByRoot.get(root);
  if (existing) existing.enforceQqCollisionGuard(logger);

  let disposed = false;
  let offCtx: (() => void) | undefined;
  const unregister = () => {
    if (disposed) return;
    disposed = true;
    try { offCtx?.(); } catch { /* ignore */ }
    offCtx = undefined;
    const b = activeQqAppIdsByRoot.get(root);
    if (b) {
      b.delete(token);
      if (b.size === 0) activeQqAppIdsByRoot.delete(root);
    }
  };
  const rawOff = (ctx as unknown as { on?: (ev: string, fn: () => void) => (() => void) | void })
    .on?.('dispose', unregister);
  if (typeof rawOff === 'function') offCtx = rawOff;
  return unregister;
}

function coordinatorHasClaims(reg: MemberRegistration): boolean {
  const coord = coordinatorsByRoot.get(getRoot(reg.ctx) as object);
  return Boolean(coord && coord['runtimes'].size > 0);
}

/** 安装官方 IM 桥接器（多 QQ 实例自动并入同一根协调器，零双连漏洞与卸载连坐） */
export function installOfficialImBridge(
  ctx: Context,
  agents: DshAgentRegistry,
  baseConfig: ImQQBotConfig,
  logger: Logger,
  opts: InstallOfficialImBridgeOptions = {},
): OfficialImBridgeHandle {
  const root = getRoot(ctx);
  const env = opts.env ?? process.env;
  const discoverOnly = String(env.DSH_QQBOT_IM_DISCOVER ?? '').trim() === '1';
  const rawClaims = parseOfficialImClaims(baseConfig, env, opts.claimsOverride, opts.ownedByInstance === true);
  const existingCoord = coordinatorsByRoot.get(root as object);

  // 零开销快路径：不安装任何消息钩子，但仍将本实例活跃 QQ appId 记入轻量 WeakMap，防止后启官方 QQ 绕过撞号校验
  if (rawClaims.length === 0 && !discoverOnly && !existingCoord) {
    const qqIds = opts.activeQqAppIds ?? (baseConfig.appId && baseConfig.transport !== 'official-im' ? [baseConfig.appId] : []);
    const unregisterQq = registerActiveQqAppIds(ctx, qqIds, logger);
    return {
      active: false,
      claimedIds: () => [],
      listDiscoveredBots: () => discoverOfficialBots(ctx),
      rePrepend: () => {},
      syncLiveConfig: () => {},
      dispose: async () => { unregisterQq(); },
    };
  }

  let coord = existingCoord;
  if (!coord) {
    coord = new RootImBridgeCoordinator(root);
    coordinatorsByRoot.set(root as object, coord);
  }
  return coord.addMember(ctx, agents, baseConfig, logger, opts);
}
