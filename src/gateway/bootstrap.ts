/**
 * 网关组装 — 创建 bot、编排中间件、注册事件、出站、生命周期
 *
 * 将 QQ 消息平台作为 dsh 前端协议驱动：入站消息 → handleInbound → dsh agent，
 * dsh session/event → createOutboundHandler → QQ 出站。
 */
import type { Context } from '@deepseek-ai/cordis';
import { rootOf } from '../shared/root-ctx.js';
import { basename, join } from 'node:path';
import { QQBot, type ReplyTarget } from '@tencent-connect/qqbot-nodejs';
import { FULL_INTENTS } from '@tencent-connect/qqbot-nodejs/protocol';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { SessionManager, type DshAgentRegistry } from '../session/index.js';
import { handleInbound, createOutboundHandler } from '../transport/index.js';
import { parseStreamFrame } from '../transport/events.js';
import { setMaterialTargetFactory, rewriteLocalMarkdownImages, markdownImagesToPlainPlaceholder, stripMediaImageMarkers } from '../features/md-media-rewrite.js';
import { resolveAutoRecall } from '../features/auto-recall.js';
import { isUncertainNetworkError, registerOutboundOwner, setOutboundLastCtxFallback, setOutboundSender } from '../features/ext-outbound.js';
import { createQqChannelInfo } from '../features/channel-capabilities.js';
import type { ToolsRegistryLike } from '../transport/tool-presenter.js';
import type { QQBotSender } from '../transport/outbound-buffer.js';
import { buildUserAgent } from '../shared/index.js';
import { extractQqNudge } from '../shared/qq-nudge.js';
import { createSelfEchoTracker } from '../shared/bot-attribution.js';
import type { ImQQBotConfig, BotplayEventConfig } from '../config.js';
import type { Logger } from '../types.js';
import { setupMiddlewares } from './middleware-setup.js';
import { configureDiag, diagWrite } from '../shared/diag.js';
import { dataRootOf, migrateLegacyData, stickerDirOf } from './data-root.js';
import {setAvatarFetcher, kickAvatarRefresh} from '../features/bot-avatar.js';
import { setImageAggregateHooks, initAggregateRegistry, noteOurAttachment } from '../features/image-aggregate.js';
import { configureStickerStore } from '../features/sticker-store.js';
import { initStickerGate, bindStickerGates, flushStickerGate, getStickerGate, StickerGateDenied } from '../features/sticker-gate.js';
import { startScheduler } from '../features/scheduler.js';
import { rememberUserName, prefetchUserName, prefetchGroupName } from '../features/session-kind.js';
import { startJoinRequestPolling } from '../features/poll-join-requests.js';
import { configureScheduleStore, getScheduleStore } from '../features/schedule-store.js';
import { initContextlessStore, traceContextless, describeStorePath } from '../features/contextless-store.js';
import { initMsgHistory, appendMsgHistory } from '../features/msg-history.js';
import { setChannelBridge } from '../channel-tools.js';
import { QqApprovalController, setApprovalDispatch, makeApprovalListener, registerApprovalController } from '../features/qq-approval.js';
import { QqUserQuestionsController, registerQuestionController } from '../features/qq-user-questions.js';
import { handleGroupJoinRequestEvent } from '../features/group-join-request.js';
import {
  handleGroupMemberAddEvent,
  handleGroupAddRobotEvent,
  handleGroupDelRobotEvent,
  handleGroupMemberRemoveEvent,
  handleFriendAddEvent,
  handleFriendDelEvent,
  handleMsgRejectEvent,
  handleMsgReceiveEvent,
  handleGroupBotProactiveMsgChangeEvent,
  handleGroupMemberRoleChangeEvent,
  handleGroupBotPermissionChangeEvent,
  handleGroupBotRecvScopeChangeEvent,
  safeAppendUserMessage,
} from '../features/group-hub.js';
import { buildGatewayEventScope, dispatchGatewayEvent, clearGatewayEventListeners, setActiveGatewayOwner } from '../features/ext-gateway-events.js';
import { maybeSeedDefaultPrivateMenu } from '../features/menu-seed.js';
import type { InteractionAckCode } from '../api/group-admin.js';
import { registerSessionManager, setBotOnline } from '../features/session-registry.js';
import { BotplayController, registerBotplayController, setBotplayTriggerImpl, setBotplayCatalogImpl } from '../features/botplay.js';
import { createCardCallbackController } from '../features/card-callback.js';
import { createExtToolInteractionController } from '../features/ext-tool-interaction.js';
import { makeExtCaps } from '../features/ext-capabilities.js';
import { readBotplayEvents } from '../features/botplay-store.js';
import { PresetSwitcherController, setPresetCardImpl } from '../features/preset-switcher.js';
import { ModelSwitcherController, setModelCardImpl, setEffortPickerImpl, setSessionSwitchPickerImpl } from '../features/model-switcher.js';
import { registerMemStats } from '../features/mem-stats.js';
import { imagePathCacheSize } from '../features/image-path-cache.js';
import { buildCommandList } from '../commands/index.js';
import { SettingsReader } from '../model/settings-reader.js';
import { PersistentIngressDedupe, ingressDedupePath } from './ingress-dedupe.js';
import { PassiveMsgIdGuard } from '../transport/passive-msgid.js';
import { PersistentRefIndexStore, refIndexStorePath } from '../features/ref-index-store.js';
import { validateRemoteMediaUrl } from '../util/ssrf-guard.js';

/** 从 interaction 事件推出"回复目标"(回执发到按钮所在群/私聊)。scope 由事件 chat_type/scene 推断 */
function replyTargetOfInteraction(
  event: unknown,
  ctx: unknown,
  _manager: SessionManager,
): { scope: 'group' | 'c2c'; targetId: string; msgId?: string; eventId?: string } {
  const e = event as {
    id?: string;
    scene?: string; chat_type?: number; group_openid?: string; group_member_openid?: string; user_openid?: string;
  };
  // ★★ 2026-12-08（SDK 1.1.0 · CodeRabbit Major）：**被动回复锚点只能取 `ctx.eventId`，不能取 `event.id`**。
  //
  //   两个 id 在 SDK 里是**不同**的东西（见 qqbot-nodejs `InteractionContext` 注释）：
  //     · `event.id`   = 交互 id（I），只用来 `acknowledgeInteraction()` 回应 loading；
  //     · `ctx.eventId`= 外层包的 id（E），**被动回复发的是它**；包上没有 id 时 SDK 会自造
  //                      `INTERACTION_CREATE:<I>`。
  //   上一版图省事拿了 `event.id` ⇒ 回执带的 `event_id` 是交互 id，平台关联不上，被动回复
  //   要么被拒、要么落到别人头上（提问/扩展按钮回执全中）。
  //
  //   优先用 SDK 已解析好的 `ctx.replyTarget`（scope / targetId / eventId 三样都齐）；
  //   guild / channel 场景它是 undefined，再退回从事件字段自己推。
  const c = ctx as {
    eventId?: string;
    replyTarget?: { scope?: string; targetId?: string; eventId?: string };
  };
  const rt = c?.replyTarget;
  const sdkEventId = String(rt?.eventId || '').trim() || String(c?.eventId || '').trim() || undefined;
  const withEvent = (t: { scope: 'group' | 'c2c'; targetId: string; msgId?: string }) =>
    (sdkEventId ? { ...t, eventId: sdkEventId } : t);
  if (rt && String(rt.targetId ?? '').trim()) {
    return withEvent({ scope: rt.scope === 'group' ? 'group' : 'c2c', targetId: String(rt.targetId) });
  }
  if (e?.group_openid) return withEvent({ scope: 'group', targetId: e.group_openid });
  if (e?.user_openid) return withEvent({ scope: 'c2c', targetId: e.user_openid });
  // 兜底: 群聊 member_openid 只能推群, 但没有 group_openid 无法构造 → 空 target(上层会忽略)
  return withEvent({
    scope: (e?.chat_type === 1 || e?.scene === 'group') ? 'group' : 'c2c',
    targetId: e?.group_member_openid ?? '',
  });
}

/**
 * `bootstrapGateway` 的可选钩子（2026-10-12 新增）。
 *
 * 起因：设置页保存凭据后**本应"自动重连"**，但 `src/index.ts` 里那个 `tryStartGateway()`
 * 带"只启动一次"的守卫（`gatewayStarted`）—— 已有实例改 appId/appSecret 时它直接 return，
 * 于是表现成"只有新建实例并保存才会连上"（主人 2026-10-12 实测反馈）。
 *
 * 这里把「拆卸本次网关」的函数交出去，让调用方能在**连接相关字段变化**时先拆后建。
 * 与交给 `im-qqbot.lifecycle` 的是同一个函数，且做了幂等守卫 —— 重复调用只生效一次。
 */
export interface GatewayBootstrapHooks {
  onDisposer?: (dispose: () => Promise<void>) => void;
}

export async function bootstrapGateway(
  ctx: Context,
  agents: DshAgentRegistry,
  config: ImQQBotConfig,
  logger: Logger,
  hooks?: GatewayBootstrapHooks,
): Promise<void> {
  const manager = new SessionManager(ctx, agents, config, logger);
  /**
   * ★★ 4.2：所有 `ctx.on` / `root.on` 返回的 disposer（**逆序**在 dispose 里清理）。
   *
   * 为什么必须有：这些监听器挂在**插件作用域**（`ctx`）或**宿主根作用域**（`rootOf(ctx)`）上，
   * 而"保存连接设置后重建网关"这条路**只调 hooks.onDisposer(dispose)**、并不销毁插件 ctx ⇒
   * 不手动拆的话，每重建一次就永久叠一套**指向旧 SessionManager / 旧 outboundHandler** 的僵尸监听器：
   *   · 旧 handler 还在往已停的 bot 发消息（发送失败刷日志）
   *   · `agent/assistant-stream` 每帧被 N 个 handler 处理 N 遍
   *   · `approval/request` 尤其危险（挂在根作用域，连插件销毁都不会自动清）。
   */
  const listenerDisposers: Array<() => void> = [];
  /**
   * ★★ 4.2（第三版修正）：**必须提到顶层** ——
   *   第二版把它定义在启动钩子的 IIFE 内部，导致主 `dispose()` 调
   *   `disposeStartupHooks(logger, dataRoot)` 时**没传 ownerToken** ⇒ 仍然全桶清空，
   *   跨代误杀根本没修好。现在 runStartupHooks / 后置补清理 / 主 dispose 三处共用同一个对象。
   */
  const hookOwner = { at: Date.now(), nonce: Math.random().toString(36).slice(2, 10) };
  /** 网关是否已被拆（供启动期的异步任务/重试循环做守卫，防"拆了还在跑"） */
  let gatewayDisposed = false;
  const trackListener = (ret: unknown): void => {
    if (typeof ret === 'function') listenerDisposers.push(ret as () => void);
  };
  // 2026-11-13：给 `/memcheck` 命令注册一个内存快照采集器（宿主 OOM 崩过一次，需要事后证据）
  try {
    registerMemStats(() => {
      const m = process.memoryUsage();
      let sessions = 0;
      try { sessions = (manager as unknown as { sessions?: Map<unknown, unknown> }).sessions?.size ?? 0; } catch { /* ignore */ }
      return {
        rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external,
        sessions,
        imagePathCache: imagePathCacheSize(),
      };
    });
  } catch { /* 注册失败不影响主流程 */ }
  // 2026-10-22: 账号包要用机器人 token 通道（素材上传），这里把凭据放全局供 pack 读取
  try {
    (globalThis as unknown as { __qqbotAppCred?: { appId: string; appSecret: string } }).__qqbotAppCred = {
      appId: String((config as { appId?: string }).appId ?? ''),
      appSecret: String((config as { appSecret?: string }).appSecret ?? ''),
    };
  } catch { /* ignore */ }
  // 2026-10-21: 出站自动传图用 —— 给 md-media-rewrite 一个拿得到 token 的句柄
  try {
    setMaterialTargetFactory(() => {
      // 2026-10-30: 素材上传不依赖群管理开关，groupAdmin 没有就回落 mediaApi
      const c = manager.groupAdmin ?? manager.mediaApi;
      return c ? { apiCall: c.apiCall.bind(c) } : undefined;
    });
  } catch { /* ignore */ }
  // 实例标识(settingsNs), 全 bootstrap 共用: 注册表按 ns 隔离(B类修复 2026-09-11)
  const myNs = (config as { settingsNs?: string }).settingsNs?.trim() || 'im-qqbot';
  // QQ 网关事件扩展总线实例作用域（§26.3：与 ext-hooks / ext-capabilities 共用 buildGatewayEventScope）
  const gwEventScope = buildGatewayEventScope({
    settingsNs: myNs,
    appId: config.appId,
    dataRoot: dataRootOf(config),
  });
  // 登记本代活跃网关 ownerToken：使 tools/commands/inbound 等非 hook 订阅也能随本代网关拆除统一回收
  setActiveGatewayOwner(gwEventScope, hookOwner);
  // ★ 2026-10-06 诊断日志总开关（默认关）：开了才写 {DSH_HOME|~/.dsh}/*.log。
  //   以前各功能各写各的、零上限（contextless-trace 涨到 25MB），现在统一走 shared/diag.ts。
  //   也可用环境变量 DSH_QQBOT_DIAG=1 临时打开。
  try { configureDiag({ enabled: (config as { diagLog?: boolean }).diagLog === true }); } catch { /* ignore */ }
  // ── dataRoot 启动迁移: 若配置了 dataRoot(如 cwd/dshqqbot), 先把 cwd 下的旧数据目录
  //    搬进去(幂等, 不覆盖); 必须在任何数据目录初始化/写入之前执行。──
  migrateLegacyData(config, logger);
  // QQ 远程审批控制器(enableApprovals 时创建; 定义在 sender 就绪后, 此处先声明供入站回调引用)
  let approvalController: QqApprovalController | undefined;
  let questionController: QqUserQuestionsController | undefined;
  // botplay 互动事件控制器(事件配置 live 现读 config.botplayEvents; 定义在 sender 就绪后)
  let botplayController: BotplayController | undefined;
  /** 自定义卡片(📝 卡片编辑器)按钮回调兜底处理器; 见 features/card-callback.ts */
  let cardCallbackController: ReturnType<typeof createCardCallbackController> | undefined;
  // 扩展工具按钮回调(2026-10-08): data 前缀 `ext:` → 派发给该工具的 onInteraction
  let extToolInteractionController: ReturnType<typeof createExtToolInteractionController> | undefined;

  // ── 表情包图库单例预初始化(防目录分裂) ──
  // ⚠️ 单例时序坑：谁先 getStickerStore 谁定路径。必须在启动早期按数据根
  //    初始化，否则 list_stickers(无参)会以 process.cwd 建错目录(线上踩坑:C盘幽灵库)。
  const stickerDataDir = stickerDirOf(config);
  const stickerStore = configureStickerStore(stickerDataDir, logger, myNs);
  // 启动维护: 清理损坏/空文件 + 物理清除超30天回收站条目
  try {
    const broken = stickerStore.cleanupBroken();
    // 回收站上限（2026-10-05）：启动时顺手清一次，把历史堆积的旧 trash 收口
    try {
      const trashed = stickerStore.cleanupTrash(800);
      if (trashed > 0) logger.info?.(`[sticker] 回收站超限，已物理清理 ${trashed} 张旧图`);
    } catch { /* ignore */ }
    const purged = stickerStore.purgeTrashed();
    if (broken > 0 || purged > 0) logger.info(`[sticker] 启动维护: 清损坏${broken} 清回收站${purged}`);
  } catch { /* ignore */ }
  logger.info(`[sticker] 图库目录: ${stickerDataDir}`);
  // ⚠️ 2026-09-13 **撤下**「启动后台回填 dHash」: 它会在**启动路径上**调 sharp/libvips ——
  //    实测宿主启动时刷 GLib-GObject-CRITICAL("...property 'space' of type 'VipsInterpretation'"),
  //    并把 dsh 拖到启动不了。改为: dHash **只在真正需要判重时(图片消息预检)惰性计算**,
  //    任何失败都只算"判不了", 绝不进入启动路径; 老库回填改由独立脚本按需跑。

  // ── 表情包发送闸门单例预初始化(P1): 与图库同 dataDir, 绑定 live config getter ──
  // 配置现读(getter 每次判定取 config.sticker.gates), Web 设置热更新即时生效。
  initStickerGate(stickerDataDir, logger, myNs);
  bindStickerGates(() => config.sticker.gates, stickerDataDir);
  const stickerGate = getStickerGate(stickerDataDir, logger, myNs);

  // ── 会话自设定时任务单例预初始化(schedule_timer 工具用) ──
  // 落盘 {cwd}/.qqbot/timers.json; 与图库同策略: 启动早期按 config.cwd 定路径防分裂。
  const scheduleDataDir = join(dataRootOf(config), '.qqbot');
  configureScheduleStore(scheduleDataDir, logger, myNs);

  // ── 无上下文模式(2026-09-27): 会话级开关存 {dataRoot}/.qqbot/contextless.json ──
  //   开启后该会话每轮丢掉历史(只带 @ 前 N 条 + 系统规则), 大幅省 token。
  try {
    const _dr = dataRootOf(config);
    initContextlessStore(_dr);
    traceContextless('bootstrap 初始化: dataRoot=' + _dr + ' → store文件=' + describeStorePath());
  } catch (e) { traceContextless('bootstrap 初始化失败: ' + (e instanceof Error ? e.message : String(e))); }

  // ── 初始化 QQ Bot SDK ──
  const userAgent = buildUserAgent();
  // 启动期合并 settings.yaml 的 groupAdmin(Web 可视化设置那份):
  // QQBot 构造时 intents 一次性读取 config.groupAdmin; 而 settings 服务注入是异步的,
  // 晚于 gateway 构造 → 仅靠 settings 同步拿不到值, 曾导致 watchJoinRequests 改完不生效
  // (2026-09-09 复盘: 只能改 cordis.patch.yml 绕坑)。这里启动时直接读文件, 让
  // Web 设置(存 settings.yaml)重启即生效, 无需手改 yml —— 通用且时序安全。
  try {
    const reader = new SettingsReader();
    const ga = reader.readGroupAdmin((config as { settingsNs?: string }).settingsNs?.trim() || 'im-qqbot');
    if (ga) {
      config.groupAdmin = { ...(config.groupAdmin ?? {}), ...ga } as typeof config.groupAdmin;
      logger.info(`[im-qqbot] 启动合并 settings.yaml groupAdmin: ${JSON.stringify(config.groupAdmin)}`);
    }
  } catch (err) {
    logger.warn?.(`[im-qqbot] settings.yaml groupAdmin 合并跳过: ${err instanceof Error ? err.message : String(err)}`);
  }
  // 入群申请事件(GROUP_JOIN_REQUEST)订阅: intent GROUP_MEMBER_EVENT = 1<<24, SDK 默认 FULL_INTENTS 不含它。
  // ⚠️ 只在"群管理开启 + watchJoinRequests"时扩展 intents(Identify 携带未授权 intent 可能被拒连 4914/4915);
  //    该值在 gateway 连接建立时确定 → 修改 config 后需重启才生效(非 live)。
  const watchJoinRequests = !!config.groupAdmin?.enabled && !!config.groupAdmin?.watchJoinRequests;
  const bot = new QQBot({
    appId: config.appId,
    appSecret: config.appSecret,
    transport: 'websocket',
    baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
    userAgent,
    ...(watchJoinRequests ? { intents: FULL_INTENTS | (1 << 24) } : {}),
    // 调试隔离时可用 QQBOT_DEBUG_CONSOLE=1 让 QQBot 日志直出 stdout，便于定位
    logger: process.env.QQBOT_DEBUG_CONSOLE ? (console as typeof logger) : logger,
  } as ConstructorParameters<typeof QQBot>[0]);
  logger.info(`QQBot SDK initialized (UA: ${userAgent})${watchJoinRequests ? ' [watchJoinRequests: GROUP_MEMBER_EVENT 已订阅]' : ''}`);

  // ★ 2026-12-18（PR #155 复审 Major #2）：扩展示例（含 switch-watch.mjs / 示例命令 / 示例工具 / 钩子）
  //   必须在 `setupMiddlewares` 首次扫描入站与命令目录**之前**铺入磁盘，
  //   确保首次安装或升级后当次连接即刻生效（不再出现菜单已铺、入站扩展未加载的窗口期）。
  try {
    const es = await import('../features/extension-store.js');
    const seededCount = es.seedExampleTools(dataRootOf(config), logger) ?? 0;
    if (seededCount > 0) {
      logger.info(`[im-qqbot] 已自动铺设 ${seededCount} 个扩展示例（早于中间件与入站扩展扫描）`);
    }
  } catch { /* 铺示例失败不影响启动 */ }

  // ── 中间件链 ──
  // ★★ 4.2（第二版修正）：中间件层的清理**必须并进 listenerDisposers**，
  //   不能走 `hooks.onDisposer` —— 那是**单槽赋值**（index.ts: `onDisposer: (d) => { gatewayDispose = d }`），
  //   下面 `ctx.effect` 里真正的 `hooks.onDisposer(dispose)` 会把它立刻覆盖掉，
  //   而热重建只调最后保存的那个函数 ⇒ debounce 的 INJECTORS / 窗口 timer 永远清不掉。
  // 本实例出站消息 ID 追踪器：供中间件精准过滤自身回声，同时不误伤同群其他机器人
  const selfEcho = createSelfEchoTracker(200);
  // 跨重启 24h 入站去重 + 被动 msg_id 60 分钟守卫/拉黑/智能借用 + 持久化引用索引（ext_info.ref_idx）
  // 按 appId（兜底 settingsNs）隔离文件路径，避免多账号共用 dataRoot 时互相覆写
  const drPath = dataRootOf(config);
  const accountStorageKey = String(config.appId ?? '').trim() || myNs;
  const ingressDedupe = new PersistentIngressDedupe({ filePath: ingressDedupePath(drPath, accountStorageKey) });
  const passiveGuard = new PassiveMsgIdGuard();
  const refIndexStore = new PersistentRefIndexStore({ filePath: refIndexStorePath(drPath, accountStorageKey) });
  trackListener(() => {
    ingressDedupe.dispose();
    refIndexStore.dispose();
    passiveGuard.clear();
  });
  const mwHandle = await setupMiddlewares(
    bot,
    config,
    manager,
    logger,
    ctx,
    (fn) => {
      trackListener(fn);
    },
    (msgId) => selfEcho.has(msgId),
    { ingressDedupe, passiveGuard, refIndexStore },
  );
  // 2026-10-20: 消息历史台账（落盘、按会话一个文件）
  initMsgHistory(dataRootOf(config));

  // ★ 2026-10-30 / 改 2026-11-06：拉机器人自己的资料（/users/@me → avatar + username）。
  //
  // ★★ 主人定（2026-11-06）：「刷新和缓存分开」「刷新不要让消息等待」「允许个别消息没头像」。
  //   所以这里**只负责注入取图能力**（setAvatarFetcher），真正什么时候刷由出站侧决定：
  //     · 出站读缓存（同步、零延迟）
  //     · 顺手 kickAvatarRefresh() 起一个后台刷新，**不 await**
  //     · 刷新成功的下一条消息才用上；失败就这条没头像，无所谓
  //   启动时的那次"延迟 1.5s 拉一次"也保留（预热缓存），但同样不阻塞任何东西。
  try {
    const api = (manager as unknown as { mediaApi?: { apiCall?: (m: string, p: string) => Promise<unknown> } }).mediaApi;
    if (api && typeof api.apiCall === 'function') {
      const callApi = api.apiCall.bind(api) as (m: string, p: string) => Promise<unknown>;
      setAvatarFetcher(async () => {
        const res = (await callApi('GET', '/users/@me')) as
          | { ok?: boolean; data?: { avatar?: string; username?: string; openid?: string } }
          | { avatar?: string; username?: string; openid?: string }
          | undefined;
        const data = (res && 'data' in res && res.data) || (res as { avatar?: string; username?: string; openid?: string } | undefined);
        if (!data) return undefined;
        return {
          avatar: data.avatar ? String(data.avatar) : undefined,
          username: data.username ? String(data.username) : undefined,
          openid: data.openid ? String(data.openid) : undefined,
        };
      });
      logger.info?.('im-qqbot: 已注入机器人头像的取图能力（按需后台刷新）');
    }
  } catch { /* 注入失败不影响运行 */ }

  // ★ 2026-11-06（issue #40 图片聚合）：把"模型是否支持读图"和"存图成附件"两件宿主能力交出去。
  //   探测口径与宿主 fs/tool-fs 的 read_image 完全一致：**必须由解析后的路由显式声明 image 输入**
  //   （undefined = 老模型没声明 ⇒ 当作不支持，宁可不聚合，也别把图塞进纯文本模型报错）。
  try {
    setImageAggregateHooks({
      probeImageInput: async (agent: unknown) => {
        const llm = ctx.get('llm') as
          | { resolveModelInfo?: (p: string, m: string, s?: AbortSignal) => Promise<{ inputModalities?: readonly string[] }> }
          | undefined;
        const a = agent as
          | {
              session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined };
              options?: { provider?: string; model?: string };
            }
          | undefined;
        const routed = a?.session?.requestHeader?.()?.config;
        const provider = routed?.provider ?? a?.options?.provider;
        const model = routed?.model ?? a?.options?.model;
        if (!llm?.resolveModelInfo || !provider || !model) return undefined;
        const info = await llm.resolveModelInfo(provider, model);
        return info?.inputModalities?.includes('image') === true;
      },
      saveImage: async (data: Uint8Array, mediaType: string, callerDataRoot?: string) => {
        const att = ctx.get('attachments') as
          | { saveImages?: (inputs: unknown[]) => Promise<Array<Record<string, unknown>>> }
          | undefined;
        if (!att?.saveImages) return undefined;
        const refs = await att.saveImages([{ data, mediaType, name: 'aggregate.jpg' }]);
        const ref = refs?.[0];
        // 登记"这张图是我们插件做的" —— 以后只清理它，绝不误伤别的插件/功能的图片
        try { const id = (ref as { attachmentId?: string } | undefined)?.attachmentId; if (id) noteOurAttachment(id, callerDataRoot || dataRootOf(config)); } catch { /* ignore */ }
        return ref ? { attachment: ref } : undefined;
      },
    }, dataRootOf(config));
    try { initAggregateRegistry(dataRootOf(config)); } catch { /* 台账初始化失败不影响主链 */ }
    logger.info?.('im-qqbot: 已注入图片聚合的模型探测/存图能力');
  } catch { /* 注入失败 = 聚合功能静默不可用，不影响运行 */ }

  void (async () => {
    try {
      await new Promise((r) => setTimeout(r, 1500));
      const dr = dataRootOf(config);
      kickAvatarRefresh(dr, String(config.appId ?? ''));
    } catch (e) {
      logger.debug?.('im-qqbot: 启动预热头像失败（不影响运行）: ' + (e instanceof Error ? e.message : String(e)));
    }
  })();

  // ── 入站：经过中间件链后的消息交给 dsh agent ──
  bot.on('message', async (mCtx: MiddlewareContext) => {
    const msg = mCtx.message;

    // 2026-10-20 主人需求: 先判消息类型（供自动撤回按附件类型匹配）
    let inKind: 'text' | 'image' | 'voice' | 'video' | 'file' = 'text';
    try {
      const anyMsg = msg as { content?: string; attachments?: Array<{ content_type?: string; type?: string }> };
      const atts = anyMsg.attachments ?? [];
      const ct = (a: { content_type?: string; type?: string }): string => String(a.content_type ?? a.type ?? '');
      inKind = atts.length === 0
        ? 'text'
        : atts.some((a) => /image/i.test(ct(a))) ? 'image'
          : atts.some((a) => /audio|voice|silk/i.test(ct(a))) ? 'voice'
            : atts.some((a) => /video/i.test(ct(a))) ? 'video'
              : 'file';
      // ★ 2026-11-21（issue #79）：会话类型标注要用的名字 —— 入站时顺手记下 + 后台预取（不阻塞）
      //   群聊：GET /v2/groups/{openid}/info → group_name（30 QPM，失败/无权限就留空）
      //   私聊：先把消息自带 senderName 记下，再用 GET /v2/users/{openid}/info 补
      try {
        const nm = String((msg as { senderName?: string }).senderName ?? '').trim();
        // ★ 2026-11-21：#79 的名字只走官方 API，**与「群管理功能开不开」无关**。
        //   `groupAdmin.enabled=false` 时那个 getter 恒为 undefined ⇒ 群名永远取不到；
        //   `mediaApi` 是用 appId/appSecret 现建的轻量客户端（见 SessionManager.mediaApi 注释），永远可用。
        const ga = manager.groupAdmin ?? manager.mediaApi;
        const rScope = msg.groupOpenid ? 'group' : 'c2c';
        const pid = String(rScope === 'group' ? (msg.groupOpenid ?? '') : (msg.senderId ?? ''));
        const botId = String((config as { appId?: string }).appId ?? '');
        if (rScope === 'c2c') {
          if (nm) rememberUserName(botId, pid, nm);
          prefetchUserName(ga, botId, pid);
        } else {
          prefetchGroupName(ga, botId, pid);
        }
      } catch { /* 名字只是锦上添花，失败不影响入站 */ }
    } catch { /* 预处理失败不影响主流程 */ }

    // 自动撤回（2026-10-20 主人定）: 命中关键词/附件类型 → **立刻撤回**（不等 AI）。
    // ★ 位置说明: 这里已经是**中间件链 + 入站扩展全部跑完之后**，所以 mode='drop' 只决定
    //   "这条消息要不要进 agent"，不改变扩展收到的 ctx、也不改扩展执行顺序 —— 不破坏扩展契约。
    let autoDropped = false;
    try {
      // ★★ 2026-11-14 修（审查发现）：真源在 groupAdmin 下面，原来读的是**顶层**
      //   ⇒ 恒为 undefined ⇒ 面板设的自动撤回永不生效，且日志里一点痕迹没有。
      // ★ 2026-11-14（CodeRabbit 复审）：**必须与 middleware 用同一份解析**。
      //   否则面板刚把 dryRun 改成 true（落盘）、闭包 config 还是 false 时：
      //   中间件按磁盘放行 → 消息流到这里 → 这里按闭包判定 ⇒ **照样真撤回 + 禁言**，
      //   演练模式等于失效。现在两处都走 resolveAutoRecall（磁盘优先 + 1s TTL 缓存）。
      // ★ 2026-11-14（CodeRabbit）：**优先复用中间件解析过的那一份**。
      //   bot.use 的 ctx 与这里的 mCtx 是同一个对象，所以同一条消息只解析一次 ——
      //   避免'中间件按磁盘放行、这里按闭包判定'的两份答案打架。
      // ★ 2026-11-14（CodeRabbit）：**不能用 ??** —— resolveAutoRecall 合法地可能返回 undefined
      //   （= 没配自动撤回）。用 ?? 会把'已解析为 undefined'当成'还没解析'，又去重读一次盘；
      //   若这期间面板新增了规则，就会对一条**已放行**的消息执行撤回/丢弃。
      //   正确判据是'这个属性存不存在'。
      const _st = mCtx.state as Record<string, unknown> | undefined;
      const ar = (_st && '__autoRecall' in _st)
        ? (_st.__autoRecall as ReturnType<typeof resolveAutoRecall>)
        : resolveAutoRecall(config);
      const msgId = String(msg.messageId ?? '');
      const alreadyRecalled = _st?.__autoRecalled === true;
      if (!alreadyRecalled && ar?.enabled === true && String((msg as { groupOpenid?: string }).groupOpenid ?? '') !== '' && msgId !== '' && !(_st as { nudge?: unknown } | undefined)?.nudge && !extractQqNudge(msg)) {
        const kws = (ar.keywords ?? []).map((k) => String(k).trim()).filter(Boolean);
        const kinds = (ar.kinds ?? []).map(String);
        const textLower = String((msg as { content?: string }).content ?? '').toLowerCase();
        const hitKw = kws.find((k) => textLower.includes(k.toLowerCase()));
        const hitKind = kinds.includes(inKind);
        if (hitKw !== undefined || hitKind) {
          const gid = String(msg.groupOpenid ?? '');
          const ga = manager.groupAdmin;
          const dry = ar.dryRun === true;
          logger.info(`auto-recall hit: gid=…${gid.slice(-4)} kind=${inKind} kw=${hitKw ?? '-'} dry=${dry} mode=${ar.mode ?? 'keep'}`);
          if (!dry && ga && gid) {
            void ga.recallMessage(gid, msgId, 'group').catch(() => undefined);
            const secs = Math.max(0, Math.round(Number(ar.muteSeconds) || 0));
            const sid = String(msg.senderId ?? '');
            if (secs > 0 && /^[0-9A-Za-z]{32}$/u.test(sid)) {
              // ★★ 2026-11-14 修（审查发现）：**时间字段必须和时区偏移一致**。
              //   原来用本机时区 getHours() 拼墙上时间、却硬写 +08:00 ——
              //   服务器 TZ=UTC 时，10 分钟禁言会被解释成"8 小时前"，可能立刻失效。
              const rfc = new Date(Date.now() + secs * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 19) + '+08:00';
              void ga.setMemberMute(gid, sid, rfc).catch(() => undefined);
            }
          }
          // ★ 2026-11-14 修（CodeRabbit）：**演练模式不该丢消息** —— dryRun 的语义只是记日志，
          //   原来 mode='drop' + dryRun 时照样 autoDropped，把消息吞了。
          if ((ar.mode ?? 'keep') === 'drop' && ar.dryRun !== true) autoDropped = true;
        }
      }
    } catch (err) {
      logger.warn(`auto-recall error: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (autoDropped) {
      logger.debug('auto-recall drop: 该消息不进 agent（扩展已执行完）');
      return;
    }
    // QQ 远程审批: /approve|/deny CODE 最先拦截(消费后不再进 agent/普通聊天)
    if (approvalController) {
      const scope: 'c2c' | 'group' = msg.kind === 'group' ? 'group' : 'c2c';
      const peerId = scope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;
      try {
        const consumed = await approvalController.handleInbound(msg as never, {
          scope, targetId: peerId, msgId: msg.messageId,
        });
        if (consumed) return;
      } catch (err) {
        logger.warn(`approval inbound error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // QQ 远程提问的**文字兜底**(2026-09-11 主人定): 有待答提问时, 发起者发来的文字也算回答 ——
    // 字母/序号/选项原文 → 选中选项(支持多选); 其它文字 → 作为自由回答(custom)透传给 AI。
    // 没有待答提问时该方法立即返回 false, 零副作用(消息照常进 agent)。
    if (questionController) {
      const qScope: 'c2c' | 'group' = msg.kind === 'group' ? 'group' : 'c2c';
      const qPeerId = qScope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId;
      try {
        const consumed = await questionController.handleInbound(msg as never, {
          scope: qScope, targetId: qPeerId, msgId: msg.messageId,
        });
        if (consumed) return;
      } catch (err) {
        logger.warn(`question inbound error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (config.debug) {
      logger.debug(`← message (post-middleware): ${JSON.stringify(msg, null, 2).slice(0, 500)}`);
    }
    await handleInbound(msg, manager, config, logger, mCtx.state);
  });

  // ── 出站：dsh session/event → QQ 消息 ──
  // 获取 tools 服务（工具结果结构化展示，参考 dsh-TUI presentResult），可选
  let toolsRegistry: ToolsRegistryLike | undefined;
  try {
    toolsRegistry = ctx.get('tools') as ToolsRegistryLike | undefined;
  } catch {
    toolsRegistry = undefined;
  }

  // 发送适配器：将 QQBot 实例适配为 QQBotSender（openStream 参数形态不同）
  // 记录 bot 发给每个 peer 的最近消息历史，供 agent [RECALL(:N)] 按序号撤回自身消息。
  const HISTORY_LIMIT = 10;
  const sentByPeer = new Map<string, { target: ReplyTarget; id: string }[]>();
  const keyOf = (t: { scope: string; targetId: string }) => `${t.scope}:${t.targetId}`;
  const pushSent = (
    target: ReplyTarget,
    id: string | undefined,
    text?: string,
    kind?: 'text' | 'image' | 'voice' | 'video' | 'file',
    resp?: unknown,
  ): void => {
    if (resp) {
      try {
        const refContent = text || (kind && kind !== 'text' ? `[${kind}]` : '');
        refIndexStore.recordOutgoing({
          resp,
          content: refContent,
          scope: String(target.scope ?? 'group'),
          targetId: String(target.targetId ?? ''),
          botAppId: config.appId,
        });
      } catch { /* 引用索引落盘失败不影响发送 */ }
    }
    if (!id) return;
    selfEcho.remember(id);
    const k = keyOf(target);
    let arr = sentByPeer.get(k);
    if (!arr) { arr = []; sentByPeer.set(k, arr); }
    arr.unshift({ target, id }); // 最新在前
    if (arr.length > HISTORY_LIMIT) arr.length = HISTORY_LIMIT;
    try {
      const sc: 'group' | 'c2c' = String(target.scope ?? 'group') === 'c2c' ? 'c2c' : 'group';
      appendMsgHistory(sc, String(target.targetId ?? ''), { id, s: 'self', n: '你', t: Date.now(), k: kind ?? 'text', x: text ?? '', me: true }, dataRootOf(config));
    } catch { /* 记不了不影响发送 */ }
  };
  const doRecall = async (target: ReplyTarget, index: number): Promise<boolean> => {
    const arr = sentByPeer.get(keyOf(target));
    if (!arr) return false;
    const item = arr[index - 1];
    if (!item) return false;
    try {
      await bot.recallMessage(item.target, item.id);
      arr.splice(index - 1, 1);
      if (!arr.length) sentByPeer.delete(keyOf(target));
      return true;
    } catch (err) {
      logger.error(`recall(${index}) failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  };
  /**
   * 扫出正文里所有**成对**的 LaTeX 公式区间（返回原文本上的 `[start, end)` 偏移）。
   *
   * ★ 2026-11-20 主人实测纠错：**只有 msg_type=2（markdown 通道）才渲染 LaTeX**；
   *   纯文本通道（msg_type=0）会原样显示成源码。所以成对 `$` 必须算作"有 markdown 语法"，
   *   纯文本兜底清洗时也必须把这些区间整体保护起来（否则 `_` `*` `>` 会被剥坏）。
   *
   * 判据（按 CodeRabbit #76 五轮意见收敛）：
   *   · `$` 前连续反斜杠为**奇数个**才算被转义；被转义的 `$` 一律不能当起止分隔符
   *     （`\$19.9，公式 $x_1$` 只认后一个公式，前面那个是价格）
   *   · 内容必须含非空白字符（`$ $` / `$$ $$` 不算，别白耗 markdown 频控额度）
   *   · 行内不跨行、≤2000 字符；块级 `$$…$$` 可跨行、≤4000 字符
   *   · 归一化把转义 `$` 换成占位符，但**长度不变**（否则长度上限被放宽、偏移也错位）
   */
  const scanLatexRanges = (text: string): Array<[number, number]> => {
    const src = String(text || '');
    const t = src.replace(/(\\*)\$/g, (m: string, bs: string) =>
      bs.length % 2 === 1 ? bs + '\u0001' : m,
    );
    const marks: number[] = [];
    for (let i = 0; i < t.length; i += 1) if (t.charAt(i) === '$') marks.push(i);
    const ranges: Array<[number, number]> = [];
    let k = 0;
    while (k < marks.length - 1) {
      const start = marks[k]!;
      const next = marks[k + 1]!;
      // ① 块级 `$$…$$`：开头的两个 `$` 必须相邻，闭合处同理
      if (next === start + 1) {
        let done = false;
        for (let m = k + 2; m < marks.length - 1; m += 1) {
          const end = marks[m]!;
          if (marks[m + 1] !== end + 1) continue;
          if (end - start - 2 > 4000) break;
          if (/\S/.test(t.slice(start + 2, end))) {
            ranges.push([start, end + 2]);
            k = m + 2;
            done = true;
            break;
          }
        }
        if (done) continue;
        k += 1;
        continue;
      }
      // ② 行内 `$…$`：与**下一个**未转义 `$` 配对，内容非空白、不跨行、≤2000 字符
      const body = t.slice(start + 1, next);
      if (body.length <= 2000 && !/[\r\n]/.test(body) && /\S/.test(body)) {
        ranges.push([start, next + 1]);
        k += 2;
        continue;
      }
      k += 1;
    }
    return ranges;
  };
  /** 正文里是否有成对的 LaTeX 公式（复用 scanLatexRanges —— 判定与保护必须同一套规则） */
  const hasLatexPair = (text: string): boolean => scanLatexRanges(text).length > 0;

  /**
   * 把 markdown 正文压成"纯文本通道(msg_type=0)"能原样显示的形态：
   *   · LaTeX 公式、at 标签先整体暂存 —— 清洗会剥掉 `_` `*` `>` 与标签尖括号
   *   · 去掉 md 标记字符，`[文字](url)` 只留文字
   *   · 最后原样还原暂存内容
   *
   * 2026-11-20（CodeRabbit #76 六轮）：抽成函数给两处复用 ——
   *   ① markdown 双通道被拒后的"被动纯文本"兜底、② 主动降级链里的纯文本发送。
   */
  const toPlainText = (content: unknown): string => {
    const src = String(content ?? '');
    const keep: string[] = [];
    const hold = (s: string): string => {
      keep.push(s);
      return `\u0001K${keep.length - 1}\u0001`;
    };
    let text = '';
    let cursor = 0;
    for (const [s, e] of scanLatexRanges(src)) {
      text += src.slice(cursor, s) + hold(src.slice(s, e));
      cursor = e;
    }
    text += src.slice(cursor);
    return text
      .replace(/<qqbot-at-user\s+id="[A-Za-z0-9]+"\s*\/>/g, (m) => hold(m))
      .replace(/<@[A-Za-z0-9]+>/g, (m) => hold(m))
      .replace(/[#*`_~>]/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\u0001K(\d+)\u0001/g, (_mm, idx: string) => keep[Number(idx)] ?? '')
      .trim();
  };
  // 出站富媒体降级判定: 内容无 markdown 语法(且无 @提及/qqbot 标签)→ 走纯文本通道(msg_type:0),
  // 避开 QQ 对 markdown 富媒体的严格频控(实测连发 5 条 markdown 后静默被拦)。
  const hasMarkdownSyntax = (text: string): boolean => {
    const t = String(text || '');
    return (
      // ★ 2026-11-13（主人私聊实测：头像 md 原样显示成文字）：
      //   **图片语法必须直接判成 markdown** —— 只有 msg_type=2 才渲染图片。
      //   原来靠下面那条 `\[([^\]\n]+)\]\(https?:…\)` 顺带命中，但 alt 里只要有半角 `]`
      //   （机器人名 `[lv1魅魔]…` 就是），整条就判不出来 ⇒ 走纯文本通道 ⇒ 语法露在聊天里。
      t.includes('![') || t.includes('qqbot-media://') ||
      // ★ 2026-11-20（主人实测，纠正旧认知）：**LaTeX 公式只走 markdown 通道(msg_type=2)才渲染**。
      //   纯文本通道(msg_type=0)会把 `$\textcolor{…}{\text{…}}$` 原样显示成源码。
      //   dock 卡片编辑器能渲染 latex，正是因为它没经过这里、直接发了 msg_type=2。
      //   ⇒ 正文里只要出现成对的 `$…$` / `$$…$$` 就必须判成 markdown，不许降级成纯文本。
      hasLatexPair(t) ||
      /<@[A-Za-z0-9]+>|<qqbot-at-user|<qqbot-at-everyone|<emoji:|<#/.test(t) ||
      t.includes('```') || t.includes('`') ||
      /(^|\n)\s*(#{1,6}\s|>\s?|[-*+]\s|\d+\.\s)/.test(t) ||
      /\*\*[^*]+\*\*/.test(t) ||
      /\[([^\]\n]+)\]\(https?:[^)\n]+\)/.test(t) ||
      /~~[^~\n]+~~/.test(t)
    );
  };

  /**
   * owners[0] 自动高配额兜底防错：
   * 默认把 owners[0] 当开发者探测 50→48 条被动额度；若某群实际未获 50 条资格
   * （例如 owners[0] 只是群管而非开放平台开发者），被动回复撞上限被拒时立刻回落 5 条并冷却 30 分钟。
   */
  const maybeDowngradeAutoHighQuota = (
    target: { scope?: string; targetId?: string; msgId?: string },
    errText: string,
  ): void => {
    if (target.scope !== 'group' || !target.targetId || !target.msgId) return;
    if (!/(?:40034005|40054005|304023|304103|被动.*(?:上限|超限|次数|限制)|回复次数|passive.*limit|msg.*limit|exceed)/i.test(errText)) {
      return;
    }
    const explicit = config.highPassiveQuotaGroups;
    if (Array.isArray(explicit) && (explicit.includes('*') || explicit.includes(target.targetId))) {
      return;
    }
    const owner0 = String(manager.adminOwners?.()?.[0] ?? '').trim();
    if (!owner0) return;
    const primaryApi = manager.groupAdmin ?? manager.mediaApi;
    if (primaryApi?.peekDeveloperHighQuota?.(target.targetId, owner0) !== true) return;
    for (const api of [manager.groupAdmin, manager.mediaApi]) {
      try { api?.markDeveloperHighQuotaRejected?.(target.targetId, owner0); } catch { /* ignore */ }
    }
    logger.warn(
      `[im-qqbot] 群 ${target.targetId} 基于 owners[0] 自动放宽的 48 条被动额度被平台拒绝(${errText}) → 已自动回落 5 条上限冷却 30 分钟（请确认 owners[0] 为机器人开发者本人，或显式配置 highPassiveQuotaGroups）`,
    );
  };

  const sender: QQBotSender = {
    sendMarkdown: async (rawTarget, content) => {
      // 统一经过被动 msg_id 守卫：已拉黑或超 60 分钟的死锚点剥离；纯主动无锚点时智能借用 60 分钟内最新有效入站 msg_id
      const target = passiveGuard.resolveTarget(rawTarget, { allowBorrow: true });
      // ★ 2026-12-06（审计 1.3）：`rawText` 必须提到 try 外面 —— catch 里的整条降级链
      //   （转主动 / 被动纯文本 / 主动纯文本）都要用**本地图已重写**的版本。
      let rawText = String(content || '');
      // ★ 2026-12-06（审查 M1 · 隐私）：纯文本出口统一过 `markdownImagesToPlainPlaceholder` ——
      //   图片上传失败时 `rewriteLocalMarkdownImages` 会留下本地路径，而 `hasMarkdownSyntax()`
      //   认不出 `[MEDIA:image|D:\…]` ⇒ 落到 `sendText` ⇒ 绝对路径（含用户名/目录树）进群。
      //   细节与反例见该函数的注释。
      try {
        // 2026-10-21: markdown 通道也要自动传本地图 ——
        //   扩展工具 send_md / 卡片 / sendText 都直接走这个 sender.sendMarkdown，
        //   绕过了 OutboundRouter.send() 里的那次重写，所以这里必须再来一次。
        if (rawText.indexOf('![') >= 0) {
          try {
            const ga = manager.groupAdmin ?? manager.mediaApi;
            if (ga) rawText = await rewriteLocalMarkdownImages(rawText, { apiCall: ga.apiCall.bind(ga) } as never);
            // ★ 2026-12-06（审计 1.3）：这里原来有一段
            //   `throw new Error('图上传失败 … 本条未发送')`，但它就在**同一个 try 里**，
            //   会被下面那句 `catch { 失败保留原样 }` 立刻吞掉 —— 既没拦住发送、也没留痕迹，
            //   是一段纯死代码。删掉。
            //   现在的语义与 README 承诺一致：**图传不上去就保留原文字，绝不阻断正文**。
          } catch { /* 失败保留原样 */ }
        }
        // 引用消息(2026-09-13 主人定): AI 写 [rf:短号] → 台账查表还原 msg_id, 出站带 message_reference 以"引用"形式发出
        const refId = target.referenceMessageId;
        if (refId) {
          // 保留 target(含 msgId 被动回复)+ 加引用 —— SDK send(): body.msg_id 与 body.message_reference 并存,
          // 2026-09-13 修: 之前用 tgtNoMsg 去 msgId 变纯主动, 主动消息易被 QQ 静默拦, 主人测试看不到引用
          const hasMd = hasMarkdownSyntax(rawText);
          // ★ 2026-12-06（CodeRabbit 第五轮 Outside diff · 隐私）：引用出口同样必须清理上传失败残留的本地图路径，
          //   Markdown 引用保留成功图、剥本地失败图；纯文本引用统一折成中文占位。
          const refBody = hasMd
            ? { target, msgType: 2 as const, markdown: { content: stripMediaImageMarkers(rawText) }, messageReference: { message_id: refId } }
            : { target, msgType: 0 as const, content: markdownImagesToPlainPlaceholder(rawText), messageReference: { message_id: refId } };
          try {
            const resp = (await bot.send(refBody as never)) as { id?: string } | undefined;
            pushSent(target, resp?.id, rawText, 'text', resp);
            return resp;
          } catch (refErr) {
            logger.warn(`引用消息发送失败, 降级为普通发送: ${refErr instanceof Error ? refErr.message : String(refErr)}`);
            // fallthrough: 去掉引用, 走原有发送路径
          }
        }
        // 纯文本降级: 无 markdown 语法/@标签 → 直接纯文本通道, 省富媒体额度与频控
        if (!hasMarkdownSyntax(rawText)) {
          // ★ 图片一律折成占位（见 markdownImagesToPlainPlaceholder 注释）：这是"上传失败后路径漏进群"的主出口
          const respT = (await bot.sendText(target, markdownImagesToPlainPlaceholder(rawText))) as { id?: string } | undefined;
          pushSent(target, respT?.id, rawText, 'text', respT);
          return respT;
        }
        // ★ 2026-12-06（审查 M1b）：md 出口也要剥**残余的** `[MEDIA:image|路径]` ——
        //   同一段里只要还有别的 markdown 语法就会走这条路，裸标记会被卡片当字面量显示出来。
        //   只剥标记、**不动** `![说明](qqbot-media://…)`（那是上传成功的、要真显示成图）。
        const resp = (await bot.sendMarkdown(target, stripMediaImageMarkers(rawText))) as { id?: string } | undefined;
        pushSent(target, resp?.id, rawText, 'text', resp);
        return resp;
      } catch (err) {
        const firstErr = err instanceof Error ? err.message : String(err);
        const triedPlainPassive = !hasMarkdownSyntax(rawText);
        // 出站失败落盘（2026-10-08 加）：以后"某个会话发不出消息"能直接查这条日志，不用靠猜。
        diagWrite(
          'qqbot-send-diag',
          `[${new Date().toISOString()}] sendMarkdown 失败: scope=${target.scope} target=${String(target.targetId ?? '').slice(0, 12)}… msgId=${target.msgId ? `…${String(target.msgId).slice(-8)}` : '(无)'} eventId=${target.eventId ? `…${String(target.eventId).slice(-8)}` : '(无)'} err=${firstErr}`,
        );

        // ── ① 被动回复锚点(msgId / eventId) 被拒 → 标记死锚点拉黑并去掉锚点转主动重试 ────────
        passiveGuard.noteSendError(target.msgId, err);
        maybeDowngradeAutoHighQuota(target, firstErr);
        let plainTarget: typeof target = target;
        if (target.msgId || target.eventId) {
          if (triedPlainPassive) {
            // ★ Minor #2：首轮已是被动纯文本并失败，不再升级试主动 markdown（白耗额度/40034127）
            //   也不重复打同一条失败的被动 sendText，直接去锚点进入 ② 主动纯文本/召回降级链。
            plainTarget = { scope: target.scope, targetId: target.targetId } as typeof target;
          } else {
            try {
              const act = { scope: target.scope, targetId: target.targetId } as typeof target;
              const r0 = (await bot.sendMarkdown(act, stripMediaImageMarkers(rawText))) as { id?: string } | undefined;
              pushSent(act, r0?.id, rawText, 'text', r0);
              logger.warn(`被动回复被拒(锚点失效) → 已去掉锚点转主动发送成功: ${firstErr}`);
              diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] 已降级为主动发送成功 target=${String(target.targetId ?? '').slice(0, 12)}…`);
              return r0;
            } catch (errA) {
              const secondErr = errA instanceof Error ? errA.message : String(errA);
              logger.error(`被动回复被拒且转主动也失败: 被动轮=${firstErr} / 主动轮=${secondErr}`);
              diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] 转主动仍失败 target=${String(target.targetId ?? '').slice(0, 12)}… err=${secondErr}`);
              // ★ 被动 md / 主动 md 都失败：若是内容/模板类拒绝，带原锚点（msgId 或 eventId）试一次被动纯文本
              try {
                const passivePlain = toPlainText(markdownImagesToPlainPlaceholder(rawText));
                if (passivePlain) {
                  const rp = (await bot.sendText(target, passivePlain)) as { id?: string } | undefined;
                  pushSent(target, rp?.id, rawText, 'text', rp);
                  logger.warn(`markdown 双通道被拒 → 已用被动纯文本发送成功: ${firstErr}`);
                  diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] 被动纯文本兜底成功 target=${String(target.targetId ?? '').slice(0, 12)}…`);
                  return rp;
                }
              } catch (errP) {
                logger.warn(`被动纯文本也失败, 继续主动降级链: ${errP instanceof Error ? errP.message : String(errP)}`);
              }
              // 被动 md / 主动 md / 被动纯文本都失败 → 落到 ②，用**去掉锚点**的目标继续降级。
              plainTarget = { scope: target.scope, targetId: target.targetId } as typeof target;
            }
          }
        }

        // ── ② 纯主动(无 msgId/eventId) → 降级链: 纯文本 → c2c is_wakeup ──
        {
          // 纯文本形态统一由 toPlainText 产出（公式/at 标签整体保护，见其注释）
          const plain = toPlainText(markdownImagesToPlainPlaceholder(rawText));
          if (plain) {
            try {
              const r2 = (await bot.sendText(plainTarget, plain)) as { id?: string } | undefined;
              pushSent(plainTarget, r2?.id, rawText, 'text', r2);
              logger.warn(`主动推送 markdown 被拒, 已降级纯文本发送: ${firstErr}`);
              return r2;
            } catch (err2) {
              if (plainTarget.scope === 'c2c') {
                try {
                  const r3 = (await bot.sendWakeup(plainTarget, plain)) as { id?: string } | undefined;
                  pushSent(plainTarget, r3?.id, rawText, 'text', r3);
                  logger.warn(`主动纯文本被拒, 已降级 is_wakeup 召回通道: ${err2 instanceof Error ? err2.message : String(err2)}`);
                  return r3;
                } catch (err3) {
                  logger.error(`主动推送三通道全拒: md=${firstErr} / text=${err2 instanceof Error ? err2.message : String(err2)} / wakeup=${err3 instanceof Error ? err3.message : String(err3)}`);
                  throw err3;
                }
              }
              logger.error(`主动推送两通道被拒: md=${firstErr} / text=${err2 instanceof Error ? err2.message : String(err2)}`);
              throw err2;
            }
          }
        }
        throw err;
      }
    },
    // 纯文本发送通道（不解析 Markdown、不触发本地图片上传，但统一脱敏本地图片路径，保留主动 c2c sendWakeup 降级且不确定网络错不补发）
    sendText: async (rawTarget, content) => {
      const target = passiveGuard.resolveTarget(rawTarget, { allowBorrow: true });
      const rawText = String(content ?? '');
      const safeText = markdownImagesToPlainPlaceholder(rawText);
      const tryC2cWakeup = async (actTarget: typeof target, prevErr: unknown) => {
        if (actTarget.scope !== 'c2c' || isUncertainNetworkError(prevErr)) throw prevErr;
        try {
          const rw = (await bot.sendWakeup(actTarget, safeText)) as { id?: string } | undefined;
          pushSent(actTarget, rw?.id, safeText, 'text', rw);
          logger.warn(`纯文本主动发送被拒, 已降级 is_wakeup 召回通道: ${prevErr instanceof Error ? prevErr.message : String(prevErr)}`);
          return rw;
        } catch (errW) {
          logger.error(`纯文本主动推送与 is_wakeup 均失败: text=${prevErr instanceof Error ? prevErr.message : String(prevErr)} / wakeup=${errW instanceof Error ? errW.message : String(errW)}`);
          throw errW;
        }
      };
      try {
        const resp = (await bot.sendText(target, safeText)) as { id?: string } | undefined;
        pushSent(target, resp?.id, safeText, 'text', resp);
        return resp;
      } catch (err) {
        if (isUncertainNetworkError(err)) throw err;
        passiveGuard.noteSendError(target.msgId, err);
        maybeDowngradeAutoHighQuota(target, err instanceof Error ? err.message : String(err));
        if (target.msgId || target.eventId) {
          const { msgId: _m, eventId: _e, ...proactive } = target;
          try {
            const resp2 = (await bot.sendText(proactive, safeText)) as { id?: string } | undefined;
            pushSent(proactive, resp2?.id, safeText, 'text', resp2);
            return resp2;
          } catch (err2) {
            return await tryC2cWakeup(proactive, err2);
          }
        }
        return await tryC2cWakeup(target, err);
      }
    },
    // 官方 20261021：图文卡片 msg_type=8（群聊/单聊都支持）
    // ⚠️ 2026-10-29 实测踩坑：SDK 的 bot.send() 只白名单了
    //   msg_id/msg_type/content/markdown/ark/embed/media/keyboard/messageReference/**extra**
    //   —— **没有 card**！直接传 { card } 会被静默丢弃，body 只剩 msg_type=8 ⇒ 卡片渲染成纯文本。
    //   正解：走 extra 透传（SDK 里 ）。
    sendTuwenCard: async (target, card) => {
      const resp = (await bot.send({ target, msgType: 8, extra: { card } } as never)) as { id?: string } | undefined;
      pushSent(target, resp?.id, undefined, 'text', resp);
      return resp;
    },
    sendMarkdownWithKeyboard: async (target, content, keyboard) => {
      // 卡片按钮(审批/提问): bot.send 显式 msg_type=2 + keyboard。
      // 失败直接抛(不静默降级)——由调用方决定文本兜底, 避免"卡片+文本码"双发。
      const resp = (await bot.send(
        { target, msgType: 2, markdown: { content }, keyboard: keyboard as never },
      )) as { id?: string } | undefined;
      pushSent(target, resp?.id, content, 'text', resp);
      return resp;
    },
    sendDecorated: async (rawTarget, content, decorations, signal) => {
      const target = passiveGuard.resolveTarget(rawTarget, { allowBorrow: true });
      // ★ 2026-12-19：一等公民出站装饰发送（keyboard + suggest_prompt）。
      //   · 复用 rewriteLocalMarkdownImages() 预处理扩展 rewrite() 新增的本地 Markdown 图片；
      //   · suggest_prompt 仅单聊(c2c)有效并防呆归一化（≤3 条、≤20 码点、非空去重）；群聊自动剥离；
      //   · 普通文本首发保留原字符（只做图片路径脱敏），仅 Markdown→纯文本降级时走 toPlainText；
      //   · 降级优先保留被动 msgId 锚点避免误烧主动配额；不确定超时/断网错（含 undici cause）绝不重试；
      //   · 可选传入前台 AbortSignal：硬超时后立即停止内部降级/兜底重发，后台任务不传保持原降级行为。
      if (signal?.aborted) return undefined;
      let rawText = String(content || '');
      const hasKeyboard = decorations.keyboard !== undefined;
      const suggestPrompt = (() => {
        if (target.scope !== 'c2c' || !Array.isArray(decorations.suggestPrompt)) return undefined;
        const out: Array<{ text: string }> = [];
        const seen = new Set<string>();
        for (const item of decorations.suggestPrompt) {
          const s = String(item?.text ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
          if (!s) continue;
          const clipped = Array.from(s).slice(0, 20).join('').trim();
          if (!clipped || seen.has(clipped)) continue;
          seen.add(clipped);
          out.push({ text: clipped });
          if (out.length >= 3) break;
        }
        return out.length > 0 ? out : undefined;
      })();
      if (!hasKeyboard && !suggestPrompt) {
        return sender.sendMarkdown(target, rawText);
      }
      if (rawText.indexOf('![') >= 0) {
        try {
          const ga = manager.groupAdmin ?? manager.mediaApi;
          if (ga) rawText = await rewriteLocalMarkdownImages(rawText, { apiCall: ga.apiCall.bind(ga) } as never);
        } catch { /* 上传失败保留原样，后续由 stripMediaImageMarkers / markdownImagesToPlainPlaceholder 脱敏 */ }
      }
      const refId = target.referenceMessageId;
      const messageReference = refId ? { message_id: refId } : undefined;
      const activeTarget = { scope: target.scope, targetId: target.targetId } as typeof target;
      const hasAnchor = !!(target.msgId || target.eventId);

      const sendOnce = async (
        tg: typeof target,
        useMd: boolean,
        withKb: boolean,
        withSp: boolean,
        stripMdToPlain: boolean,
      ): Promise<{ id?: string } | undefined> => {
        if (signal?.aborted) return undefined;
        const extra = withSp && suggestPrompt ? { suggest_prompt: suggestPrompt } : undefined;
        const plainContent = stripMdToPlain
          ? (toPlainText(markdownImagesToPlainPlaceholder(rawText)) || markdownImagesToPlainPlaceholder(rawText))
          : markdownImagesToPlainPlaceholder(rawText);
        const body = useMd
          ? {
              target: tg,
              msgType: 2 as const,
              markdown: { content: stripMediaImageMarkers(rawText) },
              ...(withKb ? { keyboard: decorations.keyboard as never } : {}),
              ...(extra ? { extra } : {}),
              ...(messageReference && tg === target ? { messageReference } : {}),
            }
          : {
              target: tg,
              msgType: 0 as const,
              content: plainContent,
              ...(extra ? { extra } : {}),
              ...(messageReference && tg === target ? { messageReference } : {}),
            };
        const resp = (await bot.send(body as never)) as { id?: string } | undefined;
        pushSent(tg, resp?.id, rawText, 'text', resp);
        return resp;
      };

      const wantMd = hasKeyboard || hasMarkdownSyntax(rawText);
      if (signal?.aborted) return undefined;
      try {
        return await sendOnce(target, wantMd, hasKeyboard, !!suggestPrompt, false);
      } catch (err1) {
        if (isUncertainNetworkError(err1)) throw err1;
        if (signal?.aborted) return undefined;
        const firstErr = err1 instanceof Error ? err1.message : String(err1);
        passiveGuard.noteSendError(target.msgId, err1);
        maybeDowngradeAutoHighQuota(target, firstErr);
        logger.warn(`带装饰出站失败(${wantMd ? 'md' : 'text'}): ${firstErr}`);
        diagWrite(
          'qqbot-send-diag',
          `[${new Date().toISOString()}] sendDecorated 失败: scope=${target.scope} target=${String(target.targetId ?? '').slice(0, 12)}… kb=${hasKeyboard} sp=${suggestPrompt?.length ?? 0} err=${firstErr}`,
        );

        // ① 先在保留被动锚点的前提下做形态降级（避免无 MD 权限或气泡被拒时误烧稀缺的主动配额）
        if (!hasKeyboard && suggestPrompt && wantMd) {
          if (signal?.aborted) return undefined;
          try {
            return await sendOnce(target, false, false, true, true);
          } catch (errPlainPassive) {
            if (isUncertainNetworkError(errPlainPassive)) throw errPlainPassive;
          }
        }
        if (hasKeyboard && suggestPrompt) {
          if (signal?.aborted) return undefined;
          try {
            return await sendOnce(target, true, true, false, false);
          } catch (errKbPassive) {
            if (isUncertainNetworkError(errKbPassive)) throw errKbPassive;
          }
        }

        // ② 被动锚点可能已失效 → 摘锚点转主动重试完整装饰及形态降级
        if (hasAnchor) {
          if (signal?.aborted) return undefined;
          try {
            return await sendOnce(activeTarget, wantMd, hasKeyboard, !!suggestPrompt, false);
          } catch (errAct) {
            if (isUncertainNetworkError(errAct)) throw errAct;
            logger.warn(`带装饰转主动仍失败: ${errAct instanceof Error ? errAct.message : String(errAct)}`);
          }
          if (!hasKeyboard && suggestPrompt && wantMd) {
            if (signal?.aborted) return undefined;
            try {
              return await sendOnce(activeTarget, false, false, true, true);
            } catch (errPlainAct) {
              if (isUncertainNetworkError(errPlainAct)) throw errPlainAct;
            }
          }
          if (hasKeyboard && suggestPrompt) {
            if (signal?.aborted) return undefined;
            try {
              return await sendOnce(activeTarget, true, true, false, false);
            } catch (errKbAct) {
              if (isUncertainNetworkError(errKbAct)) throw errKbAct;
            }
          }
        }

        // ③ 最终兜底：回落正常 sendMarkdown（完整降级链，绝不丢正文；已中止则不再补发）
        if (signal?.aborted) return undefined;
        return sender.sendMarkdown(target, rawText);
      }
    },
    // ★ M8：SDK 1.1.0 `openStream` 要求 C2C + `target.msgId`，且 `eventId` 读的是顶层 `opts.eventId`（不是 `opts.target.eventId`）
    // ★★ 4.1（第十七版修正）：**流式消息也要登记进 `sentByPeer`** ——
    //   原来 `openStream` 不调 `pushSent`，而 v2 私聊回复已经实际走流式，
    //   于是下一轮 `[RECALL]` 查不到这条消息（返回 false，或撤错更早的静态消息）。
    //   这里包装返回的流会话：从 `update`/`complete` 的返回值里捕获消息 id，
    //   **只在 `complete()` 成功时登记一次**（被中止的流不登记）。
    openStream: (target) => {
      const session = bot.openStream({
        target: {
          scope: target.scope,
          targetId: target.targetId,
          msgId: target.msgId as string,
        },
        ...(target.eventId ? { eventId: target.eventId } : {}),
      });
      let streamMsgId: string | undefined;
      let lastAttemptedText = '';
      const capture = (out: unknown): void => {
        const o = out as { message?: { id?: string }; id?: string } | undefined;
        const id = o?.message?.id ?? o?.id;
        if (id) streamMsgId = id;
        const sdkId = (session as unknown as { streamMsgId?: unknown }).streamMsgId;
        if (!streamMsgId && typeof sdkId === 'string' && sdkId) streamMsgId = sdkId;
      };
      const readSdkConfirmedText = (): string | undefined => {
        const raw = (session as unknown as { lastSentText?: unknown }).lastSentText;
        return typeof raw === 'string' ? raw : undefined;
      };
      return {
        update: async (text: string) => {
          lastAttemptedText = text;
          const out = await session.update(text);
          capture(out);
          const confirmed = readSdkConfirmedText();
          if (confirmed !== undefined) {
            return {
              delivered: confirmed === text && text.length > 0,
              deliveredText: confirmed,
              raw: out,
            };
          }
          return out;
        },
        complete: async () => {
          const out = await session.complete();
          capture(out);
          const confirmed = readSdkConfirmedText() ?? lastAttemptedText;
          // ★ 只登记一次；传入实际送达的流式正文，避免引用该消息时退化为 [empty message]
          if (streamMsgId) pushSent(target, streamMsgId, confirmed, 'text', out);
          return { deliveredText: confirmed, raw: out };
        },
        getConfirmedText: () => readSdkConfirmedText(),
      };
    },
    sendMedia: async (rawTarget, kind, source) => {
      // ── 远程 URL SSRF 安全校验（阻止模型输出的内网/元数据链接触达本机服务） ──
      if (source.url) {
        await validateRemoteMediaUrl(source.url);
      }
      // ── P1 表情包闸门(唯一咽喉, [MEDIA]标记 与 send_media 工具都汇于此) ──
      // 必须在 passiveGuard.resolveTarget 借用之前检查，避免被闸门拦截的图白耗 borrowCount
      // 只对"库内图片的主动发送"生效; URL/非库路径/语音视频文件放行。
      let gateHit = false;
      if (kind === 'image' && source.localPath) {
        const groupId = rawTarget.scope === 'group' ? rawTarget.targetId : undefined;
        const verdict = stickerGate.checkMedia({ groupId, kind, localPath: source.localPath });
        if (!verdict.allowed) {
          throw new StickerGateDenied(verdict.reason ?? '被闸门拦截');
        }
        gateHit = verdict.isSticker && !!groupId;
      }
      const target = passiveGuard.resolveTarget(rawTarget, { allowBorrow: true });
      const srcOpt = source.url
        ? { url: source.url }
        : source.localPath
          ? { localPath: source.localPath }
          : {};
      const rawFileName = typeof source.fileName === 'string'
        ? basename(source.fileName.replace(/\\/g, '/')).replace(/[\r\n\0]/g, '').trim()
        : '';
      const fileName = rawFileName && rawFileName !== '.' && rawFileName !== '..' ? rawFileName : undefined;
      /**
       * ★ 2026-11-07（主人问"caps.file 没有优先被动再主动吗"）：确实没有。
       *   文本走 `sendMarkdown` 有"被动被拒 → 去掉 msgId 转主动"的降级，
       *   但图片/语音/视频/**文件** 这条 `sendMedia` 是把 target 原样丢给 SDK —— 
       *   一旦那个 target 带着**过期/用尽的 msgId**，QQ 直接拒，媒体就悄悄没了。
       *   扩展的 `caps.image/voice/video/file/media` 全汇到这里 ⇒ 在这里补一次降级，全覆盖。
       */
      let usedTarget = target;
      let sentKind: 'image' | 'video' | 'voice' | 'file' = kind;
      const doSend = (t: typeof target) => {
        if (kind === 'image') return bot.sendImage(t, srcOpt);
        if (kind === 'video') return bot.sendVideo(t, srcOpt);
        if (kind === 'voice') return bot.sendVoice(t, srcOpt);
        return bot.sendFile(t, srcOpt, fileName ? { fileName } : undefined);
      };
      const tryVoiceToFileFallback = async (fallbackTarget: typeof target, voiceErr: unknown) => {
        if (kind !== 'voice' || isUncertainNetworkError(voiceErr)) return undefined;
        const fallbackName = fileName
          || (source.localPath ? basename(source.localPath.replace(/\\/g, '/')) : undefined)
          || 'voice-audio.mp3';
        logger.warn?.(`语音发送失败 → 自动降级为文件发送 (${fallbackName}): ${voiceErr instanceof Error ? voiceErr.message : String(voiceErr)}`);
        const fileResp = await bot.sendFile(fallbackTarget, srcOpt, { fileName: fallbackName });
        usedTarget = fallbackTarget;
        sentKind = 'file';
        diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] sendMedia(voice) 降级 sendFile 成功 target=${String(fallbackTarget.targetId ?? '').slice(0, 12)}… file=${fallbackName}`);
        return fileResp;
      };
      let out: { message?: { id?: string } } | undefined;
      try {
        out = await doSend(target);
      } catch (err) {
        const firstErr = err instanceof Error ? err.message : String(err);
        // 表情包闸门是"我们自己不放"，不确定网络错误禁重试防双发
        if (err instanceof StickerGateDenied || isUncertainNetworkError(err)) throw err;
        passiveGuard.noteSendError(target.msgId, err);
        maybeDowngradeAutoHighQuota(target, firstErr);
        // ★ 2026-12-08（CodeRabbit Outside diff）：**两种锚点都不存在**才算"本来就是主动"。
        //   交互回执（提问卡/扩展按钮）只有 `eventId`：被平台拒了也得走去锚点重试那条路，
        //   否则这里直接 throw —— 回执永远送不到，而且宿主侧只留一行"主动失败"，看不出来。
        if (!target.msgId && !target.eventId) {
          // 语音主动失败 → 尝试降级发文件（格式/时长超限时仍可送达音频）
          try {
            const fb = await tryVoiceToFileFallback(target, err);
            if (fb !== undefined) out = fb;
          } catch (fbErr) {
            // 若降级发文件遭遇超时/断网等不确定投递错误，必须向上传播该错误阻止上层误重试导致文件双发
            if (isUncertainNetworkError(fbErr)) throw fbErr;
            logger.warn?.(`语音降级文件发送也失败: ${fbErr instanceof Error ? fbErr.message : String(fbErr)}`);
          }
          if (!out) {
            // 本来就是主动：失败必须留痕（原来这里直接抛，宿主零痕迹）
            logger.warn?.(`媒体(主动)发送失败 kind=${kind}: ${firstErr}`);
            diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] sendMedia(${kind}) 主动失败 target=${String(target.targetId ?? '').slice(0, 12)}… err=${firstErr}`);
            throw err;
          }
        } else {
          const act = { scope: target.scope, targetId: target.targetId } as typeof target;
          logger.warn?.(`媒体被动发送失败 → 去掉锚点转主动重试: ${firstErr}`);
          try {
            out = await doSend(act);
            usedTarget = act;
            diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] sendMedia(${kind}) 被动失败→转主动成功 target=${String(target.targetId ?? '').slice(0, 12)}…`);
          } catch (err2) {
            // 语音主动重试仍失败 → 兜底降级发文件
            try {
              const fb = await tryVoiceToFileFallback(act, err2);
              if (fb !== undefined) out = fb;
            } catch (fbErr) {
              if (isUncertainNetworkError(fbErr)) throw fbErr;
              logger.warn?.(`语音被动+主动后降级文件仍失败: ${fbErr instanceof Error ? fbErr.message : String(fbErr)}`);
            }
            if (!out) {
              // ★ 2026-11-07（另一个窗口实测挖到）：这第二跳原来**没有 try/catch** ——
              //   主动也失败时异常直接往上抛，没 warn、没 diag，扩展只拿到一个 false，宿主零痕迹。
              const secondErr = err2 instanceof Error ? err2.message : String(err2);
              logger.error?.(`媒体被动+主动都失败 kind=${kind}: 被动=${firstErr} / 主动=${secondErr}`);
              diagWrite('qqbot-send-diag', `[${new Date().toISOString()}] sendMedia(${kind}) 被动+主动都失败 target=${String(target.targetId ?? '').slice(0, 12)}… 被动err=${firstErr} | 主动err=${secondErr}`);
              throw err2;
            }
          }
        }
      }
      const id = out?.message?.id;
      pushSent(usedTarget, id, undefined, sentKind, out);
      // 发送成功后才记录(失败不占预算/去重); 库内图且群内才算表情包发送
      if (gateHit && id !== undefined && source.localPath) {
        try {
          stickerGate.noteSent(target.scope === 'group' ? target.targetId : undefined, source.localPath);
        } catch { /* 记录失败不影响发送 */ }
      }
      return { id };
    },
    recallLast: (target) => doRecall(target, 1),
    recallByIndex: (target, index) => doRecall(target, index),
    // c2c 主动召回(官方 is_wakeup:true; 群聊调用会抛, 由调用方保证只用于 c2c)
    sendC2cWakeup: (target, content) => bot.sendWakeup(target, content),
  };

  // 把发送能力注入 SessionManager，供 QQ 会话 provide qqChannel 服务给通道工具
  manager.installChannelSender(sender);
  // 全局桥: 通道工具 execute 的兜底解析(不依赖 setup/provide, 防重启后 setup 未跑)
  setChannelBridge({ manager, sender });

  // ── 群事件(M2 群组管理器 + P2.5): rawEvent 分发 ──
  //  · GROUP_JOIN_REQUEST / GROUP_MEMBER_ADD: intent GROUP_MEMBER_EVENT(1<<24), 需 watchJoinRequests 已扩 intents;
  //  · GROUP_ADD_ROBOT: intent GROUP_AND_C2C_EVENT(1<<25, SDK FULL_INTENTS 基础订阅即收)。
  // 同一 bot 仅一个群管理实例; 事件带 group_openid, 天然按群路由。
  bot.on('rawEvent', (rawCtx: { eventType?: string; data?: unknown }) => {
    const et = rawCtx.eventType;
    if (et === 'GROUP_JOIN_REQUEST') {
      logger.info(`[group-join] rawEvent GROUP_JOIN_REQUEST 到达`);
      void handleGroupJoinRequestEvent(rawCtx.data, { sender, config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-join] 事件处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_MEMBER_ADD') {
      logger.info(`[group-hub] rawEvent GROUP_MEMBER_ADD 到达`);
      void handleGroupMemberAddEvent(rawCtx.data, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] member_add 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_ADD_ROBOT') {
      logger.info(`[group-hub] rawEvent GROUP_ADD_ROBOT 到达`);
      void handleGroupAddRobotEvent(rawCtx.data, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] add_robot 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_DEL_ROBOT') {
      logger.info(`[group-hub] rawEvent GROUP_DEL_ROBOT 到达`);
      void handleGroupDelRobotEvent(rawCtx.data, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] del_robot 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_MEMBER_REMOVE') {
      logger.info(`[group-hub] rawEvent GROUP_MEMBER_REMOVE 到达`);
      void handleGroupMemberRemoveEvent(rawCtx.data, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] member_remove 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'FRIEND_ADD') {
      logger.info(`[group-hub] rawEvent FRIEND_ADD 到达`);
      void handleFriendAddEvent(rawCtx.data, { config, logger }).catch((err: unknown) => {
        logger.error(`[group-hub] friend_add 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'FRIEND_DEL') {
      logger.info(`[group-hub] rawEvent FRIEND_DEL 到达`);
      void handleFriendDelEvent(rawCtx.data, { config, logger }).catch((err: unknown) => {
        logger.error(`[group-hub] friend_del 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_BOT_PROACTIVE_MSG_CHANGE') {
      logger.info(`[group-hub] rawEvent GROUP_BOT_PROACTIVE_MSG_CHANGE 到达`);
      void handleGroupBotProactiveMsgChangeEvent(rawCtx.data, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] group_bot_proactive_msg_change 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_MEMBER_ROLE_CHANGE') {
      logger.info(`[group-hub] rawEvent GROUP_MEMBER_ROLE_CHANGE 到达`);
      void handleGroupMemberRoleChangeEvent(rawCtx.data, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] member_role_change 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_BOT_PERMISSION_CHANGE') {
      logger.info(`[group-hub] rawEvent GROUP_BOT_PERMISSION_CHANGE 到达`);
      void handleGroupBotPermissionChangeEvent(rawCtx.data, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] bot_permission_change 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_BOT_RECV_SCOPE_CHANGE') {
      logger.info(`[group-hub] rawEvent GROUP_BOT_RECV_SCOPE_CHANGE 到达`);
      void handleGroupBotRecvScopeChangeEvent(rawCtx.data, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] bot_recv_scope_change 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_MSG_REJECT' || et === 'C2C_MSG_REJECT') {
      const scope = et === 'GROUP_MSG_REJECT' ? 'group' : 'c2c';
      logger.info(`[group-hub] rawEvent ${et} 到达`);
      void handleMsgRejectEvent(rawCtx.data, scope, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] ${et} 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (et === 'GROUP_MSG_RECEIVE' || et === 'C2C_MSG_RECEIVE') {
      const scope = et === 'GROUP_MSG_RECEIVE' ? 'group' : 'c2c';
      logger.info(`[group-hub] rawEvent ${et} 到达`);
      void handleMsgReceiveEvent(rawCtx.data, scope, { config, logger, manager }).catch((err: unknown) => {
        logger.error(`[group-hub] ${et} 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    // 统一转发给当前实例通过 caps.onGatewayEvent() 订阅的扩展监听（单个扩展异常完全隔离）
    dispatchGatewayEvent(gwEventScope, et, rawCtx.data, logger);
  });

  // ── QQ 远程审批: ACP 模式接入(专家考古实证, 见 qq-approval.ts 头注) ──
  // ①dispatch: ownership(只处理本 bot 的 agent)+ enableApprovals 闸门;
  // ②监听: 注册在插件 apply ctx, 用 {prepend:true} 插到链首(抢在宿主 GUI 转发器 dsh-api-remotes 之前)。
  approvalController = new QqApprovalController(manager, sender, logger, () => config.approvalTimeoutMs);
  // 注册进 ns 注册表(Web 审批浮层经 settings-host 同源路由读写); ns 取 settingsNs 与 index.ts 一致(myNs 见顶部)
  registerApprovalController(myNs, approvalController);
  registerSessionManager(myNs, manager);
  // ⚠️ 2026-09-11 多实例修复: dispatch 不再走模块级单例(会被多实例覆盖) —— 直接把本实例的
  //    处理逻辑作为 handler 传入 makeApprovalListener(闭包捕获本实例 manager/controller)。
  const myApprovalHandler = ((request: unknown, next: () => Promise<string>) => {
    if (!config.enableApprovals) return next();
    const reqAgent = (request as { agent?: unknown }).agent;
    const rec = reqAgent ? manager.findByAgent(reqAgent as never) : undefined;
    if (!reqAgent || !rec) return next(); // 非本 bot agent → 放行给 GUI/ACP
    return approvalController!.request(request as never, next as never);
  }) as never;
  const offApprovalDispatch = setApprovalDispatch(myNs, myApprovalHandler as never);
  // 挂到宿主根 ctx(与 Web GUI 审批转发器同层)并 prepend 插链首 —— 保证本 bot 的审批先被 QQ 通道接管
    // issue #64: cordis ≥ 4.0.0-rc.12 移除了 ctx.root，读它**直接抛错**（`|| ctx` 兜底救不了）。
    // 这里原来抛在 WebSocket 建立**之前** ⇒ 网关完全起不来（Bot ready 从不打印、online=false）。
    const approvalCtx = rootOf(ctx) as unknown as {
    on(event: string, handler: (...args: unknown[]) => unknown, config?: { prepend?: boolean }): unknown;
  };
  // ★ 4.2：收下 disposer（挂在**根作用域**上，不拆的话连插件销毁都清不掉）
  trackListener(approvalCtx.on('approval/request', makeApprovalListener(myApprovalHandler as never) as never, { prepend: true }));

  // ── expose:'all' 的扩展工具：**启动即注册**（2026-10-10 主人定）────────────
  //  ⚠️ 之前它只挂在 agent/pre-step 上（那是"每个 QQ 会话每步"才触发）⇒
  //     QQ 不活跃时永远注册不上（主人原话："不能 qq 不活跃也注册吗" —— 对）。
  //  现在：插件启动就注册一次，并每 5 秒重试（最多 12 次，约 1 分钟）兜住"实例/扩展目录稍后才就绪"。
  //  用动态 import 避免与 channel-tools 的循环依赖；函数内部自己 `ctx.root ?? ctx`，幂等 + 节流。
  //  工具名 = `<name>__<人设id>`（分隔符只能是 [a-zA-Z0-9_-]，`@` 会被 LLM API 拒 —— 见 channel-tools 注释）。
  void (async () => {
    // ★ 2026-12-18（PR #155 复审 Major #2）：`seedExampleTools` 已前移至 `setupMiddlewares` 之前执行，
    //   commands / inbound / hooks / tools 在首次扫描前均已就位，这里不再重复铺设。
    for (let i = 0; i < 12; i++) {
      // ★ 4.2：网关已拆就别再注册了（原来会白跑满 60 秒，还可能往已停的实例里塞工具）
      if (gatewayDisposed) return;
      try {
        const ct = await import('../channel-tools.js');
        ct.ensureExtToolsGlobal(ctx);
      } catch { /* 单次失败继续重试 */ }
      // 可取消等待：dispose 后最多再等一个 tick 就退出（原来要等满 5s × 12 轮）
      for (let w = 0; w < 50; w += 1) {
        if (gatewayDisposed) return;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  })();
  logger.info('[im-qqbot] expose:all 扩展工具：启动即注册（含重试）已启动');

  // ── 首次运行"见面礼"：本包自带的扩展示例铺到用户的扩展目录（2026-10-10 主人定）──
  //   ⚠️ **实际执行已合并到上面那段**（CodeRabbit Major：原来两处各调一次 seedExampleTools，
  //   第二处拿到的是自己那次的计数，第一处的变更被吞掉）。这里只留说明，不再有空的 IIFE。
  //   纪律不变：只补不覆盖（用户改过的同名文件一律不动），失败静默，绝不影响启动。

  // ── 启动钩子（ext-hooks，第四套扩展；2026-10-12）────────────────────────────
  //   `{dataRoot}/.qqbot-extensions/hooks/*.mjs` 里的模块在**插件启动时自动跑一次**
  //   （不需要任何调用方触发）—— 用途：恢复上次没跑完的长期任务、注册监听、起定时器、预取数据。
  //
  //   ⚠️ 三条硬纪律（实现都在 features/ext-hooks.ts，这里只负责接线）：
  //     ① 单钩子独立 try/catch ⇒ 抛错绝不影响插件启动、也不影响其它钩子；
  //     ② 单钩子 30s 超时 ⇒ 异步钩子不会把启动拖死（超时只告警并放行）；
  //     ③ 目录缺失/为空完全安静 ⇒ 不报错、不打日志。
  //   放在 seedExampleTools 之后 ⇒ **首次安装当次启动**就能跑到刚铺进去的示例钩子（不用重启宿主）。
  //   与 seed 同为 fire-and-forget：不阻塞启动、永不抛出。
  void (async () => {
    try {
      const hooks = await import('../features/ext-hooks.js');
      // ── 2026-10-13：把“钩子能让 AI 开口”的能力接上 ────────────────────
      //   钩子没有“当前消息”，所以它只能点名目标会话：wakeTo(scope, peerId, text)。
      //   实现 = 同 appendWake 那条路（agent.followup + createUserMessage）——
      //   走**正常回合**（dsh 会先补人设），不是旁路注入，也不经过模板。
      //   peerId → agent 由本实例的 manager 解析：天然只作用于**本机器人**，
      //   多机器人各自 bootstrap 一次 ⇒ 各自的钩子只会唤自己名下的会话。
      // 2026-10-25：改用 manager.injectToPeer() —— 这就是"往某会话塞一条新消息、
      //   AI 带上下文处理并回复到 QQ"的正规入口（session-manager 里已有），
      //   不必自己 findByPeer + createUserMessage 拼一遍（那条路在 record.agent 形态变化时会静默失效）。
      const wakeTo = async (scope: string, peerId: string, text: string): Promise<boolean> => {
        try {
          return await manager.injectToPeer(scope as never, peerId, text, 'user');
        } catch (err) {
          logger.warn?.(`[im-qqbot] wakeTo 失败(已忽略): ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      };
      const silentTo = async (scope: string, peerId: string, text: string): Promise<boolean> => {
        const sc = scope === 'c2c' ? 'c2c' : scope === 'group' ? 'group' : '';
        const pid = String(peerId ?? '').trim();
        const body = String(text ?? '').trim();
        if (!sc || !pid || !body) return false;
        try {
          const rec = manager.findByPeer(sc, pid);
          if (!rec) return false;
          return (await safeAppendUserMessage(rec.agent, body, logger)) === 'ok';
        } catch (err) {
          logger.warn?.(`[im-qqbot] silentTo 失败(已忽略): ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      };
      // ★ 4.2：跑钩子期间可能已经被 dispose（保存设置重建网关）—— 那时钩子会**反向泄漏**
      //   （它刚注册的监听/定时器没人再清理）。所以这里先记下"开始跑"的时刻，跑完复查。
      const disposedAtStart = gatewayDisposed;
      // ★★ 4.2（第二版修正）：**已经拆了就别再跑钩子** ——
      //   原来只记 disposedAtStart 不提前 return：网关已拆时仍会执行 runStartupHooks，
      //   随后因 `!disposedAtStart` 为假跳过清理 ⇒ 钩子注册的监听/定时器**直接泄漏**。
      if (gatewayDisposed) return;
      // ★ 4.2：`hookOwner` 已提到函数顶层（见 listenerDisposers 旁边）
      const r = await hooks.runStartupHooks({
        dataRoot: dataRootOf(config),
        logger,
        ctx,
        config,
        // 与 bot 实例同一份凭证/白名单：钩子不必再让用户手填一份
        appId: config.appId,
        appSecret: config.appSecret,
        settingsNs: myNs,   // ★ 与 gwEventScope / 注册表同口径（保证默认实例也有明确 ns，不串台）
        owners: ((config.groupAdmin as { owners?: unknown })?.owners as unknown[] | undefined)?.map(String) ?? [],
        wakeTo,
        silentTo,
        ownerToken: hookOwner,
      });
      if (r.total > 0) {
        logger.info(`[im-qqbot] 启动钩子: ${r.total} 个（成功 ${r.ok} / 失败 ${r.failed} / 超时 ${r.timedOut}）`);
      }
      // ★ 4.2：跑的过程中被拆了 → 立刻补一次清理（只清**自己这一代**，不误杀新网关；两处独立 try 互不阻断）
      if (gatewayDisposed && !disposedAtStart) {
        try {
          await hooks.disposeStartupHooks(logger, dataRootOf(config), hookOwner);
          logger.info('[im-qqbot] 启动钩子跑完时网关已拆 → 已补清理（本代）');
        } catch { /* 清理失败只告警 */ }
        try {
          clearGatewayEventListeners(gwEventScope, hookOwner);
        } catch { /* 清理失败只告警 */ }
      }
    } catch (err) {
      // 引擎内部已经永不抛出；真走到这里说明连 import 都失败了 —— 仍只告警
      logger.warn?.(`[im-qqbot] 启动钩子装载异常(已忽略, 不影响插件启动): ${err instanceof Error ? err.message : String(err)}`);
    }
  })();

  logger.info(`[im-qqbot] QQ 远程审批接线就绪(${config.enableApprovals ? '已启用' : '默认关闭, Web 设置可热开'})`);

  // ── QQ 远程提问(按钮卡片版): ask_user_question → QQ 卡片按钮 ──
  // 宿主 user-questions/request 是 Agent 作用域 waterfall(同 approval), Web UI 答案器
  // 在宿主引导期注册 → 本监听同样 {prepend:true} 抢链首。enableQuestions 默认开(与审批独立开关)。
  const enableUserQuestions = config.enableUserQuestions !== false;
  questionController = new QqUserQuestionsController(
    manager, sender, logger,
    () => config.approvalTimeoutMs || 120000,
    // 提问工作方式(现读/live 热更): 'async'=后台(默认, 卡片发出即返回, 不卡回合) / 'blocking'=旧行为
    () => (config.questionsMode === 'blocking' ? 'blocking' : 'async'),
    // openid → 昵称：延迟求值（botplayController 在本段之后才创建）
    (target, openid) => {
      try { return botplayController?.memberName(target, openid) || ''; } catch { return ''; }
    },
    // 宿主 intent 特殊提问(如 CUA 操作授权 / plan-review)策略(现读 live 热更, 默认 blocking)
    () => (config.intentQuestionsMode === 'auto-session' || config.intentQuestionsMode === 'web-only'
      ? config.intentQuestionsMode
      : 'blocking'),
  );
  registerQuestionController(myNs, questionController);
  trackListener((ctx as unknown as {
    on(event: string, handler: (...args: unknown[]) => unknown, config?: { prepend?: boolean }): unknown;
  }).on('user-questions/request', (async (request: unknown, next: () => Promise<unknown>) => {
    if (!enableUserQuestions) return next();
    const reqAgent = (request as { agent?: unknown }).agent;
    if (!reqAgent || !manager.findByAgent(reqAgent as never)) return next(); // 非本 bot agent → GUI 兜底
    try {
      return await questionController!.request(request as never, next as never);
    } catch (err) {
      logger.warn(`[qq-questions] request 异常: ${err instanceof Error ? err.message : String(err)}`);
      return next();
    }
  }) as never, { prepend: true }));
  logger.info(`[im-qqbot] QQ 远程提问接线就绪(${enableUserQuestions ? '启用' : '关闭'})`);

  // ── botplay 互动事件装配器(2026-09-08, Phase1 MVP) ──
  // 事件配置真相源 = {dataRoot}/botplay-events.json (2026-09-10 M4.3 起, 控制器现读支持热更)。
  // ⚠️ 修复: 启动时把文件内容回填 config.botplayEvents —— 命令层/其他消费者仍读该字段,
  //    而 settings 层自迁移后已被清空(空数组), 若不回填会导致 /botplay 查不到任何事件。
  try {
    const seeded = readBotplayEvents(dataRootOf(config), () => (Array.isArray(config.botplayEvents) ? config.botplayEvents : []));
    if (Array.isArray(seeded) && seeded.length > 0) {
      (config as { botplayEvents?: BotplayEventConfig[] }).botplayEvents = seeded;
      logger.info(`[im-qqbot] botplay 事件已从文件装载: ${seeded.length} 个`);
    }
  } catch (err) {
    logger.warn?.(`[im-qqbot] botplay 事件文件装载失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  // /botplay 命令 → triggerBotplay 模块级注册表 → 这里实现(带 sender/manager)发卡。
  botplayController = new BotplayController(
    manager,
    sender,
    logger,
    // 事件配置从 {dataRoot}/.qqbot/botplay-events.json 现读(2026-09-10 M4.3 独立存储,
    // 自动迁移 settings 旧数据; 文件缺失回退 settings 现值)
    () => readBotplayEvents(dataRootOf(config), () => (Array.isArray(config.botplayEvents) ? config.botplayEvents : [])),
    () => (Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin.owners : []),
    () => stickerDataDir,
    // 数据根(2026-10-05): botplay 自定义事件模块放 {dataRoot}/.qqbot-extensions/botplay/
    // ⚠️ 必须与事件文件同源(dataRootOf), 否则面板报的路径与实际加载的不是一处, 主人改错文件还找不到原因
    () => dataRootOf(config),
  );
  registerBotplayController(myNs, botplayController);
  // ★ 内核句柄：把插件 ctx 交给 botplay（卡片 ctx.kernel / 与扩展工具·命令对齐）
  botplayController.setKernel(ctx);
  // 昵称兜底(2026-10-05 主人定: "兜底的时候用 api，其余的时候用台账"):
  //   台账/会话壳都查不到时, 后台调官方「获取群成员信息」接口拿 username。
  //   ⚠️ 该接口官方标注「内邀接入中」(11253=无权限) ⇒ 失败静默、只记一行日志。
  //   借 manager.groupAdmin(懒建; groupAdmin.enabled=false 时为 undefined ⇒ 自动跳过)。
  botplayController.setGroupAdminGetter(() => manager.groupAdmin);
  // 卡片(= .mjs 代码)需要"钥匙"而不是"被包好的能力": 直接把 appId/appSecret 给它,
  // 它就能自己换 access_token 调任意官方 API(查成员/发消息/上传媒体/禁言…)。
  botplayController.setCredentialsGetter(() => ({
    appId: String(config.appId ?? ''),
    appSecret: String(config.appSecret ?? ''),
  }));
  setBotplayTriggerImpl(myNs, (target, eventId, triggererId) => botplayController!.trigger(target, eventId, triggererId));
  setBotplayCatalogImpl(myNs, (target, page) => botplayController!.sendCatalog(target, page));
  // 预设切换卡片(2026-09-10): /preset 无参发按钮卡, 点击热切人格(仿 botplay 翻页)
  const presetSwitcher = new PresetSwitcherController(manager, sender, logger, () =>
    (Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin!.owners!.map(String) : []));
  const offPresetCardImpl = setPresetCardImpl(myNs, (target, scope, peerId, page) => presetSwitcher.sendCard(target, scope, peerId, page ?? 0));
  // 2026-10-30：模型切换卡片（/model、/bot-model 无参或参数不是已存在的模型时发）
  const modelSwitcher = new ModelSwitcherController(manager, sender, logger, () =>
    (Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin!.owners!.map(String) : []));
  const offModelCardImpl = setModelCardImpl(myNs, (target, scope, peerId, page) => modelSwitcher.sendCard(target, scope, peerId, page ?? 0));
  // 2026-11-08：命令侧手动指定模型后，也要接着弹「思考强度」卡
  const offEffortPickerImpl = setEffortPickerImpl(myNs, (target, scope, peerId, pick) => modelSwitcher.beginEffortPick(target, scope, peerId, pick));
  // 2026-12-17：带显式 effort 且会触发换会话分支时，弹「是否换会话」确认卡
  const offSessionSwitchPickerImpl = setSessionSwitchPickerImpl(myNs, (target, scope, peerId, pick) => modelSwitcher.confirmOrApplySwitch(target, scope, peerId, pick));
  // 指令型按钮(Phase2): 点击后执行斜杠命令(不经 AI)。复用 buildCommandList 的 handler,
  // 模拟一个最小命令 ctx(command 名称/空参 + 消息壳), 返回 handler 结果文本。
  // 指令型按钮(Phase2): 点击后执行斜杠命令(不经 AI)。复用 buildCommandList 的 handler,
  // 模拟一个最小命令 ctx(command 名称/空参 + 消息壳), 返回 handler 结果文本。
  // ⚠️ 2026-09-10: 抽成具名函数 —— botplay 卡片(bp:) 与「📝 卡片」编辑器发的自定义卡(bpk:)
  //    共用同一条命令执行链路(见 features/card-callback.ts)。
  // ⚠️ 2026-10-08 修：`senderId` 原为**写死空串** ⇒ 指令型按钮执行时拿不到"谁点的"
  //    （签到、按人统计这类场景全部做不了）。交互事件里本来就有点击者 openid
  //    （`group_member_openid` / `user_openid`），这里补成可选第三参 `actorOpenid`。
  const runButtonCommand = async (cmdName: string, target: ReplyTarget, actorOpenid?: string): Promise<string> => {
    const cmdList = buildCommandList({ manager, config, logger });
    const cmd = cmdList.find((c) => (Array.isArray(c.name) ? c.name : [c.name]).map(String).includes(cmdName));
    if (!cmd) return `未知指令「${cmdName}」(指令型按钮可用的: ${cmdList.filter((c) => !(c as { hidden?: boolean }).hidden).map((c) => (Array.isArray(c.name) ? c.name[0] : c.name)).join(', ')})`;
    const fakeCtx = {
      message: { kind: target.scope === 'group' ? 'group' : 'c2c', senderId: String(actorOpenid ?? ''), groupOpenid: target.scope === 'group' ? target.targetId : undefined },
      replyTarget: target,
      command: { name: cmdName, args: [], raw: '' },
      // 2026-10-25 兼容别名：与 middleware-setup 保持一致（按钮触发的命令没有参数）
      args: '',
      rawArgs: '',
      // 部分命令(如 /bot-help)直接经 cmdCtx.bot.sendMarkdown 分段发消息 → 桥到真实 sender
      bot: { sendMarkdown: async (t: unknown, c: string) => sender.sendMarkdown((t as Parameters<typeof sender.sendMarkdown>[0]) || target, c) },
    } as never;
    // 与文本斜杠命令（middleware-setup.ts:706）保持同一 authorized 主人白名单门控
    let cmdAuthPassed = false;
    const authFn = (cmd as { authorized?: (c: unknown) => boolean | string }).authorized;
    if (typeof authFn === 'function') {
      let auth: boolean | string = false;
      try { auth = authFn(fakeCtx); } catch { auth = false; }
      if (auth !== true) {
        return typeof auth === 'string' ? auth : '⚠️ 无权限执行此命令';
      }
      cmdAuthPassed = true;
    }
    const result = await cmd.handler(fakeCtx as never);
    if (typeof result === 'string') return result;
    if (result && typeof result === 'object') {
      const r = result as { kind?: string; content?: string; wake?: { content?: string; senderName?: string; panelAuthorized?: boolean; hadToolBefore?: boolean; leaseGen?: number } };
      if (r.kind === 'text' && r.content) return r.content;
      const wText = typeof r.wake?.content === 'string' ? r.wake.content.trim() : '';
      if (wText) {
        if ((config as { outboundMode?: string }).outboundMode === 'nothink') {
          return '⚠️ 当前账号处于 nothink（不思考）模式，未唤醒 AI 处理该指令。';
        }
        const scope = target.scope === 'c2c' ? 'c2c' : 'group';
        const peerId = String(target.targetId ?? '').trim();
        if (!peerId) return '⚠️ 无法定位目标会话，未唤醒 AI。';
        const grantPanelTurn = cmdAuthPassed && r.wake?.panelAuthorized === true && (cmdName === 'panel' || cmdName === '指令面板');
        const inboundResult: { dispatched: boolean; reason?: string } = { dispatched: false };
        try {
          await handleInbound({
            kind: scope,
            senderId: scope === 'c2c' ? peerId : String(actorOpenid ?? ''),
            senderName: String(r.wake?.senderName || '指令按钮'),
            content: wText,
            messageId: '',
            timestamp: new Date().toISOString(),
            groupOpenid: scope === 'group' ? peerId : undefined,
            msgType: 0,
          }, manager, config, logger, {
            qqInboundForceWake: true,
            qqInboundForceWakeReason: grantPanelTurn ? 'panel-button' : 'button-command',
            ...(grantPanelTurn ? { qqInboundPanelAuthorized: true } : {}),
            qqInboundResult: inboundResult,
          });
        } catch (wakeErr) {
          inboundResult.dispatched = false;
          inboundResult.reason = wakeErr instanceof Error ? wakeErr.message : String(wakeErr);
        }
        if (!inboundResult.dispatched) {
          if (grantPanelTurn && !r.wake?.hadToolBefore) manager.revokePanelToolForPeer(scope, peerId, r.wake?.leaseGen);
          return inboundResult.reason === 'busy-non-owner' || inboundResult.reason === 'busy'
            ? '⚠️ 当前会话正忙，请等本轮结束后再点此按钮。'
            : `⚠️ 唤醒 AI 处理指令失败（${inboundResult.reason || '未派发'}），请稍后重试。`;
        }
        return '✅ 已唤醒 AI 处理指令，请稍候…';
      }
    }
    return '';
  };
  botplayController.setCommandExecutor(runButtonCommand);

  // 自定义卡片按钮回调(2026-09-10 主人要求: 卡片按钮支持「回文本 / 跳链接 / 执行命令」)。
  // 「📝 卡片」编辑器发的卡是裸卡、没有 botplay 事件挂靠 → 由本控制器兜底处理点击
  // (host 发卡时把按钮动作写进 {dataRoot}/.qqbot/card-callbacks.json, data 前缀 bpk:)。
  cardCallbackController = createCardCallbackController({
    dataRoot: dataRootOf(config),
    sendText: async (target, text) => { await sender.sendMarkdown((target as Parameters<typeof sender.sendMarkdown>[0]) || target, text); },
    commandExecutor: (cmdName, target, actorOpenid) => runButtonCommand(cmdName, target as ReplyTarget, actorOpenid),
    logger,
  });

  // ── 扩展工具按钮回调（2026-10-08 新增）──────────────────────────────
  //   让 `{dataRoot}/.qqbot-extensions/tools/*.mjs` 发出的
  //   `ext:<工具名>:<卡id>:<按钮id>` 回调按钮，能被派发给该工具的 `onInteraction(ctx, info)`
  //   （卡片注册表 features/ext-tool-cards.ts；工具契约 extension-store.ts 的 ExtensionToolDef）。
  //   ctx 用 makeExtCaps **现场组装** —— 保证"点按钮时拿到的能力"与"run() 时拿到的能力"同一套。
  extToolInteractionController = createExtToolInteractionController({
    dataRoot: dataRootOf(config),
    logger,
    makeCtx: ({ toolName, replyTarget, actor, scope, peerId, clickedBefore, cardId, messageId, extFilePath }) => {
      const owners = Array.isArray(config.groupAdmin?.owners) ? config.groupAdmin.owners.map(String) : [];
      const caps = makeExtCaps({
        dataRoot: dataRootOf(config),
        logger,
        appId: String(config.appId ?? ''),
        appSecret: String(config.appSecret ?? ''),
        settingsNs: config.settingsNs,
        sender: sender as never,
        replyTarget,
        ...(messageId ? { currentCardRef: messageId } : {}),
        ...(cardId ? { currentCardId: cardId } : {}),
        ...(extFilePath ? { extFilePath } : {}),
        scope,
        peerId,
        actorOpenid: actor.openid,
        selfName: toolName,
        owners,
        kind: 'tools',
        // ⚠️ 2026-10-08 补（主人实测：回执说"已通知 AI"，AI 那边什么都没收到）：
        //   caps.appendWake 靠 **该会话的 agent.followup** 才能唤醒；漏传时它会静默 return false
        //   （fail-soft 恰好把失败吞掉）⇒ 症状就是"嘴上说通知了、上下文里啥也没有"。
        //   与 channel-tools 里给扩展工具 run() 的 env 保持一致（那边本来就传了 agent）。
        agent: (manager.findByPeer(scope === 'group' ? 'group' : 'c2c', peerId)?.agent ?? undefined) as never,
      }) as unknown as Record<string, unknown>;
      // 点击者身份（与 botplay 同口径：owners 白名单判 isOwner）
      // name 暂留空（事件里只有 openid）；需要昵称的模块可自行查群成员台账
      caps['performer'] = { openid: actor.openid, name: '', isOwner: !!actor.openid && owners.includes(actor.openid) };
      caps['clickedBefore'] = clickedBefore; // 内存态提示；权威判重请用 caps.store 落盘
      return caps;
    },
    sendReceipt: async (target, text) => {
      try { await sender.sendMarkdown((target as Parameters<typeof sender.sendMarkdown>[0]) || target, text); } catch { /* ignore */ }
    },
  });
  logger.info('[im-qqbot] botplay 互动事件接线就绪(/botplay 触发发卡, dock🎮装配, 保存即热更; 指令型按钮已接命令层)');

  // ── 按钮回调(INTERACTION_CREATE, type=11): 审批/提问卡片共用分发 ──
  // SDK 事件: bot.on('interaction', (ctx, event) => …); 需 PUT /interactions/{id} 回应防 loading。
  if (typeof (bot as unknown as { on: (e: string, h: unknown) => void }).on === 'function') {
    (bot as unknown as { on: (e: string, h: (...a: unknown[]) => void) => void }).on('interaction', (async (ctx: unknown, event: unknown) => {
      const ev = event as { id?: string; type?: number; data?: { type?: number; resolved?: { button_data?: string } } };
      // 诊断落盘(排查按钮回调是否到达; ~/.dsh/botplay-diag.log)
      try {
        const line = `[${new Date().toISOString()}] interaction id=${ev?.id ?? '?'} type=${ev?.type ?? ev?.data?.type ?? '?'} btn=${ev?.data?.resolved?.button_data ?? '(none)'} group_member=${(event as { group_member_openid?: string }).group_member_openid ?? ''} user=${(event as { user_openid?: string }).user_openid ?? ''}`;
        diagWrite('botplay-diag', line);
      } catch { /* 诊断失败忽略 */ }
      const itType = ev?.type ?? ev?.data?.type;
      // 单聊快捷菜单回调（type=12，参考上游 ae81be77）：平台要求立即回应，否则客户端一直转圈到超时
      if (itType === 12) {
        try {
          if (ev?.id) {
            await (bot as unknown as { acknowledgeInteraction(id: string): Promise<void> }).acknowledgeInteraction(ev.id);
          }
          logger.debug?.(`[qq-interaction] 已回应单聊快捷菜单回调 id=${ev?.id ?? '?'}`);
        } catch { /* ack 失败不致命 */ }
        return;
      }
      // 仅消息按钮回调（type=11 或缺省旧载荷）需要继续分发与回应；其他类型（反馈/清空/授权等）平台不要求回应
      if (itType !== undefined && itType !== 11) return;
      // 归一化事件副本：当顶层 type=11 但载荷省略 data.type 时补齐 data.type=11，避免下游仅认 data.type===11 的处理器漏收合法点击
      const dispatchedEv = (itType === 11 && ev?.data && ev.data.type === undefined)
        ? { ...ev, data: { ...ev.data, type: 11 } }
        : ev;
      const target = replyTargetOfInteraction(dispatchedEv, ctx, manager);
      let consumed = false;
      let ackCode: InteractionAckCode = 0;
      const setAckCode = (c: InteractionAckCode) => { ackCode = c; };
      try {
        if (presetSwitcher) {
          const scope = target.scope === 'group' ? 'group' : 'c2c';
          consumed = await presetSwitcher.handleInteraction(dispatchedEv, target, scope, target.targetId);
        }
        if (!consumed && modelSwitcher) {
          const scope = target.scope === 'group' ? 'group' : 'c2c';
          consumed = await modelSwitcher.handleInteraction(dispatchedEv, target, scope, target.targetId, setAckCode);
        }
        if (!consumed && approvalController) consumed = await approvalController.handleInteraction(dispatchedEv, target, setAckCode);
        if (!consumed && questionController) consumed = await questionController.handleInteraction(dispatchedEv, target, setAckCode);
        if (!consumed && botplayController) consumed = await botplayController.handleInteraction(dispatchedEv, target);
        // 扩展工具按钮(2026-10-08): data=ext:<工具名>:<卡id>:<按钮id> → 派发给该工具的 onInteraction
        if (!consumed && extToolInteractionController) consumed = await extToolInteractionController.handleInteraction(dispatchedEv, target);
        // 自定义卡片(📝 卡片编辑器发的裸卡, data=bpk:<cardId>:<btnId>)兜底:
        // 查 {dataRoot}/.qqbot/card-callbacks.json → 回文本 / 执行命令 / 跳转提示
        if (!consumed && cardCallbackController) consumed = await cardCallbackController.handleInteraction(dispatchedEv, target);
      } catch (err) {
        logger.warn(`[qq-interaction] 处理异常: ${err instanceof Error ? err.message : String(err)}`);
      }
      // 回应 loading(无论是否消费都要 ack; 非 0 状态码走 API v2 PUT /interactions/{id} 弹精准 toast，
      // 不受 groupAdmin.enabled 门控，优先复用 groupAdmin 否则回退 mediaApi)
      try {
        const ackApi = manager.groupAdmin ?? manager.mediaApi;
        if (ackCode !== 0 && ackApi && ev.id) {
          const ackRes = await ackApi.ackInteraction(ev.id, ackCode);
          if (!ackRes.ok) {
            await (bot as unknown as { acknowledgeInteraction(id: string): Promise<void> }).acknowledgeInteraction(ev.id);
          }
        } else {
          await (bot as unknown as { acknowledgeInteraction(id: string): Promise<void> }).acknowledgeInteraction(ev.id ?? '');
        }
      } catch { /* ack 失败不致命 */ }
    }) as never);
    logger.info('[im-qqbot] interaction(按钮回调)分发就绪');
  }

  // ★★ 2026-11-14（CodeRabbit）：登记的 owner 必须就是**真正走发送链**的那个对象。
  //   middleware-setup 里登记的是 SDK 的 bot，但 createOutboundHandler 传的是上面这个 sender
  //   —— 两个对象不同 ⇒ WeakMap 永远 miss ⇒ 多实例下所有出站都会跳过扩展。这里补登记 sender，
  //   并把本实例独立的渠道能力 provider 直接绑到 sender 上，避免同 dataRoot 多实例互相覆盖。
  try {
    registerOutboundOwner(
      dataRootOf(config),
      sender,
      () => createQqChannelInfo({ groupAdminEnabled: config.groupAdmin?.enabled === true }),
    );
  } catch { /* 登记失败不影响发送 */ }
  // 记下当前 sender（按实例 ns 绑）：设置页保存时用它热改 outboundLastCtxFallback（否则得重启）
  try { setOutboundSender(String((config as { settingsNs?: string }).settingsNs ?? '').trim() || 'im-qqbot', sender); } catch { /* ignore */ }
  // ★ 2026-11-21（issue #78）：扩展 `send()` 无 target 时默认**拒发**（fail-closed），
  //   避免回落"最近活跃会话"造成跨会话串台。要旧行为就把 outboundLastCtxFallback 打开。
  try { setOutboundLastCtxFallback(sender, config.outboundLastCtxFallback === true); } catch { /* ignore */ }
  const outboundHandler = createOutboundHandler(manager, sender, config, logger, toolsRegistry);
  trackListener((ctx as unknown as { on(event: string, handler: (...args: unknown[]) => void): unknown })
    .on('session/event', outboundHandler as (...args: unknown[]) => void));

  // ── 出站流式：agent/assistant-stream（瞬态帧，不落 session log） ──
  //   2026-10-20 对齐上游 c8b9158：老的 durable `assistant/chunk` 宿主早就不发了，
  //   只监听它 = 流式永远收不到帧。该事件按 agent 作用域派发，根作用域必须 { global: true }。
  trackListener((ctx as unknown as {
    on(event: string, handler: (...args: unknown[]) => void, options?: { global?: boolean }): unknown;
  }).on(
    'agent/assistant-stream',
    (payload: unknown) => {
      const parsed = parseStreamFrame(payload);
      if (parsed !== undefined) outboundHandler.routeStreamFrame(parsed.agentId, parsed.delta);
    },
    { global: true },
  ));

  bot.on('error', (err: unknown) => {
    logger.error(`bot error: ${err instanceof Error ? err.message : String(err)}`);
    setBotOnline(myNs, false);
    // 2026-10-25：连接失败也落盘 —— "控制台以前有 Bot ready 现在没有了"必须能事后查。
    try { diagWrite('qqbot-boot-diag', `bot error ns=${String(myNs)} appId=${String(config.appId)} err=${err instanceof Error ? err.message : String(err)}`); } catch { /* 忽略 */ }
  });

  bot.on('resumed', () => {
    setBotOnline(myNs, true);
    try { diagWrite('qqbot-boot-diag', `bot resumed ns=${String(myNs)} appId=${String(config.appId)}`); } catch { /* 忽略 */ }
  });

  bot.on('ready', () => {
    setBotOnline(myNs, true);
    console.log(`[im-qqbot] Bot ready! appId=${config.appId}`);
    try { diagWrite('qqbot-boot-diag', `bot ready ns=${String(myNs)} appId=${String(config.appId)}`); } catch { /* 忽略 */ }
    // ★ 2026-12-18：机器人首次连接成功时，自动检测私聊菜单是否未满且未配置过本插件默认开关（不唤醒AI / 联网搜索）
    //   仅生效一次（本地按 appId 记状态 + 线上非空检测插件开关 ID 防换设备重复配置）；不阻塞启动、失败静默跳过。
    const menuApi = (manager as unknown as { mediaApi?: unknown; groupAdmin?: unknown }).mediaApi
      ?? (manager as unknown as { groupAdmin?: unknown }).groupAdmin;
    void maybeSeedDefaultPrivateMenu({
      appId: String(config.appId ?? ''),
      dataRoot: dataRootOf(config),
      api: menuApi as never,
      logger,
      isDisposed: () => gatewayDisposed,
      isConsumerReady: () => mwHandle.isNoWakeConsumerReady(),
    }).then((r) => {
      if (r.outcome === 'seeded') {
        console.log(`[im-qqbot] 已自动配置私聊默认开关菜单 (${r.addedIds.join(', ')}) appId=${config.appId}`);
      }
    }).catch(() => { /* ignore */ });
    // 两阶段持久化投递日志启动恢复（非阻塞、幂等、内置 2 分钟防诈尸 TTL）
    if (!gatewayDisposed) {
      void manager.recoverPendingDeliveries().catch((err) => {
        logger.warn?.(`[delivery-journal] 启动恢复异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  });

  // ── 生命周期 ──
  let stopScheduler: (() => void) | undefined;
  let stopJoinPoll: (() => void) | undefined;
  // 会话自设定时任务(schedule-store 系, schedule_timer 工具创建)
  let scheduleTicker: ReturnType<typeof setInterval> | undefined;
  const scheduleInFlight = new Set<string>();
  const scheduleMissed = new Map<string, number>();
  (ctx as unknown as { effect(fn: () => (() => Promise<void>) | void, name?: string): void })
    .effect(() => {
      logger.info(`Starting bot (appId=${config.appId})`);
      try { diagWrite('qqbot-boot-diag', `starting bot ns=${String(myNs)} appId=${String(config.appId)} secretTail=${String(config.appSecret).slice(-4)}`); } catch { /* 忽略 */ }
      bot.start().catch((err: unknown) => {
        logger.error(`Bot start failed: ${err instanceof Error ? err.message : String(err)}`);
        try { diagWrite('qqbot-boot-diag', `bot start failed ns=${String(myNs)} appId=${String(config.appId)} err=${err instanceof Error ? err.message : String(err)}`); } catch { /* 忽略 */ }
      });

      // M3 定时唤醒调度器(与 bot 同生命周期; 任务到点 followup → 回复经出站链路主动推送)
      stopScheduler = startScheduler(manager, config, logger);

      // 入群申请轮询(2026-09-09 主人定, 事件驱动兜底): 定时拉各群审批列表,
      // 有新增就唤醒 LLM 提醒主人; live config 控制(Web 设置热更, 无需重启)。
      stopJoinPoll = startJoinRequestPolling(manager, config, logger);

      // 会话自设定时任务 ticker(30s): due → injectToPeer 注入原会话 → 成功 markDone;
      // 失败(会话不在)连续≥3次自动停用; once 到期滞留 >24h 清理防堆积。
      const tickSchedule = (): void => {
        try {
          const store = getScheduleStore(scheduleDataDir);
          const now = Date.now();
          for (const job of store.list()) {
            if (job.kind === 'once' && job.dueAt !== undefined && now - job.dueAt > 24 * 3600_000) {
              store.remove(job.id);
              scheduleInFlight.delete(job.id);
              scheduleMissed.delete(job.id);
              logger.warn(`[schedule] 一次性任务过期清理 id=${job.id}`);
            }
          }
          for (const job of store.due(now)) {
            if (scheduleInFlight.has(job.id)) continue;
            scheduleInFlight.add(job.id);
            void (async () => {
              try {
                const ok = await manager.injectToPeer(job.scope, job.peerId, `[定时任务] ${job.prompt}`, 'subagent-settled');
                if (ok) {
                  scheduleMissed.delete(job.id);
                  store.markDone(job.id);
                  logger.info(`[schedule] 触发 ok job=${job.id} kind=${job.kind} → ${job.scope}:${job.peerId}`);
                } else {
                  const n = (scheduleMissed.get(job.id) ?? 0) + 1;
                  if (n >= 3) {
                    scheduleMissed.delete(job.id);
                    store.setEnabled(job.id, false);
                    logger.warn(`[schedule] job=${job.id} 连续${n}次会话不在/注入失败, 已自动停用(可在设置重新启用)`);
                  } else {
                    scheduleMissed.set(job.id, n);
                    logger.warn(`[schedule] job=${job.id} 会话不在/注入失败 第${n}次, 下轮重试`);
                  }
                }
              } catch (err) {
                logger.warn?.(`[schedule] 触发异常 job=${job.id}: ${err instanceof Error ? err.message : String(err)}`);
              } finally {
                scheduleInFlight.delete(job.id);
              }
            })();
          }
        } catch (err) {
          logger.warn?.(`[schedule] tick 异常: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      // 会话自设定时 ticker: 5s 粒度(原 30s → 一次性任务延迟上限 30s 太大, 主人实测 11:35 任务 11:36 才发;
  // 任务量小 store 内存读, 5s 开销可忽略) → 延迟压到 ≤5s。
  scheduleTicker = setInterval(tickSchedule, 5_000);
      scheduleTicker.unref?.();
      logger.info(`[schedule] ticker 启动 (5s, dataDir=${scheduleDataDir})`);

      // botplay 过期卡定期清理(Phase2): 60s 扫一次, 防内存积压(卡默认最长 600s 存活)
      const botplaySweeper = setInterval(() => {
        try { botplayController?.sweepExpired(); } catch { /* ignore */ }
      }, 60_000);
      botplaySweeper.unref?.();

      // 2026-10-12：拆成**幂等的 dispose**。它现在有两条调用路径：
      //   ① cordis 作用域销毁（把返回值交给 'im-qqbot.lifecycle'）
      //   ② 保存了「连接相关设置」后的"先拆后建"（index.ts 通过 hooks.onDisposer 拿到它）
      // 幂等守卫是必需的：两条路都可能触发，重复 dispose 会把 manager/bot 拆两次。
      let disposed = false;
      const dispose = async (): Promise<void> => {
        if (disposed) return;
        disposed = true;
        gatewayDisposed = true;
        logger.info('Shutting down');
        // ★★ 4.2：**第一步**就把所有 ctx/root 监听器逆序摘掉 ——
        //   否则热重建会永久叠一套指向旧 manager/旧 handler 的僵尸监听器（详见 listenerDisposers 注释）。
        //   放在最前面是有意的：先切断事件源，再拆它们依赖的 controller/manager。
        for (let i = listenerDisposers.length - 1; i >= 0; i -= 1) {
          const off = listenerDisposers[i];
          if (typeof off !== 'function') continue;
          try { off(); } catch { /* 单个失败不影响其余 */ }
        }
        listenerDisposers.length = 0;
        registerApprovalController(myNs, undefined);
        registerQuestionController(myNs, undefined);
        registerBotplayController(myNs, undefined);
        setBotplayTriggerImpl(myNs, undefined);
        setBotplayCatalogImpl(myNs, undefined);
        offApprovalDispatch();
        offPresetCardImpl();
        offModelCardImpl();
        offEffortPickerImpl();
        offSessionSwitchPickerImpl();
        registerSessionManager(myNs, undefined);
        approvalController?.dispose();
        questionController?.dispose();
        botplayController?.clear();
        stopScheduler?.();
        stopJoinPoll?.();
        if (scheduleTicker) { clearInterval(scheduleTicker); scheduleTicker = undefined; }
        clearInterval(botplaySweeper);
        flushStickerGate();
        // ★ 4.3：图库 index 是 500ms 防抖 + unref 定时器，退出时不会自己落盘 —— 手动刷一次
        try {
          const ss = await import('../features/sticker-store.js');
          ss.flushAllStickerStores();
        } catch { /* 图库落盘失败不阻断拆卸 */ }
        // ── 启动钩子（ext-hooks）：卸载 / 宿主退出 / 保存连接设置后重建网关时清理本实例登记项 ──
        //    钩子可能在启动时注册了监听、定时器、订阅 —— 不清理就会在重建网关时不断累积（历史上踩过这个坑）。
        //    引擎内部逐个 try/catch + 逆序执行，单个清理失败只告警，绝不阻断其余拆卸步骤。
        try {
          const hooks = await import('../features/ext-hooks.js');
          // ★ 4.2（第三版修正）：**传 ownerToken** —— 只清自己这一代
          await hooks.disposeStartupHooks(logger, dataRootOf(config), hookOwner);
        } catch (err) {
          logger.warn?.(`[ext-hook] 清理启动钩子异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
        }
        try {
          clearGatewayEventListeners(gwEventScope, hookOwner);
        } catch { /* 忽略 */ }
        // ── 入站中间件扩展（ext-inbound，第五套扩展；2026-10-12）──────────────────────
        //    与启动钩子同一时机：卸载 / 宿主退出 / 保存连接设置后重建网关时，
        //    调各扩展可选导出的 dispose()，并把热重载入口摘掉（否则它会指向已经死掉的实例）。
        //    引擎内部逆序 + 逐个 try/catch，单个失败只告警，绝不阻断其余拆卸步骤。
        try {
          const inbound = await import('../features/ext-inbound.js');
          await inbound.disposeInboundExtensions(logger, dataRootOf(config));
        } catch (err) {
          logger.warn?.(`[ext-inbound] 清理入站扩展异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
        }
        // ★ 2026-11-30：**按 appId 摘掉唤醒前运行器**（审查 B4/B6）。
        //   ⚠️ 独立 try：上面那段抛错也必须执行到这里（不摘的话闭包会一直持着旧 inboundExts + 旧 logger）。
        //   `disposeInboundExtensions` 按 dataRoot 分桶，拿不到 appId；运行器按 appId 分桶，所以由这里补。
        //   ⚠️ 已知边界：同一个 appId 起两个实例时，卸载其中一个会把另一个的 onWake 一起摘掉
        //      （appId 相同就分不开）；真要同号多开，重启另一个实例即可恢复。
        try {
          const inbound = await import('../features/ext-inbound.js');
          inbound.clearInboundWakeRunner(config);
        } catch (err) {
          logger.warn?.(`[ext-inbound] 摘除 onWake 运行器异常(已忽略): ${err instanceof Error ? err.message : String(err)}`);
        }
        await manager.disposeAll();
        bot.stop();
      };
      try { hooks?.onDisposer?.(dispose); } catch (e) { logger.warn?.(`bootstrap hooks.onDisposer 失败: ${e instanceof Error ? e.message : String(e)}`); }
      return dispose;
    }, 'im-qqbot.lifecycle');
}
